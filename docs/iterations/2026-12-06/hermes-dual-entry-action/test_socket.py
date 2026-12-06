import os,socket,stat,tempfile,threading,unittest
from action_socket import listen,serve_connection,submit

class LocalPort(unittest.TestCase):
    def test_private_roundtrip(self):
        class Service:
            def run(self,frame,n):
                return {"time":n,"read":frame["read"]}
        with tempfile.TemporaryDirectory() as root:
            path=root+"/gate"
            with listen(path) as listener:
                self.assertEqual(stat.S_IMODE(os.stat(path).st_mode),0o600)
                with self.assertRaises(OSError):listen(path)
                t=threading.Thread(target=lambda:serve_connection(listener.accept()[0],Service(),{os.geteuid()},lambda:20))
                t.start()
                self.assertEqual(submit(path,{"read":"测试"}),{"time":20,"read":"测试"})
                t.join(timeout=3)
                self.assertFalse(t.is_alive())
    def test_untrusted_uid_and_malformed(self):
        class Service:
            def run(self,frame,n):raise AssertionError("unsafe dispatch")
        for data,allowed in ((b"\x00\x00\x20\x00",{os.geteuid()}),(b"\x00\x00\x00\x02{}",set()),
                             (b"\x00\x00\x00\x0d{\"a\":1,\"a\":2}",{os.geteuid()})):
            a,b=socket.socketpair()
            with a:
                a.sendall(data); a.shutdown(socket.SHUT_WR)
                serve_connection(b,Service(),allowed)
    def test_public_dir_denied(self):
        with tempfile.TemporaryDirectory() as root:
            os.chmod(root,0o755)
            with self.assertRaises(PermissionError):listen(root+"/gate")
