// Generates the sound effects with the ElevenLabs sound-effects model into public/audio/sfx/,
// then evens out their loudness with ffmpeg so no effect is jarringly louder than another.
// Only effects whose prompt changed are regenerated.
//   NODE_USE_ENV_PROXY=1 ELEVENLABS_API_KEY=... node scripts/sfx.mjs
import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// name: [prompt, seconds, loudness target in LUFS, loop]
const FX = {
  boot: ["deep sci-fi computer system powering up, soft rising electronic hum with gentle digital chirps, clean, cinematic, no music", 3.5, -22],
  whoosh: ["smooth airy cinematic whoosh transition into space, soft, with a low rumble tail, no music", 2.2, -23],
  ambient: ["calm ambience of a spacecraft mission control room at night, low steady electronic hum, very faint distant computer beeps, no voices, no music", 22, -34, true],
  alarm_warning: ["spacecraft master alarm, clean two-tone electronic warning beeps, urgent, three repetitions, no reverb", 1.8, -24],
  alarm_caution: ["single soft electronic caution chime, spacecraft cockpit, clean", 0.9, -25],
  detect: ["short futuristic computer lock-on confirmation, two quick rising digital blips, clean", 0.8, -25],
  recover: ["gentle positive system restored chime, soft ascending synth tones, spacecraft computer, calm", 1.6, -24],
  loss: ["deep ominous low cinematic boom fading into a dark drone, signal lost, no music", 3.5, -23],
  "fault.solar": ["sharp electrical short circuit arc crackle with sparks, then a descending power-down whine, sci-fi spacecraft", 2.6, -22],
  "fault.wheel": ["metal bearing seizing with a harsh grinding screech, ending in a heavy mechanical clunk, inside a satellite", 2.6, -22],
  "fault.hang": ["computer process freezing: a digital stutter glitch that repeats and stalls into a flat electronic tone", 2.2, -23],
  "fault.crash": ["sharp digital crash glitch, data corruption burst, short and crisp", 1.3, -22],
  "fault.overload": ["electronics under heavy strain, buzzing electrical hum rising in pitch and tension", 2.6, -23],
  "fault.startracker": ["bright high-frequency shimmering glare sweep, optical sensor overload whine, sci-fi", 2.2, -24],
  "fault.seu": ["single sharp cosmic radiation particle hit, crisp electric zap crackle, sci-fi", 1.1, -22],
  "fault.thermal": ["electrical heating element sizzling with a slowly rising hum", 2.6, -24],
  "fault.driver": ["camera video signal cutting out, harsh digital static burst then silence", 1.6, -23],
  "fault.inversion": ["rapid flood of digital data chatter, fast stuttering computer bleeps piling up", 2.2, -24],
};

const key = process.env.ELEVENLABS_API_KEY;
if (!key) { console.error("Set ELEVENLABS_API_KEY"); process.exit(1); }
const OUT = new URL("../public/audio/sfx/", import.meta.url);
await mkdir(OUT, { recursive: true });
let manifest = {};
try { manifest = JSON.parse(await readFile(new URL("manifest.json", OUT), "utf8")); } catch { /* first run */ }

for (const [name, [text, secs, lufs, loop]] of Object.entries(FX)) {
  const h = createHash("sha1").update(JSON.stringify([text, secs, lufs, loop])).digest("hex").slice(0, 12);
  if (manifest[name] === h) continue;
  const r = await fetch("https://api.elevenlabs.io/v1/sound-generation?output_format=mp3_44100_128", {
    method: "POST",
    headers: { "xi-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ text, duration_seconds: secs, prompt_influence: 0.55, ...(loop ? { loop: true } : {}) }),
  });
  if (!r.ok) throw new Error(`${name}: HTTP ${r.status} ${await r.text()}`);
  const raw = fileURLToPath(new URL(`${name}.raw.mp3`, OUT));
  await writeFile(raw, Buffer.from(await r.arrayBuffer()));
  // even loudness; trim leading silence for one-shots so they land on the event
  const af = [loop ? null : "silenceremove=start_periods=1:start_threshold=-50dB", `loudnorm=I=${lufs}:TP=-2:LRA=11`].filter(Boolean).join(",");
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", raw, "-af", af, "-ar", "44100", "-b:a", "112k", fileURLToPath(new URL(`${name}.mp3`, OUT))]);
  await unlink(raw);
  manifest[name] = h;
  console.log(`  ${name}`);
}
for (const k of Object.keys(manifest)) if (!(k in FX)) delete manifest[k];
await writeFile(new URL("manifest.json", OUT), JSON.stringify(manifest, null, 1) + "\n");
console.log("done");
