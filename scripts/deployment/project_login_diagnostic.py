"""Read login metadata for codex-christi; never change account or SSH settings."""

from datetime import datetime, timezone
import ipaddress
import json
import os
import pwd
import re
import subprocess


ACCOUNT = 'codex-christi'
SSH_KEYS = frozenset({
    'passwordauthentication', 'kbdinteractiveauthentication',
    'pubkeyauthentication', 'authenticationmethods', 'usepam',
    'allowusers', 'denyusers', 'allowgroups', 'denygroups',
})
AGE_KEYS = frozenset({
    'Last password change', 'Password expires', 'Password inactive',
    'Account expires', 'Minimum number of days between password change',
    'Maximum number of days between password change',
    'Number of days of warning before password expires',
})


def read_command(arguments):
    try:
        result = subprocess.run(
            arguments, capture_output=True, text=True, timeout=5,
            env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C', 'LANG': 'C'})
        if result.returncode or len(result.stdout.encode()) > 1000000:
            return None
        return result.stdout
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return None


def password_status(output):
    if output is None:
        return 'unavailable'
    fields = output.split()
    if len(fields) < 2 or fields[0] != ACCOUNT:
        return 'unavailable'
    return {'P': 'password-set', 'L': 'locked', 'NP': 'no-password'}.get(fields[1], 'unavailable')


def password_dates(output):
    result = {}
    for line in (output or '').splitlines():
        key, separator, value = line.partition(':')
        key, value = key.strip(), value.strip()
        if separator and key in AGE_KEYS and re.fullmatch(r'[A-Za-z0-9 /,+.-]{1,100}', value):
            result[key] = value
    return result


def ssh_policy(output):
    result = {}
    for line in (output or '').splitlines():
        key, separator, value = line.partition(' ')
        if separator and key in SSH_KEYS and re.fullmatch(r'[A-Za-z0-9_@*?!.,:/%+ -]{1,1000}', value):
            result[key] = value
    return result


def login_events(output):
    """Return fixed categories, never original journal messages or addresses."""
    categories = set()
    for line in (output or '').splitlines():
        try:
            event = json.loads(line)
        except (ValueError, TypeError):
            continue
        if not isinstance(event, dict):
            continue
        message = event.get('MESSAGE', '')
        identifier = event.get('SYSLOG_IDENTIFIER', '')
        if (not isinstance(message, str) or identifier not in {'sshd', 'sshd-session', 'sshd-auth'}
                or not re.search(r'(?<![A-Za-z0-9_-])codex-christi(?![A-Za-z0-9_-])', message)):
            continue
        text = message.lower()
        for phrase, category in (
            ('failed password', 'password-rejected'),
            ('authentication failure', 'authentication-failure'),
            ('account is locked', 'account-locked'),
            ('temporarily locked', 'temporary-authentication-lockout'),
            ('pam_faillock', 'pam-failure-counter'),
            ('account has expired', 'account-expired'),
            ('account expired', 'account-expired'),
            ('password expired', 'password-expired'),
            ('not allowed', 'ssh-policy-denied'),
            ('pam account', 'pam-account-check'),
            ('access denied', 'access-denied'),
            ('accepted password', 'password-login-accepted'),
            ('accepted publickey', 'key-login-accepted'),
        ):
            if phrase in text:
                categories.add(category)
    return sorted(categories)


def connection_context(value):
    fields = value.split()
    if len(fields) != 4:
        raise ValueError('SSH connection context is unavailable.')
    client, client_port, server, server_port = fields
    ipaddress.ip_address(client)
    ipaddress.ip_address(server)
    if not all(port.isdigit() and 0 < int(port) < 65536 for port in (client_port, server_port)):
        raise ValueError('SSH connection context is invalid.')
    # Hostname Match rules cannot be resolved conclusively with this IP-only check.
    return f'user={ACCOUNT},addr={client},host={client},laddr={server},lport={server_port}'


def collect(connection):
    if os.geteuid() != 0:
        raise ValueError('This diagnostic needs the owner account to authenticate sudo.')
    context = connection_context(connection)
    report = {'scope': 'read-only-login-metadata',
              'server_time_utc': datetime.now(timezone.utc).isoformat(),
              'account': ACCOUNT, 'unavailable_checks': []}
    try:
        account = pwd.getpwnam(ACCOUNT)
        report['account_exists'] = True
        report['login_shell'] = account.pw_shell
        report['login_shell_executable'] = os.access(account.pw_shell, os.X_OK)
    except KeyError:
        report['account_exists'] = False
    checks = (
        ('password_status', ['/usr/bin/passwd', '-S', ACCOUNT], password_status),
        ('password_and_account_dates', ['/usr/bin/chage', '-l', ACCOUNT], password_dates),
        ('effective_ssh_policy', ['/usr/sbin/sshd', '-T', '-C', context], ssh_policy),
        ('recent_login_event_categories',
         ['journalctl', '-u', 'ssh.service', '-u', 'sshd.service', '--since=-15min',
          '--no-pager', '-n', '160', '-o', 'json'], login_events),
    )
    for name, command, parse in checks:
        output = read_command(command)
        if output is None:
            report['unavailable_checks'].append(name)
        report[name] = parse(output)
    for kind in ('timer', 'service'):
        output = read_command([
            'systemctl', 'show', 'codex-christi-password-expiry.' + kind,
            '--property=LoadState,ActiveState,SubState,NextElapseUSecRealtime,LastTriggerUSec,Result'])
        values = {}
        for line in (output or '').splitlines():
            key, separator, value = line.partition('=')
            if (separator and key in {'LoadState', 'ActiveState', 'SubState',
                                     'NextElapseUSecRealtime', 'LastTriggerUSec', 'Result'}
                    and re.fullmatch(r'[A-Za-z0-9 :.,/+_-]{0,150}', value)):
                values[key] = value
        report['password_cutoff_' + kind] = values
        if output is None:
            report['unavailable_checks'].append('password_cutoff_' + kind)
    report['ssh_policy_context'] = 'Current connection addresses; client hostname Match rules need separate review.'
    return report


if __name__ == '__main__':
    import sys
    try:
        print(json.dumps(collect(sys.argv[1]), indent=2, sort_keys=True))
    except (IndexError, ValueError, OSError) as error:
        print('Login diagnostic stopped: ' + type(error).__name__)
        raise SystemExit(1)
