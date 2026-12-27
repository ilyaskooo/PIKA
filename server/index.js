import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiHandler } from './api.js';
import { openDatabase } from './db.js';
import { loadOrCreatePinKey } from './security.js';
import { seedIfEmpty } from './seed.js';
import { serveStatic } from './static.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data: blob: https://tile.openstreetmap.org https://*.tile.openstreetmap.org; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' https://fonts.gstatic.com; script-src 'self' https://cdn.jsdelivr.net; connect-src 'self'; frame-ancestors 'none'",
};

export function createApp(options = {}) {
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(root, 'data');
  const shouldSeed = options.seed !== false;
  const { db, dbPath, uploadsDir } = openDatabase(dataDir);
  const pinKey = loadOrCreatePinKey(dataDir);
  if (shouldSeed) {
    seedIfEmpty(db, { pinKey, uploadsDir });
  }
  const handleApi = createApiHandler({ db, uploadsDir, pinKey });

  const server = http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
      res.setHeader(k, v);
    }
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url.pathname, url.searchParams);
        return;
      }
      serveStatic(publicDir, url.pathname, res);
    } catch (err) {
      console.error('[PIKA.CRM Server Error]', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'INTERNAL_ERROR' }));
      }
    }
  });

  const close = () => new Promise((resolve) => {
    server.close(() => {
      try { db.close(); } catch { /* ignore */ }
      resolve();
    });
  });

  return { server, db, dbPath, uploadsDir, close };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const app = createApp();
  app.server.listen(port, host, () => {
    console.log(`PIKA.CRM listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  });
  process.on('SIGINT', async () => { await app.close(); process.exit(0); });
  process.on('SIGTERM', async () => { await app.close(); process.exit(0); });
}
