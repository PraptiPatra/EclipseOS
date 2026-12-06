// Mission Control HUD. Everything on screen comes from one of three places, labelled as such:
//   real:      orbit geometry, Sun, Earth rotation, ground stations, satellite catalogue, imagery
//   modelled:  power, attitude, link budget (simple physical models)
//   demo:      flight-software state (Shield, planner, QNX process table), until the backend is wired
import * as THREE from "three";
import type { World, CameraMode } from "../scene/world";
import type { SimClock } from "../astro";
import { STATIONS } from "../scene/layers";
import { DemoFlight } from "../demo";
import { FaultEngine } from "../faults/engine";
import type { Effect } from "../faults/scenarios";
import { AlertLayer } from "./alert";
import { Echo } from "./echo";
import { Sfx } from "./sfx";
import { LabView, catalogHtml, traceHtml, stripHtml } from "./lab";
import { QnxView, qnxHtml } from "./qnx";
import { LiveLab, outHtml, stripHtml as liveStripHtml } from "../live/view";
import { Payload, markReceived, type Scene } from "../imagery/payload";
import { Feed } from "../imagery/feed";
import { Viewer } from "../imagery/viewer";
import { LandMask, describePlace, formatLatLon } from "../imagery/geo";
import { stats as tileStats } from "../imagery/tiles";
import { forecast, type Forecast } from "../predict";
import { MiniMap } from "./minimap";
import { Timeline } from "./timeline";

const pad = (n: number, w = 2) => String(Math.floor(n)).padStart(w, "0");
const hms = (s: number) => `${pad(s / 3600)}:${pad((s % 3600) / 60)}:${pad(s % 60)}`;
const D2R = Math.PI / 180;

export class Hud {
  private root: HTMLElement;
  private flight = new DemoFlight();
  private payload: Payload;
  private feed = new Feed();
  private viewer: Viewer;
  private minimap: MiniMap;
  private timeline = new Timeline();
  private fc: Forecast | null = null;
  private fcAt = -1e15;
  private lastMin = -1;
  private lastCapture = -1e15;
  private captureTimes: number[] = [];
  private autoTask = true;
  private prevRange = 0;
  private sub = "EPS";
  private labels: { sat: HTMLElement; iss: HTMLElement; stations: HTMLElement[] };
  private lastSimMs = 0;
  private dl: HTMLCanvasElement;
  private seeded = false;
  private showLabels = true;
  readonly engine = new FaultEngine();
  private alert = new AlertLayer();
  private lab!: LabView;
  private qnx!: QnxView;
  private view: "flight" | "lab" | "qnx" = "flight";
  private prot = true;
  private lastNow = 0;
  private msAcc = 0;
  /** ?labrate=3 plays scenarios faster (for recording and tests). */
  private labRate = Number(new URLSearchParams(location.search).get("labrate") ?? 1) || 1;
  private before: { speed: number; cam: CameraMode; battery: number; tempC: number } | null = null;
  readonly echo = new Echo();
  readonly sfx = new Sfx();
  private live!: LiveLab;
  private labMode: "guided" | "custom" = "guided";
  private liveBefore: { battery: number; tempC: number } | null = null;
  private greeted = new Set<string>();
  private q = <T extends HTMLElement = HTMLElement>(s: string) => this.root.querySelector(s) as T;

  constructor(private world: World, private clock: SimClock, root: HTMLElement) {
    this.root = root;
    const land = new LandMask();
    this.payload = new Payload(land);
    this.viewer = new Viewer(() => this.payload.received);
    this.minimap = new MiniMap(world.orbit);
    this.payload.onEvent = (text, level) => this.flight.log(this.met(), text, level);
    this.payload.onChange = () => this.renderArchive();
    root.innerHTML = this.template();
    this.q("#feedSlot").appendChild(this.feed.el);
    this.q("#mapSlot").appendChild(this.minimap.el);
    this.q("#tlSlot").appendChild(this.timeline.el);
    this.dl = this.q<HTMLCanvasElement>("#dlCanvas");
    this.labels = {
      sat: this.mk(`<i></i><b>ECLIPSE-1</b><small></small>`, "lbl lbl-sat"),
      iss: this.mk(`<i></i><b>ISS</b>`, "lbl lbl-iss"),
      stations: STATIONS.map((s) => this.mk(`<i></i><b>${s.name.toUpperCase()}</b>`, "lbl lbl-gs")),
    };
    this.lab = new LabView(this.engine, root);
    this.qnx = new QnxView(root);
    root.dataset.labmode = "guided";
    // Custom Run: the real flight software flies the mission; its output drives the satellite and the alerts
    this.live = new LiveLab(root, {
      start: () => {
        if (this.engine.active) this.resetFault();
        const f = this.flight;
        this.liveBefore ??= { battery: f.battery, tempC: f.tempC };
        f.scripted = true;
      },
      row: (r) => {
        const f = this.flight;
        f.battery = Math.max(0.005, r.soc_true / 100);
        f.tempC = r.temp_true;
        f.mode = (["NOMINAL", "DEGRADED", "SAFE"].includes(r.mode ?? "") ? r.mode : "NOMINAL") as typeof f.mode;
        f.decidedBy = r.source.startsWith("shield") ? "shield" : r.source === "core_approved" ? "planner" : "none";
        f.planner = r.planner_alive === false ? "hung" : "ok";
        f.shieldOn = r.source !== "unchecked";
        f.command = r.action;
        if (r.e2e_ms !== undefined) { f.decisionMs.push(r.e2e_ms); if (f.decisionMs.length > 60) f.decisionMs.shift(); }
      },
      fault: (spec) => this.sfx.play(spec.sfx, { cooldown: 0.5 }),
      detected: () => this.sfx.play("detect", { cooldown: 1.5 }),
      end: (s) => {
        this.restoreLive();
        this.sfx.play(Number(s.brownout_min) > 0 ? "loss" : "recover", { cooldown: 0 });
        this.echo.say("custom.done");
      },
      say: (k) => { this.echo.stop(); this.echo.say(k); },
    });
    // ECHO narrates: the intro, every step, the outcome. The engine waits for it between steps.
    const tag = () => `${this.engine.active!.id}.${this.engine.protectedMode ? "p" : "u"}`;
    this.engine.gate = () => this.echo.busy;
    this.alert.sfx = this.sfx;
    this.engine.onStart = () => {
      this.echo.stop();
      this.echo.preload(tag() + ".");
      this.echo.say(`${tag()}.intro`);
    };
    this.engine.onStep = (st) => {
      this.flight.log(this.met(), st.text, st.kind === "fail" || st.kind === "fault" ? "warn" : st.kind === "recover" ? "good" : "info");
      this.echo.say(`${tag()}.${this.engine.steps.indexOf(st)}`);
      // one sound for the moment the failure hits, one when Shield catches it; nothing else per step
      if (st.kind === "fault") this.sfx.play(`fault.${this.engine.active!.id}`, { cooldown: 0.5 });
      if (st.kind === "detect" && this.engine.protectedMode) this.sfx.play("detect", { cooldown: 1 });
    };
    this.engine.onDone = () => {
      this.echo.say(`${tag()}.end`);
      const o = this.engine.outcome!;
      this.alert.outcome(o.status, o.headline, o.status === "RECOVERED" ? "good" : o.status === "MISSION LOSS" ? "bad" : "warn");
      this.alert.slowmo(null);
    };
    this.bind();
    this.flight.log(0, "acquisition of signal, telemetry nominal", "good");
  }

  private mk(html: string, cls: string): HTMLElement {
    const e = document.createElement("div");
    e.className = cls;
    e.innerHTML = html;
    e.setAttribute("aria-hidden", "true");
    this.root.appendChild(e);
    return e;
  }

  private met(): number { return this.clock.met / 60; }

  private template(): string {
    const subtabs = ["EPS", "ADCS", "COMMS", "OBC"].map((t) => `<button class="stab" data-sub="${t}" aria-pressed="${t === "EPS"}">${t}</button>`).join("");
    const cams: [CameraMode, string][] = [["earth", "GLOBE"], ["track", "SATELLITE"], ["cinematic", "CINEMATIC"], ["chase", "CHASE"]];
    const layerNames = [["grid", "Lat/lon grid"], ["stations", "Ground stations"], ["track", "Ground track"], ["orbit", "Orbit"], ["footprint", "Sensor footprint"], ["terminator", "Day/night line"], ["catalog", "All satellites"], ["labels", "Labels"]];
    return `
    <header class="bar">
      <div class="brand"><span class="logo"></span><div><b>ECLIPSE<em>OS</em></b><small>MISSION CONTROL · ECLIPSE-1</small></div></div>
      <nav class="views" aria-label="Screens">
        <button data-view="flight" aria-pressed="true">FLIGHT</button>
        <button data-view="lab" aria-pressed="false"><i class="vdot"></i>ANOMALY LAB</button>
        <button data-view="qnx" aria-pressed="false">QNX INSIDE</button>
      </nav>
      <div class="clock">
        <div title="" id="utcBox"><small>UTC</small><b id="utc">--</b></div>
        <div><small>MET</small><b id="met">--</b></div>
      </div>
      <div class="status" id="status"></div>
      <div class="warp" role="group" aria-label="Time warp">
        <button data-speed="0" title="Pause (space)">❚❚</button>
        <button data-speed="1">1×</button><button data-speed="10">10×</button>
        <button data-speed="60">60×</button><button data-speed="300">300×</button>
      </div>
      <button class="mute" id="mute" aria-pressed="false" title="Alarm sound on/off">♪</button>
    </header>

    <aside class="col left">
      <section class="panel" data-only="flight">
        <h2>VEHICLE STATE <span class="src">REAL GEOMETRY</span></h2>
        <div class="kv4">
          <div><small>LAT</small><b id="lat">--</b></div><div><small>LON</small><b id="lon">--</b></div>
          <div><small>ALT</small><b id="alt">--</b></div><div><small>VEL</small><b id="vel">--</b></div>
        </div>
        <div class="place" id="place">--</div>
        <div class="sunrow"><span class="dot" id="sunDot"></span><b id="sunState">--</b><span id="sunNext">--</span></div>
        <div class="kv3">
          <div><small>BETA</small><b id="beta">--</b></div>
          <div><small>ORBIT</small><b id="orbit">--</b></div>
          <div><small>PERIOD</small><b>${(this.world.orbit.periodS / 60).toFixed(1)} m</b></div>
        </div>
      </section>

      <section class="panel" data-only="flight">
        <nav class="stabs" role="group" aria-label="Subsystem">${subtabs}</nav>
        <div id="subBody" class="subbody"></div>
      </section>

      <section class="panel shield" id="shield" data-only="flight">
        <h2>ECLIPSE SHIELD <span class="src">DEMO</span>
          <label class="switch"><input type="checkbox" id="shieldOn" checked><span></span></label>
        </h2>
        <div class="sstate" id="sstate">--</div>
        <div class="swhy" id="swhy">--</div>
        <button class="cta" data-goto="lab"><span>SIMULATE A FAILURE</span><small>10 scenarios · Anomaly Lab →</small></button>
        <svg class="spark" viewBox="0 0 260 46" preserveAspectRatio="none" role="img" aria-label="Decision time of the last 60 control steps">
          <line x1="0" y1="6.6" x2="260" y2="6.6" class="deadline"></line>
          <polyline id="spark" points=""></polyline>
        </svg>
        <div class="kv3 tight">
          <div><small>WORST</small><b id="worst">--</b></div>
          <div><small>LATE</small><b id="late">0</b></div>
          <div><small>RESTARTS</small><b id="rst">0</b></div>
        </div>
      </section>
      ${catalogHtml(this.engine)}
    </aside>

    <aside class="col right">
      <section class="panel" data-only="flight">
        <h2>PAYLOAD · LIVE NADIR <span class="src">REAL IMAGERY</span></h2>
        <div id="feedSlot" class="feedslot"></div>
        <div class="feedbar">
          <span id="feedSrc">--</span>
          <label class="chk"><input type="checkbox" id="autoTask" checked> AUTO-TASK</label>
          <button id="capture" class="primary">CAPTURE</button>
        </div>
      </section>

      <section class="panel" data-only="flight">
        <h2>DOWNLINK <span id="dlState" class="src">NO CONTACT</span></h2>
        <div class="dlrow">
          <canvas id="dlCanvas" width="192" height="192"></canvas>
          <div class="dlinfo">
            <b id="dlName">—</b>
            <div class="prog"><i id="dlBar"></i></div>
            <div class="kv2">
              <div><small>RATE</small><b id="dlRate">--</b></div>
              <div><small>Eb/N0</small><b id="dlEb">--</b></div>
              <div><small>PACKETS</small><b id="dlPk">--</b></div>
              <div><small>QUEUE</small><b id="dlQ">--</b></div>
            </div>
          </div>
        </div>
        <div class="nextpass" id="nextPass">--</div>
      </section>

      <section class="panel grow" data-only="flight">
        <h2>GROUND ARCHIVE <span id="archCount" class="src">0</span></h2>
        <div class="archive" id="archive"><p class="empty">Scenes appear here once they are downlinked to a ground station.</p></div>
      </section>
      ${traceHtml()}
      ${outHtml()}
    </aside>

    <footer class="dock">
      <div id="mapSlot" class="mapslot" data-only="flight"></div>
      <div class="dockmid" data-only="flight">
        <div id="tlSlot" class="tlslot"></div>
        <div class="dockrow">
          <div class="seg" role="group" aria-label="Camera">${cams.map(([m, l], i) => `<button data-cam="${m}" title="Key ${i + 1}">${l}</button>`).join("")}</div>
          <details class="layers"><summary>LAYERS</summary><div>${layerNames.map(([k, l]) => `<label><input type="checkbox" data-layer="${k}" checked> ${l}</label>`).join("")}</div></details>
          <span class="credit">Imagery: Sentinel-2 cloudless by EOX (Copernicus) · NASA GIBS, Blue Marble, Black Marble · NASA SVS stars · CelesTrak TLEs</span>
        </div>
      </div>
      ${stripHtml()}
      ${liveStripHtml()}
      <div class="events" id="events" aria-live="polite"></div>
    </footer>
    ${qnxHtml()}`;
  }

  private bind(): void {
    this.root.querySelectorAll<HTMLButtonElement>("[data-speed]").forEach((b) => b.addEventListener("click", () => this.setSpeed(Number(b.dataset.speed))));
    this.root.querySelectorAll<HTMLButtonElement>("[data-cam]").forEach((b) => b.addEventListener("click", () => this.setCam(b.dataset.cam as CameraMode)));
    this.root.querySelectorAll<HTMLButtonElement>(".stab").forEach((b) => b.addEventListener("click", () => {
      this.sub = b.dataset.sub!;
      this.root.querySelectorAll(".stab").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    }));
    this.root.querySelectorAll<HTMLInputElement>("[data-layer]").forEach((c) => c.addEventListener("change", () => {
      if (c.dataset.layer === "labels") this.showLabels = c.checked;
      else this.world.layers.setVisible(c.dataset.layer!, c.checked);
    }));
    this.q<HTMLInputElement>("#shieldOn").addEventListener("change", (e) => {
      this.flight.shieldOn = (e.target as HTMLInputElement).checked;
      this.flight.log(this.met(), this.flight.shieldOn ? "Shield enabled" : "Shield DISABLED (ablation)", this.flight.shieldOn ? "good" : "warn");
    });
    // start fetching a failure's narration as soon as the pointer is on its card
    this.root.addEventListener("pointerover", (e) => {
      const c0 = (e.target as HTMLElement).closest<HTMLElement>("[data-fault]");
      if (c0) this.sfx.load(`fault.${c0.dataset.fault}`);
      const c = (e.target as HTMLElement).closest<HTMLElement>("[data-fault], [data-try]");
      if (c) this.echo.preload(`${c.dataset.fault ?? c.dataset.try}.`);
    });
    this.root.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const lm = t.closest<HTMLElement>("[data-labmode]");
      if (lm) this.setLabMode(lm.dataset.labmode as "guided" | "custom");
      const v = t.closest<HTMLElement>("[data-view]");
      if (v) this.setView(v.dataset.view as "flight" | "lab" | "qnx");
      const go = t.closest<HTMLElement>("[data-goto]");
      if (go) this.setView(go.dataset.goto as "lab");
      const f = t.closest<HTMLElement>("[data-fault]");
      if (f) this.startFault(f.dataset.fault!, this.prot);
      const tr = t.closest<HTMLElement>("[data-try]");
      if (tr) { this.setView("lab"); this.startFault(tr.dataset.try!, true); }
      const pr = t.closest<HTMLElement>("[data-prot]");
      if (pr) this.setProt(pr.dataset.prot === "1");
      const act = t.closest<HTMLElement>("[data-act]")?.dataset.act;
      const cur = this.engine.active?.id;
      if (act === "reset") this.resetFault();
      if (act === "again" && cur) this.startFault(cur, this.engine.protectedMode);
      if (act === "compare" && cur) { this.setProt(!this.engine.protectedMode); this.startFault(cur, this.prot); }
    });
    this.q("#mute").addEventListener("click", () => {
      this.alert.muted = !this.alert.muted;
      this.echo.setMuted(this.alert.muted);
      this.sfx.setMuted(this.alert.muted);
      this.q("#mute").setAttribute("aria-pressed", String(this.alert.muted));
      this.q("#mute").textContent = this.alert.muted ? "♪̸" : "♪";
    });
    this.q<HTMLInputElement>("#autoTask").addEventListener("change", (e) => (this.autoTask = (e.target as HTMLInputElement).checked));
    this.q("#capture").addEventListener("click", () => this.capture("operator request"));
    this.q("#archive").addEventListener("click", (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>("[data-seq]");
      if (!el) return;
      const s = this.payload.scenes.find((x) => x.seq === Number(el.dataset.seq));
      if (s) this.viewer.open(s);
    });
    addEventListener("keydown", (e) => {
      if (this.viewer.isOpen || (e.target as HTMLElement).tagName === "INPUT") return;
      if (e.key === " ") { e.preventDefault(); this.setSpeed(this.clock.paused ? 60 : 0); }
      const cams: CameraMode[] = ["earth", "track", "cinematic", "chase"];
      if (e.key >= "1" && e.key <= "4") this.setCam(cams[Number(e.key) - 1]);
      if (e.key === "c") this.capture("operator request");
      if (e.key === "Escape" && this.engine.active) this.resetFault();
    });
    this.setSpeed(this.clock.speed);
    this.setCam(this.world.mode);
    const v = new URLSearchParams(location.search).get("view");
    this.setView(v === "lab" || v === "qnx" ? v : "flight");
  }

  setView(v: "flight" | "lab" | "qnx"): void {
    this.view = v;
    this.root.dataset.view = v;
    this.root.querySelectorAll<HTMLElement>("nav.views [data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === v)));
    // the camera feed moves into the lab, where some failures show up on it
    (v === "lab" ? this.q("#labFeedSlot") : this.q("#feedSlot")).appendChild(this.feed.el);
    document.body.dataset.view = v;
    // ECHO introduces each screen the first time it is opened
    if (v === "flight") { if (!this.engine.running) this.echo.stop(); }
    else if (!this.greeted.has(v) && !this.engine.active) { this.greeted.add(v); this.echo.stop(); this.echo.say(`${v}.hello`); }
  }

  private setLabMode(m: "guided" | "custom"): void {
    if (m === this.labMode) return;
    this.labMode = m;
    this.root.dataset.labmode = m;
    this.root.querySelectorAll<HTMLElement>("[data-labmode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.labmode === m)));
    if (m === "custom") {
      if (this.engine.active) this.resetFault();
      this.echo.stop();
      if (!this.greeted.has("custom")) { this.greeted.add("custom"); this.echo.say("custom.hello"); }
      void this.live.refresh();
    } else {
      this.live.stop();
      this.restoreLive();
    }
  }

  private restoreLive(): void {
    const f = this.flight, b = this.liveBefore;
    if (!b) return;
    f.scripted = false; f.battery = b.battery; f.tempC = b.tempC;
    f.mode = "NOMINAL"; f.decidedBy = "planner"; f.planner = "ok"; f.shieldOn = true; f.command = "IMAGE";
    this.liveBefore = null;
  }

  private setProt(p: boolean): void {
    this.prot = p;
    this.root.querySelectorAll<HTMLElement>("[data-prot]").forEach((b) => b.setAttribute("aria-pressed", String((b.dataset.prot === "1") === p)));
  }

  /** Inject an anomaly: slow time down, frame the satellite, let the engine drive the state. */
  startFault(id: string, prot: boolean): void {
    if (this.labMode === "custom") this.setLabMode("guided");
    if (this.engine.active && !this.engine.settled) this.restoreBefore(false);
    const f = this.flight;
    // remember normal flight only once: a "compare" or "run again" must not record the 2x slow motion as normal
    if (!this.before) this.before = { speed: this.clock.paused ? 0 : this.clock.speed, cam: this.world.mode, battery: f.battery, tempC: f.tempC };
    else { f.battery = this.before.battery; f.tempC = this.before.tempC; }
    this.engine.start(id, prot);
    const sc = this.engine.active!;
    f.scripted = true;
    f.shieldOn = prot;
    this.q<HTMLInputElement>("#shieldOn").checked = prot;
    this.setSpeed(2);
    if (sc.cam !== "keep") this.setCam(sc.cam);
    this.alert.outcome(null);
    this.alert.slowmo(sc.slowmo ?? null);
    this.root.querySelectorAll<HTMLElement>("[data-fault]").forEach((b) => b.classList.toggle("on", b.dataset.fault === id));
    f.log(this.met(), `ANOMALY LAB: ${sc.title} (${prot ? "QNX + Shield" : "unprotected"})`, "warn");
  }

  private restoreBefore(full: boolean): void {
    const f = this.flight, b = this.before;
    f.scripted = false;
    f.planner = "ok"; f.decidedBy = "planner"; f.mode = "NOMINAL"; f.command = "IMAGE"; f.late = 0;
    f.shieldOn = true;
    this.q<HTMLInputElement>("#shieldOn").checked = true;
    if (b) { f.battery = b.battery; f.tempC = b.tempC; }
    if (full && b) { this.setSpeed(b.speed); }
  }

  /** The run has played out: hand the satellite back to normal flight, keep the trace on screen. */
  private settleFault(): void {
    const b = this.before;
    this.restoreBefore(true);
    if (b) this.setCam(b.cam);
    this.clearFx();
    this.alert.set(0);
    this.alert.slowmo(null);
    this.alert.outcome(null); // the result stays in the trace panel
    this.engine.settled = true;
    this.before = null; // normal flight is restored; the next run records it afresh
    this.flight.log(this.met(), "scenario ended, satellite back to nominal flight", "good");
    this.echo.say("lab.nominal");
  }

  private clearFx(): void {
    Object.assign(this.world.fx, { attErrDeg: 0, jitterDeg: 0, wingDamage: 0, heat: 0, flash: 0, glare: 0, link: "ok" });
  }

  resetFault(): void {
    if (!this.engine.active) return;
    const wasRunning = !this.engine.settled;
    this.echo.stop();
    if (wasRunning) this.echo.say("lab.abort");
    const b = this.before;
    if (!this.engine.settled) { this.restoreBefore(true); if (b) this.setCam(b.cam); }
    this.engine.reset();
    this.before = null;
    this.alert.set(0);
    this.alert.slowmo(null);
    this.alert.outcome(null);
    this.clearFx();
    this.root.querySelectorAll<HTMLElement>("[data-fault]").forEach((b) => b.classList.remove("on"));
    this.flight.log(this.met(), "anomaly cleared, systems nominal", "good");
  }

  /** Apply the running scenario to the satellite, the power model and the screen. */
  private applyFault(dtReal: number, inShadow: boolean): Effect | null {
    const eng = this.engine;
    if (!eng.active || eng.settled) return null;
    eng.tick(dtReal * this.labRate);
    // hold the end state long enough to read it (a lost satellite tumbles a little longer), then go back to normal
    const hold = eng.outcome?.status === "MISSION LOSS" ? 8 : 5;
    if (eng.done && eng.t > eng.duration + hold && !this.echo.busy) { this.settleFault(); return null; }
    const e = eng.effect, f = this.flight, b = this.before!;
    const fx = this.world.fx;
    fx.attErrDeg = e.attErr ?? 0; fx.jitterDeg = e.jitter ?? 0; fx.wingDamage = e.wingDamage ?? 0;
    fx.heat = e.heat ?? 0; fx.flash = e.flash ?? 0; fx.glare = e.glare ?? 0; fx.link = e.link ?? "ok";
    // a lost satellite has no attitude control: it drifts into a slow tumble
    if (eng.done && eng.outcome?.status === "MISSION LOSS") fx.attErrDeg += (eng.t - eng.duration) * 9;
    if (e.battery !== undefined) f.battery = Math.max(0.01, Math.min(1, b.battery + e.battery));
    f.solarW = inShadow ? 0 : 31.5 * (e.solarScale ?? 1);
    if (e.loadW !== undefined) f.loadW = e.loadW;
    if (e.tempC !== undefined) f.tempC = e.tempC;
    f.planner = e.planner ?? "ok";
    f.decidedBy = e.decidedBy ?? "planner";
    if (e.command) f.command = e.command;
    if (e.mode) f.mode = e.mode;
    f.late = e.late ?? 0;
    this.msAcc += dtReal;
    if (this.msAcc > 0.25) {
      this.msAcc = 0;
      f.decisionMs.push(e.decisionMs === null ? 165 : e.decisionMs ?? 1.5);
      if (f.decisionMs.length > 60) f.decisionMs.shift();
    }
    this.alert.set(e.alert, e.banner);
    return e;
  }

  setSpeed(s: number): void {
    this.clock.paused = s === 0;
    if (s > 0) this.clock.speed = s;
    this.root.querySelectorAll<HTMLButtonElement>("[data-speed]").forEach((b) => {
      const v = Number(b.dataset.speed);
      b.setAttribute("aria-pressed", String(v === 0 ? this.clock.paused : !this.clock.paused && v === this.clock.speed));
    });
  }

  setCam(m: CameraMode): void {
    this.world.setMode(m);
    this.root.querySelectorAll<HTMLButtonElement>("[data-cam]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.cam === m)));
  }

  // ---- geometry helpers --------------------------------------------------------------------
  private sunElevAtNadir(): number {
    return Math.asin(THREE.MathUtils.clamp(this.world.satPos.clone().normalize().dot(this.world.sun), -1, 1)) / D2R;
  }
  private heading(): number {
    const s = this.world.state;
    const p = new THREE.Vector3();
    const d = new Date(this.clock.ms + 5000);
    this.world.orbit.state(d, p);
    const [x, y, z] = [p.x, -p.z, p.y];
    const r = Math.hypot(x, y, z);
    const lat2 = Math.asin(z / r);
    const lon2 = Math.atan2(y, x) - (this.world.earth.spin.rotation.y + (5 / 86164) * Math.PI * 2);
    const lat1 = s.lat * D2R, lon1 = s.lon * D2R;
    const dl = lon2 - lon1;
    return Math.atan2(Math.sin(dl) * Math.cos(lat2), Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dl));
  }

  private capture(reason: string, at?: { t: Date; lat: number; lon: number; sunElev: number; orbit: number }): Scene | null {
    const s = this.world.state;
    const o = at ?? { t: this.clock.date, lat: s.lat, lon: s.lon, sunElev: this.sunElevAtNadir(), orbit: s.orbitNumber };
    const sc = this.payload.capture({ ...o, reason });
    if (sc) { this.lastCapture = o.t.getTime(); this.captureTimes.push(o.t.getTime()); }
    return sc;
  }

  /** Scenes from the previous two orbits, already on the ground when the session opens. */
  private async seedArchive(): Promise<void> {
    this.seeded = true;
    const orbit = this.world.orbit;
    const now = this.clock.ms;
    const p = new THREE.Vector3(), sun = new THREE.Vector3();
    const picks: { t: Date; lat: number; lon: number; sunElev: number; orbit: number }[] = [];
    const { sunDirection, subPoint } = await import("../astro");
    let lastT = -1e15;
    for (let k = 2 * orbit.periodS; k > 600 && picks.length < 4; k -= 30) {
      const t = new Date(now - k * 1000);
      orbit.state(t, p);
      sunDirection(t, sun);
      const el = Math.asin(p.clone().normalize().dot(sun)) / D2R;
      if (el < 18) continue;
      const sp = subPoint(p, t);
      if (!this.payload.isLand(sp.lat, sp.lon)) continue;
      if (t.getTime() - lastT < 14 * 60_000) continue;
      if (describePlace(sp.lat, sp.lon).km > 400 && picks.length < 2) continue;
      lastT = t.getTime();
      picks.push({ t, lat: sp.lat, lon: sp.lon, sunElev: el, orbit: Math.max(1, this.world.state.orbitNumber - Math.ceil(k / orbit.periodS)) });
    }
    const log = this.payload.onEvent;
    this.payload.onEvent = undefined;   // history, not live events
    for (const pk of picks) {
      let sc: Scene | null = null;
      while (!(sc = this.capture("pre-planned (previous orbit)", pk))) await new Promise((r) => setTimeout(r, 300));
      while (sc.state === "processing") await new Promise((r) => setTimeout(r, 200));
      if (sc.state === "stored") markReceived(sc, STATIONS[(sc.seq * 4) % STATIONS.length].name, new Date(pk.t.getTime() + 22 * 60_000));
    }
    this.payload.onEvent = log;
    this.flight.log(this.met(), `ground archive: ${picks.length} scenes from previous orbits`, "info");
    this.renderArchive();
  }

  // ---- per frame ---------------------------------------------------------------------------
  update(nowMs: number): void {
    const w = this.world, s = w.state, f = this.flight, date = this.clock.date;
    const simMs = this.clock.ms;
    const dtSim = Math.max(0, (simMs - this.lastSimMs) / 1000);
    this.lastSimMs = simMs;
    const metMin = this.met();
    const inShadow = s.sunlit < 0.5;
    this.echo.idle = this.view === "lab" && this.labMode === "custom"
      ? (this.live.running ? { label: "MONITORING", prompt: "" } : { label: "SET YOUR NUMBERS", prompt: "Choose failures and numbers on the left, then press RUN." })
      : this.view === "lab"
      ? (this.engine.running ? { label: "MONITORING", prompt: "" } : { label: "SELECT AN ANOMALY", prompt: "Select an anomaly on the left to begin." })
      : this.view === "qnx" ? { label: "READY", prompt: "Press TRY IT on any feature to see it in action." }
      : { label: "READY", prompt: "Open the Anomaly Lab at the top to break something." };
    this.echo.update(nowMs, this.view !== "flight" || this.engine.running || this.echo.speaking);
    const sunElev = this.sunElevAtNadir();

    if (!this.seeded && performance.now() > 2500) this.seedArchive();
    const dtReal = this.lastNow ? Math.min(0.1, (nowMs - this.lastNow) / 1000) : 0;
    this.lastNow = nowMs;
    const fe = this.applyFault(dtReal, inShadow);
    this.live.update(dtReal, nowMs);
    if (!fe) this.alert.set(this.live.alert.level, this.live.alert.text || undefined);

    // flight model, one control step per mission minute
    const m = Math.floor(metMin);
    if (m !== this.lastMin) {
      this.lastMin = m;
      f.storageMB = this.payload.storedMB;
      f.step(metMin, inShadow, !!s.bestContact);
    }
    // imaging: the planner asks for IMAGE; the payload takes a scene over sunlit land every 5 min
    const imaging = f.command === "IMAGE" && sunElev > 8 && this.payload.isLand(s.lat, s.lon);
    if (this.autoTask && imaging && !this.payload.processing && simMs - this.lastCapture > 5 * 60_000) this.capture("planner: daylight over land");
    this.payload.step(date, dtSim, s.bestContact && fe?.link !== "lost" ? { name: s.bestContact.name, elevation: s.bestContact.elevation, rangeKm: s.bestContact.rangeKm } : null, f.command === "DOWNLINK");

    if (Math.abs(simMs - this.fcAt) > 5 * 60_000) {
      this.fcAt = simMs;
      this.fc = forecast(w.orbit, new Date(simMs - 20 * 60_000), 3.2, (a, b) => this.payload.isLand(a, b), 30);
    }

    // header
    const iso = date.toISOString();
    this.text("#utc", iso.slice(11, 19));
    this.q("#utcBox").title = iso.slice(0, 10);
    this.text("#met", hms(this.clock.met));
    this.text("#orbit", String(s.orbitNumber));
    const link = this.payload.link;
    this.q("#status").innerHTML = [
      this.pill("LINK", s.bestContact ? (link.active ? "ok" : "info") : "off", s.bestContact ? s.bestContact.id : "LOS"),
      this.pill("PWR", f.battery < 0.3 ? "warn" : "ok", `${Math.round(f.battery * 100)}%`),
      this.pill("SHIELD", !f.shieldOn ? "warn" : f.decidedBy === "shield" ? "alert" : "ok", !f.shieldOn ? "OFF" : f.decidedBy === "shield" ? "ACTING" : "ARMED"),
      this.pill("MODE", f.mode === "NOMINAL" ? "ok" : f.mode === "LOST" || f.mode === "REBOOT" ? "alert" : "warn", f.mode),
    ].join("");

    // vehicle
    this.text("#lat", `${Math.abs(s.lat).toFixed(2)}° ${s.lat >= 0 ? "N" : "S"}`);
    this.text("#lon", `${Math.abs(s.lon).toFixed(2)}° ${s.lon >= 0 ? "E" : "W"}`);
    this.text("#alt", `${s.altKm.toFixed(1)} km`);
    this.text("#vel", `${s.speedKms.toFixed(3)} km/s`);
    this.text("#place", describePlace(s.lat, s.lon).label);
    this.text("#beta", `${s.betaDeg.toFixed(1)}°`);
    this.text("#sunState", inShadow ? "ECLIPSE" : "SUNLIGHT");
    this.text("#sunNext", `${inShadow ? "sunrise" : "eclipse"} in ${s.minutesToShadow.toFixed(1)} min`);
    this.q("#sunDot").className = `dot ${inShadow ? "dark" : "sun"}`;

    this.renderSub(dtSim, fe);
    this.renderShield();

    // payload feed
    this.feed.update({ lat: s.lat, lon: s.lon, heading: this.heading(), sunElev, speed: this.clock.paused ? 1 : this.clock.speed, imaging: this.payload.processing, t: date, altKm: s.altKm, noise: fe?.feedNoise ?? 0 }, nowMs);
    this.text("#labFeedSrc", (fe?.feedNoise ?? 0) > 0.5 ? "NO SIGNAL" : "LIVE");

    // anomaly lab and QNX views
    const cpuBase = 20 + Math.random() * 4;
    this.lab.sample(dtReal, {
      battery: f.battery,
      att: fe?.attErr !== undefined ? fe.attErr + Math.abs((Math.random() - 0.5) * (fe.jitter ?? 0)) : 0.01 + Math.random() * 0.006,
      cpu: fe?.cpu ?? cpuBase,
      ms: fe ? (fe.decisionMs === undefined ? 1.5 + Math.random() : fe.decisionMs) : 1.2 + Math.random() * 1.2,
    });
    if (this.view === "lab") this.lab.render();
    if (this.view === "qnx") this.qnx.update(fe, nowMs);
    this.q(".vdot").className = `vdot ${fe && fe.alert ? `l${fe.alert}` : ""}`;
    this.text("#feedSrc", sunElev < -6 ? "VIIRS night · NASA" : "Sentinel-2 · EOX");

    this.renderDownlink();
    this.minimap.draw(date, w.sun, s, new Set(s.contacts.map((c) => c.index)));
    this.timeline.draw(this.fc, simMs, this.captureTimes);
    this.renderEvents();
    this.renderLabels();
    void tileStats;
  }

  private text(sel: string, t: string): void {
    const e = this.q(sel);
    if (e && e.textContent !== t) e.textContent = t;
  }

  private pill(k: string, cls: string, v: string): string {
    return `<span class="pill ${cls}"><small>${k}</small>${v}</span>`;
  }

  private renderSub(dtSim: number, fe: Effect | null): void {
    const f = this.flight, s = this.world.state, L = this.payload.link;
    const t = this.clock.ms / 1000;
    let html = "";
    if (this.sub === "EPS") {
      const net = f.solarW - f.loadW;
      html = `
        <div class="bigrow"><b class="big">${(f.battery * 100).toFixed(1)}<small>%</small></b><span>BATTERY · 40 Wh Li-ion</span></div>
        <div class="meter"><i style="width:${f.battery * 100}%"></i><em style="left:15%" title="Emergency reserve 15 %"></em><em style="left:30%" title="Low-power threshold 30 %"></em></div>
        <div class="kv3">
          <div><small>SOLAR</small><b>${f.solarW.toFixed(1)} W</b></div>
          <div><small>LOAD</small><b>${f.loadW.toFixed(1)} W</b></div>
          <div><small>NET</small><b class="${net < 0 ? "neg" : "pos"}">${net >= 0 ? "+" : ""}${net.toFixed(1)} W</b></div>
          <div><small>BUS</small><b>${(7.4 + f.battery * 1.0).toFixed(2)} V</b></div>
          <div><small>TEMP</small><b>${f.tempC.toFixed(1)} °C</b></div>
          <div><small>STORAGE</small><b>${(this.payload.storedMB / 1000).toFixed(2)} GB</b></div>
        </div>`;
    } else if (this.sub === "ADCS") {
      const err = fe?.attErr ?? 0.008 + 0.004 * Math.abs(Math.sin(t * 0.37));
      const id = fe ? this.engine.active?.id : undefined;
      const rw = [1, 2, 3, 4].map((k) => (id === "wheel" && k === 3 ? 0 : Math.round(1800 + 900 * Math.sin(t * 0.004 * k + k))));
      const mode = fe?.mode === "SAFE" && id === "wheel" ? "DETUMBLE" : (fe?.attErr ?? 0) > 20 ? "TUMBLING" : "NADIR";
      html = `
        <div class="bigrow"><b class="big sm ${mode !== "NADIR" ? "neg" : ""}">${mode}</b><span>POINTING · SUN-TRACKING ARRAYS</span></div>
        <div class="kv3">
          <div><small>ERROR</small><b class="${err > 1 ? "neg" : ""}">${err < 10 ? err.toFixed(3) : err.toFixed(0)}°</b></div>
          <div><small>RATE</small><b>${(fe?.attRate ?? 0.0632).toFixed(4)}°/s</b></div>
          <div><small>STAR TRK</small><b class="${id === "startracker" ? "neg" : ""}">${id === "startracker" ? "STR-2 ONLY" : "2/2 LOCK"}</b></div>
          ${rw.map((r, i) => `<div><small>RW${i + 1}</small><b>${r} rpm</b></div>`).join("")}
          <div><small>MTQ</small><b>DESAT</b></div>
          <div><small>GPS</small><b>3D FIX</b></div>
        </div>`;
    } else if (this.sub === "COMMS") {
      const c = s.bestContact;
      let dop = 0;
      if (c) {
        const rr = this.prevRange && dtSim > 0 ? (c.rangeKm - this.prevRange) / dtSim : 0;
        dop = (-rr / 299792.458) * 8212e6 / 1e3;
        this.prevRange = c.rangeKm;
      }
      html = `
        <div class="bigrow"><b class="big sm">${c ? c.id : "LOS"}</b><span>${c ? `${c.name} · X-band 8.2 GHz` : "no ground station in view"}</span></div>
        <div class="kv3">
          <div><small>ELEV</small><b>${c ? c.elevation.toFixed(1) + "°" : "--"}</b></div>
          <div><small>RANGE</small><b>${c ? Math.round(c.rangeKm) + " km" : "--"}</b></div>
          <div><small>DOPPLER</small><b>${c ? (dop >= 0 ? "+" : "") + dop.toFixed(1) + " kHz" : "--"}</b></div>
          <div><small>RATE</small><b>${L.active ? L.rateMbps + " Mb/s" : "--"}</b></div>
          <div><small>Eb/N0</small><b>${L.active ? L.ebn0.toFixed(1) + " dB" : "--"}</b></div>
          <div><small>BER</small><b>${L.active ? L.ber.toExponential(0) : "--"}</b></div>
        </div>`;
    } else {
      const hung = f.planner === "hung", down = f.planner === "crashed" || f.planner === "restarting";
      const rows: [number, string, string, string, number, string][] = [
        [1, "procnto-smp-instr", "—", "—", 0.6, "RUNNING"],
        [8203, "eclipse_shield", "50", "FIFO", 0.4 + Math.random() * 0.2, f.decidedBy === "shield" ? "ACTING" : "READY"],
        [4100, "io-sock", "41", "RR", 1.2 + Math.random(), "RECEIVE"],
        [8199, "eclipse_gateway", "40", "FIFO", 0.8 + Math.random() * 0.4, "RECEIVE"],
        [8211, "eclipse_core", "35", "FIFO", 2 + Math.random(), "REPLY"],
        [8240, "planner", "20", "RR", hung ? 98 : down ? 0 : f.overload ? 3 + Math.random() * 2 : 9 + Math.random() * 4, hung ? "RUNNING ⚠" : down ? (f.planner === "crashed" ? "DEAD" : "SPAWN") : "RECEIVE"],
        [8301, "devfs /dev/eclipse", "10", "RR", 0.1, "RECEIVE"],
      ];
      if (f.overload || fe?.procs?.load === "hog") for (let k = 0; k < 4; k++) rows.push([9000 + k, "load (injected)", "30", "FIFO", 95 + Math.random() * 4, "RUNNING"]);
      if (fe?.procs) {
        // the running scenario overrides the process states
        const map: Record<string, string> = { eclipse_shield: "shield", "io-sock": "iosock", eclipse_gateway: "gateway", eclipse_core: "core", planner: "planner" };
        const lbl: Record<string, string> = { hog: "RUNNING ⚠", hung: "BLOCKED ⚠", dead: "DEAD", spawn: "SPAWN", boost: "PRIO↑50", flood: "FLOOD ⚠", off: "DOWN", ok: "" };
        for (const r of rows) {
          const st = fe.procs[map[r[1]] as keyof typeof fe.procs];
          if (st && st !== "ok") r[5] = lbl[st];
        }
        if (fe.procs.imager) rows.push([8350, "imager driver", "21", "RR", 0.8, fe.procs.imager === "ok" ? "RECEIVE" : lbl[fe.procs.imager]]);
        if (fe.procs.logger && fe.procs.logger !== "off") rows.push([8400, "logger", "10", "RR", 31, lbl[fe.procs.logger] || "RECEIVE"]);
        if (fe.procs.core === "off") for (const r of rows) r[5] = "DOWN";
      }
      html = `
        <div class="bigrow"><b class="big sm">QNX 8.0</b><span>NEUTRINO RTOS · 4 CPU · pidin</span></div>
        <table class="ptab"><thead><tr><th>PID</th><th>NAME</th><th>PRI</th><th>CPU</th><th>STATE</th></tr></thead><tbody>
        ${rows.map(([pid, n, pr, pol, cpu, st]) => `<tr class="${st.includes("⚠") || st === "DEAD" || st === "DOWN" ? "bad" : n.startsWith("load") ? "warn" : ""}"><td>${pid}</td><td>${n}</td><td>${pr}${pol !== "—" ? pol[0].toLowerCase() : ""}</td><td>${cpu.toFixed(1)}%</td><td>${st}</td></tr>`).join("")}
        </tbody></table>`;
    }
    const body = this.q("#subBody");
    if (body.dataset.last !== html) { body.innerHTML = html; body.dataset.last = html; }
  }

  private renderShield(): void {
    const f = this.flight;
    const alert = f.decidedBy === "shield" || !f.shieldOn && f.planner !== "ok";
    this.q("#shield").classList.toggle("alert", alert);
    this.q("#shield").classList.toggle("off", !f.shieldOn);
    let st: string, why: string;
    if (this.engine.active && !this.engine.settled) {
      const e = this.engine.effect;
      const lastStep = this.engine.shown[this.engine.shown.length - 1];
      st = f.mode === "LOST" ? "MISSION LOST" : f.mode === "REBOOT" ? "COMPUTER REBOOTING" : f.decidedBy === "shield" ? "SHIELD IN CONTROL" : f.decidedBy === "none" ? "NO SAFETY NET" : e.alert ? "ANOMALY IN PROGRESS" : "PLANNER IN CONTROL";
      why = lastStep?.text ?? "";
    } else if (f.planner === "ok") {
      st = f.overload ? "PLANNER LATE-SAFE" : "PLANNER IN CONTROL";
      why = f.overload ? `CPU overload: planner decisions up to ${f.worstMs.toFixed(0)} ms, still inside 150 ms` : `planner commands ${f.command}; Shield checking every step`;
    } else if (!f.shieldOn) {
      st = "NO SAFETY NET";
      why = f.planner === "hung" ? `planner hung: last command ${f.command} keeps running, no one is watching` : `planner ${f.planner}: last command ${f.command} still active`;
    } else {
      st = "SHIELD IN CONTROL";
      why = `planner ${f.planner}; Shield commands ${f.command} at 130 ms, before the 150 ms deadline`;
    }
    this.text("#sstate", st);
    this.text("#swhy", why);
    const pts = f.decisionMs.map((ms, i) => `${(i / 59) * 260},${46 - Math.min(ms, 160) / 160 * 42}`).join(" ");
    this.q("#spark").setAttribute("points", pts);
    this.text("#worst", `${f.worstMs.toFixed(1)} ms`);
    this.text("#late", String(f.late));
    this.text("#rst", String(f.restarts));
  }

  private renderDownlink(): void {
    const L = this.payload.link, s = this.world.state;
    const sc = L.scene;
    const st = this.q("#dlState");
    st.textContent = L.active ? `AOS · ${L.station}` : s.bestContact ? `AOS · ${s.bestContact.id} · STANDBY` : "NO CONTACT";
    st.className = `src ${L.active ? "live" : ""}`;
    const g = this.dl.getContext("2d")!;
    g.fillStyle = "#04080c";
    g.fillRect(0, 0, 192, 192);
    if (sc) {
      // progressive reveal, scanline by scanline, as packets arrive
      const rows = Math.floor(sc.progress * 192);
      g.drawImage(sc.canvas, 0, 0, sc.canvas.width, (rows / 192) * sc.canvas.height, 0, 0, 192, rows);
      g.fillStyle = "rgba(111,227,255,0.9)";
      g.fillRect(0, rows, 192, 1.5);
      for (let k = 0; k < 40; k++) {
        g.fillStyle = `rgba(111,227,255,${Math.random() * 0.1})`;
        g.fillRect(Math.random() * 192, rows + 2 + Math.random() * (190 - rows), 20 + Math.random() * 40, 1);
      }
      this.text("#dlName", `S${pad(sc.seq, 4)} · ${sc.place}`);
      (this.q("#dlBar") as HTMLElement).style.width = `${sc.progress * 100}%`;
      this.text("#dlPk", sc.packets.toLocaleString());
    } else {
      const last = this.payload.received[0];
      if (last?.thumb) {
        const img = this.thumbImg(last.thumb);
        if (img.complete) { g.globalAlpha = 0.35; g.drawImage(img, 0, 0, 192, 192); g.globalAlpha = 1; }
      }
      this.text("#dlName", this.payload.queue.length ? `${this.payload.queue.length} scene(s) waiting for a pass` : "queue empty");
      (this.q("#dlBar") as HTMLElement).style.width = "0%";
      this.text("#dlPk", "--");
    }
    this.text("#dlRate", L.active ? `${L.rateMbps} Mb/s` : "--");
    this.text("#dlEb", L.active ? `${L.ebn0.toFixed(1)} dB` : "--");
    const q = this.payload.queue;
    this.text("#dlQ", `${q.length} · ${(this.payload.storedMB / 1000).toFixed(2)} GB`);
    const next = this.fc?.passes.find((p) => p.end > this.clock.ms);
    if (next) {
      const inPass = next.start <= this.clock.ms;
      const mins = (next.start - this.clock.ms) / 60000;
      this.text("#nextPass", inPass ? `In pass: ${next.name}, max elevation ${next.maxEl.toFixed(0)}°, LOS ${new Date(next.end).toISOString().slice(11, 16)} UTC` :
        `Next pass: ${next.name} in ${mins.toFixed(0)} min (AOS ${new Date(next.start).toISOString().slice(11, 16)} UTC, max ${next.maxEl.toFixed(0)}°)`);
    }
  }

  private thumbCache = new Map<string, HTMLImageElement>();
  private thumbImg(src: string): HTMLImageElement {
    let i = this.thumbCache.get(src);
    if (!i) { i = new Image(); i.src = src; this.thumbCache.set(src, i); }
    return i;
  }

  private renderArchive(): void {
    const rec = this.payload.received;
    this.text("#archCount", `${rec.length} SCENES`);
    const el = this.q("#archive");
    if (!rec.length) return;
    const key = rec.map((r) => r.seq).join(",");
    if (el.dataset.key === key) return;
    el.dataset.key = key;
    el.innerHTML = rec.map((r) => `
      <button class="thumb" data-seq="${r.seq}" title="${r.id}">
        <img src="${r.thumb}" alt="Satellite image, ${r.place}">
        <span><b>${r.place}</b><small>${r.t.toISOString().slice(11, 16)}Z · O${r.orbit} · ${r.night ? "NIGHT" : "10 m"}</small></span>
      </button>`).join("");
  }

  private renderEvents(): void {
    const html = this.flight.events.slice(0, 7).map((e) => {
      const tt = new Date(this.clock.start + e.t * 60_000).toISOString().slice(11, 19);
      return `<div class="${e.level}"><span>${tt}</span>${e.text}</div>`;
    }).join("");
    const el = this.q("#events");
    if (el.dataset.last !== html) { el.innerHTML = html; el.dataset.last = html; }
  }

  private renderLabels(): void {
    const w = this.world, W = innerWidth, H = innerHeight;
    const place = (el: HTMLElement, p: THREE.Vector3 | null, show = true) => {
      const sp = show && this.showLabels && p ? w.project(p, W, H) : null;
      el.style.display = sp ? "block" : "none";
      if (sp) el.style.transform = `translate(${sp.x.toFixed(1)}px, ${sp.y.toFixed(1)}px)`;
    };
    const closeUp = w.mode !== "earth";
    place(this.labels.sat, w.satPos, !closeUp);
    const sub = this.labels.sat.querySelector("small")!;
    sub.textContent = `${w.state.altKm.toFixed(0)} km · ${w.state.speedKms.toFixed(2)} km/s`;
    const iss = w.catalog ? w.catalog.find("ISS (ZARYA)") : -1;
    place(this.labels.iss, iss >= 0 && w.catalog ? w.catalog.position(iss) : null, !closeUp);
    const inContact = new Set(w.state.contacts.map((c) => c.index));
    this.labels.stations.forEach((el, i) => {
      el.classList.toggle("on", inContact.has(i));
      place(el, w.layers.stationScene(i), !closeUp && w.layers.groups.stations.visible);
    });
  }

  boot(skip: boolean): void {
    const b = document.createElement("div");
    b.className = "boot";
    const lines = [
      "QNX Neutrino 8.0.0 · procnto-smp-instr · 4 CPU",
      "Starting io-sock (priority 41r) ........................ ok",
      "eclipse_shield   priority 50 FIFO · heartbeat 100 ms ... ok",
      "eclipse_gateway  priority 40 FIFO · /dev/eclipse ....... ok",
      "eclipse_core     priority 35 FIFO · step 1 s ........... ok",
      "planner          priority 20 RR · CPU budget 70 % ...... ok",
      "Ground: CelesTrak catalogue, NASA GIBS, EOX tiles ...... linked",
      "ECLIPSE-1 · SSO 500 km · LTAN 22:30 · acquisition of signal",
    ];
    b.innerHTML = `<div class="bootin"><b>ECLIPSE<em>OS</em></b><pre></pre>
      <button class="bootgo">INITIALISE MISSION CONTROL <span>▸</span></button>
      <small class="boothint">Best with sound on · press Enter</small></div>`;
    document.body.appendChild(b);
    if (skip) { b.remove(); this.sfx.ambient(true); return; }
    // the click is what lets the browser play sound: power-up, boot log, whoosh into orbit, then ECHO
    const pre = b.querySelector("pre")!;
    const go = () => {
      removeEventListener("keydown", onKey);
      b.classList.add("going");
      this.sfx.unlock();
      this.echo.unlock();
      this.echo.preload("flight.hello");
      this.sfx.play("boot", { cooldown: 0 });
      const step = 330, t0 = 250;
      lines.forEach((l, i) => setTimeout(() => (pre.textContent += l + "\n"), t0 + i * step));
      const end = t0 + lines.length * step + 300;
      setTimeout(() => { this.sfx.play("whoosh", { cooldown: 0 }); b.classList.add("out"); this.sfx.ambient(true); }, end);
      setTimeout(() => b.remove(), end + 1000);
      setTimeout(() => { if (this.view === "flight" && !this.engine.active) this.echo.say("flight.hello"); }, end + 1300);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") go(); };
    b.querySelector(".bootgo")!.addEventListener("click", go, { once: true });
    addEventListener("keydown", onKey);
  }

  get formatPos(): string { return formatLatLon(this.world.state.lat, this.world.state.lon); }
}
