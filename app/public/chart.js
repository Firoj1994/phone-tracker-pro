// Price-history chart: a stepped line (a price holds until it changes), plain SVG, no dependencies.
// One series, so no legend. Hover/touch shows a crosshair + tooltip; a table view is the accessible alternative.
const NS = 'http://www.w3.org/2000/svg';
const inrFmt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
export const fmtINR = (n) => (n == null ? '—' : `₹${inrFmt.format(Math.round(n))}`);
const dateFmt = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' });
const timeFmt = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit' });
const fullFmt = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
export const fmtFull = (ts) => fullFmt.format(ts);

const el = (name, attrs = {}, ...kids) => {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
};

function niceScale(min, max, count = 4) {
  if (min === max) {
    const pad = Math.max(50, Math.abs(min) * 0.03);
    min -= pad;
    max += pad;
  }
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step * 0.001; v += step) ticks.push(Math.round(v * 100) / 100);
  return { lo, hi, ticks };
}

export function renderPriceChart(container, { points, startTs, endTs }) {
  let tip = null;
  const priced = points.filter((p) => p.price != null);

  const draw = () => {
    container.replaceChildren();
    if (!priced.length) {
      container.append(Object.assign(document.createElement('p'), { className: 'muted pad', textContent: 'No verified price has been recorded for this source yet.' }));
      return;
    }
    const W = Math.max(280, container.clientWidth || 320);
    const H = 232;
    const m = { l: 60, r: 14, t: 16, b: 26 };
    const iw = W - m.l - m.r;
    const ih = H - m.t - m.b;
    const last = priced.at(-1);
    const end = Math.max(endTs ?? last.ts, last.ts);
    let start = startTs ?? priced[0].ts;
    if (start >= end) start = end - 3_600_000;
    const pts = priced.map((p) => ({ ...p, x: Math.max(p.ts, start) }));
    const X = (t) => m.l + ((Math.min(Math.max(t, start), end) - start) / (end - start)) * iw;
    const prices = pts.map((p) => p.price);
    const { lo, hi, ticks } = niceScale(Math.min(...prices), Math.max(...prices));
    const Y = (v) => m.t + ih - ((v - lo) / (hi - lo)) * ih;

    const svg = el('svg', { class: 'chart-svg', width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img' });
    const lowest = Math.min(...prices);
    const highest = Math.max(...prices);
    svg.setAttribute(
      'aria-label',
      `Price history. Latest ${fmtINR(last.price)}, lowest ${fmtINR(lowest)}, highest ${fmtINR(highest)}, ${pts.length} recorded change${pts.length === 1 ? '' : 's'}.`,
    );

    for (const t of ticks) {
      svg.append(el('line', { class: 'grid', x1: m.l, x2: W - m.r, y1: Y(t), y2: Y(t) }));
      svg.append(el('text', { class: 'tick', x: m.l - 8, y: Y(t) + 4, 'text-anchor': 'end' }, fmtINR(t)));
    }
    svg.append(el('line', { class: 'axis', x1: m.l, x2: W - m.r, y1: m.t + ih, y2: m.t + ih }));

    // Out-of-stock periods are shaded.
    pts.forEach((p, i) => {
      if (p.inStock !== false) return;
      const x1 = X(p.x);
      const x2 = X(pts[i + 1] ? pts[i + 1].x : end);
      if (x2 > x1) svg.append(el('rect', { class: 'oos', x: x1, y: m.t, width: x2 - x1, height: ih }));
    });

    // Stepped path: hold the price until the next verified change.
    let d = `M${X(pts[0].x)},${Y(pts[0].price)}`;
    for (let i = 1; i < pts.length; i++) d += ` H${X(pts[i].x)} V${Y(pts[i].price)}`;
    d += ` H${X(end)}`;
    svg.append(el('path', { class: 'line', d }));

    pts.forEach((p, i) => {
      if (p.ts < start && i < pts.length - 1 && pts[i + 1].ts <= start) return;
      svg.append(el('circle', { class: 'dot', cx: X(p.x), cy: Y(p.price), r: i === pts.length - 1 ? 5 : 4 }));
    });
    const lastPt = pts.at(-1);
    const lx = X(lastPt.x);
    svg.append(el('text', { class: 'endlabel', x: Math.min(lx + 2, W - m.r), y: Y(lastPt.price) - 11, 'text-anchor': lx > W - 90 ? 'end' : 'start' }, fmtINR(last.price)));

    // X ticks
    const span = end - start;
    const fmt = (t) => (span <= 2 * 86400_000 ? `${dateFmt.format(t)} ${timeFmt.format(t)}` : dateFmt.format(t));
    [0, 0.5, 1].forEach((f, i) => {
      const t = start + span * f;
      svg.append(el('text', { class: 'tick', x: m.l + iw * f, y: H - 6, 'text-anchor': i === 0 ? 'start' : i === 2 ? 'end' : 'middle' }, fmt(t)));
    });

    // Hover layer
    const cross = el('line', { class: 'cross', y1: m.t, y2: m.t + ih, visibility: 'hidden' });
    const focus = el('circle', { class: 'focus', r: 5, visibility: 'hidden' });
    const hit = el('rect', { class: 'hit', x: m.l, y: m.t, width: iw, height: ih, 'pointer-events': 'all' });
    svg.append(cross, focus, hit);

    tip = document.createElement('div');
    tip.className = 'chart-tip';
    tip.hidden = true;

    const show = (clientX) => {
      const rect = svg.getBoundingClientRect();
      const px = Math.min(Math.max(clientX - rect.left, m.l), W - m.r);
      const t = start + ((px - m.l) / iw) * span;
      let p = pts[0];
      for (const q of pts) if (q.x <= t) p = q;
      cross.setAttribute('x1', px);
      cross.setAttribute('x2', px);
      cross.setAttribute('visibility', 'visible');
      focus.setAttribute('cx', px);
      focus.setAttribute('cy', Y(p.price));
      focus.setAttribute('visibility', 'visible');
      tip.replaceChildren();
      const when = document.createElement('div');
      when.className = 'tip-when';
      when.textContent = `Price from ${fullFmt.format(p.ts)}`;
      const val = document.createElement('div');
      val.className = 'tip-val';
      val.textContent = fmtINR(p.price);
      const st = document.createElement('div');
      st.className = 'tip-sub';
      st.textContent = p.inStock === true ? '✓ In stock' : p.inStock === false ? '✕ Out of stock' : 'Stock unknown';
      tip.append(when, val, st);
      tip.hidden = false;
      const tw = tip.offsetWidth;
      tip.style.left = `${Math.min(Math.max(px - tw / 2, 4), W - tw - 4)}px`;
      tip.style.top = `${Math.max(Y(p.price) - tip.offsetHeight - 14, 2)}px`;
    };
    const hide = () => {
      cross.setAttribute('visibility', 'hidden');
      focus.setAttribute('visibility', 'hidden');
      tip.hidden = true;
    };
    hit.addEventListener('pointermove', (e) => show(e.clientX));
    hit.addEventListener('pointerdown', (e) => show(e.clientX));
    hit.addEventListener('pointerleave', hide);
    hit.addEventListener('pointercancel', hide);

    container.append(svg, tip);
  };

  draw();
  let lastW = container.clientWidth;
  const ro = new ResizeObserver(() => {
    if (container.clientWidth !== lastW) {
      lastW = container.clientWidth;
      draw();
    }
  });
  ro.observe(container);
  return { destroy: () => ro.disconnect() };
}

export function renderPriceTable(container, points) {
  container.replaceChildren();
  if (!points.length) {
    container.append(Object.assign(document.createElement('p'), { className: 'muted pad', textContent: 'No verified changes recorded yet.' }));
    return;
  }
  const table = document.createElement('table');
  table.className = 'table';
  table.innerHTML = '<thead><tr><th>When</th><th>Price</th><th>Stock</th></tr></thead>';
  const body = document.createElement('tbody');
  for (const p of [...points].reverse()) {
    const tr = document.createElement('tr');
    for (const text of [fullFmt.format(p.ts), fmtINR(p.price), p.inStock === true ? '✓ In stock' : p.inStock === false ? '✕ Out of stock' : 'Unknown']) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(body);
  container.append(table);
}
