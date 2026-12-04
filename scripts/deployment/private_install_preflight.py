"""Record the current Leaseweb installation before preparing the private frontend.

This module runs only when the owner invokes its Mac wrapper. It reads local
Docker metadata and retained file metadata; it never starts, stops, pulls,
builds, migrates or queries a database. Only a new private receipt is written.
"""

from datetime import datetime, timezone
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import stat
import subprocess
import sys
import tempfile


PROJECT = Path('/home/codex-christi')
ARCHIVE = PROJECT / 'backups/hetzner-migration-20261117/codex-christi-migration.6ZS09gVi'
REVISION = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
NODE_IMAGE = ('node:26.13.1-bookworm-slim@sha256:'
              '5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1')
ARCHIVED_NEXT = 'codex-christi-next:hetzner-c5be77ce861c'
ARCHIVED_NEXT_ID = 'sha256:c9f9cc2359ad8fb3735e04bd7a8fc5390a20b6135a77c322dec8a63bb1223aea'
PG_VOLUME = 'codex-christi-postgres-rehearsal-data'
CATALOG_VOLUME = 'codex-christi-next-data'
PUBLIC_KEYS = frozenset({
    'NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_SHOP_SITE_URL',
    'NEXT_PUBLIC_DJANGO_API_BASE_URL', 'NEXT_PUBLIC_PAYPAL_PAYMENT_MODE',
    'NEXT_PUBLIC_PAYPAL_LIVE_CLIENT_ID', 'NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID',
    'NEXT_PUBLIC_CART_KEY', 'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_ORG_TOKEN',
    'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_SHOP_TOKEN',
})
MANIFEST_FILES = frozenset({
    'frontend/Dockerfile', 'frontend/.dockerignore', 'frontend/docker-compose.yml',
    'frontend/scripts/check-deployment-health.mjs', 'frontend/scripts/check-production-datastores.mjs',
    'frontend/scripts/tests/check-production-datastores.test.mjs', 'frontend/devScripts/production.sh',
    'nginx/docker-compose.yml', 'nginx/nginx/production.conf', 'nginx/devScripts/reload.sh',
    'nginx/devScripts/verify-configuration.py', 'nginx/devScripts/smoke.py',
    'nginx/devScripts/production.sh', 'nginx/README.md',
    'edge/.gitignore', 'edge/.env.example', 'edge/README.md', 'edge/compose.yml',
    'edge/compose.public.yml', 'edge/versions.env', 'edge/config/Caddyfile.private',
    'edge/config/Caddyfile.production',
})
ENVIRONMENT = {'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
               'HOME': '/root', 'LANG': 'C', 'LC_ALL': 'C'}
DOCKER = ['docker', '--host', 'unix:///var/run/docker.sock']

# Deliberately omit Config.Env, command arguments and health-check output.
CONTAINER_FORMAT = (
    '{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Image}},'
    '"state":{"running":{{json .State.Running}},"paused":{{json .State.Paused}},'
    '"restarting":{{json .State.Restarting}},"status":{{json .State.Status}},'
    '"health":{{with (index .State "Health")}}{{json (index . "Status")}}{{else}}null{{end}}},'
    '"owner":{{with (index .Config "Labels")}}'
    '{"project":{{json (index . "com.docker.compose.project")}},'
    '"service":{{json (index . "com.docker.compose.service")}},'
    '"working_directory":{{json (index . "com.docker.compose.project.working_dir")}},'
    '"config_files":{{json (index . "com.docker.compose.project.config_files")}}}'
    '{{else}}{"project":null,"service":null,"working_directory":null,"config_files":null}{{end}},'
    '"port_bindings":{{json .HostConfig.PortBindings}},'
    '"restart_policy":{{json .HostConfig.RestartPolicy.Name}},'
    '"networks":{{json .NetworkSettings.Networks}},"mounts":{{json .Mounts}}}'
)


class PreflightError(RuntimeError):
    """A fixed diagnostic that is safe to print."""


class MetadataReadError(PreflightError):
    def __init__(self, category, exit_code=None):
        self.category = category
        self.exit_code = exit_code
        super().__init__('A metadata read failed: ' + category + '.')


def _read_step(report, label, read):
    """Keep completed results and report the exact failed read without raw output."""
    try:
        return read()
    except (OSError, KeyError, TypeError, ValueError, PreflightError) as error:
        category = error.category if isinstance(error, MetadataReadError) else 'invalid-metadata'
        code = error.exit_code if isinstance(error, MetadataReadError) else None
        report.setdefault('metadata_failures', []).append({
            'check': label, 'category': category, 'exit_code': code,
            'error_type': type(error).__name__})
        report['issues'].append('Metadata check failed: ' + label + ' (' + category
                                + (', exit ' + str(code) if code is not None else '') + ').')
        return None


def validate_package(package):
    if (not isinstance(package, dict)
            or set(package) != {'source_revision', 'node_image', 'qualification_sha256', 'files'}
            or package['source_revision'] != REVISION or package['node_image'] != NODE_IMAGE
            or not isinstance(package['qualification_sha256'], str)
            or not re.fullmatch(r'[a-f0-9]{64}', package['qualification_sha256'])):
        raise PreflightError('The reviewed source or Node qualification manifest is invalid.')
    files = package['files']
    if not isinstance(files, dict) or set(files) != MANIFEST_FILES:
        raise PreflightError('The reviewed configuration manifest is incomplete.')
    for name, digest in files.items():
        if not isinstance(name, str) or not isinstance(digest, str):
            raise PreflightError('A configuration manifest entry is invalid.')
        path = PurePosixPath(name)
        if (len(name) > 240 or path.as_posix() != name or path.is_absolute()
                or len(path.parts) < 2 or path.parts[0] not in {'frontend', 'nginx', 'edge'}
                or any(part in {'..', '.', '.git', '.deploy', 'private', 'certs', 'backups'} for part in path.parts)
                or (name != 'edge/.env.example' and any(part.startswith('.env') for part in path.parts))
                or not re.fullmatch(r'[A-Za-z0-9_./-]+', name)
                or not re.fullmatch(r'[a-f0-9]{64}', digest)):
            raise PreflightError('A configuration manifest path or checksum is invalid.')
    return package


def _command(arguments, timeout=20):
    try:
        result = subprocess.run(arguments, capture_output=True, text=True, timeout=timeout,
                                env=ENVIRONMENT, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired as error:
        raise MetadataReadError('timeout') from error
    except (OSError, subprocess.SubprocessError) as error:
        raise MetadataReadError('unavailable-command') from error
    if result.returncode:
        diagnostic = result.stderr.lower()
        category = 'command-error'
        for label, phrases in (
            ('template-error', ('template parsing error', 'template:', 'map has no entry', 'error calling index')),
            ('resource-missing', ('no such container', 'no such object', 'no such image', 'no such volume')),
            ('permission-error', ('permission denied',)),
            ('docker-unavailable', ('cannot connect', 'connection refused', 'error during connect')),
        ):
            if any(phrase in diagnostic for phrase in phrases):
                category = label
                break
        raise MetadataReadError(category, result.returncode)
    if len(result.stdout) > 2_000_000:
        raise MetadataReadError('oversized-output')
    return result.stdout


def _docker(arguments):
    return _command([*DOCKER, *arguments])


def _json_docker(arguments):
    try:
        return json.loads(_docker(arguments))
    except (TypeError, ValueError) as error:
        raise MetadataReadError('invalid-json') from error


def _metadata(path):
    """Return names/ownership only, never file contents or symlink targets."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return {'present': False}
    return {'present': True, 'regular': stat.S_ISREG(info.st_mode),
            'directory': stat.S_ISDIR(info.st_mode), 'symlink': stat.S_ISLNK(info.st_mode),
            'uid': info.st_uid, 'gid': info.st_gid, 'mode': oct(stat.S_IMODE(info.st_mode)),
            'bytes': info.st_size, 'modified_ns': info.st_mtime_ns}


def _plain_directory(path):
    return path.is_dir() and not path.is_symlink() and path.resolve() == path


def _read_regular(path, limit=1_000_000):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise PreflightError('A retained metadata input has an unsupported type or size.')
        data = source.read(limit + 1)
    if len(data) > limit:
        raise PreflightError('A retained metadata input is unexpectedly large.')
    return data


def _container(name):
    detail = _json_docker(['container', 'inspect', '--format', CONTAINER_FORMAT, name])
    if not isinstance(detail, dict) or not re.fullmatch(r'[a-f0-9]{64}', detail.get('id', '')):
        raise PreflightError('A container has unexpected identity metadata.')
    # Do not retain arbitrary network/volume driver settings in the receipt.
    detail['networks'] = {
        key: {'aliases': value.get('Aliases') or []}
        for key, value in (detail.get('networks') or {}).items()
    }
    detail['mounts'] = [
        {key: value.get(key) for key in ('Type', 'Name', 'Source', 'Destination', 'RW')}
        for value in detail.get('mounts') or []
    ]
    return detail


def _inventory_docker(report):
    report['backend'] = {}
    output = _read_step(report, 'list containers', lambda: _docker(
        ['ps', '-a', '--no-trunc', '--format', '{{.Names}}']))
    if output is None:
        return
    identifiers = output.splitlines()
    if len(identifiers) > 500 or any(not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', name) for name in identifiers):
        raise PreflightError('The Docker container inventory needs review.')
    names = set(identifiers)
    backend = report['backend']
    for name, service in [('codex-christi-django', 'codex_web'), ('codex-christi-postgres', 'codex_db')]:
        if name not in names:
            report['issues'].append('An expected private backend service is missing: ' + name)
            continue
        detail = _read_step(report, 'inspect ' + name, lambda: _container(name))
        if detail is None:
            continue
        backend[name] = detail
        owner, state = detail['owner'], detail['state']
        if (owner.get('project') != 'codex-christi-backend' or owner.get('service') != service
                or owner.get('working_directory') != str(PROJECT / 'codex_christi_backend')
                or owner.get('config_files') != str(PROJECT / 'codex_christi_backend/docker-compose.yml')):
            report['issues'].append('The backend repository ownership needs review: ' + name)
        if (not state.get('running') or state.get('paused') or state.get('restarting')
                or state.get('health') != 'healthy' or detail.get('port_bindings')
                or set(detail['networks']) != {'codex-christi-network'}):
            report['issues'].append('The backend health, private ports or network needs review: ' + name)
    postgres = backend.get('codex-christi-postgres')
    if postgres:
        mounts = [item for item in postgres['mounts'] if item.get('Destination') == '/var/lib/postgresql/data']
        if (len(mounts) != 1 or mounts[0].get('Type') != 'volume'
                or mounts[0].get('Name') != PG_VOLUME or mounts[0].get('RW') is not True):
            report['issues'].append('The backend PostgreSQL data-volume contract needs review.')
    output = _read_step(report, 'list PostgreSQL volume attachments', lambda: _docker(
        ['ps', '-a', '-q', '--no-trunc', '--filter', 'volume=' + PG_VOLUME]))
    users = output.splitlines() if output is not None else []
    if len(users) > 100 or any(not re.fullmatch(r'[a-f0-9]{64}', value) for value in users):
        raise PreflightError('The PostgreSQL volume attachments need review.')
    volume_users = []
    attachments_complete = output is not None
    for index, value in enumerate(users, start=1):
        item = _read_step(report, 'inspect PostgreSQL volume attachment ' + str(index),
                          lambda: _container(value))
        if item is not None:
            volume_users.append(item)
        else:
            attachments_complete = False
    report['postgres_volume_users'] = [
        {'id': item['id'], 'name': item.get('name'), 'state': item['state'],
         'restart_policy': item.get('restart_policy')}
        for item in volume_users
    ]
    running = [item for item in volume_users if item['state'].get('running')
               or item['state'].get('paused') or item['state'].get('restarting')]
    if attachments_complete and postgres and (len(running) != 1 or running[0]['id'] != postgres['id']):
        report['issues'].append('The restored PostgreSQL volume does not have exactly the expected running owner.')
    if attachments_complete and postgres and any(
            item['id'] != postgres['id'] and item.get('restart_policy') not in ('no', '') for item in volume_users):
        report['issues'].append('A retained database-volume user still has automatic restart enabled.')
    prospective = {}
    for name in ('codex-christi-next', 'codex-christi-nginx', 'jambo-codex-dev-edge'):
        prospective[name] = (_read_step(report, 'inspect ' + name, lambda: _container(name))
                             if name in names else {'present': False})
        if name in names:
            report['issues'].append('An intended private-install container already exists: ' + name)
    report['prospective_containers'] = prospective
    report['networks'] = {}
    output = _read_step(report, 'list networks', lambda: _docker(['network', 'ls', '--format', '{{.Name}}']))
    network_names = set(output.splitlines()) if output is not None else set()
    for name in ('codex-christi-network', 'codex-christi-ingress-network', 'codex-christi-frontend-egress'):
        if output is None:
            report['networks'][name] = {'inspection_failed': True}
            continue
        if name not in network_names:
            report['networks'][name] = {'present': False}
            if name == 'codex-christi-network':
                report['issues'].append('The existing private application network is missing.')
            continue
        detail = _read_step(report, 'inspect network ' + name, lambda: _json_docker(
            ['network', 'inspect', '--format',
             '{"name":{{json .Name}},"driver":{{json .Driver}},"internal":{{json .Internal}}}', name]))
        if detail is None:
            continue
        report['networks'][name] = detail
        if detail.get('driver') != 'bridge' or detail.get('internal') != (name == 'codex-christi-network'):
            report['issues'].append('A named network has an unexpected routing contract: ' + name)
    image = _read_step(report, 'inspect archived frontend image', lambda: _json_docker(
        ['image', 'inspect', '--format',
         '{"id":{{json .Id}},"os":{{json .Os}},"architecture":{{json .Architecture}}}', ARCHIVED_NEXT]))
    report['archived_frontend_image'] = image
    if image is not None and image != {'id': ARCHIVED_NEXT_ID, 'os': 'linux', 'architecture': 'amd64'}:
        report['issues'].append('The archived frontend image no longer matches its verified identity/platform.')
    volume = _read_step(report, 'inspect frontend catalog volume', lambda: _json_docker(['volume', 'inspect', '--format',
                          '{"name":{{json .Name}},"driver":{{json .Driver}},"mountpoint":{{json .Mountpoint}},'
                          '"custom_options":{{if (index . "Options")}}true{{else}}false{{end}},'
                          '{{with (index . "Labels")}}"project":{{json (index . "codex.project")}},'
                          '"purpose":{{json (index . "codex.purpose")}}'
                          '{{else}}"project":null,"purpose":null{{end}}}', CATALOG_VOLUME]))
    report['catalog_volume'] = volume
    if volume is None:
        return
    if (volume.get('name') != CATALOG_VOLUME or volume.get('driver') != 'local'
            or volume.get('custom_options') or volume.get('project') != 'codex-christi'
            or volume.get('purpose') != 'next-data'):
        report['issues'].append('The restored frontend catalog volume ownership/storage needs review.')
    mountpoint = Path(volume.get('mountpoint', ''))
    if not mountpoint.is_absolute() or not _plain_directory(mountpoint):
        report['issues'].append('The catalog volume storage path is missing or redirected.')
    else:
        path = mountpoint / 'db/shop/merchizeCatalog.db'
        info = _metadata(path) if _plain_directory(path.parent) else {'present': False, 'redirected_parent': True}
        report['catalog_file'] = info
        if (not info.get('regular') or info.get('symlink') or info.get('bytes', 0) <= 0
                or info.get('uid') != 1000 or info.get('gid') != 1000):
            report['issues'].append('The restored frontend catalog file metadata needs review.')
    output = _read_step(report, 'list frontend catalog attachments', lambda: _docker(
        ['ps', '-a', '-q', '--no-trunc', '--filter', 'volume=' + CATALOG_VOLUME]))
    report['catalog_attached_container_ids'] = output.splitlines() if output is not None else []


def _saved_environment_candidates(report):
    candidates = []
    report['saved_frontend_files'] = []
    for directory in (ARCHIVE / 'frontend', ARCHIVE):
        if not _plain_directory(directory):
            report['issues'].append('A retained frontend backup directory is missing or redirected.')
            continue
        entries = sorted(directory.iterdir())
        if len(entries) > 100:
            raise PreflightError('A retained frontend directory has unexpectedly many entries.')
        for path in entries:
            name = path.name.lower()
            if not re.fullmatch(r'[A-Za-z0-9_.-]+', path.name):
                continue
            if directory == ARCHIVE:
                if ('env' not in name or any(word in name for word in ('django', 'backend', 'postgres'))
                        or not (name.startswith('.env') or 'frontend' in name or 'next' in name)):
                    continue
                # The frontend directory is inventoried separately, not treated as a file.
                if name == 'frontend' and path.is_dir() and not path.is_symlink():
                    continue
            else:
                report['saved_frontend_files'].append('frontend/' + path.name)
                if 'env' not in name:
                    continue
            relative = path.relative_to(ARCHIVE).as_posix()
            item = {'filename': relative, **_metadata(path)}
            candidates.append(item)
            if not item.get('regular') or item.get('symlink'):
                report['issues'].append('A saved frontend environment candidate has an unsupported file type.')
                continue
            try:
                text = _read_regular(path).decode('utf-8')
            except (OSError, UnicodeError, PreflightError):
                report['issues'].append('A saved frontend environment candidate could not be inspected safely.')
                continue
            # Inspect names only; values are neither retained nor printed/exported.
            keys = set()
            for line in text.splitlines():
                key, separator, _ = line.partition('=')
                key = key.removeprefix('export ').strip()
                if separator and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key):
                    keys.add(key)
            item['keys'] = sorted(keys)
            item['reviewed_public_keys'] = sorted(keys & PUBLIC_KEYS)
    report['saved_frontend_environment_candidates'] = candidates
    identified = [item for item in candidates if item.get('reviewed_public_keys')]
    if len(identified) != 1:
        report['issues'].append('The original saved frontend environment is missing or ambiguous; no filename was assumed.')


def _listeners(report):
    ports = set()
    for line in _command(['ss', '-H', '-ltn']).splitlines():
        fields = line.split()
        if len(fields) < 5 or not fields[3].rsplit(':', 1)[-1].isdigit():
            raise PreflightError('The local listener inventory needs review.')
        ports.add(int(fields[3].rsplit(':', 1)[-1]))
    report['selected_tcp_listeners'] = {str(port): port in ports for port in (80, 443, 8443)}
    if 8443 in ports:
        report['issues'].append('The intended private preview TCP port 8443 is already occupied.')


def _certificates(report):
    directory = ARCHIVE / 'nginx/certs'
    result = {}
    for name in ('cloudflare.cert.pem', 'cloudflare.key.pem',
                 'codex_shop/cloudflare.cert.pem', 'codex_shop/cloudflare.key.pem'):
        path = directory / name
        info = _metadata(path)
        result[name] = info
        if (not _plain_directory(path.parent) or not info.get('regular') or info.get('symlink')):
            report['issues'].append('An archived TLS input is missing or redirected: ' + name)
            continue
        if name.endswith('key.pem'):
            info['private_permissions'] = ('restrict-private-copy-before-startup'
                                           if stat.S_IMODE(path.stat().st_mode) & 0o077 else 'restricted')
            continue
        try:
            # Public certificate inspection only: private keys are never read.
            _read_regular(path, 128_000)
            output = _command(['openssl', 'x509', '-in', str(path), '-noout', '-enddate',
                               '-ext', 'subjectAltName'])
            date = re.search(r'^notAfter=([^\r\n]{1,80})$', output, re.M)
            expires = datetime.strptime(date.group(1), '%b %d %H:%M:%S %Y %Z').replace(tzinfo=timezone.utc)
            domains = sorted(set(re.findall(r'DNS:([A-Za-z0-9*.-]+)', output)))
            info.update(expires_utc=expires.isoformat(), domains=domains)
            domain = 'codexchristi.shop' if name.startswith('codex_shop/') else 'codexchristi.org'
            www_covered = 'www.' + domain in domains or '*.' + domain in domains
            if expires <= datetime.now(timezone.utc) or domain not in domains or not www_covered:
                report['issues'].append('An archived public certificate expiry/domain needs review: ' + name)
        except (OSError, AttributeError, ValueError, PreflightError):
            report['issues'].append('An archived public certificate could not be inspected: ' + name)
    report['archived_certificates'] = result


def _write_private(path, value, owner):
    encoded = (json.dumps(value, indent=2, sort_keys=True) + '\n').encode()
    if len(encoded) > 500_000:
        raise PreflightError('The preflight receipt is unexpectedly large.')
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'wb') as output:
        os.fchown(output.fileno(), owner.pw_uid, owner.pw_gid)
        output.write(encoded)


def run(package):
    """Write an owner-readable receipt and print only a fixed, redacted summary."""
    validate_package(package)
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise PreflightError('Run this preflight through the owner wrapper on the Leaseweb VPS.')
    backups = PROJECT / 'backups'
    if not _plain_directory(PROJECT) or not _plain_directory(backups):
        raise PreflightError('The existing private project/backup directory is missing or redirected.')
    owner = pwd.getpwnam('codex-christi')
    directory = Path(tempfile.mkdtemp(prefix='frontend-proxy-pass2-preflight-', dir=backups))
    os.chmod(directory, 0o700)
    os.chown(directory, owner.pw_uid, owner.pw_gid)
    report = {'scope': 'metadata-only', 'source_revision': REVISION, 'node_image': NODE_IMAGE,
              'qualification_sha256': package['qualification_sha256'], 'checkpoint': str(directory),
              'issues': [], 'database_contents_read': False, 'services_changed': False,
              'public_settings_exported': False}
    print('Reading current private backend, frontend and proxy metadata...', flush=True)
    _write_private(directory / 'input-manifest.json', package, owner)
    try:
        paths = {'backend_repository': PROJECT / 'codex_christi_backend',
                 'frontend_repository': PROJECT / 'codexchristi',
                 'nginx_repository': PROJECT / 'codex-nginx',
                 'edge_repository': Path('/opt/jambo-codex-dev-edge'), 'retained_archive': ARCHIVE}
        report['paths'] = {key: {'path': str(path), **_metadata(path)} for key, path in paths.items()}
        if not _plain_directory(paths['backend_repository']):
            report['issues'].append('The canonical backend repository directory is missing or redirected.')
        for key in ('frontend_repository', 'nginx_repository', 'edge_repository'):
            if report['paths'][key]['present'] and not _plain_directory(paths[key]):
                report['issues'].append('An intended repository path has an unexpected type or redirection: ' + key)
        if not _plain_directory(ARCHIVE):
            report['issues'].append('The retained migration archive is missing or redirected.')
        for action in (_inventory_docker, _listeners, _saved_environment_candidates, _certificates):
            try:
                action(report)
            except (OSError, KeyError, TypeError, ValueError, PreflightError):
                report['issues'].append('A bounded metadata inspection needs private review: ' + action.__name__.lstrip('_'))
    finally:
        report['status'] = 'needs-review' if report['issues'] else 'ready-for-build-preparation'
        _write_private(directory / 'report.json', report, owner)
    print('Private-install inventory=' + report['status'], flush=True)
    for name in ('codex-christi-django', 'codex-christi-postgres'):
        state = report.get('backend', {}).get(name, {}).get('state', {})
        health = state.get('health')
        if health not in {'healthy', 'unhealthy', 'starting'}:
            health = 'unknown'
        running = 'yes' if state.get('running') is True else 'no' if state.get('running') is False else 'not checked'
        print(name + ': running=' + running
              + '; health=' + health, flush=True)
    catalog = report.get('catalog_file', {})
    catalog_ready = (catalog.get('regular') and not catalog.get('symlink')
                     and catalog.get('bytes', 0) > 0 and catalog.get('uid') == 1000
                     and catalog.get('gid') == 1000)
    print('Catalog file metadata=' + ('not checked' if 'catalog_file' not in report else
                                     'ready' if catalog_ready else
                                     'needs-review' if catalog.get('present') else 'missing'), flush=True)
    candidates = report.get('saved_frontend_environment_candidates', [])
    if not candidates:
        print('Saved frontend environment candidates=none identified', flush=True)
    for item in candidates:
        keys = item.get('reviewed_public_keys', [])
        print('Saved environment candidate: ' + item['filename'] + '; reviewed public keys='
              + str(len(keys)) + ('; names=' + ', '.join(keys) if keys else ''), flush=True)
    print('Review items=' + str(len(report['issues'])), flush=True)
    for issue in report['issues']:
        print('Review: ' + issue, flush=True)
    print('Private checkpoint: ' + str(directory), flush=True)
    print('Backend services, databases, Docker resources, public ports and DNS=unchanged', flush=True)
    print('Public build-setting names inspected; values were not printed or exported.', flush=True)
    return report
