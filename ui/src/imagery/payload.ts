// The imaging payload and its data path, end to end:
//   capture (nadir scene under the satellite) -> on-board storage -> downlink queue ->
//   X-band transfer during a ground-station pass (progressive, per-packet) -> ground archive.
// Pixels are real: Sentinel-2 cloudless (EOX) by day, VIIRS Black Marble at night, rendered at
// the satellite's actual sub-point and swath, then passed through a simple sensor model
// (illumination from the real Sun elevation, atmospheric haze, read noise).
import { drawViewComplete, metersPerPixel, type Source } from "./tiles";
import { describePlace, type LandMask } from "./geo";

export const SWATH_KM = 24;
export const SCENE_PX = 1024;

export type SceneState = "processing" | "stored" | "downlinking" | "received" | "failed";

export interface Scene {
  id: string;
  seq: number;
  t: Date;
  orbit: number;
  lat: number; lon: number;
  place: string;
  sunElev: number;
  night: boolean;
  src: Source;
  gsdM: number;
  swathKm: number;
  zoom: number;
  sizeMB: number;
  crc: string;
  reason: string;
  state: SceneState;
  progress: number;        // 0..1 downlinked
  station?: string;
  packets: number;
  packetErrors: number;
  canvas: HTMLCanvasElement; // full-resolution product (on board)
  thumb: string;           // data URL, once received
  receivedAt?: Date;
}

export interface LinkState {
  active: boolean;
  station: string;
  elevation: number;
  rangeKm: number;
  rateMbps: number;
  ebn0: number;
  ber: number;
  scene: Scene | null;
}

const crc32Table = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(data: Uint8ClampedArray): string {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 7) c = crc32Table[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return ((c ^ 0xffffffff) >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

/** Sensor model applied to the rendered scene: illumination, haze, noise, slight vignetting. */
function sensor(ctx: CanvasRenderingContext2D, sunElev: number, night: boolean): Uint8ClampedArray {
  const { width: w, height: h } = ctx.canvas;
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const illum = night ? 1 : Math.max(0.25, Math.min(1.08, Math.sin(Math.max(4, sunElev) * Math.PI / 180) * 1.35));
  const haze = night ? 0 : 10 + (1 - illum) * 18;
  const cx = w / 2, cy = h / 2, rr = cx * cx + cy * cy;
  let seed = 1234567;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const n = ((seed >> 8) % 7) - 3;
      const vig = 1 - 0.12 * (((x - cx) ** 2 + (y - cy) ** 2) / rr);
      d[i] = d[i] * illum * vig + haze * 0.8 + n;
      d[i + 1] = d[i + 1] * illum * vig + haze * 0.95 + n;
      d[i + 2] = d[i + 2] * illum * vig + haze * 1.25 + n;
    }
  }
  ctx.putImageData(img, 0, 0);
  return d;
}

export class Payload {
  scenes: Scene[] = [];
  capacityMB = 16000;
  seq = 0;
  link: LinkState = { active: false, station: "", elevation: 0, rangeKm: 0, rateMbps: 0, ebn0: 0, ber: 0, scene: null };
  totalDownMB = 0;
  onChange?: () => void;
  onEvent?: (text: string, level: "info" | "warn" | "good") => void;
  private busy = false;

  constructor(private land: LandMask) {}

  get storedMB(): number {
    return this.scenes.filter((s) => s.state !== "received" && s.state !== "failed").reduce((a, s) => a + s.sizeMB * (1 - s.progress), 0);
  }
  get queue(): Scene[] {
    return this.scenes.filter((s) => s.state === "stored" || s.state === "downlinking").sort((a, b) => a.seq - b.seq);
  }
  get received(): Scene[] {
    return this.scenes.filter((s) => s.state === "received").sort((a, b) => b.seq - a.seq);
  }
  get processing(): boolean { return this.busy; }

  isLand(lat: number, lon: number): boolean { return this.land.isLand(lat, lon); }

  /** Take a picture at the sub-satellite point. Returns false if the camera is busy. */
  capture(o: { t: Date; orbit: number; lat: number; lon: number; sunElev: number; reason: string }): Scene | null {
    if (this.busy) return null;
    this.busy = true;
    const night = o.sunElev < -4;
    const src: Source = night ? "night" : "s2";
    // zoom so that SCENE_PX covers the swath; night product is coarser (VIIRS 500 m)
    const wantMpp = (SWATH_KM * 1000) / SCENE_PX;
    let zoom = Math.log2((156543.03392 * Math.cos((o.lat * Math.PI) / 180)) / wantMpp);
    if (night) zoom = Math.min(zoom, 8.6);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SCENE_PX;
    const seq = ++this.seq;
    const t = o.t;
    const stamp = t.toISOString().replace(/[-:]/g, "").slice(0, 15);
    const s: Scene = {
      id: `ECL1_${night ? "NTL" : "MSI"}_L1C_${stamp}_O${String(o.orbit).padStart(4, "0")}_S${String(seq).padStart(4, "0")}`,
      seq, t, orbit: o.orbit, lat: o.lat, lon: o.lon,
      place: describePlace(o.lat, o.lon).label,
      sunElev: o.sunElev, night, src,
      gsdM: night ? Math.max(500, metersPerPixel(o.lat, zoom)) : 10,
      swathKm: (metersPerPixel(o.lat, zoom) * SCENE_PX) / 1000,
      zoom,
      sizeMB: night ? 38 + Math.random() * 6 : 132 + Math.random() * 24,
      crc: "--------", reason: o.reason, state: "processing", progress: 0, packets: 0, packetErrors: 0,
      canvas, thumb: "",
    };
    this.scenes.push(s);
    this.onEvent?.(`imaging ${s.place} (${o.reason})`, "info");
    this.onChange?.();
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    drawViewComplete(ctx, { src, lat: o.lat, lon: o.lon, zoom, fallback: true })
      .then(() => {
        s.crc = crc32(sensor(ctx, o.sunElev, night));
        s.state = "stored";
        this.onEvent?.(`scene S${String(seq).padStart(4, "0")} stored, ${s.sizeMB.toFixed(0)} MB, CRC ${s.crc}`, "info");
      })
      .catch(() => { s.state = "failed"; this.onEvent?.("scene processing failed (imagery source unreachable)", "warn"); })
      .finally(() => { this.busy = false; this.onChange?.(); });
    return s;
  }

  /**
   * Advance the downlink by dtS simulated seconds. `contact` is the best ground station in view,
   * with elevation (deg) and slant range (km); null when no station sees the satellite.
   */
  step(t: Date, dtS: number, contact: { name: string; elevation: number; rangeKm: number } | null, allowed: boolean): void {
    const L = this.link;
    if (!contact || !allowed) {
      if (L.active && L.scene) { L.scene.state = "stored"; this.onChange?.(); }
      L.active = false; L.scene = null; L.rateMbps = 0;
      if (contact) { L.station = contact.name; L.elevation = contact.elevation; L.rangeKm = contact.rangeKm; }
      return;
    }
    // X-band link budget, simplified: Eb/N0 falls with range squared; adaptive coding picks the rate
    const ebn0 = 4.2 + 20 * Math.log10(2900 / Math.max(500, contact.rangeKm)) + 3.5;
    const rate = ebn0 > 9 ? 150 : ebn0 > 7 ? 100 : ebn0 > 5.5 ? 50 : 25;
    L.active = true; L.station = contact.name; L.elevation = contact.elevation; L.rangeKm = contact.rangeKm;
    L.ebn0 = ebn0; L.rateMbps = rate;
    L.ber = Math.max(1e-12, 0.5 * Math.exp(-Math.pow(10, ebn0 / 10)));
    let budgetMB = (rate / 8) * dtS;
    while (budgetMB > 0) {
      const s = this.queue[0];
      if (!s) { L.scene = null; break; }
      if (s.state !== "downlinking") { s.state = "downlinking"; s.station = contact.name; this.onEvent?.(`downlink S${String(s.seq).padStart(4, "0")} to ${contact.name} @ ${rate} Mbit/s`, "info"); }
      L.scene = s;
      const left = s.sizeMB * (1 - s.progress);
      const take = Math.min(left, budgetMB);
      s.progress += take / s.sizeMB;
      s.packets = Math.floor((s.progress * s.sizeMB * 1e6) / 1100);
      s.packetErrors = Math.floor(s.packets * Math.min(0.002, L.ber * 8800 * 40));
      budgetMB -= take;
      this.totalDownMB += take;
      if (s.progress >= 0.9999) {
        s.progress = 1;
        s.state = "received";
        s.receivedAt = t;
        s.thumb = thumbOf(s.canvas);
        this.onEvent?.(`S${String(s.seq).padStart(4, "0")} received at ${contact.name}, CRC ${s.crc} OK`, "good");
        this.onChange?.();
      }
    }
    // keep memory bounded: drop the oldest received full-resolution products past 60
    const rec = this.received;
    if (rec.length > 60) this.scenes = this.scenes.filter((s) => s !== rec[rec.length - 1]);
  }
}

export function markReceived(s: Scene, station: string, at: Date): void {
  s.state = "received"; s.progress = 1; s.station = station; s.receivedAt = at;
  s.packets = Math.floor((s.sizeMB * 1e6) / 1100);
  s.packetErrors = Math.floor(s.packets * 0.0004);
  s.thumb = thumbOf(s.canvas);
}

function thumbOf(c: HTMLCanvasElement): string {
  const t = document.createElement("canvas");
  t.width = t.height = 192;
  t.getContext("2d")!.drawImage(c, 0, 0, 192, 192);
  return t.toDataURL("image/jpeg", 0.82);
}
