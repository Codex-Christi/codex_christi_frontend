#!/usr/bin/env python3
"""Install the reviewed standalone Caddy files and decouple local Nginx checks.

Run on the Mac. This operates on local source files only: no SSH, containers,
database access, commits, remotes, pushes, keys or public activation.
"""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile


class InstallError(RuntimeError):
    pass


EDGE_FILES = {'.gitignore', '.env.example', 'README.md', 'compose.yml',
              'compose.public.yml', 'versions.env', 'config/Caddyfile.private',
              'config/Caddyfile.production'}
NGINX_FILES = {'.env.example', 'README.md', 'devScripts/verify-configuration.py',
               'devScripts/production.sh', 'tests/test_proxy_release.py'}
OLD_EDGE_FILES = {'caddy-compose.yml', 'caddy-public-compose.yml',
                  'caddy/Caddyfile.private', 'caddy/Caddyfile.production'}


def fingerprint(data):
    return hashlib.sha256(data).hexdigest()


def read_file(path):
    if path.is_symlink() or not path.is_file():
        raise InstallError('An expected file is missing or redirected: ' + path.name)
    if path.stat().st_size > 300000:
        raise InstallError('An input file exceeds the reviewed size limit.')
    return path.read_bytes()


def safe_path(root, name):
    parts = Path(name)
    if parts.is_absolute() or not parts.parts or any(x in ('.git', '..') for x in parts.parts):
        raise InstallError('The update has an unsafe path.')
    path = root / parts
    for item in (path, *path.parents):
        if item == root:
            break
        if item.is_symlink():
            raise InstallError('An update path is redirected by a symlink.')
    return path


def git(root, *arguments, optional=False):
    environment = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}
    result = subprocess.run(['git', '-C', str(root), *arguments], capture_output=True,
                            text=True, check=False, env=environment)
    if result.returncode and not optional:
        raise InstallError('A Git identity check failed; no Git diagnostics were printed.')
    return result.stdout.strip() if result.returncode == 0 else None


def load_manifest(path):
    value = json.loads(read_file(path))
    if set(value) != {'format', 'nginx_revision', 'edge', 'nginx', 'remove_nginx'} or value['format'] != 1:
        raise InstallError('Unsupported edge update manifest.')
    if set(value['edge']) != EDGE_FILES or set(value['nginx']) != NGINX_FILES or set(value['remove_nginx']) != OLD_EDGE_FILES:
        raise InstallError('The update file list differs from the reviewed scope.')
    decoded = {'edge': {}, 'nginx': {}}
    for group in decoded:
        for name, item in value[group].items():
            if set(item) != {'data', 'before_sha256', 'after_sha256', 'mode'}:
                raise InstallError('Unexpected file metadata.')
            content = base64.b64decode(item['data'], validate=True)
            if len(content) > 250000 or fingerprint(content) != item['after_sha256']:
                raise InstallError('An update checksum differs.')
            if b'PRIVATE KEY-----' in content or item['mode'] not in (0o644, 0o755):
                raise InstallError('Private key content or unexpected permissions in the update.')
            if group == 'edge' and item['before_sha256'] is not None:
                raise InstallError('The new edge repository must not overwrite existing source files.')
            decoded[group][name] = (item, content)
    return value, decoded


def write_new(path, data, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix='.edge-new-', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'wb') as output:
            output.write(data)
        os.chmod(temporary, mode)
        # Atomic exclusive creation: an existing/concurrent file is never overwritten.
        os.link(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def replace_file(path, data, mode):
    descriptor, temporary = tempfile.mkstemp(prefix='.edge-update-', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'wb') as output:
            output.write(data)
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def installed(edge, nginx, decoded, removed):
    for group, root in (('edge', edge), ('nginx', nginx)):
        for name, (_, data) in decoded[group].items():
            path = safe_path(root, name)
            if not path.is_file() or path.is_symlink() or fingerprint(read_file(path)) != fingerprint(data):
                return False
    return all(not safe_path(nginx, name).exists() for name in removed)


def install(edge, nginx, manifest, check_only=False):
    for folder in (edge, nginx):
        if folder.is_symlink() or not folder.is_dir():
            raise InstallError('An expected local folder is missing or redirected.')
    edge, nginx = edge.resolve(), nginx.resolve()
    if edge == nginx or edge in nginx.parents or nginx in edge.parents:
        raise InstallError('The two repositories must be separate sibling projects.')
    payload, decoded = load_manifest(manifest)
    if git(nginx, 'rev-parse', '--show-toplevel') != str(nginx):
        raise InstallError('The source folder is not the Nginx repository root.')
    if git(nginx, 'rev-parse', 'HEAD') != payload['nginx_revision']:
        raise InstallError('The Nginx revision changed; refresh this reviewed update first.')
    metadata = edge / '.git'
    if metadata.is_symlink() or (metadata.exists() and not metadata.is_dir()):
        raise InstallError('Unexpected edge Git metadata.')
    if installed(edge, nginx, decoded, payload['remove_nginx']):
        if git(edge, 'rev-parse', '--show-toplevel', optional=True) != str(edge):
            raise InstallError('Files match, but the independent edge Git repository is missing.')
        print('Independent Caddy repository already matches the reviewed update; no changes made.')
        return
    if any(p.name not in ('.git', '.DS_Store') for p in edge.iterdir()):
        raise InstallError('The new edge folder contains files. They were preserved; review before installation.')
    if metadata.exists() and git(edge, 'rev-parse', '--show-toplevel') != str(edge):
        raise InstallError('The edge folder is not an independent Git repository root.')
    for name, (item, _) in decoded['nginx'].items():
        if fingerprint(read_file(safe_path(nginx, name))) != item['before_sha256']:
            raise InstallError('An Nginx source file changed: ' + name)
    for name, digest in payload['remove_nginx'].items():
        if fingerprint(read_file(safe_path(nginx, name))) != digest:
            raise InstallError('A staged Caddy source changed: ' + name)
    if check_only:
        print('Independent Caddy extraction preflight=OK; source files and Git metadata unchanged')
        return

    backup = Path(tempfile.mkdtemp(prefix='jambo-codex-edge-extraction-'))
    backup.chmod(0o700)
    previous = {}
    for name in (*decoded['nginx'], *payload['remove_nginx']):
        path = safe_path(nginx, name)
        data = read_file(path)
        previous[name] = (data, stat.S_IMODE(path.stat().st_mode))
        write_new(backup / name, data, 0o600)
    created_edge, changed_nginx, removed_nginx = [], [], []
    try:
        if not metadata.exists():
            git(edge, 'init', '--quiet', '--initial-branch=main')
        for name, (item, data) in decoded['edge'].items():
            path = safe_path(edge, name)
            write_new(path, data, item['mode'])
            created_edge.append(name)
        for name, (item, data) in decoded['nginx'].items():
            path = safe_path(nginx, name)
            if fingerprint(read_file(path)) != item['before_sha256']:
                raise InstallError('Nginx changed while installing; stopping.')
            changed_nginx.append(name)
            replace_file(path, data, item['mode'])
        for name, digest in payload['remove_nginx'].items():
            path = safe_path(nginx, name)
            if fingerprint(read_file(path)) != digest:
                raise InstallError('A Caddy source changed while installing; stopping.')
            path.unlink()
            removed_nginx.append(name)
        if not installed(edge, nginx, decoded, payload['remove_nginx']):
            raise InstallError('Installed files did not match the reviewed update.')
    except BaseException:
        conflicts = []
        for name in removed_nginx:
            path = safe_path(nginx, name)
            if not path.exists():
                write_new(path, *previous[name])
            else:
                conflicts.append(name)
        for name in reversed(changed_nginx):
            path = safe_path(nginx, name)
            if path.is_file() and not path.is_symlink() and read_file(path) == decoded['nginx'][name][1]:
                replace_file(path, *previous[name])
            elif path.is_file() and not path.is_symlink() and read_file(path) == previous[name][0]:
                pass
            else:
                conflicts.append(name)
        for name in reversed(created_edge):
            path = safe_path(edge, name)
            if path.is_file() and not path.is_symlink() and read_file(path) == decoded['edge'][name][1]:
                path.unlink()
        candidate_directories = {parent for name in decoded['edge']
                                 for parent in (edge / name).parents
                                 if parent != edge and edge in parent.parents}
        for folder in sorted(candidate_directories, key=lambda item: len(item.parts), reverse=True):
            try:
                folder.rmdir()
            except OSError:
                # A concurrent developer file is retained, never removed recursively.
                pass
        print('Extraction stopped; retained recovery files: ' + str(backup))
        if conflicts:
            print('Concurrent edits preserved; inspect recovery files for: ' + ', '.join(conflicts))
        raise
    print('Independent edge repository: ' + str(edge))
    print('Git initialized locally; no commit, remote change or push performed.')
    print('Caddy files now belong to the edge repository; Nginx verification is independent.')
    print('Original Nginx configuration copies: ' + str(backup))
    print('Certificate keys, backend, databases, VPS services, networks and public traffic=unchanged')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Read-only preflight')
    args = parser.parse_args()
    if sys.platform != 'darwin' or os.geteuid() == 0:
        raise SystemExit('Run on your Mac as its normal user.')
    scripts = Path(__file__).resolve().parent
    projects = scripts.parents[2]
    try:
        install(projects / 'jambo-codex-dev-edge', projects / 'codex-nginx',
                scripts / 'edge-repository-update.json', args.check)
    except (InstallError, OSError, ValueError, subprocess.SubprocessError) as error:
        print('Edge extraction stopped: ' + (str(error) if isinstance(error, InstallError) else type(error).__name__))
        raise SystemExit(1)


if __name__ == '__main__':
    main()
