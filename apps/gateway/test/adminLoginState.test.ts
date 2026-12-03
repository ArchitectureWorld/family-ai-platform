import {expect,it} from 'vitest';
import {adminLoginState} from '../admin-public/admin-login.js';
it('shows login only for missing or expired authentication',()=>{
 expect(adminLoginState({status:401})).toBe('login');
 expect(adminLoginState({status:403})).toBe('forbidden');
 expect(adminLoginState({status:500})).toBe('retry');
 expect(adminLoginState(new TypeError('network'))).toBe('retry');
});
