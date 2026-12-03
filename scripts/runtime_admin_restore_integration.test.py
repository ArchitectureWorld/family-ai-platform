"""Actual SQLite/Node restore integration over synthetic Docker observations."""
import hashlib,importlib.util,json,os,sqlite3,subprocess,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parent))
from runtime_anchored_admin_barrier import canonical,digest
spec=importlib.util.spec_from_file_location('snapshot_fixture',Path(__file__).with_name('runtime_admin_barrier_consumers.test.py'))
fixture=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture)

class ActualRestore(unittest.TestCase):
 def setUp(self):
  self.snapshot=fixture.SnapshotIntegration('test_snapshot_excludes_only_owned_barriers_then_cleans_source');self.snapshot.setUp();self.addCleanup(self.snapshot.doCleanups)
  p=self.snapshot.run_snapshot();self.assertEqual(p.returncode,0,p.stderr);self.f=self.snapshot.f;f=self.f
  self.saved=self.snapshot.output/'snapshot';manifest=json.loads((self.saved/'manifest.json').read_text())
  db=sqlite3.connect(f.path);db.execute("UPDATE value SET v='candidate'");db.commit();db.close()
  stop=f.root/'stop';e=json.loads(stop.read_text());e['phase']='restore-previous';f.seal(stop,e)
  self.receipt=f.root/'restore-receipt';self.state=f.root/'restore-state';self.state.mkdir(mode=0o700);gate=self.state/'controller.lock';gate.touch(mode=0o600);identity=lambda p:[p.stat().st_dev,p.stat().st_ino]
  cap=json.loads((f.root/'cap').read_text());preflight_sha=hashlib.sha256((f.root/'preflight').read_bytes()).hexdigest()
  self.binding={'version':1,'scope':'fixture-rehearsal','operationId':'fixture-release','stateRoot':str(self.state),'stateIdentity':identity(self.state),'controllerIdentity':identity(gate),'targetRoot':str(f.runtime),'targetIdentity':identity(f.runtime),'activationRelativePath':'config/activation.json','activationParentIdentity':identity(f.runtime/'config'),'parkedRoot':str(f.root/'.parked-fixture-release'),'exchangeParentIdentity':identity(f.root),'snapshotSha256':hashlib.sha256((self.saved/'manifest.json').read_bytes()).hexdigest(),'preflightSha256':preflight_sha,'helperSha256':cap['helperSha256'],'toolContractHash':'d'*64,'runtimeInventorySha256':manifest['runtimeInventorySha256'],'receiptPath':str(self.receipt),'receiptParentIdentity':identity(f.root)}
  self.binding['operationDigest']=digest(self.binding);binding=f.root/'restore-binding-input';binding.write_bytes(canonical(self.binding));binding.chmod(0o600)
  self.args=list(f.restore)
  for key,value in [('--expected-preflight-sha256',preflight_sha),('--snapshot',str(self.saved)),('--receipt',str(self.receipt))]:self.args[self.args.index(key)+1]=value
  self.args+=['--admin-restore-binding',str(binding),'--expected-admin-restore-binding-sha256',hashlib.sha256(binding.read_bytes()).hexdigest()]
 def run_restore(self):
  return subprocess.run([sys.executable,str(Path(__file__).with_name('runtime_locked_consumer.py')),*self.args],env=self.f.env,capture_output=True,text=True,timeout=30)
 def test_actual_sqlite_four_barrier_exchange_and_cleanup(self):
  before=self.f.runtime.stat().st_ino;p=self.run_restore();self.assertEqual(p.returncode,0,p.stderr)
  self.assertNotEqual(self.f.runtime.stat().st_ino,before)
  db=sqlite3.connect(self.f.path);self.assertEqual(db.execute('SELECT v FROM value').fetchone()[0],'old');db.close()
  self.assertTrue(self.receipt.exists());result=json.loads((self.state/'cleanup-result.json').read_text());self.assertTrue(result['cleanupComplete']);self.assertFalse(result['deploymentAuthorized'])
  for root in [self.f.runtime,self.f.root/'.parked-fixture-release']:
   for suffix in ['.lock','.first-setup.json.lock']:self.assertFalse((root/('config/activation.json'+suffix)).exists())
 def rewrite_binding(self):
  self.binding['operationDigest']=digest({k:v for k,v in self.binding.items() if k!='operationDigest'});path=Path(self.args[self.args.index('--admin-restore-binding')+1]);path.write_bytes(canonical(self.binding));path.chmod(0o600);self.args[self.args.index('--expected-admin-restore-binding-sha256')+1]=hashlib.sha256(path.read_bytes()).hexdigest()
 def test_actual_exchange_child_retains_all_locks_after_dual_sigkill_and_resumes(self):
  import time,signal
  f=self.f;real=f.root/'exchange';wrapper=f.root/'exchange-wrapper';ready=f.root/'exchange-ready';release=f.root/'exchange-release';done=f.root/'exchange-done'
  wrapper.write_text('#!/usr/bin/env python3\nimport json,os,sys,time,subprocess\nfrom pathlib import Path\nc=json.loads(os.environ["FAMILY_RESTORE_ADMIN_CONTEXT"]);f=c["fds"]\nfds=[f[k] for k in ("state","common","receipt","guard")]+[fd for pair in f["roots"].values() for fd in pair]+list(f["anchors"].values())+[fd for row in f["databases"].values() for fd in (row["parentFd"],row["lockFd"])]\nPath('+repr(str(ready))+').write_text(str(os.getppid())+" "+str(os.getpid()))\nend=time.monotonic()+12\nwhile not Path('+repr(str(release))+').exists():\n if time.monotonic()>end:sys.exit(20)\n time.sleep(.02)\nsubprocess.run(['+repr(str(real))+',*sys.argv[1:]],check=True,pass_fds=tuple(fds))\nPath('+repr(str(done))+').touch()\n');wrapper.chmod(0o700)
  cap=json.loads((f.root/'cap').read_text());cap['helperPath']=str(wrapper);cap['helperSha256']=hashlib.sha256(wrapper.read_bytes()).hexdigest();f.seal(f.root/'cap',cap);self.binding['helperSha256']=cap['helperSha256'];self.rewrite_binding()
  p=subprocess.Popen([sys.executable,str(Path(__file__).with_name('runtime_locked_consumer.py')),*self.args],env=f.env,stdout=subprocess.PIPE,stderr=subprocess.PIPE);node=helper=None
  try:
   end=time.monotonic()+10
   while not ready.exists() and time.monotonic()<end:time.sleep(.02)
   self.assertTrue(ready.exists());node,helper=map(int,ready.read_text().split());p.kill();p.wait(timeout=3);os.kill(node,signal.SIGKILL)
   with self.assertRaises(restore_module.Failure):restore_module.RestoreCoordinator(self.binding)
   from runtime_existing_lock import claim_existing
   for root in [f.runtime,f.root/'.parked-fixture-release']:
    with self.assertRaises(Exception):claim_existing(str(root/'data/gateway.sqlite'))
    for suffix in ['.lock','.first-setup.json.lock']:
     with self.assertRaises(FileExistsError):os.open(root/('config/activation.json'+suffix),os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
   release.touch();end=time.monotonic()+5
   while not done.exists() and time.monotonic()<end:time.sleep(.02)
   self.assertTrue(done.exists());time.sleep(.1);before=f.runtime.stat().st_ino;retry=self.run_restore();self.assertEqual(retry.returncode,0,retry.stderr);self.assertEqual(f.runtime.stat().st_ino,before)
  finally:
   release.touch(exist_ok=True)
   if p.poll() is None:p.kill();p.wait()
   if helper and not done.exists():
    try:os.kill(helper,signal.SIGKILL)
    except ProcessLookupError:pass
   if node:
    try:os.kill(node,signal.SIGKILL)
    except ProcessLookupError:pass
   p.stdout.close();p.stderr.close()
 def test_receipt_written_before_business_event_actual_retry_does_not_reexchange(self):
  code="import json,os,signal,sys;sys.path.insert(0,sys.argv[1]);import runtime_admin_restore as r;import runtime_locked_consumer as c\ndef stop(self):os.kill(os.getpid(),signal.SIGKILL)\nr.RestoreCoordinator.complete_business=stop\nsys.exit(c.main(json.loads(sys.argv[2])))"
  p=subprocess.run([sys.executable,'-c',code,str(Path(__file__).parent),json.dumps(self.args)],env=self.f.env,capture_output=True,text=True,timeout=30);self.assertEqual(p.returncode,-9,p.stderr);self.assertTrue(self.receipt.exists());self.assertEqual(p.stdout,'')
  before=self.f.runtime.stat().st_ino;sha=hashlib.sha256(self.receipt.read_bytes()).hexdigest();retry=self.run_restore();self.assertEqual(retry.returncode,0,retry.stderr);self.assertEqual(self.f.runtime.stat().st_ino,before);self.assertEqual(hashlib.sha256(self.receipt.read_bytes()).hexdigest(),sha)
 def test_actual_partial_cleanup_retry_preserves_new_active_cli_lock(self):
  code="import json,os,signal,sys;sys.path.insert(0,sys.argv[1]);import runtime_admin_restore as r;import runtime_locked_consumer as c\noriginal=r.RestoreCoordinator._append\ndef hook(self,kind,data):\n original(self,kind,data)\n if kind=='barrier' and data['role']=='restored.activation' and data['phase']=='target-released':os.kill(os.getpid(),signal.SIGKILL)\nr.RestoreCoordinator._append=hook\nsys.exit(c.main(json.loads(sys.argv[2])))"
  p=subprocess.run([sys.executable,'-c',code,str(Path(__file__).parent),json.dumps(self.args)],env=self.f.env,capture_output=True,text=True,timeout=30);self.assertEqual(p.returncode,-9,p.stderr);path=self.f.runtime/'config/activation.json.lock';fd=os.open(path,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600);os.close(fd);inode=path.stat().st_ino
  retry=self.run_restore();self.assertEqual(retry.returncode,0,retry.stderr);self.assertEqual(path.stat().st_ino,inode);self.assertEqual(path.read_bytes(),b'')

core_spec=importlib.util.spec_from_file_location('restore_core_fixture',Path(__file__).with_name('runtime_admin_restore.test.py'))
core_fixture=importlib.util.module_from_spec(core_spec);core_spec.loader.exec_module(core_fixture)
import runtime_admin_restore as restore_module
class RestoreObservation(unittest.TestCase):
 def setUp(self):
  self.f=core_fixture.FourBarrier('test_existing_parked_not_adopted');self.f.setUp();self.addCleanup(self.f.doCleanups);self.c=self.f.open();self.f.prepare(self.c)
 def context(self):
  self.assertTrue(hasattr(restore_module,'restore_observation'),'read-only four-barrier observer missing')
  return restore_module.restore_observation(self.c,'commit')
 def test_four_barrier_observer_is_readonly_and_follows_physical_swap(self):
  from unittest.mock import patch
  context=self.context()
  with patch('os.fsync',side_effect=AssertionError('read-only observer must not fsync')):proof=restore_module.validate_restore_observation(context)
  self.assertEqual(proof['roots']['original']['runtimeRoot'],str(self.f.root));self.f.swap()
  with patch('os.fsync',side_effect=AssertionError('read-only observer must not fsync')):proof=restore_module.validate_restore_observation(context)
  self.assertEqual(proof['roots']['original']['runtimeRoot'],str(self.f.parked));self.assertEqual(proof['roots']['restored']['runtimeRoot'],str(self.f.root))
 def test_child_requires_actual_guard_root_anchor_and_database_fds(self):
  context=self.context();f=context['fds'];fds=[f[k] for k in ('state','common','receipt','guard')]+[fd for pair in f['roots'].values() for fd in pair]+list(f['anchors'].values())+[fd for row in f['databases'].values() for fd in (row['parentFd'],row['lockFd'])]
  p=subprocess.run([sys.executable,str(Path(__file__).with_name('runtime_locked_consumer.py')),'validate-restore-admin'],input=json.dumps(context),text=True,capture_output=True,pass_fds=fds,timeout=5)
  self.assertEqual(p.returncode,0,p.stderr);self.assertEqual(len(json.loads(p.stdout)['roots']),2)
  p=subprocess.run([sys.executable,str(Path(__file__).with_name('runtime_locked_consumer.py')),'validate-restore-admin'],input=json.dumps(context),text=True,capture_output=True,timeout=5);self.assertNotEqual(p.returncode,0)
 def test_missing_actual_barrier_rejects_child_proof(self):
  context=self.context();(self.f.root/'config/activation.json.lock').unlink()
  with self.assertRaises(restore_module.Failure):restore_module.validate_restore_observation(context)
 def test_commit_requires_durable_exchange_ready_not_context_claim(self):
  context=self.context();sorted(self.f.state.glob('event-*.json'))[-1].unlink()
  with self.assertRaises(restore_module.Failure):restore_module.validate_restore_observation(context)
if __name__=='__main__':unittest.main()
