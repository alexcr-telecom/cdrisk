/* CDRisk — Asterisk CDR/CEL statistics UI */
(function () {
  'use strict';

  const API = location.pathname.replace(/[^/]*$/, '') + 'api';

  const State = {
    lang: localStorage.getItem('cdrisk.lang') || 'ru',
    theme: localStorage.getItem('cdrisk.theme') || 'auto',
    view: 'dashboard',
    user: null,
    meta: null,
    filters: {
      range: '7d', from: '', to: '', direction: '', disposition: '',
      queue: '', agent: '', extension: '', did: '', search: '',
    },
    calls: { page: 1, pageSize: 50, sort: 'calldate', dir: 'desc', total: 0 },
    bucket: 'day',
    sla: 20,
    missed: { callback: 'no', via: '', page: 1, pageSize: 50, sort: 'calldate', dir: 'desc', bucket: 'day' },
    conf: { room: '', hasRecording: 0, page: 1, pageSize: 50, sort: 'started', dir: 'desc', bucket: 'day' },
    depth: 0,     // how many in-app steps deep we are (drives the back button)
  };

  let openModalRef = null;   // the call card, when one is open

  /* ------------------------------------------------------------ utilities */

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function T(key, vars) {
    const dict = window.I18N[State.lang] || window.I18N.ru;
    let s = dict[key] !== undefined ? dict[key] : (window.I18N.en[key] !== undefined ? window.I18N.en[key] : key);
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.replace(new RegExp(`\\{${k}\\}`, 'g'), v);
    return s;
  }

  const esc = (v) => String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const fmtInt = (n) => (n === null || n === undefined || n === '' ? '—' : Number(n).toLocaleString(State.lang === 'ru' ? 'ru-RU' : 'en-US'));
  const fmtPct = (n, d = 1) => `${(Number(n) || 0).toFixed(d)}%`;

  function fmtDur(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    return `${m}:${String(r).padStart(2, '0')}`;
  }
  const fmtDurLong = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return h ? `${h} ${State.lang === 'ru' ? 'ч' : 'h'} ${m} ${State.lang === 'ru' ? 'мин' : 'min'}`
             : `${m} ${State.lang === 'ru' ? 'мин' : 'min'}`;
  };
  const fmtBytes = (b) => {
    const n = Number(b) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
    if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
    return `${(n / 1073741824).toFixed(2)} GB`;
  };
  const fmtTime = (dt) => (dt ? String(dt).replace('T', ' ').slice(0, 19) : '—');
  const fmtDay = (dt) => String(dt || '').slice(0, 10);
  const shortDay = (dt) => {
    const d = String(dt || '');
    return d.length >= 10 ? d.slice(8, 10) + '.' + d.slice(5, 7) : d;
  };

  const dispClass = (d) => ({
    'ANSWERED': 'answered', 'NO ANSWER': 'noanswer', 'BUSY': 'busy', 'FAILED': 'failed',
  }[d] || '');
  const dirMark = (d) => ({ in: '↘', out: '↗', internal: '↔' }[d] || '•');
  const extName = (ext) => (State.meta && State.meta.extNames && State.meta.extNames[ext]) || '';
  const withName = (ext) => {
    const n = extName(ext);
    return n ? `${ext} · ${n}` : ext || '—';
  };

  /* ----------------------------------------------------------------- http */

  let inflight = 0;
  function busy(on) {
    inflight = Math.max(0, inflight + (on ? 1 : -1));
    const mark = document.querySelector('.brand .mark');
    if (mark) mark.classList.toggle('busy', inflight > 0);
  }

  async function api(path, opts = {}) {
    busy(true);
    let res;
    try {
      res = await fetch(`${API}${path}`, {
      credentials: 'same-origin',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      ...opts,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
    } finally { busy(false); }
    if (res.status === 401) { showLogin(); throw new Error('unauthorised'); }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) throw Object.assign(new Error((data && data.error) || res.statusText), { data, status: res.status });
    return data;
  }

  function toast(message, kind = 'info') {
    const t = document.createElement('div');
    t.className = `toast ${kind}`;
    t.textContent = message;
    $('#toast-root').appendChild(t);
    setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; }, 3600);
    setTimeout(() => t.remove(), 4000);
  }

  /* -------------------------------------------------------------- history */
  /* The view + filters live in the URL hash, so the browser Back button (and
     the in-app one) walk back through drill-downs instead of leaving the app. */

  const snapshot = () => ({
    view: State.view,
    filters: { ...State.filters },
    page: State.calls.page,
    bucket: State.bucket,
    missed: { ...State.missed },
    conf: { ...State.conf },
    depth: State.depth,
  });

  function urlFor(state) {
    const q = new URLSearchParams();
    q.set('view', state.view);
    for (const [k, v] of Object.entries(state.filters)) if (v) q.set(k, v);
    if (state.page > 1) q.set('page', state.page);
    if (state.view === 'missed' && state.missed) {
      if (state.missed.callback) q.set('callback', state.missed.callback);
      if (state.missed.via) q.set('via', state.missed.via);
    }
    return `${location.pathname}${location.search}#${q.toString()}`;
  }

  /** push = a new step (Back returns here); replace = same step, new details */
  function syncHistory({ push = false, extra = null } = {}) {
    const st = { ...snapshot(), ...(extra || {}) };
    if (push) history.pushState(st, '', urlFor(st));
    else history.replaceState(st, '', urlFor(st));
    updateBackButton();
  }

  function updateBackButton() {
    const btn = $('#btn-back');
    if (btn) btn.hidden = !(State.depth > 0);
  }

  function readHash() {
    const q = new URLSearchParams(location.hash.replace(/^#/, ''));
    if (![...q.keys()].length) return null;
    const filters = { ...State.filters };
    for (const k of Object.keys(filters)) filters[k] = q.get(k) || '';
    if (!filters.range && !filters.from && !filters.to) filters.range = '7d';
    return {
      view: VIEWS[q.get('view')] ? q.get('view') : 'dashboard',
      filters,
      page: parseInt(q.get('page'), 10) || 1,
      missed: {
        ...State.missed,
        callback: q.get('callback') === null ? State.missed.callback : q.get('callback'),
        via: q.get('via') || '',
      },
      depth: 0,
    };
  }

  /** Applies a history entry without touching the history stack. */
  function restore(state) {
    State.view = state.view;
    State.filters = { ...State.filters, ...state.filters };
    State.calls.page = state.page || 1;
    if (state.bucket) State.bucket = state.bucket;
    if (state.missed) State.missed = { ...State.missed, ...state.missed };
    if (state.conf) State.conf = { ...State.conf, ...state.conf };
    State.depth = state.depth || 0;
    syncFilterInputs();
    showView(State.view);
    updateBackButton();
    refresh();
  }

  /** Pushes the controls' values back into the DOM (after Back/Forward). */
  function syncFilterInputs() {
    if (!State.user) return;
    $('#f-from').value = State.filters.from || '';
    $('#f-to').value = State.filters.to || '';
    $('#f-search').value = State.filters.search || '';
    renderFilterBar();
    for (const [id, key] of [['#f-direction', 'direction'], ['#f-disposition', 'disposition'],
      ['#f-queue', 'queue'], ['#f-agent', 'agent'], ['#f-extension', 'extension'], ['#f-did', 'did']]) {
      const el = $(id);
      if (el) el.value = State.filters[key] || '';
    }
  }

  window.addEventListener('popstate', (ev) => {
    // an open call card is its own history step: Back just closes it
    if (openModalRef) {
      const m = openModalRef;
      openModalRef = null;
      m.dismiss();
      if (!ev.state || !ev.state.modal) return;
    }
    if (!State.user) return;
    restore(ev.state || readHash() || snapshot());
  });

  /* ------------------------------------------------------------ filtering */

  function filterQuery(extra = {}) {
    const f = State.filters;
    const q = new URLSearchParams();
    if (f.from || f.to) {
      if (f.from) q.set('from', f.from);
      if (f.to) q.set('to', f.to);
    } else if (f.range) q.set('range', f.range);
    for (const k of ['direction', 'disposition', 'queue', 'agent', 'extension', 'did', 'search']) {
      if (f[k]) q.set(k, f[k]);
    }
    for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== '') q.set(k, v);
    return q.toString();
  }

  const RANGES = ['today', 'yesterday', '7d', '30d', '90d', 'mtd', 'all'];

  const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  /** Границы выбранного периода на клиенте — теми же правилами, что на сервере. */
  function effectiveRange() {
    const f = State.filters;
    if (f.from || f.to) return { from: f.from || null, to: f.to || null };
    const now = new Date();
    const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const back = (n) => isoDay(new Date(day0.getTime() - n * 86400000));
    switch (f.range) {
      case 'today': return { from: isoDay(day0), to: isoDay(day0) };
      case 'yesterday': return { from: back(1), to: back(1) };
      case '7d': return { from: back(6), to: isoDay(day0) };
      case '30d': return { from: back(29), to: isoDay(day0) };
      case '90d': return { from: back(89), to: isoDay(day0) };
      case 'mtd': return { from: isoDay(new Date(now.getFullYear(), now.getMonth(), 1)), to: isoDay(day0) };
      default: return { from: null, to: null };
    }
  }

  /**
   * Данные в базе могут заканчиваться раньше выбранного периода — например,
   * когда выгрузка снята неделю назад. Пустой экран в этом случае врёт:
   * говорим, чем он вызван, и даём кнопку перейти к последним данным.
   */
  function renderRangeHint() {
    const host = $('#range-hint');
    if (!host || !State.meta || !State.meta.range || !State.meta.range.mx) return;
    const dataTo = String(State.meta.range.mx).slice(0, 10);
    const dataFrom = String(State.meta.range.mn).slice(0, 10);
    const sel = effectiveRange();
    const gap = (sel.from && sel.from > dataTo) || (sel.to && sel.to < dataFrom);
    host.hidden = !gap;
    if (!gap) return;
    host.innerHTML = `<span>${esc(T('range.nodata', { from: dataFrom, to: dataTo }))}</span>
      <button class="btn small" id="range-jump">${esc(T('range.jump'))}</button>`;
    $('#range-jump').onclick = () => {
      const end = new Date(`${dataTo}T00:00:00`);
      const start = new Date(end.getTime() - 6 * 86400000);
      State.filters.from = isoDay(start);
      State.filters.to = dataTo;
      State.calls.page = 1;
      $('#f-from').value = State.filters.from;
      $('#f-to').value = State.filters.to;
      renderFilterBar(); syncHistory(); refresh();
    };
  }

  function renderFilterBar() {
    const presets = $('#range-presets');
    presets.innerHTML = RANGES.map((r) =>
      `<button data-range="${r}" class="${State.filters.range === r && !State.filters.from ? 'active' : ''}">${esc(T(`range.${r}`))}</button>`
    ).join('');
    $$('#range-presets button').forEach((b) => b.onclick = () => {
      State.filters.range = b.dataset.range;
      State.filters.from = State.filters.to = '';
      $('#f-from').value = ''; $('#f-to').value = '';
      State.calls.page = 1;
      renderFilterBar(); syncHistory(); refresh();
    });

    const opt = (v, label, sel) => `<option value="${esc(v)}"${sel === v ? ' selected' : ''}>${esc(label)}</option>`;
    $('#f-direction').innerHTML = opt('', T('filters.direction') + ': ' + T('filters.all'), State.filters.direction) +
      ['in', 'out', 'internal'].map((d) => opt(d, T(`dir.${d}`), State.filters.direction)).join('');
    $('#f-disposition').innerHTML = opt('', T('filters.disposition') + ': ' + T('filters.all'), State.filters.disposition) +
      ['ANSWERED', 'NO ANSWER', 'BUSY', 'FAILED'].map((d) => opt(d, T(`disp.${d}`), State.filters.disposition)).join('');
    $('#f-queue').innerHTML = opt('', T('filters.queue') + ': ' + T('filters.all'), State.filters.queue) +
      (State.meta ? State.meta.queues.map((q) => opt(q.v, `${q.v} (${q.n})`, State.filters.queue)).join('') : '');
    $('#f-agent').innerHTML = opt('', T('filters.agent') + ': ' + T('filters.all'), State.filters.agent) +
      (State.meta ? State.meta.agents.map((a) => opt(a.v, withName(a.v), State.filters.agent)).join('') : '');
    $('#f-extension').innerHTML = opt('', T('filters.extension') + ': ' + T('filters.all'), State.filters.extension) +
      (State.meta && State.meta.extensions
        ? State.meta.extensions.map((e) => opt(e.v, `${withName(e.v)} (${e.n})`, State.filters.extension)).join('') : '');
    $('#f-did').innerHTML = opt('', T('filters.did') + ': ' + T('filters.all'), State.filters.did) +
      (State.meta ? State.meta.dids.map((d) => opt(d.v, `${d.v} (${d.n})`, State.filters.did)).join('') : '');
    const roomSel = $('#f-room');
    if (roomSel) {
      roomSel.innerHTML = opt('', `${T('conf.filter.room')}: ${T('conf.filter.all')}`, State.conf.room)
        + ((State.meta && State.meta.rooms) || []).map((r) => opt(r.v, `${r.v} (${r.n})`, State.conf.room)).join('');
      roomSel.value = State.conf.room || '';
    }
    $('#f-search').placeholder = T('filters.search');
    $('#f-reset').textContent = T('filters.reset');
    renderRangeHint();
  }

  function bindFilterBar() {
    const onChange = (key) => (ev) => {
      State.filters[key] = ev.target.value;
      State.calls.page = 1;
      syncHistory();
      refresh();
    };
    $('#f-direction').onchange = onChange('direction');
    $('#f-disposition').onchange = onChange('disposition');
    $('#f-queue').onchange = onChange('queue');
    $('#f-agent').onchange = onChange('agent');
    $('#f-extension').onchange = onChange('extension');
    $('#f-did').onchange = onChange('did');
    const dateChange = () => {
      State.filters.from = $('#f-from').value;
      State.filters.to = $('#f-to').value;
      State.calls.page = 1;
      renderFilterBar(); syncHistory(); refresh();
    };
    $('#f-from').onchange = dateChange;
    $('#f-to').onchange = dateChange;
    let searchTimer = null;
    $('#f-search').oninput = (ev) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        State.filters.search = ev.target.value.trim();
        State.calls.page = 1;
        syncHistory();
        refresh();
      }, 350);
    };
    const roomSel = $('#f-room');
    if (roomSel) roomSel.onchange = (ev) => {
      State.conf.room = ev.target.value;
      State.conf.page = 1;
      refresh();
    };
    $('#f-reset').onclick = () => {
      State.filters = {
        range: '7d', from: '', to: '', direction: '', disposition: '',
        queue: '', agent: '', extension: '', did: '', search: '',
      };
      $('#f-search').value = '';
      $('#f-from').value = ''; $('#f-to').value = '';
      State.calls.page = 1;
      State.conf = { ...State.conf, room: '', hasRecording: 0, page: 1 };
      renderFilterBar(); syncHistory(); refresh();
    };
  }

  /* ------------------------------------------------------------ dashboard */

  function kpiTile(labelKey, value, sub, delta) {
    const d = delta === null || delta === undefined ? '' :
      `<div class="delta ${delta > 0 ? 'up' : delta < 0 ? 'down' : ''}">${delta > 0 ? '▲' : delta < 0 ? '▼' : '•'} ${Math.abs(delta).toFixed(1)}% ${esc(T('kpi.prev'))}</div>`;
    return `<div class="card tile">
      <div class="label">${esc(T(labelKey))}</div>
      <div class="value">${value}</div>
      ${sub ? `<div class="delta">${sub}</div>` : ''}${d}
    </div>`;
  }

  const pctDelta = (cur, prev) => (prev ? ((cur - prev) / prev) * 100 : null);

  async function renderDashboard() {
    const host = $('#view-dashboard');
    host.innerHTML = `<div class="spinner">${esc(T('common.loading'))}</div>`;
    const qs = filterQuery();
    const [sum, ts, dirs, heat, agents, nums, causes] = await Promise.all([
      api(`/summary?${qs}`),
      api(`/timeseries?${qs}&bucket=${State.bucket}`),
      api(`/breakdown?${qs}&by=direction`),
      api(`/heatmap?${qs}`),
      api(`/breakdown?${qs}&by=agent&limit=10`),
      api(`/numbers?${qs}&limit=10`),
      api(`/breakdown?${qs}&by=hangupcause&limit=8`),
    ]);

    const c = sum.current;
    const p = sum.previous;
    const asr = c.total ? (c.answered / c.total) * 100 : 0;
    const asrPrev = p && p.total ? (p.answered / p.total) * 100 : null;

    host.innerHTML = `
      <div class="grid kpis">
        ${kpiTile('kpi.total', fmtInt(c.total), null, p ? pctDelta(c.total, p.total) : null)}
        ${kpiTile('kpi.answered', fmtInt(c.answered), `${esc(T('kpi.asr'))}: ${fmtPct(asr)}`, asrPrev !== null ? asr - asrPrev : null)}
        ${kpiTile('kpi.missed', fmtInt(c.total - c.answered), `${esc(T('kpi.abandoned'))}: ${fmtInt(c.abandoned)}`, p ? pctDelta(c.total - c.answered, p.total - p.answered) : null)}
        ${kpiTile('kpi.acd', fmtDur(c.acd), null, p ? pctDelta(c.acd, p.acd) : null)}
        ${kpiTile('kpi.asa', `${fmtInt(c.asa)} ${esc(T('common.sec'))}`, null, p ? pctDelta(c.asa, p.asa) : null)}
        ${kpiTile('kpi.talk', fmtDurLong(c.talksec), `${esc(T('kpi.uniq'))}: ${fmtInt(c.uniq_src)}`, p ? pctDelta(c.talksec, p.talksec) : null)}
      </div>

      <div class="card">
        <h3>${esc(T('card.volume'))}
          <select class="ctl" id="bucket-sel">
            ${['hour', 'day', 'week', 'month'].map((b) => `<option value="${b}"${State.bucket === b ? ' selected' : ''}>${esc(T(`bucket.${b}`))}</option>`).join('')}
          </select>
        </h3>
        <div id="chart-volume"></div>
        <div class="legend">
          <span><i class="swatch" style="background:var(--good)"></i>${esc(T('disp.ANSWERED'))}</span>
          <span><i class="swatch" style="background:var(--serious)"></i>${esc(T('kpi.missed'))}</span>
        </div>
      </div>

      <div class="grid two">
        <div class="card">
          <h3>${esc(T('card.direction'))}</h3>
          <div id="chart-dir"></div>
          <div class="legend" id="legend-dir"></div>
        </div>
        <div class="card">
          <h3>${esc(T('card.heatmap'))}</h3>
          <div class="sub">${esc(T('common.calls'))}</div>
          <div id="chart-heat"></div>
        </div>
      </div>

      <div class="grid two">
        <div class="card">
          <h3>${esc(T('card.agents'))}</h3>
          <div id="chart-agents"></div>
        </div>
        <div class="card">
          <h3>${esc(T('card.causes'))}</h3>
          <div id="chart-causes"></div>
        </div>
      </div>

      <div class="card">
        <h3>${esc(T('card.numbers'))}</h3>
        <div class="tablewrap">
          <table class="data">
            <thead><tr>
              <th class="no-sort">${esc(T('tbl.number'))}</th><th class="no-sort">${esc(T('tbl.name'))}</th>
              <th class="no-sort num">${esc(T('tbl.calls'))}</th><th class="no-sort num">${esc(T('tbl.answered'))}</th>
              <th class="no-sort num">${esc(T('kpi.talk'))}</th><th class="no-sort">${esc(T('tbl.last'))}</th>
            </tr></thead>
            <tbody>${nums.rows.map((r) => `<tr class="rowlink" data-number="${esc(r.number)}">
              <td>${esc(r.number)}</td><td>${esc(r.name || '')}</td>
              <td class="num">${fmtInt(r.total)}</td><td class="num">${fmtInt(r.answered)}</td>
              <td class="num">${fmtDur(r.talksec)}</td><td>${esc(fmtTime(r.last_call))}</td>
            </tr>`).join('') || `<tr><td colspan="6" class="empty">${esc(T('common.none'))}</td></tr>`}</tbody>
          </table>
        </div>
      </div>`;

    $('#bucket-sel').onchange = (ev) => { State.bucket = ev.target.value; renderDashboard(); };
    $$('#view-dashboard tr[data-number]').forEach((tr) => tr.onclick = () => {
      State.filters.search = tr.dataset.number;
      $('#f-search').value = tr.dataset.number;
      switchView('calls');
    });

    const status = Charts.STATUS();
    Charts.stackedBars($('#chart-volume'), {
      rows: ts.rows,
      x: (r) => (State.bucket === 'hour' ? String(r.k).slice(5, 16) : shortDay(r.k)),
      series: [
        { key: 'answered', label: T('disp.ANSWERED'), color: status.good },
        { key: 'missed', label: T('kpi.missed'), color: status.serious },
      ],
      totalLabel: T('tbl.total'),
      height: 230,
      formatValue: fmtInt,
      emptyText: T('common.none'),
    });

    const series = Charts.SERIES();
    const dirSlices = dirs.rows.map((r, i) => ({
      label: T(`dir.${r.k}`), value: r.total, color: series[i % series.length],
    }));
    Charts.donut($('#chart-dir'), {
      slices: dirSlices, size: 190, centerValue: fmtInt(c.total), centerLabel: T('kpi.total'),
      formatValue: fmtInt, emptyText: T('common.none'),
    });
    $('#legend-dir').innerHTML = dirSlices.map((s) =>
      `<span><i class="swatch" style="background:${s.color}"></i>${esc(s.label)} · <b>${fmtInt(s.value)}</b></span>`).join('');

    Charts.heatmap($('#chart-heat'), {
      cells: heat.rows.map((r) => ({ row: r.dow - 1, col: r.hour, value: r.total, answered: r.answered })),
      rowLabels: [1, 2, 3, 4, 5, 6, 7].map((d) => T(`dow.${d}`)),
      colLabels: Array.from({ length: 24 }, (_, i) => String(i)),
      valueLabel: T('kpi.total'),
      formatValue: fmtInt,
      tooltip: (cell) => `<div class="tt-row"><span class="k">${esc(T('kpi.total'))}</span><span class="v">${fmtInt(cell.value)}</span></div>` +
        `<div class="tt-row"><span class="k">${esc(T('disp.ANSWERED'))}</span><span class="v">${fmtInt(cell.answered)}</span></div>`,
    });

    Charts.barChart($('#chart-agents'), {
      rows: agents.rows,
      label: (r) => withName(r.k),
      value: (r) => r.total,
      color: series[0],
      labelWidth: 130,
      formatValue: fmtInt,
      valueLabel: T('tbl.answered'),
      tooltip: (r) => `<div class="tt-row"><span class="k">${esc(T('tbl.calls'))}</span><span class="v">${fmtInt(r.total)}</span></div>` +
        `<div class="tt-row"><span class="k">${esc(T('tbl.acd'))}</span><span class="v">${fmtDur(r.acd)}</span></div>` +
        `<div class="tt-row"><span class="k">${esc(T('kpi.talk'))}</span><span class="v">${fmtDurLong(r.talksec)}</span></div>`,
      onClick: (r) => { State.filters.agent = r.k; $('#f-agent').value = r.k; switchView('calls'); },
      emptyText: T('common.none'),
    });

    const causeName = (code) => (State.meta.causes && State.meta.causes[code]) || `cause ${code}`;
    Charts.barChart($('#chart-causes'), {
      rows: causes.rows,
      label: (r) => `${r.k} · ${causeName(r.k)}`,
      value: (r) => r.total,
      color: series[1],
      labelWidth: 190,
      formatValue: fmtInt,
      valueLabel: T('kpi.total'),
      emptyText: T('common.none'),
    });
  }

  /* ---------------------------------------------------------------- calls */

  const CALL_COLUMNS = [
    { key: 'calldate', label: 'tbl.time', sortable: true, mono: true, render: (r) => esc(fmtTime(r.calldate)) },
    { key: 'direction', label: 'tbl.dir', sortable: true, render: (r) => `<span class="dirmark dir-${r.direction}" title="${esc(T(`dir.${r.direction}`))}">${dirMark(r.direction)}</span>` },
    { key: 'src', label: 'tbl.from', sortable: true, mono: true, render: (r) => esc(r.src_name && r.src_name !== r.src ? `${r.src} · ${r.src_name}` : r.src) },
    { key: 'dst', label: 'tbl.to', sortable: true, mono: true, render: (r) => esc(r.queue ? `${r.dst} (${T('tbl.queue')})` : r.dst) },
    { key: 'did', label: 'tbl.did', sortable: false, mono: true, render: (r) => esc(r.did || '') },
    { key: 'agent', label: 'tbl.agent', sortable: true, render: (r) => esc(r.agent ? withName(r.agent) : '') },
    { key: 'disposition', label: 'tbl.result', sortable: true, render: (r) => `<span class="pill ${dispClass(r.disposition)}">${esc(T(`disp.${r.disposition}`))}</span>` },
    { key: 'waitsec', label: 'tbl.wait', sortable: true, num: true, render: (r) => fmtDur(r.waitsec) },
    { key: 'billsec', label: 'tbl.talk', sortable: true, num: true, render: (r) => fmtDur(r.billsec) },
    { key: 'rec', label: 'tbl.rec', sortable: false, render: (r) => (r.recordingfile ? '🎧' : '') },
  ];

  async function renderCalls() {
    const host = $('#view-calls');
    if (!host.dataset.ready) {
      host.innerHTML = `<div class="card">
        <h3>${esc(T('nav.calls'))}<span class="btn-row">
          ${State.user.can_export ? `<button class="btn small" id="btn-export">${esc(T('calls.export'))}</button>` : ''}
        </span></h3>
        <div class="sub" id="calls-meta"></div>
        <div class="tablewrap"><table class="data" id="calls-table">
          <thead><tr>${CALL_COLUMNS.map((c) => `<th class="${c.sortable ? '' : 'no-sort'} ${c.num ? 'num' : ''}" data-sort="${c.sortable ? c.key : ''}">${esc(T(c.label))}</th>`).join('')}</tr></thead>
          <tbody><tr><td colspan="${CALL_COLUMNS.length}" class="spinner">${esc(T('common.loading'))}</td></tr></tbody>
        </table></div>
        <div class="pager" id="calls-pager"></div>
      </div>`;
      host.dataset.ready = '1';
      const exp = $('#btn-export');
      if (exp) exp.onclick = () => { window.location = `${API}/calls.csv?${filterQuery({ limit: 20000 })}`; };
      $$('#calls-table th[data-sort]').forEach((th) => {
        if (!th.dataset.sort) return;
        th.onclick = () => {
          if (State.calls.sort === th.dataset.sort) State.calls.dir = State.calls.dir === 'asc' ? 'desc' : 'asc';
          else { State.calls.sort = th.dataset.sort; State.calls.dir = 'desc'; }
          renderCalls();
        };
      });
    }

    const data = await api(`/calls?${filterQuery({
      page: State.calls.page, pageSize: State.calls.pageSize,
      sort: State.calls.sort, dir: State.calls.dir,
    })}`);
    State.calls.total = data.total;

    $('#calls-meta').textContent =
      `${T('calls.found', { n: fmtInt(data.total) })} · ${T('tbl.answered')}: ${fmtInt(data.totals.answered)} · ${T('kpi.talk')}: ${fmtDurLong(data.totals.talksec)}`;

    const tbody = $('#calls-table tbody');
    tbody.innerHTML = data.rows.length
      ? data.rows.map((r) => `<tr class="rowlink" data-id="${esc(r.linkedid)}">${
          CALL_COLUMNS.map((c) => `<td class="${c.num ? 'num' : ''}${c.mono ? ' mono' : ''}">${c.render(r)}</td>`).join('')}</tr>`).join('')
      : `<tr><td colspan="${CALL_COLUMNS.length}" class="empty">${esc(T('calls.none'))}</td></tr>`;
    $$('#calls-table tbody tr[data-id]').forEach((tr) => tr.onclick = () => openCall(tr.dataset.id));

    $$('#calls-table th[data-sort]').forEach((th) => {
      const active = th.dataset.sort && th.dataset.sort === State.calls.sort;
      th.style.color = active ? 'var(--text-1)' : '';
      th.textContent = th.textContent.replace(/ [▲▼]$/, '') + (active ? (State.calls.dir === 'asc' ? ' ▲' : ' ▼') : '');
    });

    const pages = Math.max(1, Math.ceil(data.total / State.calls.pageSize));
    $('#calls-pager').innerHTML =
      `<button class="btn small" id="pg-prev"${State.calls.page <= 1 ? ' disabled' : ''}>${esc(T('calls.prev'))}</button>
       <span>${esc(T('calls.page', { page: State.calls.page, pages }))}</span>
       <button class="btn small" id="pg-next"${State.calls.page >= pages ? ' disabled' : ''}>${esc(T('calls.next'))}</button>`;
    $('#pg-prev').onclick = () => { State.calls.page--; syncHistory(); renderCalls(); };
    $('#pg-next').onclick = () => { State.calls.page++; syncHistory(); renderCalls(); };
  }

  /* --------------------------------------------------------- call detail  */

  function modal(title, bodyHtml, opts = {}) {
    const back = document.createElement('div');
    back.className = 'modal-back';
    back.innerHTML = `<div class="modal">
      <div class="modal-head"><h2>${esc(title)}</h2>
        <div class="btn-row">${opts.headExtra || ''}<button class="btn small" data-close>${esc(T('common.close'))}</button></div>
      </div>
      <div class="modal-body">${bodyHtml}</div>
    </div>`;
    $('#modal-root').appendChild(back);

    // dismiss = tear down only; close = also step back in history
    const dismiss = () => { back.remove(); Charts.hideTip(); };
    const close = () => {
      if (opts.history && history.state && history.state.modal) {
        history.back();          // popstate tears the card down (keeps Back in sync)
        return;
      }
      if (openModalRef && openModalRef.root === back) openModalRef = null;
      dismiss();
    };
    back.addEventListener('click', (ev) => { if (ev.target === back || ev.target.hasAttribute('data-close')) close(); });
    document.addEventListener('keydown', function onEsc(ev) {
      if (ev.key === 'Escape') { close(); document.removeEventListener('keydown', onEsc); }
    });
    const handle = { root: back, close, dismiss };
    if (opts.history) {
      openModalRef = handle;
      history.pushState({ ...snapshot(), modal: opts.history }, '', urlFor(snapshot()));
    }
    return handle;
  }

  async function openCall(linkedid) {
    const m = modal(T('calls.detail'), `<div class="spinner">${esc(T('common.loading'))}</div>`,
      { history: linkedid });
    let d;
    try {
      d = await api(`/call/${encodeURIComponent(linkedid)}`);
    } catch (e) {
      $('.modal-body', m.root).innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      return;
    }
    const c = d.call;
    const spanSec = c.enddate ? (new Date(c.enddate.replace(' ', 'T')) - new Date(c.calldate.replace(' ', 'T'))) / 1000 : c.duration;
    const cause = (State.meta.causes && State.meta.causes[c.hangupcause]) || c.hangupcause;

    const kv = [
      [T('tbl.time'), fmtTime(c.calldate)],
      [T('tbl.dir'), T(`dir.${c.direction}`)],
      [T('tbl.from'), c.src_name && c.src_name !== c.src ? `${c.src} · ${c.src_name}` : c.src],
      [T('tbl.to'), c.dst],
      [T('tbl.did'), c.did || '—'],
      [T('tbl.trunk'), c.trunk || '—'],
      [T('tbl.queue'), c.queue || '—'],
      [T('tbl.agent'), c.agent ? withName(c.agent) : '—'],
      [T('tbl.result'), T(`disp.${c.disposition}`)],
      [T('tbl.wait'), fmtDur(c.waitsec)],
      [T('tbl.talk'), fmtDur(c.billsec)],
      [T('tbl.duration'), fmtDur(spanSec)],
      [T('tbl.hangup'), c.hangup_by || '—'],
      [T('tbl.cause'), `${c.hangupcause} · ${cause}`],
      [T('tbl.transfers'), c.transfers],
      ['linkedid', c.linkedid],
    ];

    const ms = (t) => new Date(String(t).replace(' ', 'T')).getTime();
    const t0 = ms(c.calldate);
    const tEnd = c.enddate ? ms(c.enddate) : t0 + (c.duration * 1000);
    const clock = (v) => new Date(v).toTimeString().slice(0, 8);
    const shortChan = (ch) => String(ch).replace(/-([0-9a-fA-F]{6,10})(;\d)?$/, '$2');

    const tlRows = d.timeline.map((ch) => {
      const s = ch.start ? ms(ch.start) : t0;
      const e = ch.end ? ms(ch.end) : tEnd;
      const bridges = (ch.bridges || [])
        .map((b) => ({ from: ms(b.from), to: b.to ? ms(b.to) : e }))
        .sort((a, b) => a.from - b.from);
      const segments = [];
      segments.push({ from: s, to: bridges.length ? bridges[0].from : e, kind: 'ring', title: T('tl.ring') });
      for (const b of bridges) segments.push({ from: b.from, to: b.to, kind: 'talk', title: T('tl.talk') });
      const lastEnd = bridges.length ? bridges[bridges.length - 1].to : null;
      if (lastEnd !== null && lastEnd < e) segments.push({ from: lastEnd, to: e, kind: 'after', title: T('tl.after') });
      const markers = [];
      if (ch.answer) markers.push({ at: ms(ch.answer), label: T('tl.answer'), title: clock(ms(ch.answer)) });
      return {
        label: shortChan(ch.channel), sublabel: clock(s), segments, markers, duration: e - s,
        hangup: ch.hangupcause,
      };
    });

    const rec = c.recordingfile
      ? `<div id="rec-box" class="card" style="padding:12px 14px">
           <h3>${esc(T('tbl.rec'))}</h3>
           <div class="sub">${esc(c.recordingfile)}</div>
           <div id="rec-controls" class="spinner">${esc(T('common.loading'))}</div>
         </div>`
      : `<div class="hint">${esc(T('calls.norec'))}</div>`;

    $('.modal-body', m.root).innerHTML = `
      <div class="kv">${kv.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>
      ${rec}
      <div class="card" style="padding:12px 14px">
        <h3>${esc(T('calls.timeline'))}
          <span class="hint">${esc(clock(t0))} — ${esc(clock(tEnd))} · ${esc(fmtDur((tEnd - t0) / 1000))}</span>
        </h3>
        <div id="tl-chart"></div>
        <div class="legend">
          <span><i class="swatch" style="background:var(--seq-300)"></i>${esc(T('tl.ring'))}</span>
          <span><i class="swatch" style="background:var(--series-1)"></i>${esc(T('tl.talk'))}</span>
          <span><i class="swatch" style="background:var(--grid)"></i>${esc(T('tl.after'))}</span>
          <span><i class="swatch" style="background:var(--text-2);border-radius:50%"></i>${esc(T('tl.answer'))}</span>
        </div>
      </div>
      ${d.queueEvents && d.queueEvents.length ? `<div class="card" style="padding:12px 14px">
        <h3>${esc(T('calls.queueevents'))}</h3>
        <div class="events"><table>${d.queueEvents.map((q) => `<tr>
          <td>${esc(fmtTime(q.time))}</td><td class="ev">${esc(q.event)}</td>
          <td>${esc(q.queuename)}</td><td>${esc(q.agent === 'NONE' ? '' : q.agent)}</td>
          <td>${esc([q.data1, q.data2, q.data3].filter(Boolean).join(' · '))}</td>
        </tr>`).join('')}</table></div>
      </div>` : ''}
      <div class="card" style="padding:12px 14px">
        <h3>${esc(T('calls.legs'))}</h3>
        <div class="tablewrap"><table class="data">
          <thead><tr>
            <th class="no-sort">${esc(T('tbl.time'))}</th><th class="no-sort">${esc(T('tbl.from'))}</th>
            <th class="no-sort">${esc(T('tbl.to'))}</th><th class="no-sort">channel</th><th class="no-sort">dstchannel</th>
            <th class="no-sort">app</th><th class="no-sort">${esc(T('tbl.result'))}</th>
            <th class="no-sort num">${esc(T('tbl.duration'))}</th><th class="no-sort num">${esc(T('tbl.talk'))}</th>
          </tr></thead>
          <tbody>${d.legs.map((l) => `<tr>
            <td>${esc(fmtTime(l.calldate))}</td><td>${esc(l.src)}</td><td>${esc(l.dst)}</td>
            <td>${esc(l.channel)}</td><td>${esc(l.dstchannel)}</td><td>${esc(l.lastapp)}</td>
            <td><span class="pill ${dispClass(l.disposition)}">${esc(T(`disp.${l.disposition}`))}</span></td>
            <td class="num">${fmtDur(l.duration)}</td><td class="num">${fmtDur(l.billsec)}</td>
          </tr>`).join('')}</tbody>
        </table></div>
      </div>
      <div class="card" style="padding:12px 14px">
        <h3>${esc(T('calls.events'))} <span class="hint">${d.events.length}</span></h3>
        <div class="events"><table>${d.events.map((e) => `<tr>
          <td>${esc(String(e.eventtime).slice(11))}</td>
          <td class="ev ev-${esc(e.eventtype)}">${esc(e.eventtype)}</td>
          <td>${esc(e.channame)}</td>
          <td>${esc(e.appname)}</td>
          <td>${esc(String(e.appdata || '').slice(0, 70))}</td>
        </tr>`).join('')}</table></div>
      </div>`;

    Charts.timeline($('#tl-chart', m.root), {
      rows: tlRows,
      t0,
      t1: tEnd,
      formatClock: clock,
      emptyText: T('common.none'),
      kinds: {
        ring:  { color: Charts.cssVar('--seq-300'), label: T('tl.ring') },
        talk:  { color: Charts.cssVar('--series-1'), label: T('tl.talk') },
        after: { color: Charts.cssVar('--grid'), label: T('tl.after') },
      },
    });

    if (c.recordingfile) loadRecordingControls(c, m);
  }

  async function loadRecordingControls(call, m) {
    const box = $('#rec-controls', m.root);
    if (!box) return;
    let info;
    try {
      info = await api(`/recording/${encodeURIComponent(call.linkedid)}/info`);
    } catch (e) {
      box.className = 'hint';
      box.textContent = e.status === 403 ? T('calls.recdenied') : e.message;
      return;
    }
    if (!info.available) {
      box.className = 'hint';
      box.textContent = T('calls.recmissing');
    } else if (!info.canPlay) {
      box.className = 'hint';
      box.textContent = T('calls.recdenied');
    } else {
      box.className = '';
      box.innerHTML = `<audio controls preload="none" src="${API}/recording/${encodeURIComponent(call.linkedid)}"></audio>
        <div class="btn-row" style="margin-top:8px">
          <span class="hint">${esc(fmtBytes(info.size))}</span>
          ${info.canDownload ? `<a class="btn small" href="${API}/recording/${encodeURIComponent(call.linkedid)}?download=1">${esc(T('calls.download'))}</a>` : ''}
          ${info.canDelete ? `<button class="btn small danger" id="rec-del">${esc(T('calls.delete'))}</button>` : ''}
        </div>`;
    }
    const del = $('#rec-del', m.root);
    if (del) del.onclick = async () => {
      if (!confirm(T('calls.confirmdel'))) return;
      try {
        await api(`/recording/${encodeURIComponent(call.linkedid)}`, { method: 'DELETE' });
        toast(T('calls.recdeleted'), 'ok');
        m.close();
        if (State.view === 'calls') renderCalls();
      } catch (e) { toast(e.message, 'err'); }
    };
  }

  /* --------------------------------------------------------------- agents */

  async function renderAgents() {
    const host = $('#view-agents');
    host.innerHTML = `<div class="spinner">${esc(T('common.loading'))}</div>`;
    const data = await api(`/agents?${filterQuery()}`);
    const rows = data.rows;
    const maxTalk = Math.max(1, ...rows.map((r) => r.talksec));

    host.innerHTML = `
      <div class="card">
        <h3>${esc(T('agents.title'))}</h3>
        <div class="sub">${esc(T('agents.hint'))}</div>
        <div class="tablewrap"><table class="data">
          <thead><tr>
            <th class="no-sort">${esc(T('tbl.agent'))}</th>
            <th class="no-sort num">${esc(T('tbl.answered'))}</th>
            <th class="no-sort num">${esc(T('tbl.attempts'))}</th>
            <th class="no-sort num">${esc(T('tbl.missed'))}</th>
            <th class="no-sort num">${esc(T('kpi.talk'))}</th>
            <th class="no-sort num">${esc(T('tbl.acd'))}</th>
            <th class="no-sort num">${esc(T('tbl.asa'))}</th>
            <th class="no-sort num">${esc(T('tbl.longest'))}</th>
            <th class="no-sort num">${esc(T('dir.in'))}</th>
            <th class="no-sort num">${esc(T('dir.out'))}</th>
            <th class="no-sort num">${esc(T('tbl.queue'))}</th>
            <th class="no-sort">${esc(T('tbl.last'))}</th>
          </tr></thead>
          <tbody>${rows.map((r) => `<tr class="rowlink" data-agent="${esc(r.agent)}">
            <td>${esc(withName(r.agent))}</td>
            <td class="num">${fmtInt(r.calls)}</td>
            <td class="num">${fmtInt(r.attempts)}</td>
            <td class="num">${fmtInt(r.missed)}</td>
            <td class="num">${fmtDurLong(r.talksec)}</td>
            <td class="num">${fmtDur(r.acd)}</td>
            <td class="num">${fmtInt(r.asa)}${esc(' ' + T('common.sec'))}</td>
            <td class="num">${fmtDur(r.longest)}</td>
            <td class="num">${fmtInt(r.inbound)}</td>
            <td class="num">${fmtInt(r.outbound)}</td>
            <td class="num">${fmtInt(r.queued)}</td>
            <td>${esc(fmtTime(r.last_call))}</td>
          </tr>`).join('') || `<tr><td colspan="12" class="empty">${esc(T('common.none'))}</td></tr>`}</tbody>
        </table></div>
      </div>
      <div class="grid two">
        <div class="card"><h3>${esc(T('kpi.talk'))}</h3><div id="chart-agent-talk"></div></div>
        <div class="card"><h3>${esc(T('tbl.missed'))}</h3><div id="chart-agent-missed"></div></div>
      </div>`;

    $$('#view-agents tr[data-agent]').forEach((tr) => tr.onclick = () => {
      State.filters.agent = tr.dataset.agent;
      $('#f-agent').value = tr.dataset.agent;
      switchView('calls');
    });

    const series = Charts.SERIES();
    Charts.barChart($('#chart-agent-talk'), {
      rows, label: (r) => withName(r.agent), value: (r) => r.talksec, max: maxTalk,
      color: series[0], labelWidth: 130, formatValue: (v) => fmtDurLong(v), valueLabel: T('kpi.talk'),
      emptyText: T('common.none'),
    });
    Charts.barChart($('#chart-agent-missed'), {
      rows: [...rows].sort((a, b) => b.missed - a.missed),
      label: (r) => withName(r.agent), value: (r) => r.missed,
      color: Charts.STATUS().serious, labelWidth: 130, formatValue: fmtInt, valueLabel: T('tbl.missed'),
      tooltip: (r) => `<div class="tt-row"><span class="k">${esc(T('tbl.attempts'))}</span><span class="v">${fmtInt(r.attempts)}</span></div>` +
        `<div class="tt-row"><span class="k">${esc(T('tbl.missed'))}</span><span class="v">${fmtInt(r.missed)}</span></div>`,
      emptyText: T('common.none'),
    });
  }

  /* --------------------------------------------------------------- queues */

  async function renderQueues() {
    const host = $('#view-queues');
    host.innerHTML = `<div class="spinner">${esc(T('common.loading'))}</div>`;
    const [q, ql] = await Promise.all([
      api(`/queues?${filterQuery({ sla: State.sla })}`),
      api(`/queuelog?${filterQuery()}`).catch(() => null),
    ]);

    const status = Charts.STATUS();
    const waitBuckets = ['0-10', '11-20', '21-30', '31-60', '61-120', '120+'];
    const waitRows = waitBuckets.map((b) => {
      const row = { k: b, answered: 0, abandoned: 0 };
      for (const w of q.waits) if (w.bucket === b) { row.answered += w.answered; row.abandoned += w.abandoned; }
      return row;
    });

    host.innerHTML = `
      <div class="card">
        <h3>${esc(T('queues.title'))}
          <span class="btn-row"><label class="hint">${esc(T('queues.sla'))}</label>
            <input class="ctl" id="sla-input" type="number" min="1" max="600" value="${State.sla}" style="width:80px"></span>
        </h3>
        <div class="tablewrap"><table class="data">
          <thead><tr>
            <th class="no-sort">${esc(T('tbl.queue'))}</th>
            <th class="no-sort num">${esc(T('tbl.offered'))}</th>
            <th class="no-sort num">${esc(T('tbl.answered'))}</th>
            <th class="no-sort num">${esc(T('tbl.abandoned'))}</th>
            <th class="no-sort num">${esc(T('kpi.asr'))}</th>
            <th class="no-sort num">${esc(T('tbl.sla'))}</th>
            <th class="no-sort num">${esc(T('tbl.asa'))}</th>
            <th class="no-sort num">${esc(T('tbl.maxwait'))}</th>
            <th class="no-sort num">${esc(T('tbl.acd'))}</th>
            <th class="no-sort num">${esc(T('tbl.agents'))}</th>
          </tr></thead>
          <tbody>${q.rows.map((r) => `<tr class="rowlink" data-queue="${esc(r.queue)}">
            <td>${esc(r.queue)}</td>
            <td class="num">${fmtInt(r.offered)}</td>
            <td class="num">${fmtInt(r.answered)}</td>
            <td class="num">${fmtInt(r.abandoned)}</td>
            <td class="num">${fmtPct(r.offered ? (r.answered / r.offered) * 100 : 0)}</td>
            <td class="num">${fmtPct(r.answered ? (r.within_sla / r.answered) * 100 : 0)}</td>
            <td class="num">${fmtInt(r.asa)}${esc(' ' + T('common.sec'))}</td>
            <td class="num">${fmtDur(r.maxwait)}</td>
            <td class="num">${fmtDur(r.acd)}</td>
            <td class="num">${fmtInt(r.agents)}</td>
          </tr>`).join('') || `<tr><td colspan="10" class="empty">${esc(T('common.none'))}</td></tr>`}</tbody>
        </table></div>
      </div>

      <div class="card">
        <h3>${esc(T('queues.waits'))}</h3>
        <div id="chart-waits"></div>
        <div class="legend">
          <span><i class="swatch" style="background:${status.good}"></i>${esc(T('disp.ANSWERED'))}</span>
          <span><i class="swatch" style="background:${status.serious}"></i>${esc(T('tbl.abandoned'))}</span>
        </div>
      </div>

      <div class="card">
        <h3>${esc(T('queues.log'))}</h3>
        <div class="sub">${ql && ql.coverage && ql.coverage.rows_total
          ? esc(T('queues.logrange', { from: fmtTime(ql.coverage.mn), to: fmtTime(ql.coverage.mx) }))
          : esc(T('queues.nolog'))}</div>
        ${ql && ql.queues && ql.queues.length ? `<div class="tablewrap"><table class="data">
          <thead><tr>
            <th class="no-sort">${esc(T('tbl.queue'))}</th>
            <th class="no-sort num">${esc(T('queues.entered'))}</th>
            <th class="no-sort num">${esc(T('queues.connected'))}</th>
            <th class="no-sort num">${esc(T('tbl.abandoned'))}</th>
            <th class="no-sort num">${esc(T('queues.timeout'))}</th>
            <th class="no-sort num">${esc(T('queues.rna'))}</th>
            <th class="no-sort num">${esc(T('queues.hold'))}</th>
            <th class="no-sort num">${esc(T('tbl.maxwait'))}</th>
            <th class="no-sort num">${esc(T('tbl.acd'))}</th>
          </tr></thead>
          <tbody>${ql.queues.map((r) => `<tr>
            <td>${esc(r.queue)}</td>
            <td class="num">${fmtInt(r.entered)}</td>
            <td class="num">${fmtInt(r.connected)}</td>
            <td class="num">${fmtInt(r.abandoned)}</td>
            <td class="num">${fmtInt(r.timeout)}</td>
            <td class="num">${fmtInt(r.rna)}</td>
            <td class="num">${fmtInt(r.avg_hold)}${esc(' ' + T('common.sec'))}</td>
            <td class="num">${fmtInt(r.max_hold)}${esc(' ' + T('common.sec'))}</td>
            <td class="num">${fmtDur(r.avg_talk)}</td>
          </tr>`).join('')}</tbody>
        </table></div>
        <h3 style="margin-top:14px">${esc(T('queues.agents'))}</h3>
        <div class="tablewrap"><table class="data">
          <thead><tr>
            <th class="no-sort">${esc(T('tbl.agent'))}</th>
            <th class="no-sort num">${esc(T('queues.connected'))}</th>
            <th class="no-sort num">${esc(T('queues.rna'))}</th>
            <th class="no-sort num">${esc(T('kpi.talk'))}</th>
            <th class="no-sort num">${esc(T('tbl.asa'))}</th>
          </tr></thead>
          <tbody>${ql.agents.map((r) => `<tr>
            <td>${esc(r.agent)}</td>
            <td class="num">${fmtInt(r.connected)}</td>
            <td class="num">${fmtInt(r.rna)}</td>
            <td class="num">${fmtDurLong(r.talksec)}</td>
            <td class="num">${fmtInt(r.avg_ring_to_answer)}${esc(' ' + T('common.sec'))}</td>
          </tr>`).join('')}</tbody>
        </table></div>` : ''}
      </div>`;

    $('#sla-input').onchange = (ev) => {
      State.sla = Math.max(1, Math.min(600, parseInt(ev.target.value, 10) || 20));
      renderQueues();
    };
    $$('#view-queues tr[data-queue]').forEach((tr) => tr.onclick = () => {
      State.filters.queue = tr.dataset.queue;
      $('#f-queue').value = tr.dataset.queue;
      switchView('calls');
    });

    Charts.stackedBars($('#chart-waits'), {
      rows: waitRows,
      x: (r) => `${r.k} ${T('common.sec')}`,
      series: [
        { key: 'answered', label: T('disp.ANSWERED'), color: status.good },
        { key: 'abandoned', label: T('tbl.abandoned'), color: status.serious },
      ],
      totalLabel: T('tbl.total'), height: 200, formatValue: fmtInt, emptyText: T('common.none'),
    });
  }

  /* ---------------------------------------------------------------- admin */

  async function renderAdmin() {
    const host = $('#view-admin');
    host.innerHTML = `<div class="spinner">${esc(T('common.loading'))}</div>`;
    const [users, audit, recSettings, extList, queueList] = await Promise.all([
      api('/admin/users'), api('/admin/audit?limit=100'),
      api('/admin/settings/recordings'), api('/admin/extensions'), api('/admin/queues'),
    ]);
    State.adminLists = { extensions: extList.rows, queues: queueList.rows };

    const roleName = (r) => T(`admin.role.${r}`);
    const yn = (v) => (v ? '✓' : '·');

    host.innerHTML = `
      <div class="card">
        <h3>${esc(T('admin.users'))}<button class="btn small primary" id="btn-newuser">${esc(T('admin.newuser'))}</button></h3>
        <div class="tablewrap"><table class="data">
          <thead><tr>
            <th class="no-sort">${esc(T('admin.username'))}</th><th class="no-sort">${esc(T('admin.display'))}</th>
            <th class="no-sort">${esc(T('admin.role'))}</th><th class="no-sort">${esc(T('admin.scope'))}</th>
            <th class="no-sort">${esc(T('admin.queuescope'))}</th>
            <th class="no-sort">${esc(T('admin.canplay'))}</th><th class="no-sort">${esc(T('admin.candownload'))}</th>
            <th class="no-sort">${esc(T('admin.candelete'))}</th><th class="no-sort">${esc(T('admin.canexport'))}</th>
            <th class="no-sort">${esc(T('admin.restrict'))}</th><th class="no-sort">${esc(T('admin.active'))}</th>
            <th class="no-sort">${esc(T('tbl.last'))}</th><th class="no-sort"></th>
          </tr></thead>
          <tbody>${users.rows.map((u) => `<tr>
            <td><b>${esc(u.username)}</b></td><td>${esc(u.display_name)}</td>
            <td>${esc(roleName(u.role))}</td><td>${esc(u.ext_scope)}</td>
            <td>${esc(u.queue_scope || '*')}</td>
            <td>${yn(u.can_play)}</td><td>${yn(u.can_download)}</td><td>${yn(u.can_delete)}</td>
            <td>${yn(u.can_export)}</td><td>${yn(u.restrict_calls)}</td><td>${yn(u.active)}</td>
            <td>${esc(fmtTime(u.last_login))}</td>
            <td class="btn-row">
              <button class="btn small" data-edit="${u.id}">✎</button>
              ${u.id !== State.user.id ? `<button class="btn small" data-del="${u.id}" data-name="${esc(u.username)}">🗑</button>` : ''}
            </td>
          </tr>`).join('')}</tbody>
        </table></div>
      </div>

      <div class="card">
        <h3>${esc(T('admin.purge'))}</h3>
        <div class="sub">${esc(T('admin.purgehint'))}</div>
        <div class="formgrid">
          <div><label>${esc(T('range.7d'))} — ${esc(T('tbl.time'))}</label>
            <input type="date" id="pg-from"> <input type="date" id="pg-to"></div>
          <div><label>${esc(T('filters.agent'))}</label><input type="text" id="pg-agent" placeholder="151,152"></div>
          <div><label>${esc(T('filters.extension'))}</label><input type="text" id="pg-extension" placeholder="151,152"></div>
          <div><label>${esc(T('filters.queue'))}</label><input type="text" id="pg-queue" placeholder="1003,1004"></div>
          <div><label>${esc(T('filters.did'))}</label><input type="text" id="pg-did" placeholder="74990000002"></div>
          <div><label>${esc(T('filters.direction'))}</label>
            <select id="pg-direction">
              <option value="">${esc(T('filters.all'))}</option>
              ${['in', 'out', 'internal'].map((d) => `<option value="${d}">${esc(T(`dir.${d}`))}</option>`).join('')}
            </select></div>
          <div><label>${esc(T('admin.mode'))}</label>
            <select id="pg-mode">
              <option value="files">${esc(T('admin.mode.files'))}</option>
              <option value="purge">${esc(T('admin.mode.purge'))}</option>
            </select></div>
        </div>
        <div class="btn-row" style="margin-top:12px">
          <button class="btn" id="pg-preview">${esc(T('admin.preview'))}</button>
          <button class="btn danger" id="pg-run" disabled>${esc(T('admin.execute'))}</button>
        </div>
        <div id="pg-result" class="hint" style="margin-top:10px"></div>
      </div>

      <div class="card">
        <h3>${esc(T('admin.recsettings'))}</h3>
        <div class="sub">${esc(T('admin.rechint'))}</div>
        <div class="formgrid">
          <div><label>${esc(T('admin.recfield'))}</label>
            <select id="rs-field">
              ${recSettings.fields.map((f) => `<option value="${esc(f)}"${recSettings.settings.field === f ? ' selected' : ''}>${esc(f)}${recSettings.counts[f] !== undefined ? ` (${fmtInt(recSettings.counts[f])})` : ''}</option>`).join('')}
              <option value="auto"${recSettings.settings.field === 'auto' ? ' selected' : ''}>auto (recordingfile → userfield)</option>
            </select></div>
          <div><label>${esc(T('admin.recroot'))}</label>
            <input type="text" id="rs-root" value="${esc(recSettings.settings.root)}"></div>
          <div><label>${esc(T('admin.recext'))}</label>
            <input type="text" id="rs-ext" value="${esc(recSettings.settings.altExtensions.join(' '))}"></div>
          <div><label>${esc(T('admin.recextraroots'))}</label>
            <textarea id="rs-extra" rows="2" class="ctl" style="width:100%">${esc(recSettings.settings.extraRoots.join('\n'))}</textarea></div>
          <div style="grid-column:1/-1"><label>${esc(T('admin.recpaths'))}</label>
            <textarea id="rs-paths" rows="3" class="ctl" style="width:100%;font-family:ui-monospace,monospace">${esc(recSettings.settings.paths.join('\n'))}</textarea>
            <div class="hint">${esc(T('admin.recpathshint'))} ${esc(recSettings.placeholders.join(' '))}</div></div>
          <div style="grid-column:1/-1"><label>${esc(T('admin.recconfpaths'))}</label>
            <textarea id="rs-confpaths" rows="3" class="ctl" style="width:100%;font-family:ui-monospace,monospace">${esc((recSettings.settings.conferencePaths || []).join('\n'))}</textarea>
            <div class="hint">${esc(T('admin.recconfhint'))} ${esc((recSettings.conferencePlaceholders || []).join(' '))}</div></div>
        </div>
        <div class="btn-row" style="margin-top:12px">
          <button class="btn primary" id="rs-save">${esc(T('admin.save'))}</button>
          <input type="text" id="rs-test-id" class="ctl" placeholder="linkedid" style="width:180px">
          <button class="btn" id="rs-test">${esc(T('admin.rectest'))}</button>
        </div>
        <div id="rs-result" class="hint" style="margin-top:10px"></div>
      </div>

      <div class="card">
        <h3>${esc(T('admin.etl'))}</h3>
        <div class="btn-row">
          <button class="btn" id="etl-run">${esc(T('admin.etlrun'))}</button>
          <button class="btn" id="etl-full">${esc(T('admin.etlfull'))}</button>
          <span class="hint" id="etl-out"></span>
        </div>
      </div>

      <div class="card">
        <h3>${esc(T('admin.audit'))}</h3>
        <div class="tablewrap"><table class="data">
          <thead><tr>
            <th class="no-sort">${esc(T('admin.at'))}</th><th class="no-sort">${esc(T('admin.user'))}</th>
            <th class="no-sort">${esc(T('admin.action'))}</th><th class="no-sort">${esc(T('admin.target'))}</th>
            <th class="no-sort">${esc(T('admin.ip'))}</th><th class="no-sort">${esc(T('admin.detail'))}</th>
          </tr></thead>
          <tbody>${audit.rows.map((a) => `<tr>
            <td>${esc(fmtTime(a.at))}</td><td>${esc(a.username)}</td><td>${esc(a.action)}</td>
            <td>${esc(a.target)}</td><td>${esc(a.ip)}</td>
            <td title="${esc(a.detail || '')}">${esc(String(a.detail || '').slice(0, 60))}</td>
          </tr>`).join('') || `<tr><td colspan="6" class="empty">${esc(T('common.none'))}</td></tr>`}</tbody>
        </table></div>
      </div>`;

    $('#btn-newuser').onclick = () => userForm(null);
    $$('#view-admin [data-edit]').forEach((b) => b.onclick = () => {
      userForm(users.rows.find((u) => String(u.id) === b.dataset.edit));
    });
    $$('#view-admin [data-del]').forEach((b) => b.onclick = async () => {
      if (!confirm(T('admin.confirmuser', { name: b.dataset.name }))) return;
      try {
        await api(`/admin/users/${b.dataset.del}`, { method: 'DELETE' });
        toast(T('admin.deleted'), 'ok');
        renderAdmin();
      } catch (e) { toast(e.message, 'err'); }
    });

    const purgeBody = () => ({
      from: $('#pg-from').value || undefined,
      to: $('#pg-to').value || undefined,
      agent: $('#pg-agent').value || undefined,
      extension: $('#pg-extension').value || undefined,
      queue: $('#pg-queue').value || undefined,
      did: $('#pg-did').value || undefined,
      direction: $('#pg-direction').value || undefined,
      mode: $('#pg-mode').value,
    });
    $('#pg-preview').onclick = async () => {
      const out = $('#pg-result');
      out.textContent = T('common.loading');
      try {
        const p = await api('/admin/recordings/preview', { method: 'POST', body: purgeBody() });
        out.innerHTML = `${esc(T('admin.matched', { n: fmtInt(p.matched) }))}<br>` +
          `${esc(T('admin.ondisk', { n: fmtInt(p.onDisk), checked: fmtInt(p.checked), size: fmtBytes(p.estimatedBytes) }))}<br>` +
          (p.range.from ? `${esc(fmtTime(p.range.from))} — ${esc(fmtTime(p.range.to))}` : '');
        $('#pg-run').disabled = p.matched === 0;
      } catch (e) { out.textContent = e.message; }
    };
    $('#pg-run').onclick = async () => {
      if (!confirm(T('admin.purgeconfirm'))) return;
      const out = $('#pg-result');
      out.textContent = T('common.loading');
      try {
        const r = await api('/admin/recordings/delete', {
          method: 'POST', body: { ...purgeBody(), confirm: 'DELETE' },
        });
        out.textContent = T('admin.purged', {
          files: fmtInt(r.filesDeleted), size: fmtBytes(r.bytes), rows: fmtInt(r.rowsPurged),
        });
        toast(T('admin.purged', {
          files: fmtInt(r.filesDeleted), size: fmtBytes(r.bytes), rows: fmtInt(r.rowsPurged),
        }), 'ok');
        $('#pg-run').disabled = true;
        loadMeta();
      } catch (e) { out.textContent = e.message; toast(e.message, 'err'); }
    };

    $('#rs-save').onclick = async () => {
      const out = $('#rs-result');
      out.textContent = T('common.loading');
      try {
        await api('/admin/settings/recordings', {
          method: 'PUT',
          body: {
            field: $('#rs-field').value,
            root: $('#rs-root').value.trim(),
            extraRoots: $('#rs-extra').value,
            paths: $('#rs-paths').value,
            conferencePaths: $('#rs-confpaths').value,
            altExtensions: $('#rs-ext').value,
          },
        });
        out.textContent = T('admin.saved');
        toast(T('admin.saved'), 'ok');
      } catch (e) { out.textContent = e.message; toast(e.message, 'err'); }
    };
    $('#rs-test').onclick = async () => {
      const out = $('#rs-result');
      out.textContent = T('common.loading');
      try {
        const r = await api('/admin/settings/recordings/test', {
          method: 'POST', body: { linkedid: $('#rs-test-id').value.trim() || undefined },
        });
        out.innerHTML =
          `<b>${esc(r.call.linkedid)}</b> · ${esc(fmtTime(r.call.calldate))} · ${esc(T('admin.recfield'))}: <code>${esc(r.column)}</code><br>` +
          `<code>${esc(r.file)}</code><br>` +
          (r.found ? `<span style="color:var(--good-ink)">✓ ${esc(T('admin.recfound'))}: ${esc(r.found.path)} (${fmtBytes(r.found.size)})</span>`
                   : `<span style="color:var(--critical)">✗ ${esc(T('admin.recnotfound'))}</span>`) +
          `<br>${esc(T('admin.rectried'))}:<br>` +
          r.candidates.map((c) => `${c.exists ? '✓' : '·'} <code>${esc(c.path)}</code>`).join('<br>');
      } catch (e) { out.textContent = e.message; }
    };

    const runEtl = async (full) => {
      $('#etl-out').textContent = T('common.loading');
      try {
        const r = await api('/admin/etl', { method: 'POST', body: { full } });
        $('#etl-out').textContent = r.output.split('\n').pop();
        toast(T('admin.etldone'), 'ok');
        loadMeta();
      } catch (e) { $('#etl-out').textContent = e.message; }
    };
    $('#etl-run').onclick = () => runEtl(false);
    $('#etl-full').onclick = () => runEtl(true);
  }

  function userForm(user) {
    const isNew = !user;
    const u = user || {
      username: '', display_name: '', role: 'agent', ext_scope: '*', queue_scope: '*',
      can_play: 1, can_download: 0, can_delete: 0, can_export: 1, restrict_calls: 0, active: 1,
    };
    const lists = State.adminLists || { extensions: [], queues: [] };
    const check = (name, labelKey, on) =>
      `<label><input type="checkbox" name="${name}"${on ? ' checked' : ''}> ${esc(T(labelKey))}</label>`;

    const m = modal(isNew ? T('admin.newuser') : `${T('admin.users')}: ${u.username}`, `
      <form id="user-form">
        <div class="formgrid">
          <div><label>${esc(T('admin.username'))}</label>
            <input type="text" name="username" value="${esc(u.username)}"${isNew ? '' : ' disabled'} required></div>
          <div><label>${esc(T('admin.display'))}</label>
            <input type="text" name="display_name" value="${esc(u.display_name)}"></div>
          <div><label>${esc(T('admin.role'))}</label>
            <select name="role">${['admin', 'supervisor', 'agent'].map((r) =>
              `<option value="${r}"${u.role === r ? ' selected' : ''}>${esc(T(`admin.role.${r}`))}</option>`).join('')}</select></div>
          <div><label>${esc(isNew ? T('admin.password') : T('admin.newpassword'))}</label>
            <input type="password" name="password" autocomplete="new-password"${isNew ? ' required' : ''}></div>
          <div style="grid-column:1/-1"><label>${esc(T('admin.scope'))}</label>
            <input type="text" name="ext_scope" value="${esc(u.ext_scope)}" list="ext-options">
            <datalist id="ext-options">${lists.extensions.map((e) => `<option value="${esc(e.ext)}">${esc(e.name || '')}</option>`).join('')}</datalist>
            <div class="hint">${esc(T('admin.scopehint'))}
              ${lists.extensions.slice(0, 14).map((e) => `<button type="button" class="btn small pickext" data-target="ext_scope" data-value="${esc(e.ext)}">${esc(e.ext)}</button>`).join(' ')}
            </div></div>
          <div style="grid-column:1/-1"><label>${esc(T('admin.queuescope'))}</label>
            <input type="text" name="queue_scope" value="${esc(u.queue_scope || '*')}">
            <div class="hint">${esc(T('admin.queuescopehint'))}
              ${lists.queues.map((q) => `<button type="button" class="btn small pickext" data-target="queue_scope" data-value="${esc(q.queue)}">${esc(q.queue)} (${fmtInt(q.calls)})</button>`).join(' ')}
            </div></div>
        </div>
        <div class="checks" style="margin-top:14px">
          ${check('can_play', 'admin.canplay', u.can_play)}
          ${check('can_download', 'admin.candownload', u.can_download)}
          ${check('can_delete', 'admin.candelete', u.can_delete)}
          ${check('can_export', 'admin.canexport', u.can_export)}
          ${check('restrict_calls', 'admin.restrict', u.restrict_calls)}
          ${check('active', 'admin.active', u.active)}
        </div>
        <div class="btn-row" style="margin-top:18px">
          <button class="btn primary" type="submit">${esc(isNew ? T('admin.create') : T('admin.save'))}</button>
          <button class="btn" type="button" data-close>${esc(T('common.cancel'))}</button>
          <span class="hint" id="user-err"></span>
        </div>
      </form>`);

    // quick-pick buttons append to the matching scope field
    $$('.pickext', m.root).forEach((b) => b.onclick = () => {
      const input = m.root.querySelector(`[name="${b.dataset.target}"]`);
      const parts = input.value.split(',').map((x) => x.trim()).filter((x) => x && x !== '*');
      if (!parts.includes(b.dataset.value)) parts.push(b.dataset.value);
      input.value = parts.join(',');
    });

    $('#user-form', m.root).onsubmit = async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      const body = {
        display_name: fd.get('display_name'),
        role: fd.get('role'),
        ext_scope: fd.get('ext_scope'),
        queue_scope: fd.get('queue_scope'),
        can_play: fd.get('can_play') ? 1 : 0,
        can_download: fd.get('can_download') ? 1 : 0,
        can_delete: fd.get('can_delete') ? 1 : 0,
        can_export: fd.get('can_export') ? 1 : 0,
        restrict_calls: fd.get('restrict_calls') ? 1 : 0,
        active: fd.get('active') ? 1 : 0,
      };
      if (fd.get('password')) body.password = fd.get('password');
      if (isNew) body.username = fd.get('username');
      try {
        if (isNew) await api('/admin/users', { method: 'POST', body });
        else await api(`/admin/users/${u.id}`, { method: 'PATCH', body });
        toast(isNew ? T('admin.created') : T('admin.saved'), 'ok');
        m.close();
        renderAdmin();
      } catch (e) { $('#user-err', m.root).textContent = e.message; }
    };
  }

  function passwordForm() {
    const m = modal(T('pwd.title'), `
      <form id="pwd-form" class="formgrid" style="grid-template-columns:1fr">
        <div><label>${esc(T('pwd.current'))}</label><input type="password" name="current" required></div>
        <div><label>${esc(T('pwd.new'))}</label><input type="password" name="password" required></div>
        <div><label>${esc(T('pwd.repeat'))}</label><input type="password" name="repeat" required></div>
        <div class="btn-row">
          <button class="btn primary" type="submit">${esc(T('admin.save'))}</button>
          <button class="btn" type="button" data-close>${esc(T('common.cancel'))}</button>
          <span class="hint" id="pwd-err"></span>
        </div>
      </form>`);
    $('#pwd-form', m.root).onsubmit = async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      const err = $('#pwd-err', m.root);
      if (fd.get('password') !== fd.get('repeat')) { err.textContent = T('pwd.mismatch'); return; }
      if (String(fd.get('password')).length < 8) { err.textContent = T('pwd.short'); return; }
      try {
        await api('/auth/password', { method: 'POST', body: { current: fd.get('current'), password: fd.get('password') } });
        toast(T('pwd.done'), 'ok');
        m.close();
      } catch (e) { err.textContent = e.message; }
    };
  }


  /* ------------------------------------------------------------ пропущенные */

  const missedQuery = (extra = {}) => filterQuery({
    callback: State.missed.callback || undefined,
    via: State.missed.via || undefined,
    ...extra,
  });

  const missedStatus = (r) => {
    if (!r.callback_at) return `<span class="pill failed">${esc(T('missed.status.none'))}</span>`;
    const mins = Number(r.callback_after) || 0;
    const t = mins >= 60
      ? `${Math.floor(mins / 60)} ${T('missed.hours')} ${mins % 60} ${T('missed.min')}`
      : `${mins} ${T('missed.min')}`;
    const key = r.callback_type === 'in' ? 'missed.status.in' : 'missed.status.out';
    return `<span class="pill answered" title="${esc(fmtTime(r.callback_at))}">${esc(T(key, { t }))}</span>`;
  };

  async function renderMissed() {
    const host = $('#view-missed');
    host.innerHTML = `<div class="spinner">${esc(T('common.loading'))}</div>`;
    const [stats, list] = await Promise.all([
      api(`/missed/stats?${missedQuery({ bucket: State.missed.bucket })}`),
      api(`/missed?${missedQuery({
        page: State.missed.page, pageSize: State.missed.pageSize,
        sort: State.missed.sort, dir: State.missed.dir,
      })}`),
    ]);
    const k = stats.kpi;
    const status = Charts.STATUS();
    const series = Charts.SERIES();
    const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');

    const opt = (v, label, cur) => `<option value="${esc(v)}"${cur === v ? ' selected' : ''}>${esc(label)}</option>`;

    host.innerHTML = `
      <div class="grid kpis">
        ${kpiTile('missed.total', fmtInt(k.total), `${esc(T('missed.via.queue'))}: ${fmtInt(k.via_queue)} · ${esc(T('missed.via.direct'))}: ${fmtInt(k.direct)}`)}
        ${kpiTile('missed.unresolved', fmtInt(k.unresolved), pct(k.unresolved, k.total))}
        ${kpiTile('missed.resolved', fmtInt(k.resolved), pct(k.resolved, k.total))}
        ${kpiTile('missed.calledback', fmtInt(k.called_back), `${esc(T('missed.calledagain'))}: ${fmtInt(k.called_again)}`)}
        ${kpiTile('missed.avgcb', `${fmtInt(k.avg_callback_min)} ${esc(T('missed.min'))}`, `${esc(T('tbl.asa'))}: ${fmtInt(k.avg_wait)} ${esc(T('common.sec'))}`)}
        ${kpiTile('missed.uniq', fmtInt(k.uniq_numbers))}
      </div>

      <div class="card">
        <h3>${esc(T('missed.title'))}
          <span class="btn-row">
            <select class="ctl" id="m-callback">
              ${opt('', T('missed.filter.callback') + ': ' + T('missed.filter.all'), State.missed.callback)}
              ${opt('no', T('missed.filter.no'), State.missed.callback)}
              ${opt('yes', T('missed.filter.yes'), State.missed.callback)}
            </select>
            <select class="ctl" id="m-via">
              ${opt('', T('missed.filter.via') + ': ' + T('missed.filter.all'), State.missed.via)}
              ${opt('queue', T('missed.via.queue'), State.missed.via)}
              ${opt('direct', T('missed.via.direct'), State.missed.via)}
            </select>
            ${State.user.can_export ? `<button class="btn small" id="m-export">${esc(T('calls.export'))}</button>` : ''}
          </span>
        </h3>
        <div class="sub">${esc(T('missed.hint'))}</div>
      </div>

      <div class="card">
        <h3>${esc(T('missed.chart.dynamics'))}
          <select class="ctl" id="m-bucket">
            ${['hour', 'day', 'week', 'month'].map((b) => opt(b, T(`bucket.${b}`), State.missed.bucket)).join('')}
          </select>
        </h3>
        <div id="m-chart-dyn"></div>
        <div class="legend">
          <span><i class="swatch" style="background:${status.critical}"></i>${esc(T('missed.unresolved'))}</span>
          <span><i class="swatch" style="background:${status.good}"></i>${esc(T('missed.resolved'))}</span>
        </div>
      </div>

      <div class="grid two">
        <div class="card"><h3>${esc(T('missed.chart.hours'))}</h3><div id="m-chart-hours"></div></div>
        <div class="card"><h3>${esc(T('missed.chart.queues'))}</h3><div id="m-chart-queues"></div></div>
      </div>

      ${stats.numbers.length ? `<div class="card">
        <h3>${esc(T('missed.repeat'))}</h3>
        <div class="tablewrap"><table class="data">
          <thead><tr>
            <th class="no-sort">${esc(T('tbl.number'))}</th><th class="no-sort">${esc(T('tbl.name'))}</th>
            <th class="no-sort num">${esc(T('missed.tbl.tries'))}</th>
            <th class="no-sort num">${esc(T('missed.unresolved'))}</th>
            <th class="no-sort">${esc(T('tbl.last'))}</th>
          </tr></thead>
          <tbody>${stats.numbers.map((r) => `<tr class="rowlink" data-number="${esc(r.number)}">
            <td>${esc(r.number)}</td><td>${esc(r.name || '')}</td>
            <td class="num">${fmtInt(r.attempts)}</td>
            <td class="num">${r.unresolved > 0 ? `<b style="color:var(--critical)">${fmtInt(r.unresolved)}</b>` : '0'}</td>
            <td>${esc(fmtTime(r.last_call))}</td>
          </tr>`).join('')}</tbody>
        </table></div>
      </div>` : ''}

      <div class="card">
        <h3>${esc(T('nav.missed'))}<span class="hint">${esc(T('calls.found', { n: fmtInt(list.total) }))}</span></h3>
        <div class="tablewrap"><table class="data" id="missed-table">
          <thead><tr>
            <th data-sort="calldate">${esc(T('tbl.time'))}</th>
            <th data-sort="src">${esc(T('tbl.from'))}</th>
            <th data-sort="did">${esc(T('tbl.did'))}</th>
            <th data-sort="queue">${esc(T('missed.tbl.via'))}</th>
            <th data-sort="waitsec" class="num">${esc(T('tbl.wait'))}</th>
            <th data-sort="attempts" class="num">${esc(T('missed.tbl.tries'))}</th>
            <th class="no-sort">${esc(T('tbl.result'))}</th>
            <th data-sort="callback_at">${esc(T('missed.tbl.status'))}</th>
          </tr></thead>
          <tbody>${list.rows.length ? list.rows.map((r) => `<tr class="rowlink" data-id="${esc(r.linkedid)}">
            <td>${esc(fmtTime(r.calldate))}</td>
            <td>${esc(r.src_name && r.src_name !== r.src ? `${r.src} · ${r.src_name}` : r.src)}</td>
            <td>${esc(r.did || '')}</td>
            <td>${r.queue ? esc(`${T('missed.via.queue')} ${r.queue}`) : esc(T('missed.via.direct'))}</td>
            <td class="num">${fmtDur(r.waitsec)}</td>
            <td class="num">${fmtInt(r.attempts)}</td>
            <td><span class="pill ${dispClass(r.disposition)}">${esc(T(`disp.${r.disposition}`))}</span></td>
            <td>${missedStatus(r)}</td>
          </tr>`).join('') : `<tr><td colspan="8" class="empty">${esc(T('missed.none'))}</td></tr>`}</tbody>
        </table></div>
        <div class="pager" id="m-pager"></div>
      </div>`;

    const reload = () => { State.missed.page = 1; syncHistory(); renderMissed(); };
    $('#m-callback').onchange = (ev) => { State.missed.callback = ev.target.value; reload(); };
    $('#m-via').onchange = (ev) => { State.missed.via = ev.target.value; reload(); };
    $('#m-bucket').onchange = (ev) => { State.missed.bucket = ev.target.value; renderMissed(); };
    const exp = $('#m-export');
    if (exp) exp.onclick = () => {
      window.location = `${API}/calls.csv?${missedQuery({ direction: 'in', disposition: 'NO ANSWER,BUSY,FAILED', limit: 20000 })}`;
    };
    $$('#view-missed tr[data-id]').forEach((tr) => tr.onclick = () => openCall(tr.dataset.id));
    $$('#view-missed tr[data-number]').forEach((tr) => tr.onclick = () => {
      State.filters.search = tr.dataset.number;
      $('#f-search').value = tr.dataset.number;
      switchView('calls');
    });
    $$('#missed-table th[data-sort]').forEach((th) => th.onclick = () => {
      if (State.missed.sort === th.dataset.sort) State.missed.dir = State.missed.dir === 'asc' ? 'desc' : 'asc';
      else { State.missed.sort = th.dataset.sort; State.missed.dir = 'desc'; }
      renderMissed();
    });

    const pages = Math.max(1, Math.ceil(list.total / State.missed.pageSize));
    $('#m-pager').innerHTML =
      `<button class="btn small" id="mp-prev"${State.missed.page <= 1 ? ' disabled' : ''}>${esc(T('calls.prev'))}</button>
       <span>${esc(T('calls.page', { page: State.missed.page, pages }))}</span>
       <button class="btn small" id="mp-next"${State.missed.page >= pages ? ' disabled' : ''}>${esc(T('calls.next'))}</button>`;
    $('#mp-prev').onclick = () => { State.missed.page--; renderMissed(); };
    $('#mp-next').onclick = () => { State.missed.page++; renderMissed(); };

    Charts.stackedBars($('#m-chart-dyn'), {
      rows: stats.byBucket,
      x: (r) => (State.missed.bucket === 'hour' ? String(r.k).slice(5, 16) : shortDay(r.k)),
      series: [
        { key: 'unresolved', label: T('missed.unresolved'), color: status.critical },
        { key: 'resolved', label: T('missed.resolved'), color: status.good },
      ],
      totalLabel: T('tbl.total'), height: 230, formatValue: fmtInt, emptyText: T('common.none'),
    });

    Charts.stackedBars($('#m-chart-hours'), {
      rows: stats.byHour.map((r) => ({ ...r, resolved: r.total - r.unresolved })),
      x: (r) => `${r.hour}`,
      series: [
        { key: 'unresolved', label: T('missed.unresolved'), color: status.critical },
        { key: 'resolved', label: T('missed.resolved'), color: status.good },
      ],
      totalLabel: T('tbl.total'), height: 200, formatValue: fmtInt, emptyText: T('common.none'),
    });

    Charts.barChart($('#m-chart-queues'), {
      rows: stats.byQueue,
      label: (r) => (r.k ? `${T('missed.via.queue')} ${r.k}` : T('missed.via.direct')),
      value: (r) => r.total,
      color: (r) => (r.unresolved > 0 ? status.serious : series[0]),
      labelWidth: 150, formatValue: fmtInt, valueLabel: T('missed.total'),
      tooltip: (r) => `<div class="tt-row"><span class="k">${esc(T('missed.total'))}</span><span class="v">${fmtInt(r.total)}</span></div>` +
        `<div class="tt-row"><span class="k">${esc(T('missed.unresolved'))}</span><span class="v">${fmtInt(r.unresolved)}</span></div>` +
        `<div class="tt-row"><span class="k">${esc(T('tbl.asa'))}</span><span class="v">${fmtInt(r.avg_wait)} ${esc(T('common.sec'))}</span></div>`,
      onClick: (r) => { State.missed.via = r.k ? 'queue' : 'direct'; if (r.k) State.filters.queue = r.k; renderMissed(); },
      emptyText: T('common.none'),
    });
  }

  /* ----------------------------------------------------------- navigation */

  /* --------------------------------------------------------- конференции */

  const CONF_COLUMNS = [
    { key: 'started', label: 'conf.started', sortable: true, render: (r) => esc(fmtTime(r.started)) },
    { key: 'room', label: 'conf.room', sortable: true, render: (r) => `<b>${esc(r.room)}</b>${r.exten && r.exten !== r.room ? ` <span class="hint">${esc(r.exten)}</span>` : ''}` },
    { key: 'duration', label: 'conf.duration', sortable: true, num: true, render: (r) => (r.ended ? fmtDur(r.duration) : `${fmtDur(r.duration)} <span class="pill busy">${esc(T('conf.running'))}</span>`) },
    { key: 'members', label: 'conf.members', sortable: true, num: true, render: (r) => `${fmtInt(r.members)}<span class="hint"> · ${fmtInt(r.internal)} ${esc(T('conf.internal'))}${r.external ? ` / ${fmtInt(r.external)} ${esc(T('conf.ext'))}` : ''}</span>` },
    { key: 'peak', label: 'conf.peak', sortable: true, num: true, render: (r) => fmtInt(r.peak) },
    { key: 'talksec', label: 'conf.talksec', sortable: true, num: true, render: (r) => fmtDurLong(r.talksec) },
    { key: 'members_list', label: 'conf.participants', sortable: false, render: (r) => esc(confMembersShort(r.memberlist)) },
    { key: 'rec', label: 'tbl.rec', sortable: false, render: (r) => (r.recordingfile ? '🎧' : '') },
  ];

  /** «101:101:Ekaterina|trunk1:79990000005:» → «Ekaterina, 79990000005» */
  function confMembersShort(list, limit = 4) {
    const parts = String(list || '').split('|').filter(Boolean).map((p) => {
      const [peer, numRaw, ...rest] = p.split(':');
      const name = rest.join(':');
      return name || numRaw || peer;
    });
    const head = parts.slice(0, limit).join(', ');
    return parts.length > limit ? `${head} +${parts.length - limit}` : head;
  }

  function confQuery(extra = {}) {
    const f = State.filters;
    const q = new URLSearchParams();
    if (f.from || f.to) {
      if (f.from) q.set('from', f.from);
      if (f.to) q.set('to', f.to);
    } else if (f.range) q.set('range', f.range);
    if (f.search) q.set('search', f.search);
    if (State.conf.room) q.set('room', State.conf.room);
    if (State.conf.hasRecording) q.set('hasRecording', '1');
    for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== '') q.set(k, v);
    return q.toString();
  }

  async function renderConferences() {
    const host = $('#view-conferences');
    host.innerHTML = `<div class="spinner">${esc(T('common.loading'))}</div>`;
    const [stats, list] = await Promise.all([
      api(`/conferences/stats?${confQuery({ bucket: State.conf.bucket })}`),
      api(`/conferences?${confQuery({
        page: State.conf.page, pageSize: State.conf.pageSize,
        sort: State.conf.sort, dir: State.conf.dir,
      })}`),
    ]);
    const k = stats.kpi;

    if (!k.sessions && !State.filters.search && !State.conf.room) {
      host.innerHTML = `<div class="card"><h3>${esc(T('conf.title'))}</h3>
        <div class="empty">${esc(T('conf.empty'))}</div></div>`;
      return;
    }

    const status = Charts.STATUS();
    const series = Charts.SERIES();
    const opt = (v, label, cur) => `<option value="${esc(v)}"${cur === v ? ' selected' : ''}>${esc(label)}</option>`;

    host.innerHTML = `
      <div class="grid kpis">
        ${kpiTile('conf.sessions', fmtInt(k.sessions), `${esc(T('conf.rooms'))}: ${fmtInt(k.rooms)}`)}
        ${kpiTile('conf.members', fmtInt(k.members), `${esc(T('conf.external'))}: ${fmtInt(k.external)}`)}
        ${kpiTile('conf.people', fmtDurLong(k.talksec))}
        ${kpiTile('conf.avgduration', fmtDur(k.avg_duration), `${esc(T('conf.longest'))}: ${fmtDur(k.longest)}`)}
        ${kpiTile('conf.avgsize', String(k.avg_members), `${esc(T('conf.maxpeak'))}: ${fmtInt(k.max_peak)}`)}
        ${kpiTile('conf.recorded', fmtInt(k.recorded), k.sessions ? `${Math.round((k.recorded / k.sessions) * 100)}%` : '')}
      </div>

      <div class="card">
        <h3>${esc(T('conf.dynamics'))}
          <select class="ctl" id="conf-bucket">
            ${['hour', 'day', 'week', 'month'].map((b) => opt(b, T(`bucket.${b}`), State.conf.bucket)).join('')}
          </select>
        </h3>
        <div id="chart-conf-series"></div>
        <div class="legend">
          <span><i class="swatch" style="background:${series[0]}"></i>${esc(T('conf.sessions'))}</span>
          <span><i class="swatch" style="background:${series[1]}"></i>${esc(T('conf.members'))}</span>
        </div>
      </div>

      <div class="grid three">
        <div class="card"><h3>${esc(T('conf.byroom'))}</h3><div id="chart-conf-rooms"></div></div>
        <div class="card"><h3>${esc(T('conf.bysize'))}</h3><div id="chart-conf-sizes"></div></div>
        <div class="card"><h3>${esc(T('conf.top'))}</h3><div id="chart-conf-people"></div></div>
      </div>

      <div class="card">
        <h3>${esc(T('conf.title'))}
          <span class="btn-row">
            <label class="hint"><input type="checkbox" id="conf-rec"${State.conf.hasRecording ? ' checked' : ''}> ${esc(T('conf.filter.rec'))}</label>
            ${State.user.can_export ? `<button class="btn small" id="conf-export">${esc(T('calls.export'))}</button>` : ''}
          </span>
        </h3>
        <div class="sub">${esc(T('calls.found', { n: fmtInt(list.total) }))} · ${esc(T('conf.people'))}: ${fmtDurLong(list.totals.talksec)}</div>
        <div class="tablewrap"><table class="data" id="conf-table">
          <thead><tr>${CONF_COLUMNS.map((c) => `<th class="${c.sortable ? '' : 'no-sort'} ${c.num ? 'num' : ''}" data-sort="${c.sortable ? c.key : ''}">${esc(T(c.label))}${
            c.sortable && c.key === State.conf.sort ? (State.conf.dir === 'asc' ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr></thead>
          <tbody>${list.rows.length
            ? list.rows.map((r) => `<tr class="rowlink" data-id="${esc(r.id)}">${
                CONF_COLUMNS.map((c) => `<td class="${c.num ? 'num' : ''}">${c.render(r)}</td>`).join('')}</tr>`).join('')
            : `<tr><td colspan="${CONF_COLUMNS.length}" class="empty">${esc(T('conf.none'))}</td></tr>`}</tbody>
        </table></div>
        <div class="pager" id="conf-pager"></div>
      </div>`;

    $('#conf-bucket').onchange = (ev) => { State.conf.bucket = ev.target.value; renderConferences(); };
    $('#conf-rec').onchange = (ev) => {
      State.conf.hasRecording = ev.target.checked ? 1 : 0;
      State.conf.page = 1;
      renderConferences();
    };
    const exp = $('#conf-export');
    if (exp) exp.onclick = () => { window.location = `${API}/conferences.csv?${confQuery({ limit: 20000 })}`; };
    $$('#conf-table th[data-sort]').forEach((th) => {
      if (!th.dataset.sort) return;
      th.onclick = () => {
        if (State.conf.sort === th.dataset.sort) State.conf.dir = State.conf.dir === 'asc' ? 'desc' : 'asc';
        else { State.conf.sort = th.dataset.sort; State.conf.dir = 'desc'; }
        renderConferences();
      };
    });
    $$('#conf-table tbody tr[data-id]').forEach((tr) => tr.onclick = () => openConference(tr.dataset.id));

    const pages = Math.max(1, Math.ceil(list.total / State.conf.pageSize));
    $('#conf-pager').innerHTML =
      `<button class="btn small" id="cpg-prev"${State.conf.page <= 1 ? ' disabled' : ''}>${esc(T('calls.prev'))}</button>
       <span>${esc(T('calls.page', { page: State.conf.page, pages }))}</span>
       <button class="btn small" id="cpg-next"${State.conf.page >= pages ? ' disabled' : ''}>${esc(T('calls.next'))}</button>`;
    $('#cpg-prev').onclick = () => { State.conf.page--; renderConferences(); };
    $('#cpg-next').onclick = () => { State.conf.page++; renderConferences(); };

    Charts.stackedBars($('#chart-conf-series'), {
      rows: stats.series,
      x: (r) => (State.conf.bucket === 'hour' ? String(r.k).slice(5, 16) : shortDay(r.k)),
      series: [
        { key: 'sessions', label: T('conf.sessions'), color: series[0] },
        { key: 'members', label: T('conf.members'), color: series[1] },
      ],
      totalLabel: T('tbl.total'), height: 220, formatValue: fmtInt, emptyText: T('common.none'),
    });

    Charts.barChart($('#chart-conf-rooms'), {
      rows: stats.rooms, label: (r) => r.k, value: (r) => r.sessions,
      color: series[0], labelWidth: 110, formatValue: fmtInt, valueLabel: T('conf.sessions'),
      tooltip: (r) => `<div class="tt-row"><span class="k">${esc(T('conf.sessions'))}</span><span class="v">${fmtInt(r.sessions)}</span></div>` +
        `<div class="tt-row"><span class="k">${esc(T('conf.members'))}</span><span class="v">${fmtInt(r.members)}</span></div>` +
        `<div class="tt-row"><span class="k">${esc(T('conf.avgduration'))}</span><span class="v">${fmtDur(r.avg_duration)}</span></div>`,
      onClick: (r) => { State.conf.room = r.k; State.conf.page = 1; syncFilterInputs(); renderConferences(); },
      emptyText: T('common.none'),
    });

    Charts.barChart($('#chart-conf-sizes'), {
      rows: stats.sizes, label: (r) => `${r.k} ${T('conf.size.people')}`, value: (r) => r.sessions,
      color: series[2], labelWidth: 120, formatValue: fmtInt, valueLabel: T('conf.sessions'),
      emptyText: T('common.none'),
    });

    Charts.barChart($('#chart-conf-people'), {
      rows: stats.people,
      label: (r) => (r.name ? `${r.k} · ${r.name}` : withName(r.k)),
      value: (r) => r.sessions,
      color: (r) => (r.internal ? series[0] : status.serious),
      labelWidth: 130, formatValue: fmtInt, valueLabel: T('conf.sessions'),
      tooltip: (r) => `<div class="tt-row"><span class="k">${esc(T('conf.sessions'))}</span><span class="v">${fmtInt(r.sessions)}</span></div>` +
        `<div class="tt-row"><span class="k">${esc(T('conf.intime'))}</span><span class="v">${fmtDurLong(r.seconds)}</span></div>`,
      emptyText: T('common.none'),
    });
  }

  async function openConference(id) {
    const m = modal(T('conf.detail'), `<div class="spinner">${esc(T('common.loading'))}</div>`,
      { history: `conf:${id}` });
    let d;
    try {
      d = await api(`/conference/${encodeURIComponent(id)}`);
    } catch (e) {
      $('.modal-body', m.root).innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      return;
    }
    const c = d.conference;
    const t0 = new Date(String(c.started).replace(' ', 'T')).getTime();
    const tEnd = c.ended ? new Date(String(c.ended).replace(' ', 'T')).getTime() : t0 + c.duration * 1000;
    const span = Math.max(1000, tEnd - t0);
    const pos = (t) => ((new Date(String(t).replace(' ', 'T')).getTime() - t0) / span) * 100;

    const kv = [
      [T('conf.room'), c.room],
      [T('conf.exten'), c.exten || '—'],
      [T('conf.started'), fmtTime(c.started)],
      [T('conf.ended'), c.ended ? fmtTime(c.ended) : T('conf.running')],
      [T('conf.duration'), fmtDur(c.duration)],
      [T('conf.members'), `${c.members} (${c.internal} ${T('conf.internal')} / ${c.external} ${T('conf.ext')})`],
      [T('conf.peak'), c.peak],
      [T('conf.talksec'), fmtDurLong(c.talksec)],
      ['id', c.id],
    ];

    const timeline = d.members.map((p) => {
      const a = Math.max(0, pos(p.joined));
      const b = Math.min(100, p.leftat ? pos(p.leftat) : 100);
      const who = p.name || p.num || p.peer;
      return `<div class="tl-row">
        <div class="tl-chan" title="${esc(`${p.peer} ${p.num} ${p.name}`)}">${esc(who)}${p.internal ? '' : ' 🌐'}</div>
        <div class="tl-bar"><div class="tl-seg tl-talk" style="left:${a}%;width:${Math.max(0.5, b - a)}%"
             title="${esc(fmtTime(p.joined))} → ${esc(p.leftat ? fmtTime(p.leftat) : T('conf.running'))}"></div></div>
      </div>`;
    }).join('');

    const callById = Object.fromEntries((d.calls || []).map((x) => [x.linkedid, x]));

    $('.modal-body', m.root).innerHTML = `
      <div class="kv">${kv.map(([a, b]) => `<div><span>${esc(a)}</span><b>${esc(b)}</b></div>`).join('')}</div>
      <div class="hint">${esc(T(`conf.source.${c.source || 'cdr'}`))}</div>
      ${c.recordingfile || true ? `<div id="conf-rec-box" class="card" style="padding:12px 14px">
        <h3>${esc(T('tbl.rec'))}</h3>
        <div class="sub">${esc(c.recordingfile || '')}</div>
        <div id="conf-rec-controls" class="spinner">${esc(T('common.loading'))}</div>
      </div>` : ''}
      <div class="card" style="padding:12px 14px">
        <h3>${esc(T('conf.timeline'))}</h3>
        <div class="timeline">${timeline || `<div class="empty">${esc(T('common.none'))}</div>`}</div>
      </div>
      <div class="card" style="padding:12px 14px">
        <h3>${esc(T('conf.participants'))}</h3>
        <div class="tablewrap"><table class="data">
          <thead><tr>
            <th class="no-sort">${esc(T('tbl.number'))}</th><th class="no-sort">${esc(T('tbl.name'))}</th>
            <th class="no-sort">${esc(T('conf.joined'))}</th><th class="no-sort">${esc(T('conf.left'))}</th>
            <th class="no-sort num">${esc(T('conf.intime'))}</th><th class="no-sort">${esc(T('conf.calls'))}</th>
          </tr></thead>
          <tbody>${d.members.map((p) => {
            const call = callById[p.linkedid];
            return `<tr>
              <td>${esc(p.num || p.peer)}${p.internal ? '' : ' 🌐'}</td>
              <td>${esc(p.name || (p.internal ? extName(p.peer) : ''))}</td>
              <td>${esc(fmtTime(p.joined))}</td>
              <td>${esc(p.leftat ? fmtTime(p.leftat) : T('conf.running'))}</td>
              <td class="num">${fmtDur(p.seconds)}</td>
              <td>${call ? `<button class="btn small" data-call="${esc(p.linkedid)}">${esc(T('calls.detail'))}</button>` : ''}</td>
            </tr>`;
          }).join('')}</tbody>
        </table></div>
      </div>`;

    $$('[data-call]', m.root).forEach((b) => b.onclick = () => { m.close(); openCall(b.dataset.call); });
    loadConfRecording(c, m);
  }

  async function loadConfRecording(conf, m) {
    const box = $('#conf-rec-controls', m.root);
    if (!box) return;
    let info;
    try {
      info = await api(`/conf-recording/${encodeURIComponent(conf.id)}/info`);
    } catch (e) {
      box.className = 'hint';
      box.textContent = e.status === 403 ? T('calls.recdenied') : e.message;
      return;
    }
    if (!info.available) {
      box.className = 'hint';
      box.textContent = conf.recordingfile ? T('conf.recmissing') : T('conf.norec');
      return;
    }
    if (!info.canPlay) {
      box.className = 'hint';
      box.textContent = T('calls.recdenied');
      return;
    }
    const url = `${API}/conf-recording/${encodeURIComponent(conf.id)}`;
    box.className = '';
    box.innerHTML = `<audio controls preload="none" src="${url}"></audio>
      <div class="btn-row" style="margin-top:8px">
        <span class="hint">${esc(info.file)} · ${esc(fmtBytes(info.size))}</span>
        ${info.canDownload ? `<a class="btn small" href="${url}?download=1">${esc(T('calls.download'))}</a>` : ''}
        ${info.canDelete ? `<button class="btn small danger" id="conf-rec-del">${esc(T('calls.delete'))}</button>` : ''}
      </div>`;
    const del = $('#conf-rec-del', m.root);
    if (del) del.onclick = async () => {
      if (!confirm(T('conf.confirmdel'))) return;
      try {
        await api(`/conf-recording/${encodeURIComponent(conf.id)}`, { method: 'DELETE' });
        toast(T('conf.recdeleted'), 'ok');
        m.close();
        if (State.view === 'conferences') renderConferences();
      } catch (e) { toast(e.message, 'err'); }
    };
  }

  const VIEWS = {
    dashboard: renderDashboard, calls: renderCalls, missed: renderMissed,
    agents: renderAgents, queues: renderQueues, conferences: renderConferences,
    admin: renderAdmin,
  };

  const CALL_FILTER_IDS = ['#f-direction', '#f-disposition', '#f-queue', '#f-agent',
    '#f-extension', '#f-did'];

  function showView(view) {
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
    $$('.view').forEach((v) => { v.hidden = v.id !== `view-${view}`; });
    $('#filters').hidden = view === 'admin';
    // у конференции нет ни направления, ни очереди — вместо них выбор комнаты
    const conf = view === 'conferences';
    CALL_FILTER_IDS.forEach((id) => { const el = $(id); if (el) el.hidden = conf; });
    const room = $('#f-room');
    if (room) room.hidden = !conf;
  }

  /** Navigate to a view; by default this is a step you can come Back from. */
  function switchView(view, { push = true } = {}) {
    if (push && view === State.view) push = false;
    State.view = view;
    if (push) State.depth += 1;
    showView(view);
    syncHistory({ push });
    refresh();
  }

  let refreshing = false;
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      await VIEWS[State.view]();
    } catch (e) {
      if (e.message !== 'unauthorised') {
        const host = $(`#view-${State.view}`);
        host.innerHTML = `<div class="card"><div class="empty">${esc(T('common.error'))}: ${esc(e.message)}</div></div>`;
      }
    } finally {
      refreshing = false;
    }
  }

  /* ---------------------------------------------------------------- shell */

  function applyTheme() {
    const root = document.documentElement;
    if (State.theme === 'auto') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', State.theme);
    $('#theme-toggle').textContent = State.theme === 'auto' ? '◐' : State.theme === 'dark' ? '☾' : '☀';
  }

  function applyLang() {
    document.documentElement.lang = State.lang;
    $('#lang-toggle').textContent = State.lang.toUpperCase();
    $$('[data-i18n]').forEach((n) => { n.textContent = T(n.dataset.i18n); });
    document.title = `CDRisk — ${T('login.sub')}`;
    if (State.user) {
      renderFilterBar();
      renderUserMenu();
      $$('.view').forEach((v) => { delete v.dataset.ready; });
      refresh();
      renderFooter();
    }
  }

  function renderUserMenu() {
    const u = State.user;
    $('#user-name').textContent = u.display_name || u.username;
    $('#menu-user').textContent = u.username;
    $('#menu-role').textContent = T(`admin.role.${u.role}`);
    const scopeBits = [
      u.scope ? T('menu.scope.some', { list: u.scope.join(', ') }) : T('menu.scope.all'),
    ];
    if (u.queueScope) scopeBits.push(T('menu.queuescope.some', { list: u.queueScope.join(', ') }));
    $('#menu-scope').textContent = scopeBits.join(' · ');
    $$('.admin-only').forEach((n) => { n.hidden = !u.can_admin; });
    $('#btn-password').textContent = T('menu.password');
    $('#btn-logout').textContent = T('menu.logout');
  }

  function renderFooter() {
    const m = State.meta;
    if (!m) return;
    $('#foot-meta').textContent = T('foot.data', {
      from: fmtDay(m.range.mn), to: fmtDay(m.range.mx),
      calls: fmtInt(m.range.calls),
      etl: m.lastEtl ? fmtTime(String(m.lastEtl).replace('T', ' ')) : '—',
    });
  }

  async function loadMeta() {
    State.meta = await api('/meta');
    renderFilterBar();
    renderFooter();
  }

  function showLogin() {
    $('#app').hidden = true;
    $('#login').hidden = false;
    State.user = null;
  }

  async function showApp(user) {
    State.user = user;
    $('#login').hidden = true;
    $('#app').hidden = false;
    renderUserMenu();
    await loadMeta();
    const fromUrl = readHash();
    if (fromUrl) {
      State.view = fromUrl.view;
      State.filters = { ...State.filters, ...fromUrl.filters };
      State.calls.page = fromUrl.page;
      syncFilterInputs();
    }
    State.depth = 0;
    showView(State.view);
    syncHistory();
    refresh();
  }

  function bindShell() {
    $('#theme-toggle').onclick = () => {
      State.theme = State.theme === 'auto' ? 'light' : State.theme === 'light' ? 'dark' : 'auto';
      localStorage.setItem('cdrisk.theme', State.theme);
      applyTheme();
      refresh();
    };
    $('#lang-toggle').onclick = () => {
      State.lang = State.lang === 'ru' ? 'en' : 'ru';
      localStorage.setItem('cdrisk.lang', State.lang);
      applyLang();
    };
    $$('[data-lang]').forEach((b) => b.onclick = () => {
      State.lang = b.dataset.lang;
      localStorage.setItem('cdrisk.lang', State.lang);
      applyLang();
    });
    $$('.tab').forEach((t) => t.onclick = () => switchView(t.dataset.view));
    $('#btn-back').onclick = () => history.back();
    $('#user-btn').onclick = (ev) => {
      ev.stopPropagation();
      $('#user-menu').hidden = !$('#user-menu').hidden;
    };
    document.addEventListener('click', () => { $('#user-menu').hidden = true; });
    $('#user-menu').onclick = (ev) => ev.stopPropagation();
    $('#btn-logout').onclick = async () => {
      await api('/auth/logout', { method: 'POST' }).catch(() => {});
      showLogin();
    };
    $('#btn-password').onclick = () => { $('#user-menu').hidden = true; passwordForm(); };

    $('#login-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      const err = $('#login-error');
      err.hidden = true;
      try {
        const r = await api('/auth/login', {
          method: 'POST', body: { username: fd.get('username'), password: fd.get('password') },
        });
        ev.target.reset();
        showApp(r.user);
      } catch (e) {
        err.hidden = false;
        err.textContent = e.status === 401 ? T('login.bad') : e.message;
      }
    };
    bindFilterBar();
  }

  /* ----------------------------------------------------------------- boot */

  (async function boot() {
    applyTheme();
    bindShell();
    applyLang();
    try {
      const me = await fetch(`${API}/auth/me`, { credentials: 'same-origin' }).then((r) => r.json());
      if (me.user) await showApp(me.user);
      else showLogin();
    } catch {
      showLogin();
    }
  })();
})();
