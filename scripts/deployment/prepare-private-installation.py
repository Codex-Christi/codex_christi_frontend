#!/usr/bin/env python3
"""Check the qualified frontend inputs, then inventory the private Leaseweb setup.

Run on the Mac. The owner enters the existing project SSH and sudo passwords.
Only a small private preflight receipt is written on the VPS. No services,
networks, data, access rules, public traffic or Git repositories are changed.
"""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import shlex
import stat
import subprocess
import sys
import zlib


ROOT = Path(__file__).resolve().parents[2]
NGINX = ROOT.parent / 'codex-nginx'
EDGE = ROOT.parent / 'jambo-codex-dev-edge'
QUALIFICATION = ROOT / '.deploy/qualifications/node26-c3ln8cuf/result.json'
REVISION = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
NODE_IMAGE = 'node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1'
OVERLAYS = ('Dockerfile', '.dockerignore', 'scripts/check-production-datastores.mjs',
            'scripts/tests/check-production-datastores.test.mjs')
FILES = {
    'frontend': ('Dockerfile', '.dockerignore', 'docker-compose.yml',
                 'scripts/check-deployment-health.mjs', 'scripts/check-production-datastores.mjs',
                 'scripts/tests/check-production-datastores.test.mjs', 'devScripts/production.sh'),
    'nginx': ('docker-compose.yml', 'nginx/production.conf', 'devScripts/reload.sh',
              'devScripts/verify-configuration.py', 'devScripts/smoke.py',
              'devScripts/production.sh', 'README.md'),
    'edge': ('.gitignore', '.env.example', 'README.md', 'compose.yml', 'compose.public.yml',
             'versions.env', 'config/Caddyfile.private', 'config/Caddyfile.production'),
}
REQUIRED_STEPS = {
    'Verify the actual Node patch version', 'Check Linux SQLite, Argon2 and image encoders',
    'Run Linux Node 26 storefront tests', 'Run Linux Node 26 auth tests',
    'Run Linux Node 26 checkout tests', 'Check read-only datastore fixtures',
    'Build Node 26 runtime image', 'Build Node 26 checker image',
    'Check native libraries in the standalone runtime image',
    'Check standalone readiness, pages, assets and local image delivery',
}

BOOTSTRAP = r'''
import base64, hashlib, json, zlib
encoded = __import__('sys').argv[1]
if len(encoded) > 100000:
    raise SystemExit('The preflight package is too large.')
decoder = zlib.decompressobj()
raw = decoder.decompress(base64.b64decode(encoded, validate=True), 250001)
if len(raw) > 250000 or decoder.unconsumed_tail or not decoder.eof or decoder.unused_data:
    raise SystemExit('The preflight package has invalid compression.')
payload = json.loads(raw)
if not isinstance(payload, dict) or set(payload) != {'source', 'sha256', 'inputs'}:
    raise SystemExit('The preflight package has unexpected entries.')
source = payload['source'].encode()
if hashlib.sha256(source).hexdigest() != payload['sha256']:
    raise SystemExit('The preflight source checksum differs.')
scope = {'__name__': 'private_install_preflight', '__file__': '<private_install_preflight>'}
exec(compile(source, scope['__file__'], 'exec'), scope)
try:
    report = scope['run'](payload['inputs'])
except scope['PreflightError'] as error:
    raise SystemExit('Private preflight stopped: ' + str(error))
if report.get('status') != 'ready-for-build-preparation':
    raise SystemExit(2)
'''


class PreparationError(RuntimeError):
    pass


def read_regular(path, limit=250000):
    path = Path(path)
    if any(parent.is_symlink() for parent in (path, *path.parents)):
        raise PreparationError('A required input contains a symbolic link.')
    with path.open('rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise PreparationError('A required input is not a small regular file.')
        return source.read(limit + 1)


def local_inputs():
    raw = read_regular(QUALIFICATION, 1000000)
    receipt = json.loads(raw)
    if (not isinstance(receipt, dict) or receipt.get('status') != 'passed'
            or receipt.get('source_revision') != REVISION
            or receipt.get('node_version') != '26.13.1'
            or receipt.get('node_image') != NODE_IMAGE
            or receipt.get('platform') != 'linux/amd64'
            or receipt.get('fixture_build_only') is not True):
        raise PreparationError('The expected passing Linux Node 26 qualification receipt is unavailable.')
    evidence = receipt.get('official_image_checks', [])
    if not isinstance(evidence, list) or not any(
            isinstance(item, dict) and item.get('reference') == NODE_IMAGE
            and item.get('actual_platform') == item.get('expected_platform') == 'linux/amd64'
            and item.get('verified') is True for item in evidence):
        raise PreparationError('The qualified official Node image evidence is incomplete.')
    steps = receipt.get('steps', [])
    if not isinstance(steps, list) or not REQUIRED_STEPS <= {
            step.get('stage') for step in steps if isinstance(step, dict) and step.get('exit_code') == 0}:
        raise PreparationError('The qualification receipt is missing completed release checks.')
    roots = {'frontend': ROOT, 'nginx': NGINX, 'edge': EDGE}
    hashes = {}
    for role, names in FILES.items():
        for name in names:
            data = read_regular(roots[role] / name)
            if b'-----BEGIN ' in data and b'PRIVATE KEY-----' in data:
                raise PreparationError('A configuration input contains private key material.')
            hashes[role + '/' + name] = hashlib.sha256(data).hexdigest()
    overlays = receipt.get('overlay_sha256', {})
    if not isinstance(overlays, dict) or any(
            hashes['frontend/' + name] != overlays.get(name) for name in OVERLAYS):
        raise PreparationError('A tested frontend build input changed after qualification; review it before installation.')
    return {'source_revision': REVISION, 'node_image': NODE_IMAGE,
            'qualification_sha256': hashlib.sha256(raw).hexdigest(), 'files': hashes}


def package_transport(package):
    source = read_regular(Path(__file__).with_name('private_install_preflight.py'))
    compile(source, 'private_install_preflight.py', 'exec')
    payload = {'source': source.decode(), 'sha256': hashlib.sha256(source).hexdigest(), 'inputs': package}
    raw = json.dumps(payload, separators=(',', ':')).encode()
    encoded = base64.b64encode(zlib.compress(raw, 9)).decode()
    if len(raw) > 250000 or len(encoded) > 100000:
        raise PreparationError('The preflight package is too large.')
    return encoded


def ssh_command(encoded):
    command = 'sudo -k && sudo python3 -c ' + shlex.quote(BOOTSTRAP) + ' ' + shlex.quote(encoded)
    return ['ssh', '-t', '-S', 'none', '-o', 'PubkeyAuthentication=no',
            '-o', 'PreferredAuthentications=password', '-o', 'StrictHostKeyChecking=yes',
            'codex-christi@216.22.53.127', command]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Check local qualified inputs only; no SSH or Docker commands')
    args = parser.parse_args()
    try:
        package = local_inputs()
        if args.check:
            print('Pass 2 local preparation inputs=OK; independent repositories=3; reviewed files='
                  + str(len(package['files'])))
            print('Qualified base=Node 26.13.1, Linux/amd64; deployed source=' + REVISION)
            print('No SSH, Docker, database or Git operations were run.')
            return
        if sys.platform != 'darwin' or os.geteuid() == 0:
            raise PreparationError('Run this helper on your Mac as your normal user.')
        encoded = package_transport(package)
        print('Checking current Leaseweb state; SSH and sudo ask for the existing project password.', flush=True)
        print('This writes one small private report; it does not install or restart services.', flush=True)
        with open('/dev/tty', 'rb', buffering=0) as terminal:
            result = subprocess.run(ssh_command(encoded), stdin=terminal)
        raise SystemExit(result.returncode)
    except (OSError, ValueError, SyntaxError, PreparationError, subprocess.SubprocessError) as error:
        reason = str(error) if isinstance(error, PreparationError) else type(error).__name__
        print('Private installation preparation stopped: ' + reason, file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
