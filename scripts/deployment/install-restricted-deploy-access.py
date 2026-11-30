#!/usr/bin/env python3
"""Owner-run Mac command: install and test two status-only SSH identities.

Only newly generated public keys cross into the VPS installer. Private keys
stay in the owner's ~/.ssh directory. No release, sudo or Docker permissions
are granted and no GitHub settings are changed.
"""

import argparse
import base64
import importlib.util
import json
import os
from pathlib import Path
import shlex
import stat
import subprocess
import sys


DIRECTORY = Path(__file__).resolve().parent
SOURCE = DIRECTORY / 'restricted_deploy_access.py'
sys.dont_write_bytecode = True


def load_remote(source):
    scope = {'__name__': 'restricted_deploy_access_local'}
    exec(compile(source, str(SOURCE), 'exec'), scope)
    return scope


def is_present(path):
    return os.path.lexists(path)


def check_local_file(path, *, private=False):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) & (0o077 if private else 0o022)):
        raise RuntimeError('An SSH key path has unexpected ownership or permissions; it was preserved.')


def public_line(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_size > 2048:
            raise RuntimeError('An SSH public-key file has an unexpected type or size.')
        data = source.read(2049)
    return data.decode('ascii')


def keygen(arguments, *, required=True):
    result = subprocess.run(['/usr/bin/ssh-keygen', *arguments], stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=30)
    if required and result.returncode:
        raise RuntimeError('The dedicated CI key operation did not complete; existing files were preserved.')
    return result


def prepare_keys(folder, remote):
    info = folder.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise RuntimeError('The existing ~/.ssh directory is not protected.')
    paths = {account: folder / remote['local_key_name'](account) for account in remote['ROLES']}
    for path in paths.values():
        public = Path(str(path) + '.pub')
        if is_present(path) != is_present(public):
            raise RuntimeError('An incomplete dedicated key pair already exists; it was preserved.')
        if is_present(path):
            check_local_file(path, private=True)
            check_local_file(public)
    keys = {}
    for account, path in paths.items():
        public = Path(str(path) + '.pub')
        if not is_present(path):
            keygen(['-t', 'ed25519', '-N', '', '-C', account, '-f', str(path)])
        check_local_file(path, private=True)
        check_local_file(public)
        key = remote['public_key'](public_line(public))
        # ssh-keygen verifies the pair locally. Python never reads the private
        # key's contents and only the public half is included in the request.
        derived = keygen(['-y', '-P', '', '-f', str(path)]).stdout.decode('ascii')
        if remote['public_key'](derived) != key:
            raise RuntimeError('A dedicated key pair does not match; its files were preserved.')
        keys[account] = key
        print(account + ' key: ' + str(path), flush=True)
        print('Public fingerprint: ' + remote['fingerprint'](key), flush=True)
    return paths, remote['validate_keys'](keys)


def ssh_base():
    return ['/usr/bin/ssh', '-F', '/dev/null', '-S', 'none',
            '-o', 'ControlMaster=no', '-o', 'ControlPersist=no',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
            '-o', 'IdentitiesOnly=yes', '-o', 'PubkeyAuthentication=yes',
            '-o', 'PreferredAuthentications=publickey', '-o', 'PasswordAuthentication=no',
            '-o', 'KbdInteractiveAuthentication=no', '-o', 'ClearAllForwardings=yes',
            '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3']


def owner_request(source, keys, owner_key, remote):
    encoded = base64.b64encode(json.dumps(keys, separators=(',', ':')).encode()).decode()
    command = "printf '%s\\n' 'Owner SSH connected; authenticating sudo for status-only deployment access.' && sudo -k && "
    command += ('sudo timeout --foreground 150s /usr/bin/python3 -I -u -c ' + shlex.quote(source)
                + ' ' + shlex.quote(encoded) + ' "$SSH_CONNECTION"')
    return [*ssh_base(), '-tt', '-o', 'BatchMode=no', '-i', str(owner_key),
            'leaseadmin@' + remote['HOST'], command]


def check_identity(account, key, remote, environment):
    command = [*ssh_base(), '-T', '-o', 'BatchMode=yes', '-o', 'IdentityAgent=none',
               '-i', str(key), account + '@' + remote['HOST']]
    for request, code, response in (
            ('status', 0, 'CODEX_DEPLOY_ACCESS=' + remote['ROLES'][account] + ':status-only'),
            ('unsupported', 126, 'CODEX_DEPLOY_ACCESS=denied')):
        result = subprocess.run([*command, request], env=environment, stdin=subprocess.DEVNULL,
                                capture_output=True, timeout=45)
        if result.returncode != code or result.stdout.decode(errors='replace').strip() != response:
            raise RuntimeError('The installed account did not pass the expected status/rejection test. '
                               'Deployment authority remains disabled; do not change existing SSH settings.')
    print(account + ': status accepted, unsupported request rejected.', flush=True)


def load_transport():
    spec = importlib.util.spec_from_file_location('restricted_access_transport', DIRECTORY / 'build-private-release.py')
    transport = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(transport)
    return transport


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Validate local script syntax; no key or SSH operations')
    arguments = parser.parse_args()
    source = SOURCE.read_text()
    remote = load_remote(source)
    compile(remote['status_dispatcher'](), '<restricted_status_dispatcher>', 'exec')
    if arguments.check:
        print('Restricted access installer syntax=OK; no key or SSH operations.')
        return
    if sys.platform != 'darwin' or os.geteuid() == 0:
        raise SystemExit('Run on your Mac as your normal user.')
    try:
        folder = Path.home() / '.ssh'
        owner_key = folder / remote['OWNER_KEY']
        check_local_file(owner_key, private=True)
        paths, keys = prepare_keys(folder, remote)
        transport = load_transport()
        environment = dict(transport.qa.clean_environment())
        for name in ('SSH_AUTH_SOCK', 'SSH_ASKPASS_REQUIRE'):
            if name in os.environ:
                environment[name] = os.environ[name]
        print('Connecting with your existing administrator key. Enter its passphrase and administrator sudo password if asked.', flush=True)
        with open('/dev/tty', 'rb', buffering=0) as terminal:
            result = transport.run_interactive_ssh(owner_request(source, keys, owner_key, remote), terminal,
                        environment, 'Restricted deployment access installation', timeout=360)
        if result.returncode:
            raise RuntimeError('The owner installation did not complete. Local CI key pairs were retained for safe retry.')
        print('Checking both new SSH identities; no password or sudo required.', flush=True)
        for account, path in paths.items():
            check_identity(account, path, remote, environment)
        print('CODEX_DEPLOY_ACCESS_TESTS=passed', flush=True)
        print('Release authority disabled. Keep the private keys on your Mac until adding them to their respective GitHub repositories.', flush=True)
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        raise SystemExit('Restricted deployment access stopped: ' + (str(error) if type(error) is RuntimeError
                           else type(error).__name__)) from None


if __name__ == '__main__':
    main()
