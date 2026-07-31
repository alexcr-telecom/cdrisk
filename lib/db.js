'use strict';
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const ROOT = path.join(__dirname, '..');
// CDRISK_CONFIG позволяет запустить вторую копию (или тест) с другим конфигом
const CONFIG_FILE = process.env.CDRISK_CONFIG || path.join(ROOT, 'config.json');
const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));

/**
 * Asterisk/FreePBX commonly write UTF-8 bytes over a latin1 connection, so text
 * ends up "double encoded" inside utf8mb4 columns: Hebrew "\u05d9" is stored as
 * the two characters "\u00d7\u0099". Reading such a value as UTF-8 gives mojibake.
 *
 * undouble() repairs exactly those values and leaves everything else alone: only
 * strings whose characters all fit in one byte AND form valid UTF-8 when mapped
 * back to bytes are re-decoded. Genuine UTF-8 (Cyrillic, Hebrew, emoji) has
 * characters above U+00FF and is never touched, so enabling this on a healthy
 * database is harmless. bin/detect-charset.js decides and sets db.decodeUtf8.
 */
const RAW_TYPES = new Set(['STRING', 'VAR_STRING', 'VARCHAR', 'BLOB', 'TINY_BLOB',
  'MEDIUM_BLOB', 'LONG_BLOB', 'JSON']);

// байты 0x80-0x9F, которые клиент прочитал как CP1252, а не как latin1
const CP1252 = new Map([[0x20AC, 0x80], [0x201A, 0x82], [0x0192, 0x83], [0x201E, 0x84],
  [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87], [0x02C6, 0x88], [0x2030, 0x89],
  [0x0160, 0x8A], [0x2039, 0x8B], [0x0152, 0x8C], [0x017D, 0x8E], [0x2018, 0x91],
  [0x2019, 0x92], [0x201C, 0x93], [0x201D, 0x94], [0x2022, 0x95], [0x2013, 0x96],
  [0x2014, 0x97], [0x02DC, 0x98], [0x2122, 0x99], [0x0161, 0x9A], [0x203A, 0x9B],
  [0x0153, 0x9C], [0x017E, 0x9E], [0x0178, 0x9F]]);

// кириллица, иврит, арабский, греческий, CJK — признак удачной расшифровки
const SCRIPT_RE = /[\u0370-\u03ff\u0400-\u04ff\u0590-\u05ff\u0600-\u06ff\u3040-\u30ff\u4e00-\u9fff]/;

function undouble(str) {
  if (typeof str !== 'string' || !/[^\u0000-\u007f]/.test(str)) return str;
  const bytes = Buffer.alloc(str.length);
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c <= 0xff) bytes[i] = c;
    else if (CP1252.has(c)) bytes[i] = CP1252.get(c);
    else return str;                                   // настоящий Unicode — не трогаем
  }
  const decoded = bytes.toString('utf8');
  const broken = (decoded.match(/\ufffd/g) || []).length;
  if (broken === 0) return decoded;
  // Поле могло быть обрезано по длине посередине символа (varchar(80) и длинное
  // имя). Отбрасываем «хвост» только если расшифровка дала настоящий алфавит —
  // иначе это обычная строка в latin1 ("café"), её трогать нельзя.
  const gainedScript = SCRIPT_RE.test(decoded);
  if (gainedScript && broken <= 2 && decoded.indexOf('\ufffd') >= decoded.length - 3) {
    return decoded.replace(/\ufffd/g, '').trimEnd();
  }
  return str;
}

let pool = null;
function getPool() {
  if (!pool) {
    const decodeUtf8 = !!config.db.decodeUtf8;
    pool = mysql.createPool({
      host: config.db.host,
      port: config.db.port,
      user: config.db.user,
      password: config.db.password,
      database: config.db.database,
      connectionLimit: config.db.connectionLimit || 8,
      waitForConnections: true,
      dateStrings: true,
      decimalNumbers: true, // SUM()/AVG() come back as numbers, not strings
      charset: config.db.charset || 'utf8mb4_unicode_ci',
      ...(decodeUtf8 ? {
        typeCast: (field, next) => {
          if (RAW_TYPES.has(field.type)) {
            const buf = field.buffer();
            return buf === null ? null : undouble(buf.toString('utf8'));
          }
          return next();
        },
      } : {}),
    });
  }
  return pool;
}

async function query(sql, params = []) {
  const [rows] = await getPool().query(sql, params);
  return rows;
}

async function one(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

module.exports = { config, getPool, query, one, undouble, ROOT, CONFIG_FILE };
