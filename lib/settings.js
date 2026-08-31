'use strict';
/**
 * Runtime settings backed by config.json.
 *
 * The recordings block is editable from the admin UI, so it is read through
 * this module (never captured at require time) and written back atomically.
 */
const fs = require('fs');
const path = require('path');
const { ROOT } = require('./db');

const FILE = process.env.CDRISK_CONFIG || path.join(ROOT, 'config.json');

const RECORDING_DEFAULTS = {
  // cdr column holding the file name ('recordingfile' on FreePBX, 'userfield'
  // on some setups); 'auto' takes the first non-empty of the two
  field: 'recordingfile',
  root: '/var/spool/asterisk/monitor',
  extraRoots: [],
  // where to look, in order. Placeholders:
  //   {root} {file} {stem} {ext} {Y} {m} {d} {H} {M} {S} {did} {src} {dst} {agent} {linkedid}
  paths: ['{root}/{Y}/{m}/{d}/{file}', '{root}/{file}'],
  altExtensions: ['.wav', '.mp3', '.WAV', '.gsm', '.ogg'],
  // Записи конференций ConfBridge не попадают в cdr: имя файла задаётся в
  // диалплане (CONFBRIDGE(bridge,record_file)) и на диск кладётся как есть,
  // обычно с добавленной меткой времени. Поэтому ищем их по шаблонам с «*».
  // Плейсхолдеры: {root} {room} {exten} {Y} {m} {d}
  conferencePaths: [
    '{root}/{Y}/{m}/{d}/confbridge-{room}-*',
    '{root}/confbridge-{room}-*',
    '{root}/{Y}/{m}/{d}/room_{exten}_*',
    '{root}/room_{exten}_*',
    '{root}/{Y}/{m}/{d}/*{room}*',
    '{root}/*{room}*',
  ],
};

let cache = null;
let mtime = 0;

function load() {
  const st = fs.statSync(FILE);
  if (!cache || st.mtimeMs !== mtime) {
    cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    mtime = st.mtimeMs;
  }
  return cache;
}

/** Full config, re-read whenever config.json changes on disk. */
const all = () => load();

/** Recordings settings with defaults applied. */
function recordings() {
  const cfg = load().recordings || {};
  const out = { ...RECORDING_DEFAULTS, ...cfg };
  // legacy key: flat:true meant "look in the root directly"
  if (cfg.flat && !out.paths.includes('{root}/{file}')) out.paths = [...out.paths, '{root}/{file}'];
  if (!Array.isArray(out.paths) || !out.paths.length) out.paths = [...RECORDING_DEFAULTS.paths];
  if (!Array.isArray(out.extraRoots)) out.extraRoots = [];
  if (!Array.isArray(out.altExtensions) || !out.altExtensions.length) {
    out.altExtensions = [...RECORDING_DEFAULTS.altExtensions];
  }
  if (!Array.isArray(out.conferencePaths) || !out.conferencePaths.length) {
    out.conferencePaths = [...RECORDING_DEFAULTS.conferencePaths];
  }
  return out;
}

/** The cdr/cdr_calls column that stores the recording name. */
function recordingColumn() {
  const f = recordings().field;
  return f === 'auto' ? 'recordingfile' : f;
}

/**
 * SQL-выражение с именем файла записи для таблицы cdr. Колонки может не быть:
 * на голом Asterisk запись обычно кладут в userfield, а recordingfile — колонка
 * FreePBX. schema — результат env.cdrSchema() (можно не передавать).
 */
function recordingExpr(schema) {
  const known = (c) => !schema || !schema.columns || schema.columns.includes(c);
  const f = recordings().field;
  if (f === 'auto') {
    const parts = ['recordingfile', 'userfield'].filter(known).map((c) => `NULLIF(\`${c}\`,'')`);
    return parts.length ? `COALESCE(${parts.join(', ')})` : "''";
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(f) && known(f)) return `\`${f}\``;
  return known('recordingfile') ? '`recordingfile`' : "''";
}

/** Merge a partial section into config.json (atomic write). */
function update(section, values) {
  const cfg = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  cfg[section] = { ...(cfg[section] || {}), ...values };
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o640 });
  fs.renameSync(tmp, FILE);
  cache = cfg;
  mtime = fs.statSync(FILE).mtimeMs;
  return cfg[section];
}

module.exports = { all, recordings, recordingColumn, recordingExpr, update, RECORDING_DEFAULTS, FILE };
