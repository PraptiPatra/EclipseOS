// Talks to the live link (ground/eclipse_link/live.py) on this computer. When it is not running,
// falls back to runs recorded from the real flight software (public/live/), picking the recorded
// run closest to what was asked for, and says so. Never makes anything up.
import SPEC from "./faults.json";

export type Platform = "qnx" | "linux";
export interface FaultReq { id: string; value?: number; start_min?: number }
export type Planner = "static" | "reactive" | "predictive";
export interface RunReq { platform: Platform; shield: boolean; controller: Planner; budget: boolean; faults: FaultReq[] }
export interface TargetInfo { name: Platform; on_qnx: boolean; software: string; where: string }
export interface Msg { type: "start" | "step" | "event" | "summary" | "error"; [k: string]: unknown }
export interface Recorded { file: string; platform: Platform; on_qnx: boolean; fault: string; value: number | null; shield: boolean; controller: Planner; budget: boolean; recorded: string }

export type Source =
  | { kind: "live"; targets: Partial<Record<Platform, TargetInfo>> }
  | { kind: "recorded"; runs: Recorded[] }
  | { kind: "none" };

export const FAULTS = SPEC.faults;
export type FaultSpec = (typeof FAULTS)[number];
export const LIVE_URL = (new URLSearchParams(location.search).get("live") ?? "http://localhost:8765").replace(/\/$/, "");

export async function detect(): Promise<Source> {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 1200);
    const r = await fetch(`${LIVE_URL}/api/info`, { signal: ctl.signal });
    clearTimeout(t);
    if (r.ok) return { kind: "live", targets: (await r.json()).targets };
  } catch { /* not running */ }
  try {
    const r = await fetch(`${import.meta.env.BASE_URL}live/index.json`);
    if (r.ok) {
      const runs = (await r.json()).runs as Recorded[];
      if (runs.length) return { kind: "recorded", runs };
    }
  } catch { /* none shipped */ }
  return { kind: "none" };
}

/** Recorded run closest to the request (same fault, platform and Shield setting; nearest value). */
export function nearest(runs: Recorded[], req: RunReq): Recorded | null {
  const f = req.faults[0];
  if (!f) return null;
  const cands = runs.filter((r) => r.fault === f.id && r.shield === req.shield && r.platform === req.platform && r.controller === req.controller && r.budget === req.budget);
  if (!cands.length) return null;
  return cands.reduce((a, b) => (Math.abs((b.value ?? 0) - (f.value ?? 0)) < Math.abs((a.value ?? 0) - (f.value ?? 0)) ? b : a));
}

/** Run live: every message is passed to onMsg as it arrives from the flight software. */
export async function runLive(req: RunReq, onMsg: (m: Msg) => void, signal: AbortSignal): Promise<void> {
  const r = await fetch(`${LIVE_URL}/api/run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(req), signal });
  if (!r.ok || !r.body) throw new Error(r.status === 409 ? "the flight computer is busy with another run" : `live link answered ${r.status}`);
  const rd = r.body.getReader(), dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onMsg(JSON.parse(line));
    }
  }
}

export async function loadRecorded(rec: Recorded): Promise<{ recorded: string; stream: Msg[] }> {
  const r = await fetch(`${import.meta.env.BASE_URL}live/${rec.file}`);
  if (!r.ok) throw new Error(`recorded run missing (${r.status})`);
  return r.json();
}
