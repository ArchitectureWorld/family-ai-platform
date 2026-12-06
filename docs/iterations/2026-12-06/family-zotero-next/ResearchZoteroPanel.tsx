'use client';
import React,{useEffect,useRef,useState} from 'react';
import type {Item,SearchOutcome} from './researchZotero';

const DEMO='验收预览 · 仅模拟文献，不读取真实 Zotero';
type Search=(query:string,signal:AbortSignal)=>Promise<SearchOutcome>;
type State={kind:'idle'|'loading'|'unavailable'}|{kind:'ready';items:Item[]};
interface Props {
  // Must change on identity, project, or authorization generation changes. Do not use display names.
  scopeKey:string; enabled:boolean; fixture?:boolean; read:Search; isCurrent:()=>boolean;
}
export function ResearchZoteroPanel(props:Props){
 return <ScopedPanel key={props.scopeKey} {...props}/>;
}
function ScopedPanel({enabled,fixture,read,isCurrent}:Props) {
 const [query,setQuery]=useState(''),[state,setState]=useState<State>({kind:'idle'});
 const pending=useRef<AbortController|null>(null);
 useEffect(()=>()=>pending.current?.abort(),[]);
 useEffect(()=>{if(!enabled){pending.current?.abort();setQuery('');setState({kind:'idle'});}},[enabled]);
 const search=async(event:React.FormEvent<HTMLFormElement>)=>{
  event.preventDefault();const q=query.trim();
  if(!enabled||!q||!isCurrent())return;
  pending.current?.abort();
  const active=new AbortController();pending.current=active;setState({kind:'loading'});
  try{
   const value=await read(q,active.signal);
   if(active.signal.aborted||pending.current!==active||!isCurrent())return;
   setState(value.state==='ready'?{kind:'ready',items:value.items}:{kind:'unavailable'});
  }catch {if(!active.signal.aborted&&pending.current===active&&isCurrent())setState({kind:'unavailable'});}
 };
 return <section aria-label="我的 Zotero 文献">
  <header><h3>我的 Zotero 文献</h3><p>仅查阅当前账号的文献标题和类型，不会导入或分享给项目成员。</p>
   {fixture&&<p role="note">{DEMO}</p>}</header>
  {!enabled?<p role="status">Zotero 尚未接入，暂不可搜索。</p>:<>
   <form onSubmit={search}><label>文献关键词 <input value={query} onChange={e=>setQuery(e.target.value)}
    type="search" maxLength={120} autoComplete="off"/></label><button disabled={!query.trim()||state.kind==='loading'}>搜索</button></form>
   {state.kind==='idle'&&<p>输入关键词，查找自己的文献。</p>}
   {state.kind==='loading'&&<p role="status">正在查找你的文献…</p>}
   {state.kind==='unavailable'&&<p role="alert">当前无法读取你的 Zotero。请稍后重试，不会切换到其他账号。</p>}
   {state.kind==='ready'&&(state.items.length===0?<p role="status">没有匹配的文献。</p>:<ul aria-label="我的检索结果">
    {state.items.map(({title,type},i)=><li key={i}><strong>{title}</strong> <small>{type}</small></li>)}
   </ul>)}
  </>}
 </section>;
}
