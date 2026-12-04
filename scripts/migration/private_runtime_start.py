"""Linux orchestration for the private Leaseweb integration, sent by its Mac helper.

No image build, schema migration, data restore, public listener, or DNS change.
The retained old PostgreSQL container is stopped before its volume is handed to
the new server. A failed startup stops the new server before restarting the old.
"""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
import traceback

from private_runtime_checkpoint import CheckpointError, checkpoint_existing, assert_no_clients
from private_runtime_probe import ProbeError, verify_connected

PROJECT = Path('/home/codex-christi')
OLD_POSTGRES = 'codex-christi-postgres-rehearsal'
APP_PROJECT = 'codex-christi-private'
EDGE_PROJECT = 'jambo-codex-dev-edge-private'
APP_NAMES = {
    'postgres': 'codex-christi-postgres',
    'django': 'codex-christi-django',
    'next': 'codex-christi-next',
    'nginx': 'codex-christi-nginx',
}
EDGE_NAME = 'codex-christi-private-edge'
NETWORKS = {'codex-christi-network', 'codex-christi-ingress-network'}
EDGE_VOLUMES = {'jambo-codex-dev-edge-private-caddy-data', 'jambo-codex-dev-edge-private-caddy-config'}
PG_VOLUME = 'codex-christi-postgres-rehearsal-data'
NEXT_VOLUME = 'codex-christi-next-data'
PINNED_IMAGES = {
    'DJANGO_IMAGE': 'sha256:ca3edf0c0f30a8419a746547dfe267924a98db5f5aac2e31a9963f2e96bb19f2',
    'NEXT_IMAGE': 'sha256:c9f9cc2359ad8fb3735e04bd7a8fc5390a20b6135a77c322dec8a63bb1223aea',
    'POSTGRES_IMAGE': 'postgres@sha256:e7d9e6aac7fe3232f7661da103aebc0ce38b04105b46af5e9edd5ef6bc343f20',
}


class StartError(RuntimeError):
    """A fixed diagnostic safe for the user's terminal."""


class StartInterrupted(BaseException):
    """Bypass transient retry handlers when the SSH session is interrupted."""


def report(message):
    # A lost SSH terminal must not interrupt a database rollback.
    try:
        print(message, flush=True)
    except (BrokenPipeError, OSError):
        pass


def private_read(path, maximum=2_000_000):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > maximum:
            raise StartError('An expected configuration file is unavailable or too large.')
        return source.read(maximum + 1)


def read_env(path):
    result = {}
    for line in private_read(path).decode('utf-8').splitlines():
        if not line or line.startswith('#'):
            continue
        key, separator, value = line.partition('=')
        if not separator or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key) or key in result:
            raise StartError('An environment file needs private review.')
        if '\x00' in value:
            raise StartError('An environment file needs private review.')
        result[key] = value
    return result


def write_json(path, value):
    temporary = path.with_suffix('.new')
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as output:
        json.dump(value, output, sort_keys=True, indent=2)
        output.write('\n')
        output.flush()
        os.fsync(output.fileno())
    os.replace(temporary, path)
    directory_fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)


def object_names(run, kind):
    argument = {'container': ['ps', '-a'], 'network': ['network', 'ls'], 'volume': ['volume', 'ls']}[kind]
    field = '{{.Names}}' if kind == 'container' else '{{.Name}}'
    return set(run(['docker', *argument, '--format', field]).splitlines())


def preflight(run, stage, manifest):
    expected_files = {'compose.yaml', 'edge.compose.yaml', 'Caddyfile', 'nginx.conf', 'start-next.cjs', 'README.md'}
    if set(manifest) != expected_files:
        raise StartError('The reviewed configuration manifest is incomplete.')
    for name, expected in manifest.items():
        if hashlib.sha256(private_read(stage / name)).hexdigest() != expected:
            raise StartError('A staged configuration changed after review; nothing has been stopped.')
    if stat.S_IMODE((stage / 'start-next.cjs').stat().st_mode) != 0o444:
        raise StartError('The private Node launcher permissions differ from the validated setup.')
    images = read_env(stage / '.env')
    if set(images) != {*PINNED_IMAGES, 'NGINX_IMAGE', 'CADDY_IMAGE'}:
        raise StartError('The image pin file contains unexpected entries.')
    if any(images[key] != expected for key, expected in PINNED_IMAGES.items()):
        raise StartError('The restored application image pins changed after validation.')
    for key, repository in [('NGINX_IMAGE', 'nginx'), ('CADDY_IMAGE', 'caddy')]:
        if not re.fullmatch(r'(?:docker\.io/library/)?' + repository + r'@sha256:[a-f0-9]{64}', images[key]):
            raise StartError('A proxy image is not pinned to the validated official repository.')
    for reference in images.values():
        detail = json.loads(run(['docker', 'image', 'inspect', '--format',
            '{"id":{{json .Id}},"os":{{json .Os}},"arch":{{json .Architecture}}}', reference]))
        if detail.get('os') != 'linux' or detail.get('arch') != 'amd64':
            raise StartError('A pinned image is not available for the verified platform.')
        if reference.startswith('sha256:') and detail.get('id') != reference:
            raise StartError('A restored application image differs from its verified ID.')
    app = json.loads(run(['docker', 'compose', '--env-file', '.env', '-f', 'compose.yaml', 'config', '--format', 'json']))
    edge = json.loads(run(['docker', 'compose', '--env-file', '.env', '-f', 'edge.compose.yaml', 'config', '--format', 'json']))
    if set(app['services']) != set(APP_NAMES) or set(edge['services']) != {'caddy'}:
        raise StartError('The private configuration contains unexpected services.')
    if app.get('name') != APP_PROJECT or edge.get('name') != EDGE_PROJECT:
        raise StartError('A private Compose project name changed after validation.')
    if any(s.get('ports') or s.get('build') or s.get('restart', 'no') != 'no' for s in app['services'].values()):
        raise StartError('An application service would publish a port, rebuild, or automatically restart.')
    if {n.get('name') for n in app['networks'].values()} != NETWORKS or not all(n.get('internal') is True for n in app['networks'].values()):
        raise StartError('The reviewed application networks are not both isolated.')
    for key, name in [('postgres-data', PG_VOLUME), ('next-data', NEXT_VOLUME)]:
        if app['volumes'][key].get('external') is not True or app['volumes'][key].get('name') != name:
            raise StartError('A restored volume reference changed after validation.')
    ports = edge['services']['caddy'].get('ports', [])
    if len(ports) != 1 or ports[0].get('host_ip') != '127.0.0.1' or str(ports[0].get('published')) != '8443' or ports[0].get('target') != 443:
        raise StartError('The preview listener would not be confined to loopback port 8443.')
    next_environment = read_env(stage / 'secrets/next.env')
    allowed_next = {
        'NODE_ENV', 'PORT', 'HOSTNAME', 'NEXT_TELEMETRY_DISABLED', 'NODE_OPTIONS',
        'SESSION_SECRET', 'ADMIN_SESSION_SECRET', 'DJANGO_INTERNAL_BASE_URL',
        'DJANGO_AUTH_REFRESH_PATH', 'MERCHIZE_OFFLINE_CATALOG_DATABASE_URL',
        'MERCHIZE_FULFILLMENT_PUSH_ENABLED', 'PAYPAL_TX_LEDGER_ENABLE_CAPTURE_ROUTE_RUNNER',
        'PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED', 'PAYPAL_LIVE_WEBHOOK_PROCESSING_OWNER',
        'PAYPAL_SANDBOX_WEBHOOK_PROCESSING_OWNER', 'PAYPAL_PAYMENT_MODE',
        'SHOP_OPS_ALLOW_LOCAL_PRODUCTION_MUTATIONS',
    }
    if set(next_environment) != allowed_next or any(len(next_environment.get(key, '')) < 32 for key in ['SESSION_SECRET', 'ADMIN_SESSION_SECRET']):
        raise StartError('The private frontend environment differs from the synthetic setup.')
    for key in ['MERCHIZE_FULFILLMENT_PUSH_ENABLED', 'PAYPAL_TX_LEDGER_ENABLE_CAPTURE_ROUTE_RUNNER',
                'PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED', 'SHOP_OPS_ALLOW_LOCAL_PRODUCTION_MUTATIONS']:
        if next_environment[key] != 'false':
            raise StartError('A private commerce or background processing guard changed.')
    django_environment = read_env(stage / 'secrets/django.env')
    required_django = {
        'POSTGRES_HOST': 'postgres', 'POSTGRES_PORT': '5432', 'APP_PORT': '80',
        'POSTGRES_ENGINE': 'django.db.backends.postgresql',
        'DJANGO_SETTINGS_MODULE': 'codex_christi_backend.settingss.production',
        'PGOPTIONS': '-c default_transaction_read_only=on',
    }
    if any(django_environment.get(key) != value for key, value in required_django.items()):
        raise StartError('The private Django database wiring or read-only setting changed.')
    occupied = object_names(run, 'container') & (set(APP_NAMES.values()) | {EDGE_NAME})
    if occupied or object_names(run, 'network') & NETWORKS or object_names(run, 'volume') & EDGE_VOLUMES:
        raise StartError('A reserved private resource already exists; preserve it for review rather than recreate it.')
    with socket.socket() as listener:
        try:
            listener.bind(('127.0.0.1', 8443))
        except OSError:
            raise StartError('Loopback port 8443 is already in use; nothing has been stopped.') from None


def inspect(run, reference):
    records = json.loads(run(['docker', 'inspect', reference]))
    if len(records) != 1:
        raise StartError('Cannot identify exactly one container.')
    return records[0]


def running_volume_users(run):
    ids = run(['docker', 'ps', '-a', '-q', '--filter', 'volume=' + PG_VOLUME]).split()
    if not ids:
        return set()
    # Inventory other volume users without copying their environment or logs.
    template = '{"id":{{json .Id}},"running":{{json .State.Running}},"paused":{{json .State.Paused}},"restarting":{{json .State.Restarting}}}'
    records = [json.loads(line) for line in run(['docker', 'inspect', '--format', template, *ids]).splitlines()]
    # Paused and restarting containers still own a live PostgreSQL process.
    return {c['id'] for c in records if c.get('running') or c.get('paused') or c.get('restarting')}


def ensure_no_writer(run):
    if running_volume_users(run):
        raise StartError('A PostgreSQL volume user is still running; a second server will not be started.')


def owned_container(run, name, stage, project, service):
    detail = inspect(run, name)
    labels = detail.get('Config', {}).get('Labels') or {}
    if (labels.get('com.docker.compose.project') != project or labels.get('com.docker.compose.service') != service
            or labels.get('com.docker.compose.project.working_dir') != str(stage)):
        raise StartError('A reserved container is not owned by this staged configuration.')
    return detail


def wait_healthy(run, reference, label, timeout=75):
    deadline = time.monotonic() + timeout
    next_update = time.monotonic() + 15
    while time.monotonic() < deadline:
        detail = inspect(run, reference)
        state = detail['State']
        if not state.get('Running') or state.get('Restarting'):
            raise StartError(label + ' exited during private startup.')
        health = state.get('Health', {}).get('Status')
        if health == 'healthy':
            return
        if health == 'unhealthy':
            raise StartError(label + ' did not pass its private health check.')
        if time.monotonic() >= next_update:
            report('Still waiting for ' + label + '...')
            next_update = time.monotonic() + 15
        time.sleep(0.3)
    raise StartError(label + ' did not become healthy before the startup deadline.')


def restore_restart_policy(run, old_id, policy):
    name = policy.get('Name') or 'no'
    retries = policy.get('MaximumRetryCount', 0)
    if name == 'on-failure' and retries:
        name += ':' + str(retries)
    run(['docker', 'update', '--restart=' + name, old_id])


def rollback(run, stage, checkpoint, resources_may_exist):
    errors = []
    if resources_may_exist:
        names = object_names(run, 'container')
        for service, name in [('nginx', APP_NAMES['nginx']), ('next', APP_NAMES['next']),
                              ('django', APP_NAMES['django']), ('caddy', EDGE_NAME), ('postgres', APP_NAMES['postgres'])]:
            if name not in names:
                continue
            try:
                project = EDGE_PROJECT if service == 'caddy' else APP_PROJECT
                detail = owned_container(run, name, stage, project, service)
                run(['docker', 'stop', '--time', '60' if service == 'postgres' else '10', detail['Id']], timeout=75)
                if inspect(run, detail['Id'])['State'].get('Running'):
                    raise StartError('A new private container could not be confirmed stopped.')
            except Exception:
                errors.append(name)
    # Never trust a successful Docker stop message alone. Re-enumerate the volume.
    old_id = checkpoint['old_id']
    writers = running_volume_users(run)
    if writers - {old_id}:
        raise StartError('Rollback left the old database stopped because another volume user is still running.')
    if not inspect(run, old_id)['State'].get('Running'):
        ensure_no_writer(run)
        run(['docker', 'start', old_id])
        deadline = time.monotonic() + 45
        while True:
            if not inspect(run, old_id)['State'].get('Running'):
                raise StartError('The original PostgreSQL container could not be restarted.')
            try:
                run(['docker', 'exec', old_id, 'sh', '-c',
                     'exec pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"'], timeout=5)
                break
            except StartError:
                if time.monotonic() >= deadline:
                    raise StartError('The original database restarted but is not accepting connections.') from None
                time.sleep(0.3)
    restore_restart_policy(run, old_id, checkpoint['old_restart_policy'])
    if errors:
        raise StartError('The original database was restarted, but some private containers need review.')


def verify_runtime_topology(run, ids):
    for service, reference in ids.items():
        detail = inspect(run, reference)
        expected = {'codex-christi-ingress-network'} if service == 'caddy' else (
            NETWORKS if service == 'nginx' else {'codex-christi-network'})
        if set(detail['NetworkSettings']['Networks']) != expected:
            raise StartError('A private container joined an unexpected network.')
        if service != 'caddy' and detail['HostConfig'].get('PortBindings'):
            raise StartError('A private application container unexpectedly publishes a port.')
    for name in NETWORKS:
        detail = json.loads(run(['docker', 'network', 'inspect', name]))[0]
        if detail.get('Internal') is not True:
            raise StartError('A created private network permits external routing.')
    ports = inspect(run, ids['caddy'])['HostConfig'].get('PortBindings') or {}
    if ports != {'443/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '8443'}]}:
        raise StartError('The running preview listener is not limited to loopback port 8443.')
    if running_volume_users(run) != {ids['postgres']}:
        raise StartError('The database volume does not have exactly the expected running server.')


def run_start(stage_string, manifest):
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise SystemExit('Run the private startup on Leaseweb through the Mac helper and sudo.')
    stage = Path(stage_string)
    if stage.parent != PROJECT / 'app' or not re.fullmatch(r'deployment-private-[a-zA-Z0-9_]+', stage.name):
        raise SystemExit('Use the exact staged private configuration directory printed by preparation.')
    if stage.is_symlink() or not stage.is_dir() or stage.resolve() != stage:
        raise SystemExit('The staged private configuration directory is unavailable or redirected.')
    os.umask(0o077)
    owner = pwd.getpwnam('codex-christi')
    lock_fd = os.open(PROJECT / 'app/private-runtime-start.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(lock_fd)
        raise SystemExit('Another private startup is already running.') from None
    backup = Path(tempfile.mkdtemp(prefix='private-start-checkpoint-', dir=PROJECT / 'backups'))
    log_path = backup / 'startup.log'
    journal = {'stage': str(stage), 'phase': 'preflight', 'resources_may_exist': False}
    checkpoint = None
    old_policy_may_have_changed = False
    resources_may_exist = False
    previous_handlers = {}
    def interrupted(signum, frame):
        raise StartInterrupted('Private startup was interrupted; preserving the database checkpoint.')
    for name in ['SIGHUP', 'SIGTERM', 'SIGINT']:
        number = getattr(signal, name)
        previous_handlers[number] = signal.signal(number, interrupted)
    with log_path.open('x') as log:
        def run(command, timeout=45, input=None):
            result = subprocess.run(command, cwd=stage, input=input, capture_output=True, text=True,
                timeout=timeout, env={'PATH': os.environ['PATH'], 'HOME': '/root'})
            log.write(result.stdout)
            log.write(result.stderr)
            log.flush()
            if result.returncode:
                raise StartError('A private startup check failed; details remain in the private log.')
            return result.stdout

        try:
            report('Checking the staged configuration, image pins, and unused private resource names...')
            preflight(run, stage, manifest)
            report('Checking the existing database and making a fresh private checkpoint...')
            checkpoint = checkpoint_existing(run, backup, stage, log)
            journal['checkpoint'] = checkpoint
            journal['phase'] = 'checkpoint-complete'
            write_json(backup / 'state.json', journal)
            assert_no_clients(run, checkpoint['old_id'])
            report('Stopping the old rehearsal server before handing over its existing data volume...')
            old_policy_may_have_changed = True
            journal['phase'] = 'old-server-stop'
            write_json(backup / 'state.json', journal)
            run(['docker', 'update', '--restart=no', checkpoint['old_id']])
            run(['docker', 'stop', '--time', '60', checkpoint['old_id']], timeout=75)
            ensure_no_writer(run)
            if inspect(run, checkpoint['old_id'])['State'].get('ExitCode') != 0:
                raise StartError('The original database did not exit cleanly; the handover has stopped.')
            resources_may_exist = True
            journal.update(phase='create-private-resources', resources_may_exist=True)
            write_json(backup / 'state.json', journal)
            report('Creating the two reviewed private networks and stopped project containers...')
            run(['docker', 'compose', '--env-file', '.env', '-f', 'compose.yaml', 'create'], timeout=60)
            run(['docker', 'compose', '--env-file', '.env', '-f', 'edge.compose.yaml', 'create'], timeout=60)
            ids = {service: owned_container(run, name, stage, APP_PROJECT, service)['Id'] for service, name in APP_NAMES.items()}
            ids['caddy'] = owned_container(run, EDGE_NAME, stage, EDGE_PROJECT, 'caddy')['Id']
            journal.update(phase='start-private-services', container_ids=ids)
            write_json(backup / 'state.json', journal)
            ensure_no_writer(run)
            report('Starting the restored PostgreSQL server...')
            run(['docker', 'start', ids['postgres']])
            wait_healthy(run, ids['postgres'], 'PostgreSQL')
            report('Starting private Caddy, Django, Next.js, and then Nginx...')
            run(['docker', 'start', ids['caddy']])
            for service, label in [('django', 'Django'), ('next', 'Next.js'), ('nginx', 'Nginx')]:
                run(['docker', 'start', ids[service]])
                wait_healthy(run, ids[service], label)
            verify_runtime_topology(run, ids)
            report('Checking real HTTPS routing, restored data, and blocked private actions...')
            checks = verify_connected(run, backup, log)
            if (checks.get('public_tables') != checkpoint['public_tables']
                    or checks.get('migration_records') != checkpoint['migrations']):
                raise StartError('Database table or migration counts changed during the private handover.')
            verify_runtime_topology(run, ids)
            if inspect(run, checkpoint['old_id'])['State'].get('Running'):
                raise StartError('The original rehearsal server unexpectedly restarted.')
            journal.update(phase='private-integration-passed', checks=checks)
            write_json(backup / 'state.json', journal)
            report('Private connected integration=OK')
            report('Caddy to Nginx HTTPS and both domain routes=OK')
            report('Next.js readiness and actual static assets=OK')
            report('Django product API and read-only database session=OK')
            report('Private action guards=OK')
            report('PostgreSQL running servers on restored volume=1')
            report('Original rehearsal container=retained, stopped, automatic restart disabled')
            report('Private configuration directory: ' + str(stage))
            report('Fresh checkpoint directory: ' + str(backup))
            report('Public DNS and firewall=unchanged; preview=127.0.0.1:8443')
        except BaseException as error:
            # Repeated terminal signals must not interrupt the single-writer
            # checks while rollback is stopping the replacement PostgreSQL.
            for number in previous_handlers:
                signal.signal(number, signal.SIG_IGN)
            traceback.print_exc(file=log)
            log.flush()
            journal['phase'] = 'startup-stopped'
            if old_policy_may_have_changed and checkpoint:
                report('Private startup stopped; restoring the original database container safely...')
                try:
                    rollback(run, stage, checkpoint, resources_may_exist)
                    journal['phase'] = 'rolled-back-to-original-database'
                    report('Original database container=running; private services=stopped')
                except BaseException:
                    traceback.print_exc(file=log)
                    journal['phase'] = 'rollback-needs-review'
                    report('Rollback needs review; a second database server has not been started.')
            reason = str(error) if isinstance(error, (StartError, StartInterrupted, CheckpointError, ProbeError)) else 'A checkpoint or private integration check stopped; details remain private.'
            report('Startup stopped: ' + reason)
            report('Checkpoint and diagnostic directory: ' + str(backup))
            try:
                write_json(backup / 'state.json', journal)
            except OSError:
                traceback.print_exc(file=log)
            raise SystemExit(1)
        finally:
            for root, directories, files in os.walk(backup):
                for name in files:
                    path = Path(root) / name
                    os.chmod(path, 0o600)
                    os.chown(path, owner.pw_uid, owner.pw_gid)
                for name in directories:
                    path = Path(root) / name
                    os.chmod(path, 0o700)
                    os.chown(path, owner.pw_uid, owner.pw_gid)
            os.chmod(backup, 0o700)
            os.chown(backup, owner.pw_uid, owner.pw_gid)
            for number, handler in previous_handlers.items():
                signal.signal(number, handler)
            os.close(lock_fd)
