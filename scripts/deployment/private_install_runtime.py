"""Install the separate frontend/proxy/private edge without altering the backend."""

from contextlib import ExitStack, closing, contextmanager
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import shutil
import signal
import sqlite3
import stat
import subprocess
import tempfile
import time

import export_public_build_settings as exporter
import private_install_environment as runtime_environment
import private_install_probes as probes
import private_install_resources as resources
import release_archive


PROJECT = Path('/home/codex-christi')
ARCHIVE = PROJECT / 'backups/hetzner-migration-20261117/codex-christi-migration.6ZS09gVi'
NGINX_IMAGE = 'nginx@sha256:3bc3836dc0be3b811f238210360bf8e7ca8a2d0effdae46160bf1f3578710051'
CADDY_IMAGE = 'caddy@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0'
SOURCE_COMPOSE_SHA256 = 'af983de13e4a5bd40aa276be2c9fb7d829d283c1b456e8271edc68d46f8153f5'
LABEL = 'codex.christi.private-install'
DOCKER = ['docker', '--host', 'unix:///var/run/docker.sock']
ENVIRONMENT = {'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
               'HOME': '/root', 'LANG': 'C', 'LC_ALL': 'C',
               'COMPOSE_REMOVE_ORPHANS': 'false', 'COMPOSE_IGNORE_ORPHANS': 'true'}
GUARD = '''
(private_preview_access) {
    @preview_write not method GET HEAD
    respond @preview_write 405
    @preview_operations {
        path_regexp private_ops (?i)(^|/)(api|next-api|jobs|admin|internal|checkout[^/]*|cart|profile|login|signup|signin|sign-in|sign-up|account|auth|payment[^/]*|paypal|webhooks?|orders?[^/]*|fulfillment|cron|sync)(/|$)
        not path /next-api/health/ready /api/health/ready /api/v1/product/all-products
    }
    respond @preview_operations 404
}
'''


class InstallError(RuntimeError):
    """A fixed diagnostic with no environment values or response bodies."""


class InstallInterrupted(KeyboardInterrupt):
    pass


def notice(message):
    try:
        print(message, flush=True)
    except OSError:
        # A disconnected SSH terminal must not interrupt resource cleanup.
        pass


@contextmanager
def cancellation_signals():
    previous = {}
    def cancel(number, frame):
        raise InstallInterrupted()
    def keep_cleaning():
        for number in previous:
            signal.signal(number, lambda number, frame: None)
    try:
        for number in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            previous[number] = signal.signal(number, cancel)
        yield keep_cleaning
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)


def read_file(path, limit=2000000):
    path = Path(path)
    if any(parent.is_symlink() for parent in (path, *path.parents)):
        raise InstallError('An installation input contains a symbolic link.')
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as source:
        detail = os.fstat(source.fileno())
        if not stat.S_ISREG(detail.st_mode) or detail.st_size > limit:
            raise InstallError('An installation input has an unsupported type or size.')
        data = source.read(limit + 1)
    if len(data) > limit:
        raise InstallError('An installation input exceeds its size limit.')
    return data


def private_directory(path, owner):
    path = Path(path)
    if not path.is_absolute():
        raise InstallError('An installation directory must have an absolute path.')
    for parent in (path, *path.parents):
        try:
            detail = parent.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(detail.st_mode) or stat.S_ISLNK(detail.st_mode):
            raise InstallError('An installation directory contains a symbolic link or non-directory ancestor.')
    if not path.exists():
        private_directory(path.parent, owner)
        path.mkdir(mode=0o700)
        os.chown(path, owner.pw_uid, owner.pw_gid)
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode)
            or info.st_uid not in {0, owner.pw_uid} or stat.S_IMODE(info.st_mode) & 0o022):
        raise InstallError('An installation directory has unexpected ownership or permissions.')


def write_file(path, data, owner, *, executable=False, same_ok=False):
    path = Path(path)
    private_directory(path.parent, owner)
    if path.exists() or path.is_symlink():
        if same_ok and not path.is_symlink() and read_file(path) == data:
            return
        raise InstallError('An installation destination differs or already exists; it was preserved.')
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         0o700 if executable else 0o600)
    with os.fdopen(descriptor, 'wb') as output:
        os.fchown(output.fileno(), owner.pw_uid, owner.pw_gid)
        output.write(data)
        output.flush()
        os.fsync(output.fileno())


def write_report(path, value, owner):
    temporary = path.with_name(path.name + '.tmp-' + os.urandom(4).hex())
    write_file(temporary, (json.dumps(value, indent=2, sort_keys=True) + '\n').encode(), owner)
    os.replace(temporary, path)


class Context:
    def __init__(self, metadata, checkpoint, owner):
        self.metadata, self.token, self.owner = metadata, metadata['token'], owner
        self.checkpoint = self.checkpointPath = checkpoint
        self.frontend_dir = PROJECT / 'codexchristi'
        self.nginx_dir = PROJECT / 'codex-nginx'
        self.edge_dir = Path('/opt/jambo-codex-dev-edge')
        self.prior_journal = {}
        self.log = None
        self.phase = 'preflight'

    def run(self, arguments, timeout=60, capture=False, input=None):
        deadline = getattr(self, 'cleanup_deadline', None)
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise InstallError('Owned-container cleanup reached its time limit; retain the checkpoint for review.')
            timeout = min(timeout, remaining)
        with tempfile.TemporaryFile() as output:
            process = subprocess.Popen(arguments, stdin=subprocess.PIPE if input is not None else subprocess.DEVNULL,
                                       stdout=output, stderr=self.log, env=ENVIRONMENT)
            started = last_notice = time.monotonic()
            try:
                if input is not None:
                    process.stdin.write(input.encode() if isinstance(input, str) else input)
                    process.stdin.close()
                while True:
                    try:
                        code = process.wait(timeout=1)
                        break
                    except subprocess.TimeoutExpired:
                        now = time.monotonic()
                        if now - started >= timeout:
                            raise InstallError('The current installation command exceeded its time limit.')
                        if os.fstat(output.fileno()).st_size > 16000000:
                            raise InstallError('The current installation command exceeded its output limit.')
                        if now - last_notice >= 15:
                            notice('Private installation: ' + self.phase + ' is still running.')
                            last_notice = now
                if os.fstat(output.fileno()).st_size > 16000000:
                    raise InstallError('The current installation command exceeded its output limit.')
                output.seek(0)
                data = output.read(16000001)
                if not capture:
                    self.log.write(data)
                    self.log.flush()
                if code:
                    raise InstallError('The current installation command failed; details remain in the private log.')
                return data.decode()
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)

    def docker(self, arguments, timeout=60, capture=False):
        return self.run([*DOCKER, *arguments], timeout=timeout, capture=capture)

    def compose(self, role, arguments, *, capture=False, timeout=120):
        directory, compose = {
            'frontend': (self.frontend_dir, 'docker-compose.yml'),
            'nginx': (self.nginx_dir, 'docker-compose.yml'),
            'edge': (self.edge_dir, 'compose.yml'),
        }[role]
        project = {'frontend': 'codex-christi-frontend', 'nginx': 'codex-christi-proxy',
                   'edge': 'jambo-codex-dev-edge'}[role]
        return self.docker(['compose', '--project-name', project, '--project-directory', str(directory),
                            '--env-file', str(self.checkpoint / (role + '-deploy.env')),
                            '-f', str(directory / compose), '-f', str(self.checkpoint / (role + '-override.json')),
                            *arguments], timeout=timeout, capture=capture)


def validate_payload(payload):
    if (not isinstance(payload, dict) or set(payload) != {
            'metadata', 'manifest', 'export_metadata', 'files', 'portable_images'}):
        raise InstallError('The private installation package is incomplete.')
    metadata = release_archive.validate_metadata(payload['metadata'])
    manifest = payload['manifest']
    if (not isinstance(manifest, dict) or manifest.get('source_revision') != metadata['source_revision']
            or manifest.get('node_image') != metadata['node_image']
            or set(manifest.get('files', {})) != exporter.MANIFEST_FILES
            or not isinstance(payload['files'], dict) or set(payload['files']) != exporter.MANIFEST_FILES):
        raise InstallError('The reviewed deployment configuration manifest differs.')
    files = {}
    for name, item in payload['files'].items():
        if (not isinstance(item, dict) or set(item) != {'data', 'sha256'}
                or manifest['files'][name] != item['sha256']):
            raise InstallError('A deployment configuration checksum is inconsistent.')
        data = base64.b64decode(item['data'], validate=True)
        if (len(data) > 250000 or hashlib.sha256(data).hexdigest() != item['sha256']
                or (b'PRIVATE KEY' in data and b'-----BEGIN' in data)):
            raise InstallError('A deployment configuration input failed validation.')
        files[name] = data
    export = payload['export_metadata']
    if (not isinstance(export, dict) or not re.fullmatch(r'[a-f0-9]{64}', export.get('environment_sha256', ''))
            or export.get('source_environment') != 'frontend/.env.production'):
        raise InstallError('The saved environment identity from the real build is unavailable.')
    portable = payload['portable_images']
    if not isinstance(portable, dict) or set(portable) != {'runtime', 'checker'}:
        raise InstallError('The transferred portable image identities are missing.')
    for role, identity in portable.items():
        if (not isinstance(identity, dict) or set(identity) != {'manifest_digest', 'config_digest'}
                or any(not re.fullmatch(r'sha256:[a-f0-9]{64}', value) for value in identity.values())
                or metadata['images'][role]['id'] not in identity.values()):
            raise InstallError('A portable image identity differs from the built release.')
    return metadata, files


def imported_pair(ctx):
    directory = PROJECT / 'backups' / ('frontend-release-prepared-' + ctx.token)
    saved = json.loads(read_file(directory / 'metadata.json'))
    if saved != ctx.metadata:
        raise InstallError('The imported release metadata differs from this installation.')
    report = json.loads(read_file(directory / 'imported-release.json'))
    if (report.get('status') != 'imported' or report.get('token') != ctx.token
            or report.get('source_package_sha256') != ctx.metadata['source_package_sha256']
            or report.get('archive') != ctx.metadata['archive']
            or report.get('portable_images') != ctx.portable_images):
        raise InstallError('The successful VPS image-import receipt is missing or inconsistent.')
    for role, expected in ctx.metadata['images'].items():
        detail = json.loads(ctx.docker(['image', 'inspect', expected['reference']], capture=True))
        if not isinstance(detail, list) or len(detail) != 1:
            raise InstallError('An imported frontend image cannot be inspected.')
        identifier = release_archive.verify_loaded_image(detail[0], role, ctx.metadata, report['portable_images'])
        if report['images'][role]['id'] != identifier:
            raise InstallError('An imported frontend image changed after verification.')
    return report['images']


def validate_preflight_binding(payload):
    proof = payload['export_metadata']
    checkpoint = proof.get('checkpoint', '')
    if not isinstance(checkpoint, str) or not re.fullmatch(
            r'/home/codex-christi/backups/frontend-proxy-pass2-preflight-[A-Za-z0-9_-]{6,80}', checkpoint):
        raise InstallError('The reviewed preflight checkpoint identity is invalid.')
    manifest = read_file(Path(checkpoint) / 'input-manifest.json')
    report = read_file(Path(checkpoint) / 'report.json')
    if (hashlib.sha256(manifest).hexdigest() != proof.get('input_manifest_sha256')
            or hashlib.sha256(report).hexdigest() != proof.get('report_sha256')
            or json.loads(manifest) != payload['manifest']
            or json.loads(report).get('status') != 'ready-for-build-preparation'):
        raise InstallError('The installation configuration differs from the preflight used by the built release.')


def diagnose(payload):
    """Inspect only the failed environment boundary; write nothing on the VPS."""
    metadata, _ = validate_payload(payload)
    if os.geteuid() != 0:
        raise InstallError('Run the saved-settings diagnostic through the owner SSH and sudo wrapper.')
    validate_preflight_binding(payload)
    data = runtime_environment._read_source(ARCHIVE / 'frontend/.env.production')
    if hashlib.sha256(data).hexdigest() != payload['export_metadata']['environment_sha256']:
        raise InstallError('The saved frontend environment differs from the built release.')
    source_environment_proof(payload['export_metadata'])
    result = runtime_environment.diagnose_environment(data, exporter, metadata['public_settings_sha256'])
    return {'status': 'environment-diagnostic', 'token': metadata['token'],
            'source_environment_unchanged': True, 'services_changed': False,
            'source_format': 'compose-dotenv', 'source_consumer_verified': True,
            'diagnostic': result}


def verify_proxy_image(ctx, reference):
    template = '{"id":{{json .Id}},"os":{{json .Os}},"arch":{{json .Architecture}},"digests":{{json .RepoDigests}}}'
    detail = json.loads(ctx.docker(['image', 'inspect', '--format', template, reference], capture=True))
    if (detail.get('os') != 'linux' or detail.get('arch') != 'amd64'
            or not re.fullmatch(r'sha256:[a-f0-9]{64}', detail.get('id', ''))
            or not any(item in {reference, 'docker.io/library/' + reference}
                       for item in (detail.get('digests') or []))):
        raise InstallError('A previously validated official proxy image is missing or has a different identity.')


def stage_files(ctx, files):
    roots = {'frontend': ctx.frontend_dir, 'nginx': ctx.nginx_dir, 'edge': ctx.edge_dir}
    for name, data in files.items():
        role, relative = name.split('/', 1)
        if PurePosixPath(relative).is_absolute() or '..' in PurePosixPath(relative).parts:
            raise InstallError('A deployment configuration path is invalid.')
        write_file(roots[role] / relative, data, ctx.owner,
                   executable=relative.endswith('.sh') or relative.endswith('.py'), same_ok=True)
    # These new deployment directories are not Git checkouts yet. Protect private
    # inputs before later repository adoption; never replace an existing policy.
    for directory in (ctx.frontend_dir, ctx.nginx_dir):
        ignore = directory / '.gitignore'
        required = {'.env', '.env.*', '.deploy/', 'private/'}
        if ignore.exists():
            if not required <= set(read_file(ignore).decode().splitlines()):
                raise InstallError('An existing repository ignore policy needs review before private inputs are installed.')
        else:
            write_file(ignore, ('# Private deployment inputs; review during repository adoption.\n'
                                + '\n'.join(sorted(required)) + '\n').encode(), ctx.owner)
    base = files['edge/config/Caddyfile.private'].decode()
    if base.count('    tls internal') != 2:
        raise InstallError('The private Caddy configuration has an unexpected site layout.')
    if base.count('(private_forwarding) {') != 1:
        raise InstallError('The private Caddy forwarding layout is unexpected.')
    guarded = base.replace('(private_forwarding) {', GUARD + '\n(private_forwarding) {', 1)
    guarded = guarded.replace('    tls internal', '    import private_preview_access\n    tls internal')
    write_file(ctx.edge_dir / 'private/Caddyfile.preview', guarded.encode(), ctx.owner, same_ok=True)


def stage_tls(ctx):
    for name in ('cloudflare.cert.pem', 'cloudflare.key.pem',
                 'codex_shop/cloudflare.cert.pem', 'codex_shop/cloudflare.key.pem'):
        data = read_file(ARCHIVE / 'nginx/certs' / name, 128000)
        kind = b'PRIVATE KEY' if name.endswith('key.pem') else b'CERTIFICATE'
        if b'-----BEGIN ' not in data or kind not in data:
            raise InstallError('An archived TLS input has an unexpected format.')
        for directory in (ctx.nginx_dir, ctx.edge_dir):
            write_file(directory / 'private/certs' / name, data, ctx.owner, same_ok=True)
    for prefix in ('', 'codex_shop/'):
        certificate = ctx.nginx_dir / 'private/certs' / (prefix + 'cloudflare.cert.pem')
        key = ctx.nginx_dir / 'private/certs' / (prefix + 'cloudflare.key.pem')
        domain = 'codexchristi.shop' if prefix else 'codexchristi.org'
        ctx.run(['openssl', 'x509', '-in', str(certificate), '-noout', '-checkend', '3600'], capture=True)
        for host in (domain, 'www.' + domain):
            checked = ctx.run(['openssl', 'x509', '-in', str(certificate), '-noout', '-checkhost', host], capture=True)
            if 'does match certificate' not in checked:
                raise InstallError('An archived TLS certificate does not cover an expected hostname.')
        public = ctx.run(['openssl', 'x509', '-in', str(certificate), '-noout', '-pubkey'], capture=True)
        private_public = ctx.run(['openssl', 'pkey', '-in', str(key), '-pubout'], capture=True)
        if public.strip() != private_public.strip():
            raise InstallError('An archived TLS certificate does not match its private key.')


def checkpoint_catalog(ctx, baseline):
    """Copy a quiescent DB and companions first; SQLite opens only that copy."""
    source = Path(baseline['catalog_file']['path'])
    snapshot = Path(tempfile.mkdtemp(prefix='catalog-snapshot-', dir=ctx.checkpoint))
    os.chown(snapshot, ctx.owner.pw_uid, ctx.owner.pw_gid)
    paths = [source, source.with_name(source.name + '-wal'), source.with_name(source.name + '-shm')]
    def identities():
        result = {}
        for path in paths:
            if path.exists() or path.is_symlink():
                data = read_file(path, 256000000)
                info = path.lstat()
                result[path.name] = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns,
                                     hashlib.sha256(data).hexdigest())
        return result
    before = identities()
    for path in paths:
        if path.name in before:
            write_file(snapshot / path.name, read_file(path, 256000000), ctx.owner)
    if identities() != before:
        raise InstallError('The frontend catalog changed during its checkpoint; all source files were preserved.')
    destination = snapshot / 'catalog-checkpoint.db'
    with closing(sqlite3.connect((snapshot / source.name).as_uri() + '?mode=ro', uri=True)) as database:
        if database.execute('PRAGMA quick_check').fetchone() != ('ok',):
            raise InstallError('The copied frontend catalog did not pass its integrity check.')
        with closing(sqlite3.connect(destination)) as output:
            database.backup(output)
        counts = {table: database.execute('SELECT count(*) FROM "' + table + '"').fetchone()[0]
                  for table in ('Product', 'Variant')}
    os.chmod(destination, 0o600)
    os.chown(destination, ctx.owner.pw_uid, ctx.owner.pw_gid)
    return {'directory': str(snapshot), 'checkpoint': str(destination), 'counts': counts,
            'sha256': hashlib.sha256(read_file(destination, 256000000)).hexdigest()}


def compose_inputs(ctx, images):
    labels = {LABEL: ctx.token}
    definitions = {
        'frontend': {'services': {'app': {'labels': labels}, 'datastore-check': {'labels': labels}},
                     'networks': {'frontend-egress': {'labels': labels}},
                     'volumes': {'next_image_cache': {'labels': labels}}},
        'nginx': {'services': {'nginx': {'labels': labels}},
                  'volumes': {'nginx_cache': {'labels': labels}, 'storefront_cache': {'labels': labels}}},
        'edge': {'services': {'caddy': {'labels': labels,
                    'command': ['caddy', 'run', '--config', '/etc/caddy-preview/Caddyfile', '--adapter', 'caddyfile'],
                    'volumes': [{'type': 'bind', 'source': str(ctx.edge_dir / 'private/Caddyfile.preview'),
                                 'target': '/etc/caddy-preview/Caddyfile', 'read_only': True,
                                 'bind': {'create_host_path': False}}]}},
                 'volumes': {'caddy_data': {'labels': labels}, 'caddy_config': {'labels': labels}}},
    }
    values = {
        'frontend': {'DEPLOY_IMAGE': images['runtime']['id'], 'DATASTORE_CHECK_IMAGE': images['checker']['id'],
                     'RUNTIME_ENV_FILE': str(ctx.frontend_dir / '.env.production')},
        'nginx': {'NGINX_IMAGE': NGINX_IMAGE, 'CODEX_TLS_DIR': str(ctx.nginx_dir / 'private/certs')},
        'edge': {'CADDY_IMAGE': CADDY_IMAGE, 'CODEX_TLS_DIR': str(ctx.edge_dir / 'private/certs')},
    }
    for role in definitions:
        write_file(ctx.checkpoint / (role + '-override.json'),
                   (json.dumps(definitions[role], sort_keys=True, indent=2) + '\n').encode(), ctx.owner, same_ok=True)
        write_file(ctx.checkpoint / (role + '-deploy.env'),
                   ''.join(key + '=' + value + '\n' for key, value in values[role].items()).encode(), ctx.owner, same_ok=True)
    for role, directory in (('nginx', ctx.nginx_dir), ('edge', ctx.edge_dir)):
        write_file(directory / '.env',
                   ''.join(key + '=' + value + '\n' for key, value in values[role].items()).encode(), ctx.owner, same_ok=True)
    instructions = (
        '# Private preview installation\n\n'
        'The running preview uses each separate deployment directory plus the\n'
        'matching *-override.json and *-deploy.env files in this checkpoint.\n'
        'The edge override selects private/Caddyfile.preview, which blocks\n'
        'checkout, account, payment and job routes during GET-only integration.\n'
        'Only localhost:8443 is published. The base public profile is inactive.\n\n'
        'These directories contain reviewed deployment files, not complete Git\n'
        'checkouts. Application source comes from the verified image. Review\n'
        'and adopt each Git repository before enabling ordinary release scripts\n'
        'or workflows. Pass 3 replaces the private edge profile deliberately.\n'
    )
    write_file(ctx.checkpoint / 'PRIVATE_PREVIEW.md', instructions.encode(), ctx.owner, same_ok=True)


def compose_rendering_mode(ctx):
    cached = getattr(ctx, '_compose_rendering_mode', None)
    if cached in {'literal', 'dollar-escaped'}:
        return cached
    calibration = {'services': {'render-check': {
        'image': ctx.metadata['images']['runtime']['reference'],
        'environment': runtime_environment.COMPOSE_CALIBRATION_ENVIRONMENT}}}
    path = ctx.checkpoint / 'compose-rendering-check.json'
    empty = ctx.checkpoint / 'compose-rendering-empty.env'
    write_file(path, (json.dumps(calibration, sort_keys=True) + '\n').encode(), ctx.owner, same_ok=True)
    write_file(empty, b'', ctx.owner, same_ok=True)
    document = json.loads(ctx.docker(['compose', '--project-name', 'codex-christi-env-check',
                                      '--project-directory', str(ctx.checkpoint), '--env-file', str(empty),
                                      '-f', str(path), 'config', '--format', 'json'], capture=True))
    mode = runtime_environment.detect_compose_rendering(document['services']['render-check']['environment'])
    ctx._compose_rendering_mode = mode
    return mode


def source_environment_proof(export_metadata):
    """Bind the copied env file to its verified original Compose consumer."""
    data = read_file(ARCHIVE / 'frontend/docker-compose.yml')
    if hashlib.sha256(data).hexdigest() != SOURCE_COMPOSE_SHA256:
        raise InstallError('The archived frontend Compose consumer differs from the verified deployed version.')
    return {'schema': 1, 'kind': 'compose-env-file', 'format': 'dotenv',
            'source_revision': release_archive.REVISION,
            'compose_path': 'frontend/docker-compose.yml', 'compose_sha256': SOURCE_COMPOSE_SHA256,
            'service': 'app', 'env_file_path': '.env.production',
            'environment_path': 'frontend/.env.production',
            'environment_sha256': export_metadata['environment_sha256']}


def resolve_source_dotenv(ctx, data, rendering_mode):
    """Use only Compose's config parser; never create/run the historical app."""
    token = os.urandom(4).hex()
    source = ctx.checkpoint / ('source-dotenv-' + token + '.env')
    compose = ctx.checkpoint / ('source-dotenv-' + token + '.json')
    empty = ctx.checkpoint / 'compose-rendering-empty.env'
    write_file(source, data, ctx.owner)
    write_file(empty, b'', ctx.owner, same_ok=True)
    model = {'services': {'source-settings': {
        'image': ctx.metadata['images']['runtime']['reference'],
        'env_file': [{'path': str(source), 'required': True}]}}}
    write_file(compose, (json.dumps(model, sort_keys=True) + '\n').encode(), ctx.owner)
    document = json.loads(ctx.docker(['compose', '--project-name', 'codex-christi-source-env-check',
                                      '--project-directory', str(ctx.checkpoint), '--env-file', str(empty),
                                      '-f', str(compose), 'config', '--format', 'json'], capture=True))
    return runtime_environment.normalize_compose_environment(
        document['services']['source-settings']['environment'], rendering_mode)


def validate_compose(ctx, intended):
    rendering = compose_rendering_mode(ctx)
    for role in ('frontend', 'nginx', 'edge'):
        document = json.loads(ctx.compose(role, ['--profile', 'verify', 'config', '--format', 'json'], capture=True))
        services = document.get('services', {})
        expected = {'frontend': {'app', 'datastore-check'}, 'nginx': {'nginx'}, 'edge': {'caddy'}}[role]
        if set(services) != expected:
            raise InstallError('The resolved Compose services differ from the private installation.')
        for name, service in services.items():
            if service.get('labels', {}).get(LABEL) != ctx.token:
                raise InstallError('An installation service is missing its ownership label.')
            if role != 'edge' and service.get('ports'):
                raise InstallError('A private application or proxy would publish a host port.')
        if role == 'frontend':
            runtime_environment.verify_compose_environment(services['app'].get('environment'), intended, rendering)
            runtime_environment.verify_compose_environment(services['datastore-check'].get('environment'), intended, rendering)
        if role == 'edge':
            ports = services['caddy'].get('ports')
            if (not isinstance(ports, list) or len(ports) != 1
                    or ports[0].get('host_ip') != '127.0.0.1' or str(ports[0].get('published')) != '8443'
                    or int(ports[0].get('target', 0)) != 443):
                raise InstallError('The Caddy preview would publish an unexpected host port.')


def record_ready(ctx, images):
    deploy = ctx.frontend_dir / '.deploy'
    private_directory(deploy, ctx.owner)
    release = ('DEPLOY_REVISION=' + ctx.metadata['source_revision'] + '\nDEPLOY_IMAGE=' + images['runtime']['id']
               + '\nDATASTORE_CHECK_IMAGE=' + images['checker']['id'] + '\n').encode()
    write_file(deploy / 'current.env', release, ctx.owner, same_ok=True)
    write_file(deploy / 'current-compose.yml', read_file(ctx.frontend_dir / 'docker-compose.yml'), ctx.owner, same_ok=True)
    write_file(deploy / 'current-runtime.env', read_file(ctx.frontend_dir / '.env.production'), ctx.owner, same_ok=True)


def run(payload):
    metadata, files = validate_payload(payload)
    if os.geteuid() != 0:
        raise InstallError('Run the private installation through the owner SSH and sudo wrapper.')
    os.umask(0o077)
    owner = pwd.getpwnam('codex-christi')
    if Path(owner.pw_dir) != PROJECT:
        raise InstallError('The project account home differs from the agreed installation directory.')
    checkpoint = PROJECT / 'backups' / ('frontend-private-install-' + metadata['token'])
    private_directory(checkpoint, owner)
    ctx = Context(metadata, checkpoint, owner)
    ctx.portable_images = payload['portable_images']
    notice('Private installation checkpoint: ' + str(checkpoint))
    result = {'status': 'preparing', 'token': ctx.token, 'checkpoint': str(checkpoint),
              'source_revision': metadata['source_revision'], 'source_package_sha256': metadata['source_package_sha256'],
              'public_traffic_changed': False, 'backend_changed': False, 'git_changed': False,
              'configuration_sha256': payload['manifest']['files'],
              'source_kind': 'deployed-baseline-with-reviewed-deployment-overlays'}
    report_path = checkpoint / 'installation-report.json'
    with ExitStack() as stack:
        keep_cleaning = stack.enter_context(cancellation_signals())
        lock_path = PROJECT / '.codex-christi-release.lock'
        descriptor = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        lock_info = os.fstat(descriptor)
        if (not stat.S_ISREG(lock_info.st_mode) or lock_info.st_nlink != 1
                or lock_info.st_uid not in {0, owner.pw_uid} or stat.S_IMODE(lock_info.st_mode) & 0o022):
            os.close(descriptor)
            raise InstallError('The shared project release lock has an unexpected ownership, type or permissions.')
        lock = stack.enter_context(os.fdopen(descriptor, 'wb'))
        os.fchown(lock.fileno(), owner.pw_uid, owner.pw_gid)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InstallError('Another Codex Christi frontend or proxy operation holds the shared lock.') from None
        if report_path.exists():
            prior = json.loads(read_file(report_path))
            if (prior.get('token') != ctx.token or prior.get('source_package_sha256') != metadata['source_package_sha256']):
                raise InstallError('An existing installation checkpoint belongs to another source package.')
            if prior.get('status') == 'ready':
                notice('Private installation already has a successful receipt; no services were changed.')
                return prior
        journal_path = checkpoint / 'resources-journal.json'
        if journal_path.exists():
            ctx.prior_journal = json.loads(read_file(journal_path))
        log_path = checkpoint / 'installation.log'
        if not log_path.exists():
            write_file(log_path, b'', owner)
        log_descriptor = os.open(log_path, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW)
        log_info = os.fstat(log_descriptor)
        if (not stat.S_ISREG(log_info.st_mode) or log_info.st_nlink != 1
                or stat.S_IMODE(log_info.st_mode) != 0o600 or log_info.st_uid not in {0, owner.pw_uid}):
            os.close(log_descriptor)
            raise InstallError('The retained installation log has unexpected ownership, permissions or type.')
        ctx.log = stack.enter_context(os.fdopen(log_descriptor, 'ab', buffering=0))
        baseline = journal = None
        try:
            ctx.phase = 'verifying existing resources'
            notice('Checking the imported release, current backend, catalog and unused private service names...')
            images = imported_pair(ctx)
            validate_preflight_binding(payload)
            verify_proxy_image(ctx, NGINX_IMAGE)
            verify_proxy_image(ctx, CADDY_IMAGE)
            baseline = resources.inventory(ctx)
            write_report(checkpoint / 'backend-and-resource-baseline.json', baseline, owner)
            ctx.phase = 'preparing separate private configuration'
            stage_files(ctx, files)
            stage_tls(ctx)
            source_proof = source_environment_proof(payload['export_metadata'])
            rendering = compose_rendering_mode(ctx)
            candidate = checkpoint / ('runtime-candidate-' + os.urandom(4).hex() + '.env')
            intended, env_summary = runtime_environment.prepare_environment(
                ARCHIVE / 'frontend/.env.production', candidate,
                payload['export_metadata'], metadata['public_settings_sha256'], exporter=exporter,
                expected_revision=metadata['source_revision'], owner_uid=owner.pw_uid, owner_gid=owner.pw_gid,
                source_proof=source_proof,
                compose_decoder=lambda data: resolve_source_dotenv(ctx, data, rendering))
            write_file(ctx.frontend_dir / '.env.production', read_file(candidate), owner, same_ok=True)
            result['runtime_environment'] = env_summary
            compose_inputs(ctx, images)
            validate_compose(ctx, intended)
            ctx.phase = 'checkpointing the frontend catalog'
            notice('Checkpointing the frontend SQLite catalog; backend PostgreSQL stays as it is...')
            result['catalog_checkpoint'] = checkpoint_catalog(ctx, baseline)
            journal = resources.prepare_resources(ctx, baseline)
            ctx.phase = 'starting the private frontend'
            notice('Starting Next.js privately and waiting for catalog readiness...')
            ctx.compose('frontend', ['up', '-d', '--no-deps', '--no-build', '--pull', 'never',
                                      '--wait', '--wait-timeout', '120', 'app'], timeout=150)
            resources.capture_created(ctx, journal)
            actual = json.loads(ctx.docker(['container', 'inspect', '--format', '{{json .Config.Env}}',
                                           'codex-christi-next'], capture=True))
            runtime_environment.verify_environment(actual, intended)
            ctx.phase = 'checking existing datastores read-only'
            notice('Checking the existing catalog and three Neon databases read-only; no migrations...')
            ctx.compose('frontend', ['--profile', 'verify', 'run', '--rm', '--no-deps', '--name',
                                      'codex-christi-datastore-check-' + ctx.token, 'datastore-check'], timeout=100)
            resources.capture_created(ctx, journal)
            ctx.phase = 'starting the private HTTPS entrance'
            notice('Starting private Caddy, then Nginx with their own configurations...')
            ctx.compose('edge', ['up', '-d', '--no-deps', '--no-build', '--pull', 'never', 'caddy'], timeout=90)
            resources.capture_created(ctx, journal)
            ctx.docker(['exec', 'jambo-codex-dev-edge', 'caddy', 'validate', '--config',
                        '/etc/caddy-preview/Caddyfile', '--adapter', 'caddyfile'], timeout=30)
            ctx.compose('nginx', ['up', '-d', '--no-deps', '--no-build', '--pull', 'never',
                                   '--wait', '--wait-timeout', '90', 'nginx'], timeout=120)
            resources.capture_created(ctx, journal)
            ctx.phase = 'checking complete private HTTPS routes'
            result['checks'] = probes.run_checks(ctx, metadata['source_revision'])
            resources.assert_backend_unchanged(ctx, baseline)
            record_ready(ctx, images)
            result.update(status='ready', images=images, private_port='127.0.0.1:8443',
                          backend_changed=False, checkout_and_jobs='blocked-in-private-preview',
                          automatic_workflows='not-activated-by-this-installation',
                          git_review='required-before-automatic-deployment')
            write_report(report_path, result, owner)
            notice('Private frontend, Nginx and shared Caddy=ready; full HTTPS checks=OK.')
            notice('Backend services and PostgreSQL=unchanged; public DNS and traffic=unchanged.')
            notice('Private installation receipt: ' + str(report_path))
            return result
        except BaseException as error:
            keep_cleaning()
            ctx.cleanup_deadline = time.monotonic() + 180
            try:
                if journal is not None:
                    result['cleanup_warnings'] = resources.cleanup(ctx, journal)
                elif journal_path.exists():
                    result['cleanup_warnings'] = resources.cleanup(ctx, json.loads(read_file(journal_path)))
            except Exception:
                result['cleanup_warnings'] = ['Owned preview-container cleanup needs private review.']
            if baseline is not None:
                try:
                    resources.assert_backend_unchanged(ctx, baseline)
                except Exception:
                    result['backend_review_required'] = True
            result.update(status='failed', failed_phase=ctx.phase, error_type=type(error).__name__)
            write_report(report_path, result, owner)
            notice('Private installation stopped; newly owned preview containers were checked for cleanup.')
            notice('Private diagnostic log: ' + str(log_path))
            raise
