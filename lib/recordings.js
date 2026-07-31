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

module.exports = { locate, probe, stream, remove, candidatePaths, safeName, MIME };
