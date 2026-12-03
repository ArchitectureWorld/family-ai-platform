import {userInfo} from 'node:os';
import {join} from 'node:path';
// Fixed existing service source under the operating-system account's home.
// userInfo deliberately ignores caller-controlled HOME/config/browser values.
export const APPROVED_SERVICE_SOURCE=join(userInfo().homedir,'.hermes','.env');
