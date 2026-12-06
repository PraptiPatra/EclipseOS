// Real Earth imagery from free public tile services (Web Mercator, 256 px tiles):
//   - Sentinel-2 cloudless 2023 mosaic by EOX IT Services (10 m), our camera's "clear sky" view
//   - NASA GIBS MODIS Terra corrected reflectance: the actual Earth on a given day (250 m, clouds and all)
//   - NASA GIBS VIIRS Black Marble: city lights at night
// All three send CORS headers, so the pixels can be read back for histograms and PNG export.

export type Source = "s2" | "modis" | "night";

export const SOURCES: Record<Source, { label: string; maxZ: number; credit: string }> = {
  s2: { label: "Sentinel-2 cloudless · 10 m", maxZ: 15, credit: "Sentinel-2 cloudless – s2maps.eu by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2023)" },
  modis: { label: "MODIS Terra · daily · 250 m", maxZ: 9, credit: "NASA EOSDIS GIBS / Worldview – MODIS Terra Corrected Reflectance" },
  night: { label: "VIIRS Black Marble · 500 m", maxZ: 8, credit: "NASA Earth Observatory / GIBS – VIIRS Black Marble" },
};

let modisDate = "";
/** Latest MODIS day GIBS has published (probes back from two days ago). */
export async function resolveModisDate(): Promise<string> {
  if (modisDate) return modisDate;
  for (let back = 2; back < 40; back++) {
    const d = new Date(Date.now() - back * 86400000).toISOString().slice(0, 10);
    const ok = await new Promise<boolean>((res) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => res(true);
      img.onerror = () => res(false);
      img.src = modisUrl(d, 2, 1, 2);
    });
    if (ok) return (modisDate = d);
  }
  return (modisDate = "2025-06-01");
}
const modisUrl = (d: string, z: number, y: number, x: number) =>
  `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/MODIS_Terra_CorrectedReflectance_TrueColor/default/${d}/GoogleMapsCompatible_Level9/${z}/${y}/${x}.jpg`;
export const modisDay = () => modisDate;

function url(src: Source, z: number, x: number, y: number): string {
  if (src === "s2") return `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2023_3857/default/g/${z}/${y}/${x}.jpg`;
  if (src === "modis") return modisUrl(modisDate || "2025-06-01", z, y, x);
  return `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/${z}/${y}/${x}.png`;
}

// ---- Web Mercator ---------------------------------------------------------------------------
const MAXLAT = 85.05112878;
/** Global pixel coordinates at zoom z (256 * 2^z pixels around the world). */
export function project(lat: number, lon: number, z: number): { x: number; y: number } {
  const s = 256 * 2 ** z;
  const la = Math.max(-MAXLAT, Math.min(MAXLAT, lat)) * (Math.PI / 180);
  return { x: ((lon + 180) / 360) * s, y: (0.5 - Math.log(Math.tan(Math.PI / 4 + la / 2)) / (2 * Math.PI)) * s };
}
export function unproject(x: number, y: number, z: number): { lat: number; lon: number } {
  const s = 256 * 2 ** z;
  const lon = (x / s) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / s;
  return { lat: (180 / Math.PI) * Math.atan(Math.sinh(n)), lon: ((lon + 540) % 360) - 180 };
}
/** Ground metres per pixel at a latitude and (fractional) zoom. */
export const metersPerPixel = (lat: number, z: number) => (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** z;

// ---- Tile cache -----------------------------------------------------------------------------
interface Entry { img: HTMLImageElement; ok: boolean; done: boolean; used: number; waiters: (() => void)[] }
const cache = new Map<string, Entry>();
const LIMIT = 900;
let inflight = 0;
const queue: (() => void)[] = [];          // background (captures): first in, first out
const hot: { key: string; go: () => void }[] = []; // interactive (live feed, viewer): newest first
const MAX_INFLIGHT = 12;
export const stats = { requested: 0, loaded: 0, failed: 0, bytes: 0 };

function pump() {
  while (inflight < MAX_INFLIGHT && (hot.length || queue.length)) (hot.length ? hot.pop()!.go : queue.shift()!)();
}

function getTile(src: Source, z: number, x: number, y: number, priority = false): Entry {
  const n = 2 ** z;
  x = ((x % n) + n) % n;
  const key = `${src}/${z}/${x}/${y}`;
  let e = cache.get(key);
  if (e) { e.used = performance.now(); return e; }
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.decoding = "async";
  e = { img, ok: false, done: false, used: performance.now(), waiters: [] };
  const entry = e;
  const finish = (ok: boolean) => {
    inflight--;
    entry.ok = ok; entry.done = true;
    if (ok) { stats.loaded++; stats.bytes += 18000; } else stats.failed++;
    entry.waiters.splice(0).forEach((w) => w());
    pump();
  };
  img.onload = () => finish(true);
  img.onerror = () => finish(false);
  stats.requested++;
  const go = () => { inflight++; img.src = url(src, z, x, y); };
  if (priority) {
    hot.push({ key, go });
    // stale requests (the view has moved on) are dropped so they can be asked for again later
    while (hot.length > 48) {
      const k = hot.shift()!.key;
      cache.get(k)?.waiters.splice(0).forEach((w) => w());
      cache.delete(k);
    }
  } else queue.push(go);
  pump();
  cache.set(key, e);
  if (cache.size > LIMIT) {
    const old = [...cache.entries()].filter(([, v]) => v.done).sort((a, b) => a[1].used - b[1].used).slice(0, 150);
    for (const [k] of old) cache.delete(k);
  }
  return e;
}

export interface ViewOptions {
  src: Source;
  lat: number; lon: number;
  zoom: number;              // fractional Web Mercator zoom
  rotation?: number;         // radians, clockwise: rotate so that this heading points up
  fallback?: boolean;        // draw lower-zoom tiles while the sharp ones load
  priority?: boolean;        // interactive view: jump the download queue
}

/**
 * Draw the map centred on lat/lon into the whole of ctx's canvas.
 * Returns a promise that resolves when every needed tile has loaded (or failed).
 */
export function drawView(ctx: CanvasRenderingContext2D, o: ViewOptions): Promise<boolean> {
  const { width: w, height: h } = ctx.canvas;
  const max = SOURCES[o.src].maxZ;
  const zi = Math.max(0, Math.min(max, Math.ceil(o.zoom - 0.25)));
  const scale = 2 ** (o.zoom - zi);
  const c = project(o.lat, o.lon, zi);
  const rot = o.rotation ?? 0;
  // half-diagonal covers the rotated canvas
  const r = Math.hypot(w, h) / 2 / scale;
  const x0 = Math.floor((c.x - r) / 256), x1 = Math.floor((c.x + r) / 256);
  const y0 = Math.max(0, Math.floor((c.y - r) / 256)), y1 = Math.min(2 ** zi - 1, Math.floor((c.y + r) / 256));
  const pending: Promise<void>[] = [];

  ctx.save();
  ctx.fillStyle = "#05080b";
  ctx.fillRect(0, 0, w, h);
  ctx.translate(w / 2, h / 2);
  ctx.rotate(-rot);
  ctx.scale(scale, scale);
  ctx.imageSmoothingQuality = "high";
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      const e = getTile(o.src, zi, tx, ty, o.priority);
      const dx = tx * 256 - c.x, dy = ty * 256 - c.y;
      if (e.done && e.ok) {
        ctx.drawImage(e.img, dx, dy, 256.6, 256.6);
        continue;
      }
      if (!e.done) pending.push(new Promise((res) => e.waiters.push(res)));
      if (o.fallback !== false) {
        // parent tiles, up to 4 levels coarser
        for (let k = 1; k <= 4 && zi - k >= 0; k++) {
          const p = getTileIfCached(o.src, zi - k, tx >> k, ty >> k);
          if (p) {
            const f = 256 / 2 ** k;
            const sx = (((tx % 2 ** k) + 2 ** k) % 2 ** k) * f, sy = (ty % 2 ** k) * f;
            ctx.drawImage(p.img, sx, sy, f, f, dx, dy, 256.6, 256.6);
            break;
          }
        }
      }
    }
  }
  ctx.restore();
  return pending.length ? Promise.all(pending).then(() => true) : Promise.resolve(false);
}

function getTileIfCached(src: Source, z: number, x: number, y: number): Entry | null {
  const n = 2 ** z;
  x = ((x % n) + n) % n;
  const e = cache.get(`${src}/${z}/${x}/${y}`);
  return e && e.done && e.ok ? e : null;
}

/** Draw until all tiles are in, redrawing as they arrive. */
export async function drawViewComplete(ctx: CanvasRenderingContext2D, o: ViewOptions, onProgress?: () => void): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const p = drawView(ctx, o);
    onProgress?.();
    let settled = false;
    await Promise.race([p.then(() => (settled = true)), new Promise((r) => setTimeout(r, 8000))]);
    if (settled) { drawView(ctx, o); return; }
  }
}
