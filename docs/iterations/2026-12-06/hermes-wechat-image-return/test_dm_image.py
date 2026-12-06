import unittest
from types import SimpleNamespace
from dm_image import deliver_image,approved_owner_from_contacts

PNG=b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\x00\x00\x04\x00\x00\x00\x04\x00"+b"x"*8+b"IEND\xaeB\x60\x82"
class TestImage(unittest.TestCase):
    def setUp(self):
        self.activity=[];self.keys=set()
        self.owner="owner-id"
        self.event=SimpleNamespace(chat_kind="dm",kind="text",chat=self.owner,sender=self.owner,id="e-1",text="生图：蓝色圆形")
    def flow(self,**kw):
        def claim(k):
            if k in self.keys:return False
            self.keys.add(k);return True
        def gen(prompt):
            self.activity.append(("generate",prompt));return PNG
        def upload(data,name,t):
            self.activity.append(("upload",name,t,data==PNG));return "uploaded-id"
        def send(body,key):
            self.activity.append(("send",body));return {"state":"sent","serverId":"receipt"}
        return deliver_image(**(dict(event=self.event,checked_owner=self.owner,seen_at=198,activated_at=180,claim=claim,
                       generate=gen,upload=upload,send=send,recheck=lambda:self.owner,now=200)|kw))
    def test_verified_current_direct_returns_to_origin(self):
        self.assertEqual(self.flow(),"accepted")
        self.assertEqual(self.activity,[("generate","蓝色圆形"),("upload","generated-image.png","image/png",True),
              ("send",{"threadId":"owner-id","sourceId":"uploaded-id","kind":"image"})])
        self.assertEqual(self.flow(),"already_handled")
    def test_owner_scope(self):
        for k,v in (("chat_kind","group"),("kind","quote"),("chat","other"),("sender","other"),("text","我想了解生图，不要帮我生成")):
            e=SimpleNamespace(**(vars(self.event)|{k:v}))
            self.assertEqual(self.flow(event=e),"not_requested")
        self.assertEqual(self.flow(seen_at=180),"not_requested")
        self.assertEqual(self.flow(seen_at=240),"not_requested")
        self.assertEqual(self.activity,[])
    def test_actor_changes_or_invalid_image(self):
        self.assertEqual(self.flow(recheck=lambda:"other"),"owner_changed")
        self.assertEqual(self.activity,[("generate","蓝色圆形")])
        self.keys.clear()
        self.assertEqual(self.flow(generate=lambda p:b"/etc/passwd"),"generation_unverified")
    def test_never_claims_delivered_without_receipt(self):
        self.assertEqual(self.flow(send=lambda b,k:{"state":"queued"}),"submitted_unverified")
        self.assertEqual(self.flow(),"already_handled")
    def test_owner_unique_and_verified(self):
        owner={"contact_id":"owner-id","verified_by_owner":True}
        self.assertEqual(approved_owner_from_contacts({"owner":owner}),"owner-id")
        self.assertIsNone(approved_owner_from_contacts({"owner":owner,"spouse":owner}))
        self.assertIsNone(approved_owner_from_contacts({"owner":dict(owner,verified_by_owner=False)}))
