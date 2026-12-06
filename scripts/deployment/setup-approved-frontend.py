#!/usr/bin/env python3
"""Owner-run setup of approval-gated Leaseweb frontend releases."""

import argparse
import getpass
import hashlib
import inspect
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import shlex
import shutil
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[2]
REVIEW = ROOT.parent
OWNER_REVIEW = REVIEW/'routine-frontend-6f4dbde'
BASE = '81aa3120d88e5971ae6456e7237a8260433213dc'
REPO = 'Codex-Christi/codex_christi_frontend'
REMOTE = 'git@github.com:'+REPO+'.git'
HELD = {'role':'frontend','revision':BASE,'bytes':242759334,
        'sha256':'b0753fffcb139753dbb99127717b78b77b5199bc9f22068d8dc1107f40608764'}
PROOF_ID = 15925412644
PROOF_RUN = 47503463847
PROOF_DIGEST = 'bfba07a5708e399960e8c5353ac63dcd5bbf47dcd21fd86ce4161399899a8bbf'


class Refused(RuntimeError):
    """A setup refusal that can safely be printed without credential material."""


def require(condition, reason):
    if not condition:
        raise Refused(reason)


TRANSPORT_HASHES = {
    'leaseweb-window.py':'2ce87b1460ece78e47f4ed87fff486068a8b24204a0cbdf2dd69f0d18b0415e0',
    'leaseweb-window-package.py':'d4781a33321a03455c93379ab491ec7c731902b3b837f5a7deaf7b8f6891cc2a',
    'final-cutover-handoff.py':'7650f6e86a6cd44579e915a047ae1fe76f668b3626dfc0299dfc83983924a138',
}
FILES = {
    '.github/workflows/push-to-main.yml', 'deploy/LEASEWEB_FRONTEND_RELEASE.md',
    'devScripts/production.sh', 'scripts/tests/test_frontend_release.py',
    'scripts/deployment/approved_frontend_release.py', 'scripts/deployment/approved_frontend_setup_host.py',
    'scripts/deployment/approved_frontend_setup_github.py', 'scripts/deployment/setup-approved-frontend.py',
}
OWNER_ID = 58895191
OWNER_LOGIN = 'Santorz'


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def git(*args, timeout=20, check=True):
    environment = {**os.environ,'GIT_TERMINAL_PROMPT':'0','SSH_ASKPASS_REQUIRE':'never',
                   'GIT_SSH_COMMAND':'/usr/bin/ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10'}
    result = subprocess.run(['/usr/bin/git','-C',str(ROOT),*args],env=environment,
                            stdin=subprocess.DEVNULL,capture_output=True,timeout=timeout,check=False)
    if check:
        require(result.returncode == 0,'Git did not complete '+args[0])
    return result


def reviewed_inputs(revision, worker):
    require(re.fullmatch('[0-9a-f]{40}',revision), 'Use the full reviewed setup commit')
    require(git('rev-parse',revision+'^').stdout.decode('ascii').strip() == BASE,
            'Reviewed setup commit has an unexpected parent')
    names = git('diff-tree','--no-commit-id','--name-only','-r',revision).stdout.decode().splitlines()
    require(set(names) == FILES,'Reviewed setup commit has unexpected files')
    require(not git('status','--porcelain=v1','--untracked-files=normal').stdout
            and git('rev-parse','HEAD').stdout.decode('ascii').strip() == revision,
            'Run from the clean reviewed setup checkout')
    tree = git('rev-parse',revision+'^{tree}').stdout.decode('ascii').strip()
    source = {name:git('rev-parse',revision+':'+name).stdout.decode('ascii').strip()
              for name in sorted(worker.SOURCE_PATHS-{'prisma'})}
    require(all(re.fullmatch('[0-9a-f]{40}',item) for item in source.values()), 'Reviewed source identity differs')
    archive_inspector = (REVIEW/'inspect_staged_frontend_archive.py').read_bytes()
    require(digest(archive_inspector) == worker.INSPECTOR_HASH,'Existing archive inspector differs from its pin')
    files = {
        'approved_frontend_release.py':git('cat-file','blob',revision+':scripts/deployment/approved_frontend_release.py').stdout,
        'production.sh':git('cat-file','blob',revision+':devScripts/production.sh').stdout,
        'docker-compose.yml':git('cat-file','blob',revision+':docker-compose.yml').stdout,
        'inspect_staged_frontend_archive.py':archive_inspector,
    }
    installer = git('cat-file','blob',revision+':scripts/deployment/approved_frontend_setup_host.py').stdout
    return {'revision':revision,'tree':tree,'source':source,'files':files,'installer':installer}


def upgrade_inputs(revision):
    require(re.fullmatch('[0-9a-f]{40}',revision)
            and git('rev-parse','HEAD').stdout.decode('ascii').strip() == revision
            and not git('status','--porcelain=v1','--untracked-files=normal').stdout,
            'Use the clean checkout of the exact protected-main upgrade')
    paths = {'approved_frontend_release.py':'scripts/deployment/approved_frontend_release.py',
             'production.sh':'devScripts/production.sh','docker-compose.yml':'docker-compose.yml',
             'restricted_release_dispatcher.py':'scripts/deployment/restricted_release_dispatcher.py'}
    files = {name:git('cat-file','blob',revision+':'+path).stdout for name,path in paths.items()}
    installer = git('cat-file','blob',revision+':scripts/deployment/approved_frontend_setup_host.py').stdout
    return {'revision':revision,'files':files,'installer':installer,'upgrade':True}


def verified_transport():
    for name, expected in TRANSPORT_HASHES.items():
        require(digest((OWNER_REVIEW/name).read_bytes()) == expected,'Existing owner transport input differs: '+name)
    package = runpy.run_path(str(OWNER_REVIEW/'leaseweb-window-package.py'))
    return package, package['_handoff'](), runpy.run_path(str(OWNER_REVIEW/'leaseweb-window.py'))['HttpsTransport']


def readonly_preflight(github, worker, main):
    head = github.get('/branches/main')
    require(head.get('protected') is True and head.get('commit',{}).get('sha') == main,
            'The read-only credential could not verify protected main')
    run = github.get(f'/actions/runs/{PROOF_RUN}')
    require(run.get('id') == PROOF_RUN and run.get('head_sha') == BASE and run.get('run_attempt') == 1
            and run.get('status') == 'completed' and run.get('conclusion') == 'success'
            and run.get('workflow_id') == worker.WORKFLOW_ID
            and run.get('repository',{}).get('id') == 843231680,'The historical staging run differs')
    artifact = worker.proof_artifact(github,run,BASE)
    require(artifact.get('id') == PROOF_ID and artifact.get('digest') == 'sha256:'+PROOF_DIGEST,
            'The held staging proof artifact differs')
    proof, checksum = worker.load_proof(github,run,HELD)
    require(worker.git_receipt(proof) == HELD and checksum == 'sha256:'+PROOF_DIGEST,
            'The read-only credential could not verify the held staging proof')
    require(github.get('/git/commits/'+main).get('sha') == main,
            'The read-only credential could not verify repository contents')


def push_review(revision, branch, *, dry_run=False):
    require(re.fullmatch('codex/leaseweb-frontend-approval-[0-9a-f]{12}',branch),
            'Unexpected GitHub review branch')
    ref = 'refs/heads/'+branch
    advertised = git('ls-remote',REMOTE,ref,timeout=25).stdout.decode('ascii').strip()
    if advertised:
        require(advertised == revision+'\t'+ref,'The setup review branch already has another revision')
    else:
        extra = ['--dry-run'] if dry_run else []
        if not dry_run:
            print('Publishing the reviewed frontend setup branch for protected checks.',flush=True)
        pushed = git('-c','push.followTags=false','push',*extra,'--no-tags','--recurse-submodules=no',
                     REMOTE,revision+':'+ref,timeout=90,check=False)
        require(pushed.returncode == 0,'Your existing GitHub SSH login could not publish the reviewed branch')


def owner_request(package, handoff, review, config, nonce, upload, ready):
    assigned = {**config,'files':review['files']}
    if review.get('upgrade'):
        token_receiver = ''
        action = 'upgrade'
    else:
        assigned.update(source=review['source'],held_receipt=HELD)
        token_receiver = inspect.getsource(receive_read_token)+'\n'
        action = 'install'
    receive_token = ('    payload["read_token"]=receive_read_token('+repr(nonce)+','+repr(ready)+')\n'
                     if token_receiver else '')
    message = (
        'import json, os, sys\n'
        'if sys.platform != "linux" or (os.geteuid(),os.getegid()) != (0,0): '
        'raise SystemExit("Leaseweb administrator required")\n'
        + token_receiver
        + 'payload='+repr(assigned)+'\n'
        + 'try:\n'
        + receive_token
        + f'    result=sys.modules["approved_frontend_setup_host"].{action}(payload,sys.modules["approved_frontend_release"])\n'
        + 'except Exception as error:\n'
        + '    import re\n'
        + '    reason=str(error)\n'
        + '    result={"status":"refused","reason":reason if re.fullmatch("[a-z0-9-]{1,100}",reason) else type(error).__name__}\n'
        + 'finally:\n'
        + '    payload.pop("read_token",None)\n'
        + 'result["nonce"]='+repr(nonce)+'\n'
        + 'print("CUTOVER_OBSERVATION='+nonce+':"+json.dumps(result,sort_keys=True,separators=(",",":")),flush=True)\n'
    ).encode('utf-8')
    compile(message,'<approved-frontend-owner-setup>','exec')
    modules = {'approved_frontend_release':review['files']['approved_frontend_release.py'],
               'approved_frontend_setup_host':review['installer'],
               'approved_frontend_owner_setup':message}
    for name, raw in modules.items():
        compile(raw,name,'exec')
    bundle = package['encode_bundle'](modules)
    handoff.package_upload_command(bundle,upload)
    return bundle,handoff.packaged_command(bundle,nonce,[],package_nonce=upload,seconds=780)


def upgrade_over_owner_login(review, package, handoff, transport, terminal):
    nonce, upload = (secrets.token_hex(16) for _ in range(2))
    config = {'main_revision':review['revision']}
    bundle, request = owner_request(package,handoff,review,config,nonce,upload,None)
    with transport.connected():
        transport.upload(bundle,upload)
        result = transport.request(request,nonce,input_stream=terminal)
    print('FRONTEND_PROTECTED_MAIN_UPGRADE='+json.dumps(result,sort_keys=True),flush=True)
    require(result.get('nonce') == nonce and result.get('status') in ('upgraded','already-upgraded')
            and result.get('timer_removed') is True and result.get('public_hosts_verified') == 4,
            'Leaseweb worker upgrade did not verify')
    return 0


def install_over_owner_login(transport, bundle, request, nonce, upload, ready, token, terminal):
    transport.upload(bundle,upload)
    original_emit = transport.stage.emit
    reader = transport.owner.ReportStream(ready,original_emit)
    delivered = False

    def observe(data):
        nonlocal delivered
        reader.add(data)
        if reader.report is None or delivered:
            return
        require(reader.report == {'status':'ready-for-read-only-token','nonce':ready},
                'Leaseweb credential channel did not verify')
        send_read_token(transport,nonce,token)
        delivered = True

    transport.stage.emit = observe
    try:
        result = transport.request(request,nonce,input_stream=terminal)
        if reader.report is not None:
            reader.finish()
    finally:
        transport.stage.emit = original_emit
    require(result.get('nonce') == nonce,'Leaseweb setup returned a different receipt')
    if result.get('status') in ('installed','already-installed'):
        require(delivered,'Leaseweb reported success before receiving the read-only credential')
    return result


def setup(review, worker, github, read_github, package, handoff, transport, readonly, terminal, *, wait):
    owner, head = github.preflight(BASE,review['tree'])
    require(owner == OWNER_ID,'Use the GitHub setup credential for the existing repository owner')
    readonly_preflight(read_github,worker,head)
    branch = 'codex/leaseweb-frontend-approval-'+review['revision'][:12]
    if head == BASE:
        push_review(review['revision'],branch,dry_run=True)
    nonce, upload, ready = (secrets.token_hex(16) for _ in range(3))
    print('GitHub access verified. Connecting once to Leaseweb.',flush=True)
    with transport.connected():
        environment = github.environment(owner)
        main = github.publish(review['revision'],review['tree'],BASE,branch,
                              lambda:push_review(review['revision'],branch),timeout=wait)
        require(re.fullmatch('[0-9a-f]{40}',main),'Protected GitHub merge result differs')
        config = {'repository_id':843231680,'environment_id':environment,'owner_id':owner,'main_revision':main}
        bundle, request = owner_request(package,handoff,review,config,nonce,upload,ready)
        print('Installing the future-release worker and verifying the held staging receipt.',flush=True)
        result = install_over_owner_login(transport,bundle,request,nonce,upload,ready,readonly,terminal)
    print('FRONTEND_ONE_TIME_SETUP='+json.dumps(result,sort_keys=True),flush=True)
    require(result.get('status') in ('installed','already-installed')
            and result.get('staged_receipt') == HELD and result.get('timer_active') is True
            and result.get('public_hosts_verified') == 4
            and isinstance(result.get('live_revision'),str) and re.fullmatch('[a-f0-9]{40}',result['live_revision']),
            'Leaseweb setup did not verify; GitHub approval stays disabled for a new setup')
    github.enable_approval(main,environment,owner)
    print('FRONTEND_APPROVAL_READY='+main,flush=True)
    return 0


def saved_github_login():
    """Use the owner's CLI login without exposing its credential."""
    gh = shutil.which('gh')
    require(gh, 'Install GitHub CLI with brew install gh before running setup')
    environment = os.environ.copy()
    for name in ('GH_TOKEN', 'GITHUB_TOKEN', 'GH_DEBUG', 'DEBUG'):
        environment.pop(name, None)
    command = [gh, 'auth', 'token', '--hostname', 'github.com', '--user', OWNER_LOGIN]
    lookup = {'env': environment, 'stdin': subprocess.DEVNULL,
              'capture_output': True, 'text': True, 'timeout': 20, 'check': False}
    result = subprocess.run(command, **lookup)
    if result.returncode != 0:
        print(f'Authorize GitHub CLI in your browser as {OWNER_LOGIN}.', flush=True)
        login = subprocess.run(
            [gh, 'auth', 'login', '--hostname', 'github.com', '--web',
             '--git-protocol', 'ssh', '--skip-ssh-key'],
            env=environment, timeout=600, check=False,
        )
        require(login.returncode == 0, 'GitHub CLI browser authorization did not complete')
        result = subprocess.run(command, **lookup)
    require(result.returncode == 0 and result.stdout.strip(),
            f'GitHub CLI could not find an authorized {OWNER_LOGIN} login')
    return result.stdout.strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
    operations = parser.add_mutually_exclusive_group(required=True)
    operations.add_argument('--reviewed-commit')
    operations.add_argument('--upgrade-protected-main',metavar='MERGED_REVISION')
    parser.add_argument('--check',action='store_true',help='Assemble the reviewed package locally')
    parser.add_argument('--wait-minutes',type=int,default=45,help='Time to wait for the protected merge')
    args = parser.parse_args()
    try:
        require(5 <= args.wait_minutes <= 120,'Choose a merge wait from 5 to 120 minutes')
        sys.path.insert(0,str(Path(__file__).resolve().parent))
        import approved_frontend_release as worker
        from approved_frontend_setup_github import GitHubSetup

        review = (upgrade_inputs(args.upgrade_protected_main) if args.upgrade_protected_main
                  else reviewed_inputs(args.reviewed_commit,worker))
        package, handoff, transport_type = verified_transport()
        if args.check:
            config = {'main_revision':review['revision']}
            if not review.get('upgrade'):
                config.update(repository_id=843231680,environment_id=1,owner_id=OWNER_ID)
            owner_request(package,handoff,review,config,'10'*16,'20'*16,'30'*16)
            print('FRONTEND_ONE_TIME_SETUP_INPUTS=verified-local')
            return 0
        terminal = sys.stdin
        require(sys.platform == 'darwin' and os.geteuid() != 0 and terminal.isatty()
                and os.ttyname(terminal.fileno()) != '/dev/tty','Run in Mac Terminal as the owner with its terminal attached')
        if review.get('upgrade'):
            os.environ['SSH_ASKPASS_REQUIRE'] = 'never'
            return upgrade_over_owner_login(review,package,handoff,transport_type(handoff),terminal)
        admin = saved_github_login()
        github = GitHubSetup(admin)
        readonly = getpass.getpass('GitHub read-only token for Leaseweb: ')
        require(admin != readonly and re.fullmatch('github_pat_[A-Za-z0-9_]{20,500}',readonly),
                'Provide a separate fine-grained read-only token for Leaseweb')
        os.environ['SSH_ASKPASS_REQUIRE'] = 'never'
        return setup(review,worker,github,worker.GitHub(readonly),package,handoff,
                     transport_type(handoff),readonly,terminal,wait=args.wait_minutes*60)
    except (Refused,RuntimeError) as error:
        print('Frontend setup stopped. '+str(error),file=sys.stderr,flush=True)
    except Exception as error:
        print('Frontend setup stopped. '+type(error).__name__,file=sys.stderr,flush=True)
    return 1


# The host token receiver is sent as reviewed source inside the owner request.


def receive_read_token(nonce, ready_nonce):
    """Read the GitHub credential in memory after the owner enters sudo."""
    import json
    import os
    import pwd
    import re
    import socket
    import stat
    import struct
    import sys
    import time

    refused = 'Leaseweb could not receive the read-only GitHub credential.'
    if (sys.platform != 'linux' or (os.geteuid(), os.getegid()) != (0, 0)
            or not re.fullmatch(r'[a-f0-9]{32}', nonce)
            or not re.fullmatch(r'[a-f0-9]{32}', ready_nonce)):
        raise RuntimeError(refused)
    directory = '/run/codex-frontend-credential-' + nonce
    address = directory + '/socket'
    try:
        run = os.stat('/run', follow_symlinks=False)
        uid = pwd.getpwnam('leaseadmin').pw_uid
        if not stat.S_ISDIR(run.st_mode) or (run.st_uid, run.st_gid) != (0, 0) or run.st_mode & 0o022 or uid <= 0:
            raise RuntimeError(refused)
        os.mkdir(directory, 0o700)
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
                listener.bind(address)
                os.chown(address, uid, 0, follow_symlinks=False)
                os.chmod(address, 0o600)
                listener.listen(1)
                listener.settimeout(45)
                os.chmod(directory, 0o711)
                print('CUTOVER_OBSERVATION=' + ready_nonce + ':' + json.dumps(
                    {'status':'ready-for-read-only-token','nonce':ready_nonce}), flush=True)
                peer, _ = listener.accept()
                with peer:
                    _, caller_uid, _ = struct.unpack('iII', peer.getsockopt(
                        socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('iII')))
                    if caller_uid != uid:
                        raise RuntimeError(refused)
                    deadline = time.monotonic() + 5
                    data = bytearray()
                    while len(data) < 513:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise RuntimeError(refused)
                        peer.settimeout(remaining)
                        block = peer.recv(513 - len(data))
                        if not block:
                            break
                        data.extend(block)
                    if not re.fullmatch(rb'[A-Za-z0-9_]{20,512}', data):
                        raise RuntimeError(refused)
                    peer.sendall(b'OK\n')
                    return data.decode('ascii')
        finally:
            try:
                os.unlink(address)
            except FileNotFoundError:
                pass
            os.rmdir(directory)
    except (KeyError, OSError, struct.error):
        raise RuntimeError(refused) from None


def send_read_token(transport, nonce, token):
    """Deliver the token through a separate non-PTY stream of the existing SSH master."""
    require(re.fullmatch(r'[a-f0-9]{32}', nonce) is not None, 'Invalid GitHub credential channel nonce.')
    require(re.fullmatch(r'[A-Za-z0-9_]{20,512}', token) is not None, 'Invalid read-only GitHub credential format.')
    code = r'''
import os,pwd,re,socket,stat,struct,sys
try:
    uid = pwd.getpwnam('leaseadmin').pw_uid
    valid = sys.platform == 'linux' and uid > 0 and (os.getuid(),os.geteuid()) == (uid,uid)
    if not valid or not re.fullmatch(r'[a-f0-9]{32}',sys.argv[1]):
        raise RuntimeError()
    directory = '/run/codex-frontend-credential-' + sys.argv[1]
    address = directory + '/socket'
    run = os.stat('/run',follow_symlinks=False)
    info = os.stat(directory,follow_symlinks=False)
    channel = os.stat(address,follow_symlinks=False)
    if (not stat.S_ISDIR(run.st_mode) or (run.st_uid,run.st_gid) != (0,0) or run.st_mode & 0o022
            or not stat.S_ISDIR(info.st_mode) or (info.st_uid,info.st_gid,stat.S_IMODE(info.st_mode)) != (0,0,0o711)
            or not stat.S_ISSOCK(channel.st_mode) or (channel.st_uid,channel.st_gid,stat.S_IMODE(channel.st_mode)) != (uid,0,0o600)):
        raise RuntimeError()
    data = sys.stdin.buffer.read(513)
    if not re.fullmatch(rb'[A-Za-z0-9_]{20,512}',data):
        raise RuntimeError()
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as peer:
        peer.settimeout(5)
        peer.connect(address)
        _, server_uid, server_gid = struct.unpack('iII',peer.getsockopt(
            socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize('iII')))
        if (server_uid,server_gid) != (0,0):
            raise RuntimeError()
        peer.sendall(data)
        peer.shutdown(socket.SHUT_WR)
        with peer.makefile('rb') as reply:
            if reply.read(4) != b'OK\n':
                raise RuntimeError()
    sys.stdout.buffer.write(b'OK\n')
except (KeyError,OSError,RuntimeError,struct.error):
    raise SystemExit(1) from None
'''
    command = shlex.join(['/usr/bin/python3','-I','-B','-c',code,nonce])
    flags = [flag for flag in transport.ssh if flag != '-tt'] + ['-T']
    result = subprocess.run([*flags,'leaseadmin@'+transport.stage.NEW_HOST,command],
                            input=token.encode('ascii'),capture_output=True,
                            env=transport.environment,timeout=15,check=False)
    require(result.returncode == 0 and result.stdout == b'OK\n',
            'Leaseweb did not acknowledge the read-only GitHub credential.')


if __name__ == '__main__':
    raise SystemExit(main())
