'use strict';
/**
 * Which optional tables this Asterisk actually has.
 *
 * FreePBX installs differ: `cel` is often absent (CEL not enabled), `queuelog`
 * is empty unless the queue log goes to the database. Everything that touches
 * those tables asks here first, so the app degrades instead of erroring.
 */
const { query } = require('./db');

const cache = new Map();
const TTL_MS = 60_000;

async function hasTable(name) {
  const hit = cache.get(name);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value = false;
  try {
    const rows = await query('SHOW TABLES LIKE ?', [name]);
    value = rows.length > 0;
  } catch {
    value = false;
  }
  cache.set(name, { value, at: Date.now() });
  return value;
}

const hasCel = () => hasTable('cel');
const hasQueuelog = () => hasTable('queuelog');

/** Columns of a table, cached. */
async function columnsOf(table) {
  const key = `cols:${table}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value = [];
  try {
    const rows = await query(`SHOW COLUMNS FROM \`${table}\``);
    value = rows.map((r) => r.Field);
  } catch {
    value = [];
  }
  cache.set(key, { value, at: Date.now() });
  return value;
}

/**
 * Раскладка таблицы cdr. Она заметно разная у FreePBX и «голого» Asterisk:
 *
 *   FreePBX / cdr_mysql   calldate, linkedid, did, cnum, cnam, recordingfile, sequence
 *   cdr_adaptive_odbc     start (+ answer, end) — имена колонок = имена CDR-переменных
 *   Asterisk < 12         нет linkedid: один звонок = один uniqueid
 *
 * Всё, что читает сырой cdr, спрашивает имена колонок здесь и подставляет
 * заглушку ('' / NULL) там, где колонки нет.
 */
async function cdrSchema() {
  const key = 'schema:cdr';
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;

  const cols = await columnsOf('cdr');
  const has = (c) => cols.includes(c);
  const pick = (...names) => names.find(has) || null;

  const start = pick('calldate', 'start', 'eventtime') || 'calldate';
  const value = {
    columns: cols,
    start,                                     // время начала звонка
    answer: pick('answer'),                    // adaptive_odbc пишет их отдельно
    end: pick('end'),
    uniqueid: pick('uniqueid'),
    linkedid: pick('linkedid'),
    callId: pick('linkedid', 'uniqueid') || 'uniqueid',   // по чему группируем звонок
    hasLinkedid: has('linkedid'),
    did: pick('did', 'dnid'),
    cnum: pick('cnum'),
    cnam: pick('cnam'),
    clid: pick('clid'),
    order: pick('id', 'sequence') || start,    // тай-брейк при сортировке плеч
    flavour: has('recordingfile') || has('did') ? 'freepbx' : 'asterisk',
  };
  // выражение для колонки, которой может не быть: cdrSchema().opt('did') -> "did" | "''"
  value.opt = (name, fallback = "''") => (value[name] ? `\`${value[name]}\`` : fallback);

  cache.set(key, { value, at: Date.now() });
  return value;
}

/** У CEL до Asterisk 12 нет linkedid — тогда связываем по uniqueid. */
async function celSchema() {
  const key = 'schema:cel';
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const cols = await columnsOf('cel');
  const value = {
    columns: cols,
    hasLinkedid: cols.includes('linkedid'),
    callId: cols.includes('linkedid') ? 'linkedid' : 'uniqueid',
  };
  cache.set(key, { value, at: Date.now() });
  return value;
}

/**
 * Tie-breaker column for ordering cdr legs of one call.
 * The stock FreePBX `cdr` table has no `id` — it carries `sequence` instead.
 */
async function cdrOrderColumn() {
  return (await cdrSchema()).order;
}

module.exports = {
  hasTable, hasCel, hasQueuelog, columnsOf, cdrOrderColumn, cdrSchema, celSchema,
};
