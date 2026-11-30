#!/usr/bin/env python3
"""Transfer and import a verified frontend release; do not install any services.

Run on the Mac. The existing project SSH and sudo passwords remain interactive.
Only the release archive and nonsecret identity metadata go to the VPS.
"""

import argparse
import base64
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import stat
import sys
import time
import zlib


DIRECTORY = Path(__file__).resolve().parent
ROOT = DIRECTORY.parents[1]
HOST = 'codex-christi@216.22.53.127'
MARKER = 'RELEASE_TRANSFER_RECEIPT='
BOOTSTRAP = r'''
import base64, hashlib, json, sys, types, zlib
try:
    encoded = sys.argv[1]
    if len(encoded) > 200000:
        raise ValueError('package-size')
    decoder = zlib.decompressobj()
    raw = decoder.decompress(base64.b64decode(encoded, validate=True), 250001)
    if len(raw) > 250000 or decoder.unconsumed_tail or decoder.unused_data or not decoder.eof:
        raise ValueError('package-compression')
    payload = json.loads(raw)
    if set(payload) != {'modules', 'mode', 'metadata'} or payload['mode'] not in {'receive', 'load'}:
        raise ValueError('package-structure')
    if set(payload['modules']) != {'release_archive', 'release_transfer_remote'}:
        raise ValueError('package-modules')
    for name in ('release_archive', 'release_transfer_remote'):
        item = payload['modules'][name]
        if set(item) != {'source', 'sha256'}:
            raise ValueError('package-module')
        source = item['source'].encode()
        if hashlib.sha256(source).hexdigest() != item['sha256']:
            raise ValueError('package-checksum')
        module = types.ModuleType(name)
        module.__file__ = '<' + name + '>'
        sys.modules[name] = module
        exec(compile(source, module.__file__, 'exec'), module.__dict__)
    sys.modules['release_transfer_remote'].run(payload['mode'], payload['metadata'])
except Exception as error:
    safe = type(error).__name__ in {'ArchiveError', 'TransferError'}
    print('Release transfer stopped: ' + (str(error) if safe else type(error).__name__), file=sys.stderr, flush=True)
    raise SystemExit(1)
'''


class TransferPreparationError(RuntimeError):
    pass


def module(name, filename):
    specification = importlib.util.spec_from_file_location(name, DIRECTORY / filename)
    value = importlib.util.module_from_spec(specification)
    sys.modules[name] = value
    specification.loader.exec_module(value)
    return value


def regular_bytes(path, limit=1000000):
    path = Path(path)
    if any(part.is_symlink() for part in (path, *path.parents)):
        raise TransferPreparationError('A release input contains a symbolic link.')
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as source:
        detail = os.fstat(source.fileno())
        if not stat.S_ISREG(detail.st_mode) or detail.st_size > limit:
            raise TransferPreparationError('A release input is not a small regular file.')
        return source.read(limit + 1)


def release_inputs(receipt_path, archive_module, preparation):
    supplied = Path(receipt_path).absolute()
    if (supplied.name != 'release.json' or supplied.parent.parent != ROOT / '.deploy/releases'
            or not re.fullmatch(r'prepared-[a-f0-9]{12}', supplied.parent.name)):
        raise TransferPreparationError('Use the release.json inside the prepared frontend release directory.')
    receipt = json.loads(regular_bytes(supplied))
    metadata = archive_module.validate_receipt(receipt)
    if supplied.parent.name != 'prepared-' + metadata['token']:
        raise TransferPreparationError('The prepared release folder and token differ.')
    if receipt.get('input_manifest') != preparation.local_inputs():
        raise TransferPreparationError('The reviewed repository inputs changed after the release build.')
    archive = supplied.parent / metadata['archive']['filename']
    if archive.is_symlink() or not archive.is_file() or archive.stat().st_size != metadata['archive']['bytes']:
        raise TransferPreparationError('The expected compressed release archive is missing or has a different size.')
    return supplied.parent, archive, metadata


def package(mode, metadata):
    modules = {}
    for name in ('release_archive', 'release_transfer_remote'):
        data = regular_bytes(DIRECTORY / (name + '.py'), 100000)
        compile(data, name + '.py', 'exec')
        modules[name] = {'source': data.decode(), 'sha256': hashlib.sha256(data).hexdigest()}
    raw = json.dumps({'modules': modules, 'mode': mode, 'metadata': metadata}, separators=(',', ':')).encode()
    encoded = base64.b64encode(zlib.compress(raw, 9)).decode()
    if len(raw) > 250000 or len(encoded) > 200000:
        raise TransferPreparationError('The transfer preparation package is unexpectedly large.')
    return encoded


def ssh_command(mode, metadata):
    command = 'python3 -u -c ' + shlex.quote(BOOTSTRAP) + ' ' + shlex.quote(package(mode, metadata))
    if mode == 'load':
        command = "printf '%s\\n' 'SSH connected; requesting sudo to verify and import the release.' && sudo -k && sudo timeout --foreground 900s " + command
    return ['ssh', '-S', 'none', '-o', 'ControlMaster=no', '-o', 'ControlPersist=no',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=no',
            '-o', 'PubkeyAuthentication=no', '-o', 'PasswordAuthentication=yes',
            '-o', 'PreferredAuthentications=password', '-o', 'NumberOfPasswordPrompts=2',
            '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
            '-T' if mode == 'receive' else '-tt', HOST, command]


def receive_confirmation(path, metadata):
    data = regular_bytes(path, 65536).decode()
    lines = [line[len(MARKER):] for line in data.splitlines() if line.startswith(MARKER)]
    if len(lines) != 1:
        raise TransferPreparationError('The received-archive confirmation is missing or ambiguous.')
    report = json.loads(lines[0])
    destination = '/home/codex-christi/backups/frontend-release-prepared-' + metadata['token']
    if (not isinstance(report, dict) or report.get('status') != 'received'
            or report.get('token') != metadata['token'] or report.get('directory') != destination
            or report.get('archive_sha256') != metadata['archive']['sha256']
            or report.get('archive_bytes') != metadata['archive']['bytes']):
        raise TransferPreparationError('The VPS received-archive identity differs from the release.')
    return report


def write_receipt(path, report):
    temporary = path.with_name(path.name + '.tmp-' + os.urandom(4).hex())
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'w') as output:
        json.dump(report, output, indent=2, sort_keys=True)
        output.write('\n')
    temporary.replace(path)


@contextmanager
def transfer_lock(folder):
    descriptor = os.open(folder / 'transfer.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'wb') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise TransferPreparationError('Another transfer for this release is already running.') from None
        yield


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipt', help='The built frontend release.json on your Mac')
    parser.add_argument('--check', action='store_true', help='Verify the local archive and inputs only; no SSH or Docker')
    parser.add_argument('--load-only', action='store_true', help='Retry import after an already confirmed archive transfer')
    arguments = parser.parse_args()
    report = path = None
    locks = ExitStack()
    try:
        archive_module = module('release_archive', 'release_archive.py')
        transport = module('private_release_transport', 'build-private-release.py')
        folder, archive, metadata = release_inputs(arguments.receipt, archive_module, transport.preparation)
        if not arguments.check and (sys.platform != 'darwin' or os.geteuid() == 0):
            raise TransferPreparationError('Run this helper on your Mac as your normal user.')
        last_notice = time.monotonic()
        def progress(event):
            nonlocal last_notice
            now = time.monotonic()
            if now - last_notice >= 15:
                print('Checking local release archive: ' + str(event.get('processed_bytes', 0) // (1024 * 1024))
                      + ' MiB processed.', flush=True)
                last_notice = now
        print('Verifying the release archive and portable image identities locally...', flush=True)
        portable = archive_module.inspect_archive(archive, metadata, progress=progress)
        # Compile and bound both remote modules before asking for authentication.
        package('receive', metadata)
        package('load', metadata)
        if arguments.check:
            print('Release archive, image identities and transfer package=OK.')
            print('No SSH, Docker, database or server operations were run.')
            return
        path = folder / 'transfer.json'
        # Keep the lock through the outer failure/interruption handlers too, so
        # their final receipt cannot overwrite a newer retry's result.
        locks.enter_context(transfer_lock(folder))
        prior = json.loads(regular_bytes(path)) if path.exists() else {}
        same = (prior.get('token') == metadata['token']
                and prior.get('archive_sha256') == metadata['archive']['sha256'])
        if path.exists() and not same:
            raise TransferPreparationError('An existing transfer record has a different release identity; it was preserved.')
        uploaded = same and prior.get('uploaded') is True
        if arguments.load_only and not uploaded:
            raise TransferPreparationError('No successful transfer is recorded locally; inspect the retained transfer evidence first.')
        if same and prior.get('status') == 'imported':
            print('This release already has a successful import receipt; no new server operation was run.')
            return
        report = {'token': metadata['token'], 'archive_sha256': metadata['archive']['sha256'],
                  'source_revision': metadata['source_revision'], 'portable_images': portable,
                  'uploaded': uploaded, 'status': 'preparing', 'vps_installed': False,
                  'remote_directory': '/home/codex-christi/backups/frontend-release-prepared-' + metadata['token']}
        write_receipt(path, report)
        environment = transport.qa.clean_environment()
        with open('/dev/tty', 'rb', buffering=0) as terminal:
            if not uploaded:
                print('Transferring the archive; enter the project SSH password. Transfer progress starts after login.', flush=True)
                capture = folder / ('transfer-receive-' + os.urandom(4).hex() + '.log')
                with archive.open('rb') as incoming, capture.open('xb') as output:
                    os.fchmod(output.fileno(), 0o600)
                    result = transport.run_interactive_ssh(
                        ssh_command('receive', metadata), terminal, environment, 'Release archive transfer',
                        timeout=3600, stdout=output, input_stream=incoming)
                if result.returncode:
                    raise TransferPreparationError('The archive transfer did not complete; retained files need review before retrying.')
                receive_confirmation(capture, metadata)
                report.update(uploaded=True, status='received')
                write_receipt(path, report)
            print('Verifying and importing on the VPS; enter the project SSH password, then its sudo password.', flush=True)
            result = transport.run_interactive_ssh(
                ssh_command('load', metadata), terminal, environment, 'Release image import', timeout=1020)
            if result.returncode:
                raise TransferPreparationError('VPS image import did not complete; the verified archive is retained for --load-only.')
        report.update(status='imported', remote_receipt=report['remote_directory'] + '/imported-release.json')
        write_receipt(path, report)
        print('Release transfer and image import=OK; private services have not been installed.')
        print('Local transfer receipt: ' + str(path))
    except KeyboardInterrupt:
        if report is not None and path is not None:
            report.update(status='interrupted')
            write_receipt(path, report)
        print('Transfer interrupted; retained evidence and server files were kept.', file=sys.stderr)
        raise SystemExit(130)
    except Exception as error:
        safe = type(error).__name__ in {'TransferPreparationError', 'ArchiveError'}
        reason = str(error) if safe else type(error).__name__
        if report is not None and path is not None:
            report.update(status='failed', error=reason)
            write_receipt(path, report)
        print('Release transfer stopped: ' + reason, file=sys.stderr)
        raise SystemExit(1)
    finally:
        locks.close()


if __name__ == '__main__':
    main()
