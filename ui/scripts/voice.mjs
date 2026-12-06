// Records ECHO's lines with ElevenLabs text-to-speech into public/audio/echo/.
// Only lines whose text changed are re-recorded (see manifest.json), so re-running is cheap.
//   ELEVENLABS_API_KEY=... node scripts/voice.mjs
// The key is read from the environment and never written anywhere.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";

const VOICE = "onwK4e9ZLuTAKqWW03F9"; // "Daniel", a steady British broadcaster voice from the ElevenLabs library
const MODEL = "eleven_multilingual_v2";
const SETTINGS = { stability: 0.6, similarity_boost: 0.8, style: 0.1, speed: 1.04 };
const OUT = new URL("../public/audio/echo/", import.meta.url);
const key = process.env.ELEVENLABS_API_KEY;
if (!key) { console.error("Set ELEVENLABS_API_KEY"); process.exit(1); }

// how a word is said, where it differs from how it is written in the caption
const say = (t) => t
  .replace(/\bQNX\b/g, "cue-nix")
  .replace(/\bEclipseOS\b/g, "Eclipse O S")
  .replace(/\bCPU\b/g, "C P U");

const lines = JSON.parse(await readFile(new URL("../src/faults/narration.json", import.meta.url), "utf8"));
await mkdir(OUT, { recursive: true });
let manifest = {};
try { manifest = JSON.parse(await readFile(new URL("manifest.json", OUT), "utf8")); } catch { /* first run */ }

const todo = Object.entries(lines).filter(([k, t]) => {
  const h = createHash("sha1").update(`${VOICE}|${MODEL}|${JSON.stringify(SETTINGS)}|${say(t)}`).digest("hex").slice(0, 12);
  return manifest[k] !== h ? (manifest[k] = h, true) : false;
});
console.log(`${todo.length} of ${Object.keys(lines).length} lines to record, ${todo.reduce((n, [, t]) => n + say(t).length, 0)} characters`);

let done = 0;
async function record([k, t]) {
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${VOICE}?output_format=mp3_44100_64`, {
      method: "POST",
      headers: { "xi-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ text: say(t), model_id: MODEL, voice_settings: SETTINGS }),
    });
    if (r.ok) { await writeFile(new URL(`${k}.mp3`, OUT), Buffer.from(await r.arrayBuffer())); break; }
    if (attempt >= 4 || (r.status < 429 && r.status !== 408)) throw new Error(`${k}: HTTP ${r.status} ${await r.text()}`);
    await new Promise((res) => setTimeout(res, 2000 * attempt));
  }
  console.log(`  ${++done}/${todo.length} ${k}`);
}
const queue = [...todo];
await Promise.all([0, 1, 2].map(async () => { while (queue.length) await record(queue.shift()); }));
// keep only lines that still exist
for (const k of Object.keys(manifest)) if (!(k in lines)) delete manifest[k];
await writeFile(new URL("manifest.json", OUT), JSON.stringify(manifest, null, 1) + "\n");
console.log("done");
