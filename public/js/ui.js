import { getLocale, t } from './i18n.js';

export function esc(val) {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function brandMark() {
  return `<span class="brand-mark">PIK<span class="spade">♠</span>.CRM</span>`;
}

export function icon(name, size = 18) {
  const paths = {
    overview: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    analytics: '<path d="M3 3v18h18"/><path d="M18 17V9M13 17V5M8 17v-3"/>',
    venues: '<path d="M3 21h18M5 21V7l7-4 7 4v14M9 21v-6h6v6"/>',
    map: '<polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/>',
    pin: '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
    layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
    crosshair: '<circle cx="12" cy="12" r="10"/><line x1="22" y1="12" x2="18" y2="12"/><line x1="6" y1="12" x2="2" y2="12"/><line x1="12" y1="6" x2="12" y2="2"/><line x1="12" y1="22" x2="12" y2="18"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
    menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
    arrowRight: '<path d="M5 12h14M13 5l7 7-7 7"/>',
    arrowLeft: '<path d="M19 12H5M11 19l-7-7 7-7"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    smartphone: '<rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/>',
    history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 3"/>',
    send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
  };
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
}

export function fmtAzn(qepik) {
  if (qepik === null || qepik === undefined) return null;
  const neg = qepik < 0;
  const abs = Math.abs(Math.trunc(Number(qepik)));
  const w = Math.floor(abs / 100);
  const f = String(abs % 100).padStart(2, '0');
  const g = String(w).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${neg ? '-' : ''}${g},${f} AZN`;
}

export function fmtGrams(dg) {
  const unit = getLocale() === 'az' ? 'q' : 'г';
  const abs = Math.abs(Math.trunc(Number(dg || 0)));
  const w = Math.floor(abs / 10);
  const f = abs % 10;
  const g = String(w).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return f === 0 ? `${g} ${unit}` : `${g},${f} ${unit}`;
}

export function fmtGramsInput(dg) {
  const abs = Math.abs(Math.trunc(Number(dg || 0)));
  const w = Math.floor(abs / 10);
  const f = abs % 10;
  return f === 0 ? String(w) : `${w}.${f}`;
}

export function fmtAznInput(qepik) {
  if (qepik === null || qepik === undefined) return '';
  const abs = Math.abs(Math.trunc(Number(qepik)));
  const w = Math.floor(abs / 100);
  const f = String(abs % 100).padStart(2, '0');
  return `${w}.${f}`;
}

export function fmtTimeInTz(iso, tz = 'Asia/Baku') {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso.slice(11, 16);
  }
}

export function fmtDateTimeInTz(iso, tz = 'Asia/Baku') {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat(getLocale() === 'az' ? 'az-AZ' : 'ru-RU', {
      timeZone: tz,
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

export function addDays(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export function fmtDayLabel(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const loc = getLocale() === 'az' ? 'az-AZ' : 'ru-RU';
  return new Intl.DateTimeFormat(loc, { weekday: 'short', day: 'numeric', timeZone: 'UTC' }).format(dt);
}

export function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return ((parts[0][0] || '') + (parts[1]?.[0] || '')).toUpperCase();
}

export function getTheme() {
  try {
    return localStorage.getItem('pika_theme') === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', next === 'light' ? '#F5F3F9' : '#09070D');
  try {
    localStorage.setItem('pika_theme', next);
  } catch { /* ignore */ }
  return next;
}

export const PUBLIC_APP_URL = 'https://pika-crm-7kfg.onrender.com/';

let deferredInstallPrompt = null;
let appInstalledFlag = false;

export function captureInstallPrompt() {
  if (typeof window === 'undefined') return;
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    deferredInstallPrompt = ev;
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    appInstalledFlag = true;
  });
}

export function renderDownloadButton() {
  const title = t('dlTitle');
  return `<button type="button" class="theme-toggle-btn download-app-btn" data-open-download title="${esc(title)}" aria-label="${esc(title)}">${icon('download', 16)}</button>`;
}

const ANDROID_SVG = `<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M17.52 9.21l1.45-2.51a.45.45 0 0 0-.16-.62.45.45 0 0 0-.62.16l-1.47 2.55A9.12 9.12 0 0 0 12 7.5a9.12 9.12 0 0 0-4.72 1.29L5.81 6.24a.45.45 0 0 0-.62-.16.45.45 0 0 0-.16.62l1.45 2.51C4.3 10.42 2.81 12.63 2.5 15.2h19c-.31-2.57-1.8-4.78-3.98-5.99zM8.5 13a1 1 0 1 1 0-2 1 1 0 0 1 0 2zm7 0a1 1 0 1 1 0-2 1 1 0 0 1 0 2z"/><path d="M3 16.5h18v1.2a2.8 2.8 0 0 1-2.8 2.8H5.8A2.8 2.8 0 0 1 3 17.7v-1.2z" opacity=".35"/></svg>`;
const APPLE_SVG = `<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.36 12.66c.02 2.13 1.87 2.84 1.89 2.85-.02.05-.3 1.02-.97 2.02-.59.86-1.2 1.72-2.16 1.74-.94.02-1.25-.56-2.32-.56-1.08 0-1.42.54-2.31.58-.93.03-1.64-.94-2.23-1.8-1.22-1.76-2.15-4.96-.9-7.13.62-1.08 1.73-1.76 2.94-1.78.92-.02 1.78.62 2.34.62.56 0 1.61-.76 2.71-.65.46.02 1.76.19 2.59 1.4-.07.04-1.55.9-1.53 2.71zm-1.79-5.3c.49-.6.83-1.43.74-2.26-.71.03-1.58.47-2.09 1.07-.46.53-.86 1.38-.75 2.19.8.06 1.61-.4 2.1-1z"/></svg>`;

export function openDownloadModal() {
  const isStandalone = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches
    || Boolean(window.navigator.standalone);
  const onWrongHost = typeof window !== 'undefined' && window.location.origin !== 'https://pika-crm-7kfg.onrender.com';

  openModal(t('dlModalTitle'), `
    <div class="dl-modal-stack">
      <p class="caption" style="line-height:18px">${esc(t('dlSubtitle'))}</p>

      <div class="dl-domain-box">
        <div style="min-width:0;flex:1">
          <span class="caption">${esc(t('dlDomainLabel'))}</span>
          <a href="${esc(PUBLIC_APP_URL)}" target="_blank" rel="noopener noreferrer" class="dl-domain-url">${esc(PUBLIC_APP_URL)}</a>
        </div>
        <button type="button" class="btn secondary sm" id="dl-copy-url">${icon('copy', 14)} ${esc(t('copyPin'))}</button>
      </div>

      ${isStandalone || appInstalledFlag ? `<div class="notice" style="border-color:var(--ok-border);background:var(--ok-bg);color:var(--ok-text)">✓ ${esc(t('dlAlreadyInstalled'))}</div>` : ''}

      <div class="dl-platform-grid">
        <section class="dl-card dl-android">
          <div class="dl-card-head">
            <span class="dl-os-icon android">${ANDROID_SVG}</span>
            <div>
              <h3>Android</h3>
              <span class="caption">${esc(t('dlAndroidSub'))}</span>
            </div>
          </div>
          <button type="button" class="btn full" id="dl-android-btn">${icon('download', 16)} ${esc(t('dlAndroidBtn'))}</button>
          <p class="caption dl-hint" id="dl-android-hint">${esc(deferredInstallPrompt ? t('dlAndroidReady') : t('dlAndroidSteps'))}</p>
          ${onWrongHost ? `<a href="${esc(PUBLIC_APP_URL)}" target="_blank" rel="noopener noreferrer" class="inline-link" style="font-size:12px">${esc(t('dlOpenDomain'))}</a>` : ''}
        </section>

        <section class="dl-card dl-ios">
          <div class="dl-card-head">
            <span class="dl-os-icon ios">${APPLE_SVG}</span>
            <div>
              <h3>iOS (iPhone)</h3>
              <span class="caption">${esc(t('dlIosSub'))}</span>
            </div>
          </div>
          <a class="btn full" href="/download/pika-crm-ios.mobileconfig" download="PIKA-CRM-iOS.mobileconfig" id="dl-ios-profile">${icon('download', 16)} ${esc(t('dlIosBtn'))}</a>
          <p class="caption dl-hint">${esc(t('dlIosSteps'))}</p>
          <p class="caption dl-note">${esc(t('dlIosProfileNote'))}</p>
        </section>
      </div>
    </div>
  `, (modal) => {
    modal.querySelector('#dl-copy-url').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(PUBLIC_APP_URL);
        toast(t('copied'), 'ok');
      } catch {
        toast(PUBLIC_APP_URL, 'ok');
      }
    });

    const androidBtn = modal.querySelector('#dl-android-btn');
    const androidHint = modal.querySelector('#dl-android-hint');
    androidBtn.addEventListener('click', async () => {
      if (deferredInstallPrompt) {
        try {
          deferredInstallPrompt.prompt();
          const choice = await deferredInstallPrompt.userChoice;
          if (choice && choice.outcome === 'accepted') {
            deferredInstallPrompt = null;
            appInstalledFlag = true;
            toast(t('dlAlreadyInstalled'), 'ok');
            androidHint.textContent = t('dlAlreadyInstalled');
          }
          return;
        } catch { /* fall through to steps */ }
      }
      androidHint.innerHTML = `<strong style="color:var(--text-strong)">${esc(t('dlAndroidManualTitle'))}</strong><br>${esc(t('dlAndroidSteps'))}`;
      toast(t('dlAndroidManualToast'), 'ok');
    });
  });
}

export function renderThemeToggle() {
  const isLight = getTheme() === 'light';
  const title = isLight ? t('themeToDark') : t('themeToLight');
  return `<button type="button" class="theme-toggle-btn" data-toggle-theme title="${esc(title)}" aria-label="${esc(title)}">${icon(isLight ? 'moon' : 'sun', 16)}</button>`;
}

export function thumbMarkup(fileId, label = '', cls = '') {
  if (fileId) {
    return `<div class="thumb has-img ${cls}"><img src="/api/files/${encodeURIComponent(fileId)}" alt="${esc(label)}"></div>`;
  }
  return `<div class="thumb ${cls}">${esc(label || t('photo'))}</div>`;
}

export function toast(msg, kind = '') {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

export function openModal(title, bodyHtml, onMount) {
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="backdrop" data-modal-backdrop>
      <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="panel-head">
          <h2>${esc(title)}</h2>
          <button type="button" class="icon-close" data-close-modal aria-label="${esc(t('close'))}">${icon('close', 16)}</button>
        </div>
        <div class="modal-body">${bodyHtml}</div>
      </div>
    </div>
  `;
  const close = () => { root.innerHTML = ''; };
  root.querySelector('[data-close-modal]').addEventListener('click', close);
  root.querySelector('[data-modal-backdrop]').addEventListener('click', (e) => {
    if (e.target.hasAttribute('data-modal-backdrop')) close();
  });
  if (onMount) onMount(root.querySelector('.modal'), close);
  return close;
}

export function openDrawer(title, bodyHtml, onMount) {
  const root = document.getElementById('drawer-root');
  root.innerHTML = `
    <div class="drawer-backdrop" data-drawer-backdrop>
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="panel-head">
          <h2>${esc(title)}</h2>
          <button type="button" class="icon-close" data-close-drawer aria-label="${esc(t('close'))}">${icon('close', 16)}</button>
        </div>
        <div class="drawer-body grid-gap">${bodyHtml}</div>
      </aside>
    </div>
  `;
  const close = () => { root.innerHTML = ''; };
  root.querySelector('[data-close-drawer]').addEventListener('click', close);
  root.querySelector('[data-drawer-backdrop]').addEventListener('click', (e) => {
    if (e.target.hasAttribute('data-drawer-backdrop')) close();
  });
  if (onMount) onMount(root.querySelector('.drawer'), close);
  return close;
}
