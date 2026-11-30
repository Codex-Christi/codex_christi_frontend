#!/usr/bin/env python3
"""Remove unused installation scratch copies; keep releases and recovery data.

Run on the Mac with the installed release.json. The default is a read-only
scratch audit; --audit-layout reads folder metadata and references. Use
--standardize-layout for the reviewed private operating-file copies and archive.
SSH and sudo remain interactive and quiet during typing.
No Docker mutation, database operation, service restart or Git change is used.
"""

import argparse
import base64
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import zlib


ROOT = Path(__file__).resolve().parents[2] if __name__ != 'private_release_cleanup' else None
PROJECT = Path('/home/codex-christi')
SCRATCH = re.compile(r'(?:runtime-candidate-[a-f0-9]{8}\.env|source-dotenv-[a-f0-9]{8}\.(?:env|json)|compose-rendering-(?:check\.json|empty\.env))')
SERVICES = {
    'codex-christi-next': ('codexchristi', 'docker-compose.yml', 'frontend'),
    'codex-christi-nginx': ('codex-nginx', 'docker-compose.yml', 'nginx'),
    'jambo-codex-dev-edge': ('/opt/jambo-codex-dev-edge', 'compose.yml', 'edge'),
}
DOCKER = ['docker', '--host', 'unix:///var/run/docker.sock']
ENVIRONMENT = {'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
               'HOME': '/root', 'LANG': 'C', 'LC_ALL': 'C'}
# Deliberately excludes application environment values, commands and logs.
FORMAT = ('{"id":{{json .Id}},"name":{{json .Name}},"running":{{json .State.Running}},'
          '"restart_policy":{{json .HostConfig.RestartPolicy.Name}},'
          '"mounts":{{json .Mounts}},{{with (index .Config "Labels")}}'
          '"working_directory":{{json (index . "com.docker.compose.project.working_dir")}},'
          '"project":{{json (index . "com.docker.compose.project")}},'
          '"service":{{json (index . "com.docker.compose.service")}},'
          '"files":{{json (index . "com.docker.compose.project.config_files")}},'
          '"token":{{json (index . "codex.christi.private-install")}}'
          '{{else}}"working_directory":null,"project":null,"service":null,"files":null,"token":null{{end}}}')


class CleanupError(RuntimeError):
    pass


def plain_directory(path):
    path = Path(path)
    if not path.is_absolute():
        raise CleanupError('A cleanup directory is not absolute.')
    for part in (path, *path.parents):
        detail = part.lstat()
        if not stat.S_ISDIR(detail.st_mode) or stat.S_ISLNK(detail.st_mode):
            raise CleanupError('A cleanup directory is missing or redirected.')


def identity(detail):
    return (detail.st_dev, detail.st_ino, detail.st_size, detail.st_mtime_ns,
            detail.st_ctime_ns, detail.st_uid, detail.st_gid, detail.st_mode, detail.st_nlink)


def small_bytes(path):
    path = Path(path)
    plain_directory(path.parent)
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as source:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > 1_000_000 or before.st_nlink != 1:
            raise CleanupError('A cleanup input has an unsupported type or size.')
        data = source.read(1_000_001)
        if identity(before) != identity(os.fstat(source.fileno())):
            raise CleanupError('A cleanup input changed during inspection.')
    if identity(before) != identity(path.lstat()) or len(data) > 1_000_000:
        raise CleanupError('A cleanup input changed during inspection.')
    return data


@contextmanager
def release_lock(project, owner_uid):
    plain_directory(project)
    # Existing lock only: never create, truncate, replace or change its owner.
    descriptor = os.open(project / '.codex-christi-release.lock', os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb+') as lock:
        detail = os.fstat(descriptor)
        if (not stat.S_ISREG(detail.st_mode) or detail.st_nlink != 1
                or detail.st_uid not in {0, owner_uid} or detail.st_mode & 0o022):
            raise CleanupError('The shared release lock has unexpected metadata.')
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise CleanupError('Another frontend or proxy operation is running; no cleanup was started.') from None
        yield


def docker(arguments):
    # Only metadata reads are accepted here; subprocess errors never print raw output.
    if arguments[:2] != ['container', 'ls'] and arguments[:2] != ['container', 'inspect']:
        raise CleanupError('Unsupported Docker audit operation.')
    with tempfile.TemporaryFile() as output:
        result = subprocess.run([*DOCKER, *arguments], stdin=subprocess.DEVNULL, stdout=output,
                                stderr=subprocess.DEVNULL, timeout=40, env=ENVIRONMENT)
        if result.returncode or output.tell() > 4_000_000:
            raise CleanupError('The Docker metadata audit failed; no scratch files were removed.')
        output.seek(0)
        return output.read(4_000_001).decode()


def containers():
    ids = docker(['container', 'ls', '-aq', '--no-trunc']).splitlines()
    if not ids or len(ids) > 128 or any(not re.fullmatch(r'[a-f0-9]{64}', value) for value in ids):
        raise CleanupError('The container inventory needs review.')
    rows = [json.loads(line) for line in docker(['container', 'inspect', '--format', FORMAT, *ids]).splitlines()]
    if len(rows) != len(ids) or {row['id'] for row in rows} != set(ids):
        raise CleanupError('The container inventory changed during inspection.')
    return rows


def protected(candidate, rows, configuration):
    for row in rows:
        for mount in row.get('mounts') or []:
            source = Path(mount['Source'])
            if source == candidate or source in candidate.parents:
                return True
        for name in (row.get('files') or '').split(','):
            if name and Path(name) == candidate:
                return True
    # References may use a full path or a filename relative to a Compose file.
    return any(candidate.name.encode() in data for data in configuration)


def cleanup(request, *, project=PROJECT, inspect=containers, owner_uid=None, observer=None):
    if (set(request) != {'token', 'source_package_sha256', 'containers', 'apply'}
            or not re.fullmatch(r'[a-f0-9]{12}', request['token'])
            or not re.fullmatch(r'[a-f0-9]{64}', request['source_package_sha256'])
            or set(request['containers']) != set(SERVICES) or type(request['apply']) is not bool
            or any(not re.fullmatch(r'[a-f0-9]{64}', value) for value in request['containers'].values())):
        raise CleanupError('The installed release identity is invalid.')
    owner_uid = pwd.getpwnam('codex-christi').pw_uid if owner_uid is None else owner_uid
    if observer is not None and request['apply']:
        raise CleanupError('A layout audit cannot request deletion.')
    checkpoint = project / 'backups' / ('frontend-private-install-' + request['token'])
    plain_directory(checkpoint)
    detail = checkpoint.lstat()
    if detail.st_uid != owner_uid or stat.S_IMODE(detail.st_mode) != 0o700:
        raise CleanupError('The installation checkpoint has unexpected ownership or permissions.')
    with release_lock(project, owner_uid):
        report = json.loads(small_bytes(checkpoint / 'installation-report.json'))
        if (report.get('status') != 'ready' or report.get('token') != request['token']
                or report.get('checkpoint') != str(checkpoint)
                or report.get('source_package_sha256') != request['source_package_sha256']
                or report.get('checks', {}).get('containers') != request['containers']):
            raise CleanupError('The successful installation receipt does not match this release.')
        rows = inspect()
        configuration = []
        for name, (directory, filename, role) in SERVICES.items():
            matches = [row for row in rows if row['name'] == '/' + name]
            if (len(matches) != 1 or matches[0]['id'] != request['containers'][name]
                    or matches[0]['running'] is not True or matches[0]['token'] != request['token']):
                raise CleanupError('An installed preview container changed; scratch files were preserved.')
            base = project / directory / filename
            selected = [str(base), str(checkpoint / (role + '-override.json'))]
            if (matches[0].get('files') or '').split(',') != selected:
                raise CleanupError('The selected Compose files changed; scratch files were preserved.')
            for path in (base, checkpoint / (role + '-override.json'), checkpoint / (role + '-deploy.env')):
                configuration.append(small_bytes(path))
            # Release records are optional, but any existing record is protected and checked for references.
            for relative in ('.deploy/current.env', '.deploy/current-compose.yml', '.deploy/current-runtime.env'):
                path = base.parent / relative
                if path.exists() or path.is_symlink():
                    configuration.append(small_bytes(path))
        if observer is not None:
            return observer(checkpoint, rows, configuration)
        entries = list(checkpoint.iterdir())
        if len(entries) > 256:
            raise CleanupError('The checkpoint has more entries than expected.')
        pending, kept = [], []
        held = {path.name for path in entries if SCRATCH.fullmatch(path.name)
                and protected(path, rows, configuration)}
        # A retained generated Compose file can still need its paired env file.
        for name in list(held):
            if name.startswith('source-dotenv-'):
                stem = name.rsplit('.', 1)[0]
                held.update({stem + '.env', stem + '.json'})
            elif name.startswith('compose-rendering-'):
                held.update({'compose-rendering-check.json', 'compose-rendering-empty.env'})
        for path in sorted(entries):
            if not SCRATCH.fullmatch(path.name):
                continue
            detail = path.lstat()
            if (not stat.S_ISREG(detail.st_mode) or detail.st_nlink != 1 or detail.st_uid != owner_uid
                    or stat.S_IMODE(detail.st_mode) != 0o600 or detail.st_size > 1_000_000):
                raise CleanupError('A scratch candidate has unexpected metadata; all candidates were preserved.')
            if path.name in held:
                kept.append(path.name)
            else:
                pending.append((path, identity(detail)))
        result = {'status': 'audited', 'token': request['token'], 'candidates': [path.name for path, _ in pending],
                  'candidate_bytes': sum(info[2] for _, info in pending), 'removed': [], 'bytes_removed': 0,
                  'referenced_files_kept': kept, 'containers_inspected': len(rows),
                  'time_utc': datetime.now(timezone.utc).isoformat(), 'services_changed': False,
                  'archives_images_backups_and_volumes_preserved': True,
                  'disk_free_bytes': shutil.disk_usage(project).free}
        if request['apply']:
            # Check the whole inventory again before the first unlink. No container is altered.
            if inspect() != rows:
                raise CleanupError('The container inventory changed; all candidates were preserved.')
            for path, before in pending:
                if identity(path.lstat()) != before:
                    raise CleanupError('A scratch file changed; all candidates were preserved.')
            evidence = checkpoint / ('scratch-cleanup-' + os.urandom(4).hex() + '.json')
            descriptor = os.open(evidence, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(descriptor, 'w') as output:
                os.fchown(output.fileno(), owner_uid, checkpoint.stat().st_gid)
                result['status'] = 'cleaning'
                try:
                    for path, before in pending:
                        plain_directory(checkpoint)
                        if identity(path.lstat()) != before:
                            raise CleanupError('A scratch file changed; remaining files were preserved.')
                        path.unlink()
                        result['removed'].append(path.name)
                        result['bytes_removed'] += before[2]
                    result['status'] = 'cleaned'
                finally:
                    json.dump(result, output, indent=2, sort_keys=True)
                    output.write('\n')
                    output.flush()
                    os.fsync(output.fileno())
            result['receipt'] = str(evidence)
        return result


def directory_summary(path, budget, *, include_children=False):
    """Bounded metadata-only walk; skip links and different-device directories."""
    path = Path(path)
    try:
        detail = path.lstat()
    except FileNotFoundError:
        return {'path': str(path), 'status': 'missing', 'complete': True}
    result = {'path': str(path), 'status': 'directory', 'owner_uid': detail.st_uid,
              'mode': oct(stat.S_IMODE(detail.st_mode)), 'logical_bytes': 0,
              'files': 0, 'directories': 0, 'symlinks': 0, 'special_files': 0,
              'skipped_mounts': 0, 'unreadable_entries': 0, 'complete': True,
              'git_markers': [], 'children': [], 'children_truncated': False}
    if not stat.S_ISDIR(detail.st_mode) or stat.S_ISLNK(detail.st_mode):
        result.update(status='redirected-or-nondirectory', complete=False)
        return result
    plain_directory(path)
    def visit(descriptor, relative, depth):
        if depth > 32:
            result['complete'] = False
            return
        with os.scandir(descriptor) as entries:
            for entry in entries:
                if budget['remaining'] <= 0 or time.monotonic() >= budget['deadline']:
                    result['complete'] = False
                    return
                budget['remaining'] -= 1
                item_path = relative / entry.name
                try:
                    info = entry.stat(follow_symlinks=False)
                    kind = ('symlink' if stat.S_ISLNK(info.st_mode) else
                            'directory' if stat.S_ISDIR(info.st_mode) else
                            'file' if stat.S_ISREG(info.st_mode) else 'special')
                    if include_children and relative == Path('.'):
                        if len(result['children']) < 64:
                            result['children'].append({'name': entry.name, 'type': kind,
                                'owner_uid': info.st_uid, 'mode': oct(stat.S_IMODE(info.st_mode)),
                                'file_bytes': info.st_size if kind == 'file' else None})
                        else:
                            result['children_truncated'] = True
                    if entry.name == '.git':
                        if len(result['git_markers']) < 20:
                            result['git_markers'].append({'path': str(item_path), 'type': kind})
                        else:
                            result['complete'] = False
                    if kind == 'file':
                        result['files'] += 1
                        result['logical_bytes'] += info.st_size
                    elif kind == 'symlink':
                        result['symlinks'] += 1
                    elif kind == 'special':
                        result['special_files'] += 1
                    elif info.st_dev != detail.st_dev:
                        result['skipped_mounts'] += 1
                        result['complete'] = False
                    else:
                        child = os.open(entry.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor)
                        try:
                            result['directories'] += 1
                            visit(child, item_path, depth + 1)
                        finally:
                            os.close(child)
                except OSError:
                    result['unreadable_entries'] += 1
                    result['complete'] = False
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        visit(descriptor, Path('.'), 0)
    finally:
        os.close(descriptor)
    result['children'].sort(key=lambda value: value['name'])
    return result


def migration_lock_status(path):
    """Probe an existing lock only; never create, truncate or change it."""
    try:
        detail = path.lstat()
    except FileNotFoundError:
        return {'path': str(path), 'status': 'missing'}
    if not stat.S_ISREG(detail.st_mode) or detail.st_nlink != 1:
        return {'path': str(path), 'status': 'unexpected-type'}
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        if identity(detail) != identity(os.fstat(descriptor)):
            return {'path': str(path), 'status': 'changed'}
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {'path': str(path), 'status': 'held'}
        return {'path': str(path), 'status': 'available'}
    finally:
        os.close(descriptor)


def audit_layout(request, *, project=PROJECT, inspect=containers, owner_uid=None):
    if request.get('apply') is not False:
        raise CleanupError('The layout audit is read-only.')
    def observe(checkpoint, rows, configuration):
        app = project / 'app'
        references, operating_files = [], []
        for row in rows:
            paths = [('compose-file', value) for value in (row.get('files') or '').split(',') if value]
            if row.get('working_directory'):
                paths.append(('compose-working-directory', row['working_directory']))
            paths.extend(('mount', mount['Source']) for mount in row.get('mounts') or [])
            for kind, value in paths:
                source = Path(os.path.normpath(value))
                if source == app or app in source.parents or (kind == 'mount' and source in app.parents):
                    references.append({'container': row['name'], 'running': row['running'],
                        'kind': kind, 'path': str(source), 'path_exists': os.path.lexists(source),
                        'restart_policy': row.get('restart_policy')})
        directories = [project / name for name in ('app', 'backups', 'codexchristi', 'codex_christi_backend', 'codex-nginx')]
        edge = project / SERVICES['jambo-codex-dev-edge'][0]
        directories.append(edge)
        budget = {'remaining': 50000, 'deadline': time.monotonic() + 20}
        folders = [directory_summary(path, budget, include_children=path == app) for path in directories]
        for directory, filename, role in SERVICES.values():
            for suffix in ('-deploy.env', '-override.json'):
                path = checkpoint / (role + suffix)
                data = small_bytes(path)
                detail = path.lstat()
                operating_files.append({'role': role, 'path': str(path), 'bytes': len(data),
                    'sha256': hashlib.sha256(data).hexdigest(), 'owner_uid': detail.st_uid,
                    'mode': oct(stat.S_IMODE(detail.st_mode)), 'inode': detail.st_ino,
                    'mtime_ns': detail.st_mtime_ns})
        locks = []
        if app.is_dir() and not app.is_symlink():
            for filename in ('private-runtime-start.lock', 'next-catalog-restore.lock'):
                locks.append(migration_lock_status(app / filename))
        # This audit inventories filesystem and Docker references only. It does
        # not declare an app-directory move safe from host process use.
        if inspect() != rows:
            raise CleanupError('The container inventory changed; repeat the read-only layout audit.')
        return {'status': 'layout-audited', 'token': request['token'], 'folders': folders,
            'operating_files': operating_files, 'app_container_references': references,
            'selected_configuration_mentions_app': any(str(app).encode() in data for data in configuration),
            'migration_locks': locks, 'host_process_references': 'not-checked',
            'containers': [{key: row.get(key) for key in ('id', 'name', 'running', 'restart_policy',
                'project', 'service', 'working_directory', 'files', 'mounts')} for row in rows],
            'files_changed': False, 'services_changed': False, 'app_move_readiness': 'not-established',
            'time_utc': datetime.now(timezone.utc).isoformat()}
    return cleanup(request, project=project, inspect=inspect, owner_uid=owner_uid, observer=observe)


BOOTSTRAP = r'''
import base64, hashlib, json, sys, types, zlib
try:
    decoder = zlib.decompressobj()
    if len(sys.argv[1]) > 200000:
        raise ValueError('cleanup-package-size')
    raw = decoder.decompress(base64.b64decode(sys.argv[1], validate=True), 250001)
    if len(raw) > 250000 or decoder.unconsumed_tail or decoder.unused_data or not decoder.eof:
        raise ValueError('cleanup-package')
    payload = json.loads(raw)
    operation = payload.get('operation', 'cleanup')
    if operation not in {'cleanup', 'audit-layout', 'standardize-layout'}:
        raise ValueError('cleanup-operation')
    modules = payload.get('modules', {})
    names = ('private_install_probes', 'private_layout') if operation == 'standardize-layout' else ()
    if set(modules) != set(names):
        raise ValueError('cleanup-modules')
    source = payload['source'].encode()
    if hashlib.sha256(source).hexdigest() != payload['sha256']:
        raise ValueError('cleanup-checksum')
    checked = {}
    for name in names:
        item = modules[name]
        data = item['source'].encode()
        if set(item) != {'source', 'sha256'} or hashlib.sha256(data).hexdigest() != item['sha256']:
            raise ValueError('cleanup-module-checksum')
        checked[name] = data
    module = types.ModuleType('private_release_cleanup')
    module.__file__ = '<private_release_cleanup>'
    sys.modules[module.__name__] = module
    exec(compile(source, module.__file__, 'exec'), module.__dict__)
    for name in names:
        extra = types.ModuleType(name)
        extra.__file__ = '<' + name + '>'
        sys.modules[name] = extra
        exec(compile(checked[name], extra.__file__, 'exec'), extra.__dict__)
    audit = operation == 'audit-layout'
    standardize = operation == 'standardize-layout'
    print('Preparing the reviewed private directory layout...' if standardize else
          'Reading folder metadata and deployment references...' if audit else
          'Checking ready containers, selected configurations and scratch files...', flush=True)
    result = (sys.modules['private_layout'].run(payload['request']) if standardize else
              module.__dict__['audit_layout' if audit else 'cleanup'](payload['request']))
    print(('PRIVATE_LAYOUT_STANDARDIZATION=' if standardize else
           'PRIVATE_LAYOUT_AUDIT=' if audit else 'PRIVATE_CLEANUP_RECEIPT=')
          + json.dumps(result, sort_keys=True, separators=(',', ':')), flush=True)
except Exception as error:
    print('Private maintenance stopped: ' + (str(error) if type(error).__name__ in {'CleanupError', 'LayoutError', 'ProbeError'}
          else type(error).__name__), file=sys.stderr, flush=True)
    raise SystemExit(1)
'''


def prepare(receipt_path, apply, audit_layout=False, standardize_layout=False):
    if sum(bool(value) for value in (apply, audit_layout, standardize_layout)) > 1:
        raise CleanupError('Choose one maintenance operation at a time.')
    path = Path(receipt_path).absolute()
    if (path.name != 'release.json' or path.parent.parent != ROOT / '.deploy/releases'
            or not re.fullmatch(r'prepared-[a-f0-9]{12}', path.parent.name)):
        raise CleanupError('Use the installed release.json inside this project.')
    release = json.loads(small_bytes(path))
    installed = json.loads(small_bytes(path.parent / 'installation-confirmation.json'))
    token = path.parent.name.removeprefix('prepared-')
    if (release.get('status') != 'built' or installed.get('status') != 'ready'
            or release.get('prepared_token') != token or installed.get('token') != token
            or installed.get('source_package_sha256') != release.get('source_package_sha256')):
        raise CleanupError('The local successful installation confirmation is missing or inconsistent.')
    request = {'token': token, 'source_package_sha256': installed['source_package_sha256'],
               'containers': installed['checks']['containers'], 'apply': apply or standardize_layout}
    source = small_bytes(Path(__file__).absolute())
    compile(source, '<cleanup-source>', 'exec')
    modules = {}
    if standardize_layout:
        for name in ('private_install_probes', 'private_layout'):
            data = small_bytes(Path(__file__).with_name(name + '.py').absolute())
            compile(data, '<' + name + '>', 'exec')
            modules[name] = {'source': data.decode(), 'sha256': hashlib.sha256(data).hexdigest()}
    data = json.dumps({'source': source.decode(), 'sha256': hashlib.sha256(source).hexdigest(),
                       'request': request, 'modules': modules,
                       'operation': 'standardize-layout' if standardize_layout else
                                    'audit-layout' if audit_layout else 'cleanup'},
                       separators=(',', ':')).encode()
    if len(data) > 250000:
        raise CleanupError('The cleanup package is unexpectedly large.')
    return base64.b64encode(zlib.compress(data, 9)).decode()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipt', help='The successfully installed release.json on your Mac')
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument('--apply', action='store_true', help='Remove only the verified unused scratch copies')
    operation.add_argument('--audit-layout', action='store_true', help='Read folder sizes and deployment references; no changes')
    operation.add_argument('--standardize-layout', action='store_true',
                           help='Copy reviewed preview inputs into their projects and archive the unused rehearsal directory')
    parser.add_argument('--check', action='store_true', help='Validate the local package only; no SSH')
    args = parser.parse_args()
    try:
        encoded = prepare(args.receipt, args.apply, args.audit_layout, args.standardize_layout)
        purpose = ('Private layout standardization' if args.standardize_layout else
                   'VPS layout audit' if args.audit_layout else 'Targeted VPS cleanup')
        if args.check:
            print(purpose + ' package=OK; no SSH, Docker or deletion performed.')
            return
        if sys.platform != 'darwin' or os.geteuid() == 0:
            raise CleanupError('Run this helper in your Mac terminal as your normal user.')
        spec = importlib.util.spec_from_file_location('cleanup_transport', Path(__file__).with_name('build-private-release.py'))
        transport = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(transport)
        remote = ("printf '%s\\n' " + shlex.quote('SSH connected; requesting sudo for ' + purpose.lower() + '.') + ' && sudo -k && '
                  'sudo timeout --foreground ' + ('600s' if args.standardize_layout else '150s')
                  + ' python3 -u -c ' + shlex.quote(BOOTSTRAP) + ' ' + shlex.quote(encoded))
        ssh = ['ssh', '-tt', '-S', 'none', '-o', 'ControlMaster=no', '-o', 'ControlPersist=no',
               '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=no',
               '-o', 'PubkeyAuthentication=no', '-o', 'PasswordAuthentication=yes',
               '-o', 'PreferredAuthentications=password', '-o', 'NumberOfPasswordPrompts=2',
               '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
               'codex-christi@216.22.53.127', remote]
        print(purpose + '; enter your project SSH password, then its sudo password.', flush=True)
        with open('/dev/tty', 'rb', buffering=0) as terminal:
            result = transport.run_interactive_ssh(ssh, terminal, transport.qa.clean_environment(),
                                                   purpose, timeout=840 if args.standardize_layout else 270)
        if result.returncode:
            raise CleanupError(purpose + ' did not complete; keep the printed diagnostic.')
        print('Private layout command completed; the receipt records the copied inputs and archive.' if args.standardize_layout else
              'VPS layout audit completed; no files moved or removed.' if args.audit_layout else
              'VPS cleanup command completed; see the printed receipt for removed files and bytes.')
    except KeyboardInterrupt:
        print('Cleanup interrupted; retained receipts record any completed removals.', file=sys.stderr)
        raise SystemExit(130)
    except Exception as error:
        print('Cleanup stopped: ' + (str(error) if isinstance(error, CleanupError) else type(error).__name__), file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
