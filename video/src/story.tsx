// Story scenes: the mission (what Eclipse-1 is for), the Anomaly Lab, and the full package.
import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame } from "remotion";
import { C, FPS, MONO, SANS } from "./theme";
import { Bracket, clamp, ease, Footage, Label, Panel, Rise, useIn } from "./ui";
import { wordAt } from "./vo";

const sec = (s: number) => Math.round(s * FPS);

// ───────────────────────────────────────── 01 · THE MISSION
/** One orbit as a strip: sunlit imaging, a ground-station pass, then eclipse on battery. */
const OrbitStrip: React.FC<{ x: number; y: number; w: number; t: Record<string, number> }> = ({ x, y, w, t }) => {
  const f = useCurrentFrame();
  const T = 95; // minutes per orbit (500 km sun-synchronous)
  const ECL = 60; // eclipse from minute 60 to 95 (≈35 min)
  const xOf = (m: number) => (m / T) * w;
  const draw = interpolate(f, [t.in, t.in + 24], [0, 1], { ...clamp, easing: ease });
  const cursor = interpolate(f, [t.in + 10, t.end], [0, T], clamp);
  const show = (k: string) => interpolate(f, [t[k], t[k] + 14], [0, 1], { ...clamp, easing: ease });
  // battery: charges in sunlight (a dip while imaging / downlinking), drains in eclipse
  const batt = (m: number) => (m < ECL ? 62 + (m / ECL) * 30 - (m > 38 && m < 48 ? (m - 38) * 0.4 : 0) : 92 - ((m - ECL) / (T - ECL)) * 34);
  const BH = 70;
  const pts = Array.from({ length: 96 }, (_, i) => i).filter((m) => m <= cursor).map((m) => `${xOf(m).toFixed(1)},${(BH - ((batt(m) - 50) / 50) * BH).toFixed(1)}`).join(" ");
  const imgs = [8, 15, 22, 29];
  return (
    <div style={{ position: "absolute", left: x, top: y, width: w, opacity: draw }}>
      <div style={{ display: "flex", justifyContent: "space-between" }}>
        <Label size={14} color={C.ink}>One orbit · ≈95 min</Label>
        <Label size={14}>Battery</Label>
      </div>
      <svg width={w} height={BH + 74} style={{ marginTop: 10, overflow: "visible" }}>
        <defs>
          <pattern id="night" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="8" height="8" fill={C.ink} /><line x1="0" y1="0" x2="0" y2="8" stroke="#2a2a26" strokeWidth="3" />
          </pattern>
        </defs>
        {/* battery curve */}
        <polyline points={pts} fill="none" stroke={C.red} strokeWidth={3} />
        {/* day / night band */}
        <rect x={0} y={BH + 10} width={xOf(ECL) * draw} height={26} fill="#E9C46A" opacity={0.55} />
        <rect x={xOf(ECL)} y={BH + 10} width={(w - xOf(ECL)) * show("shadow")} height={26} fill="url(#night)" />
        <text x={8} y={BH + 28} fontFamily="JetBrains Mono" fontSize={14} fill={C.ink}>SUNLIGHT · SOLAR POWER</text>
        <text x={xOf(ECL) + 10} y={BH + 28} fontFamily="JetBrains Mono" fontSize={14} fill={C.paper} opacity={show("shadow")}>EARTH'S SHADOW · BATTERY ONLY · ≈35 min</text>
        {/* imaging */}
        {imgs.map((m, i) => (
          <g key={m} opacity={interpolate(f, [t.images + i * 4, t.images + i * 4 + 8], [0, 1], clamp)}>
            <rect x={xOf(m) - 2} y={BH + 42} width={4} height={14} fill={C.ink} />
          </g>
        ))}
        <text x={xOf(8)} y={BH + 72} fontFamily="JetBrains Mono" fontSize={13} fill={C.mid} opacity={show("images")}>IMAGE SCENES</text>
        {/* ground-station pass */}
        <g opacity={show("sends")}>
          <rect x={xOf(38)} y={BH + 42} width={xOf(10)} height={14} fill={C.red} />
          <text x={xOf(38)} y={BH + 72} fontFamily="JetBrains Mono" fontSize={13} fill={C.red}>DOWNLINK · GROUND STATION</text>
        </g>
        {/* cursor */}
        <line x1={xOf(cursor)} y1={-4} x2={xOf(cursor)} y2={BH + 40} stroke={C.ink} strokeWidth={1.5} />
      </svg>
    </div>
  );
};

export const Mission: React.FC<{ lead: number }> = ({ lead }) => {
  const f = useCurrentFrame();
  const w = (re: RegExp, n = 0) => sec(lead + wordAt("m1", re, n));
  const facts: [string, string, number][] = [
    ["Orbit", "500 km · sun-synchronous", w(/kilometres/)],
    ["Job", "Image the land in sunlight", w(/images/)],
    ["Data", "Store scenes, downlink at each pass", w(/sends/)],
    ["Power", "Solar by day · battery in eclipse", w(/shadow/)],
  ];
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", left: 120, top: 150, width: 600 }}>
        <Label color={C.red}>The mission</Label>
        <Rise text="Meet Eclipse-1." at={sec(lead) - 2} size={92} weight={800} style={{ marginTop: 16 }} />
        <div style={{ fontFamily: SANS, fontSize: 30, fontWeight: 500, color: C.mid, marginTop: 18, lineHeight: 1.25, opacity: useIn(w(/Earth-observation/), 18) }}>
          An Earth-observation satellite. Its flight computer runs EclipseOS.
        </div>
        <div style={{ marginTop: 44 }}>
          {facts.map(([k, v, at]) => {
            const p = interpolate(f, [at, at + 16], [0, 1], { ...clamp, easing: ease });
            return (
              <div key={k} style={{ display: "flex", gap: 22, alignItems: "baseline", borderTop: `1.5px solid ${C.ink}`, padding: "14px 0", opacity: p, transform: `translateX(${(1 - p) * -18}px)` }}>
                <div style={{ width: 90 }}><Label size={14} color={C.red}>{k}</Label></div>
                <div style={{ fontFamily: SANS, fontSize: 27, fontWeight: 600, color: C.ink }}>{v}</div>
              </div>
            );
          })}
        </div>
      </div>
      <Panel x={800} y={170} w={1000} h={562} at={sec(lead) + 4} fig="FIG. 01" title="Live mission control · eclipseos-five.vercel.app">
        <Footage src="cap/flight.mp4" w={1000} h={562} cams={[[0, 1, 800, 450], [sec(lead + 16), 1.04, 800, 450]]}>
          <Bracket at={w(/kilometres/)} out={w(/images/) - 4} x={10} y={76} w={296} h={200} label="500 KM · 94.5 MIN ORBIT" />
          <Bracket at={w(/images/)} out={w(/stores/) - 4} x={1252} y={76} w={330} h={266} label="PAYLOAD CAMERA" />
          <Bracket at={w(/stores/)} out={w(/sends/) - 4} x={1252} y={576} w={330} h={124} label="SCENES STORED" />
          <Bracket at={w(/sends/)} out={w(/shadow/) - 4} x={1252} y={360} w={330} h={196} label="DOWNLINK AT NEXT PASS" />
          <Bracket at={w(/shadow/)} x={360} y={746} w={880} h={80} label="SUNLIGHT · ECLIPSE · PASSES" />
        </Footage>
      </Panel>
      <OrbitStrip x={800} y={772} w={1000} t={{ in: w(/Each/) - 6, images: w(/images/), sends: w(/sends/), shadow: w(/shadow/), end: sec(lead + 16.5) }} />
    </AbsoluteFill>
  );
};

// ───────────────────────────────────────── ANOMALY LAB
const FAULTS: [string, string, boolean][] = [
  ["Planner hangs", "Software", true],
  ["Planner crashes", "Software", true],
  ["CPU starvation", "Software", true],
  ["Priority inversion", "IPC", false],
  ["Camera driver crashes", "Drivers", false],
  ["Solar array short circuit", "Power", true],
  ["Battery heater stuck on", "Thermal", false],
  ["Reaction wheel seizes", "Attitude", false],
  ["Star tracker blinded by the Sun", "Attitude", false],
  ["Radiation bit-flip", "Radiation", false],
];
export const Lab: React.FC<{ lead: number }> = ({ lead }) => {
  const f = useCurrentFrame();
  const w = (re: RegExp, n = 0) => sec(lead + wordAt("m3", re, n));
  const gridAt = w(/ten/);
  const hi = w(/injected/);
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", left: 120, top: 150 }}>
        <Label color={C.red}>Anomaly Lab · on the live site</Label>
        <Rise text="Ten ways to fail." at={sec(lead) - 2} size={84} weight={800} style={{ marginTop: 16 }} />
        <div style={{ fontFamily: SANS, fontSize: 30, fontWeight: 500, color: C.mid, marginTop: 14, opacity: useIn(w(/injected/), 18) }}>
          Injected into the real flight software. Run each with and without Shield.
        </div>
      </div>
      <div style={{ position: "absolute", left: 120, top: 460, width: 1680, display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 18 }}>
        {FAULTS.map(([name, cat, shown], i) => {
          const p = interpolate(f, [gridAt + i * 3, gridAt + i * 3 + 16], [0, 1], { ...clamp, easing: ease });
          const h = shown ? interpolate(f, [hi, hi + 12], [0, 1], clamp) : 0;
          return (
            <div key={name} style={{ height: 190, border: `1.5px solid ${C.ink}`, background: h > 0.5 ? C.ink : C.paper, boxShadow: `${8 * p}px ${8 * p}px 0 ${shown && h > 0.5 ? C.red : C.ink}`, padding: "18px 20px", position: "relative", opacity: p, transform: `translateY(${(1 - p) * 30}px)` }}>
              <div style={{ fontFamily: MONO, fontSize: 15, color: h > 0.5 ? C.faint : C.mid, letterSpacing: "0.08em" }}>{String(i + 1).padStart(2, "0")} · {cat.toUpperCase()}</div>
              <div style={{ fontFamily: SANS, fontSize: 29, fontWeight: 700, color: h > 0.5 ? C.paper : C.ink, marginTop: 14, lineHeight: 1.1, letterSpacing: "-0.01em" }}>{name}</div>
              {shown && <div style={{ position: "absolute", left: 20, bottom: 16, fontFamily: MONO, fontSize: 14, color: C.red, letterSpacing: "0.1em", opacity: h }}>IN THIS VIDEO</div>}
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

// ───────────────────────────────────────── THE PACKAGE
export const Package: React.FC<{ lead: number }> = ({ lead }) => {
  const f = useCurrentFrame();
  const w = (re: RegExp, n = 0) => sec(lead + wordAt("m4", re, n));
  const tiles: { k: string; t: string; d: string; at: number; red?: boolean }[] = [
    { k: "Browser", t: "Live mission control", d: "Real orbit, real ground stations, 10 faults to inject · eclipseos-five.vercel.app", at: w(/live/) },
    { k: "QNX 8.0", t: "One-command build and test", d: "qnx/eclipse.sh check · build, boot, deploy, run every flight test on the target", at: w(/one-command/), red: true },
    { k: "Evidence", t: "Kernel traces + timing report", d: "tracelogger · traceprinter · docs/TIMING.md · results/qnx/", at: w(/traces/) },
    { k: "Codelab", t: "Write a QNX resource manager", d: "codelab/ · resmgr_attach · your own /dev entry, step by step", at: w(/codelab/), red: true },
  ];
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", left: 120, top: 150 }}>
        <Label color={C.red}>Open source · Apache-2.0</Label>
        <Rise text="The complete package." at={sec(lead) - 2} size={84} weight={800} style={{ marginTop: 16 }} />
      </div>
      <div style={{ position: "absolute", left: 120, top: 360, width: 1680, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 28 }}>
        {tiles.map((x, i) => {
          const p = interpolate(f, [x.at - 4, x.at + 14], [0, 1], { ...clamp, easing: ease });
          return (
            <div key={x.t} style={{ height: 230, border: `1.5px solid ${C.ink}`, background: C.paper, boxShadow: `${10 * p}px ${10 * p}px 0 ${C.ink}`, padding: "26px 30px", opacity: p, transform: `translateY(${(1 - p) * 30}px)`, display: "flex", flexDirection: "column" }}>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <Label size={15} color={x.red ? C.red : C.mid}>{x.k}</Label>
                <Label size={15}>{String(i + 1).padStart(2, "0")}</Label>
              </div>
              <div style={{ fontFamily: SANS, fontSize: 46, fontWeight: 800, letterSpacing: "-0.03em", color: C.ink, marginTop: 18 }}>{x.t}</div>
              <div style={{ fontFamily: MONO, fontSize: 18, color: C.mid, marginTop: "auto", lineHeight: 1.4 }}>{x.d}</div>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

// ───────────────────────────────────────── ON THE QNX TARGET (recorded terminal)
const Proof: React.FC<{ rows: [string, string, string, number][] }> = ({ rows }) => {
  const f = useCurrentFrame();
  return (
    <div style={{ position: "absolute", left: 1370, top: 200, width: 430 }}>
      {rows.map(([k, v, col, at], i) => {
        const p = interpolate(f, [at, at + 14], [0, 1], { ...clamp, easing: ease });
        return (
          <div key={i} style={{ borderTop: `2px solid ${C.ink}`, padding: "14px 0 24px", opacity: p, transform: `translateX(${(1 - p) * 24}px)` }}>
            <Label size={14}>{k}</Label>
            <div style={{ fontFamily: SANS, fontSize: 34, fontWeight: 700, letterSpacing: "-0.02em", color: col, marginTop: 6, lineHeight: 1.08 }}>{v}</div>
          </div>
        );
      })}
    </div>
  );
};

export const QnxLive: React.FC<{ lead: number }> = ({ lead }) => {
  const w = (re: RegExp, n = 0) => sec(lead + wordAt("q1", re, n));
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", left: 120, top: 112 }}><Label color={C.red}>Recorded on the QNX 8.0 target · qnx/eclipse.sh showcase · sped up</Label></div>
      <Panel x={120} y={200} w={1180} h={664} at={2} fig="FIG. 02b" title="QNX 8.0 · x86_64 QEMU target" accent={C.red}>
        <Footage src="cap/qnx_target.mp4" w={1180} h={664} cams={[[0, 1.3, 615, 346], [w(/restarts/), 1.3, 615, 346], [w(/ID/) + 4, 1.3, 615, 450], [w(/every/), 1.3, 615, 554]]}>
          <Bracket at={w(/cue-nix/)} out={w(/Kill/) - 2} x={6} y={54} w={650} h={30} label="QNX 8.0.0 · x86_64" pos="right" />
          <Bracket at={w(/Kill/)} out={w(/restarts/) - 2} x={6} y={196} w={720} h={80} label="PLANNER · PID 1929236" pos="right" />
          <Bracket at={w(/new/)} out={w(/flight/, 0) - 2} x={6} y={388} w={720} h={80} label="NEW PID 2097172" pos="right" />
          <Bracket at={w(/file/)} out={w(/every/) - 2} x={6} y={484} w={1010} h={32} label="/dev/eclipse · QNX RESOURCE MANAGER" />
          <Bracket at={w(/passes/)} x={6} y={798} w={250} h={30} label="6 / 6 SUITES PASS" pos="right" />
        </Footage>
      </Panel>
      <Proof rows={[
        ["Target", "QNX 8.0.0 · x86_64 · QEMU", C.ink, w(/cue-nix/)],
        ["Crash test", "Planner killed, restarted with a new pid", C.red, w(/new/)],
        ["Resource manager", "cat /dev/eclipse/status", C.ink, w(/file/)],
        ["Flight tests on QNX", "ALL-QNX-TESTS-PASSED", C.red, w(/passes/)],
      ]} />
    </AbsoluteFill>
  );
};
