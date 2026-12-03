import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
const here=process.cwd();
const src=pathToFileURL(here+'/apps/gateway/dist/').href;
const {default:Fastify}=await import(pathToFileURL(here+'/node_modules/fastify/fastify.js'));
const {registerAdminPasswordResetRoutes}=await import(src+'adminPasswordResetRoutes.js');
const {registerAdminPasswordRoutes,hashAdminPassword}=await import(src+'adminPasswordRoutes.js');
const {issueAdminPasswordReset,adminPasswordResetPath}=await import(src+'adminPasswordRecovery.js');
const {readPrivateResetMarker}=await import(src+'adminPasswordResetBoundary.js');
const {FamilyDomainRepository}=await import(src+'familyDomain.js');
const data=readFileSync(here+'/apps/gateway/src/database.ts','utf8');
const migration=(n)=>data.split('const MIGRATION_V'+n+' = `')[1].split('`')[0];
const sql=new DatabaseSync(':memory:');
sql.exec(migration(2));sql.exec(migration(22));
sql.exec(`INSERT INTO families VALUES ('family:fixture','family','active','old','old');
INSERT INTO persons VALUES ('person:fixture','owner','active','old','old');
INSERT INTO family_memberships VALUES ('family:fixture','person:fixture','owner','active','old','old');
INSERT INTO managed_devices VALUES ('device:fixture','computer','computer','unix','active','fake-device','old','old',NULL);
INSERT INTO device_bindings VALUES ('db','device:fixture','person','family:fixture','person:fixture','active','old',NULL);
INSERT INTO entry_bindings VALUES ('entry-binding:fixture','device:fixture','family:fixture','person:fixture','family_admin','active','old',NULL),
('personal','device:fixture','family:fixture','person:fixture','personal','active','old',NULL);
INSERT INTO entry_sessions VALUES ('entry-session:fixture','entry-binding:fixture','1','active','old','9999-12-31T23:59:59.999Z',NULL),
('member','personal','2','active','old','9999-12-31T23:59:59.999Z',NULL);`);
let depth=0;
const repo=new FamilyDomainRepository({prepare:q=>sql.prepare(q),transaction:work=>({immediate(){
 const id='nested'+depth,outer=depth===0;depth++;
 sql.exec(outer?'BEGIN IMMEDIATE':'SAVEPOINT '+id);
 try{const result=work();sql.exec(outer?'COMMIT':'RELEASE '+id);return result;}
 catch(e){sql.exec(outer?'ROLLBACK':'ROLLBACK TO '+id+'; RELEASE '+id);throw e;}
 finally{depth--;}
}})});
const root=await mkdtemp(join(tmpdir(),'family-http-smoke-')),activationPath=join(root,'activation'),app=Fastify({logger:false});
try{
 const origin='https://10.80.110.84:18444',marker='de'.repeat(32);
 const owner={origin,familyRef:'family:fixture',personRef:'person:fixture',deviceRef:'device:fixture',entryBindingRef:'entry-binding:fixture',entrySessionRef:'entry-session:fixture'};
 const operator=async()=>owner,now=()=>new Date();
 const original='synthetic-previous-password',replacement='synthetic-replacement-password';
 const oldHash=await hashAdminPassword(original);
 repo.createAdminPasswordAccount(owner.personRef,'original',oldHash);
 registerAdminPasswordResetRoutes(app,{activationPath,origin,operator,repository:repo,now,readIngressMarker:()=>readPrivateResetMarker(activationPath)});
 registerAdminPasswordRoutes(app,{entryAuthenticator:{},familyRepository:repo,operator,origin,now});
 app.setErrorHandler((error,_req,reply)=>reply.code(error.statusCode??500).send({code:error.code}));
 const headers={host:new URL(origin).host,origin,'sec-fetch-site':'same-origin','x-family-ai-lan-reset':marker};
 assert.equal((await app.inject({url:'/admin/reset-password/',headers})).statusCode,404);
 await writeFile(activationPath+'.lan-reset-ingress',marker,{mode:0o600});
 const page=await app.inject({url:'/admin/reset-password/',headers});
 assert.equal(page.statusCode,200);
 assert.equal(page.headers['set-cookie'],undefined);
 assert.equal(page.headers['referrer-policy'],'no-referrer');
 const login=(password)=>app.inject({method:'POST',url:'/api/v1/admin/login',headers,payload:{loginId:'original',password}});
 assert.equal((await login(original)).statusCode,200);
 const issued=await issueAdminPasswordReset({path:adminPasswordResetPath(activationPath),owner,verification:{method:'verified-private-contact',reference:'verification:fixture',personRef:owner.personRef},credentialFingerprint:createHash('sha256').update(oldHash).digest('hex'),now});
 const submit=(h)=>app.inject({method:'POST',url:'/api/v1/admin/account/reset',headers:h,payload:{token:new URL(issued.url).hash.slice(1),password:replacement,confirmPassword:replacement}});
 assert.equal((await submit({...headers,'x-family-ai-lan-reset':'00'.repeat(32)})).statusCode,404);
 assert.equal((await submit({...headers,host:'10.80.1.3:18444',origin:'https://10.80.1.3:18444'})).statusCode,404);
 const result=await submit(headers);
 assert.equal(result.statusCode,204,result.body);
 assert.equal(result.headers['set-cookie'],undefined);
 assert.equal(sql.prepare("SELECT status FROM entry_sessions WHERE entry_session_ref='member'").get().status,'active');
 assert.equal(sql.prepare("SELECT count(*) AS n FROM entry_sessions WHERE status='revoked'").get().n,1);
 assert.equal((await login(original)).statusCode,401);
 assert.equal((await login(replacement)).statusCode,200);
 assert.equal((await submit(headers)).statusCode,401);
 console.log('PASS: compiled Fastify routes, synthetic Node SQLite, credential rotation/replay/ingress guards');
}finally{await app.close();sql.close();await rm(root,{recursive:true,force:true});}
