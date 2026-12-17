import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

// Synthetic config; every network call is intercepted before module loading.
Object.assign(process.env, {
  UPSTASH_REDIS_REST_URL: 'https://redis.invalid',
  UPSTASH_REDIS_REST_TOKEN: 'test-only',
  HIVE_API_BASE: 'https://hive.invalid/v2',
  HIVE_TOKEN_URL: 'https://hive.invalid/token',
  HIVE_CLIENT_ID: 'test-only', HIVE_CLIENT_SECRET: 'test-only',
  HIVE_MIN_GAP_MS: '0',
});
const token = { access_token: 'fake', refresh_token: 'fake', expires_at: Date.now() + 600000 };
const { loadTokens } = await import('../src/tokens.js');
const { refreshTokens } = await import('../src/refresh.js');
const { hiveRequest } = await import('../src/hive.js');
const response = (data, status = 200) => new Response(JSON.stringify(data), { status });
const redisResponse = (options) => response({ result: JSON.parse(options.body)[0] === 'GET' ? JSON.stringify(token) : 'OK' });

test('token storage requests receive a 15-second timeout', async t => {
  const deadlines = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return realTimeout(ms); });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://redis.invalid');
    assert.ok(options.signal instanceof AbortSignal);
    return redisResponse(options);
  });
  assert.equal((await loadTokens()).access_token, 'fake');
  assert.deepEqual(deadlines, [15000]);
});

test('Hive request has a 30-second timeout and accepts a 202', async t => {
  const deadlines = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return realTimeout(ms); });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    if (url === 'https://redis.invalid') return redisResponse(options);
    assert.equal(url, 'https://hive.invalid/v2/events');
    return response({}, 202);
  });
  assert.equal((await hiveRequest('POST', '/events', { events: [] })).status, 202);
  assert.deepEqual(deadlines, [15000, 30000]);
});

test('OAuth refresh and token persistence both have timeouts', async t => {
  const deadlines = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return realTimeout(ms); });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    if (url === 'https://redis.invalid') return redisResponse(options);
    assert.equal(url, 'https://hive.invalid/token');
    return response({ access_token: 'new-fake', refresh_token: 'new-fake', expires_in: 3600 });
  });
  assert.equal((await refreshTokens()).access_token, 'new-fake');
  assert.deepEqual(deadlines, [15000, 30000, 15000]);
});

test('a stalled Hive call rejects when the timeout signal fires', async t => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => realTimeout(ms === 30000 ? 20 : ms));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'https://redis.invalid') return redisResponse(options);
    assert.equal(url, 'https://hive.invalid/v2/events');
    await sleep(1000, null, { signal: options.signal });
    assert.fail('Stalled request did not abort');
  });
  await assert.rejects(hiveRequest('POST', '/events', { events: [] }), { name: 'AbortError' });
});
