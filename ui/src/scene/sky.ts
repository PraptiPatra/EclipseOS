// The sky: NASA SVS Deep Star Maps 2020 (equirectangular, equatorial coordinates, RA increasing to
// the left, RA 0h at the centre). Because the scene frame is Earth-centred inertial, every star and
// the Milky Way sit where they really are relative to the Earth and the Sun.
import * as THREE from "three";

export function createSky(): THREE.Mesh {
  const t = new THREE.TextureLoader().load(`${import.meta.env.BASE_URL}textures/stars_8k.jpg`);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  t.generateMipmaps = true;
  const mat = new THREE.ShaderMaterial({
    uniforms: { map: { value: t }, intensity: { value: 0.42 } },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = position;
        vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position = p.xyww;   // at the far plane
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D map;
      uniform float intensity;
      varying vec3 vDir;
      const float PI = 3.14159265359;
      void main() {
        vec3 d = normalize(vDir);
        // scene -> ECI: (x, -z, y)
        float ra = atan(-d.z, d.x);
        float dec = asin(clamp(d.y, -1.0, 1.0));
        vec2 uv = vec2(fract(0.5 - ra / (2.0 * PI)), 0.5 + dec / PI);
        vec3 c = texture2D(map, uv).rgb * intensity;
        gl_FragColor = vec4(c, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    side: THREE.BackSide,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(400, 96, 64), mat);
  mesh.renderOrder = -10;
  mesh.frustumCulled = false;
  mesh.onBeforeRender = (_r, _s, camera) => mesh.position.copy(camera.position);
  return mesh;
}
