// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright (c) 2026 ha0c9

// Application bootstrap: renderer, world assembly, render loop.
import { QUALITY } from '../config/world.config.js';
import { OccupancyMask } from './Mask.js';
import { CameraControls } from './CameraControls.js';
import { Interaction } from './Interaction.js';
import { GamepadInput } from './Gamepad.js';
import { lerp, clamp } from './Utils.js';
import { chunkStaticInstances, tagWaterLayers, LAYER_SUBMERGED } from './RenderCulling.js';
import { collectTextures, disposeAppGpu, estimateGpu, releaseTextureCpu } from './gpuMemory.js';
import { Terrain } from '../world/Terrain.js';
import { Water, LAYER_DETAIL } from '../world/Water.js';
import { Sky } from '../world/Sky.js';
import { Environment } from '../world/Environment.js';
import { Bridges } from '../world/Bridges.js';
import { RoadNetwork } from '../world/Roads.js';
import { StreetFurniture } from '../world/StreetFurniture.js';
import { City } from '../world/City.js';
import { Traffic } from '../world/Traffic.js';
import { GroundMap } from '../nature/GroundMap.js';
import { Trees } from '../nature/Trees.js';
import { Animals } from '../nature/Animals.js';
import { Whirlwinds } from '../world/Whirlwinds.js';

const THREE = window.THREE;
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

export class App {
  constructor(container, ui) {
    this.container = container;
    this.ui = ui;
  }

  async init() {
    const ui = this.ui;
    ui.progress(0.05, '初始化渲染器…');
    const renderer = new THREE.WebGLRenderer({ antialias: QUALITY.antialias, powerPreference: 'high-performance' });
    renderer.setPixelRatio(QUALITY.pixelRatio);
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.shadowMap.autoUpdate = false;
    this.container.appendChild(renderer.domElement);
    this._lostCount = 0;
    // Safari drops the context when the tab is backgrounded or the GPU budget is exceeded.
    // Releasing our handles lets the process free whatever it still owns. A restored context is
    // not reused in place: the page reloads once, so init cannot allocate a second copy on top
    // of the old scene. Under extreme pressure iOS may still kill the tab before restore runs.
    renderer.domElement.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this._lostCount++;
      if (this._contextDead) return;
      this._contextDead = true;
      ui.showContextLost();
      try { disposeAppGpu(this); } catch (_) { /* context already gone */ }
    });
    renderer.domElement.addEventListener('webglcontextrestored', () => {
      if (this._reloading) return;
      this._reloading = true;
      location.reload();
    });

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.5, 7000);
    camera.layers.enable(LAYER_DETAIL);
    camera.layers.enable(LAYER_SUBMERGED);

    const ctx = this.ctx = {
      renderer, scene, camera,
      mask: new OccupancyMask(),
      pickables: [], nightMaterials: [], wetMaterials: [], animators: [],
      uniforms: {
        uTime: { value: 0 }, uRain: { value: 0 }, uStorm: { value: 0 }, uDaylight: { value: 1 }, uSunset: { value: 0 }, uNight: { value: 0 },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uMoonDir: { value: new THREE.Vector3(0, -1, 0) },
        uSunColor: { value: new THREE.Vector3(1, 1, 1) }, uAmbient: { value: new THREE.Vector3(0.3, 0.35, 0.4) },
        uSimTex: { value: null }, uSimBounds: { value: new THREE.Vector4(0, 0, 1, 1) },
        uWaterTint: { value: new THREE.Vector3(0.5, 0.8, 0.9) },
      },
    };

    ui.progress(0.12, '生成岛屿地形…'); await nextFrame();
    this.terrain = new Terrain(ctx);
    ui.progress(0.25, '模拟海水…'); await nextFrame();
    this.water = new Water(ctx, this.terrain);
    this.sky = new Sky(ctx);
    this.env = new Environment(ctx, this.sky);

    ui.progress(0.35, '架设桥梁…'); await nextFrame();
    this.bridges = new Bridges(ctx, this.terrain);
    this.terrain.bridges = this.bridges;
    ui.progress(0.45, '规划道路…'); await nextFrame();
    this.roads = new RoadNetwork(ctx, this.terrain, this.bridges.connectorRoads());
    ui.progress(0.55, '建造城市…'); await nextFrame();
    this.city = new City(ctx, this.terrain);
    this.furniture = new StreetFurniture(ctx, [...this.roads.lamps, ...this.bridges.lamps], this.roads.signals);
    this.traffic = new Traffic(ctx, this.roads, this.bridges, QUALITY.carCount);

    ui.progress(0.68, '种植树木…'); await nextFrame();
    this.ground = new GroundMap(this.terrain, ctx.mask, QUALITY.groundRes);
    this.trees = new Trees(ctx, this.terrain, this.ground, ctx.mask, [...this.city.treeSpots, ...this.roads.streetTrees]);
    ui.progress(0.82, '小动物入住…'); await nextFrame();
    this.animals = new Animals(ctx, this.terrain, this.ground, ctx.mask, this.water);
    this.whirlwinds = new Whirlwinds(ctx, { terrain: this.terrain, water: this.water, trees: this.trees });

    this.controls = new CameraControls(camera, renderer.domElement, {
      groundHeight: (x, z, nearY) => {
        const b = this.bridges.heightAt(x, z);
        // A walker on a deck stays on it where a hill rises over the road (tunnel bores and mouths).
        if (b !== null && nearY !== undefined && nearY < b + 2.5) return Math.max(b, 0);
        return Math.max(this.terrain.heightAt(x, z), b === null ? -Infinity : b, 0);
      },
      ceilingAt: (x, z, nearY) => {
        const t = this.bridges.tunnelAt(x, z);
        return t && nearY < t.ceiling ? t.ceiling : Infinity;
      },
      // Inside a tunnel the walker leaves only through a portal, not through the rock beside the bore.
      blocked: (fx, fz, x, z, nearY) => {
        const t = this.bridges.tunnelAt(fx, fz);
        if (!t || nearY >= t.ceiling || this.bridges.tunnelAt(x, z)) return false;
        const pr = t.bridge.path.project(x, z, t.bridge.width);
        return !pr || Math.abs(pr.across) > t.bridge.width / 2;
      },
      // Building footprints keep a 2m pad so the walker is not dropped inside a
      // wall. Rooms tagged 'interior' (door, lobby, and a porch past that pad)
      // stay walkable, which is how roam mode can start at a doorway.
      walkable: (x, z) => {
        const onLand = this.terrain.heightAt(x, z) > 0.6 || this.bridges.heightAt(x, z) !== null;
        if (!onLand) return false;
        if (this.ctx.mask.hit(x, z, 0, 'interior')) return true;
        return this.ctx.mask.hit(x, z, 2, 'building') === null;
      },
      limit: 780,
    });
    this.controls.target.set(0, 6, -40);
    this.controls.goalTarget.copy(this.controls.target);
    this.controls.radius = 1100; this.controls.goalRadius = 340;
    this.controls.theta = 0.1; this.controls.goalTheta = 0.55;
    this.controls.phi = 0.45; this.controls.goalPhi = 1.0;

    this.interaction = new Interaction(ctx, { terrain: this.terrain, bridges: this.bridges, water: this.water, controls: this.controls, ui });
    this._labelsAndPlaces();
    this.whirlwinds.attachLabels(this.interaction);
    chunkStaticInstances(ctx.scene, ctx.pickables, { skip: (o) => o.parent === this.traffic.group });
    tagWaterLayers(ctx.scene, [this.traffic.group, this.animals.group, this.whirlwinds.group, this.sky.mesh, this.water.mesh]);

    ui.progress(0.92, '编译着色器…'); await nextFrame();
    this.env.apply(0, true, camera, this.controls.focus);
    this.controls.update(0);
    this._resize();
    window.addEventListener('resize', () => this._resize());
    this.clock = new THREE.Clock();
    this.time = 0;
    this.estimateGpu = () => estimateGpu(this);
    this._setupPerf();
    this._frame();
    ui.bind(this);
    this.gamepad = new GamepadInput({ controls: this.controls, interaction: this.interaction, env: this.env, ui, places: this.places });
    ui.progress(1, '欢迎来到南瓜岛');
    await nextFrame();
    ui.done();
  }

  _labelsAndPlaces() {
    const it = this.interaction;
    const places = [];
    for (const b of this.city.buildings) {
      const info = b.info;
      if (!info.landmark) continue;
      const top = new THREE.Vector3(b.object.position.x, b.object.position.y + info.height + 3, b.object.position.z);
      it.addLabel(info.name, info.nameEn, top, info.featured && !info.minor ? 'featured' : 'minor');
      if (info.featured) places.push({ name: info.name, tag: info.category.split(' ')[0], info });
    }
    const islandText = {
      central: '南瓜岛的城市中心：5×5 街区路网，美国大厦 1 号楼（办公）与 2 号楼（酒店）、美国博物馆、世界遗产博物馆、南瓜公园、江苏路第二小学、如家酒店、武夷路南侧的南瓜岛动物城警察局、南瓜大道意面馆与建筑工地都在这里。长宁路北侧是中心站地铁口。岸边浅水里有小鱼。西南的机场大桥通往机场岛。',
      east: '东林岛：四季酒店与它的游乐园（摩天轮、旋转木马、过山车），四季路东侧是东林站地铁口。东侧山坡是林地，有松鼠。北岸浅海有海豚，岸边浅水里有小鱼。北端的明珠大桥一路下坡通往东方明珠岛，四季路南端接南林隧道，穿山通往南湾岛。',
      north: '北原岛：群岛中地势最高的台地，北原斜拉桥一路上坡通到这里。雾林路边的幽灵博物馆是一座阴森小木屋，北原路旁是天文馆，雾林路北侧是北原站地铁口，南端是南瓜岛医院，楼顶有直升机往返美国大厦。草原和松林里有野兔与松鼠，岸边浅水里有小鱼。',
      pearl: '东方明珠岛：粉红明珠串起的东方明珠电视塔与香槟金色的福来大厦隔陆家嘴路相望，陆家嘴路南侧是明珠站地铁口。南侧是明珠马术训练场，草地上有孔雀，经明珠大桥与东林岛相连。',
      west: '西岭岛：高出海面的台地，科技馆坐落在西岭路旁，科技路西侧是西岭站地铁口。西侧山岭上松林茂密，常有小鹿和孔雀出没，近海有海豚，岸边浅水里有小鱼。',
      south: '南湾岛：海边停泊着巨轮造型的海洋博物馆，旁边是贝壳屋顶的海洋美术馆，南湾路上是南湾机械厂，南湾路南侧是南湾站地铁口。沙滩上有螃蟹，浅水里有海龟和小鱼，近岸还有海豚，外海也常有海豚跃出水面。南湾路向东经南林岭与南林隧道通往东林岛。',
      ridge: '南林岭：连接南湾岛与东林岛的一条不规则陆地，中部隆起一座约 47 米高的山，山坡上松林与阔叶林茂密，林间有小鹿和松鼠。南林隧道从山腹穿过，两端是开凿出的路堑引道，汽车和步行都能通过。',
      airport: '机场岛：南瓜机场占着岛的中部。1 号、2 号航站楼是圆弧顶的两层玻璃幕墙，下层开门，上层接廊桥，西端有电梯。迎宾路南侧是机场站地铁口。塔台在楼侧面的空地上。飞机起飞后飞到天边，再从天边进场；台风天停飞，其他天气恢复。经机场大桥与南瓜中心岛相连。',
    };
    for (const isl of this.terrain.islands) {
      const h = Math.max(this.terrain.heightAt(isl.x, isl.z), 2);
      it.addLabel(isl.name, isl.nameEn, new THREE.Vector3(isl.x, h + 26, isl.z), 'island');
      places.push({ name: isl.name, tag: '岛屿', info: {
        name: isl.name, nameEn: isl.nameEn, category: '岛屿 Island',
        description: islandText[isl.id] || '草地、树林和小动物，预留未来扩建。',
        focus: [isl.x, h, isl.z], radius: Math.min(520, isl.radius * 2.0),
      } });
    }
    for (const b of this.bridges.items) {
      // A tunnel's middle is inside the mountain, so its label sits over the south portal.
      const mid = b.portals ? b.point(b.portals[0], 0, 14) : b.point(0.5, 0, 6);
      it.addLabel(b.cfg.name, '', mid, 'bridge');
      const info = b.group.userData.pick;
      places.push({ name: b.cfg.name, tag: b.portals ? '隧道' : '桥梁', info });
    }
    this.places = places;
    this.ui.setPlaces(places, (p) => {
      it.focusOn(p.info);
      this.ui.showInfo(p.info, () => it.focusOn(p.info));
    });
  }

  _resize() {
    const w = window.innerWidth, h = window.innerHeight;
    const { renderer, camera } = this.ctx;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    this.water.setSize(w, h, renderer.getPixelRatio());
  }

  _setupPerf() {
    if (new URLSearchParams(location.search).get('perf') !== '1') return;
    this._perf = true;
    const el = document.createElement('div');
    el.id = 'perf';
    el.style.cssText = 'position:fixed;top:8px;left:8px;z-index:80;font:12px/1.45 ui-monospace,Menlo,monospace;color:#e8f6ff;background:rgba(6,16,28,.78);padding:8px 10px;border-radius:8px;pointer-events:none;white-space:pre';
    document.body.appendChild(el);
    this._perfEl = el;
    this._fpsN = 0;
    this._fpsT = performance.now();
  }

  _frame() {
    if (this._contextDead) return;
    requestAnimationFrame(() => this._frame());
    const dt = Math.min(this.clock.getDelta(), 0.1);
    this.time += dt;
    const { ctx } = this;
    const u = ctx.uniforms;
    u.uTime.value = this.time;

    this.gamepad?.update(dt);
    this.controls.update(dt);
    if (this.interaction.followTarget && this.controls.mode === 'orbit' && !this.controls.anim) {
      this.controls.goalTarget.lerp(this.interaction.followTarget.position, Math.min(1, dt * 2));
    }
    const focus = this.controls.focus;
    this.env.update(dt, ctx.camera, focus);
    this.ui.syncTime?.();
    this._updateShadowFrustum();
    this.water.follow(focus, ctx.camera);
    this.env.feedRain(this.water, focus);
    this.traffic.update(dt, this.time);
    this.animals.update(dt, this.time);
    this.whirlwinds.update(dt, focus, ctx.camera);
    const night = u.uNight.value;
    this.furniture.update(this.time, night, focus);
    for (const n of ctx.nightMaterials) {
      let v = (n.base || 0) + (n.always ? n.intensity : night * n.intensity);
      if (n.blink) v *= Math.sin(this.time * 3.2) > 0.2 ? 1 : 0.04;
      n.material.emissiveIntensity = v;
    }
    const rain = u.uRain.value;
    for (const w of ctx.wetMaterials) w.material.roughness = lerp(w.dry, w.wet, rain);
    for (const fn of ctx.animators) fn(this.time);

    this.water.update(dt);
    this.water.renderPasses(ctx.scene, ctx.camera, this.sky.mesh);
    this.sky.follow(ctx.camera);
    // Shadows are rendered in the main pass only: global clip planes from the water passes would cut the shadow map.
    ctx.renderer.shadowMap.needsUpdate = true;
    ctx.renderer.render(ctx.scene, ctx.camera);
    this.interaction.update(this.time);
    // Canvases and data-texture arrays stay in the JS heap after WebGL has copied them.
    // On iOS that CPU copy counts toward the same limit that kills the WebGL context.
    this._cpuSweep = (this._cpuSweep || 0) + 1;
    if (this._cpuSweep < 180 || this._cpuSweep % 60 === 0) releaseTextureCpu(collectTextures(this), ctx.renderer);
    if (this._perf) this._updatePerf();
  }

  _updatePerf() {
    this._fpsN++;
    const now = performance.now();
    if (now - this._fpsT < 500) return;
    const fps = this._fpsN * 1000 / (now - this._fpsT);
    this._fpsN = 0;
    this._fpsT = now;
    const g = estimateGpu(this);
    this._perfEl.textContent = `fps ${fps.toFixed(1)}   context lost ${this._lostCount}\n${g.text}`;
  }

  _updateShadowFrustum() {
    const cam = this.env.sun.shadow.camera;
    const r = this.controls.mode === 'orbit' ? this.controls.radius : 40 + this.controls.flyHeight;
    const ext = clamp(r * 0.75, 45, 190);
    if (Math.abs(cam.right - ext) > 2) {
      cam.left = -ext; cam.right = ext; cam.top = ext; cam.bottom = -ext;
      cam.updateProjectionMatrix();
    }
  }
}
