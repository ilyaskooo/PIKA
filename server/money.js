// Integer arithmetic only — never use binary floating-point for money or grams.

export class ValidationError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
    this.status = 400;
  }
}

/**
 * Parse AZN price string/number into integer qepik (1 AZN = 100 qepik).
 * Returns null if blank/null/undefined (meaning "price not set").
 * Returns 0 for explicit "0" / "0.00" / "0,00".
 */
export function parsePriceToQepik(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().replace(/\s+/g, '').replace(',', '.');
  if (s === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) {
    throw new ValidationError('INVALID_PRICE', 'Price must be a non-negative AZN value with up to 2 decimals');
  }
  const [whole, frac = ''] = s.split('.');
  const qepik = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(qepik) || qepik < 0 || qepik > 100_000_000) {
    throw new ValidationError('INVALID_PRICE', 'Price out of allowed range');
  }
  return qepik;
}

/**
 * Parse tobacco norm in grams into integer decigrams (1 g = 10 dg, so 20 g = 200 dg).
 */
export function parseNormToDecigrams(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    throw new ValidationError('INVALID_NORM', 'Norm in grams is required');
  }
  const s = String(raw).trim().replace(/\s+/g, '').replace(',', '.');
  if (!/^\d+(\.\d)?$/.test(s)) {
    throw new ValidationError('INVALID_NORM', 'Norm must be positive grams with up to 1 decimal');
  }
  const [whole, frac = ''] = s.split('.');
  const dg = Number(whole) * 10 + Number(frac.padEnd(1, '0'));
  if (!Number.isSafeInteger(dg) || dg <= 0 || dg > 10000) {
    throw new ValidationError('INVALID_NORM', 'Norm must be greater than 0 and reasonable');
  }
  return dg;
}

export function parsePositiveInt(raw, fieldCode = 'INVALID_QTY') {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    throw new ValidationError(fieldCode, 'Quantity is required');
  }
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new ValidationError(fieldCode, 'Quantity must be a positive integer');
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 10000) {
    throw new ValidationError(fieldCode, 'Quantity must be between 1 and 10000');
  }
  return n;
}

export function parseNonNegativeInt(raw, fieldCode = 'INVALID_QTY') {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    throw new ValidationError(fieldCode, 'Value is required');
  }
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new ValidationError(fieldCode, 'Value must be a non-negative integer');
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0 || n > 100000) {
    throw new ValidationError(fieldCode, 'Value out of range');
  }
  return n;
}

export function formatAzn(qepik) {
  if (qepik === null || qepik === undefined) return null;
  const neg = qepik < 0;
  const abs = Math.abs(Math.trunc(qepik));
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${neg ? '-' : ''}${grouped},${frac} AZN`;
}

export function formatGrams(dg) {
  if (dg === null || dg === undefined) return '0 г';
  const abs = Math.abs(Math.trunc(dg));
  const whole = Math.floor(abs / 10);
  const frac = abs % 10;
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return frac === 0 ? `${grouped}` : `${grouped},${frac}`;
}
