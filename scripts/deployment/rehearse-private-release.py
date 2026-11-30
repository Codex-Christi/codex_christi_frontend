#!/usr/bin/env python3
"""Build and rehearse the reviewed frontend release on the private VPS.

Run on the Mac. The owner enters the VPS SSH and sudo passwords. The payload
contains reviewed code and a local Git bundle; no GitHub login is used.
"""

import argparse
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
import zlib


ROOT = Path(__file__).resolve().parents[2]
DIRECTORY = Path(__file__).resolve().parent
REVIEW = ROOT / '.deploy/reviews/leaseweb-pass3-20261121'
PACKAGE = REVIEW / 'rehearsal'
REVISION = 'fbdb28f6c71e6b4830e5b4630e33728c29ed95f1'
PARENT = 'b07c226f3166bb19d83121d5b53ba6abb1d193f7'
ADOPTION_TOKEN = '5a07e97a1b41'
RESUME_TOKEN = '903306d893a3'
HOST = 'codex-christi@216.22.53.127'
MODULES = {'private_release_cleanup': 'cleanup-private-release.py',
           'private_install_probes': 'private_install_probes.py',
           'private_release_rehearsal': 'private_release_rehearsal.py'}
MAX_ENCODED = 120_000
MAX_DECODED = 1_000_000


BOOTSTRAP = r'''
import base64,hashlib,json,os,pathlib,pwd,re,stat,sys,traceback,types,zlib
def refuse(message):raise SystemExit(message)
if os.geteuid()!=0 or len(sys.argv)!=2:refuse('Run the private rehearsal through the owner sudo command.')
encoded=sys.argv[1]
if not 1<=len(encoded)<=120000:refuse('The rehearsal payload exceeds its bound.')
try:
    decoder=zlib.decompressobj()
    raw=decoder.decompress(base64.b64decode(encoded,validate=True),1000001)
    if len(raw)>1000000 or not decoder.eof or decoder.unused_data or decoder.unconsumed_tail:
        refuse('The rehearsal payload has an invalid compressed representation.')
    def unique(pairs):
        result={}
        for key,value in pairs:
            if key in result:refuse('The rehearsal payload contains duplicate fields.')
            result[key]=value
        return result
    payload=json.loads(raw,object_pairs_hook=unique)
except (ValueError,TypeError,zlib.error):refuse('The rehearsal payload is not valid data.')
if not isinstance(payload,dict) or set(payload)!={'schema','request','modules','bundle'} or payload['schema']!=1:
    refuse('The rehearsal payload has an unsupported structure.')
request=payload['request']
fields={'schema','operation','token','revision','parent','adoption_token','bundle_bytes','bundle_sha256'}
resuming=isinstance(request,dict) and request.get('operation')=='private-release-rehearsal-resume'
if resuming:fields.add('resume_token')
if (not isinstance(request,dict) or set(request)!=fields or request['schema']!=1
    or not isinstance(request['operation'],str)
    or request['operation'] not in {'private-release-rehearsal','private-release-rehearsal-resume'}
    or request['revision']!='fbdb28f6c71e6b4830e5b4630e33728c29ed95f1'
    or request['parent']!='b07c226f3166bb19d83121d5b53ba6abb1d193f7'
    or request['adoption_token']!='5a07e97a1b41'
    or not isinstance(request['token'],str) or not re.fullmatch(r'[a-f0-9]{12}',request['token'])
    or (resuming and (request['resume_token']!='903306d893a3' or request['token']==request['resume_token']))):
    refuse('The rehearsal request differs from the reviewed release.')
names=('private_release_cleanup','private_install_probes','private_release_rehearsal')
if not isinstance(payload['modules'],dict) or set(payload['modules'])!=set(names):
    refuse('The rehearsal helper list differs.')
files={}
for name in names:
    item=payload['modules'][name]
    if (not isinstance(item,dict) or set(item)!={'source','sha256'}
        or not isinstance(item['source'],str) or not isinstance(item['sha256'],str)):
        refuse('A rehearsal helper has an invalid representation.')
    data=item['source'].encode('utf-8')
    if not 1<=len(data)<=200000 or hashlib.sha256(data).hexdigest()!=item['sha256']:
        refuse('A rehearsal helper checksum differs.')
    try:compile(data,name+'.py','exec')
    except (ValueError,SyntaxError):refuse('A rehearsal helper could not compile.')
    files[name+'.py']=data
item=payload['bundle']
if not isinstance(item,dict) or set(item)!={'data','bytes','sha256'}:
    refuse('The rehearsal Git bundle has an invalid representation.')
try:data=base64.b64decode(item['data'],validate=True)
except (ValueError,TypeError):refuse('The rehearsal Git bundle is not valid data.')
if (not 1<=len(data)<=100000 or type(item['bytes']) is not int or len(data)!=item['bytes']
    or hashlib.sha256(data).hexdigest()!=item['sha256']
    or request['bundle_bytes']!=item['bytes'] or request['bundle_sha256']!=item['sha256']):
    refuse('The rehearsal Git bundle checksum or size differs.')
files['frontend-revision-env.bundle']=data
files['request.json']=(json.dumps(request,sort_keys=True,indent=2)+'\n').encode()
owner=pwd.getpwnam('codex-christi')
if owner.pw_name!='codex-christi' or owner.pw_dir!='/home/codex-christi':
    refuse('The project account home differs.')
os.umask(0o077)
base=pathlib.Path('/home/codex-christi/backups')
for path in (base,*base.parents):
    info=path.lstat()
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        refuse('The private backup path is redirected.')
folder=base/('frontend-release-rehearsal-'+request['token'])
if not os.path.lexists(folder):
    folder.mkdir(mode=0o700);os.chown(folder,owner.pw_uid,owner.pw_gid)
info=folder.lstat()
if not stat.S_ISDIR(info.st_mode) or info.st_uid!=owner.pw_uid or stat.S_IMODE(info.st_mode)!=0o700:
    refuse('The rehearsal checkpoint has unexpected ownership or permissions.')
def read_existing(path,limit):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,'rb') as source:
        before=os.fstat(source.fileno())
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink!=1 or before.st_size>limit
            or before.st_uid!=owner.pw_uid or stat.S_IMODE(before.st_mode)!=0o600):
            refuse('A retained rehearsal file has an unsupported type or metadata.')
        data=source.read(limit+1)
        def identity(value):return (value.st_dev,value.st_ino,value.st_mode,value.st_uid,value.st_gid,value.st_size,value.st_mtime_ns,value.st_ctime_ns,value.st_nlink)
        if len(data)>limit or identity(before)!=identity(os.fstat(source.fileno())) or identity(before)!=identity(path.lstat()):
            refuse('A retained rehearsal file changed during inspection.')
        return data
for name,data in files.items():
    path=folder/name
    if os.path.lexists(path) and read_existing(path,len(data))!=data:
        refuse('A retained rehearsal input differs; it was preserved.')
if os.path.lexists(folder/'rehearsal-report.json'):
    refuse('This rehearsal already has a receipt; inspect it before another operation.')
for name,data in files.items():
    path=folder/name
    if not os.path.lexists(path):
        fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
        with os.fdopen(fd,'wb') as output:
            os.fchown(output.fileno(),owner.pw_uid,owner.pw_gid)
            output.write(data);output.flush();os.fsync(output.fileno())
try:
    for name in names:
        module=types.ModuleType(name);module.__file__=str(folder/(name+'.py'));sys.modules[name]=module
        exec(compile(files[name+'.py'],module.__file__,'exec'),module.__dict__)
    report=sys.modules['private_release_rehearsal'].run(request,folder)
    print('PRIVATE_RELEASE_REHEARSAL='+json.dumps(report,sort_keys=True,separators=(',',':')),flush=True)
except BaseException as error:
    log=folder/'rehearsal-error.log'
    fd=os.open(log,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'w') as output:
        os.fchown(output.fileno(),owner.pw_uid,owner.pw_gid);traceback.print_exc(file=output)
    safe=type(error).__name__ in {'RehearsalError','ProbeError','CleanupError'}
    print('Private release rehearsal stopped: '+(str(error) if safe else type(error).__name__),file=sys.stderr,flush=True)
    print('Private diagnostic log: '+str(log),file=sys.stderr,flush=True)
    raise SystemExit(1)
'''


DIAGNOSTIC = r'''
import json,os,pathlib,pwd,re,stat,subprocess,sys
def refuse(message):raise SystemExit(message)
if os.geteuid()!=0 or len(sys.argv)!=2 or not re.fullmatch(r'[a-f0-9]{12}',sys.argv[1]):
    refuse('Use the owner command for the bounded private rehearsal diagnostic.')
token=sys.argv[1]
owner=pwd.getpwnam('codex-christi')
home=pathlib.Path('/home/codex-christi')
if owner.pw_name!='codex-christi' or owner.pw_dir!=str(home):refuse('The project account home differs.')
folder=home/'backups'/('frontend-release-rehearsal-'+token)
frontend=home/'codexchristi'
def directories(path):
    for part in (path,*path.parents):
        info=part.lstat()
        if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
            raise ValueError('redirected-directory')
try:
    directories(folder)
    detail=folder.stat()
    if detail.st_uid!=owner.pw_uid or stat.S_IMODE(detail.st_mode)!=0o700:raise ValueError('checkpoint-metadata')
except (OSError,ValueError):refuse('The private rehearsal checkpoint is unavailable or redirected.')
def identity(info):
    return (info.st_dev,info.st_ino,info.st_mode,info.st_uid,info.st_gid,info.st_size,info.st_mtime_ns,info.st_ctime_ns,info.st_nlink)
def file(path,limit=2000000,contents=True):
    try:
        directories(path.parent)
        info=path.lstat()
        if stat.S_ISLNK(info.st_mode):return None,{'status':'redirected'}
        if stat.S_ISDIR(info.st_mode):return None,{'status':'directory'}
        if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1:return None,{'status':'not-regular'}
        result={'status':'file','bytes':info.st_size}
        if info.st_uid not in {0,owner.pw_uid} or stat.S_IMODE(info.st_mode)&0o077:
            return None,{'status':'unexpected-permissions','bytes':info.st_size}
        if not contents:return None,result
        if info.st_size>limit:return None,{'status':'too-large','bytes':info.st_size}
        fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
        with os.fdopen(fd,'rb') as source:
            before=os.fstat(source.fileno())
            if identity(before)!=identity(info):return None,{'status':'changed'}
            data=source.read(limit+1)
            if len(data)>limit or identity(before)!=identity(os.fstat(source.fileno())) or identity(before)!=identity(path.lstat()):
                return None,{'status':'changed'}
        return data,result
    except FileNotFoundError:return None,{'status':'missing'}
    except (OSError,ValueError):return None,{'status':'unavailable'}
def object_file(path):
    data,metadata=file(path)
    if data is None:return {},metadata
    try:
        value=json.loads(data)
        if not isinstance(value,dict):raise ValueError('not-object')
        return value,metadata
    except (ValueError,UnicodeError):return {},{'status':'invalid-json','bytes':len(data)}
def revision(value):return value if isinstance(value,str) and re.fullmatch(r'[a-f0-9]{40}',value) else None
def image_id(value):return value if isinstance(value,str) and re.fullmatch(r'sha256:[a-f0-9]{64}',value) else None
def checkpoint(value):
    if isinstance(value,str) and re.fullmatch(re.escape(str(frontend/'.deploy/checkpoints'))+r'/release-[A-Za-z0-9]{8}',value):
        return pathlib.Path(value)
    return None
def probe(value):
    if not isinstance(value,dict):return None
    result={}
    if value.get('status')=='private-integration-ready':result['status']='private-integration-ready'
    selected=revision(value.get('source_revision'))
    if selected:result['source_revision']=selected
    for key in ('frontend_readiness','direct_nginx_https','caddy_loopback_https','django_product_get','bundled_image_webp'):
        if type(value.get(key)) is bool:result[key]=value[key]
    return result
known=(
 'Checking immutable image identities, repository configuration and current service ownership...',
 'Checking compiled public settings against runtime payment settings offline...',
 'Checking the existing Neon databases and SQLite catalog read-only...',
 'Replacing the frontend and waiting for application readiness...',
 'Refreshing Nginx upstreams and checking both HTTPS routes...',
 'Readiness or proxy checks failed; recovering the previous frontend image.',
 'Previous frontend release recovered.',
 'Automatic frontend recovery did not pass; inspect the private checkpoint before any further deployment.',
 'Proxy configuration verification failed; no environment values were printed.',
 'Proxy configuration and image pins=OK',
 'Private HTTPS release checks failed; no response bodies or credentials were printed.',
 'Nginx graceful reload and private HTTPS release checks=OK',
 'Release public settings=OK; runtime payment configuration=matched',
 'Release settings check failed; compiled public settings and runtime payment configuration must match.',
 'Datastore catalog=OK; access=read-only',
 'Datastore admin=OK; access=read-only',
 'Datastore paypal=OK; access=read-only',
 'Datastore fulfillment=OK; access=read-only',
 'Production datastores=OK; schema changes=none',
 'Production datastore check failed at configuration; existing databases unchanged.',
 'Production datastore check failed at catalog; existing databases unchanged.',
 'Production datastore check failed at admin; existing databases unchanged.',
 'Production datastore check failed at paypal; existing databases unchanged.',
 'Production datastore check failed at fulfillment; existing databases unchanged.',
 'Deployment directory is not the frontend repository root.',
 'The shared project release lock must be an absolute regular-file path.',
 'Another Codex Christi frontend or proxy release holds the shared project lock.',
 'Frontend repository has uncommitted files; refusing deployment.',
 'The private runtime environment is missing or is a symlink.',
 'The repository-owned proxy reload/check script is unavailable.',
 'Inherited deployment lock does not belong to this repository.',
 'Another frontend deployment holds the deployment lock.',
 'Rollback checkpoint must belong to this frontend repository.',
 'Rollback checkpoint is incomplete.',
 'Rollback identifiers are invalid.',
 'DEPLOY_REVISION must be the complete verified commit SHA.',
 'The checkout does not match the verified release.',
 'Invalid release revision.',
 'DEPLOY_IMAGE must be an exact local Docker image ID.',
 'DATASTORE_CHECK_IMAGE must be an exact local Docker image ID.',
 'Rollback runtime environment is missing.',
 'The deployment account cannot access Docker unattended; configure the approved deployment mechanism first.',
 'Runtime image identity, platform or revision does not match this release.',
 'Datastore-check image identity, platform or revision does not match this release.',
 'Runtime APP_REVISION is inconsistent with its image label.',
 'Frontend Compose validation failed.',
 'No existing repository-owned frontend release is running; complete the private initial deployment first.',
 'Frontend container ownership mismatch.',
 'Frontend service ownership mismatch.',
 'Current frontend is not running; investigate before replacing it.',
 'Current frontend is not healthy; investigate before replacing it.',
 'The current frontend image lacks valid recovery identifiers.',
 'The initial frontend release manifest is missing; complete the private setup before enabling normal deployments.',
 'The current release manifest is invalid.',
 'The current release manifest does not match the running image.',
 'The release-settings-check service is missing for this manifest-capable image.',
 'The one-off release-settings-check container name is already in use.',
 'The candidate image does not support the required release-settings check.',
 'A legacy rollback image cannot use a manifest-capable Compose configuration.',
 'Using the recorded rollback image and runtime settings; retaining legacy compatibility.',
 'The one-off datastore-check container name is already in use.',
 'The replacement frontend did not become ready.',
 'The running application reports the wrong revision.',
 'The running application uses the wrong image.')
patterns={
 'permissions':r'Permission denied|Operation not permitted|\bEACCES\b',
 'missing-image':r'No such image|image .* not found',
 'missing-container':r'No such container|No such object',
 'missing-network':r'network .* not found|No such network',
 'native-library':r'ERR_DLOPEN_FAILED|Error loading shared library|GLIBC_[0-9]|invalid ELF header|Cannot find module',
 'readiness':r'unhealthy|did not become ready|healthcheck failed|dependency failed to start',
 'settings-mismatch':r'Release settings check failed',
 'database-preflight':r'Datastore preflight failed|datastore check failed|database is locked|read-only transaction|relation .* does not exist',
 'upstream-dns':r'host not found in upstream|could not resolve|Name or service not known|Temporary failure in name resolution',
 'tls':r'certificate verify failed|CERT_[A-Z_]+|unknown authority|TLS handshake|SSL.*error',
 'oci-runtime':r'OCI runtime create failed|runc create failed|failed to create task|exec format error',
 'compose-interpolation':r'required variable .* missing a value|variable .* is not set|invalid interpolation|env file .* not found',
 'lock-contention':r'Another .*lock|Resource temporarily unavailable|would block',
 'git-ownership':r'dubious ownership',
 'timeout':r'timed out|time limit|context deadline exceeded|TimeoutExpired'}
exception_names={'RehearsalError','ProbeError','CleanupError','TimeoutExpired','CalledProcessError','OSError',
 'FileNotFoundError','PermissionError','JSONDecodeError','ValueError','KeyError','RuntimeError','TypeError',
 'PrismaClientInitializationError','PrismaClientKnownRequestError','PrismaClientValidationError',
 'OperationalError','DatabaseError','ProgrammingError','IntegrityError'}
def log_summary(path):
    data,metadata=file(path)
    result={'file':metadata,'known_messages':[],'error_categories':[],'exception_types':[],'frames':[]}
    if data is None:return result,None
    text=data.decode('utf-8',errors='replace')
    lines=text.splitlines()
    result['known_messages']=[line for line in lines if line in known][-80:]
    result['error_categories']=[name for name,pattern in patterns.items() if re.search(pattern,text,re.IGNORECASE)]
    result['exception_types']=sorted(name for name in exception_names if re.search(r'\b'+name+r'\b',text))
    allowed=r'(production\.sh|reload\.sh|verify-configuration\.py|smoke\.py|private_release_rehearsal\.py)'
    frames=set()
    for line in lines:
        match=re.search(r'\bFile "(?:[^"\r\n]*/)?'+allowed+r'", line ([0-9]{1,6})(?:,|$)',line)
        if match is None:match=re.search(r'(?:^|[/\s])'+allowed+r': line ([0-9]{1,6}):',line)
        if match:frames.add((match[1],int(match[2])))
    result['frames']=[{'file':name,'line':number} for name,number in sorted(frames)[:30]]
    return result,text
journal,journal_file=object_file(folder/'rehearsal-report.json')
result={'status':'diagnostic-only','token':token,'checkpoint':str(folder),'files_changed':False,
        'services_changed':False,'database_queries_run':False,'journal_file':journal_file}
statuses={'preparing','building','built','forward','rollback','redeploy','rehearsed','stopped',
 'stopped-original-release-ready','stopped-recovery-needs-review'}
safe_journal={'status':journal.get('status') if isinstance(journal.get('status'),str) and journal['status'] in statuses else 'unrecognized'}
for key in ('source_revision','previous_revision','final_revision'):
    value=revision(journal.get(key))
    if value:safe_journal[key]=value
for key in ('backend_changed','proxy_containers_replaced','public_traffic_changed','database_migrations_run',
            'github_credentials_used','frontend_replaced','temporary_build_inputs_removed'):
    if type(journal.get(key)) is bool:safe_journal[key]=journal[key]
phases=journal.get('phases') if isinstance(journal.get('phases'),dict) else {}
safe_journal['phases']={}
for name in ('baseline','forward','rollback','redeploy'):
    item=phases.get(name)
    if isinstance(item,dict):
        checks=probe(item.get('checks',item))
        if checks:safe_journal['phases'][name]=checks
safe_journal['completed_phases']=[name for name in ('baseline','forward','rollback','redeploy')
    if safe_journal['phases'].get(name,{}).get('status')=='private-integration-ready']
recovery=probe(journal.get('recovery'))
if recovery:safe_journal['recovery']=recovery
if isinstance(journal.get('recovery_error_type'),str) and journal['recovery_error_type'] in exception_names:
    safe_journal['recovery_error_type']=journal['recovery_error_type']
result['journal']=safe_journal
result['logs']={}
forward_text=None
for name,filename in (('forward','forward-command.log'),('recovery','recovery-command.log'),('rehearsal_error','rehearsal-error.log')):
    result['logs'][name],text=log_summary(folder/filename)
    if name=='forward':forward_text=text
first=None
if forward_text is not None:
    values=[checkpoint(line.removeprefix('Private deployment checkpoint=')) for line in forward_text.splitlines()
            if line.startswith('Private deployment checkpoint=')]
    if len(values)==1 and values[0] is not None:first=values[0]
    result['forward_checkpoint_line_valid']=first is not None
if first is not None:
    result['first_checkpoint']={'path':str(first),'files':{}}
    for name in ('candidate.env','candidate-compose.yml','runtime.env','previous.env','docker-compose.yml','previous-runtime.env'):
        _,result['first_checkpoint']['files'][name]=file(first/name,contents=False)
    result['logs']['first_deployment'],_=log_summary(first/'deployment.log')
result['temporary_build_inputs']={}
for name in ('build-context','source.tar','public-build.env'):
    _,result['temporary_build_inputs'][name]=file(folder/name,contents=False)
data,metadata=file(frontend/'.deploy/current.env',limit=1000)
result['current_release_file']=metadata
current={}
if data is not None:
    try:
        lines=data.decode().splitlines();values=dict(line.split('=',1) for line in lines)
        if (len(lines)==3 and set(values)=={'DEPLOY_REVISION','DEPLOY_IMAGE','DATASTORE_CHECK_IMAGE'}
            and revision(values['DEPLOY_REVISION']) and image_id(values['DEPLOY_IMAGE']) and image_id(values['DATASTORE_CHECK_IMAGE'])):
            current=values;result['current_release']=current
        else:result['current_release_file']={'status':'invalid-identifiers'}
    except (ValueError,UnicodeError):result['current_release_file']={'status':'invalid-identifiers'}
environment={'PATH':'/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin','LANG':'C','LC_ALL':'C',
 'HOME':'/nonexistent','DOCKER_HOST':'unix:///var/run/docker.sock','DOCKER_CONFIG':'/nonexistent/codex-readonly-diagnostic'}
def docker(arguments):
    if arguments[:2] not in (['container','inspect'],['image','inspect']):raise ValueError('non-readonly-command')
    try:
        value=subprocess.run(['docker','--host','unix:///var/run/docker.sock',*arguments],env=environment,
          stdin=subprocess.DEVNULL,capture_output=True,timeout=15)
        if value.returncode or len(value.stdout)>1000000:return None
        return value.stdout.decode()
    except (OSError,ValueError,UnicodeError,subprocess.TimeoutExpired):return None
format=('{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Image}},"running":{{json .State.Running}},'
 '"health":{{with (index .State "Health")}}{{json (index . "Status")}}{{else}}null{{end}},'
 '"ports":{{json .HostConfig.PortBindings}}}')
def ports(value):
    if value in (None,{}):return []
    if not isinstance(value,dict) or len(value)>16:return None
    result=[]
    for key,bindings in value.items():
        match=re.fullmatch(r'([0-9]{1,5})/(tcp|udp)',key)
        if not match or not 1<=int(match[1])<=65535 or not isinstance(bindings,list) or len(bindings)>16:return None
        for binding in bindings:
            if not isinstance(binding,dict):return None
            host=binding.get('HostIp');port=binding.get('HostPort')
            if not isinstance(port,str) or not re.fullmatch(r'[0-9]{1,5}',port) or not 1<=int(port)<=65535:return None
            scope='loopback' if host in {'127.0.0.1','::1'} else 'all' if host in {'','0.0.0.0','::'} else 'specific'
            result.append({'container_port':int(match[1]),'protocol':match[2],'host_port':int(port),'host_scope':scope})
    return result
result['containers']={}
for name in ('codex-christi-next','codex-christi-nginx','jambo-codex-dev-edge','codex-christi-django','codex-christi-postgres'):
    item={'status':'unavailable'}
    output=docker(['container','inspect','--format',format,name])
    if output is not None:
        try:
            row=json.loads(output)
            bindings=ports(row.get('ports')) if isinstance(row,dict) else None
            if (isinstance(row,dict) and row.get('name')=='/'+name and isinstance(row.get('id'),str)
                and re.fullmatch(r'[a-f0-9]{64}',row['id']) and image_id(row.get('image'))
                and type(row.get('running')) is bool and row.get('health') in {None,'healthy','unhealthy','starting'}
                and bindings is not None):
                item={'status':'inspected','id':row['id'],'image':row['image'],'running':row['running'],
                      'health':row['health'],'ports':bindings}
        except (ValueError,TypeError):pass
    result['containers'][name]=item
images=journal.get('images') if isinstance(journal.get('images'),dict) else {}
result['images']={}
for role in ('runtime','checker'):
    item=images.get(role) if isinstance(images.get(role),dict) else {}
    identifier=image_id(item.get('id'))
    if identifier:
        output=docker(['image','inspect','--format','{{index .Config.Labels "org.opencontainers.image.revision"}}',identifier])
        selected=revision(output.strip()) if output is not None else None
        result['images'][role]={'id':identifier,'present':output is not None,'revision':selected}
next_image=result['containers']['codex-christi-next'].get('image')
if next_image and current:result['running_frontend_matches_current_record']=next_image==current['DEPLOY_IMAGE']
candidate=result['images'].get('runtime',{}).get('id')
if next_image and candidate:result['running_frontend_matches_built_candidate']=next_image==candidate
print('PRIVATE_REHEARSAL_DIAGNOSTIC='+json.dumps(result,sort_keys=True,separators=(',',':')),flush=True)
'''


class PreparationError(RuntimeError):
    pass


def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, DIRECTORY / filename)
    result = importlib.util.module_from_spec(spec)
    sys.modules[name] = result
    spec.loader.exec_module(result)
    return result


def identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_nlink)


def read(path, limit=1_000_000):
    path = Path(path)
    if any(part.is_symlink() for part in (path, *path.parents)):
        raise PreparationError('A local rehearsal input is redirected.')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > limit:
            raise PreparationError('A local rehearsal input has an unsupported type or size.')
        data = source.read(limit + 1)
        if (len(data) > limit or identity(before) != identity(os.fstat(source.fileno()))
                or identity(before) != identity(path.lstat())):
            raise PreparationError('A local rehearsal input changed during inspection.')
        return data


def private_write(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())


def private_json(path, value):
    private_write(path, (json.dumps(value, sort_keys=True, indent=2) + '\n').encode())


def git(arguments):
    environment = {'PATH': '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin', 'LANG': 'C', 'LC_ALL': 'C',
                   'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null',
                   'GIT_TERMINAL_PROMPT': '0', 'GIT_ASKPASS': '/bin/false',
                   'GIT_SSH_COMMAND': '/bin/false', 'GIT_ALLOW_PROTOCOL': 'file', 'GIT_OPTIONAL_LOCKS': '0'}
    result = subprocess.run(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=',
                             '-C', str(REVIEW / 'frontend'), *arguments], env=environment,
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    if result.returncode or len(result.stdout) > 1_000_000:
        raise PreparationError('A local reviewed Git check failed.')
    return result.stdout.decode()


def payload_for(token, sources, source_hashes, bundle, bundle_hash, *, resume_token=None):
    request = {'schema': 1, 'operation': 'private-release-rehearsal', 'token': token,
               'revision': REVISION, 'parent': PARENT, 'adoption_token': ADOPTION_TOKEN,
               'bundle_bytes': len(bundle), 'bundle_sha256': bundle_hash}
    if resume_token is not None:
        request.update(operation='private-release-rehearsal-resume', resume_token=resume_token)
    return {'schema': 1, 'request': request,
            'modules': {name: {'source': source.decode('utf-8'), 'sha256': source_hashes[name]}
                        for name, source in sources.items()},
            'bundle': {'data': base64.b64encode(bundle).decode('ascii'),
                       'bytes': len(bundle), 'sha256': bundle_hash}}


def decode_payload(encoded):
    try:
        decoder = zlib.decompressobj()
        raw = decoder.decompress(base64.b64decode(encoded, validate=True), MAX_DECODED + 1)
        if (len(raw) > MAX_DECODED or not decoder.eof or decoder.unused_data
                or decoder.unconsumed_tail):
            raise PreparationError('The retained rehearsal payload exceeds its bound or has trailing data.')
        return json.loads(raw)
    except (ValueError, TypeError, zlib.error):
        raise PreparationError('The retained rehearsal payload is invalid.') from None


def prepare_package(package, *, resume_token=None):
    if resume_token is not None and resume_token != RESUME_TOKEN:
        raise PreparationError('The selected rehearsal resume identity differs.')
    sources = {name: read(DIRECTORY / filename, 200_000) for name, filename in MODULES.items()}
    for name, source in sources.items():
        compile(source, name + '.py', 'exec')
    compile(BOOTSTRAP, '<private-rehearsal-bootstrap>', 'exec')
    source_hashes = {name: hashlib.sha256(source).hexdigest() for name, source in sources.items()}
    state = json.loads(read(REVIEW / 'review-state.json'))
    if (state.get('frontend', {}).get('review_commit') != REVISION
            or state['frontend'].get('branch') != 'review/leaseweb'
            or state.get('github_actions_run') != 'Verification and container-build passed; release skipped.'):
        raise PreparationError('The selected frontend revision has not completed the expected CI checks.')
    adoption = json.loads(read(REVIEW / 'adoption/completed.json'))
    if (adoption.get('status') != 'command-completed' or adoption.get('remote_receipt') !=
            '/home/codex-christi/backups/repository-adoption-' + ADOPTION_TOKEN + '/adoption-report.json'):
        raise PreparationError('The retained repository-adoption confirmation differs.')
    if (git(['rev-parse', 'HEAD']).strip() != REVISION
            or git(['symbolic-ref', '--short', 'HEAD']).strip() != 'review/leaseweb'
            or git(['rev-parse', 'HEAD^']).strip() != PARENT
            or git(['status', '--porcelain=v1', '--untracked-files=normal']).strip()):
        raise PreparationError('The local frontend review checkout changed.')
    bundle_path = REVIEW / 'bundles/frontend-revision-env.bundle'
    bundle = read(bundle_path, 100_000)
    git(['bundle', 'verify', str(bundle_path)])
    heads = git(['bundle', 'list-heads', str(bundle_path)]).splitlines()
    if heads != [REVISION + ' refs/heads/review/leaseweb']:
        raise PreparationError('The local Git bundle advertises a different review revision.')
    bundle_hash = hashlib.sha256(bundle).hexdigest()
    if package.exists():
        value = json.loads(read(package / 'rehearsal.json'))
        encoded = read(package / 'request.b64', MAX_ENCODED)
        if (value.get('source_hashes') != source_hashes or value.get('revision') != REVISION
                or value.get('parent') != PARENT or value.get('bundle_sha256') != bundle_hash
                or value.get('encoded_bytes') != len(encoded)
                or value.get('encoded_sha256') != hashlib.sha256(encoded).hexdigest()
                or not isinstance(value.get('token'), str)
                or not re.fullmatch(r'[a-f0-9]{12}', value['token'])
                or value.get('remote_directory') != '/home/codex-christi/backups/frontend-release-rehearsal-' + value['token']
                or (resume_token is not None and (value.get('resume_token') != resume_token or value['token'] == resume_token))
                or decode_payload(encoded) != payload_for(value['token'], sources, source_hashes, bundle, bundle_hash,
                                                         resume_token=resume_token)):
            raise PreparationError('The retained rehearsal package differs; preserve it for review before rebuilding.')
        return value, encoded.decode('ascii')
    token = os.urandom(6).hex()
    if token == resume_token:
        raise PreparationError('The new rehearsal token must differ from the retained run.')
    payload = payload_for(token, sources, source_hashes, bundle, bundle_hash, resume_token=resume_token)
    raw = json.dumps(payload, sort_keys=True, separators=(',', ':')).encode()
    encoded = base64.b64encode(zlib.compress(raw, 9))
    if len(raw) > MAX_DECODED or not 1 <= len(encoded) <= MAX_ENCODED:
        raise PreparationError('The private rehearsal payload exceeds its size bound.')
    value = {'schema': 1, 'status': 'prepared', 'token': token, 'revision': REVISION, 'parent': PARENT,
             'bundle_sha256': bundle_hash, 'source_hashes': source_hashes, 'encoded_bytes': len(encoded),
             'encoded_sha256': hashlib.sha256(encoded).hexdigest(),
             'remote_directory': '/home/codex-christi/backups/frontend-release-rehearsal-' + token,
             'services_changed': False, 'github_credentials_used': False}
    if resume_token is not None:
        value.update(operation='private-release-rehearsal-resume', resume_token=resume_token)
    package.mkdir(mode=0o700)
    private_write(package / 'request.b64', encoded)
    private_json(package / 'rehearsal.json', value)
    return value, encoded.decode('ascii')


def prepare():
    return prepare_package(PACKAGE)


def prepare_resume():
    original = diagnostic_identity()
    if original['token'] != RESUME_TOKEN:
        raise PreparationError('Resume requires the retained stopped rehearsal checkpoint.')
    descriptor = json.loads(read(PACKAGE / 'rehearsal.json', 100_000))
    encoded = read(PACKAGE / 'request.b64', MAX_ENCODED)
    if (descriptor.get('encoded_bytes') != len(encoded)
            or descriptor.get('encoded_sha256') != hashlib.sha256(encoded).hexdigest()):
        raise PreparationError('The retained original rehearsal package differs; it was preserved.')
    return prepare_package(PACKAGE / 'resume', resume_token=RESUME_TOKEN)


def ssh_command(encoded):
    if not 1 <= len(encoded) <= MAX_ENCODED or not re.fullmatch(r'[A-Za-z0-9+/]+={0,2}', encoded):
        raise PreparationError('The rehearsal transport payload has an invalid representation.')
    command = ("printf '%s\\n' 'SSH connected; requesting sudo for the private release rehearsal.' && sudo -k && "
               'sudo timeout --foreground --signal=TERM --kill-after=360s 3300s python3 -u -c '
               + shlex.quote(BOOTSTRAP) + ' ' + shlex.quote(encoded))
    return ['ssh', '-S', 'none', '-o', 'ControlMaster=no', '-o', 'ControlPersist=no',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'PubkeyAuthentication=no',
            '-o', 'PasswordAuthentication=yes', '-o', 'PreferredAuthentications=password',
            '-o', 'NumberOfPasswordPrompts=2', '-o', 'ConnectTimeout=15',
            '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-tt', HOST, command]


def diagnostic_identity(folder=None):
    folder = PACKAGE if folder is None else Path(folder)
    value = json.loads(read(folder / 'rehearsal.json', 100_000))
    if (not isinstance(value, dict) or value.get('schema') != 1 or value.get('revision') != REVISION
            or value.get('parent') != PARENT or not isinstance(value.get('token'), str)
            or not re.fullmatch(r'[a-f0-9]{12}', value['token'])
            or value.get('remote_directory') != '/home/codex-christi/backups/frontend-release-rehearsal-' + value['token']):
        raise PreparationError('The retained rehearsal checkpoint identity differs; no diagnostic was started.')
    return {key: value[key] for key in ('token', 'revision', 'parent', 'remote_directory')}


def diagnostic_ssh_command(value):
    token = value.get('token')
    if (not isinstance(token, str) or not re.fullmatch(r'[a-f0-9]{12}', token)
            or value.get('revision') != REVISION or value.get('parent') != PARENT
            or value.get('remote_directory') != '/home/codex-christi/backups/frontend-release-rehearsal-' + token):
        raise PreparationError('The private diagnostic identity is invalid.')
    command = ("printf '%s\\n' 'SSH connected; requesting sudo for a read-only rehearsal diagnostic.' && sudo -k && "
               'sudo timeout --foreground --signal=TERM --kill-after=10s 180s python3 -u -c '
               + shlex.quote(DIAGNOSTIC) + ' ' + shlex.quote(token))
    return ['ssh', '-S', 'none', '-o', 'ControlMaster=no', '-o', 'ControlPersist=no',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'PubkeyAuthentication=no',
            '-o', 'PasswordAuthentication=yes', '-o', 'PreferredAuthentications=password',
            '-o', 'NumberOfPasswordPrompts=2', '-o', 'ConnectTimeout=15',
            '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-tt', HOST, command]


def diagnose(resume=False):
    if sys.platform != 'darwin' or os.geteuid() == 0:
        raise PreparationError('Run this command on your Mac as your normal user.')
    value = diagnostic_identity(PACKAGE / 'resume') if resume else diagnostic_identity()
    compile(DIAGNOSTIC, '<private-rehearsal-diagnostic>', 'exec')
    transport = module('private_rehearsal_diagnostic_transport', 'build-private-release.py')
    print('Reading the stopped rehearsal privately; enter the VPS SSH password, then its sudo password.', flush=True)
    with open('/dev/tty', 'rb', buffering=0) as terminal:
        result = transport.run_interactive_ssh(diagnostic_ssh_command(value), terminal,
            transport.qa.clean_environment(), 'Private rehearsal diagnostic', timeout=360)
    if result.returncode:
        raise PreparationError('The read-only diagnostic did not complete; the rehearsal was not restarted.')
    print('Private rehearsal diagnostic completed; no files, services or databases were changed.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Prepare the selected local package only; no SSH or Docker')
    parser.add_argument('--diagnose', action='store_true', help='Read the selected retained rehearsal; never rebuild or restart it')
    parser.add_argument('--resume', action='store_true', help='Select the resumed run using its existing built images')
    args = parser.parse_args()
    if args.diagnose and args.check:
        parser.error('--check cannot be combined with --diagnose')
    try:
        if args.diagnose:
            diagnose(resume=True) if args.resume else diagnose()
            return
        selected_package = PACKAGE / 'resume' if args.resume else PACKAGE
        value, encoded = prepare_resume() if args.resume else prepare()
        if args.check:
            print('Private release rehearsal ' + ('resume ' if args.resume else '') + 'package=OK; revision=' + REVISION[:7]
                  + '; payload=' + str(value['encoded_bytes'] // 1024) + ' KiB')
            print('No SSH, Docker, GitHub credentials or VPS changes were used.')
            return
        if sys.platform != 'darwin' or os.geteuid() == 0:
            raise PreparationError('Run this command on your Mac as your normal user.')
        if (selected_package / 'completed.json').exists():
            raise PreparationError('This rehearsal has a completed command record; inspect it before another operation.')
        transport = module('private_rehearsal_transport', 'build-private-release.py')
        action = 'Resuming the built private frontend release' if args.resume else 'Building and rehearsing the private frontend release'
        print(action + '; enter the VPS SSH password, then its sudo password.', flush=True)
        with open('/dev/tty', 'rb', buffering=0) as terminal:
            result = transport.run_interactive_ssh(ssh_command(encoded), terminal, transport.qa.clean_environment(),
                'Private frontend release rehearsal', timeout=3780)
        if result.returncode:
            raise PreparationError('The private rehearsal did not complete; keep its printed checkpoint and diagnostic.')
        private_json(selected_package / 'completed.json', {'status': 'command-completed',
                     'remote_receipt': value['remote_directory'] + '/rehearsal-report.json'})
        print('Private release rehearsal command completed. The VPS receipt records the checked result.')
    except KeyboardInterrupt:
        print('Private release rehearsal interrupted; keep the checkpoint for review.', file=sys.stderr)
        raise SystemExit(130)
    except Exception as error:
        safe = isinstance(error, PreparationError)
        print('Private release rehearsal stopped: ' + (str(error) if safe else type(error).__name__), file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
