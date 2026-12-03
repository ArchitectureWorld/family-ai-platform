import assert from "node:assert/strict";
import { spawnIsolatedGateway } from "./isolated-gateway.mjs";

const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
const boot=await spawnIsolatedGateway();
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_BIN??"/usr/bin/chromium",args:["--no-sandbox","--disable-gpu"]});
const page=await browser.newPage({viewport:{width:1280,height:900}});
const read=(path,token,body)=> fetch(boot.url+"/api/v1/"+path,{
 headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},
 ...(body===undefined?{}:{method:"POST",body:JSON.stringify(body)})
});
try {
 const {entrySessionRef,token}=boot.admin;
 await page.goto(boot.url+"/admin/#"+new URLSearchParams({entrySessionRef,token}));
 await page.getByRole("button",{name:"派单管理"}).click();
 await page.getByRole("heading",{name:"派单管理"}).waitFor();
 await page.getByLabel("规则草稿").selectOption("route");
 await page.getByRole("button",{name:"发布规则"}).click();
 await page.getByText("已发布 v1，等待 Hermes 确认。",{exact:true}).waitFor();
 const privateCheck=await fetch(boot.url+"/api/v1/admin/dispatch-pilot",{
  headers:{authorization:"Bearer "+boot.personal.token,"x-entry-session-ref":boot.personal.entrySessionRef}
 });
 assert.equal(privateCheck.status,403);
 await read("dispatch-pilot/worker/heartbeat",boot.workerToken,{ready:true});
 const first=await (await read("dispatch-pilot/submit",boot.hermesToken,{requestId:"browser-acceptance-01"})).json();
 assert.equal(first.state,"queued");
 const claim=await (await read("dispatch-pilot/worker/claim",boot.workerToken,{})).json();
 assert.equal(claim.job.id,first.id);
 await page.getByRole("button",{name:"刷新"}).click();
 await page.getByText("已确认 v1",{exact:true}).waitFor();
 await page.getByLabel("规则草稿").selectOption("pause");
 await page.getByRole("button",{name:"发布规则"}).click();
 await page.getByText("已发布 v2，等待 Hermes 确认。",{exact:true}).waitFor();
 const second=await (await read("dispatch-pilot/submit",boot.hermesToken,{requestId:"browser-acceptance-02"})).json();
 assert.equal(second.state,"waiting");
 assert.equal(second.reason,"rule-paused");
 await page.getByRole("button",{name:"刷新"}).click();
 await page.getByText("已确认 v2",{exact:true}).waitFor();
 await page.getByText("命中暂停接单规则",{exact:true}).waitFor();
 await page.getByRole("button",{name:"执行中 · blender-linux · 规则 v1",exact:true}).click();
 await page.getByText("任务规则 v1",{exact:true}).waitFor();
 await page.getByRole("button",{name:"返回当前规则"}).click();
 await page.getByText("暂停接新单",{exact:true}).waitFor();
 await page.screenshot({path:process.env.PANEL_SCREENSHOT??"/tmp/family-blender-pilot.png"});
 await page.getByRole("button",{name:"回退并发布"}).click();
 await page.getByText("已发布 v3，等待 Hermes 确认。",{exact:true}).waitFor();
 console.log("BROWSER PASS: real admin entry / draft / publish / Hermes acknowledgement / graph block / rollback; member rejected");
} finally { await browser.close();await boot.app.close(); }
