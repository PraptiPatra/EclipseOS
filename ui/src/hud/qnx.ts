// "QNX inside": why the flight software runs on QNX, shown three ways:
//   1. a live diagram of the processes around the microkernel, with messages flowing between
//      them; it reacts to whatever failure is running in the Anomaly Lab
//   2. the measured deadline benchmark, QNX vs Linux, same code, same machine
//   3. the five QNX features EclipseOS relies on, each with a failure that demonstrates it
import type { Effect, Proc, ProcState } from "../faults/scenarios";

interface Node { id: Proc | "kernel"; label: string; prio: string; x: number; y: number }
const NODES: Node[] = [
  { id: "kernel", label: "procnto", prio: "microkernel", x: 300, y: 215 },
  { id: "shield", label: "eclipse_shield", prio: "50 FIFO", x: 300, y: 52 },
  { id: "iosock", label: "io-sock", prio: "41 RR", x: 515, y: 120 },
  { id: "gateway", label: "eclipse_gateway", prio: "40 FIFO", x: 515, y: 310 },
  { id: "core", label: "eclipse_core", prio: "35 FIFO", x: 300, y: 378 },
  { id: "planner", label: "planner", prio: "20 RR", x: 85, y: 310 },
  { id: "imager", label: "imager driver", prio: "21 RR", x: 85, y: 120 },
];
// message routes (all IPC goes through the kernel: client -> kernel -> server)
const ROUTES: [Proc, Proc, string][] = [
  ["planner", "core", "#6fe3ff"], ["shield", "core", "#ffd27a"], ["core", "gateway", "#9aa9b1"],
  ["gateway", "iosock", "#9aa9b1"], ["imager", "core", "#5af0aa"], ["shield", "planner", "#ffd27a"],
];

const STATE_LABEL: Record<ProcState, string> = { ok: "", hog: "SATURATED", hung: "BLOCKED", dead: "TERMINATED", spawn: "RESTARTING", boost: "PRIORITY ↑ 50", flood: "FLOODING", off: "DOWN" };

export function qnxHtml(): string {
  const feat = [
    ["Hard real-time priorities", "Shield at 50 always preempts lower-priority work, so the safety check runs on time even when the CPU is saturated.", "overload", "CPU starvation"],
    ["Memory protection", "Every process has its own address space. A crash ends that process only; the kernel and the rest keep running.", "crash", "Planner crashes"],
    ["User-space drivers", "Drivers are ordinary processes behind resource managers (like our /dev/eclipse). A driver bug means a restart, not a kernel panic.", "driver", "Camera driver crashes"],
    ["Message passing, priority inheritance", "Send/Receive/Reply through the kernel; a server inherits its client's priority, which rules out the Mars Pathfinder inversion.", "inversion", "Priority inversion"],
    ["Watchdog and restart", "The kernel reports a process's death at once; Shield's heartbeat check catches hangs and the launcher restarts the planner.", "hang", "Planner hangs"],
  ];
  return `
  <section class="qnxview" data-only="qnx">
    <div class="qv-left panel">
      <h2>INSIDE THE FLIGHT COMPUTER <span class="src" id="qvState">ALL PROCESSES NOMINAL</span></h2>
      <svg id="qvDiagram" viewBox="0 0 600 430" role="img" aria-label="Processes of the flight software around the QNX microkernel, with messages flowing between them">
        <g id="qvLinks"></g><g id="qvPulses"></g><g id="qvNodes"></g>
      </svg>
      <p class="qv-cap">Every box is a separate process with its own memory. Dots are messages: every one goes through the microkernel, which copies it and schedules by priority. Start a failure in the Anomaly Lab and watch it here.</p>
    </div>
    <div class="qv-right">
      <div class="panel">
        <h2>MEASURED: SAME CODE, SAME LAPTOP <span class="src">docs/TIMING.md</span></h2>
        <p class="qv-sub">Planner starved by 4 runaway threads, 2,870 decisions per run (5 seeds). Deadline 150 ms. Same 10 ms guard on both; the 20 ms guard was sized from the QNX measurement.</p>
        <div class="bench">
          <div class="b-row"><span>Late decisions</span>
            <div class="b-bars">
              <div class="b-bar"><i class="lnx" style="width:100%"></i><em>Linux 260</em></div>
              <div class="b-bar"><i class="qnx" style="width:${(4 / 260) * 100}%"></i><em>QNX 4 (same 10 ms guard)</em></div>
              <div class="b-bar"><i class="qnx" style="width:0.6%"></i><em>QNX 0 (20 ms guard)</em></div>
            </div></div>
          <div class="b-row"><span>Worst case</span>
            <div class="b-bars">
              <div class="b-bar"><i class="lnx" style="width:${(160.9 / 170) * 100}%"></i><em>160.9 ms</em></div>
              <div class="b-bar"><i class="qnx" style="width:${(142.0 / 170) * 100}%"></i><em>142.0 ms</em></div>
              <s style="left:${(150 / 170) * 100}%" title="150 ms deadline"></s>
            </div></div>
          <div class="b-row"><span>p99.9</span>
            <div class="b-bars">
              <div class="b-bar"><i class="lnx" style="width:${(154.4 / 170) * 100}%"></i><em>154.4 ms</em></div>
              <div class="b-bar"><i class="qnx" style="width:${(140.3 / 170) * 100}%"></i><em>140.3 ms</em></div>
              <s style="left:${(150 / 170) * 100}%"></s>
            </div></div>
          <div class="b-legend"><span><i class="lnx"></i>Linux</span><span><i class="qnx"></i>QNX 8.0</span><span><s></s>150 ms deadline</span></div>
        </div>
      </div>
      <div class="panel feats">
        <h2>WHAT QNX GIVES ECLIPSEOS</h2>
        ${feat.map(([t, d, id, name]) => `
          <div class="feat"><div><b>${t}</b><p>${d}</p></div><button data-try="${id}" title="Run '${name}' in the Anomaly Lab">TRY IT →</button></div>`).join("")}
      </div>
    </div>
  </section>`;
}

export class QnxView {
  private svg: SVGSVGElement | null = null;
  private pulses: { route: number; p: number; speed: number }[] = [];
  private built = false;
  private states: Partial<Record<Proc, ProcState>> = {};
  private last = 0;

  constructor(private root: HTMLElement) {}

  private build(): void {
    this.svg = this.root.querySelector("#qvDiagram");
    if (!this.svg) return;
    const k = NODES[0];
    const links = NODES.slice(1).map((n) => `<line x1="${n.x}" y1="${n.y}" x2="${k.x}" y2="${k.y}" />`).join("");
    this.svg.querySelector("#qvLinks")!.innerHTML = links;
    this.svg.querySelector("#qvNodes")!.innerHTML = NODES.map((n) => n.id === "kernel" ? `
      <g class="qn kernel" transform="translate(${n.x},${n.y})">
        <circle r="62" class="ring2"/><circle r="50"/>
        <text y="-6">${n.label}</text><text y="12" class="p">${n.prio}</text><text y="27" class="p k2">IPC · sched · MMU</text>
      </g>` : `
      <g class="qn" id="qn-${n.id}" transform="translate(${n.x},${n.y})">
        <rect x="-74" y="-26" width="148" height="52" rx="4"/>
        <text y="-5">${n.label}</text><text y="12" class="p">prio ${n.prio}</text>
        <text y="42" class="st"></text>
      </g>`).join("");
    for (let i = 0; i < 14; i++) this.pulses.push({ route: i % ROUTES.length, p: Math.random(), speed: 0.35 + Math.random() * 0.3 });
    this.built = true;
  }

  update(e: Effect | null, now: number): void {
    if (!this.built) this.build();
    if (!this.svg || this.svg.getBoundingClientRect().width === 0) return;
    const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
    this.last = now;
    this.states = e?.procs ?? {};
    const down = (p: Proc) => ["dead", "off", "spawn", "hung"].includes(this.states[p] ?? "ok");
    // nodes
    let worst = "ALL PROCESSES NOMINAL";
    for (const n of NODES.slice(1)) {
      const g = this.svg.querySelector(`#qn-${n.id}`);
      if (!g) continue;
      const st = this.states[n.id as Proc] ?? "ok";
      g.setAttribute("class", `qn s-${st}`);
      g.querySelector(".st")!.textContent = STATE_LABEL[st];
      if (st !== "ok") worst = `${n.label.toUpperCase()}: ${STATE_LABEL[st]}`;
    }
    const allOff = this.states.core === "off";
    if (allOff) worst = "WHOLE COMPUTER DOWN (UNPROTECTED)";
    const stEl = this.root.querySelector("#qvState");
    if (stEl) { stEl.textContent = worst; stEl.className = `src ${worst.startsWith("ALL") ? "" : "bad"}`; }
    // message pulses: client -> kernel -> server
    const k = NODES[0];
    const pos = (id: Proc) => NODES.find((n) => n.id === id)!;
    const flood = this.states.logger === "flood";
    const html: string[] = [];
    for (const pu of this.pulses) {
      const [a, b, col] = ROUTES[pu.route];
      if (allOff || down(a) || down(b)) continue;
      pu.p += dt * pu.speed * (flood && b === "core" ? 0.3 : 1);
      if (pu.p > 1) { pu.p -= 1; }
      const A = pos(a), B = pos(b);
      const [x, y] = pu.p < 0.5 ? [A.x + (k.x - A.x) * pu.p * 2, A.y + (k.y - A.y) * pu.p * 2] : [k.x + (B.x - k.x) * (pu.p - 0.5) * 2, k.y + (B.y - k.y) * (pu.p - 0.5) * 2];
      html.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.2" fill="${col}"/>`);
    }
    if (flood) {
      const G = pos("gateway");
      for (let i = 0; i < 18; i++) html.push(`<circle cx="${G.x - 60 + Math.random() * 120}" cy="${G.y + 30 + Math.random() * 30}" r="2" fill="#ffb547" opacity="0.8"/>`);
    }
    this.svg.querySelector("#qvPulses")!.innerHTML = html.join("");
  }
}
