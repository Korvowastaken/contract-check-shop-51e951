// Money in integer cents. Never use floats for amounts.
export const toCents = x => {
  if (typeof x === 'number') return Math.round(x * 100);
  const s = String(x).replace(/[$,\s]/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(`not a money amount: ${x}`);
  return Math.round(Number(s) * 100);
};
export const fromCents = c => Math.round(c) / 100;
export const fmt = c => `$${(Math.round(c) / 100).toFixed(2)}`;
/** cents × num ÷ den, rounded half up to the cent. */
export const mulDiv = (cents, num, den) => {
  if (!den) throw new Error('division by zero');
  const v = (cents * num) / den;
  return Math.sign(v) * Math.round(Math.abs(v) + 1e-9);
};
/** cents × p / 100, rounded half up. */
export const pct = (cents, p) => mulDiv(cents, p, 100);
export const max0 = c => Math.max(0, c);
