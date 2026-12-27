// Timezone-safe helpers for venue operational dates and night shifts.
// Never trust browser clock as sole source of operational date.

export const DEFAULT_TIMEZONE = 'Asia/Baku';

export function nowIso() {
  return new Date().toISOString();
}

export function isValidDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function isValidTimeStr(s) {
  if (typeof s !== 'string' || !/^\d{2}:\d{2}$/.test(s)) return false;
  const [h, m] = s.split(':').map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

export function isValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function formatDateInTz(input, tz = DEFAULT_TIMEZONE) {
  const dt = input instanceof Date ? input : new Date(input);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: isValidTimezone(tz) ? tz : DEFAULT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(dt);
}

export function formatTimeInTz(input, tz = DEFAULT_TIMEZONE) {
  const dt = input instanceof Date ? input : new Date(input);
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: isValidTimezone(tz) ? tz : DEFAULT_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return fmt.format(dt);
}

function getTzParts(utcMs, tz) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const map = {};
  for (const part of fmt.formatToParts(new Date(utcMs))) {
    map[part.type] = part.value;
  }
  const h = map.hour === '24' ? '00' : map.hour;
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(h),
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

/**
 * Convert venue-local YYYY-MM-DD + HH:mm into exact UTC ISO string.
 */
export function localDateTimeToUtcIso(dateStr, timeStr, tz = DEFAULT_TIMEZONE) {
  const zone = isValidTimezone(tz) ? tz : DEFAULT_TIMEZONE;
  if (!isValidDateStr(dateStr) || !isValidTimeStr(timeStr)) {
    throw new Error('INVALID_DATETIME');
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const targetUtcLike = Date.UTC(y, m - 1, d, hh, mm, 0);
  // Two-pass offset convergence handles DST cleanly if a non-Baku zone is ever used.
  let guess = targetUtcLike;
  for (let i = 0; i < 2; i += 1) {
    const p = getTzParts(guess, zone);
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    guess += targetUtcLike - localAsUtc;
  }
  return new Date(guess).toISOString();
}

export function addDays(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Given start local date + start time + end time, compute planned UTC start/end.
 * If endTime <= startTime, the shift crosses midnight and ends the next local day,
 * while its operational_date stays the start date (rule 31.8).
 */
export function buildShiftInterval(operationalDate, startTime, endTime, tz = DEFAULT_TIMEZONE) {
  const startIso = localDateTimeToUtcIso(operationalDate, startTime, tz);
  const crossesMidnight = endTime <= startTime;
  const endDate = crossesMidnight ? addDays(operationalDate, 1) : operationalDate;
  const endIso = localDateTimeToUtcIso(endDate, endTime, tz);
  return {
    operationalDate,
    plannedStartAt: startIso,
    plannedEndAt: endIso,
    crossesMidnight,
  };
}

export function weekRange(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay(); // 0=Sun..6=Sat
  const offsetToMon = dow === 0 ? -6 : 1 - dow;
  const from = addDays(dateStr, offsetToMon);
  const to = addDays(from, 6);
  return { from, to };
}

export function monthRange(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  const from = `${y}-${String(m).padStart(2, '0')}-01`;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const to = `${y}-${String(m).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
  return { from, to };
}

export function intervalsOverlap(startA, endA, startB, endB) {
  return Date.parse(startA) < Date.parse(endB) && Date.parse(startB) < Date.parse(endA);
}

export function todayInTz(tz = DEFAULT_TIMEZONE) {
  return formatDateInTz(new Date(), tz);
}
