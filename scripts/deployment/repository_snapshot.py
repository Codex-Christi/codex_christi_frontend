"""Package one exact Git tree and its shallow metadata using local Git only.

No checkout is written on the Mac. Source files remain tar members, including
names which differ only by case. The Git object store contains the selected
commit and its current tree, without earlier commits or deleted credentials.
"""

import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import tarfile
import tempfile


MAX_FILES = 20000
MAX_FILE_BYTES = 64 * 1024 ** 2
MAX_SOURCE_BYTES = 512 * 1024 ** 2
MAX_METADATA_BYTES = 512 * 1024 ** 2
REVISION = re.compile(r'[0-9a-f]{40}')
BRANCH = re.compile(r'[A-Za-z0-9][A-Za-z0-9._/-]{0,150}')
GITHUB = re.compile(r'https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:\.git)?')
PACK = re.compile(r'objects/pack/pack-[0-9a-f]{40}\.(?:pack|idx|rev)')


class SnapshotError(RuntimeError):
    """A bounded diagnostic that never includes command output or file data."""


def _environment(temporary):
    # Do not inherit credential helpers, injected config, SSH agents or tokens.
    return {
        'PATH': '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin',
        'LANG': 'C', 'LC_ALL': 'C', 'TMPDIR': str(temporary),
        'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_SYSTEM': os.devnull,
        'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_ATTR_NOSYSTEM': '1',
        'GIT_TERMINAL_PROMPT': '0', 'GIT_ASKPASS': '/usr/bin/false',
        'SSH_ASKPASS': '/usr/bin/false', 'GIT_ALLOW_PROTOCOL': 'file',
        'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_LFS_SKIP_SMUDGE': '1',
    }


def _git(arguments, *, cwd, environment, output=None, timeout=120):
    try:
        result = subprocess.run(
            ['git', '-c', 'core.hooksPath=' + os.devnull, *arguments],
            cwd=cwd, env=environment, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE if output is None else output,
            stderr=subprocess.PIPE, timeout=timeout,
        )
    except (OSError, subprocess.SubprocessError):
        raise SnapshotError('A local Git snapshot command could not complete.') from None
    if result.returncode:
        raise SnapshotError('A local Git snapshot command failed.')
    if output is None:
        if len(result.stdout) > 16 * 1024 ** 2:
            raise SnapshotError('Git snapshot metadata exceeds its size limit.')
        return result.stdout
    return b''


def _plain_parents(path):
    for parent in (path, *path.parents):
        if not parent.is_dir() or parent.is_symlink():
            raise SnapshotError('The snapshot path is missing or redirected.')


def _safe_path(name):
    if (not isinstance(name, str) or not name or name.startswith('/')
            or '\\' in name or any(ord(character) < 32 or ord(character) == 127 for character in name)):
        raise SnapshotError('The Git tree contains an unsupported path.')
    path = PurePosixPath(name)
    if (str(path) != name or any(part in {'.', '..'} or part.casefold() == '.git' for part in path.parts)):
        raise SnapshotError('The Git tree contains an unsupported path.')
    if (path.name == '.env' or path.name.startswith('.env.')) and not path.name.endswith('.example'):
        raise SnapshotError('The Git tree contains a runtime environment file.')
    if path.name.endswith(('.key', '.key.pem')):
        raise SnapshotError('The Git tree contains a private-key filename.')
    return path


def _tree(git_dir, revision, environment):
    prefix = ['--git-dir', str(git_dir)]
    raw = _git([*prefix, 'ls-tree', '-r', '-t', '-l', '-z', revision],
               cwd=git_dir.parent, environment=environment)
    files, directories, objects, total = {}, [], {revision}, 0
    root_tree = _git([*prefix, 'rev-parse', revision + '^{tree}'],
                     cwd=git_dir.parent, environment=environment).decode().strip()
    if not REVISION.fullmatch(root_tree):
        raise SnapshotError('The selected root tree is invalid.')
    objects.add(root_tree)
    for record in raw.split(b'\0'):
        if not record:
            continue
        header, separator, encoded_path = record.partition(b'\t')
        try:
            mode, kind, oid, size = header.decode('ascii').split()
            name = encoded_path.decode('utf-8')
        except (UnicodeError, ValueError):
            raise SnapshotError('The Git tree metadata is invalid.') from None
        if not separator or not REVISION.fullmatch(oid):
            raise SnapshotError('The Git tree metadata is invalid.')
        _safe_path(name)
        objects.add(oid)
        if kind == 'tree' and mode == '040000' and size == '-':
            directories.append(name)
        elif kind == 'blob' and mode in {'100644', '100755'}:
            if not size.isdecimal() or int(size) > MAX_FILE_BYTES or name in files:
                raise SnapshotError('A tracked file exceeds the supported snapshot limits.')
            total += int(size)
            files[name] = {'path': name, 'git_mode': mode, 'object_id': oid, 'bytes': int(size)}
        else:
            raise SnapshotError('Symlinks and submodules need a separate adoption review.')
        if len(files) + len(directories) > MAX_FILES or total > MAX_SOURCE_BYTES:
            raise SnapshotError('The Git tree exceeds the supported snapshot limits.')
    if not files:
        raise SnapshotError('The Git snapshot has no tracked files.')
    return files, sorted(directories), objects, root_tree


def _config(branch, remote_url):
    result = ('[core]\n\trepositoryformatversion = 0\n\tbare = false\n'
              '\tfilemode = true\n\tignorecase = false\n\tautocrlf = false\n'
              '\thooksPath = ' + os.devnull + '\n')
    if remote_url is not None:
        result += ('[remote "origin"]\n\turl = ' + remote_url
                   + '\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n')
    return result.encode()


def _tar_file(bundle, name, data, mode):
    member = tarfile.TarInfo(name)
    member.size, member.mode = len(data), mode
    member.uid = member.gid = member.mtime = 0
    member.uname = member.gname = ''
    bundle.addfile(member, io.BytesIO(data))


def _source_archive(raw_path, output_path, files, directories):
    seen_files, seen_directories = set(), set()
    with tarfile.open(raw_path, 'r:') as source, tarfile.open(output_path, 'w', format=tarfile.PAX_FORMAT) as target:
        for member in source:
            name = member.name.removesuffix('/') if member.isdir() else member.name
            _safe_path(name)
            if member.isdir():
                if name not in directories or name in seen_directories:
                    raise SnapshotError('The source archive contains an unexpected directory.')
                seen_directories.add(name)
                continue
            if not member.isfile() or name not in files or name in seen_files:
                raise SnapshotError('The source archive differs from the selected Git tree.')
            record = files[name]
            if member.size != record['bytes']:
                raise SnapshotError('The source archive differs from the selected Git tree.')
            reader = source.extractfile(member)
            data = reader.read(MAX_FILE_BYTES + 1) if reader else b''
            oid = hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()
            if len(data) != record['bytes'] or oid != record['object_id']:
                raise SnapshotError('Git archive attributes changed or omitted tracked content.')
            if re.search(br'-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----', data):
                raise SnapshotError('A tracked file contains private-key material.')
            record['sha256'] = hashlib.sha256(data).hexdigest()
            _tar_file(target, name, data, 0o755 if record['git_mode'] == '100755' else 0o644)
            seen_files.add(name)
    if seen_files != set(files):
        raise SnapshotError('Git archive attributes changed or omitted tracked content.')


def _metadata_archive(git_dir, output_path, branch):
    included, total = set(), 0
    fixed = {'HEAD', 'config', 'index', 'packed-refs', 'shallow', 'refs/heads/' + branch}
    with tarfile.open(output_path, 'w', format=tarfile.PAX_FORMAT) as target:
        # Packed refs can leave the refs directory empty, but Git still needs it
        # to recognize the restored repository.
        for name in ('.git', '.git/objects', '.git/objects/pack', '.git/refs', '.git/refs/heads'):
            member = tarfile.TarInfo(name)
            member.type, member.mode = tarfile.DIRTYPE, 0o700
            member.uid = member.gid = member.mtime = 0
            target.addfile(member)
        for path in sorted(git_dir.rglob('*')):
            info = path.lstat()
            if stat.S_ISDIR(info.st_mode):
                continue
            relative = path.relative_to(git_dir).as_posix()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise SnapshotError('The shallow Git metadata has an unsupported file type.')
            if relative == 'objects/info/alternates':
                raise SnapshotError('The shallow Git snapshot depends on another object store.')
            if relative not in fixed and not PACK.fullmatch(relative):
                # Fresh Git templates contain samples and a description; neither is shipped.
                if relative == 'description' or relative == 'info/exclude' or relative.startswith('hooks/'):
                    continue
                raise SnapshotError('The shallow Git metadata contains an unexpected file.')
            total += info.st_size
            if total > MAX_METADATA_BYTES:
                raise SnapshotError('The shallow Git metadata exceeds its size limit.')
            _tar_file(target, '.git/' + relative, path.read_bytes(), 0o600)
            included.add(relative)
    if not {'HEAD', 'config', 'index'} <= included or not any(name.endswith('.pack') for name in included):
        raise SnapshotError('The shallow Git metadata is incomplete.')
    return sorted(included)


def _artifact(path):
    digest = hashlib.sha256()
    with path.open('rb') as source:
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
    return {'filename': path.name, 'bytes': path.stat().st_size, 'sha256': digest.hexdigest()}


def create_snapshot(source_repo, revision, branch, output_directory, *, remote_url=None):
    """Write source.tar, git-metadata.tar and snapshot.json to a new directory.

    The source branch must point at the explicitly requested commit. A supplied
    origin is recorded only as a credential-free GitHub HTTPS URL; it is never
    contacted. Existing destinations are refused, including empty directories.
    """
    if (not isinstance(revision, str) or not REVISION.fullmatch(revision)
            or not isinstance(branch, str) or not BRANCH.fullmatch(branch)
            or branch.endswith('/') or '..' in branch or '//' in branch
            or branch.endswith('.lock') or '@{' in branch
            or any(part.startswith('.') or part.endswith('.') for part in branch.split('/'))
            or (remote_url is not None and (not isinstance(remote_url, str) or not GITHUB.fullmatch(remote_url)))):
        raise SnapshotError('The selected Git revision, branch or origin is invalid.')
    try:
        source_repo = Path(source_repo).resolve(strict=True)
    except (OSError, ValueError):
        raise SnapshotError('The local source repository is unavailable.') from None
    _plain_parents(source_repo)
    output = Path(output_directory).absolute()
    _plain_parents(output.parent)
    if output.exists() or output.is_symlink():
        raise SnapshotError('The snapshot destination already exists.')
    created, completed, published = False, False, {}
    try:
        output.mkdir(mode=0o700)
        created = True
        with tempfile.TemporaryDirectory(prefix='.snapshot-', dir=output) as directory:
            temporary = Path(directory)
            environment = _environment(temporary)
            git_dir = temporary / 'metadata.git'
            _git(['clone', '--bare', '--depth=1', '--single-branch', '--no-tags', '--branch', branch,
                  source_repo.as_uri(), str(git_dir)], cwd=temporary, environment=environment)
            prefix = ['--git-dir', str(git_dir)]
            def git(arguments):
                return _git([*prefix, *arguments], cwd=temporary, environment=environment)
            if (git(['rev-parse', 'HEAD']).decode().strip() != revision
                    or git(['rev-parse', '--show-object-format']).decode().strip() != 'sha1'
                    or git(['for-each-ref', '--format=%(refname) %(objectname)']).decode().splitlines()
                    != ['refs/heads/' + branch + ' ' + revision]):
                raise SnapshotError('The selected branch moved or the shallow snapshot has extra references.')
            files, directories, expected_objects, tree = _tree(git_dir, revision, environment)
            physical = git(['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']).decode().splitlines()
            if len(physical) != len(set(physical)) or set(physical) != expected_objects:
                raise SnapshotError('The shallow object store contains missing or extra history.')
            shallow = (git_dir / 'shallow').read_text().splitlines() if (git_dir / 'shallow').exists() else []
            if shallow not in ([], [revision]):
                raise SnapshotError('The shallow boundary does not match the selected commit.')
            if not shallow and len(git(['cat-file', '-p', revision]).split(b'\n\n', 1)[0].split(b'\nparent ')) > 1:
                raise SnapshotError('The shallow snapshot is missing its parent boundary.')
            (git_dir / 'config').write_bytes(_config(branch, remote_url))
            (git_dir / 'HEAD').write_text('ref: refs/heads/' + branch + '\n')
            git(['--work-tree', str(temporary / 'no-checkout'), 'read-tree', revision])
            git(['fsck', '--strict', '--no-reflogs'])
            raw = temporary / 'raw-source.tar'
            with raw.open('xb') as target:
                _git([*prefix, 'archive', '--format=tar', revision], cwd=temporary,
                     environment=environment, output=target)
            source_tar, metadata_tar = temporary / 'source.tar', temporary / 'git-metadata.tar'
            _source_archive(raw, source_tar, files, directories)
            metadata_files = _metadata_archive(git_dir, metadata_tar, branch)
            manifest = {'version': 1, 'status': 'packaged', 'revision': revision, 'tree': tree,
                        'branch': branch, 'origin': remote_url, 'shallow': shallow,
                        'object_count': len(expected_objects), 'directories': directories,
                        'files': [files[name] for name in sorted(files)],
                        'source': _artifact(source_tar), 'git_metadata': _artifact(metadata_tar),
                        'git_metadata_files': metadata_files}
            for path in (source_tar, metadata_tar):
                os.chmod(path, 0o600)
                destination = output / path.name
                # The owned temporary directory is on the same filesystem.
                # Link with no overwrite, then remove the temporary link on exit.
                os.link(path, destination, follow_symlinks=False)
                detail = destination.lstat()
                published[destination] = (detail.st_dev, detail.st_ino)
            target = output / 'snapshot.json'
            with target.open('x', encoding='utf-8') as receipt:
                os.chmod(target, 0o600)
                detail = os.fstat(receipt.fileno())
                published[target] = (detail.st_dev, detail.st_ino)
                json.dump(manifest, receipt, indent=2, sort_keys=True)
                receipt.write('\n')
        completed = True
        return manifest
    finally:
        if created and not completed:
            for path, before in published.items():
                try:
                    detail = path.lstat()
                    if stat.S_ISREG(detail.st_mode) and (detail.st_dev, detail.st_ino) == before:
                        path.unlink()
                except FileNotFoundError:
                    pass
            try:
                output.rmdir()
            except OSError:
                # Never remove an unexpected file left by another writer.
                pass
