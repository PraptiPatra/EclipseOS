// Runs one anomaly scenario at a time, in display time, and reports its effect each frame.
import { SCENARIOS, type Scenario, type Effect, type Step } from "./scenarios";

export interface Sample { t: number; battery: number; att: number; cpu: number; ms: number | null }

export class FaultEngine {
  active: Scenario | null = null;
  protectedMode = true;
  t = 0;
  done = false;
  /** The run is over and the satellite has been handed back to normal flight. */
  settled = false;
  /** Visible trace so far. */
  shown: Step[] = [];
  onStep?: (s: Step) => void;
  onDone?: () => void;
  onStart?: () => void;
  /** While this returns true (the guide is still talking), the next step waits. */
  gate?: () => boolean;
  private eff: Effect = { alert: 0 };

  get scenarios(): Scenario[] { return SCENARIOS; }
  get running(): boolean { return !!this.active && !this.done; }
  get effect(): Effect { return this.eff; }
  get steps(): Step[] { return this.active ? (this.protectedMode ? this.active.steps.prot : this.active.steps.unprot) : []; }
  get duration(): number { return this.active ? (this.protectedMode ? this.active.duration.prot : this.active.duration.unprot) : 0; }
  get outcome() { return this.active ? (this.protectedMode ? this.active.outcome.prot : this.active.outcome.unprot) : null; }

  start(id: string, prot: boolean): void {
    this.active = SCENARIOS.find((s) => s.id === id) ?? null;
    this.protectedMode = prot;
    // start a hair before the fault: while the guide introduces the scenario, the satellite is still nominal
    this.t = -1e-3;
    this.done = false;
    this.settled = false;
    this.shown = [];
    this.onStart?.();
    this.tick(0);
  }

  /** Clear everything, back to nominal. */
  reset(): void {
    this.active = null;
    this.done = false;
    this.settled = false;
    this.shown = [];
    this.eff = { alert: 0 };
  }

  tick(dt: number): void {
    const sc = this.active;
    if (!sc) return;
    const prev = this.t;
    this.t += dt; // keeps counting after the end, so the HUD can time the hand-back
    if (this.gate?.()) {
      // hold just before the next step (or the outcome) until the guide has finished explaining
      const next = this.steps.find((st) => !this.shown.includes(st));
      const cap = next ? next.at : this.done ? Infinity : this.duration;
      if (this.t >= cap) this.t = Math.max(prev, cap - 1e-3);
    }
    for (const st of this.steps) {
      if (st.at <= this.t && !this.shown.includes(st)) { this.shown.push(st); this.onStep?.(st); }
    }
    this.eff = this.t < 0 ? { alert: 0 } : sc.effect(Math.min(this.t, this.duration + 0.5), this.protectedMode);
    if (!this.done && this.t >= this.duration) {
      this.done = true;
      this.onDone?.();
    }
    // a protected run ends nominal: let the alerts clear
    if (this.done && this.protectedMode && this.outcome?.status === "RECOVERED") this.eff = { ...this.eff, alert: 0, banner: undefined };
  }
}

export const isMeasured = (s: Step) => /131|142|160\.9|TIMING|14,350/.test(`${s.real ?? ""} ${s.text}`);
