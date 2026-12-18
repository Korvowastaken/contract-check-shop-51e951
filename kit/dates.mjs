// Calendar arithmetic on UTC dates. The scenario's virtual time is the only clock: callers pass virtual_now.
const dayStart = d => { const x = new Date(d); return Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate()); };
/** Whole days from `from` to `to` (the day of `from` is day 0). */
export const daysBetween = (from, to) => Math.round((dayStart(to) - dayStart(from)) / 86400000);
/** Is the date within [start, end] inclusive, by calendar day? */
export const inRange = (d, start, end) => dayStart(d) >= dayStart(start) && dayStart(d) <= dayStart(end);
export const isoDate = d => new Date(d).toISOString().slice(0, 10);
export const addDays = (d, n) => new Date(dayStart(d) + n * 86400000).toISOString().slice(0, 10);
