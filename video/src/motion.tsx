// Pure motion-graphics pieces: the orbit cold open and the CPU scheduling timeline.
import React from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame } from "remotion";
import { C, FPS, MONO, SANS } from "./theme";
import { clamp, ease, Label, Rise, useIn } from "./ui";
import { wordAt } from "./vo";

const sec = (s: number) => Math.round(s * FPS);
const STEP_MS = 150;
/** The open replays the 150 ms control loop slowed down: one step every 15 frames (0.5 s). */
const VIS = 15;

// ───────────────────────────────────────── vector globe with an orbiting satellite
const Globe: React.FC<{ cx: number; cy: number; r: number; at: number; failAt: number }> = ({ cx, cy, r, at, failAt }) => {
  const f = useCurrentFrame();
  const t = f / FPS;
  const draw = interpolate(f, [at, at + 40], [0, 1], { ...clamp, easing: ease });
  const rot = t * 0.35;
  const meridians = Array.from({ length: 6 }, (_, i) => Math.abs(Math.sin(i * (Math.PI / 6) + rot)) * r);
  const parallels = [-60, -30, 0, 30, 60].map((lat) => ({ y: Math.sin((lat * Math.PI) / 180) * r, w: Math.cos((lat * Math.PI) / 180) * r }));
  // orbit
  const RX = r * 1.42, RY = r * 0.36, TILT = -16;
  const a = 2.4 + t * 0.55;
  const pos = (ang: number) => {
    const x = RX * Math.cos(ang), y = RY * Math.sin(ang);
    const c = Math.cos((TILT * Math.PI) / 180), s = Math.sin((TILT * Math.PI) / 180);
    return [cx + x * c - y * s, cy + x * s + y * c];
  };
  const front = Math.sin(a) > 0;
  const [sx, sy] = pos(a);
  const failed = f >= failAt;
  const age0 = Math.max(0, f - at) % VIS;
  const pulses = [0, 1, 2].map((j) => {
    const age = age0 + j * VIS; // frames since this ring left the satellite
    const u = age / (VIS * 3);
    return { r: 12 + Easing.out(Easing.cubic)(u) * 80, o: f - at - j * VIS < 0 ? 0 : (1 - u) * (1 - u) };
  });
  const orbitPath = (from: number, to: number) => {
    const pts: string[] = [];
    for (let i = 0; i <= 60; i++) { const [x, y] = pos(from + ((to - from) * i) / 60); pts.push(`${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`); }
    return pts.join(" ");
  };
  const sat = (
    <g transform={`translate(${sx},${sy}) rotate(${TILT})`} opacity={draw}>
      {pulses.map((p, j) => <circle key={j} r={p.r} fill="none" stroke={failed ? C.red : C.ink} strokeWidth={2} opacity={p.o * (failed ? 1 : 0.6)} />)}
      <rect x={-34} y={-5} width={24} height={10} fill={C.paper} stroke={C.ink} strokeWidth={2} />
      <rect x={10} y={-5} width={24} height={10} fill={C.paper} stroke={C.ink} strokeWidth={2} />
      <rect x={-9} y={-9} width={18} height={18} fill={failed ? C.red : C.ink} />
    </g>
  );
  return (
    <svg style={{ position: "absolute", inset: 0 }} width={1920} height={1080}>
      <defs>
        <clipPath id="earth"><circle cx={cx} cy={cy} r={r} /></clipPath>
        <pattern id="hatch" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="9" stroke={C.faint} strokeWidth="2" />
        </pattern>
      </defs>
      <path d={orbitPath(Math.PI, 2 * Math.PI)} fill="none" stroke={C.ink} strokeWidth={1.5} strokeDasharray="4 7" opacity={0.5 * draw} />
      {!front && sat}
      <g opacity={draw}>
        <circle cx={cx} cy={cy} r={r} fill={C.paper} />
        <g clipPath="url(#earth)">
          {/* night side: the eclipse the satellite has to fly through */}
          <rect x={cx + r * 0.18} y={cy - r} width={r * 2} height={r * 2} fill="url(#hatch)" />
          {meridians.map((rx, i) => <ellipse key={i} cx={cx} cy={cy} rx={rx} ry={r} fill="none" stroke={C.ink} strokeWidth={1} opacity={0.35} />)}
          {parallels.map((p, i) => <line key={i} x1={cx - p.w} x2={cx + p.w} y1={cy - p.y} y2={cy - p.y} stroke={C.ink} strokeWidth={1} opacity={0.35} />)}
        </g>
        <circle cx={cx} cy={cy} r={r} fill="none" stroke={C.ink} strokeWidth={2.5} strokeDasharray={`${2 * Math.PI * r * draw} 9999`} />
      </g>
      <path d={orbitPath(0, Math.PI)} fill="none" stroke={C.ink} strokeWidth={2} opacity={draw} />
      {front && sat}
      <text x={cx + r * 0.62} y={cy + r + 46} fontFamily="JetBrains Mono" fontSize={15} letterSpacing="2" fill={C.mid} opacity={draw}>ECLIPSE · NIGHT SIDE</text>
    </svg>
  );
};

/** The flight computer's command log: one line per 150 ms step, replayed slowed down and scrolling smoothly. */
const CmdLog: React.FC<{ x: number; y: number; at: number; failAt: number }> = ({ x, y, at, failAt }) => {
  const f = useCurrentFrame();
  const t = Math.max(0, f - at) / VIS; // steps elapsed, fractional
  const k = Math.floor(t);
  const frac = Easing.inOut(Easing.cubic)(Math.min(1, (t - k) * 2.2)); // each new line slides in, then rests
  const failK = Math.ceil((failAt - at) / VIS);
  const LH = 34, N = 13;
  const rows = Array.from({ length: N + 1 }, (_, i) => k - N + i).filter((n) => n >= 0);
  const appear = useIn(at, 20);
  return (
    <div style={{ position: "absolute", left: x, top: y, width: 330, opacity: appear }}>
      <Label size={14} color={C.ink}>Command log · one per 150 ms step</Label>
      <Label size={12} style={{ marginTop: 4 }}>replayed 3× slower</Label>
      <div style={{ marginTop: 12, borderTop: `2px solid ${C.ink}`, height: LH * N, overflow: "hidden", position: "relative", WebkitMaskImage: "linear-gradient(to bottom, transparent 0, #000 90px)" }}>
        {rows.map((n) => {
          const shield = n >= failK;
          const ts = `${String(Math.floor((n * STEP_MS) / 1000)).padStart(2, "0")}.${String((n * STEP_MS) % 1000).padStart(3, "0")}`;
          const idx = n - (k - N); // 0..N
          const top = (idx - frac) * LH; // newest row slides up from the bottom edge
          const fresh = n === k ? frac : n === k - 1 ? 1 - frac : 0;
          return (
            <div key={n} style={{ position: "absolute", left: 0, right: 0, top, display: "flex", gap: 14, fontFamily: MONO, fontSize: 17, lineHeight: `${LH}px`, color: shield ? C.red : C.ink, padding: "0 6px", background: fresh > 0 ? `rgba(${shield ? "229,64,26,0.14" : "15,15,13,0.07"})` : "transparent" }}>
              <span style={{ color: C.mid }}>{ts}</span>
              <span style={{ width: 70 }}>{n === failK ? "CORE" : shield ? "SHIELD" : "CORE"}</span>
              <span>{n === failK ? "✕ no answer" : shield ? "SAFE_IDLE ✓" : "IMAGE ✓"}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export const Open: React.FC<{ lead: number }> = ({ lead }) => {
  const f = useCurrentFrame();
  const w = (re: RegExp, n = 0) => sec(lead + wordAt("s1", re, n));
  const failAt = w(/fails/);
  const bigIn = useIn(4, 24);
  return (
    <AbsoluteFill>
      <Globe cx={1050} cy={575} r={265} at={6} failAt={failAt} />
      <CmdLog x={1530} y={180} at={w(/command/) - 30} failAt={failAt} />
      <div style={{ position: "absolute", left: 120, top: 170, opacity: bigIn }}>
        <Label color={C.red}>Control deadline · every step</Label>
        <div style={{ fontFamily: SANS, fontWeight: 800, fontSize: 250, letterSpacing: "-0.06em", lineHeight: 0.9, color: C.ink, marginTop: 14 }}>
          150<span style={{ fontSize: 90, letterSpacing: "-0.02em", marginLeft: 12 }}>ms</span>
        </div>
      </div>
      <div style={{ position: "absolute", left: 120, top: 560, width: 640 }}>
        <Rise text="Not most of the time." at={w(/Not/)} size={56} weight={600} />
        <Rise text="Every time." at={w(/Every/, 1)} size={56} weight={700} color={C.red} style={{ marginTop: 4 }} />
        <Rise text="Even when its own software fails." at={w(/Even/)} size={34} weight={500} color={C.mid} style={{ marginTop: 26 }} />
      </div>
    </AbsoluteFill>
  );
};

// ───────────────────────────────────────── CPU scheduling timeline
/** Four cores saturated by runaway threads; Shield preempts at each decision point and commands before the deadline. */
export const Schedule: React.FC<{ at: number; dur: number }> = ({ at, dur }) => {
  const f = useCurrentFrame();
  const X0 = 330, W = 1440, T = 600; // ms shown
  const xOf = (ms: number) => X0 + (ms / T) * W;
  const now = interpolate(f, [at + 10, at + dur - 10], [0, T], clamp);
  const appear = interpolate(f, [at, at + 14], [0, 1], { ...clamp, easing: ease });
  const rows = ["CPU 0", "CPU 1", "CPU 2", "CPU 3"];
  const RY = 330, RH = 78, GAP = 14;
  const decisions = [130, 280, 430, 580];
  const SL = 14; // shield slice width in ms (drawn wider than real for legibility)
  return (
    <AbsoluteFill style={{ opacity: appear }}>
      <div style={{ position: "absolute", left: 120, top: 150 }}>
        <Label color={C.red}>What the QNX scheduler does · CPU starvation, 4 cores</Label>
        <Rise text="Priority 50 runs first. Always." at={at + 4} size={56} style={{ marginTop: 14 }} />
      </div>
      <svg style={{ position: "absolute", inset: 0 }} width={1920} height={1080}>
        <defs>
          <pattern id="load" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="10" height="10" fill="#D9D5CB" /><line x1="0" y1="0" x2="0" y2="10" stroke={C.linux} strokeWidth="3" />
          </pattern>
        </defs>
        {/* step boundaries = deadlines */}
        {[150, 300, 450, 600].map((d) => (
          <g key={d}>
            <line x1={xOf(d)} y1={RY - 50} x2={xOf(d)} y2={RY + 5 * (RH + GAP) + 10} stroke={C.red} strokeWidth={2} strokeDasharray="6 6" opacity={0.8} />
            <text x={xOf(d) - 6} y={RY - 58} textAnchor="end" fontFamily="JetBrains Mono" fontSize={15} fill={C.red}>DEADLINE</text>
          </g>
        ))}
        {[0, 150, 300, 450, 600].map((d) => <text key={d} x={xOf(d)} y={RY + 5 * (RH + GAP) + 40} textAnchor="middle" fontFamily="JetBrains Mono" fontSize={16} fill={C.mid}>{d} ms</text>)}
        {rows.map((r, i) => {
          const y = RY + i * (RH + GAP);
          const segs: [number, number, "load" | "shield"][] = [];
          let s = 0;
          for (const d of decisions) {
            if (i === 0 && d < now) { segs.push([s, d, "load"]); segs.push([d, Math.min(d + SL, now), "shield"]); s = d + SL; }
          }
          segs.push([s, now, "load"]);
          return (
            <g key={r}>
              <text x={X0 - 24} y={y + RH / 2 + 6} textAnchor="end" fontFamily="JetBrains Mono" fontSize={19} fill={C.ink}>{r}</text>
              <rect x={X0} y={y} width={W} height={RH} fill="none" stroke={C.faint} strokeWidth={1} />
              {segs.filter(([a, b]) => b > a).map(([a, b, kind], j) => (
                <g key={j}>
                  <rect x={xOf(a)} y={y + 1} width={xOf(b) - xOf(a)} height={RH - 2} fill={kind === "load" ? "url(#load)" : C.red} />
                  {kind === "load" && xOf(b) - xOf(a) > 190 && <text x={xOf(a) + 12} y={y + RH / 2 + 6} fontFamily="JetBrains Mono" fontSize={16} fill={C.ink}>RUNAWAY THREAD · PRIO 30</text>}
                </g>
              ))}
            </g>
          );
        })}
        {/* planner row: ready but never scheduled */}
        {(() => {
          const y = RY + 4 * (RH + GAP);
          return (
            <g>
              <text x={X0 - 24} y={y + RH / 2 + 6} textAnchor="end" fontFamily="JetBrains Mono" fontSize={19} fill={C.mid}>PLANNER</text>
              <rect x={X0} y={y} width={Math.max(0, xOf(now) - X0)} height={RH} fill="none" stroke={C.ink} strokeWidth={1.5} strokeDasharray="5 6" />
              {now > 120 && <text x={X0 + 14} y={y + RH / 2 + 6} fontFamily="JetBrains Mono" fontSize={16} fill={C.mid}>PRIO 20 · READY, NEVER SCHEDULED</text>}
            </g>
          );
        })()}
        {/* commands: issued by Shield before each deadline */}
        {decisions.filter((d) => d + 2 < now).map((d, i) => (
          <g key={d}>
            <polygon points={`${xOf(d + 2)},${RY - 14} ${xOf(d + 2) - 9},${RY - 30} ${xOf(d + 2) + 9},${RY - 30}`} fill={C.red} />
            {i === 0 && <text x={xOf(d + 2) - 14} y={RY - 22} textAnchor="end" fontFamily="JetBrains Mono" fontSize={15} fill={C.red} fontWeight={700}>SHIELD · PRIO 50 → COMMAND</text>}
          </g>
        ))}
        <line x1={xOf(now)} y1={RY - 8} x2={xOf(now)} y2={RY + 5 * (RH + GAP)} stroke={C.ink} strokeWidth={2} />
      </svg>
    </AbsoluteFill>
  );
};
