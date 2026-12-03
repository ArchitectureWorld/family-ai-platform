import { createServer, type Server } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { HttpCanvasWorkflowClient } from '../src/workExecutionLinks.js';

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve())))); });
async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
it.each([307, 308])('does not forward Work or authorization via HTTP %s redirects', async status => {
  let leakedRequests = 0;
  const destination = await listen(createServer((_request, response) => { leakedRequests++; response.end('{}'); }));
  const origin = await listen(createServer((_request, response) => { response.writeHead(status, { Location: destination }); response.end(); }));
  const client = new HttpCanvasWorkflowClient(origin);
  const actor = {} as Parameters<typeof client.revokeFamilyWorkflow>[0]['actor'];
  await expect(client.createFamilyWorkflow({ actor, work: {} as Parameters<typeof client.createFamilyWorkflow>[0]['work'], authorizationRef: 'work-authorization:' + 'a'.repeat(64) })).rejects.toMatchObject({ code: 'CANVAS_INTEGRATION_UNAVAILABLE' });
  await expect(client.revokeFamilyWorkflow({ actor, workflowId: 'fixture-workflow', authorizationRef: 'work-authorization:' + 'a'.repeat(64) })).rejects.toMatchObject({ code: 'CANVAS_INTEGRATION_UNAVAILABLE' });
  expect(leakedRequests).toBe(0);
});
