import { z } from 'zod';

/** Server-read immutable text snapshots. Ownership is obtained from live ACLs. */
export const canvasProcessSnapshotSchema = z.object({
  protocolVersion: z.literal(1),
  workflowId: z.uuid(),
  sessionId: z.uuid(),
  sourceId: z.string().regex(/^canvas:session:[a-f0-9-]{36}$/),
  sourceRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  baseSourceRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
  transcriptVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  title: z.string().min(1).max(200),
  coverage: z.literal('complete'),
  messages: z.array(z.object({
    messageId: z.uuid(),
    ordinal: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    role: z.enum(['user', 'assistant', 'system', 'tool']),
    text: z.string().min(1).max(12000),
    occurredAt: z.iso.datetime({ offset: true }),
  }).strict()).min(1).max(1000),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().superRefine((value, context) => {
  if (value.sourceId !== `canvas:session:${value.sessionId}` || value.sourceRevision !== value.transcriptVersion ||
      (value.baseSourceRevision !== null && value.baseSourceRevision >= value.sourceRevision)) {
    context.addIssue({ code: 'custom', message: 'Source identity or revision mismatch' });
  }
  if (new Set(value.messages.map((message) => message.messageId)).size !== value.messages.length ||
      value.messages.some((message, index) => index > 0 && message.ordinal <= value.messages[index - 1]!.ordinal)) {
    context.addIssue({ code: 'custom', message: 'Messages must have unique identities in transcript order' });
  }
});
export type CanvasProcessSnapshot = z.infer<typeof canvasProcessSnapshotSchema>;
