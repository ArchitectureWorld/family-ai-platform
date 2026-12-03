import assert from "node:assert/strict";
import {test} from "node:test";
import {dispatchProjection} from "../admin-public/admin-dispatch.js";

test("rule publication, Hermes confirmation and graph break stay distinct",()=>{
 const base={active:{version:2,mode:"pause"},hermesVersion:1,workerReady:true,device:"blender-linux",jobs:[]};
 const p=dispatchProjection(base);
 assert.equal(p.confirmed,false);assert.equal(p.nodes[2].status,"blocked");
 assert.match(p.nodes[2].detail,/暂停/);
 const after=dispatchProjection({...base,active:{version:3,mode:"route"},hermesVersion:3,workerReady:false});
 assert.equal(after.confirmed,true);assert.equal(after.nodes[2].status,"blocked");
 assert.match(after.nodes[2].detail,/心跳/);
});

test("selected running job shows original path while current rule is paused",()=>{
 const p=dispatchProjection({active:{version:2,mode:"pause"},hermesVersion:2,workerReady:true,device:"blender-linux",jobs:[]},
 {ruleVersion:1,reason:"rule-allow",state:"running",device:"blender-linux"});
 assert.equal(p.nodes[2].status,"ready");
 assert.match(p.nodes[0].detail,/v1/);
 const blocked=dispatchProjection({active:{version:3,mode:"route"},hermesVersion:3,workerReady:true,device:"blender-linux",jobs:[]},
 {ruleVersion:2,reason:"rule-paused",state:"waiting",device:"blender-linux"});
 assert.equal(blocked.nodes[2].status,"blocked");
 assert.match(blocked.nodes[2].detail,/暂停/);
});
