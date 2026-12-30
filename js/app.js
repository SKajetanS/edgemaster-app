// EdgeMaster web app - UI glue. All signal processing lives in ../algorithms (UI-free).
import { EdgeMasterDevice, errText } from './device.js';
import { SimDevice, simGps } from './sim.js';
import { GpsLogger, gpsSource } from './gps.js';
import { TrackMap, EDGE_STEPS, LIFT } from './map.js';
import { BASES } from './tiles.js';
import { openMap3d } from './map3d.js';
import { EXERCISES, LiveCoach, Voice, results, sections, settings } from './coach.js';
import { BOARD_EXERCISES, COACH, makeSection } from '../algorithms/coach.js';
import { fromLocal } from '../algorithms/maptiles.js';
import { analyzeTrack, notSkiing, turnRadii } from '../algorithms/gps.js';
import { estimatePath } from '../algorithms/path.js';
import { snowAngles, flexInTurns } from '../algorithms/slope.js';
import { exampleSession } from '../algorithms/simrun.js';
import { Replay } from './replay.js';
import { Recorder, sessionsDb, sessionToCsv, recordingJournal } from './recorder.js';
import { StripChart, drawSessionChart } from './charts.js';
import { BootView } from './boot3d.js';
import { ACC_LSB_G, BootProcessor, rawToUnits } from '../algorithms/pipeline.js';
import { hostNow } from '../algorithms/timesync.js';
import { analyzeSession, METRIC_INFO } from '../algorithms/skimetrics.js';
import * as cal from '../algorithms/calibration.js';
import { activities } from '../algorithms/activity.js';
import { boardSummary, boardTurns, forStance, toeSide, wayWithoutFlips } from '../algorithms/snowboard.js';
import { findTricks } from '../algorithms/tricks.js';
import { ODR_HZ, inspectGbl, SIDE, STATE, PRODUCT_ID } from '../protocol/protocol.js';

// Set by ios-app/src/native.js inside the iPhone app; undefined in a browser.
const native = window.EdgeMasterNative ?? null;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const sideKey = (s) => (s === SIDE.LEFT ? 'left' : s === SIDE.RIGHT ? 'right' : null);

/** Skis or a snowboard, chosen by the user; a stored ride keeps its own. */
const gear = {
  get board() { return localStorage.getItem('em.sport') === 'board'; },
  get stance() { return localStorage.getItem('em.stance') === 'goofy' ? 'goofy' : 'regular'; },
  get goofy() { return this.stance === 'goofy'; },
  get exercises() { return this.board ? BOARD_EXERCISES : EXERCISES; },
  sidecutKey: () => (gear.board ? 'sidecut:board' : 'sidecut'),
};
const ALL_EXERCISES = { ...EXERCISES, ...BOARD_EXERCISES };
function newCount(from) { return { from, until: 0, left: 0, right: 0, g: 0, turns: [], yaw: { left: { t: [], yaw: [] }, right: { t: [], yaw: [] } }, at: 0 }; }
const state = {
  devices: [],                 // EdgeMasterDevice | SimDevice
  proc: new Map(),             // device.id -> BootProcessor
  live: new Map(),             // device.id -> {t:[], roll:[], g:[]} rolling 60 s for live metrics
  chartSide: 'left',
  recorder: new Recorder(),
  recStart: 0,
  capture: null,               // calibration capture {until, data: Map(id -> samples[])}
  count: newCount(Infinity),   // turns of the current recording; from = Infinity: not counting
  paused: new Set(),           // sensors told to stop measuring while the app is not on screen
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
let bannerTimer = null;
function banner(text, seconds = 0) {
  const b = $('#banner');
  clearTimeout(bannerTimer);
  b.hidden = !text;
  b.textContent = text || '';
  if (text && seconds) bannerTimer = setTimeout(() => banner(''), seconds * 1000);
}

// ---------------------------------------------------------------- tabs
function showTab(name) {
  const main = { cal: 'dev', coach: 'live', map: 'live' }[name] ?? name;   // pages opened from a tab
  $$('.tabbar button').forEach((x) => x.classList.toggle('on', x.dataset.tab === main));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${name}`));
  replay?.toggle(false);
  if (name === 'sessions') renderSessions();
  if (name === 'cal') renderCalStatus();
  if (name === 'coach') renderCoach();
  if (name === 'map') openLiveMap(); else closeLiveMap();
  window.scrollTo(0, 0);
}
$$('.tabbar button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
$$('[data-go]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.go)));

// ---------------------------------------------------------------- charts / 3D
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const accColors = [css('--x'), css('--y'), css('--z')];
const chartAcc = new StripChart($('#chartAcc'), { series: accColors.map((c, i) => ({ label: 'xyz'[i], color: c })), range: [-2, 2], unit: 'g' });
const chartGyr = new StripChart($('#chartGyr'), { series: accColors.map((c, i) => ({ label: 'xyz'[i], color: c })), range: [-200, 200], unit: '°/s' });
const view = new BootView($('#boot3d'), () => { const t = $('.stage-top'); return t.offsetTop + t.offsetHeight; });
view.showcase(true);
view.setRig(gear.board ? { goofy: gear.goofy } : null);
$$('#chartSide button').forEach((b) => b.addEventListener('click', () => {
  state.chartSide = b.dataset.side;
  $$('#chartSide button').forEach((x) => x.classList.toggle('on', x === b));
  chartAcc.clear(); chartGyr.clear();
}));
$('#signals').addEventListener('toggle', () => { chartAcc.dirty = chartGyr.dirty = true; });

let replay = null;               // of the opened run
function frame(now) {
  chartAcc.draw();
  chartGyr.draw();
  view.draw();
  replay?.frame(now);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// ---------------------------------------------------------------- calibration storage
// The axes of a ski and of a snowboard are different, so each has its own calibration. The sensor
// keeps only the last one, the phone keeps both.
const calKey = (uid, board) => `cal:${uid}${board ? ':board' : ''}`;
function loadCal(uid, board = gear.board) {
  try { return JSON.parse(localStorage.getItem(calKey(uid, board))); } catch { return null; }
}
function saveCal(uid, c) { localStorage.setItem(calKey(uid, c.board), JSON.stringify(c)); }

// ---------------------------------------------------------------- devices
/** The sensor has not moved for minutes and stopped measuring; it goes on by itself (fw 0.1.6). */
const isStill = (d) => d.state === 'connected' && !!(d.status?.state & STATE.STILL);
function deviceSideName(d) { return d.side === 1 ? 'Lewy' : d.side === 2 ? 'Prawy' : 'Nieprzypisany'; }

async function addDevice(dev) {
  if (state.devices.includes(dev)) { log(`${dev.name}: ten czujnik jest już dodany`); return; }
  dev.addEventListener('log', (e) => log(e.detail.msg));
  dev.addEventListener('state', () => { renderDevices(); updateRecordButton(); });
  dev.addEventListener('status', () => { if (isStill(dev)) state.proc.get(dev.id)?.reset(); renderDevices(); });
  dev.addEventListener('packet', (e) => onPacket(dev, e.detail.pkt));
  dev.addEventListener('reconnected', () => onReconnected(dev));
  dev.addEventListener('restarted', (e) => {
    state.proc.get(dev.id)?.reset();
    if (state.live.has(dev.id)) state.live.set(dev.id, { t: [], roll: [], acc: [[], [], []] });
    if (state.recorder.sensorRestarted(dev, e.detail.clock)) banner(`${dev.name} był wyłączony. Przejazd ma jego dane tylko do tej chwili.`, 10);
  });
  dev.addEventListener('state', (e) => { if (e.detail.state === 'reconnecting') state.recorder.note(`${dev.name} disconnected`); });
  dev.addEventListener('event', (e) => { if (e.detail.ev === 3) log(`${dev.name}: bufor flash zawinięty (najstarsze dane nadpisane)`); });
  await dev.connect();
  // calibration: device blob first (travels with the sensor), else local copy
  let c = null;
  try { c = cal.unpackCalibration(await dev.readCalibration()); } catch { /* old fw */ }
  if (c && !cal.isRotation(c.R, 1e-2)) c = null;
  if (c && !(loadCal(dev.id, c.board)?.time > c.time)) saveCal(dev.id, c);
  const side = c?.side;
  if (!c || !!c.board !== gear.board) c = loadCal(dev.id);
  dev.calibration = c && cal.isRotation(c.R, 1e-2) ? forStance(c, gear.stance) : null;
  if (dev.side === 0 && (dev.calibration?.side || side)) {
    try { await dev.setSide(dev.calibration?.side || side); } catch { /* keep unassigned */ }
  }
  state.proc.set(dev.id, new BootProcessor(dev.calibration));
  state.live.set(dev.id, { t: [], roll: [], acc: [[], [], []] });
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
    banner(`${dev.name}: łączę…`);
    await addDevice(dev);
    banner('');
  } catch (e) {
    if (!dev && !EdgeMasterDevice.supported()) banner('Ta przeglądarka nie obsługuje Bluetooth. Użyj aplikacji EdgeMaster albo Bluefy.', 8);
    if (!dev) log(`Nie wybrano czujnika (${errText(e)})`);
    else {
      log(`Błąd połączenia: ${errText(e)}`);
      banner(`Nie udało się połączyć z ${dev.name}. Podejdź bliżej i spróbuj jeszcze raz.`, 8);
      dev.disconnect().catch(() => {});
    }
  }
});
$('#btnSim').addEventListener('click', async () => {
  const n = state.devices.filter((d) => d.simulated).length;
  if (n >= 2) return;
  await addDevice(new SimDevice(n === 0 ? 1 : 2));
  log('Dodano symulowany czujnik (dane syntetyczne).');
});
$('#btSupport').textContent = EdgeMasterDevice.supported()
  ? (native ? 'Aplikacja iPhone: Bluetooth działa także przy zablokowanym ekranie.' : 'Web Bluetooth dostępny. Na iPhonie użyj przeglądarki Bluefy.')
  : 'Ta przeglądarka nie obsługuje Web Bluetooth. Na iPhonie otwórz stronę w Bluefy; na PC w Chrome/Edge.';

const GAUGE_MAX = 80;   // degrees at the end of the scale
const gauge = (deg) => Math.min(Math.abs(deg), GAUGE_MAX) / GAUGE_MAX;
/** The big angles never show an old value as if it were current. */
function renderSides() {
  $('#angles').hidden = !state.devices.length;
  $('#noSensors').hidden = state.devices.length > 0;
  view.showcase(!state.devices.length);
  $('#simBadge').hidden = !state.devices.some((d) => d.simulated);
  for (const sk of ['left', 'right']) {
    const d = state.devices.find((x, i) => (sideKey(x.side) ?? (i === 0 ? 'left' : 'right')) === sk);
    if (d?.state === 'connected' && !isStill(d)) continue;
    const S = sk === 'left' ? 'L' : 'R', el = $(`#edge${S}`);
    el.classList.add('none');
    el.textContent = d ? (isStill(d) ? 'śpi' : 'brak sygnału') : 'brak czujnika';
    $(`#fill${S}`).style.transform = 'scaleX(0)';
    $(`#peak${S}`).hidden = true;
    view.clear(sk);
  }
}

// One panel per sensor, updated in place: an open section or a firmware upload in
// progress must survive the status message that arrives every 15 s.
const devPanels = new Map();
function devicePanel(d) {
  const el = $('#tplDevice').content.firstElementChild.cloneNode(true);
  $$('.side-seg button', el).forEach((b) => b.addEventListener('click', async () => {
    const s = Number(b.dataset.side);
    try {
      // the other sensor takes the opposite side
      await d.setSide(s);
      for (const o of state.devices) if (o !== d && o.side === s) await o.setSide(s === 1 ? 2 : 1);
      if (d.calibration) { d.calibration.side = s; saveCal(d.id, d.calibration); }
    } catch (e) { log(errText(e)); }
    renderDevices();
  }));
  $('.b-ident', el).addEventListener('click', () => d.identify(4).catch((e) => log(errText(e))));
  $('.b-disc', el).addEventListener('click', async () => {
    await d.disconnect();
    state.devices = state.devices.filter((x) => x !== d);
    renderDevices();
    updateRecordButton();
  });
  setupOta(el, d);
  return el;
}

function renderDevices() {
  renderSides();
  const list = $('#deviceList');
  for (const [d, el] of devPanels) if (!state.devices.includes(d)) { el.remove(); devPanels.delete(d); }
  for (const d of state.devices) {
    if (!devPanels.has(d)) { devPanels.set(d, devicePanel(d)); list.appendChild(devPanels.get(d)); }
    const el = devPanels.get(d), st = d.status;
    $('.dev-name', el).textContent = `${d.name}${d.simulated ? ' (symulacja)' : ''}`;
    const conn = $('.conn', el);
    conn.textContent = isStill(d) ? 'Śpi, obudzi się od ruchu' : { connected: 'Połączony', connecting: 'Łączę…', reconnecting: 'Łączę ponownie…', disconnected: 'Rozłączony' }[d.state] ?? d.state;
    conn.className = `conn ${d.state}`;
    $('.batt', el).innerHTML = st ? `${st.batteryPct}%<small>bateria</small>` : '';
    $('.volt', el).textContent = st ? `${(st.batteryMv / 1000).toFixed(2)} V` : '–';
    $('.fw', el).textContent = d.info ? `${d.info.fw}` : '–';
    $('.temp', el).textContent = st ? `${st.tempC.toFixed(1)} °C` : '–';
    $('.clk', el).textContent = d.clock?.valid ? `${d.clock.driftPpm.toFixed(0)} ppm, ${d.clock.bestRttMs.toFixed(0)} ms` : '–';
    $('.uid', el).textContent = d.info?.uid ?? '–';
    const up = $('.b-fwnew', el);
    up.hidden = !d.otaAvailable || !d.info || d.info.fwNum >= FW_NEW.num;
    $('.exp', up).textContent = `wersja ${FW_NEW.text}, teraz jest ${d.info?.fw}`;
    $$('.side-seg button', el).forEach((b) => b.classList.toggle('on', Number(b.dataset.side) === d.side));
  }
  const todo = state.devices.filter((d) => !d.calibration).length;
  $('#calShort').textContent = !state.devices.length ? '' : todo ? 'do zrobienia' : 'gotowa';
}

// ---------------------------------------------------------------- OTA UI
/** Newest firmware, delivered with the app. */
const FW_NEW = { text: '0.1.6', num: 0x000106, url: 'fw/edgemaster-0.1.6.gbl' };
function setupOta(el, d) {
  const file = $('.ota-file', el), info = $('.ota-info', el), btn = $('.b-ota', el), bar = $('.progress .bar', el);
  if (!d.otaAvailable) {
    info.textContent = d.simulated ? 'Niedostępne w symulacji.' : 'Urządzenie zgłasza brak OTA (bootloader bez odpowiedniego slotu). Zobacz docs/OTA_UPDATE.md.';
    file.disabled = true;
    return;
  }
  let image = null, uploading = false;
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
  $('.b-fwnew', el).addEventListener('click', async () => {
    const bat = d.status?.batteryPct ?? 100;
    if (d.state !== 'connected') { banner(`${d.name}: najpierw połącz czujnik.`, 6); return; }
    if (bat < 20) { banner(`${d.name}: bateria ${bat}%. Naładuj czujnik przed aktualizacją.`, 8); return; }
    if (!confirm(`Wgrać wersję ${FW_NEW.text} do ${d.name}? To wersja próbna. Trwa kilka minut: trzymaj telefon przy czujniku i nie wyłączaj go. Powrót do starszej wersji wymaga kabla USB.`)) return;
    $('details', el).open = true;
    try {
      const r = await fetch(FW_NEW.url);
      if (!r.ok) throw new Error(`brak pliku (${r.status})`);
      const buf = await r.arrayBuffer(), g = inspectGbl(buf);
      if (!g.ok || !g.signed || g.app?.productId !== PRODUCT_ID || g.app.version !== FW_NEW.num) throw new Error('plik jest uszkodzony');
      image = buf;
    } catch (e) { info.innerHTML = `<span class="bad">Nie udało się wczytać firmware: ${errText(e)}</span>`; return; }
    await upload();
  });
  const upload = async () => {
    if (!image || uploading) return;
    if (state.recorder.active) { alert('Zatrzymaj nagrywanie przed aktualizacją.'); return; }
    uploading = true;
    btn.disabled = $('.b-fwnew', el).disabled = true;
    info.textContent = 'Przesyłam…';
    const before = d.info.fw;
    try {
      try { await d.stopStream(); } catch { /* ignore */ }
      const t0 = performance.now();
      await d.otaUpload(image, { onProgress: (p) => { bar.style.width = `${(p * 100).toFixed(1)}%`; info.textContent = p < 1 ? `Przesyłam… ${Math.floor(p * 100)}%` : 'Czujnik sprawdza plik…'; } });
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
      uploading = false;
      btn.disabled = $('.b-fwnew', el).disabled = false;
      renderDevices();
    }
  };
  btn.addEventListener('click', upload);
}

// ---------------------------------------------------------------- data path
function onPacket(dev, pkt) {
  if (!state.devices.includes(dev)) return;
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
  let out = null, yaw = 0, yawN = 0;
  const path = state.recorder.active ? state.count.yaw[sk] : null;
  for (let i = 0; i < pkt.n; i++) {
    const s = rawToUnits(pkt.raw.subarray(i * 6, i * 6 + 6));
    const t = tHost0 + i * period;
    out = proc.push(t, s.acc, s.gyr);
    if (sk === state.chartSide) {
      chartAcc.push(t, out.accB);
      chartGyr.push(t, out.gyrB);
    }
    yaw += out.yawRate; yawN++;
    if (path && (yawN === 5 || i === pkt.n - 1)) { path.t.push(t); path.yaw.push(yaw / yawN); yaw = yawN = 0; }   // shape of the path on the live map
    lv.t.push(t); lv.roll.push(out.roll); s.acc.forEach((x, k) => lv.acc[k].push(x));
    if (state.capture && performance.now() < state.capture.until) {
      const arr = state.capture.data.get(dev.id);
      if (arr) arr.push({ t, acc: s.acc, gyr: s.gyr });
    }
  }
  live?.tick(hostNow());
  if (state.bg && state.recorder.active && hostNow() - state.count.at > 20000) countTurns(recentBoots());   // locked screen: nothing is drawn, but turns go on
  while (lv.t.length && lv.t[0] < lv.t[lv.t.length - 1] - 60000) { lv.t.shift(); lv.roll.shift(); lv.acc.forEach((a) => a.shift()); }
  if (out) {
    view.set(sk, out.q);
    const S = sk === 'left' ? 'L' : 'R', el = $(`#edge${S}`);
    el.classList.remove('none');
    el.textContent = Math.abs(out.roll).toFixed(0);
    $(`#fill${S}`).style.transform = `scaleX(${gauge(out.roll).toFixed(3)})`;
    if (gear.board) $('#edgeName').textContent = Math.abs(out.roll) < 5 ? 'płasko' : (out.roll > 0) === (toeSide(gear.stance) === 'right') ? 'palce' : 'pięty';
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
    if (document.hidden && !state.recorder.active) { state.paused.add(dev); await dev.stopStream(); return; }
    await state.recorder.keepLogging(dev);
    await dev.startStream(0);
    if (state.recorder.active) {
      await fillFromSensor(dev, 'after reconnect');
    }
  } catch (e) { log(`${dev.name}: ${errText(e)}`); }
}

/** The buffers hold the last 60 s only, so finished turns are added up as they appear. */
function countTurns(boots) {
  const c = state.count;
  c.at = hostNow();
  const res = analyzeSession(boots);
  if (!res.ok) return false;
  for (const x of res.turns) {
    if (x.tEnd <= c.until + 200 || x.tStart < c.from) continue;
    c.until = x.tEnd;
    c[x.dir]++;
    c.g = Math.max(c.g, x.peakG);
    c.turns.push({ tStart: x.tStart, tEnd: x.tEnd, maxEdgeL: x.maxEdgeL, maxEdgeR: x.maxEdgeR });
  }
  return true;
}
function recentBoots() {
  const boots = {};
  for (const d of state.devices) {
    const sk = sideKey(d.side) ?? (state.devices.indexOf(d) === 0 ? 'left' : 'right');
    const lv = state.live.get(d.id);
    if (lv && lv.t.length > 200) boots[sk] = lv;
  }
  return boots;
}
// live metrics every 2 s
setInterval(() => {
  const boots = recentBoots();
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
  for (const [sk, S] of [['left', 'L'], ['right', 'R']]) {
    const el = $(`#peak${S}`), on = boots[sk] && !$(`#edge${S}`).classList.contains('none');
    el.hidden = !on;
    if (on) el.style.setProperty('--at', `${(100 * gauge(boots[sk].roll.reduce((m, x) => Math.max(m, Math.abs(x)), 0))).toFixed(1)}%`);
  }
  if (!countTurns(boots)) return;
  const c = state.count;
  $('#stTurns').textContent = c.left + c.right;
  $('#stLR').textContent = gear.board && !gear.goofy ? `${c.right} / ${c.left}` : `${c.left} / ${c.right}`;   // board: toes / heels
  $('#stG').textContent = c.g ? c.g.toFixed(1) : '–';
}, 2000);

setInterval(() => {
  for (const d of state.devices) if (d.state === 'connected') d.refreshStatus?.().catch(() => {});
}, 15000);

// ---------------------------------------------------------------- position (only while recording)
const phoneGps = gpsSource(native);
const gps = new GpsLogger((f) => {
  if (state.recorder.active && !state.recorder.gps.length) log(`GPS: pierwsza pozycja, dokładność ${f.acc.toFixed(0)} m`);
  state.recorder.addFix(f);
  live?.fix(f);
}, (e) => {
  log(`GPS: ${errText(e)}`);
  state.recorder.note(`gps error: ${errText(e)}`);
  if (!e.denied) return;                 // no reception yet: the receiver keeps trying
  gps.stop();
  $('#gpsNote').textContent = 'brak zgody na lokalizację w ustawieniach telefonu';
  $('#btnLocSet').hidden = !native?.gps?.openSettings;
  banner('Nagrywam bez trasy: aplikacja nie ma zgody na lokalizację.', 8);
});
function startGps() {
  const sim = state.devices.length > 0 && state.devices.every((d) => d.simulated);
  const source = sim ? simGps : phoneGps;
  if (!source || !$('#gpsOn').checked) return;
  $('#gpsNote').textContent = 'tylko w czasie nagrywania';
  $('#btnLocSet').hidden = true;
  gps.start(source);
}
const readSidecut = () => { const v = parseFloat(($('#sidecut').value || '').replace(',', '.')); return v >= 5 && v <= 60 ? v : null; };
$('#gpsOn').checked = !!phoneGps && localStorage.getItem('gps') !== 'off';
$('#gpsOn').disabled = !phoneGps;
if (!phoneGps) $('#gpsNote').textContent = native ? 'wymaga nowej instalacji aplikacji (kablem)' : 'ta przeglądarka nie podaje położenia';
$('#gpsOn').addEventListener('change', () => {
  localStorage.setItem('gps', $('#gpsOn').checked ? 'on' : 'off');
  if (!$('#gpsOn').checked) gps.stop(); else if (state.recorder.active) startGps();
});
$('#sidecut').value = localStorage.getItem(gear.sidecutKey()) ?? '';
$('#sidecut').addEventListener('change', () => {
  const v = readSidecut();
  $('#sidecut').value = v === null ? '' : String(v).replace('.', ',');
  if (v === null) localStorage.removeItem(gear.sidecutKey()); else localStorage.setItem(gear.sidecutKey(), $('#sidecut').value);
});
// Asks for the permission and looks for one position, so that this need not wait for the slope.
$('#btnGpsTest').hidden = !phoneGps;
$('#btnGpsTest').addEventListener('click', async () => {
  const b = $('#btnGpsTest'), note = $('#gpsNote');
  if (gps.on) { note.textContent = 'trwa nagrywanie trasy'; return; }
  b.disabled = true;
  note.textContent = 'szukam pozycji… (w budynku może się nie udać)';
  let timer;
  const test = new GpsLogger((f) => done(`działa, dokładność ${f.acc.toFixed(0)} m`), (e) => {
    log(`Test GPS: ${errText(e)}`);
    if (!e.denied) return;
    $('#btnLocSet').hidden = !native?.gps?.openSettings;
    done('brak zgody na lokalizację w ustawieniach telefonu');
  });
  const done = (text) => { clearTimeout(timer); test.stop(); note.textContent = text; b.disabled = false; log(`Test GPS: ${text}`); };
  timer = setTimeout(() => done('zgoda jest albo czeka na odpowiedź, ale brak pozycji; spróbuj na dworze'), 30000);
  test.start(phoneGps);
});
$('#btnLocSet').addEventListener('click', () => native.gps.openSettings().catch((e) => log(errText(e))));
// ---------------------------------------------------------------- voice coach
const voice = new Voice(native, log);
let live = null;                 // LiveCoach of the present recording
function say(text, kind = 'info') {
  const said = voice.say(text, kind);
  state.recorder.note(`coach ${kind}${said ? '' : ' (not said)'}: ${text}`);
  if (said) $('#coachNote').textContent = text;
}
function liveBoots() {
  const o = {};
  for (const d of state.devices) if (sideKey(d.side) && state.live.has(d.id)) o[sideKey(d.side)] = state.live.get(d.id);
  return o;
}
/** Called from the tap on "record", which also allows the page to speak. */
function startCoach() {
  live = null;
  if (!settings.get().on) return;
  const why = !sections.all().length ? 'Trener nie ma jeszcze odcinka do nauki.'
    : !gps.on ? 'Trener nie działa bez lokalizacji.'
      : state.devices.some((d) => !d.calibration) ? 'Trener nie działa bez kalibracji czujników.' : null;
  if (why) { say(why); return; }
  live = new LiveCoach({ say, boots: liveBoots, toe: gear.board ? toeSide(gear.stance) : null });
  say('Trener włączony.');
}
function renderCoachNote() {
  const n = sections.all().length;
  $('#coachNote').textContent = !settings.get().on ? 'wyłączony' : n ? `włączony, odcinki: ${n}` : 'włączony, dodaj odcinek do nauki';
}
function renderCoach() {
  const o = settings.get(), list = gear.exercises, chosen = list[o.exercise] ? o.exercise : 'auto';
  $('#coachOn').checked = o.on;
  $('#voiceNote').textContent = !voice.engine ? 'Ta przeglądarka nie ma głosu.'
    : voice.locked ? 'Głos ma działać także przy zablokowanym telefonie.'
      : native ? 'Teraz trener mówi tylko przy włączonym ekranie. Przy zablokowanym telefonie będzie mówił po instalacji aplikacji 0.4.0 z komputera.' : 'Przeglądarka mówi tylko wtedy, gdy strona jest na ekranie.';
  $('#exList').innerHTML = [['auto', { title: 'Dobierz do mojej jazdy' }], ...Object.entries(list)]
    .map(([k, e]) => `<button class="radio" role="radio" aria-checked="${k === chosen}" data-ex="${k}">${e.title}</button>`).join('');
  $$('#exList .radio').forEach((b) => b.addEventListener('click', () => { settings.set({ exercise: b.dataset.ex }); renderCoach(); }));
  const all = sections.all(), log = results.all(), box = $('#secList');
  if (!all.length) { box.innerHTML = '<p>Nie ma jeszcze żadnego. Otwórz przejazd na karcie „Przejazdy” i pod mapą trasy wybierz „Dodaj odcinek do nauki”. Najlepszy jest szeroki, łagodny i pusty.</p>'; return; }
  box.innerHTML = '<div class="group"></div>';
  for (const s of all) {
    const r = log.filter((x) => x.section === s.id), last = r[r.length - 1], el = document.createElement('div');
    el.className = 'section';
    el.innerHTML = '<span><b></b><span class="exp"></span><span class="exp"></span></span><button class="link danger">Usuń</button>';
    $('b', el).textContent = s.name;
    const [a, b] = $$('.exp', el);
    a.textContent = `${fmt(s.len)} m${s.slope === null ? '' : `, średnio ${fmt(s.slope)}°`}`;
    b.textContent = last ? `Ostatnio: ${last.turns} ${turnsWord(last.turns)}. ${ALL_EXERCISES[last.exercise].result(last.all)}` : 'Jeszcze bez ćwiczeń';
    $('button', el).addEventListener('click', () => { if (!confirm(`Usunąć odcinek „${s.name}” razem z jego wynikami?`)) return; sections.remove(s.id); renderCoach(); renderCoachNote(); });
    box.firstElementChild.append(el);
  }
}
$('#coachOn').addEventListener('change', () => { settings.set({ on: $('#coachOn').checked }); if ($('#coachOn').checked) voice.say('Trener włączony.'); else live = null; renderCoachNote(); });
$('#btnVoice').addEventListener('click', () => { voice.say('Za chwilę odcinek do nauki. Ćwiczenie: równy rytm. Każdy skręt tak samo długi.'); });

/** The speed column exists only while the position is being recorded. */
function renderSpeed() {
  $('#spdBox').hidden = !gps.on;
  const f = gps.last, fresh = f && hostNow() - f.tHostMs < 5000 && f.acc > 0 && f.acc <= 35 && Number.isFinite(f.speed) && f.speed >= 0;
  $('#stSpd').textContent = fresh ? (f.speed * 3.6).toFixed(0) : '–';
}

// ---------------------------------------------------------------- recording
const recText = (t) => { $('.txt', $('#btnRecord')).textContent = t; };
const canRecord = () => state.recorder.active || state.devices.some((d) => d.state === 'connected' || d.state === 'reconnecting');
function updateRecordButton() {
  const b = $('#btnRecord');
  b.disabled = !!state.recBusy;   // START/STOP in progress
  if (!state.recBusy && !state.recorder.active) recText(canRecord() ? 'Nagraj przejazd' : 'Połącz czujnik');
}
let recTimer = null;
function showRecording(on) {
  const b = $('#btnRecord');
  clearInterval(recTimer);
  if (on) startGps(); else gps.stop();
  $('#btnLiveMap').hidden = !on;
  renderSpeed();
  b.classList.toggle('recording', on);
  document.body.classList.toggle('is-recording', on);   // red dot on the tab bar
  recText(on ? 'Zakończ przejazd' : 'Nagraj przejazd');
  if (!on) return;
  const tick = () => {
    const s = Math.floor((hostNow() - state.recStart) / 1000);
    $('#stDur').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    renderSpeed();
  };
  tick();
  recTimer = setInterval(tick, 500);
}
async function storeSession(session) {
  session.sidecut = readSidecut();
  // the axes decide: a ride left over from before a change of the setting stays what it was
  const c = session.devices.find((d) => d.cal)?.cal;
  if (c ? c.board : gear.board) Object.assign(session, { sport: 'snowboard', stance: c ? (c.goofy ? 'goofy' : 'regular') : gear.stance });
  try { processAndSummarise(session); } catch (e) { log(`Analiza sesji: ${errText(e)}`); }  // never lose raw data
  try { await sessionsDb.save(session); } catch (e) { state.recorder.pending = true; throw e; }  // journal kept, retried
  await state.recorder.clearJournal();
  log(`Zapisano przejazd ${session.name}: ${session.devices.map((d) => `${d.seq.length} próbek, braki ${d.missing}`).join(' | ')}`);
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
  state.count.from = state.recStart;
  showRecording(true);
  startCoach();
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
  if (!canRecord()) { $('#btnAdd').click(); return; }
  state.recBusy = true;
  b.disabled = true;
  try {
    if (!state.recorder.active) {
      await savePending();   // START erases the sensor log, so close the old recording first
      const devs = state.devices.filter((d) => d.state === 'connected');
      await state.recorder.start(devs, { odr: 0 });
      state.recStart = hostNow();
      state.count = newCount(state.recStart);
      showRecording(true);
      startCoach();
      log(`Nagrywanie: ${devs.length} czujnik(i), logowanie do flash włączone`);
    } else {
      const off = [...state.recorder.recs.values()].filter((r) => !r.lost && r.device?.state !== 'connected').map((r) => r.meta.name);
      if (off.length && !confirm(`${off.join(', ')}: brak połączenia. Dane z ostatniej przerwy są jeszcze w czujniku i przepadną, jeśli zakończysz teraz. Zakończyć mimo to?`)) return;
      clearInterval(recTimer);
      recText('Zapisuję…');
      const session = await state.recorder.stop(state.devices, {
        onProgress: (p) => recText(`Zapisuję… ${Math.floor((100 * p.got) / p.total)}%`),
      });
      showRecording(false);
      live = null;
      renderCoachNote();
      state.count.from = Infinity;   // the numbers stay next to the time of the finished run
      await storeSession(session);
      // keep live stream running for the view
      for (const d of state.devices) if (d.state === 'connected') d.startStream(0).catch(() => {});
    }
  } catch (e) {
    log(`Nagrywanie: ${errText(e)}`);
    banner(`Nagrywanie: ${errText(e)}`, 10);
  } finally {
    state.recBusy = false;
    updateRecordButton();
  }
});

/** Runs the fusion + metrics over a whole session; returns per-device processed arrays. */
function processSession(session) {
  const board = session.sport === 'snowboard';
  const processed = session.devices.map((d) => {
    const bp = new BootProcessor(d.cal ?? null);
    const n = d.seq.length;
    const roll = new Float32Array(n), pitch = new Float32Array(n), g = new Float32Array(n), yaw = new Float32Array(n);
    const gx = new Float32Array(n), gy = new Float32Array(n), gm = new Float32Array(n), up = new Float32Array(n), stand = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = rawToUnits(d.raw.subarray(i * 6, i * 6 + 6));
      const o = bp.push(d.t[i], s.acc, s.gyr);
      roll[i] = o.roll; pitch[i] = o.pitch; g[i] = o.g; yaw[i] = o.yawRate;
      if (d.cal) { gx[i] = o.gyrB[0]; gy[i] = o.gyrB[1]; }   // walking needs to know the axes of the boot
      gm[i] = Math.hypot(o.gyrB[0], o.gyrB[1], o.gyrB[2]);
      up[i] = o.up; stand[i] = o.stand;
    }
    return { roll, pitch, g, yaw, gx, gy, gm, up, stand };
  });
  const track = analyzeTrack(session.gps);
  // runs with a track: angles to the snow instead of to the vertical (the CSV keeps the live ones)
  let snow = null;
  // Not for a snowboard: it assumes that the board points where the rider goes, which side-slipping
  // and switch do not fulfil. Its angles stay relative to the vertical.
  if (!board) try { snow = snowAngles(session.devices, processed, track); } catch (e) { log(`Kąty względem śniegu: ${errText(e)}`); }
  snow?.boots.forEach((b, i) => { if (b) Object.assign(processed[i], { live: { roll: processed[i].roll, pitch: processed[i].pitch }, ...b }); });
  const boots = {};
  session.devices.forEach((d, i) => {
    const sk = sideKey(d.side) ?? (i === 0 ? 'left' : 'right');
    const n = d.t.length, acc = [0, 1, 2].map((k) => { const a = new Float32Array(n); for (let j = 0; j < n; j++) a[j] = d.raw[j * 6 + k] * ACC_LSB_G; return a; });
    boots[sk] = { t: d.t, roll: processed[i].roll, acc };
  });
  const act = activities(session.devices.map((d, i) => ({ t: d.t, gx: board ? processed[i].gy : processed[i].gx, gy: board ? processed[i].gx : processed[i].gy, gm: processed[i].gm, g: processed[i].g })), track);   // the feet stand across the board: swinging them forwards turns them about its long axis
  const exclude = notSkiing(track, act.segs), analysis = analyzeSession(boots, { exclude });
  let tricks = null;       // both boots needed, and to know where "down" is they must be calibrated
  if (session.devices.every((d) => d.cal)) try { tricks = findTricks(session.devices.map((d, i) => ({ t: d.t, raw: d.raw, up: processed[i].up, yaw: processed[i].yaw, stand: processed[i].stand })), track, exclude, ACC_LSB_G); } catch (e) { log(`Skoki i obroty: ${errText(e)}`); }
  // snowboarders sit down on the snow all the time: only what happened at some speed is called a fall
  if (board) tricks = tricks?.filter((x) => x.kind !== 'fall' || x.speed * 3.6 >= 12) ?? null;
  const sidecut = session.sidecut ?? (board === gear.board ? readSidecut() : null);
  const radii = turnRadii(analysis.turns ?? [], session.devices.map((d, i) => ({ t: d.t, yaw: processed[i].yaw })), track, sidecut);
  const flex = session.devices.map((d, i) => (processed[i].flex ? flexInTurns(analysis.turns ?? [], d.t, processed[i].flex) : null));
  let ride = null;         // snowboard: which edge, which end first
  if (board) {
    const feet = session.devices.map((d, i) => ({ t: d.t, yaw: processed[i].yaw })), stance = session.stance ?? 'regular', on = feet.filter((f) => f.t.length > 1);
    const parts = boardTurns(analysis.turns ?? [], on, stance);
    if (on.length) {
      const way = wayWithoutFlips(on, parts);
      on.forEach((f, k) => { processed[feet.indexOf(f)].way = way.yaw[k]; });
      ride = { stance, parts, heading: way.heading, ...(analysis.ok ? boardSummary(analysis.turns, analysis.summary, stance) : {}) };
    }
  }
  return { processed, analysis, track, radii, sidecut, snow, flex, act, tricks, ride };
}
function processAndSummarise(session) {
  const { analysis, track } = processSession(session);
  session.summary = analysis.ok ? { ...analysis.summary, maxSpeed: track?.maxSpeed ?? null } : null;
}

// ---------------------------------------------------------------- sessions UI
async function renderSessions() {
  const list = $('#sessionList');
  replay = null;
  $('#sessionDetail').hidden = true;
  list.hidden = false;
  let items = [];
  const slow = setTimeout(() => { list.innerHTML = '<h1>Przejazdy</h1><p>Wczytuję przejazdy…</p>'; }, 400);
  try { items = await sessionsDb.list(); } catch (e) { list.innerHTML = `<h1>Przejazdy</h1><p class="bad">Błąd bazy: ${errText(e)}</p>`; return; } finally { clearTimeout(slow); }
  if (!items.length) { list.innerHTML = '<h1>Przejazdy</h1><div class="empty"><h2>Jeszcze nic tu nie ma</h2><p>Każdy przejazd nagrany na karcie „Jazda” pojawi się tutaj razem z analizą skrętów.</p></div>'; addExample(list); return; }
  list.innerHTML = '<h1>Przejazdy</h1>';
  let day = null, group = null;
  const fresh = counted.all();
  for (const s of items) {
    const w = when(s.startedAt);
    if (w.day !== day) {
      day = w.day;
      list.insertAdjacentHTML('beforeend', `<h2>${day}</h2><div class="group"></div>`);
      group = list.lastElementChild;
    }
    const sum = fresh[s.id] ?? s.summary, n = sum?.turnCount, el = document.createElement('button');
    el.className = 'session-item';
    el.innerHTML = `<span class="t">${w.time}</span><span class="d">${duration(s.durationS)}${sum?.maxSpeed > 1 ? `, ${kmh(sum.maxSpeed)} km/h` : ''}${s.sport === 'snowboard' ? ', snowboard' : ''}</span><span class="n">${n ?? '–'} <small>${turnsWord(n ?? 0)}</small></span>`;
    el.addEventListener('click', () => openSession(s.id, el));
    group.appendChild(el);
  }
  addExample(list);
}
/** Entry at the end of the list: a made-up run, computed when it is opened and never stored. */
function addExample(list) {
  list.insertAdjacentHTML('beforeend', '<h2>Przykład</h2><div class="group"><button class="line-btn" id="btnExample"><span>Przykładowy przejazd<span class="exp">symulacja z programu, nie prawdziwa jazda</span></span></button></div>');
  $('#btnExample').addEventListener('click', () => showSession(exampleSession(gear.board, gear.stance)));
}
const duration = (s) => (s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.floor(s % 60)} s`);
const turnsWord = (n) => (n === 1 ? 'skręt' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'skręty' : 'skrętów');
function when(iso) {
  const d = new Date(iso), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 864e5);
  const date = d.toLocaleDateString('pl-PL', { day: 'numeric', month: 'long', ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) });
  return { day: days === 0 ? 'Dzisiaj' : days === 1 ? 'Wczoraj' : date, date, time: d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' }) };
}

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const kmh = (v) => (v * 3.6).toFixed(0);
const metres = (v) => (!Number.isFinite(v) ? '–' : v >= 1000 ? `${(v / 1000).toFixed(1).replace('.', ',')}<small> km</small>` : `${v.toFixed(0)}<small> m</small>`);
const plain = (html) => html.replace(/<\/?small>/g, '');
const fmt = (v, d = 0) => (Number.isFinite(v) ? v.toFixed(d).replace(/^-(0(\.0+)?)$/, '$1') : '–');   // no "-0"
/** Results of the present analysis for the list; a ride recorded with an older version keeps its old ones inside. */
const counted = {
  all() { try { return JSON.parse(localStorage.getItem('em.counted')) ?? {}; } catch { return {}; } },
  set(id, v) { try { localStorage.setItem('em.counted', JSON.stringify({ ...this.all(), [id]: v })); } catch { /* the list shows the old number */ } },
  drop(id) { const a = this.all(); delete a[id]; try { localStorage.setItem('em.counted', JSON.stringify(a)); } catch { /* ignore */ } },
};
async function openSession(id, el) {
  if (opening) return;
  opening = true;
  const small = el?.querySelector('.d'), was = small?.textContent;
  el?.setAttribute('aria-busy', 'true');
  if (small) small.textContent = 'Wczytuję…';
  try {
    const s = await sessionsDb.get(id);
    await new Promise((r) => setTimeout(r, 30));      // the note is on the screen before the analysis takes the processor
    if ($('#sessionList').offsetParent) showSession(s);
  } finally { opening = false; el?.removeAttribute('aria-busy'); if (small) small.textContent = was; }
}
let opening = false;
/** A stored session, or the made-up example, which is not in the database. */
function showSession(s) {
  const { processed, analysis, track, radii, sidecut, snow, flex, act, tricks, ride } = processSession(s), board = s.sport === 'snowboard';
  if (!s.simulated && analysis.ok) counted.set(s.id, { turnCount: analysis.summary.turnCount, maxSpeed: track?.maxSpeed ?? null });
  const det = $('#sessionDetail');
  $('#sessionList').hidden = true;
  det.hidden = false;
  const m = analysis.ok ? analysis.summary : null;
  const rows = m ? [
    board ? ['Skręty na palcach / na piętach', `${ride.toeTurns} / ${ride.heelTurns}`, 'turnCount'] : ['Skręty w lewo / w prawo', `${m.leftTurns} / ${m.rightTurns}`, 'turnCount'],
    ['Średni czas skrętu', `${fmt(m.meanTurnDuration, 2)} s`, 'turnDuration'],
    ...(board ? [
      ['Maks. kąt, palce / pięty', `${fmt(ride.maxToe)}° / ${fmt(ride.maxHeel)}°`, 'maxEdge'],
      ['Symetria palców i pięt<span class="exp">plus: mocniej na palcach</span>', `${fmt(ride.edgeSymmetry, 0)}%`, 'symmetry'],
      ['Jazda na switchu<span class="exp">część skrętów</span>', Number.isFinite(ride.switchShare) ? `${fmt(ride.switchShare)}%` : '–', 'switchShare'],
    ] : [
      ['Maks. kąt, lewa / prawa', `${fmt(m.maxEdgeL)}° / ${fmt(m.maxEdgeR)}°`, 'maxEdge'],
      ['Symetria nóg', `${fmt(m.legSymmetry, 0)}%`, 'symmetry'],
      ['Symetria skrętów', `${fmt(m.turnSymmetry, 0)}%`, 'symmetry'],
    ]),
    ['Szybkość zmiany krawędzi', `${fmt(m.meanEdgeChangeRate)} °/s`, 'edgeChangeRate'],
    board ? ['Opóźnienie tylnej nogi', `${fmt(ride.backLagMs)} ms`, 'edgeLag'] : ['Opóźnienie prawej nogi', `${fmt(m.meanEdgeLagMs)} ms`, 'edgeLag'],
    ['Zmienność rytmu', `${fmt(m.rhythmCV, 0)}%`, 'rhythm'],
    ['Płynność', `${fmt(m.smoothness * 100, 0)} / 100`, 'smoothness'],
    ...(radii.n ? [
      ['Promień skrętu, mediana', `${fmt(radii.radius)} m`, 'turnRadius'],
      [sidecut ? `Promień cięcia ${board ? 'deski' : 'narty'} R ${fmt(sidecut, sidecut % 1 ? 1 : 0)}` : 'Promień cięcia', sidecut ? `${fmt(radii.carveRadius)} m` : `wpisz promień ${board ? 'deski' : 'narty'}`, 'turnRadius'],
    ] : []),
    ...(snow ? [
      ['Nachylenie stoku, średnio / najwięcej', `${fmt(mean(snow.runs.map((r) => r.slope)))}° / ${fmt(Math.max(...snow.runs.map((r) => r.steepest)))}°`, 'slope'],
      ...s.devices.flatMap((d, i) => (flex[i] ? [[`Ugięcie buta${['', ', lewa noga', ', prawa noga'][d.side] ?? ''}<span class="exp">1. / 2. połowa skrętu</span>`, `${fmt(flex[i].first)}° / ${fmt(flex[i].second)}°`, 'flex']] : [])),
    ] : []),
  ] : [];
  const table = (experimental) => rows.filter(([, , k]) => !!METRIC_INFO[k]?.experimental === experimental)
    .map(([label, val]) => `<div class="metric"><span class="k">${label}</span><span class="v">${val}</span></div>`).join('');
  const w = when(s.startedAt);
  const maxEdge = m?.turnCount ? Math.max(...[m.maxEdgeL, m.maxEdgeR].filter(Number.isFinite)) : NaN;
  det.innerHTML = `
    <button class="link back" id="bBack">Przejazdy</button>
    <h1>${s.simulated ? 'Przykładowy przejazd' : `${w.date}, ${w.time}`}</h1>
    ${s.simulated ? `<p class="sim-note"><b>Symulacja z programu.</b> To nie jest prawdziwy przejazd. Ruch ${board ? 'deski' : 'nart'}, trasę i prędkość wyliczył komputer, żeby pokazać, jak działa powtórka.</p>` : ''}
    ${m ? `<div class="stats lead">
      <div><span class="v">${m.turnCount}</span><span class="k">${turnsWord(m.turnCount)}</span></div>
      <div><span class="v">${Number.isFinite(maxEdge) ? `${fmt(maxEdge)}°` : '–'}</span><span class="k">maks. kąt</span></div>
      <div><span class="v">${m.turnCount ? fmt(m.peakG, 1) : '–'}</span><span class="k">maks. g</span></div>
    </div>` : `<p>Za mało danych do analizy (${analysis.reason}).</p>`}
    ${track ? speedHtml(track) : ''}
    ${s.devices.some((d) => d.t.length > 1) ? replayHtml(s.simulated) : ''}
    ${track ? trackHtml(track, s, tricks) : ''}
    ${tricksHtml(tricks, Math.min(...s.devices.filter((d) => d.t.length > 1).map((d) => d.t[0])), m, board)}
    <div class="group pad"><div class="chart-label">Kąt wychylenia <i class="sl">lewa</i><i class="sr">prawa</i></div>
    <div class="plot"><canvas id="sessChart" class="chart tall"></canvas><i class="playhead" id="playhead"></i></div></div>
    ${m?.turnCount ? `<h2>Skręty</h2><div class="group metrics">${table(false)}</div>
    <h2>Technika, wskaźniki próbne</h2><div class="group metrics">${table(true)}</div>
    <p class="fine">Te wskaźniki są eksperymentalne i nie zostały jeszcze sprawdzone na stoku. ${board ? 'Tryb snowboardowy powstał bez nagrań z prawdziwej deski. Kąt jest mierzony na bucie, więc zgięcie kostki dodaje się do kąta deski, najbardziej na palcach. Switch to jazda tyłem deski do przodu, rozpoznana po tym, że skręt idzie w stronę przeciwną do pochylenia.' : ''} ${snow ? 'W zjazdach kąty są liczone względem śniegu, poza nimi względem pionu. Ugięcie buta to pochylenie cholewki w przód względem postawy z kalibracji: kąt, a nie siła nacisku.' : 'Kąty są szacowane względem pionu.'} Nacisk ${board ? 'na deskę' : 'na narty'} i balans ciała nie są mierzone.${radii.n ? ` Kształt trasy między punktami GPS jest odtworzony z obrotu butów. Promień skrętu wynika z prędkości telefonu i obrotu butów. Promień cięcia to taki, jaki ${board ? 'deska zatoczyłaby' : 'narta zatoczyłaby'} przy tym kącie bez ześlizgu, więc duża różnica może oznaczać ześlizg.` : ''}</p>` : ''}
    ${activityHtml(act, track)}
    <h2>Nagranie</h2><div class="group metrics">
      <div class="metric"><span class="k">Czas</span><span class="v">${duration(s.durationS)}</span></div>
      ${s.devices.map((d) => `<div class="metric"><span class="k">${['Czujnik', 'Czujnik lewy', 'Czujnik prawy'][d.side] ?? 'Czujnik'}<span class="exp">dryf zegara ${fmt(d.clock.driftPpm, 0)} ppm</span></span><span class="v">${d.seq.length.toLocaleString('pl-PL')} próbek<span class="exp ${d.missing ? 'bad' : ''}">${d.missing ? `braki: ${d.missing}` : 'bez braków'}</span></span></div>`).join('')}
    </div>
    ${s.simulated ? '' : `<button class="btn primary wide" id="bCsv">Eksportuj CSV</button>
    <button class="link danger" id="bDel">Usuń przejazd</button>`}`;
  $('#bBack').addEventListener('click', renderSessions);
  $('#bDel')?.addEventListener('click', async () => {
    if (!confirm('Usunąć ten przejazd z telefonu? Tej operacji nie można cofnąć.')) return;
    await sessionsDb.delete(s.id);
    counted.drop(s.id);
    renderSessions();
  });
  $('#bCsv')?.addEventListener('click', () => exportCsv(s, processed.map((p) => p.live ?? p)));
  const series = s.devices.map((d, i) => ({ t: d.t, values: processed[i].roll, color: css(d.side === 2 ? '--right' : '--left') }));
  const t = s.devices.reduce((a, d) => (d.t.length > a.length ? d.t : a), []);
  window.scrollTo(0, 0);
  setupReplay(s, processed, analysis, track, tricks ?? [], ride);
  $('#trickList')?.addEventListener('click', (e) => {
    const b = e.target.closest('.run-item');
    if (!b || !replay) return;
    replay.toggle(false);
    replay.seek(tricks[Number(b.dataset.trick)].t0 - 1500);     // a moment before, ready to be played
    $('#replay').scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
  drawSessionChart($('#sessChart'), { t, series, unit: '°', markers: (analysis.turns ?? []).map((x) => ({ t0: x.tStart, t1: x.tEnd })) });
}

function activityHtml({ total }, track) {
  const rows = [['ski', 'Zjazdy'], ['lift', 'Wyciąg'], ['walk', 'Chodzenie'], ['rest', track ? 'Postój' : 'Postój lub spokojny wyciąg'], ['other', 'Inny ruch']].filter(([k]) => total[k] >= 1);
  if (!rows.some(([k]) => k !== 'other')) return '';
  return `<h2>Przebieg, wskaźnik próbny</h2><div class="group metrics">${rows.map(([k, label]) => `<div class="metric"><span class="k">${label}</span><span class="v">${duration(total[k])}</span></div>`).join('')}</div>
    <p class="fine">Chodzenie jest rozpoznawane po ruchu butów na przemian, a zjazdy i wyciąg po GPS. Skręty są liczone tylko w zjazdach, a bez trasy wszędzie poza chodzeniem.</p>`;
}
/** Jumps, hops, spins and falls; from = start of the recording, so that the times are those of the replay. */
function tricksHtml(tricks, from, m, board = false) {
  if (!tricks || (!tricks.length && !m?.turnCount)) return '';
  const ten = (v) => Math.round(Math.abs(v) / 10) * 10, s1 = (v) => fmt(v, 1).replace('.', ','), side = (v) => (v > 0 ? 'w lewo' : 'w prawo');
  const item = (x, i) => {
    const v = x.speed === null ? '' : `, ${kmh(x.speed)} km/h`, at = clock(x.t0 - from);
    // the boots also lie on their sides when somebody stops and sits down: the speed tells which is likelier
    const [name, note, val, unit] = x.kind === 'fall' ? [x.speed !== null && x.speed * 3.6 >= 12 ? 'Upadek' : 'Upadek albo siad na śniegu', `buty na boku${v ? `, wcześniej ${kmh(x.speed)} km/h` : ''}`, `${fmt(Math.max(1, (x.t1 - x.t0) / 1000))} s`, 'do podniesienia']
      : x.kind === 'hop' ? ['Mały podskok', x.speed === null ? 'bez prędkości' : `${kmh(x.speed)} km/h`, `ok. ${s1(x.air)} s`, 'bez nacisku']
      : x.kind === 'spin' ? [`Obrót ${side(x.turn)} na śniegu`, `${s1((x.t1 - x.t0) / 1000)} s${v}`, `${ten(x.turn)}°`, 'obrót']
      : x.spun ? [`Skok z obrotem ${side(x.turn)}`, `ok. ${s1(x.air)} s w powietrzu${v}, lądowanie po ok. ${ten(x.landed)}°`, `${ten(x.turn)}°`, 'cały obrót']
        : ['Skok', `ok. ${s1(x.air)} s w powietrzu${v}`, x.length === null ? '–' : `ok. ${fmt(x.length)} m`, 'długość'];
    return `<button class="run-item" data-trick="${i}"><span>${name}<span class="exp">${at}, ${note}</span></span><span class="v">${val}<span class="exp">${unit}</span></span></button>`;
  };
  return `<h2>Skoki, obroty i upadki, wskaźnik próbny</h2>${tricks.length ? `<div class="group" id="trickList">${tricks.map(item).join('')}</div>
    <p class="fine">Dotknij pozycji, żeby zobaczyć ją w powtórce. Czas w powietrzu jest liczony z ruchu butów, z dokładnością do ok. 0,1 s, a długość z tego czasu i prędkości telefonu. Mały podskok może być też mocnym odciążeniem ${board ? 'deski' : 'nart'} między skrętami. Upadek jest rozpoznawany po butach leżących na boku przy prawie zerowej prędkości, więc szybkie podniesienie się może mu umknąć.${board ? ' Siadanie na śniegu jest pomijane.' : ''}</p>` : '<p class="fine">Nie znaleziono skoków, obrotów większych niż zwykły skręt ani upadków.</p>'}`;
}
const speedHtml = (track, r = track.runs) => `<div class="stats second">
      <div><span class="v">${kmh(track.maxSpeed)}<small> km/h</small></span><span class="k">maks. prędkość</span></div>
      ${r.length ? `<div><span class="v">${metres(track.dist)}</span><span class="k">długość</span></div>
      <div><span class="v">${metres(track.drop)}</span><span class="k">w pionie</span></div>` : ''}
    </div>`;
const runItems = (r) => r.map((x, i) => `<button class="run-item" aria-pressed="false" data-run="${i}"><span>Zjazd ${i + 1}<span class="exp">${duration((x.t1 - x.t0) / 1000)}, średnie nachylenie ${fmt(x.slopeDeg)}°</span></span><span class="v">${kmh(x.maxSpeed)} km/h<span class="exp">${plain(metres(x.dist))}, ${plain(metres(x.drop))} w pionie</span></span></button>`).join('');
function trackHtml(track, s, tricks = null) {
  const sim = s.simulated || (s.devices.length > 0 && s.devices.every((d) => d.name?.startsWith('SIM-'))), r = track.runs;
  return `<h2>Trasa${sim ? ' (symulacja)' : ''}</h2>
    <div class="group pad">
      <div class="map-key">${EDGE_STEPS.map((x) => `<span><i style="background:${x.color}"></i>${x.label}</span>`).join('')}${r.length && track.segs.length > r.length ? `<span><i style="background:${LIFT}"></i>wyciąg, postój</span>` : ''}${tricks?.some((x) => x.kind !== 'fall') ? '<span><i class="trick"></i>skok lub obrót</span>' : ''}${tricks?.some((x) => x.kind === 'fall') ? '<span><i class="trick fall"></i>upadek</span>' : ''}</div>
      <div class="mapbox" id="mapBox">
        <div class="seg mapseg" role="group" aria-label="Tło mapy"${sim ? ' hidden' : ''}>${Object.entries(BASES).map(([k, b]) => `<button data-base="${k}">${b.label}</button>`).join('')}</div>
        <div class="plot"><canvas id="trackMap" class="map" role="img" aria-label="Trasa przejazdu, kolor pokazuje największy kąt w skręcie"></canvas><i class="spot" id="mapSpot" hidden></i>
          <button class="mapbtn full" id="mapFull" aria-label="Mapa na cały ekran"><svg viewBox="0 0 24 24" aria-hidden="true"><path class="o" d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/><path class="c" d="M5 5l14 14M19 5 5 19"/></svg></button>
          <button class="mapbtn fit" id="mapFit" aria-label="Pokaż całą trasę"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="6"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5"/></svg></button>
          <div class="mapzoom"><button class="mapbtn" id="mapIn" aria-label="Powiększ"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button><button class="mapbtn" id="mapOut" aria-label="Pomniejsz"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg></button></div>
        </div>
        <div class="map-foot"><div class="map-read" id="mapRead"></div><p class="m3-credit" id="mapCredit"></p></div>
      </div>
    </div>
    ${sim ? '' : `<div class="group"><button class="line-btn" id="btnMap3d"><span>Mapa topograficzna 3D<span class="exp">wymaga internetu, serwery map widzą, jaki obszar oglądasz</span></span></button>${r.length ? '<button class="line-btn" id="btnPick"><span>Dodaj odcinek do nauki<span class="exp">tam odezwie się trener głosowy</span></span></button>' : ''}</div><div class="group pad" id="picker" hidden></div>`}
    ${r.length ? `<div class="group" id="runList">${runItems(r)}</div>`
    : '<p class="fine">Nie rozpoznano zjazdu: do tego potrzeba co najmniej 15 s jazdy i 12 m różnicy wysokości.</p>'}`;
}
const replayHtml = (sim) => `<h2>Powtórka${sim ? ' (symulacja)' : ''}</h2>
    <div class="group replay" id="replay">
      ${sim ? '<span class="sim-tag">Symulacja</span>' : ''}
      <div class="rp-nums"><div><span class="k sl">Lewa</span><span class="v" id="rpL">–</span></div><div id="rpSpdBox"><span class="k">km/h</span><span class="v" id="rpSpd">–</span></div><div><span class="k sr">Prawa</span><span class="v" id="rpR">–</span></div></div>
      <input type="range" id="rpPos" class="rp-pos" step="any" aria-label="Miejsce w nagraniu">
      <div class="rp-bar">
        <button id="rpPlay" class="rp-play" aria-label="Odtwórz"><svg viewBox="0 0 24 24" aria-hidden="true"><path class="p" d="M7 4v16l13-8Z"/><path class="s" d="M6 4h4.500v16H6ZM13.500 4H18v16h-4.500Z"/></svg></button>
        <span class="rp-time" id="rpTime"></span>
        <div class="seg" id="rpRate" role="group" aria-label="Tempo"><button data-rate="0.25">¼×</button><button data-rate="1" class="on">1×</button><button data-rate="4">4×</button></div>
      </div>
    </div>`;
const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
/** One time cursor for the skis, the map and the chart. */
function setupReplay(s, processed, analysis, track, tricks, ride = null) {
  const boots = s.devices.map((d, i) => ({ side: sideKey(d.side) ?? (i === 0 ? 'left' : 'right'), t: d.t, roll: processed[i].roll, pitch: processed[i].pitch, yaw: processed[i].way ?? processed[i].yaw })).filter((b) => b.t.length > 1);
  const path = track ? estimatePath(track, boots) : null;
  const seek = (t) => replay?.seek(t);
  const map = track ? setupMap($('#sessionDetail'), track, path, analysis.turns ?? [], seek, tricks) : null;
  if (!boots.length) return;
  const pos = $('#rpPos'), play = $('#rpPlay'), head = $('#playhead'), plot = head.parentElement;
  const c0 = s.devices.reduce((a, d) => (d.t.length > a.length ? d.t : a), []), from = c0[0], span = c0[c0.length - 1] - from || 1;
  const deg = (v) => (v === null ? '–' : `${Math.abs(v).toFixed(0)}°`);
  $('#rpSpdBox').hidden = !path;
  replay = new Replay({
    boots, path, edges: map?.edges ?? [], kinds: map?.kinds ?? [], segs: track?.segs ?? [],
    rig: ride && { goofy: ride.stance === 'goofy' }, heading: ride?.heading ?? null,
    onTime(t, o) {
      $('#rpL').textContent = deg(o.left);
      $('#rpR').textContent = deg(o.right);
      $('#rpSpd').textContent = o.speed === null ? '–' : kmh(o.speed);
      $('#rpTime').textContent = `${clock(t - this.t0)} / ${clock(this.t1 - this.t0)}`;
      pos.value = t;
      pos.style.setProperty('--at', `${((100 * (t - this.t0)) / (this.t1 - this.t0 || 1)).toFixed(2)}%`);
      head.style.transform = `translateX(${((plot.clientWidth * Math.min(span, Math.max(0, t - from))) / span).toFixed(1)}px)`;
      map?.show(o.i);
    },
    onPlay(on) { map?.playing(on); play.classList.toggle('on', on); play.setAttribute('aria-label', on ? 'Zatrzymaj' : 'Odtwórz'); },
  });
  pos.min = replay.t0; pos.max = replay.t1;
  replay.mount($('#replay'));
  pos.addEventListener('input', () => seek(Number(pos.value)));
  play.addEventListener('click', () => replay.toggle());
  $$('#rpRate button').forEach((b) => b.addEventListener('click', () => {
    replay.rate = Number(b.dataset.rate);
    $$('#rpRate button').forEach((x) => x.classList.toggle('on', x === b));
  }));
  const touch = (e) => { const r = plot.getBoundingClientRect(); seek(from + (span * (e.clientX - r.left)) / r.width); };
  plot.addEventListener('pointerdown', touch);
  plot.addEventListener('pointermove', (e) => { if (e.pointerType !== 'mouse' || e.buttons) touch(e); });
}
/**
 * Map of the estimated path; a touch moves the replay there, a tap on a run shows only that run.
 * seek = null: map of the running recording. It gets new data through update(), marks the last
 * position and shows a touched place for a few seconds.
 */
function setupMap(root, track, pts, turns, seek, tricks = []) {
  const $ = (s) => root.querySelector(s), $$ = (s) => [...root.querySelectorAll(s)], following = !seek;
  const c = $('#trackMap'), read = $('#mapRead'), spot = $('#mapSpot');
  let segs, runs, kinds, edges, held = null, heldAt = 0;
  const idx = (t) => Math.min(pts.length - 1, Math.max(0, Math.round((t - pts[0].t) / 100)));
  const derive = () => {
    ({ segs, runs } = track);
    kinds = pts.map(() => 'rest');
    for (const x of segs) kinds.fill(x.kind, idx(x.t0), idx(x.t1) + 1);
    if (!runs.length) kinds.fill('run');      // short recordings: still show the angles
    let k = 0;
    edges = pts.map((p) => {
      while (k < turns.length && turns[k].tEnd < p.t) k++;
      const x = turns[k];
      return x && x.tStart <= p.t ? Math.max(x.maxEdgeL ?? 0, x.maxEdgeR ?? 0) : null;
    });
  };
  derive();
  if (following) seek = (t) => { held = t; heldAt = Date.now(); show(idx(t)); };
  const last = () => (held !== null && Date.now() - heldAt < 8000 ? idx(held) : pts.length - 1);
  let sel = null, m3 = null, pick = null;
  const seg = $('.mapseg'), box = $('#mapBox');
  const map = new TrackMap(c, spot, { onTouch: (i) => { seek(pts[i].t); show(i); }, onTrouble: (bad) => credit(bad) });
  const base = () => (seg.hidden ? 'none' : BASES[localStorage.getItem('em.base')] ? localStorage.getItem('em.base') : 'none');
  const credit = (bad = false) => { $('#mapCredit').innerHTML = bad ? 'Nie mogę pobrać mapy. Sprawdź internet w telefonie, sama trasa działa bez niego.' : base() === 'none' ? (seg.hidden ? '' : 'Tło mapy wymaga internetu, a serwery map widzą, jaki obszar oglądasz.') : BASES[base()].credit; };
  const setBase = () => { $$('.mapseg button').forEach((b) => b.classList.toggle('on', b.dataset.base === base())); map.setBase(base()); credit(); };
  $$('.mapseg button').forEach((b) => b.addEventListener('click', () => { localStorage.setItem('em.base', b.dataset.base); setBase(); }));
  const full = (on) => {
    map.full = on;
    box.classList.toggle('full', on);
    document.documentElement.classList.toggle('m3-open', on);
    $('#mapFull').setAttribute('aria-label', on ? 'Zamknij mapę' : 'Mapa na cały ekran');
  };
  $('#mapFull').addEventListener('click', () => full(!map.full));
  $('#mapFit').addEventListener('click', () => map.fit());
  $('#mapIn').addEventListener('click', () => map.zoom(1.6));
  $('#mapOut').addEventListener('click', () => map.zoom(1 / 1.6));
  setBase();
  const words = (i) => `${kmh(pts[i].v)} km/h${edges[i] === null ? '' : `, kąt w skręcie ${fmt(edges[i])}°`}`;
  const show = (i) => {
    const p = i === null ? null : pts[i];
    if (m3) m3.show(i);
    map.show(p ? i : null);
    if (replay?.playing && !following) map.follow();
    read.textContent = p ? `${following && i === pts.length - 1 ? 'Teraz: ' : ''}${words(i)}` : 'Dotknij trasy, żeby przejść do tego miejsca.';
  };
  const draw = (fit = true) => map.setTrack({ pts, origin: track.origin, spots: tricks.map((x) => ({ i: idx(x.t0), kind: x.kind })), kind: (i) => (pick && (i < pick.a || i > pick.b) ? 'rest' : kinds[i]), edge: (i) => edges[i], from: sel ? idx(sel.t0) : 0, to: sel ? idx(sel.t1) : pts.length - 1 }, fit);
  const marks = () => $$('#runList .run-item').forEach((x, j) => x.setAttribute('aria-pressed', String(sel === runs[j])));
  const choose = (i) => {
    sel = sel === runs[i] ? null : runs[i];
    closePicker();
    marks();
    draw();
    if (sel) { seek(sel.t0); c.scrollIntoView({ block: 'nearest' }); }
    else show(following ? last() : replay?.place()?.i ?? null);
  };
  $('#runList')?.addEventListener('click', (e) => { const b = e.target.closest('.run-item'); if (b) choose(Number(b.dataset.run)); });
  const RATES = [1, 4, 16], label = () => `${replay?.rate === 0.25 ? '¼' : replay?.rate ?? 1}×`;
  const setRate = (r) => { if (replay) replay.rate = r; $$('#rpRate button').forEach((x) => x.classList.toggle('on', Number(x.dataset.rate) === r)); };
  const open3d = () => {
    const from = sel ? idx(sel.t0) : 0, to = sel ? idx(sel.t1) : pts.length - 1;
    if (following) {
      m3 = openMap3d({ live: true, track, pts, kinds, edges, from, to, title: sel ? `Zjazd ${runs.indexOf(sel) + 1}` : 'Trwa nagrywanie', read: words, onSeek: (i) => seek(pts[i].t), onClose: () => { m3 = null; }, onRetry: open3d });
      show(sel ? from : last());
      return;
    }
    m3 = openMap3d({
      track, pts, kinds, edges, from, to, rate: label(),
      title: sel ? `Zjazd ${runs.indexOf(sel) + 1}` : 'Cały przejazd',
      read: (i) => `${kmh(pts[i].v)} km/h${edges[i] === null ? '' : `, kąt ${fmt(edges[i])}°`}`,
      onSeek: (i) => seek(pts[i].t),
      onPlay: () => { const i = replay?.place()?.i; if (i !== undefined && (i < from || i >= to - 1)) seek(pts[from].t); replay?.toggle(); },
      onRate: () => { setRate(RATES[(RATES.indexOf(replay?.rate) + 1) % RATES.length]); return label(); },
      onClose: () => { m3 = null; if (replay) { replay.covered = false; replay.toggle(false); if (replay.rate > 4) setRate(4); } },
      onRetry: open3d,
    });
    if (replay) replay.covered = true;
    const i = replay?.place()?.i ?? -1;
    if (i < from || i > to) seek(pts[from].t); else m3.show(i);
    m3.playing(!!replay?.playing);
  };
  $('#btnMap3d')?.addEventListener('click', open3d);
  // ---- part of a run as a section for the coach
  const picker = $('#picker');
  const closePicker = () => { if (!pick) return; pick = null; picker.hidden = true; picker.innerHTML = ''; };
  const points = (a, b) => { const o = []; for (let i = a; i <= b; i += 5) { const [lat, lon] = fromLocal(track.origin, pts[i].x, pts[i].y), k = track.pts.findIndex((q) => q.t >= pts[i].t); o.push({ lat, lon, alt: track.pts[k]?.h ?? null }); } return o; };
  $('#btnPick')?.addEventListener('click', () => {
    if (!sel) choose(runs.indexOf(runs.reduce((m, x) => (x.dist > m.dist ? x : m))));
    const a = idx(sel.t0), b = idx(sel.t1);
    pick = { a, b };
    picker.hidden = false;
    picker.innerHTML = `<b>Odcinek z tego zjazdu</b><label>Początek<input type="range" id="pkA" min="${a}" max="${b}" value="${a}"></label><label>Koniec<input type="range" id="pkB" min="${a}" max="${b}" value="${b}"></label>
      <p id="pkText"></p><label>Nazwa, tak ją przeczyta trener<input type="text" id="pkName" maxlength="30" autocomplete="off"></label>
      <div class="row gap"><button class="btn primary grow" id="pkSave">Zapisz odcinek</button><button class="btn" id="pkNo">Anuluj</button></div>`;
    $('#pkName').value = `Odcinek ${sections.all().length + 1}`;
    let made = null;
    const upd = (moved) => {
      const A = $('#pkA'), B = $('#pkB');
      if (+B.value - +A.value < 50) { if (moved === A) A.value = +B.value - 50; else B.value = +A.value + 50; }
      pick = { a: +A.value, b: +B.value };
      made = makeSection(points(pick.a, pick.b), '');
      const hole = pts.slice(pick.a, pick.b + 1).some((p) => !p.ok), bad = made.len < COACH.minLenM ? `Za krótki, potrzeba co najmniej ${COACH.minLenM} m.` : made.len > COACH.maxLenM ? 'Za długi, najwyżej 4 km.' : hole ? 'W tym miejscu brakuje GPS. Przesuń początek albo koniec.' : '';
      $('#pkText').textContent = `${fmt(made.len)} m${made.slope === null ? '' : `, średnio ${fmt(made.slope)}°`}. ${bad || (made.slope > 15 ? 'Dość stromo jak na ćwiczenia.' : '')}`;
      $('#pkSave').disabled = !!bad;
      draw(false);
      if (moved) show(+moved.value);
    };
    for (const id of ['#pkA', '#pkB']) $(id).addEventListener('input', (e) => upd(e.target));
    $('#pkNo').addEventListener('click', () => { closePicker(); draw(false); });
    $('#pkSave').addEventListener('click', () => {
      const name = $('#pkName').value.trim() || `Odcinek ${sections.all().length + 1}`;
      try { sections.add({ ...made, name }); } catch (e) { banner(`Nie udało się zapisać odcinka: ${errText(e)}`, 8); return; }
      closePicker(); draw(false); renderCoachNote();
      if (state.recorder.active) { if (live) live.coach.sections = sections.all(); else startCoach(); }
      banner(settings.get().on ? `Zapisano: ${name}.` : `Zapisano: ${name}. Trenera włączysz na karcie Jazda.`, 6);
    });
    upd(null);
    $('#trackMap').scrollIntoView({ block: 'start', behavior: 'smooth' });
  });
  draw();
  show(following ? last() : null);
  return {
    edges, kinds, show, playing: (on) => m3?.playing(on), close: () => { m3?.close(); if (map.full) full(false); map.close(); },
    busy: () => !!pick, open: () => map.full || !!m3,
    update(newTrack, newPts, newTurns) {
      const was = sel;
      track = newTrack; pts = newPts; turns = newTurns;
      derive();
      if (was) sel = runs.find((x) => Math.abs(x.t0 - was.t0) < 15000) ?? null;
      if ($('#runList')) $('#runList').innerHTML = runItems(runs);
      marks();
      if (m3) m3.update({ track, pts, kinds, edges, to: sel ? idx(sel.t1) : pts.length - 1 });
      draw(!map.own);
      const i = last();
      if (!sel || (i >= idx(sel.t0) && i <= idx(sel.t1))) { show(i); map.follow(); } else if (!m3) show(null);
    },
  };
}

// ---------------------------------------------------------------- map of the running recording
let liveMap = null, liveTimer = null;
function closeLiveMap() {
  clearTimeout(liveTimer);
  liveMap?.map?.close();
  liveMap = null;
  $('#liveMap').innerHTML = '';
}
function openLiveMap() {
  closeLiveMap();
  liveMap = { map: null, runs: -1 };
  refreshLiveMap();
}
/** Track and turns so far. The recording itself is only read; the full analysis comes at its end. */
function refreshLiveMap() {
  clearTimeout(liveTimer);
  const box = $('#liveMap'), note = $('#liveMapNote'), m = liveMap, began = performance.now();
  if (!m) return;
  try {
    if (!document.hidden && !m.map?.busy()) {
      const track = analyzeTrack(state.recorder.gps.map((f) => ({ ...f, t: f.tHostMs })));
      note.textContent = !state.recorder.active ? 'Nagrywanie jest zakończone. Cały przejazd jest na karcie Przejazdy.'
        : !gps.on ? 'Nagrywam bez lokalizacji, więc nie ma trasy do pokazania.'
          : !track ? 'Czekam na pierwsze pozycje GPS.' : 'Nagrywanie trwa. Kąty są wstępne, dokładne będą po zakończeniu.';
      if (track) {
        const pts = estimatePath(track, Object.values(state.count.yaw).filter((b) => b.t.length)), { turns } = state.count;
        // the page is built again only when the first run appears, which adds the list and a button
        if (!m.map || ((track.runs.length > 0) !== m.runs && !m.map.open())) {
          m.map?.close();
          m.runs = track.runs.length > 0;
          box.innerHTML = trackHtml(track, { devices: state.devices });
          $('h2', box)?.remove();
          m.map = setupMap(box, track, pts, turns, null);
        } else m.map.update(track, pts, turns);
      }
    }
  } catch (e) { log(`Mapa przejazdu: ${errText(e)}`); note.textContent = 'Nie udało się narysować trasy. Nagrywanie trwa dalej.'; }
  if (state.recorder.active) liveTimer = setTimeout(refreshLiveMap, Math.max(3000, 25 * (performance.now() - began)));   // long rides: less often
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
const BOARD_STEPS = {
  side: 'Stań na obu nogach, jeszcze bez deski. Po starcie odliczania unieś LEWĄ nogę i potrząsaj nią przez 3 s.',
  static: 'Zapnij obie nogi i stań na płaskim w swojej pozycji do jazdy, z lekko ugiętymi kolanami i deską płasko. Nie ruszaj się przez 3 s.',
  roll: 'Przechylaj deskę na palce i na pięty, kilka razy, przez 5 s. Możesz się czegoś przytrzymać.',
  tip: 'Unieś dziób deski, tył zostaje na śniegu, i opuść. Kilka razy przez 6 s.',
};
let calRes = null;

function renderCalSteps(active = -1) {
  $('#calSteps').innerHTML = CAL_STEPS.map((s, i) => `<li class="${i < active ? 'done' : i === active ? 'active' : ''}">${s.title}</li>`).join('');
}
renderCalSteps();

function renderCalStatus() {
  const el = $('#calStatus');
  if (!state.devices.length) { el.innerHTML = '<p>Najpierw połącz czujnik.</p>'; return; }
  el.innerHTML = state.devices.map((d) => {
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
  if (gear.board) step = { ...step, text: BOARD_STEPS[step.id] };
  for (let i = 3; i > 0; i--) {
    panel.innerHTML = `<div class="big">${step.title}</div><p>${step.text}</p><div class="countdown">${i}</div>`;
    await new Promise((r) => setTimeout(r, 1000));
  }
  panel.innerHTML = `<div class="big">${step.title}</div><p>${step.text}</p><div class="countdown">Teraz</div>`;
}

/** Putting the bindings on takes longer than a countdown. */
const strapIn = (panel) => new Promise((go) => {
  panel.innerHTML = '<div class="big">Zapnij deskę</div><p>Stań na płaskim i zapnij obie nogi. Potem dotknij „Dalej”.</p><button class="btn primary wide">Dalej</button>';
  $('button', panel).addEventListener('click', go);
});

$('#btnCalReset').addEventListener('click', () => {
  if (!confirm(`Usunąć kalibrację (${gear.board ? 'snowboard' : 'narty'}) wszystkich połączonych czujników?`)) return;
  for (const d of state.devices) {
    localStorage.removeItem(calKey(d.id, gear.board));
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
    for (const d of devs) { if (!d.streaming || isStill(d)) await d.startStream(0); }
    for (let si = 0; si < CAL_STEPS.length; si++) {
      const step = CAL_STEPS[si];
      if (step.needs2 && devs.length < 2) continue;
      renderCalSteps(si);
      if (gear.board && step.id === 'static') await strapIn(panel);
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
      const c = { R: r.pitch.R, gyroBias: r.static.gyroBias, side: d.side, board: gear.board, goofy: gear.board && gear.goofy, time: Math.floor(Date.now() / 1000) };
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
    if (step.id === 'tip') r = res.pitch = cal.pitchStep(samples, res.roll);
    if (!r.ok) allOk = false;
    const info = r.peakDeg ? `, dziób uniesiony o ${r.peakDeg.toFixed(0)}°` : '';
    log(`kalibracja, ${step.title.toLowerCase()}, ${d.name} (${deviceSideName(d).toLowerCase()}): ${r.ok ? `OK${info}` : r.reason}, ${samples.length} próbek`);
    lines.push(`${d.name}: ${r.ok ? `<span class="ok">OK</span>${info}` : `<span class="bad">${r.reason}</span>`} <span class="fine">(${samples.length} próbek)</span>`);
  }
  panel.innerHTML = `<div class="big">${step.title}</div>` + lines.map((l) => `<div>${l}</div>`).join('');
  return allOk;
}

// ---------------------------------------------------------------- skis or snowboard
/** Everything on the page that depends on the choice. */
function applyGear() {
  const { board, goofy } = gear;
  document.body.classList.toggle('board', board);
  $$('#gearSport button').forEach((b) => b.classList.toggle('on', (b.dataset.v === 'board') === board));
  $$('#gearStance button').forEach((b) => b.classList.toggle('on', b.dataset.v === gear.stance));
  $('#stanceNote').textContent = goofy ? 'goofy' : 'regular';
  $('#lblL').textContent = board ? `Lewa, ${goofy ? 'tył' : 'przód'}` : 'Lewa';
  $('#lblR').textContent = board ? `Prawa, ${goofy ? 'przód' : 'tył'}` : 'Prawa';
  $('#edgeName').textContent = '–';
  $('#sidecut').value = localStorage.getItem(gear.sidecutKey()) ?? '';
  view.setRig(board ? { goofy } : null);
}
/** The setting must not change under a recording or a calibration that is running. */
function chooseGear(key, v) {
  if (localStorage.getItem(key) === v) return;
  if (state.recorder.active || state.recBusy) { banner('Najpierw zakończ przejazd.', 6); return; }
  if ($('#btnCalStart').disabled) { banner('Najpierw dokończ kalibrację.', 6); return; }
  const was = gear.board;
  localStorage.setItem(key, v);
  for (const d of state.devices) {
    const c = loadCal(d.id);
    d.calibration = c && cal.isRotation(c.R, 1e-2) ? forStance(c, gear.stance) : null;
    state.proc.get(d.id)?.setCalibration(d.calibration);
    state.proc.get(d.id)?.reset();
    state.live.set(d.id, { t: [], roll: [], acc: [[], [], []] });
  }
  state.count = newCount(Infinity);
  applyGear();
  renderDevices();
  if (was !== gear.board && state.devices.some((d) => !d.calibration)) banner(`${gear.board ? 'Snowboard' : 'Narty'}: zrób kalibrację, zanim ruszysz.`, 8);
}
$$('#gearSport button').forEach((b) => b.addEventListener('click', () => chooseGear('em.sport', b.dataset.v)));
$$('#gearStance button').forEach((b) => b.addEventListener('click', () => chooseGear('em.stance', b.dataset.v)));
applyGear();

// ---------------------------------------------------------------- background / lock screen
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'hidden') {
    if (!state.recorder.active && !state.recBusy && !state.capture) {
      // nobody looks and nothing is recorded: the sensors stop measuring and save their batteries
      for (const d of state.devices) {
        if (d.state !== 'connected' || !d.streaming) continue;
        state.paused.add(d);
        d.stopStream().catch((e) => log(`${d.name}: ${errText(e)}`));
      }
      return;
    }
    state.recorder.note('app hidden (screen locked / background)');
    const now = hostNow();
    state.bg = { since: now, n: 0, last: now, maxGap: 0 };
    state.recorder.flush();
    if (state.recorder.active) log(native ? 'Aplikacja w tle – odbieram dane dalej.' : 'Ekran zablokowany/aplikacja w tle – czujniki buforują dane we flash.');
    return;
  }
  for (const d of state.paused) {
    if (!state.devices.includes(d) || d.state !== 'connected') continue;   // onReconnected starts it
    state.proc.get(d.id)?.reset();
    d.startStream(0).catch((e) => log(`${d.name}: ${errText(e)}`));
  }
  state.paused.clear();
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
renderCoachNote();
const APP_BUILD = '2026-12-30b';  // bump on changes: confirms the phone loaded the new code
log(`EdgeMaster ${native ? 'iPhone' : 'web app'} gotowa (build ${APP_BUILD}, ${navigator.userAgent.match(/(Bluefy|Edg|Chrome|Safari)\/[\d.]+/g)?.join(' ') ?? 'unknown browser'}).`);
// Last line on purpose: a downloaded version becomes permanent only if the script got this far.
native?.update?.booted().then((r) => {
  if (r === 'updated') log(`Aktualizacja do ${APP_BUILD} zakończona.`);
  if (r === 'failed') log('Nowa wersja nie uruchomiła się – przywrócono poprzednią.');
}).catch((e) => log(`Zatwierdzenie aktualizacji: ${errText(e)}`));
