// Voice coach: the voice, the saved sections and the link between live data and algorithms/coach.js.
import { BOARD_EXERCISES, Coach, EXERCISES } from '../algorithms/coach.js';
import { analyzeSession } from '../algorithms/skimetrics.js';

const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const write = (k, v) => localStorage.setItem(k, JSON.stringify(v));

export const sections = {
  all: () => read('em.sections', []),
  add(s) { const o = { ...s, id: `s${Date.now().toString(36)}` }; write('em.sections', [...this.all(), o]); return o; },
  remove(id) { write('em.sections', this.all().filter((s) => s.id !== id)); write('em.coach.log', results.all().filter((r) => r.section !== id)); },
};
export const results = {
  all: () => read('em.coach.log', []),
  add(r) { write('em.coach.log', [...this.all(), r].slice(-200)); },
};
export const settings = { get: () => ({ on: false, exercise: 'auto', ...read('em.coach', {}) }), set(v) { write('em.coach', { ...this.get(), ...v }); } };

// ------------------------------------------------------------------ voice
/** The browser's own voice: only while the page is on the screen. */
const webVoice = 'speechSynthesis' in window ? {
  speak: (text) => new Promise((resolve, reject) => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'pl-PL';
    u.voice = speechSynthesis.getVoices().find((v) => /^pl/i.test(v.lang)) ?? null;
    u.onend = resolve;
    u.onerror = (e) => reject(new Error(e.error || 'głos'));
    speechSynthesis.speak(u);
  }),
} : null;

export class Voice {
  constructor(native, log) { this.engine = native?.speech ?? webVoice; this.locked = !!native?.speech; this.log = log; this.queue = []; this.busy = false; }
  /** Remarks about the last turns are worthless later, so they are dropped while something is being said. */
  say(text, kind = 'info') {
    if (!this.engine) return false;
    if (this.busy && (kind === 'cue' || kind === 'praise')) return false;
    this.queue = [...this.queue, text].slice(-2);
    this._next();
    return true;
  }
  async _next() {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    const text = this.queue.shift();
    let timer;
    try { await Promise.race([this.engine.speak(text), new Promise((_, no) => { timer = setTimeout(() => no(new Error('brak odpowiedzi głosu')), 20000); })]); } catch (e) { this.log(`Głos: ${e?.message ?? e}`); }
    clearTimeout(timer);
    this.busy = false;
    this._next();
  }
}

// ------------------------------------------------------------------ live link
/** Lives as long as one recording. boots(): {left, right} rolling buffers {t, roll, acc} on the host time line. */
export class LiveCoach {
  /** toe: side of the toes on a snowboard, null on skis */
  constructor({ say, boots, toe = null, onResult = () => {} }) {
    const last = {};
    for (const r of results.all()) last[r.section] = r.next;
    this.boots = boots; this.until = -Infinity; this.ticked = 0;
    const { exercise } = settings.get();
    this.coach = new Coach({
      sections: sections.all(), exercise: (toe ? BOARD_EXERCISES : EXERCISES)[exercise] ? exercise : 'auto', last, say, toe,
      onResult: (r) => { results.add({ ...r, at: Date.now() }); onResult(r); },
    });
  }
  get active() { return !!this.coach.run; }
  fix(f) { this.coach.onFix({ t: f.tHostMs, lat: f.lat, lon: f.lon, acc: f.acc, alt: f.alt, speed: f.speed }); }
  /** Called with every packet, because timers of a page are slowed down behind a locked screen. */
  tick(now) {
    if (!this.coach.run || now - this.ticked < 900) return;
    this.ticked = now;
    const cut = {};
    for (const [side, b] of Object.entries(this.boots())) {
      const n = b.t.length;
      if (!n || b.t[n - 1] < now - 3000) return;              // delayed data: nothing to say about it
      let a = n;
      while (a > 0 && b.t[a - 1] > now - 30000) a--;
      if (n - a > 200) cut[side] = { t: b.t.slice(a), roll: b.roll.slice(a), acc: b.acc.map((x) => x.slice(a)) };
    }
    const res = analyzeSession(cut);
    if (!res.ok) return;
    const turns = res.turns.filter((t) => t.tEnd > this.until + 200 && t.tEnd < now - 300);
    if (turns.length) this.until = turns[turns.length - 1].tEnd;
    this.coach.onTurns(turns, now);
  }
}
export { EXERCISES };
