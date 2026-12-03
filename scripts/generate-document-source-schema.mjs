import {writeFile} from 'node:fs/promises';
import {z} from 'zod';
import * as contracts from '../packages/contracts/dist/documentSource.js';
for(const [name,schema] of [
 ['document-source-export-request-v1',contracts.documentSourceExportRequestSchema],
 ['document-source-import-request-v1',contracts.documentSourceImportRequestSchema],
 ['document-source-snapshot-v1',contracts.documentSourceSnapshotSchema],
 ['document-source-import-receipt-v1',contracts.documentSourceImportReceiptSchema],
 ['document-source-evidence-request-v1',contracts.documentSourceEvidenceRequestSchema],
 ['document-source-evidence-response-v1',contracts.documentSourceEvidenceResponseSchema]
])await writeFile(new URL(`../packages/contracts/schemas/${name}.schema.json`,import.meta.url),JSON.stringify(z.toJSONSchema(schema),null,2)+'\n');
