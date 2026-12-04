#!/usr/bin/env python3
"""Apply the reviewed edge-name change to five local configuration files.

This changes local files only. It does not invoke Git, Docker, SSH or a network.
"""

import argparse
import hashlib
import os
from pathlib import Path
import stat
import sys
import tempfile


OLD_NAME = b'shared-edge'
NEW_NAME = b'jambo-codex-dev-edge'
# Exact reviewed contents, before and after the literal name replacement.
FILES = {
    ('jambo-codex-dev-edge', 'compose.yml'): (
        'ad64d4e32659720fadcd66273f26b566321ff99f13d985d9c1e99413270c3f48',
        '7bb245ef1a6addd383a414f484049b33ddbc683a0f15afec7f0ba7e00ec7ff3a'),
    ('jambo-codex-dev-edge', 'compose.public.yml'): (
        'b05499076d384282a080d50c319c1b03299811015d8c250e0744e3f508063920',
        'e2b57a67804ac9399ede0f866e0307424001d3ea818c115faf40994a8282fd5f'),
    ('jambo-codex-dev-edge', 'README.md'): (
        'a688f487e10fbc1fce40f9cb2dabd87fe539377bad2772413a67054049687dd3',
        '74473bbbde4be935d55cec9d77e2486b442bb3dc18b5e426c0c1aee1bd3aeaf0'),
    ('codex-nginx', 'nginx/production.conf'): (
        '5eab712c250beb380ef9a20f8cbcd55b9061ac12286ef99609812b94fad5f4d4',
        '40298b7161626c0c8eb0d185ff9f04599d523ca2011974bb23b19dd850ea84a2'),
    ('codex-nginx', 'README.md'): (
        '1d83c402223b3b416790ce0232b436ce07ecca02f4bfe1cd48ce5ac078923c9c',
        'cf762a2a920d3e9c0a9ee76a6ac0ff0d4c49ce24e641b0434128c16a6db3b5b2'),
}


class RenameError(RuntimeError):
    pass


def digest(data):
    return hashlib.sha256(data).hexdigest()


def safe_path(projects, repository, name):
    root = projects / repository
    if root.is_symlink() or not root.is_dir():
        raise RenameError('A repository directory is missing or redirected: ' + repository)
    path = root
    for part in Path(name).parts:
        path = path / part
        if path.is_symlink():
            raise RenameError('A reviewed path is redirected: ' + repository + '/' + name)
    return path


def read_file(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, 'rb') as source:
        metadata = os.fstat(source.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > 300000:
            raise RenameError('A reviewed input is not a regular configuration file.')
        return source.read(), stat.S_IMODE(metadata.st_mode)


def replace_file(path, data, mode):
    descriptor, temporary = tempfile.mkstemp(prefix='.edge-name-', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'wb') as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def rename(projects, check_only=False):
    pending = []
    # Inspect the entire fixed scope before creating backups or editing anything.
    for (repository, name), (before, after) in FILES.items():
        path = safe_path(projects, repository, name)
        original, mode = read_file(path)
        current = digest(original)
        if current == after:
            continue
        if current != before:
            raise RenameError('A reviewed file changed; preserved without edits: ' + repository + '/' + name)
        updated = original.replace(OLD_NAME, NEW_NAME)
        if digest(updated) != after:
            raise RenameError('The reviewed replacement checksum does not match.')
        pending.append((repository, name, original, updated, mode))
    if check_only:
        print('Edge identity preflight=OK; pending files=' + str(len(pending)) + '; no files changed')
        return
    if not pending:
        print('Edge identity already matches jambo-codex-dev-edge; no files changed.')
        return

    backup = Path(tempfile.mkdtemp(prefix='jambo-codex-edge-name-'))
    backup.chmod(0o700)
    for index, (_, name, original, _, _) in enumerate(pending):
        destination = backup / (str(index) + '-' + Path(name).name)
        descriptor = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, 'wb') as output:
            output.write(original)
    changed = []
    try:
        for item in pending:
            repository, name, original, updated, mode = item
            path = safe_path(projects, repository, name)
            if read_file(path) != (original, mode):
                raise RenameError('A reviewed file changed during the update; stopping.')
            changed.append(item)
            replace_file(path, updated, mode)
        for (repository, name), (_, after) in FILES.items():
            if digest(read_file(safe_path(projects, repository, name))[0]) != after:
                raise RenameError('A final configuration checksum differs.')
    except BaseException:
        conflicts = []
        for repository, name, original, updated, mode in reversed(changed):
            try:
                path = safe_path(projects, repository, name)
                current, current_mode = read_file(path)
                if (current, current_mode) == (updated, mode):
                    replace_file(path, original, mode)
                elif (current, current_mode) != (original, mode):
                    conflicts.append(repository + '/' + name)
            except (OSError, RenameError):
                conflicts.append(repository + '/' + name)
        print('Update stopped; retained original files: ' + str(backup))
        if conflicts:
            print('Concurrent edits preserved; review recovery files for: ' + ', '.join(conflicts))
        raise
    print('Edge project, container, network alias and Caddy volume names: jambo-codex-dev-edge')
    print('Nginx trusted hostname and operating instructions updated; files changed=' + str(len(pending)))
    print('Original configuration copies: ' + str(backup))
    print('Git history/index, VPS services, application data and public traffic=unchanged')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Read-only checksum preflight')
    args = parser.parse_args()
    if sys.platform != 'darwin' or os.geteuid() == 0:
        raise SystemExit('Run on your Mac as its normal user.')
    projects = Path(__file__).resolve().parents[3]
    try:
        rename(projects, args.check)
    except (RenameError, OSError) as error:
        print('Edge name update stopped: ' + (str(error) if isinstance(error, RenameError) else type(error).__name__), file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
