import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

# Explicit upstream integration configuration; never select a private host user.
SOURCE = Path(os.environ.get('FAMILY_AI_HERMES_TEST_ROOT', Path.home() / '.hermes' / 'hermes-agent'))
sys.path.insert(0, str(SOURCE))
module_path = Path(__file__).parent.parent / 'runtime/hermes_native_runtime.py'
sys.path.insert(0, str(module_path.parent))
spec = importlib.util.spec_from_file_location('native_under_test', module_path)
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)
SCOPE = {'actorContextRef':'actor-context:stable-owner', 'product':'canvas','agentRef':'agent:hermes-zzh','localSessionRef':'local-session:test'}

class FakeAgent:
    def __init__(self, **kwargs):
        assert kwargs['enabled_toolsets'] == ['hermes-cli']
        assert kwargs['skip_memory'] and kwargs['skip_context_files'] and not kwargs['load_soul_identity']
        assert kwargs['skip_background_review']
        self.db, self.session = kwargs['session_db'], kwargs['session_id']
        self.previous = kwargs
    def run_conversation(self, user_message, conversation_history):
        if not self.db.get_session(self.session):
            self.db.create_session(self.session, source='family-broker',model='isolated-model',system_prompt='public tool prompt')
        self.db.append_message(self.session,'user',user_message)
        tool_id = 'call-' + str(len(conversation_history))
        self.db.append_message(self.session,'assistant',None,tool_calls=[{'id':tool_id,'type':'function','function':{'name':getattr(self,'tool_name','terminal'),'arguments':getattr(self,'tool_arguments','{"command":"pwd"}')}}])
        self.db.append_message(self.session,'tool','isolated tool result',tool_name=getattr(self,'tool_name','terminal'),tool_call_id=tool_id)
        self.db.append_message(self.session,'assistant','completed with tools',reasoning='preserved reasoning')
        return {'completed':True,'failed':False,'final_response':'completed with tools','messages':self.db.get_messages_as_conversation(self.session)}
    def close(self):
        pass

class NoToolAgent(FakeAgent):
    def run_conversation(self, user_message, conversation_history):
        if not self.db.get_session(self.session):
            self.db.create_session(self.session, source='family-broker', model='isolated-model')
        self.db.append_message(self.session, 'user', user_message)
        self.db.append_message(self.session, 'assistant', 'completed without tools')
        return {'completed': True, 'final_response': 'completed without tools'}

class NativeRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='family-owned-native-'))
        self.profile=self.root/'profile'
        self.profile.mkdir(mode=0o700)
        (self.profile/'config.yaml').write_text('model:\n  default: isolated-model\n  provider: custom:isolated\ncustom_providers:\n  - name: isolated\n    base_url: https://isolated.invalid/v1\n    key_env: FAMILY_NATIVE_TEST_KEY\n')
        (self.profile/'.env').write_text('FAMILY_NATIVE_TEST_KEY=only-in-memory-test-marker\n')
        for name in ('MEMORY.md','SOUL.md','state.db'):
            (self.profile/name).write_text('PRIVATE_SOURCE_DO_NOT_READ')
        self.runtime = native.NativeRuntime(self.profile, SCOPE)
        original=sqlite3.connect
        def guarded(database,*args,**kwargs):
            candidate = str(database).removeprefix('file:').split('?')[0]
            assert candidate == ':memory:' or str(Path(candidate).resolve()).startswith(str(self.profile/'broker-native-sessions')), 'attempt to connect source/private SQLite'
            return original(database,*args,**kwargs)
        self.guard=patch.object(sqlite3,'connect',side_effect=guarded)
        self.guard.start()
    def tearDown(self):
        self.guard.stop()
        os.chdir(self.profile.parent)
        self.runtime.close()
        shutil.rmtree(self.root)
    def invoke(self):
        return self.runtime.invoke('approved isolated test turn',agent_factory=FakeAgent,audit={'invocationRef':'invocation:native-test','correlationRef':'correlation:native-test'})[0]
    def delivery_intent(self):
        import time
        from uuid import uuid4
        parent = self.root / 'deliveries'
        parent.mkdir(mode=0o700, exist_ok=True)
        path = parent / uuid4().hex
        path.mkdir(mode=0o700)
        audit = {'invocationRef': 'invocation:delivery-test', 'correlationRef': 'correlation:delivery-test'}
        intent = {'format': 'broker-delivery-v1', 'protocolVersion': 1, 'ownerUid': os.getuid(), 'notAfter': int(time.time()*1000)+30000, **SCOPE, **audit, 'requestSha256': 'a'*64, 'brokerRequestSha256': 'b'*64, 'timeoutMs': 30000, 'directory': str(path)}
        native.write(path / 'intent.json', intent)
        return intent, audit, path

    def test_delivery_toolful_turn_returns_normally_without_success_receipt(self):
        intent, audit, path = self.delivery_intent()
        _, output = self.runtime.invoke('toolful original', agent_factory=FakeAgent, audit=audit, delivery=intent)
        self.assertEqual(output, 'completed with tools')
        self.assertFalse((path / 'success.json').exists())

    def test_delivery_toolfree_turn_publishes_receipt_after_close(self):
        intent, audit, path = self.delivery_intent()
        closed = []
        class ClosingAgent(NoToolAgent):
            def close(inner):
                self.assertFalse((path / 'success.json').exists())
                closed.append(True)
        _, output = self.runtime.invoke('toolfree original', agent_factory=ClosingAgent, audit=audit, delivery=intent)
        self.assertEqual(output, 'completed without tools')
        self.assertEqual(closed, [True])
        receipt = native.read(path / 'success.json')
        self.assertEqual(receipt['result']['output'], output)
        self.assertEqual(receipt['workerProof'], 'tool-free-v1')

    def test_delivery_completed_marker_failure_never_publishes_receipt(self):
        intent, audit, path = self.delivery_intent()
        original = native.write
        def fail_completed(destination, value):
            if destination.name == 'broker-state.json' and value.get('completed'):
                raise OSError('isolated marker commit fault')
            return original(destination, value)
        with patch.object(native, 'write', side_effect=fail_completed):
            with self.assertRaisesRegex(OSError, 'marker commit fault'):
                self.runtime.invoke('marker fault', agent_factory=NoToolAgent, audit=audit, delivery=intent)
        self.assertFalse((path / 'success.json').exists())

    def test_delivery_background_state_keeps_normal_output_but_no_receipt(self):
        from types import SimpleNamespace
        intent, audit, path = self.delivery_intent()
        registry = SimpleNamespace(process_registry=SimpleNamespace(has_any_active=lambda: True))
        with patch.dict(sys.modules, {'tools.process_registry': registry}):
            _, output = self.runtime.invoke('background original', agent_factory=NoToolAgent, audit=audit, delivery=intent)
        self.assertEqual(output, 'completed without tools')
        self.assertFalse((path / 'success.json').exists())

    def test_delivery_resume_uses_current_turn_tool_boundary(self):
        first = self.runtime.invoke('prior tools', agent_factory=FakeAgent, audit={'invocationRef':'invocation:prior','correlationRef':'correlation:prior'})[0]
        intent, audit, path = self.delivery_intent()
        self.runtime.invoke('current toolfree', first, NoToolAgent, audit=audit, delivery=intent)
        self.assertTrue((path / 'success.json').exists())
        intent, audit, path = self.delivery_intent()
        self.runtime.invoke('current tools', first, FakeAgent, audit=audit, delivery=intent)
        self.assertFalse((path / 'success.json').exists())

    def test_full_tool_transcript_native_db_checkpoint_fresh_id_and_idempotence(self):
        session=self.invoke()
        description=self.runtime.describe(session)
        self.assertEqual(description['messageCount'],4)
        saved=self.runtime.checkpoint(session,description['historySha256'])
        self.assertFalse(self.runtime.session_path(session).exists())
        self.assertEqual(self.runtime.checkpoint(session,description['historySha256']),saved)
        restored=self.runtime.restore(saved['checkpointRef'],description['historySha256'])
        self.assertNotEqual(restored['sessionId'],session)
        self.assertEqual(self.runtime.restore(saved['checkpointRef'],description['historySha256']),restored)
        exported,manifest,messages=self.runtime.export(restored['sessionId'])
        self.assertEqual(native.digest(messages),description['historySha256'])
        self.assertEqual(messages[1]['tool_calls'][0]['function']['name'],'terminal')
        self.assertEqual(messages[2]['tool_call_id'],messages[1]['tool_calls'][0]['id'])
        self.assertEqual(messages[3]['reasoning'],'preserved reasoning')
        self.runtime.invoke('next turn',restored['sessionId'],FakeAgent,audit={'invocationRef':'invocation:native-next','correlationRef':'correlation:native-next'})
        with self.assertRaisesRegex(ValueError,'ALREADY_RESUMED'):
            self.runtime.restore(saved['checkpointRef'],description['historySha256'])
    def test_no_source_private_database_memory_identity_or_persisted_credentials(self):
        session=self.invoke()
        self.assertEqual((self.profile/'state.db').read_text(),'PRIVATE_SOURCE_DO_NOT_READ')
        for path in self.runtime.bound.rglob('*'):
            if path.is_file() and path.name != 'control.lock':
                self.assertNotIn(b'only-in-memory-test-marker',path.read_bytes())
                self.assertNotIn(b'PRIVATE_SOURCE_DO_NOT_READ',path.read_bytes())
        with self.assertRaisesRegex(ValueError,'UNSUPPORTED'):
            self.runtime.invoke('never use original profile session','20260101_private',audit={'invocationRef':'invocation:never','correlationRef':'correlation:never'})
    def test_foreign_scope_drift_unfinished_turn_and_symlink_are_rejected(self):
        session=self.invoke()
        path=self.runtime.session_path(session)
        manifest=native.read(path/'broker-state.json')
        native.write(path/'broker-state.json',{**manifest,'completed':False})
        with self.assertRaisesRegex(ValueError,'BUSY'):
            self.runtime.describe(session)
        native.write(path/'broker-state.json',{**manifest,'scope':{**SCOPE,'actorContextRef':'actor-context:foreign'}})
        with self.assertRaisesRegex(ValueError,'SCOPE'):
            self.runtime.describe(session)
        native.write(path/'broker-state.json',manifest)
        (path/'state.db').unlink()
        (path/'state.db').symlink_to(self.profile/'state.db')
        with self.assertRaisesRegex(ValueError,'UNSAFE'):
            self.runtime.describe(session)
    def test_full_state_integrity_binds_audit_system_prompt_and_session_metadata(self):
        session=self.invoke()
        description=self.runtime.describe(session)
        saved=self.runtime.checkpoint(session,description['historySha256'])
        path=self.runtime.bound/'checkpoints'/(saved['checkpointRef'][11:]+'.json')
        original=native.read(path)
        for changed in [
            {**original,'manifest':{**original['manifest'],'audit':{**original['manifest']['audit'],'lastInvocationRef':'invocation:tampered'}}},
            {**original,'exported':{**original['exported'],'system_prompt':'tampered system prompt'}},
            {**original,'exported':{**original['exported'],'model':'tampered model'}}
        ]:
            native.write(path,changed)
            with self.assertRaisesRegex(ValueError,'STATE_MISMATCH'):
                self.runtime.restore(saved['checkpointRef'],description['historySha256'])
        native.write(path,original)
        self.assertEqual(self.runtime.restore(saved['checkpointRef'],description['historySha256'])['state'],'restored')
    def test_interrupted_resume_preserves_prior_completed_history_without_tool_replay(self):
        session=self.invoke()
        before=self.runtime.describe(session)
        class InterruptAgent(FakeAgent):
            def run_conversation(self,user_message,conversation_history):
                self.db.append_message(self.session,'user',user_message)
                raise RuntimeError('fixture interruption before tool dispatch')
        with self.assertRaisesRegex(RuntimeError,'fixture interruption'):
            self.runtime.invoke('cancelled follow-up',session,InterruptAgent,audit={'invocationRef':'invocation:cancelled-native','correlationRef':'correlation:cancelled-native'})
        restored=self.runtime.describe(session)
        self.assertEqual(restored['historySha256'],before['historySha256'])
        self.assertEqual(restored['lastInvocationRef'],before['lastInvocationRef'])
        self.assertEqual(len(list((self.runtime.bound/'abandoned-turns').iterdir())),1)
        self.runtime.invoke('new explicit follow-up',session,FakeAgent,audit={'invocationRef':'invocation:after-cancel','correlationRef':'correlation:after-cancel'})
        self.assertEqual(self.runtime.describe(session)['messageCount'],8)
    def test_recovery_crash_after_active_state_move_is_idempotently_completed(self):
        session=self.invoke(); before=self.runtime.describe(session)
        class InterruptAgent(FakeAgent):
            def run_conversation(self,user_message,conversation_history):
                self.db.append_message(self.session,'user',user_message)
                raise RuntimeError('interrupted')
        with self.assertRaises(RuntimeError):
            self.runtime.invoke('abandoned followup',session,InterruptAgent,audit={'invocationRef':'invocation:interrupted','correlationRef':'correlation:interrupted'})
        original=self.runtime.make_home
        with patch.object(self.runtime,'make_home',side_effect=RuntimeError('recovery process crash')):
            with self.assertRaisesRegex(RuntimeError,'recovery process crash'):
                self.runtime.describe(session)
        self.assertFalse(self.runtime.session_path(session).exists())
        self.assertEqual(self.runtime.describe(session)['historySha256'],before['historySha256'])
        self.assertFalse((self.runtime.bound/'recoveries'/(session+'.json')).exists())

    def test_source_approval_tool_and_backend_policy_retained_without_credential_export(self):
        config=self.profile/'config.yaml'
        config.write_text(config.read_text()+'platform_toolsets:\n  cli: [hermes-cli]\nagent:\n  disabled_toolsets: [browser]\napprovals:\n  deny: [dangerous-command]\nterminal:\n  backend: local\n')
        policy,enabled,disabled=native.runtime_policy(self.profile,self.runtime.key)
        self.assertEqual(policy['approvals']['deny'],['dangerous-command'])
        self.assertEqual(policy['terminal']['backend'],'local')
        self.assertEqual(enabled,['hermes-cli']); self.assertEqual(disabled,['browser'])
        self.assertNotIn('FAMILY_NATIVE_TEST_KEY',os.environ)
        config.write_text(config.read_text()+'mcp_servers:\n  private-server:\n    token: cannot-persist-policy-secret\n')
        with self.assertRaisesRegex(ValueError,'POLICY_UNSUPPORTED'):
            native.runtime_policy(self.profile,self.runtime.key)

    def test_external_tool_state_is_not_advertised_as_portable(self):
        class BackgroundAgent(FakeAgent):
            tool_arguments = '{"command":"approved tool fixture", "background":true}'
        class BrowserAgent(FakeAgent):
            tool_name = 'browser_navigate'
        for factory in (BackgroundAgent, BrowserAgent):
            session,_ = self.runtime.invoke('completed tool fixture', agent_factory=factory, audit={'invocationRef':'invocation:external-fixture','correlationRef':'correlation:external-fixture'})
            with self.assertRaisesRegex(ValueError,'EXTERNAL_STATE_UNSUPPORTED'):
                self.runtime.describe(session)
        self.assertTrue(native.has_unportable_tool_state([{'role':'tool','content':'{"session_id":"yielded-process"}'}]))
    def test_named_provider_ignores_stale_model_base_url(self):
        config=self.profile/'config.yaml'
        text=config.read_text().replace('  provider: custom:isolated', '  provider: custom:isolated\n  base_url: https://stale.invalid/v1\n  key_env: WRONG_KEY')
        config.write_text(text)
        resolved,key=native.provider(self.profile)
        self.assertEqual(resolved['base_url'],'https://isolated.invalid/v1')
        self.assertEqual(resolved['key_env'],'FAMILY_NATIVE_TEST_KEY')

    def test_installed_default_agent_constructs_with_native_tools_without_running_a_model(self):
        # Real installed class + real constructor. Stop at its conversation API,
        # before any model call; socket guard also rejects startup networking.
        import socket
        path=self.runtime.make_home('hermes-native-'+'f'*32)
        db=self.runtime.activate(path);db.close()
        with patch.object(socket.socket,'connect',side_effect=AssertionError('network forbidden during installed import')):
            import run_agent
        self.assertTrue(hasattr(run_agent,'AIAgent'))
        constructed=[]
        def stop_before_model(agent, **kwargs):
            constructed.append(agent)
            self.assertIsInstance(agent,run_agent.AIAgent)
            self.assertEqual(agent.session_id[:14],'hermes-native-')
            self.assertEqual(agent._session_db.db_path.parent.parent.parent,self.runtime.bound)
            self.assertIn('hermes-cli',agent.enabled_toolsets)
            self.assertTrue(any(tool.get('function',{}).get('name')=='terminal' for tool in agent.tools))
            raise RuntimeError('offline constructor verified; model disabled')
        with patch.object(socket.socket,'connect',side_effect=AssertionError('network forbidden in offline constructor test')), patch.object(run_agent.AIAgent,'run_conversation',stop_before_model):
            with self.assertRaisesRegex(RuntimeError,'offline constructor verified'):
                self.runtime.invoke('never submitted to a model',audit={'invocationRef':'invocation:installed-constructor','correlationRef':'correlation:installed-constructor'})
        self.assertEqual(len(constructed),1)

    def test_owned_config_disables_real_automatic_title_helper_without_auxiliary_request(self):
        source_config=(self.profile/'config.yaml').read_bytes()
        session='hermes-native-'+'e'*32
        path=self.runtime.make_home(session)
        db=self.runtime.activate(path)
        try:
            db.create_session(session,source='family-broker',model='isolated-model')
            from agent import title_generator
            with patch.object(title_generator,'call_llm',side_effect=AssertionError('auxiliary model forbidden')), patch.object(title_generator.threading,'Thread') as thread:
                self.assertFalse(title_generator._auto_title_enabled())
                title_generator.maybe_auto_title(db,session,'A safe isolated test question')
                self.assertIsNone(title_generator.generate_title('A safe isolated test question'))
                thread.assert_not_called()
                title_generator.call_llm.assert_not_called()
            self.assertEqual((self.profile/'config.yaml').read_bytes(),source_config)
        finally:
            db.close()

    def test_concurrent_control_rejected_while_runtime_owns_lock(self):
        with self.assertRaisesRegex(ValueError,'BUSY'):
            native.NativeRuntime(self.profile,SCOPE)

if __name__ == '__main__':
    unittest.main()
