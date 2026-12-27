// Bring-Your-Own-Key (BYOK) AI Assistant helper.
// No hardcoded keys, no fake responses: owner enters their own API key in Settings.
// Supports OpenAI-compatible (/v1/chat/completions) and Google Gemini endpoints.

import { decryptPin, encryptPin, safeJsonParse } from './security.js';
import { nowIso } from './time.js';

export function getAiConfigRaw(db) {
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get('ai_config');
  return row ? safeJsonParse(row.value_json, null) : null;
}

export function getAiPublicStatus(db) {
  const cfg = getAiConfigRaw(db);
  if (!cfg || !cfg.api_key_enc) {
    return {
      configured: false,
      provider: cfg?.provider || 'openai',
      model: cfg?.model || 'gpt-4o-mini',
      base_url: cfg?.base_url || '',
      key_hint: null,
    };
  }
  return {
    configured: true,
    provider: cfg.provider || 'openai',
    model: cfg.model || (cfg.provider === 'gemini' ? 'gemini-2.5-flash' : 'gpt-4o-mini'),
    base_url: cfg.base_url || '',
    key_hint: cfg.key_hint || '••••',
    updated_at: cfg.updated_at || null,
  };
}

export function saveAiConfig(db, pinKey, { provider, apiKey, model, baseUrl, clearKey }) {
  const prev = getAiConfigRaw(db) || {};
  const prov = provider === 'gemini' ? 'gemini' : 'openai';
  let keyEnc = prev.api_key_enc || null;
  let keyHint = prev.key_hint || null;
  if (clearKey) {
    keyEnc = null;
    keyHint = null;
  } else if (apiKey && String(apiKey).trim().length >= 8) {
    const clean = String(apiKey).trim();
    keyEnc = encryptPin(clean, pinKey);
    keyHint = `••••${clean.slice(-4)}`;
  }
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const cleanModel = String(model || '').trim() || (prov === 'gemini' ? 'gemini-2.5-flash' : 'gpt-4o-mini');
  const next = {
    provider: prov,
    api_key_enc: keyEnc,
    key_hint: keyHint,
    model: cleanModel,
    base_url: cleanBase,
    updated_at: nowIso(),
  };
  db.prepare('INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
    .run('ai_config', JSON.stringify(next), next.updated_at);
  return getAiPublicStatus(db);
}

/**
 * Call configured LLM with scoped CRM context and extract safe, confirmable action proposals.
 * Expected JSON block (optional) in assistant reply:
 *   ```pika_actions
 *   [{"type":"send_dm","recipient_user_id":"...","recipient_name":"...","body":"..."},
 *    {"type":"send_room_message","room_key":"lpr","body":"..."},
 *    {"type":"send_analytics_snapshot","room_key":"lpr","period":"week","note":"..."}]
 *   ```
 */
export async function runAiTask({ db, pinKey, user, locale, message, crmContext }) {
  const cfg = getAiConfigRaw(db);
  if (!cfg || !cfg.api_key_enc) {
    const err = new Error('AI API key is not configured');
    err.code = 'AI_NOT_CONFIGURED';
    err.status = 400;
    throw err;
  }
  const apiKey = decryptPin(cfg.api_key_enc, pinKey);
  if (!apiKey) {
    const err = new Error('Unable to decrypt AI API key');
    err.code = 'AI_NOT_CONFIGURED';
    err.status = 400;
    throw err;
  }

  const langRule = locale === 'az' ? 'Respond in Azerbaijani (with proper ə, ğ, ı, ö, ş, ü, ç).' : 'Respond concisely in Russian.';
  const systemPrompt = [
    'You are PIKA.CRM built-in operational AI assistant.',
    langRule,
    'Use ONLY the provided CRM data (strictly scoped to the current user). Never invent numbers, salaries, warehouse stock, or POS figures.',
    'Revenue values are tariff-based operational estimates from manual logs; tobacco grams are normative estimates.',
    'If the user asks to send a DM to someone, post to a chat room, or send an analytics summary snapshot, include a single fenced block labeled pika_actions containing a JSON array of action proposals so the user can confirm with one click:',
    '```pika_actions',
    '[{"type":"send_dm","recipient_user_id":"USER_ID","recipient_name":"NAME","body":"TEXT"}]',
    '```',
    'Allowed action types: send_dm (recipient_user_id, recipient_name, body), send_room_message (room_key, body), send_analytics_snapshot (room_key, period: day|week|month, note).',
    'Never output API keys, PINs, or secrets.',
    `CURRENT USER: ${user.display_name} (${user.role})`,
    `CRM CONTEXT JSON:\n${JSON.stringify(crmContext)}`,
  ].join('\n\n');

  let rawText = '';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    if (cfg.provider === 'gemini') {
      const model = encodeURIComponent(cfg.model || 'gemini-2.5-flash');
      const base = cfg.base_url || 'https://generativelanguage.googleapis.com';
      const url = `${base}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: message }] }],
          generationConfig: { temperature: 0.25 },
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const err = new Error(json?.error?.message || `Gemini HTTP ${resp.status}`);
        err.code = 'AI_PROVIDER_ERROR';
        err.status = 502;
        throw err;
      }
      rawText = (json?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('\n').trim();
    } else {
      const base = cfg.base_url || 'https://api.openai.com/v1';
      const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: cfg.model || 'gpt-4o-mini',
          temperature: 0.25,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: message },
          ],
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const err = new Error(json?.error?.message || `AI HTTP ${resp.status}`);
        err.code = 'AI_PROVIDER_ERROR';
        err.status = 502;
        throw err;
      }
      rawText = String(json?.choices?.[0]?.message?.content || '').trim();
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      const e = new Error('AI request timed out');
      e.code = 'AI_PROVIDER_ERROR';
      e.status = 504;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }

  let reply = rawText;
  let actions = [];
  const blockMatch = rawText.match(/```pika_actions\s*([\s\S]*?)```/i);
  if (blockMatch) {
    const parsed = safeJsonParse(blockMatch[1].trim(), []);
    if (Array.isArray(parsed)) {
      actions = parsed.filter((a) => a && typeof a === 'object' && ['send_dm', 'send_room_message', 'send_analytics_snapshot'].includes(a.type)).slice(0, 5);
    }
    reply = rawText.replace(blockMatch[0], '').trim();
  }
  return { reply: reply || 'Готово.', actions };
}
