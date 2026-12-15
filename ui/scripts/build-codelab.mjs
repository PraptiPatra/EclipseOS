// Builds the hosted codelab page (ui/public/codelab/) from codelab/README.md (claat format).
//   cd ui && node scripts/build-codelab.mjs
// One step per "## " heading, "Duration: N" minutes under it, metadata lines at the top.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Marked } from "marked";
import hljs from "highlight.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const out = join(here, "..", "public", "codelab");
mkdirSync(join(out, "fonts"), { recursive: true });

const src = readFileSync(join(root, "codelab", "README.md"), "utf8").replace(/\r/g, "");
const [head, ...rest] = src.split(/\n# /);
const meta = Object.fromEntries(head.split("\n").filter((l) => l.includes(": ")).map((l) => [l.slice(0, l.indexOf(": ")).trim(), l.slice(l.indexOf(": ") + 2).trim()]));
const body = rest.join("\n# ");
const title = body.split("\n")[0].trim();
const steps = body.split(/\n## /).slice(1).map((chunk) => {
  const lines = chunk.split("\n");
  const name = lines[0].trim();
  const dur = Number((lines.find((l) => /^Duration:/.test(l)) || "Duration: 0").split(":")[1]);
  const md = lines.slice(1).filter((l) => !/^Duration:/.test(l)).join("\n");
  return { name, dur, md };
});

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const marked = new Marked({
  renderer: {
    code({ text, lang }) {
      const l = (lang || "").trim();
      const html = l && hljs.getLanguage(l) ? hljs.highlight(text, { language: l }).value : esc(text);
      const label = l === "cpp" ? "C++" : l === "bash" ? "Shell · host" : "Output";
      return `<figure class="code ${l ? "" : "plain"}"><figcaption><span>${label}</span><button class="copy" type="button">Copy</button></figcaption><pre><code>${html}</code></pre></figure>`;
    },
    link({ href, tokens }) {
      const inner = this.parser.parseInline(tokens);
      const ext = /^https?:/.test(href);
      return `<a href="${esc(href)}"${ext ? ' target="_blank" rel="noopener"' : ""}>${inner}</a>`;
    },
  },
});

for (const f of ["ibm-plex-sans-latin-400-normal", "ibm-plex-sans-latin-500-normal", "ibm-plex-sans-latin-600-normal", "ibm-plex-sans-latin-700-normal"])
  copyFileSync(join(here, "..", "node_modules", "@fontsource", "ibm-plex-sans", "files", `${f}.woff2`), join(out, "fonts", `${f}.woff2`));
for (const f of ["ibm-plex-mono-latin-400-normal", "ibm-plex-mono-latin-500-normal"])
  copyFileSync(join(here, "..", "node_modules", "@fontsource", "ibm-plex-mono", "files", `${f}.woff2`), join(out, "fonts", `${f}.woff2`));

const total = steps.reduce((a, s) => a + s.dur, 0);
const nav = steps.map((s, i) => `<li><a href="#step-${i + 1}" data-i="${i}"><span class="n">${i + 1}</span><span class="t">${esc(s.name)}</span><span class="d">${s.dur} min</span></a></li>`).join("");
const sections = steps.map((s, i) => `<section class="step" id="step-${i + 1}" data-i="${i}" hidden>
  <p class="kicker">Step ${i + 1} of ${steps.length} · ${s.dur} min</p>
  <h2>${esc(s.name)}</h2>
  ${marked.parse(s.md)}
</section>`).join("\n");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · EclipseOS codelab</title>
<meta name="description" content="${esc(meta.summary || title)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(meta.summary || "")}">
<meta property="og:type" content="article">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><rect width='16' height='16' fill='%23E5401A'/></svg>">
<style>
@font-face{font-family:Plex;src:url(/codelab/fonts/ibm-plex-sans-latin-400-normal.woff2) format("woff2");font-weight:400;font-display:swap}
@font-face{font-family:Plex;src:url(/codelab/fonts/ibm-plex-sans-latin-500-normal.woff2) format("woff2");font-weight:500;font-display:swap}
@font-face{font-family:Plex;src:url(/codelab/fonts/ibm-plex-sans-latin-600-normal.woff2) format("woff2");font-weight:600;font-display:swap}
@font-face{font-family:Plex;src:url(/codelab/fonts/ibm-plex-sans-latin-700-normal.woff2) format("woff2");font-weight:700;font-display:swap}
@font-face{font-family:PlexMono;src:url(/codelab/fonts/ibm-plex-mono-latin-400-normal.woff2) format("woff2");font-weight:400;font-display:swap}
@font-face{font-family:PlexMono;src:url(/codelab/fonts/ibm-plex-mono-latin-500-normal.woff2) format("woff2");font-weight:500;font-display:swap}
:root{--paper:#F2F0EA;--grid:#E3E0D7;--ink:#0F0F0D;--mid:#6E6A61;--faint:#B9B4A8;--red:#E5401A;--redsoft:#F6D3C7;--code:#14130F}
*{box-sizing:border-box}
html,body{margin:0;background:var(--paper);color:var(--ink);font-family:Plex,system-ui,sans-serif;font-size:17px;line-height:1.6}
body{background-image:linear-gradient(var(--grid) 1px,transparent 1px),linear-gradient(90deg,var(--grid) 1px,transparent 1px);background-size:48px 48px;background-attachment:fixed}
a{color:var(--ink);text-decoration-color:var(--red);text-decoration-thickness:2px;text-underline-offset:3px}
a:hover{color:var(--red)}
.mono{font-family:PlexMono,ui-monospace,monospace}
header.top{position:sticky;top:0;z-index:10;background:var(--paper);border-bottom:1.5px solid var(--ink)}
.bar{display:flex;align-items:center;gap:18px;padding:14px 28px}
.brand{display:flex;align-items:center;gap:10px;font-family:PlexMono,monospace;font-weight:500;letter-spacing:.14em;font-size:14px;text-decoration:none}
.brand i{width:12px;height:12px;background:var(--red);display:inline-block}
.bar h1{font-size:17px;font-weight:600;margin:0;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar .time{font-family:PlexMono,monospace;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--mid);white-space:nowrap}
.bar .gh{font-family:PlexMono,monospace;font-size:13px;letter-spacing:.08em;text-transform:uppercase;border:1.5px solid var(--ink);padding:6px 12px;text-decoration:none;white-space:nowrap}
.bar .gh:hover{background:var(--ink);color:var(--paper)}
.menu{display:none;border:1.5px solid var(--ink);background:none;font:inherit;padding:4px 10px;cursor:pointer}
.progress{height:4px;background:var(--grid)}
.progress div{height:100%;background:var(--red);width:0;transition:width .35s cubic-bezier(.16,1,.3,1)}
.wrap{display:grid;grid-template-columns:300px minmax(0,1fr);max-width:1280px;margin:0 auto}
nav.steps{position:sticky;top:76px;align-self:start;padding:32px 20px 32px 28px;max-height:calc(100vh - 76px);overflow:auto}
nav.steps ol{list-style:none;margin:0;padding:0;border-top:1.5px solid var(--ink)}
nav.steps a{display:grid;grid-template-columns:28px 1fr;gap:2px 10px;padding:12px 6px;border-bottom:1px solid var(--faint);text-decoration:none;color:var(--ink)}
nav.steps .n{grid-row:span 2;width:24px;height:24px;border:1.5px solid var(--ink);display:grid;place-items:center;font-family:PlexMono,monospace;font-size:12px}
nav.steps .t{font-weight:500;font-size:15px;line-height:1.3}
nav.steps .d{font-family:PlexMono,monospace;font-size:12px;color:var(--mid)}
nav.steps a.done .n{background:var(--ink);color:var(--paper)}
nav.steps a.cur{background:#fff}
nav.steps a.cur .n{background:var(--red);border-color:var(--red);color:#fff}
main{padding:40px 48px 120px;min-width:0}
.card{background:#FBFAF6;border:1.5px solid var(--ink);box-shadow:10px 10px 0 var(--ink);padding:40px 48px 36px;max-width:860px}
.kicker{font-family:PlexMono,monospace;font-size:13px;letter-spacing:.1em;text-transform:uppercase;color:var(--red);margin:0 0 6px}
.step h2{font-size:40px;line-height:1.1;letter-spacing:-.02em;margin:0 0 22px}
.step h3{font-size:22px;margin:34px 0 8px;letter-spacing:-.01em}
.step p,.step li{max-width:72ch}
.step code{font-family:PlexMono,monospace;font-size:.88em;background:var(--grid);padding:1px 5px}
figure.code{margin:22px 0;border:1.5px solid var(--ink);background:var(--code)}
figure.code figcaption{display:flex;justify-content:space-between;align-items:center;padding:6px 6px 6px 14px;border-bottom:1px solid #2c2a24;font-family:PlexMono,monospace;font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#9C978C}
figure.code .copy{font:inherit;color:#F2F0EA;background:none;border:1px solid #4a473f;padding:3px 10px;cursor:pointer;letter-spacing:.1em}
figure.code .copy:hover{border-color:var(--red);color:var(--red)}
figure.code pre{margin:0;padding:16px 18px;overflow:auto;color:#EDEAE2;font-family:PlexMono,monospace;font-size:14px;line-height:1.55}
figure.code pre code{background:none;padding:0;font-size:inherit}
figure.code.plain pre{color:#D9D5CB}
.hljs-keyword,.hljs-built_in,.hljs-type{color:#FF8A65}.hljs-string{color:#C5E478}.hljs-comment{color:#8A857A;font-style:italic}
.hljs-number,.hljs-literal{color:#F6C177}.hljs-title,.hljs-title.function_{color:#8AD0FF}.hljs-meta{color:#C792EA}.hljs-variable,.hljs-params{color:#EDEAE2}
table{border-collapse:collapse;margin:18px 0;font-size:15px;width:100%}
th,td{border:1px solid var(--ink);padding:8px 12px;text-align:left;vertical-align:top}
th{background:var(--ink);color:var(--paper);font-weight:600}
ol li,ul li{margin:4px 0}
.pager{display:flex;justify-content:space-between;gap:14px;margin-top:30px;max-width:860px}
.pager button,.pager a{font:inherit;font-weight:600;border:1.5px solid var(--ink);background:var(--paper);padding:12px 22px;cursor:pointer;text-decoration:none;color:var(--ink);box-shadow:5px 5px 0 var(--ink);transition:transform .12s,box-shadow .12s}
.pager button:hover,.pager a:hover{transform:translate(2px,2px);box-shadow:3px 3px 0 var(--ink)}
.pager .next{background:var(--red);border-color:var(--red);color:#fff;box-shadow:5px 5px 0 var(--ink)}
.pager button[disabled]{visibility:hidden}
.hint{font-family:PlexMono,monospace;font-size:12px;color:var(--mid);letter-spacing:.08em;text-transform:uppercase;margin-top:18px}
.step.enter{animation:enter .4s cubic-bezier(.16,1,.3,1)}
@keyframes enter{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
@media (max-width:900px){.wrap{grid-template-columns:1fr}nav.steps{position:fixed;inset:76px 0 0 0;background:var(--paper);z-index:9;display:none;max-height:none}nav.steps.open{display:block}.menu{display:inline-block}main{padding:24px 16px 80px}.card{padding:26px 20px;box-shadow:6px 6px 0 var(--ink)}.step h2{font-size:30px}.bar .time,.bar .gh{display:none}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style>
</head>
<body>
<header class="top">
  <div class="bar">
    <button class="menu" type="button" aria-label="Steps">Steps</button>
    <a class="brand" href="/"><i></i>ECLIPSEOS</a>
    <h1>${esc(title)}</h1>
    <span class="time" id="time">${total} min</span>
    <a class="gh" href="https://github.com/PraptiPatra/EclipseOS/tree/main/codelab" target="_blank" rel="noopener">Source</a>
  </div>
  <div class="progress"><div id="prog"></div></div>
</header>
<div class="wrap">
  <nav class="steps" aria-label="Codelab steps"><ol>${nav}</ol></nav>
  <main>
    <div class="card">
${sections}
    </div>
    <div class="pager"><button class="prev" type="button">← Back</button><button class="next" type="button">Next →</button></div>
    <p class="hint">Use ← → to move between steps · QNX SDP 8.0 · ${esc(meta.categories || "")}</p>
  </main>
</div>
<script>
(() => {
  const steps = [...document.querySelectorAll(".step")];
  const links = [...document.querySelectorAll("nav.steps a")];
  const durs = ${JSON.stringify(steps.map((s) => s.dur))};
  const prev = document.querySelector(".prev"), next = document.querySelector(".next");
  const nav = document.querySelector("nav.steps");
  let cur = -1;
  const show = (i, push) => {
    i = Math.max(0, Math.min(steps.length - 1, i));
    if (i === cur) return;
    steps.forEach((s, k) => { s.hidden = k !== i; });
    steps[i].classList.remove("enter"); void steps[i].offsetWidth; steps[i].classList.add("enter");
    links.forEach((a, k) => { a.classList.toggle("cur", k === i); a.classList.toggle("done", k < i); });
    document.getElementById("prog").style.width = ((i + 1) / steps.length * 100) + "%";
    const left = durs.slice(i).reduce((a, b) => a + b, 0);
    document.getElementById("time").textContent = left + " min remaining";
    prev.disabled = i === 0;
    next.textContent = i === steps.length - 1 ? "Done ✓" : "Next →";
    if (push) history.replaceState(null, "", "#step-" + (i + 1));
    if (cur !== -1) window.scrollTo({ top: 0, behavior: "smooth" });
    nav.classList.remove("open");
    cur = i;
  };
  const fromHash = () => { const m = location.hash.match(/step-(\\d+)/); return m ? +m[1] - 1 : 0; };
  prev.onclick = () => show(cur - 1, true);
  next.onclick = () => cur === steps.length - 1 ? (location.href = "https://github.com/PraptiPatra/EclipseOS") : show(cur + 1, true);
  links.forEach((a, k) => a.addEventListener("click", (e) => { e.preventDefault(); show(k, true); }));
  document.querySelector(".menu").onclick = () => nav.classList.toggle("open");
  addEventListener("hashchange", () => show(fromHash(), false));
  addEventListener("keydown", (e) => {
    if (e.target.closest("input,textarea")) return;
    if (e.key === "ArrowRight") show(cur + 1, true);
    if (e.key === "ArrowLeft") show(cur - 1, true);
  });
  document.querySelectorAll("figure.code .copy").forEach((b) => b.addEventListener("click", async () => {
    const text = b.closest("figure").querySelector("code").innerText;
    try { await navigator.clipboard.writeText(text); b.textContent = "Copied"; } catch { b.textContent = "Select + copy"; }
    setTimeout(() => (b.textContent = "Copy"), 1400);
  }));
  show(fromHash(), false);
})();
</script>
</body>
</html>
`;
writeFileSync(join(out, "index.html"), html);
console.log(`codelab: ${steps.length} steps, ${total} min → public/codelab/index.html`);
