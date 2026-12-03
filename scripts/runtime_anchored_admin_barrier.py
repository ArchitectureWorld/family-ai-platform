"""Fixed fixture-only anchored admin barriers. No CLI, swap or arbitrary cleanup.

The binding is supplied by a trusted external caller, never inferred from files.
This guards only cooperating processes inheriting the same controller OFD.
Torn events and unknown pre-registered anchors require manual investigation.
"""
import fcntl
import hashlib
import json
import os
import re
import secrets
import stat

ROLES = ('activation', 'first-setup')
PHASES = ('prepared', 'installed', 'release-intent', 'target-released', 'closed')
ZERO = '0' * 64

class Failure(Exception): pass

def fail(): raise Failure('ANCHORED_BARRIER_UNVERIFIED')
def canonical(value): return (json.dumps(value,sort_keys=True,separators=(',',':'))+'\n').encode('ascii')
def digest(value): return hashlib.sha256(canonical(value)).hexdigest()
def ident(s): return [s.st_dev,s.st_ino]
def protected(s,directory=False,links=None):
 return (s.st_uid==1000 and s.st_gid==1000 and stat.S_IMODE(s.st_mode)==(0o700 if directory else 0o600)
         and (stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode))
         and (links is None or s.st_nlink==links))
def identity(v):return type(v) is list and len(v)==2 and all(type(n) is int and n>=0 for n in v)
def canonical_path(p):return isinstance(p,str) and p.startswith('/') and not p.startswith('//') and p!='/' and '\0' not in p and os.path.normpath(p)==p and os.path.realpath(p)==p

class Controller:
 def __init__(self,binding):
  self._fds=[];self._claimed=False;self._closed=False;self._failed=False;self._pid=os.getpid();self._events=[];self._states={};self._head=ZERO
  try:
   keys={'scope','stateRoot','stateIdentity','controllerIdentity','runtimeRoot','rootIdentity','activationRelativePath','parentIdentity','operationId','operationDigest','toolContractHash'}
   if type(binding) is not dict or set(binding)!=keys or binding['scope']!='fixture-rehearsal':fail()
   if any(not identity(binding[k]) for k in ('stateIdentity','controllerIdentity','rootIdentity','parentIdentity')):fail()
   if not re.fullmatch(r'[a-z0-9][a-z0-9._-]{2,63}',binding['operationId']) or not re.fullmatch(r'[a-f0-9]{64}',binding['toolContractHash']):fail()
   if binding['operationDigest']!=digest({k:v for k,v in binding.items() if k!='operationDigest'}):fail()
   self._binding=json.loads(canonical(binding));self._state=binding['stateRoot'];self._root=binding['runtimeRoot'];relative=binding['activationRelativePath']
   if not canonical_path(self._state) or not canonical_path(self._root):fail()
   if os.path.commonpath([self._state,self._root]) in (self._state,self._root):fail()
   if not isinstance(relative,str) or len(relative)>512 or '\0' in relative or relative.startswith('/') or any(x in ('','.','..') for x in relative.split('/')) or relative.endswith('.lock'):fail()
   self._activation=os.path.join(self._root,relative);self._parent=os.path.dirname(self._activation)
   self._names={'activation':os.path.basename(self._activation)+'.lock','first-setup':os.path.basename(self._activation)+'.first-setup.json.lock'}
   flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC
   self._statefd=self._open(self._state,flags);self._rootfd=self._open(self._root,flags);self._parentfd=self._open(self._parent,flags)
   self._gatefd=self._open('controller.lock',os.O_RDWR|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=self._statefd)
   self._check_dirs()
   fcntl.flock(self._gatefd,fcntl.LOCK_EX|fcntl.LOCK_NB)
   self._claimed=True
   self._check_dirs()
   entries=set(os.listdir(self._statefd))
   if 'binding.json' not in entries:
    if entries!={'controller.lock'}:fail()
    self._publish('binding.json',binding)
   if self._read('binding.json',links=1)!=binding:fail()
   self._load()
  except (OSError,ValueError,TypeError,KeyError,Failure):
   self.close();raise Failure('ANCHORED_BARRIER_OPEN_FAILED') from None
 def _open(self,*args,**kwargs):
  fd=os.open(*args,**kwargs);self._fds.append(fd);return fd
 @property
 def guard_fd(self):
  self._check_dirs();return self._gatefd
 def _check_dirs(self):
  if self._closed or self._failed or os.getpid()!=self._pid:fail()
  for path,fd,key in ((self._state,self._statefd,'stateIdentity'),(self._root,self._rootfd,'rootIdentity'),(self._parent,self._parentfd,'parentIdentity')):
   if not canonical_path(path):fail()
   current=os.stat(path,follow_symlinks=False);opened=os.fstat(fd)
   if not protected(current,True) or not protected(opened,True) or ident(current)!=self._binding[key] or ident(opened)!=self._binding[key]:fail()
  if os.fstat(self._statefd).st_dev!=os.fstat(self._rootfd).st_dev:fail()
  path=self._parent
  while path!=self._root:
   if not protected(os.stat(path,follow_symlinks=False),True):fail()
   path=os.path.dirname(path)
  gate=os.fstat(self._gatefd);named=os.stat('controller.lock',dir_fd=self._statefd,follow_symlinks=False)
  if not protected(gate,links=1) or not protected(named,links=1) or ident(gate)!=self._binding['controllerIdentity'] or ident(named)!=ident(gate):fail()
  if self._claimed:
   probe=os.open('controller.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=self._statefd)
   try:
    if ident(os.fstat(probe))!=ident(gate):fail()
    try:fcntl.flock(probe,fcntl.LOCK_SH|fcntl.LOCK_NB)
    except BlockingIOError:pass
    else:fail()  # An independent SH succeeding means exclusion was lost.
    # Probe conflict alone could be another controller. This OFD must own EX.
    fcntl.flock(self._gatefd,fcntl.LOCK_EX|fcntl.LOCK_NB)
   finally:os.close(probe)

 def _read(self,name,links=1,resync=True):
  fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=self._statefd)
  try:
   s=os.fstat(fd)
   if not protected(s,links=links) or s.st_size>8192 or s.st_size<1:fail()
   raw=os.read(fd,8193);v=json.loads(raw)
   if canonical(v)!=raw:fail()
   if resync:os.fsync(fd)
   return v
  finally:os.close(fd)
 def _publish(self,name,value):
  self._check_dirs();raw=canonical(value)
  fd=os.open(name,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=self._statefd)
  try:
   if not protected(os.fstat(fd),links=1):fail()
   offset=0
   while offset<len(raw):
    n=os.write(fd,raw[offset:])
    if n<=0:fail()
    offset+=n
   os.fsync(fd)
  finally:os.close(fd)
  self._check_dirs();os.fsync(self._statefd)
 def _load(self,resync=True):
  names=set(os.listdir(self._statefd));fixed={'controller.lock','binding.json','anchor-activation','anchor-first-setup'}
  events=sorted(x for x in names if re.fullmatch(r'event-[0-9]{4}\.json',x))
  if len(events)>16 or names-fixed-set(events):fail()
  for seq,name in enumerate(events,1):
   if name!=f'event-{seq:04d}.json':fail()
   e=self._read(name,resync=resync)
   if set(e)!={'sequence','previous','operationDigest','role','phase','anchorIdentity','nonce','digest'}:fail()
   payload={k:v for k,v in e.items() if k!='digest'}
   if type(e['sequence']) is not int or e['sequence']!=seq or e['previous']!=self._head or e['operationDigest']!=self._binding['operationDigest'] or e['digest']!=digest(payload):fail()
   role=e['role'];old=self._states.get(role)
   if role not in ROLES or e['phase'] not in PHASES or not identity(e['anchorIdentity']) or not re.fullmatch(r'[0-9a-f]{64}',e['nonce']):fail()
   expected=PHASES.index(old['phase'])+1 if old else 0
   if PHASES.index(e['phase'])!=expected or old and (e['anchorIdentity']!=old['anchorIdentity'] or e['nonce']!=old['nonce']):fail()
   self._events.append(e);self._states[role]=e;self._head=e['digest']
  for role in ROLES:
   if f'anchor-{role}' in names and (role not in self._states or self._states[role]['phase']=='closed'):fail()
  self._check_dirs()
  if resync:os.fsync(self._statefd)
 def _append(self,role,phase,identity_value,nonce):
  e={'sequence':len(self._events)+1,'previous':self._head,'operationDigest':self._binding['operationDigest'],'role':role,'phase':phase,'anchorIdentity':identity_value,'nonce':nonce}
  e['digest']=digest(e);self._publish(f"event-{e['sequence']:04d}.json",e)
  self._events.append(e);self._states[role]=e;self._head=e['digest']
 def _body(self,role,nonce):
  return {'version':1,'purpose':'anchored-admin-barrier','role':role,'operationDigest':self._binding['operationDigest'],'nonce':nonce}
 def _target(self,role):
  try:return os.stat(self._names[role],dir_fd=self._parentfd,follow_symlinks=False)
  except FileNotFoundError:return None
 def _observe(self,role,allow_missing=False):
  self._check_dirs();e=self._states[role];name=f'anchor-{role}'
  try:fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=self._statefd)
  except FileNotFoundError:
   if allow_missing:return None,self._target(role)
   fail()
  try:
   s=os.fstat(fd)
   if not protected(s) or s.st_nlink not in (1,2) or ident(s)!=e['anchorIdentity'] or s.st_size>8192 or os.read(fd,8193)!=canonical(self._body(role,e['nonce'])):fail()
   named=os.stat(name,dir_fd=self._statefd,follow_symlinks=False)
   if ident(named)!=ident(s) or not protected(named):fail()
   target=self._target(role);same=target is not None and ident(target)==ident(s)
   if s.st_nlink!=(2 if same else 1) or same and not protected(target):fail()
   return s,target
  finally:os.close(fd)
 def hold(self):
  try:
   self._check_dirs()
   if any(e['phase'] in PHASES[2:] for e in self._states.values()):fail()
   for role in ROLES:
    if role not in self._states:
     nonce=secrets.token_hex(32);self._publish(f'anchor-{role}',self._body(role,nonce))
     s=os.stat(f'anchor-{role}',dir_fd=self._statefd,follow_symlinks=False)
     if not protected(s,links=1):fail()
     self._append(role,'prepared',ident(s),nonce)
    e=self._states[role];anchor,target=self._observe(role)
    if e['phase']=='prepared':
     if target is None:
      os.link(f'anchor-{role}',self._names[role],src_dir_fd=self._statefd,dst_dir_fd=self._parentfd,follow_symlinks=False)
     elif ident(target)!=ident(anchor):fail()
     self._observe(role);os.fsync(self._parentfd)
     self._append(role,'installed',e['anchorIdentity'],e['nonce'])
    else:
     if target is None or ident(target)!=ident(anchor):fail()
   return {'held':True,'deploymentAuthorized':False}
  except (OSError,ValueError,TypeError,Failure):
   self._failed=True;raise Failure('ANCHORED_BARRIER_HOLD_FAILED') from None
 def release(self):
  try:
   self._check_dirs()
   # Prevalidate every extant prepared/installed anchor before changing either.
   for role,e in self._states.items():
    if e['phase'] in PHASES[:2]:
     anchor,target=self._observe(role)
     if e['phase']=='installed' and (target is None or ident(target)!=ident(anchor)):fail()
   for role in ROLES:
    e=self._states.get(role)
    if e is None:continue
    phase=e['phase']
    if phase=='closed':continue
    if phase=='prepared':
     # Not a completed barrier: retain evidence rather than guessing abort semantics.
     fail()
    if phase=='installed':
     self._append(role,'release-intent',e['anchorIdentity'],e['nonce']);phase='release-intent'
    if phase=='release-intent':
     anchor,target=self._observe(role)
     if target is not None and ident(target)==ident(anchor):
      os.unlink(self._names[role],dir_fd=self._parentfd)
     os.fsync(self._parentfd)
     self._append(role,'target-released',e['anchorIdentity'],e['nonce']);phase='target-released'
    if phase=='target-released':
     anchor,target=self._observe(role,allow_missing=True)
     if anchor is not None:
      if anchor.st_nlink!=1:fail()
      os.unlink(f'anchor-{role}',dir_fd=self._statefd)
     os.fsync(self._statefd);self._append(role,'closed',e['anchorIdentity'],e['nonce'])
   return {'released':True,'deploymentAuthorized':False}
  except (OSError,ValueError,TypeError,Failure):
   self._failed=True;raise Failure('ANCHORED_BARRIER_RELEASE_FAILED') from None
 def observation(self):
  self._check_dirs()
  if set(self._states)!=set(ROLES) or any(e['phase']!='installed' for e in self._states.values()):fail()
  anchors={}
  for role in ROLES:
   self._observe(role)
   anchors[role]=self._open(f'anchor-{role}',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=self._statefd)
  context={'version':1,'binding':self._binding,'fds':{'state':self._statefd,'root':self._rootfd,'parent':self._parentfd,'guard':self._gatefd,'anchors':anchors}}
  validate_inherited_observation(context)
  return json.loads(canonical(context))
 def close(self):
  if self._closed:return
  self._closed=True
  for fd in reversed(self._fds):os.close(fd)
  # Never LOCK_UN: inherited children must retain the same OFD exclusion.


def validate_inherited_observation(context):
 """Read-only inherited evidence. No recovery constructor, fsync or cleanup.

 Only fixed role paths derived from immutable binding may be excluded. This is
 an observation of owned files, never authority to publish/deploy or delete.
 """
 try:
  if type(context) is not dict or set(context)!={'version','binding','fds'} or type(context['version']) is not int or context['version']!=1:fail()
  b=context['binding'];fds=context['fds']
  keys={'scope','stateRoot','stateIdentity','controllerIdentity','runtimeRoot','rootIdentity','activationRelativePath','parentIdentity','operationId','operationDigest','toolContractHash'}
  if type(b) is not dict or set(b)!=keys or b['scope']!='fixture-rehearsal' or b['operationDigest']!=digest({k:v for k,v in b.items() if k!='operationDigest'}):fail()
  if any(not identity(b[k]) for k in ('stateIdentity','controllerIdentity','rootIdentity','parentIdentity')):fail()
  relative=b['activationRelativePath']
  if not isinstance(relative,str) or len(relative)>512 or relative.startswith('/') or '\0' in relative or any(p in ('','.','..') for p in relative.split('/')) or relative.endswith('.lock'):fail()
  if not canonical_path(b['stateRoot']) or not canonical_path(b['runtimeRoot']) or os.path.commonpath([b['stateRoot'],b['runtimeRoot']]) in (b['stateRoot'],b['runtimeRoot']):fail()
  if type(fds) is not dict or set(fds)!={'state','root','parent','guard','anchors'} or type(fds['anchors']) is not dict or set(fds['anchors'])!=set(ROLES):fail()
  allfds=[fds[x] for x in ('state','root','parent','guard')]+[fds['anchors'][r] for r in ROLES]
  if any(type(fd) is not int or not 3<=fd<=255 for fd in allfds) or len(set(allfds))!=len(allfds):fail()
  # Reuse only pure identity/ledger observers, never Controller.__init__ or writes.
  v=object.__new__(Controller);v._closed=False;v._failed=False;v._claimed=True;v._pid=os.getpid();v._fds=[]
  v._binding=b;v._state=b['stateRoot'];v._root=b['runtimeRoot'];v._activation=os.path.join(v._root,relative);v._parent=os.path.dirname(v._activation)
  v._statefd=fds['state'];v._rootfd=fds['root'];v._parentfd=fds['parent'];v._gatefd=fds['guard'];v._events=[];v._states={};v._head=ZERO
  v._names={'activation':os.path.basename(v._activation)+'.lock','first-setup':os.path.basename(v._activation)+'.first-setup.json.lock'}
  v._check_dirs()
  if v._read('binding.json',resync=False)!=b:fail()
  v._load(resync=False)
  if set(v._states)!=set(ROLES) or any(e['phase']!='installed' for e in v._states.values()):fail()
  excluded=[]
  for role in ROLES:
   anchor,target=v._observe(role);held=os.fstat(fds['anchors'][role]);e=v._states[role];body=canonical(v._body(role,e['nonce']))
   if target is None or ident(target)!=ident(anchor) or ident(held)!=ident(anchor) or not protected(held,links=2) or os.pread(fds['anchors'][role],8193,0)!=body:fail()
   suffix='.lock' if role=='activation' else '.first-setup.json.lock'
   excluded.append({'path':relative+suffix,'device':held.st_dev,'inode':held.st_ino,'mode':0o600,'nlink':2,'size':len(body),'sha256':hashlib.sha256(body).hexdigest()})
  v._check_dirs()
  return {'contract':'owned-admin-barriers-excluded-v1','operationDigest':b['operationDigest'],'runtimeRoot':b['runtimeRoot'],'excluded':excluded,'deploymentAuthorized':False}
 except (OSError,ValueError,TypeError,KeyError,Failure):
  raise Failure('ANCHORED_ADMIN_OBSERVATION_INVALID') from None
