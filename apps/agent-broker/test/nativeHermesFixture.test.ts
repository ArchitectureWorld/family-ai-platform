import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {it,expect} from 'vitest';
const fixtures=fileURLToPath(new URL('./fixtures/native_hermes/',import.meta.url));
function python(code:string,args:string[]=[]){return execFileSync('python3',['-B','-c',code,...args],{env:{...process.env,PYTHONPATH:fixtures},encoding:'utf8'});}
it('test-only SQLite fixture persists across processes and preserves full state during import',()=>{
 const root=mkdtempSync(join(tmpdir(),'native-fixture-')),path=join(root,'state.db');
 try{
 python(`from hermes_state import SessionDB
import sys
d=SessionDB(sys.argv[1]);d.create_session('one',source='family-broker',model='test',system_prompt='prompt',parent_session_id=None)
d.append_message('one','assistant',None,tool_calls=[{'id':'call','function':{'name':'terminal','arguments':'{}'}}],reasoning='reason')
d.append_message('one','tool','result',tool_name='terminal',tool_call_id='call')
d.append_message('one','user','inactive',is_active=0)
d.close()`,[path]);
 expect(python(`from hermes_state import SessionDB
import sys,sqlite3,stat,os
d=SessionDB(sys.argv[1],read_only=True)
assert stat.S_IMODE(os.stat(sys.argv[1]).st_mode)==0o600
s=d.export_session('one');assert s['model']=='test' and s['system_prompt']=='prompt'
m=d.get_messages('one',include_inactive=True);assert len(m)==3 and m[2]['is_active']==0
assert len(d.get_messages('one'))==2
assert m[0]['reasoning']=='reason' and m[0]['tool_calls'][0]['id']=='call' and m[1]['tool_call_id']=='call'
assert len(d.get_messages_as_conversation('one'))==2
try:d.append_message('one','user','forbidden');raise AssertionError('readonly accepted write')
except sqlite3.OperationalError:pass
d.close();d=SessionDB(sys.argv[2]);s['id']='two';assert d.import_sessions([s])['ok']
assert d.get_session('two')['system_prompt']=='prompt'
n=d.get_messages('two',include_inactive=True)
assert [{k:v for k,v in x.items() if k not in ('id','session_id','timestamp')} for x in n]==[{k:v for k,v in x.items() if k not in ('id','session_id','timestamp')} for x in m]
d.close();print('ok')`,[path,join(root,'copy.db')]).trim()).toBe('ok');
 }finally{rmSync(root,{recursive:true,force:true});}
});
it('test-only config fixtures accept JSON YAML and explicit dotenv while rejecting unsupported syntax',()=>{
 expect(python(`import yaml,dotenv,tempfile,pathlib
assert yaml.safe_load('{"agent":{"disabled_toolsets":["browser"]}}')['agent']['disabled_toolsets']==['browser']
for bad in ['model: test','[1,]','{"x":1,"x":2}']:
 try:yaml.safe_load(bad);raise AssertionError('unsupported syntax accepted')
 except ValueError:pass
with tempfile.TemporaryDirectory() as root:
 p=pathlib.Path(root)/'.env';assert dotenv.dotenv_values(p)=={}
 p.write_text('# comment\\nKEY=fixture-value\\n');assert dotenv.dotenv_values(p)=={'KEY':'fixture-value'}
 p.write_text('KEY=$(unsafe)\\n')
 try:dotenv.dotenv_values(p);raise AssertionError('shell syntax accepted')
 except ValueError:pass
print('ok')`).trim()).toBe('ok');
});
