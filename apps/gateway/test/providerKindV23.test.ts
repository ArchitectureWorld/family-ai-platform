import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,it,expect} from 'vitest';
import Database from 'better-sqlite3';
import {openGatewayDatabase} from '../src/database.js';
import {FamilyDomainRepository} from '../src/familyDomain.js';
const roots:string[]=[];afterEach(()=>{for(const p of roots.splice(0))rmSync(p,{recursive:true,force:true});});
function fixture(){const root=mkdtempSync(join(tmpdir(),'v23-provider-'));roots.push(root);const path=join(root,'gateway.sqlite');const db=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing',migrationLimit:22});new FamilyDomainRepository(db).initializeFamily({familyName:'Family',ownerName:'Owner',deviceName:'Device',deviceCredential:'fixture-device-credential-long'});db.close();return path;}
function snapshot(db:Database.Database){return Object.fromEntries((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'schema_migrations' ORDER BY name").all() as {name:string}[]).map(({name})=>[name,db.prepare(`SELECT * FROM "${name}"`).all().map(r=>JSON.stringify(r)).sort()]));}
it('upgrades V22 to V23 preserving all business rows, references and secondary schema; supports a real dsh kind',()=>{
 const path=fixture(),before=new Database(path);const rows=snapshot(before);const objects=before.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name<>'provider_profiles' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();before.close();
 const db=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'});
 expect(db.prepare('SELECT max(version) n FROM schema_migrations').get()).toEqual({n:23});expect(snapshot(db)).toEqual(rows);
 expect(db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name<>'provider_profiles' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).toEqual(objects);
 db.prepare('INSERT INTO provider_profiles VALUES(?,?,?,?)').run('provider-profile:dsh-test','dsh','DSH',new Date().toISOString());
 expect(()=>db.prepare('INSERT INTO provider_profiles VALUES(?,?,?,?)').run('provider-profile:bad','arbitrary','Bad',new Date().toISOString())).toThrow();
 expect(db.pragma('foreign_key_check')).toEqual([]);expect(db.pragma('foreign_keys',{simple:true})).toBe(1);db.close();
 const live=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'gateway-existing'});expect(live.prepare("SELECT provider_kind FROM provider_profiles WHERE provider_profile_ref='provider-profile:dsh-test'").get()).toEqual({provider_kind:'dsh'});live.close();
});
it('rolls the complete V23 transaction back when beforeMigrationCommit faults',()=>{
 const path=fixture(),before=new Database(path);const rows=snapshot(before);const schema=before.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY name').all();before.close();
 expect(()=>openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'},{checkpoint(stage){if(stage==='beforeMigrationCommit')throw Error('injected failure');}})).toThrow('injected failure');
 const after=new Database(path);expect(after.prepare('SELECT max(version) n FROM schema_migrations').get()).toEqual({n:22});expect(snapshot(after)).toEqual(rows);expect(after.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY name').all()).toEqual(schema);expect(after.pragma('foreign_key_check')).toEqual([]);after.close();
});
it('rejects tampered V22 schema before migration rather than blessing it as V23',()=>{
 const path=fixture(),raw=new Database(path);raw.exec('ALTER TABLE provider_profiles ADD COLUMN surprise TEXT');raw.close();
 expect(()=>openGatewayDatabase(path,{intent:'migrate-create-or-existing'})).toThrow('GATEWAY_DATABASE_SCHEMA_INVALID');
});

it('pins exact V23 for recovery while preserving historical V22 validation',async()=>{
 const {openSync,closeSync,statSync}=await import('node:fs');const {dirname}=await import('node:path');
 const {validateImmutableGatewayV22Database,validateImmutableGatewayV23Database,validateImmutableGatewayRecoveryDatabase}=await import('../src/databaseSecurity.js');
 const path=fixture();openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'}).close();
 const parent=statSync(dirname(path),{bigint:true}),file=statSync(path,{bigint:true});const proof={databasePath:path,parentProofFd:openSync(dirname(path),'r'),databaseProofFd:openSync(path,'r'),expectedParentIdentity:{dev:parent.dev,ino:parent.ino},expectedDatabaseIdentity:{dev:file.dev,ino:file.ino}};
 try{expect(()=>validateImmutableGatewayV23Database(proof)).not.toThrow();expect(()=>validateImmutableGatewayRecoveryDatabase(proof)).not.toThrow();expect(()=>validateImmutableGatewayV22Database(proof)).toThrow('GATEWAY_DATABASE_SCHEMA_INVALID');}finally{closeSync(proof.parentProofFd);closeSync(proof.databaseProofFd);}
 const raw=new Database(path);raw.exec('ALTER TABLE provider_profiles ADD COLUMN unexpected TEXT');raw.close();expect(()=>openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'gateway-existing'})).toThrow('GATEWAY_DATABASE_SCHEMA_INVALID');
});
it('matches Python sqlite3 read-only inspection for V23 SQL, FK integrity and ledger',async()=>{
 const {execFileSync}=await import('node:child_process');const path=fixture();const db=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'});
 db.prepare('INSERT INTO provider_profiles VALUES(?,?,?,?)').run('provider-profile:dsh-python','dsh','DSH',new Date().toISOString());
 const expected={version:23,sql:(db.prepare("SELECT sql FROM sqlite_master WHERE name='provider_profiles'").get() as {sql:string}).sql,foreign:db.pragma('foreign_key_check'),quick:db.pragma('quick_check',{simple:true}),kind:'dsh'};db.close();
 const output=execFileSync('python3',['-c',`import sqlite3,json,sys,urllib.parse
c=sqlite3.connect('file:'+urllib.parse.quote(sys.argv[1])+'?mode=ro',uri=True)
print(json.dumps(dict(version=c.execute('SELECT max(version) FROM schema_migrations').fetchone()[0],sql=c.execute("SELECT sql FROM sqlite_master WHERE name='provider_profiles'").fetchone()[0],foreign=c.execute('PRAGMA foreign_key_check').fetchall(),quick=c.execute('PRAGMA quick_check').fetchone()[0],kind=c.execute("SELECT provider_kind FROM provider_profiles WHERE provider_profile_ref='provider-profile:dsh-python'").fetchone()[0])))
c.close()`,path],{encoding:'utf8'});expect(JSON.parse(output)).toEqual(expected);
});
it('blocks downgrade with dsh rows and preserves new post-upgrade writes when safe reverse reconstruction is tested',async()=>{
 const {assertV23ProviderDowngradeSafe}=await import('../src/databaseSecurity.js');const path=fixture();const db=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'});
 db.prepare('INSERT INTO provider_profiles VALUES(?,?,?,?)').run('provider-profile:new-hermes','hermes','new write',new Date().toISOString());
 expect(()=>assertV23ProviderDowngradeSafe(db)).not.toThrow();
 db.prepare('INSERT INTO provider_profiles VALUES(?,?,?,?)').run('provider-profile:new-dsh','dsh','new DSH',new Date().toISOString());const before=snapshot(db);
 expect(()=>assertV23ProviderDowngradeSafe(db)).toThrow('GATEWAY_DOWNGRADE_DSH_DATA_PRESENT');expect(snapshot(db)).toEqual(before);db.close();
 // This separate database has no DSH data. Rebuild, rather than restoring a stale snapshot.
 const safe=fixture(),up=openGatewayDatabase(safe,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'});
 up.prepare('INSERT INTO provider_profiles VALUES(?,?,?,?)').run('provider-profile:new-hermes','hermes','new write',new Date().toISOString());const rows=snapshot(up);assertV23ProviderDowngradeSafe(up);
 up.pragma('foreign_keys=OFF');up.transaction(()=>{up.exec(`CREATE TABLE provider_profiles_backup AS SELECT * FROM provider_profiles;DROP TABLE provider_profiles;CREATE TABLE provider_profiles ( provider_profile_ref TEXT PRIMARY KEY, provider_kind TEXT NOT NULL CHECK (provider_kind IN ('fake', 'hermes', 'codex')), display_name TEXT NOT NULL, created_at TEXT NOT NULL );INSERT INTO provider_profiles SELECT * FROM provider_profiles_backup;DROP TABLE provider_profiles_backup;DELETE FROM schema_migrations WHERE version=23;`);})();
 expect(snapshot(up)).toEqual(rows);expect(up.pragma('foreign_key_check')).toEqual([]);up.close();
 const old=openGatewayDatabase(safe,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing',migrationLimit:22});expect(snapshot(old)).toEqual(rows);old.close();
 const {openSync,closeSync,statSync}=await import('node:fs');const {dirname}=await import('node:path');const {validateImmutableGatewayV22Database}=await import('../src/databaseSecurity.js');
 const ps=statSync(dirname(safe),{bigint:true}),fs=statSync(safe,{bigint:true});const proof={databasePath:safe,parentProofFd:openSync(dirname(safe),'r'),databaseProofFd:openSync(safe,'r'),expectedParentIdentity:{dev:ps.dev,ino:ps.ino},expectedDatabaseIdentity:{dev:fs.dev,ino:fs.ino}};
 try{expect(()=>validateImmutableGatewayV22Database(proof)).not.toThrow();}finally{closeSync(proof.parentProofFd);closeSync(proof.databaseProofFd);}

});
