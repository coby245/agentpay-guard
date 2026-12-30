// Shared by the policy preview and the atomic spend reservation.
export const STROOPS_PER_XLM = 10_000_000n;

export function expandPlainDecimal(value) {
  let raw;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    raw = String(value);
  } else if (typeof value === 'string') {
    raw = value.trim();
    if (!raw) return null;
  } else {
    return null;
  }
  const sci = raw.match(/^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (sci) {
    const [, whole, frac = '', expStr] = sci;
    const exp = Number(expStr);
    if (!Number.isSafeInteger(exp) || exp > 308 || exp < -whole.length - 7) return null;
    const digits = whole + frac;
    const point = whole.length + exp;
    if (point <= 0) raw = '0.' + '0'.repeat(-point) + digits;
    else if (point >= digits.length) raw = digits + '0'.repeat(point - digits.length);
    else raw = digits.slice(0, point) + '.' + digits.slice(point);
  }
  const m = raw.match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) return null;
  const frac = (m[2] || '').replace(/0+$/, '');
  if (frac.length > 7) return null;
  return BigInt(m[1]) * STROOPS_PER_XLM + BigInt(frac.padEnd(7, '0'));
}
