import fcntl, importlib.util, json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parent))
import runtime_locked_consumer as consumer
import runtime_existing_lock as core

class FixedConsumer(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
  self.root=Path(self.tmp.name);self.runtime=self.root/'runtime';self.data=self.runtime/'data'
  self.runtime.mkdir(mode=0o700);self.data.mkdir(mode=0o700)
  self.path=str(self.data/'gateway.sqlite');(self.data/core.LOCK_NAME).touch(mode=0o600)
 def lease(self):
  v=core.claim_existing(self.path);self.addCleanup(v.close);return v
 def make_tool_repository(self):
  # Synthetic test-only source identity. Never use or mutate the host checkout's Git history.
  import hashlib,re,shutil
  source=Path(__file__).resolve().parent.parent
  paths=re.findall(r'"([^"]+)"',(source/'scripts/runtime-tool-manifest.mjs').read_text().split('const toolPaths = [',1)[1].split('];',1)[0])
  repo=self.root/'fixture-tools';repo.mkdir(mode=0o700)
  for path in paths:
   destination=repo/path;destination.parent.mkdir(parents=True,exist_ok=True)
   shutil.copy2(source/path,destination)
  env={k:v for k,v in os.environ.items() if not k.startswith('GIT_')}
  env.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL=os.devnull,GIT_AUTHOR_NAME='Synthetic fixture',GIT_AUTHOR_EMAIL='fixture@example.invalid',GIT_COMMITTER_NAME='Synthetic fixture',GIT_COMMITTER_EMAIL='fixture@example.invalid',GIT_AUTHOR_DATE='2000-01-01T00:00:00Z',GIT_COMMITTER_DATE='2000-01-01T00:00:00Z')
  def git(*args):
   return subprocess.check_output(['git','-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','-C',str(repo),*args],env=env,text=True,stderr=subprocess.PIPE).strip()
  template=self.root/'empty-git-template';template.mkdir(mode=0o700)
  git('init','-q','--template='+str(template));git('add','--',*paths);git('commit','-q','-m','Synthetic fixed-consumer tool fixture')
  revision=git('rev-parse','HEAD')
  (repo/'node_modules').symlink_to(source/'node_modules',target_is_directory=True)
  rows=[]
  for path in paths:
   mode,kind,obj=git('ls-tree',revision,'--',path).split('\t',1)[0].split()
   self.assertEqual(kind,'blob')
   rows.append({'path':path,'mode':mode,'objectId':obj,'sha256':hashlib.sha256((repo/path).read_bytes()).hexdigest()})
  tools=self.root/'tools';sha=self.seal(tools,{'manifestKind':'runtime-tool-manifest-v1','formatVersion':1,'sourceCommit':revision,'tools':rows})
  self.fixture_repository=repo
  return repo,tools,sha

 def test_fixture_tool_identity_has_real_commit_and_detects_drift(self):
  self.make_restore()
  self.assertTrue(hasattr(self,'make_tool_repository'),'fixture tool repository builder is required')
  repo,tools,sha=self.make_tool_repository()
  manifest=json.loads(tools.read_text())
  git=lambda *args:subprocess.check_output(['git','-C',str(repo),*args],text=True).strip()
  self.assertEqual(git('rev-parse','HEAD'),manifest['sourceCommit'])
  self.assertEqual(git('rev-list','--count','HEAD'),'1')
  self.assertEqual(git('remote'),'')
  source=Path(__file__).resolve().parent.parent
  for item in manifest['tools']:
   self.assertEqual((repo/item['path']).read_bytes(),(source/item['path']).read_bytes())
   self.assertEqual((repo/item['path']).stat().st_mode&0o777,(source/item['path']).stat().st_mode&0o777)
  self.assertEqual(git('ls-files').splitlines(),sorted(x['path'] for x in manifest['tools']))
  row=manifest['tools'][0]
  self.assertEqual(git('rev-parse','HEAD:'+row['path']),row['objectId'])
  args=['node',str(repo/'scripts/runtime-tool-manifest.mjs'),'verify','--repository',str(repo),'--manifest',str(tools),'--expected-sha256',sha]
  self.assertEqual(subprocess.run(args,capture_output=True).returncode,0)
  with (repo/row['path']).open('a') as f:f.write('\n# synthetic drift\n')
  p=subprocess.run(args,capture_output=True,text=True)
  self.assertNotEqual(p.returncode,0);self.assertIn('TOOL_DRIFT',p.stderr)

 def test_fixed_actions_only(self):
  for args in [[],['exec','/bin/sh'],['snapshot','--scope','formal-production'],['restore','--scope','formal-production']]:
   with self.assertRaises(consumer.Rejection):consumer.parse_request(args)
 def test_no_creation_on_missing_lock(self):
  (self.data/core.LOCK_NAME).unlink()
  with self.assertRaises(core.Failure):core.claim_existing(self.path)
  self.assertFalse((self.data/core.LOCK_NAME).exists())
 def test_inherited_context_validates_actual_ex(self):
  v=self.lease();ctx=consumer.context_for('snapshot','snapshot',[v]);consumer.validate_context(ctx,[self.path])
  fcntl.flock(v.lock_fd,fcntl.LOCK_UN)
  with self.assertRaises(consumer.Rejection):consumer.validate_context(ctx,[self.path])
 def test_context_cannot_map_unrelated_database(self):
  v=self.lease();ctx=consumer.context_for('snapshot','snapshot',[v])
  with self.assertRaises(consumer.Rejection):consumer.validate_context(ctx,[str(self.root/'other/gateway.sqlite')])
 def test_context_owns_no_authority_and_unknown_fields_reject(self):
  v=self.lease();ctx=consumer.context_for('snapshot','snapshot',[v]);ctx['approved']=True
  with self.assertRaises(consumer.Rejection):consumer.validate_context(ctx,[self.path])
 def test_validate_subprocess_real_descriptor(self):
  v=self.lease();ctx=consumer.context_for('snapshot','snapshot',[v])
  p=subprocess.run([sys.executable,str(Path(consumer.__file__)),'validate'],input=json.dumps({'context':ctx,'paths':[self.path]}),text=True,capture_output=True,pass_fds=(v.parent_fd,v.lock_fd))
  self.assertEqual(p.returncode,0,p.stderr);self.assertEqual(p.stdout,'RUNTIME_LOCK_OK\n')
  p=subprocess.run([sys.executable,str(Path(consumer.__file__)),'validate'],input=json.dumps({'context':ctx,'paths':[self.path]}),text=True,capture_output=True)
  self.assertNotEqual(p.returncode,0);self.assertNotIn(self.path,p.stderr)
 def test_node_validator_receives_same_ofd(self):
  v=self.lease();ctx=consumer.context_for('snapshot','snapshot',[v])
  script=Path(__file__).with_name('runtime-consumer-lock.mjs').as_uri()
  code=f"import {{requireConsumerLock}} from {json.dumps(script)}; const l=requireConsumerLock('snapshot','snapshot',{json.dumps([self.path])}); l.validate(); console.log('VALIDATED');"
  env={**os.environ,'FAMILY_RUNTIME_LOCK_CONTEXT':json.dumps(ctx)}
  p=subprocess.run(['node','--input-type=module','-e',code],env=env,text=True,capture_output=True,pass_fds=(v.parent_fd,v.lock_fd))
  self.assertEqual(p.returncode,0,p.stderr);self.assertEqual(p.stdout,'VALIDATED\n')
 def test_second_acquisition_keeps_original_locked(self):
  first=self.lease();parked=self.root/'parked';parked.mkdir(mode=0o700);(parked/core.LOCK_NAME).touch(mode=0o600)
  other=str(parked/'gateway.sqlite');second=core.claim_existing(other);self.addCleanup(second.close)
  ctx=consumer.context_for('restore','commit',[first,second]);consumer.validate_context(ctx,[self.path,other])
  for p in [self.path,other]:
   with self.assertRaises(core.Failure):core.claim_existing(p)
 def make_restore(self):
  import sqlite3, hashlib, datetime
  def seal(path,value):
   path.write_text(json.dumps(value)+'\n');path.chmod(0o600)
   digest=hashlib.sha256(path.read_bytes()).hexdigest();side=Path(str(path)+'.sha256');side.write_text(digest+'  '+path.name+'\n');side.chmod(0o600);return digest
  self.seal=seal
  snap=self.root/'snapshot';snap.mkdir(mode=0o700);(snap/'payload').mkdir(mode=0o700)
  source=snap/'payload/runtime';source.mkdir(mode=0o700);(source/'data').mkdir(mode=0o700);(source/'data'/core.LOCK_NAME).touch(mode=0o600)
  for path,value in [(Path(self.path),'old'),(source/'data/gateway.sqlite','restored')]:
   db=sqlite3.connect(path);db.executescript('CREATE TABLE schema_migrations(version INTEGER);INSERT INTO schema_migrations VALUES(1);CREATE TABLE value(v TEXT);');db.execute('INSERT INTO value VALUES(?)',(value,));db.commit();db.close();path.chmod(0o600)
  pre=self.root/'preflight';sha=seal(pre,{'scope':'fixture-rehearsal','releaseId':'fixture-release','runtime':{'root':str(self.runtime)}})
  lib=Path(__file__).with_name('runtime-release-lib.mjs').as_uri()
  inv=subprocess.run(['node','--input-type=module','-e',f'import {{inventoryDigest,inventoryTree}} from {json.dumps(lib)};console.log(inventoryDigest(inventoryTree({json.dumps(str(source))})));'],text=True,capture_output=True,check=True).stdout.strip()
  seal(snap/'manifest.json',{'releaseId':'fixture-release','expectedPreflightSha256':sha,'runtimeInventorySha256':inv,'schemaVersion':1})
  now=datetime.datetime.now(datetime.timezone.utc);iso=lambda d:d.isoformat(timespec='milliseconds').replace('+00:00','Z')
  e={'manifestKind':'runtime-stop-evidence-v1','formatVersion':1,'scope':'fixture-rehearsal','phase':'restore-previous','releaseId':'fixture-release','expectedPreflightSha256':sha,'capturedAt':iso(now),'expiresAt':iso(now+datetime.timedelta(minutes=5)),'controller':{'kind':'docker-compose','projectName':'fixture-project','service':'gateway','containerId':'b'*64,'imageId':'sha256:'+'c'*64,'createdAt':'2026-01-01T00:00:00Z','configSha256':'d'*64},'expectedBind':'none','listenerAbsent':True}
  stop=self.root/'stop';seal(stop,e)
  bindir=self.root/'bin';bindir.mkdir(mode=0o700)
  docker=bindir/'docker';docker.write_text('#!/usr/bin/env python3\nimport json,sys\nassert sys.argv[1:3]==["inspect","--format"]\nassert "Config" not in sys.argv[3]\nprint(json.dumps('+repr({'Id':'b'*64,'Image':'sha256:'+'c'*64,'Created':'2026-01-01T00:00:00Z','State':{'Running':False,'Restarting':False,'Paused':False,'Dead':False,'Pid':0}})+'))\n');docker.chmod(0o700)
  helper=self.root/'exchange';subprocess.run(['cc',str(Path(__file__).with_name('atomic-dir-exchange.c')),'-o',str(helper)],check=True,capture_output=True);helper.chmod(0o700)
  cap=self.root/'cap';seal(cap,{'targetParentDevice':self.root.stat().st_dev,'probeResult':'exchanged-and-restored','helperPath':str(helper),'helperSha256':hashlib.sha256(helper.read_bytes()).hexdigest()})
  self.env={**os.environ,'PATH':str(bindir)+':'+os.environ['PATH']}
  self.restore=['restore','--scope','fixture-rehearsal','--phase','restore-previous','--release-id','fixture-release','--preflight',str(pre),'--expected-preflight-sha256',sha,'--stop-evidence',str(stop),'--exchange-capability',str(cap),'--snapshot',str(snap),'--target-runtime-root',str(self.runtime),'--client-rollback-mode','previous-native','--receipt',str(self.root/'receipt')]
  return source
 def test_actual_restore_two_phase_sqlite_and_exchange(self):
  import sqlite3
  self.make_restore();before=self.runtime.stat().st_ino
  p=subprocess.run([sys.executable,consumer.__file__,*self.restore],env=self.env,text=True,capture_output=True,timeout=30)
  self.assertEqual(p.returncode,0,p.stderr)
  self.assertNotEqual(self.runtime.stat().st_ino,before);self.assertEqual((self.root/'.parked-fixture-release').stat().st_ino,before)
  db=sqlite3.connect(self.path);self.assertEqual(db.execute('SELECT v FROM value').fetchone()[0],'restored');db.close()
  lease=core.claim_existing(self.path);lease.close()
  self.assertEqual(json.loads((self.root/'receipt').read_text())['scope'],'fixture-rehearsal')
 def test_prepare_does_not_open_invalid_sqlite_before_second_lock(self):
  import hashlib
  source=self.make_restore();(source/'data/gateway.sqlite').write_bytes(b'not sqlite')
  lib=Path(__file__).with_name('runtime-release-lib.mjs').as_uri();inv=subprocess.check_output(['node','--input-type=module','-e',f'import {{inventoryDigest,inventoryTree}} from {json.dumps(lib)};console.log(inventoryDigest(inventoryTree({json.dumps(str(source))})));'],text=True).strip()
  manifest=self.root/'snapshot/manifest.json';m=json.loads(manifest.read_text());m['runtimeInventorySha256']=inv;self.seal(manifest,m)
  first=self.lease();old=os.environ.copy();os.environ.update(self.env)
  try:code=consumer.run_node('restore','prepare',[first],self.restore[1:])
  finally:os.environ.clear();os.environ.update(old)
  self.assertEqual(code,0);self.assertTrue((self.root/'receipt.intent.json').exists());self.assertFalse((self.root/'receipt').exists())
  with self.assertRaises(core.Failure):core.claim_existing(self.path)

 def test_exchange_helper_keeps_both_locks_after_supervisor_and_node_die_then_resume(self):
  import hashlib, signal, time
  self.make_restore()
  candidate=self.root/'candidate';committed=self.root/'committed'
  self.seal(candidate,{'releaseId':'fixture-release','runtimeInode':self.runtime.stat().st_ino})
  self.seal(committed,{'releaseId':'fixture-release','direction':'candidate-activated'})
  self.restore[self.restore.index('--phase')+1]='candidate-rollback'
  self.restore+=['--candidate-manifest',str(candidate),'--committed-exchange-receipt',str(committed)]
  stop=self.root/'stop';e=json.loads(stop.read_text());e['phase']='candidate-rollback';self.seal(stop,e)
  real=self.root/'exchange';wrapper=self.root/'exchange-wrapper';ready=self.root/'ready';release=self.root/'release';done=self.root/'done'
  wrapper.write_text('#!/usr/bin/env python3\nimport os,sys,time,subprocess,json\nfrom pathlib import Path\nsys.path.insert(0,'+repr(str(Path(consumer.__file__).parent))+')\nfrom runtime_locked_consumer import validate_context\nc=json.loads(os.environ["FAMILY_RUNTIME_LOCK_CONTEXT"])\nvalidate_context(c,[r["path"] for r in c["records"]])\nPath('+repr(str(ready))+').write_text(str(os.getppid()))\nend=time.monotonic()+10\nwhile not Path('+repr(str(release))+').exists():\n if time.monotonic()>end:sys.exit(20)\n time.sleep(.02)\nsubprocess.run(['+repr(str(real))+',*sys.argv[1:]],check=True,pass_fds=tuple(x for r in c["records"] for x in (r["parentFd"],r["lockFd"])))\nvalidate_context(c,list(reversed([r["path"] for r in c["records"]])))\nPath('+repr(str(done))+').touch()\n');wrapper.chmod(0o700)
  cap=self.root/'cap';v=json.loads(cap.read_text());v.update(helperPath=str(wrapper),helperSha256=hashlib.sha256(wrapper.read_bytes()).hexdigest());self.seal(cap,v)
  p=subprocess.Popen([sys.executable,consumer.__file__,*self.restore],env=self.env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  def until(path):
   end=time.monotonic()+12
   while not path.exists() and time.monotonic()<end:time.sleep(.02)
   self.assertTrue(path.exists(),'child boundary was not reached')
  try:
   until(ready);node=int(ready.read_text());p.kill();p.wait(timeout=3);os.kill(node,signal.SIGKILL)
   for path in [self.path,str(self.root/'.parked-fixture-release/data/gateway.sqlite')]:
    with self.assertRaises(core.Failure):core.claim_existing(path)
   release.touch();until(done)
   # Child completion may lag marker by milliseconds; no unlock or recreation.
   time.sleep(.1)
   self.assertFalse((self.root/'receipt').exists())
   retry=subprocess.run([sys.executable,consumer.__file__,*self.restore],env=self.env,text=True,capture_output=True,timeout=30)
   self.assertEqual(retry.returncode,0,retry.stderr);self.assertTrue((self.root/'receipt').exists())
  finally:
   release.touch(exist_ok=True)
   if p.poll() is None:p.kill();p.wait()

 def test_actual_snapshot_checkpoint_copy_and_seal(self):
  import hashlib,re
  self.make_restore();pre=self.root/'preflight';v=json.loads(pre.read_text());st=self.runtime.stat()
  v.update(manifestKind='runtime-backup-preflight-v1',phase='fixture-source-snapshot',runtime={'root':str(self.runtime),'device':st.st_dev,'inode':st.st_ino,'databasePath':self.path},sourceImage={'id':'sha256:'+'c'*64},controller={'sourceFiles':[],'definition':{'kind':'docker-compose'},'definitionSha256':'a'*64},sqlite={'schemaVersion':1},capability={'path':str(self.root/'cap'),'snapshotFormat':{'write':1},'release':{'capabilitySetId':'synthetic'}},rollbackRequired=False)
  sha=self.seal(pre,v);stop=self.root/'stop';e=json.loads(stop.read_text());e.update(phase='fixture-source-snapshot',expectedPreflightSha256=sha);self.seal(stop,e)
  docker=self.root/'bin/docker';s=docker.read_text();s=s.replace('assert sys.argv[1:3]==["inspect","--format"]','''from pathlib import Path
if sys.argv[1:3]==['image','save']:
 Path(sys.argv[4]).write_bytes(b'synthetic archive');sys.exit(0)
if sys.argv[1:3]==['image','load']:sys.exit(0)
if sys.argv[1:3]==['image','inspect']:print('sha256:'+ 'c'*64);sys.exit(0)
assert sys.argv[1:3]==['inspect','--format']''');docker.write_text(s)
  repo,tools,toolsha=self.make_tool_repository()
  output=self.root/'output';output.mkdir(mode=0o700)
  args=['snapshot','--scope','fixture-rehearsal','--phase','fixture-source-snapshot','--release-id','fixture-release','--preflight',str(pre),'--expected-preflight-sha256',sha,'--stop-evidence',str(stop),'--runtime-root',str(self.runtime),'--output-root',str(output),'--backup-tool-manifest',str(tools),'--expected-backup-tool-manifest-sha256',toolsha]
  p=subprocess.run([sys.executable,str(repo/'scripts/runtime_locked_consumer.py'),*args],env=self.env,text=True,capture_output=True,timeout=30)
  self.assertEqual(p.returncode,0,p.stderr);m=json.loads((output/'snapshot/manifest.json').read_text());self.assertEqual(m['schemaVersion'],1);self.assertEqual((output/'snapshot/payload/runtime/data/gateway.sqlite').read_bytes(),Path(self.path).read_bytes())
 def test_recovery_materialization_mode_is_not_offered_by_fixed_supervisor(self):
  with self.assertRaisesRegex(consumer.Rejection,'RECOVERY_REENTRY_UNSUPPORTED'):
   consumer.parse_request(['restore','--scope','fixture-rehearsal','--release-id','fixture-release','--target-runtime-root',str(self.runtime),'--client-rollback-mode','read-only-recovery'])

 def test_required_recovery_cannot_be_bypassed_with_previous_native(self):
  self.make_restore();manifest=self.root/'snapshot/manifest.json';v=json.loads(manifest.read_text());v['rollbackClientRequired']=True;self.seal(manifest,v)
  p=subprocess.run([sys.executable,consumer.__file__,*self.restore],env=self.env,text=True,capture_output=True,timeout=30)
  self.assertNotEqual(p.returncode,0);self.assertIn('RECOVERY_REENTRY_UNSUPPORTED',p.stderr);self.assertFalse((self.root/'.parked-fixture-release').exists())

 def test_exchange_parent_fsync_failure_prevents_receipt_in_other_directory(self):
  self.make_restore();receipts=self.root/'receipts';receipts.mkdir(mode=0o700);receipt=receipts/'receipt';self.restore[self.restore.index('--receipt')+1]=str(receipt)
  before=self.runtime.stat().st_ino;preload=self.root/'fail-fsync.mjs'
  preload.write_text('import fs from "node:fs";import {syncBuiltinESMExports} from "node:module";const original=fs.fsyncSync;fs.fsyncSync=fd=>{const s=fs.fstatSync(fd);if(s.isDirectory()&&s.ino==='+str(self.root.stat().st_ino)+'&&fs.statSync('+json.dumps(str(self.runtime))+').ino!=='+str(before)+')throw new Error("SYNTHETIC_PARENT_FSYNC_FAILURE");return original(fd);};syncBuiltinESMExports();')
  p=subprocess.run([sys.executable,consumer.__file__,*self.restore],env={**self.env,'NODE_OPTIONS':'--import='+str(preload)},text=True,capture_output=True,timeout=30)
  self.assertNotEqual(p.returncode,0);self.assertIn('SYNTHETIC_PARENT_FSYNC_FAILURE',p.stderr);self.assertNotEqual(self.runtime.stat().st_ino,before);self.assertFalse(receipt.exists())
  retry=subprocess.run([sys.executable,consumer.__file__,*self.restore],env=self.env,text=True,capture_output=True,timeout=30)
  self.assertEqual(retry.returncode,0,retry.stderr);self.assertTrue(receipt.exists())

 def test_prepare_parent_fsync_failure_preserves_parked_without_intent(self):
  self.make_restore();receipts=self.root/'receipts';receipts.mkdir(mode=0o700);receipt=receipts/'receipt';self.restore[self.restore.index('--receipt')+1]=str(receipt)
  before=self.runtime.stat().st_ino;preload=self.root/'fail-prepare-fsync.mjs'
  preload.write_text('import fs from "node:fs";import {syncBuiltinESMExports} from "node:module";const original=fs.fsyncSync;fs.fsyncSync=fd=>{const s=fs.fstatSync(fd);if(s.isDirectory()&&s.ino==='+str(self.root.stat().st_ino)+')throw new Error("SYNTHETIC_PREPARE_FSYNC_FAILURE");return original(fd);};syncBuiltinESMExports();')
  p=subprocess.run([sys.executable,consumer.__file__,*self.restore],env={**self.env,'NODE_OPTIONS':'--import='+str(preload)},text=True,capture_output=True,timeout=30)
  self.assertNotEqual(p.returncode,0);self.assertIn('SYNTHETIC_PREPARE_FSYNC_FAILURE',p.stderr);self.assertEqual(self.runtime.stat().st_ino,before);self.assertFalse(receipt.exists());self.assertFalse(Path(str(receipt)+'.intent.json').exists());self.assertTrue((self.root/'.parked-fixture-release').exists())
  retry=subprocess.run([sys.executable,consumer.__file__,*self.restore],env=self.env,text=True,capture_output=True,timeout=30)
  self.assertNotEqual(retry.returncode,0);self.assertIn('RESTORE_INCOMPLETE_STATE_INVALID',retry.stderr)

if __name__=='__main__':unittest.main()
