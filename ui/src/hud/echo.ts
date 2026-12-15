// ECHO: the voice guide of the Anomaly Lab. It narrates every step of a failure as it happens,
// with live captions and a voice-reactive orb. Lines were recorded once (scripts/voice.mjs), so
// nothing here needs a network service or a key. With the sound muted, or before the browser
// allows audio, ECHO still shows its captions, timed as if spoken.
import LINES from "../faults/narration.json";
// when each caption word is spoken in its recording, found by scripts/align.mjs
import TIMING from "../faults/narration.timing.json";

const TEXT = LINES as Record<string, string>;
const WORDS = TIMING as Record<string, { w: number[]; end: number }>;

interface Line { key: string; text: string; words: string[]; at: number[] | null }

export class Echo {
  readonly el: HTMLElement;
  enabled = true;
  /** What ECHO shows while it is not speaking: a short label and a prompt line. */
  idle = { label: "READY", prompt: "" };
  muted = false;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private out: GainNode | null = null;
  private src: AudioBufferSourceNode | null = null;
  private buffers = new Map<string, Promise<AudioBuffer | null>>();
  private queue: Line[] = [];
  private cur: Line | null = null;
  private startedAt = 0;
  /** AudioContext time at which the current clip started playing, if it is playing. */
  private ctxStart: number | null = null;
  private endsAt = 0;
  private loading = false;
  private gen = 0;
  private level = 0;
  private orb: HTMLCanvasElement;
  private cap: HTMLElement;
  private state: HTMLElement;
  private wave = new Uint8Array(256);

  constructor() {
    this.el = document.createElement("div");
    this.el.className = "echo";
    this.el.innerHTML = `
      <canvas class="echo-orb" width="112" height="112" aria-hidden="true"></canvas>
      <div class="echo-body">
        <div class="echo-head"><b>ECHO</b><small>AI MISSION GUIDE</small><span class="echo-state">STANDBY</span>
          <button class="echo-tog" aria-pressed="true" title="Turn the voice guide on or off">ON</button></div>
        <p class="echo-cap" aria-live="polite"></p>
      </div>`;
    document.body.appendChild(this.el);
    this.orb = this.el.querySelector(".echo-orb")!;
    this.cap = this.el.querySelector(".echo-cap")!;
    this.state = this.el.querySelector(".echo-state")!;
    this.el.querySelector(".echo-tog")!.addEventListener("click", () => this.setEnabled(!this.enabled));
    // any click or key unlocks audio (browser autoplay rules)
    const u = () => this.unlock();
    addEventListener("pointerdown", u, { capture: true });
    addEventListener("keydown", u, { capture: true });
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    const b = this.el.querySelector(".echo-tog")!;
    b.setAttribute("aria-pressed", String(on));
    b.textContent = on ? "ON" : "OFF";
    this.el.classList.toggle("off", !on);
    if (!on) this.stop();
    else this.unlock();
  }

  /** Call from a click: browsers only allow audio after the user has interacted with the page. */
  unlock(): void {
    try {
      if (!this.ctx) {
        this.ctx = new AudioContext();
        this.out = this.ctx.createGain();
        this.out.gain.value = 0.95;
        const comp = this.ctx.createDynamicsCompressor();
        comp.threshold.value = -20; comp.ratio.value = 3;
        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = 512;
        this.out.connect(comp).connect(this.analyser).connect(this.ctx.destination);
      }
      if (this.ctx.state === "suspended") void this.ctx.resume();
    } catch { /* no audio: captions only */ }
  }

  get speaking(): boolean { return !!this.cur || this.loading || !!this.queue.length; }

  /** Is ECHO still talking (or about to)? The lab waits for it before moving on. */
  get busy(): boolean {
    return this.enabled && (this.loading || !!this.queue.length || performance.now() < this.endsAt);
  }

  has(key: string): boolean { return key in TEXT; }

  say(key: string): void {
    if (!this.enabled || !(key in TEXT)) return;
    const words = TEXT[key].split(" ");
    const at = WORDS[key]?.w.length === words.length ? WORDS[key].w : null;
    this.queue.push({ key, text: TEXT[key], words, at });
    this.load(key);
  }

  /** Fetch the clips of a scenario ahead of time so there is no gap between lines. */
  preload(prefix: string): void {
    if (prefix in TEXT) { this.load(prefix); return; }
    for (const k of Object.keys(TEXT)) if (k.startsWith(prefix)) this.load(k);
  }

  stop(): void {
    this.gen++;
    this.queue = [];
    this.cur = null;
    this.ctxStart = null;
    this.loading = false;
    this.endsAt = 0;
    try { this.src?.stop(); } catch { /* already stopped */ }
    this.src = null;
    this.cap.textContent = "";
    this.el.classList.remove("talking");
  }

  setMuted(m: boolean): void {
    this.muted = m;
    if (m) { try { this.src?.stop(); } catch { /* */ } this.src = null; }
  }

  private load(key: string): Promise<AudioBuffer | null> {
    let p = this.buffers.get(key);
    if (!p) {
      p = fetch(`${import.meta.env.BASE_URL}audio/echo/${key}.mp3`)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(r.status)))
        .then((b) => (this.ctx ?? new OfflineAudioContext(1, 1, 44100)).decodeAudioData(b))
        .catch(() => null);
      this.buffers.set(key, p);
    }
    return p;
  }

  private next(): void {
    const line = this.queue.shift();
    if (!line) return;
    this.loading = true;
    const gen = this.gen;
    const audible = !this.muted && this.ctx?.state === "running";
    const timeout = new Promise<null>((r) => setTimeout(() => r(null), audible ? 6000 : 0));
    void Promise.race([this.load(line.key), timeout]).then((buf) => {
      if (gen !== this.gen) return;
      this.loading = false;
      this.cur = line;
      const now = performance.now();
      this.startedAt = now;
      this.ctxStart = null;
      // word times only fit this clip's recording; without one, captions run at an even pace
      if (!buf) line.at = null;
      // without sound, hold each caption as long as it would take to say it
      let dur = buf ? buf.duration * 1000 : 900 + line.text.length * 62;
      if (buf && !this.muted && this.ctx && this.ctx.state === "running" && this.out) {
        const s = this.ctx.createBufferSource();
        s.buffer = buf;
        s.connect(this.out);
        s.start();
        this.src = s;
        this.ctxStart = this.ctx.currentTime;
      } else if (this.ctx?.state === "suspended") void this.ctx.resume();
      dur += 350; // a breath between lines
      this.endsAt = now + dur;
    });
  }

  /** Per frame: advance the queue, reveal the caption as it is spoken, animate the orb. */
  update(now: number, visible: boolean): void {
    this.el.classList.toggle("show", visible);
    this.el.classList.toggle("off", !this.enabled);
    if (!this.loading && now >= this.endsAt) {
      if (this.queue.length) this.next();
      else if (this.cur && now > this.endsAt + 4000) { this.cur = null; this.cap.textContent = ""; }
    }
    const talking = !!this.cur && now < this.endsAt - 350;
    this.el.classList.toggle("talking", talking);
    this.state.textContent = !this.enabled ? "OFF" : talking ? (this.muted ? "CAPTIONS" : "SPEAKING") : this.loading ? "…" : this.idle.label;
    if (!this.cur && !this.loading && !this.queue.length) {
      const html = this.idle.prompt ? `<i>${this.idle.prompt}</i>` : "";
      if (this.cap.dataset.h !== html) { this.cap.innerHTML = html; this.cap.dataset.h = html; }
    }
    if (this.cur) {
      const { words, at } = this.cur;
      let n: number;
      if (at) {
        // light each word as it is heard: follow the audio clock, less the delay to the speakers
        const ctx = this.ctx;
        const t = this.ctxStart !== null && ctx
          ? ctx.currentTime - this.ctxStart - (ctx.outputLatency || ctx.baseLatency || 0)
          : (now - this.startedAt) / 1000;
        n = 0;
        while (n < at.length && at[n] <= t + 0.04) n++;
        if (now >= this.endsAt - 350) n = words.length;
      } else {
        const p = Math.min(1, (now - this.startedAt) / Math.max(1, this.endsAt - 350 - this.startedAt));
        n = Math.ceil(words.length * Math.min(1, p * 1.08 + 0.04));
      }
      const html = `<span>${words.slice(0, n).join(" ")}</span> ${words.slice(n).join(" ")}`;
      if (this.cap.dataset.h !== html) {
        this.cap.innerHTML = html; this.cap.dataset.h = html;
        // long lines: keep the word being spoken in view
        const spoken = this.cap.querySelector("span") as HTMLElement | null;
        const rects = spoken?.getClientRects();
        if (rects?.length) {
          const bottom = rects[rects.length - 1].bottom - this.cap.getBoundingClientRect().top + this.cap.scrollTop;
          this.cap.scrollTop = Math.max(0, bottom - this.cap.clientHeight);
        }
      }
    }
    if (visible) this.drawOrb(now, talking);
  }

  private drawOrb(now: number, talking: boolean): void {
    let amp = 0;
    if (talking && this.analyser && this.src) {
      this.analyser.getByteTimeDomainData(this.wave);
      let s = 0;
      for (const v of this.wave) s += ((v - 128) / 128) ** 2;
      amp = Math.min(1, Math.sqrt(s / this.wave.length) * 4.5);
    } else if (talking) amp = 0.25 + 0.2 * Math.sin(now / 90) * Math.sin(now / 37);
    this.level += (amp - this.level) * 0.35;
    const g = this.orb.getContext("2d")!;
    const W = this.orb.width, c = W / 2, t = now / 1000, L = this.level;
    g.clearRect(0, 0, W, W);
    const on = this.enabled ? 1 : 0.35;
    // glow core
    const r0 = 13 + L * 9 + Math.sin(t * 1.6) * 1.2;
    const grad = g.createRadialGradient(c, c, 0, c, c, r0 * 2.2);
    grad.addColorStop(0, `rgba(190,245,255,${0.95 * on})`);
    grad.addColorStop(0.35, `rgba(111,227,255,${0.55 * on})`);
    grad.addColorStop(1, "rgba(111,227,255,0)");
    g.fillStyle = grad;
    g.beginPath(); g.arc(c, c, r0 * 2.2, 0, Math.PI * 2); g.fill();
    // rotating segmented rings
    g.lineCap = "round";
    for (let k = 0; k < 3; k++) {
      const r = 26 + k * 9 + L * (6 - k * 1.5);
      const dir = k % 2 ? -1 : 1;
      const seg = 3 + k * 2;
      g.strokeStyle = `rgba(111,227,255,${(0.75 - k * 0.18) * on})`;
      g.lineWidth = 2.4 - k * 0.5;
      for (let i = 0; i < seg; i++) {
        const a = (i / seg) * Math.PI * 2 + dir * t * (0.5 + k * 0.25);
        g.beginPath(); g.arc(c, c, r, a, a + (Math.PI * 2 / seg) * (0.55 + L * 0.3)); g.stroke();
      }
    }
    // voice bars around the core
    if (L > 0.02) {
      g.strokeStyle = `rgba(220,250,255,${0.8 * on})`;
      g.lineWidth = 1.6;
      for (let i = 0; i < 24; i++) {
        const a = (i / 24) * Math.PI * 2;
        const h = 3 + L * 10 * (0.5 + 0.5 * Math.sin(i * 1.7 + t * 9));
        g.beginPath();
        g.moveTo(c + Math.cos(a) * (r0 + 3), c + Math.sin(a) * (r0 + 3));
        g.lineTo(c + Math.cos(a) * (r0 + 3 + h), c + Math.sin(a) * (r0 + 3 + h));
        g.stroke();
      }
    }
  }
}
