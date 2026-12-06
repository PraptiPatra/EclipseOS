// Sound effects: one per failure, alarms, recovery and loss stings, the boot sound, and a very quiet
// control-room hum under everything. Clips were generated once (scripts/sfx.mjs) and loudness-matched.
// Kept sparse on purpose: a cooldown stops the same sound from repeating within a few seconds.

const GAIN: Record<string, number> = { ambient: 0.32, detect: 0.7, alarm_caution: 0.7, alarm_warning: 0.75 };

export class Sfx {
  muted = false;
  private ctx: AudioContext | null = null;
  private out: GainNode | null = null;
  private amb: { src: AudioBufferSourceNode; gain: GainNode } | null = null;
  private wantAmbient = false;
  private buffers = new Map<string, Promise<AudioBuffer | null>>();
  private last = new Map<string, number>();

  constructor() {
    const u = () => this.unlock();
    addEventListener("pointerdown", u, { capture: true });
    addEventListener("keydown", u, { capture: true });
  }

  unlock(): void {
    try {
      if (!this.ctx) {
        this.ctx = new AudioContext();
        this.out = this.ctx.createGain();
        this.out.gain.value = 0.9;
        this.out.connect(this.ctx.destination);
        for (const k of ["alarm_warning", "alarm_caution", "detect", "recover", "loss", "whoosh"]) this.load(k);
      }
      if (this.ctx.state === "suspended") void this.ctx.resume().then(() => this.syncAmbient());
      else this.syncAmbient();
    } catch { /* no audio */ }
  }

  get running(): boolean { return this.ctx?.state === "running"; }

  load(name: string): Promise<AudioBuffer | null> {
    let p = this.buffers.get(name);
    if (!p) {
      p = fetch(`${import.meta.env.BASE_URL}audio/sfx/${name}.mp3`)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(r.status)))
        .then((b) => (this.ctx ?? new OfflineAudioContext(2, 1, 44100)).decodeAudioData(b))
        .catch(() => null);
      this.buffers.set(name, p);
    }
    return p;
  }

  /** Play a one-shot. `cooldown` (s): ignore repeats of the same sound inside this window. */
  play(name: string, opts: { gain?: number; cooldown?: number; delay?: number } = {}): void {
    if (this.muted || !this.ctx || !this.out) return;
    const now = performance.now();
    if (now - (this.last.get(name) ?? -1e9) < (opts.cooldown ?? 3) * 1000) return;
    this.last.set(name, now);
    const ctx = this.ctx, out = this.out;
    void this.load(name).then((buf) => {
      if (!buf || this.muted) return;
      const s = ctx.createBufferSource(), g = ctx.createGain();
      s.buffer = buf;
      g.gain.value = (opts.gain ?? 1) * (GAIN[name] ?? 1);
      s.connect(g).connect(out);
      s.start(ctx.currentTime + (opts.delay ?? 0));
    });
  }

  ambient(on: boolean): void {
    this.wantAmbient = on;
    this.syncAmbient();
  }

  setMuted(m: boolean): void {
    this.muted = m;
    this.syncAmbient();
  }

  private syncAmbient(): void {
    const ctx = this.ctx, out = this.out;
    if (!ctx || !out || ctx.state !== "running") return;
    const want = this.wantAmbient && !this.muted;
    if (want && !this.amb) {
      const gain = ctx.createGain();
      gain.gain.value = 0;
      gain.connect(out);
      const holder = { src: ctx.createBufferSource(), gain };
      this.amb = holder;
      void this.load("ambient").then((buf) => {
        if (!buf || this.amb !== holder) return;
        holder.src.buffer = buf;
        holder.src.loop = true;
        holder.src.connect(gain);
        holder.src.start();
        gain.gain.linearRampToValueAtTime(GAIN.ambient, ctx.currentTime + 4); // fade in slowly
      });
    } else if (!want && this.amb) {
      const { src, gain } = this.amb;
      this.amb = null;
      gain.gain.cancelScheduledValues(ctx.currentTime);
      gain.gain.setValueAtTime(gain.gain.value, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.6);
      try { src.stop(ctx.currentTime + 0.7); } catch { /* never started */ }
    }
  }
}
