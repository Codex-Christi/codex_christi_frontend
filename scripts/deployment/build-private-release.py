#!/usr/bin/env python3
"""Build the reviewed frontend with saved public settings, ready for private installation.

Run on the Mac. The owner supplies the existing SSH/sudo passwords. Only the
approved public settings cross from the VPS. No application is installed, no
database is contacted, and no Git checkout, DNS or access rule is changed.
"""

import argparse
import base64
import gzip
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import termios
import time
import zlib


ROOT = Path(__file__).resolve().parents[2]
DIRECTORY = Path(__file__).resolve().parent


def load_module(name, filename):
    specification = importlib.util.spec_from_file_location(name, DIRECTORY / filename)
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


qa = load_module('private_release_qualification', 'qualify-node26.py')
preparation = load_module('private_release_preparation', 'prepare-private-installation.py')
exporter = load_module('private_release_public_export', 'export_public_build_settings.py')
RELEASE_LABEL = 'codex.christi.prepared-release'
SOURCE_LABEL = 'codex.christi.source-package'
HOST = 'codex-christi@216.22.53.127'

STAGE_EXPORT = r'''
import base64, hashlib, json, os, pwd, re, sys, zlib
from pathlib import Path
print('Sudo accepted; validating saved frontend settings...', flush=True)
encoded = sys.argv[1]
if len(encoded) > 100000:
    raise SystemExit('Public-settings preparation package is too large.')
decoder = zlib.decompressobj()
raw = decoder.decompress(base64.b64decode(encoded, validate=True), 100001)
if len(raw) > 100000 or decoder.unconsumed_tail or not decoder.eof or decoder.unused_data:
    raise SystemExit('Public-settings preparation package is invalid.')
payload = json.loads(raw)
if set(payload) != {'source', 'sha256', 'checkpoint', 'token'}:
    raise SystemExit('Public-settings preparation package has unexpected entries.')
if not re.fullmatch(r'[a-f0-9]{12}', payload['token']):
    raise SystemExit('Public-settings preparation token is invalid.')
source = payload['source'].encode()
if hashlib.sha256(source).hexdigest() != payload['sha256']:
    raise SystemExit('Public-settings exporter checksum differs.')
scope = {'__name__': 'public_build_settings_export', '__file__': '<public_build_settings_export>'}
exec(compile(source, scope['__file__'], 'exec'), scope)
try:
    result = scope['export_settings'](payload['checkpoint'])
    data = json.dumps(result, sort_keys=True, separators=(',', ':')).encode()
    if len(data) > 65536:
        raise SystemExit('The approved public-settings export is unexpectedly large.')
    target = Path(payload['checkpoint']) / ('public-build-' + payload['token'] + '.json')
    owner = pwd.getpwnam('codex-christi')
    descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'wb') as output:
        os.fchown(output.fileno(), owner.pw_uid, owner.pw_gid)
        output.write(data)
    print('Approved public build settings prepared; keys=' + str(len(result['public'])) + '; values withheld.', flush=True)
except scope['ExportError'] as error:
    raise SystemExit('Public-settings preparation stopped: ' + str(error))
except (OSError, ValueError, TypeError, KeyError) as error:
    raise SystemExit('Public-settings preparation stopped: ' + type(error).__name__)
'''

FETCH_EXPORT = r'''
import os, re, stat, sys
from pathlib import Path
directory, token, mode = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
if (not re.fullmatch(r'/home/codex-christi/backups/frontend-proxy-pass2-preflight-[A-Za-z0-9_-]{6,80}', str(directory))
        or not re.fullmatch(r'[a-f0-9]{12}', token) or mode not in {'fetch', 'remove'}
        or not directory.is_dir() or directory.resolve() != directory):
    raise SystemExit('Public-settings export path is invalid.')
path = directory / ('public-build-' + token + '.json')
if mode == 'remove':
    path.unlink(missing_ok=True)
else:
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as source:
        info = os.fstat(source.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_size > 65536
                or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600):
            raise SystemExit('Public-settings export ownership/type is invalid.')
        data = source.read(65537)
    if len(data) > 65536:
        raise SystemExit('Public-settings export is too large.')
    try:
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
    finally:
        path.unlink()
'''


class BuildError(RuntimeError):
    pass


def checkpoint_path(value):
    if not isinstance(value, str) or not re.fullmatch(
            r'/home/codex-christi/backups/frontend-proxy-pass2-preflight-[A-Za-z0-9_-]{6,80}', value):
        raise BuildError('Use the exact successful Pass 2 preflight checkpoint.')
    return value


def inputs():
    return preparation.local_inputs()


def hash_file(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as source:
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def serialize_public(public):
    if not isinstance(public, dict) or not public or not set(public) <= exporter.PUBLIC_KEYS:
        raise BuildError('The export contains an unsupported public-setting name.')
    lines = []
    for key, value in sorted(public.items()):
        if (not isinstance(value, str) or len(value) > 4096 or "'" in value
                or any(ord(character) < 32 or ord(character) == 127 for character in value)):
            raise BuildError('A public setting cannot be represented as literal dotenv data.')
        lines.append(key + "='" + value + "'\n")
    return ''.join(lines).encode()


def run_interactive_ssh(arguments, terminal, environment, stage, timeout=120, stdout=None, stderr=None,
                        *, input_stream=None):
    """Keep password prompts undisturbed, with bounded waits and terminal recovery."""
    terminal_fd = saved_terminal = None
    try:
        candidate = terminal.fileno()
        if os.isatty(candidate):
            terminal_fd = candidate
            saved_terminal = termios.tcgetattr(candidate)
    except (AttributeError, OSError, TypeError, ValueError, termios.error):
        pass
    process = subprocess.Popen(arguments, stdin=terminal if input_stream is None else input_stream,
                               env=environment, stdout=stdout, stderr=stderr)
    started = time.monotonic()
    succeeded = False
    try:
        while True:
            try:
                code = process.wait(timeout=1)
                succeeded = code == 0
                return subprocess.CompletedProcess(arguments, code)
            except subprocess.TimeoutExpired:
                now = time.monotonic()
                if now - started >= timeout:
                    raise BuildError(stage + ' exceeded ' + str(timeout)
                                     + ' seconds; no Docker build was started.')
    finally:
        try:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
        finally:
            if saved_terminal is not None:
                if not succeeded:
                    try:
                        termios.tcflush(terminal_fd, termios.TCIFLUSH)
                    except (OSError, termios.error):
                        pass
                try:
                    termios.tcsetattr(terminal_fd, termios.TCSANOW, saved_terminal)
                except (OSError, termios.error):
                    pass


def fetch_settings(checkpoint, folder):
    """Use ordinary SSH sessions; capture only filtered JSON privately."""
    source = preparation.read_regular(DIRECTORY / 'export_public_build_settings.py')
    payload = {'source': source.decode(), 'sha256': hashlib.sha256(source).hexdigest(),
               'checkpoint': checkpoint_path(checkpoint), 'token': folder.name.removeprefix('prepared-')}
    encoded = base64.b64encode(zlib.compress(json.dumps(payload, separators=(',', ':')).encode(), 9)).decode()
    if len(encoded) > 100000:
        raise BuildError('The public-settings preparation package is too large.')
    environment = qa.clean_environment()
    print('Preparing approved public settings; SSH and sudo ask for the existing project password...', flush=True)
    common = ['ssh', '-S', 'none', '-o', 'ControlMaster=no', '-o', 'ControlPersist=no',
              '-o', 'StrictHostKeyChecking=yes', '-o', 'PubkeyAuthentication=no',
              '-o', 'PreferredAuthentications=password', '-o', 'NumberOfPasswordPrompts=2',
              '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3']
    remote = "printf '%s\\n' 'SSH connected; requesting sudo authentication.' && sudo -k && "
    remote += 'sudo timeout --foreground 20s python3 -u -c ' + shlex.quote(STAGE_EXPORT) + ' ' + shlex.quote(encoded)
    log_path = folder / 'public-settings-ssh.log'
    captured = folder / 'public-settings-export.json'
    staged = fetched = False
    try:
        with open('/dev/tty', 'rb', buffering=0) as terminal:
            result = run_interactive_ssh([*common, '-tt', HOST, remote], terminal, environment,
                                         'SSH and sudo authentication')
            if result.returncode:
                raise BuildError('Approved public-settings preparation failed; no build was started.')
            staged = True
            print('Fetching the filtered settings over a separate SSH connection; enter the SSH password once more.', flush=True)
            command = 'python3 -c ' + shlex.quote(FETCH_EXPORT) + ' ' + shlex.quote(checkpoint)
            command += ' ' + shlex.quote(payload['token']) + ' fetch'
            with captured.open('xb') as output, log_path.open('xb') as diagnostic:
                os.fchmod(output.fileno(), 0o600)
                os.fchmod(diagnostic.fileno(), 0o600)
                result = run_interactive_ssh([*common, '-T', HOST, command], terminal, environment,
                                             'Private public-settings transfer', stdout=output, stderr=diagnostic)
        if result.returncode or captured.stat().st_size > 65536:
            raise BuildError('The approved public-settings transfer failed; values were not printed.')
        fetched = True
        try:
            response = json.loads(captured.read_bytes())
        except (ValueError, UnicodeError):
            raise BuildError('The approved public-settings response is invalid; values were not printed.') from None
        if (not isinstance(response, dict) or set(response) != {'public', 'metadata'}
                or not isinstance(response['metadata'], dict)
                or response['metadata'].get('checkpoint') != checkpoint):
            raise BuildError('The approved public-settings response has inconsistent metadata.')
        serialize_public(response['public'])
        return response
    finally:
        if staged and not fetched:
            qa.write_private(folder / 'transport-cleanup.json', (json.dumps({
                'warnings': ['Removal of the small filtered public export was not confirmed.'],
                'temporary_export': checkpoint + '/public-build-' + payload['token'] + '.json'}, indent=2) + '\n').encode())
            print('Filtered-export cleanup needs review; see the private transport-cleanup.json.', flush=True)


def cleanup_scoped_images(job, images, token):
    warnings = []
    for image in reversed(list(images.values())):
        try:
            detail = job.inspect('image', image)
            if detail.get('Config', {}).get('Labels', {}).get(RELEASE_LABEL) != token:
                warnings.append('Image ownership did not match: ' + image)
                continue
            subprocess.run(['docker', 'image', 'rm', image], capture_output=True, timeout=30,
                           env=job.environment, check=True)
        except (OSError, ValueError, subprocess.SubprocessError):
            warnings.append('Image removal was not confirmed: ' + image)
    return warnings


def verify_image(job, reference, token, fingerprint):
    detail = job.inspect('image', reference)
    config = detail.get('Config') or {}
    labels = config.get('Labels') or {}
    environment = dict(entry.split('=', 1) for entry in config.get('Env') or [] if '=' in entry)
    if ((detail.get('Os'), detail.get('Architecture')) != ('linux', 'amd64')
            or not re.fullmatch(r'sha256:[a-f0-9]{64}', detail.get('Id', ''))
            or labels.get('org.opencontainers.image.revision') != preparation.REVISION
            or labels.get(RELEASE_LABEL) != token or labels.get(SOURCE_LABEL) != fingerprint
            or environment.get('APP_REVISION') != preparation.REVISION
            or environment.get('NODE_VERSION') != '26.13.1'):
        raise BuildError('A release image has inconsistent platform, source or Node identity.')
    return {'reference': reference, 'id': detail['Id'], 'bytes': detail['Size'],
            'platform': 'linux/amd64', 'node_version': '26.13.1'}


def pull_qualified_node(job):
    # Pull the tested digest itself, so a later moving-tag update cannot change
    # this release or force qualification of a different image unexpectedly.
    reference = preparation.NODE_IMAGE
    job.run(['docker', 'pull', '--platform', 'linux/amd64', reference], 'Read the qualified official Node image', 600)
    detail = job.inspect('image', reference)
    digest = reference.rsplit('@', 1)[1]
    if ((detail.get('Os'), detail.get('Architecture')) != ('linux', 'amd64')
            or not any(re.fullmatch(r'(?:docker\.io/library/)?node@' + re.escape(digest), item)
                       for item in detail.get('RepoDigests', []))):
        raise BuildError('The qualified Node image platform or official digest could not be verified.')
    return reference


def compress_archive(source, target):
    print('Compressing and verifying the release archive...', flush=True)
    partial = target.with_suffix(target.suffix + '.partial')
    original = hashlib.sha256()
    processed = 0
    last_notice = time.monotonic()
    with source.open('rb') as incoming, partial.open('xb') as output:
        os.fchmod(output.fileno(), 0o600)
        with gzip.GzipFile(filename='', mode='wb', fileobj=output, compresslevel=1, mtime=0) as packed:
            while chunk := incoming.read(1024 * 1024):
                original.update(chunk)
                packed.write(chunk)
                processed += len(chunk)
                if time.monotonic() - last_notice >= 15:
                    print('Compressing release archive: ' + str(processed // 1024 // 1024)
                          + ' MiB processed', flush=True)
                    last_notice = time.monotonic()
    verified = hashlib.sha256()
    with gzip.open(partial, 'rb') as restored:
        while chunk := restored.read(1024 * 1024):
            verified.update(chunk)
    if verified.hexdigest() != original.hexdigest():
        raise BuildError('The compressed release archive did not verify.')
    os.replace(partial, target)
    source.unlink()
    return {'filename': target.name, 'sha256': hash_file(target), 'bytes': target.stat().st_size,
            'uncompressed_sha256': original.hexdigest()}


def build_release(checkpoint):
    checkpoint = checkpoint_path(checkpoint)
    approved_inputs = inputs()
    parent = ROOT / '.deploy/releases'
    if any(path.is_symlink() for path in (parent, *parent.parents)):
        raise BuildError('The private release directory contains a symbolic link.')
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    token = os.urandom(6).hex()
    folder = parent / ('prepared-' + token)
    folder.mkdir(mode=0o700)
    job = qa.Qualification(folder)
    images = {role: 'codex-christi-' + ('next' if role == 'runtime' else 'datastore-check')
              + ':prepared-' + token for role in ('runtime', 'checker')}
    built = {}
    report = {'status': 'preparing', 'source_kind': 'deployed-baseline-with-reviewed-deployment-overlays',
              'full_source_is_git_commit': False, 'source_revision': preparation.REVISION,
              'base_source_revision': preparation.REVISION, 'node_image': preparation.NODE_IMAGE,
              'platform': 'linux/amd64', 'vps_installed': False, 'preflight_checkpoint': checkpoint,
              'prepared_token': token, 'input_manifest': approved_inputs}
    public_file = folder / 'production-public.env'
    try:
        job.stage = 'Read approved public build settings'
        response = fetch_settings(checkpoint, folder)
        metadata = response['metadata']
        if metadata.get('input_manifest') != approved_inputs:
            raise BuildError('The current reviewed inputs differ from the successful VPS preflight.')
        data = serialize_public(response['public'])
        public_hash = hashlib.sha256(json.dumps(
            response['public'], sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        if (metadata.get('source_revision') != preparation.REVISION
                or metadata.get('node_image') != preparation.NODE_IMAGE
                or metadata.get('checkpoint') != checkpoint
                or metadata.get('public_settings_sha256') != public_hash
                or metadata.get('public_keys') != sorted(response['public'])
                or metadata.get('payment_mode_matches') is not True
                or metadata.get('public_client_id_matches') is not True):
            raise BuildError('The exported public settings have inconsistent verification metadata.')
        qa.write_private(public_file, data)
        report['public_keys'] = sorted(response['public'])
        report['public_settings_sha256'] = public_hash
        report['export_metadata'] = {key: metadata[key] for key in (
            'checkpoint', 'source_environment', 'report_sha256', 'input_manifest_sha256',
            'environment_sha256', 'payment_mode_matches', 'public_client_id_matches') if key in metadata}
        job.stage = 'Package verified application source'
        print(job.stage + '...', flush=True)
        overlays = qa.snapshot(folder / 'source', qa.source_files())
        if any(overlays.get(name) != approved_inputs['files'].get('frontend/' + name)
               for name in preparation.OVERLAYS):
            raise BuildError('A tested source overlay changed during release preparation.')
        report['overlay_sha256'] = overlays
        report['source_context_sha256'] = hash_file(folder / 'source-context.tar')
        fingerprint = hashlib.sha256(json.dumps({key: report[key] for key in (
            'base_source_revision', 'node_image', 'overlay_sha256', 'source_context_sha256',
            'public_settings_sha256')}, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        report['source_package_sha256'] = fingerprint
        job.select_local_docker()
        job.run(['docker', 'info'], 'Check local Docker access', 20)
        node = pull_qualified_node(job)
        for role, target in (('runtime', 'runtime'), ('checker', 'datastore-check')):
            arguments = ['docker', 'build', '--builder', 'default', '--load', '--platform', 'linux/amd64',
                         '--file', 'Dockerfile', '--target', target,
                         '--build-arg', 'NODE_IMAGE=' + node, '--build-arg', 'APP_REVISION=' + preparation.REVISION,
                         '--label', RELEASE_LABEL + '=' + token, '--label', SOURCE_LABEL + '=' + fingerprint,
                         '--tag', images[role]]
            if role == 'runtime':
                # A BuildKit secret's CONTENT does not invalidate a cached RUN.
                # Recompile Next with these real public values, keeping deps cached.
                arguments += ['--no-cache-filter', 'builder', '--secret', 'id=production_env,src=' + str(public_file)]
            job.run([*arguments, '-'], 'Build real-settings frontend ' + role, 2400,
                    input_path=folder / 'source-context.tar')
            built[role] = images[role]
            report.setdefault('images', {})[role] = verify_image(job, images[role], token, fingerprint)
        raw = folder / 'frontend-release.tar'
        job.run(['docker', 'image', 'save', '--platform', 'linux/amd64', '--output', str(raw),
                 *images.values()], 'Save the matching release images', 600)
        job.stage = 'Compress and verify release archive'
        report['archive'] = compress_archive(raw, folder / 'frontend-release.tar.gz')
        qa.write_private(folder / 'frontend-release.tar.gz.sha256',
                         (report['archive']['sha256'] + '  frontend-release.tar.gz\n').encode())
        report['status'] = 'built'
    except (OSError, ValueError, KeyError, BuildError, qa.CheckError,
            preparation.PreparationError, subprocess.SubprocessError) as error:
        report.update(status='failed', failed_stage=job.stage,
                      error=str(error) if isinstance(error, (BuildError, qa.CheckError, preparation.PreparationError))
                      else type(error).__name__)
    except KeyboardInterrupt:
        report.update(status='failed', failed_stage=job.stage, error='Release preparation was interrupted.')
    finally:
        warnings = []
        if report['status'] != 'built':
            warnings += cleanup_scoped_images(job, built, token)
            for name in ('frontend-release.tar', 'frontend-release.tar.gz.partial'):
                (folder / name).unlink(missing_ok=True)
        for name in ('production-public.env', 'public-settings-export.json'):
            (folder / name).unlink(missing_ok=True)
        try:
            report['bulk_input_cleanup'] = qa.discard_build_inputs(folder)
        except (OSError, qa.CheckError) as error:
            warnings.append('Source inputs retained: ' + type(error).__name__)
        report['cleanup_warnings'] = warnings
        report['steps'] = job.steps
        qa.write_private(folder / 'release.json', (json.dumps(report, indent=2) + '\n').encode())
    print('Private release receipt: ' + str(folder / 'release.json'), flush=True)
    if report['status'] != 'built':
        raise BuildError(report['error'])
    print('Real-settings runtime and matching checker=BUILT; Linux/amd64; Node 26.13.1', flush=True)
    print('Verified compressed archive: ' + str(folder / report['archive']['filename']), flush=True)
    print('Temporary settings and source copies removed; release images, archive and evidence retained.', flush=True)
    print('VPS installation, databases, Git history, workflows, DNS and public traffic=unchanged', flush=True)
    return folder


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('checkpoint', help='Exact successful Pass 2 preflight checkpoint')
    parser.add_argument('--check', action='store_true', help='Check local inputs only, without SSH or Docker')
    args = parser.parse_args()
    try:
        checkpoint_path(args.checkpoint)
        if args.check:
            inputs()
            print('Real-release local inputs=OK; qualified source/Node and three-repository manifest retained.')
            print('No SSH, Docker or database operations were run.')
            return
        if sys.platform != 'darwin' or os.geteuid() == 0:
            raise BuildError('Run this helper on your Mac as your normal user.')
        os.umask(0o077)
        build_release(args.checkpoint)
    except (OSError, ValueError, BuildError, qa.CheckError, preparation.PreparationError,
            subprocess.SubprocessError) as error:
        reason = str(error) if isinstance(error, (BuildError, qa.CheckError, preparation.PreparationError)) else type(error).__name__
        print('Real-release preparation stopped: ' + reason, file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
