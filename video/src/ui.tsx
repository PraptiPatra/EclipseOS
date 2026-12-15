import React from "react";
import { AbsoluteFill, Easing, interpolate, OffthreadVideo, Sequence, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { C, MONO, SANS } from "./theme";

export const ease = Easing.bezier(0.16, 1, 0.3, 1);
export const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

/** 0 → 1 over `dur` frames starting at `from`, with an expo-out curve. */
export const useIn = (from: number, dur = 18) => {
  const f = useCurrentFrame();
  return interpolate(f, [from, from + dur], [0, 1], { ...clamp, easing: ease });
};

export const Paper: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
  <AbsoluteFill style={{ background: C.paper }}>
    <AbsoluteFill
      style={{
        backgroundImage: `linear-gradient(${C.grid} 1px, transparent 1px), linear-gradient(90deg, ${C.grid} 1px, transparent 1px)`,
        backgroundSize: "48px 48px",
        backgroundPosition: "-1px -1px",
        opacity: 0.75,
      }}
    />
    {children}
  </AbsoluteFill>
);

/** Small monospaced label, the report's voice. */
export const Label: React.FC<{ children: React.ReactNode; color?: string; size?: number; style?: React.CSSProperties }> = ({ children, color = C.mid, size = 17, style }) => (
  <div style={{ fontFamily: MONO, fontSize: size, letterSpacing: "0.08em", textTransform: "uppercase", color, ...style }}>{children}</div>
);

/** Text that rises out of a mask, word group by word group. */
export const Rise: React.FC<{ text: string; at: number; size: number; weight?: number; color?: string; stagger?: number; style?: React.CSSProperties; lh?: number }> = ({ text, at, size, weight = 700, color = C.ink, stagger = 3, style, lh = 1.0 }) => {
  const f = useCurrentFrame();
  const words = text.split(" ");
  return (
    <div style={{ fontFamily: SANS, fontSize: size, fontWeight: weight, color, letterSpacing: "-0.035em", lineHeight: lh, display: "flex", flexWrap: "wrap", columnGap: size * 0.24, ...style }}>
      {words.map((w, i) => {
        const p = interpolate(f, [at + i * stagger, at + i * stagger + 20], [0, 1], { ...clamp, easing: ease });
        return (
          <span key={i} style={{ display: "inline-block", overflow: "hidden", paddingBottom: size * 0.12, marginBottom: -size * 0.12 }}>
            <span style={{ display: "inline-block", transform: `translateY(${(1 - p) * 105}%)` }}>{w}</span>
          </span>
        );
      })}
    </div>
  );
};

/** Sharp panel with a hard offset shadow and a figure tab. Content wipes in. */
export const Panel: React.FC<{
  x: number; y: number; w: number; h: number; at: number; fig?: string; title?: string; children: React.ReactNode; accent?: string; shadow?: number;
}> = ({ x, y, w, h, at, fig, title, children, accent = C.ink, shadow = 14 }) => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: f - at, fps, config: { damping: 200, stiffness: 120 } });
  const wipe = interpolate(f, [at + 2, at + 22], [0, 100], { ...clamp, easing: ease });
  return (
    <div style={{ position: "absolute", left: x, top: y, width: w, height: h, opacity: s, transform: `translateY(${(1 - s) * 40}px)` }}>
      {(fig || title) && (
        <div style={{ position: "absolute", top: -44, left: 0, display: "flex", gap: 0, alignItems: "stretch", height: 32 }}>
          {fig && <div style={{ background: accent, color: C.paper, fontFamily: MONO, fontSize: 15, letterSpacing: "0.1em", padding: "0 12px", display: "flex", alignItems: "center" }}>{fig}</div>}
          {title && <div style={{ border: `1.5px solid ${C.ink}`, borderLeft: "none", fontFamily: MONO, fontSize: 15, letterSpacing: "0.08em", padding: "0 12px", display: "flex", alignItems: "center", color: C.ink, background: C.paper, textTransform: "uppercase" }}>{title}</div>}
        </div>
      )}
      <div style={{ position: "absolute", inset: 0, background: C.ink, transform: `translate(${shadow * s}px, ${shadow * s}px)` }} />
      <div style={{ position: "absolute", inset: 0, border: `1.5px solid ${C.ink}`, background: "#000", overflow: "hidden", clipPath: `inset(0 ${100 - wipe}% 0 0)` }}>{children}</div>
    </div>
  );
};

/** A camera keyframe on the footage: at frame f, scale s, centred on footage point (x, y) in 1600×900 px. */
export type Cam = [number, number, number, number];

/**
 * Footage shot in a 1600×900 coordinate space, scaled to cover its panel, with a keyframed camera
 * (push-ins and pans that land on what matters). Children are overlays in the same 1600×900 space,
 * so brackets and labels stay locked to the UI as the camera moves.
 */
export const Footage: React.FC<{ src: string; startFrom?: number; rate?: number; w: number; h: number; cams?: Cam[]; children?: React.ReactNode }> = ({ src, startFrom = 0, rate = 1, w, h, cams = [[0, 1, 800, 450]], children }) => {
  const f = useCurrentFrame();
  const fr = cams.map((c) => c[0]);
  const k = (i: number) => (cams.length === 1 ? cams[0][i] : interpolate(f, fr, cams.map((c) => c[i]), { ...clamp, easing: Easing.inOut(Easing.cubic) }));
  const base = Math.max(w / 1600, h / 900);
  const s = base * k(1), x = k(2), y = k(3);
  // keep the frame covered: clamp the centre so no edge shows
  const hw = w / 2 / s, hh = h / 2 / s;
  const cx = Math.min(1600 - hw, Math.max(hw, x)), cy = Math.min(900 - hh, Math.max(hh, y));
  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <div style={{ position: "absolute", left: 0, top: 0, width: 1600, height: 900, transformOrigin: "0 0", transform: `translate(${w / 2}px, ${h / 2}px) scale(${s}) translate(${-cx}px, ${-cy}px)` }}>
        <OffthreadVideo src={staticFile(src)} startFrom={startFrom} playbackRate={rate} muted style={{ width: 1600, height: 900, display: "block" }} />
        {children}
      </div>
    </AbsoluteFill>
  );
};

/** Corner brackets that snap around a rectangle (footage px), with a label tab. */
export const Bracket: React.FC<{ at: number; out?: number; x: number; y: number; w: number; h: number; label?: string; color?: string; pos?: "top" | "topright" | "bottom" | "right" }> = ({ at, out, x, y, w, h, label, color = C.red, pos = "top" }) => {
  const f = useCurrentFrame();
  const p = interpolate(f, [at, at + 14], [0, 1], { ...clamp, easing: ease });
  const o = out ? interpolate(f, [out, out + 8], [1, 0], clamp) : 1;
  if (p <= 0 || o <= 0) return null;
  const pad = 26 * (1 - p) + 6, L = 22;
  const X = x - pad, Y = y - pad, W = w + pad * 2, H = h + pad * 2;
  const c = { position: "absolute" as const, width: L, height: L, borderColor: color, borderStyle: "solid" };
  return (
    <div style={{ position: "absolute", left: X, top: Y, width: W, height: H, opacity: p * o }}>
      <div style={{ ...c, left: 0, top: 0, borderWidth: "4px 0 0 4px" }} />
      <div style={{ ...c, right: 0, top: 0, borderWidth: "4px 4px 0 0" }} />
      <div style={{ ...c, left: 0, bottom: 0, borderWidth: "0 0 4px 4px" }} />
      <div style={{ ...c, right: 0, bottom: 0, borderWidth: "0 4px 4px 0" }} />
      {label && <div style={{ position: "absolute", ...(pos === "top" ? { left: 0, top: -40 } : pos === "topright" ? { right: 0, top: -40 } : pos === "bottom" ? { left: 0, top: H + 6 } : { left: W + 12, top: H / 2 - 17 }), background: color, color: "#fff", fontFamily: MONO, fontSize: 19, fontWeight: 700, letterSpacing: "0.08em", padding: "5px 10px", whiteSpace: "nowrap", clipPath: `inset(0 ${100 - p * 100}% 0 0)` }}>{label}</div>}
    </div>
  );
};

/** A number that counts up to its value. */
export const CountUp: React.FC<{ at: number; to: number; dur?: number; fmt?: (n: number) => string }> = ({ at, to, dur = 30, fmt = (n) => Math.round(n).toLocaleString("en-US") }) => {
  const f = useCurrentFrame();
  const v = interpolate(f, [at, at + dur], [0, to], { ...clamp, easing: Easing.out(Easing.cubic) });
  return <>{fmt(v)}</>;
};

/** A callout: a dot on the footage, a leader line, and a label card. Coordinates in frame px. */
export const Callout: React.FC<{ at: number; x: number; y: number; lx: number; ly: number; title: string; body?: string; color?: string; out?: number }> = ({ at, x, y, lx, ly, title, body, color = C.red, out }) => {
  const f = useCurrentFrame();
  const p = interpolate(f, [at, at + 16], [0, 1], { ...clamp, easing: ease });
  const q = interpolate(f, [at + 8, at + 24], [0, 1], { ...clamp, easing: ease });
  const o = out ? interpolate(f, [out, out + 10], [1, 0], clamp) : 1;
  if (p <= 0) return null;
  const mx = x + (lx - x) * p, my = y + (ly - y) * p;
  return (
    <div style={{ position: "absolute", inset: 0, opacity: o, pointerEvents: "none" }}>
      <svg style={{ position: "absolute", inset: 0, overflow: "visible" }} width="100%" height="100%">
        <circle cx={x} cy={y} r={9 + 18 * ((f - at) % 30) / 30} fill="none" stroke={color} strokeWidth={2} opacity={1 - ((f - at) % 30) / 30} />
        <circle cx={x} cy={y} r={7} fill={color} />
        <line x1={x} y1={y} x2={mx} y2={my} stroke={color} strokeWidth={2} />
      </svg>
      <div style={{ position: "absolute", left: lx, top: ly, transform: `translate(${lx < x ? "-100%" : "0"}, -50%)`, opacity: q }}>
        <div style={{ background: C.paper, border: `1.5px solid ${C.ink}`, boxShadow: `6px 6px 0 ${C.ink}`, padding: "10px 16px", minWidth: 220 }}>
          <div style={{ fontFamily: MONO, fontSize: 14, letterSpacing: "0.1em", color, textTransform: "uppercase" }}>{title}</div>
          {body && <div style={{ fontFamily: SANS, fontSize: 24, fontWeight: 600, color: C.ink, marginTop: 4, letterSpacing: "-0.01em", maxWidth: 380 }}>{body}</div>}
        </div>
      </div>
    </div>
  );
};

export const Rule: React.FC<{ at: number; x: number; y: number; w: number; color?: string; thick?: number }> = ({ at, x, y, w, color = C.ink, thick = 2 }) => {
  const p = useIn(at, 24);
  return <div style={{ position: "absolute", left: x, top: y, width: w * p, height: thick, background: color }} />;
};

/** Dissolve from `a` to `b`: b (whose frames start at `at`) fades in on top, then a is dropped. */
export const XFade: React.FC<{ at: number; dur?: number; a: React.ReactNode; b: React.ReactNode }> = ({ at, dur = 14, a, b }) => {
  const f = useCurrentFrame();
  const p = interpolate(f, [at, at + dur], [0, 1], { ...clamp, easing: Easing.inOut(Easing.cubic) });
  return (
    <>
      {p < 1 && <AbsoluteFill>{a}</AbsoluteFill>}
      <Sequence from={at} style={{ opacity: p }}>{b}</Sequence>
    </>
  );
};

/** Fades its children out between `at` and `at + dur`, drifting slightly, and unmounts them after. */
export const FadeOut: React.FC<{ at: number; dur?: number; children: React.ReactNode }> = ({ at, dur = 10, children }) => {
  const f = useCurrentFrame();
  const p = interpolate(f, [at, at + dur], [0, 1], { ...clamp, easing: Easing.in(Easing.cubic) });
  if (p >= 1) return null;
  return <AbsoluteFill style={{ opacity: 1 - p, transform: `translateY(${-p * 14}px)` }}>{children}</AbsoluteFill>;
};
