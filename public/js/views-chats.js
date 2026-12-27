import { api } from './api-client.js';
import { getLocale, t, tGroup } from './i18n.js';
import { esc, fmtAzn, fmtDateTimeInTz, fmtGrams, icon, initials, openModal, thumbMarkup, toast } from './ui.js';

function renderSnapshotCard(meta, bodyText) {
  if (!meta || !meta.totals) return `<div class="chat-body">${esc(bodyText || '')}</div>`;
  const maxCons = Math.max(1, ...(meta.by_group || []).map((g) => g.consumption_dg || 0));
  return `
    <div class="snapshot-card">
      <div class="snapshot-head">
        <span class="pill info">${esc(t('snapshotTitle'))}</span>
        <span class="caption num">${esc(meta.period?.from || '')} — ${esc(meta.period?.to || '')}</span>
      </div>
      ${bodyText ? `<p class="snapshot-note">${esc(bodyText)}</p>` : ''}
      <div class="snapshot-kpis">
        <div>
          <span class="caption">${esc(t('kpiHookahs'))}</span>
          <strong class="num">${esc(meta.totals.count)}</strong>
        </div>
        ${meta.totals.revenue_qepik !== null && meta.totals.revenue_qepik !== undefined ? `
        <div>
          <span class="caption">${esc(t('kpiRevenue'))}</span>
          <strong class="num">${esc(fmtAzn(meta.totals.revenue_qepik))}</strong>
        </div>` : ''}
        <div>
          <span class="caption">${esc(t('kpiConsumption'))}</span>
          <strong class="num">${esc(fmtGrams(meta.totals.consumption_dg))}</strong>
        </div>
        <div>
          <span class="caption">${esc(t('kpiPendingCancels'))}</span>
          <strong class="num">${esc(meta.totals.pending_cancellations || 0)}</strong>
        </div>
      </div>
      <div class="snapshot-groups">
        ${(meta.by_group || []).map((g) => {
          const pct = Math.max(g.consumption_dg > 0 ? 5 : 0, Math.round((g.consumption_dg / maxCons) * 100));
          return `
            <div class="snap-group-row">
              <span>${esc(tGroup(g.id))}</span>
              <div class="group-bar-track" style="height:8px">
                <div class="group-bar-fill" style="width:${pct}%;background:${esc(g.color_hex)}"></div>
              </div>
              <span class="num caption">${esc(g.count)} · ${esc(fmtGrams(g.consumption_dg))}</span>
            </div>
          `;
        }).join('')}
      </div>
      ${(meta.by_venue || []).length ? `
        <div class="snapshot-venues">
          ${meta.by_venue.map((v) => `
            <div class="snap-venue-row">
              <span>${esc(v.venue_name)}</span>
              <span class="num caption">${esc(v.count)} · ${esc(fmtAzn(v.revenue_qepik))}</span>
            </div>
          `).join('')}
        </div>
      ` : ''}
      <span class="caption" style="font-size:11px;color:var(--text-placeholder)">${esc(t('kpiRevenueSub'))} · ${esc(t('kpiConsumptionSub'))}</span>
    </div>
  `;
}

function renderMessageList(msgs, myUserId) {
  if (!msgs.length) return `<div class="empty">${esc(t('noMessages'))}</div>`;
  return msgs.map((m) => {
    const mine = m.sender_user_id === myUserId;
    const isSnap = m.msg_type === 'analytics_snapshot';
    return `
      <div class="chat-msg ${mine ? 'mine' : ''} ${isSnap ? 'is-snap' : ''}">
        ${thumbMarkup(m.sender_photo_id, initials(m.sender_name), 'round sm')}
        <div class="chat-bubble ${isSnap ? 'snap-bubble' : ''}">
          <div class="chat-meta">
            <strong>${esc(m.sender_name)}</strong>
            <span class="pill" style="font-size:10px;min-height:18px;padding:0 6px">${esc(t(`role_${m.sender_role}`))}</span>
            <span>${esc(fmtDateTimeInTz(m.created_at))}</span>
          </div>
          ${isSnap ? renderSnapshotCard(m.meta, m.body) : `<div class="chat-body">${esc(m.body)}</div>`}
        </div>
      </div>
    `;
  }).join('');
}

function renderAiMessages(history) {
  if (!history.length) {
    return `<div class="empty" style="max-width:460px;margin:auto;line-height:22px">${esc(t('aiPromptPlaceholder'))}</div>`;
  }
  return history.map((item, idx) => `
    <div class="chat-msg ${item.role === 'user' ? 'mine' : ''}">
      <div class="room-icon ${item.role === 'user' ? '' : 'room-scope-ai'}" style="width:32px;height:32px;border-radius:50%">
        ${icon(item.role === 'user' ? 'user' : 'analytics', 15)}
      </div>
      <div class="chat-bubble ${item.actions?.length ? 'snap-bubble' : ''}">
        <div class="chat-meta"><strong>${esc(item.role === 'user' ? t('profileTitle') : t('aiRoomTitle'))}</strong></div>
        <div class="chat-body">${esc(item.text)}</div>
        ${(item.actions || []).length ? `
          <div class="ai-actions-list">
            <span class="caption">${esc(t('aiSuggestedActions'))}</span>
            ${item.actions.map((a, aIdx) => `
              <div class="ai-action-card">
                <div class="caption">
                  <strong>${esc(a.type === 'send_dm' ? `DM → ${a.recipient_name || a.recipient_user_id}` : a.type === 'send_analytics_snapshot' ? `Snapshot → ${a.room_key} (${a.period || 'week'})` : `Chat → ${a.room_key}`)}</strong>
                </div>
                <div style="font-size:12px;color:var(--text)">${esc(a.body || a.note || '')}</div>
                <button type="button" class="btn sm ${a._done ? 'secondary' : ''}" data-ai-run="${idx}:${aIdx}" ${a._done ? 'disabled' : ''}>
                  ${esc(a._done ? t('aiActionDone') : t('aiActionConfirm'))}
                </button>
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>
    </div>
  `).join('');
}

// Full-screen messenger (zero outer page scroll, NO Day/Week/Month clutter, DMs + Venue chats + Role chats + BYOK AI!)
export async function renderChatsHub(el, app) {
  const loc = getLocale();
  const roomsRes = await api('/api/chats/rooms');
  const rooms = roomsRes.rooms || [];
  const aiStatus = roomsRes.ai || { configured: false };

  let activeKey = app.state.activeChatRoom;
  if (!activeKey) {
    activeKey = rooms[0]?.key || 'ai';
    app.state.activeChatRoom = activeKey;
  }

  // If user just started a brand new DM via modal that has 0 messages yet, synthesize its virtual entry.
  let virtualDm = null;
  if (activeKey.startsWith('dm:') && !rooms.some((r) => r.key === activeKey)) {
    const cRes = await api('/api/chats/contacts');
    const other = (cRes.contacts || []).find((c) => `dm:${c.id}` === activeKey);
    if (other) {
      virtualDm = {
        key: activeKey,
        scope: 'dm',
        other_user_id: other.id,
        photo_file_id: other.photo_file_id || null,
        title_ru: other.display_name,
        title_az: other.display_name,
        subtitle_ru: t(`role_${other.role}`),
        subtitle_az: t(`role_${other.role}`),
        last_message: null,
      };
    }
  }

  const isAiActive = activeKey === 'ai';
  const activeRoom = isAiActive
    ? { key: 'ai', scope: 'ai', title_ru: t('aiRoomTitle'), title_az: t('aiRoomTitle'), subtitle_ru: t('aiRoomSub'), subtitle_az: t('aiRoomSub') }
    : (rooms.find((r) => r.key === activeKey) || virtualDm || rooms[0]);

  if (!activeRoom) {
    el.innerHTML = `<div class="empty">${esc(t('noRooms'))}</div>`;
    return;
  }
  activeKey = activeRoom.key;
  app.state.activeChatRoom = activeKey;

  const roleRooms = rooms.filter((r) => r.scope !== 'venue' && r.scope !== 'dm');
  const venueRooms = rooms.filter((r) => r.scope === 'venue');
  const dmRooms = [...rooms.filter((r) => r.scope === 'dm'), ...(virtualDm ? [virtualDm] : [])];

  const roomTitle = (r) => loc === 'az' ? r.title_az : r.title_ru;
  const roomIcon = (r) => r.scope === 'lpr' ? 'analytics' : r.scope === 'masters' ? 'users' : r.scope === 'global' ? 'chat' : 'venues';

  const lastPreview = (r) => {
    if (!r.last_message) return loc === 'az' ? r.subtitle_az : r.subtitle_ru;
    if (r.last_message.msg_type === 'analytics_snapshot') return t('snapshotTitle');
    return `${r.last_message.sender_name.split(' ')[0]}: ${r.last_message.body}`;
  };

  const renderRoomItem = (r) => `
    <button type="button" class="room-item ${r.key === activeKey ? 'active' : ''}" data-room-key="${esc(r.key)}">
      ${(r.scope === 'venue' || r.scope === 'dm')
        ? thumbMarkup(r.photo_file_id, r.scope === 'dm' ? initials(roomTitle(r)) : t('photo'), `sm ${r.scope === 'dm' ? 'round' : ''}`)
        : `<div class="room-icon room-scope-${esc(r.scope)}">${icon(roomIcon(r), 16)}</div>`}
      <div class="room-item-copy">
        <div class="room-item-title">
          <strong>${esc(roomTitle(r))}</strong>
          ${r.message_count > 0 ? `<span class="caption num" style="flex:0 0 auto">${esc(r.message_count)}</span>` : ''}
        </div>
        <div class="room-item-sub">
          <span class="caption" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(lastPreview(r))}</span>
        </div>
      </div>
    </button>
  `;

  let msgs = [];
  if (!isAiActive) {
    const msgRes = await api(`/api/chats/rooms/${encodeURIComponent(activeKey)}/messages`);
    msgs = msgRes.messages || [];
  }

  const isMobileThread = app.state.mobileChatView === 'thread';
  el.innerHTML = `
    <div class="chats-fullscreen ${isMobileThread ? 'mobile-thread' : 'mobile-list'}">
      <aside class="rooms-pane">
        <button type="button" class="room-item ai-room-btn ${isAiActive ? 'active' : ''}" data-room-key="ai">
          <div class="room-icon room-scope-ai">${icon('analytics', 16)}</div>
          <div class="room-item-copy">
            <div class="room-item-title">
              <strong>${esc(t('aiRoomTitle'))}</strong>
              <span class="pill ${aiStatus.configured ? 'ok' : 'warn'}" style="font-size:10px;min-height:18px;padding:0 5px">${aiStatus.configured ? 'ON' : 'KEY'}</span>
            </div>
            <div class="room-item-sub"><span class="caption">${esc(t('aiRoomSub'))}</span></div>
          </div>
        </button>

        ${roleRooms.length ? `
          <div class="rooms-group-label">${esc(t('roomsGroupRoles'))}</div>
          <div class="rooms-list">${roleRooms.map(renderRoomItem).join('')}</div>
        ` : ''}

        ${venueRooms.length ? `
          <div class="rooms-group-label">${esc(t('roomsGroupVenues'))}</div>
          <div class="rooms-list">${venueRooms.map(renderRoomItem).join('')}</div>
        ` : ''}

        <div class="rooms-group-row">
          <span class="rooms-group-label" style="padding:0">${esc(t('roomsGroupDms'))}</span>
          <button type="button" class="btn secondary sm" id="btn-new-dm" style="min-height:26px;padding:0 8px;font-size:11px">${icon('plus', 12)} ${esc(t('newDm'))}</button>
        </div>
        <div class="rooms-list">${dmRooms.map(renderRoomItem).join('') || `<span class="caption" style="padding:4px 8px">${esc(t('empty'))}</span>`}</div>
      </aside>

      <section class="chat-pane">
        <div class="chat-room-head">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1">
            <button type="button" class="icon-close mobile-chat-back" id="btn-mobile-chat-back" aria-label="${esc(t('back'))}">${icon('arrowLeft', 16)}</button>
            ${isAiActive
              ? `<div class="room-icon room-scope-ai">${icon('analytics', 16)}</div>`
              : (activeRoom.scope === 'venue' || activeRoom.scope === 'dm')
                ? thumbMarkup(activeRoom.photo_file_id, activeRoom.scope === 'dm' ? initials(roomTitle(activeRoom)) : t('photo'), `sm ${activeRoom.scope === 'dm' ? 'round' : ''}`)
                : `<div class="room-icon room-scope-${esc(activeRoom.scope)}">${icon(roomIcon(activeRoom), 16)}</div>`}
            <div style="min-width:0">
              <h2 style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(roomTitle(activeRoom))}</h2>
              <p class="caption" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(loc === 'az' ? activeRoom.subtitle_az : activeRoom.subtitle_ru)}</p>
            </div>
          </div>
          <div class="head-actions">
            ${!isAiActive && activeRoom.venue_id ? `<button type="button" class="btn secondary sm" id="btn-open-room-venue">${esc(t('openVenueShort'))}</button>` : ''}
            ${!isAiActive && activeRoom.scope !== 'dm' ? `<button type="button" class="btn secondary sm" id="btn-post-snap">${icon('analytics', 14)} ${esc(t('sendSnapshot'))}</button>` : ''}
            ${!isAiActive ? `<button type="button" class="btn secondary sm" id="chat-refresh">${esc(t('refresh'))}</button>` : `<button type="button" class="btn secondary sm" id="btn-ai-settings">${icon('settings', 14)} API</button>`}
          </div>
        </div>

        ${isAiActive && !aiStatus.configured ? `
          <div class="chat-messages" style="justify-content:center;align-items:center">
            <div class="card" style="max-width:440px;text-align:center;display:grid;gap:14px">
              <div class="room-icon room-scope-ai" style="width:48px;height:48px;margin:0 auto">${icon('analytics', 22)}</div>
              <h2>${esc(t('aiRoomTitle'))}</h2>
              <p class="caption" style="line-height:20px">${esc(t('aiNotConfigured'))}</p>
              <button type="button" class="btn" id="btn-ai-setup">${esc(t('aiSetupBtn'))}</button>
            </div>
          </div>
        ` : isAiActive ? `
          <div class="chat-messages" id="chat-messages">${renderAiMessages(app.state.aiHistory || [])}</div>
          <form class="chat-compose" id="ai-form">
            <input class="input" id="ai-input" maxlength="2000" placeholder="${esc(t('aiPromptPlaceholder'))}" required>
            <button type="submit" class="btn chat-send-btn" id="ai-send-btn" aria-label="${esc(t('send'))}">${icon('send', 16)} <span class="send-label">${esc(t('send'))}</span></button>
          </form>
        ` : `
          <div class="chat-messages" id="chat-messages">${renderMessageList(msgs, app.state.user.id)}</div>
          <form class="chat-compose" id="chat-form">
            <input class="input" id="chat-input" maxlength="1500" placeholder="${esc(t('messagePlaceholder'))}" required>
            <button type="submit" class="btn chat-send-btn" aria-label="${esc(t('send'))}">${icon('send', 16)} <span class="send-label">${esc(t('send'))}</span></button>
          </form>
        `}
      </section>
    </div>
  `;

  const backBtn = el.querySelector('#btn-mobile-chat-back');
  if (backBtn) {
    backBtn.addEventListener('click', () => {
      app.state.mobileChatView = 'list';
      app.syncHistory({ replace: true });
      const wrap = el.querySelector('.chats-fullscreen');
      if (wrap) {
        wrap.classList.remove('mobile-thread');
        wrap.classList.add('mobile-list');
      }
    });
  }

  el.querySelectorAll('[data-room-key]').forEach((b) => {
    b.addEventListener('click', () => {
      app.state.activeChatRoom = b.dataset.roomKey;
      app.state.mobileChatView = 'thread';
      app.syncHistory();
      app.render();
    });
  });

  el.querySelector('#btn-new-dm').addEventListener('click', async () => {
    const cRes = await api('/api/chats/contacts');
    const contacts = cRes.contacts || [];
    openModal(t('pickColleague'), `
      <div class="grid-gap" style="gap:8px;max-height:360px;overflow-y:auto">
        ${contacts.map((c) => `
          <button type="button" class="room-item" data-pick-dm="${esc(c.id)}" style="border:1px solid var(--border-card)">
            ${thumbMarkup(c.photo_file_id, initials(c.display_name), 'round sm')}
            <div class="room-item-copy">
              <strong>${esc(c.display_name)}</strong>
              <span class="caption">${esc(t(`role_${c.role}`))}</span>
            </div>
          </button>
        `).join('') || `<p class="empty">${esc(t('empty'))}</p>`}
      </div>
    `, (modal, close) => {
      modal.querySelectorAll('[data-pick-dm]').forEach((b) => {
        b.addEventListener('click', () => {
          close();
          app.state.activeChatRoom = `dm:${b.dataset.pickDm}`;
          app.state.mobileChatView = 'thread';
          app.syncHistory();
          app.render();
        });
      });
    });
  });

  const goSettingsBtn = el.querySelector('#btn-ai-settings') || el.querySelector('#btn-ai-setup');
  if (goSettingsBtn) goSettingsBtn.addEventListener('click', () => app.go('settings'));
  const openSetup2 = el.querySelector('#btn-ai-setup');
  if (openSetup2 && openSetup2 !== goSettingsBtn) openSetup2.addEventListener('click', () => app.go('settings'));

  const box = el.querySelector('#chat-messages');
  if (box) box.scrollTop = box.scrollHeight;

  if (isAiActive) {
    const aiForm = el.querySelector('#ai-form');
    if (aiForm) {
      aiForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const input = el.querySelector('#ai-input');
        const btn = el.querySelector('#ai-send-btn');
        const prompt = input.value.trim();
        if (!prompt) return;
        app.state.aiHistory.push({ role: 'user', text: prompt });
        input.value = '';
        btn.disabled = true;
        btn.textContent = t('aiThinking');
        box.innerHTML = renderAiMessages(app.state.aiHistory);
        box.scrollTop = box.scrollHeight;
        try {
          const res = await api('/api/ai/chat', { method: 'POST', body: { message: prompt } });
          app.state.aiHistory.push({ role: 'assistant', text: res.reply, actions: res.actions || [] });
        } catch (err) {
          app.state.aiHistory.push({ role: 'assistant', text: err.message });
        }
        app.render();
      });
    }
    el.querySelectorAll('[data-ai-run]').forEach((b) => {
      b.addEventListener('click', async () => {
        const [hi, ai] = b.dataset.aiRun.split(':').map(Number);
        const act = app.state.aiHistory[hi]?.actions?.[ai];
        if (!act || act._done) return;
        b.disabled = true;
        try {
          if (act.type === 'send_dm') {
            await api(`/api/chats/rooms/${encodeURIComponent(`dm:${act.recipient_user_id}`)}/messages`, {
              method: 'POST',
              body: { body: act.body },
            });
          } else if (act.type === 'send_room_message') {
            await api(`/api/chats/rooms/${encodeURIComponent(act.room_key)}/messages`, {
              method: 'POST',
              body: { body: act.body },
            });
          } else if (act.type === 'send_analytics_snapshot') {
            await api(`/api/chats/rooms/${encodeURIComponent(act.room_key)}/snapshot`, {
              method: 'POST',
              body: { period: act.period || 'week', note: act.note || '' },
            });
          }
          act._done = true;
          toast(t('aiActionDone'), 'ok');
          app.render();
        } catch (err) {
          b.disabled = false;
          toast(err.message, 'err');
        }
      });
    });
    return;
  }

  const encKey = encodeURIComponent(activeKey);
  const refreshMessages = async () => {
    const next = await api(`/api/chats/rooms/${encKey}/messages`);
    if (box) {
      box.innerHTML = renderMessageList(next.messages, app.state.user.id);
      box.scrollTop = box.scrollHeight;
    }
  };
  const openVenueBtn = el.querySelector('#btn-open-room-venue');
  if (openVenueBtn) openVenueBtn.addEventListener('click', () => app.openVenue(activeRoom.venue_id, 'analytics'));
  el.querySelector('#chat-refresh').addEventListener('click', () => refreshMessages().catch(() => {}));
  const snapBtn = el.querySelector('#btn-post-snap');
  if (snapBtn) {
    snapBtn.addEventListener('click', async () => {
      snapBtn.disabled = true;
      try {
        const inputEl = el.querySelector('#chat-input');
        const note = inputEl.value.trim();
        await api(`/api/chats/rooms/${encKey}/snapshot`, { method: 'POST', body: { period: 'week', note } });
        if (note) inputEl.value = '';
        toast(t('snapshotSent'), 'ok');
        await refreshMessages();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        snapBtn.disabled = false;
      }
    });
  }
  el.querySelector('#chat-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const input = el.querySelector('#chat-input');
    const text = input.value.trim();
    if (!text) return;
    try {
      await api(`/api/chats/rooms/${encKey}/messages`, { method: 'POST', body: { body: text } });
      input.value = '';
      await refreshMessages();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  const timer = setInterval(() => {
    if (!document.body.contains(box)) { clearInterval(timer); return; }
    refreshMessages().catch(() => {});
  }, 6000);
  app.registerCleanup(() => clearInterval(timer));
}
