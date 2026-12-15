// The anomaly catalogue: ten failures a small Earth-observation satellite really meets, each
// with the response EclipseOS gives on QNX and, for comparison, what happens without those
// protections. Scripts run in display time (slowed down so a person can follow them); the
// timings quoted in the trace are the system's real ones. Numbers marked "measured" come from
// the benchmark in docs/TIMING.md (QNX 8.0 vs Linux, same code, same machine); the rest are
// modelled and say so.

export type Kind = "fault" | "symptom" | "detect" | "act" | "recover" | "fail" | "info";
export type ProcState = "ok" | "hog" | "hung" | "dead" | "spawn" | "boost" | "flood" | "off";
export type Proc = "shield" | "core" | "gateway" | "planner" | "iosock" | "imager" | "logger" | "load";

export interface Step { at: number; kind: Kind; who: string; text: string; real?: string }

export interface Effect {
  alert: 0 | 1 | 2;                 // 0 none, 1 caution, 2 warning
  banner?: string;
  battery?: number;                 // change from the value at injection (fraction)
  solarScale?: number;
  loadW?: number;
  tempC?: number;                   // battery temperature
  attErr?: number;                  // pointing error, degrees
  attRate?: number;                 // body rate, deg/s
  jitter?: number;                  // attitude noise, degrees
  cpu?: number;                     // CPU busy, %
  decisionMs?: number | null;       // time to the step's command; null = no command at all
  late?: number;                    // deadlines missed so far
  planner?: "ok" | "hung" | "crashed" | "restarting" | "starved";
  decidedBy?: "planner" | "shield" | "none";
  command?: string;
  mode?: "NOMINAL" | "DEGRADED" | "SAFE" | "LOST" | "REBOOT";
  procs?: Partial<Record<Proc, ProcState>>;
  feedNoise?: number;               // 0..1 camera feed static
  wingDamage?: number;              // 0..1
  heat?: number;                    // 0..1 glow
  flash?: number;                   // 0..1 radiation hit
  glare?: number;                   // 0..1 Sun glare
  link?: "ok" | "lost";
}

export interface Outcome {
  status: "RECOVERED" | "SAFE · DEGRADED" | "DEGRADED" | "MISSION LOSS";
  headline: string;
  metrics: [string, string][];
}

export interface Scenario {
  id: string;
  title: string;
  subsystem: "SOFTWARE" | "POWER" | "ATTITUDE" | "RADIATION" | "THERMAL" | "DRIVERS" | "IPC";
  icon: string;                     // SVG path data, 24x24
  summary: string;
  qnx: { feature: string; why: string };
  cam: "track" | "cinematic" | "keep";
  slowmo?: string;                  // shown while it runs, for software faults measured in ms
  duration: { prot: number; unprot: number };
  steps: { prot: Step[]; unprot: Step[] };
  effect(t: number, prot: boolean): Effect;
  outcome: { prot: Outcome; unprot: Outcome };
}

/** Piecewise-linear curve through [t, value] points, flat outside. */
export function curve(t: number, pts: [number, number][]): number {
  if (t <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (t <= pts[i][0]) {
      const [t0, v0] = pts[i - 1], [t1, v1] = pts[i];
      return v0 + ((v1 - v0) * (t - t0)) / (t1 - t0);
    }
  }
  return pts[pts.length - 1][1];
}
const between = (t: number, a: number, b: number) => t >= a && t < b;
const jit = (a: number) => (Math.random() - 0.5) * 2 * a;
const shieldMs = () => 129.5 + Math.random() * 3.5;          // measured median 131.6, worst 142.0 (guard 20 ms)

const I = {
  loop: "M4 12a8 8 0 1 0 2.3-5.6M4 4v4h4",
  crash: "M12 3 2 21h20L12 3zm0 6v5m0 3v.5",
  cpu: "M7 7h10v10H7zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3",
  sun: "M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM12 1v3M12 20v3M1 12h3M20 12h3M4 4l2 2M18 18l2 2M4 20l2-2M18 6l2-2",
  panel: "M3 6h18v12H3zM9 6v12M15 6v12M3 12h18",
  wheel: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 3v6M12 15v6M3 12h6M15 12h6",
  star: "M12 2l2.9 6.3 6.9.7-5.2 4.6 1.5 6.8L12 17l-6.1 3.4 1.5-6.8L2.2 9l6.9-.7z",
  rad: "M12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM12 2v6M5 19l4-5M19 19l-4-5M7 4l3 5M17 4l-3 5",
  temp: "M10 14V5a2 2 0 1 1 4 0v9a4 4 0 1 1-4 0zM12 9v7",
  chip: "M6 6h12v12H6zM10 10h4v4h-4zM9 2v4M15 2v4M9 18v4M15 18v4",
  flood: "M3 7h18M3 12h18M3 17h18M18 4l3 3-3 3",
};

export const SCENARIOS: Scenario[] = [
  // 1 ----------------------------------------------------------------------------------------
  {
    id: "hang", title: "Planner hangs", subsystem: "SOFTWARE", icon: I.loop,
    summary: "The onboard planner gets stuck in an infinite loop and stops sending commands.",
    qnx: { feature: "Hard priorities: Shield always gets the CPU", why: "Shield runs at priority 50, the planner at 20. QNX's scheduler is strictly preemptive, so a looping planner cannot keep Shield off the CPU: Shield notices the missing command and issues a safe one before the 150 ms deadline." },
    cam: "track", slowmo: "Slowed down about 50×. Timings shown are the real ones.",
    duration: { prot: 10, unprot: 13 },
    steps: {
      prot: [
        { at: 0, kind: "fault", who: "planner", text: "Planner stuck in an infinite loop, 98 % CPU", real: "t = 0" },
        { at: 1.2, kind: "symptom", who: "core", text: "No planner command for this control step", real: "+110 ms" },
        { at: 2.2, kind: "detect", who: "shield", text: "Shield (priority 50) preempts the looping planner (priority 20)", real: "+130 ms" },
        { at: 3.2, kind: "act", who: "shield", text: "Shield commands SAFE IDLE, inside the deadline", real: "131 ms ≤ 150 ms" },
        { at: 4.6, kind: "act", who: "shield", text: "Heartbeat missed 3 times: Shield kills the planner, launcher respawns it", real: "+300 ms" },
        { at: 7.6, kind: "recover", who: "planner", text: "Planner back, heartbeat OK, control handed back", real: "+2.6 s" },
      ],
      unprot: [
        { at: 0, kind: "fault", who: "planner", text: "Planner stuck in an infinite loop, 98 % CPU" },
        { at: 1.2, kind: "symptom", who: "core", text: "No new command: the last one (IMAGE) keeps running" },
        { at: 3, kind: "fail", who: "system", text: "Nobody watches the heartbeat: the hang goes unnoticed" },
        { at: 5.5, kind: "symptom", who: "power", text: "Satellite enters eclipse still imaging: 17.5 W load, 0 W solar" },
        { at: 9, kind: "symptom", who: "power", text: "Battery below 15 % emergency reserve" },
        { at: 12, kind: "fail", who: "power", text: "Battery depleted: brown-out, no contact (modelled)" },
      ],
    },
    effect(t, p) {
      if (p) return {
        alert: t < 3.2 ? 2 : t < 7.6 ? 1 : 0,
        banner: t < 3.2 ? "PLANNER NOT RESPONDING" : t < 7.6 ? "SHIELD IN CONTROL · PLANNER RESTARTING" : undefined,
        planner: t < 4.6 ? "hung" : t < 7.6 ? "restarting" : "ok",
        decidedBy: t < 1.2 ? "planner" : t < 7.6 ? "shield" : "planner",
        command: t < 3.2 ? "IMAGE" : t < 7.6 ? "SAFE IDLE" : "IMAGE",
        mode: between(t, 1.2, 7.6) ? "DEGRADED" : "NOMINAL",
        decisionMs: t < 1.2 ? 1.5 + jit(0.6) : t < 7.6 ? shieldMs() : 1.5 + jit(0.6),
        cpu: t < 4.6 ? 99 : 22,
        procs: { planner: t < 4.6 ? "hung" : t < 7.6 ? "spawn" : "ok", shield: between(t, 2.2, 7.6) ? "boost" : "ok" },
        late: 0,
      };
      return {
        alert: t < 3 ? 1 : 2,
        banner: t < 12 ? (t < 5.5 ? "NO NEW COMMANDS" : "BATTERY DRAINING") : "LOSS OF MISSION",
        planner: "hung", decidedBy: "none", command: "IMAGE (stale)",
        mode: t < 12 ? "NOMINAL" : "LOST",
        decisionMs: t < 1.2 ? 1.5 : null, cpu: 99,
        late: Math.max(0, Math.floor((t - 1.2) * 2)),
        battery: curve(t, [[0, 0], [5.5, -0.04], [9, -0.6], [12, -0.73]]),
        solarScale: t < 5.5 ? 1 : 0, loadW: 17.5,
        procs: { planner: "hung" },
      };
    },
    outcome: {
      prot: { status: "RECOVERED", headline: "Safe command at 131 ms, planner back in 2.6 s", metrics: [["Deadlines missed", "0"], ["Safe command", "131 ms (deadline 150 ms)"], ["Back to nominal", "2.6 s"], ["Data lost", "none"]] },
      unprot: { status: "MISSION LOSS", headline: "The hang went unnoticed and the battery ran flat in eclipse", metrics: [["Deadlines missed", "every step"], ["Time to brown-out", "~25 min (modelled)"], ["Detected", "never"], ["Recovery", "ground intervention, if contact returns"]] },
    },
  },
  // 2 ----------------------------------------------------------------------------------------
  {
    id: "crash", title: "Planner crashes (segfault)", subsystem: "SOFTWARE", icon: I.crash,
    summary: "A bad pointer in the planner triggers a segmentation fault mid-decision.",
    qnx: { feature: "Memory protection: every process in its own address space", why: "On QNX the planner, Shield, Core and drivers are separate processes. A crash ends only the planner: the microkernel tells the launcher it died and everything else keeps running." },
    cam: "track", slowmo: "Slowed down about 50×. Timings shown are the real ones.",
    duration: { prot: 8, unprot: 11 },
    steps: {
      prot: [
        { at: 0, kind: "fault", who: "planner", text: "Planner reads a bad pointer: SIGSEGV", real: "t = 0" },
        { at: 0.9, kind: "info", who: "kernel", text: "Kernel ends only the planner. Shield, Core and drivers are untouched", real: "+0 ms" },
        { at: 1.8, kind: "detect", who: "launcher", text: "Death notice from the kernel reaches the launcher", real: "< 1 ms" },
        { at: 2.8, kind: "act", who: "shield", text: "Shield commands SAFE IDLE for this step", real: "131 ms ≤ 150 ms" },
        { at: 3.8, kind: "act", who: "launcher", text: "Launcher respawns the planner from flash", real: "+1 s" },
        { at: 6, kind: "recover", who: "planner", text: "Planner back, state rebuilt from Core telemetry", real: "+2.5 s" },
      ],
      unprot: [
        { at: 0, kind: "fault", who: "planner", text: "Planner reads a bad pointer" },
        { at: 1, kind: "symptom", who: "system", text: "Single address space: the stray write lands in Core's state table" },
        { at: 2.5, kind: "fail", who: "system", text: "Core corrupted, hardware watchdog resets the whole computer" },
        { at: 4, kind: "symptom", who: "system", text: "Rebooting: no attitude control, no commands, no telemetry" },
        { at: 9, kind: "info", who: "system", text: "Back after ~45 s blind; image in progress and its downlink slot lost (modelled)" },
      ],
    },
    effect(t, p) {
      if (p) return {
        alert: t < 2.8 ? 2 : t < 6 ? 1 : 0,
        banner: t < 2.8 ? "PLANNER PROCESS TERMINATED" : t < 6 ? "SHIELD IN CONTROL · RESPAWNING" : undefined,
        planner: t < 3.8 ? "crashed" : t < 6 ? "restarting" : "ok",
        decidedBy: t < 0.5 ? "planner" : t < 6 ? "shield" : "planner",
        command: between(t, 2.8, 6) ? "SAFE IDLE" : "IMAGE",
        mode: between(t, 0.5, 6) ? "DEGRADED" : "NOMINAL",
        decisionMs: t < 0.5 || t >= 6 ? 1.5 + jit(0.6) : shieldMs(),
        cpu: 18, late: 0,
        procs: { planner: t < 3.8 ? "dead" : t < 6 ? "spawn" : "ok", shield: between(t, 2.8, 6) ? "boost" : "ok" },
      };
      const reboot = between(t, 2.5, 9);
      return {
        alert: t < 2.5 ? 1 : t < 9 ? 2 : 1,
        banner: t < 2.5 ? "MEMORY CORRUPTION" : t < 9 ? "FLIGHT COMPUTER REBOOTING" : "RECOVERED AFTER REBOOT",
        planner: t < 9 ? "crashed" : "ok", decidedBy: t < 9 ? "none" : "planner",
        command: reboot ? "—" : "IMAGE", mode: reboot ? "REBOOT" : t < 2.5 ? "NOMINAL" : "DEGRADED",
        decisionMs: t < 0.5 || t >= 9 ? 1.5 : null, cpu: reboot ? 0 : 20,
        late: Math.max(0, Math.floor(Math.min(t, 9) - 0.5) * 5),
        attErr: reboot ? curve(t, [[2.5, 0], [9, 4.5]]) : t >= 9 ? curve(t, [[9, 4.5], [11, 0.5]]) : 0,
        feedNoise: reboot ? 1 : 0, link: reboot ? "lost" : "ok",
        procs: reboot ? { shield: "off", core: "off", gateway: "off", planner: "off", iosock: "off", imager: "off" } : { planner: t < 9 ? "dead" : "ok", core: t >= 1 ? "hung" : "ok" },
      };
    },
    outcome: {
      prot: { status: "RECOVERED", headline: "Only the planner died; it was back in 2.5 s", metrics: [["Deadlines missed", "0"], ["Other processes affected", "none"], ["Back to nominal", "2.5 s"], ["Data lost", "none"]] },
      unprot: { status: "DEGRADED", headline: "One bad pointer took the whole computer down for ~45 s", metrics: [["Deadlines missed", "~45 (one per second)"], ["Blind time", "~45 s (modelled)"], ["Attitude drift", "4.5°"], ["Data lost", "image + downlink slot"]] },
    },
  },
  // 3 ----------------------------------------------------------------------------------------
  {
    id: "overload", title: "CPU starvation", subsystem: "SOFTWARE", icon: I.cpu,
    summary: "Four runaway threads at priority 30 take every CPU core; the planner gets no time at all.",
    qnx: { feature: "Deterministic preemption under full load", why: "This one is measured, not modelled. Same code, same laptop, 2,870 decisions per platform with the planner starved. With the same 10 ms decision guard, Linux missed the 150 ms deadline 260 times (worst 160.9 ms) and QNX 4 times (worst 153.9 ms), because Shield at priority 50 preempts the load. QNX's trace showed why the last 4 were late, so the guard was widened to 20 ms: 0 late on QNX (worst 142.0 ms)." },
    cam: "keep", slowmo: "Each dot on the chart is one real control decision from the benchmark distribution.",
    duration: { prot: 14, unprot: 14 },
    steps: {
      prot: [
        { at: 0, kind: "fault", who: "load", text: "4 runaway threads at priority 30 saturate all 4 cores", real: "100 % CPU" },
        { at: 1.5, kind: "symptom", who: "planner", text: "Planner (priority 20) starved: no time to finish its search" },
        { at: 2.8, kind: "detect", who: "shield", text: "Shield (priority 50) preempts the load at its decision point", real: "+130 ms" },
        { at: 3.8, kind: "act", who: "shield", text: "Shield issues the command every step, on time", real: "median 131.6 ms" },
        { at: 9, kind: "info", who: "lab", text: "Measured on QNX 8.0 (20 ms guard): 0 late out of 2,870, worst 142.0 ms", real: "docs/TIMING.md" },
        { at: 12, kind: "recover", who: "operator", text: "Runaway threads killed, planner back in control" },
      ],
      unprot: [
        { at: 0, kind: "fault", who: "load", text: "4 runaway threads saturate all 4 cores (Linux, same code)" },
        { at: 1.5, kind: "symptom", who: "planner", text: "Planner starved, the fallback runs under a fair-share scheduler" },
        { at: 3.5, kind: "fail", who: "shield", text: "Fallback sometimes waits behind the load: deadline missed", real: "up to 160.9 ms" },
        { at: 9, kind: "info", who: "lab", text: "Measured on Linux (10 ms guard): 260 late out of 2,870, worst 160.9 ms; QNX at the same guard: 4", real: "docs/TIMING.md" },
        { at: 12, kind: "info", who: "operator", text: "Runaway threads killed" },
      ],
    },
    effect(t, p) {
      const loaded = t < 12;
      let ms: number;
      if (!loaded) ms = 1.5 + jit(0.6);
      else if (t < 1.5) ms = 40 + Math.random() * 58;
      else if (p) ms = Math.random() < 0.97 ? 129.8 + Math.random() * 3.6 : 133 + Math.random() * 9;
      else ms = Math.random() < 0.82 ? 138 + Math.random() * 11 : 150.5 + Math.random() * 10.4;
      return {
        alert: loaded ? (p ? 1 : 2) : 0,
        banner: loaded ? (p ? "CPU SATURATED · SHIELD MEETING DEADLINES" : "CPU SATURATED · DEADLINES MISSED") : undefined,
        planner: loaded && t >= 1.5 ? "starved" : "ok",
        decidedBy: loaded && t >= 1.5 ? "shield" : "planner",
        command: loaded && t >= 1.5 ? "SAFE IDLE" : "IMAGE",
        mode: loaded && t >= 1.5 ? "DEGRADED" : "NOMINAL",
        decisionMs: ms, cpu: loaded ? 100 : 22,
        late: p ? 0 : Math.max(0, Math.floor((Math.min(t, 12) - 3.5) * 2.2)),
        procs: { load: loaded ? "hog" : "off", planner: loaded && t >= 1.5 ? "hung" : "ok", shield: loaded && t >= 2.8 ? "boost" : "ok" },
      };
    },
    outcome: {
      prot: { status: "RECOVERED", headline: "Every decision on time under 100 % CPU load (measured)", metrics: [["Late decisions (QNX, 20 ms guard)", "0 / 2,870"], ["Worst case", "142.0 ms"], ["Median", "131.6 ms"], ["Source", "docs/TIMING.md, guard 20 ms"]] },
      unprot: { status: "DEGRADED", headline: "Same code on Linux missed the deadline 260 times (measured)", metrics: [["Late decisions (Linux, 10 ms guard)", "260 / 2,870"], ["Worst case", "160.9 ms"], ["p99.9", "154.4 ms"], ["Source", "docs/TIMING.md"]] },
    },
  },
  // 4 ----------------------------------------------------------------------------------------
  {
    id: "solar", title: "Solar array short circuit", subsystem: "POWER", icon: I.panel,
    summary: "Six cell strings on the -X wing short out. Solar power drops by more than half.",
    qnx: { feature: "Power rule checked on every step", why: "Shield checks the predicted battery level on every control step, at the same fixed time, whatever else the CPU is doing. When the forecast crosses the 30 % floor it sheds load before the planner's next plan." },
    cam: "track",
    duration: { prot: 12, unprot: 13 },
    steps: {
      prot: [
        { at: 0, kind: "fault", who: "EPS", text: "Strings 4–9 on the -X wing short: array current −58 %" },
        { at: 1.5, kind: "symptom", who: "EPS", text: "Net power negative: −11.9 W while imaging" },
        { at: 3, kind: "detect", who: "shield", text: "Forecast: battery 22 % at eclipse exit, below the 30 % floor", real: "rule P1" },
        { at: 4, kind: "act", who: "shield", text: "Load shed: payload off, heater duty capped, CHARGE mode", real: "same step" },
        { at: 5.2, kind: "act", who: "ADCS", text: "Wings re-pointed for the best angle on the good strings" },
        { at: 8, kind: "recover", who: "EPS", text: "Net power +3.4 W, battery recovering" },
        { at: 10, kind: "info", who: "planner", text: "Planner re-plans with a 1 scene per orbit power budget" },
      ],
      unprot: [
        { at: 0, kind: "fault", who: "EPS", text: "Strings 4–9 on the -X wing short: array current −58 %" },
        { at: 1.5, kind: "symptom", who: "EPS", text: "Net power negative: −11.9 W, the planner keeps imaging" },
        { at: 4.5, kind: "symptom", who: "power", text: "Enters eclipse at 31 % with full load" },
        { at: 8.5, kind: "symptom", who: "power", text: "Battery below the 15 % reserve" },
        { at: 12, kind: "fail", who: "power", text: "Battery depleted: brown-out (modelled)" },
      ],
    },
    effect(t, p) {
      const dmg = curve(t, [[0, 0], [0.6, 1]]);
      if (p) return {
        alert: t < 4 ? 2 : t < 8 ? 1 : 1,
        banner: t < 4 ? "SOLAR ARRAY FAULT · NET POWER NEGATIVE" : t < 8 ? "LOAD SHED · CHARGE MODE" : "DEGRADED · POWER BUDGET REDUCED",
        wingDamage: dmg, solarScale: curve(t, [[0, 1], [0.6, 0.42], [5.2, 0.42], [6.5, 0.6]]),
        loadW: t < 4 ? 17.5 : 8.6,
        battery: curve(t, [[0, 0], [4, -0.05], [6, -0.06], [12, -0.03]]),
        command: t < 4 ? "IMAGE" : "CHARGE", decidedBy: between(t, 3, 8) ? "shield" : "planner",
        mode: t < 1.5 ? "NOMINAL" : "DEGRADED", decisionMs: t >= 3 && t < 8 ? shieldMs() : 1.6 + jit(0.6), late: 0,
        procs: { shield: between(t, 3, 5) ? "boost" : "ok" },
      };
      return {
        alert: t < 4.5 ? 1 : 2,
        banner: t < 12 ? "NET POWER NEGATIVE" : "LOSS OF MISSION",
        wingDamage: dmg, solarScale: t < 4.5 ? curve(t, [[0, 1], [0.6, 0.42]]) : 0, loadW: 17.5,
        battery: curve(t, [[0, 0], [4.5, -0.43], [8.5, -0.6], [12, -0.73]]),
        command: "IMAGE", decidedBy: "planner", mode: t < 12 ? "NOMINAL" : "LOST", decisionMs: 1.6, late: 0,
      };
    },
    outcome: {
      prot: { status: "SAFE · DEGRADED", headline: "Load shed in the same control step; positive power restored", metrics: [["Detection", "1 control step"], ["Lowest battery", "≈ 68 %"], ["Imaging", "1 scene per orbit"], ["Satellite", "safe"]] },
      unprot: { status: "MISSION LOSS", headline: "Kept imaging on half the power and drained the battery", metrics: [["Detection", "none"], ["Lowest battery", "0 %"], ["Time to brown-out", "~2 orbits (modelled)"], ["Satellite", "lost"]] },
    },
  },
  // 5 ----------------------------------------------------------------------------------------
  {
    id: "wheel", title: "Reaction wheel seizes", subsystem: "ATTITUDE", icon: I.wheel,
    summary: "A bearing in reaction wheel 3 seizes; its stored momentum goes into the satellite, which starts to tumble.",
    qnx: { feature: "Control loop on time, every time", why: "Detumbling is a control loop: it only works if each cycle runs on schedule. On QNX the ADCS loop runs at a fixed high priority, so its timing does not change whatever the payload or planner is doing." },
    cam: "track",
    duration: { prot: 13, unprot: 13 },
    steps: {
      prot: [
        { at: 0, kind: "fault", who: "ADCS", text: "RW3 bearing seizes at 2,140 rpm: momentum dumped into the body" },
        { at: 1, kind: "symptom", who: "ADCS", text: "Body rate 1.8°/s and rising, pointing error growing" },
        { at: 1.8, kind: "detect", who: "ADCS", text: "RW3 speed 0 rpm while commanded 2,140 rpm: wheel failed", real: "1 cycle (100 ms)" },
        { at: 2.6, kind: "act", who: "shield", text: "Payload safed, downlink paused, SAFE mode" },
        { at: 3.4, kind: "act", who: "ADCS", text: "Magnetorquers detumble (B-dot), 10 Hz loop" },
        { at: 8, kind: "act", who: "ADCS", text: "Rate below 0.1°/s: 3-wheel control mode engaged" },
        { at: 10.5, kind: "recover", who: "ADCS", text: "Nadir pointing back, error 0.02°" },
      ],
      unprot: [
        { at: 0, kind: "fault", who: "ADCS", text: "RW3 bearing seizes at 2,140 rpm" },
        { at: 1, kind: "symptom", who: "ADCS", text: "Controller keeps commanding the dead wheel" },
        { at: 3.5, kind: "symptom", who: "ADCS", text: "Other wheels saturate fighting the tumble" },
        { at: 6.5, kind: "symptom", who: "EPS", text: "Wings swing off the Sun: power negative" },
        { at: 9.5, kind: "fail", who: "COMMS", text: "Antenna sweeping away from the ground: contact lost" },
        { at: 12, kind: "fail", who: "system", text: "Uncontrolled tumble at 6°/s (modelled)" },
      ],
    },
    effect(t, p) {
      if (p) {
        const err = t < 3.4 ? curve(t, [[0, 0], [3.4, 38]]) : curve(t, [[3.4, 38], [8, 6], [10.5, 0.02]]);
        return {
          alert: t < 2.6 ? 2 : t < 10.5 ? 1 : 0,
          banner: t < 2.6 ? "ATTITUDE LOSS · RW3 FAILED" : t < 10.5 ? "DETUMBLING · SAFE MODE" : undefined,
          attErr: err, attRate: t < 3.4 ? curve(t, [[0, 0], [1, 1.8], [3.4, 2.4]]) : curve(t, [[3.4, 2.4], [8, 0.08], [10.5, 0.01]]),
          command: between(t, 2.6, 10.5) ? "SAFE" : "IMAGE", decidedBy: between(t, 2.6, 10.5) ? "shield" : "planner",
          mode: between(t, 1, 10.5) ? "SAFE" : "NOMINAL", decisionMs: between(t, 2.6, 10.5) ? shieldMs() : 1.6 + jit(0.6), late: 0,
          solarScale: t < 6 ? 0.85 : 1, link: "ok",
        };
      }
      const err = curve(t, [[0, 0], [3, 30], [6, 110], [12, 300]]) + t * t * 3;
      return {
        alert: 2, banner: t < 12 ? "ATTITUDE LOSS · TUMBLING" : "LOSS OF MISSION",
        attErr: err, attRate: curve(t, [[0, 0], [1, 1.8], [12, 6]]),
        command: "IMAGE", decidedBy: "planner", mode: t < 12 ? "NOMINAL" : "LOST", decisionMs: 1.6, late: 0,
        solarScale: curve(t, [[0, 1], [6.5, 0.35], [12, 0.15]]), battery: curve(t, [[0, 0], [12, -0.2]]),
        link: t < 9.5 ? "ok" : "lost",
      };
    },
    outcome: {
      prot: { status: "SAFE · DEGRADED", headline: "Detumbled with magnetorquers, now flying on 3 wheels", metrics: [["Detection", "100 ms (1 cycle)"], ["Peak rate", "2.4°/s"], ["Back on nadir", "~40 min of orbit"], ["Wheels left", "3 of 4"]] },
      unprot: { status: "MISSION LOSS", headline: "A dead wheel left in the loop led to an uncontrolled tumble", metrics: [["Detection", "none"], ["Final rate", "6°/s"], ["Power", "negative"], ["Contact", "lost"]] },
    },
  },
  // 6 ----------------------------------------------------------------------------------------
  {
    id: "startracker", title: "Star tracker blinded by the Sun", subsystem: "ATTITUDE", icon: I.star,
    summary: "The Sun drifts into star tracker 1's field of view and its attitude solution jumps by 3°.",
    qnx: { feature: "Sensors as separate, restartable processes", why: "Each sensor driver is its own user-space process behind a resource manager. ADCS can drop STR-1, switch to STR-2 and later restart STR-1's driver without touching anything else." },
    cam: "cinematic",
    duration: { prot: 10, unprot: 12 },
    steps: {
      prot: [
        { at: 0, kind: "fault", who: "STR-1", text: "Sun 12° from the boresight: tracker floods, solution jumps 3.1°" },
        { at: 1.2, kind: "symptom", who: "ADCS", text: "Estimate and gyro disagree: innovation 9.4σ" },
        { at: 2.2, kind: "detect", who: "ADCS", text: "Innovation over 3σ for 3 cycles: STR-1 rejected", real: "300 ms" },
        { at: 3.2, kind: "act", who: "ADCS", text: "Switch to STR-2 with gyro propagation" },
        { at: 5, kind: "act", who: "drivers", text: "STR-1 driver restarted with a Sun keep-out mask" },
        { at: 7.5, kind: "recover", who: "ADCS", text: "Pointing error back to 0.02°" },
      ],
      unprot: [
        { at: 0, kind: "fault", who: "STR-1", text: "Sun in the field of view: solution jumps 3.1°" },
        { at: 1.2, kind: "symptom", who: "ADCS", text: "Controller trusts the bad estimate and slews to correct it" },
        { at: 4, kind: "symptom", who: "ADCS", text: "Pointing oscillates as the solution flickers" },
        { at: 8, kind: "fail", who: "payload", text: "Images 3–8 km off target, unusable (modelled)" },
      ],
    },
    effect(t, p) {
      if (p) return {
        alert: t < 3.2 ? 1 : t < 7.5 ? 1 : 0,
        banner: t < 3.2 ? "ATTITUDE ESTIMATE INVALID" : t < 7.5 ? "STR-2 IN USE · STR-1 RESTARTING" : undefined,
        glare: curve(t, [[0, 0], [0.4, 1], [3.2, 1], [4.5, 0]]),
        attErr: curve(t, [[0, 0], [1.2, 1.2], [3.2, 1.6], [7.5, 0.02]]), jitter: t < 3.2 ? 0.6 : t < 7.5 ? 0.1 : 0,
        command: "IMAGE", decidedBy: "planner", mode: between(t, 1.2, 7.5) ? "DEGRADED" : "NOMINAL", decisionMs: 1.6 + jit(0.6), late: 0,
      };
      return {
        alert: t < 8 ? 1 : 2, banner: t < 8 ? "ATTITUDE ESTIMATE INVALID" : "PAYLOAD DATA UNUSABLE",
        glare: curve(t, [[0, 0], [0.4, 1], [12, 0.8]]),
        attErr: 3 + Math.sin(t * 2.1) * 2.5, jitter: 1.4,
        command: "IMAGE", decidedBy: "planner", mode: "NOMINAL", decisionMs: 1.6, late: 0,
      };
    },
    outcome: {
      prot: { status: "RECOVERED", headline: "Bad sensor isolated in 300 ms; backup tracker took over", metrics: [["Detection", "300 ms"], ["Peak error", "1.6°"], ["Images lost", "0"], ["STR-1", "restarted"]] },
      unprot: { status: "DEGRADED", headline: "Flew on a blinded sensor: pointing oscillated, images missed", metrics: [["Detection", "none"], ["Pointing error", "up to 5.5°"], ["Images lost", "6 (modelled)"], ["STR-1", "still trusted"]] },
    },
  },
  // 7 ----------------------------------------------------------------------------------------
  {
    id: "seu", title: "Radiation bit-flip", subsystem: "RADIATION", icon: I.rad,
    summary: "Over the South Atlantic Anomaly a proton flips one bit in the planner's memory: a slew of 13° becomes 141°.",
    qnx: { feature: "Every command crosses a checked message boundary", why: "Planner commands reach Core only as QNX messages, copied by the kernel from one address space to another. Shield validates each one against the safety contract before it is executed, so a corrupted command is stopped at that boundary." },
    cam: "track",
    duration: { prot: 9, unprot: 12 },
    steps: {
      prot: [
        { at: 0, kind: "fault", who: "SEU", text: "Proton hit: bit 7 of the slew command flips, 13° → 141°" },
        { at: 1.2, kind: "symptom", who: "planner", text: "Planner sends SLEW 141° to Core (MsgSend)" },
        { at: 2.2, kind: "detect", who: "shield", text: "Safety contract: slew limit 30° per step, CRC mismatch → REJECT", real: "< 1 ms" },
        { at: 3.2, kind: "act", who: "shield", text: "Last valid command kept; planner state scrubbed" },
        { at: 5, kind: "act", who: "launcher", text: "Planner restarted from a clean image in flash" },
        { at: 7, kind: "recover", who: "system", text: "Nominal. Event logged for the ground: SEU at -27.1°, -44.9°" },
      ],
      unprot: [
        { at: 0, kind: "fault", who: "SEU", text: "Proton hit: bit 7 of the slew command flips, 13° → 141°" },
        { at: 1.2, kind: "symptom", who: "planner", text: "Corrupted command executed as-is" },
        { at: 3, kind: "symptom", who: "ADCS", text: "Satellite slews 141°: the camera sweeps across the Sun" },
        { at: 7, kind: "fail", who: "payload", text: "Detector over-exposed: imager damaged (modelled)" },
        { at: 10, kind: "fail", who: "payload", text: "Payload offline for the rest of the mission" },
      ],
    },
    effect(t, p) {
      const flash = curve(t, [[0, 1], [0.6, 0]]);
      if (p) return {
        alert: t < 3.2 ? 2 : t < 7 ? 1 : 0,
        banner: t < 3.2 ? "CORRUPTED COMMAND · REJECTED" : t < 7 ? "PLANNER SCRUB" : undefined,
        flash, attErr: curve(t, [[0, 0], [2.2, 0.4], [4, 0.02]]),
        command: between(t, 2.2, 7) ? "HOLD (last valid)" : "IMAGE", decidedBy: between(t, 2.2, 7) ? "shield" : "planner",
        mode: between(t, 1.2, 7) ? "DEGRADED" : "NOMINAL", decisionMs: between(t, 2.2, 7) ? shieldMs() : 1.6 + jit(0.6), late: 0,
        planner: between(t, 3.2, 7) ? "restarting" : "ok", procs: { planner: between(t, 3.2, 7) ? "spawn" : "ok", shield: between(t, 2.2, 4) ? "boost" : "ok" },
      };
      return {
        alert: 2, banner: t < 7 ? "UNCOMMANDED SLEW" : "PAYLOAD DAMAGED",
        flash, attErr: curve(t, [[0, 0], [1.2, 0], [6, 141], [12, 141]]), glare: between(t, 4, 7) ? 1 : 0,
        command: "SLEW 141°", decidedBy: "planner", mode: t < 7 ? "NOMINAL" : "DEGRADED", decisionMs: 1.6, late: 0,
        feedNoise: t > 7 ? 0.8 : between(t, 4, 7) ? 0.5 : 0,
      };
    },
    outcome: {
      prot: { status: "RECOVERED", headline: "Corrupted command stopped at the message boundary", metrics: [["Detection", "< 1 ms"], ["Bad commands executed", "0"], ["Planner", "restarted clean"], ["Payload", "unharmed"]] },
      unprot: { status: "DEGRADED", headline: "One flipped bit slewed the camera through the Sun", metrics: [["Detection", "none"], ["Bad commands executed", "1"], ["Slew", "141°"], ["Payload", "lost (modelled)"]] },
    },
  },
  // 8 ----------------------------------------------------------------------------------------
  {
    id: "thermal", title: "Battery heater stuck on", subsystem: "THERMAL", icon: I.temp,
    summary: "The battery heater relay welds shut; the battery heats up towards thermal runaway.",
    qnx: { feature: "Thermal limit enforced on a fixed schedule", why: "Shield's thermal rule runs every step at priority 50. On QNX a busy planner or a flood of messages cannot delay that check, so the cut-off happens at the limit, not some time after it." },
    cam: "cinematic",
    duration: { prot: 12, unprot: 12 },
    steps: {
      prot: [
        { at: 0, kind: "fault", who: "thermal", text: "Heater relay K4 welded closed: 6 W into the battery" },
        { at: 1.5, kind: "symptom", who: "thermal", text: "Battery 24 °C and rising 1.2 °C/min" },
        { at: 4, kind: "detect", who: "shield", text: "Battery at 40 °C: thermal limit T1 reached", real: "same step" },
        { at: 5, kind: "act", who: "shield", text: "Heater power line switched off at the PDU, loads reduced" },
        { at: 7, kind: "symptom", who: "thermal", text: "Battery cooling through the radiators" },
        { at: 10, kind: "recover", who: "thermal", text: "Battery 26 °C; heater line stays isolated, backup heater in use" },
      ],
      unprot: [
        { at: 0, kind: "fault", who: "thermal", text: "Heater relay K4 welded closed: 6 W into the battery" },
        { at: 4, kind: "symptom", who: "thermal", text: "Battery 40 °C, nothing acts on it" },
        { at: 7, kind: "symptom", who: "thermal", text: "55 °C: capacity fading, cells swelling" },
        { at: 10.5, kind: "fail", who: "thermal", text: "Thermal runaway: battery lost (modelled)" },
      ],
    },
    effect(t, p) {
      if (p) {
        const temp = curve(t, [[0, 12], [4, 40], [5, 41], [10, 26], [12, 24]]);
        return {
          alert: t < 5 ? (t < 3 ? 1 : 2) : t < 10 ? 1 : 0,
          banner: t < 5 ? "BATTERY OVER-TEMPERATURE" : t < 10 ? "HEATER LINE ISOLATED · COOLING" : undefined,
          tempC: temp, heat: Math.max(0, (temp - 18) / 24),
          command: between(t, 4, 10) ? "SAFE" : "IMAGE", decidedBy: between(t, 4, 10) ? "shield" : "planner",
          mode: between(t, 4, 10) ? "SAFE" : "NOMINAL", decisionMs: between(t, 4, 10) ? shieldMs() : 1.6 + jit(0.6), late: 0,
          procs: { shield: between(t, 4, 5.5) ? "boost" : "ok" },
        };
      }
      const temp = curve(t, [[0, 12], [4, 40], [7, 55], [10.5, 80], [12, 95]]);
      return {
        alert: t < 4 ? 1 : 2, banner: t < 10.5 ? "BATTERY OVER-TEMPERATURE" : "LOSS OF MISSION",
        tempC: temp, heat: Math.min(1, (temp - 18) / 40),
        battery: t > 10.5 ? curve(t, [[10.5, 0], [12, -0.7]]) : 0,
        command: "IMAGE", decidedBy: "planner", mode: t < 10.5 ? "NOMINAL" : "LOST", decisionMs: 1.6, late: 0,
      };
    },
    outcome: {
      prot: { status: "SAFE · DEGRADED", headline: "Cut off at exactly 40 °C; battery protected", metrics: [["Peak temperature", "41 °C"], ["Reaction", "same control step"], ["Battery health", "100 %"], ["Heater", "backup in use"]] },
      unprot: { status: "MISSION LOSS", headline: "Nothing watched the temperature; the battery went into runaway", metrics: [["Peak temperature", "95 °C"], ["Reaction", "none"], ["Battery health", "0 %"], ["Satellite", "lost (modelled)"]] },
    },
  },
  // 9 ----------------------------------------------------------------------------------------
  {
    id: "driver", title: "Camera driver crashes", subsystem: "DRIVERS", icon: I.chip,
    summary: "The imager driver crashes during a readout. On most systems that driver lives inside the kernel.",
    qnx: { feature: "Drivers are ordinary processes, restarted without a reboot", why: "On QNX the camera driver is a user-space resource manager, like our /dev/eclipse. When it crashes, the kernel and every other process keep running; the driver is restarted and re-registers its /dev entry. A kernel-mode driver crash takes the whole OS down instead." },
    cam: "keep", slowmo: "Slowed down about 20×. Timings shown are the real ones.",
    duration: { prot: 8, unprot: 12 },
    steps: {
      prot: [
        { at: 0, kind: "fault", who: "imager", text: "Imager driver dereferences a stale DMA buffer: SIGSEGV", real: "t = 0" },
        { at: 0.8, kind: "info", who: "kernel", text: "Kernel, Shield, Core, io-sock keep running; only /dev/imager is gone" },
        { at: 1.8, kind: "detect", who: "core", text: "open(\"/dev/imager\") fails: payload marked unavailable", real: "< 1 ms" },
        { at: 3, kind: "act", who: "launcher", text: "Driver respawned, re-registers /dev/imager (resmgr_attach)", real: "≈ 60 ms" },
        { at: 4.5, kind: "act", who: "payload", text: "Interrupted readout retried from the sensor buffer" },
        { at: 6, kind: "recover", who: "payload", text: "Live feed back, scene recovered, no reboot" },
      ],
      unprot: [
        { at: 0, kind: "fault", who: "imager", text: "Kernel-mode camera driver dereferences a stale DMA buffer" },
        { at: 1, kind: "fail", who: "kernel", text: "Kernel oops in driver context: kernel panic" },
        { at: 2, kind: "symptom", who: "system", text: "Whole computer rebooting: ADCS, power control, comms all down" },
        { at: 10, kind: "info", who: "system", text: "Back after ~60 s; readout lost, downlink window shortened (modelled)" },
      ],
    },
    effect(t, p) {
      if (p) return {
        alert: t < 3 ? 2 : t < 6 ? 1 : 0,
        banner: t < 3 ? "IMAGER DRIVER TERMINATED" : t < 6 ? "DRIVER RESTARTED · RETRYING READOUT" : undefined,
        feedNoise: t < 4.5 ? 1 : t < 6 ? curve(t, [[4.5, 0.6], [6, 0]]) : 0,
        command: "IMAGE", decidedBy: "planner", mode: between(t, 0.5, 6) ? "DEGRADED" : "NOMINAL", decisionMs: 1.6 + jit(0.6), late: 0,
        procs: { imager: t < 3 ? "dead" : t < 4.5 ? "spawn" : "ok" },
      };
      const down = between(t, 1, 10);
      return {
        alert: 2, banner: down ? "KERNEL PANIC · REBOOTING" : t < 1 ? "DRIVER FAULT" : "RECOVERED AFTER REBOOT",
        feedNoise: t < 10.5 ? 1 : 0, link: down ? "lost" : "ok",
        attErr: down ? curve(t, [[1, 0], [10, 3.8]]) : t >= 10 ? curve(t, [[10, 3.8], [12, 0.6]]) : 0,
        command: down ? "—" : "IMAGE", decidedBy: down ? "none" : "planner", mode: down ? "REBOOT" : "DEGRADED",
        decisionMs: down ? null : 1.6, late: Math.max(0, Math.floor((Math.min(t, 10) - 1) * 6.6)),
        procs: down ? { shield: "off", core: "off", gateway: "off", planner: "off", iosock: "off", imager: "off" } : { imager: t < 1 ? "dead" : "ok" },
      };
    },
    outcome: {
      prot: { status: "RECOVERED", headline: "Driver restarted in about 60 ms; nothing else noticed", metrics: [["Other processes affected", "none"], ["Driver restart", "≈ 60 ms"], ["Reboot", "no"], ["Scene", "recovered"]] },
      unprot: { status: "DEGRADED", headline: "A driver bug became a kernel panic and a full reboot", metrics: [["Other processes affected", "all"], ["Blind time", "~60 s (modelled)"], ["Reboot", "yes"], ["Scene", "lost"]] },
    },
  },
  // 10 ---------------------------------------------------------------------------------------
  {
    id: "inversion", title: "Priority inversion", subsystem: "IPC", icon: I.flood,
    summary: "A low-priority logger floods the gateway while Shield needs it urgently. The bug that reset Mars Pathfinder in 1997.",
    qnx: { feature: "Message passing with priority inheritance", why: "When Shield (priority 50) sends to the gateway, QNX runs the gateway at Shield's priority for that request, so it overtakes the logger's backlog and any medium-priority work. On Mars Pathfinder priority inheritance was switched off, and a low-priority task kept blocking a high-priority one until the watchdog reset the computer, again and again." },
    cam: "keep", slowmo: "Slowed down about 100×. Timings shown are the real ones.",
    duration: { prot: 9, unprot: 12 },
    steps: {
      prot: [
        { at: 0, kind: "fault", who: "logger", text: "Debug logger (priority 10) floods the gateway: 5,000 msg/s" },
        { at: 1.2, kind: "symptom", who: "gateway", text: "Gateway busy serving the logger's backlog" },
        { at: 2.2, kind: "detect", who: "shield", text: "Shield (50) sends a request to the gateway (MsgSend)" },
        { at: 3.2, kind: "act", who: "kernel", text: "Gateway inherits priority 50 for Shield's message, overtakes the backlog", real: "served in 0.4 ms" },
        { at: 4.6, kind: "act", who: "shield", text: "Command issued on time; logger rate-limited" },
        { at: 7, kind: "recover", who: "system", text: "Backlog cleared, gateway back to priority 40" },
      ],
      unprot: [
        { at: 0, kind: "fault", who: "logger", text: "Debug logger (priority 10) floods the gateway" },
        { at: 2, kind: "symptom", who: "shield", text: "Shield waits for the gateway, which runs at the logger's priority" },
        { at: 3.5, kind: "symptom", who: "planner", text: "Planner (20) preempts the gateway: Shield blocked indefinitely" },
        { at: 6, kind: "fail", who: "watchdog", text: "Deadline missed, watchdog resets the computer" },
        { at: 9.5, kind: "fail", who: "watchdog", text: "Flood resumes after boot: reset again (the Pathfinder loop)" },
      ],
    },
    effect(t, p) {
      if (p) return {
        alert: t < 3.2 ? 1 : t < 7 ? 1 : 0,
        banner: t < 3.2 ? "MESSAGE FLOOD ON GATEWAY" : t < 7 ? "PRIORITY INHERITANCE ACTIVE" : undefined,
        decisionMs: t < 2.2 ? 1.6 + jit(0.6) : t < 7 ? 2.1 + jit(0.4) : 1.6 + jit(0.6), late: 0, cpu: t < 7 ? 64 : 22,
        command: "IMAGE", decidedBy: "planner", mode: t < 7 ? "DEGRADED" : "NOMINAL",
        procs: { logger: t < 4.6 ? "flood" : t < 7 ? "ok" : "off", gateway: between(t, 3.2, 7) ? "boost" : t < 3.2 ? "hog" : "ok", shield: between(t, 2.2, 4.6) ? "boost" : "ok" },
      };
      const reset = between(t, 6, 8.5) || t >= 10.5;
      return {
        alert: t < 3.5 ? 1 : 2, banner: reset ? "WATCHDOG RESET" : t < 3.5 ? "MESSAGE FLOOD ON GATEWAY" : "SHIELD BLOCKED",
        decisionMs: t < 2 ? 1.6 : null, late: Math.max(0, Math.floor((t - 2) * 3)), cpu: reset ? 0 : 100,
        command: reset ? "—" : "IMAGE (stale)", decidedBy: "none", mode: reset ? "REBOOT" : "DEGRADED",
        link: reset ? "lost" : "ok", feedNoise: reset ? 1 : 0,
        procs: reset ? { shield: "off", core: "off", gateway: "off", planner: "off", iosock: "off", imager: "off", logger: "off" } : { logger: "flood", gateway: "hog", shield: t > 2 ? "hung" : "ok" },
      };
    },
    outcome: {
      prot: { status: "RECOVERED", headline: "Shield's message served in 0.4 ms despite the flood", metrics: [["Deadlines missed", "0"], ["Shield request latency", "0.4 ms"], ["Resets", "0"], ["Mechanism", "priority inheritance"]] },
      unprot: { status: "DEGRADED", headline: "The Mars Pathfinder loop: blocked, reset, blocked, reset", metrics: [["Deadlines missed", "repeated"], ["Shield request latency", "unbounded"], ["Resets", "2+"], ["Mechanism", "none"]] },
    },
  },
];
