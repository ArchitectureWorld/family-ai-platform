const fail=code=>{throw Object.assign(Error(code),{code});};
export function memberProfile(member){if(!['profile_a','profile_b'].includes(member))fail('invalid_member');return Object.freeze({member,route:'openai-official-'+member,model:'gpt-6.1-sol',endpoint:'https://api.openai.com/v1/responses'});}
export function requestBody(r,limit){
 if(!r||r.model!==undefined&&r.model!=='gpt-6.1-sol'||r.previous_response_id||r.conversation||r.background||r.stream===false)fail('unsupported_request');
 if(!Number.isInteger(limit)||limit<16||limit>4096||!Array.isArray(r.input)||!r.input.length)fail('invalid_request');
 const input=r.input.map(m=>{if(m?.type==='reasoning'){if(Object.keys(m).some(k=>!['id','type','summary','encrypted_content','status'].includes(k))||typeof m.id!=='string'||!Array.isArray(m.summary)||m.summary.some(s=>s.type!=='summary_text'||typeof s.text!=='string')||m.encrypted_content!==undefined&&typeof m.encrypted_content!=='string')fail('unsupported_context');return structuredClone(m);}if(!m||m.type&&m.type!=='message'||!['user','assistant','system','developer'].includes(m.role))fail('unsupported_context');let content=m.content;if(typeof content==='string')content=[{type:m.role==='assistant'?'output_text':'input_text',text:content}];if(!Array.isArray(content)||!content.length)fail('unsupported_context');if(m.id!==undefined&&typeof m.id!=='string'||m.status!==undefined&&!['completed','in_progress','incomplete'].includes(m.status))fail('unsupported_context');return {type:'message',role:m.role,...(m.id===undefined?{}:{id:m.id}),...(m.status===undefined?{}:{status:m.status}),content:content.map(c=>{if(!['input_text','output_text'].includes(c?.type)||typeof c.text!=='string')fail('unsupported_context');if(c.annotations!==undefined&&!Array.isArray(c.annotations))fail('unsupported_context');return {type:c.type,text:c.text,...(c.annotations===undefined?{}:{annotations:structuredClone(c.annotations)})};})};});
 if(r.tools!==undefined&&!Array.isArray(r.tools)||r.tool_choice&&r.tool_choice!=='none'&&r.tool_choice!=='auto')fail('unsupported_tools');
 const requested=r.max_output_tokens??limit;if(!Number.isInteger(requested)||requested<16)fail('invalid_request');
 const body={model:'gpt-6.1-sol',input,stream:true,store:false,include:['reasoning.encrypted_content'],max_output_tokens:Math.min(requested,limit)};
 if(r.include!==undefined){if(!Array.isArray(r.include)||r.include.some(x=>x!=='reasoning.encrypted_content'))fail('unsupported_context');}
 if(r.reasoning!==undefined){const q=r.reasoning;if(!q||typeof q!=='object'||Array.isArray(q)||Object.keys(q).some(k=>!['effort','summary'].includes(k))||q.effort!==undefined&&!['none','minimal','low','medium','high','xhigh'].includes(q.effort)||q.summary!==undefined&&!['auto','concise','detailed'].includes(q.summary))fail('unsupported_context');body.reasoning=structuredClone(q);}
 if(r.instructions!==undefined){if(typeof r.instructions!=='string')fail('unsupported_context');body.instructions=r.instructions;}
 return {body,toolsStripped:(r.tools?.length??0)>0,outputLimitApplied:requested>limit};
}
function item(i){if(i?.type==='message'){if(i.role!=='assistant'||!Array.isArray(i.content))fail('unsupported_output');for(const c of i.content)if(!['output_text','refusal'].includes(c.type))fail('unsupported_output');return;}if(i?.type==='reasoning')return;fail('unsupported_tools');}
export function checkEvent(e){
 if(!e||typeof e.type!=='string')fail('malformed_stream');
 if(e.type==='response.incomplete')fail(e.response?.incomplete_details?.reason==='max_output_tokens'?'output_limit_reached':'upstream_unknown');
 if(['response.failed','error'].includes(e.type))fail('upstream_unknown');
 if(['response.created','response.in_progress','response.completed'].includes(e.type)){for(const i of e.response?.output??[])item(i);if(e.type==='response.completed'){if(e.response?.status!=='completed')fail('upstream_unknown');return 'terminal';}return 'forward';}
 if(['response.output_item.added','response.output_item.done'].includes(e.type)){item(e.item);return 'forward';}
 if(['response.content_part.added','response.content_part.done'].includes(e.type)){if(!['output_text','refusal'].includes(e.part?.type))fail('unsupported_output');return 'forward';}
 if(['response.output_text.delta','response.output_text.done','response.refusal.delta','response.refusal.done','response.reasoning_summary_part.added','response.reasoning_summary_part.done','response.reasoning_summary_text.delta','response.reasoning_summary_text.done','response.reasoning_text.delta','response.reasoning_text.done'].includes(e.type))return 'forward';
 fail('unsupported_output');
}
