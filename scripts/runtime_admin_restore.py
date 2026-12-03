"""Fixed fixture restore coordinator: one ledger/guard, two roots, four barriers.

No CLI, command runner, credentials, production enablement or arbitrary adoption.
Unknown pre-registration parked roots remain manual investigation cases.
"""
import fcntl,hashlib,json,os,re,secrets
from runtime_existing_lock import Lease
from runtime_anchored_admin_barrier import Controller,Failure,canonical,digest,ident,identity,protected,canonical_path,ZERO,PHASES

ROLES=('original.activation','original.first-setup','restored.activation','restored.first-setup')
def fail():raise Failure('ADMIN_RESTORE_UNVERIFIED')
def hex64(v):return isinstance(v,str) and re.fullmatch(r'[a-f0-9]{64}',v) is not None

class RestoreCoordinator:
 _read=Controller._read
 _publish=Controller._publish
 def __init__(self,binding):
  self._fds=[];self._root_fds={};self._closed=False;self._pid=os.getpid();self._claimed=False;self._loading=True;self._events=[];self._head=ZERO;self._barriers={};self._registered=None;self._prepare=False;self._preparing_here=False;self._ready=None;self._observed=False;self._business=None;self._cleanup=False;self.original_database=None;self.restored_database=None
  try:
   keys={'version','scope','operationId','operationDigest','stateRoot','stateIdentity','controllerIdentity','targetRoot','targetIdentity','activationRelativePath','activationParentIdentity','parkedRoot','exchangeParentIdentity','snapshotSha256','preflightSha256','helperSha256','toolContractHash','runtimeInventorySha256','receiptPath','receiptParentIdentity'}
   if type(binding) is not dict or set(binding)!=keys or type(binding['version']) is not int or binding['version']!=1 or binding['scope']!='fixture-rehearsal':fail()
   if not isinstance(binding['operationId'],str) or not re.fullmatch(r'[a-z0-9][a-z0-9._-]{2,63}',binding['operationId']):fail()
   if binding['operationDigest']!=digest({k:v for k,v in binding.items() if k!='operationDigest'}):fail()
   for k in ('stateIdentity','controllerIdentity','targetIdentity','activationParentIdentity','exchangeParentIdentity','receiptParentIdentity'):
    if not identity(binding[k]):fail()
   for k in ('snapshotSha256','preflightSha256','helperSha256','toolContractHash','runtimeInventorySha256'):
    if not hex64(binding[k]):fail()
   self._binding=json.loads(canonical(binding));self._state=binding['stateRoot'];self._target=binding['targetRoot'];self._parked=binding['parkedRoot'];self._common=os.path.dirname(self._target)
   rel=binding['activationRelativePath']
   if not isinstance(rel,str) or rel.startswith('/') or len(rel)>512 or '\0' in rel or any(x in ('','.','..') for x in rel.split('/')) or rel.endswith('.lock'):fail()
   self._relative=rel
   self._receipt_parent=os.path.dirname(binding['receiptPath'])
   if any(not canonical_path(binding[k]) for k in ('stateRoot','targetRoot','parkedRoot','receiptPath')):fail()
   if self._parked!=os.path.join(self._common,'.parked-'+binding['operationId']):fail()
   for artifact in (binding['receiptPath'],binding['receiptPath']+'.sha256',binding['receiptPath']+'.intent.json',binding['receiptPath']+'.intent.json.sha256'):
    if any(os.path.commonpath([artifact,root])==root for root in (self._target,self._parked,self._state)):fail()
   for root in (self._target,self._parked):
    if os.path.commonpath([root,self._state]) in (root,self._state):fail()
   self._statefd=self._open(self._state,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
   self._gatefd=self._open('controller.lock',os.O_RDWR|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC,dir_fd=self._statefd)
   self._commonfd=self._open(self._common,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
   self._receiptfd=self._open(self._receipt_parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
   self._check_dirs();fcntl.flock(self._gatefd,fcntl.LOCK_EX|fcntl.LOCK_NB);self._claimed=True;self._check_dirs()
   names=set(os.listdir(self._statefd))
   if 'binding.json' not in names:
    if names!={'controller.lock'} or os.path.lexists(self._parked) or any(os.path.lexists(binding['receiptPath']+suffix) for suffix in ('','.sha256','.intent.json','.intent.json.sha256')):fail()
    self._publish('binding.json',binding)
   if self._read('binding.json')!=binding:fail()
   self._load();self._loading=False;self._check_dirs()
  except (OSError,ValueError,KeyError,TypeError,Failure):
   self.close();raise Failure('ADMIN_RESTORE_OPEN_FAILED') from None
 def _open(self,*args,**kwargs):
  fd=os.open(*args,**kwargs);self._fds.append(fd);return fd
 def close(self):
  if self._closed:return
  self._closed=True
  for fd in reversed(self._fds):os.close(fd)
 @property
 def guard_fd(self):self._check_dirs();return self._gatefd
 def _check_dirs(self):
  if self._closed or self._pid!=os.getpid():fail()
  for path,fd,expected in ((self._state,self._statefd,self._binding['stateIdentity']),(self._common,self._commonfd,self._binding['exchangeParentIdentity']),(self._receipt_parent,self._receiptfd,self._binding['receiptParentIdentity'])):
   if not canonical_path(path):fail()
   a=os.fstat(fd);b=os.stat(path,follow_symlinks=False)
   if not protected(a,True) or not protected(b,True) or ident(a)!=expected or ident(b)!=expected:fail()
  if os.fstat(self._statefd).st_dev!=os.fstat(self._commonfd).st_dev:fail()
  gate=os.fstat(self._gatefd);named=os.stat('controller.lock',dir_fd=self._statefd,follow_symlinks=False)
  if not protected(gate,links=1) or not protected(named,links=1) or ident(gate)!=self._binding['controllerIdentity'] or ident(named)!=ident(gate):fail()
  if self._claimed:
   probe=os.open('controller.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=self._statefd)
   try:
    if ident(os.fstat(probe))!=ident(gate):fail()
    try:fcntl.flock(probe,fcntl.LOCK_SH|fcntl.LOCK_NB)
    except BlockingIOError:pass
    else:fail()
    fcntl.flock(self._gatefd,fcntl.LOCK_EX|fcntl.LOCK_NB)
   finally:os.close(probe)
  if not self._loading:self.mapping()
 def mapping(self):
  target=os.stat(self._target,follow_symlinks=False)
  if not protected(target,True) or not canonical_path(self._target) or target.st_dev!=os.fstat(self._commonfd).st_dev:fail()
  if self._registered is None:
   if ident(target)!=self._binding['targetIdentity'] or os.path.lexists(self._parked) and not self._preparing_here:fail()
   roots={'original':self._target}
  else:
   parked=os.stat(self._parked,follow_symlinks=False)
   if not protected(parked,True) or not canonical_path(self._parked) or parked.st_dev!=os.fstat(self._commonfd).st_dev:fail()
   pair=(ident(target),ident(parked));original=self._binding['targetIdentity'];restored=self._registered['rootIdentity']
   if pair==(original,restored):
    if self._observed:fail()
    roots={'original':self._target,'restored':self._parked}
   elif self._ready and pair==(restored,original):roots={'original':self._parked,'restored':self._target}
   else:fail()
  for role,root in roots.items():
   parent=os.path.dirname(os.path.join(root,self._relative));expected=self._binding['activationParentIdentity'] if role=='original' else self._registered['parentIdentity']
   if not canonical_path(parent):fail()
   expected_root=self._binding['targetIdentity'] if role=='original' else self._registered['rootIdentity']
   if role not in self._root_fds:
    flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC
    self._root_fds[role]=(self._open(root,flags),self._open(parent,flags))
   rootfd,parentfd=self._root_fds[role]
   if ident(os.fstat(rootfd))!=expected_root or not protected(os.fstat(rootfd),True) or ident(os.fstat(parentfd))!=expected or not protected(os.fstat(parentfd),True):fail()
   p=os.stat(parent,follow_symlinks=False)
   if not protected(p,True) or ident(p)!=expected or p.st_dev!=os.fstat(self._statefd).st_dev:fail()
   current=parent
   while current!=root:
    if not protected(os.stat(current,follow_symlinks=False),True):fail()
    current=os.path.dirname(current)
  return roots
 def _load(self,resync=True):
  names=set(os.listdir(self._statefd));fixed={'controller.lock','binding.json','cleanup-result.json'}|{'anchor-'+r.replace('.','-') for r in ROLES}
  events=sorted(n for n in names if re.fullmatch(r'event-[0-9]{4}\.json',n))
  if len(events)>64 or names-fixed-set(events):fail()
  for seq,name in enumerate(events,1):
   if name!=f'event-{seq:04d}.json':fail()
   e=self._read(name,resync=resync)
   if type(e) is not dict or set(e)!={'sequence','previous','operationDigest','kind','data','digest'}:fail()
   if type(e['sequence']) is not int or e['sequence']!=seq or e['previous']!=self._head or e['operationDigest']!=self._binding['operationDigest'] or e['digest']!=digest({k:v for k,v in e.items() if k!='digest'}):fail()
   self._apply(e['kind'],e['data']);self._events.append(e);self._head=e['digest']
  for role in ROLES:
   if 'anchor-'+role.replace('.','-') in names and (role not in self._barriers or self._barriers[role]['phase']=='closed'):fail()
  if resync:os.fsync(self._statefd)
 def _all_installed(self):return set(self._barriers)==set(ROLES) and all(v['phase']=='installed' for v in self._barriers.values())
 def _apply(self,kind,data,dry=False):
  if type(data) is not dict:fail()
  if kind=='barrier':
   if set(data)!={'role','phase','identity','nonce'} or data['role'] not in ROLES or data['phase'] not in PHASES or not identity(data['identity']) or not hex64(data['nonce']):fail()
   role=data['role'];old=self._barriers.get(role)
   if role.startswith('restored.') and self._registered is None:fail()
   if PHASES.index(data['phase'])!=(PHASES.index(old['phase'])+1 if old else 0):fail()
   if old and (old['identity']!=data['identity'] or old['nonce']!=data['nonce']):fail()
   if data['phase']=='prepared' and (self._ready or self._business):fail()
   if data['phase']=='release-intent' and not self._business:fail()
   if not dry:self._barriers[role]=data
  elif kind=='prepare-intent':
   if data or self._prepare or any(self._barriers.get('original.'+r,{}).get('phase')!='installed' for r in ('activation','first-setup')):fail()
   if not dry:self._prepare=True
  elif kind=='parked-registered':
   if set(data)!={'rootIdentity','parentIdentity','intentSha256'} or not self._prepare or self._registered or not identity(data['rootIdentity']) or not identity(data['parentIdentity']) or not hex64(data['intentSha256']) or data['rootIdentity']==self._binding['targetIdentity']:fail()
   if not dry:self._registered=data
  elif kind=='exchange-ready':
   if set(data)!={'original','restored'} or self._ready or not self._all_installed():fail()
   for value in data.values():
    if type(value) is not dict or set(value)!={'data','lock'} or not identity(value['data']) or not identity(value['lock']):fail()
   if not dry:self._ready=data
  elif kind=='exchange-observed':
   if data!={'mapping':'reversed'} or not self._ready or self._observed:fail()
   if not dry:self._observed=True
  elif kind=='business-complete':
   if set(data)!={'receiptSha256'} or not hex64(data['receiptSha256']) or not self._observed or self._business:fail()
   if not dry:self._business=data['receiptSha256']
  elif kind=='cleanup-complete':
   if data!={'receiptSha256':self._business} or not self._business or self._cleanup or set(self._barriers)!=set(ROLES) or any(v['phase']!='closed' for v in self._barriers.values()):fail()
   if not dry:self._cleanup=True
  else:fail()
 def _append(self,kind,data):
  self._apply(kind,data,dry=True);e={'sequence':len(self._events)+1,'previous':self._head,'operationDigest':self._binding['operationDigest'],'kind':kind,'data':data};e['digest']=digest(e)
  self._publish(f"event-{e['sequence']:04d}.json",e);self._apply(kind,data);self._events.append(e);self._head=e['digest']
 def bind_databases(self,original,restored=None):
  self._check_dirs();roots=self.mapping()
  for role,lease in (('original',original),('restored',restored)):
   if lease is None:continue
   if role not in roots or type(lease) is not Lease:fail()
   lease.validate(os.path.join(roots[role],'data','gateway.sqlite'))
   if self._ready and {'data':list(lease.identity),'lock':list(lease.lock_identity)}!=self._ready[role]:fail()
  self.original_database=original;self.restored_database=restored
 def _db(self,both=False):
  if self.original_database is None or both and self.restored_database is None:fail()
  self.bind_databases(self.original_database,self.restored_database)
 def _loc(self,role):
  group,kind=role.split('.');root=self.mapping()[group];path=os.path.join(root,self._relative)+('.lock' if kind=='activation' else '.first-setup.json.lock')
  return 'anchor-'+role.replace('.','-'),path
 def _body(self,role,nonce):return {'version':1,'purpose':'fixed-restore-admin-barrier','operationDigest':self._binding['operationDigest'],'role':role,'nonce':nonce}
 def _observe(self,role,missing=False):
  self._check_dirs();anchor,path=self._loc(role);e=self._barriers[role]
  try:fd=os.open(anchor,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=self._statefd)
  except FileNotFoundError:
   if missing:return None,None
   fail()
  try:
   s=os.fstat(fd);named=os.stat(anchor,dir_fd=self._statefd,follow_symlinks=False)
   if not protected(s) or not protected(named) or ident(s)!=e['identity'] or ident(named)!=ident(s) or s.st_nlink not in (1,2) or os.read(fd,8193)!=canonical(self._body(role,e['nonce'])):fail()
   parentfd=self._root_fds[role.split('.')[0]][1]
   try:t=os.stat(os.path.basename(path),dir_fd=parentfd,follow_symlinks=False)
   except FileNotFoundError:t=None
   same=t is not None and ident(t)==ident(s)
   if s.st_nlink!=(2 if same else 1) or same and not protected(t):fail()
   return s,t
  finally:os.close(fd)
 def _hold(self,group):
  self._check_dirs();self._db(group=='restored')
  if self._business or any(v['phase'] in PHASES[2:] for v in self._barriers.values()):fail()
  for kind in ('activation','first-setup'):
   role=group+'.'+kind;anchor,path=self._loc(role)
   if role not in self._barriers:
    nonce=secrets.token_hex(32);self._publish(anchor,self._body(role,nonce));s=os.stat(anchor,dir_fd=self._statefd,follow_symlinks=False)
    if not protected(s,links=1):fail()
    self._append('barrier',{'role':role,'phase':'prepared','identity':ident(s),'nonce':nonce})
   e=self._barriers[role];a,t=self._observe(role)
   if e['phase']=='prepared':
    if t is None:os.link(anchor,os.path.basename(path),src_dir_fd=self._statefd,dst_dir_fd=self._root_fds[group][1],follow_symlinks=False)
    elif ident(t)!=ident(a):fail()
    self._observe(role);self._sync_parent(role);self._append('barrier',{**e,'phase':'installed'})
   elif t is None or ident(t)!=ident(a):fail()
 def hold_original(self):self._hold('original')
 def hold_restored(self):self._hold('restored')
 def _sync_parent(self,role):
  self._check_dirs();os.fsync(self._root_fds[role.split('.')[0]][1])
 def begin_prepare(self):
  self._check_dirs();self._db()
  if self._registered or os.path.lexists(self._parked):fail()
  if not self._prepare:self._append('prepare-intent',{})
  self._preparing_here=True
 def _sealed(self,path):
  self._check_dirs()
  if path not in (self._binding['receiptPath'],self._binding['receiptPath']+'.intent.json') or not canonical_path(path):fail()
  handles=[]
  def read(p):
   fd=os.open(os.path.basename(p),os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=self._receiptfd);handles.append((fd,os.path.basename(p)))
   s=os.fstat(fd)
   if not protected(s,links=1) or s.st_size<1 or s.st_size>65536:fail()
   raw=os.read(fd,65537)
   if len(raw)!=s.st_size:fail()
   current=os.stat(os.path.basename(p),dir_fd=self._receiptfd,follow_symlinks=False)
   if not protected(current,links=1) or ident(current)!=ident(s):fail()
   return raw
  try:
   raw=read(path);sha=hashlib.sha256(raw).hexdigest()
   if read(path+'.sha256')!=(sha+'  '+os.path.basename(path)+'\n').encode():fail()
   def pairs(items):
    result={}
    for k,v in items:
     if k in result:fail()
     result[k]=v
    return result
   value=json.loads(raw,object_pairs_hook=pairs)
   self._check_dirs()
   for fd,name in handles:
    if ident(os.stat(name,dir_fd=self._receiptfd,follow_symlinks=False))!=ident(os.fstat(fd)):fail()
    os.fsync(fd)
   os.fsync(self._receiptfd)
   return value,sha
  finally:
   for fd,name in handles:os.close(fd)
 def register_parked(self):
  self._check_dirs();self._db()
  if not self._preparing_here or self._registered:fail()
  p=os.stat(self._parked,follow_symlinks=False);parent=os.path.dirname(os.path.join(self._parked,self._relative));q=os.stat(parent,follow_symlinks=False)
  if not canonical_path(self._parked) or not canonical_path(parent) or not protected(p,True) or not protected(q,True):fail()
  for suffix in ('.lock','.first-setup.json.lock'):
   if os.path.lexists(os.path.join(self._parked,self._relative)+suffix):fail()
  value,sha=self._sealed(self._binding['receiptPath']+'.intent.json')
  expected={'manifestKind':'runtime-exchange-intent-v2','formatVersion':2,'releaseId':self._binding['operationId'],'direction':'restore-previous','targetBasename':os.path.basename(self._target),'parkedBasename':os.path.basename(self._parked),'targetBeforeDevice':self._binding['targetIdentity'][0],'targetBeforeInode':self._binding['targetIdentity'][1],'restoredBeforeDevice':p.st_dev,'restoredBeforeInode':p.st_ino,'snapshotManifestSha256':self._binding['snapshotSha256'],'helperSha256':self._binding['helperSha256']}
  if value!=expected:fail()
  os.fsync(self._commonfd);self._append('parked-registered',{'rootIdentity':ident(p),'parentIdentity':ident(q),'intentSha256':sha});self._preparing_here=False;self._check_dirs()
 def _validate_installed(self):
  if not self._all_installed():fail()
  for role in ROLES:
   a,t=self._observe(role)
   if t is None or ident(t)!=ident(a):fail()
 def exchange_ready(self):
  self._check_dirs();self._db(True)
  if self._business:fail()
  self._validate_installed()
  if self._ready:return
  if self.mapping().get('original')!=self._target:fail()
  for role in ROLES:
   a,t=self._observe(role)
   if t is None or ident(t)!=ident(a):fail()
  self._append('exchange-ready',{role:{'data':list(lease.identity),'lock':list(lease.lock_identity)} for role,lease in (('original',self.original_database),('restored',self.restored_database))})
 def observe_exchange(self):
  self._check_dirs();self._db(True)
  if not self._ready or self.mapping().get('restored')!=self._target:fail()
  if not self._business:self._validate_installed()
  os.fsync(self._commonfd)
  if not self._observed:self._append('exchange-observed',{'mapping':'reversed'})
 def complete_business(self):
  self._check_dirs();self._db(True)
  if not self._observed:fail()
  if not self._business:self._validate_installed()
  receipt,sha=self._sealed(self._binding['receiptPath']);mapping=self.mapping()
  expected={'manifestKind':'runtime-restore-receipt-v1','formatVersion':1,'scope':'fixture-rehearsal','releaseId':self._binding['operationId'],'snapshotManifestSha256':self._binding['snapshotSha256'],'preflightSha256':self._binding['preflightSha256'],'exchangeIntentSha256':self._registered['intentSha256'],'restoredRuntimeInode':self._registered['rootIdentity'][1],'parkedRuntimeInode':self._binding['targetIdentity'][1],'runtimeInventorySha256':self._binding['runtimeInventorySha256']}
  if mapping['restored']!=self._target or any(receipt.get(k)!=v for k,v in expected.items()) or receipt.get('phase') not in ('restore-previous','candidate-rollback'):fail()
  if self._business:
   if self._business!=sha:fail()
  else:self._append('business-complete',{'receiptSha256':sha})
 def cleanup(self):
  self._check_dirs();self._db(True)
  if not self._business:fail()
  for role,e in self._barriers.items():
   if e['phase']=='installed':
    a,t=self._observe(role)
    if t is None or ident(t)!=ident(a):fail()
  for role in ROLES:
   e=self._barriers[role];phase=e['phase'];anchor,path=self._loc(role)
   if phase=='closed':continue
   if phase=='installed':self._append('barrier',{**e,'phase':'release-intent'});phase='release-intent'
   if phase=='release-intent':
    a,t=self._observe(role)
    if t is not None and ident(t)==ident(a):os.unlink(os.path.basename(path),dir_fd=self._root_fds[role.split('.')[0]][1])
    self._sync_parent(role);self._append('barrier',{**e,'phase':'target-released'});phase='target-released'
   if phase=='target-released':
    a,t=self._observe(role,missing=True)
    if a is not None:
     if a.st_nlink!=1:fail()
     os.unlink(anchor,dir_fd=self._statefd)
    os.fsync(self._statefd);self._append('barrier',{**e,'phase':'closed'})
  if not self._cleanup:self._append('cleanup-complete',{'receiptSha256':self._business})
  result={'scope':'fixture-rehearsal','operationDigest':self._binding['operationDigest'],'businessReceiptSha256':self._business,'cleanupComplete':True,'deploymentAuthorized':False}
  if 'cleanup-result.json' in os.listdir(self._statefd):
   if self._read('cleanup-result.json')!=result:fail()
  else:self._publish('cleanup-result.json',result)
  return result


def restore_observation(c,stage):
 if stage not in ('prepare','commit'):fail()
 c._check_dirs();c._db(stage=='commit')
 if c._business or stage=='prepare' and (not c._prepare or c._registered is not None or not c._preparing_here) or stage=='commit' and not c._ready:fail()
 groups=('original',) if stage=='prepare' else ('original','restored');roles=tuple(r for r in ROLES if r.split('.')[0] in groups)
 anchors={};databases={}
 for role in roles:
  if c._barriers.get(role,{}).get('phase')!='installed':fail()
  a,t=c._observe(role)
  if t is None or ident(a)!=ident(t):fail()
  name,_=c._loc(role);anchors[role]=c._open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=c._statefd)
 for group in groups:
  lease=c.original_database if group=='original' else c.restored_database
  databases[group]={'path':lease.path,'parentFd':lease.parent_fd,'lockFd':lease.lock_fd,'parentDevice':lease.identity[0],'parentInode':lease.identity[1],'lockDevice':lease.lock_identity[0],'lockInode':lease.lock_identity[1]}
 context={'version':1,'stage':stage,'binding':c._binding,'fds':{'state':c._statefd,'common':c._commonfd,'receipt':c._receiptfd,'guard':c._gatefd,'roots':{g:list(c._root_fds[g]) for g in groups},'anchors':anchors,'databases':databases}}
 validate_restore_observation(context)
 return json.loads(canonical(context))


def validate_restore_observation(context):
 """Strictly read-only inherited proof; no constructor, recovery, fsync or cleanup."""
 try:
  if type(context) is not dict or set(context)!={'version','stage','binding','fds'} or type(context['version']) is not int or context['version']!=1 or context['stage'] not in ('prepare','commit'):fail()
  stage=context['stage'];b=context['binding'];fds=context['fds']
  keys={'version','scope','operationId','operationDigest','stateRoot','stateIdentity','controllerIdentity','targetRoot','targetIdentity','activationRelativePath','activationParentIdentity','parkedRoot','exchangeParentIdentity','snapshotSha256','preflightSha256','helperSha256','toolContractHash','runtimeInventorySha256','receiptPath','receiptParentIdentity'}
  if type(b) is not dict or set(b)!=keys or type(b['version']) is not int or b['version']!=1 or b['scope']!='fixture-rehearsal' or b['operationDigest']!=digest({k:v for k,v in b.items() if k!='operationDigest'}):fail()
  if not isinstance(b['operationId'],str) or not re.fullmatch(r'[a-z0-9][a-z0-9._-]{2,63}',b['operationId']):fail()
  for k in ('stateIdentity','controllerIdentity','targetIdentity','activationParentIdentity','exchangeParentIdentity','receiptParentIdentity'):
   if not identity(b[k]):fail()
  for k in ('snapshotSha256','preflightSha256','helperSha256','toolContractHash','runtimeInventorySha256'):
   if not hex64(b[k]):fail()
  relative=b['activationRelativePath']
  if not isinstance(relative,str) or relative.startswith('/') or len(relative)>512 or '\0' in relative or any(x in ('','.','..') for x in relative.split('/')) or relative.endswith('.lock'):fail()
  if any(not canonical_path(b[k]) for k in ('stateRoot','targetRoot','parkedRoot','receiptPath')) or b['parkedRoot']!=os.path.join(os.path.dirname(b['targetRoot']),'.parked-'+b['operationId']):fail()
  for root in (b['targetRoot'],b['parkedRoot']):
   if os.path.commonpath([root,b['stateRoot']]) in (root,b['stateRoot']):fail()
  if any(os.path.commonpath([b['receiptPath'],r])==r for r in (b['targetRoot'],b['parkedRoot'],b['stateRoot'])):fail()
  groups=('original',) if stage=='prepare' else ('original','restored');roles=tuple(r for r in ROLES if r.split('.')[0] in groups)
  if type(fds) is not dict or set(fds)!={'state','common','receipt','guard','roots','anchors','databases'}:fail()
  if type(fds['roots']) is not dict or set(fds['roots'])!=set(groups) or type(fds['anchors']) is not dict or set(fds['anchors'])!=set(roles) or type(fds['databases']) is not dict or set(fds['databases'])!=set(groups):fail()
  allfds=[fds[k] for k in ('state','common','receipt','guard')]+list(fds['anchors'].values())
  for pair in fds['roots'].values():
   if type(pair) is not list or len(pair)!=2:fail()
   allfds.extend(pair)
  dbfields={'path','parentFd','lockFd','parentDevice','parentInode','lockDevice','lockInode'}
  for row in fds['databases'].values():
   if type(row) is not dict or set(row)!=dbfields or row['path'] not in [os.path.join(b[r],'data','gateway.sqlite') for r in ('targetRoot','parkedRoot')]:fail()
   if any(type(row[k]) is not int or row[k]<0 for k in dbfields-{'path'}):fail()
   allfds.extend([row['parentFd'],row['lockFd']])
  if any(type(fd) is not int or not 3<=fd<=255 for fd in allfds) or len(set(allfds))!=len(allfds):fail()
  v=object.__new__(RestoreCoordinator);v._fds=[];v._closed=False;v._pid=os.getpid();v._claimed=True;v._loading=True;v._events=[];v._head=ZERO;v._barriers={};v._registered=None;v._prepare=False;v._preparing_here=False;v._ready=None;v._observed=False;v._business=None;v._cleanup=False;v.original_database=None;v.restored_database=None
  v._binding=b;v._state=b['stateRoot'];v._target=b['targetRoot'];v._parked=b['parkedRoot'];v._common=os.path.dirname(v._target);v._relative=relative;v._receipt_parent=os.path.dirname(b['receiptPath'])
  v._statefd=fds['state'];v._gatefd=fds['guard'];v._commonfd=fds['common'];v._receiptfd=fds['receipt'];v._root_fds={k:tuple(pair) for k,pair in fds['roots'].items()}
  v._check_dirs()
  if v._read('binding.json',resync=False)!=b:fail()
  v._load(resync=False)
  if v._business or stage=='prepare' and (not v._prepare or v._registered is not None) or stage=='commit' and (not v._ready or v._registered is None):fail()
  v._preparing_here=stage=='prepare';v._loading=False;v._check_dirs()
  leases={}
  for group,row in fds['databases'].items():
   lease=Lease(row['path'],row['parentFd'],row['lockFd'])
   if lease.identity!=(row['parentDevice'],row['parentInode']) or lease.lock_identity!=(row['lockDevice'],row['lockInode']):fail()
   leases[group]=lease
  v.bind_databases(leases['original'],leases.get('restored'));roots={g:{'runtimeRoot':v.mapping()[g],'excluded':[]} for g in groups}
  for role in roles:
   if v._barriers.get(role,{}).get('phase')!='installed':fail()
   a,t=v._observe(role);held=os.fstat(fds['anchors'][role]);body=canonical(v._body(role,v._barriers[role]['nonce']))
   if t is None or ident(t)!=ident(a) or ident(held)!=ident(a) or not protected(held,links=2) or os.pread(fds['anchors'][role],8193,0)!=body:fail()
   group,kind=role.split('.');suffix='.lock' if kind=='activation' else '.first-setup.json.lock'
   roots[group]['excluded'].append({'path':relative+suffix,'device':held.st_dev,'inode':held.st_ino,'mode':0o600,'nlink':2,'size':len(body),'sha256':hashlib.sha256(body).hexdigest()})
  v._check_dirs()
  authority={k:b[k] for k in ('operationId','targetRoot','parkedRoot','receiptPath','snapshotSha256','preflightSha256','helperSha256','runtimeInventorySha256')}
  return {'contract':'fixed-restore-owned-barriers-v1','stage':stage,'operationDigest':b['operationDigest'],'roots':roots,'authority':authority,'deploymentAuthorized':False}
 except (OSError,ValueError,TypeError,KeyError,Failure):
  raise Failure('ADMIN_RESTORE_OBSERVATION_INVALID') from None
