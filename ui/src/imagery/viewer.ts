// Full-screen image viewer for a downlinked scene. The scene is georeferenced, so it sits in its
// real place on a pannable, zoomable map; zooming past the quicklook resolution streams the full
// 10 m Sentinel-2 pixels for the footprint. Other layers: NASA MODIS for the same area on a
// recent day (real clouds), and VIIRS night lights. Contrast stretch, histogram, PNG export.
import { drawView, project, unproject, metersPerPixel, SOURCES, modisDay, resolveModisDate, type Source } from "./tiles";
import { formatLatLon } from "./geo";
import type { Scene } from "./payload";

type Mode = "product" | "full" | "modis" | "night";

export class Viewer {
  private root: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private hist: HTMLCanvasElement;
  private scene: Scene | null = null;
  private lat = 0; private lon = 0; private zoom = 10;
  private mode: Mode = "product";
  private stretch = false;
  private grid = true;
  private dirty = true;
  private cursor: { lat: number; lon: number } | null = null;
  private list: () => Scene[];

  constructor(list: () => Scene[]) {
    this.list = list;
    this.root = document.createElement("div");
    this.root.className = "viewer";
    this.root.hidden = true;
    this.root.innerHTML = `
      <div class="vwrap">
        <div class="vstage">
          <canvas class="vcanvas"></canvas>
          <div class="vtop">
            <div class="vtitle"><span id="vId">—</span><small id="vPlace">—</small></div>
            <div class="vseg" role="group" aria-label="Layer">
              <button data-m="product" aria-pressed="true">L1C PRODUCT</button>
              <button data-m="full">FULL RES 10 m</button>
              <button data-m="modis">MODIS DAILY</button>
              <button data-m="night">NIGHT LIGHTS</button>
            </div>
            <button class="vclose" aria-label="Close viewer">✕</button>
          </div>
          <div class="vbottom"><span id="vCursor">—</span><span id="vZoom">—</span><span id="vCredit">—</span></div>
          <button class="vnav prev" aria-label="Previous scene">‹</button>
          <button class="vnav next" aria-label="Next scene">›</button>
        </div>
        <aside class="vside">
          <h3>SCENE METADATA</h3>
          <dl id="vMeta"></dl>
          <h3>HISTOGRAM <small>RGB, current view</small></h3>
          <canvas class="vhist" width="560" height="160"></canvas>
          <h3>PROCESSING</h3>
          <label class="vchk"><input type="checkbox" id="vStretch"> Contrast stretch (2–98 %)</label>
          <label class="vchk"><input type="checkbox" id="vGrid" checked> Lat/lon grid and footprint</label>
          <div class="vbtns">
            <button id="vFit">FIT SCENE</button>
            <button id="vExport">EXPORT PNG</button>
          </div>
          <p class="vnote">Scroll to zoom, drag to pan. Zoom in past the quicklook and the full-resolution 10 m bands stream in.</p>
        </aside>
      </div>`;
    document.body.appendChild(this.root);
    this.canvas = this.root.querySelector(".vcanvas")!;
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true })!;
    this.hist = this.root.querySelector(".vhist")!;
    this.bind();
    resolveModisDate();
    const loop = () => { if (!this.root.hidden && this.dirty) this.draw(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  open(s: Scene): void {
    this.scene = s;
    this.lat = s.lat; this.lon = s.lon; this.zoom = s.zoom - 0.15;
    this.mode = s.night ? "night" : "product";
    this.root.hidden = false;
    this.syncButtons();
    this.fillMeta();
    this.resize();
  }

  close(): void { this.root.hidden = true; }
  get isOpen(): boolean { return !this.root.hidden; }

  private bind(): void {
    const $ = <T extends HTMLElement>(sel: string) => this.root.querySelector(sel) as T;
    $(".vclose").addEventListener("click", () => this.close());
    addEventListener("keydown", (e) => {
      if (this.root.hidden) return;
      if (e.key === "Escape") this.close();
      if (e.key === "ArrowLeft") this.step(1);
      if (e.key === "ArrowRight") this.step(-1);
    });
    $(".prev").addEventListener("click", () => this.step(1));
    $(".next").addEventListener("click", () => this.step(-1));
    this.root.querySelectorAll<HTMLButtonElement>(".vseg button").forEach((b) =>
      b.addEventListener("click", () => {
        this.mode = b.dataset.m as Mode;
        if (this.mode === "full" && this.scene) this.zoom = Math.max(this.zoom, this.scene.zoom + 1.5);
        if (this.mode === "modis") this.zoom = Math.min(this.zoom, 9);
        if (this.mode === "night") this.zoom = Math.min(this.zoom, 8.5);
        this.syncButtons(); this.dirty = true;
      }));
    $<HTMLInputElement>("#vStretch").addEventListener("change", (e) => { this.stretch = (e.target as HTMLInputElement).checked; this.dirty = true; });
    $<HTMLInputElement>("#vGrid").addEventListener("change", (e) => { this.grid = (e.target as HTMLInputElement).checked; this.dirty = true; });
    $("#vFit").addEventListener("click", () => { if (this.scene) { this.lat = this.scene.lat; this.lon = this.scene.lon; this.zoom = this.scene.zoom - 0.15; this.dirty = true; } });
    $("#vExport").addEventListener("click", () => this.exportPng());
    addEventListener("resize", () => { if (!this.root.hidden) this.resize(); });

    const c = this.canvas;
    let drag: { x: number; y: number; cx: number; cy: number } | null = null;
    c.addEventListener("pointerdown", (e) => {
      const p = project(this.lat, this.lon, this.zoom);
      drag = { x: e.clientX, y: e.clientY, cx: p.x, cy: p.y };
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener("pointermove", (e) => {
      const dpr = c.width / c.clientWidth;
      if (drag) {
        const ll = unproject(drag.cx - (e.clientX - drag.x) * dpr, drag.cy - (e.clientY - drag.y) * dpr, this.zoom);
        this.lat = ll.lat; this.lon = ll.lon; this.dirty = true;
      }
      const r = c.getBoundingClientRect();
      this.cursor = this.toLatLon((e.clientX - r.left) * dpr, (e.clientY - r.top) * dpr);
      this.updateFooter();
    });
    c.addEventListener("pointerup", () => (drag = null));
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      const dpr = c.width / c.clientWidth;
      const r = c.getBoundingClientRect();
      const mx = (e.clientX - r.left) * dpr, my = (e.clientY - r.top) * dpr;
      const before = this.toLatLon(mx, my);
      const max = this.mode === "modis" ? 10 : this.mode === "night" ? 9.5 : 15.6;
      this.zoom = Math.max(3, Math.min(max, this.zoom - e.deltaY * 0.0022));
      // keep the point under the cursor fixed
      const after = this.toLatLon(mx, my);
      const c0 = project(this.lat, this.lon, this.zoom);
      const pb = project(before.lat, before.lon, this.zoom), pa = project(after.lat, after.lon, this.zoom);
      const ll = unproject(c0.x + (pb.x - pa.x), c0.y + (pb.y - pa.y), this.zoom);
      this.lat = ll.lat; this.lon = ll.lon;
      this.dirty = true;
    }, { passive: false });
  }

  private step(dir: number): void {
    const all = this.list();
    if (!this.scene || !all.length) return;
    const i = all.indexOf(this.scene);
    const n = all[Math.max(0, Math.min(all.length - 1, i + dir))];
    if (n && n !== this.scene) this.open(n);
  }

  private toLatLon(px: number, py: number): { lat: number; lon: number } {
    const c = project(this.lat, this.lon, this.zoom);
    return unproject(c.x + px - this.canvas.width / 2, c.y + py - this.canvas.height / 2, this.zoom);
  }

  private resize(): void {
    const dpr = Math.min(devicePixelRatio, 2);
    this.canvas.width = Math.round(this.canvas.clientWidth * dpr);
    this.canvas.height = Math.round(this.canvas.clientHeight * dpr);
    this.dirty = true;
  }

  private syncButtons(): void {
    this.root.querySelectorAll<HTMLButtonElement>(".vseg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.m === this.mode)));
  }

  private source(): Source {
    return this.mode === "modis" ? "modis" : this.mode === "night" ? "night" : "s2";
  }

  private footprint(): { x: number; y: number; s: number } | null {
    const sc = this.scene;
    if (!sc) return null;
    const c = project(this.lat, this.lon, this.zoom), p = project(sc.lat, sc.lon, this.zoom);
    const half = (sc.canvas.width / 2) * 2 ** (this.zoom - sc.zoom);
    return { x: this.canvas.width / 2 + p.x - c.x - half, y: this.canvas.height / 2 + p.y - c.y - half, s: half * 2 };
  }

  private draw(): void {
    this.dirty = false;
    const sc = this.scene;
    const ctx = this.ctx;
    const { width: w, height: h } = this.canvas;
    if (!w || !h || !sc) return;
    const src = this.source();
    drawView(ctx, { src, lat: this.lat, lon: this.lon, zoom: this.zoom, priority: true }).then((waited) => { if (waited) this.dirty = true; });
    const f = this.footprint()!;
    if (this.mode === "product" && this.zoom < sc.zoom + 0.9) {
      // the downlinked product, exactly as received, in its geographic place
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(sc.canvas, f.x, f.y, f.s, f.s);
    }
    if (this.mode === "product" || this.mode === "full") {
      // dim everything outside the scene footprint
      ctx.save();
      ctx.fillStyle = "rgba(2,6,10,0.62)";
      ctx.beginPath();
      ctx.rect(0, 0, w, h);
      ctx.rect(f.x, f.y, f.s, f.s);
      ctx.fill("evenodd");
      ctx.restore();
    }
    if (this.stretch) this.applyStretch();
    this.drawHistogram();
    if (this.grid) this.drawOverlay(f);
    this.updateFooter();
  }

  private applyStretch(): void {
    const { width: w, height: h } = this.canvas;
    const img = this.ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const lo = [0, 0, 0], hi = [255, 255, 255];
    for (let ch = 0; ch < 3; ch++) {
      const hgram = new Uint32Array(256);
      let n = 0;
      for (let i = ch; i < d.length; i += 16) { hgram[d[i]]++; n++; }
      let acc = 0;
      for (let v = 0; v < 256; v++) { acc += hgram[v]; if (acc > n * 0.02) { lo[ch] = v; break; } }
      acc = 0;
      for (let v = 255; v >= 0; v--) { acc += hgram[v]; if (acc > n * 0.02) { hi[ch] = v; break; } }
    }
    const lut = [0, 1, 2].map((ch) => {
      const t = new Uint8ClampedArray(256), span = Math.max(8, hi[ch] - lo[ch]);
      for (let v = 0; v < 256; v++) t[v] = 255 * Math.pow(Math.max(0, (v - lo[ch]) / span), 0.9);
      return t;
    });
    for (let i = 0; i < d.length; i += 4) { d[i] = lut[0][d[i]]; d[i + 1] = lut[1][d[i + 1]]; d[i + 2] = lut[2][d[i + 2]]; }
    this.ctx.putImageData(img, 0, 0);
  }

  private drawHistogram(): void {
    const { width: w, height: h } = this.canvas;
    const d = this.ctx.getImageData(0, 0, w, h).data;
    const H = [new Uint32Array(64), new Uint32Array(64), new Uint32Array(64)];
    for (let i = 0; i < d.length; i += 4 * 9) { H[0][d[i] >> 2]++; H[1][d[i + 1] >> 2]++; H[2][d[i + 2] >> 2]++; }
    const g = this.hist.getContext("2d")!;
    const W = this.hist.width, HH = this.hist.height;
    g.clearRect(0, 0, W, HH);
    const max = Math.max(...H.flatMap((a) => Array.from(a).slice(1, 63)));
    const cols = ["rgba(255,90,90,0.75)", "rgba(90,255,150,0.75)", "rgba(90,160,255,0.8)"];
    g.globalCompositeOperation = "lighter";
    H.forEach((a, ch) => {
      g.fillStyle = cols[ch];
      g.beginPath();
      g.moveTo(0, HH);
      for (let k = 0; k < 64; k++) g.lineTo((k / 63) * W, HH - (Math.min(a[k], max) / max) * (HH - 6));
      g.lineTo(W, HH);
      g.fill();
    });
    g.globalCompositeOperation = "source-over";
  }

  private drawOverlay(f: { x: number; y: number; s: number }): void {
    const ctx = this.ctx;
    const { width: w, height: h } = this.canvas;
    const dpr = w / this.canvas.clientWidth;
    ctx.save();
    // graticule
    const span = (360 / 2 ** this.zoom) * (w / 256);
    const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10];
    const step = steps.find((s) => span / s < 8) ?? 10;
    const tl = this.toLatLon(0, 0), br = this.toLatLon(w, h);
    ctx.strokeStyle = "rgba(150,230,255,0.16)";
    ctx.fillStyle = "rgba(170,235,255,0.6)";
    ctx.lineWidth = dpr;
    ctx.font = `${10 * dpr}px JetBrains Mono, monospace`;
    const c = project(this.lat, this.lon, this.zoom);
    for (let lo = Math.ceil(tl.lon / step) * step; lo <= br.lon; lo += step) {
      const x = w / 2 + project(0, lo, this.zoom).x - c.x;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      ctx.fillText(`${Math.abs(lo).toFixed(step < 0.1 ? 2 : step < 1 ? 1 : 0)}°${lo >= 0 ? "E" : "W"}`, x + 4 * dpr, h - 34 * dpr);
    }
    for (let la = Math.ceil(br.lat / step) * step; la <= tl.lat; la += step) {
      const y = h / 2 + project(la, 0, this.zoom).y - c.y;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      ctx.fillText(`${Math.abs(la).toFixed(step < 0.1 ? 2 : step < 1 ? 1 : 0)}°${la >= 0 ? "N" : "S"}`, 6 * dpr, y - 4 * dpr);
    }
    // footprint corners
    ctx.strokeStyle = "rgba(94,242,255,0.9)";
    ctx.lineWidth = 1.5 * dpr;
    const k = Math.min(30 * dpr, f.s / 5);
    for (const [cx, cy, sx, sy] of [[f.x, f.y, 1, 1], [f.x + f.s, f.y, -1, 1], [f.x, f.y + f.s, 1, -1], [f.x + f.s, f.y + f.s, -1, -1]]) {
      ctx.beginPath(); ctx.moveTo(cx + sx * k, cy); ctx.lineTo(cx, cy); ctx.lineTo(cx, cy + sy * k); ctx.stroke();
    }
    // scale bar
    const mpp = metersPerPixel(this.lat, this.zoom);
    const targetM = mpp * 160 * dpr;
    const nice = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000];
    const m = nice.reduce((a, b) => (Math.abs(b - targetM) < Math.abs(a - targetM) ? b : a));
    const px = m / mpp;
    const x0 = w - px - 24 * dpr, y0 = h - 58 * dpr;
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fillRect(x0 - 8 * dpr, y0 - 20 * dpr, px + 16 * dpr, 30 * dpr);
    ctx.fillStyle = "#e8fbff";
    ctx.fillRect(x0, y0, px, 3 * dpr);
    ctx.fillRect(x0, y0 - 5 * dpr, 1.5 * dpr, 8 * dpr);
    ctx.fillRect(x0 + px - 1.5 * dpr, y0 - 5 * dpr, 1.5 * dpr, 8 * dpr);
    ctx.fillText(m >= 1000 ? `${m / 1000} km` : `${m} m`, x0, y0 - 8 * dpr);
    // north arrow
    const nx = w - 36 * dpr, ny = 90 * dpr;
    ctx.beginPath(); ctx.moveTo(nx, ny - 16 * dpr); ctx.lineTo(nx + 8 * dpr, ny + 8 * dpr); ctx.lineTo(nx, ny + 3 * dpr); ctx.lineTo(nx - 8 * dpr, ny + 8 * dpr); ctx.closePath();
    ctx.fill();
    ctx.fillText("N", nx - 3.5 * dpr, ny - 22 * dpr);
    ctx.restore();
  }

  private updateFooter(): void {
    const set = (id: string, t: string) => { const e = this.root.querySelector(id); if (e) e.textContent = t; };
    set("#vCursor", this.cursor ? formatLatLon(this.cursor.lat, this.cursor.lon) : "—");
    const mpp = metersPerPixel(this.lat, this.zoom) * (this.canvas.width / this.canvas.clientWidth);
    set("#vZoom", `${mpp < 1000 ? mpp.toFixed(mpp < 10 ? 1 : 0) + " m" : (mpp / 1000).toFixed(1) + " km"} / screen px`);
    const src = this.source();
    const credit = src === "modis" ? `${SOURCES.modis.credit}, ${modisDay() || "latest"}` : SOURCES[src].credit;
    set("#vCredit", credit);
  }

  private fillMeta(): void {
    const s = this.scene!;
    const set = (id: string, t: string) => { this.root.querySelector(id)!.textContent = t; };
    set("#vId", s.id);
    set("#vPlace", s.place);
    const rows: [string, string][] = [
      ["Acquired", s.t.toISOString().replace("T", " ").slice(0, 19) + " UTC"],
      ["Received", s.receivedAt ? `${s.receivedAt.toISOString().slice(11, 19)} UTC via ${s.station}` : "on board"],
      ["Orbit", `#${s.orbit}`],
      ["Centre", formatLatLon(s.lat, s.lon)],
      ["Sensor", s.night ? "Low-light panchromatic (night)" : "Multispectral imager, 13 bands"],
      ["GSD", s.night ? `${Math.round(s.gsdM)} m` : "10 m (B2 B3 B4 B8)"],
      ["Swath", `${s.swathKm.toFixed(1)} km`],
      ["Sun elevation", `${s.sunElev.toFixed(1)}°`],
      ["Product", `L1C, ${s.sizeMB.toFixed(1)} MB`],
      ["Packets", `${s.packets.toLocaleString()} (${s.packetErrors} re-sent)`],
      ["CRC-32", `${s.crc} ✓`],
      ["Tasking", s.reason],
    ];
    this.root.querySelector("#vMeta")!.innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
  }

  private exportPng(): void {
    if (!this.scene) return;
    try {
      const a = document.createElement("a");
      a.download = `${this.scene.id}.png`;
      a.href = this.canvas.toDataURL("image/png");
      a.click();
    } catch {
      alert("Export blocked by the browser (cross-origin tiles).");
    }
  }
}
