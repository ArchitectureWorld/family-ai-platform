const fail=code=>{throw Object.assign(Error(code),{code});};
export const SENSENOVA_PROFILE=Object.freeze({provider:'sensenova',protocol:'openai-completions',endpoint:'https://token.sensenova.cn/v1/chat/completions',model:'sensenova-6.8-flash-lite'});
export function chatRequestBody(r,limit){
 if(!r||r.model!==undefined&&r.model!==SENSENOVA_PROFILE.model||r.stream===false||!Array.isArray(r.messages)||!r.messages.length||r.messages.length>1000)fail('unsupported_request');
 const messages=r.messages.map(m=>{if(!m||!['system','developer','user','assistant'].includes(m.role)||typeof m.content!=='string'||m.tool_calls||m.function_call||m.tool_call_id)fail('unsupported_tools');return {role:m.role,content:m.content};});
 if(r.functions||r.function_call||r.tool_choice&&r.tool_choice!=='none'&&r.tool_choice!=='auto'||r.tools!==undefined&&!Array.isArray(r.tools))fail('unsupported_tools');
 const requested=r.max_tokens??r.max_completion_tokens??limit;if(!Number.isInteger(requested)||requested<1||!Number.isInteger(limit)||limit<16||limit>4096)fail('invalid_request');
 return {body:{model:SENSENOVA_PROFILE.model,messages,stream:true,max_tokens:Math.min(requested,limit)},toolsStripped:(r.tools?.length??0)>0,outputLimitApplied:requested>limit};
}
export function checkChatEvent(e){if(!e||e.error||!Array.isArray(e.choices)||e.choices.length>1)fail('malformed_stream');let terminal=false;for(const c of e.choices){if(c.index!==0||c.delta?.tool_calls||c.delta?.function_call||c.message?.tool_calls||c.message?.function_call||['tool_calls','function_call'].includes(c.finish_reason)||c.delta?.role&&c.delta.role!=='assistant')fail('unsupported_tools');if(c.delta?.content!==undefined&&typeof c.delta.content!=='string')fail('malformed_stream');if(c.finish_reason==='length')fail('output_limit_reached');if(c.finish_reason){if(c.finish_reason!=='stop')fail('malformed_stream');terminal=true;}}return terminal?'terminal':'forward';}
