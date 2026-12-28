// Session recording: collects samples of both boots by sequence number, detects gaps,
// back-fills them from the sensors' RAM/flash buffers, maps device time to a common
// host timeline and stores finished sessions in IndexedDB.
import { ACC_LSB_G, GYR_LSB_DPS, ODR_HZ, PKT, PKT_FLAG, STATE, EVT } from '../protocol/protocol.js';
import { ClockModel, fitSampleClock, hostNow, unwrapNear } from '../algorithms/timesync.js';

/** Where a recorded sample came from (diagnostics of the lock-screen / background path).
 *  LIVE: normal notification; DELAYED: live packet sent from the sensor's RAM backlog after
 *  the link stalled (flag DELAYED); BACKFILL: requested later from the RAM ring / flash log. */
export const SRC = { LIVE: 1, DELAYED: 2, BACKFILL: 3 };
export const SRC_LETTER = ['', 'L', 'D', 'B'];

/** Store of samples keyed by sequence number (chunked, sparse-safe). */
export class SampleStore {
  constructor() {
    this.chunks = new Map(); // chunkIndex -> {raw Int16Array(CH*6), t Float64Array(CH) (device us unwrapped), has Uint8Array(CH)}
    this.count = 0;
    this.minSeq = Infinity;
    this.maxSeq = -Infinity;
    this.dirty = new Set();   // chunk indices changed since the last journal write
  }
  static CH = 1024;
  _chunk(seq) {
    const ci = Math.floor(seq / SampleStore.CH);
    let c = this.chunks.get(ci);
    if (!c) {
      c = { raw: new Int16Array(SampleStore.CH * 6), t: new Float64Array(SampleStore.CH), has: new Uint8Array(SampleStore.CH), src: new Uint8Array(SampleStore.CH) };
      this.chunks.set(ci, c);
    }
    return c;
  }
  /** src: SRC.* of the first copy received (a later duplicate keeps the original source). */
  put(seq, raw6, tDevUs, src = SRC.LIVE) {
    const c = this._chunk(seq);
    const k = seq % SampleStore.CH;
    this.dirty.add(Math.floor(seq / SampleStore.CH));
    if (!c.has[k]) { this.count++; c.src[k] = src; }
    c.has[k] = 1;
    c.raw.set(raw6, k * 6);
    c.t[k] = tDevUs;
    if (seq < this.minSeq) this.minSeq = seq;
    if (seq > this.maxSeq) this.maxSeq = seq;
  }
  /** Puts back a chunk read from the journal. */
  loadChunk(ci, c) {
    this.chunks.set(ci, c);
    for (let k = 0; k < SampleStore.CH; k++) {
      if (!c.has[k]) continue;
      const seq = ci * SampleStore.CH + k;
      this.count++;
      if (seq < this.minSeq) this.minSeq = seq;
      if (seq > this.maxSeq) this.maxSeq = seq;
    }
  }
  has(seq) {
    const c = this.chunks.get(Math.floor(seq / SampleStore.CH));
    return !!c && !!c.has[seq % SampleStore.CH];
  }
  /** Missing ranges [from, to] inclusive within [lo, hi]. */
  gaps(lo = this.minSeq, hi = this.maxSeq) {
    const out = [];
    let start = null;
    for (let s = lo; s <= hi; s++) {
      if (!this.has(s)) { if (start === null) start = s; }
      else if (start !== null) { out.push([start, s - 1]); start = null; }
    }
    if (start !== null) out.push([start, hi]);
    return out;
  }
  /** Ordered arrays of the samples present. */
  toArrays() {
    const n = this.count;
    const seq = new Uint32Array(n), t = new Float64Array(n), raw = new Int16Array(n * 6), src = new Uint8Array(n);
    let j = 0;
    for (let s = this.minSeq; s <= this.maxSeq && j < n; s++) {
      const c = this.chunks.get(Math.floor(s / SampleStore.CH));
      const k = s % SampleStore.CH;
      if (!c || !c.has[k]) continue;
      seq[j] = s;
      t[j] = c.t[k];
      src[j] = c.src[k];
      raw.set(c.raw.subarray(k * 6, k * 6 + 6), j * 6);
      j++;
    }
    return { seq, tDevUs: t, raw, src };
  }
}

/** Back-fill is requested in pieces of this many samples so that other commands (STOP, clock
 *  sync) get their turn in between. */
const BACKFILL_CHUNK = 4000;
const GPS_CHUNK = 256;   // fixes per journal entry

/** Per-device recording state. */
export class DeviceRecording {
  constructor(device) {
    this.device = device;      // null after an app restart until the sensor is connected again
    this.store = new SampleStore();
    this.firstSeq = null;
    this.odr = 0;
    this.overruns = 0;
    this.first = null;         // {seq, t} of the first packet (t: unwrapped device us)
    this.ref = null;           // {seq, t} of the newest packet
    this.bfCount = 0;          // back-filled samples received, highest seq of the current request
    this.bfHigh = -1;
    this.lost = false;         // the sensor was switched off: its data ends there
    this._meta = null;
    this._clock = null;
  }
  get clock() { return this.device?.clock ?? this._clock; }
  get meta() {
    const d = this.device;
    if (d) this._meta = { uid: d.info.uid, name: d.name, side: d.side, fw: d.info.fw, cal: d.calibration ?? null };
    return this._meta;
  }
  /** Sample period: measured over the recording once it is long enough, else nominal. */
  get periodUs() {
    const nominal = 1e6 / ODR_HZ[this.odr];
    if (!this.ref || this.ref.seq - this.first.seq < 500) return nominal;
    const p = (this.ref.t - this.first.t) / (this.ref.seq - this.first.seq);
    return Math.abs(p / nominal - 1) < 0.06 ? p : nominal;
  }
  /** The u32 device time wraps every 71.6 min. The sequence number says roughly when a sample
   *  was taken, so data back-filled after a pause of any length gets the right wrap count. */
  _unwrap(t32, seq) {
    if (!this.ref) { this.first = this.ref = { seq, t: t32 }; return t32; }
    const t = unwrapNear(t32, this.ref.t + (seq - this.ref.seq) * this.periodUs);
    if (seq > this.ref.seq) this.ref = { seq, t };
    return t;
  }
  toJSON() {
    return { ...this.meta, clock: this.clock.toJSON(), firstSeq: this.firstSeq, odr: this.odr, overruns: this.overruns, first: this.first, ref: this.ref };
  }
  static from(o) {
    const r = new DeviceRecording(null);
    r._meta = { uid: o.uid, name: o.name, side: o.side, fw: o.fw, cal: o.cal };
    r._clock = ClockModel.from(o.clock);
    Object.assign(r, { firstSeq: o.firstSeq, odr: o.odr, overruns: o.overruns, first: o.first, ref: o.ref });
    return r;
  }
  addPacket(pkt) {
    if (this.firstSeq !== null && pkt.seq + pkt.n <= this.firstSeq) return; // before the session
    this.odr = pkt.odr;
    if (pkt.flags & 1) this.overruns++;
    if (pkt.type === PKT.BACKFILL) { this.bfCount += pkt.n; this.bfHigh = Math.max(this.bfHigh, pkt.seq + pkt.n - 1); }
    const t0 = this._unwrap(pkt.t0, pkt.seq);
    const period = this.periodUs;
    const src = pkt.type === PKT.BACKFILL ? SRC.BACKFILL : (pkt.flags & PKT_FLAG.DELAYED ? SRC.DELAYED : SRC.LIVE);
    for (let i = 0; i < pkt.n; i++) {
      const seq = pkt.seq + i;
      if (this.firstSeq !== null && seq < this.firstSeq) continue;
      this.store.put(seq, pkt.raw.subarray(i * 6, i * 6 + 6), t0 + i * period, src);
    }
  }
}

export class Recorder extends EventTarget {
  constructor() {
    super();
    this.active = false;
    this.recs = new Map(); // device.id -> DeviceRecording
    this.startedAt = null;
    this.gps = [];      // fixes of the phone {tHostMs, lat, lon, acc, alt, altAcc, speed, course}
    this._gpsSaved = 0;
    this.events = [];   // {tHostMs, what}: background/lock and link events during the session
    this.pending = false; // an unfinished recording was restored and waits for its sensors
    this.journal = null;  // set by the app (recordingJournal); null = no crash protection
    this._journalTimer = null;
  }

  /** Marks an event (app hidden/visible, disconnect, reconnect, back-fill) in the session. */
  note(what) { if (this.active) this.events.push({ tHostMs: hostNow(), what }); }

  addFix(fix) { if (this.active) this.gps.push(fix); }

  async start(devices, { odr = 0 } = {}) {
    if (this.pending) throw new Error('unfinished recording not saved yet');
    await this.clearJournal();
    this.recs.clear();
    this.events = [];
    this.gps = [];
    this._gpsSaved = 0;
    this.startedAt = new Date();
    for (const d of devices) {
      const rec = new DeviceRecording(d);
      this.recs.set(d.id, rec);
      if (d.info.caps & 1) {
        try { await d.logErase(); } catch { /* log may be busy */ }
        await d.logStart();
      }
      rec.odr = odr;
      rec.firstSeq = await d.startStream(odr);
    }
    this.active = true;
    await this._startJournal();
  }

  // ---- crash protection: the running recording is written to IndexedDB every 10 s, so it
  // survives iOS closing the app. The sensors keep logging on their own meanwhile.
  async _startJournal() {
    clearInterval(this._journalTimer);
    if (!this.journal) return;
    this._journalTimer = setInterval(() => this.flush(), 10000);
    await this.flush();
  }
  async flush() {
    if (!this.journal || !this.active || this._flushing) return;
    this._flushing = true;
    const taken = [];
    try {
      const chunks = [];
      for (const [id, rec] of this.recs) {
        const list = [...rec.store.dirty];
        rec.store.dirty.clear();
        taken.push([rec, list]);
        for (const ci of list) chunks.push([`c|${id}|${ci}`, { id, ci, ...rec.store.chunks.get(ci) }]);
      }
      const nGps = this.gps.length;
      for (let c = Math.floor(this._gpsSaved / GPS_CHUNK); c * GPS_CHUNK < nGps; c++) chunks.push([`g|${String(c).padStart(6, '0')}`, this.gps.slice(c * GPS_CHUNK, (c + 1) * GPS_CHUNK)]);
      await this.journal.write(this.snapshot(), chunks);
      this._gpsSaved = nGps;
    } catch (e) {
      for (const [rec, list] of taken) for (const ci of list) rec.store.dirty.add(ci);
      this.dispatchEvent(new CustomEvent('journalerror', { detail: { error: e } }));
    } finally { this._flushing = false; }
  }
  snapshot() {
    return { startedAt: this.startedAt.toISOString(), events: this.events, savedAt: Date.now(), recs: [...this.recs.values()].map((r) => r.toJSON()) };
  }
  /** Loads an unfinished recording, if there is one. Returns its snapshot or null. */
  async restore() {
    const j = await this.journal?.read();
    if (!j) return null;
    this.recs.clear();
    for (const o of j.meta.recs) this.recs.set(o.uid, DeviceRecording.from(o));
    for (const c of j.chunks) this.recs.get(c.id)?.store.loadChunk(c.ci, { raw: c.raw, t: c.t, has: c.has, src: c.src });
    this.startedAt = new Date(j.meta.startedAt);
    this.events = j.meta.events;
    this.gps = (j.gps ?? []).flat();
    this._gpsSaved = this.gps.length;
    this.pending = true;
    return j.meta;
  }
  /**
   * Continues a recording with a sensor that has just been connected: after an app restart,
   * or when the sensor was removed and added again while recording.
   * 'none'    - the sensor does not belong to an open recording
   * 'lost'    - it does, but restarted or stopped logging: the missing part no longer exists
   * 'resumed' - recording is active again; the caller starts the stream and back-fills
   */
  async attach(device) {
    const rec = this.recs.get(device.id);
    if (!(this.pending || this.active) || !rec || rec.device === device) return 'none';
    const st = await device.refreshStatus();
    const ageS = (Date.now() - this.startedAt.getTime()) / 1000;
    // a sensor left alone for 50 min stops logging, but still has everything up to then
    const has = (st.state & STATE.LOGGING) || (st.logNewest ?? -1) > rec.store.maxSeq;
    if (!has || st.uptimeS < ageS - 5 || st.nextSeq <= rec.store.maxSeq) { rec.lost = true; return 'lost'; }
    const clock = rec.clock;
    clock.absorb(device.clock);
    device.clock = clock;
    rec.device = device;
    this.pending = false;
    if (!this.active) {
      this.active = true;
      await this._startJournal();
    }
    await this.keepLogging(device, st);
    return 'resumed';
  }
  /** Starts the log of the sensor again if it was left alone so long that it stopped it. */
  async keepLogging(device, st = null) {
    const rec = this.recs.get(device.id);
    if (!this.active || rec?.device !== device || !(device.info?.caps & 1)) return;
    st ??= await device.refreshStatus();
    if (st.state & STATE.LOGGING) return;
    await device.logStart();
    this.note(`${device.name} had stopped logging, started again`);
  }
  /** The sensor was switched off and on: its log has stopped and sequence numbers and clock start
   *  again. The recording keeps what it has, on the clock of that time. */
  sensorRestarted(device, clock) {
    const rec = this.recs.get(device.id);
    if (!this.active || rec?.device !== device) return false;
    rec.toJSON();                 // keeps name, side and calibration
    rec._clock = clock;
    rec.device = null;
    rec.lost = true;
    this.note(`${device.name} was switched off, its data ends here`);
    return true;
  }
  /** Ends a restored recording with the data that is already in the phone. */
  finishPending() {
    this.pending = false;
    return this.buildSession();
  }
  /** Call after the session has been stored. */
  async clearJournal() {
    clearInterval(this._journalTimer);
    await this.journal?.clear();
  }

  onPacket(device, pkt) {
    if (!this.active && !this.backfilling) return;
    const rec = this.recs.get(device.id);
    if (rec?.device === device) rec.addPacket(pkt);
  }

  /** Back-fills all gaps of one device (after a reconnect or at the end). */
  backfillDevice(device, opt = {}) {
    const rec = this.recs.get(device.id);
    if (rec?.device !== device || rec.firstSeq === null) return Promise.resolve(0);
    // one at a time per sensor: unlocking the phone and a reconnect may both ask for it
    const p = (rec.backfill ?? Promise.resolve()).then(() => this._backfill(device, rec, opt));
    rec.backfill = p.catch(() => {});
    return p;
  }
  async _backfill(device, rec, { upTo = null, onProgress = () => {} }) {
    const st = await device.refreshStatus();
    const hi = upTo ?? Math.max(rec.store.maxSeq, st.nextSeq - 1);
    const missing = () => rec.store.gaps(rec.firstSeq, hi).reduce((s, [x, y]) => s + y - x + 1, 0);
    const total = missing();
    if (!total) return 0;
    this.backfilling = true;
    const start = rec.bfCount;
    try {
      // Repeat while it helps: a range can be cut short by a weak link. What stays missing after
      // a pass without any gain is no longer in the sensor.
      for (let left = total; left > 0 && device.state === 'connected';) {
        let error = null;
        try {
          for (const [from, to] of rec.store.gaps(rec.firstSeq, hi)) {
            for (let a = from; a <= to && device.state === 'connected'; a += BACKFILL_CHUNK) {
              await this._fetchRange(device, rec, a, Math.min(to, a + BACKFILL_CHUNK - 1), () => onProgress({ device, got: Math.min(total, rec.bfCount - start), total }));
            }
          }
        } catch (e) { error = e; }      // e.g. one lost answer: go on with what is still missing
        const now = missing();
        if (now >= left) { if (error) throw error; break; }
        left = now;
      }
    } finally {
      this.backfilling = false;
    }
    return total - missing();
  }
  /** Requests one range and waits until it has arrived. The sensor's BACKFILL_DONE event alone is
   *  not enough: it is a notification without acknowledgement and gets lost when the sensor's
   *  transmit buffers are full, which is likely right after a back-fill. */
  async _fetchRange(device, rec, from, to, tick) {
    const QUIET_MS = 2500;
    let done = false;
    // the event names the end of its range: a late one of the previous range must not count
    const h = ({ detail: { ev, payload: p } }) => {
      if (ev === EVT.BACKFILL_DONE && new DataView(p.buffer, p.byteOffset).getUint32(0, true) === to) done = true;
    };
    device.addEventListener('event', h);
    let release;
    const hold = new Promise((r) => { release = r; });
    try {
      rec.bfHigh = -1;
      await device.backfill(from, to, hold);
      let last = hostNow(), seen = rec.bfCount;
      while (!done && rec.bfHigh < to && device.state === 'connected') {
        await new Promise((r) => setTimeout(r, 100));
        if (rec.bfCount !== seen) { seen = rec.bfCount; last = hostNow(); tick(); }
        else if (hostNow() - last > QUIET_MS) break;
      }
    } finally {
      device.removeEventListener('event', h);
      device.hold = null;
      release();
    }
  }

  async stop(devices, { onProgress } = {}) {
    for (const d of devices) {
      try { await d.stopStream(); } catch { /* disconnected */ }
    }
    for (const d of devices) {
      if (d.state === 'connected') {
        try { await this.backfillDevice(d, { onProgress }); } catch (e) { console.warn(e); }
        try { await d.logStop(); } catch { /* ignore */ }
      }
    }
    this.active = false;
    clearInterval(this._journalTimer);
    return this.buildSession();
  }

  /** Assembles a session object (host timeline in ms relative to session start). */
  buildSession() {
    const devices = [];
    let tRef = Infinity;
    const tmp = [];
    for (const rec of this.recs.values()) {
      const a = rec.store.toArrays();
      // One straight line seq -> device time (true IMU rate, no packet jitter / phase steps).
      const fit = fitSampleClock(a.seq, a.tDevUs, { nominalPeriodUs: 1e6 / ODR_HZ[rec.odr] });
      if (fit.ok) for (let i = 0; i < a.seq.length; i++) a.tDevUs[i] = fit.t(a.seq[i]);
      rec.timeFit = { ok: fit.ok, hz: fit.ok ? fit.hz : null, inlierFrac: fit.inlierFrac ?? null, reason: fit.reason };
      // device time -> host time with the clock model of that device
      const tHost = new Float64Array(a.seq.length);
      const c = rec.clock;
      // Recording and clock model count the 71.6 min wraps from different starting points. The
      // newest sample and the newest sync round are close in time, which gives the offset.
      const n = a.seq.length;
      const shift = c.valid && n ? unwrapNear(a.tDevUs[n - 1], c.rounds[c.rounds.length - 1].dev) - a.tDevUs[n - 1] : 0;
      for (let i = 0; i < n; i++) tHost[i] = c.valid ? c.toHostMs(a.tDevUs[i] + shift) : a.tDevUs[i] / 1000;
      if (tHost.length) tRef = Math.min(tRef, tHost[0]);
      const gaps = rec.store.gaps(rec.firstSeq ?? rec.store.minSeq, rec.store.maxSeq);
      tmp.push({ a, tHost, gaps, rec });
    }
    for (const { a, tHost, gaps, rec } of tmp) {
      const m = rec.meta, c = rec.clock;
      for (let i = 0; i < tHost.length; i++) tHost[i] -= tRef;
      devices.push({
        ...m,
        odrHz: ODR_HZ[rec.odr],
        clock: { offsetUs: c.a, driftPpm: c.driftPpm, bestRttMs: c.bestRttMs },
        seq: a.seq,
        t: tHost,
        raw: a.raw,
        src: a.src,
        srcCount: [SRC.LIVE, SRC.DELAYED, SRC.BACKFILL].map((v) => a.src.reduce((s, x) => s + (x === v ? 1 : 0), 0)),
        missing: gaps.reduce((s, [x, y]) => s + y - x + 1, 0),
        overruns: rec.overruns,
        timeFit: rec.timeFit,
      });
    }
    return {
      id: `s${Date.now()}`,
      name: this.startedAt.toLocaleString(),
      startedAt: this.startedAt.toISOString(),
      durationS: Math.max(0, ...devices.map((x) => (x.t.length ? x.t[x.t.length - 1] / 1000 : 0))),
      devices,
      gps: Number.isFinite(tRef) ? this.gps.map(({ tHostMs, ...f }) => ({ t: tHostMs - tRef, ...f })) : [],
      // same timeline as t_ms in the CSV (ms after the first sample)
      events: this.events.map((e) => ({ tMs: Number.isFinite(tRef) ? e.tHostMs - tRef : null, what: e.what })),
    };
  }
}

// ---- persistence (IndexedDB) -------------------------------------------------
const DB = 'edgemaster';
function openDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 2);
    r.onupgradeneeded = (e) => {
      if (e.oldVersion < 1) r.result.createObjectStore('sessions', { keyPath: 'id' });
      if (e.oldVersion < 2) r.result.createObjectStore('journal');   // recording in progress
    };
    r.onblocked = () => reject(new Error('baza zajęta przez inną kartę aplikacji'));
    r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); resolve(r.result); };
    r.onerror = () => reject(r.error);
  });
}
let dbP = null;
async function tx(mode, fn, store = 'sessions') {
  dbP ??= openDb();
  let t;
  try { t = (await dbP).transaction(store, mode); }
  catch { dbP = openDb(); t = (await dbP).transaction(store, mode); }  // iOS may drop the connection in background
  return new Promise((resolve, reject) => {
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = t.onabort = () => reject(t.error ?? new Error('IndexedDB aborted'));
  });
}
/** Recording in progress (see Recorder.flush): 'meta' plus one entry per 1024-sample chunk. */
export const recordingJournal = {
  write: (meta, chunks) => tx('readwrite', (st) => { for (const [k, v] of chunks) st.put(v, k); st.put(meta, 'meta'); }, 'journal'),
  async read() {
    const meta = await tx('readonly', (st) => st.get('meta'), 'journal');
    if (!meta) return null;
    const all = await tx('readonly', (st) => st.getAll(IDBKeyRange.bound('c|', 'c}')), 'journal');
    const gps = await tx('readonly', (st) => st.getAll(IDBKeyRange.bound('g|', 'g}')), 'journal');
    return { meta, chunks: all, gps };
  },
  clear: () => tx('readwrite', (st) => st.clear(), 'journal'),
};
/**
 * What the list of rides shows, kept beside the rides: reading a ride from the database brings all
 * its samples, about 36 MB for two hours. A missing entry is made from the ride itself.
 */
const HEADS = 'em.heads';
const head = (s) => ({ id: s.id, name: s.name, startedAt: s.startedAt, durationS: s.durationS, summary: s.summary, devices: s.devices.map((d) => ({ side: d.side, uid: d.uid, n: d.seq.length, missing: d.missing })) });
const heads = {
  all() { try { return JSON.parse(localStorage.getItem(HEADS)) ?? {}; } catch { return {}; } },
  write(a) { try { localStorage.setItem(HEADS, JSON.stringify(a)); } catch { /* full: the list reads the rides again */ } },
};
export const sessionsDb = {
  async save(s) { await tx('readwrite', (st) => st.put(s)); heads.write({ ...heads.all(), [s.id]: head(s) }); },
  get: (id) => tx('readonly', (st) => st.get(id)),
  async delete(id) { await tx('readwrite', (st) => st.delete(id)); const a = heads.all(); delete a[id]; heads.write(a); },
  async list() {
    const ids = await tx('readonly', (st) => st.getAllKeys()), old = heads.all(), now = {};
    let same = Object.keys(old).length === ids.length;
    for (const id of ids) {
      now[id] = old[id];
      if (!now[id]) { const s = await this.get(id); if (s) now[id] = head(s); same = false; }   // one at a time: together they may not fit in memory
      if (!now[id]) delete now[id];
    }
    if (!same) heads.write(now);
    return Object.values(now).sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  },
};

// ---- CSV -----------------------------------------------------------------------
export function sessionToCsv(session, processed = null) {
  const sideName = ['?', 'L', 'R'];
  const rows = [];
  rows.push('# EdgeMaster session ' + session.name + ' (' + session.startedAt + ')');
  for (const d of session.devices) {
    const sc = d.srcCount ? ` sources live ${d.srcCount[0]} delayed ${d.srcCount[1]} backfill ${d.srcCount[2]}` : '';
    const tf = d.timeFit ? (d.timeFit.ok ? ` measured ${d.timeFit.hz.toFixed(2)} Hz (fit inliers ${(d.timeFit.inlierFrac * 100).toFixed(1)}%)` : ` time fit failed: ${d.timeFit.reason}`) : '';
    rows.push(`# device ${d.uid} side ${sideName[d.side] ?? '?'} fw ${d.fw} odr ${d.odrHz} Hz${tf} samples ${d.seq.length} missing ${d.missing}${sc} clock drift ${d.clock.driftPpm.toFixed(1)} ppm`);
  }
  for (const e of session.events ?? []) rows.push(`# event t_ms ${e.tMs === null ? '?' : e.tMs.toFixed(0)} ${e.what}`);
  if (session.gps?.length) {
    const f = (v, d) => (Number.isFinite(v) ? v.toFixed(d) : '');
    rows.push('# gps columns: t_ms,lat,lon,accuracy_m,altitude_m,altitude_accuracy_m,speed_mps,course_deg (position of the phone)');
    for (const g of session.gps) rows.push(`# gps ${[f(g.t, 0), f(g.lat, 7), f(g.lon, 7), f(g.acc, 1), f(g.alt, 1), f(g.altAcc, 1), f(g.speed, 2), f(g.course, 1)].join(',')}`);
  }
  rows.push('# units: t_ms host-synchronised session time; acc in g (sensor frame); gyro in deg/s (sensor frame); roll/pitch deg (boot frame, estimate)');
  rows.push('# src: L = live, D = live but delayed (sensor RAM backlog after a stall), B = back-filled later from sensor RAM/flash');
  rows.push('t_ms,side,seq,ax_g,ay_g,az_g,gx_dps,gy_dps,gz_dps,roll_deg,pitch_deg,src');
  const all = [];
  session.devices.forEach((d, di) => {
    const pr = processed?.[di];
    for (let i = 0; i < d.seq.length; i++) all.push([d.t[i], di, i, pr]);
  });
  all.sort((a, b) => a[0] - b[0]);
  for (const [t, di, i, pr] of all) {
    const d = session.devices[di];
    const r = d.raw;
    const k = i * 6;
    rows.push([
      t.toFixed(2), sideName[d.side] ?? '?', d.seq[i],
      (r[k] * ACC_LSB_G).toFixed(4), (r[k + 1] * ACC_LSB_G).toFixed(4), (r[k + 2] * ACC_LSB_G).toFixed(4),
      (r[k + 3] * GYR_LSB_DPS).toFixed(3), (r[k + 4] * GYR_LSB_DPS).toFixed(3), (r[k + 5] * GYR_LSB_DPS).toFixed(3),
      pr ? pr.roll[i].toFixed(2) : '', pr ? pr.pitch[i].toFixed(2) : '',
      d.src ? SRC_LETTER[d.src[i]] ?? '' : '',
    ].join(','));
  }
  return rows.join('\n');
}
