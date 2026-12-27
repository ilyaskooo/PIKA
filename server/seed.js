import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { writeAudit, withTransaction } from './db.js';
import { encryptPin, hashSecret } from './security.js';
import { DEFAULT_TIMEZONE, addDays, buildShiftInterval, nowIso, todayInTz, weekRange } from './time.js';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const DEMO_ASSETS_DIR = path.join(__dir, 'demo-assets');

const SEEDED_PINS = {
  'user-owner': '904218',
  'user-lpr1': '482913',
  'user-lpr2': '731645',
  'user-mod': '551924',
  'user-inv': '619382',
  'user-sr1': '294815',
  'user-m1': '318472',
  'user-m2': '672914',
  'user-m3': '845231',
  'user-m4': '493126',
};

const VENUE_PRICES = {
  'venue-a': { classic: 1000, premium: null, lady: 0 },
  'venue-b': { classic: 1000, premium: 1500, lady: 0 },
  'venue-c': { classic: 900, premium: 1400, lady: 0 },
  'venue-d': { classic: 1100, premium: 1600, lady: 0 },
};

function installDemoAsset(db, uploadsDir, assetFile, fileId, ownerType, ownerId, ts) {
  if (!uploadsDir) return null;
  const srcPath = path.join(DEMO_ASSETS_DIR, assetFile);
  if (!fs.existsSync(srcPath)) return null;
  fs.mkdirSync(uploadsDir, { recursive: true });
  const existing = db.prepare('SELECT id, storage_name FROM files WHERE id = ?').get(fileId);
  const storageName = `${fileId}.jpg`;
  const dstPath = path.join(uploadsDir, storageName);
  if (!fs.existsSync(dstPath)) {
    fs.copyFileSync(srcPath, dstPath);
  }
  if (!existing) {
    const size = fs.statSync(dstPath).size;
    db.prepare(`
      INSERT INTO files (id, storage_name, mime_type, size_bytes, owner_type, owner_id, uploaded_by, created_at)
      VALUES (?, ?, 'image/jpeg', ?, ?, ?, 'user-owner', ?)
    `).run(fileId, storageName, size, ownerType, ownerId, ts);
  }
  return fileId;
}

function attachAllDemoAssets(db, uploadsDir, ts) {
  if (!uploadsDir) return;
  for (const [vid, asset] of [
    ['venue-a', 'venue-a.jpg'],
    ['venue-b', 'venue-b.jpg'],
    ['venue-c', 'venue-c.jpg'],
    ['venue-d', 'venue-d.jpg'],
  ]) {
    const vRow = db.prepare('SELECT id, photo_file_id FROM venues WHERE id = ?').get(vid);
    if (!vRow) continue;
    const fid = installDemoAsset(db, uploadsDir, asset, `file-demo-${vid}`, 'venue', vid, ts);
    if (fid && !vRow.photo_file_id) {
      db.prepare('UPDATE venues SET photo_file_id = ? WHERE id = ?').run(fid, vid);
    }
  }
  for (const [pid, asset] of [
    ['pos-classic', 'tech-classic.jpg'],
    ['pos-premium', 'tech-premium.jpg'],
    ['pos-lady', 'tech-lady.jpg'],
  ]) {
    const pRow = db.prepare('SELECT id, image_file_id FROM techcard_positions WHERE id = ?').get(pid);
    if (!pRow) continue;
    const fid = installDemoAsset(db, uploadsDir, asset, `file-demo-${pid}`, 'techcard', pid, ts);
    if (fid && !pRow.image_file_id) {
      db.prepare('UPDATE techcard_positions SET image_file_id = ? WHERE id = ?').run(fid, pid);
    }
  }
}

function buildSnapshotMeta(db, venueIds, fromDate, toDate, includeVenues = false) {
  const ph = venueIds.map(() => '?').join(',');
  const tot = db.prepare(`
    SELECT
      COALESCE(SUM(active_qty), 0) AS cnt,
      COALESCE(SUM(active_qty * unit_price_qepik), 0) AS rev,
      COALESCE(SUM(active_qty * unit_norm_dg), 0) AS cons
    FROM hookah_records
    WHERE venue_id IN (${ph}) AND operational_date BETWEEN ? AND ?
  `).get(...venueIds, fromDate, toDate);
  const pend = db.prepare(`
    SELECT COUNT(*) AS cnt FROM cancellation_requests
    WHERE status = 'pending' AND venue_id IN (${ph})
  `).get(...venueIds);
  const groups = db.prepare('SELECT id, color_hex FROM accounting_groups ORDER BY sort_order ASC').all();
  const gRows = db.prepare(`
    SELECT group_id_snapshot AS group_id,
           COALESCE(SUM(active_qty), 0) AS cnt,
           COALESCE(SUM(active_qty * unit_price_qepik), 0) AS rev,
           COALESCE(SUM(active_qty * unit_norm_dg), 0) AS cons
    FROM hookah_records
    WHERE venue_id IN (${ph}) AND operational_date BETWEEN ? AND ?
    GROUP BY group_id_snapshot
  `).all(...venueIds, fromDate, toDate);
  const gMap = new Map(gRows.map((r) => [r.group_id, r]));

  const meta = {
    period: { from: fromDate, to: toDate },
    scoped_to_self: false,
    totals: {
      count: Number(tot.cnt || 0),
      revenue_qepik: Number(tot.rev || 0),
      consumption_dg: Number(tot.cons || 0),
      pending_cancellations: Number(pend.cnt || 0),
    },
    by_group: groups.map((g) => {
      const m = gMap.get(g.id);
      return {
        id: g.id,
        count: m ? Number(m.cnt) : 0,
        revenue_qepik: m ? Number(m.rev) : 0,
        consumption_dg: m ? Number(m.cons) : 0,
        color_hex: g.color_hex,
      };
    }),
  };

  if (includeVenues) {
    meta.by_venue = db.prepare(`
      SELECT v.id AS venue_id, v.name AS venue_name,
             COALESCE(SUM(hr.active_qty), 0) AS cnt,
             COALESCE(SUM(hr.active_qty * hr.unit_price_qepik), 0) AS rev,
             COALESCE(SUM(hr.active_qty * hr.unit_norm_dg), 0) AS cons
      FROM venues v
      LEFT JOIN hookah_records hr ON hr.venue_id = v.id AND hr.operational_date BETWEEN ? AND ?
      WHERE v.id IN (${ph})
      GROUP BY v.id, v.name
      ORDER BY rev DESC
    `).all(fromDate, toDate, ...venueIds).map((v) => ({
      venue_id: v.venue_id,
      venue_name: v.venue_name,
      count: Number(v.cnt || 0),
      revenue_qepik: Number(v.rev || 0),
      consumption_dg: Number(v.cons || 0),
    }));
  }
  return meta;
}

function seedHistoricalDays(db, today, ts) {
  const insShift = db.prepare(`
    INSERT OR IGNORE INTO shifts (
      id, venue_id, operational_date, shift_label, planned_start_at, planned_end_at,
      status, note, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'closed', '', 'user-lpr1', ?, ?)
  `);
  const insAssign = db.prepare(`
    INSERT OR IGNORE INTO shift_assignments (id, shift_id, venue_id, employee_id, role_in_shift, assigned_by, assigned_at)
    VALUES (?, ?, ?, ?, ?, 'user-lpr1', ?)
  `);
  const insRec = db.prepare(`
    INSERT OR IGNORE INTO hookah_records (
      id, venue_id, shift_id, employee_id, created_by, entry_reason,
      position_id, settings_version_id, position_name_snapshot, group_id_snapshot,
      currency, unit_price_qepik, unit_norm_dg, original_qty, active_qty, cancelled_qty,
      source, operational_date, service_at, status, idempotency_key, created_at
    ) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, 'AZN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const posMap = {
    classic: ['pos-classic', 'Классический', 'classic'],
    premium: ['pos-premium', 'Премиальный', 'premium'],
    lady: ['pos-lady', 'Lady Hookah', 'lady_hookah'],
  };

  // Add realistic closed historical shifts from day -13 to day -3 (zero overlap with today..+2!)
  for (let offset = 13; offset >= 3; offset -= 1) {
    const date = addDays(today, -offset);
    const wave = (offset * 7 + 3) % 5; // deterministic pseudo-variation

    const daySpecs = [
      {
        vid: 'venue-a', sid: `shift-hist-a-${offset}`, label: 'Ночь', start: '18:00', end: '04:00',
        emps: [['emp-m1', 'master'], ['emp-sr1', 'senior_master']],
        recs: [
          ['emp-m1', 'classic', 9 + wave],
          ['emp-sr1', 'classic', 4 + (wave % 3)],
          ['emp-sr1', 'lady', 3 + (wave % 4)],
        ],
      },
      {
        vid: 'venue-b', sid: `shift-hist-b-${offset}`, label: 'Вечер', start: '14:00', end: '23:00',
        emps: [['emp-m2', 'master']],
        recs: [
          ['emp-m2', 'classic', 8 + (wave % 4)],
          ['emp-m2', 'premium', 5 + (wave % 3)],
          ['emp-m2', 'lady', 2 + (wave % 3)],
        ],
      },
      {
        vid: 'venue-c', sid: `shift-hist-c-${offset}`, label: 'День', start: '12:00', end: '20:00',
        emps: [['emp-m4', 'master']],
        recs: [
          ['emp-m4', 'classic', 6 + (wave % 4)],
          ['emp-m4', 'premium', 3 + (wave % 3)],
          ['emp-m4', 'lady', 2],
        ],
      },
      {
        vid: 'venue-d', sid: `shift-hist-d-${offset}`, label: 'Ночь', start: '18:00', end: '04:00',
        emps: [['emp-m3', 'master']],
        recs: [
          ['emp-m3', 'classic', 7 + (wave % 5)],
          ['emp-m3', 'premium', 4 + (wave % 3)],
          ['emp-m3', 'lady', 1 + (wave % 2)],
        ],
      },
    ];

    for (const sp of daySpecs) {
      const iv = buildShiftInterval(date, sp.start, sp.end, DEFAULT_TIMEZONE);
      insShift.run(sp.sid, sp.vid, iv.operationalDate, sp.label, iv.plannedStartAt, iv.plannedEndAt, ts, ts);
      for (const [eid, roleInShift] of sp.emps) {
        insAssign.run(`asgn-${sp.sid}-${eid}`, sp.sid, sp.vid, eid, roleInShift, ts);
      }
      sp.recs.forEach(([eid, posKey, qty], idx) => {
        const [posId, posName, groupId] = posMap[posKey];
        const price = VENUE_PRICES[sp.vid][posKey];
        if (price === null) return;
        const rid = `rec-hist-${sp.vid}-${offset}-${idx}`;
        const settingId = `vcs-${sp.vid}-${posKey}-1`;
        insRec.run(
          rid, sp.vid, sp.sid, eid, eid === 'emp-m1' ? 'user-m1' : eid === 'emp-m2' ? 'user-m2' : eid === 'emp-m3' ? 'user-m3' : eid === 'emp-m4' ? 'user-m4' : 'user-sr1',
          posId, settingId, posName, groupId, price, 200, qty, qty, 0,
          offset % 3 === 0 ? 'reconciliation' : 'operational', date, iv.plannedStartAt, 'active', `seed-${rid}`, ts,
        );
      });
    }
  }
}

function seedRichChats(db, today, ts) {
  const wk = weekRange(today);
  const ago = (mins) => new Date(Date.now() - mins * 60 * 1000).toISOString();
  const insMsg = db.prepare(`
    INSERT OR IGNORE INTO chat_messages (id, scope, venue_id, sender_user_id, msg_type, body, meta_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Global team chat
  insMsg.run('msg-g1', 'global', null, 'user-owner', 'text', 'Коллеги, добро пожаловать в PIKA.CRM! Теперь у нас отдельные чаты по заведениям, отдельный чат кальянщиков и чат ЛПР — со встроенными сводками аналитики.', null, ago(240));
  insMsg.run('msg-g2', 'global', null, 'user-lpr1', 'text', 'Напоминаю: Lady Hookah с ценой 0,00 AZN всё равно фиксируется в журнале — это важно для расчёта нормативного расхода 20 г.', null, ago(190));
  insMsg.run('msg-g3', 'global', null, 'user-mod', 'text', 'Если нужно обновить тариф или фото техкарты — пишите в чат своего заведения или ЛПР, прошлые смены не пересчитываются.', null, ago(140));

  // Masters chat (hookah masters + senior masters + owner — NO LPR access!)
  insMsg.run('msg-ms1', 'masters', null, 'user-sr1', 'text', 'Ребята, всем хорошей смены! Напоминаю про итоговую сверку в конце ночи — если уже внесено 8, а по факту 11, просто ставьте 11, система добавит +3.', null, ago(180));
  insMsg.run('msg-ms2', 'masters', null, 'user-m1', 'text', 'В Низами сегодня плотная посадка с 20:00. Проверяйте, чтобы все позиции были с заданной ценой — на Премиум пока ждём тариф от ЛПР.', null, ago(130));
  insMsg.run('msg-ms3', 'masters', null, 'user-m2', 'text', 'В Сахиле отлично идёт связка классик + премиум, расход держится ровно по норме 20 г на кальян.', null, ago(95));
  insMsg.run('msg-ms4', 'masters', null, 'user-m4', 'text', 'Кто сможет завтра подстраховать на дневной смене в Белом городе с 12:00 до 20:00?', null, ago(50));

  // LPR management chat (LPR + owner — NO masters access!)
  insMsg.run('msg-lpr1', 'lpr', null, 'user-owner', 'text', 'Коллеги, сводка по всей сети за текущую неделю. Прошу проверить динамику Lady Hookah и закрыть pending-отмену по заведению A.', null, ago(210));
  const netSnap = buildSnapshotMeta(db, ['venue-a', 'venue-b', 'venue-c', 'venue-d'], wk.from, wk.to, true);
  insMsg.run('msg-lpr2', 'lpr', null, 'user-owner', 'analytics_snapshot', 'Еженедельная сводка по сети (тарифный расчёт, не касса)', JSON.stringify(netSnap), ago(205));
  insMsg.run('msg-lpr3', 'lpr', null, 'user-lpr1', 'text', 'Принято. По A отправила запрос на перенос Рашада на завтра в D — жду подтверждения со стороны Эмина.', null, ago(115));
  insMsg.run('msg-lpr4', 'lpr', null, 'user-lpr2', 'text', 'По D всё стабильно, вечером посмотрю запрос на перенос и подтвержу график.', null, ago(60));

  // Venue A chat + analytics snapshot
  insMsg.run('msg-a1', 'venue', 'venue-a', 'user-lpr1', 'text', 'Сегодня ночная смена 18:00–04:00. Прошу сверить итог перед закрытием смены.', null, ago(160));
  insMsg.run('msg-a2', 'venue', 'venue-a', 'user-m1', 'text', 'По первой записи (5 шт.) отправил запрос на частичную отмену 2 шт. — ошибся при вводе.', null, ago(120));
  const aSnap = buildSnapshotMeta(db, ['venue-a'], wk.from, wk.to, false);
  insMsg.run('msg-a3', 'venue', 'venue-a', 'user-lpr1', 'analytics_snapshot', 'Текущая сводка по заведению A за неделю', JSON.stringify(aSnap), ago(80));

  // Venue B chat + analytics snapshot
  insMsg.run('msg-b1', 'venue', 'venue-b', 'user-lpr1', 'text', 'Сахил — отличный темп на этой неделе! По Премиальному держите стабильный учёт.', null, ago(150));
  const bSnap = buildSnapshotMeta(db, ['venue-b'], wk.from, wk.to, false);
  insMsg.run('msg-b2', 'venue', 'venue-b', 'user-lpr1', 'analytics_snapshot', 'Сводка по заведению B (Сахил)', JSON.stringify(bSnap), ago(75));

  // Venue C chat + analytics snapshot
  insMsg.run('msg-c1', 'venue', 'venue-c', 'user-m4', 'text', 'Дневная смена в Белом городе открыта, все позиции доступны.', null, ago(110));
  const cSnap = buildSnapshotMeta(db, ['venue-c'], wk.from, wk.to, false);
  insMsg.run('msg-c2', 'venue', 'venue-c', 'user-lpr1', 'analytics_snapshot', 'Сводка по заведению C (Белый город)', JSON.stringify(cSnap), ago(65));

  // Venue D chat + analytics snapshot
  insMsg.run('msg-d1', 'venue', 'venue-d', 'user-lpr2', 'text', 'Контур заведения D: проверка графика и техкарт.', null, ago(140));
  const dSnap = buildSnapshotMeta(db, ['venue-d'], wk.from, wk.to, false);
  insMsg.run('msg-d2', 'venue', 'venue-d', 'user-lpr2', 'analytics_snapshot', 'Сводка по заведению D (Гянджлик)', JSON.stringify(dSnap), ago(55));

  void ts;
}

export function seedIfEmpty(db, options = {}) {
  const { pinKey = null, uploadsDir = null } = options;
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM companies').get();
  if (row && row.cnt > 0) {
    // Backfill default Baku coordinates for existing demo venues only if currently NULL
    const demoCoords = {
      'venue-a': [40.3739, 49.8427],
      'venue-b': [40.3694, 49.8498],
      'venue-c': [40.3774, 49.8866],
      'venue-d': [40.4005, 49.8529],
    };
    const updCoord = db.prepare("UPDATE venues SET lat = COALESCE(lat, ?), lng = COALESCE(lng, ?) WHERE id = ? AND status != 'deleted' AND (lat IS NULL OR lng IS NULL)");
    for (const [vid, [lat, lng]] of Object.entries(demoCoords)) {
      updCoord.run(lat, lng, vid);
    }
    return false;
  }

  const ts = nowIso();
  const today = todayInTz(DEFAULT_TIMEZONE);

  return withTransaction(db, () => {
    const companyId = 'company-pika';
    db.prepare(`
      INSERT INTO companies (id, name, default_timezone, created_at)
      VALUES (?, ?, ?, ?)
    `).run(companyId, 'PIKA Hookah Outsourcing', DEFAULT_TIMEZONE, ts);

    const posClassic = 'pos-classic';
    const posPremium = 'pos-premium';
    const posLady = 'pos-lady';
    const insPos = db.prepare(`
      INSERT INTO techcard_positions (id, code, group_id, name_ru, name_az, active, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, 1, 'system', ?)
    `);
    insPos.run(posClassic, 'CLASSIC', 'classic', 'Классический', 'Klassik', ts);
    insPos.run(posPremium, 'PREMIUM', 'premium', 'Премиальный', 'Premium', ts);
    insPos.run(posLady, 'LADY', 'lady_hookah', 'Lady Hookah', 'Lady Hookah', ts);

    const venues = [
      { id: 'venue-a', name: 'Заведение A · Низами', address: 'Баку, ул. Низами 42', desc: 'Основной зал, вечерняя и ночная посадка', lat: 40.3739, lng: 49.8427 },
      { id: 'venue-b', name: 'Заведение B · Сахил', address: 'Баку, пр-т Нефтяников 18', desc: 'Лаунж-зона у бульвара', lat: 40.3694, lng: 49.8498 },
      { id: 'venue-c', name: 'Заведение C · Белый город', address: 'Баку, Белый город, б-р Парк 7', desc: 'Терраса и основной зал', lat: 40.3774, lng: 49.8866 },
      { id: 'venue-d', name: 'Заведение D · Гянджлик', address: 'Баку, пр-т Фатали Хана Хойского 85', desc: 'Отдельный ЛПР-контур для проверки изоляции', lat: 40.4005, lng: 49.8529 },
    ];
    const insVenue = db.prepare(`
      INSERT INTO venues (id, company_id, name, address, description, timezone, lat, lng, status, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'user-owner', ?, ?)
    `);
    for (const v of venues) {
      insVenue.run(v.id, companyId, v.name, v.address, v.desc, DEFAULT_TIMEZONE, v.lat, v.lng, ts, ts);
    }

    const insSetting = db.prepare(`
      INSERT INTO venue_techcard_settings (
        id, venue_id, position_id, version_no, is_active, price_qepik, norm_dg, currency,
        effective_from, created_by, created_at
      ) VALUES (?, ?, ?, 1, 1, ?, 200, 'AZN', ?, 'user-owner', ?)
    `);
    const settingIds = {};
    for (const v of venues) {
      const p = VENUE_PRICES[v.id];
      const sc = `vcs-${v.id}-classic-1`;
      const sp = `vcs-${v.id}-premium-1`;
      const sl = `vcs-${v.id}-lady-1`;
      insSetting.run(sc, v.id, posClassic, p.classic, ts, ts);
      insSetting.run(sp, v.id, posPremium, p.premium, ts, ts);
      insSetting.run(sl, v.id, posLady, p.lady, ts, ts);
      settingIds[v.id] = { classic: sc, premium: sp, lady: sl };
    }

    const employees = [
      { id: 'emp-owner', code: 'PK-0001', fn: 'Рауф', ln: 'Керимов', phone: '+994501000001', res: 'Баку, Сабаил', title: 'Владелец компании' },
      { id: 'emp-lpr1', code: 'PK-0002', fn: 'Айдан', ln: 'Алиева', phone: '+994501000002', res: 'Баку, Насими', title: 'ЛПР (A, B, C)' },
      { id: 'emp-lpr2', code: 'PK-0003', fn: 'Эмин', ln: 'Мамедов', phone: '+994501000003', res: 'Баку, Нариманов', title: 'ЛПР (D)' },
      { id: 'emp-mod', code: 'PK-0004', fn: 'Лейла', ln: 'Гасанова', phone: '+994501000004', res: 'Баку, Хатаи', title: 'Центральный модератор' },
      { id: 'emp-inv', code: 'PK-0005', fn: 'Тимур', ln: 'Асадов', phone: '+994501000005', res: 'Баку, Сабаил', title: 'Инвестор' },
      { id: 'emp-sr1', code: 'PK-0006', fn: 'Камран', ln: 'Гусейнов', phone: '+994501000006', res: 'Баку, Ясамал', title: 'Старший мастер смены' },
      { id: 'emp-m1', code: 'PK-0007', fn: 'Рашад', ln: 'Алиев', phone: '+994501000007', res: 'Баку, Низами', title: 'Кальянный мастер' },
      { id: 'emp-m2', code: 'PK-0008', fn: 'Фарид', ln: 'Исмаилов', phone: '+994501000008', res: 'Баку, Сахил', title: 'Кальянный мастер' },
      { id: 'emp-m3', code: 'PK-0009', fn: 'Сабина', ln: 'Велиева', phone: '+994501000009', res: 'Баку, Гянджлик', title: 'Кальянный мастер' },
      { id: 'emp-m4', code: 'PK-0010', fn: 'Туран', ln: 'Гулиев', phone: '+994501000010', res: 'Баку, Ахмедлы', title: 'Кальянный мастер' },
      { id: 'emp-unclaimed', code: 'PK-0011', fn: 'Орхан', ln: 'Сафаров', phone: '+994501000011', res: 'Баку, 28 Мая', title: 'Кальянный мастер' },
    ];
    const insEmp = db.prepare(`
      INSERT INTO employees (id, employee_code, first_name, last_name, phone, residence, position_title, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `);
    for (const e of employees) {
      insEmp.run(e.id, e.code, e.fn, e.ln, e.phone, e.res, e.title, ts, ts);
    }

    const users = [
      { id: 'user-owner', emp: 'emp-owner', phone: '+994501000001', name: 'Рауф Керимов', role: 'owner', perms: [] },
      { id: 'user-lpr1', emp: 'emp-lpr1', phone: '+994501000002', name: 'Айдан Алиева', role: 'lpr', perms: [] },
      { id: 'user-lpr2', emp: 'emp-lpr2', phone: '+994501000003', name: 'Эмин Мамедов', role: 'lpr', perms: [] },
      { id: 'user-mod', emp: 'emp-mod', phone: '+994501000004', name: 'Лейла Гасанова', role: 'moderator', perms: ['venues:read', 'techcards:read', 'techcards:write', 'analytics:read', 'audit:read', 'chat:venue'] },
      { id: 'user-inv', emp: 'emp-inv', phone: '+994501000005', name: 'Тимур Асадов', role: 'investor', perms: ['overview:read', 'venues:read', 'analytics:read'] },
      { id: 'user-sr1', emp: 'emp-sr1', phone: '+994501000006', name: 'Камран Гусейнов', role: 'senior_master', perms: [] },
      { id: 'user-m1', emp: 'emp-m1', phone: '+994501000007', name: 'Рашад Алиев', role: 'master', perms: [] },
      { id: 'user-m2', emp: 'emp-m2', phone: '+994501000008', name: 'Фарид Исмаилов', role: 'master', perms: [] },
      { id: 'user-m3', emp: 'emp-m3', phone: '+994501000009', name: 'Сабина Велиева', role: 'master', perms: [] },
      { id: 'user-m4', emp: 'emp-m4', phone: '+994501000010', name: 'Туран Гулиев', role: 'master', perms: [] },
    ];
    const insUser = db.prepare(`
      INSERT INTO users (id, employee_id, phone, display_name, role, permissions_json, pin_hash, pin_enc, invite_code_hash, locale, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'ru', 1, ?, ?)
    `);
    for (const u of users) {
      const pin = SEEDED_PINS[u.id];
      insUser.run(
        u.id, u.emp, u.phone, u.name, u.role, JSON.stringify(u.perms),
        hashSecret(pin), pinKey ? encryptPin(pin, pinKey) : null, ts, ts,
      );
    }

    db.prepare(`INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)`)
      .run('employee_invites', JSON.stringify({ 'emp-unclaimed': hashSecret('PK7X4M92') }), ts);

    const insScope = db.prepare(`
      INSERT INTO user_venue_scopes (user_id, venue_id, scope_kind, granted_by, granted_at)
      VALUES (?, ?, ?, 'user-owner', ?)
    `);
    for (const vid of ['venue-a', 'venue-b', 'venue-c']) {
      insScope.run('user-lpr1', vid, 'lpr', ts);
    }
    insScope.run('user-lpr2', 'venue-d', 'lpr', ts);
    for (const vid of ['venue-a', 'venue-b', 'venue-c', 'venue-d']) {
      insScope.run('user-mod', vid, 'assigned', ts);
    }
    insScope.run('user-inv', 'venue-a', 'assigned', ts);
    insScope.run('user-inv', 'venue-b', 'assigned', ts);

    const insShift = db.prepare(`
      INSERT INTO shifts (
        id, venue_id, operational_date, shift_label, planned_start_at, planned_end_at,
        status, note, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'user-lpr1', ?, ?)
    `);
    const insAssign = db.prepare(`
      INSERT INTO shift_assignments (id, shift_id, venue_id, employee_id, role_in_shift, assigned_by, assigned_at)
      VALUES (?, ?, ?, ?, ?, 'user-lpr1', ?)
    `);
    const makeShift = (id, venueId, date, label, start, end, status, empIds, srIds = []) => {
      const interval = buildShiftInterval(date, start, end, DEFAULT_TIMEZONE);
      insShift.run(id, venueId, interval.operationalDate, label, interval.plannedStartAt, interval.plannedEndAt, status, '', ts, ts);
      for (const empId of empIds) {
        insAssign.run(`asgn-${id}-${empId}`, id, venueId, empId, srIds.includes(empId) ? 'senior_master' : 'master', ts);
      }
      return interval;
    };

    const yest = addDays(today, -1);
    const twoAgo = addDays(today, -2);
    const tmrw = addDays(today, 1);
    const plus2 = addDays(today, 2);

    const sA_prev = makeShift('shift-a-prev', 'venue-a', yest, 'Ночь', '18:00', '04:00', 'closed', ['emp-m1', 'emp-sr1'], ['emp-sr1']);
    const sB_prev = makeShift('shift-b-prev', 'venue-b', yest, 'Вечер', '14:00', '23:00', 'closed', ['emp-m2']);
    const sC_prev = makeShift('shift-c-prev', 'venue-c', twoAgo, 'Ночь', '18:00', '04:00', 'closed', ['emp-m1']);
    const sD_prev = makeShift('shift-d-prev', 'venue-d', yest, 'Ночь', '18:00', '04:00', 'closed', ['emp-m3']);

    const sA_today = makeShift('shift-a-today', 'venue-a', today, 'Ночь', '18:00', '04:00', 'open', ['emp-m1', 'emp-sr1'], ['emp-sr1']);
    const sB_today = makeShift('shift-b-today', 'venue-b', today, 'Вечер', '14:00', '23:00', 'open', ['emp-m2']);
    const sC_today = makeShift('shift-c-today', 'venue-c', today, 'День', '12:00', '20:00', 'open', ['emp-m4']);
    const sD_today = makeShift('shift-d-today', 'venue-d', today, 'Ночь', '18:00', '04:00', 'open', ['emp-m3']);

    makeShift('shift-a-tmrw', 'venue-a', tmrw, 'Ночь', '18:00', '04:00', 'planned', ['emp-m1']);
    makeShift('shift-d-tmrw', 'venue-d', tmrw, 'Ночь', '18:00', '04:00', 'planned', ['emp-m3']);
    makeShift('shift-b-p2', 'venue-b', plus2, 'Вечер', '15:00', '23:00', 'planned', ['emp-m2', 'emp-m4']);

    db.prepare(`
      INSERT INTO transfer_requests (
        id, employee_id, source_shift_id, source_venue_id, target_shift_id, target_venue_id,
        transfer_type, reason, status, source_approved_by, source_approved_at, requested_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'cross_lpr', ?, 'pending', 'user-lpr1', ?, 'user-lpr1', ?)
    `).run('tr-demo-1', 'emp-m1', 'shift-a-tmrw', 'venue-a', 'shift-d-tmrw', 'venue-d', 'Подмена на одну ночную смену в D', ts, ts);

    const insRec = db.prepare(`
      INSERT INTO hookah_records (
        id, venue_id, shift_id, employee_id, created_by, entry_reason,
        position_id, settings_version_id, position_name_snapshot, group_id_snapshot,
        currency, unit_price_qepik, unit_norm_dg, original_qty, active_qty, cancelled_qty,
        source, operational_date, service_at, status, idempotency_key, created_at
      ) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, 'AZN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const addRec = (id, venueId, shiftId, empId, posKey, qty, date, serviceAt, source = 'operational', cancelledQty = 0) => {
      const posMap = { classic: [posClassic, 'Классический', 'classic'], premium: [posPremium, 'Премиальный', 'premium'], lady: [posLady, 'Lady Hookah', 'lady_hookah'] };
      const [posId, posName, groupId] = posMap[posKey];
      const price = VENUE_PRICES[venueId][posKey];
      const activeQty = qty - cancelledQty;
      insRec.run(
        id, venueId, shiftId, empId, 'user-m1', posId, settingIds[venueId][posKey], posName, groupId,
        price, 200, qty, activeQty, cancelledQty, source, date, serviceAt, activeQty === 0 ? 'cancelled' : 'active', `seed-${id}`, ts,
      );
    };

    // Today Venue A: M1 strictly has 8 classic (5 + 3) for reconciliation demo & tests.
    addRec('rec-a-1', 'venue-a', 'shift-a-today', 'emp-m1', 'classic', 5, today, sA_today.plannedStartAt);
    addRec('rec-a-2', 'venue-a', 'shift-a-today', 'emp-m1', 'classic', 3, today, sA_today.plannedStartAt);
    addRec('rec-a-3', 'venue-a', 'shift-a-today', 'emp-sr1', 'lady', 2, today, sA_today.plannedStartAt);

    addRec('rec-a-p1', 'venue-a', 'shift-a-prev', 'emp-m1', 'classic', 14, yest, sA_prev.plannedStartAt);
    addRec('rec-a-p2', 'venue-a', 'shift-a-prev', 'emp-sr1', 'lady', 6, yest, sA_prev.plannedStartAt);
    addRec('rec-b-p1', 'venue-b', 'shift-b-prev', 'emp-m2', 'classic', 12, yest, sB_prev.plannedStartAt);
    addRec('rec-b-p2', 'venue-b', 'shift-b-prev', 'emp-m2', 'premium', 8, yest, sB_prev.plannedStartAt);
    addRec('rec-b-t1', 'venue-b', 'shift-b-today', 'emp-m2', 'classic', 6, today, sB_today.plannedStartAt);
    addRec('rec-b-t2', 'venue-b', 'shift-b-today', 'emp-m2', 'premium', 4, today, sB_today.plannedStartAt);
    addRec('rec-b-t3', 'venue-b', 'shift-b-today', 'emp-m2', 'lady', 3, today, sB_today.plannedStartAt);
    addRec('rec-c-p1', 'venue-c', 'shift-c-prev', 'emp-m1', 'classic', 10, twoAgo, sC_prev.plannedStartAt);
    addRec('rec-c-p2', 'venue-c', 'shift-c-prev', 'emp-m1', 'premium', 5, twoAgo, sC_prev.plannedStartAt);
    addRec('rec-c-t1', 'venue-c', 'shift-c-today', 'emp-m4', 'classic', 7, today, sC_today.plannedStartAt);
    addRec('rec-d-p1', 'venue-d', 'shift-d-prev', 'emp-m3', 'classic', 11, yest, sD_prev.plannedStartAt);
    addRec('rec-d-p2', 'venue-d', 'shift-d-prev', 'emp-m3', 'premium', 7, yest, sD_prev.plannedStartAt);
    addRec('rec-d-t1', 'venue-d', 'shift-d-today', 'emp-m3', 'classic', 4, today, sD_today.plannedStartAt);

    // Rich 14-day history for day/week/month charts & analytics-driven chats
    seedHistoricalDays(db, today, ts);

    db.prepare(`
      INSERT INTO cancellation_requests (
        id, record_id, venue_id, requested_qty, reason, status, requested_by, created_at
      ) VALUES (?, ?, ?, 2, ?, 'pending', 'user-m1', ?)
    `).run('creq-demo-1', 'rec-a-1', 'venue-a', 'Ошибочно указано количество при внесении', ts);

    db.prepare(`
      INSERT INTO candidate_applications (id, first_name, last_name, phone, residence, note, status, created_at)
      VALUES (?, 'Нигяр', 'Бабаева', '+994557770099', 'Баку, Нариманов', 'Опыт кальянным мастером 2 года', 'pending', ?)
    `).run('cand-demo-1', ts);

    attachAllDemoAssets(db, uploadsDir, ts);
    seedRichChats(db, today, ts);

    writeAudit(db, {
      id: `aud-${randomUUID()}`,
      actorUserId: 'user-owner',
      actorName: 'Рауф Керимов',
      actorRole: 'owner',
      actionType: 'system.seeded',
      entityType: 'company',
      entityId: companyId,
      newValue: { venues: venues.length, employees: employees.length, version: '1.1' },
      reason: 'Seeded PIKA.CRM v1.1 with demo assets, 14-day history, and multi-room chats',
      createdAt: ts,
    });

    return true;
  });
}

/**
 * Idempotent upgrade for an already-created local demo database:
 * - populates pin_enc for seeded accounts so users can see their own PIN in profile
 * - installs demo venue & techcard photos into uploadsDir
 * - adds 14-day historical records (days -13..-3) if missing
 * - enriches multi-room chats (masters, lpr, per-venue analytics snapshots)
 */
export function upgradeExistingDemo(db, options = {}) {
  const { pinKey = null, uploadsDir = null } = options;
  const ts = nowIso();
  const today = todayInTz(DEFAULT_TIMEZONE);
  withTransaction(db, () => {
    if (pinKey) {
      for (const [uid, pin] of Object.entries(SEEDED_PINS)) {
        const u = db.prepare('SELECT id, pin_enc FROM users WHERE id = ?').get(uid);
        if (u && !u.pin_enc) {
          db.prepare('UPDATE users SET pin_enc = ? WHERE id = ?').run(encryptPin(pin, pinKey), uid);
        }
      }
    }
    attachAllDemoAssets(db, uploadsDir, ts);
    const demoCoords = {
      'venue-a': [40.3739, 49.8427],
      'venue-b': [40.3694, 49.8498],
      'venue-c': [40.3774, 49.8866],
      'venue-d': [40.4005, 49.8529],
    };
    for (const [vid, [lat, lng]] of Object.entries(demoCoords)) {
      db.prepare('UPDATE venues SET lat = COALESCE(lat, ?), lng = COALESCE(lng, ?) WHERE id = ?').run(lat, lng, vid);
    }
    seedHistoricalDays(db, today, ts);
    seedRichChats(db, today, ts);
  });
}
