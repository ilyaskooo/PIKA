import { tErr } from './i18n.js';

export class ApiError extends Error {
  constructor(status, code, data = {}) {
    super(tErr(code));
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export function makeIdempotencyKey() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body && !(body instanceof ArrayBuffer) && !(body instanceof Blob) && typeof body === 'object') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const resp = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body,
    credentials: 'same-origin',
  });
  let data = null;
  try {
    data = await resp.json();
  } catch {
    data = {};
  }
  if (!resp.ok) {
    throw new ApiError(resp.status, (data && data.error) || 'GENERIC', data || {});
  }
  return data;
}

export async function uploadImage(url, file) {
  const buf = await file.arrayBuffer();
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: buf,
    credentials: 'same-origin',
  });
  let data = {};
  try { data = await resp.json(); } catch { /* ignore */ }
  if (!resp.ok) {
    throw new ApiError(resp.status, data.error || 'GENERIC', data);
  }
  return data;
}
