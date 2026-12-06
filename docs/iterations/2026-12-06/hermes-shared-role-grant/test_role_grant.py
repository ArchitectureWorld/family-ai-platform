import os,sys,types,unittest
from dataclasses import replace
from family_policy import Consent,Group,Request
from role_grant import RoleEvidence,policy_for_current_role,wechat_role_evidence

class RoleParity(unittest.TestCase):
    def setUp(self):
        pkg=types.ModuleType("live_wx_binder")
        pkg.__path__=[os.environ["LIVE_WX_BINDER_DIR"]]
        sys.modules[pkg.__name__]=pkg
        from live_wx_binder.household_capabilities import bind_principal
        self.now=500
        people={"owner":{"contact_id":"wxA","verified_by_owner":True},"spouse":{"contact_id":"wxB","verified_by_owner":True}}
        def get_e(actor):
            data={"PLATFORM":"agentwechat","MESSAGE_ID":"w","ACTOR_ID":actor,"USER_ID":actor,"CHAT_ID":actor,"CHAT_TYPE":"dm"}
            event=types.SimpleNamespace(message_id="w",user_id=actor,source=types.SimpleNamespace(chat_id=actor,chat_type="dm"))
            return wechat_role_evidence(env=data.get,bound=True,event=event,people=people,bind_principal=bind_principal,
                                     trusted_family="home",gateway_issuer="known-wechat",now=self.now)
        self.w=get_e("wxA");self.other=get_e("wxB"); self.unknown=get_e("new-contact")
        self.native=RoleEvidence("native_hermes","known-console","console-subject","home","family_admin","n",
                                 "authenticated_console",True,"direct_user",520)
        self.iss={"agentwechat":"known-wechat","native_hermes":"known-console"}
    def bind(self,e,membership=True):
        def groups(actor):
            return {("home","school"):Group("home","school","scoped-school",True,
                frozenset({actor.principal}) if membership else frozenset(),
                frozenset({"group.schedule.read","group.reminders.write","group.schedule.run"}),520)}
        return policy_for_current_role(e,now=self.now,trusted_issuers=self.iss,verified_groups=groups)
    def test_no_crosswalk_same_capability_results(self):
        ids=[]
        for e in (self.w,self.other,self.native):
            ctx,p=self.bind(e)
            for action in ("group.schedule.read","group.reminders.write","group.schedule.run"):
                q=Request(action,"home","school",{})
                ans=p.decide(ctx,q,self.now)
                if action=="group.schedule.read":
                    self.assertEqual(ans.outcome,"allow");ids.append(ans.principal)
                else:
                    self.assertEqual(ans.outcome,"needs_confirmation")
                    proof=Consent(ans.principal,"home",ans.digest,"exact",510,True)
                    self.assertEqual(p.decide(ctx,q,self.now,proof).outcome,"allow")
        self.assertEqual(len(set(ids)),3)
    def test_contact_is_not_mere_reachability(self):
        self.assertIsNone(self.unknown)
        for change in (dict(verified=False),dict(event_kind="quote"),dict(audience="group"),dict(expires_at=500),dict(issuer="other"),dict(role="family_member")):
            self.assertIsNone(self.bind(replace(self.w,**change)))
    def test_no_access_to_private_or_unapproved_group(self):
        ctx,p=self.bind(self.w)
        for a,g in (("personal.history.read","school"),("group.schedule.read","another")):
            self.assertEqual(p.decide(ctx,Request(a,"home",g,{}),self.now).outcome,"deny")
        ctx,p=self.bind(self.w,membership=False)
        self.assertEqual(p.decide(ctx,Request("group.schedule.read","home","school",{}),self.now).outcome,"deny")
    def test_other_channel_confirmation_not_reusable(self):
        c,p=self.bind(self.w); q=Request("group.schedule.run","home","school",{})
        ans=p.decide(c,q,self.now); consent=Consent(ans.principal,"home",ans.digest,"exact",510,True)
        c,p=self.bind(self.native)
        self.assertEqual(p.decide(c,q,self.now,consent).outcome,"needs_confirmation")
