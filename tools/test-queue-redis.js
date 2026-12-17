// Opt-in integration tests: execute the actual production Lua against an
// isolated Redis 7.4 Docker container. No production URLs or credentials used.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createQueueStore } from '../src/queue-store.js';
import { createQueueWorker } from '../src/queue.js';

const exec = promisify(execFile);
const container = 'hive-queue-redis-test';
const prefix = 'hive_integration_test:' + randomUUID();
const label = 'hive.queue.integration-test';
async function docker(args) {
  const { stdout } = await exec('docker', args, { timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true });
  return stdout.trim();
}
async function redis(command) {
  // -e fails on Redis error replies; --json preserves arrays and integers.
  // Do not pass through raw Docker errors, which can contain command arguments.
  try {
    return { result: JSON.parse(await docker(['exec', container, 'redis-cli', '--json', '-e', ...command.map(String)])) };
  } catch {
    throw new Error('Isolated Redis command failed: ' + command[0]);
  }
}
async function call(...command) { return (await redis(command)).result; }
let serial = 0;
function fixture(t) {
  const queueKey = prefix + ':' + (++serial);
  const store = createQueueStore({ redis, queueKey, leaseMs: 120000 });
  const other = createQueueStore({ redis, queueKey, leaseMs: 120000 });
  const extras = [];
  t.after(async () => {
    // Delete only keys created for this individual test. Never FLUSHDB/FLUSHALL.
    await call('DEL', ...Object.values(store.keys), ...extras);
  });
  return { store, other, keys: store.keys, extras };
}
function job() {
  return { id: randomUUID(), kind: 'event', data: { event_id: prefix + ':' + randomUUID() }, attempts: 0,
    queued_at: new Date().toISOString() };
}
async function enqueueDue(store, j) { await store.enqueue(j, 0); }
async function serverNow() {
  const [sec, micros] = await call('TIME');
  return Number(sec) * 1000 + Math.floor(Number(micros) / 1000);
}
async function expire(keys, claim) {
  // Deterministically simulate a lease that has elapsed using server time.
  await call('ZADD', keys.processing, (await serverNow()) - 1000, claim.receipt);
}

before(async () => {
  let info;
  try { info = JSON.parse(await docker(['inspect', container]))[0]; }
  catch { throw new Error('Start the dedicated Docker Redis test container first.'); }
  assert.equal(info.Config.Labels?.[label], 'true', 'Refusing a non-test container');
  assert.equal(info.Config.Image, 'redis:7.4', 'Expected Redis 7.4 test image');
  assert.equal(info.HostConfig.NetworkMode, 'none', 'Test Redis must be isolated');
  assert.equal(info.State.Running, true, 'Test container is not running');
  assert.equal(await call('PING'), 'PONG');
  const version = await docker(['exec', container, 'redis-cli', '--raw', '-e', 'INFO', 'server']);
  assert.match(version, /redis_version:7\.4\./);
});

test('real Redis: existing job JSON preserved, future jobs not claimed, duplicate member NX', async t => {
  const { store, keys } = fixture(t);
  const j = job(), due = (await serverNow()) + 120000;
  await store.enqueue(j, due);
  await enqueueDue(store, j);
  assert.equal(await call('ZCARD', keys.pending), 1);
  assert.equal(Number(await call('ZSCORE', keys.pending, JSON.stringify(j))), due);
  assert.equal(await store.claim(), null);
  await call('ZADD', keys.pending, 0, JSON.stringify(j));
  const c = await store.claim();
  assert.deepEqual(JSON.parse(c.raw), j);
  assert.equal(await store.ack(c), true);
  assert.equal(await store.ack(c), false);
  assert.equal(await call('ZCARD', keys.processing), 0);
});

test('real Redis: simultaneous independent clients claim a pending member only once', async t => {
  const { store, other, keys } = fixture(t);
  await enqueueDue(store, job());
  const results = await Promise.all([store.claim(), other.claim(), store.claim(), other.claim()]);
  const claimed = results.filter(Boolean);
  assert.equal(claimed.length, 1);
  assert.equal(await call('ZCARD', keys.pending), 0);
  assert.equal(await call('ZCARD', keys.processing), 1);
  assert.equal(await other.ack(claimed[0]), true);
});

test('real Redis: expired receipt recovery and stale-owner fencing', async t => {
  const { store, other, keys } = fixture(t);
  const j = job(); await enqueueDue(store, j);
  const c = await store.claim(); await expire(keys, c);
  assert.equal(await store.renew(c), false);
  assert.equal(await store.ack(c), false);
  assert.equal(await store.retry(c, { ...j, attempts: 1 }, 0), false);
  assert.equal(await store.deadLetter(c, j), false);
  assert.equal(await other.recoverExpired(), 1);
  const next = await other.claim();
  assert.notEqual(next.receipt, c.receipt);
  assert.equal(next.raw, c.raw);
  assert.equal(await store.ack(c), false);
  assert.equal(await other.ack(next), true);
});

test('real Redis: renewal extends processing lease and prevents recovery', async t => {
  const { store, other, keys } = fixture(t);
  await enqueueDue(store, job());
  const c = await store.claim();
  const shortened = (await serverNow()) + 60000;
  await call('ZADD', keys.processing, shortened, c.receipt);
  assert.equal(await store.renew(c), true);
  assert.ok(Number(await call('ZSCORE', keys.processing, c.receipt)) > shortened);
  assert.equal(await other.recoverExpired(), 0);
  assert.equal(await store.ack(c), true);
});

test('real Redis: retry persists updated payload and delay; dead transfer preserves old entries', async t => {
  const { store, keys } = fixture(t);
  const j = job(); await enqueueDue(store, j);
  const c = await store.claim(), updated = { ...j, attempts: 1 };
  const before = await serverNow();
  assert.equal(await store.retry(c, updated, 120000), true);
  assert.equal(await call('ZCARD', keys.processing), 0);
  assert.ok(Number(await call('ZSCORE', keys.pending, JSON.stringify(updated))) >= before + 120000);
  assert.equal(await store.claim(), null);
  await call('ZADD', keys.pending, 0, JSON.stringify(updated));
  const next = await store.claim();
  assert.deepEqual(JSON.parse(next.raw), updated);
  await call('RPUSH', keys.dead, 'synthetic historical record');
  assert.equal(await store.deadLetter(next, updated), true);
  assert.equal(await store.deadLetter(next, updated), false);
  assert.deepEqual(await call('LRANGE', keys.dead, 0, -1), ['synthetic historical record', JSON.stringify(updated)]);
  assert.equal(await call('ZCARD', keys.processing), 0);
});

test('real Redis: wrong destination type fails without losing processing receipt', async t => {
  const { store, keys } = fixture(t);
  const j = job(); await enqueueDue(store, j);
  const c = await store.claim();
  await call('SET', keys.dead, 'synthetic wrong type');
  await assert.rejects(store.deadLetter(c, j), /Queue store Redis command failed/);
  assert.equal(await call('ZCARD', keys.processing), 1);
  assert.equal(await call('GET', keys.dead), 'synthetic wrong type');
  assert.equal(await store.ack(c), true);
});

test('real Redis: malformed member is quarantined, not discarded', async t => {
  const { store, keys } = fixture(t);
  await call('ZADD', keys.pending, 0, 'synthetic invalid JSON');
  const c = await store.claim();
  assert.equal(await store.quarantine(c), true);
  assert.deepEqual(JSON.parse(await call('LINDEX', keys.dead, 0)), {
    raw: 'synthetic invalid JSON', last_error: 'Malformed queue member',
  });
  assert.equal(await call('ZCARD', keys.processing), 0);
});

test('real Redis: concurrent workers with fake Hive preserve event-before-order and acknowledge', async t => {
  const { store, other, extras, keys } = fixture(t);
  const event = { event_id: prefix + ':' + randomUUID() };
  const order = { event_id: event.event_id, order_id: prefix + ':' + randomUUID() };
  extras.push('hive_event_sent:' + event.event_id);
  const seen = [];
  const deps = { redis, pushEvents: async rows => { seen.push(['event', rows[0]]); return { status: 202 }; },
    pushOrders: async rows => { seen.push(['order', rows[0]]); return { status: 202 }; },
    logger: { log() {}, warn() {}, error() {} }, batchSize: 1 };
  const a = createQueueWorker({ ...deps, store }), b = createQueueWorker({ ...deps, store: other });
  const j = { ...job(), kind: 'order', data: { event, order } };
  await enqueueDue(store, j);
  await Promise.all([a.drainOnce(), b.drainOnce()]);
  assert.deepEqual(seen, [['event', event], ['order', order]]);
  assert.deepEqual(await a.queueDepth(), { pending: 0, processing: 0, dead: 0 });
  assert.equal(await call('GET', extras[0]), '1');
});
