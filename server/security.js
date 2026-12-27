import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SESSION_COOKIE_NAME = 'pika_session';
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const MAX_LOGIN_FAILURES = 5;
export const LOCKOUT_MS = 15 * 60 * 1000;
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB

/**
 * Load or create server-side AES-256-GCM key for self-only PIN reveal in user's own profile.
 * Never exposed to any client; login verification always uses salted scrypt pin_hash.
 */
export function loadOrCreatePinKey(dataDir) {
  if (process.env.PIN_SECRET_KEY && String(process.env.PIN_SECRET_KEY).trim().length >= 16) {
    return createHash('sha256').update(String(process.env.PIN_SECRET_KEY)).digest();
  }
  const keyPath = path.join(dataDir, '.pin.key');
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(raw)) {
      return Buffer.from(raw, 'hex');
    }
  }
  const key = randomBytes(32);
  fs.writeFileSync(keyPath, key.toString('hex'), { mode: 0o600 });
  return key;
}

export function encryptPin(plain, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `aesgcm$${iv.toString('hex')}$${tag.toString('hex')}$${enc.toString('hex')}`;
}

export function decryptPin(stored, key) {
  if (!stored || !key || typeof stored !== 'string') return null;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'aesgcm') return null;
  try {
    const iv = Buffer.from(parts[1], 'hex');
    const tag = Buffer.from(parts[2], 'hex');
    const data = Buffer.from(parts[3], 'hex');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function generateNumericPin() {
  return String(randomInt(100000, 1000000));
}

export function hashSecret(plain) {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(String(plain), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifySecret(plain, stored) {
  if (!plain || !stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const actual = scryptSync(String(plain), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export function generateSessionToken() {
  return randomBytes(32).toString('base64url');
}

export function generateInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return `PK-${out.slice(0, 4)}-${out.slice(4, 8)}`;
}

export function normalizeInviteCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function normalizePhone(raw) {
  const cleaned = String(raw || '').replace(/[^\d+]/g, '');
  const digits = cleaned.replace(/\+/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return `+${digits}`;
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function buildSessionCookie(token, maxAgeSec, isSecure = false) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isSecure) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearSessionCookie(isSecure = false) {
  return buildSessionCookie('', 0, isSecure);
}

/**
 * Validate uploaded image strictly by magic bytes (no SVG, no executable content).
 */
export function detectImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.length > MAX_UPLOAD_BYTES) return { error: 'FILE_TOO_LARGE' };
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

export function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function sanitizeUser(userRow, venueIds = [], employeeRow = null) {
  if (!userRow) return null;
  const permissions = safeJsonParse(userRow.permissions_json, []);
  return {
    id: userRow.id,
    employee_id: userRow.employee_id || null,
    employee_code: employeeRow ? employeeRow.employee_code : null,
    phone: userRow.phone,
    display_name: userRow.display_name,
    role: userRow.role,
    permissions: Array.isArray(permissions) ? permissions : [],
    venue_ids: venueIds,
    locale: userRow.locale === 'az' ? 'az' : 'ru',
    active: Boolean(userRow.active),
    photo_file_id: employeeRow ? employeeRow.photo_file_id || null : null,
    last_login_at: userRow.last_login_at || null,
  };
}
