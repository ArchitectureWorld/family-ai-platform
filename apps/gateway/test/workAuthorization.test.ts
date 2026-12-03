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

describe("Work operation authorization", () => {
  let dir: string;
  let db: GatewayDatabase;
  let repo: FederationRepository;
  let entry: string;
  let person: string;
  let work: string;
  let now: Date;
  const service = { serviceRef: "service:canvas", product: "canvas" as const };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "work-authorization-fixture-"));
    db = openGatewayDatabase(join(dir, "fixture.sqlite"), { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" });
    const family = new FamilyDomainRepository(db).initializeFamily({ familyName: "Fixture", ownerName: "A", deviceName: "Fixture device", deviceCredential: "fixture-only-device-credential-long" });
    entry = family.entries.personal.entrySessionRef;
    person = family.owner.personRef;
    work = new ChatWorkDomainRepository(db).createWorkConversation({ personRef: person, title: "Project", goal: "Goal" }).workConversationRef;
    now = new Date();
    repo = new FederationRepository(db, { now: () => now });
    repo.provisionService({ ...service, token: "fixture-only-canvas-service-token" });
  });
  afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  const issue = () => repo.issueWorkAuthorization({ entrySessionRef: entry, workRef: work, operation: "create", payloadHash: "a".repeat(64), sourceSequence: 0 });
  const verify = (authorizationRef: string, overrides = {}) => repo.verifyWorkAuthorization(service, { authorizationRef, operation: "create", payloadHash: "a".repeat(64), ...overrides });

  it("verifies through the real HTTP route and rejects a revoked identical retry", async () => {
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => reply.code(error.statusCode ?? 500).send({ error: "denied" }));
    registerFederationRoutes(app, {
      service: new FederationService(repo, { resolve: () => { throw new Error("Runtime must not be invoked"); } }),
      entryAuthenticator: new EntrySessionAuthenticator(db, new FamilyDomainRepository(db)),
    });
    const grant = issue();
    const payload = { protocolVersion: 1, authorizationRef: grant.authorizationRef, operation: "create", payloadHash: "a".repeat(64) };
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
    expect(() => verify(grant.authorizationRef, { operation: "revoke" })).toThrow("WORK_AUTHORIZATION_INVALID");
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
    expect(() => repo.verifyWorkAuthorization({ serviceRef: "service:me", product: "me" }, { authorizationRef: grant.authorizationRef, operation: "create", payloadHash: "a".repeat(64) })).toThrow("WORK_AUTHORIZATION_INVALID");
    now = new Date(now.getTime() + 60_001);
    expect(() => verify(grant.authorizationRef)).toThrow("WORK_AUTHORIZATION_INVALID");
  });

  it("rejects foreign or changed Work versions", () => {
    expect(() => repo.issueWorkAuthorization({ entrySessionRef: entry, workRef: "work:foreign", operation: "create", payloadHash: "a".repeat(64), sourceSequence: 0 })).toThrow("WORK_AUTHORIZATION_INVALID");
    const grant = issue();
    db.prepare("UPDATE interaction_threads SET last_sequence = 1 WHERE thread_ref = (SELECT thread_ref FROM work_conversations WHERE work_conversation_ref = ?)").run(work);
    expect(() => verify(grant.authorizationRef)).toThrow("WORK_AUTHORIZATION_INVALID");
  });
});
