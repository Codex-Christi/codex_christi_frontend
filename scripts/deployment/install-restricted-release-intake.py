#!/usr/bin/env python3
"""Owner-run Mac command: enable artifact intake for the existing CI identities.

Reuses the established keys and pinned owner host. No key creation, repository
changes, service changes or automated release permissions are part of this step.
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
BASELINE = DIRECTORY / 'restricted_deploy_access.py'
DISPATCHER = DIRECTORY / 'restricted_release_dispatcher.py'
INSTALLER = DIRECTORY / 'restricted_release_intake_install.py'
sys.dont_write_bytecode = True


def access_wrapper():
    spec = importlib.util.spec_from_file_location('release_intake_access', DIRECTORY / 'install-restricted-deploy-access.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def build_remote_source(baseline, dispatcher, installer):
    if not dispatcher.startswith(b'#!/usr/bin/python3 -I\n') or len(dispatcher) > 60_000:
        raise RuntimeError('The local release dispatcher has unexpected format.')
    compile(dispatcher, str(DISPATCHER), 'exec')
    compile(baseline, str(BASELINE), 'exec')
    compile(installer, str(INSTALLER), 'exec')
    source = ('BASELINE_SOURCE = ' + repr(baseline) + '\nDISPATCHER_SOURCE = ' + repr(dispatcher)
              + '\n' + installer)
    compile(source, '<release_intake_owner_request>', 'exec')
    return source


def existing_keys(folder, remote, access):
    info = folder.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise RuntimeError('The existing ~/.ssh directory is not protected.')
    paths = {name: folder / remote['local_key_name'](name) for name in remote['ROLES']}
    keys = {}
    for name, path in paths.items():
        public = Path(str(path) + '.pub')
        if not access.is_present(path) or not access.is_present(public):
            raise RuntimeError('An established deployment key pair is missing; no keys were created or replaced.')
        access.check_local_file(path, private=True)
        access.check_local_file(public)
        key = remote['public_key'](access.public_line(public))
        derived = access.keygen(['-y', '-P', '', '-f', str(path)]).stdout.decode('ascii')
        if remote['public_key'](derived) != key:
            raise RuntimeError('An established deployment key pair does not match; its files were preserved.')
        keys[name] = key
    return paths, remote['validate_keys'](keys)


def owner_request(source, keys, owner_key, remote, access):
    encoded = base64.b64encode(json.dumps(keys, separators=(',', ':')).encode()).decode()
    command = "printf '%s\\n' 'Owner SSH connected; authenticating sudo to install bounded release intake.' && sudo -k && "
    command += ('sudo timeout --foreground 150s /usr/bin/python3 -I -u -c ' + shlex.quote(source)
                + ' ' + shlex.quote(encoded) + ' "$SSH_CONNECTION"')
    # Linux has a per-argument length limit. Keep the reviewed source transport
    # bounded and stop without making any network request if it grows too large.
    if len(command.encode()) > 100_000:
        raise RuntimeError('The owner installation request exceeds its safe command size.')
    return [*access.ssh_base(), '-tt', '-o', 'BatchMode=no', '-i', str(owner_key),
            'leaseadmin@' + remote['HOST'], command]


def check_malformed(account, key, remote, environment, access):
    command = [*access.ssh_base(), '-T', '-o', 'BatchMode=yes', '-o', 'IdentityAgent=none',
               '-i', str(key), account + '@' + remote['HOST'], 'stage']
    result = subprocess.run(command, env=environment, stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=45)
    if result.returncode != 126 or result.stdout.decode(errors='replace').strip() != 'CODEX_DEPLOY_ACCESS=denied':
        raise RuntimeError('A malformed intake request did not return the expected denial.')
    print(account + ': malformed intake rejected; no payload submitted.', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Validate the local source; no key or SSH operations')
    arguments = parser.parse_args()
    try:
        baseline = BASELINE.read_text()
        source = build_remote_source(baseline, DISPATCHER.read_bytes(), INSTALLER.read_text())
        if arguments.check:
            print('Restricted intake installer and dispatcher syntax=OK; no key or SSH operations.')
            return
        if sys.platform != 'darwin' or os.geteuid() == 0:
            raise RuntimeError('Run on your Mac as your normal user.')
        access = access_wrapper()
        remote = access.load_remote(baseline)
        folder = Path.home() / '.ssh'
        owner_key = folder / remote['OWNER_KEY']
        access.check_local_file(owner_key, private=True)
        paths, keys = existing_keys(folder, remote, access)
        request = owner_request(source, keys, owner_key, remote, access)
        transport = access.load_transport()
        environment = dict(transport.qa.clean_environment())
        for name in ('SSH_AUTH_SOCK', 'SSH_ASKPASS_REQUIRE'):
            if name in os.environ:
                environment[name] = os.environ[name]
        print('Connecting with your existing administrator key. Enter its passphrase and administrator sudo password if asked.', flush=True)
        with open('/dev/tty', 'rb', buffering=0) as terminal:
            result = transport.run_interactive_ssh(request, terminal, environment,
                                                   'Restricted release intake installation', timeout=360)
        if result.returncode:
            raise RuntimeError('The owner installation did not complete. Existing key pairs were retained.')
        print('Checking both restricted identities. No payload will be submitted.', flush=True)
        for account, path in paths.items():
            access.check_identity(account, path, remote, environment)
            check_malformed(account, path, remote, environment, access)
        print('CODEX_RELEASE_INTAKE_TESTS=passed', flush=True)
        print('Release authority remains disabled. Intake is not a production deployment.', flush=True)
    except (RuntimeError, OSError, ValueError, SyntaxError, subprocess.SubprocessError) as error:
        raise SystemExit('Restricted release intake stopped: ' + (str(error) if type(error) is RuntimeError
                         else type(error).__name__)) from None


if __name__ == '__main__':
    main()
