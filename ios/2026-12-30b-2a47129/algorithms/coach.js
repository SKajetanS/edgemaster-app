// Voice coach on a chosen part of a piste. UI-free: positions and finished turns go in, short
// sentences come out.
//
// What it judges are DIFFERENCES the sensors show well (left against right turns, one ski against
// the other, one turn against the next), not absolute angles, which have no reference yet.
// Pressure and balance are not measured, so the sentences never claim to see them.
// The limits come from the first four recordings with a track (27 Dec 2026, ~970 turns): they are
// about the worse quarter of 8-turn windows there. EXPERIMENTAL: no instructor has checked them.
const RAD = Math.PI / 180, EARTH = 6371008.8;
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export const COACH = {
  nearM: 150, offM: 45, minLenM: 150, maxLenM: 4000,
  minV: 2.5, maxV: 50 / 3.6,              // m/s: slower is not skiing, faster is not for practice
  window: 10, first: 8, next: 6, pauseMs: 10000, slowMs: 40000, introMs: 600000, stopMs: 12000, gapMs: 25000,
};

// ------------------------------------------------------------------ section of a piste
/** Section from a track. pts: [{lat, lon, alt|null}] in the direction of skiing. */
export function makeSection(pts, name) {
  const out = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (!q || Math.hypot(...metres(q, p)) >= 10) out.push([+p.lat.toFixed(6), +p.lon.toFixed(6)]);
  }
  const z = pts[pts.length - 1];                                   // the end exactly where it was set
  if (out.length && Math.hypot(...metres(out[out.length - 1], z)) > 1) out.push([+z.lat.toFixed(6), +z.lon.toFixed(6)]);
  let len = 0;
  for (let i = 1; i < out.length; i++) len += Math.hypot(...metres(out[i - 1], out[i]));
  const alt = pts.map((p) => p.alt).filter(Number.isFinite), k = Math.max(1, Math.min(5, alt.length >> 1));
  const drop = alt.length > 1 ? mean(alt.slice(0, k)) - mean(alt.slice(-k)) : null;
  return { name, pts: out, len, drop, slope: drop === null || !len ? null : Math.atan2(drop, len) / RAD };
}
const ll = (p) => (Array.isArray(p) ? p : [p.lat, p.lon]);
function metres(a, b) { const [la, lo] = ll(a), [lb, lp] = ll(b); return [(lp - lo) * RAD * EARTH * Math.cos(la * RAD), (lb - la) * RAD * EARTH]; }

/** Nearest place on the section: off = distance from the line, s = metres from its start. */
export function placeOn(section, fix) {
  let best = { off: Infinity, s: 0 }, s = 0;
  for (let i = 1; i < section.pts.length; i++) {
    const a = section.pts[i - 1], [vx, vy] = metres(a, section.pts[i]), [px, py] = metres(a, fix), n = vx * vx + vy * vy, L = Math.sqrt(n);
    const u = n ? Math.min(1, Math.max(0, (px * vx + py * vy) / n)) : 0, off = Math.hypot(px - u * vx, py - u * vy);
    if (off < best.off) best = { off, s: s + u * L };
    s += L;
  }
  return best;
}

// ------------------------------------------------------------------ what is measured
const L = (t) => t.dir === 'left';
const both = (t) => (t.maxEdgeL + t.maxEdgeR) / 2;
const inner = (t) => (L(t) ? t.maxEdgeL : t.maxEdgeR), outer = (t) => (L(t) ? t.maxEdgeR : t.maxEdgeL);
/** Numbers of one group of turns; null where there is too little for them. toe: side of the toes on a snowboard. */
export function measure(turns, toe = null) {
  const l = turns.filter(L), r = turns.filter((t) => !L(t)), two = turns.filter((t) => Number.isFinite(t.maxEdgeL) && Number.isFinite(t.maxEdgeR));
  const dur = turns.map((t) => t.duration), sides = l.length >= 3 && r.length >= 3, m = turns.length ? mean(dur) : null;
  const lag = turns.map((t) => t.edgeLagMs).filter(Number.isFinite).map(Math.abs);
  const edge = (t) => (Number.isFinite(t.maxEdgeL) && Number.isFinite(t.maxEdgeR) ? both(t) : t.maxEdgeL ?? t.maxEdgeR);
  const o = {
    n: turns.length,
    dur: m,
    edge: turns.length ? mean(turns.map(edge)) : null,
    edgeSides: sides ? median(l.map(edge)) - median(r.map(edge)) : null,          // deg, + = more in left turns
    timeSides: sides ? (100 * (median(l.map((t) => t.duration)) - median(r.map((t) => t.duration)))) / m : null,   // %, + = left longer
    rhythm: turns.length >= 5 ? (100 * median(dur.map((d) => Math.abs(d - median(dur))))) / median(dur) : null,   // %, typical deviation
    skis: two.length >= 4 ? median(two.map((t) => outer(t) - inner(t))) : null,   // deg, + = inner ski flatter
    lag: lag.length >= 4 ? median(lag) : null,                                    // ms between the two edge changes
  };
  if (!toe) return o;
  const s = toe === 'left' ? 1 : -1;
  return { ...o, edgeToe: sides ? s * o.edgeSides : null, timeToe: sides ? s * o.timeSides : null };   // + = more, longer on the toes
}

// ------------------------------------------------------------------ exercises
/** excess(m): 1 = at the limit, above = worth a word; cue(m): which sentence fits. */
export const EXERCISES = {
  sides: {
    title: 'Równe skręty w obie strony',
    intro: 'Ćwiczenie: równe skręty. Rób takie same w lewo i w prawo.',
    excess: (m) => (m.edgeSides === null ? null : Math.max(Math.abs(m.edgeSides) / Math.max(7, 0.2 * m.edge), Math.abs(m.timeSides) / 32)),
    cue: (m) => {
      if (Math.abs(m.edgeSides) / Math.max(7, 0.2 * m.edge) >= Math.abs(m.timeSides) / 32) return m.edgeSides > 0
        ? ['W prawo pochylasz narty mniej. W prawym skręcie pochyl kolana mocniej w prawo.', 'Prawy skręt nadal płytszy. Pochyl narty tak jak w lewo.']
        : ['W lewo pochylasz narty mniej. W lewym skręcie pochyl kolana mocniej w lewo.', 'Lewy skręt nadal płytszy. Pochyl narty tak jak w prawo.'];
      return m.timeSides > 0
        ? ['Skręty w prawo są krótsze. W prawo poczekaj chwilę dłużej.', 'Prawy skręt nadal za krótki. Dokończ go spokojnie.']
        : ['Skręty w lewo są krótsze. W lewo poczekaj chwilę dłużej.', 'Lewy skręt nadal za krótki. Dokończ go spokojnie.'];
    },
    result: (m) => (m.edgeSides === null ? '' : `Różnica między stronami: ${deg(m.edgeSides)}.`),
  },
  rhythm: {
    title: 'Równy rytm',
    intro: 'Ćwiczenie: równy rytm. Każdy skręt tak samo długi.',
    excess: (m) => (m.rhythm === null ? null : m.rhythm / 22),
    cue: () => ['Skręty są raz krótsze, raz dłuższe. Licz w myślach: raz, dwa, zmiana.', 'Rytm nadal nierówny. Zwolnij trochę i licz każdy skręt.'],
    result: (m) => (m.rhythm === null ? '' : `Skręty różniły się długością o ${pct(m.rhythm)}.`),
  },
  skis: {
    title: 'Obie narty tak samo na krawędzi',
    intro: 'Ćwiczenie: obie narty równo na krawędzi. Pochylaj oba kolana razem.',
    excess: (m) => (m.skis === null ? null : Math.abs(m.skis) / 12),
    cue: (m) => (m.skis > 0
      ? ['Wewnętrzna narta leży bardziej płasko. Pochyl też wewnętrzne kolano.', 'Wewnętrzna narta nadal płasko. Oba kolana w stronę skrętu.']
      : ['Zewnętrzna narta leży bardziej płasko. Pochyl mocniej zewnętrzne kolano.', 'Zewnętrzna narta nadal płasko. Zacznij skręt od zewnętrznego kolana.']),
    result: (m) => (m.skis === null ? '' : `Różnica między nartami: ${deg(m.skis)}.`),
  },
  together: {
    title: 'Zmiana krawędzi obu nart naraz',
    intro: 'Ćwiczenie: zmiana krawędzi. Przechylaj obie narty w tej samej chwili.',
    excess: (m) => (m.lag === null ? null : m.lag / 190),
    cue: () => ['Narty zmieniają krawędź jedna po drugiej. Przechyl oba kolana naraz.', 'Zmiana nadal osobno. Puść krawędzie, narty płasko, potem obie razem.'],
    result: (m) => (m.lag === null ? '' : `Między nartami przy zmianie krawędzi: ${(Math.round(m.lag / 50) * 0.05).toFixed(2).replace('.', ',')} sekundy.`),
  },
};
/**
 * The same for a snowboard. One foot against the other is left out: the front foot leading into a turn
 * is good technique there. The edge may differ more than between two ski turns, because the ankle adds
 * to the angle on the toes. The limits are not taken from any ride.
 */
export const BOARD_EXERCISES = {
  edges: {
    title: 'Równe skręty na palcach i na piętach',
    intro: 'Ćwiczenie: palce i pięty po równo. Rób takie same skręty na obu krawędziach.',
    excess: (m) => (m.edgeToe === null ? null : Math.max(Math.abs(m.edgeToe) / Math.max(10, 0.3 * m.edge), Math.abs(m.timeToe) / 32)),
    cue: (m) => {
      if (Math.abs(m.edgeToe) / Math.max(10, 0.3 * m.edge) >= Math.abs(m.timeToe) / 32) return m.edgeToe > 0
        ? ['Na piętach deska leży bardziej płasko. Ugnij kolana i unieś palce.', 'Pięty nadal płasko. Usiądź niżej i podciągnij palce do góry.']
        : ['Na palcach deska leży bardziej płasko. Pochyl kolana mocniej w stronę palców.', 'Palce nadal płasko. Kolana i biodra bliżej śniegu.'];
      return m.timeToe > 0
        ? ['Skręty na piętach są krótsze. Na piętach poczekaj chwilę dłużej.', 'Pięty nadal za krótko. Dokończ ten skręt spokojnie.']
        : ['Skręty na palcach są krótsze. Na palcach poczekaj chwilę dłużej.', 'Palce nadal za krótko. Dokończ ten skręt spokojnie.'];
    },
    result: (m) => (m.edgeToe === null ? '' : `Różnica między palcami a piętami: ${deg(m.edgeToe)}.`),
  },
  rhythm: EXERCISES.rhythm,
};
const plural = (n, a, b, c) => (n === 1 ? a : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? b : c);
const deg = (v) => { const n = Math.round(Math.abs(v)); return `${n} ${plural(n, 'stopień', 'stopnie', 'stopni')}`; };
const pct = (v) => { const n = Math.round(Math.abs(v)); return `${n} ${plural(n, 'procent', 'procent', 'procent')}`; };
const PRAISE = ['Lepiej. Tak trzymaj.', 'Dobrze, jest równiej.', 'O to chodzi. Jeszcze kilka takich.'];

/** The exercise that is furthest over its limit; `keep` wins a close race. */
export function weakest(m, keep = null, list = EXERCISES) {
  let best = null, top = 0;
  for (const [k, e] of Object.entries(list)) { const x = (e.excess(m) ?? 0) * (k === keep ? 1.15 : 1); if (x > top) { top = x; best = k; } }
  return best ? { key: best, excess: list[best].excess(m) } : null;
}

// ------------------------------------------------------------------ the coach
/**
 * onFix() for every position, onTurns() for finished turns, both on one time line (ms).
 * say(text, kind): kind = 'intro' | 'cue' | 'praise' | 'slow' | 'end' | 'info'
 * onResult({section, exercise, before, after, turns, at})
 */
export class Coach {
  /** toe: side of the toes, only on a snowboard */
  constructor({ sections, exercise = 'auto', say, onResult = () => {}, last = {}, toe = null }) {
    Object.assign(this, { sections, exercise, say, onResult, lastWeak: last, toe, list: toe ? BOARD_EXERCISES : EXERCISES });
    this.run = null; this.near = new Map(); this.told = new Map(); this.fix = null; this.climb = [];
  }

  onFix(f) {
    if (!(f.acc > 0 && f.acc <= 35)) return;
    if (this.run && this.fix && f.t - this.fix.t > COACH.gapMs) this._end(f.t, 'gap');
    this.climb = this.climb.filter((p) => f.t - p.t < 12000);
    if (Number.isFinite(f.alt)) this.climb.push({ t: f.t, h: f.alt });
    const h = this.climb, up = h.length > 5 && h[h.length - 1].h - h[0].h > 3;       // on a lift
    const v = Number.isFinite(f.speed) && f.speed >= 0 ? f.speed : null;
    this.fix = f; this.v = v ?? this.v ?? 0;
    if (this.run) { this._inside(f); return; }
    if (up) { this.near.clear(); return; }
    for (const s of this.sections) this._outside(s, f);
  }

  _outside(s, f) {
    const p = placeOn(s, f), old = this.near.get(s.id), toStart = Math.hypot(...metres(f, s.pts[0]));
    const n = { ...p, t: f.t, hits: 0 }, told = this.told.get(s.id) ?? { t: -Infinity };
    this.near.set(s.id, n);
    // on the line, moving along it, and enough of it left to practise
    if (p.off < COACH.offM - 10 && p.s > 5 && p.s < s.len * 0.5 && this.v >= COACH.minV && old && f.t - old.t < 5000 && p.s - old.s > 1) n.hits = old.hits + 1;
    if (n.hits >= 2) {
      this.run = { s, t0: f.t, ex: this._planned(s), turns: [], used: 0, say: f.t, wait: COACH.first, cues: 0, off: 0, moving: f.t, slow: -Infinity, slows: 0, faults: new Set() };
      if (f.t - told.t > COACH.introMs) this.say(`Odcinek ${s.name}. ${this._intro(s)}`, 'intro');
      this.told.set(s.id, { t: f.t });
    } else if (toStart < COACH.nearM && toStart > 20 && p.s < 30 && f.t - told.t > COACH.introMs) {
      this.told.set(s.id, { t: f.t });
      this.say(`Za chwilę odcinek ${s.name}. ${this._intro(s)} Sprawdź, czy jest wolno.`, 'intro');
    }
  }
  /** The announced exercise is the one that is coached; null = look first, then choose. */
  _planned(s) { const k = this.exercise === 'auto' ? this.lastWeak[s.id] : this.exercise; return this.list[k] ? k : null; }
  _intro(s) {
    return this.list[this._planned(s)]?.intro ?? 'Jedź po swojemu, najpierw popatrzę.';
  }

  _inside(f) {
    const r = this.run, p = placeOn(r.s, f);
    if (this.v >= 0.8) r.moving = f.t;
    r.off = p.off > COACH.offM + f.acc ? r.off + 1 : 0;
    if (p.s > r.s.len - 12 && p.off < COACH.offM) this._end(f.t, 'end');
    else if (r.off >= 3) this._end(f.t, 'left');
    else if (f.t - r.moving > COACH.stopMs) this._end(f.t, 'stop');
    else if (this.v > COACH.maxV && f.t - r.slow > COACH.slowMs && f.t - r.say > 5000 && r.slows < 2) { r.slows++; r.slow = r.say = f.t; this.say('Za szybko na ćwiczenie. Zwolnij.', 'slow'); }
  }

  /** @param {object[]} turns finished since the last call, @param {number} now ms */
  onTurns(turns, now) {
    const r = this.run;
    if (!r) return;
    r.turns.push(...turns.filter((t) => t.tStart >= r.t0));
    const fresh = r.turns.length - r.used;
    if (fresh < r.wait || now - r.say < COACH.pauseMs || this.v < COACH.minV || this.v > COACH.maxV) return;
    // before the first word: everything so far; afterwards only turns made since then
    const m = measure(r.turns.slice(-Math.min(COACH.window, fresh)), this.toe);
    if (!r.ex) {
      const w = weakest(m, null, this.list);
      r.ex = w && w.excess >= 1 ? w.key : null;
      if (!r.ex) { r.before ??= m; r.cues++; this._say(now, r.cues === 1 ? 'Na razie dobrze. Jedź tak dalej.' : null, 'praise'); return; }
    }
    const e = this.list[r.ex], x = e.excess(m);
    if (x === null) return;
    r.before ??= m;
    if (x >= 1) {
      const c = e.cue(m), same = r.cue === c[0];
      // left now, right a moment ago: that is scatter, not a habit, and confusing to hear
      if (!same && (r.cue || (r.faults.size && !r.faults.has(c[0]) && x < 1.4))) { r.cue = null; this._say(now, null); return; }
      r.cue = c[0]; r.faults.add(c[0]);
      r.wrong = same ? (r.wrong ?? 0) + 1 : 0;
      // the same thing at most three times: more talking does not help
      this._say(now, r.wrong > 2 ? null : c[r.wrong % 2], 'cue');
    } else {
      this._say(now, r.cue ? PRAISE[r.good = ((r.good ?? -1) + 1) % PRAISE.length] : r.cues === 0 ? 'Na razie dobrze. Jedź tak dalej.' : null, 'praise');
      r.cue = null; r.wrong = 0;
    }
    r.cues++;
  }
  _say(now, text, kind) {
    const r = this.run;
    r.used = r.turns.length; r.wait = COACH.next; r.say = now;
    if (text) this.say(text, kind);
  }

  _end(t, why) {
    const r = this.run, n = r.turns.length;
    this.run = null; this.near.clear();
    if (why === 'end' || n >= 8) this.told.delete(r.s.id);         // the next pass is announced again
    if (n < 6) { if (why === 'end') this.say('Koniec odcinka. Za mało skrętów, żeby coś powiedzieć.', 'end'); return; }
    const all = measure(r.turns, this.toe), half = r.turns.slice(-Math.max(5, n >> 1)), after = measure(half, this.toe), w = weakest(all, null, this.list);
    const key = r.ex ?? w?.key ?? Object.keys(this.list)[0], e = this.list[key];
    const x0 = r.before ? e.excess(r.before) : null, x1 = e.excess(after);
    const change = x0 === null || x1 === null || n < 16 ? '' : x1 < x0 - 0.35 ? ' Pod koniec było lepiej niż na początku.' : x1 > x0 + 0.35 ? ' Na początku było lepiej niż pod koniec.' : '';
    const next = w && w.excess >= 1 ? w.key : null;
    this.lastWeak = { ...this.lastWeak, [r.s.id]: next };
    this.say(`Koniec odcinka. ${n} ${plural(n, 'skręt', 'skręty', 'skrętów')}. ${e.result(all)}${change}${next && next !== key && this.exercise === 'auto' ? ` Następnym razem: ${this.list[next].title.toLowerCase()}.` : ''}`, 'end');
    this.onResult({ section: r.s.id, exercise: key, turns: n, why, all, next });
  }
}
