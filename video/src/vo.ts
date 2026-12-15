import s1 from "../public/vo/s1.json";
import s2 from "../public/vo/s2.json";
import s3 from "../public/vo/s3.json";
import s4 from "../public/vo/s4.json";
import s5 from "../public/vo/s5.json";
import s6 from "../public/vo/s6.json";
import s7 from "../public/vo/s7.json";
import s8 from "../public/vo/s8.json";
import s9 from "../public/vo/s9.json";
import m1 from "../public/vo/m1.json";
import m3 from "../public/vo/m3.json";
import m4 from "../public/vo/m4.json";
import q1 from "../public/vo/q1.json";

export interface Word { w: string; s: number; e: number }
export interface Vo { text: string; spoken: string; words: Word[]; duration: number }
export const VO: Record<string, Vo> = { s1, s2, s3, s4, s5, s6, s7, s8, s9, m1, m3, m4, q1 };

/** Seconds at which the n-th spoken word matching `re` starts (n from 0). */
export const wordAt = (key: string, re: RegExp, n = 0): number => {
  const hits = VO[key].words.filter((w) => re.test(w.w));
  return (hits[n] ?? hits[hits.length - 1] ?? { s: 0 }).s;
};

export interface Cue { text: string; s: number; e: number }

/** Caption cues: written sentences timed by the spoken words, long sentences split at commas. */
export const cues = (key: string): Cue[] => {
  const v = VO[key];
  const split = (t: string) => t.split(/(?<=[.!?:])\s+/).filter(Boolean);
  const written = split(v.text);
  const spokenSentences = split(v.spoken);
  const out: Cue[] = [];
  let wi = 0;
  written.forEach((sent, i) => {
    const n = (spokenSentences[i] ?? "").split(/\s+/).filter(Boolean).length;
    const ws = v.words.slice(wi, wi + n);
    wi += n;
    if (!ws.length) return;
    const s = ws[0].s, e = ws[ws.length - 1].e;
    // chunk the written sentence into ≤ 9-word pieces, at commas where possible
    const parts: string[] = [];
    let cur: string[] = [];
    for (const tok of sent.split(" ")) {
      cur.push(tok);
      if ((cur.length >= 5 && /,$/.test(tok)) || cur.length >= 9) { parts.push(cur.join(" ")); cur = []; }
    }
    if (cur.length) {
      if (cur.length <= 2 && parts.length) parts[parts.length - 1] += " " + cur.join(" ");
      else parts.push(cur.join(" "));
    }
    const total = parts.reduce((a, p) => a + p.length, 0);
    let t = s;
    for (const p of parts) {
      const d = ((e - s) * p.length) / total;
      out.push({ text: p, s: t, e: t + d });
      t += d;
    }
  });
  return out;
};
