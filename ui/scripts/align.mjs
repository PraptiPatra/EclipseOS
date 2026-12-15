// Times ECHO's captions to its recorded voice. For every clip in public/audio/echo/, ElevenLabs
// forced alignment finds when each word is actually spoken, and the start of every caption word
// (in seconds) is written to src/faults/narration.timing.json. The audio is not changed.
// Only clips whose audio or text changed are aligned again (the timing file keeps a hash).
//   ELEVENLABS_API_KEY=... node scripts/align.mjs      (run after scripts/voice.mjs)
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { say } from "./say.mjs";

const AUDIO = new URL("../public/audio/echo/", import.meta.url);
const OUT = new URL("../src/faults/narration.timing.json", import.meta.url);
const key = process.env.ELEVENLABS_API_KEY ?? "";

const lines = JSON.parse(await readFile(new URL("../src/faults/narration.json", import.meta.url), "utf8"));
let timing = {};
try { timing = JSON.parse(await readFile(OUT, "utf8")); } catch { /* first run */ }

const jobs = [];
for (const [k, t] of Object.entries(lines)) {
  const mp3 = await readFile(new URL(`${k}.mp3`, AUDIO));
  const h = createHash("sha1").update(mp3).update(t).digest("hex").slice(0, 12);
  if (timing[k]?.h !== h) jobs.push({ k, t, mp3, h });
}
console.log(`${jobs.length} of ${Object.keys(lines).length} clips to align`);

async function align({ k, t, mp3, h }) {
  // the caption's words, and the same words as they were spoken (QNX -> cue-nix, ...)
  const words = t.split(" ");
  const spoken = words.map(say);
  const text = spoken.join(" ");
  let res;
  for (let attempt = 1; ; attempt++) {
    const form = new FormData();
    form.append("file", new Blob([mp3], { type: "audio/mpeg" }), `${k}.mp3`);
    form.append("text", text);
    const r = await fetch("https://api.elevenlabs.io/v1/forced-alignment", {
      method: "POST", headers: key ? { "xi-api-key": key } : {}, body: form,
    });
    if (r.ok) { res = await r.json(); break; }
    if (attempt >= 4 || (r.status < 429 && r.status !== 408)) throw new Error(`${k}: HTTP ${r.status} ${await r.text()}`);
    await new Promise((ok) => setTimeout(ok, 2000 * attempt));
  }
  const chars = res.characters;
  if (chars.map((c) => c.text).join("") !== text) throw new Error(`${k}: alignment text does not match`);
  // each caption word starts where its first spoken character starts
  const w = [];
  let i = 0, prev = 0;
  for (const s of spoken) {
    const at = Math.max(prev, chars[i]?.start ?? prev);
    w.push(Math.round(at * 100) / 100);
    prev = at;
    i += s.length + 1;
  }
  const last = chars[chars.length - 1];
  timing[k] = { h, w, end: Math.round((last?.end ?? prev) * 100) / 100 };
  console.log(`  ${k}: ${w.length} words, ${timing[k].end}s`);
}

const queue = [...jobs];
await Promise.all([0, 1, 2].map(async () => { while (queue.length) await align(queue.shift()); }));
for (const k of Object.keys(timing)) if (!(k in lines)) delete timing[k];
const sorted = Object.fromEntries(Object.keys(lines).filter((k) => k in timing).map((k) => [k, timing[k]]));
await writeFile(OUT, JSON.stringify(sorted).replace(/},"/g, '},\n"').replace(/^{/, "{\n").replace(/}$/, "\n}") + "\n");
console.log("done");
