import React from "react";
import { AbsoluteFill, Easing, interpolate, OffthreadVideo, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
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

/** Footage with a slow push-in (Ken Burns) and an optional focus rectangle (0–1 coordinates). */
export const Footage: React.FC<{ src: string; startFrom?: number; zoom?: [number, number]; focus?: [number, number]; rate?: number; durFrames: number }> = ({ src, startFrom = 0, zoom = [1.0, 1.06], focus = [0.5, 0.5], rate = 1, durFrames }) => {
  const f = useCurrentFrame();
  const z = interpolate(f, [0, durFrames], zoom, { ...clamp, easing: Easing.inOut(Easing.quad) });
  return (
    <AbsoluteFill style={{ transform: `scale(${z})`, transformOrigin: `${focus[0] * 100}% ${focus[1] * 100}%` }}>
      <OffthreadVideo src={staticFile(src)} startFrom={startFrom} playbackRate={rate} muted style={{ width: "100%", height: "100%", objectFit: "cover" }} />
    </AbsoluteFill>
  );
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
