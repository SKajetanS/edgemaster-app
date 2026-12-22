// EdgeMaster web app - UI glue. All signal processing lives in ../algorithms (UI-free).
import { EdgeMasterDevice, errText } from './device.js';
import { SimDevice } from './sim.js';
import { Recorder, sessionsDb, sessionToCsv, recordingJournal } from './recorder.js';
import { StripChart, drawSessionChart } from './charts.js';
import { BootView } from './boot3d.js';
import { BootProcessor, rawToUnits } from '../algorithms/pipeline.js';
import { hostNow } from '../algorithms/timesync.js';
import { analyzeSession, METRIC_INFO } from '../algorithms/skimetrics.js';
import * as cal from '../algorithms/calibration.js';
import { ODR_HZ, inspectGbl, SIDE, PRODUCT_ID } from '../protocol/protocol.js';

// Set by ios-app/src/native.js inside the iPhone app; undefined in a browser.
const native = window.EdgeMasterNative ?? null;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const sideKey = (s) => (s === SIDE.LEFT ? 'left' : s === SIDE.RIGHT ? 'right' : null);

const state = {
  devices: [],                 // EdgeMasterDevice | SimDevice
  proc: new Map(),             // device.id -> BootProcessor
  live: new Map(),             // device.id -> {t:[], roll:[], g:[]} rolling 60 s for live metrics
  chartSide: 'left',
  recorder: new Recorder(),
  recStart: 0,
  capture: null,               // calibration capture {until, data: Map(id -> samples[])}
  bg: null,                    // reception while the app is hidden {since, n, last, maxGap}
};
state.recorder.journal = recordingJournal;
state.recorder.addEventListener('journalerror', (e) => log(`Zapis w trakcie nagrania nie powiódł się: ${errText(e.detail.error)}`));

// ---------------------------------------------------------------- logging
function log(msg) {
  const el = $('#log');
  const line = `${new Date().toLocaleTimeString()} ${msg}\n`;
  el.textContent = (line + el.textContent).slice(0, 20000);
}
// Anything not caught elsewhere still reaches the on-screen log (no devtools on iPhone).
window.addEventListener('unhandledrejection', (e) => log(`Nieobsłużony błąd: ${errText(e.reason)}`));
window.addEventListener('error', (e) => log(`Błąd skryptu: ${e.message} (${(e.filename || '').split('/').pop()}:${e.lineno})`));
function banner(text) {
  const b = $('#banner');
  b.hidden = !text;
  b.textContent = text || '';
}

// ---------------------------------------------------------------- tabs
$$('.tabbar button').forEach((b) => b.addEventListener('click', () => {
  $$('.tabbar button').forEach((x) => x.classList.toggle('on', x === b));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${b.dataset.tab}`));
  if (b.dataset.tab === 'sessions') renderSessions();
  if (b.dataset.tab === 'cal') renderCalStatus();
  window.scrollTo(0, 0);
}));

// ---------------------------------------------------------------- charts / 3D
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const accColors = [css('--x'), css('--y'), css('--z')];
const chartAcc = new StripChart($('#chartAcc'), { series: accColors.map((c, i) => ({ label: 'xyz'[i], color: c })), range: [-2, 2], unit: 'g' });
const chartGyr = new StripChart($('#chartGyr'), { series: accColors.map((c, i) => ({ label: 'xyz'[i], color: c })), range: [-200, 200], unit: '°/s' });
const view = new BootView($('#boot3d'));
$$('#chartSide button').forEach((b) => b.addEventListener('click', () => {
  state.chartSide = b.dataset.side;
  $$('#chartSide button').forEach((x) => x.classList.toggle('on', x === b));
  chartAcc.clear(); chartGyr.clear();
}));

function frame() {
  chartAcc.draw();
  chartGyr.draw();
  view.draw();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// ---------------------------------------------------------------- calibration storage
function loadCal(uid) {
  try { return JSON.parse(localStorage.getItem(`cal:${uid}`)); } catch { return null; }
}
function saveCal(uid, c) { localStorage.setItem(`cal:${uid}`, JSON.stringify(c)); }

// ---------------------------------------------------------------- devices
function deviceSideName(d) { return d.side === 1 ? 'Lewy' : d.side === 2 ? 'Prawy' : 'Nieprzypisany'; }

async function addDevice(dev) {
  if (state.devices.find((d) => d.id === dev.id && d.state !== 'disconnected')) return;
  dev.addEventListener('log', (e) => log(e.detail.msg));
  dev.addEventListener('state', () => { renderDevices(); updateRecordButton(); });
  dev.addEventListener('status', () => renderDevices());
  dev.addEventListener('packet', (e) => onPacket(dev, e.detail.pkt));
  dev.addEventListener('reconnected', () => onReconnected(dev));
  dev.addEventListener('state', (e) => { if (e.detail.state === 'reconnecting') state.recorder.note(`${dev.name} disconnected`); });
  dev.addEventListener('event', (e) => { if (e.detail.ev === 3) log(`${dev.name}: bufor flash zawinięty (najstarsze dane nadpisane)`); });
  await dev.connect();
  // calibration: device blob first (travels with the sensor), else local copy
  let c = null;
  try { c = cal.unpackCalibration(await dev.readCalibration()); } catch { /* old fw */ }
  if (!c || !cal.isRotation(c.R, 1e-2)) c = loadCal(dev.id);
  dev.calibration = c && cal.isRotation(c.R, 1e-2) ? c : null;
  if (dev.side === 0 && dev.calibration?.side) {
    try { await dev.setSide(dev.calibration.side); } catch { /* keep unassigned */ }
  }
  state.proc.set(dev.id, new BootProcessor(dev.calibration));
  state.live.set(dev.id, { t: [], roll: [], g: [] });
  state.devices = state.devices.filter((d) => d.id !== dev.id).concat(dev);
  // an unfinished recording of this sensor continues before new data arrives
  let resumed = 'none';
  try { resumed = await state.recorder.attach(dev); } catch (e) { log(`wznowienie nagrania: ${errText(e)}`); }
  // live view needs the stream; recording additionally enables flash logging
  try { await dev.startStream(0); } catch (e) { log(`stream: ${errText(e)}`); }
  renderDevices();
  updateRecordButton();
  if (resumed === 'lost') {
    log(`${dev.name}: czujnik był wyłączony, brakującej części nagrania już nie ma`);
    if (state.recorder.pending) await savePending();
  }
  if (resumed === 'resumed') await continueRecording(dev);
}

$('#btnAdd').addEventListener('click', async () => {
  let dev = null;
  try {
    log('Wybór czujnika...');
    dev = await EdgeMasterDevice.request(log);
    log(`Wybrano ${dev.name}, łączenie...`);
    await addDevice(dev);
  } catch (e) {
    if (!dev) log(`Nie wybrano czujnika (${errText(e)})`);
    else {
      log(`Błąd połączenia: ${errText(e)}`);
      dev.disconnect().catch(() => {});
    }
  }
});
$('#btnSim').addEventListener('click', async () => {
  $('#simBadge').hidden = false;
  const n = state.devices.filter((d) => d.simulated).length;
  if (n >= 2) return;
  await addDevice(new SimDevice(n === 0 ? 1 : 2));
  log('Dodano symulowany czujnik (dane syntetyczne).');
});
$('#btSupport').textContent = EdgeMasterDevice.supported()
  ? (native ? 'Aplikacja iPhone: Bluetooth działa także przy zablokowanym ekranie.' : 'Web Bluetooth dostępny. Na iPhonie użyj przeglądarki Bluefy.')
  : 'Ta przeglądarka nie obsługuje Web Bluetooth. Na iPhonie otwórz stronę w Bluefy; na PC w Chrome/Edge.';

/** The big angles never show an old value as if it were current. */
function renderSides() {
  for (const sk of ['left', 'right']) {
    const d = state.devices.find((x, i) => (sideKey(x.side) ?? (i === 0 ? 'left' : 'right')) === sk);
    if (d?.state === 'connected') continue;
    const el = $(sk === 'left' ? '#edgeL' : '#edgeR');
    el.classList.add('none');
    el.textContent = d ? 'brak sygnału' : 'brak czujnika';
    view.clear(sk);
  }
}

function renderDevices() {
  renderSides();
  const list = $('#deviceList');
  const tpl = $('#tplDevice');
  list.innerHTML = '';
  for (const d of state.devices) {
    const el = tpl.content.firstElementChild.cloneNode(true);
    const sk = sideKey(d.side);
    if (sk) el.classList.add(sk);
    $('.dev-name', el).textContent = `${d.name}${d.simulated ? ' (symulacja)' : ''}`;
    $('.dev-side', el).textContent = deviceSideName(d);
    $('.dev-more', el).textContent = `, ${d.calibration ? 'skalibrowany' : 'bez kalibracji'}. Numer ${d.info?.uid ?? '?'}`;
    const conn = $('.conn', el);
    conn.textContent = { connected: 'połączony', connecting: 'łączenie…', reconnecting: 'ponowne łączenie…', disconnected: 'rozłączony' }[d.state] ?? d.state;
    conn.className = `conn ${d.state}`;
    const st = d.status;
    $('.batt', el).textContent = st ? `${st.batteryPct}%, ${(st.batteryMv / 1000).toFixed(2)} V` : '–';
    $('.fw', el).textContent = d.info ? `${d.info.fw}` : '–';
    $('.temp', el).textContent = st ? `${st.tempC.toFixed(1)} °C` : '–';
    $('.clk', el).textContent = d.clock?.valid ? `${d.clock.driftPpm.toFixed(0)} ppm, ${d.clock.bestRttMs.toFixed(0)} ms` : '–';
    $$('.side-seg button', el).forEach((b) => {
      b.classList.toggle('on', Number(b.dataset.side) === d.side);
      b.addEventListener('click', async () => {
        const s = Number(b.dataset.side);
        try {
          // the other sensor takes the opposite side
          await d.setSide(s);
          for (const o of state.devices) if (o !== d && o.side === s) await o.setSide(s === 1 ? 2 : 1);
          if (d.calibration) { d.calibration.side = s; saveCal(d.id, d.calibration); }
        } catch (e) { log(errText(e)); }
        renderDevices();
      });
    });
    $('.b-ident', el).addEventListener('click', () => d.identify(4).catch((e) => log(errText(e))));
    $('.b-disc', el).addEventListener('click', async () => {
      await d.disconnect();
      state.devices = state.devices.filter((x) => x !== d);
      renderDevices();
      updateRecordButton();
    });
    setupOta(el, d);
    list.appendChild(el);
  }
}

// ---------------------------------------------------------------- OTA UI
function setupOta(el, d) {
  const file = $('.ota-file', el), info = $('.ota-info', el), btn = $('.b-ota', el), bar = $('.progress .bar', el);
  if (!d.otaAvailable) {
    info.textContent = d.simulated ? 'Niedostępne w symulacji.' : 'Urządzenie zgłasza brak OTA (bootloader bez odpowiedniego slotu). Zobacz docs/OTA_UPDATE.md.';
    file.disabled = true;
    return;
  }
  let image = null;
  file.addEventListener('change', async () => {
    image = null;
    btn.disabled = true;
    const f = file.files[0];
    if (!f) return;
    const buf = await f.arrayBuffer();
    const g = inspectGbl(buf);
    if (!g.ok) { info.innerHTML = `<span class="bad">To nie jest poprawny plik GBL (${g.error}).</span>`; return; }
    const pidOk = g.app && g.app.productId === PRODUCT_ID;
    const newer = g.app && g.app.version > d.info.fwNum;
    info.innerHTML = `Plik: ${f.name}, ${(g.size / 1024).toFixed(0)} KiB<br>` +
      `Wersja: <b>${g.app?.versionText ?? '?'}</b> (urządzenie: ${d.info.fw}) · produkt: ${g.app?.productId ?? '?'} ${pidOk ? '<span class="ok">✓</span>' : '<span class="bad">✗ niezgodny</span>'}<br>` +
      `Podpis: ${g.signed ? '<span class="ok">obecny</span> (weryfikuje bootloader)' : '<span class="bad">brak – bootloader odrzuci</span>'}` +
      (newer ? '' : '<br><span class="bad">Wersja nie jest nowsza – urządzenie odrzuci (ochrona przed downgrade).</span>');
    if (pidOk && g.app) { image = buf; btn.disabled = false; }
  });
  btn.addEventListener('click', async () => {
    if (!image) return;
    if (state.recorder.active) { alert('Zatrzymaj nagrywanie przed aktualizacją.'); return; }
    btn.disabled = true;
    const before = d.info.fw;
    try {
      try { await d.stopStream(); } catch { /* ignore */ }
      const t0 = performance.now();
      await d.otaUpload(image, { onProgress: (p) => { bar.style.width = `${(p * 100).toFixed(1)}%`; } });
      log(`OTA: przesłano ${(image.byteLength / 1024).toFixed(0)} KiB w ${((performance.now() - t0) / 1000).toFixed(1)} s; urządzenie zweryfikowało obraz i restartuje się.`);
      info.textContent = 'Obraz zaakceptowany. Czekam na restart i ponowne połączenie…';
      const ok = await new Promise((resolve) => {
        const h = () => { d.removeEventListener('reconnected', h); resolve(true); };
        d.addEventListener('reconnected', h);
        setTimeout(() => { d.removeEventListener('reconnected', h); resolve(false); }, 90000);
      });
      if (ok) {
        const msg = `Po aktualizacji: firmware ${d.info.fw} (DIS: ${d.fwRevision}); wcześniej ${before}.`;
        info.innerHTML = d.info.fw !== before ? `<span class="ok">${msg}</span>` : `<span class="bad">${msg} Wersja się nie zmieniła.</span>`;
        log(msg);
      } else {
        info.innerHTML = '<span class="bad">Brak ponownego połączenia w 90 s. Sprawdź urządzenie (LED, USB log).</span>';
      }
    } catch (e) {
      info.innerHTML = `<span class="bad">OTA przerwane/odrzucone: ${errText(e)}. Działający firmware pozostaje bez zmian.</span>`;
      log(`OTA error: ${errText(e)}`);
    } finally {
      btn.disabled = false;
      renderDevices();
    }
  });
}

// ---------------------------------------------------------------- data path
function onPacket(dev, pkt) {
  state.recorder.onPacket(dev, pkt);
  if (state.bg && pkt.type === 1) {
    const now = hostNow(), b = state.bg;
    b.n += pkt.n; b.maxGap = Math.max(b.maxGap, now - b.last); b.last = now;
  }
  const proc = state.proc.get(dev.id);
  if (!proc) return;
  const period = 1000 / ODR_HZ[pkt.odr];
  const tHost0 = dev.devToHostMs(pkt.t0);
  if (tHost0 === null) return;
  // back-filled packets are for the recording only; live view shows current data
  if (pkt.type !== 1) return;
  const sk = sideKey(dev.side) ?? (state.devices.indexOf(dev) === 0 ? 'left' : 'right');
  const lv = state.live.get(dev.id);
  let out = null;
  for (let i = 0; i < pkt.n; i++) {
    const s = rawToUnits(pkt.raw.subarray(i * 6, i * 6 + 6));
    const t = tHost0 + i * period;
    out = proc.push(t, s.acc, s.gyr);
    if (sk === state.chartSide) {
      chartAcc.push(t, out.accB);
      chartGyr.push(t, out.gyrB);
    }
    lv.t.push(t); lv.roll.push(out.roll); lv.g.push(out.g);
    if (state.capture && performance.now() < state.capture.until) {
      const arr = state.capture.data.get(dev.id);
      if (arr) arr.push({ t, acc: s.acc, gyr: s.gyr });
    }
  }
  while (lv.t.length && lv.t[0] < lv.t[lv.t.length - 1] - 60000) { lv.t.shift(); lv.roll.shift(); lv.g.shift(); }
  if (out) {
    view.set(sk, out.q);
    const el = $(sk === 'left' ? '#edgeL' : '#edgeR');
    el.classList.remove('none');
    el.textContent = Math.abs(out.roll).toFixed(0);
  }
}

/** Fetches everything the phone missed from the sensor, with progress and duration. */
async function fillFromSensor(dev, why) {
  const t0 = hostNow();
  const show = (p) => banner(`${dev.name}: pobieram dane z czujnika… ${p}%`);
  try {
    const n = await state.recorder.backfillDevice(dev, { onProgress: (p) => show(Math.floor((100 * p.got) / p.total)) });
    const s = ((hostNow() - t0) / 1000).toFixed(1);
    state.recorder.note(`${dev.name} back-filled ${n} samples in ${s} s ${why}`);
    if (n) log(`${dev.name}: pobrano ${n} próbek z czujnika w ${s} s`);
    return n;
  } finally { banner(''); }
}

async function onReconnected(dev) {
  log(`${dev.name}: połączono ponownie`);
  state.recorder.note(`${dev.name} reconnected`);
  try {
    await dev.startStream(0);
    if (state.recorder.active) {
      await fillFromSensor(dev, 'after reconnect');
    }
  } catch (e) { log(`${dev.name}: ${errText(e)}`); }
}

// live metrics every 2 s
setInterval(() => {
  const boots = {};
  for (const d of state.devices) {
    const sk = sideKey(d.side) ?? (state.devices.indexOf(d) === 0 ? 'left' : 'right');
    const lv = state.live.get(d.id);
    if (lv && lv.t.length > 200) boots[sk] = lv;
  }
  if (state.recorder.active) {
    let n = 0, miss = 0;
    for (const r of state.recorder.recs.values()) {
      n += r.store.count;
      if (r.firstSeq !== null && r.store.count) miss += r.store.maxSeq - r.firstSeq + 1 - r.store.count;
    }
    $('#stSamples').textContent = n;
    $('#stMissing').textContent = miss;
  }
  if ((!boots.left && !boots.right) || document.hidden) return;
  const res = analyzeSession(boots);
  if (!res.ok) return;
  $('#stTurns').textContent = res.summary.turnCount;
  $('#stLR').textContent = `${res.summary.leftTurns} / ${res.summary.rightTurns}`;
  $('#stG').textContent = res.summary.peakG ? res.summary.peakG.toFixed(1) : '–';
}, 2000);

setInterval(() => {
  for (const d of state.devices) if (d.state === 'connected') d.refreshStatus?.().catch(() => {});
}, 15000);

// ---------------------------------------------------------------- recording
function updateRecordButton() {
  const b = $('#btnRecord');
  if (state.recBusy) { b.disabled = true; return; }   // START/STOP in progress
  const connected = state.devices.filter((d) => d.state === 'connected' || d.state === 'reconnecting');
  b.disabled = !state.recorder.active && connected.length === 0;
}
let recTimer = null;
function showRecording(on) {
  const b = $('#btnRecord');
  clearInterval(recTimer);
  b.classList.toggle('recording', on);
  $('.txt', b).textContent = on ? 'Stop' : 'Start';
  $('#recBadge').hidden = !on;
  if (!on) return;
  recTimer = setInterval(() => {
    const s = Math.floor((hostNow() - state.recStart) / 1000);
    const txt = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    $('#recTime').textContent = txt;
    $('#stDur').textContent = txt;
  }, 500);
}
async function storeSession(session) {
  try { processAndSummarise(session); } catch (e) { log(`Analiza sesji: ${errText(e)}`); }  // never lose raw data
  try { await sessionsDb.save(session); } catch (e) { state.recorder.pending = true; throw e; }  // journal kept, retried
  await state.recorder.clearJournal();
  log(`Zapisano sesję ${session.name}: ${session.devices.map((d) => `${d.seq.length} próbek, braki ${d.missing}`).join(' | ')}`);
}

// ---- recording left over from an app that was closed without STOP
async function savePending() {
  if (!state.recorder.pending) return;
  await storeSession(state.recorder.finishPending());
  renderPending();
}
function renderPending(meta = null) {
  $('#pendingRec').hidden = !meta;
  if (meta) $('#pendingText').textContent = `Nagranie z ${new Date(meta.startedAt).toLocaleString()} nie zostało zakończone. Połącz ten sam czujnik (${meta.recs.map((r) => r.name).join(', ')}), a aplikacja pobierze brakującą część i będzie nagrywać dalej.`;
}
async function continueRecording(dev) {
  renderPending();
  state.recStart = hostNow() - (Date.now() - state.recorder.startedAt.getTime());
  showRecording(true);
  state.recorder.note(`recording continued with ${dev.name} (app restarted or sensor re-added)`);
  log(`${dev.name}: kontynuuję przerwane nagranie`);
  await fillFromSensor(dev, 'after app restart or re-adding');
}
$('#btnPending').addEventListener('click', () => savePending().catch((e) => log(`Zapis nagrania: ${errText(e)}`)));
state.recorder.restore().then((meta) => {
  if (!meta) return;
  renderPending(meta);
  log('Znaleziono niezakończone nagranie.');
}).catch((e) => log(`Odczyt niezakończonego nagrania: ${errText(e)}`));

$('#btnRecord').addEventListener('click', async () => {
  const b = $('#btnRecord');
  if (state.recBusy) return;
  state.recBusy = true;
  b.disabled = true;
  try {
    if (!state.recorder.active) {
      await savePending();   // START erases the sensor log, so close the old recording first
      const devs = state.devices.filter((d) => d.state === 'connected');
      await state.recorder.start(devs, { odr: 0 });
      state.recStart = hostNow();
      showRecording(true);
      log(`Nagrywanie: ${devs.length} czujnik(i), logowanie do flash włączone`);
    } else {
      const off = [...state.recorder.recs.values()].filter((r) => r.device?.state !== 'connected').map((r) => r.meta.name);
      if (off.length && !confirm(`${off.join(', ')}: brak połączenia. Dane z ostatniej przerwy są jeszcze w czujniku i przepadną, jeśli zakończysz teraz. Zakończyć mimo to?`)) return;
      clearInterval(recTimer);
      $('.txt', b).textContent = 'Zapisuję…';
      const session = await state.recorder.stop(state.devices, {
        onProgress: (p) => { $('.txt', b).textContent = `Zapisuję… ${Math.floor((100 * p.got) / p.total)}%`; },
      });
      showRecording(false);
      await storeSession(session);
      // keep live stream running for the view
      for (const d of state.devices) if (d.state === 'connected') d.startStream(0).catch(() => {});
    }
  } catch (e) {
    log(`Nagrywanie: ${errText(e)}`);
  } finally {
    state.recBusy = false;
    updateRecordButton();
  }
});

/** Runs the fusion + metrics over a whole session; returns per-device processed arrays. */
function processSession(session) {
  const processed = session.devices.map((d) => {
    const bp = new BootProcessor(d.cal ?? null);
    const n = d.seq.length;
    const roll = new Float32Array(n), pitch = new Float32Array(n), g = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = rawToUnits(d.raw.subarray(i * 6, i * 6 + 6));
      const o = bp.push(d.t[i], s.acc, s.gyr);
      roll[i] = o.roll; pitch[i] = o.pitch; g[i] = o.g;
    }
    return { roll, pitch, g };
  });
  const boots = {};
  session.devices.forEach((d, i) => {
    const sk = sideKey(d.side) ?? (i === 0 ? 'left' : 'right');
    boots[sk] = { t: Array.from(d.t), roll: Array.from(processed[i].roll), g: Array.from(processed[i].g) };
  });
  return { processed, analysis: analyzeSession(boots) };
}
function processAndSummarise(session) {
  const { analysis } = processSession(session);
  session.summary = analysis.ok ? analysis.summary : null;
}

// ---------------------------------------------------------------- sessions UI
async function renderSessions() {
  const list = $('#sessionList');
  $('#sessionDetail').hidden = true;
  list.hidden = false;
  let items = [];
  try { items = await sessionsDb.list(); } catch (e) { list.innerHTML = `<h1>Sesje</h1><p class="bad">Błąd bazy: ${errText(e)}</p>`; return; }
  if (!items.length) { list.innerHTML = '<h1>Sesje</h1><div class="block">Nie ma jeszcze żadnych nagrań. Pierwsze zrobisz na karcie „Na żywo”.</div>'; return; }
  list.innerHTML = '<h1>Sesje</h1>';
  for (const s of items) {
    const el = document.createElement('button');
    el.className = 'session-item';
    const dur = `${Math.floor(s.durationS / 60)}:${String(Math.floor(s.durationS % 60)).padStart(2, '0')}`;
    el.innerHTML = `<span><span class="t">${s.name}</span><span class="fine">${dur}, skręty: ${s.summary?.turnCount ?? '–'}, czujniki: ${s.devices.length}</span></span>`;
    el.addEventListener('click', () => openSession(s.id));
    list.appendChild(el);
  }
}

const fmt = (v, d = 0) => (Number.isFinite(v) ? v.toFixed(d).replace(/^-(0(\.0+)?)$/, '$1') : '–');   // no "-0"
async function openSession(id) {
  const s = await sessionsDb.get(id);
  const { processed, analysis } = processSession(s);
  const det = $('#sessionDetail');
  $('#sessionList').hidden = true;
  det.hidden = false;
  const m = analysis.ok ? analysis.summary : null;
  const exp = (k) => (METRIC_INFO[k]?.experimental ? '<span class="exp">eksperymentalne</span>' : '');
  const metric = (label, val, key) => `<div class="metric"><span class="k">${label}${exp(key)}</span><span class="v">${val}</span></div>`;
  det.innerHTML = `
    <button class="link back" id="bBack">Wszystkie sesje</button>
    <h1 style="margin-top:4px">${s.name}</h1>
    <div class="block">${s.devices.map((d, i) => `<p style="margin:${i ? 6 : 0}px 0 0">${['Czujnik', 'Lewy', 'Prawy'][d.side] ?? 'Czujnik'}: ${d.seq.length} próbek, braki ${d.missing}, dryf zegara ${fmt(d.clock.driftPpm, 0)} ppm</p>`).join('')}</div>
    ${m ? `<div class="block metrics">
      ${metric('Skręty', `${m.turnCount} <small>(L ${m.leftTurns} / P ${m.rightTurns})</small>`, 'turnCount')}
      ${metric('Śr. czas skrętu', `${fmt(m.meanTurnDuration, 2)} s`, 'turnDuration')}
      ${metric('Maks. kąt L / P', `${fmt(m.maxEdgeL)}° / ${fmt(m.maxEdgeR)}°`, 'maxEdge')}
      ${metric('Symetria nóg', `${fmt(m.legSymmetry, 0)} %`, 'symmetry')}
      ${metric('Symetria skrętów L/P', `${fmt(m.turnSymmetry, 0)} %`, 'symmetry')}
      ${metric('Szybkość zmiany krawędzi', `${fmt(m.meanEdgeChangeRate)} °/s`, 'edgeChangeRate')}
      ${metric('Opóźnienie P względem L', `${fmt(m.meanEdgeLagMs)} ms`, 'edgeLag')}
      ${metric('Maks. przeciążenie', `${fmt(m.peakG, 1)} g`, 'peakG')}
      ${metric('Rytm (zmienność)', `${fmt(m.rhythmCV, 0)} %`, 'rhythm')}
      ${metric('Płynność', `${fmt(m.smoothness * 100, 0)}/100`, 'smoothness')}
    </div>` : `<div class="block">Za mało danych do analizy (${analysis.reason}).</div>`}
    <div class="block"><div class="chart-label">Kąt wychylenia, ° <i class="sl">lewy</i><i class="sr">prawy</i></div>
    <canvas id="sessChart" class="chart tall"></canvas>
    <p class="fine">Kąty są szacowane względem pionu. Nacisk na narty i balans ciała nie są mierzone. Wskaźniki eksperymentalne nie zostały jeszcze sprawdzone na stoku.</p>
    <div class="row space actions"><button class="btn primary" id="bCsv">Eksport CSV</button><button class="link danger" id="bDel">Usuń sesję</button></div></div>`;
  $('#bBack').addEventListener('click', renderSessions);
  $('#bDel').addEventListener('click', async () => {
    if (!confirm('Usunąć tę sesję z telefonu? Tej operacji nie można cofnąć.')) return;
    await sessionsDb.delete(id);
    renderSessions();
  });
  $('#bCsv').addEventListener('click', () => exportCsv(s, processed));
  const series = s.devices.map((d, i) => ({ t: d.t, values: processed[i].roll, color: css(d.side === 2 ? '--right' : '--left') }));
  const t = s.devices.reduce((a, d) => (d.t.length > a.length ? d.t : a), []);
  window.scrollTo(0, 0);
  drawSessionChart($('#sessChart'), { t, series, unit: '°', markers: (analysis.turns ?? []).map((x) => ({ t0: x.tStart, t1: x.tEnd })) });
}

async function exportCsv(session, processed) {
  const csv = sessionToCsv(session, processed);
  const name = `edgemaster_${session.startedAt.replace(/[:.]/g, '-')}.csv`;
  if (native) {
    try { await native.shareText(name, csv); } catch (e) { if (!/cancel/i.test(errText(e))) log(`Eksport CSV: ${errText(e)}`); }
    return;
  }
  const file = new File([csv], name, { type: 'text/csv' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch { /* fall back */ }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// ---------------------------------------------------------------- calibration wizard
const CAL_STEPS = [
  { id: 'side', title: 'Przypisanie stron', text: 'Stań na obu nogach. Po starcie odliczania unieś LEWĄ nogę i potrząsaj nią przez 3 s.', dur: 3, motion: 'lift-left', needs2: true },
  { id: 'static', title: 'Bezruch', text: 'Stań prosto na płaskim terenie, narty płasko. Nie ruszaj się przez 3 s.', dur: 3, motion: 'still' },
  { id: 'roll', title: 'Kołysanie na krawędziach', text: 'Przechylaj obie narty na krawędzie: w lewo i w prawo, kilka razy, przez 5 s (obrót wokół osi narty).', dur: 5, motion: 'rock' },
  { id: 'tip', title: 'Uniesienie dzioba', text: 'Unieś dziób narty (pięta zostaje na ziemi) i opuść. Najpierw lewa, potem prawa narta. 6 s.', dur: 6, motion: 'tip' },
];
let calRes = null;

function renderCalSteps(active = -1) {
  $('#calSteps').innerHTML = CAL_STEPS.map((s, i) => `<li class="${i < active ? 'done' : i === active ? 'active' : ''}">${s.title}</li>`).join('');
}
renderCalSteps();

function renderCalStatus() {
  const el = $('#calStatus');
  if (!state.devices.length) { el.innerHTML = '<p>Najpierw połącz czujniki na karcie „Czujniki”.</p>'; return; }
  el.innerHTML = '<h2>Stan kalibracji</h2>' + state.devices.map((d) => {
    const c = d.calibration;
    return `<p>${d.name} (${deviceSideName(d).toLowerCase()}): ${c ? `zapisana ${new Date(c.time * 1000).toLocaleString()}` : 'brak, kąty liczone w osiach czujnika'}</p>`;
  }).join('');
}

function capture(seconds, motion) {
  const devs = state.devices.filter((d) => d.state === 'connected');
  for (const d of devs) d.simulateMotion?.(motion);
  state.capture = { until: performance.now() + seconds * 1000, data: new Map(devs.map((d) => [d.id, []])) };
  return new Promise((resolve) => setTimeout(() => {
    const data = state.capture.data;
    state.capture = null;
    for (const d of devs) d.simulateMotion?.('ski');
    resolve(data);
  }, seconds * 1000 + 150));
}

async function countdown(panel, step) {
  for (let i = 3; i > 0; i--) {
    panel.innerHTML = `<div class="big">${step.title}</div><p>${step.text}</p><div class="countdown">${i}</div>`;
    await new Promise((r) => setTimeout(r, 1000));
  }
  panel.innerHTML = `<div class="big">${step.title}</div><p>${step.text}</p><div class="countdown">Teraz</div>`;
}

$('#btnCalReset').addEventListener('click', () => {
  if (!confirm('Usunąć kalibrację wszystkich połączonych czujników?')) return;
  for (const d of state.devices) {
    localStorage.removeItem(`cal:${d.id}`);
    d.calibration = null;
    state.proc.get(d.id)?.setCalibration(null);
  }
  renderCalStatus();
  renderDevices();
});

$('#btnCalStart').addEventListener('click', async () => {
  const devs = state.devices.filter((d) => d.state === 'connected');
  const panel = $('#calPanel');
  if (!devs.length) { panel.textContent = 'Najpierw połącz czujnik(i).'; return; }
  const btn = $('#btnCalStart');
  btn.disabled = true;
  calRes = new Map(devs.map((d) => [d.id, {}]));
  try {
    for (const d of devs) { if (!d.streaming) await d.startStream(0); }
    for (let si = 0; si < CAL_STEPS.length; si++) {
      const step = CAL_STEPS[si];
      if (step.needs2 && devs.length < 2) continue;
      renderCalSteps(si);
      let ok = false;
      for (let attempt = 0; attempt < 3 && !ok; attempt++) {
        await countdown(panel, step);
        const data = await capture(step.dur, step.motion);
        ok = evaluateStep(step, devs, data, panel);
        if (!ok) {
          panel.innerHTML += '<p class="bad">Powtórzę ten krok za 3 s…</p>';
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
      if (!ok) throw new Error(`Krok „${step.title}” nie powiódł się 3 razy.`);
    }
    renderCalSteps(CAL_STEPS.length);
    // save
    for (const d of devs) {
      const r = calRes.get(d.id);
      const c = { R: r.pitch.R, gyroBias: r.static.gyroBias, side: d.side, time: Math.floor(Date.now() / 1000) };
      d.calibration = c;
      saveCal(d.id, c);
      state.proc.get(d.id).setCalibration(c);
      state.proc.get(d.id).reset();
      try { await d.writeCalibration(cal.packCalibration(c)); } catch (e) { log(`zapis kalibracji do czujnika: ${errText(e)}`); }
    }
    panel.innerHTML = '<div class="big ok">Kalibracja zapisana</div><p class="fine">Zapisano w czujnikach (NVM) i w telefonie.</p>';
  } catch (e) {
    panel.innerHTML = `<div class="big bad">Kalibracja przerwana</div><p>${errText(e)}</p>`;
  } finally {
    btn.disabled = false;
    renderCalStatus();
    renderDevices();
  }
});

function evaluateStep(step, devs, data, panel) {
  const lines = [];
  let allOk = true;
  if (step.id === 'side') {
    const [a, b] = devs;
    const r = cal.sideStep(data.get(a.id), data.get(b.id));
    if (r.ok) {
      const left = r.moved === 0 ? a : b, right = r.moved === 0 ? b : a;
      left.setSide(1).catch(() => {});
      right.setSide(2).catch(() => {});
      left.side = 1; right.side = 2;
      lines.push(`<span class="ok">Lewy: ${left.name}, prawy: ${right.name}</span> (stosunek ruchu ${r.ratio.toFixed(1)})`);
    } else { allOk = false; lines.push(`<span class="bad">${r.reason}</span>`); }
  }
  for (const d of devs) {
    if (step.id === 'side') break;
    const samples = data.get(d.id) ?? [];
    const res = calRes.get(d.id);
    let r;
    if (step.id === 'static') r = res.static = cal.staticStep(samples);
    if (step.id === 'roll') r = res.roll = cal.rollStep(samples, res.static);
    if (step.id === 'tip') {
      const dt = samples.length > 1 ? (samples[samples.length - 1].t - samples[0].t) / 1000 / (samples.length - 1) : 0.0096;
      r = res.pitch = cal.pitchStep(samples, res.roll, res.static, dt);
    }
    if (!r.ok) allOk = false;
    lines.push(`${d.name}: ${r.ok ? '<span class="ok">OK</span>' : `<span class="bad">${r.reason}</span>`} <span class="fine">(${samples.length} próbek)</span>`);
  }
  panel.innerHTML = `<div class="big">${step.title}</div>` + lines.map((l) => `<div>${l}</div>`).join('');
  return allOk;
}

// ---------------------------------------------------------------- background / lock screen
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'hidden') {
    state.recorder.note('app hidden (screen locked / background)');
    const now = hostNow();
    state.bg = { since: now, n: 0, last: now, maxGap: 0 };
    state.recorder.flush();
    if (state.recorder.active) log(native ? 'Aplikacja w tle – odbieram dane dalej.' : 'Ekran zablokowany/aplikacja w tle – czujniki buforują dane we flash.');
    return;
  }
  const b = state.bg;
  state.bg = null;
  if (state.recBusy) return;     // STOP already fetches what is missing
  if (!state.recorder.active) return;
  if (b) {
    const now = hostNow();
    const txt = `${b.n} samples received live in ${((now - b.since) / 1000).toFixed(0)} s hidden, longest pause ${(Math.max(b.maxGap, now - b.last) / 1000).toFixed(1)} s`;
    state.recorder.note(txt);
    log(`W tle: ${b.n} próbek na żywo w ${((now - b.since) / 1000).toFixed(0)} s, najdłuższa przerwa ${(Math.max(b.maxGap, now - b.last) / 1000).toFixed(1)} s`);
  }
  state.recorder.note(`app visible (sensors: ${state.devices.map((d) => `${d.name} ${d.state}`).join(', ')})`);
  banner('Wznowiono – uzupełniam dane z buforów czujników…');
  for (const d of state.devices) {
    if (d.state !== 'connected') continue;
    try {
      await d.startStream(0);
      await fillFromSensor(d, 'after returning from background');
    } catch (e) { log(`${d.name}: ${errText(e)}`); }
  }
  banner('');
});

// ---------------------------------------------------------------- app update (iPhone app only)
if (native?.update) {
  const upd = native.update, text = $('#updText'), btn = $('#btnUpd'), bar = $('#updBar');
  let found = null, busy = false, lastCheck = 0, cur = '?';
  $('#updCard').hidden = false;
  const check = async (manual) => {
    if (busy) return;
    busy = true;
    lastCheck = Date.now();
    try {
      cur = (await upd.current()).id;
      if (manual) text.textContent = 'Sprawdzam…';
      const r = await upd.check();
      found = r.available && !r.needsIpa ? r : null;
      text.textContent = !r.available ? `Masz najnowszą wersję (${cur}).`
        : r.needsIpa ? `Wersja ${r.id} wymaga ponownej instalacji z komputera (Sideloadly).`
          : `Dostępna wersja ${r.id}${r.note ? `: ${r.note}` : ''}. Obecna: ${cur}.`;
      btn.textContent = found ? 'Pobierz i włącz' : 'Sprawdź aktualizacje';
      if (found && !manual) { log(`Dostępna nowa wersja aplikacji ${r.id} (karta Czujniki).`); if (!state.recorder.active) banner('Dostępna nowa wersja aplikacji – karta „Czujniki”.'); }
    } catch (e) {
      text.textContent = `Obecna wersja: ${cur}. ${manual ? `Nie udało się sprawdzić: ${errText(e)}` : 'Brak połączenia z internetem.'}`;
    } finally { busy = false; }
  };
  btn.addEventListener('click', async () => {
    if (!found) { await check(true); return; }
    if (state.recorder.active) { alert('Najpierw zakończ nagrywanie.'); return; }
    if (busy) return;
    busy = true; btn.disabled = true; bar.hidden = false;
    try {
      text.textContent = 'Pobieram…';
      // the page is about to reload: release the sensors, otherwise they stay connected and invisible
      for (const d of state.devices) await d.disconnect().catch(() => {});
      await upd.install(found.manifest, (p) => { $('.bar', bar).style.width = `${(p * 100).toFixed(0)}%`; });
    } catch (e) {
      text.textContent = `Aktualizacja nieudana: ${errText(e)}. Dotychczasowa wersja działa dalej.`;
      log(`Aktualizacja aplikacji: ${errText(e)}`);
    } finally { busy = false; btn.disabled = false; bar.hidden = true; }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - lastCheck > 600000) check(false); });
  check(false);
}
if (!window.isSecureContext && !native) banner('Strona nie jest otwarta przez HTTPS – Web Bluetooth będzie niedostępny.');
const APP_BUILD = '2026-12-22g';  // bump on changes: confirms the phone loaded the new code
log(`EdgeMaster ${native ? 'iPhone' : 'web app'} gotowa (build ${APP_BUILD}, ${navigator.userAgent.match(/(Bluefy|Edg|Chrome|Safari)\/[\d.]+/g)?.join(' ') ?? 'unknown browser'}).`);
// Last line on purpose: a downloaded version becomes permanent only if the script got this far.
native?.update?.booted().then((r) => {
  if (r === 'updated') log(`Aktualizacja do ${APP_BUILD} zakończona.`);
  if (r === 'failed') log('Nowa wersja nie uruchomiła się – przywrócono poprzednią.');
}).catch((e) => log(`Zatwierdzenie aktualizacji: ${errText(e)}`));
