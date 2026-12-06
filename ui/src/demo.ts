// Stand-in flight data so the 3D view can be judged before the backend is wired in.
// Follows the real system's behaviour: battery drains in shadow and charges in sunlight,
// a hung or crashed planner is caught by Shield within a heartbeat timeout, Shield issues
// its own safe command until the planner is restarted. Replaced by live telemetry from
// the flight computer (via the ground backend) in the next step.
export type PlannerState = "ok" | "hung" | "crashed" | "restarting" | "starved";
export type Fault = "crash" | "hang" | "overload";

export interface FlightEvent { t: number; text: string; level: "info" | "warn" | "good" }

export class DemoFlight {
  battery = 0.735;
  solarW = 0;
  loadW = 9;
  tempC = 12;
  /** Data waiting on board for downlink (set by the payload model). */
  storageMB = 0;
  planner: PlannerState = "ok";
  shieldOn = true;
  mode: "NOMINAL" | "DEGRADED" | "SAFE" | "LOST" | "REBOOT" = "NOMINAL";
  command = "IMAGE";
  decidedBy: "planner" | "shield" | "none" = "planner";
  /** An Anomaly Lab scenario is driving the state: the built-in model only does power and thermal. */
  scripted = false;
  decisionMs: number[] = Array.from({ length: 60 }, () => 0.8 + Math.random() * 1.5);
  late = 0;
  restarts = 0;
  overload = false;
  events: FlightEvent[] = [];
  private faultAt = 0;
  /** Control steps since the planner failed (0: the failure has not reached a decision yet). */
  stepsSinceFault = 0;
  private lastStepMin = -1;

  log(t: number, text: string, level: FlightEvent["level"] = "info"): void {
    this.events.unshift({ t, text, level });
    this.events.length = Math.min(this.events.length, 14);
  }

  inject(f: Fault, t: number): void {
    if (f === "overload") {
      this.overload = !this.overload;
      this.log(t, this.overload ? "CPU overload injected (4 threads)" : "CPU overload cleared", this.overload ? "warn" : "good");
      return;
    }
    if (this.planner !== "ok") return;
    this.planner = f === "crash" ? "crashed" : "hung";
    this.faultAt = t;
    this.stepsSinceFault = 0;
    this.log(t, f === "crash" ? "planner crashed (SIGSEGV)" : "planner hung (infinite loop)", "warn");
  }

  /** Advance to mission time t (minutes). One control step per mission minute. */
  step(t: number, inShadow: boolean, linkUp: boolean): void {
    const dtMin = this.lastStepMin < 0 ? 0 : t - this.lastStepMin;
    if (dtMin <= 0 && this.lastStepMin >= 0) return;
    this.lastStepMin = t;

    this.solarW = inShadow ? 0 : 31 + Math.sin(t * 0.7) * 1.5;
    const imaging = this.command === "IMAGE", downlink = this.command === "DOWNLINK";
    this.loadW = 8.5 + (imaging ? 9 : 0) + (downlink ? 7 : 0);
    this.battery = Math.min(1, Math.max(0.05, this.battery + ((this.solarW - this.loadW) * dtMin) / 60 / 40));
    this.tempC += ((inShadow ? -6 : 18) - this.tempC) * 0.02 * dtMin;

    if (this.scripted) return;
    // planner health and Shield's reaction
    if (this.planner !== "ok") this.stepsSinceFault++;
    if (this.planner === "hung" && !this.shieldOn) {
      // nobody is watching the heartbeat: the planner stays hung and its last command keeps running
    } else if (this.planner === "hung" || this.planner === "crashed") {
      if (t - this.faultAt > 1.0) {
        this.log(t, this.planner === "hung" ? "heartbeat lost: busy 98 % CPU, restart" : "planner exited, launcher restarting it", "warn");
        this.planner = "restarting";
        this.faultAt = t;
      }
    } else if (this.planner === "restarting" && t - this.faultAt > 2.5) {
      this.planner = "ok";
      this.restarts++;
      this.log(t, "planner back, heartbeat OK", "good");
    }
    const plannerUp = this.planner === "ok";
    this.decidedBy = plannerUp ? "planner" : "shield";
    const ms = plannerUp ? (this.overload ? 40 + Math.random() * 58 : 0.8 + Math.random() * 1.5) : 129 + Math.random() * 4;
    if (this.shieldOn || plannerUp) this.decisionMs.push(ms);
    if (this.decisionMs.length > 60) this.decisionMs.shift();

    // what gets commanded
    const low = this.battery < 0.3;
    if (!plannerUp) {
      this.command = this.shieldOn ? (low ? "SAFE" : "IDLE") : this.command; // no Shield: last command keeps running
      this.mode = this.shieldOn ? (low ? "SAFE" : "DEGRADED") : this.mode;
    } else {
      this.mode = low ? "DEGRADED" : "NOMINAL";
      if (linkUp && this.storageMB > 60) this.command = "DOWNLINK";
      else if (!inShadow && !low && this.storageMB < 12000) this.command = "IMAGE";
      else this.command = low ? "CHARGE" : "IDLE";
    }
  }

  get worstMs(): number {
    return this.decisionMs.length ? Math.max(...this.decisionMs) : 0;
  }
}
