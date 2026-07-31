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
 * Tie-breaker column for ordering cdr legs of one call.
 * The stock FreePBX `cdr` table has no `id` — it carries `sequence` instead.
 */
async function cdrOrderColumn() {
  const cols = await columnsOf('cdr');
  if (cols.includes('id')) return 'id';
  if (cols.includes('sequence')) return 'sequence';
  return 'calldate';
}

module.exports = { hasTable, hasCel, hasQueuelog, columnsOf, cdrOrderColumn };
