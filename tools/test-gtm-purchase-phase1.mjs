// Offline purchase mapping regression tests. Run from repo root.
// All storage, DOM and HTTP interactions are synthetic; no network is available.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const htmlArg = process.argv.find(arg => arg.startsWith('--html='));
const html = fs.readFileSync(htmlArg ? htmlArg.slice(7) : 'gtm/placed-order.html', 'utf8');
const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
assert.equal(scripts.length, 1, 'Expected exactly one script');
const script = new vm.Script(scripts[0][1], { filename: 'gtm/placed-order.html' });
const storage = (seed = {}) => {
  const data = new Map(Object.entries(seed));
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key)
  };
};
const event = {
  event_id: 'synthetic-event-a', name: 'Synthetic show A',
  event_url: 'https://example.invalid/shop/show-a?slot_id=synthetic-slot-a',
  start_at: '2027-02-26T19:00:00-05:00', timezone: 'America/New_York'
};
const entry = () => ({
  event: 'purchase', ecommerce: {
    sale_ref: 'SYNTHETIC-BOOKING-A', email: 'buyer@example.invalid',
    currency: 'USD', value: 70,
    items: [{ ticketed_event_id: event.event_id, item_name: event.name,
      event_url: event.event_url, start_at: event.start_at,
      timezone: event.timezone, item_id: 'synthetic-ticket-a', price: 35, quantity: 2 }]
  }
});
const seed = () => ({ hive_order_id: 'SYNTHETIC-BOOKING-A', hive_event: JSON.stringify(event),
  hive_email: 'buyer@example.invalid', hive_currency: 'USD' });
function setup(purchase, saved = {}, status = 202) {
  const calls = [];
  const localStorage = storage(saved);
  const sessionStorage = storage();
  const sandbox = {
    window: { dataLayer: [purchase] }, localStorage, sessionStorage,
    document: { querySelector: () => null }, URL,
    console: { log() {}, warn() {}, error() {} },
    fetch: async (url, options) => {
      assert.equal(url, 'https://hive-collector.onrender.com/collect/order');
      assert.equal(options.method, 'POST');
      calls.push(JSON.parse(options.body));
      return { ok: status >= 200 && status < 300, status, text: async () => '{}' };
    }
  };
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  return { calls, localStorage, sessionStorage, async run() {
    script.runInContext(context, { timeout: 1000 });
    await new Promise(resolve => setImmediate(resolve));
  }};
}
const cases = [
  ['valid-purchase', true, async () => {
    const x = setup(entry()); await x.run();
    assert.equal(x.calls.length, 1); assert.equal(x.calls[0].order_id, 'SYNTHETIC-BOOKING-A');
    assert.equal(x.calls[0].items[0].quantity, 2); assert.equal(x.calls[0].currency, 'USD');
    assert.equal(x.calls[0].status, 'completed');
  }],
  ['http-422-preserves-storage', true, async () => {
    const x = setup(entry(), seed(), 422); await x.run();
    assert.equal(x.calls.length, 1); assert.equal(x.localStorage.getItem('hive_order_id'), 'SYNTHETIC-BOOKING-A');
    assert.equal(x.sessionStorage.getItem('hive_purchase_status_SYNTHETIC-BOOKING-A'), null);
  }],
  ['same-tab-deduplication', true, async () => {
    const x = setup(entry(), seed()); await x.run(); await x.run();
    assert.equal(x.calls.length, 1); assert.equal(x.localStorage.getItem('hive_order_id'), null);
  }],
  ['top-level-userEmail-probe', false, async () => {
    const e = entry(); delete e.ecommerce.email; e.userEmail = 'buyer@example.invalid';
    const x = setup(e); await x.run(); assert.equal(x.calls.length, 1);
    assert.equal(x.calls[0].user.email, 'buyer@example.invalid');
  }],
  ['transaction-id-only-probe', false, async () => {
    const e = entry(); delete e.ecommerce.sale_ref; e.ecommerce.transaction_id = 'SYNTHETIC-TRANSACTION-A';
    const x = setup(e); await x.run(); assert.equal(x.calls.length, 1);
  }],
  ['separate-date-time-probe', false, async () => {
    const e = entry(); const item = e.ecommerce.items[0]; delete item.start_at;
    item.item_date = '2027-02-26'; item.item_time = '19:00';
    const x = setup(e); await x.run(); assert.equal(x.calls.length, 1);
  }],
  ['stale-event-isolation', false, async () => {
    const e = entry(); const old = { ...event, event_id: 'synthetic-event-old', name: 'Synthetic old show',
      start_at: '2027-02-25T19:00:00-05:00', event_url: 'https://example.invalid/shop/old?slot_id=old' };
    const x = setup(e, { ...seed(), hive_order_id: 'SYNTHETIC-OTHER-BOOKING', hive_event: JSON.stringify(old) });
    await x.run(); assert.equal(x.calls.length, 1); assert.equal(x.calls[0].event.event_id, event.event_id);
    assert.equal(x.calls[0].event.event_url, event.event_url);
  }],
  ['qty-alias-probe', false, async () => {
    const e = entry(); const item = e.ecommerce.items[0]; delete item.quantity; item.qty = 6; e.ecommerce.value = 210;
    const x = setup(e); await x.run(); assert.equal(x.calls.length, 1); assert.equal(x.calls[0].items[0].quantity, 6);
  }],
  ['products-array-probe', false, async () => {
    const e = entry(); e.ecommerce.products = e.ecommerce.items; delete e.ecommerce.items;
    const x = setup(e, seed()); await x.run(); assert.equal(x.calls.length, 1); assert.equal(x.calls[0].items[0].quantity, 2);
  }],
  ['canonical-email-precedence', true, async () => {
    const e = entry(); e.userEmail = 'other@example.invalid';
    const x = setup(e); await x.run(); assert.equal(x.calls.length, 1);
    assert.equal(x.calls[0].user.email, 'buyer@example.invalid');
  }],
  ['canonical-quantity-precedence', true, async () => {
    const e = entry(); e.ecommerce.items[0].qty = 9;
    const x = setup(e); await x.run(); assert.equal(x.calls.length, 1);
    assert.equal(x.calls[0].items[0].quantity, 2);
  }],
  ['canonical-items-precedence', true, async () => {
    const e = entry(); e.ecommerce.products = [{ ...e.ecommerce.items[0], quantity: 99 }];
    const x = setup(e); await x.run(); assert.equal(x.calls.length, 1);
    assert.equal(x.calls[0].items[0].quantity, 2);
  }],
  ['nested-userEmail-probe', false, async () => {
    const e = entry(); delete e.ecommerce.email; e.ecommerce.userEmail = 'buyer@example.invalid';
    const x = setup(e); await x.run(); assert.equal(x.calls.length, 1);
    assert.equal(x.calls[0].user.email, 'buyer@example.invalid');
  }],
  ['empty-items-products-no-storage', false, async () => {
    const e = entry(); e.ecommerce.products = e.ecommerce.items; e.ecommerce.items = [];
    const x = setup(e); await x.run(); assert.equal(x.calls.length, 1);
    assert.equal(x.calls[0].event.event_id, event.event_id); assert.equal(x.calls[0].items[0].quantity, 2);
  }],
  ['free-ticket-qty-alias', false, async () => {
    const e = entry(); const item = e.ecommerce.items[0]; delete item.quantity; item.qty = 3; item.price = 0; e.ecommerce.value = 0;
    const x = setup(e); await x.run(); assert.equal(x.calls.length, 1);
    assert.equal(x.calls[0].items[0].quantity, 3); assert.equal(x.calls[0].items[0].price, 0); assert.equal(x.calls[0].value, 0);
  }],
  ['mixed-tier-quantity-alias', false, async () => {
    const e = entry(); e.ecommerce.items.push({ ...e.ecommerce.items[0], item_id: 'synthetic-ticket-b', tier_id: 'synthetic-tier-b', price: 50, quantity: undefined, qty: 3 }); e.ecommerce.value = 220;
    const x = setup(e); await x.run(); assert.equal(x.calls.length, 1);
    assert.equal(x.calls[0].items.length, 2); assert.equal(x.calls[0].items[0].quantity, 2);
    assert.equal(x.calls[0].items[1].quantity, 3); assert.equal(x.calls[0].items[1].price, 50);
    assert.equal(x.calls[0].value, 220);
  }]
];
const baseline = process.argv.includes('--baseline');
const remaining = new Set(['transaction-id-only-probe', 'separate-date-time-probe', 'stale-event-isolation']);
let passed = 0, observed = 0, unexpected = 0;
for (const [name, baselinePass, run] of cases) {
  const expectedPass = baseline ? baselinePass : !remaining.has(name);
  let ok = true;
  let detail = '';
  try { await run(); } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error;
    ok = false; detail = error.message;
  }
  if (ok) passed++; else observed++;
  if (ok !== expectedPass) {
    unexpected++;
    console.error(`UNEXPECTED: ${name}: ${detail || 'passed but expected limitation'}`);
  } else {
    console.log(`${ok ? 'PASS' : 'EXPECTED LIMITATION'}: ${name}`);
  }
}
console.log(JSON.stringify({ mode: baseline ? 'baseline' : 'phase1', passed, observedLimitations: observed, unexpected, realNetworkRequests: 0 }, null, 2));
if (unexpected) process.exitCode = 1;
