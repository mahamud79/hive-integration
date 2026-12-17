// Atomic queue storage primitives. No network or environment access on import.
// redis(command) must return the raw REST envelope { result }.
import { randomUUID } from 'node:crypto';

// Redis scripts are atomic with respect to other clients, but not rollback
// transactions. Validate key types before writes and write the destination first.
const TYPES = `
local function check(key, expected)
  local t = redis.call('TYPE', key).ok
  if t ~= 'none' and t ~= expected then
    error('Unexpected queue key type')
  end
end
check(KEYS[1], 'zset')
check(KEYS[2], 'zset')
`;
const CLOCK = `
local function nowms()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
`;
const OWNED = `
local now = nowms()
local score = redis.call('ZSCORE', KEYS[2], ARGV[1])
if not score or tonumber(score) <= now then return 0 end
`;

export const QUEUE_SCRIPTS = Object.freeze({
  claim: TYPES + CLOCK + `
local now = nowms()
local rows = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, 1)
if #rows == 0 then return {} end
local raw = rows[1]
local receipt = ARGV[1] .. '|' .. raw
local expires = now + tonumber(ARGV[2])
redis.call('ZADD', KEYS[2], expires, receipt)
redis.call('ZREM', KEYS[1], raw)
return {receipt, raw, expires}
`,
  renew: TYPES + CLOCK + OWNED + `
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[2]), ARGV[1])
return 1
`,
  ack: TYPES + CLOCK + OWNED + `
return redis.call('ZREM', KEYS[2], ARGV[1])
`,
  retry: TYPES + CLOCK + OWNED + `
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[2])
redis.call('ZREM', KEYS[2], ARGV[1])
return 1
`,
  dead: TYPES + `check(KEYS[3], 'list')\n` + CLOCK + OWNED + `
redis.call('RPUSH', KEYS[3], ARGV[2])
redis.call('ZREM', KEYS[2], ARGV[1])
return 1
`,
  recover: TYPES + CLOCK + `
local now = nowms()
local rows = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now, 'LIMIT', 0, tonumber(ARGV[1]))
local recovered = 0
for _, receipt in ipairs(rows) do
  local sep = string.find(receipt, '|', 1, true)
  if not sep then error('Invalid processing receipt') end
  local raw = string.sub(receipt, sep + 1)
  -- NX preserves an existing scheduled retry if one is already pending.
  redis.call('ZADD', KEYS[1], 'NX', now, raw)
  redis.call('ZREM', KEYS[2], receipt)
  recovered = recovered + 1
end
return recovered
`,
});

function integer(value, name, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) throw new TypeError('Invalid ' + name);
  return String(value);
}
function serialize(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job) ||
      typeof job.id !== 'string' || !job.id.trim()) throw new TypeError('Job requires an id');
  return JSON.stringify(job);
}
function receiptOf(claim) {
  if (!claim || typeof claim.receipt !== 'string' || !claim.receipt.includes('|')) {
    throw new TypeError('Invalid claim receipt');
  }
  return claim.receipt;
}

export function createQueueStore({ redis, queueKey = 'hive_queue', leaseMs = 120000 } = {}) {
  if (typeof redis !== 'function') throw new TypeError('redis adapter required');
  if (typeof queueKey !== 'string' || !queueKey.trim()) throw new TypeError('Invalid queue key');
  integer(leaseMs, 'leaseMs', 1);
  const keys = Object.freeze({ pending: queueKey, processing: queueKey + '_processing', dead: queueKey + '_dead' });
  async function execute(command) {
    let out;
    try {
      out = await redis(command);
    } catch {
      throw new Error('Queue store Redis command failed');
    }
    if (!out || out.error || !Object.hasOwn(out, 'result')) {
      // Do not include Redis payloads, credentials, or customer data in errors.
      throw new Error('Queue store Redis command failed');
    }
    return out.result;
  }
  async function evalOp(name, args = []) {
    const selected = name === 'dead' ? [keys.pending, keys.processing, keys.dead] : [keys.pending, keys.processing];
    return execute(['EVAL', QUEUE_SCRIPTS[name], String(selected.length), ...selected, ...args]);
  }
  async function flag(name, args) {
    const result = await evalOp(name, args);
    if (result !== 0 && result !== 1) throw new Error('Unexpected queue store result');
    return result === 1;
  }
  function replacement(claim, job) {
    const raw = serialize(job);
    const original = JSON.parse(claim.raw);
    if (original.id !== job.id) throw new TypeError('Cannot change job id');
    return raw;
  }
  return Object.freeze({
    keys,
    async enqueue(job, dueAt = Date.now()) {
      await execute(['ZADD', keys.pending, 'NX', integer(dueAt, 'dueAt'), serialize(job)]);
      return job.id;
    },
    async claim() {
      const out = await evalOp('claim', [randomUUID(), String(leaseMs)]);
      if (Array.isArray(out) && out.length === 0) return null;
      if (!Array.isArray(out) || out.length !== 3 || typeof out[0] !== 'string' ||
          typeof out[1] !== 'string' || !Number.isSafeInteger(Number(out[2]))) {
        throw new Error('Unexpected claim result');
      }
      // Raw retained even if JSON parsing later fails in the worker.
      return Object.freeze({ receipt: out[0], raw: out[1], expiresAt: Number(out[2]) });
    },
    renew(claim) { return flag('renew', [receiptOf(claim), String(leaseMs)]); },
    ack(claim) { return flag('ack', [receiptOf(claim)]); },
    retry(claim, job, delayMs) {
      return flag('retry', [receiptOf(claim), replacement(claim, job), integer(delayMs, 'delayMs')]);
    },
    deadLetter(claim, job) {
      return flag('dead', [receiptOf(claim), replacement(claim, job)]);
    },
    // Malformed legacy jobs should be quarantined, not silently discarded.
    quarantine(claim, reason = 'Malformed queue member') {
      if (reason !== 'Malformed queue member') throw new TypeError('Unsupported quarantine reason');
      return flag('dead', [receiptOf(claim), JSON.stringify({ raw: claim.raw, last_error: reason })]);
    },
    async recoverExpired(limit = 25) {
      integer(limit, 'limit', 1);
      if (limit > 100) throw new RangeError('Recovery limit exceeds 100');
      const n = await evalOp('recover', [String(limit)]);
      if (!Number.isSafeInteger(n) || n < 0) throw new Error('Unexpected recovery result');
      return n;
    },
  });
}
