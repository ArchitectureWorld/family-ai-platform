import contextvars, json, os, pathlib, sys, tempfile, types, unittest
from unittest.mock import patch
import family_blender_dispatch as plugin
class ConfigTest(unittest.TestCase):
    def test_profile_only_and_no_default_or_env_fallback(self):
        with tempfile.TemporaryDirectory() as root:
            root=pathlib.Path(root)
            homes=[root/"steward",root/"personal"/"profiles"/"zzh",root/"personal"/"profiles"/"nsy"]
            for i,home in enumerate(homes):
                home.mkdir(parents=True,mode=0o700)
                config=home/"family-blender-dispatch.json"
                config.write_text(json.dumps({"url":"https://example.test","token":chr(65+i)*43}))
                config.chmod(0o600)
            current=contextvars.ContextVar("home",default=root/"personal")
            runtime=types.SimpleNamespace(get_hermes_home=current.get)
            with patch.dict(sys.modules,{"hermes_constants":runtime}), patch.dict(os.environ,{"FAMILY_DISPATCH_HERMES_TOKEN":"F"*43},clear=True):
                self.assertRaises((OSError,ValueError),plugin._settings)
                for i,home in enumerate(homes):
                    binding=current.set(home)
                    self.assertEqual(plugin._settings()[1],chr(65+i)*43)
                    current.reset(binding)
                with self.assertRaises((OSError,ValueError)):
                    current.set(homes[2])
                    (homes[2]/"family-blender-dispatch.json").chmod(0o644)
                    plugin._settings()
    def test_loopback_environment_explicitly_test_only(self):
        e={"FAMILY_DISPATCH_TEST_MODE":"isolated-loopback","FAMILY_DISPATCH_URL":"http://127.0.0.1:44444","FAMILY_DISPATCH_HERMES_TOKEN":"Z"*43}
        with patch.dict(os.environ,e,clear=True):
            self.assertEqual(plugin._settings()[:2],(e["FAMILY_DISPATCH_URL"],e["FAMILY_DISPATCH_HERMES_TOKEN"]))
            os.environ["FAMILY_DISPATCH_URL"]="https://elsewhere.test"
            self.assertRaises(ValueError,plugin._settings)
if __name__=="__main__":unittest.main()
