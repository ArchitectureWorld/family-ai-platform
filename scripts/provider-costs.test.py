import importlib.util
import json
import io
import os
from pathlib import Path
import tempfile
import unittest
from datetime import datetime, timezone
from urllib.error import HTTPError
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('costs', Path(__file__).with_name('provider-costs.py'))
m = importlib.util.module_from_spec(spec)
if spec.loader and Path(spec.origin).exists():
    spec.loader.exec_module(m)
NOW = datetime(2026, 11, 17, 8, 30, tzinfo=timezone.utc)
MONTH_START = int(NOW.replace(day=1,hour=0,minute=0).timestamp())
def bucket(value=1, start=MONTH_START, end=MONTH_START+86400, currency='usd'):
    return dict(start_time=start,end_time=end,results=[dict(amount=dict(value=value,currency=currency))])

class CostsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.key = Path(self.temp.name) / 'key'
        self.key.write_text('fake-test-key')
        self.key.chmod(0o600)
    def account(self, provider='openai', **extras):
        return dict(accountId=provider, displayName='测试账户', provider=provider,
                    credentialFile=str(self.key), **extras)
    def test_missing_credentials_is_unknown_not_zero(self):
        row = m.collect_account({k:v for k,v in self.account().items() if k != 'credentialFile'}, NOW)
        self.assertEqual(row['status'], 'not_configured')
        self.assertIsNone(row['remainingCredit'])
        self.assertIsNone(row['monthlySpend'])
    def test_openai_pages_and_utc_month_is_spend_not_balance(self):
        calls = []
        def request(url, key):
            calls.append(url)
            return {'data':[bucket(1.25 if len(calls)==1 else 2.5, MONTH_START+(len(calls)-1)*86400, MONTH_START+len(calls)*86400)],
                    'has_more':len(calls)==1, 'next_page':'next' if len(calls)==1 else None}
        row = m.collect_account(self.account(), NOW, request=request)
        self.assertEqual(row['monthlySpend']['value'], 3.75)
        self.assertEqual(row['monthlySpend']['periodStart'], '2026-11-01T00:00:00Z')
        self.assertEqual(row['monthlySpend']['periodEnd'], '2026-11-17T08:30:00Z')
        self.assertIsNone(row['remainingCredit'])
        self.assertIn('page=next', calls[1])
    def test_costs_month_uses_utc_not_local_calendar_date(self):
        from urllib.parse import parse_qs, urlsplit
        for local_time, expected_start in [
            ('2026-12-01T00:30:00+08:00', '2026-11-01T00:00:00Z'),
            ('2027-01-01T08:00:01+08:00', '2027-01-01T00:00:00Z'),
        ]:
            calls = []
            def request(url, key):
                calls.append(url)
                return dict(data=[], has_more=False)
            snapshot = m.collect({'accounts': [self.account()]}, now=datetime.fromisoformat(local_time), request=request)
            spend = snapshot['accounts'][0]['monthlySpend']
            self.assertEqual(spend['periodStart'], expected_start)
            query = parse_qs(urlsplit(calls[0]).query)
            self.assertEqual(query['limit'], ['31'])
            self.assertEqual(query['bucket_width'], ['1d'])
            self.assertLess(int(query['start_time'][0]), int(query['end_time'][0]))

    def test_empty_verified_month_is_zero(self):
        row=m.collect_account(self.account(), NOW, request=lambda *a:dict(data=[],has_more=False))
        self.assertEqual(row['monthlySpend']['value'],0)
    def test_deepseek_selects_explicit_currency(self):
        row=m.collect_account(self.account('deepseek',currency='CNY'), NOW,
            request=lambda *a:dict(balance_infos=[dict(currency='USD',total_balance='2'),dict(currency='CNY',total_balance='12.50')]))
        self.assertEqual(row['remainingCredit'],dict(value=12.5,currency='CNY'))
        self.assertIsNone(row['monthlySpend'])
    def test_openrouter_remaining_not_total_purchased(self):
        row=m.collect_account(self.account('openrouter'), NOW,request=lambda *a:dict(data=dict(total_credits=100.5,total_usage=25.75)))
        self.assertEqual(row['remainingCredit'],dict(value=74.75,currency='USD'))
    def test_permission_failure_sanitized(self):
        def fail(*args): raise HTTPError('https://secret.invalid',403,'fake-test-key',{},None)
        row=m.collect_account(self.account(), NOW,request=fail)
        self.assertEqual(row['status'],'permission_required')
        self.assertNotIn('fake-test-key',json.dumps(row))
        self.assertNotIn('secret.invalid',json.dumps(row))
    def test_bad_provider_values_never_ready(self):
        for value in [None,True,float('nan'),float('inf'),'garbage']:
            row=m.collect_account(self.account('openrouter'),NOW,request=lambda *a:dict(data=dict(total_credits=value,total_usage=1)))
            self.assertEqual(row['status'],'unavailable')
            self.assertIsNone(row['remainingCredit'])
    def test_repeated_cursor_not_partial_total(self):
        row=m.collect_account(self.account(),NOW,request=lambda *a:dict(data=[],has_more=True,next_page='repeat'))
        self.assertEqual(row['problemCode'],'invalid_response')
        self.assertIsNone(row['monthlySpend'])
    def test_unsafe_credential_permissions_or_symlink_refused(self):
        self.key.chmod(0o644)
        self.assertEqual(m.collect_account(self.account(),NOW)['status'],'permission_required')
        self.key.chmod(0o600)
        link=Path(self.temp.name)/'link';link.symlink_to(self.key)
        self.assertEqual(m.collect_account(self.account(credentialFile2='ignored')|{'credentialFile':str(link)},NOW)['status'],'permission_required')
    def test_atomic_output_private_and_failure_isolation(self):
        config={'accounts':[self.account('deepseek',currency='USD'),self.account('openrouter')]}
        def request(url,key):
            if 'deepseek' in url: raise TimeoutError('private')
            return dict(data=dict(total_credits=5,total_usage=2))
        result=m.collect(config,NOW,request=request)
        out=Path(self.temp.name)/'snapshot.json'
        m.write_snapshot(out,result)
        self.assertEqual(os.stat(out).st_mode & 0o777,0o600)
        self.assertEqual(json.loads(out.read_text())['accounts'][1]['remainingCredit']['value'],3)
        self.assertNotIn('private',out.read_text())
    def test_invalid_config_no_request(self):
        for config in [{'accounts':[self.account(),self.account()]},{'accounts':[self.account()|{'accountId':'../bad'}]},{'accounts':[self.account()|{'displayName':'https://secret'}]},{'accounts':[self.account()]*33}]:
            with self.assertRaises(ValueError):m.collect(config,NOW)
    def test_transport_rejects_oversize_and_invalid_json(self):
        class Reply(io.BytesIO):
            pass
        class Opener:
            def __init__(self, body): self.body = body
            def open(self, request, timeout): return Reply(self.body)
        for raw in [b'x'*(m.MAX_BYTES+1), b'not-json']:
            with patch.object(m, 'build_opener', return_value=Opener(raw)):
                with self.assertRaises(ValueError):
                    m.request_json(m.ENDPOINTS['openai'], 'fake-key')
    def test_transport_uses_fixed_auth_and_timeout(self):
        received = []
        class Opener:
            def open(self, request, timeout):
                received.append((request.full_url, request.get_header('Authorization'), timeout))
                return io.BytesIO(b'{"data":[]}')
        with patch.object(m, 'build_opener', return_value=Opener()):
            self.assertEqual(m.request_json(m.ENDPOINTS['deepseek'], 'fake-key'), {'data':[]})
        self.assertEqual(received,[(m.ENDPOINTS['deepseek'],'Bearer fake-key',15)])
    def test_negative_balance_is_not_clamped(self):
        row=m.collect_account(self.account('openrouter'),NOW,request=lambda *a:dict(data=dict(total_credits=1,total_usage=2)))
        self.assertEqual(row['remainingCredit']['value'],-1)
    def test_wrong_currency_and_partial_failure_clear_amounts(self):
        for response in [dict(data=[bucket(currency='eur')],has_more=False),dict(data=[bucket()],has_more=True)]:
            row=m.collect_account(self.account(),NOW,request=lambda *a:response)
            self.assertEqual(row['status'],'unavailable')
            self.assertIsNone(row['monthlySpend'])
    def test_duplicate_or_overlapping_buckets_rejected_across_pages(self):
        for second in [bucket(), bucket(start=MONTH_START+1,end=MONTH_START+86401)]:
            pages=iter([dict(data=[bucket()],has_more=True,next_page='second'),dict(data=[second],has_more=False)])
            row=m.collect_account(self.account(),NOW,request=lambda *a:next(pages))
            self.assertEqual(row['problemCode'],'invalid_response')
            self.assertIsNone(row['monthlySpend'])
    def test_invalid_bucket_bounds_rejected(self):
        invalid=[bucket(start=True),bucket(end=MONTH_START),bucket(start=MONTH_START-1),bucket(end=MONTH_START+86401),bucket(start=int(NOW.timestamp())+1,end=int(NOW.timestamp())+10),{'results':[]}]
        for value in invalid:
            row=m.collect_account(self.account(),NOW,request=lambda *a:dict(data=[value],has_more=False))
            self.assertEqual(row['status'],'unavailable')
            self.assertEqual(row['problemCode'],'invalid_response')
    def test_exact_month_boundary_cannot_claim_ready(self):
        calls=[]
        def request(*args):
            calls.append(args)
            return dict(data=[],has_more=False)
        row=m.collect_account(self.account(),NOW.replace(day=1,hour=0,minute=0,second=0),request=request)
        self.assertEqual(row['status'],'unavailable')
        self.assertEqual(row['problemCode'],'invalid_response')
        self.assertIsNone(row['monthlySpend'])
        self.assertEqual(calls,[])
    def test_global_budget_keeps_success_and_marks_remaining_unknown(self):
        clock=[0.0]
        calls=[]
        accounts=[self.account('openrouter')|{'accountId':'account-'+str(i)} for i in range(9)]
        def request(*args):
            calls.append(args)
            clock[0] += 29
            return dict(data=dict(total_credits=5,total_usage=2))
        result=m.collect({'accounts':accounts},NOW,request=request,clock=lambda:clock[0])
        self.assertEqual(len(calls),7)
        self.assertEqual([a['status'] for a in result['accounts']],['ready']*6+['unavailable']*3)
        out=Path(self.temp.name)/'budget.json'
        m.write_snapshot(out,result)
        self.assertEqual(len(json.loads(out.read_text())['accounts']),9)
    def test_account_deadline_stops_pagination_and_next_account_continues(self):
        clock=[0.0]
        calls=[]
        def request(url,key):
            calls.append(url)
            clock[0] += 16
            if 'openai' in url:
                return dict(data=[],has_more=True,next_page=str(len(calls)))
            return dict(data=dict(total_credits=5,total_usage=2))
        result=m.collect({'accounts':[self.account(),self.account('openrouter')]},NOW,request=request,clock=lambda:clock[0])
        self.assertEqual(len(calls),3)
        self.assertEqual(result['accounts'][0]['status'],'unavailable')
        self.assertEqual(result['accounts'][1]['status'],'ready')
    def test_real_transport_reduces_timeout_and_checks_chunk_deadline(self):
        clock=[0.0]
        timeouts=[]
        class Reply(io.BytesIO):
            def read1(self,size):
                clock[0] += 3
                return b' '
        class Opener:
            def open(self,request,timeout):
                timeouts.append(timeout)
                return Reply()
        with patch.object(m,'build_opener',return_value=Opener()):
            with self.assertRaises(TimeoutError):
                m.request_json(m.ENDPOINTS['openai'],'fake-key',deadline=5,clock=lambda:clock[0])
        self.assertEqual(timeouts,[5])
    def test_redirect_handler_does_not_forward_authorization(self):
        self.assertIsNone(m.NoRedirect().redirect_request(None,None,302,'found',{},'https://attacker.invalid'))

class SchedulerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.config = Path(self.temp.name) / 'accounts.json'
        self.output = Path(self.temp.name) / 'snapshot.json'
        self.save('First')
    def save(self, name):
        self.config.write_text(json.dumps({'accounts': [{'accountId': 'openai', 'displayName': name, 'provider': 'openai'}]}))
        self.config.chmod(0o600)
    def test_watch_rereads_config_serially_and_recovers_after_invalid_config(self):
        observations = []
        self.config.write_text('invalid secret-content')
        def sleep(seconds):
            observations.append(seconds)
            if len(observations) == 1:
                self.assertFalse(self.output.exists())
                self.save('Recovered')
            else:
                self.assertEqual(json.loads(self.output.read_text())['accounts'][0]['displayName'], 'Recovered')
                raise KeyboardInterrupt()
        errors = io.StringIO()
        with patch('sys.stderr', errors), self.assertRaises(KeyboardInterrupt):
            m.run_watch(str(self.config), str(self.output), 300, sleep=sleep)
        self.assertEqual(observations, [300, 300])
        self.assertNotIn('secret-content', errors.getvalue())
        self.assertNotIn(str(self.config), errors.getvalue())
    def test_config_requires_owned_private_regular_file(self):
        self.config.chmod(0o644)
        with patch('sys.stderr', io.StringIO()):
            self.assertEqual(m.run_once(str(self.config), str(self.output)), 1)
        self.assertFalse(self.output.exists())
        self.config.chmod(0o600)
        link = self.config.with_suffix('.link')
        link.symlink_to(self.config)
        with patch('sys.stderr', io.StringIO()):
            self.assertEqual(m.run_once(str(link), str(self.output)), 1)
    def test_config_rejects_another_owner_without_collecting(self):
        info = list(self.config.stat())
        info[4] = os.geteuid() + 1
        with patch.object(m.os, 'fstat', return_value=os.stat_result(info)), patch.object(m, 'collect') as collect, patch('sys.stderr', io.StringIO()):
            self.assertEqual(m.run_once(str(self.config), str(self.output)), 1)
            collect.assert_not_called()
    def test_scheduler_rejects_unsafe_intervals_without_collection(self):
        for interval in [0, 59, 601, True]:
            with self.assertRaises(ValueError):
                m.run_watch(str(self.config), str(self.output), interval)
        self.assertFalse(self.output.exists())
    def test_output_lock_prevents_competing_collectors_and_releases(self):
        with m.output_lock(str(self.output)):
            with self.assertRaises((BlockingIOError, PermissionError)):
                with m.output_lock(str(self.output)):
                    self.fail('second collector acquired lock')
        with m.output_lock(str(self.output)):
            pass
    def test_interruption_during_snapshot_removes_temporary_file(self):
        with patch.object(m.json, 'dump', side_effect=KeyboardInterrupt()):
            with self.assertRaises(KeyboardInterrupt):
                m.write_snapshot(self.output, {'accounts': []})
        self.assertEqual(list(Path(self.temp.name).glob('.provider-costs-*')), [])
    def test_subprocess_watch_runs_two_cycles_and_sigterm_exits_cleanly(self):
        import subprocess, sys
        code = """import importlib.util,sys,os,signal,json
from pathlib import Path
spec=importlib.util.spec_from_file_location('collector',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
config,output=sys.argv[2:4];calls=[]
def sleep(seconds):
 calls.append(seconds)
 if len(calls)==1:
  value=json.loads(Path(config).read_text());value['accounts'][0]['displayName']='Second';Path(config).write_text(json.dumps(value))
 else:os.kill(os.getpid(),signal.SIGTERM)
m.time.sleep=sleep
sys.argv=['collector','--config',config,'--output',output,'--watch','--interval-seconds','60']
raise SystemExit(m.main())
"""
        result = subprocess.run([sys.executable, '-c', code, str(Path(m.__file__)), str(self.config), str(self.output)], capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        self.assertEqual(json.loads(self.output.read_text())['accounts'][0]['displayName'], 'Second')
        self.assertEqual(self.output.stat().st_mode & 0o777, 0o600)
    def test_cancellation_during_collection_does_not_start_next_account(self):
        account = {'accountId': 'openai-one', 'displayName': 'First', 'provider': 'openai', 'credentialFile': str(self.config)}
        other = {**account, 'accountId': 'openai-two'}
        with patch.object(m, 'read_key', return_value='fake-key'):
            calls = []
            def interrupted(url, key):
                calls.append(url)
                raise KeyboardInterrupt()
            with self.assertRaises(KeyboardInterrupt):
                m.collect({'accounts': [account, other]}, now=NOW, request=interrupted)
            self.assertEqual(len(calls), 1)
    def test_sigterm_during_atomic_write_cleans_temporary_file(self):
        import subprocess, sys
        code = """import importlib.util,sys,os,signal
spec=importlib.util.spec_from_file_location('collector',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
config,output=sys.argv[2:4]
def interrupted(*args,**kwargs):os.kill(os.getpid(),signal.SIGTERM)
m.json.dump=interrupted
sys.argv=['collector','--config',config,'--output',output,'--watch']
raise SystemExit(m.main())
"""
        result = subprocess.run([sys.executable, '-c', code, str(Path(m.__file__)), str(self.config), str(self.output)], capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        self.assertFalse(self.output.exists())
        self.assertEqual(list(Path(self.temp.name).glob('.provider-costs-*')), [])
        with m.output_lock(str(self.output)):
            pass
    def test_sigint_while_waiting_stops_without_new_cycle(self):
        import subprocess, sys, signal, time
        process = subprocess.Popen([sys.executable, str(Path(m.__file__)), '--config', str(self.config), '--output', str(self.output), '--watch'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            deadline = time.monotonic() + 3
            while not self.output.exists() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(self.output.exists())
            before = self.output.read_bytes()
            process.send_signal(signal.SIGINT)
            stdout, stderr = process.communicate(timeout=3)
            self.assertEqual(process.returncode, 0, stderr)
            self.assertEqual(stderr, '')
            self.assertEqual(self.output.read_bytes(), before)
        finally:
            if process.poll() is None:
                process.kill(); process.wait()

class OutputDirectoryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name) / 'cache'
        self.directory.mkdir(mode=0o700)
        self.output = self.directory / 'snapshot.json'
    def operation(self, kind, output=None):
        output = output or self.output
        if kind == 'snapshot':
            m.write_snapshot(output, {'accounts': []})
        else:
            with m.output_lock(output):
                pass
    def test_rejects_group_or_other_writable_output_directory(self):
        for mode in [0o770, 0o707]:
            self.directory.chmod(mode)
            for kind in ['snapshot', 'lock']:
                with self.subTest(mode=mode, kind=kind), self.assertRaises(PermissionError):
                    self.operation(kind)
            self.assertEqual(list(self.directory.iterdir()), [])
        self.directory.chmod(0o700)
    def test_rejects_symlink_output_directory(self):
        link = Path(self.temp.name) / 'cache-link'
        link.symlink_to(self.directory, target_is_directory=True)
        for kind in ['snapshot', 'lock']:
            with self.subTest(kind=kind), self.assertRaises(OSError):
                self.operation(kind, link / 'snapshot.json')
        self.assertEqual(list(self.directory.iterdir()), [])
    def test_rejects_output_directory_owned_by_another_uid(self):
        target = self.directory.stat()
        original = os.fstat
        def fstat(fd):
            info = original(fd)
            if info.st_ino == target.st_ino and info.st_dev == target.st_dev:
                fields = list(info); fields[4] = os.geteuid() + 1
                return os.stat_result(fields)
            return info
        with patch.object(m.os, 'fstat', side_effect=fstat):
            for kind in ['snapshot', 'lock']:
                with self.subTest(kind=kind), self.assertRaises(PermissionError):
                    self.operation(kind)
        self.assertEqual(list(self.directory.iterdir()), [])
    def test_rejects_nonsticky_shared_writable_ancestor(self):
        ancestor = Path(self.temp.name)
        ancestor.chmod(0o777)
        try:
            for kind in ['snapshot', 'lock']:
                with self.subTest(kind=kind), self.assertRaises(PermissionError):
                    self.operation(kind)
        finally:
            ancestor.chmod(0o700)
    def test_rejects_unsafe_existing_lock_without_changing_it(self):
        lock = Path(str(self.output) + '.lock')
        lock.write_text('keep')
        lock.chmod(0o644)
        with self.assertRaises(PermissionError):
            self.operation('lock')
        self.assertEqual(lock.read_text(), 'keep')
        self.assertEqual(lock.stat().st_mode & 0o777, 0o644)
        lock.unlink()
        target = self.directory / 'target'
        target.write_text('keep'); target.chmod(0o600)
        lock.symlink_to(target)
        with self.assertRaises(OSError):
            self.operation('lock')
        self.assertTrue(lock.is_symlink())
        self.assertEqual(target.read_text(), 'keep')
    def test_temp_name_collision_does_not_delete_preexisting_file(self):
        prior = self.directory / '.provider-costs-collision'
        prior.write_text('do not delete')
        with patch.object(m.secrets, 'token_hex', return_value='collision'):
            with self.assertRaises(FileExistsError):
                m.write_snapshot(self.output, {'accounts': []})
        self.assertEqual(prior.read_text(), 'do not delete')
    def test_trusted_sticky_ancestor_allows_owned_private_child(self):
        ancestor = Path(self.temp.name)
        ancestor.chmod(0o1777)
        try:
            self.operation('snapshot')
            self.operation('lock')
            self.assertEqual(json.loads(self.output.read_text()), {'accounts': []})
        finally:
            ancestor.chmod(0o700)
    def test_atomic_write_is_anchored_to_validated_directory_fd(self):
        original = os.replace
        moved = Path(self.temp.name) / 'moved-cache'
        def replace(source, destination, **kwargs):
            self.directory.rename(moved)
            self.directory.mkdir(mode=0o700)
            self.output.write_text('untouched replacement directory')
            self.assertIsNotNone(kwargs.get('src_dir_fd'))
            self.assertEqual(kwargs['src_dir_fd'], kwargs.get('dst_dir_fd'))
            return original(source, destination, **kwargs)
        with patch.object(m.os, 'replace', side_effect=replace):
            m.write_snapshot(self.output, {'accounts': []})
        self.assertEqual(self.output.read_text(), 'untouched replacement directory')
        self.assertEqual(json.loads((moved / 'snapshot.json').read_text()), {'accounts': []})
        self.assertEqual(list(moved.glob('.provider-costs-*')), [])

if __name__ == '__main__': unittest.main()
