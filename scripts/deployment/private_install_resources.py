"""Inspect and journal the private frontend's Docker resources.

Backend containers and data are read-only inputs. The sole direct creation here
is the ordinary ingress bridge. Compose creates frontend egress/cache resources.
Failure cleanup removes only this installation's positively identified new
containers; every network and volume is retained.
"""

import json
import os
from pathlib import Path
import re
import socket
import stat
import uuid


PROJECT = Path('/home/codex-christi')
BACKEND_DIRECTORY = PROJECT / 'codex_christi_backend'
BACKEND = {'codex-christi-django': 'codex_web', 'codex-christi-postgres': 'codex_db'}
INTERNAL = 'codex-christi-network'
INGRESS = 'codex-christi-ingress-network'
EGRESS = 'codex-christi-frontend-egress'
POSTGRES_VOLUME = 'codex-christi-postgres-rehearsal-data'
CATALOG_VOLUME = 'codex-christi-next-data'
INSTALL_LABEL = 'codex.christi.private-install'
CACHE_VOLUMES = {
    'codex-christi-next-image-cache': ('codex-christi-frontend', 'next_image_cache'),
    'codex-christi-nginx-cache': ('codex-christi-proxy', 'nginx_cache'),
    'codex-christi-nginx-storefront-cache': ('codex-christi-proxy', 'storefront_cache'),
    'jambo-codex-dev-edge-caddy-data': ('jambo-codex-dev-edge', 'caddy_data'),
    'jambo-codex-dev-edge-caddy-config': ('jambo-codex-dev-edge', 'caddy_config'),
}
MAX_OUTPUT = 2_000_000

# These templates exclude Config.Env, command arguments and health-check logs.
CONTAINER_FORMAT = (
    '{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Image}},'
    '"state":{"running":{{json .State.Running}},"paused":{{json .State.Paused}},'
    '"restarting":{{json .State.Restarting}},"status":{{json .State.Status}},'
    '"health":{{with (index .State "Health")}}{{json (index . "Status")}}{{else}}null{{end}}},'
    '"owner":{{with (index .Config "Labels")}}'
    '{"project":{{json (index . "com.docker.compose.project")}},'
    '"service":{{json (index . "com.docker.compose.service")}},'
    '"working_directory":{{json (index . "com.docker.compose.project.working_dir")}},'
    '"config_files":{{json (index . "com.docker.compose.project.config_files")}},'
    '"installation":{{json (index . "codex.christi.private-install")}}}'
    '{{else}}{"project":null,"service":null,"working_directory":null,"config_files":null,"installation":null}{{end}},'
    '"port_bindings":{{json .HostConfig.PortBindings}},'
    '"restart_policy":{{json .HostConfig.RestartPolicy.Name}},'
    '"networks":{{json .NetworkSettings.Networks}},"mounts":{{json .Mounts}}}'
)
NETWORK_FORMAT = (
    '{"id":{{json .Id}},"name":{{json .Name}},"driver":{{json .Driver}},'
    '"scope":{{json .Scope}},"internal":{{json .Internal}},"ingress":{{json .Ingress}},'
    '"custom_options":{{if .Options}}true{{else}}false{{end}},'
    '"containers":{{json .Containers}},'
    '"owner":{{with .Labels}}{"project":{{json (index . "com.docker.compose.project")}},'
    '"network":{{json (index . "com.docker.compose.network")}},'
    '"installation":{{json (index . "codex.christi.private-install")}}}'
    '{{else}}{"project":null,"network":null,"installation":null}{{end}}}'
)
VOLUME_FORMAT = (
    '{"name":{{json .Name}},"driver":{{json .Driver}},"scope":{{json .Scope}},'
    '"mountpoint":{{json .Mountpoint}},"created_at":{{json .CreatedAt}},'
    '"custom_options":{{if (index . "Options")}}true{{else}}false{{end}},'
    '"owner":{{with .Labels}}{"project":{{json (index . "com.docker.compose.project")}},'
    '"volume":{{json (index . "com.docker.compose.volume")}},'
    '"installation":{{json (index . "codex.christi.private-install")}},'
    '"codex_project":{{json (index . "codex.project")}},'
    '"purpose":{{json (index . "codex.purpose")}}}'
    '{{else}}{"project":null,"volume":null,"installation":null,"codex_project":null,"purpose":null}{{end}}}'
)


class ResourceError(RuntimeError):
    def __init__(self, message, journal=None):
        super().__init__(message)
        self.journal = journal


def _identifier(value):
    return isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value) is not None


def _token(ctx):
    value = ctx.token
    if not isinstance(value, str) or not re.fullmatch(r'[a-f0-9]{12}', value):
        raise ResourceError('The private installation token is invalid.')
    return value


def _docker(ctx, arguments, *, timeout=30, capture=True):
    try:
        result = ctx.docker(arguments, timeout=timeout, capture=capture)
    except Exception:
        raise ResourceError('A private-installation Docker metadata or resource command failed.') from None
    if not isinstance(result, str) or len(result) > MAX_OUTPUT:
        raise ResourceError('A private-installation Docker response is invalid or too large.')
    return result


def _pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ResourceError('Docker returned duplicate metadata fields.')
        result[key] = value
    return result


def _object(ctx, arguments):
    try:
        value = json.loads(_docker(ctx, arguments), object_pairs_hook=_pairs)
    except (ValueError, TypeError):
        raise ResourceError('Docker returned invalid private-installation metadata.') from None
    if not isinstance(value, dict):
        raise ResourceError('Docker returned unexpected private-installation metadata.')
    return value


def _names(ctx, kind):
    arguments, field = {
        'container': (['ps', '-a', '--no-trunc'], '{{.Names}}'),
        'network': (['network', 'ls'], '{{.Name}}'),
        'volume': (['volume', 'ls'], '{{.Name}}'),
    }[kind]
    values = _docker(ctx, [*arguments, '--format', field]).splitlines()
    if (len(values) > 2048 or len(values) != len(set(values))
            or any(not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,240}', value) for value in values)):
        raise ResourceError('The Docker resource-name inventory needs review.')
    return set(values)


def _active(detail):
    state = detail['state']
    return state['running'] or state['paused'] or state['restarting']


def _container(ctx, reference):
    value = _object(ctx, ['container', 'inspect', '--format', CONTAINER_FORMAT, reference])
    if (not _identifier(value.get('id'))
            or not isinstance(value.get('name'), str)
            or not re.fullmatch(r'/[A-Za-z0-9][A-Za-z0-9_.-]{0,240}', value['name'])
            or not isinstance(value.get('image'), str)
            or not re.fullmatch(r'sha256:[a-f0-9]{64}', value['image'])
            or not isinstance(value.get('state'), dict) or not isinstance(value.get('owner'), dict)
            or any(type(value['state'].get(key)) is not bool for key in ('running', 'paused', 'restarting'))
            or not isinstance(value.get('networks'), dict) or not isinstance(value.get('mounts'), list)
            or len(value['networks']) > 16 or len(value['mounts']) > 64):
        raise ResourceError('A container has unexpected identity or state metadata.')
    networks = {}
    for name, detail in value['networks'].items():
        if not isinstance(name, str) or not isinstance(detail, dict):
            raise ResourceError('A container has invalid network metadata.')
        networks[name] = {key: detail.get(key) for key in (
            'NetworkID', 'EndpointID', 'Aliases', 'IPAddress', 'IPPrefixLen', 'Gateway',
            'GlobalIPv6Address', 'GlobalIPv6PrefixLen', 'IPv6Gateway')}
    value['networks'] = networks
    if any(not isinstance(item, dict) for item in value['mounts']):
        raise ResourceError('A container has invalid mount metadata.')
    value['mounts'] = [{key: item.get(key) for key in ('Type', 'Name', 'Source', 'Destination', 'RW')}
                       for item in value['mounts']]
    return value


def _attachments(ctx, volume):
    identifiers = _docker(ctx, ['ps', '-a', '-q', '--no-trunc', '--filter', 'volume=' + volume]).splitlines()
    if (len(identifiers) > 100 or len(identifiers) != len(set(identifiers))
            or any(not re.fullmatch(r'[a-f0-9]{64}', value) for value in identifiers)):
        raise ResourceError('A persistent-volume attachment inventory needs review.')
    return sorted((_container(ctx, identifier) for identifier in identifiers), key=lambda item: item['id'])


def _container_ids(ctx):
    values = _docker(ctx, ['ps', '-a', '-q', '--no-trunc']).splitlines()
    if len(values) > 2048 or len(values) != len(set(values)) or any(not _identifier(value) for value in values):
        raise ResourceError('The Docker container identity inventory needs review.')
    return set(values)


def _network(ctx, name):
    value = _object(ctx, ['network', 'inspect', '--format', NETWORK_FORMAT, name])
    if (value.get('name') != name or not _identifier(value.get('id'))
            or not isinstance(value.get('owner'), dict)
            or (value.get('containers') is not None and not isinstance(value['containers'], dict))):
        raise ResourceError('A named network has invalid metadata.')
    value['containers'] = sorted((value.get('containers') or {}).keys())
    if any(not _identifier(item) for item in value['containers']):
        raise ResourceError('A named network has invalid endpoint metadata.')
    return value


def _network_identity(value):
    return {key: value[key] for key in ('id', 'name', 'driver', 'scope', 'internal',
                                      'ingress', 'custom_options', 'owner')}


def _bridge(value, *, internal):
    if (value.get('driver') != 'bridge' or value.get('scope') != 'local'
            or value.get('internal') is not internal or value.get('ingress') is not False
            or value.get('custom_options') is not False):
        raise ResourceError('A named network has an unexpected routing or driver contract.')


def _volume(ctx, name):
    value = _object(ctx, ['volume', 'inspect', '--format', VOLUME_FORMAT, name])
    if (value.get('name') != name or not isinstance(value.get('owner'), dict)
            or value.get('driver') != 'local' or value.get('scope') != 'local'
            or value.get('custom_options') is not False
            or not isinstance(value.get('mountpoint'), str)
            or not Path(value['mountpoint']).is_absolute()
            or not isinstance(value.get('created_at'), str) or not value['created_at']):
        raise ResourceError('A persistent volume has an unexpected storage contract.')
    return value


def _plain_parents(path):
    for parent in reversed((path, *path.parents)):
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
            raise ResourceError('A catalog or checkpoint directory is missing or redirected.')


def _file_metadata(path, *, optional=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        if optional:
            return {'path': str(path), 'present': False}
        raise ResourceError('The restored catalog file is missing.') from None
    if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_nlink != 1
            or info.st_uid != 1000 or info.st_gid != 1000 or (not optional and info.st_size <= 0)):
        raise ResourceError('A restored catalog file has unexpected ownership or type.')
    return {'path': str(path), 'present': True, 'bytes': info.st_size,
            'uid': info.st_uid, 'gid': info.st_gid, 'mode': oct(stat.S_IMODE(info.st_mode)),
            'modified_ns': info.st_mtime_ns, 'inode': info.st_ino, 'device': info.st_dev}


def _catalog(ctx):
    volume = _volume(ctx, CATALOG_VOLUME)
    if (volume['owner'].get('codex_project') != 'codex-christi'
            or volume['owner'].get('purpose') != 'next-data'):
        raise ResourceError('The restored catalog volume ownership needs review.')
    mountpoint = Path(volume['mountpoint'])
    _plain_parents(mountpoint / 'db/shop')
    path = mountpoint / 'db/shop/merchizeCatalog.db'
    main = _file_metadata(path)
    sidecars = {suffix: _file_metadata(Path(str(path) + suffix), optional=True) for suffix in ('-wal', '-shm')}
    users = _attachments(ctx, CATALOG_VOLUME)
    if any(_active(item) for item in users):
        raise ResourceError('A container still has the restored frontend catalog mounted while running.')
    if any(item.get('restart_policy') not in ('', 'no') for item in users):
        raise ResourceError('A retained catalog-volume user still has automatic restart enabled.')
    return volume, main, sidecars, users


def _backend(ctx, names):
    if not set(BACKEND) <= names:
        raise ResourceError('An expected backend container is missing; preserve its runtime for review.')
    result = {}
    for name, service in BACKEND.items():
        item = _container(ctx, name)
        owner, state = item['owner'], item['state']
        if (item['name'] != '/' + name or owner.get('project') != 'codex-christi-backend'
                or owner.get('service') != service
                or owner.get('working_directory') != str(BACKEND_DIRECTORY)
                or owner.get('config_files') != str(BACKEND_DIRECTORY / 'docker-compose.yml')
                or not state['running'] or state['paused'] or state['restarting']
                or state.get('status') != 'running' or state.get('health') != 'healthy'
                or item.get('port_bindings') or set(item['networks']) != {INTERNAL}):
            raise ResourceError('An existing backend service has unexpected ownership, health, ports or networking.')
        result[name] = item
    postgres = result['codex-christi-postgres']
    mounts = [item for item in postgres['mounts'] if item.get('Name') == POSTGRES_VOLUME]
    if (len(mounts) != 1 or mounts[0].get('Type') != 'volume' or mounts[0].get('RW') is not True
            or not isinstance(mounts[0].get('Destination'), str)
            or not mounts[0]['Destination'].startswith('/')):
        raise ResourceError('The existing backend PostgreSQL volume contract needs review.')
    return result


def _postgres_users(ctx, backend):
    users = _attachments(ctx, POSTGRES_VOLUME)
    running = [item for item in users if _active(item)]
    expected = backend['codex-christi-postgres']['id']
    if len(running) != 1 or running[0]['id'] != expected:
        raise ResourceError('The restored PostgreSQL volume must have exactly its existing running server.')
    if any(item['id'] != expected and item.get('restart_policy') not in ('', 'no') for item in users):
        raise ResourceError('A retained PostgreSQL volume user still has automatic restart enabled.')
    return users


def _port_free():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        try:
            probe.bind(('127.0.0.1', 8443))
        except OSError:
            raise ResourceError('Loopback port 8443 is already occupied; the private edge cannot start.') from None


def _reserved(ctx):
    token = _token(ctx)
    return {
        'codex-christi-next': {'project': 'codex-christi-frontend', 'service': 'app'},
        'codex-christi-nginx': {'project': 'codex-christi-proxy', 'service': 'nginx'},
        'jambo-codex-dev-edge': {'project': 'jambo-codex-dev-edge', 'service': 'caddy'},
        'codex-christi-datastore-check-' + token: {'project': 'codex-christi-frontend', 'service': 'datastore-check'},
    }


def _checkpoint(ctx):
    path = Path(getattr(ctx, 'checkpointPath', getattr(ctx, 'checkpoint', '')))
    expected = PROJECT / 'backups' / ('frontend-private-install-' + _token(ctx))
    if path != expected:
        raise ResourceError('The private resource checkpoint path is invalid.')
    _plain_parents(path)
    info = path.lstat()
    if stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid not in {0, PROJECT.stat().st_uid}:
        raise ResourceError('The private resource checkpoint permissions need review.')
    return path


def _validate_journal(ctx, value):
    if (not isinstance(value, dict) or value.get('schema') != 1
            or value.get('token') != _token(ctx) or value.get('checkpoint') != str(_checkpoint(ctx))
            or value.get('initial_absent_containers') != _reserved(ctx)):
        raise ResourceError('The private-install resource journal is invalid.')
    for key in ('created_containers', 'created_networks', 'created_volumes',
                'reused_networks', 'reused_volumes', 'removed_containers'):
        if not isinstance(value.get(key), dict):
            raise ResourceError('The private-install resource journal is incomplete.')
    for key, allowed in (('initial_absent_networks', {INGRESS, EGRESS}),
                         ('initial_absent_volumes', set(CACHE_VOLUMES))):
        items = value.get(key)
        if (not isinstance(items, list) or any(not isinstance(item, str) for item in items)
                or len(items) != len(set(items)) or not set(items) <= allowed):
            raise ResourceError('The private-install resource journal has unexpected resource names.')
    reserved = _reserved(ctx)
    for name, record in value['created_containers'].items():
        if (name not in reserved or not isinstance(record, dict)
                or set(record) != {'id', 'project', 'service'}
                or not _identifier(record.get('id'))
                or any(record.get(key) != expected for key, expected in reserved[name].items())):
            raise ResourceError('The private-install resource journal has invalid new-container identities.')
    if any(name not in reserved or not _identifier(identifier)
           for name, identifier in value['removed_containers'].items()):
        raise ResourceError('The private-install resource journal has invalid removed-container identities.')
    for key, allowed in (('created_networks', set(value['initial_absent_networks'])),
                         ('reused_networks', {INGRESS, EGRESS}),
                         ('created_volumes', set(value['initial_absent_volumes'])),
                         ('reused_volumes', set(CACHE_VOLUMES))):
        if not set(value[key]) <= allowed or any(not isinstance(item, dict) for item in value[key].values()):
            raise ResourceError('The private-install resource journal has unexpected retained resources.')
    return value


def _prior(ctx):
    value = getattr(ctx, 'prior_journal', {}) or {}
    return _validate_journal(ctx, value) if value else {}


def _previous(prior, kind, name):
    for key in ('created_' + kind, 'reused_' + kind):
        if name in prior.get(key, {}):
            return prior[key][name]
    return None


def _persist(ctx, journal):
    _validate_journal(ctx, journal)
    directory = _checkpoint(ctx)
    target = directory / 'resources-journal.json'
    if target.exists() or target.is_symlink():
        info = target.lstat()
        if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1
                or info.st_uid not in {0, directory.stat().st_uid}):
            raise ResourceError('The retained resource journal file is not private and regular.', journal)
    encoded = (json.dumps(journal, sort_keys=True, indent=2) + '\n').encode()
    if len(encoded) > MAX_OUTPUT:
        raise ResourceError('The private-install resource journal is unexpectedly large.', journal)
    temporary = directory / ('resources-journal.tmp-' + uuid.uuid4().hex)
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'wb') as output:
        os.fchmod(output.fileno(), 0o600)
        if os.geteuid() == 0:
            os.fchown(output.fileno(), directory.stat().st_uid, directory.stat().st_gid)
        output.write(encoded)
        output.flush()
        os.fsync(output.fileno())
    os.replace(temporary, target)


def inventory(ctx):
    """Read metadata only, rejecting unexpected first-install resource owners."""
    token, prior = _token(ctx), _prior(ctx)
    names = _names(ctx, 'container')
    reserved = _reserved(ctx)
    if names & set(reserved):
        raise ResourceError('An intended frontend, proxy, edge or checker container already exists; preserve it for review.')
    backend = _backend(ctx, names)
    postgres = _volume(ctx, POSTGRES_VOLUME)
    postgres_users = _postgres_users(ctx, backend)
    catalog_volume, catalog_file, sidecars, catalog_users = _catalog(ctx)
    network_names = _names(ctx, 'network')
    if INTERNAL not in network_names:
        raise ResourceError('The existing internal application/backend network is missing.')
    networks = {}
    for name in (INTERNAL, INGRESS, EGRESS):
        detail = _network(ctx, name) if name in network_names else None
        networks[name] = detail
        if detail is None:
            continue
        _bridge(detail, internal=name == INTERNAL)
        if name == INTERNAL:
            expected = {item['id'] for item in backend.values()}
            if set(detail['containers']) != expected:
                raise ResourceError('The existing internal network has unexpected running endpoints.')
            if any(item['networks'][INTERNAL].get('NetworkID') != detail['id'] for item in backend.values()):
                raise ResourceError('The backend containers are not attached to the verified internal network.')
            continue
        identity = _network_identity(detail)
        if (detail['containers'] or detail['owner'].get('installation') != token
                or _previous(prior, 'networks', name) != identity):
            raise ResourceError('A frontend ingress/egress network exists without matching empty journal-owned identity.')
        if name == EGRESS and (detail['owner'].get('project') != 'codex-christi-frontend'
                               or detail['owner'].get('network') != 'frontend-egress'):
            raise ResourceError('The retained frontend egress network has unexpected Compose ownership.')
    volume_names = _names(ctx, 'volume')
    caches = {}
    for name, (project, key) in CACHE_VOLUMES.items():
        detail = _volume(ctx, name) if name in volume_names else None
        caches[name] = detail
        if detail is None:
            continue
        if (detail['owner'].get('project') != project or detail['owner'].get('volume') != key
                or detail['owner'].get('installation') != token
                or _previous(prior, 'volumes', name) != detail or _attachments(ctx, name)):
            raise ResourceError('A named cache/state volume exists without matching unused journal-owned identity.')
    _port_free()
    return {'schema': 1, 'token': token, 'backend': backend,
            'postgres_volume': postgres, 'postgres_volume_users': postgres_users,
            'catalog_volume': catalog_volume, 'catalog_file': catalog_file,
            'catalog_sidecars': sidecars, 'catalog_volume_users': catalog_users,
            'networks': networks, 'cache_volumes': caches, 'reserved_containers': reserved,
            'loopback_8443_available': True}


def assert_backend_unchanged(ctx, baseline):
    names = _names(ctx, 'container')
    backend = _backend(ctx, names)
    if (backend != baseline['backend'] or _volume(ctx, POSTGRES_VOLUME) != baseline['postgres_volume']
            or _postgres_users(ctx, backend) != baseline['postgres_volume_users']
            or _network_identity(_network(ctx, INTERNAL)) != _network_identity(baseline['networks'][INTERNAL])):
        raise ResourceError('The existing backend container, image, mount, port or network metadata changed.')


def prepare_resources(ctx, baseline):
    """Create only the new ordinary ingress bridge, with a persistent journal."""
    current = inventory(ctx)
    if current != baseline:
        raise ResourceError('Private-installation resource metadata changed after its baseline was recorded.')
    journal = {
        'schema': 1, 'token': _token(ctx), 'checkpoint': str(_checkpoint(ctx)),
        'initial_absent_containers': baseline['reserved_containers'],
        'initial_absent_networks': [name for name in (INGRESS, EGRESS) if baseline['networks'][name] is None],
        'initial_absent_volumes': [name for name in CACHE_VOLUMES if baseline['cache_volumes'][name] is None],
        'created_containers': {}, 'created_networks': {}, 'created_volumes': {},
        'reused_networks': {name: _network_identity(baseline['networks'][name])
                            for name in (INGRESS, EGRESS) if baseline['networks'][name] is not None},
        'reused_volumes': {name: baseline['cache_volumes'][name]
                           for name in CACHE_VOLUMES if baseline['cache_volumes'][name] is not None},
        'removed_containers': {},
    }
    _persist(ctx, journal)
    try:
        if baseline['networks'][INGRESS] is None:
            _docker(ctx, ['network', 'create', '--driver', 'bridge', '--label', INSTALL_LABEL + '=' + _token(ctx), INGRESS])
            detail = _network(ctx, INGRESS)
            _bridge(detail, internal=False)
            if detail['containers'] or detail['owner'].get('installation') != _token(ctx):
                raise ResourceError('The new ingress bridge did not match its installation ownership.', journal)
            journal['created_networks'][INGRESS] = _network_identity(detail)
            _persist(ctx, journal)
        return journal
    except ResourceError as error:
        error.journal = journal
        raise


def _owned_container(ctx, name, detail, expected):
    owner = detail['owner']
    return (detail['name'] == '/' + name and owner.get('project') == expected['project']
            and owner.get('service') == expected['service'] and owner.get('installation') == _token(ctx))


def capture_created(ctx, journal):
    """Record only resources absent at baseline and bearing exact new ownership."""
    _validate_journal(ctx, journal)
    issues = []
    names = _names(ctx, 'container')
    for name, expected in journal['initial_absent_containers'].items():
        if name not in names:
            continue
        detail = _container(ctx, name)
        if not _owned_container(ctx, name, detail, expected):
            issues.append('A reserved container appeared without this installation ownership.')
            continue
        record = {'id': detail['id'], **expected}
        previous = journal['created_containers'].get(name)
        if previous is not None and previous != record:
            issues.append('A journaled container identity changed during installation.')
            continue
        journal['created_containers'][name] = record
    network_names = _names(ctx, 'network')
    for name, previous in journal['reused_networks'].items():
        if name not in network_names or _network_identity(_network(ctx, name)) != previous:
            issues.append('A reused frontend network identity changed during installation.')
    for name in journal['initial_absent_networks']:
        if name not in network_names:
            continue
        detail = _network(ctx, name)
        _bridge(detail, internal=False)
        identity = _network_identity(detail)
        if (detail['owner'].get('installation') != _token(ctx)
                or (name == EGRESS and (detail['owner'].get('project') != 'codex-christi-frontend'
                                       or detail['owner'].get('network') != 'frontend-egress'))):
            issues.append('A new frontend network lacks its exact installation ownership.')
            continue
        previous = journal['created_networks'].get(name)
        if previous is not None and previous != identity:
            issues.append('A journaled network identity changed during installation.')
            continue
        journal['created_networks'][name] = identity
    volume_names = _names(ctx, 'volume')
    for name, previous in journal['reused_volumes'].items():
        if name not in volume_names or _volume(ctx, name) != previous:
            issues.append('A reused frontend cache/state volume identity changed during installation.')
    for name in journal['initial_absent_volumes']:
        if name not in volume_names:
            continue
        detail = _volume(ctx, name)
        project, key = CACHE_VOLUMES[name]
        if (detail['owner'].get('installation') != _token(ctx)
                or detail['owner'].get('project') != project or detail['owner'].get('volume') != key):
            issues.append('A new frontend cache/state volume lacks its exact installation ownership.')
            continue
        previous = journal['created_volumes'].get(name)
        if previous is not None and previous != detail:
            issues.append('A journaled volume identity changed during installation.')
            continue
        journal['created_volumes'][name] = detail
    _persist(ctx, journal)
    if issues:
        raise ResourceError(issues[0], journal)
    return journal


def cleanup(ctx, journal):
    """Stop/remove only positively owned new containers; retain all storage."""
    _validate_journal(ctx, journal)
    warnings = []
    try:
        capture_created(ctx, journal)
    except ResourceError:
        warnings.append('Resource capture needs private review; unrelated resources were preserved.')
    order = ['jambo-codex-dev-edge', 'codex-christi-nginx',
             'codex-christi-datastore-check-' + _token(ctx), 'codex-christi-next']
    for name in order:
        record = journal['created_containers'].get(name)
        if record is None:
            continue
        try:
            names = _names(ctx, 'container')
            if name not in names:
                if record['id'] in _container_ids(ctx):
                    warnings.append('A journaled new container changed name; it was preserved for review: ' + name)
                    continue
                journal['removed_containers'][name] = record['id']
                continue
            detail = _container(ctx, name)
            expected = journal['initial_absent_containers'][name]
            if detail['id'] != record['id'] or not _owned_container(ctx, name, detail, expected):
                warnings.append('A new-container ownership check failed; its container was preserved: ' + name)
                continue
            if _active(detail):
                _docker(ctx, ['container', 'stop', '--time', '30', detail['id']], timeout=45, capture=False)
            stopped = _container(ctx, detail['id'])
            if (stopped['id'] != record['id'] or _active(stopped)
                    or not _owned_container(ctx, name, stopped, expected)):
                warnings.append('A new container did not stop with unchanged ownership; it was preserved: ' + name)
                continue
            _docker(ctx, ['container', 'rm', detail['id']], capture=False)
            journal['removed_containers'][name] = record['id']
            _persist(ctx, journal)
        except (ResourceError, OSError, ValueError, KeyError, TypeError):
            warnings.append('New-container cleanup could not be confirmed: ' + name)
    _persist(ctx, journal)
    return warnings
