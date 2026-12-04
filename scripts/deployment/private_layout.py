"""Standardize private operator files without replacing any running service."""

from contextlib import ExitStack
import ctypes
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import tempfile
import time

import private_release_cleanup as core
import private_install_probes as probes


PROJECT = Path('/home/codex-christi')
SOURCE_HASHES = {
    'frontend': {'env': '574c9aa7c964753219d4b903678391f0ff75d4633f92bdde0c7f09042dfa0271',
                 'override': '4b919e907b23e19e8900ead392291d7a3c404d466cb3700232054fab3ebb3387'},
    'nginx': {'env': 'ff09b82ce502dd89684fa99c64acea1ad0eaab2c77b2081cd89fabd7c43ad9e3',
              'override': 'd037a902a6e1204f6f711f7c823168b1dd435edc28efb6464903ddd1256ca0b5'},
    'edge': {'env': 'c7c9e4ba04b968368695e9227eff2cf1de3797f64232f24afd4f1474cf6a8ff6',
             'override': '150b02621bc322a62e6e16f8fb7d0efd91bdaf206062de67c19a846516f6e18b'},
}
PROJECT_NAMES = {'frontend': 'codex-christi-frontend', 'nginx': 'codex-christi-proxy', 'edge': 'jambo-codex-dev-edge'}
STALE = {
    '/codex-christi-django-before-layout-aj_5o5zj': 'bb3723bdf3204a1e0a37adda29ccabf79788932bd567f7f65c978812b8d814ca',
    '/codex-christi-postgres-before-layout-aj_5o5zj': 'de23ed5587c53e96a1db97997984b3029accf6b3e004bdcb6644e6cec4d9cbb8',
}
REVISION = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'


class LayoutError(RuntimeError):
    pass


def notice(message):
    try:
        print(message, flush=True)
    except OSError:
        pass


def digest(data):
    return hashlib.sha256(data).hexdigest()


def same_inventory(rows):
    return sorted(rows, key=lambda row: row['id'])


def private_file(path, owner, *, modes=(0o600,)):
    data = core.small_bytes(path)
    info = path.lstat()
    if info.st_uid != owner.pw_uid or stat.S_IMODE(info.st_mode) not in modes:
        raise LayoutError('An operating file has unexpected ownership or permissions.')
    return data


def install_copy(path, data, owner):
    core.plain_directory(path.parent)
    if path.exists() or path.is_symlink():
        if private_file(path, owner) != data:
            raise LayoutError('A standardized destination differs; the existing file was preserved.')
        return
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'wb') as output:
        os.fchown(output.fileno(), owner.pw_uid, owner.pw_gid)
        output.write(data)
        output.flush()
        os.fsync(output.fileno())


def rename_noreplace(source, destination):
    """Use Linux's atomic no-clobber rename; never fall back to overwriting."""
    try:
        native = ctypes.CDLL(None, use_errno=True).renameat2
    except AttributeError:
        raise LayoutError('Atomic no-replace directory rename is unavailable; app was preserved.') from None
    native.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    native.restype = ctypes.c_int
    if native(-100, os.fsencode(source), -100, os.fsencode(destination), 1):
        if ctypes.get_errno() in {errno.EEXIST, errno.ENOTEMPTY}:
            raise LayoutError('The app archive destination already exists; it was preserved.')
        raise LayoutError('The atomic app archive move did not complete; preserve both paths for review.')
    for parent in {source.parent, destination.parent}:
        descriptor = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


def save_journal(path, journal, owner):
    temporary = path.with_name('.layout-journal-' + os.urandom(6).hex())
    install_copy(temporary, (json.dumps(journal, indent=2, sort_keys=True) + '\n').encode(), owner)
    if path.exists() or path.is_symlink():
        private_file(path, owner)
    os.replace(temporary, path)


def command(arguments, log):
    with tempfile.TemporaryFile() as output:
        result = subprocess.run(arguments, stdin=subprocess.DEVNULL, stdout=output, stderr=log,
                                timeout=45, env=core.ENVIRONMENT)
        if result.returncode or output.tell() > 8_000_000:
            raise LayoutError('A read-only configuration or container check failed; details remain private.')
        output.seek(0)
        return output.read(8_000_001).decode()


def _ps_rows(value):
    try:
        parsed = json.loads(value)
        rows = parsed if isinstance(parsed, list) else [parsed]
    except ValueError:
        rows = [json.loads(line) for line in value.splitlines()]
    if any(not isinstance(row, dict) for row in rows):
        raise LayoutError('Compose returned an unexpected container selection.')
    return rows


def compare_compose(role, directory, base, oldenv, oldoverride, newenv, newoverride, rows, log):
    prefix = [*core.DOCKER, 'compose', '--project-name', PROJECT_NAMES[role], '--project-directory', str(directory)]
    def args(env, override, suffix):
        return [*prefix, '--env-file', str(env), '-f', str(base), '-f', str(override), *suffix]
    old = json.loads(command(args(oldenv, oldoverride, ['--profile', 'verify', 'config', '--format', 'json']), log))
    new = json.loads(command(args(newenv, newoverride, ['--profile', 'verify', 'config', '--format', 'json']), log))
    if old != new:
        raise LayoutError('The standardized files resolve to different Compose settings; no service was changed.')
    command(args(newenv, newoverride, ['--profile', 'verify', 'config', '--quiet']), log)
    selected = _ps_rows(command(args(newenv, newoverride, ['ps', '--all', '--no-trunc', '--format', 'json']), log))
    expected = {(row['id'], row['name'].removeprefix('/')) for row in rows if row.get('project') == PROJECT_NAMES[role]}
    actual = {(row.get('ID'), row.get('Name')) for row in selected}
    if not expected or actual != expected or len(selected) != len(expected):
        raise LayoutError('The standardized Compose files select different containers.')


class LayoutContext:
    def __init__(self, checkpoint, log):
        self.checkpoint, self.log = checkpoint, log
        for directory, filename, role in core.SERVICES.values():
            setattr(self, {'frontend': 'frontend_dir', 'nginx': 'nginx_dir', 'edge': 'edge_dir'}[role], PROJECT / directory)

    def docker(self, arguments, timeout=20, capture=True):
        if arguments[:2] == ['container', 'inspect']:
            pass
        elif (arguments[:2] == ['cp', 'jambo-codex-dev-edge:/data/caddy/pki/authorities/local/root.crt']
              and len(arguments) == 3 and Path(arguments[2]).parent == self.checkpoint):
            pass
        else:
            raise LayoutError('Unsupported private-layout probe operation.')
        return command([*core.DOCKER, *arguments], self.log)


def fresh_checks(checkpoint, log):
    return probes.run_checks(LayoutContext(checkpoint, log), REVISION)


def operating_configuration(checkpoint):
    result = []
    for directory, filename, role in core.SERVICES.values():
        directory = PROJECT / directory
        paths = [directory / filename, checkpoint / (role + '-deploy.env'), checkpoint / (role + '-override.json')]
        paths += [directory / relative for relative in
                  ('.deploy/current.env', '.deploy/current-compose.yml', '.deploy/current-runtime.env',
                   '.env.preview', 'compose.preview.json')]
        for path in paths:
            if path.exists() or path.is_symlink():
                result.append(core.small_bytes(path))
    return result


def mountpoints(proc_root=Path('/proc')):
    result = set()
    with (proc_root / 'self/mountinfo').open('r', encoding='utf-8') as source:
        for index, line in enumerate(source):
            if index > 10000 or len(line) > 16384:
                raise LayoutError('The mount-point inventory exceeds its safe bound.')
            fields = line.split()
            if len(fields) < 6:
                raise LayoutError('The mount-point inventory is incomplete.')
            path = re.sub(r'\\([0-7]{3})', lambda match: chr(int(match[1], 8)), fields[4])
            if not path.startswith('/'):
                raise LayoutError('A mount-point path is invalid.')
            result.add(Path(path))
    return result


def host_process_check(app, proc_root=Path('/proc')):
    """Read only cwd/fd link targets, never command lines or environments."""
    deadline, count = time.monotonic() + 20, 0
    processes = [path for path in proc_root.iterdir() if path.name.isdigit()]
    if len(processes) > 10000:
        raise LayoutError('The process-use check exceeds its safe bound.')
    def target(path):
        nonlocal count
        count += 1
        if count > 100000 or time.monotonic() > deadline:
            raise LayoutError('The process-use check did not complete within its bound.')
        try:
            value = os.readlink(path)
        except FileNotFoundError:
            return
        except PermissionError:
            raise LayoutError('A process-use check was denied; the app directory was preserved.') from None
        if value.endswith(' (deleted)'):
            value = value[:-10]
        if value.startswith('/') and (Path(value) == app or app in Path(value).parents):
            raise LayoutError('A host process still uses the app directory; it was preserved.')
    for process in processes:
        if int(process.name) == os.getpid():
            continue
        target(process / 'cwd')
        try:
            descriptors = list((process / 'fd').iterdir())
        except FileNotFoundError:
            if not process.exists():
                continue
            raise LayoutError('A process file-descriptor inventory is incomplete.') from None
        except PermissionError:
            raise LayoutError('A process-use check was denied; the app directory was preserved.') from None
        for descriptor in descriptors:
            target(descriptor)
    return {'checked_processes': len(processes), 'checked_links': count}


def snapshot_tree(path):
    core.plain_directory(path)
    root = path.lstat()
    mounted, entries, total = mountpoints(), {}, 0
    def walk(current, relative):
        nonlocal total
        info = current.lstat()
        if (current in mounted or info.st_dev != root.st_dev or stat.S_ISLNK(info.st_mode)
                or (stat.S_ISREG(info.st_mode) and info.st_nlink != 1) or current.name == '.git'):
            raise LayoutError('The app tree contains a link, mount, Git marker or redirected storage.')
        record = {'metadata': list(core.identity(info))}
        if stat.S_ISDIR(info.st_mode):
            record['kind'] = 'directory'
        elif stat.S_ISREG(info.st_mode):
            data = core.small_bytes(current)
            total += len(data)
            record.update(kind='file', sha256=digest(data))
        else:
            raise LayoutError('The app tree contains a special file.')
        entries[relative] = record
        if len(entries) > 150 or sum(value['kind'] == 'file' for value in entries.values()) > 100 or total > 1_000_000:
            raise LayoutError('The app tree exceeds the audited small-rehearsal bounds.')
        if record['kind'] == 'directory':
            for child in sorted(current.iterdir()):
                walk(child, str(Path(relative) / child.name))
    walk(path, '.')
    return {'entries': entries, 'bytes': total, 'files': sum(row['kind'] == 'file' for row in entries.values())}


def same_tree(before, after):
    left, right = json.loads(json.dumps(before)), json.loads(json.dumps(after))
    # A directory rename can update the root inode's ctime; contents stay pinned.
    for value in (left, right):
        value['entries']['.']['metadata'][4] = 0
    return left == right


def app_references(app, rows, configuration):
    if any(str(app).encode() in data for data in configuration):
        raise LayoutError('A selected operating configuration still references the app directory.')
    old = app / 'backend-runtime'
    for row in rows:
        for mount in row.get('mounts') or []:
            source = Path(os.path.normpath(mount['Source']))
            if source == app or app in source.parents or source in app.parents:
                raise LayoutError('A container still mounts the app tree or its parent; the directory was preserved.')
        paths = [Path(value) for value in (row.get('files') or '').split(',') if value]
        working = row.get('working_directory')
        relevant = [path for path in paths if path == app or app in path.parents]
        if working and (Path(working) == app or app in Path(working).parents):
            relevant.append(Path(working))
        if relevant:
            if (row['name'] not in STALE or row['id'] != STALE[row['name']] or row['running']
                    or row.get('restart_policy') != 'no' or working != str(old)
                    or paths != [old / 'compose.yaml'] or any(os.path.lexists(path) for path in relevant)):
                raise LayoutError('A live or usable recovery configuration still references the app directory.')


def migration_locks(app, stack):
    for name in ('private-runtime-start.lock', 'next-catalog-restore.lock'):
        path = app / name
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        lock = stack.enter_context(os.fdopen(descriptor, 'rb'))
        info = os.fstat(lock.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise LayoutError('A migration lock has unexpected metadata.')
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise LayoutError('A legacy migration operation is still running; app was preserved.') from None


def stage_ignore(directory, role, checkpoint, owner):
    path, backup = directory / '.gitignore', checkpoint / ('layout-original-' + role + '.gitignore')
    current = private_file(path, owner, modes=(0o600, 0o644))
    if backup.exists() or backup.is_symlink():
        original = private_file(backup, owner)
    else:
        original = current
        install_copy(backup, original, owner)
    updated = original.rstrip(b'\n') + b'\n.env.preview\ncompose.preview.json\n'
    if current not in (original, updated):
        raise LayoutError('A repository ignore policy changed during standardization; it was preserved.')
    if current != updated:
        before = core.identity(path.lstat())
        temporary = directory / ('.gitignore.layout-' + os.urandom(6).hex())
        install_copy(temporary, updated, owner)
        os.chmod(temporary, stat.S_IMODE(path.lstat().st_mode))
        if core.identity(path.lstat()) != before or private_file(path, owner, modes=(0o600, 0o644)) != current:
            raise LayoutError('A repository ignore policy changed before its update; the current file was preserved.')
        os.replace(temporary, path)


def run(request):
    if request.get('apply') is not True or os.geteuid() != 0:
        raise LayoutError('Standardization requires the approved owner-run apply operation.')
    owner = pwd.getpwnam('codex-christi')
    def observe(checkpoint, rows, configuration):
        return checkpoint, rows, configuration
    checkpoint, rows, configuration = core.cleanup({**request, 'apply': False}, project=PROJECT,
                                                   owner_uid=owner.pw_uid, observer=observe)
    report_path, app = checkpoint / 'layout-standardization.json', PROJECT / 'app'
    archived = checkpoint / 'app-rehearsal'
    with core.release_lock(PROJECT, owner.pw_uid):
        if same_inventory(core.containers()) != same_inventory(rows):
            raise LayoutError('The container inventory changed after ready validation.')
        configuration = operating_configuration(checkpoint)
        journal = {'token': request['token'], 'source_package_sha256': request['source_package_sha256'],
                   'phase': 'preparing', 'services_changed': False, 'original_operating_files_preserved': True}
        if report_path.exists() or report_path.is_symlink():
            prior = json.loads(private_file(report_path, owner))
            if prior.get('token') != request['token'] or prior.get('source_package_sha256') != request['source_package_sha256']:
                raise LayoutError('The retained layout journal belongs to another release.')
            journal = prior
        save_journal(report_path, journal, owner)
        logpath = checkpoint / 'layout-standardization.log'
        if not logpath.exists():
            install_copy(logpath, b'', owner)
        private_file(logpath, owner)
        descriptor = os.open(logpath, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK)
        info = os.fstat(descriptor)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != owner.pw_uid
                or stat.S_IMODE(info.st_mode) != 0o600):
            os.close(descriptor)
            raise LayoutError('The private layout log has unexpected metadata.')
        with os.fdopen(descriptor, 'ab', buffering=0) as log:
            try:
                notice('Copying verified preview settings into their owning directories and checking Compose models...')
                operating_files = []
                for directory, filename, role in core.SERVICES.values():
                    directory = PROJECT / directory
                    originals = {'env': checkpoint / (role + '-deploy.env'), 'override': checkpoint / (role + '-override.json')}
                    data = {kind: private_file(path, owner) for kind, path in originals.items()}
                    if any(digest(value) != SOURCE_HASHES[role][kind] for kind, value in data.items()):
                        raise LayoutError('An audited operating-file checksum changed; original files were preserved.')
                    stage_ignore(directory, role, checkpoint, owner)
                    install_copy(directory / '.env.preview', data['env'], owner)
                    install_copy(directory / 'compose.preview.json', data['override'], owner)
                    for kind, destination_name in (('env', '.env.preview'), ('override', 'compose.preview.json')):
                        operating_files.append({'role': role, 'kind': kind, 'path': str(directory / destination_name),
                                                'bytes': len(data[kind]), 'sha256': digest(data[kind])})
                    compare_compose(role, directory, directory / filename, originals['env'], originals['override'],
                                    directory / '.env.preview', directory / 'compose.preview.json', rows, log)
                journal.update(phase='configuration-verified', operating_files=operating_files)
                save_journal(report_path, journal, owner)
                notice('Checking the existing private HTTPS routes without replacing services...')
                checks = fresh_checks(checkpoint, log)
                if same_inventory(core.containers()) != same_inventory(rows):
                    raise LayoutError('The container inventory changed during read-only verification.')
                app_references(app, rows, operating_configuration(checkpoint))
                if app.is_symlink() or archived.is_symlink():
                    raise LayoutError('The app or archive path is redirected; both paths were preserved.')
                if app.exists() and archived.exists():
                    raise LayoutError('Both app and its archive exist; neither was replaced.')
                source = app if app.exists() else archived
                if not source.exists():
                    raise LayoutError('Neither the audited app tree nor its recorded archive is available.')
                notice('Checking retired app-directory locks, tree metadata and host process references...')
                with ExitStack() as stack:
                    migration_locks(source, stack)
                    before = snapshot_tree(source)
                    if source == archived:
                        if not journal.get('app_before') or not same_tree(journal['app_before'], before):
                            raise LayoutError('The retained app archive does not match its pre-move evidence.')
                    host_process_check(source)
                    if not same_tree(before, snapshot_tree(source)):
                        raise LayoutError('The app tree changed during its final usage check.')
                    journal.update(phase='archive-prepared', app_before=before)
                    save_journal(report_path, journal, owner)
                    if source == app:
                        if archived.exists() or archived.is_symlink():
                            raise LayoutError('The app archive destination already exists; it was preserved.')
                        notice('Archiving the unchanged retired app directory into its existing checkpoint...')
                        rename_noreplace(app, archived)
                    after = snapshot_tree(archived)
                    if not same_tree(before, after):
                        raise LayoutError('The archived app tree differs; preserve its evidence for review.')
                    host_process_check(archived)
                if same_inventory(core.containers()) != same_inventory(rows):
                    raise LayoutError('The container inventory changed; the archive remains preserved for review.')
                journal.update(phase='ready', status='standardized', app_after=after,
                               app_archive=str(archived), checks=checks, containers_unchanged=True)
                save_journal(report_path, journal, owner)
                return {key: journal[key] for key in ('status', 'token', 'phase', 'app_archive',
                        'checks', 'services_changed', 'containers_unchanged', 'original_operating_files_preserved', 'operating_files')}
            except BaseException as error:
                journal.update(status='incomplete', error_type=type(error).__name__)
                save_journal(report_path, journal, owner)
                raise
