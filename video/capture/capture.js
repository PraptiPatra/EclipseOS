// Deterministic frame capture of the EclipseOS site: the page clock is frozen and stepped
// one frame at a time, so every frame is perfect however slow the renderer is.
//   node capture.js <shot> <outdir> [baseUrl]
const { chromium } = require('playwright');
const fs = require('fs');
const FPS = 15;
const SHOTS = {
  hero:      { dur: 9,  cam: 'cinematic', clean: true, acts: [] },
  flight:    { dur: 6,  cam: 'track', acts: [] },
  qnx_hang:  { dur: 11, cam: 'track', acts: [[0, '[data-view="lab"]'], [0.2, '[data-prot="1"]'], [0.4, '[data-fault="hang"]'], [0.6, '[data-view="qnx"]']] },
  qnx_crash: { dur: 11, cam: 'track', acts: [[0, '[data-view="lab"]'], [0.2, '[data-prot="1"]'], [0.4, '[data-fault="crash"]'], [0.6, '[data-view="qnx"]']] },
  starve_p:  { dur: 15, cam: 'track', acts: [[0, '[data-view="lab"]'], [0.2, '[data-prot="1"]'], [0.6, '[data-fault="overload"]']] },
  starve_u:  { dur: 11, cam: 'track', acts: [[0, '[data-view="lab"]'], [0.2, '[data-prot="0"]'], [0.6, '[data-fault="overload"]']] },
  solar_p:   { dur: 13, cam: 'track', acts: [[0, '[data-view="lab"]'], [0.2, '[data-prot="1"]'], [0.6, '[data-fault="solar"]']] },
  solar_u:   { dur: 14, cam: 'track', acts: [[0, '[data-view="lab"]'], [0.2, '[data-prot="0"]'], [0.6, '[data-fault="solar"]']] },
};
(async () => {
  const [name, out, base = 'http://localhost:4173/'] = process.argv.slice(2);
  const S = SHOTS[name]; fs.mkdirSync(out, { recursive: true });
  const b = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const p = await b.newPage({ viewport: { width: 1600, height: 900 } });
  await p.clock.install({ time: new Date('2026-12-06T10:00:00Z') });
  await p.goto(`${base}?date=2026-12-06T10:00:00Z&noboot&cam=${S.cam}`, { waitUntil: 'load', timeout: 180000 });
  await p.addStyleTag({ content: `.echo{display:none!important}${S.clean ? '#hud{display:none!important}' : ''}` });
  await p.waitForTimeout(6000);                 // textures (real time)
  await p.clock.runFor(1500); await p.waitForTimeout(2500);
  await p.evaluate(() => { const t = document.querySelector('.echo-tog'); if (t && t.getAttribute('aria-pressed') === 'true') t.click(); });
  const cdp = await p.context().newCDPSession(p);
  const acts = [...S.acts]; const n = Math.round(S.dur * FPS);
  for (let i = 0; i < n; i++) {
    const t = i / FPS;
    while (acts.length && acts[0][0] <= t) { const [, sel] = acts.shift(); await p.click(sel, { timeout: 30000 }).catch(e => console.error(name, 'click', sel, e.message)); }
    await p.clock.runFor(1000 / FPS);
    const r = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 93, optimizeForSpeed: true });
    fs.writeFileSync(`${out}/${String(i).padStart(4, '0')}.jpg`, Buffer.from(r.data, 'base64'));
    if (i % 30 === 0) console.log(name, i, '/', n, new Date().toISOString().slice(11, 19));
  }
  await b.close();
})();
