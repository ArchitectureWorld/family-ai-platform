// Explicitly reconstructed from retained 153266f JS and declarations; not original source.
import type {FastifyInstance} from 'fastify';
import type {EntrySessionAuthenticator} from './entrySessionAuth.js';
import { requireEntryRequest } from './entrySessionAuth.js';
import { DshCentralModels, DSH_CENTRAL_SOURCE } from './dshCentralModels.js';
import { GatewayDomainError } from './service.js';
export function registerDshCentralModelsRoutes(app:FastifyInstance, input:{entryAuthenticator:EntrySessionAuthenticator;store?:DshCentralModels}) {
    const unavailable = () => new GatewayDomainError('DSH_MODELS_UNAVAILABLE', 503, 'availability', false, '中央模型配置暂不可用，请检查服务配置。');
    app.get('/api/v1/admin/dsh-model-config', async (request, reply) => { reply.header('Cache-Control', 'no-store'); const ctx = requireEntryRequest(request, input.entryAuthenticator, 'family_admin'); if (!input.store)
        return { configured: false, revision: 0, enabled: false, source: DSH_CENTRAL_SOURCE, members: [], limitations: ['尚未配置中央 DSH 线路。'] }; try {
        return input.store.view(ctx.family.familyRef);
    }
    catch (e) {
        if (e instanceof GatewayDomainError)
            throw e;
        throw unavailable();
    } });
    app.put('/api/v1/admin/dsh-model-config', async (request, reply) => { reply.header('Cache-Control', 'no-store'); const ctx = requireEntryRequest(request, input.entryAuthenticator, 'family_admin'); if (!input.store)
        throw unavailable(); try {
        return input.store.update(ctx.family.familyRef, request.body);
    }
    catch (e) {
        if (e instanceof GatewayDomainError)
            throw e;
        throw unavailable();
    } });
}
