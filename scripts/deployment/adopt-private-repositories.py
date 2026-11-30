#!/usr/bin/env python3
"""Adopt the CI-reviewed repositories in the existing private VPS directories.

Run on the Mac. Git packaging is entirely local; no GitHub authentication is
used. The owner enters the VPS SSH/sudo passwords. Running services, private
settings, mounted directories and frontend recovery records are preserved.
"""

import argparse
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shlex
import stat
import sys
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parents[2]
DIRECTORY = Path(__file__).resolve().parent
REVIEW = ROOT / '.deploy/reviews/leaseweb-pass3-20261121'
PACKAGE = REVIEW / 'adoption'
INSTALLED = ROOT / '.deploy/releases/prepared-fb8dbe1be29b'
HOST = 'codex-christi@216.22.53.127'
MODULES = {'private_release_cleanup': 'cleanup-private-release.py',
           'private_install_probes': 'private_install_probes.py',
           'private_repository_adoption': 'private_repository_adoption.py'}
REVISIONS = {'frontend': 'b07c226f3166bb19d83121d5b53ba6abb1d193f7',
             'nginx': 'a29e36d4c389d07b2acb39b2d7f455fbf8a5047a',
             'edge': 'e4a6c1438eb0b2076cecb380be06692ab9ee0065'}
BRANCHES = {'frontend': 'review/leaseweb', 'nginx': 'review/leaseweb', 'edge': 'main'}
ORIGINS = {'frontend': 'https://github.com/Codex-Christi/codex_christi_frontend.git',
           'nginx': 'https://github.com/Codex-Christi/codex-nginx.git', 'edge': None}
MAX_PACKAGE = 400 * 1024 * 1024


RECEIVE = r'''
import hashlib,json,os,pathlib,pwd,re,stat,sys,time
token,total,expected=sys.argv[1:]
if not re.fullmatch(r'[a-f0-9]{12}',token) or not total.isdecimal() or not re.fullmatch(r'[a-f0-9]{64}',expected):
    raise SystemExit('Invalid repository transfer identity.')
total=int(total)
if not 1<=total<=400*1024*1024:raise SystemExit('Repository package exceeds its bound.')
owner=pwd.getpwuid(os.geteuid())
if owner.pw_name!='codex-christi' or owner.pw_dir!='/home/codex-christi':raise SystemExit('Unexpected transfer account.')
os.umask(0o077)
base=pathlib.Path(owner.pw_dir)/'backups'
for path in (base,*base.parents):
    if path.is_symlink() or not path.is_dir():raise SystemExit('Private backup path is redirected.')
folder=base/('repository-adoption-'+token)
if not folder.exists():folder.mkdir(mode=0o700)
info=folder.lstat()
if not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode)!=0o700 or info.st_uid!=os.geteuid():
    raise SystemExit('Unexpected repository checkpoint ownership.')
target=folder/'repositories.tar.gz'
if target.exists():
    fd=os.open(target,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,'rb') as old:
        detail=os.fstat(old.fileno())
        if not stat.S_ISREG(detail.st_mode) or detail.st_nlink!=1 or detail.st_size!=total:
            raise SystemExit('An unexpected repository package file was preserved.')
        previous=hashlib.file_digest(old,'sha256').hexdigest()
    if previous!=expected:
        raise SystemExit('A different repository package already exists; it was preserved.')
    output=None
else:
    partial=folder/'repositories.tar.gz.partial'
    fd=os.open(partial,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    output=os.fdopen(fd,'wb')
print('Receiving the reviewed source and Git metadata...',file=sys.stderr,flush=True)
received=0;checksum=hashlib.sha256();last=time.monotonic()
try:
    while chunk:=sys.stdin.buffer.read(min(1024*1024,total-received+1)):
        received+=len(chunk)
        if received>total:raise SystemExit('Repository package is longer than expected.')
        checksum.update(chunk)
        if output:output.write(chunk)
        if time.monotonic()-last>=15:
            print('Repository transfer: '+str(received//(1024*1024))+' MiB received',file=sys.stderr,flush=True);last=time.monotonic()
    if received!=total or checksum.hexdigest()!=expected:raise SystemExit('Repository transfer checksum differs; received files were retained.')
    if output:
        output.flush();os.fsync(output.fileno());output.close();output=None
        os.link(partial,target);partial.unlink()
finally:
    if output:output.close()
print('REPOSITORIES_RECEIVED='+json.dumps({'token':token,'bytes':received,'sha256':expected,'directory':str(folder)},sort_keys=True),flush=True)
'''


APPLY = r'''
import hashlib,json,os,pathlib,pwd,re,stat,sys,tarfile,traceback,types
token,expected=sys.argv[1:]
if os.geteuid()!=0 or not re.fullmatch(r'[a-f0-9]{12}',token) or not re.fullmatch(r'[a-f0-9]{64}',expected):
    raise SystemExit('Invalid privileged adoption request.')
owner=pwd.getpwnam('codex-christi');folder=pathlib.Path('/home/codex-christi/backups')/('repository-adoption-'+token)
for path in (folder,*folder.parents):
    if path.is_symlink() or not path.is_dir():raise SystemExit('Repository checkpoint path is redirected.')
info=folder.stat()
if info.st_uid!=owner.pw_uid or stat.S_IMODE(info.st_mode)!=0o700:raise SystemExit('Repository checkpoint ownership differs.')
fd=os.open(folder/'repositories.tar.gz',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
with os.fdopen(fd,'rb') as source:
    detail=os.fstat(source.fileno())
    if not stat.S_ISREG(detail.st_mode) or detail.st_nlink!=1 or not 1<=detail.st_size<=400*1024*1024:
        raise SystemExit('Invalid repository package file.')
    if hashlib.file_digest(source,'sha256').hexdigest()!=expected:raise SystemExit('Repository package checksum differs.')
    source.seek(0)
    allowed={'payload.json','private_release_cleanup.py','private_install_probes.py','private_repository_adoption.py'}
    allowed|={role+'-'+kind+'.tar' for role in ('frontend','nginx','edge') for kind in ('source','git')}
    seen=set();total=0
    with tarfile.open(fileobj=source,mode='r:gz') as archive:
        for member in archive:
            if not member.isfile() or member.name not in allowed or member.name in seen or not 0<=member.size<=256*1024*1024:
                raise SystemExit('Unexpected repository package entry.')
            total+=member.size
            if total>400*1024*1024:raise SystemExit('Unpacked repository package exceeds its bound.')
            data=archive.extractfile(member).read(member.size+1)
            if len(data)!=member.size:raise SystemExit('Truncated repository package member.')
            path=folder/member.name
            if path.exists():
                oldfd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
                with os.fdopen(oldfd,'rb') as old:
                    info=os.fstat(old.fileno())
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or old.read(member.size+1)!=data:
                        raise SystemExit('A retained package file differs; it was preserved.')
            else:
                newfd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
                with os.fdopen(newfd,'wb') as output:
                    os.fchown(output.fileno(),owner.pw_uid,owner.pw_gid);output.write(data)
            seen.add(member.name)
    if seen!=allowed:raise SystemExit('Repository package is incomplete.')
try:
    for name in ('private_release_cleanup','private_install_probes','private_repository_adoption'):
        module=types.ModuleType(name);module.__file__=str(folder/(name+'.py'));sys.modules[name]=module
        exec(compile((folder/(name+'.py')).read_bytes(),module.__file__,'exec'),module.__dict__)
    payload=json.loads((folder/'payload.json').read_bytes())
    if payload.get('adoption_token')!=token:raise ValueError('adoption-token')
    report=sys.modules['private_repository_adoption'].run(payload,folder)
    print('PRIVATE_REPOSITORY_ADOPTION='+json.dumps(report,sort_keys=True,separators=(',',':')),flush=True)
except BaseException as error:
    log=folder/'adoption-error.log'
    descriptor=os.open(log,os.O_WRONLY|os.O_CREAT|os.O_APPEND|os.O_NOFOLLOW,0o600)
    with os.fdopen(descriptor,'a') as output:
        os.fchown(output.fileno(),owner.pw_uid,owner.pw_gid);traceback.print_exc(file=output)
    safe=type(error).__name__ in {'AdoptionError','CleanupError','ProbeError'}
    print('Repository adoption stopped: '+(str(error) if safe else type(error).__name__),file=sys.stderr,flush=True)
    print('Private diagnostic log: '+str(log),file=sys.stderr,flush=True)
    raise SystemExit(1)
'''


class PreparationError(RuntimeError):
    pass


def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, DIRECTORY / filename)
    result = importlib.util.module_from_spec(spec)
    sys.modules[name] = result
    spec.loader.exec_module(result)
    return result


def read(path, limit=2_000_000):
    path = Path(path)
    if any(part.is_symlink() for part in (path, *path.parents)):
        raise PreparationError('A local adoption input is redirected.')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise PreparationError('A local adoption input exceeds its bound or has an unsupported type.')
        data = stream.read(limit + 1)
        def identity(value):
            return (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns,
                    value.st_ctime_ns, value.st_uid, value.st_gid, value.st_mode, value.st_nlink)
        if (len(data) > limit or identity(info) != identity(os.fstat(stream.fileno()))
                or identity(info) != identity(path.lstat())):
            raise PreparationError('A local adoption input changed while being read.')
    return data


def file_hash(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_PACKAGE:
            raise PreparationError('A local package file has an unsupported type or size.')
        return hashlib.file_digest(source, 'sha256').hexdigest()


def private_json(path, value):
    data = (json.dumps(value, indent=2, sort_keys=True) + '\n').encode()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as output:
        output.write(data)


def add_bytes(archive, name, data):
    info = tarfile.TarInfo(name)
    info.size, info.mode = len(data), 0o600
    archive.addfile(info, io.BytesIO(data))


def metadata_records(path, item):
    expected = {'.git/' + name for name in item['git_metadata_files']}
    files, seen = [], set()
    directories = {'.git', '.git/objects', '.git/objects/pack', '.git/refs', '.git/refs/heads'}
    with tarfile.open(path, 'r:') as archive:
        for member in archive:
            if member.isdir() and member.name.rstrip('/') in directories:
                continue
            if not member.isfile() or member.name not in expected or member.name in seen:
                raise PreparationError('The Git metadata archive differs from its reviewed file list.')
            data = archive.extractfile(member).read()
            files.append({'path': member.name, 'bytes': len(data),
                          'sha256': hashlib.sha256(data).hexdigest()})
            seen.add(member.name)
    if seen != expected:
        raise PreparationError('The Git metadata archive is missing reviewed files.')
    return files


def prepare():
    snapshot = module('adoption_repository_snapshot', 'repository_snapshot.py')
    sources = {name: read(DIRECTORY / filename, 200_000) for name, filename in MODULES.items()}
    source_hashes = {name: hashlib.sha256(data).hexdigest() for name, data in sources.items()}
    for name, source in sources.items():
        compile(source, name + '.py', 'exec')
    compile(RECEIVE, '<repository-receiver>', 'exec')
    compile(APPLY, '<repository-adoption-bootstrap>', 'exec')
    state = json.loads(read(REVIEW / 'review-state.json'))
    for role, revision in REVISIONS.items():
        if state[role]['review_commit'] != revision or state[role]['branch'] != BRANCHES[role]:
            raise PreparationError('A reviewed repository revision or branch changed.')
    if state.get('github_actions_run') != 'Verification and container-build passed; release skipped.':
        raise PreparationError('The reviewed frontend CI result is not the expected successful run.')
    release = json.loads(read(INSTALLED / 'release.json'))
    installation = json.loads(read(INSTALLED / 'installation-confirmation.json'))
    if (release.get('prepared_token') != 'fb8dbe1be29b' or installation.get('status') != 'ready'
            or release.get('source_package_sha256') != installation.get('source_package_sha256')):
        raise PreparationError('The retained successful installation identity differs.')
    if PACKAGE.exists():
        value = json.loads(read(PACKAGE / 'adoption.json'))
        archive = PACKAGE / 'repositories.tar.gz'
        if (value.get('source_hashes') != source_hashes or value.get('revisions') != REVISIONS
                or archive.is_symlink() or not archive.is_file()
                or archive.stat().st_size != value['archive_bytes'] or file_hash(archive) != value['archive_sha256']):
            raise PreparationError('The existing adoption package differs; preserve it for review before rebuilding.')
        return value
    PACKAGE.mkdir(mode=0o700)
    token = os.urandom(6).hex()
    payload = {'schema': 1, 'operation': 'adopt-private-repositories', 'adoption_token': token,
               'installation': {'token': installation['token'],
                    'source_package_sha256': installation['source_package_sha256'],
                    'containers': installation['checks']['containers']},
               'installed_hashes': release['input_manifest']['files'], 'repositories': {}}
    try:
        with tempfile.TemporaryDirectory(prefix='repository-packaging-', dir=PACKAGE) as temp:
            temporary = Path(temp)
            paths = {}
            for role, revision in REVISIONS.items():
                print('Packaging the reviewed ' + role + ' repository...', flush=True)
                directory = temporary / role
                item = snapshot.create_snapshot(REVIEW / role, revision, BRANCHES[role], directory,
                                                remote_url=ORIGINS[role])
                if (item['source']['filename'] != 'source.tar'
                        or item['git_metadata']['filename'] != 'git-metadata.tar'):
                    raise PreparationError('The snapshot artifact names differ from the adoption format.')
                files = metadata_records(directory / item['git_metadata']['filename'], item)
                payload['repositories'][role] = {'revision': revision, 'branch': BRANCHES[role],
                    'source_archive': item['source'], 'git_archive': item['git_metadata'],
                    'files': item['files'], 'git_files': files}
                paths[role + '-source.tar'] = directory / item['source']['filename']
                paths[role + '-git.tar'] = directory / item['git_metadata']['filename']
            archive_path = PACKAGE / 'repositories.tar.gz'
            with tarfile.open(archive_path, 'w:gz', compresslevel=3) as archive:
                add_bytes(archive, 'payload.json', json.dumps(payload, sort_keys=True).encode())
                for name, source in sources.items():
                    add_bytes(archive, name + '.py', source)
                for name, path in paths.items():
                    archive.add(path, arcname=name, recursive=False)
            archive_path.chmod(0o600)
        if archive_path.stat().st_size > MAX_PACKAGE:
            raise PreparationError('The adoption package exceeds its size bound.')
        value = {'schema': 1, 'adoption_token': token, 'revisions': REVISIONS,
                 'archive_bytes': archive_path.stat().st_size, 'archive_sha256': file_hash(archive_path),
                 'source_hashes': source_hashes,
                 'remote_directory': '/home/codex-christi/backups/repository-adoption-' + token,
                 'status': 'prepared', 'services_changed': False, 'github_credentials_used': False}
        private_json(PACKAGE / 'adoption.json', value)
        return value
    except BaseException:
        # Keep any incomplete package for bounded diagnosis; never alter source repositories.
        raise


def ssh_command(mode, value):
    if mode not in {'receive', 'apply'}:
        raise PreparationError('Choose a supported repository transport operation.')
    args = [value['adoption_token']]
    if mode == 'receive':
        args += [str(value['archive_bytes']), value['archive_sha256']]
    else:
        args += [value['archive_sha256']]
    source = RECEIVE if mode == 'receive' else APPLY
    command = 'python3 -u -c ' + shlex.quote(source) + ' ' + ' '.join(shlex.quote(arg) for arg in args)
    if mode == 'apply':
        command = "printf '%s\\n' 'SSH connected; requesting sudo for repository adoption.' && sudo -k && sudo timeout --foreground 900s " + command
    return ['ssh', '-S', 'none', '-o', 'ControlMaster=no', '-o', 'ControlPersist=no',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'PubkeyAuthentication=no',
            '-o', 'PasswordAuthentication=yes', '-o', 'PreferredAuthentications=password',
            '-o', 'NumberOfPasswordPrompts=2', '-o', 'ConnectTimeout=15',
            '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
            '-T' if mode == 'receive' else '-tt', HOST, command]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Prepare and verify the local package only; no SSH or Docker')
    args = parser.parse_args()
    try:
        value = prepare()
        if args.check:
            print('Repository adoption package=OK; revisions=3; archive=' + str(value['archive_bytes'] // (1024 * 1024)) + ' MiB')
            print('No SSH, Docker, GitHub credentials or VPS changes were used.')
            return
        if sys.platform != 'darwin' or os.geteuid() == 0:
            raise PreparationError('Run this command on your Mac as your normal user.')
        if (PACKAGE / 'completed.json').exists():
            raise PreparationError('This package has a completed adoption record; inspect it before another operation.')
        transport = module('repository_adoption_transport', 'build-private-release.py')
        received = PACKAGE / 'received.json'
        with open('/dev/tty', 'rb', buffering=0) as terminal:
            if not received.exists():
                print('Sending reviewed repositories; enter your VPS SSH password. Progress starts after login.', flush=True)
                log = PACKAGE / ('receive-' + os.urandom(4).hex() + '.log')
                with (PACKAGE / 'repositories.tar.gz').open('rb') as incoming, log.open('xb') as output:
                    os.fchmod(output.fileno(), 0o600)
                    result = transport.run_interactive_ssh(ssh_command('receive', value), terminal,
                        transport.qa.clean_environment(), 'Repository package transfer', timeout=600,
                        stdout=output, input_stream=incoming)
                if result.returncode:
                    raise PreparationError('The repository transfer stopped; its existing files were retained.')
                lines = [line.split('=', 1)[1] for line in read(log).decode().splitlines()
                         if line.startswith('REPOSITORIES_RECEIVED=')]
                if len(lines) != 1:
                    raise PreparationError('The repository transfer confirmation is missing.')
                confirmation = json.loads(lines[0])
                if confirmation != {'token': value['adoption_token'], 'bytes': value['archive_bytes'],
                                    'sha256': value['archive_sha256'], 'directory': value['remote_directory']}:
                    raise PreparationError('The received repository package identity differs.')
                private_json(received, confirmation)
            print('Adopting repositories privately; enter the VPS SSH password, then its sudo password.', flush=True)
            result = transport.run_interactive_ssh(ssh_command('apply', value), terminal,
                transport.qa.clean_environment(), 'Private repository adoption', timeout=1020)
            if result.returncode:
                raise PreparationError('Repository adoption did not complete; keep its printed checkpoint and diagnostic.')
        private_json(PACKAGE / 'completed.json', {'status': 'command-completed',
                     'remote_receipt': value['remote_directory'] + '/adoption-report.json'})
        print('Private repository adoption command completed. The VPS receipt records its checks.')
    except KeyboardInterrupt:
        print('Repository adoption interrupted; keep the checkpoint for review.', file=sys.stderr)
        raise SystemExit(130)
    except Exception as error:
        safe = isinstance(error, PreparationError) or type(error).__name__ == 'SnapshotError'
        print('Repository adoption stopped: ' + (str(error) if safe else type(error).__name__), file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
