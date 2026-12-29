// Position of the phone during a recording. The iPhone app uses Core Location through the native
// bridge (also with a locked screen), a browser its own geolocation (visible page only).
// The track stays in the phone: it is stored with the session and leaves only in a CSV export.
import { hostNow } from '../algorithms/timesync.js';

const browserGps = {
  async start(onFix, onError) {
    const id = navigator.geolocation.watchPosition(
      ({ coords: c, timestamp }) => onFix({ time: timestamp, lat: c.latitude, lon: c.longitude, acc: c.accuracy, alt: c.altitude, altAcc: c.altitudeAccuracy, speed: c.speed, course: c.heading }),
      (e) => onError(Object.assign(new Error(e.message), { denied: e.code === 1 })),
      { enableHighAccuracy: true, maximumAge: 0 },
    );
    return () => navigator.geolocation.clearWatch(id);
  },
};

/** null = not possible here (an iPhone app installed before the location plugin was added). */
export const gpsSource = (native) => (native ? native.gps ?? null : 'geolocation' in navigator ? browserGps : null);

export class GpsLogger {
  constructor(onFix, onError) { Object.assign(this, { onFix, onError, stopFn: null, last: null, run: 0 }); }
  async start(source) {
    if (this.on) return;
    this.on = true;
    const run = ++this.run;
    try {
      const stop = await source.start((f) => {
        if (!this.on || run !== this.run) return;
        // time of the fix, not of its arrival, on the time line of the sensors
        const fix = { tHostMs: f.time - (Date.now() - hostNow()), lat: f.lat, lon: f.lon, acc: f.acc, alt: f.alt ?? null, altAcc: f.altAcc ?? null, speed: f.speed ?? null, course: f.course ?? null };
        this.last = fix;
        this.onFix(fix);
      }, (e) => { if (run === this.run) this.onError(e); });
      if (this.on && run === this.run) this.stopFn = stop; else stop();   // stopped while starting
    } catch (e) { if (run === this.run) { this.on = false; this.onError(e); } }
  }
  stop() {
    this.on = false;
    this.last = null;
    const f = this.stopFn;
    this.stopFn = null;
    f?.();
  }
}
