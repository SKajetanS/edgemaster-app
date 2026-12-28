// Map servers and their tiles, for the flat map and the 3D map. Loaded only after a tap of the
// user, because the servers see which area is being looked at.
export const HEIGHTS = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
export const TOPO = (z, x, y) => `https://${'abc'[(x + y) % 3]}.tile.opentopomap.org/${z}/${x}/${y}.png`;
export const PISTES = (z, x, y) => `https://tiles.opensnowmap.org/pistes/${z}/${x}/${y}.png`;
const PISTES2 = (z, x, y) => `https://tiles.opensnowmap.org/pistes-high-dpi/${z}/${x}/${y}.png`;
const SENTINEL = (z, x, y) => `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/${z}/${y}/${x}.jpg`;
/** Aerial photos of Slovakia, ready tiles of Freemap Slovakia: 0.1 to 0.4 s each. Free; a project with much traffic should ask them. */
const FREEMAP = (z, x, y) => `https://ofmozaika.tiles.freemap.sk/${z}/${x}/${y}.jpg`;
/** The same photos from the state survey, only if Freemap fails: every tile is computed there and takes 2 to 5 s. */
const SURVEY = (z, x, y) => {
  const half = 20037508.342789244, m = (2 * half) / 2 ** z, l = -half + x * m, t = half - y * m;
  return `https://zbgisws.skgeodesy.sk/zbgis_ortofoto_wms/service.svc/get?service=WMS&version=1.3.0&request=GetMap&layers=1&styles=&crs=EPSG:3857&bbox=${l},${t - m},${l + m},${t}&width=256&height=256&format=image/jpeg`;
};
/** Rough border (lon, lat; Natural Earth): outside it the survey answers with white pictures. */
const BORDER = [22.54,49.07,22.52,48.99,22.45,48.97,22.41,48.89,22.37,48.86,22.37,48.79,22.33,48.76,22.31,48.68,22.24,48.65,22.22,48.62,22.14,48.57,22.15,48.51,22.13,48.48,22.13,48.4,22.1,48.38,21.93,48.37,21.79,48.34,21.73,48.34,21.68,48.37,21.62,48.43,21.59,48.49,21.52,48.5,21.5,48.54,21.42,48.56,21.32,48.55,21.26,48.5,21.22,48.52,21.11,48.49,21.04,48.51,20.95,48.52,20.8,48.57,20.51,48.53,20.48,48.53,20.48,48.48,20.42,48.43,20.37,48.33,20.32,48.28,20.27,48.25,20.23,48.27,20.17,48.24,20.13,48.25,20.11,48.2,20,48.17,19.93,48.13,19.88,48.13,19.82,48.16,19.78,48.15,19.77,48.16,19.77,48.19,19.76,48.2,19.69,48.2,19.62,48.23,19.51,48.2,19.48,48.11,19.43,48.09,19.29,48.09,19.22,48.06,19,48.07,18.84,48.04,18.79,47.99,18.74,47.97,18.75,47.95,18.75,47.87,18.82,47.83,18.77,47.82,18.69,47.78,18.55,47.79,18.35,47.78,18.24,47.75,18.11,47.76,17.83,47.75,17.68,47.79,17.6,47.83,17.57,47.83,17.53,47.87,17.47,47.89,17.34,48,17.18,48.02,17.15,48.01,17.07,48.04,17.08,48.05,17.06,48.06,17.08,48.1,17.05,48.13,16.98,48.16,16.95,48.27,16.92,48.29,16.9,48.32,16.9,48.34,16.84,48.37,16.86,48.46,16.91,48.51,16.95,48.54,16.95,48.62,16.97,48.65,17.03,48.75,17.1,48.81,17.11,48.83,17.21,48.87,17.37,48.82,17.45,48.84,17.5,48.82,17.54,48.81,17.73,48.86,17.8,48.92,17.86,48.92,17.88,48.93,17.91,49.01,18.05,49.03,18.1,49.07,18.11,49.17,18.16,49.26,18.39,49.34,18.39,49.39,18.42,49.39,18.51,49.44,18.54,49.48,18.64,49.5,18.73,49.48,18.79,49.51,18.93,49.5,18.96,49.49,18.95,49.48,18.96,49.39,19.01,49.39,19.07,49.41,19.11,49.39,19.14,49.39,19.17,49.4,19.19,49.44,19.21,49.44,19.2,49.46,19.23,49.51,19.34,49.53,19.44,49.6,19.51,49.56,19.56,49.45,19.63,49.44,19.63,49.4,19.71,49.39,19.77,49.39,19.79,49.31,19.78,49.29,19.81,49.27,19.75,49.21,19.79,49.19,19.85,49.19,19.91,49.22,19.94,49.23,20.05,49.17,20.07,49.18,20.09,49.24,20.14,49.31,20.16,49.31,20.21,49.33,20.28,49.34,20.32,49.39,20.42,49.38,20.42,49.4,20.44,49.4,20.54,49.37,20.61,49.4,20.69,49.4,20.78,49.33,20.85,49.32,20.92,49.29,20.96,49.31,21.02,49.35,21.07,49.36,21.08,49.37,21.07,49.38,21.03,49.4,21.05,49.41,21.12,49.42,21.17,49.4,21.19,49.4,21.26,49.45,21.43,49.41,21.62,49.42,21.66,49.4,21.69,49.4,21.76,49.35,21.82,49.38,21.96,49.31,21.99,49.28,22.01,49.21,22.04,49.2,22.2,49.17,22.22,49.14,22.34,49.13,22.39,49.09];
const inSlovakia = (z, x, y) => {
  const n = 2 ** z, lon = ((x + 0.5) / n) * 360 - 180, lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n))) * 180) / Math.PI;
  let inside = false;
  for (let i = 0, j = BORDER.length - 2; i < BORDER.length; j = i, i += 2) {
    const [a, b, c, d] = [BORDER[i], BORDER[i + 1], BORDER[j], BORDER[j + 1]];
    if ((b > lat) !== (d > lat) && lon < ((c - a) * (lat - b)) / (d - b) + a) inside = !inside;
  }
  return inside;
};

/** Whole tile inside: there the satellite picture would lie unseen under the photos, and its server can take 8 s. */
const allSlovakia = (z, x, y) => z >= 10 && [[0, 0], [1, 0], [0, 1], [1, 1]].every(([a, b]) => inSlovakia(z + 5, (x + a * 0.999) * 32, (y + b * 0.999) * 32));

/** Decoded picture; older iPhones know createImageBitmap without the options, or not at all. */
export async function picture(blob) {
  try { return await createImageBitmap(blob, { colorSpaceConversion: 'none' }); } catch { /* below */ }
  const img = new Image(), url = URL.createObjectURL(blob);
  try { img.src = url; await img.decode(); return img; } finally { URL.revokeObjectURL(url); }
}
/** For servers that do not give the iPhone app access to the pixels: such pictures can be shown, not read. */
const showTile = (url, signal) => new Promise((resolve, reject) => {
  const img = new Image(), end = (f, v) => { clearTimeout(timer); signal?.removeEventListener('abort', stop); f(v); };
  const stop = () => { end(reject, new Error('stopped')); img.src = ''; }, timer = setTimeout(stop, 12000);
  img.onload = () => end(resolve, img);
  img.onerror = () => end(reject, new Error('image'));
  signal?.addEventListener('abort', stop);
  img.referrerPolicy = 'strict-origin-when-cross-origin';
  img.src = url;
});
const slovakia = (url, signal, [z, x, y]) => showTile(url, signal).catch((e) => { if (signal?.aborted) throw e; return showTile(SURVEY(z, x, y), signal); });
export async function fetchTile(url, signal) {
  const res = await fetch(url, { signal, referrerPolicy: 'strict-origin-when-cross-origin' });
  if (!res.ok) throw new Error(res.status);
  return picture(await res.blob());
}

const pixels = (img, work) => {
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height);
  work(d.data, c.width, c.height);
  g.putImageData(d, 0, 0);
  img.close?.();
  return c;
};
/** Heights turned into a snowy relief, lit from the north-west. */
const relief = (z) => (img) => pixels(img, (d, W, H) => {
  const h = new Float32Array(W * H);
  for (let i = 0; i < h.length; i++) h[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256;
  const m = (2 * 40075017 * 0.68) / 2 ** z / W;            // about two pixels in metres (latitude of the Alps and Tatras)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const l = Math.max(0, x - 1), r = Math.min(W - 1, x + 1), t = Math.max(0, y - 1), b = Math.min(H - 1, y + 1);
    const sx = ((h[y * W + r] - h[y * W + l]) * 2) / (r - l) / m, sy = ((h[b * W + x] - h[t * W + x]) * 2) / (b - t) / m;
    const s = Math.max(0, Math.min(1, (0.707 + 0.5 * sx + 0.5 * sy) / Math.hypot(sx, sy, 1))), k = Math.min(1, 0.14 + s * 0.9), i = (y * W + x) * 4;
    d[i] = 176 + 72 * k; d[i + 1] = 194 + 57 * k; d[i + 2] = 212 + 41 * k; d[i + 3] = 255;
  }
});
const OSM = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
const SNOW = '<a href="https://www.opensnowmap.org" target="_blank" rel="noopener">OpenSnowMap</a> (CC-BY-SA)';
const pistes = { id: 'p', url: PISTES2, max: 17, min: 11 };
/** Layers from the bottom up. max = most detailed zoom of the server, more = extra zoom steps for sharp pictures (-1: a quarter of the download). */
export const BASES = {
  ski: { label: 'Narciarska', credit: `Trasy i wyciągi: ${OSM} i ${SNOW}. Rzeźba terenu: Mapzen, AWS Terrain Tiles.`, layers: [{ id: 'h', url: HEIGHTS, max: 14, more: -1, work: relief }, pistes] },
  topo: { label: 'Topo', credit: `Mapa: ${OSM}, SRTM, <a href="https://opentopomap.org" target="_blank" rel="noopener">OpenTopoMap</a> (CC-BY-SA), ${SNOW}.`, layers: [{ id: 't', url: TOPO, max: 17 }, pistes] },
  photo: {
    label: 'Satelita',
    credit: `Zdjęcia: Ortofotomozaika SR © GKÚ Bratislava, NLC (CC BY 4.0), <a href="https://www.freemap.sk" target="_blank" rel="noopener">Freemap Slovakia</a>; poza Słowacją <a href="https://s2maps.eu" target="_blank" rel="noopener">Sentinel-2 cloudless 2020</a>, EOX (CC BY-NC-SA 4.0), zmienione dane Copernicus Sentinel 2020. Trasy: ${OSM}, ${SNOW}.`,
    layers: [{ id: 's', url: SENTINEL, max: 14, more: 1, only: (z, x, y) => !allSlovakia(z, x, y) }, { id: 'o', url: FREEMAP, max: 19, more: 1, only: (z, x, y) => (z < 13 ? allSlovakia : inSlovakia)(z, x, y), get: slovakia }, pistes],
  },
  none: { label: 'Bez tła', credit: '', layers: [] },
};
