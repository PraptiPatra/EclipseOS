// A small Earth-observation satellite, built from primitives with generated textures:
// a bus wrapped in gold insulation foil, two three-panel solar wings that track the Sun,
// a downlink dish and an Earth-facing camera. Local axes: +Z points at Earth (nadir),
// +X along the solar wings.
import * as THREE from "three";

function canvasTexture(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void, srgb = true): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  draw(c.getContext("2d")!);
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

function solarCellTexture(): THREE.CanvasTexture {
  return canvasTexture(512, 1024, (g) => {
    g.fillStyle = "#c9ccd2";
    g.fillRect(0, 0, 512, 1024);
    const cols = 4, rows = 8, gap = 10;
    const cw = (512 - gap * (cols + 1)) / cols, ch = (1024 - gap * (rows + 1)) / rows;
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const x = gap + c * (cw + gap), y = gap + r * (ch + gap);
        const grad = g.createLinearGradient(x, y, x + cw, y + ch);
        grad.addColorStop(0, "#14306e");
        grad.addColorStop(0.5, "#0c2152");
        grad.addColorStop(1, "#173a80");
        g.fillStyle = grad;
        g.fillRect(x, y, cw, ch);
        g.strokeStyle = "rgba(170,190,230,0.35)";
        g.lineWidth = 1.2;
        for (let k = 1; k < 6; k++) {
          g.beginPath();
          g.moveTo(x + (cw * k) / 6, y);
          g.lineTo(x + (cw * k) / 6, y + ch);
          g.stroke();
        }
        g.strokeStyle = "rgba(220,230,255,0.6)";
        g.beginPath();
        g.moveTo(x, y + ch / 2);
        g.lineTo(x + cw, y + ch / 2);
        g.stroke();
      }
  });
}

function goldFoilTexture(): { map: THREE.CanvasTexture; rough: THREE.CanvasTexture } {
  const seed = (() => { let s = 7; return () => ((s = (s * 16807) % 2147483647) / 2147483647); })();
  const crinkles: [number, number, number, number, number, number, number][] = [];
  for (let i = 0; i < 900; i++) {
    const x = seed() * 512, y = seed() * 512, s = 8 + seed() * 40;
    crinkles.push([x, y, x + (seed() - 0.5) * s, y + (seed() - 0.5) * s, x + (seed() - 0.5) * s, y + (seed() - 0.5) * s, seed()]);
  }
  const map = canvasTexture(512, 512, (g) => {
    g.fillStyle = "#c08a2c";
    g.fillRect(0, 0, 512, 512);
    for (const [x, y, x2, y2, x3, y3, b] of crinkles) {
      const l = Math.round(150 + b * 105);
      g.fillStyle = `rgba(${l},${Math.round(l * 0.72)},${Math.round(l * 0.25)},0.55)`;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2); g.lineTo(x3, y3); g.closePath(); g.fill();
    }
  });
  const rough = canvasTexture(512, 512, (g) => {
    g.fillStyle = "#555";
    g.fillRect(0, 0, 512, 512);
    for (const [x, y, x2, y2, x3, y3, b] of crinkles) {
      const l = Math.round(40 + b * 120);
      g.fillStyle = `rgb(${l},${l},${l})`;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2); g.lineTo(x3, y3); g.closePath(); g.fill();
    }
  }, false);
  return { map, rough };
}

export interface Satellite {
  object: THREE.Group;
  /** Turn the solar wings to face the Sun (world direction). */
  trackSun(sunWorld: THREE.Vector3): void;
  /** Dim reflections while in Earth's shadow (0 = full shadow, 1 = sunlit). */
  setSunlight(f: number): void;
}

export function createSatellite(): Satellite {
  const sat = new THREE.Group();
  const foil = goldFoilTexture();
  const mats: THREE.MeshStandardMaterial[] = [];
  const m = (p: THREE.MeshStandardMaterialParameters) => {
    const mat = new THREE.MeshStandardMaterial(p);
    mats.push(mat);
    return mat;
  };

  const gold = m({ map: foil.map, roughnessMap: foil.rough, metalness: 1, roughness: 0.45, color: 0xffffff });
  const silver = m({ color: 0xb8bdc4, metalness: 1, roughness: 0.38 });
  const white = m({ color: 0xcfd2d6, metalness: 0.05, roughness: 0.6 });
  const dark = m({ color: 0x15171c, metalness: 0.6, roughness: 0.35 });
  const cell = m({ map: solarCellTexture(), metalness: 0.55, roughness: 0.22, color: 0xffffff });
  const panelBack = m({ color: 0x5d636b, metalness: 0.3, roughness: 0.75 });

  // bus: gold-wrapped box with a silver top deck
  const bus = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1.3), gold);
  sat.add(bus);
  const deck = new THREE.Mesh(new THREE.BoxGeometry(1.04, 1.04, 0.06), silver);
  deck.position.z = -0.68;
  sat.add(deck);
  const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.36, 0.12, 40), silver);
  ring.rotation.x = Math.PI / 2;
  ring.position.z = -0.76;
  sat.add(ring);

  // Earth-facing camera (+Z)
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.22, 0.42, 48), dark);
  barrel.rotation.x = Math.PI / 2;
  barrel.position.set(0.18, 0.12, 0.85);
  sat.add(barrel);
  const lens = new THREE.Mesh(new THREE.CircleGeometry(0.16, 48), m({ color: 0x0a1a3a, metalness: 1, roughness: 0.05 }));
  lens.position.set(0.18, 0.12, 1.061);
  sat.add(lens);
  const hood = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.22, 0.08, 48, 1, true), m({ color: 0x8d939b, metalness: 0.8, roughness: 0.55 }));
  hood.rotation.x = Math.PI / 2;
  hood.position.set(0.18, 0.12, 1.08);
  sat.add(hood);

  // downlink dish (parabola) on a short mast, facing Earth
  const pts: THREE.Vector2[] = [];
  for (let i = 0; i <= 16; i++) { const r = (i / 16) * 0.3; pts.push(new THREE.Vector2(r, r * r * 1.4)); }
  const dish = new THREE.Mesh(new THREE.LatheGeometry(pts, 48), m({ color: 0xf2f2f2, metalness: 0.1, roughness: 0.45, side: THREE.DoubleSide }));
  dish.rotation.x = -Math.PI / 2;
  dish.position.set(-0.25, -0.28, 0.95);
  sat.add(dish);
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.3, 12), silver);
  mast.rotation.x = Math.PI / 2;
  mast.position.set(-0.25, -0.28, 0.8);
  sat.add(mast);

  // star trackers and a magnetometer boom
  for (const s of [1, -1]) {
    const st = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.09, 0.18, 24), white);
    st.position.set(0.32 * s, 0.52, -0.4);
    sat.add(st);
  }
  const boom = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 1.2, 8), silver);
  boom.position.set(-0.3, -0.5 - 0.6, -0.3);
  sat.add(boom);

  // solar wings: yoke + three hinged panels each side
  const wings: THREE.Group[] = [];
  const panelGeo = new THREE.BoxGeometry(1.0, 0.03, 1.6);
  for (const side of [1, -1]) {
    const wing = new THREE.Group();
    wing.position.x = 0.5 * side;
    const yoke = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.45, 12), silver);
    yoke.rotation.z = Math.PI / 2;
    yoke.position.x = 0.22 * side;
    wing.add(yoke);
    for (let i = 0; i < 3; i++) {
      const panel = new THREE.Mesh(panelGeo, [panelBack, panelBack, cell, panelBack, panelBack, panelBack]);
      panel.position.x = (0.98 + i * 1.04) * side;
      wing.add(panel);
      const hinge = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.05, 1.5), silver);
      hinge.position.x = (0.46 + i * 1.04) * side;
      wing.add(hinge);
    }
    sat.add(wing);
    wings.push(wing);
  }

  const tmp = new THREE.Vector3();
  const inv = new THREE.Quaternion();
  return {
    object: sat,
    trackSun(sunWorld) {
      // wings rotate about local X; point their cell side (+Y) at the Sun
      sat.getWorldQuaternion(inv).invert();
      tmp.copy(sunWorld).applyQuaternion(inv);
      const angle = Math.atan2(tmp.z, tmp.y);
      for (const w of wings) w.rotation.x = angle;
    },
    setSunlight(f) {
      for (const mat of mats) mat.envMapIntensity = 0.05 + 0.95 * f;
    },
  };
}
