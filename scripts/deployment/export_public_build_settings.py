"""Read only the approved public build settings from the retained VPS backup.

The owner wrapper transports the returned JSON into a private Mac file. This
module prints nothing, executes no command, writes no remote file and never
returns a server secret. Saved environment files are parsed as data.
"""

import hashlib
import json
import os
from pathlib import Path
import re
import stat


PROJECT = Path('/home/codex-christi')
ARCHIVE = PROJECT / 'backups/hetzner-migration-20261117/codex-christi-migration.6ZS09gVi'
EXPECTED_ENV = 'frontend/.env.production'
REVISION = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
NODE_IMAGE = ('node:26.13.1-bookworm-slim@sha256:'
              '5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1')
PUBLIC_KEYS = frozenset({
    'NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_SHOP_SITE_URL',
    'NEXT_PUBLIC_DJANGO_API_BASE_URL', 'NEXT_PUBLIC_PAYPAL_PAYMENT_MODE',
    'NEXT_PUBLIC_PAYPAL_LIVE_CLIENT_ID', 'NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID',
    'NEXT_PUBLIC_CART_KEY', 'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_ORG_TOKEN',
    'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_SHOP_TOKEN',
})
SERVER_PAYPAL_KEYS = frozenset({'PAYPAL_PAYMENT_MODE', 'PAYPAL_SANDBOX_CLIENT_ID', 'PAYPAL_LIVE_CLIENT_ID'})
APPROVED_URLS = {
    'NEXT_PUBLIC_SITE_URL': {'https://codexchristi.org', 'https://www.codexchristi.org'},
    'NEXT_PUBLIC_SHOP_SITE_URL': {'https://codexchristi.shop', 'https://www.codexchristi.shop'},
    'NEXT_PUBLIC_DJANGO_API_BASE_URL': {'https://codexchristi.org/api', 'https://codexchristi.org/api/v1',
                                       'https://www.codexchristi.org/api', 'https://www.codexchristi.org/api/v1'},
}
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


class ExportError(RuntimeError):
    """A fixed, redacted diagnostic; never include a saved environment value."""


def _plain_directory(path):
    try:
        return path.is_dir() and not path.is_symlink() and path.resolve(strict=True) == path
    except OSError:
        return False


def _identity(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns,
            info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode))


def _read_stable(path, limit=1_000_000, private=False, owner_uid=None):
    try:
        if not _plain_directory(path.parent):
            raise ExportError('A saved input directory is missing or redirected.')
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, 'rb') as source:
            before = os.fstat(source.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_size > limit:
                raise ExportError('A saved input has an unsupported type or size.')
            if owner_uid is not None and before.st_uid != owner_uid:
                raise ExportError('A saved input has unexpected ownership.')
            if private and stat.S_IMODE(before.st_mode) & 0o077:
                raise ExportError('A preflight receipt has broad file permissions.')
            data = source.read(limit + 1)
            after = os.fstat(source.fileno())
        current = path.lstat()
        if (len(data) > limit or _identity(before) != _identity(after)
                or _identity(after) != _identity(current) or not _plain_directory(path.parent)):
            raise ExportError('A saved input changed while it was being read.')
        return data, after
    except OSError:
        raise ExportError('A required saved input is unavailable or redirected.') from None


def _json_object(data):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ExportError('A preflight receipt has duplicate fields.')
            result[key] = value
        return result
    try:
        result = json.loads(data.decode('utf-8'), object_pairs_hook=unique)
    except (ValueError, UnicodeError):
        raise ExportError('A preflight receipt is not valid JSON.') from None
    if not isinstance(result, dict):
        raise ExportError('A preflight receipt has an unsupported structure.')
    return result


def _load_receipts(checkpoint):
    path = Path(checkpoint)
    if (path.parent != PROJECT / 'backups'
            or not re.fullmatch(r'frontend-proxy-pass2-preflight-[A-Za-z0-9_-]{6,80}', path.name)
            or not _plain_directory(PROJECT) or not _plain_directory(path.parent)
            or not _plain_directory(path)):
        raise ExportError('Use the exact successful private-install preflight checkpoint.')
    info = path.stat()
    owner_uid = PROJECT.stat().st_uid
    if info.st_uid != owner_uid or stat.S_IMODE(info.st_mode) != 0o700:
        raise ExportError('The private preflight checkpoint ownership or permissions changed.')
    report_bytes, _ = _read_stable(path / 'report.json', private=True, owner_uid=owner_uid)
    manifest_bytes, _ = _read_stable(path / 'input-manifest.json', private=True, owner_uid=owner_uid)
    report, manifest = _json_object(report_bytes), _json_object(manifest_bytes)
    if (report.get('status') != 'ready-for-build-preparation' or report.get('issues') != []
            or report.get('scope') != 'metadata-only' or report.get('checkpoint') != str(path)
            or report.get('source_revision') != REVISION or report.get('node_image') != NODE_IMAGE):
        raise ExportError('The selected checkpoint did not complete the approved private preflight.')
    if (set(manifest) != {'source_revision', 'node_image', 'qualification_sha256', 'files'}
            or manifest.get('source_revision') != REVISION or manifest.get('node_image') != NODE_IMAGE
            or not isinstance(manifest.get('qualification_sha256'), str)
            or not re.fullmatch(r'[a-f0-9]{64}', manifest['qualification_sha256'])
            or report.get('qualification_sha256') != manifest['qualification_sha256']
            or not isinstance(manifest.get('files'), dict) or set(manifest['files']) != MANIFEST_FILES
            or any(not isinstance(value, str) or not re.fullmatch(r'[a-f0-9]{64}', value)
                   for value in manifest['files'].values())):
        raise ExportError('The saved source, Node or configuration manifest is inconsistent.')
    candidates = report.get('saved_frontend_environment_candidates')
    if not isinstance(candidates, list) or any(not isinstance(item, dict) for item in candidates):
        raise ExportError('The saved frontend environment candidate needs review.')
    identified = [item for item in candidates if item.get('reviewed_public_keys')]
    if (len(identified) != 1 or identified[0].get('filename') != EXPECTED_ENV
            or identified[0].get('present') is not True or identified[0].get('regular') is not True
            or identified[0].get('symlink') is not False):
        raise ExportError('The checkpoint does not identify the expected unique frontend environment.')
    return path, manifest, identified[0], owner_uid, report_bytes, manifest_bytes


def _decode_value(raw):
    # Docker runtime exports normally contain literal KEY=value lines. Also
    # accept simple dotenv quotes; never expand interpolation or shell syntax.
    if len(raw) > 4096 or raw != raw.strip() or any(ord(char) < 32 or ord(char) == 127 for char in raw):
        raise ExportError('A selected build setting has an unsupported representation.')
    value = raw
    if raw.startswith("'"):
        if len(raw) < 2 or not raw.endswith("'") or "'" in raw[1:-1]:
            raise ExportError('A selected build setting has unsupported quoting.')
        value = raw[1:-1]
    elif raw.startswith('"'):
        try:
            value = json.loads(raw)
        except ValueError:
            raise ExportError('A selected build setting has unsupported quoting.') from None
        if not isinstance(value, str):
            raise ExportError('A selected build setting has unsupported quoting.')
    if ('$' in value or '`' in value
            or any(ord(char) < 32 or ord(char) == 127 for char in value)):
        raise ExportError('A selected build setting contains unsupported interpolation or controls.')
    return value


def _parse_environment(data):
    try:
        lines = data.decode('utf-8').splitlines()
    except UnicodeError:
        raise ExportError('The saved frontend environment has an unsupported encoding.') from None
    if len(lines) > 2048:
        raise ExportError('The saved frontend environment is unexpectedly large.')
    selected, keys = {}, set()
    for line in lines:
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        key, separator, raw = line.partition('=')
        key = key.removeprefix('export ').strip()
        if not separator or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key):
            raise ExportError('The saved frontend environment has an unsupported assignment.')
        keys.add(key)
        if key not in PUBLIC_KEYS | SERVER_PAYPAL_KEYS:
            continue
        if key in selected:
            raise ExportError('A selected build setting is defined more than once.')
        selected[key] = _decode_value(raw)
    return selected, keys


def _validate_public(selected):
    public = {key: selected[key] for key in sorted(PUBLIC_KEYS) if key in selected}
    for key, approved in APPROVED_URLS.items():
        if public.get(key, '').removesuffix('/') not in approved:
            raise ExportError('A saved public site or API URL differs from the approved domains/path.')
    mode = public.get('NEXT_PUBLIC_PAYPAL_PAYMENT_MODE')
    if mode not in {'sandbox', 'live'} or selected.get('PAYPAL_PAYMENT_MODE') != mode:
        raise ExportError('The saved browser and server payment modes are missing or inconsistent.')
    public_id = 'NEXT_PUBLIC_PAYPAL_' + mode.upper() + '_CLIENT_ID'
    server_id = 'PAYPAL_' + mode.upper() + '_CLIENT_ID'
    client_id = public.get(public_id, '')
    if (not re.fullmatch(r'[A-Za-z0-9_-]{1,512}', client_id)
            or selected.get(server_id) != client_id):
        raise ExportError('The saved public payment client ID is missing or inconsistent with its server configuration.')
    if not public.get('NEXT_PUBLIC_CART_KEY'):
        raise ExportError('The existing public cart setting is missing.')
    return public


def export_settings(checkpoint):
    """Return the nine-name allowlist only, bound to an unchanged ready receipt."""
    try:
        path, manifest, candidate, owner_uid, report_bytes, manifest_bytes = _load_receipts(checkpoint)
        if not _plain_directory(ARCHIVE) or not _plain_directory(ARCHIVE / 'frontend'):
            raise ExportError('The retained frontend archive is missing or redirected.')
        source = ARCHIVE / EXPECTED_ENV
        data, info = _read_stable(source)
        actual = {'bytes': info.st_size, 'modified_ns': info.st_mtime_ns, 'uid': info.st_uid,
                  'gid': info.st_gid, 'mode': oct(stat.S_IMODE(info.st_mode))}
        if any(candidate.get(key) != value for key, value in actual.items()):
            raise ExportError('The saved frontend environment changed after preflight.')
        for key, value in (('inode', info.st_ino), ('device', info.st_dev)):
            if key in candidate and candidate[key] != value:
                raise ExportError('The saved frontend environment identity changed after preflight.')
        selected, keys = _parse_environment(data)
        public = _validate_public(selected)
        recorded = candidate.get('reviewed_public_keys')
        if (not isinstance(recorded, list) or any(key not in PUBLIC_KEYS for key in recorded)
                or set(recorded) != set(public) or len(recorded) != len(set(recorded))
                or not isinstance(candidate.get('keys'), list) or set(candidate['keys']) != keys):
            raise ExportError('The saved build-setting names differ from the preflight receipt.')
        metadata = {
            'source_revision': REVISION, 'node_image': NODE_IMAGE,
            'qualification_sha256': manifest['qualification_sha256'],
            'checkpoint': str(path), 'source_environment': EXPECTED_ENV,
            'public_keys': sorted(public), 'public_setting_count': len(public),
            'payment_mode_matches': True, 'public_client_id_matches': True,
            'input_manifest': manifest, 'source_metadata': {**actual, 'inode': info.st_ino, 'device': info.st_dev},
            'report_sha256': hashlib.sha256(report_bytes).hexdigest(),
            'input_manifest_sha256': hashlib.sha256(manifest_bytes).hexdigest(),
            'environment_sha256': hashlib.sha256(data).hexdigest(),
            'public_settings_sha256': hashlib.sha256(json.dumps(public, sort_keys=True, separators=(',', ':')).encode()).hexdigest(),
        }
        return {'public': public, 'metadata': metadata}
    except ExportError:
        raise
    except (OSError, TypeError, ValueError, KeyError):
        raise ExportError('The saved public build settings could not be verified safely.') from None
