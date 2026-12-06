// Time, frames and the few pieces of astronomy Mission Control needs.
//
// Scene frame = Earth-centred inertial (ECI, J2000-ish) with three.js axes:
//   scene.x = ECI x (towards the vernal equinox), scene.y = ECI z (north pole), scene.z = -ECI y.
// Units: Earth radii. The Earth mesh is rotated by Greenwich sidereal time, so a point fixed
// on the ground (ECEF) maps to the scene by the same axis swap followed by that rotation.
import * as THREE from "three";
import { gstime } from "satellite.js";

export const RE_KM = 6371;
export const MU = 398600.4418; // km^3/s^2
const D2R = Math.PI / 180;

export function eciToScene(x: number, y: number, z: number, out = new THREE.Vector3()): THREE.Vector3 {
  return out.set(x, z, -y);
}
export function sceneToEci(v: THREE.Vector3): [number, number, number] {
  return [v.x, -v.z, v.y];
}

/** Greenwich mean sidereal time, radians. */
export function gmst(date: Date): number {
  return gstime(date);
}

/** Unit vector to the Sun in the scene frame (Astronomical Almanac low-precision formula, ~0.01 deg). */
export function sunDirection(date: Date, out = new THREE.Vector3()): THREE.Vector3 {
  const n = date.getTime() / 86400000 + 2440587.5 - 2451545.0;
  const L = (280.46 + 0.9856474 * n) * D2R;
  const g = (357.528 + 0.9856003 * n) * D2R;
  const lam = L + (1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * D2R;
  const eps = (23.439 - 0.0000004 * n) * D2R;
  return eciToScene(Math.cos(lam), Math.cos(eps) * Math.sin(lam), Math.sin(eps) * Math.sin(lam), out).normalize();
}

/** Sub-point (geodetic lat/lon in degrees, spherical Earth) of a scene-frame position. */
export function subPoint(p: THREE.Vector3, date: Date): { lat: number; lon: number; altKm: number } {
  const [x, y, z] = sceneToEci(p);
  const r = Math.hypot(x, y, z);
  let lon = Math.atan2(y, x) - gmst(date);
  lon = ((lon + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  return { lat: Math.asin(z / r) / D2R, lon: lon / D2R, altKm: (r - 1) * RE_KM };
}

/** Point on the ground (lat/lon degrees, altitude in Earth radii) in Earth-fixed scene axes (before GMST rotation). */
export function groundPoint(latDeg: number, lonDeg: number, alt = 0, out = new THREE.Vector3()): THREE.Vector3 {
  const lat = latDeg * D2R, lon = lonDeg * D2R, r = 1 + alt;
  return eciToScene(r * Math.cos(lat) * Math.cos(lon), r * Math.cos(lat) * Math.sin(lon), r * Math.sin(lat), out);
}

/** Fraction of the Sun visible from p (scene frame, Earth radii): 1 sunlit, 0 umbra, smooth penumbra. */
export function sunlight(p: THREE.Vector3, sun: THREE.Vector3): number {
  const along = p.dot(sun);
  if (along > 0) return 1;
  const perp = Math.sqrt(Math.max(0, p.lengthSq() - along * along));
  // penumbra width at LEO is ~0.4 % of an Earth radius; widen slightly so the transition is visible
  return THREE.MathUtils.smoothstep(perp, 0.994, 1.006);
}

/** A circular sun-synchronous orbit, the kind Earth-observation satellites fly. */
export class SunSyncOrbit {
  readonly aKm: number;
  readonly incl: number;
  readonly periodS: number;
  private n: number;
  constructor(readonly altKm = 500, readonly ltanHours = 22.5, private epoch = new Date(), private u0 = 0) {
    this.aKm = RE_KM + altKm;
    this.n = Math.sqrt(MU / this.aKm ** 3);
    this.periodS = (2 * Math.PI) / this.n;
    // inclination that makes the J2 precession follow the Sun (1 rev/year)
    const J2 = 1.08263e-3, RE = 6378.137;
    const need = (2 * Math.PI) / (365.2422 * 86400);
    const cosI = -need / (1.5 * this.n * J2 * (RE / this.aKm) ** 2);
    this.incl = Math.acos(cosI);
  }

  /** Right ascension of the ascending node at `date`: fixed local time of the node. */
  raan(date: Date): number {
    const s = sunDirection(date);
    const [x, y] = sceneToEci(s);
    return Math.atan2(y, x) + (this.ltanHours - 12) * 15 * D2R;
  }

  /** Position in the scene frame (Earth radii) and velocity direction. */
  state(date: Date, pos = new THREE.Vector3(), vel?: THREE.Vector3): THREE.Vector3 {
    const t = (date.getTime() - this.epoch.getTime()) / 1000;
    const u = this.u0 + this.n * t;
    const O = this.raan(date), i = this.incl, r = this.aKm / RE_KM;
    const cO = Math.cos(O), sO = Math.sin(O), ci = Math.cos(i), si = Math.sin(i);
    const cu = Math.cos(u), su = Math.sin(u);
    eciToScene(r * (cO * cu - sO * su * ci), r * (sO * cu + cO * su * ci), r * su * si, pos);
    if (vel) eciToScene(-cO * su - sO * cu * ci, -sO * su + cO * cu * ci, cu * si, vel).normalize();
    return pos;
  }

  /** Argument of latitude, radians in [0, 2pi). */
  phase(date: Date): number {
    const t = (date.getTime() - this.epoch.getTime()) / 1000;
    const u = (this.u0 + this.n * t) % (2 * Math.PI);
    return u < 0 ? u + 2 * Math.PI : u;
  }
}

/** Elevation (degrees) of a scene-frame point p seen from a ground station (Earth-fixed point g rotated to scene). */
export function elevationDeg(stationScene: THREE.Vector3, p: THREE.Vector3): number {
  const up = stationScene.clone().normalize();
  const d = p.clone().sub(stationScene).normalize();
  return Math.asin(THREE.MathUtils.clamp(up.dot(d), -1, 1)) / D2R;
}

export class SimClock {
  /** Simulated seconds per real second. */
  speed = 60;
  paused = false;
  private t: number;
  readonly start: number;
  constructor(start = new Date()) {
    this.t = start.getTime();
    this.start = this.t;
  }
  tick(dtReal: number): void {
    if (!this.paused) this.t += dtReal * 1000 * this.speed;
  }
  get date(): Date {
    return new Date(this.t);
  }
  get ms(): number {
    return this.t;
  }
  /** Mission elapsed time, seconds. */
  get met(): number {
    return (this.t - this.start) / 1000;
  }
}
