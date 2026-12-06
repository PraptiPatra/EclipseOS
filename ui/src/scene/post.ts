// Post-processing: HDR render with MSAA, bloom, ACES tone mapping, then a "camera" pass that adds
// what a real lens and sensor add: vignetting, slight chromatic aberration towards the edges,
// fine animated grain, and a restrained colour grade.
import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { ShaderPass } from "three/examples/jsm/postprocessing/ShaderPass.js";
import { Lensflare, LensflareElement } from "three/examples/jsm/objects/Lensflare.js";

const CameraShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    time: { value: 0 },
    resolution: { value: new THREE.Vector2(1, 1) },
    vignette: { value: 0.32 },
    aberration: { value: 0.0016 },
    grain: { value: 0.035 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float time, vignette, aberration, grain;
    uniform vec2 resolution;
    varying vec2 vUv;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec2 c = vUv - 0.5;
      float r2 = dot(c, c);
      vec2 off = c * aberration * (0.4 + r2 * 4.0);
      vec3 col;
      col.r = texture2D(tDiffuse, vUv + off).r;
      col.g = texture2D(tDiffuse, vUv).g;
      col.b = texture2D(tDiffuse, vUv - off).b;
      // grade: cool shadows, neutral highlights, a touch of contrast
      float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(col, col * vec3(0.94, 1.0, 1.07), 1.0 - smoothstep(0.0, 0.45, l));
      col = (col - 0.5) * 1.04 + 0.5;
      // optical vignette
      col *= 1.0 - vignette * smoothstep(0.08, 0.62, r2 * 1.6);
      // sensor grain, stronger in the shadows
      float g = hash(vUv * resolution + fract(time * 13.7)) - 0.5;
      col += g * grain * (1.0 - l * 0.7);
      gl_FragColor = vec4(max(col, 0.0), 1.0);
    }
  `,
};

function flareTexture(draw: (g: CanvasRenderingContext2D, s: number) => void, size = 256): THREE.Texture {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  draw(c.getContext("2d")!, size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function createSunFlare(): Lensflare {
  const core = flareTexture((g, s) => {
    const grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    grd.addColorStop(0, "rgba(255,255,255,1)");
    grd.addColorStop(0.06, "rgba(255,252,240,1)");
    grd.addColorStop(0.18, "rgba(255,230,190,0.35)");
    grd.addColorStop(0.45, "rgba(255,200,150,0.06)");
    grd.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = grd;
    g.fillRect(0, 0, s, s);
    // diffraction spikes
    g.globalCompositeOperation = "lighter";
    for (let k = 0; k < 6; k++) {
      g.save();
      g.translate(s / 2, s / 2);
      g.rotate((k * Math.PI) / 3 + 0.2);
      const lg = g.createLinearGradient(0, 0, s / 2, 0);
      lg.addColorStop(0, "rgba(255,245,230,0.55)");
      lg.addColorStop(1, "rgba(255,245,230,0)");
      g.fillStyle = lg;
      g.fillRect(0, -1, s / 2, 2);
      g.restore();
    }
  }, 512);
  const ring = flareTexture((g, s) => {
    const grd = g.createRadialGradient(s / 2, s / 2, s * 0.3, s / 2, s / 2, s / 2);
    grd.addColorStop(0, "rgba(0,0,0,0)");
    grd.addColorStop(0.75, "rgba(120,200,255,0.10)");
    grd.addColorStop(0.9, "rgba(255,190,140,0.14)");
    grd.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = grd;
    g.fillRect(0, 0, s, s);
  });
  const ghost = flareTexture((g, s) => {
    g.beginPath();
    for (let k = 0; k < 6; k++) {
      const a = (k * Math.PI) / 3;
      g.lineTo(s / 2 + Math.cos(a) * s * 0.45, s / 2 + Math.sin(a) * s * 0.45);
    }
    g.closePath();
    const grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s * 0.45);
    grd.addColorStop(0, "rgba(150,210,255,0.10)");
    grd.addColorStop(1, "rgba(150,210,255,0.22)");
    g.fillStyle = grd;
    g.fill();
  });
  const f = new Lensflare();
  f.addElement(new LensflareElement(core, 700, 0, new THREE.Color(1.0, 0.97, 0.92)));
  f.addElement(new LensflareElement(ring, 420, 0.0));
  f.addElement(new LensflareElement(ghost, 60, 0.45, new THREE.Color(0.6, 0.8, 1)));
  f.addElement(new LensflareElement(ghost, 110, 0.7, new THREE.Color(1, 0.8, 0.6)));
  f.addElement(new LensflareElement(ghost, 40, 0.9));
  f.addElement(new LensflareElement(ghost, 160, 1.15, new THREE.Color(0.5, 0.9, 0.8)));
  return f;
}

export class Post {
  readonly composer: EffectComposer;
  private camPass: ShaderPass;
  private bloom: UnrealBloomPass;
  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) {
    const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(renderer, rt);
    this.composer.addPass(new RenderPass(scene, camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(512, 512), 0.38, 0.65, 0.92);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
    this.camPass = new ShaderPass(CameraShader);
    this.composer.addPass(this.camPass);
  }
  setSize(w: number, h: number, pixelRatio: number): void {
    this.composer.setPixelRatio(pixelRatio);
    this.composer.setSize(w, h);
    this.camPass.uniforms.resolution.value.set(w * pixelRatio, h * pixelRatio);
  }
  /** Extra bloom, for Sun glare on the cameras. */
  setGlare(g: number): void {
    this.bloom.strength = 0.38 + 1.6 * g;
    this.bloom.threshold = 0.92 - 0.5 * g;
  }
  render(time: number): void {
    this.camPass.uniforms.time.value = time;
    this.composer.render();
  }
}
