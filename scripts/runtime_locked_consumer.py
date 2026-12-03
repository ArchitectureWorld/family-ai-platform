"""Fixed snapshot/restore supervisor; no caller-selected executable.

Gateway DB locks must already exist. Optional fixture admin barriers use only
their separately verified fixed anchored protocols.
"""
import hashlib
import selectors
import time
import stat
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from runtime_anchored_admin_barrier import Controller, validate_inherited_observation
from runtime_existing_lock import Lease, Pair, Failure, claim_existing

ROOT = Path(__file__).resolve().parent
CONTEXT = 'FAMILY_RUNTIME_LOCK_CONTEXT'
COMMON = {'--scope','--phase','--release-id','--preflight','--expected-preflight-sha256','--stop-evidence'}
OPTIONS = {
 'snapshot': COMMON | {'--runtime-root','--output-root','--backup-tool-manifest','--expected-backup-tool-manifest-sha256','--admin-barrier-binding','--expected-admin-barrier-binding-sha256'},
 'restore': COMMON | {'--exchange-capability','--snapshot','--target-runtime-root','--client-rollback-mode','--receipt','--candidate-manifest','--committed-exchange-receipt','--recovery-release-root','--recovery-instance-output','--materialization-receipt-output','--guard-handoff-manifest-output','--admin-restore-binding','--expected-admin-restore-binding-sha256'}
}
class Rejection(Exception): pass

def reject(code='RUNTIME_LOCK_CONTEXT_INVALID'):
 raise Rejection(code)

def parse_request(argv):
 if not argv or argv[0] not in OPTIONS or (len(argv)-1)%2: reject('RUNTIME_LOCK_ARGUMENTS_INVALID')
 action=argv[0]; args={}
 for key,value in zip(argv[1::2],argv[2::2]):
  if key not in OPTIONS[action] or key in args or not isinstance(value,str) or not value or '\x00' in value: reject('RUNTIME_LOCK_ARGUMENTS_INVALID')
  args[key]=value
 if args.get('--scope')=='formal-production': reject('FORMAL_WRITER_SCOPE_UNVERIFIED')
 if action=='restore' and args.get('--client-rollback-mode')=='read-only-recovery': reject('RECOVERY_REENTRY_UNSUPPORTED')
 if args.get('--scope')!='fixture-rehearsal': reject('RUNTIME_LOCK_ARGUMENTS_INVALID')
 root=args.get('--runtime-root' if action=='snapshot' else '--target-runtime-root')
 release=args.get('--release-id','')
 if not root or not os.path.isabs(root) or os.path.normpath(root)!=root or root=='/' or not re.fullmatch(r'[a-z0-9][a-z0-9._-]{2,63}',release): reject('RUNTIME_LOCK_ARGUMENTS_INVALID')
 return action,args

def context_for(action,stage,leases):
 if (action,stage) not in [('snapshot','snapshot'),('restore','prepare'),('restore','commit')]: reject()
 if len(leases)!=(2 if stage=='commit' else 1): reject()
 records=[]
 for lease in leases:
  lease.validate()
  records.append({'path':lease.path,'parentFd':lease.parent_fd,'lockFd':lease.lock_fd,'parentDevice':lease.identity[0],'parentInode':lease.identity[1],'lockDevice':lease.lock_identity[0],'lockInode':lease.lock_identity[1]})
 return {'version':1,'action':action,'stage':stage,'records':records}

def validate_context(context,paths):
 try:
  if not isinstance(context,dict) or set(context)!={'version','action','stage','records'} or context['version']!=1: reject()
  if (context['action'],context['stage']) not in [('snapshot','snapshot'),('restore','prepare'),('restore','commit')]: reject()
  rows=context['records']; expected=2 if context['stage']=='commit' else 1
  if not isinstance(rows,list) or len(rows)!=expected or not isinstance(paths,list) or len(paths)!=expected: reject()
  fields={'path','parentFd','lockFd','parentDevice','parentInode','lockDevice','lockInode'}
  fds=[]; original=[]
  for row in rows:
   if not isinstance(row,dict) or set(row)!=fields or not isinstance(row['path'],str): reject()
   for key in fields-{'path'}:
    if type(row[key]) is not int or row[key]<0: reject()
   for key in ['parentFd','lockFd']:
    if not 3<=row[key]<=255: reject()
    fds.append(row[key])
   original.append(row['path'])
  if len(set(fds))!=len(fds) or len(set(original))!=len(original) or any(not isinstance(p,str) for p in paths) or set(paths)!=set(original): reject()
  for row,path in zip(rows,paths):
   lease=Lease(row['path'],row['parentFd'],row['lockFd'])
   if lease.identity!=(row['parentDevice'],row['parentInode']) or lease.lock_identity!=(row['lockDevice'],row['lockInode']): reject()
   lease.validate(path)
 except (OSError,ValueError,TypeError,KeyError,Failure):
  reject()

def run_node(action,stage,leases,args):
 context=context_for(action,stage,leases)
 script='runtime-snapshot.mjs' if action=='snapshot' else 'runtime-restore.mjs'
 command=['node',str(ROOT/script)]+(['create'] if action=='snapshot' else [])+list(args)
 fds=tuple(fd for lease in leases for fd in (lease.parent_fd,lease.lock_fd))
 env=dict(os.environ);env[CONTEXT]=json.dumps(context,separators=(',',':'))
 # Parent and exact fixed consumer retain the same OFDs independently.
 return subprocess.run(command,env=env,pass_fds=fds,check=False).returncode

def protected_bytes(path,limit=65536):
 if not os.path.isabs(path) or os.path.normpath(path)!=path or os.path.realpath(path)!=path:reject('ADMIN_BINDING_INVALID')
 fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
 try:
  info=os.fstat(fd)
  if not stat.S_ISREG(info.st_mode) or info.st_uid!=1000 or info.st_gid!=1000 or stat.S_IMODE(info.st_mode)!=0o600 or info.st_nlink!=1 or info.st_size>limit:reject('ADMIN_BINDING_INVALID')
  raw=os.read(fd,limit+1)
  if len(raw)!=info.st_size:reject('ADMIN_BINDING_INVALID')
  return raw
 finally:os.close(fd)

def captured_snapshot(command,env,fds):
 p=subprocess.Popen(command,env=env,pass_fds=fds,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
 selector=selectors.DefaultSelector();buffers={p.stdout:bytearray(),p.stderr:bytearray()}
 for stream in buffers:selector.register(stream,selectors.EVENT_READ)
 deadline=time.monotonic()+180
 try:
  while selector.get_map():
   if time.monotonic()>deadline:reject('SNAPSHOT_CHILD_TIMEOUT')
   for key,_ in selector.select(1):
    part=os.read(key.fileobj.fileno(),4096)
    if not part:selector.unregister(key.fileobj);continue
    buffers[key.fileobj].extend(part)
    if sum(map(len,buffers.values()))>65536:reject('SNAPSHOT_CHILD_OUTPUT_LIMIT')
  if p.wait(timeout=5)!=0:reject('SNAPSHOT_CHILD_FAILED')
  return bytes(buffers[p.stdout])
 finally:
  selector.close()
  if p.poll() is None:p.kill();p.wait()
  p.stdout.close();p.stderr.close()

def anchored_snapshot(args,first):
 binding_path=args.get('--admin-barrier-binding');expected=args.get('--expected-admin-barrier-binding-sha256')
 if not binding_path or not expected or not re.fullmatch(r'[a-f0-9]{64}',expected):reject('ADMIN_BINDING_REQUIRED')
 raw=protected_bytes(binding_path,16384)
 if hashlib.sha256(raw).hexdigest()!=expected:reject('ADMIN_BINDING_DIGEST_MISMATCH')
 binding=json.loads(raw)
 if binding.get('runtimeRoot')!=args['--runtime-root'] or binding.get('operationId')!=args['--release-id']:reject('ADMIN_BINDING_SCOPE_MISMATCH')
 c=Controller(binding)
 try:
  c.hold();observation=c.observation();f=observation['fds']
  adminfds=[f[k] for k in ('state','root','parent','guard')]+list(f['anchors'].values())
  env=dict(os.environ);env[CONTEXT]=json.dumps(context_for('snapshot','snapshot',[first]));env['FAMILY_ADMIN_BARRIER_CONTEXT']=json.dumps(observation)
  childargs=[x for key,value in args.items() if key not in ('--admin-barrier-binding','--expected-admin-barrier-binding-sha256') for x in (key,value)]
  command=['node',str(ROOT/'runtime-snapshot.mjs'),'create',*childargs]
  result=json.loads(captured_snapshot(command,env,tuple([first.parent_fd,first.lock_fd]+adminfds)))
  final=os.path.join(args['--output-root'],'snapshot')
  if type(result) is not dict or set(result)!={'snapshotPath','manifestSha256','operationDigest'} or result['snapshotPath']!=final or result['operationDigest']!=binding['operationDigest']:reject('SNAPSHOT_RESULT_INVALID')
  manifest_path=os.path.join(final,'manifest.json');manifest_raw=protected_bytes(manifest_path);manifest=json.loads(manifest_raw)
  sha=hashlib.sha256(manifest_raw).hexdigest()
  if sha!=result['manifestSha256'] or protected_bytes(manifest_path+'.sha256')!=(sha+'  manifest.json\n').encode():reject('SNAPSHOT_RESULT_INVALID')
  if manifest.get('manifestKind')!='runtime-snapshot-v2' or manifest.get('formatVersion')!=2 or manifest.get('releaseId')!=args['--release-id'] or manifest.get('adminBarrierExclusions')!=validate_inherited_observation(observation):reject('SNAPSHOT_RESULT_INVALID')
  for row in manifest['adminBarrierExclusions']['excluded']:
   if os.path.lexists(os.path.join(final,'payload','runtime',row['path'])):reject('SNAPSHOT_RESULT_INVALID')
  first.validate();c.release();first.validate()
  print(final);return 0
 finally:c.close()

def anchored_restore(args):
 from runtime_admin_restore import RestoreCoordinator, restore_observation
 binding_path=args.get('--admin-restore-binding');expected=args.get('--expected-admin-restore-binding-sha256')
 if not binding_path or not isinstance(expected,str) or not re.fullmatch(r'[a-f0-9]{64}',expected):reject('RESTORE_BINDING_REQUIRED')
 raw=protected_bytes(binding_path,16384)
 if hashlib.sha256(raw).hexdigest()!=expected:reject('RESTORE_BINDING_DIGEST_MISMATCH')
 binding=json.loads(raw)
 if binding.get('targetRoot')!=args['--target-runtime-root'] or binding.get('operationId')!=args['--release-id'] or binding.get('receiptPath')!=args['--receipt'] or binding.get('preflightSha256')!=args['--expected-preflight-sha256']:reject('RESTORE_BINDING_SCOPE_MISMATCH')
 c=RestoreCoordinator(binding);leases=[]
 try:
  # Guard and durable physical mapping are established BEFORE pathname DB claims.
  roots=c.mapping();original=claim_existing(os.path.join(roots['original'],'data','gateway.sqlite'));leases.append(original)
  restored=None
  if 'restored' in roots:
   restored=claim_existing(os.path.join(roots['restored'],'data','gateway.sqlite'));leases.append(restored)
  c.bind_databases(original,restored)
  if c._business:
   c.complete_business();result=c.cleanup();print(json.dumps(result));return 0
  snapshot_path=os.path.join(args['--snapshot'],'manifest.json');snapshot_raw=protected_bytes(snapshot_path);snapshot=json.loads(snapshot_raw)
  if hashlib.sha256(snapshot_raw).hexdigest()!=binding['snapshotSha256'] or snapshot.get('runtimeInventorySha256')!=binding['runtimeInventorySha256'] or snapshot.get('manifestKind')!='runtime-snapshot-v2':reject('RESTORE_SNAPSHOT_BINDING_MISMATCH')
  if hashlib.sha256(protected_bytes(args['--preflight'])).hexdigest()!=binding['preflightSha256']:reject('RESTORE_PREFLIGHT_BINDING_MISMATCH')
  childargs=[x for key,value in args.items() if key not in ('--admin-restore-binding','--expected-admin-restore-binding-sha256') for x in (key,value)]
  def child(stage):
   observation=restore_observation(c,stage);f=observation['fds']
   role_roots=c.mapping();by_path={os.path.join(role_roots['original'],'data','gateway.sqlite'):original}
   if restored:by_path[os.path.join(role_roots['restored'],'data','gateway.sqlite')]=restored
   requested=[os.path.join(binding['targetRoot'],'data','gateway.sqlite')]
   if stage=='commit':requested.append(os.path.join(binding['parkedRoot'],'data','gateway.sqlite'))
   ordered=[by_path[p] for p in requested]
   env=dict(os.environ);env[CONTEXT]=json.dumps(context_for('restore',stage,ordered));env['FAMILY_RESTORE_ADMIN_CONTEXT']=json.dumps(observation)
   fds=[f[k] for k in ('state','common','receipt','guard')]+[fd for pair in f['roots'].values() for fd in pair]+list(f['anchors'].values())+[fd for row in f['databases'].values() for fd in (row['parentFd'],row['lockFd'])]
   result=json.loads(captured_snapshot(['node',str(ROOT/'runtime-restore.mjs'),*childargs],env,tuple(fds)))
   if type(result) is not dict or result.get('operationDigest')!=binding['operationDigest']:reject('RESTORE_CHILD_RESULT_INVALID')
   return result
  c.hold_original()
  if c._registered is None:
   c.begin_prepare();prepared=child('prepare')
   if set(prepared)!={'prepared','intentSha256','operationDigest'} or prepared['prepared'] is not True:reject('RESTORE_PREPARE_RESULT_INVALID')
   _,sha=c._sealed(binding['receiptPath']+'.intent.json')
   if prepared['intentSha256']!=sha:reject('RESTORE_PREPARE_RESULT_INVALID')
   c.register_parked();roots=c.mapping();restored=claim_existing(os.path.join(roots['restored'],'data','gateway.sqlite'));leases.append(restored);c.bind_databases(original,restored)
  c.hold_restored();c.exchange_ready();business=child('commit')
  if set(business)!={'receiptSha256','operationDigest','exchangeIntentSha256'} or business['exchangeIntentSha256']!=c._registered['intentSha256']:reject('RESTORE_COMMIT_RESULT_INVALID')
  _,sha=c._sealed(binding['receiptPath'])
  if business['receiptSha256']!=sha:reject('RESTORE_COMMIT_RESULT_INVALID')
  c.observe_exchange();c.complete_business();result=c.cleanup();print(json.dumps(result));return 0
 finally:
  for lease in reversed(leases):lease.close()
  c.close()

def execute(argv):
 action,args=parse_request(argv)
 if action=='restore' and ('--admin-restore-binding' in args or '--expected-admin-restore-binding-sha256' in args):return anchored_restore(args)
 runtime=args['--runtime-root' if action=='snapshot' else '--target-runtime-root']
 target=os.path.join(runtime,'data','gateway.sqlite')
 first=claim_existing(target);second=None
 try:
  if action=='snapshot':
   if '--admin-barrier-binding' in args or '--expected-admin-barrier-binding-sha256' in args:return anchored_snapshot(args,first)
   return run_node(action,'snapshot',[first],argv[1:])
  code=run_node(action,'prepare',[first],argv[1:])
  if code:return code
  first.validate()
  parked=os.path.join(os.path.dirname(runtime),'.parked-'+args['--release-id'],'data','gateway.sqlite')
  # Do not release/reacquire first: there must be no exclusion gap.
  second=claim_existing(parked)
  pair=Pair((target,parked),(first,second));pair.validate()
  code=run_node(action,'commit',[first,second],argv[1:])
  # Exchange may already have happened even when the child returned failure.
  try:pair.validate()
  except Failure:pair.validate((parked,target))
  return code
 finally:
  if second is not None:second.close()
  first.close()

def main(argv):
 try:
  if argv==['validate-restore-admin']:
   from runtime_admin_restore import validate_restore_observation
   raw=sys.stdin.buffer.read(32769)
   if len(raw)>32768:reject()
   print(json.dumps(validate_restore_observation(json.loads(raw))));return 0
  if argv==['validate-admin']:
   raw=sys.stdin.buffer.read(16385)
   if len(raw)>16384:reject()
   print(json.dumps(validate_inherited_observation(json.loads(raw))));return 0
  if argv==['validate']:
   raw=sys.stdin.buffer.read(16385)
   if len(raw)>16384:reject()
   value=json.loads(raw)
   if not isinstance(value,dict) or set(value)!={'context','paths'}:reject()
   validate_context(value['context'],value['paths'])
   print('RUNTIME_LOCK_OK');return 0
  return execute(argv)
 except Rejection as error:
  print(str(error),file=sys.stderr);return 1
 except Exception:
  print('RUNTIME_LOCK_FAILED',file=sys.stderr);return 1

if __name__=='__main__':sys.exit(main(sys.argv[1:]))
