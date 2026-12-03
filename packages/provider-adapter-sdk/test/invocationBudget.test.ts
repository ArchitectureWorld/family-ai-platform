import {describe,it,expect} from 'vitest';
import {CHAT_INVOCATION_TOTAL_MS,brokerExecutionBudget,invocationTraceId} from '../src/invocationBudget.js';
describe('shared invocation budget',()=>{
 it('preserves a 120 second total while reserving bounded cleanup and return time',()=>{expect(CHAT_INVOCATION_TOTAL_MS).toBe(120000);const b=brokerExecutionBudget(120000,250);expect(b).toEqual({executionMs:118000,terminationGraceMs:250,returnMarginMs:1750});});
 it('scales small synthetic budgets without extending the total',()=>{for(const total of [20,100,1000,2000,300000]){const b=brokerExecutionBudget(total,5000);expect(b.executionMs).toBeGreaterThan(0);expect(b.executionMs+b.terminationGraceMs+b.returnMarginMs).toBe(total);expect(b.returnMarginMs).toBeGreaterThan(0);expect(b.terminationGraceMs).toBeLessThanOrEqual(5000);}});
 it('uses the same opaque trace for the same invocation, never a raw ref',()=>{const id=invocationTraceId('invocation:private','correlation:private');expect(id).toMatch(/^trace:[a-f0-9]{32}$/);expect(id).not.toContain('private');expect(id).toBe(invocationTraceId('invocation:private','correlation:private'));expect(id).not.toBe(invocationTraceId('invocation:other','correlation:private'));});
});
