import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nowIso } from './time.js';

export function openDatabase(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const dbPath = path.join(dataDir, 'pika.db');
  const db = new DatabaseSync(dbPath);

  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');

  migrateSchema(db);
  return { db, dbPath, uploadsDir };
}

function migrateSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companies (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      default_timezone TEXT NOT NULL DEFAULT 'Asia/Baku',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY,
      storage_name TEXT NOT NULL UNIQUE,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK(size_bytes > 0),
      owner_type TEXT NOT NULL CHECK(owner_type IN ('employee','venue','techcard')),
      owner_id TEXT NOT NULL,
      uploaded_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS employees (
      id TEXT PRIMARY KEY,
      employee_code TEXT NOT NULL UNIQUE,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE,
      residence TEXT NOT NULL DEFAULT '',
      bio_note TEXT NOT NULL DEFAULT '',
      position_title TEXT NOT NULL DEFAULT '',
      photo_file_id TEXT REFERENCES files(id),
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived','deleted')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      employee_id TEXT UNIQUE REFERENCES employees(id),
      phone TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('owner','lpr','moderator','investor','senior_master','master')),
      permissions_json TEXT NOT NULL DEFAULT '[]',
      pin_hash TEXT NOT NULL,
      pin_enc TEXT,
      invite_code_hash TEXT,
      locale TEXT NOT NULL DEFAULT 'ru' CHECK(locale IN ('ru','az')),
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      last_login_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      user_agent TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS venues (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      name TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      timezone TEXT NOT NULL DEFAULT 'Asia/Baku',
      lat REAL,
      lng REAL,
      photo_file_id TEXT REFERENCES files(id),
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived','deleted')),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_venue_scopes (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      venue_id TEXT NOT NULL REFERENCES venues(id),
      scope_kind TEXT NOT NULL DEFAULT 'assigned' CHECK(scope_kind IN ('assigned','lpr')),
      granted_by TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      PRIMARY KEY (user_id, venue_id)
    );

    CREATE TABLE IF NOT EXISTS lpr_requests (
      id TEXT PRIMARY KEY,
      target_user_id TEXT NOT NULL REFERENCES users(id),
      venue_ids_json TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      requested_by TEXT NOT NULL REFERENCES users(id),
      decided_by TEXT REFERENCES users(id),
      decision_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      decided_at TEXT
    );

    CREATE TABLE IF NOT EXISTS candidate_applications (
      id TEXT PRIMARY KEY,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      residence TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      assigned_role TEXT,
      assigned_employee_id TEXT REFERENCES employees(id),
      created_user_id TEXT REFERENCES users(id),
      decided_by TEXT REFERENCES users(id),
      decision_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      decided_at TEXT
    );

    CREATE TABLE IF NOT EXISTS accounting_groups (
      id TEXT PRIMARY KEY,
      sort_order INTEGER NOT NULL,
      name_ru TEXT NOT NULL,
      name_az TEXT NOT NULL,
      color_hex TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS techcard_positions (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      group_id TEXT NOT NULL REFERENCES accounting_groups(id),
      name_ru TEXT NOT NULL,
      name_az TEXT NOT NULL,
      image_file_id TEXT REFERENCES files(id),
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS venue_techcard_settings (
      id TEXT PRIMARY KEY,
      venue_id TEXT NOT NULL REFERENCES venues(id),
      position_id TEXT NOT NULL REFERENCES techcard_positions(id),
      version_no INTEGER NOT NULL CHECK(version_no >= 1),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
      price_qepik INTEGER CHECK(price_qepik IS NULL OR price_qepik >= 0),
      norm_dg INTEGER NOT NULL CHECK(norm_dg > 0),
      currency TEXT NOT NULL DEFAULT 'AZN',
      local_name_ru TEXT,
      local_name_az TEXT,
      local_image_file_id TEXT REFERENCES files(id),
      effective_from TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (venue_id, position_id, version_no)
    );

    CREATE TABLE IF NOT EXISTS shifts (
      id TEXT PRIMARY KEY,
      venue_id TEXT NOT NULL REFERENCES venues(id),
      operational_date TEXT NOT NULL,
      shift_label TEXT NOT NULL DEFAULT '',
      planned_start_at TEXT NOT NULL,
      planned_end_at TEXT NOT NULL,
      actual_start_at TEXT,
      actual_end_at TEXT,
      status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','open','awaiting_final_report','submitted_for_review','closed','needs_correction')),
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      closed_by TEXT,
      closed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shift_assignments (
      id TEXT PRIMARY KEY,
      shift_id TEXT NOT NULL REFERENCES shifts(id),
      venue_id TEXT NOT NULL REFERENCES venues(id),
      employee_id TEXT NOT NULL REFERENCES employees(id),
      role_in_shift TEXT NOT NULL DEFAULT 'master',
      assigned_by TEXT NOT NULL,
      assigned_at TEXT NOT NULL,
      UNIQUE (shift_id, employee_id)
    );

    CREATE TABLE IF NOT EXISTS transfer_requests (
      id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL REFERENCES employees(id),
      source_shift_id TEXT NOT NULL REFERENCES shifts(id),
      source_venue_id TEXT NOT NULL REFERENCES venues(id),
      target_shift_id TEXT NOT NULL REFERENCES shifts(id),
      target_venue_id TEXT NOT NULL REFERENCES venues(id),
      transfer_type TEXT NOT NULL CHECK(transfer_type IN ('same_scope','cross_lpr')),
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('pending','completed','rejected')),
      source_approved_by TEXT REFERENCES users(id),
      source_approved_at TEXT,
      target_approved_by TEXT REFERENCES users(id),
      target_approved_at TEXT,
      escalated_by TEXT REFERENCES users(id),
      decided_note TEXT NOT NULL DEFAULT '',
      requested_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS final_reports (
      id TEXT PRIMARY KEY,
      shift_id TEXT NOT NULL REFERENCES shifts(id),
      employee_id TEXT NOT NULL REFERENCES employees(id),
      venue_id TEXT NOT NULL REFERENCES venues(id),
      submitted_by TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK(status IN ('submitted','needs_adjustment','reviewed')),
      rows_json TEXT NOT NULL,
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hookah_records (
      id TEXT PRIMARY KEY,
      venue_id TEXT NOT NULL REFERENCES venues(id),
      shift_id TEXT NOT NULL REFERENCES shifts(id),
      employee_id TEXT NOT NULL REFERENCES employees(id),
      created_by TEXT NOT NULL REFERENCES users(id),
      entry_reason TEXT NOT NULL DEFAULT '',
      position_id TEXT NOT NULL REFERENCES techcard_positions(id),
      settings_version_id TEXT NOT NULL REFERENCES venue_techcard_settings(id),
      position_name_snapshot TEXT NOT NULL,
      group_id_snapshot TEXT NOT NULL REFERENCES accounting_groups(id),
      currency TEXT NOT NULL DEFAULT 'AZN',
      unit_price_qepik INTEGER NOT NULL CHECK(unit_price_qepik >= 0),
      unit_norm_dg INTEGER NOT NULL CHECK(unit_norm_dg > 0),
      original_qty INTEGER NOT NULL CHECK(original_qty > 0),
      active_qty INTEGER NOT NULL CHECK(active_qty >= 0 AND active_qty <= original_qty),
      cancelled_qty INTEGER NOT NULL CHECK(cancelled_qty >= 0 AND active_qty + cancelled_qty = original_qty),
      source TEXT NOT NULL CHECK(source IN ('operational','reconciliation')),
      final_report_id TEXT REFERENCES final_reports(id),
      operational_date TEXT NOT NULL,
      service_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active','cancelled')),
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cancellation_requests (
      id TEXT PRIMARY KEY,
      record_id TEXT NOT NULL REFERENCES hookah_records(id),
      venue_id TEXT NOT NULL REFERENCES venues(id),
      requested_qty INTEGER NOT NULL CHECK(requested_qty > 0),
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      requested_by TEXT NOT NULL REFERENCES users(id),
      decided_by TEXT REFERENCES users(id),
      decision_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      decided_at TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_cancel_one_pending
      ON cancellation_requests(record_id) WHERE status = 'pending';

    CREATE TABLE IF NOT EXISTS cancellation_events (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL REFERENCES cancellation_requests(id),
      record_id TEXT NOT NULL REFERENCES hookah_records(id),
      qty_cancelled INTEGER NOT NULL CHECK(qty_cancelled > 0),
      remaining_active_qty INTEGER NOT NULL CHECK(remaining_active_qty >= 0),
      approved_by TEXT NOT NULL REFERENCES users(id),
      reason TEXT NOT NULL,
      decision_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK(scope IN ('global','masters','lpr','venue','dm')),
      venue_id TEXT REFERENCES venues(id),
      dm_key TEXT,
      sender_user_id TEXT NOT NULL REFERENCES users(id),
      msg_type TEXT NOT NULL DEFAULT 'text' CHECK(msg_type IN ('text','analytics_snapshot')),
      body TEXT NOT NULL,
      meta_json TEXT,
      created_at TEXT NOT NULL,
      CHECK(
        (scope = 'venue' AND venue_id IS NOT NULL AND dm_key IS NULL)
        OR (scope = 'dm' AND dm_key IS NOT NULL AND venue_id IS NULL)
        OR (scope IN ('global','masters','lpr') AND venue_id IS NULL AND dm_key IS NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT,
      actor_name_snapshot TEXT NOT NULL,
      actor_role_snapshot TEXT NOT NULL,
      action_type TEXT NOT NULL,
      venue_id TEXT,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      old_value_json TEXT,
      new_value_json TEXT,
      reason TEXT NOT NULL DEFAULT '',
      decision TEXT NOT NULL DEFAULT '',
      ref_event_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      response_json TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_shifts_venue_date ON shifts(venue_id, operational_date);
    CREATE INDEX IF NOT EXISTS idx_assignments_emp ON shift_assignments(employee_id);
    CREATE INDEX IF NOT EXISTS idx_assignments_venue ON shift_assignments(venue_id);
    CREATE INDEX IF NOT EXISTS idx_hookah_venue_date ON hookah_records(venue_id, operational_date);
    CREATE INDEX IF NOT EXISTS idx_hookah_shift ON hookah_records(shift_id, employee_id, position_id);
    CREATE INDEX IF NOT EXISTS idx_techcard_ver_lookup ON venue_techcard_settings(venue_id, position_id, version_no DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_venue_time ON audit_log(venue_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_scope ON chat_messages(scope, venue_id, created_at DESC);

    -- Immutability triggers (integrity at the database layer!)
    CREATE TRIGGER IF NOT EXISTS trg_audit_no_update
    BEFORE UPDATE ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'audit_log is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_audit_no_delete
    BEFORE DELETE ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'audit_log is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_hookah_no_delete
    BEFORE DELETE ON hookah_records
    BEGIN
      SELECT RAISE(ABORT, 'hookah_records cannot be physically deleted; use cancellation workflow');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_cancel_events_no_update
    BEFORE UPDATE ON cancellation_events
    BEGIN
      SELECT RAISE(ABORT, 'cancellation_events is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_cancel_events_no_delete
    BEFORE DELETE ON cancellation_events
    BEGIN
      SELECT RAISE(ABORT, 'cancellation_events is immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_techcard_ver_no_update
    BEFORE UPDATE ON venue_techcard_settings
    BEGIN
      SELECT RAISE(ABORT, 'venue_techcard_settings versions are append-only');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_techcard_ver_no_delete
    BEFORE DELETE ON venue_techcard_settings
    BEGIN
      SELECT RAISE(ABORT, 'venue_techcard_settings versions cannot be deleted');
    END;
  `);

  // Ensure the 3 fixed accounting groups always exist.
  const insertGroup = db.prepare(`
    INSERT OR IGNORE INTO accounting_groups (id, sort_order, name_ru, name_az, color_hex)
    VALUES (?, ?, ?, ?, ?)
  `);
  insertGroup.run('classic', 1, 'Классический', 'Klassik', '#12B8D0');
  insertGroup.run('premium', 2, 'Премиальный', 'Premium', '#A855F7');
  insertGroup.run('lady_hookah', 3, 'Lady Hookah', 'Lady Hookah', '#FF7C2D');

  const insertSetting = db.prepare(`
    INSERT OR IGNORE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
  `);
  insertSetting.run('shift_conflict_policy', JSON.stringify('block'), nowIso());
  insertSetting.run('default_timezone', JSON.stringify('Asia/Baku'), nowIso());

  // Safe incremental migrations for existing databases.
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('pin_enc')) {
    db.exec('ALTER TABLE users ADD COLUMN pin_enc TEXT;');
  }

  const chatDef = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='chat_messages'").get();
  if (chatDef && chatDef.sql && (!chatDef.sql.includes("'dm'") || !chatDef.sql.includes('dm_key'))) {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('PRAGMA legacy_alter_table = ON;');
    db.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE chat_messages RENAME TO chat_messages_old;
      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('global','masters','lpr','venue','dm')),
        venue_id TEXT REFERENCES venues(id),
        dm_key TEXT,
        sender_user_id TEXT NOT NULL REFERENCES users(id),
        msg_type TEXT NOT NULL DEFAULT 'text' CHECK(msg_type IN ('text','analytics_snapshot')),
        body TEXT NOT NULL,
        meta_json TEXT,
        created_at TEXT NOT NULL,
        CHECK(
          (scope = 'venue' AND venue_id IS NOT NULL AND dm_key IS NULL)
          OR (scope = 'dm' AND dm_key IS NOT NULL AND venue_id IS NULL)
          OR (scope IN ('global','masters','lpr') AND venue_id IS NULL AND dm_key IS NULL)
        )
      );
      INSERT INTO chat_messages (id, scope, venue_id, dm_key, sender_user_id, msg_type, body, meta_json, created_at)
      SELECT id, scope, venue_id, NULL, sender_user_id, COALESCE(msg_type,'text'), body, meta_json, created_at FROM chat_messages_old;
      DROP TABLE chat_messages_old;
      CREATE INDEX IF NOT EXISTS idx_chat_scope ON chat_messages(scope, venue_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_chat_dm ON chat_messages(dm_key, created_at DESC);
      COMMIT;
    `);
    db.exec('PRAGMA legacy_alter_table = OFF;');
    db.exec('PRAGMA foreign_keys = ON;');
  }

  // Allow 'deleted' status on existing venues tables (contract termination).
  const venueDef = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='venues'").get();
  if (venueDef && venueDef.sql && !venueDef.sql.includes("'deleted'")) {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('PRAGMA legacy_alter_table = ON;');
    db.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE venues RENAME TO venues_old;
      CREATE TABLE venues (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL REFERENCES companies(id),
        name TEXT NOT NULL,
        address TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        timezone TEXT NOT NULL DEFAULT 'Asia/Baku',
        photo_file_id TEXT REFERENCES files(id),
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived','deleted')),
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO venues SELECT * FROM venues_old;
      DROP TABLE venues_old;
      COMMIT;
    `);
    db.exec('PRAGMA legacy_alter_table = OFF;');
    db.exec('PRAGMA foreign_keys = ON;');
  }

  // Repair dangling REFERENCES "venues_old" / "chat_messages_old" created by earlier table renames
  // when legacy_alter_table was OFF (caused "no such table: main.venues_old" on techcard/shift/chat inserts).
  const brokenFkTables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND (sql LIKE '%REFERENCES \"venues_old\"%' OR sql LIKE '%REFERENCES venues_old%' OR sql LIKE '%REFERENCES \"chat_messages_old\"%' OR sql LIKE '%REFERENCES chat_messages_old%')",
  ).all();
  if (brokenFkTables.length > 0) {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('PRAGMA writable_schema = ON;');
    db.prepare(`
      UPDATE sqlite_master
      SET sql = REPLACE(REPLACE(REPLACE(REPLACE(sql,
        'REFERENCES "venues_old"', 'REFERENCES venues'),
        'REFERENCES venues_old', 'REFERENCES venues'),
        'REFERENCES "chat_messages_old"', 'REFERENCES chat_messages'),
        'REFERENCES chat_messages_old', 'REFERENCES chat_messages')
      WHERE type = 'table' AND (sql LIKE '%venues_old%' OR sql LIKE '%chat_messages_old%')
    `).run();
    db.exec('PRAGMA writable_schema = RESET;');
    db.exec('PRAGMA foreign_keys = ON;');
  }

  // Also ensure idx_chat_dm exists on fresh databases.
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_dm ON chat_messages(dm_key, created_at DESC);');

  // Add lat/lng coordinates to existing venues tables (Baku monitoring map).
  const venueCols = db.prepare('PRAGMA table_info(venues)').all().map((c) => c.name);
  if (!venueCols.includes('lat')) db.exec('ALTER TABLE venues ADD COLUMN lat REAL;');
  if (!venueCols.includes('lng')) db.exec('ALTER TABLE venues ADD COLUMN lng REAL;');
}

export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback failure if SQLite already auto-rolled back.
    }
    throw err;
  }
}

export function writeAudit(db, entry) {
  const stmt = db.prepare(`
    INSERT INTO audit_log (
      id, actor_user_id, actor_name_snapshot, actor_role_snapshot,
      action_type, venue_id, entity_type, entity_id,
      old_value_json, new_value_json, reason, decision, ref_event_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    entry.id,
    entry.actorUserId || null,
    entry.actorName || 'system',
    entry.actorRole || 'system',
    entry.actionType,
    entry.venueId || null,
    entry.entityType,
    entry.entityId,
    entry.oldValue !== undefined ? JSON.stringify(entry.oldValue) : null,
    entry.newValue !== undefined ? JSON.stringify(entry.newValue) : null,
    entry.reason || '',
    entry.decision || '',
    entry.refEventId || null,
    entry.createdAt || nowIso(),
  );
}
