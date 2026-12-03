// Reconstructed TypeScript from retained 153266f runtime JS and declarations.
// Not the original source; runtime statements intentionally preserved.
import { DSH_CENTRAL_SOURCE } from './dshCentralModels.js';
import fastify from 'fastify';
import { lstat, realpath, chmod } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DshInvocationAuthority } from './dshInvocationAuthority.js';
/** Separate private listener. Never register this endpoint on the public app. */
export function buildDshAuthorityVerifier(authority: DshInvocationAuthority) {
    const app = fastify({ logger: false, bodyLimit: 1024, requestTimeout: 2000, connectionTimeout: 2000, keepAliveTimeout: 1000, forceCloseConnections: true });
    for (const endpoint of ['/internal/dsh-invocation/verify', '/internal/dsh-invocation/registry'])
        app.post(endpoint, async (request, reply) => {
            reply.header('cache-control', 'no-store');
            try {
                const values = request.raw.rawHeaders.filter((_, i) => i % 2 === 0 && request.raw.rawHeaders[i]!.toLowerCase() === 'authorization');
                const header = request.headers.authorization;
                if (values.length !== 1 || typeof header !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(header))
                    throw new Error();
                const verified = authority.verify(header.slice(7), request.body);
                if (endpoint.endsWith('/verify'))
                    return verified;
                const fixed = DSH_CENTRAL_SOURCE;
                if (verified.routeRef !== fixed.routeRef || verified.credentialRef !== fixed.credentialRef || verified.model !== fixed.model || verified.billingRef !== fixed.billingRef)
                    throw Error('DSH_CENTRAL_REGISTRY_DENIED');
                const { subject, version, routeRef, credentialRef, model, billingRef } = verified;
                return { version, assignment: { subject, routeRef, credentialRef }, routes: [{ routeRef, provider: fixed.provider, protocol: fixed.protocol, endpoint: fixed.endpoint, model, billingRef, subjects: [subject] }], credentials: [{ credentialRef, routeRef, subjects: [subject], adapterRef: 'adapter:existing-sensenova-service' }] };
            }
            catch {
                return reply.code(403).send({ error: 'DSH_INVOCATION_AUTHORITY_DENIED' });
            }
        });
    app.setErrorHandler((_error, _request, reply) => reply.code(400).send({ error: 'DSH_INVOCATION_AUTHORITY_INVALID' }));
    return app;
}
export async function startDshAuthorityVerifier(authority: DshInvocationAuthority, socketPath: string) {
    if (!isAbsolute(socketPath) || resolve(socketPath) !== socketPath || Buffer.byteLength(socketPath) > 100)
        throw Error('DSH_AUTHORITY_SOCKET_INVALID');
    const parent = dirname(socketPath), uid = process.getuid?.();
    if (uid === undefined || await realpath(parent) !== parent)
        throw Error('DSH_AUTHORITY_SOCKET_INVALID');
    const directory = await lstat(parent);
    if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== uid || (directory.mode & 0o777) !== 0o700)
        throw Error('DSH_AUTHORITY_SOCKET_INVALID');
    // Root/current-user owned ancestors only. Root-owned sticky /tmp is the
    // sole writable-ancestor exception; its children cannot be renamed by peers.
    for (let ancestor = dirname(parent);; ancestor = dirname(ancestor)) {
        const st = await lstat(ancestor);
        const stickyTmp = ancestor === '/tmp' && st.uid === 0 && (st.mode & 0o1000) !== 0;
        if (!st.isDirectory() || st.isSymbolicLink() || (st.uid !== 0 && st.uid !== uid) || ((st.mode & 0o022) !== 0 && !stickyTmp))
            throw Error('DSH_AUTHORITY_SOCKET_INVALID');
        if (ancestor === '/')
            break;
    }
    // Existing socket/lock is never removed or taken over, including after crash.
    try {
        await lstat(socketPath);
        throw Error('DSH_AUTHORITY_SOCKET_EXISTS');
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            throw error;
    }
    const app = buildDshAuthorityVerifier(authority);
    try {
        await app.listen({ path: socketPath });
        await chmod(socketPath, 0o600);
        return app;
    }
    catch {
        await app.close();
        throw Error('DSH_AUTHORITY_SOCKET_START_FAILED');
    }
}
