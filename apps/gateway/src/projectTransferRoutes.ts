import type { FastifyInstance, FastifyRequest } from "fastify";
import { projectTransferPrepareRequestSchema, projectTransferFinalizeRequestSchema, projectTransferReadRequestSchema, projectTransferMemberDirectorySchema, attachmentRefSchema, type FederationActorContextV1 } from "@family-ai/contracts";
import { z } from "zod";
import type { ProjectTransferRepository } from "./projectTransferRepository.js";
import type { AttachmentStorage } from "./attachmentStorage.js";
import { GatewayDomainError } from "./service.js";
const invalid = (): never => { throw new GatewayDomainError('PROJECT_TRANSFER_INVALID', 400, 'validation', false, '项目转入请求无效。'); };
function parse<T>(schema: z.ZodType<T>, input: unknown): T { const parsed = schema.safeParse(input); if (!parsed.success)
    return invalid(); return parsed.data; }
/** Service-only project delegation. No anonymous/browser capability route is installed. */
export function registerProjectTransferRoutes(app: FastifyInstance, input: {
    repository: ProjectTransferRepository;
    storage: AttachmentStorage;
    authenticate: (request: FastifyRequest) => FederationActorContextV1;
}) {
    const actor = (request: FastifyRequest) => input.authenticate(request);
    app.post('/api/v1/federation/project-transfers/prepare', { bodyLimit: 65536 }, async (request, reply) => { const principal = actor(request), command = parse(projectTransferPrepareRequestSchema, request.body); reply.header('Cache-Control', 'no-store'); return reply.code(201).send(input.repository.prepare(principal, command)); });
    app.post('/api/v1/federation/project-transfers/finalize', { bodyLimit: 8192 }, async (request, reply) => { const principal = actor(request), command = parse(projectTransferFinalizeRequestSchema, request.body); reply.header('Cache-Control', 'no-store'); return input.repository.finalize(principal, command); });
    app.post('/api/v1/federation/project-transfers/read', { bodyLimit: 8192 }, async (request, reply) => { const principal = actor(request), command = parse(projectTransferReadRequestSchema, request.body); reply.header('Cache-Control', 'no-store'); return input.repository.read(principal, command); });
    app.post('/api/v1/federation/project-transfers/download', { bodyLimit: 8192 }, async (request, reply) => { const principal = actor(request), command = parse(projectTransferReadRequestSchema.extend({ attachmentRef: attachmentRefSchema }), request.body); const { attachmentRef, ...read } = command; const record = input.repository.download(principal, read, attachmentRef); const download = input.storage.createDownloadStream(record.attachment.storageKey!); return reply.header('Cache-Control', 'private, no-store').header('Content-Length', download.sizeBytes).header('Content-Disposition', 'attachment; filename="attachment"').header('X-Content-Type-Options', 'nosniff').type(record.metadata.mediaType).send(download.stream); });
    app.get('/api/v1/federation/project-transfers/members', async (request, reply) => { const principal = actor(request); parse(z.object({}).strict(), request.query); reply.header('Cache-Control', 'no-store'); return projectTransferMemberDirectorySchema.parse({ schemaVersion: 'project-transfer/1.0', people: input.repository.directory(principal) }); });
}
