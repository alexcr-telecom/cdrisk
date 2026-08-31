'use strict';
/**
 * Session based authentication + the permission model.
 *
 * Permissions live on the account row (see sql/auth.sql):
 *   role            admin | supervisor | agent
 *   ext_scope       '*' or '151,152' — which internal extensions the account
 *                   may listen to
 *   queue_scope     '*' or '1003,1004' — which queues the account may see
 *                   (both scopes narrow independently; with restrict_calls set
 *                   they also filter the call list and every report)
 *   can_play        listen to a recording
 *   can_download    download the audio file
 *   can_delete      delete a single recording
 *   can_export      CSV export
 * Admins implicitly hold every permission and always see every extension.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { query, one, config, ROOT, CONFIG_FILE } = require('./db');

const SESSION_DAYS = (config.auth && config.auth.sessionDays) || 7;
const COOKIE = 'cdrisk_sid';

/* ------------------------------------------------------------------ setup -- */

async function ensureSchema() {
  const ddl = fs.readFileSync(path.join(ROOT, 'sql', 'auth.sql'), 'utf8');
  const statements = ddl.split(/;\s*$/m).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
  for (const stmt of statements) await query(stmt);
}

/** Creates the first admin if the table is empty; returns the generated password. */
async function bootstrapAdmin() {
  const row = await one('SELECT COUNT(*) n FROM cdrisk_users');
  if (row.n > 0) return null;
  const password = crypto.randomBytes(9).toString('base64url');
  await createUser({
    username: 'admin',
    password,
    display_name: 'Administrator',
    role: 'admin',
    ext_scope: '*',
    can_play: 1, can_download: 1, can_delete: 1, can_export: 1, restrict_calls: 0,
  });
  // рядом с конфигом, а не с кодом: вторая копия (CDRISK_CONFIG) не должна
  // затирать файл первой
  const file = path.join(path.dirname(CONFIG_FILE), '.initial-admin-password');
  fs.writeFileSync(file, `username: admin\npassword: ${password}\n`, { mode: 0o600 });
  return password;
}

/* ------------------------------------------------------------------ users -- */

const USER_COLUMNS = `id, username, display_name, role, ext_scope, queue_scope, can_play,
  can_download, can_delete, can_export, restrict_calls, active, created_at, last_login`;

async function createUser(u) {
  const hash = await bcrypt.hash(u.password, 10);
  const res = await query(
    `INSERT INTO cdrisk_users
       (username, password_hash, display_name, role, ext_scope, queue_scope, can_play,
        can_download, can_delete, can_export, restrict_calls, active)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [u.username, hash, u.display_name || u.username, u.role || 'agent', u.ext_scope || '*',
      u.queue_scope || '*',
      u.can_play ? 1 : 0, u.can_download ? 1 : 0, u.can_delete ? 1 : 0,
      u.can_export === undefined ? 1 : (u.can_export ? 1 : 0),
      u.restrict_calls ? 1 : 0, u.active === undefined ? 1 : (u.active ? 1 : 0)]
  );
  return res.insertId;
}

async function setPassword(id, password) {
  const hash = await bcrypt.hash(password, 10);
  await query('UPDATE cdrisk_users SET password_hash = ? WHERE id = ?', [hash, id]);
  await query('DELETE FROM cdrisk_sessions WHERE user_id = ?', [id]); // force re-login
}

const getUser = (id) => one(`SELECT ${USER_COLUMNS} FROM cdrisk_users WHERE id = ?`, [id]);
const listUsers = () => query(`SELECT ${USER_COLUMNS} FROM cdrisk_users ORDER BY username`);

/* --------------------------------------------------------------- sessions -- */

async function login(username, password, req) {
  const u = await one('SELECT * FROM cdrisk_users WHERE username = ? AND active = 1', [username]);
  if (!u) {
    await bcrypt.compare(password, '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidin'); // constant-ish time
    return null;
  }
  if (!(await bcrypt.compare(password, u.password_hash))) return null;

  const sid = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000);
  await query(
    `INSERT INTO cdrisk_sessions (id, user_id, expires_at, ip, ua) VALUES (?,?,?,?,?)`,
    [sid, u.id, expires.toISOString().slice(0, 19).replace('T', ' '),
      (req.ip || '').slice(0, 45), String(req.headers['user-agent'] || '').slice(0, 255)]
  );
  await query('UPDATE cdrisk_users SET last_login = NOW() WHERE id = ?', [u.id]);
  await query('DELETE FROM cdrisk_sessions WHERE expires_at < NOW()');
  return { sid, expires, user: await getUser(u.id) };
}

const logout = (sid) => query('DELETE FROM cdrisk_sessions WHERE id = ?', [sid]);

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** Populates req.user (or leaves it null) — never rejects. */
async function attachUser(req, res, next) {
  try {
    const sid = parseCookies(req.headers.cookie)[COOKIE];
    req.sid = sid || null;
    if (sid) {
      const row = await one(
        `SELECT u.* FROM cdrisk_sessions s JOIN cdrisk_users u ON u.id = s.user_id
         WHERE s.id = ? AND s.expires_at > NOW() AND u.active = 1`,
        [sid]
      );
      if (row) {
        delete row.password_hash;
        req.user = row;
      }
    }
  } catch (e) {
    console.error('[auth]', e.message);
  }
  next();
}

const requireAuth = (req, res, next) =>
  req.user ? next() : res.status(401).json({ error: 'auth required' });

const requireAdmin = (req, res, next) =>
  req.user && req.user.role === 'admin'
    ? next()
    : res.status(403).json({ error: 'administrator rights required' });

const requirePerm = (perm) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'auth required' });
  if (req.user.role === 'admin' || req.user[perm]) return next();
  return res.status(403).json({ error: `permission denied: ${perm}` });
};

/* ------------------------------------------------------------------ scope -- */

/** Parses a '*' / comma separated scope column. @returns {string[]|null} null = unrestricted */
function parseScope(value, user) {
  if (!user || user.role === 'admin') return null;
  const raw = String(value == null ? '*' : value).trim();
  if (!raw || raw === '*') return null;
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : null;
}

/** Extensions this account may reach. @returns {string[]|null} null = all */
const scopeList = (user) => parseScope(user && user.ext_scope, user);
/** Queues this account may reach. @returns {string[]|null} null = all */
const queueScopeList = (user) => parseScope(user && user.queue_scope, user);

/**
 * May this account listen to / delete the recording of this call?
 * Each scope narrows independently: with ext_scope '151' and queue_scope '1004'
 * the call must involve 151 *and* belong to queue 1004.
 */
function callInScope(user, call) {
  const exts = scopeList(user);
  if (exts) {
    const fields = [call.agent, call.src, call.dst].map((v) => String(v || ''));
    if (!exts.some((ext) => fields.includes(ext))) return false;
  }
  const queues = queueScopeList(user);
  if (queues && !queues.includes(String(call.queue || ''))) return false;
  return true;
}

/** SQL fragment (with params) restricting a cdr_calls query to the user's scopes. */
function scopeSql(user, alias = 'c') {
  if (!user || !user.restrict_calls || user.role === 'admin') return { sql: '', params: [] };
  const parts = [];
  const params = [];
  const exts = scopeList(user);
  if (exts) {
    const ph = exts.map(() => '?').join(',');
    parts.push(`(${alias}.agent IN (${ph}) OR ${alias}.src IN (${ph}) OR ${alias}.dst IN (${ph}))`);
    params.push(...exts, ...exts, ...exts);
  }
  const queues = queueScopeList(user);
  if (queues) {
    const ph = queues.map(() => '?').join(',');
    parts.push(`${alias}.queue IN (${ph})`);
    params.push(...queues);
  }
  return parts.length ? { sql: parts.join(' AND '), params } : { sql: '', params: [] };
}

/* ------------------------------------------------------------------ audit -- */

async function audit(req, action, target, detail) {
  try {
    await query(
      'INSERT INTO cdrisk_audit (user_id, username, action, target, detail, ip) VALUES (?,?,?,?,?,?)',
      [req.user ? req.user.id : null, req.user ? req.user.username : '', action,
        String(target || '').slice(0, 255),
        detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)),
        (req.ip || '').slice(0, 45)]
    );
  } catch (e) {
    console.error('[audit]', e.message);
  }
}

/** Public view of the signed-in account, as the UI needs it. */
const publicUser = (u) => u && ({
  id: u.id,
  username: u.username,
  display_name: u.display_name,
  role: u.role,
  ext_scope: u.ext_scope,
  queue_scope: u.queue_scope,
  scope: scopeList(u),
  queueScope: queueScopeList(u),
  can_play: !!u.can_play || u.role === 'admin',
  can_download: !!u.can_download || u.role === 'admin',
  can_delete: !!u.can_delete || u.role === 'admin',
  can_export: !!u.can_export || u.role === 'admin',
  can_admin: u.role === 'admin',
  restrict_calls: !!u.restrict_calls && u.role !== 'admin',
});

module.exports = {
  COOKIE, SESSION_DAYS, ensureSchema, bootstrapAdmin, createUser, setPassword, getUser,
  listUsers, login, logout, attachUser, requireAuth, requireAdmin, requirePerm,
  scopeList, queueScopeList, callInScope, scopeSql, audit, publicUser, USER_COLUMNS,
};
