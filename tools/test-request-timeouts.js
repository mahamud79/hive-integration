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
  let operationStep = 0;
  let owner;
  const key = process.env.TOKENS_REDIS_KEY || 'hive_tokens';
  const lock = key + ':refresh-lock';
  const operation = key + ':refresh-operation';
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return realTimeout(ms); });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    const step = operationStep++;
    if (step === 3) {
      assert.equal(url, 'https://hive.invalid/token');
      assert.equal(options.body.get('grant_type'), 'refresh_token');
      assert.equal(options.body.get('refresh_token'), token.refresh_token);
      return response({ access_token: 'new-fake', refresh_token: 'new-fake', expires_in: 3600 });
    }
    assert.equal(url, 'https://redis.invalid');
    const cmd = JSON.parse(options.body);
    switch (step) {
      case 0:
        owner = cmd[2];
        assert.ok(typeof owner === 'string' && owner.length > 0);
        assert.deepEqual(cmd, ['SET', lock, owner, 'NX', 'PX', 120000]);
        return response({ result: 'OK' });
      case 1:
        assert.deepEqual(cmd, ['GET', key]);
        return response({ result: JSON.stringify(token) });
      case 2:
        assert.equal(cmd[0], 'EVAL');
        assert.match(cmd[1], /STARTED/);
        assert.deepEqual(cmd.slice(2), [3, key, lock, operation, JSON.stringify(token), owner, 'PRESENT', 'REFRESH']);
        return response({ result: 'STARTED' });
      case 4:
        assert.equal(cmd[0], 'EVAL');
        assert.match(cmd[1], /SAVED/);
        assert.deepEqual(cmd.slice(2, 7), [3, key, lock, operation, JSON.stringify(token)]);
        assert.equal(JSON.parse(cmd[7]).access_token, 'new-fake');
        assert.equal(JSON.parse(cmd[7]).refresh_token, 'new-fake');
        assert.deepEqual(cmd.slice(8), [owner, 'PRESENT']);
        return response({ result: 'SAVED' });
      case 5:
        assert.equal(cmd[0], 'EVAL');
        assert.deepEqual(cmd.slice(2), [1, lock, owner]);
        return response({ result: 1 });
      default:
        assert.fail('Unexpected fixture request');
    }
  });
  assert.equal((await refreshTokens()).access_token, 'new-fake');
  assert.equal(operationStep, 6);
  assert.deepEqual(deadlines, [15000, 15000, 15000, 30000, 15000, 15000]);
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
