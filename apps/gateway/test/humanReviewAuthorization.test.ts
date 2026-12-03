import { createHash, randomUUID } from "node:crypto";
import { canonicalIntegrationJson, reviewCommandSchema, processScopeAuthorizationSchema } from "@family-ai/contracts";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openGatewayDatabase, type GatewayDatabase } from "../src/database.js";
import { FamilyDomainRepository } from "../src/familyDomain.js";
import { ChatWorkDomainRepository } from "../src/chatWorkDomain.js";
import { FederationRepository } from "../src/federationRepository.js";
import Fastify from "fastify";
import { registerFederationRoutes } from "../src/federationRoutes.js";
import { FederationService } from "../src/federationService.js";
import { EntrySessionAuthenticator } from "../src/entrySessionAuth.js";

describe("Human review authorization", () => {
  let dir: string;
  let db: GatewayDatabase;
  let repo: FederationRepository;
  let entry: string;
  let token: string;
  let adminCookie: string;
  let person: string;
  let work: string;
  let now: Date;
  const service = { serviceRef: "service:canvas", product: "canvas" as const };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "human-review-fixture-"));
    db = openGatewayDatabase(join(dir, "fixture.sqlite"), { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" });
    const family = new FamilyDomainRepository(db).initializeFamily({ familyName: "Fixture", ownerName: "A", deviceName: "Fixture device", deviceCredential: "fixture-only-device-credential-long" });
    entry = family.entries.personal.entrySessionRef;
    token = family.entries.personal.token;
    adminCookie = `family_ai_web_entry_session_ref=${family.entries.admin.entrySessionRef}; family_ai_web_entry_token=${family.entries.admin.token}`;
    person = family.owner.personRef;
    work = new ChatWorkDomainRepository(db).createWorkConversation({ personRef: person, title: "Project", goal: "Goal" }).workConversationRef;
    now = new Date();
    repo = new FederationRepository(db, { now: () => now });
    repo.provisionService({ ...service, token: "fixture-only-canvas-service-token" });
  });
  afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  const issue = () => repo.issueWorkAuthorization({ entrySessionRef: entry, workRef: work, operation: "review", payloadHash: "a".repeat(64), sourceSequence: 0 });
  const verify = (authorizationRef: string, overrides = {}) => repo.verifyWorkAuthorization(service, { authorizationRef, operation: "review", payloadHash: "a".repeat(64), ...overrides });

  const command = () => ({ protocolVersion: 1 as const, workflowId: randomUUID(), sourceId: `canvas:session:${randomUUID()}`,
    sourceRevision: 1, sourceHash: "a".repeat(64), changeId: "change:1", expectedPayloadHash: "b".repeat(64),
    commandKey: "review:1", decision: "approve" as const, reason: "Checked source" });
  const application = () => {
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => reply.code(error.statusCode ?? 500).send({ error: "denied" }));
    registerFederationRoutes(app, { service: new FederationService(repo, { resolve: () => { throw new Error("Runtime forbidden"); } }),
      entryAuthenticator: new EntrySessionAuthenticator(db, new FamilyDomainRepository(db), () => now) });
    return app;
  };
  it.each(["canvas:session:", "codebase:"])("issues %s review only from a real personal Entry cookie and binds the entire command", async sourcePrefix => {
    const app = application();
    const body = { protocolVersion: 1, workRef: work, sourceSequence: 0, command: { ...command(), sourceId: `${sourcePrefix}${randomUUID()}` } };
    const cookie = `family_ai_web_entry_session_ref=${entry}; family_ai_web_entry_token=${token}`;
    const send = (headers = {}, payload = body) => app.inject({ method: "POST", url: "/api/v1/federation/review-intents", headers, payload });
    const bearer = { authorization: "Bearer fixture-only-canvas-service-token" };
    try {
      expect((await send()).statusCode).toBe(401);
      expect((await send(bearer)).statusCode).toBe(401);
      expect((await send({ ...bearer, cookie: `family_ai_web_entry_session_ref=${entry}; family_ai_web_entry_token=fake` })).statusCode).toBe(401);
      const actor = repo.issueActorContext({ service, entrySessionRef: entry });
      expect((await send({ ...bearer, "x-family-ai-context-ref": actor.contextRef })).statusCode).toBe(401);
      expect((await send({ ...bearer, cookie: adminCookie })).statusCode).toBe(403);
      expect((await send({ ...bearer, cookie }, { ...body, workRef: "work:foreign" })).statusCode).toBe(403);
      expect((await send({ ...bearer, cookie }, { ...body, sourceSequence: 1 })).statusCode).toBe(403);
      repo.provisionService({ serviceRef: "service:me", product: "me", token: "fixture-only-me-service-token" });
      expect((await send({ authorization: "Bearer fixture-only-me-service-token", cookie })).statusCode).toBe(403);
      const response = await send({ ...bearer, cookie });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const grant = response.json();
      expect(Date.parse(grant.expiresAt) - now.getTime()).toBe(60_000);
      const payloadHash = createHash("sha256").update(canonicalIntegrationJson(body.command)).digest("hex");
      const verifyHttp = (patch = {}) => app.inject({ method: "POST", url: "/api/v1/federation/work-authorizations/verify", headers: bearer,
        payload: { protocolVersion: 1, authorizationRef: grant.authorizationRef, operation: "review", payloadHash, ...patch } });
      const verified = await verifyHttp();
      expect(verified.statusCode).toBe(200);
      expect(verified.json().actor.personRef).toBe(person);
      expect(verified.json().sourceWork.id).toBe(work);
      expect((await verifyHttp({ operation: "create" })).statusCode).toBe(403);
      expect((await verifyHttp({ operation: "revoke" })).statusCode).toBe(403);
      for (const patch of [{ decision: "reject" }, { sourceId: `${sourcePrefix}${randomUUID()}` }, { sourceRevision: 2 }, { sourceHash: "c".repeat(64) }]) {
        const tampered = createHash("sha256").update(canonicalIntegrationJson({ ...body.command, ...patch })).digest("hex");
        expect((await verifyHttp({ payloadHash: tampered })).statusCode).toBe(403);
      }
      db.pragma("wal_checkpoint(TRUNCATE)");
      expect(readFileSync(join(dir, "fixture.sqlite")).includes(Buffer.from(grant.authorizationRef))).toBe(false);
      db.close();
      db = openGatewayDatabase(join(dir, "fixture.sqlite"), { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" });
      repo = new FederationRepository(db, { now: () => now });
      expect(repo.verifyWorkAuthorization(service, { authorizationRef: grant.authorizationRef, operation: "review", payloadHash }).sourceWork.id).toBe(work);
    } finally { await app.close(); }
  });

  it("issues private Who reads only from personal Entry and keeps read/review proofs distinct", async () => {
    const sourcePrefix="canvas:session:";
    const app = application();
    const body = { protocolVersion: 1, workRef: work, sourceSequence: 0, command: {protocolVersion:1,workflowId:randomUUID(),graphNamespace:"me_who",sourceIds:[`${sourcePrefix}${randomUUID()}`]} };
    const cookie = `family_ai_web_entry_session_ref=${entry}; family_ai_web_entry_token=${token}`;
    const send = (headers = {}, payload = body) => app.inject({ method: "POST", url: "/api/v1/federation/who-read-intents", headers, payload });
    const bearer = { authorization: "Bearer fixture-only-canvas-service-token" };
    try {
      expect((await send()).statusCode).toBe(401);
      expect((await send(bearer)).statusCode).toBe(401);
      expect((await send({ ...bearer, cookie: `family_ai_web_entry_session_ref=${entry}; family_ai_web_entry_token=fake` })).statusCode).toBe(401);
      const actor = repo.issueActorContext({ service, entrySessionRef: entry });
      expect((await send({ ...bearer, "x-family-ai-context-ref": actor.contextRef })).statusCode).toBe(401);
      expect((await send({ ...bearer, cookie: adminCookie })).statusCode).toBe(403);
      expect((await send({ ...bearer, cookie }, { ...body, workRef: "work:foreign" })).statusCode).toBe(403);
      expect((await send({ ...bearer, cookie }, { ...body, sourceSequence: 1 })).statusCode).toBe(403);
      repo.provisionService({ serviceRef: "service:me", product: "me", token: "fixture-only-me-service-token" });
      expect((await send({ authorization: "Bearer fixture-only-me-service-token", cookie })).statusCode).toBe(403);
      const response = await send({ ...bearer, cookie });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const grant = response.json();
      expect(Date.parse(grant.expiresAt) - now.getTime()).toBe(60_000);
      const payloadHash = createHash("sha256").update(canonicalIntegrationJson(body.command)).digest("hex");
      const verifyHttp = (patch = {}) => app.inject({ method: "POST", url: "/api/v1/federation/work-authorizations/verify", headers: bearer,
        payload: { protocolVersion: 1, authorizationRef: grant.authorizationRef, operation: "read_who", payloadHash, ...patch } });
      const verified = await verifyHttp();
      expect(verified.statusCode).toBe(200);
      expect(verified.json().actor.personRef).toBe(person);
      expect(verified.json().sourceWork.id).toBe(work);
      expect((await verifyHttp({ operation: "create" })).statusCode).toBe(403);
      expect((await verifyHttp({ operation: "revoke" })).statusCode).toBe(403);
      expect((await verifyHttp({ operation: "review" })).statusCode).toBe(403);
      for (const patch of [{graphNamespace:"me_brain"},{workflowId:randomUUID()},{sourceIds:[]}, {sourceIds:[`canvas:session:${randomUUID()}`]}]) {
        const tampered = createHash("sha256").update(canonicalIntegrationJson({ ...body.command, ...patch })).digest("hex");
        expect((await verifyHttp({ payloadHash: tampered })).statusCode).toBe(403);
      }
      db.pragma("wal_checkpoint(TRUNCATE)");
      expect(readFileSync(join(dir, "fixture.sqlite")).includes(Buffer.from(grant.authorizationRef))).toBe(false);
      db.close();
      db = openGatewayDatabase(join(dir, "fixture.sqlite"), { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" });
      repo = new FederationRepository(db, { now: () => now });
      expect(() => repo.verifyWorkAuthorization(service, { authorizationRef: grant.authorizationRef, operation: "read_who", payloadHash })).toThrow("WORK_AUTHORIZATION_INVALID");
    } finally { await app.close(); }
  });

  it("preserves historical V16 create proofs while migrating to the current schema", () => {
    db.close();
    rmSync(join(dir, "fixture.sqlite"), { force: true });
    db = openGatewayDatabase(join(dir, "fixture.sqlite"), { intent: "test-create-or-existing", simulate: "migrate-create-or-existing", migrationLimit: 16 });
    const family = new FamilyDomainRepository(db).initializeFamily({ familyName: "Fixture", ownerName: "A", deviceName: "Fixture device", deviceCredential: "fixture-only-device-credential-long" });
    entry = family.entries.personal.entrySessionRef;
    person = family.owner.personRef;
    work = new ChatWorkDomainRepository(db).createWorkConversation({ personRef: person, title: "Project", goal: "Goal" }).workConversationRef;
    repo = new FederationRepository(db, { now: () => now });
    repo.provisionService({ ...service, token: "fixture-only-canvas-service-token" });
    const old = repo.issueWorkAuthorization({ entrySessionRef: entry, workRef: work, operation: "create", payloadHash: "a".repeat(64), sourceSequence: 0 });
    db.close();
    db = openGatewayDatabase(join(dir, "fixture.sqlite"), { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" });
    repo = new FederationRepository(db, { now: () => now });
    expect(db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version: 23 });
    expect(repo.verifyWorkAuthorization(service, { authorizationRef: old.authorizationRef, operation: "create", payloadHash: "a".repeat(64) }).sourceWork.id).toBe(work);
    expect(() => verify(old.authorizationRef)).toThrow("WORK_AUTHORIZATION_INVALID");
    expect(verify(issue().authorizationRef).sourceWork.id).toBe(work);
  });

  it("rejects extra identity, unsafe versions and invalid command scope", () => {
    expect(reviewCommandSchema.safeParse({ ...command(), actor: person }).success).toBe(false);
    expect(reviewCommandSchema.safeParse({ ...command(), owner: person }).success).toBe(false);
    expect(reviewCommandSchema.safeParse({ ...command(), sourceRevision: Number.MAX_SAFE_INTEGER + 1 }).success).toBe(false);
    const scope = { protocolVersion: 1, familyRef: "family:1", personRef: person, actorContextRef: "actor-context:1", workflowId: randomUUID(), aclVersion: 1,
      allowedSourceIds: [command().sourceId], action: "review", actorKind: "person", reviewCommandHash: "a".repeat(64) };
    expect(processScopeAuthorizationSchema.safeParse(scope).success).toBe(true);
    expect(processScopeAuthorizationSchema.safeParse({ ...scope, actorKind: "agent" }).success).toBe(false);
    expect(processScopeAuthorizationSchema.safeParse({ ...scope, reviewCommandHash: null }).success).toBe(false);
    expect(processScopeAuthorizationSchema.safeParse({ ...scope, action: "read" }).success).toBe(false);
  });

  it("verifies through the real HTTP route and rejects a revoked identical retry", async () => {
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => reply.code(error.statusCode ?? 500).send({ error: "denied" }));
    registerFederationRoutes(app, {
      service: new FederationService(repo, { resolve: () => { throw new Error("Runtime must not be invoked"); } }),
      entryAuthenticator: new EntrySessionAuthenticator(db, new FamilyDomainRepository(db)),
    });
    const grant = issue();
    const payload = { protocolVersion: 1, authorizationRef: grant.authorizationRef, operation: "review", payloadHash: "a".repeat(64) };
    const send = (token = "fixture-only-canvas-service-token") => app.inject({ method: "POST", url: "/api/v1/federation/work-authorizations/verify", headers: { authorization: `Bearer ${token}` }, payload });
    try {
      const response = await send();
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json().sourceWork.id).toBe(work);
      expect((await send("fixture-only-invalid-service-token")).statusCode).toBe(401);
      db.prepare("UPDATE persons SET status = 'suspended' WHERE person_ref = ?").run(person);
      expect((await send()).statusCode).toBe(403);
    } finally { await app.close(); }
  });

  it("binds a short-lived authorization to live identity, Work and payload", () => {
    const grant = issue();
    const first = verify(grant.authorizationRef);
    expect(first.actor.personRef).toBe(person);
    expect(first.sourceWork.id).toBe(work);
    expect(first.sourceSequence).toBe(0);
    expect(verify(grant.authorizationRef)).toEqual(first);
    expect(() => verify(grant.authorizationRef, { payloadHash: "b".repeat(64) })).toThrow("WORK_AUTHORIZATION_INVALID");
    expect(() => verify(grant.authorizationRef, { operation: "create" })).toThrow("WORK_AUTHORIZATION_INVALID");
    db.pragma("wal_checkpoint(TRUNCATE)");
    expect(readFileSync(join(dir, "fixture.sqlite")).includes(Buffer.from(grant.authorizationRef))).toBe(false);
  });

  it("revalidates revocation before an identical retry", () => {
    const grant = issue();
    verify(grant.authorizationRef);
    db.prepare("UPDATE persons SET status = 'suspended' WHERE person_ref = ?").run(person);
    expect(() => verify(grant.authorizationRef)).toThrow("WORK_AUTHORIZATION_INVALID");
  });

  it.each([
    "UPDATE managed_devices SET status = 'revoked'",
    "UPDATE entry_sessions SET status = 'revoked'",
    "UPDATE person_agent_assignment_versions SET assignment_version = assignment_version + 1",
    "UPDATE federation_services SET status = 'revoked'",
  ])("rejects an identical retry after live authority changes: %s", sql => {
    const grant = issue();
    verify(grant.authorizationRef);
    db.exec(sql);
    expect(() => verify(grant.authorizationRef)).toThrow(sql.includes("federation_services") ? "FEDERATION_SERVICE_INACTIVE" : "WORK_AUTHORIZATION_INVALID");
  });

  it("rejects expired references and the wrong product service", () => {
    const grant = issue();
    repo.provisionService({ serviceRef: "service:me", product: "me", token: "fixture-only-me-service-token" });
    expect(() => repo.verifyWorkAuthorization({ serviceRef: "service:me", product: "me" }, { authorizationRef: grant.authorizationRef, operation: "review", payloadHash: "a".repeat(64) })).toThrow("WORK_AUTHORIZATION_INVALID");
    now = new Date(now.getTime() + 60_001);
    expect(() => verify(grant.authorizationRef)).toThrow("WORK_AUTHORIZATION_INVALID");
  });

  it("rejects foreign or changed Work versions", () => {
    expect(() => repo.issueWorkAuthorization({ entrySessionRef: entry, workRef: "work:foreign", operation: "review", payloadHash: "a".repeat(64), sourceSequence: 0 })).toThrow("WORK_AUTHORIZATION_INVALID");
    const grant = issue();
    db.prepare("UPDATE interaction_threads SET last_sequence = 1 WHERE thread_ref = (SELECT thread_ref FROM work_conversations WHERE work_conversation_ref = ?)").run(work);
    expect(() => verify(grant.authorizationRef)).toThrow("WORK_AUTHORIZATION_INVALID");
  });
  it.each([
    "UPDATE persons SET status = 'suspended'",
    "UPDATE managed_devices SET status = 'revoked'",
    "UPDATE entry_sessions SET status = 'revoked'",
    "UPDATE person_agent_assignment_versions SET assignment_version = assignment_version + 1",
    "UPDATE federation_services SET status = 'revoked'",
    "UPDATE interaction_threads SET last_sequence = 1",
  ])("revalidates ephemeral Who read authority after %s", sql => {
    const grant=repo.issueWorkAuthorization({entrySessionRef:entry,workRef:work,operation:'read_who',payloadHash:'a'.repeat(64),sourceSequence:0});
    const read=()=>repo.verifyWorkAuthorization(service,{authorizationRef:grant.authorizationRef,operation:'read_who',payloadHash:'a'.repeat(64)});
    expect(read().actor.personRef).toBe(person);
    db.exec(sql);
    expect(read).toThrow();
  });
  it('expires private read without renewing and refuses durable proof substitution',()=>{
    const durable=issue();
    expect(()=>repo.verifyWorkAuthorization(service,{authorizationRef:durable.authorizationRef,operation:'read_who',payloadHash:'a'.repeat(64)})).toThrow('WORK_AUTHORIZATION_INVALID');
    const grant=repo.issueWorkAuthorization({entrySessionRef:entry,workRef:work,operation:'read_who',payloadHash:'a'.repeat(64),sourceSequence:0});
    const read=()=>repo.verifyWorkAuthorization(service,{authorizationRef:grant.authorizationRef,operation:'read_who',payloadHash:'a'.repeat(64)});
    expect(read().actor.personRef).toBe(person);
    now=new Date(now.getTime()+60_000);
    expect(read).toThrow('WORK_AUTHORIZATION_INVALID');
  });

});
