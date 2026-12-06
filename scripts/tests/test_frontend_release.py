"""Exercise the release script against a fake Docker daemon and real Git checkout.

No network, Docker daemon, real database, SSH account or production file is used.
"""
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import urllib.error
import urllib.parse
import zipfile

SOURCE = Path(__file__).resolve().parents[2] / 'devScripts' / 'production.sh'
WORKFLOW = Path(__file__).resolve().parents[2] / '.github/workflows/push-to-main.yml'
COMPOSE_FILE = Path(__file__).resolve().parents[2] / 'docker-compose.yml'
DOCKERFILE = Path(__file__).resolve().parents[2] / 'Dockerfile'
RUNTIME_IMAGE_CHECK = Path(__file__).resolve().parent / 'check-runtime-image-config.sh'
OLD = 'sha256:' + '1' * 64
NEW = 'sha256:' + '2' * 64
CHECK = 'sha256:' + '3' * 64
OLD_CHECK = 'sha256:' + '4' * 64
OLD_REV = 'a' * 40

HOST_NGINX_ID = 'b' * 64
PUBLIC_HOSTS = (
    'codexchristi.org', 'www.codexchristi.org', 'codexchristi.shop', 'www.codexchristi.shop',
)

FAKE_DOCKER = r'''#!/usr/bin/env python3
import json, os, pathlib, sys
p=pathlib.Path(os.environ['RELEASE_FIXTURE'])
s=json.loads(p.read_text())
a=sys.argv[1:]
with p.with_suffix('.calls').open('a') as f:
    f.write(json.dumps({'args':a,'image':os.environ.get('DEPLOY_IMAGE'),'runtime_env':os.environ.get('RUNTIME_ENV_FILE')})+'\n')
def save(): p.write_text(json.dumps(s))
if a == ['info']: print('fixture daemon'); raise SystemExit(0)
if a and a[0] == 'logs':
    assert a[-1]==s['host_nginx_id'],a
    rows=p.with_suffix('.nginx')
    if rows.exists(): print(rows.read_text(),end='')
    raise SystemExit(0)
if a and a[0] == 'exec':
    assert a[1:]==[s['host_nginx_id'],'nginx','-t','-q','-c','/etc/nginx/codex/production.conf'],a
    raise SystemExit(0)
if a[:2] == ['container','inspect']:
    collision=s['mode']=='settings_collision' and a[-1].startswith('codex-christi-release-settings-check-')
    raise SystemExit(0 if collision or a[-1] in s.get('checks',{}) else 1)
if a[:2] == ['container','rm']:
    s.setdefault('checks',{}).pop(a[-1],None); save(); raise SystemExit(0)
if a[:2] == ['image','inspect']:
    image=a[-1]
    if '--format' in a:
        image=a[-1]
        if 'org.codex-christi.release-settings' in a[a.index('--format')+1]:
            feature=''
            if image==s['new'] and s['mode']!='missing_settings_label':
                feature='1' if s['mode']=='compiled_settings_label' else '2'
            elif image==s['old'] and s.get('modern_old'):
                feature='1'
            print(feature)
            raise SystemExit(0)
        print(image+(' linux/arm64' if s['mode']=='wrong_platform' else ' linux/amd64'))
    else:
        rev=s['new_revision'] if image in (s['new'],s['check']) else s['old_revision']
        if s['mode']=='wrong_image_label' and image==s['new']: rev='f'*40
        print(json.dumps([{'Config':{'Labels':{'org.opencontainers.image.revision':rev},'Env':['APP_REVISION='+rev]}}]))
    raise SystemExit(0)
if a[:2] == ['inspect','--format']:
    field=a[2]
    oneoff=s.get('checks',{}).get(a[-1])
    if a[-1]=='codex-christi-host-nginx':
        ports=json.dumps({'443/tcp':[{'HostIp':'127.0.0.1','HostPort':'19443'}]},separators=(',',':'))
        print(s['host_nginx_id'],'true codex-christi-host-proxy host-nginx',ports)
    elif 'com.docker.compose.project' in field: print('foreign' if s['mode']=='foreign' or (oneoff and s['mode']=='settings_foreign_retained') else 'codex-christi-frontend')
    elif 'com.docker.compose.service' in field: print(oneoff or 'app')
    elif '.State.Status' in field: print('running')
    elif '.State.Health.Status' in field: print('healthy')
    elif '.Image' in field: print(s['current'])
    else: raise SystemExit('unknown inspect '+field)
    raise SystemExit(0)
if a and a[0]=='compose':
    if 'config' in a:
        if '--services' in a:
            print('app\ndatastore-check')
            if os.environ.get('DEPLOY_IMAGE')==s['new'] or s.get('modern_old'): print('release-settings-check')
        raise SystemExit(0)
    if 'ps' in a: print('frontend-container'); raise SystemExit(0)
    if 'run' in a:
        service=a[-1]
        if service=='datastore-check' and s['mode']=='runtime_changed_during_preflight':
            pathlib.Path(os.environ['APP_DIR'], '.env.production').write_text('PAYPAL_PAYMENT_MODE=live\n')
        if service=='release-settings-check' and s['mode'] in ('settings_failure_retained','settings_foreign_retained'):
            s.setdefault('checks',{})[a[a.index('--name')+1]]=service; save(); raise SystemExit(143)
        failed=((s['mode']=='settings_failure' and service=='release-settings-check')
                or (s['mode']=='database_failure' and service=='datastore-check')
                or (s['mode']=='migration_failure' and service=='datastore-migrate'))
        raise SystemExit(1 if failed else 0)
    if 'up' in a:
        s['current']=os.environ['DEPLOY_IMAGE']; save()
        raise SystemExit(1 if s['mode']=='recovery_failure' or (s['current']==s['new'] and s['mode']=='app_failure') else 0)
    if 'exec' in a:
        print(s['new_revision'] if s['current']==s['new'] else s['old_revision'])
        raise SystemExit(0)
raise SystemExit('unhandled fake docker command: '+repr(a))
'''
FAKE_PROXY = r'''#!/usr/bin/env python3
import json, os, pathlib, sys
p=pathlib.Path(os.environ['RELEASE_FIXTURE']); s=json.loads(p.read_text())
with p.with_suffix('.proxy').open('a') as f: f.write(sys.argv[-1]+'\n')
raise SystemExit(1 if s['mode']=='proxy_failure' and sys.argv[-1]==s['new_revision'] else 0)
'''


FIXTURE_PYTHON = r'''
import hashlib, http.client, json, os, pathlib, sys, time
from urllib.parse import urlsplit

args = sys.argv[1:]
while args and args[0] in ('-I', '-B'):
    args = args[1:]
if not args or args[0] != '-':
    os.execv(sys.executable, [sys.executable, *sys.argv[1:]])

source = sys.stdin.buffer.read()
sys.argv = args
if b'HTTPSConnection' in source:
    fixture = pathlib.Path(os.environ['RELEASE_FIXTURE'])
    state = json.loads(fixture.read_text())

    class Response:
        def __init__(self, status, body, headers):
            self.status = status
            self.headers = headers
            self.body = body

        def getheader(self, name, default=None):
            return self.headers.get(name.lower(), default)

        def getheaders(self):
            return list(self.headers.items())

        def read(self, limit=None):
            return self.body if limit is None else self.body[:limit]

    class Connection:
        def __init__(self, host, port=None, **options):
            self.host = host

        def request(self, method, path, **options):
            assert method == 'GET', method
            self.path = path

        def close(self):
            pass

        def getresponse(self):
            hostname = self.host
            parts = urlsplit(self.path)
            revision = state['new_revision'] if state['current'] == state['new'] else state['old_revision']
            requests = fixture.with_suffix('.http')
            with requests.open('a') as stream:
                index = stream.tell()
                stream.write(json.dumps({'host': hostname, 'path': self.path, 'revision': revision}) + '\n')
            request_id = hashlib.sha256(str(index).encode()).hexdigest()[:32]
            headers = {'x-request-id': request_id, 'cf-ray': '123456789abcdef0-IAD', 'cf-cache-status': 'DYNAMIC'}
            if parts.path == '/next-api/health/ready':
                row = {'host': hostname, 'request_id': request_id, 'status': '200', 'cache_status': '-',
                       'request': 'GET /next-api/health/ready HTTP/2.0'}
                if state['mode'] == 'wrong_proxy_path' and hostname == 'www.codexchristi.org':
                    row['request'] = 'GET /unrelated HTTP/2.0'
                with fixture.with_suffix('.nginx').open('a') as stream:
                    stream.write(json.dumps(row) + '\n')
                wrong_revision = state['mode'] == 'wrong_revision' or (
                    state['mode'] == 'candidate_wrong_revision' and revision == state['new_revision']
                )
                if wrong_revision and hostname == 'www.codexchristi.shop':
                    revision = 'f' * 40
                headers.update({'content-type': 'application/json', 'cache-control': 'no-store'})
                return Response(200, json.dumps({'status': 'ready', 'revision': revision}).encode(), headers)
            if parts.path in ('/', '/shop'):
                html = b'<script src="/_next/static/runtime.js"></script><link href="/_next/static/main.css">'
                return Response(200, html, {**headers, 'content-type': 'text/html'})
            if parts.path.startswith('/_next/static/'):
                content_type = 'text/css' if parts.path.endswith('.css') else 'application/javascript'
                return Response(200, b'fixture asset', {**headers, 'content-type': content_type})
            if parts.path == '/api/v1/product/all-products':
                return Response(200, b'[]', {**headers, 'content-type': 'application/json'})
            if parts.path == '/shop/categories' and hostname.endswith('.shop'):
                location = f'https://{hostname}/categories?{parts.query}'
                return Response(308, b'', {**headers, 'location': location})
            raise AssertionError((hostname, self.path))

    http.client.HTTPSConnection = Connection
    time.sleep = lambda seconds: None

exec(compile(source, '<stdin>', 'exec'), {'__name__': '__main__', '__file__': '<stdin>'})
'''


class ComposeRevisionTests(unittest.TestCase):
    def test_release_revision_overrides_stale_runtime_revision_without_changing_settings(self):
        docker = shutil.which('docker')
        if docker is None:
            self.skipTest('Docker Compose CLI is unavailable; no daemon is needed for this check.')
        with tempfile.TemporaryDirectory(prefix='codex-compose-revision-test-') as temporary:
            root = Path(temporary)
            config = root / 'docker-config'
            config.mkdir()
            # Docker Desktop keeps its public CLI plugins inside the application.
            # Use that location without reading the user's Docker configuration.
            plugins = Path('/Applications/Docker.app/Contents/Resources/cli-plugins')
            if (plugins / 'docker-compose').is_file():
                (config / 'config.json').write_text(json.dumps({'cliPluginsExtraDirs': [str(plugins)]}))
            environment = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
                           'HOME': str(root), 'LANG': 'C', 'DOCKER_CONFIG': str(config),
                           'DOCKER_HOST': 'unix://' + str(root / 'no-daemon.sock')}
            version = subprocess.run([docker, 'compose', 'version', '--short'],
                                     env=environment, capture_output=True, text=True, timeout=20)
            if version.returncode:
                self.skipTest('Docker Compose CLI plugin is unavailable; no daemon is needed for this check.')
            runtime = root / 'runtime.env'
            original = 'APP_REVISION=' + OLD_REV + '\nPRIVATE_FIXTURE=preserved-value\n'
            runtime.write_text(original)
            revision = 'b' * 40
            release = root / 'release.env'
            release.write_text('DEPLOY_REVISION=' + revision + '\nDEPLOY_IMAGE=' + NEW
                               + '\nDATASTORE_CHECK_IMAGE=' + CHECK
                               + '\nRUNTIME_ENV_FILE=' + str(runtime) + '\n')
            result = subprocess.run([
                docker, 'compose', '--project-directory', str(root), '--env-file', str(release),
                '-f', str(COMPOSE_FILE), '--profile', 'verify', 'config', '--format', 'json'],
                env=environment, capture_output=True, text=True, timeout=20)
            self.assertEqual(result.returncode, 0, result.stderr)
            model = json.loads(result.stdout)
            app = model['services']['app']
            self.assertEqual(app['environment']['APP_REVISION'], revision)
            self.assertEqual(app['environment']['PRIVATE_FIXTURE'], 'preserved-value')
            self.assertEqual(runtime.read_text(), original)
            self.assertFalse(app.get('ports'))
            self.assertEqual(set(app['networks']), {'webserver-network', 'frontend-egress'})
            self.assertEqual({mount['source'] for mount in app['volumes']},
                             {'merchize_price_catalog_data', 'next_image_cache'})
            self.assertEqual(model['networks']['webserver-network']['name'], 'codex-christi-network')
            self.assertEqual(model['volumes']['merchize_price_catalog_data']['name'], 'codex-christi-next-data')


class WorkflowContractTests(unittest.TestCase):
    def test_build_context_keeps_nested_tests_and_deployment_tools_out(self):
        ignored = (DOCKERFILE.parent / '.dockerignore').read_text().splitlines()
        self.assertIn('**/*.test.*', ignored)
        self.assertIn('**/*.spec.*', ignored)
        self.assertIn('scripts/deployment/', ignored)

    def test_review_branch_pushes_run_checks_and_pull_requests_target_main(self):
        workflow = WORKFLOW.read_text()
        events = workflow.split('\npermissions:', 1)[0]
        push = events.split('  push:\n', 1)[1].split('  pull_request:\n', 1)[0]
        pull_request = events.split('  pull_request:\n', 1)[1]
        for event, expected in ((push, ['**']), (pull_request, ['main'])):
            match = re.search(r'^    branches: \[(.*?)\]$', event, re.MULTILINE)
            self.assertIsNotNone(match)
            branches = [value.strip().strip('\"\'') for value in match[1].split(',')]
            self.assertEqual(branches, expected)
            self.assertNotRegex(event, r'(?m)^    (?:paths|paths-ignore|branches-ignore):')

    def test_only_enabled_protected_main_pushes_in_attempt_one_can_stage(self):
        workflow = WORKFLOW.read_text()
        condition = "env.STAGE_REQUESTED == 'true'"
        stage_gate = re.search(r'^      STAGE_REQUESTED: (.+)$', workflow, re.MULTILINE).group(1)
        self.assertEqual(stage_gate, "${{ github.event_name == 'push' && "
                         "github.repository == 'Codex-Christi/codex_christi_frontend' && "
                         "github.ref == 'refs/heads/main' && github.ref_protected && "
                         "github.run_attempt == '1' && vars.LEASEWEB_FRONTEND_STAGE_ENABLED == 'true' }}")
        for name in ('Package exactly the tested image pair for staging', 'Prepare pinned SSH host authentication',
                     'Submit the checked image pair to the private inbox'):
            step = workflow.split(f'      - name: {name}\n', 1)[1].split('\n      -', 1)[0]
            self.assertIn('        if: ' + condition + '\n', step)
        for marker in ('      - name: Prepare staging evidence', '      - uses: actions/upload-artifact@'):
            step = workflow.split(marker, 1)[1].split('\n      -', 1)[0]
            self.assertIn('        if: always() && ' + condition + '\n', step)
        self.assertIn('  workflow_dispatch:', workflow)
        self.assertIn('needs: verify', workflow)
        self.assertNotIn('LEASEWEB_FRONTEND_DEPLOY_ENABLED', workflow)
        self.assertIn('secrets.LEASEWEB_STAGE_SSH_KEY', workflow)
        self.assertIn('secrets.LEASEWEB_STAGE_SSH_HOST_KEYS', workflow)
        self.assertEqual(workflow.count('secrets.'), 2)
        self.assertNotIn('git fetch origin main', workflow)
        self.assertNotIn('docker load', workflow)
        self.assertNotIn('scp ', workflow)
        self.assertNotIn('release/leaseweb', workflow)

    def test_protected_main_releases_use_build_proof_without_a_second_review(self):
        workflow = WORKFLOW.read_text()
        self.assertEqual(re.findall(r'^  ([a-z-]+):$', workflow.split('\njobs:\n', 1)[1], re.MULTILINE),
                         ['verify', 'container-build', 'deploy'])
        deploy = workflow.split('\n  deploy:\n', 1)[1]
        self.assertIn('needs: [verify, container-build]', deploy)
        for condition in ("github.event_name == 'push'", "github.repository == 'Codex-Christi/codex_christi_frontend'",
                          "github.ref == 'refs/heads/main'", 'github.ref_protected', "github.run_attempt == '1'",
                          "vars.LEASEWEB_FRONTEND_STAGE_ENABLED == 'true'", "needs.verify.result == 'success'",
                          "needs.container-build.result == 'success'", "needs.container-build.outputs.staged == 'true'"):
            self.assertIn(condition, deploy.split('    runs-on:', 1)[0])
        self.assertIn('archive_bytes: ${{ steps.staging-evidence.outputs.archive_bytes }}', workflow)
        self.assertIn('archive_sha256: ${{ steps.staging-evidence.outputs.archive_sha256 }}', workflow)
        self.assertIn('ARCHIVE_BYTES: ${{ needs.container-build.outputs.archive_bytes }}', deploy)
        self.assertIn('ARCHIVE_SHA256: ${{ needs.container-build.outputs.archive_sha256 }}', deploy)
        self.assertIn("&& 'codex-christi-frontend-deploy'", workflow.split('\njobs:\n', 1)[0])
        self.assertIn('cancel-in-progress: false', workflow.split('\njobs:\n', 1)[0])
        self.assertNotIn('concurrency:', deploy)
        self.assertNotIn('environment: leaseweb-frontend', workflow)
        self.assertNotIn('LEASEWEB_FRONTEND_APPROVAL_ENABLED', workflow)
        self.assertIn('name: frontend-staging-proof-${{ github.run_id }}-${{ github.run_attempt }}', workflow)
        self.assertIn("if: steps.staging-evidence.outputs.staged == 'true'", workflow)

    def test_node_policy_is_version_controlled_and_images_need_no_application_environment(self):
        workflow = WORKFLOW.read_text()
        dockerfile = DOCKERFILE.read_text()
        self.assertNotIn('vars.CODEX_NODE_IMAGE', workflow)
        self.assertNotIn('vars.CODEX_NEXT_PUBLIC_BUILD_ENV', workflow)
        self.assertEqual(workflow.count('scripts/resolve-node-image.py --github-output'), 1)
        self.assertEqual(workflow.count('NODE_IMAGE: ${{ needs.verify.outputs.node_image }}'), 1)
        self.assertEqual(workflow.count('NODE_VERSION: ${{ needs.verify.outputs.node_version }}'), 1)
        self.assertIn('node-version: ${{ steps.node-base.outputs.node_version }}', workflow)
        for removed in ('config/public-build.env', 'production_env', 'release-public-settings.json'):
            self.assertNotIn(removed, workflow)
            self.assertNotIn(removed, dockerfile)
        self.assertIn('RUN yarn build', dockerfile)
        self.assertIn('LABEL org.codex-christi.release-settings=2', dockerfile)
        self.assertIn('COPY scripts/runtime-config.mjs ./scripts/runtime-config.mjs', dockerfile)
        self.assertEqual(workflow.count('/checks/node-runtime.mjs native'), 1)
        self.assertEqual(workflow.count('--env "EXPECTED_NODE_VERSION=$NODE_VERSION"'), 1)

    def test_exact_built_images_are_tested_then_packaged_without_rebuild(self):
        workflow = WORKFLOW.read_text()
        bake = (DOCKERFILE.parent / 'docker-bake.hcl').read_text()
        self.assertEqual(workflow.count('docker/bake-action@59cb1203cd42bcefd40a1b6d73b589e48c86040e'), 1)
        self.assertIn('source: .', workflow)
        self.assertIn('files: docker-bake.hcl', workflow)
        self.assertIn('builder: default', workflow)
        self.assertIn('targets: default', workflow)
        self.assertIn('load: true', workflow)
        self.assertIn('push: false', workflow)
        self.assertIn('APP_REVISION: ${{ github.sha }}', workflow)
        self.assertNotIn('docker buildx build ', workflow)
        self.assertIn('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"', workflow)
        self.assertIn('test -z "$(git status --porcelain=v1 --untracked-files=normal)"', workflow)
        self.assertIn('targets = ["runtime", "datastore-check"]', bake)
        self.assertIn('platforms  = ["linux/amd64"]', bake)
        self.assertIn('NODE_IMAGE   = NODE_IMAGE', bake)
        self.assertIn('APP_REVISION = APP_REVISION', bake)
        for target, tag in (('runtime', 'codex-christi-next'),
                            ('datastore-check', 'codex-christi-datastore-check')):
            definition = bake.split(f'target "{target}" {{', 1)[1].split('\n}', 1)[0]
            self.assertIn(f'target     = "{target}"', definition)
            self.assertIn('inherits   = ["_shared"]', definition)
            self.assertIn(f'tags       = ["{tag}:${{APP_REVISION}}"]', definition)
        self.assertIn('bash scripts/tests/check-runtime-image-config.sh "$RUNTIME_IMAGE" "$CHECKER_IMAGE"', workflow)
        self.assertEqual(workflow.count('RUNTIME_IMAGE: ${{ steps.build.outputs.runtime_image }}'), 3)
        self.assertEqual(workflow.count('CHECKER_IMAGE: ${{ steps.build.outputs.checker_image }}'), 3)
        self.assertLess(workflow.index('Verify the exact built images offline'),
                        workflow.index('Package exactly the tested image pair for staging'))
        self.assertIn('test "$(docker image inspect --format \'{{.Id}}\' "codex-christi-next:$GITHUB_SHA")" = "$RUNTIME_IMAGE"', workflow)
        self.assertIn('test "$(docker image inspect --format \'{{.Id}}\' "codex-christi-datastore-check:$GITHUB_SHA")" = "$CHECKER_IMAGE"', workflow)
        self.assertIn('docker save "codex-christi-next:$GITHUB_SHA" "codex-christi-datastore-check:$GITHUB_SHA"', workflow)
        checks = RUNTIME_IMAGE_CHECK.read_text()
        self.assertIn('for mode in sandbox live; do', checks)
        self.assertIn('/checks/runtime-config.mjs "$mode"', checks)
        self.assertIn('node "$checker_image" --import tsx /app/scripts/check-checker-image.mjs', checks)
        self.assertTrue(all('--network none --read-only' in line for line in checks.splitlines() if 'docker run ' in line))

    def test_persistent_caches_require_trusted_main_and_supported_runner(self):
        workflow = WORKFLOW.read_text()
        bake = (DOCKERFILE.parent / 'docker-bake.hcl').read_text()
        condition = "env.TRUSTED_MAIN == 'true' && inputs.cold_build != true"
        trusted_main = re.search(r'^  TRUSTED_MAIN: (.+)$', workflow, re.MULTILINE).group(1)
        for requirement in ("github.repository == 'Codex-Christi/codex_christi_frontend'",
                            "github.ref == 'refs/heads/main'", 'github.ref_protected',
                            "github.event_name == 'push' || github.event_name == 'workflow_dispatch'"):
            self.assertIn(requirement, trusted_main)
        self.assertIn('cache: ${{ ' + condition + " && 'yarn' || '' }}", workflow)
        self.assertIn('package-manager-cache: false', workflow)
        self.assertIn('cache-dependency-path: yarn.lock', workflow)
        self.assertIn('CACHE_REQUESTED: ${{ ' + condition + ' }}', workflow)
        self.assertIn('cache_enabled=false', workflow)
        self.assertIn('[[ "$CACHE_REQUESTED" == true ]]', workflow)
        self.assertIn('driver-type io.containerd.snapshotter.v1', workflow)
        self.assertIn('TRUSTED_BUILDKIT_CACHE: ${{ steps.prepare-build.outputs.trusted_cache }}', workflow)
        self.assertIn('default = false', bake)
        for target, scope in (('runtime', 'runtime'), ('datastore-check', 'checker')):
            definition = bake.split(f'target "{target}" {{', 1)[1].split('\n}', 1)[0]
            self.assertEqual(definition.count('TRUSTED_BUILDKIT_CACHE ? ["type=gha,version=2,'), 2)
            self.assertEqual(definition.count(f'scope=codex-christi-frontend-{scope}-amd64-v1,'), 2)
            self.assertEqual(definition.count('] : []'), 2)
            self.assertIn('mode=max,ignore-error=true,timeout=90s', definition)
        self.assertNotIn('cache-to=', workflow)
        self.assertNotIn('ACTIONS_RUNTIME_TOKEN', workflow)
        self.assertIn("permissions:\n  contents: read\n", workflow)
        self.assertEqual(workflow.count('secrets.'), 2)
        self.assertIn("DOCKER_BUILD_RECORD_UPLOAD: 'false'", workflow)
        for action in re.findall(r'(?m)^\s*(?:- )?uses: (\S+)', workflow):
            self.assertRegex(action, r'^[^@]+@[0-9a-f]{40}$')

    def test_cache_capability_gate_falls_back_without_a_daemon_configuration_change(self):
        workflow = WORKFLOW.read_text()
        body = workflow.split('      - name: Qualify the exact base and select the supported cache mode\n', 1)[1]
        body = body.split('        run: |\n', 1)[1].split('\n      - name:', 1)[0]
        script = '\n'.join(line[10:] for line in body.splitlines()) + '\n'
        with tempfile.TemporaryDirectory(prefix='codex-cache-gate-fixture-') as folder:
            root = Path(folder)
            git = root / 'git'
            git.write_text("""#!/usr/bin/env python3
import os, sys
if sys.argv[1:] == ['rev-parse', 'HEAD']: print(os.environ['GITHUB_SHA'])
elif sys.argv[1] != 'status': raise SystemExit(1)
""")
            docker = root / 'docker'
            docker.write_text("""#!/usr/bin/env python3
import os, pathlib, sys
a = sys.argv[1:]
with pathlib.Path(os.environ['CALLS']).open('a') as f: f.write(a[0] + '\\n')
if a[0] == 'pull': pass
elif a[0] == 'run': print(os.environ['NODE_VERSION'] + ' linux/x64')
elif a[0] == 'version':
    if os.environ['ENGINE'] == 'unavailable': raise SystemExit(1)
    print(os.environ['ENGINE'])
elif a[:2] == ['buildx', 'version']: print('github.com/docker/buildx ' + os.environ['BUILDX'])
elif a[0] == 'info': print(os.environ['DRIVER'])
else: raise SystemExit(1)
""")
            git.chmod(0o700)
            docker.chmod(0o700)
            env = dict(os.environ, PATH=str(root) + os.pathsep + os.environ['PATH'],
                       CALLS=str(root / 'calls'), GITHUB_OUTPUT=str(root / 'outputs'),
                       GITHUB_SHA='a' * 40, NODE_VERSION='26.13.1', NODE_IMAGE='docker.io/library/node@sha256:' + 'a' * 64)
            containerd = 'driver-type io.containerd.snapshotter.v1'
            cases = [
                ('true', '28.0.1', 'v0.21.0', containerd, True),
                ('true', '30.0.1', 'v0.32.0', containerd, True),
                ('true', '27.9.9', 'v0.32.0', containerd, False),
                ('true', '30.0.1', 'v0.20.9', containerd, False),
                ('true', '30.0.1', 'v0.32.0', 'Backing Filesystem extfs', False),
                ('true', 'unavailable', 'v0.32.0', containerd, False),
                ('false', '30.0.1', 'v0.32.0', containerd, False),
            ]
            for request, engine, buildx, driver, enabled in cases:
                with self.subTest(request=request, engine=engine, buildx=buildx, driver=driver):
                    (root / 'calls').write_text('')
                    (root / 'outputs').write_text('')
                    result = subprocess.run(['bash', '-c', script], env={**env, 'CACHE_REQUESTED': request,
                                            'ENGINE': engine, 'BUILDX': buildx, 'DRIVER': driver},
                                            capture_output=True, text=True, timeout=15)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    outputs = dict(line.split('=', 1) for line in (root / 'outputs').read_text().splitlines())
                    self.assertEqual(outputs['trusted_cache'], str(enabled).lower())
                    self.assertRegex(outputs['base_elapsed_s'], r'^\d+$')
                    self.assertRegex(outputs['bake_started_s'], r'^\d+$')
                    calls = (root / 'calls').read_text().splitlines()
                    self.assertEqual(calls[:2], ['pull', 'run'])
                    if request == 'false':
                        self.assertEqual(calls, ['pull', 'run'])

    def test_prisma_cache_reuses_only_complete_exact_input_outputs(self):
        workflow = WORKFLOW.read_text()
        cache = workflow.split('      - name: Cache Prisma clients by exact generation inputs\n', 1)[1]
        cache = cache.split('\n      - name:', 1)[0]
        self.assertIn("if: env.TRUSTED_MAIN == 'true' && inputs.cold_build != true", cache)
        self.assertNotIn('restore-keys:', cache)
        self.assertIn("hashFiles('prisma/**/*.prisma', 'prisma.config.ts', 'tsconfig.json', "
                      "'package.json', 'yarn.lock', '.yarnrc.yml', '.github/workflows/push-to-main.yml')", cache)
        body = workflow.split('      - name: Reuse or generate all five clients without database access\n', 1)[1]
        body = body.split('        run: |\n', 1)[1].split('\n      - name:', 1)[0]
        script = '\n'.join(line[10:] for line in body.splitlines()) + '\n'
        clients = [
            'src/lib/prisma/adminOpsLedger/generated/adminOpsLedger/client.ts',
            'src/lib/prisma/shop/merchize/generated/merchizeCatalog/client.ts',
            'src/lib/prisma/shop/merchizeFulfillmentOps/generated/merchizeFulfillmentOps/client.ts',
            'src/lib/prisma/shop/paypal/txLedger/generated/paypalTxLedger/client.ts',
            'src/lib/prisma/userSecurity/generated/userSecurity/client.ts',
        ]
        for hit, incomplete, generated in (('true', False, 0), ('false', False, 5), ('true', True, 5)):
            with (self.subTest(hit=hit, incomplete=incomplete),
                  tempfile.TemporaryDirectory(prefix='codex-prisma-cache-fixture-') as folder):
                root = Path(folder)
                schemas = root / 'prisma'
                schemas.mkdir()
                for number, path in enumerate(clients):
                    (schemas / f'{number}.prisma').touch()
                    client = root / path
                    client.parent.mkdir(parents=True)
                    if not incomplete or number < len(clients) - 1:
                        client.write_text('cached client')
                yarn = root / 'yarn'
                yarn.write_text("""#!/usr/bin/env python3
import json, os, pathlib
with pathlib.Path('calls').open('a') as calls: calls.write('generate\\n')
for client in json.loads(os.environ['CLIENTS']): pathlib.Path(client).write_text('generated client')
""")
                yarn.chmod(0o700)
                env = dict(os.environ, PATH=str(root) + os.pathsep + os.environ['PATH'],
                           CLIENT_CACHE_HIT=hit, CLIENTS=json.dumps(clients), GITHUB_OUTPUT=str(root / 'outputs'))
                result = subprocess.run(['bash', '-c', script], env=env, cwd=root,
                                        capture_output=True, text=True, timeout=15)
                self.assertEqual(result.returncode, 0, result.stderr)
                calls = root / 'calls'
                self.assertEqual(len(calls.read_text().splitlines()) if calls.exists() else 0, generated)
                self.assertIn(f'reused={str(generated == 0).lower()}\n', (root / 'outputs').read_text())

    def test_bake_resolves_exact_local_targets_and_optional_cache_without_daemon(self):
        docker = shutil.which('docker')
        if docker is None:
            self.skipTest('Docker CLI unavailable; Bake print requires no daemon.')
        with tempfile.TemporaryDirectory(prefix='codex-bake-print-test-') as folder:
            root = Path(folder)
            plugins = Path('/Applications/Docker.app/Contents/Resources/cli-plugins')
            if (plugins / 'docker-buildx').is_file():
                (root / 'config.json').write_text(json.dumps({'cliPluginsExtraDirs': [str(plugins)]}))
            node = 'docker.io/library/node@sha256:' + 'a' * 64
            revision = 'b' * 40
            env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'DOCKER_CONFIG': str(root),
                   'DOCKER_HOST': 'unix://' + str(root / 'no-daemon.sock'),
                   'NODE_IMAGE': node, 'APP_REVISION': revision}
            version = subprocess.run([docker, 'buildx', 'version'], env=env,
                                     capture_output=True, text=True, timeout=20)
            if version.returncode:
                self.skipTest('Docker Buildx CLI plugin unavailable; no daemon is needed.')
            for cache in ('false', 'true'):
                result = subprocess.run([docker, 'buildx', 'bake', '--print', '--load', '--file', 'docker-bake.hcl', 'default'],
                                        cwd=DOCKERFILE.parent, env={**env, 'TRUSTED_BUILDKIT_CACHE': cache},
                                        capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                model = json.loads(result.stdout)
                self.assertEqual(set(model['group']['default']['targets']), {'runtime', 'datastore-check'})
                self.assertEqual(set(model['target']), {'runtime', 'datastore-check'})
                for key, image, scope in (('runtime', 'codex-christi-next', 'runtime'),
                                          ('datastore-check', 'codex-christi-datastore-check', 'checker')):
                    target = model['target'][key]
                    self.assertEqual(target['context'], '.')
                    self.assertEqual(target['dockerfile'], 'Dockerfile')
                    self.assertEqual(target['args'], {'NODE_IMAGE': node, 'APP_REVISION': revision})
                    self.assertEqual(target['platforms'], ['linux/amd64'])
                    self.assertEqual(target['target'], key)
                    self.assertEqual(target['tags'], [f'{image}:{revision}'])
                    self.assertEqual(target['output'], [{'type': 'docker'}])
                    self.assertFalse(target.get('secret'))
                    self.assertFalse(target.get('ssh'))
                    for direction in ('cache-from', 'cache-to'):
                        if cache == 'true':
                            self.assertEqual(len(target[direction]), 1)
                            record = target[direction][0]
                            self.assertEqual(record['scope'], f'codex-christi-frontend-{scope}-amd64-v1')
                            self.assertEqual(record['type'], 'gha')
                            self.assertEqual(record['version'], '2')
                        else:
                            self.assertFalse(target.get(direction))

    def test_no_production_source_uses_static_next_public_environment_lookups(self):
        root = DOCKERFILE.parent
        static_lookup = re.compile(r"\bprocess\s*\.\s*env\s*(?:\.\s*NEXT_PUBLIC_\w+|\[\s*['\"]NEXT_PUBLIC_\w+['\"]\s*\])")
        paths = [root / 'next.config.mjs', *(root / 'src').rglob('*')]
        offenders = []
        for path in paths:
            if (path.suffix not in ('.ts', '.tsx', '.js', '.jsx', '.mjs') or not path.is_file()
                    or 'generated' in path.parts or re.search(r'\.(?:test|spec)\.', path.name)):
                continue
            if static_lookup.search(path.read_text()):
                offenders.append(str(path.relative_to(root)))
        self.assertEqual(offenders, [], 'Static browser build lookups must be replaced with runtime configuration.')
        self.assertIn('config/public-build.env', (root / '.dockerignore').read_text())
        self.assertIn('/config/public-build.env', (root / '.gitignore').read_text())

    def test_stage_transmits_only_fixed_request_and_checks_receipt(self):
        workflow = WORKFLOW.read_text()
        body = workflow.split('      - name: Submit the checked image pair to the private inbox\n', 1)[1]
        body = body.split('        run: |\n', 1)[1].split('\n      - name:', 1)[0]
        script = '\n'.join(line[10:] for line in body.splitlines()) + '\n'
        with tempfile.TemporaryDirectory(prefix='codex-workflow-stage-fixture-') as folder:
            root = Path(folder)
            artifact = b'synthetic archive bytes\n'
            (root / 'frontend-release.tar.gz').write_bytes(artifact)
            revision = 'a' * 40
            digest = hashlib.sha256(artifact).hexdigest()
            fixture_commands = {
                'timeout': '#!/bin/sh\nshift\nexec "$@"\n',
                'sleep': '#!/bin/sh\nexit 0\n',
                'gh': '''#!/usr/bin/env python3
import os, pathlib, sys
assert sys.argv[1:] == ['api', '--hostname', 'github.com',
                        'repos/Codex-Christi/codex_christi_frontend/branches/main',
                        '--jq', 'select(.protected == true) | .commit.sha']
scenario = os.environ['SCENARIO']
if scenario == 'unprotected': raise SystemExit(0)
uploaded = pathlib.Path(os.environ['RUNNER_TEMP'], 'calls').read_text() != ''
if scenario == 'superseded' or (scenario == 'superseded-after-refusal' and uploaded):
    print('b' * 40)
else:
    print(os.environ['GITHUB_SHA'])
''',
                'ssh': '''#!/usr/bin/env python3
import hashlib, os, pathlib, sys
data = sys.stdin.buffer.read()
args = sys.argv[1:]
revision = os.environ['GITHUB_SHA']
digest = hashlib.sha256(data).hexdigest()
assert args[-2] == 'codex-christi-frontend-deploy@216.22.53.127'
assert 'StrictHostKeyChecking=yes' in args and 'IdentityAgent=none' in args
root = pathlib.Path(os.environ['RUNNER_TEMP'])
prepared = root / 'prepared'
scenario = os.environ['SCENARIO']
if args[-1].startswith('prepare '):
    assert args[-1] == f"prepare {os.environ['GITHUB_RUN_ID']} {revision}"
    assert not data and '-n' in args and not prepared.exists()
    prepared.touch()
    print('wrong-preparation' if scenario == 'bad-prepare' else f'CODEX_RELEASE_PREPARED=frontend:{revision}')
    raise SystemExit(0)
assert prepared.exists() and args[-1] == f'stage {revision} {len(data)} {digest}'
calls = root / 'calls'
first = calls.read_text() == ''
with calls.open('a') as stream: stream.write('stage\\n')
if scenario == 'transport-denied': raise SystemExit(255)
if scenario == 'exhausted' or (first and scenario in ('temporarily-full', 'superseded-after-refusal')):
    print('CODEX_RELEASE_STAGE=refused')
    raise SystemExit(1)
print('wrong-receipt' if scenario == 'bad-receipt' else f'CODEX_RELEASE_STAGED=frontend:{revision}:{digest}:{len(data)}')
''',
            }
            for name, content in fixture_commands.items():
                command = root / name
                command.write_text(content)
                command.chmod(0o700)
            env = dict(os.environ, PATH=str(root) + os.pathsep + os.environ['PATH'],
                       RUNNER_TEMP=str(root), GITHUB_SHA=revision, GITHUB_RUN_ID='789',
                       VPS_USER='codex-christi-frontend-deploy',
                       VPS_HOST='216.22.53.127', GITHUB_OUTPUT=str(root / 'outputs'))
            receipt = root / 'frontend-stage-receipt'
            cases = [('ready', 0, 1, True), ('temporarily-full', 0, 2, True),
                     ('exhausted', 1, 10, False), ('bad-receipt', 1, 1, False),
                     ('transport-denied', 255, 1, False), ('superseded', 0, 0, False),
                     ('superseded-after-refusal', 0, 1, False), ('unprotected', 1, 0, False),
                     ('bad-prepare', 1, 0, False)]
            for scenario, exit_code, calls, staged in cases:
                with self.subTest(scenario=scenario):
                    (root / 'calls').write_text('')
                    (root / 'outputs').write_text('')
                    (root / 'prepared').unlink(missing_ok=True)
                    receipt.unlink(missing_ok=True)
                    result = subprocess.run(['bash', '-c', script], env={**env, 'SCENARIO': scenario},
                                            capture_output=True, text=True, timeout=15)
                    self.assertEqual(result.returncode, exit_code, result.stderr)
                    self.assertEqual(len((root / 'calls').read_text().splitlines()), calls)
                    self.assertEqual((root / 'prepared').exists(), calls > 0 or scenario == 'bad-prepare')
                    self.assertEqual(receipt.exists(), staged, result.stdout)
                    if staged:
                        self.assertEqual(receipt.read_text(),
                                         f'CODEX_RELEASE_STAGED=frontend:{revision}:{digest}:{len(artifact)}\n')
                        self.assertRegex((root / 'outputs').read_text(),
                                         r'archive_hash_s=\d+\ntransfer_and_receipt_s=\d+\n')

    def test_staging_proof_never_claims_deployment(self):
        body = WORKFLOW.read_text().split('      - name: Prepare staging evidence\n', 1)[1]
        body = body.split('        run: |\n', 1)[1].split('\n      - uses:', 1)[0]
        script = '\n'.join(line[10:] for line in body.splitlines()) + '\n'
        with tempfile.TemporaryDirectory(prefix='codex-stage-proof-fixture-') as folder:
            root = Path(folder)
            receipt = root / 'frontend-stage-receipt'
            revision, digest = 'a' * 40, 'b' * 64
            valid = f'CODEX_RELEASE_STAGED=frontend:{revision}:{digest}:10\n'
            env = dict(os.environ, RUNNER_TEMP=folder, GITHUB_SHA=revision, GITHUB_SERVER_URL='https://github.com',
                       GITHUB_REPOSITORY='fixture/frontend', GITHUB_RUN_ID='1', GITHUB_RUN_ATTEMPT='2',
                       GITHUB_OUTPUT=str(root / 'output'),
                       NODE_IMAGE='docker.io/library/node@sha256:' + 'a' * 64, NODE_VERSION='26.13.1',
                       RUNTIME_IMAGE=NEW, CHECKER_IMAGE=CHECK)
            for raw, outcome, image_outcome, staged in ((valid, 'success', 'success', True),
                                                       (valid, 'failure', 'success', False),
                                                       (valid + '\n', 'success', 'success', False),
                                                       (valid, 'success', 'failure', False)):
                receipt.write_text(raw)
                result = subprocess.run(['bash', '-c', script], cwd=root, env={**env, 'STAGE_OUTCOME': outcome,
                                        'IMAGE_CHECK_OUTCOME': image_outcome},
                                        capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                proof = json.loads((root / 'staging-proof' / 'proof.json').read_text())
                self.assertEqual(proof['staged'], staged)
                self.assertFalse(proof['deployment_verified'])
                self.assertEqual(proof['run_attempt'], '2')
                self.assertEqual(proof['node_image'], env['NODE_IMAGE'])
                self.assertEqual(proof['node_version'], env['NODE_VERSION'])
                self.assertEqual('sha256' in proof, staged)
                self.assertEqual(proof['images_verified'], image_outcome == 'success')
                self.assertEqual(proof.get('runtime_image'), NEW if image_outcome == 'success' else None)
                self.assertEqual(proof.get('checker_image'), CHECK if image_outcome == 'success' else None)
                outputs = f'staged={str(staged).lower()}\n'
                if staged:
                    outputs += f'archive_bytes=10\narchive_sha256={digest}\n'
                self.assertTrue((root / 'output').read_text().endswith(outputs))

    def test_deploy_sends_one_fixed_command_and_requires_exact_leaseweb_confirmation(self):
        body = WORKFLOW.read_text().split('      - name: Activate the staged frontend on Leaseweb\n', 1)[1]
        body = body.split('        run: |\n', 1)[1].split('\n      - name:', 1)[0]
        script = '\n'.join(line[10:] for line in body.splitlines()) + '\n'
        with tempfile.TemporaryDirectory(prefix='codex-workflow-deploy-fixture-') as folder:
            root = Path(folder)
            fixture_commands = {
                'timeout': '#!/bin/sh\nshift\nexec "$@"\n',
                'gh': '''#!/usr/bin/env python3
import os, sys
assert sys.argv[1:] == ['api', '--hostname', 'github.com',
                        'repos/Codex-Christi/codex_christi_frontend/branches/main',
                        '--jq', 'select(.protected == true) | .commit.sha']
scenario = os.environ['SCENARIO']
if scenario == 'unprotected': raise SystemExit(0)
print('b' * 40 if scenario == 'superseded' else os.environ['GITHUB_SHA'])
''',
                'ssh': '''#!/usr/bin/env python3
import os, pathlib, sys
args = sys.argv[1:]
revision = os.environ['GITHUB_SHA']
assert args[-2] == 'codex-christi-frontend-deploy@216.22.53.127'
assert args[-1] == 'deploy 789 ' + revision + ' 42 ' + 'd' * 64
assert 'StrictHostKeyChecking=yes' in args and 'IdentityAgent=none' in args and '-n' in args
assert not sys.stdin.buffer.read()
with pathlib.Path(os.environ['RUNNER_TEMP'], 'deploy-calls').open('a') as stream:
    stream.write('deploy\\n')
scenario = os.environ['SCENARIO']
if scenario == 'denied': raise SystemExit(126)
if scenario == 'superseded':
    print(f'CODEX_RELEASE_SUPERSEDED=frontend:{revision}')
elif scenario == 'extra-output':
    print(f'CODEX_RELEASE_LIVE=frontend:{revision}\\nunexpected output')
else:
    print(f'CODEX_RELEASE_LIVE=frontend:{revision if scenario == "live" else "e" * 40}')
''',
            }
            for name, source in fixture_commands.items():
                command = root / name
                command.write_text(source)
                command.chmod(0o700)
            env = dict(os.environ, PATH=str(root) + os.pathsep + os.environ['PATH'],
                       RUNNER_TEMP=str(root), VPS_USER='codex-christi-frontend-deploy',
                       VPS_HOST='216.22.53.127', GITHUB_SHA='a' * 40, GITHUB_RUN_ID='789',
                       ARCHIVE_BYTES='42', ARCHIVE_SHA256='d' * 64, GITHUB_STEP_SUMMARY=str(root / 'summary'))
            for scenario, code, calls, summary in (
                ('live', 0, 1, 'verified frontend release'),
                ('superseded', 0, 1, 'archived superseded frontend release'),
                ('bad-receipt', 1, 1, ''), ('extra-output', 1, 1, ''), ('denied', 126, 1, ''),
                ('unprotected', 1, 0, ''), ('invalid-request', 1, 0, ''),
            ):
                with self.subTest(scenario=scenario):
                    (root / 'deploy-calls').write_text('')
                    (root / 'summary').write_text('')
                    request = {**env, 'SCENARIO': scenario}
                    if scenario == 'invalid-request':
                        request['ARCHIVE_BYTES'] = '4294967297'
                    result = subprocess.run(['bash', '-c', script], env=request, capture_output=True,
                                            text=True, timeout=15)
                    self.assertEqual(result.returncode, code, result.stderr)
                    self.assertEqual(len((root / 'deploy-calls').read_text().splitlines()), calls)
                    actual = (root / 'summary').read_text()
                    if summary:
                        self.assertIn(summary, actual)
                    else:
                        self.assertEqual(actual, '')

    def test_staging_summary_shows_the_exact_receipt_and_artifact_for_leaseweb(self):
        body = WORKFLOW.read_text().split('      - name: Report the staged frontend deployment\n', 1)[1]
        self.assertIn("if: steps.staging-evidence.outputs.staged == 'true'", body)
        body = body.split('        run: |\n', 1)[1].split('\n      - name:', 1)[0]
        script = '\n'.join(line[10:] for line in body.splitlines()) + '\n'
        with tempfile.TemporaryDirectory(prefix='codex-stage-summary-fixture-') as folder:
            root = Path(folder)
            summary = root / 'summary'
            (root / 'staging-proof').mkdir()
            proof = {'staged': True, 'revision': 'a' * 40, 'sha256': 'b' * 64, 'bytes': 42,
                         'runtime_image': NEW, 'checker_image': CHECK, 'run_attempt': '1',
                     'run_url': 'https://github.com/fixture/frontend/actions/runs/1'}
            (root / 'staging-proof' / 'proof.json').write_text(json.dumps(proof))
            environment = dict(os.environ, ARTIFACT_ID='23', ARTIFACT_DIGEST='d' * 64, GITHUB_STEP_SUMMARY=str(summary))
            result = subprocess.run(['bash', '-c', script], cwd=root, env=environment,
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            for value in (proof['revision'], proof['sha256'], '42 bytes', NEW, CHECK,
                          proof['run_url'] + '/artifacts/23', 'sha256:' + 'd' * 64, 'production deploy script'):
                self.assertIn(value, summary.read_text())



class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='codex-release-test-')
        self.root = Path(self.temp.name)
        self.repo = self.root / 'frontend'
        self.repo.mkdir()
        (self.repo / 'devScripts').mkdir()
        shutil.copyfile(SOURCE, self.repo / 'devScripts' / 'production.sh')
        (self.repo / '.gitignore').write_text('.deploy/\n.env.production\n')
        (self.repo / 'docker-compose.yml').write_text('name: codex-christi-frontend\nservices: {}\n')
        self.git('init', '-q')
        self.git('config', 'user.email', 'release-fixture@example.invalid')
        self.git('config', 'user.name', 'Release Fixture')
        self.git('add', '.')
        self.git('commit', '-qm', 'fixture')
        self.revision = self.git('rev-parse', 'HEAD').stdout.strip()
        (self.repo / '.env.production').write_text('PRIVATE_FIXTURE=unused\n')
        deploy = self.repo / '.deploy'
        deploy.mkdir()
        self.old_manifest = f'DEPLOY_REVISION={OLD_REV}\nDEPLOY_IMAGE={OLD}\nDATASTORE_CHECK_IMAGE={OLD_CHECK}\n'
        (deploy / 'current.env').write_text(self.old_manifest)
        (deploy / 'current-compose.yml').write_text('name: prior-fixture\nservices: {}\n')
        (deploy / 'current-runtime.env').write_text('PRIVATE_FIXTURE=previous\n')
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.executable('docker', FAKE_DOCKER)
        self.executable('python3', '#!' + sys.executable + '\n' + FIXTURE_PYTHON)
        self.executable('systemctl', '''#!/bin/sh
[ "$1" = is-active ] && [ "$2" = --quiet ] && case "$3" in
  codex-christi-host-caddy.service|codex-christi-host-caddy-firewall.service) exit 0;;
  *) exit 1;;
esac
''')
        # CI uses real GNU flock and timeout. macOS fixtures only need commands to
        # exist: release behavior is tested separately from those system tools.
        self.executable('flock', r'''#!/usr/bin/env python3
import fcntl, sys
try:
    fcntl.flock(int(sys.argv[-1]), fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    raise SystemExit(1)
''')
        self.executable('timeout', '#!/bin/sh\nshift 3\nexec "$@"\n')
        self.proxy = self.root / 'reload.sh'
        self.proxy.write_text(FAKE_PROXY)
        self.proxy.chmod(0o700)
        self.state = self.root / 'fixture.json'
        self.state.write_text(json.dumps({'mode':'success','old':OLD,'new':NEW,'check':CHECK,
            'old_revision':OLD_REV,'new_revision':self.revision,'current':OLD,'host_nginx_id':HOST_NGINX_ID}))
        self.env = {**os.environ, 'PATH':str(self.bin)+os.pathsep+os.environ['PATH'],
            'APP_DIR':str(self.repo),'PROXY_RELOAD_SCRIPT':str(self.proxy),
            'DEPLOY_REVISION':self.revision,'DEPLOY_IMAGE':NEW,'DATASTORE_CHECK_IMAGE':CHECK,
            'RELEASE_FIXTURE':str(self.state), 'PROJECT_RELEASE_LOCK':str(self.root/'project-release.lock')}
        self.env.pop('DEPLOYMENT_LOCK_FD', None)

    def tearDown(self):
        self.temp.cleanup()

    def git(self, *args):
        return subprocess.run(['git', *args], cwd=self.repo, text=True, capture_output=True, check=True)

    def executable(self, name, content):
        path=self.bin/name
        path.write_text(content)
        path.chmod(0o700)

    def run_release(self, mode='success', *args, native=False, inherit_locks=()):
        state=json.loads(self.state.read_text()); state['mode']=mode; self.state.write_text(json.dumps(state))
        env = dict(self.env)
        if native:
            env.pop('PROXY_RELOAD_SCRIPT')
        command = ['bash', str(self.repo/'devScripts'/'production.sh'), *args]
        if inherit_locks:
            command = ['bash', '-ec', 'exec 8<"$1" 9<"$2"\nflock -n 8\nflock -n 9\nshift 2\nexec "$@"',
                       'release-fixture', *inherit_locks, *command]
        result=subprocess.run(command, env=env,
                              cwd=self.repo, text=True, capture_output=True)
        self.calls=[json.loads(s) for s in self.state.with_suffix('.calls').read_text().splitlines()] if self.state.with_suffix('.calls').exists() else []
        self.assertNotIn('PRIVATE_FIXTURE', result.stdout+result.stderr)
        forbidden = {'prune','db','down','--remove-orphans'}
        if not env.get('APPROVED_PROTECTED_MAIN'):
            forbidden.add('migrate')
        self.assertFalse(any(set(c['args']) & forbidden for c in self.calls))
        return result

    def public_requests(self):
        return [json.loads(line) for line in self.state.with_suffix('.http').read_text().splitlines()]

    def native_readiness(self, revision):
        return {row['host'] for row in self.public_requests()
                if row['revision'] == revision and row['path'].startswith('/next-api/health/ready?')}

    def prepare_image_only(self):
        deploy = self.repo/'.deploy'
        (deploy/'checkpoints').mkdir(mode=0o700)
        locks = (Path(self.env['PROJECT_RELEASE_LOCK']), deploy/'deployment.lock')
        for path in locks:
            path.touch(mode=0o600)
        self.approved_compose = self.root/'approved-compose.yml'
        self.approved_compose.write_bytes((deploy/'current-compose.yml').read_bytes())
        self.runtime_bytes = b'PAYPAL_PAYMENT_MODE=sandbox\nPRIVATE_FIXTURE=previous\n'
        (self.repo/'.env.production').write_bytes(self.runtime_bytes)
        (deploy/'current-runtime.env').write_bytes(self.runtime_bytes)
        self.revision = 'b'*40
        state = json.loads(self.state.read_text())
        state['new_revision'] = self.revision
        self.state.write_text(json.dumps(state))
        self.env.update(APPROVED_COMPOSE_FILE=str(self.approved_compose),
                        APPROVED_RUNTIME_SHA256=hashlib.sha256(self.runtime_bytes).hexdigest(),
                        DEPLOY_REVISION=self.revision)
        return locks

    def prepare_protected_main(self):
        locks = self.prepare_image_only()
        self.env.update(APPROVED_PROTECTED_MAIN='1',APPROVED_PENDING_MIGRATIONS='1')
        self.prior_compose = self.approved_compose.read_bytes()
        self.approved_compose.write_bytes(b'name: candidate-fixture\nservices: {}\n')
        self.pending_settings = b'PAYPAL_PAYMENT_MODE=live\nPRIVATE_FIXTURE=unloaded\n'
        (self.repo/'.env.production').write_bytes(self.pending_settings)
        return locks

    def test_protected_main_runs_pending_checks_and_keeps_active_paypal_settings(self):
        locks = self.prepare_protected_main()
        result = self.run_release('success','--approved-image-only',native=True,inherit_locks=locks)
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)
        self.assertEqual([call['args'][-1] for call in self.calls if 'run' in call['args'] or 'up' in call['args']],
                         ['release-settings-check','datastore-migrate','datastore-check','app'])
        self.assertEqual((self.repo/'.env.production').read_bytes(),self.pending_settings)
        self.assertEqual((self.repo/'.deploy/current-runtime.env').read_bytes(),self.runtime_bytes)
        self.assertEqual((self.repo/'.deploy/current-compose.yml').read_bytes(),self.approved_compose.read_bytes())
        self.assertEqual(self.native_readiness(self.revision),set(PUBLIC_HOSTS))

    def test_protected_main_migration_failure_leaves_the_current_app_and_records(self):
        locks = self.prepare_protected_main()
        result = self.run_release('migration_failure','--approved-image-only',native=True,inherit_locks=locks)
        self.assertNotEqual(result.returncode,0)
        self.assertIn('current frontend was left running',result.stderr)
        self.assertEqual([call['args'][-1] for call in self.calls if 'run' in call['args']],
                         ['release-settings-check','datastore-migrate'])
        self.assertFalse(any('up' in call['args'] for call in self.calls))
        self.assertEqual(json.loads(self.state.read_text())['current'],OLD)
        self.assertEqual((self.repo/'.deploy/current-compose.yml').read_bytes(),self.prior_compose)
        self.assertEqual((self.repo/'.deploy/current-runtime.env').read_bytes(),self.runtime_bytes)

    def test_protected_main_app_failure_restores_prior_compose_and_runtime(self):
        locks = self.prepare_protected_main()
        result = self.run_release('app_failure','--approved-image-only',native=True,inherit_locks=locks)
        self.assertNotEqual(result.returncode,0)
        self.assertIn('Previous frontend release recovered',result.stderr)
        self.assertEqual(json.loads(self.state.read_text())['current'],OLD)
        self.assertEqual((self.repo/'.deploy/current-compose.yml').read_bytes(),self.prior_compose)
        self.assertEqual((self.repo/'.deploy/current-runtime.env').read_bytes(),self.runtime_bytes)
        self.assertEqual((self.repo/'.env.production').read_bytes(),self.pending_settings)
        self.assertEqual(self.native_readiness(OLD_REV),set(PUBLIC_HOSTS))

    def old_record_symlinks(self):
        target = self.root/'unrelated-file'
        target.write_text('Existing content.\n')
        links = [self.repo/'.deploy'/name for name in
                 ('current.env.tmp', 'current-compose.yml.tmp', 'current-runtime.env.tmp')]
        for link in links:
            link.symlink_to(target)
        return links, target

    def assert_old_record_symlinks_preserved(self, links, target):
        self.assertEqual(target.read_text(), 'Existing content.\n')
        for link in links:
            self.assertEqual(link.readlink(), target)
        self.assertEqual(list((self.repo/'.deploy').glob('.release-record-*')), [])

    def test_image_only_uses_approved_inputs_and_existing_release_checks(self):
        locks = self.prepare_image_only()
        links, target = self.old_record_symlinks()
        untracked = self.repo/'unrelated-feature.ts'
        untracked.write_text('export const pending = true;\n')
        real_head = self.git('rev-parse', 'HEAD').stdout
        result = self.run_release('success', '--approved-image-only', native=True, inherit_locks=locks)
        self.assertEqual(result.returncode, 0, result.stdout+result.stderr)
        self.assertIn(f'Release {self.revision} is healthy.', result.stdout)
        self.assertEqual(self.git('rev-parse', 'HEAD').stdout, real_head)
        self.assertTrue(untracked.is_file())
        self.assertEqual((self.repo/'.env.production').read_bytes(), self.runtime_bytes)
        self.assertEqual((self.repo/'.deploy/current-runtime.env').read_bytes(), self.runtime_bytes)
        self.assertEqual((self.repo/'.deploy/current-compose.yml').read_bytes(), self.approved_compose.read_bytes())
        self.assert_old_record_symlinks_preserved(links, target)
        self.assertEqual(self.native_readiness(self.revision), set(PUBLIC_HOSTS))
        relevant = [call for call in self.calls if 'run' in call['args'] or 'up' in call['args']]
        self.assertEqual([call['args'][-1] for call in relevant],
                         ['release-settings-check', 'datastore-check', 'app'])
        for call in relevant:
            compose = Path(call['args'][call['args'].index('-f')+1])
            self.assertEqual(compose.name, 'candidate-compose.yml')
            self.assertEqual(compose.read_bytes(), self.approved_compose.read_bytes())

    def test_image_only_refuses_missing_or_mismatched_inherited_locks(self):
        project, deployment = self.prepare_image_only()
        foreign = self.root/'other.lock'
        foreign.touch(mode=0o600)
        for inherited in ((), (foreign, deployment), (project, foreign)):
            with self.subTest(inherited=inherited):
                result = self.run_release('success', '--approved-image-only',
                                          native=True, inherit_locks=inherited)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('requires both verified inherited release locks', result.stderr)
                self.assertEqual(self.calls, [])

    def test_image_only_refuses_group_writable_deploy_or_checkpoint_directory(self):
        locks = self.prepare_image_only()
        for name in ('.deploy', '.deploy/checkpoints'):
            with self.subTest(directory=name):
                folder = self.repo/name
                prior_mode = folder.stat().st_mode & 0o777
                folder.chmod(0o770)
                try:
                    result = self.run_release('success', '--approved-image-only',
                                              native=True, inherit_locks=locks)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('requires protected deployment and checkpoint directories', result.stderr)
                    self.assertEqual(self.calls, [])
                    self.assertEqual(list((self.repo/'.deploy/checkpoints').iterdir()), [])
                    self.assertEqual(folder.stat().st_mode & 0o777, 0o770)
                finally:
                    folder.chmod(prior_mode)

    def test_image_only_refuses_runtime_drift_even_when_both_files_agree(self):
        locks = self.prepare_image_only()
        for name in ('.env.production', '.deploy/current-runtime.env'):
            (self.repo/name).write_text('PAYPAL_PAYMENT_MODE=live\n')
        result = self.run_release('success', '--approved-image-only', native=True, inherit_locks=locks)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('approved Compose or runtime settings differ', result.stderr)
        self.assertEqual(self.calls, [])

    def test_image_only_stops_for_schema_failure_or_runtime_drift_before_replacement(self):
        locks = self.prepare_image_only()
        for mode in ('database_failure', 'runtime_changed_during_preflight'):
            with self.subTest(mode=mode):
                result = self.run_release(mode, '--approved-image-only', native=True, inherit_locks=locks)
                self.assertNotEqual(result.returncode, 0)
                if mode == 'runtime_changed_during_preflight':
                    self.assertIn('approved Compose or runtime settings changed before replacement', result.stderr)
                self.assertEqual(json.loads(self.state.read_text())['current'], OLD)
                self.assertFalse(any('up' in call['args'] for call in self.calls))
                self.assertEqual((self.repo/'.deploy/current.env').read_text(), self.old_manifest)
                self.state.with_suffix('.calls').unlink()

    def test_image_only_recovers_prior_image_after_public_health_failure(self):
        locks = self.prepare_image_only()
        links, target = self.old_record_symlinks()
        result = self.run_release('candidate_wrong_revision', '--approved-image-only',
                                  native=True, inherit_locks=locks)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Previous frontend release recovered.', result.stderr)
        self.assertEqual([call['image'] for call in self.calls if 'up' in call['args']], [NEW, OLD])
        self.assertEqual((self.repo/'.deploy/current.env').read_text(), self.old_manifest)
        self.assertEqual((self.repo/'.deploy/current-runtime.env').read_bytes(), self.runtime_bytes)
        self.assert_old_record_symlinks_preserved(links, target)

    def test_image_only_reports_failed_rollback_distinctly(self):
        locks = self.prepare_image_only()
        result = self.run_release('recovery_failure', '--approved-image-only',
                                  native=True, inherit_locks=locks)
        self.assertEqual(result.returncode, 70, result.stdout+result.stderr)
        self.assertIn('Automatic frontend recovery did not pass', result.stderr)
        self.assertNotIn('is healthy.', result.stdout)
        self.assertEqual([call['image'] for call in self.calls if 'up' in call['args']], [NEW, OLD])

    def test_success_records_exact_release_and_config(self):
        result=self.run_release()
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)
        self.assertIn(f'Release {self.revision} is healthy.',result.stdout)
        self.assertIn(f'DEPLOY_IMAGE={NEW}',(self.repo/'.deploy/current.env').read_text())
        self.assertEqual((self.repo/'.deploy/current-runtime.env').read_text(),'PRIVATE_FIXTURE=unused\n')
        self.assertEqual(json.loads(self.state.read_text())['current'],NEW)
        checks=[c for c in self.calls if 'run' in c['args']]
        ups=[c for c in self.calls if 'up' in c['args']]
        self.assertEqual([call['args'][-1] for call in checks],['release-settings-check','datastore-check'])
        self.assertEqual(len(ups),1)
        self.assertLess(self.calls.index(checks[0]),self.calls.index(ups[0]))

    def test_settings_mismatch_stops_before_datastore_or_app_replacement(self):
        result=self.run_release('settings_failure')
        self.assertNotEqual(result.returncode,0)
        self.assertEqual([call['args'][-1] for call in self.calls if 'run' in call['args']],['release-settings-check'])
        self.assertFalse(any('up' in call['args'] for call in self.calls))
        self.assertEqual(json.loads(self.state.read_text())['current'],OLD)
        self.assertEqual((self.repo/'.deploy/current.env').read_text(),self.old_manifest)

    def test_failed_oneoff_cleanup_removes_only_the_matching_owned_settings_container(self):
        for mode in ('settings_failure_retained','settings_foreign_retained'):
            with self.subTest(mode=mode):
                result=self.run_release(mode)
                self.assertNotEqual(result.returncode,0)
                removals=[call for call in self.calls if call['args'][:2]==['container','rm']]
                self.assertEqual(len(removals),1 if mode=='settings_failure_retained' else 0)
                self.assertFalse(any('up' in call['args'] or call['args'][-1:] == ['datastore-check'] for call in self.calls))
                self.assertEqual(json.loads(self.state.read_text())['current'],OLD)
                # Each subcase needs a fresh call log and retained-container state.
                self.state.with_suffix('.calls').unlink()
                state=json.loads(self.state.read_text()); state['checks']={}; self.state.write_text(json.dumps(state))

    def test_preexisting_oneoff_name_is_preserved_without_start_or_cleanup(self):
        result=self.run_release('settings_collision')
        self.assertNotEqual(result.returncode,0)
        self.assertFalse(any('run' in call['args'] or call['args'][:2]==['container','rm'] for call in self.calls))

    def test_ordinary_release_cannot_skip_settings_by_omitting_the_image_feature_label(self):
        for mode in ('missing_settings_label', 'compiled_settings_label'):
            with self.subTest(mode=mode):
                result=self.run_release(mode)
                self.assertNotEqual(result.returncode,0)
                self.assertFalse(any('run' in call['args'] or 'up' in call['args'] for call in self.calls))

    def test_neon_failure_keeps_current_service(self):
        result=self.run_release('database_failure')
        self.assertNotEqual(result.returncode,0)
        self.assertFalse(any('up' in c['args'] for c in self.calls))
        self.assertEqual(json.loads(self.state.read_text())['current'],OLD)
        self.assertEqual((self.repo/'.deploy/current.env').read_text(),self.old_manifest)

    def test_app_failure_recovers_prior_image_and_runtime_env(self):
        result=self.run_release('app_failure')
        self.assertNotEqual(result.returncode,0)
        ups=[c for c in self.calls if 'up' in c['args']]
        self.assertEqual([c['image'] for c in ups],[NEW,OLD])
        self.assertTrue(ups[-1]['runtime_env'].endswith('/previous-runtime.env'))
        self.assertEqual(json.loads(self.state.read_text())['current'],OLD)
        self.assertEqual((self.repo/'.deploy/current.env').read_text(),self.old_manifest)

    def test_proxy_failure_recovers_prior_image(self):
        result=self.run_release('proxy_failure')
        self.assertNotEqual(result.returncode,0)
        self.assertEqual(json.loads(self.state.read_text())['current'],OLD)
        self.assertIn('Previous frontend release recovered.',result.stderr)

    def test_native_release_checks_both_revisions_on_all_public_hosts(self):
        result = self.run_release(native=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.native_readiness(OLD_REV), set(PUBLIC_HOSTS))
        self.assertEqual(self.native_readiness(self.revision), set(PUBLIC_HOSTS))
        live = [row for row in self.public_requests() if row['revision'] == self.revision]
        self.assertTrue(any(row['host'] == 'codexchristi.org' and row['path'] == '/shop' for row in live))
        self.assertTrue(any(row['path'].startswith('/api/v1/product/all-products') for row in live))
        self.assertTrue(any(row['path'].startswith('/_next/static/') for row in live))
        self.assertFalse(self.state.with_suffix('.proxy').exists())
        self.assertTrue(any(call['args'] == ['logs', '--since', '2m', '--tail', '1024', HOST_NGINX_ID]
                            for call in self.calls))

    def test_native_preflight_rejects_wrong_revision_before_replacement(self):
        result = self.run_release('wrong_revision', native=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any('up' in call['args'] for call in self.calls))
        self.assertEqual(json.loads(self.state.read_text())['current'], OLD)
        self.assertEqual((self.repo / '.deploy/current.env').read_text(), self.old_manifest)

    def test_native_preflight_rejects_nginx_record_for_another_path(self):
        result = self.run_release('wrong_proxy_path', native=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any('up' in call['args'] for call in self.calls))
        self.assertTrue(any(call['args'][0] == 'logs' for call in self.calls))
        self.assertEqual((self.repo / '.deploy/current.env').read_text(), self.old_manifest)

    def test_native_post_deploy_failure_restores_and_verifies_previous_release(self):
        result = self.run_release('candidate_wrong_revision', native=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Previous frontend release recovered.', result.stderr)
        self.assertNotIn('is healthy.', result.stdout)
        ups = [call for call in self.calls if 'up' in call['args']]
        self.assertEqual([call['image'] for call in ups], [NEW, OLD])
        state = json.loads(self.state.read_text())
        self.assertEqual(state['current'], OLD)
        self.assertEqual((self.repo / '.deploy/current.env').read_text(), self.old_manifest)
        requests = self.public_requests()
        last_candidate = max(index for index, row in enumerate(requests) if row['revision'] == self.revision)
        restored_hosts = {row['host'] for row in requests[last_candidate + 1:]
                          if row['revision'] == OLD_REV and row['path'].startswith('/next-api/health/ready?')}
        self.assertEqual(restored_hosts, set(PUBLIC_HOSTS))

    def test_foreign_container_never_replaced(self):
        result=self.run_release('foreign')
        self.assertNotEqual(result.returncode,0)
        self.assertFalse(any('up' in c['args'] for c in self.calls))

    def test_mismatched_image_never_replaced(self):
        result=self.run_release('wrong_image_label')
        self.assertNotEqual(result.returncode,0)
        self.assertFalse(any('up' in c['args'] for c in self.calls))

    def test_wrong_platform_never_replaced(self):
        result=self.run_release('wrong_platform')
        self.assertNotEqual(result.returncode,0)
        self.assertFalse(any('up' in c['args'] for c in self.calls))

    def test_manifest_mismatch_stops_before_datastore_or_replacement(self):
        path=self.repo/'.deploy/current.env'
        path.write_text(path.read_text().replace(OLD,NEW))
        result=self.run_release()
        self.assertNotEqual(result.returncode,0)
        self.assertFalse(any('up' in c['args'] or 'run' in c['args'] for c in self.calls))

    def test_failed_recovery_does_not_report_success(self):
        result=self.run_release('recovery_failure')
        self.assertNotEqual(result.returncode,0)
        self.assertNotIn('is healthy.',result.stdout)
        self.assertIn('Automatic frontend recovery did not pass',result.stderr)
        self.assertEqual(len([c for c in self.calls if 'up' in c['args']]),2)

    def test_failed_state_update_triggers_recovery_without_success_claim(self):
        (self.repo/'.deploy/current.env.tmp').mkdir()
        result=self.run_release()
        self.assertNotEqual(result.returncode,0)
        self.assertEqual(json.loads(self.state.read_text())['current'],OLD)
        self.assertNotIn('is healthy.',result.stdout)
        self.assertIn('Automatic frontend recovery did not pass',result.stderr)

    def test_shared_project_lock_blocks_release_before_any_docker_command(self):
        with (self.root/'project-release.lock').open('a+') as lock:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            result=self.run_release()
        self.assertNotEqual(result.returncode,0)
        self.assertIn('shared project lock',result.stderr)
        self.assertEqual(self.calls,[])
        self.assertEqual(json.loads(self.state.read_text())['current'],OLD)

    def test_dirty_repository_stops_before_docker(self):
        (self.repo/'unexpected-feature.ts').write_text('export const pending = true;\n')
        result=self.run_release()
        self.assertNotEqual(result.returncode,0)
        self.assertIn('uncommitted',result.stderr)
        self.assertEqual(self.calls,[])

    def test_manual_rollback_uses_prior_checkpoint(self):
        result=self.run_release(native=True)
        self.assertEqual(result.returncode,0,result.stderr)
        checkpoint=next((self.repo/'.deploy/checkpoints').iterdir())
        earlier = len(self.public_requests())
        result=self.run_release('success','--rollback',str(checkpoint),native=True)
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)
        self.assertEqual(json.loads(self.state.read_text())['current'],OLD)
        self.assertEqual((self.repo/'.deploy/current.env').read_text(),self.old_manifest)
        self.assertEqual((self.repo/'.deploy/current-runtime.env').read_text(),'PRIVATE_FIXTURE=previous\n')
        restored = {row['host'] for row in self.public_requests()[earlier:]
                    if row['revision'] == OLD_REV and row['path'].startswith('/next-api/health/ready?')}
        self.assertEqual(restored, set(PUBLIC_HOSTS))

    def test_modern_manual_rollback_checks_settings_and_stops_on_mismatch(self):
        result=self.run_release()
        self.assertEqual(result.returncode,0,result.stderr)
        checkpoint=next((self.repo/'.deploy/checkpoints').iterdir())
        state=json.loads(self.state.read_text()); state['modern_old']=True; self.state.write_text(json.dumps(state))
        self.state.with_suffix('.calls').unlink()
        result=self.run_release('settings_failure','--rollback',str(checkpoint))
        self.assertNotEqual(result.returncode,0)
        self.assertEqual([call['args'][-1] for call in self.calls if 'run' in call['args']],['release-settings-check'])
        self.assertFalse(any('up' in call['args'] for call in self.calls))
        self.assertEqual(json.loads(self.state.read_text())['current'],NEW)


class ApprovedFrontendReleaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = SOURCE.parents[1] / 'scripts/deployment/approved_frontend_release.py'
        cls.release = runpy.run_path(str(path))

    def setUp(self):
        self.revision = 'c' * 40
        self.run_id = 6401
        self.artifact_id = 6402
        self.receipt = {
            'role': 'frontend', 'revision': self.revision, 'bytes': 1460, 'sha256': 'd' * 64,
        }
        self.policy = self.release['source_policy']({
            'repository_id': 90, 'environment_id': 91, 'owner_id': 92,
            'approved_after': 1760000000, 'runtime_sha256': 'e' * 64,
            'runner_sha256': 'f' * 64, 'compose_sha256': 'a' * 64,
            'source': dict.fromkeys(self.release['SOURCE_PATHS'], 'b' * 40),
        })
        self.run = {
            'id': self.run_id, 'run_attempt': 1, 'path': self.release['WORKFLOW'],
            'workflow_id': self.release['WORKFLOW_ID'], 'status': 'in_progress',
            'conclusion': None, 'event': 'push', 'head_branch': 'main',
            'head_sha': self.revision, 'repository': {'id': self.policy['repository_id']},
            'head_repository': {'id': self.policy['repository_id']},
            'created_at': '2026-12-05T14:00:00Z',
        }
        self.proof = {
            **self.receipt, 'repository': self.release['REPOSITORY'], 'run_id': str(self.run_id),
            'run_attempt': '1', 'stage_step_outcome': 'success', 'staged': True,
            'images_verified': True, 'deployment_verified': False,
            'runtime_image': NEW, 'checker_image': CHECK,
        }
        self.run_path = f'/actions/runs/{self.run_id}'
        self.artifacts_path = self.run_path + f'/artifacts?name=frontend-staging-proof-{self.run_id}-1&per_page=20'
        self.jobs_path = self.run_path + '/attempts/1/jobs?per_page=30'
        self.jobs = [
            self.job('verify', 'completed', 'success'),
            self.job('container-build', 'completed', 'success'),
            self.job('deploy', 'in_progress'),
        ]
        self.commit_path = f'/git/commits/{self.revision}'
        self.tree_sha = '7' * 40
        self.tree_path = f'/git/trees/{self.tree_sha}?recursive=1'
        self.tree = {
            'truncated': False,
            'tree': [{'path': name, 'mode': '040000' if name == 'prisma' else '100644', 'sha': digest}
                     for name, digest in self.policy['source'].items()],
        }
        self.responses = {
            '/branches/main': {'protected': True, 'commit': {'sha': self.revision}},
            self.run_path: self.run,
            self.jobs_path: {'total_count': len(self.jobs), 'jobs': self.jobs},
            self.commit_path: {'sha': self.revision, 'tree': {'sha': self.tree_sha}},
            self.tree_path: self.tree,
        }
        self.calls = []
        self.install_proof(self.proof)

    def job(self, name, status, conclusion=None):
        return {'name': name, 'run_id': self.run_id, 'run_attempt': 1, 'head_sha': self.revision,
                'status': status, 'conclusion': conclusion}

    def get(self, path):
        self.calls.append(path)
        return self.responses[path]

    def archive(self, artifact_id):
        self.calls.append(('archive', artifact_id))
        self.assertEqual(artifact_id, self.artifact_id)
        return self.zip_bytes

    def install_proof(self, proof, *, filename='proof.json', extra_file=False):
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, 'w', compression=zipfile.ZIP_DEFLATED) as zipped:
            zipped.writestr(filename, self.release['json_bytes'](proof))
            if extra_file:
                zipped.writestr('additional.json', b'{}')
        self.zip_bytes = archive.getvalue()
        self.artifact = {
            'name': f'frontend-staging-proof-{self.run_id}-1', 'id': self.artifact_id,
            'expired': False, 'digest': 'sha256:' + self.release['sha256'](self.zip_bytes),
            'size_in_bytes': len(self.zip_bytes),
            'workflow_run': {
                'id': self.run_id, 'head_sha': self.revision, 'head_branch': 'main',
                'repository_id': self.policy['repository_id'], 'head_repository_id': self.policy['repository_id'],
            },
        }
        self.responses[self.artifacts_path] = {'artifacts': [self.artifact]}

    def authorize(self, *, stage=False):
        return self.release['authorize_run'](self, self.run_id, self.revision, self.policy, stage=stage)

    def load(self):
        return self.release['load_proof'](self, self.authorize(), self.receipt)

    def recheck(self, digest):
        self.release['recheck_release'](self, self.run_id, self.revision, digest, self.policy)

    def test_exact_running_deploy_uses_successful_verify_and_build_jobs_and_image_proof(self):
        self.assertEqual(self.load(), (self.proof, self.artifact['digest']))
        self.assertEqual(self.calls, [self.run_path, self.jobs_path, self.artifacts_path,
                                     ('archive', self.artifact_id)])
        self.calls.clear()
        self.recheck(self.artifact['digest'])
        self.assertEqual(self.calls, ['/branches/main', self.run_path, self.jobs_path, self.artifacts_path])

    def test_release_recheck_requires_the_exact_protected_main_head(self):
        for branch in ({'protected': True, 'commit': {'sha': OLD_REV}},
                       {'protected': False, 'commit': {'sha': self.revision}}):
            with self.subTest(branch=branch):
                self.responses['/branches/main'] = branch
                self.calls.clear()
                with self.assertRaisesRegex(self.release['Refused'], 'staged-revision-is-not-protected-main'):
                    self.recheck(self.artifact['digest'])
                self.assertEqual(self.calls, ['/branches/main'])

    def test_run_from_another_sha_workflow_repository_or_rerun_is_refused(self):
        for change in ({'id': 19}, {'head_sha': OLD_REV}, {'workflow_id': 19}, {'path': 'other.yml'},
                       {'head_repository': {'id': 19}}, {'repository': {'id': 19}},
                       {'event': 'pull_request'}, {'event': 'workflow_dispatch'}, {'head_branch': 'review'},
                       {'run_attempt': 2}, {'created_at': '2024-01-01T00:00:00Z'},
                       {'status': 'completed', 'conclusion': 'success'}, {'status': 'queued'},
                       {'conclusion': 'cancelled'}):
            with self.subTest(change=change):
                self.responses[self.run_path] = {**self.run, **change}
                self.calls.clear()
                with self.assertRaisesRegex(self.release['Refused'], 'github-release-run-is-not-active'):
                    self.load()
                self.assertEqual(self.calls, [self.run_path])

    def test_wrong_missing_duplicate_or_inactive_release_job_is_refused_before_proof(self):
        verify, build, deploy = self.jobs
        for rows, count in (([verify, build], 2),
                            ([verify, build, deploy, {**deploy}], 4),
                            ([verify, build, deploy], 4),
                            ([{**verify, 'conclusion': 'failure'}, build, deploy], 3),
                            ([verify, {**build, 'status': 'in_progress', 'conclusion': None}, deploy], 3),
                            ([verify, build, {**deploy, 'head_sha': OLD_REV}], 3),
                            ([verify, build, {**deploy, 'run_id': 19}], 3),
                            ([verify, build, {**deploy, 'run_attempt': 2}], 3),
                            ([verify, build, {**deploy, 'status': 'queued'}], 3),
                            ([verify, build, {**deploy, 'status': 'completed', 'conclusion': 'success'}], 3)):
            with self.subTest(rows=rows, count=count):
                self.responses[self.jobs_path] = {'total_count': count, 'jobs': rows}
                self.calls.clear()
                with self.assertRaisesRegex(self.release['Refused'], 'github-release-jobs-differ'):
                    self.load()
                self.assertEqual(self.calls, [self.run_path, self.jobs_path])

    def test_prepare_requires_the_active_container_build_and_successful_verification(self):
        verify = self.jobs[0]
        active_build = self.job('container-build', 'in_progress')
        queued_deploy = self.job('deploy', 'queued')
        self.responses[self.jobs_path] = {'total_count': 3, 'jobs': [verify, active_build, queued_deploy]}
        self.assertEqual(self.authorize(stage=True), self.run)
        with self.assertRaisesRegex(self.release['Refused'], 'github-release-jobs-differ'):
            self.authorize()
        self.responses[self.jobs_path] = {'total_count': 3, 'jobs': self.jobs}
        with self.assertRaisesRegex(self.release['Refused'], 'github-release-jobs-differ'):
            self.authorize(stage=True)

    def test_artifact_metadata_must_match_the_staging_run(self):
        for change in ({'expired': True}, {'digest': 'bad-digest'}, {'size_in_bytes': 8193},
                       {'workflow_run': {**self.artifact['workflow_run'], 'head_sha': OLD_REV}},
                       {'workflow_run': {**self.artifact['workflow_run'], 'id': 19}}):
            with self.subTest(change=change):
                self.responses[self.artifacts_path]['artifacts'] = [{**self.artifact, **change}]
                self.calls.clear()
                with self.assertRaisesRegex(self.release['Refused'], 'github-staging-proof-metadata'):
                    self.load()
                self.assertNotIn(('archive', self.artifact_id), self.calls)
        self.responses[self.artifacts_path]['artifacts'] = [self.artifact, self.artifact]
        with self.assertRaisesRegex(self.release['Refused'], 'github-staging-proof-count'):
            self.load()

    def test_archive_requires_exact_digest_size_and_proof_zip(self):
        self.artifact['digest'] = 'sha256:' + '1' * 64
        with self.assertRaisesRegex(self.release['Refused'], 'github-staging-proof-digest'):
            self.load()
        self.install_proof(self.proof)
        self.artifact['size_in_bytes'] -= 1
        with self.assertRaisesRegex(self.release['Refused'], 'github-staging-proof-digest'):
            self.load()
        for options in ({'filename': '../proof.json'}, {'extra_file': True}):
            with self.subTest(options=options):
                self.install_proof(self.proof, **options)
                with self.assertRaisesRegex(self.release['Refused'], 'github-staging-proof-zip'):
                    self.load()

    def test_proof_must_match_the_receipt_and_exact_image_pair(self):
        for change in ({'revision': OLD_REV}, {'bytes': 19}, {'sha256': '1' * 64},
                       {'role': 'nginx'}, {'run_id': '19'}, {'run_attempt': '2'},
                       {'runtime_image': CHECK}, {'checker_image': 'checker:mutable-tag'},
                       {'images_verified': False}, {'deployment_verified': True}):
            with self.subTest(change=change):
                self.install_proof({**self.proof, **change})
                with self.assertRaisesRegex(self.release['Refused'], 'github-staging-proof-receipt-or-pair'):
                    self.load()

    def test_release_recheck_refuses_a_restarted_run_or_replaced_proof(self):
        digest = self.artifact['digest']
        self.recheck(digest)
        self.responses[self.run_path] = {**self.run, 'run_attempt': 2}
        with self.assertRaisesRegex(self.release['Refused'], 'github-release-run-is-not-active'):
            self.recheck(digest)
        self.responses[self.run_path] = self.run
        self.install_proof({**self.proof, 'runtime_image': OLD})
        with self.assertRaisesRegex(self.release['Refused'], 'staged-proof-changed-under-lock'):
            self.recheck(digest)

    def test_command_accepts_only_the_fixed_request_and_receipt(self):
        read = self.release['read_request']
        prepare = f'prepare {self.run_id} {self.revision}'
        deploy = f"deploy {self.run_id} {self.revision} {self.receipt['bytes']} {self.receipt['sha256']}"
        self.assertEqual(read(io.BytesIO(f'{prepare}\n'.encode())),
                         ('prepare', self.run_id, self.revision, None))
        self.assertEqual(read(io.BytesIO(f'{deploy}\n'.encode())),
                         ('deploy', self.run_id, self.revision, self.receipt))
        for raw in (b'', b'\xff', prepare.encode(), f'{prepare} \n'.encode(),
                    f'{prepare} 1460 {"d" * 64}\n'.encode(), f'{prepare}; id\n'.encode(),
                    f'deploy {self.run_id} {self.revision}\n'.encode(),
                    f'{deploy}\nprepare 1 {"a" * 40}\n'.encode(), f'{deploy}\n'.encode() + b'x' * 512,
                    f'deploy 0 {self.revision} 1 {"a" * 64}\n'.encode(),
                    f'deploy {self.run_id} {self.revision.upper()} 1 {"a" * 64}\n'.encode()):
            with self.subTest(raw=raw[:100]):
                with self.assertRaisesRegex(self.release['Refused'], 'release-request-shape'):
                    read(io.BytesIO(raw))
        with self.assertRaisesRegex(self.release['Refused'], 'staging-receipt-invalid'):
            read(io.BytesIO(f'deploy {self.run_id} {self.revision} 4294967297 {"a" * 64}\n'.encode()))

    def test_prepare_reclaims_only_a_different_unretained_candidate_for_current_main(self):
        from contextlib import nullcontext

        prepare = self.release['prepare']
        stale = {**self.receipt, 'revision': OLD_REV}
        staged = lambda receipt: (None, None, None, receipt)
        verify, build = self.jobs[:2]
        active_build = {**build, 'status': 'in_progress', 'conclusion': None}
        self.responses[self.jobs_path] = {'total_count': 2, 'jobs': [verify, active_build]}
        expected = {'status': 'prepared', 'revision': self.revision}
        with tempfile.TemporaryDirectory(prefix='codex-release-prepare-') as folder:
            record = Path(folder) / 'previous-receipt'
            archive = mock.Mock()
            recover = mock.Mock()
            slot = mock.Mock(side_effect=[nullcontext(staged(stale)), nullcontext(None)])
            overrides = {'leaseweb_candidate': slot, 'release_record': lambda _: record,
                         'retain_without_activation': archive, 'resume_archival': recover}
            with mock.patch.dict(prepare.__globals__, overrides):
                self.assertEqual(prepare(self, self.policy, self.run_id, self.revision), expected)
                archive.assert_called_once_with(stale, record, 'superseded')
                recover.assert_not_called()
                self.assertEqual(slot.call_args_list, [mock.call(exclusive=False), mock.call(exclusive=False)])
                archive.reset_mock()
                record.mkdir()
                slot.side_effect = [nullcontext(staged(stale)), nullcontext(None)]
                self.assertEqual(prepare(self, self.policy, self.run_id, self.revision), expected)
                recover.assert_called_once_with(stale, record, self.policy)
                archive.assert_not_called()
                for receipt, policy in ((self.receipt, self.policy), (stale, {**self.policy, 'held_receipt': stale})):
                    with self.subTest(receipt=receipt):
                        slot.side_effect = [nullcontext(staged(receipt))]
                        with self.assertRaisesRegex(self.release['Refused'], 'staging-slot-holds-current-or-retained-release'):
                            prepare(self, policy, self.run_id, self.revision)
                self.responses['/branches/main']['commit']['sha'] = OLD_REV
                slot.reset_mock()
                with self.assertRaisesRegex(self.release['Refused'], 'staged-revision-is-not-protected-main'):
                    prepare(self, self.policy, self.run_id, self.revision)
                slot.assert_not_called()
                archive.assert_not_called()
                self.assertEqual(recover.call_count, 1)

    def test_source_contract_refuses_prisma_or_checker_drift(self):
        verify = self.release['verify_source']
        verify(self, self.revision, self.policy)
        for path, reason in (('prisma', 'prisma-schema-or-migration-drift'),
                             ('scripts/check-production-datastores.mjs', 'release-build-or-checker-source-drift')):
            with self.subTest(path=path):
                changed = [dict(entry, sha='1' * 40) if entry['path'] == path else entry for entry in self.tree['tree']]
                self.responses[self.tree_path] = {'truncated': False, 'tree': changed}
                with self.assertRaisesRegex(self.release['Refused'], reason):
                    verify(self, self.revision, self.policy)
        self.responses[self.tree_path] = {**self.tree, 'truncated': True}
        with self.assertRaisesRegex(self.release['Refused'], 'candidate-source-tree-incomplete'):
            verify(self, self.revision, self.policy)
        self.responses[self.commit_path] = {'sha': OLD_REV, 'tree': {'sha': self.tree_sha}}
        with self.assertRaisesRegex(self.release['Refused'], 'candidate-source-identity'):
            verify(self, self.revision, self.policy)

    def test_protected_main_admits_prisma_changes_and_retains_the_release_tool_pins(self):
        self.policy['protected_main'] = True
        for path in self.release['SOURCE_PATHS']-self.release['AUTOMATIC_SOURCE_PATHS']:
            self.policy['source'].pop(path)
        for path in self.release['AUTOMATIC_SOURCE_PATHS']-self.release['SOURCE_PATHS']:
            self.policy['source'][path] = 'b'*40
            self.tree['tree'].append({'path':path,'mode':'100644','sha':'b'*40})
        verify = self.release['verify_source']
        prisma = next(entry for entry in self.tree['tree'] if entry['path'] == 'prisma')
        prisma['sha'] = 'c'*40
        verify(self,self.revision,self.policy)
        prisma['mode'] = '100644'
        with self.assertRaisesRegex(self.release['Refused'],'candidate-prisma-tree-invalid'):
            verify(self,self.revision,self.policy)
        prisma['mode'] = '040000'
        checker = next(entry for entry in self.tree['tree']
                       if entry['path'] == 'scripts/check-production-datastores.mjs')
        checker['sha'] = 'c'*40
        with self.assertRaisesRegex(self.release['Refused'],'release-build-or-checker-source-drift'):
            verify(self,self.revision,self.policy)

    def test_archive_redirect_drops_the_github_credential(self):
        from urllib.error import HTTPError
        from unittest import mock

        github = self.release['GitHub']('github_pat_'+'a'*28)
        for destination,allowed in (
                ('https://productionresultssa1.blob.core.windows.net/archive?sig=fixture',True),
                ('https://actions.githubusercontent.com.evil.example/archive',False)):
            with self.subTest(destination=destination):
                refused = HTTPError('https://api.github.com/artifact',302,'Found',
                                    {'Location':destination},io.BytesIO())
                github.opener = mock.Mock()
                github.opener.open.side_effect = [refused,io.BytesIO(b'proof-archive')]
                if allowed:
                    self.assertEqual(github.archive(1),b'proof-archive')
                    request = github.opener.open.call_args.args[0]
                    self.assertIsNone(request.get_header('Authorization'))
                    self.assertEqual(request.full_url,destination)
                else:
                    with self.assertRaisesRegex(self.release['Refused'],'github-artifact-host'):
                        github.archive(1)
                    github.opener.open.assert_called_once()


class ApprovedActivationTransactionTests(unittest.TestCase):
    def test_bash_logs_leave_standard_output_for_the_exact_ssh_receipt(self):
        from types import SimpleNamespace

        worker = runpy.run_path(str(SOURCE.parents[1]/'scripts/deployment/approved_frontend_release.py'))
        launch = mock.Mock(return_value=SimpleNamespace(returncode=0))
        with (tempfile.TemporaryFile() as project, tempfile.TemporaryFile() as deployment,
              mock.patch.object(worker['subprocess'],'run',launch)):
            result = worker['run_release'](
                (project.fileno(),deployment.fileno()),{'runner':'/installed/production.sh','compose':'/installed/compose.yml'},
                {'protected_main':True,'pending_migrations':False,'runtime_sha256':'d'*64},
                {'revision':'a'*40},{'runtime':NEW,'checker':CHECK},
            )
        self.assertEqual(result,0)
        self.assertIs(launch.call_args.kwargs['stdout'],sys.stderr)
        self.assertEqual(launch.call_args.args[0][-2:],['/installed/production.sh','--approved-image-only'])

    def test_ssh_dispatch_only_passes_frontend_requests_to_the_fixed_command(self):
        from types import SimpleNamespace

        dispatcher = runpy.run_path(str(SOURCE.parents[1]/'scripts/deployment/restricted_release_dispatcher.py'))
        execute = dispatcher['main']
        revision = 'b'*40
        deploy = f'deploy 173 {revision} 128 {"d"*64}'
        prepare = f'prepare 173 {revision}'
        for account,command,accepted in (
            ('frontend',prepare,True), ('frontend',deploy,True), ('nginx',deploy,False),
            ('frontend',deploy+' /usr/bin/bash',False), ('frontend',deploy+'\n',False),
        ):
            with self.subTest(account=account,command=command):
                user = SimpleNamespace(pw_name=f'codex-christi-{account}-deploy',pw_gid=501)
                launch = mock.Mock(return_value=SimpleNamespace(returncode=0))
                with (mock.patch.dict(os.environ,{'SSH_ORIGINAL_COMMAND':command}),
                      mock.patch.dict(execute.__globals__,{'subprocess':SimpleNamespace(run=launch),
                                                           'pwd':SimpleNamespace(getpwuid=lambda _:user)}),
                      mock.patch.object(os,'getuid',return_value=1234),
                      mock.patch.object(os,'geteuid',return_value=1234),
                      mock.patch.object(os,'getgid',return_value=501),
                      mock.patch.object(os,'getegid',return_value=501),
                      mock.patch.object(os,'umask'), mock.patch('builtins.print')):
                    self.assertEqual(execute(),0 if accepted else 126)
                if accepted:
                    launch.assert_called_once_with(
                        ('/usr/bin/sudo','-n','-u','root','--','/usr/bin/python3','-I','-B',dispatcher['FRONTEND_VERIFIER']),
                        input=(command+'\n').encode('ascii'),
                        env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LC_ALL':'C'},check=False,
                    )
                else:
                    launch.assert_not_called()

    def test_interrupted_protected_release_finishes_archiving_without_redeploying(self):
        from contextlib import nullcontext
        from types import SimpleNamespace

        worker = runpy.run_path(str(SOURCE.parents[1]/'scripts/deployment/approved_frontend_release.py'))
        resume = worker['resume_archival']
        revision = 'b'*40
        receipt = {'role':'frontend','revision':revision,'sha256':'c'*64,'bytes':73}
        owner = SimpleNamespace(pw_uid=501,pw_gid=20)
        previous = (OLD_REV,OLD,OLD_CHECK)
        for state in ('result-written','interrupted','unrecognized-live'):
            with self.subTest(state=state), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                result_path = root/'result.json'
                intent_path = root/'intent.json'
                result = {'status':'previous-image-running','revision':revision,'receipt':receipt}
                if state == 'result-written':
                    result_path.write_bytes(worker['json_bytes'](result))
                else:
                    intent_path.write_bytes(worker['json_bytes']({
                        'receipt':receipt,'authorization':'protected-main','previous':previous,
                        'candidate':(revision,NEW,CHECK),
                    }))
                archive = mock.Mock()
                snapshot = mock.Mock(return_value=previous if state != 'unrecognized-live' else ('d'*40,OLD,OLD_CHECK))
                replacements = {'root_directory':mock.Mock(),'release_locks':lambda _:nullcontext(),
                                'leaseweb_candidate':lambda **_:nullcontext((8,9,(501,20),receipt)),
                                'read_bytes':lambda path,**_:path.read_bytes() if path.parent == root else b'runtime',
                                'runtime_identity':snapshot,'installed_paths':lambda _: {},
                                'archive_staged':archive}
                with (mock.patch.dict(resume.__globals__,replacements),
                      mock.patch.object(worker['pwd'],'getpwnam',return_value=owner)):
                    observed = resume(receipt,root,{'protected_main':True})
                if state == 'unrecognized-live':
                    self.assertEqual(observed['status'],'owner-recovery-required')
                    archive.assert_not_called()
                    self.assertFalse(result_path.exists())
                else:
                    self.assertEqual(observed['status'],result['status'] if state == 'result-written' else 'release-interrupted')
                    archive.assert_called_once()
                    self.assertEqual(json.loads(result_path.read_bytes()),observed)

    def test_runtime_identity_rejects_effective_mode_drift_and_missing_rollback_image(self):
        from types import SimpleNamespace
        from unittest import mock

        worker = runpy.run_path(str(SOURCE.parents[1]/'scripts/deployment/approved_frontend_release.py'))
        check = worker['runtime_identity']
        controls = {'APP_REVISION':OLD_REV,'PAYPAL_PAYMENT_MODE':'sandbox',
                    'NEXT_PUBLIC_PAYPAL_PAYMENT_MODE':'sandbox','SHOP_OPS_DATA_TARGET':'prod'}
        runtime = b'PAYPAL_PAYMENT_MODE=sandbox\nNEXT_PUBLIC_PAYPAL_PAYMENT_MODE=sandbox\n'
        current = f'DEPLOY_REVISION={OLD_REV}\nDEPLOY_IMAGE={OLD}\nDATASTORE_CHECK_IMAGE={OLD_CHECK}\n'.encode()

        for drift, message in (('',None),('running mode','active-paypal-or-runtime-settings-drift'),
                               ('private file','approved-runtime-settings-drift'),
                               ('rollback checker','rollback-checker-image-unavailable')):
            with self.subTest(drift=drift):
                active = {**controls}
                if drift == 'running mode':
                    active['PAYPAL_PAYMENT_MODE'] = 'live'
                container = {'Name':'/codex-christi-next','Image':OLD,
                             'State':{'Running':True,'Health':{'Status':'healthy'}},
                             'Config':{'Env':[key+'='+value for key,value in active.items()],
                                       'Labels':{'com.docker.compose.project':'codex-christi-frontend',
                                                 'com.docker.compose.service':'app'}}}
                docker = [json.dumps([container]).encode(),
                          json.dumps({'services':{'app':{'environment':controls}}}).encode(),
                          b'[{"Config":{"Env":[]}}]',
                          (OLD_CHECK+' linux/amd64').encode() if drift != 'rollback checker' else b'']
                files = [runtime,runtime if drift != 'private file' else runtime.replace(b'sandbox',b'live'),current]
                with mock.patch.dict(check.__globals__,{
                        'read_bytes':mock.Mock(side_effect=files),'read_command':mock.Mock(side_effect=docker)}):
                    args = ({'runtime_sha256':hashlib.sha256(runtime).hexdigest()},
                            {'compose':Path('/fixture/compose.yml')},SimpleNamespace(pw_uid=501,pw_gid=20))
                    if message:
                        with self.assertRaisesRegex(worker['Refused'],message):
                            check(*args)
                    else:
                        self.assertEqual(check(*args),(OLD_REV,OLD,OLD_CHECK))

    def test_protected_main_uses_verified_active_settings_and_ignores_unloaded_edits(self):
        from types import SimpleNamespace

        worker = runpy.run_path(str(SOURCE.parents[1]/'scripts/deployment/approved_frontend_release.py'))
        check = worker['runtime_identity']
        runtime = b'PAYPAL_PAYMENT_MODE=sandbox\nNEXT_PUBLIC_PAYPAL_PAYMENT_MODE=sandbox\n'
        current = f'DEPLOY_REVISION={OLD_REV}\nDEPLOY_IMAGE={OLD}\nDATASTORE_CHECK_IMAGE={OLD_CHECK}\n'.encode()
        controls = {'APP_REVISION':OLD_REV,'PAYPAL_PAYMENT_MODE':'sandbox',
                    'NEXT_PUBLIC_PAYPAL_PAYMENT_MODE':'sandbox'}
        container = {'Name':'/codex-christi-next','Image':OLD,'State':{'Running':True,'Health':{'Status':'healthy'}},
                     'Config':{'Env':[key+'='+value for key,value in controls.items()],
                               'Labels':{'com.docker.compose.project':'codex-christi-frontend',
                                         'com.docker.compose.service':'app'}}}
        commands = [json.dumps([container]).encode(),
                    json.dumps({'services':{'app':{'environment':controls}}}).encode(),
                    b'[{"Config":{"Env":[]}}]',(OLD_CHECK+' linux/amd64').encode()]
        files = mock.Mock(side_effect=[runtime,current])
        docker = mock.Mock(side_effect=commands)
        paths = {'compose':Path('/fixture/candidate-compose.yml'),'active_compose':Path('/fixture/current-compose.yml')}
        with mock.patch.dict(check.__globals__,{'read_bytes':files,'read_command':docker}):
            result = check({'runtime_sha256':hashlib.sha256(runtime).hexdigest(),'protected_main':True},
                           paths,SimpleNamespace(pw_uid=501,pw_gid=20))
        self.assertEqual(result,(OLD_REV,OLD,OLD_CHECK))
        self.assertEqual([call.args[0].name for call in files.call_args_list],['current-runtime.env','current.env'])
        self.assertIn(str(paths['active_compose']),docker.call_args_list[1].args[0])

    def test_transaction_holds_both_locks_and_consumes_only_a_verified_success(self):
        from contextlib import contextmanager
        from types import SimpleNamespace
        from unittest import mock

        worker = runpy.run_path(str(SOURCE.parents[1]/'scripts/deployment/approved_frontend_release.py'))
        activate = worker['activate']
        revision = 'b'*40
        archive = b'fixture-runtime-and-checker'
        receipt = {'role':'frontend','revision':revision,'bytes':len(archive),
                   'sha256':hashlib.sha256(archive).hexdigest()}
        proof = {**receipt,'runtime_image':NEW,'checker_image':CHECK}
        previous, replacement = (OLD_REV,OLD,OLD_CHECK),(revision,NEW,CHECK)
        api = SimpleNamespace(get=lambda _:{'status':'ahead','merge_base_commit':{'sha':OLD_REV}})

        for scenario in ('live','locked','receipt-changed','runtime-drift','authorization-revoked',
                         'health-rollback','unhealthy-recovery','pending-migration-failure',
                         'unchanged-prisma','superseded'):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as temp:
                policy = {'protected_main':True}
                root = Path(temp)
                spool, state = root/'spool',root/'state'
                spool.mkdir()
                state.mkdir()

                def stage():
                    candidate = spool/'candidate'
                    candidate.mkdir(mode=0o700)
                    artifact = candidate/'artifact'
                    artifact.write_bytes(archive)
                    artifact.chmod(0o600)
                    return candidate

                candidate = stage()
                lock_state = {'release':False,'stage':False}
                events = []

                @contextmanager
                def inbox(*, exclusive):
                    self.assertEqual(lock_state['release'],exclusive)
                    lock_state['stage'] = exclusive
                    parent = os.open(spool,os.O_RDONLY|os.O_DIRECTORY)
                    fd = os.open(candidate,os.O_RDONLY|os.O_DIRECTORY)
                    observed = {**receipt,'revision':'c'*40} if exclusive and scenario == 'receipt-changed' else receipt
                    try:
                        yield parent,fd,(os.getuid(),os.getgid()),observed
                    finally:
                        lock_state['stage'] = False
                        os.close(fd)
                        os.close(parent)

                @contextmanager
                def locks(_):
                    if scenario == 'locked':
                        raise BlockingIOError('fixture release already holds the locks')
                    lock_state['release'] = True
                    try:
                        yield (12,13)
                    finally:
                        lock_state['release'] = False

                def current(*_):
                    self.assertTrue(all(lock_state.values()))
                    if scenario == 'runtime-drift':
                        raise worker['Refused']('active-paypal-or-runtime-settings-drift')
                    if scenario == 'unhealthy-recovery' and 'replace' in events:
                        raise worker['Refused']('active-frontend-is-not-the-verified-checkpoint')
                    return replacement if 'replace' in events and scenario in ('live','unchanged-prisma') else previous

                def inspect(staged, candidate_proof):
                    self.assertEqual(staged.read(),archive)
                    self.assertEqual(candidate_proof,proof)
                    return {'runtime':{'index_digest':NEW},'checker':{'index_digest':CHECK}}

                def load(*_):
                    self.assertTrue(all(lock_state.values()))
                    self.assertTrue((state/(revision+'-'+receipt['sha256'])/'intent.json').is_file())
                    events.append('load')
                    return {'runtime':NEW,'checker':CHECK}

                def guarded_release(*_):
                    self.assertTrue(all(lock_state.values()))
                    if scenario == 'authorization-revoked' and 'load' in events:
                        raise worker['Refused']('github-release-jobs-differ')

                def run(fds,_paths,attempt,*_):
                    self.assertTrue(all(lock_state.values()))
                    self.assertEqual(fds,(12,13))
                    events.append('replace')
                    self.assertEqual(attempt['pending_migrations'],scenario != 'unchanged-prisma')
                    return int(scenario in ('health-rollback','pending-migration-failure'))

                overrides = {
                    'STATE':state,'leaseweb_candidate':inbox,'release_locks':locks,
                    'protected_head':lambda _: OLD_REV if scenario == 'superseded' else revision,
                    'authorize_run':lambda *_:{'id':4},'load_proof':lambda *_:(proof,'digest'),
                    'verify_source':lambda *_:'b'*40,
                    'source_tree':lambda *_:[{'path':'prisma','mode':'040000',
                                               'sha':'b'*40 if scenario == 'unchanged-prisma' else 'c'*40}],
                    'installed_paths':lambda *_:{},
                    'runtime_identity':current,'recheck_release':guarded_release,'require_free_space':lambda *_:None,
                    'load_image_pair':load,'run_release':run,'read_bytes':lambda *_,**__:b'verified-active-settings',
                }
                with mock.patch.dict(activate.__globals__,overrides), \
                        mock.patch.object(worker['pwd'],'getpwnam',return_value=SimpleNamespace(pw_uid=501,pw_gid=20)):
                    inputs = (api,policy,{'inspect_archive':inspect},4,receipt)
                    if scenario == 'locked':
                        with self.assertRaises(BlockingIOError):
                            activate(*inputs)
                    elif scenario in ('receipt-changed','runtime-drift'):
                        with self.assertRaises(worker['Refused']):
                            activate(*inputs)
                    else:
                        result = activate(*inputs)
                        expected = {'live':'live','authorization-revoked':'release-preflight-refused',
                                    'health-rollback':'previous-image-running',
                                    'unhealthy-recovery':'owner-recovery-required','superseded':'superseded',
                                    'pending-migration-failure':'previous-image-running',
                                    'unchanged-prisma':'live'}[scenario]
                        self.assertEqual(result['status'],expected)
                        if scenario == 'unhealthy-recovery':
                            saved = state/(revision+'-'+receipt['sha256'])/'result.json'
                            self.assertEqual(json.loads(saved.read_bytes()),result)
                        if scenario not in ('unhealthy-recovery',):
                            self.assertFalse(candidate.exists())
                            self.assertTrue((state/(revision+'-'+receipt['sha256'])/'staged/artifact').is_file())
                        if scenario == 'live':
                            stage()
                            with mock.patch.dict(activate.__globals__,{'root_directory':mock.Mock()}):
                                repeated = activate(*inputs)
                            self.assertEqual(repeated['status'],'already-attempted')
                self.assertEqual(events,(['load','replace'] if scenario in ('live','health-rollback','unhealthy-recovery',
                                                                           'pending-migration-failure','unchanged-prisma')
                                         else ['load'] if scenario == 'authorization-revoked' else []))
                self.assertEqual(candidate.exists(),scenario in ('live','locked','receipt-changed','runtime-drift',
                                                                 'unhealthy-recovery'))


class ApprovedFrontendSetupTokenTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.setup = runpy.run_path(str(SOURCE.parents[1]/'scripts/deployment/setup-approved-frontend.py'))

    def test_sender_uses_same_non_pty_master_and_passes_token_only_on_stdin(self):
        from types import SimpleNamespace
        from unittest import mock
        import shlex

        token, nonce = 'fixture_test_token_'+'x'*30,'b'*32
        transport = SimpleNamespace(
            ssh=['/usr/bin/ssh','-tt','-S','/tmp/fixture-master','-o','ProxyCommand=/usr/bin/false'],
            environment={'PATH':'/usr/bin'},stage=SimpleNamespace(NEW_HOST='leaseweb.test'),
        )
        with mock.patch.object(subprocess,'run',return_value=SimpleNamespace(returncode=0,stdout=b'OK\n')) as run:
            self.setup['send_read_token'](transport,nonce,token)
        (command,), options = run.call_args
        self.assertNotIn('-tt',command)
        self.assertEqual(command[command.index('-S')+1],'/tmp/fixture-master')
        self.assertEqual(command[-3:-1],['-T','leaseadmin@leaseweb.test'])
        self.assertEqual(options['input'],token.encode())
        self.assertEqual(options['env'],transport.environment)
        self.assertNotIn(token,' '.join(command))
        remote = shlex.split(command[-1])
        self.assertEqual(remote[:4],['/usr/bin/python3','-I','-B','-c'])
        self.assertEqual(remote[-1],nonce)
        compile(remote[4],'<credential-client-fixture>','exec')
        with mock.patch.object(subprocess,'run',return_value=SimpleNamespace(returncode=0,stdout=b'inexact\n')):
            with self.assertRaisesRegex(self.setup['Refused'],'did not acknowledge'):
                self.setup['send_read_token'](transport,nonce,token)

    def test_receiver_certifies_peer_and_removes_socket_before_return(self):
        from contextlib import ExitStack, redirect_stdout
        from types import SimpleNamespace
        from unittest import mock
        import pwd
        import socket
        import stat
        import struct

        nonce, ready_nonce, owner = '1'*32,'2'*32,1001
        token = b'fixture_test_credential_' + b'x'*28
        path = '/run/codex-frontend-credential-'+nonce
        for caller, stream in ((owner,[token[:13],token[13:],b'']),(owner,[b'x'*513]),(1234,[])):
            with self.subTest(caller=caller,invalid=stream == [b'x'*513]), ExitStack() as test:
                peer, listener = mock.MagicMock(),mock.MagicMock()
                peer.__enter__.return_value = peer
                listener.__enter__.return_value = listener
                peer.getsockopt.return_value = struct.pack('iII',100,caller,1000)
                peer.recv.side_effect = stream
                listener.accept.return_value = (peer,'')
                test.enter_context(mock.patch.object(sys,'platform','linux'))
                test.enter_context(mock.patch.object(os,'geteuid',return_value=0))
                test.enter_context(mock.patch.object(os,'getegid',return_value=0))
                test.enter_context(mock.patch.object(pwd,'getpwnam',return_value=SimpleNamespace(pw_uid=owner)))
                test.enter_context(mock.patch.object(socket,'SO_PEERCRED',17,create=True))
                test.enter_context(mock.patch.object(socket,'socket',return_value=listener))
                test.enter_context(mock.patch.object(os,'stat',return_value=SimpleNamespace(
                    st_mode=stat.S_IFDIR|0o755,st_uid=0,st_gid=0)))
                changes = {name:test.enter_context(mock.patch.object(os,name))
                           for name in ('mkdir','chown','chmod','unlink','rmdir')}
                output = test.enter_context(redirect_stdout(io.StringIO()))
                valid = caller == owner and len(stream) == 3
                if valid:
                    self.assertEqual(self.setup['receive_read_token'](nonce,ready_nonce),token.decode())
                    peer.sendall.assert_called_once_with(b'OK\n')
                else:
                    with self.assertRaisesRegex(RuntimeError,'could not receive'):
                        self.setup['receive_read_token'](nonce,ready_nonce)
                    peer.sendall.assert_not_called()
                self.assertEqual(json.loads(output.getvalue().partition(':')[2]),
                                 {'status':'ready-for-read-only-token','nonce':ready_nonce})
                self.assertNotIn(token.decode(),output.getvalue())
                changes['mkdir'].assert_called_once_with(path,0o700)
                changes['chown'].assert_called_once_with(path+'/socket',owner,0,follow_symlinks=False)
                changes['unlink'].assert_called_once_with(path+'/socket')
                changes['rmdir'].assert_called_once_with(path)


class ApprovedFrontendHostSetupTests(unittest.TestCase):
    def setUp(self):
        from contextlib import contextmanager
        from types import SimpleNamespace
        from unittest import mock

        base = SOURCE.parents[1]/'scripts/deployment'
        self.setup = runpy.run_path(str(base/'approved_frontend_setup_host.py'))
        self.install = self.setup['install']
        self.worker = SimpleNamespace(**runpy.run_path(str(base/'approved_frontend_release.py')))
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        worker = self.worker
        worker.INSTALL = self.root/'install'
        worker.STATE = self.root/'state'
        worker.APP = self.root/'app'
        self.units = self.root/'units'
        self.units.mkdir()
        state = worker.APP/'.deploy'
        state.mkdir(parents=True)
        self.compose = b'fixture-compose\n'
        self.runtime = b'fixture-private-runtime\n'
        self.saved_compose = state/'current-compose.yml'
        self.saved_runtime = state/'current-runtime.env'
        for path, data in ((self.saved_compose,self.compose),(self.saved_runtime,self.runtime)):
            path.write_bytes(data)
            path.chmod(0o600)

        stage = self.root/'stage'
        stage.mkdir()
        staged = stage/'candidate'
        staged.mkdir()
        self.archive = staged/'artifact'
        self.original_archive = b'fixture-approved-archive'
        self.archive.write_bytes(self.original_archive)
        self.archive.chmod(0o600)
        self.receipt = {'role':'frontend','revision':'81aa3120d88e5971ae6456e7237a8260433213dc',
                        'bytes':len(self.original_archive),'sha256':hashlib.sha256(self.original_archive).hexdigest()}
        (staged/'receipt.json').write_bytes(worker.json_bytes(self.receipt))
        self.live = (OLD_REV,OLD,OLD_CHECK)
        self.owner = SimpleNamespace(pw_uid=os.getuid(),pw_gid=os.getgid())
        fixture_owner = (self.owner.pw_uid,self.owner.pw_gid)
        self.locks = False
        self.held = False

        @contextmanager
        def locks(_):
            self.locks = True
            try:
                yield (8,9)
            finally:
                self.locks = False

        @contextmanager
        def inbox(*, exclusive):
            self.assertTrue(exclusive and self.locks)
            self.held = True
            stage_fd = os.open(stage,os.O_RDONLY|os.O_DIRECTORY)
            fd = os.open(staged,os.O_RDONLY|os.O_DIRECTORY)
            try:
                yield stage_fd,fd,fixture_owner,self.receipt
            finally:
                os.close(fd)
                os.close(stage_fd)
                self.held = False

        def read_as_fixture_user(path, **kwargs):
            return trusted_read(path,owners=(fixture_owner,),**kwargs)

        def github_get(path):
            self.assertEqual(path,f'/actions/runs/{self.setup["HELD_RUN"]}')
            return {'id':self.setup['HELD_RUN'],'head_sha':self.receipt['revision'],'repository':{'id':10}}

        def runtime_identity(policy, paths, _owner):
            self.assertTrue(self.held and self.locks)
            self.assertEqual(policy['runtime_sha256'],hashlib.sha256(self.runtime).hexdigest())
            self.assertEqual(paths['compose'],self.saved_compose)
            return self.live

        def prisma_tree(_github, revision, _worker):
            self.assertTrue(self.held and self.locks)
            return {'b'*40:'d'*40,OLD_REV:'e'*40}[revision]

        def unit_control(_worker, *args):
            self.assertTrue(self.held and self.locks)
            self.unit_events.append(args)
            if args[0] == 'enable' and self.enable_fails:
                raise worker.Refused('fixture-timer-start-failed')
            return 'ok'

        def verify_public(revision, _worker):
            self.assertTrue(self.held and self.locks)
            self.public_checks.append(revision)

        worker.release_locks = locks
        worker.leaseweb_candidate = inbox
        trusted_read = worker.read_bytes
        worker.read_bytes = read_as_fixture_user
        worker.root_directory = mock.Mock()
        worker.GitHub = mock.Mock(return_value=SimpleNamespace(get=github_get))
        worker.main_matches = mock.Mock()
        worker.load_proof = mock.Mock()
        worker.runtime_identity = mock.Mock(side_effect=runtime_identity)
        worker.verify_source = mock.Mock()
        worker.source_policy = mock.Mock(side_effect=lambda data:data)
        worker.read_command = mock.Mock(return_value=b'')
        inspector = b'fixture-archive-inspector'
        worker.INSPECTOR_HASH = worker.sha256(inspector)
        self.payload = {'repository_id':10,'environment_id':20,'owner_id':30,'main_revision':'b'*40,
                        'source':{name:'c'*40 for name in worker.SOURCE_PATHS-{'prisma'}},
                        'files':{'approved_frontend_release.py':b'fixture-worker',
                                 'production.sh':b'fixture-runner','inspect_staged_frontend_archive.py':inspector,
                                 'docker-compose.yml':self.compose},
                        'read_token':'github_pat_'+'fixturecontext'*3,'held_receipt':self.receipt}
        self.enable_fails = False
        self.unit_events = []
        self.public_checks = []
        self.install_calls = {
            'UNIT_DIR':self.units, 'protected_paths':mock.Mock(), 'absent_unit':mock.Mock(),
            'prisma_tree':prisma_tree, 'systemctl':unit_control, 'verify_units':mock.Mock(),
            'running_instance':mock.Mock(return_value='fixture-running-container'),
            'verify_public':verify_public,
            'sys':SimpleNamespace(platform='linux'),
            'pwd':SimpleNamespace(getpwnam=lambda _:self.owner),
        }
        global_patch = mock.patch.dict(self.install.__globals__,self.install_calls)
        global_patch.start()
        self.addCleanup(global_patch.stop)
        for getter in ('geteuid','getegid'):
            privilege = mock.patch.object(os,getter,return_value=0)
            privilege.start()
            self.addCleanup(privilege.stop)

    def test_setup_preserves_live_schema_and_exact_staged_archive(self):
        result = self.install(self.payload,self.worker)
        self.assertEqual(result,{'status':'installed','live_revision':OLD_REV,
                                 'staged_revision':self.receipt['revision'],'staged_receipt':self.receipt,
                                 'timer_active':True,'public_hosts_verified':4,'schema_hold':True})
        policy = json.loads((self.worker.STATE/'policy.json').read_bytes())
        self.assertEqual(policy['held_receipt'],self.receipt)
        self.assertEqual(policy['source']['prisma'],'e'*40)
        verified_main = self.worker.verify_source.call_args.args
        self.assertEqual(verified_main[2]['source']['prisma'],'d'*40)
        self.assertEqual(self.archive.read_bytes(),self.original_archive)
        self.assertEqual(self.saved_runtime.read_bytes(),self.runtime)
        self.assertEqual((self.worker.STATE/'github-token').stat().st_mode & 0o777,0o600)
        self.assertNotIn(self.payload['read_token'],repr(result))
        self.assertEqual(self.public_checks,[OLD_REV,OLD_REV])
        self.assertEqual(self.unit_events,[('daemon-reload',),('enable','--now',self.setup['TIMER'])])

        before = (self.worker.STATE/'policy.json').read_bytes()
        repeated = self.install(self.payload,self.worker)
        self.assertEqual(repeated['status'],'already-installed')
        self.assertEqual((self.worker.STATE/'policy.json').read_bytes(),before)
        self.assertEqual(self.unit_events,[('daemon-reload',),('enable','--now',self.setup['TIMER'])])

    def test_setup_refuses_altered_staged_archive_before_install(self):
        self.archive.write_bytes(b'x'*len(self.original_archive))
        with self.assertRaisesRegex(self.worker.Refused,'staged-archive-differs'):
            self.install(self.payload,self.worker)
        self.assertFalse(self.worker.INSTALL.exists())
        self.assertFalse(self.worker.STATE.exists())
        self.assertFalse(self.unit_events)

    def test_setup_refuses_runtime_compose_drift_before_install(self):
        self.saved_compose.write_bytes(b'other-compose\n')
        with self.assertRaisesRegex(self.worker.Refused,'current-compose-differs'):
            self.install(self.payload,self.worker)
        self.assertFalse(self.worker.INSTALL.exists())
        self.assertFalse(self.unit_events)
        self.assertEqual(self.archive.read_bytes(),self.original_archive)

    def test_timer_failure_cleans_only_new_host_files(self):
        self.enable_fails = True
        unrelated = self.units/'unrelated.timer'
        unrelated.write_bytes(b'existing')
        with self.assertRaisesRegex(self.worker.Refused,'fixture-timer-start-failed'):
            self.install(self.payload,self.worker)
        timer = self.setup['TIMER']
        self.assertEqual(self.unit_events,[('daemon-reload',),('enable','--now',timer),
                                          ('disable','--now',timer),('daemon-reload',)])
        self.assertEqual(list(self.units.iterdir()),[unrelated])
        self.assertFalse(self.worker.INSTALL.exists())
        self.assertFalse(self.worker.STATE.exists())
        self.assertEqual(self.archive.read_bytes(),self.original_archive)
        self.assertEqual(self.saved_runtime.read_bytes(),self.runtime)

    def test_setup_refuses_to_replace_partial_existing_state(self):
        self.worker.STATE.mkdir()
        prior_policy = self.worker.STATE/'policy.json'
        prior_policy.write_bytes(b'previous installation')
        with self.assertRaisesRegex(self.worker.Refused,'partial-existing-installation'):
            self.install(self.payload,self.worker)
        self.assertEqual(prior_policy.read_bytes(),b'previous installation')
        self.assertFalse(self.worker.INSTALL.exists())
        self.assertFalse(self.unit_events)

    def test_direct_upgrade_retires_polling_and_restores_prior_installation_on_failure(self):
        from types import SimpleNamespace

        worker = self.worker
        paths = self.setup['UPGRADE_FILES']

        def blob(raw):
            return hashlib.sha1(b'blob '+str(len(raw)).encode()+b'\0'+raw,usedforsecurity=False).hexdigest()

        for name, path in paths.items():
            if path in self.payload['source']:
                self.payload['source'][path] = blob(self.payload['files'][name])
        self.install(self.payload,worker)
        self.unit_events.clear()
        self.public_checks.clear()
        upgrade = self.setup['upgrade']
        revision, base = 'b'*40, self.setup['UPGRADE_BASE']
        policy = worker.STATE/'policy.json'
        dispatcher = self.root/'codex-christi-deploy'
        dispatcher.write_bytes(b'#!/usr/bin/python3 -I\n# prior dispatcher\n')
        dispatcher.chmod(0o755)
        sudoers = self.root/'codex-christi-frontend-release'
        destinations = {name:worker.INSTALL/name for name in paths}
        destinations['restricted_release_dispatcher.py'] = dispatcher
        previous = {path:path.read_bytes() for path in destinations.values()}
        previous[policy] = policy.read_bytes()
        units = tuple(self.units/self.setup[key] for key in ('SERVICE','TIMER'))
        previous.update({path:path.read_bytes() for path in units})
        candidate = {name:f'# upgrade fixture {name}\n'.encode() for name in paths}
        old_pins = json.loads(previous[policy])['source']
        new_pins = dict.fromkeys(worker.AUTOMATIC_SOURCE_PATHS,'f'*40)

        def tree(sha, pins, files):
            ids = dict(pins)
            for name, path in paths.items():
                ids[path] = blob(files[name])
            entries = [{'path':path,'sha':identity,'mode':'100644','type':'blob'} for path,identity in ids.items()]
            return {'sha':sha,'tree':entries,'truncated':False}

        old_tree, new_tree = 'd'*40, 'e'*40
        lookup = {
            '':{'id':self.payload['repository_id']},
            f'/compare/{base}...{revision}':{'status':'ahead','merge_base_commit':{'sha':base}},
            f'/git/commits/{base}':{'sha':base,'tree':{'sha':old_tree}},
            f'/git/commits/{revision}':{'sha':revision,'tree':{'sha':new_tree}},
            f'/git/trees/{old_tree}?recursive=1':tree(old_tree,old_pins,{name:previous[path] for name,path in destinations.items()}),
            f'/git/trees/{new_tree}?recursive=1':tree(new_tree,new_pins,candidate),
        }
        worker.GitHub.return_value = SimpleNamespace(get=lookup.__getitem__)
        enabled = True
        fail = True

        def unit_control(_, *args):
            nonlocal enabled
            self.assertTrue(self.held and self.locks)
            if args[0] == 'show':
                if args[-1] == self.setup['SERVICE']:
                    return 'inactive'
                return {('--property=UnitFileState',True):'enabled',('--property=UnitFileState',False):'disabled',
                        ('--property=ActiveState',True):'active',('--property=ActiveState',False):'inactive'}[args[1],enabled]
            self.unit_events.append(args)
            if args[0] in ('enable','disable'):
                enabled = args[0] == 'enable'

        def public_check(revision, _):
            self.assertTrue(self.held and self.locks)
            self.public_checks.append(revision)
            if fail and len(self.public_checks) == 2:
                raise worker.Refused('fixture-upgrade-public-failed')

        mocks = {'systemctl':unit_control,'verify_public':public_check,'DISPATCHER':dispatcher,'SUDOERS':sudoers,
                 'verify_sudoers':mock.Mock()}
        with mock.patch.dict(upgrade.__globals__,mocks):
            payload = {'main_revision':revision,'files':candidate}
            with self.assertRaisesRegex(worker.Refused,'fixture-upgrade-public-failed'):
                upgrade(payload,worker)
            self.assertTrue(enabled)
            self.assertEqual({path:path.read_bytes() for path in previous},previous)
            self.assertFalse(sudoers.exists())
            fail = False
            self.assertEqual(upgrade(payload,worker),{'status':'upgraded','live_revision':OLD_REV,
                                                    'public_hosts_verified':4,'timer_removed':True})
            self.assertEqual(upgrade(payload,worker)['status'],'already-upgraded')

        self.assertFalse(enabled)
        self.assertEqual([path.exists() for path in units],[False,False])
        self.assertEqual(sudoers.read_bytes(),self.setup['SUDO_RULE'])
        self.assertEqual(sudoers.stat().st_mode & 0o777,0o440)
        self.assertTrue(any(call.args[0][:2] == ('/usr/sbin/visudo','-cf') for call in worker.read_command.call_args_list))
        self.assertTrue(json.loads(policy.read_bytes())['protected_main'])
        self.assertEqual({name:path.read_bytes() for name,path in destinations.items()},candidate)
        backup = worker.STATE/('worker-before-'+revision)
        self.assertEqual({path:(backup/path.name).read_bytes() for path in previous},previous)
        self.assertEqual((self.saved_compose.read_bytes(),self.saved_runtime.read_bytes(),self.archive.read_bytes()),
                         (self.compose,self.runtime,self.original_archive))

    def test_public_checks_refuse_a_different_revision_on_any_host(self):
        from types import SimpleNamespace
        from unittest import mock

        probe = self.setup['verify_public']
        reports = []

        def connection(hostname, *, timeout):
            headers = {'Content-Type':'application/json','Cache-Control':'no-store','CF-Cache-Status':'DYNAMIC',
                       'CF-Ray':'fixture','X-Request-Id':format(len(reports)+1,'032x')}
            revision = OLD_REV if len(reports) < 3 else self.receipt['revision']
            response = SimpleNamespace(status=200,getheader=lambda key,default=None:headers.get(key,default),
                                       read=lambda _:json.dumps({'status':'ready','revision':revision}).encode())

            def request(method, path, *, headers):
                self.assertEqual(method,'GET')
                self.assertTrue(path.startswith('/next-api/health/ready?release-check='))
                reports.append(hostname)

            return SimpleNamespace(request=request,getresponse=lambda:response,close=lambda:None)

        with mock.patch.object(self.setup['http'].client,'HTTPSConnection',side_effect=connection):
            with self.assertRaisesRegex(self.worker.Refused,'public-revision-differs'):
                probe(OLD_REV,self.worker)
        self.assertEqual(tuple(reports),self.setup['HOSTS'])


class GitHubSetupTests(unittest.TestCase):
    BASE = '1' * 40
    CANDIDATE = '2' * 40
    TREE = '3' * 40
    MERGED = '4' * 40
    BRANCH = 'codex/leaseweb-frontend-approval-222222222222'
    OWNER = 103
    ENV_ID = 104
    MERGE_ID = '61d1a388-bfe4-421c-baa0-0761091ac93a'

    def setUp(self):
        deployment = SOURCE.parents[1] / 'scripts/deployment'
        with mock.patch.object(sys, 'path', [str(deployment), *sys.path]):
            import approved_frontend_setup_github
        self.setup = approved_frontend_setup_github
        self.token = 'gho_' + 'x' * 24
        self.clock = 0
        self.stage = 'false'
        self.enabled = None
        self.org = {}
        self.branch = None
        self.merge_status = 202
        self.ci_success = True
        self.main = self.BASE
        self.main_tree = '0' * 40
        self.pull = None
        self.env = None
        self.rules = []
        self.requests = []
        self.repo_id = self.setup.REPOSITORY_ID
        self.api = self.setup.GitHubSetup(self.token, opener=self, sleep=self.tick,
                                          monotonic=lambda: self.clock)

    def edit_requests(self):
        return [entry for entry in self.requests if entry[0] != 'GET']

    def tick(self, seconds):
        self.clock += seconds

    def push(self):
        self.branch = self.CANDIDATE

    def mark_merged(self):
        self.pull.update(merged=True, state='closed', merge_commit_sha=self.MERGED)
        self.main = self.MERGED
        self.main_tree = self.TREE

    def open(self, request, timeout):
        url = urllib.parse.urlsplit(request.full_url)
        self.assertEqual((url.scheme, url.netloc), ('https', 'api.github.com'))
        self.assertEqual(request.get_header('Authorization'), 'Bearer ' + self.token)
        repo = '/repos/' + self.setup.REPOSITORY
        path = url.path.removeprefix(repo)
        method = request.get_method()
        payload = json.loads(request.data) if request.data else None
        self.requests.append((method, path, payload))
        code, data = self.respond(method, path, payload)
        if code >= 300:
            raw = io.BytesIO(json.dumps(data).encode())
            raise urllib.error.HTTPError(request.full_url, code, 'fixture', {}, raw)
        response = io.BytesIO(json.dumps(data).encode() if data is not None else b'')
        response.code = code
        return response

    def respond(self, method, path, payload):
        if path == '/user':
            return 200, {'type': 'User', 'id': self.OWNER, 'login': 'test-owner'}
        if not path:
            return 200, {'id': self.repo_id, 'full_name': self.setup.REPOSITORY, 'private': False,
                         'archived': False, 'default_branch': 'main', 'permissions': {'admin': True}}
        if path == '/branches/main':
            return 200, {'name': 'main', 'protected': True,
                         'commit': {'sha': self.main, 'commit': {'tree': {'sha': self.main_tree}}}}
        if path == '/actions/organization-variables':
            variables = [{'name': name, 'value': value} for name, value in self.org.items()]
            return 200, {'total_count': len(variables), 'variables': variables}
        if path == '/actions/variables' and method == 'GET':
            variables = [{'name': name, 'value': value}
                         for name, value in ((self.setup.STAGE, self.stage), (self.setup.APPROVAL, self.enabled))
                         if value is not None]
            return 200, {'total_count': len(variables), 'variables': variables}
        if path == '/actions/variables' and method == 'POST':
            self.assertEqual(payload, {'name': self.setup.APPROVAL, 'value': 'true'})
            self.enabled = 'true'
            return 201, None
        if path == '/actions/variables/' + self.setup.APPROVAL and method == 'PATCH':
            self.assertEqual(payload, {'name': self.setup.APPROVAL, 'value': 'true'})
            self.enabled = 'true'
            return 204, None
        if path == self.setup.ENV_PATH and method == 'PUT':
            [reviewer] = payload['reviewers']
            self.assertEqual(payload['wait_timer'], 0)
            self.env = {'id': self.ENV_ID, 'name': self.setup.ENVIRONMENT,
                        'can_admins_bypass': payload['can_admins_bypass'],
                        'deployment_branch_policy': payload['deployment_branch_policy'],
                        'protection_rules': [
                            {'type': 'branch_policy'},
                            {'type': 'required_reviewers', 'prevent_self_review': payload['prevent_self_review'],
                             'reviewers': [{'type': reviewer['type'], 'reviewer': {'id': reviewer['id']}}]},
                        ]}
            return 200, None
        if path == self.setup.ENV_PATH:
            return (200, self.env) if self.env is not None else (404, {})
        if path == self.setup.BRANCH_PATH and method == 'POST':
            self.assertEqual(payload, {'name': 'main', 'type': 'branch'})
            self.rules = [{'id': 1, **payload}]
            return 200, self.rules[0]
        if path == self.setup.BRANCH_PATH:
            return 200, {'total_count': len(self.rules), 'branch_policies': self.rules}
        if path == '/git/ref/heads/' + self.BRANCH:
            if self.branch is None:
                return 404, {}
            return 200, {'ref': 'refs/heads/' + self.BRANCH, 'object': {'sha': self.branch}}
        if path == '/git/commits/' + self.CANDIDATE:
            return 200, {'sha': self.CANDIDATE, 'tree': {'sha': self.TREE}, 'parents': [{'sha': self.BASE}]}
        if path == '/pulls' and method == 'POST':
            self.assertEqual((payload['head'], payload['base']), (self.BRANCH, 'main'))
            self.pull = {'number': 7, 'state': 'open', 'merged': False, 'mergeable_state': 'clean',
                         'head': {'ref': self.BRANCH, 'sha': self.CANDIDATE, 'repo': {'id': self.repo_id}},
                         'base': {'ref': 'main', 'sha': self.BASE, 'repo': {'id': self.repo_id}}}
            return 201, self.pull
        if path == '/pulls':
            return 200, [self.pull] if self.pull else []
        if path == '/pulls/7':
            return 200, self.pull
        if path == '/actions/workflows/push-to-main.yml/runs':
            return 200, {'workflow_runs': [{
                'workflow_id': self.setup.WORKFLOW_ID, 'path': self.setup.WORKFLOW, 'head_branch': self.BRANCH,
                'head_sha': self.CANDIDATE, 'event': 'push', 'status': 'completed',
                'conclusion': 'success' if self.ci_success else 'failure',
                'repository': {'id': self.repo_id}, 'head_repository': {'id': self.repo_id},
            }]}
        if path == '/pulls/7/merge-async':
            self.assertEqual(payload, {'sha': self.CANDIDATE, 'merge_action': 'default', 'bypass_rules': False})
            details = {
                'uuid': self.MERGE_ID, 'expected_head_sha': self.CANDIDATE,
                'merge_action': 'default',
            }
            if self.merge_status == 409:
                details['bypass_rules'] = True
            return self.merge_status, {'status': 'pending', 'details': details}
        if path == '/pulls/7/merge-async/' + self.MERGE_ID:
            self.mark_merged()
            return 200, {'status': 'merged', 'details': {'sha': self.MERGED}}
        self.fail(f'Unexpected fixture request: {method} {path}')

    def publish(self):
        with mock.patch('builtins.print'):
            return self.api.publish(self.CANDIDATE, self.TREE, self.BASE, self.BRANCH, self.push, timeout=20)

    def test_setup_uses_protected_pull_request_and_only_enables_approval(self):
        self.assertEqual(self.api.preflight(self.BASE, self.TREE), (self.OWNER, self.BASE))
        self.assertEqual(self.api.environment(self.OWNER), self.ENV_ID)
        self.assertEqual(self.publish(), self.MERGED)
        self.api.enable_approval(self.MERGED, self.ENV_ID, self.OWNER)
        edits = len(self.edit_requests())
        self.assertEqual(self.api.preflight(self.BASE, self.TREE), (self.OWNER, self.MERGED))
        self.assertEqual(self.api.environment(self.OWNER), self.ENV_ID)
        self.assertEqual(self.publish(), self.MERGED)
        self.api.enable_approval(self.MERGED, self.ENV_ID, self.OWNER)
        self.assertEqual(len(self.edit_requests()), edits)
        self.assertEqual((self.stage, self.enabled), ('false', 'true'))

    def test_inherited_stage_on_refuses_before_writing(self):
        self.stage = None
        self.org = {self.setup.STAGE: 'true'}
        with self.assertRaisesRegex(self.setup.Refused, 'effective staging variable'):
            self.api.preflight(self.BASE, self.TREE)
        self.assertEqual(self.edit_requests(), [])

    def test_existing_open_environment_and_tag_policy_are_refused(self):
        self.api.environment(self.OWNER)
        edits = self.edit_requests()
        self.env['can_admins_bypass'] = True
        with self.assertRaisesRegex(self.setup.Refused, 'differs from'):
            self.api.environment(self.OWNER)
        self.env['can_admins_bypass'] = False
        self.rules[0]['type'] = 'tag'
        with self.assertRaisesRegex(self.setup.Refused, 'only the main branch'):
            self.api.environment(self.OWNER)
        self.assertEqual(self.edit_requests(), edits)

    def test_wrong_review_head_and_conflicting_merge_are_refused(self):
        self.branch = '5' * 40
        with self.assertRaisesRegex(self.setup.Refused, 'different commit'):
            self.publish()
        self.assertEqual(self.edit_requests(), [])
        self.branch = self.CANDIDATE
        self.merge_status = 409
        with self.assertRaisesRegex(self.setup.Refused, 'no-bypass rule'):
            self.publish()
        self.assertIsNone(self.enabled)

    def test_normal_browser_merge_resumes_the_same_setup_command(self):
        self.merge_status = 404

        def browser_merge(seconds):
            self.mark_merged()
            self.tick(seconds)

        self.api._sleep = browser_merge
        self.assertEqual(self.publish(), self.MERGED)

    def test_failed_ci_never_requests_a_merge(self):
        self.ci_success = False
        with self.assertRaisesRegex(self.setup.Refused, 'Timed out'):
            self.publish()
        self.assertEqual([path for _, path, _ in self.edit_requests()], ['/pulls'])
        self.assertIsNone(self.enabled)

    def test_enable_rechecks_main_environment_and_staging(self):
        self.api.environment(self.OWNER)
        with self.assertRaisesRegex(self.setup.Refused, 'main changed'):
            self.api.enable_approval(self.MERGED, self.ENV_ID, self.OWNER)
        with self.assertRaisesRegex(self.setup.Refused, 'environment changed'):
            self.api.enable_approval(self.BASE, self.ENV_ID + 1, self.OWNER)
        self.stage = 'true'
        with self.assertRaisesRegex(self.setup.Refused, 'effective staging variable'):
            self.api.enable_approval(self.BASE, self.ENV_ID, self.OWNER)
        self.assertIsNone(self.enabled)


class ApprovedFrontendSetupCommandTests(unittest.TestCase):
    def test_setup_uses_only_the_saved_owner_cli_credential(self):
        from contextlib import redirect_stdout

        command = runpy.run_path(str(SOURCE.parents[1]/'scripts/deployment/setup-approved-frontend.py'))
        login = command['saved_github_login']
        token = 'gho_' + 'x' * 36
        success = subprocess.CompletedProcess([], 0, stdout=token+'\n', stderr='')
        absent = subprocess.CompletedProcess([], 1, stdout='', stderr='account missing')
        authorized = subprocess.CompletedProcess([], 0)
        expected = ['/opt/homebrew/bin/gh', 'auth', 'token', '--hostname', 'github.com', '--user', 'Santorz']
        environment = {'GH_TOKEN':'wrong-account', 'GITHUB_TOKEN':'wrong-account', 'GH_DEBUG':'api'}

        for responses in ([success], [absent, authorized, success], [absent, authorized, absent]):
            with self.subTest(commands=len(responses), auth_available=responses[-1] == success):
                output = io.StringIO()
                with mock.patch.dict(os.environ, environment), mock.patch(
                        'shutil.which', return_value=expected[0]), mock.patch(
                        'subprocess.run', side_effect=responses) as run, redirect_stdout(output):
                    if responses[-1] == success:
                        self.assertEqual(login(), token)
                    else:
                        with self.assertRaisesRegex(command['Refused'], 'authorized Santorz login'):
                            login()
                self.assertEqual(run.call_count, len(responses))
                for call in run.call_args_list[::2]:
                    self.assertEqual(call.args[0], expected)
                    self.assertTrue(call.kwargs['capture_output'])
                    self.assertTrue(set(environment).isdisjoint(call.kwargs['env']))
                if len(responses) == 3:
                    args = run.call_args_list[1].args[0]
                    self.assertEqual(args[:3], [expected[0], 'auth', 'login'])
                    self.assertIn('--web', args)
                    self.assertIn('--skip-ssh-key', args)
                self.assertNotIn(token, output.getvalue())

    def test_one_login_setup_does_not_arm_github_until_the_held_stage_verifies(self):
        from contextlib import contextmanager, redirect_stdout
        from types import SimpleNamespace
        from unittest import mock

        wrapper = runpy.run_path(str(SOURCE.parents[1]/'scripts/deployment/setup-approved-frontend.py'))
        command = wrapper['setup']
        reviewed = {'revision':'a'*40,'tree':'b'*40}
        merged = 'c'*40
        terminal = object()
        readonly_token = 'read-only-fixture'

        for scenario in ('installed','wrong-reviewer','proof-refusal','merge-refusal','host-refusal','changed-stage'):
            with self.subTest(scenario=scenario):
                calls = []

                @contextmanager
                def connected():
                    calls.append('ssh')
                    try:
                        yield
                    finally:
                        calls.append('close-ssh')

                github = mock.Mock()
                github.preflight.side_effect = lambda *_: (
                    calls.append('admin-verified') or (1 if scenario == 'wrong-reviewer' else wrapper['OWNER_ID'],wrapper['BASE']))
                github.environment.side_effect = lambda *_: calls.append('environment') or 7
                def publish(*args, **_):
                    calls.append('protected-merge')
                    if scenario == 'merge-refusal':
                        raise wrapper['Refused']('fixture needs an approved merge')
                    args[-1]()
                    return merged
                github.publish.side_effect = publish
                github.enable_approval.side_effect = lambda *_: calls.append('approval-enabled')

                def preflight(*_):
                    calls.append('read-token-verified')
                    if scenario == 'proof-refusal':
                        raise wrapper['Refused']('fixture proof unavailable')

                def install(_transport,_bundle,_request,_nonce,_upload,_ready,token,stream):
                    self.assertEqual(token,readonly_token)
                    self.assertIs(stream,terminal)
                    calls.append('one-sudo')
                    receipt = ({**wrapper['HELD'],'sha256':'f'*64}
                               if scenario == 'changed-stage' else wrapper['HELD'])
                    return {'status':'refused' if scenario == 'host-refusal' else 'installed',
                            'staged_receipt':receipt,'timer_active':True,'public_hosts_verified':4,
                            'live_revision':OLD_REV}

                overrides = {'readonly_preflight':preflight,
                             'push_review':lambda *_,dry_run=False:calls.append('dry-push' if dry_run else 'push-review'),
                             'owner_request':lambda *_:('package','request'),
                             'install_over_owner_login':install}
                with mock.patch.dict(command.__globals__,overrides), redirect_stdout(io.StringIO()):
                    args = (reviewed,object(),github,object(),object(),object(),
                            SimpleNamespace(connected=connected),readonly_token,terminal)
                    if scenario == 'installed':
                        self.assertEqual(command(*args,wait=60),0)
                        self.assertEqual(calls,['admin-verified','read-token-verified','dry-push','ssh','environment',
                                                'protected-merge','push-review','one-sudo','close-ssh','approval-enabled'])
                    else:
                        with self.assertRaises(wrapper['Refused']):
                            command(*args,wait=60)
                        self.assertNotIn('approval-enabled',calls)
                        if scenario in ('wrong-reviewer','proof-refusal'):
                            self.assertNotIn('ssh',calls)
                        if scenario == 'merge-refusal':
                            self.assertNotIn('one-sudo',calls)

    def test_held_stage_is_refused_before_image_loading(self):
        from contextlib import contextmanager
        from unittest import mock

        worker = runpy.run_path(str(SOURCE.parents[1]/'scripts/deployment/approved_frontend_release.py'))
        activate = worker['activate']
        receipt = {'role':'frontend','revision':'c'*40,'sha256':'b'*64,'bytes':42}

        @contextmanager
        def inbox(*,exclusive):
            self.assertFalse(exclusive)
            yield None,None,None,receipt

        with mock.patch.dict(activate.__globals__,{
                'leaseweb_candidate':inbox,'authorize_run':mock.Mock(),'verify_source':mock.Mock(),
                'load_proof':mock.Mock(return_value=({},'proof')),
                'protected_head':lambda _:receipt['revision'],
                'load_image_pair':mock.Mock(side_effect=AssertionError('not reached'))}):
            with self.assertRaisesRegex(worker['Refused'],'staged-receipt-does-not-match-run'):
                activate(object(),{'held_receipt':receipt},object(),42,receipt)


if __name__ == '__main__':
    unittest.main()
