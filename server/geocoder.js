// Server-side geocoder for venue addresses in Baku, Azerbaijan.
// Uses OpenStreetMap Nominatim (free, zero API key) with a short timeout.
// Gracefully returns null if offline or not found so venue creation never breaks.

export function parseCoord(raw, min, max) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const n = Number(String(raw).trim().replace(',', '.'));
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return Number(n.toFixed(6));
}

export function parseCoordPair(latRaw, lngRaw) {
  const lat = parseCoord(latRaw, -90, 90);
  const lng = parseCoord(lngRaw, -180, 180);
  if (lat === null || lng === null) return null;
  return { lat, lng };
}

// Well-known Baku district / street anchors as instant fallback if offline or Nominatim has no exact house match.
const BAKU_FALLBACK_HINTS = [
  [/низами|nizami|торгов|fountain|фонтан/i, { lat: 40.3739, lng: 49.8427 }],
  [/нефтяник|neftçilər|neftchilar|сахил|sahil|бульвар|bulvar/i, { lat: 40.3694, lng: 49.8498 }],
  [/белый\s*город|ağ\s*şəhər|white\s*city|парк\s*7|park\s*7/i, { lat: 40.3774, lng: 49.8866 }],
  [/гянджлик|gənclik|ganclik|хойск|xoyski/i, { lat: 40.4005, lng: 49.8529 }],
  [/ичери|içəri|old\s*city|старый\s*город/i, { lat: 40.3665, lng: 49.8348 }],
  [/28\s*мая|28\s*may/i, { lat: 40.3792, lng: 49.8499 }],
  [/ясамал|yasamal|эльмляр|elm|elmlər/i, { lat: 40.3752, lng: 49.8147 }],
  [/нариманов|nərimanov|narimanov/i, { lat: 40.4029, lng: 49.8706 }],
  [/хатаи|xətai|khatai/i, { lat: 40.3826, lng: 49.8719 }],
  [/сабаил|səbail|sabail/i, { lat: 40.3642, lng: 49.8327 }],
  [/бадамдар|badamdar/i, { lat: 40.3435, lng: 49.8065 }],
  [/ахмедл|əhmədli|ahmedli/i, { lat: 40.3879, lng: 49.9547 }],
  [/азадлыг|azadlıq|azadliq/i, { lat: 40.4227, lng: 49.8414 }],
  [/иншаатч|inşaatçı/i, { lat: 40.3895, lng: 49.8027 }],
  [/порт\s*баку|port\s*baku/i, { lat: 40.3765, lng: 49.8606 }],
  [/гейдар|heydər|heydar/i, { lat: 40.3977, lng: 49.8673 }],
  [/насими|nəsimi|nasimi/i, { lat: 40.3886, lng: 49.8404 }],
  [/баил|bayıl|bayil|кристалл|crystal/i, { lat: 40.3497, lng: 49.8351 }],
  [/flame|пламенн/i, { lat: 40.3596, lng: 49.8268 }],
  [/кёроглу|koroğlu|koroglu/i, { lat: 40.4209, lng: 49.9182 }],
  [/бильгя|bilgəh|bilgah/i, { lat: 40.5761, lng: 50.0442 }],
  [/мардакян|mərdəkan|mardakan/i, { lat: 40.4917, lng: 50.1436 }],
  [/сумгаит|sumqayıt|sumgayit/i, { lat: 40.5897, lng: 49.6318 }],
  [/гяндж|gəncə|ganja/i, { lat: 40.6828, lng: 46.3606 }],
];

export async function geocodeAddress(rawAddress) {
  const addr = String(rawAddress || '').trim();
  if (addr.length < 3) return null;

  // Support direct "lat, lng" pasted in address field.
  const coordMatch = addr.match(/^\s*(-?\d{1,2}\.\d+)\s*[,;\s]\s*(-?\d{1,3}\.\d+)\s*$/);
  if (coordMatch) {
    const pair = parseCoordPair(coordMatch[1], coordMatch[2]);
    if (pair) return { ...pair, source: 'coordinates', display_name: addr };
  }

  // Try live OpenStreetMap Nominatim lookup biased to Baku, Azerbaijan.
  const queryText = /баку|baku|bakı|азербайджан|azerbaijan|azərbaycan|сумгаит|sumqayıt|гяндж|gəncə/i.test(addr)
    ? addr
    : `Baku, ${addr}`;

  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=az&viewbox=49.65,40.55,50.15,40.25&q=${encodeURIComponent(queryText)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const resp = await fetch(url, {
      headers: {
        'User-Agent': 'PIKA.CRM/1.3 (Operational Venue Monitoring Map)',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (resp.ok) {
      const list = await resp.json().catch(() => []);
      if (Array.isArray(list) && list.length > 0) {
        const pair = parseCoordPair(list[0].lat, list[0].lon);
        if (pair) {
          return { ...pair, source: 'nominatim', display_name: String(list[0].display_name || addr) };
        }
      }
    }
  } catch {
    // Offline / timeout / blocked sandbox — fall through to Baku hints.
  } finally {
    clearTimeout(timer);
  }

  for (const [re, coords] of BAKU_FALLBACK_HINTS) {
    if (re.test(addr)) {
      return { ...coords, source: 'baku_hint', display_name: addr };
    }
  }
  return null;
}
