// The 3D world: Earth, Sun, stars, the satellite on its orbit, the shadow it flies through,
// and the link to the ground station. Units: Earth radii. The Sun is a fixed world direction.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { createEarth, type Earth } from "./earth";
import { createSatellite, type Satellite } from "./satellite";

export const EARTH_RADIUS_KM = 6371;
export const ALTITUDE_KM = 500;
const R_ORBIT = 1 + ALTITUDE_KM / EARTH_RADIUS_KM;
// not to scale: a 1 m satellite would be invisible. Bigger in the orbit view than up close.
const SAT_SCALE = { orbit: 0.02, chase: 0.011 };
const STATION = { name: "Svalbard", lat: 78.23, lon: 15.39 };

export type View = "orbit" | "chase";

export interface WorldState {
  inShadow: boolean;
  phase: number;          // 0..1 around the orbit
  stationVisible: boolean;
  minutesToSun: number;   // while in shadow
  minutesToShadow: number;
}

function starfield(): THREE.Group {
  const g = new THREE.Group();
  const rnd = (() => { let s = 12345; return () => ((s = (s * 16807) % 2147483647) / 2147483647); })();
  for (const [count, size] of [[7000, 1.3], [450, 2.4]] as const) {
    const pos = new Float32Array(count * 3), col = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const u = rnd() * 2 - 1, t = rnd() * Math.PI * 2, r = Math.sqrt(1 - u * u);
      pos.set([r * Math.cos(t) * 90, u * 90, r * Math.sin(t) * 90], i * 3);
      const warm = rnd();
      const b = 0.35 + rnd() * 0.65;
      col.set([b * (0.85 + warm * 0.15), b * 0.9, b * (1.0 - warm * 0.25)], i * 3);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    g.add(new THREE.Points(geo, new THREE.PointsMaterial({ size, sizeAttenuation: false, vertexColors: true, depthWrite: false })));
  }
  return g;
}

function sunGlare(): THREE.Sprite {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d")!;
  const grad = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.08, "rgba(255,250,235,1)");
  grad.addColorStop(0.2, "rgba(255,220,170,0.35)");
  grad.addColorStop(0.5, "rgba(255,190,120,0.08)");
  grad.addColorStop(1, "rgba(255,180,100,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, blending: THREE.AdditiveBlending, depthWrite: false, color: new THREE.Color(4, 3.8, 3.4) }));
  s.scale.setScalar(16);
  return s;
}

export class World {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly state: WorldState = { inShadow: false, phase: 0, stationVisible: false, minutesToSun: 0, minutesToShadow: 0 };
  /** Minutes of mission time per real second. */
  timeScale = 1.6;
  orbitPeriodMin = 94.6;

  private composer: EffectComposer;
  private controls: OrbitControls;
  private earth: Earth;
  private sat: Satellite;
  private sunDir = new THREE.Vector3(1, 0.1, 0.22).normalize();
  private sunLight: THREE.DirectionalLight;
  private earthShine: THREE.DirectionalLight;
  private e1 = new THREE.Vector3();
  private e2 = new THREE.Vector3();
  private normal = new THREE.Vector3();
  private orbitLine: THREE.Line;
  private stationMarker: THREE.Mesh;
  private stationRing: THREE.Mesh;
  private link: THREE.Line;
  private view: View = "orbit";
  private missionMin = 0;
  private chasePos = new THREE.Vector3();
  private chaseLook = new THREE.Vector3();
  private chaseInit = false;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;

    this.camera = new THREE.PerspectiveCamera(38, 1, 0.002, 300);
    this.scene.background = new THREE.Color(0x000000);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    this.scene.add(starfield());
    const glare = sunGlare();
    glare.position.copy(this.sunDir).multiplyScalar(80);
    this.scene.add(glare);

    this.sunLight = new THREE.DirectionalLight(0xfff4e6, 3.2);
    this.scene.add(this.sunLight, this.sunLight.target);
    this.earthShine = new THREE.DirectionalLight(0x6f9cff, 0.35);
    this.scene.add(this.earthShine, this.earthShine.target);
    this.scene.add(new THREE.AmbientLight(0x223355, 0.05));

    this.earth = createEarth();
    this.earth.setSun(this.sunDir);
    this.earth.spin.rotation.y = -1.9;
    this.scene.add(this.earth.root);

    // Orbit: polar (like a sun-synchronous imaging orbit), 22° between the orbit plane and the Sun,
    // so the satellite spends about a third of each orbit in Earth's shadow.
    const up = new THREE.Vector3(0, 1, 0);
    const p = new THREE.Vector3().crossVectors(this.sunDir, up).normalize();
    const beta = THREE.MathUtils.degToRad(22);
    this.normal.copy(this.sunDir).multiplyScalar(Math.sin(beta)).addScaledVector(p, Math.cos(beta)).normalize();
    this.e1.copy(up).addScaledVector(this.normal, -up.dot(this.normal)).normalize();
    this.e2.crossVectors(this.normal, this.e1).normalize();

    this.orbitLine = this.makeOrbitLine();
    this.scene.add(this.orbitLine);

    this.sat = createSatellite();
    this.sat.object.scale.setScalar(SAT_SCALE.orbit);
    this.scene.add(this.sat.object);

    // ground station on the spinning Earth
    this.stationMarker = new THREE.Mesh(new THREE.SphereGeometry(0.008, 16, 12), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.4, 2.2, 1.2) }));
    this.stationMarker.position.copy(this.earth.surfacePoint(STATION.lat, STATION.lon, 0.004));
    this.earth.spin.add(this.stationMarker);
    this.stationRing = new THREE.Mesh(new THREE.RingGeometry(0.014, 0.018, 48), new THREE.MeshBasicMaterial({ color: 0x5dffb0, transparent: true, side: THREE.DoubleSide, depthWrite: false }));
    this.stationRing.position.copy(this.stationMarker.position);
    this.stationRing.lookAt(this.stationMarker.position.clone().multiplyScalar(2));
    this.earth.spin.add(this.stationRing);
    this.link = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineDashedMaterial({ color: 0x5dffb0, dashSize: 0.012, gapSize: 0.008, transparent: true, opacity: 0.9 }));
    this.scene.add(this.link);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.minDistance = 1.25;
    this.controls.maxDistance = 9;
    this.controls.enablePan = false;
    const start = this.sunDir.clone().applyAxisAngle(up, THREE.MathUtils.degToRad(-62)).multiplyScalar(4.4);
    start.y += 1.0;
    this.camera.position.copy(start);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.composer.addPass(new UnrealBloomPass(new THREE.Vector2(512, 512), 0.45, 0.55, 0.9));
    this.composer.addPass(new OutputPass());
  }

  private satPosition(phase: number, out = new THREE.Vector3()): THREE.Vector3 {
    const a = phase * Math.PI * 2;
    return out.copy(this.e1).multiplyScalar(Math.cos(a) * R_ORBIT).addScaledVector(this.e2, Math.sin(a) * R_ORBIT);
  }

  private inShadow(p: THREE.Vector3): boolean {
    const along = p.dot(this.sunDir);
    if (along > 0) return false;
    return p.clone().addScaledVector(this.sunDir, -along).length() < 1;
  }

  private makeOrbitLine(): THREE.Line {
    const n = 720, pts: THREE.Vector3[] = [], col: number[] = [];
    const lit = new THREE.Color(0.3, 0.9, 1.3), dark = new THREE.Color(1.4, 0.55, 0.2);
    for (let i = 0; i <= n; i++) {
      const p = this.satPosition(i / n);
      pts.push(p);
      const c = this.inShadow(p) ? dark : lit;
      col.push(c.r, c.g, c.b);
    }
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    geo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    return new THREE.Line(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.75 }));
  }

  setView(v: View): void {
    this.view = v;
    this.controls.enabled = v === "orbit";
    this.chaseInit = false;
    this.sat.object.scale.setScalar(SAT_SCALE[v]);
    this.camera.fov = v === "chase" ? 50 : 38;
    this.camera.updateProjectionMatrix();
    if (v === "orbit") {
      this.camera.up.set(0, 1, 0);
      const d = this.camera.position.length();
      if (d < 2) this.camera.position.setLength(3.4);
    }
  }

  resize(w: number, h: number): void {
    this.renderer.setSize(w, h, false);
    this.composer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Where the satellite is on screen (pixels), or null when behind the Earth or off screen. */
  satelliteOnScreen(w: number, h: number): { x: number; y: number } | null {
    const p = this.sat.object.position.clone();
    // hidden behind the planet?
    const cam = this.camera.position;
    const d = p.clone().sub(cam);
    const len = d.length();
    d.normalize();
    const b = cam.dot(d), c = cam.lengthSq() - 1;
    const disc = b * b - c;
    if (disc > 0 && -b - Math.sqrt(disc) < len && -b - Math.sqrt(disc) > 0) return null;
    p.project(this.camera);
    if (p.z > 1 || Math.abs(p.x) > 1 || Math.abs(p.y) > 1) return null;
    return { x: (p.x * 0.5 + 0.5) * w, y: (-p.y * 0.5 + 0.5) * h };
  }

  get currentView(): View {
    return this.view;
  }

  /** Jump to a mission time (minutes). */
  setMissionTime(min: number): void {
    this.missionMin = min;
  }

  get missionMinutes(): number {
    return this.missionMin;
  }

  update(dtSec: number): void {
    this.missionMin += dtSec * this.timeScale;
    const phase = (this.missionMin / this.orbitPeriodMin) % 1;
    this.state.phase = phase;
    // Earth turns once per sidereal day
    this.earth.spin.rotation.y = -1.9 + (this.missionMin / 1436) * Math.PI * 2;
    this.earth.clouds.rotation.y = (this.missionMin / 1436) * Math.PI * 0.4;

    const pos = this.satPosition(phase);
    const vel = this.satPosition(phase + 0.001).sub(pos).normalize();
    const shadow = this.inShadow(pos);
    this.state.inShadow = shadow;
    this.state.minutesToSun = shadow ? this.minutesUntil(phase, false) : 0;
    this.state.minutesToShadow = shadow ? 0 : this.minutesUntil(phase, true);

    // attitude: camera (+Z) at Earth, wings (+X) along the orbit normal
    const z = pos.clone().negate().normalize();
    const x = this.normal.clone();
    const y = new THREE.Vector3().crossVectors(z, x).normalize();
    this.sat.object.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
    this.sat.object.position.copy(pos);
    this.sat.trackSun(this.sunDir);
    this.sat.setSunlight(shadow ? 0 : 1);
    this.scene.environmentIntensity = shadow ? 0.03 : 0.45;

    this.sunLight.position.copy(pos).addScaledVector(this.sunDir, 5);
    this.sunLight.target.position.copy(pos);
    this.sunLight.intensity = shadow ? 0 : 2.3;
    this.earthShine.position.set(0, 0, 0);
    this.earthShine.target.position.copy(pos);
    this.earthShine.intensity = shadow ? 0.06 : 0.35;

    // ground-station link when the satellite is above the station's horizon
    const st = this.stationMarker.getWorldPosition(new THREE.Vector3());
    const visible = pos.clone().sub(st).dot(st.clone().normalize()) > 0.02;
    this.state.stationVisible = visible;
    this.link.visible = visible;
    if (visible) {
      this.link.geometry.setFromPoints([st, pos]);
      this.link.computeLineDistances();
    }
    const pulse = (performance.now() / 1400) % 1;
    this.stationRing.scale.setScalar(1 + pulse * 2.5);
    (this.stationRing.material as THREE.MeshBasicMaterial).opacity = 0.8 * (1 - pulse);

    if (this.view === "chase") {
      // above and behind, pitched down so the horizon sits in the upper part of the frame
      const out = pos.clone().normalize();
      const want = pos.clone().addScaledVector(out, 0.065).addScaledVector(vel, -0.105).addScaledVector(this.normal, 0.012);
      const pitch = THREE.MathUtils.degToRad(34);
      const look = want.clone().addScaledVector(vel, Math.cos(pitch)).addScaledVector(out, -Math.sin(pitch));
      if (!this.chaseInit) { this.chasePos.copy(want); this.chaseLook.copy(look); this.chaseInit = true; }
      this.chasePos.lerp(want, 0.15);
      this.chaseLook.lerp(look, 0.15);
      this.camera.position.copy(this.chasePos);
      this.camera.up.copy(out);
      this.camera.lookAt(this.chaseLook);
    } else {
      this.controls.update();
    }
    this.composer.render();
  }

  private minutesUntil(phase: number, wantShadow: boolean): number {
    for (let i = 1; i <= 2000; i++) {
      const p = phase + i / 2000;
      if (this.inShadow(this.satPosition(p)) === wantShadow) return (i / 2000) * this.orbitPeriodMin;
    }
    return 0;
  }
}
