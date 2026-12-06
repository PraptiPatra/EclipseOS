// Look-ahead for the mission timeline: eclipse intervals, ground-station passes (AOS/LOS with
// maximum elevation) and daylight-over-land imaging windows, for the next few hours.
import * as THREE from "three";
import { SunSyncOrbit, gmst, groundPoint, sunDirection, sunlight, elevationDeg, subPoint } from "./astro";
import { STATIONS, MIN_ELEVATION_DEG } from "./scene/layers";

export interface Interval { start: number; end: number }
export interface Pass extends Interval { station: string; name: string; maxEl: number; tca: number }
export interface Forecast {
  from: number; to: number;
  eclipses: Interval[];
  passes: Pass[];
  imaging: Interval[];
}

const Y = new THREE.Vector3(0, 1, 0);

export function forecast(orbit: SunSyncOrbit, from: Date, hours: number, isLand: (lat: number, lon: number) => boolean, stepS = 30): Forecast {
  const t0 = from.getTime(), t1 = t0 + hours * 3600_000;
  const p = new THREE.Vector3(), sun = new THREE.Vector3(), g = new THREE.Vector3();
  const stationsEF = STATIONS.map((s) => groundPoint(s.lat, s.lon, 0));
  const eclipses: Interval[] = [], imaging: Interval[] = [], passes: Pass[] = [];
  let ecl: Interval | null = null, img: Interval | null = null;
  const open: (Pass | null)[] = STATIONS.map(() => null);
  for (let t = t0; t <= t1; t += stepS * 1000) {
    const d = new Date(t);
    orbit.state(d, p);
    sunDirection(d, sun);
    const dark = sunlight(p, sun) < 0.5;
    if (dark && !ecl) ecl = { start: t, end: t };
    if (ecl) { ecl.end = t; if (!dark || t + stepS * 1000 > t1) { eclipses.push(ecl); ecl = null; } }

    const sp = subPoint(p, d);
    const groundLit = p.clone().normalize().dot(sun) > 0.17; // Sun > ~10 deg at the ground
    const canImage = groundLit && isLand(sp.lat, sp.lon);
    if (canImage && !img) img = { start: t, end: t };
    if (img) { img.end = t; if (!canImage || t + stepS * 1000 > t1) { if (img.end - img.start >= 60_000) imaging.push(img); img = null; } }

    const rot = gmst(d);
    for (let i = 0; i < STATIONS.length; i++) {
      g.copy(stationsEF[i]).applyAxisAngle(Y, rot);
      const el = elevationDeg(g, p);
      const o = open[i];
      if (el >= MIN_ELEVATION_DEG) {
        if (!o) open[i] = { start: t, end: t, station: STATIONS[i].id, name: STATIONS[i].name, maxEl: el, tca: t };
        else { o.end = t; if (el > o.maxEl) { o.maxEl = el; o.tca = t; } }
      } else if (o) { passes.push(o); open[i] = null; }
    }
  }
  for (const o of open) if (o) passes.push(o);
  passes.sort((a, b) => a.start - b.start);
  return { from: t0, to: t1, eclipses, passes, imaging };
}
