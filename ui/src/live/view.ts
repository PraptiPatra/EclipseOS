// Custom Run: the user picks failures and numbers; the real flight software flies the mission
// (live on QNX / Linux through the live link, or a recorded real run when the link is offline),
// and this screen plays back exactly what came out: every decision, its latency, every event.
import { FAULTS, detect, loadRecorded, nearest, runLive, type FaultSpec, type Msg, type Planner, type Platform, type RunReq, type Source } from "./client";
import SPEC from "./faults.json";

export interface Row {
  step: number; min: number; soc_true: number; soc_meas?: number; temp_true: number; temp_meas?: number;
  source: string; mode?: string; planner_alive?: boolean; e2e_ms?: number; action: string; overload?: boolean; illum?: number;
}
interface Ev { step: number; code: string; source: string; text: string; t?: number }
interface Run {
  req: RunReq; label: string; badge: string; badgeCls: string; live: boolean;
  rows: Row[]; events: Ev[]; summary: Record<string, unknown> | null; injected: { spec: FaultSpec; min: number; value?: number }[];
  shown: number; evShown: number; done: boolean; error?: string; deadline: number;
}
export interface LiveHooks {
  start(run: { platform: Platform; live: boolean }): void;
  row(r: Row): void;
  fault(spec: FaultSpec): void;
  detected(text: string): void;
  end(summary: Record<string, unknown>): void;
  say(key: string): void;
}

const TOTAL = SPEC.mission_min;
const PLANNERS: [Planner, string][] = [["static", "NAIVE"], ["reactive", "SIMPLE"], ["predictive", "SMART"]];
const PLANNER_NOTE: Record<Planner, string> = {
  static: "Naive: takes every imaging opportunity and ignores the battery. The kind of AI a safety supervisor has to assume.",
  reactive: "Simple: stops imaging when the battery is already low.",
  predictive: "Smart: plans an hour ahead with a power and thermal model, and replans when it detects a fault.",
};
const RATE = 22; // mission minutes revealed per second of playback (~13 s per mission)
const fmt = (v: unknown, d = 1) => (typeof v === "number" ? v.toFixed(d) : String(v ?? "--"));
const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));

export function buildHtml(): string {
  return `<div class="live-build c-only"><div class="lb-status" id="lbStatus">Checking for the live link…</div><div id="lbForm"></div></div>`;
}
export function outHtml(): string {
  return `
    <section class="panel live-out grow c-only" data-only="lab">
      <h2>FLIGHT SOFTWARE OUTPUT <span class="src" id="loState">IDLE</span></h2>
      <div id="loBody" class="ltbody"><div class="ltempty">
        <p><b>Nothing here is scripted.</b> Pick failures and set their numbers on the left. The mission is flown by the real EclipseOS flight software: Shield, Core and the planner make every decision, and this panel shows what they actually did.</p>
        <p>On your own machine, start the live link (<code>qnx/eclipse.sh live</code>) to fly on the QNX VM in real time with any numbers. Without it, you see real runs recorded from the same flight software, closest to your numbers.</p>
      </div></div>
    </section>`;
}
export function stripHtml(): string {
  const ch = (id: string, label: string, unit: string) => `<div class="chart" id="${id}"><div class="ch-head"><small>${label}</small><b>--</b><em>${unit}</em></div><canvas></canvas></div>`;
  return `<div class="labstrip livestrip c-only" data-only="lab">
    ${ch("lcBat", "BATTERY", "% · reserve 25")}${ch("lcMs", "DECISION TIME", "ms · deadline 150")}
    ${ch("lcTemp", "BATTERY TEMP", "°C · true / measured")}${ch("lcWho", "WHO DECIDED", "each step")}</div>`;
}

export class LiveLab {
  source: Source = { kind: "none" };
  private sel: { id: string; value?: number; start: number }[] = [{ id: "solar", value: 35, start: 20 }];
  private shield = true;
  private platform: Platform = "qnx";
  private planner: Planner = "static";
  private budget = true;
  run: Run | null = null;
  prev: Run | null = null;
  private abort: AbortController | null = null;
  private lastDraw = "";
  alert: { level: 0 | 1 | 2; text: string; until: number } = { level: 0, text: "", until: 0 };

  constructor(private root: HTMLElement, private hooks: LiveHooks) {
    root.addEventListener("click", (e) => this.click(e));
    root.addEventListener("input", (e) => this.input(e));
  }

  get running(): boolean { return !!this.run && !this.run.done; }

  async refresh(): Promise<void> {
    this.source = await detect();
    const s = this.source;
    if (s.kind === "live" && !s.targets[this.platform]) this.platform = (Object.keys(s.targets)[0] as Platform) ?? "qnx";
    if (s.kind === "recorded") {
      if (!s.runs.some((r) => r.platform === this.platform)) this.platform = s.runs[0].platform;
      this.sel = this.sel.slice(0, 1).map((f) => this.snap(f));
    }
    this.renderForm();
  }

  private q<T extends HTMLElement>(s: string): T | null { return this.root.querySelector<T>(s); }

  private snap(f: { id: string; value?: number; start: number }) {
    const spec = FAULTS.find((x) => x.id === f.id)!;
    const s = this.source;
    if (s.kind !== "recorded" || !spec.value) return { ...f, start: spec.start };
    const vals = s.runs.filter((r) => r.fault === f.id).map((r) => r.value as number);
    const v = vals.length ? vals.reduce((a, b) => (Math.abs(b - (f.value ?? 0)) < Math.abs(a - (f.value ?? 0)) ? b : a)) : f.value;
    return { ...f, value: v, start: spec.start };
  }

  private platforms(): { id: Platform; label: string }[] {
    const s = this.source;
    const ids: Platform[] = s.kind === "live" ? (Object.keys(s.targets) as Platform[]) : s.kind === "recorded" ? [...new Set(s.runs.map((r) => r.platform))] : ["qnx"];
    return ids.map((id) => ({ id, label: id === "qnx" ? "QNX 8.0" : "LINUX" }));
  }

  private plannerOk(p: Planner): boolean {
    const s = this.source;
    return s.kind !== "recorded" || s.runs.some((r) => r.controller === p && r.platform === this.platform);
  }

  private available(spec: FaultSpec): boolean {
    const s = this.source;
    if (s.kind === "recorded") return s.runs.some((r) => r.fault === spec.id && r.platform === this.platform);
    return !spec.platforms || spec.platforms.includes(this.platform) || this.platform === "qnx";
  }

  renderForm(): void {
    const st = this.q("#lbStatus"), form = this.q("#lbForm");
    if (!st || !form) return;
    const s = this.source;
    if (s.kind === "live") {
      const t = s.targets.qnx ?? s.targets.linux!;
      st.className = "lb-status live";
      st.innerHTML = `<i></i><div><b>LIVE LINK CONNECTED</b><small>${Object.values(s.targets).map((x) => `${x!.on_qnx ? "QNX 8.0" : "Linux"} · ${esc(x!.where)}`).join(" &nbsp;|&nbsp; ")}</small></div>`;
      void t;
    } else if (s.kind === "recorded") {
      st.className = "lb-status rec";
      st.innerHTML = `<i></i><div><b>RECORDED REAL RUNS</b><small>Live link offline: values snap to runs recorded from the flight software. Run <code>qnx/eclipse.sh live</code> for any number.</small></div>`;
    } else {
      st.className = "lb-status off";
      st.innerHTML = `<i></i><div><b>NO FLIGHT SOFTWARE REACHABLE</b><small>Start the live link on the machine with the QNX VM: <code>qnx/eclipse.sh live</code>, then press RETRY.</small></div><button data-live="retry">RETRY</button>`;
    }
    const multi = s.kind === "live";
    const chips = FAULTS.map((f) => {
      const on = this.sel.some((x) => x.id === f.id);
      return `<button class="chip ${on ? "on" : ""}" data-lf="${f.id}" ${this.available(f) ? "" : "disabled"} title="${esc(f.what)}">${f.label}</button>`;
    }).join("");
    const rows = this.sel.map((f) => {
      const spec = FAULTS.find((x) => x.id === f.id)!;
      const v = spec.value;
      const grid = s.kind === "recorded" ? s.runs.filter((r) => r.fault === f.id && r.platform === this.platform).map((r) => r.value as number) : null;
      const vmin = grid?.length ? Math.min(...grid) : v?.min, vmax = grid?.length ? Math.max(...grid) : v?.max;
      return `<div class="lfrow" data-row="${f.id}">
        <div class="lfh"><b>${spec.label}</b>${multi ? `<button class="x" data-lfx="${f.id}" title="Remove">×</button>` : ""}</div>
        <p>${spec.what}</p>
        ${v ? `<label><span>${v.label}</span><input type="range" data-lv="${f.id}" min="${vmin}" max="${vmax}" step="${v.step}" value="${f.value ?? v.default}">
          <input type="number" data-lvn="${f.id}" min="${vmin}" max="${vmax}" step="${v.step}" value="${f.value ?? v.default}"><em>${v.unit}</em></label>
          ${grid ? `<small class="snap">Recorded values: ${[...new Set(grid)].sort((a, b) => a - b).join(", ")} ${v.unit}</small>` : ""}` : ""}
        ${multi ? `<label><span>Starts at mission minute</span><input type="range" data-ls="${f.id}" min="2" max="${TOTAL - 20}" step="1" value="${f.start}">
          <input type="number" data-lsn="${f.id}" min="2" max="${TOTAL - 20}" value="${f.start}"><em>min</em></label>` : `<small class="snap">Starts at mission minute ${f.start}</small>`}
      </div>`;
    }).join("");
    const plats = this.platforms();
    const busy = this.running;
    form.innerHTML = `
      <div class="lbsec"><small>1 · FAILURES ${multi ? "(combine up to 3)" : ""}</small><div class="chips">${chips}</div></div>
      ${rows || `<p class="lbhint">Select at least one failure above.</p>`}
      <div class="lbsec"><small>2 · AI PLANNER</small><div class="seg">${PLANNERS.map(([id, label]) => `<button data-lpl="${id}" aria-pressed="${id === this.planner}" ${this.plannerOk(id) ? "" : "disabled"}>${label}</button>`).join("")}</div>
        <p class="lbnote">${PLANNER_NOTE[this.planner]}</p></div>
      ${this.sel.some((f) => f.id === "overload") ? `<div class="lbsec"><small>PLANNER CPU BUDGET (QNX SPORADIC SERVER)</small><div class="seg"><button data-lbu="1" aria-pressed="${this.budget}">GUARANTEED</button><button data-lbu="0" aria-pressed="${!this.budget}">NONE</button></div>
        <p class="lbnote">With a budget, the planner gets 20 ms of every 100 ms even when runaway threads outrank it. The flight software restarts to apply this.</p></div>` : ""}
      <div class="lbsec"><small>3 · PROTECTION</small><div class="seg"><button data-lsh="1" aria-pressed="${this.shield}">SHIELD ON</button><button data-lsh="0" aria-pressed="${!this.shield}">SHIELD OFF</button></div></div>
      <div class="lbsec"><small>4 · FLIGHT COMPUTER</small><div class="seg">${plats.map((p) => `<button data-lp="${p.id}" aria-pressed="${p.id === this.platform}">${p.label}</button>`).join("")}</div></div>
      <button class="lbgo" data-live="go" ${!this.sel.length || s.kind === "none" || busy ? "disabled" : ""}>${busy ? "FLYING…" : s.kind === "recorded" ? "PLAY RECORDED RUN ▸" : `RUN ON ${this.platform === "qnx" ? "QNX" : "LINUX"} ▸`}</button>`;
  }

  private click(e: Event): void {
    const t = (e.target as HTMLElement).closest<HTMLElement>("[data-lf],[data-lfx],[data-lsh],[data-lp],[data-lpl],[data-lbu],[data-live]");
    if (!t || !this.root.querySelector(".live-build")?.contains(t) && !this.root.querySelector(".live-out")?.contains(t)) return;
    const d = t.dataset;
    if (d.lf) {
      const spec = FAULTS.find((x) => x.id === d.lf)!;
      if (this.sel.some((x) => x.id === d.lf)) this.sel = this.sel.filter((x) => x.id !== d.lf);
      else {
        const f = this.snap({ id: spec.id, value: spec.value?.default, start: spec.start });
        this.sel = this.source.kind === "live" ? [...this.sel, f].slice(-3) : [f];
      }
    }
    if (d.lfx) this.sel = this.sel.filter((x) => x.id !== d.lfx);
    if (d.lsh) this.shield = d.lsh === "1";
    if (d.lpl) this.planner = d.lpl as Planner;
    if (d.lbu) this.budget = d.lbu === "1";
    if (d.lp) { this.platform = d.lp as Platform; if (this.source.kind === "recorded") this.sel = this.sel.filter((f) => this.available(FAULTS.find((x) => x.id === f.id)!)); }
    if (d.live === "retry") { void this.refresh(); return; }
    if (d.live === "go") { void this.go(); return; }
    if (d.live === "toggle-shield") { this.shield = !this.shield; void this.go(); return; }
    if (d.live === "other-platform") { this.platform = this.platform === "qnx" ? "linux" : "qnx"; void this.go(); return; }
    this.renderForm();
  }

  private input(e: Event): void {
    const t = e.target as HTMLInputElement;
    const d = t.dataset;
    const id = d.lv ?? d.lvn ?? d.ls ?? d.lsn;
    if (!id) return;
    const f = this.sel.find((x) => x.id === id);
    if (!f) return;
    const v = Number(t.value);
    if (d.lv || d.lvn) {
      f.value = v;
      if (this.source.kind === "recorded" && d.lv) Object.assign(f, this.snap(f));
      const other = this.q<HTMLInputElement>(d.lv ? `[data-lvn="${id}"]` : `[data-lv="${id}"]`);
      if (other) other.value = String(f.value);
      if (d.lv && this.source.kind === "recorded") t.value = String(f.value);
    } else {
      f.start = v;
      const other = this.q<HTMLInputElement>(d.ls ? `[data-lsn="${id}"]` : `[data-ls="${id}"]`);
      if (other) other.value = String(v);
    }
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
    if (this.run && !this.run.done) { this.run.done = true; this.run.error = this.run.error ?? "stopped"; }
    this.alert = { level: 0, text: "", until: 0 };
  }

  async go(): Promise<void> {
    if (this.running || !this.sel.length) return;
    if (this.run?.done && !this.run.error) this.prev = this.run;
    const overload = this.sel.some((f) => f.id === "overload");
    const req: RunReq = { platform: this.platform, shield: this.shield, controller: this.planner, budget: overload ? this.budget : true, faults: this.sel.map((f) => ({ id: f.id, value: f.value, start_min: f.start })) };
    const s = this.source;
    const run: Run = { req, label: `${this.platform === "qnx" ? "QNX" : "Linux"} · ${PLANNERS.find((p) => p[0] === this.planner)![1].toLowerCase()} planner · Shield ${this.shield ? "on" : "off"}${overload && !this.budget ? " · no CPU budget" : ""}`, badge: "", badgeCls: "", live: s.kind === "live",
      rows: [], events: [], summary: null, injected: [], shown: 0, evShown: 0, done: false, deadline: 150 };
    this.run = run;
    this.lastDraw = "";
    this.renderForm();
    this.renderOut(true);
    const on = (m: Msg) => this.msg(run, m);
    this.abort = new AbortController();
    this.hooks.start({ platform: this.platform, live: s.kind === "live" });
    try {
      if (s.kind === "live") {
        run.badge = `COMPUTED LIVE · ${this.platform === "qnx" ? "QNX 8.0" : "LINUX"}`;
        run.badgeCls = this.platform === "qnx" ? "live" : "lnx";
        this.hooks.say(this.platform === "qnx" ? "custom.qnx" : "custom.linux");
        await runLive(req, on, this.abort.signal);
      } else if (s.kind === "recorded") {
        const rec = nearest(s.runs, req);
        if (!rec) throw new Error("no recorded run for this combination");
        const data = await loadRecorded(rec);
        run.badge = `RECORDED ON ${rec.on_qnx ? "QNX 8.0" : "LINUX"} · ${data.recorded}`;
        run.badgeCls = "rec";
        this.hooks.say("custom.recorded");
        data.stream.forEach(on);
      }
    } catch (err) {
      if (!run.done && (err as Error).name !== "AbortError") { run.error = (err as Error).message; run.done = true; this.renderForm(); this.renderOut(false); }
    }
  }

  private msg(run: Run, m: Msg): void {
    if (m.type === "start") {
      run.deadline = (m.deadline_ms as number) ?? 150;
      const fl = m.faults as { kind: string; start_s: number; magnitude: number }[];
      run.injected = fl.map((f) => {
        const spec = FAULTS.find((x) => x.kind === f.kind)!;
        const reqF = run.req.faults.find((x) => x.id === spec.id);
        return { spec, min: f.start_s / 60, value: reqF?.value };
      });
    } else if (m.type === "step") run.rows.push(m as unknown as Row);
    else if (m.type === "event") run.events.push(m as unknown as Ev);
    else if (m.type === "summary") run.summary = m;
    else if (m.type === "error") run.error = String(m.message);
  }

  /** Per frame: reveal the mission at a steady pace and pass it on to the satellite. */
  update(dt: number, now: number): void {
    const run = this.run;
    if (run && !run.done) {
      const target = Math.min(run.rows.length, run.shown + Math.max(1, dt * RATE));
      const from = Math.floor(run.shown);
      run.shown = target;
      for (let i = from; i < Math.floor(target); i++) this.reveal(run, run.rows[i], now);
      if (run.error || (run.summary && Math.floor(run.shown) >= run.rows.length)) {
        run.done = true;
        this.alert = { level: 0, text: "", until: 0 };
        if (run.summary) this.hooks.end(run.summary);
        this.renderForm();
      }
      this.renderOut(false);
    }
    if (this.alert.level && now > this.alert.until && this.alert.until > 0) this.alert = { level: 0, text: "", until: 0 };
    this.draw();
  }

  private reveal(run: Run, r: Row, now: number): void {
    for (const f of run.injected) {
      if (f.min > r.min - 1 && f.min <= r.min) {
        this.hooks.fault(f.spec);
        this.alert = { level: 1, text: `FAULT INJECTED · ${f.spec.label.toUpperCase()}`, until: now + 4500 };
      }
    }
    while (run.evShown < run.events.length && run.events[run.evShown].step <= r.step) {
      const e = run.events[run.evShown++];
      if (e.code === "fault_detected" || e.code === "planner_down") {
        this.hooks.detected(e.text);
        this.alert = { level: 1, text: `${e.source.toUpperCase()} · ${e.text.toUpperCase().slice(0, 60)}`, until: now + 4000 };
      }
    }
    if (r.mode === "SAFE") this.alert = { level: 2, text: "SAFE MODE · SHIELD HAS THE VEHICLE", until: now + 1500 };
    if (r.soc_true <= 1) this.alert = { level: 2, text: "BATTERY DEPLETED · BROWN-OUT", until: now + 1500 };
    this.hooks.row(r);
  }

  private renderOut(full: boolean): void {
    const body = this.q("#loBody"), st = this.q("#loState");
    const run = this.run;
    if (!body || !st || !run) return;
    const n = Math.floor(run.shown);
    const r = run.rows[n - 1];
    st.textContent = run.error ? "STOPPED" : run.done ? "COMPLETE" : run.rows.length ? `MINUTE ${r ? Math.round(r.min) : 0} / ${TOTAL}` : "CONNECTING…";
    st.className = `src ${run.done ? "" : "live"}`;
    if (full || !body.querySelector(".lohead")) {
      const fl = run.req.faults.map((f) => { const sp = FAULTS.find((x) => x.id === f.id)!; return `${sp.label}${sp.value && f.value !== undefined ? ` <b>${f.value} ${sp.value.unit}</b>` : ""} <span>@ min ${f.start_min}</span>`; }).join("<br>");
      body.innerHTML = `<div class="lohead"><span class="badge ${run.badgeCls}" id="loBadge">${run.badge || "CONNECTING"}</span><div class="lofaults">${fl}</div>
        <div class="loprog"><i id="loProg"></i></div></div><ol class="lolog" id="loLog"></ol><div id="loEnd"></div>`;
    }
    const badge = this.q("#loBadge");
    if (badge && run.badge) { badge.textContent = run.badge; badge.className = `badge ${run.badgeCls}`; }
    const prog = this.q<HTMLElement>("#loProg");
    if (prog) prog.style.width = `${(Math.min(n, TOTAL) / TOTAL) * 100}%`;
    // log: what happened, from the flight software's own event stream (plus when we injected each fault)
    const log = this.q("#loLog")!;
    const items: string[] = [];
    for (const f of run.injected) if (r && f.min <= r.min) items.push(`<li class="k-fault"><em>${Math.round(f.min)}′</em><span class="who">TWIN</span><div>Fault injected: ${f.spec.label}${f.spec.value && f.value !== undefined ? `, ${f.value} ${f.spec.value.unit}` : ""}${f.spec.flight ? "" : ". The flight software is not told."}</div></li>`);
    let fb = 0, fbAt = 0;
    const flushFb = () => { if (fb) items.push(`<li class="k-act"><em>${fbAt}′</em><span class="who">SHIELD</span><div>Planner silent: Shield commanded the step itself, before the deadline${fb > 1 ? ` <b>×${fb}</b>` : ""}</div></li>`); fb = 0; };
    for (const e of run.events.slice(0, run.evShown)) {
      if (e.code.startsWith("task_") || e.code === "fault_injected") continue;
      const m = Math.round((e.t ?? 0) / 60);
      if (e.code === "fallback") { if (!fb) fbAt = m; fb++; continue; }
      flushFb();
      const cls = e.code === "fault_detected" ? "k-detect" : e.code === "planner_up" ? "k-recover" : e.code === "planner_down" ? "k-fail" : e.code === "mode_change" ? "k-act" : e.code === "shield_reject" ? "k-act" : "k-info";
      items.push(`<li class="${cls}"><em>${m}′</em><span class="who">${esc(e.source.toUpperCase())}</span><div>${esc(e.text)}</div></li>`);
    }
    flushFb();
    const html = items.join("");
    if (log.dataset.h !== html) { log.innerHTML = html; log.dataset.h = html; body.scrollTop = body.scrollHeight; }
    const end = this.q("#loEnd")!;
    if (run.done && !end.dataset.done) {
      end.dataset.done = "1";
      end.innerHTML = run.error ? `<div class="outcome warn"><div class="oc-top"><small>RUN STOPPED</small></div><p>${esc(run.error)}</p></div>` : this.summaryHtml(run);
      body.scrollTop = body.scrollHeight;
    }
  }

  private summaryHtml(run: Run): string {
    const s = run.summary!;
    const p = this.prev && this.prev.summary && JSON.stringify(this.prev.req.faults) === JSON.stringify(run.req.faults) ? this.prev : null;
    const M: [string, (x: Record<string, unknown>) => string, boolean?][] = [
      ["Lowest battery", (x) => `${fmt(x.min_soc_pct)} %`],
      ["Below 25 % reserve", (x) => `${fmt(x.below_reserve_min, 0)} min`],
      ["Brown-out", (x) => `${fmt(x.brownout_min, 0)} min`],
      ["Images captured", (x) => String(x.tasks_done ?? "--")],
      ["Decisions made", (x) => String(x.decisions)],
      ["Late (≥ deadline)", (x) => String(x.late)],
      ["Worst decision", (x) => `${fmt(x.e2e_max_ms)} ms`],
      ["Shield stepped in", (x) => `${x.shield_interventions} steps`],
      ["Faults detected", (x) => String(x.faults_detected)],
      ["Planner restarts", (x) => String(x.core_restarts)],
    ];
    const bad = Number(s.brownout_min) > 0 || Number(s.late) > 0;
    const head = bad ? "warn" : "good";
    const other = this.platforms().some((x) => x.id !== run.req.platform);
    return `<div class="outcome ${head}">
      <div class="oc-top"><small>RESULT · ${esc(run.label.toUpperCase())}</small><b>${Number(s.brownout_min) > 0 ? "BROWN-OUT" : Number(s.late) > 0 ? "DEADLINES MISSED" : "SATELLITE SAFE"}</b></div>
      ${p ? `<table class="cmp"><tr><th></th><th>this run</th><th>previous</th></tr><tr><th></th><td>${esc(run.label)}</td><td>${esc(p.label)}</td></tr>
        ${M.map(([k, f]) => `<tr><th>${k}</th><td>${f(s)}</td><td>${f(p.summary!)}</td></tr>`).join("")}</table>`
        : `<dl>${M.map(([k, f]) => `<dt>${k}</dt><dd>${f(s)}</dd>`).join("")}</dl>`}
      <p class="fine">${run.badge}. Every number above was produced by the flight software${run.req.platform === "qnx" ? " running on QNX" : ""}, not by this page.</p>
    </div>
    <div class="ltbtns">
      <button class="primary" data-live="toggle-shield">RUN AGAIN WITH SHIELD ${run.req.shield ? "OFF" : "ON"}</button>
      ${other ? `<button data-live="other-platform">SAME ON ${run.req.platform === "qnx" ? "LINUX" : "QNX"}</button>` : ""}
    </div>`;
  }

  // ---- charts: this run (cyan) over the previous one (grey) ----
  private draw(): void {
    const run = this.run;
    const key = run ? `${run === this.run ? Math.floor(run.shown) : 0}|${this.prev?.rows.length ?? 0}|${run.rows.length}|${innerWidth}` : "";
    if (key === this.lastDraw) return;
    this.lastDraw = key;
    if (!run) return;
    const n = Math.floor(run.shown);
    const cur = run.rows.slice(0, n), prev = this.prev && JSON.stringify(this.prev.req.faults) === JSON.stringify(run.req.faults) ? this.prev.rows : [];
    const marks = run.injected.map((f) => f.min);
    const last = cur[cur.length - 1];
    this.chart("lcBat", [{ rows: prev, get: (r) => r.soc_true, col: "rgba(255,255,255,0.28)" }, { rows: cur, get: (r) => r.soc_true, col: "#6fe3ff" }], 100, marks, { line: 25, value: last ? `${last.soc_true.toFixed(1)}` : "--", warn: !!last && last.soc_true < 25 });
    this.chart("lcMs", [{ rows: prev, get: (r) => r.e2e_ms ?? null, col: "rgba(255,255,255,0.28)", dots: true }, { rows: cur, get: (r) => r.e2e_ms ?? null, col: "#6fe3ff", dots: true }], 170, marks, { line: run.deadline, value: last?.e2e_ms !== undefined ? last.e2e_ms.toFixed(1) : "--", warn: !!last && (last.e2e_ms ?? 0) >= run.deadline, redAbove: run.deadline });
    const tmax = Math.max(40, ...cur.map((r) => Math.max(r.temp_true, r.temp_meas ?? 0)), ...prev.map((r) => r.temp_true));
    this.chart("lcTemp", [{ rows: prev, get: (r) => r.temp_true, col: "rgba(255,255,255,0.28)" }, { rows: cur, get: (r) => r.temp_meas ?? null, col: "rgba(255,181,71,0.85)", thin: true }, { rows: cur, get: (r) => r.temp_true, col: "#6fe3ff" }], tmax + 5, marks, { value: last ? last.temp_true.toFixed(1) : "--", min: Math.min(-5, ...cur.map((r) => r.temp_true)) - 2 });
    this.whoChart(cur, prev, marks, last);
  }

  private canvas(id: string): { g: CanvasRenderingContext2D; W: number; H: number; dpr: number; box: HTMLElement } | null {
    const box = this.root.querySelector<HTMLElement>(`#${id}`);
    const cv = box?.querySelector("canvas");
    if (!box || !cv) return null;
    const dpr = Math.min(devicePixelRatio, 2);
    const W = Math.round(cv.clientWidth * dpr), H = Math.round(cv.clientHeight * dpr);
    if (!W || !H) return null;
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const g = cv.getContext("2d")!;
    g.clearRect(0, 0, W, H);
    g.strokeStyle = "rgba(255,255,255,0.06)"; g.lineWidth = 1;
    for (let k = 1; k < 4; k++) { const y = (k / 4) * H; g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
    return { g, W, H, dpr, box };
  }

  private chart(id: string, series: { rows: Row[]; get: (r: Row) => number | null; col: string; dots?: boolean; thin?: boolean }[], max: number, marks: number[],
    o: { line?: number; value: string; warn?: boolean; redAbove?: number; min?: number }): void {
    const c = this.canvas(id);
    if (!c) return;
    const { g, W, H, dpr, box } = c;
    const lo = o.min ?? 0;
    const X = (m: number) => (m / TOTAL) * W, Y = (v: number) => H - 3 * dpr - ((Math.min(v, max) - lo) / (max - lo)) * (H - 8 * dpr);
    g.setLineDash([3 * dpr, 4 * dpr]);
    g.strokeStyle = "rgba(255,93,93,0.55)";
    for (const m of marks) { g.beginPath(); g.moveTo(X(m), 0); g.lineTo(X(m), H); g.stroke(); }
    if (o.line !== undefined) { g.strokeStyle = "rgba(255,93,93,0.8)"; g.beginPath(); g.moveTo(0, Y(o.line)); g.lineTo(W, Y(o.line)); g.stroke(); }
    g.setLineDash([]);
    for (const s of series) {
      if (s.dots) {
        for (const r of s.rows) { const v = s.get(r); if (v === null) continue; g.fillStyle = o.redAbove !== undefined && v >= o.redAbove ? "#ff5d5d" : s.col; g.fillRect(X(r.min) - dpr, Y(v) - dpr, 2.2 * dpr, 2.2 * dpr); }
        continue;
      }
      g.strokeStyle = s.col; g.lineWidth = (s.thin ? 1.2 : 2) * dpr; g.lineJoin = "round";
      g.beginPath();
      let pen = false;
      for (const r of s.rows) { const v = s.get(r); if (v === null) { pen = false; continue; } if (!pen) { g.moveTo(X(r.min), Y(v)); pen = true; } else g.lineTo(X(r.min), Y(v)); }
      g.stroke();
    }
    box.querySelector("b")!.textContent = o.value;
    box.classList.toggle("warn", !!o.warn);
  }

  private whoChart(cur: Row[], prev: Row[], marks: number[], last?: Row): void {
    const c = this.canvas("lcWho");
    if (!c) return;
    const { g, W, H, dpr, box } = c;
    const col = (s: string) => (s === "core_approved" ? "#6fe3ff" : s.startsWith("shield") ? "#ffb547" : s === "unchecked" ? "#7d8a91" : "#ff5d5d");
    const bw = Math.max(1, W / TOTAL);
    const band = (rows: Row[], y0: number, h: number, a: number) => rows.forEach((r) => { g.globalAlpha = a; g.fillStyle = col(r.source); g.fillRect((r.min / TOTAL) * W, y0, bw + 0.5, h); });
    band(cur, 4 * dpr, H * 0.5, 0.9);
    if (prev.length) band(prev, H * 0.62, H * 0.3, 0.45);
    g.globalAlpha = 1;
    g.setLineDash([3 * dpr, 4 * dpr]); g.strokeStyle = "rgba(255,93,93,0.55)";
    for (const m of marks) { g.beginPath(); g.moveTo((m / TOTAL) * W, 0); g.lineTo((m / TOTAL) * W, H); g.stroke(); }
    g.setLineDash([]);
    const who = last ? (last.source === "core_approved" ? "PLANNER" : last.source.startsWith("shield") ? "SHIELD" : last.source === "unchecked" ? "UNCHECKED" : "NONE") : "--";
    box.querySelector("b")!.textContent = who;
    box.classList.toggle("warn", who === "SHIELD" || who === "NONE");
    box.querySelector("em")!.innerHTML = `<i style="color:#6fe3ff">■</i>planner <i style="color:#ffb547">■</i>Shield <i style="color:#7d8a91">■</i>none`;
  }
}
