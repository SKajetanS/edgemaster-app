// SIMULATED sensor with the same interface as EdgeMasterDevice - for UI development
// and demos without hardware. Everything it produces is synthetic and is labelled
// "SYMULACJA" in the UI. Never used for hardware verification.
import { ClockModel, hostNow } from '../algorithms/timesync.js';
import { quat, m3 } from '../algorithms/math3d.js';
import { ODR_HZ } from '../protocol/protocol.js';

let simCount = 0;
const EPOCH = hostNow(); // shared motion timeline: both boots ski the same turns

const SIM_YAW = 60;       // deg/s, peak rotation in a simulated turn

/** Synthetic position that fits the simulated turns: 60 s down, 60 s up on a lift, in a made-up place. */
export const simGps = {
  async start(onFix) {
    const t0 = hostNow();
    const timer = setInterval(() => {
      const now = hostNow(), s = (now - t0) / 1000, c = s % 120, down = c < 60;
      const along = down ? 12 * c : 720 - 12 * (c - 60);                     // m down the slope
      const ph = (2 * Math.PI * (now - EPOCH)) / 2400, side = down ? 1.8 * Math.sin(ph) + 40 * Math.sin(c / 14) : -90 * Math.sin((Math.PI * (c - 60)) / 60);
      onFix({
        time: Date.now(), lat: 45.0 - along / 111195, lon: 5.0 + side / 78626, acc: 4 + Math.random(), altAcc: 3,
        alt: 2100 - along * 0.32 + (Math.random() - 0.5), speed: (down ? 14 : 12) + (Math.random() - 0.5) * 0.6, course: down ? 180 : 0,
      });
    }, 1000);
    return () => clearInterval(timer);
  },
};

export class SimDevice extends EventTarget {
  constructor(side = 0) {
    super();
    const n = ++simCount;
    this.simulated = true;
    this.name = `SIM-${n}`;
    this.state = 'disconnected';
    this.side = 0;
    this.trueSide = side;            // which foot this sim "is on" (for the side-assignment step)
    this.devOffsetUs = Math.floor(Math.random() * 2 ** 31);
    this.drift = 1 + (n === 1 ? 22e-6 : -31e-6);
    this.info = {
      protocol: 1, fw: '0.1.0', fwNum: 0x000100, uid: `51A0000000000${n.toString().padStart(3, '0')}`,
      hw: 0, side: 0, caps: 3, accLsb: 0.000244, gyrLsb: 0.035, logKiB: 4096, maxSamplesPerPacket: 19, buildTime: 0,
    };
    this.fwRevision = '0.1.0-sim';
    this.status = { batteryMv: 3950, batteryPct: 70 + n, state: 0, tempC: 24, nextSeq: 0, logOldest: null, logNewest: null, droppedPackets: 0, uptimeS: 0 };
    this.clock = new ClockModel();
    this.motion = 'ski';
    this.seq = 0;
    this.timer = null;
    this.streaming = false;
    this.history = [];
    // arbitrary mounting rotation (sensor = Rsb * boot)
    this.Rsb = quat.toMatrix(quat.normalize(n === 1 ? [0.7, 0.1, 0.6, -0.3] : [0.2, -0.8, 0.3, 0.45]));
    this.phase = n === 1 ? 0 : 0.06; // right boot slightly late
    this.t0 = EPOCH;
  }
  get id() { return this.info.uid; }
  get otaAvailable() { return false; }
  _ev(name, detail) { this.dispatchEvent(new CustomEvent(name, { detail })); }
  _devUs(hostMs = hostNow()) { return Math.floor((hostMs * 1000 * this.drift + this.devOffsetUs) % 2 ** 32); }

  async connect() {
    this.state = 'connected';
    this._ev('state', { state: 'connected' });
    for (let i = 0; i < 3; i++) await this.syncRound();
    this.syncTimer = setInterval(() => this.syncRound(), 10000);
    this._startAcq();
  }
  async disconnect() {
    clearInterval(this.syncTimer);
    clearInterval(this.timer);
    this.state = 'disconnected';
    this._ev('state', { state: 'disconnected' });
  }
  async syncRound() {
    for (let i = 0; i < 3; i++) {
      const tSend = hostNow();
      const up = 8 + Math.random() * 20, down = 8 + Math.random() * 20;
      this.clock.addPing(tSend, tSend + up + down, this._devUs(tSend + up));
    }
    this.clock.endRound();
  }
  devToHostMs(devUs32) {
    const c = this.clock;
    if (!c.valid) return null;
    const ref = c.rounds[c.rounds.length - 1].dev;
    let d = devUs32 - (ref % 2 ** 32);
    if (d > 2 ** 31) d -= 2 ** 32;
    if (d < -(2 ** 31)) d += 2 ** 32;
    return c.toHostMs(ref + d);
  }

  simulateMotion(m) { this.motion = m; }

  _sample(tS) {
    let roll = 0, pitch = 0, rollRate = 0, pitchRate = 0, load = 0, yaw = 0, wobble = [0, 0, 0];
    const T = 2.4;
    switch (this.motion) {
      case 'ski': {
        const ph = (2 * Math.PI * (tS - this.phase)) / T;
        const amp = this.trueSide === 2 ? 38 : 32;
        roll = amp * Math.sin(ph);
        rollRate = amp * Math.cos(ph) * (2 * Math.PI / T);
        load = 0.9 * Math.abs(Math.sin(ph));
        yaw = -SIM_YAW * Math.sin(ph);      // leaning right = turning right
        break;
      }
      case 'rock': {
        const ph = 2 * Math.PI * 0.8 * tS;
        roll = 20 * Math.sin(ph);
        rollRate = 20 * Math.cos(ph) * 2 * Math.PI * 0.8;
        break;
      }
      case 'tip': {
        const ph = 2 * Math.PI * 0.5 * tS;
        pitch = -15 * (1 - Math.cos(ph)) / 2;
        pitchRate = -15 * Math.sin(ph) * Math.PI * 0.5;
        break;
      }
      case 'lift-left':
      case 'lift-right': {
        const mine = (this.motion === 'lift-left' && this.trueSide === 1) || (this.motion === 'lift-right' && this.trueSide === 2);
        if (mine) wobble = [60 * Math.sin(tS * 9), 90 * Math.sin(tS * 7), 40 * Math.cos(tS * 8)];
        break;
      }
      default: break; // still
    }
    const RAD = Math.PI / 180;
    const qb = quat.mul(quat.fromAxisAngle([1, 0, 0], roll * RAD), quat.fromAxisAngle([0, 1, 0], pitch * RAD));
    const Rb = quat.toMatrix(qb);
    const gB = m3.mulVec(m3.transpose(Rb), [0, 0, 1]);           // gravity (specific force) in boot frame
    const accB = [gB[0], gB[1], gB[2] + load];
    const yB = m3.mulVec(m3.transpose(Rb), [0, 0, yaw]);
    const gyrB = [rollRate + wobble[0] + yB[0], pitchRate + wobble[1] + yB[1], wobble[2] + yB[2]];
    const n = () => (Math.random() - 0.5) * 0.01;
    const accS = m3.mulVec(this.Rsb, accB).map((v) => v + n());
    const gyrS = m3.mulVec(this.Rsb, gyrB).map((v, i) => v + [0.9, -2.1, 0.4][i] + n() * 30);
    return [...accS.map((v) => Math.round(v / 0.000244)), ...gyrS.map((v) => Math.round(v / 0.035))];
  }

  _startAcq() {
    clearInterval(this.timer);
    const odrHz = ODR_HZ[0];
    let next = hostNow();
    this.timer = setInterval(() => {
      const now = hostNow();
      const batch = [];
      let tFirst = null;
      while (next <= now) {
        const tS = (next - this.t0) / 1000;
        if (tFirst === null) tFirst = next;
        batch.push(this._sample(tS));
        next += 1000 / odrHz;
      }
      if (!batch.length) return;
      for (let off = 0; off < batch.length; off += 19) {
        const part = batch.slice(off, off + 19);
        const raw = new Int16Array(part.length * 6);
        part.forEach((s, i) => raw.set(s, i * 6));
        const pkt = { type: 1, n: part.length, odr: 0, flags: 0, seq: this.seq, t0: this._devUs(tFirst + (off * 1000) / odrHz), raw };
        this.seq += part.length;
        this.history.push(pkt);
        if (this.history.length > 4000) this.history.shift();
        if (this.streaming) this._ev('packet', { pkt });
      }
      this.status.nextSeq = this.seq;
    }, 60);
  }

  async startStream() { this.streaming = true; return this.seq; }
  async stopStream() { this.streaming = false; }
  async logStart() {}
  async logStop() {}
  async logErase() {}
  async backfill(from, to) {
    for (const p of this.history) {
      if (p.seq + p.n - 1 < from || p.seq > to) continue;
      this._ev('packet', { pkt: { ...p, type: 2 } });
    }
    setTimeout(() => this._ev('event', { kind: 'evt', ev: 2, payload: new Uint8Array(new Uint32Array([to, to]).buffer) }), 50);
  }
  async identify() {}
  async setSide(s) { this.side = s; this.info.side = s; }
  async setAntenna() {}
  async refreshStatus() { this._ev('status', { status: this.status }); return this.status; }
  async writeCalibration(blob) { this.calBlob = blob; }
  async readCalibration() { return this.calBlob ?? new Uint8Array(64); }
}
