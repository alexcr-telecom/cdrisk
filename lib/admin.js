'use strict';
/**
 * Administrator API: accounts, audit trail, bulk recording deletion and a
 * manual ETL refresh. Mounted under /api/admin behind auth.requireAdmin.
 */
const path = require('path');
const { spawn } = require('child_process');
const express = require('express');
const { query, one, config, ROOT } = require('./db');
const { buildFilter } = require('./filters');
const { EXT_RE, callWindow } = require('./sql');
const auth = require('./auth');
const rec = require('./recordings');
const settings = require('./settings');
const env = require('./env');

const router = express.Router();
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const MAX_PURGE = (config.admin && config.admin.maxPurge) || 50000;
const BATCH = 500;

/* ----------------------------------------------------------------- users -- */

const BOOL_FIELDS = ['can_play', 'can_download', 'can_delete', 'can_export', 'restrict_calls', 'active'];
const ROLES = ['admin', 'supervisor', 'agent'];

/** '*' or a clean comma separated list (extensions or queues) */
function normaliseScope(value) {
  const raw = String(value == null ? '*' : value).trim();
  if (!raw || raw === '*') return '*';
  const list = raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  return list.length ? [...new Set(list)].join(',') : '*';
}

router.get('/users', asyncRoute(async (req, res) => {
  res.json({ rows: await auth.listUsers() });
}));

router.post('/users', asyncRoute(async (req, res) => {
  const b = req.body || {};
  if (!b.username || !/^[A-Za-z0-9._-]{2,64}$/.test(b.username)) {
    return res.status(400).json({ error: 'username: 2-64 chars, letters/digits/._-' });
  }
  if (!b.password || String(b.password).length < 8) {
    return res.status(400).json({ error: 'password must be at least 8 characters' });
  }
  if (b.role && !ROLES.includes(b.role)) return res.status(400).json({ error: 'unknown role' });
  const exists = await one('SELECT id FROM cdrisk_users WHERE username = ?', [b.username]);
  if (exists) return res.status(409).json({ error: 'username already taken' });

  const id = await auth.createUser({
    ...b,
    ext_scope: normaliseScope(b.ext_scope),
    queue_scope: normaliseScope(b.queue_scope),
  });
  await auth.audit(req, 'user.create', b.username, {
    role: b.role, ext_scope: normaliseScope(b.ext_scope), queue_scope: normaliseScope(b.queue_scope),
  });
  res.json({ user: await auth.getUser(id) });
}));

router.patch('/users/:id', asyncRoute(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const target = await auth.getUser(id);
  if (!target) return res.status(404).json({ error: 'user not found' });
  const b = req.body || {};

  const sets = [];
  const params = [];
  if (b.display_name !== undefined) { sets.push('display_name = ?'); params.push(String(b.display_name).slice(0, 80)); }
  if (b.role !== undefined) {
    if (!ROLES.includes(b.role)) return res.status(400).json({ error: 'unknown role' });
    if (target.id === req.user.id && b.role !== 'admin') {
      return res.status(400).json({ error: 'you cannot drop your own administrator rights' });
    }
    sets.push('role = ?'); params.push(b.role);
  }
  if (b.ext_scope !== undefined) { sets.push('ext_scope = ?'); params.push(normaliseScope(b.ext_scope)); }
  if (b.queue_scope !== undefined) { sets.push('queue_scope = ?'); params.push(normaliseScope(b.queue_scope)); }
  for (const f of BOOL_FIELDS) {
    if (b[f] !== undefined) {
      if (f === 'active' && target.id === req.user.id && !b[f]) {
        return res.status(400).json({ error: 'you cannot disable your own account' });
      }
      sets.push(`${f} = ?`); params.push(b[f] ? 1 : 0);
    }
  }
  if (sets.length) {
    await query(`UPDATE cdrisk_users SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
  }
  if (b.password) {
    if (String(b.password).length < 8) return res.status(400).json({ error: 'password must be at least 8 characters' });
    await auth.setPassword(id, String(b.password));
  }
  await auth.audit(req, 'user.update', target.username, { fields: Object.keys(b).filter((k) => k !== 'password'), password: !!b.password });
  res.json({ user: await auth.getUser(id) });
}));

router.delete('/users/:id', asyncRoute(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (id === req.user.id) return res.status(400).json({ error: 'you cannot delete your own account' });
  const target = await auth.getUser(id);
  if (!target) return res.status(404).json({ error: 'user not found' });
  await query('DELETE FROM cdrisk_sessions WHERE user_id = ?', [id]);
  await query('DELETE FROM cdrisk_users WHERE id = ?', [id]);
  await auth.audit(req, 'user.delete', target.username, null);
  res.json({ ok: true });
}));

/** extensions that appear in the data — the scope picker uses this */
router.get('/extensions', asyncRoute(async (req, res) => {
  const rows = await query(
    `SELECT ext, MAX(name) AS name, SUM(n) AS calls FROM (
        SELECT agent AS ext, '' AS name, COUNT(*) n FROM cdr_calls WHERE agent <> '' GROUP BY agent
        UNION ALL
        SELECT src, MAX(src_name), COUNT(*) FROM cdr_calls WHERE src REGEXP '${EXT_RE}' GROUP BY src
        UNION ALL
        SELECT dst, '', COUNT(*) FROM cdr_calls WHERE dst REGEXP '${EXT_RE}' AND queue = '' GROUP BY dst
     ) z GROUP BY ext ORDER BY calls DESC`
  );
  res.json({ rows });
}));

/** queues that appear in the data — the queue scope picker uses this */
router.get('/queues', asyncRoute(async (req, res) => {
  const rows = await query(
    `SELECT queue, COUNT(*) AS calls, MAX(calldate) AS last_call
     FROM cdr_calls WHERE queue <> '' GROUP BY queue ORDER BY calls DESC`
  );
  res.json({ rows });
}));

/* ----------------------------------------------------------------- audit -- */

router.get('/audit', asyncRoute(async (req, res) => {
  const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 200));
  const cond = [];
  const params = [];
  if (req.query.action) { cond.push('action = ?'); params.push(req.query.action); }
  if (req.query.username) { cond.push('username = ?'); params.push(req.query.username); }
  const rows = await query(
    `SELECT id, at, username, action, target, detail, ip FROM cdrisk_audit
     ${cond.length ? `WHERE ${cond.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
    [...params, limit]
  );
  res.json({ rows });
}));

/* ------------------------------------------------- recording settings ---- */

/** cdr columns that may be used as the recording-name field */
async function recordingFieldChoices() {
  const cols = await query(
    `SELECT COLUMN_NAME AS name, DATA_TYPE AS type FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cdr'
       AND DATA_TYPE IN ('varchar','char','text','tinytext','mediumtext')
     ORDER BY ORDINAL_POSITION`
  );
  return cols.map((c) => c.name);
}

router.get('/settings/recordings', asyncRoute(async (req, res) => {
  const current = settings.recordings();
  const fields = await recordingFieldChoices();
  // how many calls actually carry a name in each candidate column
  const counts = {};
  const CS = await env.cdrSchema();
  for (const f of ['recordingfile', 'userfield'].filter((f) => fields.includes(f))) {
    // на многомиллионной cdr полный COUNT(*) слишком дорог — считаем по окну
    const r = await one(
      `SELECT COUNT(*) n FROM cdr
       WHERE \`${f}\` <> '' AND \`${CS.start}\` >= DATE_SUB(NOW(), INTERVAL 7 DAY)`
    );
    counts[f] = r.n;
  }
  res.json({
    settings: current,
    defaults: settings.RECORDING_DEFAULTS,
    fields,
    counts,
    placeholders: ['{root}', '{file}', '{stem}', '{ext}', '{Y}', '{m}', '{d}',
      '{H}', '{M}', '{S}', '{did}', '{src}', '{dst}', '{agent}', '{linkedid}'],
    conferencePlaceholders: ['{root}', '{room}', '{exten}', '{Y}', '{m}', '{d}', '*'],
    configFile: settings.FILE,
  });
}));

router.put('/settings/recordings', asyncRoute(async (req, res) => {
  const b = req.body || {};
  const fields = await recordingFieldChoices();
  const next = {};

  if (b.field !== undefined) {
    if (b.field !== 'auto' && !fields.includes(b.field)) {
      return res.status(400).json({ error: `unknown cdr column: ${b.field}` });
    }
    next.field = b.field;
  }
  if (b.root !== undefined) {
    if (!String(b.root).startsWith('/')) return res.status(400).json({ error: 'root must be an absolute path' });
    next.root = String(b.root).replace(/\/+$/, '');
  }
  if (b.extraRoots !== undefined) {
    const list = (Array.isArray(b.extraRoots) ? b.extraRoots : String(b.extraRoots).split('\n'))
      .map((s) => String(s).trim().replace(/\/+$/, '')).filter(Boolean);
    if (list.some((p) => !p.startsWith('/'))) return res.status(400).json({ error: 'every extra root must be absolute' });
    next.extraRoots = list;
  }
  if (b.paths !== undefined) {
    const list = (Array.isArray(b.paths) ? b.paths : String(b.paths).split('\n'))
      .map((s) => String(s).trim()).filter(Boolean);
    if (!list.length) return res.status(400).json({ error: 'at least one path template is required' });
    if (list.some((p) => p.includes('..'))) return res.status(400).json({ error: '".." is not allowed in a template' });
    if (list.some((p) => !p.includes('{file}') && !p.includes('{stem}'))) {
      return res.status(400).json({ error: 'each template must contain {file} or {stem}' });
    }
    next.paths = list;
  }
  // шаблоны записей конференций: имя файла задаётся в диалплане, поэтому здесь
  // разрешён «*», а {file}/{stem} наоборот бессмысленны
  if (b.conferencePaths !== undefined) {
    const list = (Array.isArray(b.conferencePaths) ? b.conferencePaths : String(b.conferencePaths).split('\n'))
      .map((s) => String(s).trim()).filter(Boolean);
    if (list.some((p) => p.includes('..'))) return res.status(400).json({ error: '".." is not allowed in a template' });
    if (list.some((p) => !p.startsWith('{root}') && !p.startsWith('/'))) {
      return res.status(400).json({ error: 'each conference template must start with {root} or /' });
    }
    next.conferencePaths = list;
  }
  if (b.altExtensions !== undefined) {
    const list = (Array.isArray(b.altExtensions) ? b.altExtensions : String(b.altExtensions).split(/[\s,]+/))
      .map((s) => String(s).trim()).filter(Boolean)
      .map((s) => (s.startsWith('.') ? s : `.${s}`));
    next.altExtensions = list;
  }

  const saved = settings.update('recordings', next);
  await auth.audit(req, 'settings.recordings', 'config.json', next);
  res.json({ settings: settings.recordings(), saved });
}));

/** "does this call's audio actually resolve?" — shows every path that is tried */
router.post('/settings/recordings/test', asyncRoute(async (req, res) => {
  const b = req.body || {};
  const col = settings.recordingColumn();
  let call = null;
  if (b.linkedid) {
    call = await one(
      `SELECT linkedid, calldate, src, dst, agent, did, recordingfile FROM cdr_calls WHERE linkedid = ?`,
      [String(b.linkedid)]
    );
  } else {
    call = await one(
      `SELECT linkedid, calldate, src, dst, agent, did, recordingfile FROM cdr_calls
       WHERE recordingfile <> '' ORDER BY calldate DESC LIMIT 1`
    );
  }
  if (!call) return res.status(404).json({ error: 'no call with a recording found' });

  // the raw column value straight from cdr, in case the summary is stale
  // у стандартной таблицы cdr во FreePBX нет колонки id — сортируем по тому,
  // что есть (sequence либо calldate)
  const S = await env.cdrSchema();
  const [wFrom, wTo] = callWindow(call);
  const raw = S.columns.includes(col) ? await one(
    `SELECT \`${col}\` AS f FROM cdr
     WHERE \`${S.callId}\` = ? AND \`${S.start}\` BETWEEN ? AND ? AND \`${col}\` <> ''
     ORDER BY \`${S.order}\` LIMIT 1`,
    [call.linkedid, wFrom, wTo]
  ) : null;
  const file = (raw && raw.f) || call.recordingfile;
  if (!file) return res.status(404).json({ error: `column ${col} is empty for this call` });

  res.json({ call, column: col, ...(await rec.probe(file, call)) });
}));

/* ------------------------------------------------- bulk recording deletion */

/** Selection shared by the preview and the execute step. */
async function selectTargets(body) {
  const f = buildFilter(body);
  const cond = [f.where ? f.where.replace(/^WHERE /, '') : null];
  const params = [...f.params];

  if (body.olderThanDays) {
    const days = parseInt(body.olderThanDays, 10);
    if (days > 0) { cond.push('c.calldate < DATE_SUB(NOW(), INTERVAL ? DAY)'); params.push(days); }
  }
  if (!body.includeWithoutRecording) cond.push("c.recordingfile <> ''");

  const where = cond.filter(Boolean).join(' AND ');
  const rows = await query(
    `SELECT c.linkedid, c.calldate, c.direction, c.src, c.dst, c.agent, c.queue,
            c.billsec, c.recordingfile
     FROM cdr_calls c ${where ? `WHERE ${where}` : ''}
     ORDER BY c.calldate LIMIT ?`,
    [...params, MAX_PURGE]
  );
  return { rows, where, params };
}

router.post('/recordings/preview', asyncRoute(async (req, res) => {
  const { rows } = await selectTargets(req.body || {});
  let bytes = 0;
  let onDisk = 0;
  const sampleSize = Math.min(rows.length, 300);
  for (let i = 0; i < sampleSize; i++) {
    const found = await rec.locate(rows[i].recordingfile, rows[i].calldate);
    if (found) { bytes += found.size; onDisk++; }
  }
  res.json({
    matched: rows.length,
    capped: rows.length >= MAX_PURGE,
    checked: sampleSize,
    onDisk,
    bytesChecked: bytes,
    estimatedBytes: sampleSize ? Math.round((bytes / sampleSize) * rows.length) : 0,
    first: rows.slice(0, 20),
    last: rows.slice(-5),
    range: { from: rows.length ? rows[0].calldate : null, to: rows.length ? rows[rows.length - 1].calldate : null },
  });
}));

router.post('/recordings/delete', asyncRoute(async (req, res) => {
  const body = req.body || {};
  if (body.confirm !== 'DELETE') {
    return res.status(400).json({ error: 'confirmation required: send confirm:"DELETE"' });
  }
  if (!body.from && !body.to && !body.range && !body.olderThanDays) {
    return res.status(400).json({ error: 'a date filter is required (from/to, range or olderThanDays)' });
  }
  const mode = body.mode === 'purge' ? 'purge' : 'files';
  const { rows } = await selectTargets(body);
  if (!rows.length) return res.json({ ok: true, matched: 0, filesDeleted: 0, bytes: 0, mode });

  let filesDeleted = 0;
  let missing = 0;
  let bytes = 0;
  const failures = [];
  for (const r of rows) {
    if (!r.recordingfile) continue;
    try {
      const out = await rec.remove(r.recordingfile, r);
      if (out.deleted) { filesDeleted++; bytes += out.bytes; } else missing++;
    } catch (e) {
      failures.push({ linkedid: r.linkedid, file: r.recordingfile, error: e.message });
    }
  }

  const ids = rows.map((r) => r.linkedid);
  // окно по дате: без индекса на linkedid апдейт/удаление иначе сканирует всю cdr
  const dates = rows.map((r) => String(r.calldate)).sort();
  const [pFrom, pTo] = callWindow({ calldate: dates[0], enddate: dates[dates.length - 1] }, 24);
  const S = await env.cdrSchema();
  const CEL = await env.celSchema().catch(() => ({ callId: 'linkedid' }));
  let rowsPurged = 0;
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const ph = batch.map(() => '?').join(',');
    if (mode === 'purge') {
      if (await env.hasCel()) {
        await query(`DELETE FROM cel WHERE \`${CEL.callId}\` IN (${ph}) AND eventtime BETWEEN ? AND ?`,
          [...batch, pFrom, pTo]);
      }
      if (await env.hasQueuelog()) {
        await query(`DELETE FROM queuelog WHERE callid IN (${ph}) AND time BETWEEN ? AND ?`,
          [...batch, pFrom, pTo]);
      }
      const r1 = await query(
        `DELETE FROM cdr WHERE \`${S.callId}\` IN (${ph}) AND \`${S.start}\` BETWEEN ? AND ?`,
        [...batch, pFrom, pTo]);
      await query(`DELETE FROM cdr_calls WHERE linkedid IN (${ph})`, batch);
      // сессии конференций, собранные из этих звонков, иначе останутся висеть
      const confs = await query(
        `SELECT DISTINCT conf_id FROM cdr_conf_members WHERE linkedid IN (${ph})`, batch);
      if (confs.length) {
        const cp = confs.map(() => '?').join(',');
        const cids = confs.map((c) => c.conf_id);
        await query(`DELETE FROM cdr_conf_members WHERE conf_id IN (${cp})`, cids);
        await query(`DELETE FROM cdr_conferences WHERE id IN (${cp})`, cids);
      }
      rowsPurged += r1.affectedRows || 0;
    } else {
      if (S.columns.includes(settings.recordingColumn())) {
        await query(
          `UPDATE cdr SET \`${settings.recordingColumn()}\` = ''
           WHERE \`${S.callId}\` IN (${ph}) AND \`${S.start}\` BETWEEN ? AND ?`,
          [...batch, pFrom, pTo]
        );
      }
      await query(`UPDATE cdr_calls SET recordingfile = '' WHERE linkedid IN (${ph})`, batch);
    }
  }

  const summary = {
    mode, matched: rows.length, filesDeleted, missing, bytes, rowsPurged,
    failures: failures.slice(0, 20),
    from: rows[0].calldate, to: rows[rows.length - 1].calldate,
    filter: { ...body, confirm: undefined },
  };
  await auth.audit(req, mode === 'purge' ? 'recordings.purge' : 'recordings.delete',
    `${summary.from} .. ${summary.to}`, summary);
  res.json({ ok: true, ...summary });
}));

/* ------------------------------------------------------------------- etl -- */

router.post('/etl', asyncRoute(async (req, res) => {
  const full = req.body && req.body.full;
  const args = [path.join(ROOT, 'bin', 'etl.js')];
  if (full) args.push('--full');
  const child = spawn(process.execPath, args, { cwd: ROOT });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('close', async (code) => {
    await auth.audit(req, 'etl.run', full ? 'full' : 'incremental', out.trim().slice(0, 2000));
    res.json({ ok: code === 0, code, output: out.trim() });
  });
}));

module.exports = router;
