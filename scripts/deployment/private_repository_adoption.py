"""Add reviewed Git checkouts to the existing private deployment directories.

The owner runs this on the VPS through the Mac transport. All service commands
are read-only. Existing directory and file inodes, private inputs, preview
overrides and frontend recovery records are preserved.
"""

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import signal
import stat
import subprocess
import tarfile
import time

import private_release_cleanup as core
import private_install_probes as probes


PROJECT = Path('/home/codex-christi')
DIRECTORIES = {'frontend': PROJECT / 'codexchristi', 'nginx': PROJECT / 'codex-nginx',
               'edge': Path('/opt/jambo-codex-dev-edge')}
REVISIONS = {'frontend': 'b07c226f3166bb19d83121d5b53ba6abb1d193f7',
             'nginx': 'a29e36d4c389d07b2acb39b2d7f455fbf8a5047a',
             'edge': 'e4a6c1438eb0b2076cecb380be06692ab9ee0065'}
BRANCHES = {'frontend': 'review/leaseweb', 'nginx': 'review/leaseweb', 'edge': 'main'}
BASE_REVISION = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
INSTALL_TOKEN = 'fb8dbe1be29b'
INSTALL_SOURCE = 'a6946ae8e36d26a9ba93751d18dafd4138c874f602379e4a8bd473c648f7d3e9'
CHANGES = {
    'frontend': {'.gitignore', 'Dockerfile', 'docker-compose.yml', 'devScripts/production.sh'},
    'nginx': {'.gitignore', 'README.md'},
    'edge': {'.gitignore', 'README.md', 'config/Caddyfile.private'},
}
IGNORE_HASHES = {
    'frontend': {'5e50903c9a3a01011950a95e4bbf737de225e33f4657f114d785b4b39a17af1f',
                 'd80a5734cbe3b489360a2d47b694efff1a6b3f16800c50065b5c9c87eaab5a9b'},
    'nginx': {'5e50903c9a3a01011950a95e4bbf737de225e33f4657f114d785b4b39a17af1f',
              'd80a5734cbe3b489360a2d47b694efff1a6b3f16800c50065b5c9c87eaab5a9b'},
    'edge': {'6ba1d0bf9b4026aa1ed61170905423c88683c875cc5dab6394016b5f1d71d59a',
             'd7af81670019ace14affba43b4a8389689d131da24dbf92c2c00880a6d27707a'},
}
GIT_ENV = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'LANG': 'C', 'LC_ALL': 'C',
           'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null',
           'GIT_TERMINAL_PROMPT': '0', 'GIT_ASKPASS': '/bin/false',
           'GIT_SSH_COMMAND': '/bin/false'}
MAX_FILE = 128 * 1024 * 1024
MAX_ARCHIVE = 256 * 1024 * 1024


class AdoptionError(RuntimeError):
    pass


def digest(data):
    return hashlib.sha256(data).hexdigest()


def relative_path(value, *, metadata=False):
    if not isinstance(value, str) or not value or '\\' in value or '\x00' in value:
        raise AdoptionError('An archive path is invalid.')
    path = PurePosixPath(value)
    if path.is_absolute() or value != str(path) or any(part in {'.', '..'} for part in path.parts):
        raise AdoptionError('An archive path leaves its repository.')
    if (path.parts[0] == '.git') != metadata:
        raise AdoptionError('Source and Git metadata must be separate.')
    return Path(*path.parts)


def regular(path, limit=MAX_FILE):
    path = Path(path)
    core.plain_directory(path.parent)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > limit:
            raise AdoptionError('A repository input has an unexpected type or size.')
        data = stream.read(limit + 1)
        if core.identity(before) != core.identity(os.fstat(stream.fileno())):
            raise AdoptionError('A repository input changed while being read.')
    if len(data) > limit or core.identity(before) != core.identity(path.lstat()):
        raise AdoptionError('A repository input changed while being read.')
    return data


def make_directory(path, owner):
    path = Path(path)
    if not path.exists():
        core.plain_directory(path.parent)
        path.mkdir(mode=0o700)
        os.chown(path, owner.pw_uid, owner.pw_gid)
    core.plain_directory(path)
    if path.stat().st_uid != owner.pw_uid:
        raise AdoptionError('A project directory has unexpected ownership.')


def write_new(path, data, owner, mode=0o600, *, created=None):
    core.plain_directory(path.parent)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, 'wb') as output:
        os.fchown(output.fileno(), owner.pw_uid, owner.pw_gid)
        if created is not None:
            created(os.fstat(output.fileno()))
        output.write(data)
        output.flush()
        os.fsync(output.fileno())


def tree_state(root):
    """Bounded file hashes and metadata; never return private file contents."""
    root = Path(root)
    core.plain_directory(root)
    entries, total, deadline = {}, 0, time.monotonic() + 30
    for directory, names, files in os.walk(root, followlinks=False):
        if '.git' in names:
            raise AdoptionError('A deployment directory already has Git metadata.')
        for name in sorted(names + files):
            path = Path(directory) / name
            info = path.lstat()
            if len(entries) > 6000 or time.monotonic() > deadline:
                raise AdoptionError('The existing project file inventory exceeded its bound.')
            if info.st_dev != root.stat().st_dev or stat.S_ISLNK(info.st_mode):
                raise AdoptionError('A project path is redirected or separately mounted.')
            relative = path.relative_to(root).as_posix()
            if stat.S_ISDIR(info.st_mode):
                entries[relative] = {'kind': 'directory', 'identity': core.identity(info)}
            elif stat.S_ISREG(info.st_mode):
                total += info.st_size
                if total > MAX_ARCHIVE:
                    raise AdoptionError('The existing project files exceed the adoption bound.')
                data = regular(path)
                entries[relative] = {'kind': 'file', 'identity': core.identity(info), 'sha256': digest(data)}
            else:
                raise AdoptionError('A project path has an unsupported type.')
    return {'root_identity': core.identity(root.stat()), 'entries': entries}


def extract_archive(archive, destination, records, owner, *, metadata=False):
    """Extract only independently hashed regular files; never use extractall."""
    expected = {item['path']: item for item in records}
    if len(expected) != len(records) or len(expected) > 6000:
        raise AdoptionError('The source file manifest is invalid.')
    seen, total = set(), 0
    with tarfile.open(archive, 'r:') as source:
        for member in source:
            name = member.name.rstrip('/') if member.isdir() else member.name
            relative = relative_path(name, metadata=metadata)
            target = destination / relative
            if member.isdir():
                for parent in reversed((target, *target.parents)):
                    if parent == destination or destination not in parent.parents:
                        continue
                    make_directory(parent, owner)
                continue
            if not member.isfile() or member.name in seen or member.name not in expected:
                raise AdoptionError('The archive contains an unexpected entry.')
            item = expected[member.name]
            total += member.size
            if member.size != item['bytes'] or member.size > MAX_FILE or total > MAX_ARCHIVE:
                raise AdoptionError('An archive member has an unexpected size.')
            for parent in reversed((target.parent, *target.parent.parents)):
                if parent == destination or destination not in parent.parents:
                    continue
                make_directory(parent, owner)
            stream = source.extractfile(member)
            data = stream.read(MAX_FILE + 1)
            if digest(data) != item['sha256']:
                raise AdoptionError('An archive member checksum differs.')
            if not metadata and b'PRIVATE KEY-----' in data:
                raise AdoptionError('Private key material is not a repository source input.')
            mode = 0o700 if not metadata and item['git_mode'] == '100755' else 0o600
            write_new(target, data, owner, mode)
            seen.add(member.name)
    if seen != set(expected):
        raise AdoptionError('The archive is missing reviewed files.')


def plan_files(role, root, staged, files, installed_hashes):
    before = tree_state(root)
    by_name = {item['path']: item for item in files}
    additions, changes = [], []
    for name, item in by_name.items():
        relative_path(name)
        target = root / name
        if not os.path.lexists(target):
            additions.append(name)
            continue
        entry = before['entries'].get(name)
        if not entry or entry['kind'] != 'file':
            raise AdoptionError('A reviewed source file collides with an existing directory.')
        data = regular(target)
        # Preserve matching files exactly, including their current inode/mode.
        if digest(data) == item['sha256']:
            expected_exec = item['git_mode'] == '100755'
            if bool(target.stat().st_mode & 0o111) != expected_exec:
                raise AdoptionError('An existing source file has unexpected executable permissions.')
            continue
        allowed = IGNORE_HASHES[role] if name == '.gitignore' else {installed_hashes.get(role + '/' + name)}
        if name not in CHANGES[role] or digest(data) not in allowed:
            raise AdoptionError('An existing source file differs from the reviewed installation: ' + role + '/' + name)
        if bool(target.stat().st_mode & 0o111) != (item['git_mode'] == '100755'):
            raise AdoptionError('A changed source file has unexpected executable permissions.')
        changes.append(name)
    # Newly tracked parent paths may not be existing files.
    for name in by_name:
        for parent in (root / name).parents:
            if parent == root:
                break
            if os.path.lexists(parent) and not parent.is_dir():
                raise AdoptionError('A source parent path is occupied by a file.')
    return {'before': before, 'additions': sorted(additions), 'changes': sorted(changes)}


def overwrite_same_inode(path, before, data):
    fd = os.open(path, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'wb') as output:
        if core.identity(os.fstat(output.fileno())) != tuple(before):
            raise AdoptionError('A source file changed before replacement.')
        output.write(data)
        output.truncate()
        output.flush()
        os.fsync(output.fileno())


def own_partial_write(previous, candidate, current):
    """Recognize a sequential candidate prefix over the retained original tail."""
    prefix = 0
    for actual, expected in zip(current, candidate):
        if actual != expected:
            break
        prefix += 1
    return len(current) == max(len(previous), prefix) and current[prefix:] == previous[prefix:]


def git(root, arguments, owner):
    command = ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
               '-c', 'credential.helper=', '-c', 'credential.interactive=false', *arguments]
    result = subprocess.run(command, cwd=root, env=GIT_ENV, stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=60,
                            user=owner.pw_uid, group=owner.pw_gid, extra_groups=[])
    if result.returncode or len(result.stdout) > 4_000_000:
        raise AdoptionError('A local Git verification failed.')
    return result.stdout.decode()


def verify_git(root, manifest, owner):
    if git(root, ['rev-parse', 'HEAD'], owner).strip() != manifest['revision']:
        raise AdoptionError('The adopted repository revision differs.')
    if git(root, ['symbolic-ref', '--short', 'HEAD'], owner).strip() != manifest['branch']:
        raise AdoptionError('The adopted repository branch differs.')
    if git(root, ['status', '--porcelain=v1', '--untracked-files=normal'], owner).strip():
        raise AdoptionError('The adopted repository is not clean; all source files are retained for recovery.')
    git(root, ['fsck', '--connectivity-only', '--no-reflogs'], owner)


class ProbeContext:
    def __init__(self, checkpoint, directories):
        self.checkpoint = checkpoint
        self.frontend_dir, self.nginx_dir, self.edge_dir = (directories[key] for key in ('frontend', 'nginx', 'edge'))

    def docker(self, arguments, timeout=20, capture=True):
        permitted = arguments[:2] == ['container', 'inspect']
        permitted |= (arguments[:2] == ['cp', 'jambo-codex-dev-edge:/data/caddy/pki/authorities/local/root.crt']
                      and len(arguments) == 3 and Path(arguments[2]).parent == self.checkpoint)
        if not permitted:
            raise AdoptionError('A repository adoption requested an unsupported service operation.')
        result = subprocess.run([*core.DOCKER, *arguments], env=core.ENVIRONMENT,
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
        if result.returncode or len(result.stdout) > 4_000_000:
            raise AdoptionError('A private service check failed; no container was changed.')
        return result.stdout.decode()


def validate_installation(request, owner):
    if (request.get('token') != INSTALL_TOKEN or request.get('source_package_sha256') != INSTALL_SOURCE
            or set(request.get('containers', {})) != set(core.SERVICES)):
        raise AdoptionError('The retained installation request differs from the verified preview.')
    checkpoint = PROJECT / 'backups' / ('frontend-private-install-' + INSTALL_TOKEN)
    core.plain_directory(checkpoint)
    if checkpoint.stat().st_uid != owner.pw_uid or stat.S_IMODE(checkpoint.stat().st_mode) != 0o700:
        raise AdoptionError('The retained installation directory has unexpected permissions.')
    report = json.loads(regular(checkpoint / 'installation-report.json', 1_000_000))
    if (report.get('status') != 'ready' or report.get('token') != INSTALL_TOKEN
            or report.get('source_package_sha256') != INSTALL_SOURCE
            or report.get('checks', {}).get('containers') != request['containers']):
        raise AdoptionError('The retained successful installation receipt differs.')
    rows = core.containers()
    for name, identifier in request['containers'].items():
        matches = [row for row in rows if row['name'] == '/' + name]
        if len(matches) != 1 or matches[0]['id'] != identifier or not matches[0]['running']:
            raise AdoptionError('A private frontend or proxy container changed after the audit.')
        directory, filename, role = core.SERVICES[name]
        expected = [str(PROJECT / directory / filename), str(checkpoint / (role + '-override.json'))]
        if (matches[0].get('token') != INSTALL_TOKEN or matches[0].get('working_directory') != str(DIRECTORIES[role])
                or (matches[0].get('files') or '').split(',') != expected):
            raise AdoptionError('A private service is using different deployment files.')
    return rows, report


def compare_compose(role, root, candidate, checkpoint):
    filename = 'compose.yml' if role == 'edge' else 'docker-compose.yml'
    project = {'frontend': 'codex-christi-frontend', 'nginx': 'codex-christi-proxy',
               'edge': 'jambo-codex-dev-edge'}[role]
    def model(base):
        command = [*core.DOCKER, 'compose', '--project-name', project, '--project-directory', str(root),
                   '--env-file', str(checkpoint / (role + '-deploy.env')), '-f', str(base),
                   '-f', str(checkpoint / (role + '-override.json')), '--profile', 'verify', 'config', '--format', 'json']
        result = subprocess.run(command, env=core.ENVIRONMENT, stdin=subprocess.DEVNULL,
                                capture_output=True, timeout=40)
        if result.returncode or len(result.stdout) > 4_000_000:
            raise AdoptionError('A read-only Compose rendering check failed.')
        return json.loads(result.stdout)
    before, after = model(root / filename), model(candidate / filename)
    if role == 'frontend':
        service = after.get('services', {}).pop('release-settings-check', None)
        if (not service or service.get('profiles') != ['verify'] or service.get('network_mode') != 'none'
                or service.get('ports') or service.get('volumes') or service.get('networks')):
            raise AdoptionError('The new settings checker is not an isolated verification-only service.')
    if before != after:
        raise AdoptionError('Repository adoption would change a current service, network or volume setting.')


@contextmanager
def cancellation_signals():
    cancelled = False
    def stop(signum, frame):
        nonlocal cancelled
        if cancelled:
            return
        cancelled = True
        raise AdoptionError('Repository adoption was interrupted; inspect its recovery receipt.')
    previous = {number: signal.signal(number, stop) for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}
    try:
        yield
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)


def verify_preserved(root, state, changed, *, git_added):
    if (root.stat().st_dev, root.stat().st_ino) != tuple(state['root_identity'][:2]):
        raise AdoptionError('A deployment directory was replaced.')
    for name, entry in state['entries'].items():
        path = root / name
        info = path.lstat()
        if (info.st_dev, info.st_ino) != tuple(entry['identity'][:2]):
            raise AdoptionError('An existing project path was replaced: ' + name)
        if (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (
                entry['identity'][5], entry['identity'][6], stat.S_IMODE(entry['identity'][7])):
            raise AdoptionError('Existing project ownership or permissions changed: ' + name)
        if entry['kind'] == 'file' and name not in changed:
            if digest(regular(path)) != entry['sha256'] or core.identity(info) != tuple(entry['identity']):
                raise AdoptionError('A retained project input changed: ' + name)


def run(payload, package_directory):
    if os.geteuid() != 0 or os.uname().sysname != 'Linux':
        raise AdoptionError('Run repository adoption through the owner SSH and sudo command on the VPS.')
    os.umask(0o077)
    owner = pwd.getpwnam('codex-christi')
    if Path(owner.pw_dir) != PROJECT:
        raise AdoptionError('The project account home differs from the agreed path.')
    if (payload.get('schema') != 1 or payload.get('operation') != 'adopt-private-repositories'
            or set(payload.get('repositories', {})) != set(DIRECTORIES)
            or not re.fullmatch(r'[a-f0-9]{12}', payload.get('adoption_token', ''))):
        raise AdoptionError('The repository adoption package is invalid.')
    checkpoint = PROJECT / 'backups' / ('repository-adoption-' + payload['adoption_token'])
    if Path(package_directory) != checkpoint or checkpoint.resolve() != checkpoint:
        raise AdoptionError('The adoption package is outside its private checkpoint.')
    if checkpoint.stat().st_uid != owner.pw_uid or stat.S_IMODE(checkpoint.stat().st_mode) != 0o700:
        raise AdoptionError('The adoption checkpoint has unexpected ownership or permissions.')
    journal_path = checkpoint / 'adoption-report.json'
    if journal_path.exists():
        raise AdoptionError('This adoption already has a receipt; inspect it before any retry.')
    context = ProbeContext(checkpoint, DIRECTORIES)
    plans, installed_git, created_files, created_dirs, changed_files = {}, [], [], [], []
    journal = {'status': 'preparing', 'checkpoint': str(checkpoint), 'adoption_token': payload['adoption_token'],
               'containers_changed': False, 'databases_changed': False, 'public_traffic_changed': False,
               'github_credentials_used': False, 'repositories': {}}
    def save():
        temporary = checkpoint / '.adoption-report.tmp'
        if temporary.exists():
            temporary.unlink()
        write_new(temporary, (json.dumps(journal, indent=2, sort_keys=True) + '\n').encode(), owner)
        os.replace(temporary, journal_path)
    with core.release_lock(PROJECT, owner.pw_uid), cancellation_signals():
        rows, installed = validate_installation(payload['installation'], owner)
        if payload.get('installed_hashes') != installed.get('configuration_sha256'):
            raise AdoptionError('The saved configuration hashes differ from the successful VPS installation.')
        print('Checking the current private HTTPS path and recovery records...', flush=True)
        journal['checks_before'] = probes.run_checks(context, BASE_REVISION)
        for role, root in DIRECTORIES.items():
            if os.path.lexists(root / '.git'):
                raise AdoptionError('A deployment directory already has Git metadata; it was preserved.')
            if root.stat().st_uid != owner.pw_uid or stat.S_IMODE(root.stat().st_mode) != 0o700:
                raise AdoptionError('A deployment directory has unexpected ownership or permissions.')
            item = payload['repositories'][role]
            if item.get('revision') != REVISIONS[role] or item.get('branch') != BRANCHES[role]:
                raise AdoptionError('An adoption revision or branch differs from the reviewed candidate.')
            stage = checkpoint / ('staged-' + role)
            make_directory(stage, owner)
            for kind, metadata in (('source', False), ('git', True)):
                archive = checkpoint / (role + '-' + kind + '.tar')
                record = item['source_archive' if kind == 'source' else 'git_archive']
                data = regular(archive, MAX_ARCHIVE)
                if len(data) != record['bytes'] or digest(data) != record['sha256']:
                    raise AdoptionError('A received repository archive checksum differs.')
                extract_archive(archive, stage, item['files'] if kind == 'source' else item['git_files'], owner,
                                metadata=metadata)
            verify_git(stage, item, owner)
            plans[role] = plan_files(role, root, stage, item['files'], payload['installed_hashes'])
            compare_compose(role, root, stage, PROJECT / 'backups' / ('frontend-private-install-' + INSTALL_TOKEN))
        preview = DIRECTORIES['edge'] / 'private/Caddyfile.preview'
        guarded = checkpoint / 'staged-edge/config/Caddyfile.private'
        if regular(preview) != regular(guarded):
            raise AdoptionError('The existing private Caddy guard differs from the reviewed guarded configuration.')
        retained_compose = DIRECTORIES['frontend'] / '.deploy/current-compose.yml'
        if digest(regular(retained_compose)) != payload['installed_hashes']['frontend/docker-compose.yml']:
            raise AdoptionError('The recorded frontend recovery Compose differs from the verified initial release.')
        # Validate recovery identifiers without reading or returning runtime settings.
        lines = regular(DIRECTORIES['frontend'] / '.deploy/current.env').decode().splitlines()
        values = dict(line.split('=', 1) for line in lines)
        if (len(lines) != 3 or set(values) != {'DEPLOY_REVISION', 'DEPLOY_IMAGE', 'DATASTORE_CHECK_IMAGE'}
                or values['DEPLOY_REVISION'] != BASE_REVISION
                or any(not re.fullmatch(r'sha256:[a-f0-9]{64}', values[key])
                       for key in ('DEPLOY_IMAGE', 'DATASTORE_CHECK_IMAGE'))):
            raise AdoptionError('The retained frontend recovery identifiers are invalid.')
        runtime = subprocess.run([*core.DOCKER, 'container', 'inspect', '--format', '{{.Image}}', 'codex-christi-next'],
                                 env=core.ENVIRONMENT, capture_output=True, timeout=20, check=True)
        if runtime.stdout.decode().strip() != values['DEPLOY_IMAGE']:
            raise AdoptionError('The retained recovery image differs from the running frontend.')
        checker = subprocess.run([*core.DOCKER, 'image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', values['DATASTORE_CHECK_IMAGE']],
                                 env=core.ENVIRONMENT, capture_output=True, timeout=20, check=True)
        if checker.stdout.decode().strip() != values['DATASTORE_CHECK_IMAGE'] + ' linux/amd64':
            raise AdoptionError('The retained recovery checker image is unavailable or differs.')
        save()
        try:
            print('Adding the reviewed source and Git tracking in the existing directories...', flush=True)
            journal['status'] = 'adopting'
            save()
            for role, root in DIRECTORIES.items():
                item, plan, stage = payload['repositories'][role], plans[role], checkpoint / ('staged-' + role)
                if tree_state(root) != plan['before']:
                    raise AdoptionError('Project files changed after the adoption preflight.')
                for name in plan['changes']:
                    path = root / name
                    previous = regular(path)
                    backup = checkpoint / ('previous-' + role)
                    make_directory(backup, owner)
                    for parent in reversed((backup / name).parent.parents):
                        if parent != backup and backup in parent.parents:
                            make_directory(parent, owner)
                    make_directory((backup / name).parent, owner)
                    write_new(backup / name, previous, owner)
                    candidate = regular(stage / name)
                    changed_files.append((path, previous, plan['before']['entries'][name]['identity'], candidate))
                    overwrite_same_inode(path, plan['before']['entries'][name]['identity'], candidate)
                for name in plan['additions']:
                    path = root / name
                    for parent in reversed((path.parent, *path.parent.parents)):
                        if parent == root or root not in parent.parents:
                            continue
                        if not parent.exists():
                            make_directory(parent, owner)
                            created_dirs.append(parent)
                    record = next(record for record in item['files'] if record['path'] == name)
                    data = regular(stage / name)
                    change = {'path': path, 'sha256': digest(data), 'source': stage / name,
                              'complete': False, 'inode': None}
                    def remember(info, change=change):
                        change['inode'] = info.st_ino
                        created_files.append(change)
                    write_new(path, data, owner, 0o700 if record['git_mode'] == '100755' else 0o600,
                              created=remember)
                    change['complete'] = True
                # Git is installed only after the complete reviewed worktree exists.
                if os.path.lexists(root / '.git'):
                    raise AdoptionError('Git metadata appeared during adoption; it was preserved.')
                os.rename(stage / '.git', root / '.git')
                installed_git.append((root / '.git', stage / '.git', (root / '.git').stat().st_ino))
                verify_git(root, item, owner)
                verify_preserved(root, plan['before'], set(plan['changes']), git_added=True)
                journal['repositories'][role] = {'directory': str(root), 'revision': item['revision'],
                    'branch': item['branch'], 'clean': True, 'new_source_files': len(plan['additions']),
                    'updated_source_files': plan['changes'], 'existing_inodes_preserved': True}
                save()
            journal['checks_after'] = probes.run_checks(context, BASE_REVISION)
            if core.containers() != rows:
                raise AdoptionError('Container metadata changed during repository adoption.')
            journal['status'] = 'adopted'
            save()
            return journal
        except BaseException:
            conflicts = []
            for destination, stage, inode in reversed(installed_git):
                try:
                    if destination.is_symlink() or destination.stat().st_ino != inode:
                        raise AdoptionError('Git metadata changed during recovery.')
                    os.rename(destination, stage)
                except (OSError, AdoptionError):
                    conflicts.append(str(destination))
            for change in reversed(created_files):
                path = change['path']
                try:
                    info = path.lstat()
                    data = regular(path)
                    candidate = regular(change['source'])
                    if info.st_ino != change['inode'] or info.st_uid != owner.pw_uid:
                        conflicts.append(str(path))
                    elif digest(data) == change['sha256'] or (
                            not change['complete'] and candidate.startswith(data)):
                        path.unlink()
                    else:
                        conflicts.append(str(path))
                except (OSError, AdoptionError):
                    conflicts.append(str(path))
            for path in reversed(created_dirs):
                try:
                    path.rmdir()
                except (OSError, AdoptionError):
                    conflicts.append(str(path))
            for path, previous, identity, candidate in reversed(changed_files):
                try:
                    info = path.lstat()
                    current = regular(path)
                    if ((info.st_dev, info.st_ino) != tuple(identity[:2])
                            or (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (
                                identity[5], identity[6], stat.S_IMODE(identity[7]))):
                        conflicts.append(str(path))
                    elif current == candidate or own_partial_write(previous, candidate, current):
                        overwrite_same_inode(path, core.identity(info), previous)
                    elif current != previous:
                        conflicts.append(str(path))
                except (OSError, AdoptionError):
                    conflicts.append(str(path))
            journal.update(status='recovery-needs-review' if conflicts else 'files-recovered', recovery_conflicts=conflicts)
            save()
            raise
