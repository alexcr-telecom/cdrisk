#!/usr/bin/env node
'use strict';
/**
 * Imports Asterisk flat-file queue_log(s) into the `queuelog` table.
 *
 *   node bin/import-queuelog.js dumps/queue_log*
 *   node bin/import-queuelog.js --tz Europe/Moscow /var/log/asterisk/queue_log
 *
 * Line format: epoch|callid|queuename|agent|event|data1|data2|data3[|data4|data5]
 * Epochs are UTC; they are stored as wall-clock time in the PBX timezone so the
 * rows line up with cdr.calldate / cel.eventtime (see config.data.pbxTimezone).
 */
const fs = require('fs');
const zlib = require('zlib');
const readline = require('readline');
const { config, getPool, query } = require('../lib/db');

const TZ = (config.data && config.data.pbxTimezone) || 'Europe/Moscow';
const fmt = new Intl.DateTimeFormat('sv-SE', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const toPbxTime = (epoch) => fmt.format(new Date(epoch * 1000));

function openLines(file) {
  const raw = fs.createReadStream(file);
  const stream = file.endsWith('.gz') ? raw.pipe(zlib.createGunzip()) : raw;
  return readline.createInterface({ input: stream, crlfDelay: Infinity });
}

function parseLine(line) {
  if (!line.trim()) return null;
  const p = line.split('|');
  if (p.length < 5) return null;
  const epoch = Number(p[0]);
  if (!Number.isFinite(epoch) || epoch < 1000000000) return null;
  return {
    time: toPbxTime(epoch),
    callid: p[1] || '',
    queuename: p[2] || '',
    agent: p[3] || '',
    event: p[4] || '',
    data1: p[5] || '', data2: p[6] || '', data3: p[7] || '',
    data4: p[8] || '', data5: p[9] || '',
  };
}

const keyOf = (r) => [r.time, r.callid, r.event, r.data1].join('');

async function main() {
  const args = process.argv.slice(2);
  const tzIdx = args.indexOf('--tz');
  if (tzIdx >= 0) args.splice(tzIdx, 2); // handled via config; kept for clarity
  const files = args.filter((a) => !a.startsWith('--'));
  if (!files.length) {
    console.error('usage: node bin/import-queuelog.js <queue_log files...>');
    process.exit(2);
  }

  // read everything first so we can de-duplicate against what is already stored
  const rows = [];
  for (const file of files) {
    if (!fs.existsSync(file)) { console.error(`[queuelog] missing: ${file}`); continue; }
    let n = 0;
    for await (const line of openLines(file)) {
      const r = parseLine(line);
      if (r) { rows.push(r); n++; }
    }
    console.log(`[queuelog] parsed ${n} rows from ${file}`);
  }
  if (!rows.length) { await getPool().end(); return; }

  const times = rows.map((r) => r.time).sort();
  const existing = new Set(
    (await query(
      'SELECT time, callid, event, data1 FROM queuelog WHERE time BETWEEN ? AND ?',
      [times[0], times[times.length - 1]]
    )).map(keyOf)
  );

  const fresh = [];
  const seen = new Set(existing);
  for (const r of rows) {
    const k = keyOf(r);
    if (seen.has(k)) continue;      // already imported, or duplicated across rotated files
    seen.add(k);
    fresh.push(r);
  }

  let inserted = 0;
  const CHUNK = 500;
  for (let i = 0; i < fresh.length; i += CHUNK) {
    const batch = fresh.slice(i, i + CHUNK);
    const values = batch.map((r) => [r.time, r.callid, r.queuename, '', r.agent, r.event,
      r.data1, r.data2, r.data3, r.data4, r.data5]);
    const [res] = await getPool().query(
      'INSERT INTO queuelog (time, callid, queuename, serverid, agent, event, data1, data2, data3, data4, data5) VALUES ?',
      [values]
    );
    inserted += res.affectedRows;
  }

  const [[total]] = await getPool().query(
    'SELECT COUNT(*) n, MIN(time) mn, MAX(time) mx FROM queuelog'
  );
  console.log(
    `[queuelog] inserted ${inserted}, skipped ${rows.length - fresh.length} duplicate/known — ` +
    `table now ${total.n} rows (${total.mn} .. ${total.mx}), timezone ${TZ}`
  );
  await getPool().end();
}

main().catch((e) => {
  console.error('[queuelog] failed:', e.message);
  process.exit(1);
});
