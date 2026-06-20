// ---- Map setup (MapLibre GL — satellite imagery + streets, with raster overzoom) ----
const map = new maplibregl.Map({
  container: 'map',
  center: [77.209, 28.6139], // [lng, lat]
  zoom: 16,
  maxZoom: 24,
  attributionControl: { compact: true },
  style: {
    version: 8,
    sources: {
      osm: {
        type: 'raster', tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap',
        tiles: ['https://a.tile.openstreetmap.org/{z}/{x}/{y}.png', 'https://b.tile.openstreetmap.org/{z}/{x}/{y}.png', 'https://c.tile.openstreetmap.org/{z}/{x}/{y}.png'],
      },
      sat: {
        type: 'raster', tileSize: 256, maxzoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
      },
      roads: {
        type: 'raster', tileSize: 256, maxzoom: 19,
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}'],
      },
      labels: {
        type: 'raster', tileSize: 256, maxzoom: 19,
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'],
      },
    },
    layers: [
      { id: 'osm', type: 'raster', source: 'osm', layout: { visibility: 'none' } },
      { id: 'sat', type: 'raster', source: 'sat', layout: { visibility: 'visible' } },
      { id: 'roads', type: 'raster', source: 'roads', layout: { visibility: 'visible' } },
      { id: 'labels', type: 'raster', source: 'labels', layout: { visibility: 'visible' } },
    ],
  },
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-left');
map.addControl(new maplibregl.ScaleControl({ maxWidth: 140, unit: 'metric' }), 'bottom-left');

// Base-map switcher: Hybrid (satellite + roads + labels) / Satellite / Streets.
const BASEMAPS = {
  hybrid: { osm: 'none', sat: 'visible', roads: 'visible', labels: 'visible' },
  satellite: { osm: 'none', sat: 'visible', roads: 'none', labels: 'none' },
  streets: { osm: 'visible', sat: 'none', roads: 'none', labels: 'none' },
};
function setBasemap(name) {
  const v = BASEMAPS[name];
  if (!v) return;
  for (const id of Object.keys(v)) map.setLayoutProperty(id, 'visibility', v[id]);
  document.querySelectorAll('#basemap-switch button').forEach((b) => b.classList.toggle('active', b.dataset.map === name));
}
document.querySelectorAll('#basemap-switch button').forEach((b) => { b.onclick = () => setBasemap(b.dataset.map); });

// ---- Live overlays (marker, track, accuracy ring, heading) ----
let mapReady = false;
let marker = null;
const markerEl = document.createElement('div');
markerEl.className = 'pos-marker';
const trackPts = []; // [lng, lat] pairs
let firstFix = true;
let lastLatLng = null; // [lat, lon]
let lastHeading = null;
let lastAcc = null;

const EMPTY_LINE = { type: 'Feature', geometry: { type: 'LineString', coordinates: [] } };
const EMPTY_FC = { type: 'FeatureCollection', features: [] };

// A circle polygon of `radiusM` metres around a point, for the accuracy ring.
function circlePolygon(lng, lat, radiusM, steps = 48) {
  const dLat = radiusM / 111320;
  const dLng = radiusM / (111320 * Math.cos((lat * Math.PI) / 180));
  const coords = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * 2 * Math.PI;
    coords.push([lng + dLng * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [coords] } };
}

map.on('load', () => {
  map.addSource('track', { type: 'geojson', data: EMPTY_LINE });
  map.addLayer({ id: 'track', type: 'line', source: 'track', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#3b82f6', 'line-width': 3 } });
  map.addSource('acc', { type: 'geojson', data: EMPTY_FC });
  map.addLayer({ id: 'acc-fill', type: 'fill', source: 'acc', paint: { 'fill-color': '#3b82f6', 'fill-opacity': 0.12 } });
  map.addLayer({ id: 'acc-line', type: 'line', source: 'acc', paint: { 'line-color': '#60a5fa', 'line-width': 1 } });
  map.addSource('heading', { type: 'geojson', data: EMPTY_LINE });
  map.addLayer({ id: 'heading', type: 'line', source: 'heading', layout: { 'line-cap': 'round' }, paint: { 'line-color': '#f59e0b', 'line-width': 4 } });
  mapReady = true;
  renderMap();
});

// Push the current fix / heading / accuracy state into the map overlays.
function renderMap() {
  if (!mapReady || !lastLatLng) return;
  const [lat, lon] = lastLatLng;
  if (!marker) marker = new maplibregl.Marker({ element: markerEl }).setLngLat([lon, lat]).addTo(map);
  else marker.setLngLat([lon, lat]);
  map.getSource('track').setData({ type: 'Feature', geometry: { type: 'LineString', coordinates: trackPts } });
  map.getSource('acc').setData(lastAcc != null ? { type: 'FeatureCollection', features: [circlePolygon(lon, lat, lastAcc)] } : EMPTY_FC);
  if (lastHeading != null) {
    const len = 0.00025; // ~28 m direction indicator
    const rad = (lastHeading * Math.PI) / 180;
    const tip = [lon + (len * Math.sin(rad)) / Math.cos((lat * Math.PI) / 180), lat + len * Math.cos(rad)];
    map.getSource('heading').setData({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[lon, lat], tip] } });
  }
  if (firstFix) { map.easeTo({ center: [lon, lat], zoom: 19 }); firstFix = false; }
}

// ---- Element refs ----
const $ = (id) => document.getElementById(id);
const baudSelect = $('baudSelect');

// Per-receiver connection state. 'pos' = C-RTK 9Ps, 'hdg' = C-RTK 2HP, 'base' = C-RTK 9Ps base.
const connState = { pos: false, hdg: false, base: false };

function setConn(role, on, text) {
  connState[role] = on;
  const el = $(role + 'Conn');
  el.textContent = text;
  el.className = 'status ' + (on ? 'on' : 'off');
  $(role + 'ConnectBtn').textContent = on ? 'Disconnect' : 'Connect';
}

// Map a health state from the main process to a banner colour.
const HEALTH_CLASS = { ok: 'ok', connecting: 'warn', 'no-fix': 'warn', stale: 'warn', 'no-data': 'error', error: 'error' };
function setHealth(state, message) {
  const el = $('health');
  if (!state || !message) { el.hidden = true; el.textContent = ''; return; }
  el.hidden = false;
  el.textContent = message;
  el.className = 'health ' + (HEALTH_CLASS[state] || 'warn');
}

// ---- Port scanning (fills both receiver selectors) ----
function fillSelect(sel, ports) {
  const prev = sel.value;
  sel.innerHTML = '';
  for (const p of ports) {
    const o = document.createElement('option');
    o.value = p.path;
    const tag = p.manufacturer || p.vendorId ? ` (${p.manufacturer || p.vendorId})` : '';
    o.textContent = p.path + tag;
    // Auto-highlight likely u-blox / CUAV devices
    if (/u-?blox|1546|cuav|usbmodem/i.test(p.manufacturer + p.vendorId + p.path)) o.textContent = '★ ' + o.textContent;
    sel.appendChild(o);
  }
  if (prev) sel.value = prev;
}

function placeholderOption(sel, text) {
  sel.innerHTML = '';
  const o = document.createElement('option');
  o.value = '';
  o.textContent = text;
  sel.appendChild(o);
}

async function refreshPorts() {
  const res = await window.rtk.listPorts();
  const sels = [$('posSelect'), $('hdgSelect'), $('baseSelect')];
  if (res.error) {
    sels.forEach((s) => placeholderOption(s, res.error));
    setHealth('error', res.error);
    return;
  }
  const ports = res.ports || [];
  const anyConn = connState.pos || connState.hdg || connState.base;
  if (!ports.length) {
    sels.forEach((s) => placeholderOption(s, 'No GPS / serial device found'));
    if (!anyConn) {
      setHealth('error', 'No GPS device detected. Plug the receivers in with data-capable USB cables, then press Refresh ports.');
    }
    return;
  }
  if (!anyConn) setHealth(null);
  sels.forEach((s) => fillSelect(s, ports));
  // Pre-assign by device type: the 2HP rover (position + heading) usually enumerates
  // via a Silicon Labs CP210x bridge; the 9Ps base via a generic / u-blox CDC port.
  const [posSel, hdgSel, baseSel] = sels;
  const rover = ports.find((p) => /silicon|cp210/i.test(`${p.manufacturer} ${p.path}`)) || ports[0];
  const basePort = ports.find((p) => p !== rover) || ports[1];
  if (!posSel.value && rover) posSel.value = rover.path;
  if (!baseSel.value && basePort) baseSel.value = basePort.path;
  if (!hdgSel.value && ports[2]) hdgSel.value = ports[2].path;
}

$('refreshBtn').onclick = refreshPorts;

function wireConnect(role, label) {
  $(role + 'ConnectBtn').onclick = async () => {
    if (connState[role]) { await window.rtk.disconnect(role); return; }
    const path = $(role + 'Select').value;
    if (!path) { setHealth('error', `Select a port for the ${label} receiver first.`); return; }
    const unicore = role === 'pos' && $('uniRover') && $('uniRover').checked;
    const res = await window.rtk.connect(role, path, parseInt(baudSelect.value, 10), unicore);
    if (res.error) alert(`Connect failed (${label}): ` + res.error);
  };
}
wireConnect('pos', 'position');
wireConnect('hdg', 'heading');
wireConnect('base', 'base');

// Remember the Unicore-rover choice across restarts.
const uniRover = $('uniRover');
if (uniRover) {
  uniRover.checked = localStorage.getItem('uniRover') === '1';
  uniRover.onchange = () => localStorage.setItem('uniRover', uniRover.checked ? '1' : '0');
}

// ---- Local base station relay ----
const BASE_CLASS = { broadcasting: 'on', surveying: 'warn', configuring: 'warn', error: 'off', idle: 'idle' };
window.rtk.onBase((s) => {
  const el = $('baseRelay');
  el.textContent = s.message;
  el.className = 'status ' + (BASE_CLASS[s.state] || 'idle');
});

// ---- NTRIP corrections ----
const NTRIP_FIELDS = ['ntripHost', 'ntripPort', 'ntripMount', 'ntripUser', 'ntripPass'];
try {
  const saved = JSON.parse(localStorage.getItem('ntripCfg') || '{}');
  for (const id of NTRIP_FIELDS) if (saved[id] != null) $(id).value = saved[id];
} catch (_) {}

function saveNtripCfg() {
  const cfg = {};
  for (const id of NTRIP_FIELDS) cfg[id] = $(id).value;
  try { localStorage.setItem('ntripCfg', JSON.stringify(cfg)); } catch (_) {}
}

const NTRIP_CLASS = { streaming: 'on', connecting: 'warn', error: 'off', stopped: 'idle' };
let ntripOn = false;
function setNtrip(state, message) {
  const el = $('ntripStatus');
  el.textContent = message;
  el.className = 'status ' + (NTRIP_CLASS[state] || 'idle');
}

$('ntripBtn').onclick = async () => {
  if (ntripOn) { await window.rtk.ntripStop(); return; }
  const host = $('ntripHost').value.trim();
  const mountpoint = $('ntripMount').value.trim();
  if (!host || !mountpoint) { setNtrip('error', 'Enter at least a caster host and a mountpoint.'); return; }
  saveNtripCfg();
  const res = await window.rtk.ntripStart({
    host,
    port: $('ntripPort').value.trim() || '2101',
    mountpoint,
    username: $('ntripUser').value,
    password: $('ntripPass').value,
  });
  if (res && res.error) setNtrip('error', res.error);
};

window.rtk.onNtrip((s) => {
  ntripOn = (s.state === 'streaming' || s.state === 'connecting');
  $('ntripBtn').textContent = ntripOn ? 'Stop corrections' : 'Start corrections';
  setNtrip(s.state, s.message);
});

// ---- Stream handlers ----
window.rtk.onStatus((s) => {
  const role = s.role || 'pos';
  if (s.connected) {
    setConn(role, true, `Connected: ${s.path}${s.baudRate ? ' @ ' + s.baudRate : ''}`);
  } else {
    setConn(role, false, 'Disconnected' + (s.error ? ': ' + s.error : ''));
    if (role === 'pos') setHealth(s.error ? 'error' : null, s.error || null);
  }
});

window.rtk.onHealth((h) => setHealth(h.state, h.message));

// ---- Heading (from the C-RTK 2HP) ----
window.rtk.onHeading((h) => {
  if (h.heading == null) return;
  lastHeading = h.heading;
  $('heading').textContent = `${h.heading.toFixed(1)}° (${h.source})`;
  renderMap();
});

// ---- Live satellites + SNR bars ----
function snrClass(snr) {
  if (!snr) return 'none';
  if (snr < 25) return 'weak';
  if (snr < 35) return 'mid';
  return 'strong';
}
window.rtk.onSats((s) => {
  $('satInView').textContent = s.inView;
  $('satTracked').textContent = s.tracked;
  const box = $('satBars');
  if (!s.sats.length) { box.innerHTML = '<div class="sat-empty">No satellite data yet</div>'; return; }
  const rows = s.sats.slice(0, 24).map((sat) => {
    const pct = Math.max(0, Math.min(100, Math.round((sat.snr / 50) * 100)));
    const cls = snrClass(sat.snr);
    return `<div class="sat-row">
      <span class="sat-id">${sat.system} ${sat.prn}</span>
      <span class="sat-track"><span class="sat-fill ${cls}" style="width:${pct}%"></span></span>
      <span class="sat-snr">${sat.snr || 0}</span>
    </div>`;
  }).join('');
  box.innerHTML = rows;
});

window.rtk.onRaw((line) => {
  const pre = $('raw');
  pre.textContent = (line + '\n' + pre.textContent).split('\n').slice(0, 12).join('\n');
});

function fixClass(quality) {
  if (quality === 4) return 'badge-rtk-fixed';
  if (quality === 5) return 'badge-rtk-float';
  if (!quality) return 'badge-nofix';
  return '';
}

window.rtk.onFix((d) => {
  if (d.sentence === 'GST') {
    if (d.latStd != null && d.lonStd != null) {
      lastAcc = Math.sqrt(d.latStd * d.latStd + d.lonStd * d.lonStd);
      $('acc').textContent = lastAcc.toFixed(3) + ' m';
    }
    return;
  }
  if (d.sentence === 'GGA') {
    const el = $('fixStatus');
    el.textContent = d.qualityText;
    el.className = fixClass(d.quality);
    if (d.altitude != null) $('alt').textContent = d.altitude.toFixed(2) + ' m';
    if (d.satellites != null) $('sats').textContent = d.satellites;
    if (d.hdop != null) $('hdop').textContent = d.hdop;
  }

  if (d.lat == null || d.lon == null) return;
  $('lat').textContent = d.lat.toFixed(7);
  $('lon').textContent = d.lon.toFixed(7);
  $('updated').textContent = new Date().toLocaleTimeString();

  lastLatLng = [d.lat, d.lon];
  trackPts.push([d.lon, d.lat]);
  if (trackPts.length > 2000) trackPts.shift();
  renderMap();
});

// initial scan
refreshPorts();
