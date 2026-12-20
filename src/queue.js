// Durable, at-least-once Redis-backed queue. Acknowledgement means Hive
// accepted the request, not that downstream processing has completed.
import { randomUUID } from 'node:crypto';
import { pushEvents, pushOrders } from './hive.js';
import { createQueueStore } from './queue-store.js';

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
export const queueEnabled = Boolean(REDIS_URL && REDIS_TOKEN);
const QUEUE_KEY = process.env.HIVE_QUEUE_KEY || 'hive_queue';
const MAX_ATTEMPTS = Number(process.env.HIVE_MAX_ATTEMPTS || 8);
const EVENT_TTL = Number(process.env.HIVE_EVENT_CACHE_TTL || 3600);
const TICK_MS = Number(process.env.HIVE_WORKER_TICK_MS || 1000);
const LEASE_MS = Number(process.env.HIVE_QUEUE_LEASE_MS || 120000);
const DEPENDENCY_WAIT_MS = 60000;

export function isMissingEventError(err, job) {
  if (err?.status !== 422 || job.kind !== 'order' || !job.data?.event ||
      job.data.event.event_id !== job.data.order?.event_id) return false;
  const errors = err.response?.orders;
  if (!errors || typeof errors !== 'object') return false;
  const rows = Object.values(errors);
  return rows.length === 1 && rows.every(row =>
    row && Object.keys(row).length === 1 && Array.isArray(row.event_id) &&
    row.event_id.length > 0 && row.event_id.every(message =>
      typeof message === 'string' && message.includes(
        "No event exists with event_id '" + job.data.order.event_id + "'"
      )
    )
  );
}

async function redis(command) {
  try {
    const res = await fetch(REDIS_URL, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + REDIS_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error();
    const out = await res.json();
    if (!out || out.error || !Object.hasOwn(out, 'result')) throw new Error();
    return out;
  } catch {
    // Raw Redis errors may contain order payloads or credentials.
    throw new Error('Queue Redis request failed');
  }
}

const positive = (n, label, min = 1) => {
  if (!Number.isSafeInteger(n) || n < min) throw new TypeError('Invalid ' + label);
  return n;
};
const record = v => v && typeof v === 'object' && !Array.isArray(v);
const id = v => (typeof v === 'string' && v.trim().length > 0) ||
  (typeof v === 'number' && Number.isSafeInteger(v));
function validJob(job) {
  return record(job) && typeof job.id === 'string' && job.id.trim() &&
    Number.isSafeInteger(job.attempts) && job.attempts >= 0 && record(job.data) &&
    (job.kind === 'event' ? id(job.data.event_id) :
      job.kind === 'order' && record(job.data.order) && id(job.data.order.order_id) &&
      (job.data.event == null || (record(job.data.event) && id(job.data.event.event_id))));
}

// Deliberately separate Hive failures from Redis/lease failures. A Redis
// failure after an accepted API request must leave the claim recoverable.
class HiveFailure extends Error {
  constructor(cause, phase) { super('Hive delivery failed'); this.cause = cause; this.phase = phase; }
}
class LeaseLost extends Error {}

export function retryDelay(err, attempts, now = Date.now(), random = Math.random) {
  const header = err?.retryAfter;
  const seconds = Number(header);
  let delay = Math.min(1000 * 2 ** attempts, 300000);
  if (header != null && String(header).trim() && Number.isFinite(seconds) && seconds >= 0) {
    delay = seconds * 1000;
  } else if (typeof header === 'string') {
    const date = Date.parse(header);
    if (Number.isFinite(date) && date > now) delay = date - now;
  }
  // Limit only pathological numeric values, not valid server-requested delays.
  const rounded = Math.ceil(delay);
  const jitter = Math.max(0, Math.min(499, Math.floor(random() * 500)));
  return Number.isSafeInteger(rounded + jitter) ? rounded + jitter : 300000 + jitter;
}

export function createQueueWorker({ store, redis, pushEvents, pushOrders,
  maxAttempts = 8, eventTtl = 3600, leaseMs = 120000, now = Date.now,
  random = Math.random, uuid = randomUUID, logger = console,
  timers = { setInterval, clearInterval }, batchSize = 5 } = {}) {
  positive(maxAttempts, 'maxAttempts'); positive(eventTtl, 'eventTtl');
  positive(leaseMs, 'leaseMs', 300); positive(batchSize, 'batchSize');
  if (!store || typeof redis !== 'function' || typeof pushEvents !== 'function' ||
      typeof pushOrders !== 'function') throw new TypeError('Queue worker dependencies required');
  async function cache(command) {
    const out = await redis(command);
    if (!out || out.error || !Object.hasOwn(out, 'result')) throw new Error('Queue cache request failed');
    return out.result;
  }
  // Correlate collector request_id -> generated queue job_id -> worker outcome.
  // Only fixed codes, generated UUIDs and bounded numeric metadata are logged.
  // Observability must not change queue transitions if the logger fails.
  function queueDiagnostic(job, code, phase, status, delay) {
    try {
      const entry = { code };
      if (typeof job?.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(job.id)) entry.job_id = job.id;
      if (job?.kind === 'event' || job?.kind === 'order') entry.kind = job.kind;
      if (Number.isSafeInteger(job?.attempts) && job.attempts >= 0) entry.attempts = job.attempts;
      if (phase === 'event' || phase === 'order') entry.phase = phase;
      if (Number.isInteger(status) && status >= 100 && status <= 599) entry.http_status = status;
      if (Number.isSafeInteger(delay) && delay >= 0) entry.delay_ms = delay;
      logger.log('QUEUE_DIAGNOSTIC ' + JSON.stringify(entry));
    } catch { /* Diagnostics are best-effort. */ }
  }
  const cacheKey = eventId => 'hive_event_sent:' + eventId;
  async function enqueue(kind, data) {
    const timestamp = now();
    const job = { id: uuid(), kind, data, attempts: 0, queued_at: new Date(timestamp).toISOString() };
    if (!validJob(job)) throw new TypeError('Invalid queue job');
    await store.enqueue(job, timestamp);
    logger.log('QUEUED ' + kind);
    queueDiagnostic(job, 'ENQUEUED');
    return job.id;
  }
  async function queueDepth() {
    const [pending, processing, dead] = await Promise.all([
      cache(['ZCARD', store.keys.pending]), cache(['ZCARD', store.keys.processing]),
      cache(['LLEN', store.keys.dead]),
    ]);
    return { pending: pending || 0, processing: processing || 0, dead: dead || 0 };
  }
  async function processClaim(claim) {
    let job;
    try { job = JSON.parse(claim.raw); } catch { /* quarantine below */ }
    if (!validJob(job)) {
      const moved = await store.quarantine(claim);
      logger.warn(moved ? 'QUEUE MALFORMED member quarantined' : 'QUEUE MALFORMED claim no longer owned');
      return;
    }
    queueDiagnostic(job, 'CLAIMED');
    let lost = false, stopped = false, renewal = null;
    // Coalesce heartbeat and explicit ownership checks; stale owners cannot
    // renew or finalize. If Redis is unavailable, fail closed for this claim.
    function renew() {
      if (lost || stopped) return Promise.resolve(false);
      if (!renewal) {
        renewal = Promise.resolve().then(() => store.renew(claim)).then(ok => {
          if (!ok) lost = true;
          return !lost;
        }, () => { lost = true; return false; }).finally(() => { renewal = null; });
      }
      return renewal;
    }
    async function ensureLease() { if (!(await renew())) throw new LeaseLost(); }
    const heartbeat = timers.setInterval(() => { void renew(); }, Math.max(100, Math.floor(leaseMs / 3)));
    heartbeat?.unref?.();
    async function stopHeartbeat() {
      stopped = true;
      timers.clearInterval(heartbeat);
      if (renewal) await renewal;
    }
    async function hiveCall(fn, phase, data) {
      await ensureLease();
      try { await fn([data]); } catch (err) {
        queueDiagnostic(job, 'HIVE_CALL_FAILED', phase, err?.status);
        throw new HiveFailure(err, phase);
      }
      // A resolved upstream call does not prove final Hive ingestion.
      queueDiagnostic(job, 'HIVE_CALL_RESOLVED', phase);
      await ensureLease();
    }
    async function sendEvent(event, forced = false) {
      const key = cacheKey(event.event_id);

      const hasImage = [event.thumbnail_url, event.image_url]
        .some(value => typeof value === 'string' && value.trim());

      const marker = hasImage ? 'image-present:v1' : '1';
      const previous = forced ? null : await cache(['GET', key]);

      // Allow artwork enrichment even when the event was recently sent.
      // Legacy cache markers are treated as unknown artwork status.
      if (forced || previous == null ||
          (hasImage && previous !== marker)) {
        await hiveCall(pushEvents, 'event', event);
        await cache(['SET', key, marker, 'EX', String(eventTtl)]);
      } else {
        queueDiagnostic(job, 'EVENT_CACHE_SKIPPED', 'event');
      }
    }
    try {
      let failure, deferred = false;
      try {
        if (job.kind === 'event') await sendEvent(job.data);
        else {
          if (job.data.event && job.force_event && !job.event_reasserted) {
            // A dependency repair was requested. Acceptance is not proof of
            // persistence: persist the phase and wait before the next order POST.
            await sendEvent(job.data.event, true);
            job = { ...job, force_event: false, event_reasserted: true };
            deferred = true;
          } else if (job.data.event && !job.event_reasserted && !job.missing_event_retries) {
            await sendEvent(job.data.event);
          }
          // Dependency probes intentionally bypass the event cache, including
          // expired cache entries. Only the explicit repair above resends it.
          if (!deferred) await hiveCall(pushOrders, 'order', job.data.order);
        }
      } catch (err) {
        if (!(err instanceof HiveFailure)) throw err;
        failure = err;
      }
      // Refresh once more before stopping the heartbeat and finalizing.
      await ensureLease();
      await stopHeartbeat();
      if (lost) throw new LeaseLost();
      if (deferred) {
        // An accepted repair is a phase transition, not a failed attempt.
        // If the transition fails, the original receipt remains recoverable.
        const moved = await store.retry(claim, job, DEPENDENCY_WAIT_MS);
        logger.log(moved ? 'QUEUE event repair accepted; order deferred' : 'QUEUE DEFER claim no longer owned');
        queueDiagnostic(job, moved ? 'DEPENDENCY_DEFERRED' : 'DEFER_NOT_OWNED', 'order', undefined, DEPENDENCY_WAIT_MS);
        return;
      }
      if (!failure) {
        const acked = await store.ack(claim);
        logger.log(acked ? 'DELIVERED ' + job.kind : 'QUEUE ACK claim no longer owned');
        queueDiagnostic(job, acked ? 'ACKNOWLEDGED' : 'ACK_NOT_OWNED');
        return;
      }
      const err = failure.cause;
      const status = Number.isInteger(err?.status) ? err.status : null;
      const missing = failure.phase === 'order' && isMissingEventError(err, job);
      const attempts = job.attempts + 1;
      // Preserve raw API response in Redis for existing diagnostic/replay
      // compatibility, never print it in logs. No historical records changed.
      const updated = { ...job, attempts,
        last_error: status ? 'Hive ' + failure.phase + ' failed (' + status + ')' : 'Hive ' + failure.phase + ' request failed',
        response: err?.response ?? null };
      if (missing) {
        const prior = Number.isSafeInteger(job.missing_event_retries) && job.missing_event_retries > 0
          ? job.missing_event_retries : 0;
        updated.missing_event_retries = prior + 1;
        // First miss: allow eventual consistency to resolve without another
        // event write. Second miss: request one repair, then order-only probes.
        updated.force_event = prior >= 1 && !job.event_reasserted;
      }
      const permanent = status >= 400 && status < 500 && status !== 429 && !missing;
      if (permanent || attempts >= maxAttempts) {
        const moved = await store.deadLetter(claim, updated);
        logger.warn(moved ? 'DEAD LETTER ' + job.kind + ' attempt ' + attempts : 'QUEUE DEAD claim no longer owned');
        queueDiagnostic(updated, moved ? 'DEAD_LETTERED' : 'DEAD_NOT_OWNED', failure.phase, status);
      } else {
        const delay = missing ? DEPENDENCY_WAIT_MS + Math.max(0, Math.min(499, Math.floor(random() * 500))) :
          retryDelay(err, attempts, now(), random);
        const moved = await store.retry(claim, updated, delay);
        logger.warn(moved ? 'REQUEUED ' + job.kind + ' attempt ' + attempts + ' delay ' + delay : 'QUEUE RETRY claim no longer owned');
        queueDiagnostic(updated, moved ? 'REQUEUED' : 'RETRY_NOT_OWNED', failure.phase, status, delay);
      }
    } catch (err) {
      // Never delete or transition a claim after an ambiguous storage failure.
      // The expired receipt will be recovered by a subsequent worker tick.
      logger.warn(err instanceof LeaseLost ? 'QUEUE lease lost; recovery pending' : 'QUEUE processing interrupted; recovery pending');
      queueDiagnostic(job, err instanceof LeaseLost ? 'LEASE_LOST' : 'RECOVERY_PENDING');
    } finally { await stopHeartbeat(); }
  }
  let running = false;
  async function drainOnce() {
    if (running) return 0;
    running = true;
    try {
      const recovered = await store.recoverExpired();
      if (recovered) logger.warn('QUEUE recovered ' + recovered + ' expired claims');
      let count = 0;
      while (count < batchSize) {
        const claim = await store.claim();
        if (!claim) break;
        count++;
        await processClaim(claim);
      }
      return count;
    } finally { running = false; }
  }
  return Object.freeze({ enqueue, drainOnce, queueDepth });
}

// Preserve the public API consumed by server.js; tests inject dependencies.
let worker, timer;
function getWorker() {
  if (!queueEnabled) throw new Error('Queue disabled');
  if (!worker) {
    const store = createQueueStore({ redis, queueKey: QUEUE_KEY, leaseMs: LEASE_MS });
    worker = createQueueWorker({ store, redis, pushEvents, pushOrders,
      maxAttempts: MAX_ATTEMPTS, eventTtl: EVENT_TTL, leaseMs: LEASE_MS });
  }
  return worker;
}
export async function enqueue(kind, data) { return getWorker().enqueue(kind, data); }
export async function queueDepth() { return queueEnabled ? getWorker().queueDepth() : null; }
export function startWorker() {
  if (!queueEnabled) {
    console.warn('Queue disabled: falling back to inline delivery; writes can be lost on 429.');
    return;
  }
  if (timer) return;
  const active = getWorker();
  positive(TICK_MS, 'worker tick');
  timer = setInterval(() => {
    active.drainOnce().catch(() => console.error('Queue worker error; will retry next tick'));
  }, TICK_MS);
  console.log('Hive queue worker started (tick ' + TICK_MS + 'ms)');
}
