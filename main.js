const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const net = require('net');

// serialport is a native module; load lazily so the app still opens
// even if the native binary wasn't rebuilt for this Electron version.
let SerialPort, ReadlineParser;
try {
  ({ SerialPort } = require('serialport'));
  ({ ReadlineParser } = require('@serialport/parser-readline'));
} catch (e) {
  console.error('serialport not available:', e.message);
}

let win;
// Two receivers, keyed by role: 'pos' = C-RTK 9Ps (position/RTK, drives the map),
// 'hdg' = C-RTK 2HP (dual-antenna heading module, yields heading only).
const ports = { pos: null, hdg: null, base: null };
let healthTimer = null;
let lastGGA = null; // latest position GGA sentence, resent upstream to the NTRIP caster

// macOS exposes built-in pseudo-serial devices that are never a GNSS receiver.
// Hide them so "no device" is actually detectable and the list isn't cluttered.
const PSEUDO_PORT_RE = /Bluetooth-Incoming-Port|debug-console|wlan-debug/i;

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => {
  closePort('pos');
  closePort('hdg');
  closePort('base');
  stopNtrip();
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ---------------- NMEA parsing ----------------

const FIX_QUALITY = {
  0: 'No fix',
  1: 'GPS (autonomous)',
  2: 'DGPS',
  3: 'PPS',
  4: 'RTK Fixed',
  5: 'RTK Float',
  6: 'Estimated/Dead reckoning',
  7: 'Manual',
  8: 'Simulation',
};

// Convert NMEA ddmm.mmmm + hemisphere -> decimal degrees
function nmeaToDecimal(value, hemi) {
  if (!value) return null;
  const v = parseFloat(value);
  if (Number.isNaN(v)) return null;
  const deg = Math.floor(v / 100);
  const min = v - deg * 100;
  let dec = deg + min / 60;
  if (hemi === 'S' || hemi === 'W') dec = -dec;
  return dec;
}

// Validate the NMEA checksum (the two hex chars after '*')
function checksumOk(line) {
  const star = line.indexOf('*');
  if (star < 0 || !line.startsWith('$')) return true; // tolerate sentences w/o checksum
  let cs = 0;
  for (let i = 1; i < star; i++) cs ^= line.charCodeAt(i);
  const given = parseInt(line.slice(star + 1, star + 3), 16);
  return cs === given;
}

// Parse GGA / RMC / GST and return a partial fix object (or null)
function parseNMEA(line) {
  line = line.trim();
  if (!line.startsWith('$')) return null;
  if (!checksumOk(line)) return null;
  const body = line.slice(1).split('*')[0];
  const f = body.split(',');
  const talker = f[0].slice(0, 2); // GP/GN/GL/GA/GB/GQ...
  const type = f[0].slice(2); // drop talker id

  if (type === 'GGA') {
    const lat = nmeaToDecimal(f[2], f[3]);
    const lon = nmeaToDecimal(f[4], f[5]);
    const quality = parseInt(f[6], 10);
    if (lat === null || lon === null) return null;
    return {
      sentence: 'GGA',
      time: f[1] || null,
      lat,
      lon,
      quality,
      qualityText: FIX_QUALITY[quality] || `Unknown (${quality})`,
      satellites: f[7] ? parseInt(f[7], 10) : null,
      hdop: f[8] ? parseFloat(f[8]) : null,
      altitude: f[9] ? parseFloat(f[9]) : null,
    };
  }
  if (type === 'RMC') {
    const lat = nmeaToDecimal(f[3], f[4]);
    const lon = nmeaToDecimal(f[5], f[6]);
    if (lat === null || lon === null) return null;
    return {
      sentence: 'RMC',
      time: f[1] || null,
      lat,
      lon,
      speedKnots: f[7] ? parseFloat(f[7]) : null,
      course: f[8] ? parseFloat(f[8]) : null,
      date: f[9] || null,
    };
  }
  if (type === 'GST') {
    // Pseudorange error stats -> lat/lon std dev (metres) for accuracy estimate
    return {
      sentence: 'GST',
      latStd: f[6] ? parseFloat(f[6]) : null,
      lonStd: f[7] ? parseFloat(f[7]) : null,
    };
  }
  if (type === 'GSV') {
    // Satellites in view. One constellation sends a numbered run of messages,
    // each carrying up to 4 satellites: prn,elev,azim,snr repeated.
    const numMsgs = parseInt(f[1], 10);
    const msgNum = parseInt(f[2], 10);
    const totalInView = parseInt(f[3], 10);
    const sats = [];
    for (let i = 4; i + 3 < f.length; i += 4) {
      const prn = f[i];
      if (!prn) continue;
      sats.push({
        prn,
        elev: f[i + 1] ? parseInt(f[i + 1], 10) : null,
        azim: f[i + 2] ? parseInt(f[i + 2], 10) : null,
        snr: f[i + 3] ? parseInt(f[i + 3], 10) : 0, // dBHz; 0/blank = not tracked
      });
    }
    return { sentence: 'GSV', talker, numMsgs, msgNum, totalInView, sats };
  }
  if (type === 'HDT') {
    // True heading from the dual-antenna heading receiver: $--HDT,heading,T*cs
    return { sentence: 'HDT', heading: f[1] ? parseFloat(f[1]) : null };
  }
  if (type === 'THS') {
    // True heading + status: $--THS,heading,status*cs  (status A = valid/autonomous)
    return { sentence: 'THS', heading: f[1] ? parseFloat(f[1]) : null, status: f[2] || null };
  }
  return null;
}

// Human-readable constellation name per NMEA talker id.
const TALKER_SYSTEM = { GP: 'GPS', GL: 'GLO', GA: 'GAL', GB: 'BDS', BD: 'BDS', GQ: 'QZSS', GN: 'GNSS' };

// ---------------- GSV accumulator ----------------
// GSV arrives as multiple messages per constellation; we reassemble each
// constellation's run, then merge all constellations into one snapshot.
let gsvAcc = {};

function resetGsv() { gsvAcc = {}; }

function accumulateGSV(g) {
  let e = gsvAcc[g.talker];
  if (!e || e.numMsgs !== g.numMsgs) e = gsvAcc[g.talker] = { numMsgs: g.numMsgs, parts: {} };
  e.parts[g.msgNum] = g.sats;
  for (let i = 1; i <= g.numMsgs; i++) if (!e.parts[i]) return null; // run incomplete
  e.sats = [];
  for (let i = 1; i <= g.numMsgs; i++) e.sats.push(...e.parts[i]);

  const sats = [];
  for (const t in gsvAcc) {
    if (!gsvAcc[t].sats) continue;
    for (const s of gsvAcc[t].sats) sats.push({ ...s, system: TALKER_SYSTEM[t] || t });
  }
  sats.sort((a, b) => (b.snr || 0) - (a.snr || 0));
  return { sats, inView: sats.length, tracked: sats.filter((s) => s.snr > 0).length };
}

// ---------------- Serial handling ----------------

function closePort(role) {
  if (role === 'pos') stopHealthMonitor();
  if (ports[role]) {
    try { ports[role].close(); } catch (_) {}
    ports[role] = null;
  }
}

// ---------------- GPS health monitor ----------------
// Distinguishes the two failure modes a user actually hits:
//   no-data : connected, but nothing arrives  -> cable / power / baud problem
//   no-fix  : NMEA arrives, but no position    -> antenna / no sky view
// State is pushed to the renderer on every change so the UI can warn the user.

let connectedAt = 0;
let lastRawAt = 0;
let lastFixAt = 0;
let lastHealth = null;

function emitHealth(state, message) {
  if (state === lastHealth) return; // only emit on change to avoid spamming
  lastHealth = state;
  if (win) win.webContents.send('gnss:health', { state, message });
}

function startHealthMonitor() {
  stopHealthMonitor();
  connectedAt = Date.now();
  lastRawAt = 0;
  lastFixAt = 0;
  lastHealth = null;
  emitHealth('connecting', 'Connected. Waiting for data…');
  healthTimer = setInterval(() => {
    const now = Date.now();
    if (lastRawAt === 0) {
      if (now - connectedAt > 6000) {
        emitHealth('no-data', 'Connected, but no data is arriving. Check that the USB cable is data-capable, the receiver is powered, and the baud rate matches the device.');
      }
    } else if (lastFixAt === 0) {
      emitHealth('no-fix', 'Receiving NMEA data but no position fix yet (no satellites / no sky view). Move the antenna outdoors with a clear view of the sky.');
    } else if (now - lastFixAt > 10000) {
      emitHealth('stale', 'GPS data stopped updating (last fix was over 10 s ago). Possible signal loss or disconnection.');
    } else {
      emitHealth('ok', 'Receiving valid position data.');
    }
  }, 2000);
}

function stopHealthMonitor() {
  if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
  lastHealth = null;
}

// NMEA -> renderer pipeline. Lines from the position receiver ('pos') drive the
// map, fix and satellites; lines from the heading receiver ('hdg', the C-RTK 2HP)
// only yield heading.
function processNmeaLine(line, role) {
  if (role === 'hdg') {
    const parsed = parseNMEA(line);
    if (parsed && (parsed.sentence === 'HDT' || parsed.sentence === 'THS') && parsed.heading != null) {
      if (win) win.webContents.send('gnss:heading', { heading: parsed.heading, source: parsed.sentence });
    }
    return;
  }
  lastRawAt = Date.now();
  if (win) win.webContents.send('gnss:raw', line);
  const parsed = parseNMEA(line);
  if (!parsed) return;
  if (parsed.sentence === 'GGA') lastGGA = line; // forwarded upstream to the NTRIP caster
  if (parsed.sentence === 'GSV') {
    const snapshot = accumulateGSV(parsed);
    if (snapshot && win) win.webContents.send('gnss:sats', snapshot);
    return;
  }
  if (parsed.sentence === 'HDT' || parsed.sentence === 'THS') {
    // The rover may itself be the dual-antenna 2HP — surface its heading too.
    if (parsed.heading != null && win) win.webContents.send('gnss:heading', { heading: parsed.heading, source: parsed.sentence });
    return;
  }
  if (parsed.lat != null && parsed.lon != null) lastFixAt = Date.now();
  if (win) win.webContents.send('gnss:fix', parsed);
}

// Configure a Unicore UM982 (the C-RTK 2HP) as an RTK rover: apply incoming RTCM
// for a fixed solution and emit true heading as NMEA HDT. These are runtime-only
// commands (no SAVECONFIG), so they revert on the device's next power-cycle.
function configureUnicoreRover(p) {
  for (const cmd of ['MODE ROVER', 'GPGGA 1', 'GPHDT 1', 'GPGST 1']) {
    try { p.write(cmd + '\r\n'); } catch (_) {}
  }
}

ipcMain.handle('serial:list', async () => {
  if (!SerialPort) return { error: 'serialport native module not loaded. Run: npm run rebuild' };
  const ports = (await SerialPort.list()).filter((p) => !PSEUDO_PORT_RE.test(p.path));
  return {
    ports: ports.map((p) => ({
      path: p.path,
      manufacturer: p.manufacturer || '',
      vendorId: p.vendorId || '',
      productId: p.productId || '',
      serialNumber: p.serialNumber || '',
    })),
  };
});

ipcMain.handle('serial:connect', async (_e, { role, path: devPath, baudRate, unicore }) => {
  if (!SerialPort) return { error: 'serialport native module not loaded. Run: npm run rebuild' };
  if (role !== 'pos' && role !== 'hdg' && role !== 'base') return { error: 'unknown receiver role' };
  closePort(role);
  return new Promise((resolve) => {
    const p = new SerialPort({ path: devPath, baudRate: baudRate || 38400 }, (err) => {
      if (err) {
        ports[role] = null;
        win.webContents.send('serial:status', { role, connected: false, error: err.message });
        resolve({ error: err.message });
        return;
      }
      win.webContents.send('serial:status', { role, connected: true, path: devPath, baudRate });
      if (role === 'pos') { resetGsv(); startHealthMonitor(); }
      if (role === 'pos' && unicore) configureUnicoreRover(p);
      if (role === 'base') startBase(p);
      resolve({ ok: true });
    });
    ports[role] = p;

    if (role === 'base') {
      // The base outputs binary RTCM3, not NMEA lines — read it raw and relay.
      p.on('data', (chunk) => relayBaseChunk(chunk));
    } else {
      const parser = p.pipe(new ReadlineParser({ delimiter: '\r\n' }));
      parser.on('data', (line) => processNmeaLine(line, role));
    }
    p.on('error', (err) => {
      if (role === 'pos') stopHealthMonitor();
      win.webContents.send('serial:status', { role, connected: false, error: err.message });
    });
    p.on('close', () => {
      if (role === 'pos') stopHealthMonitor();
      if (role === 'base') { baseBroadcasting = false; emitBase('idle', 'Base disconnected.'); }
      win.webContents.send('serial:status', { role, connected: false });
    });
  });
});

ipcMain.handle('serial:disconnect', async (_e, { role } = {}) => {
  closePort(role);
  win.webContents.send('serial:status', { role, connected: false });
  return { ok: true };
});

// ---------------- NTRIP client (RTCM3 corrections -> receivers) ----------------
// RTK needs a live stream of RTCM3 corrections written INTO the receiver. We open a
// TCP connection to an NTRIP caster, request a mountpoint, and pipe the RTCM bytes
// straight to the open serial port(s) — both the position and heading receivers.
// VRS casters need the rover's position, so we resend the latest GGA upstream.

let ntripSock = null;
let ntripGgaTimer = null;
let ntripBytes = 0;
let ntripStopRequested = false;

function emitNtrip(state, message) {
  if (win) win.webContents.send('ntrip:status', { state, message, bytes: ntripBytes });
}

function stopNtrip() {
  ntripStopRequested = true;
  if (ntripGgaTimer) { clearInterval(ntripGgaTimer); ntripGgaTimer = null; }
  if (ntripSock) { try { ntripSock.destroy(); } catch (_) {} ntripSock = null; }
}

// Write a chunk of RTCM3 to the rover + heading receivers (never back to the base).
// Used by both the NTRIP client and the local base relay. Returns true if at least
// one receiver took it.
function writeRtcmToRovers(buf) {
  let wrote = false;
  for (const role of ['pos', 'hdg']) {
    const p = ports[role];
    if (p && p.isOpen) {
      p.write(buf, () => {});
      wrote = true;
    }
  }
  return wrote;
}

function startNtrip(cfg) {
  stopNtrip();
  ntripStopRequested = false;
  ntripBytes = 0;
  const host = (cfg.host || '').trim();
  const portNum = parseInt(cfg.port, 10) || 2101;
  const mount = (cfg.mountpoint || '').trim().replace(/^\/+/, '');
  const auth = Buffer.from(`${cfg.username || ''}:${cfg.password || ''}`).toString('base64');

  emitNtrip('connecting', `Connecting to ${host}:${portNum}/${mount}…`);

  const sock = net.connect(portNum, host, () => {
    sock.write(
      `GET /${mount} HTTP/1.1\r\n` +
      `Host: ${host}:${portNum}\r\n` +
      `Ntrip-Version: Ntrip/2.0\r\n` +
      `User-Agent: NTRIP rtkgps/1.0\r\n` +
      `Authorization: Basic ${auth}\r\n` +
      `Accept: */*\r\n` +
      `Connection: close\r\n\r\n`
    );
  });
  ntripSock = sock;

  let headerDone = false;
  let headerBuf = Buffer.alloc(0);

  const onRtcm = (buf) => {
    if (!buf || !buf.length) return;
    ntripBytes += buf.length;
    const kb = (ntripBytes / 1024).toFixed(1);
    if (writeRtcmToRovers(buf)) emitNtrip('streaming', `Streaming RTCM to receiver(s) — ${kb} KB.`);
    else emitNtrip('streaming', `Receiving RTCM (${kb} KB) but no receiver connected — press Connect.`);
  };

  const beginStream = (rest) => {
    headerDone = true;
    emitNtrip('streaming', 'Streaming RTCM corrections to the receiver(s).');
    // Resend the latest position GGA upstream now and periodically (VRS casters need it).
    const pushGga = () => {
      if (lastGGA && ntripSock && !ntripSock.destroyed) {
        try { ntripSock.write(lastGGA + '\r\n'); } catch (_) {}
      }
    };
    pushGga();
    ntripGgaTimer = setInterval(pushGga, 10000);
    onRtcm(rest);
  };

  sock.on('data', (chunk) => {
    if (headerDone) { onRtcm(chunk); return; }
    headerBuf = Buffer.concat([headerBuf, chunk]);
    const text = headerBuf.toString('latin1');
    const sep = text.indexOf('\r\n\r\n');
    if (sep >= 0) {
      const header = text.slice(0, sep);
      if (/^(HTTP\/1\.[01] 200|ICY 200)/.test(header)) {
        beginStream(headerBuf.slice(sep + 4));
      } else {
        let msg = header.split('\r\n')[0] || 'NTRIP request rejected.';
        if (/ 401/.test(header)) msg = 'Authentication failed (401) — check username/password.';
        else if (/ 404/.test(header)) msg = `Mountpoint "${mount}" not found (404).`;
        else if (/SOURCETABLE/i.test(header)) msg = `Caster returned its source table — mountpoint "${mount}" is wrong or missing.`;
        emitNtrip('error', msg);
        stopNtrip();
      }
    } else if (/^ICY 200 OK\r\n/.test(text)) {
      // NTRIP 1.0: a single status line, then the RTCM stream follows immediately.
      beginStream(headerBuf.slice(text.indexOf('\r\n') + 2));
    }
  });

  sock.on('error', (err) => {
    if (!ntripStopRequested) emitNtrip('error', 'NTRIP connection error: ' + err.message);
  });
  sock.on('close', () => {
    if (ntripGgaTimer) { clearInterval(ntripGgaTimer); ntripGgaTimer = null; }
    if (!ntripStopRequested) emitNtrip('stopped', 'NTRIP connection closed.');
  });
}

ipcMain.handle('ntrip:start', async (_e, cfg) => {
  if (!cfg || !cfg.host || !cfg.mountpoint) return { error: 'host and mountpoint are required' };
  startNtrip(cfg);
  return { ok: true };
});

ipcMain.handle('ntrip:stop', async () => {
  stopNtrip();
  emitNtrip('stopped', 'NTRIP stopped.');
  return { ok: true };
});

// ---------------- Local base station (USB RTCM3 relay) ----------------
// A second C-RTK 9Ps acting as the base. On connect we configure it via UBX:
// put it into survey-in (TMODE3) and enable RTCM3 output, then relay its RTCM3
// bytes straight to the rover + heading receivers. This is the offline,
// no-internet, no-radio alternative to NTRIP.

let baseBytes = 0;
let baseBroadcasting = false;
let baseRtcmTypes = new Set();

// Scan a buffer for RTCM3 frames (0xD3 sync) and record their message numbers.
// Best-effort: frames split across chunks are skipped, but recur, so all types
// are seen over time. Lets us confirm the base sends 1005 (station coordinates).
function scanRtcmTypes(buf) {
  let i = 0;
  while (i + 6 <= buf.length) {
    if (buf[i] !== 0xd3) { i++; continue; }
    const len = ((buf[i + 1] & 0x03) << 8) | buf[i + 2];
    if (i + 3 + len + 3 > buf.length) break; // incomplete frame in this chunk
    if (len >= 2) baseRtcmTypes.add((buf[i + 3] << 4) | (buf[i + 4] >> 4));
    i += 3 + len + 3;
  }
}

const BASE_SVIN_MIN_DUR = 30;        // minimum survey-in duration, seconds
const BASE_SVIN_ACC_LIMIT = 100000;  // required survey-in accuracy, 0.1 mm units (= 10 m) — loose so it completes

function emitBase(state, message) {
  if (win) win.webContents.send('base:status', { state, message, bytes: baseBytes });
}

// --- Minimal UBX frame + CFG-VALSET builders (to configure the F9P base) ---
function ubxFrame(cls, id, payload) {
  const body = Buffer.concat([Buffer.from([cls, id, payload.length & 0xff, (payload.length >> 8) & 0xff]), payload]);
  let a = 0, b = 0;
  for (const byte of body) { a = (a + byte) & 0xff; b = (b + a) & 0xff; }
  return Buffer.concat([Buffer.from([0xb5, 0x62]), body, Buffer.from([a, b])]);
}

// Build a UBX-CFG-VALSET from [{ key, value, size }]; layer 0x01 = RAM (applied now).
function ubxValset(items, layer = 0x01) {
  const parts = [Buffer.from([0x00, layer, 0x00, 0x00])];
  for (const it of items) {
    const k = Buffer.alloc(4);
    k.writeUInt32LE(it.key >>> 0, 0);
    let v;
    if (it.size === 2) { v = Buffer.alloc(2); v.writeUInt16LE(it.value, 0); }
    else if (it.size === 4) { v = Buffer.alloc(4); v.writeUInt32LE(it.value >>> 0, 0); }
    else { v = Buffer.from([it.value & 0xff]); }
    parts.push(k, v);
  }
  return ubxFrame(0x06, 0x8a, Buffer.concat(parts));
}

function configureBase(p) {
  // 1) TMODE3 survey-in
  p.write(ubxValset([
    { key: 0x20030001, value: 1, size: 1 },                   // CFG-TMODE-MODE = survey-in
    { key: 0x40030010, value: BASE_SVIN_MIN_DUR, size: 4 },   // CFG-TMODE-SVIN_MIN_DUR
    { key: 0x40030011, value: BASE_SVIN_ACC_LIMIT, size: 4 }, // CFG-TMODE-SVIN_ACC_LIMIT
  ]));
  // 2) USB output protocols: RTCM3 on, NMEA off (relay stream is corrections only)
  p.write(ubxValset([
    { key: 0x10780004, value: 1, size: 1 }, // CFG-USBOUTPROT-RTCM3X = 1
    { key: 0x10780002, value: 0, size: 1 }, // CFG-USBOUTPROT-NMEA   = 0
  ]));
  // 3) Enable the standard base RTCM3 messages on the USB port
  p.write(ubxValset([
    0x209102bf, // RTCM 1005  base station coordinates (USB)
    0x20910361, // RTCM 1074  GPS MSM4
    0x20910366, // RTCM 1084  GLONASS MSM4
    0x2091036b, // RTCM 1094  Galileo MSM4
    0x20910370, // RTCM 1124  BeiDou MSM4
    0x20910306, // RTCM 1230  GLONASS code-phase biases
  ].map((key) => ({ key, value: 1, size: 1 }))));
}

function startBase(p) {
  baseBytes = 0;
  baseBroadcasting = false;
  baseRtcmTypes = new Set();
  emitBase('configuring', 'Configuring base for survey-in…');
  try { configureBase(p); } catch (e) { emitBase('error', 'Failed to configure base: ' + e.message); return; }
  emitBase('surveying', 'Surveying in — waiting for the base to fix its position (~1–5 min)…');
}

function relayBaseChunk(chunk) {
  if (!chunk || !chunk.length) return;
  baseBytes += chunk.length;
  // The base emits no RTCM until survey-in completes, so the first RTCM3 frame
  // (0xD3 sync byte) marks the base as ready and broadcasting corrections.
  scanRtcmTypes(chunk);
  if (!baseBroadcasting && baseRtcmTypes.size) {
    baseBroadcasting = true;
  }
  writeRtcmToRovers(chunk);
  if (baseBroadcasting) {
    const types = [...baseRtcmTypes].sort((a, b) => a - b).join(',');
    emitBase('broadcasting', `Base broadcasting RTCM [${types}] to rover + 2HP — ${(baseBytes / 1024).toFixed(1)} KB relayed.`);
  }
}
