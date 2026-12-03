const SOURCE={routeRef:'route:family-sensenova',credentialRef:'credential:existing-sensenova-service',provider:'sensenova',protocol:'openai-completions',endpoint:'https://token.sensenova.cn/v1/chat/completions',model:'sensenova-6.8-flash-lite',billingRef:'billing:sensenova-existing-api-account'};
const record=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
export function normalizeDshModelConfig(v){
 const invalid=()=>{throw Error('ADMIN_DSH_MODEL_CONFIG_INVALID');};
 if(!record(v)||typeof v.configured!=='boolean'||!Number.isSafeInteger(v.revision)||v.revision<0||typeof v.enabled!=='boolean'||!record(v.source)||Object.entries(SOURCE).some(([k,x])=>v.source[k]!==x)||!Array.isArray(v.members)||v.members.length>256||!Array.isArray(v.limitations)||v.limitations.some(x=>typeof x!=='string'||x.length>500))invalid();
 const seen=new Set();const members=v.members.map(m=>{if(!record(m)||typeof m.personRef!=='string'||!/^person:[a-z0-9._:-]+$/.test(m.personRef)||seen.has(m.personRef)||typeof m.displayName!=='string'||m.displayName.length>200||typeof m.familyRole!=='string'||typeof m.eligible!=='boolean'||typeof m.granted!=='boolean'||typeof m.protected!=='boolean'||!['legacy_preserved','instance_unavailable','authorized','not_authorized'].includes(m.status)||m.protected&&m.eligible||m.granted&&!m.eligible)invalid();seen.add(m.personRef);return {personRef:m.personRef,displayName:m.displayName,familyRole:m.familyRole,eligible:m.eligible,granted:m.granted,protected:m.protected,status:m.status};});
 if(!v.configured&&(v.enabled||members.length))invalid();return {configured:v.configured,revision:v.revision,enabled:v.enabled,source:{...SOURCE},members,limitations:[...v.limitations]};
}
export function createDshModelSettings({root,api,documentRef=document,onAuthenticationError=()=>{}}){
 let destroyed=false,pending=false,needsReload=false;const abort=new AbortController();
 const node=(tag,text)=>{const e=documentRef.createElement(tag);if(text!==undefined)e.textContent=text;return e;};
 const message=node('p');message.setAttribute('role','status');
 const title=node('h2','DSH 模型配置');const summary=node('p','统一使用 SenseNova，成员保留独立 DSH 实例。现有管理员线路不受这里的开关影响。');
 const billing=node('p','费用由现有 SenseNova API 账户承担。此页面不展示密钥、余额或金额预算，保存授权不会调用模型。');
 const reload=node('button','重新读取（放弃未保存更改）');reload.type='button';reload.className='secondary-button';
 let form,save,enabled,memberBoxes=[];
 function lock(){reload.disabled=pending;if(save)save.disabled=pending||needsReload;if(enabled)enabled.disabled=pending;if(form)for(const {input,member}of memberBoxes)input.disabled=pending||!member.eligible||member.protected;}
 function render(snapshot){root.replaceChildren(title,summary,billing);form=node('form');form.setAttribute('data-dsh-form','true');memberBoxes=[];save=null;enabled=null;
  if(!snapshot.configured){root.append(node('p','尚未部署中央线路，不能在此授权成员。'),reload,message);return;}
  root.append(node('p','模型：sensenova-6.8-flash-lite · 来源：已明确授权的现有 SenseNova 服务配置'));
  const enableLabel=node('label');enabled=node('input');enabled.type='checkbox';enabled.checked=snapshot.enabled;enableLabel.append(enabled,node('span',' 启用家庭成员 DSH 线路'));form.append(enableLabel);
  const group=node('fieldset');group.append(node('legend','允许使用此 API 账户的成员'));
  for(const member of snapshot.members){const label=node('label'),input=node('input');input.type='checkbox';input.checked=member.granted;input.disabled=!member.eligible||member.protected;const detail=member.protected?'保留原管理员线路':!member.eligible?'独立实例尚未配置':member.granted?(snapshot.enabled?'已授权':'已选择（线路停用中）'):'未授权';label.append(input,node('span',` ${member.displayName} · ${detail}`));group.append(label);memberBoxes.push({input,member});}form.append(group);
  for(const limit of snapshot.limitations)form.append(node('p',limit));
  form.append(node('p','授权状态不等于服务在线。仅支持文字对话；工具执行、取消和 fork 尚不支持。'));
  save=node('button','保存成员授权');save.type='submit';save.className='primary-button';form.append(save);root.append(form,reload,message);
  form.addEventListener('submit',async event=>{event.preventDefault();if(destroyed||pending||needsReload)return;pending=true;lock();message.textContent='正在保存…';
   const command={expectedRevision:snapshot.revision,enabled:enabled.checked,personRefs:memberBoxes.filter(({member,input})=>member.eligible&&!member.protected&&input.checked).map(({member})=>member.personRef)};
   try{const saved=normalizeDshModelConfig(await api.updateDshModelConfig(command,{signal:abort.signal}));if(destroyed)return;needsReload=false;render(saved);message.textContent='已保存授权。保存没有发起模型请求。';}
   catch(error){if(destroyed)return;needsReload=true;message.textContent=error?.status===409?'配置已被其他页面更改。你的选择已保留，请重新读取并核对后再保存。':'保存结果尚未确认。你的选择已保留，请先重新读取核对，不要重复提交。';if(error?.status===401||error?.status===403)onAuthenticationError();}
   finally{pending=false;if(!destroyed)lock();}
  });lock();
 }
 async function load(){if(destroyed||pending)return;pending=true;lock();message.textContent='正在读取配置…';try{const snapshot=normalizeDshModelConfig(await api.dshModelConfig({signal:abort.signal}));if(destroyed)return;needsReload=false;render(snapshot);message.textContent='';}catch(error){if(destroyed)return;needsReload=true;message.textContent='暂时无法读取配置。未改变任何成员授权。';if(error?.status===401||error?.status===403)onAuthenticationError();}finally{pending=false;if(!destroyed)lock();}}
 reload.addEventListener('click',()=>void load());root.replaceChildren(title,summary,billing,reload,message);const ready=load();return {ready,destroy(){destroyed=true;abort.abort();root.replaceChildren();}};
}
