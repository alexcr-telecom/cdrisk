'use strict';
/**
 * cdrisk — Asterisk CDR / CEL web statistics.
 *
 * Reporting is served from the `cdr_calls` summary table (bin/etl.js); call
 * recordings are streamed from disk under the permission model in lib/auth.js.
 */
const path = require('path');
const express = require('express');
const { config, getPool } = require('./lib/db');
const auth = require('./lib/auth');
const api = require('./lib/api');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '256kb' }));
app.use(auth.attachUser);

const base = (config.http.basePath || '').replace(/\/$/, '');
const mount = (p, handler) => {
  app.use(p, handler);
  if (base) app.use(base + p, handler);
};

mount('/api', api);
mount('/', express.static(path.join(__dirname, 'public'), {
  index: 'index.html',
  maxAge: '5m',
  setHeaders: (res, file) => {
    if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));

app.use((req, res) => res.status(404).json({ error: 'not found', path: req.path }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[cdrisk]', req.method, req.originalUrl, '-', err.stack || err.message);
  res.status(500).json({ error: 'internal error', detail: err.sqlMessage || err.message });
});

/* ---------------------------------------------------------------- startup */

async function start() {
  await auth.ensureSchema();
  const generated = await auth.bootstrapAdmin();
  if (generated) {
    console.log(`[cdrisk] created the first account — username "admin", password "${generated}" ` +
                '(also written to .initial-admin-password; change it after signing in)');
  }
  const server = app.listen(config.http.port, config.http.host, async () => {
    try {
      const [[row]] = await getPool().query('SELECT COUNT(*) n FROM cdr_calls');
      console.log(`[cdrisk] listening on http://${config.http.host}:${config.http.port}${base || '/'} — ${row.n} calls indexed`);
    } catch (e) {
      console.error(`[cdrisk] listening, but the database is not ready: ${e.message}`);
    }
  });

  const shutdown = () => {
    server.close(() => getPool().end().then(() => process.exit(0), () => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start().catch((e) => {
  console.error('[cdrisk] startup failed:', e.message);
  process.exit(1);
});
