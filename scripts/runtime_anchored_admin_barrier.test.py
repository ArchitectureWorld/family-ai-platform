import hashlib,json,os,subprocess,sys,tempfile,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parent))
import runtime_anchored_admin_barrier as module

def canonical(v):return (json.dumps(v,sort_keys=True,separators=(',',':'))+'\n').encode()
class Anchored(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.base=Path(self.tmp.name)
  self.root=self.base/'runtime';self.root.mkdir(mode=0o700);self.parent=self.root/'config';self.parent.mkdir(mode=0o700)
  self.state=self.base/'state';self.state.mkdir(mode=0o700);self.gate=self.state/'controller.lock';self.gate.touch(mode=0o600)
  ident=lambda p:[p.stat().st_dev,p.stat().st_ino]
  self.binding={'scope':'fixture-rehearsal','stateRoot':str(self.state),'stateIdentity':ident(self.state),'controllerIdentity':ident(self.gate),'runtimeRoot':str(self.root),'rootIdentity':ident(self.root),'activationRelativePath':'config/activation.json','parentIdentity':ident(self.parent),'operationId':'fixture-operation','toolContractHash':'a'*64}
  self.binding['operationDigest']=hashlib.sha256(canonical(self.binding)).hexdigest()
  self.targets=[self.parent/'activation.json.lock',self.parent/'activation.json.first-setup.json.lock']
 def controller(self):
  c=module.Controller(self.binding);self.addCleanup(c.close);return c
 def test_hold_release(self):
  c=self.controller();c.hold()
  self.assertTrue(all(p.stat().st_nlink==2 for p in self.targets))
  c.release();self.assertFalse(any(p.exists() for p in self.targets));self.assertFalse(any(self.state.glob('anchor-*')))
 def test_guard_blocks_second_controller(self):
  c=self.controller()
  with self.assertRaises(module.Failure):self.controller()
  c.close();self.controller().close()
 def test_existing_cli_lock_untouched(self):
  self.targets[0].touch(mode=0o600);inode=self.targets[0].stat().st_ino;c=self.controller()
  with self.assertRaises(module.Failure):c.hold()
  self.assertEqual(self.targets[0].stat().st_ino,inode);self.assertEqual(self.targets[0].read_bytes(),b'')
 def test_reopen_and_release(self):
  c=self.controller();c.hold();c.close();d=self.controller();d.hold();d.release();self.assertFalse(any(p.exists() for p in self.targets))
 def test_binding_change_rejected(self):
  c=self.controller();c.close();self.binding['operationId']='other-operation';self.binding['operationDigest']=hashlib.sha256(canonical({k:v for k,v in self.binding.items() if k!='operationDigest'})).hexdigest()
  with self.assertRaises(module.Failure):self.controller()
 def test_torn_record_refused(self):
  c=self.controller();c.hold();c.close();first=sorted(self.state.glob('event-*.json'))[0];first.write_bytes(b'{')
  with self.assertRaises(module.Failure):self.controller()
  self.assertTrue(all(p.exists() for p in self.targets))
 def test_unknown_anchor_preserved(self):
  (self.state/'anchor-activation').write_bytes(b'unknown');(self.state/'anchor-activation').chmod(0o600)
  with self.assertRaises(module.Failure):self.controller().hold()
  self.assertEqual((self.state/'anchor-activation').read_bytes(),b'unknown');self.assertFalse(any(p.exists() for p in self.targets))
 def test_third_link_refused(self):
  c=self.controller();c.hold();os.link(self.targets[0],self.base/'extra')
  with self.assertRaises(module.Failure):c.release()
  self.assertTrue(all(p.exists() for p in self.targets))
 def crash(self,point,action='hold'):
  code='''import json,os,signal,sys
sys.path.insert(0,sys.argv[1]);import runtime_anchored_admin_barrier as m
binding=json.loads(sys.argv[2]);point=sys.argv[3];action=sys.argv[4]
c=m.Controller(binding)
append=c._append;publish=c._publish;link=m.os.link;unlink=m.os.unlink
def die():os.kill(os.getpid(),signal.SIGKILL)
def a(role,phase,*rest):
 append(role,phase,*rest)
 if role=='activation' and phase==point:die()
def p(name,value):
 publish(name,value)
 if point=='anchor-before-prepared' and name=='anchor-activation':die()
def l(*args,**kw):
 link(*args,**kw)
 if point=='link-before-installed':die()
def u(path,*args,**kw):
 unlink(path,*args,**kw)
 if point=='unlink-target' and path=='activation.json.lock':die()
 if point=='unlink-anchor' and path=='anchor-activation':die()
c._append=a;c._publish=p;m.os.link=l;m.os.unlink=u
getattr(c,action)()
'''
  p=subprocess.run([sys.executable,'-c',code,str(Path(__file__).parent),json.dumps(self.binding),point,action],capture_output=True,timeout=10)
  self.assertEqual(p.returncode,-9,p.stderr)
 def test_crash_before_prepared_preserves_unknown_anchor(self):
  self.crash('anchor-before-prepared')
  with self.assertRaises(module.Failure):self.controller()
  self.assertFalse(any(p.exists() for p in self.targets));self.assertTrue((self.state/'anchor-activation').exists())
 def test_crash_after_prepared_resumes_same_inode(self):
  self.crash('prepared');inode=(self.state/'anchor-activation').stat().st_ino
  c=self.controller();c.hold();self.assertEqual(self.targets[0].stat().st_ino,inode);c.release()
 def test_crash_after_link_before_installed_resumes(self):
  self.crash('link-before-installed');inode=self.targets[0].stat().st_ino
  c=self.controller();c.hold();self.assertEqual(self.targets[0].stat().st_ino,inode);c.release()
 def test_crash_after_installed_resumes(self):
  self.crash('installed');c=self.controller();c.hold();c.release()
 def test_crash_after_release_intent_never_reinstalls(self):
  c=self.controller();c.hold();c.close();self.crash('release-intent','release')
  d=self.controller()
  with self.assertRaises(module.Failure):d.hold()
  d.close();e=self.controller();e.release();self.assertFalse(any(p.exists() for p in self.targets))
 def test_crash_unlink_then_new_cli_lock_never_deleted(self):
  c=self.controller();c.hold();c.close();self.crash('unlink-target','release')
  fd=os.open(self.targets[0],os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600);os.close(fd);inode=self.targets[0].stat().st_ino
  d=self.controller();d.release();self.assertEqual(self.targets[0].stat().st_ino,inode);self.assertEqual(self.targets[0].read_bytes(),b'');self.assertFalse(self.targets[1].exists())
 def test_crash_after_target_released_finishes(self):
  c=self.controller();c.hold();c.close();self.crash('target-released','release');self.controller().release();self.assertFalse(any(self.state.glob('anchor-*')))
 def test_crash_after_anchor_unlink_only_finishes_closed(self):
  c=self.controller();c.hold();c.close();self.crash('unlink-anchor','release');self.controller().release();self.assertFalse(any(self.state.glob('anchor-*')))
 def test_inherited_guard_child_blocks_reopen_after_parent_close(self):
  c=self.controller();child=subprocess.Popen([sys.executable,'-c','import sys;sys.stdin.read()'],stdin=subprocess.PIPE,pass_fds=(c.guard_fd,))
  try:
   c.close()
   with self.assertRaises(module.Failure):self.controller()
  finally:child.kill();child.wait(timeout=5);child.stdin.close()
  self.controller().close()
 def test_guard_survives_actual_supervisor_death(self):
  ready=self.base/'ready';code='''import json,os,subprocess,sys,time
sys.path.insert(0,sys.argv[1]);import runtime_anchored_admin_barrier as m
c=m.Controller(json.loads(sys.argv[2]));p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(15)'],pass_fds=(c.guard_fd,),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
open(sys.argv[3],'w').write(str(p.pid))
time.sleep(15)
'''
  p=subprocess.Popen([sys.executable,'-c',code,str(Path(__file__).parent),json.dumps(self.binding),str(ready)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  import time,signal
  end=time.monotonic()+5
  while not ready.exists() and time.monotonic()<end:time.sleep(.02)
  self.assertTrue(ready.exists());child=int(ready.read_text())
  try:
   p.kill();p.wait(timeout=3)
   with self.assertRaises(module.Failure):self.controller()
  finally:
   if p.poll() is None:p.kill();p.wait()
   os.kill(child,signal.SIGKILL)
  # Orphan child termination is asynchronous.
  end=time.monotonic()+3
  while True:
   try:self.controller().close();break
   except module.Failure:
    if time.monotonic()>end:raise
    time.sleep(.02)

 def test_recovery_resyncs_loaded_journal_before_new_effects(self):
  from unittest.mock import patch
  c=self.controller();c.hold();c.close();seen=[];original=os.fsync
  def sync(fd):seen.append(os.fstat(fd).st_ino);return original(fd)
  with patch('os.fsync',side_effect=sync):d=self.controller()
  self.assertIn(self.state.stat().st_ino,seen)
  for p in self.state.glob('event-*.json'):self.assertIn(p.stat().st_ino,seen)
  d.close()
 def test_closed_ledger_does_not_ignore_reappearing_anchor(self):
  c=self.controller();c.hold();c.release();c.close();(self.state/'anchor-activation').write_bytes(b'unknown');(self.state/'anchor-activation').chmod(0o600)
  with self.assertRaises(module.Failure):self.controller()
  self.assertEqual((self.state/'anchor-activation').read_bytes(),b'unknown')
 def test_accidental_unlock_rejects_mutation_before_anchor_creation(self):
  import fcntl
  c=self.controller();fd=c.guard_fd;fcntl.flock(fd,fcntl.LOCK_UN)
  with self.assertRaises(module.Failure):c.hold()
  self.assertFalse(any(self.state.glob('anchor-*')));self.assertFalse(any(p.exists() for p in self.targets))
 def test_other_controller_lock_is_not_mistaken_for_own_ofd(self):
  import fcntl
  c=self.controller();fcntl.flock(c.guard_fd,fcntl.LOCK_UN);d=self.controller()
  with self.assertRaises(module.Failure):c.hold()
  d.hold();d.release()
 def test_unlock_before_release_preserves_all_target_files(self):
  import fcntl
  c=self.controller();c.hold();fcntl.flock(c.guard_fd,fcntl.LOCK_UN)
  with self.assertRaises(module.Failure):c.release()
  self.assertTrue(all(p.exists() for p in self.targets))
if __name__=='__main__':unittest.main()
