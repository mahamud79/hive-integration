import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildOrderPayload,
  ValidationError,
} from '../src/order-builder.js';

const base = {
  status: 'completed',
  order_id: 'VALIDATION-TEST-001',
  event: {
    event_id: 'event-validation-1',
    name: 'Validation Test Event',
    start_at: '2027-07-11T00:00:00.000Z',
  },
  user: { email: 'Customer@example.com' },
  items: [
    {
      item_id: 'tier-ga',
      tier_id: 'ga',
      tier_name: 'General Admission',
      price: 20,
      quantity: 1,
    },
  ],
  value: 20,
  currency: 'USD',
};

function build(overrides = {}) {
  return buildOrderPayload({ ...base, ...overrides });
}

test('normalizes valid email addresses', () => {
  const order = build({
    user: { email: ' Customer+tag@Example.COM ' },
  });

  assert.equal(order.user.email, 'customer+tag@example.com');
});

test('rejects malformed email addresses', () => {
  const invalidEmails = [
    'not-an-email',
    'customer@localhost',
    'customer@example.',
    'customer..name@example.com',
    'customer name@example.com',
  ];

  for (const email of invalidEmails) {
    assert.throws(
      () => build({ user: { email } }),
      ValidationError,
      `Expected rejection for ${email}`
    );
  }
});

test('accepts phone-only customers', () => {
  const order = build({
    user: { phone_number: ' +1 604 555 0100 ' },
  });

  assert.equal(order.user.phone_number, '+1 604 555 0100');
  assert.equal(Object.hasOwn(order.user, 'email'), false);
});

test('rejects customers without email or phone', () => {
  assert.throws(
    () => build({ user: {} }),
    ValidationError
  );
});

test('rejects invalid email even when phone is available', () => {
  assert.throws(
    () => build({
      user: {
        email: 'invalid-email',
        phone_number: '+1 604 555 0100',
      },
    }),
    ValidationError
  );
});

test('omits email consent when no decision was made', () => {
  const order = build({
    user: { email: 'customer@example.com' },
  });

  assert.equal(
    Object.hasOwn(order.user, 'is_email_opt_in'),
    false
  );
});

test('preserves explicit email opt-in', () => {
  const order = build({
    user: {
      email: 'customer@example.com',
      is_email_opt_in: true,
    },
  });

  assert.equal(order.user.is_email_opt_in, true);
});

test('does not unsubscribe without explicit confirmation', () => {
  const order = build({
    user: {
      email: 'customer@example.com',
      is_email_opt_in: false,
    },
  });

  assert.equal(
    Object.hasOwn(order.user, 'is_email_opt_in'),
    false
  );
});

test('allows explicit unsubscribe', () => {
  const order = build({
    user: {
      email: 'customer@example.com',
      is_email_opt_in: false,
      email_opt_in_explicit: true,
    },
  });

  assert.equal(order.user.is_email_opt_in, false);
});

test('merges identical duplicate item IDs', () => {
  const order = build({
    items: [
      {
        item_id: 'tier-a',
        tier_id: 'a',
        tier_name: 'Early Bird',
        price: 15,
        quantity: 1,
      },
      {
        item_id: 'tier-a',
        tier_id: 'a',
        tier_name: 'Early Bird',
        price: 15,
        quantity: 2,
      },
    ],
  });

  assert.equal(order.items.length, 1);
  assert.equal(order.items[0].quantity, 3);
});

test('rejects conflicting duplicate item IDs', () => {
  assert.throws(
    () => build({
      items: [
        {
          item_id: 'tier-a',
          tier_id: 'a',
          tier_name: 'Early Bird',
          price: 15,
          quantity: 1,
        },
        {
          item_id: 'tier-a',
          tier_id: 'b',
          tier_name: 'VIP',
          price: 35,
          quantity: 1,
        },
      ],
    }),
    ValidationError
  );
});

test('preserves distinct ticket item IDs', () => {
  const order = build({
    items: [
      { item_id: 'tier-a', tier_id: 'a', price: 15, quantity: 1 },
      { item_id: 'tier-b', tier_id: 'b', price: 35, quantity: 1 },
    ],
  });

  assert.deepEqual(
    order.items.map(item => item.item_id),
    ['tier-a', 'tier-b']
  );
});



test('rejects invalid TLDs and malformed domains', () => {
  const invalidEmails = [
    'customer@example.c0m',
    'customer@example.c-m',
    'customer@example.x',
    'customer@example;com',
    'customer@-example.com',
    'customer@example-.com',
    'customer@exam_ple.com',
    'cüstomer@example.com',
    'customer|tag@example.com',
    'customer@;uc.edu',
    'café@example.com',
    'customer@domain.c0m',
    'customer@domain.c',

  ];

  for (const email of invalidEmails) {
    assert.throws(
      () => build({ user: { email } }),
      ValidationError,
      `Expected rejection for ${email}`
    );
  }
});

test('converts internationalized domains to ASCII punycode', () => {
  const order = build({
    user: { email: 'Customer@bücher.de' },
  });

  assert.equal(
    order.user.email,
    'customer@xn--bcher-kva.de'
  );
});

test('rejects non-string email values', () => {
  const invalidValues = [123, false, {}, []];

  for (const email of invalidValues) {
    assert.throws(
      () => build({
        user: {
          email,
          phone_number: '+1 604 555 0100',
        },
      }),
      /user\.email must be a string/
    );
  }
});

test('rejects unsafe domain normalization', () => {
  const invalidEmails = [
    'customer@example.com/path',
    'customer@example.com?query',
    'customer@example.com#fragment',
    'customer@example.com\\path',
    'customer@%65xample.com',
    'customer@exam\tple.com',
    'customer@exam\nple.com',
    'customer@exam\rple.com',
    'customer@exam ple.com',
    'customer@exam\u200Bple.com',
    'customer@example.com:443'
  ];

  for (const email of invalidEmails) {
    assert.throws(
      () => build({ user: { email } }),
      ValidationError,
      'Expected malformed domain to be rejected'
    );
  }
});
