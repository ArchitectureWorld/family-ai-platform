import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { canvasProcessSnapshotSchema } from '../packages/contracts/dist/processSource.js';
await writeFile(new URL('../packages/contracts/schemas/process-source-v1.schema.json', import.meta.url), JSON.stringify(z.toJSONSchema(canvasProcessSnapshotSchema), null, 2) + '\n');

import { reviewCommandSchema, processScopeAuthorizationSchema } from '../packages/contracts/dist/reviewCommand.js';
for (const [name, schema] of [['review-command-v1', reviewCommandSchema], ['process-scope-v1', processScopeAuthorizationSchema]]) {
  await writeFile(new URL(`../packages/contracts/schemas/${name}.schema.json`, import.meta.url), JSON.stringify(z.toJSONSchema(schema), null, 2) + '\n');
}

import { canvasProcessScanPageSchema, canvasProcessScanProgressSchema, canvasProcessScanCompleteReceiptSchema, canvasProcessScanReceiptSchema } from '../packages/contracts/dist/processScan.js';
for (const [name, schema] of [['process-scan-page-v1', canvasProcessScanPageSchema], ['process-scan-progress-v1', canvasProcessScanProgressSchema], ['process-scan-complete-receipt-v1', canvasProcessScanCompleteReceiptSchema], ['process-scan-receipt-v1', canvasProcessScanReceiptSchema]]) {
  await writeFile(new URL(`../packages/contracts/schemas/${name}.schema.json`, import.meta.url), JSON.stringify(z.toJSONSchema(schema), null, 2) + '\n');
}
