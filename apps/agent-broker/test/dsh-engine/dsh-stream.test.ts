import { it, expect } from 'vitest';
import { WebSocketServer } from 'ws';
import { once } from 'node:events';
import { DshGateway } from '../../src/dsh-engine/dsh-gateway.js';
it('streams actual mux frames with authenticated cookie and exact arguments', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (typeof address === 'string' || !address)
        throw new Error('address');
    server.on('connection', (socket, request) => {
        expect(request.headers.cookie).toBe('dsh-auth-test=private');
        socket.once('message', data => {
            const open = JSON.parse(data.toString());
            expect(open).toMatchObject({ type: 'open', endpoint: 'session/follow', payload: { args: { request: { sessionId: 's' } } } });
            socket.send(JSON.stringify({ type: 'item', streamId: open.streamId, value: { type: 'snapshot', cursor: 0 } }));
            socket.send(JSON.stringify({ type: 'item', streamId: open.streamId, value: { type: 'assistant-stream', frame: { type: 'chunk' } } }));
            socket.send(JSON.stringify({ type: 'end', streamId: open.streamId }));
        });
    });
    try {
        const gateway = new DshGateway({ endpoint: `http://127.0.0.1:${address.port}`, cookie: 'dsh-auth-test=private' });
        const frames = [];
        for await (const frame of gateway.stream('session/follow', { request: { sessionId: 's' } }))
            frames.push(frame);
        expect(frames).toHaveLength(2);
        expect(frames[0]).toEqual({ type: 'snapshot', cursor: 0 });
    }
    finally {
        server.close();
        for (const client of server.clients)
            client.terminate();
    }
});
it('socket loss is failure rather than a successful run terminal', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (typeof address === 'string' || !address)
        throw new Error('address');
    server.on('connection', socket => socket.once('message', () => socket.terminate()));
    try {
        const gateway = new DshGateway({ endpoint: `http://127.0.0.1:${address.port}`, cookie: 'a=b' });
        const collect = async () => { for await (const frame of gateway.stream('session/follow', { request: {} })) {
            void frame;
        } };
        await expect(collect()).rejects.toMatchObject({ code: 'runtime_unavailable' });
    }
    finally {
        server.close();
        for (const client of server.clients)
            client.terminate();
    }
});
