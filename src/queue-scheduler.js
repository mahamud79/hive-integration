// Process-local scheduler. Redis remains the durable source of truth.
// Wake-ups are hints only; periodic polling also covers retries and other writers.
export class QueueAuthorizationDeferred extends Error { constructor() { super('Queue authorization deferred'); } }

export function createQueueScheduler({ drain, minMs = 1000, idleMaxMs = 60000,
  recoveryMs = 60000, errorMinMs = 5000, errorMaxMs = 120000,
  now = () => performance.now(), timers = { setTimeout, clearTimeout },
  onError = () => {} } = {}) {
  const validMs = n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;
  if (typeof drain !== 'function' || ![minMs, idleMaxMs, recoveryMs, errorMinMs, errorMaxMs].every(validMs) ||
      idleMaxMs < minMs || recoveryMs < minMs || errorMinMs < minMs || errorMaxMs < errorMinMs) {
    throw new TypeError('Invalid queue scheduler configuration');
  }
  let timer = null, due = Infinity, running = false, stopped = false, wakePending = false;
  let idleDelay = minMs, errorDelay = 0, authorizationCooldown = false, nextRecovery = now();
  function schedule(delay) {
    if (stopped) return;
    const ms = Math.max(0, Math.ceil(delay));
    const target = now() + ms;
    if (timer !== null && due <= target) return;
    if (timer !== null) timers.clearTimeout(timer);
    due = target;
    timer = timers.setTimeout(() => {
      timer = null;
      due = Infinity;
      return run();
    }, ms);
  }
  async function run() {
    if (stopped || running) return;
    running = true;
    wakePending = false;
    const started = now();
    const recover = started >= nextRecovery;
    let delay;
    try {
      const count = await drain({ recover });
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid queue drain count');
      if (recover) nextRecovery = started + recoveryMs;
      errorDelay = 0;
      authorizationCooldown = false;
      if (count > 0 || wakePending) {
        idleDelay = minMs;
        delay = wakePending ? 0 : minMs;
      } else {
        idleDelay = Math.min(idleMaxMs, idleDelay * 2);
        delay = idleDelay;
      }
      delay = Math.min(delay, Math.max(0, nextRecovery - now()));
    } catch (err) {
      if (err instanceof QueueAuthorizationDeferred) {
        authorizationCooldown = true;
        errorDelay = 0;
        idleDelay = minMs;
        if (recover) nextRecovery = started + recoveryMs;
        delay = Math.max(minMs, 60500);
        try { onError(delay, 'authorization'); } catch {}
        return;
      }
      authorizationCooldown = false;
      // Incoming wake-ups must not bypass a storage outage cooldown.
      errorDelay = errorDelay ? Math.min(errorMaxMs, errorDelay * 2) : errorMinMs;
      idleDelay = minMs;
      delay = errorDelay;
      try { onError(errorDelay); } catch { /* diagnostic callbacks cannot stop the scheduler */ }
    } finally {
      running = false;
      if (!stopped) schedule(delay);
    }
  }
  function wake() {
    if (stopped || errorDelay || authorizationCooldown) return;
    idleDelay = minMs;
    if (running) wakePending = true;
    else schedule(0);
  }
  function stop() {
    stopped = true;
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    due = Infinity;
  }
  schedule(minMs);
  return Object.freeze({ wake, stop });
}
