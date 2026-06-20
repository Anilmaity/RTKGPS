// ---- Map setup ----
const map = L.map('map').setView([28.6139, 77.209], 16);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 22,
  attribution: '© OpenStreetMap',
}).addTo(map);

let marker = null;
let accCircle = null;
const trackPts = [];
const track = L.polyline([], { color: '#2563eb', weight: 3 }).addTo(map);
let firstFix = true;

// ---- Element refs ----
const $ = (id) => document.getElementById(id);
const portSelect = $('portSelect');
const baudSelect = $('baudSelect');
const conn = $('conn');
let connected = false;
let lastAcc = null;

function setConn(on, text) {
  connected = on;
  conn.textContent = text;
  conn.className = 'status ' + (on ? 'on' : 'off');
  $('connectBtn').textContent = on ? 'Disconnect' : 'Connect';
}

// Map a health state from the main process to a banner colour.
const HEALTH_CLASS = { ok: 'ok', sim: 'ok', connecting: 'warn', 'no-fix': 'warn', stale: 'warn', 'no-data': 'error', error: 'error' };
function setHealth(state, message) {
  const el = $('health');
  if (!state || !message) { el.hidden = true; el.textContent = ''; return; }
  el.hidden = false;
  el.textContent = message;
  el.className = 'health ' + (HEALTH_CLASS[state] || 'warn');
}

// ---- Port scanning ----
async function refreshPorts() {
  const res = await window.rtk.listPorts();
  portSelect.innerHTML = '';
  if (res.error) {
    const o = document.createElement('option');
    o.textContent = res.error;
    portSelect.appendChild(o);
    setHealth('error', res.error);
    return;
  }
  if (!res.ports.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = 'No GPS / serial device found';
    portSelect.appendChild(o);
    if (!connected) {
      setHealth('error', 'No GPS device detected. Plug the C-RTK 9Ps in with a data-capable USB cable, then press Refresh. (Or use the simulator to test the map.)');
    }
    return;
  }
  if (!connected) setHealth(null);
  for (const p of res.ports) {
    const o = document.createElement('option');
    o.value = p.path;
    const tag = p.manufacturer || p.vendorId ? ` (${p.manufacturer || p.vendorId})` : '';
    o.textContent = p.path + tag;
    // Auto-highlight likely u-blox / CUAV devices
    if (/u-?blox|1546|cuav|usbmodem/i.test(p.manufacturer + p.vendorId + p.path)) {
      o.textContent = '★ ' + o.textContent;
    }
    portSelect.appendChild(o);
  }
}

$('refreshBtn').onclick = refreshPorts;

$('connectBtn').onclick = async () => {
  if (connected) {
    await window.rtk.disconnect();
    await window.rtk.stopSim();
    return;
  }
  const path = portSelect.value;
  if (!path) {
    setHealth('error', 'No GPS device to connect to. Plug in the C-RTK 9Ps and press Refresh, or use the simulator.');
    return;
  }
  const res = await window.rtk.connect(path, parseInt(baudSelect.value, 10));
  if (res.error) alert('Connect failed: ' + res.error);
};

let simOn = false;
$('simBtn').onclick = async () => {
  if (simOn) {
    await window.rtk.stopSim();
    simOn = false;
    $('simBtn').textContent = 'Start simulator';
  } else {
    await window.rtk.startSim();
    simOn = true;
    $('simBtn').textContent = 'Stop simulator';
  }
};

// ---- Stream handlers ----
window.rtk.onStatus((s) => {
  if (s.connected) {
    setConn(true, `Connected: ${s.path}${s.baudRate ? ' @ ' + s.baudRate : ''}`);
  } else {
    setConn(false, 'Disconnected' + (s.error ? ': ' + s.error : ''));
    simOn = false;
    $('simBtn').textContent = 'Start simulator';
    setHealth(s.error ? 'error' : null, s.error || null);
  }
});

window.rtk.onHealth((h) => setHealth(h.state, h.message));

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

  const ll = [d.lat, d.lon];
  if (!marker) {
    marker = L.circleMarker(ll, { radius: 7, color: '#fff', weight: 2, fillColor: '#2563eb', fillOpacity: 1 }).addTo(map);
  } else {
    marker.setLatLng(ll);
  }

  // accuracy circle from GST std dev when available
  if (lastAcc != null) {
    if (!accCircle) accCircle = L.circle(ll, { radius: lastAcc, color: '#2563eb', weight: 1, fillOpacity: 0.08 }).addTo(map);
    else { accCircle.setLatLng(ll); accCircle.setRadius(lastAcc); }
  }

  trackPts.push(ll);
  if (trackPts.length > 2000) trackPts.shift();
  track.setLatLngs(trackPts);

  if (firstFix) { map.setView(ll, 18); firstFix = false; }
});

// initial scan
refreshPorts();
