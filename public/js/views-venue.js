import { api, makeIdempotencyKey, uploadImage } from './api-client.js';
import { getLocale, t, tAudit, tGroup } from './i18n.js';
import {
  addDays, esc, fmtAzn, fmtAznInput, fmtDateTimeInTz, fmtDayLabel, fmtGrams,
  fmtGramsInput, fmtTimeInTz, icon, initials, openDrawer, openModal, thumbMarkup, toast,
} from './ui.js';
import { bindAnalyticsInteractions, bindPeriodControls, renderAnalyticsBody, renderPeriodControls } from './views-network.js';

function periodQuery(p) {
  if (p.mode === 'custom' && p.from && p.to) return `period=custom&from=${encodeURIComponent(p.from)}&to=${encodeURIComponent(p.to)}`;
  return `period=${encodeURIComponent(p.mode || 'week')}&date=${encodeURIComponent(p.date || '')}`;
}

export async function renderVenueWorkspace(el, app) {
  const venueId = app.state.venueId;
  const tab = app.state.venueTab || 'calendar';
  el.innerHTML = `<p class="muted">${esc(t('loading'))}</p>`;

  const [vRes, listRes] = await Promise.all([
    api(`/api/venues/${encodeURIComponent(venueId)}`),
    api('/api/venues'),
  ]);
  const venue = vRes.venue;
  app.state.activeVenueName = venue.name;
  app.updateTopContext();

  const tabs = [
    ['calendar', t('tabCalendar')],
    ['hookahs', t('tabHookahs')],
    ['techcards', t('tabTechcards')],
    ['analytics', t('tabAnalytics')],
    ...(app.state.user.role !== 'investor' || app.hasPerm('chat:venue') ? [['chat', t('tabChat')]] : []),
    ...(venue.can_view_audit ? [['history', t('tabHistory')]] : []),
  ];
  const activeTab = tabs.some(([k]) => k === tab) ? tab : 'calendar';

  el.innerHTML = `
    <div class="venue-header">
      <div class="venue-header-main">
        ${thumbMarkup(venue.photo_file_id, t('photo'), 'lg')}
        <div style="display:grid;gap:4px;min-width:0">
          <h1>${esc(venue.name)}</h1>
          <p class="caption">${esc(venue.address || '—')} · ${esc(t('lprLabel'))}: ${esc(venue.lprs.map((l) => l.display_name).join(', ') || '—')}</p>
        </div>
      </div>
      <div class="head-actions">
        ${listRes.venues.length > 1 ? `
          <select class="select" id="venue-switcher" style="width:auto;min-width:190px" aria-label="${esc(t('venueSwitch'))}">
            ${listRes.venues.map((v) => `<option value="${esc(v.id)}" ${v.id === venueId ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}
          </select>
        ` : ''}
        ${venue.can_edit_photo ? `
          <label class="btn secondary sm upload-btn">
            ${icon('upload', 14)} ${esc(t('uploadPhoto'))}
            <input type="file" accept="image/png,image/jpeg,image/webp" id="venue-photo-input">
          </label>
        ` : ''}
        <button type="button" class="btn secondary sm" id="btn-show-on-map">${icon('map', 14)} ${esc(t('mapShowOnMap'))}</button>
        ${venue.can_edit_venue ? `<button type="button" class="btn secondary sm" id="btn-edit-venue">${esc(t('edit'))}</button>` : ''}
      </div>
    </div>

    <div class="venue-tabs">
      ${tabs.map(([k, lbl]) => `<button type="button" class="venue-tab ${activeTab === k ? 'active' : ''}" data-venue-tab="${k}">${esc(lbl)}</button>`).join('')}
    </div>
    <div id="venue-tab-body"></div>
  `;

  el.querySelector('#btn-show-on-map').addEventListener('click', () => {
    app.state.mapFocusVenueId = venueId;
    app.go('map');
  });
  el.querySelectorAll('[data-venue-tab]').forEach((b) => {
    b.addEventListener('click', () => {
      if (b.dataset.venueTab === 'chat') {
        app.openVenue(venueId, 'chat');
        return;
      }
      app.state.venueTab = b.dataset.venueTab;
      app.syncHistory();
      app.render();
    });
  });
  const switcher = el.querySelector('#venue-switcher');
  if (switcher) switcher.addEventListener('change', () => app.openVenue(switcher.value, activeTab));

  const vPhoto = el.querySelector('#venue-photo-input');
  if (vPhoto) {
    vPhoto.addEventListener('change', async () => {
      if (!vPhoto.files[0]) return;
      try {
        await uploadImage(`/api/venues/${encodeURIComponent(venueId)}/photo`, vPhoto.files[0]);
        toast(t('photoUpdated'), 'ok');
        app.render();
      } catch (err) { toast(err.message, 'err'); }
    });
  }
  const editV = el.querySelector('#btn-edit-venue');
  if (editV) {
    const origLat = venue.lat !== null && venue.lat !== undefined ? String(venue.lat) : '';
    const origLng = venue.lng !== null && venue.lng !== undefined ? String(venue.lng) : '';
    editV.addEventListener('click', () => {
      openModal(t('editVenue'), `
        <form class="form-stack" id="form-edit-venue">
          <div class="field"><label>${esc(t('venueName'))}</label><input class="input" name="name" value="${esc(venue.name)}" required></div>
          <div class="field">
            <label>${esc(t('venueAddress'))}</label>
            <div style="display:flex;gap:8px">
              <input class="input" name="address" id="ev-address" value="${esc(venue.address)}" style="flex:1">
              <button type="button" class="btn secondary sm" id="ev-find-coords" style="white-space:nowrap">${icon('pin', 14)} ${esc(t('mapFindCoordsBtn'))}</button>
            </div>
            <span class="caption" id="ev-geo-status">${esc(t('mapAutoGeocodeHint'))}</span>
          </div>
          <div class="field-row">
            <div class="field"><label>${esc(t('mapLat'))}</label><input class="input num" name="lat" id="ev-lat" value="${esc(origLat)}" placeholder="40.3739"></div>
            <div class="field"><label>${esc(t('mapLng'))}</label><input class="input num" name="lng" id="ev-lng" value="${esc(origLng)}" placeholder="49.8427"></div>
          </div>
          <span class="caption">${esc(t('mapCoordsHint'))}</span>
          <div class="field"><label>${esc(t('venueDesc'))}</label><textarea class="textarea" name="description">${esc(venue.description)}</textarea></div>
          <div style="display:flex;gap:8px;justify-content:space-between;flex-wrap:wrap">
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="button" class="btn secondary sm" id="btn-archive-venue">${esc(venue.status === 'active' ? t('venueArchive') : t('venueRestore'))}</button>
              ${app.state.user.role === 'owner' ? `<button type="button" class="btn danger sm" id="btn-delete-venue">${esc(t('deleteVenue'))}</button>` : ''}
            </div>
            <button type="submit" class="btn">${esc(t('save'))}</button>
          </div>
        </form>
      `, (modal, close) => {
        const geoStatus = modal.querySelector('#ev-geo-status');
        modal.querySelector('#ev-find-coords').addEventListener('click', async () => {
          const addr = modal.querySelector('#ev-address').value.trim();
          if (!addr) return;
          geoStatus.textContent = t('loading');
          try {
            const g = await api('/api/venues/geocode', { method: 'POST', body: { address: addr } });
            if (g.found) {
              modal.querySelector('#ev-lat').value = String(g.lat);
              modal.querySelector('#ev-lng').value = String(g.lng);
              geoStatus.textContent = `${t('mapFoundCoords')}: ${g.lat}, ${g.lng}`;
            } else {
              geoStatus.textContent = t('mapNotFoundCoords');
            }
          } catch (err) {
            geoStatus.textContent = err.message;
          }
        });
        const delBtn = modal.querySelector('#btn-delete-venue');
        if (delBtn) {
          delBtn.addEventListener('click', async () => {
            if (!confirm(`${t('deleteVenue')}: ${venue.name}?\n\n${t('deleteVenueWarn')}`)) return;
            try {
              await api(`/api/venues/${encodeURIComponent(venueId)}`, { method: 'DELETE' });
              close();
              toast(t('deletedOk'), 'ok');
              app.go('venues');
            } catch (err) { toast(err.message, 'err'); }
          });
        }
        modal.querySelector('#btn-archive-venue').addEventListener('click', async () => {
          try {
            await api(`/api/venues/${encodeURIComponent(venueId)}`, {
              method: 'PATCH',
              body: { status: venue.status === 'active' ? 'archived' : 'active' },
            });
            close();
            toast(t('savedOk'), 'ok');
            app.render();
          } catch (err) { toast(err.message, 'err'); }
        });
        modal.querySelector('#form-edit-venue').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const raw = Object.fromEntries(new FormData(ev.target).entries());
          const body = {
            name: raw.name,
            address: raw.address,
            description: raw.description,
          };
          const newLat = raw.lat.trim();
          const newLng = raw.lng.trim();
          if (newLat && newLng && (newLat !== origLat || newLng !== origLng)) {
            body.lat = Number(newLat.replace(',', '.'));
            body.lng = Number(newLng.replace(',', '.'));
          }
          try {
            await api(`/api/venues/${encodeURIComponent(venueId)}`, { method: 'PATCH', body });
            close();
            toast(t('savedOk'), 'ok');
            app.render();
          } catch (err) { toast(err.message, 'err'); }
        });
      });
    });
  }

  const body = el.querySelector('#venue-tab-body');
  if (activeTab === 'calendar') await renderCalendarTab(body, app, venue);
  else if (activeTab === 'hookahs') await renderHookahsTab(body, app, venue);
  else if (activeTab === 'techcards') await renderTechcardsTab(body, app, venue);
  else if (activeTab === 'analytics') await renderVenueAnalyticsTab(body, app, venue);
  else if (activeTab === 'history') await renderHistoryTab(body, venue);
}

async function renderCalendarTab(el, app, venue) {
  const mode = app.state.calMode === 'week' ? 'week' : 'month';
  const anchor = app.state.calDate || venue.today;
  const selectedDay = app.state.calSelectedDay || venue.today;
  // Always load the full month around anchor so clicking any cell shows its shifts instantaneously!
  const monthStr = anchor.slice(0, 7);
  const data = await api(`/api/venues/${encodeURIComponent(venue.id)}/shifts?period=month&date=${anchor}`);
  const byDate = new Map();
  for (const s of data.shifts) {
    if (!byDate.has(s.operational_date)) byDate.set(s.operational_date, []);
    byDate.get(s.operational_date).push(s);
  }

  // Build aligned Mon..Sun calendar cells with ZERO horizontal scrolling!
  const dowLabels = getLocale() === 'az'
    ? ['B.e', 'Ç.a', 'Ç', 'C.a', 'C', 'Ş', 'B']
    : ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

  const [yr, mo] = monthStr.split('-').map(Number);
  let cells = [];
  let rangeTitle = '';
  if (mode === 'month') {
    const firstDt = new Date(Date.UTC(yr, mo - 1, 1));
    const lastDay = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
    const leadOffset = (firstDt.getUTCDay() + 6) % 7; // Mon=0..Sun=6
    const startCell = addDays(`${monthStr}-01`, -leadOffset);
    const totalCells = Math.ceil((leadOffset + lastDay) / 7) * 7;
    for (let i = 0; i < totalCells; i += 1) {
      cells.push(addDays(startCell, i));
    }
    rangeTitle = new Intl.DateTimeFormat(getLocale() === 'az' ? 'az-AZ' : 'ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(firstDt);
  } else {
    const dt = new Date(Date.UTC(Number(anchor.slice(0, 4)), Number(anchor.slice(5, 7)) - 1, Number(anchor.slice(8, 10))));
    const leadOffset = (dt.getUTCDay() + 6) % 7;
    const monday = addDays(anchor, -leadOffset);
    for (let i = 0; i < 7; i += 1) cells.push(addDays(monday, i));
    rangeTitle = `${cells[0].slice(5)} — ${cells[6].slice(5)}`;
  }

  const dayShifts = byDate.get(selectedDay) || [];
  const shiftCardHtml = (s) => {
    const startT = fmtTimeInTz(s.planned_start_at, venue.timezone);
    const endT = fmtTimeInTz(s.planned_end_at, venue.timezone);
    return `
      <button type="button" class="shift-card" data-shift-id="${esc(s.id)}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <strong class="num">${esc(startT)}–${esc(endT)}</strong>
          ${s.shift_label ? `<span class="caption">${esc(s.shift_label)}</span>` : ''}
        </div>
        <span>${s.staff.map((st) => esc(st.full_name)).join(', ') || '—'}</span>
        <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:2px">
          <span class="pill ${s.status === 'closed' ? '' : s.status === 'open' ? 'ok' : 'info'}" style="font-size:10px;min-height:20px;padding:0 6px">${esc(t(`shift_${s.status}`))}</span>
          ${s.pending_transfers.length ? `<span class="pill warn" style="font-size:10px;min-height:20px;padding:0 6px">${esc(t('transferRequestBadge'))}</span>` : ''}
        </div>
      </button>
    `;
  };

  el.innerHTML = `
    <div class="cal-venue-banner">
      ${icon('venues', 14)}
      <span>${esc(t('calendarVenueHint'))}</span>
      <strong>${esc(venue.name)}</strong>
    </div>

    <div class="page-head" style="margin-bottom:14px">
      <div class="head-actions">
        <div class="segmented">
          <button type="button" data-cal-mode="month" class="${mode === 'month' ? 'active' : ''}">${esc(t('periodMonth'))}</button>
          <button type="button" data-cal-mode="week" class="${mode === 'week' ? 'active' : ''}">${esc(t('periodWeek'))}</button>
        </div>
        <button type="button" class="btn secondary sm" id="cal-prev">←</button>
        <button type="button" class="btn secondary sm" id="cal-today">${esc(t('today'))}</button>
        <button type="button" class="btn secondary sm" id="cal-next">→</button>
        <strong style="text-transform:capitalize">${esc(rangeTitle)}</strong>
      </div>
      ${venue.can_manage_shifts ? `<button type="button" class="btn" id="btn-create-shift">${icon('plus', 16)} ${esc(t('createShift'))}</button>` : ''}
    </div>

    <div class="cal-layout">
      <div class="card" style="padding:14px">
        <div class="cal-dow-row">${dowLabels.map((lbl) => `<span>${esc(lbl)}</span>`).join('')}</div>
        <div class="cal-grid-clean">
          ${cells.map((d) => {
            const list = byDate.get(d) || [];
            const inMonth = mode === 'week' || d.slice(0, 7) === monthStr;
            const hasOpen = list.some((s) => s.status === 'open');
            const hasTransfer = list.some((s) => s.pending_transfers && s.pending_transfers.length > 0);
            return `
              <button type="button" class="cal-tile ${!inMonth ? 'other-month' : ''} ${d === venue.today ? 'today' : ''} ${d === selectedDay ? 'selected' : ''}" data-pick-day="${esc(d)}">
                <span class="cal-tile-num">${esc(Number(d.slice(8)))}</span>
                <div class="cal-tile-badges">
                  ${list.length ? `<span class="cal-dot-pill ${hasOpen ? 'open' : ''}">${esc(list.length)} ${esc(t('shiftsShort'))}</span>` : ''}
                  ${hasTransfer ? `<span class="cal-dot-pill transfer">⇄</span>` : ''}
                </div>
              </button>
            `;
          }).join('')}
        </div>
      </div>

      <aside class="cal-day-panel">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div>
            <h3>${esc(fmtDayLabel(selectedDay))}</h3>
            <span class="caption num">${esc(selectedDay)} · ${esc(venue.name)}</span>
          </div>
          ${venue.can_manage_shifts ? `<button type="button" class="btn secondary sm" id="btn-create-shift-day">${icon('plus', 14)}</button>` : ''}
        </div>
        ${dayShifts.length ? dayShifts.map(shiftCardHtml).join('') : `<p class="caption" style="padding:16px 0;text-align:center">${esc(t('noShifts'))}</p>`}
        ${venue.can_manage_shifts ? `<button type="button" class="btn secondary sm full" id="btn-create-shift-bottom">${icon('plus', 14)} ${esc(t('createShiftOnDay'))}</button>` : ''}
      </aside>
    </div>
  `;

  el.querySelectorAll('[data-cal-mode]').forEach((b) => {
    b.addEventListener('click', () => { app.state.calMode = b.dataset.calMode; app.render(); });
  });
  const step = mode === 'week' ? 7 : 30;
  el.querySelector('#cal-prev').addEventListener('click', () => { app.state.calDate = addDays(anchor, -step); app.render(); });
  el.querySelector('#cal-today').addEventListener('click', () => { app.state.calDate = venue.today; app.state.calSelectedDay = venue.today; app.render(); });
  el.querySelector('#cal-next').addEventListener('click', () => { app.state.calDate = addDays(anchor, step); app.render(); });

  el.querySelectorAll('[data-pick-day]').forEach((b) => {
    b.addEventListener('click', () => {
      app.state.calSelectedDay = b.dataset.pickDay;
      app.state.calDate = b.dataset.pickDay;
      app.render();
    });
  });

  el.querySelectorAll('[data-shift-id]').forEach((b) => {
    b.addEventListener('click', () => {
      const shift = data.shifts.find((s) => s.id === b.dataset.shiftId);
      if (shift) openShiftDrawer(shift, venue, app);
    });
  });

  const openCreateShift = async (defaultDate) => {
    const empRes = await api(`/api/employees?date=${encodeURIComponent(defaultDate)}&start_time=18:00&end_time=04:00`);
    openModal(`${t('createShift')} · ${venue.name}`, `
      <form class="form-stack" id="form-shift">
        <div class="field-row">
          <div class="field"><label>${esc(t('date'))}</label><input class="input" name="operational_date" type="date" value="${esc(defaultDate)}" required></div>
          <div class="field"><label>${esc(t('shiftLabel'))}</label><input class="input" name="shift_label" placeholder="Ночь / Вечер"></div>
        </div>
        <div class="field-row">
          <div class="field"><label>${esc(t('startTime'))}</label><input class="input" name="start_time" type="time" value="18:00" required></div>
          <div class="field"><label>${esc(t('endTime'))}</label><input class="input" name="end_time" type="time" value="04:00" required></div>
        </div>
        <p class="caption">${esc(t('overnightHint'))}</p>
        <div class="field">
          <label>${esc(t('assignStaff'))}</label>
          <div class="check-list">
            ${empRes.employees.map((e) => `
              <label class="check-item">
                <input type="checkbox" name="employee_ids" value="${esc(e.id)}">
                <span>${esc(e.full_name)}</span>
                <span class="pill ${e.availability === 'busy' ? 'busy' : 'ok'}" style="margin-left:auto;font-size:10px;min-height:20px">${esc(t(`avail_${e.availability}`))}</span>
              </label>
            `).join('')}
          </div>
        </div>
        <div class="form-error" id="m-err"></div>
        <button type="submit" class="btn full">${esc(t('create'))}</button>
      </form>
    `, (modal, close) => {
      modal.querySelector('#form-shift').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          await api(`/api/venues/${encodeURIComponent(venue.id)}/shifts`, {
            method: 'POST',
            body: {
              operational_date: fd.get('operational_date'),
              shift_label: fd.get('shift_label'),
              start_time: fd.get('start_time'),
              end_time: fd.get('end_time'),
              employee_ids: fd.getAll('employee_ids'),
            },
          });
          app.state.calSelectedDay = fd.get('operational_date');
          close();
          toast(t('savedOk'), 'ok');
          app.render();
        } catch (err) {
          modal.querySelector('#m-err').textContent = err.message;
        }
      });
    });
  };

  for (const sel of ['#btn-create-shift', '#btn-create-shift-day', '#btn-create-shift-bottom']) {
    const b = el.querySelector(sel);
    if (b) b.addEventListener('click', () => openCreateShift(selectedDay));
  }
}

async function openShiftDrawer(shift, venue, app) {
  const startT = fmtTimeInTz(shift.planned_start_at, venue.timezone);
  const endT = fmtTimeInTz(shift.planned_end_at, venue.timezone);
  let empOptions = [];
  if (venue.can_manage_shifts) {
    const empRes = await api(`/api/employees?date=${encodeURIComponent(shift.operational_date)}&start_time=${encodeURIComponent(startT)}&end_time=${encodeURIComponent(endT)}`);
    empOptions = empRes.employees;
  }
  const assignedIds = new Set(shift.staff.map((s) => s.employee_id));

  openDrawer(`${t('editShift')} · ${shift.operational_date}`, `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
      <strong class="num" style="font-size:18px">${esc(startT)}–${esc(endT)} ${shift.shift_label ? `· ${esc(shift.shift_label)}` : ''}</strong>
      <span class="pill ${shift.status === 'closed' ? '' : shift.status === 'open' ? 'ok' : 'info'}">${esc(t(`shift_${shift.status}`))}</span>
    </div>

    ${shift.pending_transfers.length ? `
      <div class="notice warn">${esc(t('transferRequestBadge'))}: ${shift.pending_transfers.map((tr) => esc(tr.employee_name)).join(', ')}</div>
    ` : ''}

    <div class="card" style="padding:14px;display:grid;gap:8px">
      <h3>${esc(t('assignStaff'))}</h3>
      ${shift.staff.length ? shift.staff.map((st) => `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <div style="display:flex;align-items:center;gap:8px">${thumbMarkup(st.photo_file_id, initials(st.full_name), 'round sm')}<span>${esc(st.full_name)}</span></div>
          ${venue.can_manage_shifts ? `<button type="button" class="btn secondary sm" data-transfer-emp="${esc(st.employee_id)}">${esc(t('transferEmployee'))}</button>` : ''}
        </div>
      `).join('') : `<span class="caption">${esc(t('empty'))}</span>`}
    </div>

    ${venue.can_manage_shifts ? `
      <form class="form-stack card" id="form-edit-shift" style="padding:14px">
        <div class="field-row">
          <div class="field"><label>${esc(t('startTime'))}</label><input class="input" name="start_time" type="time" value="${esc(startT)}"></div>
          <div class="field"><label>${esc(t('endTime'))}</label><input class="input" name="end_time" type="time" value="${esc(endT)}"></div>
        </div>
        <div class="field">
          <label>${esc(t('assignStaff'))}</label>
          <div class="check-list">
            ${empOptions.map((e) => `
              <label class="check-item"><input type="checkbox" name="employee_ids" value="${esc(e.id)}" ${assignedIds.has(e.id) ? 'checked' : ''}>${esc(e.full_name)}</label>
            `).join('')}
          </div>
        </div>
        <button type="submit" class="btn sm">${esc(t('save'))}</button>
      </form>
    ` : ''}

    ${venue.can_close_shifts ? `
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${shift.status === 'planned' ? `<button type="button" class="btn secondary sm" data-shift-status="open">${esc(t('openShift'))}</button>` : ''}
        ${shift.status !== 'closed' ? `<button type="button" class="btn danger sm" data-shift-status="closed">${esc(t('closeShift'))}</button>` : `<button type="button" class="btn secondary sm" data-shift-status="needs_correction">${esc(t('reopenCorrection'))}</button>`}
      </div>
    ` : ''}
  `, (drawer, close) => {
    const editForm = drawer.querySelector('#form-edit-shift');
    if (editForm) {
      editForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(editForm);
        try {
          await api(`/api/venues/${encodeURIComponent(venue.id)}/shifts/${encodeURIComponent(shift.id)}`, {
            method: 'PATCH',
            body: {
              operational_date: shift.operational_date,
              start_time: fd.get('start_time'),
              end_time: fd.get('end_time'),
              employee_ids: fd.getAll('employee_ids'),
            },
          });
          close();
          toast(t('savedOk'), 'ok');
          app.render();
        } catch (err) { toast(err.message, 'err'); }
      });
    }
    drawer.querySelectorAll('[data-shift-status]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await api(`/api/venues/${encodeURIComponent(venue.id)}/shifts/${encodeURIComponent(shift.id)}`, {
            method: 'PATCH',
            body: { status: b.dataset.shiftStatus },
          });
          close();
          toast(t('savedOk'), 'ok');
          app.render();
        } catch (err) { toast(err.message, 'err'); }
      });
    });
    drawer.querySelectorAll('[data-transfer-emp]').forEach((b) => {
      b.addEventListener('click', async () => {
        const empId = b.dataset.transferEmp;
        const vRes = await api('/api/venues');
        const shiftLists = await Promise.all(
          vRes.venues.map(async (v) => {
            const sRes = await api(`/api/venues/${encodeURIComponent(v.id)}/shifts?period=month&date=${shift.operational_date}`);
            return sRes.shifts.filter((s) => s.id !== shift.id && s.status !== 'closed').map((s) => ({ ...s, venue_name: v.name }));
          }),
        );
        const candidates = shiftLists.flat();
        openModal(t('transferEmployee'), `
          <form class="form-stack" id="form-transfer">
            <div class="field">
              <label>${esc(t('targetShift'))}</label>
              <select class="select" name="target_shift_id" required>
                ${candidates.map((s) => `<option value="${esc(s.id)}">${esc(s.venue_name)} · ${esc(s.operational_date)} (${esc(fmtTimeInTz(s.planned_start_at))})</option>`).join('')}
              </select>
            </div>
            <div class="field"><label>${esc(t('reason'))}</label><input class="input" name="reason"></div>
            <div class="form-error" id="m-err"></div>
            <button type="submit" class="btn full">${esc(t('confirm'))}</button>
          </form>
        `, (modal, closeModal) => {
          modal.querySelector('#form-transfer').addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.target);
            try {
              const res = await api('/api/transfers', {
                method: 'POST',
                body: { employee_id: empId, source_shift_id: shift.id, target_shift_id: fd.get('target_shift_id'), reason: fd.get('reason') },
              });
              closeModal();
              close();
              toast(res.status === 'pending' ? t('transferSideApproved') : t('savedOk'), 'ok');
              app.render();
            } catch (err) {
              modal.querySelector('#m-err').textContent = err.message;
            }
          });
        });
      });
    });
  });
}

async function renderTechcardsTab(el, app, venue) {
  const res = await api(`/api/venues/${encodeURIComponent(venue.id)}/techcards`);
  const loc = getLocale();
  el.innerHTML = `
    <div class="page-head" style="margin-bottom:14px">
      <h2>${esc(t('tabTechcards'))}</h2>
      ${venue.can_manage_techcards ? `<button type="button" class="btn" id="btn-add-tech">${icon('plus', 16)} ${esc(t('addPosition'))}</button>` : ''}
    </div>

    <div class="card" style="padding:0;overflow:hidden">
      <div class="table-wrap">
        <table class="data">
          <thead>
            <tr>
              <th>${esc(t('position'))}</th>
              <th>${esc(t('group'))}</th>
              <th>${esc(t('tariff'))}</th>
              <th>${esc(t('norm'))}</th>
              <th>${esc(t('version'))}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${res.items.map((item) => `
              <tr>
                <td>
                  <div style="display:flex;align-items:center;gap:12px">
                    ${thumbMarkup(item.image_file_id, t('photo'))}
                    <div>
                      <strong>${esc(loc === 'az' ? item.name_az : item.name_ru)}</strong>
                      ${!item.is_active ? `<div><span class="pill" style="font-size:10px;min-height:18px">off</span></div>` : ''}
                    </div>
                  </div>
                </td>
                <td><span class="pill ${esc(item.group_id)}">${esc(tGroup(item.group_id))}</span></td>
                <td>
                  ${item.price_qepik === null
                    ? `<span class="pill warn">! ${esc(t('priceNotSet'))}</span>`
                    : `<span class="num">${esc(fmtAzn(item.price_qepik))}</span>`}
                </td>
                <td class="num">${esc(fmtGrams(item.norm_dg))}</td>
                <td class="caption num">${item.version_no ? `v${esc(item.version_no)}` : '—'}</td>
                <td style="text-align:right;white-space:nowrap">
                  <div style="display:inline-flex;gap:6px">
                    ${venue.can_manage_techcards ? `
                      <button type="button" class="btn secondary sm" data-edit-tech="${esc(item.position_id)}">${esc(item.price_qepik === null ? t('setPrice') : t('edit'))}</button>
                    ` : ''}
                    <button type="button" class="btn secondary sm" data-ver-tech="${esc(item.position_id)}">${esc(t('versionsHistory'))}</button>
                  </div>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
    <p class="caption" style="margin-top:12px">${esc(t('techcardNote'))} ${esc(t('ladyZeroHint'))}</p>
  `;

  el.querySelectorAll('[data-edit-tech]').forEach((b) => {
    const item = res.items.find((x) => x.position_id === b.dataset.editTech);
    b.addEventListener('click', () => {
      openModal(`${t('edit')} · ${loc === 'az' ? item.name_az : item.name_ru}`, `
        <form class="form-stack" id="form-edit-tech">
          <div class="field-row">
            <div class="field"><label>${esc(t('positionNameRu'))}</label><input class="input" name="name_ru" value="${esc(item.name_ru)}"></div>
            <div class="field"><label>${esc(t('positionNameAz'))}</label><input class="input" name="name_az" value="${esc(item.name_az)}"></div>
          </div>
          <div class="field-row">
            <div class="field"><label>${esc(t('priceAzn'))}</label><input class="input" name="price_azn" value="${esc(fmtAznInput(item.price_qepik))}" placeholder="10.00 / 0.00"></div>
            <div class="field"><label>${esc(t('normGrams'))}</label><input class="input" name="norm_g" value="${esc(fmtGramsInput(item.norm_dg))}" required></div>
          </div>
          <label class="check-item"><input type="checkbox" name="is_active" ${item.is_active || !item.configured ? 'checked' : ''}>${esc(t('activePosition'))}</label>
          ${item.configured ? `
            <label class="btn secondary sm upload-btn" style="width:max-content">
              ${icon('upload', 14)} ${esc(t('uploadPhoto'))}
              <input type="file" accept="image/png,image/jpeg,image/webp" id="tech-photo-input">
            </label>` : ''}
          <p class="caption">${esc(t('techcardNote'))}</p>
          <div class="form-error" id="m-err"></div>
          <button type="submit" class="btn full">${esc(t('save'))}</button>
        </form>
      `, (modal, close) => {
        const tp = modal.querySelector('#tech-photo-input');
        if (tp) {
          tp.addEventListener('change', async () => {
            if (!tp.files[0]) return;
            try {
              await uploadImage(`/api/venues/${encodeURIComponent(venue.id)}/techcards/${encodeURIComponent(item.position_id)}/photo`, tp.files[0]);
              toast(t('photoUpdated'), 'ok');
              close();
              app.render();
            } catch (err) { toast(err.message, 'err'); }
          });
        }
        modal.querySelector('#form-edit-tech').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(ev.target);
          try {
            await api(`/api/venues/${encodeURIComponent(venue.id)}/techcards/${encodeURIComponent(item.position_id)}`, {
              method: 'PUT',
              body: {
                name_ru: fd.get('name_ru'),
                name_az: fd.get('name_az'),
                price_azn: fd.get('price_azn'),
                norm_g: fd.get('norm_g'),
                is_active: ev.target.querySelector('[name="is_active"]').checked,
              },
            });
            close();
            toast(t('savedOk'), 'ok');
            app.render();
          } catch (err) {
            modal.querySelector('#m-err').textContent = err.message;
          }
        });
      });
    });
  });

  el.querySelectorAll('[data-ver-tech]').forEach((b) => {
    b.addEventListener('click', async () => {
      const vRes = await api(`/api/venues/${encodeURIComponent(venue.id)}/techcards/${encodeURIComponent(b.dataset.verTech)}/versions`);
      openDrawer(t('versionsHistory'), vRes.versions.map((v) => `
        <div class="card" style="padding:12px;display:grid;gap:4px">
          <div style="display:flex;justify-content:space-between">
            <strong>v${esc(v.version_no)}</strong>
            <span class="caption">${esc(fmtDateTimeInTz(v.created_at))}</span>
          </div>
          <span class="num">${v.price_qepik === null ? `! ${esc(t('priceNotSet'))}` : esc(fmtAzn(v.price_qepik))} · ${esc(fmtGrams(v.norm_dg))}</span>
          <span class="caption">${esc(v.author_name || 'system')}</span>
        </div>
      `).join('') || `<p class="muted">${esc(t('empty'))}</p>`);
    });
  });

  const addBtn = el.querySelector('#btn-add-tech');
  if (addBtn) {
    addBtn.addEventListener('click', () => {
      openModal(t('addPosition'), `
        <form class="form-stack" id="form-add-tech">
          <div class="field">
            <label>${esc(t('group'))}</label>
            <select class="select" name="group_id" required>
              <option value="classic">${esc(tGroup('classic'))}</option>
              <option value="premium">${esc(tGroup('premium'))}</option>
              <option value="lady_hookah">Lady Hookah</option>
            </select>
          </div>
          <div class="field-row">
            <div class="field"><label>${esc(t('positionNameRu'))}</label><input class="input" name="name_ru" required minlength="2"></div>
            <div class="field"><label>${esc(t('positionNameAz'))}</label><input class="input" name="name_az"></div>
          </div>
          <div class="field-row">
            <div class="field"><label>${esc(t('priceAzn'))}</label><input class="input" name="price_azn" placeholder="12.00"></div>
            <div class="field"><label>${esc(t('normGrams'))}</label><input class="input" name="norm_g" value="20" required></div>
          </div>
          <div class="form-error" id="m-err"></div>
          <button type="submit" class="btn full">${esc(t('create'))}</button>
        </form>
      `, (modal, close) => {
        modal.querySelector('#form-add-tech').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(ev.target);
          try {
            await api(`/api/venues/${encodeURIComponent(venue.id)}/techcards`, {
              method: 'POST',
              body: Object.fromEntries(fd.entries()),
            });
            close();
            toast(t('savedOk'), 'ok');
            app.render();
          } catch (err) {
            modal.querySelector('#m-err').textContent = err.message;
          }
        });
      });
    });
  }
}

async function renderHookahsTab(el, app, venue) {
  const mode = app.state.hookahMode || 'operational';
  const loc = getLocale();
  const [sRes, tRes, rRes] = await Promise.all([
    api(`/api/venues/${encodeURIComponent(venue.id)}/shifts?period=week&date=${venue.today}`),
    api(`/api/venues/${encodeURIComponent(venue.id)}/techcards`),
    api(`/api/venues/${encodeURIComponent(venue.id)}/hookahs?period=week&date=${venue.today}`),
  ]);
  const openShifts = sRes.shifts.filter((s) => s.status !== 'closed');
  if (!app.state.selectedShiftId || !openShifts.some((s) => s.id === app.state.selectedShiftId)) {
    app.state.selectedShiftId = (openShifts.find((s) => s.operational_date === venue.today) || openShifts[0])?.id || null;
  }
  const activeShift = openShifts.find((s) => s.id === app.state.selectedShiftId) || null;
  const activeItems = tRes.items.filter((i) => i.is_active && i.position_active);

  const selectedEmpId = (venue.can_log_for_others && app.state.selectedLogEmpId)
    ? app.state.selectedLogEmpId
    : (app.state.user.employee_id || activeShift?.staff[0]?.employee_id || null);

  let reconData = null;
  if (mode === 'final' && activeShift && selectedEmpId) {
    try {
      reconData = await api(`/api/venues/${encodeURIComponent(venue.id)}/shifts/${encodeURIComponent(activeShift.id)}/reconciliation?employee_id=${encodeURIComponent(selectedEmpId)}`);
    } catch {
      reconData = null;
    }
  }

  let selectedPosId = app.state.selectedPosId || activeItems.find((i) => i.price_qepik !== null)?.position_id || null;
  let qty = app.state.hookahQty || 1;

  const canLog = Boolean(activeShift && (app.hasPerm('hookahs:log_self') || venue.can_log_for_others));

  el.innerHTML = `
    <div class="hookah-grid">
      <section class="card grid-gap">
        <div class="panel-head">
          <h2>${esc(t('tabHookahs'))}</h2>
          <div class="segmented">
            <button type="button" data-h-mode="operational" class="${mode === 'operational' ? 'active' : ''}">${esc(t('operationalMode'))}</button>
            <button type="button" data-h-mode="final" class="${mode === 'final' ? 'active' : ''}">${esc(t('finalMode'))}</button>
          </div>
        </div>

        ${openShifts.length ? `
          <div class="field">
            <label>${esc(t('selectShift'))}</label>
            <select class="select" id="h-shift">
              ${openShifts.map((s) => `<option value="${esc(s.id)}" ${s.id === activeShift?.id ? 'selected' : ''}>${esc(s.operational_date)} · ${esc(fmtTimeInTz(s.planned_start_at, venue.timezone))}–${esc(fmtTimeInTz(s.planned_end_at, venue.timezone))} ${s.shift_label ? `(${esc(s.shift_label)})` : ''}</option>`).join('')}
            </select>
          </div>
          ${venue.can_log_for_others && activeShift ? `
            <div class="field">
              <label>${esc(t('selectEmployeeForLog'))}</label>
              <select class="select" id="h-emp">
                ${activeShift.staff.map((st) => `<option value="${esc(st.employee_id)}" ${st.employee_id === selectedEmpId ? 'selected' : ''}>${esc(st.full_name)}</option>`).join('')}
              </select>
            </div>
          ` : ''}
        ` : `<div class="notice warn">${esc(t('noOpenShiftsForLog'))}</div>`}

        ${canLog && mode === 'operational' ? `
          <div class="cat-cards">
            ${activeItems.map((item) => {
              const blocked = item.price_qepik === null;
              return `
                <button type="button" class="cat-card ${item.position_id === selectedPosId && !blocked ? 'selected' : ''}" data-pick-pos="${esc(item.position_id)}" ${blocked ? 'disabled' : ''}>
                  ${thumbMarkup(item.image_file_id, t('photo'))}
                  <div class="cat-card-info">
                    <strong>${esc(loc === 'az' ? item.name_az : item.name_ru)}</strong>
                    ${blocked
                      ? `<span class="pill warn" style="width:max-content">! ${esc(t('priceNotSet'))}</span>`
                      : `<span class="caption num">${esc(fmtAzn(item.price_qepik))} · ${esc(fmtGrams(item.norm_dg))}</span>`}
                  </div>
                </button>
              `;
            }).join('')}
          </div>
          ${selectedEmpId && selectedEmpId !== app.state.user.employee_id ? `
            <div class="field"><label>${esc(t('reason'))}</label><input class="input" id="h-entry-reason" required></div>
          ` : ''}
          <div style="display:flex;align-items:center;justify-content:space-between">
            <span>${esc(t('quantity'))}</span>
            <div class="stepper">
              <button type="button" id="qty-minus">−</button>
              <strong id="qty-val">${esc(qty)}</strong>
              <button type="button" id="qty-plus">+</button>
            </div>
          </div>
          <div class="form-error" id="h-err"></div>
          <button type="button" class="btn full" id="btn-log-hookah">${esc(t('logHookah'))}</button>
        ` : ''}

        ${canLog && mode === 'final' && reconData ? `
          <form class="grid-gap" id="form-reconcile">
            <p class="caption">${esc(t('negativeDiffWarn'))}</p>
            ${reconData.rows.map((row) => {
              const blocked = row.price_qepik === null;
              return `
                <div class="recon-card" data-recon-row="${esc(row.position_id)}" data-already="${esc(row.already_registered)}">
                  <div style="display:flex;justify-content:space-between;align-items:center">
                    <strong>${esc(loc === 'az' ? row.name_az : row.name_ru)}</strong>
                    ${blocked ? `<span class="pill warn">! ${esc(t('priceNotSet'))}</span>` : `<span class="caption num">${esc(fmtAzn(row.price_qepik))} · ${esc(fmtGrams(row.norm_dg))}</span>`}
                  </div>
                  <div class="recon-box">
                    <span class="caption">${esc(t('alreadyRegistered'))}</span>
                    <div class="recon-box-val">${esc(row.already_registered)}</div>
                  </div>
                  <div class="field">
                    <label>${esc(t('actualTotal'))}</label>
                    <input class="input num" type="number" min="0" step="1" name="actual_${esc(row.position_id)}" value="${esc(row.already_registered)}" data-recon-input="${esc(row.position_id)}">
                  </div>
                  <div class="recon-box">
                    <span class="caption">${esc(t('diffToAdd'))}</span>
                    <div class="recon-box-val recon-diff-zero" data-recon-diff="${esc(row.position_id)}">0</div>
                  </div>
                </div>
              `;
            }).join('')}
            <div class="form-error" id="h-err"></div>
            <button type="submit" class="btn full">${esc(t('submitReconcile'))}</button>
            <div id="recon-result"></div>
          </form>
        ` : ''}
      </section>

      <section class="card" style="padding:0;overflow:hidden">
        <div class="card-head" style="padding:18px 20px 0">
          <h2>${esc(t('recordsJournal'))}</h2>
          <span class="caption">${esc(rRes.period.from)} — ${esc(rRes.period.to)}</span>
        </div>
        <div class="table-wrap">
          <table class="data compact">
            <thead>
              <tr>
                <th>${esc(t('position'))}</th>
                <th>${esc(t('employee'))}</th>
                <th>${esc(t('metricCount'))}</th>
                <th>${esc(t('metricRevenue'))}</th>
                <th>${esc(t('status'))}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              ${rRes.records.map((rec) => {
                const statusPill = rec.status === 'cancelled'
                  ? `<span class="pill danger">✕ ${esc(t('st_cancelled'))}</span>`
                  : rec.pending_request_id
                    ? `<span class="pill warn">● ${esc(t('st_pending'))}</span>`
                    : `<span class="pill ok">✓ ${esc(t('st_active'))}</span>`;
                return `
                  <tr>
                    <td>
                      <strong>${esc(rec.position_name_snapshot)}</strong>
                      <div class="caption">${esc(rec.operational_date)} · ${esc(rec.source === 'reconciliation' ? t('sourceReconciliation') : t('sourceOperational'))}</div>
                    </td>
                    <td>${esc(rec.employee_name)}</td>
                    <td class="num">${esc(rec.active_qty)}${rec.cancelled_qty > 0 ? ` <span class="caption">(${esc(rec.original_qty)} / −${esc(rec.cancelled_qty)})</span>` : ''}</td>
                    <td class="num">${esc(fmtAzn(rec.active_qty * rec.unit_price_qepik))}</td>
                    <td>${statusPill}</td>
                    <td style="text-align:right">
                      ${rec.active_qty > 0 && !rec.pending_request_id ? `<button type="button" class="btn secondary sm" data-req-cancel="${esc(rec.id)}">${esc(t('requestCancel'))}</button>` : ''}
                    </td>
                  </tr>
                `;
              }).join('') || `<tr><td colspan="6" class="empty">${esc(t('empty'))}</td></tr>`}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  el.querySelectorAll('[data-h-mode]').forEach((b) => {
    b.addEventListener('click', () => { app.state.hookahMode = b.dataset.hMode; app.render(); });
  });
  const shiftSel = el.querySelector('#h-shift');
  if (shiftSel) shiftSel.addEventListener('change', () => { app.state.selectedShiftId = shiftSel.value; app.render(); });
  const empSel = el.querySelector('#h-emp');
  if (empSel) empSel.addEventListener('change', () => { app.state.selectedLogEmpId = empSel.value; app.render(); });

  el.querySelectorAll('[data-pick-pos]').forEach((b) => {
    b.addEventListener('click', () => {
      selectedPosId = b.dataset.pickPos;
      app.state.selectedPosId = selectedPosId;
      el.querySelectorAll('[data-pick-pos]').forEach((x) => x.classList.toggle('selected', x === b));
    });
  });

  const qMinus = el.querySelector('#qty-minus');
  const qPlus = el.querySelector('#qty-plus');
  const qVal = el.querySelector('#qty-val');
  if (qMinus && qPlus) {
    qMinus.addEventListener('click', () => { qty = Math.max(1, qty - 1); app.state.hookahQty = qty; qVal.textContent = String(qty); });
    qPlus.addEventListener('click', () => { qty = Math.min(200, qty + 1); app.state.hookahQty = qty; qVal.textContent = String(qty); });
  }

  const logBtn = el.querySelector('#btn-log-hookah');
  if (logBtn) {
    logBtn.addEventListener('click', async () => {
      const errEl = el.querySelector('#h-err');
      errEl.textContent = '';
      if (!selectedPosId) { errEl.textContent = t('priceNotSet'); return; }
      const entryReason = el.querySelector('#h-entry-reason')?.value.trim() || '';
      logBtn.disabled = true;
      try {
        await api(`/api/venues/${encodeURIComponent(venue.id)}/hookahs`, {
          method: 'POST',
          headers: { 'Idempotency-Key': makeIdempotencyKey() },
          body: { shift_id: activeShift.id, position_id: selectedPosId, employee_id: selectedEmpId, qty, entry_reason: entryReason },
        });
        app.state.hookahQty = 1;
        toast(t('hookahSaved'), 'ok');
        await app.refreshMe();
        app.render();
      } catch (err) {
        errEl.textContent = err.message;
        logBtn.disabled = false;
      }
    });
  }

  // Reconciliation live diff preview + submit
  const reconForm = el.querySelector('#form-reconcile');
  if (reconForm) {
    reconForm.querySelectorAll('[data-recon-input]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const pid = inp.dataset.reconInput;
        const card = reconForm.querySelector(`[data-recon-row="${pid}"]`);
        const already = Number(card.dataset.already || 0);
        const val = Math.max(0, Math.floor(Number(inp.value || 0)));
        const diff = val - already;
        const diffEl = reconForm.querySelector(`[data-recon-diff="${pid}"]`);
        diffEl.textContent = diff > 0 ? `+${diff}` : String(diff);
        diffEl.className = `recon-box-val ${diff > 0 ? 'recon-diff-pos' : diff < 0 ? 'recon-diff-neg' : 'recon-diff-zero'}`;
      });
    });

    reconForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const errEl = el.querySelector('#h-err');
      errEl.textContent = '';
      const items = reconData.rows.map((r) => ({
        position_id: r.position_id,
        actual_total: Number(reconForm.querySelector(`[data-recon-input="${r.position_id}"]`).value || 0),
      }));
      const btn = reconForm.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        const res = await api(`/api/venues/${encodeURIComponent(venue.id)}/shifts/${encodeURIComponent(activeShift.id)}/reconcile`, {
          method: 'POST',
          headers: { 'Idempotency-Key': makeIdempotencyKey() },
          body: { employee_id: selectedEmpId, items },
        });
        if (res.needs_adjustment && res.needs_adjustment.length) {
          const out = el.querySelector('#recon-result');
          out.innerHTML = `
            <div class="notice warn grid-gap">
              <strong>${esc(t('needsAdjustmentTitle'))}</strong>
              ${res.needs_adjustment.map((adj) => adj.active_records.map((rec) => `
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                  <span class="caption">${esc(rec.active_qty)} · ${esc(fmtAzn(rec.unit_price_qepik))}</span>
                  <button type="button" class="btn secondary sm" data-adj-cancel="${esc(rec.id)}">${esc(t('pickRecordForAdjust'))}</button>
                </div>
              `).join('')).join('')}
            </div>
          `;
          out.querySelectorAll('[data-adj-cancel]').forEach((b) => {
            b.addEventListener('click', () => {
              const rec = rRes.records.find((x) => x.id === b.dataset.adjCancel) || { id: b.dataset.adjCancel, active_qty: 1, position_name_snapshot: '' };
              openCancelModal(rec, app);
            });
          });
          btn.disabled = false;
        } else {
          toast(t('reconcileDone'), 'ok');
          app.render();
        }
      } catch (err) {
        errEl.textContent = err.message;
        btn.disabled = false;
      }
    });
  }

  el.querySelectorAll('[data-req-cancel]').forEach((b) => {
    b.addEventListener('click', () => {
      const rec = rRes.records.find((x) => x.id === b.dataset.reqCancel);
      if (rec) openCancelModal(rec, app);
    });
  });
}

function openCancelModal(rec, app) {
  openModal(t('requestCancel'), `
    <form class="form-stack" id="form-cancel">
      <p>${esc(rec.position_name_snapshot)} · ${esc(t('quantity'))}: <strong>${esc(rec.active_qty)}</strong></p>
      <div class="field">
        <label>${esc(t('cancelQty'))}</label>
        <input class="input num" type="number" name="requested_qty" min="1" max="${esc(rec.active_qty)}" value="${esc(rec.active_qty)}" required>
      </div>
      <div class="field">
        <label>${esc(t('reason'))}</label>
        <textarea class="textarea" name="reason" required minlength="3"></textarea>
      </div>
      <div class="form-error" id="m-err"></div>
      <button type="submit" class="btn danger full">${esc(t('send'))}</button>
    </form>
  `, (modal, close) => {
    modal.querySelector('#form-cancel').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      try {
        await api('/api/cancellations', {
          method: 'POST',
          body: { record_id: rec.id, requested_qty: Number(fd.get('requested_qty')), reason: fd.get('reason') },
        });
        close();
        toast(t('savedOk'), 'ok');
        await app.refreshMe();
        app.render();
      } catch (err) {
        modal.querySelector('#m-err').textContent = err.message;
      }
    });
  });
}

async function renderVenueAnalyticsTab(el, app, venue) {
  const p = app.state.period;
  const data = await api(`/api/venues/${encodeURIComponent(venue.id)}/analytics?${periodQuery(p)}`);
  el.innerHTML = `
    <div class="page-head" style="margin-bottom:14px">
      <h2>${esc(t('tabAnalytics'))}</h2>
      ${renderPeriodControls(p)}
    </div>
    ${renderAnalyticsBody(data, { showVenuesTable: false, trendMetric: app.state.trendMetric || 'count', expanded: true })}
  `;
  bindPeriodControls(el, p, (next) => { app.state.period = next; app.render(); });
  el.querySelectorAll('[data-trend-metric]').forEach((b) => {
    b.addEventListener('click', () => { app.state.trendMetric = b.dataset.trendMetric; app.render(); });
  });
  bindAnalyticsInteractions(el, app, data, { venueId: venue.id });
}

async function renderHistoryTab(el, venue) {
  const res = await api(`/api/venues/${encodeURIComponent(venue.id)}/audit`);
  el.innerHTML = `
    <div class="page-head" style="margin-bottom:14px">
      <h2>${esc(t('historyTitle'))}</h2>
    </div>
    <p class="notice" style="margin-bottom:14px">${esc(t('auditImmutableNote'))}</p>
    <div class="card" style="padding:0;overflow:hidden">
      <div class="table-wrap">
        <table class="data">
          <thead>
            <tr>
              <th>${esc(t('time'))}</th>
              <th>${esc(t('employee'))}</th>
              <th>${esc(t('actions'))}</th>
              <th>${esc(t('details'))}</th>
              <th>${esc(t('reason'))}</th>
            </tr>
          </thead>
          <tbody>
            ${res.events.map((ev) => `
              <tr>
                <td class="caption num" style="white-space:nowrap">${esc(fmtDateTimeInTz(ev.created_at, venue.timezone))}</td>
                <td>${esc(ev.actor_name_snapshot)}<div class="caption">${esc(t(`role_${ev.actor_role_snapshot}`) !== `role_${ev.actor_role_snapshot}` ? t(`role_${ev.actor_role_snapshot}`) : ev.actor_role_snapshot)}</div></td>
                <td>${esc(tAudit(ev.action_type))}</td>
                <td>${ev.new_value ? `<pre class="diff-pre">${esc(JSON.stringify(ev.new_value, null, 2))}</pre>` : '—'}</td>
                <td class="caption">${esc(ev.reason || ev.decision || '—')}</td>
              </tr>
            `).join('') || `<tr><td colspan="5" class="empty">${esc(t('empty'))}</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>
  `;
}
