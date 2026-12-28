import { api } from './api-client.js';
import { getLocale, renderFlagSwitch, setLocale, t } from './i18n.js';
import {
  applyTheme, brandMark, captureInstallPrompt, esc, getTheme, icon, initials,
  openDownloadModal, renderDownloadButton, renderThemeToggle, thumbMarkup, toast,
} from './ui.js';
import { renderAuthScreen } from './views-auth.js';
import {
  openEmployeeDrawer, renderAnalyticsPage, renderEmployees, renderOverview,
  renderRequests, renderSettings, renderVenues,
} from './views-network.js';
import { renderChatsHub } from './views-chats.js';
import { renderMapPage } from './views-map.js';
import { renderVenueWorkspace } from './views-venue.js';

const root = document.getElementById('app');

const state = {
  authenticated: false,
  user: null,
  permissions: [],
  pendingCount: 0,
  authMode: 'landing',
  route: 'overview',
  venueId: null,
  venueTab: 'calendar',
  activeVenueName: '',
  period: { mode: 'week', date: new Date().toISOString().slice(0, 10) },
  empFilter: { q: '', date: new Date().toISOString().slice(0, 10), start_time: '18:00', end_time: '04:00' },
  reqTab: 'cancellations',
  calMode: 'month',
  calDate: null,
  calSelectedDay: null,
  hookahMode: 'operational',
  selectedShiftId: null,
  selectedPosId: null,
  selectedLogEmpId: null,
  hookahQty: 1,
  chatPeriod: 'week',
  activeChatRoom: null,
  mobileChatView: 'list',
  mapFocusVenueId: null,
  mapLayer: null,
  aiHistory: [],
  trendMetric: 'count',
  issuedPin: null,
  issuedCode: null,
};

let cleanupFns = [];
function runCleanups() {
  for (const fn of cleanupFns) {
    try { fn(); } catch { /* ignore */ }
  }
  cleanupFns = [];
}

const VALID_ROUTES = new Set(['overview', 'analytics', 'venues', 'map', 'employees', 'requests', 'chats', 'settings']);
const VALID_VENUE_TABS = new Set(['calendar', 'hookahs', 'techcards', 'analytics', 'history']);

function serializeHash() {
  if (!state.authenticated || !state.user) {
    return state.authMode && state.authMode !== 'landing' ? `#auth/${state.authMode}` : '';
  }
  if (state.route === 'venue' && state.venueId) {
    const tab = VALID_VENUE_TABS.has(state.venueTab) ? state.venueTab : 'calendar';
    return `#venue/${encodeURIComponent(state.venueId)}/${tab}`;
  }
  if (state.route === 'chats') {
    if (state.mobileChatView === 'thread' && state.activeChatRoom) {
      return `#chats/${encodeURIComponent(state.activeChatRoom)}`;
    }
    return '#chats';
  }
  const r = VALID_ROUTES.has(state.route) ? state.route : 'overview';
  return `#${r}`;
}

function syncHistory({ replace = false } = {}) {
  const target = serializeHash();
  const current = window.location.hash || '';
  if (current === target) return;
  const url = target || `${window.location.pathname}${window.location.search}`;
  try {
    if (replace) window.history.replaceState({ pika: 1 }, '', url);
    else window.history.pushState({ pika: 1 }, '', url);
  } catch { /* ignore history restrictions */ }
}

function applyHash(rawHash = window.location.hash || '') {
  const h = rawHash.replace(/^#/, '');
  if (!state.authenticated || !state.user) {
    const m = h.match(/^auth\/(login|register|claim)$/);
    state.authMode = m ? m[1] : 'landing';
    return;
  }
  const vm = h.match(/^venue\/([^/]+)(?:\/([^/]+))?$/);
  if (vm) {
    try { state.venueId = decodeURIComponent(vm[1]); } catch { state.venueId = vm[1]; }
    const tab = vm[2] && VALID_VENUE_TABS.has(vm[2]) ? vm[2] : 'calendar';
    state.route = 'venue';
    state.venueTab = tab;
    state.selectedShiftId = null;
    state.selectedLogEmpId = null;
    return;
  }
  const cm = h.match(/^chats\/(.+)$/);
  if (cm) {
    let key = cm[1];
    try { key = decodeURIComponent(cm[1]); } catch { /* keep raw */ }
    state.route = 'chats';
    state.activeChatRoom = key;
    state.mobileChatView = 'thread';
    state.venueId = null;
    state.activeVenueName = '';
    return;
  }
  if (h === 'chats') {
    state.route = 'chats';
    state.mobileChatView = 'list';
    state.venueId = null;
    state.activeVenueName = '';
    return;
  }
  if (VALID_ROUTES.has(h)) {
    state.route = h;
    state.venueId = null;
    state.activeVenueName = '';
    return;
  }
  state.route = 'overview';
  state.venueId = null;
  state.activeVenueName = '';
}

const app = {
  state,
  syncHistory,
  hasPerm(perm) {
    return state.permissions.includes(perm);
  },
  registerCleanup(fn) {
    cleanupFns.push(fn);
  },
  toggleTheme() {
    const next = getTheme() === 'light' ? 'dark' : 'light';
    applyTheme(next);
    state.mapLayer = next === 'light' ? 'osm' : 'dark';
    render();
  },
  async setLanguage(lang) {
    setLocale(lang);
    if (state.authenticated) {
      try {
        await api('/api/me/locale', { method: 'PATCH', body: { locale: lang } });
        state.user.locale = lang;
      } catch { /* ignore */ }
    }
    await render();
  },
  async refreshMe() {
    const res = await api('/api/auth/me');
    state.authenticated = Boolean(res.authenticated);
    state.user = res.user || null;
    state.permissions = res.permissions || [];
    state.pendingCount = Number(res.pending_count || 0);
    if (res.server_today) {
      if (!state.calDate) state.calDate = res.server_today;
      state.period.date = state.period.date || res.server_today;
      state.empFilter.date = res.server_today;
    }
    if (state.user && state.user.locale) {
      setLocale(state.user.locale);
    }
  },
  go(route, { replace = false } = {}) {
    if (route === 'chats') state.mobileChatView = 'list';
    state.route = route;
    state.venueId = null;
    state.activeVenueName = '';
    document.body.classList.remove('nav-open');
    syncHistory({ replace });
    render();
  },
  openVenue(venueId, tab = 'calendar', { replace = false } = {}) {
    if (tab === 'chat') {
      state.activeChatRoom = `venue:${venueId}`;
      state.mobileChatView = 'thread';
      state.route = 'chats';
      state.venueId = null;
      state.activeVenueName = '';
      document.body.classList.remove('nav-open');
      syncHistory({ replace });
      render();
      return;
    }
    state.route = 'venue';
    state.venueId = venueId;
    state.venueTab = tab;
    state.selectedShiftId = null;
    state.selectedLogEmpId = null;
    document.body.classList.remove('nav-open');
    syncHistory({ replace });
    render();
  },
  updateTopContext() {
    const ctx = document.getElementById('top-context');
    if (!ctx) return;
    if (state.route === 'venue' && state.activeVenueName) {
      ctx.innerHTML = `<span>${esc(t('navVenues'))}</span><span>/</span><strong>${esc(state.activeVenueName)}</strong>`;
    } else {
      const titles = {
        overview: t('navOverview'),
        analytics: t('navAnalytics'),
        venues: t('navVenues'),
        map: t('navMap'),
        employees: t('navEmployees'),
        requests: t('navRequests'),
        chats: t('navChats'),
        settings: t('navSettings'),
      };
      ctx.innerHTML = `<strong>${esc(titles[state.route] || t('appTitle'))}</strong>`;
    }
  },
  render,
};

function getNavItems() {
  const items = [];
  items.push({ id: 'overview', icon: 'overview', label: t('navOverview') });
  items.push({ id: 'analytics', icon: 'analytics', label: t('navAnalytics') });
  items.push({ id: 'venues', icon: 'venues', label: t('navVenues') });
  items.push({ id: 'map', icon: 'map', label: t('navMap') });
  if (app.hasPerm('employees:read_directory')) {
    items.push({ id: 'employees', icon: 'users', label: t('navEmployees') });
  }
  items.push({ id: 'requests', icon: 'inbox', label: t('navRequests'), badge: state.pendingCount });
  items.push({ id: 'chats', icon: 'chat', label: t('navChats') });
  items.push({ id: 'settings', icon: 'settings', label: t('navSettings') });
  return items;
}

function renderBottomNav() {
  const tabs = [
    { id: 'overview', icon: 'overview', label: t('navOverview') },
    { id: 'venues', icon: 'venues', label: t('navVenues') },
    { id: 'map', icon: 'map', label: t('navMap') },
    { id: 'chats', icon: 'chat', label: t('navChats') },
    { id: 'requests', icon: 'inbox', label: t('navRequests'), badge: state.pendingCount },
  ];
  return `
    <nav class="bottom-nav" aria-label="Mobile navigation">
      ${tabs.map((n) => `
        <button type="button" class="bottom-nav-btn ${(state.route === n.id || (state.route === 'venue' && n.id === 'venues')) ? 'active' : ''}" data-nav="${n.id}">
          <span class="bottom-nav-icon">
            ${icon(n.icon, 20)}
            ${n.badge > 0 ? `<span class="bottom-nav-badge">${esc(n.badge > 99 ? '99+' : n.badge)}</span>` : ''}
          </span>
          <span class="bottom-nav-label">${esc(n.label)}</span>
        </button>
      `).join('')}
    </nav>
  `;
}

function renderShell() {
  const u = state.user;
  const nav = getNavItems();
  const isFullBleed = state.route === 'chats' || state.route === 'map';
  root.innerHTML = `
    <div class="sidebar-scrim" id="sidebar-scrim"></div>
    <div class="app-shell">
      <aside class="sidebar">
        <a href="#overview" class="sidebar-brand" id="brand-home">${brandMark()}</a>
        <div class="nav-section-label">${esc(t('network'))}</div>
        <nav class="nav-list">
          ${nav.map((n) => `
            <button type="button" class="nav-btn ${(state.route === n.id || (state.route === 'venue' && n.id === 'venues')) ? 'active' : ''}" data-nav="${n.id}">
              ${icon(n.icon, 18)}
              <span>${esc(n.label)}</span>
              ${n.badge > 0 ? `<span class="nav-badge">${esc(n.badge)}</span>` : ''}
            </button>
          `).join('')}
        </nav>
        <div class="sidebar-footer">
          <button type="button" class="user-pill" id="btn-my-pill">
            ${thumbMarkup(u.photo_file_id, initials(u.display_name), 'round sm')}
            <span class="user-pill-info">
              <strong>${esc(u.display_name)}</strong>
              <small>${esc(t(`role_${u.role}`))}</small>
            </span>
          </button>
          <button type="button" class="logout-btn" id="btn-logout" title="${esc(t('logout'))}" aria-label="${esc(t('logout'))}">
            ${icon('logout', 18)}
          </button>
        </div>
      </aside>
      <div class="main-area ${isFullBleed ? 'full-bleed' : ''}">
        <header class="topbar">
          <div class="topbar-left">
            <button type="button" class="menu-toggle" id="menu-toggle" aria-label="Menu">${icon('menu', 18)}</button>
            <div class="topbar-context" id="top-context"></div>
          </div>
          <div class="topbar-right">
            ${renderDownloadButton()}
            ${renderThemeToggle()}
            ${renderFlagSwitch()}
          </div>
        </header>
        <main class="page ${state.route === 'map' ? 'map-page' : isFullBleed ? 'chats-page' : ''}" id="page-body"></main>
      </div>
      ${renderBottomNav()}
    </div>
  `;

  app.updateTopContext();

  root.querySelector('#brand-home').addEventListener('click', (e) => { e.preventDefault(); app.go('overview'); });
  root.querySelectorAll('[data-nav]').forEach((b) => {
    b.addEventListener('click', () => app.go(b.dataset.nav));
  });
  root.querySelector('#menu-toggle').addEventListener('click', () => document.body.classList.toggle('nav-open'));
  root.querySelector('#sidebar-scrim').addEventListener('click', () => document.body.classList.remove('nav-open'));
  root.querySelectorAll('[data-open-download]').forEach((b) => {
    b.addEventListener('click', () => openDownloadModal());
  });
  root.querySelectorAll('[data-toggle-theme]').forEach((b) => {
    b.addEventListener('click', () => app.toggleTheme());
  });
  root.querySelectorAll('[data-set-lang]').forEach((b) => {
    b.addEventListener('click', () => app.setLanguage(b.dataset.setLang));
  });
  root.querySelector('#btn-my-pill').addEventListener('click', () => {
    if (u.employee_id) openEmployeeDrawer(u.employee_id, app);
    else app.go('settings');
  });
  root.querySelector('#btn-logout').addEventListener('click', async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
    state.authenticated = false;
    state.user = null;
    state.permissions = [];
    state.authMode = 'landing';
    syncHistory({ replace: true });
    render();
  });
}

async function render() {
  runCleanups();
  if (!state.authenticated || !state.user) {
    renderAuthScreen(root, state, {
      onAuthSuccess: async () => {
        await app.refreshMe();
        state.route = 'overview';
        syncHistory({ replace: true });
        render();
      },
      onChangeMode: (m) => {
        state.authMode = m;
        syncHistory({ replace: m === 'registered' });
        render();
      },
      onChangeLang: (lang) => {
        setLocale(lang);
        render();
      },
      onToggleTheme: () => app.toggleTheme(),
    });
    return;
  }

  renderShell();
  const page = document.getElementById('page-body');
  try {
    if (state.route === 'overview') await renderOverview(page, app);
    else if (state.route === 'analytics') await renderAnalyticsPage(page, app);
    else if (state.route === 'venues') await renderVenues(page, app);
    else if (state.route === 'map') await renderMapPage(page, app);
    else if (state.route === 'venue') await renderVenueWorkspace(page, app);
    else if (state.route === 'employees') await renderEmployees(page, app);
    else if (state.route === 'requests') await renderRequests(page, app);
    else if (state.route === 'chats') await renderChatsHub(page, app);
    else if (state.route === 'settings') await renderSettings(page, app);
  } catch (err) {
    if (err.status === 401) {
      state.authenticated = false;
      state.user = null;
      state.authMode = 'landing';
      render();
      return;
    }
    page.innerHTML = `<div class="card empty">${esc(err.message)}</div>`;
    toast(err.message, 'err');
  }
}

window.addEventListener('popstate', () => {
  const modalRoot = document.getElementById('modal-root');
  const drawerRoot = document.getElementById('drawer-root');
  if (modalRoot) modalRoot.innerHTML = '';
  if (drawerRoot) drawerRoot.innerHTML = '';
  document.body.classList.remove('nav-open');
  applyHash(window.location.hash || '');
  render();
});

(async () => {
  applyTheme(getTheme());
  captureInstallPrompt();
  if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  }
  document.documentElement.lang = getLocale();
  try {
    await app.refreshMe();
  } catch {
    state.authenticated = false;
  }
  applyHash(window.location.hash || '');
  syncHistory({ replace: true });
  await render();
})();
