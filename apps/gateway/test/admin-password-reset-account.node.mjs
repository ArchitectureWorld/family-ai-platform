import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { replaceAdminPassword, withVerifiedAdminPassword } from '../src/adminPasswordResetAccount.ts';

const now = new Date('2026-11-21T09:00:00.000Z'), iso = now.toISOString();
const owner = { personRef:'p',familyRef:'f',deviceRef:'d',entryBindingRef:'b',entrySessionRef:'root' };
function fixture() {
  const src = readFileSync(new URL('../src/database.ts', import.meta.url), 'utf8');
  const migration = (n) => src.match(new RegExp('const MIGRATION_V'+n+' = `([^\`]+)`'))[1];
  const db = new DatabaseSync(':memory:');
  db.exec(migration(2)); db.exec(migration(22));
  db.exec(`INSERT INTO families VALUES ('f','family','active','old','old');
    INSERT INTO persons VALUES ('p','owner','active','old','old');
    INSERT INTO family_memberships VALUES ('f','p','owner','active','old','old');
    INSERT INTO managed_devices VALUES ('d','computer','computer','unix','active','fake-device','old','old',NULL);
    INSERT INTO managed_devices VALUES ('other','computer','computer','unix','active','other-credential','old','old',NULL);
    INSERT INTO device_bindings VALUES ('db','d','person','f','p','active','old',NULL);
    INSERT INTO entry_bindings VALUES ('b','d','f','p','family_admin','active','old',NULL),
      ('personal','d','f','p','personal','active','old',NULL),('other','other','f','p','family_admin','active','old',NULL);
    INSERT INTO entry_sessions VALUES ('root','b','1','active','old','9999-12-31T23:59:59.999Z',NULL),
      ('browser','b','2','active','old','2026-12-01T00:00:00.000Z',NULL),
      ('expired','b','3','expired','old','2026-10-01T00:00:00.000Z',NULL),
      ('personal','personal','4','active','old','9999-12-31T23:59:59.999Z',NULL),
      ('unrelated','other','5','active','old','9999-12-31T23:59:59.999Z',NULL);
    INSERT INTO admin_password_accounts VALUES ('p','original-login','old-hash','preserved-created');
    INSERT INTO admin_login_throttle VALUES (1,5,10);`);
  const adapter = { prepare: sql => db.prepare(sql), transaction: work => ({immediate() {
    db.exec('BEGIN IMMEDIATE');
    try { const value=work(); db.exec('COMMIT'); return value; }
    catch (err) { db.exec('ROLLBACK'); throw err; }
  }})};
  return {db,adapter,run:(o=owner,expected='old-hash')=>replaceAdminPassword(adapter,o,expected,'replacement-hash',now)};
}
const json = row => JSON.parse(JSON.stringify(row));
const snapshot = db => json({
  account:db.prepare('SELECT * FROM admin_password_accounts').all(),
  sessions:db.prepare('SELECT * FROM entry_sessions ORDER BY entry_session_ref').all(),
  throttle:db.prepare('SELECT * FROM admin_login_throttle').all()
});
test('replaces only existing credential, revokes old bound admin browser session, keeps protected root and other audiences', () => {
  const {db,run}=fixture(); run();
  const {account,sessions,throttle}=snapshot(db);
  assert.deepEqual(account,[{person_ref:'p',login_id:'original-login',password_hash:'replacement-hash',created_at:'preserved-created'}]);
  assert.deepEqual(sessions.map(v=>[v.entry_session_ref,v.status,v.revoked_at]),[
    ['browser','revoked',iso],['expired','expired',null],['personal','active',null],['root','active',null],['unrelated','active',null]
  ]);
  assert.equal(throttle[0].failed_attempts,0);
  assert.equal(throttle[0].window_started_at,now.getTime());
});
test('a stale compare-and-swap does not change anything', () => {
  const {db,run}=fixture(); const before=snapshot(db);
  assert.throws(()=>run(owner,'different-hash'),{code:'ADMIN_PASSWORD_CHANGED'});
  assert.deepEqual(snapshot(db),before);
  run();
  const after=snapshot(db);
  assert.throws(()=>run(),{code:'ADMIN_PASSWORD_CHANGED'});
  assert.deepEqual(snapshot(db),after);
});
test('no account is created on reset', () => {
  const {db,run}=fixture(); db.exec('DELETE FROM admin_password_accounts');
  const before=snapshot(db);
  assert.throws(()=>run(),{code:'ADMIN_PASSWORD_CHANGED'});
  assert.deepEqual(snapshot(db),before);
});
for (const [name,mutate] of [
  ['revoked root',"UPDATE entry_sessions SET status='revoked' WHERE entry_session_ref='root'"],
  ['root expired at request time',`UPDATE entry_sessions SET expires_at='${iso}' WHERE entry_session_ref='root'`],
  ['revoked entry binding',"UPDATE entry_bindings SET status='revoked' WHERE entry_binding_ref='b'"],
  ['wrong audience',"DELETE FROM entry_bindings WHERE entry_binding_ref='personal'; UPDATE entry_bindings SET audience='personal' WHERE entry_binding_ref='b'"],
  ['inactive family',"UPDATE families SET status='archived'"],
  ['inactive person',"UPDATE persons SET status='suspended'"],
  ['revoked device',"UPDATE managed_devices SET status='revoked' WHERE device_ref='d'"],
  ['revoked device binding',"UPDATE device_bindings SET status='revoked'"],
  ['inactive membership',"UPDATE family_memberships SET status='inactive'"],
  ['person is no longer owner',"UPDATE family_memberships SET family_role='adult'"]
]) test(name + ' refuses reset', () => {
  const {db,run}=fixture(); db.exec(mutate);
  const before=snapshot(db);
  assert.throws(()=>run(),{code:'ENTRY_SESSION_INVALID'});
  assert.deepEqual(snapshot(db),before);
});
for (const key of Object.keys(owner)) test('wrong protected '+key+' refuses reset',()=>{
  const {db,run}=fixture();const before=snapshot(db);
  assert.throws(()=>run({...owner,[key]:'mismatch'}),{code:'ENTRY_SESSION_INVALID'});
  assert.deepEqual(snapshot(db),before);
});
test('post-update SQLite fault rolls back credential and session status', () => {
  const {db,run}=fixture();
  db.exec(`CREATE TRIGGER stop_reset BEFORE UPDATE ON admin_login_throttle BEGIN SELECT RAISE(ABORT,'synthetic fault'); END;`);
  const before=snapshot(db);
  assert.throws(()=>run(),/synthetic fault/);
  assert.deepEqual(snapshot(db),before);
});


function issueTestSession(db) {
  db.prepare(`INSERT INTO entry_sessions VALUES ('racing-browser','b','race','active','old','9999-12-31T23:59:59.999Z',NULL)`).run();
  return 'issued';
}
test('verified login after recovery rejects an earlier scrypt result without touching throttle', () => {
  const {db,run,adapter}=fixture();
  run();
  db.exec('UPDATE admin_login_throttle SET failed_attempts=3');
  const after=snapshot(db);
  assert.throws(()=>withVerifiedAdminPassword(adapter,'root','p','original-login','old-hash',()=>issueTestSession(db)),{code:'ADMIN_LOGIN_INVALID'});
  assert.deepEqual(snapshot(db),after);
  assert.equal(withVerifiedAdminPassword(adapter,'root','p','original-login','replacement-hash',()=>issueTestSession(db)),'issued');
  assert.equal(snapshot(db).throttle[0].failed_attempts,0);
});
test('active root whose membership has changed cannot issue a credential-verified session', () => {
  const {db,adapter}=fixture();
  db.exec("UPDATE family_memberships SET family_role='adult'");
  const before=snapshot(db);
  assert.throws(()=>withVerifiedAdminPassword(adapter,'root','p','original-login','old-hash',()=>issueTestSession(db)),{code:'ADMIN_LOGIN_INVALID'});
  assert.deepEqual(snapshot(db),before);
});
test('session issued immediately before reset is included in the reset revocation', () => {
  const {db,run,adapter}=fixture();
  assert.equal(withVerifiedAdminPassword(adapter,'root','p','original-login','old-hash',()=>issueTestSession(db)), 'issued');
  run();
  assert.equal(db.prepare("SELECT status FROM entry_sessions WHERE entry_session_ref='racing-browser'").get().status,'revoked');
});
