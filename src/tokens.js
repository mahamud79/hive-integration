import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- token store backends -------------------------------------------------
// Default: a local file (good for local dev / a persistent disk).
// Optional: Upstash Redis (REST) for durable storage on ephemeral hosts like
// Render's free tier. Enabled automatically when both env vars are present.
const TOKENS_PATH = process.env.TOKENS_FILE
  ? path.resolve(process.env.TOKENS_FILE)
  : path.join(__dirname, '..', 'tokens.json');

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const REDIS_KEY = process.env.TOKENS_REDIS_KEY || 'hive_tokens';
const useRedis = Boolean(REDIS_URL && REDIS_TOKEN);

async function redisCommand(command) {
  let res, text;
  try {
    res = await fetch(REDIS_URL, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + REDIS_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(15000),
    });
    text = await res.text();
  } catch {
    throw new Error('Token store request failed');
  }
  if (!res.ok) throw new Error('Token store (Redis) error ' + res.status);
  let out;
  try { out = JSON.parse(text); }
  catch { throw new Error('Token store returned invalid JSON'); }
  if (!out || typeof out !== 'object' || Array.isArray(out) ||
      Object.hasOwn(out, 'error') || !Object.hasOwn(out, 'result')) {
    throw new Error('Token store returned an unsuccessful response');
  }
  return out;
}

const REFRESH_LOCK_KEY = REDIS_KEY + ':refresh-lock';
const REFRESH_OPERATION_KEY = REDIS_KEY + ':refresh-operation';
const RELEASE_REFRESH_LOCK = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end; return 0";
export async function withRefreshLock(action) {
  if (!useRedis) return action();
  const owner = randomUUID();
  const deadline = Date.now() + 90000;
  let delay = 100;
  for (;;) {
    if (Date.now() >= deadline) throw new Error('Refresh lock acquisition timed out');
    const out = await redisCommand(['SET', REFRESH_LOCK_KEY, owner, 'NX', 'PX', 120000]);
    if (out.result === 'OK') break;
    if (out.result !== null) throw new Error('Unexpected refresh lock response');
    await new Promise(resolve => setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))));
    delay = Math.min(delay * 2, 1000);
  }
  try {
    return await action(owner);
  } finally {
    try { await redisCommand(['EVAL', RELEASE_REFRESH_LOCK, 1, REFRESH_LOCK_KEY, owner]); }
    catch { console.warn('Refresh lock release could not be confirmed'); }
  }
}

// Record intent before contacting the provider; no expiry, because a lost
// response or a crashed worker cannot prove that the old credential is usable.
const BEGIN_TOKEN_OPERATION = "if redis.call('GET', KEYS[2]) ~= ARGV[2] then return 'LOCK_LOST' end; local current = redis.call('GET', KEYS[1]); if (ARGV[3] == 'MISSING' and current ~= false) or (ARGV[3] ~= 'MISSING' and current ~= ARGV[1]) then return 'CONFLICT' end; if ARGV[4] ~= 'AUTHORIZE' and redis.call('EXISTS', KEYS[3]) == 1 then return 'UNRESOLVED' end; redis.call('SET', KEYS[3], ARGV[2]); return 'STARTED'";
export async function beginTokenOperation(expectedRaw, lockOwner, authorization = false) {
  if (!useRedis) return;
  if ((expectedRaw !== null && typeof expectedRaw !== 'string') ||
      typeof lockOwner !== 'string' || !lockOwner) throw new Error('Token operation requires a snapshot and lock owner');
  const out = await redisCommand(['EVAL', BEGIN_TOKEN_OPERATION, 3, REDIS_KEY, REFRESH_LOCK_KEY, REFRESH_OPERATION_KEY, expectedRaw ?? '', lockOwner, expectedRaw === null ? 'MISSING' : 'PRESENT', authorization ? 'AUTHORIZE' : 'REFRESH']);
  if (out.result === 'LOCK_LOST') throw new Error('Refresh lock ownership lost');
  if (out.result === 'CONFLICT') throw new Error('Token store changed before exchange');
  if (out.result === 'UNRESOLVED') throw new Error('Unresolved token operation; administrator review required');
  if (out.result !== 'STARTED') throw new Error('Token operation start not confirmed');
}

function nonemptyToken(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function buildRecord(tokenResponse) {
  if (!tokenResponse || !nonemptyToken(tokenResponse.access_token) ||
      !nonemptyToken(tokenResponse.refresh_token)) {
    throw new Error('Token response is missing required credentials');
  }
  const rawExpiry = tokenResponse.expires_in;
  const expiresInSec = rawExpiry == null ? 3600 :
    (typeof rawExpiry === 'number' || (typeof rawExpiry === 'string' && rawExpiry.trim()) ? Number(rawExpiry) : NaN);
  const expiry = Date.now() + (expiresInSec - Math.min(60, expiresInSec / 2)) * 1000;
  if (!Number.isFinite(expiresInSec) || expiresInSec <= 0 ||
      !Number.isFinite(expiry) || expiry > 8640000000000000) {
    throw new Error('Token response has invalid expiry');
  }
  return {
    access_token: tokenResponse.access_token,
    refresh_token: tokenResponse.refresh_token,
    token_type: tokenResponse.token_type || 'Bearer',
    // refresh ~60s before actual expiry to be safe
    expires_at: expiry,
    obtained_at: new Date().toISOString(),
  };
}

// Persist the token set (async; supports Redis or file).
const CAS_TOKEN_RECORD = "if redis.call('GET', KEYS[2]) ~= ARGV[3] then return 'LOCK_LOST' end; local current = redis.call('GET', KEYS[1]); local operation = redis.call('GET', KEYS[3]); if current == ARGV[2] and operation == false then return 'ALREADY' end; if operation ~= ARGV[3] then return 'OPERATION_LOST' end; if (ARGV[4] == 'MISSING' and current ~= false) or (ARGV[4] ~= 'MISSING' and current ~= ARGV[1]) then return 'CONFLICT' end; redis.call('SET', KEYS[1], ARGV[2]); redis.call('DEL', KEYS[3]); return 'SAVED'";
export async function saveTokens(tokenResponse, { retryTransientPersistence = false, expectedRaw, lockOwner } = {}) {
  const record = buildRecord(tokenResponse);
  if (useRedis) {
    const desired = JSON.stringify(record);
    if ((expectedRaw !== null && typeof expectedRaw !== 'string') ||
        typeof lockOwner !== 'string' || !lockOwner) throw new Error('Token persistence requires a snapshot and lock owner');
    const command = ['EVAL', CAS_TOKEN_RECORD, 3, REDIS_KEY, REFRESH_LOCK_KEY, REFRESH_OPERATION_KEY, expectedRaw ?? '', desired, lockOwner, expectedRaw === null ? 'MISSING' : 'PRESENT'];
    let out;
    try {
      out = await redisCommand(command);
    } catch (err) {
      if (!retryTransientPersistence || err.message !== 'Token store (Redis) error 503') throw err;
      await new Promise(resolve => setTimeout(resolve, 250));
      out = await redisCommand(command);
    }
    if (out.result === 'LOCK_LOST') throw new Error('Refresh lock ownership lost');
    if (out.result === 'OPERATION_LOST') throw new Error('Token operation ownership lost');
    if (out.result === 'CONFLICT') throw new Error('Token store changed during refresh');
    if (!['SAVED','ALREADY'].includes(out.result)) throw new Error('Token store did not confirm persistence');
  } else {
    try { fs.writeFileSync(TOKENS_PATH, JSON.stringify(record, null, 2), { mode: 0o600 }); }
    catch { throw new Error('Local token persistence failed'); }
  }
  return record;
}

function parseStoredRecord(raw) {
  let record;
  try { record = typeof raw === 'string' ? JSON.parse(raw) : raw; }
  catch { throw new Error('Stored token record has invalid JSON'); }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('Stored token record is invalid');
  }
  return record;
}

export async function authorizeAndSaveTokens(exchange) {
  if (!useRedis) return saveTokens(await exchange());
  return withRefreshLock(async lockOwner => {
    const out = await redisCommand(['GET', REDIS_KEY]);
    if (out.result !== null && typeof out.result !== 'string') throw new Error('Authorization requires an exact token snapshot');
    const expectedRaw = out.result;
    await beginTokenOperation(expectedRaw, lockOwner, true);
    const response = await exchange();
    return saveTokens(response, { retryTransientPersistence: true, expectedRaw, lockOwner });
  });
}

export async function loadRefreshSnapshot() {
  if (!useRedis) return {tokens: await loadTokens(), expectedRaw: undefined};
  const out = await redisCommand(['GET', REDIS_KEY]);
  if (typeof out.result !== 'string') throw new Error('Refresh requires an exact stored token record');
  return {tokens: parseStoredRecord(out.result), expectedRaw: out.result};
}

export async function loadTokens() {
  if (useRedis) {
    const out = await redisCommand(['GET', REDIS_KEY]);
    if (!out || out.result == null) {
      throw new Error('No tokens in store. Visit /oauth/start to authorize.');
    }
    return parseStoredRecord(out.result);
  }
  if (!fs.existsSync(TOKENS_PATH)) {
    throw new Error('No tokens found. Run "npm run authorize" (local) or visit /oauth/start (server).');
  }
  let raw;
  try { raw = fs.readFileSync(TOKENS_PATH, 'utf8'); }
  catch { throw new Error('Local token read failed'); }
  return parseStoredRecord(raw);
}

const AUTHORIZATION_STATUS_SCRIPT = "local token = redis.call('GET', KEYS[1]); local operation = redis.call('GET', KEYS[3]); local status = 'NONE'; if operation then if redis.call('GET', KEYS[2]) == operation then status = 'ACTIVE' else status = 'UNRESOLVED' end end; return {token, status}";
export async function getAuthorizationStatus() {
  const result = status => ({authorized: ['ready','refresh_required'].includes(status), authorization_status: status});
  let raw;
  try {
    if (Boolean(REDIS_URL) !== Boolean(REDIS_TOKEN)) return result('store_unavailable');
    if (useRedis) {
      const out = await redisCommand(['EVAL', AUTHORIZATION_STATUS_SCRIPT, 3, REDIS_KEY, REFRESH_LOCK_KEY, REFRESH_OPERATION_KEY]);
      if (!Array.isArray(out.result) || out.result.length !== 2 || !['NONE','ACTIVE','UNRESOLVED'].includes(out.result[1])) return result('store_unavailable');
      if (out.result[1] === 'ACTIVE') return result('operation_in_progress');
      if (out.result[1] === 'UNRESOLVED') return result('recovery_required');
      raw = out.result[0];
    } else {
      if (!fs.existsSync(TOKENS_PATH)) return result('missing');
      raw = fs.readFileSync(TOKENS_PATH, 'utf8');
    }
  } catch { return result('store_unavailable'); }
  if (raw === null) return result('missing');
  if (typeof raw !== 'string') return result('invalid');
  let record;
  try { record = parseStoredRecord(raw); } catch { return result('invalid'); }
  if (!nonemptyToken(record.access_token) || !nonemptyToken(record.refresh_token) || !Number.isFinite(record.expires_at)) return result('invalid');
  return result(isExpired(record) ? 'refresh_required' : 'ready');
}

export async function tokensExist() {
  try {
    if (useRedis) {
      const out = await redisCommand(['GET', REDIS_KEY]);
      return Boolean(out && out.result != null);
    }
    return fs.existsSync(TOKENS_PATH);
  } catch {
    return false;
  }
}

export function isExpired(tokens) {
  return !tokens || !nonemptyToken(tokens.access_token) ||
    !Number.isFinite(tokens.expires_at) || Date.now() >= tokens.expires_at;
}
