#!/usr/bin/env node
'use strict';
/**
 * Account management from the shell (useful when nobody can sign in).
 *
 *   node bin/user.js list
 *   node bin/user.js add operator1 --password 'secret123' --role agent \
 *        --scope 151,152 --queues 1003,1004 --play --no-download --no-delete --restrict
 *   node bin/user.js passwd admin --password 'newsecret'
 *   node bin/user.js set operator1 --scope '*' --delete
 *   node bin/user.js disable operator1
 *   node bin/user.js remove operator1
 */
const crypto = require('crypto');
const { query, one, getPool } = require('../lib/db');
const auth = require('../lib/auth');

const args = process.argv.slice(2);
const cmd = args[0];
const name = args[1];

const flag = (n) => args.includes(`--${n}`);
const noFlag = (n) => args.includes(`--no-${n}`);
const value = (n, def) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const tri = (n, current) => (flag(n) ? 1 : noFlag(n) ? 0 : current);

async function main() {
  await auth.ensureSchema();

  if (cmd === 'list' || !cmd) {
    const rows = await auth.listUsers();
    console.log(['username', 'role', 'extensions', 'queues', 'play', 'dl', 'del', 'export', 'restrict', 'active', 'last login'].join('\t'));
    for (const u of rows) {
      console.log([u.username, u.role, u.ext_scope, u.queue_scope, u.can_play, u.can_download, u.can_delete,
        u.can_export, u.restrict_calls, u.active, u.last_login || '-'].join('\t'));
    }
    return;
  }

  if (!name) throw new Error(`usage: node bin/user.js ${cmd} <username> [options]`);
  const existing = await one('SELECT * FROM cdrisk_users WHERE username = ?', [name]);

  switch (cmd) {
    case 'add': {
      if (existing) throw new Error(`user ${name} already exists`);
      const password = value('password') || crypto.randomBytes(9).toString('base64url');
      await auth.createUser({
        username: name,
        password,
        display_name: value('display', name),
        role: value('role', 'agent'),
        ext_scope: value('scope', '*'),
        queue_scope: value('queues', '*'),
        can_play: tri('play', 1),
        can_download: tri('download', 0),
        can_delete: tri('delete', 0),
        can_export: tri('export', 1),
        restrict_calls: tri('restrict', 0),
        active: 1,
      });
      console.log(`created ${name}${value('password') ? '' : ` with password: ${password}`}`);
      return;
    }
    case 'passwd': {
      if (!existing) throw new Error(`no such user: ${name}`);
      const password = value('password') || crypto.randomBytes(9).toString('base64url');
      await auth.setPassword(existing.id, password);
      console.log(`password for ${name} set${value('password') ? '' : ` to: ${password}`}`);
      return;
    }
    case 'set': {
      if (!existing) throw new Error(`no such user: ${name}`);
      const next = {
        display_name: value('display', existing.display_name),
        role: value('role', existing.role),
        ext_scope: value('scope', existing.ext_scope),
        queue_scope: value('queues', existing.queue_scope),
        can_play: tri('play', existing.can_play),
        can_download: tri('download', existing.can_download),
        can_delete: tri('delete', existing.can_delete),
        can_export: tri('export', existing.can_export),
        restrict_calls: tri('restrict', existing.restrict_calls),
      };
      await query(
        `UPDATE cdrisk_users SET display_name=?, role=?, ext_scope=?, queue_scope=?, can_play=?,
         can_download=?, can_delete=?, can_export=?, restrict_calls=? WHERE id=?`,
        [next.display_name, next.role, next.ext_scope, next.queue_scope, next.can_play,
          next.can_download, next.can_delete, next.can_export, next.restrict_calls, existing.id]
      );
      console.log(`updated ${name}`);
      return;
    }
    case 'enable':
    case 'disable': {
      if (!existing) throw new Error(`no such user: ${name}`);
      await query('UPDATE cdrisk_users SET active = ? WHERE id = ?', [cmd === 'enable' ? 1 : 0, existing.id]);
      if (cmd === 'disable') await query('DELETE FROM cdrisk_sessions WHERE user_id = ?', [existing.id]);
      console.log(`${name} ${cmd}d`);
      return;
    }
    case 'remove': {
      if (!existing) throw new Error(`no such user: ${name}`);
      await query('DELETE FROM cdrisk_sessions WHERE user_id = ?', [existing.id]);
      await query('DELETE FROM cdrisk_users WHERE id = ?', [existing.id]);
      console.log(`removed ${name}`);
      return;
    }
    default:
      throw new Error(`unknown command: ${cmd}`);
  }
}

main()
  .then(() => getPool().end())
  .catch(async (e) => {
    console.error('error:', e.message);
    await getPool().end().catch(() => {});
    process.exit(1);
  });
