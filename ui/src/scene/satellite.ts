// An Earth-observation microsatellite, modelled on the layout of real ones: a bus wrapped in
// crinkled multi-layer insulation (MLI), mirror-tiled radiators, a nadir-pointing telescope with a
// sun baffle, two star-tracker baffles, a gimballed X-band antenna, GPS patches, thrusters and two
// three-panel solar wings on yokes that track the Sun.
// Local axes: +Z at Earth (nadir), -Z zenith, +X along the solar wings, +Y completes the frame.
import * as THREE from "three";

function seeded(seed: number) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647);
}

function canvas(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  draw(c.getContext("2d")!);
  return c;
}

function toTexture(c: HTMLCanvasElement, srgb: boolean, repeat = 1): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeat, repeat);
  t.anisotropy = 8;
  return t;
}

/** Normal map from a height canvas (Sobel). */
function heightToNormal(h: HTMLCanvasElement, strength: number): HTMLCanvasElement {
  const w = h.width, H = h.height;
  const src = h.getContext("2d")!.getImageData(0, 0, w, H).data;
  return canvas(w, H, (g) => {
    const out = g.createImageData(w, H);
    const at = (x: number, y: number) => src[(((y + H) % H) * w + ((x + w) % w)) * 4] / 255;
    for (let y = 0; y < H; y++)
      for (let x = 0; x < w; x++) {
        const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
        const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
        const len = Math.hypot(dx, dy, 1);
        const i = (y * w + x) * 4;
        out.data[i] = ((-dx / len) * 0.5 + 0.5) * 255;
        out.data[i + 1] = ((dy / len) * 0.5 + 0.5) * 255;
        out.data[i + 2] = (1 / len) * 255;
        out.data[i + 3] = 255;
      }
    g.putImageData(out, 0, 0);
  });
}

/** Crinkled MLI foil: random facets for colour, roughness and a normal map. */
function mliTextures(base: [number, number, number], seed: number) {
  const rnd = seeded(seed);
  const facets: number[][] = [];
  for (let i = 0; i < 1400; i++) {
    const x = rnd() * 512, y = rnd() * 512, s = 6 + rnd() * 34;
    facets.push([x, y, x + (rnd() - 0.5) * s, y + (rnd() - 0.5) * s, x + (rnd() - 0.5) * s, y + (rnd() - 0.5) * s, rnd()]);
  }
  const paint = (fill: (b: number) => string, bg: string) => canvas(512, 512, (g) => {
    g.fillStyle = bg;
    g.fillRect(0, 0, 512, 512);
    for (const [x, y, x2, y2, x3, y3, b] of facets) {
      g.fillStyle = fill(b);
      g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2); g.lineTo(x3, y3); g.closePath(); g.fill();
    }
    // tape seams
    g.strokeStyle = "rgba(0,0,0,0.25)";
    g.lineWidth = 3;
    for (const p of [128, 384]) { g.beginPath(); g.moveTo(p, 0); g.lineTo(p + 6, 512); g.stroke(); }
  });
  const [r, gr, b] = base;
  const color = paint((v) => `rgba(${Math.round(r * (0.75 + v * 0.5))},${Math.round(gr * (0.75 + v * 0.5))},${Math.round(b * (0.75 + v * 0.5))},0.7)`, `rgb(${r},${gr},${b})`);
  const height = paint((v) => `rgba(${Math.round(v * 255)},${Math.round(v * 255)},${Math.round(v * 255)},0.55)`, "#808080");
  const rough = paint((v) => `rgb(${Math.round(60 + v * 110)},${Math.round(60 + v * 110)},${Math.round(60 + v * 110)})`, "#707070");
  return { map: toTexture(color, true, 1), normalMap: toTexture(heightToNormal(height, 2.2), false, 1), roughnessMap: toTexture(rough, false, 1) };
}

function solarCells(): THREE.CanvasTexture {
  return toTexture(canvas(512, 1024, (g) => {
    g.fillStyle = "#b9bec6";
    g.fillRect(0, 0, 512, 1024);
    const cols = 6, rows = 12, gap = 6, m = 10;
    const cw = (512 - 2 * m - gap * (cols - 1)) / cols, ch = (1024 - 2 * m - gap * (rows - 1)) / rows;
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const x = m + c * (cw + gap), y = m + r * (ch + gap);
        const grd = g.createLinearGradient(x, y, x + cw, y + ch);
        grd.addColorStop(0, "#0d1d40");
        grd.addColorStop(0.55, "#0a1733");
        grd.addColorStop(1, "#122a55");
        g.fillStyle = grd;
        g.fillRect(x, y, cw, ch);
        // cut corners of space-grade cells
        g.fillStyle = "#b9bec6";
        const k = 7;
        for (const [px, py, dx, dy] of [[x, y, 1, 1], [x + cw, y, -1, 1], [x, y + ch, 1, -1], [x + cw, y + ch, -1, -1]]) {
          g.beginPath(); g.moveTo(px, py); g.lineTo(px + dx * k, py); g.lineTo(px, py + dy * k); g.closePath(); g.fill();
        }
        g.strokeStyle = "rgba(190,205,230,0.28)";
        g.lineWidth = 1;
        for (let k2 = 1; k2 < 5; k2++) { g.beginPath(); g.moveTo(x + (cw * k2) / 5, y + 3); g.lineTo(x + (cw * k2) / 5, y + ch - 3); g.stroke(); }
        g.strokeStyle = "rgba(220,228,240,0.55)";
        g.lineWidth = 2;
        g.beginPath(); g.moveTo(x + 2, y + 4); g.lineTo(x + cw - 2, y + 4); g.stroke();
      }
  }), true);
}

function panelBack(): THREE.CanvasTexture {
  return toTexture(canvas(256, 512, (g) => {
    g.fillStyle = "#3b3f45";
    g.fillRect(0, 0, 256, 512);
    g.strokeStyle = "#4c5158";
    g.lineWidth = 3;
    for (let y = 32; y < 512; y += 64) { g.beginPath(); g.moveTo(0, y); g.lineTo(256, y); g.stroke(); }
    for (let x = 32; x < 256; x += 64) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, 512); g.stroke(); }
  }), true);
}

function radiatorTiles(): THREE.CanvasTexture {
  return toTexture(canvas(256, 256, (g) => {
    g.fillStyle = "#dfe4ea";
    g.fillRect(0, 0, 256, 256);
    const rnd = seeded(3);
    for (let y = 0; y < 256; y += 16)
      for (let x = 0; x < 256; x += 16) {
        const l = 222 + Math.round(rnd() * 14);
        g.fillStyle = `rgb(${l},${l + 2},${l + 6})`;
        g.fillRect(x + 1, y + 1, 14, 14);
      }
  }), true, 1);
}

export interface Satellite {
  object: THREE.Group;
  trackSun(sunWorld: THREE.Vector3): void;
  setSunlight(f: number): void;
  /** Failure visuals: shorted strings on the -X wing (0..1), heat glow (0..1), time for flicker. */
  setFx(wingDamage: number, heat: number, time: number): void;
}

export function createSatellite(): Satellite {
  const sat = new THREE.Group();
  const mats: THREE.MeshStandardMaterial[] = [];
  const std = (p: THREE.MeshPhysicalMaterialParameters) => {
    const m = new THREE.MeshPhysicalMaterial(p);
    mats.push(m);
    return m;
  };
  const add = (geo: THREE.BufferGeometry, m: THREE.Material, pos: [number, number, number], rot?: [number, number, number], parent: THREE.Object3D = sat) => {
    const mesh = new THREE.Mesh(geo, m);
    mesh.position.set(...pos);
    if (rot) mesh.rotation.set(...rot);
    parent.add(mesh);
    return mesh;
  };

  const gold = std({ ...mliTextures([196, 146, 58], 7), metalness: 1, roughness: 0.42, normalScale: new THREE.Vector2(0.9, 0.9) });
  const blackMli = std({ ...mliTextures([28, 28, 32], 11), metalness: 0.6, roughness: 0.5, normalScale: new THREE.Vector2(0.7, 0.7) });
  const alu = std({ color: 0xb4b9c0, metalness: 1, roughness: 0.32 });
  const anodized = std({ color: 0x16181c, metalness: 0.4, roughness: 0.45, clearcoat: 0.3 });
  const white = std({ color: 0xd9dcdf, metalness: 0, roughness: 0.55 });
  const radiator = std({ map: radiatorTiles(), metalness: 0.85, roughness: 0.12 });
  const cells = std({ map: solarCells(), metalness: 0.4, roughness: 0.18, clearcoat: 1, clearcoatRoughness: 0.08 });
  const cellsB = std({ map: cells.map, metalness: 0.4, roughness: 0.18, clearcoat: 1, clearcoatRoughness: 0.08 }); // -X wing
  const back = std({ map: panelBack(), metalness: 0.3, roughness: 0.7 });
  const glass = std({ color: 0x0b1630, metalness: 1, roughness: 0.04, clearcoat: 1 });

  // --- bus: 1.0 x 1.0 x 1.4, MLI on four faces, radiators on +-Y, aluminium frame edges
  const busMats = [gold, gold, radiator, radiator, blackMli, alu]; // +X -X +Y -Y +Z(nadir) -Z(zenith)
  add(new THREE.BoxGeometry(1, 1, 1.4), busMats as unknown as THREE.Material, [0, 0, 0]);
  const rail = new THREE.BoxGeometry(0.04, 0.04, 1.42);
  for (const [x, y] of [[0.5, 0.5], [0.5, -0.5], [-0.5, 0.5], [-0.5, -0.5]]) add(rail, alu, [x, y, 0]);
  const railX = new THREE.BoxGeometry(1.04, 0.04, 0.04), railY = new THREE.BoxGeometry(0.04, 1.04, 0.04);
  for (const z of [0.71, -0.71]) for (const s of [0.5, -0.5]) { add(railX, alu, [0, s, z]); add(railY, alu, [s, 0, z]); }

  // --- zenith deck: GPS patches, S-band patch, star trackers on angled baffles
  for (const [x, y] of [[0.28, 0.28], [-0.28, 0.28]]) {
    add(new THREE.CylinderGeometry(0.09, 0.09, 0.03, 32), white, [x, y, -0.72], [Math.PI / 2, 0, 0]);
  }
  add(new THREE.BoxGeometry(0.22, 0.22, 0.03), white, [0, -0.25, -0.72]);
  for (const [x, tilt] of [[0.3, 0.45], [-0.3, -0.45]]) {
    const st = new THREE.Group();
    st.position.set(x, -0.32, -0.74);
    st.rotation.set(0.5, tilt, 0);
    add(new THREE.BoxGeometry(0.16, 0.16, 0.12), anodized, [0, 0, 0], undefined, st);
    add(new THREE.CylinderGeometry(0.11, 0.06, 0.24, 32, 1, true), anodized, [0, 0, -0.17], [Math.PI / 2, 0, 0], st);
    add(new THREE.CircleGeometry(0.05, 24), glass, [0, 0, -0.065], [Math.PI, 0, 0], st);
    sat.add(st);
  }

  // --- nadir payload: telescope with sun baffle and front glass
  const tele = new THREE.Group();
  tele.position.set(0.12, 0.1, 0.7);
  add(new THREE.CylinderGeometry(0.26, 0.28, 0.5, 48), blackMli, [0, 0, 0.25], [Math.PI / 2, 0, 0], tele);
  add(new THREE.CylinderGeometry(0.3, 0.27, 0.22, 48, 1, true), anodized, [0, 0, 0.6], [Math.PI / 2, 0, 0], tele);
  add(new THREE.TorusGeometry(0.3, 0.012, 8, 48), alu, [0, 0, 0.71], undefined, tele);
  add(new THREE.CircleGeometry(0.22, 48), glass, [0, 0, 0.51], undefined, tele);
  sat.add(tele);

  // --- gimballed X-band antenna (downlink) on a short mast
  const pts: THREE.Vector2[] = [];
  for (let i = 0; i <= 20; i++) { const r = (i / 20) * 0.2; pts.push(new THREE.Vector2(r, r * r * 2.2)); }
  const xband = new THREE.Group();
  xband.position.set(-0.3, -0.28, 0.78);
  add(new THREE.CylinderGeometry(0.03, 0.03, 0.16, 12), alu, [0, 0, -0.08], [Math.PI / 2, 0, 0], xband);
  add(new THREE.SphereGeometry(0.05, 16, 12), anodized, [0, 0, 0], undefined, xband);
  const dish = add(new THREE.LatheGeometry(pts, 48), std({ color: 0xeceeef, roughness: 0.45, side: THREE.DoubleSide }), [0, 0, 0.04], [-Math.PI / 2, 0, 0], xband);
  dish.rotation.x = -Math.PI / 2 + 0.25;
  add(new THREE.CylinderGeometry(0.008, 0.008, 0.14, 8), alu, [0, -0.02, 0.12], [Math.PI / 2, 0, 0], xband);
  sat.add(xband);

  // --- thrusters (four, on -Y) and a magnetometer boom
  for (const [x, z] of [[0.3, 0.45], [-0.3, 0.45], [0.3, -0.45], [-0.3, -0.45]]) {
    add(new THREE.CylinderGeometry(0.025, 0.05, 0.08, 16, 1, true), alu, [x, -0.54, z], [0, 0, 0]);
  }
  add(new THREE.CylinderGeometry(0.008, 0.008, 1.1, 8), alu, [-0.45, 0.5 + 0.55, -0.55]);
  add(new THREE.BoxGeometry(0.06, 0.06, 0.06), white, [-0.45, 1.6, -0.55]);

  // --- solar wings: yoke, three panels with frames, hinges; rotate about X to face the Sun
  const wings: THREE.Group[] = [];
  const panelGeo = new THREE.BoxGeometry(0.98, 0.025, 1.5);
  const frameGeoL = new THREE.BoxGeometry(0.98, 0.035, 0.025), frameGeoW = new THREE.BoxGeometry(0.025, 0.035, 1.5);
  for (const side of [1, -1]) {
    const wing = new THREE.Group();
    wing.position.set(0.52 * side, 0, -0.1);
    add(new THREE.CylinderGeometry(0.035, 0.035, 0.12, 16), alu, [0.03 * side, 0, 0], [0, 0, Math.PI / 2], wing); // drive
    for (const z of [0.35, -0.35]) add(new THREE.CylinderGeometry(0.014, 0.014, 0.5, 8), alu, [0.28 * side, 0, z * 0.5], [0, -Math.sign(z) * side * 0.6, Math.PI / 2], wing);
    for (let i = 0; i < 3; i++) {
      const cx = (1.06 + i * 1.02) * side;
      const c = side < 0 && i > 0 ? cellsB : cells;
      add(panelGeo, [back, back, c, back, back, back] as unknown as THREE.Material, [cx, 0, 0], undefined, wing);
      for (const z of [0.75, -0.75]) add(frameGeoL, alu, [cx, 0, z], undefined, wing);
      for (const dx of [0.49, -0.49]) add(frameGeoW, alu, [cx + dx, 0, 0], undefined, wing);
      for (const z of [0.5, -0.5]) add(new THREE.CylinderGeometry(0.018, 0.018, 0.08, 10), alu, [cx - 0.51 * side, 0, z], [Math.PI / 2, 0, 0], wing);
    }
    sat.add(wing);
    wings.push(wing);
  }

  const tmp = new THREE.Vector3();
  const inv = new THREE.Quaternion();
  return {
    object: sat,
    trackSun(sunWorld) {
      sat.getWorldQuaternion(inv).invert();
      tmp.copy(sunWorld).applyQuaternion(inv);
      const angle = Math.atan2(tmp.z, tmp.y);
      for (const w of wings) w.rotation.x = angle;
    },
    setFx(wingDamage, heat, time) {
      const d = wingDamage;
      cellsB.color.setRGB(1 - 0.75 * d, 1 - 0.85 * d, 1 - 0.85 * d);
      const flick = d > 0 ? 0.6 + 0.4 * Math.sin(time * 9) * Math.sin(time * 23) : 0;
      cellsB.emissive.setRGB(0.9 * d * flick, 0.08 * d * flick, 0.02 * d);
      for (const m of [gold, blackMli, radiator]) {
        m.emissive.setRGB(1.0 * heat, 0.32 * heat, 0.06 * heat);
        m.emissiveIntensity = 1.4 * heat * (0.85 + 0.15 * Math.sin(time * 3));
      }
    },
    setSunlight(f) {
      for (const m of mats) m.envMapIntensity = 0.06 + 0.94 * f;
    },
  };
}
