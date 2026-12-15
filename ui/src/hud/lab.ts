// Anomaly Lab: the failure catalogue, the live response trace, and a strip of telemetry charts
// that shows the disturbance and the recovery as they happen.
import { FaultEngine, isMeasured } from "../faults/engine";
import type { Step } from "../faults/scenarios";
import { buildHtml } from "../live/view";

export interface LabSample { battery: number; att: number; cpu: number; ms: number | null }

const KIND_LABEL: Record<Step["kind"], string> = {
  fault: "FAULT", symptom: "SYMPTOM", detect: "DETECT", act: "RESPOND", recover: "RECOVER", fail: "FAILURE", info: "NOTE",
};

export function catalogHtml(engine: FaultEngine): string {
  const cards = engine.scenarios.map((s) => `
    <button class="fcard" data-fault="${s.id}" title="${s.summary}">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="${s.icon}"/></svg>
      <b>${s.title}</b><small>${s.subsystem}</small>
    </button>`).join("");
  return `
    <section class="panel lab-cat" data-only="lab">
      <h2>ANOMALY LAB <span class="src g-only">10 SCENARIOS</span><span class="src c-only">REAL FLIGHT SOFTWARE</span></h2>
      <div class="seg labmode" role="tablist" aria-label="Lab mode">
        <button data-labmode="guided" aria-pressed="true">GUIDED</button>
        <button data-labmode="custom" aria-pressed="false">CUSTOM RUN <i>YOUR NUMBERS</i></button>
      </div>
      <p class="lead g-only">Pick a failure. Watch it hit the satellite, then watch EclipseOS on QNX catch it.</p>
      <div class="seg protect g-only" role="group" aria-label="Protection">
        <button data-prot="1" aria-pressed="true">QNX + SHIELD</button>
        <button data-prot="0" aria-pressed="false">UNPROTECTED</button>
      </div>
      <div class="cards g-only">${cards}</div>
      ${buildHtml()}
    </section>
    <section class="panel lab-feed" data-only="lab">
      <h2>PAYLOAD CAMERA <span class="src" id="labFeedSrc">LIVE</span></h2>
      <div id="labFeedSlot"></div>
    </section>`;
}

export function traceHtml(): string {
  return `
    <section class="panel lab-trace grow g-only" data-only="lab">
      <h2>RESPONSE TRACE <span class="src" id="ltState">STANDING BY</span></h2>
      <div id="ltBody" class="ltbody">
        <div class="ltempty">
          <p>Nothing injected yet. Choose a failure on the left.</p>
          <p>With <b>QNX + SHIELD</b> you see how the flight software detects and recovers. With <b>UNPROTECTED</b>, the same failure plays out on a system without those protections, for comparison.</p>
          <p class="fine">Timings marked <i class="m"></i> come from our QNX vs Linux benchmark (docs/TIMING.md); the rest are modelled.</p>
        </div>
      </div>
    </section>`;
}

export function stripHtml(): string {
  const ch = (id: string, label: string, unit: string) => `
    <div class="chart" id="${id}"><div class="ch-head"><small>${label}</small><b>--</b><em>${unit}</em></div><canvas></canvas></div>`;
  return `
    <div class="labstrip g-only" data-only="lab">
      ${ch("chBat", "BATTERY", "%")}
      ${ch("chAtt", "POINTING ERROR", "°")}
      ${ch("chCpu", "CPU BUSY", "%")}
      ${ch("chMs", "DECISION TIME", "ms · deadline 150")}
    </div>`;
}

/** Renders the trace and charts; the HUD owns the engine and applies the effects. */
export class LabView {
  private samples: LabSample[] = [];
  private acc = 0;
  private traceKey = "";

  constructor(private engine: FaultEngine, private root: HTMLElement) {}

  sample(dtReal: number, s: LabSample): void {
    this.acc += dtReal;
    while (this.acc >= 0.1) {
      this.acc -= 0.1;
      this.samples.push(s);
      if (this.samples.length > 300) this.samples.shift();
    }
  }

  render(): void {
    this.renderTrace();
    this.renderCharts();
  }

  private renderTrace(): void {
    const e = this.engine, sc = e.active;
    const state = this.root.querySelector("#ltState")!;
    const key = sc ? `${sc.id}|${e.protectedMode}|${e.shown.length}|${e.done}|${e.settled}` : "none";
    if (key === this.traceKey) return;
    this.traceKey = key;
    if (!sc) {
      state.textContent = "STANDING BY";
      state.className = "src";
      return;
    }
    state.textContent = e.settled ? "COMPLETE · BACK TO NOMINAL" : e.done ? "COMPLETE" : e.protectedMode ? "QNX + SHIELD · SCENARIO" : "UNPROTECTED · SCENARIO";
    state.className = `src ${e.settled ? "good" : e.done ? "" : e.protectedMode ? "live" : "bad"}`;
    const o = e.outcome!;
    const cls = o.status === "RECOVERED" ? "good" : o.status === "MISSION LOSS" ? "bad" : "warn";
    const steps = e.shown.map((st, i) => `
      <li class="k-${st.kind} ${i === e.shown.length - 1 && !e.done ? "now" : ""}">
        <span class="kd">${KIND_LABEL[st.kind]}</span>
        <div><b>${st.text}</b><small>${st.who.toUpperCase()}${st.real ? ` · ${isMeasured(st) ? '<i class="m" title="measured"></i>' : ""}${st.real}` : ""}</small></div>
      </li>`).join("");
    const body = this.root.querySelector("#ltBody")!;
    body.innerHTML = `
      <div class="lthead">
        <b>${sc.title}</b>
        <p>${sc.summary}</p>
      </div>
      <div class="qnxnote ${e.protectedMode ? "" : "dim"}">
        <small>${e.protectedMode ? "QNX AT WORK" : "WHAT IS MISSING"}</small>
        <b>${sc.qnx.feature}</b>
        <p>${sc.qnx.why}</p>
      </div>
      <ol class="steps">${steps}</ol>
      ${e.done ? `
        <div class="outcome ${cls}">
          <div class="oc-top"><small>OUTCOME</small><b>${o.status}</b></div>
          <p>${o.headline}</p>
          <dl>${o.metrics.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
        </div>
        <div class="ltbtns">
          <button class="primary" data-act="compare">${e.protectedMode ? "SEE IT UNPROTECTED" : "REPLAY WITH QNX + SHIELD"}</button>
          <button data-act="again">RUN AGAIN</button>
          <button data-act="reset">RESET</button>
        </div>` : `<div class="ltbtns"><button data-act="reset">ABORT</button></div>`}`;
    body.scrollTop = body.scrollHeight;
  }

  private renderCharts(): void {
    const S = this.samples;
    const last = S[S.length - 1];
    const draw = (id: string, get: (s: LabSample) => number | null, max: number, opts: { line?: number; fmt: (v: number) => string; warnAbove?: number; warnBelow?: number }) => {
      const box = this.root.querySelector<HTMLElement>(`#${id}`);
      if (!box) return;
      const cv = box.querySelector("canvas")!;
      const dpr = Math.min(devicePixelRatio, 2);
      const W = Math.round(cv.clientWidth * dpr), H = Math.round(cv.clientHeight * dpr);
      if (!W || !H) return;
      if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
      const g = cv.getContext("2d")!;
      g.clearRect(0, 0, W, H);
      g.strokeStyle = "rgba(255,255,255,0.06)";
      g.lineWidth = 1;
      for (let k = 1; k < 4; k++) { const y = (k / 4) * H; g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
      const X = (i: number) => (i / 299) * W, Y = (v: number) => H - 2 * dpr - (Math.min(v, max) / max) * (H - 6 * dpr);
      if (opts.line !== undefined) {
        g.strokeStyle = "rgba(255,93,93,0.75)";
        g.setLineDash([4 * dpr, 4 * dpr]);
        g.beginPath(); g.moveTo(0, Y(opts.line)); g.lineTo(W, Y(opts.line)); g.stroke();
        g.setLineDash([]);
      }
      const off = 300 - S.length;
      g.lineWidth = 2 * dpr;
      g.lineJoin = "round";
      g.strokeStyle = "#6fe3ff";
      g.beginPath();
      let pen = false;
      S.forEach((s, i) => {
        const v = get(s);
        if (v === null) { pen = false; return; }
        const x = X(i + off), y = Y(v);
        if (!pen) { g.moveTo(x, y); pen = true; } else g.lineTo(x, y);
      });
      g.stroke();
      // missed decisions: red ticks at the top
      g.fillStyle = "#ff5d5d";
      S.forEach((s, i) => { if (get(s) === null) g.fillRect(X(i + off) - dpr, 0, 2 * dpr, 7 * dpr); });
      // points over the line in red
      if (opts.line !== undefined) S.forEach((s, i) => {
        const v = get(s);
        if (v !== null && v > opts.line!) { g.beginPath(); g.arc(X(i + off), Y(v), 2.5 * dpr, 0, Math.PI * 2); g.fill(); }
      });
      const cur = last ? get(last) : null;
      const b = box.querySelector("b")!;
      b.textContent = cur === null ? (last ? "MISSED" : "--") : opts.fmt(cur);
      const warn = cur === null ? !!last : (opts.warnAbove !== undefined && cur > opts.warnAbove) || (opts.warnBelow !== undefined && cur < opts.warnBelow);
      box.classList.toggle("warn", warn);
    };
    draw("chBat", (s) => s.battery * 100, 100, { fmt: (v) => v.toFixed(1), warnBelow: 30 });
    draw("chAtt", (s) => Math.min(s.att, 60), 60, { fmt: (v) => (v < 1 ? v.toFixed(3) : v.toFixed(1)), warnAbove: 1 });
    draw("chCpu", (s) => s.cpu, 100, { fmt: (v) => v.toFixed(0), warnAbove: 95 });
    draw("chMs", (s) => s.ms, 170, { line: 150, fmt: (v) => v.toFixed(1), warnAbove: 150 });
  }
}
