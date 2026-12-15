import React from "react";
import { AbsoluteFill, Audio, Easing, interpolate, Sequence, staticFile, useCurrentFrame } from "remotion";
import { C, FPS, MONO, SANS } from "./theme";
import { Bracket, clamp, CountUp, ease, FadeOut, Footage, Label, Panel, Rise, Rule, useIn, XFade } from "./ui";
import { Schedule } from "./motion";
import { VO, wordAt } from "./vo";
const VOD = (k: string) => VO[k].duration;
import timing from "./timing.json";

const sec = (s: number) => Math.round(s * FPS);

export { Open } from "./motion";

// ───────────────────────────────────────────────────────── 2 · ARCHITECTURE
const Box: React.FC<{ x: number; y: number; w: number; name: string; sub: string; at: number; hot?: number; hotColor?: string }> = ({ x, y, w, name, sub, at, hot = -1, hotColor = C.red }) => {
  const f = useCurrentFrame();
  const p = interpolate(f, [at, at + 18], [0, 1], { ...clamp, easing: ease });
  const h = hot >= 0 ? interpolate(f, [hot, hot + 10], [0, 1], clamp) : 0;
  return (
    <div style={{ position: "absolute", left: x, top: y, width: w, opacity: p, transform: `translateY(${(1 - p) * 20}px)` }}>
      <div style={{ background: h > 0.5 ? hotColor : C.paper, color: h > 0.5 ? C.paper : C.ink, border: `1.5px solid ${C.ink}`, boxShadow: `8px 8px 0 ${C.ink}`, padding: "16px 20px" }}>
        <div style={{ fontFamily: MONO, fontSize: 24, fontWeight: 700 }}>{name}</div>
        <div style={{ fontFamily: MONO, fontSize: 16, marginTop: 6, letterSpacing: "0.04em", opacity: 0.85 }}>{sub}</div>
      </div>
    </div>
  );
};

export const Architecture: React.FC<{ lead: number }> = ({ lead }) => {
  const f = useCurrentFrame();
  const w = (re: RegExp, n = 0) => sec(lead + wordAt("s2", re, n));
  const kIn = useIn(w(/splits/), 20);
  const cx = 1095, cy = 560;
  // message dots: planner → kernel → shield → kernel → core, looping once the boxes are up
  const loopStart = w(/checks/);
  const lateAt = w(/late/) - 4;
  const late = f >= lateAt;
  const LOOP = 84;
  const lp = f > loopStart ? ((f - (late ? lateAt : loopStart)) % LOOP) / LOOP : -1;
  // normal: planner → kernel → Shield → kernel → gateway. Late: Shield sends its own safe command.
  const path: [number, number][] = late ? [[cx, 300], [cx, cy], [cx, cy], [1245, 560], [1245, 560]] : [[945, 560], [cx, cy], [cx, 300], [cx, cy], [1245, 560]];
  const msgLabel = late ? "Shield → gateway: SAFE command, on time" : ["planner MsgSend → proposal", "procnto passes the message", "Shield MsgReceive → checks it", "Shield → gateway: COMMAND"][Math.min(3, Math.floor(Math.max(0, lp) * 4))];
  const seg = lp < 0 ? null : (() => {
    const i = Math.min(3, Math.floor(lp * 4)), u = Easing.inOut(Easing.cubic)(Math.min(1, (lp * 4 - i) * 1.4));
    const [a, b] = [path[i], path[i + 1]];
    return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
  })();
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", left: 120, top: 170, width: 430 }}>
        <Label color={C.red}>No one on board to press reset</Label>
        <Rise text="One flight computer. Separate processes." at={sec(lead + 0.3)} size={62} style={{ marginTop: 18 }} lh={1.02} />
        <div style={{ marginTop: 40, fontFamily: SANS, fontSize: 27, lineHeight: 1.35, color: C.mid, opacity: useIn(w(/planner/), 20) }}>
          The planner proposes. <b style={{ color: C.ink }}>Shield</b> checks every proposal, and commands on its own if the planner is late.
        </div>
      </div>
      <svg style={{ position: "absolute", inset: 0 }} width={1920} height={1080}>
        {[[800, 560], [cx, 300], [1390, 560], [cx, 820]].map(([x, y], i) => {
          const p = interpolate(f, [w(/processes/) + i * 4, w(/processes/) + 20 + i * 4], [0, 1], clamp);
          return <line key={i} x1={cx} y1={cy} x2={cx + (x - cx) * p} y2={cy + (y - cy) * p} stroke={C.ink} strokeWidth={1.5} strokeDasharray="6 6" />;
        })}
      </svg>
      {lp >= 0 && (
        <div style={{ position: "absolute", left: cx + 30, top: cy + 140, opacity: Math.min(1, (f - loopStart) / 8), background: late ? C.red : C.ink, color: C.paper, fontFamily: MONO, fontSize: 17, padding: "6px 12px", letterSpacing: "0.04em" }}>{msgLabel}</div>
      )}
      {late && (
        <div style={{ position: "absolute", left: 600, top: 452, background: C.red, color: C.paper, fontFamily: MONO, fontSize: 17, fontWeight: 700, padding: "5px 10px", letterSpacing: "0.1em", opacity: interpolate(f, [lateAt, lateAt + 6], [0, 1], clamp) }}>✕ PLANNER LATE</div>
      )}
      <div style={{ position: "absolute", left: cx - 110, top: cy - 110, width: 220, height: 220, borderRadius: "50%", background: C.ink, color: C.paper, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", transform: `scale(${kIn})` }}>
        <div style={{ fontFamily: MONO, fontSize: 26, fontWeight: 700 }}>procnto</div>
        <div style={{ fontFamily: MONO, fontSize: 15, marginTop: 6, letterSpacing: "0.1em" }}>QNX MICROKERNEL</div>
      </div>
      <Box x={cx - 175} y={190} w={350} name="eclipse_shield" sub="SAFETY · PRIO 50 · FIFO" at={w(/processes/) + 6} hot={w(/Shield/)} />
      <div style={{ opacity: f >= w(/late/) - 4 ? 0.35 : 1 }}><Box x={600} y={500} w={340} name="eclipse_core" sub="PLANNER · SCHED_SPORADIC" at={w(/processes/) + 10} hot={w(/planner/)} hotColor={C.ink} /></div>
      <Box x={1250} y={500} w={330} name="eclipse_gateway" sub="LINK · /dev/eclipse · 40" at={w(/processes/) + 14} />
      <Box x={cx - 175} y={790} w={350} name="eclipse_launcher" sub="SPAWNS · RESTARTS" at={w(/processes/) + 18} />
      <svg style={{ position: "absolute", inset: 0, pointerEvents: "none" }} width={1920} height={1080}>
        {seg && <circle cx={seg[0]} cy={seg[1]} r={16} fill={C.red} opacity={0.18} />}
        {seg && <circle cx={seg[0]} cy={seg[1]} r={9} fill={C.red} />}
      </svg>
      {/* priority ladder */}
      <div style={{ position: "absolute", left: 1680, top: 190, width: 160, height: 700, opacity: useIn(w(/priority/), 20) }}>
        <Label size={14}>Priority</Label>
        <div style={{ position: "absolute", left: 20, top: 40, bottom: 0, width: 2, background: C.ink }} />
        {[[50, "Shield", C.red], [45, "Launcher", C.ink], [40, "Gateway", C.ink], [35, "Core high", C.ink], [30, "Runaway load", C.mid], [20, "Core low", C.ink]].map(([p, n, col]) => (
          <div key={n as string} style={{ position: "absolute", left: 10, top: 40 + (60 - (p as number)) * 14, display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ width: 22, height: 2, background: col as string }} />
            <div style={{ fontFamily: MONO, fontSize: 15, color: col as string }}><b>{p as number}</b> {n as string}</div>
          </div>
        ))}
      </div>
    </AbsoluteFill>
  );
};

// ───────────────────────────────────────────────────────── 3 · ON QNX
const evidence = [
  ["MsgSend · MsgReceive · MsgReply · pulses", "flight/src/ipc_qnx.cpp"],
  ["SCHED_SPORADIC CPU budget for the planner", "flight/src/rt.cpp"],
  ["/dev/eclipse resource manager · resmgr_attach", "flight/src/devfs_qnx.cpp"],
  ["Crash and hang restart · posix_spawn", "flight/src/apps/eclipse_launcher.cpp"],
  ["Kernel traces · tracelogger, traceprinter", "qnx/eclipse.sh trace"],
];
export const OnQnx: React.FC<{ lead: number }> = ({ lead }) => {
  const f = useCurrentFrame();
  const w = (re: RegExp, n = 0) => sec(lead + wordAt("s3", re, n));
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", left: 120, top: 160, width: 640 }}>
        <Label color={C.red}>Built for and tested on QNX 8.0</Label>
        <Rise text="Real flight software. Real microkernel." at={sec(lead + 0.2)} size={58} style={{ marginTop: 16 }} lh={1.02} />
        <div style={{ marginTop: 36, display: "flex", gap: 0, border: `1.5px solid ${C.ink}`, width: 600, opacity: useIn(w(/cross-compiled/), 16) }}>
          {[["SDK", "QNX SDP 8.0"], ["TARGET", "x86_64 · QEMU"], ["TOOLCHAIN", "qcc · CMake"]].map(([k, v], i) => (
            <div key={k} style={{ flex: 1, padding: "12px 14px", borderLeft: i ? `1.5px solid ${C.ink}` : "none" }}>
              <Label size={13}>{k}</Label>
              <div style={{ fontFamily: MONO, fontSize: 19, fontWeight: 700, color: C.ink, marginTop: 4 }}>{v}</div>
            </div>
          ))}
        </div>
        <div style={{ marginTop: 34 }}>
          {evidence.map(([what, where], i) => {
            const p = interpolate(f, [w(/target/) + i * 6, w(/target/) + 16 + i * 6], [0, 1], { ...clamp, easing: ease });
            return (
              <div key={where} style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", borderTop: `1px solid ${C.faint}`, padding: "11px 0", opacity: p, transform: `translateX(${(1 - p) * -20}px)` }}>
                <div style={{ fontFamily: SANS, fontSize: 21, fontWeight: 600, color: C.ink }}>{what}</div>
                <div style={{ fontFamily: MONO, fontSize: 14, color: C.mid }}>{where}</div>
              </div>
            );
          })}
        </div>
      </div>
      <Panel x={850} y={180} w={960} h={540} at={sec(lead + 0.6)} fig="FIG. 02" title="QNX Inside · planner hang, then crash">
        <XFade
          at={w(/Crash/) - 10}
          a={
            <Footage src="cap/qnx_hang_slow.mp4" w={960} h={540} cams={[[0, 1, 800, 450], [w(/box/), 1.55, 430, 450], [w(/message/), 1.7, 430, 470]]}>
              <Bracket at={w(/box/) + 8} x={330} y={213} w={202} h={74} label="SHIELD · PRIO 50" />
              <Bracket at={w(/box/) + 20} x={40} y={562} w={202} h={72} label="PLANNER · PRIO 20" color={C.ink} />
              <Bracket at={w(/microkernel/) - 6} x={360} y={400} w={140} h={140} label="PROCNTO" color={C.ink} />
            </Footage>
          }
          b={
            <Footage src="cap/qnx_crash.mp4" w={960} h={540} cams={[[0, 1.7, 300, 520], [sec(4), 1.8, 300, 540]]}>
              <Bracket at={14} x={40} y={562} w={202} h={100} label="PLANNER CRASHED → RESTARTED" />
              <Bracket at={30} x={330} y={213} w={202} h={74} label="SHIELD KEEPS RUNNING" color={C.ink} />
            </Footage>
          }
        />
      </Panel>
      <div style={{ position: "absolute", left: 850, top: 770, width: 960, display: "flex", gap: 24 }}>
        {[["Isolation", "Every process has its own memory", w(/box/)], ["Message passing", "Every message goes through procnto", w(/message/)], ["Restart", "A crashed planner comes back; Shield never stops", w(/Crash/)]].map(([k, v, at]) => {
          const p = interpolate(f, [at as number, (at as number) + 16], [0, 1], { ...clamp, easing: ease });
          return (
            <div key={k as string} style={{ flex: 1, borderTop: `3px solid ${C.red}`, paddingTop: 12, opacity: p, transform: `translateY(${(1 - p) * 16}px)` }}>
              <Label size={14} color={C.red}>{k as string}</Label>
              <div style={{ fontFamily: SANS, fontSize: 23, fontWeight: 600, color: C.ink, marginTop: 6, lineHeight: 1.2 }}>{v as string}</div>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

/** Optional: the user's own screen recording of `qnx/eclipse.sh showcase` on the QNX VM. */
export const QnxTerminal: React.FC<{ src: string; dur: number }> = ({ src, dur }) => (
  <AbsoluteFill>
    <div style={{ position: "absolute", left: 120, top: 150 }}>
      <Label color={C.red}>Recorded on the QNX 8.0 target</Label>
    </div>
    <Panel x={120} y={210} w={1680} h={760} at={4} fig="FIG. 02b" title="qnx/eclipse.sh showcase">
      <Footage src={src} w={1680} h={760} cams={[[0, 1, 800, 450], [dur, 1.04, 800, 450]]} />
    </Panel>
  </AbsoluteFill>
);

// ───────────────────────────────────────────────────────── 4/5 · CPU STARVATION
const Readout: React.FC<{ rows: [string, string, string, number][] }> = ({ rows }) => {
  const f = useCurrentFrame();
  return (
    <div style={{ position: "absolute", left: 1450, top: 190, width: 360 }}>
      {rows.map(([k, v, col, at], i) => {
        const p = interpolate(f, [at, at + 14], [0, 1], { ...clamp, easing: ease });
        return (
          <div key={i} style={{ borderTop: `2px solid ${C.ink}`, padding: "14px 0 22px", opacity: p, transform: `translateX(${(1 - p) * 24}px)` }}>
            <Label size={14}>{k}</Label>
            <div style={{ fontFamily: SANS, fontSize: 38, fontWeight: 700, letterSpacing: "-0.02em", color: col, marginTop: 6, lineHeight: 1.05 }}>{v}</div>
          </div>
        );
      })}
    </div>
  );
};

export const Starve: React.FC<{ lead: number }> = ({ lead }) => {
  const f = useCurrentFrame();
  const w = (re: RegExp, n = 0) => sec(lead + wordAt("s4", re, n));
  const swap = w(/Shield/) - 8;
  return (
    <AbsoluteFill>
      <FadeOut at={swap} dur={10}>
        <div style={{ position: "absolute", left: 120, top: 112 }}><Label color={C.red}>Fault 1 · CPU starvation · QNX + Shield</Label></div>
        <Panel x={120} y={190} w={1270} h={714} at={4} fig="FIG. 03" title="Anomaly Lab · run A, protected">
          <Footage src="cap/starve_p.mp4" w={1270} h={714} cams={[[0, 1, 800, 450], [w(/Four/), 1.35, 800, 300], [w(/planner/), 1.75, 1095, 790]]}>
            <Bracket at={w(/Four/) + 6} out={w(/planner/) - 4} x={532} y={70} w={536} h={36} label="4 THREADS · PRIO 30 · 100 % CPU" />
            <Bracket at={w(/planner/) + 10} x={945} y={735} w={300} h={150} label="DECISION TIME vs 150 ms" />
          </Footage>
        </Panel>
        <Readout rows={[
          ["Fault", "4 threads at prio 30 saturate every core", C.ink, w(/Four/)],
          ["Planner · prio 20", "Starved", C.mid, w(/planner/)],
        ]} />
      </FadeOut>
      {f >= swap + 6 && <Schedule at={swap + 6} dur={sec(lead + VOD("s4")) - swap - 6} />}
      <Sequence from={w(/Four/) - 4}><Audio src={staticFile("sfx/alarm.mp3")} volume={0.25} /></Sequence>
    </AbsoluteFill>
  );
};

export const StarveUnprotected: React.FC<{ lead: number }> = () => (
  <AbsoluteFill>
    <div style={{ position: "absolute", left: 120, top: 112 }}><Label color={C.red}>Fault 1 · same load · no real-time guarantees</Label></div>
    <Panel x={120} y={190} w={1270} h={714} at={0} fig="FIG. 04" title="Anomaly Lab · run B, unprotected" accent={C.red}>
      <Footage src="cap/starve_u.mp4" startFrom={sec(1.5)} w={1270} h={714} cams={[[0, 1.3, 800, 320], [60, 1.75, 1095, 790]]}>
        <Bracket at={6} out={50} x={532} y={70} w={536} h={36} label="SAME LOAD · NO GUARANTEES" />
        <Bracket at={66} x={945} y={735} w={300} h={150} label="DEADLINE MISSED" />
      </Footage>
    </Panel>
    <Readout rows={[["Fallback", "Waits behind the load", C.ink, 10], ["Result", "Deadlines missed", C.red, 50]]} />
  </AbsoluteFill>
);

// ───────────────────────────────────────────────────────── 6 · THE MEASUREMENT
type Key = "linux" | "qnx10" | "qnx20";
const LO = 118, HI = 166, BIN = 0.5;
const hist = (k: Key) => {
  const n = Math.round((HI - LO) / BIN);
  const b = new Array(n).fill(0);
  for (const v of (timing as Record<Key, { ms: number[] }>)[k].ms) {
    const i = Math.floor((v - LO) / BIN);
    if (i >= 0 && i < n) b[i]++;
  }
  return b as number[];
};
const H = { linux: hist("linux"), qnx10: hist("qnx10"), qnx20: hist("qnx20") };
const PEAK = Math.sqrt(Math.max(...H.linux, ...H.qnx10, ...H.qnx20));

const Hist: React.FC<{ k: Key; y: number; at: number; name: string; guard: string; late: number; worst: string; color: string; decide: number }> = ({ k, y, at, name, guard, late, worst, color, decide }) => {
  const f = useCurrentFrame();
  const p = interpolate(f, [at, at + 30], [0, 1], { ...clamp, easing: ease });
  const X0 = 560, W = 1000, RH = 190;
  const xOf = (ms: number) => X0 + ((ms - LO) / (HI - LO)) * W;
  const count = Math.round(interpolate(f, [at + 10, at + 40], [0, late], clamp));
  return (
    <div style={{ position: "absolute", left: 0, top: y, width: 1920, height: RH, opacity: interpolate(f, [at, at + 10], [0, 1], clamp) }}>
      <div style={{ position: "absolute", left: 120, top: 40, width: 400 }}>
        <div style={{ fontFamily: SANS, fontSize: 40, fontWeight: 700, letterSpacing: "-0.02em", color: C.ink }}>{name}</div>
        <Label size={15} style={{ marginTop: 6 }}>{guard}</Label>
      </div>
      <svg style={{ position: "absolute", left: 0, top: 0 }} width={1920} height={RH}>
        <line x1={X0} y1={RH - 20} x2={X0 + W} y2={RH - 20} stroke={C.ink} strokeWidth={1.5} />
        <line x1={xOf(decide)} y1={10} x2={xOf(decide)} y2={RH - 20} stroke={C.ink} strokeWidth={1.5} strokeDasharray="5 5" opacity={p} />
        <text x={xOf(decide) - 8} y={24} textAnchor="end" fontFamily="JetBrains Mono" fontSize={14} fill={C.mid} opacity={p}>DECIDES AT {decide} ms</text>
        {H[k].map((c, i) => {
          const ms = LO + i * BIN;
          const h = c ? Math.max(4, (Math.sqrt(c) / PEAK) * (RH - 40)) * Math.pow(p, 0.8) : 0;
          const reveal = interpolate(f, [at + (i / H[k].length) * 24, at + (i / H[k].length) * 24 + 8], [0, 1], clamp);
          return <rect key={i} x={xOf(ms) + 1} y={RH - 20 - h * reveal} width={(W / H[k].length) - 2} height={h * reveal} fill={ms >= 150 ? C.red : color} />;
        })}
      </svg>
      <div style={{ position: "absolute", left: 1600, top: 30, width: 220, textAlign: "right" }}>
        <div style={{ fontFamily: SANS, fontSize: 96, fontWeight: 800, letterSpacing: "-0.05em", lineHeight: 0.9, color: late ? C.red : C.ink, fontVariantNumeric: "tabular-nums" }}>{count}</div>
        <Label size={14} style={{ marginTop: 8 }}>late · worst {worst}</Label>
      </div>
    </div>
  );
};

export const Measure: React.FC<{ lead: number }> = ({ lead }) => {
  const w = (re: RegExp, n = 0) => sec(lead + wordAt("s6", re, n));
  const X0 = 560, W = 1000;
  const xOf = (ms: number) => X0 + ((ms - LO) / (HI - LO)) * W;
  const axisIn = useIn(w(/Same/), 20);
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", left: 120, top: 112, right: 120, display: "flex", justifyContent: "space-between" }}>
        <Label color={C.red}>Measured · Shield decision time, planner starved · 2,870 decisions per run</Label>
        <Label>docs/TIMING.md</Label>
      </div>
      {/* deadline + guard markers spanning all rows */}
      <svg style={{ position: "absolute", inset: 0, opacity: axisIn }} width={1920} height={1080}>
        <line x1={xOf(150)} y1={170} x2={xOf(150)} y2={840} stroke={C.red} strokeWidth={3} />
        {[120, 130, 140, 150, 160].map((m) => (
          <text key={m} x={xOf(m)} y={866} textAnchor="middle" fontFamily="JetBrains Mono" fontSize={17} fill={m === 150 ? C.red : C.mid}>{m} ms</text>
        ))}
        <text x={xOf(150) + 10} y={190} fontFamily="JetBrains Mono" fontSize={16} fill={C.red}>DEADLINE 150 ms</text>
      </svg>
      <Hist k="linux" y={190} at={w(/Linux/)} name="Linux" guard="10 ms decision guard" late={260} worst="160.9 ms" color={C.linux} decide={140} />
      <Hist k="qnx10" y={420} at={w(/cue-nix/, 0)} name="QNX 8.0" guard="Same 10 ms guard" late={4} worst="153.9 ms" color={C.ink} decide={140} />
      <Hist k="qnx20" y={650} at={w(/guard/, 1)} name="QNX 8.0" guard="20 ms guard, sized from the QNX trace" late={0} worst="142.0 ms" color={C.ink} decide={130} />
      {/* the insight */}
      <div style={{ position: "absolute", left: 120, top: 892, opacity: useIn(w(/path/), 16), display: "flex", gap: 18, alignItems: "baseline" }}>
        <Label color={C.red} size={16}>Why the last 4</Label>
        <div style={{ fontFamily: SANS, fontSize: 25, fontWeight: 600, color: C.ink }}>QNX's trace: timer-to-command latency peaked at 13.9 ms, over the 10 ms guard.</div>
      </div>
      <Sequence from={w(/zero/)}><Audio src={staticFile("sfx/hit.mp3")} volume={0.35} /></Sequence>
    </AbsoluteFill>
  );
};

// ───────────────────────────────────────────────────────── 7 · SOLAR SHORT
export const Solar: React.FC<{ lead: number }> = ({ lead }) => {
  const f = useCurrentFrame();
  const w = (re: RegExp, n = 0) => sec(lead + wordAt("s7", re, n));
  const cut = w(/Without/) - 6;
  const before = f < cut;
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", left: 120, top: 112 }}><Label color={C.red}>Fault 2 · solar array short circuit</Label></div>
      <Panel x={120} y={190} w={1270} h={714} at={4} fig={before ? "FIG. 06" : "FIG. 07"} title={before ? "Shield on · power rule checked every step" : "Shield off · same fault"} accent={before ? C.ink : C.red}>
        <XFade
          at={cut}
          dur={16}
          a={
            <Footage src="cap/solar_p.mp4" w={1270} h={714} cams={[[0, 1, 800, 450], [w(/Short/), 1.35, 800, 380], [w(/switches/), 1.45, 800, 250]]}>
              <Bracket at={w(/Short/) + 6} out={w(/switches/) - 6} x={532} y={70} w={536} h={36} label="−58 % ARRAY CURRENT" />
              <Bracket at={w(/switches/) + 4} x={532} y={70} w={536} h={36} label="SHIELD: PAYLOAD OFF · CHARGE" />
            </Footage>
          }
          b={
            <Footage src="cap/solar_u.mp4" startFrom={sec(8.5)} w={1270} h={714} cams={[[0, 1.2, 800, 400], [sec(2.5), 1.75, 1330, 560]]}>
              <Bracket at={sec(2.6)} x={1262} y={472} w={312} h={150} label="DRAINED (MODELLED)" />
            </Footage>
          }
        />
      </Panel>
      <FadeOut at={cut} dur={8}>
        <Readout rows={[
          ["Fault", "6 cell strings short, −58 % array current", C.ink, w(/Short/)],
          ["Shield forecast", "Battery below its 30 % floor", C.red, w(/forecasts/)],
          ["Action", "Payload off · charge mode", C.ink, w(/switches/)],
        ]} />
      </FadeOut>
      <Sequence from={cut + 6} layout="none">
        <Readout rows={[["Without Shield", "Imaging continues into eclipse", C.ink, 6], ["Outcome", "Brownout", C.red, w(/browns/) - cut - 6]]} />
      </Sequence>
      <Sequence from={w(/Short/) - 3}><Audio src={staticFile("sfx/alarm.mp3")} volume={0.22} /></Sequence>
    </AbsoluteFill>
  );
};

// ───────────────────────────────────────────────────────── 8 · RESULTS
const Stat: React.FC<{ x: number; y: number; v: React.ReactNode; k: string; at: number; color?: string; size?: number }> = ({ x, y, v, k, at, color = C.ink, size = 150 }) => {
  const p = useIn(at, 22);
  return (
    <div style={{ position: "absolute", left: x, top: y, opacity: p, transform: `translateY(${(1 - p) * 30}px)` }}>
      <div style={{ fontFamily: SANS, fontSize: size, fontWeight: 800, letterSpacing: "-0.055em", lineHeight: 0.9, color }}>{v}</div>
      <Label size={16} style={{ marginTop: 14, maxWidth: 420 }}>{k}</Label>
    </div>
  );
};
export const Results: React.FC<{ lead: number }> = ({ lead }) => {
  const w = (re: RegExp, n = 0) => sec(lead + wordAt("s8", re, n));
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", left: 120, top: 112 }}><Label color={C.red}>720 simulated missions · 6 orbits each · 20 seeds · real flight software in the loop</Label></div>
      <Stat x={120} y={220} v={<CountUp at={w(/720/)} to={720} />} k="Missions flown" at={w(/720/)} />
      <Stat x={620} y={220} v={<CountUp at={w(/simulated/)} to={413280} dur={40} />} k="One-minute control steps" at={w(/simulated/)} />
      <Stat x={1420} y={220} v="0" k="Steps without a command, including planner crash, hang and starvation" at={w(/without/)} color={C.red} />
      <Rule at={w(/power/)} x={120} y={560} w={1680} />
      <div style={{ position: "absolute", left: 120, top: 590 }}><Label>Solar-panel degradation · predictive vs reactive planner · paired by seed, mean [95 % CI]</Label></div>
      <Stat x={120} y={660} v={<>+<CountUp at={w(/science/)} to={443} /></>} k="Science value captured [+369, +516]" at={w(/science/)} size={130} />
      <Stat x={720} y={660} v={<>−<CountUp at={w(/reserve/)} to={208} /> min</>} k="Below the 25 % battery reserve [−246, −169]" at={w(/reserve/)} size={130} />
    </AbsoluteFill>
  );
};

// ───────────────────────────────────────────────────────── 9 · END
export const End: React.FC<{ lead: number }> = ({ lead }) => {
  return (
    <AbsoluteFill>
      <Panel x={1210} y={170} w={590} h={460} at={2} fig="FIG. 08" title="Eclipse-1">
        <Footage src="cap/hero_slow.mp4" w={590} h={460} cams={[[0, 1.25, 800, 450], [sec(13), 1.5, 800, 430]]} />
      </Panel>
      <div style={{ position: "absolute", left: 120, top: 250 }}>
        <Rise text="EclipseOS" at={sec(lead) - 4} size={200} weight={800} />
        <Rise text="A flight computer that answers on time." at={sec(lead + 1.2)} size={50} weight={600} color={C.mid} style={{ marginTop: 18 }} />
      </div>
      <div style={{ position: "absolute", left: 120, top: 690, display: "flex", gap: 0, border: `1.5px solid ${C.ink}`, boxShadow: `10px 10px 0 ${C.ink}`, background: C.paper, opacity: useIn(sec(lead + 4), 20) }}>
        {[["Code", "github.com/PraptiPatra/EclipseOS"], ["Live demo", "eclipseos-five.vercel.app"], ["Runs on", "QNX SDP 8.0 · x86_64 QEMU"]].map(([k, v], i) => (
          <div key={k} style={{ padding: "20px 28px", borderLeft: i ? `1.5px solid ${C.ink}` : "none", background: i === 0 ? C.ink : C.paper }}>
            <Label size={14} color={i === 0 ? C.faint : C.mid}>{k}</Label>
            <div style={{ fontFamily: MONO, fontSize: 25, fontWeight: 700, marginTop: 6, color: i === 0 ? C.paper : C.ink }}>{v}</div>
          </div>
        ))}
      </div>
      <div style={{ position: "absolute", left: 120, top: 860, opacity: useIn(sec(lead + 6), 20) }}>
        <Label>Apache-2.0 · QNX Global Hackathon 2026 · includes a QNX resource-manager codelab</Label>
      </div>
    </AbsoluteFill>
  );
};

