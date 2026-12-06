// Map layers drawn on and around the globe. Earth-fixed layers live in the Earth's spinning
// group; inertial ones (orbit, terminator) in the scene.
import * as THREE from "three";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { groundPoint, gmst, sunlight, type SunSyncOrbit } from "../astro";

/** Real Earth-observation ground stations (approximate antenna locations). */
export const STATIONS = [
  { id: "SVALSAT", name: "Svalbard", lat: 78.23, lon: 15.39 },
  { id: "KIRUNA", name: "Kiruna", lat: 67.86, lon: 20.96 },
  { id: "FAIRBANKS", name: "Fairbanks", lat: 64.86, lon: -147.85 },
  { id: "INUVIK", name: "Inuvik", lat: 68.32, lon: -133.55 },
  { id: "TROLLSAT", name: "Troll", lat: -72.01, lon: 2.53 },
  { id: "HBK", name: "Hartebeesthoek", lat: -25.89, lon: 27.69 },
  { id: "ISTRAC", name: "Bengaluru", lat: 13.03, lon: 77.51 },
  { id: "MATERA", name: "Matera", lat: 40.65, lon: 16.7 },
  { id: "SANTIAGO", name: "Santiago", lat: -33.15, lon: -70.67 },
];
export const MIN_ELEVATION_DEG = 5;

const lineMats: LineMaterial[] = [];
function mat(p: ConstructorParameters<typeof LineMaterial>[0]): LineMaterial {
  const m = new LineMaterial({ transparent: true, depthWrite: false, ...p });
  lineMats.push(m);
  return m;
}
export function setLineResolution(w: number, h: number): void {
  for (const m of lineMats) m.resolution.set(w, h);
}

function line(points: THREE.Vector3[], colors: THREE.Color[] | null, m: LineMaterial): Line2 {
  const g = new LineGeometry();
  g.setPositions(points.flatMap((p) => [p.x, p.y, p.z]));
  if (colors) g.setColors(colors.flatMap((c) => [c.r, c.g, c.b]));
  const l = new Line2(g, m);
  l.computeLineDistances();
  l.frustumCulled = false;
  return l;
}

/** Small circle on the sphere around `center` (unit vector) with angular radius `ang`. */
function smallCircle(center: THREE.Vector3, ang: number, r = 1.002, n = 128): THREE.Vector3[] {
  const c = center.clone().normalize();
  const a = new THREE.Vector3().crossVectors(c, Math.abs(c.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize();
  const b = new THREE.Vector3().crossVectors(c, a);
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i <= n; i++) {
    const t = (i / n) * Math.PI * 2;
    pts.push(c.clone().multiplyScalar(Math.cos(ang)).addScaledVector(a, Math.sin(ang) * Math.cos(t)).addScaledVector(b, Math.sin(ang) * Math.sin(t)).multiplyScalar(r));
  }
  return pts;
}

/** Earth central angle of the visibility circle of a station for a satellite at altitude h (Earth radii). */
export function visibilityAngle(h: number, elevDeg = MIN_ELEVATION_DEG): number {
  const e = (elevDeg * Math.PI) / 180;
  return Math.acos(Math.cos(e) / (1 + h)) - e;
}

export class Layers {
  readonly groups: Record<string, THREE.Object3D> = {};
  private trackGroup = new THREE.Group();
  private orbitGroup = new THREE.Group();
  private footprint: THREE.Group;
  private footRing: Line2;
  private commsRing: Line2;
  private swath: THREE.LineSegments;
  private terminator: Line2;
  readonly stationMarkers: { id: string; name: string; local: THREE.Vector3; mesh: THREE.Mesh }[] = [];
  private lastTrackAt = -1e12;

  constructor(scene: THREE.Scene, spin: THREE.Group, private orbit: SunSyncOrbit) {
    // graticule (Earth-fixed)
    const grat = new THREE.Group();
    const gm = mat({ color: 0x8fd8ff, linewidth: 0.7, opacity: 0.09 });
    for (let lat = -75; lat <= 75; lat += 15) {
      const pts = [];
      for (let lon = -180; lon <= 180; lon += 3) pts.push(groundPoint(lat, lon, 0.0015));
      grat.add(line(pts, null, lat === 0 ? mat({ color: 0x8fd8ff, linewidth: 0.9, opacity: 0.18 }) : gm));
    }
    for (let lon = -180; lon < 180; lon += 15) {
      const pts = [];
      for (let lat = -88; lat <= 88; lat += 2) pts.push(groundPoint(lat, lon, 0.0015));
      grat.add(line(pts, null, lon === 0 ? mat({ color: 0x8fd8ff, linewidth: 0.9, opacity: 0.18 }) : gm));
    }
    spin.add(grat);
    this.groups.grid = grat;

    // ground stations with their visibility circles (5 deg elevation at our altitude)
    const st = new THREE.Group();
    const vis = visibilityAngle(orbit.altKm / 6371);
    for (const s of STATIONS) {
      const local = groundPoint(s.lat, s.lon, 0.002);
      const mesh = new THREE.Mesh(new THREE.OctahedronGeometry(0.0065), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.5, 2.0, 1.3) }));
      mesh.position.copy(local);
      st.add(mesh);
      st.add(line(smallCircle(local, vis), null, mat({ color: 0x5dffb0, linewidth: 1, opacity: 0.32, dashed: true, dashSize: 0.012, gapSize: 0.008 })));
      this.stationMarkers.push({ id: s.id, name: s.name, local, mesh });
    }
    spin.add(st);
    this.groups.stations = st;

    // ground track (Earth-fixed, rebuilt as time advances)
    spin.add(this.trackGroup);
    this.groups.track = this.trackGroup;

    // orbit (inertial)
    scene.add(this.orbitGroup);
    this.groups.orbit = this.orbitGroup;

    // sensor footprint: swath on the ground + view frustum lines, and the radio horizon
    this.footprint = new THREE.Group();
    this.footRing = line(smallCircle(new THREE.Vector3(0, 1, 0), 0.012, 1.001), null, mat({ color: 0xffd28a, linewidth: 1.6, opacity: 0.9 }));
    this.commsRing = line(smallCircle(new THREE.Vector3(0, 1, 0), vis, 1.001), null, mat({ color: 0x7fe7ff, linewidth: 1, opacity: 0.35, dashed: true, dashSize: 0.02, gapSize: 0.012 }));
    const sg = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(new Array(24).fill(0), 3));
    this.swath = new THREE.LineSegments(sg, new THREE.LineBasicMaterial({ color: 0xffd28a, transparent: true, opacity: 0.16 }));
    this.swath.frustumCulled = false;
    this.footprint.add(this.footRing, this.commsRing, this.swath);
    scene.add(this.footprint);
    this.groups.footprint = this.footprint;

    // day/night terminator (inertial great circle facing the Sun)
    this.terminator = line(smallCircle(new THREE.Vector3(1, 0, 0), Math.PI / 2, 1.003, 256), null,
      mat({ color: 0xffb45e, linewidth: 1.2, opacity: 0.5, dashed: true, dashSize: 0.02, gapSize: 0.014 }));
    scene.add(this.terminator);
    this.groups.terminator = this.terminator;
  }

  setVisible(name: string, on: boolean): void {
    const g = this.groups[name];
    if (g) g.visible = on;
  }

  update(date: Date, sat: THREE.Vector3, sun: THREE.Vector3): void {
    // ground track: half an orbit back, one and a half ahead; rebuild every ~20 s of sim time
    const t = date.getTime();
    if (Math.abs(t - this.lastTrackAt) > 20000) {
      this.lastTrackAt = t;
      this.rebuildTrack(date, sun);
      this.rebuildOrbit(date, sun);
    }
    // footprint follows the satellite (inertial positions)
    const nadir = sat.clone().normalize();
    this.footRing.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), nadir);
    this.commsRing.quaternion.copy(this.footRing.quaternion);
    const q = this.footRing.quaternion;
    const corners = [[1, 1], [1, -1], [-1, -1], [-1, 1]].map(([a, b]) => {
      const local = new THREE.Vector3(Math.sin(0.0085) * a, Math.cos(0.012), Math.sin(0.0085) * b).normalize().multiplyScalar(1.001);
      return local.applyQuaternion(q);
    });
    const arr = (this.swath.geometry.attributes.position as THREE.BufferAttribute).array as Float32Array;
    corners.forEach((c, i) => {
      arr.set([sat.x, sat.y, sat.z, c.x, c.y, c.z], i * 6);
    });
    this.swath.geometry.attributes.position.needsUpdate = true;
    this.terminator.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), sun);
  }

  private rebuildTrack(date: Date, sun: THREE.Vector3): void {
    this.trackGroup.clear();
    const T = this.orbit.periodS * 1000;
    const pts: THREE.Vector3[] = [], cols: THREE.Color[] = [];
    const n = 480;
    const p = new THREE.Vector3();
    for (let i = 0; i <= n; i++) {
      const tt = date.getTime() + (-0.5 + (2 * i) / n) * T;
      const d = new Date(tt);
      this.orbit.state(d, p);
      const lit = sunlight(p, sun) > 0.5;
      // inertial -> Earth-fixed: undo the Earth's rotation at that time
      const local = p.clone().normalize().multiplyScalar(1.0025).applyAxisAngle(new THREE.Vector3(0, 1, 0), -gmst(d));
      pts.push(local);
      const future = tt > date.getTime();
      const base = lit ? new THREE.Color(0.55, 0.92, 1.0) : new THREE.Color(1.0, 0.62, 0.32);
      cols.push(base.multiplyScalar(future ? 0.9 : 0.4));
    }
    // split where the track wraps would not matter on a sphere: draw as one line
    this.trackGroup.add(line(pts, cols, mat({ vertexColors: true, linewidth: 1.6, opacity: 0.85 })));
  }

  private rebuildOrbit(date: Date, sun: THREE.Vector3): void {
    this.orbitGroup.clear();
    const T = this.orbit.periodS * 1000;
    const pts: THREE.Vector3[] = [], cols: THREE.Color[] = [];
    const p = new THREE.Vector3();
    for (let i = 0; i <= 360; i++) {
      this.orbit.state(new Date(date.getTime() + (i / 360) * T), p);
      pts.push(p.clone());
      cols.push(sunlight(p, sun) > 0.5 ? new THREE.Color(0.5, 0.85, 1.0) : new THREE.Color(1.0, 0.55, 0.25));
    }
    this.orbitGroup.add(line(pts, cols, mat({ vertexColors: true, linewidth: 1.0, opacity: 0.55 })));
  }

  /** Stations' scene positions now (Earth rotated). */
  stationScene(i: number): THREE.Vector3 {
    return this.stationMarkers[i].mesh.getWorldPosition(new THREE.Vector3());
  }
}
