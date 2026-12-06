// Master caution / master warning: coloured screen edge, banner, slow-motion note and tones.
import type { Sfx } from "./sfx";
export class AlertLayer {
  private vignette: HTMLElement;
  private banner: HTMLElement;
  private badge: HTMLElement;
  private toast: HTMLElement;
  private level = 0;
  private text = "";
  private ctx: AudioContext | null = null;
  muted = false;
  /** Recorded alarm sounds; without it, simple synthesised tones are used. */
  sfx: Sfx | null = null;

  constructor() {
    this.vignette = this.el("alert-vignette");
    this.banner = this.el("alert-banner");
    this.banner.setAttribute("role", "alert");
    this.badge = this.el("slowmo");
    this.toast = this.el("outcome-toast");
  }

  private el(cls: string): HTMLElement {
    const e = document.createElement("div");
    e.className = cls;
    document.body.appendChild(e);
    return e;
  }

  set(level: 0 | 1 | 2, text?: string): void {
    if (level !== this.level) {
      if (level === 2) this.tone("warning");
      else if (level === 1 && this.level === 0) this.tone("caution");
      this.level = level;
      this.vignette.className = `alert-vignette l${level}`;
    }
    const t = text ?? "";
    if (t !== this.text) {
      this.text = t;
      this.banner.innerHTML = t ? `<span>${level === 2 ? "MASTER WARNING" : "MASTER CAUTION"}</span><b>${t}</b>` : "";
    }
    this.banner.className = `alert-banner ${t ? `on l${level}` : ""}`;
  }

  slowmo(text: string | null): void {
    this.badge.textContent = text ?? "";
    this.badge.classList.toggle("on", !!text);
  }

  outcome(status: string | null, headline = "", cls = ""): void {
    if (!status) { this.toast.className = "outcome-toast"; return; }
    this.toast.innerHTML = `<small>OUTCOME</small><b>${status}</b><span>${headline}</span>`;
    this.toast.className = `outcome-toast on ${cls}`;
    this.tone(cls === "good" ? "recover" : cls === "bad" ? "loss" : "caution");
  }

  tone(kind: "warning" | "caution" | "recover" | "loss"): void {
    if (this.muted) return;
    if (this.sfx?.running) {
      // alarms come a beat after the failure's own sound, so the two do not pile up
      const name = { warning: "alarm_warning", caution: "alarm_caution", recover: "recover", loss: "loss" }[kind];
      this.sfx.play(name, { cooldown: kind === "warning" || kind === "caution" ? 6 : 2, delay: kind === "warning" || kind === "caution" ? 0.9 : 0 });
      return;
    }
    try {
      this.ctx ??= new AudioContext();
      const ctx = this.ctx;
      const seq: [number, number, number][] =
        kind === "warning" ? [[880, 0, 0.16], [660, 0.18, 0.16], [880, 0.36, 0.16], [660, 0.54, 0.16]] :
        kind === "caution" ? [[620, 0, 0.22]] :
        kind === "recover" ? [[523, 0, 0.14], [659, 0.15, 0.14], [784, 0.3, 0.28]] :
        [[392, 0, 0.35], [311, 0.38, 0.6]];
      const t0 = ctx.currentTime + 0.02;
      for (const [f, at, dur] of seq) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = kind === "warning" ? "square" : "sine";
        o.frequency.value = f;
        g.gain.setValueAtTime(0, t0 + at);
        g.gain.linearRampToValueAtTime(kind === "warning" ? 0.05 : 0.08, t0 + at + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + dur);
        o.connect(g).connect(ctx.destination);
        o.start(t0 + at);
        o.stop(t0 + at + dur + 0.02);
      }
    } catch { /* audio unavailable */ }
  }
}
