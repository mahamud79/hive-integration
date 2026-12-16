import assert from 'node:assert/strict';
import { resolveEventStartAt } from '../src/event-time.js';
import { buildEventPayload } from '../src/order-builder.js';

assert.equal(
  resolveEventStartAt({ name: 'Tipsy Rodeo (Doors 5:30PM Start 7:00PM)', event_date: '2027-07-10', timezone: 'America/Chicago' }),
  '2027-07-11T00:00:00.000Z',
  'explicit Doors/Start time should resolve using the event timezone',
);

assert.equal(
  resolveEventStartAt({ name: 'Tipsy Rodeo 5pm - 9pm', event_date: '2027-01-10', timezone: 'America/Chicago' }),
  '2027-01-10T23:00:00.000Z',
  'simple time range should use its first time as start',
);

assert.equal(
  resolveEventStartAt({ name: 'Tipsy Rodeo (Doors 5:30PM Start 7:00PM)', timezone: 'America/Chicago' }),
  '',
  'must not invent a date when source date is missing',
);

assert.equal(
  resolveEventStartAt({ name: 'Tipsy Rodeo (Doors 5:30PM Start 7:00PM)', event_date: '2027-07-10' }),
  '',
  'must not invent a timezone when source timezone is missing',
);

assert.throws(
  () => resolveEventStartAt({ name: 'Event Start 2:30AM', event_date: '2027-03-14', timezone: 'America/Chicago' }),
  /does not exist/,
  'reject nonexistent local time during DST spring-forward',
);

const built = buildEventPayload({
  name: 'Tipsy Rodeo (Doors 5:30PM Start 7:00PM)',
  event_date: '2027-07-10',
  timezone: 'America/Chicago',
  event_url: 'https://example.com/events/tipsy-rodeo',
});
assert.equal(built.start_at, '2027-07-11T00:00:00.000Z', 'event builder should integrate showtime resolution');

console.log('Event-time tests passed: 6');
