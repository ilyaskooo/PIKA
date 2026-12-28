import fs from 'node:fs';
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
const DEFAULT_PUBLIC_APP_URL = 'https://pika-crm-7kfg.onrender.com/';

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildIosMobileConfig(appUrl, iconBase64) {
  const safeUrl = xmlEscape(appUrl);
  const iconBlock = iconBase64
    ? `      <key>Icon</key>\n      <data>\n${iconBase64}\n      </data>\n`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>FullScreen</key>
      <true/>
${iconBlock}      <key>IgnoreManifestScope</key>
      <true/>
      <key>IsRemovable</key>
      <true/>
      <key>Label</key>
      <string>PIKA.CRM</string>
      <key>PayloadDescription</key>
      <string>PIKA.CRM Web App (${safeUrl})</string>
      <key>PayloadDisplayName</key>
      <string>PIKA.CRM</string>
      <key>PayloadIdentifier</key>
      <string>com.pikacrm.app.webclip</string>
      <key>PayloadType</key>
      <string>com.apple.webClip.managed</string>
      <key>PayloadUUID</key>
      <string>4B7D2F5E-8A1C-4E93-B2C0-7A91E4D51001</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
      <key>Precomposed</key>
      <true/>
      <key>URL</key>
      <string>${safeUrl}</string>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>Устанавливает иконку PIKA.CRM на экран Домой iPhone/iPad (полный экран, подключение к ${safeUrl}).</string>
  <key>PayloadDisplayName</key>
  <string>PIKA.CRM</string>
  <key>PayloadIdentifier</key>
  <string>com.pikacrm.app.profile</string>
  <key>PayloadOrganization</key>
  <string>PIKA.CRM</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>4B7D2F5E-8A1C-4E93-B2C0-7A91E4D51000</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`;
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data: blob: https://tile.openstreetmap.org https://*.tile.openstreetmap.org; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' https://fonts.gstatic.com; script-src 'self' https://cdn.jsdelivr.net; worker-src 'self'; manifest-src 'self'; connect-src 'self'; frame-ancestors 'none'",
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
  const publicAppUrl = (process.env.PUBLIC_APP_URL || DEFAULT_PUBLIC_APP_URL).replace(/\/?$/, '/');
  const iconPath = path.join(publicDir, 'icon-192.png');
  const iosIconB64 = fs.existsSync(iconPath)
    ? fs.readFileSync(iconPath).toString('base64').replace(/(.{76})/g, '$1\n')
    : '';
  const iosMobileConfigBody = Buffer.from(buildIosMobileConfig(publicAppUrl, iosIconB64), 'utf8');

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
      if (req.method === 'GET' && url.pathname === '/download/pika-crm-ios.mobileconfig') {
        res.writeHead(200, {
          'Content-Type': 'application/x-apple-aspen-config; charset=utf-8',
          'Content-Disposition': 'attachment; filename="PIKA-CRM-iOS.mobileconfig"',
          'Cache-Control': 'no-cache, must-revalidate',
          'Content-Length': iosMobileConfigBody.length,
        });
        res.end(iosMobileConfigBody);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/download/app-info') {
        const body = JSON.stringify({
          ok: true,
          app_url: publicAppUrl,
          ios_profile_url: '/download/pika-crm-ios.mobileconfig',
          manifest_url: '/manifest.webmanifest',
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(body);
        return;
      }
      if (url.pathname === '/sw.js') {
        res.setHeader('Service-Worker-Allowed', '/');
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
