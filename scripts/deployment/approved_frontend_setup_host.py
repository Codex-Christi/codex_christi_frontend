"""Install the reviewed Leaseweb frontend deploy command under the owner login."""

import hashlib
import http.client
import os
from pathlib import Path
import pwd
import secrets
import stat
import subprocess
import sys
import time


UNIT_DIR = Path('/etc/systemd/system')
SERVICE = 'codex-christi-frontend-approval.service'
TIMER = 'codex-christi-frontend-approval.timer'
DISPATCHER = Path('/usr/local/sbin/codex-christi-deploy')
DEPLOY_ACCOUNT = 'codex-christi-frontend-deploy'
SUDOERS = Path('/etc/sudoers.d/codex-christi-frontend-release')
DEPLOY_COMMAND = ('/usr/bin/python3','-I','-B',
                  '/usr/local/libexec/codex-christi-frontend-release/approved_frontend_release.py')
SUDO_RULE = (DEPLOY_ACCOUNT + ' ALL=(root:root) NOPASSWD: NOSETENV: '
             + ' '.join(DEPLOY_COMMAND) + '\n').encode('ascii')
HOSTS = ('codexchristi.org','www.codexchristi.org','codexchristi.shop','www.codexchristi.shop')
HELD_RUN = 47503463847
UPGRADE_BASE = '4da45886626f23a99e13c72ddb22514a19cc8998'
FILE_MODES = {
    'approved_frontend_release.py':0o644, 'production.sh':0o755,
    'inspect_staged_frontend_archive.py':0o600, 'docker-compose.yml':0o600,
}
UPGRADE_FILES = {
    'approved_frontend_release.py':'scripts/deployment/approved_frontend_release.py',
    'production.sh':'devScripts/production.sh',
    'docker-compose.yml':'docker-compose.yml',
    'restricted_release_dispatcher.py':'scripts/deployment/restricted_release_dispatcher.py',
}
SERVICE_FILE = b'''[Unit]
Description=Verify and apply an owner-approved Codex Christi frontend image
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
User=root
Group=root
UMask=0077
TimeoutStartSec=50min
ExecStart=/usr/bin/python3 -I -B /usr/local/libexec/codex-christi-frontend-release/approved_frontend_release.py
'''
TIMER_FILE = b'''[Unit]
Description=Check for a staged Codex Christi frontend image with owner approval

[Timer]
OnActiveSec=2min
OnUnitInactiveSec=2min
Unit=codex-christi-frontend-approval.service

[Install]
WantedBy=timers.target
'''


def setup_input(payload, worker):
    worker.require(type(payload) is dict and set(payload) == {
        'files','read_token','repository_id','environment_id','owner_id','source','main_revision','held_receipt',
    }, 'frontend-setup-payload-shape')
    files, source = payload['files'], payload['source']
    worker.require(type(files) is dict and set(files) == set(FILE_MODES)
                   and all(type(data) is bytes and 0 < len(data) <= 524288 for data in files.values()),
                   'frontend-setup-files-shape')
    worker.require(worker.sha256(files['inspect_staged_frontend_archive.py']) == worker.INSPECTOR_HASH,
                   'frontend-setup-archive-inspector-differs')
    worker.require(all(worker.positive(payload[name]) for name in ('repository_id','environment_id','owner_id'))
                   and worker.matches(worker.REVISION,payload['main_revision'])
                   and type(source) is dict and set(source) == worker.SOURCE_PATHS-{'prisma'}
                   and all(worker.matches(worker.REVISION,value) for value in source.values()),
                   'frontend-setup-github-identities')
    worker.validate_receipt(payload['held_receipt'])
    worker.require(payload['held_receipt']['revision'] == '81aa3120d88e5971ae6456e7237a8260433213dc',
                   'frontend-setup-held-revision')


def prisma_tree(github, revision, worker):
    commit = github.get('/git/commits/'+revision)
    tree = commit.get('tree',{}).get('sha')
    worker.require(commit.get('sha') == revision and worker.matches(worker.REVISION,tree),
                   'frontend-setup-prisma-commit-differs')
    entries = github.get('/git/trees/'+tree)
    prisma = [entry for entry in entries['tree'] if entry.get('path') == 'prisma']
    worker.require(entries.get('truncated') is False and len(prisma) == 1
                   and prisma[0].get('type') == 'tree' and prisma[0].get('mode') == '040000'
                   and worker.matches(worker.REVISION,prisma[0].get('sha')),
                   'frontend-setup-prisma-tree-unavailable')
    return prisma[0]['sha']


def verify_stage(candidate, expected, worker):
    worker.require(candidate is not None and candidate[3] == expected,'frontend-setup-staged-receipt-differs')
    role_fd, directory_fd, owner, receipt = candidate
    directory = os.fstat(directory_fd)
    worker.require(worker.same_inode(directory,os.stat('candidate',dir_fd=role_fd,follow_symlinks=False))
                   and set(os.listdir(directory_fd)) == {'artifact','receipt.json'},
                   'frontend-setup-stage-directory-differs')
    with worker.regular('artifact',dir_fd=directory_fd,owners=(owner,),modes=(0o600,),maximum=receipt['bytes']) as source:
        info = os.fstat(source.fileno())
        digest = hashlib.file_digest(source,'sha256').hexdigest()
    worker.require(info.st_size == receipt['bytes'] and digest == receipt['sha256'],
                   'frontend-setup-staged-archive-differs')
    return worker.file_identity(info)


def verify_public(revision, worker):
    request_ids = set()
    for hostname in HOSTS:
        connection = http.client.HTTPSConnection(hostname,timeout=10)
        try:
            connection.request('GET','/next-api/health/ready?release-check='+secrets.token_hex(12),
                               headers={'Cache-Control':'no-cache','User-Agent':'codex-frontend-setup'})
            response = connection.getresponse()
            request_id = response.getheader('X-Request-Id','')
            body = response.read(4097)
            worker.require(response.status == 200 and len(body) <= 4096
                           and response.getheader('Content-Type','').split(';')[0].lower() == 'application/json'
                           and 'no-store' in response.getheader('Cache-Control','').lower()
                           and response.getheader('CF-Cache-Status','').upper() not in {'HIT','STALE','UPDATING','REVALIDATED'}
                           and response.getheader('CF-Ray') and worker.matches(r'[0-9a-f]{32}',request_id)
                           and request_id not in request_ids,'frontend-setup-public-readiness')
            data = worker.strict_json(body)
            worker.require(data.get('status') == 'ready' and data.get('revision') == revision,
                           'frontend-setup-public-revision-differs')
            request_ids.add(request_id)
        finally:
            connection.close()


def running_instance(worker):
    raw = worker.read_command(('/usr/bin/docker','container','inspect','--format',
                               '{{.Id}} {{.State.StartedAt}}','codex-christi-next'))
    identity = raw.decode('ascii').strip()
    worker.require(worker.matches(r'[0-9a-f]{64} [0-9TZ:+.\-]+',identity),
                   'frontend-setup-running-instance-unavailable')
    return identity


def protected_paths(worker):
    install_parent = worker.INSTALL.parent
    if not os.path.lexists(install_parent):
        worker.require(install_parent == Path('/usr/local/libexec'),'frontend-setup-install-parent-missing')
        install_parent = install_parent.parent
    for directory in (install_parent,worker.STATE.parent,UNIT_DIR):
        info = directory.lstat()
        worker.root_directory(directory,stat.S_IMODE(info.st_mode))
    for directory in (worker.APP/'.deploy',worker.APP/'.deploy/checkpoints'):
        info = directory.lstat()
        worker.require(directory.resolve(strict=True) == directory and stat.S_ISDIR(info.st_mode)
                       and info.st_uid == info.st_gid == 0 and not info.st_mode & 0o022,
                       'frontend-setup-checkpoint-directory-not-protected')


def systemctl(worker,*arguments):
    return worker.read_command(('/usr/bin/systemctl',*arguments),timeout=35,limit=65536).decode('utf-8').strip()


def absent_unit(worker, unit):
    result = subprocess.run(('/usr/bin/systemctl','show','--property=LoadState','--value',unit),
                            env=worker.PROCESS_ENV,stdin=subprocess.DEVNULL,capture_output=True,timeout=15,check=False)
    worker.require(result.returncode in (0,1,4) and result.stdout.strip() == b'not-found',
                   'frontend-setup-unit-already-exists')


def verify_units(worker, *, active):
    for unit in (SERVICE,TIMER):
        raw = systemctl(worker,'show','--property=FragmentPath,DropInPaths,LoadState',unit)
        values = worker.env_values(raw.splitlines())
        worker.require(values == {'LoadState':'loaded','FragmentPath':str(UNIT_DIR/unit),'DropInPaths':''},
                       'frontend-setup-systemd-definition-differs')
    if active:
        worker.require(systemctl(worker,'is-enabled',TIMER) == 'enabled'
                       and systemctl(worker,'is-active',TIMER) == 'active',
                       'frontend-setup-timer-not-active')


def create_directory(path, mode, worker, created):
    path.mkdir(mode=0o700)
    created.append((path,path.lstat(),True))
    fd = os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        worker.require(worker.same_inode(os.fstat(fd),created[-1][1]),'frontend-setup-directory-replaced')
        os.fchmod(fd,mode)
        os.fsync(fd)
    finally:
        os.close(fd)
    worker.sync_directory(path.parent)


def create_file(path, raw, mode, worker, created):
    flags = os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC
    fd = os.open(path,flags,0o600)
    with os.fdopen(fd,'wb') as file:
        created.append((path,os.fstat(fd),False))
        os.fchmod(fd,mode)
        file.write(raw)
        file.flush()
        os.fsync(fd)
    worker.sync_directory(path.parent)


def verify_files(expected, worker):
    for path, (raw,mode) in expected.items():
        worker.require(worker.read_bytes(path,mode=mode,maximum=524288) == raw,
                       'frontend-setup-existing-file-differs')


def rollback(created, timer_requested, expected, worker):
    if timer_requested:
        # Remove only the timer just enabled by this transaction.
        verify_files({UNIT_DIR/TIMER:expected[UNIT_DIR/TIMER],UNIT_DIR/SERVICE:expected[UNIT_DIR/SERVICE]},worker)
        systemctl(worker,'disable','--now',TIMER)
    for path, initial, directory in reversed(created):
        worker.require(worker.same_inode(path.lstat(),initial),'frontend-setup-rollback-path-replaced')
        if directory:
            path.rmdir()
        else:
            path.unlink()
        worker.sync_directory(path.parent)
    if any(path.parent == UNIT_DIR for path, _, _ in created):
        systemctl(worker,'daemon-reload')


def source_entries(github, revision, worker):
    commit = github.get('/git/commits/'+revision)
    tree = commit.get('tree',{}).get('sha')
    worker.require(commit.get('sha') == revision and worker.matches(worker.REVISION,tree),
                   'frontend-upgrade-source-commit-differs')
    result = github.get('/git/trees/'+tree+'?recursive=1')
    worker.require(result.get('sha') == tree and result.get('truncated') is False,
                   'frontend-upgrade-source-tree-incomplete')
    entries = {entry['path']:entry for entry in result['tree']}
    worker.require(len(entries) == len(result['tree']),'frontend-upgrade-source-duplicate-path')
    return entries


def source_id(entries, path, worker):
    entry = entries.get(path,{})
    expected_kind = {'040000':'tree','100644':'blob','100755':'blob'}
    worker.require(entry.get('mode') in expected_kind and entry.get('type') == expected_kind[entry['mode']]
                   and worker.matches(worker.REVISION,entry.get('sha')),
                   'frontend-upgrade-source-entry-invalid')
    return entry['sha']


def verify_upgrade_blobs(files, entries, worker):
    for name, path in UPGRADE_FILES.items():
        raw = files[name]
        identity = hashlib.sha1(b'blob '+str(len(raw)).encode('ascii')+b'\0'+raw,usedforsecurity=False).hexdigest()
        worker.require(identity == source_id(entries,path,worker),'frontend-upgrade-file-differs-from-git')


def replace_worker_file(path, raw, mode, worker, *, validate=None):
    pending = path.with_name('.worker-upgrade-'+secrets.token_hex(16))
    created = []
    try:
        create_file(pending,raw,mode,worker,created)
        if validate is not None:
            validate(pending)
        os.replace(pending,path)
        worker.sync_directory(path.parent)
    finally:
        if created and pending.exists():
            worker.require(worker.same_inode(pending.lstat(),created[0][1]),'frontend-upgrade-temp-file-replaced')
            pending.unlink()


def save_worker_backup(backup, snapshot, worker):
    pending = backup.with_name('.'+backup.name+'-'+secrets.token_hex(16))
    created = []
    try:
        create_directory(pending,0o700,worker,created)
        for path, (raw,mode) in snapshot.items():
            create_file(pending/path.name,raw,mode,worker,created)
        os.rename(pending,backup)
        worker.sync_directory(backup.parent)
    except BaseException:
        if created and pending.exists():
            rollback(created,False,{},worker)
        raise


def read_installed_files(paths, worker):
    return {path:(worker.read_bytes(path,mode=mode,maximum=524288),mode)
            if os.path.lexists(path) else None for path, mode in paths.items()}


def verify_sudoers(worker):
    visudo = ('/usr/sbin/visudo','-c','-q')
    worker.read_command(visudo,timeout=15,limit=4096)
    check = ('/usr/bin/sudo','-n','-l','-U',DEPLOY_ACCOUNT,'-u','root','--')
    worker.read_command((*check,*DEPLOY_COMMAND),timeout=15,limit=4096)
    for denied in (('/usr/bin/bash',), (*DEPLOY_COMMAND,'extra')):
        result = subprocess.run((*check,*denied),env=worker.PROCESS_ENV,stdin=subprocess.DEVNULL,
                                capture_output=True,timeout=15,check=False)
        worker.require(result.returncode == 1,'frontend-upgrade-sudo-is-too-broad')


def remove_installed_file(path, expected, worker):
    verify_files({path:expected},worker)
    path.unlink()
    worker.sync_directory(path.parent)


def verify_removed_timer(worker):
    for unit in (SERVICE,TIMER):
        absent_unit(worker,unit)
    worker.require(not os.path.lexists(UNIT_DIR/'timers.target.wants'/TIMER),
                   'frontend-upgrade-timer-enable-link-remains')


def upgrade(payload, worker):
    """Replace polling with the restricted command without replacing the live app."""
    worker.require(sys.platform == 'linux' and os.geteuid() == os.getegid() == 0,'frontend-upgrade-root-required')
    worker.require(type(payload) is dict and set(payload) == {'main_revision','files'}
                   and worker.matches(worker.REVISION,payload['main_revision'])
                   and type(payload['files']) is dict and set(payload['files']) == set(UPGRADE_FILES)
                   and all(type(raw) is bytes and 0 < len(raw) <= 524288 for raw in payload['files'].values()),
                   'frontend-upgrade-payload-shape')
    revision, files = payload['main_revision'], payload['files']
    compile(files['approved_frontend_release.py'],'<frontend-upgrade-worker>','exec')
    protected_paths(worker)
    worker.root_directory(worker.INSTALL,0o755)
    worker.root_directory(worker.STATE,0o700)
    for parent in (DISPATCHER.parent,SUDOERS.parent):
        worker.root_directory(parent,stat.S_IMODE(parent.lstat().st_mode))
    compile(files['restricted_release_dispatcher.py'],'<frontend-upgrade-dispatcher>','exec')
    worker.read_command(('/usr/sbin/visudo','-c','-q'),timeout=15,limit=4096)
    token = worker.read_bytes(worker.STATE/'github-token',maximum=1024).decode('ascii').strip()
    github = worker.GitHub(token)
    worker.main_matches(github,revision)
    history = github.get(f'/compare/{UPGRADE_BASE}...{revision}')
    worker.require(history.get('status') == 'ahead' and history.get('merge_base_commit',{}).get('sha') == UPGRADE_BASE,
                   'frontend-upgrade-is-not-a-forward-release')
    base_entries = source_entries(github,UPGRADE_BASE,worker)
    new_entries = source_entries(github,revision,worker)
    verify_upgrade_blobs(files,new_entries,worker)
    new_pins = {path:source_id(new_entries,path,worker) for path in worker.AUTOMATIC_SOURCE_PATHS}
    owner = pwd.getpwnam('codex-christi')
    policy_path = worker.STATE/'policy.json'
    backup = worker.STATE/('worker-before-'+revision)
    targets = {name:worker.INSTALL/name for name in UPGRADE_FILES}
    targets['restricted_release_dispatcher.py'] = DISPATCHER
    destinations = {path:FILE_MODES.get(name,0o755) for name,path in targets.items()}
    units = {UNIT_DIR/SERVICE:(SERVICE_FILE,0o644),UNIT_DIR/TIMER:(TIMER_FILE,0o644)}
    destinations.update({policy_path:0o600,**{path:mode for path,(_,mode) in units.items()},SUDOERS:0o440})
    inspector = worker.read_bytes(worker.INSTALL/'inspect_staged_frontend_archive.py',maximum=524288)
    worker.require(worker.sha256(inspector) == worker.INSPECTOR_HASH,'frontend-upgrade-inspector-differs')

    with worker.release_locks(owner), worker.leaseweb_candidate(exclusive=True):
        pending = os.path.lexists(backup)
        if pending:
            worker.root_directory(backup,0o700)
        current = read_installed_files(destinations,worker)
        original = {path:(worker.read_bytes(backup/path.name,mode=mode,maximum=524288),mode)
                    if pending else current[path] for path, mode in destinations.items() if path != SUDOERS}
        worker.require(all(value is not None for value in original.values())
                       and all(original[path] == value for path,value in units.items()),
                       'frontend-upgrade-predecessor-files-differ')
        if not pending:
            worker.require(current[SUDOERS] is None,'frontend-upgrade-sudo-policy-already-exists')
            verify_units(worker,active=True)
        legacy = worker.source_policy(worker.strict_json(original[policy_path][0]))
        worker.require('protected_main' not in legacy and github.get('').get('id') == legacy['repository_id'],
                       'frontend-upgrade-predecessor-policy')
        verify_upgrade_blobs({name:original[path][0] for name,path in targets.items()},base_entries,worker)
        worker.require(all(legacy['source'][path] == source_id(base_entries,path,worker)
                           for path in worker.SOURCE_PATHS-{'prisma'})
                       and worker.sha256(original[worker.INSTALL/'production.sh'][0]) == legacy['runner_sha256']
                       and worker.sha256(original[worker.INSTALL/'docker-compose.yml'][0]) == legacy['compose_sha256'],
                       'frontend-upgrade-predecessor-pins-differ')

        live_compose = worker.APP/'.deploy/current-compose.yml'
        live_paths = {'compose':live_compose}
        compose = worker.read_bytes(live_compose)
        runtime = worker.read_bytes(worker.APP/'.deploy/current-runtime.env',maximum=131072)
        settings = {'protected_main':True,'runtime_sha256':worker.sha256(runtime)}
        live = worker.runtime_identity(settings,live_paths,owner)
        instance = running_instance(worker)
        verify_public(live[0],worker)
        next_policy = worker.source_policy({
            **legacy, 'protected_main':True, 'source':new_pins, 'runner_sha256':worker.sha256(files['production.sh']),
            'compose_sha256':worker.sha256(files['docker-compose.yml']),
        })
        expected = {path:(files[name],destinations[path]) for name,path in targets.items()}
        expected[policy_path] = worker.json_bytes(next_policy), 0o600
        expected[SUDOERS] = SUDO_RULE, 0o440
        report = {'live_revision':live[0],'public_hosts_verified':len(HOSTS),'timer_removed':True}
        if pending and current == {path:expected.get(path) for path in destinations}:
            verify_removed_timer(worker)
            verify_sudoers(worker)
            return {'status':'already-upgraded',**report}
        worker.require(all(current[path] in (original.get(path),expected.get(path)) for path in destinations),
                       'frontend-upgrade-existing-installation-differs')
        if not pending:
            save_worker_backup(backup,original,worker)
        try:
            if current[UNIT_DIR/TIMER] is not None:
                systemctl(worker,'disable','--now',TIMER)
            if current[UNIT_DIR/SERVICE] is not None:
                worker.require(systemctl(worker,'show','--property=ActiveState','--value',SERVICE) in ('inactive','failed'),
                               'frontend-upgrade-service-busy')
            for path, value in units.items():
                if current[path] is not None:
                    remove_installed_file(path,value,worker)
            systemctl(worker,'daemon-reload')
            verify_removed_timer(worker)
            for path, (raw,mode) in expected.items():
                if path not in (SUDOERS,DISPATCHER) and current[path] != (raw,mode):
                    replace_worker_file(path,raw,mode,worker)
            if current[SUDOERS] != expected[SUDOERS]:
                def validate_sudoers(path):
                    worker.read_command(('/usr/sbin/visudo','-cf',str(path)),timeout=15,limit=4096)
                replace_worker_file(SUDOERS,*expected[SUDOERS],worker,validate=validate_sudoers)
            verify_sudoers(worker)
            if current[DISPATCHER] != expected[DISPATCHER]:
                replace_worker_file(DISPATCHER,*expected[DISPATCHER],worker)
            verify_files(expected,worker)
            worker.main_matches(github,revision)
            worker.require(worker.read_bytes(live_compose) == compose
                           and worker.runtime_identity(settings,live_paths,owner) == live
                           and running_instance(worker) == instance,'frontend-upgrade-live-release-changed')
            verify_public(live[0],worker)
        except BaseException:
            try:
                if os.path.lexists(SUDOERS):
                    remove_installed_file(SUDOERS,expected[SUDOERS],worker)
                observed = read_installed_files(destinations,worker)
                for path, (raw,mode) in original.items():
                    worker.require(observed[path] in (original[path],expected.get(path)),
                                   'frontend-upgrade-rollback-file-differs')
                    if observed[path] != original[path]:
                        replace_worker_file(path,raw,mode,worker)
                verify_files(original,worker)
                worker.read_command(('/usr/sbin/visudo','-c','-q'),timeout=15,limit=4096)
                systemctl(worker,'daemon-reload')
                systemctl(worker,'enable','--now',TIMER)
                verify_units(worker,active=True)
            except BaseException:
                raise worker.Refused('frontend-upgrade-rollback-incomplete') from None
            raise
        return {'status':'upgraded',**report}


def install(payload, worker):
    worker.require(sys.platform == 'linux' and os.geteuid() == os.getegid() == 0,'frontend-setup-root-required')
    setup_input(payload,worker)
    protected_paths(worker)
    github = worker.GitHub(payload['read_token'])
    owner = pwd.getpwnam('codex-christi')
    files = payload['files']
    held = payload['held_receipt']

    with worker.release_locks(owner), worker.leaseweb_candidate(exclusive=True) as candidate:
        stage_identity = verify_stage(candidate,held,worker)
        worker.require(os.fstat(candidate[1]).st_dev == worker.STATE.parent.stat().st_dev,
                       'frontend-setup-staged-archive-filesystem-differs')
        worker.main_matches(github,payload['main_revision'])
        held_run = github.get(f'/actions/runs/{HELD_RUN}')
        worker.require(held_run.get('id') == HELD_RUN and held_run.get('head_sha') == held['revision']
                       and held_run.get('repository',{}).get('id') == payload['repository_id'],
                       'frontend-setup-held-proof-run-differs')
        worker.load_proof(github,held_run,held)
        current_compose = worker.APP/'.deploy/current-compose.yml'
        compose = worker.read_bytes(current_compose)
        saved_runtime = worker.read_bytes(worker.APP/'.deploy/current-runtime.env',maximum=131072)
        worker.require(compose == files['docker-compose.yml'],'frontend-setup-current-compose-differs')
        runtime_hash = worker.sha256(saved_runtime)
        policy = {'runtime_sha256':runtime_hash}
        live = worker.runtime_identity(policy,{'compose':current_compose},owner)
        instance = running_instance(worker)
        verify_public(live[0],worker)

        main_prisma = prisma_tree(github,payload['main_revision'],worker)
        live_prisma = prisma_tree(github,live[0],worker)
        # The installed policy pins the live schema even when reviewed main already contains a migration.
        worker.verify_source(github,payload['main_revision'],{'source':{**payload['source'],'prisma':main_prisma}})
        policy.update(
            repository_id=payload['repository_id'], environment_id=payload['environment_id'], owner_id=payload['owner_id'],
            approved_after=int(time.time()), runner_sha256=worker.sha256(files['production.sh']),
            compose_sha256=worker.sha256(compose), source={**payload['source'],'prisma':live_prisma}, held_receipt=held,
        )
        policy_path = worker.STATE/'policy.json'
        installed = tuple(os.path.lexists(path) for path in (worker.STATE,worker.INSTALL,UNIT_DIR/SERVICE,UNIT_DIR/TIMER))
        worker.require(all(installed) or not any(installed),'frontend-setup-partial-existing-installation')
        if all(installed):
            worker.root_directory(worker.STATE,0o700)
            worker.root_directory(worker.INSTALL,0o755)
            previous = worker.source_policy(worker.strict_json(worker.read_bytes(policy_path)))
            policy['approved_after'] = previous['approved_after']
            worker.require(previous == policy,'frontend-setup-existing-policy-differs')
        worker.source_policy(policy)
        expected = {worker.INSTALL/name:(raw,FILE_MODES[name]) for name,raw in files.items()}
        expected.update({policy_path:(worker.json_bytes(policy),0o600),
                         worker.STATE/'github-token':((payload['read_token']+'\n').encode('ascii'),0o600),
                         UNIT_DIR/SERVICE:(SERVICE_FILE,0o644), UNIT_DIR/TIMER:(TIMER_FILE,0o644)})
        created = []
        timer_requested = False
        try:
            if not any(installed):
                worker.require(not os.path.lexists(UNIT_DIR/'timers.target.wants'/TIMER),
                               'frontend-setup-timer-enable-link-exists')
                for unit in (SERVICE,TIMER):
                    absent_unit(worker,unit)
                if not os.path.lexists(worker.INSTALL.parent):
                    create_directory(worker.INSTALL.parent,0o755,worker,created)
                create_directory(worker.INSTALL,0o755,worker,created)
                create_directory(worker.STATE,0o700,worker,created)
                for path, (raw,mode) in expected.items():
                    create_file(path,raw,mode,worker,created)
                worker.read_command(('/usr/bin/systemd-analyze','verify',str(UNIT_DIR/SERVICE),str(UNIT_DIR/TIMER)),
                                    timeout=40,limit=65536)
                systemctl(worker,'daemon-reload')
                verify_units(worker,active=False)
            verify_files(expected,worker)
            if not any(installed):
                timer_requested = True
                systemctl(worker,'enable','--now',TIMER)
            verify_units(worker,active=True)
            worker.main_matches(github,payload['main_revision'])
            worker.require(worker.read_bytes(current_compose) == compose
                           and worker.runtime_identity(policy,{'compose':current_compose},owner) == live
                           and running_instance(worker) == instance,'frontend-setup-running-release-changed')
            verify_public(live[0],worker)
            worker.require(verify_stage(candidate,held,worker) == stage_identity,'frontend-setup-stage-changed')
        except BaseException:
            if created:
                try:
                    rollback(created,timer_requested,expected,worker)
                except Exception:
                    raise worker.Refused('frontend-setup-rollback-incomplete') from None
            raise
        return {'status':'already-installed' if all(installed) else 'installed',
                'live_revision':live[0],'staged_revision':held['revision'],'staged_receipt':held,
                'timer_active':True,'public_hosts_verified':len(HOSTS),'schema_hold':main_prisma != live_prisma}
