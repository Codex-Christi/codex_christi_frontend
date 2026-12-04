"""Build and rehearse the adopted frontend while its entrance stays private.

Only the owner invokes this module on the VPS. The existing release script
replaces Next.js and reloads Nginx. Database migrations and public activation
are outside this command.
"""

from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import shutil
import signal
import stat
import subprocess
import tarfile
import time

import private_release_cleanup as core
import private_install_probes as probes


PROJECT = Path('/home/codex-christi')
FRONTEND = PROJECT / 'codexchristi'
NGINX = PROJECT / 'codex-nginx'
EDGE = Path('/opt/jambo-codex-dev-edge')
REVISION = 'fbdb28f6c71e6b4830e5b4630e33728c29ed95f1'
PARENT = 'b07c226f3166bb19d83121d5b53ba6abb1d193f7'
BASELINE = 'e7a7599e93338d1d6b270d1aeee5f68d21e34848'
ADOPTION = '5a07e97a1b41'
RESUME_TOKEN = '903306d893a3'
NODE_IMAGE = ('node:26.13.1-bookworm-slim@sha256:'
              '5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1')
REPOSITORIES = {'frontend': (FRONTEND, PARENT, 'review/leaseweb'),
                'nginx': (NGINX, 'a29e36d4c389d07b2acb39b2d7f455fbf8a5047a', 'review/leaseweb'),
                'edge': (EDGE, 'e4a6c1438eb0b2076cecb380be06692ab9ee0065', 'main')}
FLAGS = ('PAYPAL_TX_LEDGER_RECOVERY_SCANNER_ENABLED', 'PAYPAL_TX_LEDGER_ENABLE_CAPTURE_ROUTE_RUNNER',
         'MERCHIZE_FULFILLMENT_PUSH_ENABLED', 'SHOP_OPS_ALLOW_LOCAL_PRODUCTION_MUTATIONS')
PUBLIC_KEYS = frozenset({
    'NEXT_PUBLIC_SITE_URL', 'NEXT_PUBLIC_SHOP_SITE_URL', 'NEXT_PUBLIC_DJANGO_API_BASE_URL',
    'NEXT_PUBLIC_PAYPAL_PAYMENT_MODE', 'NEXT_PUBLIC_PAYPAL_LIVE_CLIENT_ID',
    'NEXT_PUBLIC_PAYPAL_SANDBOX_CLIENT_ID', 'NEXT_PUBLIC_CART_KEY',
    'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_ORG_TOKEN', 'NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_SHOP_TOKEN'})
URLS = {'NEXT_PUBLIC_SITE_URL': {'https://codexchristi.org', 'https://www.codexchristi.org'},
        'NEXT_PUBLIC_SHOP_SITE_URL': {'https://codexchristi.shop', 'https://www.codexchristi.shop'},
        'NEXT_PUBLIC_DJANGO_API_BASE_URL': {'https://codexchristi.org/api', 'https://codexchristi.org/api/v1',
                                          'https://www.codexchristi.org/api', 'https://www.codexchristi.org/api/v1'}}
IMAGE_ID = re.compile(r'sha256:[a-f0-9]{64}')
LABEL = 'org.codex-christi.private-rehearsal'
MAX_SOURCE = 160 * 1024 * 1024


class RehearsalError(RuntimeError):
    """A fixed diagnostic which never contains environment or response values."""


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read(path, limit=2_000_000):
    path = Path(path)
    core.plain_directory(path.parent)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > limit:
            raise RehearsalError('A private rehearsal input has an unsupported type or size.')
        data = stream.read(limit + 1)
        if core.identity(before) != core.identity(os.fstat(stream.fileno())):
            raise RehearsalError('A private rehearsal input changed while being read.')
    if len(data) > limit or core.identity(before) != core.identity(path.lstat()):
        raise RehearsalError('A private rehearsal input changed while being read.')
    return data


def write(path, data, owner, mode=0o600):
    core.plain_directory(path.parent)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, 'wb') as output:
        os.fchown(output.fileno(), owner.pw_uid, owner.pw_gid)
        # Source files need their requested read/execute bits even while the
        # surrounding operator process uses the private-file umask 077.
        os.fchmod(output.fileno(), mode)
        output.write(data)
        output.flush()
        os.fsync(output.fileno())


def release_values(data):
    try:
        lines = data.decode().splitlines()
        values = dict(line.split('=', 1) for line in lines)
    except (ValueError, UnicodeError):
        raise RehearsalError('A retained release identifier file is invalid.') from None
    if (len(lines) != 3 or set(values) != {'DEPLOY_REVISION', 'DEPLOY_IMAGE', 'DATASTORE_CHECK_IMAGE'}
            or not re.fullmatch(r'[a-f0-9]{40}', values['DEPLOY_REVISION'])
            or any(not IMAGE_ID.fullmatch(values[key]) for key in ('DEPLOY_IMAGE', 'DATASTORE_CHECK_IMAGE'))):
        raise RehearsalError('A retained release identifier file is invalid.')
    return values


def public_settings(environment):
    if not isinstance(environment, dict) or any(environment.get(key) != 'false' for key in FLAGS):
        raise RehearsalError('The four private operation flags must remain disabled.')
    selected = {key: environment[key] for key in sorted(PUBLIC_KEYS) if key in environment}
    if any(not isinstance(value, str) or len(value) > 4096
           or any(ord(c) < 32 or ord(c) == 127 or c in '$`' for c in value)
           for value in selected.values()):
        raise RehearsalError('A public build setting has an unsupported representation.')
    if any(selected.get(key, '').removesuffix('/') not in allowed for key, allowed in URLS.items()):
        raise RehearsalError('The public site or API settings differ from the approved domains.')
    mode = selected.get('NEXT_PUBLIC_PAYPAL_PAYMENT_MODE')
    if mode not in {'sandbox', 'live'} or environment.get('PAYPAL_PAYMENT_MODE') != mode:
        raise RehearsalError('The browser and server payment settings do not match.')
    client = selected.get('NEXT_PUBLIC_PAYPAL_' + mode.upper() + '_CLIENT_ID', '')
    if (not re.fullmatch(r'[A-Za-z0-9_-]{1,512}', client)
            or environment.get('PAYPAL_' + mode.upper() + '_CLIENT_ID') != client
            or not selected.get('NEXT_PUBLIC_CART_KEY')):
        raise RehearsalError('The browser and server payment settings do not match.')
    return selected


def serialize_public(settings):
    # Match the literal representation used by the previously verified build.
    if any("'" in value for value in settings.values()):
        raise RehearsalError('A public build setting cannot be represented as literal dotenv data.')
    return ''.join(key + "='" + value + "'\n" for key, value in sorted(settings.items())).encode()


@contextmanager
def deployment_lock(owner):
    path = FRONTEND / '.deploy/deployment.lock'
    core.plain_directory(path.parent)
    try:
        os.fstat(9)
    except OSError:
        pass
    else:
        raise RehearsalError('The inherited deployment descriptor is already occupied.')
    existed = path.exists()
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid not in {0, owner.pw_uid} or info.st_mode & 0o022):
            raise RehearsalError('The frontend deployment lock has unexpected metadata.')
        if not existed:
            os.fchown(fd, owner.pw_uid, owner.pw_gid)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if fd != 9:
            os.dup2(fd, 9, inheritable=True)
            os.close(fd)
            fd = 9
        yield 9
    except BlockingIOError:
        raise RehearsalError('Another frontend release is running; the rehearsal did not start.') from None
    finally:
        os.close(fd)


@contextmanager
def cancellation():
    stopping = False
    def stop(number, frame):
        nonlocal stopping
        if not stopping:
            stopping = True
            raise RehearsalError('The rehearsal was interrupted; recovery checks are recorded in its checkpoint.')
    old = {number: signal.signal(number, stop) for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)}
    try:
        yield
    finally:
        for number, handler in old.items():
            signal.signal(number, handler)


class Context:
    def __init__(self, request, checkpoint, owner):
        self.request, self.checkpoint, self.owner = request, checkpoint, owner
        self.frontend_dir, self.nginx_dir, self.edge_dir = FRONTEND, NGINX, EDGE
        self.token = request['token']
        self.log = checkpoint / 'rehearsal.log'
        write(self.log, b'', owner)
        config = checkpoint / 'docker-config'
        config.mkdir(mode=0o700)
        os.chown(config, owner.pw_uid, owner.pw_gid)
        self.environment = {**core.ENVIRONMENT, 'DOCKER_HOST': 'unix:///var/run/docker.sock',
            'DOCKER_CONFIG': str(config), 'DOCKER_BUILDKIT': '1',
            'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null',
            'GIT_TERMINAL_PROMPT': '0', 'GIT_ASKPASS': '/bin/false',
            'GIT_SSH_COMMAND': '/bin/false', 'GIT_ALLOW_PROTOCOL': 'file'}
        self.first_checkpoint = None

    def capture(self, command, *, timeout=40, git_user=False, output=None, check=True):
        options = {'user': self.owner.pw_uid, 'group': self.owner.pw_gid, 'extra_groups': []} if git_user else {}
        result = subprocess.run(command, env=self.environment, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE if output is None else output, stderr=subprocess.PIPE,
            cwd=FRONTEND, timeout=timeout, **options)
        if result.returncode and check:
            raise RehearsalError('A private rehearsal metadata or configuration check failed.')
        if output is None and len(result.stdout) > 4_000_000:
            raise RehearsalError('A private rehearsal response exceeded its bound.')
        return result

    def git(self, directory, arguments, *, output=None):
        command = ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
                   '-c', 'credential.helper=', '-c', 'protocol.file.allow=always', '-C', str(directory), *arguments]
        return self.capture(command, git_user=True, output=output).stdout

    def docker(self, arguments, timeout=20, capture=True):
        permitted = arguments[:2] == ['container', 'inspect']
        permitted |= (arguments[:2] == ['cp', 'jambo-codex-dev-edge:/data/caddy/pki/authorities/local/root.crt']
                      and len(arguments) == 3 and Path(arguments[2]).parent == self.checkpoint)
        if not permitted:
            raise RehearsalError('A private HTTP probe requested an unsupported service operation.')
        return self.capture([*core.DOCKER, *arguments], timeout=timeout).stdout.decode()

    def execute(self, command, stage, timeout, *, output_path=None, extra_environment=None, inherited=False):
        print(stage + '...', flush=True)
        target = output_path or self.log
        flags = os.O_WRONLY | os.O_NOFOLLOW | (os.O_CREAT | os.O_EXCL if output_path else os.O_APPEND)
        fd = os.open(target, flags, 0o600)
        with os.fdopen(fd, 'ab') as output:
            os.fchown(output.fileno(), self.owner.pw_uid, self.owner.pw_gid)
            process = subprocess.Popen(command, cwd=FRONTEND, stdin=subprocess.DEVNULL,
                stdout=output, stderr=output, env={**self.environment, **(extra_environment or {})},
                start_new_session=True, pass_fds=(9,) if inherited else ())
            started = time.monotonic()
            try:
                while True:
                    try:
                        code = process.wait(timeout=15)
                        if code:
                            raise RehearsalError(stage + ' did not pass; inspect the private checkpoint.')
                        return
                    except subprocess.TimeoutExpired:
                        elapsed = int(time.monotonic() - started)
                        print(stage + ': still running (' + str(elapsed) + ' seconds)', flush=True)
                        if elapsed >= timeout:
                            raise RehearsalError(stage + ' exceeded its time limit.')
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                    deadline = time.monotonic() + 300
                    while process.poll() is None and time.monotonic() < deadline:
                        try:
                            process.wait(timeout=15)
                        except subprocess.TimeoutExpired:
                            print('Waiting for the interrupted command to finish recovery...', flush=True)
                    if process.poll() is None:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait(timeout=10)


def repository_state(ctx, frontend_revision):
    for role, (directory, revision, branch) in REPOSITORIES.items():
        expected = frontend_revision if role == 'frontend' else revision
        if (ctx.git(directory, ['rev-parse', 'HEAD']).decode().strip() != expected
                or ctx.git(directory, ['symbolic-ref', '--short', 'HEAD']).decode().strip() != branch
                or ctx.git(directory, ['status', '--porcelain=v1', '--untracked-files=normal']).strip()):
            raise RehearsalError('A project checkout differs from the reviewed clean source.')


def other_containers(rows):
    return {row['name']: row for row in rows if row['name'] != '/codex-christi-next'}


def protected_files():
    names = [FRONTEND / '.env.production', NGINX / '.env', EDGE / '.env',
             FRONTEND / '.env.preview', FRONTEND / 'compose.preview.json',
             NGINX / '.env.preview', NGINX / 'compose.preview.json',
             EDGE / '.env.preview', EDGE / 'compose.preview.json', EDGE / 'private/Caddyfile.preview']
    for directory in (NGINX / 'private/certs', EDGE / 'private/certs', NGINX / 'nginx', EDGE / 'config'):
        core.plain_directory(directory)
        names += [path for path in directory.rglob('*') if not path.is_dir()]
    return {str(path): (core.identity(path.lstat()), sha(read(path))) for path in names}


def compose(ctx, values, *, filename=None):
    environment = {**values, 'RUNTIME_ENV_FILE': str(FRONTEND / '.env.production')}
    command = [*core.DOCKER, 'compose', '--project-name', 'codex-christi-frontend',
               '--project-directory', str(FRONTEND), '--env-file', str(FRONTEND / '.deploy/current.env'),
               '-f', str(filename or FRONTEND / 'docker-compose.yml'), '--profile', 'verify', 'config', '--format', 'json']
    original = ctx.environment
    try:
        ctx.environment = {**original, **environment}
        return json.loads(ctx.capture(command).stdout)
    finally:
        ctx.environment = original


def compare_models(before, after, revision):
    # Before building, both models use the same retained image identifiers.
    before = json.loads(json.dumps(before))
    after = json.loads(json.dumps(after))
    service = after.get('services', {}).pop('release-settings-check', None)
    if (not service or service.get('network_mode') != 'none' or service.get('profiles') != ['verify']
            or service.get('volumes') or service.get('ports') or service.get('networks')):
        raise RehearsalError('The offline release-settings checker is not isolated.')
    if after['services']['app']['environment'].get('APP_REVISION') != revision:
        raise RehearsalError('The new release revision is overridden by runtime settings.')
    for model in (before, after):
        model['services']['app']['environment'].pop('APP_REVISION', None)
    if before != after:
        raise RehearsalError('The reviewed release would change existing service or resource settings.')


def export_context(ctx):
    archive = ctx.checkpoint / 'source.tar'
    with archive.open('xb') as output:
        os.fchmod(output.fileno(), 0o600)
        os.fchown(output.fileno(), ctx.owner.pw_uid, ctx.owner.pw_gid)
        ctx.git(FRONTEND, ['archive', '--format=tar', REVISION], output=output)
    if archive.stat().st_size > MAX_SOURCE:
        raise RehearsalError('The exact source archive exceeds its bound.')
    target = ctx.checkpoint / 'build-context'
    target.mkdir(mode=0o700)
    os.chown(target, ctx.owner.pw_uid, ctx.owner.pw_gid)
    seen, total = set(), 0
    with tarfile.open(archive, 'r:') as source:
        for member in source:
            name = member.name.rstrip('/')
            path = PurePosixPath(name)
            if (not name or name != str(path) or path.is_absolute() or '\\' in name
                    or any(part in {'.', '..', '.git'} for part in path.parts)
                    or any(ord(c) < 32 or ord(c) == 127 for c in name)
                    or name in seen or not (member.isfile() or member.isdir())):
                raise RehearsalError('The committed build archive has an unsupported member.')
            if ((path.name == '.env' or path.name.startswith('.env.')) and not path.name.endswith('.example')
                    or path.name.endswith(('.key', '.key.pem'))):
                raise RehearsalError('A private runtime input cannot enter the build context.')
            seen.add(name)
            destination = target.joinpath(*path.parts)
            destination.parent.mkdir(parents=True, exist_ok=True)
            if member.isdir():
                destination.mkdir(exist_ok=True)
                destination.chmod(0o755)
                continue
            total += member.size
            if member.size > 64 * 1024 * 1024 or total > MAX_SOURCE or len(seen) > 6000:
                raise RehearsalError('The committed source exceeds its extraction bound.')
            data = source.extractfile(member).read(member.size + 1)
            if len(data) != member.size:
                raise RehearsalError('The committed source archive is truncated.')
            write(destination, data, ctx.owner, 0o755 if member.mode & 0o111 else 0o644)
    # COPY carries directory permissions into the image too. The enclosing
    # checkpoint remains private; only this disposable source tree is readable.
    for directory, _, _ in os.walk(target):
        Path(directory).chmod(0o755)
    return target, archive


def image(ctx, reference, *, runtime=False, token=None):
    result = ctx.capture([*core.DOCKER, 'image', 'inspect', reference])
    data = json.loads(result.stdout)[0]
    labels = data.get('Config', {}).get('Labels', {})
    environment = dict(line.split('=', 1) for line in data.get('Config', {}).get('Env', []) if '=' in line)
    if (not IMAGE_ID.fullmatch(data.get('Id', '')) or data.get('Os') != 'linux'
            or data.get('Architecture') != 'amd64' or labels.get('org.opencontainers.image.revision') != REVISION
            or labels.get(LABEL) != (token or ctx.token) or environment.get('APP_REVISION') != REVISION
            or (runtime and labels.get('org.codex-christi.release-settings') != '1')):
        raise RehearsalError('A built image does not match the qualified release identity.')
    return data['Id']


def retained_rehearsal(request):
    if request.get('resume_token') != RESUME_TOKEN or request['token'] == RESUME_TOKEN:
        raise RehearsalError('The retained rehearsal selected for reuse differs.')
    previous_path = PROJECT / 'backups' / ('frontend-release-rehearsal-' + RESUME_TOKEN)
    previous = json.loads(read(previous_path / 'rehearsal-report.json'))
    if (previous.get('status') != 'stopped-original-release-ready' or previous.get('token') != RESUME_TOKEN
            or previous.get('source_revision') != REVISION or previous.get('previous_revision') != BASELINE
            or previous.get('node_image') != NODE_IMAGE
            or previous.get('checkpoint') != str(previous_path)
            or previous.get('recovery', {}).get('status') != 'private-integration-ready'
            or previous.get('recovery', {}).get('source_revision') != BASELINE):
        raise RehearsalError('The retained rehearsal did not verify recovery to the original release.')
    if set(previous.get('images', {})) != {'runtime', 'checker'}:
        raise RehearsalError('The retained release image pair is incomplete.')
    for role, prefix in (('runtime', 'next'), ('checker', 'datastore-check')):
        item = previous['images'][role]
        expected = 'codex-christi-' + prefix + ':rehearsal-' + RESUME_TOKEN
        if not isinstance(item, dict) or item.get('reference') != expected or not IMAGE_ID.fullmatch(item.get('id', '')):
            raise RehearsalError('A retained release image has an unexpected identity.')
    return previous


def permission_recipe(reference):
    if not re.fullmatch(r'codex-christi-(?:next|datastore-check):rehearsal-[a-f0-9]{12}', reference):
        raise RehearsalError('The permissions adjustment selected an unexpected source image.')
    return ('FROM ' + reference + '\nUSER root\n'
            'RUN find /app -type d ! -perm -005 -exec chmod a+rx {} + \\\n'
            ' && find /app -type f -perm -100 ! -perm -005 -exec chmod a+rx {} + \\\n'
            ' && find /app -type f ! -perm -004 -exec chmod a+r {} +\n'
            'USER node\n').encode()


def repair_saved_images(ctx, previous):
    """Retain the built application and add only missing source-file access bits."""
    original = {}
    for role, item in previous['images'].items():
        if image(ctx, item['reference'], runtime=role == 'runtime', token=RESUME_TOKEN) != item['id']:
            raise RehearsalError('A retained image tag no longer selects its verified image.')
        original[role] = json.loads(ctx.capture([*core.DOCKER, 'image', 'inspect', item['id']]).stdout)[0]
    result = {}
    for role, item in previous['images'].items():
        context = ctx.checkpoint / ('permissions-' + role)
        if os.path.lexists(context):
            raise RehearsalError('A generated permissions context already exists; it was preserved.')
        context.mkdir(mode=0o700)
        os.chown(context, ctx.owner.pw_uid, ctx.owner.pw_gid)
        reference = 'codex-christi-' + ('next' if role == 'runtime' else 'datastore-check') + ':rehearsal-' + ctx.token
        try:
            if ctx.capture([*core.DOCKER, 'image', 'inspect', reference], check=False).returncode == 0:
                raise RehearsalError('A permissions-adjusted image tag already exists; it was preserved.')
            write(context / 'Dockerfile', permission_recipe(item['reference']), ctx.owner)
            ctx.execute([*core.DOCKER, 'buildx', 'build', '--builder', 'default', '--load', '--pull=false',
                '--network', 'none', '--label', LABEL + '=' + ctx.token,
                '--label', 'org.codex-christi.permissions-from=' + item['id'],
                '--tag', reference, str(context)], 'Adjusting ' + role + ' image read permissions', 600)
            identifier = image(ctx, reference, runtime=role == 'runtime')
            adjusted = json.loads(ctx.capture([*core.DOCKER, 'image', 'inspect', identifier]).stdout)[0]
            old_layers = original[role].get('RootFS', {}).get('Layers')
            new_layers = adjusted.get('RootFS', {}).get('Layers')
            old_config, new_config = original[role].get('Config', {}), adjusted.get('Config', {})
            fields = ('Env', 'Entrypoint', 'Cmd', 'WorkingDir', 'User', 'ExposedPorts', 'Healthcheck', 'Volumes')
            if (identifier == item['id'] or not isinstance(old_layers, list) or not old_layers
                    or not isinstance(new_layers, list) or new_layers[:len(old_layers)] != old_layers
                    or any(not isinstance(value, str) or not IMAGE_ID.fullmatch(value) for value in new_layers)
                    or any(old_config.get(key) != new_config.get(key) for key in fields)
                    or new_config.get('User') != 'node'
                    or new_config.get('Labels', {}).get('org.codex-christi.permissions-from') != item['id']
                    or image(ctx, item['reference'], runtime=role == 'runtime', token=RESUME_TOKEN) != item['id']):
                raise RehearsalError('The permissions-adjusted image changed an application or source-image setting.')
            result[role] = {'reference': reference, 'id': identifier, 'permissions_from': item['id']}
        finally:
            shutil.rmtree(context)
    return result


def build(ctx, settings):
    source, archive = ctx.checkpoint / 'build-context', ctx.checkpoint / 'source.tar'
    secret = ctx.checkpoint / 'public-build.env'
    # Refuse pre-existing inputs so cleanup owns exactly these generated paths.
    if any(os.path.lexists(path) for path in (source, archive, secret)):
        raise RehearsalError('A generated build input already exists; it was preserved.')
    names = {role: 'codex-christi-' + ('next' if role == 'runtime' else 'datastore-check') + ':rehearsal-' + ctx.token
             for role in ('runtime', 'checker')}
    try:
        export_context(ctx)
        write(secret, serialize_public(settings), ctx.owner)
        for name in names.values():
            if ctx.capture([*core.DOCKER, 'image', 'inspect', name], check=False).returncode == 0:
                raise RehearsalError('A rehearsal image tag already exists; it was preserved.')
        ctx.execute([*core.DOCKER, 'pull', '--platform', 'linux/amd64', NODE_IMAGE], 'Reading the qualified Node image', 300)
        platform = ctx.capture([*core.DOCKER, 'image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', NODE_IMAGE])
        if platform.stdout.decode().strip() != 'linux/amd64':
            raise RehearsalError('The qualified Node image has an unexpected platform.')
        common = [*core.DOCKER, 'buildx', 'build', '--builder', 'default', '--load', '--platform', 'linux/amd64',
                  '--build-arg', 'NODE_IMAGE=' + NODE_IMAGE, '--build-arg', 'APP_REVISION=' + REVISION,
                  '--label', LABEL + '=' + ctx.token]
        ctx.execute([*common, '--target', 'runtime', '--no-cache-filter', 'builder',
                     '--secret', 'id=production_env,src=' + str(secret), '--tag', names['runtime'], str(source)],
                    'Building the real-settings frontend', 900)
        ctx.execute([*common, '--target', 'datastore-check', '--tag', names['checker'], str(source)],
                    'Building the matching read-only checker', 600)
        return {role: {'reference': reference, 'id': image(ctx, reference, runtime=role == 'runtime')}
                for role, reference in names.items()}
    finally:
        if secret.exists():
            secret.unlink()
        if source.exists():
            shutil.rmtree(source)
        if archive.exists():
            archive.unlink()


def checkpoint_from_output(path):
    output = read(path).decode()
    matches = re.findall(r'^Private deployment checkpoint=(.+)$', output, re.MULTILINE)
    if len(matches) != 1:
        raise RehearsalError('The release command did not identify exactly one recovery checkpoint.')
    checkpoint = Path(matches[0])
    if (checkpoint.parent != FRONTEND / '.deploy/checkpoints'
            or not re.fullmatch(r'release-[A-Za-z0-9]{8}', checkpoint.name)):
        raise RehearsalError('The release command identified an unexpected recovery checkpoint.')
    core.plain_directory(checkpoint)
    return checkpoint


def run_release(ctx, phase, identifiers, *, rollback=None):
    output = ctx.checkpoint / (phase + '-command.log')
    command = ['bash', str(FRONTEND / 'devScripts/production.sh')]
    if rollback:
        command += ['--rollback', str(rollback)]
    environment = {**identifiers, 'APP_DIR': str(FRONTEND), 'DEPLOYMENT_LOCK_FD': '9',
                   'PROXY_RELOAD_SCRIPT': str(NGINX / 'devScripts/reload.sh'),
                   'PROJECT_RELEASE_LOCK': str(PROJECT / '.codex-christi-release.lock'),
                   # This owner-invoked command runs as root against the already
                   # verified project checkout. Trust only that path for this
                   # child process; no global Git setting is written.
                   'GIT_CONFIG_COUNT': '1', 'GIT_CONFIG_KEY_0': 'safe.directory',
                   'GIT_CONFIG_VALUE_0': str(FRONTEND)}
    try:
        ctx.execute(command, 'Running the ' + phase + ' release command', 600,
                    output_path=output, extra_environment=environment, inherited=True)
    finally:
        if phase == 'forward' and output.exists():
            try:
                ctx.first_checkpoint = checkpoint_from_output(output)
            except RehearsalError:
                pass
    return checkpoint_from_output(output)


def run(request, checkpoint):
    if os.geteuid() != 0 or os.uname().sysname != 'Linux' or os.uname().machine != 'x86_64':
        raise RehearsalError('Run the private rehearsal on the Linux amd64 VPS through the owner command.')
    resume = request.get('operation') == 'private-release-rehearsal-resume'
    if (request.get('schema') != 1 or request.get('operation') not in {
                'private-release-rehearsal', 'private-release-rehearsal-resume'}
            or request.get('revision') != REVISION or request.get('parent') != PARENT
            or request.get('adoption_token') != ADOPTION
            or (resume and request.get('resume_token') != RESUME_TOKEN)
            or (not resume and 'resume_token' in request)
            or not re.fullmatch(r'[a-f0-9]{12}', request.get('token', ''))):
        raise RehearsalError('The private rehearsal request is invalid.')
    os.umask(0o077)
    owner = pwd.getpwnam('codex-christi')
    checkpoint = Path(checkpoint)
    if (Path(owner.pw_dir) != PROJECT or checkpoint != PROJECT / 'backups' / ('frontend-release-rehearsal-' + request['token'])
            or checkpoint.resolve() != checkpoint or checkpoint.stat().st_uid != owner.pw_uid
            or stat.S_IMODE(checkpoint.stat().st_mode) != 0o700):
        raise RehearsalError('The private rehearsal checkpoint differs from the agreed project path.')
    core.plain_directory(checkpoint)
    report_path = checkpoint / 'rehearsal-report.json'
    if os.path.lexists(report_path):
        raise RehearsalError('This rehearsal already has a receipt; inspect it before retrying.')
    print('Private rehearsal checkpoint: ' + str(checkpoint), flush=True)
    bundle = checkpoint / 'frontend-revision-env.bundle'
    bundle_data = read(bundle)
    if len(bundle_data) != request.get('bundle_bytes') or sha(bundle_data) != request.get('bundle_sha256'):
        raise RehearsalError('The received frontend correction bundle differs.')
    adoption = json.loads(read(PROJECT / 'backups' / ('repository-adoption-' + ADOPTION) / 'adoption-report.json'))
    if (adoption.get('status') != 'adopted' or adoption.get('adoption_token') != ADOPTION
            or any(adoption.get('repositories', {}).get(role, {}).get('revision') != values[1]
                   for role, values in REPOSITORIES.items())):
        raise RehearsalError('The retained Git adoption result differs.')
    previous = retained_rehearsal(request) if resume else None
    journal = {'status': 'preparing', 'token': request['token'], 'checkpoint': str(checkpoint),
               'source_revision': REVISION, 'previous_revision': BASELINE, 'node_image': NODE_IMAGE,
               'backend_changed': False, 'proxy_containers_replaced': False,
               'public_traffic_changed': False, 'database_migrations_run': False,
               'github_credentials_used': False, 'phases': {}}
    if resume:
        journal['resumed_from'] = previous['checkpoint']
        journal['permissions_adjustment'] = True
        journal['application_recompiled'] = False
    def save():
        temporary = checkpoint / '.rehearsal-report.tmp'
        if temporary.exists():
            temporary.unlink()
        write(temporary, (json.dumps(journal, indent=2, sort_keys=True) + '\n').encode(), owner)
        os.replace(temporary, report_path)
    ctx = Context(request, checkpoint, owner)
    with deployment_lock(owner), cancellation():
        try:
            with core.release_lock(PROJECT, owner.pw_uid):
                repository_state(ctx, REVISION if resume else PARENT)
                baseline_rows = core.containers()
                for name, identifier in adoption['checks_after']['containers'].items():
                    matching = [row for row in baseline_rows if row['name'] == '/' + name and row['id'] == identifier and row['running']]
                    if len(matching) != 1:
                        raise RehearsalError('A private application or proxy container changed after Git adoption.')
                for name in ('codex-christi-django', 'codex-christi-postgres'):
                    if len([row for row in baseline_rows if row['name'] == '/' + name and row['running']]) != 1:
                        raise RehearsalError('The private backend is not ready for the release rehearsal.')
                baseline_other = other_containers(baseline_rows)
                protected = protected_files()
                old_bytes = {name: read(FRONTEND / '.deploy' / name)
                             for name in ('current.env', 'current-compose.yml', 'current-runtime.env')}
                old_values = release_values(old_bytes['current.env'])
                if old_values['DEPLOY_REVISION'] != BASELINE:
                    raise RehearsalError('The initial frontend recovery revision differs from the retained release.')
                if read(FRONTEND / '.env.production') != old_bytes['current-runtime.env']:
                    raise RehearsalError('The canonical frontend environment differs from the running release settings.')
                active_image = ctx.capture([*core.DOCKER, 'container', 'inspect', '--format', '{{.Image}}', 'codex-christi-next'])
                if active_image.stdout.decode().strip() != old_values['DEPLOY_IMAGE']:
                    raise RehearsalError('The retained recovery image differs from the running frontend.')
                journal['phases']['baseline'] = probes.run_checks(ctx, BASELINE)
                before_model = compose(ctx, old_values, filename=FRONTEND / '.deploy/current-compose.yml')
                settings = public_settings(before_model['services']['app']['environment'])
                save()
                if not resume:
                    print('Applying the tested revision correction from its local Git bundle...', flush=True)
                    ctx.git(FRONTEND, ['bundle', 'verify', str(bundle)])
                    ctx.git(FRONTEND, ['fetch', '--no-tags', str(bundle), 'refs/heads/review/leaseweb'])
                    if (ctx.git(FRONTEND, ['rev-parse', REVISION + '^']).decode().strip() != PARENT
                            or set(ctx.git(FRONTEND, ['diff', '--name-only', PARENT, REVISION]).decode().splitlines())
                               != {'docker-compose.yml', 'scripts/tests/test_frontend_release.py'}):
                        raise RehearsalError('The correction bundle contains unexpected source changes.')
                    ctx.git(FRONTEND, ['merge', '--ff-only', '--no-edit', REVISION])
                repository_state(ctx, REVISION)
                after_model = compose(ctx, {**old_values, 'DEPLOY_REVISION': REVISION})
                if after_model['services']['app']['environment'].get('APP_REVISION') != REVISION:
                    raise RehearsalError('The new release revision is still overridden by runtime settings.')
                compare_models(before_model, after_model, REVISION)
                if public_settings(after_model['services']['app']['environment']) != settings:
                    raise RehearsalError('The public or private operation settings changed during source adoption.')
                journal['status'] = 'building'
                save()
                images = repair_saved_images(ctx, previous) if resume else build(ctx, settings)
                journal['images'] = images
                identifiers = {'DEPLOY_REVISION': REVISION, 'DEPLOY_IMAGE': images['runtime']['id'],
                               'DATASTORE_CHECK_IMAGE': images['checker']['id']}
                if protected_files() != protected or other_containers(core.containers()) != baseline_other:
                    raise RehearsalError('Private inputs or backend/proxy metadata changed while building.')
                journal['status'] = 'built'
                save()
            def verify(revision, values):
                repository_state(ctx, REVISION)
                if protected_files() != protected or other_containers(core.containers()) != baseline_other:
                    raise RehearsalError('Private inputs or backend/proxy metadata changed during the rehearsal.')
                current = release_values(read(FRONTEND / '.deploy/current.env'))
                if current != values:
                    raise RehearsalError('The recorded release does not match the expected phase.')
                actual = ctx.capture([*core.DOCKER, 'container', 'inspect', '--format', '{{.Image}}', 'codex-christi-next'])
                if actual.stdout.decode().strip() != values['DEPLOY_IMAGE']:
                    raise RehearsalError('The running frontend does not match the recorded phase.')
                if sha(read(FRONTEND / '.deploy/current-runtime.env')) != sha(old_bytes['current-runtime.env']):
                    raise RehearsalError('The retained runtime settings changed during the rehearsal.')
                model = compose(ctx, values)
                public_settings(model['services']['app']['environment'])
                return probes.run_checks(ctx, revision)
            for phase, revision, values in (('forward', REVISION, identifiers), ('rollback', BASELINE, old_values),
                                             ('redeploy', REVISION, identifiers)):
                with core.release_lock(PROJECT, owner.pw_uid):
                    repository_state(ctx, REVISION)
                    if protected_files() != protected or other_containers(core.containers()) != baseline_other:
                        raise RehearsalError('Private inputs or service ownership changed before a release phase.')
                journal['status'] = phase
                save()
                selected = run_release(ctx, phase, values, rollback=ctx.first_checkpoint if phase == 'rollback' else None)
                if phase == 'forward':
                    for saved, original in (('previous.env', 'current.env'), ('docker-compose.yml', 'current-compose.yml'),
                                             ('previous-runtime.env', 'current-runtime.env')):
                        if read(selected / saved) != old_bytes[original]:
                            raise RehearsalError('The first release did not preserve the initial recovery records.')
                with core.release_lock(PROJECT, owner.pw_uid):
                    journal['phases'][phase] = {'checkpoint': str(selected), 'checks': verify(revision, values)}
                    save()
            journal.update(status='rehearsed', final_revision=REVISION, frontend_replaced=True,
                           temporary_build_inputs_removed=True, private_recovery_checkpoint=str(ctx.first_checkpoint))
            save()
            return journal
        except BaseException:
            journal['status'] = 'stopped'
            if ctx.first_checkpoint is not None:
                print('Checking recovery to the original private frontend...', flush=True)
                try:
                    current = release_values(read(FRONTEND / '.deploy/current.env'))
                    actual = ctx.capture([*core.DOCKER, 'container', 'inspect', '--format',
                        '{{.Image}} {{.State.Status}} {{.State.Health.Status}}', 'codex-christi-next'])
                    original_ready = actual.stdout.decode().strip() == old_values['DEPLOY_IMAGE'] + ' running healthy'
                    if current != old_values or not original_ready:
                        run_release(ctx, 'recovery', old_values, rollback=ctx.first_checkpoint)
                    with core.release_lock(PROJECT, owner.pw_uid):
                        journal['recovery'] = probes.run_checks(ctx, BASELINE)
                        if release_values(read(FRONTEND / '.deploy/current.env')) != old_values:
                            raise RehearsalError('Recovery did not restore the recorded original release.')
                        if other_containers(core.containers()) != baseline_other or protected_files() != protected:
                            raise RehearsalError('Recovery found a concurrent service or private-input change.')
                    journal['status'] = 'stopped-original-release-ready'
                except BaseException as error:
                    journal['status'] = 'stopped-recovery-needs-review'
                    journal['recovery_error_type'] = type(error).__name__
            save()
            raise
