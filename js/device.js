// Web Bluetooth driver for one EdgeMaster sensor.
// Events (EventTarget): 'state' {state}, 'packet' {pkt}, 'status' {status}, 'event' {ev, payload},
//                       'log' {msg}, 'restarted' {clock: model of the time before the sensor was off}
import * as P from '../protocol/protocol.js';
import { ClockModel, hostNow } from '../algorithms/timesync.js';

const GATT_TIMEOUT_MS = 20000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Readable text for any thrown value: Bluefy/WebKit sometimes reject with plain strings
 *  or objects without .message (seen as "undefined" in the log on iPhone, 2026-12-18). */
export function errText(e) {
  if (e == null) return String(e);
  if (typeof e === 'string') return e;
  const parts = [e.name, e.message].filter((x) => x && x !== 'Error');
  if (parts.length) return parts.join(': ');
  try { const j = JSON.stringify(e); if (j && j !== '{}') return j; } catch { /* ignore */ }
  return String(e);
}
// Older WebKit-based Web Bluetooth implementations only offer writeValue().
const writeRsp = (ch, v) => (ch.writeValueWithResponse ? ch.writeValueWithResponse(v) : ch.writeValue(v));
const writeNoRsp = (ch, v) => (ch.writeValueWithoutResponse ? ch.writeValueWithoutResponse(v) : ch.writeValue(v));

// The platform returns the same object every time a sensor is chosen. Two drivers on one sensor
// would both handle its data, the older one with an outdated clock (2026-12-23).
const drivers = new WeakMap();

export class EdgeMasterDevice extends EventTarget {
  /** The driver in use (connected or reconnecting), else a new one that replaces the old one. */
  static of(bt) {
    const old = drivers.get(bt);
    if (old?.wantConnected) return old;
    old?._dispose();
    const dev = new EdgeMasterDevice(bt);
    drivers.set(bt, dev);
    return dev;
  }
  static supported() {
    return !!(navigator.bluetooth && navigator.bluetooth.requestDevice);
  }

  /** Must be called from a user gesture. */
  static async request(log = () => {}) {
    const optionalServices = [P.UUID.otaService, P.UUID.deviceInfo];
    // Bluefy (iPhone) has rejected the request before showing the chooser, so try
    // progressively simpler forms. Only "user cancelled" (NotFoundError) stops early.
    const variants = [
      ['service filter', { filters: [{ services: [P.UUID.service] }], optionalServices }],
      ['name filter', { filters: [{ namePrefix: 'EdgeMaster' }], optionalServices: [P.UUID.service, ...optionalServices] }],
      ['all devices', { acceptAllDevices: true, optionalServices: [P.UUID.service, ...optionalServices] }],
    ];
    let last;
    for (const [label, opts] of variants) {
      try {
        const bt = await navigator.bluetooth.requestDevice(opts);
        return EdgeMasterDevice.of(bt);
      } catch (e) {
        last = e;
        if (e?.name === 'NotFoundError' && /cancel/i.test(e?.message ?? '')) throw e;
        log(`requestDevice (${label}) odrzucone: ${errText(e)}`);
        // a rejection that came after the chooser was shown (user gesture consumed)
        // cannot be retried without a new tap -> report it
        if (e?.name === 'SecurityError') throw e;
      }
    }
    throw last;
  }

  constructor(bt) {
    super();
    this.bt = bt;
    this.name = bt.name || 'EdgeMaster';
    this.state = 'disconnected';
    this.wantConnected = false;
    this.info = null;
    this.status = null;
    this.fwRevision = null;
    this.chars = {};
    this.seq = 0;
    this.pending = new Map();
    this.gattQueue = Promise.resolve();   // Web Bluetooth allows one GATT op at a time
    this.hold = null;                     // promise: no GATT operations until it settles (see backfill)
    this._newLink();
    this.clock = new ClockModel();
    this.syncTimer = null;
    this.reconnectAttempt = 0;
    this.side = 0;
    this.streaming = false;
    this.lastPacketAt = 0;
    this._bound = new WeakSet();   // characteristic objects that already have our listeners
    this._reconnecting = false;
    this._disposed = false;
    this._bootAt = null;           // hostNow() when the sensor was switched on
    this._onDisc = () => this._handleDisconnect();
    bt.addEventListener('gattserverdisconnected', this._onDisc);
  }

  _dispose() {
    this._disposed = true;
    this.wantConnected = false;
    clearInterval(this.syncTimer);
    this.bt.removeEventListener('gattserverdisconnected', this._onDisc);
  }

  /** The clock of the sensor starts at 0 when it is switched on: older sync rounds do not apply. */
  _checkRestart() {
    const bootAt = hostNow() - this.status.uptimeS * 1000;
    const restarted = this._bootAt !== null && bootAt - this._bootAt > 5000;
    this._bootAt = bootAt;
    if (!restarted) return;
    const clock = this.clock;
    this.clock = new ClockModel();
    this._log('czujnik był wyłączony, zegar liczony od nowa');
    this.dispatchEvent(new CustomEvent('restarted', { detail: { clock } }));
  }

  get id() { return this.info?.uid ?? this.bt.id; }

  _setState(s) {
    this.state = s;
    this.dispatchEvent(new CustomEvent('state', { detail: { state: s } }));
  }
  _log(msg) { this.dispatchEvent(new CustomEvent('log', { detail: { msg: `[${this.name}] ${msg}` } })); }

  /** Everything started on the previous link fails now. */
  _newLink() {
    this._linkLost?.(new Error('disconnected'));
    this.link = new Promise((_, reject) => { this._linkLost = reject; });
    this.link.catch(() => {});
    this.gattQueue = Promise.resolve();
  }
  /** Runs one GATT operation at a time. Always settles: an operation that was running or queued
   *  when the link dropped may never be answered by the platform (iPhone, 2026-12-22: STOP was
   *  stuck behind one until it was pressed again). */
  _gatt(fn) {
    const link = this.link;
    const run = async () => {
      let timer;
      try {
        await Promise.race([this.hold, link]);
        return await Promise.race([
          Promise.resolve().then(() => (link === this.link ? fn() : link)), link,
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('brak odpowiedzi czujnika')), GATT_TIMEOUT_MS); }),
        ]);
      } finally { clearTimeout(timer); }
    };
    const p = this.gattQueue.then(run);
    this.gattQueue = p.catch(() => {});
    return p;
  }

  async connect() {
    this.wantConnected = true;
    this._setState('connecting');
    // Each step is named so a failure on a new browser (Bluefy) says where it stopped.
    let step = 'gatt.connect';
    try {
      const server = await this.bt.gatt.connect();
      step = 'service EdgeMaster';
      const svc = await server.getPrimaryService(P.UUID.service);
      for (const k of ['data', 'control', 'response', 'info', 'status']) {
        step = `characteristic ${k}`;
        this.chars[k] = await svc.getCharacteristic(P.UUID[k]);
      }
      step = 'optional services';
      await this._connectOptional(server);
      step = 'read info';
      this.info = P.parseInfo(await this.chars.info.readValue());
      this.side = this.info.side;
      step = 'read status';
      this.status = P.parseStatus(await this.chars.status.readValue());
      this._checkRestart();
      // A browser may hand out new characteristic objects after a reconnect: bind per object.
      const bind = (ch, fn) => {
        if (this._bound.has(ch)) return;
        this._bound.add(ch);
        ch.addEventListener('characteristicvaluechanged', (e) => { if (!this._disposed) fn(e.target.value); });
      };
      bind(this.chars.response, (v) => this._onResponse(v));
      bind(this.chars.data, (v) => this._onData(v));
      bind(this.chars.status, (v) => {
        this.status = P.parseStatus(v);
        this.dispatchEvent(new CustomEvent('status', { detail: { status: this.status } }));
      });
      for (const k of ['response', 'data', 'status']) {
        step = `notifications ${k}`;
        await this.chars[k].startNotifications();
      }
    } catch (e) {
      const err = new Error(`${step}: ${errText(e)}`);
      err.name = e?.name || 'ConnectError';
      err.step = step;
      throw err;
    }
    this.reconnectAttempt = 0;
    this._setState('connected');
    this._log(`connected fw ${this.info.fw} uid ${this.info.uid}`);
    this.dispatchEvent(new CustomEvent('status', { detail: { status: this.status } }));
    this._startSyncLoop();
  }

  async _connectOptional(server) {
    try {
      const dis = await server.getPrimaryService(P.UUID.deviceInfo);
      const fw = await dis.getCharacteristic(P.UUID.fwRevision);
      this.fwRevision = new TextDecoder().decode(await fw.readValue());
    } catch { this.fwRevision = null; }
    try {
      const ota = await server.getPrimaryService(P.UUID.otaService);
      this.chars.otaControl = await ota.getCharacteristic(P.UUID.otaControl);
      this.chars.otaData = await ota.getCharacteristic(P.UUID.otaData);
    } catch { this.chars.otaControl = this.chars.otaData = null; }
  }


  async disconnect() {
    this.wantConnected = false;
    clearInterval(this.syncTimer);
    try { this.bt.gatt.disconnect(); } catch { /* also aborts a pending connect */ }
    this._setState('disconnected');
  }

  async _handleDisconnect() {
    clearInterval(this.syncTimer);
    for (const [, p] of this.pending) p.reject(new Error('disconnected'));
    this.pending.clear();
    this._newLink();
    if (!this.wantConnected) { this._setState('disconnected'); return; }
    this._setState('reconnecting');
    if (this._reconnecting) return;    // the loop below is already running and will retry
    this._reconnecting = true;
    try {
      while (this.wantConnected) {
        const delay = Math.min(10000, 500 * 2 ** this.reconnectAttempt++);
        this._log(`reconnect in ${delay} ms`);
        await sleep(delay);
        if (!this.wantConnected) break;
        try {
          await this.connect();
          if (!this.bt.gatt.connected) continue;   // dropped again during the last step
          this.dispatchEvent(new CustomEvent('reconnected'));
          return;
        } catch (e) {
          if (!this.wantConnected) break;
          this._log(`reconnect failed: ${errText(e)}`);
          this._setState('reconnecting');
          // linked but setup failed half-way: start again from a clean link
          if (this.bt.gatt.connected) try { this.bt.gatt.disconnect(); } catch { /* ignore */ }
        }
      }
    } finally { this._reconnecting = false; }
  }

  _onData(v) {
    const pkt = P.parseDataPacket(v);
    this.lastPacketAt = hostNow();
    this.dispatchEvent(new CustomEvent('packet', { detail: { pkt } }));
  }

  _onResponse(v) {
    const r = P.parseResponse(v);
    if (r.kind === 'rsp') {
      const key = (r.op << 8) | r.seq;
      const p = this.pending.get(key);
      if (p) {
        this.pending.delete(key);
        p.resolve({ status: r.status, payload: r.payload, tRecv: hostNow() });
      }
    } else if (r.kind === 'evt') {
      this.dispatchEvent(new CustomEvent('event', { detail: r }));
    }
  }

  /** Sends a command and waits for its response. Throws on non-OK status unless allowFail. */
  async cmd(op, payload = new Uint8Array(0), { timeout = 4000, allowFail = false, onSend = null } = {}) {
    if (!this.chars.control) throw new Error('not connected');
    this.seq = (this.seq + 1) & 0xff;
    const seq = this.seq;
    const key = (op << 8) | seq;
    const res = new Promise((resolve, reject) => this.pending.set(key, { resolve, reject }));
    res.catch(() => {});   // the link may drop while the write below is still pending
    let tSend = 0, timer, r;
    try {
      await this._gatt(() => {
        tSend = hostNow();
        onSend?.();
        return writeRsp(this.chars.control, P.encodeCommand(op, seq, payload));
      });
      // counted from here: the command may have waited in the queue for a while
      timer = setTimeout(() => {
        const p = this.pending.get(key);
        this.pending.delete(key);
        p?.reject(new Error(`timeout op 0x${op.toString(16)}`));
      }, timeout);
      r = await res;
    } finally { clearTimeout(timer); this.pending.delete(key); }
    r.tSend = tSend;
    if (r.status !== 0 && !allowFail) throw new Error(`command 0x${op.toString(16)} failed: ${P.STATUS_CODE[r.status] ?? r.status}`);
    return r;
  }

  async startStream(odr = P.ODR.HZ104) {
    const r = await this.cmd(P.CMD.START_STREAM, new Uint8Array([odr]));
    this.streaming = true;
    return new DataView(r.payload.buffer, r.payload.byteOffset).getUint32(0, true);
  }
  async stopStream() { this.streaming = false; await this.cmd(P.CMD.STOP_STREAM); }
  logStart() { return this.cmd(P.CMD.LOG_START); }
  logStop() { return this.cmd(P.CMD.LOG_STOP); }
  logErase() { return this.cmd(P.CMD.LOG_ERASE); }
  /** `hold`: promise that settles when the range has arrived. Until then nothing else is written:
   *  firmware up to 0.1.3 loses the answer to a write while its transmit buffers are full of
   *  back-fill data, and iOS drops the link 30 s later (fixed in 0.1.4). */
  backfill(from, to, hold = null) { return this.cmd(P.CMD.BACKFILL, P.u32(from, to), { onSend: () => { this.hold = hold; } }); }
  identify(seconds = 4) { return this.cmd(P.CMD.IDENTIFY, new Uint8Array([seconds])); }
  async setSide(side) { await this.cmd(P.CMD.SET_SIDE, new Uint8Array([side])); this.side = side; if (this.info) this.info.side = side; }
  setAntenna(ext) { return this.cmd(P.CMD.SET_ANTENNA, new Uint8Array([ext ? 1 : 0])); }
  async refreshStatus() {
    this.status = P.parseStatus(await this._gatt(() => this.chars.status.readValue()));
    this.dispatchEvent(new CustomEvent('status', { detail: { status: this.status } }));
    return this.status;
  }
  async writeCalibration(blob) {
    for (let off = 0; off < blob.length; off += 32) {
      const part = blob.subarray(off, Math.min(blob.length, off + 32));
      const payload = new Uint8Array(1 + part.length);
      payload[0] = off;
      payload.set(part, 1);
      await this.cmd(P.CMD.CAL_WRITE, payload);
    }
  }
  async readCalibration() {
    const out = new Uint8Array(P.CAL_BLOB_SIZE);
    for (let off = 0; off < P.CAL_BLOB_SIZE; off += 32) {
      const r = await this.cmd(P.CMD.CAL_READ, new Uint8Array([off, 32]));
      out.set(r.payload.subarray(0, 32), off);
    }
    return out;
  }

  /** One sync round: a few pings, keep the best (min RTT). */
  async syncRound(pings = 5) {
    for (let i = 0; i < pings; i++) {
      const r = await this.cmd(P.CMD.TIME_SYNC, P.u32(i), { timeout: 2000 });
      const d = new DataView(r.payload.buffer, r.payload.byteOffset, r.payload.byteLength);
      this.clock.addPing(r.tSend, r.tRecv, d.getUint32(4, true));
      await sleep(30);
    }
    this.clock.endRound();
  }

  _startSyncLoop() {
    clearInterval(this.syncTimer);
    let busy = false;
    const run = async () => {
      if (busy) return;
      busy = true;
      try { await this.syncRound(); } catch (e) { this._log(`sync: ${errText(e)}`); } finally { busy = false; }
    };
    run();
    this.syncTimer = setInterval(run, 10000);
  }

  /** Device u32 microseconds -> host ms (hostNow() timeline), unwrapped near the
   *  latest sync point. */
  devToHostMs(devUs32) {
    const c = this.clock;
    if (!c.valid) return null;
    const ref = c.rounds[c.rounds.length - 1].dev;
    const ref32 = ref % 2 ** 32;
    let delta = devUs32 - ref32;
    if (delta > 2 ** 31) delta -= 2 ** 32;
    if (delta < -(2 ** 31)) delta += 2 ** 32;
    return c.toHostMs(ref + delta);
  }

  // ---- OTA (Silicon Labs application-based OTA service) ----------------------
  get otaAvailable() { return !!(this.chars.otaControl && this.chars.otaData && (this.info?.caps & P.CAP.OTA)); }

  /**
   * Uploads a GBL file. The device verifies integrity/signature/compatibility when
   * the END command (0x03) is written and rejects with an ATT error if invalid; on
   * success it reboots into the bootloader, which installs the image.
   */
  async otaUpload(gbl, { chunk = 128, onProgress = () => {}, withResponseEvery = 1 } = {}) {
    if (!this.chars.otaControl) throw new Error('OTA service not available');
    const ctl = this.chars.otaControl, data = this.chars.otaData;
    const bytes = new Uint8Array(gbl);
    await this._gatt(() => writeRsp(ctl, new Uint8Array([0x00])));
    let n = 0;
    for (let off = 0; off < bytes.length; off += chunk) {
      const part = bytes.subarray(off, Math.min(bytes.length, off + chunk));
      const last = off + chunk >= bytes.length;
      // Every chunk is acknowledged by default: unacknowledged writes can be dropped by the
      // sensor when it is busy erasing flash (3 of 1139 chunks lost, 2026-12-22). A damaged
      // image is always rejected, but the whole upload would have to be repeated.
      const useRsp = last || !data.properties.writeWithoutResponse || (++n % withResponseEvery === 0);
      await this._gatt(() => (useRsp ? writeRsp(data, part) : writeNoRsp(data, part)));
      onProgress(Math.min(1, (off + part.length) / bytes.length));
    }
    // END: device verifies the image; an ATT error here means it was rejected
    await this._gatt(() => writeRsp(ctl, new Uint8Array([0x03])));
    this._log('OTA image accepted, device rebooting to install');
  }
}
