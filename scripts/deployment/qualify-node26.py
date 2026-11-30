#!/usr/bin/env python3
"""Test the deployed Codex source on Linux/amd64 Node 26 using disposable fixtures.

Run on the Mac. No VPS, actual environment file, live database, published port,
Git mutation or deployment is involved. Results and reviewed build files are retained.
"""

import argparse
from contextlib import nullcontext
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time


ROOT = Path(__file__).resolve().parents[2]
REVISION = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
NODE_VERSION = '26.13.1'
NODE_TAG = 'node:' + NODE_VERSION + '-bookworm-slim'
LABEL = 'codex.christi.qualification'
SCHEMAS = {
    'catalog': 'prisma/shop/merchize/priceCatalog.prisma',
    'admin': 'prisma/adminOpsLedger/adminOpsLedger.schema.prisma',
    'paypal': 'prisma/shop/paypal/paypalTXLedger.schema.prisma',
    'fulfillment': 'prisma/shop/merchizeFulfillmentOps/merchizeFulfillmentOps.schema.prisma',
}
OVERLAYS = ('Dockerfile', '.dockerignore', 'scripts/check-production-datastores.mjs',
            'scripts/tests/check-production-datastores.test.mjs')
PROBES = ('check-node-image-runtime.mjs', 'check-postgres19-compatibility.mjs')
BUILD_INPUTS = ('source', 'source-context.tar', 'fixture-public.env', 'fixture-runtime.env',
                *(name + '-fixture.sql' for name in SCHEMAS))


class CheckError(RuntimeError):
    pass


def write_private(path, data):
    """Replace a diagnostic file atomically without following a destination link."""
    path = Path(path)
    if path.parent.is_symlink():
        raise CheckError('Refusing a symbolic-link diagnostic directory.')
    descriptor, name = tempfile.mkstemp(prefix='.' + path.name + '-', dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, 'wb') as output:
            output.write(data)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def discard_build_inputs(folder):
    """Remove reproducible inputs, preserving results and reviewed build files."""
    folder = Path(folder)
    if any(path.is_symlink() for path in (folder, *folder.parents)):
        raise CheckError('Cleanup refuses a run path containing a symbolic link.')
    pending, total = [], 0
    for name in BUILD_INPUTS:
        path = folder / name
        if path.is_symlink():
            raise CheckError('Cleanup refuses a symbolic-link artifact.')
        if not path.exists():
            continue
        if (name == 'source' and not path.is_dir()) or (name != 'source' and not path.is_file()):
            raise CheckError('Cleanup found an unexpected artifact type.')
        entries = [path, *path.rglob('*')] if path.is_dir() else [path]
        if any(entry.is_symlink() for entry in entries):
            raise CheckError('Cleanup refuses a symbolic link inside the source snapshot.')
        total += sum(entry.stat().st_size for entry in entries if entry.is_file())
        pending.append(path)
    retained = folder / 'retained-inputs'
    if retained.is_symlink():
        raise CheckError('Cleanup refuses a symbolic-link evidence directory.')
    if retained.exists() and (not retained.is_dir() or any(p.is_symlink() for p in retained.rglob('*'))):
        raise CheckError('Cleanup found an unsafe evidence directory.')
    # These small reviewed inputs can change locally. Keep their exact bytes;
    # the remaining committed source can be reproduced from the recorded SHA.
    reviewed = (*OVERLAYS, 'Dockerfile.qualification', 'Dockerfile.qualification.dockerignore',
                'qualification/prisma-fixture.config.ts', *(f'qualification/{name}' for name in PROBES))
    for name in reviewed:
        source = folder / 'source' / name
        if not source.is_file():
            continue
        target = retained / name
        if target.exists() and target.read_bytes() != source.read_bytes():
            raise CheckError('Cleanup found conflicting retained build evidence.')
    for name in reviewed:
        source = folder / 'source' / name
        if source.is_file():
            target = retained / name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if not target.exists():
                shutil.copy2(source, target)
    context_path = folder / 'source-context.tar'
    if context_path.is_file():
        retained.mkdir(mode=0o700, exist_ok=True)
        digest = hashlib.sha256()
        with context_path.open('rb') as source:
            header = source.read(512)
            digest.update(header)
            while chunk := source.read(1024 * 1024):
                digest.update(chunk)
        write_private(retained / 'context-header.bin', header)
        write_private(retained / 'context-metadata.json', (json.dumps({
            'bytes': context_path.stat().st_size, 'sha256': digest.hexdigest()}, indent=2) + '\n').encode())
    for path in pending:
        if path.is_dir():
            shutil.rmtree(path)
        else:
            path.unlink()
    return {'removed': [path.name for path in pending], 'bytes_removed': total}


def clean_environment():
    # Keep CLI/credential-store access, but never inherit application credentials
    # or a caller's alternate Docker/Git/Node configuration.
    names = ('PATH', 'HOME', 'TMPDIR', 'DOCKER_CONFIG', 'LANG', 'LC_ALL')
    return {key: os.environ[key] for key in names if key in os.environ}


def git(*args):
    return subprocess.check_output(['git', '-C', str(ROOT), *args],
                                   env=clean_environment(), stderr=subprocess.DEVNULL)


def safe_source(name):
    path = Path(name)
    if not path.parts or path.is_absolute() or '..' in path.parts:
        return False
    if any(part.startswith('.env') for part in path.parts):
        return False
    if path.parts[0] in ('.git', '.codex', '.agents', '.deploy', 'data', 'certs', 'backups'):
        return False
    if 'generated' in path.parts and name.startswith('src/lib/prisma/'):
        return False
    return not re.search(r'\.(?:pem|key|db|sqlite3?|dump|tar(?:\.gz)?|log)$', name, re.I)


def source_files():
    git('cat-file', '-e', REVISION + '^{commit}')
    names = git('ls-tree', '-r', '--name-only', '-z', REVISION).decode().split('\0')
    selected = [name for name in names if name and safe_source(name)]
    if {name for name in selected if name.endswith('.prisma')} != set(SCHEMAS.values()):
        raise CheckError('The verified baseline no longer has the expected four schemas.')
    for name in (*OVERLAYS, *(f'scripts/tests/{name}' for name in PROBES)):
        path = ROOT / name
        if path.is_symlink() or not path.is_file():
            raise CheckError('A reviewed local qualification input is missing: ' + name)
    return selected


def snapshot(destination, selected):
    selected_names = set(selected)
    destination.mkdir(mode=0o700)
    context_path = destination.parent / 'source-context.tar'
    generated = ('qualification/prisma-fixture.config.ts', 'Dockerfile.qualification',
                 'Dockerfile.qualification.dockerignore',
                 *(f'qualification/{name}' for name in PROBES))
    replacements = {*OVERLAYS, *generated}
    # Finish Git's output before reading it. Closing a streaming reader after an
    # extraction error used to break Git's pipe and hide the original exception.
    with tempfile.TemporaryFile() as baseline, (destination.parent / 'snapshot.log').open('xb') as diagnostic:
        os.fchmod(diagnostic.fileno(), 0o600)
        result = subprocess.run(['git', '-C', str(ROOT), 'archive', REVISION, '--', *selected],
                                stdout=baseline, stderr=diagnostic,
                                env=clean_environment(), timeout=120)
        if result.returncode:
            raise CheckError('The isolated Git archive failed (exit ' + str(result.returncode) + ').')
        baseline.seek(0)
        # Keep the Linux filenames in a tar context. A normal Mac folder cannot
        # represent Logo.jpg and logo.jpg separately, even if their bytes match.
        with context_path.open('xb') as context_file, tarfile.open(fileobj=baseline) as archive:
            os.fchmod(context_file.fileno(), 0o600)
            context = tarfile.open(fileobj=context_file, mode='w')
            seen, spellings = set(), {}
            try:
                for member in archive:
                    if member.isdir():
                        continue
                    if (not member.isfile() or not safe_source(member.name)
                            or member.name not in selected_names or member.name in seen):
                        raise CheckError('The baseline contains an unsupported source entry.')
                    seen.add(member.name)
                    if member.name in generated:
                        raise CheckError('The baseline uses a reserved qualification filename.')
                    member.mode = 0o755 if member.mode & 0o111 else 0o644
                    # Git's global commit comment becomes a per-file PAX
                    # header when copied by Python. Starting with that extended
                    # header prevents Docker from recognizing the tar prefix.
                    # Keep filenames/content, but omit archive-only metadata.
                    member.pax_headers = {}
                    member.uid = member.gid = 0
                    member.uname = member.gname = ''
                    member.mtime = 0
                    if member.name not in replacements:
                        with archive.extractfile(member) as source:
                            context.addfile(member, source)
                    target = destination / member.name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    try:
                        output = target.open('xb')
                    except FileExistsError:
                        previous = spellings.get(member.name.casefold())
                        if not previous or previous == member.name or not target.samefile(destination / previous):
                            raise CheckError('The source snapshot contains a conflicting filename.')
                        with archive.extractfile(member) as source, target.open('rb') as existing:
                            while True:
                                left, right = source.read(1024 * 1024), existing.read(1024 * 1024)
                                if left != right:
                                    raise CheckError('The source has different contents under case-insensitive filenames.')
                                if not left:
                                    break
                        if bool(member.mode & 0o111) != bool(target.stat().st_mode & 0o111):
                            raise CheckError('The source has different permissions under case-insensitive filenames.')
                    else:
                        with archive.extractfile(member) as source, output:
                            shutil.copyfileobj(source, output)
                        target.chmod(0o755 if member.mode & 0o111 else 0o644)
                    spellings[member.name.casefold()] = member.name
                if seen != selected_names:
                    raise CheckError('The Git archive does not contain every selected source file.')
                hashes = prepare_snapshot_inputs(destination)
                for name in (*OVERLAYS, *generated):
                    info = context.gettarinfo(str(destination / name), arcname=name)
                    info.uid = info.gid = 0
                    info.uname = info.gname = ''
                    info.mtime = 0
                    info.mode = 0o755 if info.mode & 0o111 else 0o644
                    info.pax_headers = {}
                    with (destination / name).open('rb') as source:
                        context.addfile(info, source)
            finally:
                context.close()
    return hashes


def prepare_snapshot_inputs(destination):
    """Add the reviewed build files after extracting the committed source."""
    hashes = {}
    for name in OVERLAYS:
        data = (ROOT / name).read_bytes()
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        hashes[name] = hashlib.sha256(data).hexdigest()
    checks = destination / 'qualification'
    checks.mkdir()
    for name in PROBES:
        shutil.copy2(ROOT / 'scripts/tests' / name, checks / name)
        hashes['scripts/tests/' + name] = hashlib.sha256((checks / name).read_bytes()).hexdigest()
    (checks / 'prisma-fixture.config.ts').write_text(
        "import {defineConfig} from 'prisma/config';\n"
        "export default defineConfig({datasource:{url:process.env.CODEX_FIXTURE_DB_URL || 'file::memory:'}});\n")
    (destination / 'Dockerfile.qualification').write_text(
        (destination / 'Dockerfile').read_text()
        + '\nFROM generated AS qualification\n'
        # Receipt tests exercise the existing PDF font preparation under .next.
        # Match the production runtime's writable area while retaining USER node.
        + 'RUN mkdir -p /app/.next/cache/images \\\n'
        + '  && chown -R node:node /app/.next\n'
        + 'USER node\n')
    # The qualification stage needs tests and their source references. The actual
    # runtime image still uses the ordinary Dockerfile and its reviewed ignores.
    (destination / 'Dockerfile.qualification.dockerignore').write_text(
        'node_modules\n.next\n.git\n.env*\ndata/\nbackups/\n.deploy/\n'
        'src/lib/prisma/**/generated/\nscripts/migration/\nscripts/deployment/\n'
        '*.pem\n*.key\n*.db\n*.dump\n*.tar\n*.log\n')
    return hashes


def suites(source):
    def matching(pattern):
        return [str(path.relative_to(source)) for path in sorted(source.glob(pattern))]
    storefront = matching('scripts/storefront-assets.test.ts')
    if not storefront:
        # Older release snapshots keep the stylesheet and image checks in separate files.
        storefront = matching('scripts/storefront-css.test.ts') + matching('scripts/image-compression.test.ts')
    for directory in ('src/lib/merchizeStorefront', 'src/lib/merchizeCatalog'):
        storefront += [p for p in matching(directory + '/**/*.test.ts') if not p.endswith('.integration.test.ts')]
    storefront += matching('src/lib/paypal/orderSnapshot/*.test.ts')
    # Consolidated variants and payment payloads are discovered in their suites.
    # A pinned source revision may still keep either test in a separate file.
    storefront += matching('src/components/UI/Shop/ProductDetails/currentVariantStore.test.ts')
    auth = matching('src/lib/auth/*.test.ts') + matching('src/lib/session/*.test.ts')
    auth += matching('src/stores/shop_stores/use-wishlist.test.ts') + matching('src/lib/wishlist/normalize.test.ts')
    checkout = []
    for directory in ('src/lib/cart', 'src/lib/shop/checkout', 'src/lib/shop/orderHistory',
                      'src/stores/shop_stores/checkoutStore', 'src/lib/hooks/shopHooks/checkout',
                      'src/components/UI/Shop/Checkout'):
        checkout += matching(directory + '/**/*.test.ts') + matching(directory + '/**/*.test.tsx')
    for pattern in ('src/lib/paypal/txLedger/*.test.ts', 'src/lib/paypal/createPayPalOrderPayload.test.ts',
                    'src/actions/shop/paypal/*.test.ts'):
        checkout += matching(pattern)
    # Pinned releases have a separate push-policy test alongside the older
    # operations suite. Select that file when present.
    checkout += (matching('src/lib/merchizeFulfillmentOps/pushPolicy.test.ts')
                 or matching('src/lib/merchizeFulfillmentOps/fulfillmentFundingLifecycle.test.ts'))
    result = {'storefront': storefront, 'auth': auth, 'checkout': checkout}
    if any(not paths for paths in result.values()):
        raise CheckError('A baseline regression suite is empty.')
    return result


class Qualification:
    def __init__(self, folder):
        self.folder = folder
        self.token = secrets.token_hex(6)
        self.containers = []
        self.images = []
        self.cleanup_report = {'containers_removed': [], 'images_removed': [], 'warnings': []}
        self.steps = []
        self.image_checks = []
        self.environment = clean_environment()
        self.stage = 'Docker access'

    def select_local_docker(self):
        """Read context metadata, then pin its local socket without changing it."""
        self.stage = 'Verify local Docker context'
        context = subprocess.check_output(['docker', 'context', 'show'],
                                         env=self.environment, stderr=subprocess.DEVNULL,
                                         timeout=10).decode().strip()
        if not context or len(context) > 128 or '\n' in context:
            raise CheckError('The current Docker context could not be identified.')
        metadata = json.loads(subprocess.check_output(['docker', 'context', 'inspect', context],
                              env=self.environment, stderr=subprocess.DEVNULL, timeout=10))
        if not isinstance(metadata, list) or len(metadata) != 1:
            raise CheckError('The current Docker context has unexpected metadata.')
        detail = metadata[0] if isinstance(metadata[0], dict) else {}
        endpoints = detail.get('Endpoints')
        docker = endpoints.get('docker') if isinstance(endpoints, dict) else None
        endpoint = docker.get('Host', '') if isinstance(docker, dict) else ''
        if (not isinstance(endpoint, str) or not endpoint.startswith('unix:///')
                or len(endpoint) > 4096 or any(character in endpoint for character in '\r\n\0')
                or '..' in Path(endpoint[len('unix://'):]).parts):
            raise CheckError('Qualification requires a local Docker Unix socket; no daemon command was run.')
        # DOCKER_CONTEXT takes precedence over DOCKER_HOST. Keep it absent so
        # later context changes cannot redirect inspection, runs or cleanup.
        self.environment.pop('DOCKER_CONTEXT', None)
        self.environment['DOCKER_HOST'] = endpoint

    def run(self, arguments, stage, timeout=120, input_data=None, input_path=None):
        if input_data is not None and input_path is not None:
            raise CheckError('A qualification step cannot use two input sources.')
        self.stage = stage
        print(stage + '...', flush=True)
        log = self.folder / ('step-' + str(len(self.steps) + 1).zfill(2) + '.log')
        started = time.monotonic()
        with log.open('wb') as output, (input_path.open('rb') if input_path is not None else nullcontext()) as input_stream:
            process = subprocess.Popen(arguments, cwd=self.folder / 'source',
                                       env=self.environment, stdout=output, stderr=subprocess.STDOUT,
                                       stdin=(input_stream if input_path is not None else
                                              subprocess.PIPE if input_data is not None else subprocess.DEVNULL))
            sent = False
            last_notice = started
            while True:
                try:
                    process.communicate(input=input_data if not sent else None, timeout=1)
                    break
                except subprocess.TimeoutExpired:
                    sent = True
                    elapsed = time.monotonic() - started
                    if elapsed > timeout:
                        process.kill()
                        process.wait()
                        raise CheckError(stage + ' exceeded its time limit.')
                    if time.monotonic() - last_notice >= 15:
                        print(stage + ': still running (' + str(int(elapsed)) + ' seconds)', flush=True)
                        last_notice = time.monotonic()
        self.steps.append({'stage': stage, 'seconds': round(time.monotonic() - started, 2),
                           'exit_code': process.returncode, 'log': log.name})
        if process.returncode:
            raise CheckError(stage + ' failed; the private log retains the details.')
        return log.read_text(errors='replace')

    def inspect(self, kind, name):
        arguments = ['docker', kind, 'inspect']
        if kind == 'image':
            # Docker Desktop can retain several architectures under one tag.
            # Inspect the VPS architecture rather than the Mac's native one.
            arguments += ['--platform', 'linux/amd64']
        return json.loads(subprocess.check_output([*arguments, name],
                          env=self.environment, stderr=subprocess.DEVNULL, timeout=20))[0]

    def pin(self, tag, repository):
        output = self.run(['docker', 'pull', '--platform', 'linux/amd64', tag],
                          'Download official ' + repository, 600)
        self.stage = 'Verify official ' + repository + ' image for linux/amd64'
        digests = set(re.findall(r'^Digest:[ \t]+(sha256:[0-9a-f]{64})[ \t]*$', output, re.M))
        if len(digests) != 1:
            raise CheckError('The official image download did not report one verifiable digest.')
        digest = digests.pop()
        reference = tag + '@' + digest
        try:
            detail = self.inspect('image', reference)
        except subprocess.CalledProcessError as error:
            raise CheckError('Docker could not inspect the downloaded ' + repository
                             + ' image specifically for linux/amd64 (exit '
                             + str(error.returncode) + ').') from error
        actual_platform = str(detail.get('Os', 'unknown')) + '/' + str(detail.get('Architecture', 'unknown'))
        evidence = {'reference': reference, 'expected_platform': 'linux/amd64',
                    'actual_platform': actual_platform, 'image_id': detail.get('Id'), 'verified': False}
        self.image_checks.append(evidence)
        if (detail.get('Os'), detail.get('Architecture')) != ('linux', 'amd64'):
            raise CheckError('The downloaded ' + repository + ' image reports ' + actual_platform
                             + '; expected linux/amd64.')
        pattern = r'(?:docker\.io/library/)?' + re.escape(repository) + r'@sha256:[0-9a-f]{64}'
        if not any(re.fullmatch(pattern, entry) and entry.split('@')[1] == digest
                   for entry in detail.get('RepoDigests', [])):
            raise CheckError('An official image digest could not be verified.')
        evidence['verified'] = True
        return reference

    def owned_container(self, name, image, arguments):
        self.containers.append(name)
        self.run(['docker', 'run', '-d', '--platform', 'linux/amd64', '--name', name,
                  '--label', LABEL + '=' + self.token, *arguments, image], 'Start disposable ' + name, 60)

    def cleanup(self):
        for name in reversed(self.containers):
            try:
                detail = self.inspect('container', name)
                if detail.get('Config', {}).get('Labels', {}).get(LABEL) != self.token:
                    self.cleanup_report['warnings'].append('Container ownership did not match: ' + name)
                    continue
                logs = subprocess.run(['docker', 'logs', name], capture_output=True, timeout=10,
                                      env=self.environment)
                write_private(self.folder / (name + '.log'), logs.stdout + logs.stderr)
                subprocess.run(['docker', 'rm', '-f', name], capture_output=True, timeout=20,
                               env=self.environment, check=True)
                self.cleanup_report['containers_removed'].append(name)
            except (OSError, subprocess.SubprocessError, KeyError, ValueError, CheckError):
                self.cleanup_report['warnings'].append('Container removal was not confirmed: ' + name)
                print('Cleanup needs review for the disposable container: ' + name, flush=True)
        if not self.cleanup_report['warnings']:
            for name in reversed(self.images):
                try:
                    detail = self.inspect('image', name)
                    if detail.get('Config', {}).get('Labels', {}).get(LABEL) != self.token:
                        self.cleanup_report['warnings'].append('Image ownership did not match: ' + name)
                        continue
                    subprocess.run(['docker', 'image', 'rm', name], capture_output=True, timeout=30,
                                   env=self.environment, check=True)
                    self.cleanup_report['images_removed'].append(name)
                except (OSError, subprocess.SubprocessError, KeyError, ValueError):
                    self.cleanup_report['warnings'].append('Image removal was not confirmed: ' + name)
                    print('Cleanup needs review for the disposable image: ' + name, flush=True)
        return not self.cleanup_report['warnings']


def cleanup_finished():
    """Owner-run cleanup of terminal runs; incomplete runs are left untouched."""
    root = ROOT / '.deploy/qualifications'
    if not root.exists():
        print('No qualification runs to clean.')
        return
    if any(path.is_symlink() for path in (root, *root.parents)):
        raise CheckError('Cleanup refuses a qualification directory containing a symbolic link.')
    connection = Qualification(root)
    connected = False
    count = removed_bytes = removed_containers = removed_images = 0
    incomplete_cleanup = False
    for folder in sorted(root.iterdir()):
        if not re.fullmatch(r'node26-[a-z0-9_]+', folder.name):
            continue
        receipt = folder / 'result.json'
        if folder.is_symlink() or receipt.is_symlink():
            raise CheckError('Cleanup refuses a symbolic-link run or receipt.')
        if not folder.is_dir() or not receipt.is_file():
            continue
        report = json.loads(receipt.read_text())
        if (not isinstance(report, dict) or report.get('status') not in ('passed', 'failed')
                or report.get('source_revision') != REVISION
                or report.get('platform') != 'linux/amd64'
                or report.get('fixture_build_only') is not True):
            continue
        images = report.get('images', {})
        if not isinstance(images, dict):
            raise CheckError('A finished run has unrecognized image records.')
        token = None
        if images:
            tokens = set()
            if not isinstance(images, dict) or set(images) != {'tools', 'runtime', 'checker'}:
                raise CheckError('A finished run has unrecognized image records.')
            for role, name in images.items():
                if not isinstance(name, str):
                    raise CheckError('A finished run has an unsafe test image name.')
                match = re.fullmatch(r'codex-christi-qualification-' + role + r':([0-9a-f]{12})', name)
                if not match:
                    raise CheckError('A finished run has an unsafe test image name.')
                tokens.add(match.group(1))
            if len(tokens) != 1:
                raise CheckError('A finished run has conflicting ownership tokens.')
            token = tokens.pop()
        job = Qualification(folder)
        if token:
            if not connected:
                connection.select_local_docker()
                connected = True
            job.environment = dict(connection.environment)
            job.token = token
            label = LABEL + '=' + token
            def listed(kind, template):
                output = subprocess.check_output(['docker', kind, 'ls', '--all', '--filter',
                         'label=' + label, '--format', template], env=job.environment, timeout=20)
                return output.decode().splitlines()
            allowed = {prefix + token for prefix in ('codex-node26-tools-', 'codex-node26-app-',
                       'codex-postgres19-fixture-', 'codex-postgres19-check-')}
            containers = listed('container', '{{.Names}}')
            tagged = listed('image', '{{.Repository}}:{{.Tag}}')
            if not set(containers) <= allowed or not set(tagged) <= set(images.values()):
                raise CheckError('Cleanup found unexpected resources with this run label.')
            job.containers = containers
            job.images = tagged
        if job.cleanup():
            job.cleanup_report['files'] = discard_build_inputs(folder)
            removed_bytes += job.cleanup_report['files']['bytes_removed']
            count += 1
        else:
            incomplete_cleanup = True
        removed_containers += len(job.cleanup_report['containers_removed'])
        removed_images += len(job.cleanup_report['images_removed'])
        write_private(folder / 'cleanup.json', (json.dumps(job.cleanup_report, indent=2) + '\n').encode())
    print('Finished runs cleaned: ' + str(count) + '; reproducible files removed: '
          + str(round(removed_bytes / 1024 / 1024, 1)) + ' MiB')
    print('Owned test containers removed: ' + str(removed_containers)
          + '; test image tags removed: ' + str(removed_images))
    print('Incomplete runs, logs, results, retained build inputs, shared build cache and base images were kept.')
    if incomplete_cleanup:
        raise CheckError('Some test resources could not be removed; review their cleanup.json files.')


def qualify(folder, selected, postgres19=False):
    source = folder / 'source'
    job = Qualification(folder)
    report = {'source_revision': REVISION, 'node_version': NODE_VERSION, 'platform': 'linux/amd64',
              'fixture_build_only': True, 'neon_performance_tested': False}
    try:
        job.stage = 'Package verified source for Linux'
        print(job.stage + '...', flush=True)
        report['overlay_sha256'] = snapshot(source, selected)
        fixture = {
            'NODE_ENV': 'production', 'APP_REVISION': REVISION,
            'SESSION_SECRET': secrets.token_hex(32), 'ADMIN_SESSION_SECRET': secrets.token_hex(32),
            'DJANGO_INTERNAL_BASE_URL': 'http://127.0.0.1:9',
            'MERCHIZE_OFFLINE_CATALOG_DATABASE_URL': 'file:/app/data/db/shop/merchizeCatalog.db',
            'PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED': 'false',
            'PAYPAL_TX_LEDGER_ENABLE_CAPTURE_ROUTE_RUNNER': 'false',
            'MERCHIZE_FULFILLMENT_PUSH_ENABLED': 'false',
            'SHOP_OPS_ALLOW_LOCAL_PRODUCTION_MUTATIONS': 'false',
        }
        public = {'NEXT_PUBLIC_SITE_URL': 'https://codexchristi.org',
                  'NEXT_PUBLIC_SHOP_SITE_URL': 'https://codexchristi.shop',
                  'NEXT_PUBLIC_DJANGO_API_BASE_URL': 'http://127.0.0.1:9/api',
                  'NEXT_PUBLIC_PAYPAL_PAYMENT_MODE': 'sandbox',
                  'NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID': 'qualification-only-no-payments'}
        for name, values in (('fixture-runtime.env', fixture), ('fixture-public.env', public)):
            path = folder / name
            path.write_text(''.join(key + '=' + value + '\n' for key, value in values.items()))
            path.chmod(0o600)
        job.select_local_docker()
        job.run(['docker', 'info'], 'Check local Docker access', 20)
        node = job.pin(NODE_TAG, 'node')
        report['node_image'] = node
        images = {role: 'codex-christi-qualification-' + role + ':' + job.token
                  for role in ('tools', 'runtime', 'checker')}
        report['images'] = images
        def build(role, target, dockerfile):
            # Use the daemon selected above, even if the owner has another
            # buildx builder configured, and retain each result locally.
            job.run(['docker', 'build', '--builder', 'default', '--load',
                     '--platform', 'linux/amd64', '--file', dockerfile,
                     '--target', target, '--build-arg', 'NODE_IMAGE=' + node,
                     '--build-arg', 'APP_REVISION=' + REVISION, '--label', LABEL + '=' + job.token,
                     '--secret', 'id=production_env,src=' + str(folder / 'fixture-public.env'),
                     '--tag', images[role], '-'], 'Build Node 26 ' + role + ' image', 2400,
                    input_path=folder / 'source-context.tar')
            job.images.append(images[role])
        build('tools', 'qualification', 'Dockerfile.qualification')
        tools = 'codex-node26-tools-' + job.token
        # Keep this fixture container available for test execution and SQL export.
        job.containers.append(tools)
        job.run(['docker', 'run', '-d', '--platform', 'linux/amd64', '--network', 'none',
                 '--name', tools, '--label', LABEL + '=' + job.token,
                 '--env', 'CI=true', '--env', 'NEXT_TELEMETRY_DISABLED=1',
                 '--entrypoint', 'node', images['tools'], '-e', 'setInterval(()=>{},1000)'],
                'Start isolated Node 26 test tools', 60)
        job.run(['docker', 'exec', tools, 'node', '-e',
                 'if(process.versions.node!==' + json.dumps(NODE_VERSION) + ') process.exit(1)'],
                'Verify the actual Node patch version', 30)
        job.run(['docker', 'exec', tools, 'node', 'qualification/check-node-image-runtime.mjs', 'native'],
                'Check Linux SQLite, Argon2 and image encoders', 60)
        for name, paths in suites(source).items():
            # Preserve the release selection when suites also contain standalone
            # catalog proof checks or checkout-only address feedback.
            skip_section = {'checkout': '(?:Fulfillment operations|Address correction feedback)',
                            'storefront': 'Catalog generation proof'}.get(name)
            filters = ['--test-skip-pattern=^' + skip_section + '$'] if skip_section else []
            job.run(['docker', 'exec', tools, 'node', '--require', 'next/dist/server/node-environment',
                     '--conditions=react-server', '--import', 'tsx', '--test', *filters, *paths],
                    'Run Linux Node 26 ' + name + ' tests', 600)
        job.run(['docker', 'exec', tools, 'node', '--import', 'tsx', '--test',
                 'scripts/tests/check-production-datastores.test.mjs'], 'Check read-only datastore fixtures', 120)
        # Stop on a native or regression failure before spending time compiling
        # the standalone application. These builds reuse the tools-stage cache.
        build('runtime', 'runtime', 'Dockerfile')
        build('checker', 'datastore-check', 'Dockerfile')
        report['image_bytes'] = {role: job.inspect('image', name)['Size'] for role, name in images.items()}
        sql_files = {}
        for name, schema in SCHEMAS.items():
            destination = '/tmp/codex-fixture-' + name + '.sql'
            url = 'file::memory:' if name == 'catalog' else 'postgresql://fixture:fixture@127.0.0.1:5432/fixture'
            job.run(['docker', 'exec', '-e', 'CODEX_FIXTURE_DB_URL=' + url, tools, 'node',
                     'node_modules/prisma/build/index.js', 'migrate', 'diff', '--from-empty',
                     '--to-schema', schema, '--script', '--config', 'qualification/prisma-fixture.config.ts',
                     '--output', destination], 'Generate disposable ' + name + ' schema SQL', 60)
            sql_files[name] = folder / (name + '-fixture.sql')
            job.run(['docker', 'cp', tools + ':' + destination, str(sql_files[name])],
                    'Save disposable ' + name + ' schema SQL', 30)
        runtime = 'codex-node26-app-' + job.token
        job.containers.append(runtime)
        job.run(['docker', 'run', '-d', '--platform', 'linux/amd64', '--network', 'none',
                 '--name', runtime, '--label', LABEL + '=' + job.token,
                 '--env-file', str(folder / 'fixture-runtime.env'),
                 '--tmpfs', '/app/data:rw,nosuid,nodev,size=64m,uid=1000,gid=1000,mode=0700',
                 '--mount', 'type=bind,src=' + str(source / 'qualification/check-node-image-runtime.mjs') + ',dst=/checks/node-runtime.mjs,readonly',
                 '--mount', 'type=bind,src=' + str(sql_files['catalog']) + ',dst=/checks/catalog-schema.sql,readonly',
                 '--entrypoint', 'node', images['runtime'], '/checks/node-runtime.mjs', 'serve'],
                'Start isolated standalone application', 60)
        # Detached startup returns before Next.js is ready. Poll only the local
        # fixture readiness route before running the complete HTTP checks.
        job.run(['docker', 'exec', runtime, 'node', '--input-type=module', '-e',
                 "const deadline=Date.now()+60000;"
                 "while(Date.now()<deadline){try{"
                 "const r=await fetch('http://127.0.0.1:3000/api/health/ready',"
                 "{signal:AbortSignal.timeout(2000),redirect:'error'});"
                 "const b=await r.json();"
                 "if(r.status===200&&b.status==='ready'&&b.revision===process.env.APP_REVISION)process.exit(0);"
                 "}catch{}await new Promise(resolve=>setTimeout(resolve,1000));}process.exit(1);"],
                'Wait for standalone application readiness', 70)
        job.run(['docker', 'exec', runtime, 'node', '/checks/node-runtime.mjs', 'native'],
                'Check native libraries in the standalone runtime image', 60)
        job.run(['docker', 'exec', runtime, 'node', '/checks/node-runtime.mjs', 'http'],
                'Check standalone readiness, pages, assets and local image delivery', 100)
        report['node26_linux_compatibility'] = 'passed'
        if postgres19:
            pg_image = job.pin('postgres:19-alpine', 'postgres')
            report['postgres19_image'] = pg_image
            pg = 'codex-postgres19-fixture-' + job.token
            password = secrets.token_hex(24)
            job.owned_container(pg, pg_image, ['--network', 'none', '--env', 'POSTGRES_PASSWORD=' + password,
                '--tmpfs', '/var/lib/postgresql:rw,nosuid,nodev,size=512m'])
            job.run(['docker', 'exec', pg, 'sh', '-c',
                     'for attempt in $(seq 1 60); do pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1'],
                    'Wait for disposable PostgreSQL 19', 75)
            for name, database in [('admin', 'codex_test_admin_ops'), ('paypal', 'codex_test_paypal'),
                                   ('fulfillment', 'codex_test_fulfillment')]:
                job.run(['docker', 'exec', pg, 'createdb', '-U', 'postgres', database],
                        'Create disposable ' + name + ' database', 30)
                job.run(['docker', 'exec', '-i', pg, 'psql', '-U', 'postgres', '-d', database,
                         '-v', 'ON_ERROR_STOP=1'], 'Load disposable ' + name + ' schema', 60,
                        input_data=sql_files[name].read_bytes())
            probe = 'codex-postgres19-check-' + job.token
            job.containers.append(probe)
            job.run(['docker', 'run', '--platform', 'linux/amd64', '--network', 'container:' + pg,
                     '--name', probe, '--label', LABEL + '=' + job.token,
                     '--env', 'CODEX_TEST_DISPOSABLE_POSTGRES=1',
                     '--env', 'CODEX_TEST_POSTGRES_URL=postgresql://postgres:' + password + '@127.0.0.1:5432/codex_test_probe',
                     '--mount', 'type=bind,src=' + str(source / 'qualification/check-postgres19-compatibility.mjs') + ',dst=/app/scripts/tests/check-postgres19-compatibility.mjs,readonly',
                     '--entrypoint', 'node', images['checker'], '--import', 'tsx',
                     'scripts/tests/check-postgres19-compatibility.mjs'], 'Check all three Prisma clients on PostgreSQL 19', 120)
            report['postgres19_local_compatibility'] = 'passed'
        report['status'] = 'passed'
    except (OSError, ValueError, KeyError, tarfile.TarError, subprocess.SubprocessError, CheckError) as error:
        report.update(status='failed', failed_stage=job.stage,
                      error=str(error) if isinstance(error, CheckError) else type(error).__name__)
    finally:
        if job.cleanup():
            try:
                job.cleanup_report['files'] = discard_build_inputs(folder)
            except (OSError, CheckError) as error:
                job.cleanup_report['warnings'].append('Build inputs retained: ' + type(error).__name__)
        report['cleanup'] = job.cleanup_report
        report['steps'] = job.steps
        report['official_image_checks'] = job.image_checks
        write_private(folder / 'result.json', (json.dumps(report, indent=2) + '\n').encode())
    print('Private qualification result: ' + str(folder / 'result.json'))
    if report['status'] != 'passed':
        raise CheckError(report['error'])
    print('Linux/amd64 Node 26 build, native libraries, regression suites and HTTP checks=OK')
    if postgres19:
        print('PostgreSQL 19 disposable compatibility=OK; Neon performance was not tested')
    print('Verified Node image: ' + report['node_image'])
    print('Test images use synthetic build settings; production public settings need their normal release build.')
    print('Live environments, databases, VPS services, Git history and public traffic=unchanged')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Check source inputs without Docker or builds')
    parser.add_argument('--postgres19', action='store_true', help='Also check disposable local PostgreSQL 19 fixtures')
    parser.add_argument('--cleanup-finished', action='store_true', help='Remove owned test resources and bulk inputs from finished runs only')
    args = parser.parse_args()
    try:
        if args.cleanup_finished:
            if args.check or args.postgres19:
                raise CheckError('Run --cleanup-finished separately from qualification flags.')
            cleanup_finished()
            return
        selected = source_files()
        if args.check:
            print('Qualification source inputs=OK; baseline=' + REVISION + '; production schemas=4')
            print('Docker builds, network calls and database operations were not run.')
            return
        destination = ROOT / '.deploy/qualifications'
        destination.mkdir(mode=0o700, parents=True, exist_ok=True)
        folder = Path(tempfile.mkdtemp(prefix='node26-', dir=destination))
        qualify(folder, selected, args.postgres19)
    except (OSError, ValueError, subprocess.SubprocessError, CheckError) as error:
        print('Qualification stopped: ' + (str(error) if isinstance(error, CheckError) else type(error).__name__), file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
