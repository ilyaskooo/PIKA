import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server/index.js';

// Tiny HTTP client helper with per-user Cookie jar.
function makeClient(baseUrl) {
  let cookie = '';
  async function req(method, urlPath, { body, headers = {}, raw = false } = {}) {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    let payload = body;
    if (!raw && body !== undefined && typeof body === 'object') {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: h, body: payload });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const m = setCookie.match(/pika_session=([^;]+)/);
      if (m) cookie = m[1] ? `pika_session=${m[1]}` : '';
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, headers: res.headers, json, text };
  }
  return {
    get: (p, opts) => req('GET', p, opts),
    post: (p, body, opts = {}) => req('POST', p, { ...opts, body }),
    put: (p, body, opts = {}) => req('PUT', p, { ...opts, body }),
    patch: (p, body, opts = {}) => req('PATCH', p, { ...opts, body }),
    delete: (p, opts = {}) => req('DELETE', p, opts),
    clearCookie: () => { cookie = ''; },
  };
}

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('PIKA.CRM acceptance & security suite', () => {
  let tmpDir;
  let app;
  let baseUrl;
  let owner;
  let lpr1; // venues A, B, C
  let lpr2; // venue D only
  let mod;  // moderator with explicit techcard/analytics perms
  let sr;   // senior shift master (NOT LPR!)
  let m1;   // master at venue A

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pika-test-'));
    app = createApp({ dataDir: tmpDir, seed: true });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const addr = app.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    owner = makeClient(baseUrl);
    lpr1 = makeClient(baseUrl);
    lpr2 = makeClient(baseUrl);
    mod = makeClient(baseUrl);
    sr = makeClient(baseUrl);
    m1 = makeClient(baseUrl);

    assert.equal((await owner.post('/api/auth/login', { phone: '+994501000001', pin: '904218' })).status, 200);
    assert.equal((await lpr1.post('/api/auth/login', { phone: '+994501000002', pin: '482913' })).status, 200);
    assert.equal((await lpr2.post('/api/auth/login', { phone: '+994501000003', pin: '731645' })).status, 200);
    assert.equal((await mod.post('/api/auth/login', { phone: '+994501000004', pin: '551924' })).status, 200);
    assert.equal((await sr.post('/api/auth/login', { phone: '+994501000006', pin: '294815' })).status, 200);
    assert.equal((await m1.post('/api/auth/login', { phone: '+994501000007', pin: '318472' })).status, 200);
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Test 1, 2, 3: Reconciliation 8->11 adds exactly 3, 8->8 adds 0, 8->6 never auto-deletes', async () => {
    // Seed gives emp-m1 on shift-a-today exactly 8 classic (5 + 3).
    const pre = await m1.get('/api/venues/venue-a/shifts/shift-a-today/reconciliation?employee_id=emp-m1');
    assert.equal(pre.status, 200);
    const classicBefore = pre.json.rows.find((r) => r.position_id === 'pos-classic');
    assert.equal(classicBefore.already_registered, 8);

    // 8 -> 6: must NOT auto-delete; returns needs_adjustment!
    const neg = await m1.post('/api/venues/venue-a/shifts/shift-a-today/reconcile', {
      employee_id: 'emp-m1',
      items: [{ position_id: 'pos-classic', actual_total: 6 }],
    }, { headers: { 'Idempotency-Key': 'recon-neg-1' } });
    assert.equal(neg.status, 200);
    assert.equal(neg.json.created_records.length, 0);
    assert.equal(neg.json.needs_adjustment.length, 1);
    assert.equal(neg.json.needs_adjustment[0].diff, -2);
    const still8 = await m1.get('/api/venues/venue-a/shifts/shift-a-today/reconciliation?employee_id=emp-m1');
    assert.equal(still8.json.rows.find((r) => r.position_id === 'pos-classic').already_registered, 8);

    // 8 -> 8: adds 0 records!
    const zero = await m1.post('/api/venues/venue-a/shifts/shift-a-today/reconcile', {
      employee_id: 'emp-m1',
      items: [{ position_id: 'pos-classic', actual_total: 8 }],
    }, { headers: { 'Idempotency-Key': 'recon-zero-1' } });
    assert.equal(zero.status, 200);
    assert.equal(zero.json.created_records.length, 0);

    // 8 -> 11: adds exactly 3!
    const pos = await m1.post('/api/venues/venue-a/shifts/shift-a-today/reconcile', {
      employee_id: 'emp-m1',
      items: [{ position_id: 'pos-classic', actual_total: 11 }],
    }, { headers: { 'Idempotency-Key': 'recon-pos-1' } });
    assert.equal(pos.status, 200);
    assert.equal(pos.json.created_records.length, 1);
    assert.equal(pos.json.created_records[0].added_qty, 3);
    const after11 = await m1.get('/api/venues/venue-a/shifts/shift-a-today/reconciliation?employee_id=emp-m1');
    assert.equal(after11.json.rows.find((r) => r.position_id === 'pos-classic').already_registered, 11);
  });

  it('Test 4: Double Save with same Idempotency-Key never creates a duplicate', async () => {
    const key = 'idem-double-save-test';
    const r1 = await m1.post('/api/venues/venue-a/hookahs', {
      shift_id: 'shift-a-today', position_id: 'pos-lady', qty: 1,
    }, { headers: { 'Idempotency-Key': key } });
    const r2 = await m1.post('/api/venues/venue-a/hookahs', {
      shift_id: 'shift-a-today', position_id: 'pos-lady', qty: 1,
    }, { headers: { 'Idempotency-Key': key } });
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(r1.json.id, r2.json.id);
    assert.equal(r2.headers.get('x-idempotent-replay'), '1');
  });

  it('Test 5: Two parallel final reports with distinct keys cannot add diff twice', async () => {
    // Current classic total for emp-m1 on shift-a-today is 11. Both submit 15 concurrently -> total MUST become 15, NOT 19!
    const [p1, p2] = await Promise.all([
      m1.post('/api/venues/venue-a/shifts/shift-a-today/reconcile', {
        employee_id: 'emp-m1',
        items: [{ position_id: 'pos-classic', actual_total: 15 }],
      }, { headers: { 'Idempotency-Key': 'parallel-key-a' } }),
      m1.post('/api/venues/venue-a/shifts/shift-a-today/reconcile', {
        employee_id: 'emp-m1',
        items: [{ position_id: 'pos-classic', actual_total: 15 }],
      }, { headers: { 'Idempotency-Key': 'parallel-key-b' } }),
    ]);
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    const totalAdded = p1.json.created_records.reduce((s, r) => s + r.added_qty, 0)
      + p2.json.created_records.reduce((s, r) => s + r.added_qty, 0);
    assert.equal(totalAdded, 4);
    const check = await m1.get('/api/venues/venue-a/shifts/shift-a-today/reconciliation?employee_id=emp-m1');
    assert.equal(check.json.rows.find((r) => r.position_id === 'pos-classic').already_registered, 15);
  });

  it('Test 6 & 7: Partial cancellation 2 of 5 leaves 3 active; pending stays active; rejected leaves unchanged; no duplicate pending', async () => {
    // Seed has pending cancellation creq-demo-1 on rec-a-1 (qty 5, cancel 2).
    // Duplicate pending on same record must return 409!
    const dup = await m1.post('/api/cancellations', { record_id: 'rec-a-1', requested_qty: 1, reason: 'Повтор' });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error, 'CANCELLATION_ALREADY_PENDING');

    // Before approval, rec-a-1 still counts full 5 in active totals!
    const beforeRecs = await lpr1.get('/api/venues/venue-a/hookahs?period=week');
    const rBefore = beforeRecs.json.records.find((r) => r.id === 'rec-a-1');
    assert.equal(rBefore.active_qty, 5);

    // Self-approval forbidden!
    const selfDec = await m1.post('/api/cancellations/creq-demo-1/decide', { decision: 'approved' });
    assert.equal(selfDec.status, 403);

    // LPR approves partial cancellation 2 of 5 -> active becomes 3, cancelled 2, record still active!
    const ok = await lpr1.post('/api/cancellations/creq-demo-1/decide', { decision: 'approved', decision_note: 'Ок' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.remaining_active_qty, 3);
    assert.equal(ok.json.record_status, 'active');

    // Physical delete of hookah record must be blocked by SQLite trigger!
    assert.throws(() => app.db.prepare('DELETE FROM hookah_records WHERE id = ?').run('rec-a-1'));

    // Rejected cancellation keeps active quantity unchanged!
    const req2 = await m1.post('/api/cancellations', { record_id: 'rec-a-2', requested_qty: 1, reason: 'Проверка отказа' });
    assert.equal(req2.status, 201);
    const rej = await lpr1.post(`/api/cancellations/${req2.json.id}/decide`, { decision: 'rejected', decision_note: 'Ошибочный запрос' });
    assert.equal(rej.status, 200);
    assert.equal(rej.json.remaining_active_qty, 3);
  });

  it('Test 8 & 9: Changing tariff and norm never alters historical sums or consumption; NULL vs 0 AZN enforced', async () => {
    // Premium on venue-a is NULL (! Цена не задана) -> must block logging!
    const blocked = await m1.post('/api/venues/venue-a/hookahs', {
      shift_id: 'shift-a-today', position_id: 'pos-premium', qty: 1,
    });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.json.error, 'PRICE_NOT_SET');

    // Lady Hookah is explicit 0 AZN -> allowed, adds qty & grams, 0 revenue!
    const ladyBefore = await lpr1.get('/api/venues/venue-a/analytics?period=week');
    const ladyGroupBefore = ladyBefore.json.by_group.find((g) => g.id === 'lady_hookah');
    const ladyLog = await m1.post('/api/venues/venue-a/hookahs', {
      shift_id: 'shift-a-today', position_id: 'pos-lady', qty: 2,
    });
    assert.equal(ladyLog.status, 201);
    assert.equal(ladyLog.json.amount_qepik, 0);
    assert.equal(ladyLog.json.consumption_dg, 400);
    const ladyAfter = await lpr1.get('/api/venues/venue-a/analytics?period=week');
    const ladyGroupAfter = ladyAfter.json.by_group.find((g) => g.id === 'lady_hookah');
    assert.equal(ladyGroupAfter.count, ladyGroupBefore.count + 2);
    assert.equal(ladyGroupAfter.consumption_dg, ladyGroupBefore.consumption_dg + 400);
    assert.equal(ladyGroupAfter.revenue_qepik, 0);

    // Record analytics before tariff/norm change
    const before = await lpr1.get('/api/venues/venue-a/analytics?period=week');
    // Update Classic tariff 10 -> 25 AZN and norm 20 -> 30 g
    const upd = await lpr1.put('/api/venues/venue-a/techcards/pos-classic', { price_azn: '25.00', norm_g: '30' });
    assert.equal(upd.status, 200);
    assert.equal(upd.json.version_no, 2);

    // Historical revenue & consumption MUST remain identical!
    const afterSame = await lpr1.get('/api/venues/venue-a/analytics?period=week');
    assert.equal(afterSame.json.totals.revenue_qepik, before.json.totals.revenue_qepik);
    assert.equal(afterSame.json.totals.consumption_dg, before.json.totals.consumption_dg);

    // New record gets new tariff (25 AZN) and norm (30 g)
    const newRec = await m1.post('/api/venues/venue-a/hookahs', {
      shift_id: 'shift-a-today', position_id: 'pos-classic', qty: 1,
    });
    assert.equal(newRec.status, 201);
    assert.equal(newRec.json.unit_price_qepik, 2500);
    assert.equal(newRec.json.unit_norm_dg, 300);
  });

  it('Test 10: Cross-LPR transfer does not mutate schedule until both approve', async () => {
    // Seed has tr-demo-1: emp-m1 from shift-a-tmrw (venue A, lpr1 already approved) -> shift-d-tmrw (venue D, lpr2 pending!)
    const aShifts = await lpr1.get('/api/venues/venue-a/shifts?period=month');
    const srcBefore = aShifts.json.shifts.find((s) => s.id === 'shift-a-tmrw');
    assert.ok(srcBefore.staff.some((s) => s.employee_id === 'emp-m1'));

    const dShifts = await lpr2.get('/api/venues/venue-d/shifts?period=month');
    const dstBefore = dShifts.json.shifts.find((s) => s.id === 'shift-d-tmrw');
    assert.ok(!dstBefore.staff.some((s) => s.employee_id === 'emp-m1'));

    // Now LPR 2 approves -> atomic move completes!
    const dec = await lpr2.post('/api/transfers/tr-demo-1/decide', { decision: 'approve' });
    assert.equal(dec.status, 200);
    assert.equal(dec.json.status, 'completed');

    const aAfter = await lpr1.get('/api/venues/venue-a/shifts?period=month');
    const dAfter = await lpr2.get('/api/venues/venue-d/shifts?period=month');
    assert.ok(!aAfter.json.shifts.find((s) => s.id === 'shift-a-tmrw').staff.some((s) => s.employee_id === 'emp-m1'));
    assert.ok(dAfter.json.shifts.find((s) => s.id === 'shift-d-tmrw').staff.some((s) => s.employee_id === 'emp-m1'));
  });

  it('Test 11: Multi-venue LPR accesses A/B/C and cannot bypass scope via URL/API to D', async () => {
    assert.equal((await lpr1.get('/api/venues/venue-a')).status, 200);
    assert.equal((await lpr1.get('/api/venues/venue-b')).status, 200);
    assert.equal((await lpr1.get('/api/venues/venue-c')).status, 200);
    assert.equal((await lpr1.get('/api/venues/venue-d')).status, 403);
    assert.equal((await lpr1.get('/api/venues/venue-d/analytics')).status, 403);
    assert.equal((await lpr1.get('/api/venues/venue-d/techcards')).status, 403);
    assert.equal((await lpr1.get('/api/venues/venue-d/chat')).status, 403);

    // Foreign venue name must NOT leak in global employee directory!
    const dir = await lpr1.get('/api/employees?start_time=18:00&end_time=04:00');
    assert.equal(dir.status, 200);
    const m3 = dir.json.employees.find((e) => e.id === 'emp-m3');
    assert.equal(m3.availability, 'busy');
    assert.equal(m3.outside_scope, true);
    assert.equal(m3.assigned_venue_name, null);
    assert.equal(m3.phone, undefined);
  });

  it('Test 12: Senior shift master cannot perform any LPR action automatically', async () => {
    assert.equal((await sr.put('/api/venues/venue-a/techcards/pos-classic', { price_azn: '99.00' })).status, 403);
    assert.equal((await sr.post('/api/venues/venue-a/shifts', { operational_date: '2027-02-01', start_time: '18:00', end_time: '04:00', employee_ids: [] })).status, 403);
    assert.equal((await sr.post('/api/venues/venue-a/hookahs', { shift_id: 'shift-a-today', position_id: 'pos-classic', employee_id: 'emp-m1', qty: 1, entry_reason: 'test' })).status, 403);
    assert.equal((await sr.post('/api/cancellations/creq-demo-1/decide', { decision: 'approved' })).status, 403);
    assert.equal((await sr.post('/api/lpr-requests', { target_user_id: 'user-sr1', venue_ids: ['venue-a'], reason: 'self' })).status, 403);
    assert.equal((await sr.get('/api/candidates')).status, 403);
  });

  it('Test 13: Secret PIN is never exposed in any API response; self-only photo upload & SVG blocked', async () => {
    const me = await owner.get('/api/auth/me');
    const dir = await owner.get('/api/employees');
    const emp = await owner.get('/api/employees/emp-m1');
    for (const resp of [me, dir, emp]) {
      assert.ok(!resp.text.includes('pin_hash'));
      assert.ok(!resp.text.includes('318472'));
      assert.ok(!resp.text.includes('904218'));
    }
    assert.equal((await owner.get('/api/secrets')).status, 403);

    // Owner CANNOT change another employee's photo (Master 9.4)!
    const foreignPhoto = await owner.post('/api/employees/emp-m1/photo', TINY_PNG, { raw: true, headers: { 'Content-Type': 'image/png' } });
    assert.equal(foreignPhoto.status, 403);

    // Employee CAN upload own PNG photo!
    const ownPhoto = await m1.post('/api/employees/emp-m1/photo', TINY_PNG, { raw: true, headers: { 'Content-Type': 'image/png' } });
    assert.equal(ownPhoto.status, 200);
    assert.ok(ownPhoto.json.photo_file_id);

    // Fake SVG rejected by magic-byte check!
    const svgBad = await m1.post('/api/employees/emp-m1/photo', Buffer.from('<svg onload="alert(1)"></svg>'), { raw: true, headers: { 'Content-Type': 'image/svg+xml' } });
    assert.equal(svgBad.status, 400);
  });

  it('Test 14: Night shift stays bound to start operational_date and shift ID across midnight', async () => {
    const created = await lpr1.post('/api/venues/venue-a/shifts', {
      operational_date: '2026-12-31',
      shift_label: 'Новогодняя ночь',
      start_time: '18:00',
      end_time: '04:00',
      employee_ids: ['emp-m1'],
    });
    assert.equal(created.status, 201);
    const rec = await m1.post('/api/venues/venue-a/hookahs', {
      shift_id: created.json.id,
      position_id: 'pos-classic',
      qty: 2,
      service_at: '2027-01-01T01:30:00+04:00',
    });
    assert.equal(rec.status, 201);
    // Operational date stays 2026-12-31 even though actual service happened after midnight!
    assert.equal(rec.json.operational_date, '2026-12-31');
    const row = app.db.prepare('SELECT shift_id, operational_date, service_at FROM hookah_records WHERE id = ?').get(rec.json.id);
    assert.equal(row.shift_id, created.json.id);
    assert.equal(row.operational_date, '2026-12-31');
  });

  it('Test 15: Closing shift blocks ordinary entry; controlled correction preserves history & audit is immutable', async () => {
    const closeRes = await lpr1.patch('/api/venues/venue-a/shifts/shift-a-today', { status: 'closed' });
    assert.equal(closeRes.status, 200);
    const blockedEntry = await m1.post('/api/venues/venue-a/hookahs', {
      shift_id: 'shift-a-today', position_id: 'pos-classic', qty: 1,
    });
    assert.equal(blockedEntry.status, 409);
    assert.equal(blockedEntry.json.error, 'SHIFT_CLOSED');

    // Authorized reopen to needs_correction allows tracked adjustment
    const reopen = await lpr1.patch('/api/venues/venue-a/shifts/shift-a-today', { status: 'needs_correction', reason: 'Забытая запись' });
    assert.equal(reopen.status, 200);
    const corr = await m1.post('/api/venues/venue-a/hookahs', {
      shift_id: 'shift-a-today', position_id: 'pos-classic', qty: 1,
    });
    assert.equal(corr.status, 201);

    // Audit log must reject UPDATE/DELETE at DB level!
    assert.throws(() => app.db.prepare("UPDATE audit_log SET reason = 'tampered'").run());
    assert.throws(() => app.db.prepare('DELETE FROM audit_log').run());
    const aud = await lpr1.get('/api/venues/venue-a/audit');
    assert.ok(aud.json.events.some((e) => e.action_type === 'shift.status_changed'));
  });

  it('LPR approval flow, candidate isolation, existing staff claim (no duplicate), login lockout & instant deactivation', async () => {
    // LPR cannot approve own LPR request or expand beyond own scope!
    const badScope = await lpr1.post('/api/lpr-requests', {
      target_user_id: 'user-m2', venue_ids: ['venue-d'], reason: 'Чужой объект',
    });
    assert.equal(badScope.status, 403);

    const reqLpr = await lpr1.post('/api/lpr-requests', {
      target_user_id: 'user-m2', venue_ids: ['venue-b'], reason: 'Назначение вторым ЛПР на B',
    });
    assert.equal(reqLpr.status, 201);
    assert.equal((await lpr1.post(`/api/lpr-requests/${reqLpr.json.id}/decide`, { decision: 'approved' })).status, 403);

    // Before approval, m2 still has NO access to venue-b analytics!
    const m2 = makeClient(baseUrl);
    assert.equal((await m2.post('/api/auth/login', { phone: '+994501000008', pin: '672914' })).status, 200);
    assert.equal((await m2.get('/api/overview')).json.mode, 'personal');

    // Owner approves -> m2 immediately gets LPR role on venue-b only!
    assert.equal((await owner.post(`/api/lpr-requests/${reqLpr.json.id}/decide`, { decision: 'approved' })).status, 200);
    assert.equal((await m2.get('/api/venues/venue-b')).status, 200);
    assert.equal((await m2.get('/api/venues/venue-a')).status, 403);

    // Candidate cannot access CRM before approval
    const anon = makeClient(baseUrl);
    assert.equal((await anon.post('/api/auth/candidate', {
      first_name: 'Али', last_name: 'Гасанов', phone: '+994558881122', residence: 'Баку, Ясамал',
    })).status, 201);
    assert.equal((await anon.get('/api/overview')).status, 401);

    // Existing unclaimed employee activates via invite code without creating duplicate profile
    const countBefore = app.db.prepare('SELECT COUNT(*) AS c FROM employees').get().c;
    const claim = await anon.post('/api/auth/claim', {
      phone: '+994501000011', invite_code: 'PK-7X4M-92', new_pin: '112233',
    });
    assert.equal(claim.status, 200);
    const countAfter = app.db.prepare('SELECT COUNT(*) AS c FROM employees').get().c;
    assert.equal(countAfter, countBefore);

    // Instant session revocation on deactivation!
    assert.equal((await owner.patch('/api/employees/emp-unclaimed/status', { status: 'archived' })).status, 200);
    assert.equal((await anon.get('/api/auth/me')).json.authenticated, false);
    assert.equal((await anon.get('/api/venues')).status, 401);

    // Moderator has ONLY explicitly granted rights (no candidates, no lpr approval, no venues create)
    assert.equal((await mod.get('/api/candidates')).status, 403);
    assert.equal((await mod.post('/api/venues', { name: 'Неавторизованное' })).status, 403);
    assert.equal((await mod.get('/api/venues/venue-a/techcards')).status, 200);

    // Brute-force lockout after 5 wrong PIN attempts
    const brute = makeClient(baseUrl);
    for (let i = 0; i < 4; i += 1) {
      assert.equal((await brute.post('/api/auth/login', { phone: '+994501000009', pin: '000000' })).status, 401);
    }
    assert.equal((await brute.post('/api/auth/login', { phone: '+994501000009', pin: '000000' })).status, 429);
    // Even valid PIN is blocked during lockout!
    assert.equal((await brute.post('/api/auth/login', { phone: '+994501000009', pin: '845231' })).status, 429);
  });

  it('v1.1: Registration issues self-visible PIN, multi-room chat RBAC (LPR vs Masters vs Venue), analytics snapshots & demo assets', async () => {
    // Direct registration creates master account + unique 6-digit PIN visible ONLY to self!
    const regClient = makeClient(baseUrl);
    const reg = await regClient.post('/api/auth/register', {
      first_name: 'Эльдар',
      last_name: 'Аббасов',
      phone: '+994559998877',
      residence: 'Баку, Ясамал',
    });
    assert.equal(reg.status, 201);
    assert.match(reg.json.issued_pin, /^\d{6}$/);
    assert.equal(reg.json.user.role, 'master');

    // Duplicate phone blocked
    const dupReg = await makeClient(baseUrl).post('/api/auth/register', {
      first_name: 'Дубль',
      last_name: 'Тест',
      phone: '+994559998877',
      residence: 'Баку',
    });
    assert.equal(dupReg.status, 409);

    // Self-only PIN reveal returns exact issued PIN
    const myPin = await regClient.get('/api/me/pin');
    assert.equal(myPin.status, 200);
    assert.equal(myPin.json.pin, reg.json.issued_pin);

    // Login with issued PIN succeeds
    regClient.clearCookie();
    assert.equal((await regClient.post('/api/auth/login', { phone: '+994559998877', pin: reg.json.issued_pin })).status, 200);

    // Owner cannot read another user's pin_enc or plaintext PIN via any endpoint
    const ownerDir = await owner.get('/api/employees');
    assert.ok(!ownerDir.text.includes('pin_enc'));
    assert.ok(!ownerDir.text.includes(reg.json.issued_pin));

    // Role-separated chat rooms RBAC!
    const ownerRooms = (await owner.get('/api/chats/rooms?period=week')).json.rooms.map((r) => r.key);
    assert.ok(ownerRooms.includes('lpr'));
    assert.ok(ownerRooms.includes('masters'));
    assert.ok(ownerRooms.includes('global'));
    assert.ok(ownerRooms.includes('venue:venue-d'));

    const lpr1Rooms = (await lpr1.get('/api/chats/rooms?period=week')).json.rooms.map((r) => r.key);
    assert.ok(lpr1Rooms.includes('lpr'));
    assert.ok(!lpr1Rooms.includes('masters'));
    assert.ok(!lpr1Rooms.includes('venue:venue-d'));
    assert.equal((await lpr1.get('/api/chats/rooms/masters/messages')).status, 403);
    assert.equal((await lpr1.get('/api/chats/rooms/venue%3Avenue-d/messages')).status, 403);

    const m1Rooms = (await m1.get('/api/chats/rooms?period=week')).json.rooms.map((r) => r.key);
    assert.ok(m1Rooms.includes('masters'));
    assert.ok(!m1Rooms.includes('lpr'));
    assert.equal((await m1.get('/api/chats/rooms/lpr/messages')).status, 403);

    // Analytics snapshot inside LPR room computes server-side revenue; master venue snapshot redacts revenue!
    const lprSnap = await lpr1.post('/api/chats/rooms/lpr/snapshot', { period: 'week', note: 'Тест LPR' });
    assert.equal(lprSnap.status, 201);
    assert.ok(typeof lprSnap.json.meta.totals.revenue_qepik === 'number');

    const m1Snap = await m1.post('/api/chats/rooms/venue%3Avenue-a/snapshot', { period: 'week', note: 'Тест мастера' });
    assert.equal(m1Snap.status, 201);
    assert.equal(m1Snap.json.meta.scoped_to_self, true);
    assert.equal(m1Snap.json.meta.totals.revenue_qepik, null);

    // Demo assets uploaded and access-scoped properly
    const imgA_lpr1 = await lpr1.get('/api/files/file-demo-venue-a');
    assert.equal(imgA_lpr1.status, 200);
    assert.equal(imgA_lpr1.headers.get('content-type'), 'image/jpeg');
    const imgA_lpr2 = await lpr2.get('/api/files/file-demo-venue-a');
    assert.equal(imgA_lpr2.status, 403);
    const imgTech = await m1.get('/api/files/file-demo-pos-classic');
    assert.equal(imgTech.status, 200);
  });

  it('v1.2: Overview live pulse, analytics drill-down, private DMs, AI BYOK key safety, and delete venue/employee freeing phone/name', async () => {
    // 1. Operational Overview live endpoint
    const ov = await owner.get('/api/overview/live');
    assert.equal(ov.status, 200);
    assert.ok(ov.json.today_kpis.count >= 0);
    assert.ok(Array.isArray(ov.json.active_shifts));
    assert.ok(Array.isArray(ov.json.venue_pulse));

    // Master only sees personal mode in overview/live
    const mOv = await m1.get('/api/overview/live');
    assert.equal(mOv.status, 200);
    assert.equal(mOv.json.mode, 'personal');
    assert.equal(mOv.json.today_kpis.revenue_qepik, null);

    // 2. Analytics drill-down (day + group breakdown)
    const today = ov.json.today;
    const day = await owner.get(`/api/analytics/day?date=${today}`);
    assert.equal(day.status, 200);
    assert.ok(day.json.records.length > 0);
    const brk = await owner.get(`/api/analytics/breakdown?group_id=classic&period=month&date=${today}`);
    assert.equal(brk.status, 200);
    assert.ok(brk.json.by_venue.length > 0);

    // 3. Direct Messages (DM) strict privacy
    const dmSend = await owner.post('/api/chats/rooms/dm%3Auser-lpr1/messages', { body: 'Личный тест для Айдан' });
    assert.equal(dmSend.status, 201);
    const lpr1Msgs = await lpr1.get('/api/chats/rooms/dm%3Auser-owner/messages');
    assert.equal(lpr1Msgs.status, 200);
    assert.ok(lpr1Msgs.json.messages.some((m) => m.body === 'Личный тест для Айдан'));
    // Third party (lpr2) opening dm:user-owner only sees lpr2<->owner thread, NEVER owner<->lpr1!
    const lpr2Msgs = await lpr2.get('/api/chats/rooms/dm%3Auser-owner/messages');
    assert.equal(lpr2Msgs.status, 200);
    assert.ok(!lpr2Msgs.json.messages.some((m) => m.body === 'Личный тест для Айдан'));

    // 4. AI BYOK config safety (owner-only, key never returned plaintext)
    assert.equal((await lpr1.put('/api/ai/config', { provider: 'openai', api_key: 'sk-test-1234567890' })).status, 403);
    const savedAi = await owner.put('/api/ai/config', { provider: 'openai', model: 'gpt-4o-mini', api_key: 'sk-test-secret-9876' });
    assert.equal(savedAi.status, 200);
    assert.equal(savedAi.json.configured, true);
    assert.equal(savedAi.json.key_hint, '••••9876');
    assert.ok(!savedAi.text.includes('sk-test-secret-9876'));
    const aiStatus = await owner.get('/api/ai/status');
    assert.equal(aiStatus.json.configured, true);
    assert.ok(!aiStatus.text.includes('sk-test-secret-9876'));
    await owner.put('/api/ai/config', { clear_key: true });
    assert.equal((await owner.get('/api/ai/status')).json.configured, false);
    assert.equal((await owner.post('/api/ai/chat', { message: 'Привет' })).status, 400);

    // 5. Delete venue frees name & hides venue (owner only)
    const vCreate = await owner.post('/api/venues', { name: 'Заведение Удаляемое', address: 'Тест' });
    assert.equal(vCreate.status, 201);
    assert.equal((await lpr1.delete(`/api/venues/${vCreate.json.id}`)).status, 403);
    assert.equal((await owner.delete(`/api/venues/${vCreate.json.id}`)).status, 200);
    const venuesAfter = (await owner.get('/api/venues?archived=1')).json.venues.map((v) => v.id);
    assert.ok(!venuesAfter.includes(vCreate.json.id));
    // Re-creating same name works!
    const vRecreate = await owner.post('/api/venues', { name: 'Заведение Удаляемое', address: 'Новый' });
    assert.equal(vRecreate.status, 201);

    // 6. Delete employee frees phone for re-registration (hard delete when no ops)
    const tmpEmp = await makeClient(baseUrl).post('/api/auth/register', {
      first_name: 'Тест', last_name: 'Удаления', phone: '+994551234567', residence: 'Баку',
    });
    assert.equal(tmpEmp.status, 201);
    const empId = tmpEmp.json.user.employee_id;
    assert.equal((await lpr1.delete(`/api/employees/${empId}`)).status, 403);
    const delRes = await owner.delete(`/api/employees/${empId}`);
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.mode, 'hard_deleted');
    // Same phone can register again!
    const reReg = await makeClient(baseUrl).post('/api/auth/register', {
      first_name: 'Новый', last_name: 'ВладелецНомера', phone: '+994551234567', residence: 'Баку',
    });
    assert.equal(reReg.status, 201);

    // 7. Delete employee WITH history anonymizes & frees phone number
    const delM4 = await owner.delete('/api/employees/emp-m4');
    assert.equal(delM4.status, 200);
    assert.equal(delM4.json.mode, 'anonymized_phone_freed');
    const reRegM4 = await makeClient(baseUrl).post('/api/auth/register', {
      first_name: 'Повтор', last_name: 'Номера', phone: '+994501000010', residence: 'Баку',
    });
    assert.equal(reRegM4.status, 201);
  });

  it('v1.3: Baku satellite monitoring map scoping, auto-geocoding, manual pin move & deleted venue removal', async () => {
    // Owner sees all 4 active demo venues with valid Baku coordinates
    const ownerMap = await owner.get('/api/map/venues');
    assert.equal(ownerMap.status, 200);
    assert.equal(ownerMap.json.can_manage, true);
    assert.ok(ownerMap.json.center && ownerMap.json.center.lat > 40 && ownerMap.json.center.lng > 49);
    for (const id of ['venue-a', 'venue-b', 'venue-c', 'venue-d']) {
      const v = ownerMap.json.venues.find((x) => x.id === id);
      assert.ok(v, `missing ${id} on owner map`);
      assert.ok(typeof v.lat === 'number' && v.lat > 40.2 && v.lat < 40.6);
      assert.ok(typeof v.lng === 'number' && v.lng > 49.6 && v.lng < 50.2);
      assert.equal(typeof v.today_revenue_qepik, 'number');
    }

    // LPR1 sees A/B/C ONLY (never D!)
    const lpr1Map = await lpr1.get('/api/map/venues');
    assert.equal(lpr1Map.status, 200);
    assert.equal(lpr1Map.json.can_manage, false);
    const lpr1Ids = lpr1Map.json.venues.map((x) => x.id);
    assert.ok(lpr1Ids.includes('venue-a'));
    assert.ok(!lpr1Ids.includes('venue-d'));

    // Master does not see revenue on map
    const m1Map = await m1.get('/api/map/venues');
    assert.equal(m1Map.status, 200);
    for (const v of m1Map.json.venues) {
      assert.equal(v.today_revenue_qepik, null);
    }

    // Geocode endpoint is protected (owner/venues:manage only)
    assert.equal((await lpr1.post('/api/venues/geocode', { address: 'Баку, Низами' })).status, 403);
    const geo = await owner.post('/api/venues/geocode', { address: 'Баку, ул. Низами 99' });
    assert.equal(geo.status, 200);
    assert.equal(geo.json.found, true);
    assert.ok(typeof geo.json.lat === 'number' && typeof geo.json.lng === 'number');

    // Creating a venue auto-geocodes its Baku address (works offline via fallback hints)
    const created = await owner.post('/api/venues', { name: 'Заведение Карта Тест', address: 'Баку, проспект Гейдара Алиева 12' });
    assert.equal(created.status, 201);
    assert.equal(created.json.geocoded, true);
    assert.ok(typeof created.json.lat === 'number' && typeof created.json.lng === 'number');
    assert.ok(ownerMap.json.venues.every((x) => x.id !== created.json.id));

    const mapAfterCreate = await owner.get('/api/map/venues');
    const pin = mapAfterCreate.json.venues.find((x) => x.id === created.json.id);
    assert.ok(pin);
    assert.equal(pin.lat, created.json.lat);

    // Manual pin reposition via PATCH
    const moved = await owner.patch(`/api/venues/${created.json.id}`, { lat: 40.371234, lng: 49.845678 });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.lat, 40.371234);
    assert.equal(moved.json.lng, 49.845678);

    // Invalid coords rejected
    assert.equal((await owner.patch(`/api/venues/${created.json.id}`, { lat: '', lng: '' })).status, 400);

    // Deleting the venue removes it from the map immediately
    assert.equal((await owner.delete(`/api/venues/${created.json.id}`)).status, 200);
    const mapAfterDel = await owner.get('/api/map/venues');
    assert.ok(!mapAfterDel.json.venues.some((x) => x.id === created.json.id));
  });
});
