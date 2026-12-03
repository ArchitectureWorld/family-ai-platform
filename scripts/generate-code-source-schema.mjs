import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { codePrepareRequestSchema, codePreparedArtifactSchema, codePublishRequestSchema, codeImportReceiptSchema, codeEvidenceRequestSchema,codeEvidenceResponseSchema } from '../packages/contracts/dist/codeSource.js';
for (const [name,schema] of [['code-prepare-request-v1',codePrepareRequestSchema],['code-prepared-artifact-v1',codePreparedArtifactSchema],['code-publish-request-v1',codePublishRequestSchema],['code-import-receipt-v1',codeImportReceiptSchema],['code-evidence-request-v1',codeEvidenceRequestSchema],['code-evidence-response-v1',codeEvidenceResponseSchema]]) {
  await writeFile(new URL(`../packages/contracts/schemas/${name}.schema.json`,import.meta.url),JSON.stringify(z.toJSONSchema(schema),null,2)+'\n');
}
