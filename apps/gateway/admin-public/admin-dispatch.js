const reasons={
  "no-active-rule":"尚未发布派单规则",
  "rule-paused":"命中暂停接单规则",
  "worker-unavailable":"设备心跳不可用，等待",
  "rule-allow":"命中允许派给 blender-linux 的规则",
  "rule-changed-before-start":"尚未执行时规则变更，等待重新提交"
};
const stateLabels={queued:"待认领",waiting:"等待",running:"执行中",completed:"已完成",failed:"失败"};
const gatewayLabel=id=>({family:"家庭管家网关",personal:"个人助理网关",legacy:"Hermes"}[id]??id);
const scopeLabel=id=>({profile:"Agent 例外",gateway:"网关例外",global:"全局规则"}[id]??"无规则");
const modeLabel=m=>m==="route"?"允许 Blender 派往 blender-linux":"暂停 blender-linux 接 Blender 新单";

export function dispatchProjection(value, job=null) {
 if(job){
   const admitted=job.reason==="rule-allow";
   return {confirmed:true,nodes:[
    {label:"Family AI",detail:job.ruleVersion?"任务规则 v"+job.ruleVersion:"无生效规则",status:"ready"},
    {label:job.gateway?gatewayLabel(job.gateway)+" / "+job.profile:"Hermes",detail:scopeLabel(job.matchedScope)+" · "+(reasons[job.reason]??"等待核对"),status:"ready"},
    {label:job.device,detail:admitted?"派往本机":(reasons[job.reason]??"未派单"),status:admitted?"ready":"blocked"},
    {label:"Blender",detail:stateLabels[job.state]??job.state,status:job.state==="completed"?"ready":job.state==="failed"?"blocked":"pending"}
   ]};
 }

 const rule=value.active;
 const profiles=value.profiles??[];
 const confirmed=!!rule&&(profiles.length>0?profiles.every(o=>value.observations?.some(v=>v.gateway===o.gateway&&v.profile===o.profile&&v.version===rule.version)):value.hermesVersion===rule.version);
 const stopped=rule?.mode!=="route"||!value.workerReady;
 const detail=!rule?"规则未发布":rule.mode==="pause"?"暂停接新单":!value.workerReady?"没有新鲜心跳":"可接单";
 return {confirmed,nodes:[
  {label:"Family AI",detail:rule?"已发布 v"+rule.version:"未发布规则",status:rule?"ready":"blocked"},
  {label:"Hermes",detail:confirmed?"已确认 v"+rule.version:"等待确认当前版本",status:confirmed?"ready":"pending"},
  {label:value.device,detail,status:stopped?"blocked":"ready"},
  {label:"Blender",detail:"固定测试：新建并复读立方体模型",status:stopped?"pending":"ready"}
 ]};
}

function el(name,text,attributes={}){
 const n=document.createElement(name);
 if(text!==undefined)n.textContent=text;
 for(const [k,v] of Object.entries(attributes))n.setAttribute(k,v);
 return n;
}
export function createDispatchPanel({root,api}) {
 const stop=new AbortController();
 let observed=null, refreshing=false, saving=false, timer=null;
 let base=null, selected=null, ownVersion=null;
 const title=el("h2","派单管理");
 const hint=el("p","首版仅允许 blender-linux 执行固定 Blender 验收任务。发布只影响新派单；运行中的任务不中断。");
 const live=el("p","读取规则…",{role:"status","aria-live":"polite"});
 const feedback=el("p","",{role:"status","aria-live":"polite"});
 const graph=el("ol",undefined,{class:"dispatch-graph","aria-label":"派单关系图"});
 const graphTitle=el("h3","当前派单路径");
 const clear=el("button","返回当前规则",{type:"button"});clear.hidden=true;
 const list=el("ul",undefined,{class:"dispatch-jobs"});
 const form=el("form",undefined,{class:"dispatch-actions"});
 const label=el("label","规则草稿");
 const range=el("select",undefined,{"aria-label":"规则作用范围"});
 const inherit=el("option","继承上一级规则",{value:"inherit"});
 const status=el("ul",undefined,{"aria-label":"网关与 Agent 规则确认"});
 const rangeChoices=s=>{
  const profiles=s.profiles??[], gateways=[...new Set(profiles.filter(x=>x.gateway!=="legacy").map(x=>x.gateway))];
  return [{id:"global",label:"全局规则"},...gateways.map(gateway=>({id:JSON.stringify([gateway,null]),label:gatewayLabel(gateway),scope:{kind:"gateway",gateway}})),
    ...profiles.filter(x=>x.gateway!=="legacy").map(({gateway,profile,label})=>({id:JSON.stringify([gateway,profile]),label:gatewayLabel(gateway)+" / "+label,scope:{kind:"profile",gateway,profile}}))];
 };
 function loadChoice(s){
  const scoped=range.value!=="global";
  if(scoped&&!inherit.parentNode)choice.append(inherit);
  if(!scoped&&inherit.parentNode)inherit.remove();
  choice.value=scoped?(s.active?.overrides?.[range.value]??"inherit"):(s.active?.mode??"pause");
 }
 const choice=el("select",undefined,{"aria-label":"规则草稿"});
 for(const mode of ["route","pause"])choice.append(el("option",modeLabel(mode),{value:mode}));
 label.append(choice);
 const publish=el("button","发布规则",{type:"submit"});
 const restore=el("select",undefined,{"aria-label":"要回退到的版本"});
 const rollback=el("button","回退并发布",{type:"button"});
 const refresh=el("button","刷新",{type:"button"});
 form.append(range,label,publish,restore,rollback,refresh);
 root.replaceChildren(title,hint,live,form,feedback,status,graphTitle,clear,graph,el("h3","最近任务"),list);

 range.addEventListener("change",()=>{if(observed){base=observed.active?.version??0;loadChoice(observed);}});
 clear.addEventListener("click",()=>{selected=null;if(observed)render(observed);});
 function render(s){
  observed=s;
  const options=rangeChoices(s),previousRange=range.value;
  range.replaceChildren(...options.map(x=>el("option",x.label,{value:x.id})));
  range.value=options.some(x=>x.id===previousRange)?previousRange:"global";
  if(base===null){base=s.active?.version??0;loadChoice(s);}
  status.replaceChildren(...(s.profiles??[]).map(o=>{
   const read=s.observations?.find(v=>v.gateway===o.gateway&&v.profile===o.profile);
   const mode=s.active?.overrides?.[JSON.stringify([o.gateway,o.profile])]??s.active?.overrides?.[JSON.stringify([o.gateway,null])]??s.active?.mode;
   return el("li",gatewayLabel(o.gateway)+" / "+o.label+" · "+(mode?modeLabel(mode):"无规则")+" · "+(read?.version?"最近确认 v"+read.version:"尚未确认"));
  }));
  const job=s.jobs.find(j=>j.id===selected)??null;
  const p=dispatchProjection(s,job);
  graphTitle.textContent=job?"选中任务的派单路径":"当前派单路径";
  clear.hidden=!job;
  if(ownVersion!==null&&dispatchProjection(s).confirmed&&s.active?.version===ownVersion)feedback.textContent="接入的 Hermes Agent 均已确认 v"+ownVersion+"。";
  const current=dispatchProjection(s);
  live.textContent=(s.active?`已发布 v${s.active.version} · ${modeLabel(s.active.mode)}`:"尚未发布")
    +" · "+(current.confirmed?"Hermes 已确认":"Hermes 尚未确认")+" · 设备"+(s.workerReady?"已就绪":"未就绪");
  restore.replaceChildren(...s.history.filter(x=>x.version!==s.active?.version).map(x=>el("option",`v${x.version} · ${modeLabel(x.mode)}`,{value:String(x.version)})));
  publish.disabled=saving;rollback.disabled=saving||!restore.options.length;
  graph.replaceChildren(...p.nodes.map(x=>{
   const li=el("li",undefined,{"data-dispatch-status":x.status});
   li.append(el("strong",x.label),el("span",x.detail));return li;
  }));
  list.replaceChildren(...(s.jobs.length?s.jobs.map(j=>{
   const li=el("li");
   const button=el("button",`${stateLabels[j.state]??j.state} · ${j.device} · ${j.ruleVersion?"规则 v"+j.ruleVersion:"未匹配规则"}`,{type:"button","aria-pressed":String(j.id===selected)});
   button.addEventListener("click",()=>{selected=j.id;render(s);graphTitle.scrollIntoView({block:"nearest",behavior:"instant"});});li.append(button);
   const suffix=j.result?.ok?`；模型已复读，${j.result.objects} 个网格，Blender ${j.result.version}，SHA-256 ${j.result.sha256.slice(0,12)}…`:"";
   li.append(el("span",(reasons[j.reason]??"待核对")+suffix),el("code",j.id));return li;
  }):[el("li","暂无任务。")]));
 }
 async function load(){
  if(refreshing||stop.signal.aborted)return;
  refreshing=true;
  try {const s=await api.dispatchPilot({signal:stop.signal});if(!stop.signal.aborted)render(s);}
  catch{if(!stop.signal.aborted)live.textContent="派单状态读取失败，请刷新或重新登录。";}
  finally {refreshing=false;}
 }
 async function save(body){
  if(saving||!observed)return;
  saving=true;publish.disabled=true;rollback.disabled=true;
  try{const result=await api.publishDispatchPolicy(body);if(stop.signal.aborted)return;base=null;ownVersion=result.version;feedback.textContent="已发布 v"+result.version+"，等待 Hermes 确认。";}
  catch(e){if(stop.signal.aborted)return;feedback.textContent=e?.status===409?"规则已被别人修改。请重新核对最新版本后再发布。":"发布失败，原规则未确认变化。";if(e?.status===409)base=null;}
  finally{saving=false;if(!stop.signal.aborted){publish.disabled=false;rollback.disabled=!restore.options.length;await load();}}
 }
 publish.disabled=true;rollback.disabled=true;
 form.addEventListener("submit",e=>{
  e.preventDefault();
  const scope=rangeChoices(observed).find(s=>s.id===range.value)?.scope;
  if(scope&&!observed?.active){feedback.textContent="先发布全局默认规则，再添加例外。";return;}
  void save({expected:base,...(scope?{scope}:{}),...(choice.value==="inherit"?{inherit:true}:{mode:choice.value})});
 });
 rollback.addEventListener("click",()=>{if(restore.value)void save({expected:observed.active?.version??0,restore:Number(restore.value)});});
 refresh.addEventListener("click",()=>void load());
 timer=setInterval(()=>void load(),3000);
 const ready=load();
 return {ready,destroy(){stop.abort();clearInterval(timer);root.replaceChildren();}};
}
