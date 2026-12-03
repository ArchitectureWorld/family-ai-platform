import { it as test } from "vitest";
import assert from "node:assert/strict";
import {renderMemberAgentControls} from "../admin-public/admin-agents.js";

class Element extends EventTarget {
  constructor(tag, doc) { super(); this.tagName=tag.toUpperCase(); this.ownerDocument=doc; this.children=[]; this.attributes=new Map(); this.parentElement=null; this.hidden=false; this.disabled=false; this.className=""; this._text=""; }
  set textContent(value) { this.replaceChildren(); this._text=String(value); }
  get textContent() { return this.children.length ? this.children.map(n=>n.textContent).join("") : this._text; }
  setAttribute(k,v) { this.attributes.set(k,String(v)); }
  getAttribute(k) { return this.attributes.get(k)??null; }
  append(...nodes) { for(const n of nodes) { n.parentElement=this; this.children.push(n); } }
  replaceChildren(...nodes) { for(const n of this.children)n.parentElement=null; this.children=[]; this._text=""; this.append(...nodes); }
  contains(node) { return node===this || this.children.some(n=>n.contains(node)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0]??null; }
  querySelectorAll(selector) { const m=selector.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/u); const out=[]; const visit=n=>{for(const c of n.children){if(m?(m[2]===undefined?c.attributes.has(m[1]):c.getAttribute(m[1])===m[2]):c.tagName===selector.toUpperCase())out.push(c);visit(c);}};visit(this);return out; }
  focus() { this.ownerDocument.activeElement=this; }
}
class Document { constructor(){this.activeElement=null;this.body=new Element("body",this);} createElement(tag){return new Element(tag,this);} }
const refs=["agent:hermes-jarvis","agent:hermes-zzh","agent:hermes-nsy"];
function catalog(status="idle",stamp=new Date().toISOString()) { return refs.map((agentRef,i)=>({agentRef,displayName:["家庭管家","助理甲","助理乙"][i],system:i===0,runtime:"available",runtimeLabel:"可用",status: i===1?status:"idle",statusLabel: i===1&&status==="working"?"工作中":i===1&&status==="problem"?"有问题":"空闲",availabilityLabel:i===1&&status==="problem"?"最近任务失败":"可响应",lastCheckedAt:stamp,publicProblem:i===1&&status==="problem"?"Agent 最近一次调用失败。":null})); }
async function fixture(){const documentRef=new Document(),root=documentRef.createElement("div");documentRef.body.append(root);const initial=catalog();const api={agents:async()=>({agents:initial}),memberAgentMounts:async()=>({defaultAgentRef:"agent:hermes-zzh",mountedAgents:[{agentRef:"agent:hermes-zzh",isDefault:true}]}),setDefaultAgent:()=>{throw new Error("unexpected write");},unmountAgent:()=>{throw new Error("unexpected write");},mountAgent:()=>{throw new Error("unexpected write");}};const controller=renderMemberAgentControls({documentRef,root,personRef:"person:test",api,confirmImpl:()=>false});await controller.ready;return {documentRef,root,controller};}

test("fresh directory status updates the existing member card without losing focus/default/expansion",async()=>{
 const {documentRef,root,controller}=await fixture();const card=root.querySelector("[data-agent-card]");const button=card.querySelector("[data-remove-agent]");button.focus();card.setAttribute("aria-expanded","true");
 const fresh=catalog("working",new Date().toISOString());controller.updateStatuses(fresh);
 assert.equal(root.querySelector("[data-agent-card]"),card);assert.equal(card.querySelector("[data-status-dot]").getAttribute("data-status-dot"),"working");assert.equal(documentRef.activeElement,button);assert.equal(card.getAttribute("aria-expanded"),"true");assert.equal(root.querySelectorAll("[data-default-agent-badge]").length,1);assert.match(card.querySelector("[data-member-agent-diagnostic]").textContent,/正在工作中/);
});
test("status reads fail closed and recovery preserves the actual previous-task failure",async()=>{
 const {root,controller}=await fixture();controller.updateStatuses(null);assert.equal(root.querySelector("[data-status-dot]").getAttribute("data-status-dot"),"offline");assert.match(root.querySelector("[data-status-dot]").getAttribute("aria-label"),/状态未知/);
 controller.updateStatuses(catalog("problem"));assert.equal(root.querySelector("[data-status-dot]").getAttribute("data-status-dot"),"error");assert.match(root.querySelector("[data-member-agent-diagnostic]").textContent,/最近任务失败/);assert.match(root.querySelector("[data-member-agent-diagnostic]").textContent,/Agent 最近一次调用失败/);
});
