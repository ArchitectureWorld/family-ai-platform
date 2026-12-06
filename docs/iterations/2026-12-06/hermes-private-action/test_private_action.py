import sqlite3,secrets,unittest
from private_action import Actor,Operation,Service,sign,bind_digest

class TestPrivateAction(unittest.TestCase):
    def setUp(self):
        self.keys={p:secrets.token_bytes(32) for p in ('family_entry','agentwechat')}
        self.state={'mode':'normal','runs':0}
        self.proofs=set()
        self.live={'owner','adult'}
        self.s=Service(sqlite3.connect(':memory:'),self.keys,self.attest,
          lambda a,n,d:a.family=='family-a',self.confirm,{
          'local.read':Operation('read','none',self.noargs,lambda a,g:dict(self.state)),
          'local.configure':Operation('configure','explicit',self.config_args,self.configure),
          'local.execute':Operation('execute','explicit',self.noargs,self.execute)})
    def attest(self,source,sub,event,now):
        # Fixture only: both current event producers independently attest one adult.
        parts=sub.split('-')
        if len(parts)==2 and parts[0]==('web' if source=='family_entry' else 'wx') and parts[1] in self.live:
            return Actor('family-a',parts[1],event,True)
    def confirm(self,a,d,c,n):
        x=(a.person,d,c);self.proofs.intersection_update({p for p in self.proofs if p[2]})
        if x not in self.proofs:return False
        self.proofs.remove(x);return True
    def noargs(self,g):
        if g!={}: raise ValueError()
        return g
    def config_args(self,g):
        if type(g) is not dict or set(g)!={'mode'} or g['mode'] not in ('normal','quiet'):raise ValueError()
        return g
    def configure(self,a,g):
        self.state.update(g);return dict(self.state)
    def execute(self,a,g):
        self.state['runs']+=1;return self.state['runs']
    def frame(self,p,who,op,args=None,cap=None,**kw):
        b=dict(source=p,subject=('web' if p=='family_entry' else 'wx')+'-'+who,event='evt-'+secrets.token_hex(4),
           nonce=secrets.token_hex(16),issued=100,expires=120,action=op,args={} if args is None else args,confirmation=cap)
        b.update(kw);return {'body':b,'tag':sign(b,self.keys[p])}
    def grant(self,p,operation,args,tag='a1'):
        self.proofs.add((p,bind_digest(Actor('family-a',p,'other-event',True),operation,args),tag))
    def test_both_ports_read_configure_execute_for_both_adults(self):
        for p in self.keys:
          for a in ('owner','adult'):
            self.assertEqual(self.s.run(self.frame(p,a,'local.read'),101)['status'],'done')
            for op,data in [('local.configure',{'mode':'quiet'}),('local.execute',{})]:
                self.assertEqual(self.s.run(self.frame(p,a,op,data),101)['status'],'confirmation_required')
                self.grant(a,op,data)
                self.assertEqual(self.s.run(self.frame(p,a,op,data,'a1'),101)['status'],'done')
        self.assertEqual(self.state,{'mode':'quiet','runs':4})
    def test_reauthenticate_and_block_replay(self):
        f=self.frame('agentwechat','adult','local.read')
        self.assertEqual(self.s.run(f,101)['status'],'done')
        self.assertEqual(self.s.run(f,101)['reason'],'duplicate_proof')
        self.live.clear()
        self.assertEqual(self.s.run(self.frame('agentwechat','owner','local.read'),101)['reason'],'unverified_current_subject')
    def test_wrong_confirmation_cannot_modify(self):
        self.grant('owner','local.configure',{'mode':'quiet'})
        self.assertEqual(self.s.run(self.frame('family_entry','adult','local.configure',{'mode':'quiet'},'a1'),101)['status'],'confirmation_required')
        self.assertEqual(self.state['mode'],'normal')
    def test_deny_tamper_extra_fields_generic_host_actions(self):
        f=self.frame('agentwechat','adult','local.read')
        f['body']['action']='terminal'
        self.assertEqual(self.s.run(f,101)['reason'],'invalid_proof')
        self.assertEqual(self.s.run(self.frame('agentwechat','adult','terminal'),101)['reason'],'unsupported_action')
        self.assertEqual(self.s.run(self.frame('agentwechat','adult','local.configure',{'mode':'quiet','path':'outside'}),101)['reason'],'invalid_action')
    def test_stale_or_unauthenticated(self):
        self.assertEqual(self.s.run(self.frame('agentwechat','adult','local.read'),120)['reason'],'stale_proof')
        self.assertEqual(self.s.run(self.frame('family_entry','unknown','local.read'),101)['reason'],'unverified_current_subject')
if __name__=='__main__':unittest.main()
