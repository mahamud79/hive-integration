import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueueScheduler, QueueAuthorizationDeferred } from '../src/queue-scheduler.js';

function fixture(drain = async () => 0, options = {}) {
  let time = 0, seq = 0;
  const pending = new Map(), calls = [], errors = [];
  const scheduler = createQueueScheduler({
    now: () => time,
    timers: { setTimeout(fn, delay) { const id = ++seq; pending.set(id, { fn, at: time + delay }); return id; },
      clearTimeout(id) { pending.delete(id); } },
    drain: args => { calls.push({ at: time, ...args }); return drain(args); },
    onError: delay => errors.push(delay), ...options
  });
  const next = () => Math.min(...Array.from(pending.values(), p => p.at));
  async function advance() {
    assert.equal(pending.size, 1);
    const [id, task] = [...pending.entries()][0];
    pending.delete(id); time = task.at; await task.fn();
  }
  return { scheduler, pending, calls, errors, next, advance, time: () => time };
}

test('empty queue backs off and independently schedules recovery', async () => {
  const f = fixture();
  while (f.next() <= 181000) await f.advance();
  assert.deepEqual(f.calls.slice(0, 6).map(c => c.at), [1000, 3000, 7000, 15000, 31000, 61000]);
  assert.deepEqual(f.calls.filter(c => c.recover).map(c => c.at), [1000, 61000, 121000, 181000]);
  assert.equal(f.next(), 241000);
});
test('successful enqueue hint wakes idle scheduler immediately and coalesces', async () => {
  const f = fixture(); await f.advance(); await f.advance();
  f.scheduler.wake(); f.scheduler.wake(); assert.equal(f.pending.size, 1);
  assert.equal(f.next(), f.time()); await f.advance();
  assert.equal(f.calls.at(-1).recover, false);
  assert.equal(f.next(), f.time() + 2000);
});
test('active queue keeps minimum cadence', async () => {
  const f = fixture(async () => 5); await f.advance(); await f.advance();
  assert.deepEqual(f.calls.map(c => c.at), [1000, 2000]);
  assert.equal(f.next(), 3000);
});
test('wake during async drain is retained without overlap', async () => {
  let finish;
  const f = fixture(() => new Promise(resolve => { finish = resolve; }));
  const inFlight = f.advance(); f.scheduler.wake(); f.scheduler.wake();
  assert.equal(f.pending.size, 0); assert.equal(f.calls.length, 1);
  finish(0); await inFlight; assert.equal(f.next(), f.time());
  const next = f.advance(); finish(0); await next; assert.equal(f.calls.length, 2);
});
test('error backoff is bounded and wake does not bypass cooldown', async () => {
  const f = fixture(async () => { throw new Error('synthetic error'); });
  for (let i = 0; i < 8; i++) {
    await f.advance(); const before = f.next(); f.scheduler.wake(); assert.equal(f.next(), before);
  }
  assert.deepEqual(f.errors, [5000,10000,20000,40000,80000,120000,120000,120000]);
  assert.ok(f.calls.every(c => c.recover));
});
test('successful retry clears error cooldown and resets cadence', async () => {
  let attempt = 0;
  const f = fixture(async () => { if (++attempt < 3) throw new Error('synthetic'); return 0; });
  await f.advance(); await f.advance(); await f.advance();
  assert.equal(f.next(), f.time() + 2000); f.scheduler.wake(); assert.equal(f.next(), f.time());
});
test('stop cancels a pending timer', async () => {
  const f = fixture(); f.scheduler.stop(); f.scheduler.wake(); assert.equal(f.pending.size, 0);
});
test('stop during in-flight drain prevents reschedule', async () => {
  let finish; const f = fixture(() => new Promise(resolve => { finish = resolve; }));
  const task = f.advance(); f.scheduler.stop(); finish(0); await task; assert.equal(f.pending.size, 0);
});
test('invalid configuration fails before scheduling', () => {
  assert.throws(() => fixture(async () => 0, { minMs: 0 }), /Invalid/);
  assert.throws(() => fixture(async () => 0, { idleMaxMs: 10 }), /Invalid/);
});
test('invalid drain count follows error path', async () => {
  const f = fixture(async () => -1); await f.advance(); assert.deepEqual(f.errors, [5000]);
});
test('throwing diagnostic callback does not stop future attempts', async () => {
  const f = fixture(async () => { throw new Error('synthetic'); }, { onError() { throw new Error('logger'); } });
  await f.advance(); assert.equal(f.next(), 6000);
});
test('steady idle benchmark over 30 virtual days', async () => {
  const f = fixture();
  const horizon = 30 * 86400 * 1000;
  while (f.next() <= horizon) await f.advance();
  const claims = f.calls.length, recoveries = f.calls.filter(c => c.recover).length;
  const previousRequests = 2 * horizon / 1000, requests = claims + recoveries;
  const reduction = 1 - requests / previousRequests;
  assert.ok(reduction > 0.98);
  console.log(JSON.stringify({ virtualDays: 30, claims, recoveries, requests, previousRequests, reduction }));
});
test('continuous work does not starve periodic recovery', async () => {
  const f = fixture(async () => 5);
  while (f.next() <= 121000) await f.advance();
  assert.deepEqual(f.calls.filter(c => c.recover).map(c => c.at), [1000, 61000, 121000]);
});

test("authorization cooldown blocks wakeups and clears after success",async()=>{let attempt=0;const diagnostics=[];const f=fixture(async()=>{if(++attempt===1)throw new QueueAuthorizationDeferred();return 0;},{onError:(delay,reason)=>diagnostics.push({delay,reason})});await f.advance();assert.equal(f.next(),61500);f.scheduler.wake();f.scheduler.wake();assert.equal(f.next(),61500);assert.deepEqual(diagnostics,[{delay:60500,reason:"authorization"}]);await f.advance();assert.equal(f.calls.length,2);f.scheduler.wake();assert.equal(f.next(),f.time());});
test("storage error after authorization cooldown starts normal backoff",async()=>{let attempt=0;const f=fixture(async()=>{if(++attempt===1)throw new QueueAuthorizationDeferred();throw Error("fixture storage failure");});await f.advance();await f.advance();assert.equal(f.next(),f.time()+5000);assert.deepEqual(f.errors,[60500,5000]);f.scheduler.wake();assert.equal(f.next(),f.time()+5000);});
