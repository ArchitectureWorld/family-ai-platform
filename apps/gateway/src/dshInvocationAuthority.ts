// Reconstructed TypeScript from retained 153266f runtime JS and declarations.
// Not the original source; runtime statements intentionally preserved.
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
const ref = (prefix: string) => z.string().regex(new RegExp(`^${prefix}:[a-z0-9][a-z0-9._:-]{0,126}$`));
export const dshAuthoritySubjectSchema = z.object({ familyRef: ref('family'), personRef: ref('person'), serviceRef: ref('service'), product: z.literal('canvas'), agentRef: z.string().regex(/^agent:dsh-[a-z0-9][a-z0-9._:-]{0,110}$/), instanceRef: ref('instance'), nativePort: z.number().int().min(1024).max(65535), proxyPort: z.number().int().min(1024).max(65535) }).strict().refine(s => s.nativePort !== s.proxyPort);
const approvalSchema = z.object({ subject: dshAuthoritySubjectSchema, providerProfileRef: ref('provider-profile'), routeRef: ref('route'), credentialRef: ref('credential'), model: z.enum(['gpt-6.1-sol', 'sensenova-6.8-flash-lite']), billingRef: ref('billing'), version: z.number().int().positive().safe() }).strict();
const querySchema = z.object({ invocationRef: ref('invocation'), requestSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function denied(): never { throw new Error('DSH_INVOCATION_AUTHORITY_DENIED'); }
/** Ephemeral capabilities, not a second identity or model-credential authority.
 * No approved model source by default. Explicit trusted bootstrap only; no env,
 * browser input, credential path or provider token enters this component. */
export type DshAuthoritySubject = z.infer<typeof dshAuthoritySubjectSchema>;
export type DshModelApproval = z.infer<typeof approvalSchema>;
export interface DshInvocationProof { token: string; invocationRef: string; requestSha256: string; expiresAt: string }
type AuthorityScope = Pick<DshAuthoritySubject, 'familyRef' | 'personRef' | 'serviceRef' | 'product' | 'agentRef'>;
type IssueInput = {subject: DshAuthoritySubject; providerProfileRef: string; invocationRef: string; requestSha256: string; expiresAt: string; checkCurrent: () => void};
type AuthorityRecord = Omit<IssueInput, 'providerProfileRef'> & {approval: DshModelApproval};
export class DshInvocationAuthority {
    private approvals: DshModelApproval[] = [];
    private readonly records = new Map<string, AuthorityRecord>();
    private readonly now: () => number;
    private readonly approvalProvider: (() => readonly DshModelApproval[]) | undefined;
    constructor(options: {approvals?: readonly DshModelApproval[]; now?: () => number; approvalProvider?: () => readonly DshModelApproval[]} = {}) { this.now = options.now ?? Date.now; this.approvalProvider = options.approvalProvider; this.replaceApprovals(options.approvals ?? []); }
    private refresh() { if (!this.approvalProvider)
        return; try {
        this.replaceApprovals(this.approvalProvider());
    }
    catch {
        this.approvals = [];
        this.records.clear();
        denied();
    } }
    replaceApprovals(approvals: readonly DshModelApproval[]) {
        const parsed = z.array(approvalSchema).max(256).parse(approvals);
        const scopes = new Set<string>();
        const agents = new Map<string, string>();
        const ports = new Map<number, string>();
        const instances = new Map<string, string>();
        for (const a of parsed) {
            const s = a.subject, key = JSON.stringify(s), scope = JSON.stringify([s.familyRef, s.personRef, s.serviceRef, s.product]);
            if (scopes.has(scope))
                throw Error('DSH_MODEL_APPROVAL_INVALID');
            scopes.add(scope);
            for (const [map, id] of [[agents, s.agentRef], [instances, s.instanceRef]] as const) {
                if (map.has(id) && map.get(id) !== key)
                    throw Error('DSH_MODEL_APPROVAL_INVALID');
                map.set(id, key);
            }
            for (const port of [s.nativePort, s.proxyPort]) {
                if (ports.has(port) && ports.get(port) !== key)
                    throw Error('DSH_MODEL_APPROVAL_INVALID');
                ports.set(port, key);
            }
        }
        this.approvals = parsed;
        // Removing/changing approval irrevocably invalidates existing capabilities.
        for (const [hash, r] of this.records)
            if (!parsed.some(a => same(a, r.approval)))
                this.records.delete(hash);
    }
    resolve(subject: AuthorityScope, providerProfileRef: string) {
        this.refresh();
        const a = this.approvals.find(a => a.providerProfileRef === providerProfileRef && (['familyRef', 'personRef', 'serviceRef', 'product', 'agentRef'] as const).every(k => a.subject[k] === subject[k]));
        if (!a)
            throw Error('DSH_MODEL_AUTHORIZATION_UNCONFIGURED');
        return structuredClone(a);
    }
    issue(input: IssueInput): DshInvocationProof {
        const subject = dshAuthoritySubjectSchema.parse(input.subject), query = querySchema.parse({ invocationRef: input.invocationRef, requestSha256: input.requestSha256 });
        const approval = this.resolve(subject, input.providerProfileRef);
        if (!same(subject, approval.subject))
            denied();
        input.checkCurrent();
        const now = this.now(), expiry = Date.parse(input.expiresAt);
        if (!Number.isFinite(expiry) || expiry <= now)
            denied();
        for (const [k, r] of this.records)
            if (Date.parse(r.expiresAt) <= now)
                this.records.delete(k);
        if (this.records.size >= 1024)
            denied();
        const expiresAt = new Date(Math.min(expiry, now + 60000)).toISOString();
        const token = randomBytes(32).toString('base64url');
        this.records.set(tokenHash(token), { subject, approval, ...query, expiresAt, checkCurrent: input.checkCurrent });
        return { token, ...query, expiresAt };
    }
    verify(token: string, query: unknown): {authorized: true; subject: DshAuthoritySubject; invocationRef: string; version: number; expiresAt: string; routeRef: string; credentialRef: string; model: string; billingRef: string} {
        this.refresh();
        if (!/^[A-Za-z0-9_-]{43}$/.test(token))
            denied();
        const parsed = querySchema.safeParse(query);
        if (!parsed.success)
            denied();
        const hash = tokenHash(token), r = this.records.get(hash);
        if (!r)
            denied();
        try {
            if (r.invocationRef !== parsed.data.invocationRef || r.requestSha256 !== parsed.data.requestSha256 || Date.parse(r.expiresAt) <= this.now())
                denied();
            r.checkCurrent();
            if (!this.approvals.some(a => same(a, r.approval)) || Date.parse(r.expiresAt) <= this.now())
                denied();
            return { authorized: true, subject: structuredClone(r.subject), invocationRef: r.invocationRef, version: r.approval.version, expiresAt: r.expiresAt, routeRef: r.approval.routeRef, credentialRef: r.approval.credentialRef, model: r.approval.model, billingRef: r.approval.billingRef };
        }
        catch {
            this.records.delete(hash);
            denied();
        }
    }
    revoke(token: string) { this.records.delete(tokenHash(token)); }
    close() { this.records.clear(); }
}
