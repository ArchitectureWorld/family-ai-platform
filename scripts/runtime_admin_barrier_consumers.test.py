import hashlib,json,os,subprocess,sys,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).parent))
import runtime_anchored_admin_barrier as module

class AdminObservation(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.base=Path(self.tmp.name)
  self.root=self.base/'runtime';self.root.mkdir(mode=0o700);self.parent=self.root/'config';self.parent.mkdir(mode=0o700)
  self.state=self.base/'state';self.state.mkdir(mode=0o700);self.gate=self.state/'controller.lock';self.gate.touch(mode=0o600)
  ident=lambda p:[p.stat().st_dev,p.stat().st_ino]
  b={'scope':'fixture-rehearsal','stateRoot':str(self.state),'stateIdentity':ident(self.state),'controllerIdentity':ident(self.gate),'runtimeRoot':str(self.root),'rootIdentity':ident(self.root),'activationRelativePath':'config/activation.json','parentIdentity':ident(self.parent),'operationId':'fixture-operation','toolContractHash':'a'*64}
  b['operationDigest']=module.digest(b);self.c=module.Controller(b);self.addCleanup(self.c.close);self.c.hold()
 def observation(self):
  self.assertTrue(hasattr(self.c,'observation'),'fixed read-only observer is not yet implemented')
  return self.c.observation()
 def test_readonly_observer_proves_exact_owned_files(self):
  context=self.observation()
  with patch('os.fsync',side_effect=AssertionError('observer must not fsync')),patch('os.unlink',side_effect=AssertionError('observer must not unlink')):
   result=module.validate_inherited_observation(context)
  self.assertEqual([x['path'] for x in result['excluded']],['config/activation.json.lock','config/activation.json.first-setup.json.lock'])
  self.assertTrue(all(x['mode']==0o600 and x['nlink']==2 for x in result['excluded']))
 def test_observer_requires_actual_inherited_descriptors_in_child(self):
  context=self.observation();fds=context['fds'];flat=[fds[k] for k in ['state','root','parent','guard']]+list(fds['anchors'].values())
  code='import json,sys;sys.path.insert(0,sys.argv[1]);import runtime_anchored_admin_barrier as m;print(json.dumps(m.validate_inherited_observation(json.loads(sys.argv[2]))))'
  p=subprocess.run([sys.executable,'-c',code,str(Path(__file__).parent),json.dumps(context)],pass_fds=flat,capture_output=True,text=True,timeout=5)
  self.assertEqual(p.returncode,0,p.stderr);self.assertEqual(len(json.loads(p.stdout)['excluded']),2)
  p=subprocess.run([sys.executable,'-c',code,str(Path(__file__).parent),json.dumps(context)],capture_output=True,timeout=5);self.assertNotEqual(p.returncode,0)
 def test_unknown_exclusion_context_cannot_authorize_ignoring_other_file(self):
  context=self.observation();context['exclude']=['config/credential.json']
  with self.assertRaises(module.Failure):module.validate_inherited_observation(context)
 def test_missing_target_is_not_silently_filtered(self):
  context=self.observation();(self.parent/'activation.json.lock').unlink()
  with self.assertRaises(module.Failure):module.validate_inherited_observation(context)
 def test_complete_installed_ledger_required(self):
  context=self.observation();events=sorted(self.state.glob('event-*.json'));events[-1].unlink()
  with self.assertRaises(module.Failure):module.validate_inherited_observation(context)

# Actual SQLite/artifact integration; reuse synthetic fixture builder, not its tests.
import importlib.util
spec=importlib.util.spec_from_file_location('locked_fixture',Path(__file__).with_name('runtime_locked_consumer.test.py'))
fixture_module=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture_module)
class SnapshotIntegration(unittest.TestCase):
 def setUp(self):
  self.f=fixture_module.FixedConsumer('test_fixed_actions_only');self.f.setUp();self.addCleanup(self.f.doCleanups);f=self.f;f.make_restore()
  import re
  pre=f.root/'preflight';v=json.loads(pre.read_text());st=f.runtime.stat()
  v.update(manifestKind='runtime-backup-preflight-v1',phase='fixture-source-snapshot',runtime={'root':str(f.runtime),'device':st.st_dev,'inode':st.st_ino,'databasePath':f.path},sourceImage={'id':'sha256:'+'c'*64},controller={'sourceFiles':[],'definition':{'kind':'docker-compose'},'definitionSha256':'a'*64},sqlite={'schemaVersion':1},capability={'path':str(f.root/'cap'),'snapshotFormat':{'write':2},'release':{'capabilitySetId':'synthetic'}},rollbackRequired=False)
  sha=f.seal(pre,v);stop=f.root/'stop';e=json.loads(stop.read_text());e.update(phase='fixture-source-snapshot',expectedPreflightSha256=sha);f.seal(stop,e)
  docker=f.root/'bin/docker';s=docker.read_text();s=s.replace('assert sys.argv[1:3]==["inspect","--format"]',"from pathlib import Path\nif sys.argv[1:3]==['image','save']:\n Path(sys.argv[4]).write_bytes(b'synthetic archive');sys.exit(0)\nif sys.argv[1:3]==['image','load']:sys.exit(0)\nif sys.argv[1:3]==['image','inspect']:print('sha256:'+ 'c'*64);sys.exit(0)\nassert sys.argv[1:3]==['inspect','--format']");docker.write_text(s)
  repo,tools,toolsha=f.make_tool_repository();self.consumer_scripts=repo/'scripts'
  output=f.root/'output';output.mkdir(mode=0o700);self.output=output
  parent=f.runtime/'config';parent.mkdir(mode=0o700);(parent/'unrelated.lock').write_bytes(b'ordinary retained artifact');(parent/'unrelated.lock').chmod(0o600)
  state=f.root/'state';state.mkdir(mode=0o700);gate=state/'controller.lock';gate.touch(mode=0o600);ident=lambda p:[p.stat().st_dev,p.stat().st_ino]
  b={'scope':'fixture-rehearsal','stateRoot':str(state),'stateIdentity':ident(state),'controllerIdentity':ident(gate),'runtimeRoot':str(f.runtime),'rootIdentity':ident(f.runtime),'activationRelativePath':'config/activation.json','parentIdentity':ident(parent),'operationId':'fixture-release','toolContractHash':'a'*64};b['operationDigest']=module.digest(b);self.binding=b
  binding=f.root/'binding-input';binding.write_bytes(module.canonical(b));binding.chmod(0o600)
  self.args=['snapshot','--scope','fixture-rehearsal','--phase','fixture-source-snapshot','--release-id','fixture-release','--preflight',str(pre),'--expected-preflight-sha256',sha,'--stop-evidence',str(stop),'--runtime-root',str(f.runtime),'--output-root',str(output),'--backup-tool-manifest',str(tools),'--expected-backup-tool-manifest-sha256',toolsha,'--admin-barrier-binding',str(binding),'--expected-admin-barrier-binding-sha256',hashlib.sha256(binding.read_bytes()).hexdigest()]
 def run_snapshot(self):
  return subprocess.run([sys.executable,str(self.consumer_scripts/'runtime_locked_consumer.py'),*self.args],env=self.f.env,capture_output=True,text=True,timeout=30)
 def test_snapshot_excludes_only_owned_barriers_then_cleans_source(self):
  p=self.run_snapshot();self.assertEqual(p.returncode,0,p.stderr)
  snapshot=self.output/'snapshot';m=json.loads((snapshot/'manifest.json').read_text())
  self.assertEqual(m['manifestKind'],'runtime-snapshot-v2');self.assertEqual(m['formatVersion'],2)
  self.assertEqual(m['adminBarrierExclusions']['operationDigest'],self.binding['operationDigest'])
  self.assertEqual((snapshot/'payload/runtime/config/unrelated.lock').read_bytes(),b'ordinary retained artifact')
  for suffix in ['.lock','.first-setup.json.lock']:
   self.assertFalse((snapshot/('payload/runtime/config/activation.json'+suffix)).exists());self.assertFalse((self.f.runtime/('config/activation.json'+suffix)).exists())
  self.assertEqual(p.stdout.strip(),str(snapshot));self.assertFalse(list((self.f.root/'state').glob('anchor-*')))

 def test_cleanup_failure_does_not_forward_snapshot_success(self):
  code="import json,sys;sys.path.insert(0,sys.argv[1]);import runtime_locked_consumer as c\ndef stop(self):raise RuntimeError('synthetic cleanup failure')\nc.Controller.release=stop\nsys.exit(c.main(json.loads(sys.argv[2])))"
  p=subprocess.run([sys.executable,'-c',code,str(self.consumer_scripts),json.dumps(self.args)],env=self.f.env,capture_output=True,text=True,timeout=30)
  self.assertNotEqual(p.returncode,0);self.assertEqual(p.stdout,'');self.assertTrue((self.output/'snapshot/manifest.json').exists());self.assertTrue((self.f.runtime/'config/activation.json.lock').exists())
  c=module.Controller(self.binding);c.release();c.close()
 def test_old_restore_refuses_new_exclusion_contract(self):
  f=self.f;m=json.loads((f.root/'snapshot/manifest.json').read_text());m['manifestKind']='runtime-snapshot-v2';m['formatVersion']=2;m['adminBarrierExclusions']={};f.seal(f.root/'snapshot/manifest.json',m)
  f.restore[f.restore.index('--expected-preflight-sha256')+1]=hashlib.sha256((f.root/'preflight').read_bytes()).hexdigest()
  p=subprocess.run([sys.executable,str(self.consumer_scripts/'runtime_locked_consumer.py'),*f.restore],env=f.env,capture_output=True,text=True,timeout=30)
  self.assertNotEqual(p.returncode,0);self.assertIn('ADMIN_SNAPSHOT_RESTORE_NOT_IMPLEMENTED',p.stderr);self.assertFalse((f.root/'.parked-fixture-release').exists())
 def test_child_output_is_bounded_and_not_forwarded(self):
  consumer=fixture_module.consumer
  with self.assertRaises(consumer.Rejection):consumer.captured_snapshot([sys.executable,'-c','print("x"*100000)'],dict(os.environ),())
 def test_snapshot_writer_child_retains_guard_after_supervisor_and_node_die(self):
  import time,signal
  f=self.f;ready=f.root/'image-ready';release=f.root/'image-release'
  docker=f.root/'bin/docker';text=docker.read_text();text=text.replace(" Path(sys.argv[4]).write_bytes(b'synthetic archive');sys.exit(0)"," import os,time\n Path("+repr(str(ready))+").write_text(str(os.getppid())+' '+str(os.getpid()))\n end=time.monotonic()+10\n while not Path("+repr(str(release))+").exists():\n  if time.monotonic()>end:sys.exit(20)\n  time.sleep(.02)\n Path(sys.argv[4]).write_bytes(b'synthetic archive');sys.exit(0)");docker.write_text(text)
  p=subprocess.Popen([sys.executable,str(self.consumer_scripts/'runtime_locked_consumer.py'),*self.args],env=f.env,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
  node=child=None
  try:
   end=time.monotonic()+10
   while not ready.exists() and time.monotonic()<end:time.sleep(.02)
   self.assertTrue(ready.exists());node,child=map(int,ready.read_text().split());p.kill();p.wait(timeout=3);os.kill(node,signal.SIGKILL)
   with self.assertRaises(module.Failure):module.Controller(self.binding)
   release.touch();end=time.monotonic()+5
   while True:
    try:c=module.Controller(self.binding);break
    except module.Failure:
     if time.monotonic()>end:raise
     time.sleep(.02)
   try:c.release()
   finally:c.close()
   self.assertFalse((self.output/'snapshot').exists());self.assertFalse((f.runtime/'config/activation.json.lock').exists())
  finally:
   release.touch(exist_ok=True)
   if p.poll() is None:p.kill();p.wait()
   for pid in (node,child):
    if pid:
     try:os.kill(pid,signal.SIGKILL)
     except ProcessLookupError:pass
   p.stdout.close();p.stderr.close()
if __name__=='__main__':unittest.main()
