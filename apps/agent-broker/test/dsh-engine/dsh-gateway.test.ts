import { describe, expect, it } from 'vitest';
import { DshGateway } from '../../src/dsh-engine/dsh-gateway.js';
describe('DSH rc.3 gateway unary transport', () => {
    it('uses the published connection envelope and exact named request arguments', async () => {
        let sent: Record<string, unknown> | undefined;
        const gateway = new DshGateway({ endpoint: 'http://127.0.0.1:32100', cookie: 'dsh-auth-test=secret', fetcher: async (url, init) => {
                expect(String(url)).toBe('http://127.0.0.1:32100/api/session/list');
                expect(new Headers(init?.headers).get('cookie')).toBe('dsh-auth-test=secret');
                sent = JSON.parse(String(init?.body));
                return Response.json({ type: 'server-response', rpcId: sent?.rpcId, result: { ok: true, value: { items: [] } } });
            } });
        expect(await gateway.call('session/list', { _request: {} })).toEqual({ items: [] });
        expect(sent).toMatchObject({ type: 'client-request', method: 'session/list', payload: { args: { _request: {} } } });
    });
    it('rejects mismatched correlation and malformed response', async () => {
        const gateway = new DshGateway({ endpoint: 'http://127.0.0.1:32100', cookie: 'x=y', fetcher: async () => Response.json({ type: 'server-response', rpcId: 'wrong', result: { ok: true, value: { accepted: true } } }) });
        await expect(gateway.call('session/prompt', { request: {} })).rejects.toThrow('Invalid DSH response');
    });
    it('does not retry accepted or failed requests and classifies transport ambiguity', async () => {
        let calls = 0;
        const gateway = new DshGateway({ endpoint: 'http://127.0.0.1:32100', cookie: 'x=y', fetcher: async () => { calls++; throw new Error('network'); } });
        await expect(gateway.call('session/prompt', { request: {} })).rejects.toMatchObject({ code: 'runtime_unavailable', operationEffect: 'unknown' });
        expect(calls).toBe(1);
    });
    it('rejects remote URLs and endpoint traversal', async () => {
        expect(() => new DshGateway({ endpoint: 'https://example.com', cookie: 'x=y' })).toThrow();
        const gateway = new DshGateway({ endpoint: 'http://127.0.0.1:32100', cookie: 'x=y' });
        await expect(gateway.call('../admin', {})).rejects.toThrow();
    });
    it('preserves explicit upstream failure without leaking raw error details', async () => {
        const gateway = new DshGateway({ endpoint: 'http://127.0.0.1:32100', cookie: 'x=y', fetcher: async (_url, init) => {
                const request = JSON.parse(String(init?.body));
                return Response.json({ type: 'server-response', rpcId: request.rpcId, result: { ok: false, error: { code: 'session/not-found', message: 'private-path', details: { secret: 's' } } } });
            } });
        await expect(gateway.call('session/state', { request: { sessionId: 'missing' } })).rejects.toMatchObject({ code: 'session_not_found', message: 'DSH request failed (session/not-found)' });
    });
});
it('retains bounded deadline when an external signal is supplied', async () => {
    const gateway = new DshGateway({ endpoint: 'http://127.0.0.1:32100', cookie: 'x=y', requestTimeoutMs: 10, fetcher: async (_url, init) => {
            await new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
            return Response.json({});
        } });
    await expect(gateway.call('session/state', { request: {} }, new AbortController().signal)).rejects.toMatchObject({ code: 'runtime_unavailable' });
}, 1000);
