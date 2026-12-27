// Which map tiles cover a track, and positions between degrees, map pixels and metres. UI-free.
const RAD = Math.PI / 180, EARTH = 6371008.8;
export const TILE = 256;
const MAX_TILES = 48;                // per layer: the map servers are run by volunteers

/** Web Mercator pixels at zoom z. */
export const toPx = (lat, lon, z) => { const n = TILE * 2 ** z; return [((lon + 180) / 360) * n, ((1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2) * n]; };
export const toLatLon = (x, y, z) => { const n = TILE * 2 ** z; return [Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) / RAD, (x / n) * 360 - 180]; };
/** Same local metres as cleanTrack() in gps.js. */
export const toLocal = (o, lat, lon) => [(lon - o.lon) * RAD * EARTH * Math.cos(o.lat * RAD), (lat - o.lat) * RAD * EARTH];
export const fromLocal = (o, x, y) => [o.lat + y / (RAD * EARTH), o.lon + x / (RAD * EARTH * Math.cos(o.lat * RAD))];

/** Area to show and the most detailed zoom that needs no more than MAX_TILES. */
export function areaOf(origin, pts) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
  const m = Math.max(250, 0.15 * Math.max(x1 - x0, y1 - y0)), min = 0.6 * Math.max(x1 - x0, y1 - y0, 800);
  const px = Math.max(m, (min - (x1 - x0)) / 2), py = Math.max(m, (min - (y1 - y0)) / 2);
  const a = fromLocal(origin, x0 - px, y1 + py), b = fromLocal(origin, x1 + px, y0 - py);
  for (let z = 16; ; z--) {
    const [l, t] = toPx(...a, z), [r, d] = toPx(...b, z);
    if ((Math.floor(r / TILE) - Math.floor(l / TILE) + 1) * (Math.floor(d / TILE) - Math.floor(t / TILE) + 1) <= MAX_TILES || z <= 8) return { z, l, t, r, d };
  }
}
