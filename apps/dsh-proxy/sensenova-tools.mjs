// Opt-in wire codec only. It does not execute tools or grant filesystem access.
import {SENSENOVA_PROFILE} from './sensenova-profile.mjs';
const fail=code=>{throw Object.assign(Error(code),{code});};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const name=v=>typeof v==='string'&&/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(v);
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
function policyNames(policy){
 if(!object(policy)||!Array.isArray(policy.allowedToolNames)||policy.allowedToolNames.length>128||policy.allowedToolNames.some(v=>!name(v))||new Set(policy.allowedToolNames).size!==policy.allowedToolNames.length)fail('tool_policy_required');
 return new Set(policy.allowedToolNames);
}
function jsonArguments(text,code){
 if(typeof text!=='string'||Buffer.byteLength(text)>65536)fail(code);
 try{if(!object(JSON.parse(text)))fail(code);}catch{fail(code);}
}
export function prepareToolChatRequest(r,limit,policy){
 const allowed=policyNames(policy);
 if(!object(r)||r.model!==undefined&&r.model!==SENSENOVA_PROFILE.model||r.stream===false||!Array.isArray(r.messages)||!r.messages.length||r.messages.length>1000)fail('unsupported_request');
 if(r.functions!==undefined||r.function_call!==undefined||!Array.isArray(r.tools)||!r.tools.length||r.tools.length>128)fail('unsupported_tools');
 const advertised=new Set();
 const tools=r.tools.map(t=>{
  const f=t?.function;
  if(!object(t)||t.type!=='function'||!object(f)||!allowed.has(f.name)||advertised.has(f.name)||!object(f.parameters)||f.parameters.type!=='object'||f.description!==undefined&&typeof f.description!=='string')fail('unsupported_tools');
  advertised.add(f.name);
  return {type:'function',function:{name:f.name,...(f.description===undefined?{}:{description:f.description}),parameters:structuredClone(f.parameters)}};
 });
 if(r.tool_choice!==undefined&&!['auto','none','required'].includes(r.tool_choice))fail('unsupported_tools');
 const pending=new Set(),seen=new Set();
 const messages=r.messages.map(m=>{
  if(!object(m)||m.function_call!==undefined)fail('tool_history_invalid');
  if(m.role==='tool'){
   if(!id(m.tool_call_id)||!pending.has(m.tool_call_id)||typeof m.content!=='string'||m.tool_calls!==undefined)fail('tool_history_invalid');
   pending.delete(m.tool_call_id);return {role:'tool',tool_call_id:m.tool_call_id,content:m.content};
  }
  if(pending.size||!['system','developer','user','assistant'].includes(m.role)||m.tool_call_id!==undefined)fail('tool_history_invalid');
  if(m.tool_calls!==undefined){
   if(m.role!=='assistant'||!Array.isArray(m.tool_calls)||!m.tool_calls.length||m.tool_calls.length>128||m.content!==null&&m.content!==undefined&&typeof m.content!=='string')fail('tool_history_invalid');
   const calls=m.tool_calls.map(c=>{
    if(!object(c)||!id(c.id)||seen.has(c.id)||c.type!=='function'||!object(c.function)||!advertised.has(c.function.name))fail('tool_history_invalid');
    jsonArguments(c.function.arguments,'tool_history_invalid');seen.add(c.id);pending.add(c.id);
    return {id:c.id,type:'function',function:{name:c.function.name,arguments:c.function.arguments}};
   });
   return {role:'assistant',content:m.content??null,tool_calls:calls};
  }
  if(typeof m.content!=='string')fail('tool_history_invalid');
  return {role:m.role,content:m.content};
 });
 if(pending.size)fail('tool_history_invalid');
 const requested=r.max_tokens??r.max_completion_tokens??limit;
 if(!Number.isInteger(requested)||requested<1||!Number.isInteger(limit)||limit<16||limit>4096)fail('invalid_request');
 const body={model:SENSENOVA_PROFILE.model,messages,tools,tool_choice:r.tool_choice??'auto',stream:true,max_tokens:Math.min(requested,limit)};
 if(Buffer.byteLength(JSON.stringify(body))>262144)fail('request_too_large');
 return {body,toolsStripped:false,outputLimitApplied:requested>limit,streamPolicy:Object.freeze({allowedToolNames:Object.freeze([...advertised]),toolChoice:body.tool_choice})};
}
export function createToolChatStreamValidator(policy){
 const allowed=policyNames(policy),calls=new Map();
 if(!['auto','none','required'].includes(policy.toolChoice))fail('tool_policy_required');
 let terminal=false,failed=false,total=0,usageSeen=false;
 function accept(e){
  if(failed)fail('malformed_stream');
  try{
   if(!object(e)||e.error||!Array.isArray(e.choices)||e.choices.length>1)fail('malformed_stream');
   total+=Buffer.byteLength(JSON.stringify(e));if(total>1048576)fail('response_too_large');
   if(e.choices.length===0){
    const allowedKeys=['id','object','created','model','system_fingerprint','choices','usage'];
    const usageKeys=['prompt_tokens','completion_tokens','total_tokens','prompt_tokens_details','completion_tokens_details'];
    if(!terminal||usageSeen||Object.keys(e).some(k=>!allowedKeys.includes(k))||!object(e.usage)||!Object.keys(e.usage).length||Object.keys(e.usage).some(k=>!usageKeys.includes(k)))fail('malformed_stream');
    for(const [k,v] of Object.entries(e.usage)){
     if(k.endsWith('_details')){if(v!==null&&(!object(v)||Object.values(v).some(n=>!Number.isSafeInteger(n)||n<0)))fail('malformed_stream');}
     else if(!Number.isSafeInteger(v)||v<0)fail('malformed_stream');
    }
    usageSeen=true;return 'forward';
   }
   if(terminal)fail('malformed_stream');
   const c=e.choices[0],d=c.delta??{};
   if(c.index!==0||!object(d)||c.message!==undefined||d.function_call!==undefined||d.role!==undefined&&d.role!=='assistant'||d.content!==undefined&&d.content!==null&&typeof d.content!=='string')fail('malformed_stream');
   if(d.tool_calls!==undefined){
    if(!Array.isArray(d.tool_calls)||d.tool_calls.length>128)fail('malformed_stream');
    for(const part of d.tool_calls){
     if(!object(part)||!Number.isInteger(part.index)||part.index<0||part.index>=128||part.type!==undefined&&part.type!=='function'||part.function!==undefined&&!object(part.function))fail('malformed_stream');
     const call=calls.get(part.index)??{id:'',name:'',arguments:''};
     if(part.id!==undefined){if(!id(part.id)||call.id&&call.id!==part.id)fail('malformed_stream');call.id=part.id;}
     for(const key of ['name','arguments'])if(part.function?.[key]!==undefined){if(typeof part.function[key]!=='string')fail('malformed_stream');call[key]+=part.function[key];}
     if(call.name.length>128||Buffer.byteLength(call.arguments)>65536)fail('malformed_stream');calls.set(part.index,call);
    }
   }
   if(c.finish_reason==='length')fail('output_limit_reached');
   if(c.finish_reason!==undefined&&c.finish_reason!==null){
    if(c.finish_reason==='tool_calls'){
     if(policy.toolChoice==='none')fail('unsupported_tools');
     if(!calls.size)fail('malformed_stream');const seen=new Set();
     for(let i=0;i<calls.size;i++){
      const call=calls.get(i);if(!call||!id(call.id)||seen.has(call.id))fail('malformed_stream');
      if(!allowed.has(call.name))fail('unsupported_tools');jsonArguments(call.arguments,'malformed_stream');seen.add(call.id);
     }
    }else{if(c.finish_reason!=='stop'||calls.size)fail('malformed_stream');if(policy.toolChoice==='required')fail('unsupported_tools');}
    terminal=true;return 'terminal';
   }
   return 'forward';
  }catch(e){failed=true;throw e;}
 }
 return Object.freeze({accept,complete(){if(!terminal||failed)fail('incomplete_stream');return true;}});
}
