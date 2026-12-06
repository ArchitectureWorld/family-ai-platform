"""Cross-language test only. No actual DB, user records, WeChat traffic, or model calls."""
import json,os,sqlite3,subprocess,sys,types,unittest
from pathlib import Path
from private_action import Actor, Operation, Service, bind_digest
from wechat_action_proof import current_wechat_action_proof

class TestEntrances(unittest.TestCase):
    def test_actual_auth_adapters_joint_route(self):
        live=types.ModuleType("verify_role")
        live.__path__=[os.environ["WECHAT_BINDER_DIR"]]
        sys.modules["verify_role"]=live
        from verify_role.household_capabilities import bind_principal
        frames=json.loads(subprocess.check_output(["node",os.environ["ENTRY_FIXTURE"]]))
        db=sqlite3.connect(":memory:")
        ps={"person-one":"owner","person-two":"spouse"}
        sessions={"session-one":"person-one","session-two":"person-two"}
        wxs={"wx-a":"person-one","wx-b":"person-two"}
        enabled=set(ps)
        seen={}
        events={}
        allowed_approvals=set()
        def attest(channel,actor,event,now):
            if channel=="family_entry": person=actor if sessions.get(event)==actor else None
            else: person=wxs.get(actor) if events.get(event)==actor else None
            return Actor("test-household",person,event,True) if person in enabled else None
        def validate(args):
            if not isinstance(args,dict):raise ValueError()
            return args
        def configure(a,k):
            seen[a.person]=k["value"]
            return seen[a.person]
        def confirm(actor,digest,code,now):
            if (actor.person,digest,code) not in allowed_approvals:return False
            allowed_approvals.remove((actor.person,digest,code))
            return True
        port=Service(db,{"family_entry":b"E"*32,"agentwechat":b"W"*32},attest,
            lambda a,op,k: a.family=="test-household",confirm, {
            "fixture.configure":Operation("configure","none",validate,configure),
            "fixture.read":Operation("read","none",validate,lambda a,k:seen[a.person]),
            "fixture.execute":Operation("execute","once",validate,lambda a,k:"ran:"+seen[a.person])})
        people={"owner":{"contact_id":"wx-a","verified_by_owner":True},"spouse":{"contact_id":"wx-b","verified_by_owner":True}}
        def wechat(actor,op,args=None,code=None,kind="dm",stale=False):
            eid="event-"+actor
            events[eid]=actor
            source=types.SimpleNamespace(chat_type=kind,chat_id=actor)
            e=types.SimpleNamespace(message_id=eid,user_id=actor,source=source)
            env={"PLATFORM":"agentwechat","ACTOR_ID":actor,"USER_ID":actor,"CHAT_ID":actor,"CHAT_TYPE":kind,"MESSAGE_ID":eid if not stale else "old"}
            return current_wechat_action_proof(key=b"W"*32,env=env.get,bound=True,event=e,people=people,
                bind_principal=bind_principal,command={"action":op,"args":args or {},"confirmation":code},now=200)
        for (person,wx), (configure,read,execute) in zip(zip(ps,wxs),frames):
            self.assertEqual(port.run(configure,200),{"status":"done","result":"方案😀\x7f"})
            self.assertEqual(port.run(wechat(wx,"fixture.read"),200)["result"],"方案😀\x7f")
            self.assertEqual(port.run(wechat(wx,"fixture.configure",{"value":"微信😀"}),200)["status"],"done")
            self.assertEqual(port.run(read,200)["result"],"微信😀")
            dg=bind_digest(Actor("test-household",person,"",True),"fixture.execute",{})
            self.assertEqual(port.run(execute,200)["status"],"confirmation_required")
            allowed_approvals.add((person,dg,"fixture-approval"))
            self.assertEqual(port.run(wechat(wx,"fixture.execute",code="fixture-approval"),200)["result"],"ran:微信😀")
            self.assertEqual(port.run(wechat(wx,"fixture.execute",code="fixture-approval"),200)["status"],"confirmation_required")
            self.assertEqual(port.run(configure,200)["reason"],"duplicate_proof")
        self.assertEqual(port.run(wechat("wx-b","fixture.read"),220)["reason"],"stale_proof")
        for kwargs in ({"kind":"group"},{"stale":True}):
            with self.assertRaises(PermissionError):wechat("wx-b","fixture.read",**kwargs)
        enabled.remove("person-two")
        self.assertEqual(port.run(wechat("wx-b","fixture.read"),200)["reason"],"unverified_current_subject")
        db.close()
