#!/usr/bin/env node
'use strict';
/**
 * Works out how this Asterisk stores non-ASCII text and (with --write) records
 * the answer in config.json.
 *
 * Asterisk/FreePBX usually talk to MySQL over a latin1 connection while writing
 * UTF-8 bytes, so names end up double encoded inside utf8mb4 columns: read back
 * as utf8 they look like "×™×'..." instead of Hebrew/Russian text.
 * In that case the fix is to read with charset latin1 and decode the raw bytes
 * as UTF-8 (db.charset = "latin1", db.decodeUtf8 = true).
 */
const mysql = require('mysql2/promise');
const settings = require('../lib/settings');

// Реальные письменности против «мусорных» диапазонов, в которые попадает
// двойная кодировка (Latin-1 supplement, типографские символы, U+FFFD).
const SCRIPT = /[\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0370-\u03FF\u4E00-\u9FFF\u3040-\u30FF]/g;
const SUSPECT = /[\u00A0-\u00FF\u2010-\u27BF\uFFFD]/g;

// многобайтовые значения: LENGTH (байты) не равен CHAR_LENGTH (символы)
const SAMPLE = `SELECT clid FROM cdr
                WHERE clid <> '' AND LENGTH(clid) <> CHAR_LENGTH(clid)
                ORDER BY calldate DESC LIMIT 30`;

const { undouble } = require('../lib/db');

/** Одна выборка через обычное utf8mb4-подключение — чинить будем уже в Node. */
async function sample() {
  const cfg = settings.all().db;
  const conn = await mysql.createConnection({
    host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password,
    database: cfg.database, charset: 'utf8mb4_unicode_ci',
  });
  try {
    const [rows] = await conn.query(SAMPLE);
    return rows.map((r) => r.clid).filter(Boolean);
  } finally {
    await conn.end();
  }
}

const count = (rows, re) => rows.reduce((n, v) => n + ((v.match(re) || []).length), 0);
/** больше символов настоящих алфавитов и меньше «мусора» — лучше */
const score = (rows) => count(rows, SCRIPT) - count(rows, SUSPECT);

async function main() {
  const asUtf8 = await sample().catch(() => []);
  if (!asUtf8.length) {
    console.log('charset: нелатинских имён в cdr не найдено — оставляем utf8mb4');
    return { charset: 'utf8mb4_unicode_ci', decodeUtf8: false };
  }
  const asLatin1 = asUtf8.map(undouble);
  const scoreUtf8 = score(asUtf8);
  const scoreLatin1 = score(asLatin1);

  console.log(`charset: образцов ${asUtf8.length}; оценка как есть=${scoreUtf8}, после починки=${scoreLatin1}`);
  console.log(`  utf8mb4:     ${asUtf8[0]}`);
  if (asLatin1[0]) console.log(`  latin1+utf8: ${asLatin1[0]}`);

  return scoreLatin1 > scoreUtf8
    ? { charset: 'utf8mb4_unicode_ci', decodeUtf8: true }
    : { charset: 'utf8mb4_unicode_ci', decodeUtf8: false };
}

main()
  .then((res) => {
    if (process.argv.includes('--write')) {
      settings.update('db', res);
      console.log(`charset: записано в config.json → ${res.decodeUtf8 ? 'decodeUtf8 включён' : 'без изменений'}`);
    } else {
      console.log(`charset: рекомендуется ${res.decodeUtf8 ? 'починка двойной кодировки (decodeUtf8)' : 'без изменений'} (--write чтобы применить)`);
    }
    process.exit(0);
  })
  .catch((e) => { console.error('charset:', e.message); process.exit(1); });
