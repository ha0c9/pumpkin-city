// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright (c) 2026 ha0c9

// Small whirlwinds that now and then spin up on the sea (misty spouts that stir the water) or on open
// land (dust devils with leaves), drift with a meander for a while and die out. Fully procedural: each
// one is a twisting translucent funnel plus spiralling particles, all positioned in the vertex shader.
import { QUALITY } from '../config/world.config.js';
import { mulberry32, smoothstep, lerp } from '../core/Utils.js';
import { LAYER_DETAIL } from './Water.js';

const THREE = window.THREE;
const MAX_ACTIVE = 4;

// Shared by funnel and particles so both twist the same way. t: 0 at the base, 1 at the top.
const SHAPE_GLSL = /* glsl */`
uniform float uTime, uH, uR0, uR1, uSpin, uWob, uLean;
uniform vec2 uLeanDir;
float radiusAt(float t) { return mix(uR0, uR1, pow(t, 1.5)); }
vec2 sway(float t) {
  vec2 w = vec2(sin(uTime * 0.9 + t * 3.1), cos(uTime * 0.7 + t * 2.3)) * uWob * t;
  return w + uLeanDir * uLean * t * t;
}
`;

const FUNNEL_VS = /* glsl */`
${SHAPE_GLSL}
varying float vT;
varying float vA;
varying float vRim;
#include <fog_pars_vertex>
void main() {
  float t = position.y + 0.5;
  float a = atan(position.z, position.x);
  float r = radiusAt(t);
  vec3 p = vec3(cos(a) * r, t * uH, sin(a) * r);
  p.xz += sway(t);
  vT = t;
  vA = a;
  vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
  vec3 n = normalize(normalMatrix * vec3(cos(a), 0.0, sin(a)));
  vRim = 1.0 - abs(dot(n, normalize(-mvPosition.xyz)));
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;

const FUNNEL_FS = /* glsl */`
uniform float uTime, uSpin, uAlpha;
uniform vec3 uColor;
varying float vT;
varying float vA;
varying float vRim;
#include <common>
#include <fog_pars_fragment>
void main() {
  // Whole-number multiples of the angle keep the streaks seamless around the funnel.
  float s1 = sin(vA * 5.0 - uTime * uSpin + vT * 9.0 + sin(vT * 5.0 - uTime * 1.3) * 1.5);
  float s2 = sin(vA * 9.0 - uTime * uSpin * 1.4 + vT * 15.0);
  float streak = smoothstep(-0.2, 1.0, s1 * 0.6 + s2 * 0.4);
  float a = (0.25 + 0.75 * streak) * mix(0.3, 1.0, vRim);
  a *= smoothstep(0.0, 0.05, vT) * (1.0 - smoothstep(0.6, 1.0, vT)) * uAlpha;
  gl_FragColor = vec4(uColor, a);
  #include <tonemapping_fragment>
  #include <encodings_fragment>
  #include <fog_fragment>
}
`;

const PARTS_VS = /* glsl */`
${SHAPE_GLSL}
attribute vec2 aExtra; // speed jitter, kind: 0 column puff, 1 skirt puff at the base, 2 debris
uniform float uScale, uSize, uAlpha;
varying float vAlpha;
varying float vKind;
#include <fog_pars_vertex>
void main() {
  float h = position.x, ph = position.y * 6.2831853, jit = position.z, sp = aExtra.x, kind = aExtra.y;
  vec3 p;
  float alpha, size;
  if (kind < 0.5) {
    float t = fract(h + uTime * 0.16 * sp);
    float r = radiusAt(t) * (0.55 + 0.6 * jit);
    float a = ph + uTime * uSpin * (1.6 - 0.8 * t) * sp;
    p = vec3(cos(a) * r, t * uH, sin(a) * r);
    p.xz += sway(t);
    alpha = smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.5, 1.0, t)) * 0.55;
    size = uSize * (0.6 + 1.4 * t);
  } else if (kind < 1.5) {
    float u = fract(h + uTime * 0.3 * sp);
    float r = uR0 * (1.0 + u * 2.6) * (0.6 + 0.8 * jit);
    float a = ph + uTime * uSpin * 0.5 + u * 2.5;
    p = vec3(cos(a) * r, (0.2 + u * (0.6 + jit)) * uH * 0.14, sin(a) * r);
    alpha = smoothstep(0.0, 0.15, u) * (1.0 - u) * (1.0 - u) * 0.6;
    size = uSize * (1.0 + 2.2 * u);
  } else {
    float t = fract(h + uTime * 0.22 * sp);
    float r = radiusAt(t) * (0.9 + 0.5 * jit) + 0.4;
    float a = ph + uTime * uSpin * 1.2 * sp;
    p = vec3(cos(a) * r, t * uH * 0.8, sin(a) * r);
    p.xz += sway(t * 0.8);
    alpha = smoothstep(0.0, 0.05, t) * (1.0 - t);
    size = uSize * 0.22;
  }
  vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
  gl_PointSize = min(size * uScale / max(-mvPosition.z, 0.5), 160.0);
  vAlpha = alpha * uAlpha;
  vKind = kind;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;

const PARTS_FS = /* glsl */`
uniform vec3 uColor, uDebris;
varying float vAlpha;
varying float vKind;
#include <common>
#include <fog_pars_fragment>
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  if (d > 1.0 || vAlpha <= 0.002) discard;
  if (vKind > 1.5) gl_FragColor = vec4(uDebris, vAlpha * (1.0 - smoothstep(0.6, 1.0, d)));
  else gl_FragColor = vec4(uColor, vAlpha * 0.4 * (1.0 - smoothstep(0.15, 1.0, d)));
  #include <tonemapping_fragment>
  #include <encodings_fragment>
  #include <fog_fragment>
}
`;

const linear = (hex) => new THREE.Color(hex).convertSRGBToLinear();
const LOOKS = {
  sea: { color: linear(0xeef4f8), debris: linear(0xffffff), funnel: 0.7, puffs: 1.45, size: 2.9, name: '海上旋风', nameEn: 'Waterspout' },
  dust: { color: linear(0xb08b5c), debris: linear(0x4f4a24), funnel: 0.72, puffs: 1.9, size: 2.6, name: '尘卷风', nameEn: 'Dust devil' },
  sand: { color: linear(0xcfb88a), debris: linear(0x7a6644), funnel: 0.7, puffs: 1.9, size: 2.5, name: '尘卷风', nameEn: 'Dust devil' },
};

export class Whirlwinds {
  constructor(ctx, { terrain, water, trees }) {
    this.ctx = ctx;
    this.terrain = terrain;
    this.trees = trees;
    this.water = water;
    this.rng = mulberry32(4242);
    this.enabled = true;
    // The first one shows up soon after the page opens.
    this.timer = 3 + this.rng() * 3;
    this.group = new THREE.Group();
    this.group.name = 'whirlwinds';
    ctx.scene.add(this.group);
    this._light = new THREE.Color();
    this._sun = new THREE.Color();
    this._v = new THREE.Vector3();
    this.slots = [];
    for (let i = 0; i < MAX_ACTIVE; i++) this.slots.push(this._slot());
  }

  /** Floating name tags that follow each whirlwind, so they are easy to spot. */
  attachLabels(interaction) {
    for (const s of this.slots) s.label = interaction.movingLabel('旋风', 'Whirlwind');
  }

  get active() { return this.slots.filter((s) => s.live); }

  _particles(n) {
    const pos = new Float32Array(n * 3), extra = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      pos[i * 3] = this.rng(); pos[i * 3 + 1] = this.rng(); pos[i * 3 + 2] = this.rng();
      const r = this.rng();
      extra[i * 2] = 0.75 + this.rng() * 0.5;
      extra[i * 2 + 1] = r < 0.6 ? 0 : r < 0.88 ? 1 : 2;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aExtra', new THREE.BufferAttribute(extra, 2));
    return g;
  }

  _slot() {
    const shape = {
      uTime: { value: 0 }, uH: { value: 20 }, uR0: { value: 1 }, uR1: { value: 5 }, uSpin: { value: 3 },
      uWob: { value: 2 }, uLean: { value: 3 }, uLeanDir: { value: new THREE.Vector2(1, 0) },
      uColor: { value: new THREE.Color() },
    };
    const fog = () => THREE.UniformsUtils.clone(THREE.UniformsLib.fog);
    const funnelMat = new THREE.ShaderMaterial({
      uniforms: Object.assign(fog(), shape, { uAlpha: { value: 0 } }),
      vertexShader: FUNNEL_VS, fragmentShader: FUNNEL_FS,
      transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: true,
    });
    const partsMat = new THREE.ShaderMaterial({
      uniforms: Object.assign(fog(), shape, { uAlpha: { value: 0 }, uScale: { value: 500 }, uSize: { value: 2 }, uDebris: { value: new THREE.Color() } }),
      vertexShader: PARTS_VS, fragmentShader: PARTS_FS,
      transparent: true, depthWrite: false, fog: true,
    });
    const funnel = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 40, 28, true), funnelMat);
    // Particle sizes are in screen pixels for the main view, so they stay out of the smaller water passes.
    const parts = new THREE.Points(this._particles(QUALITY.whirlwindParticles || 600), partsMat);
    parts.layers.set(LAYER_DETAIL);
    // Vertices are placed in the shader: one bounding sphere, resized per spawn, encloses the column.
    const sphere = new THREE.Sphere();
    funnel.geometry.boundingSphere = sphere;
    parts.geometry.boundingSphere = sphere;
    // Drawn after the (transparent, renderOrder 1) water, which would otherwise paint over them.
    funnel.renderOrder = 2;
    parts.renderOrder = 3;
    const root = new THREE.Group();
    root.add(funnel, parts);
    root.visible = false;
    this.group.add(root);
    return { root, funnel, parts, sphere, u: shape, funnelU: funnelMat.uniforms, partsU: partsMat.uniforms, live: false };
  }

  /** Spin one up at (x, z). kind: 'sea' | 'land' (default from the ground there). Returns the slot or null. */
  spawn(x, z, kind) {
    const slot = this.slots.find((s) => !s.live);
    if (!slot) return null;
    const rng = this.rng;
    const h = this.terrain.heightAt(x, z);
    const sea = kind ? kind === 'sea' : h < 0;
    const look = sea ? LOOKS.sea : h < 1.3 ? LOOKS.sand : LOOKS.dust;
    const storm = this.ctx.uniforms.uStorm.value;
    const H = sea ? lerp(30, 44, rng()) * (1 + storm * 0.35) : lerp(20, 30, rng());
    const heading = rng() * Math.PI * 2, speed = sea ? lerp(1.2, 3.0, rng()) : lerp(0.7, 1.8, rng());
    Object.assign(slot, {
      live: true, sea, x, z, age: 0,
      life: lerp(25, 45, rng()), fadeAt: Infinity, H,
      vx: Math.cos(heading) * speed, vz: Math.sin(heading) * speed,
      meander: rng() * 10, drops: 0,
    });
    const u = slot.u;
    u.uR0.value = sea ? lerp(1.6, 2.4, rng()) : lerp(1.2, 1.8, rng());
    u.uR1.value = lerp(6, 9, rng());
    u.uSpin.value = lerp(2.6, 4.2, rng()) * (rng() < 0.5 ? -1 : 1);
    u.uWob.value = lerp(1.2, 3.0, rng());
    u.uLean.value = lerp(1.5, 5, rng());
    u.uLeanDir.value.set(Math.cos(heading), Math.sin(heading));
    u.uTime.value = rng() * 100;
    slot.look = look;
    if (slot.label) {
      slot.label.el.querySelector('span').textContent = look.name;
      slot.label.el.querySelector('small').textContent = look.nameEn;
      slot.label.w = 0;
    }
    slot.partsU.uSize.value = look.size;
    slot.partsU.uDebris.value.copy(look.debris);
    const s = slot.sphere;
    s.center.set(0, H * 0.5, 0);
    s.radius = H * 0.5 + u.uR1.value + u.uWob.value + u.uLean.value + 2;
    slot.root.visible = true;
    this._place(slot);
    return slot;
  }

  _place(slot) {
    const y = slot.sea ? 0 : Math.max(0, this.terrain.heightAt(slot.x, slot.z)) - 0.2;
    slot.root.position.set(slot.x, y, slot.z);
  }

  /** Land devils need a dry, open spot; spouts need open water off the beach. */
  _fits(x, z, sea) {
    const h = this.terrain.heightAt(x, z);
    if (sea) return h < -2.5;
    if (h < 0.6 || this.terrain.slopeAt(x, z) > 0.35) return false;
    if (this.trees && this.trees.treesNear(x, z, 10) > 1) return false;
    return this.ctx.mask.hit(x, z, 6, 'building') === null;
  }

  _trySpawn(focus, camera, rain, storm) {
    const rng = this.rng, cam = camera.position;
    const fwd = this._v.set(0, 0, -1).applyQuaternion(camera.quaternion);
    const yaw = Math.atan2(fwd.x, fwd.z);
    const reach = Math.min(220, Math.max(80, cam.distanceTo(focus) * 0.6));
    const p = new THREE.Vector3();
    // Where the camera looks first, near and then farther out, so a whirlwind is actually seen;
    // a few tries anywhere around the focus as a last resort.
    const passes = [[reach, 30, true], [reach * 2, 30, true], [450, 40, true], [reach, 15, false]];
    for (const [far, tries, inView] of passes) {
      for (let k = 0; k < tries; k++) {
        const a = yaw + (rng() - 0.5) * (inView ? 1.4 : Math.PI * 2);
        const d = 30 + rng() * far;
        const x = focus.x + Math.sin(a) * d, z = focus.z + Math.cos(a) * d;
        if (Math.hypot(x - cam.x, z - cam.z) < 30) continue;
        const h = this.terrain.heightAt(x, z);
        const sea = h < 0;
        // Wet ground raises no dust, so rain and typhoons leave only the sea ones.
        if (!sea && rain > 0.3) continue;
        if (!this._fits(x, z, sea)) continue;
        if (inView) {
          p.set(x, Math.max(h, 0) + 8, z).project(camera);
          if (p.z > 1 || Math.abs(p.x) > 0.85 || Math.abs(p.y) > 0.9) continue;
        }
        if (this.active.some((s) => Math.hypot(s.x - x, s.z - z) < 35)) continue;
        return this.spawn(x, z, sea ? 'sea' : 'land');
      }
    }
    return null;
  }

  update(dt, focus, camera) {
    const u = this.ctx.uniforms;
    const rain = u.uRain.value, storm = u.uStorm.value;
    if (this.enabled && dt > 0) {
      this.timer -= dt;
      const cap = storm > 0.5 ? 4 : 3;
      if (this.timer <= 0) {
        const made = this.active.length < cap && this._trySpawn(focus, camera, rain, storm);
        // A typhoon whips them up far more often; with no spot in view, look again soon.
        this.timer = made === null ? 2 : storm > 0.5 ? lerp(5, 12, this.rng()) : lerp(8, 18, this.rng());
      }
    }
    // Lit like the scene's other unlit-shaded effects: ambient plus a share of the sun.
    const sun = this._sun.setRGB(u.uSunColor.value.x, u.uSunColor.value.y, u.uSunColor.value.z).multiplyScalar(0.55);
    const light = this._light.setRGB(u.uAmbient.value.x, u.uAmbient.value.y, u.uAmbient.value.z).multiplyScalar(2.2).add(sun);
    const scale = this.ctx.renderer.domElement.height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    for (const s of this.slots) {
      if (!s.live) continue;
      s.age += dt;
      s.meander += dt * 0.35;
      const turn = Math.sin(s.meander) * 0.6 + Math.sin(s.meander * 2.7) * 0.25;
      const c = Math.cos(turn * dt), si = Math.sin(turn * dt);
      [s.vx, s.vz] = [s.vx * c - s.vz * si, s.vx * si + s.vz * c];
      s.x += s.vx * dt;
      s.z += s.vz * dt;
      // Trees only matter where one starts; once spinning it dies at the water's edge or a building.
      const h = this.terrain.heightAt(s.x, s.z);
      const ashore = s.sea ? h > -0.8 : h < 0.5 || this.ctx.mask.hit(s.x, s.z, 3, 'building') !== null;
      if (s.fadeAt === Infinity && (s.age > s.life || ashore)) s.fadeAt = s.age;
      const grow = smoothstep(0, 3.5, s.age);
      const fade = s.fadeAt === Infinity ? 1 : 1 - smoothstep(0, 4, s.age - s.fadeAt);
      if (fade <= 0) {
        s.live = false;
        s.root.visible = false;
        if (s.label) s.label.off = true;
        continue;
      }
      const k = grow * fade;
      s.u.uTime.value += dt;
      s.u.uH.value = s.H * (0.25 + 0.75 * grow) * (0.6 + 0.4 * fade);
      s.funnelU.uAlpha.value = k * s.look.funnel;
      s.partsU.uAlpha.value = k * s.look.puffs;
      s.u.uColor.value.copy(s.look.color).multiply(light);
      s.partsU.uDebris.value.copy(s.look.debris).multiply(light);
      s.partsU.uScale.value = scale;
      this._place(s);
      if (s.label) {
        s.label.position.set(s.x, s.root.position.y + s.u.uH.value + 3, s.z);
        s.label.off = k < 0.3;
      }
      if (s.sea) {
        // Stir the water: a ring of small disturbances around the base.
        s.drops += dt * 40 * k;
        for (; s.drops >= 1; s.drops--) {
          const a = this.rng() * Math.PI * 2, r = s.u.uR0.value * (1 + this.rng() * 2.5);
          this.water.addDrop(s.x + Math.cos(a) * r, s.z + Math.sin(a) * r, 1.1, 0.025);
        }
      }
    }
  }
}
