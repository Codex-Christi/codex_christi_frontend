#!/usr/bin/python3 -I
"""Activate the exact tested frontend staged from protected GitHub main."""

from contextlib import ExitStack, contextmanager
from datetime import datetime
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import pwd
import re
import runpy
import stat
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile


REPOSITORY = 'Codex-Christi/codex_christi_frontend'
WORKFLOW = '.github/workflows/push-to-main.yml'
WORKFLOW_ID = 138773909
ENVIRONMENT = 'leaseweb-frontend'
APPROVAL_JOB = 'Approve staged Leaseweb frontend'
RELEASE_JOBS = {'verify','container-build'}
APP = Path('/home/codex-christi/codexchristi')
SPOOL = Path('/var/lib/codex-christi-release-inbox/frontend')
STATE = Path('/var/lib/codex-christi-deploy/approved-frontend')
INSTALL = Path('/usr/local/libexec/codex-christi-frontend-release')
GIB = 1024**3
INSPECTOR_HASH = 'c05a6940783dc3c02b90173bb82c9aad16d5d45889d017f71b32a50339d2c339'
REVISION = r'[0-9a-f]{40}'
DIGEST = r'[0-9a-f]{64}'
IMAGE_REFS = {'runtime': 'codex-christi-next', 'checker': 'codex-christi-datastore-check'}
SOURCE_PATHS = {
    WORKFLOW, 'docker-compose.yml', 'Dockerfile', '.dockerignore', 'package.json', 'yarn.lock',
    '.yarnrc.yml', 'docker-bake.hcl', 'prisma.config.ts', 'tsconfig.json', 'next.config.mjs',
    'prisma', 'devScripts/production.sh', 'scripts/resolve-node-image.py',
    'src/app/api/runtime-config/route.ts', 'src/app/api/health/ready/route.ts',
    'scripts/check-production-datastores.mjs', 'scripts/check-release-settings.mjs',
    'scripts/check-deployment-health.mjs', 'scripts/runtime-config.mjs', 'src/lib/prisma', 'src/lib/runtime-config',
}
AUTOMATIC_SOURCE_PATHS = (SOURCE_PATHS - {
    'package.json', 'yarn.lock', 'tsconfig.json', 'next.config.mjs', 'src/lib/prisma',
}) | {
    'scripts/prisma_production_setup.sh', 'scripts/datastore-check.package.json',
    'src/lib/prisma/postgresSslMode.ts', 'src/lib/prisma/shop/shopOpsDataTarget.ts',
}
PROCESS_ENV = {'PATH':'/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL':'C', 'HOME':'/root',
               'DOCKER_HOST':'unix:///var/run/docker.sock'}


class Refused(RuntimeError):
    """Fixed diagnostics safe for the release journal."""


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def matches(pattern, value):
    return isinstance(value,str) and re.fullmatch(pattern,value) is not None


def positive(value):
    return type(value) is int and 0 < value < 2**63


def json_bytes(value):
    return (json.dumps(value,sort_keys=True,separators=(',',':'),allow_nan=False)+'\n').encode('ascii')


def strict_json(raw):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            require(key not in result, 'duplicate-json-key')
            result[key] = value
        return result

    def invalid(_):
        raise Refused('invalid-json-value')

    return json.loads(raw,object_pairs_hook=unique,parse_constant=invalid)


def sha256(raw):
    return hashlib.sha256(raw).hexdigest()


def source_policy(policy):
    required = {'repository_id','environment_id','owner_id','approved_after',
                'runtime_sha256','runner_sha256','compose_sha256','source'}
    require(required <= set(policy) <= required | {'held_receipt','protected_main'}, 'release-policy-shape')
    required_paths = AUTOMATIC_SOURCE_PATHS if policy.get('protected_main') else SOURCE_PATHS
    require(all(positive(policy[key]) for key in ('repository_id','environment_id','owner_id','approved_after'))
            and all(matches(DIGEST,policy[key]) for key in ('runtime_sha256','runner_sha256','compose_sha256'))
            and isinstance(policy['source'],dict) and set(policy['source']) == required_paths
            and all(matches(REVISION,identity) for identity in policy['source'].values()),
            'release-policy-values')
    if 'held_receipt' in policy:
        validate_receipt(policy['held_receipt'])
    require('protected_main' not in policy or policy['protected_main'] is True, 'release-policy-authorization')
    return policy


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*_args,**_kwargs):
        return None


class GitHub:
    """Read GitHub evidence. Send the read-only credential only to api.github.com."""

    def __init__(self, token):
        require(matches(r'[A-Za-z0-9_]{20,512}',token), 'github-token-format')
        self.token = token
        self.opener = urllib.request.build_opener(NoRedirect)

    def request(self, path):
        return urllib.request.Request('https://api.github.com/repos/'+REPOSITORY+path,headers={
            'Accept':'application/vnd.github+json', 'X-GitHub-Api-Version':'2022-11-28',
            'Authorization':'Bearer '+self.token, 'User-Agent':'codex-christi-frontend-release'})

    def get(self, path, limit=4*1024**2):
        with self.opener.open(self.request(path),timeout=10) as response:
            raw = response.read(limit+1)
        require(len(raw) <= limit, 'github-response-size')
        return strict_json(raw)

    def archive(self, artifact_id):
        require(positive(artifact_id), 'github-artifact-id')
        try:
            with self.opener.open(self.request('/actions/artifacts/'+str(artifact_id)+'/zip'),timeout=10):
                raise Refused('github-artifact-redirect-required')
        except urllib.error.HTTPError as result:
            with result:
                require(result.code == 302, 'github-artifact-unavailable')
                location = result.headers.get('Location','')
        target = urllib.parse.urlsplit(location)
        host = target.hostname or ''
        require(target.scheme == 'https' and target.username is None and target.password is None
                and target.port in (None,443) and not target.fragment
                and host.endswith(('.actions.githubusercontent.com','.blob.core.windows.net','.githubusercontent.com')),
                'github-artifact-host')
        # The signed storage URL is followed without forwarding the API token.
        with self.opener.open(urllib.request.Request(location),timeout=10) as response:
            data = response.read(8193)
        require(len(data) <= 8192, 'github-artifact-size')
        return data


def git_receipt(proof):
    return {key:proof.get(key) for key in ('role','revision','bytes','sha256')}


def validate_receipt(receipt):
    require(isinstance(receipt,dict) and set(receipt) == {'role','revision','bytes','sha256'}
            and receipt['role'] == 'frontend' and matches(REVISION,receipt['revision'])
            and positive(receipt['bytes']) and receipt['bytes'] <= 4*1024**3
            and matches(DIGEST,receipt['sha256']), 'staging-receipt-invalid')
    return receipt


def protected_head(github):
    head = github.get('/branches/main')
    revision = head.get('commit',{}).get('sha')
    require(head.get('protected') is True and matches(REVISION,revision), 'staged-revision-is-not-protected-main')
    return revision


def main_matches(github, revision):
    require(protected_head(github) == revision,
            'staged-revision-is-not-protected-main')


def release_run(run, policy, revision):
    created = run.get('created_at')
    events = ('push',) if policy.get('protected_main') else ('push','workflow_dispatch')
    return (positive(run.get('id')) and run.get('run_attempt') == 1 and run.get('path') == WORKFLOW
            and run.get('workflow_id') == WORKFLOW_ID
            and run.get('event') in events and run.get('head_branch') == 'main'
            and run.get('head_sha') == revision
            and all(run.get(key,{}).get('id') == policy['repository_id'] for key in ('repository','head_repository'))
            and matches(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z',created)
            and datetime.fromisoformat(created.replace('Z','+00:00')).timestamp() >= policy['approved_after'])


def approved_run(run, policy, revision):
    return (release_run(run,policy,revision)
            and run.get('status') == 'completed' and run.get('conclusion') == 'success')


def owner_approved(github, run_id, policy):
    reviews = github.get(f'/actions/runs/{run_id}/approvals')
    require(isinstance(reviews,list), 'github-review-response')
    approvals = [review for review in reviews if any(
        item.get('id') == policy['environment_id'] and item.get('name') == ENVIRONMENT
        for item in review.get('environments',[]))]
    return (len(approvals) == 1 and approvals[0].get('state') == 'approved'
            and approvals[0].get('user',{}).get('id') == policy['owner_id'])


def proof_artifact(github, run, revision):
    run_id = run['id']
    name = f'frontend-staging-proof-{run_id}-1'
    artifacts = github.get(f'/actions/runs/{run_id}/artifacts?name={name}&per_page=20').get('artifacts',[])
    matches_name = [item for item in artifacts if item.get('name') == name]
    require(len(matches_name) == 1, 'github-staging-proof-count')
    [artifact] = matches_name
    identity = artifact.get('workflow_run',{})
    digest = artifact.get('digest')
    require(artifact.get('expired') is False and matches('sha256:'+DIGEST,digest)
            and positive(artifact.get('id')) and 0 < artifact['size_in_bytes'] <= 8192
            and identity.get('id') == run_id and identity.get('head_sha') == revision
            and identity.get('head_branch') == 'main'
            and identity.get('repository_id') == identity.get('head_repository_id')
            == run['repository']['id'],
            'github-staging-proof-metadata')
    return artifact


def load_proof(github, run, receipt):
    run_id = run['id']
    artifact = proof_artifact(github,run,receipt['revision'])
    archive = github.archive(artifact['id'])
    require(len(archive) == artifact['size_in_bytes'] and sha256(archive) == artifact['digest'][7:],
            'github-staging-proof-digest')
    with zipfile.ZipFile(io.BytesIO(archive)) as zipped:
        require(zipped.namelist() == ['proof.json'] and 0 < zipped.getinfo('proof.json').file_size <= 4096,
                'github-staging-proof-zip')
        proof = strict_json(zipped.read('proof.json'))
    require(isinstance(proof,dict) and git_receipt(proof) == receipt and proof.get('repository') == REPOSITORY
            and proof.get('run_id') == str(run_id) and proof.get('run_attempt') == '1'
            and proof.get('stage_step_outcome') == 'success' and proof.get('staged') is True
            and proof.get('images_verified') is True and proof.get('deployment_verified') is False
            and all(matches('sha256:'+DIGEST,proof.get(role+'_image')) for role in IMAGE_REFS)
            and proof['runtime_image'] != proof['checker_image'], 'github-staging-proof-receipt-or-pair')
    return proof, artifact['digest']


def successful_jobs(github, run):
    jobs = github.get(f'/actions/runs/{run["id"]}/attempts/1/jobs?per_page=30')
    rows = jobs.get('jobs',[])
    release = [job for job in rows if job.get('name') in RELEASE_JOBS]
    return (jobs.get('total_count') == len(rows) and len(release) == len(RELEASE_JOBS)
            and {job['name'] for job in release} == RELEASE_JOBS
            and all(job.get('run_id') == run['id'] and job.get('run_attempt') == 1
                    and job.get('head_sha') == run['head_sha'] and job.get('status') == 'completed'
                    and job.get('conclusion') == 'success' for job in release))


def release_runs(github, revision, policy):
    query = github.get(f'/actions/workflows/push-to-main.yml/runs?branch=main&head_sha={revision}&per_page=10')
    return [run for run in query.get('workflow_runs',[]) if release_run(run,policy,revision)]


def select_approval(github, receipt, policy):
    revision = receipt['revision']
    main_matches(github,revision)
    for run in release_runs(github,revision,policy):
        if not approved_run(run,policy,revision):
            continue
        if policy.get('protected_main'):
            if not successful_jobs(github,run):
                continue
        else:
            if not owner_approved(github,run['id'],policy):
                continue
            jobs = github.get(f'/actions/runs/{run["id"]}/attempts/1/jobs?per_page=30').get('jobs',[])
            approvals = [job for job in jobs if job.get('name') == APPROVAL_JOB]
            if len(approvals) != 1 or approvals[0].get('conclusion') != 'success':
                continue
        proof, digest = load_proof(github,run,receipt)
        return run, proof, digest
    return None


def source_tree(github, revision, *, recursive=False):
    commit = github.get(f'/git/commits/{revision}')
    tree = commit.get('tree',{}).get('sha')
    require(commit.get('sha') == revision and matches(REVISION,tree), 'candidate-source-identity')
    suffix = '?recursive=1' if recursive else ''
    data = github.get(f'/git/trees/{tree}{suffix}')
    require(data.get('truncated') is False, 'candidate-source-tree-incomplete')
    return data['tree']


def prisma_source(entries):
    matches_prisma = [entry for entry in entries if entry.get('path') == 'prisma']
    require(len(matches_prisma) == 1 and matches_prisma[0].get('mode') == '040000'
            and matches(REVISION,matches_prisma[0].get('sha')), 'candidate-prisma-tree-invalid')
    return matches_prisma[0]['sha']


def verify_source(github, revision, policy):
    tree = source_tree(github,revision,recursive=True)
    required = AUTOMATIC_SOURCE_PATHS if policy.get('protected_main') else SOURCE_PATHS
    entries = {item.get('path'):item for item in tree if item.get('path') in required}
    require(set(entries) == required and set(policy['source']) == required, 'candidate-source-contract-incomplete')
    for name, expected in policy['source'].items():
        value = entries[name]
        if name == 'prisma' and policy.get('protected_main'):
            continue
        require(value.get('mode') in ('040000','100644','100755') and value.get('sha') == expected,
                'prisma-schema-or-migration-drift' if name == 'prisma' else 'release-build-or-checker-source-drift')
    return prisma_source(tree) if policy.get('protected_main') else None


def recheck_approval(github, run_id, revision, artifact_digest, policy):
    main_matches(github,revision)
    run = github.get(f'/actions/runs/{run_id}')
    require(run.get('id') == run_id and approved_run(run,policy,revision)
            and (successful_jobs(github,run) if policy.get('protected_main') else
                 owner_approved(github,run_id,policy)), 'github-release-authorization-changed-under-lock'
            if policy.get('protected_main') else 'owner-approval-changed-under-lock')
    require(proof_artifact(github,run,revision)['digest'] == artifact_digest,'approved-proof-changed-under-lock')


def same_inode(left, right):
    return (left.st_dev,left.st_ino) == (right.st_dev,right.st_ino)


def file_identity(info):
    return (info.st_dev,info.st_ino,info.st_uid,info.st_gid,info.st_mode,info.st_nlink,
            info.st_size,info.st_mtime_ns,info.st_ctime_ns)


@contextmanager
def regular(path, *, dir_fd=None, owners, modes, maximum, allow_empty=False):
    fd = os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC,dir_fd=dir_fd)
    with os.fdopen(fd,'rb') as stream:
        before = os.fstat(fd)
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1
                and (before.st_uid,before.st_gid) in owners and stat.S_IMODE(before.st_mode) in modes
                and int(not allow_empty) <= before.st_size <= maximum, 'release-file-metadata')
        require(same_inode(before,os.stat(path,dir_fd=dir_fd,follow_symlinks=False)), 'release-file-replaced')
        yield stream
        require(file_identity(before) == file_identity(os.fstat(fd))
                == file_identity(os.stat(path,dir_fd=dir_fd,follow_symlinks=False)), 'release-file-changed')


def root_directory(path, mode):
    require(path.resolve(strict=True) == path, 'release-path-redirected')
    for item in (*path.parents,path):
        info = item.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == info.st_gid == 0 and not info.st_mode & 0o022,
                'release-directory-not-protected')
    require(stat.S_IMODE(path.stat().st_mode) == mode, 'release-directory-mode')


def read_bytes(path, *, owners=((0,0),), mode=0o600, maximum=64*1024):
    with regular(path,owners=owners,modes=(mode,),maximum=maximum) as stream:
        return stream.read(maximum+1)


@contextmanager
def leaseweb_candidate(*, exclusive):
    root_directory(SPOOL.parent,0o755)
    account = pwd.getpwnam('codex-christi-frontend-deploy')
    ownership = account.pw_uid,account.pw_gid
    flags = os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC
    with ExitStack() as files:
        role_fd = os.open(SPOOL,flags)
        files.callback(os.close,role_fd)
        role = os.fstat(role_fd)
        require((role.st_uid,role.st_gid,stat.S_IMODE(role.st_mode)) == (*ownership,0o700)
                and ownership[0] > 0 and ownership[1] > 0,'frontend-inbox-ownership')
        lock = files.enter_context(regular('stage.lock',dir_fd=role_fd,owners=((0,0),),
                                           modes=(0o444,),maximum=0,allow_empty=True))
        fcntl.flock(lock.fileno(),(fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)|fcntl.LOCK_NB)
        if 'candidate' not in os.listdir(role_fd):
            yield None
            return
        candidate = os.open('candidate',flags,dir_fd=role_fd)
        files.callback(os.close,candidate)
        info = os.fstat(candidate)
        require((info.st_uid,info.st_gid,stat.S_IMODE(info.st_mode)) == (*ownership,0o700)
                and set(os.listdir(candidate)) == {'receipt.json','artifact'}, 'frontend-candidate-ownership')
        receipt_file = files.enter_context(regular('receipt.json',dir_fd=candidate,owners=(ownership,),
                                                   modes=(0o600,),maximum=4096))
        receipt = validate_receipt(strict_json(receipt_file.read(4097)))
        yield role_fd, candidate, ownership, receipt


@contextmanager
def release_locks(owner):
    allowed = ((0,0),(owner.pw_uid,owner.pw_gid))
    with ExitStack() as files:
        handles = []
        for path in (APP.parent/'.codex-christi-release.lock',APP/'.deploy/deployment.lock'):
            require(path.parent.resolve(strict=True) == path.parent and not path.parent.stat().st_mode & 0o022,
                    'release-lock-directory')
            lock = files.enter_context(regular(path,owners=allowed,modes=(0o600,),maximum=0,allow_empty=True))
            fcntl.flock(lock.fileno(),fcntl.LOCK_EX|fcntl.LOCK_NB)
            handles.append(lock.fileno())
        yield tuple(handles)


def read_command(arguments, *, env=PROCESS_ENV, timeout=35, limit=2*1024**2):
    output = subprocess.run(arguments,env=env,stdin=subprocess.DEVNULL,capture_output=True,timeout=timeout,check=False)
    require(output.returncode == 0 and len(output.stdout) <= limit,'local-release-read-failed')
    return output.stdout


def env_values(lines):
    result = {}
    for line in lines:
        name, delimiter, value = line.partition('=')
        require(delimiter and name and name not in result,'active-runtime-environment-shape')
        result[name] = value
    return result


def runtime_identity(policy, paths, owner):
    owners = ((0,0),(owner.pw_uid,owner.pw_gid))
    saved = read_bytes(APP/'.deploy/current-runtime.env',maximum=131072)
    require(sha256(saved) == policy['runtime_sha256'],'approved-runtime-settings-drift')
    if not policy.get('protected_main'):
        private = read_bytes(APP/'.env.production',owners=owners,maximum=131072)
        require(private == saved,'approved-runtime-settings-drift')
    release = APP/'.deploy/current.env'
    current = env_values(read_bytes(release,owners=owners).decode('ascii').splitlines())
    require(set(current) == {'DEPLOY_REVISION','DEPLOY_IMAGE','DATASTORE_CHECK_IMAGE'}
            and matches(REVISION,current['DEPLOY_REVISION'])
            and all(matches('sha256:'+DIGEST,current[name]) for name in ('DEPLOY_IMAGE','DATASTORE_CHECK_IMAGE')),
            'current-release-receipt-invalid')
    docker = ('/usr/bin/docker',)
    [active] = strict_json(read_command((*docker,'container','inspect','codex-christi-next')))
    require(active.get('Name') == '/codex-christi-next' and active.get('Image') == current['DEPLOY_IMAGE']
            and active['State'].get('Running') is True and active['State'].get('Health',{}).get('Status') == 'healthy'
            and active['Config']['Labels'].get('com.docker.compose.project') == 'codex-christi-frontend'
            and active['Config']['Labels'].get('com.docker.compose.service') == 'app',
            'active-frontend-is-not-the-verified-checkpoint')
    values = env_values(active['Config']['Env'])
    command_env = {**PROCESS_ENV,**current,'RUNTIME_ENV_FILE':str(APP/'.deploy/current-runtime.env')}
    model = strict_json(read_command((*docker,'compose','--project-name','codex-christi-frontend',
                                      '--project-directory',str(APP),'--env-file',str(release),
                                      '-f',str(paths.get('active_compose',paths['compose'])),
                                      'config','--format','json'),env=command_env))
    [image] = strict_json(read_command((*docker,'image','inspect',current['DEPLOY_IMAGE'])))
    checker = read_command((*docker,'image','inspect','--format','{{.Id}} {{.Os}}/{{.Architecture}}',
                            current['DATASTORE_CHECK_IMAGE'])).decode('ascii').strip()
    require(checker == current['DATASTORE_CHECK_IMAGE']+' linux/amd64','rollback-checker-image-unavailable')
    expected = {**env_values(image['Config']['Env']),**model['services']['app']['environment']}
    require(values == expected and values.get('APP_REVISION') == current['DEPLOY_REVISION']
            and values.get('PAYPAL_PAYMENT_MODE') in ('sandbox','live')
            and values.get('PAYPAL_PAYMENT_MODE') == values.get('NEXT_PUBLIC_PAYPAL_PAYMENT_MODE'),
            'active-paypal-or-runtime-settings-drift')
    return current['DEPLOY_REVISION'],current['DEPLOY_IMAGE'],current['DATASTORE_CHECK_IMAGE']


def installed_paths(policy):
    runner, compose = INSTALL/'production.sh',INSTALL/'docker-compose.yml'
    require(sha256(read_bytes(runner,mode=0o755)) == policy['runner_sha256']
            and sha256(read_bytes(compose)) == policy['compose_sha256'], 'installed-release-code-differs')
    for path in (APP/'.deploy',APP/'.deploy/checkpoints'):
        info = path.lstat()
        require(path.resolve(strict=True) == path and stat.S_ISDIR(info.st_mode)
                and info.st_uid == info.st_gid == 0 and not info.st_mode & 0o022,
                'release-checkpoint-directory-not-protected')
    current_path = APP/'.deploy/current-compose.yml'
    current = read_bytes(current_path)
    if policy.get('protected_main'):
        return {'runner':runner,'compose':compose,'active_compose':current_path}
    require(sha256(current) == policy['compose_sha256'], 'current-compose-settings-drift')
    return {'runner':runner,'compose':compose}


def copy_archive(source, destination, receipt):
    remaining, digest = receipt['bytes'],hashlib.sha256()
    while remaining:
        block = source.read(min(remaining,1024**2))
        require(block, 'staged-archive-truncated')
        remaining -= len(block)
        digest.update(block)
        destination.write(block)
    require(not source.read(1) and digest.hexdigest() == receipt['sha256'], 'staged-archive-digest')
    destination.seek(0)


def require_free_space(path, minimum):
    space = os.statvfs(path)
    require(space.f_frsize * space.f_bavail >= minimum,'release-storage-reserve')


def image_storage():
    path = Path('/var/lib/docker')
    root = read_command(('/usr/bin/docker','info','--format','{{.DockerRootDir}}')).decode('utf-8').strip()
    require(root == str(path), 'docker-storage-root-differs')
    for storage in (path,Path('/var/lib/containerd')):
        if storage != path and not storage.exists():
            continue
        require(storage.resolve(strict=True) == storage and storage.stat().st_uid == 0,
                'docker-storage-path-not-protected')
        require_free_space(storage,8*GIB)


def load_image_pair(archive, proof, inspector, graph):
    def images():
        result = {}
        for role, name in IMAGE_REFS.items():
            tag = name+':'+proof['revision']
            query = subprocess.run(['/usr/bin/docker','image','inspect',tag],env=PROCESS_ENV,
                                   stdin=subprocess.DEVNULL,capture_output=True,timeout=30,check=False)
            if query.returncode:
                require(b'No such image' in query.stderr or b'No such object' in query.stderr,
                        'candidate-image-inspect-failed')
                continue
            [image] = strict_json(query.stdout)
            result[role] = inspector['verify_loaded_image'](image,role,proof,graph)
            require(result[role] == proof[role+'_image'], 'loaded-exact-image-id-differs')
        return result

    current = images()
    require(not current or set(current) == set(IMAGE_REFS), 'only-one-candidate-image-loaded')
    if not current:
        image_storage()
        archive.seek(0)
        loaded = subprocess.run(['/usr/bin/docker','image','load','--quiet'],env=PROCESS_ENV,
                                stdin=archive,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                                timeout=1200,check=False)
        require(loaded.returncode == 0,'verified-image-import-failed')
        current = images()
    require(set(current) == set(IMAGE_REFS),'verified-image-pair-missing')
    return current


def run_release(locks, paths, policy, proof, images):
    with ExitStack() as descriptors:
        inherited = []
        for original in locks:
            duplicate = fcntl.fcntl(original,fcntl.F_DUPFD,10)
            descriptors.callback(os.close,duplicate)
            inherited.append(duplicate)
        env = {**PROCESS_ENV, 'APP_DIR':str(APP), 'APPROVED_COMPOSE_FILE':str(paths['compose']),
               'APPROVED_RUNTIME_SHA256':policy['runtime_sha256'], 'DEPLOY_REVISION':proof['revision'],
               'DEPLOY_IMAGE':images['runtime'], 'DATASTORE_CHECK_IMAGE':images['checker']}
        if policy.get('protected_main'):
            env.update(APPROVED_PROTECTED_MAIN='1',
                       APPROVED_PENDING_MIGRATIONS='1' if policy['pending_migrations'] else '0')
        # Bash duplicates the same held file descriptions to the runner's established FD numbers.
        return subprocess.run(['/usr/bin/bash','-c','exec 8<&"$1" 9<&"$2"; shift 2; exec /usr/bin/bash "$@"',
                               'release',*(str(fd) for fd in inherited),str(paths['runner']),'--approved-image-only'],
                              env=env,stdin=subprocess.DEVNULL,pass_fds=tuple(inherited),check=False).returncode


def record_json(target, value):
    with target.open('xb') as output:
        output.write(json_bytes(value))
        output.flush()
        os.fsync(output.fileno())
    sync_directory(target.parent)


def sync_directory(path):
    fd = os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def archive_staged(candidate, record):
    role_fd, directory_fd, _, _ = candidate
    require(same_inode(os.fstat(directory_fd),os.stat('candidate',dir_fd=role_fd,follow_symlinks=False))
            and os.fstat(directory_fd).st_dev == record.stat().st_dev
            and not os.path.lexists(record/'staged'), 'verified-stage-could-not-be-archived')
    os.rename('candidate',record/'staged',src_dir_fd=role_fd)
    os.fsync(role_fd)
    sync_directory(record)


def retain_without_activation(receipt, record, status, reason=None):
    owner = pwd.getpwnam('codex-christi')
    with release_locks(owner), leaseweb_candidate(exclusive=True) as candidate:
        require(candidate is not None and candidate[3] == receipt, 'staging-receipt-changed-under-lock')
        if record.exists():
            return {'status':'already-attempted','revision':receipt['revision']}
        record.mkdir(mode=0o700)
        sync_directory(STATE)
        result = {'status':status,'revision':receipt['revision'],'receipt':receipt}
        if reason:
            result['reason'] = reason
        record_json(record/'result.json',result)
        archive_staged(candidate,record)
        return result


def resume_archival(receipt, record, policy):
    owner = pwd.getpwnam('codex-christi')
    with release_locks(owner), leaseweb_candidate(exclusive=True) as candidate:
        require(candidate is not None and candidate[3] == receipt,'staging-receipt-changed-under-lock')
        root_directory(record,0o700)
        revision = receipt['revision']
        if os.path.lexists(record/'staged'):
            return {'status':'already-attempted','revision':revision}
        result_path = record/'result.json'
        intent_path = record/'intent.json'
        terminal = {'live','previous-image-running','superseded','ci-release-refused',
                    'release-evidence-refused','release-preflight-refused','release-interrupted'}
        if os.path.lexists(result_path):
            result = strict_json(read_bytes(result_path))
            require(result.get('receipt') == receipt and result.get('revision') == revision,
                    'interrupted-release-record-differs')
            if result.get('status') not in terminal:
                return {'status':'owner-recovery-required','revision':revision}
        else:
            reason = 'before-activation'
            if os.path.lexists(intent_path):
                intent = strict_json(read_bytes(intent_path))
                require(intent.get('receipt') == receipt and intent.get('authorization') == 'protected-main',
                        'interrupted-release-intent-differs')
                runtime = read_bytes(APP/'.deploy/current-runtime.env',maximum=131072)
                attempt = {**policy,'runtime_sha256':sha256(runtime)}
                live = runtime_identity(attempt,installed_paths(attempt),owner)
                if list(live) == intent.get('previous'):
                    reason = 'previous-image-running'
                elif list(live) == intent.get('candidate'):
                    reason = 'candidate-image-running'
                else:
                    return {'status':'owner-recovery-required','revision':revision}
            result = {'status':'release-interrupted','revision':revision,'reason':reason,'receipt':receipt}
            record_json(result_path,result)
        archive_staged(candidate,record)
        return result


def activate(github, policy, inspector):
    with leaseweb_candidate(exclusive=False) as candidate:
        if candidate is None:
            return {'status':'inbox-empty'}
        receipt = candidate[3]
    if receipt == policy.get('held_receipt'):
        return {'status':'owner-run-candidate-held','revision':receipt['revision']}
    record = STATE/(receipt['revision']+'-'+receipt['sha256'])
    automatic = policy.get('protected_main',False)
    if record.exists():
        if automatic:
            return resume_archival(receipt,record,policy)
        return {'status':'already-attempted','revision':receipt['revision']}
    if automatic and protected_head(github) != receipt['revision']:
        return retain_without_activation(receipt,record,'superseded')
    candidate_prisma = None
    try:
        chosen = select_approval(github,receipt,policy)
        if chosen is not None:
            candidate_prisma = verify_source(github,receipt['revision'],policy)
    except Refused as error:
        if automatic and protected_head(github) == receipt['revision']:
            return retain_without_activation(receipt,record,'release-evidence-refused',str(error))
        raise
    if chosen is None:
        if automatic:
            runs = release_runs(github,receipt['revision'],policy)
            if runs and all(run.get('status') == 'completed' for run in runs):
                return retain_without_activation(receipt,record,'ci-release-refused')
            return {'status':'waiting-for-ci','revision':receipt['revision']}
        return {'status':'waiting-for-owner-approval','revision':receipt['revision']}
    run, proof, artifact_digest = chosen

    owner = pwd.getpwnam('codex-christi')
    with release_locks(owner) as locks, leaseweb_candidate(exclusive=True) as candidate:
        require(candidate is not None and candidate[3] == receipt, 'staging-receipt-changed-under-lock')
        require(not record.exists(), 'release-already-attempted')
        _, directory_fd, stage_owner, _ = candidate
        require(os.fstat(directory_fd).st_dev == STATE.stat().st_dev, 'staged-archive-filesystem-differs')
        paths = installed_paths(policy)
        if automatic:
            runtime_hash = sha256(read_bytes(APP/'.deploy/current-runtime.env',maximum=131072))
            policy = {**policy,'runtime_sha256':runtime_hash}
        previous = runtime_identity(policy,paths,owner)
        recheck_approval(github,run['id'],receipt['revision'],artifact_digest,policy)
        history = github.get(f'/compare/{previous[0]}...{receipt["revision"]}')
        require(history.get('status') == 'ahead' and history.get('merge_base_commit',{}).get('sha') == previous[0],
                'candidate-is-not-a-forward-frontend-release')
        if automatic:
            active_prisma = prisma_source(source_tree(github,previous[0]))
            policy['pending_migrations'] = active_prisma != candidate_prisma

        require_free_space(STATE,receipt['bytes']+4*GIB)
        with tempfile.TemporaryFile(dir=STATE) as archive:
            with regular('artifact',dir_fd=directory_fd,owners=(stage_owner,),modes=(0o600,),
                         maximum=receipt['bytes']) as source:
                copy_archive(source,archive,receipt)
            archive.flush()
            graph = inspector['inspect_archive'](archive,proof)
            require(runtime_identity(policy,paths,owner) == previous, 'active-runtime-changed-during-preflight')
            record.mkdir(mode=0o700)
            sync_directory(STATE)
            record_json(record/'intent.json',{'receipt':receipt,'run':run['id'],'attempt':1,
                                             'authorization':'protected-main' if automatic else 'owner-review',
                                             'proof':artifact_digest,
                                             'candidate':(proof['revision'],proof['runtime_image'],proof['checker_image']),
                                             'images':graph,'previous':previous})
            try:
                pair = load_image_pair(archive,proof,inspector,graph)
                recheck_approval(github,run['id'],receipt['revision'],artifact_digest,policy)
                require(runtime_identity(policy,paths,owner) == previous, 'active-runtime-changed-before-release')
            except (OSError,ValueError,Refused,KeyError,subprocess.SubprocessError) as error:
                if not automatic:
                    raise
                result = {'status':'release-preflight-refused','revision':receipt['revision'],'receipt':receipt,
                          'reason':str(error) if isinstance(error,Refused) else type(error).__name__}
                record_json(record/'result.json',result)
                archive_staged(candidate,record)
                return result
        expected = (proof['revision'],pair['runtime'],pair['checker'])
        try:
            exit_code = run_release(locks,paths,policy,proof,pair)
            current = runtime_identity(policy,paths,owner)
        except (OSError,ValueError,Refused,KeyError,subprocess.SubprocessError):
            exit_code, current = 70, None
        if exit_code or current != expected:
            result = {'status':'previous-image-running' if current == previous and exit_code != 70
                      else 'owner-recovery-required',
                      'revision':receipt['revision'],'receipt':receipt}
            record_json(record/'result.json',result)
            if automatic and result['status'] == 'previous-image-running':
                archive_staged(candidate,record)
            return result

        result = {'status':'live','revision':receipt['revision'],'run':run['id'],'public_hosts_verified':4,
                  'receipt':receipt}
        record_json(record/'result.json',result)
        archive_staged(candidate,record)
        return result


def main():
    os.umask(0o077)
    try:
        require(len(sys.argv) == 1 and sys.platform == 'linux' and (os.geteuid(),os.getegid()) == (0,0),
                'root-owned-local-worker-required')
        root_directory(STATE,0o700)
        root_directory(INSTALL,0o755)
        policy = source_policy(strict_json(read_bytes(STATE/'policy.json')))
        github = GitHub(read_bytes(STATE/'github-token',maximum=1024).decode('ascii').strip())
        inspector_path = INSTALL/'inspect_staged_frontend_archive.py'
        require(sha256(read_bytes(inspector_path)) == INSPECTOR_HASH,'reviewed-archive-inspector-differs')
        inspector = runpy.run_path(str(inspector_path))
        report = activate(github,policy,inspector)
        print('FRONTEND_APPROVAL_RELEASE='+json_bytes(report).decode('ascii').strip())
        return int(report['status'] in ('previous-image-running','owner-recovery-required','release-interrupted',
                                        'ci-release-refused','release-evidence-refused','release-preflight-refused'))
    except Refused as error:
        print('FRONTEND_APPROVAL_RELEASE=refused:'+str(error))
    except BlockingIOError:
        print('FRONTEND_APPROVAL_RELEASE=busy')
        return 0
    except Exception as error:
        print('FRONTEND_APPROVAL_RELEASE=refused:'+type(error).__name__)
    return 1


if __name__ == '__main__':
    raise SystemExit(main())
