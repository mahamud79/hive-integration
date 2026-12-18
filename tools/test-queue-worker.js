import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueueStore, QUEUE_SCRIPTS } from '../src/queue-store.js';
import { createQueueWorker, retryDelay } from '../src/queue.js';

// In-memory contract fake. EVAL operations here are synchronous and atomic by
// construction; this tests the JS interface/state model, not a real Lua engine.
function fixture() {
  let now = 1000;
  const sets = new Map(), lists = new Map(), commands = [], caches = new Map();
  let fail = null;
  const zset = key => { if (!sets.has(key)) sets.set(key, new Map()); return sets.get(key); };
  const due = (set, limit) => [...set].filter(([, score]) => score <= now)
    .sort((a,b) => a[1]-b[1] || a[0].localeCompare(b[0])).slice(0,limit);
  const redis = async command => {
    commands.push(command);
    const [op, script, count, ...rest] = command;
    if (fail && fail(command)) throw new Error('synthetic sensitive diagnostic');
    if (op === 'GET') return {result:caches.get(script) ?? null};
    if (op === 'SET') { caches.set(script, count); return {result:'OK'}; }
    if (op === 'ZCARD') return {result:zset(script).size};
    if (op === 'LLEN') return {result:(lists.get(script) || []).length};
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
  return { redis, sets, lists, commands, caches, advance: ms => { now += ms; },
    now: () => now, make: () => createQueueStore({redis, leaseMs:300}), failWith: fn => { fail = fn; } };
}
const event = {event_id:'synthetic-event'};
const order = {order_id:'synthetic-order', event_id:event.event_id, status:'completed'};
const payload = {event,order};
const missingError = () => Object.assign(new Error('synthetic'), {status:422,response:{orders:{0:{event_id:["No event exists with event_id 'synthetic-event'"]}}}});
const failure = (status, retryAfter) => Object.assign(new Error('synthetic sensitive diagnostic'), {status,retryAfter});
function setup() {
  const f = fixture(), calls = [], logs = [], heartbeats = new Set();
  let seq = 0;
  const make = (options={}) => createQueueWorker({store:f.make(),redis:f.redis,leaseMs:300,
    now:f.now,random:()=>0,uuid:()=>`synthetic-job-${++seq}`,
    logger:{log:m=>logs.push(m),warn:m=>logs.push(m)},
    timers:{setInterval:fn=>{heartbeats.add(fn);return fn;},clearInterval:fn=>heartbeats.delete(fn)},
    pushEvents:async rows=>{calls.push(['event',rows]);return {status:202};},
    pushOrders:async rows=>{calls.push(['order',rows]);return {status:202};},...options});
  const pending = () => [...(f.sets.get('hive_queue') || [])].map(([raw,at])=>({job:JSON.parse(raw),at}));
  const dead = () => (f.lists.get('hive_queue_dead') || []).map(raw=>JSON.parse(raw));
  return {...f, calls, logs, heartbeats, makeWorker:make,pending,dead};
}

test('enqueue preserves payload and health exposes processing count',async()=>{
  const f=setup(), w=f.makeWorker(); const jobId=await w.enqueue('order',payload);
  assert.equal(f.pending()[0].job.id,jobId); assert.deepEqual(f.pending()[0].job.data,payload);
  assert.deepEqual(await w.queueDepth(),{pending:1,processing:0,dead:0});
  await f.make().claim(); assert.deepEqual(await w.queueDepth(),{pending:0,processing:1,dead:0});
});
test('event accepted then order accepted, claim acknowledged',async()=>{
  const f=setup(),w=f.makeWorker(); await w.enqueue('order',payload);
  assert.equal(await w.drainOnce(),1); assert.deepEqual(f.calls,[['event',[event]],['order',[order]]]);
  assert.deepEqual(await w.queueDepth(),{pending:0,processing:0,dead:0}); assert.equal(f.heartbeats.size,0);
});
test('event cache skips repeated event submission but not distinct order jobs',async()=>{
  const f=setup(),w=f.makeWorker(); await w.enqueue('event',event); await w.drainOnce();
  await w.enqueue('event',event); await w.enqueue('order',payload); await w.drainOnce();
  assert.deepEqual(f.calls,[['event',[event]],['order',[order]]]);
});
test('429 respects Retry-After and does not run before due time',async()=>{
  const f=setup(); let attempts=0;
  const w=f.makeWorker({pushOrders:async()=>{if (++attempts===1) throw failure(429,'7');}});
  await w.enqueue('order',payload); await w.drainOnce();
  assert.equal(f.pending()[0].at,f.now()+7000); assert.equal(f.pending()[0].job.attempts,1);
  f.advance(6999); assert.equal(await w.drainOnce(),0); f.advance(1); await w.drainOnce();
  assert.equal(attempts,2); assert.equal(f.pending().length,0); assert.equal(f.calls.length,1);
});
test('5xx and network errors use bounded exponential retry delay',async()=>{
  const f=setup(); const w=f.makeWorker({pushOrders:async()=>{throw failure(503);}});
  await w.enqueue('order',payload); await w.drainOnce(); assert.equal(f.pending()[0].at,f.now()+2000);
  assert.equal(retryDelay(new Error(),20,0,()=>0.9999),300499);
  assert.equal(retryDelay({retryAfter:'Thu, 01 Jan 1970 00:00:10 GMT'},1,1000,()=>0),9000);
});
test('retry exhaustion dead-letters atomically without touching older records',async()=>{
  const f=setup(),w=f.makeWorker({maxAttempts:2,pushOrders:async()=>{throw failure(503);}});
  f.lists.set('hive_queue_dead',[JSON.stringify({id:'historical'})]);
  await w.enqueue('order',payload); await w.drainOnce(); f.advance(2000); await w.drainOnce();
  assert.equal(f.dead()[0].id,'historical');assert.equal(f.dead()[1].attempts,2);
  assert.deepEqual(await w.queueDepth(),{pending:0,processing:0,dead:2});
});
test('permanent 422 validation error dead-letters immediately',async()=>{
  const f=setup(),w=f.makeWorker({pushOrders:async()=>{throw Object.assign(failure(422),{response:{orders:{0:{email:['invalid']}}}});}});
  await w.enqueue('order',payload); await w.drainOnce();
  assert.equal(f.dead()[0].attempts,1);assert.equal(f.pending().length,0);assert.equal(f.dead()[0].force_event,undefined);
});
test('first missing-event error waits and probes the order without resending event',async()=>{
  const f=setup();let n=0;const w=f.makeWorker({pushOrders:async()=>{if(++n===1)throw missingError();}});
  await w.enqueue('order',payload);await w.drainOnce();
  assert.equal(f.pending()[0].job.force_event,false);assert.equal(f.pending()[0].job.missing_event_retries,1);
  assert.equal(f.pending()[0].at,f.now()+60000);
  f.advance(59999);assert.equal(await w.drainOnce(),0);f.advance(1);
  f.caches.clear(); // a cache miss must not cause another event write during probe
  await w.drainOnce();assert.equal(f.calls.length,1);assert.equal(n,2);
  assert.deepEqual(await w.queueDepth(),{pending:0,processing:0,dead:0});
});
test('second missing-event error requests one repair and waits after its acceptance',async()=>{
  const f=setup();let n=0;const w=f.makeWorker({pushOrders:async()=>{if(++n<=2)throw missingError();}});
  await w.enqueue('order',payload);await w.drainOnce();f.advance(60000);await w.drainOnce();
  assert.equal(f.pending()[0].job.force_event,true);assert.equal(f.pending()[0].job.attempts,2);
  f.advance(60000);await w.drainOnce();assert.equal(n,2);assert.equal(f.calls.length,2);
  const row=f.pending()[0];assert.equal(row.job.event_reasserted,true);assert.equal(row.job.force_event,false);
  assert.equal(row.job.attempts,2);assert.equal(row.at,f.now()+60000);
  f.advance(59999);assert.equal(await w.drainOnce(),0);f.advance(1);await w.drainOnce();
  assert.equal(n,3);assert.equal(f.calls.length,2);assert.equal(f.pending().length,0);
});
test('persistent missing event exhausts attempts with only one accepted repair',async()=>{
  const f=setup();let n=0;const w=f.makeWorker({maxAttempts:4,pushOrders:async()=>{n++;throw missingError();}});
  await w.enqueue('order',payload);await w.drainOnce();
  for(let i=0;i<4;i++){f.advance(60000);await w.drainOnce();}
  assert.equal(n,4);assert.equal(f.calls.length,2);assert.equal(f.dead()[0].attempts,4);
  assert.equal(f.dead()[0].event_reasserted,true);assert.equal(f.dead()[0].force_event,false);
  assert.deepEqual(await w.queueDepth(),{pending:0,processing:0,dead:1});
});
test('legacy force_event job repairs and defers without changing attempt count',async()=>{
  const f=setup(),w=f.makeWorker();await f.make().enqueue({id:'legacy',kind:'order',data:payload,attempts:3,force_event:true},f.now());
  await w.drainOnce();assert.deepEqual(f.calls.map(c=>c[0]),['event']);
  assert.equal(f.pending()[0].job.attempts,3);assert.equal(f.pending()[0].job.event_reasserted,true);
  f.advance(60000);await f.makeWorker().drainOnce();assert.deepEqual(f.calls.map(c=>c[0]),['event','order']);
});
test('transient event repair failure retains repair flag and uses normal backoff',async()=>{
  const f=setup();let n=0;const w=f.makeWorker({pushEvents:async()=>{if(++n===1)throw failure(429,'9');}});
  await f.make().enqueue({id:'legacy',kind:'order',data:payload,attempts:2,force_event:true},f.now());
  await w.drainOnce();assert.equal(f.pending()[0].job.force_event,true);assert.equal(f.pending()[0].job.attempts,3);
  assert.equal(f.pending()[0].at,f.now()+9000);f.advance(9000);await w.drainOnce();
  assert.equal(f.pending()[0].job.event_reasserted,true);assert.equal(f.calls.length,0);
  f.advance(60000);await w.drainOnce();assert.deepEqual(f.calls.map(c=>c[0]),['order']);
});
test('failed repair phase transition leaves original claim recoverable',async()=>{
  const f=setup(),w=f.makeWorker();await f.make().enqueue({id:'legacy',kind:'order',data:payload,attempts:2,force_event:true},f.now());
  f.failWith(c=>c[0]==='EVAL'&&c[1]===QUEUE_SCRIPTS.retry);await w.drainOnce();
  assert.deepEqual(await w.queueDepth(),{pending:0,processing:1,dead:0});assert.equal(f.calls.length,1);
  f.failWith(null);f.advance(300);await f.makeWorker().drainOnce();
  assert.equal(f.calls.length,2);assert.equal(f.pending()[0].job.attempts,2);
  assert.equal(f.pending()[0].job.event_reasserted,true);
});
test('non-dependency errors after repair do not schedule a new repair',async()=>{
  const f=setup();let n=0;const w=f.makeWorker({pushOrders:async()=>{if(++n===1)throw failure(503);}});
  await f.make().enqueue({id:'legacy',kind:'order',data:payload,attempts:2,force_event:true},f.now());
  await w.drainOnce();f.advance(60000);await w.drainOnce();
  assert.equal(f.pending()[0].job.event_reasserted,true);assert.equal(f.pending()[0].job.force_event,false);
  f.caches.clear();f.advance(8000);await w.drainOnce();assert.equal(n,2);assert.equal(f.calls.length,1);
});
test('event endpoint error is not misclassified as missing order dependency',async()=>{
  const f=setup(),w=f.makeWorker({pushEvents:async()=>{throw missingError();}});
  await w.enqueue('order',payload);await w.drainOnce();assert.equal(f.dead().length,1);assert.equal(f.pending().length,0);assert.equal(f.calls.length,0);
});
test('failure after Hive acceptance leaves receipt recoverable; possible resubmission is explicit',async()=>{
  const f=setup(),w=f.makeWorker();await w.enqueue('order',payload);
  f.failWith(c=>c[0]==='EVAL'&&c[1]===QUEUE_SCRIPTS.ack);
  await w.drainOnce();assert.deepEqual(await w.queueDepth(),{pending:0,processing:1,dead:0});
  f.failWith(null);f.advance(300);await f.makeWorker().drainOnce();
  assert.deepEqual(f.calls.map(c=>c[0]),['event','order','order']);
  assert.deepEqual(await w.queueDepth(),{pending:0,processing:0,dead:0});
  assert.ok(f.logs.every(l=>!l.includes('sensitive')));
});
test('Redis cache failure does not consume Hive attempts',async()=>{
  const f=setup(),w=f.makeWorker();await w.enqueue('order',payload);
  f.failWith(c=>c[0]==='GET');await w.drainOnce();assert.equal(f.calls.length,0);
  f.failWith(null);f.advance(300);assert.equal(await f.make().recoverExpired(),1);
  assert.equal(f.pending()[0].job.attempts,0);
});
test('two workers cannot process the same live claim',async()=>{
  const f=setup(),a=f.makeWorker(),b=f.makeWorker();await a.enqueue('order',payload);
  await Promise.all([a.drainOnce(),b.drainOnce()]);assert.deepEqual(f.calls.map(c=>c[0]),['event','order']);
});
test('expired claim is recovered by a new worker after simulated crash',async()=>{
  const f=setup(),w=f.makeWorker();await w.enqueue('order',payload);const old=await f.make().claim();
  f.advance(300);await w.drainOnce();assert.equal(await f.make().ack(old),false);
  assert.deepEqual(f.calls.map(c=>c[0]),['event','order']);
});
test('lost lease after event response prevents subsequent order submission',async()=>{
  const f=setup();const w=f.makeWorker({pushEvents:async()=>{f.advance(301);}});
  await w.enqueue('order',payload);await w.drainOnce();assert.equal(f.calls.length,0);
  assert.deepEqual(await w.queueDepth(),{pending:0,processing:1,dead:0});
  await f.makeWorker().drainOnce();assert.deepEqual(f.calls.map(c=>c[0]),['event','order']);
});
test('heartbeat extends lease while Hive call is outstanding',async()=>{
  const f=setup();let signal,finish;const started=new Promise(r=>{signal=r;});const wait=new Promise(r=>{finish=r;});
  const w=f.makeWorker({pushEvents:async()=>{signal();await wait;}});await w.enqueue('order',payload);
  const drain=w.drainOnce();await started;f.advance(200);for(const fn of f.heartbeats)fn();
  await new Promise(r=>setImmediate(r));f.advance(150);
  assert.equal(await f.make().recoverExpired(),0);finish();await drain;
  assert.equal(f.heartbeats.size,0);assert.deepEqual(await w.queueDepth(),{pending:0,processing:0,dead:0});
});
test('malformed legacy member quarantined instead of silently discarded',async()=>{
  const f=setup(),w=f.makeWorker();f.sets.set('hive_queue',new Map([['not-json',f.now()]]));
  await w.drainOnce();assert.equal(f.dead()[0].raw,'not-json');assert.equal(f.calls.length,0);
});
test('same worker skips overlapping drain calls',async()=>{
  const f=setup(),w=f.makeWorker();await w.enqueue('order',payload);
  const counts=await Promise.all([w.drainOnce(),w.drainOnce()]);assert.deepEqual(counts,[1,0]);
});
test('failed retry transition preserves claim for recovery',async()=>{
  const f=setup(),w=f.makeWorker({pushOrders:async()=>{throw failure(429,'10');}});await w.enqueue('order',payload);
  f.failWith(c=>c[0]==='EVAL'&&c[1]===QUEUE_SCRIPTS.retry);await w.drainOnce();
  assert.deepEqual(await w.queueDepth(),{pending:0,processing:1,dead:0});
  f.failWith(null);f.advance(300);assert.equal(await f.make().recoverExpired(),1);
  assert.equal(f.pending()[0].job.attempts,0);
});


// ===== IMAGE CACHE REGRESSION V1 =====

import { test as imageCacheTest } from 'node:test';
import imageAssert from 'node:assert/strict';
import {
  createQueueWorker as createImageCacheWorker
} from '../src/queue.js';

function imageCacheFixture() {
  const pending = [];
  const cache = new Map();
  const events = [];
  const orders = [];
  const warnings = [];

  let clock = 1700000000000;
  let acknowledged = 0;

  const ttl = 3600;
  const eventId = 'synthetic-image-cache-event';
  const cacheKey = 'hive_event_sent:' + eventId;

  const baseEvent = {
    event_id: eventId,
    name: 'Synthetic Event',
    start_at: '2027-01-20T19:30:00',
    timezone: 'Europe/London',
    event_url: 'https://example.com/event'
  };

  const image = 'https://example.com/artwork.jpg';

  const store = {
    async enqueue(job) {
      pending.push({ raw: JSON.stringify(job) });
    },
    async recoverExpired() {
      return 0;
    },
    async claim() {
      return pending.shift() ?? null;
    },
    async renew() {
      return true;
    },
    async ack() {
      acknowledged++;
      return true;
    }
  };

  const redis = async ([command, key, value, mode, seconds]) => {
    if (command === 'GET') {
      const entry = cache.get(key);

      if (!entry || entry.expiresAt <= clock) {
        cache.delete(key);
        return { result: null };
      }

      return { result: entry.value };
    }

    if (command === 'SET') {
      imageAssert.equal(mode, 'EX');
      imageAssert.equal(Number(seconds), ttl);

      cache.set(key, {
        value,
        expiresAt: clock + Number(seconds) * 1000
      });

      return { result: 'OK' };
    }

    throw new Error('Unexpected mock Redis command');
  };

  const worker = createImageCacheWorker({
    store,
    redis,
    eventTtl: ttl,
    now: () => clock,

    pushEvents: async rows => {
      events.push(...structuredClone(rows));
    },

    pushOrders: async rows => {
      orders.push(...structuredClone(rows));
    },

    logger: {
      log() {},
      warn(message) {
        warnings.push(message);
      }
    }
  });

  async function submit(extra = {}) {
    const before = acknowledged;

    await worker.enqueue('event', {
      ...baseEvent,
      ...extra
    });

    imageAssert.equal(await worker.drainOnce(), 1);
    imageAssert.equal(acknowledged, before + 1);
    imageAssert.equal(warnings.length, 0);
  }

  async function submitOrder(extra = {}) {
    const before = acknowledged;

    await worker.enqueue('order', {
      event: { ...baseEvent, ...extra },
      order: {
        order_id: 'SYNTHETIC-ORDER-001',
        event_id: eventId,
        status: 'completed'
      }
    });

    imageAssert.equal(await worker.drainOnce(), 1);
    imageAssert.equal(acknowledged, before + 1);
    imageAssert.equal(warnings.length, 0);
  }

  return {
    image,
    events,
    orders,
    submit,
    submitOrder,

    marker() {
      return cache.get(cacheKey)?.value;
    },

    seedLegacyMarker() {
      cache.set(cacheKey, {
        value: '1',
        expiresAt: clock + ttl * 1000
      });
    },

    expireCache() {
      clock += ttl * 1000 + 1;
    }
  };
}

imageCacheTest(
  'image cache: missing artwork can be enriched',
  async () => {
    const f = imageCacheFixture();

    await f.submit();

    imageAssert.equal(f.events.length, 1);
    imageAssert.equal(f.marker(), '1');

    await f.submit({ thumbnail_url: f.image });

    imageAssert.equal(f.events.length, 2);
    imageAssert.equal(f.events[1].thumbnail_url, f.image);
    imageAssert.equal(f.marker(), 'image-present:v1');
  }
);

imageCacheTest(
  'image cache: repeated artwork is deduplicated',
  async () => {
    const f = imageCacheFixture();

    await f.submit({ thumbnail_url: f.image });
    await f.submit({ thumbnail_url: f.image });

    imageAssert.equal(f.events.length, 1);
  }
);

imageCacheTest(
  'image cache: image-less request does not replace cached artwork',
  async () => {
    const f = imageCacheFixture();

    await f.submit({ thumbnail_url: f.image });
    await f.submit();

    imageAssert.equal(f.events.length, 1);
    imageAssert.equal(f.marker(), 'image-present:v1');
  }
);

imageCacheTest(
  'image cache: legacy marker allows artwork enrichment',
  async () => {
    const f = imageCacheFixture();

    f.seedLegacyMarker();

    await f.submit({ thumbnail_url: f.image });

    imageAssert.equal(f.events.length, 1);
    imageAssert.equal(f.marker(), 'image-present:v1');
  }
);

imageCacheTest(
  'image cache: legacy image_url is recognized',
  async () => {
    const f = imageCacheFixture();

    await f.submit();
    await f.submit({ image_url: f.image });

    imageAssert.equal(f.events.length, 2);
    imageAssert.equal(f.marker(), 'image-present:v1');
  }
);

imageCacheTest(
  'image cache: expired cache permits event submission',
  async () => {
    const f = imageCacheFixture();

    await f.submit({ thumbnail_url: f.image });

    f.expireCache();

    await f.submit({ thumbnail_url: f.image });

    imageAssert.equal(f.events.length, 2);
  }
);

imageCacheTest(
  'image cache: changed artwork URL remains deduplicated within TTL',
  async () => {
    const f = imageCacheFixture();

    await f.submit({ thumbnail_url: f.image });

    await f.submit({
      thumbnail_url: 'https://example.com/artwork-v2.jpg'
    });

    imageAssert.equal(f.events.length, 1);
  }
);

imageCacheTest(
  'image cache: order job enriches artwork and submits order',
  async () => {
    const f = imageCacheFixture();

    await f.submit();

    await f.submitOrder({
      thumbnail_url: f.image
    });

    imageAssert.equal(f.events.length, 2);
    imageAssert.equal(f.events[1].thumbnail_url, f.image);
    imageAssert.equal(f.orders.length, 1);
    imageAssert.equal(
      f.orders[0].order_id,
      'SYNTHETIC-ORDER-001'
    );
  }
);
