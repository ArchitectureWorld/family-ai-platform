import ts from 'typescript';
import {readFileSync,readdirSync,existsSync} from 'node:fs';
import {resolve,join,relative} from 'node:path';
import {createHash} from 'node:crypto';
const reference=resolve(process.argv[2]??'../family-central-source');
const candidate=resolve(process.argv[3]??'.');
const manifest=JSON.parse(readFileSync(join(reference,'MANIFEST.json'),'utf8'));
let errors=0,checked=0;
for(const [path,digest] of Object.entries(manifest.files)){
 const file=join(reference,path);
 if(!existsSync(file)||createHash('sha256').update(readFileSync(file)).digest('hex')!==digest){console.error('REFERENCE_HASH_MISMATCH',path);errors++;}
}
const printer=ts.createPrinter({removeComments:true,newLine:ts.NewLineKind.LineFeed});
function normalize(text){return printer.printFile(ts.createSourceFile('file.js',text,ts.ScriptTarget.ES2023,true,ts.ScriptKind.JS));}
function walk(dir){for(const e of readdirSync(dir,{withFileTypes:true})){const p=join(dir,e.name);if(e.isDirectory())walk(p);else if(!e.name.endsWith('.map')&&!e.name.endsWith('.d.ts')){
 const path=relative(join(reference,'family'),p),target=join(candidate,path);checked++;
 if(!existsSync(target)){console.error('MISSING',path);errors++;continue;}
 if(e.name.endsWith('.js') ? normalize(readFileSync(p,'utf8'))!==normalize(readFileSync(target,'utf8')) : !readFileSync(p).equals(readFileSync(target))){console.error('RUNTIME_DIFFERENCE',path);errors++;}
}}}
walk(join(reference,'family'));
console.log(JSON.stringify({referenceCommit:manifest.familyCommit,checked,errors}));process.exitCode=errors?1:0;
