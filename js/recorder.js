// Session recording: collects samples of both boots by sequence number, detects gaps,
// back-fills them from the sensors' RAM/flash buffers, maps device time to a common
// host timeline and stores finished sessions in IndexedDB.
import { ACC_LSB_G, GYR_LSB_DPS, ODR_HZ, PKT, PKT_FLAG } from '../protocol/protocol.js';
import { fitSampleClock } from '../algorithms/timesync.js';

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
    if (!c.has[k]) { this.count++; c.src[k] = src; }
    c.has[k] = 1;
    c.raw.set(raw6, k * 6);
    c.t[k] = tDevUs;
    if (seq < this.minSeq) this.minSeq = seq;
    if (seq > this.maxSeq) this.maxSeq = seq;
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

/** Per-device recording state. */
export class DeviceRecording {
  constructor(device) {
    this.device = device;
    this.store = new SampleStore();
    this.firstSeq = null;
    this.odr = 0;
    this.overruns = 0;
    this.unwrapBase = 0;
    this.lastT0 = null;
  }
  _unwrap(t32) {
    if (this.lastT0 !== null) {
      const prev32 = this.lastT0 % 2 ** 32;
      let d = t32 - prev32;
      if (d > 2 ** 31) d -= 2 ** 32;
      if (d < -(2 ** 31)) d += 2 ** 32;
      const v = this.lastT0 + d;
      if (v > this.lastT0) this.lastT0 = v;
      return v;
    }
    this.lastT0 = t32;
    return t32;
  }
  addPacket(pkt) {
    if (this.firstSeq !== null && pkt.seq + pkt.n <= this.firstSeq) return; // before the session
    this.odr = pkt.odr;
    if (pkt.flags & 1) this.overruns++;
    const t0 = this._unwrap(pkt.t0);
    const period = 1e6 / ODR_HZ[pkt.odr];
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
    this.events = [];   // {tPerfMs, what}: background/lock and link events during the session
  }

  /** Marks an event (app hidden/visible, disconnect, reconnect, back-fill) in the session. */
  note(what) { if (this.active) this.events.push({ tPerfMs: performance.now(), what }); }

  async start(devices, { odr = 0 } = {}) {
    this.recs.clear();
    this.events = [];
    this.startedAt = new Date();
    for (const d of devices) {
      const rec = new DeviceRecording(d);
      this.recs.set(d.id, rec);
      if (d.info.caps & 1) {
        try { await d.logErase(); } catch { /* log may be busy */ }
        await d.logStart();
      }
      rec.firstSeq = await d.startStream(odr);
    }
    this.active = true;
  }

  onPacket(device, pkt) {
    if (!this.active && !this.backfilling) return;
    const rec = this.recs.get(device.id);
    if (rec) rec.addPacket(pkt);
  }

  /** Back-fills all gaps of one device (after a reconnect or at the end). */
  async backfillDevice(device, { upTo = null, onProgress = () => {} } = {}) {
    const rec = this.recs.get(device.id);
    if (!rec || rec.firstSeq === null) return 0;
    const st = await device.refreshStatus();
    const hi = upTo ?? Math.max(rec.store.maxSeq, st.nextSeq - 1);
    const gaps = rec.store.gaps(rec.firstSeq, hi);
    let total = 0;
    for (const [a, b] of gaps) total += b - a + 1;
    if (!total) return 0;
    this.backfilling = true;
    try {
      for (const [a, b] of gaps) {
        // wait for BACKFILL_DONE (or timeout scaled to range size)
        const done = new Promise((resolve) => {
          const h = (e) => { if (e.detail.ev === 2) { device.removeEventListener('event', h); resolve(); } };
          device.addEventListener('event', h);
          setTimeout(() => { device.removeEventListener('event', h); resolve(); }, 5000 + (b - a) * 2);
        });
        await device.backfill(a, b);
        await done;
        onProgress({ device, from: a, to: b, total });
      }
    } finally {
      this.backfilling = false;
    }
    return total;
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
    return this.buildSession();
  }

  /** Assembles a session object (host timeline in ms relative to session start). */
  buildSession() {
    const devices = [];
    let tRef = Infinity;
    const tmp = [];
    for (const rec of this.recs.values()) {
      const d = rec.device;
      const a = rec.store.toArrays();
      // One straight line seq -> device time (true IMU rate, no packet jitter / phase steps).
      const fit = fitSampleClock(a.seq, a.tDevUs, { nominalPeriodUs: 1e6 / ODR_HZ[rec.odr] });
      if (fit.ok) for (let i = 0; i < a.seq.length; i++) a.tDevUs[i] = fit.t(a.seq[i]);
      rec.timeFit = { ok: fit.ok, hz: fit.ok ? fit.hz : null, inlierFrac: fit.inlierFrac ?? null, reason: fit.reason };
      // device time -> host time with the clock model of that device
      const tHost = new Float64Array(a.seq.length);
      const c = d.clock;
      // devToHostMs unwraps the u32 device time near the latest sync round (valid +-35 min)
      for (let i = 0; i < a.seq.length; i++) tHost[i] = c.valid ? d.devToHostMs(a.tDevUs[i] % 2 ** 32) : a.tDevUs[i] / 1000;
      if (tHost.length) tRef = Math.min(tRef, tHost[0]);
      const gaps = rec.store.gaps(rec.firstSeq ?? rec.store.minSeq, rec.store.maxSeq);
      tmp.push({ d, a, tHost, gaps, rec });
    }
    for (const { d, a, tHost, gaps, rec } of tmp) {
      for (let i = 0; i < tHost.length; i++) tHost[i] -= tRef;
      devices.push({
        uid: d.info.uid,
        name: d.name,
        side: d.side,
        fw: d.info.fw,
        odrHz: ODR_HZ[rec.odr],
        cal: d.calibration ?? null,
        clock: { offsetUs: d.clock.a, driftPpm: d.clock.driftPpm, bestRttMs: d.clock.bestRttMs },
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
      // same timeline as t_ms in the CSV (ms after the first sample)
      events: this.events.map((e) => ({ tMs: Number.isFinite(tRef) ? e.tPerfMs - tRef : null, what: e.what })),
    };
  }
}

// ---- persistence (IndexedDB) -------------------------------------------------
const DB = 'edgemaster';
function openDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('sessions', { keyPath: 'id' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function tx(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction('sessions', mode);
    const req = fn(t.objectStore('sessions'));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
  });
}
export const sessionsDb = {
  save: (s) => tx('readwrite', (st) => st.put(s)),
  get: (id) => tx('readonly', (st) => st.get(id)),
  delete: (id) => tx('readwrite', (st) => st.delete(id)),
  async list() {
    const all = await tx('readonly', (st) => st.getAll());
    return (all || [])
      .map((s) => ({ id: s.id, name: s.name, startedAt: s.startedAt, durationS: s.durationS, summary: s.summary, devices: s.devices.map((d) => ({ side: d.side, uid: d.uid, n: d.seq.length, missing: d.missing })) }))
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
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
