// Pistes and lifts of a ski resort from OpenStreetMap (Overpass API): the question to the server and
// the reading of its answer. UI-free.
//
// In OpenStreetMap the number of a piste is on the way itself, on the area of the piste, or on a
// route relation that collects several ways. All three are read.

const GRID = 0.02;               // degrees; the server only learns the rounded area, and the answer fits the next ride
export const KM = 1 / 111.2;     // degrees of latitude

/** Area around a track, rounded outwards: [south, west, north, east]. */
export function resortArea({ s, w, n, e }, km = 2.5) {
  const a = km * KM, b = a / Math.cos((((s + n) / 2) * Math.PI) / 180), r = (v, f) => +(f(v / GRID) * GRID).toFixed(4);
  return [r(s - a, Math.floor), r(w - b, Math.floor), r(n + a, Math.ceil), r(e + b, Math.ceil)];
}
/** Does the loaded area still reach at least `km` beyond the track? */
export function covers(area, { s, w, n, e }, km = 0.7) {
  const a = km * KM, b = a / Math.cos((((s + n) / 2) * Math.PI) / 180);
  return !!area && area[0] <= s - a && area[1] <= w - b && area[2] >= n + a && area[3] >= e + b;
}
export function pisteQuery(area) {
  const b = `(${area.join(',')})`;
  return `[out:json][timeout:25];(way["piste:type"="downhill"]${b};relation["piste:type"="downhill"]${b};way["aerialway"]${b};);out geom qt;`;
}

const NO_LIFT = new Set(['station', 'pylon', 'goods', 'zip_line', 'proposed', 'construction', 'abandoned', 'disused']);
const LEVELS = new Set(['novice', 'easy', 'intermediate', 'advanced', 'expert', 'freeride', 'extreme']);
const line = (g) => { const o = []; for (const p of g ?? []) if (p) o.push([+p.lat.toFixed(5), +p.lon.toFixed(5)]); return o; };
const closed = (l) => l.length > 3 && l[0][0] === l[l.length - 1][0] && l[0][1] === l[l.length - 1][1];
const clean = (v) => (v ?? '').trim();

/**
 * @param {{elements: object[]}} json  answer of the Overpass API
 * @returns {{runs: {ref, name, level, area, lines}[], lifts: {ref, name, lines}[]}}
 *   runs: what to draw; lines = [[lat, lon], ...][]; ref '' = has no number of its own
 *   A piste whose number stands on a relation comes as one entry with all its ways.
 */
export function readPistes(json) {
  const ways = new Map(), rels = [], lifts = [], runs = [];
  for (const e of json?.elements ?? []) {
    const t = e.tags ?? {};
    if (e.type === 'relation') { rels.push(e); continue; }
    const l = line(e.geometry);
    if (e.type !== 'way' || l.length < 2) continue;
    if (t.aerialway) {
      if (!NO_LIFT.has(t.aerialway)) lifts.push({ ref: clean(t.ref), name: clean(t.name), lines: [l] });
      continue;
    }
    const level = LEVELS.has(t['piste:difficulty']) ? t['piste:difficulty'] : '';
    ways.set(e.id, { ref: clean(t['piste:ref'] ?? t.ref), name: clean(t['piste:name'] ?? t.name), level, area: t.area === 'yes' || (closed(l) && t.area !== 'no'), line: l });
  }
  const used = new Set();
  for (const r of rels) {
    const t = r.tags ?? {}, ref = clean(t['piste:ref'] ?? t.ref), name = clean(t['piste:name'] ?? t.name), lines = [];
    let level = LEVELS.has(t['piste:difficulty']) ? t['piste:difficulty'] : '';
    if (!ref && !name) continue;
    for (const m of r.members ?? []) {
      if (m.type !== 'way') continue;
      const w = ways.get(m.ref);
      if (w?.area || t.type === 'multipolygon') continue;
      const l = w?.line ?? line(m.geometry);
      if (l.length < 2) continue;
      lines.push(l); used.add(m.ref);
      level ||= w?.level ?? '';
    }
    if (lines.length) runs.push({ ref, name, level, area: false, lines });
  }
  // pieces of one piste that share the number belong together, so that it is written once per piste
  const byRef = new Map(runs.filter((r) => r.ref).map((r) => [r.ref, r]));
  for (const [id, w] of ways) {
    if (used.has(id)) continue;
    const same = !w.area && w.ref ? byRef.get(w.ref) : null;
    if (same && same.level === w.level) { same.lines.push(w.line); continue; }
    const o = { ref: w.ref, name: w.name, level: w.level, area: w.area, lines: [w.line] };
    if (w.area && byRef.has(w.ref)) o.ref = o.name = '';      // the line of this piste already carries the number
    runs.push(o);
    if (!w.area && w.ref) byRef.set(w.ref, o);
  }
  return { runs, lifts };
}
