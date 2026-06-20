const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');

// serialport is a native module; load lazily so the app still opens (sim mode)
// even if the native binary wasn't rebuilt for this Electron version.
let SerialPort, ReadlineParser;
try {
  ({ SerialPort } = require('serialport'));
  ({ ReadlineParser } = require('@serialport/parser-readline'));
} catch (e) {
  console.error('serialport not available:', e.message);
}

let win;
let port = null;
let simTimer = null;
let healthTimer = null;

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
  closePort();
  stopSim();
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

function closePort() {
  stopHealthMonitor();
  if (port) {
    try { port.close(); } catch (_) {}
    port = null;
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

// Shared NMEA -> renderer pipeline used by both the serial port and the simulator.
function processNmeaLine(line) {
  lastRawAt = Date.now();
  if (win) win.webContents.send('gnss:raw', line);
  const parsed = parseNMEA(line);
  if (!parsed) return;
  if (parsed.sentence === 'GSV') {
    const snapshot = accumulateGSV(parsed);
    if (snapshot && win) win.webContents.send('gnss:sats', snapshot);
    return;
  }
  if (parsed.lat != null && parsed.lon != null) lastFixAt = Date.now();
  if (win) win.webContents.send('gnss:fix', parsed);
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

ipcMain.handle('serial:connect', async (_e, { path: devPath, baudRate }) => {
  if (!SerialPort) return { error: 'serialport native module not loaded. Run: npm run rebuild' };
  closePort();
  stopSim();
  return new Promise((resolve) => {
    port = new SerialPort({ path: devPath, baudRate: baudRate || 38400 }, (err) => {
      if (err) {
        win.webContents.send('serial:status', { connected: false, error: err.message });
        resolve({ error: err.message });
        return;
      }
      win.webContents.send('serial:status', { connected: true, path: devPath, baudRate });
      resetGsv();
      startHealthMonitor();
      resolve({ ok: true });
    });

    const parser = port.pipe(new ReadlineParser({ delimiter: '\r\n' }));
    parser.on('data', processNmeaLine);
    port.on('error', (err) => {
      stopHealthMonitor();
      win.webContents.send('serial:status', { connected: false, error: err.message });
    });
    port.on('close', () => {
      stopHealthMonitor();
      win.webContents.send('serial:status', { connected: false });
    });
  });
});

ipcMain.handle('serial:disconnect', async () => {
  closePort();
  win.webContents.send('serial:status', { connected: false });
  return { ok: true };
});

// ---------------- Simulator (test without hardware) ----------------
// Emits realistic GNGGA/GNRMC sentences walking a small loop around a point,
// reporting an RTK Fixed quality. Lets you verify the map pipeline now.

function buildGGA(lat, lon, quality, sats, hdop, alt) {
  const t = new Date();
  const hh = String(t.getUTCHours()).padStart(2, '0');
  const mm = String(t.getUTCMinutes()).padStart(2, '0');
  const ss = String(t.getUTCSeconds()).padStart(2, '0');
  const time = `${hh}${mm}${ss}.00`;
  const latAbs = Math.abs(lat);
  const latDeg = Math.floor(latAbs);
  const latMin = ((latAbs - latDeg) * 60).toFixed(5);
  const latStr = `${String(latDeg).padStart(2, '0')}${String(latMin).padStart(8, '0')}`;
  const latHemi = lat >= 0 ? 'N' : 'S';
  const lonAbs = Math.abs(lon);
  const lonDeg = Math.floor(lonAbs);
  const lonMin = ((lonAbs - lonDeg) * 60).toFixed(5);
  const lonStr = `${String(lonDeg).padStart(3, '0')}${String(lonMin).padStart(8, '0')}`;
  const lonHemi = lon >= 0 ? 'E' : 'W';
  const body = `GNGGA,${time},${latStr},${latHemi},${lonStr},${lonHemi},${quality},${sats},${hdop},${alt},M,0.0,M,,`;
  let cs = 0;
  for (let i = 0; i < body.length; i++) cs ^= body.charCodeAt(i);
  return `$${body}*${cs.toString(16).toUpperCase().padStart(2, '0')}`;
}

// Wrap an NMEA body (no leading $, no checksum) into a full sentence.
function nmeaWrap(body) {
  let cs = 0;
  for (let i = 0; i < body.length; i++) cs ^= body.charCodeAt(i);
  return `$${body}*${cs.toString(16).toUpperCase().padStart(2, '0')}`;
}

// Build the GSV message run for a list of {prn,elev,azim,snr} satellites.
function buildGSV(sats, talker = 'GP') {
  const numMsgs = Math.max(1, Math.ceil(sats.length / 4));
  const lines = [];
  for (let m = 0; m < numMsgs; m++) {
    const chunk = sats.slice(m * 4, m * 4 + 4);
    let body = `${talker}GSV,${numMsgs},${m + 1},${sats.length}`;
    for (const s of chunk) body += `,${String(s.prn).padStart(2, '0')},${s.elev},${s.azim},${s.snr}`;
    lines.push(nmeaWrap(body));
  }
  return lines;
}

function stopSim() {
  if (simTimer) { clearInterval(simTimer); simTimer = null; }
}

ipcMain.handle('sim:start', async () => {
  closePort();
  stopSim();
  // Center: New Delhi-ish; replace with your real base coords once known.
  const baseLat = 28.6139;
  const baseLon = 77.2090;
  let theta = 0;
  resetGsv();
  win.webContents.send('serial:status', { connected: true, path: 'SIMULATOR', baudRate: 0 });
  emitHealth('sim', 'Simulator running — this is fake test data, not a real GPS.');
  simTimer = setInterval(() => {
    theta += 0.15;
    const r = 0.0003; // ~30 m loop
    const lat = baseLat + r * Math.cos(theta) + (Math.random() - 0.5) * 1e-6;
    const lon = baseLon + r * Math.sin(theta) + (Math.random() - 0.5) * 1e-6;
    // Fake a constellation of 12 satellites with gently varying signal strength
    // so the satellite/SNR bars animate even without hardware.
    const sats = [];
    for (let i = 0; i < 12; i++) {
      sats.push({
        prn: i + 1,
        elev: 10 + ((i * 7) % 80),
        azim: (i * 30) % 360,
        snr: Math.max(0, Math.round(38 + 10 * Math.sin(theta + i))),
      });
    }
    buildGSV(sats, 'GP').forEach(processNmeaLine);
    processNmeaLine(buildGGA(lat, lon, 4, 28, 0.6, 220.5));
  }, 1000);
  return { ok: true };
});

ipcMain.handle('sim:stop', async () => {
  stopSim();
  win.webContents.send('serial:status', { connected: false });
  return { ok: true };
});
