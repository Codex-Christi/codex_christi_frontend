#!/usr/bin/env python3
"""Run on the Mac to inspect project login restrictions through the owner key.

No password reset, account unlock, SSH reload, Docker operation or deployment.
The owner enters their local key passphrase and leaseadmin sudo password only.
"""

import argparse
import importlib.util
import os
from pathlib import Path
import shlex
import sys


DIRECTORY = Path(__file__).resolve().parent


def owner_ssh_environment(transport):
    """Keep the existing local agent available only to the SSH child."""
    environment = dict(transport.qa.clean_environment())
    agent = os.environ.get('SSH_AUTH_SOCK')
    if agent:
        environment['SSH_AUTH_SOCK'] = agent
    return environment


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Validate the diagnostic locally; no SSH')
    arguments = parser.parse_args()
    source = (DIRECTORY / 'project_login_diagnostic.py').read_text()
    compile(source, 'project_login_diagnostic.py', 'exec')
    if arguments.check:
        print('Read-only login diagnostic syntax=OK; no SSH or server operations were run.')
        return
    if sys.platform != 'darwin' or os.geteuid() == 0:
        raise SystemExit('Run this helper on your Mac as your normal user.')
    key = Path.home() / '.ssh/leaseweb_vps_ed25519'
    if not key.is_file():
        raise SystemExit('The existing owner SSH key was not found.')
    spec = importlib.util.spec_from_file_location('login_diagnostic_transport', DIRECTORY / 'build-private-release.py')
    transport = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(transport)
    command = "printf '%s\\n' 'Owner SSH connected; requesting sudo for read-only login checks.' && sudo -k && "
    command += 'sudo timeout --foreground 45s python3 -u -c ' + shlex.quote(source) + ' "$SSH_CONNECTION"'
    ssh = ['ssh', '-tt', '-S', 'none', '-o', 'ControlMaster=no', '-o', 'ControlPersist=no',
           '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=no', '-o', 'IdentitiesOnly=yes',
           '-o', 'PubkeyAuthentication=yes',
           '-o', 'PreferredAuthentications=publickey', '-o', 'PasswordAuthentication=no',
           '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
           '-i', str(key), 'leaseadmin@216.22.53.127', command]
    print('Checking project login through your owner key; an existing unlocked agent key can be used.', flush=True)
    print('If asked for the key passphrase, use the one chosen when this key was created, not a VPS account password.', flush=True)
    try:
        with open('/dev/tty', 'rb', buffering=0) as terminal:
            result = transport.run_interactive_ssh(
                ssh, terminal, owner_ssh_environment(transport), 'Owner login diagnostic')
        if result.returncode:
            raise SystemExit('Owner SSH did not complete. Repeated key-passphrase prompts may mean the key was not unlocked; '
                             'this output alone cannot rule out server rejection. No access rules were changed.')
    except (OSError, transport.BuildError) as error:
        raise SystemExit('The owner login diagnostic stopped: ' + type(error).__name__) from None


if __name__ == '__main__':
    main()
