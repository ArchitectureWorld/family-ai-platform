import {writeFile} from 'node:fs/promises';
import {z} from 'zod';
import {whoReadCommandSchema,whoReadIntentRequestSchema,whoScopeAuthorizationSchema,scopedWhoGraphSliceSchema} from '../packages/contracts/dist/who.js';
for(const [name,schema] of [['who-read-command-v1',whoReadCommandSchema],['who-read-intent-v1',whoReadIntentRequestSchema],['who-scope-v1',whoScopeAuthorizationSchema],['scoped-who-graph-slice-v1',scopedWhoGraphSliceSchema]])await writeFile(new URL(`../packages/contracts/schemas/${name}.schema.json`,import.meta.url),JSON.stringify(z.toJSONSchema(schema),null,2)+'\n');
