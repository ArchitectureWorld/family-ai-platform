/** Opt-in real rc.3 engine test. The provider is a LOCAL SYNTHETIC SSE fixture,
 * never a user's configured model or proof of real provider success. */
import { it, expect } from 'vitest';
import { createServer } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import {DshBrokerDispatcher} from '../src/dshDispatcher.js';
import {loadDshStartup} from '../src/dshStartup.js';
import type {AgentInvocationResultV1} from '@family-ai/contracts';

const cli = process.env.DSH_ENGINE_CLI;
const pause = (ms:number) => new Promise<void>(resolve => setTimeout(resolve,ms));
async function stop(child:ChildProcess) {
  if (child.exitCode !== null) return;
  const exited = new Promise<void>(resolve => child.once('exit',()=>resolve()));
  child.kill('SIGTERM');
  const force = setTimeout(()=>child.kill('SIGKILL'),3000);
  await exited; clearTimeout(force);
}
it.skipIf(!cli)('private startup and broker dispatcher with real rc.3 engines preserve final-message isolation and receipt recovery', async()=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-engine-fixture-'));
  const model={providerKey:'canvas-fixture',modelKey:'fixture-text'};
  const members=['ALPHA','BETA'].map((label,index)=>{
    const dir=join(root,label);const home=join(dir,'home');const workspace=join(dir,'workspace');
    mkdirSync(home,{recursive:true});mkdirSync(workspace);
    const subject='family:'+(index===0?'a':'b').repeat(64);const port=32583+index;
    const binding={canvasAgentBindingId:randomUUID(),isolationKey:subject,endpointRef:`http://127.0.0.1:${port}`};
    return {label,dir,home,workspace,port,binding,child:undefined as ChildProcess|undefined,
      config:{authSubject:subject,endpoint:binding.endpointRef,cookieFile:join(dir,'cookie'),workspace,stateDirectory:join(dir,'adapter'),models:[{...model,displayName:'LOCAL SYNTHETIC fixture',capabilities:{text:true}}],defaultModel:model},
      input:{commandId:randomUUID(),binding,canvasSessionId:randomUUID(),model,toolPolicy:{allowedToolKeys:[],deniedToolKeys:[],approvalRequiredToolKeys:[]},context:[]},
      requestBodies:[] as string[]};
  });
  const fixture=createServer(async(req,res)=>{
    const member=members.find(m=>req.url?.startsWith(`/${m.label}/v1/`));
    if(!member){res.writeHead(404);res.end();return;}
    if(req.method==='GET'&&req.url===`/${member.label}/v1/models`) {
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify({data:[{id:'fixture-text',object:'model',owned_by:'local-test'}]}));return;
    }
    if(req.method!=='POST'||req.url!==`/${member.label}/v1/chat/completions`){res.writeHead(404);res.end();return;}
    let body='';for await(const chunk of req)body+=String(chunk);member.requestBodies.push(body);
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
    const chunk=(delta:Record<string,string>,finish_reason:string|null=null)=>({id:'fixture-completion',object:'chat.completion.chunk',created:1,model:'fixture-text',choices:[{index:0,delta,finish_reason}]});
    for(const value of [chunk({role:'assistant'}),chunk({content:'LOCAL SYNTHETIC '}),chunk({content:member.label+' response'}),chunk({},'stop')]) {
      res.write('data: '+JSON.stringify(value)+'\n\n');await pause(25);
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve=>fixture.listen(0,'127.0.0.1',resolve));
  const address=fixture.address();if(!address||typeof address==='string')throw new Error('Fixture failed to bind');
  for(const member of members){
    writeFileSync(join(member.dir,'fixture.yml'),`- id: llm-pi-ai\n  config:\n    providers:\n      canvas-fixture:\n        apiKeyEnv: CANVAS_FIXTURE_KEY\n        api: openai-completions\n        baseURL: http://127.0.0.1:${address.port}/${member.label}/v1\n        retryPolicy:\n          mode: normal\n          maxRetries: 0\n        models:\n          - id: fixture-text\n            name: LOCAL SYNTHETIC fixture\n            contextWindow: 32768\n`);
  }
  const start=async(member:typeof members[number])=>{
    // Never inherit provider credentials, proxy settings, or the user's HOME.
    const child=member.child=spawn(process.env.DSH_ENGINE_NODE ?? process.execPath,[cli!,'--profile','web','--patch',join(member.dir,'fixture.yml'),'--no-open','--host','127.0.0.1','--port',String(member.port)],{
      cwd:dirname(cli!),env:{PATH:process.env.PATH,HOME:member.home,DSH_HOME:member.home,CANVAS_FIXTURE_KEY:'synthetic-not-a-user-secret'},stdio:['ignore','pipe','pipe']});
    let logs='';child.stdout!.on('data',d=>logs+=d);child.stderr!.on('data',d=>logs+=d);
    let launch:RegExpMatchArray|null=null;
    const pattern=new RegExp(`http://127\\.0\\.0\\.1:${member.port}/\\?token=[A-Za-z0-9_-]+`);
    for(let n=0;n<150;n++){launch=logs.match(pattern);if(launch)break;if(child.exitCode!==null)break;await pause(100);}
    if(!launch)throw new Error('DSH startup failed: '+logs.replace(/token=[A-Za-z0-9_-]+/g,'token=REDACTED').slice(-1400));
    const login=await fetch(launch[0],{redirect:'manual'});
    const cookie=login.headers.get('set-cookie')?.split(';')[0];if(!cookie)throw new Error('DSH login failed');
    writeFileSync(member.config.cookieFile,cookie,{mode:0o600});
  };
  const targets=members.map((m,index)=>({ownerScope:'actor-context:'+(index===0?'a':'b').repeat(64),product:'canvas' as const,agentRef:'agent:dsh-'+m.label.toLowerCase(),endpoint:m.config.endpoint,stateDir:m.config.stateDirectory,cookieFile:m.config.cookieFile,workspace:m.workspace,model:{provider:model.providerKey,model:model.modelKey}}));
  const configPath=join(root,'targets.json');writeFileSync(configPath,JSON.stringify({targets}),{mode:0o600});
  const runners=()=>loadDshStartup(configPath);
  try {
    await Promise.all(members.map(start));
    let setup=await runners();let dispatcher=new DshBrokerDispatcher(setup.dshRunners);
    expect(await Promise.all(targets.map(t=>setup.dshRuntimeProbe(t.agentRef)))).toEqual([true,true]);
    const externalRefs:string[]=[];
    for(let round=1;round<=2;round++){
      await Promise.all(members.map(async(member,index)=>{
        const target=targets[index]!;
        const request={protocolVersion:1 as const,resultPersistence:'durable-v1' as const,actorContextRef:target.ownerScope,product:'canvas' as const,agentRef:target.agentRef,localSessionRef:'local-session:test',invocationRef:'invocation:'+member.label.toLowerCase()+'-'+round,correlationRef:'correlation:'+member.label.toLowerCase()+'-'+round,prompt:`LOCAL SYNTHETIC ${member.label} private prompt, round ${round}. Do not call tools.`,timeoutMs:20000,...(externalRefs[index]?{externalSessionRef:externalRefs[index]}:{})};
        const requestSha256=createHash('sha256').update(JSON.stringify(request)).digest('hex');
        const response=await dispatcher.dispatch('/v1/invocations',request,requestSha256);expect(response?.status).toBe(200);const result=response!.body as AgentInvocationResultV1;
        expect(result.status).toBe('succeeded');expect(result.output).toBe(`LOCAL SYNTHETIC ${member.label} response`);
        const count=member.requestBodies.length;
        expect(await dispatcher.dispatch('/v1/invocations',request,requestSha256)).toEqual(response);
        const {prompt:ignoredPrompt,resultPersistence:ignoredPersistence,...scope}=request;void ignoredPrompt;void ignoredPersistence;
        expect(await dispatcher.dispatch('/v1/invocations/recover',{...scope,requestSha256},undefined)).toEqual(response);
        expect(member.requestBodies).toHaveLength(count);
        if(round===2)expect(result.externalSessionRef).toBe(externalRefs[index]);
        externalRefs[index]=result.externalSessionRef;
        const foreign={...request,agentRef:targets[1-index]!.agentRef};
        expect((await dispatcher.dispatch('/v1/invocations',foreign,requestSha256))?.status).toBe(503);
        expect(member.requestBodies.every(body=>!body.includes(`LOCAL SYNTHETIC ${members[1-index]!.label}`))).toBe(true);
      }));
      expect(externalRefs[0]).not.toBe(externalRefs[1]);
      if(round===1){
        await Promise.all(members.map(member=>stop(member.child!)));
        await Promise.all(members.map(start));setup=await runners();dispatcher=new DshBrokerDispatcher(setup.dshRunners);
      }
    }
  } finally {
    await Promise.all(members.flatMap(member=>member.child?[stop(member.child)]:[]));
    await new Promise<void>(resolve=>fixture.close(()=>resolve()));
  }
},60000);
