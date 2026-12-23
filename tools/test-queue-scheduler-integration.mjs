import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueueWorker } from '../src/queue.js';

function fixture() {
  const calls = [];
  const worker = createQueueWorker({
    store: { async recoverExpired() { calls.push('recover'); return 0; }, async claim() { calls.push('claim'); return null; } },
    redis: async () => { throw new Error('Unexpected cache request'); },
    pushEvents: async () => { throw new Error('Unexpected event delivery'); },
    pushOrders: async () => { throw new Error('Unexpected order delivery'); }
  });
  return { worker, calls };
}
test('legacy drain default preserves recovery and claim', async () => {
  const { worker, calls } = fixture(); assert.equal(await worker.drainOnce(), 0);
  assert.deepEqual(calls, ['recover', 'claim']);
});
test('scheduled drain can skip recovery without skipping claim', async () => {
  const { worker, calls } = fixture(); assert.equal(await worker.drainOnce({ recover: false }), 0);
  assert.deepEqual(calls, ['claim']);
  assert.equal(await worker.drainOnce({ recover: true }), 0);
  assert.deepEqual(calls, ['claim', 'recover', 'claim']);
});

import { AuthorizationUnavailableError } from "../src/hive.js";
import { QueueAuthorizationDeferred } from "../src/queue-scheduler.js";
function authFixture(){let claims=0;const transitions=[];const job={id:"fixture-job",kind:"event",data:{event_id:"fixture-event"},attempts:7,queued_at:"2026-01-01T00:00:00Z"};const worker=createQueueWorker({store:{claim:async()=>{claims++;return {raw:JSON.stringify(job)};},renew:async()=>true,retry:async(c,j,d)=>{transitions.push({job:j,delay:d});return true;}},redis:async()=>({result:null}),pushEvents:async()=>{throw new AuthorizationUnavailableError();},pushOrders:async()=>{throw Error("Unexpected fixture order");},batchSize:5,random:()=>0,logger:{log(){},warn(){}},timers:{setInterval:()=>null,clearInterval(){}}});return {worker,job,transitions,claims:()=>claims};}
test("authorization deferral stops remaining batch without consuming attempts",async()=>{const f=authFixture();assert.equal(await f.worker.drainOnce({recover:false}),1);assert.equal(f.claims(),1);assert.deepEqual(f.transitions,[{job:f.job,delay:60000}]);});
test("scheduled authorization deferral signals cooldown after preserving job",async()=>{const f=authFixture();await assert.rejects(f.worker.drainOnce({recover:false,authorizationBackoff:true}),QueueAuthorizationDeferred);assert.equal(f.claims(),1);assert.deepEqual(f.transitions,[{job:f.job,delay:60000}]);});
