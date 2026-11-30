"""Receive and import one verified frontend release; never start services.

The Mac wrapper supplies this source and its archive verifier over authenticated
SSH. Only the receive mode reads standard input. Docker access is confined to
the root-owned load phase, after archive and image identity checks.
"""

from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

import release_archive


PROJECT = Path('/home/codex-christi')
ACCOUNT = 'codex-christi'
DOCKER = ['docker', '--host', 'unix:///var/run/docker.sock']
ENVIRONMENT = {'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
               'LANG': 'C', 'LC_ALL': 'C'}
CHUNK = 1024 * 1024
LOG_LIMIT = 16 * CHUNK
JSON_LIMIT = 2 * CHUNK


class TransferError(RuntimeError):
    """A fixed message safe to show on the owner's terminal."""


def _notice(message):
    print(message, file=sys.stderr, flush=True)


def _metadata(value):
    try:
        result = release_archive.validate_receipt(value)
    except (release_archive.ArchiveError, ValueError, TypeError, KeyError):
        raise TransferError('The prepared release metadata is invalid.') from None
    if result != value:
        raise TransferError('Use the normalized prepared release metadata.')
    return result


def _owner():
    try:
        owner = pwd.getpwnam(ACCOUNT)
    except KeyError:
        raise TransferError('The existing project account is unavailable.') from None
    if Path(owner.pw_dir) != PROJECT:
        raise TransferError('The project account home does not match the agreed location.')
    return owner


def _no_link_directories(path):
    for current in reversed((path, *path.parents)):
        info = current.lstat()
        if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
            raise TransferError('A release directory is missing or contains a symbolic link.')


def _directory(path, owner, *, private=False):
    _no_link_directories(path)
    info = path.lstat()
    mode = stat.S_IMODE(info.st_mode)
    if info.st_uid != owner.pw_uid or mode & 0o022 or (private and mode != 0o700):
        raise TransferError('Release directory ownership or permissions do not match.')


def destination(metadata):
    return PROJECT / 'backups' / ('frontend-release-prepared-' + metadata['token'])


def _open_private(path, owner, *, limit=None):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != owner.pw_uid
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1
                or (limit is not None and info.st_size > limit)):
            raise TransferError('A release file has invalid ownership, permissions or type.')
        return os.fdopen(descriptor, 'rb')
    except BaseException:
        os.close(descriptor)
        raise


def _new_private(path, owner):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(descriptor, 0o600)
        if os.geteuid() == 0:
            os.fchown(descriptor, owner.pw_uid, owner.pw_gid)
        return os.fdopen(descriptor, 'wb')
    except BaseException:
        os.close(descriptor)
        raise


def _write_json(path, value, owner, *, replace=False):
    if replace and path.exists():
        with _open_private(path, owner, limit=JSON_LIMIT):
            pass
    temporary = path.with_name('.' + path.name + '.tmp')
    with _new_private(temporary, owner) as output:
        output.write((json.dumps(value, sort_keys=True, indent=2) + '\n').encode())
        output.flush()
        os.fsync(output.fileno())
    if replace:
        os.replace(temporary, path)
    else:
        # Refuse to replace an existing final name, even during a retry.
        os.link(temporary, path, follow_symlinks=False)
        temporary.unlink()


def _failure(directory, owner, phase, error):
    try:
        _write_json(directory / (phase + '-failure.json'), {
            'status': 'failed', 'phase': phase, 'error_type': type(error).__name__,
            'time_utc': datetime.now(timezone.utc).isoformat(),
            'services_changed': False,
        }, owner, replace=True)
    except (OSError, ValueError, TransferError):
        pass


def receive(value, stream=None):
    """Create a new private destination and copy exactly one gzip archive."""
    metadata, owner = _metadata(value), _owner()
    if os.geteuid() != owner.pw_uid:
        raise TransferError('Archive reception must run as the existing project account.')
    _directory(PROJECT, owner)
    _directory(PROJECT / 'backups', owner)
    archive = metadata['archive']
    # The final import also needs room for the image contents and a safety margin.
    images = sum(item.get('bytes', 2 * archive['bytes']) for item in metadata['images'].values())
    if shutil.disk_usage(PROJECT).free < archive['bytes'] + images + 1024 ** 3:
        raise TransferError('The VPS has insufficient free space for this release and its images.')
    directory = destination(metadata)
    try:
        directory.mkdir(mode=0o700)
    except FileExistsError:
        raise TransferError('This release destination already exists; do not overwrite it.') from None
    _directory(directory, owner, private=True)
    source = sys.stdin.buffer if stream is None else stream
    processed, digest, last_notice = 0, hashlib.sha256(), time.monotonic()
    try:
        _write_json(directory / 'metadata.json', metadata, owner)
        _notice('Receiving the verified frontend archive into its private release directory...')
        partial = directory / (archive['filename'] + '.partial')
        with _new_private(partial, owner) as output:
            while processed < archive['bytes']:
                chunk = source.read(min(CHUNK, archive['bytes'] - processed))
                if not chunk:
                    raise TransferError('The archive transfer ended before all expected bytes arrived.')
                output.write(chunk)
                digest.update(chunk)
                processed += len(chunk)
                now = time.monotonic()
                if now - last_notice >= 15:
                    _notice('Receiving release archive: ' + str(processed // CHUNK) + ' MiB received')
                    last_notice = now
            if source.read(1):
                raise TransferError('The archive transfer contained unexpected extra bytes.')
            output.flush()
            os.fsync(output.fileno())
        if digest.hexdigest() != archive['sha256']:
            raise TransferError('The received archive checksum does not match the prepared release.')
        os.link(partial, directory / archive['filename'], follow_symlinks=False)
        partial.unlink()
        report = {'status': 'received', 'token': metadata['token'], 'directory': str(directory),
                  'archive_sha256': archive['sha256'], 'archive_bytes': processed,
                  'services_changed': False}
        _write_json(directory / 'received-release.json', report, owner)
        _notice('Received archive bytes and SHA-256=verified; no images or services changed.')
        return report
    except BaseException as error:
        _failure(directory, owner, 'receive', error)
        raise


def _stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def _docker(arguments, log, *, output=None, source=None, timeout=60, stage=None):
    """Bound native output/time; never let native diagnostics reach the terminal."""
    target = log if output is None else output
    process = subprocess.Popen([*DOCKER, *arguments], stdin=subprocess.DEVNULL if source is None else source,
                               stdout=target, stderr=log, env=ENVIRONMENT)
    started = last_notice = time.monotonic()
    try:
        while True:
            try:
                code = process.wait(timeout=1)
                break
            except subprocess.TimeoutExpired:
                now = time.monotonic()
                if now - started >= timeout:
                    raise TransferError('A release image command exceeded its time limit; inspect the private import log.')
                if (os.fstat(log.fileno()).st_size > LOG_LIMIT
                        or (output is not None and os.fstat(output.fileno()).st_size > JSON_LIMIT)):
                    raise TransferError('A release image command exceeded its output limit; inspect the private import log.')
                if stage and now - last_notice >= 15:
                    _notice(stage + ': still running (' + str(int(now - started)) + ' seconds)')
                    last_notice = now
        if (os.fstat(log.fileno()).st_size > LOG_LIMIT
                or (output is not None and os.fstat(output.fileno()).st_size > JSON_LIMIT)):
            raise TransferError('A release image command exceeded its output limit; inspect the private import log.')
        return code
    finally:
        _stop(process)


def _inspect(reference, log, directory):
    with tempfile.TemporaryFile(mode='w+b', dir=directory) as output:
        code = _docker(['image', 'ls', '--no-trunc', '--filter', 'reference=' + reference,
                        '--format', '{{json .}}'], log, output=output)
        if code:
            raise TransferError('Prepared image presence could not be checked; no import was attempted.')
        output.seek(0)
        try:
            rows = [json.loads(line) for line in output.read(JSON_LIMIT + 1).splitlines()]
        except (ValueError, UnicodeError):
            raise TransferError('Docker returned invalid prepared image listing metadata.') from None
        if not rows:
            return None
        repository, tag = reference.rsplit(':', 1)
        if (len(rows) != 1 or not isinstance(rows[0], dict)
                or rows[0].get('Repository') != repository or rows[0].get('Tag') != tag
                or not isinstance(rows[0].get('ID'), str)
                or re.fullmatch(r'sha256:[a-f0-9]{64}', rows[0]['ID']) is None):
            raise TransferError('Docker returned an unexpected prepared image listing.')
        listed_id = rows[0]['ID']
        output.seek(0)
        output.truncate()
        if _docker(['image', 'inspect', reference], log, output=output):
            raise TransferError('An existing prepared image could not be inspected; no import was attempted.')
        output.seek(0)
        try:
            value = json.loads(output.read(JSON_LIMIT + 1))
        except (ValueError, UnicodeError):
            raise TransferError('Docker returned invalid release image metadata.') from None
        if not isinstance(value, list) or len(value) != 1 or not isinstance(value[0], dict):
            raise TransferError('Docker returned unexpected release image metadata.')
        if value[0].get('Id') != listed_id:
            raise TransferError('A prepared image changed during its identity check; no import was attempted.')
        return value[0]


def _verified_images(metadata, portable, log, directory):
    verified = {}
    for role, expected in metadata['images'].items():
        detail = _inspect(expected['reference'], log, directory)
        if detail is None:
            verified[role] = None
            continue
        try:
            identifier = release_archive.verify_loaded_image(detail, role, metadata, portable)
        except release_archive.ArchiveError:
            raise TransferError('A prepared image tag already exists with conflicting release contents.') from None
        verified[role] = {'reference': expected['reference'], 'id': identifier,
                          'platform': metadata['platform'], 'node_version': expected['node_version']}
    return verified


def _archive_progress():
    last_notice = time.monotonic()
    def report(value):
        nonlocal last_notice
        now = time.monotonic()
        if now - last_notice >= 15:
            processed = value.get('processed_bytes', 0)
            _notice('Verifying received release archive: ' + str(processed // CHUNK) + ' MiB processed')
            last_notice = now
    return report


def load(value):
    """Validate then import the matching pair, retaining existing runtime state."""
    metadata, owner = _metadata(value), _owner()
    if os.geteuid() != 0:
        raise TransferError('Image import requires the project account to authenticate sudo.')
    _directory(PROJECT, owner)
    _directory(PROJECT / 'backups', owner)
    directory = destination(metadata)
    _directory(directory, owner, private=True)
    with _open_private(directory / 'metadata.json', owner, limit=JSON_LIMIT) as source:
        try:
            saved = json.loads(source.read(JSON_LIMIT + 1))
        except (ValueError, UnicodeError):
            raise TransferError('The received release metadata is invalid.') from None
    if saved != metadata:
        raise TransferError('The received metadata differs from the prepared release.')
    lock_path = directory / 'import.lock'
    descriptor = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        lock = os.fstat(descriptor)
        if (not stat.S_ISREG(lock.st_mode) or lock.st_nlink != 1
                or stat.S_IMODE(lock.st_mode) != 0o600 or lock.st_uid not in {0, owner.pw_uid}):
            raise TransferError('The release import lock is invalid.')
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise TransferError('Another import of this prepared release is still running.') from None
        try:
            log_path = directory / 'import.log'
            if log_path.exists():
                with _open_private(log_path, owner, limit=LOG_LIMIT):
                    pass
                log_descriptor = os.open(log_path, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW)
                log = os.fdopen(log_descriptor, 'ab', buffering=0)
            else:
                log = _new_private(log_path, owner)
            with log, _open_private(directory / metadata['archive']['filename'], owner) as archive:
                _notice('Verifying the received archive and its two portable image identities...')
                try:
                    portable = release_archive.inspect_archive(archive, metadata, progress=_archive_progress())
                except release_archive.ArchiveError:
                    raise TransferError('Received archive validation failed before Docker import.') from None
                _notice('Checking Docker access and existing prepared image tags...')
                if _docker(['info', '--format', '{{.ServerVersion}}'], log):
                    raise TransferError('The local VPS Docker daemon is unavailable; no images were imported.')
                existing = _verified_images(metadata, portable, log, directory)
                if not all(existing.values()):
                    needed = sum(item.get('bytes', 2 * metadata['archive']['bytes'])
                                 for role, item in metadata['images'].items() if existing[role] is None)
                    if shutil.disk_usage(PROJECT).free < needed + 1024 ** 3:
                        raise TransferError('The VPS no longer has enough free space to import this release safely.')
                    _notice('Loading the verified frontend runtime and matching checker images...')
                    archive.seek(0)
                    if _docker(['image', 'load', '--platform', 'linux/amd64'], log, source=archive,
                               timeout=600, stage='Importing prepared frontend images'):
                        raise TransferError('The verified image import failed; inspect the private import log.')
                else:
                    _notice('Both exact prepared images are already loaded; reusing them.')
                images = _verified_images(metadata, portable, log, directory)
                if not all(images.values()):
                    raise TransferError('The expected frontend image pair was not available after import.')
            report = {'status': 'imported', 'token': metadata['token'], 'directory': str(directory),
                      'source_revision': metadata['source_revision'],
                      'source_package_sha256': metadata['source_package_sha256'],
                      'platform': metadata['platform'], 'node_image': metadata['node_image'],
                      'archive': metadata['archive'], 'images': images,
                      'portable_images': portable, 'services_changed': False,
                      'time_utc': datetime.now(timezone.utc).isoformat()}
            _write_json(directory / 'imported-release.json', report, owner, replace=True)
            _notice('Frontend image pair=imported and verified; services, networks and databases=unchanged.')
            return report
        except BaseException as error:
            _failure(directory, owner, 'import', error)
            raise
    finally:
        os.close(descriptor)


def run(mode, metadata):
    try:
        if mode == 'receive':
            report = receive(metadata)
        elif mode == 'load':
            report = load(metadata)
        else:
            raise TransferError('Unsupported prepared-release transfer mode.')
    except TransferError:
        raise
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        raise TransferError('Prepared-release transfer stopped; inspect its private failure receipt or import log.') from None
    print('RELEASE_TRANSFER_RECEIPT=' + json.dumps(report, sort_keys=True, separators=(',', ':')), flush=True)
    return report
