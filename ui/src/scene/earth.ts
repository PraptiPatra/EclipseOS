// Earth: day imagery, city lights on the night side, ocean glint, clouds and atmosphere.
// One scene unit = one Earth radius. The Sun is a fixed direction in world space;
// the Earth turns under it.
import * as THREE from "three";

const loader = new THREE.TextureLoader();
function tex(name: string, srgb = true): THREE.Texture {
  const t = loader.load(`${import.meta.env.BASE_URL}textures/${name}`);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

const surfaceVertex = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vPosW;
  void main() {
    vUv = uv;
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vPosW = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const earthFragment = /* glsl */ `
  uniform sampler2D dayMap;
  uniform sampler2D nightMap;
  uniform sampler2D specMap;
  uniform vec3 sunDir;
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vPosW;
  void main() {
    vec3 n = normalize(vNormalW);
    vec3 v = normalize(cameraPosition - vPosW);
    float ndl = dot(n, sunDir);
    float day = smoothstep(-0.12, 0.18, ndl);

    vec3 albedo = texture2D(dayMap, vUv).rgb;
    vec3 lights = texture2D(nightMap, vUv).rgb;
    float ocean = texture2D(specMap, vUv).r;

    vec3 lit = albedo * (0.015 + 1.15 * clamp(ndl, 0.0, 1.0));
    vec3 city = lights * vec3(1.0, 0.78, 0.5) * 2.2 * (1.0 - day);

    vec3 h = normalize(sunDir + v);
    float glint = pow(max(dot(n, h), 0.0), 220.0) * ocean * day * 0.35;

    // warmer light just before the terminator (sunlight through more atmosphere)
    float band = exp(-pow((ndl - 0.06) * 10.0, 2.0)) * step(0.0, ndl);
    lit *= mix(vec3(1.0), vec3(1.25, 0.72, 0.45), band);

    // thin blue limb on the lit side
    // (seen from low orbit almost every point is near the limb, so fade it out up close)
    float fres = pow(1.0 - max(dot(n, v), 0.0), 3.0);
    float far = mix(0.18, 1.0, smoothstep(1.3, 2.6, length(cameraPosition)));
    vec3 limb = vec3(0.28, 0.55, 1.0) * fres * smoothstep(-0.25, 0.6, ndl) * 1.1 * far;

    gl_FragColor = vec4(lit + city + glint + limb, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const cloudFragment = /* glsl */ `
  uniform sampler2D cloudMap;
  uniform vec3 sunDir;
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vPosW;
  void main() {
    vec3 n = normalize(vNormalW);
    float a = texture2D(cloudMap, vUv).a;
    float ndl = dot(n, sunDir);
    float light = 0.02 + 1.2 * clamp(ndl, 0.0, 1.0);
    float band = exp(-pow((ndl - 0.06) * 10.0, 2.0)) * step(0.0, ndl);
    vec3 c = light * mix(vec3(1.0), vec3(1.2, 0.75, 0.5), band);
    gl_FragColor = vec4(c, a * 0.9);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const haloVertex = /* glsl */ `
  varying vec3 vNormalV;
  varying vec3 vNormalW;
  void main() {
    vNormalV = normalize(normalMatrix * normal);
    vNormalW = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const haloFragment = /* glsl */ `
  uniform vec3 sunDir;
  varying vec3 vNormalV;
  varying vec3 vNormalW;
  void main() {
    float i = pow(clamp(0.72 - dot(vNormalV, vec3(0.0, 0.0, 1.0)), 0.0, 1.0), 3.5);
    float sunSide = smoothstep(-0.45, 0.55, dot(vNormalW, sunDir));
    vec3 c = mix(vec3(0.15, 0.35, 1.0), vec3(0.45, 0.7, 1.0), sunSide);
    gl_FragColor = vec4(c, 1.0) * i * (0.15 + 1.6 * sunSide);
  }
`;

export interface Earth {
  root: THREE.Group;       // add this to the scene
  spin: THREE.Group;       // turns with the planet (globe, clouds, ground stations)
  globe: THREE.Mesh;
  clouds: THREE.Mesh;
  setSun(dir: THREE.Vector3): void;
  /** Point on the surface (in `group` coordinates) at a latitude/longitude in degrees. */
  surfacePoint(latDeg: number, lonDeg: number, alt?: number): THREE.Vector3;
}

export function createEarth(): Earth {
  const sunDir = { value: new THREE.Vector3(1, 0, 0) };
  const group = new THREE.Group();

  const globe = new THREE.Mesh(
    new THREE.SphereGeometry(1, 160, 120),
    new THREE.ShaderMaterial({
      uniforms: {
        dayMap: { value: tex("earth_atmos_2048.jpg") },
        nightMap: { value: tex("earth_lights_2048.png") },
        specMap: { value: tex("earth_specular_2048.jpg", false) },
        sunDir,
      },
      vertexShader: surfaceVertex,
      fragmentShader: earthFragment,
    }),
  );
  group.add(globe);

  const clouds = new THREE.Mesh(
    new THREE.SphereGeometry(1.006, 160, 120),
    new THREE.ShaderMaterial({
      uniforms: { cloudMap: { value: tex("earth_clouds_1024.png", false) }, sunDir },
      vertexShader: surfaceVertex,
      fragmentShader: cloudFragment,
      transparent: true,
      depthWrite: false,
    }),
  );
  group.add(clouds);

  const halo = new THREE.Mesh(
    new THREE.SphereGeometry(1.07, 96, 64),
    new THREE.ShaderMaterial({
      uniforms: { sunDir },
      vertexShader: haloVertex,
      fragmentShader: haloFragment,
      side: THREE.BackSide,
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
    }),
  );

  const root = new THREE.Group();
  root.add(group, halo);

  return {
    root,
    spin: group,
    globe,
    clouds,
    setSun(dir) {
      sunDir.value.copy(dir).normalize();
    },
    surfacePoint(lat, lon, alt = 0) {
      // Matches THREE.SphereGeometry's UV layout (u = 0 at longitude -180).
      const phi = ((lon + 180) / 360) * Math.PI * 2;
      const theta = ((90 - lat) / 180) * Math.PI;
      const r = 1 + alt;
      return new THREE.Vector3(-Math.cos(phi) * Math.sin(theta) * r, Math.cos(theta) * r, Math.sin(phi) * Math.sin(theta) * r);
    },
  };
}
