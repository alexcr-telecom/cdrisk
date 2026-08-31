'use strict';
const express = require('express');
const { query, one, config } = require('./db');
const { buildFilter, parseDate, relativeRange } = require('./filters');
const { peerExpr, EXT_RE, CAUSES, callWindow, idJoin } = require('./sql');
const auth = require('./auth');
const rec = require('./recordings');
const settings = require('./settings');
const env = require('./env');

const router = express.Router();
const T = 'cdr_calls';

/** buildFilter + the signed-in account's extension scope (when restricted). */
function filterFor(req, q) {
  const f = buildFilter(q || req.query);
  const s = auth.scopeSql(req.user, 'c');
  if (s.sql) {
    f.where = f.where ? `${f.where} AND ${s.sql}` : `WHERE ${s.sql}`;
    f.params.push(...s.params);
    f.applied.scope = auth.scopeList(req.user);
  }
  return f;
}

const num = (v, def, min, max) => {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(max, Math.max(min, n));
};

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// everything except the login endpoints and the health probe needs a session
router.use((req, res, next) => {
  if (req.path.startsWith('/auth/') || req.path === '/health') return next();
  return auth.requireAuth(req, res, next);
});

/* ------------------------------------------------------------------ meta -- */

router.get('/meta', asyncRoute(async (req, res) => {
  const [range, queues, agents, trunks, dids, names, state, extensions, rooms] = await Promise.all([
    one(`SELECT MIN(calldate) mn, MAX(calldate) mx, COUNT(*) calls FROM ${T}`),
    query(`SELECT queue AS v, COUNT(*) n FROM ${T} WHERE queue <> '' GROUP BY queue ORDER BY n DESC`),
    query(`SELECT agent AS v, COUNT(*) n FROM ${T} WHERE agent <> '' GROUP BY agent ORDER BY n DESC`),
    query(`SELECT trunk AS v, COUNT(*) n FROM ${T} WHERE trunk <> '' GROUP BY trunk ORDER BY n DESC`),
    query(`SELECT did AS v, COUNT(*) n FROM ${T} WHERE did <> '' GROUP BY did ORDER BY n DESC LIMIT 100`),
    // best-known display name per internal extension (from caller id of its own
    // calls). GROUP_CONCAT rather than ROW_NUMBER — MariaDB 5.5 compatible.
    query(`SELECT ext,
                  SUBSTRING_INDEX(GROUP_CONCAT(name ORDER BY n DESC SEPARATOR '\n'), '\n', 1) AS name
           FROM (
             SELECT src AS ext, src_name AS name, COUNT(*) n
             FROM ${T}
             WHERE src REGEXP '${EXT_RE}' AND src_name <> '' AND src_name <> src
             GROUP BY src, src_name
           ) z GROUP BY ext`),
    one(`SELECT v FROM cdr_calls_state WHERE k = 'last_run'`),
    // every internal extension seen in the data (agent, caller or callee)
    query(`SELECT v, SUM(n) AS n FROM (
             SELECT agent AS v, COUNT(*) n FROM ${T} WHERE agent <> '' GROUP BY agent
             UNION ALL
             SELECT src, COUNT(*) FROM ${T} WHERE src REGEXP '${EXT_RE}' GROUP BY src
             UNION ALL
             SELECT dst, COUNT(*) FROM ${T} WHERE dst REGEXP '${EXT_RE}' AND queue = '' GROUP BY dst
           ) z GROUP BY v ORDER BY n DESC`),
    // комнаты конференций для фильтра (таблицы может ещё не быть)
    query(`SELECT room AS v, COUNT(*) n FROM cdr_conferences
           GROUP BY room ORDER BY n DESC LIMIT 100`).catch(() => []),
  ]);

  res.json({
    range,
    queues,
    agents,
    extensions,
    trunks,
    dids,
    extNames: Object.fromEntries(names.map((r) => [r.ext, r.name])),
    rooms,
    hasConferences: rooms.length > 0,
    causes: CAUSES,
    lastEtl: state ? state.v : null,
    ui: config.ui,
  });
}));

/* --------------------------------------------------------------- summary -- */

const KPI_SELECT = `
  COUNT(*)                                                        AS total,
  SUM(c.disposition = 'ANSWERED')                                 AS answered,
  SUM(c.disposition = 'NO ANSWER')                                AS noanswer,
  SUM(c.disposition = 'BUSY')                                     AS busy,
  SUM(c.disposition = 'FAILED')                                   AS failed,
  SUM(c.direction = 'in')                                         AS inbound,
  SUM(c.direction = 'out')                                        AS outbound,
  SUM(c.direction = 'internal')                                   AS internal,
  COALESCE(SUM(c.billsec), 0)                                     AS talksec,
  COALESCE(ROUND(AVG(CASE WHEN c.disposition = 'ANSWERED' THEN c.billsec END)), 0) AS acd,
  COALESCE(ROUND(AVG(CASE WHEN c.disposition = 'ANSWERED' THEN c.waitsec END)), 0) AS asa,
  COALESCE(MAX(c.waitsec), 0)                                     AS maxwait,
  SUM(c.queue <> '')                                              AS queued,
  SUM(c.queue <> '' AND c.disposition <> 'ANSWERED')              AS abandoned,
  SUM(c.disposition = 'ANSWERED' AND c.waitsec <= 20)             AS within20,
  SUM(c.recordingfile <> '')                                      AS recorded,
  SUM(c.transfers > 0)                                            AS transferred,
  COUNT(DISTINCT c.src)                                           AS uniq_src`;

router.get('/summary', asyncRoute(async (req, res) => {
  const f = filterFor(req);
  const current = await one(`SELECT ${KPI_SELECT} FROM ${T} c ${f.where}`, f.params);

  // same-length window immediately before the current one, for trend arrows
  let previous = null;
  if (f.range.from && f.range.to) {
    const a = new Date(f.range.from.replace(' ', 'T'));
    const b = new Date(f.range.to.replace(' ', 'T'));
    const span = b - a;
    const prevQuery = {
      ...req.query,
      range: undefined,
      from: new Date(a - span - 1000).toISOString().slice(0, 19).replace('T', ' '),
      to: new Date(a - 1000).toISOString().slice(0, 19).replace('T', ' '),
    };
    const pf = filterFor(req, prevQuery);
    previous = await one(`SELECT ${KPI_SELECT} FROM ${T} c ${pf.where}`, pf.params);
  }

  res.json({ range: f.range, applied: f.applied, current, previous });
}));

/* ------------------------------------------------------------ timeseries -- */

const BUCKETS = {
  hour:  { expr: "DATE_FORMAT(c.calldate, '%Y-%m-%d %H:00:00')", order: 'k' },
  day:   { expr: 'DATE(c.calldate)', order: 'k' },
  week:  { expr: 'DATE(DATE_SUB(c.calldate, INTERVAL WEEKDAY(c.calldate) DAY))', order: 'k' },
  month: { expr: "DATE_FORMAT(c.calldate, '%Y-%m-01')", order: 'k' },
  hod:   { expr: 'HOUR(c.calldate)', order: 'k+0' },
  dow:   { expr: 'WEEKDAY(c.calldate) + 1', order: 'k+0' },
};

router.get('/timeseries', asyncRoute(async (req, res) => {
  const b = BUCKETS[req.query.bucket] || BUCKETS.day;
  const f = filterFor(req);
  const rows = await query(
    `SELECT ${b.expr} AS k,
            COUNT(*)                                          AS total,
            SUM(c.disposition = 'ANSWERED')                   AS answered,
            SUM(c.disposition <> 'ANSWERED')                  AS missed,
            SUM(c.direction = 'in')                           AS inbound,
            SUM(c.direction = 'out')                          AS outbound,
            COALESCE(SUM(c.billsec), 0)                       AS talksec,
            COALESCE(ROUND(AVG(CASE WHEN c.disposition = 'ANSWERED' THEN c.waitsec END)), 0) AS asa
     FROM ${T} c ${f.where}
     GROUP BY k ORDER BY ${b.order}`,
    f.params
  );
  res.json({ bucket: req.query.bucket || 'day', rows });
}));

/** day-of-week x hour matrix (call volume heatmap) */
router.get('/heatmap', asyncRoute(async (req, res) => {
  const f = filterFor(req);
  const rows = await query(
    `SELECT WEEKDAY(c.calldate) + 1 AS dow, HOUR(c.calldate) AS hour,
            COUNT(*) AS total, SUM(c.disposition = 'ANSWERED') AS answered
     FROM ${T} c ${f.where} GROUP BY dow, hour`,
    f.params
  );
  res.json({ rows });
}));

/* ------------------------------------------------------------- breakdown -- */

const DIMENSIONS = {
  direction:   'c.direction',
  disposition: 'c.disposition',
  queue:       "NULLIF(c.queue, '')",
  agent:       "NULLIF(c.agent, '')",
  trunk:       "NULLIF(c.trunk, '')",
  did:         "NULLIF(c.did, '')",
  hangupcause: 'c.hangupcause',
  hangup_by:   "NULLIF(c.hangup_by, '')",
  src:         'c.src',
  dst:         'c.dst',
  date:        'DATE(c.calldate)',
};

router.get('/breakdown', asyncRoute(async (req, res) => {
  const dim = DIMENSIONS[req.query.by];
  if (!dim) return res.status(400).json({ error: 'unknown dimension' });
  const f = filterFor(req);
  const limit = num(req.query.limit, 25, 1, 500);
  const rows = await query(
    `SELECT ${dim} AS k,
            COUNT(*)                        AS total,
            SUM(c.disposition = 'ANSWERED') AS answered,
            COALESCE(SUM(c.billsec), 0)     AS talksec,
            COALESCE(ROUND(AVG(CASE WHEN c.disposition = 'ANSWERED' THEN c.billsec END)), 0) AS acd,
            COALESCE(ROUND(AVG(CASE WHEN c.disposition = 'ANSWERED' THEN c.waitsec END)), 0) AS asa
     FROM ${T} c ${f.where}
     GROUP BY k HAVING k IS NOT NULL
     ORDER BY total DESC LIMIT ?`,
    [...f.params, limit]
  );
  res.json({ by: req.query.by, rows });
}));

/**
 * Диапазон дат для запросов к сырой `cdr`: у больших FreePBX нет индекса по
 * linkedid, поэтому без ограничения по calldate любой join с cdr превращается
 * в скан десятков гигабайт.
 */
async function rawRange(f) {
  if (f.range.from && f.range.to) return [f.range.from, f.range.to];
  const r = await one(
    `SELECT MIN(c.calldate) mn, MAX(c.enddate) mx FROM ${T} c ${f.where}`, f.params
  );
  if (!r || !r.mn) return null;
  return [r.mn, r.mx || r.mn];
}

/* ---------------------------------------------------------------- agents -- */
/* Answered calls come from cdr_calls; ring attempts (incl. unanswered ones)
   have to come from the raw legs, joined back through cdr_calls so that the
   same filters apply. */

router.get('/agents', asyncRoute(async (req, res) => {
  const f = filterFor(req);
  const S = await env.cdrSchema();
  const range = await rawRange(f);
  const legWindow = range ? `AND d.\`${S.start}\` BETWEEN ? AND ?` : '';
  const rows = await query(
    `SELECT COALESCE(a.agent, l.agent)                AS agent,
            COALESCE(a.calls, 0)                      AS calls,
            COALESCE(a.talksec, 0)                    AS talksec,
            COALESCE(a.acd, 0)                        AS acd,
            COALESCE(a.asa, 0)                        AS asa,
            COALESCE(a.inbound, 0)                    AS inbound,
            COALESCE(a.outbound, 0)                   AS outbound,
            COALESCE(a.internal, 0)                   AS internal,
            COALESCE(a.queued, 0)                     AS queued,
            COALESCE(a.longest, 0)                    AS longest,
            COALESCE(l.attempts, 0)                   AS attempts,
            COALESCE(l.missed, 0)                     AS missed,
            a.last_call                               AS last_call
     FROM (
       SELECT c.agent                                    AS agent,
              COUNT(*)                                   AS calls,
              SUM(c.billsec)                             AS talksec,
              ROUND(AVG(NULLIF(c.billsec, 0)))           AS acd,
              ROUND(AVG(c.waitsec))                      AS asa,
              SUM(c.direction = 'in')                    AS inbound,
              SUM(c.direction = 'out')                   AS outbound,
              SUM(c.direction = 'internal')              AS internal,
              SUM(c.queue <> '')                         AS queued,
              MAX(c.billsec)                             AS longest,
              MAX(c.calldate)                            AS last_call
       FROM ${T} c ${f.where} ${f.where ? 'AND' : 'WHERE'} c.agent <> ''
       GROUP BY c.agent
     ) a
     LEFT JOIN (
       SELECT ${idJoin('z.peer')}                 AS agent,
              COUNT(*)                            AS attempts,
              SUM(z.disposition <> 'ANSWERED')    AS missed
       FROM (SELECT ${peerExpr('d.dstchannel')} AS peer, d.disposition,
                    d.\`${S.callId}\` AS linkedid
             FROM cdr d WHERE d.dstchannel <> '' ${legWindow}) z
       JOIN ${T} c ON c.linkedid = ${idJoin('z.linkedid')}
       ${f.where} ${f.where ? 'AND' : 'WHERE'} z.peer REGEXP '${EXT_RE}'
       GROUP BY z.peer
     ) l ON l.agent = a.agent
     ORDER BY calls DESC`,
    [...f.params, ...(range || []), ...f.params]
  );
  res.json({ rows });
}));

/* ---------------------------------------------------------------- queues -- */

router.get('/queues', asyncRoute(async (req, res) => {
  const f = filterFor(req);
  const sla = num(req.query.sla, 20, 1, 600);
  const w = f.where ? `${f.where} AND c.queue <> ''` : "WHERE c.queue <> ''";
  const [rows, waits] = await Promise.all([
    query(
      `SELECT c.queue                                        AS queue,
              COUNT(*)                                       AS offered,
              SUM(c.disposition = 'ANSWERED')                AS answered,
              SUM(c.disposition <> 'ANSWERED')               AS abandoned,
              SUM(c.disposition = 'ANSWERED' AND c.waitsec <= ?) AS within_sla,
              COALESCE(ROUND(AVG(CASE WHEN c.disposition = 'ANSWERED' THEN c.waitsec END)), 0) AS asa,
              COALESCE(ROUND(AVG(CASE WHEN c.disposition <> 'ANSWERED' THEN c.waitsec END)), 0) AS avg_abandon_wait,
              MAX(c.waitsec)                                 AS maxwait,
              COALESCE(SUM(c.billsec), 0)                    AS talksec,
              COALESCE(ROUND(AVG(NULLIF(c.billsec, 0))), 0)  AS acd,
              COUNT(DISTINCT NULLIF(c.agent, ''))            AS agents
       FROM ${T} c ${w} GROUP BY c.queue ORDER BY offered DESC`,
      [sla, ...f.params]
    ),
    query(
      `SELECT c.queue AS queue,
              CASE WHEN c.waitsec <= 10 THEN '0-10'
                   WHEN c.waitsec <= 20 THEN '11-20'
                   WHEN c.waitsec <= 30 THEN '21-30'
                   WHEN c.waitsec <= 60 THEN '31-60'
                   WHEN c.waitsec <= 120 THEN '61-120'
                   ELSE '120+' END AS bucket,
              SUM(c.disposition = 'ANSWERED')  AS answered,
              SUM(c.disposition <> 'ANSWERED') AS abandoned
       FROM ${T} c ${w} GROUP BY queue, bucket`,
      f.params
    ),
  ]);
  res.json({ sla, rows, waits });
}));

/* ----------------------------------------------------------------- calls -- */

const SORTABLE = {
  calldate: 'c.calldate', duration: 'c.duration', billsec: 'c.billsec',
  waitsec: 'c.waitsec', src: 'c.src', dst: 'c.dst', agent: 'c.agent',
  queue: 'c.queue', disposition: 'c.disposition', direction: 'c.direction',
};

const CALL_COLUMNS = `c.linkedid, c.calldate, c.enddate, c.direction, c.src, c.src_name, c.dst,
  c.did, c.trunk, c.queue, c.agent, c.disposition, c.duration, c.billsec, c.waitsec,
  c.legs, c.attempts, c.hangupcause, c.hangup_by, c.transfers, c.recordingfile`;

async function fetchCalls(req, q, maxRows) {
  const f = filterFor(req, q);
  const sort = SORTABLE[q.sort] || SORTABLE.calldate;
  const dir = String(q.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const pageSize = maxRows || num(q.pageSize, config.ui.pageSize || 50, 1, 500);
  const page = num(q.page, 1, 1, 100000);
  const offset = maxRows ? 0 : (page - 1) * pageSize;
  const rows = await query(
    `SELECT ${CALL_COLUMNS} FROM ${T} c ${f.where} ORDER BY ${sort} ${dir}, c.linkedid LIMIT ? OFFSET ?`,
    [...f.params, pageSize, offset]
  );
  return { f, rows, page, pageSize };
}

router.get('/calls', asyncRoute(async (req, res) => {
  const { f, rows, page, pageSize } = await fetchCalls(req, req.query);
  const totals = await one(
    `SELECT COUNT(*) total, COALESCE(SUM(c.billsec), 0) talksec,
            SUM(c.disposition = 'ANSWERED') answered
     FROM ${T} c ${f.where}`,
    f.params
  );
  res.json({ page, pageSize, total: totals.total, totals, rows });
}));

router.get('/calls.csv', auth.requirePerm('can_export'), asyncRoute(async (req, res) => {
  const { rows } = await fetchCalls(req, req.query, num(req.query.limit, 20000, 1, 200000));
  const cols = ['calldate', 'enddate', 'direction', 'src', 'src_name', 'dst', 'did', 'trunk',
    'queue', 'agent', 'disposition', 'duration', 'billsec', 'waitsec', 'legs', 'attempts',
    'hangupcause', 'hangup_by', 'transfers', 'linkedid', 'recordingfile'];
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="cdrisk-calls.csv"`);
  res.write('﻿' + cols.join(';') + '\n'); // BOM: Excel opens UTF-8 correctly
  for (const r of rows) res.write(cols.map((c) => esc(r[c])).join(';') + '\n');
  res.end();
}));

/* ----------------------------------------------------------- call detail -- */

router.get('/call/:linkedid', asyncRoute(async (req, res) => {
  const id = String(req.params.linkedid);
  const call = await one(`SELECT ${CALL_COLUMNS} FROM ${T} c WHERE c.linkedid = ?`, [id]);
  if (!call) return res.status(404).json({ error: 'not found' });

  const [hasCel, hasQl] = await Promise.all([env.hasCel(), env.hasQueuelog()]);
  const [winFrom, winTo] = callWindow(call);
  const [legs, events, queueEvents] = await Promise.all([
    env.cdrSchema().then((S) => {
      const ord = S.order;
      const tie = ord === S.start ? `\`${S.start}\`` : `\`${ord}\``;
      return query(
        `SELECT ${ord === S.start ? 'NULL' : `\`${ord}\``} AS id,
                \`${S.start}\` AS calldate, ${S.opt('clid')} AS clid, src, dst, dcontext,
                channel, dstchannel, lastapp, lastdata, duration, billsec, disposition,
                ${S.opt('uniqueid')} AS uniqueid, ${S.opt('did')} AS did,
                ${settings.recordingExpr(S)} AS recordingfile,
                ${peerExpr('channel')} AS chan_peer, ${peerExpr('dstchannel')} AS dst_peer
         FROM cdr
         WHERE \`${S.callId}\` = ? AND \`${S.start}\` BETWEEN ? AND ?
         ORDER BY \`${S.start}\`, ${tie}`,
        [id, winFrom, winTo]
      );
    }),
    hasCel ? env.celSchema().then((CS) => query(
      `SELECT id, eventtime, eventtype, cid_num, cid_name, exten, context, channame,
              appname, appdata, uniqueid, peer, extra
       FROM cel
       WHERE \`${CS.callId}\` = ? AND eventtime BETWEEN ? AND ?
       ORDER BY eventtime, id LIMIT 3000`,
      [id, winFrom, winTo]
    )) : [],
    hasQl ? query(
      `SELECT time, queuename, agent, event, data1, data2, data3
       FROM queuelog WHERE callid = ? ORDER BY id`,
      [id]
    ) : [],
  ]);

  // без CEL хронологию строим по плечам CDR — грубее, но не пусто
  const timeline = events.length ? buildTimeline(events) : timelineFromLegs(call, legs);
  res.json({ call, legs, events, queueEvents, timeline, sources: { cel: hasCel, queuelog: hasQl } });
}));

/** Per-channel spans (start / answer / bridged segments / end) for the detail view. */
function buildTimeline(events) {
  const chans = new Map();
  const get = (name, uniqueid) => {
    if (!chans.has(name)) {
      chans.set(name, {
        channel: name, uniqueid, start: null, answer: null, end: null,
        bridges: [], apps: [], hangupcause: null,
      });
    }
    return chans.get(name);
  };
  const openBridge = new Map();

  for (const e of events) {
    const c = get(e.channame, e.uniqueid);
    switch (e.eventtype) {
      case 'CHAN_START': c.start = e.eventtime; break;
      case 'ANSWER': if (!c.answer) c.answer = e.eventtime; break;
      case 'CHAN_END': c.end = e.eventtime; break;
      case 'APP_START': c.apps.push({ at: e.eventtime, app: e.appname, data: e.appdata }); break;
      case 'BRIDGE_ENTER': openBridge.set(e.channame, e.eventtime); break;
      case 'BRIDGE_EXIT': {
        const from = openBridge.get(e.channame);
        if (from) { c.bridges.push({ from, to: e.eventtime }); openBridge.delete(e.channame); }
        break;
      }
      case 'HANGUP': {
        try {
          const x = JSON.parse(e.extra || '{}');
          c.hangupcause = x.hangupcause ?? null;
          c.hangupsource = x.hangupsource || '';
          c.dialstatus = x.dialstatus || '';
        } catch { /* extra is not always valid json */ }
        break;
      }
      default: break;
    }
  }
  // channels still bridged when the call ended
  for (const [name, from] of openBridge) {
    const c = chans.get(name);
    if (c) c.bridges.push({ from, to: c.end });
  }
  return [...chans.values()].sort((a, b) => String(a.start).localeCompare(String(b.start)));
}

/* -------------------------------------------------------------- queuelog -- */
/* Asterisk's flat queue_log (imported by bin/import-queuelog.js) carries the
   authoritative queue view: hold time, ring-no-answer per member, abandons.
   It usually covers a shorter window than cdr — /coverage says how much. */

const QL_WHERE = (q) => {
  const cond = [];
  const params = [];
  // без окна аггрегация по queuelog (миллионы строк) занимает десятки секунд
  const fallbackFrom = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const from = (q.from ? String(q.from).replace('T', ' ') : null) || (q.to ? null : fallbackFrom);
  const to = q.to ? String(q.to).replace('T', ' ') : null;
  if (from) { cond.push('ql.time >= ?'); params.push(from.length === 10 ? `${from} 00:00:00` : from); }
  if (to) { cond.push('ql.time <= ?'); params.push(to.length === 10 ? `${to} 23:59:59` : to); }
  const queues = String(q.queue || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (queues.length) {
    cond.push(`ql.queuename IN (${queues.map(() => '?').join(',')})`);
    params.push(...queues);
  }
  return { where: cond.length ? `WHERE ${cond.join(' AND ')}` : '', params };
};

router.get('/queuelog', asyncRoute(async (req, res) => {
  if (!(await env.hasQueuelog())) {
    return res.json({ sla: 20, coverage: { rows_total: 0, mn: null, mx: null }, queues: [], agents: [], hourly: [] });
  }
  const { where, params } = QL_WHERE(req.query);
  const sla = num(req.query.sla, 20, 1, 600);

  const [coverage, queues, agents, hourly] = await Promise.all([
    one('SELECT COUNT(*) rows_total, MIN(time) mn, MAX(time) mx FROM queuelog'),
    query(
      `SELECT ql.queuename AS queue,
              SUM(ql.event = 'ENTERQUEUE')                                  AS entered,
              SUM(ql.event = 'CONNECT')                                     AS connected,
              SUM(ql.event = 'ABANDON')                                     AS abandoned,
              SUM(ql.event = 'EXITWITHTIMEOUT')                             AS timeout,
              SUM(ql.event = 'RINGNOANSWER')                                AS rna,
              COALESCE(ROUND(AVG(CASE WHEN ql.event = 'CONNECT' THEN CAST(ql.data1 AS SIGNED) END)), 0) AS avg_hold,
              COALESCE(MAX(CASE WHEN ql.event = 'CONNECT' THEN CAST(ql.data1 AS SIGNED) END), 0)        AS max_hold,
              COALESCE(ROUND(AVG(CASE WHEN ql.event = 'ABANDON' THEN CAST(ql.data3 AS SIGNED) END)), 0) AS avg_abandon_wait,
              COALESCE(ROUND(AVG(CASE WHEN ql.event IN ('COMPLETEAGENT','COMPLETECALLER')
                                      THEN CAST(ql.data2 AS SIGNED) END)), 0)                           AS avg_talk,
              SUM(ql.event = 'CONNECT' AND CAST(ql.data1 AS SIGNED) <= ?)   AS within_sla,
              SUM(ql.event = 'COMPLETEAGENT')                               AS ended_by_agent,
              SUM(ql.event = 'COMPLETECALLER')                              AS ended_by_caller
       FROM queuelog ql ${where}
       ${where ? 'AND' : 'WHERE'} ql.queuename <> 'NONE'
       GROUP BY ql.queuename ORDER BY entered DESC`,
      [sla, ...params]
    ),
    query(
      `SELECT ql.agent AS agent,
              SUM(ql.event = 'CONNECT')                                     AS connected,
              SUM(ql.event = 'RINGNOANSWER')                                AS rna,
              SUM(ql.event = 'RINGCANCELED')                                AS cancelled,
              COALESCE(ROUND(AVG(CASE WHEN ql.event = 'RINGNOANSWER'
                                      THEN CAST(ql.data1 AS SIGNED) / 1000 END)), 0)                    AS avg_ring,
              COALESCE(SUM(CASE WHEN ql.event IN ('COMPLETEAGENT','COMPLETECALLER')
                                THEN CAST(ql.data2 AS SIGNED) END), 0)                                  AS talksec,
              COALESCE(ROUND(AVG(CASE WHEN ql.event = 'CONNECT' THEN CAST(ql.data3 AS SIGNED) END)), 0) AS avg_ring_to_answer
       FROM queuelog ql ${where}
       ${where ? 'AND' : 'WHERE'} ql.agent NOT IN ('NONE','')
       GROUP BY ql.agent ORDER BY connected DESC`,
      params
    ),
    query(
      `SELECT HOUR(ql.time) AS hour,
              SUM(ql.event = 'ENTERQUEUE') AS entered,
              SUM(ql.event = 'CONNECT')    AS connected,
              SUM(ql.event = 'ABANDON')    AS abandoned
       FROM queuelog ql ${where}
       GROUP BY hour ORDER BY hour`,
      params
    ),
  ]);

  res.json({ sla, coverage, queues, agents, hourly });
}));

/** Fallback timeline when CEL is not available: one row per cdr leg. */
function timelineFromLegs(call, legs) {
  const ms = (v) => new Date(String(v).replace(' ', 'T')).getTime();
  return legs.map((l) => {
    const start = ms(l.calldate);
    const end = start + (l.duration || 0) * 1000;
    const answer = l.billsec > 0 ? end - l.billsec * 1000 : null;
    const iso = (t) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
    return {
      channel: l.dstchannel || l.channel,
      uniqueid: l.uniqueid,
      start: iso(start),
      answer: answer ? iso(answer) : null,
      end: iso(end),
      bridges: answer ? [{ from: iso(answer), to: iso(end) }] : [],
      apps: l.lastapp ? [{ at: iso(start), app: l.lastapp, data: l.lastdata }] : [],
      hangupcause: null,
    };
  });
}

/* ------------------------------------------------------------------ misc -- */

/** top external numbers */
router.get('/numbers', asyncRoute(async (req, res) => {
  const f = filterFor(req);
  const limit = num(req.query.limit, 20, 1, 200);
  const col = req.query.by === 'dst' ? 'c.dst' : 'c.src';
  const rows = await query(
    `SELECT ${col} AS number, MAX(c.src_name) AS name, COUNT(*) AS total,
            SUM(c.disposition = 'ANSWERED') AS answered,
            COALESCE(SUM(c.billsec), 0) AS talksec, MAX(c.calldate) AS last_call
     FROM ${T} c ${f.where} ${f.where ? 'AND' : 'WHERE'} CHAR_LENGTH(${col}) >= 6
     GROUP BY number ORDER BY total DESC LIMIT ?`,
    [...f.params, limit]
  );
  res.json({ rows });
}));

router.get('/health', asyncRoute(async (req, res) => {
  const r = await one('SELECT COUNT(*) n FROM cdr_calls');
  res.json({ ok: true, calls: r.n });
}));

/* --------------------------------------------------------------- missed -- */
/* Пропущенные входящие: не отвеченные звонки снаружи, с отметкой о том,
   перезвонили ли по номеру (см. findCallbacks в bin/etl.js). */

const MISSED_BASE = `c.direction = 'in' AND c.disposition <> 'ANSWERED'`;

function missedFilter(req, extra = {}) {
  const f = filterFor(req, { ...req.query, ...extra });
  f.where = f.where ? `${f.where} AND ${MISSED_BASE}` : `WHERE ${MISSED_BASE}`;
  return f;
}

const MISSED_SORT = {
  calldate: 'c.calldate', waitsec: 'c.waitsec', src: 'c.src', did: 'c.did',
  queue: 'c.queue', callback_at: 'c.callback_at', attempts: 'c.attempts',
};

router.get('/missed', asyncRoute(async (req, res) => {
  const f = missedFilter(req);
  const sort = MISSED_SORT[req.query.sort] || MISSED_SORT.calldate;
  const dir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const pageSize = num(req.query.pageSize, config.ui.pageSize || 50, 1, 500);
  const page = num(req.query.page, 1, 1, 100000);

  const [rows, totals] = await Promise.all([
    query(
      `SELECT c.linkedid, c.calldate, c.src, c.src_name, c.dst, c.did, c.trunk, c.queue,
              c.disposition, c.waitsec, c.duration, c.attempts, c.hangupcause,
              c.recordingfile, c.callback_at, c.callback_type,
              TIMESTAMPDIFF(MINUTE, c.calldate, c.callback_at) AS callback_after
       FROM ${T} c ${f.where}
       ORDER BY ${sort} ${dir}, c.linkedid LIMIT ? OFFSET ?`,
      [...f.params, pageSize, (page - 1) * pageSize]
    ),
    one(
      `SELECT COUNT(*) total,
              SUM(c.callback_at IS NOT NULL)                AS resolved,
              SUM(c.callback_at IS NULL)                    AS unresolved,
              SUM(c.queue <> '')                            AS via_queue,
              SUM(c.queue = '')                             AS direct
       FROM ${T} c ${f.where}`,
      f.params
    ),
  ]);
  res.json({ page, pageSize, total: totals.total, totals, rows });
}));

/** KPI и данные для графиков страницы пропущенных */
router.get('/missed/stats', asyncRoute(async (req, res) => {
  const f = missedFilter(req);
  const bucket = BUCKETS[req.query.bucket] || BUCKETS.day;

  const [kpi, byBucket, byHour, byQueue, numbers] = await Promise.all([
    one(
      `SELECT COUNT(*) total,
              SUM(c.callback_at IS NOT NULL)  AS resolved,
              SUM(c.callback_at IS NULL)      AS unresolved,
              SUM(c.callback_type = 'out')    AS called_back,
              SUM(c.callback_type = 'in')     AS called_again,
              SUM(c.queue <> '')              AS via_queue,
              SUM(c.queue = '')               AS direct,
              COALESCE(ROUND(AVG(CASE WHEN c.callback_at IS NOT NULL
                    THEN TIMESTAMPDIFF(MINUTE, c.calldate, c.callback_at) END)), 0) AS avg_callback_min,
              COALESCE(ROUND(AVG(c.waitsec)), 0) AS avg_wait,
              COUNT(DISTINCT RIGHT(c.src, 9))    AS uniq_numbers
       FROM ${T} c ${f.where}`,
      f.params
    ),
    query(
      `SELECT ${bucket.expr} AS k, COUNT(*) AS total,
              SUM(c.callback_at IS NULL)     AS unresolved,
              SUM(c.callback_at IS NOT NULL) AS resolved
       FROM ${T} c ${f.where} GROUP BY k ORDER BY ${bucket.order}`,
      f.params
    ),
    query(
      `SELECT HOUR(c.calldate) AS hour, COUNT(*) AS total,
              SUM(c.callback_at IS NULL) AS unresolved
       FROM ${T} c ${f.where} GROUP BY hour ORDER BY hour`,
      f.params
    ),
    query(
      `SELECT CASE WHEN c.queue = '' THEN '' ELSE c.queue END AS k,
              COUNT(*) AS total, SUM(c.callback_at IS NULL) AS unresolved,
              COALESCE(ROUND(AVG(c.waitsec)), 0) AS avg_wait
       FROM ${T} c ${f.where} GROUP BY k ORDER BY total DESC LIMIT 20`,
      f.params
    ),
    // номера, которые звонили несколько раз и так и не дозвонились
    query(
      `SELECT RIGHT(c.src, 9) AS tail,
              SUBSTRING_INDEX(GROUP_CONCAT(c.src ORDER BY c.calldate DESC SEPARATOR '\n'), '\n', 1) AS number,
              SUBSTRING_INDEX(GROUP_CONCAT(NULLIF(c.src_name, '') ORDER BY c.calldate DESC SEPARATOR '\n'), '\n', 1) AS name,
              COUNT(*) AS attempts,
              SUM(c.callback_at IS NULL) AS unresolved,
              MAX(c.calldate) AS last_call
       FROM ${T} c ${f.where}
       GROUP BY tail HAVING COUNT(*) > 1
       ORDER BY unresolved DESC, attempts DESC LIMIT 20`,
      f.params
    ),
  ]);

  res.json({ kpi, byBucket, byHour, byQueue, numbers, bucket: req.query.bucket || 'day' });
}));

/* ------------------------------------------------------------ recordings -- */

/** Loads the call and checks that this account may touch its recording. */
async function recordingContext(req, res) {
  const call = await one(
    `SELECT linkedid, calldate, src, dst, agent, queue, direction, recordingfile
     FROM ${T} WHERE linkedid = ?`,
    [String(req.params.linkedid)]
  );
  if (!call) { res.status(404).json({ error: 'call not found' }); return null; }
  if (!call.recordingfile) { res.status(404).json({ error: 'no recording for this call' }); return null; }
  if (!auth.callInScope(req.user, call)) {
    res.status(403).json({ error: 'this extension is outside your permissions' });
    return null;
  }
  return call;
}

router.get('/recording/:linkedid/info', auth.requireAuth, asyncRoute(async (req, res) => {
  const call = await recordingContext(req, res);
  if (!call) return;
  const found = await rec.locate(call.recordingfile, call);
  res.json({
    file: call.recordingfile,
    available: !!found,
    size: found ? found.size : 0,
    canPlay: req.user.role === 'admin' || !!req.user.can_play,
    canDownload: req.user.role === 'admin' || !!req.user.can_download,
    canDelete: req.user.role === 'admin' || !!req.user.can_delete,
  });
}));

router.get('/recording/:linkedid', auth.requirePerm('can_play'), asyncRoute(async (req, res) => {
  const call = await recordingContext(req, res);
  if (!call) return;
  const download = req.query.download === '1';
  if (download && req.user.role !== 'admin' && !req.user.can_download) {
    return res.status(403).json({ error: 'permission denied: can_download' });
  }
  const found = await rec.locate(call.recordingfile, call);
  if (!found) return res.status(404).json({ error: 'recording file is missing on disk', file: call.recordingfile });
  if (download) await auth.audit(req, 'recording.download', call.linkedid, call.recordingfile);
  return rec.stream(req, res, found, { download, filename: call.recordingfile });
}));

router.delete('/recording/:linkedid', auth.requirePerm('can_delete'), asyncRoute(async (req, res) => {
  const call = await recordingContext(req, res);
  if (!call) return;
  const result = await rec.remove(call.recordingfile, call);
  // the reference goes away even when the file was already gone, so the UI stays honest
  const [wFrom, wTo] = callWindow(call);
  const S = await env.cdrSchema();
  if (S.columns.includes(settings.recordingColumn())) {
    await query(
      `UPDATE cdr SET \`${settings.recordingColumn()}\` = ''
       WHERE \`${S.callId}\` = ? AND \`${S.start}\` BETWEEN ? AND ?`,
      [call.linkedid, wFrom, wTo]
    );
  }
  await query(`UPDATE ${T} SET recordingfile = '' WHERE linkedid = ?`, [call.linkedid]);
  await auth.audit(req, 'recording.delete', call.linkedid, {
    file: call.recordingfile, ...result,
  });
  res.json({ ok: true, ...result, file: call.recordingfile });
}));

/* ---------------------------------------------------------- конференции -- */
/*
 * Сессии ConfBridge/MeetMe: собираются проходом 5 ETL в cdr_conferences и
 * cdr_conf_members. Фильтры свои — у конференции нет ни направления, ни
 * очереди, зато есть комната, число участников и запись, которой нет в CDR.
 */
const CONF_SORTABLE = {
  started: 'c.started', duration: 'c.duration', members: 'c.members',
  peak: 'c.peak', talksec: 'c.talksec', room: 'c.room',
};

/** WHERE по cdr_conferences + область видимости пользователя. */
function confFilter(req) {
  const q = req.query || {};
  const cond = [];
  const params = [];
  const applied = {};

  let from = parseDate(q.from);
  let to = parseDate(q.to, true);
  if (!from && !to && q.range) {
    const r = relativeRange(q.range);
    if (r) { [from, to] = r; applied.range = q.range; }
  }
  if (from) { cond.push('c.started >= ?'); params.push(from); }
  if (to) { cond.push('c.started <= ?'); params.push(to); }

  for (const [key, col] of [['room', 'c.room'], ['exten', 'c.exten']]) {
    const vals = String(q[key] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!vals.length) continue;
    cond.push(`${col} IN (${vals.map(() => '?').join(',')})`);
    params.push(...vals);
    applied[key] = vals;
  }
  if (q.search) {
    const s = `%${String(q.search).trim()}%`;
    cond.push(`(c.room LIKE ? OR c.exten LIKE ? OR EXISTS (
      SELECT 1 FROM cdr_conf_members m WHERE m.conf_id = c.id
        AND (m.peer LIKE ? OR m.num LIKE ? OR m.name LIKE ?)))`);
    params.push(s, s, s, s, s);
    applied.search = q.search;
  }
  if (q.hasRecording === '1') { cond.push("c.recordingfile <> ''"); applied.hasRecording = 1; }
  if (q.minMembers) {
    const n = parseInt(q.minMembers, 10);
    if (n > 0) { cond.push('c.members >= ?'); params.push(n); applied.minMembers = n; }
  }
  if (q.minDuration) {
    const n = parseInt(q.minDuration, 10);
    if (n > 0) { cond.push('c.duration >= ?'); params.push(n); applied.minDuration = n; }
  }

  // ограниченному пользователю видны только конференции с его номерами
  const scope = auth.scopeList(req.user);
  if (scope && req.user.restrict_calls) {
    const ph = scope.map(() => '?').join(',');
    cond.push(`EXISTS (SELECT 1 FROM cdr_conf_members m WHERE m.conf_id = c.id
                        AND (m.peer IN (${ph}) OR m.num IN (${ph})))`);
    params.push(...scope, ...scope);
    applied.scope = scope;
  }

  return { where: cond.length ? `WHERE ${cond.join(' AND ')}` : '', params, range: { from, to }, applied };
}

const CONF_COLUMNS = `c.id, c.room, c.exten, c.started, c.ended, c.duration, c.members,
  c.peak, c.talksec, c.internal, c.external, c.recordingfile, c.source`;

router.get('/conferences', asyncRoute(async (req, res) => {
  const f = confFilter(req);
  const sort = CONF_SORTABLE[req.query.sort] || CONF_SORTABLE.started;
  const dir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const pageSize = num(req.query.pageSize, config.ui.pageSize || 50, 1, 500);
  const page = num(req.query.page, 1, 1, 100000);

  const [rows, totals] = await Promise.all([
    query(
      `SELECT ${CONF_COLUMNS},
              (SELECT GROUP_CONCAT(CONCAT_WS(':', m.peer, m.num, m.name) ORDER BY m.joined SEPARATOR '|')
                 FROM cdr_conf_members m WHERE m.conf_id = c.id) AS memberlist
       FROM cdr_conferences c ${f.where}
       ORDER BY ${sort} ${dir}, c.id LIMIT ? OFFSET ?`,
      [...f.params, pageSize, (page - 1) * pageSize]
    ),
    one(
      `SELECT COUNT(*) total, COALESCE(SUM(c.duration),0) totalsec,
              COALESCE(SUM(c.talksec),0) talksec, COALESCE(SUM(c.members),0) members,
              SUM(c.recordingfile <> '') recorded
       FROM cdr_conferences c ${f.where}`,
      f.params
    ),
  ]);
  res.json({ page, pageSize, total: totals.total, totals, rows, applied: f.applied });
}));

router.get('/conferences/stats', asyncRoute(async (req, res) => {
  const f = confFilter(req);
  const bucket = BUCKETS[req.query.bucket] ? req.query.bucket : 'day';
  const bexpr = { hour: "DATE_FORMAT(c.started,'%Y-%m-%d %H:00:00')", day: 'DATE(c.started)',
    week: 'DATE(DATE_SUB(c.started, INTERVAL WEEKDAY(c.started) DAY))',
    month: "DATE_FORMAT(c.started,'%Y-%m-01')" }[bucket];

  const [kpi, series, rooms, sizes, people] = await Promise.all([
    one(
      `SELECT COUNT(*)                                   AS sessions,
              COALESCE(SUM(c.members),0)                 AS members,
              COALESCE(SUM(c.talksec),0)                 AS talksec,
              COALESCE(SUM(c.duration),0)                AS totalsec,
              COALESCE(ROUND(AVG(c.duration)),0)         AS avg_duration,
              COALESCE(ROUND(AVG(c.members),1),0)        AS avg_members,
              COALESCE(MAX(c.peak),0)                    AS max_peak,
              COALESCE(MAX(c.duration),0)                AS longest,
              SUM(c.recordingfile <> '')                 AS recorded,
              COUNT(DISTINCT c.room)                     AS rooms,
              COALESCE(SUM(c.external),0)                AS external
       FROM cdr_conferences c ${f.where}`,
      f.params
    ),
    query(
      `SELECT ${bexpr} AS k, COUNT(*) AS sessions, COALESCE(SUM(c.members),0) AS members,
              COALESCE(SUM(c.talksec),0) AS talksec, COALESCE(SUM(c.duration),0) AS totalsec
       FROM cdr_conferences c ${f.where} GROUP BY k ORDER BY k`,
      f.params
    ),
    query(
      `SELECT c.room AS k, COUNT(*) AS sessions, COALESCE(SUM(c.talksec),0) AS talksec,
              COALESCE(SUM(c.members),0) AS members, COALESCE(ROUND(AVG(c.duration)),0) AS avg_duration,
              MAX(c.started) AS last_at
       FROM cdr_conferences c ${f.where} GROUP BY c.room ORDER BY sessions DESC LIMIT 15`,
      f.params
    ),
    query(
      `SELECT CASE WHEN c.peak <= 2 THEN '2'
                   WHEN c.peak = 3 THEN '3'
                   WHEN c.peak = 4 THEN '4'
                   WHEN c.peak <= 6 THEN '5-6'
                   WHEN c.peak <= 10 THEN '7-10'
                   ELSE '10+' END AS k,
              COUNT(*) AS sessions
       FROM cdr_conferences c ${f.where} GROUP BY k`,
      f.params
    ),
    query(
      `SELECT m.peer AS k, MAX(m.name) AS name, COUNT(DISTINCT m.conf_id) AS sessions,
              COALESCE(SUM(m.seconds),0) AS seconds, MAX(m.internal) AS internal
       FROM cdr_conf_members m JOIN cdr_conferences c ON c.id = m.conf_id
       ${f.where} GROUP BY m.peer ORDER BY sessions DESC, seconds DESC LIMIT 15`,
      f.params
    ),
  ]);
  res.json({ bucket, kpi, series, rooms, sizes, people });
}));

router.get('/conferences.csv', auth.requirePerm('can_export'), asyncRoute(async (req, res) => {
  const f = confFilter(req);
  const limit = num(req.query.limit, 20000, 1, 200000);
  const rows = await query(
    `SELECT ${CONF_COLUMNS} FROM cdr_conferences c ${f.where} ORDER BY c.started DESC LIMIT ?`,
    [...f.params, limit]
  );
  const cols = ['started', 'ended', 'room', 'exten', 'duration', 'members', 'peak', 'talksec',
    'internal', 'external', 'recordingfile', 'source', 'id'];
  const esc2 = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="cdrisk-conferences.csv"');
  res.write('﻿' + cols.join(';') + '\n');
  for (const r of rows) res.write(cols.map((c) => esc2(r[c])).join(';') + '\n');
  res.end();
}));

/** Сессия + участники; проверка области видимости — как для записей. */
async function conferenceFor(req, res) {
  const conf = await one(
    `SELECT ${CONF_COLUMNS} FROM cdr_conferences c WHERE c.id = ?`, [String(req.params.id)]
  );
  if (!conf) { res.status(404).json({ error: 'conference not found' }); return null; }
  const members = await query(
    `SELECT linkedid, channel, peer, num, name, joined, leftat, seconds, internal
     FROM cdr_conf_members WHERE conf_id = ? ORDER BY joined, id`, [conf.id]
  );
  const scope = auth.scopeList(req.user);
  if (scope && !members.some((m) => scope.includes(m.peer) || scope.includes(m.num))) {
    res.status(403).json({ error: 'this conference is outside your permissions' });
    return null;
  }
  conf.membersList = members;
  return conf;
}

router.get('/conference/:id', asyncRoute(async (req, res) => {
  const conf = await conferenceFor(req, res);
  if (!conf) return;
  const members = conf.membersList;
  delete conf.membersList;
  // связанные звонки: карточка участника открывается из общего списка
  const ids = [...new Set(members.map((m) => m.linkedid).filter(Boolean))];
  const calls = ids.length
    ? await query(
      `SELECT linkedid, calldate, direction, src, src_name, dst, disposition, billsec
       FROM ${T} WHERE linkedid IN (${ids.map(() => '?').join(',')})`, ids)
    : [];
  res.json({ conference: conf, members, calls });
}));

/* ------------------------------------------------- записи конференций ----- */

router.get('/conf-recording/:id/info', auth.requireAuth, asyncRoute(async (req, res) => {
  const conf = await conferenceFor(req, res);
  if (!conf) return;
  delete conf.membersList;
  const found = await rec.locateConference(conf);
  res.json({
    file: found ? require('path').basename(found.path) : conf.recordingfile,
    available: !!found,
    size: found ? found.size : 0,
    canPlay: req.user.role === 'admin' || !!req.user.can_play,
    canDownload: req.user.role === 'admin' || !!req.user.can_download,
    canDelete: req.user.role === 'admin' || !!req.user.can_delete,
  });
}));

router.get('/conf-recording/:id', auth.requirePerm('can_play'), asyncRoute(async (req, res) => {
  const conf = await conferenceFor(req, res);
  if (!conf) return;
  delete conf.membersList;
  const download = req.query.download === '1';
  if (download && req.user.role !== 'admin' && !req.user.can_download) {
    return res.status(403).json({ error: 'permission denied: can_download' });
  }
  const found = await rec.locateConference(conf);
  if (!found) return res.status(404).json({ error: 'recording file is missing on disk', room: conf.room });
  if (download) await auth.audit(req, 'conf.download', conf.id, found.path);
  return rec.stream(req, res, found, { download, filename: require('path').basename(found.path) });
}));

router.delete('/conf-recording/:id', auth.requirePerm('can_delete'), asyncRoute(async (req, res) => {
  const conf = await conferenceFor(req, res);
  if (!conf) return;
  delete conf.membersList;
  const result = await rec.removeConference(conf);
  await query("UPDATE cdr_conferences SET recordingfile = '' WHERE id = ?", [conf.id]);
  await auth.audit(req, 'conf.delete', conf.id, { room: conf.room, ...result });
  res.json({ ok: true, ...result });
}));

/* ------------------------------------------------------------------ auth -- */

router.post('/auth/login', asyncRoute(async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });
  const session = await auth.login(String(username), String(password), req);
  if (!session) {
    await auth.audit(req, 'login.failed', String(username).slice(0, 64), null);
    return res.status(401).json({ error: 'invalid credentials' });
  }
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.cookie(auth.COOKIE, session.sid, {
    httpOnly: true, sameSite: 'lax', secure, expires: session.expires, path: '/',
  });
  req.user = session.user;
  await auth.audit(req, 'login', session.user.username, null);
  res.json({ user: auth.publicUser(session.user) });
}));

router.post('/auth/logout', asyncRoute(async (req, res) => {
  if (req.sid) await auth.logout(req.sid);
  res.clearCookie(auth.COOKIE, { path: '/' });
  res.json({ ok: true });
}));

router.get('/auth/me', asyncRoute(async (req, res) => {
  res.json({ user: req.user ? auth.publicUser(req.user) : null });
}));

router.post('/auth/password', auth.requireAuth, asyncRoute(async (req, res) => {
  const { current, password } = req.body || {};
  if (!password || String(password).length < 8) {
    return res.status(400).json({ error: 'the new password must be at least 8 characters' });
  }
  const bcrypt = require('bcryptjs');
  const row = await one('SELECT password_hash FROM cdrisk_users WHERE id = ?', [req.user.id]);
  if (!row || !(await bcrypt.compare(String(current || ''), row.password_hash))) {
    return res.status(403).json({ error: 'current password is wrong' });
  }
  await auth.setPassword(req.user.id, String(password));
  await auth.audit(req, 'password.change', req.user.username, null);
  res.json({ ok: true });
}));

router.use('/admin', auth.requireAdmin, require('./admin'));

module.exports = router;
