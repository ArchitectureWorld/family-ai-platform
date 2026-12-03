/** Reconstructed from verified deployed 153266f artifacts; not original source. */
export interface DshInvocationProof {token:string; invocationRef:string; requestSha256:string; expiresAt:string}
export function validateDshInvocationProof(value: unknown, invocationRef: string, requestSha256: string): DshInvocationProof {
    const p = value as DshInvocationProof;
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).sort().join() !== 'expiresAt,invocationRef,requestSha256,token' ||
        typeof p.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(p.token) || Buffer.from(p.token, 'base64url').length !== 32 || Buffer.from(p.token, 'base64url').toString('base64url') !== p.token ||
        p.invocationRef !== invocationRef || p.requestSha256 !== requestSha256 || typeof p.expiresAt !== 'string' || !Number.isFinite(Date.parse(p.expiresAt)) || Date.parse(p.expiresAt) <= Date.now())
        throw Error('DSH invocation proof denied');
    return Object.freeze({ ...p });
}
export function decodeDshInvocationProof(header: unknown, invocationRef: string, requestSha256: string): DshInvocationProof {
    if (typeof header !== 'string' || header.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(header) || Buffer.from(header, 'base64url').toString('base64url') !== header)
        throw Error('DSH invocation proof denied');
    let value: unknown;
    try {
        value = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
    }
    catch {
        throw Error('DSH invocation proof denied');
    }
    return validateDshInvocationProof(value, invocationRef, requestSha256);
}
