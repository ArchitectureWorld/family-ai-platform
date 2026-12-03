import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Database from 'better-sqlite3';
import {afterEach,describe,expect,it} from 'vitest';
import {openGatewayDatabase,type GatewayDatabase} from '../src/database.js';
import {FamilyDomainRepository} from '../src/familyDomain.js';
import {ChatWorkDomainRepository} from '../src/chatWorkDomain.js';
import {DomainEventStore} from '../src/domainEvents.js';
let directory='';let db:GatewayDatabase|undefined;
afterEach(()=>{db?.close();db=undefined;if(directory)rmSync(directory,{recursive:true,force:true});});
function snapshot(database:GatewayDatabase){const tables=database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'schema_migrations' ORDER BY name").all() as {name:string}[];return Object.fromEntries(tables.map(x=>[x.name,database.prepare(`SELECT * FROM "${x.name}"`).all().map(row=>JSON.stringify(row)).sort()]));}
function fixture(){
 directory=mkdtempSync(join(tmpdir(),'family-personal-v18-'));const path=join(directory,'gateway.sqlite');db=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing',migrationLimit:17});new DomainEventStore(db);
 const family=new FamilyDomainRepository(db).initializeFamily({familyName:'迁移家庭',ownerName:'所有者',deviceName:'设备',deviceCredential:'migration-device-credential-long-enough'});
 const repo=new ChatWorkDomainRepository(db);const home=repo.ensureHomeChat({personRef:family.owner.personRef,timezone:'Etc/UTC',localDate:'2026-10-03'});
 // Actual V17 fixture columns: never invoke a V18 repository against historical schema.
 const now=new Date().toISOString();
 db.prepare("UPDATE interaction_threads SET last_sequence=1,last_active_at=? WHERE thread_ref=?").run(now,home.chat.threadRef);
 db.prepare("INSERT INTO thread_messages(message_ref,thread_ref,thread_sequence,client_message_id,actor_type,actor_person_ref,origin_device_ref,origin_connection_ref,entry_audience,content_type,content_text,occurred_at,created_at) VALUES('message:migration-old',?,1,'migration-old-message','person',?,?,'connection:migration','personal','text','保留旧消息',?,?)").run(home.chat.threadRef,family.owner.personRef,family.device.deviceRef,now,now);

 const rows=snapshot(db);const objects=db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('trigger','index') AND sql IS NOT NULL ORDER BY type,name").all();db.close();db=undefined;return {path,rows,objects,threadRef:home.chat.threadRef,personRef:family.owner.personRef};
}
describe('V18 migration',{timeout:30_000},()=>{
 it('preserves populated V17 and exact event/outbox/triggers/indexes, and repeats once',()=>{const f=fixture();db=openGatewayDatabase(f.path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing',migrationLimit:18});expect(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toEqual({version:18});const rows=snapshot(db);for(const [table,expected]of Object.entries(f.rows))expect(rows[table],table).toEqual(expected);for(const object of f.objects as {name:string}[])expect(db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name=?').get(object.name)).toEqual(object);expect(db.pragma('foreign_key_check')).toEqual([]);db.close();db=undefined;db=openGatewayDatabase(f.path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing',migrationLimit:18});expect(db.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version=18').get()).toEqual({count:1});});
 it('rolls back copy/schema/ledger on interrupted commit and retries',()=>{const f=fixture();expect(()=>openGatewayDatabase(f.path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing',migrationLimit:18},{checkpoint(stage){if(stage==='beforeMigrationCommit')throw new Error('V18_INTERRUPTED');}})).toThrow('V18_INTERRUPTED');db=new Database(f.path);expect(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toEqual({version:17});expect(snapshot(db)).toEqual(f.rows);expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%v18%' OR name='personal_chat_conversations'").all()).toEqual([]);db.close();db=undefined;db=openGatewayDatabase(f.path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing',migrationLimit:18});expect(db.pragma('foreign_key_check')).toEqual([]);});
 it('rejects same-owner Home thread mapped as personal Chat',()=>{const f=fixture();db=openGatewayDatabase(f.path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing',migrationLimit:18});expect(db.prepare("SELECT name FROM sqlite_master WHERE name='personal_chat_conversations'").get()).toEqual({name:'personal_chat_conversations'});expect(()=>db!.prepare("INSERT INTO personal_chat_conversations(chat_ref,thread_ref,person_ref,agent_ref,entry_audience,thread_kind,title,created_at) VALUES(?,?,?,'agent:personal-assistant','personal','personal_chat','伪映射',?)").run('chat:invalid',f.threadRef,f.personRef,new Date().toISOString())).toThrow();});
});
