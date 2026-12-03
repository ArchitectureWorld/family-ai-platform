// Reconstructed TypeScript from retained 153266f runtime JS and declarations.
// Not the original source; runtime statements intentionally preserved.
import { z } from 'zod';
import { constants, openSync, closeSync, readSync, lstatSync, realpathSync, fstatSync, writeFileSync, fsyncSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dshAuthoritySubjectSchema, type DshAuthoritySubject, type DshModelApproval } from './dshInvocationAuthority.js';
import { GatewayDomainError } from './service.js';
const ref = (prefix: string) => z.string().regex(new RegExp(`^${prefix}:[a-z0-9][a-z0-9._:-]{0,126}$`));
const legacySchema = z.object({ familyRef: ref('family'), personRef: ref('person'), serviceRef: ref('service'), product: z.literal('canvas'), agentRef: z.string().regex(/^agent:dsh-[a-z0-9][a-z0-9._:-]{0,110}$/), providerProfileRef: ref('provider-profile') }).strict();
const bindingSchema = z.object({ subject: dshAuthoritySubjectSchema, providerProfileRef: ref('provider-profile') }).strict();
const runtimeSchema = z.object({ familyRef: ref('family'), metadataPath: z.string(), socketPath: z.string(), bindings: z.array(bindingSchema).max(256), legacyDshBindings: z.array(legacySchema).max(8).default([]) }).strict();
export const DSH_CENTRAL_SOURCE = Object.freeze({ routeRef: 'route:family-sensenova', credentialRef: 'credential:existing-sensenova-service', provider: 'sensenova', protocol: 'openai-completions', endpoint: 'https://token.sensenova.cn/v1/chat/completions', model: 'sensenova-6.8-flash-lite', billingRef: 'billing:sensenova-existing-api-account', billingLabel: '费用由现有 SenseNova API 账户承担', sourceLabel: '现有 SenseNova 受限服务引用（不复制密钥）' });
const recordSchema = z.object({ formatVersion: z.literal(1), familyRef: ref('family'), revision: z.number().int().nonnegative().safe(), enabled: z.boolean(), personRefs: z.array(ref('person')).max(256) }).strict().refine(r => !r.enabled || r.revision > 0);
export const centralUpdateSchema = z.object({ expectedRevision: z.number().int().nonnegative().safe(), enabled: z.boolean(), personRefs: z.array(ref('person')).max(256) }).strict();
function problem(code: string, status: number, message: string): never { throw new GatewayDomainError(code, status, status === 409 ? 'conflict' : 'permission', false, message); }
function safeParent(path: string) { if (!isAbsolute(path) || resolve(path) !== path)
    throw Error('DSH_CENTRAL_PATH_INVALID'); const uid = process.getuid?.(); if (uid === undefined)
    throw Error('DSH_CENTRAL_PATH_INVALID'); for (let p = dirname(path);; p = dirname(p)) {
    const s = lstatSync(p);
    if (!s.isDirectory() || s.isSymbolicLink() || realpathSync(p) !== p || (s.uid !== 0 && s.uid !== uid) || ((s.mode & 0o022) !== 0 && !(p === '/tmp' && s.uid === 0 && (s.mode & 0o1000))))
        throw Error('DSH_CENTRAL_PATH_INVALID');
    if (p === dirname(path) && ((s.mode & 0o777) !== 0o700 || s.uid !== uid))
        throw Error('DSH_CENTRAL_PATH_INVALID');
    if (p === '/')
        break;
} }
function privateJson(path: string): unknown { safeParent(path); const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o600 || s.nlink !== 1 || s.size > 131072)
        throw Error('DSH_CENTRAL_FILE_INVALID');
    const buffer = Buffer.alloc(131073);
    let total = 0;
    while (total < buffer.length) {
        const n = readSync(fd, buffer, total, buffer.length - total, null);
        if (n === 0)
            break;
        total += n;
    }
    if (total > 131072)
        throw Error('DSH_CENTRAL_FILE_TOO_LARGE');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total)));
}
finally {
    closeSync(fd);
} }
export function validateDshCentralRuntimeConfiguration(value: unknown): DshCentralRuntimeConfiguration { const c = runtimeSchema.parse(value); if (c.metadataPath === c.socketPath || c.metadataPath + '.lock' === c.socketPath)
    throw Error('DSH_CENTRAL_PATH_INVALID'); for (const p of [c.metadataPath, c.socketPath])
    if (!isAbsolute(p) || resolve(p) !== p)
        throw Error('DSH_CENTRAL_PATH_INVALID'); if (Buffer.byteLength(c.socketPath) > 100)
    throw Error('DSH_CENTRAL_PATH_INVALID'); const people = new Set(), agents = new Set(), instances = new Set(), ports = new Set(); for (const b of c.bindings) {
    const s = b.subject;
    if (s.familyRef !== c.familyRef || people.has(s.personRef) || agents.has(s.agentRef) || instances.has(s.instanceRef))
        throw Error('DSH_CENTRAL_BINDING_INVALID');
    people.add(s.personRef);
    agents.add(s.agentRef);
    instances.add(s.instanceRef);
    for (const p of [s.nativePort, s.proxyPort]) {
        if (ports.has(p))
            throw Error('DSH_CENTRAL_BINDING_INVALID');
        ports.add(p);
    }
} for (const b of c.legacyDshBindings)
    if (b.familyRef !== c.familyRef || people.has(b.personRef) || agents.has(b.agentRef))
        throw Error('DSH_CENTRAL_BINDING_INVALID'); return c; }
export function loadDshCentralRuntimeConfiguration(path: string) { const c = validateDshCentralRuntimeConfiguration(privateJson(path)); if (c.metadataPath === path || c.socketPath === path)
    throw Error('DSH_CENTRAL_PATH_INVALID'); return c; }
export type DshCentralRuntimeConfiguration = z.infer<typeof runtimeSchema>;
export type LegacyDshBinding = Pick<DshAuthoritySubject, 'familyRef' | 'personRef' | 'serviceRef' | 'product' | 'agentRef'> & {providerProfileRef: string};
export interface CentralMember {personRef: string; displayName: string; familyRole: string}
export class DshCentralModels {
    private readonly listMembers: () => CentralMember[];
    readonly config: DshCentralRuntimeConfiguration;
    constructor(config: DshCentralRuntimeConfiguration, listMembers: () => CentralMember[]) {
        this.listMembers = listMembers;
        this.config = validateDshCentralRuntimeConfiguration(config);
        safeParent(this.config.metadataPath);
    }
    private read(ownedUpdate = false): z.infer<typeof recordSchema> { if (!ownedUpdate) {
        try {
            lstatSync(this.config.metadataPath + '.lock');
            throw Error('DSH_CENTRAL_UPDATE_UNKNOWN');
        }
        catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
                throw e;
        }
    } try {
        const r = recordSchema.parse(privateJson(this.config.metadataPath));
        if (r.familyRef !== this.config.familyRef || new Set(r.personRefs).size !== r.personRefs.length || r.personRefs.some(p => !this.config.bindings.some(b => b.subject.personRef === p)))
            throw Error('DSH_CENTRAL_RECORD_INVALID');
        return r;
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            return { formatVersion: 1, familyRef: this.config.familyRef, revision: 0, enabled: false, personRefs: [] };
        throw e;
    } }
    private scope(familyRef: string) { if (familyRef !== this.config.familyRef)
        problem('DSH_MODELS_FORBIDDEN', 403, '当前家庭无权管理此模型配置。'); }
    view(familyRef: string) { this.scope(familyRef); const r = this.read(); return { configured: true, revision: r.revision, enabled: r.enabled, source: DSH_CENTRAL_SOURCE, members: this.listMembers().map(m => { const b = this.config.bindings.find(b => b.subject.personRef === m.personRef), legacy = this.config.legacyDshBindings.some(b => b.personRef === m.personRef); return { ...m, eligible: !!b, granted: r.personRefs.includes(m.personRef), protected: legacy, status: legacy ? 'legacy_preserved' : !b ? 'instance_unavailable' : r.enabled && r.personRefs.includes(m.personRef) ? 'authorized' : 'not_authorized' }; }), limitations: ['仅文本对话，不支持工具、取消或 fork；现有管理员线路保持不变。', '现有 SenseNova 密钥每次请求读取，不缓存；更换密钥前请先停用中央线路，完成后重新启用。已经发出的调用不可撤回；原管理员线路需单独管理。'] }; }
    approvals(): DshModelApproval[] { const r = this.read(); if (!r.enabled)
        return []; const active = new Set(this.listMembers().map(m => m.personRef)); return this.config.bindings.filter(b => active.has(b.subject.personRef) && r.personRefs.includes(b.subject.personRef)).map(b => ({ ...b, routeRef: DSH_CENTRAL_SOURCE.routeRef, credentialRef: DSH_CENTRAL_SOURCE.credentialRef, model: DSH_CENTRAL_SOURCE.model, billingRef: DSH_CENTRAL_SOURCE.billingRef, version: r.revision })); }
    update(familyRef: string, value: unknown) {
        this.scope(familyRef);
        const parsed = centralUpdateSchema.safeParse(value);
        if (!parsed.success)
            problem('DSH_MODELS_INVALID', 400, '模型授权设置格式不正确。');
        const cmd = parsed.data;
        if (new Set(cmd.personRefs).size !== cmd.personRefs.length)
            problem('DSH_MODELS_INVALID', 400, '成员列表不能重复。');
        safeParent(this.config.metadataPath);
        const lock = this.config.metadataPath + '.lock';
        let fd: number;
        try {
            fd = openSync(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        }
        catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'EEXIST')
                problem('DSH_MODELS_BUSY', 409, '配置正在更新或需要核对上次结果，请勿重复提交。');
            throw e;
        }
        const owned = fstatSync(fd);
        let temp: string | undefined, mutationAttempted = false, committed = false;
        const syncParent = () => { const dir = openSync(dirname(this.config.metadataPath), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); try {
            fsyncSync(dir);
        }
        finally {
            closeSync(dir);
        } };
        try {
            // Persist the fence before any replacement. Public readers fail closed while
            // it exists; a crash or ambiguous rename/fsync never silently clears it.
            writeFileSync(fd, 'metadata-update-unknown-until-committed\n');
            fsyncSync(fd);
            syncParent();
            const r = this.read(true);
            if (r.revision !== cmd.expectedRevision)
                problem('DSH_MODELS_CONFLICT', 409, '配置已变化，请刷新核对后再保存。');
            const active = new Set(this.listMembers().map(m => m.personRef));
            if (cmd.personRefs.some(p => !active.has(p) || !this.config.bindings.some(b => b.subject.personRef === p)))
                problem('DSH_MODELS_MEMBER_INVALID', 400, '只能授权当前家庭中已有独立 DSH 实例的成员。');
            if (r.revision >= Number.MAX_SAFE_INTEGER)
                throw Error('DSH_CENTRAL_REVISION_EXHAUSTED');
            const next = { ...r, revision: r.revision + 1, enabled: cmd.enabled, personRefs: [...cmd.personRefs].sort() };
            temp = this.config.metadataPath + '.' + randomUUID() + '.tmp';
            const out = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
            try {
                writeFileSync(out, JSON.stringify(next) + '\n');
                fsyncSync(out);
            }
            finally {
                closeSync(out);
            }
            mutationAttempted = true;
            renameSync(temp, this.config.metadataPath);
            temp = undefined;
            syncParent();
            committed = true;
        }
        finally {
            closeSync(fd);
            if (temp)
                try {
                    unlinkSync(temp);
                }
                catch { }
            // A failed rename can have an uncertain result, so preserve its durable fence.
            // A stale revision or temp-write failure before rename is safely non-mutating.
            if (!mutationAttempted || committed) {
                const current = lstatSync(lock);
                if (current.dev !== owned.dev || current.ino !== owned.ino)
                    throw Error('DSH_CENTRAL_LOCK_CHANGED');
                unlinkSync(lock);
            }
        }
        return this.view(familyRef);
    }
}
