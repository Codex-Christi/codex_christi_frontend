"""Owner-invoked installation of status-only CI SSH identities.

The VPS installer receives public keys only. It creates no sudo rules, Docker
access, deployment commands or changes to existing account policy.
"""

import base64
import fcntl
import grp
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import signal
import stat
import subprocess
import sys
import tempfile


ROLES = {'codex-christi-frontend-deploy': 'frontend',
         'codex-christi-nginx-deploy': 'nginx'}
HOST = '216.22.53.127'
HOMES = Path('/var/lib/codex-christi-deploy')
KEY_DIR = Path('/etc/ssh/codex-christi-deploy')
DISPATCHER = Path('/usr/local/sbin/codex-christi-deploy')
POLICY = Path('/etc/ssh/sshd_config.d/01-codex-christi-deploy.conf')
OWNER_KEY = 'leaseweb_vps_ed25519'
KEY_PREFIX = 'codex-christi-'
LOCK = Path('/run/codex-christi-deploy-access.lock')
EXISTING_ACCOUNTS = ('root', 'leaseadmin', 'codex-christi', 'jambo-finance')
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C', 'LC_ALL': 'C'}


class AccessError(RuntimeError):
    pass


def home_for(account):
    return HOMES / ROLES[account]


def local_key_name(account):
    return KEY_PREFIX + ROLES[account] + '-deploy-ed25519'


def public_key(value):
    """Accept exactly one ordinary Ed25519 public key, removing its comment."""
    if not isinstance(value, str) or not 1 <= len(value) <= 2048:
        raise AccessError('Invalid public-key input.')
    value = value.removesuffix('\n')
    if not value or any(ord(c) < 32 or ord(c) > 126 for c in value):
        raise AccessError('Public keys must be a single printable line.')
    fields = value.split()
    if len(fields) < 2 or fields[0] != 'ssh-ed25519':
        raise AccessError('Only ordinary Ed25519 public keys are accepted.')
    try:
        blob = base64.b64decode(fields[1], validate=True)
    except ValueError:
        raise AccessError('Invalid Ed25519 public-key encoding.') from None
    prefix = b'\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20'
    if len(blob) != len(prefix) + 32 or not blob.startswith(prefix):
        raise AccessError('Invalid Ed25519 public-key structure.')
    return 'ssh-ed25519 ' + base64.b64encode(blob).decode('ascii')


def fingerprint(value):
    blob = base64.b64decode(public_key(value).split()[1])
    return 'SHA256:' + base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip('=')


def validate_keys(keys):
    if not isinstance(keys, dict) or set(keys) != set(ROLES):
        raise AccessError('Both deployment public keys are required.')
    normalized = {account: public_key(value) for account, value in keys.items()}
    if len(set(normalized.values())) != len(ROLES):
        raise AccessError('The two deployment accounts need different keys.')
    return normalized


def status_dispatcher():
    return ('#!/usr/bin/python3 -I\n'
            '# Root-owned; no deployment authority is enabled.\n'
            'import os, pwd, sys\n'
            f'roles = {ROLES!r}\n'
            'role = roles.get(pwd.getpwuid(os.getuid()).pw_name)\n'
            'if role and os.environ.get("SSH_ORIGINAL_COMMAND") == "status":\n'
            '    print("CODEX_DEPLOY_ACCESS=" + role + ":status-only")\n'
            '    sys.exit(0)\n'
            'print("CODEX_DEPLOY_ACCESS=denied")\n'
            'sys.exit(126)\n').encode()


def ssh_policy_settings():
    # ForceCommand does not itself disable port or agent forwarding. The key
    # options below provide a second restriction independently of this block.
    return {'AuthenticationMethods': 'publickey',
            'PubkeyAuthentication': 'yes',
            'PubkeyAcceptedAlgorithms': 'ssh-ed25519',
            'PasswordAuthentication': 'no',
            'KbdInteractiveAuthentication': 'no',
            'PermitEmptyPasswords': 'no',
            'AuthorizedKeysFile': str(KEY_DIR / '%u'),
            'AuthorizedKeysCommand': 'none',
            'TrustedUserCAKeys': 'none',
            'ForceCommand': str(DISPATCHER),
            'DisableForwarding': 'yes',
            'AllowTcpForwarding': 'no',
            'AllowStreamLocalForwarding': 'no',
            'AllowAgentForwarding': 'no',
            'X11Forwarding': 'no',
            'PermitTTY': 'no',
            'PermitTunnel': 'no',
            'PermitUserRC': 'no',
            # Replace the inherited client environment allowlist for these
            # two accounts only. No terminal/color or arbitrary variables.
            'AcceptEnv': 'LANG',
            'MaxSessions': '1'}


def ssh_policy():
    return ('# Codex Christi CI access: status only; no privileged access.\n'
            'Match User ' + ','.join(ROLES) + '\n' +
            ''.join('    ' + key + ' ' + value + '\n' for key, value in ssh_policy_settings().items()) +
            'Match all\n').encode()


def authorized_key(value):
    return ('restrict,command="' + str(DISPATCHER) + '" ' + public_key(value) + '\n').encode()


def exists(path):
    return os.path.lexists(path)


def secure_parent(path):
    for entry in (path, *path.parents):
        info = entry.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise AccessError('An installation parent is not a protected root-owned directory.')


def verify_directory(path):
    secure_parent(path)
    info = path.lstat()
    if info.st_gid != 0 or stat.S_IMODE(info.st_mode) != 0o755:
        raise AccessError('An existing deployment directory has unexpected permissions.')


def read_root_file(path, maximum=4096):
    secure_parent(path.parent)
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as source:
        info = os.fstat(source.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != 0
                or info.st_mode & 0o022 or info.st_size > maximum):
            raise AccessError('An existing public or configuration file is not protected.')
        data = source.read(maximum + 1)
        if len(data) > maximum:
            raise AccessError('A public or configuration file exceeds its size limit.')
    return info, data


def verified_file(path, expected, mode):
    info, data = read_root_file(path, maximum=max(len(expected), 4096))
    if info.st_gid != 0 or stat.S_IMODE(info.st_mode) != mode or data != expected:
        raise AccessError('An existing deployment access file differs from this installer.')


def command(arguments, stage, *, required=True, timeout=20):
    result = subprocess.run(arguments, env=ENV, stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=timeout)
    if required and result.returncode:
        raise AccessError(stage)
    return result


def account_exists(name):
    try:
        pwd.getpwnam(name)
        return True
    except KeyError:
        return False


def group_exists(name):
    try:
        grp.getgrnam(name)
        return True
    except KeyError:
        return False


def account_matches(name):
    account = pwd.getpwnam(name)
    group = grp.getgrnam(name)
    return (account.pw_uid != 0 and account.pw_dir == str(home_for(name))
            and account.pw_shell == '/bin/sh' and account.pw_gid == group.gr_gid
            and set(os.getgrouplist(name, account.pw_gid)) == {account.pw_gid}
            and not group.gr_mem)


def sudo_provider(result):
    """Identify the policy reader by its own version banner, not its path."""
    if result.returncode != 0 or result.stderr.strip():
        return None
    version = rb'[0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9.+~_-]*'
    lines = result.stdout.strip().splitlines()
    if len(lines) == 1 and re.fullmatch(rb'sudo-rs ' + version, lines[0]):
        return 'sudo-rs'
    if (lines and re.fullmatch(rb'Sudo version ' + version, lines[0])
            and any(re.fullmatch(rb'Sudoers policy plugin version ' + version, line)
                    for line in lines[1:])):
        return 'sudo.ws'
    return None


def sudo_denial(name, result, *, provider=None):
    """Recognize an explicit account-wide denial, not a failed list request."""
    account = re.escape(name.encode('ascii'))
    host = rb'[A-Za-z0-9_.:-]+'
    # Both sudo-rs and the original sudoers policy plugin can report a
    # successful other-user list with no matching privileges. Require the
    # complete, account-specific denial, not merely a successful query.
    if result.returncode == 0:
        return (provider in {'sudo-rs', 'sudo.ws'} and not result.stderr.strip()
                and re.fullmatch(rb'User ' + account + rb' is not allowed to run sudo on '
                                 + host + rb'\.', result.stdout.strip()) is not None)
    if result.returncode != 1:
        return False
    output = b'\n'.join(part.strip() for part in (result.stdout, result.stderr) if part.strip())
    # Accept the original sudo listing wording and the explicit sudo-rs
    # no-permission wording. Never accept a password, PAM or 'list' error.
    prefix = rb'(?:sudo(?:-rs|\.ws)?: )?'
    patterns = (
        rb'(?:User )?' + account + rb' is not allowed to run sudo on ' + host + rb'\.',
        rb'Sorry, user ' + account + rb' may not run sudo on ' + host + rb'\.',
        account + rb' is not in the sudoers file\.',
    )
    return any(re.fullmatch(prefix + pattern, output) for pattern in patterns)


def sudo_query_category(name, result, *, provider=None):
    """Report bounded diagnostics without printing sudoers rules or arguments."""
    if sudo_denial(name, result, provider=provider):
        return 'explicit account denial'
    output = (result.stdout + b'\n' + result.stderr).lower()
    if b'may run the following commands' in output:
        return 'permissions listed'
    if result.returncode == 0:
        return ('successful list without verified denial '
                f'(stdout lines={len(result.stdout.strip().splitlines())}, '
                f'stderr lines={len(result.stderr.strip().splitlines())})')
    if b'not allowed to execute' in output and b"'list'" in output:
        return 'list authorization denied'
    if b"i'm afraid i can't do that" in output:
        return 'generic sudo-rs denial'
    if b'password' in output or b'authentication' in output or b'pam' in output:
        return 'authentication or PAM error'
    return 'unrecognized response'


def verify_sudo_listing(name, executable, *, cross_check=False):
    # A filename is not evidence of which sudo implementation is running.
    # Independently identify both readers before interpreting exit status.
    label = 'cross-check' if cross_check else 'confirm'
    perms = command([executable, '-n', '-l', '-U', name], 'Could not verify sudo restrictions.', required=False)
    version = command([executable, '--version'], 'Could not identify the installed sudo provider.', required=False)
    provider = sudo_provider(version)
    if provider is None or not sudo_denial(name, perms, provider=provider):
        raise AccessError(f'Could not {label} sudo denial for {name}: '
                          f'{sudo_query_category(name, perms, provider=provider)} '
                          f'(provider={provider or "unrecognized"}, exit={perms.returncode}). '
                          'No deployment permissions were enabled.')
    print(f'{name}: {executable} ({provider or "unrecognized"}) explicitly denies sudo permissions.', flush=True)


def verify_account(name):
    if not account_matches(name):
        raise AccessError('A deployment identity has unexpected account or group settings.')
    password = command(['passwd', '-S', name], 'Could not verify the locked account password.').stdout.split()
    if len(password) < 2 or password[0].decode() != name or password[1] not in {b'L', b'LK'}:
        raise AccessError('A deployment account password is not locked.')
    verify_sudo_listing(name, '/usr/bin/sudo')
    # Ubuntu can ship the original sudo alongside sudo-rs. Where present,
    # check the same account using that installed policy reader as well.
    # Neither query executes a privileged command as the deployment user.
    if Path('/usr/bin/sudo.ws').is_file():
        verify_sudo_listing(name, '/usr/bin/sudo.ws', cross_check=True)
    print(name + ': locked password, isolated group, no listed sudo permissions.', flush=True)


def connection_contexts(connection):
    try:
        client, client_port, server, server_port = connection.split()
        ipaddress.ip_address(client)
        ipaddress.ip_address(server)
        if not all(value.isdecimal() and 1 <= int(value) <= 65535 for value in (client_port, server_port)):
            raise ValueError
    except ValueError:
        raise AccessError('The initiating SSH connection context is invalid.') from None
    return [f'addr={address},host={address},laddr={server},lport={server_port}'
            for address in dict.fromkeys((client, '192.0.2.1', '2001:db8::1'))]


def effective_policy(account, context):
    data = command(['/usr/sbin/sshd', '-T', '-C', 'user=' + account + ',' + context],
                   'Could not resolve the effective SSH policy.').stdout.decode()
    return data


def verify_effective_policy(data, account):
    entries = [(key.lower(), value) for line in data.splitlines() if ' ' in line
               for key, value in [line.split(' ', 1)]]
    mapping = dict(entries)
    expected = {key.lower(): value for key, value in ssh_policy_settings().items()}
    # sshd -T emits one AcceptEnv line for each pattern. Validate the whole
    # list rather than only the final occurrence stored in the dictionary.
    allowed_environment = expected.pop('acceptenv')
    # Some OpenSSH releases preserve the %u placeholder; others may expand it.
    path = mapping.get('authorizedkeysfile')
    if path == str(KEY_DIR / account):
        mapping['authorizedkeysfile'] = expected['authorizedkeysfile']
    if any(mapping.get(key) != value for key, value in expected.items()):
        raise AccessError('The effective deployment SSH policy differs; existing rules were preserved.')
    if mapping.get('usepam') != 'yes' or mapping.get('permituserenvironment') != 'no':
        raise AccessError('The existing PAM/environment policy is incompatible with locked key-only accounts.')
    accepted = [word for key, value in entries if key == 'acceptenv' for word in value.split()]
    if accepted != [allowed_environment]:
        raise AccessError(f'Effective SSH environment forwarding for {account} '
                          f'does not match the restricted LANG-only policy ({len(accepted)} patterns). '
                          'Existing SSH settings were preserved.')


def public_host_entry(owner_policy):
    private_path = '/etc/ssh/ssh_host_ed25519_key'
    if 'hostkey ' + private_path not in owner_policy.splitlines():
        raise AccessError('The existing SSH server does not list the expected Ed25519 host key.')
    _, data = read_root_file(Path(private_path + '.pub'), 2048)
    return public_key(data.decode())


class Installation:
    """Track only paths and accounts created by this attempt for rollback."""
    def __init__(self):
        self.paths = []
        self.accounts = []
        self.reloaded = False

    def remember(self, path, directory=False):
        info = path.lstat()
        self.paths.append((path, directory, info.st_dev, info.st_ino))

    def directory(self, path):
        secure_parent(path.parent)
        path.mkdir(mode=0o755)
        path.chmod(0o755)  # corrected for the privileged process umask
        self.remember(path, True)

    def file(self, path, content, mode):
        secure_parent(path.parent)
        # Publish atomically and refuse replacement of any existing file.
        fd, temp = tempfile.mkstemp(prefix='.codex-access-', dir=path.parent)
        try:
            with os.fdopen(fd, 'wb') as output:
                os.fchmod(output.fileno(), mode)
                output.write(content)
                output.flush()
                os.fsync(output.fileno())
            os.link(temp, path, follow_symlinks=False)
            self.remember(path)
        finally:
            os.unlink(temp)

    def account(self, name):
        self.accounts.append(name)
        command(['useradd', '--system', '--user-group', '--no-create-home',
                 '--home-dir', str(home_for(name)), '--shell', '/bin/sh', name],
                'Could not create a dedicated locked deployment account.')

    def rollback(self):
        errors = []
        # Remove SSH access before removing the accounts; reload the original
        # validated config if the changed config was actually reloaded.
        for path, directory, device, inode in reversed(self.paths):
            if directory or not exists(path):
                continue
            try:
                info = path.lstat()
                if (info.st_dev, info.st_ino) != (device, inode):
                    raise AccessError('A created file was replaced externally.')
                path.unlink()
            except (OSError, AccessError):
                errors.append('file')
        if self.reloaded:
            try:
                command(['/usr/sbin/sshd', '-t'], 'Original SSH configuration validation failed.')
                command(['systemctl', 'reload', 'ssh.service'], 'Original SSH reload failed.')
            except (AccessError, OSError, subprocess.SubprocessError):
                errors.append('ssh reload')
        for name in reversed(self.accounts):
            try:
                if account_exists(name):
                    if not account_matches(name):
                        raise AccessError('A new account has been changed externally.')
                    command(['userdel', name], 'Could not remove the newly created account.')
                if group_exists(name):
                    if grp.getgrnam(name).gr_mem:
                        raise AccessError('A new group has been changed externally.')
                    command(['groupdel', name], 'Could not remove the newly created group.')
            except (AccessError, OSError, subprocess.SubprocessError, KeyError):
                errors.append('account')
        for path, directory, device, inode in reversed(self.paths):
            if not directory or not exists(path):
                continue
            try:
                info = path.lstat()
                if (info.st_dev, info.st_ino) != (device, inode):
                    raise AccessError('A created directory was replaced externally.')
                path.rmdir()
            except (OSError, AccessError):
                errors.append('directory')
        return not errors


def install(keys, connection):
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise AccessError('Run the remote installer through the owner administrator with sudo.')
    keys = validate_keys(keys)
    contexts = connection_contexts(connection)
    command(['/usr/sbin/sshd', '-t'], 'The existing SSH configuration did not validate.')
    command(['systemctl', 'is-active', '--quiet', 'ssh.service'], 'The existing SSH service is not active.')
    command(['visudo', '-c'], 'The existing sudo policy did not validate.')
    existing = {(name, context): effective_policy(name, context)
                for name in EXISTING_ACCOUNTS if account_exists(name) for context in contexts}
    if ('leaseadmin', contexts[0]) not in existing:
        raise AccessError('The verified owner administrator account is unavailable.')
    host_key = public_host_entry(existing['leaseadmin', contexts[0]])
    directories = [HOMES, *[home_for(name) for name in ROLES], KEY_DIR]
    files = {DISPATCHER: (status_dispatcher(), 0o755), POLICY: (ssh_policy(), 0o644),
             **{KEY_DIR / name: (authorized_key(key), 0o644) for name, key in keys.items()}}
    for path in (HOMES.parent, KEY_DIR.parent, DISPATCHER.parent, POLICY.parent):
        secure_parent(path)
    presence = ([exists(path) for path in [*directories, *files]] +
                [account_exists(name) for name in ROLES] + [group_exists(name) for name in ROLES])
    fresh = not any(presence)
    if not fresh and not all(presence):
        raise AccessError('Deployment account or path collision; no existing files or accounts were changed.')
    transaction = Installation()
    try:
        if fresh:
            for path in directories:
                transaction.directory(path)
            for name in ROLES:
                transaction.account(name)
        for name in ROLES:
            verify_account(name)
        if fresh:
            for path, (data, mode) in files.items():
                transaction.file(path, data, mode)
        for path in directories:
            verify_directory(path)
        for name in ROLES:
            if any(home_for(name).iterdir()):
                raise AccessError('A deployment identity home unexpectedly contains files.')
        if set(KEY_DIR.iterdir()) != {KEY_DIR / name for name in ROLES}:
            raise AccessError('Unexpected deployment key files were preserved.')
        for path, (data, mode) in files.items():
            verified_file(path, data, mode)
        command(['/usr/sbin/sshd', '-t'], 'The proposed SSH policy did not validate.')
        if any(effective_policy(name, context) != data for (name, context), data in existing.items()):
            raise AccessError('The proposed policy would change an existing account; installation stopped.')
        for name in ROLES:
            for context in contexts:
                verify_effective_policy(effective_policy(name, context), name)
        if fresh:
            # Treat even a failed reload as potentially applied so recovery
            # validates and reloads the previous configuration.
            transaction.reloaded = True
            command(['systemctl', 'reload', 'ssh.service'], 'The SSH policy reload did not complete.')
            command(['systemctl', 'is-active', '--quiet', 'ssh.service'], 'The SSH service is not active after reload.')
    except BaseException:
        if fresh and not transaction.rollback():
            raise AccessError('Installation stopped; automatic recovery needs owner review.') from None
        raise
    print('RESTRICTED_DEPLOY_ACCESS=' + ('installed' if fresh else 'already-installed'), flush=True)
    print('VPS_HOST_PUBLIC_KEY=' + HOST + ' ' + host_key, flush=True)
    print('VPS_HOST_KEY_FINGERPRINT=' + fingerprint(host_key), flush=True)
    print('Release authority disabled; Docker, sudo, backend access and expiry unchanged.', flush=True)


def main():
    os.umask(0o077)
    try:
        if len(sys.argv) != 3:
            raise AccessError('Invalid owner installation request.')
        keys = json.loads(base64.b64decode(sys.argv[1], validate=True))
        secure_parent(LOCK.parent)
        fd = os.open(LOCK, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        with os.fdopen(fd, 'wb') as lock:
            info = os.fstat(lock.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
                    or stat.S_IMODE(info.st_mode) != 0o600):
                raise AccessError('The deployment access installer lock has unexpected metadata.')
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            def stop(signum, frame):
                raise AccessError('The owner stopped the installation.')
            for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
                signal.signal(number, stop)
            install(keys, sys.argv[2])
    except (AccessError, OSError, ValueError, subprocess.SubprocessError) as error:
        print('Restricted access installation stopped: ' + (str(error) if isinstance(error, AccessError)
              else type(error).__name__), file=sys.stderr, flush=True)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
