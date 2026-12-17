import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueueStore, QUEUE_SCRIPTS } from '../src/queue-store.js';

// In-memory contract fake. EVAL operations here are synchronous and atomic by
// construction; this tests the JS interface/state model, not a real Lua engine.
function fixture() {
  let now = 1000;
  const sets = new Map(), lists = new Map(), commands = [];
  const zset = key => { if (!sets.has(key)) sets.set(key, new Map()); return sets.get(key); };
  const due = (set, limit) => [...set].filter(([, score]) => score <= now)
    .sort((a,b) => a[1]-b[1] || a[0].localeCompare(b[0])).slice(0,limit);
  const redis = async command => {
    commands.push(command);
    const [op, script, count, ...rest] = command;
    if (op === 'ZADD') {
      const [key, nx, score, raw] = command.slice(1);
      assert.equal(nx, 'NX');
      const z = zset(key);
      if (z.has(raw)) return {result:0};
      z.set(raw, Number(score)); return {result:1};
    }
    assert.equal(op, 'EVAL');
    const name = Object.keys(QUEUE_SCRIPTS).find(k => QUEUE_SCRIPTS[k] === script);
    assert.ok(name, 'unknown Lua script');
    const keys = rest.slice(0, Number(count)), args = rest.slice(Number(count));
    const p = zset(keys[0]), processing = zset(keys[1]);
    if (name === 'claim') {
      const row = due(p, 1)[0];
      if (!row) return {result:[]};
      const [raw] = row, receipt = args[0] + '|' + raw, exp = now + Number(args[1]);
      processing.set(receipt, exp); p.delete(raw);
      return {result:[receipt, raw, exp]};
    }
    if (name === 'recover') {
      const expired = due(processing, Number(args[0]));
      for (const [r] of expired) {
        const raw = r.slice(r.indexOf('|')+1);
        if (!p.has(raw)) p.set(raw, now);
        processing.delete(r);
      }
      return {result:expired.length};
    }
    const r = args[0];
    if (!processing.has(r) || processing.get(r) <= now) return {result:0};
    if (name === 'renew') processing.set(r, now + Number(args[1]));
    if (name === 'ack') processing.delete(r);
    if (name === 'retry') { p.set(args[1], now + Number(args[2])); processing.delete(r); }
    if (name === 'dead') {
      if (!lists.has(keys[2])) lists.set(keys[2], []);
      lists.get(keys[2]).push(args[1]); processing.delete(r);
    }
    return {result:1};
  };
  return { redis, sets, lists, commands, advance: ms => { now += ms; },
    now: () => now, make: () => createQueueStore({redis, leaseMs:100}) };
}
const job = (id = 'job-1') => ({id, kind:'order', data:{order:{order_id:'synthetic-1'}}, attempts:0});

test('uses existing pending and dead keys and a separate processing key', () => {
  const f = fixture();
  assert.deepEqual(f.make().keys, {pending:'hive_queue',processing:'hive_queue_processing',dead:'hive_queue_dead'});
  assert.equal(createQueueStore({redis:f.redis,queueKey:'test_only'}).keys.processing,'test_only_processing');
});
test('enqueues existing JSON format; exact duplicate enqueue is NX', async () => {
  const f=fixture(), s=f.make();
  await s.enqueue(job(),f.now()); await s.enqueue(job(),f.now()+10);
  assert.equal(f.sets.get(s.keys.pending).size,1);
  assert.equal(f.sets.get(s.keys.pending).get(JSON.stringify(job())),f.now());
  assert.equal(f.commands[0][0],'ZADD');
});
test('does not claim future jobs', async () => {
  const f=fixture(), s=f.make(); await s.enqueue(job(),f.now()+10);
  assert.equal(await s.claim(),null); f.advance(10);
  assert.deepEqual(JSON.parse((await s.claim()).raw),job());
});
test('two workers claim one pending member only once', async () => {
  const f=fixture(), a=f.make(), b=f.make(); await a.enqueue(job(),f.now());
  const results=await Promise.all([a.claim(),b.claim()]);
  assert.equal(results.filter(Boolean).length,1);
  assert.equal(f.sets.get(a.keys.pending).size,0);
  assert.equal(f.sets.get(a.keys.processing).size,1);
});
test('acknowledges a live receipt once', async () => {
  const f=fixture(), s=f.make(); await s.enqueue(job(),f.now()); const c=await s.claim();
  assert.equal(await s.ack(c),true); assert.equal(await s.ack(c),false);
  assert.equal(await s.recoverExpired(),0);
});
test('crash recovery preserves original payload and issues a different receipt', async () => {
  const f=fixture(), a=f.make(), b=f.make(); await a.enqueue(job(),f.now()); const c=await a.claim();
  f.advance(99); assert.equal(await b.recoverExpired(),0); f.advance(1);
  assert.equal(await b.recoverExpired(),1); const next=await b.claim();
  assert.equal(next.raw,c.raw); assert.notEqual(next.receipt,c.receipt);
  assert.equal(await a.ack(c),false); assert.equal(await b.ack(next),true);
});
test('expired owner cannot acknowledge, renew, retry or dead-letter', async () => {
  const f=fixture(), s=f.make(); await s.enqueue(job(),f.now()); const c=await s.claim(); f.advance(100);
  assert.equal(await s.ack(c),false); assert.equal(await s.renew(c),false);
  assert.equal(await s.retry(c,job(),10),false); assert.equal(await s.deadLetter(c,job()),false);
  assert.equal(await s.recoverExpired(),1);
});
test('renewal delays recovery', async () => {
  const f=fixture(), s=f.make(); await s.enqueue(job(),f.now()); const c=await s.claim();
  f.advance(60); assert.equal(await s.renew(c),true); f.advance(40);
  assert.equal(await s.recoverExpired(),0); f.advance(60); assert.equal(await s.recoverExpired(),1);
});
test('retry atomically moves the updated record back with a delay', async () => {
  const f=fixture(), s=f.make(); await s.enqueue(job(),f.now()); const c=await s.claim();
  const updated={...job(),attempts:1}; assert.equal(await s.retry(c,updated,50),true);
  assert.equal(await s.claim(),null); f.advance(50);
  assert.deepEqual(JSON.parse((await s.claim()).raw),updated);
});
test('dead-letter preserves pre-existing entries', async () => {
  const f=fixture(), s=f.make(); f.lists.set(s.keys.dead,['historical-record']);
  await s.enqueue(job(),f.now()); const c=await s.claim();
  const failed={...job(),last_error:'Synthetic error'};
  assert.equal(await s.deadLetter(c,failed),true); assert.equal(await s.deadLetter(c,failed),false);
  assert.deepEqual(f.lists.get(s.keys.dead),['historical-record',JSON.stringify(failed)]);
});
test('malformed member is retained for investigation', async () => {
  const f=fixture(), s=f.make(); f.sets.set(s.keys.pending,new Map([['not-json',f.now()]]));
  const c=await s.claim(); assert.equal(await s.quarantine(c),true);
  assert.equal(JSON.parse(f.lists.get(s.keys.dead)[0]).raw,'not-json');
});
test('cannot change job identity or use invalid delays', async () => {
  const f=fixture(), s=f.make(); await s.enqueue(job(),f.now()); const c=await s.claim();
  assert.throws(()=>s.retry(c,job('other'),5),/Cannot change job id/);
  assert.throws(()=>s.retry(c,job(),-1),/Invalid delayMs/);
});
test('bounded recovery leaves the remaining records recoverable', async () => {
  const f=fixture(), s=f.make(); await s.enqueue(job('a'),f.now()); await s.enqueue(job('b'),f.now());
  await s.claim(); await s.claim(); f.advance(100);
  assert.equal(await s.recoverExpired(1),1); assert.equal(await s.recoverExpired(1),1);
});
test('Redis error envelope fails without leaking raw response', async () => {
  const s=createQueueStore({redis:async()=>({error:'private payload'})});
  await assert.rejects(s.claim(),{message:'Queue store Redis command failed'});
});

test('adapter rejection is reported without leaking raw error', async () => {
  const s=createQueueStore({redis:async()=>{throw new Error('private payload');}});
  await assert.rejects(s.claim(),{message:'Queue store Redis command failed'});
});
