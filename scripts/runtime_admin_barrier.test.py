import json, os, stat, subprocess, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).parent))
import runtime_admin_barrier as barrier

class AdminBarrier(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
  self.root=Path(self.tmp.name);self.config=self.root/'config';self.config.mkdir(mode=0o700)
  identity=lambda p:[p.stat().st_dev,p.stat().st_ino]
  self.request={'scope':'fixture-rehearsal','runtimeRoot':str(self.root),'activationRelativePath':'config/admin-activation.json','rootIdentity':identity(self.root),'parentIdentity':identity(self.config),'releaseId':'fixture-release','journalSha256':'a'*64}
  self.paths=[self.config/'admin-activation.json.lock',self.config/'admin-activation.json.first-setup.json.lock']
 def acquire(self):
  lease=barrier.acquire_barrier(self.request);self.addCleanup(lease.close);return lease
 def test_real_dual_acquire_validate_release(self):
  lease=self.acquire();lease.validate()
  for p in self.paths:
   self.assertEqual(stat.S_IMODE(p.stat().st_mode),0o600)
   self.assertEqual(json.loads(p.read_text())['journalSha256'],'a'*64)
   with self.assertRaises(FileExistsError):os.open(p,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
  lease.release()
  for p in self.paths:
   fd=os.open(p,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600);os.close(fd)
 def test_existing_first_lock_untouched(self):
  self.paths[0].write_bytes(b'old');self.paths[0].chmod(0o600)
  with self.assertRaises(barrier.Failure) as cm:self.acquire()
  self.assertEqual(cm.exception.created_count,0);self.assertEqual(self.paths[0].read_bytes(),b'old');self.assertFalse(self.paths[1].exists())
 def test_second_conflict_preserves_created_first_and_old_second(self):
  self.paths[1].write_bytes(b'old');self.paths[1].chmod(0o600)
  with self.assertRaises(barrier.Failure) as cm:self.acquire()
  self.assertEqual(cm.exception.created_count,1);self.assertTrue(self.paths[0].exists());self.assertEqual(self.paths[1].read_bytes(),b'old')
 def test_close_is_not_release(self):
  lease=self.acquire();lease.close();self.assertTrue(all(p.exists() for p in self.paths))
  with self.assertRaises(barrier.Failure):lease.release()
 def test_second_replaced_prevents_deleting_first(self):
  lease=self.acquire();self.paths[1].rename(self.config/'old-second');self.paths[1].write_bytes(b'other');self.paths[1].chmod(0o600)
  with self.assertRaises(barrier.Failure):lease.release()
  self.assertTrue(self.paths[0].exists());self.assertEqual(self.paths[1].read_bytes(),b'other')
 def test_parent_replaced_prevents_deletion(self):
  lease=self.acquire();self.config.rename(self.root/'old-config');self.config.mkdir(mode=0o700)
  with self.assertRaises(barrier.Failure):lease.release()
  self.assertTrue((self.root/'old-config'/self.paths[0].name).exists())
 def test_content_mutation_prevents_release(self):
  lease=self.acquire();self.paths[1].write_bytes(b'wrong-journal')
  with self.assertRaises(barrier.Failure):lease.release()
  self.assertTrue(all(p.exists() for p in self.paths))
 def test_hardlink_prevents_release(self):
  lease=self.acquire();os.link(self.paths[1],self.config/'hardlink')
  with self.assertRaises(barrier.Failure):lease.release()
  self.assertTrue(self.paths[0].exists())
 def test_permission_change_prevents_release(self):
  lease=self.acquire();self.paths[1].chmod(0o644)
  with self.assertRaises(barrier.Failure):lease.release()
  self.assertTrue(self.paths[0].exists())
 def test_double_release_rejected(self):
  lease=self.acquire();lease.release()
  with self.assertRaises(barrier.Failure):lease.release()
 def test_bad_request_has_no_effect(self):
  for changes in [{'scope':'formal-production'},{'activationRelativePath':'../outside'},{'activationRelativePath':'/tmp/x'},{'activationRelativePath':'config/../x'},{'journalSha256':'secret'},{'approved':True},{'rootIdentity':[1,2]},{'parentIdentity':[1,2]}]:
   with self.subTest(changes=changes),self.assertRaises(barrier.Failure):barrier.acquire_barrier({**self.request,**changes})
   self.assertFalse(any(p.exists() for p in self.paths))
 def test_symlink_parent_rejected(self):
  self.config.rename(self.root/'real');self.config.symlink_to(self.root/'real',target_is_directory=True)
  with self.assertRaises(barrier.Failure):self.acquire()
  self.assertFalse(any(p.exists() for p in self.paths))
 def test_fsync_failure_leaves_created_lock(self):
  with patch('os.fsync',side_effect=OSError('synthetic secret')),self.assertRaises(barrier.Failure) as cm:self.acquire()
  self.assertEqual(cm.exception.created_count,1);self.assertNotIn('secret',str(cm.exception));self.assertTrue(self.paths[0].exists());self.assertFalse(self.paths[1].exists())
 def test_node_existing_issuer_flags_bidirectional_competition(self):
  # Exact O_EXCL/O_NOFOLLOW creation protocol, without owner DB reads or issuance.
  script="const fs=require('node:fs');try{const fd=fs.openSync(process.argv[1],fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);fs.closeSync(fd);process.exit(0)}catch(e){process.exit(e.code==='EEXIST'?23:24)}"
  lease=self.acquire()
  for path in self.paths:
   p=subprocess.run(['node','-e',script,str(path)],capture_output=True,timeout=5)
   self.assertEqual(p.returncode,23)
  lease.release()
  p=subprocess.run(['node','-e',script,str(self.paths[0])],capture_output=True,timeout=5);self.assertEqual(p.returncode,0)
  with self.assertRaises(barrier.Failure) as cm:self.acquire()
  self.assertEqual(cm.exception.created_count,0);self.assertEqual(self.paths[0].read_bytes(),b'')
 def test_concurrent_processes_only_one_dual_barrier(self):
  code="import json,sys;sys.path.insert(0,sys.argv[1]);import runtime_admin_barrier as b;"+"\ntry:l=b.acquire_barrier(json.loads(sys.argv[2]));l.close();sys.exit(0)\nexcept b.Failure:sys.exit(23)"
  children=[subprocess.Popen([sys.executable,'-c',code,str(Path(__file__).parent),json.dumps(self.request)],stdout=subprocess.PIPE,stderr=subprocess.PIPE) for _ in range(6)]
  results=[]
  for p in children:
   p.communicate(timeout=10);results.append(p.returncode)
  self.assertEqual(results.count(0),1);self.assertEqual(results.count(23),5)
 def test_forked_child_has_no_release_authority(self):
  lease=self.acquire();pid=os.fork()
  if pid==0:
   try:lease.release();os._exit(2)
   except barrier.Failure:os._exit(0)
  _,status=os.waitpid(pid,0);self.assertEqual(os.waitstatus_to_exitcode(status),0);lease.validate();lease.release()
 def test_root_replacement_blocks_release(self):
  lease=self.acquire();old=self.root.with_name(self.root.name+'-moved');self.root.rename(old)
  self.addCleanup(lambda: old.rename(self.root) if old.exists() else None)
  self.root.mkdir(mode=0o700)
  self.addCleanup(self.root.rmdir)
  with self.assertRaises(barrier.Failure):lease.release()
  self.assertTrue((old/'config'/self.paths[0].name).exists())
 def test_partial_release_failure_never_retries_deletion(self):
  lease=self.acquire()
  with patch('os.fsync',side_effect=OSError('secret')),self.assertRaises(barrier.Failure):lease.release()
  self.assertFalse(self.paths[0].exists());self.assertTrue(self.paths[1].exists())
  with self.assertRaises(barrier.Failure):lease.release()
  self.assertTrue(self.paths[1].exists())
 def test_symlink_existing_lock_is_not_followed(self):
  outside=self.root/'outside';outside.write_bytes(b'untouched');self.paths[0].symlink_to(outside)
  with self.assertRaises(barrier.Failure):self.acquire()
  self.assertEqual(outside.read_bytes(),b'untouched');self.assertTrue(self.paths[0].is_symlink())
 def test_write_failure_retains_empty_unknown_lock(self):
  with patch('os.write',side_effect=OSError('secret')),self.assertRaises(barrier.Failure) as cm:self.acquire()
  self.assertEqual(cm.exception.created_count,1);self.assertEqual(self.paths[0].read_bytes(),b'')
 def test_closed_lease_cannot_adopt_copied_marker(self):
  lease=self.acquire();contents=[p.read_bytes() for p in self.paths];lease.close()
  for p,value in zip(self.paths,contents):p.unlink();p.write_bytes(value);p.chmod(0o600)
  with self.assertRaises(barrier.Failure):lease.release()
  self.assertTrue(all(p.exists() for p in self.paths))
if __name__=='__main__':unittest.main()
