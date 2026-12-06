#!/usr/bin/env bash
# Deploy prebuilt images. Existing database schemas and catalog data are inputs.
set -Eeuo pipefail
umask 077
protected_main="${APPROVED_PROTECTED_MAIN:-0}"
pending_migrations="${APPROVED_PENDING_MIGRATIONS:-0}"
APP_DIR="${APP_DIR:-/home/codex-christi/codexchristi}"
PROXY_RELOAD_SCRIPT="${PROXY_RELOAD_SCRIPT:-}"
PROJECT=codex-christi-frontend
PROJECT_RELEASE_LOCK="${PROJECT_RELEASE_LOCK:-/home/codex-christi/.codex-christi-release.lock}"
# A caller's Compose defaults must never remove retained recovery containers.
export COMPOSE_REMOVE_ORPHANS=false COMPOSE_IGNORE_ORPHANS=true
mode=deploy
if [[ "${1:-}" == --rollback && $# == 2 ]]; then
  mode=rollback
  restore_checkpoint="$2"
elif [[ "${1:-}" == --approved-image-only && $# == 1 ]]; then
  mode=image-only
elif [[ $# != 0 ]]; then
  echo 'Usage: production.sh [--rollback CHECKPOINT_DIRECTORY | --approved-image-only]' >&2
  exit 2
fi
fail() { printf '%s\n' "$1" >&2; exit 1; }
case "$protected_main:$pending_migrations:$mode" in
  0:0:*|1:[01]:image-only) ;;
  *) fail 'Invalid protected main release configuration.' ;;
esac
tools=(docker python3 flock timeout)
if [[ "$mode" != image-only ]]; then
  tools+=(git)
fi
for tool in "${tools[@]}"; do
  command -v "$tool" >/dev/null || fail "Required deployment command unavailable: $tool"
done
cd "$APP_DIR"
APP_DIR="$(pwd -P)"
# Keep frontend replacement and edge verification in the shared release lock.
[[ "$PROJECT_RELEASE_LOCK" == /* && ! -L "$PROJECT_RELEASE_LOCK" ]] || fail 'The shared project release lock must be an absolute regular-file path.'
if [[ "$mode" == image-only ]]; then
  [[ -z "$PROXY_RELOAD_SCRIPT" ]] || fail 'Image-only releases use the installed public edge checks.'
  python3 -I -B - "$PROJECT_RELEASE_LOCK" "$APP_DIR/.deploy/deployment.lock" <<'INHERITED_LOCKS' || fail 'Image-only release requires both verified inherited release locks.'
import os
import stat
import sys

for fd, filename in zip((8, 9), sys.argv[1:]):
    try:
        inherited = os.fstat(fd)
        current = os.stat(filename, follow_symlinks=False)
    except OSError:
        sys.exit(1)
    if not (stat.S_ISREG(current.st_mode) and stat.S_IMODE(current.st_mode) == 0o600
            and current.st_nlink == 1 and current.st_size == 0
            and os.path.samestat(inherited, current)):
        sys.exit(1)
INHERITED_LOCKS
else
  [[ "$(git rev-parse --show-toplevel)" == "$APP_DIR" ]] || fail 'Deployment directory is not the frontend repository root.'
  exec 8>"$PROJECT_RELEASE_LOCK"
fi
flock -n 8 || fail 'Another Codex Christi frontend or proxy release holds the shared project lock.'
if [[ "$mode" != image-only ]]; then
  [[ -z "$(git status --porcelain=v1 --untracked-files=normal)" ]] || fail 'Frontend repository has uncommitted files; refusing deployment.'
fi
if [[ "$protected_main" != 1 ]]; then
  [[ -f .env.production && ! -L .env.production ]] || fail 'The private runtime environment is missing or is a symlink.'
fi
[[ -z "$PROXY_RELOAD_SCRIPT" || ( -f "$PROXY_RELOAD_SCRIPT" && -x "$PROXY_RELOAD_SCRIPT" ) ]] || fail 'The configured proxy check script is unavailable.'
if [[ "$mode" != image-only ]]; then
  install -d -m 700 .deploy .deploy/checkpoints
  if [[ "${DEPLOYMENT_LOCK_FD:-}" == 9 ]]; then
    [[ /proc/$$/fd/9 -ef "$APP_DIR/.deploy/deployment.lock" ]] || fail 'Inherited deployment lock does not belong to this repository.'
  else
    exec 9>.deploy/deployment.lock
  fi
fi
flock -n 9 || fail 'Another frontend deployment holds the deployment lock.'
valid_revision() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }
valid_image() { [[ "$1" =~ ^sha256:[0-9a-f]{64}$ ]]; }
approved_inputs() {
  python3 -I -B - "$1" "${APPROVED_COMPOSE_FILE:-}" "${APPROVED_RUNTIME_SHA256:-}" "${checkpoint:-}" "$protected_main" <<'APPROVED_INPUTS'
from contextlib import ExitStack
import hashlib
import os
from pathlib import Path
import re
import secrets
import stat
import sys

operation, approved_compose, runtime_hash, checkpoint, protected_main = sys.argv[1:]
limit = 2 * 1024 * 1024

def identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)

def directory(stack, path, parent=None):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    stack.callback(os.close, fd)
    info = os.fstat(fd)
    if info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ValueError()
    return fd

def read_private(path, *, parent=None, installed=False, mode=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(fd, 'rb') as stream:
        before = os.fstat(stream.fileno())
        if not (stat.S_ISREG(before.st_mode) and before.st_nlink == 1
                and not before.st_mode & 0o022 and 0 < before.st_size <= limit
                and (not installed or before.st_uid == os.geteuid())
                and (mode is None or stat.S_IMODE(before.st_mode) == mode)):
            raise ValueError()
        data = stream.read(limit + 1)
        if (len(data) != before.st_size or identity(before) != identity(os.fstat(stream.fileno()))
                or identity(before) != identity(os.stat(path, dir_fd=parent, follow_symlinks=False))):
            raise ValueError()
    return data

def write_new(name, data, parent):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        os.unlink(name, dir_fd=parent)
        raise

def publish(sources, private, deploy):
    targets = ('current-compose.yml', 'current-runtime.env', 'current.env')
    data = [read_private(name, parent=private, installed=True, mode=0o600) for name in sources]
    pending = []
    def remove(temp):
        try:
            os.unlink(temp, dir_fd=deploy)
        except FileNotFoundError:
            pass
    with ExitStack() as cleanup:
        for contents in data:
            name = '.release-record-' + secrets.token_hex(16)
            write_new(name, contents, deploy)
            pending.append(name)
            cleanup.callback(remove, name)
        for temporary, target in zip(pending, targets, strict=True):
            os.replace(temporary, target, src_dir_fd=deploy, dst_dir_fd=deploy)
            os.fsync(deploy)

try:
    with ExitStack() as stack:
        deploy = directory(stack, '.deploy')
        checkpoints = directory(stack, 'checkpoints', deploy)
        if operation == 'new-checkpoint':
            name = 'release-' + secrets.token_hex(16)
            os.mkdir(name, 0o700, dir_fd=checkpoints)
            os.fsync(checkpoints)
            print(Path.cwd()/'.deploy'/'checkpoints'/name)
            sys.exit(0)
        private = directory(stack, Path(checkpoint).name, checkpoints)
        if operation == 'publish':
            publish(('candidate-compose.yml', 'runtime.env', 'candidate.env'), private, deploy)
            sys.exit(0)
        if operation == 'recover':
            publish(('docker-compose.yml', 'previous-runtime.env', 'previous.env'), private, deploy)
            sys.exit(0)
        if not Path(approved_compose).is_absolute() or not re.fullmatch(r'[a-f0-9]{64}', runtime_hash):
            raise ValueError()
        compose = read_private(approved_compose, installed=True)
        runtime = read_private('current-runtime.env', parent=deploy, installed=True)
        current_compose = read_private('current-compose.yml', parent=deploy, installed=True)
        if hashlib.sha256(runtime).hexdigest() != runtime_hash:
            raise ValueError()
        if protected_main != '1' and (compose != current_compose or runtime != read_private('.env.production')):
            raise ValueError()
        for name, data in (('candidate-compose.yml', compose), ('runtime.env', runtime),
                           ('docker-compose.yml', current_compose)):
            if operation == 'capture':
                write_new(name, data, private)
            elif data != read_private(name, parent=private, installed=True, mode=0o600):
                raise ValueError()
except (OSError, ValueError):
    sys.exit(1)
APPROVED_INPUTS
}
read_release() {
  python3 - "$1" <<'RELEASE'
import pathlib, re, sys
lines = pathlib.Path(sys.argv[1]).read_text().splitlines()
values = dict(line.split('=', 1) for line in lines)
patterns = {'DEPLOY_REVISION': r'[0-9a-f]{40}', 'DEPLOY_IMAGE': r'sha256:[0-9a-f]{64}',
            'DATASTORE_CHECK_IMAGE': r'sha256:[0-9a-f]{64}'}
if len(lines) != 3 or set(values) != set(patterns) or not all(re.fullmatch(patterns[k], values[k]) for k in patterns):
    raise SystemExit('Invalid release identifier file.')
print(*(values[k] for k in patterns), sep='\n')
RELEASE
}
compose_file="$APP_DIR/docker-compose.yml"
if [[ "$mode" == rollback ]]; then
  restore_checkpoint="$(cd "$restore_checkpoint" && pwd -P)"
  [[ "$restore_checkpoint" == "$APP_DIR/.deploy/checkpoints/"* ]] || fail 'Rollback checkpoint must belong to this frontend repository.'
  [[ -f "$restore_checkpoint/previous.env" && -f "$restore_checkpoint/docker-compose.yml" ]] || fail 'Rollback checkpoint is incomplete.'
  release_values="$(read_release "$restore_checkpoint/previous.env")" || fail 'Rollback identifiers are invalid.'
  DEPLOY_REVISION="$(printf '%s\n' "$release_values" | sed -n '1p')"
  DEPLOY_IMAGE="$(printf '%s\n' "$release_values" | sed -n '2p')"
  DATASTORE_CHECK_IMAGE="$(printf '%s\n' "$release_values" | sed -n '3p')"
  compose_file="$restore_checkpoint/docker-compose.yml"
else
  DEPLOY_REVISION="${DEPLOY_REVISION:-}"
  DEPLOY_IMAGE="${DEPLOY_IMAGE:-}"
  DATASTORE_CHECK_IMAGE="${DATASTORE_CHECK_IMAGE:-}"
  valid_revision "$DEPLOY_REVISION" || fail 'DEPLOY_REVISION must be the complete verified commit SHA.'
  if [[ "$mode" != image-only ]]; then
    [[ "$(git rev-parse HEAD)" == "$DEPLOY_REVISION" ]] || fail 'The checkout does not match the verified release.'
  fi
fi
valid_revision "$DEPLOY_REVISION" || fail 'Invalid release revision.'
valid_image "$DEPLOY_IMAGE" || fail 'DEPLOY_IMAGE must be an exact local Docker image ID.'
valid_image "$DATASTORE_CHECK_IMAGE" || fail 'DATASTORE_CHECK_IMAGE must be an exact local Docker image ID.'
export DEPLOY_REVISION DEPLOY_IMAGE DATASTORE_CHECK_IMAGE
if [[ "$mode" == image-only ]]; then
  checkpoint="$(approved_inputs new-checkpoint)" || fail 'Image-only release requires protected deployment and checkpoint directories.'
else
  checkpoint="$(mktemp -d "$APP_DIR/.deploy/checkpoints/release-XXXXXXXX")"
fi
log="$checkpoint/deployment.log"
touch "$log"
chmod 600 "$log"
printf 'Frontend release=%s\nPrivate deployment checkpoint=%s\n' "$DEPLOY_REVISION" "$checkpoint"
write_release() {
  printf 'DEPLOY_REVISION=%s\nDEPLOY_IMAGE=%s\nDATASTORE_CHECK_IMAGE=%s\n' "$1" "$2" "$3" > "$4"
}
write_release "$DEPLOY_REVISION" "$DEPLOY_IMAGE" "$DATASTORE_CHECK_IMAGE" "$checkpoint/candidate.env"
if [[ "$mode" == image-only ]]; then
  approved_inputs capture || fail 'The approved Compose or runtime settings differ from the current release.'
  compose_file="$checkpoint/candidate-compose.yml"
else
  cp "$compose_file" "$checkpoint/candidate-compose.yml"
  if [[ "$mode" == rollback ]]; then
    [[ -f "$restore_checkpoint/previous-runtime.env" ]] || fail 'Rollback runtime environment is missing.'
    cp "$restore_checkpoint/previous-runtime.env" "$checkpoint/runtime.env"
  else
    cp .env.production "$checkpoint/runtime.env"
  fi
fi
export RUNTIME_ENV_FILE="$checkpoint/runtime.env"
chmod 600 "$checkpoint/"*
compose() {
  docker compose --project-name "$PROJECT" --project-directory "$APP_DIR" \
    --env-file "$checkpoint/candidate.env" -f "$compose_file" "$@"
}
previous_image=
previous_revision=
previous_check_image=
replacement_started=0
recovery_attempted=0
check_name="codex-christi-datastore-check-${checkpoint##*-}"
migration_name="codex-christi-datastore-migrate-${checkpoint##*-}"
settings_name="codex-christi-release-settings-check-${checkpoint##*-}"
datastore_started=0
migration_started=0
settings_started=0
image_revision() {
  docker image inspect "$1" | python3 -c '
import json, sys
value = json.load(sys.stdin)[0]
print(value.get("Config", {}).get("Labels", {}).get("org.opencontainers.image.revision", ""))'
}
image_environment_revision() {
  docker image inspect "$1" | python3 -c '
import json, sys
items = json.load(sys.stdin)[0].get("Config", {}).get("Env", [])
print(next((v.split("=",1)[1] for v in reversed(items) if v.startswith("APP_REVISION=")), ""))'
}
check_image() {
  local image="$1" identity
  identity="$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image")"
  [[ "$identity" == "$image linux/amd64" ]] || return 1
  local label
  label="$(image_revision "$image")"
  # An archived, previously verified migration image may predate OCI labels.
  # Only a recorded rollback target may omit the label; its image ID and
  # APP_REVISION are still checked against the retained local checkpoint.
  if [[ "$mode" == rollback && "$image" == "$DEPLOY_IMAGE" && -z "$label" ]]; then
    return 0
  fi
  [[ "$label" == "$DEPLOY_REVISION" ]] || return 1
}
cleanup_oneoff() {
  local name="$1" expected_service="$2" started="$3" owner service
  [[ "$started" == 1 ]] || return 0
  if docker container inspect "$name" >/dev/null 2>&1; then
    owner="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$name")"
    service="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$name")"
    if [[ "$owner" == "$PROJECT" && "$service" == "$expected_service" ]]; then
      docker container rm -f "$name" >>"$log" 2>&1
    fi
  fi
}
cleanup_check() {
  cleanup_oneoff "$settings_name" release-settings-check "$settings_started"
  cleanup_oneoff "$migration_name" datastore-migrate "$migration_started"
  cleanup_oneoff "$check_name" datastore-check "$datastore_started"
}
verify_edge() {
  local revision="$1" proxy running project service ports details
  # The private rehearsal can supply an explicit check for its fixture proxy.
  if [[ -n "$PROXY_RELOAD_SCRIPT" ]]; then
    "$PROXY_RELOAD_SCRIPT" nginx "$revision"
    return
  fi

  systemctl is-active --quiet codex-christi-host-caddy.service || return 1
  systemctl is-active --quiet codex-christi-host-caddy-firewall.service || return 1
  details="$(docker inspect --format '{{.Id}} {{.State.Running}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{json .NetworkSettings.Ports}}' codex-christi-host-nginx)" || return 1
  read -r proxy running project service ports <<< "$details"
  [[ "$proxy" =~ ^[0-9a-f]{64}$ && "$running $project $service" == 'true codex-christi-host-proxy host-nginx' ]] || return 1
  docker exec "$proxy" nginx -t -q -c /etc/nginx/codex/production.conf || return 1
  python3 - "$revision" "$proxy" "$ports" <<'EDGE_CHECK'
import html
import http.client
import json
import re
import secrets
import subprocess
import sys
import time

revision, proxy, ports = sys.argv[1:]
apexes = ('codexchristi.org', 'codexchristi.shop')
hosts = (*apexes, 'www.codexchristi.org', 'www.codexchristi.shop')
ready_path = '/next-api/health/ready'
body_limit = 8 * 1024 * 1024

def request(host, path, limit=body_limit):
    connection = http.client.HTTPSConnection(host, timeout=8)
    try:
        connection.request('GET', path, headers={
            'Cache-Control': 'no-cache, no-store', 'Accept-Encoding': 'identity',
            'User-Agent': 'codex-release-probe/1',
        })
        response = connection.getresponse()
        body = response.read(limit + 1)
        if len(body) > limit:
            raise ValueError('Response exceeded its limit.')
        return response.status, {key.lower(): value for key, value in response.getheaders()}, body
    finally:
        connection.close()

def readiness(host):
    status, headers, body = request(host, ready_path + '?release=' + secrets.token_hex(16), limit=16384)
    request_id = headers.get('x-request-id', '')
    if (status != 200 or headers.get('content-type', '').split(';', 1)[0].lower() != 'application/json'
            or 'no-store' not in headers.get('cache-control', '').lower()
            or not re.fullmatch(r'[0-9a-f]{32}', request_id)
            or not re.fullmatch(r'[A-Fa-f0-9]{12,32}-[A-Za-z0-9]{3,10}', headers.get('cf-ray', ''))
            or headers.get('cf-cache-status', '').upper() in ('HIT', 'STALE', 'UPDATING', 'REVALIDATED')):
        raise ValueError('Expected fresh public readiness.')
    data = json.loads(body)
    if not isinstance(data, dict) or data.get('status') != 'ready' or data.get('revision') != revision:
        raise ValueError('Expected frontend revision is not ready.')
    return request_id

def verify_nginx_logs(request_ids):
    logs = subprocess.check_output(['docker', 'logs', '--since', '2m', '--tail', '1024', proxy],
                                   stderr=subprocess.STDOUT, timeout=10)
    found = set()
    for line in logs.splitlines():
        try:
            row = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        if not isinstance(row, dict) or row.get('host') not in request_ids:
            continue
        host = row['host']
        if row.get('request_id') != request_ids[host]:
            continue
        if (host in found or row.get('status') != '200' or row.get('cache_status') not in ('', '-')
                or not re.fullmatch(r'GET /next-api/health/ready HTTP/[0-9.]+', row.get('request', ''))):
            raise ValueError('Unexpected Nginx readiness record.')
        found.add(host)
    if found != set(request_ids):
        raise ValueError('Public requests did not appear in the live Nginx log.')

def verify_pages():
    for host in apexes:
        status, _, body = request(host, '/')
        if status != 200:
            raise ValueError('Homepage readiness failed.')
        assets = re.findall(rb'''(?:src|href)=["'](/_next/static/[^"'<> ]+)''', body)
        for extension in (b'.js', b'.css'):
            path = next((asset for asset in assets if asset.split(b'?', 1)[0].endswith(extension)), b'')
            if not path or request(host, html.unescape(path.decode()))[0] != 200:
                raise ValueError('Homepage build asset check failed.')
    if request('codexchristi.org', '/shop')[0] != 200:
        raise ValueError('The .org storefront check failed.')
    for host in ('codexchristi.shop', 'www.codexchristi.shop'):
        status, headers, _ = request(host, '/shop/categories?release-check=1')
        if status != 308 or headers.get('location') != f'https://{host}/categories?release-check=1':
            raise ValueError('The .shop redirect check failed.')
    status, _, body = request('codexchristi.org', '/api/v1/product/all-products?page_size=1')
    if status != 200 or not isinstance(json.loads(body), (dict, list)):
        raise ValueError('The Django product check failed.')

try:
    published = {port: bindings for port, bindings in json.loads(ports).items() if bindings}
    if published != {'443/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '19443'}]}:
        raise ValueError('Unexpected live Nginx publication.')
    for attempt in range(5):
        try:
            ids = {host: readiness(host) for host in hosts}
            if len(set(ids.values())) != len(hosts):
                raise ValueError('Public requests reused an ID.')
            verify_nginx_logs(ids)
            break
        except (OSError, ValueError, http.client.HTTPException, subprocess.SubprocessError):
            if attempt == 4:
                raise
            time.sleep(1)
    verify_pages()
except (AttributeError, KeyError, OSError, TypeError, ValueError, http.client.HTTPException, subprocess.SubprocessError):
    raise SystemExit('Host Caddy and live Nginx release checks failed.') from None
print('Host Caddy and live Nginx verified the expected revision on all four hostnames.')
EDGE_CHECK
}
recover_previous() {
  recovery_attempted=1
  echo 'Readiness or proxy checks failed; recovering the previous frontend image.' >&2
  DEPLOY_IMAGE="$previous_image" DEPLOY_REVISION="$previous_revision" DATASTORE_CHECK_IMAGE="$previous_check_image" RUNTIME_ENV_FILE="$checkpoint/previous-runtime.env" \
    docker compose --project-name "$PROJECT" --project-directory "$APP_DIR" \
      --env-file "$checkpoint/previous.env" -f "$checkpoint/docker-compose.yml" \
      up -d --no-build --pull never --no-deps --force-recreate --wait --wait-timeout 120 app >>"$log" 2>&1 || return 1
  verify_edge "$previous_revision" >>"$log" 2>&1 || return 1
  if [[ "$mode" == image-only ]]; then
    approved_inputs recover || return 1
  else
    cp "$checkpoint/previous.env" "$APP_DIR/.deploy/current.env.tmp" || return 1
    cp "$checkpoint/docker-compose.yml" "$APP_DIR/.deploy/current-compose.yml.tmp" || return 1
    cp "$checkpoint/previous-runtime.env" "$APP_DIR/.deploy/current-runtime.env.tmp" || return 1
    mv "$APP_DIR/.deploy/current-compose.yml.tmp" "$APP_DIR/.deploy/current-compose.yml" || return 1
    mv "$APP_DIR/.deploy/current-runtime.env.tmp" "$APP_DIR/.deploy/current-runtime.env" || return 1
    mv "$APP_DIR/.deploy/current.env.tmp" "$APP_DIR/.deploy/current.env" || return 1
  fi
  echo 'Previous frontend release recovered.' >&2
}
finish() {
  local status=$?
  trap - EXIT INT TERM
  set +e
  cleanup_check
  if [[ "$status" != 0 && "$replacement_started" == 1 && "$recovery_attempted" == 0 ]]; then
    if ! recover_previous; then
      echo 'Automatic frontend recovery did not pass; inspect the private checkpoint before any further deployment.' >&2
      if [[ "$mode" == image-only ]]; then
        status=70
      fi
    fi
  fi
  if [[ "$status" != 0 ]]; then
    printf 'Frontend release stopped. Private diagnostic log: %s\n' "$log" >&2
  fi
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo 'Checking immutable image identities, repository configuration and current service ownership...'
docker info >>"$log" 2>&1 || fail 'The deployment account cannot access Docker unattended; configure the approved deployment mechanism first.'
check_image "$DEPLOY_IMAGE" >>"$log" 2>&1 || fail 'Runtime image identity, platform or revision does not match this release.'
check_image "$DATASTORE_CHECK_IMAGE" >>"$log" 2>&1 || fail 'Datastore-check image identity, platform or revision does not match this release.'
[[ "$(image_environment_revision "$DEPLOY_IMAGE")" == "$DEPLOY_REVISION" ]] || fail 'Runtime APP_REVISION is inconsistent with its image label.'
compose --profile verify config --quiet >>"$log" 2>&1 || fail 'Frontend Compose validation failed.'
current_container="$(compose ps -q app)"
[[ -n "$current_container" ]] || fail 'No existing repository-owned frontend release is running; complete the private initial deployment first.'
[[ "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$current_container")" == "$PROJECT" ]] || fail 'Frontend container ownership mismatch.'
[[ "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$current_container")" == app ]] || fail 'Frontend service ownership mismatch.'
[[ "$(docker inspect --format '{{.State.Status}}' "$current_container")" == running ]] || fail 'Current frontend is not running; investigate before replacing it.'
[[ "$(docker inspect --format '{{.State.Health.Status}}' "$current_container")" == healthy ]] || fail 'Current frontend is not healthy; investigate before replacing it.'
previous_image="$(docker inspect --format '{{.Image}}' "$current_container")"
previous_revision="$(image_environment_revision "$previous_image")"
valid_image "$previous_image" && valid_revision "$previous_revision" || fail 'The current frontend image lacks valid recovery identifiers.'
[[ -f .deploy/current.env && -f .deploy/current-compose.yml && -f .deploy/current-runtime.env ]] || fail 'The initial frontend release manifest is missing; complete the private setup before enabling normal deployments.'
old_values="$(read_release .deploy/current.env)" || fail 'The current release manifest is invalid.'
[[ "$(printf '%s\n' "$old_values" | sed -n '1p')" == "$previous_revision" && "$(printf '%s\n' "$old_values" | sed -n '2p')" == "$previous_image" ]] || fail 'The current release manifest does not match the running image.'
previous_check_image="$(printf '%s\n' "$old_values" | sed -n '3p')"
write_release "$previous_revision" "$previous_image" "$previous_check_image" "$checkpoint/previous.env"
if [[ "$mode" == image-only ]]; then
  cp "$checkpoint/runtime.env" "$checkpoint/previous-runtime.env"
else
  cp "$APP_DIR/.deploy/current-compose.yml" "$checkpoint/docker-compose.yml"
  cp "$APP_DIR/.deploy/current-runtime.env" "$checkpoint/previous-runtime.env"
fi
chmod 600 "$checkpoint/previous.env" "$checkpoint/docker-compose.yml" "$checkpoint/previous-runtime.env"
verify_edge "$previous_revision" >>"$log" 2>&1 || fail 'The current public release could not be verified.'

settings_feature="$(docker image inspect --format '{{index .Config.Labels "org.codex-christi.release-settings"}}' "$DEPLOY_IMAGE")"
settings_services="$(compose --profile verify config --services 2>>"$log")"
if [[ "$settings_feature" == 2 || ( "$mode" == rollback && "$settings_feature" == 1 ) ]]; then
  printf '%s\n' "$settings_services" | grep -Fxq release-settings-check \
    || fail 'The release-settings-check service is missing for this configuration-aware image.'
  echo 'Checking the candidate runtime configuration offline...'
  if docker container inspect "$settings_name" >/dev/null 2>&1; then
    fail 'The one-off release-settings-check container name is already in use.'
  fi
  settings_started=1
  timeout --signal=TERM --kill-after=10s 20s \
    docker compose --project-name "$PROJECT" --project-directory "$APP_DIR" \
      --env-file "$checkpoint/candidate.env" -f "$compose_file" --profile verify \
      run --rm --no-deps --name "$settings_name" release-settings-check >>"$log" 2>&1
  cleanup_oneoff "$settings_name" release-settings-check "$settings_started"
  settings_started=0
else
  # Recorded legacy rollback images may predate the checker service entirely.
  # Version 1 images retain their own compiled-settings check for recorded rollback.
  # Their retained image, revision, Compose and runtime environment remain pinned above.
  [[ "$mode" == rollback && ( -z "$settings_feature" || "$settings_feature" == '<no value>' ) ]] \
    || fail 'The candidate image does not support the required release-settings check.'
  if printf '%s\n' "$settings_services" | grep -Fxq release-settings-check; then
    fail 'A legacy rollback image cannot use a Compose configuration with a release-settings check.'
  fi
  echo 'Using the recorded rollback image and runtime settings; retaining legacy compatibility.'
fi

if [[ "$pending_migrations" == 1 ]]; then
  approved_inputs verify || fail 'The active frontend settings changed before migration.'
  echo 'Applying eligible pending Prisma migrations with the current frontend still serving...'
  if docker container inspect "$migration_name" >/dev/null 2>&1; then
    fail 'The one-off datastore migration container name is already in use.'
  fi
  migration_started=1
  timeout --signal=TERM --kill-after=10s 420s \
    docker compose --project-name "$PROJECT" --project-directory "$APP_DIR" \
      --env-file "$checkpoint/candidate.env" -f "$compose_file" --profile migrate \
      run --rm --no-deps --name "$migration_name" datastore-migrate >>"$log" 2>&1 \
    || fail 'Pending Prisma migration checks failed; the current frontend was left running.'
  cleanup_oneoff "$migration_name" datastore-migrate "$migration_started"
  migration_started=0
fi

echo 'Checking the existing Neon databases and SQLite catalog read-only...'
if docker container inspect "$check_name" >/dev/null 2>&1; then
  fail 'The one-off datastore-check container name is already in use.'
fi
datastore_started=1
timeout --signal=TERM --kill-after=10s 90s \
  docker compose --project-name "$PROJECT" --project-directory "$APP_DIR" \
    --env-file "$checkpoint/candidate.env" -f "$compose_file" --profile verify \
    run --rm --no-deps --name "$check_name" datastore-check >>"$log" 2>&1
cleanup_oneoff "$check_name" datastore-check "$datastore_started"
datastore_started=0

if [[ "$mode" == image-only ]]; then
  approved_inputs verify || fail 'The approved Compose or runtime settings changed before replacement.'
fi
echo 'Replacing the frontend and waiting for application readiness...'
replacement_started=1
compose up -d --no-build --pull never --no-deps --force-recreate --wait --wait-timeout 120 app >>"$log" 2>&1 || fail 'The replacement frontend did not become ready.'
[[ "$(compose exec -T app printenv APP_REVISION)" == "$DEPLOY_REVISION" ]] || fail 'The running application reports the wrong revision.'
[[ "$(docker inspect --format '{{.Image}}' "$(compose ps -q app)")" == "$DEPLOY_IMAGE" ]] || fail 'The running application uses the wrong image.'

echo 'Checking host Caddy and live Nginx on all four HTTPS names...'
verify_edge "$DEPLOY_REVISION" >>"$log" 2>&1 || fail 'The replacement public release could not be verified.'
if [[ "$mode" == image-only ]]; then
  approved_inputs verify || fail 'The approved Compose or runtime settings changed during replacement.'
  approved_inputs publish || fail 'The approved frontend release records could not be published.'
else
  cp "$checkpoint/candidate.env" "$APP_DIR/.deploy/current.env.tmp"
  cp "$checkpoint/candidate-compose.yml" "$APP_DIR/.deploy/current-compose.yml.tmp"
  cp "$checkpoint/runtime.env" "$APP_DIR/.deploy/current-runtime.env.tmp"
  mv "$APP_DIR/.deploy/current-compose.yml.tmp" "$APP_DIR/.deploy/current-compose.yml"
  mv "$APP_DIR/.deploy/current-runtime.env.tmp" "$APP_DIR/.deploy/current-runtime.env"
  mv "$APP_DIR/.deploy/current.env.tmp" "$APP_DIR/.deploy/current.env"
fi
replacement_started=0
printf 'Release %s is healthy.\nRecovery checkpoint: %s\n' "$DEPLOY_REVISION" "$checkpoint"
