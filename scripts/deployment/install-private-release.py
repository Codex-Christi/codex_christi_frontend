#!/usr/bin/env python3
"""Install the imported frontend, Nginx and shared Caddy as a private preview.

Run on the Mac. Private credentials and TLS keys stay on the VPS. Backend,
PostgreSQL, public DNS, firewall and Git state are not installation targets.
"""

import argparse
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shlex
import sys
import zlib


DIRECTORY = Path(__file__).resolve().parent
MODULES = ('release_archive', 'export_public_build_settings', 'private_install_environment',
           'private_install_probes', 'private_install_resources', 'private_install_runtime')
BOOTSTRAP = r'''
import base64, hashlib, json, sys, types, zlib
try:
    encoded = sys.argv[1]
    if len(encoded) > 200000:
        raise ValueError('package-size')
    decoder = zlib.decompressobj()
    raw = decoder.decompress(base64.b64decode(encoded, validate=True), 1000001)
    if len(raw) > 1000000 or decoder.unconsumed_tail or decoder.unused_data or not decoder.eof:
        raise ValueError('package-compression')
    payload = json.loads(raw)
    names = ('release_archive', 'export_public_build_settings', 'private_install_environment',
             'private_install_probes', 'private_install_resources', 'private_install_runtime')
    if set(payload) != {'modules', 'request'} or set(payload['modules']) != set(names):
        raise ValueError('package-structure')
    for name in names:
        item = payload['modules'][name]
        if set(item) != {'source', 'sha256'}:
            raise ValueError('module-structure')
        data = item['source'].encode()
        if hashlib.sha256(data).hexdigest() != item['sha256']:
            raise ValueError('module-checksum')
        module = types.ModuleType(name)
        module.__file__ = '<' + name + '>'
        sys.modules[name] = module
        exec(compile(data, module.__file__, 'exec'), module.__dict__)
    operation = sys.argv[2] if len(sys.argv) == 3 else 'install'
    if len(sys.argv) > 3 or operation not in {'install', 'diagnose-environment'}:
        raise ValueError('package-operation')
    if operation == 'diagnose-environment':
        result = sys.modules['private_install_runtime'].diagnose(payload['request'])
        print('PRIVATE_ENVIRONMENT_DIAGNOSTIC=' + json.dumps(result, sort_keys=True, separators=(',', ':')), flush=True)
    else:
        result = sys.modules['private_install_runtime'].run(payload['request'])
        summary = {key: result[key] for key in ('status', 'token', 'checkpoint', 'source_revision',
                   'source_package_sha256', 'private_port', 'checks', 'backend_changed', 'public_traffic_changed')
                   if key in result}
        print('PRIVATE_INSTALL_RECEIPT=' + json.dumps(summary, sort_keys=True, separators=(',', ':')), flush=True)
except BaseException as error:
    safe = type(error).__name__ in {'InstallError', 'EnvironmentError', 'ProbeError', 'ResourceError', 'ArchiveError'}
    print('Private installation stopped: ' + (str(error) if safe else type(error).__name__), file=sys.stderr, flush=True)
    raise SystemExit(130 if isinstance(error, KeyboardInterrupt) else 1)
'''


def load(name, filename):
    specification = importlib.util.spec_from_file_location(name, DIRECTORY / filename)
    module = importlib.util.module_from_spec(specification)
    sys.modules[name] = module
    specification.loader.exec_module(module)
    return module


def prepare(receipt_path):
    transfer = load('private_install_transfer', 'transfer-private-release.py')
    archive = load('release_archive', 'release_archive.py')
    transport = load('private_install_transport', 'build-private-release.py')
    folder, _, metadata = transfer.release_inputs(receipt_path, archive, transport.preparation)
    prior = json.loads(transfer.regular_bytes(folder / 'transfer.json'))
    if (prior.get('status') != 'imported' or prior.get('token') != metadata['token']
            or prior.get('archive_sha256') != metadata['archive']['sha256'] or prior.get('uploaded') is not True):
        raise transfer.TransferPreparationError('The release needs a successful transfer/import receipt first.')
    receipt = json.loads(transfer.regular_bytes(folder / 'release.json'))
    manifest = receipt['input_manifest']
    roots = {'frontend': transport.preparation.ROOT, 'nginx': transport.preparation.NGINX,
             'edge': transport.preparation.EDGE}
    files = {}
    for name, digest in manifest['files'].items():
        role, relative = name.split('/', 1)
        data = transfer.regular_bytes(roots[role] / relative, 250000)
        if hashlib.sha256(data).hexdigest() != digest:
            raise transfer.TransferPreparationError('A reviewed deployment file changed after the build.')
        files[name] = {'data': base64.b64encode(data).decode(), 'sha256': digest}
    request = {'metadata': metadata, 'manifest': manifest, 'export_metadata': receipt['export_metadata'],
               'files': files, 'portable_images': prior['portable_images']}
    modules = {}
    for name in MODULES:
        data = transfer.regular_bytes(DIRECTORY / (name + '.py'), 150000)
        compile(data, name + '.py', 'exec')
        modules[name] = {'source': data.decode(), 'sha256': hashlib.sha256(data).hexdigest()}
    raw = json.dumps({'modules': modules, 'request': request}, separators=(',', ':')).encode()
    encoded = base64.b64encode(zlib.compress(raw, 9)).decode()
    if len(raw) > 1000000 or len(encoded) > 200000:
        raise transfer.TransferPreparationError('The reviewed private installation request is unexpectedly large.')
    return folder, transport, encoded, {'token': metadata['token'],
        'source_package_sha256': metadata['source_package_sha256'], 'configuration_files': len(files),
        'request_sha256': hashlib.sha256(raw).hexdigest(),
        'module_sha256': {name: item['sha256'] for name, item in modules.items()},
        'vps_installed': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipt', help='The imported release.json on the Mac')
    parser.add_argument('--check', action='store_true', help='Validate local inputs and installation package only; no SSH')
    parser.add_argument('--diagnose-environment', action='store_true',
                        help='Read only the failed saved-settings boundary; no VPS files or services changed')
    arguments = parser.parse_args()
    try:
        folder, transport, encoded, summary = prepare(arguments.receipt)
        if arguments.check:
            print('Private installation package=OK; separate repositories=3; reviewed files='
                  + str(summary['configuration_files']))
            print('No SSH, Docker, database, Git or server operations were run.')
            return
        if sys.platform != 'darwin' or os.geteuid() == 0:
            raise RuntimeError('Run this helper on your Mac as your normal user.')
        diagnostic = arguments.diagnose_environment
        if not diagnostic:
            evidence = folder / ('installation-preparation-' + os.urandom(4).hex() + '.json')
            transport.qa.write_private(evidence, (json.dumps(summary, indent=2) + '\n').encode())
        purpose = 'saved-settings diagnostic' if diagnostic else 'private frontend installation'
        command = "printf '%s\\n' " + shlex.quote('SSH connected; requesting sudo for ' + purpose + '.') + ' && sudo -k && '
        command += ('sudo timeout --foreground ' + ('60s' if diagnostic else '900s') + ' python3 -u -c '
                    + shlex.quote(BOOTSTRAP) + ' ' + shlex.quote(encoded)
                    + ' ' + ('diagnose-environment' if diagnostic else 'install'))
        ssh = ['ssh', '-tt', '-S', 'none', '-o', 'ControlMaster=no', '-o', 'ControlPersist=no',
               '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=no', '-o', 'PubkeyAuthentication=no',
               '-o', 'PasswordAuthentication=yes', '-o', 'PreferredAuthentications=password',
               '-o', 'NumberOfPasswordPrompts=2', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=10',
               '-o', 'ServerAliveCountMax=3', 'codex-christi@216.22.53.127', command]
        print(('Checking saved settings without changing VPS files or services' if diagnostic
               else 'Installing the private frontend and proxies')
              + '; enter the project SSH password, then its sudo password.', flush=True)
        with open('/dev/tty', 'rb', buffering=0) as terminal:
            result = transport.run_interactive_ssh(ssh, terminal, transport.qa.clean_environment(),
                                                     'Saved-settings diagnostic' if diagnostic else 'Private frontend installation',
                                                     timeout=180 if diagnostic else 1140)
        if result.returncode:
            raise RuntimeError('The saved-settings diagnostic did not complete.' if diagnostic else
                               'The private installation did not complete; inspect its printed checkpoint before retrying.')
        print('Saved-settings diagnostic completed; no VPS files or services changed.' if diagnostic else
              'Private installation command completed; the VPS receipt records the checked result.')
    except KeyboardInterrupt:
        print('Private installation interrupted; review the retained VPS checkpoint before retrying.', file=sys.stderr)
        raise SystemExit(130)
    except Exception as error:
        safe = type(error).__name__ in {'TransferPreparationError', 'ArchiveError', 'RuntimeError'}
        print('Private installation preparation stopped: ' + (str(error) if safe else type(error).__name__), file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
