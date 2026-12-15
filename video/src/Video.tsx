import React from "react";
import { AbsoluteFill, Audio, Easing, interpolate, Sequence, staticFile, useCurrentFrame } from "remotion";
import { C, FPS, MONO, SANS } from "./theme";
import { clamp, Label, Paper } from "./ui";
import { cues, VO } from "./vo";
import { Architecture, End, Measure, OnQnx, Open, QnxTerminal, Results, Solar, Starve, StarveUnprotected } from "./scenes";

export type Props = { qnxClip: string; qnxClipSeconds: number };

interface Scene { id: string; vo?: string; lead: number; tail: number; section: string; C: React.FC<{ lead: number }>; dur?: number }

const SCENES: Scene[] = [
  { id: "open", vo: "s1", lead: 0.8, tail: 1.0, section: "00 · The deadline", C: Open },
  { id: "arch", vo: "s2", lead: 0.5, tail: 0.9, section: "01 · Architecture", C: Architecture },
  { id: "qnx", vo: "s3", lead: 0.5, tail: 1.0, section: "02 · On QNX 8.0", C: OnQnx },
  { id: "starve", vo: "s4", lead: 0.4, tail: 0.5, section: "03 · Fault: CPU starvation", C: Starve },
  { id: "starveU", vo: "s5", lead: 0.2, tail: 0.8, section: "03 · Fault: CPU starvation", C: StarveUnprotected },
  { id: "measure", vo: "s6", lead: 0.5, tail: 1.6, section: "04 · Measurement", C: Measure },
  { id: "solar", vo: "s7", lead: 0.4, tail: 1.0, section: "05 · Fault: solar array", C: Solar },
  { id: "results", vo: "s8", lead: 0.4, tail: 1.4, section: "06 · Results", C: Results },
  { id: "end", vo: "s9", lead: 0.6, tail: 2.2, section: "07 · EclipseOS", C: End },
];

export const layout = (p: Props) => {
  const out: { s: Scene; from: number; dur: number }[] = [];
  let t = 0;
  for (const s of SCENES) {
    const dur = Math.round((s.lead + (s.vo ? VO[s.vo].duration : 0) + s.tail) * FPS);
    out.push({ s, from: t, dur });
    t += dur;
    if (s.id === "qnx" && p.qnxClip && p.qnxClipSeconds > 0) {
      const d = Math.round(p.qnxClipSeconds * FPS);
      out.push({ s: { id: "term", lead: 0, tail: 0, section: "02 · On QNX 8.0", C: () => null }, from: t, dur: d });
      t += d;
    }
  }
  return { scenes: out, total: t };
};

const Captions: React.FC<{ vo: string; lead: number }> = ({ vo, lead }) => {
  const f = useCurrentFrame();
  const t = f / FPS - lead;
  const cue = cues(vo).find((c) => t >= c.s - 0.05 && t < c.e + 0.25);
  if (!cue) return null;
  const a = interpolate(t, [cue.s - 0.05, cue.s + 0.1], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
  const o = interpolate(t, [cue.e + 0.1, cue.e + 0.25], [1, 0], clamp);
  return (
    <div style={{ position: "absolute", left: 0, right: 0, bottom: 92, display: "flex", justifyContent: "center", opacity: a * o, transform: `translateY(${(1 - a) * 8}px)` }}>
      <div style={{ background: C.ink, color: C.paper, fontFamily: SANS, fontSize: 31, fontWeight: 500, letterSpacing: "-0.005em", padding: "9px 20px", maxWidth: 1400, textAlign: "center" }}>{cue.text}</div>
    </div>
  );
};

/** Running header, footer timecode and the 150 ms metronome. */
const Chrome: React.FC<{ section: string; total: number }> = ({ section, total }) => {
  const f = useCurrentFrame();
  const ms = Math.floor((f / FPS) * 1000);
  const tc = `T+${String(Math.floor(ms / 60000)).padStart(2, "0")}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")}`;
  return (
    <AbsoluteFill style={{ pointerEvents: "none" }}>
      <div style={{ position: "absolute", left: 120, right: 120, top: 46, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div style={{ display: "flex", gap: 14, alignItems: "center" }}>
          <div style={{ width: 14, height: 14, background: C.red }} />
          <div style={{ fontFamily: MONO, fontSize: 16, fontWeight: 700, letterSpacing: "0.14em", color: C.ink }}>ECLIPSEOS</div>
          <Label size={15}>/ flight computer report</Label>
        </div>
        <Label size={15} color={C.ink}>{section}</Label>
      </div>
      <div style={{ position: "absolute", left: 120, right: 120, top: 82, height: 1.5, background: C.ink }} />
      <div style={{ position: "absolute", left: 120, right: 120, bottom: 40, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <Label size={14} color={C.ink}>{tc}</Label>
        <div style={{ width: 560, height: 2, background: C.faint, position: "relative" }}>
          <div style={{ position: "absolute", left: 0, top: -1, height: 4, width: `${(f / total) * 100}%`, background: C.ink }} />
          <div style={{ position: "absolute", top: -4, width: 10, height: 10, background: C.red, left: `calc(${(f / total) * 100}% - 5px)` }} />
        </div>
        <Label size={14}>Control step · 150 ms</Label>
      </div>
    </AbsoluteFill>
  );
};

/** Scene change: a vermillion shutter sweeps across, carrying the next section's number. */
const Shutter: React.FC<{ at: number; label: string }> = ({ at, label }) => {
  const f = useCurrentFrame();
  const d = f - at;
  if (d < -9 || d > 11) return null;
  const inP = interpolate(d, [-9, 0], [0, 1], { ...clamp, easing: Easing.in(Easing.cubic) });
  const outP = interpolate(d, [1, 11], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
  const [num, ...rest] = label.split(" · ");
  return (
    <AbsoluteFill style={{ pointerEvents: "none", clipPath: `inset(0 ${(1 - inP) * 100}% 0 ${outP * 100}%)`, background: C.red }}>
      <div style={{ position: "absolute", left: 120, bottom: 120, color: C.paper }}>
        <div style={{ fontFamily: SANS, fontSize: 260, fontWeight: 800, letterSpacing: "-0.06em", lineHeight: 0.85 }}>{num}</div>
        <div style={{ fontFamily: MONO, fontSize: 22, letterSpacing: "0.14em", textTransform: "uppercase", marginTop: 16 }}>{rest.join(" · ")}</div>
      </div>
    </AbsoluteFill>
  );
};

export const EclipseVideo: React.FC<Props> = (props) => {
  const f = useCurrentFrame();
  const { scenes, total } = layout(props);
  const cur = [...scenes].reverse().find((x) => f >= x.from) ?? scenes[0];
  return (
    <Paper>
      <Audio src={staticFile("sfx/bed_long.mp3")} volume={(fr) => interpolate(fr, [0, 30, total - 60, total], [0, 0.16, 0.16, 0], clamp)} />
      {scenes.map(({ s, from, dur }, i) => {
        return (
          <Sequence key={s.id} from={from} durationInFrames={dur} name={s.id}>
            <AbsoluteFill>
              {s.id === "term" ? <QnxTerminal src={props.qnxClip} dur={dur} /> : <s.C lead={s.lead} />}
            </AbsoluteFill>
            {s.vo && (
              <Sequence from={Math.round(s.lead * FPS)} layout="none">
                <Audio src={staticFile(`vo/${s.vo}.mp3`)} />
              </Sequence>
            )}
            {s.vo && <Captions vo={s.vo} lead={s.lead} />}
            {i > 0 && <Audio src={staticFile("sfx/whoosh.mp3")} volume={0.12} />}
          </Sequence>
        );
      })}
      <Chrome section={cur.s.section} total={total} />
      {scenes.map(({ s, from }, i) => (i > 0 && scenes[i - 1].s.section !== s.section ? <Shutter key={s.id} at={from} label={s.section} /> : null))}
    </Paper>
  );
};
