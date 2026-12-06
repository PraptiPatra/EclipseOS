// Every active satellite in orbit, from CelesTrak's public catalogue, propagated with SGP4
// (satellite.js) at the simulation time. Fetched live when the browser can reach CelesTrak,
// otherwise from the snapshot in public/data/active.tle.
import * as THREE from "three";
import { propagate, twoline2satrec, type SatRec } from "satellite.js";
import { eciToScene, RE_KM } from "../astro";

export interface CatalogEntry { name: string; rec: SatRec; group: Group }
type Group = "station" | "starlink" | "oneweb" | "nav" | "other";

const COLORS: Record<Group, THREE.Color> = {
  station: new THREE.Color(1.6, 1.25, 0.6),
  starlink: new THREE.Color(0.30, 0.34, 0.40),
  oneweb: new THREE.Color(0.30, 0.42, 0.55),
  nav: new THREE.Color(0.55, 1.2, 0.85),
  other: new THREE.Color(0.62, 0.70, 0.82),
};

function groupOf(name: string): Group {
  const n = name.toUpperCase();
  if (n.startsWith("ISS") || n.includes("TIANGONG") || n.startsWith("CSS")) return "station";
  if (n.startsWith("STARLINK")) return "starlink";
  if (n.startsWith("ONEWEB")) return "oneweb";
  if (/NAVSTAR|GPS|GALILEO|GLONASS|BEIDOU|QZS|IRNSS/.test(n)) return "nav";
  return "other";
}

function parse(text: string): CatalogEntry[] {
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
  const out: CatalogEntry[] = [];
  for (let i = 0; i + 2 < lines.length + 1; i += 3) {
    const [name, l1, l2] = [lines[i], lines[i + 1], lines[i + 2]];
    if (!l1?.startsWith("1 ") || !l2?.startsWith("2 ")) continue;
    try {
      out.push({ name: name.trim(), rec: twoline2satrec(l1, l2), group: groupOf(name) });
    } catch { /* malformed element set */ }
  }
  return out;
}

export async function loadCatalog(): Promise<{ entries: CatalogEntry[]; source: string }> {
  // CelesTrak does not send CORS headers, so browsers load the snapshot; the backend refreshes it.
  const r = await fetch(`${import.meta.env.BASE_URL}data/active.tle`);
  const mod = r.headers.get("last-modified");
  return { entries: parse(await r.text()), source: `CelesTrak snapshot${mod ? " " + new Date(mod).toISOString().slice(0, 10) : ""}` };
}

export class CatalogLayer {
  readonly points: THREE.Points;
  readonly entries: CatalogEntry[];
  private pos: Float32Array;
  private cursor = 0;
  private tmp = new THREE.Vector3();
  constructor(entries: CatalogEntry[]) {
    this.entries = entries;
    const n = entries.length;
    this.pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    entries.forEach((e, i) => col.set([COLORS[e.group].r, COLORS[e.group].g, COLORS[e.group].b], i * 3));
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(this.pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    const sprite = (() => {
      const c = document.createElement("canvas");
      c.width = c.height = 64;
      const g = c.getContext("2d")!;
      const grd = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      grd.addColorStop(0, "rgba(255,255,255,1)");
      grd.addColorStop(0.3, "rgba(255,255,255,0.8)");
      grd.addColorStop(1, "rgba(255,255,255,0)");
      g.fillStyle = grd;
      g.fillRect(0, 0, 64, 64);
      return new THREE.CanvasTexture(c);
    })();
    this.points = new THREE.Points(geo, new THREE.PointsMaterial({
      size: 2.2, sizeAttenuation: false, vertexColors: true, map: sprite, transparent: true,
      depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.7,
    }));
    this.points.frustumCulled = false;
    this.points.renderOrder = 3;
  }

  /** Propagate everything at `date` (call once before showing). */
  updateAll(date: Date): void {
    this.update(date, this.entries.length);
  }

  /** Propagate the next `budget` satellites (round-robin keeps the frame time low). */
  update(date: Date, budget = 1800): void {
    const n = this.entries.length;
    for (let k = 0; k < Math.min(budget, n); k++) {
      const i = this.cursor;
      this.cursor = (this.cursor + 1) % n;
      const pv = propagate(this.entries[i].rec, date);
      const p = pv?.position;
      if (!p || typeof p === "boolean") { this.pos.set([0, 0, 0], i * 3); continue; }
      eciToScene(p.x / RE_KM, p.y / RE_KM, p.z / RE_KM, this.tmp);
      this.pos[i * 3] = this.tmp.x;
      this.pos[i * 3 + 1] = this.tmp.y;
      this.pos[i * 3 + 2] = this.tmp.z;
    }
    (this.points.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
  }

  countBy(): Record<Group, number> {
    const c = { station: 0, starlink: 0, oneweb: 0, nav: 0, other: 0 } as Record<Group, number>;
    for (const e of this.entries) c[e.group]++;
    return c;
  }

  find(prefix: string): number {
    return this.entries.findIndex((e) => e.name.toUpperCase().startsWith(prefix));
  }

  position(i: number, out = new THREE.Vector3()): THREE.Vector3 {
    return out.set(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]);
  }
}
