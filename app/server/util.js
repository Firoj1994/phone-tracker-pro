export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
export const formatINR = (n) => (n == null ? '—' : `₹${inr.format(Math.round(n))}`);

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
