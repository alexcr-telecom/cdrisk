#!/usr/bin/env node
'use strict';
/**
 * cdrisk ETL — collapses per-leg `cdr` rows into one row per call (linkedid)
 * in `cdr_calls`, then enriches them from `cel` and `queuelog` when those exist.
 *
 *   node bin/etl.js                  incremental (last runs + overlap)
 *   node bin/etl.js --full           rebuild everything
 *   node bin/etl.js --since 2026-06-01 [--until 2026-07-01]
 *   node bin/etl.js --days 7         last 7 days
 *   node bin/etl.js --create-indexes add helper indexes to cdr/cel (see below)
 *
 * Compatibility: the SQL avoids window functions, REGEXP_REPLACE and JSON_VALUE,
 * so it runs on MariaDB 5.5 (FreePBX 13-15 / SNG7) as well as on 10.x.
 *
 * Large installations: work is done in date chunks (--chunk-days, default 1)
 * driven by the `calldate` index, with an overlap so calls that straddle a
 * chunk border are still aggregated from all of their legs.
 */
const fs = require('fs');
const path = require('path');
const { config, getPool, query, one, ROOT } = require('../lib/db');
const settings = require('../lib/settings');
const { peerExpr, fmtLocal, idJoin } = require('../lib/sql');
const env = require('../lib/env');

const esc = require('mysql2').escape;

const EXT_RE = config.dialplan.internalExtensionPattern || '^[0-9]{2,6}$';
const LOCAL_PREFIXES = (config.dialplan.localPrefixes || []).map((p) => `'${p}%'`);
const notLocal = LOCAL_PREFIXES.length
  ? `AND ${LOCAL_PREFIXES.map((p) => `${peerExpr('dstchannel')} NOT LIKE ${p}`).join(' AND ')}`
  : '';
const queueCtx = (config.dialplan.queueContexts || ['ext-queues']).map((c) => `'${c}'`).join(',');

// tie-breaker column when ordering the legs of one call: stock FreePBX cdr
// has no `id`, only `sequence`
let ORD = 'id';
// раскладка сырых таблиц (см. lib/env.js): заполняется в main()
let S = null;   // cdr
let CS = null;  // cel

/** nth tab-separated field of the packed "first leg" string */
const fld = (n) => `SUBSTRING_INDEX(SUBSTRING_INDEX(a.first_leg, '\\t', ${n}), '\\t', -1)`;

/* ------------------------------------------------------------ environment */

async function inspect() {
  const v = await one('SELECT VERSION() AS v');
  const tables = await query("SHOW TABLES LIKE 'cel'");
  const ql = await query("SHOW TABLES LIKE 'queuelog'");
  let queuelogRows = 0;
  if (ql.length) {
    const r = await one('SELECT COUNT(*) n FROM queuelog').catch(() => ({ n: 0 }));
    queuelogRows = r ? r.n : 0;
  }
  const cdrRows = await one(
    `SELECT table_rows n FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'cdr'`
  ).catch(() => null);
  return {
    version: v.v,
    hasCel: tables.length > 0,
    hasQueuelog: ql.length > 0 && queuelogRows > 0,
    cdrRows: cdrRows ? Number(cdrRows.n) : 0,
  };
}

async function ensureSchema(env, createIndexes) {
  const ddl = fs.readFileSync(path.join(ROOT, 'sql', 'schema.sql'), 'utf8');
  const statements = ddl
    .split(/;\s*$/m)
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);
  for (const stmt of statements) await query(stmt);

  // миграции для уже существующих установок (CREATE TABLE IF NOT EXISTS их не добавит)
  const migrations = [
    'ALTER TABLE cdr_calls ADD COLUMN `callback_at` datetime DEFAULT NULL',
    "ALTER TABLE cdr_calls ADD COLUMN `callback_type` varchar(8) NOT NULL DEFAULT ''",
    'ALTER TABLE cdr_calls ADD INDEX `missed` (`direction`,`disposition`,`calldate`)',
    'ALTER TABLE cdr_calls ADD INDEX `callback_at` (`callback_at`)',
  ];
  for (const sql of migrations) {
    try { await query(sql); } catch (e) {
      if (![1060, 1061, 1142, 1044].includes(e.errno)) throw e;   // колонка/индекс уже есть
    }
  }

  // These indexes speed the ETL up, but on a multi-million row cdr table
  // ALTER TABLE can lock writes for a long time — never do it behind the
  // operator's back, only on explicit --create-indexes.
  const idx = [
    'ALTER TABLE cdr ADD INDEX linkedid_idx (linkedid)',
    ...(env.hasCel ? ['ALTER TABLE cel ADD INDEX eventtime_idx (eventtime)'] : []),
  ];
  if (!createIndexes) {
    if (env.cdrRows > 2000000) {
      console.log(`[etl] cdr ≈ ${env.cdrRows.toLocaleString('en-US')} строк — вспомогательные индексы не создаются автоматически.`);
      console.log('[etl] при простое можно ускорить обработку: node bin/etl.js --create-indexes');
    }
    return;
  }
  for (const sql of idx) {
    try {
      console.log(`[etl] ${sql}`);
      await query(sql);
    } catch (e) {
      if (![1061, 1142, 1044].includes(e.errno)) throw e;   // duplicate / no rights
    }
  }
}

/* --------------------------------------------------------------- pass 1 -- */
/** Aggregates cdr legs into one row per linkedid for [from, to). */
async function loadCalls(from, to, overlapMinutes) {
  const START = `\`${S.start}\``;                        // calldate | start
  const CALLID = `\`${S.callId}\``;                      // linkedid | uniqueid
  // «главное» плечо: до Asterisk 12 linkedid нет, все плечи звонка равнозначны
  const MASTER = S.hasLinkedid ? '(uniqueid = linkedid)' : '1';
  const REC = settings.recordingExpr(S);

  const lower = from
    ? `AND ${START} >= DATE_SUB(${esc(from)}, INTERVAL ${overlapMinutes} MINUTE)`
    : '';
  const upper = to ? `AND ${START} < ${esc(to)}` : '';
  // legs whose call started before this chunk belong to the previous chunk
  const having = from ? `HAVING MIN(${START}) >= ${esc(from)}` : '';

  const sql = `
INSERT INTO cdr_calls
  (linkedid, calldate, enddate, direction, src, src_name, dst, did, trunk, queue, agent,
   disposition, duration, billsec, waitsec, legs, attempts, recordingfile)
SELECT
  a.linkedid,
  a.calldate,
  DATE_ADD(a.calldate, INTERVAL a.duration SECOND)          AS enddate,
  CASE
    WHEN ${fld(1)} NOT REGEXP '${EXT_RE}'   THEN 'in'
    WHEN a.out_trunk IS NOT NULL            THEN 'out'
    WHEN ${fld(5)} REGEXP '^[+]?[0-9]{7,}$' THEN 'out'
    WHEN ${fld(1)} REGEXP '${EXT_RE}'       THEN 'internal'
    ELSE 'unknown'
  END                                                       AS direction,
  COALESCE(NULLIF(${fld(2)}, ''), NULLIF(${fld(3)}, ''),
           SUBSTRING_INDEX(SUBSTRING_INDEX(${fld(4)}, '<', -1), '>', 1), '')  AS src,
  TRIM(BOTH '"' FROM TRIM(SUBSTRING_INDEX(${fld(4)}, '<', 1)))                AS src_name,
  ${fld(5)}                                                 AS dst,
  COALESCE(a.did, '')                                       AS did,
  COALESCE(CASE WHEN ${fld(1)} NOT REGEXP '${EXT_RE}' THEN ${fld(1)} END,
           a.out_trunk, '')                                 AS trunk,
  COALESCE(a.queue, '')                                     AS queue,
  COALESCE(a.agent, '')                                     AS agent,
  CASE WHEN a.any_answered THEN 'ANSWERED'
       WHEN a.any_busy     THEN 'BUSY'
       WHEN a.any_failed AND NOT a.any_noanswer THEN 'FAILED'
       ELSE 'NO ANSWER' END                                 AS disposition,
  a.duration, a.billsec,
  GREATEST(0, CAST(${fld(6)} AS SIGNED) - CAST(${fld(7)} AS SIGNED))          AS waitsec,
  a.legs, a.attempts,
  COALESCE(a.recordingfile, '')                             AS recordingfile
FROM (
  SELECT ${CALLID}                                          AS linkedid,
         MIN(${START})                                      AS calldate,
         COUNT(*)                                           AS legs,
         COUNT(DISTINCT dstchannel)                         AS attempts,
         MAX(duration)                                      AS duration,
         MAX(billsec)                                       AS billsec,
         MAX(disposition = 'ANSWERED')                      AS any_answered,
         MAX(disposition = 'BUSY')                          AS any_busy,
         MAX(disposition = 'FAILED')                        AS any_failed,
         MAX(disposition = 'NO ANSWER')                     AS any_noanswer,
         MAX(NULLIF(${S.opt('did')}, ''))                   AS did,
         MAX(NULLIF(${REC}, ''))                            AS recordingfile,
         -- очередь: контекст ext-queues либо приложение Queue (у FreePBX
         -- очередные звонки часто идут через from-internal)
         MAX(CASE WHEN dcontext IN (${queueCtx}) THEN dst
                  WHEN lastapp = 'Queue' AND lastdata <> ''
                       THEN SUBSTRING_INDEX(lastdata, ',', 1) END) AS queue,
         -- originating leg (uniqueid = linkedid, earliest start): packed as
         -- peer \\t src \\t cnum \\t clid \\t dst \\t duration \\t billsec
         SUBSTRING_INDEX(GROUP_CONCAT(
           CONCAT_WS('\\t', ${peerExpr('channel')}, src, ${S.opt('cnum')}, ${S.opt('clid')},
                     dst, duration, billsec)
           ORDER BY ${MASTER} DESC, ${START} ASC, ${ORD} ASC SEPARATOR '\\n'), '\\n', 1)
                                                            AS first_leg,
         -- extension that answered, longest talk time first
         SUBSTRING_INDEX(GROUP_CONCAT(
           CASE WHEN disposition = 'ANSWERED' AND dstchannel <> ''
                     AND ${peerExpr('dstchannel')} REGEXP '${EXT_RE}'
                THEN ${peerExpr('dstchannel')} END
           ORDER BY billsec DESC, ${ORD} ASC), ',', 1)      AS agent,
         -- first non-extension destination peer = the trunk we dialled out on
         SUBSTRING_INDEX(GROUP_CONCAT(
           CASE WHEN dstchannel <> ''
                     AND ${peerExpr('dstchannel')} NOT REGEXP '${EXT_RE}' ${notLocal}
                THEN ${peerExpr('dstchannel')} END
           ORDER BY ${START} ASC, ${ORD} ASC), ',', 1)     AS out_trunk
  FROM cdr
  WHERE 1 = 1 ${lower} ${upper}
  GROUP BY ${CALLID}
  ${having}
) a
ON DUPLICATE KEY UPDATE
  calldate = VALUES(calldate), enddate = VALUES(enddate), direction = VALUES(direction),
  src = VALUES(src), src_name = VALUES(src_name), dst = VALUES(dst), did = VALUES(did),
  trunk = VALUES(trunk), queue = VALUES(queue), agent = VALUES(agent),
  disposition = VALUES(disposition), duration = VALUES(duration), billsec = VALUES(billsec),
  waitsec = VALUES(waitsec), legs = VALUES(legs), attempts = VALUES(attempts),
  recordingfile = VALUES(recordingfile)`;

  const [res] = await getPool().query(sql);
  return res.affectedRows;
}

/* --------------------------------------------------------------- pass 2 -- */
/** CEL gives the exact ring/talk boundaries, hangup cause and transfers. */
async function enrichFromCel(from, to) {
  const cond = [];
  if (from) cond.push(`eventtime >= ${esc(from)}`);
  if (to) cond.push(`eventtime < ${esc(to)}`);
  const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';

  // JSON parsed with string functions — MariaDB 5.5 has no JSON_VALUE
  const jsonNum = (col, key) =>
    `CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(${col}, '"${key}":', -1), ',', 1) AS SIGNED)`;
  const jsonStr = (col, key) =>
    `SUBSTRING_INDEX(SUBSTRING_INDEX(${col}, '"${key}":"', -1), '"', 1)`;

  const CELID = `\`${CS.callId}\``;                       // linkedid | uniqueid
  const CELMASTER = CS.hasLinkedid ? 'uniqueid = linkedid' : '1';

  const sql = `
UPDATE cdr_calls c
JOIN (
  SELECT ${idJoin(CELID)}                                                     AS linkedid,
         MIN(eventtime)                                                       AS start_at,
         MAX(eventtime)                                                       AS end_at,
         MIN(CASE WHEN eventtype = 'BRIDGE_ENTER' AND ${CELMASTER}
                  THEN eventtime END)                                         AS bridge_at,
         SUM(eventtype IN ('ATTENDEDTRANSFER','BLINDTRANSFER'))                AS transfers,
         MAX(CASE WHEN eventtype = 'HANGUP' AND ${CELMASTER}
                  THEN extra END)                                             AS hup,
         MAX(CASE WHEN eventtype = 'CHAN_START' AND ${CELMASTER}
                  THEN channame END)                                          AS master_chan
  FROM cel
  ${where}
  GROUP BY ${CELID}
) e ON e.linkedid = c.linkedid
SET c.enddate     = e.end_at,
    c.transfers   = LEAST(127, COALESCE(e.transfers, 0)),
    c.waitsec     = GREATEST(0, TIMESTAMPDIFF(SECOND, e.start_at,
                      COALESCE(CASE WHEN c.disposition = 'ANSWERED' THEN e.bridge_at END, e.end_at))),
    c.hangupcause = COALESCE(${jsonNum('e.hup', 'hangupcause')}, 0),
    c.hangup_by   = CASE
        WHEN e.hup IS NULL THEN ''
        WHEN ${jsonStr('e.hup', 'hangupsource')} = '' THEN ''
        WHEN ${jsonStr('e.hup', 'hangupsource')} = e.master_chan THEN 'caller'
        WHEN ${jsonStr('e.hup', 'hangupsource')} LIKE 'dialplan%' THEN 'system'
        ELSE 'callee' END`;
  const [res] = await getPool().query(sql);
  return res.affectedRows;
}

/* --------------------------------------------------------------- pass 3 -- */
/** queue_log carries the real hold time — better than anything cdr can give. */
async function enrichFromQueuelog(from, to) {
  const cond = [];
  if (from) cond.push(`time >= ${esc(from)}`);
  if (to) cond.push(`time < ${esc(to)}`);
  const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';

  const sql = `
UPDATE cdr_calls c
JOIN (
  SELECT ${idJoin('callid')} AS callid,
         MAX(CASE WHEN event = 'CONNECT' THEN CAST(data1 AS SIGNED) END)  AS hold,
         MAX(CASE WHEN event = 'ABANDON' THEN CAST(data3 AS SIGNED) END)  AS abandon_wait,
         MAX(CASE WHEN event = 'EXITWITHTIMEOUT' THEN CAST(data3 AS SIGNED) END) AS timeout_wait
  FROM queuelog
  ${where}
  GROUP BY callid
) q ON q.callid = c.linkedid
SET c.waitsec = COALESCE(q.hold, q.abandon_wait, q.timeout_wait, c.waitsec)
WHERE c.queue <> ''`;
  const [res] = await getPool().query(sql);
  return res.affectedRows;
}

/* --------------------------------------------------------------- pass 4 -- */
/**
 * Пропущенный входящий считается закрытым, если после него по тому же номеру
 * состоялся разговор: мы перезвонили (исходящий) либо клиент дозвонился сам
 * (входящий). Номера сравниваем по последним 9 цифрам — формат в CDR гуляет
 * (+7…, 8…, 0…), а RIGHT() работает одинаково на всех версиях MySQL.
 */
async function findCallbacks(from, to, hours, tailDigits) {
  const range = [];
  if (from) range.push(`m.calldate >= ${esc(from)}`);
  if (to) range.push(`m.calldate < ${esc(to)}`);
  const where = range.length ? `AND ${range.join(' AND ')}` : '';

  // сбрасываем прежний результат в окне — перезвон мог быть отменён пересчётом
  await query(
    `UPDATE cdr_calls m SET m.callback_at = NULL, m.callback_type = ''
     WHERE m.direction = 'in' AND m.disposition <> 'ANSWERED' ${where.replace(/^AND /, 'AND ')}`
  );

  const sql = `
UPDATE cdr_calls m
JOIN (
  SELECT k.linkedid,
         MIN(k.calldate) AS cb_at,
         SUBSTRING_INDEX(GROUP_CONCAT(k.direction ORDER BY k.calldate ASC), ',', 1) AS cb_type
  FROM (
    SELECT m2.linkedid, c.calldate, c.direction
    FROM cdr_calls m2
    JOIN cdr_calls c
      ON c.calldate > m2.calldate
     AND c.calldate <= DATE_ADD(m2.calldate, INTERVAL ${hours} HOUR)
     AND c.disposition = 'ANSWERED'
     AND ((c.direction = 'out' AND RIGHT(c.dst, ${tailDigits}) = RIGHT(m2.src, ${tailDigits}))
       OR (c.direction = 'in'  AND RIGHT(c.src, ${tailDigits}) = RIGHT(m2.src, ${tailDigits})))
    WHERE m2.direction = 'in' AND m2.disposition <> 'ANSWERED'
      AND CHAR_LENGTH(m2.src) >= ${tailDigits}
      ${where.replace(/\bm\./g, 'm2.')}
  ) k
  GROUP BY k.linkedid
) x ON x.linkedid = m.linkedid
SET m.callback_at = x.cb_at, m.callback_type = x.cb_type`;

  const [res] = await getPool().query(sql);
  return res.affectedRows;
}

/* ------------------------------------------------------------------ main */

const fmtDate = fmtLocal;   // в cdr лежит локальное время сервера, не UTC
const parseDate = (s) => new Date(String(s).replace(' ', 'T') + (s.length <= 10 ? 'T00:00:00' : ''));

async function main() {
  const args = process.argv.slice(2);
  const has = (f) => args.includes(f);
  const val = (f, d) => (has(f) ? args[args.indexOf(f) + 1] : d);

  const full = has('--full');
  const createIndexes = has('--create-indexes');
  const chunkDays = Math.max(1, parseInt(val('--chunk-days', '1'), 10));
  const callbackHours = Math.max(1, parseInt(val('--callback-hours',
    String((config.etl && config.etl.callbackHours) || 72)), 10));
  const tailDigits = Math.max(5, parseInt(String((config.etl && config.etl.numberTailDigits) || 9), 10));
  const overlapMin = Math.max(0, parseInt(val('--overlap-minutes', '120'), 10));
  const quiet = has('--quiet');

  const environment = await inspect();
  S = await env.cdrSchema();
  CS = environment.hasCel ? await env.celSchema() : { columns: [], hasLinkedid: false, callId: 'uniqueid' };
  ORD = S.order;
  console.log(`[etl] MariaDB/MySQL ${environment.version} · cel: ${environment.hasCel ? 'да' : 'нет'} · ` +
              `queue_log: ${environment.hasQueuelog ? 'да' : 'нет'}`);
  console.log(`[etl] cdr: ${S.flavour}, начало = ${S.start}, звонок = ${S.callId}` +
              `${S.hasLinkedid ? '' : ' (linkedid нет — группируем по uniqueid)'}, порядок плеч = ${ORD}`);
  await ensureSchema(environment, createIndexes);
  await query('SET SESSION group_concat_max_len = 1048576');

  // ---- period
  let since = val('--since', null);
  const until = val('--until', null);
  const days = val('--days', null);

  if (full) {
    await query('TRUNCATE TABLE cdr_calls');
  } else if (days) {
    const d = new Date(Date.now() - parseInt(days, 10) * 86400000);
    since = fmtDate(d);
  } else if (!since) {
    const row = await one('SELECT MAX(calldate) AS m FROM cdr_calls');
    if (row && row.m) {
      const d = new Date(String(row.m).replace(' ', 'T'));
      d.setDate(d.getDate() - (config.etl.overlapDays || 2));
      since = fmtDate(d);
    }
  }
  if (!since) {
    const row = await one(`SELECT MIN(\`${S.start}\`) AS m FROM cdr`);
    since = row && row.m ? String(row.m) : fmtDate(new Date(Date.now() - 30 * 86400000));
  }
  const endRow = await one(`SELECT MAX(\`${S.start}\`) AS m FROM cdr`);
  const end = until ? parseDate(until) : new Date(new Date(String(endRow.m).replace(' ', 'T')).getTime() + 1000);

  // ---- chunked run
  const t0 = Date.now();
  let cursor = parseDate(since);
  let merged = 0;
  let cel = 0;
  let ql = 0;
  let callbacks = 0;
  let chunks = 0;

  while (cursor < end) {
    const next = new Date(Math.min(cursor.getTime() + chunkDays * 86400000, end.getTime()));
    const from = fmtDate(cursor);
    const to = fmtDate(next);
    const ct = Date.now();

    const n = await loadCalls(from, to, overlapMin);
    merged += n;
    if (environment.hasCel) cel += await enrichFromCel(from, to);
    if (environment.hasQueuelog) ql += await enrichFromQueuelog(from, to);
    callbacks += await findCallbacks(from, to, callbackHours, tailDigits);
    chunks += 1;

    if (!quiet) {
      process.stdout.write(
        `\r[etl] ${from.slice(0, 10)} … ${to.slice(0, 10)}  звонков: ${merged}` +
        `  (${Math.round((Date.now() - ct))} мс/чанк)          `
      );
    }
    cursor = next;
  }
  if (!quiet) process.stdout.write('\n');

  const total = await one('SELECT COUNT(*) n, MIN(calldate) mn, MAX(calldate) mx FROM cdr_calls');
  await query(
    "INSERT INTO cdr_calls_state (k,v) VALUES ('last_run', ?) ON DUPLICATE KEY UPDATE v = VALUES(v)",
    [new Date().toISOString()]
  );

  console.log(
    `[etl] ${full ? 'полный пересчёт' : `с ${since}`} · чанков: ${chunks} · строк сводки: ${merged}` +
    (environment.hasCel ? ` · cel: ${cel}` : '') + (environment.hasQueuelog ? ` · queue_log: ${ql}` : '') +
    ` · перезвонов найдено: ${callbacks}` +
    ` · всего звонков: ${total.n} (${total.mn} .. ${total.mx}) за ${Math.round((Date.now() - t0) / 1000)} с`
  );
  await getPool().end();
}

main().catch(async (e) => {
  console.error('[etl] ошибка:', e.sqlMessage || e.message);
  await getPool().end().catch(() => {});
  process.exit(1);
});
