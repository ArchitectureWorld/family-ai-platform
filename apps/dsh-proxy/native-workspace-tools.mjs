import {createWorkspaceReader} from './workspace-reader.mjs';
import {createGatewayAuthority} from './gateway-authority.mjs';
export const inject=['tools','agents'];
export const WORKSPACE_READ_TOOL='family_read_workspace';
const coreKey=Symbol.for('family.dsh.private-admission');
const deny=()=>{throw Error('DSH_WORKSPACE_TOOL_DENIED');};
export async function installWorkspaceTools(ctx,config,defineTool,{authorityFactory=createGatewayAuthority}={}){
 if(!config||Object.keys(config).sort().join()!=='authoritySocket,workspace'||typeof ctx.tools.guard!=='function')deny();
 const authority=authorityFactory(config.authoritySocket),reader=await createWorkspaceReader(config.workspace),admissions=new Map();
 const capture=agent=>{const core=globalThis[coreKey];if(typeof core?.captureTool!=='function')deny();return core.captureTool(agent);};
 ctx.tools.register(defineTool({name:WORKSPACE_READ_TOOL,description:'Read a UTF-8 text file inside this member workspace. Use a relative path. Hidden files, links and files over 256 KiB are unavailable.',parameters:{path:{type:'string',required:true}},output:{schema:{type:'object',additionalProperties:false,properties:{path:{type:'string',required:true},content:{type:'string',required:true}}},render:(_args,value)=>[{type:'text',text:value.content}]},isConcurrencySafe:()=>true,async execute(args,exec){const admitted=admissions.get(exec.token);admissions.delete(exec.token);if(!admitted||admitted.agent!==exec.agent||!args||Object.keys(args).join()!=='path')deny();await admitted.handle.verify(authority,exec.signal);const content=await reader.read(args.path,exec.signal);await admitted.handle.verify(authority,exec.signal);return {path:args.path,content};}}));
 ctx.on('agent/request',async({agent},next)=>{const handle=capture(agent);handle.check();const request=await next();handle.check();return {...request,tools:(request.tools??[]).filter(t=>t.name===WORKSPACE_READ_TOOL)};});
 // Monotonic guard cannot be bypassed by another plugin returning early from pre-execute.
 ctx.tools.guard(exec=>{try{if(exec.name!==WORKSPACE_READ_TOOL||typeof exec.token!=='symbol')deny();let admitted=admissions.get(exec.token);if(!admitted){if(admissions.size>=256)deny();admitted={agent:exec.agent,handle:capture(exec.agent)};admissions.set(exec.token,admitted);}if(admitted.agent!==exec.agent)deny();admitted.handle.check();}catch{return 'DSH_WORKSPACE_TOOL_DENIED';}});
 ctx.on('tools/result',exec=>admissions.delete(exec.token));
 ctx.on('dispose',()=>{admissions.clear();return reader.close();});
}
export async function apply(ctx,config){const {defineTool}=await import('@deepseek-ai/dsh-tools');return installWorkspaceTools(ctx,config,defineTool);}
