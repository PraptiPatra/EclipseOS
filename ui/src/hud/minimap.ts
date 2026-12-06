// 2D ground-track map (equirectangular): NASA Blue Marble with the real day/night shading,
// the satellite's past and future ground track, station visibility circles and the footprint.
import * as THREE from "three";
import { gmst, subPoint, type SunSyncOrbit } from "../astro";
import { STATIONS, visibilityAngle } from "../scene/layers";

export class MiniMap {
  readonly el: HTMLCanvasElement;
  private base: HTMLCanvasElement | null = null;
  private shade = document.createElement("canvas");
  private shadeAt = -1e15;
  private trackAt = -1e15;
  private track: { lat: number; lon: number; t: number }[] = [];

  constructor(private orbit: SunSyncOrbit) {
    this.el = document.createElement("canvas");
    this.el.className = "minimap";
    const img = new Image();
    img.src = `${import.meta.env.BASE_URL}textures/earth_day_8k.jpg`;
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = 1024; c.height = 512;
      const g = c.getContext("2d")!;
      g.drawImage(img, 0, 0, 1024, 512);
      g.fillStyle = "rgba(4,10,16,0.25)";
      g.fillRect(0, 0, 1024, 512);
      this.base = c;
    };
    this.shade.width = 256; this.shade.height = 128;
  }

  private rebuildShade(date: Date, sun: THREE.Vector3): void {
    // night side: for each map pixel, the Sun's elevation at that ground point
    const g = this.shade.getContext("2d")!;
    const img = g.createImageData(256, 128);
    const rot = gmst(date);
    // Sun in Earth-fixed axes
    const s = sun.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), -rot);
    for (let y = 0; y < 128; y++) {
      const lat = (90 - ((y + 0.5) / 128) * 180) * (Math.PI / 180);
      for (let x = 0; x < 256; x++) {
        const lon = (((x + 0.5) / 256) * 360 - 180) * (Math.PI / 180);
        // scene axes: x = cos lat cos lon, y = sin lat, z = -cos lat sin lon
        const d = Math.cos(lat) * Math.cos(lon) * s.x + Math.sin(lat) * s.y - Math.cos(lat) * Math.sin(lon) * s.z;
        const a = THREE.MathUtils.smoothstep(-d, -0.1, 0.12);
        const i = (y * 256 + x) * 4;
        img.data[i] = 2; img.data[i + 1] = 6; img.data[i + 2] = 14; img.data[i + 3] = a * 190;
      }
    }
    g.putImageData(img, 0, 0);
  }

  draw(date: Date, sun: THREE.Vector3, sat: { lat: number; lon: number }, contacts: Set<number>): void {
    const dpr = Math.min(devicePixelRatio, 2);
    const W = Math.round(this.el.clientWidth * dpr), H = Math.round(this.el.clientHeight * dpr);
    if (!W) return;
    if (this.el.width !== W || this.el.height !== H) { this.el.width = W; this.el.height = H; }
    const t = date.getTime();
    if (Math.abs(t - this.shadeAt) > 60_000) { this.shadeAt = t; this.rebuildShade(date, sun); }
    if (Math.abs(t - this.trackAt) > 20_000) {
      this.trackAt = t;
      this.track = [];
      const T = this.orbit.periodS * 1000;
      const p = new THREE.Vector3();
      for (let k = -0.6; k <= 1.6; k += 0.005) {
        const d = new Date(t + k * T);
        this.orbit.state(d, p);
        const sp = subPoint(p, d);
        this.track.push({ lat: sp.lat, lon: sp.lon, t: d.getTime() });
      }
    }
    const g = this.el.getContext("2d")!;
    const X = (lon: number) => ((lon + 180) / 360) * W;
    const Y = (lat: number) => ((90 - lat) / 180) * H;
    g.fillStyle = "#03070b";
    g.fillRect(0, 0, W, H);
    if (this.base) g.drawImage(this.base, 0, 0, W, H);
    g.imageSmoothingEnabled = true;
    g.drawImage(this.shade, 0, 0, W, H);

    // graticule
    g.strokeStyle = "rgba(255,255,255,0.07)";
    g.lineWidth = 1;
    for (let lo = -150; lo <= 150; lo += 30) { g.beginPath(); g.moveTo(X(lo), 0); g.lineTo(X(lo), H); g.stroke(); }
    for (let la = -60; la <= 60; la += 30) { g.beginPath(); g.moveTo(0, Y(la)); g.lineTo(W, Y(la)); g.stroke(); }

    // station visibility circles
    const ang = visibilityAngle(500 / 6371);
    STATIONS.forEach((s, i) => {
      const inContact = contacts.has(i);
      g.strokeStyle = inContact ? "rgba(90,240,170,0.9)" : "rgba(170,200,215,0.32)";
      g.fillStyle = inContact ? "rgba(90,240,170,0.12)" : "rgba(170,200,215,0.04)";
      g.lineWidth = dpr;
      this.circle(g, s.lat, s.lon, ang, X, Y, W);
      g.fillStyle = inContact ? "#5af0aa" : "#c9d6dd";
      g.fillRect(X(s.lon) - 1.5 * dpr, Y(s.lat) - 1.5 * dpr, 3 * dpr, 3 * dpr);
    });

    // ground track
    g.lineWidth = 1.4 * dpr;
    for (let i = 1; i < this.track.length; i++) {
      const a = this.track[i - 1], b = this.track[i];
      if (Math.abs(a.lon - b.lon) > 180) continue;
      g.strokeStyle = b.t <= t ? "rgba(255,255,255,0.28)" : "rgba(111,227,255,0.85)";
      g.beginPath(); g.moveTo(X(a.lon), Y(a.lat)); g.lineTo(X(b.lon), Y(b.lat)); g.stroke();
    }
    // satellite + comms footprint
    g.strokeStyle = "rgba(111,227,255,0.6)";
    g.lineWidth = dpr;
    this.circle(g, sat.lat, sat.lon, ang, X, Y, W, false);
    g.fillStyle = "#fff";
    g.beginPath(); g.arc(X(sat.lon), Y(sat.lat), 3.2 * dpr, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "rgba(111,227,255,0.9)";
    g.beginPath(); g.arc(X(sat.lon), Y(sat.lat), 7 * dpr, 0, Math.PI * 2); g.stroke();
  }

  /** Small circle on the sphere around lat/lon, drawn on the map (split at the date line). */
  private circle(g: CanvasRenderingContext2D, lat: number, lon: number, ang: number, X: (l: number) => number, Y: (l: number) => number, W: number, fill = true): void {
    const la = (lat * Math.PI) / 180, lo = (lon * Math.PI) / 180;
    const pts: [number, number][] = [];
    for (let k = 0; k <= 72; k++) {
      const b = (k / 72) * Math.PI * 2;
      const lat2 = Math.asin(Math.sin(la) * Math.cos(ang) + Math.cos(la) * Math.sin(ang) * Math.cos(b));
      const lon2 = lo + Math.atan2(Math.sin(b) * Math.sin(ang) * Math.cos(la), Math.cos(ang) - Math.sin(la) * Math.sin(lat2));
      pts.push([(lat2 * 180) / Math.PI, ((((lon2 * 180) / Math.PI) + 540) % 360) - 180]);
    }
    for (const shift of [-W, 0, W]) {
      g.beginPath();
      let prev = pts[0][1];
      let offs = 0;
      pts.forEach(([a, b], i) => {
        if (i && Math.abs(b - prev) > 180) offs += b < prev ? W : -W;
        prev = b;
        const x = X(b) + offs + shift, y = Y(a);
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      });
      if (fill) g.fill();
      g.stroke();
    }
  }
}
