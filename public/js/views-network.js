import { api, uploadImage } from './api-client.js';
import { getLocale, renderFlagSwitch, t, tAudit, tGroup } from './i18n.js';
import { esc, fmtAzn, fmtDateTimeInTz, fmtGrams, fmtTimeInTz, icon, initials, openDrawer, openModal, thumbMarkup, toast } from './ui.js';

function periodQuery(p) {
  if (p.mode === 'custom' && p.from && p.to) return `period=custom&from=${encodeURIComponent(p.from)}&to=${encodeURIComponent(p.to)}`;
  return `period=${encodeURIComponent(p.mode || 'week')}&date=${encodeURIComponent(p.date || '')}`;
}

export function renderPeriodControls(p) {
  return `
    <div class="head-actions">
      <div class="segmented" data-period-tabs>
        ${['day', 'week', 'month', 'custom'].map((m) => `
          <button type="button" data-period-mode="${m}" class="${p.mode === m ? 'active' : ''}">${esc(t(`period${m[0].toUpperCase() + m.slice(1)}`))}</button>
        `).join('')}
      </div>
      ${p.mode === 'custom' ? `
        <input type="date" class="input" style="width:150px" id="p-from" value="${esc(p.from || p.date)}">
        <input type="date" class="input" style="width:150px" id="p-to" value="${esc(p.to || p.date)}">
        <button type="button" class="btn secondary sm" id="p-apply">${esc(t('apply'))}</button>
      ` : ''}
    </div>
  `;
}

export function bindPeriodControls(container, p, onChange) {
  container.querySelectorAll('[data-period-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.periodMode;
      onChange({ ...p, mode: m, from: p.from || p.date, to: p.to || p.date });
    });
  });
  const applyBtn = container.querySelector('#p-apply');
  if (applyBtn) {
    applyBtn.addEventListener('click', () => {
      const from = container.querySelector('#p-from').value;
      const to = container.querySelector('#p-to').value;
      if (from && to && from <= to) {
        onChange({ ...p, mode: 'custom', from, to });
      }
    });
  }
}

const VENUE_PALETTE = ['#7C3AED', '#12B8D0', '#FF7C2D', '#4ADE80', '#FBBF24', '#F472B6', '#60A5FA', '#A78BFA'];

function fmtPct(part, total) {
  if (!total || total <= 0) return '0%';
  const v = (part / total) * 100;
  return `${v >= 10 || v === 0 ? Math.round(v) : v.toFixed(1)}%`;
}

function ensureTooltip() {
  let tip = document.getElementById('pika-chart-tip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'pika-chart-tip';
    tip.className = 'chart-tooltip';
    tip.hidden = true;
    document.body.appendChild(tip);
  }
  return tip;
}

function polarPoint(cx, cy, r, angleDeg) {
  const rad = (angleDeg - 90) * (Math.PI / 180);
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

function renderDonutSvg(segments, centerValue, centerLabel, sliceAttr = '') {
  const size = 168;
  const cx = size / 2;
  const cy = size / 2;
  const stroke = 20;
  const r = (size - stroke) / 2;
  const cleanSegs = (segments || []).map((s) => ({ ...s, value: Math.max(0, Number(s.value) || 0) })).filter((s) => s.value > 0);
  const total = cleanSegs.reduce((acc, s) => acc + s.value, 0);

  let angle = 0;
  const arcs = total > 0
    ? cleanSegs.map((s) => {
        const sweep = (s.value / total) * 360;
        const startDeg = angle;
        const endDeg = angle + sweep;
        angle = endDeg;
        const tipText = `${s.label} · ${fmtPct(s.value, total)} (${s.count})`;
        const attr = sliceAttr && s.key ? `data-${sliceAttr}="${esc(s.key)}"` : '';
        if (sweep >= 359.99) {
          return `<circle class="donut-slice" ${attr} data-tip="${esc(tipText)}" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${esc(s.color)}" stroke-width="${stroke}"/>`;
        }
        const [x1, y1] = polarPoint(cx, cy, r, startDeg);
        const [x2, y2] = polarPoint(cx, cy, r, endDeg);
        const largeArc = sweep > 180 ? 1 : 0;
        const d = `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
        return `<path class="donut-slice" ${attr} data-tip="${esc(tipText)}" d="${d}" fill="none" stroke="${esc(s.color)}" stroke-width="${stroke}" stroke-linecap="butt"/>`;
      }).join('')
    : '';

  return `
    <div class="donut-wrap">
      <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--chart-track)" stroke-width="${stroke}"/>
        ${arcs}
      </svg>
      <div class="donut-center">
        <strong>${esc(centerValue)}</strong>
        <span>${esc(centerLabel)}</span>
      </div>
    </div>
  `;
}

function renderDailyTrendSvg(byDay, metric, isPersonal) {
  if (!byDay || !byDay.length) return `<div class="empty">${esc(t('empty'))}</div>`;
  const m = (metric === 'revenue' && isPersonal) ? 'count' : (metric || 'count');
  const getVal = (d) => m === 'revenue' ? (d.revenue_qepik || 0) : m === 'grams' ? (d.consumption_dg || 0) : (d.count || 0);
  const fmtVal = (v) => m === 'revenue' ? `${Math.round(v / 100)}` : m === 'grams' ? `${Math.round(v / 10)}` : String(v);
  const maxVal = Math.max(1, ...byDay.map(getVal));

  const W = 760;
  const H = 236;
  const padL = 46;
  const padR = 16;
  const padT = 28;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const count = byDay.length;
  const slotW = plotW / count;
  const barW = Math.min(44, Math.max(14, slotW * 0.58));
  const labelEvery = count > 16 ? Math.ceil(count / 10) : 1;

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const y = padT + plotH - f * plotH;
    const lbl = fmtVal(Math.round(maxVal * f));
    return `
      <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--chart-grid)" stroke-dasharray="${f === 0 ? '0' : '4 4'}"/>
      <text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="var(--text-placeholder)" font-size="11">${esc(lbl)}</text>
    `;
  }).join('');

  const bars = byDay.map((d, i) => {
    const v = getVal(d);
    const h = v > 0 ? Math.max(6, (v / maxVal) * plotH) : 0;
    const x = padL + i * slotW + (slotW - barW) / 2;
    const y = padT + plotH - h;
    const showLbl = i % labelEvery === 0 || i === count - 1;
    const tipText = `${d.date} · ${d.count} · ${isPersonal ? fmtGrams(d.consumption_dg) : `${fmtAzn(d.revenue_qepik)} · ${fmtGrams(d.consumption_dg)}`}`;

    let rects = '';
    if (m === 'count' && (d.classic_cnt || d.premium_cnt || d.lady_cnt)) {
      const cH = (Number(d.classic_cnt || 0) / maxVal) * plotH;
      const pH = (Number(d.premium_cnt || 0) / maxVal) * plotH;
      const lH = (Number(d.lady_cnt || 0) / maxVal) * plotH;
      const base = padT + plotH;
      if (cH > 0) rects += `<rect x="${x}" y="${base - cH}" width="${barW}" height="${cH}" rx="2" fill="#12B8D0"/>`;
      if (pH > 0) rects += `<rect x="${x}" y="${base - cH - pH}" width="${barW}" height="${pH}" rx="2" fill="#A855F7"/>`;
      if (lH > 0) rects += `<rect x="${x}" y="${base - cH - pH - lH}" width="${barW}" height="${lH}" rx="3" fill="#FF7C2D"/>`;
    } else {
      const barColor = m === 'revenue' ? 'url(#barGradCyan)' : m === 'grams' ? 'url(#barGradOrange)' : 'url(#barGradPurple)';
      rects = `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="5" fill="${barColor}"/>`;
    }

    return `
      <g class="bar-group" data-drill-date="${esc(d.date)}" data-tip="${esc(tipText)}">
        <rect x="${x - 4}" y="${padT}" width="${barW + 8}" height="${plotH}" fill="transparent"/>
        ${rects}
        ${v > 0 && count <= 16 ? `<text x="${x + barW / 2}" y="${y - 7}" text-anchor="middle" fill="var(--text)" font-size="11" font-weight="600">${esc(fmtVal(v))}</text>` : ''}
        ${showLbl ? `<text x="${x + barW / 2}" y="${H - 12}" text-anchor="middle" fill="var(--text-muted)" font-size="11">${esc(d.date.slice(5))}</text>` : ''}
      </g>
    `;
  }).join('');

  const pts = byDay.map((d, i) => {
    const v = getVal(d);
    const cx = padL + i * slotW + slotW / 2;
    const cy = padT + plotH - (v / maxVal) * plotH;
    return `${cx.toFixed(1)},${cy.toFixed(1)}`;
  }).join(' ');

  return `
    <div class="svg-chart-wrap">
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t('dailyTrend'))}">
        <defs>
          <linearGradient id="barGradPurple" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#A855F7"/>
            <stop offset="100%" stop-color="#6D28D9" stop-opacity="0.78"/>
          </linearGradient>
          <linearGradient id="barGradCyan" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#22D3EE"/>
            <stop offset="100%" stop-color="#0E7490" stop-opacity="0.78"/>
          </linearGradient>
          <linearGradient id="barGradOrange" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#FB923C"/>
            <stop offset="100%" stop-color="#C2410C" stop-opacity="0.78"/>
          </linearGradient>
        </defs>
        ${gridLines}
        ${bars}
        ${count > 1 && m !== 'count' ? `<polyline points="${pts}" fill="none" stroke="var(--chart-line)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>` : ''}
      </svg>
    </div>
  `;
}

function renderWeekdaySvg(byWeekday) {
  if (!byWeekday || !byWeekday.length) return '';
  const labels = getLocale() === 'az' ? ['B.e', 'Ç.a', 'Ç', 'C.a', 'C', 'Ş', 'B'] : ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
  const maxAvg = Math.max(1, ...byWeekday.map((w) => w.avg_count || 0));
  return `
    <div class="svg-chart-wrap">
      <svg viewBox="0 0 420 156" role="img" aria-label="${esc(t('weekdayTrend'))}">
        ${byWeekday.map((w, i) => {
          const slot = 420 / 7;
          const bw = 34;
          const x = i * slot + (slot - bw) / 2;
          const h = w.avg_count > 0 ? Math.max(6, (w.avg_count / maxAvg) * 96) : 3;
          const y = 122 - h;
          const tip = `${labels[i]} · avg ${w.avg_count} · total ${w.count}`;
          return `
            <g class="bar-group" data-tip="${esc(tip)}">
              <rect x="${x}" y="${y}" width="${bw}" height="${h}" rx="5" fill="${w.avg_count === maxAvg && maxAvg > 1 ? '#4ADE80' : '#7C3AED'}"/>
              ${w.avg_count > 0 ? `<text x="${x + bw / 2}" y="${y - 6}" text-anchor="middle" fill="var(--text)" font-size="11" font-weight="600">${esc(w.avg_count)}</text>` : ''}
              <text x="${x + bw / 2}" y="142" text-anchor="middle" fill="var(--text-muted)" font-size="11">${esc(labels[i])}</text>
            </g>
          `;
        }).join('')}
      </svg>
    </div>
  `;
}

export function bindAnalyticsInteractions(container, app, data, { venueId = null } = {}) {
  const tip = ensureTooltip();
  container.querySelectorAll('[data-tip]').forEach((node) => {
    node.addEventListener('mouseenter', (ev) => {
      tip.textContent = node.dataset.tip;
      tip.hidden = false;
      tip.style.left = `${Math.min(window.innerWidth - 250, ev.clientX + 14)}px`;
      tip.style.top = `${Math.max(12, ev.clientY - 40)}px`;
    });
    node.addEventListener('mousemove', (ev) => {
      tip.style.left = `${Math.min(window.innerWidth - 250, ev.clientX + 14)}px`;
      tip.style.top = `${Math.max(12, ev.clientY - 40)}px`;
    });
    node.addEventListener('mouseleave', () => { tip.hidden = true; });
  });

  container.querySelectorAll('[data-drill-date]').forEach((node) => {
    node.addEventListener('click', async () => {
      tip.hidden = true;
      const dateStr = node.dataset.drillDate;
      const qs = `date=${encodeURIComponent(dateStr)}${venueId ? `&venue_id=${encodeURIComponent(venueId)}` : ''}`;
      const res = await api(`/api/analytics/day?${qs}`);
      openDrawer(`${t('dayDetailsTitle')} · ${dateStr}`, `
        <div class="chat-kpi-grid">
          <div class="mini-kpi"><span class="caption">${esc(t('kpiHookahs'))}</span><strong class="num">${esc(res.totals.count)}</strong></div>
          ${res.totals.revenue_qepik !== null ? `<div class="mini-kpi"><span class="caption">${esc(t('kpiRevenue'))}</span><strong class="num">${esc(fmtAzn(res.totals.revenue_qepik))}</strong></div>` : ''}
          <div class="mini-kpi"><span class="caption">${esc(t('kpiConsumption'))}</span><strong class="num">${esc(fmtGrams(res.totals.consumption_dg))}</strong></div>
        </div>
        ${res.records.length ? res.records.map((r) => `
          <div class="card" style="padding:12px;display:grid;gap:4px">
            <div style="display:flex;justify-content:space-between;gap:8px">
              <strong>${esc(r.position_name_snapshot)} · ${esc(r.active_qty)}</strong>
              <span class="pill ${esc(r.group_id_snapshot)}" style="font-size:10px;min-height:18px">${esc(tGroup(r.group_id_snapshot))}</span>
            </div>
            <span class="caption">${esc(r.venue_name)} · ${esc(r.employee_name)}</span>
            ${r.unit_price_qepik !== null ? `<span class="num caption">${esc(fmtAzn(r.active_qty * r.unit_price_qepik))} · ${esc(fmtGrams(r.active_qty * r.unit_norm_dg))}</span>` : `<span class="num caption">${esc(fmtGrams(r.active_qty * r.unit_norm_dg))}</span>`}
          </div>
        `).join('') : `<p class="empty">${esc(t('empty'))}</p>`}
      `);
    });
  });

  container.querySelectorAll('[data-drill-group]').forEach((node) => {
    node.addEventListener('click', async () => {
      tip.hidden = true;
      const gid = node.dataset.drillGroup;
      const p = app.state.period;
      const res = await api(`/api/analytics/breakdown?group_id=${encodeURIComponent(gid)}&${periodQuery(p)}`);
      openDrawer(`${t('groupDetailsTitle')} · ${tGroup(gid)}`, `
        <p class="caption">${esc(res.period.from)} — ${esc(res.period.to)}</p>
        <h3>${esc(t('byVenue'))}</h3>
        ${res.by_venue.map((v) => `
          <div class="card" style="padding:12px;display:flex;justify-content:space-between;align-items:center;gap:8px">
            <button type="button" class="row-link" data-drawer-open-venue="${esc(v.venue_id)}">${esc(v.venue_name)}</button>
            <span class="num caption">${esc(v.count)} · ${v.revenue_qepik !== null ? esc(fmtAzn(v.revenue_qepik)) : esc(fmtGrams(v.consumption_dg))}</span>
          </div>
        `).join('') || `<p class="empty">${esc(t('empty'))}</p>`}
        ${(res.by_employee || []).length ? `
          <h3>${esc(t('byEmployee'))}</h3>
          ${res.by_employee.map((e) => `
            <div class="card" style="padding:10px 12px;display:flex;justify-content:space-between;gap:8px">
              <span>${esc(e.employee_name)}</span>
              <span class="num caption">${esc(e.count)} · ${esc(fmtAzn(e.revenue_qepik))}</span>
            </div>
          `).join('')}
        ` : ''}
      `, (drawer, close) => {
        drawer.querySelectorAll('[data-drawer-open-venue]').forEach((b) => {
          b.addEventListener('click', () => { close(); app.openVenue(b.dataset.drawerOpenVenue, 'analytics'); });
        });
      });
    });
  });

  container.querySelectorAll('[data-drill-venue]').forEach((node) => {
    node.addEventListener('click', () => {
      tip.hidden = true;
      app.openVenue(node.dataset.drillVenue, 'analytics');
    });
  });
  void data;
}

export function renderAnalyticsBody(data, { showVenuesTable = true, showEmployeesTable = true, trendMetric = 'count', expanded = false } = {}) {
  const isPersonal = data.mode === 'personal' || data.scoped_to_self;
  const totalCount = data.totals.count || 0;
  const totalRev = data.totals.revenue_qepik || 0;
  const totalCons = data.totals.consumption_dg || 0;
  const activeDays = (data.by_day || []).filter((d) => d.count > 0).length;
  const avgDay = activeDays > 0 ? Math.round(totalCount / activeDays) : 0;
  const topVenue = (data.by_venue || [])[0] || null;
  const topEmp = (data.by_employee || [])[0] || null;

  const groupSegments = (data.by_group || []).map((g) => ({
    key: g.id,
    label: tGroup(g.id),
    value: g.consumption_dg || 0,
    count: g.count || 0,
    rev: g.revenue_qepik || 0,
    color: g.color_hex,
  }));

  const venueSegments = (data.by_venue || []).slice(0, 6).map((v, idx) => ({
    key: v.venue_id,
    label: v.venue_name,
    value: totalRev > 0 ? v.revenue_qepik : v.count,
    count: v.count || 0,
    rev: v.revenue_qepik || 0,
    color: VENUE_PALETTE[idx % VENUE_PALETTE.length],
  }));

  const empTotal = (data.by_employee || []).reduce((s, e) => s + (e.count || 0), 0);
  const venueTotalMetric = (data.by_venue || []).reduce((s, v) => s + (totalRev > 0 ? v.revenue_qepik : v.count), 0);

  return `
    <div class="kpi-grid">
      <div class="kpi-card kpi-accent-violet">
        <span class="kpi-label">${esc(t('kpiHookahs'))}</span>
        <strong class="kpi-value">${esc(totalCount)}</strong>
        <span class="kpi-sub">${esc(isPersonal ? t('kpiHookahsSubSelf') : `${t('avgPerDay')}: ${avgDay}`)}</span>
      </div>
      ${!isPersonal ? `
      <div class="kpi-card kpi-accent-cyan">
        <span class="kpi-label">${esc(t('kpiRevenue'))}</span>
        <strong class="kpi-value">${esc(fmtAzn(totalRev))}</strong>
        <span class="kpi-sub">${esc(t('avgCheckLabel'))}: ${esc(fmtAzn(data.totals.avg_price_qepik || 0))}</span>
      </div>` : ''}
      <div class="kpi-card kpi-accent-orange">
        <span class="kpi-label">${esc(t('kpiConsumption'))}</span>
        <strong class="kpi-value">${esc(fmtGrams(totalCons))}</strong>
        <span class="kpi-sub">${esc(t('kpiConsumptionSub'))}</span>
      </div>
      <div class="kpi-card kpi-accent-amber">
        <span class="kpi-label">${esc(t('kpiPendingCancels'))}</span>
        <strong class="kpi-value">${esc(data.totals.pending_cancellations)}</strong>
        <span class="kpi-sub">${esc(t('kpiPendingCancelsSub'))}</span>
      </div>
    </div>

    ${expanded && !isPersonal ? `
      <div class="kpi-grid" style="grid-template-columns:repeat(3,minmax(0,1fr))">
        <div class="kpi-card kpi-accent-green">
          <span class="kpi-label">${esc(t('activeDays'))}</span>
          <strong class="kpi-value" style="font-size:22px">${esc(activeDays)}</strong>
        </div>
        <div class="kpi-card kpi-accent-violet">
          <span class="kpi-label">${esc(t('topVenue'))}</span>
          <strong style="font-size:16px;color:var(--text-strong)">${esc(topVenue ? topVenue.venue_name : '—')}</strong>
          <span class="kpi-sub">${topVenue ? esc(`${topVenue.count} · ${fmtAzn(topVenue.revenue_qepik)}`) : ''}</span>
        </div>
        <div class="kpi-card kpi-accent-cyan">
          <span class="kpi-label">${esc(t('topEmployee'))}</span>
          <strong style="font-size:16px;color:var(--text-strong)">${esc(topEmp ? topEmp.employee_name : '—')}</strong>
          <span class="kpi-sub">${topEmp ? esc(`${topEmp.count} · ${fmtAzn(topEmp.revenue_qepik)}`) : ''}</span>
        </div>
      </div>
    ` : ''}

    <div class="grid-gap">
      <section class="card">
        <div class="card-head">
          <div>
            <h2>${esc(t('dailyTrend'))}</h2>
            <span class="caption">${esc(t('clickBarHint'))}</span>
          </div>
          <div class="segmented" data-trend-metrics>
            <button type="button" data-trend-metric="count" class="${trendMetric === 'count' ? 'active' : ''}">${esc(t('metricCount'))}</button>
            ${!isPersonal ? `<button type="button" data-trend-metric="revenue" class="${trendMetric === 'revenue' ? 'active' : ''}">${esc(t('metricRevenue'))}</button>` : ''}
            <button type="button" data-trend-metric="grams" class="${trendMetric === 'grams' ? 'active' : ''}">${esc(t('metricGrams'))}</button>
          </div>
        </div>
        ${renderDailyTrendSvg(data.by_day || [], trendMetric, isPersonal)}
      </section>

      <div class="pro-chart-grid">
        <section class="card">
          <div class="card-head">
            <div>
              <h2>${esc(t('groupShareTitle'))}</h2>
              <span class="caption">${esc(t('clickSliceHint'))}</span>
            </div>
          </div>
          <div class="donut-layout">
            ${renderDonutSvg(groupSegments, fmtGrams(totalCons), t('metricGrams'), 'drill-group')}
            <div class="donut-legend">
              ${groupSegments.map((s) => `
                <div class="legend-row clickable" data-drill-group="${esc(s.key)}">
                  <span class="legend-dot" style="background:${esc(s.color)}"></span>
                  <span>${esc(s.label)}</span>
                  <span class="legend-val"><strong>${esc(fmtPct(s.value, totalCons))}</strong><span class="caption">${esc(s.count)} · ${esc(fmtGrams(s.value))}</span></span>
                </div>
              `).join('')}
            </div>
          </div>
        </section>

        ${showVenuesTable && !isPersonal && (data.by_venue || []).length ? `
        <section class="card">
          <div class="card-head">
            <div>
              <h2>${esc(t('venueShareTitle'))}</h2>
              <span class="caption">${esc(fmtAzn(totalRev))}</span>
            </div>
          </div>
          <div class="donut-layout">
            ${renderDonutSvg(venueSegments, String(totalCount), t('metricCount'), 'drill-venue')}
            <div class="donut-legend">
              ${venueSegments.map((s) => `
                <div class="legend-row clickable" data-drill-venue="${esc(s.key)}">
                  <span class="legend-dot" style="background:${esc(s.color)}"></span>
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.label)}</span>
                  <span class="legend-val"><strong>${esc(fmtPct(s.value, venueTotalMetric))}</strong><span class="caption">${esc(s.count)}</span></span>
                </div>
              `).join('')}
            </div>
          </div>
        </section>` : (data.by_weekday ? `
        <section class="card">
          <div class="card-head"><h2>${esc(t('weekdayTrend'))}</h2></div>
          ${renderWeekdaySvg(data.by_weekday)}
        </section>` : '')}
      </div>

      ${showVenuesTable && !isPersonal && (data.by_weekday || []).length ? `
        <section class="card">
          <div class="card-head"><h2>${esc(t('weekdayTrend'))}</h2></div>
          ${renderWeekdaySvg(data.by_weekday)}
        </section>` : ''}

      ${showVenuesTable && !isPersonal && (data.by_venue || []).length ? `
      <section class="card">
        <div class="card-head"><h2>${esc(t('byVenue'))}</h2></div>
        <div class="table-wrap">
          <table class="data">
            <thead>
              <tr>
                <th>${esc(t('venue'))}</th>
                <th>${esc(t('kpiHookahs'))}</th>
                <th>${esc(t('sharePct'))}</th>
                <th>${esc(t('groupMixCol'))}</th>
                <th>${esc(t('kpiRevenue'))}</th>
                <th>${esc(t('avgCheckLabel'))}</th>
                <th>${esc(t('kpiConsumption'))}</th>
              </tr>
            </thead>
            <tbody>
              ${data.by_venue.map((v) => {
                const mx = v.group_mix || { classic: 0, premium: 0, lady_hookah: 0 };
                const sumMx = Math.max(1, mx.classic + mx.premium + mx.lady_hookah);
                return `
                  <tr>
                    <td><button type="button" class="row-link" data-open-venue="${esc(v.venue_id)}">${esc(v.venue_name)}</button></td>
                    <td class="num">${esc(v.count)}</td>
                    <td class="num"><span class="pill info" style="min-height:22px;font-size:11px">${esc(fmtPct(v.count, totalCount))}</span></td>
                    <td>
                      <div class="mini-stack" data-tip="K:${mx.classic} / P:${mx.premium} / L:${mx.lady_hookah}">
                        <span style="width:${(mx.classic / sumMx) * 100}%;background:#12B8D0"></span>
                        <span style="width:${(mx.premium / sumMx) * 100}%;background:#A855F7"></span>
                        <span style="width:${(mx.lady_hookah / sumMx) * 100}%;background:#FF7C2D"></span>
                      </div>
                    </td>
                    <td class="num">${esc(fmtAzn(v.revenue_qepik))}</td>
                    <td class="num caption">${esc(fmtAzn(v.avg_price_qepik || 0))}</td>
                    <td class="num">${esc(fmtGrams(v.consumption_dg))}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </section>` : ''}

      ${showEmployeesTable && !isPersonal && (data.by_employee || []).length ? `
      <section class="card">
        <div class="card-head"><h2>${esc(t('byEmployee'))}</h2></div>
        <div class="rank-list">
          ${data.by_employee.map((e, idx) => {
            const pctNum = empTotal > 0 ? Math.round((e.count / empTotal) * 100) : 0;
            return `
              <div class="rank-item">
                <div class="rank-top">
                  <div class="rank-name">
                    <span class="rank-num ${idx < 3 ? `top-${idx + 1}` : ''}">${idx + 1}</span>
                    ${thumbMarkup(e.photo_file_id, initials(e.employee_name), 'round sm')}
                    <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(e.employee_name)}</strong>
                  </div>
                  <div class="rank-stats">
                    <span>${esc(e.count)}</span>
                    <span>${esc(fmtAzn(e.revenue_qepik))}</span>
                    <span class="caption">${esc(fmtGrams(e.consumption_dg))}</span>
                    <span class="rank-pct">${esc(fmtPct(e.count, empTotal))}</span>
                  </div>
                </div>
                <div class="rank-bar-track"><div class="rank-bar-fill" style="width:${Math.max(e.count > 0 ? 3 : 0, pctNum)}%"></div></div>
              </div>
            `;
          }).join('')}
        </div>
      </section>` : ''}

      <p class="notice">${esc(t('manualNote'))} ${esc(t('normNote'))}</p>
    </div>
  `;
}

// Operational Overview — distinct from Analytics! Live today pulse, active shifts, pending queue, recent audit.
export async function renderOverview(el, app) {
  el.innerHTML = `<p class="muted">${esc(t('loading'))}</p>`;
  const d = await api('/api/overview/live');
  const isMgr = d.mode === 'network';
  const k = d.today_kpis;

  el.innerHTML = `
    <div class="page-head">
      <div>
        <h1>${esc(isMgr ? t('overviewTitle') : t('personalOverviewTitle'))}</h1>
        <p class="page-head-sub">${esc(t('overviewLiveSub'))} · ${esc(d.today)} · ${esc(t('venuesCount'))}: ${esc(d.venues_count)}</p>
      </div>
      <div class="head-actions">
        <button type="button" class="btn secondary sm" id="ov-go-ana">${icon('analytics', 14)} ${esc(t('openAnalytics'))}</button>
        <button type="button" class="btn sm" id="ov-go-chats">${icon('chat', 14)} ${esc(t('navChats'))}</button>
      </div>
    </div>

    <div class="kpi-grid" style="grid-template-columns:repeat(${isMgr ? 5 : 3},minmax(0,1fr))">
      <div class="kpi-card kpi-accent-violet">
        <span class="kpi-label">${esc(t('kpiHookahs'))} (${esc(t('today'))})</span>
        <strong class="kpi-value">${esc(k.count)}</strong>
      </div>
      ${isMgr ? `
      <div class="kpi-card kpi-accent-cyan">
        <span class="kpi-label">${esc(t('kpiRevenue'))}</span>
        <strong class="kpi-value">${esc(fmtAzn(k.revenue_qepik))}</strong>
      </div>` : ''}
      <div class="kpi-card kpi-accent-orange">
        <span class="kpi-label">${esc(t('kpiConsumption'))}</span>
        <strong class="kpi-value">${esc(fmtGrams(k.consumption_dg))}</strong>
      </div>
      <div class="kpi-card kpi-accent-green">
        <span class="kpi-label">${esc(t('activeShiftsToday'))}</span>
        <strong class="kpi-value">${esc(k.open_shifts)}</strong>
      </div>
      ${isMgr ? `
      <div class="kpi-card kpi-accent-amber">
        <span class="kpi-label">${esc(t('pendingQueue'))}</span>
        <strong class="kpi-value">${esc(k.pending_total)}</strong>
      </div>` : ''}
    </div>

    <div class="overview-grid" style="margin-bottom:16px">
      <section class="card grid-gap" style="gap:12px">
        <div class="card-head" style="margin-bottom:0">
          <h2>${esc(t('activeShiftsToday'))}</h2>
          <span class="caption">${esc(d.active_shifts.length)}</span>
        </div>
        ${d.active_shifts.length ? d.active_shifts.map((s) => `
          <div class="pulse-card" data-ov-venue="${esc(s.venue_id)}" data-ov-tab="calendar">
            ${thumbMarkup(s.photo_file_id, t('photo'), 'sm')}
            <div style="flex:1;min-width:0;display:grid;gap:2px">
              <strong>${esc(s.venue_name)}</strong>
              <span class="caption">${esc(fmtTimeInTz(s.planned_start_at, s.timezone))}–${esc(fmtTimeInTz(s.planned_end_at, s.timezone))} ${s.shift_label ? `· ${esc(s.shift_label)}` : ''}</span>
              <span class="caption">${esc(s.staff.map((x) => x.full_name).join(', ') || '—')}</span>
            </div>
            <span class="pill ${s.status === 'open' ? 'ok' : s.status === 'closed' ? '' : 'info'}">${esc(t(`shift_${s.status}`))}</span>
          </div>
        `).join('') : `<p class="caption">${esc(t('noShiftsToday'))}</p>`}
      </section>

      <section class="card grid-gap" style="gap:12px">
        <div class="card-head" style="margin-bottom:0">
          <h2>${esc(t('pendingQueue'))}</h2>
          <button type="button" class="inline-link" id="ov-all-req">${esc(t('openAllRequests'))}</button>
        </div>
        ${d.pending_cancellations.map((c) => `
          <div class="pulse-card" data-ov-req="cancellations">
            <div style="flex:1;min-width:0;display:grid;gap:2px">
              <strong>${esc(c.position_name_snapshot)} · −${esc(c.requested_qty)}/${esc(c.active_qty)}</strong>
              <span class="caption">${esc(c.venue_name)} · ${esc(c.employee_name)}</span>
              <span class="caption">${esc(c.reason)}</span>
            </div>
            <span class="pill warn">${esc(t('reqTabCancellations'))}</span>
          </div>
        `).join('')}
        ${d.pending_transfers.map((tr) => `
          <div class="pulse-card" data-ov-req="transfers">
            <div style="flex:1;min-width:0;display:grid;gap:2px">
              <strong>${esc(tr.employee_name)}</strong>
              <span class="caption">${esc(tr.source_venue_name)} → ${esc(tr.target_venue_name)}</span>
            </div>
            <span class="pill info">${esc(t('reqTabTransfers'))}</span>
          </div>
        `).join('')}
        ${!d.pending_cancellations.length && !d.pending_transfers.length ? `<p class="caption">${esc(t('noPendingTasks'))}</p>` : ''}
      </section>
    </div>

    <section class="card grid-gap" style="margin-bottom:16px">
      <div class="card-head" style="margin-bottom:0"><h2>${esc(t('venuePulse'))}</h2></div>
      <div class="pulse-grid">
        ${d.venue_pulse.map((v) => `
          <button type="button" class="pulse-card" data-ov-venue="${esc(v.id)}" data-ov-tab="hookahs">
            ${thumbMarkup(v.photo_file_id, t('photo'))}
            <div style="flex:1;min-width:0;display:grid;gap:2px">
              <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(v.name)}</strong>
              <span class="caption num">${esc(v.today_count)} ${v.today_revenue_qepik !== null ? `· ${esc(fmtAzn(v.today_revenue_qepik))}` : ''}</span>
            </div>
            ${v.pending_count > 0 ? `<span class="pill warn">${esc(v.pending_count)}</span>` : ''}
          </button>
        `).join('')}
      </div>
    </section>

    ${d.recent_audit.length ? `
      <section class="card" style="padding:16px 20px">
        <div class="card-head" style="margin-bottom:10px"><h2>${esc(t('recentActivity'))}</h2></div>
        <div class="table-wrap">
          <table class="data compact">
            <tbody>
              ${d.recent_audit.map((ev) => `
                <tr>
                  <td class="caption num" style="white-space:nowrap">${esc(fmtDateTimeInTz(ev.created_at))}</td>
                  <td><strong>${esc(ev.actor_name_snapshot)}</strong></td>
                  <td>${esc(tAudit(ev.action_type))}</td>
                  <td class="caption">${esc(ev.reason || '—')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </section>
    ` : ''}
  `;

  el.querySelector('#ov-go-ana').addEventListener('click', () => app.go('analytics'));
  el.querySelector('#ov-go-chats').addEventListener('click', () => app.go('chats'));
  el.querySelector('#ov-all-req').addEventListener('click', () => app.go('requests'));
  el.querySelectorAll('[data-ov-venue]').forEach((b) => {
    b.addEventListener('click', () => app.openVenue(b.dataset.ovVenue, b.dataset.ovTab || 'calendar'));
  });
  el.querySelectorAll('[data-ov-req]').forEach((b) => {
    b.addEventListener('click', () => { app.state.reqTab = b.dataset.ovReq; app.go('requests'); });
  });
}

export async function renderAnalyticsPage(el, app) {
  el.innerHTML = `<p class="muted">${esc(t('loading'))}</p>`;
  const p = app.state.period;
  const data = await api(`/api/overview?${periodQuery(p)}`);
  el.innerHTML = `
    <div class="page-head">
      <div>
        <h1>${esc(t('navAnalytics'))}</h1>
        <p class="page-head-sub">${esc(data.period.from)} — ${esc(data.period.to)} · ${esc(t('venuesCount'))}: ${esc(data.venues_count)}</p>
      </div>
      ${renderPeriodControls(p)}
    </div>
    ${renderAnalyticsBody(data, { trendMetric: app.state.trendMetric || 'count', expanded: true })}
  `;
  bindPeriodControls(el, p, (next) => { app.state.period = next; app.render(); });
  el.querySelectorAll('[data-trend-metric]').forEach((b) => {
    b.addEventListener('click', () => { app.state.trendMetric = b.dataset.trendMetric; app.render(); });
  });
  el.querySelectorAll('[data-open-venue]').forEach((b) => {
    b.addEventListener('click', () => app.openVenue(b.dataset.openVenue, 'analytics'));
  });
  bindAnalyticsInteractions(el, app, data);
}

export async function renderVenues(el, app) {
  el.innerHTML = `<p class="muted">${esc(t('loading'))}</p>`;
  const p = app.state.period;
  const canCreate = app.hasPerm('venues:manage');
  const data = await api(`/api/venues?${periodQuery(p)}${canCreate ? '&archived=1' : ''}`);
  el.innerHTML = `
    <div class="page-head">
      <div>
        <h1>${esc(t('navVenues'))}</h1>
        <p class="page-head-sub">${esc(data.venues.length)}</p>
      </div>
      <div class="head-actions">
        <button type="button" class="btn secondary" id="btn-venues-map">${icon('map', 16)} ${esc(t('mapShowOnMap'))}</button>
        ${canCreate ? `<button type="button" class="btn" id="btn-create-venue">${icon('plus', 16)} ${esc(t('createVenue'))}</button>` : ''}
      </div>
    </div>
    ${data.venues.length ? `
      <div class="venues-grid">
        ${data.venues.map((v) => `
          <button type="button" class="venue-card" data-open-venue="${esc(v.id)}">
            ${thumbMarkup(v.photo_file_id, t('photo'), 'venue-sq')}
            <div class="venue-card-body">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                <h2>${esc(v.name)}</h2>
                ${v.status === 'archived' ? `<span class="pill danger">${esc(t('venueArchive'))}</span>` : ''}
              </div>
              <p class="caption">${esc(v.address || '—')}</p>
              <p class="caption">${esc(t('lprLabel'))}: ${esc(v.lprs.map((l) => l.display_name).join(', ') || '—')}</p>
              ${v.period_count !== null ? `
                <div class="venue-card-meta">
                  <div>${esc(t('kpiHookahs'))}<strong>${esc(v.period_count)}</strong></div>
                  <div>${esc(t('kpiRevenue'))}<strong>${esc(fmtAzn(v.period_revenue_qepik))}</strong></div>
                </div>
              ` : ''}
            </div>
          </button>
        `).join('')}
      </div>
    ` : `<div class="card empty">${esc(t('noVenues'))}</div>`}
  `;
  el.querySelector('#btn-venues-map').addEventListener('click', () => app.go('map'));
  el.querySelectorAll('[data-open-venue]').forEach((b) => {
    b.addEventListener('click', () => app.openVenue(b.dataset.openVenue));
  });
  const createBtn = el.querySelector('#btn-create-venue');
  if (createBtn) {
    createBtn.addEventListener('click', () => {
      openModal(t('createVenue'), `
        <form class="form-stack" id="form-venue">
          <div class="field"><label>${esc(t('venueName'))}</label><input class="input" name="name" required minlength="2"></div>
          <div class="field">
            <label>${esc(t('venueAddress'))}</label>
            <div style="display:flex;gap:8px">
              <input class="input" name="address" id="cv-address" placeholder="Баку, ул. Низами 42" style="flex:1">
              <button type="button" class="btn secondary sm" id="cv-find-coords" style="white-space:nowrap">${icon('pin', 14)} ${esc(t('mapFindCoordsBtn'))}</button>
            </div>
            <span class="caption" id="cv-geo-status">${esc(t('mapAutoGeocodeHint'))}</span>
          </div>
          <div class="field-row">
            <div class="field"><label>${esc(t('mapLat'))}</label><input class="input num" name="lat" id="cv-lat" placeholder="40.3739"></div>
            <div class="field"><label>${esc(t('mapLng'))}</label><input class="input num" name="lng" id="cv-lng" placeholder="49.8427"></div>
          </div>
          <span class="caption">${esc(t('mapCoordsHint'))}</span>
          <div class="field"><label>${esc(t('venueDesc'))}</label><textarea class="textarea" name="description"></textarea></div>
          <div class="field"><label>${esc(t('venueTimezone'))}</label><input class="input" name="timezone" value="Asia/Baku"></div>
          <p class="notice">${esc(t('ladyZeroHint'))}</p>
          <div class="form-error" id="m-err"></div>
          <button type="submit" class="btn full">${esc(t('create'))}</button>
        </form>
      `, (modal, close) => {
        const geoStatus = modal.querySelector('#cv-geo-status');
        modal.querySelector('#cv-find-coords').addEventListener('click', async () => {
          const addr = modal.querySelector('#cv-address').value.trim();
          if (!addr) return;
          geoStatus.textContent = t('loading');
          try {
            const g = await api('/api/venues/geocode', { method: 'POST', body: { address: addr } });
            if (g.found) {
              modal.querySelector('#cv-lat').value = String(g.lat);
              modal.querySelector('#cv-lng').value = String(g.lng);
              geoStatus.textContent = `${t('mapFoundCoords')}: ${g.lat}, ${g.lng}`;
            } else {
              geoStatus.textContent = t('mapNotFoundCoords');
            }
          } catch (err) {
            geoStatus.textContent = err.message;
          }
        });
        modal.querySelector('#form-venue').addEventListener('submit', async (e) => {
          e.preventDefault();
          const raw = Object.fromEntries(new FormData(e.target).entries());
          const body = {
            name: raw.name,
            address: raw.address,
            description: raw.description,
            timezone: raw.timezone,
          };
          if (raw.lat.trim() && raw.lng.trim()) {
            body.lat = Number(raw.lat.trim().replace(',', '.'));
            body.lng = Number(raw.lng.trim().replace(',', '.'));
          }
          try {
            const res = await api('/api/venues', {
              method: 'POST',
              body,
            });
            close();
            toast(res.geocoded ? `${t('savedOk')} · ${t('mapShowOnMap')}` : t('savedOk'), 'ok');
            app.state.mapFocusVenueId = res.id;
            app.openVenue(res.id);
          } catch (err) {
            modal.querySelector('#m-err').textContent = err.message;
          }
        });
      });
    });
  }
}

export async function renderEmployees(el, app) {
  el.innerHTML = `<p class="muted">${esc(t('loading'))}</p>`;
  const f = app.state.empFilter;
  const qs = `q=${encodeURIComponent(f.q || '')}&date=${encodeURIComponent(f.date)}&start_time=${encodeURIComponent(f.start_time)}&end_time=${encodeURIComponent(f.end_time)}`;
  const data = await api(`/api/employees?${qs}`);
  const canManage = app.hasPerm('employees:manage');

  el.innerHTML = `
    <div class="page-head">
      <div>
        <h1>${esc(t('navEmployees'))}</h1>
        <p class="page-head-sub">${esc(t('availabilityOn'))} ${esc(data.window.date)}, ${esc(data.window.start_time)}–${esc(data.window.end_time)}</p>
      </div>
      ${canManage ? `<button type="button" class="btn" id="btn-add-emp">${icon('plus', 16)} ${esc(t('addEmployee'))}</button>` : ''}
    </div>

    <div class="card grid-gap">
      <div class="field-row" style="grid-template-columns:minmax(200px,1.5fr) 150px 100px 100px auto">
        <input class="input" id="emp-q" placeholder="${esc(t('searchByName'))}" value="${esc(f.q || '')}">
        <input class="input" id="emp-date" type="date" value="${esc(f.date)}">
        <input class="input" id="emp-start" type="time" value="${esc(f.start_time)}">
        <input class="input" id="emp-end" type="time" value="${esc(f.end_time)}">
        <button type="button" class="btn secondary" id="emp-filter-btn">${esc(t('apply'))}</button>
      </div>

      <div class="table-wrap">
        <table class="data">
          <thead>
            <tr>
              <th>${esc(t('employee'))}</th>
              <th>${esc(t('employeeCode'))}</th>
              <th>${esc(t('status'))}</th>
              <th>${esc(t('availabilityCol'))}</th>
              <th>${esc(t('assignedWhere'))}</th>
            </tr>
          </thead>
          <tbody>
            ${data.employees.map((e) => `
              <tr>
                <td>
                  <button type="button" class="row-link" data-emp-id="${esc(e.id)}" style="display:flex;align-items:center;gap:10px">
                    ${thumbMarkup(e.photo_file_id, initials(e.full_name), 'round sm')}
                    <span>${esc(e.full_name)}</span>
                  </button>
                </td>
                <td class="num caption">${esc(e.employee_code)}</td>
                <td>${esc(t(`role_${e.role}`))}</td>
                <td>
                  ${e.availability === 'busy'
                    ? `<span class="pill busy">● ${esc(t('avail_busy'))}</span>`
                    : `<span class="pill ok">✓ ${esc(t('avail_free'))}</span>`}
                </td>
                <td>
                  ${e.availability === 'busy'
                    ? (e.outside_scope ? `<span class="muted">${esc(t('outsideScope'))}</span>` : esc(e.assigned_venue_name))
                    : '—'}
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  el.querySelector('#emp-filter-btn').addEventListener('click', () => {
    app.state.empFilter = {
      q: el.querySelector('#emp-q').value.trim(),
      date: el.querySelector('#emp-date').value || f.date,
      start_time: el.querySelector('#emp-start').value || '18:00',
      end_time: el.querySelector('#emp-end').value || '04:00',
    };
    app.render();
  });
  el.querySelector('#emp-q').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') el.querySelector('#emp-filter-btn').click();
  });

  el.querySelectorAll('[data-emp-id]').forEach((btn) => {
    btn.addEventListener('click', () => openEmployeeDrawer(btn.dataset.empId, app));
  });

  const addBtn = el.querySelector('#btn-add-emp');
  if (addBtn) {
    addBtn.addEventListener('click', () => {
      openModal(t('addEmployee'), `
        <form class="form-stack" id="form-add-emp">
          <div class="field-row">
            <div class="field"><label>${esc(t('firstName'))}</label><input class="input" name="first_name" required></div>
            <div class="field"><label>${esc(t('lastName'))}</label><input class="input" name="last_name" required></div>
          </div>
          <div class="field"><label>${esc(t('phone'))}</label><input class="input" name="phone" type="tel" required placeholder="+99450XXXXXXX"></div>
          <div class="field"><label>${esc(t('residence'))}</label><input class="input" name="residence"></div>
          <div class="field"><label>${esc(t('positionTitle'))}</label><input class="input" name="position_title" value="Кальянный мастер"></div>
          <div class="form-error" id="m-err"></div>
          <button type="submit" class="btn full">${esc(t('create'))}</button>
        </form>
      `, (modal, close) => {
        modal.querySelector('#form-add-emp').addEventListener('submit', async (e) => {
          e.preventDefault();
          const fd = new FormData(e.target);
          try {
            const res = await api('/api/employees', { method: 'POST', body: Object.fromEntries(fd.entries()) });
            close();
            openModal(t('inviteCode'), `
              <div class="grid-gap">
                <p class="muted">${esc(t('inviteCodeIssued'))}</p>
                <div class="recon-box"><div class="recon-box-val num">${esc(res.invite_code)}</div></div>
                <p class="caption">${esc(t('employeeCode'))}: ${esc(res.employee_code)}</p>
              </div>
            `);
            app.render();
          } catch (err) {
            modal.querySelector('#m-err').textContent = err.message;
          }
        });
      });
    });
  }
}

export async function openEmployeeDrawer(empId, app) {
  const data = await api(`/api/employees/${encodeURIComponent(empId)}`);
  const e = data.employee;
  const isSelf = app.state.user.employee_id === e.id;
  const canManage = app.hasPerm('employees:manage');
  const isOwner = app.state.user.role === 'owner';
  let allVenues = [];
  let assignablePerms = [];
  if (isOwner) {
    const [vRes, uRes] = await Promise.all([api('/api/venues'), api('/api/users')]);
    allVenues = vRes.venues || [];
    assignablePerms = uRes.assignable_permissions || [];
  }

  openDrawer(`${e.first_name} ${e.last_name}`, `
    <div style="display:flex;align-items:center;gap:14px">
      ${thumbMarkup(e.photo_file_id, initials(`${e.first_name} ${e.last_name}`), 'round lg')}
      <div style="display:grid;gap:4px">
        <strong>${esc(e.first_name)} ${esc(e.last_name)}</strong>
        <span class="caption">${esc(e.employee_code)} · ${esc(e.role ? t(`role_${e.role}`) : e.position_title)}</span>
        ${isSelf ? `
          <label class="btn secondary sm upload-btn" style="margin-top:4px;width:max-content">
            ${icon('upload', 14)} ${esc(t('uploadPhoto'))}
            <input type="file" accept="image/png,image/jpeg,image/webp" id="emp-photo-input">
          </label>` : ''}
      </div>
    </div>

    ${isSelf ? `
      <div class="card" style="padding:14px;display:grid;gap:10px" id="self-pin-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <h3>${esc(t('myPinTitle'))}</h3>
          <div style="display:flex;gap:6px">
            <button type="button" class="btn secondary sm" id="btn-toggle-my-pin">${esc(t('showPin'))}</button>
            <button type="button" class="btn secondary sm" id="btn-copy-my-pin" hidden>${esc(t('copyPin'))}</button>
          </div>
        </div>
        <div class="pin-reveal-box">
          <strong class="pin-digits num" id="my-pin-value">••••••</strong>
        </div>
        <p class="caption">${esc(t('selfPinHint'))}</p>
      </div>
    ` : `<div class="notice">${esc(t('pinHiddenNote'))}</div>`}

    ${e.phone !== undefined ? `
      <div class="card" style="padding:14px;display:grid;gap:6px">
        <span class="caption">${esc(t('phone'))}: <strong style="color:var(--text)">${esc(e.phone)}</strong></span>
        <span class="caption">${esc(t('residence'))}: <strong style="color:var(--text)">${esc(e.residence || '—')}</strong></span>
      </div>` : ''}

    ${data.stats ? `
      <div class="card" style="padding:14px;display:grid;gap:6px">
        <h3>${esc(t('personalStats'))}</h3>
        <span class="caption">${esc(data.stats.period.from)} — ${esc(data.stats.period.to)}</span>
        <div style="display:flex;gap:24px;margin-top:4px">
          <div><span class="caption">${esc(t('kpiHookahs'))}</span><div style="font-size:20px;font-weight:700">${esc(data.stats.count)}</div></div>
          <div><span class="caption">${esc(t('kpiConsumption'))}</span><div style="font-size:20px;font-weight:700">${esc(fmtGrams(data.stats.consumption_dg))}</div></div>
        </div>
      </div>` : ''}

    <div class="card" style="padding:14px;display:grid;gap:8px">
      <h3>${esc(t('personalSchedule'))}</h3>
      ${data.shifts.length ? data.shifts.slice(0, 8).map((s) => `
        <div style="display:flex;justify-content:space-between;gap:8px;padding:6px 0;border-bottom:1px solid var(--border-card);font-size:12px">
          <span>${esc(s.operational_date)} · ${esc(s.shift_label || '—')}</span>
          <span class="muted">${s.outside_scope ? esc(t('outsideScope')) : esc(s.venue_name)}</span>
        </div>
      `).join('') : `<span class="caption">${esc(t('empty'))}</span>`}
    </div>

    ${canManage && e.user_id ? `
      <div class="card" style="padding:14px;display:grid;gap:10px">
        <h3>${esc(t('actions'))}</h3>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn secondary sm" id="btn-reset-pin">${esc(t('resetPin'))}</button>
          ${!isSelf ? `<button type="button" class="btn ${e.status === 'active' ? 'danger' : 'secondary'} sm" id="btn-toggle-status">${esc(e.status === 'active' ? t('deactivate') : t('restore'))}</button>` : ''}
          ${isOwner && !isSelf && e.role !== 'owner' ? `<button type="button" class="btn danger sm" id="btn-delete-emp">${esc(t('deleteEmployee'))}</button>` : ''}
        </div>
        <div id="reset-pin-out"></div>
      </div>
    ` : ''}

    ${isOwner && e.user_id && e.role !== 'owner' ? `
      <form class="card form-stack" id="form-access" style="padding:14px">
        <h3>${esc(t('accessControl'))}</h3>
        <div class="field">
          <label>${esc(t('roleToAssign'))}</label>
          <select class="select" name="role">
            ${['master', 'senior_master', 'lpr', 'moderator', 'investor'].map((r) => `
              <option value="${r}" ${e.role === r ? 'selected' : ''}>${esc(t(`role_${r}`))}</option>
            `).join('')}
          </select>
        </div>
        <div class="field">
          <label>${esc(t('assignedVenuesScope'))}</label>
          <div class="check-list">
            ${allVenues.map((v) => `
              <label class="check-item"><input type="checkbox" name="venue_ids" value="${esc(v.id)}" ${(e.venue_ids || []).includes(v.id) ? 'checked' : ''}>${esc(v.name)}</label>
            `).join('')}
          </div>
        </div>
        <div class="field">
          <label>${esc(t('explicitPerms'))}</label>
          <div class="check-list">
            ${assignablePerms.map((p) => `
              <label class="check-item"><input type="checkbox" name="permissions" value="${esc(p)}" ${(e.permissions || []).includes(p) ? 'checked' : ''}><code>${esc(p)}</code></label>
            `).join('')}
          </div>
        </div>
        <button type="submit" class="btn sm">${esc(t('save'))}</button>
      </form>
    ` : ''}
  `, (drawer, close) => {
    const pinToggle = drawer.querySelector('#btn-toggle-my-pin');
    const pinValEl = drawer.querySelector('#my-pin-value');
    const pinCopyBtn = drawer.querySelector('#btn-copy-my-pin');
    if (pinToggle && pinValEl) {
      let revealedPin = null;
      pinToggle.addEventListener('click', async () => {
        if (revealedPin) {
          revealedPin = null;
          pinValEl.textContent = '••••••';
          pinToggle.textContent = t('showPin');
          pinCopyBtn.hidden = true;
          return;
        }
        try {
          const res = await api('/api/me/pin');
          revealedPin = res.pin;
          pinValEl.textContent = revealedPin;
          pinToggle.textContent = t('hidePin');
          pinCopyBtn.hidden = false;
        } catch {
          pinValEl.textContent = '—';
          toast(t('pinUnavailable'), 'err');
        }
      });
      pinCopyBtn.addEventListener('click', async () => {
        if (!revealedPin) return;
        try {
          await navigator.clipboard.writeText(revealedPin);
          toast(t('copied'), 'ok');
        } catch {
          toast(revealedPin, 'ok');
        }
      });
    }
    const photoInput = drawer.querySelector('#emp-photo-input');
    if (photoInput) {
      photoInput.addEventListener('change', async () => {
        if (!photoInput.files[0]) return;
        try {
          await uploadImage(`/api/employees/${encodeURIComponent(e.id)}/photo`, photoInput.files[0]);
          toast(t('photoUpdated'), 'ok');
          await app.refreshMe();
          close();
          openEmployeeDrawer(e.id, app);
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    }
    const resetBtn = drawer.querySelector('#btn-reset-pin');
    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        try {
          const res = await api(`/api/employees/${encodeURIComponent(e.id)}/reset-pin`, { method: 'POST', body: {} });
          drawer.querySelector('#reset-pin-out').innerHTML = `
            <div class="notice warn">${esc(t('temporaryPinIssued'))} <strong>${esc(res.temporary_pin)}</strong></div>
          `;
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    }
    const delEmpBtn = drawer.querySelector('#btn-delete-emp');
    if (delEmpBtn) {
      delEmpBtn.addEventListener('click', async () => {
        if (!confirm(`${t('deleteEmployee')}: ${e.first_name} ${e.last_name}?\n\n${t('deleteEmployeeWarn')}`)) return;
        try {
          await api(`/api/employees/${encodeURIComponent(e.id)}`, { method: 'DELETE' });
          toast(t('deletedOk'), 'ok');
          close();
          app.render();
        } catch (err) { toast(err.message, 'err'); }
      });
    }
    const statusBtn = drawer.querySelector('#btn-toggle-status');
    if (statusBtn) {
      statusBtn.addEventListener('click', async () => {
        try {
          const next = e.status === 'active' ? 'archived' : 'active';
          await api(`/api/employees/${encodeURIComponent(e.id)}/status`, { method: 'PATCH', body: { status: next } });
          toast(t('savedOk'), 'ok');
          close();
          app.render();
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    }
    const accessForm = drawer.querySelector('#form-access');
    if (accessForm) {
      accessForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(accessForm);
        try {
          await api(`/api/users/${encodeURIComponent(e.user_id)}/access`, {
            method: 'PATCH',
            body: {
              role: fd.get('role'),
              venue_ids: fd.getAll('venue_ids'),
              permissions: fd.getAll('permissions'),
            },
          });
          toast(t('savedOk'), 'ok');
          close();
          app.render();
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    }
  });
}

export async function renderRequests(el, app) {
  el.innerHTML = `<p class="muted">${esc(t('loading'))}</p>`;
  const tab = app.state.reqTab || 'cancellations';
  const canLpr = app.hasPerm('lpr:request') || app.hasPerm('lpr:approve');
  const canCand = app.hasPerm('candidates:decide');
  const canTransfers = app.hasPerm('transfers:decide') || app.hasPerm('transfers:request') || app.hasPerm('transfers:escalate');

  const tabs = [
    ['cancellations', t('reqTabCancellations')],
    ...(canTransfers ? [['transfers', t('reqTabTransfers')]] : []),
    ...(canLpr ? [['lpr', t('reqTabLpr')]] : []),
  ];
  const activeTab = tabs.some(([k]) => k === tab) ? tab : 'cancellations';

  let bodyHtml = '';
  if (activeTab === 'cancellations') {
    const res = await api('/api/cancellations');
    const pending = res.requests.filter((r) => r.status === 'pending');
    const done = res.requests.filter((r) => r.status !== 'pending');
    const canDecide = app.hasPerm('cancellations:decide');

    bodyHtml = `
      <div class="grid-gap">
        ${pending.map((r) => {
          const remain = Math.max(0, r.active_qty - r.requested_qty);
          const isSelf = r.requested_by === app.state.user.id;
          return `
            <div class="req-card">
              <div class="req-card-head">
                <div>
                  <h3>${esc(r.position_name_snapshot)} · ${esc(r.active_qty)} · −${esc(r.requested_qty)}</h3>
                  <p class="caption">${esc(r.venue_name)} · ${esc(r.employee_name)} · ${esc(fmtDateTimeInTz(r.service_at))}</p>
                </div>
                <span class="pill warn">● ${esc(t('st_pending'))}</span>
              </div>
              <p>${esc(t('reason'))}: ${esc(r.reason)}</p>
              <p class="caption">${esc(t('remainingAfterApproval'))}: ${esc(remain)}</p>
              ${canDecide && !isSelf ? `
                <div class="req-actions">
                  <button type="button" class="btn sm" data-cancel-decide="${esc(r.id)}" data-decision="approved">${esc(t('approve'))}</button>
                  <button type="button" class="btn secondary sm" data-cancel-decide="${esc(r.id)}" data-decision="rejected">${esc(t('reject'))}</button>
                </div>
              ` : ''}
            </div>
          `;
        }).join('') || `<div class="card empty">${esc(t('empty'))}</div>`}

        ${done.length ? `
          <div class="card">
            <div class="table-wrap">
              <table class="data">
                <thead>
                  <tr>
                    <th>${esc(t('position'))}</th>
                    <th>${esc(t('venue'))}</th>
                    <th>${esc(t('recordStatus'))}</th>
                    <th>${esc(t('requestStatus'))}</th>
                    <th>${esc(t('reason'))}</th>
                  </tr>
                </thead>
                <tbody>
                  ${done.map((r) => `
                    <tr>
                      <td>${esc(r.position_name_snapshot)} · ${esc(r.requested_qty)}/${esc(r.original_qty)}</td>
                      <td>${esc(r.venue_name)}</td>
                      <td>${r.record_status === 'cancelled' ? `<span class="pill danger">✕ ${esc(t('st_cancelled'))}</span>` : `<span class="pill ok">✓ ${esc(t('st_active'))}</span>`}</td>
                      <td>${r.status === 'approved' ? `<span class="pill ok">✓ ${esc(t('st_approved'))}</span>` : `<span class="pill danger">✕ ${esc(t('st_rejected'))}</span>`}</td>
                      <td class="caption">${esc(r.reason)}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </div>` : ''}
      </div>
    `;
  } else if (activeTab === 'transfers') {
    const res = await api('/api/transfers');
    bodyHtml = `
      <div class="grid-gap">
        ${res.transfers.map((tr) => `
          <div class="req-card">
            <div class="req-card-head">
              <div>
                <h3>${esc(tr.employee_name)}: ${esc(tr.source_venue_name)} → ${esc(tr.target_venue_name)}</h3>
                <p class="caption">${esc(tr.source_date)} → ${esc(tr.target_date)} · ${esc(tr.transfer_type === 'cross_lpr' ? t('transferCrossLpr') : t('transferSameScope'))}</p>
              </div>
              <span class="pill ${tr.status === 'pending' ? 'warn' : tr.status === 'completed' ? 'ok' : 'danger'}">${esc(t(`st_${tr.status}`))}</span>
            </div>
            ${tr.reason ? `<p>${esc(tr.reason)}</p>` : ''}
            <div class="caption">${esc(t('sourceApproved'))}: ${tr.source_approved_by ? '✓' : '—'} · ${esc(t('targetApproved'))}: ${tr.target_approved_by ? '✓' : '—'}</div>
            ${tr.status === 'pending' ? `
              <div class="req-actions">
                <button type="button" class="btn sm" data-tr-decide="${esc(tr.id)}" data-decision="approve">${esc(t('approve'))}</button>
                <button type="button" class="btn secondary sm" data-tr-decide="${esc(tr.id)}" data-decision="reject">${esc(t('reject'))}</button>
              </div>
            ` : ''}
          </div>
        `).join('') || `<div class="card empty">${esc(t('empty'))}</div>`}
      </div>
    `;
  } else if (activeTab === 'lpr') {
    const res = await api('/api/lpr-requests');
    const canApprove = app.hasPerm('lpr:approve');
    bodyHtml = `
      <div class="grid-gap">
        <div class="notice">${esc(t('lprApprovalNote'))}</div>
        ${app.hasPerm('lpr:request') ? `<div><button type="button" class="btn" id="btn-req-lpr">${icon('plus', 16)} ${esc(t('requestLpr'))}</button></div>` : ''}
        ${res.requests.map((r) => `
          <div class="req-card">
            <div class="req-card-head">
              <div>
                <h3>${esc(r.target_name)}</h3>
                <p class="caption">${esc(r.requested_by_name)} · ${esc((r.venue_ids || []).join(', '))}</p>
              </div>
              <span class="pill ${r.status === 'pending' ? 'warn' : r.status === 'approved' ? 'ok' : 'danger'}">${esc(t(`st_${r.status}`))}</span>
            </div>
            <p>${esc(r.reason)}</p>
            ${r.status === 'pending' && canApprove && r.requested_by !== app.state.user.id ? `
              <div class="req-actions">
                <button type="button" class="btn sm" data-lpr-decide="${esc(r.id)}" data-decision="approved">${esc(t('approve'))}</button>
                <button type="button" class="btn secondary sm" data-lpr-decide="${esc(r.id)}" data-decision="rejected">${esc(t('reject'))}</button>
              </div>
            ` : ''}
          </div>
        `).join('') || `<div class="card empty">${esc(t('empty'))}</div>`}
      </div>
    `;
  } else if (activeTab === 'candidates') {
    const res = await api('/api/candidates');
    bodyHtml = `
      <div class="grid-gap">
        ${res.applications.map((c) => `
          <div class="req-card">
            <div class="req-card-head">
              <div>
                <h3>${esc(c.first_name)} ${esc(c.last_name)}</h3>
                <p class="caption">${esc(c.phone)} · ${esc(c.residence)}</p>
              </div>
              <span class="pill ${c.status === 'pending' ? 'warn' : c.status === 'approved' ? 'ok' : 'danger'}">${esc(t(`st_${c.status}`))}</span>
            </div>
            ${c.note ? `<p>${esc(c.note)}</p>` : ''}
            ${c.status === 'pending' ? `
              <div class="req-actions">
                <button type="button" class="btn sm" data-cand-decide="${esc(c.id)}" data-decision="approved">${esc(t('approve'))}</button>
                <button type="button" class="btn secondary sm" data-cand-decide="${esc(c.id)}" data-decision="rejected">${esc(t('reject'))}</button>
              </div>
            ` : ''}
          </div>
        `).join('') || `<div class="card empty">${esc(t('empty'))}</div>`}
      </div>
    `;
  }

  el.innerHTML = `
    <div class="page-head">
      <h1>${esc(t('navRequests'))}</h1>
      <div class="segmented">
        ${tabs.map(([k, lbl]) => `<button type="button" data-req-tab="${k}" class="${activeTab === k ? 'active' : ''}">${esc(lbl)}</button>`).join('')}
      </div>
    </div>
    ${bodyHtml}
  `;

  el.querySelectorAll('[data-req-tab]').forEach((b) => {
    b.addEventListener('click', () => { app.state.reqTab = b.dataset.reqTab; app.render(); });
  });
  el.querySelectorAll('[data-cancel-decide]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        await api(`/api/cancellations/${encodeURIComponent(b.dataset.cancelDecide)}/decide`, {
          method: 'POST',
          body: { decision: b.dataset.decision },
        });
        toast(t('savedOk'), 'ok');
        await app.refreshMe();
        app.render();
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  el.querySelectorAll('[data-tr-decide]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        const res = await api(`/api/transfers/${encodeURIComponent(b.dataset.trDecide)}/decide`, {
          method: 'POST',
          body: { decision: b.dataset.decision, escalate: app.state.user.role === 'owner' },
        });
        toast(res.status === 'pending' ? t('transferSideApproved') : t('savedOk'), 'ok');
        await app.refreshMe();
        app.render();
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  el.querySelectorAll('[data-lpr-decide]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        await api(`/api/lpr-requests/${encodeURIComponent(b.dataset.lprDecide)}/decide`, {
          method: 'POST',
          body: { decision: b.dataset.decision },
        });
        toast(t('savedOk'), 'ok');
        await app.refreshMe();
        app.render();
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  el.querySelectorAll('[data-cand-decide]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        const res = await api(`/api/candidates/${encodeURIComponent(b.dataset.candDecide)}/decide`, {
          method: 'POST',
          body: { decision: b.dataset.decision, role: 'master' },
        });
        if (res.temporary_pin) {
          openModal(t('approve'), `<div class="grid-gap"><p>${esc(t('temporaryPinIssued'))}</p><div class="recon-box"><div class="recon-box-val num">${esc(res.temporary_pin)}</div></div></div>`);
        } else {
          toast(t('savedOk'), 'ok');
        }
        await app.refreshMe();
        app.render();
      } catch (err) { toast(err.message, 'err'); }
    });
  });

  const reqLprBtn = el.querySelector('#btn-req-lpr');
  if (reqLprBtn) {
    reqLprBtn.addEventListener('click', async () => {
      const [uRes, vRes] = await Promise.all([api('/api/users'), api('/api/venues')]);
      openModal(t('requestLpr'), `
        <form class="form-stack" id="form-lpr-req">
          <div class="field">
            <label>${esc(t('targetUser'))}</label>
            <select class="select" name="target_user_id" required>
              ${(uRes.users || []).filter((u) => u.id !== app.state.user.id).map((u) => `<option value="${esc(u.id)}">${esc(u.display_name)} (${esc(t(`role_${u.role}`))})</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>${esc(t('targetVenues'))}</label>
            <div class="check-list">
              ${(vRes.venues || []).map((v) => `<label class="check-item"><input type="checkbox" name="venue_ids" value="${esc(v.id)}">${esc(v.name)}</label>`).join('')}
            </div>
          </div>
          <div class="field"><label>${esc(t('reason'))}</label><textarea class="textarea" name="reason" required minlength="3"></textarea></div>
          <div class="form-error" id="m-err"></div>
          <button type="submit" class="btn full">${esc(t('send'))}</button>
        </form>
      `, (modal, close) => {
        modal.querySelector('#form-lpr-req').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(ev.target);
          try {
            await api('/api/lpr-requests', {
              method: 'POST',
              body: { target_user_id: fd.get('target_user_id'), venue_ids: fd.getAll('venue_ids'), reason: fd.get('reason') },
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

export async function renderChat(el, app, { url, title }) {
  el.innerHTML = `<p class="muted">${esc(t('loading'))}</p>`;
  const load = () => api(url);
  let data = await load();

  const renderMessages = (msgs) => msgs.length ? msgs.map((m) => {
    const mine = m.sender_user_id === app.state.user.id;
    return `
      <div class="chat-msg ${mine ? 'mine' : ''}">
        ${thumbMarkup(m.sender_photo_id, initials(m.sender_name), 'round sm')}
        <div class="chat-bubble">
          <div class="chat-meta">
            <strong>${esc(m.sender_name)}</strong>
            <span>${esc(t(`role_${m.sender_role}`))}</span>
            <span>${esc(fmtDateTimeInTz(m.created_at))}</span>
          </div>
          <div class="chat-body">${esc(m.body)}</div>
        </div>
      </div>
    `;
  }).join('') : `<div class="empty">${esc(t('noMessages'))}</div>`;

  el.innerHTML = `
    <div class="page-head">
      <h1>${esc(title)}</h1>
      <button type="button" class="btn secondary sm" id="chat-refresh">${esc(t('refresh'))}</button>
    </div>
    <div class="chat-shell">
      <div class="chat-messages" id="chat-messages">${renderMessages(data.messages)}</div>
      <form class="chat-compose" id="chat-form">
        <input class="input" id="chat-input" maxlength="1500" placeholder="${esc(t('messagePlaceholder'))}" required>
        <button type="submit" class="btn">${icon('send', 16)} ${esc(t('send'))}</button>
      </form>
    </div>
  `;
  const box = el.querySelector('#chat-messages');
  box.scrollTop = box.scrollHeight;

  const refresh = async () => {
    const next = await load();
    box.innerHTML = renderMessages(next.messages);
    box.scrollTop = box.scrollHeight;
  };
  el.querySelector('#chat-refresh').addEventListener('click', refresh);
  el.querySelector('#chat-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const input = el.querySelector('#chat-input');
    const text = input.value.trim();
    if (!text) return;
    try {
      await api(url, { method: 'POST', body: { body: text } });
      input.value = '';
      await refresh();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Gentle auto-refresh only while this chat view is active.
  const timer = setInterval(() => {
    if (!document.body.contains(box)) {
      clearInterval(timer);
      return;
    }
    refresh().catch(() => {});
  }, 6000);
  app.registerCleanup(() => clearInterval(timer));
}

export async function renderSettings(el, app) {
  const s = await api('/api/settings');
  const u = app.state.user;
  el.innerHTML = `
    <div class="page-head"><h1>${esc(t('settingsTitle'))}</h1></div>
    <div class="grid-gap" style="max-width:680px">
      <section class="card grid-gap">
        <h2>${esc(t('languageLabel'))}</h2>
        <p class="caption">${esc(t('languageHint'))}</p>
        <div>${renderFlagSwitch()}</div>
      </section>

      <section class="card grid-gap">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
          <div style="display:flex;align-items:center;gap:12px">
            ${thumbMarkup(u.photo_file_id, initials(u.display_name), 'round lg')}
            <div>
              <h2>${esc(u.display_name)}</h2>
              <p class="caption">${esc(t(`role_${u.role}`))} · ${esc(u.employee_code || '')}</p>
            </div>
          </div>
          ${u.employee_id ? `<button type="button" class="btn secondary sm" id="btn-open-my-profile">${esc(t('profileTitle'))}</button>` : ''}
        </div>
      </section>

      <section class="card grid-gap">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <h2>${esc(t('myPinTitle'))}</h2>
          <div style="display:flex;gap:6px">
            <button type="button" class="btn secondary sm" id="set-toggle-pin">${esc(t('showPin'))}</button>
            <button type="button" class="btn secondary sm" id="set-copy-pin" hidden>${esc(t('copyPin'))}</button>
          </div>
        </div>
        <div class="pin-reveal-box">
          <strong class="pin-digits num" id="set-pin-value">••••••</strong>
        </div>
        <p class="caption">${esc(t('selfPinHint'))}</p>
      </section>

      <section class="card grid-gap">
        <h2>${esc(t('changePinTitle'))}</h2>
        <form class="form-stack" id="form-change-pin">
          <div class="field-row">
            <div class="field"><label>${esc(t('currentPin'))}</label><input class="input pin-input" name="current_pin" type="password" inputmode="numeric" required></div>
            <div class="field"><label>${esc(t('newPin'))}</label><input class="input pin-input" name="new_pin" type="password" inputmode="numeric" pattern="[0-9]{4,8}" required></div>
          </div>
          <div class="form-error" id="pin-err"></div>
          <div><button type="submit" class="btn">${esc(t('save'))}</button></div>
        </form>
      </section>

      ${s.can_edit_system ? `
        <section class="card grid-gap">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
            <h2>${esc(t('aiTitle'))}</h2>
            <span class="pill ${s.ai?.configured ? 'ok' : 'warn'}">${s.ai?.configured ? `${esc(t('aiSavedKey'))} (${esc(s.ai.key_hint)})` : 'OFF'}</span>
          </div>
          <p class="caption">${esc(t('aiHint'))}</p>
          <form class="form-stack" id="form-ai-config">
            <div class="field-row">
              <div class="field">
                <label>${esc(t('aiProvider'))}</label>
                <select class="select" name="provider">
                  <option value="openai" ${s.ai?.provider !== 'gemini' ? 'selected' : ''}>OpenAI / OpenRouter / DeepSeek / Groq</option>
                  <option value="gemini" ${s.ai?.provider === 'gemini' ? 'selected' : ''}>Google Gemini</option>
                </select>
              </div>
              <div class="field">
                <label>${esc(t('aiModel'))}</label>
                <input class="input" name="model" value="${esc(s.ai?.model || '')}" placeholder="gpt-4o-mini / gemini-2.5-flash">
              </div>
            </div>
            <div class="field">
              <label>${esc(t('aiApiKey'))}</label>
              <input class="input" name="api_key" type="password" autocomplete="off" placeholder="${s.ai?.configured ? esc(s.ai.key_hint) : 'sk-... / AIza...'}">
            </div>
            <div class="field">
              <label>${esc(t('aiBaseUrl'))}</label>
              <input class="input" name="base_url" value="${esc(s.ai?.base_url || '')}" placeholder="https://api.openai.com/v1">
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="submit" class="btn">${esc(t('save'))}</button>
              ${s.ai?.configured ? `<button type="button" class="btn danger secondary sm" id="btn-clear-ai">${esc(t('aiClearKey'))}</button>` : ''}
            </div>
          </form>
        </section>

        <section class="card grid-gap">
          <h2>${esc(t('conflictPolicyTitle'))}</h2>
          <div class="segmented">
            <button type="button" data-policy="block" class="${s.shift_conflict_policy === 'block' ? 'active' : ''}">${esc(t('conflictBlock'))}</button>
            <button type="button" data-policy="warn" class="${s.shift_conflict_policy === 'warn' ? 'active' : ''}">${esc(t('conflictWarn'))}</button>
          </div>
        </section>
      ` : ''}
    </div>
  `;

  el.querySelectorAll('[data-set-lang]').forEach((b) => {
    b.addEventListener('click', () => app.setLanguage(b.dataset.setLang));
  });
  const profBtn = el.querySelector('#btn-open-my-profile');
  if (profBtn) profBtn.addEventListener('click', () => openEmployeeDrawer(u.employee_id, app));
  const setPinToggle = el.querySelector('#set-toggle-pin');
  const setPinVal = el.querySelector('#set-pin-value');
  const setPinCopy = el.querySelector('#set-copy-pin');
  if (setPinToggle && setPinVal) {
    let shown = null;
    setPinToggle.addEventListener('click', async () => {
      if (shown) {
        shown = null;
        setPinVal.textContent = '••••••';
        setPinToggle.textContent = t('showPin');
        setPinCopy.hidden = true;
        return;
      }
      try {
        const res = await api('/api/me/pin');
        shown = res.pin;
        setPinVal.textContent = shown;
        setPinToggle.textContent = t('hidePin');
        setPinCopy.hidden = false;
      } catch {
        toast(t('pinUnavailable'), 'err');
      }
    });
    setPinCopy.addEventListener('click', async () => {
      if (!shown) return;
      try { await navigator.clipboard.writeText(shown); toast(t('copied'), 'ok'); } catch { toast(shown, 'ok'); }
    });
  }
  el.querySelector('#form-change-pin').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = el.querySelector('#pin-err');
    errEl.textContent = '';
    const fd = new FormData(ev.target);
    try {
      await api('/api/me/pin', { method: 'POST', body: { current_pin: fd.get('current_pin'), new_pin: fd.get('new_pin') } });
      ev.target.reset();
      toast(t('savedOk'), 'ok');
    } catch (err) {
      errEl.textContent = err.message;
    }
  });
  const aiForm = el.querySelector('#form-ai-config');
  if (aiForm) {
    aiForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(aiForm);
      try {
        await api('/api/ai/config', {
          method: 'PUT',
          body: {
            provider: fd.get('provider'),
            model: fd.get('model'),
            api_key: fd.get('api_key'),
            base_url: fd.get('base_url'),
          },
        });
        toast(t('savedOk'), 'ok');
        app.render();
      } catch (err) { toast(err.message, 'err'); }
    });
  }
  const clearAiBtn = el.querySelector('#btn-clear-ai');
  if (clearAiBtn) {
    clearAiBtn.addEventListener('click', async () => {
      try {
        await api('/api/ai/config', { method: 'PUT', body: { clear_key: true } });
        toast(t('deletedOk'), 'ok');
        app.render();
      } catch (err) { toast(err.message, 'err'); }
    });
  }
  el.querySelectorAll('[data-policy]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        await api('/api/settings', { method: 'PATCH', body: { shift_conflict_policy: b.dataset.policy } });
        toast(t('savedOk'), 'ok');
        app.render();
      } catch (err) { toast(err.message, 'err'); }
    });
  });
}
