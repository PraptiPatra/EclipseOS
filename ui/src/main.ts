import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./style.css";
import { World, type CameraMode } from "./scene/world";
import { SimClock } from "./astro";
import { Hud } from "./hud/hud";

// URL options (for demos and screenshots): ?date=2026-12-06T10:00:00Z&speed=60&cam=track&noboot
const params = new URLSearchParams(location.search);
const start = params.get("date") ? new Date(params.get("date")!) : new Date();
const clock = new SimClock(start);
clock.speed = Number(params.get("speed") ?? 60);

const world = new World(document.getElementById("scene") as HTMLCanvasElement, start);
world.setMissionStart(start);
world.setMode((params.get("cam") as CameraMode) ?? "track");

const hud = new Hud(world, clock, document.getElementById("hud")!);
hud.boot(params.has("noboot"));

const resize = () => world.resize(innerWidth, innerHeight);
addEventListener("resize", resize);
resize();

let last = performance.now();
function frame(now: number) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  clock.tick(dt);
  world.update(clock.date, dt);
  world.render(now / 1000);
  hud.update(now);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
