import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueueWorker } from '../src/queue.js';

function fixture() {
  const calls = [];
  const worker = createQueueWorker({
    store: { async recoverExpired() { calls.push('recover'); return 0; }, async claim() { calls.push('claim'); return null; } },
    redis: async () => { throw new Error('Unexpected cache request'); },
    pushEvents: async () => { throw new Error('Unexpected event delivery'); },
    pushOrders: async () => { throw new Error('Unexpected order delivery'); }
  });
  return { worker, calls };
}
test('legacy drain default preserves recovery and claim', async () => {
  const { worker, calls } = fixture(); assert.equal(await worker.drainOnce(), 0);
  assert.deepEqual(calls, ['recover', 'claim']);
});
test('scheduled drain can skip recovery without skipping claim', async () => {
  const { worker, calls } = fixture(); assert.equal(await worker.drainOnce({ recover: false }), 0);
  assert.deepEqual(calls, ['claim']);
  assert.equal(await worker.drainOnce({ recover: true }), 0);
  assert.deepEqual(calls, ['claim', 'recover', 'claim']);
});
