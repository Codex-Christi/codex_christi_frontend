"""Prepare the private frontend environment as data, without executing it.

The caller keeps the returned application values in memory. Only names, counts
and checksums belong in operator receipts. No function prints or runs commands.
"""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
from urllib.parse import urlsplit


REVISION = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
EXPECTED_ENVIRONMENT = 'frontend/.env.production'
SOURCE_COMPOSE_SHA256 = 'af983de13e4a5bd40aa276be2c9fb7d829d283c1b456e8271edc68d46f8153f5'
MAX_FILE = 2 * 1024 * 1024
MAX_VALUE = 128 * 1024
IMAGE_OWNED_KEYS = frozenset({
    'PATH', 'HOME', 'USER', 'LOGNAME', 'PWD', 'SHLVL', '_',
    'NODE_VERSION', 'YARN_VERSION', 'NODE_ENV', 'NEXT_TELEMETRY_DISABLED',
    'PORT', 'HOSTNAME', 'APP_REVISION', 'DEPLOYMENT_VERSION', 'NODE_OPTIONS',
})
PRIVATE_OVERRIDES = {
    'MERCHIZE_OFFLINE_CATALOG_DATABASE_URL': 'file:/app/data/db/shop/merchizeCatalog.db',
    'PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED': 'false',
    'PAYPAL_TX_LEDGER_ENABLE_CAPTURE_ROUTE_RUNNER': 'false',
    'MERCHIZE_FULFILLMENT_PUSH_ENABLED': 'false',
    'SHOP_OPS_ALLOW_LOCAL_PRODUCTION_MUTATIONS': 'false',
    'APP_REVISION': REVISION,
    'NODE_OPTIONS': '--max-old-space-size=512',
}
COMPOSE_CALIBRATION_ENVIRONMENT = {
    'CODEX_DOLLAR_SENTINEL': '$$',
    'CODEX_DOUBLE_DOLLAR_SENTINEL': '$$$$',
    'CODEX_PLAIN_SENTINEL': 'codex-compose-render-check',
}
PROTECTED_DUPLICATE_KEYS = frozenset({
    'NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_SHOP_SITE_URL', 'NEXT_PUBLIC_DJANGO_API_BASE_URL',
    'NEXT_PUBLIC_PAYPAL_PAYMENT_MODE', 'NEXT_PUBLIC_PAYPAL_LIVE_CLIENT_ID',
    'NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID', 'NEXT_PUBLIC_CART_KEY',
    'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_ORG_TOKEN',
    'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_SHOP_TOKEN',
    'PAYPAL_PAYMENT_MODE', 'PAYPAL_SANDBOX_CLIENT_ID', 'PAYPAL_LIVE_CLIENT_ID',
})
REPLACED_DUPLICATE_KEYS = IMAGE_OWNED_KEYS | frozenset(PRIVATE_OVERRIDES) | {'DJANGO_INTERNAL_BASE_URL'}


class EnvironmentError(RuntimeError):
    """A fixed diagnostic which never includes a saved application value."""


class DuplicateEnvironmentError(EnvironmentError):
    """A duplicate that no alternative parser is allowed to hide."""


def _invalid():
    raise EnvironmentError('The saved frontend environment has an unsupported or ambiguous representation.')


def _key(value):
    return isinstance(value, str) and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,255}', value) is not None


def _hash(value):
    return isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value) is not None


def _value(value):
    if (not isinstance(value, str) or len(value) > MAX_VALUE
            or any((ord(char) < 32 and char not in '\n\r\t') or ord(char) == 127 for char in value)):
        _invalid()
    try:
        value.encode('utf-8')
    except UnicodeError:
        _invalid()
    return value


def _assignment(result, representations, key, value, representation):
    if key in result:
        if key in PROTECTED_DUPLICATE_KEYS:
            raise DuplicateEnvironmentError('A protected public or payment setting is repeated; the saved file was preserved.')
        if key not in REPLACED_DUPLICATE_KEYS and representations[key] != representation:
            raise DuplicateEnvironmentError('The saved file contains conflicting repeated application settings; original values were preserved.')
    elif len(result) >= 2048:
        _invalid()
    # Repeated image-owned/private-override values are discarded or replaced by
    # _intended_environment. Every other accepted repeat has identical literal
    # representation, so no first-versus-last credential choice is made here.
    result[key] = _value(value)
    representations[key] = representation


def _reject_external_interpolation(value):
    index = 0
    while index < len(value):
        if value[index] != '$':
            index += 1
            continue
        if index + 1 < len(value) and value[index + 1] == '$':
            index += 2
            continue
        if index + 1 < len(value) and (value[index + 1] == '{'
                                       or value[index + 1].isalnum() or value[index + 1] == '_'):
            raise EnvironmentError('The saved dotenv file depends on unsupported external interpolation.')
        index += 1


def _parse_dotenv(data, *, audit_interpolation=False):
    """Decode strict dotenv quotes and literal runtime-export assignments.

    Unquoted values are literal, including dollar signs, hashes and backticks.
    Their leading/trailing whitespace is refused rather than guessed. Double
    quotes use JSON escapes; single quotes are literal and may span lines.
    """
    if not isinstance(data, bytes) or len(data) > MAX_FILE:
        _invalid()
    try:
        text = data.decode('utf-8').replace('\r\n', '\n')
    except UnicodeError:
        _invalid()
    if '\0' in text or '\r' in text:
        _invalid()
    lines = text.split('\n')
    if len(lines) > 4096:
        _invalid()
    result, representations, index = {}, {}, 0
    while index < len(lines):
        line = lines[index]
        index += 1
        if not line.strip() or line.lstrip(' \t').startswith('#'):
            continue
        match = re.fullmatch(r'[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{0,255})[ \t]*=(.*)', line)
        if not match:
            _invalid()
        key, raw = match.groups()
        if raw.startswith(('"', "'")):
            quote, closing = raw[0], None
            while closing is None:
                cursor = 1
                while cursor < len(raw):
                    if quote == '"' and raw[cursor] == '\\':
                        if cursor + 1 < len(raw) and raw[cursor + 1] == '\n':
                            _invalid()
                        cursor += 2
                        continue
                    if raw[cursor] == quote:
                        closing = cursor
                        break
                    cursor += 1
                if closing is None:
                    if index >= len(lines) or len(raw) > MAX_VALUE:
                        _invalid()
                    raw += '\n' + lines[index]
                    index += 1
            trailing = raw[closing + 1:].lstrip(' \t')
            if trailing and not trailing.startswith('#'):
                _invalid()
            literal = raw[:closing + 1]
            representation = literal
            if quote == "'":
                value = literal[1:-1]
            else:
                if audit_interpolation:
                    _reject_external_interpolation(literal[1:-1])
                try:
                    value = json.loads(literal.replace('\n', '\\n').replace('\t', '\\t'))
                except (ValueError, UnicodeError):
                    _invalid()
        else:
            if raw != raw.strip(' \t'):
                _invalid()
            value = raw
            representation = raw
            if audit_interpolation:
                _reject_external_interpolation(raw)
        _assignment(result, representations, key, value, representation)
    return result


def parse_environment(data):
    """Decode strict dotenv values without selecting an unproven file format."""
    return _parse_dotenv(data)


def parse_raw_environment(data):
    """Read a captured Docker KEY=value export without interpreting its values."""
    if not isinstance(data, bytes) or len(data) > MAX_FILE:
        _invalid()
    try:
        text = data.decode('utf-8')
    except UnicodeError:
        _invalid()
    if '\0' in text or '\r' in text:
        _invalid()
    lines = text.split('\n')
    if len(lines) > 4096:
        _invalid()
    result, representations = {}, {}
    for line in lines:
        if not line or line.startswith('#'):
            continue
        key, separator, value = line.partition('=')
        if not separator or not _key(key):
            _invalid()
        _assignment(result, representations, key, value, value)
    return result


def serialize_environment(environment):
    """Encode ordinary Compose dotenv values without interpolation or sourcing."""
    if not isinstance(environment, dict) or len(environment) > 2048:
        _invalid()
    lines = []
    for key, value in sorted(environment.items()):
        if not _key(key):
            _invalid()
        value = _value(value)
        encoded = (value.replace('\\', '\\\\').replace('"', '\\"').replace('$', '$$')
                   .replace('\n', '\\n').replace('\r', '\\r').replace('\t', '\\t'))
        lines.append(key + '="' + encoded + '"\n')
    data = ''.join(lines).encode('utf-8')
    if len(data) > MAX_FILE:
        _invalid()
    return data


def _identity(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns,
            info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode), info.st_nlink)


def _read_source(path):
    path = Path(path)
    try:
        if any(part.is_symlink() for part in (path, *path.parents)):
            raise EnvironmentError('The saved environment path contains a symbolic link.')
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, 'rb') as source:
            before = os.fstat(source.fileno())
            if (not stat.S_ISREG(before.st_mode) or before.st_size > MAX_FILE
                    or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) & 0o077):
                raise EnvironmentError('The saved environment is not a private regular file.')
            data = source.read(MAX_FILE + 1)
            after = os.fstat(source.fileno())
        if (len(data) > MAX_FILE or _identity(before) != _identity(after)
                or _identity(after) != _identity(path.lstat())):
            raise EnvironmentError('The saved environment changed while it was being read.')
        return data
    except OSError:
        raise EnvironmentError('The saved environment could not be read safely.') from None


def _write_new(path, data, owner_uid, owner_gid):
    path = Path(path)
    created = False
    try:
        if (not path.parent.is_dir()
                or any(part.is_symlink() for part in (path, *path.parents))):
            raise EnvironmentError('The private runtime environment destination is unavailable or redirected.')
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        created = True
        with os.fdopen(descriptor, 'wb') as output:
            os.fchmod(output.fileno(), 0o600)
            if owner_uid is not None:
                os.fchown(output.fileno(), owner_uid, owner_gid)
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
    except OSError:
        if created:
            path.unlink(missing_ok=True)
        raise EnvironmentError('The new private runtime environment could not be written safely.') from None


def _intended_environment(original, public):
    intended = {key: value for key, value in original.items() if key not in IMAGE_OWNED_KEYS}
    overrides = dict(PRIVATE_OVERRIDES)
    overrides['DJANGO_INTERNAL_BASE_URL'] = (
        'http://codex-christi-django:80'
        + urlsplit(public['NEXT_PUBLIC_DJANGO_API_BASE_URL']).path)
    intended.update(overrides)
    return intended, overrides


def _decode_verified_environment(data, exporter, public_settings_sha256):
    candidates = []
    for encoding, parser in (('dotenv', parse_environment), ('raw-docker-export', parse_raw_environment)):
        try:
            original = parser(data)
            public = exporter._validate_public(original)
            public_hash = hashlib.sha256(json.dumps(
                public, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
            if public_hash != public_settings_sha256:
                continue
            intended, overrides = _intended_environment(original, public)
        except DuplicateEnvironmentError as error:
            # Trying another encoding must not turn conflicting literal
            # credentials into an apparently equivalent decoded assignment.
            raise EnvironmentError(str(error)) from None
        except Exception:
            # Unsupported representations and validator failures never expose a
            # raw value or cause a fallback to shell evaluation.
            continue
        candidates.append((encoding, original, intended, overrides, public_hash))
    if not candidates:
        raise EnvironmentError('The saved public settings could not be verified safely.')
    if any(candidate[2] != candidates[0][2] for candidate in candidates[1:]):
        raise EnvironmentError('The saved environment encoding is ambiguous; credential values were preserved for review.')
    encoding, original, intended, overrides, public_hash = candidates[0]
    if len(candidates) > 1:
        encoding = 'equivalent-raw-and-dotenv'
    return original, intended, overrides, public_hash, encoding


def _validate_source_proof(proof, environment_sha256):
    expected = {
        'schema': 1, 'kind': 'compose-env-file', 'format': 'dotenv',
        'source_revision': REVISION, 'compose_path': 'frontend/docker-compose.yml',
        'compose_sha256': SOURCE_COMPOSE_SHA256, 'service': 'app',
        'env_file_path': '.env.production', 'environment_path': EXPECTED_ENVIRONMENT,
        'environment_sha256': environment_sha256,
    }
    if (not isinstance(proof, dict) or proof != expected or type(proof.get('schema')) is not int):
        raise EnvironmentError('The archived Compose environment format proof is invalid.')
    return dict(expected)


def _decode_proven_compose_environment(data, exporter, public_settings_sha256,
                                       source_proof, environment_sha256, compose_decoder):
    proof = _validate_source_proof(source_proof, environment_sha256)
    if not callable(compose_decoder):
        raise EnvironmentError('The proven dotenv source requires a calibrated Compose decoder.')
    # This parser audits duplicate representations and unsupported host lookups.
    # Compose remains authoritative for the actual resolved value semantics.
    audited = _parse_dotenv(data, audit_interpolation=True)
    try:
        original = compose_decoder(data)
        if (not isinstance(original, dict) or set(original) != set(audited)
                or any(not _key(key) for key in original)):
            raise EnvironmentError('The calibrated Compose decoder returned an incomplete environment mapping.')
        original = {key: _value(value) for key, value in original.items()}
        public = exporter._validate_public(original)
        public_hash = hashlib.sha256(json.dumps(
            public, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    except EnvironmentError:
        raise
    except Exception:
        raise EnvironmentError('The saved Compose environment could not be resolved safely.') from None
    if public_hash != public_settings_sha256:
        raise EnvironmentError('The resolved public settings differ from the built release.')
    intended, overrides = _intended_environment(original, public)
    return original, intended, overrides, public_hash, 'proven-compose-dotenv', proof


def _diagnostic_error(report, stage, error):
    report['failed_stage'] = stage
    name = type(error).__name__
    report['error_type'] = name if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,127}', name) else 'Exception'
    trace = error.__traceback__
    if trace is not None:
        while trace.tb_next is not None:
            trace = trace.tb_next
        basename = Path(trace.tb_frame.f_code.co_filename).name
        if not re.fullmatch(r'[A-Za-z0-9_.<>-]{1,120}', basename):
            basename = '<module>'
        report['failure_frame'] = {'file': basename, 'line': trace.tb_lineno}


def diagnose_environment(data, exporter, expected_public_hash):
    """Explain parser stages using counts/booleans only; never write or accept.

    Assignment counts describe physical assignment-like lines, without retaining
    their names or values. This diagnostic does not weaken runtime preparation.
    """
    if not isinstance(data, bytes) or len(data) > MAX_FILE or not _hash(expected_public_hash):
        raise EnvironmentError('The environment diagnostic inputs are invalid.')
    counts = {}
    for line in data.decode('utf-8', errors='replace').splitlines():
        match = re.match(r'^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{0,255})[ \t]*=', line)
        if match:
            key = match[1]
            counts[key] = counts.get(key, 0) + 1

    def pipeline(parser, build_exporter=False):
        report = {'parse_ok': False, 'public_validation_ok': False,
                  'public_hash_matches': None, 'intended_mapping_ok': None,
                  'key_count': None, 'public_key_count': None,
                  'failed_stage': None, 'error_type': None}
        try:
            parsed = parser(data)
            if build_exporter:
                original, keys = parsed
                report['key_count'] = len(keys)
            else:
                original = parsed
                report['key_count'] = len(original)
            report['parse_ok'] = True
        except Exception as error:
            _diagnostic_error(report, 'parse', error)
            return report
        try:
            public = exporter._validate_public(original)
            report['public_key_count'] = len(public)
            report['public_validation_ok'] = True
        except Exception as error:
            _diagnostic_error(report, 'public-validation', error)
            return report
        try:
            actual = hashlib.sha256(json.dumps(
                public, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
            report['public_hash_matches'] = actual == expected_public_hash
        except Exception as error:
            _diagnostic_error(report, 'public-hash', error)
            return report
        if not report['public_hash_matches']:
            report['failed_stage'] = 'public-hash'
            return report
        if not build_exporter:
            try:
                intended, _ = _intended_environment(original, public)
                report['intended_key_count'] = len(intended)
                report['intended_mapping_ok'] = True
            except Exception as error:
                report['intended_mapping_ok'] = False
                _diagnostic_error(report, 'intended-mapping', error)
        return report

    return {'status': 'diagnostic-only', 'assignment_count': sum(counts.values()),
            'duplicate_assignment_count': sum(count - 1 for count in counts.values()),
            'build_exporter': pipeline(lambda value: exporter._parse_environment(value), build_exporter=True),
            'interpretations': {'dotenv': pipeline(parse_environment),
                                'raw-docker-export': pipeline(parse_raw_environment)}}


def prepare_environment(archive_env_path, destination_path, export_metadata,
                        public_settings_sha256, *, exporter, expected_revision=REVISION,
                        owner_uid=None, owner_gid=None, source_proof=None, compose_decoder=None):
    """Return (intended values, safe metadata) and write one new 0600 env file."""
    if (expected_revision != REVISION or not isinstance(export_metadata, dict)
            or not _hash(export_metadata.get('environment_sha256'))
            or not _hash(public_settings_sha256)
            or export_metadata.get('source_environment') != EXPECTED_ENVIRONMENT
            or export_metadata.get('payment_mode_matches') is not True
            or export_metadata.get('public_client_id_matches') is not True
            or (owner_uid is None) != (owner_gid is None)
            or (owner_uid is not None and (type(owner_uid) is not int or owner_uid < 0
                                         or type(owner_gid) is not int or owner_gid < 0))):
        raise EnvironmentError('The approved environment identity metadata is invalid.')
    data = _read_source(archive_env_path)
    original_hash = hashlib.sha256(data).hexdigest()
    if original_hash != export_metadata['environment_sha256']:
        raise EnvironmentError('The saved frontend environment differs from the built release.')
    proof = None
    if source_proof is not None:
        original, intended, overrides, public_hash, encoding, proof = _decode_proven_compose_environment(
            data, exporter, public_settings_sha256, source_proof, original_hash, compose_decoder)
    else:
        if compose_decoder is not None:
            raise EnvironmentError('A Compose decoder cannot select an unproven environment format.')
        original, intended, overrides, public_hash, encoding = _decode_verified_environment(
            data, exporter, public_settings_sha256)
    encoded = serialize_environment(intended)
    _write_new(destination_path, encoded, owner_uid, owner_gid)
    safe = {'source_revision': expected_revision, 'source_environment_sha256': original_hash,
            'source_encoding': encoding,
            'duplicate_assignment_policy': 'identical-or-explicitly-replaced-only',
            'public_settings_sha256': public_hash,
            'runtime_environment_sha256': hashlib.sha256(encoded).hexdigest(),
            'application_keys': sorted(intended), 'application_key_count': len(intended),
            'image_owned_keys_removed': sorted(set(original) & IMAGE_OWNED_KEYS),
            'overridden_keys': sorted(overrides)}
    if proof is not None:
        safe['source_format_proof'] = proof
    return intended, safe


def verify_environment(actual, intended):
    """Compare selected app values in memory; return only their names/count."""
    if not isinstance(intended, dict) or any(not _key(key) or not isinstance(value, str)
                                             for key, value in intended.items()):
        raise EnvironmentError('The intended runtime environment mapping is invalid.')
    if isinstance(actual, dict):
        observed = actual
    elif isinstance(actual, list):
        observed = {}
        for entry in actual:
            if not isinstance(entry, str):
                raise EnvironmentError('The resolved runtime environment mapping is invalid.')
            key, separator, value = entry.partition('=')
            if not separator or not _key(key):
                raise EnvironmentError('The resolved runtime environment mapping is invalid.')
            if key in intended:
                if key in observed:
                    raise EnvironmentError('A selected runtime setting is duplicated.')
                observed[key] = value
    else:
        raise EnvironmentError('The resolved runtime environment mapping is invalid.')
    if any(key not in observed or observed[key] != value for key, value in intended.items()):
        raise EnvironmentError('The resolved application environment differs from the intended private setup.')
    return {'keys': sorted(intended), 'count': len(intended)}


def detect_compose_rendering(actual):
    """Calibrate normal ``compose config`` output using synthetic inline values.

    The input Compose model must use COMPOSE_CALIBRATION_ENVIRONMENT without
    an env_file. Compose interpolation turns each input $$ into one literal $;
    some versions double those dollars again when rendering their JSON model.
    """
    literal = {'CODEX_DOLLAR_SENTINEL': '$', 'CODEX_DOUBLE_DOLLAR_SENTINEL': '$$',
               'CODEX_PLAIN_SENTINEL': 'codex-compose-render-check'}
    if isinstance(actual, dict) and actual == literal:
        return 'literal'
    escaped = {key: value.replace('$', '$$') for key, value in literal.items()}
    if isinstance(actual, dict) and actual == escaped:
        return 'dollar-escaped'
    raise EnvironmentError('The Compose configuration rendering could not be calibrated.')


def _unescape_rendered_dollars(value):
    result, index = [], 0
    while index < len(value):
        character = value[index]
        if character == '$':
            if index + 1 >= len(value) or value[index + 1] != '$':
                raise EnvironmentError('A selected Compose setting has inconsistent dollar rendering.')
            index += 1
        result.append(character)
        index += 1
    return ''.join(result)


def normalize_compose_environment(actual, rendering_mode):
    """Return a calibrated Compose mapping in memory, without printing values."""
    if (not isinstance(rendering_mode, str) or rendering_mode not in {'literal', 'dollar-escaped'}
            or not isinstance(actual, dict) or len(actual) > 2048):
        raise EnvironmentError('The Compose environment rendering mode is invalid.')
    normalized = {}
    for key, value in actual.items():
        if not _key(key):
            raise EnvironmentError('The Compose environment mapping is invalid.')
        value = _value(value)
        normalized[key] = (_unescape_rendered_dollars(value)
                           if rendering_mode == 'dollar-escaped' else value)
    return normalized


def verify_compose_environment(actual, intended, rendering_mode):
    """Remove only a calibrated config-rendering layer, then compare app keys.

    This normalization is solely for Compose's rendered model. Docker container
    Config.Env values must continue through strict verify_environment unchanged.
    """
    if (not isinstance(rendering_mode, str) or rendering_mode not in {'literal', 'dollar-escaped'}
            or not isinstance(actual, dict)):
        raise EnvironmentError('The Compose environment rendering mode is invalid.')
    if not isinstance(intended, dict):
        raise EnvironmentError('The intended runtime environment mapping is invalid.')
    selected = {}
    for key in intended:
        value = actual.get(key)
        if not isinstance(value, str):
            raise EnvironmentError('A selected Compose runtime setting is unavailable.')
        selected[key] = value
    return verify_environment(normalize_compose_environment(selected, rendering_mode), intended)
