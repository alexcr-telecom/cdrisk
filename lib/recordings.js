'use strict';
/**
 * Recording lookup, streaming and deletion.
 *
 * Where the audio lives is configurable (admin UI → «Записи разговоров» /
 * config.json → recordings): which cdr column holds the name, which roots to
 * search and which path templates to expand. FreePBX default is
 * <root>/YYYY/MM/DD/<name>, with the date taken from the file name and the call
 * date as fallback.
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const settings = require('./settings');

const MIME = {
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
  '.gsm': 'audio/x-gsm', '.g722': 'audio/G722', '.m4a': 'audio/mp4',
  '.g729': 'audio/G729', '.sln': 'audio/basic',
};

/** Reject anything that is not a plain file name. */
function safeName(name) {
  const base = path.basename(String(name || '').trim());
  if (!base || base === '.' || base === '..' || base.includes('/') || base.includes('\\')) return null;
  return base;
}

/** Date/time parts from the file name (…-20260731-095606-…), else the call date. */
function stamp(file, calldate) {
  const fromName = /(?:^|[-_])(\d{4})(\d{2})(\d{2})[-_](\d{2})(\d{2})(\d{2})?/.exec(file);
  if (fromName) {
    return { Y: fromName[1], m: fromName[2], d: fromName[3], H: fromName[4], M: fromName[5], S: fromName[6] || '00' };
  }
  const s = String(calldate || '');
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return { Y: s.slice(0, 4), m: s.slice(5, 7), d: s.slice(8, 10), H: s.slice(11, 13) || '00', M: s.slice(14, 16) || '00', S: s.slice(17, 19) || '00' };
  }
  return { Y: '', m: '', d: '', H: '', M: '', S: '' };
}

const expand = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined ? m : String(vars[k])));

/**
 * Every plausible location for a recording, most likely first.
 * @param {string} file  value of the configured recording column
 * @param {object} call  { calldate, did, src, dst, agent, linkedid } — optional
 */
function candidatePaths(file, call = {}) {
  const base = safeName(file);
  if (!base) return [];
  const cfg = settings.recordings();
  const calldate = typeof call === 'string' ? call : call.calldate;
  const parts = stamp(base, calldate);
  const roots = [cfg.root, ...(cfg.extraRoots || [])].filter(Boolean);

  const stem = base.replace(/\.[^.]+$/, '');
  const names = new Set([base]);
  for (const ext of cfg.altExtensions) names.add(stem + (ext.startsWith('.') ? ext : `.${ext}`));

  const out = [];
  for (const root of roots) {
    for (const name of names) {
      for (const tpl of cfg.paths) {
        const p = expand(tpl, {
          root,
          file: name,
          stem,
          ext: path.extname(name),
          did: call.did || '', src: call.src || '', dst: call.dst || '',
          agent: call.agent || '', linkedid: call.linkedid || '',
          ...parts,
        });
        if (p && !p.includes('{')) out.push(path.normalize(p));
      }
    }
  }
  return [...new Set(out)];
}

/** @returns {Promise<{path:string,size:number,mtime:Date}|null>} */
async function locate(file, call) {
  for (const p of candidatePaths(file, call)) {
    try {
      const st = await fsp.stat(p);
      if (st.isFile()) return { path: p, size: st.size, mtime: st.mtime };
    } catch { /* next candidate */ }
  }
  return null;
}

/** Diagnostics for the settings screen: every candidate and whether it exists. */
async function probe(file, call) {
  const candidates = candidatePaths(file, call);
  const checked = [];
  for (const p of candidates) {
    try {
      const st = await fsp.stat(p);
      checked.push({ path: p, exists: st.isFile(), size: st.size });
    } catch {
      checked.push({ path: p, exists: false, size: 0 });
    }
  }
  return { file, candidates: checked, found: checked.find((c) => c.exists) || null };
}

/** Streams the file, honouring Range requests so the player can seek. */
function stream(req, res, found, { download = false, filename } = {}) {
  const ext = path.extname(found.path).toLowerCase();
  const name = filename || path.basename(found.path);
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader(
    'Content-Disposition',
    `${download ? 'attachment' : 'inline'}; filename="${name.replace(/["\\]/g, '')}"`
  );

  const range = req.headers.range;
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
  if (m) {
    const start = m[1] ? parseInt(m[1], 10) : 0;
    const end = m[2] ? Math.min(parseInt(m[2], 10), found.size - 1) : found.size - 1;
    if (Number.isNaN(start) || start > end || start >= found.size) {
      res.setHeader('Content-Range', `bytes */${found.size}`);
      return res.status(416).end();
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${found.size}`);
    res.setHeader('Content-Length', end - start + 1);
    return fs.createReadStream(found.path, { start, end }).pipe(res);
  }
  res.setHeader('Content-Length', found.size);
  return fs.createReadStream(found.path).pipe(res);
}

/** @returns {Promise<{deleted:boolean, missing:boolean, bytes:number, path:string|null}>} */
async function remove(file, call) {
  const found = await locate(file, call);
  if (!found) return { deleted: false, missing: true, bytes: 0, path: null };
  await fsp.unlink(found.path);
  return { deleted: true, missing: false, bytes: found.size, path: found.path };
}

/* ------------------------------------------------------ записи конференций */
/*
 * ConfBridge пишет файл по имени из диалплана (record_file), и в CDR этого
 * имени нет. Поэтому ищем по шаблонам с «*» и отбираем кандидатов по времени:
 * запись конференции не может появиться раньше её начала и заметно позже конца.
 */

/** Часть имени файла из данных БД — только безопасные символы. */
const safeToken = (v) => String(v == null ? '' : v).replace(/[^\w.@-]/g, '');

/** Раскрывает «*» в имени файла (каталог к этому моменту уже конкретный). */
async function globFiles(pattern) {
  const dir = path.dirname(pattern);
  const base = path.basename(pattern);
  if (dir.includes('*')) return [];                 // подстановка в каталоге не поддерживается
  const re = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
  const names = await fsp.readdir(dir).catch(() => []);
  return names.filter((n) => re.test(n)).map((n) => path.join(dir, n));
}

function conferencePatterns(conf = {}) {
  const cfg = settings.recordings();
  const parts = stamp('', conf.started || conf.calldate);
  const roots = [cfg.root, ...(cfg.extraRoots || [])].filter(Boolean);
  const out = [];
  for (const root of roots) {
    for (const tpl of cfg.conferencePaths) {
      const p = expand(tpl, {
        root,
        room: safeToken(conf.room),
        exten: safeToken(conf.exten),
        ...parts,
      });
      if (p && !p.includes('{')) out.push(path.normalize(p));
    }
  }
  return [...new Set(out)];
}

/*
 * В cdr/cel лежат «стенные» часы АТС, а mtime файла и epoch в его имени —
 * абсолютное время. Если сервер статистики живёт в другом поясе (config.json →
 * data.pbxTimezone), сравнивать их напрямую нельзя: приводим абсолютное время
 * к стенным часам АТС и уже их сравниваем со временем сессии.
 */
let tzFmt;
let tzName;
function pbxWall(date) {
  const tz = (settings.all().data || {}).pbxTimezone;
  if (!tz) return date.getTime();
  if (tzName !== tz) {
    tzName = tz;
    tzFmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
  }
  return Date.parse(`${tzFmt.format(date).replace(' ', 'T')}Z`);
}
/** Строка «YYYY-MM-DD HH:MM:SS» из БД — те же стенные часы, тот же масштаб. */
const wallOf = (s) => Date.parse(`${String(s).replace(' ', 'T')}Z`);

/** Метка времени из имени: «…-1785400000.wav» либо «…-20260730-100000…». */
function nameTime(name) {
  const epoch = /[-_](\d{10})(?:\D|$)/.exec(name);
  if (epoch) return { at: new Date(Number(epoch[1]) * 1000), absolute: true };
  const s = stamp(name, null);
  if (s.Y) return { at: new Date(`${s.Y}-${s.m}-${s.d}T${s.H}:${s.M}:${s.S}Z`), absolute: false };
  return null;
}

/**
 * Файл записи конференции: из всех совпавших по шаблону берём тот, что попал в
 * окно сессии, а из них — ближайший к её началу.
 * @returns {Promise<{path:string,size:number,mtime:Date}|null>}
 */
async function locateConference(conf) {
  if (conf && conf.recordingfile) {
    const direct = await locate(conf.recordingfile, { calldate: conf.started });
    if (direct) return direct;
  }
  const started = conf.started ? wallOf(conf.started) : null;
  const ended = conf.ended ? wallOf(conf.ended) : pbxWall(new Date());
  const lo = started === null ? -Infinity : started - 120e3;
  const hi = (ended || pbxWall(new Date())) + 900e3;

  const seen = new Set();
  const hits = [];
  for (const pattern of conferencePatterns(conf)) {
    for (const p of await globFiles(pattern)) {
      if (seen.has(p)) continue;
      seen.add(p);
      const st = await fsp.stat(p).catch(() => null);
      if (!st || !st.isFile() || !st.size) continue;
      const nt = nameTime(path.basename(p));
      // epoch в имени — абсолютный, «20260730-100000» — уже стенные часы АТС
      const when = nt ? (nt.absolute ? pbxWall(nt.at) : nt.at.getTime()) : pbxWall(st.mtime);
      if (when < lo || when > hi) continue;
      hits.push({ path: p, size: st.size, mtime: st.mtime, when });
    }
  }
  if (!hits.length) return null;
  const base = started || 0;
  hits.sort((a, b) => Math.abs(a.when - base) - Math.abs(b.when - base) || b.size - a.size);
  return hits[0];
}

/** Диагностика для экрана настроек: какие шаблоны и что нашли. */
async function probeConference(conf) {
  const patterns = conferencePatterns(conf);
  const checked = [];
  for (const pattern of patterns) {
    const files = await globFiles(pattern);
    checked.push({ pattern, matches: files.map((f) => path.basename(f)) });
  }
  return { patterns: checked, found: await locateConference(conf) };
}

async function removeConference(conf) {
  const found = await locateConference(conf);
  if (!found) return { deleted: false, missing: true, bytes: 0, path: null };
  await fsp.unlink(found.path);
  return { deleted: true, missing: false, bytes: found.size, path: found.path };
}

module.exports = {
  locate, probe, stream, remove, candidatePaths, safeName, MIME,
  locateConference, probeConference, removeConference, conferencePatterns,
};
