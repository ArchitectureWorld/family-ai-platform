// Synthetic state only. Never authorizes or executes a production operation.
const digest=/^[a-f0-9]{64}$/;
const id=/^[a-z][a-z0-9-]{0,63}$/;
function fail(code){throw new Error(code);}
function shape(value,keys){if(value===null||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join('|')!==[...keys].sort().join('|'))fail('EVENT_INVALID');}
const transitions={
  planned:['stop-r1','r1-stopped'], 'r1-stopped':['snapshot-r1','r1-snapshotted'],
  'r1-snapshotted':['restore-r1','previous-running'], 'previous-running':['rehearse','rehearsed'],
  rehearsed:['stop-r2','r2-stopped'], 'r2-stopped':['snapshot-r2','r2-snapshotted'],
  'r2-snapshotted':['stage','staged'], staged:['exchange','exchanged'],
  exchanged:['start-validation','validated'], validated:['return-previous','restored']
};
export function reduceFixtureEvents(scope,events){
  if(scope!=='fixture')fail('FIXTURE_SCOPE_REQUIRED');
  if(!Array.isArray(events)||events.length>512)fail('EVENTS_INVALID');
  const state={phase:'planned',generation:0,pending:null,r1Snapshot:null,r2Snapshot:null,snapshotRollbackAllowed:true,next:'fixture:stop-r1',productionAuthorized:false};
  const used=new Set();
  for(const event of events){
    if(event?.kind==='data-change'){
      shape(event,['kind']);
      if(state.pending||!['previous-running','rehearsed'].includes(state.phase))fail('DATA_CHANGE_OUT_OF_ORDER');
      state.generation++; continue;
    }
    if(event?.kind==='intent'){
      shape(event,['kind','operation','operationId','inputs']);
      if(typeof event.operation!=='string'||typeof event.operationId!=='string'||!id.test(event.operationId))fail('EVENT_INVALID');
      if(!state.snapshotRollbackAllowed&&event.operation==='return-previous')fail('ROLLBACK_FORBIDDEN');
      if(state.pending)fail('INTENT_PENDING');
      if(used.has(event.operationId))fail('OPERATION_ID_REUSED');
      if(event.operation==='normal-boundary'){
        shape(event.inputs,[]);
        if(state.phase!=='validated')fail('OPERATION_OUT_OF_ORDER');
        state.snapshotRollbackAllowed=false;
      }else{
        if(transitions[state.phase]?.[0]!==event.operation)fail('OPERATION_OUT_OF_ORDER');
        shape(event.inputs,event.operation==='stage'?['snapshotDigest']:[]);
        if(event.operation==='stage'&&event.inputs.snapshotDigest!==state.r2Snapshot?.digest)fail('STAGE_SNAPSHOT_MISMATCH');
      }
      used.add(event.operationId);
      state.pending={operation:event.operation,operationId:event.operationId,inputs:{...event.inputs}};
    }else if(event?.kind==='receipt'){
      shape(event,['kind','operationId','result']);
      if(!state.pending||event.operationId!==state.pending.operationId)fail('RECEIPT_MISMATCH');
      const op=state.pending.operation;
      if(op==='normal-boundary')fail('NORMAL_EXECUTION_UNSUPPORTED');
      if(op==='snapshot-r1'||op==='snapshot-r2'){
        shape(event.result,['digest','generation']);
        if(typeof event.result.digest!=='string'||!digest.test(event.result.digest)||!Number.isSafeInteger(event.result.generation)||event.result.generation<0)fail('EVENT_INVALID');
        if(event.result.generation!==state.generation)fail('SNAPSHOT_GENERATION');
        if(op==='snapshot-r2'&&event.result.digest===state.r1Snapshot?.digest)fail('SNAPSHOT_NOT_FRESH');
        state[op==='snapshot-r1'?'r1Snapshot':'r2Snapshot']={...event.result};
      }else shape(event.result,[]);
      state.phase=transitions[state.phase][1];state.pending=null;
    }else fail('EVENT_INVALID');
  }
  state.next=state.pending?(state.pending.operation==='normal-boundary'?'blocked-normal-boundary':'observe-pending'):(transitions[state.phase]?'fixture:'+transitions[state.phase][0]:'done');
  return state;
}
