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
const rec = require('../lib/recordings');

const esc = require('mysql2').escape;

const EXT_RE = config.dialplan.internalExtensionPattern || '^[0-9]{2,6}$';
// те же правила, что в SQL (lib/sql.js), но для строк в Node
const EXT_TEST = (v) => new RegExp(EXT_RE).test(String(v == null ? '' : v).trim());
const channelPeer = (ch) => {
  const tail = String(ch || '').split('/').pop() || '';
  if (String(ch || '').startsWith('Local/')) return tail.split(';')[0].split('@')[0];
  const i = tail.lastIndexOf('-');
  return i > 0 ? tail.slice(0, i) : tail;
};
const LOCAL_PREFIXES = (config.dialplan.localPrefixes || []).map((p) => `'${p}%'`);
const notLocal = LOCAL_PREFIXES.length
  ? `AND ${LOCAL_PREFIXES.map((p) => `${peerExpr('dstchannel')} NOT LIKE ${p}`).join(' AND ')}`
  : '';
const queueCtx = (config.dialplan.queueContexts || ['ext-queues']).map((c) => `'${c}'`).join(',');

/**
 * Причина отбоя (Q.850) приходит из CEL-события HANGUP. Если CEL выключен, её
 * можно писать в CDR прямо из диалплана — см. README, раздел «Причина отбоя»:
 *   Set(CDR(userfield)=cause=${HANGUPCAUSE})
 * Колонка задаётся в config.json → dialplan.hangupCauseField; принимается и
 * «16», и «cause=16», и «cause=16;что-то ещё».
 */
function hangupCauseExpr(schema) {
  const col = (config.dialplan || {}).hangupCauseField;
  if (!col || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(col)) return null;
  if (schema && schema.columns.length && !schema.columns.includes(col)) return null;
  // в строгом режиме CAST мусора — ошибка, поэтому сначала проверяем, что это цифры
  const txt = `SUBSTRING_INDEX(SUBSTRING_INDEX(\`${col}\`, 'cause=', -1), ';', 1)`;
  return `CASE WHEN ${txt} REGEXP '^[0-9]{1,3}$' THEN CAST(${txt} AS UNSIGNED) ELSE 0 END`;
}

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
  const CAUSE = hangupCauseExpr(S);

  const lower = from
    ? `AND ${START} >= DATE_SUB(${esc(from)}, INTERVAL ${overlapMinutes} MINUTE)`
    : '';
  const upper = to ? `AND ${START} < ${esc(to)}` : '';
  // legs whose call started before this chunk belong to the previous chunk
  const having = from ? `HAVING MIN(${START}) >= ${esc(from)}` : '';

  const sql = `
INSERT INTO cdr_calls
  (linkedid, calldate, enddate, direction, src, src_name, dst, did, trunk, queue, agent,
   disposition, duration, billsec, waitsec, legs, attempts, recordingfile, hangupcause)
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
  COALESCE(a.recordingfile, '')                             AS recordingfile,
  COALESCE(a.hangupcause, 0)                                AS hangupcause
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
         ${CAUSE ? `MAX(${CAUSE})` : '0'}                    AS hangupcause,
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
  recordingfile = VALUES(recordingfile), hangupcause = VALUES(hangupcause)`;

  const [res] = await getPool().query(sql);
  return res.affectedRows;
}

/* --------------------------------------------------------------- pass 2 -- */
/** CEL gives the exact ring/talk boundaries, hangup cause and transfers. */
async function enrichFromCel(from, to, overlapMinutes = 120) {
  // Звонок заканчивается позже, чем начался последний звонок чанка: без запаса
  // сверху HANGUP и CHAN_END остаются за границей окна, и у хвоста данных
  // пропадают время окончания, причина отбоя и время ожидания.
  const tail = Math.max(overlapMinutes, 12 * 60);
  const cond = [];
  if (from) cond.push(`eventtime >= DATE_SUB(${esc(from)}, INTERVAL ${overlapMinutes} MINUTE)`);
  if (to) cond.push(`eventtime < DATE_ADD(${esc(to)}, INTERVAL ${tail} MINUTE)`);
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
    c.hangupcause = COALESCE(${jsonNum('e.hup', 'hangupcause')}, c.hangupcause, 0),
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
async function enrichFromQueuelog(from, to, overlapMinutes = 120) {
  const tail = Math.max(overlapMinutes, 12 * 60);
  const cond = [];
  if (from) cond.push(`time >= DATE_SUB(${esc(from)}, INTERVAL ${overlapMinutes} MINUTE)`);
  if (to) cond.push(`time < DATE_ADD(${esc(to)}, INTERVAL ${tail} MINUTE)`);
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

/* --------------------------------------------------------------- pass 5 -- */
/**
 * Конференции ConfBridge/MeetMe.
 *
 * В CDR каждый участник — обычное плечо с lastapp = ConfBridge и комнатой в
 * lastdata; сессии как таковой в базе нет. Поэтому участники собираются в
 * сессии здесь, в Node: комната живёт, пока в ней кто-то есть, а пауза длиннее
 * conferenceGapSeconds означает, что мост разрушен и следующий вход — уже
 * новая сессия. Если есть CEL, времена входа/выхода берутся из APP_START /
 * APP_END (это ровно время в конференции), а bridge_id из softmix-моста
 * склеивает участников надёжнее любых эвристик.
 */
const CONF_APPS = ['ConfBridge', 'MeetMe'];

/** «room101,options» → room101 */
const roomOf = (data) => String(data || '').split(',')[0].trim();

async function loadConferences(from, to, overlapMinutes, hasCel, gapSeconds) {
  const START = `\`${S.start}\``;
  const CALLID = `\`${S.callId}\``;
  const apps = CONF_APPS.map((a) => esc(a)).join(',');
  const lower = from ? `AND ${START} >= DATE_SUB(${esc(from)}, INTERVAL ${overlapMinutes} MINUTE)` : '';
  const upper = to ? `AND ${START} < ${esc(to)}` : '';

  // 1. участники по CDR — есть всегда
  const legs = await query(`
    SELECT ${CALLID} AS linkedid, ${START} AS calldate, duration, billsec, channel, dst,
           src, ${S.opt('cnum')} AS cnum, ${S.opt('clid')} AS clid, lastdata,
           ${peerExpr('channel')} AS peer
    FROM cdr
    WHERE lastapp IN (${apps}) ${lower} ${upper}
    ORDER BY ${START}`);

  const members = new Map();   // channel+joined → участник
  const keyOf = (m) => `${m.channel}|${m.joined}`;
  const secs = (a, b) => Math.max(0, Math.round((new Date(b) - new Date(a)) / 1000));

  for (const l of legs) {
    // без CEL время в конференции неизвестно: считаем от ответа до конца плеча
    const start = new Date(String(l.calldate).replace(' ', 'T'));
    const joined = new Date(start.getTime() + Math.max(0, (l.duration - l.billsec)) * 1000);
    const leftat = new Date(start.getTime() + l.duration * 1000);
    const name = String(l.clid || '').replace(/ *<[^>]*>$/, '').replace(/^"|"$/g, '').trim();
    const m = {
      room: roomOf(l.lastdata) || String(l.dst || ''),
      exten: String(l.dst || ''),
      linkedid: l.linkedid, channel: l.channel, peer: l.peer || '',
      num: l.cnum || l.src || '', name: name && name !== l.src ? name : '',
      joined: fmtLocal(joined), leftat: fmtLocal(leftat),
      bridge: null, source: 'cdr',
    };
    m.seconds = secs(m.joined, m.leftat);
    members.set(keyOf(m), m);
  }

  // 2. CEL уточняет времена и даёт bridge_id — по нему участники склеиваются
  //    в сессию без эвристик
  if (hasCel) {
    const CELID = `\`${CS.callId}\``;
    // Хвост после окна обязателен: участники выходят позже, чем начался
    // последний звонок чанка, и без него сессия осталась бы «незакрытой».
    const tail = Math.max(overlapMinutes, 12 * 60);
    const cond = [];
    if (from) cond.push(`eventtime >= DATE_SUB(${esc(from)}, INTERVAL ${overlapMinutes} MINUTE)`);
    if (to) cond.push(`eventtime < DATE_ADD(${esc(to)}, INTERVAL ${tail} MINUTE)`);
    const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
    const events = await query(`
      SELECT eventtime, eventtype, channame, ${CELID} AS linkedid, appname, appdata,
             cid_num, cid_name, exten, extra
      FROM cel ${where}
      ORDER BY eventtime, id`);

    const byChannel = new Map();       // канал → участник (последний вход)
    const bridgeOf = new Map();        // канал → bridge_id softmix-моста
    for (const e of events) {
      const isConfApp = CONF_APPS.includes(e.appname);
      if ((e.eventtype === 'BRIDGE_ENTER' || e.eventtype === 'BRIDGE_EXIT')
          && /softmix/.test(e.extra || '')) {
        const id = /"bridge_id"\s*:\s*"([^"]+)"/.exec(e.extra || '');
        if (id) bridgeOf.set(e.channame, id[1]);
      }
      if (!isConfApp) continue;
      if (e.eventtype === 'APP_START' || e.eventtype === 'CONF_ENTER') {
        const name = String(e.cid_name || '').trim();
        byChannel.set(e.channame, {
          room: roomOf(e.appdata) || String(e.exten || ''),
          exten: String(e.exten || ''),
          linkedid: e.linkedid, channel: e.channame,
          peer: null,   // заполним из CDR-плеча, если оно есть
          num: e.cid_num || '', name: name && name !== e.cid_num ? name : '',
          joined: String(e.eventtime), leftat: null,
          bridge: null, source: 'cel',
        });
      } else if (e.eventtype === 'APP_END' || e.eventtype === 'CONF_EXIT') {
        const m = byChannel.get(e.channame);
        if (m && !m.leftat) {
          m.leftat = String(e.eventtime);
          m.bridge = bridgeOf.get(e.channame) || null;
          m.seconds = secs(m.joined, m.leftat);
          members.set(keyOf(m), m);
          byChannel.delete(e.channame);
          // CDR-приближение для того же канала больше не нужно
          for (const [k, v] of members) {
            if (v.source === 'cdr' && v.channel === m.channel
                && Math.abs(new Date(v.joined) - new Date(m.joined)) < 3600e3) members.delete(k);
          }
        }
      }
    }
    // участники, не вышедшие к концу окна (конференция ещё идёт)
    for (const m of byChannel.values()) {
      m.leftat = null;
      m.bridge = bridgeOf.get(m.channel) || null;
      m.seconds = 0;
      members.set(keyOf(m), m);
    }
  }

  if (!members.size) return { sessions: 0, members: 0 };

  // 3. сессии: сначала по bridge_id, остальных — по комнате и разрыву
  const all = [...members.values()].filter((m) => m.room);
  // недостающие peer/имя подтягиваем из CDR-плеча того же канала
  const byChan = new Map();
  for (const m of all) if (m.peer) byChan.set(m.channel, m);
  for (const m of all) if (!m.peer) m.peer = (byChan.get(m.channel) || {}).peer || channelPeer(m.channel);

  all.sort((a, b) => String(a.joined).localeCompare(String(b.joined)));
  const sessions = [];
  const byBridge = new Map();
  const openByRoom = new Map();

  for (const m of all) {
    if (m.bridge && byBridge.has(m.bridge)) { byBridge.get(m.bridge).members.push(m); continue; }
    const open = openByRoom.get(m.room);
    const gapOk = open && new Date(m.joined) - new Date(open.lastLeft) <= gapSeconds * 1000;
    if (open && gapOk && !(m.bridge && open.bridge && m.bridge !== open.bridge)) {
      open.members.push(m);
      if (m.bridge && !open.bridge) { open.bridge = m.bridge; byBridge.set(m.bridge, open); }
    } else {
      const s = { room: m.room, exten: m.exten, bridge: m.bridge, members: [m], lastLeft: m.leftat };
      sessions.push(s);
      openByRoom.set(m.room, s);
      if (m.bridge) byBridge.set(m.bridge, s);
    }
    const cur = openByRoom.get(m.room);
    const leftAt = m.leftat || m.joined;
    if (!cur.lastLeft || new Date(leftAt) > new Date(cur.lastLeft)) cur.lastLeft = leftAt;
  }

  // 4. метрики сессии и запись
  const rows = [];
  const memberRows = [];
  for (const s of sessions) {
    const started = s.members.reduce((a, m) => (a && a < m.joined ? a : m.joined), null);
    if (from && started < from) continue;             // сессия принадлежит прошлому чанку
    const openMember = s.members.some((m) => !m.leftat);
    const ended = openMember ? null
      : s.members.reduce((a, m) => (a && a > m.leftat ? a : m.leftat), null);
    // «ещё идёт»: конца нет, но длительность показываем по последнему событию
    const lastSeen = s.members.reduce(
      (a, m) => { const t = m.leftat || m.joined; return a && a > t ? a : t; }, null);
    const id = s.bridge || `${s.room}-${String(started).replace(/[^0-9]/g, '')}`;

    // пик одновременных участников — развёрткой событий входа/выхода
    const marks = [];
    for (const m of s.members) {
      marks.push([m.joined, 1]);
      marks.push([m.leftat || ended || lastSeen || m.joined, -1]);
    }
    marks.sort((a, b) => (String(a[0]).localeCompare(String(b[0])) || a[1] - b[1]));
    let cur = 0; let peak = 0;
    for (const [, d] of marks) { cur += d; if (cur > peak) peak = cur; }

    const internal = s.members.filter((m) => m.internal ?? EXT_TEST(m.peer || m.num)).length;
    rows.push({
      id, room: s.room, exten: s.exten, started,
      ended, duration: secs(started, ended || lastSeen),
      members: s.members.length, peak,
      talksec: s.members.reduce((a, m) => a + (m.seconds || 0), 0),
      internal, external: s.members.length - internal,
      source: s.members.some((m) => m.source === 'cel') ? 'cel' : 'cdr',
    });
    for (const m of s.members) {
      memberRows.push([id, m.linkedid || '', m.channel || '', m.peer || '', m.num || '',
        m.name || '', m.joined, m.leftat, m.seconds || 0, EXT_TEST(m.peer || m.num) ? 1 : 0]);
    }
  }
  if (!rows.length) return { sessions: 0, members: 0 };

  // 5. перезапись окна: пересчёт мог поменять границы сессий
  const ids = rows.map((r) => r.id);
  const ph = ids.map(() => '?').join(',');
  if (from && to) {
    const old = await query(
      'SELECT id FROM cdr_conferences WHERE started >= ? AND started < ?', [from, to]);
    const drop = [...new Set([...old.map((o) => o.id), ...ids])];
    for (let i = 0; i < drop.length; i += 200) {
      const b = drop.slice(i, i + 200);
      const p = b.map(() => '?').join(',');
      await query(`DELETE FROM cdr_conf_members WHERE conf_id IN (${p})`, b);
      await query(`DELETE FROM cdr_conferences WHERE id IN (${p})`, b);
    }
  } else {
    await query(`DELETE FROM cdr_conf_members WHERE conf_id IN (${ph})`, ids);
    await query(`DELETE FROM cdr_conferences WHERE id IN (${ph})`, ids);
  }

  await getPool().query(
    `INSERT INTO cdr_conferences
       (id, room, exten, started, ended, duration, members, peak, talksec, internal, external, source)
     VALUES ?`,
    [rows.map((r) => [r.id, r.room, r.exten, r.started, r.ended, r.duration, r.members,
      r.peak, r.talksec, r.internal, r.external, r.source])]
  );
  for (let i = 0; i < memberRows.length; i += 500) {
    await getPool().query(
      `INSERT INTO cdr_conf_members
         (conf_id, linkedid, channel, peer, num, name, joined, leftat, seconds, internal)
       VALUES ?`,
      [memberRows.slice(i, i + 500)]
    );
  }

  // 6. файл записи ищем на диске: в CDR его имени нет
  let recorded = 0;
  for (const r of rows) {
    const found = await rec.locateConference(r).catch(() => null);
    if (!found) continue;
    recorded += 1;
    await query('UPDATE cdr_conferences SET recordingfile = ? WHERE id = ?',
      [require('path').basename(found.path), r.id]);
  }

  return { sessions: rows.length, members: memberRows.length, recorded };
}

/* ------------------------------------------------------------------ main */

const fmtDate = fmtLocal;   // в cdr лежит локальное время сервера, не UTC
const parseDate = (s) => new Date(String(s).replace(' ', 'T') + (s.length <= 10 ? 'T00:00:00' : ''));

/**
 * Пересчёт запускается и по таймеру, и руками. Два процесса, обновляющие
 * cdr_calls одновременно, дают дедлок на InnoDB, поэтому берём блокировку в
 * самой БД: она снимается вместе с соединением, даже если процесс убили.
 */
async function acquireLock() {
  const conn = await getPool().getConnection();
  const [[row]] = await conn.query("SELECT GET_LOCK('cdrisk_etl', 0) AS got");
  if (!row || Number(row.got) !== 1) { conn.release(); return null; }
  return conn;                       // держим соединение до конца процесса
}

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
  // пауза, после которой вход в комнату считается новой конференцией
  const confGap = Math.max(0, parseInt(val('--conference-gap',
    String((config.etl && config.etl.conferenceGapSeconds) || 60)), 10));
  const quiet = has('--quiet');

  const lock = await acquireLock();
  if (!lock) {
    console.log('[etl] другой пересчёт уже идёт — выходим (это нормально при работе таймера)');
    await getPool().end();
    return;
  }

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
    await query('TRUNCATE TABLE cdr_conf_members');
    await query('TRUNCATE TABLE cdr_conferences');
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
  let confs = 0;
  let confMembers = 0;
  let chunks = 0;

  while (cursor < end) {
    const next = new Date(Math.min(cursor.getTime() + chunkDays * 86400000, end.getTime()));
    const from = fmtDate(cursor);
    const to = fmtDate(next);
    const ct = Date.now();

    const n = await loadCalls(from, to, overlapMin);
    merged += n;
    if (environment.hasCel) cel += await enrichFromCel(from, to, overlapMin);
    if (environment.hasQueuelog) ql += await enrichFromQueuelog(from, to, overlapMin);
    callbacks += await findCallbacks(from, to, callbackHours, tailDigits);
    const c = await loadConferences(from, to, overlapMin, environment.hasCel, confGap);
    confs += c.sessions; confMembers += c.members;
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
    (confs ? ` · конференций: ${confs} (участников ${confMembers})` : '') +
    ` · всего звонков: ${total.n} (${total.mn} .. ${total.mx}) за ${Math.round((Date.now() - t0) / 1000)} с`
  );
  await getPool().end();
}

main().catch(async (e) => {
  console.error('[etl] ошибка:', e.sqlMessage || e.message);
  await getPool().end().catch(() => {});
  process.exit(1);
});
