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
export async function saveTokens(tokenResponse) {
  const record = buildRecord(tokenResponse);
  if (useRedis) {
    const out = await redisCommand(['SET', REDIS_KEY, JSON.stringify(record)]);
    if (out.result !== 'OK') throw new Error('Token store did not confirm persistence');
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
