import hashlib,json,os,shutil,subprocess,sys,tempfile,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parent))
import runtime_admin_restore as restore
from runtime_anchored_admin_barrier import canonical,digest
from runtime_existing_lock import claim_existing,LOCK_NAME

class FourBarrier(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.base=Path(self.tmp.name)
  self.root=self.base/'runtime';self.root.mkdir(mode=0o700);(self.root/'config').mkdir(mode=0o700);(self.root/'data').mkdir(mode=0o700);(self.root/'data'/LOCK_NAME).touch(mode=0o600)
  self.parked=self.base/'.parked-fixture-release';self.state=self.base/'state';self.state.mkdir(mode=0o700);gate=self.state/'controller.lock';gate.touch(mode=0o600)
  identity=lambda p:[p.stat().st_dev,p.stat().st_ino]
  self.binding={'version':1,'scope':'fixture-rehearsal','operationId':'fixture-release','stateRoot':str(self.state),'stateIdentity':identity(self.state),'controllerIdentity':identity(gate),'targetRoot':str(self.root),'targetIdentity':identity(self.root),'activationRelativePath':'config/activation.json','activationParentIdentity':identity(self.root/'config'),'parkedRoot':str(self.parked),'exchangeParentIdentity':identity(self.base),'snapshotSha256':'a'*64,'preflightSha256':'b'*64,'helperSha256':'c'*64,'toolContractHash':'d'*64,'runtimeInventorySha256':'e'*64,'receiptPath':str(self.base/'receipt'),'receiptParentIdentity':identity(self.base)}
  self.binding['operationDigest']=digest(self.binding)
 def open(self):
  c=restore.RestoreCoordinator(self.binding);self.addCleanup(c.close);return c
 def lock(self,path):
  l=claim_existing(str(path/'data/gateway.sqlite'));self.addCleanup(l.close);return l
 def seal(self,path,value):
  path.write_bytes(canonical(value));path.chmod(0o600);sha=hashlib.sha256(path.read_bytes()).hexdigest();side=Path(str(path)+'.sha256');side.write_text(sha+'  '+path.name+'\n');side.chmod(0o600);return sha
 def prepare(self,c):
  c.bind_databases(self.lock(self.root));c.hold_original();c.begin_prepare()
  self.parked.mkdir(mode=0o700);(self.parked/'config').mkdir(mode=0o700);(self.parked/'data').mkdir(mode=0o700);(self.parked/'data'/LOCK_NAME).touch(mode=0o600)
  value={'manifestKind':'runtime-exchange-intent-v2','formatVersion':2,'releaseId':'fixture-release','direction':'restore-previous','targetBasename':self.root.name,'parkedBasename':self.parked.name,'targetBeforeDevice':self.root.stat().st_dev,'targetBeforeInode':self.root.stat().st_ino,'restoredBeforeDevice':self.parked.stat().st_dev,'restoredBeforeInode':self.parked.stat().st_ino,'snapshotManifestSha256':'a'*64,'helperSha256':'c'*64}
  self.intent_sha=self.seal(self.base/'receipt.intent.json',value);c.register_parked();c.bind_databases(c.original_database,self.lock(self.parked));c.hold_restored();c.exchange_ready()
 def swap(self):
  # Actual Linux renameat2 exchange, no Docker or production roots.
  import ctypes
  libc=ctypes.CDLL(None,use_errno=True);rc=libc.renameat2(-100,os.fsencode(self.root),-100,os.fsencode(self.parked),2)
  if rc:raise OSError(ctypes.get_errno(),'renameat2')
 def receipt(self):
  return self.seal(self.base/'receipt',{'manifestKind':'runtime-restore-receipt-v1','formatVersion':1,'releaseId':'fixture-release','scope':'fixture-rehearsal','phase':'restore-previous','snapshotManifestSha256':'a'*64,'preflightSha256':'b'*64,'exchangeIntentSha256':self.intent_sha,'restoredRuntimeInode':self.root.stat().st_ino,'parkedRuntimeInode':self.parked.stat().st_ino,'runtimeInventorySha256':'e'*64})
 def test_four_barriers_exchange_business_then_cleanup(self):
  c=self.open();self.prepare(c)
  for root in [self.root,self.parked]:
   for suffix in ['.lock','.first-setup.json.lock']:self.assertEqual((root/('config/activation.json'+suffix)).stat().st_nlink,2)
  self.swap();c.observe_exchange();self.receipt();c.complete_business();self.assertTrue((self.root/'config/activation.json.lock').exists())
  c.cleanup();self.assertTrue((self.state/'cleanup-result.json').exists())
  for root in [self.root,self.parked]:self.assertFalse((root/'config/activation.json.lock').exists())
 def test_unknown_pre_registration_parked_refused_on_reentry(self):
  c=self.open();c.bind_databases(self.lock(self.root));c.hold_original();c.begin_prepare();self.parked.mkdir(mode=0o700);c.close()
  with self.assertRaises(restore.Failure):self.open()
  self.assertTrue((self.root/'config/activation.json.lock').exists())
 def test_existing_parked_not_adopted(self):
  self.parked.mkdir(mode=0o700)
  with self.assertRaises(restore.Failure):self.open()
 def test_exchange_ready_requires_actual_two_database_leases(self):
  c=self.open()
  with self.assertRaises(restore.Failure):c.exchange_ready()
 def reopen(self,c):
  c.original_database.close()
  if c.restored_database:c.restored_database.close()
  c.close();d=self.open();roots=d.mapping();d.bind_databases(self.lock(Path(roots['original'])),self.lock(Path(roots['restored'])) if 'restored' in roots else None);return d
 def test_reentry_before_exchange_keeps_original_roles(self):
  c=self.open();self.prepare(c);d=self.reopen(c);self.assertEqual(d.mapping()['original'],str(self.root));d.hold_original();d.hold_restored();d.exchange_ready();self.swap();d.observe_exchange();self.receipt();d.complete_business();d.cleanup()
 def test_exchange_without_observed_event_reconciles_actual_reverse(self):
  c=self.open();self.prepare(c);self.swap();d=self.reopen(c);self.assertEqual(d.mapping()['original'],str(self.parked));d.observe_exchange();self.receipt();d.complete_business();d.cleanup()
 def test_existing_business_receipt_reconciles_before_event(self):
  c=self.open();self.prepare(c);self.swap();c.observe_exchange();self.receipt();d=self.reopen(c);d.complete_business();d.cleanup()
 def test_foreign_runtime_identity_cannot_be_adopted(self):
  c=self.open();self.prepare(c);self.parked.rename(self.base/'foreign-old');self.parked.mkdir(mode=0o700)
  with self.assertRaises(restore.Failure):c.observe_exchange()
  self.assertTrue((self.root/'config/activation.json.lock').exists())
 def test_cleanup_reentry_preserves_new_cli_after_real_sigkill(self):
  c=self.open();self.prepare(c);self.swap();c.observe_exchange();self.receipt();c.complete_business();c.original_database.close();c.restored_database.close();c.close()
  code="""import json,os,signal,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1]);import runtime_admin_restore as m
from runtime_existing_lock import claim_existing
c=m.RestoreCoordinator(json.loads(sys.argv[2]));r=c.mapping();c.bind_databases(claim_existing(str(Path(r['original'])/'data/gateway.sqlite')),claim_existing(str(Path(r['restored'])/'data/gateway.sqlite')))
append=c._append
def hook(kind,data):
 append(kind,data)
 if kind=='barrier' and data['role']=='original.activation' and data['phase']=='target-released':os.kill(os.getpid(),signal.SIGKILL)
c._append=hook;c.cleanup()
"""
  p=subprocess.run([sys.executable,'-c',code,str(Path(__file__).parent),json.dumps(self.binding)],capture_output=True,timeout=10);self.assertEqual(p.returncode,-9,p.stderr)
  new=self.parked/'config/activation.json.lock';fd=os.open(new,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600);os.close(fd);inode=new.stat().st_ino
  d=self.open();roots=d.mapping();d.bind_databases(self.lock(Path(roots['original'])),self.lock(Path(roots['restored'])));d.cleanup();self.assertEqual(new.stat().st_ino,inode);self.assertEqual(new.read_bytes(),b'')
  with self.assertRaises(restore.Failure):d.hold_original()
 def test_controller_child_guard_blocks_reentry(self):
  c=self.open();p=subprocess.Popen([sys.executable,'-c','import sys;sys.stdin.read()'],stdin=subprocess.PIPE,pass_fds=(c.guard_fd,))
  try:
   c.close()
   with self.assertRaises(restore.Failure):self.open()
  finally:p.kill();p.wait(timeout=3);p.stdin.close()
  self.open().close()
 def test_ready_reentry_rechecks_current_four_barriers(self):
  c=self.open();self.prepare(c);(self.root/'config/activation.json.lock').unlink()
  with self.assertRaises(restore.Failure):c.exchange_ready()
 def test_observe_rejects_replaced_barrier_after_exchange(self):
  c=self.open();self.prepare(c);self.swap();path=self.parked/'config/activation.json.lock';path.unlink();path.touch(mode=0o600)
  with self.assertRaises(restore.Failure):c.observe_exchange()
  self.assertFalse(c._observed)
 def test_receipt_in_other_directory_must_be_fsynced_before_business_event(self):
  from unittest.mock import patch
  receipts=self.base/'receipts';receipts.mkdir(mode=0o700);self.binding['receiptPath']=str(receipts/'receipt');self.binding['receiptParentIdentity']=[receipts.stat().st_dev,receipts.stat().st_ino];self.binding['operationDigest']=digest({k:v for k,v in self.binding.items() if k!='operationDigest'})
  c=self.open();c.bind_databases(self.lock(self.root));c.hold_original();c.begin_prepare();self.parked.mkdir(mode=0o700);(self.parked/'config').mkdir(mode=0o700);(self.parked/'data').mkdir(mode=0o700);(self.parked/'data'/LOCK_NAME).touch(mode=0o600)
  self.intent_sha=self.seal(receipts/'receipt.intent.json',{'manifestKind':'runtime-exchange-intent-v2','formatVersion':2,'releaseId':'fixture-release','direction':'restore-previous','targetBasename':self.root.name,'parkedBasename':self.parked.name,'targetBeforeDevice':self.root.stat().st_dev,'targetBeforeInode':self.root.stat().st_ino,'restoredBeforeDevice':self.parked.stat().st_dev,'restoredBeforeInode':self.parked.stat().st_ino,'snapshotManifestSha256':'a'*64,'helperSha256':'c'*64})
  c.register_parked();c.bind_databases(c.original_database,self.lock(self.parked));c.hold_restored();c.exchange_ready();self.swap();c.observe_exchange();self.receipt()
  shutil.move(str(self.base/'receipt'),receipts/'receipt');shutil.move(str(self.base/'receipt.sha256'),receipts/'receipt.sha256')
  original=os.fsync
  def sync(fd):
   if os.fstat(fd).st_ino==receipts.stat().st_ino:raise OSError('synthetic receipt parent fsync')
   return original(fd)
  with patch('os.fsync',side_effect=sync),self.assertRaises(OSError):c.complete_business()
  self.assertIsNone(c._business);self.assertTrue((self.root/'config/activation.json.lock').exists())
 def test_receipt_inside_protected_roots_is_rejected(self):
  for path in (self.root/'receipt',self.parked/'receipt',self.state/'controller.lock'):
   b={**self.binding,'receiptPath':str(path)};b['operationDigest']=digest({k:v for k,v in b.items() if k!='operationDigest'})
   with self.assertRaises(restore.Failure):restore.RestoreCoordinator(b)
 def test_receipt_parent_identity_mismatch_rejected(self):
  b={**self.binding,'receiptParentIdentity':[1,2]};b['operationDigest']=digest({k:v for k,v in b.items() if k!='operationDigest'})
  with self.assertRaises(restore.Failure):restore.RestoreCoordinator(b)
 def test_business_receipt_file_fsync_failure_blocks_business_event(self):
  from unittest.mock import patch
  c=self.open();self.prepare(c);self.swap();c.observe_exchange();self.receipt();inode=(self.base/'receipt').stat().st_ino;original=os.fsync
  def sync(fd):
   if os.fstat(fd).st_ino==inode:raise OSError('synthetic receipt file fsync')
   return original(fd)
  with patch('os.fsync',side_effect=sync),self.assertRaises(OSError):c.complete_business()
  self.assertIsNone(c._business);self.assertTrue((self.root/'config/activation.json.lock').exists())
 def test_guard_unlock_cannot_advance_ready(self):
  import fcntl
  c=self.open();self.prepare(c);fcntl.flock(c.guard_fd,fcntl.LOCK_UN)
  with self.assertRaises(restore.Failure):c.exchange_ready()
 def test_database_roles_must_match_physical_directories(self):
  c=self.open();self.prepare(c)
  with self.assertRaises(Exception):c.bind_databases(c.restored_database,c.original_database)
 def test_intent_digest_mismatch_never_registers_parked(self):
  c=self.open();c.bind_databases(self.lock(self.root));c.hold_original();c.begin_prepare();self.parked.mkdir(mode=0o700);(self.parked/'config').mkdir(mode=0o700)
  self.seal(self.base/'receipt.intent.json',{'not':'the fixed intent'})
  with self.assertRaises(restore.Failure):c.register_parked()
  self.assertIsNone(c._registered)
if __name__=='__main__':unittest.main()
