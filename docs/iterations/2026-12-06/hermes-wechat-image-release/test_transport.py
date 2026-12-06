import base64,io,json,os,sys,tempfile,types,unittest
from pathlib import Path
from test_dm_image import PNG
class LocalNetwork(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pkg=types.ModuleType('private_image_fixture')
        pkg.__path__=[str(Path(__file__).parent),os.environ['BINDER_DIR']]
        sys.modules[pkg.__name__]=pkg
        from private_image_fixture import private_image_transport
        cls.transport=private_image_transport
    def test_official_request_and_local_fixed_multipart(self):
        requests=[]
        class Client:
            def open(self,req,timeout):
                requests.append((req.full_url,req.headers,req.data))
                response={'data':[{'b64_json':base64.b64encode(PNG).decode()}]} if 'openai' in req.full_url else {'id':'fake-upload'}
                return io.BytesIO(json.dumps(response).encode())
        c=Client()
        raw=self.transport.generate('sample','sk-proj-fixture',c)
        self.assertEqual(raw,PNG)
        self.assertEqual(requests[0][0],'https://api.openai.com/v1/images/generations')
        self.assertEqual(json.loads(requests[0][2])['n'],1)
        self.assertEqual(self.transport.upload(raw,'generated-image.png','image/png','/v1/accounts/fake','separate-fixture',c),'fake-upload')
        self.assertEqual(requests[1][0],'http://127.0.0.1:6174/v1/accounts/fake/uploads')
        self.assertIn(b'filename="generated-image.png"',requests[1][2])
        self.assertIn(raw,requests[1][2])
        self.assertNotIn('sk-proj-fixture',requests[1][1]['Authorization'])
    def test_existing_nonmatching_paths_and_unsafe_secret_denied(self):
        with self.assertRaises(ValueError):self.transport.upload(PNG,'file.png','image/png','/v1/accounts/fake','tok',None)
        with self.assertRaises(ValueError):self.transport.upload(PNG,'generated-image.png','image/png','/v1/accounts/fake/groups','tok',None)
        with tempfile.TemporaryDirectory() as x:
            p=Path(x)/'a'
            p.write_text('test')
            p.chmod(0o644)
            with self.assertRaises(ValueError):self.transport.private_text(p)
            p.chmod(0o600)
            self.assertEqual(self.transport.private_text(p),'test')
            q=Path(x)/'b';q.symlink_to(p)
            with self.assertRaises(OSError):self.transport.private_text(q)
