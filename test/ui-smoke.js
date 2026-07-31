/* Headless smoke test for public/app.js: a DOM stub just rich enough to boot
   the SPA, render every view and walk the history (back button / popstate). */
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const ROOT = '/var/www/html/cdrisk/public';

class ClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  add(...c) { c.forEach((x) => this.set.add(x)); }
  remove(...c) { c.forEach((x) => this.set.delete(x)); }
  toggle(c, on) { if (on === undefined) on = !this.set.has(c); on ? this.set.add(c) : this.set.delete(c); return on; }
  contains(c) { return this.set.has(c); }
}

class El {
  constructor(name = 'div', sel = '') {
    this.tagName = name.toUpperCase(); this.sel = sel;
    this.attrs = {}; this.dataset = {}; this.style = {}; this.children = [];
    this.classList = new ClassList(this); this._html = ''; this._text = '';
    this.handlers = {}; this.value = ''; this.hidden = false; this.disabled = false;
  }
  setAttribute(k, v) { this.attrs[k] = v; if (k === 'hidden') this.hidden = true; }
  getAttribute(k) { return this.attrs[k]; }
  removeAttribute(k) { delete this.attrs[k]; }
  hasAttribute(k) { return k in this.attrs; }
  appendChild(c) { this.children.push(c); return c; }
  remove() { this.removed = true; }
  addEventListener(t, fn) { (this.handlers[t] ||= []).push(fn); }
  removeEventListener() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: 600, height: 300 }; }
  get clientWidth() { return 640; }
  set innerHTML(v) { this._html = String(v); }
  get innerHTML() { return this._html; }
  set textContent(v) { this._text = String(v); }
  get textContent() { return this._text; }
  querySelector(sel) { return doc.querySelector(sel); }
  querySelectorAll(sel) { return doc.querySelectorAll(sel); }
  focus() {} reset() {} click() { (this.handlers.click || []).forEach((f) => f({})); }
}

const registry = new Map();
const lists = new Map();
const get = (sel) => {
  if (!registry.has(sel)) registry.set(sel, new El('div', sel));
  return registry.get(sel);
};
const doc = {
  createElement: (n) => new El(n),
  createElementNS: (ns, n) => new El(n),
  querySelector: (sel) => get(sel),
  querySelectorAll: (sel) => lists.get(sel) || [],
  addEventListener: (t, fn) => { (doc.handlers[t] ||= []).push(fn); },
  removeEventListener: () => {},
  handlers: {},
  documentElement: new El('html'),
  body: new El('body'),
  title: '',
};
doc.documentElement.setAttribute = (k, v) => { doc.documentElement.attrs[k] = v; };

// element collections the app iterates over
lists.set('.tab', ['dashboard', 'calls', 'missed', 'agents', 'queues', 'admin'].map((v) => {
  const e = new El('button', `.tab[${v}]`); e.dataset.view = v; return e;
}));
lists.set('.view', ['dashboard', 'calls', 'missed', 'agents', 'queues', 'admin'].map((v) => {
  const e = new El('section', `#view-${v}`); e.id = `view-${v}`; return e;
}));
lists.set('[data-i18n]', []);
lists.set('[data-lang]', []);
lists.set('.admin-only', [new El('button', '.admin-only')]);
// one clickable call row so the card can be opened
const callRow = new El('tr', 'call-row'); callRow.dataset.id = '1.1';
lists.set('#calls-table tbody tr[data-id]', [callRow]);

/* ------------------------------------------------------------- fixtures -- */
const USER = {
  id: 1, username: 'admin', display_name: 'Admin', role: 'admin', ext_scope: '*',
  queue_scope: '*', scope: null, queueScope: null, can_play: true, can_download: true,
  can_delete: true, can_export: true, can_admin: true, restrict_calls: false,
};
const day = (i) => `2026-07-${String(10 + i).padStart(2, '0')}`;
const FIXTURES = {
  '/auth/me': { user: USER },
  '/meta': {
    range: { mn: '2026-04-30 09:05:10', mx: '2026-07-31 10:43:41', calls: 14580 },
    queues: [{ v: '1004', n: 4883 }], agents: [{ v: '151', n: 693 }],
    extensions: [{ v: '151', n: 700 }], trunks: [{ v: 'mango', n: 10 }],
    dids: [{ v: '84951505409', n: 5 }], extNames: { 151: 'Ivan' },
    causes: { 16: 'normal clearing' }, lastEtl: '2026-07-31T09:32:25.000Z',
    ui: { pageSize: 50 },
  },
  '/summary': {
    range: { from: '2026-07-25 00:00:00', to: '2026-07-31 09:00:00' }, applied: {},
    current: { total: 805, answered: 598, acd: 120, asa: 30, talksec: 71000, abandoned: 40, uniq_src: 300 },
    previous: { total: 700, answered: 500, acd: 110, asa: 28, talksec: 60000, abandoned: 30, uniq_src: 280 },
  },
  '/timeseries': { bucket: 'day', rows: Array.from({ length: 7 }, (_, i) => ({ k: day(i), total: 100 + i, answered: 70, missed: 30, talksec: 5000, asa: 20 })) },
  '/heatmap': { rows: [{ dow: 1, hour: 9, total: 20, answered: 15 }] },
  '/breakdown': { rows: [{ k: '151', total: 100, answered: 90, talksec: 5000, acd: 120, asa: 15 }] },
  '/numbers': { rows: [{ number: '79000000000', name: 'Test', total: 10, answered: 8, talksec: 900, last_call: '2026-07-30 10:00:00' }] },
  '/agents': { rows: [{ agent: '151', calls: 40, talksec: 9000, acd: 220, asa: 12, inbound: 40, outbound: 0, internal: 0, queued: 40, longest: 600, attempts: 200, missed: 130, last_call: '2026-07-30 17:13:55' }] },
  '/queues': { sla: 20, rows: [{ queue: '1004', offered: 100, answered: 80, abandoned: 20, within_sla: 60, asa: 18, avg_abandon_wait: 30, maxwait: 400, talksec: 9000, acd: 140, agents: 3 }], waits: [{ queue: '1004', bucket: '0-10', answered: 40, abandoned: 5 }] },
  '/queuelog': { sla: 20, coverage: { rows_total: 679, mn: '2026-07-28 00:00:02', mx: '2026-07-30 18:13:07' }, queues: [{ queue: '1004', entered: 107, connected: 58, abandoned: 49, timeout: 0, rna: 77, avg_hold: 16, max_hold: 96, avg_talk: 209 }], agents: [{ agent: 'Ivan', connected: 10, rna: 5, cancelled: 1, avg_ring: 12, talksec: 900, avg_ring_to_answer: 8 }], hourly: [] },
  '/calls': {
    page: 1, pageSize: 50, total: 805, totals: { total: 805, talksec: 71000, answered: 598 },
    rows: [{ linkedid: '1.1', calldate: '2026-07-30 17:13:55', enddate: '2026-07-30 17:17:49', direction: 'in', src: '79101001701', src_name: 'Pavlova', dst: '1004', did: '88312668831', trunk: 'mango_nn', queue: '1004', agent: '151', disposition: 'ANSWERED', duration: 212, billsec: 212, waitsec: 28, legs: 4, attempts: 4, hangupcause: 16, hangup_by: 'system', transfers: 0, recordingfile: 'in-x.wav' }],
  },
  '/call/1.1': {
    call: { linkedid: '1.1', calldate: '2026-07-30 17:13:55', enddate: '2026-07-30 17:17:49', direction: 'in', src: '79101001701', src_name: 'Pavlova', dst: '1004', did: '88312668831', trunk: 'mango_nn', queue: '1004', agent: '151', disposition: 'ANSWERED', duration: 212, billsec: 212, waitsec: 28, legs: 4, attempts: 4, hangupcause: 16, hangup_by: 'system', transfers: 0, recordingfile: 'in-x.wav' },
    legs: [{ id: 1, calldate: '2026-07-30 17:13:55', src: 'x', dst: '153', channel: 'PJSIP/mango_nn-0000c1', dstchannel: 'PJSIP/153-0000c2', lastapp: 'Dial', duration: 20, billsec: 0, disposition: 'NO ANSWER', uniqueid: '1.1' }],
    events: [{ id: 1, eventtime: '2026-07-30 17:13:55', eventtype: 'CHAN_START', channame: 'PJSIP/mango_nn-0000c1', appname: '', appdata: '' }],
    queueEvents: [{ time: '2026-07-30 17:13:55', queuename: '1004', agent: 'NONE', event: 'ENTERQUEUE', data1: '', data2: '79101001701', data3: '1' }],
    timeline: [
      { channel: 'PJSIP/mango_nn-0000c1', uniqueid: '1.1', start: '2026-07-30 17:13:55', answer: '2026-07-30 17:14:23', end: '2026-07-30 17:17:49', bridges: [{ from: '2026-07-30 17:14:23', to: '2026-07-30 17:17:49' }], apps: [], hangupcause: 16 },
      { channel: 'Local/153@from-queue-000062c0;2', uniqueid: '1.2', start: '2026-07-30 17:13:55', answer: null, end: '2026-07-30 17:14:15', bridges: [], apps: [] },
    ],
  },
  '/missed': {
    page: 1, pageSize: 50, total: 3,
    totals: { total: 3, resolved: 1, unresolved: 2, via_queue: 2, direct: 1 },
    rows: [
      { linkedid: '2.1', calldate: '2026-07-30 10:00:00', src: '79001234567', src_name: 'Иванов', dst: '1004', did: '8495000', trunk: 'mango', queue: '1004', disposition: 'NO ANSWER', waitsec: 42, duration: 42, attempts: 2, hangupcause: 16, recordingfile: '', callback_at: null, callback_type: '', callback_after: null },
      { linkedid: '2.2', calldate: '2026-07-30 11:00:00', src: '79007654321', src_name: '', dst: '801', did: '8495001', trunk: 'mango', queue: '', disposition: 'NO ANSWER', waitsec: 12, duration: 12, attempts: 1, hangupcause: 16, recordingfile: '', callback_at: '2026-07-30 11:25:00', callback_type: 'out', callback_after: 25 },
    ],
  },
  '/missed/stats': {
    kpi: { total: 3, resolved: 1, unresolved: 2, called_back: 1, called_again: 0, via_queue: 2, direct: 1, avg_callback_min: 25, avg_wait: 27, uniq_numbers: 3 },
    byBucket: [{ k: '2026-07-30', total: 3, unresolved: 2, resolved: 1 }],
    byHour: [{ hour: 10, total: 2, unresolved: 2 }, { hour: 11, total: 1, unresolved: 0 }],
    byQueue: [{ k: '1004', total: 2, unresolved: 2, avg_wait: 42 }, { k: '', total: 1, unresolved: 0, avg_wait: 12 }],
    numbers: [{ tail: '001234567', number: '79001234567', name: 'Иванов', attempts: 2, unresolved: 2, last_call: '2026-07-30 10:00:00' }],
    bucket: 'day',
  },
  '/recording/1.1/info': { file: 'in-x.wav', available: true, size: 16044, canPlay: true, canDownload: true, canDelete: true },
  '/admin/users': { rows: [{ id: 1, username: 'admin', display_name: 'Admin', role: 'admin', ext_scope: '*', queue_scope: '*', can_play: 1, can_download: 1, can_delete: 1, can_export: 1, restrict_calls: 0, active: 1, last_login: '2026-07-31 09:00:00' }] },
  '/admin/audit': { rows: [{ id: 1, at: '2026-07-31 09:00:00', username: 'admin', action: 'login', target: 'admin', detail: null, ip: '127.0.0.1' }] },
  '/admin/settings/recordings': {
    settings: { field: 'recordingfile', root: '/var/spool/asterisk/monitor', extraRoots: [], paths: ['{root}/{Y}/{m}/{d}/{file}'], altExtensions: ['.wav'] },
    defaults: {}, fields: ['recordingfile', 'userfield'], counts: { recordingfile: 36383, userfield: 0 },
    placeholders: ['{root}', '{file}'], configFile: '/var/www/html/cdrisk/config.json',
  },
  '/admin/extensions': { rows: [{ ext: '151', name: 'Ivan', calls: 700 }] },
  '/admin/queues': { rows: [{ queue: '1004', calls: 4883, last_call: '2026-07-31 09:56:06' }] },
};

const requests = [];
function fixtureFor(url) {
  const p = url.replace(/^.*\/api/, '').split('?')[0];
  if (FIXTURES[p]) return FIXTURES[p];
  const key = Object.keys(FIXTURES).find((k) => p.startsWith(k));
  return key ? FIXTURES[key] : {};
}
const fetchStub = (url, opts = {}) => {
  requests.push(`${(opts.method || 'GET')} ${url}`);
  return Promise.resolve({
    ok: true, status: 200,
    json: () => Promise.resolve(fixtureFor(url)),
    text: () => Promise.resolve(JSON.stringify(fixtureFor(url))),
  });
};

/* -------------------------------------------------------------- history -- */
const historyStack = [];
const location = { pathname: '/cdrisk/', search: '', hash: '', href: 'https://x/cdrisk/' };
const history = {
  state: null,
  pushState(st, t, url) { historyStack.push({ st, url }); this.state = st; applyUrl(url); },
  replaceState(st, t, url) {
    if (historyStack.length) historyStack[historyStack.length - 1] = { st, url };
    else historyStack.push({ st, url });
    this.state = st; applyUrl(url);
  },
  back() {
    historyStack.pop();
    const top = historyStack[historyStack.length - 1] || { st: null, url: '/cdrisk/' };
    this.state = top.st; applyUrl(top.url);
    (win.handlers.popstate || []).forEach((f) => f({ state: top.st }));
  },
  get length() { return historyStack.length; },
};
const applyUrl = (url) => { location.hash = String(url).includes('#') ? String(url).slice(String(url).indexOf('#')) : ''; };

const win = {
  handlers: {},
  addEventListener: (t, fn) => { (win.handlers[t] ||= []).push(fn); },
  removeEventListener: () => {},
  location, history, document: doc, fetch: fetchStub,
  localStorage: { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = String(v); } },
  ResizeObserver: class { observe() {} disconnect() {} },
  getComputedStyle: () => ({ getPropertyValue: () => '#2a78d6' }),
  innerWidth: 1400, innerHeight: 900,
  setTimeout, clearTimeout, setInterval, clearInterval, console,
  URLSearchParams, Date, Math, JSON, Number, String, Object, Array, Promise, Error, Intl, Set, Map,
  confirm: () => true, alert: () => {}, FormData: class { constructor() { this.m = new Map(); } get(k) { return this.m.get(k) || ''; } },
};
win.window = win;
win.self = win;
win.globalThis = win;

const ctx = vm.createContext(win);
for (const f of ['i18n.js', 'charts.js', 'app.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
}

/* ----------------------------------------------------------------- run --- */
const tick = () => new Promise((r) => setImmediate(r));
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };

(async () => {
  const problems = [];
  const guard = async (name, fn) => {
    try { await fn(); console.log(`✓ ${name}`); }
    catch (e) { problems.push(`${name}: ${e.message}`); console.log(`✗ ${name}: ${e.stack.split('\n').slice(0, 3).join(' | ')}`); }
  };

  await flush(20); // boot()
  await guard('boot renders the dashboard', async () => {
    if (!requests.some((r) => r.includes('/auth/me'))) throw new Error('no /auth/me');
    if (!requests.some((r) => r.includes('/summary'))) throw new Error('dashboard did not load');
    if (get('#login').hidden !== true) throw new Error('login overlay still visible');
    if (get('#app').hidden !== false) throw new Error('app not shown');
  });

  await guard('history: initial entry, no back button', async () => {
    if (historyStack.length !== 1) throw new Error(`stack=${historyStack.length}`);
    if (get('#btn-back').hidden !== true) throw new Error('back button visible at depth 0');
    if (!location.hash.includes('view=dashboard')) throw new Error(`hash=${location.hash}`);
  });

  const tabs = lists.get('.tab');
  const tab = (view) => tabs.find((t) => t.dataset.view === view);
  await guard('tab → calls pushes a step and shows Back', async () => {
    tabs[1].onclick();
    await flush();
    if (historyStack.length !== 2) throw new Error(`stack=${historyStack.length}`);
    if (get('#btn-back').hidden !== false) throw new Error('back button still hidden');
    if (!location.hash.includes('view=calls')) throw new Error(`hash=${location.hash}`);
    if (!requests.some((r) => r.includes('/calls?'))) throw new Error('calls not fetched');
  });

  await guard('Back returns to the dashboard', async () => {
    get('#btn-back').onclick();
    await flush();
    if (!location.hash.includes('view=dashboard')) throw new Error(`hash=${location.hash}`);
    if (get('#btn-back').hidden !== true) throw new Error('back button still shown');
  });

  await guard('drill-down keeps the previous filters on Back', async () => {
    tab('agents').onclick();
    await flush();
    tab('queues').onclick();
    await flush();
    const before = location.hash;
    get('#btn-back').onclick();      // назад на «операторов»
    await flush();
    if (location.hash === before) throw new Error('hash unchanged after back');
    if (!location.hash.includes('view=agents')) throw new Error(`hash=${location.hash}`);
  });

  await guard('страница пропущенных рендерится и фильтрует', async () => {
    tab('missed').onclick();
    await flush();
    if (!requests.some((r) => r.includes('/missed?'))) throw new Error('список не запрошен');
    if (!requests.some((r) => r.includes('/missed/stats'))) throw new Error('статистика не запрошена');
    if (!requests.some((r) => r.includes('callback=no'))) throw new Error('по умолчанию не отфильтровано «без перезвона»');
    if (!location.hash.includes('view=missed')) throw new Error(`hash=${location.hash}`);
  });

  await guard('call card opens as its own history step', async () => {
    tab('calls').onclick();
    await flush();
    const depthBefore = historyStack.length;
    callRow.onclick();               // open the card
    await flush();
    if (historyStack.length !== depthBefore + 1) throw new Error('card did not push a history step');
    if (!history.state || !history.state.modal) throw new Error('history state has no modal marker');
    const card = get('#modal-root').children.slice(-1)[0];
    if (!card) throw new Error('card was not rendered');
    if (!requests.some((r) => r.includes('/call/1.1'))) throw new Error('call detail not fetched');
    if (!requests.some((r) => r.includes('/recording/1.1/info'))) throw new Error('recording info not fetched');

    get('#btn-back').onclick();      // Back closes the card, stays on calls
    await flush();
    if (!card.removed) throw new Error('card still open after Back');
    if (!location.hash.includes('view=calls')) throw new Error(`left the calls view: ${location.hash}`);
    if (historyStack.length !== depthBefore) throw new Error('history not unwound');
  });

  await guard('admin view renders', async () => {
    tab('admin').onclick();
    await flush();
    if (!requests.some((r) => r.includes('/admin/settings/recordings'))) throw new Error('settings not loaded');
    if (!requests.some((r) => r.includes('/admin/queues'))) throw new Error('queue list not loaded');
  });

  console.log('\nrequests:', requests.length, '| history depth:', historyStack.length);
  console.log(problems.length ? `\nFAILED:\n- ${problems.join('\n- ')}` : '\nall checks passed');
  process.exit(problems.length ? 1 : 0);
})();
