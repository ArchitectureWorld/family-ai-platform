import { describe, expect, it } from "vitest";
import { canvasProcessSnapshotSchema } from "../src/processSource.js";
const uuid = "00000000-0000-4000-8000-000000000001";
const snapshot = { protocolVersion: 1, workflowId: uuid, sessionId: uuid,
  sourceId: `canvas:session:${uuid}`, sourceRevision: 2, baseSourceRevision: 1,
  transcriptVersion: 2, title: "Fixture", coverage: "complete",
  messages: [{ messageId: uuid, ordinal: 0, role: "user", text: "决策：采用人工审核。", occurredAt: "2026-10-02T00:00:00Z" }],
  contentHash: "a".repeat(64) };
describe("versioned Canvas text process snapshot", () => {
  it("preserves real message UUIDs and Unicode text", () => { expect(canvasProcessSnapshotSchema.parse(snapshot)).toEqual(snapshot); });
  it("rejects mismatched source identity, revision and stale base", () => {
    for (const change of [{sourceId:"canvas:session:invalid"}, {transcriptVersion:3}, {baseSourceRevision:2}])
      expect(canvasProcessSnapshotSchema.safeParse({...snapshot,...change}).success).toBe(false);
  });
  it("rejects duplicate messages, incorrect ordering and extra ownership", () => {
    for (const change of [{messages:[...snapshot.messages,...snapshot.messages]}, {messages:[{...snapshot.messages[0],ordinal:-1}]}, {ownerRef:"person:forged"}])
      expect(canvasProcessSnapshotSchema.safeParse({...snapshot,...change}).success).toBe(false);
  });
  it("does not accept a partial snapshot as completed", () => { expect(canvasProcessSnapshotSchema.safeParse({...snapshot,coverage:"partial"}).success).toBe(false); });
});

it('keeps the generated Python-consumer JSON schema in sync with the producer', async () => {
  const { readFile } = await import('node:fs/promises');
  const { z } = await import('zod');
  const schema = JSON.parse(await readFile(new URL('../schemas/process-source-v1.schema.json', import.meta.url), 'utf8'));
  expect(schema).toEqual(z.toJSONSchema(canvasProcessSnapshotSchema));
});
