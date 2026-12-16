import assert from 'node:assert/strict';
import { buildOrderPayload, buildEventPayload, ValidationError } from '../src/order-builder.js';

const base = {
  status: 'completed',
  order_id: 'SALE-1001',
  event: {
    event_id: 'product-1',
    name: 'Tipsy Rodeo',
    start_at: '2027-07-11T00:00:00.000Z',
    event_url: 'https://example.com/events/tipsy-rodeo',
  },
  user: { email: 'Customer@example.com' },
  currency: 'USD',
};

// The final order total may include fees/add-ons; never rewrite ticket unit price.
const feeCase = buildOrderPayload({
  ...base,
  items: [{ item_id: 'tier-ga', tier_id: 'ga', tier_name: 'General Admission', price: 20, quantity: 2 }],
  value: 47.5,
});
assert.equal(feeCase.items[0].price, 20);
assert.equal(feeCase.items[0].quantity, 2);
assert.equal(feeCase.value, 47.5);
assert.equal(feeCase.currency, 'USD');
assert.equal(feeCase.order_id, 'SALE-1001');

// Zero-priced ticket lines stay zero when the order total represents add-ons/fees.
const zeroTicket = buildOrderPayload({
  ...base,
  items: [{ item_id: 'free-tier', tier_id: 'free', tier_name: 'Complimentary', price: 0, quantity: 3 }],
  value: 12,
});
assert.equal(zeroTicket.items[0].price, 0);
assert.equal(zeroTicket.items[0].quantity, 3);
assert.equal(zeroTicket.value, 12);

// Multiple ticket tiers retain their independent IDs, prices and quantities.
const multiTier = buildOrderPayload({
  ...base,
  items: [
    { item_id: 'tier-a', tier_id: 'a', tier_name: 'Early Bird', price: 15, quantity: 2 },
    { item_id: 'tier-b', tier_id: 'b', tier_name: 'VIP', price: 35, quantity: 1 },
  ],
  value: 65,
});
assert.deepEqual(multiTier.items.map(x => [x.item_id, x.price, x.quantity]), [
  ['tier-a', 15, 2], ['tier-b', 35, 1],
]);

// Same stable item ID and same tier may be consolidated without changing totals.
const merged = buildOrderPayload({
  ...base,
  items: [
    { item_id: 'tier-a', tier_id: 'a', tier_name: 'Early Bird', price: 15, quantity: 1 },
    { item_id: 'tier-a', tier_id: 'a', tier_name: 'Early Bird', price: 15, quantity: 2 },
  ],
  value: 45,
});
assert.equal(merged.items.length, 1);
assert.equal(merged.items[0].quantity, 3);

assert.throws(() => buildOrderPayload({ ...base, items: [{ item_id: 'x', price: 10, quantity: 1 }], value: -1 }), ValidationError);
assert.throws(() => buildOrderPayload({ ...base, items: [{ item_id: 'x', price: 10, quantity: 1 }], value: 'not-a-number' }), ValidationError);
assert.throws(() => buildOrderPayload({ ...base, items: [{ item_id: 'x', price: 10, quantity: 1 }], value: 10, currency: 'US' }), ValidationError);


// Order and event builders resolve the same labelled showtime fallback.
const fallbackEvent = {
  event_id: 'product-fallback',
  name: 'Tipsy Rodeo (Doors 5:30PM Start 7:00PM)',
  event_date: '2027-07-10',
  timezone: 'America/Chicago',
  event_url: 'https://example.com/events/tipsy-rodeo',
};
const builtFallbackEvent = buildEventPayload(fallbackEvent);
const fallbackOrder = buildOrderPayload({
  ...base,
  event: fallbackEvent,
  items: [{ item_id: 'ga', price: 20, quantity: 1 }],
  value: 20,
});
assert.equal(fallbackOrder.event_id, builtFallbackEvent.event_id,
  'order and event must derive the same ID from the resolved event time');

assert.throws(() => buildOrderPayload({
  ...base,
  event: { ...fallbackEvent, timezone: undefined },
}), ValidationError, 'must not invent timezone for an order');

console.log('Order reconciliation tests passed: 9');
