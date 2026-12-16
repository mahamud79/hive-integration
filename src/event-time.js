import { parseShowtimes, parseEventDate } from './parse-showtimes.js';

function validDateParts(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() + 1 === month && d.getUTCDate() === day;
}

function datePartsFrom(value, name) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const year = Number(value.year);
    const month = Number(value.month);
    const day = Number(value.day);
    if (validDateParts(year, month, day)) return { year, month, day };
  }
  if (typeof value === 'string') {
    const m = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      const parts = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
      if (validDateParts(parts.year, parts.month, parts.day)) return parts;
      throw new Error('event date is not a valid calendar date');
    }
  }
  const fromName = parseEventDate(name);
  return fromName && validDateParts(fromName.year, fromName.month, fromName.day) ? fromName : null;
}

function zonedParts(epochMs, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(formatter.formatToParts(new Date(epochMs))
    .filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
}

function localDateTimeToUtc(parts, timeZone) {
  // Validate the IANA timezone before attempting conversion.
  try { new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date()); }
  catch { throw new Error('event.timezone must be a valid IANA timezone'); }

  const target = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
  let guess = target;
  for (let i = 0; i < 4; i += 1) {
    const actual = zonedParts(guess, timeZone);
    const represented = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
    const delta = target - represented;
    guess += delta;
    if (delta === 0) break;
  }
  const check = zonedParts(guess, timeZone);
  if (check.year !== parts.year || check.month !== parts.month || check.day !== parts.day || check.hour !== parts.hour || check.minute !== parts.minute) {
    throw new Error('event local time does not exist in the supplied timezone (possible daylight-saving transition)');
  }
  return new Date(guess).toISOString();
}

/** Resolve start_at only from explicit source data; never invent a date or timezone. */
export function resolveEventStartAt(event) {
  if (typeof event?.start_at === 'string' && event.start_at.trim()) return event.start_at.trim();

  const name = typeof event?.name === 'string' ? event.name : '';
  const times = parseShowtimes(name);
  if (!times.start) return '';

  const date = datePartsFrom(event?.event_date ?? event?.date ?? event?.start_date, name);
  if (!date) return '';

  const timeZone = typeof event?.timezone === 'string' && event.timezone.trim()
    ? event.timezone.trim()
    : (typeof event?.venue?.timezone === 'string' ? event.venue.timezone.trim() : '');
  if (!timeZone) return '';

  return localDateTimeToUtc({ ...date, hour: times.start.hours, minute: times.start.minutes }, timeZone);
}
