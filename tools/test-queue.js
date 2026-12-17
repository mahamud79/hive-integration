import test from 'node:test';
import assert from 'node:assert/strict';

import { isMissingEventError } from '../src/queue.js';

const job = {
  kind: 'order',
  data: {
    event: { event_id: 'evt-123' },
    order: { event_id: 'evt-123' },
  },
};

test('detects a genuine missing-event error', () => {
  const err = {
    status: 422,
    response: {
      orders: {
        0: {
          event_id: [
            "No event exists with event_id 'evt-123'",
          ],
        },
      },
    },
  };

  assert.equal(isMissingEventError(err, job), true);
});

test('rejects unrelated validation errors', () => {
  const err = {
    status: 422,
    response: {
      orders: {
        0: { email: ['Invalid email'] },
      },
    },
  };

  assert.equal(isMissingEventError(err, job), false);
});

test('rejects non-422 errors', () => {
  assert.equal(
    isMissingEventError({ status: 500 }, job),
    false
  );
});

test('rejects errors for non-order jobs', () => {
  assert.equal(
    isMissingEventError(
      { status: 422, response: {} },
      { ...job, kind: 'event' }
    ),
    false
  );
});

test('rejects mismatched event and order IDs', () => {
  const invalidJob = {
    ...job,
    data: {
      ...job.data,
      order: { event_id: 'different-id' },
    },
  };

  assert.equal(
    isMissingEventError({ status: 422 }, invalidJob),
    false
  );
});
