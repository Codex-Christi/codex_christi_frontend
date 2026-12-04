#!/usr/bin/env python3
"""Owner-run: copy only the rehearsed browser build settings into source control.

The VPS inspection is read-only. Private runtime values never leave its
process; only the eight previously approved public assignments are exported.
"""

import argparse
import base64
from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import threading


REVISION = 'fbdb28f6c71e6b4830e5b4630e33728c29ed95f1'
IMAGE = 'sha256:ece94c8628cad0e4b6e619c8c8477732a87c6fbdf3c175bf2fe9aacf3776c7b3'
PUBLIC = frozenset({'NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_SHOP_SITE_URL',
                    'NEXT_PUBLIC_DJANGO_API_BASE_URL', 'NEXT_PUBLIC_PAYPAL_PAYMENT_MODE',
                    'NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID', 'NEXT_PUBLIC_CART_KEY',
                    'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_ORG_TOKEN',
                    'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_SHOP_TOKEN'})
FLAGS = frozenset({'PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED',
                   'PAYPAL_TX_LEDGER_ENABLE_CAPTURE_ROUTE_RUNNER',
                   'MERCHIZE_FULFILLMENT_PUSH_ENABLED',
                   'SHOP_OPS_ALLOW_LOCAL_PRODUCTION_MUTATIONS'})
URLS = {'NEXT_PUBLIC_SITE_URL': {'https://codexchristi.org', 'https://www.codexchristi.org'},
        'NEXT_PUBLIC_SHOP_SITE_URL': {'https://codexchristi.shop', 'https://www.codexchristi.shop'},
        'NEXT_PUBLIC_DJANGO_API_BASE_URL': {
            'https://codexchristi.org/api', 'https://codexchristi.org/api/v1',
            'https://www.codexchristi.org/api', 'https://www.codexchristi.org/api/v1'}}
REVIEW_CONFIG = ('.deploy', 'reviews', 'leaseweb-pass3-20261121', 'frontend', 'config')
CONFIG_NAME = 'public-build.env'
EXPORT_MARKER = b'CODEX_PUBLIC_BUILD_EXPORT='
MAX_EXPORT = 65536


def serialize_public(values):
    if (set(values) != PUBLIC or values['NEXT_PUBLIC_PAYPAL_PAYMENT_MODE'] != 'sandbox'
            or not re.fullmatch(r'[A-Za-z0-9_-]{1,512}', values['NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID'])
            or not values['NEXT_PUBLIC_CART_KEY']):
        raise ValueError('The reviewed public settings no longer match.')
    if any(values[key].removesuffix('/') not in allowed for key, allowed in URLS.items()):
        raise ValueError('The public domain settings no longer match.')
    if any(len(values[key]) > 4096 or any(ord(c) < 32 or 127 <= ord(c) <= 159
                                            or c in "'$`\\\ufeff\u2028\u2029" for c in values[key])
           for key in PUBLIC):
        raise ValueError('A public setting cannot be safely represented.')
    return ''.join(f"{key}='{values[key]}'\n" for key in sorted(PUBLIC))


def public_assignments(detail):
    """Validate the running private baseline and return only reviewed values."""
    if not isinstance(detail, list) or len(detail) != 1:
        raise ValueError('Unexpected container metadata.')
    item = detail[0]
    labels = item['Config']['Labels']
    state = item['State']
    if (item.get('Name') != '/codex-christi-next' or item.get('Image') != IMAGE
            or labels.get('com.docker.compose.project') != 'codex-christi-frontend'
            or labels.get('com.docker.compose.service') != 'app'
            or state.get('Running') is not True or state.get('Health', {}).get('Status') != 'healthy'):
        raise ValueError('The private frontend baseline has changed.')
    wanted = PUBLIC | FLAGS | {'APP_REVISION', 'PAYPAL_PAYMENT_MODE', 'PAYPAL_SANDBOX_CLIENT_ID'}
    values = {}
    for assignment in item['Config']['Env']:
        key, separator, value = assignment.partition('=')
        if key not in wanted:
            continue
        if not separator or key in values:
            raise ValueError('A reviewed environment assignment is ambiguous.')
        values[key] = value
    if (set(values) != wanted or values['APP_REVISION'] != REVISION
            or any(values[key] != 'false' for key in FLAGS)
            or values['PAYPAL_PAYMENT_MODE'] != 'sandbox'
            or values['NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID'] != values['PAYPAL_SANDBOX_CLIENT_ID']):
        raise ValueError('The reviewed runtime settings no longer match.')
    return serialize_public({key: values[key] for key in PUBLIC})


def validate_export(payload):
    """Validate the exact canonical eight-line format again on the Mac."""
    if len(payload) > MAX_EXPORT:
        raise ValueError('Public export is unexpectedly large.')
    settings = payload.decode('utf-8', errors='strict')
    values = {}
    for line in settings.split('\n')[:-1]:
        match = re.fullmatch(r"([A-Z0-9_]+)='([^']*)'", line)
        if not match or match[1] not in PUBLIC or match[1] in values:
            raise ValueError('Invalid public export assignment.')
        values[match[1]] = match[2]
    canonical = serialize_public(values).encode('utf-8')
    if canonical != payload:
        raise ValueError('Noncanonical public export.')
    return canonical


class ExportCapture:
    """Relay interactive prompts immediately; withhold the bounded export line."""

    def __init__(self, relay):
        self.relay = relay
        self.pending = bytearray()
        self.state = 'probe'
        self.body = bytearray()
        self.encoded = None
        self.invalid = False

    def feed(self, data):
        ordinary = bytearray()
        for char in data:
            if self.state == 'probe':
                self.pending.append(char)
                if self.pending == EXPORT_MARKER:
                    self.pending.clear()
                    self.state = 'export'
                elif not EXPORT_MARKER.startswith(self.pending):
                    ordinary.extend(self.pending)
                    self.pending.clear()
                    self.state = 'probe' if char == 10 else 'ordinary'
            elif self.state == 'ordinary':
                ordinary.append(char)
                if char == 10:
                    self.state = 'probe'
            elif char == 10:
                if self.encoded is not None or self.invalid:
                    self.invalid = True
                else:
                    self.encoded = bytes(self.body).removesuffix(b'\r')
                self.body.clear()
                self.state = 'probe'
            elif len(self.body) >= MAX_EXPORT:
                self.invalid = True
            elif not self.invalid:
                self.body.append(char)
        if ordinary:
            self.relay(bytes(ordinary))

    def finish(self):
        if self.pending:
            self.relay(bytes(self.pending))
        if self.state == 'export' or self.invalid or not self.encoded:
            raise ValueError('Missing or incomplete public export.')
        return validate_export(base64.b64decode(self.encoded, validate=True))


@contextmanager
def review_config_dir(root):
    """Resolve only the fixed review checkout directories, without following links."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(root, flags)
    try:
        for name in REVIEW_CONFIG:
            child = os.open(name, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        try:
            os.stat(CONFIG_NAME, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ValueError('Public config already exists; refusing overwrite.')
        yield fd
    finally:
        os.close(fd)


def write_config(fd, payload):
    data = validate_export(payload)
    target = os.open(CONFIG_NAME, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o644, dir_fd=fd)
    identity = os.fstat(target)
    try:
        with os.fdopen(target, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        current = os.stat(CONFIG_NAME, dir_fd=fd, follow_symlinks=False)
        if (current.st_dev, current.st_ino) == (identity.st_dev, identity.st_ino):
            os.unlink(CONFIG_NAME, dir_fd=fd)
        raise


def remote(*, export=False):
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise ValueError('Use the authenticated owner administrator.')
    response = subprocess.run(['/usr/bin/docker', 'inspect', '--type', 'container', 'codex-christi-next'],
                              env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C'},
                              capture_output=True, check=True, timeout=15)
    if len(response.stdout) > 2_000_000:
        raise ValueError('Unexpected container metadata size.')
    settings = public_assignments(json.loads(response.stdout))
    if export:
        # PTY output may use CRLF; a fresh line keeps prompts out of the frame.
        print('\n' + EXPORT_MARKER.decode('ascii') + base64.b64encode(settings.encode()).decode('ascii'), flush=True)
        return
    print('Copy ONLY the following public assignments into CODEX_NEXT_PUBLIC_BUILD_ENV:', flush=True)
    print(settings, end='', flush=True)
    print('End of approved public settings. Do not paste them into chat.', flush=True)


def capture_export(transport, arguments, terminal, environment):
    """Use the existing interactive SSH runner and drain its output concurrently."""
    def relay(data):
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()

    capture = ExportCapture(relay)
    read_fd, write_fd = os.pipe()
    failures = []

    def reader():
        try:
            while data := os.read(read_fd, 4096):
                try:
                    capture.feed(data)
                except (OSError, RuntimeError, ValueError) as error:
                    failures.append(error)
                    # Continue draining to avoid blocking SSH during failure.
        except OSError as error:
            failures.append(error)
        finally:
            os.close(read_fd)

    thread = threading.Thread(target=reader, daemon=True)
    thread.start()
    try:
        result = transport.run_interactive_ssh(arguments, terminal, environment,
                                               'Public build settings read', timeout=180, stdout=write_fd)
    finally:
        os.close(write_fd)
        thread.join(timeout=10)
    if thread.is_alive() or failures or result.returncode:
        raise ValueError('Public export did not complete.')
    return capture.finish()


def owner(*, export=False):
    directory = Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location('staging_access_owner', directory / 'install-restricted-deploy-access.py')
    access = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(access)
    key = Path.home() / '.ssh' / 'leaseweb_vps_ed25519'
    access.check_local_file(key, private=True)
    source = Path(__file__).read_text()
    remote_command = ('sudo -k && sudo timeout --foreground 30s /usr/bin/python3 -I -u -c '
                      + shlex.quote(source) + (' --remote-export' if export else ' --remote'))
    transport = access.load_transport()
    environment = dict(transport.qa.clean_environment())
    if 'SSH_AUTH_SOCK' in os.environ:
        environment['SSH_AUTH_SOCK'] = os.environ['SSH_AUTH_SOCK']
    print('Reading reviewed browser build settings; enter your owner key passphrase and sudo password if asked.', flush=True)
    with open('/dev/tty', 'rb', buffering=0) as terminal:
        arguments = [*access.ssh_base(), '-tt', '-o', 'BatchMode=no', '-i', str(key),
                     'leaseadmin@216.22.53.127', remote_command]
        if export:
            return capture_export(transport, arguments, terminal, environment)
        result = transport.run_interactive_ssh(arguments, terminal, environment, 'Public build settings read', timeout=180)
    if result.returncode:
        raise ValueError('The public settings read did not complete.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    options = parser.add_mutually_exclusive_group()
    options.add_argument('--check', action='store_true')
    options.add_argument('--write-review-config', action='store_true', help='Create the approved public build config in the review checkout')
    options.add_argument('--remote', action='store_true', help=argparse.SUPPRESS)
    options.add_argument('--remote-export', action='store_true', help=argparse.SUPPRESS)
    arguments = parser.parse_args()
    try:
        if arguments.check:
            compile(Path(__file__).read_text(), '<public-settings>', 'exec')
            print('Public settings reader syntax=OK; no key, SSH or Docker operations.')
        elif arguments.remote:
            remote()
        elif arguments.remote_export:
            remote(export=True)
        elif sys.platform == 'darwin' and os.geteuid() != 0:
            if arguments.write_review_config:
                root = Path(__file__).resolve().parents[2]
                with review_config_dir(root) as fd:
                    payload = owner(export=True)
                    write_config(fd, payload)
                print('Created ' + str(root.joinpath(*REVIEW_CONFIG, CONFIG_NAME)) + ' (8 approved public values).')
                print('Review the file locally before committing it. No Git or VPS write operations were performed.')
            else:
                owner()
        else:
            raise ValueError('Run on your Mac as your normal user.')
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RuntimeError, subprocess.SubprocessError):
        # Never print actual Docker output, environment values or exception repr.
        raise SystemExit('Public build settings read stopped; the approved baseline could not be verified.') from None


if __name__ == '__main__':
    sys.dont_write_bytecode = True
    main()
