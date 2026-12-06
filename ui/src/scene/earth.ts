// Earth: NASA Blue Marble (day), VIIRS Black Marble (night), terrain relief, sun glint on real
// water, cloud layer with cloud shadows, and a ray-marched atmosphere (Rayleigh + Mie single
// scattering) that gives the blue limb, the twilight band and orange sunsets.
// One scene unit = one Earth radius.
import * as THREE from "three";

const loader = new THREE.TextureLoader();
function tex(name: string, srgb = true, onLoad?: () => void): THREE.Texture {
  const t = loader.load(`${import.meta.env.BASE_URL}textures/${name}`, onLoad);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 16;
  return t;
}

const surfaceVertex = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vNormalO;
  varying vec3 vPosW;
  void main() {
    vUv = uv;
    vNormalO = normalize(normal);
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vPosW = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const earthFragment = /* glsl */ `
  uniform sampler2D dayMap;
  uniform sampler2D nightMap;
  uniform sampler2D waterMap;
  uniform sampler2D normalMap;
  uniform sampler2D cloudMap;
  uniform vec3 sunDir;        // world
  uniform float cloudOffset;  // cloud layer drift, in u
  uniform float exposure;
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vNormalO;
  varying vec3 vPosW;

  void main() {
    vec3 nW = normalize(vNormalW);
    // tangent frame on the sphere: east and north, in world space
    vec3 eastW = normalize(cross(vec3(0.0, 1.0, 0.0), nW) + vec3(1e-6, 0.0, 0.0));
    vec3 northW = cross(nW, eastW);
    vec3 tn = texture2D(normalMap, vUv).xyz * 2.0 - 1.0;
    vec3 n = normalize(nW + (eastW * tn.x + northW * tn.y) * 0.35);

    vec3 v = normalize(cameraPosition - vPosW);
    float ndl = dot(n, sunDir);
    float ndlGeo = dot(nW, sunDir);
    float day = smoothstep(-0.08, 0.12, ndlGeo);

    vec3 albedo = texture2D(dayMap, vUv).rgb;
    albedo = pow(albedo, vec3(0.92)) * 1.25;           // Blue Marble NG is a little dark
    float water = texture2D(waterMap, vUv).r;

    // cloud shadow: look up the cloud layer towards the Sun
    vec2 sunTan = vec2(dot(sunDir, eastW), dot(sunDir, northW));
    float cs = texture2D(cloudMap, vUv + vec2(cloudOffset, 0.0) + sunTan * vec2(0.0018, 0.0036)).a;
    float shadow = 1.0 - 0.55 * cs * day;

    vec3 lit = albedo * max(ndl, 0.0) * shadow;
    // water: darker, slightly blue, with a sun glint (Blinn-Phong lobe + Schlick Fresnel)
    vec3 h = normalize(sunDir + v);
    float fres = 0.02 + 0.98 * pow(1.0 - max(dot(nW, v), 0.0), 5.0);
    float glint = pow(max(dot(nW, h), 0.0), 380.0) * 2.4 + pow(max(dot(nW, h), 0.0), 40.0) * 0.06;
    lit = mix(lit, lit * vec3(0.55, 0.75, 1.0), water * 0.6);
    vec3 spec = vec3(1.0, 0.93, 0.82) * glint * water * day * shadow * (0.4 + fres);

    // night: VIIRS Black Marble, city lights brought out, moonlit ground kept faint
    vec3 night = texture2D(nightMap, vUv).rgb;
    float lum = dot(night, vec3(0.299, 0.587, 0.114));
    vec3 city = night * smoothstep(0.18, 0.6, lum) * vec3(1.6, 1.2, 0.8) * 3.0;
    vec3 moon = night * 0.12;
    vec3 dark = (city + moon) * (1.0 - day);

    gl_FragColor = vec4((lit + spec) * exposure + dark, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const cloudFragment = /* glsl */ `
  uniform sampler2D cloudMap;
  uniform vec3 sunDir;
  uniform float cloudOffset;
  uniform float exposure;
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vNormalO;
  varying vec3 vPosW;
  void main() {
    vec3 n = normalize(vNormalW);
    float a = texture2D(cloudMap, vUv + vec2(cloudOffset, 0.0)).a;
    a = smoothstep(0.08, 0.9, a);
    float ndl = dot(n, sunDir);
    vec3 v = normalize(cameraPosition - vPosW);
    // bright on the day side, a little forward scattering near the limb, warm at the terminator
    float light = clamp(ndl * 1.1 + 0.05, 0.0, 1.0);
    float rim = pow(1.0 - max(dot(n, v), 0.0), 2.0);
    float band = exp(-pow((ndl - 0.05) * 9.0, 2.0)) * step(-0.02, ndl);
    vec3 c = vec3(0.86) * light * exposure * (1.0 + rim * 0.3);
    c *= mix(vec3(1.0), vec3(1.25, 0.7, 0.45), band);
    gl_FragColor = vec4(c, a * (0.25 + 0.75 * smoothstep(-0.25, 0.1, ndl)));
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

// Single-scattering atmosphere, after Nishita et al. (1993) and the widely used real-time
// formulation by O'Neil / glsl-atmosphere. Units: Earth radii.
const atmoVertex = /* glsl */ `
  varying vec3 vPosW;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vPosW = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const atmoFragment = /* glsl */ `
  uniform vec3 sunDir;
  uniform float sunIntensity;
  varying vec3 vPosW;
  const float RP = 1.0;
  const float RA = 1.0195;              // ~125 km of atmosphere
  const vec3 BR = vec3(35.0, 82.6, 142.7); // Rayleigh scattering per Earth radius (5.5e-6, 13e-6, 22.4e-6 /m)
  const float BM = 134.0;               // Mie scattering per Earth radius (21e-6 /m)
  const float HR = 0.00126;             // Rayleigh scale height (8 km)
  const float HM = 0.000188;            // Mie scale height (1.2 km)
  const float G = 0.76;
  const int PRIMARY = 16;
  const int LIGHT = 6;

  vec2 sphere(vec3 o, vec3 d, float r) {
    float b = dot(o, d);
    float c = dot(o, o) - r * r;
    float h = b * b - c;
    if (h < 0.0) return vec2(1e5, -1e5);
    h = sqrt(h);
    return vec2(-b - h, -b + h);
  }

  void main() {
    vec3 o = cameraPosition;
    vec3 d = normalize(vPosW - o);
    vec2 ta = sphere(o, d, RA);
    if (ta.x > ta.y) discard;
    vec2 tp = sphere(o, d, RP);
    float t0 = max(ta.x, 0.0);
    float t1 = ta.y;
    if (tp.x > 0.0 && tp.x < t1) t1 = tp.x;  // stop at the ground
    float ds = (t1 - t0) / float(PRIMARY);

    float mu = dot(d, sunDir);
    float pr = 3.0 / (16.0 * 3.14159265) * (1.0 + mu * mu);
    float gg = G * G;
    float pm = 3.0 / (8.0 * 3.14159265) * ((1.0 - gg) * (1.0 + mu * mu)) / ((2.0 + gg) * pow(1.0 + gg - 2.0 * G * mu, 1.5));

    vec3 sumR = vec3(0.0), sumM = vec3(0.0);
    float odR = 0.0, odM = 0.0;
    for (int i = 0; i < PRIMARY; i++) {
      vec3 p = o + d * (t0 + (float(i) + 0.5) * ds);
      float hgt = length(p) - RP;
      float dr = exp(-hgt / HR) * ds;
      float dm = exp(-hgt / HM) * ds;
      odR += dr;
      odM += dm;
      // light path to the Sun
      vec2 tl = sphere(p, sunDir, RA);
      vec2 tg = sphere(p, sunDir, RP);
      if (tg.x > 0.0) continue;            // in Earth's shadow
      float dl = tl.y / float(LIGHT);
      float lR = 0.0, lM = 0.0;
      for (int j = 0; j < LIGHT; j++) {
        vec3 q = p + sunDir * ((float(j) + 0.5) * dl);
        float hq = length(q) - RP;
        lR += exp(-hq / HR) * dl;
        lM += exp(-hq / HM) * dl;
      }
      vec3 tau = BR * (odR + lR) + BM * 1.1 * (odM + lM);
      vec3 att = exp(-tau);
      sumR += dr * att;
      sumM += dm * att;
    }
    vec3 col = sunIntensity * (pr * BR * sumR + pm * BM * 0.5 * sumM);
    gl_FragColor = vec4(col, 1.0);   // additive
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export interface Earth {
  root: THREE.Group;   // add to the scene
  spin: THREE.Group;   // Earth-fixed frame: rotate by GMST
  setSun(dir: THREE.Vector3): void;
  setCloudDrift(u: number): void;
  ready: Promise<void>;
}

export function createEarth(): Earth {
  const sunDir = { value: new THREE.Vector3(1, 0, 0) };
  const cloudOffset = { value: 0 };
  const exposure = { value: 1.0 };
  const spin = new THREE.Group();
  let resolveReady!: () => void;
  const ready = new Promise<void>((r) => (resolveReady = r));
  let pending = 4;
  const done = () => { if (--pending === 0) resolveReady(); };

  const cloudMap = tex("earth_clouds_1024.png", false, done);
  cloudMap.wrapS = THREE.RepeatWrapping;
  const globe = new THREE.Mesh(
    new THREE.SphereGeometry(1, 256, 192),
    new THREE.ShaderMaterial({
      uniforms: {
        dayMap: { value: tex("earth_day_8k.jpg", true, done) },
        nightMap: { value: tex("earth_night_8k.jpg", true, done) },
        waterMap: { value: tex("earth_water_4k.png", false, done) },
        normalMap: { value: tex("earth_normal_2048.jpg", false) },
        cloudMap: { value: cloudMap },
        sunDir, cloudOffset, exposure,
      },
      vertexShader: surfaceVertex,
      fragmentShader: earthFragment,
    }),
  );
  globe.name = "earth";
  spin.add(globe);

  const clouds = new THREE.Mesh(
    new THREE.SphereGeometry(1.0045, 192, 144),
    new THREE.ShaderMaterial({
      uniforms: { cloudMap: { value: cloudMap }, sunDir, cloudOffset, exposure },
      vertexShader: surfaceVertex,
      fragmentShader: cloudFragment,
      transparent: true,
      depthWrite: false,
    }),
  );
  spin.add(clouds);

  const atmosphere = new THREE.Mesh(
    new THREE.SphereGeometry(1.0195, 128, 96),
    new THREE.ShaderMaterial({
      uniforms: { sunDir, sunIntensity: { value: 9.0 } },
      vertexShader: atmoVertex,
      fragmentShader: atmoFragment,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  atmosphere.renderOrder = 2;

  const root = new THREE.Group();
  root.add(spin, atmosphere);
  return {
    root,
    spin,
    ready,
    setSun(dir) { sunDir.value.copy(dir).normalize(); },
    setCloudDrift(u) { cloudOffset.value = u; },
  };
}
