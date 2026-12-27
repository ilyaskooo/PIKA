import { api } from './api-client.js';
import { t } from './i18n.js';
import { esc, fmtAzn, getTheme, icon, thumbMarkup, toast } from './ui.js';

const DEFAULT_CENTER = { lat: 40.3805, lng: 49.8585, zoom: 13 };

function hasCoords(v) {
  return typeof v.lat === 'number' && Number.isFinite(v.lat) && typeof v.lng === 'number' && Number.isFinite(v.lng);
}

function buildMarkerIcon(v, isFocused = false) {
  const cls = [
    'pika-marker',
    v.open_shifts > 0 ? 'is-live' : '',
    v.pending_count > 0 ? 'has-pending' : '',
    isFocused ? 'is-focused' : '',
  ].filter(Boolean).join(' ');

  const shortCount = v.today_count > 99 ? '99+' : String(v.today_count || 0);
  const html = `
    <div class="${cls}">
      <span class="pika-marker-ring"></span>
      <span class="pika-marker-core">${esc(shortCount)}</span>
      ${v.pending_count > 0 ? '<span class="pika-marker-warn" title="!"></span>' : ''}
      <span class="pika-marker-label">${esc(v.name)}</span>
    </div>
  `;
  return window.L.divIcon({
    className: 'pika-marker-wrap',
    html,
    iconSize: [38, 38],
    iconAnchor: [19, 19],
    popupAnchor: [0, -24],
  });
}

function buildPopupHtml(v, canManage) {
  const revHtml = v.today_revenue_qepik !== null
    ? `<div><span>${esc(t('kpiRevenue'))}</span><strong>${esc(fmtAzn(v.today_revenue_qepik))}</strong></div>`
    : '';
  return `
    <div class="map-popup-card">
      <div class="map-popup-head">
        ${thumbMarkup(v.photo_file_id, t('photo'), 'map-popup-thumb')}
        <div class="map-popup-title">
          <button type="button" class="map-popup-name" data-map-open-venue="${esc(v.id)}" data-map-tab="calendar">${esc(v.name)}</button>
          <span class="map-popup-addr">${esc(v.address || '—')}</span>
          ${(v.lprs && v.lprs.length) ? `<span class="map-popup-lpr">${esc(t('lprLabel'))}: ${esc(v.lprs.join(', '))}</span>` : ''}
        </div>
      </div>
      <div class="map-popup-stats">
        <div><span>${esc(t('mapTodayHookahs'))}</span><strong>${esc(v.today_count || 0)}</strong></div>
        ${revHtml}
        <div><span>${esc(t('mapOpenShifts'))}</span><strong>${esc(v.open_shifts || 0)}</strong></div>
        ${v.pending_count > 0 ? `<div class="warn"><span>${esc(t('mapPending'))}</span><strong>${esc(v.pending_count)}</strong></div>` : ''}
      </div>
      <div class="map-popup-actions">
        <button type="button" class="btn sm" data-map-open-venue="${esc(v.id)}" data-map-tab="calendar">${esc(t('mapOpenVenue'))}</button>
        <button type="button" class="btn secondary sm" data-map-open-venue="${esc(v.id)}" data-map-tab="techcards">${esc(t('mapOpenTechcards'))}</button>
        ${canManage ? `<button type="button" class="btn secondary sm icon-only" data-map-move-pin="${esc(v.id)}" title="${esc(t('mapMovePin'))}" aria-label="${esc(t('mapMovePin'))}">${icon('pin', 14)}</button>` : ''}
      </div>
    </div>
  `;
}

export async function renderMapPage(el, app) {
  el.innerHTML = `<div class="map-loading">${esc(t('loading'))}</div>`;
  const data = await api('/api/map/venues');
  const venues = Array.isArray(data.venues) ? data.venues : [];
  const canManage = Boolean(data.can_manage);
  const center = data.center || DEFAULT_CENTER;
  const pinnedCount = venues.filter(hasCoords).length;
  const focusId = app.state.mapFocusVenueId || null;
  app.state.mapFocusVenueId = null;

  if (typeof window.L === 'undefined') {
    el.innerHTML = `
      <div class="map-fallback">
        <div class="card grid-gap" style="max-width:540px;width:100%">
          <h2>${esc(t('mapTitle'))}</h2>
          <p class="notice warn">${esc(t('mapLoadError'))}</p>
          <div class="grid-gap" style="gap:8px">
            ${venues.map((v) => `
              <button type="button" class="pulse-card" data-fallback-open="${esc(v.id)}">
                ${thumbMarkup(v.photo_file_id, t('photo'), 'sm')}
                <div style="flex:1;min-width:0;display:grid;gap:2px">
                  <strong>${esc(v.name)}</strong>
                  <span class="caption">${esc(v.address || '—')}</span>
                </div>
                <span class="pill info">${esc(v.today_count || 0)}</span>
              </button>
            `).join('') || `<p class="caption">${esc(t('noVenues'))}</p>`}
          </div>
        </div>
      </div>
    `;
    el.querySelectorAll('[data-fallback-open]').forEach((b) => {
      b.addEventListener('click', () => app.openVenue(b.dataset.fallbackOpen, 'calendar'));
    });
    return;
  }

  let activeLayerKey = app.state.mapLayer === 'dark' || app.state.mapLayer === 'osm'
    ? app.state.mapLayer
    : (getTheme() === 'light' ? 'osm' : 'dark');
  let pickingVenueId = null;
  let listOpen = window.innerWidth > 820;

  el.innerHTML = `
    <div class="map-stage" id="map-stage">
      <div id="baku-map" class="baku-map" role="region" aria-label="${esc(t('mapTitle'))}"></div>
      <div class="map-vignette" aria-hidden="true"></div>

      <div class="map-pick-banner" id="map-pick-banner" hidden>
        <span id="map-pick-text"></span>
        <button type="button" class="btn secondary sm" id="map-pick-cancel">${esc(t('cancel'))}</button>
      </div>

      <aside class="map-overlay-list ${listOpen ? '' : 'is-collapsed'}" id="map-overlay-list">
        <div class="map-overlay-head">
          <div style="display:flex;align-items:center;gap:8px;min-width:0">
            <span class="map-live-dot" aria-hidden="true"></span>
            <div style="min-width:0">
              <strong>${esc(t('mapTitle'))}</strong>
              <span class="caption" id="map-pinned-counter">${esc(t('mapVenuesCount'))}: ${esc(pinnedCount)}/${esc(venues.length)}</span>
            </div>
          </div>
          <button type="button" class="map-collapse-btn" id="map-toggle-list" title="${esc(listOpen ? t('mapListHide') : t('mapListShow'))}" aria-label="${esc(listOpen ? t('mapListHide') : t('mapListShow'))}">
            ${icon(listOpen ? 'close' : 'venues', 15)}
          </button>
        </div>
        <div class="map-venue-items" id="map-venue-items"></div>
      </aside>

      <div class="map-overlay-controls">
        <div class="map-layer-switch" role="group" aria-label="Map layer">
          <button type="button" data-map-layer="osm" class="${activeLayerKey === 'osm' ? 'active' : ''}">${esc(t('mapLayerOsm'))}</button>
          <button type="button" data-map-layer="dark" class="${activeLayerKey === 'dark' ? 'active' : ''}">${esc(t('mapLayerDark'))}</button>
        </div>
        <div class="map-quick-actions">
          <button type="button" class="map-tool-btn" id="map-fit-all" title="${esc(t('mapFitAll'))}">${icon('crosshair', 14)} <span>${esc(t('mapFitAll'))}</span></button>
          <button type="button" class="map-tool-btn" id="map-reset-baku" title="${esc(t('mapBakuCenter'))}">${esc(t('mapBakuCenter'))}</button>
        </div>
      </div>

      <button type="button" class="map-reopen-list" id="map-reopen-list" ${listOpen ? 'hidden' : ''}>
        ${icon('venues', 15)} <span>${esc(t('mapListShow'))} (${esc(venues.length)})</span>
      </button>
    </div>
  `;

  const L = window.L;
  const mapEl = el.querySelector('#baku-map');
  const stageEl = el.querySelector('#map-stage');
  const listEl = el.querySelector('#map-overlay-list');
  const itemsEl = el.querySelector('#map-venue-items');
  const counterEl = el.querySelector('#map-pinned-counter');
  const pickBanner = el.querySelector('#map-pick-banner');
  const pickText = el.querySelector('#map-pick-text');
  const reopenBtn = el.querySelector('#map-reopen-list');

  const map = L.map(mapEl, {
    center: [center.lat, center.lng],
    zoom: center.zoom || 13,
    minZoom: 10,
    maxZoom: 19,
    zoomControl: false,
    preferCanvas: true,
  });

  L.control.zoom({ position: 'bottomright' }).addTo(map);

  const osmAttr = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors';
  L.tileLayer(
    'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    { maxZoom: 19, attribution: osmAttr },
  ).addTo(map);

  function applyLayer(key) {
    const nextKey = key === 'dark' ? 'dark' : 'osm';
    activeLayerKey = nextKey;
    app.state.mapLayer = nextKey;
    mapEl.classList.toggle('is-dark-tiles', nextKey === 'dark');
    el.querySelectorAll('[data-map-layer]').forEach((b) => {
      b.classList.toggle('active', b.dataset.mapLayer === nextKey);
    });
  }
  applyLayer(activeLayerKey);

  const markers = new Map();
  let focusedVenueId = null;

  function renderVenueList() {
    const countWithCoords = venues.filter(hasCoords).length;
    counterEl.textContent = `${t('mapVenuesCount')}: ${countWithCoords}/${venues.length}`;
    if (!venues.length) {
      itemsEl.innerHTML = `<p class="caption" style="padding:8px">${esc(t('noVenues'))}</p>`;
      return;
    }
    itemsEl.innerHTML = venues.map((v) => {
      const pinned = hasCoords(v);
      const statusDot = v.pending_count > 0 ? 'warn' : v.open_shifts > 0 ? 'live' : 'idle';
      return `
        <div class="map-venue-row ${focusedVenueId === v.id ? 'active' : ''}" data-map-row="${esc(v.id)}">
          <button type="button" class="map-venue-row-btn" data-map-focus="${esc(v.id)}">
            ${thumbMarkup(v.photo_file_id, t('photo'), 'map-row-thumb')}
            <div class="map-venue-row-copy">
              <strong>${esc(v.name)}</strong>
              <span class="caption">${pinned ? esc(v.address || '—') : esc(t('mapNoCoords'))}</span>
            </div>
            <div class="map-venue-row-meta">
              <span class="map-status-dot ${statusDot}" aria-hidden="true"></span>
              <strong class="num">${esc(v.today_count || 0)}</strong>
            </div>
          </button>
          ${(!pinned && canManage) ? `<button type="button" class="map-pin-missing-btn" data-map-pick="${esc(v.id)}" title="${esc(t('mapPickPinMode'))}">${icon('pin', 13)} ${esc(t('mapPickPinMode'))}</button>` : ''}
        </div>
      `;
    }).join('');

    itemsEl.querySelectorAll('[data-map-focus]').forEach((b) => {
      b.addEventListener('click', () => {
        const v = venues.find((x) => x.id === b.dataset.mapFocus);
        if (!v) return;
        if (!hasCoords(v)) {
          if (canManage) startPickMode(v.id);
          else app.openVenue(v.id, 'calendar');
          return;
        }
        focusVenue(v.id);
      });
    });
    itemsEl.querySelectorAll('[data-map-pick]').forEach((b) => {
      b.addEventListener('click', () => startPickMode(b.dataset.mapPick));
    });
  }

  function syncMarkers() {
    for (const v of venues) {
      const existing = markers.get(v.id);
      if (!hasCoords(v)) {
        if (existing) {
          map.removeLayer(existing);
          markers.delete(v.id);
        }
        continue;
      }
      if (existing) {
        existing.setLatLng([v.lat, v.lng]);
        existing.setIcon(buildMarkerIcon(v, focusedVenueId === v.id));
        existing.setPopupContent(buildPopupHtml(v, canManage));
      } else {
        const marker = L.marker([v.lat, v.lng], { icon: buildMarkerIcon(v, focusedVenueId === v.id) })
          .addTo(map)
          .bindPopup(buildPopupHtml(v, canManage), {
            className: 'pika-leaflet-popup',
            maxWidth: 320,
            minWidth: 260,
            closeButton: true,
            autoPanPaddingTopLeft: [listOpen ? 290 : 30, 80],
            autoPanPaddingBottomRight: [40, 40],
          });
        marker.on('click', () => {
          if (pickingVenueId) return;
          focusedVenueId = v.id;
          refreshFocusStyles();
          map.flyTo([v.lat, v.lng], Math.max(map.getZoom(), 16), { duration: 0.65 });
          marker.openPopup();
        });
        markers.set(v.id, marker);
      }
    }
  }

  function refreshFocusStyles() {
    for (const v of venues) {
      const m = markers.get(v.id);
      if (m) m.setIcon(buildMarkerIcon(v, focusedVenueId === v.id));
    }
    el.querySelectorAll('[data-map-row]').forEach((row) => {
      row.classList.toggle('active', row.dataset.mapRow === focusedVenueId);
    });
  }

  function focusVenue(venueId) {
    const v = venues.find((x) => x.id === venueId);
    if (!v || !hasCoords(v)) return;
    focusedVenueId = v.id;
    refreshFocusStyles();
    const m = markers.get(v.id);
    map.flyTo([v.lat, v.lng], 16, { duration: 0.75 });
    setTimeout(() => {
      if (m && map.hasLayer(m)) m.openPopup();
    }, 320);
    if (window.innerWidth <= 820) {
      listOpen = false;
      listEl.classList.add('is-collapsed');
      reopenBtn.hidden = false;
    }
  }

  function fitAllVenues() {
    const coords = venues.filter(hasCoords).map((v) => [v.lat, v.lng]);
    if (!coords.length) {
      map.flyTo([center.lat, center.lng], center.zoom || 13, { duration: 0.55 });
      return;
    }
    if (coords.length === 1) {
      map.flyTo(coords[0], 16, { duration: 0.65 });
      return;
    }
    const bounds = L.latLngBounds(coords);
    map.flyToBounds(bounds, {
      paddingTopLeft: [listOpen && window.innerWidth > 820 ? 310 : 48, 72],
      paddingBottomRight: [64, 64],
      maxZoom: 16,
      duration: 0.65,
    });
  }

  function startPickMode(venueId) {
    const v = venues.find((x) => x.id === venueId);
    if (!v) return;
    pickingVenueId = venueId;
    stageEl.classList.add('is-picking');
    pickText.textContent = `${t('mapPickPinHint')} ${v.name}`;
    pickBanner.hidden = false;
    map.closePopup();
  }

  function stopPickMode() {
    pickingVenueId = null;
    stageEl.classList.remove('is-picking');
    pickBanner.hidden = true;
  }

  map.on('click', async (ev) => {
    if (!pickingVenueId) return;
    const targetId = pickingVenueId;
    const v = venues.find((x) => x.id === targetId);
    const lat = Number(ev.latlng.lat.toFixed(6));
    const lng = Number(ev.latlng.lng.toFixed(6));
    stopPickMode();
    try {
      await api(`/api/venues/${encodeURIComponent(targetId)}`, {
        method: 'PATCH',
        body: { lat, lng },
      });
      if (v) {
        v.lat = lat;
        v.lng = lng;
      }
      syncMarkers();
      renderVenueList();
      toast(t('mapPinSaved'), 'ok');
      focusVenue(targetId);
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  map.on('popupopen', (e) => {
    const popupEl = e.popup.getElement();
    if (!popupEl) return;
    popupEl.querySelectorAll('[data-map-open-venue]').forEach((btn) => {
      btn.addEventListener('click', () => {
        app.openVenue(btn.dataset.mapOpenVenue, btn.dataset.mapTab || 'calendar');
      });
    });
    popupEl.querySelectorAll('[data-map-move-pin]').forEach((btn) => {
      btn.addEventListener('click', () => startPickMode(btn.dataset.mapMovePin));
    });
  });

  el.querySelectorAll('[data-map-layer]').forEach((b) => {
    b.addEventListener('click', () => applyLayer(b.dataset.mapLayer));
  });
  el.querySelector('#map-fit-all').addEventListener('click', fitAllVenues);
  el.querySelector('#map-reset-baku').addEventListener('click', () => {
    map.flyTo([center.lat, center.lng], center.zoom || 13, { duration: 0.65 });
  });
  el.querySelector('#map-pick-cancel').addEventListener('click', stopPickMode);
  el.querySelector('#map-toggle-list').addEventListener('click', () => {
    listOpen = false;
    listEl.classList.add('is-collapsed');
    reopenBtn.hidden = false;
  });
  reopenBtn.addEventListener('click', () => {
    listOpen = true;
    listEl.classList.remove('is-collapsed');
    reopenBtn.hidden = true;
  });

  syncMarkers();
  renderVenueList();

  // Ensure Leaflet computes exact viewport size after CSS grid settles
  const resizeTimer = setTimeout(() => {
    try { map.invalidateSize(); } catch { /* ignore */ }
    if (focusId && venues.some((v) => v.id === focusId && hasCoords(v))) {
      focusVenue(focusId);
    } else if (venues.some(hasCoords)) {
      fitAllVenues();
    }
  }, 80);

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape' && pickingVenueId) stopPickMode();
  };
  document.addEventListener('keydown', onKeyDown);

  app.registerCleanup(() => {
    clearTimeout(resizeTimer);
    document.removeEventListener('keydown', onKeyDown);
    try { map.remove(); } catch { /* ignore */ }
  });
}
