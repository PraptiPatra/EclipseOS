// The 3D world, in the Earth-centred inertial frame at the simulation time: real Sun direction,
// Earth rotated by sidereal time, NASA star map, the satellite on its sun-synchronous orbit,
// every catalogued satellite, ground stations and map layers.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { createEarth, type Earth } from "./earth";
import { createSatellite, type Satellite } from "./satellite";
import { createSky } from "./sky";
import { Post, createSunFlare } from "./post";
import { Layers, setLineResolution, STATIONS, MIN_ELEVATION_DEG } from "./layers";
import { CatalogLayer, loadCatalog } from "./catalog";
import { SunSyncOrbit, gmst, sunDirection, sunlight, subPoint, elevationDeg, RE_KM, MU } from "../astro";

export type CameraMode = "earth" | "track" | "cinematic" | "chase";
const SAT_SCALE: Record<CameraMode, number> = { earth: 0.012, track: 0.011, cinematic: 0.011, chase: 0.011 };

export interface Contact { index: number; id: string; name: string; elevation: number; rangeKm: number }

export interface WorldState {
  sunlit: number;             // 0..1
  lat: number; lon: number; altKm: number;
  speedKms: number;
  contacts: Contact[];        // stations with the satellite above 5 deg
  bestContact: Contact | null;
  phase: number;              // argument of latitude, rad
  minutesToShadow: number;    // next umbra entry (sunlit) or exit (in shadow)
  orbitNumber: number;
  betaDeg: number;            // Sun angle to the orbit plane
}

/** Failure visuals driven by the anomaly engine. */
export interface WorldFx {
  attErrDeg: number;   // extra rotation of the satellite away from its commanded attitude
  jitterDeg: number;
  wingDamage: number;
  heat: number;
  flash: number;       // radiation hit
  glare: number;
  link: "ok" | "lost";
}

export class World {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly orbit: SunSyncOrbit;
  readonly layers: Layers;
  readonly earth: Earth;
  catalog: CatalogLayer | null = null;
  catalogSource = "";
  readonly state: WorldState = {
    sunlit: 1, lat: 0, lon: 0, altKm: 500, speedKms: 7.6, contacts: [], bestContact: null,
    phase: 0, minutesToShadow: 0, orbitNumber: 1, betaDeg: 0,
  };
  readonly satPos = new THREE.Vector3();
  readonly satVel = new THREE.Vector3();
  readonly sun = new THREE.Vector3();
  mode: CameraMode = "track";
  readonly fx: WorldFx = { attErrDeg: 0, jitterDeg: 0, wingDamage: 0, heat: 0, flash: 0, glare: 0, link: "ok" };
  private fxAxis = new THREE.Vector3(0.42, 0.85, 0.31).normalize();
  private fxTime = 0;
  private hit: THREE.Sprite;
  private streak: THREE.Line;
  private beam: THREE.Line;

  private post: Post;
  private controls: OrbitControls;
  private sat: Satellite;
  private sunLight: THREE.DirectionalLight;
  private earthShine: THREE.DirectionalLight;
  private flare: THREE.Object3D;
  private lastSat = new THREE.Vector3();
  private cineT = 0;
  private chasePos = new THREE.Vector3();
  private eventsAt = 0;

  constructor(canvas: HTMLCanvasElement, start: Date) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance", logarithmicDepthBuffer: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;

    this.camera = new THREE.PerspectiveCamera(40, 1, 0.0004, 1000);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    this.scene.add(createSky());
    this.earth = createEarth();
    this.scene.add(this.earth.root);

    this.sunLight = new THREE.DirectionalLight(0xfff3e2, 2.4);
    this.earthShine = new THREE.DirectionalLight(0x7aa6ff, 0.3);
    this.scene.add(this.sunLight, this.sunLight.target, this.earthShine, this.earthShine.target);
    this.scene.add(new THREE.AmbientLight(0x1a2233, 0.04));

    this.flare = createSunFlare();
    this.scene.add(this.flare);

    // Our satellite: 500 km sun-synchronous orbit, 10:30 descending node (22:30 ascending)
    this.orbit = new SunSyncOrbit(500, 22.5, start, World.sunlitStart(start));
    this.sat = createSatellite();
    this.scene.add(this.sat.object);
    this.layers = new Layers(this.scene, this.earth.spin, this.orbit);

    // radiation hit: a flash on the satellite and the track of the particle through it
    const glow = (() => {
      const c = document.createElement("canvas");
      c.width = c.height = 128;
      const g = c.getContext("2d")!;
      const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
      grd.addColorStop(0, "rgba(255,255,255,1)");
      grd.addColorStop(0.15, "rgba(190,170,255,0.9)");
      grd.addColorStop(1, "rgba(120,80,255,0)");
      g.fillStyle = grd;
      g.fillRect(0, 0, 128, 128);
      return new THREE.CanvasTexture(c);
    })();
    this.hit = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: false }));
    this.hit.visible = false;
    this.hit.renderOrder = 10;
    this.streak = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineBasicMaterial({ color: 0xc8b8ff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    this.streak.frustumCulled = false;
    this.streak.visible = false;
    // radio link to the ground station in contact
    this.beam = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineDashedMaterial({ color: 0x5af0aa, transparent: true, opacity: 0.7, dashSize: 0.01, gapSize: 0.006, depthWrite: false }));
    this.beam.frustumCulled = false;
    this.scene.add(this.hit, this.streak, this.beam);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.rotateSpeed = 0.55;
    this.controls.zoomSpeed = 0.9;
    this.controls.enablePan = false;

    this.post = new Post(this.renderer, this.scene, this.camera);
    this.update(start, 0);
    this.setMode("track");

    loadCatalog().then(({ entries, source }) => {
      this.catalog = new CatalogLayer(entries);
      this.catalogSource = source;
      this.catalog.updateAll(start);
      this.scene.add(this.catalog.points);
      this.layers.groups.catalog = this.catalog.points;
      this.onCatalog?.(this.catalog);
    }).catch(() => { this.catalogSource = "unavailable"; });
  }

  onCatalog?: (c: CatalogLayer) => void;

  /** Starting point on the orbit: on the day side, heading towards the sub-solar point. */
  static sunlitStart(start: Date): number {
    const probe = new SunSyncOrbit(500, 22.5, start, 0);
    const sun = sunDirection(start);
    const p = new THREE.Vector3();
    let best = 0, bestDot = -2;
    for (let k = 0; k < 360; k++) {
      const u = (k / 360) * Math.PI * 2;
      new SunSyncOrbit(500, 22.5, start, u).state(start, p);
      const d = p.normalize().dot(sun);
      if (d > bestDot) { bestDot = d; best = u; }
    }
    void probe;
    return best - 0.55; // about 9 minutes before the most sunlit point
  }

  setMode(m: CameraMode): void {
    this.mode = m;
    this.sat.object.scale.setScalar(SAT_SCALE[m]);
    this.controls.enabled = m === "earth" || m === "track";
    this.camera.fov = m === "chase" ? 52 : m === "cinematic" ? 34 : 40;
    this.camera.updateProjectionMatrix();
    if (m === "earth") {
      this.controls.target.set(0, 0, 0);
      this.controls.minDistance = 1.06;
      this.controls.maxDistance = 25;
      // look at the satellite's side of the Earth, from a little sunward
      const dir = this.satPos.clone().normalize().lerp(this.sun, 0.35).normalize();
      this.camera.position.copy(dir.multiplyScalar(3.6));
      this.camera.up.set(0, 1, 0);
    } else if (m === "track") {
      this.controls.target.copy(this.satPos);
      this.controls.minDistance = 0.025;
      this.controls.maxDistance = 3;
      const out = this.satPos.clone().normalize();
      const side = new THREE.Vector3().crossVectors(out, this.satVel).normalize();
      // start on the Sun side so the solar cells face the camera, Earth below
      const dir = this.sun.clone().multiplyScalar(0.55).addScaledVector(side, 0.45).addScaledVector(this.satVel, -0.35).addScaledVector(out, 0.25).normalize();
      this.camera.position.copy(this.satPos).addScaledVector(dir, 0.115);
      this.camera.up.copy(out);
    }
    this.lastSat.copy(this.satPos);
    this.controls.update();
  }

  resize(w: number, h: number): void {
    const pr = Math.min(window.devicePixelRatio, 2);
    this.renderer.setSize(w, h, false);
    this.post.setSize(w, h, pr);
    setLineResolution(w * pr, h * pr);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Advance the world to `date`; dt is real seconds since the last frame. */
  update(date: Date, dt: number): void {
    sunDirection(date, this.sun);
    this.earth.setSun(this.sun);
    this.earth.spin.rotation.y = gmst(date);
    this.earth.setCloudDrift((date.getTime() / 86400000) * 0.02);

    this.orbit.state(date, this.satPos, this.satVel);
    const lit = sunlight(this.satPos, this.sun);
    const s = this.state;
    s.sunlit = lit;
    const sp = subPoint(this.satPos, date);
    s.lat = sp.lat; s.lon = sp.lon; s.altKm = sp.altKm;
    s.speedKms = Math.sqrt(MU / this.orbit.aKm);
    s.phase = this.orbit.phase(date);
    const metS = (date.getTime() - this.orbitEpoch) / 1000;
    s.orbitNumber = 1 + Math.floor(metS / this.orbit.periodS);
    const nrm = new THREE.Vector3().crossVectors(this.satPos, this.satVel).normalize();
    s.betaDeg = (Math.asin(THREE.MathUtils.clamp(nrm.dot(this.sun), -1, 1)) * 180) / Math.PI;

    // attitude: camera (+Z) at nadir, wings (+X) along the orbit normal, Sun-tracking wings
    const z = this.satPos.clone().negate().normalize();
    const y = new THREE.Vector3().crossVectors(z, nrm).normalize();
    this.sat.object.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(nrm, y, z));
    this.fxTime += dt;
    const fx = this.fx;
    if (fx.attErrDeg || fx.jitterDeg) {
      const j = fx.jitterDeg;
      const ang = THREE.MathUtils.degToRad(fx.attErrDeg + (Math.random() - 0.5) * j);
      // the error axis wanders a little so large errors look like a tumble, not a fixed tilt
      const axis = this.fxAxis.clone().applyAxisAngle(new THREE.Vector3(0, 0, 1), fx.attErrDeg * 0.004).normalize();
      this.sat.object.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(axis, ang));
    }
    this.sat.object.position.copy(this.satPos);
    this.sat.trackSun(this.sun);
    this.sat.setFx(fx.wingDamage, fx.heat, this.fxTime);
    this.post.setGlare(fx.glare);
    this.hit.visible = fx.flash > 0.01;
    this.streak.visible = fx.flash > 0.01;
    if (this.hit.visible) {
      const sc = SAT_SCALE[this.mode] * 6 * (0.4 + fx.flash);
      this.hit.position.copy(this.satPos);
      this.hit.scale.setScalar(sc);
      (this.hit.material as THREE.SpriteMaterial).opacity = fx.flash;
      if (fx.flash > 0.97) {
        const dir = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();
        this.streak.geometry.setFromPoints([this.satPos.clone().addScaledVector(dir, -0.4), this.satPos.clone().addScaledVector(dir, 0.4)]);
      }
      (this.streak.material as THREE.LineBasicMaterial).opacity = fx.flash;
    }
    this.sat.setSunlight(lit);
    this.scene.environmentIntensity = 0.03 + 0.42 * lit;
    this.sunLight.position.copy(this.satPos).addScaledVector(this.sun, 5);
    this.sunLight.target.position.copy(this.satPos);
    this.sunLight.intensity = 2.4 * lit;
    this.earthShine.position.set(0, 0, 0);
    this.earthShine.target.position.copy(this.satPos);
    this.earthShine.intensity = 0.05 + 0.3 * lit;

    // Sun flare far away along the Sun direction, hidden when the Earth is in the way
    this.flare.position.copy(this.camera.position).addScaledVector(this.sun, 300);
    this.flare.visible = !this.rayHitsEarth(this.camera.position, this.sun);

    // ground stations in contact
    s.contacts = [];
    for (let i = 0; i < STATIONS.length; i++) {
      const g = this.layers.stationScene(i);
      const el = elevationDeg(g, this.satPos);
      if (el >= MIN_ELEVATION_DEG) {
        s.contacts.push({ index: i, id: STATIONS[i].id, name: STATIONS[i].name, elevation: el, rangeKm: g.distanceTo(this.satPos) * RE_KM });
      }
    }
    s.bestContact = s.contacts.sort((a, b) => b.elevation - a.elevation)[0] ?? null;
    if (s.bestContact) {
      const g = this.layers.stationScene(s.bestContact.index);
      this.beam.geometry.setFromPoints([this.satPos, g]);
      this.beam.computeLineDistances();
      const m = this.beam.material as THREE.LineDashedMaterial;
      const lost = this.fx.link === "lost";
      m.color.set(lost ? 0xff5d5d : 0x5af0aa);
      m.opacity = lost ? (Math.random() < 0.5 ? 0.1 : 0.5) : 0.75;
      this.beam.visible = true;
    } else this.beam.visible = false;

    // next shadow boundary (searched every few frames of sim time)
    if (Math.abs(date.getTime() - this.eventsAt) > 15000) {
      this.eventsAt = date.getTime();
      s.minutesToShadow = this.minutesToBoundary(date, lit > 0.5);
    }

    this.layers.update(date, this.satPos, this.sun);
    this.catalog?.update(date);
    this.updateCamera(dt);
  }

  private orbitEpoch = Date.now();
  setMissionStart(d: Date): void { this.orbitEpoch = d.getTime(); }

  private minutesToBoundary(date: Date, sunlitNow: boolean): number {
    const p = new THREE.Vector3();
    for (let k = 1; k <= 400; k++) {
      const d = new Date(date.getTime() + k * 20000);
      this.orbit.state(d, p);
      if ((sunlight(p, sunDirection(d)) > 0.5) !== sunlitNow) return (k * 20) / 60;
    }
    return 0;
  }

  private rayHitsEarth(o: THREE.Vector3, d: THREE.Vector3): boolean {
    const b = o.dot(d), c = o.lengthSq() - 1.0;
    const h = b * b - c;
    return h > 0 && -b - Math.sqrt(h) > 0;
  }

  private updateCamera(dt: number): void {
    const out = this.satPos.clone().normalize();
    if (this.mode === "track") {
      // keep the same offset from the satellite while it moves; the mouse orbits around it
      const delta = this.satPos.clone().sub(this.lastSat);
      this.camera.position.add(delta);
      this.controls.target.copy(this.satPos);
      this.camera.up.lerp(out, 0.05);
      this.controls.update();
    } else if (this.mode === "earth") {
      this.controls.update();
    } else if (this.mode === "cinematic") {
      // a slow crane move around the satellite, Earth filling the lower frame
      this.cineT += dt;
      const side = new THREE.Vector3().crossVectors(out, this.satVel).normalize();
      const a = this.cineT * 0.09;
      const want = this.satPos.clone()
        .addScaledVector(this.satVel, Math.cos(a) * 0.1)
        .addScaledVector(side, Math.sin(a) * 0.1)
        .addScaledVector(out, 0.03 + 0.014 * Math.sin(a * 0.7));
      // rigidly attached to the satellite (a lagging camera falls behind at high time warp)
      this.camera.position.copy(want);
      this.camera.up.copy(out);
      this.camera.lookAt(this.satPos.clone().addScaledVector(out, -0.012));
    } else {
      const want = this.satPos.clone().addScaledVector(out, 0.065).addScaledVector(this.satVel, -0.105)
        .addScaledVector(new THREE.Vector3().crossVectors(out, this.satVel).normalize(), 0.012);
      this.chasePos.copy(want);
      this.camera.position.copy(this.chasePos);
      this.camera.up.copy(out);
      const pitch = THREE.MathUtils.degToRad(34);
      this.camera.lookAt(this.chasePos.clone().addScaledVector(this.satVel, Math.cos(pitch)).addScaledVector(out, -Math.sin(pitch)));
    }
    this.lastSat.copy(this.satPos);
  }

  render(time: number): void {
    this.post.render(time);
  }

  /** Screen position of a world point, or null if off screen or behind the Earth. */
  project(p: THREE.Vector3, w: number, h: number): { x: number; y: number } | null {
    const cam = this.camera.position;
    const d = p.clone().sub(cam);
    const len = d.length();
    d.normalize();
    const b = cam.dot(d), c = cam.lengthSq() - 1;
    const disc = b * b - c;
    if (disc > 0) {
      const t = -b - Math.sqrt(disc);
      if (t > 0 && t < len - 1e-4) return null;
    }
    const v = p.clone().project(this.camera);
    if (v.z > 1 || Math.abs(v.x) > 1.05 || Math.abs(v.y) > 1.05) return null;
    return { x: (v.x * 0.5 + 0.5) * w, y: (-v.y * 0.5 + 0.5) * h };
  }

  get satelliteScenePosition(): THREE.Vector3 {
    return this.satPos;
  }
}
