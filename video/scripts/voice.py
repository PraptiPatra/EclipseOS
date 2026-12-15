# Renders the narration with ElevenLabs (key injected by the environment / ELEVENLABS_API_KEY)
# into public/vo/<scene>.mp3 plus word timings in public/vo/<scene>.json for captions.
import json, os, re, sys, base64, urllib.request
VOICE = os.environ.get("VOICE", "JBFqnCBsd6RMkjVDRZzb")  # "George", warm British narrator
HERE = os.path.dirname(os.path.abspath(__file__)); OUT = os.path.join(HERE, "..", "public", "vo")
say = lambda t: (t.replace("QNX", "cue-nix").replace("C++", "C plus plus").replace("SDP", "S D P")
                  .replace("EclipseOS", "Eclipse O S").replace("CPU", "C P U").replace("2,870", "two thousand, eight hundred and seventy").replace("Eclipse-1", "Eclipse One"))
lines = json.load(open(os.path.join(HERE, "script.json")))
only = set(sys.argv[1:])
for k, text in lines.items():
    if only and k not in only: continue
    body = json.dumps({"text": say(text), "model_id": "eleven_multilingual_v2",
        "voice_settings": {"stability": 0.55, "similarity_boost": 0.8, "style": 0.15, "speed": 1.0}}).encode()
    req = urllib.request.Request(f"https://api.elevenlabs.io/v1/text-to-speech/{VOICE}/with-timestamps?output_format=mp3_44100_128",
        data=body, headers={"xi-api-key": os.environ.get("ELEVENLABS_API_KEY", "proxy-injected"), "Content-Type": "application/json"})
    d = json.load(urllib.request.urlopen(req, timeout=120))
    open(os.path.join(OUT, f"{k}.mp3"), "wb").write(base64.b64decode(d["audio_base64"]))
    a = d["alignment"]; chars, st, en = a["characters"], a["character_start_times_seconds"], a["character_end_times_seconds"]
    words, cur, s0 = [], "", None
    for c, s, e in zip(chars, st, en):
        if c.isspace():
            if cur: words.append({"w": cur, "s": s0, "e": pe}); cur = ""
        else:
            if not cur: s0 = s
            cur += c; pe = e
    if cur: words.append({"w": cur, "s": s0, "e": pe})
    json.dump({"text": text, "spoken": say(text), "words": words, "duration": en[-1]}, open(os.path.join(OUT, f"{k}.json"), "w"))
    print(k, round(en[-1], 2), "s")
