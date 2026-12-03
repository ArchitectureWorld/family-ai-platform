import { createHash, randomUUID } from "node:crypto";
import { canonicalIntegrationJson, projectTransferSnapshotSchema, projectTransferPrepareRequestSchema, projectTransferFinalizeRequestSchema, projectTransferReadRequestSchema, type ProjectTransferPrepareRequest, type ProjectTransferFinalizeRequest, type ProjectTransferReadRequest, type ProjectTransferSnapshot, type FederationActorContextV1 } from "@family-ai/contracts";
import type { GatewayDatabase } from "./database.js";
import type { ChatWorkDomainRepository } from "./chatWorkDomain.js";
import type { AttachmentRepository } from "./attachmentRepository.js";
import { GatewayDomainError } from "./service.js";
const hash = (value: unknown) => createHash("sha256").update(canonicalIntegrationJson(value), "utf8").digest("hex");
const deny = (): never => { throw new GatewayDomainError("PROJECT_TRANSFER_FORBIDDEN", 403, "permission", false, "当前项目转入内容不可访问。"); };
const conflict = (): never => { throw new GatewayDomainError("PROJECT_TRANSFER_CONFLICT", 409, "conflict", false, "项目转入命令内容不一致。"); };
interface Row {
    transfer_ref: string;
    family_ref: string;
    source_person_ref: string;
    source_agent_ref: string;
    source_thread_ref: string;
    creator_device_ref: string;
    workflow_id: string;
    command_key: string;
    payload_hash: string;
    request_json: string;
    snapshot_json: string;
    state: 'prepared' | 'ready' | 'revoked';
}
/** Family source/file authority. Canvas is the authenticated project ACL gateway. */
export class ProjectTransferRepository {
    constructor(private readonly db: GatewayDatabase, private readonly chats: ChatWorkDomainRepository, private readonly attachments: AttachmentRepository, private readonly now: () => Date = () => new Date()) { }
    private member(familyRef: string, personRef: string) { const row = this.db.prepare("SELECT 1 FROM family_memberships m JOIN persons p ON p.person_ref=m.person_ref AND p.status='active' WHERE m.family_ref=? AND m.person_ref=? AND m.status='active'").get(familyRef, personRef); if (!row)
        deny(); }
    private source(familyRef: string, personRef: string, request: ProjectTransferPrepareRequest, threadRef?: string) { this.member(familyRef, personRef); try {
        const selected = this.chats.readProjectTransferSource({ personRef, agentRef: request.agentRef, ...(request.chatRef ? { chatRef: request.chatRef } : {}), ...(threadRef ? { threadRef } : {}), messageRefs: request.messageRefs });
        const assets = new Map<string, ProjectTransferSnapshot['assets'][number]>();
        const messages = selected.messages.map(message => ({ messageRef: message.messageRef, role: message.actor.type === 'person' ? 'user' as const : 'assistant' as const, text: message.content.text, attachmentRefs: message.attachments.map(asset => { const record = this.attachments.requireDownload({ familyRef, personRef, attachmentRef: asset.attachmentRef }); const metadata = record.metadata; assets.set(asset.attachmentRef, { attachmentRef: metadata.attachmentRef, fileName: metadata.fileName, mediaType: metadata.mediaType, sizeBytes: metadata.sizeBytes, sha256: metadata.sha256 }); return asset.attachmentRef; }) }));
        return { ...selected, messages, assets: [...assets.values()] };
    }
    catch {
        return deny();
    } }
    private row(actor: FederationActorContextV1, workflowId: string, transferRef: string) { this.member(actor.familyRef, actor.personRef); const row = this.db.prepare("SELECT * FROM project_content_transfers WHERE transfer_ref=? AND workflow_id=? AND family_ref=?").get(transferRef, workflowId, actor.familyRef) as Row | undefined; if (!row || row.state === 'revoked')
        return deny(); return row; }
    private verified(row: Row) { const request = projectTransferPrepareRequestSchema.parse(JSON.parse(row.request_json)); if (request.workflowId !== row.workflow_id || hash(request) !== row.payload_hash)
        deny(); const source = this.source(row.family_ref, row.source_person_ref, request, row.source_thread_ref); const stored = projectTransferSnapshotSchema.parse(JSON.parse(row.snapshot_json)); const content = { transferRef: row.transfer_ref, workflowId: row.workflow_id, messages: source.messages, assets: source.assets }; if (stored.transferRef !== row.transfer_ref || stored.workflowId !== row.workflow_id || stored.snapshotHash !== `sha256:${hash(content)}` || canonicalIntegrationJson(stored.messages) !== canonicalIntegrationJson(source.messages) || canonicalIntegrationJson(stored.assets) !== canonicalIntegrationJson(source.assets))
        deny(); return projectTransferSnapshotSchema.parse({ ...stored, state: row.state }); }
    prepare(actor: FederationActorContextV1, raw: ProjectTransferPrepareRequest): ProjectTransferSnapshot { const request = projectTransferPrepareRequestSchema.parse(raw); return this.db.transaction(() => { const source = this.source(actor.familyRef, actor.personRef, request); const payloadHash = hash(request); const row = this.db.prepare("SELECT * FROM project_content_transfers WHERE family_ref=? AND source_person_ref=? AND creator_device_ref=? AND command_key=?").get(actor.familyRef, actor.personRef, actor.deviceRef, request.commandKey) as Row | undefined; if (row) {
        if (row.payload_hash !== payloadHash)
            conflict();
        if (row.state === 'revoked')
            deny();
        return this.verified(row);
    } const transferRef = `project-transfer:${randomUUID()}`, content = { transferRef, workflowId: request.workflowId, messages: source.messages, assets: source.assets }; const parsed = projectTransferSnapshotSchema.safeParse({ schemaVersion: 'project-transfer/1.0', ...content, state: 'prepared', snapshotHash: `sha256:${hash(content)}` }); if (!parsed.success)
        throw new GatewayDomainError('PROJECT_TRANSFER_INVALID', 400, 'validation', false, '所选转入内容超出允许范围。'); this.db.prepare("INSERT INTO project_content_transfers(transfer_ref,family_ref,source_person_ref,source_agent_ref,source_thread_ref,source_thread_kind,creator_device_ref,workflow_id,command_key,payload_hash,request_json,snapshot_json,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'prepared',?)").run(transferRef, actor.familyRef, actor.personRef, request.agentRef, source.threadRef, source.threadKind, actor.deviceRef, request.workflowId, request.commandKey, payloadHash, canonicalIntegrationJson(request), canonicalIntegrationJson(parsed.data), this.now().toISOString()); return parsed.data; })(); }
    finalize(actor: FederationActorContextV1, raw: ProjectTransferFinalizeRequest): ProjectTransferSnapshot { const request = projectTransferFinalizeRequestSchema.parse(raw); return this.db.transaction(() => { const row = this.row(actor, request.workflowId, request.transferRef); if (row.source_person_ref !== actor.personRef || row.creator_device_ref !== actor.deviceRef)
        deny(); if (row.command_key !== request.commandKey)
        conflict(); const snapshot = this.verified(row); if (row.state === 'prepared')
        this.db.prepare("UPDATE project_content_transfers SET state='ready',finalized_at=? WHERE transfer_ref=? AND state='prepared'").run(this.now().toISOString(), row.transfer_ref); return projectTransferSnapshotSchema.parse({ ...snapshot, state: 'ready' }); })(); }
    read(actor: FederationActorContextV1, raw: ProjectTransferReadRequest): ProjectTransferSnapshot { const request = projectTransferReadRequestSchema.parse(raw), row = this.row(actor, request.workflowId, request.transferRef); if (row.state !== 'ready')
        deny(); return this.verified(row); }
    download(actor: FederationActorContextV1, raw: ProjectTransferReadRequest, attachmentRef: string) { const snapshot = this.read(actor, raw); if (!snapshot.assets.some(asset => asset.attachmentRef === attachmentRef))
        deny(); const row = this.row(actor, raw.workflowId, raw.transferRef); return this.attachments.requireDownload({ familyRef: row.family_ref, personRef: row.source_person_ref, attachmentRef }); }
    directory(actor: FederationActorContextV1) { this.member(actor.familyRef, actor.personRef); return this.db.prepare("SELECT p.person_ref AS personRef,p.display_name AS displayName FROM family_memberships m JOIN persons p ON p.person_ref=m.person_ref AND p.status='active' WHERE m.family_ref=? AND m.status='active' ORDER BY p.person_ref").all(actor.familyRef) as {
        personRef: string;
        displayName: string;
    }[]; }
}
