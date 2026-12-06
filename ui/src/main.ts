import "./style.css";
import { World, type View } from "./scene/world";
import { DemoFlight, type Fault } from "./demo";

const canvas = document.getElementById("scene") as HTMLCanvasElement;
const hud = document.getElementById("hud")!;
const world = new World(canvas);
const flight = new DemoFlight();

const params = new URLSearchParams(location.search);
world.setMissionTime(Number(params.get("t") ?? 18));
if (params.get("speed")) world.timeScale = Number(params.get("speed"));

hud.innerHTML = `
  <header class="top">
    <h1 class="brand">ECLIPSE//OS</h1>
    <div class="meta">
      <span>MISSION <b>03</b></span>
      <span>T+ <b id="clock">00:00</b></span>
      <span>FLIGHT COMPUTER <b>QNX 8.0</b></span>
      <span id="link">GROUND LINK <b>—</b></span>
    </div>
    <nav class="tabs" aria-label="Views">
      <button class="tab" aria-pressed="true">FLIGHT</button>
      <button class="tab" disabled title="Next step">SCENARIO</button>
      <button class="tab" disabled title="Next step">REPLAY</button>
    </nav>
  </header>
  <div class="middle">
    <aside class="col">
      <section class="panel cut-tr">
        <h2>POWER</h2>
        <div class="big" id="bat">--<small>%</small></div>
        <div class="bar"><i id="batbar"></i><em title="15 % emergency reserve"></em></div>
        <div class="sub" id="power">--</div>
      </section>
      <section class="panel grid2">
        <div><div class="k">TEMP</div><div class="v" id="temp">--</div></div>
        <div><div class="k">STORAGE</div><div class="v" id="store">--</div></div>
        <div><div class="k">IMAGES</div><div class="v" id="imgs">--</div></div>
        <div><div class="k">COMMAND</div><div class="v" id="cmd">--</div></div>
      </section>
      <section class="panel">
        <h2>EVENT STREAM</h2>
        <div class="events" id="events"></div>
      </section>
    </aside>
    <aside class="col">
      <section class="panel shield cut-tl" id="shield">
        <h2>ECLIPSE SHIELD
          <label class="switch"><input type="checkbox" id="shieldOn" checked> ON</label>
        </h2>
        <div class="state" id="sstate">--</div>
        <div class="why" id="swhy">--</div>
      </section>
      <section class="panel">
        <h2>DECISION TIME <span class="tag">deadline 150 ms</span></h2>
        <svg class="spark" viewBox="0 0 260 64" preserveAspectRatio="none" role="img" aria-label="Decision time of the last 60 control steps">
          <line x1="0" y1="6" x2="260" y2="6" stroke="#ff6b6b" stroke-dasharray="3 3" stroke-width="1"></line>
          <polyline id="spark" fill="none" stroke="#5ef2ff" stroke-width="1.8" points=""></polyline>
        </svg>
        <div class="nums">
          <div><b id="late">0</b><span>LATE</span></div>
          <div><b id="worst">--</b><span>WORST MS</span></div>
          <div><b id="rst">0</b><span>RESTARTS</span></div>
        </div>
      </section>
      <section class="panel">
        <h2>INJECT FAULT</h2>
        <button class="fault" data-fault="crash">CRASH PLANNER</button>
        <button class="fault" data-fault="hang">HANG PLANNER</button>
        <button class="fault" data-fault="overload" aria-pressed="false">CPU OVERLOAD ×4</button>
      </section>
    </aside>
  </div>
  <div class="satlabel" id="satlabel" aria-hidden="true"><i></i><span>ECLIPSE-1</span><small id="satsub"></small></div>
  <footer class="bottom">
    <span class="k">ORBIT</span>
    <div class="timeline"><canvas id="tl"></canvas></div>
    <span class="k" id="next">--</span>
    <div class="cams" role="group" aria-label="Camera">
      <button class="tab" data-view="orbit" aria-pressed="true">ORBIT VIEW</button>
      <button class="tab" data-view="chase" aria-pressed="false">CHASE CAM</button>
    </div>
    <span class="tag">demo data</span>
  </footer>`;

const $ = (id: string) => document.getElementById(id)!;

for (const b of hud.querySelectorAll<HTMLButtonElement>("[data-view]")) {
  b.addEventListener("click", () => {
    world.setView(b.dataset.view as View);
    for (const o of hud.querySelectorAll<HTMLButtonElement>("[data-view]")) o.setAttribute("aria-pressed", String(o === b));
  });
}
for (const b of hud.querySelectorAll<HTMLButtonElement>("[data-fault]")) {
  b.addEventListener("click", () => {
    flight.inject(b.dataset.fault as Fault, world.missionMinutes);
    if (b.dataset.fault === "overload") b.setAttribute("aria-pressed", String(flight.overload));
  });
}
($("shieldOn") as HTMLInputElement).addEventListener("change", (e) => {
  flight.shieldOn = (e.target as HTMLInputElement).checked;
  flight.log(world.missionMinutes, flight.shieldOn ? "Shield enabled" : "Shield DISABLED (ablation)", flight.shieldOn ? "good" : "warn");
});

const initialFault = params.get("fault") as Fault | null;
if (initialFault) setTimeout(() => (hud.querySelector(`[data-fault="${initialFault}"]`) as HTMLButtonElement | null)?.click(), 300);
const initialView = params.get("view");
if (initialView === "chase") (hud.querySelector('[data-view="chase"]') as HTMLButtonElement).click();

const fmt = (min: number) => {
  const h = Math.floor(min / 60), m = Math.floor(min % 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
};

// orbit timeline: sunlit (cyan) and shadow (orange) parts of one orbit, with "now"
const tl = $("tl") as HTMLCanvasElement;
function drawTimeline(): void {
  const w = (tl.width = tl.clientWidth * devicePixelRatio), h = (tl.height = tl.clientHeight * devicePixelRatio);
  const g = tl.getContext("2d")!;
  g.clearRect(0, 0, w, h);
  const s = world.state;
  const shadowStart = s.inShadow ? -1 : s.minutesToShadow / world.orbitPeriodMin;
  const shadowLen = 0.355;
  for (let i = 0; i < w; i++) {
    const f = i / w;
    let inS: boolean;
    if (s.inShadow) inS = f < s.minutesToSun / world.orbitPeriodMin;
    else inS = f >= shadowStart && f < shadowStart + shadowLen;
    g.fillStyle = inS ? "rgba(255,138,61,0.55)" : "rgba(94,242,255,0.35)";
    g.fillRect(i, h * 0.35, 1, h * 0.3);
  }
  g.fillStyle = "#fff";
  g.fillRect(0, 0, 2 * devicePixelRatio, h);
}

function render(): void {
  const s = world.state;
  const t = world.missionMinutes;
  flight.step(Math.floor(t), s.inShadow, s.stationVisible);

  $("clock").textContent = fmt(t);
  $("link").innerHTML = s.stationVisible ? `GROUND LINK <b style="color:#5dffb0">SVALBARD</b>` : `GROUND LINK <b>NO CONTACT</b>`;
  $("bat").innerHTML = `${(flight.battery * 100).toFixed(1)}<small>%</small>`;
  ($("batbar") as HTMLElement).style.width = `${flight.battery * 100}%`;
  $("power").textContent = `SOLAR ${flight.solarW.toFixed(1)} W · LOAD ${flight.loadW.toFixed(1)} W · ${s.inShadow ? "ECLIPSE" : "SUNLIT"}`;
  $("temp").textContent = `${flight.tempC.toFixed(1)}°C`;
  $("store").textContent = `${Math.round(flight.storageMB)} MB`;
  $("imgs").textContent = String(flight.images);
  $("cmd").textContent = flight.command;

  const alert = flight.planner !== "ok" || !flight.shieldOn;
  $("shield").classList.toggle("alert", alert);
  if (!flight.shieldOn) {
    $("sstate").textContent = "SHIELD OFF";
    $("swhy").textContent = flight.planner === "ok" ? "Planner commands go out unchecked." : "Planner down. Nothing new is commanded: the last command keeps running.";
  } else if (flight.planner === "ok") {
    $("sstate").textContent = "PLANNER APPROVED";
    $("swhy").textContent = `${flight.command} checked against energy, thermal and storage rules · ${flight.mode}`;
  } else if (flight.stepsSinceFault === 0) {
    $("sstate").textContent = "PLANNER SILENT";
    $("swhy").textContent = "No proposal yet for this step. Shield will decide alone at 130 ms if none arrives.";
  } else {
    $("sstate").textContent = flight.planner === "restarting" ? "RESTARTING PLANNER" : "PLANNER DOWN";
    const last = flight.decisionMs[flight.decisionMs.length - 1] ?? 0;
    $("swhy").textContent = `Shield holds ${flight.command} · decided in ${last.toFixed(1)} ms · ${flight.mode}`;
  }

  const pts = flight.decisionMs.map((ms, i) => `${(i / 59) * 260},${64 - Math.min(ms, 160) / 160 * 58}`).join(" ");
  $("spark").setAttribute("points", pts);
  $("worst").textContent = flight.worstMs.toFixed(1);
  $("late").textContent = String(flight.late);
  $("rst").textContent = String(flight.restarts);
  $("events").innerHTML = flight.events.map((e) => `<div class="${e.level}"><span>${fmt(e.t)}</span>${e.text}</div>`).join("");
  $("satsub").textContent = s.inShadow ? "IN EARTH'S SHADOW" : "SUNLIT";
  $("next").textContent = s.inShadow ? `SUNLIGHT IN ${s.minutesToSun.toFixed(0)} MIN` : `SHADOW IN ${s.minutesToShadow.toFixed(0)} MIN`;
  drawTimeline();
}

function resize(): void {
  world.resize(window.innerWidth, window.innerHeight);
}
window.addEventListener("resize", resize);
resize();
flight.log(0, "mission started, all systems nominal", "good");

let last = performance.now();
let hudTimer = 0;
function frame(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  world.update(dt);
  const lab = $("satlabel") as HTMLElement;
  const sp = world.currentView === "orbit" ? world.satelliteOnScreen(window.innerWidth, window.innerHeight) : null;
  lab.style.display = sp ? "block" : "none";
  if (sp) lab.style.transform = `translate(${sp.x}px, ${sp.y}px)`;
  hudTimer += dt;
  if (hudTimer > 0.1) { hudTimer = 0; render(); }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
render();
