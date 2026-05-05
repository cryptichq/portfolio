import * as THREE from 'three';
import { EffectComposer }  from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass }      from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass }      from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass }      from 'three/addons/postprocessing/OutputPass.js';
import { GLTFLoader }      from 'three/addons/loaders/GLTFLoader.js';

// ─── SHADER: PLASMA ORB ──────────────────────────────────────────────────────
// The glowing nuclear orb skin. Uses FBM noise to animate a "fluid plasma"
// effect and a Fresnel equation to make the edges glow brightest.

const ORB_VERT = /* glsl */`
  varying vec3 vNormal;
  varying vec3 vWorldPos;
  varying vec2 vUv;

  void main() {
    vUv        = uv;
    vNormal    = normalize(normalMatrix * normal);
    vWorldPos  = (modelMatrix * vec4(position, 1.0)).xyz;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const ORB_FRAG = /* glsl */`
  uniform float uTime;
  uniform vec3  uColor;

  varying vec3 vNormal;
  varying vec3 vWorldPos;
  varying vec2 vUv;

  // Value noise
  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }
  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash(i), hash(i + vec2(1,0)), f.x),
      mix(hash(i + vec2(0,1)), hash(i + vec2(1,1)), f.x),
      f.y
    );
  }
  // Fractal Brownian Motion — layered noise for organic turbulence
  float fbm(vec2 p) {
    float v = 0.0, amp = 0.5;
    for (int i = 0; i < 5; i++) {
      v   += amp * noise(p);
      p    = p * 2.1 + vec2(3.7, 1.3);
      amp *= 0.5;
    }
    return v;
  }

  void main() {
    vec3 viewDir = normalize(cameraPosition - vWorldPos);
    float NdV    = max(dot(vNormal, viewDir), 0.0);
    float fresnel = pow(1.0 - NdV, 2.2);

    // Distort UVs for the churning plasma look
    vec2 uv = vUv * 2.8;
    uv.x += sin(uv.y * 5.5 + uTime * 0.38) * 0.09;
    uv.y += cos(uv.x * 4.8 - uTime * 0.28) * 0.09;

    float plasma  = fbm(uv + vec2(uTime * 0.11, -uTime * 0.08));
    plasma       += fbm(uv * 1.7 - vec2(uTime * 0.06, uTime * 0.10)) * 0.45;
    plasma        = clamp(plasma, 0.0, 1.0);

    float pulse   = sin(uTime * 1.7) * 0.13 + 0.87;

    float alpha   = clamp((fresnel * 1.4 + plasma * fresnel * 0.5) * pulse, 0.0, 1.0);
    vec3  col     = uColor * (fresnel * 2.8 + plasma * 0.7) * pulse;

    // Specular hot-spot toward viewer
    col += vec3(0.75, 1.0, 0.65) * pow(NdV, 10.0) * 0.4;

    gl_FragColor  = vec4(col, alpha);
  }
`;

// ─── SHADER: VIGNETTE + CHROMATIC ABERRATION ─────────────────────────────────
// Post-process pass that darkens screen edges and splits RGB channels slightly
// outward — gives it that "old lens" / CRT feel.

const VIGNETTE_FRAG = /* glsl */`
  uniform sampler2D tDiffuse;
  uniform float     uOffset;
  varying vec2      vUv;

  void main() {
    vec2  dir  = vUv - 0.5;
    float dist = length(dir);

    vec2 rUV = vUv + dir * uOffset * dist;
    vec2 bUV = vUv - dir * uOffset * dist;

    float r = texture2D(tDiffuse, rUV).r;
    float g = texture2D(tDiffuse, vUv).g;
    float b = texture2D(tDiffuse, bUV).b;

    float vignette = smoothstep(0.88, 0.35, dist);
    gl_FragColor = vec4(r, g, b, 1.0) * vignette;
  }
`;

const VIGNETTE_VERT = /* glsl */`
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// ─── SHADER: FACING RATIO (radioactive rim on user's orb) ────────────────────
// Sits on top of the GLB's original baked materials as a second additive pass.
// N·V dot product: 0 at edges (perpendicular to camera) → full glow.
//                  1 at the face directly toward camera   → invisible.
// This is the classic "rim / Fresnel" used in VFX to sell volumetric energy.

const FACING_VERT = /* glsl */`
  varying vec3 vNormal;
  varying vec3 vWorldPos;

  void main() {
    vNormal   = normalize(normalMatrix * normal);
    vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FACING_FRAG = /* glsl */`
  uniform float uTime;
  uniform vec3  uColor;
  uniform float uPower;

  varying vec3 vNormal;
  varying vec3 vWorldPos;

  void main() {
    vec3  viewDir = normalize(cameraPosition - vWorldPos);
    float NdotV   = max(dot(normalize(vNormal), viewDir), 0.0);

    // facingAway: 1 at grazing edges, 0 at the face pointing at camera
    float facingAway = 1.0 - NdotV;

    // Sharp radioactive rim
    float rim     = pow(facingAway, uPower);

    // Soft volumetric scatter — radiation leaking across the whole surface
    float scatter = pow(facingAway, uPower * 0.2) * 0.14;

    // Slow breathe — slightly out of phase with the plasma pulse
    float pulse   = sin(uTime * 1.1 + 0.8) * 0.12 + 0.88;

    float intensity = (rim + scatter) * pulse;
    gl_FragColor    = vec4(uColor * intensity, clamp(intensity, 0.0, 1.0));
  }
`;

// ─── SHADER: VOLUMETRIC FOG ──────────────────────────────────────────────────
// Horizontal planes stacked through the chamber.
// Each fragment samples 2D FBM noise at its world-space XZ position,
// using world Y as a seed offset so every layer looks different.
// The vertex shader adds a slow undulating wave so the fog billows.

const FOG_VERT = /* glsl */`
  uniform float uTime;
  varying vec3  vWorldPos;

  void main() {
    vec3 pos = position;
    // Aggressive undulating wave — breaks up the flat plane silhouette
    pos.y += sin(position.x * 0.40 + uTime * 0.22)
           * sin(position.z * 0.35 - uTime * 0.18) * 0.80
           + sin(position.x * 0.85 - uTime * 0.14)
           * cos(position.z * 0.70 + uTime * 0.11) * 0.35;
    vWorldPos   = (modelMatrix * vec4(pos, 1.0)).xyz;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
  }
`;

const FOG_FRAG = /* glsl */`
  uniform float uTime;
  uniform vec3  uColor;
  varying vec3  vWorldPos;

  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }
  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
      mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
      f.y
    );
  }
  float fbm(vec2 p) {
    float v = 0.0, amp = 0.5;
    for (int i = 0; i < 5; i++) {
      v += amp * noise(p);
      p  = p * 2.1 + vec2(3.7, 1.3);
      amp *= 0.5;
    }
    return v;
  }

  void main() {
    vec2 xz = vec2(vWorldPos.x, vWorldPos.z);

    // Radial falloff — tight around core, dark at chamber walls
    float dist   = length(xz) / 6.0;
    float radial = exp(-dist * dist * 1.4);

    // Vertical gradient — even haze through full chamber, fades at extremes only
    float vGrad  = 1.0 - smoothstep(4.0, 12.0, abs(vWorldPos.y));

    // FBM — world Y baked in so each stacked layer samples different noise
    vec2 uv = xz * 0.20 + vec2(uTime * 0.036, -uTime * 0.026) + vWorldPos.y * 0.62;
    float n = fbm(uv);
    n = smoothstep(0.18, 0.72, n); // wider window — more fog visible

    float density = n * radial * vGrad * 0.08;
    gl_FragColor  = vec4(uColor * density, density);
  }
`;

// ─── SCENE SETUP ─────────────────────────────────────────────────────────────

const canvas = document.getElementById('webgl-canvas');
const W = () => window.innerWidth;
const H = () => window.innerHeight;

const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  powerPreference: 'high-performance',
});
renderer.setSize(W(), H());
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.toneMapping        = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.2;
renderer.outputColorSpace   = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x000000, 0.048);

const camera = new THREE.PerspectiveCamera(55, W() / H(), 0.1, 100);
camera.position.set(0, 3, 18);

// ─── POST-PROCESSING ─────────────────────────────────────────────────────────

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));

const bloom = new UnrealBloomPass(
  new THREE.Vector2(W(), H()),
  1.1,  // strength  — pulled back for high-contrast dark scene
  0.45, // radius    — tighter spread
  0.08  // threshold — only bright emissives bloom
);
composer.addPass(bloom);

const vignettePass = new ShaderPass({
  uniforms: {
    tDiffuse: { value: null },
    uOffset:  { value: 0.005 },
  },
  vertexShader:   VIGNETTE_VERT,
  fragmentShader: VIGNETTE_FRAG,
});
composer.addPass(vignettePass);
composer.addPass(new OutputPass());

// ─── LIGHTING ────────────────────────────────────────────────────────────────

scene.add(new THREE.AmbientLight(0x030608, 1));

const coreLight = new THREE.PointLight(0x50FF44, 10, 20);
scene.add(coreLight);

// Multiplier dimmed by ScrollTrigger as the camera flies inside the core.
// Prevents the white-out that happens when bloom + close proximity stack up.
let coreLightMult = 1.0;

const rimLight = new THREE.DirectionalLight(0x2244cc, 0.45);
rimLight.position.set(-10, 6, -8);
scene.add(rimLight);

const topLight = new THREE.DirectionalLight(0xffffff, 0.12);
topLight.position.set(0, 15, 5);
scene.add(topLight);

// ─── CORE ORB ────────────────────────────────────────────────────────────────

// Inner placeholder — hidden once orb.glb loads, kept as fallback
const innerGeo = new THREE.SphereGeometry(1.65, 64, 64);
const innerMat = new THREE.MeshStandardMaterial({
  color:     0x040908,
  metalness: 0.95,
  roughness: 0.12,
  emissive:  new THREE.Color(0x0a2008),
  emissiveIntensity: 0.4,
});
const innerSphere = new THREE.Mesh(innerGeo, innerMat);
scene.add(innerSphere);

// Plasma shell — dimmed to feel like cooler OUTER plasma.
// The user's orb.glb will sit inside this as the hotter inner core.
const plasmaGeo = new THREE.SphereGeometry(2.0, 128, 128);
const plasmaMat = new THREE.ShaderMaterial({
  vertexShader:   ORB_VERT,
  fragmentShader: ORB_FRAG,
  uniforms: {
    uTime:  { value: 0.0 },
    uColor: { value: new THREE.Color(0x22991a) }, // dimmer, cooler green
  },
  transparent: true,
  depthWrite:  false,
  blending:    THREE.AdditiveBlending,
  side:        THREE.DoubleSide,
});
const plasmaOrb = new THREE.Mesh(plasmaGeo, plasmaMat);
scene.add(plasmaOrb);

// Outer soft halo — keeps the scene feeling lit
const haloMat = new THREE.MeshBasicMaterial({
  color:       0x50FF44,
  transparent: true,
  opacity:     0.018, // slightly reduced — cooler outer boundary
  side:        THREE.BackSide,
  depthWrite:  false,
  blending:    THREE.AdditiveBlending,
});
scene.add(new THREE.Mesh(new THREE.SphereGeometry(2.7, 32, 32), haloMat));

// ─── USER MODEL: orb.glb ─────────────────────────────────────────────────────
// Loaded as the HOT INNER CORE sitting inside the cooler plasma shell above.
// Auto-scaled to fit within the plasma shell (radius ~1.8).
// Plays all baked animations on an infinite loop.
// A facing-ratio overlay is added on top of the original baked materials.

// Facing ratio material — shares uTime with the plasma so everything breathes together
const facingMat = new THREE.ShaderMaterial({
  vertexShader:   FACING_VERT,
  fragmentShader: FACING_FRAG,
  uniforms: {
    uTime:  plasmaMat.uniforms.uTime, // shared reference — auto-synced
    uColor: { value: new THREE.Color(0x50FF44) },
    uPower: { value: 2.2 }, // lower = wider glow spread; higher = tighter rim
  },
  transparent: true,
  depthWrite:  false,
  blending:    THREE.AdditiveBlending,
  side:        THREE.FrontSide,
});

let mixer = null; // AnimationMixer, set after load

const loader = new GLTFLoader();
loader.load(
  './orb.glb',
  (gltf) => {
    const model = gltf.scene;

    // Scale model so its longest axis fits within the inner cavity
    const box    = new THREE.Box3().setFromObject(model);
    const size   = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z);
    const scale  = 3.2 / maxDim; // target diameter 3.2 — inside the 4.0 plasma shell
    model.scale.setScalar(scale);

    // Centre it exactly on the origin
    const center = box.getCenter(new THREE.Vector3());
    model.position.sub(center.multiplyScalar(scale));

    // Hide the placeholder dark sphere now the real model is here
    innerSphere.visible = false;

    scene.add(model);

    // Add facing ratio overlay to every mesh in the model.
    // Two-pass: collect first, then add — so traverse never visits
    // the newly created overlays and causes infinite recursion.
    const sourceMeshes = [];
    model.traverse(child => { if (child.isMesh) sourceMeshes.push(child); });
    sourceMeshes.forEach(child => {
      const overlay = new THREE.Mesh(child.geometry, facingMat);
      overlay.renderOrder = 1;
      child.add(overlay);
    });

    // Play every animation track baked into the GLB, looping forever
    if (gltf.animations.length > 0) {
      mixer = new THREE.AnimationMixer(model);
      gltf.animations.forEach(clip => {
        mixer.clipAction(clip).setLoop(THREE.LoopRepeat, Infinity).play();
      });
    }
  },
  undefined,
  (err) => console.error('orb.glb failed to load:', err)
);


// ─── MECHANICAL RINGS ────────────────────────────────────────────────────────

const ringGroup = new THREE.Group();
scene.add(ringGroup);

function makeRing(radius, tube, rx, ry, rz, emissive = 0x50FF44, emissiveIntensity = 0.08) {
  const geo  = new THREE.TorusGeometry(radius, tube, 14, 160);
  const mat  = new THREE.MeshStandardMaterial({
    color:    0x3a4855,
    metalness: 1.0,
    roughness: 0.07,
    emissive:  new THREE.Color(emissive),
    emissiveIntensity,
  });
  const ring = new THREE.Mesh(geo, mat);
  ring.rotation.set(rx, ry, rz);
  ringGroup.add(ring);
  return ring;
}

const rings = [
  makeRing(2.75, 0.055, Math.PI / 2, 0, 0,              0x50FF44, 0.12), // equatorial
  makeRing(2.75, 0.025, 0, 0, Math.PI / 5,              0x88ccff, 0.06), // slight tilt
  makeRing(3.1,  0.035, Math.PI / 3, Math.PI / 6, 0,   0x50FF44, 0.05), // diagonal
  makeRing(3.55, 0.018, 0, 0, 0,                         0x50FF44, 0.03), // outer flat
  makeRing(2.38, 0.075, Math.PI / 2, 0, Math.PI / 4,   0x50FF44, 0.18), // inner thick
];

// Small energy nodes dotted around the equatorial ring
for (let i = 0; i < 8; i++) {
  const angle  = (i / 8) * Math.PI * 2;
  const nodeMat = new THREE.MeshStandardMaterial({
    color:  0x50FF44,
    emissive: new THREE.Color(0x50FF44),
    emissiveIntensity: 1.2,
    metalness: 1,
    roughness: 0.05,
  });
  const node = new THREE.Mesh(new THREE.SphereGeometry(0.055, 8, 8), nodeMat);
  node.position.set(Math.cos(angle) * 2.75, 0, Math.sin(angle) * 2.75);
  ringGroup.add(node);
}

// ─── PARTICLES ───────────────────────────────────────────────────────────────

const PCOUNT   = 2800;
const pPos     = new Float32Array(PCOUNT * 3);
for (let i = 0; i < PCOUNT; i++) {
  // Distribute randomly within a thick spherical shell
  const r     = 3.4 + Math.random() * 6.0;
  const theta = Math.random() * Math.PI * 2;
  const phi   = Math.acos(2 * Math.random() - 1);
  pPos[i * 3]     = r * Math.sin(phi) * Math.cos(theta);
  pPos[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
  pPos[i * 3 + 2] = r * Math.cos(phi);
}
const pGeo = new THREE.BufferGeometry();
pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
const pMat = new THREE.PointsMaterial({
  color:     0x50FF44,
  size:      0.045,
  transparent: true,
  opacity:   0.55,
  blending:  THREE.AdditiveBlending,
  depthWrite: false,
});
const particles = new THREE.Points(pGeo, pMat);
scene.add(particles);

// ─── ENVIRONMENT GRID ────────────────────────────────────────────────────────

const grid = new THREE.GridHelper(40, 50, 0x0a1a0a, 0x060e06);
grid.position.y = -5.6;
scene.add(grid);

// ─── VOLUMETRIC FOG ──────────────────────────────────────────────────────────
// 14 horizontal planes from y = -4.5 to y = 4.5.
// One shared ShaderMaterial — world Y differentiates every layer.
// Additive blending: layers stack without darkening the scene.

const fogMat = new THREE.ShaderMaterial({
  vertexShader:   FOG_VERT,
  fragmentShader: FOG_FRAG,
  uniforms: {
    uTime:  { value: 0.0 },                // own uniform — updated explicitly in animate
    uColor: { value: new THREE.Color(0x50FF44) },
  },
  transparent: true,
  depthWrite:  false,
  blending:    THREE.AdditiveBlending,
  side:        THREE.DoubleSide,
});

const fogGroup = new THREE.Group();
const FOG_LAYERS = 24;
for (let i = 0; i < FOG_LAYERS; i++) {
  const t     = i / (FOG_LAYERS - 1);
  const y     = -5.0 + t * 14.0;
  const size  = 38 + Math.sin(t * Math.PI) * 6;
  const plane = new THREE.Mesh(
    new THREE.PlaneGeometry(size, size, 10, 10), // denser mesh = more wave detail
    fogMat
  );
  // Random tilts on all axes — breaks visible strata, makes it read as volume not planes
  plane.rotation.x = Math.PI / 2 + (Math.random() - 0.5) * 0.55;
  plane.rotation.y = Math.random() * Math.PI * 2;
  plane.rotation.z = (Math.random() - 0.5) * 0.35;
  plane.position.y = y + (Math.random() - 0.5) * 0.8; // slight Y jitter
  fogGroup.add(plane);
}
scene.add(fogGroup);

// ─── NUCLEAR REACTOR BASE ────────────────────────────────────────────────────
// Hub discs top and bottom + 8 thick curved pipes per hub, each with torus
// collars at intervals — matching the containment-chamber reference aesthetic.

const reactorMat = new THREE.MeshStandardMaterial({
  color:    0x0c1820,
  metalness: 0.95,
  roughness: 0.07,
  emissive:  new THREE.Color(0x50FF44),
  emissiveIntensity: 0.05,
});
const reactorGlowMat = new THREE.MeshStandardMaterial({
  color:    0x50FF44,
  emissive:  new THREE.Color(0x50FF44),
  emissiveIntensity: 1.0,
  metalness: 1,
  roughness: 0.05,
});
const pipeMat = new THREE.MeshStandardMaterial({
  color:    0x0e1c28,
  metalness: 0.95,
  roughness: 0.08,
  emissive:  new THREE.Color(0x50FF44),
  emissiveIntensity: 0.04,
});

const PIPE_R = 0.38; // tube radius for main pipes


// Hub disc geometry — used for both top and bottom hubs
const hubDiscGeo  = new THREE.CylinderGeometry(4.4, 4.8, 0.55, 48);
const hubRingGeo  = new THREE.TorusGeometry(4.4, 0.07, 8, 80);
const hubInnerGeo = new THREE.CylinderGeometry(1.9, 1.9, 0.40, 32);

// Bottom hub
const bottomHub = new THREE.Mesh(hubDiscGeo, reactorMat);
bottomHub.position.y = -5.5;
scene.add(bottomHub);
const bottomRing = new THREE.Mesh(hubRingGeo, reactorGlowMat);
bottomRing.rotation.x = Math.PI / 2;
bottomRing.position.y = -5.23;
scene.add(bottomRing);
const bottomInner = new THREE.Mesh(hubInnerGeo, reactorMat);
bottomInner.position.y = -5.4;
scene.add(bottomInner);

// 8 bottom pipes — arc from hub edge outward then sweep back to orb equator
const PIPE_COUNT = 8;
for (let i = 0; i < PIPE_COUNT; i++) {
  const angle = (i / PIPE_COUNT) * Math.PI * 2;
  const c = Math.cos(angle), s = Math.sin(angle);

  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(c * 4.0,  -5.2, s * 4.0),  // hub edge
    new THREE.Vector3(c * 8.5,  -4.2, s * 8.5),  // sweep outward
    new THREE.Vector3(c * 11.0, -1.0, s * 11.0), // max outward reach
    new THREE.Vector3(c * 9.5,   2.5, s * 9.5),  // swinging in
    new THREE.Vector3(c * 8.5,   6.0, s * 8.5),  // rising
    new THREE.Vector3(c * 9.5,  11.0, s * 9.5),  // fade into fog — tip invisible
  ]);

  scene.add(new THREE.Mesh(
    new THREE.TubeGeometry(curve, 48, PIPE_R, 10, false),
    pipeMat
  ));
}


// ─── VERTICAL PILLARS ────────────────────────────────────────────────────────
// Four diagonal columns at 45° — form the "chamber" walls.
// Each pillar has ring collars at intervals for that mechanical Xbox detail.

const pillarMat = new THREE.MeshStandardMaterial({
  color: 0x0e1a24,
  metalness: 0.95,
  roughness: 0.08,
  emissive: new THREE.Color(0x50FF44),
  emissiveIntensity: 0.03,
});
const collarMat = new THREE.MeshStandardMaterial({
  color: 0x50FF44,
  emissive: new THREE.Color(0x50FF44),
  emissiveIntensity: 0.55,
  metalness: 1,
  roughness: 0.06,
});

// Pillars pushed far out — background framing, no longer cage walls
[Math.PI / 4, 3 * Math.PI / 4, 5 * Math.PI / 4, 7 * Math.PI / 4].forEach(angle => {
  const DIST = 9.0;
  const x    = Math.cos(angle) * DIST;
  const z    = Math.sin(angle) * DIST;

  const shaft = new THREE.Mesh(
    new THREE.CylinderGeometry(0.07, 0.11, 10, 10),
    pillarMat
  );
  shaft.position.set(x, -2, z);
  scene.add(shaft);

  [-2, 0, 2].forEach(yOff => {
    const collar = new THREE.Mesh(
      new THREE.TorusGeometry(0.15, 0.026, 8, 32),
      collarMat
    );
    collar.rotation.x = Math.PI / 2;
    collar.position.set(x, yOff, z);
    scene.add(collar);
  });
});


// ─── XBOX ORBITAL BUBBLES ─────────────────────────────────────────────────────
// Four glowing sphere "nodes" orbiting the core — directly inspired by the
// circular selector bubbles in the original Xbox dashboard UI.
// Each has an outer translucent shell, bright inner core, and a small torus ring.

const bubbleGroup = new THREE.Group();

const BUBBLE_DATA = [
  { angle: 0,                height:  1.6, scale: 1.00 },
  { angle: Math.PI * 0.5,   height:  0.5, scale: 0.78 },
  { angle: Math.PI,          height: -0.6, scale: 0.88 },
  { angle: Math.PI * 1.5,   height: -1.6, scale: 0.68 },
];

BUBBLE_DATA.forEach(({ angle, height, scale }, i) => {
  const ORBIT = 4.0;

  const outerMat = new THREE.MeshStandardMaterial({
    color: 0x30bb28,
    transparent: true,
    opacity: 0.09,
    metalness: 0.2,
    roughness: 0.0,
    side: THREE.FrontSide,
    depthWrite: false,
  });
  const outer = new THREE.Mesh(new THREE.SphereGeometry(0.36 * scale, 28, 28), outerMat);

  const inner = new THREE.Mesh(
    new THREE.SphereGeometry(0.20 * scale, 18, 18),
    new THREE.MeshStandardMaterial({
      color: 0xaaffaa,
      emissive: new THREE.Color(0x50FF44),
      emissiveIntensity: 2.2,
      metalness: 0.9,
      roughness: 0.05,
    })
  );
  outer.add(inner);

  // Small equatorial ring — like the "petal" arm of the Xbox logo
  const bRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.40 * scale, 0.014, 8, 48),
    new THREE.MeshStandardMaterial({
      color: 0x50FF44,
      emissive: new THREE.Color(0x50FF44),
      emissiveIntensity: 0.7,
      metalness: 1,
      roughness: 0.08,
    })
  );
  bRing.rotation.x = Math.PI / 3 + i * 0.4;
  outer.add(bRing);

  outer.position.set(
    Math.cos(angle) * ORBIT,
    height,
    Math.sin(angle) * ORBIT
  );
  bubbleGroup.add(outer);
});

scene.add(bubbleGroup);

// ─── SCROLL-DRIVEN CAMERA ────────────────────────────────────────────────────
// GSAP ScrollTrigger maps scroll percentage to a cinematic camera path.
// scrub: 2.5 gives the "hydraulic dampening" feel — camera feels heavy.

gsap.registerPlugin(ScrollTrigger);

// Proxy object that GSAP tweens; we read it every frame
const cam = { px: 0, py: 3, pz: 14, lx: 0, ly: 0, lz: 0 };
const lookVec = new THREE.Vector3();

const scrollTl = gsap.timeline({
  scrollTrigger: {
    trigger: '#scroll-container',
    start:   'top top',
    end:     'bottom bottom',
    scrub:   2.5,
  },
});

// Segment 1 (0–25%): Begin orbiting right, r≈14→12
scrollTl.to(cam, { px: 7,  py: 0.5,  pz: 10,  ease: 'none', duration: 1 });

// Segment 2 (25–50%): Continue orbit, pulling closer r≈12→9
scrollTl.to(cam, { px: 9,  py: 0,    pz: 2,   ease: 'none', duration: 1 });

// Segment 3 (50–75%): Sweep behind, tightening further r≈9→6
scrollTl.to(cam, { px: 5,  py: -0.5, pz: -3,  ease: 'none', duration: 1 });

// Segment 4 (75–100%): Fly directly into the core
scrollTl.to(cam, { px: 0,  py: 0,    pz: 1.6, ease: 'none', duration: 1 });

// ─── SECTION VISIBILITY ──────────────────────────────────────────────────────

const sHero          = document.getElementById('section-hero');
const sWork          = document.getElementById('section-work');
const sBio           = document.getElementById('section-bio');
const sContact       = document.getElementById('section-contact');
const contactTerminal = document.getElementById('contact-terminal');
let contactAnimated = false;

ScrollTrigger.create({
  trigger: '#scroll-container',
  start:   'top top',
  end:     'bottom bottom',
  onUpdate: ({ progress: p }) => {
    // Hero: full 0–0.18, fade out 0.18–0.26
    const hero    = p < 0.18 ? 1 : Math.max(0, 1 - (p - 0.18) / 0.08);

    // Work: fade in 0.22–0.30, full 0.30–0.44, fade out 0.44–0.52
    const workIn  = p < 0.22 ? 0 : Math.min(1, (p - 0.22) / 0.08);
    const workOut = p < 0.44 ? 1 : Math.max(0, 1 - (p - 0.44) / 0.08);
    const work    = Math.min(workIn, workOut);

    // Bio: fade in 0.50–0.58, full 0.58–0.68, fade out 0.68–0.74
    const bioIn   = p < 0.50 ? 0 : Math.min(1, (p - 0.50) / 0.08);
    const bioOut  = p < 0.68 ? 1 : Math.max(0, 1 - (p - 0.68) / 0.06);
    const bio     = Math.min(bioIn, bioOut);

    // Contact: fade in 0.74–0.82
    const contact = p < 0.74 ? 0 : Math.min(1, (p - 0.74) / 0.08);

    sHero.style.opacity    = hero;
    sWork.style.opacity    = work;
    sBio.style.opacity     = bio;
    sContact.style.opacity = contact;

    sHero.style.pointerEvents    = hero    > 0.05 ? 'auto' : 'none';
    sWork.style.pointerEvents    = work    > 0.05 ? 'auto' : 'none';
    sBio.style.pointerEvents     = bio     > 0.05 ? 'auto' : 'none';
    sContact.style.pointerEvents = contact > 0.05 ? 'auto' : 'none';

    // Trigger contact terminal line-in animation once contact becomes visible
    if (contact > 0.3 && !contactAnimated) {
      contactAnimated = true;
      contactTerminal.classList.add('active');
    }

    // Orb brightness — smooth progression: full in hero/work, dims through bio,
    // very dim inside the contact fly-in. Keeps content readable without killing atmosphere.
    const bioFade      = p < 0.44 ? 0 : p > 0.74 ? 1 : (p - 0.44) / 0.30;
    const interiorFade = p < 0.74 ? 0 : (p - 0.74) / 0.26;
    coreLightMult = THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(1.0, 0.48, bioFade),
      0.22, interiorFade
    );
    bloom.strength = THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(1.1, 0.62, bioFade),
      0.35, interiorFade
    );
  },
});

// ─── BOOT SEQUENCE ───────────────────────────────────────────────────────────

const bootScreen = document.getElementById('boot-screen');
const kernelLog  = document.getElementById('kernel-log');
const bootBar    = document.getElementById('boot-bar');
const bootStatus = document.getElementById('boot-status');

const BOOT_LINES = [
  'CRYPTIC OS  v2.6.0  —  BIO-DIGITAL KERNEL BOOT',
  '---------------------------------------------------',
  'Mounting core plasma containment field...... [OK]',
  'Initializing neural mesh renderer........... [OK]',
  'Loading PBR material shaders................ [OK]',
  'Calibrating haptic feedback array........... [OK]',
  'Spinning up bloom post-processor............ [OK]',
  'Establishing camera rig — Cam_Portfolio...... [OK]',
  'Establishing camera rig — Cam_Bio............ [OK]',
  'Establishing camera rig — Cam_Contact........ [OK]',
  'Mounting holographic UI layer............... [OK]',
  'Syncing temporal vertex buffers............. [OK]',
  'Core plasma pressure nominal: 7,342 K....... [OK]',
  '---------------------------------------------------',
  'ALL SYSTEMS NOMINAL.',
  'INITIATING DISPLAY SEQUENCE...',
];

function runBoot() {
  // Lock scroll during boot
  document.body.style.overflow = 'hidden';

  let idx = 0;
  const total = BOOT_LINES.length;

  (function nextLine() {
    if (idx >= total) {
      bootStatus.textContent = 'SYSTEM READY';
      setTimeout(endBoot, 500);
      return;
    }

    const line = document.createElement('div');
    line.className   = 'kernel-line';
    line.textContent = BOOT_LINES[idx];
    kernelLog.appendChild(line);
    kernelLog.scrollTop = kernelLog.scrollHeight;

    idx++;
    bootBar.style.width  = ((idx / total) * 100) + '%';
    bootStatus.textContent = Math.floor((idx / total) * 100) + '% INITIALIZED';

    // Irregular timing for authentic feel
    const delay = idx <= 2 ? 350 : 60 + Math.random() * 100;
    setTimeout(nextLine, delay);
  })();
}

function endBoot() {
  bootScreen.style.transition = 'opacity 1.4s ease';
  bootScreen.style.opacity    = '0';
  setTimeout(() => {
    bootScreen.style.display = 'none';
    document.body.style.overflow = '';
    // Hero is visible from scroll position 0 via ScrollTrigger,
    // but force opacity for first paint
    sHero.style.opacity      = '1';
    sHero.style.pointerEvents = 'auto';
  }, 1500);
}

// ─── ANIMATE ─────────────────────────────────────────────────────────────────

const clock   = new THREE.Clock();
let prevTime  = 0; // used to compute delta without interfering with getElapsedTime

function animate() {
  requestAnimationFrame(animate);

  const t     = clock.getElapsedTime();
  const delta = t - prevTime;
  prevTime    = t;

  // Advance animation mixer for orb.glb (no-op until model loads)
  if (mixer) mixer.update(delta);

  // Update shader times
  plasmaMat.uniforms.uTime.value = t;
  fogMat.uniforms.uTime.value    = t;

  // Core light pulses — scaled down by scroll when camera enters the interior
  coreLight.intensity = (7 + Math.sin(t * 2.0) * 2.5) * coreLightMult;

  // Each ring spins on a different axis and speed for mechanical complexity
  rings[0].rotation.y +=  0.0045;
  rings[1].rotation.y -=  0.0030;
  rings[1].rotation.z +=  0.0010;
  rings[2].rotation.x +=  0.0022;
  rings[2].rotation.y +=  0.0012;
  rings[3].rotation.y -=  0.0012;
  rings[3].rotation.z +=  0.0018;
  rings[4].rotation.y +=  0.0055;

  // Plasma orb has a slow wobble to feel alive
  plasmaOrb.rotation.y +=  0.0022;
  plasmaOrb.rotation.x  = Math.sin(t * 0.28) * 0.06;

  // Particle cloud drifts lazily
  particles.rotation.y +=  0.00040;
  particles.rotation.x  = Math.sin(t * 0.09) * 0.018;

  // Fog group drifts — stirs the gas like convection currents
  fogGroup.rotation.y += 0.00022;

  // Xbox bubbles orbit the core slowly
  bubbleGroup.rotation.y += 0.0018;
  // Each bubble bobs up/down independently — gives them life
  bubbleGroup.children.forEach((b, i) => {
    b.position.y += Math.sin(t * 0.75 + i * 1.6) * 0.0009;
  });

  // Apply GSAP camera state (set by ScrollTrigger)
  camera.position.set(cam.px, cam.py, cam.pz);
  lookVec.set(cam.lx, cam.ly, cam.lz);
  camera.lookAt(lookVec);

  composer.render();
}

// ─── RESIZE ──────────────────────────────────────────────────────────────────

window.addEventListener('resize', () => {
  camera.aspect = W() / H();
  camera.updateProjectionMatrix();
  renderer.setSize(W(), H());
  composer.setSize(W(), H());
  bloom.setSize(W(), H());
});

// ─── VIDEO LIGHTBOX ──────────────────────────────────────────────────────────

const lightbox      = document.getElementById('video-lightbox');
const lightboxVideo = document.getElementById('lightbox-video');
const lightboxTitle = document.getElementById('lightbox-title');
const lightboxClose = document.getElementById('lightbox-close');

function openLightbox(src, title) {
  lightboxVideo.src = src;
  lightboxTitle.textContent = title;
  lightbox.classList.add('open');
  lightboxVideo.play();
}

function closeLightbox() {
  lightbox.classList.remove('open');
  lightboxVideo.pause();
  lightboxVideo.removeAttribute('src');
  lightboxVideo.load();
}

lightboxClose.addEventListener('click', closeLightbox);
lightbox.querySelector('.lightbox-backdrop').addEventListener('click', closeLightbox);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeLightbox(); });

document.querySelectorAll('.work-btn[data-video]').forEach(btn => {
  btn.addEventListener('click', e => {
    e.preventDefault();
    openLightbox(btn.dataset.video, btn.dataset.title);
  });
});

document.getElementById('reel-btn').addEventListener('click', e => {
  e.preventDefault();
  openLightbox('Demoreel.mp4', 'JAKOB STANDEN — DEMO REEL 2026');
});

// ─── HERO CRYSTALS → scroll to work section ──────────────────────────────────
// Work section is active at ~25–50% of total scroll (700vh container).
// Targeting 28% lands squarely in the middle of its active range.
document.querySelectorAll('[data-scroll-work]').forEach(crystal => {
  crystal.addEventListener('click', () => {
    window.scrollTo({
      top: window.innerHeight * 7 * 0.28,
      behavior: 'smooth',
    });
  });
});

// ─── WORK DETAIL OVERLAY ─────────────────────────────────────────────────────

const workOverlay = document.getElementById('work-overlay');
const woVideo     = document.getElementById('wo-video');
const woTitleEl   = document.getElementById('wo-title');
const woTypeEl    = document.getElementById('wo-type');
const woIndexEl   = document.getElementById('wo-index');
const woNoPreview = document.getElementById('wo-no-preview');
let woLeaveTimer  = null;

function openWorkOverlay(item) {
  clearTimeout(woLeaveTimer);
  woTitleEl.textContent = item.querySelector('.work-title')?.textContent || '';
  woTypeEl.textContent  = item.querySelector('.work-type')?.textContent  || '';
  woIndexEl.textContent = item.querySelector('.work-index')?.textContent || '';

  const thumbVid = item.querySelector('.work-thumb-video');
  if (thumbVid && thumbVid.getAttribute('src')) {
    woVideo.src = thumbVid.getAttribute('src');
    woVideo.style.display = 'block';
    woNoPreview.style.display = 'none';
    woVideo.play().catch(() => {});
  } else {
    woVideo.removeAttribute('src');
    woVideo.style.display = 'none';
    woNoPreview.style.display = 'flex';
  }

  workOverlay.classList.add('open');
}

function closeWorkOverlay() {
  workOverlay.classList.remove('open');
  woVideo.pause();
}

document.querySelectorAll('.work-item').forEach(item => {
  item.addEventListener('mouseenter', () => openWorkOverlay(item));
  item.addEventListener('mouseleave', () => {
    woLeaveTimer = setTimeout(closeWorkOverlay, 80);
  });
});

// ─── GO ──────────────────────────────────────────────────────────────────────

runBoot();
animate();
