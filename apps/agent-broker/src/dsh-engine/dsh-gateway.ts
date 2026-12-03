import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { RuntimeAdapterError, type RuntimeErrorCode } from './contract.js';
interface DshGatewayOptions {
    endpoint: string;
    /** Private server-side DSH browser-session cookie. Never forward to Canvas clients. */
    cookie: string;
    fetcher?: typeof fetch;
    requestTimeoutMs?: number;
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Release-pinned rc.3 Connection unary transport. No retries of potentially applied operations. */
export class DshGateway {
    private readonly endpoint: URL;
    constructor(private readonly options: DshGatewayOptions) {
        this.endpoint = new URL(options.endpoint);
        if (this.endpoint.protocol !== 'http:' || this.endpoint.hostname !== '127.0.0.1'
            || !this.endpoint.port || this.endpoint.pathname !== '/' || this.endpoint.search
            || this.endpoint.hash || this.endpoint.username || this.endpoint.password || !options.cookie) {
            throw new Error('DSH must use a registered authenticated loopback endpoint');
        }
    }
    /** Stream termination is only subscription termination, never Agent completion. */
    async *stream(method: string, args: Record<string, unknown>, signal?: AbortSignal): AsyncIterable<unknown> {
        if (!/^session\/(follow|observeState|observeEvent)$/.test(method))
            throw new Error('Invalid DSH stream');
        signal?.throwIfAborted();
        const url = new URL('/api/remote.mux', this.endpoint);
        url.protocol = 'ws:';
        const streamId = randomUUID();
        const socket = new WebSocket(url, { headers: { cookie: this.options.cookie },
            handshakeTimeout: 10000, maxPayload: 1024 * 1024, followRedirects: false });
        const queue: Array<{
            value: unknown;
            bytes: number;
        }> = [];
        let bytes = 0;
        let ended = false;
        let failure: Error | undefined;
        let wake: (() => void) | undefined;
        const fail = (error: Error) => { failure ??= error; wake?.(); };
        const abort = () => fail(new RuntimeAdapterError('runtime_unavailable', 'DSH subscription interrupted; Agent may still be running', false, 'unknown'));
        signal?.addEventListener('abort', abort, { once: true });
        socket.on('error', () => fail(new RuntimeAdapterError('runtime_unavailable', 'DSH stream unavailable', true, 'unknown')));
        socket.on('close', () => {
            if (!ended)
                fail(new RuntimeAdapterError('runtime_unavailable', 'DSH stream disconnected; Agent may still be running', true, 'unknown'));
        });
        socket.once('open', () => {
            socket.send(JSON.stringify({ type: 'open', streamId, endpoint: method, payload: { args } }));
        });
        socket.on('message', (raw, binary) => {
            try {
                if (binary)
                    throw new Error('binary frame');
                const frame: unknown = JSON.parse(raw.toString());
                if (!object(frame) || frame.streamId !== streamId || ended)
                    throw new Error('invalid stream envelope');
                if (frame.type === 'item' && Object.hasOwn(frame, 'value')) {
                    const size = Buffer.byteLength(raw.toString());
                    if (bytes + size > 4 * 1024 * 1024 || queue.length >= 256)
                        throw new Error('stream queue overflow');
                    queue.push({ value: frame.value, bytes: size });
                    bytes += size;
                }
                else if (frame.type === 'end')
                    ended = true;
                else if (frame.type === 'error')
                    fail(new RuntimeAdapterError('protocol_error', 'DSH stream rejected', false, 'unknown'));
                else
                    throw new Error('unknown stream frame');
                wake?.();
            }
            catch {
                fail(new RuntimeAdapterError('protocol_error', 'Invalid DSH stream frame', false, 'unknown'));
            }
        });
        try {
            while (true) {
                if (failure)
                    throw failure;
                const next = queue.shift();
                if (next) {
                    bytes -= next.bytes;
                    yield next.value;
                    continue;
                }
                if (ended)
                    return;
                await new Promise<void>(resolve => { wake = resolve; });
                wake = undefined;
            }
        }
        finally {
            signal?.removeEventListener('abort', abort);
            if (socket.readyState === WebSocket.OPEN) {
                if (!ended)
                    socket.send(JSON.stringify({ type: 'cancel', streamId }));
                socket.close();
                const cleanup = setTimeout(() => socket.terminate(), 1000);
                cleanup.unref();
                socket.once('close', () => clearTimeout(cleanup));
            }
            else
                socket.terminate();
        }
    }
    async call(method: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
        if (!/^session\/[A-Za-z][A-Za-z0-9]*$/.test(method))
            throw new Error('Invalid DSH method');
        const rpcId = randomUUID();
        let response: Response;
        try {
            response = await (this.options.fetcher ?? fetch)(new URL(`/api/${method}`, this.endpoint), {
                method: 'POST', redirect: 'error', cache: 'no-store',
                headers: { 'content-type': 'application/json', cookie: this.options.cookie },
                body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
                signal: AbortSignal.any([AbortSignal.timeout(this.options.requestTimeoutMs ?? 35000), ...(signal ? [signal] : [])]),
            });
        }
        catch {
            throw new RuntimeAdapterError('runtime_unavailable', 'DSH transport unavailable; operation may have been applied', true, 'unknown');
        }
        if (!response.ok)
            throw new RuntimeAdapterError('runtime_unavailable', `DSH HTTP ${response.status}`, false, 'unknown');
        let body: unknown;
        try {
            body = await response.json();
        }
        catch {
            throw new RuntimeAdapterError('protocol_error', 'Invalid DSH response');
        }
        if (!object(body) || body.type !== 'server-response' || body.rpcId !== rpcId || !object(body.result)) {
            throw new RuntimeAdapterError('protocol_error', 'Invalid DSH response');
        }
        if (body.result.ok === true)
            return body.result.value;
        const error = body.result.error;
        if (body.result.ok !== false || !object(error) || typeof error.code !== 'string') {
            throw new RuntimeAdapterError('protocol_error', 'Invalid DSH response');
        }
        const code: RuntimeErrorCode = error.code === 'session/not-found' ? 'session_not_found'
            : error.code === 'remote-access/denied' ? 'session_ownership_mismatch' : 'protocol_error';
        // No private upstream messages, paths or error details cross the adapter boundary.
        const safeCode = /^[a-zA-Z0-9/_-]{1,100}$/.test(error.code) ? error.code : 'unknown';
        throw new RuntimeAdapterError(code, `DSH request failed (${safeCode})`, false, 'unknown');
    }
}
