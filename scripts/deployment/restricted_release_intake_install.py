"""Owner-invoked upgrade from status-only access to bounded artifact intake.

The existing protected SSH policy and keys are verified, never changed. The
new dispatcher runs as the deployment identity, not root. This installer only
creates the dedicated inbox and atomically replaces the verified dispatcher.
"""

import base64
from contextlib import ExitStack
import fcntl
import json
import os
from pathlib import Path
import pwd
import signal
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace


INBOX = Path('/var/lib/codex-christi-release-inbox')
HOST_FINGERPRINT = 'SHA256:TLtsmbTG+t17MTtgk/WlPPZzmEBoGr5uA09QhDqNj+A'
LOCK_NAME = 'stage.lock'
EXPECTED_SHEBANG = b'#!/usr/bin/python3 -I\n'


def baseline_module(source):
    scope = {'__name__': 'restricted_access_baseline'}
    exec(compile(source, '<restricted_deploy_access>', 'exec'), scope)
    return SimpleNamespace(**scope)


def validate_dispatcher(source, baseline):
    if not isinstance(source, bytes) or len(source) > 60_000 or not source.startswith(EXPECTED_SHEBANG):
        raise baseline.AccessError('The new dispatcher source has unexpected format.')
    compile(source, '<restricted_release_dispatcher>', 'exec')
    return source


def inode(info):
    return info.st_dev, info.st_ino


def protected_directory(path, baseline):
    baseline.verify_directory(path)


def account_pairs(baseline):
    accounts = {}
    for name, role in baseline.ROLES.items():
        if not baseline.account_exists(name) or not baseline.group_exists(name):
            raise baseline.AccessError('The already-installed deployment account is missing.')
        baseline.verify_account(name)
        account = pwd.getpwnam(name)
        if account.pw_uid == 0 or account.pw_gid == 0:
            raise baseline.AccessError('A deployment identity has a privileged UID or group.')
        accounts[role] = (account.pw_uid, account.pw_gid)
    if len({uid for uid, _ in accounts.values()}) != len(accounts) or len({gid for _, gid in accounts.values()}) != len(accounts):
        raise baseline.AccessError('The deployment identities must retain distinct UIDs and groups.')
    return accounts


def verify_existing_installation(baseline, keys, connection, dispatcher):
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise baseline.AccessError('Run through the existing owner administrator with sudo.')
    contexts = baseline.connection_contexts(connection)
    baseline.command(['/usr/sbin/sshd', '-t'], 'The existing SSH policy did not validate.')
    baseline.command(['systemctl', 'is-active', '--quiet', 'ssh.service'], 'The existing SSH service is not active.')
    baseline.command(['visudo', '-c'], 'The existing sudo policy did not validate.')
    policies = {(name, context): baseline.effective_policy(name, context)
                for name in (*baseline.EXISTING_ACCOUNTS, *baseline.ROLES)
                if baseline.account_exists(name) for context in contexts}
    owner = policies.get(('leaseadmin', contexts[0]))
    if not owner or baseline.fingerprint(baseline.public_host_entry(owner)) != HOST_FINGERPRINT:
        raise baseline.AccessError('The existing owner or pinned SSH host identity could not be verified.')
    for path in (baseline.HOMES, baseline.KEY_DIR, *(baseline.home_for(name) for name in baseline.ROLES)):
        protected_directory(path, baseline)
    for name in baseline.ROLES:
        if any(baseline.home_for(name).iterdir()):
            raise baseline.AccessError('A protected deployment identity home is unexpectedly nonempty.')
    if set(baseline.KEY_DIR.iterdir()) != {baseline.KEY_DIR / name for name in baseline.ROLES}:
        raise baseline.AccessError('Unexpected deployment public-key files were preserved.')
    baseline.verified_file(baseline.POLICY, baseline.ssh_policy(), 0o644)
    for name, key in keys.items():
        baseline.verified_file(baseline.KEY_DIR / name, baseline.authorized_key(key), 0o644)
    accounts = account_pairs(baseline)
    for name in baseline.ROLES:
        for context in contexts:
            baseline.verify_effective_policy(policies[(name, context)], name)
    previous_info, previous = baseline.read_root_file(baseline.DISPATCHER, maximum=max(4096, len(dispatcher)))
    if (previous_info.st_gid != 0 or stat.S_IMODE(previous_info.st_mode) != 0o755
            or previous not in (baseline.status_dispatcher(), dispatcher)):
        raise baseline.AccessError('The installed dispatcher differs from the verified status or intake source.')
    return accounts, policies, previous_info, previous


class NewInbox:
    """Track exact paths created by this attempt; never recursively remove."""

    def __init__(self, baseline):
        self.baseline = baseline
        self.created = []
        self.committed = False

    def remember(self, path, directory):
        self.created.append((path, directory, inode(path.lstat())))

    def create(self, accounts):
        self.baseline.secure_parent(INBOX.parent)
        INBOX.mkdir(mode=0o700)
        self.remember(INBOX, True)
        os.chown(INBOX, 0, 0, follow_symlinks=False)
        for role, (uid, gid) in accounts.items():
            path = INBOX / role
            path.mkdir(mode=0o700)
            self.remember(path, True)
            # The parent and role directories are exclusively root-owned at
            # this point. Only hand the role directory to its UID after the
            # fixed root-owned lock is present.
            lock = path / LOCK_NAME
            fd = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400)
            try:
                self.remember(lock, False)
                os.fchmod(fd, 0o444)
                os.fchown(fd, 0, 0)
            finally:
                os.close(fd)
            os.chown(path, uid, gid, follow_symlinks=False)
        INBOX.chmod(0o755)

    def rollback(self):
        ok = True
        for path, directory, identity in reversed(self.created):
            try:
                if not self.baseline.exists(path):
                    continue
                if inode(path.lstat()) != identity:
                    ok = False
                    continue
                if directory:
                    path.rmdir()
                else:
                    path.unlink()
            except OSError:
                ok = False
        return ok


def hold_and_verify_inbox(accounts, baseline, stack, *, allow_candidate):
    # Only inspect metadata in deployment-identity-owned directories. Never
    # follow their pathnames, parse their receipts or inspect candidate bytes
    # from this root installer.
    protected_directory(INBOX, baseline)
    if {path.name for path in INBOX.iterdir()} != set(accounts):
        raise baseline.AccessError('Unexpected release inbox paths were preserved.')
    for role, (uid, gid) in accounts.items():
        path = INBOX / role
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        if ((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (uid, gid, 0o700)
                or inode(path.lstat()) != inode(info)):
            raise baseline.AccessError('A release inbox directory has unexpected ownership or mode.')
        lock = os.open(LOCK_NAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        stack.callback(os.close, lock)
        lock_info = os.fstat(lock)
        if (not stat.S_ISREG(lock_info.st_mode) or lock_info.st_nlink != 1
                or (lock_info.st_uid, lock_info.st_gid, stat.S_IMODE(lock_info.st_mode), lock_info.st_size) != (0, 0, 0o444, 0)):
            raise baseline.AccessError('A release inbox lock has unexpected metadata.')
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise baseline.AccessError('A release intake is active. Retry after it finishes.') from None
        if inode(os.stat(LOCK_NAME, dir_fd=fd, follow_symlinks=False)) != inode(lock_info):
            raise baseline.AccessError('A release inbox lock was replaced.')
        entries = set(os.listdir(fd))
        if entries == {LOCK_NAME}:
            continue
        if allow_candidate and entries == {LOCK_NAME, 'candidate'}:
            candidate = os.stat('candidate', dir_fd=fd, follow_symlinks=False)
            if (stat.S_ISDIR(candidate.st_mode)
                    and (candidate.st_uid, candidate.st_gid, stat.S_IMODE(candidate.st_mode)) == (uid, gid, 0o700)):
                continue
        raise baseline.AccessError('Unexpected inbox paths or an interrupted intake were preserved. Owner review is required.')


def replace_dispatcher(baseline, previous_info, previous, new, transaction):
    # Prepare the complete file within the protected dispatcher directory.
    # The final rename is atomic and only allowed from the exact known source.
    baseline.secure_parent(baseline.DISPATCHER.parent)
    fd, tmp = tempfile.mkstemp(prefix='.codex-intake-', dir=baseline.DISPATCHER.parent)
    try:
        with os.fdopen(fd, 'wb') as output:
            os.fchmod(output.fileno(), 0o755)
            os.fchown(output.fileno(), 0, 0)
            output.write(new)
            output.flush()
            os.fsync(output.fileno())
        current_info, current = baseline.read_root_file(baseline.DISPATCHER, maximum=max(len(new), 4096))
        if (inode(current_info) != inode(previous_info) or current != previous
                or current_info.st_gid != 0 or stat.S_IMODE(current_info.st_mode) != 0o755):
            raise baseline.AccessError('The existing forced dispatcher changed during installation.')
        signals = {signal.SIGTERM, signal.SIGINT, signal.SIGHUP}
        old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, signals)
        try:
            os.replace(tmp, baseline.DISPATCHER)
            transaction.committed = True
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
    finally:
        if baseline.exists(tmp):
            os.unlink(tmp)


def install(baseline, keys, connection, new_dispatcher):
    keys = baseline.validate_keys(keys)
    new_dispatcher = validate_dispatcher(new_dispatcher, baseline)
    accounts, policies, previous_info, previous = verify_existing_installation(baseline, keys, connection, new_dispatcher)
    upgraded = previous == new_dispatcher
    if upgraded != baseline.exists(INBOX):
        raise baseline.AccessError('The dispatcher and inbox do not match one complete installation; all paths were preserved.')
    transaction = NewInbox(baseline)
    try:
        if not upgraded:
            transaction.create(accounts)
        with ExitStack() as stack:
            hold_and_verify_inbox(accounts, baseline, stack, allow_candidate=upgraded)
            if any(baseline.effective_policy(name, context) != value
                   for (name, context), value in policies.items()):
                raise baseline.AccessError('An effective SSH policy changed during installation.')
            if not upgraded:
                replace_dispatcher(baseline, previous_info, previous, new_dispatcher, transaction)
    except BaseException:
        if not upgraded and not transaction.committed and not transaction.rollback():
            raise baseline.AccessError('Installation stopped. Automatic cleanup needs owner review.') from None
        raise
    print('RESTRICTED_RELEASE_INTAKE=' + ('already-installed' if upgraded else 'installed'), flush=True)
    print('Artifact intake only. No Docker, sudo, repository, runtime or SSH policy changes were made.', flush=True)


def main():
    # The owner wrapper embeds only local, reviewed installer source and the
    # public halves of the established CI keys in the authenticated request.
    baseline = baseline_module(BASELINE_SOURCE)
    os.umask(0o077)
    try:
        if len(sys.argv) != 3 or sys.platform != 'linux' or os.geteuid() != 0:
            raise baseline.AccessError('Invalid owner installation request.')
        keys = json.loads(base64.b64decode(sys.argv[1], validate=True))
        baseline.secure_parent(baseline.LOCK.parent)
        fd = os.open(baseline.LOCK, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        with os.fdopen(fd, 'wb') as lock:
            info = os.fstat(lock.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
                    or stat.S_IMODE(info.st_mode) != 0o600):
                raise baseline.AccessError('The deployment access installer lock has unexpected metadata.')
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            def stop(signum, frame):
                raise baseline.AccessError('The owner stopped the installation.')
            for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
                signal.signal(number, stop)
            install(baseline, keys, sys.argv[2], DISPATCHER_SOURCE)
    except (baseline.AccessError, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print('Restricted release intake stopped: ' + (str(error) if isinstance(error, baseline.AccessError)
              else type(error).__name__), file=sys.stderr, flush=True)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
