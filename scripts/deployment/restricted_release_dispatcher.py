#!/usr/bin/python3 -I
"""Restricted SSH entry point for staging and the frontend release command.

Staging uses the account's ordinary UID. Only the frontend account may
submit a bounded request to the installed release verifier.
"""

from contextlib import contextmanager
import ctypes
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import signal
import stat
import subprocess
import sys


ROLES = {'codex-christi-frontend-deploy': 'frontend',
         'codex-christi-nginx-deploy': 'nginx'}
SPOOL_ROOT = Path('/var/lib/codex-christi-release-inbox')
LIMITS = {'frontend': 4 * 1024 ** 3, 'nginx': 1024 ** 2}
TIMEOUTS = {'frontend': 1800, 'nginx': 60}
DISK_RESERVE = 4 * 1024 ** 3
CHUNK_SIZE = 1024 ** 2
REQUEST = re.compile(r'stage ([0-9a-f]{40}) ([1-9][0-9]{0,9}) ([0-9a-f]{64})', re.ASCII)
FRONTEND_RELEASE = re.compile(
    r'(?:prepare [1-9][0-9]{0,17} [0-9a-f]{40}'
    r'|deploy [1-9][0-9]{0,17} [0-9a-f]{40} [1-9][0-9]{0,9} [0-9a-f]{64})', re.ASCII)
FRONTEND_VERIFIER = '/usr/local/libexec/codex-christi-frontend-release/approved_frontend_release.py'
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
LOCK_NAME = 'stage.lock'
CANDIDATE_NAME = 'candidate'


class Refused(RuntimeError):
    """A request cannot be completed. Only fixed error text reaches SSH."""


def parse_request(command):
    match = REQUEST.fullmatch(command)
    if match is None:
        return None
    return match[1], int(match[2]), match[3]


def check_directory(info, uid, gid=None, mode=None):
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != uid
            or (gid is not None and info.st_gid != gid)
            or (mode is not None and stat.S_IMODE(info.st_mode) != mode)
            or info.st_mode & 0o022):
        raise Refused()


@contextmanager
def protected_spool_root():
    """Open each component without following links, checking root ownership."""
    descriptor = os.open('/', DIRECTORY_FLAGS)
    try:
        check_directory(os.fstat(descriptor), 0)
        for component in SPOOL_ROOT.parts[1:]:
            child = os.open(component, DIRECTORY_FLAGS, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
            check_directory(os.fstat(descriptor), 0)
        check_directory(os.fstat(descriptor), 0, 0, 0o755)
        yield descriptor
    finally:
        os.close(descriptor)


def verify_lock(descriptor, role_fd, owner_uid, owner_gid):
    info = os.fstat(descriptor)
    current = os.stat(LOCK_NAME, dir_fd=role_fd, follow_symlinks=False)
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != owner_uid
            or info.st_gid != owner_gid or stat.S_IMODE(info.st_mode) != 0o444
            or info.st_nlink != 1 or info.st_size != 0
            or (info.st_dev, info.st_ino) != (current.st_dev, current.st_ino)):
        raise Refused()


def check_space(descriptor, required, reserve):
    filesystem = os.fstatvfs(descriptor)
    if filesystem.f_bavail * filesystem.f_frsize < required + reserve:
        raise Refused()


@contextmanager
def deadline(seconds):
    # An interrupted SSH transfer must release its lock and remove its partial
    # directory. No background child process is created.
    def interrupted(signum, frame):
        raise Refused()

    signals = (signal.SIGALRM, signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
    previous = {number: signal.signal(number, interrupted) for number in signals}
    signal.alarm(seconds)
    try:
        yield
    finally:
        signal.alarm(0)
        for number, handler in previous.items():
            signal.signal(number, handler)


def create_file(directory_fd, name):
    descriptor = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                         0o600, dir_fd=directory_fd)
    try:
        os.fchmod(descriptor, 0o600)
        return os.fdopen(descriptor, 'wb')
    except BaseException:
        os.close(descriptor)
        raise


def copy_checked_artifact(stream, directory_fd, size, checksum, reserve):
    digest = hashlib.sha256()
    remaining = size
    with create_file(directory_fd, 'artifact') as output:
        while remaining:
            block = stream.read(min(CHUNK_SIZE, remaining))
            if not isinstance(block, bytes) or not block or len(block) > remaining:
                raise Refused()
            check_space(directory_fd, len(block), reserve)
            output.write(block)
            digest.update(block)
            remaining -= len(block)
        if stream.read(1) != b'' or not hmac.compare_digest(digest.hexdigest(), checksum):
            raise Refused()
        output.flush()
        os.fsync(output.fileno())


def publish_no_replace(directory_fd, partial):
    """Publish the complete directory without replacing even an empty target.

    Linux renameat2(RENAME_NOREPLACE) is available on the deployment host.
    The Darwin variant is used only for local fixture tests.
    """
    library = ctypes.CDLL(None, use_errno=True)
    if sys.platform == 'linux':
        rename = library.renameat2
        flags = 1  # RENAME_NOREPLACE
    elif sys.platform == 'darwin':
        rename = library.renameatx_np
        flags = 4  # RENAME_EXCL
    else:
        raise Refused()
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int,
                       ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(directory_fd, os.fsencode(partial), directory_fd,
              os.fsencode(CANDIDATE_NAME), flags) != 0:
        raise Refused()


def cleanup_partial(role_fd, partial, partial_fd):
    """Remove only files in the directory this invocation actually opened."""
    try:
        original = os.fstat(partial_fd)
        current = os.stat(partial, dir_fd=role_fd, follow_symlinks=False)
        if (original.st_dev, original.st_ino) != (current.st_dev, current.st_ino):
            return
        for name in ('artifact', 'receipt.json'):
            try:
                os.unlink(name, dir_fd=partial_fd)
            except FileNotFoundError:
                pass
        os.rmdir(partial, dir_fd=role_fd)
    except OSError:
        # Do not remove an unexpected entry, other candidate or directory.
        # A stale partial causes future staging to fail closed until reviewed.
        pass


def verify_partial(role_fd, partial, partial_fd, uid, gid, artifact_size, receipt_size):
    original = os.fstat(partial_fd)
    current = os.stat(partial, dir_fd=role_fd, follow_symlinks=False)
    check_directory(current, uid, gid, 0o700)
    if (original.st_dev, original.st_ino) != (current.st_dev, current.st_ino):
        raise Refused()
    if set(os.listdir(partial_fd)) != {'artifact', 'receipt.json'}:
        raise Refused()
    for name, size in (('artifact', artifact_size), ('receipt.json', receipt_size)):
        info = os.stat(name, dir_fd=partial_fd, follow_symlinks=False)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_gid != gid
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1
                or info.st_size != size):
            raise Refused()


def stage(role, request, stream, root_fd, uid, gid, *, owner_uid=0, owner_gid=0,
          reserve=DISK_RESERVE):
    """Stage one request beneath an already-open, verified spool root.

    The owner/margin parameters allow temporary-directory tests without root;
    production always uses the constants and actual deployment identity.
    """
    revision, size, checksum = request
    if role not in LIMITS or not 0 < size <= LIMITS[role]:
        raise Refused()
    check_directory(os.fstat(root_fd), owner_uid, owner_gid, 0o755)
    role_fd = os.open(role, DIRECTORY_FLAGS, dir_fd=root_fd)
    try:
        check_directory(os.fstat(role_fd), uid, gid, 0o700)
        lock_fd = os.open(LOCK_NAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                          dir_fd=role_fd)
        try:
            verify_lock(lock_fd, role_fd, owner_uid, owner_gid)
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            verify_lock(lock_fd, role_fd, owner_uid, owner_gid)
            # No second candidate or accumulated incomplete uploads. An owner
            # must review and clear the inbox before another stage is allowed.
            if os.listdir(role_fd) != [LOCK_NAME]:
                raise Refused()
            check_space(role_fd, size, reserve)
            with deadline(TIMEOUTS[role]):
                partial = '.incoming-' + secrets.token_hex(16)
                os.mkdir(partial, 0o700, dir_fd=role_fd)
                partial_fd = os.open(partial, DIRECTORY_FLAGS, dir_fd=role_fd)
                try:
                    check_directory(os.fstat(partial_fd), uid, gid, 0o700)
                    copy_checked_artifact(stream, partial_fd, size, checksum, reserve)
                    receipt = {'role': role, 'revision': revision, 'sha256': checksum, 'bytes': size}
                    receipt_bytes = json.dumps(receipt, sort_keys=True, separators=(',', ':')).encode('ascii') + b'\n'
                    check_space(partial_fd, len(receipt_bytes), reserve)
                    with create_file(partial_fd, 'receipt.json') as output:
                        output.write(receipt_bytes)
                        output.flush()
                        os.fsync(output.fileno())
                    os.fsync(partial_fd)
                    verify_lock(lock_fd, role_fd, owner_uid, owner_gid)
                    if set(os.listdir(role_fd)) != {LOCK_NAME, partial}:
                        raise Refused()
                    verify_partial(role_fd, partial, partial_fd, uid, gid, size, len(receipt_bytes))
                    publish_no_replace(role_fd, partial)
                    os.fsync(role_fd)
                finally:
                    # After successful rename the partial name no longer exists;
                    # its published candidate is never removed by this process.
                    cleanup_partial(role_fd, partial, partial_fd)
                    os.close(partial_fd)
            return receipt
        finally:
            os.close(lock_fd)
    finally:
        os.close(role_fd)


def main():
    os.umask(0o077)
    try:
        uid = os.getuid()
        account = pwd.getpwuid(uid)
        role = ROLES.get(account.pw_name)
        command = os.environ.get('SSH_ORIGINAL_COMMAND', '')
        if not role or uid == 0 or os.geteuid() != uid:
            print('CODEX_DEPLOY_ACCESS=denied', flush=True)
            return 126
        if command == 'status':
            print('CODEX_DEPLOY_ACCESS=' + role + ':status-only', flush=True)
            return 0
        if role == 'frontend' and FRONTEND_RELEASE.fullmatch(command):
            if os.getgid() != account.pw_gid or os.getegid() != account.pw_gid:
                raise Refused()
            result = subprocess.run(
                ('/usr/bin/sudo', '-n', '-u', 'root', '--', '/usr/bin/python3', '-I', '-B', FRONTEND_VERIFIER),
                input=(command + '\n').encode('ascii'),
                env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LC_ALL':'C'}, check=False,
            )
            return result.returncode
        request = parse_request(command)
        if request is None:
            print('CODEX_DEPLOY_ACCESS=denied', flush=True)
            return 126
        if os.getgid() != account.pw_gid or os.getegid() != account.pw_gid:
            raise Refused()
        with protected_spool_root() as root_fd:
            receipt = stage(role, request, sys.stdin.buffer, root_fd, uid, account.pw_gid)
        print('CODEX_RELEASE_STAGED={role}:{revision}:{sha256}:{bytes}'.format(**receipt), flush=True)
        return 0
    except (Refused, OSError, ValueError, AttributeError, KeyboardInterrupt):
        try:
            print('CODEX_RELEASE_STAGE=refused', flush=True)
        except OSError:
            pass
        return 1
    except KeyError:
        print('CODEX_DEPLOY_ACCESS=denied', flush=True)
        return 126


if __name__ == '__main__':
    raise SystemExit(main())
