// Live payload feed: what the imager is looking at right now, straight down from the satellite,
// with the ground track pointing up. Real imagery, at the real sub-point; day pixels are lit by
// the real Sun elevation, and the view crosses into city lights over the night side.
import { drawView, metersPerPixel, type Source } from "./tiles";

export interface FeedInput {
  lat: number; lon: number;
  heading: number;      // ground-track heading, radians clockwise from north
  sunElev: number;      // degrees, at the sub-point
  speed: number;        // sim seconds per real second
  imaging: boolean;     // payload is recording
  t: Date;
  altKm: number;
  noise?: number;       // 0..1 sensor/driver failure: static
}

export class Feed {
  readonly el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private over: HTMLCanvasElement;
  private octx: CanvasRenderingContext2D;
  private last = 0;
  private zoom = 9;
  private frames = 0;

  constructor() {
    this.el = document.createElement("div");
    this.el.className = "feed";
    this.el.innerHTML = `<canvas class="feed-img"></canvas><canvas class="feed-over"></canvas><div class="feed-scan"></div>`;
    this.canvas = this.el.querySelector(".feed-img")!;
    this.over = this.el.querySelector(".feed-over")!;
    this.ctx = this.canvas.getContext("2d")!;
    this.octx = this.over.getContext("2d")!;
  }

  private fit(): void {
    const dpr = Math.min(devicePixelRatio, 2);
    const w = Math.round(this.el.clientWidth * dpr), h = Math.round(this.el.clientHeight * dpr);
    if (w && (this.canvas.width !== w || this.canvas.height !== h)) {
      this.canvas.width = this.over.width = w;
      this.canvas.height = this.over.height = h;
    }
  }

  update(f: FeedInput, now: number): void {
    if (now - this.last < 1000 / 15) return;   // 15 fps is plenty for a sensor feed
    this.last = now;
    this.fit();
    const { width: w, height: h } = this.canvas;
    if (!w) return;
    this.frames++;
    // pick the zoom so the ground moves ~250 px/s on screen whatever the time warp is
    const ground = 7.06 * Math.max(1, f.speed) * 1000; // m per real second
    const targetMpp = ground / 250;
    const want = Math.log2((156543.03392 * Math.cos((f.lat * Math.PI) / 180)) / targetMpp);
    const zmax = f.sunElev < -6 ? 8.4 : 13.5;
    this.zoom += (Math.max(4.5, Math.min(zmax, want)) - this.zoom) * 0.1;

    const night = f.sunElev < -6;
    const twilight = f.sunElev >= -6 && f.sunElev < 4;
    const src: Source = night ? "night" : "s2";
    const ctx = this.ctx;
    drawView(ctx, { src, lat: f.lat, lon: f.lon, zoom: this.zoom, rotation: f.heading, priority: true });
    // illumination: the Sun's elevation at the ground
    if (!night) {
      const k = Math.max(0.08, Math.min(1, Math.sin(Math.max(0, f.sunElev + 4) * Math.PI / 180) * 1.6));
      // path radiance: a faint blue veil, which also keeps deep ocean from reading as pure black
      ctx.globalCompositeOperation = "screen";
      ctx.fillStyle = "rgba(38,62,92,0.55)";
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = `rgba(0,0,0,${(1 - k).toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
      if (twilight) { ctx.fillStyle = "rgba(255,120,40,0.08)"; ctx.fillRect(0, 0, w, h); }
    }
    if (f.noise && f.noise > 0) {
      // no data from the sensor: static and dropped lines
      const img = ctx.getImageData(0, 0, w, h);
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        if (Math.random() < f.noise) { const v = Math.random() * 200; d[i] = d[i + 1] = d[i + 2] = v; }
      }
      ctx.putImageData(img, 0, 0);
      ctx.fillStyle = "rgba(0,0,0,0.5)";
      for (let k = 0; k < 6; k++) ctx.fillRect(0, Math.random() * h, w, 2 + Math.random() * 10);
      if (f.noise > 0.8) {
        ctx.fillStyle = "rgba(10,10,10,0.75)"; ctx.fillRect(w / 2 - 90 * (w / this.el.clientWidth), h / 2 - 16 * (w / this.el.clientWidth), 180 * (w / this.el.clientWidth), 32 * (w / this.el.clientWidth));
        ctx.fillStyle = "#ff5d5d"; ctx.font = `${12 * (w / this.el.clientWidth)}px "IBM Plex Mono", monospace`; ctx.textAlign = "center";
        ctx.fillText("NO SIGNAL · /dev/imager", w / 2, h / 2 + 4 * (w / this.el.clientWidth));
        ctx.textAlign = "left";
      }
    }
    this.overlay(f, night, w, h);
  }

  private overlay(f: FeedInput, night: boolean, w: number, h: number): void {
    const g = this.octx;
    const dpr = w / this.el.clientWidth;
    g.clearRect(0, 0, w, h);
    g.save();
    g.strokeStyle = "rgba(200,250,255,0.75)";
    g.fillStyle = "rgba(220,250,255,0.9)";
    g.lineWidth = 1 * dpr;
    g.font = `${9.5 * dpr}px JetBrains Mono, monospace`;
    // crosshair
    const cx = w / 2, cy = h / 2, r = 14 * dpr;
    g.beginPath();
    g.moveTo(cx - r * 2, cy); g.lineTo(cx - r * 0.6, cy);
    g.moveTo(cx + r * 0.6, cy); g.lineTo(cx + r * 2, cy);
    g.moveTo(cx, cy - r * 2); g.lineTo(cx, cy - r * 0.6);
    g.moveTo(cx, cy + r * 0.6); g.lineTo(cx, cy + r * 2);
    g.stroke();
    // swath edges (24 km) at the current scale
    const mpp = metersPerPixel(f.lat, this.zoom) / (this.canvas.width / w);
    const half = 12000 / mpp;
    if (half > 8 * dpr && half < w / 2 - 4) {
      g.setLineDash([4 * dpr, 6 * dpr]);
      g.strokeStyle = f.imaging ? "rgba(94,242,255,0.75)" : "rgba(200,250,255,0.3)";
      g.beginPath(); g.moveTo(cx - half, 0); g.lineTo(cx - half, h); g.moveTo(cx + half, 0); g.lineTo(cx + half, h); g.stroke();
      g.setLineDash([]);
    }
    // corner brackets
    const k = 12 * dpr, m = 8 * dpr;
    g.strokeStyle = "rgba(200,250,255,0.55)";
    for (const [x, y, sx, sy] of [[m, m, 1, 1], [w - m, m, -1, 1], [m, h - m, 1, -1], [w - m, h - m, -1, -1]]) {
      g.beginPath(); g.moveTo(x + sx * k, y); g.lineTo(x, y); g.lineTo(x, y + sy * k); g.stroke();
    }
    // text
    const line = (t: string, x: number, y: number, align: CanvasTextAlign = "left") => {
      g.textAlign = align;
      g.fillStyle = "rgba(0,0,0,0.55)"; g.fillText(t, x + dpr, y + dpr);
      g.fillStyle = "rgba(225,250,255,0.92)"; g.fillText(t, x, y);
    };
    const ts = f.t.toISOString().slice(11, 19);
    line(`${night ? "NTL" : "MSI"}  ${ts}Z`, 14 * dpr, 22 * dpr);
    line(`${Math.abs(f.lat).toFixed(3)}${f.lat >= 0 ? "N" : "S"} ${Math.abs(f.lon).toFixed(3)}${f.lon >= 0 ? "E" : "W"}`, w - 14 * dpr, 22 * dpr, "right");
    line(`SUN ${f.sunElev.toFixed(1)}°   HDG ${((f.heading * 180) / Math.PI + 360).toFixed(0).padStart(3, "0").slice(-3)}°`, 14 * dpr, h - 14 * dpr);
    const gsd = mpp >= 1000 ? `${(mpp / 1000).toFixed(1)} km` : `${mpp.toFixed(0)} m`;
    line(`${gsd}/px`, w - 14 * dpr, h - 14 * dpr, "right");
    if (f.imaging) {
      const on = Math.floor(this.frames / 8) % 2 === 0;
      g.fillStyle = on ? "#ff4b4b" : "rgba(255,75,75,0.35)";
      g.beginPath(); g.arc(w / 2 - 22 * dpr, 19 * dpr, 3.5 * dpr, 0, Math.PI * 2); g.fill();
      g.textAlign = "left";
      g.fillStyle = "#ffd9d9";
      g.fillText("REC", w / 2 - 14 * dpr, 22 * dpr);
    }
    g.restore();
  }
}
