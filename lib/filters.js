'use strict';
/**
 * Turns request query parameters into a parameterised WHERE clause over
 * `cdr_calls`. Every value goes in as a bound parameter — never interpolated.
 */

const DIRECTIONS = ['in', 'out', 'internal', 'unknown'];
const DISPOSITIONS = ['ANSWERED', 'NO ANSWER', 'BUSY', 'FAILED'];

const pad = (n) => String(n).padStart(2, '0');
const fmt = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
  `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/** Accepts "2026-07-01", "2026-07-01 08:30", "2026-07-01T08:30" -> datetime string. */
function parseDate(v, endOfDay = false) {
  if (!v) return null;
  const s = String(v).trim().replace('T', ' ');
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return endOfDay ? `${s} 23:59:59` : `${s} 00:00:00`;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) return `${s}:${endOfDay ? '59' : '00'}`;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s;
  return null;
}

/** Relative ranges used by the UI: 1d 7d 30d 90d today yesterday mtd all */
function relativeRange(name) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const back = (days) => new Date(startOfToday.getTime() - days * 86400000);
  switch (name) {
    case 'today':     return [fmt(startOfToday), fmt(now)];
    case 'yesterday': return [fmt(back(1)), fmt(new Date(startOfToday.getTime() - 1000))];
    case '1d':        return [fmt(new Date(now.getTime() - 86400000)), fmt(now)];
    case '7d':        return [fmt(back(6)), fmt(now)];
    case '30d':       return [fmt(back(29)), fmt(now)];
    case '90d':       return [fmt(back(89)), fmt(now)];
    case 'mtd':       return [fmt(new Date(now.getFullYear(), now.getMonth(), 1)), fmt(now)];
    case 'all':       return [null, null];
    default:          return null;
  }
}

const listParam = (v) =>
  (Array.isArray(v) ? v : String(v == null ? '' : v).split(','))
    .map((s) => String(s).trim())
    .filter(Boolean);

/**
 * @returns {{where:string, params:any[], range:{from:string|null,to:string|null}, applied:object}}
 */
function buildFilter(q = {}) {
  const cond = [];
  const params = [];
  const applied = {};

  let from = parseDate(q.from);
  let to = parseDate(q.to, true);
  if (!from && !to && q.range) {
    const r = relativeRange(q.range);
    if (r) { [from, to] = r; applied.range = q.range; }
  }
  if (from) { cond.push('c.calldate >= ?'); params.push(from); }
  if (to) { cond.push('c.calldate <= ?'); params.push(to); }

  const inList = (field, key, allowed) => {
    const vals = listParam(q[key]).filter((v) => !allowed || allowed.includes(v));
    if (!vals.length) return;
    cond.push(`c.${field} IN (${vals.map(() => '?').join(',')})`);
    params.push(...vals);
    applied[key] = vals;
  };

  inList('direction', 'direction', DIRECTIONS);
  inList('disposition', 'disposition', DISPOSITIONS);
  inList('queue', 'queue');
  inList('agent', 'agent');
  inList('trunk', 'trunk');
  inList('did', 'did');

  if (q.src) { cond.push('c.src LIKE ?'); params.push(`%${q.src}%`); applied.src = q.src; }
  if (q.dst) { cond.push('c.dst LIKE ?'); params.push(`%${q.dst}%`); applied.dst = q.dst; }

  // internal extension anywhere in the call: as the agent, the caller or the callee
  const exts = listParam(q.extension);
  if (exts.length) {
    const ph = exts.map(() => '?').join(',');
    cond.push(`(c.agent IN (${ph}) OR c.src IN (${ph}) OR c.dst IN (${ph}))`);
    params.push(...exts, ...exts, ...exts);
    applied.extension = exts;
  }

  // free-text: any of the number/name/id columns
  if (q.search) {
    const s = `%${String(q.search).trim()}%`;
    cond.push('(c.src LIKE ? OR c.dst LIKE ? OR c.did LIKE ? OR c.src_name LIKE ? OR c.agent LIKE ? OR c.linkedid LIKE ?)');
    params.push(s, s, s, s, s, s);
    applied.search = q.search;
  }

  if (q.minDuration) {
    const n = parseInt(q.minDuration, 10);
    if (n > 0) { cond.push('c.billsec >= ?'); params.push(n); applied.minDuration = n; }
  }
  if (q.maxDuration) {
    const n = parseInt(q.maxDuration, 10);
    if (n > 0) { cond.push('c.billsec <= ?'); params.push(n); applied.maxDuration = n; }
  }
  if (q.minWait) {
    const n = parseInt(q.minWait, 10);
    if (n > 0) { cond.push('c.waitsec >= ?'); params.push(n); applied.minWait = n; }
  }
  // страница пропущенных: как пришёл звонок и был ли перезвон
  if (q.via === 'queue') { cond.push("c.queue <> ''"); applied.via = 'queue'; }
  if (q.via === 'direct') { cond.push("c.queue = ''"); applied.via = 'direct'; }
  if (q.callback === 'yes') { cond.push('c.callback_at IS NOT NULL'); applied.callback = 'yes'; }
  if (q.callback === 'no') { cond.push('c.callback_at IS NULL'); applied.callback = 'no'; }

  if (q.hasRecording === '1') cond.push("c.recordingfile <> ''");
  if (q.queued === '1') cond.push("c.queue <> ''");
  if (q.transfers === '1') cond.push('c.transfers > 0');

  // business hours filter, e.g. hours=9-19 (local time)
  if (q.hours && /^\d{1,2}-\d{1,2}$/.test(q.hours)) {
    const [h1, h2] = q.hours.split('-').map(Number);
    cond.push('HOUR(c.calldate) BETWEEN ? AND ?');
    params.push(h1, Math.max(h1, h2 - 1));
    applied.hours = q.hours;
  }
  // weekdays=1,2,3 (1 = Monday .. 7 = Sunday)
  const dows = listParam(q.weekdays).map(Number).filter((n) => n >= 1 && n <= 7);
  if (dows.length) {
    cond.push(`WEEKDAY(c.calldate) + 1 IN (${dows.map(() => '?').join(',')})`);
    params.push(...dows);
    applied.weekdays = dows;
  }

  return {
    where: cond.length ? `WHERE ${cond.join(' AND ')}` : '',
    params,
    range: { from, to },
    applied,
  };
}

module.exports = { buildFilter, relativeRange, parseDate, DIRECTIONS, DISPOSITIONS };
