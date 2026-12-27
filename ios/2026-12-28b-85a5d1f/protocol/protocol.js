// EdgeMaster BLE protocol v1 - JavaScript encoder/decoder.
// Mirrors protocol/edgemaster_protocol.h and docs/BLE_PROTOCOL.md. No DOM / BLE
// dependencies: usable from the web app, Node tests and as a reference for a native app.

export const PROTOCOL_VERSION = 1;

const uuid = (short) => `e5c1${short.toString(16).padStart(4, '0')}-7a3d-4f0e-9b6a-2d8c1f4b5a90`;
export const UUID = {
  service: uuid(1),
  data: uuid(2),
  control: uuid(3),
  response: uuid(4),
  info: uuid(5),
  status: uuid(6),
  otaService: '1d14d6ee-fd63-4fa1-bfa4-8f47b42119f0',
  otaControl: 'f7bf3564-fb6d-4e53-88a4-5e37e0326063',
  otaData: '984227f3-34fc-4045-a5d0-2c581f81a153',
  deviceInfo: '0000180a-0000-1000-8000-00805f9b34fb',  // full 128-bit strings: Bluefy
  fwRevision: '00002a26-0000-1000-8000-00805f9b34fb',
};

export const ACC_LSB_G = 0.000244;
export const GYR_LSB_DPS = 0.035;
export const ODR = { HZ104: 0, HZ208: 1 };
export const ODR_HZ = [104, 208];

export const CAP = { FLASH_LOG: 1, ODR_208: 2, OTA: 4, EXT_ANTENNA: 8 };
export const STATE = { STREAMING: 1, LOGGING: 2, USB: 4, CHARGING: 8, IMU_ERROR: 16, LOG_ERROR: 32, STILL: 64 };
export const PKT = { LIVE: 1, BACKFILL: 2 };
export const PKT_FLAG = { FIFO_OVERRUN: 1, FIRST: 2, DELAYED: 4 };

export const CMD = {
  START_STREAM: 0x01, STOP_STREAM: 0x02, SET_ODR: 0x03, TIME_SYNC: 0x04,
  LOG_START: 0x05, LOG_STOP: 0x06, BACKFILL: 0x07, LOG_ERASE: 0x08,
  IDENTIFY: 0x09, SET_SIDE: 0x0a, SET_ANTENNA: 0x0b, CAL_WRITE: 0x0c,
  CAL_READ: 0x0d, REBOOT: 0x0e, GET_STATUS: 0x0f, GET_POWER: 0x10,
};
export const RSP_MARKER = 0xa0;
export const EVT_MARKER = 0xe0;
export const STATUS_CODE = ['OK', 'UNKNOWN', 'ARGS', 'BUSY', 'UNSUPPORTED', 'FLASH'];
export const EVT = { LOG_ERASED: 0x01, BACKFILL_DONE: 0x02, LOG_WRAPPED: 0x03, OTA_STATUS: 0x10 };
export const SIDE = { NONE: 0, LEFT: 1, RIGHT: 2 };
export const CAL_BLOB_SIZE = 64;
export const PRODUCT_ID = 'EDGEMASTER-XMG24';

const dv = (b) => (b instanceof DataView ? b : new DataView(b.buffer ?? b, b.byteOffset ?? 0, b.byteLength));

export function parseInfo(b) {
  const d = dv(b);
  const uid = [];
  for (let i = 11; i >= 4; i--) uid.push(d.getUint8(i).toString(16).padStart(2, '0'));
  return {
    protocol: d.getUint8(0),
    fw: `${d.getUint8(1)}.${d.getUint8(2)}.${d.getUint8(3)}`,
    fwNum: (d.getUint8(1) << 16) | (d.getUint8(2) << 8) | d.getUint8(3),
    uid: uid.join('').toUpperCase(),
    hw: d.getUint8(12),
    side: d.getUint8(13),
    caps: d.getUint16(14, true),
    accLsb: d.getFloat32(16, true),
    gyrLsb: d.getFloat32(20, true),
    logKiB: d.getUint16(24, true),
    maxSamplesPerPacket: d.getUint16(26, true),
    buildTime: d.getUint32(28, true),
  };
}

export function parseStatus(b) {
  const d = dv(b);
  const none = 0xffffffff;
  // layout: mv u16 @0, pct @2, state @3, temp i16 @4, next_seq @6, oldest @10, newest @14,
  //         dropped u16 @18, uptime u32 @20  (24 bytes)
  const oldest = d.getUint32(10, true), newest = d.getUint32(14, true);
  return {
    batteryMv: d.getUint16(0, true),
    batteryPct: d.getUint8(2),
    state: d.getUint8(3),
    tempC: 25 + d.getInt16(4, true) / 256,
    nextSeq: d.getUint32(6, true),
    logOldest: oldest === none ? null : oldest,
    logNewest: newest === none ? null : newest,
    droppedPackets: d.getUint16(18, true),
    uptimeS: d.getUint32(20, true),
  };
}

/** Data packet -> { type, n, odr, flags, seq, t0, raw: Int16Array(n*6) } */
export function parseDataPacket(b) {
  const d = dv(b);
  const n = d.getUint8(1);
  const raw = new Int16Array(n * 6);
  for (let i = 0; i < n * 6; i++) raw[i] = d.getInt16(12 + 2 * i, true);
  return { type: d.getUint8(0), n, odr: d.getUint8(2), flags: d.getUint8(3), seq: d.getUint32(4, true), t0: d.getUint32(8, true), raw };
}

/** Response / event on the Response characteristic. */
export function parseResponse(b) {
  const d = dv(b);
  const marker = d.getUint8(0);
  const bytes = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  if (marker === RSP_MARKER) return { kind: 'rsp', op: d.getUint8(1), seq: d.getUint8(2), status: d.getUint8(3), payload: bytes.slice(4) };
  if (marker === EVT_MARKER) return { kind: 'evt', ev: d.getUint8(1), payload: bytes.slice(2) };
  return { kind: 'unknown', bytes };
}

export function encodeCommand(op, seq, payload = new Uint8Array(0)) {
  const out = new Uint8Array(2 + payload.length);
  out[0] = op;
  out[1] = seq & 0xff;
  out.set(payload, 2);
  return out;
}

export const u32 = (...vals) => {
  const b = new Uint8Array(vals.length * 4);
  const d = new DataView(b.buffer);
  vals.forEach((v, i) => d.setUint32(i * 4, v >>> 0, true));
  return b;
};

// ---- GBL (Gecko Bootloader image) inspection -------------------------------
const GBL_TAG = {
  HEADER: 0x03a617eb, APPLICATION: 0xf40a0af4, BOOTLOADER: 0xf50909f5, SE: 0x5ea617eb,
  PROG: 0xfe0101fe, PROG_LZ4: 0xfd0505fd, PROG_LZMA: 0xfd0707fd, METADATA: 0xf60808f6,
  CERTIFICATE: 0xf30b0bf3, SIGNATURE: 0xf70a0af7, END: 0xfc0404fc, ENC_HEADER: 0xfa0606fa, ENC_DATA: 0xf90707f9,
};

/** Parses a GBL file far enough to show/verify what it contains (client-side pre-check;
 *  the device's bootloader performs the authoritative integrity/signature check). */
export function inspectGbl(buf) {
  const d = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer);
  const res = { ok: false, tags: [], signed: false, encrypted: false, app: null, size: d.byteLength };
  let o = 0;
  while (o + 8 <= d.byteLength) {
    const id = d.getUint32(o, true), len = d.getUint32(o + 4, true);
    if (o + 8 + len > d.byteLength) { res.error = 'truncated tag'; return res; }
    res.tags.push(id);
    if (id === GBL_TAG.APPLICATION && len >= 28) {
      const pid = new Uint8Array(d.buffer, d.byteOffset + o + 8 + 12, 16);
      const v = d.getUint32(o + 8 + 4, true);
      res.app = {
        type: d.getUint32(o + 8, true),
        version: v,
        versionText: `${(v >> 16) & 0xff}.${(v >> 8) & 0xff}.${v & 0xff}`,
        productId: String.fromCharCode(...pid),
      };
    }
    if (id === GBL_TAG.SIGNATURE) res.signed = true;
    if (id === GBL_TAG.ENC_HEADER) res.encrypted = true;
    o += 8 + len;
    if (id === GBL_TAG.END) { res.ok = o === d.byteLength && res.tags[0] === GBL_TAG.HEADER; break; }
  }
  if (!res.ok && !res.error) res.error = 'no END tag / not a GBL file';
  return res;
}
