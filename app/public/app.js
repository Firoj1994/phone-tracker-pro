import { renderPriceChart, renderPriceTable, fmtINR, fmtFull } from './chart.js';

/* ============================== helpers ============================== */
const PROPS = new Set(['value', 'checked', 'disabled', 'selected']);
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (PROPS.has(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const ICONS = {
  home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01"/>',
  bell: '<path d="M6 8a6 6 0 0112 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10 21a2 2 0 004 0"/>',
  sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  warn: '<path d="M12 3l10 18H2L12 3z"/><path d="M12 10v5M12 18h.01"/>',
  minus: '<path d="M6 12h12"/>',
  pause: '<path d="M9 6v12M15 6v12"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  refresh: '<path d="M20 11a8 8 0 00-14-4M4 4v4h4"/><path d="M4 13a8 8 0 0014 4M20 20v-4h-4"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>',
  chevron: '<path d="M9 6l6 6-6 6"/>',
  down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  box: '<path d="M3 7l9-4 9 4-9 4-9-4z"/><path d="M3 7v10l9 4 9-4V7M12 11v10"/>',
  send: '<path d="M21 3L3 11l7 3 3 7 8-18z"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/>',
};
function icon(name, cls = '') {
  const s = document.createElement('span');
  s.className = `icon ${cls}`;
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[name] || ''}</svg>`;
  return s;
}

const INTERVALS = { 10: '10 seconds', 60: '1 minute', 300: '5 minutes', 600: '10 minutes', 1800: '30 minutes' };
const state = { me: null, dash: null, live: false, lastOk: null, offline: false, skew: 0, view: null, installEvent: null, es: null };
const nowTs = () => Date.now() + state.skew;

function ago(ts) {
  if (!ts) return 'never';
  const s = Math.max(0, Math.round((nowTs() - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.floor(m / 60);
  if (hr < 24) return `${hr} h ago`;
  return fmtFull(ts);
}
const timeEl = (ts, prefix = '') => h('time', { dataset: { ts: ts || '', prefix } }, ts ? prefix + ago(ts) : 'never');

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server');
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    signedOut();
    throw new ApiError(401, 'Signed out');
  }
  if (!res.ok) throw new ApiError(res.status, data?.error || `Request failed (${res.status})`);
  return data;
}

function toast(msg, kind = '') {
  const t = h('div', { class: `toast ${kind}` }, msg);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), kind === 'err' ? 6000 : 3500);
}
const fail = (e) => e.status !== 401 && toast(e.message, 'err');

/* ============================== status vocab ============================== */
const RETAILER_STATUS = {
  ok: ['ok', 'Connected', 'check'],
  degraded: ['warn', 'Having trouble — retrying', 'warn'],
  unavailable: ['crit', 'Unavailable — retrying', 'x'],
  auth_error: ['crit', 'Credentials rejected', 'x'],
  rate_limited: ['warn', 'Rate limited — waiting', 'clock'],
  not_configured: ['mute', 'Not connected', 'minus'],
  unknown: ['mute', 'Waiting for first check', 'clock'],
};
const LISTING_STATUS = {
  ok: ['ok', 'Live', 'check'],
  pending: ['mute', 'Waiting for first check', 'clock'],
  error: ['crit', 'Check failing — retrying', 'x'],
  stale: ['warn', 'Out of date', 'warn'],
  not_configured: ['mute', 'Source not connected', 'minus'],
  paused: ['mute', 'Paused', 'pause'],
};
const badge = ([kind, text, ic]) => h('span', { class: `badge ${kind}` }, icon(ic, 'sm'), text);

function stockBadge(l) {
  if (l.inStock === true) return badge(['ok', 'In stock', 'check']);
  if (l.inStock === false) return badge(['crit', 'Out of stock', 'x']);
  if (l.price != null || l.lastOkAt) return badge(['mute', 'Stock unknown', 'minus']);
  return null;
}

function listingRow(l) {
  const note =
    l.status === 'not_configured'
      ? 'This retailer has no data connection on the server, so no price is shown. See Settings → Data sources.'
      : l.status === 'error' || l.status === 'stale'
        ? `${l.error ? `${l.error}. ` : ''}${l.lastOkAt ? 'Showing the last verified data.' : 'No data has been received yet.'}`
        : null;
  return h(
    'div',
    { class: 'listing' },
    h('div', { class: 'where' }, l.retailerLabel, l.title ? h('div', { class: 'small muted' }, l.title) : null),
    h(
      'div',
      { class: 'px' },
      l.price != null
        ? [l.dropPct > 0 && l.prevPrice ? h('span', { class: 'was' }, fmtINR(l.prevPrice)) : null, fmtINR(l.price)]
        : h('span', { class: 'muted' }, '—'),
    ),
    h(
      'div',
      { class: 'meta' },
      stockBadge(l),
      l.dropPct > 0 ? h('span', { class: 'drop' }, `▼ ${l.dropPct}%`) : null,
      l.status !== 'ok' ? badge(LISTING_STATUS[l.status]) : null,
      l.targetPrice ? h('span', null, icon('target', 'sm'), ` Target ${fmtINR(l.targetPrice)}`) : null,
      l.lastOkAt ? timeEl(l.lastOkAt, 'Updated ') : h('span', null, 'No successful update yet'),
      l.lastOkAt && l.inStock === false ? h('span', null, 'price is last seen') : null,
    ),
    note ? h('div', { class: 'meta' }, note) : null,
  );
}

function bestOf(p) {
  return p.listings.find((l) => l.listingId === p.bestListingId) || null;
}

/* ============================== views ============================== */
function skeleton() {
  return [h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })];
}

function emptyPhones() {
  return h(
    'div',
    { class: 'card empty' },
    icon('list'),
    h('div', null, h('div', { class: 'title' }, 'Nothing tracked yet'), h('p', { class: 'muted' }, 'Add a phone, then attach product links from the retailers you want to watch.')),
    h('a', { class: 'btn primary', href: '#/watchlist' }, icon('plus'), 'Add your first phone'),
  );
}

function dashboardView() {
  const root = h('div', { class: 'view' });
  function build(d) {
    const out = [];
    if (state.offline) {
      out.push(h('div', { class: 'banner warn' }, icon('warn'), h('div', { class: 'grow' }, h('strong', null, 'Can’t reach the server. '), 'Showing the last data received ', timeEl(state.lastOk), '. Retrying automatically.')));
    }
    if (!d.monitoring.enabled) {
      out.push(h('div', { class: 'banner warn' }, icon('pause'), h('div', { class: 'grow' }, h('strong', null, 'Automatic monitoring is off. '), 'Prices and stock are not being checked.'), h('a', { class: 'btn', href: '#/settings' }, 'Turn on')));
    } else if (!d.monitoring.schedulerAlive) {
      out.push(h('div', { class: 'banner crit' }, icon('x'), h('div', { class: 'grow' }, h('strong', null, 'Background scheduler is not responding. '), 'Checks are not running right now.')));
    } else {
      out.push(h('div', { class: 'banner ok' }, icon('check'), h('div', { class: 'grow' }, h('strong', null, `Monitoring every ${INTERVALS[d.monitoring.intervalSec]}`), h('div', { class: 'small muted' }, 'Runs on the server, so it continues when your phone is locked. This screen refreshes every 10 seconds and instantly on new data.'))));
    }
    const s = d.summary;
    out.push(
      h(
        'div',
        { class: 'tiles' },
        [[s.phones, 'Phones monitored'], [s.inStock, 'Listings in stock'], [s.drops24h, 'Price drops (24 h)'], [s.problems, 'Sources needing attention']].map(([n, l]) =>
          h('div', { class: 'tile' }, h('div', { class: 'num' }, n), h('div', { class: 'lbl' }, l)),
        ),
      ),
    );
    const active = d.phones.filter((p) => p.selected);
    if (!d.phones.length) out.push(emptyPhones());
    else {
      out.push(h('div', { class: 'section-title' }, 'Your phones'));
      if (!active.length) out.push(h('div', { class: 'card empty' }, h('p', null, 'All phones are paused. Select one in the watchlist to monitor it.'), h('a', { class: 'btn', href: '#/watchlist' }, 'Open watchlist')));
      for (const p of active) out.push(phoneCard(p));
    }
    out.push(h('div', { class: 'section-title' }, 'Shopping platforms'));
    out.push(h('div', { class: 'card' }, d.retailers.map((r) => retailerRow(r))));
    if (d.alerts.length) {
      out.push(h('div', { class: 'section-title' }, 'Recent alerts'));
      out.push(h('div', { class: 'card' }, d.alerts.map(alertItem), h('div', { class: 'row' }, h('a', { href: '#/alerts', class: 'grow' }, 'See all alerts'), icon('chevron'))));
    }
    return out;
  }
  return {
    el: root,
    update() {
      root.replaceChildren(...(state.dash ? build(state.dash) : skeleton()));
    },
  };
}

function phoneCard(p) {
  const best = bestOf(p);
  return h(
    'a',
    { class: 'card card-link', href: `#/phone/${p.id}`, 'aria-label': `${p.name}, open details` },
    h(
      'div',
      { class: 'phone-head' },
      h('div', null, h('div', { class: 'phone-name' }, p.name), h('div', { class: 'small muted' }, `${p.listings.length} source${p.listings.length === 1 ? '' : 's'}`)),
      h(
        'div',
        { class: 'best' },
        best ? [h('div', { class: 'small muted' }, best.inStock === true ? 'Best in-stock price' : 'Lowest known price'), h('div', { class: 'price' }, fmtINR(best.price)), h('div', { class: 'small muted' }, best.retailerLabel)] : h('div', { class: 'small muted' }, 'No verified price yet'),
      ),
    ),
    p.listings.length ? p.listings.map(listingRow) : h('div', { class: 'listing' }, h('div', { class: 'meta' }, 'No sources added yet. Open this phone to add retailer links.')),
  );
}

function retailerRow(r) {
  const st = RETAILER_STATUS[r.status] || RETAILER_STATUS.unknown;
  return h(
    'div',
    { class: 'row' },
    h(
      'div',
      { class: 'grow' },
      h('div', { class: 'name' }, r.label),
      h('div', { class: 'small muted' }, r.configured ? (r.lastOkAt ? ['Last successful update ', timeEl(r.lastOkAt)] : 'No successful update yet') : `Needs setup: ${r.access}`),
      r.configured && r.lastError && r.status !== 'ok' ? h('div', { class: 'small muted' }, r.lastError) : null,
      r.backoffUntil ? h('div', { class: 'small muted' }, `Retrying automatically ${ago(r.backoffUntil).includes('ago') ? 'soon' : `at ${new Date(r.backoffUntil).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}`}`) : null,
    ),
    badge(st),
  );
}

const ALERT_ICON = { price_drop: 'down', restock: 'box', source_failure: 'warn', source_recovered: 'check' };
function tgLine(a) {
  if (a.tg_status === 'sent') return '✓ Sent to Telegram';
  if (a.tg_status === 'pending') return 'Sending to Telegram…';
  if (a.tg_status === 'failed') return `Telegram delivery failed${a.tg_error ? `: ${a.tg_error}` : ''}`;
  return `Not sent to Telegram${a.tg_error ? `: ${a.tg_error}` : ''}`;
}
function alertItem(a) {
  return h(
    'div',
    { class: `alert-item ${a.read ? '' : 'unread'}` },
    icon(ALERT_ICON[a.type] || 'bell'),
    h(
      'div',
      null,
      h('div', { class: 'name' }, a.title),
      h('div', { class: 'body' }, a.body),
      h('div', { class: 'small muted' }, timeEl(a.ts), ' · ', tgLine(a), a.url ? [' · ', h('a', { href: a.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open product')] : null),
    ),
  );
}

/* ---- watchlist ---- */
function watchlistView() {
  const root = h('div', { class: 'view' });
  const nameInput = h('input', { type: 'text', placeholder: 'e.g. Samsung Galaxy S25', maxlength: 80, 'aria-label': 'Phone model', autocomplete: 'off' });
  const form = h(
    'form',
    {
      class: 'card form',
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          const r = await api('POST', '/api/phones', { name: nameInput.value });
          nameInput.value = '';
          await refresh();
          location.hash = `#/phone/${r.id}`;
        } catch (err) {
          fail(err);
        }
      },
    },
    h('div', { class: 'field' }, h('label', null, 'Add a phone model'), h('div', { class: 'inline nowrap' }, nameInput, h('button', { class: 'btn primary', type: 'submit' }, icon('plus'), 'Add'))),
    h('p', { class: 'small muted' }, 'After adding a model you attach the product links from each retailer you want to watch.'),
  );
  const listCard = h('div', { class: 'card' });
  root.append(form, h('div', { class: 'section-title' }, 'Watchlist'), listCard);
  return {
    el: root,
    update() {
      const phones = state.dash?.phones;
      if (!phones) return listCard.replaceChildren(...skeleton());
      if (!phones.length) return listCard.replaceChildren(h('div', { class: 'empty' }, 'No phones yet. Add one above.'));
      listCard.replaceChildren(
        ...phones.map((p) => {
          const best = bestOf(p);
          return h(
            'div',
            { class: 'row' },
            h('label', { class: 'switch' }, h('input', {
              type: 'checkbox', checked: p.selected, 'aria-label': `Monitor ${p.name}`,
              onchange: async (e) => {
                try {
                  await api('PATCH', `/api/phones/${p.id}`, { selected: e.target.checked });
                  await refresh();
                } catch (err) {
                  fail(err);
                  e.target.checked = !e.target.checked;
                }
              },
            }), h('span')),
            h('a', { class: 'grow', href: `#/phone/${p.id}` }, h('div', { class: 'name' }, p.name), h('div', { class: 'small muted' }, `${p.selected ? 'Monitoring' : 'Paused'} · ${p.listings.length} source${p.listings.length === 1 ? '' : 's'}${best ? ` · from ${fmtINR(best.price)}` : ''}`)),
            h('button', {
              class: 'btn ghost icon-only danger', 'aria-label': `Remove ${p.name}`,
              onclick: async () => {
                if (!confirm(`Remove ${p.name} and all its sources and price history?`)) return;
                try {
                  await api('DELETE', `/api/phones/${p.id}`);
                  await refresh();
                  toast('Removed');
                } catch (err) {
                  fail(err);
                }
              },
            }, icon('trash')),
          );
        }),
      );
    },
  };
}

/* ---- phone detail ---- */
const RANGES = { '24h': 86400_000, '7d': 7 * 86400_000, '30d': 30 * 86400_000, '90d': 90 * 86400_000 };
function phoneView(id) {
  const root = h('div', { class: 'view' });
  const local = { sel: null, range: '30d', mode: 'chart', key: '', chart: null, points: [] };
  const head = h('div');
  const retailerSel = h('select', { 'aria-label': 'Retailer' });
  const linkInput = h('input', { type: 'text', placeholder: 'Paste product link or ID', 'aria-label': 'Product link or ID', autocomplete: 'off', autocapitalize: 'off' });
  const targetInput = h('input', { type: 'number', inputmode: 'numeric', min: 1, placeholder: 'Alert at or below ₹ (optional)', 'aria-label': 'Target price' });
  let optionsBuilt = false;
  const addForm = h(
    'form',
    {
      class: 'card form',
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          const r = await api('POST', `/api/phones/${id}/listings`, { retailer: retailerSel.value, input: linkInput.value, targetPrice: targetInput.value || null });
          linkInput.value = '';
          targetInput.value = '';
          toast(r.check.reason === 'not_configured' ? 'Added. This retailer isn’t connected on the server yet, so no price will appear.' : 'Added. The first check is running.');
          await refresh();
        } catch (err) {
          fail(err);
        }
      },
    },
    h('div', { class: 'title' }, 'Add a retailer link'),
    h('div', { class: 'field' }, h('label', null, 'Retailer'), retailerSel),
    h('div', { class: 'field' }, h('label', null, 'Product link or ID'), linkInput),
    h('div', { class: 'field' }, h('label', null, 'Target price'), targetInput),
    h('button', { class: 'btn primary', type: 'submit' }, icon('plus'), 'Add source'),
  );
  const listCard = h('div', { class: 'card' });
  const chartCard = h('div', { class: 'card' });
  const chartBox = h('div', { class: 'chart' });
  root.append(head, listCard, chartCard, addForm);

  async function loadHistory(l, force) {
    if (!l) return;
    try {
      const data = await api('GET', `/api/sources/${l.sourceId}/history?range=${local.range}`);
      const key = `${l.sourceId}|${local.range}|${local.mode}|${l.lastOkAt}|${JSON.stringify(data.points)}`;
      if (key === local.key && !force) return;
      local.key = key;
      local.points = data.points;
      drawChart(l);
    } catch (err) {
      if (err.status !== 401) chartBox.replaceChildren(h('p', { class: 'muted pad' }, `Couldn’t load history: ${err.message}`));
    }
  }
  function drawChart(l) {
    local.chart?.destroy();
    local.chart = null;
    if (local.mode === 'table') return renderPriceTable(chartBox, local.points.filter((p) => p.price != null));
    const priced = local.points.filter((p) => p.price != null);
    const endTs = l.lastOkAt || priced.at(-1)?.ts || nowTs();
    const startTs = Math.max(endTs - RANGES[local.range], priced[0]?.ts ?? 0);
    local.chart = renderPriceChart(chartBox, { points: local.points, startTs, endTs });
  }

  const self = {
    el: root,
    update() {
      const p = state.dash?.phones.find((x) => x.id === id);
      if (!state.dash) return head.replaceChildren(...skeleton());
      if (!p) {
        location.hash = '#/watchlist';
        return;
      }
      if (!optionsBuilt) {
        optionsBuilt = true;
        retailerSel.replaceChildren(...state.dash.retailers.map((r) => h('option', { value: r.id }, r.label + (r.configured ? '' : ' (not connected)'))));
      }
      head.replaceChildren(h('a', { href: '#/watchlist', class: 'small muted' }, '← Watchlist'), h('h2', { class: 'title' }, p.name), h('p', { class: 'small muted' }, p.selected ? 'Monitoring is on for this phone.' : 'Paused — turn it on in the watchlist to resume checks.'));
      if (!p.listings.length) {
        listCard.replaceChildren(h('div', { class: 'empty' }, 'No sources yet. Add a retailer link below.'));
        chartCard.replaceChildren();
        return;
      }
      if (!p.listings.some((l) => l.listingId === local.sel)) local.sel = p.bestListingId ?? p.listings[0].listingId;
      listCard.replaceChildren(
        ...p.listings.map((l) =>
          h(
            'div',
            null,
            listingRow(l),
            h(
              'div',
              { class: 'inline pad' },
              h('button', {
                class: 'btn', onclick: async () => {
                  try {
                    const r = await api('POST', `/api/listings/${l.listingId}/check`);
                    const msg = { queued: 'Check started.', already_queued: 'A check is already running.', cached: `Checked recently — next check allowed ${ago(r.retryAt).replace(' ago', '')} from now.`, not_configured: 'This source isn’t connected on the server.', backoff: 'The retailer is backing off after errors; it will retry automatically.' }[r.reason] || 'Done.';
                    toast(r.reason === 'cached' ? 'Checked recently. Automatic checks keep this up to date.' : msg);
                    if (r.queued) setTimeout(refresh, 1500);
                  } catch (err) {
                    fail(err);
                  }
                },
              }, icon('refresh'), 'Check now'),
              h('button', {
                class: 'btn', onclick: async () => {
                  const v = prompt('Alert me when the price is at or below (₹). Leave empty to clear.', l.targetPrice ?? '');
                  if (v === null) return;
                  try {
                    await api('PATCH', `/api/listings/${l.listingId}`, { targetPrice: v.trim() || null });
                    await refresh();
                  } catch (err) {
                    fail(err);
                  }
                },
              }, icon('target'), 'Target'),
              l.url ? h('a', { class: 'btn', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, icon('external'), 'Open') : null,
              h('button', {
                class: 'btn danger icon-only', 'aria-label': `Remove ${l.retailerLabel} source`, onclick: async () => {
                  if (!confirm(`Stop tracking this ${l.retailerLabel} link?`)) return;
                  try {
                    await api('DELETE', `/api/listings/${l.listingId}`);
                    await refresh();
                  } catch (err) {
                    fail(err);
                  }
                },
              }, icon('trash')),
            ),
          ),
        ),
      );
      const sel = p.listings.find((l) => l.listingId === local.sel);
      const chip = (label, pressed, fn) => h('button', { class: 'chip', 'aria-pressed': String(pressed), onclick: fn }, label);
      chartCard.replaceChildren(
        h('div', { class: 'head' }, h('div', { class: 'title' }, 'Price history'), h('div', { class: 'seg', role: 'group', 'aria-label': 'View' }, ['chart', 'table'].map((m) => h('button', { 'aria-pressed': String(local.mode === m), onclick: () => { local.mode = m; update2(); } }, m === 'chart' ? 'Chart' : 'Table')))),
        h('div', { class: 'body' },
          h('div', { class: 'chips' }, p.listings.map((l) => chip(l.retailerLabel, l.listingId === local.sel, () => { local.sel = l.listingId; local.key = ''; update2(); }))),
          h('div', { class: 'chips pad' }, Object.keys(RANGES).map((r) => chip(r, r === local.range, () => { local.range = r; local.key = ''; update2(); }))),
        ),
        chartBox,
        h('p', { class: 'small muted pad' }, 'Only verified prices are recorded, and only when the price or stock changes. ', h('span', { class: 'note-oos' }, h('span', { class: 'swatch' }), 'Shaded = out of stock')),
      );
      loadHistory(sel);
      function update2() {
        self.update();
      }
    },
    destroy() {
      local.chart?.destroy();
    },
  };
  return self;
}

/* ---- alerts ---- */
function alertsView() {
  const root = h('div', { class: 'view' });
  const listCard = h('div', { class: 'card' });
  const markBtn = h('button', { class: 'btn', onclick: async () => { await api('POST', '/api/alerts/read').catch(fail); await load(); await refresh(); } }, icon('check'), 'Mark all read');
  root.append(h('div', { class: 'inline' }, h('div', { class: 'section-title grow' }, 'Alert history'), markBtn), listCard);
  async function load() {
    try {
      const alerts = await api('GET', '/api/alerts?limit=100');
      if (!alerts.length) listCard.replaceChildren(h('div', { class: 'empty' }, icon('bell'), h('p', null, 'No alerts yet. You’ll see price drops, restocks and source problems here.')));
      else listCard.replaceChildren(...alerts.map(alertItem));
    } catch (e) {
      fail(e);
    }
  }
  return { el: root, update: load };
}

/* ---- settings ---- */
function settingsView() {
  const root = h('div', { class: 'view' });
  const sourcesCard = h('div', { class: 'card' });
  const tgBody = h('div', { class: 'body' });
  const intervalsBody = h('div');
  let pollTimer = null;

  const save = async (patch) => {
    try {
      state.me = await api('PUT', '/api/settings', patch);
      toast('Saved');
      renderIntervals();
      refresh();
    } catch (e) {
      fail(e);
    }
  };
  const toggleRow = (label, sub, key) =>
    h('div', { class: 'row' }, h('div', { class: 'grow' }, h('div', { class: 'name' }, label), sub ? h('div', { class: 'small muted' }, sub) : null),
      h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: state.me.settings[key], 'aria-label': label, onchange: (e) => save({ [key]: e.target.checked }) }), h('span')));

  function intervalNote(sec) {
    const slower = (state.dash?.retailers || []).filter((r) => r.minIntervalSec > sec);
    if (!slower.length) return 'Every connected source can be checked this often.';
    return `Sources with a slower limit are checked at their own minimum: ${slower.map((r) => `${r.label} ${r.minIntervalSec} s`).join(', ')}.`;
  }
  function renderIntervals() {
    const cur = state.me.settings.intervalSec;
    intervalsBody.replaceChildren(
      ...Object.entries(INTERVALS).map(([sec, label]) =>
        h('label', { class: 'radio-row' }, h('input', { type: 'radio', name: 'interval', checked: Number(sec) === cur, onchange: () => save({ intervalSec: Number(sec) }) }), h('div', null, h('div', { class: 'name' }, `Every ${label}`), Number(sec) === 10 ? h('div', { class: 'small muted' }, `Only where the retailer’s rate limits allow it. ${intervalNote(10)}`) : null)),
      ),
    );
  }

  function renderSources() {
    const rs = state.dash?.retailers || [];
    sourcesCard.replaceChildren(
      h('div', { class: 'head' }, h('div', { class: 'title' }, 'Data sources')),
      h('p', { class: 'small muted pad' }, 'Prices only come from the integrations below. A source that is not connected shows no data — nothing is estimated or simulated.'),
      ...rs.map((r) =>
        h('div', { class: 'row' },
          h('div', { class: 'grow' },
            h('div', { class: 'name' }, r.label),
            h('div', { class: 'small muted' }, r.access),
            r.configured ? h('div', { class: 'small muted' }, `Checks at most every ${r.minIntervalSec} s${r.supportsTenSeconds ? '' : ' (10 s not supported)'}`) : h('div', { class: 'small muted' }, 'Server needs: ', r.requires.map((k) => [h('code', { class: 'env' }, k), ' '])),
          ),
          badge(RETAILER_STATUS[r.status] || RETAILER_STATUS.unknown),
        ),
      ),
    );
  }

  function renderTelegram() {
    const tg = state.me.telegram;
    tgBody.replaceChildren();
    if (!tg.configured) {
      tgBody.append(h('p', { class: 'muted' }, 'Telegram isn’t set up on this server. The server owner must set ', h('code', { class: 'env' }, 'TELEGRAM_BOT_TOKEN'), '. Alerts still appear in this app.'));
      return;
    }
    if (tg.lastError) tgBody.append(h('div', { class: 'banner warn' }, icon('warn'), h('div', { class: 'grow small' }, `Bot connection problem: ${tg.lastError}`)));
    if (tg.linked) {
      tgBody.append(
        h('p', null, `Linked${tg.username ? ` as @${tg.username}` : ''}. Alerts are sent even when this app is closed.`),
        h('div', { class: 'inline pad' },
          h('button', { class: 'btn', onclick: async () => { try { await api('POST', '/api/telegram/test'); toast('Test message sent'); } catch (e) { fail(e); } } }, icon('send'), 'Send test'),
          h('button', { class: 'btn danger', onclick: async () => { await api('DELETE', '/api/telegram').catch(fail); await reloadMe(); } }, 'Unlink')),
      );
      return;
    }
    tgBody.append(
      h('p', { class: 'muted' }, 'Link your Telegram account to get price-drop, restock and source-problem alerts.'),
      h('div', { class: 'pad' }, h('button', {
        class: 'btn primary', onclick: async (e) => {
          try {
            const r = await api('POST', '/api/telegram/link-code');
            tgBody.replaceChildren(
              h('p', null, 'Open the bot and press Start, or send this message to it:'),
              h('div', { class: 'code', 'aria-label': 'Link code' }, r.code),
              h('p', { class: 'small muted pad' }, `Send /start ${r.code}${r.botUsername ? ` to @${r.botUsername}` : ''}. The code expires in 15 minutes.`),
              r.deepLink ? h('a', { class: 'btn primary', href: r.deepLink, target: '_blank', rel: 'noopener noreferrer' }, icon('send'), 'Open Telegram') : null,
              h('p', { class: 'small muted pad' }, 'Waiting for you to link…'),
            );
            clearInterval(pollTimer);
            pollTimer = setInterval(async () => {
              await reloadMe(false);
              if (state.me.telegram.linked) { clearInterval(pollTimer); toast('Telegram linked'); renderTelegram(); }
            }, 3000);
          } catch (err) { fail(err); }
        },
      }, icon('send'), 'Link Telegram')),
    );
  }
  async function reloadMe(rerender = true) {
    try {
      state.me = await api('GET', '/api/me');
      if (rerender) renderTelegram();
    } catch (e) { fail(e); }
  }

  const minDrop = h('input', { type: 'number', min: 0, max: 90, step: 0.5, value: state.me.settings.minDropPct, 'aria-label': 'Minimum drop percent', onchange: (e) => save({ minDropPct: Number(e.target.value) }) });
  renderIntervals();
  renderTelegram();
  root.append(
    h('div', { class: 'card' }, h('div', { class: 'head' }, h('div', { class: 'title' }, 'Automatic monitoring')), toggleRow('Monitor prices and stock', 'Runs on the server, even when this app is closed.', 'monitoringEnabled'), h('div', { class: 'section-title pad' }, 'Check interval'), intervalsBody),
    h('div', { class: 'card' }, h('div', { class: 'head' }, h('div', { class: 'title' }, 'Alerts')), toggleRow('Price drops', null, 'notifyDrop'), toggleRow('Back in stock', null, 'notifyRestock'), toggleRow('Source problems', 'When a retailer can’t be reached repeatedly.', 'notifyFailure'),
      h('div', { class: 'form' }, h('div', { class: 'field' }, h('label', null, 'Only alert for drops of at least (%)'), minDrop))),
    h('div', { class: 'card' }, h('div', { class: 'head' }, h('div', { class: 'title' }, 'Telegram')), tgBody),
    sourcesCard,
    h('div', { class: 'card' }, h('div', { class: 'head' }, h('div', { class: 'title' }, 'Account')),
      h('div', { class: 'body' }, h('p', { class: 'muted' }, state.me.email), h('div', { class: 'inline pad' },
        state.installEvent ? h('button', { class: 'btn', onclick: async () => { state.installEvent.prompt(); state.installEvent = null; } }, 'Install app') : null,
        h('button', { class: 'btn', onclick: async () => { await api('POST', '/api/auth/logout').catch(() => {}); signedOut(); } }, 'Sign out')))),
  );
  return {
    el: root,
    update() { renderSources(); renderIntervals(); },
    destroy() { clearInterval(pollTimer); },
  };
}

/* ============================== shell, router, live updates ============================== */
const NAV = [['#/', 'Dashboard', 'home'], ['#/watchlist', 'Watchlist', 'list'], ['#/alerts', 'Alerts', 'bell'], ['#/settings', 'Settings', 'sliders']];
let main, liveEl, navBadge;

function buildShell() {
  liveEl = h('div', { class: 'live', 'aria-live': 'off' });
  navBadge = h('span', { class: 'badge-count', hidden: true });
  main = h('main', { id: 'main' });
  document.getElementById('app').replaceChildren(
    h('div', { class: 'shell' },
      h('header', { class: 'topbar' }, h('h1', null, 'Phone Tracker Pro'), liveEl),
      main,
      h('nav', { class: 'nav', 'aria-label': 'Main' }, h('div', { class: 'nav-inner' }, NAV.map(([href, label, ic]) => h('a', { href, dataset: { nav: href } }, icon(ic), label, href === '#/alerts' ? navBadge : null)))),
    ),
  );
  renderLive();
}

function renderLive() {
  if (!liveEl) return;
  const kind = state.offline ? 'crit' : state.live ? 'ok' : 'warn';
  const text = state.offline ? 'Offline' : state.live ? 'Live' : 'Reconnecting';
  liveEl.replaceChildren(h('span', { class: `dot ${kind}` }), `${text} · `, timeEl(state.lastOk, 'updated '));
}
function updateNav() {
  const unread = state.dash?.unreadAlerts || 0;
  if (navBadge) {
    navBadge.hidden = !unread;
    navBadge.textContent = unread > 99 ? '99+' : unread;
  }
}

function route() {
  if (!state.me || !main) return;
  const hash = location.hash || '#/';
  state.view?.destroy?.();
  let view;
  const m = hash.match(/^#\/phone\/(\d+)$/);
  if (m) view = phoneView(Number(m[1]));
  else if (hash === '#/watchlist') view = watchlistView();
  else if (hash === '#/alerts') view = alertsView();
  else if (hash === '#/settings') view = settingsView();
  else view = dashboardView();
  state.view = view;
  main.replaceChildren(view.el);
  const active = m ? '#/watchlist' : hash;
  for (const a of document.querySelectorAll('.nav a')) {
    if (a.dataset.nav === active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  window.scrollTo(0, 0);
  view.update();
}

let refreshing = false;
let queued = false;
async function refresh() {
  if (!state.me) return;
  if (refreshing) {
    queued = true;
    return;
  }
  refreshing = true;
  try {
    const d = await api('GET', '/api/dashboard');
    state.skew = d.serverTime - Date.now();
    state.dash = d;
    state.lastOk = d.serverTime;
    state.offline = false;
  } catch (e) {
    if (e.status === 401) return;
    state.offline = true;
  } finally {
    refreshing = false;
    renderLive();
    updateNav();
    state.view?.update?.();
    if (queued) {
      queued = false;
      refresh();
    }
  }
}

let debounce = null;
const scheduleRefresh = () => {
  clearTimeout(debounce);
  debounce = setTimeout(refresh, 400);
};

function connectEvents() {
  state.es?.close();
  const es = new EventSource('/api/events');
  state.es = es;
  es.addEventListener('hello', () => { state.live = true; renderLive(); });
  es.addEventListener('update', scheduleRefresh);
  es.onerror = () => { state.live = false; renderLive(); };
}

let timers = [];
function startTimers() {
  stopTimers();
  // Dashboard auto-refresh every 10 s (pauses while the tab is hidden, catches up when it returns).
  timers.push(setInterval(() => { if (!document.hidden) refresh(); }, 10_000));
  timers.push(setInterval(() => {
    for (const t of document.querySelectorAll('time[data-ts]')) {
      const ts = Number(t.dataset.ts);
      if (ts) t.textContent = (t.dataset.prefix || '') + ago(ts);
    }
  }, 1000));
}
const stopTimers = () => { timers.forEach(clearInterval); timers = []; };
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.me) refresh(); });
window.addEventListener('hashchange', route);
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); state.installEvent = e; });

/* ============================== auth ============================== */
function signedOut() {
  state.me = null;
  state.dash = null;
  state.es?.close();
  stopTimers();
  state.view?.destroy?.();
  state.view = null;
  showAuth();
}

function showAuth(message) {
  let mode = 'login';
  const email = h('input', { type: 'email', required: true, autocomplete: 'username', autocapitalize: 'off', 'aria-label': 'Email' });
  const pass = h('input', { type: 'password', required: true, minlength: 10, autocomplete: 'current-password', 'aria-label': 'Password' });
  const err = h('p', { class: 'small', role: 'alert' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, 'Sign in');
  const toggle = h('button', { class: 'btn ghost', type: 'button' });
  const sub = h('p', { class: 'muted' });
  const paint = () => {
    submit.textContent = mode === 'login' ? 'Sign in' : 'Create account';
    toggle.textContent = mode === 'login' ? 'Need an account? Create one' : 'Have an account? Sign in';
    pass.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
    sub.textContent = mode === 'login' ? 'Sign in to see your dashboard.' : 'The first account on a new server becomes the owner. Use at least 10 characters.';
  };
  toggle.addEventListener('click', () => { mode = mode === 'login' ? 'register' : 'login'; err.textContent = ''; paint(); });
  const form = h('form', { class: 'card form', onsubmit: async (e) => {
    e.preventDefault();
    submit.disabled = true;
    err.textContent = '';
    try {
      state.me = await api('POST', mode === 'login' ? '/api/auth/login' : '/api/auth/register', { email: email.value, password: pass.value });
      startApp();
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      submit.disabled = false;
    }
  } },
    h('div', { class: 'field' }, h('label', null, 'Email'), email), h('div', { class: 'field' }, h('label', null, 'Password'), pass), err, submit, toggle);
  document.getElementById('app').replaceChildren(h('div', { class: 'auth' }, h('div', null, h('h1', null, 'Phone Tracker Pro'), sub), message ? h('p', { class: 'muted' }, message) : null, form));
  paint();
}

function startApp() {
  buildShell();
  connectEvents();
  startTimers();
  route();
  refresh();
}

async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  try {
    state.me = await api('GET', '/api/me');
  } catch {
    state.me = null;
  }
  if (state.me) startApp();
  else showAuth();
}
boot();
