"""Controlled, PostgreSQL-only handover for the backend developer's runtime.

The Mac helper supplies these reviewed templates. Secrets stay on the VPS,
the source checkout is preserved, and no build or migration runs automatically.
"""

import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import signal
import subprocess
import sys
import tempfile
import time
import traceback

from private_runtime_checkpoint import CheckpointError, checkpoint_existing, assert_no_clients
from private_runtime_start import (
    StartError, StartInterrupted, report, read_env, private_read, write_json,
    inspect, object_names, owned_container, running_volume_users,
    ensure_no_writer, restore_restart_policy, wait_healthy,
)

PROJECT = Path('/home/codex-christi')
RUNTIME = PROJECT / 'app/backend-runtime'
COMPOSE_PROJECT = 'codex-christi-backend'
NAMES = {'postgres': 'codex-christi-postgres', 'django': 'codex-christi-django'}
NETWORK = 'codex-christi-network'
PG_VOLUME = 'codex-christi-postgres-rehearsal-data'
IMAGES = {
    'DJANGO_IMAGE': 'sha256:ca3edf0c0f30a8419a746547dfe267924a98db5f5aac2e31a9963f2e96bb19f2',
    'POSTGRES_IMAGE': 'postgres@sha256:e7d9e6aac7fe3232f7661da103aebc0ce38b04105b46af5e9edd5ef6bc343f20',
}

DEVELOPER_NOTES = '''# Codex Christi backend runtime

Source workspace: /home/codex-christi/app/backend
Restored source revision: f3c137d8f304ebcd9c2743bcc15195353a190359
Runtime configuration: /home/codex-christi/app/backend-runtime

Run service commands from the runtime directory:

```sh
cd /home/codex-christi/app/backend-runtime
sudo docker compose --env-file .env -f compose.yaml ps
sudo docker compose --env-file .env -f compose.yaml logs --tail 100 django
sudo docker compose --env-file .env -f compose.yaml exec django python manage.py check
sudo docker compose --env-file .env -f compose.yaml exec postgres sh -c 'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

The Django connection is writable. The data volume is the existing restored
PostgreSQL volume. The old rehearsal container is retained stopped with its
automatic restart disabled; never start it while this PostgreSQL server runs.

The running Django image contains the archived deployed source. Editing the
source checkout does not change that image. Build a separate candidate image
from reviewed source and validate it before replacing the verified image pin.
This handoff performs no build, data restore, schema migration, or Git push.

The Git bundle restored source/history but did not establish the authoritative
Git origin URL. Verify that URL before configuring a remote or pulling/pushing.
The existing source checkout environment was preserved. Runtime secrets live in
secrets/django.env and secrets/postgres.env; do not paste them into messages.

Both services are persistent and private. No host ports are published. Supplier,
email, object storage, and other external connections remain blocked by the
internal network. Testing those integrations is a separate coordinated step.
Next.js and its Prisma SQLite catalog belong to a separate deployment.

The database comes from the captured Hetzner snapshot and runs the rehearsed
PostgreSQL 14.25 patch release. Final live-data synchronization remains pending.
The Django image preserves its current settings, including hardcoded DEBUG and
broad Host/CORS settings; fix and test those before public exposure.
'''

BACKEND_PROBE_COMMON = r'''
import contextlib
import http.client
import json
import os
import signal
import sys
import time

_phase = "wsgi"
_http_status = None
_route_resolved = False
_body_format = "unknown"

def deadline(signum, frame):
    raise TimeoutError("Backend check exceeded its deadline")

def database_metadata(expected_host, expected_read_only):
    global _phase
    _phase = "wsgi"
    from codex_christi_backend.wsgi import application
    from django.db import connection
    _phase = "database_wiring"
    expected = {
        "ENGINE": "django.db.backends.postgresql", "HOST": expected_host, "PORT": "5432",
        "NAME": os.environ["POSTGRES_DB"], "USER": os.environ["POSTGRES_USER"],
        "PASSWORD": os.environ["POSTGRES_PASSWORD"],
    }
    if not callable(application) or any(str(connection.settings_dict.get(k, "")) != v for k, v in expected.items()):
        raise RuntimeError("Backend database wiring differs")
    try:
        with connection.cursor() as cursor:
            _phase = "database_mode"
            cursor.execute("SET statement_timeout = '5s'")
            cursor.execute("SHOW transaction_read_only")
            if cursor.fetchone()[0] != expected_read_only:
                raise RuntimeError("Backend database transaction mode differs")
            cursor.execute("SHOW server_version")
            version = cursor.fetchone()[0].split()[0]
            if version != "14.25":
                raise RuntimeError("Backend PostgreSQL version differs")
            _phase = "database_counts"
            cursor.execute("SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")
            tables = cursor.fetchone()[0]
            cursor.execute("SELECT count(*) FROM django_migrations")
            migrations = cursor.fetchone()[0]
    finally:
        connection.close()
    return {"database_wiring": True, "postgres_version": version,
            "public_tables": tables, "migration_records": migrations}

def product_route():
    global _phase, _route_resolved
    _phase = "route_resolution"
    from django.urls import reverse, resolve
    path = reverse("product-all_products")
    if (not isinstance(path, str) or not path.startswith("/api/v1/product/")
            or any(c in path for c in "?#\r\n") or len(path) > 512):
        raise RuntimeError("Backend product route is outside the expected API")
    match = resolve(path)
    if (getattr(match.func, "actions", {}).get("get") != "all_products"
            or getattr(getattr(match.func, "cls", None), "__name__", None) != "ProductViewSet"):
        raise RuntimeError("Backend product route resolves to an unexpected action")
    _route_resolved = True
    return path

def validate_product(status, content_type, raw):
    global _phase, _http_status, _body_format
    _http_status = status
    mime = content_type.partition(";")[0].strip().lower()
    _body_format = "json" if mime == "application/json" else "html" if mime == "text/html" else "other"
    _phase = "product_status"
    if status != 200 or mime != "application/json":
        raise RuntimeError("Backend product API did not return HTTP 200 JSON")
    _phase = "product_json"
    body = json.loads(raw)
    data = body.get("data") if isinstance(body, dict) else None
    if (not isinstance(body, dict) or body.get("success") is not True or not isinstance(data, dict)
            or type(data.get("count")) is not int or data["count"] < 0
            or type(data.get("current_page")) is not int or data["current_page"] != 1
            or not isinstance(data.get("results"), list) or len(data["results"]) > 1):
        raise RuntimeError("Backend product API JSON did not match its contract")

def emit_diagnostic(error):
    # Fixed fields only: no exception text, SQL, response bodies or credentials.
    print("CODEX_BACKEND_DIAGNOSTIC=" + json.dumps({
        "stage": _phase, "exception": type(error).__name__,
        "http_status": _http_status, "route_resolved": _route_resolved,
        "body_format": _body_format,
    }), file=sys.stderr, flush=True)
'''

BACKEND_PROBE = BACKEND_PROBE_COMMON + r'''
signal.signal(signal.SIGALRM, deadline)
signal.alarm(40)
try:
    with contextlib.redirect_stdout(sys.stderr):
        metadata = database_metadata("postgres", "off")
        path = product_route()
        _phase = "product_http"
        ready_by = time.monotonic() + 15
        while True:
            client = http.client.HTTPConnection("127.0.0.1", 80, timeout=3)
            try:
                client.request("GET", path + "?page_size=1", headers={
                    "Host": "codex-web", "Accept-Encoding": "identity", "Connection": "close",
                })
                response = client.getresponse()
                _http_status = response.status
                raw = response.read(2 * 1024 * 1024 + 1)
                if len(raw) > 2 * 1024 * 1024:
                    raise RuntimeError("Backend API response exceeded its limit")
                validate_product(response.status, response.getheader("Content-Type", ""), raw)
                break
            except (OSError, http.client.HTTPException):
                if time.monotonic() >= ready_by:
                    raise
                time.sleep(0.2)
            finally:
                client.close()
    print(json.dumps({**metadata, "writable_connection": True,
                      "product_api": 200, "resolved_route": path}))
except BaseException as error:
    emit_diagnostic(error)
    raise
finally:
    signal.alarm(0)
'''

READONLY_API_PREFLIGHT = BACKEND_PROBE_COMMON + r'''
signal.signal(signal.SIGALRM, deadline)
signal.alarm(40)
try:
    with contextlib.redirect_stdout(sys.stderr):
        metadata = database_metadata("127.0.0.1", "on")
        path = product_route()
        _phase = "product_view"
        from django.test import Client
        from django.db import connections
        try:
            response = Client(raise_request_exception=False).get(
                path + "?page_size=1", HTTP_HOST="codex-web")
            raw = response.content
            _http_status = response.status_code
            if len(raw) > 2 * 1024 * 1024:
                raise RuntimeError("Backend API response exceeded its limit")
            validate_product(response.status_code, response.get("Content-Type", ""), raw)
        finally:
            connections.close_all()
    print(json.dumps({**metadata, "read_only_database": True,
                      "product_api": 200, "resolved_route": path}))
except BaseException as error:
    emit_diagnostic(error)
    raise
finally:
    signal.alarm(0)
'''


def backend_diagnostic_summaries(text):
    """Return fixed-field probe summaries without printing private error text."""
    stages = {'wsgi', 'database_wiring', 'database_mode', 'database_counts',
              'route_resolution', 'product_http', 'product_view', 'product_status', 'product_json'}
    exceptions = {'RuntimeError', 'ValueError', 'TypeError', 'KeyError', 'AttributeError',
                  'JSONDecodeError', 'NoReverseMatch', 'Resolver404', 'OperationalError',
                  'ProgrammingError', 'InterfaceError', 'DatabaseError', 'ImproperlyConfigured',
                  'ModuleNotFoundError', 'ImportError', 'TimeoutError', 'ConnectionRefusedError',
                  'DisallowedHost'}
    summaries = []
    for line in text.splitlines():
        if not line.startswith('CODEX_BACKEND_DIAGNOSTIC=') or len(line) > 2000:
            continue
        try:
            record = json.loads(line.partition('=')[2])
        except ValueError:
            continue
        if not isinstance(record, dict) or record.get('stage') not in stages:
            continue
        name = record.get('exception') if record.get('exception') in exceptions else 'OtherException'
        status = record.get('http_status')
        http = str(status) if type(status) is int and 100 <= status <= 599 else 'unavailable'
        body = record.get('body_format') if record.get('body_format') in {'json', 'html', 'other', 'unknown'} else 'unknown'
        summaries.append('Backend check: stage=' + record['stage'] + '; exception=' + name
                         + '; HTTP=' + http + '; body=' + body)
    return summaries[-4:]



def _write_new(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'wb') as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())


def _env_bytes(values):
    for key, value in values.items():
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key) or any(c in value for c in '\r\n\x00'):
            raise StartError('A backend environment value cannot be represented safely.')
    return ''.join(key + '=' + value + '\n' for key, value in sorted(values.items())).encode()


def _verify_source(run, stage, templates):
    if set(templates) != {'compose.yaml', 'README.md'} or any(not isinstance(v, str) or not v or len(v) > 200_000 for v in templates.values()):
        raise StartError('The backend handoff package contains unexpected templates.')
    images = read_env(stage / '.env')
    if any(images.get(key) != expected for key, expected in IMAGES.items()):
        raise StartError('The verified backend image pins differ from the prepared VPS setup.')
    for reference in IMAGES.values():
        image = json.loads(run(['docker', 'image', 'inspect', '--format',
            '{"id":{{json .Id}},"os":{{json .Os}},"arch":{{json .Architecture}}}', reference]))
        if image.get('os') != 'linux' or image.get('arch') != 'amd64' or (reference.startswith('sha256:') and image.get('id') != reference):
            raise StartError('A backend image differs from the verified Linux amd64 artifact.')
    if object_names(run, 'container') & set(NAMES.values()) or NETWORK in object_names(run, 'network'):
        raise StartError('A reserved backend container or network already exists; preserve it for review.')
    if RUNTIME.exists() or RUNTIME.is_symlink():
        raise StartError('The stable backend runtime directory already exists; it was preserved.')
    postgres = read_env(stage / 'secrets/postgres.env')
    django = read_env(stage / 'secrets/django.env')
    required = {'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD'}
    if set(postgres) != required or any(not postgres[key] or django.get(key) != postgres[key] for key in required):
        raise StartError('The staged backend database credentials do not match.')
    django.update(POSTGRES_HOST='postgres', POSTGRES_PORT='5432', APP_PORT='80',
                  POSTGRES_ENGINE='django.db.backends.postgresql', DEVPROD='production',
                  DJANGO_SETTINGS_MODULE='codex_christi_backend.settingss.production',
                  PGOPTIONS='-c default_transaction_read_only=off')
    return postgres, django


def _verify_compose(run):
    config = json.loads(run(['docker', 'compose', '--env-file', '.env', '-f', 'compose.yaml', 'config', '--format', 'json']))
    if config.get('name') != COMPOSE_PROJECT or set(config['services']) != set(NAMES):
        raise StartError('The backend Compose project contains unexpected services.')
    expected_images = {'postgres': IMAGES['POSTGRES_IMAGE'], 'django': IMAGES['DJANGO_IMAGE']}
    for service, definition in config['services'].items():
        if (definition.get('container_name') != NAMES[service] or definition.get('image') != expected_images[service]
                or definition.get('ports') or definition.get('build') or definition.get('privileged')
                or definition.get('network_mode') or definition.get('restart') != 'unless-stopped'
                or definition.get('pull_policy') != 'never'):
            raise StartError('The backend runtime would expose a port, rebuild, or change its verified service setup.')
    networks = config.get('networks') or {}
    if len(networks) != 1 or next(iter(networks.values())).get('name') != NETWORK or next(iter(networks.values())).get('internal') is not True:
        raise StartError('The backend network is not the reviewed private application network.')
    volume = config.get('volumes', {}).get('postgres-data', {})
    if volume.get('external') is not True or volume.get('name') != PG_VOLUME:
        raise StartError('The backend PostgreSQL volume reference changed.')
    if config['services']['django'].get('environment', {}).get('PGOPTIONS') != '-c default_transaction_read_only=off':
        raise StartError('The backend developer connection is not configured writable.')


def _verify_topology(run, ids):
    network = json.loads(run(['docker', 'network', 'inspect', NETWORK]))[0]
    if network.get('Internal') is not True:
        raise StartError('The backend network permits unexpected external routing.')
    for service, reference in ids.items():
        detail = inspect(run, reference)
        if (set(detail['NetworkSettings']['Networks']) != {NETWORK}
                or detail['HostConfig'].get('PortBindings')
                or detail['HostConfig'].get('RestartPolicy', {}).get('Name') != 'unless-stopped'):
            raise StartError('A backend service differs from the private persistent runtime setup.')
        if service == 'postgres':
            mounts = detail.get('Mounts') or []
            if len(mounts) != 1 or mounts[0].get('Name') != PG_VOLUME or mounts[0].get('Destination') != '/var/lib/postgresql/data' or mounts[0].get('RW') is not True:
                raise StartError('The backend database is not using its existing restored data volume.')
    if running_volume_users(run) != {ids['postgres']}:
        raise StartError('The PostgreSQL data volume does not have exactly the intended running server.')


def _verify_backend(run, checkpoint):
    result = json.loads(run(['docker', 'exec', NAMES['django'], 'python', '-B', '-c', BACKEND_PROBE], timeout=50))
    if (result.get('database_wiring') is not True or result.get('writable_connection') is not True
            or result.get('product_api') != 200 or result.get('postgres_version') != '14.25'
            or result.get('public_tables') != checkpoint['public_tables']
            or result.get('migration_records') != checkpoint['migrations']):
        raise StartError('The backend API or restored database check did not match the verified handoff.')
    return result


def _wait_original(run, original):
    deadline = time.monotonic() + 45
    while True:
        if not inspect(run, original)['State'].get('Running'):
            raise StartError('The original PostgreSQL container did not remain running during recovery.')
        try:
            run(['docker', 'exec', original, 'sh', '-c', 'exec pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"'], timeout=5)
            return
        except StartError:
            if time.monotonic() >= deadline:
                raise StartError('The original PostgreSQL container is not accepting connections after recovery.') from None
            time.sleep(0.3)


def rollback_backend(run, checkpoint, resources_may_exist):
    errors = []
    if resources_may_exist:
        names = object_names(run, 'container')
        for service in ('django', 'postgres'):
            if NAMES[service] not in names:
                continue
            try:
                detail = owned_container(run, NAMES[service], RUNTIME, COMPOSE_PROJECT, service)
                run(['docker', 'update', '--restart=no', detail['Id']])
                run(['docker', 'stop', '--time', '60' if service == 'postgres' else '10', detail['Id']], timeout=75)
                if inspect(run, detail['Id'])['State'].get('Running'):
                    raise StartError('A replacement backend container could not be confirmed stopped.')
            except Exception:
                errors.append(service)
        if NAMES['postgres'] in names:
            candidate = owned_container(run, NAMES['postgres'], RUNTIME, COMPOSE_PROJECT, 'postgres')
            state = candidate['State']
            if (candidate['HostConfig'].get('RestartPolicy', {}).get('Name') != 'no'
                    or state.get('Running') or state.get('Paused') or state.get('Restarting')):
                raise StartError('Recovery kept the original database stopped until the replacement is stopped with automatic restart disabled.')
    original = checkpoint['old_id']
    if running_volume_users(run) - {original}:
        raise StartError('Recovery kept the original database stopped because another volume user is still running.')
    if not inspect(run, original)['State'].get('Running'):
        ensure_no_writer(run)
        run(['docker', 'start', original])
    _wait_original(run, original)
    restore_restart_policy(run, original, checkpoint['old_restart_policy'])
    if errors:
        raise StartError('The original database is running, but replacement backend containers need review.')


def _own_tree(root, owner):
    if not root.exists():
        return
    for directory, directories, files in os.walk(root):
        for name in files:
            path = Path(directory) / name
            os.chmod(path, 0o600)
            os.chown(path, owner.pw_uid, owner.pw_gid)
        for name in directories:
            path = Path(directory) / name
            os.chmod(path, 0o700)
            os.chown(path, owner.pw_uid, owner.pw_gid)
    os.chmod(root, 0o700)
    os.chown(root, owner.pw_uid, owner.pw_gid)


def run_backend(stage_string, templates):
    if sys.platform != 'linux' or os.geteuid() != 0:
        raise SystemExit('Run the backend handoff on Leaseweb through the Mac helper and sudo.')
    stage = Path(stage_string)
    if (stage.parent != PROJECT / 'app' or not re.fullmatch(r'deployment-private-[a-zA-Z0-9_]+', stage.name)
            or stage.is_symlink() or not stage.is_dir() or stage.resolve() != stage):
        raise SystemExit('Use the exact private configuration directory printed by VPS preparation.')
    os.umask(0o077)
    owner = pwd.getpwnam('codex-christi')
    lock_fd = os.open(PROJECT / 'app/private-runtime-start.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(lock_fd)
        raise SystemExit('Another private startup or backend handoff is already running.') from None
    backup = Path(tempfile.mkdtemp(prefix='backend-handoff-checkpoint-', dir=PROJECT / 'backups'))
    log_path = backup / 'startup.log'
    journal = {'source_stage': str(stage), 'runtime': str(RUNTIME), 'phase': 'preflight', 'resources_may_exist': False}
    checkpoint = None
    old_policy_may_have_changed = False
    resources_may_exist = False
    runtime_created = False
    previous_handlers = {}
    def interrupted(signum, frame):
        raise StartInterrupted('The backend handoff was interrupted; preserving its checkpoint.')
    for name in ('SIGHUP', 'SIGTERM', 'SIGINT'):
        number = getattr(signal, name)
        previous_handlers[number] = signal.signal(number, interrupted)
    with log_path.open('x') as log:
        def run(command, timeout=45, input=None):
            result = subprocess.run(command, cwd=RUNTIME if runtime_created else stage,
                input=input, capture_output=True, text=True, timeout=timeout,
                env={'PATH': os.environ['PATH'], 'HOME': '/root'})
            log.write(result.stdout)
            log.write(result.stderr)
            log.flush()
            if result.returncode:
                for summary in backend_diagnostic_summaries(result.stderr):
                    report(summary)
                raise StartError('A backend handoff check failed; details remain in the private log.')
            return result.stdout
        try:
            report('Checking the verified backend images and unused semantic service names...')
            postgres, django = _verify_source(run, stage, templates)
            RUNTIME.mkdir(mode=0o700)
            runtime_created = True
            for name, content in templates.items():
                _write_new(RUNTIME / name, content.encode())
            _write_new(RUNTIME / '.env', _env_bytes(IMAGES))
            _write_new(RUNTIME / 'secrets/postgres.env', _env_bytes(postgres))
            _write_new(RUNTIME / 'secrets/django.env', _env_bytes(django))
            _write_new(RUNTIME / 'DEVELOPER.md', DEVELOPER_NOTES.encode())
            _verify_compose(run)
            report('Backing up PostgreSQL databases and roles for the backend handoff...')
            checkpoint = checkpoint_existing(run, backup, RUNTIME, log, include_catalog=False)
            journal.update(phase='checkpoint-complete', checkpoint=checkpoint)
            write_json(backup / 'state.json', journal)
            assert_no_clients(run, checkpoint['old_id'])
            report('Stopping the old rehearsal server before reusing its existing PostgreSQL volume...')
            old_policy_may_have_changed = True
            journal['phase'] = 'old-server-stop'
            write_json(backup / 'state.json', journal)
            run(['docker', 'update', '--restart=no', checkpoint['old_id']])
            run(['docker', 'stop', '--time', '60', checkpoint['old_id']], timeout=75)
            ensure_no_writer(run)
            if inspect(run, checkpoint['old_id'])['State'].get('ExitCode') != 0:
                raise StartError('The original PostgreSQL server did not exit cleanly; handoff stopped.')
            resources_may_exist = True
            journal.update(phase='create-backend-services', resources_may_exist=True)
            write_json(backup / 'state.json', journal)
            report('Creating the private backend network and two persistent services...')
            run(['docker', 'compose', '--env-file', '.env', '-f', 'compose.yaml', 'create'], timeout=60)
            ids = {service: owned_container(run, name, RUNTIME, COMPOSE_PROJECT, service)['Id'] for service, name in NAMES.items()}
            journal.update(phase='start-backend-services', container_ids=ids)
            write_json(backup / 'state.json', journal)
            ensure_no_writer(run)
            run(['docker', 'start', ids['postgres']])
            wait_healthy(run, ids['postgres'], 'PostgreSQL')
            run(['docker', 'start', ids['django']])
            wait_healthy(run, ids['django'], 'Django')
            _verify_topology(run, ids)
            report('Checking the real Django API and writable restored database connection...')
            checks = _verify_backend(run, checkpoint)
            _verify_topology(run, ids)
            old = inspect(run, checkpoint['old_id'])
            if old['State'].get('Running') or old['HostConfig'].get('RestartPolicy', {}).get('Name') != 'no':
                raise StartError('The original PostgreSQL recovery container is not safely retained stopped.')
            journal.update(phase='backend-handoff-ready', checks=checks)
            write_json(backup / 'state.json', journal)
            report('Backend developer runtime=ready')
            report('Django container: ' + NAMES['django'])
            report('PostgreSQL container: ' + NAMES['postgres'])
            report('Django API=HTTP 200; restored database connection=writable')
            report('PostgreSQL running servers on restored volume=1')
            report('Original rehearsal container=retained stopped; automatic restart disabled')
            report('Backend runtime directory: ' + str(RUNTIME))
            report('Backend source workspace: ' + str(PROJECT / 'app/backend'))
            report('Fresh checkpoint directory: ' + str(backup))
            report('Developer commands: ' + str(RUNTIME / 'DEVELOPER.md'))
            report('Next.js and SQLite=unchanged; host ports, DNS, and firewall=unchanged')
        except BaseException as error:
            for number in previous_handlers:
                signal.signal(number, signal.SIG_IGN)
            traceback.print_exc(file=log)
            log.flush()
            journal['phase'] = 'handoff-stopped'
            if old_policy_may_have_changed and checkpoint:
                report('Backend handoff stopped; safely recovering the original database container...')
                try:
                    rollback_backend(run, checkpoint, resources_may_exist)
                    journal['phase'] = 'rolled-back-to-original-database'
                    report('Original PostgreSQL=running; replacement backend services=stopped')
                except BaseException:
                    traceback.print_exc(file=log)
                    journal['phase'] = 'rollback-needs-review'
                    report('Recovery needs review; the original server will not be started alongside another volume user.')
            reason = str(error) if isinstance(error, (StartError, StartInterrupted, CheckpointError)) else 'The backend handoff stopped; details remain in the private log.'
            report('Backend handoff stopped: ' + reason)
            report('Checkpoint and diagnostic directory: ' + str(backup))
            try:
                write_json(backup / 'state.json', journal)
            except OSError:
                traceback.print_exc(file=log)
            raise SystemExit(1)
        finally:
            _own_tree(backup, owner)
            if runtime_created:
                _own_tree(RUNTIME, owner)
            for number, handler in previous_handlers.items():
                signal.signal(number, handler)
            os.close(lock_fd)
