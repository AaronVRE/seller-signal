/* Seller Signal – personal door-knocking app. Vanilla JS + Leaflet. */
(() => {
'use strict';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const TIERS = [
  { min: 97, color: '#b3122e', label: 'Top 3%' },
  { min: 90, color: '#e8590c', label: 'Top 10%' },
  { min: 75, color: '#f59f00', label: 'Top 25%' },
  { min: 50, color: '#e9d44a', label: 'Above average' },
  { min: 0, color: '#8d99a6', label: 'Lower' },
];
const tier = sc => TIERS.find(t => sc >= t.min);
const STATUS = {
  spoke: { label: 'Spoke with owner', color: '#1c7ed6' },
  nothome: { label: 'Not home', color: '#868e96' },
  interested: { label: 'Interested', color: '#2b9348' },
  followup: { label: 'Follow up', color: '#7048e8' },
  dnc: { label: 'Do not contact', color: '#c92a2a' },
};
const TAGS = {
  estate: 'Estate / executor', needs_work: 'Needs work / as-is', renovated: 'Renovated', newbuild: 'New build',
  tenant: 'Tenant-occupied', develop: 'Development / land value', suite: 'Has a suite',
};
const TAG_FILTERS = ['estate', 'needs_work', 'tenant', 'develop'];
const STATUS_LETTER = { C: 'Sold', E: 'Expired', T: 'Terminated', X: 'Cancel-protected' };

let DATA = [], META = {}, BYID = new Map(), MEANP = 0.03;
let LOG = {};
let map, layer, selRing, meMarker, me = null;
let current = null;
const F = { minScore: 0, areas: new Set(), tags: new Set(), fail: false, hide: false, dnc: true };

/* ------------------------------------------------------------ helpers */
const day2date = d => new Date(d * 86400000);
const fmtDate = d => day2date(d).toLocaleDateString('en-CA', { year: 'numeric', month: 'short', day: 'numeric' });
const money = n => n == null ? '–' : '$' + Math.round(n).toLocaleString('en-CA');
const money10k = n => n == null ? '–' : '$' + (Math.round(n / 10000) * 10000).toLocaleString('en-CA');
const todayStr = () => new Date().toLocaleDateString('en-CA');
const todayDay = () => Math.floor(Date.now() / 86400000);
function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => t.hidden = true, ms);
}
function dist(a, b, c, d) { // metres
  const R = 6371000, r = Math.PI / 180, dLa = (c - a) * r, dLo = (d - b) * r;
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
const relChance = p => p.p / MEANP;

/* ------------------------------------------------------------ persistence */
function loadLog() { try { LOG = JSON.parse(localStorage.getItem('ss_log_v1') || '{}'); } catch { LOG = {}; } }
function saveLog() { localStorage.setItem('ss_log_v1', JSON.stringify(LOG)); updateBadge(); }
function idb(op) {
  return new Promise((res, rej) => {
    const rq = indexedDB.open('seller-signal', 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore('kv');
    rq.onsuccess = () => op(rq.result.transaction('kv', 'readwrite').objectStore('kv'), res, rej);
    rq.onerror = () => rej(rq.error);
  });
}
const idbGet = k => idb((s, res) => { const r = s.get(k); r.onsuccess = () => res(r.result); r.onerror = () => res(null); });
const idbSet = (k, v) => idb((s, res) => { const r = s.put(v, k); r.onsuccess = () => res(true); r.onerror = () => res(false); });

/* ------------------------------------------------------------ data loading */
async function gunzipJson(buf) {
  const ds = new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip')));
  return JSON.parse(await ds.text());
}
async function decrypt(buf, pass) {
  const u = new Uint8Array(buf), salt = u.slice(0, 16), iv = u.slice(16, 28), ct = u.slice(28);
  const km = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 250000, hash: 'SHA-256' }, km,
    { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  return await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
}
async function loadData() {
  // 1) plain file (local development only – never published)
  try {
    const r = await fetch('data/properties.json', { cache: 'no-cache' });
    if (r.ok && (r.headers.get('content-type') || '').includes('json')) return await r.json();
  } catch { }
  // 2) copy already unlocked on this phone
  const cached = await idbGet('data');
  if (cached) {
    fetch('data/version.json', { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).then(v => {
      if (v && v.built && v.built !== cached.meta.built) toast('New data is available – open More ▸ Reload to update', 5000);
    }).catch(() => { });
    return cached;
  }
  // 3) encrypted file from the server
  $('#loadmsg').textContent = 'Downloading data…';
  const r = await fetch('data/properties.enc');
  if (!r.ok) throw new Error('Data file not found');
  const enc = await r.arrayBuffer();
  $('#loadmsg').textContent = '';
  $('#unlock').hidden = false;
  return await new Promise(resolve => {
    const go = async () => {
      $('#passerr').textContent = '';
      try {
        $('#passgo').disabled = true;
        const plain = await decrypt(enc, $('#pass').value);
        const json = await gunzipJson(plain);
        await idbSet('data', json);
        resolve(json);
      } catch { $('#passerr').textContent = 'That passphrase didn’t work.'; $('#passgo').disabled = false; }
    };
    $('#passgo').onclick = go;
    $('#pass').onkeydown = e => { if (e.key === 'Enter') go(); };
  });
}

/* ------------------------------------------------------------ filters */
let FOCUS = null; // {k, name} when a single street is being worked
const skey = p => p.ar + '|' + p.id.slice(p.id.indexOf(' ') + 1);
function passes(p) {
  if (FOCUS && skey(p) !== FOCUS.k) return false;
  if (p.sc < F.minScore) return false;
  if (F.areas.size && !F.areas.has(p.ar)) return false;
  if (F.tags.size && !p.tg.some(t => F.tags.has(t))) return false;
  if (F.fail) {
    if (!p.lf) return false;
    if ((todayDay() - p.lf[1]) > 730) return false;
  }
  const l = LOG[p.id];
  if (F.hide && l && l.status) return false;
  if (F.dnc && l && l.status === 'dnc') return false;
  return true;
}
function filterCount() { return (F.minScore > 0) + (F.areas.size > 0) + (F.tags.size > 0) + F.fail + F.hide; }
function refreshFilterBadge() {
  const n = filterCount(); const b = $('#filtercount'); b.hidden = !n; b.textContent = n;
}

/* ------------------------------------------------------------ map */
function initMap() {
  map = L.map('map', { zoomControl: false, preferCanvas: true, tap: true }).setView([49.2467, -123.0700], 13);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© OpenStreetMap contributors'
  }).addTo(map);
  L.control.zoom({ position: 'topright' }).addTo(map);
  layer = L.layerGroup().addTo(map);
  selRing = L.circleMarker([0, 0], { radius: 15, color: '#14202b', weight: 3, fill: false, opacity: 0 }).addTo(map);
  map.on('moveend zoomend', redraw);
  map.on('click', () => { closeSheet(); $('#suggest').hidden = true; });
}
function ringColor(p) { const l = LOG[p.id]; return l && l.status ? STATUS[l.status].color : null; }
function redraw() {
  layer.clearLayers();
  const z = map.getZoom(), b = map.getBounds().pad(0.05);
  const cap = z >= 17 ? 4000 : z >= 16 ? 2500 : z >= 15 ? 1500 : z >= 14 ? 800 : 350;
  const cand = [];
  for (const p of DATA) {
    if (p.la == null || !b.contains([p.la, p.lo]) || !passes(p)) continue;
    cand.push(p);
  }
  cand.sort((a, c) => c.sc - a.sc);
  const shown = cand.slice(0, cap);
  const r = z >= 17 ? 10 : z >= 16 ? 8 : z >= 15 ? 6 : z >= 14 ? 5 : 4;
  for (const p of shown) {
    const ring = ringColor(p);
    const m = L.circleMarker([p.la, p.lo], {
      radius: ring ? r + 1 : r, fillColor: tier(p.sc).color, fillOpacity: .92,
      color: ring || '#fff', weight: ring ? 3 : 1,
    });
    m.on('click', e => { L.DomEvent.stopPropagation(e); openProp(p.id, false); });
    m.addTo(layer);
  }
  const note = $('#mapnote');
  note.onclick = null; note.style.cursor = '';
  if (FOCUS) {
    note.textContent = `Only ${FOCUS.name} (${cand.length} homes) – tap here to show everything`;
    note.hidden = false; note.style.cursor = 'pointer';
    note.onclick = () => { FOCUS = null; redraw(); };
  } else if (cand.length > shown.length) {
    note.textContent = `Showing the top ${shown.length} of ${cand.length} here – zoom in to see more`;
    note.hidden = false;
  } else note.hidden = true;
  if (current) positionRing(BYID.get(current));
  if ($('#tab-list').classList.contains('active')) renderList();
}
function positionRing(p) {
  if (p && p.la != null) selRing.setLatLng([p.la, p.lo]).setStyle({ opacity: 1 }); else selRing.setStyle({ opacity: 0 });
}
function locate() {
  if (!navigator.geolocation) return toast('Location isn’t available on this device');
  toast('Finding you…');
  navigator.geolocation.getCurrentPosition(pos => {
    me = { la: pos.coords.latitude, lo: pos.coords.longitude };
    if (meMarker) meMarker.remove();
    meMarker = L.circleMarker([me.la, me.lo], { radius: 8, color: '#fff', weight: 3, fillColor: '#1c7ed6', fillOpacity: 1 }).addTo(map);
    map.setView([me.la, me.lo], 17);
    if ($('#tab-list').classList.contains('active')) renderList();
  }, () => toast('Couldn’t get your location – check Settings ▸ Safari ▸ Location'), { enableHighAccuracy: true, timeout: 12000 });
}

/* ------------------------------------------------------------ property sheet */
function openProp(id, pan = true) {
  const p = BYID.get(id); if (!p) return;
  current = id;
  if (pan && p.la != null) { showTab('map', true); map.setView([p.la, p.lo], Math.max(map.getZoom(), 17)); }
  positionRing(p);
  renderSheet(p);
  $('#sheet').hidden = false; $('#sheet').scrollTop = 0;
}
function closeSheet() { $('#sheet').hidden = true; current = null; selRing.setStyle({ opacity: 0 }); }

function renderSheet(p) {
  const t = tier(p.sc), l = LOG[p.id] || {};
  const rel = relChance(p);
  const facts = [];
  if (p.bd != null) facts.push(['Beds / baths', `${p.bd} / ${p.ba ?? '–'}`]);
  if (p.sf) facts.push(['Living area', p.sf.toLocaleString() + ' sq ft']);
  if (p.lot) facts.push(['Lot', p.lot.toLocaleString() + ' sq ft']);
  if (p.yb) facts.push(['Built', '~' + p.yb]);
  if (p.z) facts.push(['Zoning', esc(p.z)]);
  facts.push(['Area', esc(p.ar)]);
  if (p.ls) facts.push(['Last sold', `${money(p.ls[1])}<br><small style="text-transform:none">${fmtDate(p.ls[0])}</small>`]);
  else facts.push(['Last sold', 'Before 2005']);
  if (p.est) facts.push(['Est. value now', `${money10k(p.est)}<br><small style="text-transform:none">${p.eb === 'sale' ? 'last sale ± area trend' : 'rough, from area lot values'}</small>`]);
  const hist = p.h.map(h => {
    const [s, ld, end, price] = h;
    const what = STATUS_LETTER[s] || s;
    return `<div><b>${what}</b> · listed ${fmtDate(ld)}${s === 'C' ? `, closed ${fmtDate(end)}` : ''}${price ? ' · ' + money(price) : ''}</div>`;
  }).join('');
  const sbtn = Object.entries(STATUS).map(([k, v]) =>
    `<button data-st="${k}" class="${l.status === k ? 'on' : ''}" style="${l.status === k ? `background:${v.color};border-color:${v.color}` : ''}">${v.label}</button>`).join('');
  $('#sheetbody').innerHTML = `
    <h3 class="addr">${esc(p.a)}</h3>
    <div class="muted">${esc(p.ar)}${p.now ? ' · <b>currently listed</b>' : ''}</div>
    <div class="scorebar">
      <div class="badge" style="background:${t.color}">${p.sc}</div>
      <div><b>${t.label}</b> of East Van detached homes<br><span class="muted">≈ ${rel.toFixed(1)}× the average chance of selling in the next 12 months</span></div>
    </div>
    <ul class="why">${p.why.map(w => `<li>${esc(w)}</li>`).join('')}</ul>
    <div>${p.tg.map(x => `<span class="tag">${TAGS[x] || x}</span>`).join('')}</div>
    <div class="facts">${facts.map(f => `<div><small>${f[0]}</small>${f[1]}</div>`).join('')}</div>
    ${p.rm ? `<div class="remark">“${esc(p.rm)}${p.rm.length >= 150 ? '…' : ''}”<br><small class="muted">from the last listing’s public remarks</small></div>` : ''}
    <div class="sec">Listing history</div>
    <div class="hist">${hist || '<div class="muted">No listings on record.</div>'}</div>

    <div class="sec">At the door</div>
    <div class="stbtns" id="stbtns">${sbtn}</div>
    <div class="grid2">
      <input type="text" id="c-first" placeholder="First name" value="${esc(l.first || '')}">
      <input type="text" id="c-last" placeholder="Last name" value="${esc(l.last || '')}">
      <input type="tel" id="c-phone" placeholder="Phone" value="${esc(l.phone || '')}">
      <input type="email" id="c-email" placeholder="Email" value="${esc(l.email || '')}">
    </div>
    <textarea id="c-note" placeholder="Notes (tap the mic on your keyboard to dictate)">${esc(l.note || '')}</textarea>
    <div class="sec" style="margin-top:12px">Follow up on</div>
    <input type="date" id="c-fu" value="${esc(l.fu || '')}">
    <div class="quick">${[['1 wk', 7], ['1 mo', 30], ['3 mo', 90], ['6 mo', 182], ['1 yr', 365]].map(([n, d]) => `<button data-add="${d}">+${n}</button>`).join('')}<button data-add="0">Clear</button></div>
    <button class="btn" id="c-copy">Copy details for my CRM</button>
    ${l.updated ? `<p class="muted" style="font-size:12px">Last updated ${new Date(l.updated).toLocaleString('en-CA')}</p>` : ''}
  `;
  // wiring
  const save = () => {
    const rec = LOG[p.id] || (LOG[p.id] = {});
    rec.first = $('#c-first').value.trim(); rec.last = $('#c-last').value.trim();
    rec.phone = $('#c-phone').value.trim(); rec.email = $('#c-email').value.trim();
    rec.note = $('#c-note').value; rec.fu = $('#c-fu').value;
    rec.updated = new Date().toISOString();
    const empty = !rec.status && !rec.first && !rec.last && !rec.phone && !rec.email && !rec.note && !rec.fu;
    if (empty) delete LOG[p.id];
    saveLog(); redraw();
  };
  $$('#sheetbody input, #sheetbody textarea').forEach(el => el.addEventListener('input', () => { clearTimeout(save._t); save._t = setTimeout(save, 500); }));
  $$('#stbtns button').forEach(b => b.onclick = () => {
    const rec = LOG[p.id] || (LOG[p.id] = {});
    const k = b.dataset.st;
    rec.status = rec.status === k ? '' : k;
    rec.events = rec.events || []; if (rec.status) rec.events.push({ t: new Date().toISOString(), s: rec.status });
    if (rec.status === 'followup' && !$('#c-fu').value) { // default follow-up in a month
      const d = new Date(); d.setDate(d.getDate() + 30); $('#c-fu').value = d.toLocaleDateString('en-CA');
    }
    save(); renderSheet(p);
    if (rec.status) toast('Saved: ' + STATUS[rec.status].label);
  });
  $$('.quick button').forEach(b => b.onclick = () => {
    const n = +b.dataset.add;
    if (!n) $('#c-fu').value = ''; else { const d = new Date(); d.setDate(d.getDate() + n); $('#c-fu').value = d.toLocaleDateString('en-CA'); }
    save();
  });
  $('#c-copy').onclick = async () => {
    const r = LOG[p.id] || {};
    const txt = [`Property: ${p.a}, Vancouver`, `Name: ${[r.first, r.last].filter(Boolean).join(' ')}`, `Phone: ${r.phone || ''}`,
      `Email: ${r.email || ''}`, `Status: ${r.status ? STATUS[r.status].label : ''}`, `Follow-up: ${r.fu || ''}`, `Notes: ${r.note || ''}`].join('\n');
    try { await navigator.clipboard.writeText(txt); toast('Copied – paste it into Lofty'); } catch { prompt('Copy this:', txt); }
  };
}

/* ------------------------------------------------------------ lists */
function rowHtml(p, extra = '') {
  const t = tier(p.sc), l = LOG[p.id];
  const st = l && l.status ? `<span class="pill" style="background:${STATUS[l.status].color}">${STATUS[l.status].label}</span>` : '';
  return `<div class="row" data-id="${esc(p.id)}"><div class="badge" style="background:${t.color}">${p.sc}</div>
    <div class="main"><div class="addr">${esc(p.a)}</div><div class="sub">${st}${esc(p.why[0] || '')}</div>${extra}</div></div>`;
}
function bindRows(root) { $$('.row', root).forEach(r => r.onclick = () => openProp(r.dataset.id)); }
let listMode = 'view';
/* ---- best streets ---- */
let streetSort = 'top', STREETS = null;
const SFX = { AV: 'Ave', ST: 'St', DR: 'Dr', CRES: 'Cres', PL: 'Pl', RD: 'Rd', BLVD: 'Blvd', CRT: 'Ct', LN: 'Ln', HWY: 'Hwy', TERR: 'Terr', DIV: 'Div', CL: 'Cl', WK: 'Walk', PKY: 'Pky', CIR: 'Cir', SQ: 'Sq' };
function prettyStreet(s) {
  return s.split(' ').map((w, i) => {
    if (i > 0 && SFX[w]) return SFX[w];
    if (/^\d+(ST|ND|RD|TH)$/.test(w)) return w.toLowerCase();
    if (['E', 'W', 'N', 'S', 'NE', 'NW', 'SE', 'SW'].includes(w)) return w;
    return w[0] + w.slice(1).toLowerCase();
  }).join(' ');
}
function buildStreets() {
  const m = new Map();
  for (const p of DATA) {
    if (p.la == null) continue;
    const s = p.id.slice(p.id.indexOf(' ') + 1), k = p.ar + '|' + s;
    let g = m.get(k);
    if (!g) { g = { k, ar: p.ar, name: prettyStreet(s), n: 0, top: 0, fail: 0, sum: 0, la0: 90, la1: -90, lo0: 180, lo1: -180 }; m.set(k, g); }
    g.n++; if (p.sc >= 90) g.top++;
    if (p.lf && (todayDay() - p.lf[1]) <= 730) g.fail++;
    g.sum += p.p;
    g.la0 = Math.min(g.la0, p.la); g.la1 = Math.max(g.la1, p.la); g.lo0 = Math.min(g.lo0, p.lo); g.lo1 = Math.max(g.lo1, p.lo);
  }
  STREETS = [...m.values()].map(g => { g.avg = g.sum / g.n / MEANP; return g; });
}
function renderStreets() {
  if (!STREETS) buildStreets();
  let arr = STREETS.filter(g => (!F.areas.size || F.areas.has(g.ar)) && g.n >= (streetSort === 'avg' ? 25 : 15));
  arr.sort(streetSort === 'avg' ? (a, b) => b.avg - a.avg : (a, b) => b.top - a.top || b.avg - a.avg);
  const shown = arr.slice(0, 40);
  $('#listrows').innerHTML = `<div class="chips" style="margin:6px 2px">
      <button class="chip ${streetSort === 'top' ? 'on' : ''}" data-ss="top">Most top prospects</button>
      <button class="chip ${streetSort === 'avg' ? 'on' : ''}" data-ss="avg">Highest average</button></div>
    <p class="muted" style="margin:2px 4px 6px;font-size:13px">${streetSort === 'top' ? 'Streets with the most homes in the top 10% of scores.' : 'Streets (25+ homes) where the average home scores highest. Smaller samples – treat as a hint.'} Tap one to zoom the map to it.</p>` +
    (shown.map(g => `<div class="row" data-street="${esc(g.k)}"><div class="badge" style="background:${streetSort === 'top' ? '#b3122e' : '#e8590c'}">${streetSort === 'top' ? g.top : g.avg.toFixed(1) + '×'}</div>
      <div class="main"><div class="addr">${esc(g.name)} <span class="muted" style="font-weight:400">· ${esc(g.ar)}</span></div>
      <div class="sub" style="white-space:normal">${g.n} homes · ${g.top} top-10% · ${g.fail} recent failed listing${g.fail === 1 ? '' : 's'} · avg ${g.avg.toFixed(2)}×</div></div></div>`).join('') || '<div class="empty">No streets match your area filter.</div>');
  $$('#listrows [data-ss]').forEach(b => b.onclick = () => { streetSort = b.dataset.ss; renderStreets(); });
  $$('#listrows [data-street]').forEach(r => r.onclick = () => {
    const g = STREETS.find(x => x.k === r.dataset.street); if (!g) return;
    showTab('map'); closeSheet();
    FOCUS = { k: g.k, name: g.name + ' (' + g.ar + ')' };
    setTimeout(() => map.fitBounds([[g.la0, g.lo0], [g.la1, g.lo1]], { padding: [30, 30], maxZoom: 17 }), 80);
  });
}
function renderList() {
  if (listMode === 'streets') { renderStreets(); updateDayStats(); return; }
  let items, label = '';
  if (listMode === 'view') {
    const b = map.getBounds();
    items = DATA.filter(p => p.la != null && b.contains([p.la, p.lo]) && passes(p));
  } else if (listMode === 'gps') {
    if (!me) { $('#listrows').innerHTML = '<div class="empty">Tap ◎ on the map first so I know where you are.</div>'; return; }
    items = DATA.filter(p => p.la != null && dist(me.la, me.lo, p.la, p.lo) < 600 && passes(p));
  } else items = DATA.filter(passes);
  items.sort((a, b) => b.sc - a.sc);
  const total = items.length; items = items.slice(0, 60);
  $('#listrows').innerHTML = items.length ?
    items.map(p => rowHtml(p)).join('') + (total > 60 ? `<div class="empty">Showing top 60 of ${total}</div>` : '') :
    '<div class="empty">Nothing matches your filters here.</div>';
  bindRows($('#listrows'));
  updateDayStats();
}
function updateDayStats() {
  const t0 = todayStr();
  let doors = 0, talked = 0, hot = 0;
  for (const l of Object.values(LOG)) for (const e of (l.events || [])) if (e.t.slice(0, 10) === new Date().toLocaleDateString('en-CA') || new Date(e.t).toLocaleDateString('en-CA') === t0) {
    doors++; if (e.s === 'spoke' || e.s === 'interested' || e.s === 'followup') talked++; if (e.s === 'interested') hot++;
  }
  $('#daystats').textContent = doors ? `Today: ${doors} door${doors === 1 ? '' : 's'} logged · ${talked} conversation${talked === 1 ? '' : 's'} · ${hot} interested` : 'Tap a home to log it. Your day’s stats show up here.';
}
let fuMode = 'fu';
function renderFu() {
  const entries = Object.entries(LOG).map(([id, l]) => ({ id, l, p: BYID.get(id) })).filter(x => x.p);
  let rows;
  if (fuMode === 'fu') {
    rows = entries.filter(x => x.l.fu).sort((a, b) => a.l.fu.localeCompare(b.l.fu));
    $('#furows').innerHTML = rows.length ? rows.map(x => {
      const od = x.l.fu < todayStr();
      return rowHtml(x.p, `<div class="sub" style="color:${od ? '#c92a2a' : '#6a7885'}">${od ? 'Overdue · ' : 'Due '}${x.l.fu}${x.l.note ? ' · ' + esc(x.l.note.slice(0, 60)) : ''}</div>`);
    }).join('') : '<div class="empty">No follow-ups yet.<br>Open a home and pick a follow-up date.</div>';
  } else {
    rows = entries.filter(x => x.l.status || x.l.note || x.l.phone).sort((a, b) => (b.l.updated || '').localeCompare(a.l.updated || ''));
    $('#furows').innerHTML = rows.length ? rows.map(x => rowHtml(x.p, `<div class="sub">${esc([x.l.first, x.l.last].filter(Boolean).join(' '))}${x.l.note ? ' · ' + esc(x.l.note.slice(0, 50)) : ''}</div>`)).join('') :
      '<div class="empty">No doors logged yet.</div>';
  }
  bindRows($('#furows'));
}
function updateBadge() {
  const n = Object.values(LOG).filter(l => l.fu && l.fu <= todayStr()).length;
  const b = $('#fubadge'); b.hidden = !n; b.textContent = n;
}

/* ------------------------------------------------------------ search */
function initSearch() {
  const inp = $('#search'), box = $('#suggest');
  inp.addEventListener('input', () => {
    const q = inp.value.trim().toUpperCase();
    if (q.length < 3) { box.hidden = true; return; }
    const res = []; for (const p of DATA) { if (p.a.toUpperCase().includes(q)) { res.push(p); if (res.length >= 6) break; } }
    box.innerHTML = res.map(p => `<div data-id="${esc(p.id)}">${esc(p.a)} <span class="muted">· ${p.sc}</span></div>`).join('') || '<div class="muted">No match in the data</div>';
    box.hidden = false;
    $$('div[data-id]', box).forEach(d => d.onclick = () => { box.hidden = true; inp.blur(); openProp(d.dataset.id); });
  });
}

/* ------------------------------------------------------------ filters UI */
function initFilters() {
  const areas = META.areas.map(a => a.replace(' VE', ''));
  $('#areachips').innerHTML = areas.map(a => `<button class="chip" data-a="${esc(a)}">${esc(a)}</button>`).join('');
  $('#tagchips').innerHTML = TAG_FILTERS.map(t => `<button class="chip" data-t="${t}">${TAGS[t]}</button>`).join('');
  $$('#areachips .chip').forEach(c => c.onclick = () => { c.classList.toggle('on'); F.areas[c.classList.contains('on') ? 'add' : 'delete'](c.dataset.a); apply(); });
  $$('#tagchips .chip').forEach(c => c.onclick = () => { c.classList.toggle('on'); F.tags[c.classList.contains('on') ? 'add' : 'delete'](c.dataset.t); apply(); });
  $('#minscore').oninput = e => { F.minScore = +e.target.value; $('#minscoreval').textContent = F.minScore; apply(); };
  $('#f-fail').onchange = e => { F.fail = e.target.checked; apply(); };
  $('#f-hide').onchange = e => { F.hide = e.target.checked; apply(); };
  $('#f-dnc').onchange = e => { F.dnc = e.target.checked; apply(); };
  $('#f-reset').onclick = () => {
    F.minScore = 0; F.areas.clear(); F.tags.clear(); F.fail = false; F.hide = false; F.dnc = true;
    $('#minscore').value = 0; $('#minscoreval').textContent = 0; $('#f-fail').checked = false; $('#f-hide').checked = false; $('#f-dnc').checked = true;
    $$('.chip.on').forEach(c => c.classList.remove('on')); apply();
  };
  $('#f-done').onclick = () => $('#filters').hidden = true;
  $('#filtersclose').onclick = () => $('#filters').hidden = true;
  $('#btn-filter').onclick = () => { closeSheet(); $('#filters').hidden = !$('#filters').hidden; };
  function apply() { refreshFilterBadge(); redraw(); }
}

/* ------------------------------------------------------------ tabs + misc */
function showTab(n, keepSheet = false) {
  if (!keepSheet) closeSheet();
  $('#filters').hidden = true;
  $$('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + n));
  $$('#tabbar button').forEach(b => b.classList.toggle('on', b.dataset.tab === n));
  if (n === 'map') setTimeout(() => map.invalidateSize(), 50);
  if (n === 'list') renderList();
  if (n === 'fu') renderFu();
}
function exportJson() {
  const blob = new Blob([JSON.stringify({ app: 'seller-signal', saved: new Date().toISOString(), log: LOG }, null, 1)], { type: 'application/json' });
  download(blob, `seller-signal-backup-${todayStr()}.json`);
}
function exportCsv() {
  const head = ['Address', 'Area', 'Score', 'Status', 'First', 'Last', 'Phone', 'Email', 'Follow-up', 'Notes', 'Updated'];
  const rows = Object.entries(LOG).map(([id, l]) => { const p = BYID.get(id); return p ? [p.a, p.ar, p.sc, l.status ? STATUS[l.status].label : '', l.first, l.last, l.phone, l.email, l.fu, (l.note || '').replace(/\n/g, ' '), l.updated] : null; }).filter(Boolean);
  const q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  download(new Blob([[head, ...rows].map(r => r.map(q).join(',')).join('\n')], { type: 'text/csv' }), `seller-signal-doors-${todayStr()}.csv`);
}
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
function importJson(file) {
  const rd = new FileReader();
  rd.onload = () => {
    try {
      const d = JSON.parse(rd.result); if (!d.log) throw 0;
      let n = 0; for (const [k, v] of Object.entries(d.log)) { if (!LOG[k] || (v.updated || '') > (LOG[k].updated || '')) { LOG[k] = v; n++; } }
      saveLog(); redraw(); toast(`Restored ${n} doors`);
    } catch { toast('That file doesn’t look like a backup'); }
  };
  rd.readAsText(file);
}
function aboutHtml() {
  const b = META.backtest || {};
  const pc = x => (x * 100).toFixed(0) + '%';
  return `<p>Every East Vancouver detached home that has been listed since 2005 gets a score from 0–100 (its rank among all of them). It’s a <b>ranking, not a prediction</b> – nobody can know who’s planning to move.</p>
  <p>The score comes from what has actually preceded sales in your MLS data: a <b>listing that recently expired or was cancelled</b> (the strongest signal), how many times it has been listed, how long the owner has been there, price growth since they bought, house age, lot size, area, and remark keywords.</p>
  <p><b>Reality check.</b> I tested it by pretending it was January 2023, scoring every home, then seeing who actually sold in the following years. The top 10% of scores contained ${pc(b.top10_capture || 0)} of the homes that sold (random would be 10%) – about ${((b.top10_capture || 0) / 0.1).toFixed(1)}× better than guessing. A real edge, but not a crystal ball.</p>
  <p>Surprises in the data: owners with a big price gain are <i>not</i> more likely to sell (they’re often locked in), and long ownership alone isn’t a strong signal. Homes with a failed listing are.</p>
  <p class="muted">Homes that haven’t sold or listed since 2005 aren’t in the MLS data, so they can’t be scored yet. Estimated values are ballpark only.</p>`;
}

/* ------------------------------------------------------------ boot */
async function boot() {
  loadLog();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => { });
  try {
    const d = await loadData();
    DATA = d.props; META = d.meta;
  } catch (e) {
    $('#loadmsg').textContent = 'Couldn’t load the data: ' + e.message; return;
  }
  DATA.forEach(p => BYID.set(p.id, p));
  MEANP = DATA.reduce((s, p) => s + p.p, 0) / DATA.length;
  initMap(); initSearch(); initFilters();
  $('#about').innerHTML = aboutHtml();
  $('#dataline').textContent = `${META.properties.toLocaleString()} detached homes from ${META.listings_used.toLocaleString()} MLS listings · data built ${META.built} · app version 3 (Best streets)`;
  $$('#tabbar button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
  $$('#listmode button').forEach(b => b.onclick = () => { listMode = b.dataset.m; $$('#listmode button').forEach(x => x.classList.toggle('on', x === b)); renderList(); });
  $$('#fumode button').forEach(b => b.onclick = () => { fuMode = b.dataset.m; $$('#fumode button').forEach(x => x.classList.toggle('on', x === b)); renderFu(); });
  $('#sheetclose').onclick = closeSheet;
  $('#btn-locate').onclick = locate;
  $('#btn-export-json').onclick = exportJson; $('#btn-export-csv').onclick = exportCsv;
  $('#file-import').onchange = e => e.target.files[0] && importJson(e.target.files[0]);
  $('#btn-reload').onclick = async () => {
    try { await idb((s, res) => { const r = s.delete('data'); r.onsuccess = () => res(1); }); } catch { }
    const regs = await navigator.serviceWorker?.getRegistrations?.() || []; for (const r of regs) await r.unregister();
    try { for (const k of await caches.keys()) await caches.delete(k); } catch { }
    location.reload();
  };
  updateBadge(); redraw();
  $('#loading').hidden = true;
  window.__ss = { DATA, openProp, map };
}
boot();
})();
