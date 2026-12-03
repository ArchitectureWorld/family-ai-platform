import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { scopedGraphSliceSchema, processImportReceiptSchema, reviewReceiptSchema } from '../packages/contracts/dist/graphSlice.js';
for (const [name,schema] of [['scoped-graph-slice-v1',scopedGraphSliceSchema],['process-import-receipt-v1',processImportReceiptSchema],['review-receipt-v1',reviewReceiptSchema]]) {
 await writeFile(new URL(`../packages/contracts/schemas/${name}.schema.json`,import.meta.url),JSON.stringify(z.toJSONSchema(schema),null,2)+'\n');
}
