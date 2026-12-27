import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAiPublicStatus, runAiTask, saveAiConfig } from './ai.js';
import { geocodeAddress, parseCoordPair } from './geocoder.js';
import { withTransaction, writeAudit } from './db.js';
import {
  ValidationError,
  parseNonNegativeInt,
  parseNormToDecigrams,
  parsePositiveInt,
  parsePriceToQepik,
} from './money.js';
import {
  ASSIGNABLE_PERMISSIONS,
  HttpError,
  ROLES,
  effectivePerms,
  hasPerm,
  hasVenueScope,
  isScopedManagerRole,
  requireAuth,
  requirePerm,
} from './rbac.js';
import {
  LOCKOUT_MS,
  MAX_LOGIN_FAILURES,
  MAX_UPLOAD_BYTES,
  SESSION_TTL_MS,
  buildClearSessionCookie,
  buildSessionCookie,
  decryptPin,
  detectImageType,
  encryptPin,
  generateInviteCode,
  generateNumericPin,
  generateSessionToken,
  hashSecret,
  hashToken,
  normalizeInviteCode,
  normalizePhone,
  parseCookies,
  safeJsonParse,
  sanitizeUser,
  verifySecret,
} from './security.js';
import {
  DEFAULT_TIMEZONE,
  buildShiftInterval,
  intervalsOverlap,
  isValidDateStr,
  isValidTimeStr,
  isValidTimezone,
  monthRange,
  nowIso,
  todayInTz,
  weekRange,
} from './time.js';

const JSON_BODY_LIMIT = 1024 * 1024;
const RAW_BODY_LIMIT = MAX_UPLOAD_BYTES + 64 * 1024;

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function readRawBody(req, limit = JSON_BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readRawBody(req, JSON_BODY_LIMIT);
  if (buf.length === 0) return {};
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'INVALID_JSON', 'JSON object expected');
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'INVALID_JSON', 'Malformed JSON');
  }
}

function isSecureRequest(req) {
  if (process.env.FORCE_SECURE_COOKIE === '1') return true;
  if (process.env.TRUST_PROXY === '1') {
    const proto = req.headers['x-forwarded-proto'];
    if (typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https') return true;
  }
  return Boolean(req.socket && req.socket.encrypted);
}

function loadUserContext(db, userId) {
  const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!userRow || !userRow.active) return null;
  const scopeRows = db.prepare('SELECT venue_id FROM user_venue_scopes WHERE user_id = ?').all(userId);
  const venueIds = scopeRows.map((r) => r.venue_id);
  const empRow = userRow.employee_id
    ? db.prepare('SELECT * FROM employees WHERE id = ?').get(userRow.employee_id)
    : null;
  return {
    row: userRow,
    emp: empRow,
    user: sanitizeUser(userRow, venueIds, empRow),
  };
}

function getSessionUser(db, req) {
  let token = null;
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.pika_session) {
    token = cookies.pika_session;
  } else if (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')) {
    token = req.headers.authorization.slice(7).trim();
  }
  if (!token) return null;
  const tokenHash = hashToken(token);
  const sess = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash);
  if (!sess) return null;
  if (Date.parse(sess.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  const ctx = loadUserContext(db, sess.user_id);
  if (!ctx) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  return { ...ctx, tokenHash };
}

function createSession(db, userId, req) {
  const token = generateSessionToken();
  const tokenHash = hashToken(token);
  const ts = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const ua = String(req.headers['user-agent'] || '').slice(0, 200);
  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at, user_agent)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(tokenHash, userId, expiresAt, ts, ts, ua);
  return { token, expiresAt };
}

function audit(db, user, opts) {
  writeAudit(db, {
    id: `aud-${randomUUID()}`,
    actorUserId: user ? user.id : null,
    actorName: user ? user.display_name : (opts.actorName || 'anonymous'),
    actorRole: user ? user.role : (opts.actorRole || 'anonymous'),
    actionType: opts.actionType,
    venueId: opts.venueId || null,
    entityType: opts.entityType,
    entityId: opts.entityId,
    oldValue: opts.oldValue,
    newValue: opts.newValue,
    reason: opts.reason || '',
    decision: opts.decision || '',
    refEventId: opts.refEventId || null,
  });
}

function isAssignedToVenue(db, employeeId, venueId) {
  if (!employeeId || !venueId) return false;
  const r = db.prepare(`
    SELECT 1 FROM shift_assignments sa
    JOIN shifts s ON s.id = sa.shift_id
    WHERE sa.employee_id = ? AND sa.venue_id = ? AND s.status IN ('planned','open','awaiting_final_report','submitted_for_review','needs_correction')
    LIMIT 1
  `).get(employeeId, venueId);
  return Boolean(r);
}

function isAssignedToShift(db, employeeId, shiftId) {
  if (!employeeId || !shiftId) return false;
  const r = db.prepare('SELECT 1 FROM shift_assignments WHERE employee_id = ? AND shift_id = ? LIMIT 1').get(employeeId, shiftId);
  return Boolean(r);
}

function canOpenVenue(db, user, venueId) {
  requireAuth(user);
  if (hasVenueScope(user, venueId) && (hasPerm(user, 'venues:read') || hasPerm(user, 'techcards:read') || hasPerm(user, 'analytics:read'))) {
    return true;
  }
  if (user.employee_id && isAssignedToVenue(db, user.employee_id, venueId)) {
    return true;
  }
  return false;
}

function requireVenueOpen(db, user, venueId) {
  if (!canOpenVenue(db, user, venueId)) {
    throw new HttpError(403, 'OUT_OF_SCOPE', 'Venue is outside your access scope');
  }
}

function resolvePeriod(query, tz = DEFAULT_TIMEZONE) {
  const mode = query.get('period') || 'week';
  const anchor = isValidDateStr(query.get('date')) ? query.get('date') : todayInTz(tz);
  if (mode === 'day') return { mode: 'day', from: anchor, to: anchor };
  if (mode === 'month') return { mode: 'month', ...monthRange(anchor) };
  if (mode === 'custom') {
    const f = query.get('from');
    const t = query.get('to');
    if (isValidDateStr(f) && isValidDateStr(t) && f <= t) {
      return { mode: 'custom', from: f, to: t };
    }
    throw new ValidationError('INVALID_PERIOD', 'Valid from and to dates (YYYY-MM-DD) required');
  }
  return { mode: 'week', ...weekRange(anchor) };
}

function getLatestTechcardSettings(db, venueId) {
  return db.prepare(`
    SELECT
      tp.id AS position_id,
      tp.code,
      tp.group_id,
      tp.name_ru AS base_name_ru,
      tp.name_az AS base_name_az,
      tp.image_file_id AS base_image_file_id,
      tp.active AS position_active,
      ag.name_ru AS group_name_ru,
      ag.name_az AS group_name_az,
      ag.color_hex AS group_color,
      vts.id AS settings_version_id,
      vts.version_no,
      vts.is_active,
      vts.price_qepik,
      vts.norm_dg,
      vts.currency,
      vts.local_name_ru,
      vts.local_name_az,
      vts.local_image_file_id,
      vts.effective_from,
      vts.created_by AS version_created_by,
      vts.created_at AS version_created_at
    FROM techcard_positions tp
    JOIN accounting_groups ag ON ag.id = tp.group_id
    LEFT JOIN venue_techcard_settings vts ON vts.id = (
      SELECT s2.id FROM venue_techcard_settings s2
      WHERE s2.venue_id = ? AND s2.position_id = tp.id
      ORDER BY s2.version_no DESC
      LIMIT 1
    )
    ORDER BY ag.sort_order ASC, tp.created_at ASC
  `).all(venueId).map((r) => ({
    position_id: r.position_id,
    code: r.code,
    group_id: r.group_id,
    group_name_ru: r.group_name_ru,
    group_name_az: r.group_name_az,
    group_color: r.group_color,
    name_ru: r.local_name_ru || r.base_name_ru,
    name_az: r.local_name_az || r.base_name_az,
    image_file_id: r.local_image_file_id || r.base_image_file_id || null,
    position_active: Boolean(r.position_active),
    configured: Boolean(r.settings_version_id),
    settings_version_id: r.settings_version_id || null,
    version_no: r.version_no || 0,
    is_active: r.settings_version_id ? Boolean(r.is_active) : false,
    price_qepik: r.price_qepik === null || r.price_qepik === undefined ? null : Number(r.price_qepik),
    norm_dg: r.norm_dg === null || r.norm_dg === undefined ? 200 : Number(r.norm_dg),
    currency: r.currency || 'AZN',
    effective_from: r.effective_from || null,
  }));
}

function getLatestSingleSetting(db, venueId, positionId) {
  return db.prepare(`
    SELECT vts.*, tp.group_id, tp.name_ru AS base_name_ru, tp.name_az AS base_name_az, tp.active AS position_active
    FROM venue_techcard_settings vts
    JOIN techcard_positions tp ON tp.id = vts.position_id
    WHERE vts.venue_id = ? AND vts.position_id = ?
    ORDER BY vts.version_no DESC
    LIMIT 1
  `).get(venueId, positionId);
}

function getSettingValue(db, key, fallback) {
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key);
  return row ? safeJsonParse(row.value_json, fallback) : fallback;
}

function checkShiftOverlapForEmployee(db, employeeId, startIso, endIso, excludeShiftId = null) {
  const rows = db.prepare(`
    SELECT s.id, s.venue_id, s.operational_date, s.shift_label, s.planned_start_at, s.planned_end_at, v.name AS venue_name
    FROM shift_assignments sa
    JOIN shifts s ON s.id = sa.shift_id
    JOIN venues v ON v.id = s.venue_id
    WHERE sa.employee_id = ? AND s.status != 'closed'
  `).all(employeeId);
  return rows.filter((r) => r.id !== excludeShiftId && intervalsOverlap(startIso, endIso, r.planned_start_at, r.planned_end_at));
}

function checkIdempotency(db, key, userId, endpoint) {
  if (!key) return null;
  const row = db.prepare('SELECT * FROM idempotency_keys WHERE key = ?').get(key);
  if (!row) return null;
  if (row.user_id !== userId || row.endpoint !== endpoint) {
    throw new HttpError(409, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency key already used for another operation');
  }
  return { statusCode: row.status_code, data: safeJsonParse(row.response_json, {}) };
}

function saveIdempotency(db, key, userId, endpoint, statusCode, data) {
  if (!key) return;
  db.prepare(`
    INSERT INTO idempotency_keys (key, user_id, endpoint, response_json, status_code, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(key, userId, endpoint, JSON.stringify(data), statusCode, nowIso());
}

function computeAnalytics(db, venueIds, fromDate, toDate, employeeOnlyId = null) {
  const groups = db.prepare('SELECT id, name_ru, name_az, color_hex FROM accounting_groups ORDER BY sort_order ASC').all();
  if (!venueIds.length) {
    return {
      period: { from: fromDate, to: toDate },
      totals: { count: 0, revenue_qepik: 0, consumption_dg: 0, pending_cancellations: 0 },
      by_group: groups.map((g) => ({ ...g, count: 0, revenue_qepik: 0, consumption_dg: 0 })),
      by_venue: [],
      by_employee: [],
      by_day: [],
      disclaimer_code: 'MANUAL_TARIFF_ESTIMATE',
    };
  }
  const ph = venueIds.map(() => '?').join(',');
  const params = [...venueIds, fromDate, toDate];
  let empClause = '';
  if (employeeOnlyId) {
    empClause = ' AND hr.employee_id = ?';
    params.push(employeeOnlyId);
  }

  const totalRow = db.prepare(`
    SELECT
      COALESCE(SUM(hr.active_qty), 0) AS cnt,
      COALESCE(SUM(hr.active_qty * hr.unit_price_qepik), 0) AS rev,
      COALESCE(SUM(hr.active_qty * hr.unit_norm_dg), 0) AS cons
    FROM hookah_records hr
    WHERE hr.venue_id IN (${ph}) AND hr.operational_date BETWEEN ? AND ?${empClause}
  `).get(...params);

  const pendingRow = db.prepare(`
    SELECT COUNT(*) AS cnt FROM cancellation_requests cr
    WHERE cr.status = 'pending' AND cr.venue_id IN (${ph})
  `).get(...venueIds);

  const groupRows = db.prepare(`
    SELECT
      hr.group_id_snapshot AS group_id,
      COALESCE(SUM(hr.active_qty), 0) AS cnt,
      COALESCE(SUM(hr.active_qty * hr.unit_price_qepik), 0) AS rev,
      COALESCE(SUM(hr.active_qty * hr.unit_norm_dg), 0) AS cons
    FROM hookah_records hr
    WHERE hr.venue_id IN (${ph}) AND hr.operational_date BETWEEN ? AND ?${empClause}
    GROUP BY hr.group_id_snapshot
  `).all(...params);
  const gMap = new Map(groupRows.map((r) => [r.group_id, r]));

  const venueRows = db.prepare(`
    SELECT
      v.id AS venue_id,
      v.name AS venue_name,
      COALESCE(SUM(hr.active_qty), 0) AS cnt,
      COALESCE(SUM(hr.active_qty * hr.unit_price_qepik), 0) AS rev,
      COALESCE(SUM(hr.active_qty * hr.unit_norm_dg), 0) AS cons
    FROM venues v
    LEFT JOIN hookah_records hr
      ON hr.venue_id = v.id AND hr.operational_date BETWEEN ? AND ?${empClause}
    WHERE v.id IN (${ph})
    GROUP BY v.id, v.name
    ORDER BY rev DESC, v.name ASC
  `).all(fromDate, toDate, ...(employeeOnlyId ? [employeeOnlyId] : []), ...venueIds);

  const pendingByVenue = db.prepare(`
    SELECT venue_id, COUNT(*) AS cnt FROM cancellation_requests
    WHERE status = 'pending' AND venue_id IN (${ph})
    GROUP BY venue_id
  `).all(...venueIds);
  const pMap = new Map(pendingByVenue.map((r) => [r.venue_id, Number(r.cnt)]));

  const empRows = db.prepare(`
    SELECT
      e.id AS employee_id,
      e.first_name || ' ' || e.last_name AS employee_name,
      e.photo_file_id,
      SUM(hr.active_qty) AS cnt,
      SUM(hr.active_qty * hr.unit_price_qepik) AS rev,
      SUM(hr.active_qty * hr.unit_norm_dg) AS cons
    FROM hookah_records hr
    JOIN employees e ON e.id = hr.employee_id
    WHERE hr.venue_id IN (${ph}) AND hr.operational_date BETWEEN ? AND ?${empClause}
    GROUP BY e.id, e.first_name, e.last_name, e.photo_file_id
    HAVING SUM(hr.active_qty) > 0
    ORDER BY cnt DESC, employee_name ASC
  `).all(...params);

  const dayRows = db.prepare(`
    SELECT
      hr.operational_date AS date,
      SUM(hr.active_qty) AS cnt,
      SUM(hr.active_qty * hr.unit_price_qepik) AS rev,
      SUM(hr.active_qty * hr.unit_norm_dg) AS cons,
      SUM(CASE WHEN hr.group_id_snapshot = 'classic' THEN hr.active_qty ELSE 0 END) AS classic_cnt,
      SUM(CASE WHEN hr.group_id_snapshot = 'premium' THEN hr.active_qty ELSE 0 END) AS premium_cnt,
      SUM(CASE WHEN hr.group_id_snapshot = 'lady_hookah' THEN hr.active_qty ELSE 0 END) AS lady_cnt
    FROM hookah_records hr
    WHERE hr.venue_id IN (${ph}) AND hr.operational_date BETWEEN ? AND ?${empClause}
    GROUP BY hr.operational_date
    ORDER BY hr.operational_date ASC
  `).all(...params);

  const venueMixRows = db.prepare(`
    SELECT
      hr.venue_id,
      hr.group_id_snapshot AS group_id,
      SUM(hr.active_qty) AS cnt
    FROM hookah_records hr
    WHERE hr.venue_id IN (${ph}) AND hr.operational_date BETWEEN ? AND ?${empClause}
    GROUP BY hr.venue_id, hr.group_id_snapshot
  `).all(...params);
  const vMixMap = new Map();
  for (const r of venueMixRows) {
    if (!vMixMap.has(r.venue_id)) vMixMap.set(r.venue_id, { classic: 0, premium: 0, lady_hookah: 0 });
    vMixMap.get(r.venue_id)[r.group_id] = Number(r.cnt || 0);
  }

  // Weekday breakdown (Mon=0..Sun=6)
  const wdAcc = Array.from({ length: 7 }, (_, i) => ({ dow: i, count: 0, revenue_qepik: 0, days: 0 }));
  for (const d of dayRows) {
    const [yy, mm, dd] = d.date.split('-').map(Number);
    const dow = (new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay() + 6) % 7;
    wdAcc[dow].count += Number(d.cnt || 0);
    wdAcc[dow].revenue_qepik += Number(d.rev || 0);
    wdAcc[dow].days += 1;
  }

  return {
    period: { from: fromDate, to: toDate },
    totals: {
      count: Number(totalRow.cnt || 0),
      revenue_qepik: Number(totalRow.rev || 0),
      consumption_dg: Number(totalRow.cons || 0),
      pending_cancellations: Number(pendingRow.cnt || 0),
      avg_price_qepik: Number(totalRow.cnt || 0) > 0 ? Math.round(Number(totalRow.rev || 0) / Number(totalRow.cnt || 0)) : 0,
    },
    by_group: groups.map((g) => {
      const m = gMap.get(g.id);
      return {
        ...g,
        count: m ? Number(m.cnt) : 0,
        revenue_qepik: m ? Number(m.rev) : 0,
        consumption_dg: m ? Number(m.cons) : 0,
      };
    }),
    by_venue: venueRows.map((v) => {
      const cnt = Number(v.cnt || 0);
      const rev = Number(v.rev || 0);
      const mix = vMixMap.get(v.venue_id) || { classic: 0, premium: 0, lady_hookah: 0 };
      return {
        venue_id: v.venue_id,
        venue_name: v.venue_name,
        count: cnt,
        revenue_qepik: rev,
        consumption_dg: Number(v.cons || 0),
        avg_price_qepik: cnt > 0 ? Math.round(rev / cnt) : 0,
        group_mix: mix,
        pending_cancellations: pMap.get(v.venue_id) || 0,
      };
    }),
    by_employee: empRows.map((e) => ({
      employee_id: e.employee_id,
      employee_name: e.employee_name,
      photo_file_id: e.photo_file_id || null,
      count: Number(e.cnt || 0),
      revenue_qepik: Number(e.rev || 0),
      consumption_dg: Number(e.cons || 0),
    })),
    by_day: dayRows.map((d) => ({
      date: d.date,
      count: Number(d.cnt || 0),
      revenue_qepik: Number(d.rev || 0),
      consumption_dg: Number(d.cons || 0),
      classic_cnt: Number(d.classic_cnt || 0),
      premium_cnt: Number(d.premium_cnt || 0),
      lady_cnt: Number(d.lady_cnt || 0),
    })),
    by_weekday: wdAcc.map((w) => ({
      dow: w.dow,
      count: w.count,
      avg_count: w.days > 0 ? Math.round(w.count / w.days) : 0,
      revenue_qepik: w.revenue_qepik,
      days: w.days,
    })),
    disclaimer_code: 'MANUAL_TARIFF_ESTIMATE',
  };
}

function getAccessibleVenueIds(db, user) {
  if (!user || !user.active) return [];
  if (user.role === 'owner') {
    return db.prepare('SELECT id FROM venues WHERE status = ?').all('active').map((r) => r.id);
  }
  if (isScopedManagerRole(user)) {
    if (!user.venue_ids.length) return [];
    const ph = user.venue_ids.map(() => '?').join(',');
    return db.prepare(`SELECT id FROM venues WHERE status = 'active' AND id IN (${ph})`).all(...user.venue_ids).map((r) => r.id);
  }
  if (user.employee_id) {
    return db.prepare(`
      SELECT DISTINCT v.id FROM venues v
      JOIN shift_assignments sa ON sa.venue_id = v.id
      WHERE sa.employee_id = ? AND v.status = 'active'
    `).all(user.employee_id).map((r) => r.id);
  }
  return [];
}

function getVenueLprs(db, venueId) {
  return db.prepare(`
    SELECT u.id, u.display_name, u.employee_id
    FROM user_venue_scopes uvs
    JOIN users u ON u.id = uvs.user_id
    WHERE uvs.venue_id = ? AND u.role = 'lpr' AND u.active = 1
    ORDER BY u.display_name ASC
  `).all(venueId);
}

export function createApiHandler({ db, uploadsDir, pinKey }) {
  return async function handleApi(req, res, pathname, query) {
    const method = req.method || 'GET';
    const sessionCtx = getSessionUser(db, req);
    const user = sessionCtx ? sessionCtx.user : null;
    const isSecure = isSecureRequest(req);

    const match = (pattern) => {
      const m = pathname.match(pattern);
      return m ? m.slice(1).map((x) => decodeURIComponent(x)) : null;
    };

    try {
      // --- HEALTH ---
      if (method === 'GET' && pathname === '/api/health') {
        const vCount = db.prepare("SELECT COUNT(*) AS c FROM venues WHERE status='active'").get().c;
        return sendJson(res, 200, { ok: true, status: 'up', uptime: Math.round(process.uptime()), venues: vCount });
      }

      // --- AUTH ---
      if (method === 'GET' && pathname === '/api/auth/me') {
        if (!user) return sendJson(res, 200, { authenticated: false, user: null });
        const pendingCount = (() => {
          let c = 0;
          if (hasPerm(user, 'cancellations:decide')) {
            const vids = getAccessibleVenueIds(db, user);
            if (vids.length) {
              const ph = vids.map(() => '?').join(',');
              c += Number(db.prepare(`SELECT COUNT(*) AS c FROM cancellation_requests WHERE status='pending' AND venue_id IN (${ph})`).get(...vids).c);
            }
          }
          if (hasPerm(user, 'candidates:decide')) {
            c += Number(db.prepare("SELECT COUNT(*) AS c FROM candidate_applications WHERE status='pending'").get().c);
          }
          if (hasPerm(user, 'lpr:approve')) {
            c += Number(db.prepare("SELECT COUNT(*) AS c FROM lpr_requests WHERE status='pending'").get().c);
          }
          if (hasPerm(user, 'transfers:decide') || hasPerm(user, 'transfers:escalate')) {
            const vids = getAccessibleVenueIds(db, user);
            if (vids.length) {
              const ph = vids.map(() => '?').join(',');
              c += Number(db.prepare(`SELECT COUNT(*) AS c FROM transfer_requests WHERE status='pending' AND (source_venue_id IN (${ph}) OR target_venue_id IN (${ph}))`).get(...vids, ...vids).c);
            }
          }
          return c;
        })();
        return sendJson(res, 200, {
          authenticated: true,
          user,
          permissions: Array.from(effectivePerms(user)),
          pending_count: pendingCount,
          server_today: todayInTz(DEFAULT_TIMEZONE),
          timezone: DEFAULT_TIMEZONE,
        });
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJson(req);
        const phone = normalizePhone(body.phone);
        const pin = String(body.pin || '').trim();
        if (!phone || !pin) {
          throw new HttpError(400, 'INVALID_CREDENTIALS', 'Phone and PIN are required');
        }
        const row = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
        if (!row || !row.active) {
          // Spend similar time to avoid obvious enumeration timing differences.
          verifySecret(pin, 'scrypt$00000000000000000000000000000000$' + '0'.repeat(128));
          throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid phone or PIN');
        }
        if (row.locked_until && Date.parse(row.locked_until) > Date.now()) {
          throw new HttpError(429, 'ACCOUNT_LOCKED', 'Too many failed attempts; try again later', {
            locked_until: row.locked_until,
          });
        }
        const ok = verifySecret(pin, row.pin_hash);
        const ts = nowIso();
        if (!ok) {
          const fails = Number(row.failed_attempts || 0) + 1;
          const lockedUntil = fails >= MAX_LOGIN_FAILURES ? new Date(Date.now() + LOCKOUT_MS).toISOString() : null;
          db.prepare('UPDATE users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?')
            .run(fails, lockedUntil, ts, row.id);
          audit(db, null, {
            actorName: row.display_name,
            actorRole: row.role,
            actionType: 'auth.login_failed',
            entityType: 'user',
            entityId: row.id,
            reason: lockedUntil ? 'locked_after_failures' : 'wrong_pin',
          });
          if (lockedUntil) {
            throw new HttpError(429, 'ACCOUNT_LOCKED', 'Account temporarily locked', { locked_until: lockedUntil });
          }
          throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid phone or PIN');
        }

        const { token } = createSession(db, row.id, req);
        db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ?, updated_at = ? WHERE id = ?')
          .run(ts, ts, row.id);
        const ctx = loadUserContext(db, row.id);
        audit(db, ctx.user, {
          actionType: 'auth.login_success',
          entityType: 'user',
          entityId: row.id,
        });
        return sendJson(
          res,
          200,
          { ok: true, user: ctx.user },
          { 'Set-Cookie': buildSessionCookie(token, Math.floor(SESSION_TTL_MS / 1000), isSecure) },
        );
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        if (sessionCtx) {
          db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sessionCtx.tokenHash);
          audit(db, user, { actionType: 'auth.logout', entityType: 'user', entityId: user.id });
        }
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie(isSecure) });
      }

      // Direct registration ("Регистрация") — private internal CRM override by product owner:
      // creates active profile with minimal 'master' role, prevents duplicate phones,
      // issues a unique 6-digit PIN (hashed in pin_hash + AES-256-GCM encrypted in pin_enc for self-only viewing),
      // and signs the user straight in!
      if (method === 'POST' && pathname === '/api/auth/register') {
        const body = await readJson(req);
        const firstName = String(body.first_name || '').trim();
        const lastName = String(body.last_name || '').trim();
        const phone = normalizePhone(body.phone);
        const residence = String(body.residence || '').trim();
        if (firstName.length < 2 || lastName.length < 2) {
          throw new ValidationError('INVALID_NAME', 'First and last name required');
        }
        if (!phone) throw new ValidationError('INVALID_PHONE', 'Valid phone number required');
        if (residence.length < 2) throw new ValidationError('INVALID_RESIDENCE', 'Residence is required');

        const issuedPin = generateNumericPin();
        const created = withTransaction(db, () => {
          const dupEmp = db.prepare('SELECT id FROM employees WHERE phone = ?').get(phone);
          const dupUser = db.prepare('SELECT id FROM users WHERE phone = ?').get(phone);
          if (dupEmp || dupUser) {
            throw new HttpError(409, 'EMPLOYEE_EXISTS', 'Account or employee with this phone already exists');
          }
          const empId = `emp-${randomUUID()}`;
          const seq = Number(db.prepare('SELECT COUNT(*) AS c FROM employees').get().c) + 1;
          const empCode = `PK-${String(seq).padStart(4, '0')}`;
          const userId = `user-${randomUUID()}`;
          const ts = nowIso();
          db.prepare(`
            INSERT INTO employees (id, employee_code, first_name, last_name, phone, residence, position_title, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'Кальянный мастер', 'active', ?, ?)
          `).run(empId, empCode, firstName.slice(0, 60), lastName.slice(0, 60), phone, residence.slice(0, 140), ts, ts);
          db.prepare(`
            INSERT INTO users (id, employee_id, phone, display_name, role, permissions_json, pin_hash, pin_enc, locale, active, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'master', '[]', ?, ?, 'ru', 1, ?, ?)
          `).run(
            userId,
            empId,
            phone,
            `${firstName} ${lastName}`.trim().slice(0, 120),
            hashSecret(issuedPin),
            pinKey ? encryptPin(issuedPin, pinKey) : null,
            ts,
            ts,
          );
          audit(db, null, {
            actorName: `${firstName} ${lastName}`.trim(),
            actorRole: 'master',
            actionType: 'auth.registered',
            entityType: 'employee',
            entityId: empId,
            newValue: { employee_code: empCode, role: 'master', residence },
          });
          return { userId, empId, empCode };
        });

        const { token } = createSession(db, created.userId, req);
        const ctx = loadUserContext(db, created.userId);
        return sendJson(
          res,
          201,
          { ok: true, user: ctx.user, employee_code: created.empCode, issued_pin: issuedPin },
          { 'Set-Cookie': buildSessionCookie(token, Math.floor(SESSION_TTL_MS / 1000), isSecure) },
        );
      }

      // Candidate registration ("Хочу вступить в команду") — NO CRM access until approved!
      if (method === 'POST' && pathname === '/api/auth/candidate') {
        const body = await readJson(req);
        const firstName = String(body.first_name || '').trim();
        const lastName = String(body.last_name || '').trim();
        const phone = normalizePhone(body.phone);
        const residence = String(body.residence || '').trim();
        const note = String(body.note || '').trim().slice(0, 500);
        if (firstName.length < 2 || lastName.length < 2) {
          throw new ValidationError('INVALID_NAME', 'First and last name required');
        }
        if (!phone) throw new ValidationError('INVALID_PHONE', 'Valid phone number required');
        if (residence.length < 2) throw new ValidationError('INVALID_RESIDENCE', 'Residence is required');

        const existingEmp = db.prepare('SELECT id FROM employees WHERE phone = ?').get(phone);
        if (existingEmp) {
          throw new HttpError(409, 'EMPLOYEE_EXISTS', 'An employee with this phone already exists. Use existing staff activation.');
        }
        const existingPending = db.prepare("SELECT id FROM candidate_applications WHERE phone = ? AND status = 'pending'").get(phone);
        if (existingPending) {
          throw new HttpError(409, 'APPLICATION_PENDING', 'A pending application for this phone already exists');
        }

        const id = `cand-${randomUUID()}`;
        const ts = nowIso();
        db.prepare(`
          INSERT INTO candidate_applications (id, first_name, last_name, phone, residence, note, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
        `).run(id, firstName.slice(0, 60), lastName.slice(0, 60), phone, residence.slice(0, 140), note, ts);
        audit(db, null, {
          actorName: `${firstName} ${lastName}`,
          actorRole: 'candidate',
          actionType: 'candidate.submitted',
          entityType: 'candidate_application',
          entityId: id,
          newValue: { phone, residence },
        });
        return sendJson(res, 201, { ok: true, id, status: 'pending' });
      }

      // Existing staff account claim ("Я уже сотрудник" -> link without creating duplicate!)
      if (method === 'POST' && pathname === '/api/auth/claim') {
        const body = await readJson(req);
        const phone = normalizePhone(body.phone);
        const inviteRaw = normalizeInviteCode(body.invite_code);
        const newPin = String(body.new_pin || '').trim();
        if (!phone || !inviteRaw) {
          throw new HttpError(400, 'INVALID_CLAIM', 'Phone and invite code required');
        }
        if (!/^\d{4,8}$/.test(newPin)) {
          throw new ValidationError('INVALID_PIN_FORMAT', 'PIN must be 4 to 8 digits');
        }

        const result = withTransaction(db, () => {
          const emp = db.prepare('SELECT * FROM employees WHERE phone = ? AND status = ?').get(phone, 'active');
          if (!emp) {
            throw new HttpError(404, 'EMPLOYEE_NOT_FOUND', 'No active employee matches this phone');
          }
          const existingUser = db.prepare('SELECT id FROM users WHERE employee_id = ? OR phone = ?').get(emp.id, phone);
          if (existingUser) {
            throw new HttpError(409, 'ALREADY_LINKED', 'Account is already linked to this employee profile');
          }
          const invites = getSettingValue(db, 'employee_invites', {});
          const storedHash = invites[emp.id];
          if (!storedHash || !verifySecret(inviteRaw, storedHash)) {
            throw new HttpError(403, 'INVALID_INVITE_CODE', 'Invalid invite code');
          }
          delete invites[emp.id];
          const ts = nowIso();
          db.prepare('UPDATE settings SET value_json = ?, updated_at = ? WHERE key = ?')
            .run(JSON.stringify(invites), ts, 'employee_invites');
          const userId = `user-${randomUUID()}`;
          db.prepare(`
            INSERT INTO users (id, employee_id, phone, display_name, role, permissions_json, pin_hash, pin_enc, locale, active, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'master', '[]', ?, ?, 'ru', 1, ?, ?)
          `).run(userId, emp.id, emp.phone, `${emp.first_name} ${emp.last_name}`.trim(), hashSecret(newPin), pinKey ? encryptPin(newPin, pinKey) : null, ts, ts);
          audit(db, null, {
            actorName: `${emp.first_name} ${emp.last_name}`,
            actorRole: 'master',
            actionType: 'auth.account_claimed',
            entityType: 'employee',
            entityId: emp.id,
            newValue: { user_id: userId },
          });
          return { userId };
        });

        const { token } = createSession(db, result.userId, req);
        const ctx = loadUserContext(db, result.userId);
        return sendJson(
          res,
          200,
          { ok: true, user: ctx.user },
          { 'Set-Cookie': buildSessionCookie(token, Math.floor(SESSION_TTL_MS / 1000), isSecure) },
        );
      }

      // User locale update (authenticated)
      if (method === 'PATCH' && pathname === '/api/me/locale') {
        requireAuth(user);
        const body = await readJson(req);
        const locale = body.locale === 'az' ? 'az' : body.locale === 'ru' ? 'ru' : null;
        if (!locale) throw new ValidationError('INVALID_LOCALE', 'Locale must be ru or az');
        db.prepare('UPDATE users SET locale = ?, updated_at = ? WHERE id = ?').run(locale, nowIso(), user.id);
        return sendJson(res, 200, { ok: true, locale });
      }

      // Authenticated own profile read / update
      if (method === 'GET' && pathname === '/api/me/profile') {
        requireAuth(user);
        const emp = user.employee_id
          ? db.prepare('SELECT id, employee_code, first_name, last_name, phone, residence, bio_note, position_title, photo_file_id, status FROM employees WHERE id = ?').get(user.employee_id)
          : null;
        const period = resolvePeriod(query, DEFAULT_TIMEZONE);
        const personalShifts = user.employee_id
          ? db.prepare(`
              SELECT s.id, s.venue_id, v.name AS venue_name, v.timezone, s.operational_date, s.shift_label,
                     s.planned_start_at, s.planned_end_at, s.status, sa.role_in_shift
              FROM shift_assignments sa
              JOIN shifts s ON s.id = sa.shift_id
              JOIN venues v ON v.id = s.venue_id
              WHERE sa.employee_id = ?
              ORDER BY s.planned_start_at DESC
              LIMIT 40
            `).all(user.employee_id)
          : [];
        const personalStats = user.employee_id
          ? db.prepare(`
              SELECT
                COALESCE(SUM(active_qty), 0) AS cnt,
                COALESCE(SUM(active_qty * unit_norm_dg), 0) AS cons
              FROM hookah_records
              WHERE employee_id = ? AND operational_date BETWEEN ? AND ?
            `).get(user.employee_id, period.from, period.to)
          : { cnt: 0, cons: 0 };
        return sendJson(res, 200, {
          user,
          employee: emp,
          shifts: personalShifts,
          has_own_pin: Boolean(sessionCtx.row.pin_enc),
          stats: {
            period,
            count: Number(personalStats.cnt || 0),
            consumption_dg: Number(personalStats.cons || 0),
          },
        });
      }

      // Self-only PIN reveal — strictly returns the authenticated user's OWN PIN!
      // Accepts NO user_id param; impossible to fetch another user's PIN!
      if (method === 'GET' && pathname === '/api/me/pin') {
        requireAuth(user);
        const row = db.prepare('SELECT pin_enc FROM users WHERE id = ?').get(user.id);
        const ownPin = row && row.pin_enc ? decryptPin(row.pin_enc, pinKey) : null;
        if (!ownPin) {
          throw new HttpError(404, 'PIN_UNAVAILABLE', 'PIN reveal unavailable for this account; reset PIN to store securely');
        }
        return sendJson(res, 200, { ok: true, pin: ownPin });
      }

      // Change own PIN (never returns old or new PIN!)
      if (method === 'POST' && pathname === '/api/me/pin') {
        requireAuth(user);
        const body = await readJson(req);
        const currentPin = String(body.current_pin || '').trim();
        const newPin = String(body.new_pin || '').trim();
        if (!/^\d{4,8}$/.test(newPin)) throw new ValidationError('INVALID_PIN_FORMAT', 'PIN must be 4 to 8 digits');
        const row = db.prepare('SELECT pin_hash FROM users WHERE id = ?').get(user.id);
        if (!verifySecret(currentPin, row.pin_hash)) {
          throw new HttpError(403, 'INVALID_CREDENTIALS', 'Current PIN is incorrect');
        }
        db.prepare('UPDATE users SET pin_hash = ?, pin_enc = ?, updated_at = ? WHERE id = ?')
          .run(hashSecret(newPin), pinKey ? encryptPin(newPin, pinKey) : null, nowIso(), user.id);
        audit(db, user, { actionType: 'auth.pin_changed', entityType: 'user', entityId: user.id });
        return sendJson(res, 200, { ok: true });
      }

      // --- SECURE FILE UPLOAD & SERVING ---
      const fileMatch = match(/^\/api\/files\/([^/]+)$/);
      if (method === 'GET' && fileMatch) {
        requireAuth(user);
        const [fileId] = fileMatch;
        const f = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
        if (!f) throw new HttpError(404, 'FILE_NOT_FOUND', 'File not found');
        // Access check by file owner entity
        if (f.owner_type === 'venue' && !canOpenVenue(db, user, f.owner_id)) {
          throw new HttpError(403, 'OUT_OF_SCOPE', 'Forbidden');
        }
        const safePath = path.resolve(uploadsDir, path.basename(f.storage_name));
        if (!safePath.startsWith(path.resolve(uploadsDir) + path.sep) || !fs.existsSync(safePath)) {
          throw new HttpError(404, 'FILE_NOT_FOUND', 'File missing');
        }
        res.writeHead(200, {
          'Content-Type': f.mime_type,
          'Content-Length': String(f.size_bytes),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=3600',
          'Content-Disposition': `inline; filename="${f.id}.${path.extname(f.storage_name).slice(1)}"`,
        });
        fs.createReadStream(safePath).pipe(res);
        return;
      }

      // Upload own avatar ONLY (Master 9.4 — nobody else may change an employee's photo!)
      const empPhotoMatch = match(/^\/api\/employees\/([^/]+)\/photo$/);
      if (method === 'POST' && empPhotoMatch) {
        requireAuth(user);
        const [empId] = empPhotoMatch;
        if (!user.employee_id || user.employee_id !== empId) {
          throw new HttpError(403, 'SELF_PHOTO_ONLY', 'Employees may only upload and change their own photo');
        }
        const buf = await readRawBody(req, RAW_BODY_LIMIT);
        const detected = detectImageType(buf);
        if (!detected) throw new ValidationError('INVALID_IMAGE', 'Allowed image formats: PNG, JPEG, WEBP');
        if (detected.error === 'FILE_TOO_LARGE') throw new HttpError(413, 'FILE_TOO_LARGE', 'Max image size is 2 MB');

        const fileId = `file-${randomUUID()}`;
        const storageName = `${fileId}.${detected.ext}`;
        fs.writeFileSync(path.join(uploadsDir, storageName), buf);
        const ts = nowIso();
        const prev = db.prepare('SELECT photo_file_id FROM employees WHERE id = ?').get(empId);
        withTransaction(db, () => {
          db.prepare(`
            INSERT INTO files (id, storage_name, mime_type, size_bytes, owner_type, owner_id, uploaded_by, created_at)
            VALUES (?, ?, ?, ?, 'employee', ?, ?, ?)
          `).run(fileId, storageName, detected.mime, buf.length, empId, user.id, ts);
          db.prepare('UPDATE employees SET photo_file_id = ?, updated_at = ? WHERE id = ?').run(fileId, ts, empId);
          audit(db, user, {
            actionType: 'employee.photo_updated',
            entityType: 'employee',
            entityId: empId,
            oldValue: { photo_file_id: prev ? prev.photo_file_id : null },
            newValue: { photo_file_id: fileId },
          });
        });
        return sendJson(res, 200, { ok: true, photo_file_id: fileId });
      }

      const venuePhotoMatch = match(/^\/api\/venues\/([^/]+)\/photo$/);
      if (method === 'POST' && venuePhotoMatch) {
        const [venueId] = venuePhotoMatch;
        requireAuth(user);
        if (!hasPerm(user, 'venues:photo') && !hasPerm(user, 'venues:manage')) {
          throw new HttpError(403, 'FORBIDDEN', 'No permission to change venue photo');
        }
        if (!hasVenueScope(user, venueId)) throw new HttpError(403, 'OUT_OF_SCOPE', 'Venue outside scope');
        const buf = await readRawBody(req, RAW_BODY_LIMIT);
        const detected = detectImageType(buf);
        if (!detected) throw new ValidationError('INVALID_IMAGE', 'Allowed image formats: PNG, JPEG, WEBP');
        if (detected.error === 'FILE_TOO_LARGE') throw new HttpError(413, 'FILE_TOO_LARGE', 'Max image size is 2 MB');

        const fileId = `file-${randomUUID()}`;
        const storageName = `${fileId}.${detected.ext}`;
        fs.writeFileSync(path.join(uploadsDir, storageName), buf);
        const ts = nowIso();
        const prev = db.prepare('SELECT photo_file_id FROM venues WHERE id = ?').get(venueId);
        withTransaction(db, () => {
          db.prepare(`
            INSERT INTO files (id, storage_name, mime_type, size_bytes, owner_type, owner_id, uploaded_by, created_at)
            VALUES (?, ?, ?, ?, 'venue', ?, ?, ?)
          `).run(fileId, storageName, detected.mime, buf.length, venueId, user.id, ts);
          db.prepare('UPDATE venues SET photo_file_id = ?, updated_at = ? WHERE id = ?').run(fileId, ts, venueId);
          audit(db, user, {
            actionType: 'venue.photo_updated',
            venueId,
            entityType: 'venue',
            entityId: venueId,
            oldValue: { photo_file_id: prev ? prev.photo_file_id : null },
            newValue: { photo_file_id: fileId },
          });
        });
        return sendJson(res, 200, { ok: true, photo_file_id: fileId });
      }

      const techPhotoMatch = match(/^\/api\/venues\/([^/]+)\/techcards\/([^/]+)\/photo$/);
      if (method === 'POST' && techPhotoMatch) {
        const [venueId, positionId] = techPhotoMatch;
        requirePerm(user, 'techcards:write', venueId);
        const latest = getLatestSingleSetting(db, venueId, positionId);
        if (!latest) throw new HttpError(404, 'TECHCARD_NOT_FOUND', 'Techcard setting not found');
        const buf = await readRawBody(req, RAW_BODY_LIMIT);
        const detected = detectImageType(buf);
        if (!detected) throw new ValidationError('INVALID_IMAGE', 'Allowed image formats: PNG, JPEG, WEBP');
        if (detected.error === 'FILE_TOO_LARGE') throw new HttpError(413, 'FILE_TOO_LARGE', 'Max image size is 2 MB');

        const fileId = `file-${randomUUID()}`;
        const storageName = `${fileId}.${detected.ext}`;
        fs.writeFileSync(path.join(uploadsDir, storageName), buf);
        const ts = nowIso();
        const verId = `vcs-${randomUUID()}`;
        withTransaction(db, () => {
          db.prepare(`
            INSERT INTO files (id, storage_name, mime_type, size_bytes, owner_type, owner_id, uploaded_by, created_at)
            VALUES (?, ?, ?, ?, 'techcard', ?, ?, ?)
          `).run(fileId, storageName, detected.mime, buf.length, positionId, user.id, ts);
          db.prepare(`
            INSERT INTO venue_techcard_settings (
              id, venue_id, position_id, version_no, is_active, price_qepik, norm_dg, currency,
              local_name_ru, local_name_az, local_image_file_id, effective_from, created_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            verId, venueId, positionId, latest.version_no + 1, latest.is_active,
            latest.price_qepik, latest.norm_dg, latest.currency,
            latest.local_name_ru, latest.local_name_az, fileId, ts, user.id, ts,
          );
          audit(db, user, {
            actionType: 'techcard.photo_updated',
            venueId,
            entityType: 'techcard_position',
            entityId: positionId,
            oldValue: { version_no: latest.version_no, image_file_id: latest.local_image_file_id },
            newValue: { version_no: latest.version_no + 1, image_file_id: fileId },
          });
        });
        return sendJson(res, 200, { ok: true, image_file_id: fileId, settings_version_id: verId });
      }

      // --- OVERVIEW ---
      if (method === 'GET' && pathname === '/api/overview') {
        requireAuth(user);
        if (hasPerm(user, 'overview:read') || hasPerm(user, 'analytics:read')) {
          const vids = getAccessibleVenueIds(db, user);
          const period = resolvePeriod(query, DEFAULT_TIMEZONE);
          const analytics = computeAnalytics(db, vids, period.from, period.to);
          return sendJson(res, 200, {
            mode: 'network',
            venues_count: vids.length,
            ...analytics,
          });
        }
        // Masters / Senior masters only see their own scoped operational summary.
        const period = resolvePeriod(query, DEFAULT_TIMEZONE);
        const vids = getAccessibleVenueIds(db, user);
        const analytics = computeAnalytics(db, vids, period.from, period.to, user.employee_id || '__none__');
        return sendJson(res, 200, {
          mode: 'personal',
          venues_count: vids.length,
          ...analytics,
        });
      }

      // --- OPERATIONAL OVERVIEW (distinct from Analytics: live pulse, today's shifts, pending queue, venue cards, audit feed!) ---
      if (method === 'GET' && pathname === '/api/overview/live') {
        requireAuth(user);
        const today = todayInTz(DEFAULT_TIMEZONE);
        const isMgr = hasPerm(user, 'overview:read') || hasPerm(user, 'analytics:read');
        const vids = getAccessibleVenueIds(db, user);
        const ph = vids.length ? vids.map(() => '?').join(',') : "''";

        const todayStats = vids.length
          ? db.prepare(`
              SELECT COALESCE(SUM(active_qty), 0) AS cnt,
                     COALESCE(SUM(active_qty * unit_price_qepik), 0) AS rev,
                     COALESCE(SUM(active_qty * unit_norm_dg), 0) AS cons
              FROM hookah_records
              WHERE venue_id IN (${ph}) AND operational_date = ?${isMgr ? '' : ' AND employee_id = ?'}
            `).get(...vids, today, ...(isMgr ? [] : [user.employee_id || '__none__']))
          : { cnt: 0, rev: 0, cons: 0 };

        const activeShifts = vids.length
          ? db.prepare(`
              SELECT s.id, s.venue_id, v.name AS venue_name, v.timezone, v.photo_file_id,
                     s.operational_date, s.shift_label, s.planned_start_at, s.planned_end_at, s.status
              FROM shifts s
              JOIN venues v ON v.id = s.venue_id
              WHERE s.venue_id IN (${ph}) AND s.operational_date = ?
              ORDER BY s.planned_start_at ASC
            `).all(...vids, today).map((s) => {
              const staff = db.prepare(`
                SELECT e.id, e.first_name || ' ' || e.last_name AS full_name, e.photo_file_id
                FROM shift_assignments sa JOIN employees e ON e.id = sa.employee_id
                WHERE sa.shift_id = ?
              `).all(s.id);
              return { ...s, staff };
            })
          : [];

        const pendingCancels = (vids.length && hasPerm(user, 'cancellations:decide'))
          ? db.prepare(`
              SELECT cr.id, cr.record_id, cr.requested_qty, cr.reason, cr.created_at,
                     v.name AS venue_name, hr.position_name_snapshot, hr.active_qty,
                     e.first_name || ' ' || e.last_name AS employee_name
              FROM cancellation_requests cr
              JOIN hookah_records hr ON hr.id = cr.record_id
              JOIN venues v ON v.id = cr.venue_id
              JOIN employees e ON e.id = hr.employee_id
              WHERE cr.status = 'pending' AND cr.venue_id IN (${ph})
              ORDER BY cr.created_at DESC LIMIT 8
            `).all(...vids)
          : [];

        const pendingTransfers = (vids.length && (hasPerm(user, 'transfers:decide') || hasPerm(user, 'transfers:escalate')))
          ? db.prepare(`
              SELECT tr.id, tr.reason, tr.transfer_type, tr.created_at,
                     sv.name AS source_venue_name, tv.name AS target_venue_name,
                     e.first_name || ' ' || e.last_name AS employee_name
              FROM transfer_requests tr
              JOIN venues sv ON sv.id = tr.source_venue_id
              JOIN venues tv ON tv.id = tr.target_venue_id
              JOIN employees e ON e.id = tr.employee_id
              WHERE tr.status = 'pending' AND (tr.source_venue_id IN (${ph}) OR tr.target_venue_id IN (${ph}))
              ORDER BY tr.created_at DESC LIMIT 6
            `).all(...vids, ...vids)
          : [];

        const venuePulse = vids.length
          ? db.prepare(`SELECT id, name, address, photo_file_id FROM venues WHERE id IN (${ph}) ORDER BY name ASC`).all(...vids).map((v) => {
              const st = db.prepare(`
                SELECT COALESCE(SUM(active_qty), 0) AS cnt, COALESCE(SUM(active_qty * unit_price_qepik), 0) AS rev
                FROM hookah_records WHERE venue_id = ? AND operational_date = ?
              `).get(v.id, today);
              const pend = db.prepare("SELECT COUNT(*) AS c FROM cancellation_requests WHERE venue_id = ? AND status = 'pending'").get(v.id).c;
              return {
                id: v.id,
                name: v.name,
                address: v.address,
                photo_file_id: v.photo_file_id || null,
                today_count: Number(st.cnt || 0),
                today_revenue_qepik: isMgr ? Number(st.rev || 0) : null,
                pending_count: Number(pend || 0),
              };
            })
          : [];

        const recentAudit = hasPerm(user, 'audit:read')
          ? (user.role === 'owner'
              ? db.prepare('SELECT id, actor_name_snapshot, actor_role_snapshot, action_type, venue_id, reason, created_at FROM audit_log ORDER BY created_at DESC LIMIT 8').all()
              : vids.length
                ? db.prepare(`SELECT id, actor_name_snapshot, actor_role_snapshot, action_type, venue_id, reason, created_at FROM audit_log WHERE venue_id IN (${ph}) ORDER BY created_at DESC LIMIT 8`).all(...vids)
                : [])
          : [];

        return sendJson(res, 200, {
          today,
          mode: isMgr ? 'network' : 'personal',
          venues_count: vids.length,
          today_kpis: {
            count: Number(todayStats.cnt || 0),
            revenue_qepik: isMgr ? Number(todayStats.rev || 0) : null,
            consumption_dg: Number(todayStats.cons || 0),
            open_shifts: activeShifts.filter((s) => s.status !== 'closed').length,
            pending_total: pendingCancels.length + pendingTransfers.length,
          },
          active_shifts: activeShifts,
          pending_cancellations: pendingCancels,
          pending_transfers: pendingTransfers,
          venue_pulse: venuePulse,
          recent_audit: recentAudit,
        });
      }

      // --- ANALYTICS DRILL-DOWN (click day bar or group slice!) ---
      if (method === 'GET' && pathname === '/api/analytics/day') {
        requireAuth(user);
        const dateParam = query.get('date');
        if (!isValidDateStr(dateParam)) throw new ValidationError('INVALID_DATE', 'Valid YYYY-MM-DD date required');
        const venueFilter = query.get('venue_id');
        let vids = getAccessibleVenueIds(db, user);
        if (venueFilter) {
          if (!vids.includes(venueFilter)) throw new HttpError(403, 'OUT_OF_SCOPE', 'Venue outside scope');
          vids = [venueFilter];
        }
        const isMgr = hasPerm(user, 'analytics:read');
        if (!vids.length) return sendJson(res, 200, { date: dateParam, scoped_to_self: !isMgr, totals: { count: 0, revenue_qepik: 0, consumption_dg: 0 }, records: [] });
        const ph = vids.map(() => '?').join(',');
        const empClause = isMgr ? '' : ' AND hr.employee_id = ?';
        const args = [...vids, dateParam, ...(isMgr ? [] : [user.employee_id || '__none__'])];
        const records = db.prepare(`
          SELECT hr.id, hr.venue_id, v.name AS venue_name, hr.position_name_snapshot, hr.group_id_snapshot,
                 hr.active_qty, hr.cancelled_qty, hr.unit_price_qepik, hr.unit_norm_dg, hr.status, hr.source,
                 hr.service_at, e.first_name || ' ' || e.last_name AS employee_name
          FROM hookah_records hr
          JOIN venues v ON v.id = hr.venue_id
          JOIN employees e ON e.id = hr.employee_id
          WHERE hr.venue_id IN (${ph}) AND hr.operational_date = ?${empClause}
          ORDER BY hr.service_at DESC LIMIT 200
        `).all(...args);
        const totals = records.reduce((acc, r) => {
          acc.count += Number(r.active_qty || 0);
          acc.revenue_qepik += Number(r.active_qty || 0) * Number(r.unit_price_qepik || 0);
          acc.consumption_dg += Number(r.active_qty || 0) * Number(r.unit_norm_dg || 0);
          return acc;
        }, { count: 0, revenue_qepik: 0, consumption_dg: 0 });
        if (!isMgr) totals.revenue_qepik = null;
        return sendJson(res, 200, {
          date: dateParam,
          scoped_to_self: !isMgr,
          totals,
          records: records.map((r) => ({ ...r, unit_price_qepik: isMgr ? r.unit_price_qepik : null })),
        });
      }

      if (method === 'GET' && pathname === '/api/analytics/breakdown') {
        requireAuth(user);
        const groupId = String(query.get('group_id') || '');
        if (!['classic', 'premium', 'lady_hookah'].includes(groupId)) {
          throw new ValidationError('INVALID_GROUP', 'Valid group_id required');
        }
        const period = resolvePeriod(query, DEFAULT_TIMEZONE);
        const isMgr = hasPerm(user, 'analytics:read');
        const vids = getAccessibleVenueIds(db, user);
        if (!vids.length) return sendJson(res, 200, { group_id: groupId, period, by_venue: [], by_employee: [] });
        const ph = vids.map(() => '?').join(',');
        const empClause = isMgr ? '' : ' AND hr.employee_id = ?';
        const args = [...vids, groupId, period.from, period.to, ...(isMgr ? [] : [user.employee_id || '__none__'])];
        const byVenue = db.prepare(`
          SELECT v.id AS venue_id, v.name AS venue_name,
                 SUM(hr.active_qty) AS cnt,
                 SUM(hr.active_qty * hr.unit_price_qepik) AS rev,
                 SUM(hr.active_qty * hr.unit_norm_dg) AS cons
          FROM hookah_records hr
          JOIN venues v ON v.id = hr.venue_id
          WHERE hr.venue_id IN (${ph}) AND hr.group_id_snapshot = ? AND hr.operational_date BETWEEN ? AND ?${empClause}
          GROUP BY v.id, v.name ORDER BY cnt DESC
        `).all(...args).map((r) => ({
          venue_id: r.venue_id,
          venue_name: r.venue_name,
          count: Number(r.cnt || 0),
          revenue_qepik: isMgr ? Number(r.rev || 0) : null,
          consumption_dg: Number(r.cons || 0),
        }));
        const byEmployee = isMgr ? db.prepare(`
          SELECT e.id AS employee_id, e.first_name || ' ' || e.last_name AS employee_name,
                 SUM(hr.active_qty) AS cnt, SUM(hr.active_qty * hr.unit_price_qepik) AS rev, SUM(hr.active_qty * hr.unit_norm_dg) AS cons
          FROM hookah_records hr JOIN employees e ON e.id = hr.employee_id
          WHERE hr.venue_id IN (${ph}) AND hr.group_id_snapshot = ? AND hr.operational_date BETWEEN ? AND ?
          GROUP BY e.id, e.first_name, e.last_name ORDER BY cnt DESC LIMIT 20
        `).all(...vids, groupId, period.from, period.to).map((r) => ({
          employee_id: r.employee_id,
          employee_name: r.employee_name,
          count: Number(r.cnt || 0),
          revenue_qepik: Number(r.rev || 0),
          consumption_dg: Number(r.cons || 0),
        })) : [];
        return sendJson(res, 200, { group_id: groupId, period, scoped_to_self: !isMgr, by_venue: byVenue, by_employee: byEmployee });
      }

      // --- BAKU MONITORING MAP ENDPOINTS ---
      if (method === 'GET' && pathname === '/api/map/venues') {
        requireAuth(user);
        const vids = getAccessibleVenueIds(db, user);
        const isMgr = hasPerm(user, 'analytics:read');
        const today = todayInTz(DEFAULT_TIMEZONE);
        if (!vids.length) return sendJson(res, 200, { today, venues: [], can_manage: hasPerm(user, 'venues:manage') });
        const ph = vids.map(() => '?').join(',');
        const rows = db.prepare(`SELECT * FROM venues WHERE id IN (${ph}) AND status = 'active' ORDER BY name ASC`).all(...vids);
        const items = rows.map((v) => {
          const st = db.prepare(`
            SELECT COALESCE(SUM(active_qty), 0) AS cnt,
                   COALESCE(SUM(active_qty * unit_price_qepik), 0) AS rev,
                   COALESCE(SUM(active_qty * unit_norm_dg), 0) AS cons
            FROM hookah_records WHERE venue_id = ? AND operational_date = ?
          `).get(v.id, today);
          const openShifts = db.prepare("SELECT COUNT(*) AS c FROM shifts WHERE venue_id = ? AND operational_date = ? AND status != 'closed'").get(v.id, today).c;
          const pending = db.prepare("SELECT COUNT(*) AS c FROM cancellation_requests WHERE venue_id = ? AND status = 'pending'").get(v.id).c;
          return {
            id: v.id,
            name: v.name,
            address: v.address,
            description: v.description,
            photo_file_id: v.photo_file_id || null,
            lat: v.lat === null || v.lat === undefined ? null : Number(v.lat),
            lng: v.lng === null || v.lng === undefined ? null : Number(v.lng),
            lprs: getVenueLprs(db, v.id).map((l) => l.display_name),
            today_count: Number(st.cnt || 0),
            today_revenue_qepik: isMgr ? Number(st.rev || 0) : null,
            today_consumption_dg: Number(st.cons || 0),
            open_shifts: Number(openShifts || 0),
            pending_count: Number(pending || 0),
          };
        });
        return sendJson(res, 200, {
          today,
          center: { lat: 40.3805, lng: 49.8585, zoom: 13 },
          can_manage: hasPerm(user, 'venues:manage'),
          venues: items,
        });
      }

      if (method === 'POST' && pathname === '/api/venues/geocode') {
        requirePerm(user, 'venues:manage');
        const body = await readJson(req);
        const found = await geocodeAddress(body.address);
        if (!found) {
          return sendJson(res, 200, { ok: false, found: false });
        }
        return sendJson(res, 200, { ok: true, found: true, ...found });
      }

      // --- VENUES ---
      if (method === 'GET' && pathname === '/api/venues') {
        requireAuth(user);
        const includeArchived = query.get('archived') === '1' && hasPerm(user, 'venues:manage');
        let rows;
        if (user.role === 'owner') {
          rows = db.prepare(`SELECT * FROM venues WHERE ${includeArchived ? "status IN ('active','archived')" : "status='active'"} ORDER BY name ASC`).all();
        } else {
          const vids = getAccessibleVenueIds(db, user);
          if (!vids.length) return sendJson(res, 200, { venues: [] });
          const ph = vids.map(() => '?').join(',');
          rows = db.prepare(`SELECT * FROM venues WHERE id IN (${ph}) ORDER BY name ASC`).all(...vids);
        }
        const period = resolvePeriod(query, DEFAULT_TIMEZONE);
        const enriched = rows.map((v) => {
          const stats = db.prepare(`
            SELECT
              COALESCE(SUM(active_qty), 0) AS cnt,
              COALESCE(SUM(active_qty * unit_price_qepik), 0) AS rev,
              COALESCE(SUM(active_qty * unit_norm_dg), 0) AS cons
            FROM hookah_records WHERE venue_id = ? AND operational_date BETWEEN ? AND ?
          `).get(v.id, period.from, period.to);
          const canSeeRevenue = hasPerm(user, 'analytics:read') && hasVenueScope(user, v.id);
          return {
            id: v.id,
            name: v.name,
            address: v.address,
            description: v.description,
            timezone: v.timezone,
            lat: v.lat === null || v.lat === undefined ? null : Number(v.lat),
            lng: v.lng === null || v.lng === undefined ? null : Number(v.lng),
            photo_file_id: v.photo_file_id || null,
            status: v.status,
            lprs: getVenueLprs(db, v.id),
            period_count: canSeeRevenue ? Number(stats.cnt || 0) : null,
            period_revenue_qepik: canSeeRevenue ? Number(stats.rev || 0) : null,
            period_consumption_dg: canSeeRevenue ? Number(stats.cons || 0) : null,
          };
        });
        return sendJson(res, 200, { venues: enriched });
      }

      if (method === 'POST' && pathname === '/api/venues') {
        requirePerm(user, 'venues:manage');
        const body = await readJson(req);
        const name = String(body.name || '').trim();
        const address = String(body.address || '').trim();
        const description = String(body.description || '').trim().slice(0, 500);
        const timezone = isValidTimezone(body.timezone) ? body.timezone : DEFAULT_TIMEZONE;
        if (name.length < 2) throw new ValidationError('INVALID_NAME', 'Venue name is required');
        const dup = db.prepare("SELECT id FROM venues WHERE LOWER(name) = LOWER(?) AND status = 'active'").get(name);
        if (dup) throw new HttpError(409, 'VENUE_EXISTS', 'Active venue with this name already exists');

        let pair = parseCoordPair(body.lat, body.lng);
        let geocodeSource = pair ? 'manual' : null;
        if (!pair && address.length >= 3) {
          const found = await geocodeAddress(address);
          if (found) {
            pair = { lat: found.lat, lng: found.lng };
            geocodeSource = found.source;
          }
        }

        const id = `venue-${randomUUID()}`;
        const ts = nowIso();
        const company = db.prepare('SELECT id FROM companies LIMIT 1').get();
        withTransaction(db, () => {
          db.prepare(`
            INSERT INTO venues (id, company_id, name, address, description, timezone, lat, lng, status, created_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
          `).run(id, company.id, name.slice(0, 120), address.slice(0, 200), description, timezone, pair ? pair.lat : null, pair ? pair.lng : null, user.id, ts, ts);

          // Seed initial techcards for every active position:
          // Norms = 20 g (200 dg). Lady Hookah = 0 AZN (0 qepik). Classic/Premium = NULL (! Цена не задана)!
          const positions = db.prepare('SELECT id, group_id FROM techcard_positions WHERE active = 1').all();
          const ins = db.prepare(`
            INSERT INTO venue_techcard_settings (
              id, venue_id, position_id, version_no, is_active, price_qepik, norm_dg, currency,
              effective_from, created_by, created_at
            ) VALUES (?, ?, ?, 1, 1, ?, 200, 'AZN', ?, ?, ?)
          `);
          for (const p of positions) {
            const initPrice = p.group_id === 'lady_hookah' ? 0 : null;
            ins.run(`vcs-${randomUUID()}`, id, p.id, initPrice, ts, user.id, ts);
          }

          audit(db, user, {
            actionType: 'venue.created',
            venueId: id,
            entityType: 'venue',
            entityId: id,
            newValue: { name, address, timezone, lat: pair ? pair.lat : null, lng: pair ? pair.lng : null },
          });
        });
        return sendJson(res, 201, {
          ok: true,
          id,
          lat: pair ? pair.lat : null,
          lng: pair ? pair.lng : null,
          geocoded: Boolean(pair),
          geocode_source: geocodeSource,
        });
      }

      const venueMatch = match(/^\/api\/venues\/([^/]+)$/);
      if (venueMatch) {
        const [venueId] = venueMatch;
        if (method === 'GET') {
          requireVenueOpen(db, user, venueId);
          const v = db.prepare('SELECT * FROM venues WHERE id = ?').get(venueId);
          if (!v) throw new HttpError(404, 'VENUE_NOT_FOUND', 'Venue not found');
          const today = todayInTz(v.timezone || DEFAULT_TIMEZONE);
          const activeStaff = db.prepare(`
            SELECT DISTINCT e.id, e.first_name || ' ' || e.last_name AS full_name, e.photo_file_id, sa.role_in_shift, s.id AS shift_id, s.shift_label, s.planned_start_at, s.planned_end_at
            FROM shift_assignments sa
            JOIN shifts s ON s.id = sa.shift_id
            JOIN employees e ON e.id = sa.employee_id
            WHERE s.venue_id = ? AND s.operational_date = ?
            ORDER BY s.planned_start_at ASC, full_name ASC
          `).all(venueId, today);
          return sendJson(res, 200, {
            venue: {
              id: v.id,
              name: v.name,
              address: v.address,
              description: v.description,
              timezone: v.timezone,
              lat: v.lat === null || v.lat === undefined ? null : Number(v.lat),
              lng: v.lng === null || v.lng === undefined ? null : Number(v.lng),
              photo_file_id: v.photo_file_id || null,
              status: v.status,
              lprs: getVenueLprs(db, venueId),
              today,
              today_staff: activeStaff,
              can_manage_techcards: hasPerm(user, 'techcards:write') && hasVenueScope(user, venueId),
              can_manage_shifts: hasPerm(user, 'shifts:write') && hasVenueScope(user, venueId),
              can_close_shifts: hasPerm(user, 'shifts:close') && hasVenueScope(user, venueId),
              can_view_analytics: hasPerm(user, 'analytics:read') && hasVenueScope(user, venueId),
              can_view_audit: hasPerm(user, 'audit:read') && hasVenueScope(user, venueId),
              can_decide_cancellations: hasPerm(user, 'cancellations:decide') && hasVenueScope(user, venueId),
              can_log_for_others: hasPerm(user, 'hookahs:log_for_others') && hasVenueScope(user, venueId),
              can_edit_venue: hasPerm(user, 'venues:manage'),
              can_edit_photo: (hasPerm(user, 'venues:photo') || hasPerm(user, 'venues:manage')) && hasVenueScope(user, venueId),
            },
          });
        }
        if (method === 'PATCH') {
          requirePerm(user, 'venues:manage', venueId);
          const v = db.prepare('SELECT * FROM venues WHERE id = ?').get(venueId);
          if (!v) throw new HttpError(404, 'VENUE_NOT_FOUND', 'Venue not found');
          const body = await readJson(req);
          const name = body.name !== undefined ? String(body.name).trim() : v.name;
          const address = body.address !== undefined ? String(body.address).trim() : v.address;
          const description = body.description !== undefined ? String(body.description).trim().slice(0, 500) : v.description;
          const status = body.status === 'archived' || body.status === 'active' ? body.status : v.status;
          const timezone = body.timezone && isValidTimezone(body.timezone) ? body.timezone : v.timezone;
          if (name.length < 2) throw new ValidationError('INVALID_NAME', 'Venue name required');
          let lat = v.lat === null || v.lat === undefined ? null : Number(v.lat);
          let lng = v.lng === null || v.lng === undefined ? null : Number(v.lng);
          let geocodeSource = null;
          if (body.lat !== undefined || body.lng !== undefined) {
            const pair = parseCoordPair(body.lat, body.lng);
            if (!pair) throw new ValidationError('INVALID_COORDS', 'Valid lat and lng required');
            lat = pair.lat;
            lng = pair.lng;
            geocodeSource = 'manual';
          } else if (body.address !== undefined && address !== v.address && address.length >= 3) {
            const found = await geocodeAddress(address);
            if (found) {
              lat = found.lat;
              lng = found.lng;
              geocodeSource = found.source;
            }
          }
          const ts = nowIso();
          db.prepare('UPDATE venues SET name=?, address=?, description=?, status=?, timezone=?, lat=?, lng=?, updated_at=? WHERE id=?')
            .run(name, address, description, status, timezone, lat, lng, ts, venueId);
          audit(db, user, {
            actionType: status !== v.status ? `venue.${status}` : 'venue.updated',
            venueId,
            entityType: 'venue',
            entityId: venueId,
            oldValue: { name: v.name, address: v.address, status: v.status, lat: v.lat, lng: v.lng },
            newValue: { name, address, status, lat, lng },
          });
          return sendJson(res, 200, { ok: true, lat, lng, geocode_source: geocodeSource });
        }
        // Owner-only permanent venue removal (contract termination).
        // Deletes photo file from disk, revokes scopes & chats & planned shifts,
        // sets status='deleted' so the name is freed and venue vanishes everywhere
        // while preserving immutable audit_log and historical integrity!
        if (method === 'DELETE') {
          requireAuth(user);
          if (user.role !== 'owner') {
            throw new HttpError(403, 'FORBIDDEN', 'Only owner can permanently delete a venue');
          }
          const v = db.prepare('SELECT * FROM venues WHERE id = ?').get(venueId);
          if (!v || v.status === 'deleted') throw new HttpError(404, 'VENUE_NOT_FOUND', 'Venue not found');
          const ts = nowIso();
          let fileToUnlink = null;
          withTransaction(db, () => {
            if (v.photo_file_id) {
              const fRow = db.prepare('SELECT storage_name FROM files WHERE id = ?').get(v.photo_file_id);
              if (fRow) fileToUnlink = path.resolve(uploadsDir, path.basename(fRow.storage_name));
            }
            db.prepare('DELETE FROM user_venue_scopes WHERE venue_id = ?').run(venueId);
            db.prepare("DELETE FROM chat_messages WHERE scope = 'venue' AND venue_id = ?").run(venueId);
            db.prepare("DELETE FROM transfer_requests WHERE status = 'pending' AND (source_venue_id = ? OR target_venue_id = ?)").run(venueId, venueId);
            const plannedShifts = db.prepare("SELECT id FROM shifts WHERE venue_id = ? AND status = 'planned'").all(venueId);
            for (const ps of plannedShifts) {
              db.prepare('DELETE FROM shift_assignments WHERE shift_id = ?').run(ps.id);
              const hasRec = db.prepare('SELECT 1 FROM hookah_records WHERE shift_id = ? LIMIT 1').get(ps.id);
              if (!hasRec) db.prepare('DELETE FROM shifts WHERE id = ?').run(ps.id);
            }
            db.prepare("UPDATE venues SET status = 'deleted', photo_file_id = NULL, updated_at = ? WHERE id = ?").run(ts, venueId);
            if (v.photo_file_id) {
              db.prepare('DELETE FROM files WHERE id = ?').run(v.photo_file_id);
            }
            audit(db, user, {
              actionType: 'venue.deleted',
              venueId,
              entityType: 'venue',
              entityId: venueId,
              oldValue: { name: v.name, address: v.address, status: v.status },
              newValue: { status: 'deleted' },
              reason: 'Contract terminated / venue removed',
            });
          });
          if (fileToUnlink && fileToUnlink.startsWith(path.resolve(uploadsDir) + path.sep)) {
            try { if (fs.existsSync(fileToUnlink)) fs.unlinkSync(fileToUnlink); } catch { /* ignore */ }
          }
          return sendJson(res, 200, { ok: true, status: 'deleted' });
        }
      }

      // --- ACCOUNTING GROUPS ---
      if (method === 'GET' && pathname === '/api/accounting-groups') {
        requireAuth(user);
        const groups = db.prepare('SELECT * FROM accounting_groups ORDER BY sort_order ASC').all();
        return sendJson(res, 200, { groups });
      }

      // --- TECHCARDS ---
      const venueTechMatch = match(/^\/api\/venues\/([^/]+)\/techcards$/);
      if (venueTechMatch) {
        const [venueId] = venueTechMatch;
        if (method === 'GET') {
          requireVenueOpen(db, user, venueId);
          const items = getLatestTechcardSettings(db, venueId);
          return sendJson(res, 200, { items });
        }
        // Add new category/position to venue (mapped to one of 3 fixed accounting groups!)
        if (method === 'POST') {
          requirePerm(user, 'techcards:write', venueId);
          const body = await readJson(req);
          const groupId = String(body.group_id || '');
          const grp = db.prepare('SELECT id FROM accounting_groups WHERE id = ?').get(groupId);
          if (!grp) throw new ValidationError('INVALID_GROUP', 'Must pick one of the 3 fixed accounting groups');
          const nameRu = String(body.name_ru || body.name || '').trim();
          const nameAz = String(body.name_az || nameRu).trim();
          if (nameRu.length < 2) throw new ValidationError('INVALID_NAME', 'Category name is required');
          const priceQepik = parsePriceToQepik(body.price_azn);
          const normDg = body.norm_g !== undefined && String(body.norm_g).trim() !== ''
            ? parseNormToDecigrams(body.norm_g)
            : 200;

          const posId = `pos-${randomUUID()}`;
          const code = `POS-${randomUUID().slice(0, 8).toUpperCase()}`;
          const verId = `vcs-${randomUUID()}`;
          const ts = nowIso();
          withTransaction(db, () => {
            db.prepare(`
              INSERT INTO techcard_positions (id, code, group_id, name_ru, name_az, active, created_by, created_at)
              VALUES (?, ?, ?, ?, ?, 1, ?, ?)
            `).run(posId, code, groupId, nameRu.slice(0, 80), nameAz.slice(0, 80), user.id, ts);
            db.prepare(`
              INSERT INTO venue_techcard_settings (
                id, venue_id, position_id, version_no, is_active, price_qepik, norm_dg, currency,
                effective_from, created_by, created_at
              ) VALUES (?, ?, ?, 1, 1, ?, ?, 'AZN', ?, ?, ?)
            `).run(verId, venueId, posId, priceQepik, normDg, ts, user.id, ts);
            audit(db, user, {
              actionType: 'techcard.created',
              venueId,
              entityType: 'techcard_position',
              entityId: posId,
              newValue: { name_ru: nameRu, name_az: nameAz, group_id: groupId, price_qepik: priceQepik, norm_dg: normDg },
            });
          });
          return sendJson(res, 201, { ok: true, position_id: posId, settings_version_id: verId });
        }
      }

      const techEditMatch = match(/^\/api\/venues\/([^/]+)\/techcards\/([^/]+)$/);
      if (method === 'PUT' && techEditMatch) {
        const [venueId, positionId] = techEditMatch;
        requirePerm(user, 'techcards:write', venueId);
        const body = await readJson(req);
        const pos = db.prepare('SELECT * FROM techcard_positions WHERE id = ?').get(positionId);
        if (!pos) throw new HttpError(404, 'TECHCARD_NOT_FOUND', 'Position not found');
        const latest = getLatestSingleSetting(db, venueId, positionId);
        const priceQepik = body.price_azn !== undefined ? parsePriceToQepik(body.price_azn) : (latest ? latest.price_qepik : null);
        const normDg = body.norm_g !== undefined ? parseNormToDecigrams(body.norm_g) : (latest ? latest.norm_dg : 200);
        const isActive = body.is_active !== undefined ? (body.is_active ? 1 : 0) : (latest ? latest.is_active : 1);
        const localNameRu = body.name_ru !== undefined ? (String(body.name_ru).trim().slice(0, 80) || null) : (latest ? latest.local_name_ru : null);
        const localNameAz = body.name_az !== undefined ? (String(body.name_az).trim().slice(0, 80) || null) : (latest ? latest.local_name_az : null);
        const nextVer = latest ? latest.version_no + 1 : 1;
        const verId = `vcs-${randomUUID()}`;
        const ts = nowIso();

        withTransaction(db, () => {
          db.prepare(`
            INSERT INTO venue_techcard_settings (
              id, venue_id, position_id, version_no, is_active, price_qepik, norm_dg, currency,
              local_name_ru, local_name_az, local_image_file_id, effective_from, created_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'AZN', ?, ?, ?, ?, ?, ?)
          `).run(
            verId, venueId, positionId, nextVer, isActive, priceQepik, normDg,
            localNameRu, localNameAz, latest ? latest.local_image_file_id : null, ts, user.id, ts,
          );
          audit(db, user, {
            actionType: 'techcard.version_created',
            venueId,
            entityType: 'techcard_position',
            entityId: positionId,
            oldValue: latest ? {
              version_no: latest.version_no,
              price_qepik: latest.price_qepik,
              norm_dg: latest.norm_dg,
              is_active: Boolean(latest.is_active),
              local_name_ru: latest.local_name_ru,
              local_name_az: latest.local_name_az,
            } : null,
            newValue: {
              version_no: nextVer,
              price_qepik: priceQepik,
              norm_dg: normDg,
              is_active: Boolean(isActive),
              local_name_ru: localNameRu,
              local_name_az: localNameAz,
            },
          });
        });
        return sendJson(res, 200, { ok: true, settings_version_id: verId, version_no: nextVer });
      }

      const techHistMatch = match(/^\/api\/venues\/([^/]+)\/techcards\/([^/]+)\/versions$/);
      if (method === 'GET' && techHistMatch) {
        const [venueId, positionId] = techHistMatch;
        requireVenueOpen(db, user, venueId);
        const versions = db.prepare(`
          SELECT vts.id, vts.version_no, vts.is_active, vts.price_qepik, vts.norm_dg, vts.currency,
                 vts.local_name_ru, vts.local_name_az, vts.effective_from, vts.created_at,
                 u.display_name AS author_name
          FROM venue_techcard_settings vts
          LEFT JOIN users u ON u.id = vts.created_by
          WHERE vts.venue_id = ? AND vts.position_id = ?
          ORDER BY vts.version_no DESC
        `).all(venueId, positionId);
        return sendJson(res, 200, { versions });
      }

      // --- SHIFTS & CALENDAR ---
      const venueShiftsMatch = match(/^\/api\/venues\/([^/]+)\/shifts$/);
      if (venueShiftsMatch) {
        const [venueId] = venueShiftsMatch;
        if (method === 'GET') {
          requireVenueOpen(db, user, venueId);
          const venue = db.prepare('SELECT timezone FROM venues WHERE id = ?').get(venueId);
          if (!venue) throw new HttpError(404, 'VENUE_NOT_FOUND', 'Venue not found');
          const period = resolvePeriod(query, venue.timezone || DEFAULT_TIMEZONE);
          const shifts = db.prepare(`
            SELECT * FROM shifts
            WHERE venue_id = ? AND operational_date BETWEEN ? AND ?
            ORDER BY planned_start_at ASC
          `).all(venueId, period.from, period.to);
          const enriched = shifts.map((s) => {
            const staff = db.prepare(`
              SELECT sa.employee_id, sa.role_in_shift, e.first_name || ' ' || e.last_name AS full_name, e.photo_file_id, e.employee_code
              FROM shift_assignments sa
              JOIN employees e ON e.id = sa.employee_id
              WHERE sa.shift_id = ?
              ORDER BY full_name ASC
            `).all(s.id);
            const pendingTransfers = db.prepare(`
              SELECT tr.id, tr.employee_id, tr.status, tr.source_venue_id, tr.target_venue_id,
                     tr.source_approved_by, tr.target_approved_by,
                     e.first_name || ' ' || e.last_name AS employee_name
              FROM transfer_requests tr
              JOIN employees e ON e.id = tr.employee_id
              WHERE tr.status = 'pending' AND (tr.source_shift_id = ? OR tr.target_shift_id = ?)
            `).all(s.id, s.id);
            return { ...s, staff, pending_transfers: pendingTransfers };
          });
          return sendJson(res, 200, { period, timezone: venue.timezone, shifts: enriched });
        }

        if (method === 'POST') {
          requirePerm(user, 'shifts:write', venueId);
          const venue = db.prepare('SELECT * FROM venues WHERE id = ?').get(venueId);
          if (!venue) throw new HttpError(404, 'VENUE_NOT_FOUND', 'Venue not found');
          const body = await readJson(req);
          const opDate = String(body.operational_date || '');
          const startTime = String(body.start_time || '');
          const endTime = String(body.end_time || '');
          const shiftLabel = String(body.shift_label || '').trim().slice(0, 60);
          const note = String(body.note || '').trim().slice(0, 300);
          const employeeIds = Array.isArray(body.employee_ids) ? [...new Set(body.employee_ids.map(String))] : [];
          if (!isValidDateStr(opDate) || !isValidTimeStr(startTime) || !isValidTimeStr(endTime)) {
            throw new ValidationError('INVALID_DATETIME', 'Valid operational_date, start_time, and end_time required');
          }
          const interval = buildShiftInterval(opDate, startTime, endTime, venue.timezone || DEFAULT_TIMEZONE);
          const conflictPolicy = getSettingValue(db, 'shift_conflict_policy', 'block');

          const shiftId = `shift-${randomUUID()}`;
          const ts = nowIso();
          const warnings = [];
          withTransaction(db, () => {
            for (const eid of employeeIds) {
              const emp = db.prepare("SELECT id, first_name, last_name FROM employees WHERE id = ? AND status = 'active'").get(eid);
              if (!emp) throw new HttpError(404, 'EMPLOYEE_NOT_FOUND', `Employee not found: ${eid}`);
              const overlaps = checkShiftOverlapForEmployee(db, eid, interval.plannedStartAt, interval.plannedEndAt);
              if (overlaps.length > 0) {
                const info = overlaps.map((o) => ({
                  shift_id: o.id,
                  operational_date: o.operational_date,
                  venue_name: hasVenueScope(user, o.venue_id) ? o.venue_name : null,
                  outside_scope: !hasVenueScope(user, o.venue_id),
                }));
                if (conflictPolicy === 'block') {
                  throw new HttpError(409, 'SHIFT_CONFLICT', 'Employee already assigned to an overlapping shift', {
                    employee_id: eid,
                    employee_name: `${emp.first_name} ${emp.last_name}`,
                    conflicts: info,
                  });
                }
                warnings.push({ employee_id: eid, conflicts: info });
              }
            }

            db.prepare(`
              INSERT INTO shifts (
                id, venue_id, operational_date, shift_label, planned_start_at, planned_end_at,
                status, note, created_by, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?)
            `).run(shiftId, venueId, interval.operationalDate, shiftLabel, interval.plannedStartAt, interval.plannedEndAt, note, user.id, ts, ts);

            const insA = db.prepare(`
              INSERT INTO shift_assignments (id, shift_id, venue_id, employee_id, role_in_shift, assigned_by, assigned_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `);
            for (const eid of employeeIds) {
              const uRow = db.prepare('SELECT role FROM users WHERE employee_id = ?').get(eid);
              const shiftRole = uRow && uRow.role === 'senior_master' ? 'senior_master' : 'master';
              insA.run(`asgn-${randomUUID()}`, shiftId, venueId, eid, shiftRole, user.id, ts);
            }

            audit(db, user, {
              actionType: 'shift.created',
              venueId,
              entityType: 'shift',
              entityId: shiftId,
              newValue: { operational_date: interval.operationalDate, start_time: startTime, end_time: endTime, shift_label: shiftLabel, employee_ids: employeeIds },
            });
          });
          return sendJson(res, 201, { ok: true, id: shiftId, warnings });
        }
      }

      const shiftMatch = match(/^\/api\/venues\/([^/]+)\/shifts\/([^/]+)$/);
      if (method === 'PATCH' && shiftMatch) {
        const [venueId, shiftId] = shiftMatch;
        const shift = db.prepare('SELECT * FROM shifts WHERE id = ? AND venue_id = ?').get(shiftId, venueId);
        if (!shift) throw new HttpError(404, 'SHIFT_NOT_FOUND', 'Shift not found');
        const body = await readJson(req);

        // Status transitions (close / reopen / open)
        if (body.status !== undefined) {
          const nextStatus = String(body.status);
          const allowed = ['planned', 'open', 'awaiting_final_report', 'submitted_for_review', 'closed', 'needs_correction'];
          if (!allowed.includes(nextStatus)) throw new ValidationError('INVALID_STATUS', 'Invalid shift status');
          if (nextStatus === 'closed' || nextStatus === 'needs_correction') {
            requirePerm(user, 'shifts:close', venueId);
          } else {
            requirePerm(user, 'shifts:write', venueId);
          }
          const ts = nowIso();
          db.prepare(`
            UPDATE shifts SET status = ?, closed_by = ?, closed_at = ?, updated_at = ?
            WHERE id = ?
          `).run(
            nextStatus,
            nextStatus === 'closed' ? user.id : shift.closed_by,
            nextStatus === 'closed' ? ts : shift.closed_at,
            ts,
            shiftId,
          );
          audit(db, user, {
            actionType: 'shift.status_changed',
            venueId,
            entityType: 'shift',
            entityId: shiftId,
            oldValue: { status: shift.status },
            newValue: { status: nextStatus },
            reason: String(body.reason || ''),
          });
          return sendJson(res, 200, { ok: true, status: nextStatus });
        }

        requirePerm(user, 'shifts:write', venueId);
        const venue = db.prepare('SELECT timezone FROM venues WHERE id = ?').get(venueId);
        let plannedStart = shift.planned_start_at;
        let plannedEnd = shift.planned_end_at;
        let opDate = shift.operational_date;
        if (body.start_time && body.end_time) {
          opDate = isValidDateStr(body.operational_date) ? body.operational_date : shift.operational_date;
          const interval = buildShiftInterval(opDate, body.start_time, body.end_time, venue.timezone || DEFAULT_TIMEZONE);
          plannedStart = interval.plannedStartAt;
          plannedEnd = interval.plannedEndAt;
        }
        const shiftLabel = body.shift_label !== undefined ? String(body.shift_label).trim().slice(0, 60) : shift.shift_label;
        const note = body.note !== undefined ? String(body.note).trim().slice(0, 300) : shift.note;
        const ts = nowIso();
        withTransaction(db, () => {
          db.prepare('UPDATE shifts SET operational_date=?, shift_label=?, planned_start_at=?, planned_end_at=?, note=?, updated_at=? WHERE id=?')
            .run(opDate, shiftLabel, plannedStart, plannedEnd, note, ts, shiftId);
          if (Array.isArray(body.employee_ids)) {
            const targetIds = [...new Set(body.employee_ids.map(String))];
            const conflictPolicy = getSettingValue(db, 'shift_conflict_policy', 'block');
            for (const eid of targetIds) {
              const overlaps = checkShiftOverlapForEmployee(db, eid, plannedStart, plannedEnd, shiftId);
              if (overlaps.length > 0 && conflictPolicy === 'block') {
                const info = overlaps.map((o) => ({
                  shift_id: o.id,
                  operational_date: o.operational_date,
                  venue_name: hasVenueScope(user, o.venue_id) ? o.venue_name : null,
                  outside_scope: !hasVenueScope(user, o.venue_id),
                }));
                throw new HttpError(409, 'SHIFT_CONFLICT', 'Overlapping shift conflict', { employee_id: eid, conflicts: info });
              }
            }
            const cur = db.prepare('SELECT employee_id FROM shift_assignments WHERE shift_id = ?').all(shiftId).map((r) => r.employee_id);
            const del = db.prepare('DELETE FROM shift_assignments WHERE shift_id = ? AND employee_id = ?');
            const ins = db.prepare(`
              INSERT OR IGNORE INTO shift_assignments (id, shift_id, venue_id, employee_id, role_in_shift, assigned_by, assigned_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `);
            for (const eid of cur) {
              if (!targetIds.includes(eid)) del.run(shiftId, eid);
            }
            for (const eid of targetIds) {
              if (!cur.includes(eid)) {
                const uRow = db.prepare('SELECT role FROM users WHERE employee_id = ?').get(eid);
                ins.run(`asgn-${randomUUID()}`, shiftId, venueId, eid, uRow && uRow.role === 'senior_master' ? 'senior_master' : 'master', user.id, ts);
              }
            }
            audit(db, user, {
              actionType: 'shift.assignments_updated',
              venueId,
              entityType: 'shift',
              entityId: shiftId,
              oldValue: { employee_ids: cur },
              newValue: { employee_ids: targetIds },
            });
          } else {
            audit(db, user, {
              actionType: 'shift.updated',
              venueId,
              entityType: 'shift',
              entityId: shiftId,
              oldValue: { planned_start_at: shift.planned_start_at, planned_end_at: shift.planned_end_at, shift_label: shift.shift_label },
              newValue: { planned_start_at: plannedStart, planned_end_at: plannedEnd, shift_label: shiftLabel },
            });
          }
        });
        return sendJson(res, 200, { ok: true });
      }

      // --- TRANSFERS (atomic same-scope & cross-LPR approval workflow!) ---
      if (method === 'GET' && pathname === '/api/transfers') {
        requireAuth(user);
        const vids = getAccessibleVenueIds(db, user);
        if (!vids.length) return sendJson(res, 200, { transfers: [] });
        const ph = vids.map(() => '?').join(',');
        const rows = db.prepare(`
          SELECT tr.*,
                 e.first_name || ' ' || e.last_name AS employee_name,
                 sv.name AS source_venue_name, tv.name AS target_venue_name,
                 ss.operational_date AS source_date, ts2.operational_date AS target_date,
                 u1.display_name AS requested_by_name
          FROM transfer_requests tr
          JOIN employees e ON e.id = tr.employee_id
          JOIN venues sv ON sv.id = tr.source_venue_id
          JOIN venues tv ON tv.id = tr.target_venue_id
          JOIN shifts ss ON ss.id = tr.source_shift_id
          JOIN shifts ts2 ON ts2.id = tr.target_shift_id
          LEFT JOIN users u1 ON u1.id = tr.requested_by
          WHERE tr.source_venue_id IN (${ph}) OR tr.target_venue_id IN (${ph})
          ORDER BY tr.created_at DESC
          LIMIT 100
        `).all(...vids, ...vids);
        return sendJson(res, 200, { transfers: rows });
      }

      if (method === 'POST' && pathname === '/api/transfers') {
        requireAuth(user);
        if (!hasPerm(user, 'transfers:request') && !hasPerm(user, 'transfers:execute')) {
          throw new HttpError(403, 'FORBIDDEN', 'Cannot create transfers');
        }
        const body = await readJson(req);
        const employeeId = String(body.employee_id || '');
        const sourceShiftId = String(body.source_shift_id || '');
        const targetShiftId = String(body.target_shift_id || '');
        const reason = String(body.reason || '').trim().slice(0, 300);

        const srcShift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(sourceShiftId);
        const dstShift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(targetShiftId);
        if (!srcShift || !dstShift) throw new HttpError(404, 'SHIFT_NOT_FOUND', 'Source or target shift not found');
        if (srcShift.id === dstShift.id) throw new ValidationError('SAME_SHIFT', 'Source and target shifts must differ');

        const canSrc = hasVenueScope(user, srcShift.venue_id);
        const canDst = hasVenueScope(user, dstShift.venue_id);
        if (!canSrc && !canDst && !hasPerm(user, 'transfers:escalate')) {
          throw new HttpError(403, 'OUT_OF_SCOPE', 'Neither venue is in your scope');
        }
        const asgn = db.prepare('SELECT * FROM shift_assignments WHERE shift_id = ? AND employee_id = ?').get(sourceShiftId, employeeId);
        if (!asgn) throw new HttpError(404, 'ASSIGNMENT_NOT_FOUND', 'Employee is not assigned to the source shift');

        const sameScope = canSrc && canDst && (hasPerm(user, 'transfers:execute') || user.role === 'owner');
        const trId = `tr-${randomUUID()}`;
        const ts = nowIso();

        if (sameScope) {
          // Single atomic transaction! Both calendars update together or nothing changes.
          withTransaction(db, () => {
            const overlaps = checkShiftOverlapForEmployee(db, employeeId, dstShift.planned_start_at, dstShift.planned_end_at, sourceShiftId);
            if (overlaps.length > 0 && getSettingValue(db, 'shift_conflict_policy', 'block') === 'block') {
              throw new HttpError(409, 'SHIFT_CONFLICT', 'Employee has an overlapping shift at target time');
            }
            db.prepare('DELETE FROM shift_assignments WHERE shift_id = ? AND employee_id = ?').run(sourceShiftId, employeeId);
            db.prepare(`
              INSERT INTO shift_assignments (id, shift_id, venue_id, employee_id, role_in_shift, assigned_by, assigned_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(`asgn-${randomUUID()}`, targetShiftId, dstShift.venue_id, employeeId, asgn.role_in_shift, user.id, ts);
            db.prepare(`
              INSERT INTO transfer_requests (
                id, employee_id, source_shift_id, source_venue_id, target_shift_id, target_venue_id,
                transfer_type, reason, status, source_approved_by, source_approved_at,
                target_approved_by, target_approved_at, requested_by, created_at, completed_at
              ) VALUES (?, ?, ?, ?, ?, ?, 'same_scope', ?, 'completed', ?, ?, ?, ?, ?, ?, ?)
            `).run(trId, employeeId, sourceShiftId, srcShift.venue_id, targetShiftId, dstShift.venue_id, reason, user.id, ts, user.id, ts, user.id, ts, ts);
            audit(db, user, {
              actionType: 'transfer.completed',
              venueId: srcShift.venue_id,
              entityType: 'transfer_request',
              entityId: trId,
              oldValue: { shift_id: sourceShiftId, venue_id: srcShift.venue_id, employee_id: employeeId },
              newValue: { shift_id: targetShiftId, venue_id: dstShift.venue_id, employee_id: employeeId },
              reason,
            });
          });
          return sendJson(res, 201, { ok: true, id: trId, status: 'completed', transfer_type: 'same_scope' });
        }

        // Cross-LPR: schedule does NOT change until BOTH sides approve (or Owner/escalator decides)!
        withTransaction(db, () => {
          db.prepare(`
            INSERT INTO transfer_requests (
              id, employee_id, source_shift_id, source_venue_id, target_shift_id, target_venue_id,
              transfer_type, reason, status, source_approved_by, source_approved_at,
              target_approved_by, target_approved_at, requested_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'cross_lpr', ?, 'pending', ?, ?, ?, ?, ?, ?)
          `).run(
            trId, employeeId, sourceShiftId, srcShift.venue_id, targetShiftId, dstShift.venue_id, reason,
            canSrc ? user.id : null, canSrc ? ts : null,
            canDst ? user.id : null, canDst ? ts : null,
            user.id, ts,
          );
          audit(db, user, {
            actionType: 'transfer.requested',
            venueId: srcShift.venue_id,
            entityType: 'transfer_request',
            entityId: trId,
            newValue: { employee_id: employeeId, source_venue_id: srcShift.venue_id, target_venue_id: dstShift.venue_id },
            reason,
          });
        });
        return sendJson(res, 201, { ok: true, id: trId, status: 'pending', transfer_type: 'cross_lpr' });
      }

      const trDecideMatch = match(/^\/api\/transfers\/([^/]+)\/decide$/);
      if (method === 'POST' && trDecideMatch) {
        requireAuth(user);
        const [trId] = trDecideMatch;
        const body = await readJson(req);
        const decision = body.decision === 'approve' || body.decision === 'approved' ? 'approve' : body.decision === 'reject' || body.decision === 'rejected' ? 'reject' : null;
        if (!decision) throw new ValidationError('INVALID_DECISION', 'Decision must be approve or reject');
        const note = String(body.note || '').trim().slice(0, 300);

        const out = withTransaction(db, () => {
          const tr = db.prepare('SELECT * FROM transfer_requests WHERE id = ?').get(trId);
          if (!tr) throw new HttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer request not found');
          if (tr.status !== 'pending') throw new HttpError(409, 'ALREADY_DECIDED', 'Transfer request already decided');
          const canSrc = hasVenueScope(user, tr.source_venue_id) && hasPerm(user, 'transfers:decide');
          const canDst = hasVenueScope(user, tr.target_venue_id) && hasPerm(user, 'transfers:decide');
          const canEsc = hasPerm(user, 'transfers:escalate');
          if (!canSrc && !canDst && !canEsc) {
            throw new HttpError(403, 'FORBIDDEN', 'Not authorized to decide this transfer');
          }
          const ts = nowIso();
          if (decision === 'reject') {
            db.prepare('UPDATE transfer_requests SET status = ?, decided_note = ? WHERE id = ?').run('rejected', note, trId);
            audit(db, user, {
              actionType: 'transfer.rejected',
              venueId: tr.source_venue_id,
              entityType: 'transfer_request',
              entityId: trId,
              decision: 'rejected',
              reason: note,
            });
            return { status: 'rejected' };
          }

          let srcBy = tr.source_approved_by;
          let srcAt = tr.source_approved_at;
          let dstBy = tr.target_approved_by;
          let dstAt = tr.target_approved_at;
          let escBy = tr.escalated_by;
          if (canSrc && !srcBy) { srcBy = user.id; srcAt = ts; }
          if (canDst && !dstBy) { dstBy = user.id; dstAt = ts; }
          if (canEsc && (body.escalate === true || user.role === 'owner')) {
            if (!srcBy) { srcBy = user.id; srcAt = ts; }
            if (!dstBy) { dstBy = user.id; dstAt = ts; }
            escBy = user.id;
          }

          if (srcBy && dstBy) {
            const asgn = db.prepare('SELECT * FROM shift_assignments WHERE shift_id = ? AND employee_id = ?').get(tr.source_shift_id, tr.employee_id);
            if (!asgn) throw new HttpError(409, 'ASSIGNMENT_MISSING', 'Employee is no longer assigned to source shift');
            const dstShift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(tr.target_shift_id);
            const overlaps = checkShiftOverlapForEmployee(db, tr.employee_id, dstShift.planned_start_at, dstShift.planned_end_at, tr.source_shift_id);
            if (overlaps.length > 0 && getSettingValue(db, 'shift_conflict_policy', 'block') === 'block') {
              throw new HttpError(409, 'SHIFT_CONFLICT', 'Overlapping shift conflict at target time');
            }
            db.prepare('DELETE FROM shift_assignments WHERE shift_id = ? AND employee_id = ?').run(tr.source_shift_id, tr.employee_id);
            db.prepare(`
              INSERT INTO shift_assignments (id, shift_id, venue_id, employee_id, role_in_shift, assigned_by, assigned_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(`asgn-${randomUUID()}`, tr.target_shift_id, tr.target_venue_id, tr.employee_id, asgn.role_in_shift, user.id, ts);
            db.prepare(`
              UPDATE transfer_requests
              SET status='completed', source_approved_by=?, source_approved_at=?, target_approved_by=?, target_approved_at=?, escalated_by=?, decided_note=?, completed_at=?
              WHERE id=?
            `).run(srcBy, srcAt, dstBy, dstAt, escBy, note, ts, trId);
            audit(db, user, {
              actionType: 'transfer.completed',
              venueId: tr.source_venue_id,
              entityType: 'transfer_request',
              entityId: trId,
              oldValue: { shift_id: tr.source_shift_id, venue_id: tr.source_venue_id, employee_id: tr.employee_id },
              newValue: { shift_id: tr.target_shift_id, venue_id: tr.target_venue_id, employee_id: tr.employee_id },
              decision: 'approved',
              reason: note,
            });
            return { status: 'completed' };
          }

          db.prepare(`
            UPDATE transfer_requests
            SET source_approved_by=?, source_approved_at=?, target_approved_by=?, target_approved_at=?, decided_note=?
            WHERE id=?
          `).run(srcBy, srcAt, dstBy, dstAt, note, trId);
          audit(db, user, {
            actionType: 'transfer.partially_approved',
            venueId: canSrc ? tr.source_venue_id : tr.target_venue_id,
            entityType: 'transfer_request',
            entityId: trId,
            decision: 'partial',
            reason: note,
          });
          return { status: 'pending', source_approved: Boolean(srcBy), target_approved: Boolean(dstBy) };
        });

        return sendJson(res, 200, { ok: true, ...out });
      }

      // --- HOOKAH RECORDS & RECONCILIATION ---
      const venueHookahsMatch = match(/^\/api\/venues\/([^/]+)\/hookahs$/);
      if (venueHookahsMatch) {
        const [venueId] = venueHookahsMatch;
        if (method === 'GET') {
          requireVenueOpen(db, user, venueId);
          const venue = db.prepare('SELECT timezone FROM venues WHERE id = ?').get(venueId);
          const period = resolvePeriod(query, venue ? venue.timezone : DEFAULT_TIMEZONE);
          const shiftId = query.get('shift_id');
          const params = [venueId, period.from, period.to];
          let extra = '';
          if (shiftId) {
            extra += ' AND hr.shift_id = ?';
            params.push(shiftId);
          }
          // Masters see their own records unless user can read venue analytics/management.
          if (!hasPerm(user, 'analytics:read') || !hasVenueScope(user, venueId)) {
            extra += ' AND hr.employee_id = ?';
            params.push(user.employee_id || '__none__');
          }
          const records = db.prepare(`
            SELECT hr.*,
                   e.first_name || ' ' || e.last_name AS employee_name,
                   u.display_name AS author_name,
                   cr.id AS pending_request_id, cr.requested_qty AS pending_requested_qty, cr.reason AS pending_reason,
                   ag.color_hex AS group_color
            FROM hookah_records hr
            JOIN employees e ON e.id = hr.employee_id
            LEFT JOIN users u ON u.id = hr.created_by
            LEFT JOIN accounting_groups ag ON ag.id = hr.group_id_snapshot
            LEFT JOIN cancellation_requests cr ON cr.record_id = hr.id AND cr.status = 'pending'
            WHERE hr.venue_id = ? AND hr.operational_date BETWEEN ? AND ?${extra}
            ORDER BY hr.created_at DESC
            LIMIT 250
          `).all(...params);
          return sendJson(res, 200, { period, records });
        }

        if (method === 'POST') {
          requireVenueOpen(db, user, venueId);
          const body = await readJson(req);
          const idemKey = String(req.headers['idempotency-key'] || body.idempotency_key || '').trim() || null;
          const endpoint = `POST /api/venues/${venueId}/hookahs`;

          const resObj = withTransaction(db, () => {
            const cached = checkIdempotency(db, idemKey, user.id, endpoint);
            if (cached) return { ...cached, replayed: true };

            const shiftId = String(body.shift_id || '');
            const positionId = String(body.position_id || '');
            const qty = parsePositiveInt(body.qty, 'INVALID_QTY');
            const shift = db.prepare('SELECT * FROM shifts WHERE id = ? AND venue_id = ?').get(shiftId, venueId);
            if (!shift) throw new HttpError(404, 'SHIFT_NOT_FOUND', 'Shift not found at this venue');
            if (shift.status === 'closed') {
              throw new HttpError(409, 'SHIFT_CLOSED', 'Shift is closed. Open controlled correction first.');
            }

            const targetEmpId = body.employee_id ? String(body.employee_id) : user.employee_id;
            if (!targetEmpId) throw new ValidationError('EMPLOYEE_REQUIRED', 'Target employee is required');

            const isSelf = Boolean(user.employee_id && targetEmpId === user.employee_id);
            const entryReason = String(body.entry_reason || '').trim().slice(0, 300);

            if (isSelf) {
              if (!hasPerm(user, 'hookahs:log_self') && !hasPerm(user, 'hookahs:log_for_others')) {
                throw new HttpError(403, 'FORBIDDEN', 'No permission to log hookahs');
              }
              // Master/senior master must be assigned to this shift (no silent stray entry!).
              if (!hasPerm(user, 'hookahs:log_for_others') && !isAssignedToShift(db, user.employee_id, shiftId)) {
                throw new HttpError(403, 'NOT_ASSIGNED_TO_SHIFT', 'You are not assigned to this shift');
              }
            } else {
              // Explicitly enforces: senior_master CANNOT log for others automatically!
              requirePerm(user, 'hookahs:log_for_others', venueId);
              if (entryReason.length < 3) {
                throw new ValidationError('REASON_REQUIRED', 'Reason is required when logging for another employee');
              }
            }

            const empExists = db.prepare('SELECT id, first_name, last_name FROM employees WHERE id = ?').get(targetEmpId);
            if (!empExists) throw new HttpError(404, 'EMPLOYEE_NOT_FOUND', 'Employee not found');

            const setting = getLatestSingleSetting(db, venueId, positionId);
            if (!setting || !setting.is_active || !setting.position_active) {
              throw new HttpError(400, 'POSITION_UNAVAILABLE', 'Position is not active at this venue');
            }
            // NULL price is strictly distinct from explicit 0 AZN!
            if (setting.price_qepik === null || setting.price_qepik === undefined) {
              throw new HttpError(400, 'PRICE_NOT_SET', 'Price is not set for this techcard position');
            }

            const ts = nowIso();
            const serviceAt = body.service_at && !Number.isNaN(Date.parse(body.service_at)) ? new Date(body.service_at).toISOString() : ts;
            const recId = `hr-${randomUUID()}`;
            const snapshotName = setting.local_name_ru || setting.base_name_ru;

            db.prepare(`
              INSERT INTO hookah_records (
                id, venue_id, shift_id, employee_id, created_by, entry_reason,
                position_id, settings_version_id, position_name_snapshot, group_id_snapshot,
                currency, unit_price_qepik, unit_norm_dg, original_qty, active_qty, cancelled_qty,
                source, final_report_id, operational_date, service_at, status, idempotency_key, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'operational', NULL, ?, ?, 'active', ?, ?)
            `).run(
              recId, venueId, shiftId, targetEmpId, user.id, entryReason,
              positionId, setting.id, snapshotName, setting.group_id,
              setting.currency, Number(setting.price_qepik), Number(setting.norm_dg),
              qty, qty, shift.operational_date, serviceAt, idemKey || `auto-${recId}`, ts,
            );

            if (shift.status === 'planned') {
              db.prepare("UPDATE shifts SET status = 'open', actual_start_at = COALESCE(actual_start_at, ?), updated_at = ? WHERE id = ?")
                .run(ts, ts, shiftId);
            }

            audit(db, user, {
              actionType: isSelf ? 'hookah.logged' : 'hookah.logged_for_other',
              venueId,
              entityType: 'hookah_record',
              entityId: recId,
              newValue: {
                shift_id: shiftId,
                employee_id: targetEmpId,
                position_id: positionId,
                qty,
                unit_price_qepik: Number(setting.price_qepik),
                unit_norm_dg: Number(setting.norm_dg),
                settings_version_id: setting.id,
                source: 'operational',
              },
              reason: entryReason,
            });

            const payload = {
              ok: true,
              id: recId,
              qty,
              operational_date: shift.operational_date,
              unit_price_qepik: Number(setting.price_qepik),
              unit_norm_dg: Number(setting.norm_dg),
              amount_qepik: qty * Number(setting.price_qepik),
              consumption_dg: qty * Number(setting.norm_dg),
            };
            saveIdempotency(db, idemKey, user.id, endpoint, 201, payload);
            return { statusCode: 201, data: payload, replayed: false };
          });

          return sendJson(res, resObj.statusCode, resObj.data, resObj.replayed ? { 'X-Idempotent-Replay': '1' } : {});
        }
      }

      // Shift reconciliation preview (Variant B — 31.1)
      const reconGetMatch = match(/^\/api\/venues\/([^/]+)\/shifts\/([^/]+)\/reconciliation$/);
      if (method === 'GET' && reconGetMatch) {
        const [venueId, shiftId] = reconGetMatch;
        requireVenueOpen(db, user, venueId);
        const shift = db.prepare('SELECT * FROM shifts WHERE id = ? AND venue_id = ?').get(shiftId, venueId);
        if (!shift) throw new HttpError(404, 'SHIFT_NOT_FOUND', 'Shift not found');
        const targetEmpId = query.get('employee_id') || user.employee_id;
        if (!targetEmpId) throw new ValidationError('EMPLOYEE_REQUIRED', 'employee_id is required');
        if (targetEmpId !== user.employee_id && !(hasPerm(user, 'hookahs:log_for_others') && hasVenueScope(user, venueId))) {
          throw new HttpError(403, 'FORBIDDEN', 'Cannot view another employee reconciliation');
        }
        const techcards = getLatestTechcardSettings(db, venueId).filter((t) => t.is_active && t.position_active);
        const rows = techcards.map((t) => {
          const agg = db.prepare(`
            SELECT COALESCE(SUM(active_qty), 0) AS active_sum
            FROM hookah_records
            WHERE shift_id = ? AND employee_id = ? AND position_id = ?
          `).get(shiftId, targetEmpId, t.position_id);
          const pendingAgg = db.prepare(`
            SELECT COALESCE(SUM(cr.requested_qty), 0) AS pending_sum
            FROM cancellation_requests cr
            JOIN hookah_records hr ON hr.id = cr.record_id
            WHERE cr.status = 'pending' AND hr.shift_id = ? AND hr.employee_id = ? AND hr.position_id = ?
          `).get(shiftId, targetEmpId, t.position_id);
          const activeRecords = db.prepare(`
            SELECT id, active_qty, original_qty, unit_price_qepik, unit_norm_dg, source, service_at, created_at
            FROM hookah_records
            WHERE shift_id = ? AND employee_id = ? AND position_id = ? AND active_qty > 0
            ORDER BY created_at ASC
          `).all(shiftId, targetEmpId, t.position_id);
          return {
            position_id: t.position_id,
            group_id: t.group_id,
            name_ru: t.name_ru,
            name_az: t.name_az,
            price_qepik: t.price_qepik,
            norm_dg: t.norm_dg,
            already_registered: Number(agg.active_sum || 0),
            pending_cancel_qty: Number(pendingAgg.pending_sum || 0),
            active_records: activeRecords,
          };
        });
        return sendJson(res, 200, { shift, employee_id: targetEmpId, rows });
      }

      // Shift reconciliation submit (Variant B — server recalculates diff inside BEGIN IMMEDIATE!)
      const reconPostMatch = match(/^\/api\/venues\/([^/]+)\/shifts\/([^/]+)\/reconcile$/);
      if (method === 'POST' && reconPostMatch) {
        const [venueId, shiftId] = reconPostMatch;
        requireVenueOpen(db, user, venueId);
        const body = await readJson(req);
        const idemKey = String(req.headers['idempotency-key'] || body.idempotency_key || '').trim() || null;
        const endpoint = `POST /api/venues/${venueId}/shifts/${shiftId}/reconcile`;

        const resObj = withTransaction(db, () => {
          const cached = checkIdempotency(db, idemKey, user.id, endpoint);
          if (cached) return { ...cached, replayed: true };

          const shift = db.prepare('SELECT * FROM shifts WHERE id = ? AND venue_id = ?').get(shiftId, venueId);
          if (!shift) throw new HttpError(404, 'SHIFT_NOT_FOUND', 'Shift not found');
          if (shift.status === 'closed') {
            throw new HttpError(409, 'SHIFT_CLOSED', 'Shift is closed. Open controlled correction first.');
          }
          const targetEmpId = body.employee_id ? String(body.employee_id) : user.employee_id;
          if (!targetEmpId) throw new ValidationError('EMPLOYEE_REQUIRED', 'Target employee required');
          const isSelf = Boolean(user.employee_id && targetEmpId === user.employee_id);
          if (isSelf) {
            if (!hasPerm(user, 'hookahs:log_self') && !hasPerm(user, 'hookahs:log_for_others')) {
              throw new HttpError(403, 'FORBIDDEN', 'No permission');
            }
            if (!hasPerm(user, 'hookahs:log_for_others') && !isAssignedToShift(db, user.employee_id, shiftId)) {
              throw new HttpError(403, 'NOT_ASSIGNED_TO_SHIFT', 'You are not assigned to this shift');
            }
          } else {
            requirePerm(user, 'hookahs:log_for_others', venueId);
          }

          const items = Array.isArray(body.items) ? body.items : [];
          if (!items.length) throw new ValidationError('EMPTY_ITEMS', 'At least one category row required');

          const ts = nowIso();
          const reportId = `fr-${randomUUID()}`;
          const createdRecords = [];
          const unchanged = [];
          const needsAdjustment = [];
          const reportRows = [];

          // Pre-create report row only when we know we'll commit cleanly.
          for (const rawItem of items) {
            const positionId = String(rawItem.position_id || '');
            const actualTotal = parseNonNegativeInt(rawItem.actual_total, 'INVALID_ACTUAL_TOTAL');
            const already = Number(db.prepare(`
              SELECT COALESCE(SUM(active_qty), 0) AS s
              FROM hookah_records
              WHERE shift_id = ? AND employee_id = ? AND position_id = ?
            `).get(shiftId, targetEmpId, positionId).s || 0);
            const diff = actualTotal - already;
            reportRows.push({ position_id: positionId, already_registered: already, actual_total: actualTotal, diff });
          }

          const hasNegative = reportRows.some((r) => r.diff < 0);
          db.prepare(`
            INSERT INTO final_reports (id, shift_id, employee_id, venue_id, submitted_by, status, rows_json, idempotency_key, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            reportId, shiftId, targetEmpId, venueId, user.id,
            hasNegative ? 'needs_adjustment' : 'submitted',
            JSON.stringify(reportRows), idemKey || `auto-${reportId}`, ts,
          );

          for (const r of reportRows) {
            if (r.diff > 0) {
              const setting = getLatestSingleSetting(db, venueId, r.position_id);
              if (!setting || !setting.is_active || !setting.position_active) {
                throw new HttpError(400, 'POSITION_UNAVAILABLE', `Position not active: ${r.position_id}`);
              }
              if (setting.price_qepik === null || setting.price_qepik === undefined) {
                throw new HttpError(400, 'PRICE_NOT_SET', `Price not set for position: ${r.position_id}`);
              }
              const recId = `hr-${randomUUID()}`;
              const snapshotName = setting.local_name_ru || setting.base_name_ru;
              db.prepare(`
                INSERT INTO hookah_records (
                  id, venue_id, shift_id, employee_id, created_by, entry_reason,
                  position_id, settings_version_id, position_name_snapshot, group_id_snapshot,
                  currency, unit_price_qepik, unit_norm_dg, original_qty, active_qty, cancelled_qty,
                  source, final_report_id, operational_date, service_at, status, idempotency_key, created_at
                ) VALUES (?, ?, ?, ?, ?, 'Final shift reconciliation', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'reconciliation', ?, ?, ?, 'active', ?, ?)
              `).run(
                recId, venueId, shiftId, targetEmpId, user.id,
                r.position_id, setting.id, snapshotName, setting.group_id,
                setting.currency, Number(setting.price_qepik), Number(setting.norm_dg),
                r.diff, r.diff, reportId, shift.operational_date, ts, `recon-${recId}`, ts,
              );
              createdRecords.push({ record_id: recId, position_id: r.position_id, added_qty: r.diff });
            } else if (r.diff === 0) {
              unchanged.push({ position_id: r.position_id, total: r.actual_total });
            } else {
              // Never auto-delete! Return active records for explicit adjustment/cancellation request.
              const activeRecords = db.prepare(`
                SELECT id, active_qty, unit_price_qepik, source, service_at, created_at
                FROM hookah_records
                WHERE shift_id = ? AND employee_id = ? AND position_id = ? AND active_qty > 0
                ORDER BY created_at DESC
              `).all(shiftId, targetEmpId, r.position_id);
              needsAdjustment.push({
                position_id: r.position_id,
                already_registered: r.already_registered,
                actual_total: r.actual_total,
                diff: r.diff,
                active_records: activeRecords,
              });
            }
          }

          if (!hasNegative && ['planned', 'open', 'awaiting_final_report'].includes(shift.status)) {
            db.prepare("UPDATE shifts SET status = 'submitted_for_review', updated_at = ? WHERE id = ?").run(ts, shiftId);
          }

          audit(db, user, {
            actionType: 'hookah.reconciled',
            venueId,
            entityType: 'final_report',
            entityId: reportId,
            newValue: { shift_id: shiftId, employee_id: targetEmpId, created: createdRecords, unchanged, needs_adjustment_count: needsAdjustment.length },
          });

          const payload = {
            ok: true,
            report_id: reportId,
            created_records: createdRecords,
            unchanged,
            needs_adjustment: needsAdjustment,
          };
          saveIdempotency(db, idemKey, user.id, endpoint, 200, payload);
          return { statusCode: 200, data: payload, replayed: false };
        });

        return sendJson(res, resObj.statusCode, resObj.data, resObj.replayed ? { 'X-Idempotent-Replay': '1' } : {});
      }

      // --- CANCELLATION REQUESTS (with partial cancellation & strict no self-approval) ---
      if (method === 'GET' && pathname === '/api/cancellations') {
        requireAuth(user);
        let rows;
        if (hasPerm(user, 'cancellations:decide')) {
          const vids = getAccessibleVenueIds(db, user);
          if (!vids.length) return sendJson(res, 200, { requests: [] });
          const ph = vids.map(() => '?').join(',');
          rows = db.prepare(`
            SELECT cr.*,
                   hr.position_name_snapshot, hr.group_id_snapshot, hr.original_qty, hr.active_qty, hr.cancelled_qty,
                   hr.unit_price_qepik, hr.status AS record_status, hr.operational_date, hr.service_at,
                   v.name AS venue_name,
                   e.first_name || ' ' || e.last_name AS employee_name,
                   u1.display_name AS requested_by_name,
                   u2.display_name AS decided_by_name
            FROM cancellation_requests cr
            JOIN hookah_records hr ON hr.id = cr.record_id
            JOIN venues v ON v.id = cr.venue_id
            JOIN employees e ON e.id = hr.employee_id
            LEFT JOIN users u1 ON u1.id = cr.requested_by
            LEFT JOIN users u2 ON u2.id = cr.decided_by
            WHERE cr.venue_id IN (${ph})
            ORDER BY CASE WHEN cr.status='pending' THEN 0 ELSE 1 END, cr.created_at DESC
            LIMIT 200
          `).all(...vids);
        } else {
          rows = db.prepare(`
            SELECT cr.*,
                   hr.position_name_snapshot, hr.group_id_snapshot, hr.original_qty, hr.active_qty, hr.cancelled_qty,
                   hr.unit_price_qepik, hr.status AS record_status, hr.operational_date, hr.service_at,
                   v.name AS venue_name,
                   e.first_name || ' ' || e.last_name AS employee_name,
                   u1.display_name AS requested_by_name,
                   u2.display_name AS decided_by_name
            FROM cancellation_requests cr
            JOIN hookah_records hr ON hr.id = cr.record_id
            JOIN venues v ON v.id = cr.venue_id
            JOIN employees e ON e.id = hr.employee_id
            LEFT JOIN users u1 ON u1.id = cr.requested_by
            LEFT JOIN users u2 ON u2.id = cr.decided_by
            WHERE cr.requested_by = ? OR hr.employee_id = ?
            ORDER BY cr.created_at DESC
            LIMIT 100
          `).all(user.id, user.employee_id || '__none__');
        }
        return sendJson(res, 200, { requests: rows });
      }

      if (method === 'POST' && pathname === '/api/cancellations') {
        requireAuth(user);
        const body = await readJson(req);
        const recordId = String(body.record_id || '');
        const reason = String(body.reason || '').trim().slice(0, 400);
        if (reason.length < 3) throw new ValidationError('REASON_REQUIRED', 'Cancellation reason is mandatory');

        const reqId = `creq-${randomUUID()}`;
        const out = withTransaction(db, () => {
          const rec = db.prepare('SELECT * FROM hookah_records WHERE id = ?').get(recordId);
          if (!rec) throw new HttpError(404, 'RECORD_NOT_FOUND', 'Hookah record not found');
          if (rec.active_qty <= 0 || rec.status === 'cancelled') {
            throw new HttpError(409, 'ALREADY_CANCELLED', 'Record is already cancelled');
          }
          const isOwn = (user.employee_id && rec.employee_id === user.employee_id) || rec.created_by === user.id;
          if (!isOwn && !(hasPerm(user, 'cancellations:request') && hasVenueScope(user, rec.venue_id))) {
            throw new HttpError(403, 'FORBIDDEN', 'Cannot request cancellation for another employee record');
          }
          const requestedQty = body.requested_qty !== undefined ? parsePositiveInt(body.requested_qty) : rec.active_qty;
          if (requestedQty > rec.active_qty) {
            throw new ValidationError('QTY_EXCEEDS_ACTIVE', 'Requested quantity exceeds active quantity');
          }
          const existing = db.prepare("SELECT id FROM cancellation_requests WHERE record_id = ? AND status = 'pending'").get(recordId);
          if (existing) {
            throw new HttpError(409, 'CANCELLATION_ALREADY_PENDING', 'A pending cancellation request already exists for this record');
          }
          const ts = nowIso();
          db.prepare(`
            INSERT INTO cancellation_requests (id, record_id, venue_id, requested_qty, reason, status, requested_by, created_at)
            VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
          `).run(reqId, recordId, rec.venue_id, requestedQty, reason, user.id, ts);
          audit(db, user, {
            actionType: 'cancellation.requested',
            venueId: rec.venue_id,
            entityType: 'cancellation_request',
            entityId: reqId,
            newValue: { record_id: recordId, requested_qty: requestedQty, active_qty: rec.active_qty },
            reason,
          });
          return { id: reqId, record_id: recordId, requested_qty: requestedQty, status: 'pending' };
        });
        return sendJson(res, 201, { ok: true, ...out });
      }

      const cancelDecideMatch = match(/^\/api\/cancellations\/([^/]+)\/decide$/);
      if (method === 'POST' && cancelDecideMatch) {
        requireAuth(user);
        const [reqId] = cancelDecideMatch;
        const body = await readJson(req);
        const decision = body.decision === 'approved' || body.decision === 'approve' ? 'approved'
          : body.decision === 'rejected' || body.decision === 'reject' ? 'rejected'
          : null;
        if (!decision) throw new ValidationError('INVALID_DECISION', 'Decision must be approved or rejected');
        const note = String(body.decision_note || body.note || '').trim().slice(0, 400);

        const result = withTransaction(db, () => {
          const creq = db.prepare('SELECT * FROM cancellation_requests WHERE id = ?').get(reqId);
          if (!creq) throw new HttpError(404, 'REQUEST_NOT_FOUND', 'Cancellation request not found');
          // Strict server-side RBAC: senior_master and master are NOT allowed!
          requirePerm(user, 'cancellations:decide', creq.venue_id);
          if (creq.status !== 'pending') throw new HttpError(409, 'ALREADY_DECIDED', 'Request already decided');
          const rec = db.prepare('SELECT * FROM hookah_records WHERE id = ?').get(creq.record_id);
          // Strict no self-approval rule (31.3)
          if (creq.requested_by === user.id || rec.created_by === user.id) {
            throw new HttpError(403, 'SELF_APPROVAL_FORBIDDEN', 'Cannot approve or decide your own cancellation request');
          }
          const ts = nowIso();
          if (decision === 'rejected') {
            db.prepare(`
              UPDATE cancellation_requests SET status='rejected', decided_by=?, decision_note=?, decided_at=? WHERE id=?
            `).run(user.id, note, ts, reqId);
            audit(db, user, {
              actionType: 'cancellation.rejected',
              venueId: creq.venue_id,
              entityType: 'cancellation_request',
              entityId: reqId,
              oldValue: { record_id: rec.id, active_qty: rec.active_qty },
              newValue: { record_id: rec.id, active_qty: rec.active_qty, request_status: 'rejected' },
              decision: 'rejected',
              reason: note,
            });
            return { status: 'rejected', remaining_active_qty: rec.active_qty, record_status: rec.status };
          }

          if (creq.requested_qty > rec.active_qty) {
            throw new HttpError(409, 'QTY_EXCEEDS_ACTIVE', 'Requested quantity exceeds current active quantity');
          }
          const nextActive = rec.active_qty - creq.requested_qty;
          const nextCancelled = rec.cancelled_qty + creq.requested_qty;
          const nextRecordStatus = nextActive === 0 ? 'cancelled' : 'active';
          db.prepare('UPDATE hookah_records SET active_qty=?, cancelled_qty=?, status=? WHERE id=?')
            .run(nextActive, nextCancelled, nextRecordStatus, rec.id);
          db.prepare(`
            UPDATE cancellation_requests SET status='approved', decided_by=?, decision_note=?, decided_at=? WHERE id=?
          `).run(user.id, note, ts, reqId);
          db.prepare(`
            INSERT INTO cancellation_events (id, request_id, record_id, qty_cancelled, remaining_active_qty, approved_by, reason, decision_note, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(`cev-${randomUUID()}`, reqId, rec.id, creq.requested_qty, nextActive, user.id, creq.reason, note, ts);
          audit(db, user, {
            actionType: 'cancellation.approved',
            venueId: creq.venue_id,
            entityType: 'hookah_record',
            entityId: rec.id,
            oldValue: { active_qty: rec.active_qty, cancelled_qty: rec.cancelled_qty, status: rec.status },
            newValue: { active_qty: nextActive, cancelled_qty: nextCancelled, status: nextRecordStatus, qty_cancelled: creq.requested_qty },
            decision: 'approved',
            reason: creq.reason,
          });
          return { status: 'approved', remaining_active_qty: nextActive, record_status: nextRecordStatus };
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      // --- VENUE ANALYTICS ---
      const venueAnalyticsMatch = match(/^\/api\/venues\/([^/]+)\/analytics$/);
      if (method === 'GET' && venueAnalyticsMatch) {
        const [venueId] = venueAnalyticsMatch;
        requireVenueOpen(db, user, venueId);
        const venue = db.prepare('SELECT timezone FROM venues WHERE id = ?').get(venueId);
        const period = resolvePeriod(query, venue ? venue.timezone : DEFAULT_TIMEZONE);
        const isMgr = hasPerm(user, 'analytics:read') && hasVenueScope(user, venueId);
        const analytics = computeAnalytics(db, [venueId], period.from, period.to, isMgr ? null : (user.employee_id || '__none__'));
        return sendJson(res, 200, { venue_id: venueId, scoped_to_self: !isMgr, ...analytics });
      }

      // --- GLOBAL EMPLOYEES DIRECTORY (NO duplicates, NO foreign venue leakage!) ---
      if (method === 'GET' && pathname === '/api/employees') {
        requirePerm(user, 'employees:read_directory');
        const q = String(query.get('q') || '').trim().toLowerCase();
        const dateParam = isValidDateStr(query.get('date')) ? query.get('date') : todayInTz(DEFAULT_TIMEZONE);
        const startParam = isValidTimeStr(query.get('start_time')) ? query.get('start_time') : '00:00';
        const endParam = isValidTimeStr(query.get('end_time')) ? query.get('end_time') : '23:59';
        const windowInterval = buildShiftInterval(dateParam, startParam, endParam, DEFAULT_TIMEZONE);

        const canManage = hasPerm(user, 'employees:manage');
        const emps = db.prepare(`
          SELECT e.*, u.id AS user_id, u.role, u.active AS user_active, u.permissions_json
          FROM employees e
          LEFT JOIN users u ON u.employee_id = e.id
          WHERE e.status = 'active'
          ORDER BY e.last_name ASC, e.first_name ASC
        `).all();

        const filtered = emps.filter((e) => {
          if (!q) return true;
          return `${e.first_name} ${e.last_name} ${e.employee_code}`.toLowerCase().includes(q);
        });

        const result = filtered.map((e) => {
          const shiftsOnWindow = db.prepare(`
            SELECT s.id, s.venue_id, s.operational_date, s.shift_label, s.planned_start_at, s.planned_end_at, v.name AS venue_name
            FROM shift_assignments sa
            JOIN shifts s ON s.id = sa.shift_id
            JOIN venues v ON v.id = s.venue_id
            WHERE sa.employee_id = ? AND s.status != 'closed'
          `).all(e.id).filter((s) => intervalsOverlap(windowInterval.plannedStartAt, windowInterval.plannedEndAt, s.planned_start_at, s.planned_end_at));

          const busy = shiftsOnWindow.length > 0;
          const first = shiftsOnWindow[0] || null;
          const inScope = first ? hasVenueScope(user, first.venue_id) : false;

          const scopes = (canManage && e.user_id)
            ? db.prepare('SELECT venue_id FROM user_venue_scopes WHERE user_id = ?').all(e.user_id).map((r) => r.venue_id)
            : undefined;

          return {
            id: e.id,
            employee_code: e.employee_code,
            first_name: e.first_name,
            last_name: e.last_name,
            full_name: `${e.first_name} ${e.last_name}`.trim(),
            position_title: e.position_title,
            role: e.role || 'master',
            user_id: e.user_id || null,
            user_active: e.user_id ? Boolean(e.user_active) : false,
            photo_file_id: e.photo_file_id || null,
            // Minimize personal data exposure (27.4)
            phone: canManage ? e.phone : undefined,
            residence: canManage ? e.residence : undefined,
            permissions: (canManage && e.user_id) ? safeJsonParse(e.permissions_json, []) : undefined,
            venue_ids: scopes,
            // Only two availability statuses: 'free' | 'busy' (no 'waiting' per 9.6!)
            availability: busy ? 'busy' : 'free',
            outside_scope: busy ? !inScope : false,
            // Foreign venue name is NEVER returned outside actor scope (4.7)!
            assigned_venue_id: busy && inScope ? first.venue_id : null,
            assigned_venue_name: busy && inScope ? first.venue_name : null,
          };
        });
        return sendJson(res, 200, {
          window: { date: dateParam, start_time: startParam, end_time: endParam },
          employees: result,
        });
      }

      // Create employee + optional invite code for "Я уже сотрудник"
      if (method === 'POST' && pathname === '/api/employees') {
        requirePerm(user, 'employees:manage');
        const body = await readJson(req);
        const firstName = String(body.first_name || '').trim();
        const lastName = String(body.last_name || '').trim();
        const phone = normalizePhone(body.phone);
        const residence = String(body.residence || '').trim();
        const positionTitle = String(body.position_title || 'Кальянный мастер').trim();
        if (firstName.length < 2 || lastName.length < 2 || !phone) {
          throw new ValidationError('INVALID_EMPLOYEE', 'First name, last name, and valid phone required');
        }
        const dup = db.prepare('SELECT id FROM employees WHERE phone = ?').get(phone);
        if (dup) throw new HttpError(409, 'EMPLOYEE_EXISTS', 'Employee with this phone already exists');

        const empId = `emp-${randomUUID()}`;
        const seq = Number(db.prepare('SELECT COUNT(*) AS c FROM employees').get().c) + 1;
        const code = `PK-${String(seq).padStart(4, '0')}`;
        const inviteCode = generateInviteCode();
        const ts = nowIso();
        withTransaction(db, () => {
          db.prepare(`
            INSERT INTO employees (id, employee_code, first_name, last_name, phone, residence, position_title, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
          `).run(empId, code, firstName.slice(0, 60), lastName.slice(0, 60), phone, residence.slice(0, 140), positionTitle.slice(0, 80), ts, ts);
          const invites = getSettingValue(db, 'employee_invites', {});
          invites[empId] = hashSecret(normalizeInviteCode(inviteCode));
          db.prepare('UPDATE settings SET value_json = ?, updated_at = ? WHERE key = ?')
            .run(JSON.stringify(invites), ts, 'employee_invites');
          audit(db, user, {
            actionType: 'employee.created',
            entityType: 'employee',
            entityId: empId,
            newValue: { employee_code: code, first_name: firstName, last_name: lastName, phone },
          });
        });
        // Invite code is shown once at creation time (not stored plaintext!).
        return sendJson(res, 201, { ok: true, id: empId, employee_code: code, invite_code: inviteCode });
      }

      const empDetailMatch = match(/^\/api\/employees\/([^/]+)$/);
      if (method === 'GET' && empDetailMatch) {
        const [empId] = empDetailMatch;
        requireAuth(user);
        const isSelf = user.employee_id === empId;
        if (!isSelf && !hasPerm(user, 'employees:read_directory')) {
          throw new HttpError(403, 'FORBIDDEN', 'Cannot view other employee profile');
        }
        const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(empId);
        if (!emp) throw new HttpError(404, 'EMPLOYEE_NOT_FOUND', 'Employee not found');
        const uRow = db.prepare('SELECT id, role, permissions_json, active, last_login_at FROM users WHERE employee_id = ?').get(empId);
        const canSeeContacts = isSelf || hasPerm(user, 'employees:manage');
        const canSeeStats = isSelf || hasPerm(user, 'analytics:read');
        const period = resolvePeriod(query, DEFAULT_TIMEZONE);
        const shifts = db.prepare(`
          SELECT s.id, s.venue_id, v.name AS venue_name, s.operational_date, s.shift_label,
                 s.planned_start_at, s.planned_end_at, s.status, sa.role_in_shift
          FROM shift_assignments sa
          JOIN shifts s ON s.id = sa.shift_id
          JOIN venues v ON v.id = s.venue_id
          WHERE sa.employee_id = ?
          ORDER BY s.planned_start_at DESC
          LIMIT 30
        `).all(empId).map((s) => {
          const inScope = isSelf || hasVenueScope(user, s.venue_id);
          return {
            ...s,
            venue_id: inScope ? s.venue_id : null,
            venue_name: inScope ? s.venue_name : null,
            outside_scope: !inScope,
          };
        });
        let stats = null;
        if (canSeeStats) {
          const vids = isSelf ? getAccessibleVenueIds(db, user) : getAccessibleVenueIds(db, user);
          if (vids.length) {
            const ph = vids.map(() => '?').join(',');
            const agg = db.prepare(`
              SELECT COALESCE(SUM(active_qty), 0) AS cnt, COALESCE(SUM(active_qty * unit_norm_dg), 0) AS cons
              FROM hookah_records
              WHERE employee_id = ? AND venue_id IN (${ph}) AND operational_date BETWEEN ? AND ?
            `).get(empId, ...vids, period.from, period.to);
            stats = { period, count: Number(agg.cnt || 0), consumption_dg: Number(agg.cons || 0) };
          } else {
            stats = { period, count: 0, consumption_dg: 0 };
          }
        }
        return sendJson(res, 200, {
          employee: {
            id: emp.id,
            employee_code: emp.employee_code,
            first_name: emp.first_name,
            last_name: emp.last_name,
            position_title: emp.position_title,
            photo_file_id: emp.photo_file_id || null,
            status: emp.status,
            phone: canSeeContacts ? emp.phone : undefined,
            residence: canSeeContacts ? emp.residence : undefined,
            role: uRow ? uRow.role : null,
            user_id: uRow ? uRow.id : null,
            user_active: uRow ? Boolean(uRow.active) : false,
            permissions: (hasPerm(user, 'employees:manage') && uRow) ? safeJsonParse(uRow.permissions_json, []) : undefined,
            venue_ids: (hasPerm(user, 'employees:manage') && uRow)
              ? db.prepare('SELECT venue_id FROM user_venue_scopes WHERE user_id = ?').all(uRow.id).map((r) => r.venue_id)
              : undefined,
            // PIN/secret is NEVER returned!
          },
          shifts,
          stats,
        });
      }

      // Reset employee PIN (never views old PIN!)
      const resetPinMatch = match(/^\/api\/employees\/([^/]+)\/reset-pin$/);
      if (method === 'POST' && resetPinMatch) {
        requirePerm(user, 'employees:manage');
        const [empId] = resetPinMatch;
        const body = await readJson(req);
        const uRow = db.prepare('SELECT * FROM users WHERE employee_id = ?').get(empId);
        if (!uRow) throw new HttpError(404, 'USER_NOT_FOUND', 'No linked user account for this employee');
        const tempPin = body.new_pin && /^\d{4,8}$/.test(String(body.new_pin))
          ? String(body.new_pin)
          : String(Math.floor(100000 + Math.random() * 900000));
        const ts = nowIso();
        withTransaction(db, () => {
          db.prepare('UPDATE users SET pin_hash=?, pin_enc=?, failed_attempts=0, locked_until=NULL, updated_at=? WHERE id=?')
            .run(hashSecret(tempPin), pinKey ? encryptPin(tempPin, pinKey) : null, ts, uRow.id);
          db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uRow.id);
          audit(db, user, {
            actionType: 'auth.pin_reset',
            entityType: 'user',
            entityId: uRow.id,
            reason: 'Authorized reset — sessions revoked',
          });
        });
        // Returned ONCE for out-of-band handover; stored strictly hashed!
        return sendJson(res, 200, { ok: true, temporary_pin: tempPin });
      }

      // Deactivate / restore employee + immediate session revocation!
      const empStatusMatch = match(/^\/api\/employees\/([^/]+)\/status$/);
      if (method === 'PATCH' && empStatusMatch) {
        requirePerm(user, 'employees:manage');
        const [empId] = empStatusMatch;
        const body = await readJson(req);
        const next = body.status === 'archived' || body.status === 'active' ? body.status : null;
        if (!next) throw new ValidationError('INVALID_STATUS', 'Status must be active or archived');
        const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(empId);
        if (!emp) throw new HttpError(404, 'EMPLOYEE_NOT_FOUND', 'Employee not found');
        if (user.employee_id === empId && next === 'archived') {
          throw new HttpError(400, 'CANNOT_DEACTIVATE_SELF', 'Cannot deactivate your own account');
        }
        const ts = nowIso();
        withTransaction(db, () => {
          db.prepare('UPDATE employees SET status=?, updated_at=? WHERE id=?').run(next, ts, empId);
          const uRow = db.prepare('SELECT id FROM users WHERE employee_id = ?').get(empId);
          if (uRow) {
            db.prepare('UPDATE users SET active=?, updated_at=? WHERE id=?').run(next === 'active' ? 1 : 0, ts, uRow.id);
            if (next === 'archived') {
              db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uRow.id);
            }
          }
          audit(db, user, {
            actionType: next === 'archived' ? 'employee.deactivated' : 'employee.restored',
            entityType: 'employee',
            entityId: empId,
            oldValue: { status: emp.status },
            newValue: { status: next },
          });
        });
        return sendJson(res, 200, { ok: true, status: next });
      }

      // Owner-only permanent employee deletion (frees phone number, wipes personal data & photo from disk!).
      const empDeleteMatch = match(/^\/api\/employees\/([^/]+)$/);
      if (method === 'DELETE' && empDeleteMatch) {
        requireAuth(user);
        if (user.role !== 'owner') {
          throw new HttpError(403, 'FORBIDDEN', 'Only owner can permanently delete an employee');
        }
        const [empId] = empDeleteMatch;
        if (user.employee_id === empId) {
          throw new HttpError(400, 'CANNOT_DEACTIVATE_SELF', 'Cannot delete your own account');
        }
        const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(empId);
        if (!emp) throw new HttpError(404, 'EMPLOYEE_NOT_FOUND', 'Employee not found');
        let fileToUnlink = null;
        const ts = nowIso();
        const mode = withTransaction(db, () => {
          const uRow = db.prepare('SELECT * FROM users WHERE employee_id = ?').get(empId);
          if (emp.photo_file_id) {
            const fRow = db.prepare('SELECT storage_name FROM files WHERE id = ?').get(emp.photo_file_id);
            if (fRow) fileToUnlink = path.resolve(uploadsDir, path.basename(fRow.storage_name));
          }
          if (uRow) {
            db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uRow.id);
            db.prepare('DELETE FROM user_venue_scopes WHERE user_id = ?').run(uRow.id);
          }
          // Remove pending invite code if any.
          const invites = getSettingValue(db, 'employee_invites', {});
          if (invites[empId]) {
            delete invites[empId];
            db.prepare('UPDATE settings SET value_json = ?, updated_at = ? WHERE key = ?')
              .run(JSON.stringify(invites), ts, 'employee_invites');
          }
          // Remove future/planned shift assignments so freed employee isn't stuck on schedules.
          db.prepare(`
            DELETE FROM shift_assignments
            WHERE employee_id = ? AND shift_id IN (SELECT id FROM shifts WHERE status = 'planned')
          `).run(empId);
          db.prepare("DELETE FROM transfer_requests WHERE status = 'pending' AND employee_id = ?").run(empId);

          const hasRec = db.prepare('SELECT 1 FROM hookah_records WHERE employee_id = ? LIMIT 1').get(empId)
            || db.prepare('SELECT 1 FROM shift_assignments WHERE employee_id = ? LIMIT 1').get(empId)
            || (uRow && (
              db.prepare('SELECT 1 FROM hookah_records WHERE created_by = ? LIMIT 1').get(uRow.id)
              || db.prepare('SELECT 1 FROM chat_messages WHERE sender_user_id = ? LIMIT 1').get(uRow.id)
              || db.prepare('SELECT 1 FROM cancellation_requests WHERE requested_by = ? OR decided_by = ? LIMIT 1').get(uRow.id, uRow.id)
              || db.prepare('SELECT 1 FROM final_reports WHERE submitted_by = ? LIMIT 1').get(uRow.id)
              || db.prepare('SELECT 1 FROM lpr_requests WHERE target_user_id = ? OR requested_by = ? OR decided_by = ? LIMIT 1').get(uRow.id, uRow.id, uRow.id)
              || db.prepare('SELECT 1 FROM transfer_requests WHERE requested_by = ? OR source_approved_by = ? OR target_approved_by = ? OR escalated_by = ? LIMIT 1').get(uRow.id, uRow.id, uRow.id, uRow.id)
            ));

          if (!hasRec) {
            db.prepare('DELETE FROM candidate_applications WHERE assigned_employee_id = ?').run(empId);
            if (uRow) db.prepare('DELETE FROM users WHERE id = ?').run(uRow.id);
            db.prepare('UPDATE employees SET photo_file_id = NULL WHERE id = ?').run(empId);
            if (emp.photo_file_id) db.prepare('DELETE FROM files WHERE id = ?').run(emp.photo_file_id);
            db.prepare('DELETE FROM employees WHERE id = ?').run(empId);
            audit(db, user, {
              actionType: 'employee.deleted',
              entityType: 'employee',
              entityId: empId,
              oldValue: { employee_code: emp.employee_code, name: `${emp.first_name} ${emp.last_name}`, phone: emp.phone },
              newValue: { mode: 'hard_deleted' },
            });
            return 'hard_deleted';
          }

          // Has historical operations: wipe personal data & photo, free phone number, permanently kill login!
          const freedPhone = `deleted:${empId}`;
          db.prepare(`
            UPDATE employees
            SET phone = ?, residence = '', bio_note = '', photo_file_id = NULL, status = 'archived', updated_at = ?
            WHERE id = ?
          `).run(freedPhone, ts, empId);
          if (emp.photo_file_id) db.prepare('DELETE FROM files WHERE id = ?').run(emp.photo_file_id);
          if (uRow) {
            db.prepare(`
              UPDATE users
              SET phone = ?, pin_hash = 'deleted', pin_enc = NULL, active = 0, permissions_json = '[]', updated_at = ?
              WHERE id = ?
            `).run(`deleted:${uRow.id}`, ts, uRow.id);
          }
          audit(db, user, {
            actionType: 'employee.deleted',
            entityType: 'employee',
            entityId: empId,
            oldValue: { employee_code: emp.employee_code, name: `${emp.first_name} ${emp.last_name}`, phone: emp.phone },
            newValue: { mode: 'anonymized_phone_freed' },
          });
          return 'anonymized_phone_freed';
        });

        if (fileToUnlink && fileToUnlink.startsWith(path.resolve(uploadsDir) + path.sep)) {
          try { if (fs.existsSync(fileToUnlink)) fs.unlinkSync(fileToUnlink); } catch { /* ignore */ }
        }
        return sendJson(res, 200, { ok: true, mode });
      }

      // Owner-only role/permissions/scope assignment (prevents self-escalation!)
      const userAccessMatch = match(/^\/api\/users\/([^/]+)\/access$/);
      if (method === 'PATCH' && userAccessMatch) {
        requirePerm(user, 'lpr:assign_direct');
        const [targetUserId] = userAccessMatch;
        const body = await readJson(req);
        const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId);
        if (!target) throw new HttpError(404, 'USER_NOT_FOUND', 'User not found');
        const role = ROLES.includes(body.role) ? body.role : target.role;
        const perms = Array.isArray(body.permissions)
          ? body.permissions.filter((p) => ASSIGNABLE_PERMISSIONS.includes(p))
          : safeJsonParse(target.permissions_json, []);
        const venueIds = Array.isArray(body.venue_ids)
          ? [...new Set(body.venue_ids.map(String))]
          : null;
        const ts = nowIso();
        withTransaction(db, () => {
          const oldScopes = db.prepare('SELECT venue_id FROM user_venue_scopes WHERE user_id = ?').all(targetUserId).map((r) => r.venue_id);
          db.prepare('UPDATE users SET role=?, permissions_json=?, updated_at=? WHERE id=?')
            .run(role, JSON.stringify(perms), ts, targetUserId);
          if (venueIds !== null) {
            db.prepare('DELETE FROM user_venue_scopes WHERE user_id = ?').run(targetUserId);
            const ins = db.prepare(`
              INSERT INTO user_venue_scopes (user_id, venue_id, scope_kind, granted_by, granted_at)
              VALUES (?, ?, ?, ?, ?)
            `);
            for (const vid of venueIds) {
              const v = db.prepare('SELECT id FROM venues WHERE id = ?').get(vid);
              if (!v) throw new HttpError(404, 'VENUE_NOT_FOUND', `Venue not found: ${vid}`);
              ins.run(targetUserId, vid, role === 'lpr' ? 'lpr' : 'assigned', user.id, ts);
            }
          }
          audit(db, user, {
            actionType: 'user.access_updated',
            entityType: 'user',
            entityId: targetUserId,
            oldValue: { role: target.role, permissions: safeJsonParse(target.permissions_json, []), venue_ids: oldScopes },
            newValue: { role, permissions: perms, venue_ids: venueIds !== null ? venueIds : oldScopes },
          });
        });
        return sendJson(res, 200, { ok: true });
      }

      // --- CANDIDATE APPLICATIONS ---
      if (method === 'GET' && pathname === '/api/candidates') {
        requirePerm(user, 'candidates:decide');
        const rows = db.prepare('SELECT * FROM candidate_applications ORDER BY CASE WHEN status=\'pending\' THEN 0 ELSE 1 END, created_at DESC').all();
        return sendJson(res, 200, { applications: rows });
      }

      const candDecideMatch = match(/^\/api\/candidates\/([^/]+)\/decide$/);
      if (method === 'POST' && candDecideMatch) {
        requirePerm(user, 'candidates:decide');
        const [candId] = candDecideMatch;
        const body = await readJson(req);
        const decision = body.decision === 'approved' || body.decision === 'approve' ? 'approved'
          : body.decision === 'rejected' || body.decision === 'reject' ? 'rejected' : null;
        if (!decision) throw new ValidationError('INVALID_DECISION', 'Decision required');
        const note = String(body.decision_note || '').trim().slice(0, 300);

        const out = withTransaction(db, () => {
          const cand = db.prepare('SELECT * FROM candidate_applications WHERE id = ?').get(candId);
          if (!cand) throw new HttpError(404, 'APPLICATION_NOT_FOUND', 'Candidate not found');
          if (cand.status !== 'pending') throw new HttpError(409, 'ALREADY_DECIDED', 'Already decided');
          const ts = nowIso();
          if (decision === 'rejected') {
            db.prepare('UPDATE candidate_applications SET status=\'rejected\', decided_by=?, decision_note=?, decided_at=? WHERE id=?')
              .run(user.id, note, ts, candId);
            audit(db, user, {
              actionType: 'candidate.rejected',
              entityType: 'candidate_application',
              entityId: candId,
              decision: 'rejected',
              reason: note,
            });
            return { status: 'rejected' };
          }
          const role = body.role === 'senior_master' ? 'senior_master' : 'master';
          const dup = db.prepare('SELECT id FROM employees WHERE phone = ?').get(cand.phone);
          if (dup) throw new HttpError(409, 'EMPLOYEE_EXISTS', 'Phone already exists in employees table');
          const empId = `emp-${randomUUID()}`;
          const seq = Number(db.prepare('SELECT COUNT(*) AS c FROM employees').get().c) + 1;
          const empCode = `PK-${String(seq).padStart(4, '0')}`;
          const tempPin = String(Math.floor(100000 + Math.random() * 900000));
          const userId = `user-${randomUUID()}`;
          db.prepare(`
            INSERT INTO employees (id, employee_code, first_name, last_name, phone, residence, position_title, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
          `).run(empId, empCode, cand.first_name, cand.last_name, cand.phone, cand.residence, role === 'senior_master' ? 'Старший мастер смены' : 'Кальянный мастер', ts, ts);
          db.prepare(`
            INSERT INTO users (id, employee_id, phone, display_name, role, permissions_json, pin_hash, pin_enc, locale, active, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, '[]', ?, ?, 'ru', 1, ?, ?)
          `).run(userId, empId, cand.phone, `${cand.first_name} ${cand.last_name}`.trim(), role, hashSecret(tempPin), pinKey ? encryptPin(tempPin, pinKey) : null, ts, ts);
          db.prepare(`
            UPDATE candidate_applications
            SET status='approved', assigned_role=?, assigned_employee_id=?, created_user_id=?, decided_by=?, decision_note=?, decided_at=?
            WHERE id=?
          `).run(role, empId, userId, user.id, note, ts, candId);
          audit(db, user, {
            actionType: 'candidate.approved',
            entityType: 'candidate_application',
            entityId: candId,
            newValue: { employee_id: empId, employee_code: empCode, user_id: userId, role },
            decision: 'approved',
            reason: note,
          });
          return { status: 'approved', employee_id: empId, employee_code: empCode, temporary_pin: tempPin };
        });
        return sendJson(res, 200, { ok: true, ...out });
      }

      // Minimal user list for LPR appointment requests & owner access management (no secrets!)
      if (method === 'GET' && pathname === '/api/users') {
        requireAuth(user);
        if (!hasPerm(user, 'lpr:request') && !hasPerm(user, 'lpr:approve') && !hasPerm(user, 'lpr:assign_direct')) {
          throw new HttpError(403, 'FORBIDDEN', 'Cannot list users');
        }
        const rows = db.prepare(`
          SELECT id, employee_id, display_name, role, permissions_json, active
          FROM users WHERE active = 1 ORDER BY display_name ASC
        `).all();
        return sendJson(res, 200, {
          users: rows.map((r) => ({
            id: r.id,
            employee_id: r.employee_id,
            display_name: r.display_name,
            role: r.role,
            permissions: user.role === 'owner' ? safeJsonParse(r.permissions_json, []) : undefined,
            venue_ids: user.role === 'owner'
              ? db.prepare('SELECT venue_id FROM user_venue_scopes WHERE user_id = ?').all(r.id).map((s) => s.venue_id)
              : undefined,
          })),
          assignable_permissions: user.role === 'owner' ? ASSIGNABLE_PERMISSIONS : undefined,
        });
      }

      // --- LPR APPOINTMENT REQUESTS (mandatory approval flow — 5.6!) ---
      if (method === 'GET' && pathname === '/api/lpr-requests') {
        requireAuth(user);
        if (!hasPerm(user, 'lpr:approve') && !hasPerm(user, 'lpr:request')) {
          return sendJson(res, 200, { requests: [] });
        }
        const rows = hasPerm(user, 'lpr:approve')
          ? db.prepare(`
              SELECT lr.*, u1.display_name AS target_name, u2.display_name AS requested_by_name, u3.display_name AS decided_by_name
              FROM lpr_requests lr
              JOIN users u1 ON u1.id = lr.target_user_id
              LEFT JOIN users u2 ON u2.id = lr.requested_by
              LEFT JOIN users u3 ON u3.id = lr.decided_by
              ORDER BY CASE WHEN lr.status='pending' THEN 0 ELSE 1 END, lr.created_at DESC
            `).all()
          : db.prepare(`
              SELECT lr.*, u1.display_name AS target_name, u2.display_name AS requested_by_name, u3.display_name AS decided_by_name
              FROM lpr_requests lr
              JOIN users u1 ON u1.id = lr.target_user_id
              LEFT JOIN users u2 ON u2.id = lr.requested_by
              LEFT JOIN users u3 ON u3.id = lr.decided_by
              WHERE lr.requested_by = ?
              ORDER BY lr.created_at DESC
            `).all(user.id);
        return sendJson(res, 200, {
          requests: rows.map((r) => ({ ...r, venue_ids: safeJsonParse(r.venue_ids_json, []) })),
        });
      }

      if (method === 'POST' && pathname === '/api/lpr-requests') {
        requirePerm(user, 'lpr:request');
        const body = await readJson(req);
        const targetUserId = String(body.target_user_id || '');
        const venueIds = Array.isArray(body.venue_ids) ? [...new Set(body.venue_ids.map(String))] : [];
        const reason = String(body.reason || '').trim().slice(0, 400);
        if (!targetUserId || !venueIds.length || reason.length < 3) {
          throw new ValidationError('INVALID_LPR_REQUEST', 'Target user, venue_ids, and reason are required');
        }
        // Nobody may request scope broader than their own (5.9)!
        if (user.role !== 'owner') {
          for (const vid of venueIds) {
            if (!hasVenueScope(user, vid)) {
              throw new HttpError(403, 'CANNOT_EXCEED_SCOPE', 'Cannot request LPR scope broader than your own');
            }
          }
        }
        const target = db.prepare('SELECT id, display_name, role FROM users WHERE id = ? AND active = 1').get(targetUserId);
        if (!target) throw new HttpError(404, 'USER_NOT_FOUND', 'Target user not found');

        const id = `lprr-${randomUUID()}`;
        const ts = nowIso();
        // NEVER activate rights on request — only upon approval by owner/approver!
        db.prepare(`
          INSERT INTO lpr_requests (id, target_user_id, venue_ids_json, reason, status, requested_by, created_at)
          VALUES (?, ?, ?, ?, 'pending', ?, ?)
        `).run(id, targetUserId, JSON.stringify(venueIds), reason, user.id, ts);
        audit(db, user, {
          actionType: 'lpr.requested',
          entityType: 'lpr_request',
          entityId: id,
          newValue: { target_user_id: targetUserId, venue_ids: venueIds },
          reason,
        });
        return sendJson(res, 201, { ok: true, id, status: 'pending' });
      }

      const lprDecideMatch = match(/^\/api\/lpr-requests\/([^/]+)\/decide$/);
      if (method === 'POST' && lprDecideMatch) {
        requirePerm(user, 'lpr:approve');
        const [reqId] = lprDecideMatch;
        const body = await readJson(req);
        const decision = body.decision === 'approved' || body.decision === 'approve' ? 'approved'
          : body.decision === 'rejected' || body.decision === 'reject' ? 'rejected' : null;
        if (!decision) throw new ValidationError('INVALID_DECISION', 'Decision required');
        const note = String(body.decision_note || '').trim().slice(0, 300);

        const out = withTransaction(db, () => {
          const lr = db.prepare('SELECT * FROM lpr_requests WHERE id = ?').get(reqId);
          if (!lr) throw new HttpError(404, 'REQUEST_NOT_FOUND', 'LPR request not found');
          if (lr.status !== 'pending') throw new HttpError(409, 'ALREADY_DECIDED', 'Already decided');
          // Nobody can approve their own LPR request (5.9)!
          if (lr.requested_by === user.id || lr.target_user_id === user.id) {
            throw new HttpError(403, 'SELF_APPROVAL_FORBIDDEN', 'Cannot approve own LPR request');
          }
          const ts = nowIso();
          if (decision === 'rejected') {
            db.prepare("UPDATE lpr_requests SET status='rejected', decided_by=?, decision_note=?, decided_at=? WHERE id=?")
              .run(user.id, note, ts, reqId);
            audit(db, user, {
              actionType: 'lpr.rejected',
              entityType: 'lpr_request',
              entityId: reqId,
              decision: 'rejected',
              reason: note,
            });
            return { status: 'rejected' };
          }
          const venueIds = safeJsonParse(lr.venue_ids_json, []);
          const target = db.prepare('SELECT role FROM users WHERE id = ?').get(lr.target_user_id);
          if (target.role !== 'owner') {
            db.prepare("UPDATE users SET role='lpr', updated_at=? WHERE id=?").run(ts, lr.target_user_id);
          }
          const ins = db.prepare(`
            INSERT OR REPLACE INTO user_venue_scopes (user_id, venue_id, scope_kind, granted_by, granted_at)
            VALUES (?, ?, 'lpr', ?, ?)
          `);
          for (const vid of venueIds) {
            ins.run(lr.target_user_id, vid, user.id, ts);
          }
          db.prepare("UPDATE lpr_requests SET status='approved', decided_by=?, decision_note=?, decided_at=? WHERE id=?")
            .run(user.id, note, ts, reqId);
          audit(db, user, {
            actionType: 'lpr.approved',
            entityType: 'lpr_request',
            entityId: reqId,
            newValue: { target_user_id: lr.target_user_id, venue_ids: venueIds },
            decision: 'approved',
            reason: note,
          });
          return { status: 'approved', venue_ids: venueIds };
        });
        return sendJson(res, 200, { ok: true, ...out });
      }

      // --- MULTI-ROOM CHATS (role rooms + separate venue chats + private 1-on-1 DMs!) ---
      const makeDmKey = (a, b) => [String(a), String(b)].sort().join('__');
      const resolveChatRoom = (roomKey) => {
        if (roomKey === 'global') {
          requirePerm(user, 'chat:global');
          return { key: 'global', scope: 'global', venueId: null, dmKey: null, title_ru: 'Общий командный чат', title_az: 'Ümumi komanda çatı' };
        }
        if (roomKey === 'masters') {
          requirePerm(user, 'chat:masters');
          return { key: 'masters', scope: 'masters', venueId: null, dmKey: null, title_ru: 'Чат кальянщиков', title_az: 'Qəlyan ustaları çatı' };
        }
        if (roomKey === 'lpr') {
          requirePerm(user, 'chat:lpr');
          return { key: 'lpr', scope: 'lpr', venueId: null, dmKey: null, title_ru: 'Чат ЛПР', title_az: 'LPR çatı' };
        }
        if (roomKey.startsWith('venue:')) {
          const vid = roomKey.slice(6);
          requireVenueOpen(db, user, vid);
          if (user.role === 'investor' && !hasPerm(user, 'chat:venue')) {
            throw new HttpError(403, 'FORBIDDEN', 'No access to venue chat');
          }
          const v = db.prepare("SELECT id, name, address, photo_file_id, timezone FROM venues WHERE id = ? AND status != 'deleted'").get(vid);
          if (!v) throw new HttpError(404, 'VENUE_NOT_FOUND', 'Venue not found');
          return { key: `venue:${vid}`, scope: 'venue', venueId: vid, dmKey: null, venue: v, title_ru: v.name, title_az: v.name };
        }
        if (roomKey.startsWith('dm:')) {
          const otherId = roomKey.slice(3);
          if (!otherId || otherId === user.id) {
            throw new ValidationError('INVALID_DM', 'Select another colleague for direct message');
          }
          const other = db.prepare(`
            SELECT u.id, u.display_name, u.role, e.photo_file_id
            FROM users u LEFT JOIN employees e ON e.id = u.employee_id
            WHERE u.id = ? AND u.active = 1
          `).get(otherId);
          if (!other) throw new HttpError(404, 'USER_NOT_FOUND', 'Colleague not found');
          return {
            key: `dm:${other.id}`,
            scope: 'dm',
            venueId: null,
            dmKey: makeDmKey(user.id, other.id),
            other,
            title_ru: other.display_name,
            title_az: other.display_name,
          };
        }
        throw new HttpError(404, 'ROOM_NOT_FOUND', 'Chat room not found');
      };

      const computeRoomAnalytics = (room, periodObj) => {
        if (room.scope === 'dm') {
          return { room_key: room.key, scoped_to_self: true, totals: { count: 0, revenue_qepik: null, consumption_dg: 0, pending_cancellations: 0 }, by_group: [] };
        }
        if (room.scope === 'venue') {
          const canSeeAll = hasPerm(user, 'analytics:read') && hasVenueScope(user, room.venueId);
          return {
            room_key: room.key,
            scoped_to_self: !canSeeAll,
            ...computeAnalytics(db, [room.venueId], periodObj.from, periodObj.to, canSeeAll ? null : (user.employee_id || '__none__')),
          };
        }
        if (room.scope === 'lpr') {
          const vids = getAccessibleVenueIds(db, user);
          return {
            room_key: room.key,
            scoped_to_self: false,
            ...computeAnalytics(db, vids, periodObj.from, periodObj.to),
          };
        }
        const vids = getAccessibleVenueIds(db, user);
        const isMgr = hasPerm(user, 'analytics:read');
        return {
          room_key: room.key,
          scoped_to_self: !isMgr,
          ...computeAnalytics(db, vids, periodObj.from, periodObj.to, isMgr ? null : (user.employee_id || '__none__')),
        };
      };

      const loadRoomMessages = (room) => {
        const rows = room.scope === 'venue'
          ? db.prepare(`
              SELECT cm.id, cm.scope, cm.venue_id, cm.msg_type, cm.body, cm.meta_json, cm.created_at, cm.sender_user_id,
                     u.display_name AS sender_name, u.role AS sender_role, e.photo_file_id AS sender_photo_id
              FROM chat_messages cm
              JOIN users u ON u.id = cm.sender_user_id
              LEFT JOIN employees e ON e.id = u.employee_id
              WHERE cm.scope = 'venue' AND cm.venue_id = ?
              ORDER BY cm.created_at ASC
              LIMIT 200
            `).all(room.venueId)
          : room.scope === 'dm'
            ? db.prepare(`
                SELECT cm.id, cm.scope, cm.venue_id, cm.msg_type, cm.body, cm.meta_json, cm.created_at, cm.sender_user_id,
                       u.display_name AS sender_name, u.role AS sender_role, e.photo_file_id AS sender_photo_id
                FROM chat_messages cm
                JOIN users u ON u.id = cm.sender_user_id
                LEFT JOIN employees e ON e.id = u.employee_id
                WHERE cm.scope = 'dm' AND cm.dm_key = ?
                ORDER BY cm.created_at ASC
                LIMIT 200
              `).all(room.dmKey)
            : db.prepare(`
                SELECT cm.id, cm.scope, cm.venue_id, cm.msg_type, cm.body, cm.meta_json, cm.created_at, cm.sender_user_id,
                       u.display_name AS sender_name, u.role AS sender_role, e.photo_file_id AS sender_photo_id
                FROM chat_messages cm
                JOIN users u ON u.id = cm.sender_user_id
                LEFT JOIN employees e ON e.id = u.employee_id
                WHERE cm.scope = ? AND cm.venue_id IS NULL
                ORDER BY cm.created_at ASC
                LIMIT 200
              `).all(room.scope);
        return rows.map((r) => ({
          id: r.id,
          scope: r.scope,
          venue_id: r.venue_id,
          msg_type: r.msg_type || 'text',
          body: r.body,
          meta: safeJsonParse(r.meta_json, null),
          created_at: r.created_at,
          sender_user_id: r.sender_user_id,
          sender_name: r.sender_name,
          sender_role: r.sender_role,
          sender_photo_id: r.sender_photo_id || null,
        }));
      };

      const getRoomSummaryMeta = (room) => {
        const last = room.scope === 'venue'
          ? db.prepare(`
              SELECT cm.body, cm.msg_type, cm.created_at, u.display_name AS sender_name
              FROM chat_messages cm JOIN users u ON u.id = cm.sender_user_id
              WHERE cm.scope = 'venue' AND cm.venue_id = ?
              ORDER BY cm.created_at DESC LIMIT 1
            `).get(room.venueId)
          : room.scope === 'dm'
            ? db.prepare(`
                SELECT cm.body, cm.msg_type, cm.created_at, u.display_name AS sender_name
                FROM chat_messages cm JOIN users u ON u.id = cm.sender_user_id
                WHERE cm.scope = 'dm' AND cm.dm_key = ?
                ORDER BY cm.created_at DESC LIMIT 1
              `).get(room.dmKey)
            : db.prepare(`
                SELECT cm.body, cm.msg_type, cm.created_at, u.display_name AS sender_name
                FROM chat_messages cm JOIN users u ON u.id = cm.sender_user_id
                WHERE cm.scope = ? AND cm.venue_id IS NULL
                ORDER BY cm.created_at DESC LIMIT 1
              `).get(room.scope);
        const cntRow = room.scope === 'venue'
          ? db.prepare("SELECT COUNT(*) AS c FROM chat_messages WHERE scope='venue' AND venue_id=?").get(room.venueId)
          : room.scope === 'dm'
            ? db.prepare("SELECT COUNT(*) AS c FROM chat_messages WHERE scope='dm' AND dm_key=?").get(room.dmKey)
            : db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE scope=? AND venue_id IS NULL').get(room.scope);
        return { message_count: Number(cntRow.c || 0), last_message: last || null };
      };

      // Active contacts list for starting Direct Messages (no phones or secrets leaked!)
      if (method === 'GET' && pathname === '/api/chats/contacts') {
        requireAuth(user);
        const contacts = db.prepare(`
          SELECT u.id, u.display_name, u.role, e.photo_file_id
          FROM users u LEFT JOIN employees e ON e.id = u.employee_id
          WHERE u.active = 1 AND u.id != ?
          ORDER BY u.display_name ASC
        `).all(user.id);
        return sendJson(res, 200, { contacts });
      }

      if (method === 'GET' && pathname === '/api/chats/rooms') {
        requireAuth(user);
        const rooms = [];
        if (hasPerm(user, 'chat:lpr')) {
          const r = resolveChatRoom('lpr');
          rooms.push({
            key: r.key, scope: 'lpr', venue_id: null,
            title_ru: r.title_ru, title_az: r.title_az,
            subtitle_ru: 'Управленческий канал', subtitle_az: 'İdarəetmə kanalı',
            ...getRoomSummaryMeta(r),
          });
        }
        if (hasPerm(user, 'chat:masters')) {
          const r = resolveChatRoom('masters');
          rooms.push({
            key: r.key, scope: 'masters', venue_id: null,
            title_ru: r.title_ru, title_az: r.title_az,
            subtitle_ru: 'Канал кальянщиков', subtitle_az: 'Qəlyan ustaları kanalı',
            ...getRoomSummaryMeta(r),
          });
        }
        if (hasPerm(user, 'chat:global')) {
          const r = resolveChatRoom('global');
          rooms.push({
            key: r.key, scope: 'global', venue_id: null,
            title_ru: r.title_ru, title_az: r.title_az,
            subtitle_ru: 'Вся команда сети', subtitle_az: 'Bütün şəbəkə komandası',
            ...getRoomSummaryMeta(r),
          });
        }
        if (user.role !== 'investor' || hasPerm(user, 'chat:venue')) {
          const vids = getAccessibleVenueIds(db, user);
          for (const vid of vids) {
            if (!canOpenVenue(db, user, vid)) continue;
            const r = resolveChatRoom(`venue:${vid}`);
            rooms.push({
              key: r.key, scope: 'venue', venue_id: vid,
              photo_file_id: r.venue.photo_file_id || null,
              title_ru: r.venue.name, title_az: r.venue.name,
              subtitle_ru: r.venue.address, subtitle_az: r.venue.address,
              ...getRoomSummaryMeta(r),
            });
          }
        }
        // Existing DM threads ONLY for this authenticated user (strict privacy!)
        const dmRows = db.prepare(`
          SELECT DISTINCT dm_key FROM chat_messages
          WHERE scope = 'dm' AND (dm_key LIKE ? OR dm_key LIKE ?)
        `).all(`${user.id}__%`, `%__${user.id}`);
        for (const dr of dmRows) {
          const parts = dr.dm_key.split('__');
          const otherId = parts[0] === user.id ? parts[1] : parts[0];
          const other = db.prepare(`
            SELECT u.id, u.display_name, u.role, e.photo_file_id
            FROM users u LEFT JOIN employees e ON e.id = u.employee_id
            WHERE u.id = ? AND u.active = 1
          `).get(otherId);
          if (!other) continue;
          const r = { key: `dm:${other.id}`, scope: 'dm', dmKey: dr.dm_key };
          rooms.push({
            key: r.key, scope: 'dm', venue_id: null, other_user_id: other.id,
            photo_file_id: other.photo_file_id || null,
            title_ru: other.display_name, title_az: other.display_name,
            subtitle_ru: other.role, subtitle_az: other.role,
            ...getRoomSummaryMeta(r),
          });
        }
        return sendJson(res, 200, { rooms, ai: getAiPublicStatus(db) });
      }

      const roomMsgsMatch = match(/^\/api\/chats\/rooms\/([^/]+)\/messages$/);
      if (roomMsgsMatch) {
        requireAuth(user);
        const [roomKey] = roomMsgsMatch;
        const room = resolveChatRoom(roomKey);
        if (method === 'GET') {
          return sendJson(res, 200, { room: { key: room.key, scope: room.scope, venue_id: room.venueId, title_ru: room.title_ru, title_az: room.title_az }, messages: loadRoomMessages(room) });
        }
        if (method === 'POST') {
          const body = await readJson(req);
          const text = String(body.body || '').trim();
          if (!text || text.length > 1500) throw new ValidationError('INVALID_MESSAGE', 'Message length 1..1500');
          const id = `msg-${randomUUID()}`;
          const ts = nowIso();
          db.prepare('INSERT INTO chat_messages (id, scope, venue_id, dm_key, sender_user_id, msg_type, body, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
            .run(id, room.scope, room.venueId, room.dmKey || null, user.id, 'text', text, ts);
          return sendJson(res, 201, { ok: true, id, created_at: ts });
        }
      }

      const roomAnalyticsMatch = match(/^\/api\/chats\/rooms\/([^/]+)\/analytics$/);
      if (method === 'GET' && roomAnalyticsMatch) {
        requireAuth(user);
        const [roomKey] = roomAnalyticsMatch;
        const room = resolveChatRoom(roomKey);
        const period = resolvePeriod(query, DEFAULT_TIMEZONE);
        return sendJson(res, 200, computeRoomAnalytics(room, period));
      }

      // Server-computed analytics snapshot card posted into chat (cannot spoof numbers!)
      const roomSnapshotMatch = match(/^\/api\/chats\/rooms\/([^/]+)\/snapshot$/);
      if (method === 'POST' && roomSnapshotMatch) {
        requireAuth(user);
        const [roomKey] = roomSnapshotMatch;
        const room = resolveChatRoom(roomKey);
        const body = await readJson(req);
        const q = new URLSearchParams();
        q.set('period', ['day', 'week', 'month', 'custom'].includes(body.period) ? body.period : 'day');
        if (isValidDateStr(body.date)) q.set('date', body.date);
        if (isValidDateStr(body.from)) q.set('from', body.from);
        if (isValidDateStr(body.to)) q.set('to', body.to);
        const period = resolvePeriod(q, DEFAULT_TIMEZONE);
        const analytics = computeRoomAnalytics(room, period);
        const note = String(body.note || '').trim().slice(0, 300);
        const id = `msg-${randomUUID()}`;
        const ts = nowIso();
        const meta = {
          period: analytics.period,
          scoped_to_self: analytics.scoped_to_self,
          totals: analytics.totals,
          by_group: analytics.by_group.map((g) => ({
            id: g.id, count: g.count, revenue_qepik: analytics.scoped_to_self ? null : g.revenue_qepik, consumption_dg: g.consumption_dg, color_hex: g.color_hex,
          })),
          by_venue: room.scope === 'lpr' ? analytics.by_venue.slice(0, 6) : undefined,
        };
        if (analytics.scoped_to_self) {
          meta.totals = { ...meta.totals, revenue_qepik: null };
        }
        db.prepare('INSERT INTO chat_messages (id, scope, venue_id, sender_user_id, msg_type, body, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, room.scope, room.venueId, user.id, 'analytics_snapshot', note, JSON.stringify(meta), ts);
        return sendJson(res, 201, { ok: true, id, meta, created_at: ts });
      }

      // Backward-compatible shortcuts
      if (method === 'GET' && pathname === '/api/chats/global') {
        const room = resolveChatRoom('global');
        return sendJson(res, 200, { messages: loadRoomMessages(room) });
      }
      if (method === 'POST' && pathname === '/api/chats/global') {
        const room = resolveChatRoom('global');
        const body = await readJson(req);
        const text = String(body.body || '').trim();
        if (!text || text.length > 1500) throw new ValidationError('INVALID_MESSAGE', 'Message length 1..1500');
        const id = `msg-${randomUUID()}`;
        const ts = nowIso();
        db.prepare("INSERT INTO chat_messages (id, scope, venue_id, sender_user_id, msg_type, body, meta_json, created_at) VALUES (?, 'global', NULL, ?, 'text', ?, NULL, ?)")
          .run(id, user.id, text, ts);
        return sendJson(res, 201, { ok: true, id, created_at: ts });
      }

      const venueChatMatch = match(/^\/api\/venues\/([^/]+)\/chat$/);
      if (venueChatMatch) {
        const [venueId] = venueChatMatch;
        const room = resolveChatRoom(`venue:${venueId}`);
        if (method === 'GET') {
          return sendJson(res, 200, { messages: loadRoomMessages(room) });
        }
        if (method === 'POST') {
          const body = await readJson(req);
          const text = String(body.body || '').trim();
          if (!text || text.length > 1500) throw new ValidationError('INVALID_MESSAGE', 'Message length 1..1500');
          const id = `msg-${randomUUID()}`;
          const ts = nowIso();
          db.prepare("INSERT INTO chat_messages (id, scope, venue_id, sender_user_id, msg_type, body, meta_json, created_at) VALUES (?, 'venue', ?, ?, 'text', ?, NULL, ?)")
            .run(id, venueId, user.id, text, ts);
          return sendJson(res, 201, { ok: true, id, created_at: ts });
        }
      }

      // --- AUDIT LOG (read-only, immutable!) ---
      const venueAuditMatch = match(/^\/api\/venues\/([^/]+)\/audit$/);
      if (method === 'GET' && venueAuditMatch) {
        const [venueId] = venueAuditMatch;
        requirePerm(user, 'audit:read', venueId);
        const events = db.prepare(`
          SELECT * FROM audit_log WHERE venue_id = ? ORDER BY created_at DESC LIMIT 200
        `).all(venueId).map((e) => ({
          ...e,
          old_value: safeJsonParse(e.old_value_json, null),
          new_value: safeJsonParse(e.new_value_json, null),
        }));
        return sendJson(res, 200, { events });
      }

      if (method === 'GET' && pathname === '/api/audit') {
        requirePerm(user, 'audit:read');
        const vids = getAccessibleVenueIds(db, user);
        let events;
        if (user.role === 'owner') {
          events = db.prepare('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 200').all();
        } else if (vids.length) {
          const ph = vids.map(() => '?').join(',');
          events = db.prepare(`SELECT * FROM audit_log WHERE venue_id IN (${ph}) ORDER BY created_at DESC LIMIT 200`).all(...vids);
        } else {
          events = [];
        }
        return sendJson(res, 200, {
          events: events.map((e) => ({
            ...e,
            old_value: safeJsonParse(e.old_value_json, null),
            new_value: safeJsonParse(e.new_value_json, null),
          })),
        });
      }

      // --- AI ASSISTANT (BYOK — owner configures own API key in Settings!) ---
      if (method === 'GET' && pathname === '/api/ai/status') {
        requireAuth(user);
        return sendJson(res, 200, getAiPublicStatus(db));
      }

      if (method === 'PUT' && pathname === '/api/ai/config') {
        requireAuth(user);
        if (user.role !== 'owner') {
          throw new HttpError(403, 'FORBIDDEN', 'Only owner can configure AI API key');
        }
        const body = await readJson(req);
        const status = saveAiConfig(db, pinKey, {
          provider: body.provider,
          apiKey: body.api_key,
          model: body.model,
          baseUrl: body.base_url,
          clearKey: Boolean(body.clear_key),
        });
        audit(db, user, {
          actionType: 'settings.updated',
          entityType: 'setting',
          entityId: 'ai_config',
          newValue: { provider: status.provider, model: status.model, configured: status.configured },
          reason: body.clear_key ? 'AI key removed' : 'AI config updated',
        });
        return sendJson(res, 200, { ok: true, ...status });
      }

      if (method === 'POST' && pathname === '/api/ai/chat') {
        requireAuth(user);
        const body = await readJson(req);
        const message = String(body.message || '').trim();
        if (!message || message.length > 2000) {
          throw new ValidationError('INVALID_MESSAGE', 'Prompt length 1..2000');
        }
        const today = todayInTz(DEFAULT_TIMEZONE);
        const vids = getAccessibleVenueIds(db, user);
        const isMgr = hasPerm(user, 'analytics:read');
        const wk = weekRange(today);
        const mo = monthRange(today);
        const wkAna = computeAnalytics(db, vids, wk.from, wk.to, isMgr ? null : (user.employee_id || '__none__'));
        const moAna = computeAnalytics(db, vids, mo.from, mo.to, isMgr ? null : (user.employee_id || '__none__'));
        if (!isMgr) {
          wkAna.totals.revenue_qepik = null;
          moAna.totals.revenue_qepik = null;
        }
        const contacts = db.prepare('SELECT id, display_name, role FROM users WHERE active = 1 AND id != ? ORDER BY display_name ASC').all(user.id);
        const availableRooms = [];
        if (hasPerm(user, 'chat:lpr')) availableRooms.push('lpr');
        if (hasPerm(user, 'chat:masters')) availableRooms.push('masters');
        if (hasPerm(user, 'chat:global')) availableRooms.push('global');
        for (const vid of vids) {
          if (canOpenVenue(db, user, vid)) availableRooms.push(`venue:${vid}`);
        }
        const crmContext = {
          today,
          week_analytics: { period: wkAna.period, totals: wkAna.totals, by_group: wkAna.by_group, by_venue: isMgr ? wkAna.by_venue : [] },
          month_analytics: { period: moAna.period, totals: moAna.totals, by_venue: isMgr ? moAna.by_venue : [], by_employee: isMgr ? moAna.by_employee : [] },
          available_rooms: availableRooms,
          colleagues_for_dm: contacts,
        };
        const out = await runAiTask({
          db, pinKey, user,
          locale: user.locale || 'ru',
          message,
          crmContext,
        });
        return sendJson(res, 200, { ok: true, ...out });
      }

      // --- SETTINGS (Owner-configurable conflict policy + AI status) ---
      if (method === 'GET' && pathname === '/api/settings') {
        requireAuth(user);
        return sendJson(res, 200, {
          shift_conflict_policy: getSettingValue(db, 'shift_conflict_policy', 'block'),
          default_timezone: getSettingValue(db, 'default_timezone', DEFAULT_TIMEZONE),
          locale: user.locale,
          can_edit_system: user.role === 'owner',
          ai: getAiPublicStatus(db),
        });
      }

      if (method === 'PATCH' && pathname === '/api/settings') {
        requireAuth(user);
        if (user.role !== 'owner') throw new HttpError(403, 'FORBIDDEN', 'Only owner can update company settings');
        const body = await readJson(req);
        const ts = nowIso();
        if (body.shift_conflict_policy === 'block' || body.shift_conflict_policy === 'warn') {
          const prev = getSettingValue(db, 'shift_conflict_policy', 'block');
          db.prepare('UPDATE settings SET value_json = ?, updated_at = ? WHERE key = ?')
            .run(JSON.stringify(body.shift_conflict_policy), ts, 'shift_conflict_policy');
          audit(db, user, {
            actionType: 'settings.updated',
            entityType: 'setting',
            entityId: 'shift_conflict_policy',
            oldValue: prev,
            newValue: body.shift_conflict_policy,
          });
        }
        return sendJson(res, 200, { ok: true });
      }

      // Never allow viewing secrets via any endpoint
      if (pathname.includes('/secrets') || pathname.includes('/pin/view')) {
        throw new HttpError(403, 'FORBIDDEN', 'Secrets can never be viewed');
      }

      throw new HttpError(404, 'NOT_FOUND', 'API endpoint not found');
    } catch (err) {
      if (err instanceof HttpError || err instanceof ValidationError) {
        return sendJson(res, err.status || 400, {
          ok: false,
          error: err.code || 'ERROR',
          message: err.message,
          ...(err.extra || {}),
        });
      }
      if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 600 && typeof err.code === 'string') {
        return sendJson(res, err.status, {
          ok: false,
          error: err.code,
          message: err.message,
        });
      }
      if (err && String(err.message || '').includes('UNIQUE constraint failed')) {
        return sendJson(res, 409, { ok: false, error: 'CONFLICT', message: 'Resource conflict' });
      }
      console.error('[PIKA.CRM API Error]', method, pathname, err);
      return sendJson(res, 500, { ok: false, error: 'INTERNAL_ERROR', message: 'Internal server error' });
    }
  };
}
