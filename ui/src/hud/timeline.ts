// Mission timeline: the next few hours of eclipses, ground-station passes and imaging windows,
// with a "now" cursor. Computed from the same orbit model the 3D view flies.
import type { Forecast } from "../predict";

export class Timeline {
  readonly el: HTMLCanvasElement;
  constructor() {
    this.el = document.createElement("canvas");
    this.el.className = "timeline";
  }

  draw(f: Forecast | null, now: number, captures: number[]): void {
    const dpr = Math.min(devicePixelRatio, 2);
    const W = Math.round(this.el.clientWidth * dpr), H = Math.round(this.el.clientHeight * dpr);
    if (!W || !H) return;
    if (this.el.width !== W || this.el.height !== H) { this.el.width = W; this.el.height = H; }
    const g = this.el.getContext("2d")!;
    g.clearRect(0, 0, W, H);
    if (!f) return;
    const back = 20 * 60_000, ahead = 160 * 60_000;
    const t0 = now - back, t1 = now + ahead;
    const X = (t: number) => ((t - t0) / (t1 - t0)) * W;
    const label = 64 * dpr;
    const rowH = (H - 22 * dpr) / 3;
    const rows = ["SUN", "PASSES", "IMAGING"];
    g.font = `${9 * dpr}px "IBM Plex Mono", monospace`;
    g.textBaseline = "middle";

    // rows
    rows.forEach((r, i) => {
      const y = i * rowH;
      g.fillStyle = "rgba(255,255,255,0.025)";
      g.fillRect(label, y + 3 * dpr, W - label, rowH - 6 * dpr);
    });
    const clipX = (x: number) => Math.max(label, x);

    // sun row: lit background, eclipses dark
    g.fillStyle = "rgba(255,206,110,0.22)";
    g.fillRect(label, 3 * dpr, W - label, rowH - 6 * dpr);
    for (const e of f.eclipses) {
      const a = clipX(X(e.start)), b = X(e.end);
      if (b < label) continue;
      g.fillStyle = "#05080c";
      g.fillRect(a, 3 * dpr, b - a, rowH - 6 * dpr);
      g.strokeStyle = "rgba(255,160,80,0.5)";
      g.strokeRect(a + 0.5, 3.5 * dpr, b - a - 1, rowH - 7 * dpr);
    }
    // passes
    for (const p of f.passes) {
      const a = clipX(X(p.start)), b = Math.max(X(p.end), a + 3 * dpr);
      if (b < label) continue;
      const y = rowH + 3 * dpr, h = rowH - 6 * dpr;
      const k = Math.min(1, p.maxEl / 60);
      g.fillStyle = `rgba(90,240,170,${0.25 + 0.5 * k})`;
      g.fillRect(a, y, b - a, h);
      if (b - a > 34 * dpr) {
        g.fillStyle = "#03140c";
        g.fillText(p.station.slice(0, 8), a + 3 * dpr, y + h / 2);
      }
    }
    // imaging windows + captures
    for (const im of f.imaging) {
      const a = clipX(X(im.start)), b = X(im.end);
      if (b < label) continue;
      g.fillStyle = "rgba(111,227,255,0.28)";
      g.fillRect(a, rowH * 2 + 3 * dpr, b - a, rowH - 6 * dpr);
    }
    g.fillStyle = "#e9fbff";
    for (const c of captures) {
      const x = X(c);
      if (x < label || x > W) continue;
      g.fillRect(x - 0.75 * dpr, rowH * 2 + 3 * dpr, 1.5 * dpr, rowH - 6 * dpr);
    }

    // labels
    g.fillStyle = "rgba(200,215,222,0.65)";
    rows.forEach((r, i) => g.fillText(r, 4 * dpr, i * rowH + rowH / 2));

    // time axis
    const tickY = H - 10 * dpr;
    g.fillStyle = "rgba(200,215,222,0.55)";
    g.strokeStyle = "rgba(255,255,255,0.08)";
    const step = 15 * 60_000;
    for (let t = Math.ceil(t0 / step) * step; t < t1; t += step) {
      const x = X(t);
      if (x < label) continue;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H - 18 * dpr); g.stroke();
      g.fillText(new Date(t).toISOString().slice(11, 16), x - 13 * dpr, tickY);
    }
    // now
    const xn = X(now);
    g.fillStyle = "#ffffff";
    g.fillRect(xn - 0.75 * dpr, 0, 1.5 * dpr, H - 16 * dpr);
    g.beginPath(); g.moveTo(xn - 4 * dpr, 0); g.lineTo(xn + 4 * dpr, 0); g.lineTo(xn, 5 * dpr); g.fill();
  }
}
