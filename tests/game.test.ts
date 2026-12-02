// Oyun motoru için: GLB yazıcı, gruplar + pivot, ayna, çoklu kopya, düşük poligon ve `check` oyun profili.
import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { normalizeLlmOp, type LoftGeom, type Op, type PartGeom } from '../shared/ops';
import { getAsset, makeAsset } from '../src/assets';
import { checkProject } from '../src/check';
import { hardEdgesOf, splitHardEdges } from '../src/creases';
import { initCsg } from '../src/csg';
import { applyOps, partBox, partMatrix, sceneSummary } from '../src/engine';
import { buildGlb, srgbToLinear } from '../src/gltf';
import { parseProject, projectToJson, worldMesh } from '../src/io';
import { exportGeometry, solidGeometry, solidVolume } from '../src/model';
import { newProject, type Part, type Project } from '../src/types';

beforeAll(() => initCsg());

function project(ops: Op[], seg = 24): Project {
  const p = newProject('oyun');
  p.settings.resolution = seg;
  const res = applyOps(p, ops, null);
  expect(res.errors).toEqual([]);
  return p;
}

const byName = (p: Project, name: string) => {
  const part = p.parts.find((x) => x.name === name);
  if (!part) throw new Error(`parça yok: ${name}`);
  return part;
};

const box = (name: string, w: number, d: number, h: number, at: { x: number; y: number; z: number }, extra: Partial<Extract<Op, { op: 'create' }>> = {}): Op => ({
  op: 'create',
  shape: 'box',
  name,
  params: [
    { name: 'width', value: w },
    { name: 'depth', value: d },
    { name: 'height', value: h },
  ],
  position: at,
  ...extra,
});

const cyl = (name: string, dia: number, h: number, at: { x: number; y: number; z: number }, extra: Partial<Extract<Op, { op: 'create' }>> = {}): Op => ({
  op: 'create',
  shape: 'cylinder',
  name,
  params: [
    { name: 'diameter', value: dia },
    { name: 'height', value: h },
  ],
  position: at,
  ...extra,
});

/** Kapalı ve tutarlı yönlü ağ: hatalı yönlü kenar sayısı ve işaretli hacim. */
function closed(pos: Float32Array, tris: number[]) {
  const directed = new Map<string, number>();
  for (let i = 0; i < tris.length; i += 3) {
    const [a, b, c] = [tris[i], tris[i + 1], tris[i + 2]];
    for (const [u, v] of [[a, b], [b, c], [c, a]]) directed.set(`${u}>${v}`, (directed.get(`${u}>${v}`) ?? 0) + 1);
  }
  let bad = 0;
  for (const [k, n] of directed) {
    const [u, v] = k.split('>');
    if (n !== 1 || directed.get(`${v}>${u}`) !== 1) bad++;
  }
  let vol = 0;
  for (let i = 0; i < tris.length; i += 3) {
    const [p, q, r] = [tris[i] * 3, tris[i + 1] * 3, tris[i + 2] * 3];
    vol +=
      (pos[p] * (pos[q + 1] * pos[r + 2] - pos[q + 2] * pos[r + 1]) -
        pos[p + 1] * (pos[q] * pos[r + 2] - pos[q + 2] * pos[r]) +
        pos[p + 2] * (pos[q] * pos[r + 1] - pos[q + 1] * pos[r])) /
      6;
  }
  return { bad, vol };
}

// ---------------------------------------------------------------------------
// GLB ayrıştırma (spesifikasyon denetimiyle)

const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 } as const;
const CTORS: Record<number, { new (b: ArrayBuffer, o: number, n: number): ArrayLike<number>; BYTES_PER_ELEMENT: number }> = {
  5126: Float32Array,
  5125: Uint32Array,
  5123: Uint16Array,
  5121: Uint8Array,
};

function parseGlb(bytes: Uint8Array) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(dv.getUint32(0, true)).toBe(0x46546c67); // glTF
  expect(dv.getUint32(4, true)).toBe(2);
  expect(dv.getUint32(8, true)).toBe(bytes.length);
  const jsonLen = dv.getUint32(12, true);
  expect(jsonLen % 4).toBe(0);
  expect(dv.getUint32(16, true)).toBe(0x4e4f534a); // JSON
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)));
  const b = 20 + jsonLen;
  const binLen = dv.getUint32(b, true);
  expect(binLen % 4).toBe(0);
  expect(dv.getUint32(b + 4, true)).toBe(0x004e4942); // BIN
  expect(b + 8 + binLen).toBe(bytes.length);
  // Ayrı bir ArrayBuffer: tipli diziler hizalı okunur
  const bin = bytes.slice(b + 8, b + 8 + binLen).buffer;
  expect(json.asset.version).toBe('2.0');
  expect(json.buffers).toHaveLength(1);
  expect(json.buffers[0].byteLength).toBeLessThanOrEqual(binLen);
  for (const v of json.bufferViews) {
    expect(v.byteOffset % 4).toBe(0);
    expect(v.byteOffset + v.byteLength).toBeLessThanOrEqual(json.buffers[0].byteLength);
  }
  const read = (i: number): number[] => {
    const a = json.accessors[i];
    const v = json.bufferViews[a.bufferView];
    const C = CTORS[a.componentType];
    const n = a.count * COMPONENTS[a.type as keyof typeof COMPONENTS];
    expect(n * C.BYTES_PER_ELEMENT).toBeLessThanOrEqual(v.byteLength);
    return Array.from(new C(bin, v.byteOffset + (a.byteOffset ?? 0), n));
  };
  // POSITION: min/max zorunlu ve verilerle aynı
  for (const mesh of json.meshes) {
    for (const prim of mesh.primitives) {
      const a = json.accessors[prim.attributes.POSITION];
      const data = read(prim.attributes.POSITION);
      for (let c = 0; c < 3; c++) {
        const comp = data.filter((_, k) => k % 3 === c);
        expect(a.min[c]).toBe(Math.min(...comp));
        expect(a.max[c]).toBe(Math.max(...comp));
      }
      const idx = read(prim.indices);
      expect(Math.max(...idx)).toBeLessThan(a.count);
      expect(json.bufferViews[json.accessors[prim.indices].bufferView].target).toBe(34963);
    }
  }
  return { json, read };
}

/** Bir primitifin üçgenleri: köşeler, normaller, indisler. */
function prim(g: ReturnType<typeof parseGlb>, meshIndex: number, primIndex = 0) {
  const p = g.json.meshes[meshIndex].primitives[primIndex];
  return { pos: g.read(p.attributes.POSITION), nor: g.read(p.attributes.NORMAL), idx: g.read(p.indices), p };
}

describe('GLB dışa aktarımı', () => {
  it('10 mm küp: metre, Y yukarı, düğüm çevirisi merkez, düz normaller dışa bakar', () => {
    const p = project([box('küp', 10, 10, 10, { x: 5, y: 20, z: 5 })]);
    const g = parseGlb(buildGlb(p));
    expect(g.json.nodes).toHaveLength(1);
    expect(g.json.nodes[0].name).toBe('küp');
    expect(g.json.meshes[0].name).toBe('küp');
    expect(g.json.scenes[0].nodes).toEqual([0]);
    // (x, y, z) → (x, z, −y) × 0.001
    g.json.nodes[0].translation.forEach((v: number, i: number) => expect(v).toBeCloseTo([0.005, 0.005, -0.02][i], 9));
    const { pos, nor, idx } = prim(g, 0);
    expect(pos.length / 3).toBe(36); // düz: üçgen başına 3 köşe
    for (const v of pos) expect(Math.abs(Math.abs(v) - 0.005)).toBeLessThan(1e-7);
    for (let t = 0; t < idx.length; t += 3) {
      const [a, b, c] = [idx[t] * 3, idx[t + 1] * 3, idx[t + 2] * 3];
      const e1 = new THREE.Vector3(pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]);
      const e2 = new THREE.Vector3(pos[c] - pos[a], pos[c + 1] - pos[a + 1], pos[c + 2] - pos[a + 2]);
      const fn = e1.cross(e2).normalize();
      const n = new THREE.Vector3(nor[a], nor[a + 1], nor[a + 2]);
      expect(fn.dot(n)).toBeCloseTo(1, 6); // sarım ile normal uyumlu
      const centroid = new THREE.Vector3(pos[a] + pos[b] + pos[c], pos[a + 1] + pos[b + 1] + pos[c + 1], pos[a + 2] + pos[b + 2] + pos[c + 2]);
      expect(n.dot(centroid)).toBeGreaterThan(0); // dışa bakar
    }
  });

  it('eksen eşlemesi: X genişlik → x, Z yükseklik → y (yukarı), Y derinlik → −z; mm birimi', () => {
    const p = project([box('kutu', 10, 20, 30, { x: 0, y: 0, z: 15 })]);
    const g = parseGlb(buildGlb(p, { units: 'mm' }));
    const a = g.json.accessors[g.json.meshes[0].primitives[0].attributes.POSITION];
    expect(a.min).toEqual([-5, -15, -10]);
    expect(a.max).toEqual([5, 15, 10]);
    expect(g.json.nodes[0].translation).toEqual([0, 15, 0]);
    // Önü −Y olan P3D'de ön yüz (y = −10) glTF'de +Z'ye bakar
    const q = project([box('ön', 10, 10, 10, { x: 0, y: -50, z: 5 })]);
    expect(parseGlb(buildGlb(q, { units: 'mm' })).json.nodes[0].translation).toEqual([0, 5, 50]);
  });

  it('malzemeler: aynı renk tek malzeme, sRGB → lineer, metallic 0, roughness 0,9', () => {
    const p = project([
      box('a', 5, 5, 5, { x: -20, y: 0, z: 2.5 }, { color: '#ff0000' }),
      box('b', 5, 5, 5, { x: 0, y: 0, z: 2.5 }, { color: '#FF0000' }),
      box('c', 5, 5, 5, { x: 20, y: 0, z: 2.5 }, { color: '#808080' }),
    ]);
    const g = parseGlb(buildGlb(p));
    expect(g.json.materials).toHaveLength(2);
    const grey = g.json.materials[g.json.meshes[2].primitives[0].material];
    expect(grey.pbrMetallicRoughness.baseColorFactor[0]).toBeCloseTo(0.2158605, 5);
    expect(grey.pbrMetallicRoughness.baseColorFactor[3]).toBe(1);
    expect(grey.pbrMetallicRoughness.metallicFactor).toBe(0);
    expect(grey.pbrMetallicRoughness.roughnessFactor).toBe(0.9);
    expect(g.json.meshes[0].primitives[0].material).toBe(g.json.meshes[1].primitives[0].material);
    expect(srgbToLinear(1)).toBeCloseTo(1, 9);
    expect(srgbToLinear(0.04)).toBeCloseTo(0.04 / 12.92, 9);
  });

  it('flat ve smooth: köşe sayısı farkı, kutu köşeleri 50° eşikte keskin kalır', () => {
    const p = project([{ op: 'create', shape: 'sphere', name: 'küre', params: [{ name: 'diameter', value: 20 }], position: { x: 0, y: 0, z: 10 } }, box('k', 10, 10, 10, { x: 30, y: 0, z: 5 })], 16);
    const flat = parseGlb(buildGlb(p, { normals: 'flat' }));
    const smooth = parseGlb(buildGlb(p, { normals: 'smooth' }));
    const fs = prim(flat, 0);
    const ss = prim(smooth, 0);
    expect(fs.idx.length).toBe(ss.idx.length); // aynı üçgenler
    expect(fs.pos.length / 3).toBe(fs.idx.length);
    expect(ss.pos.length / 3).toBeLessThan((fs.pos.length / 3) / 3);
    // küre yumuşak: normal ≈ konum yönü
    for (let i = 0; i < ss.pos.length; i += 3) {
      const v = new THREE.Vector3(ss.pos[i], ss.pos[i + 1], ss.pos[i + 2]).normalize();
      expect(v.dot(new THREE.Vector3(ss.nor[i], ss.nor[i + 1], ss.nor[i + 2]))).toBeGreaterThan(0.97);
    }
    expect(prim(smooth, 1).pos.length / 3).toBe(24); // kutu: yüz başına 4 köşe
    expect(prim(flat, 1).pos.length / 3).toBe(36);
  });

  it('smooth: loft `sharp` çizgisinde normal açıdan bağımsız bölünür; görünümde de (BoltRush #31)', () => {
    // İstekteki beşgen kesit: sırtın iki yanı ~12,4°'lik eğim (kırım ~25° < 50° eşik), yan duvarlar 90°.
    const sec: [number, number][] = [[-100, 0], [100, 0], [100, 40], [0, 62], [-100, 40]];
    const slope = new THREE.Vector2(22, 100).normalize(); // sağ eğimin normali (x, z)
    const loft = (name: string, smooth: boolean, sharp?: number[], points = sec, extra: Partial<Extract<Op, { op: 'create' }>> = {}): Op => ({
      op: 'create',
      shape: 'loft',
      name,
      resolution: 40,
      position: { x: 0, y: 0, z: 0 },
      geom: { kind: 'loft', axis: 'y', smooth, ...(sharp ? { sharp } : {}), sections: [0, 200].map((at) => ({ at, points })) },
      ...extra,
    });
    /** Sırt köşelerinde (P3D x = 0, z = 62) uç kapağı dışındaki farklı normaller, P3D y'ye göre. */
    const ridge = (p: Project, name: string) => {
      const g = parseGlb(buildGlb(p, { normals: 'smooth', units: 'mm', parts: [name] }));
      const t = g.json.nodes.find((n: { mesh?: number }) => n.mesh !== undefined).translation ?? [0, 0, 0];
      const s = prim(g, 0);
      const x0 = byName(p, name).position.x;
      const by = new Map<number, Set<string>>();
      for (let i = 0; i < s.pos.length; i += 3) {
        const [x, y, z] = [s.pos[i] + t[0], s.pos[i + 1] + t[1], s.pos[i + 2] + t[2]];
        if (Math.abs(x - x0) > 1e-3 || Math.abs(y - 62) > 1e-3 || Math.abs(s.nor[i + 2]) > 0.5) continue;
        const k = Math.round(-z * 100) / 100;
        by.set(k, (by.get(k) ?? new Set()).add(`${s.nor[i].toFixed(4)},${s.nor[i + 1].toFixed(4)}`));
      }
      return by;
    };
    const split = `${slope.x.toFixed(4)},${slope.y.toFixed(4)}|${(-slope.x).toFixed(4)},${slope.y.toFixed(4)}`;
    const p = project([
      loft('işaretli', true, [0, 1, 2, 3, 4]),
      loft('işaretsiz', true, [0, 1, 2, 4], sec, { position: { x: 300, y: 0, z: 0 } }),
      loft('düz', false, [3], sec, { position: { x: 600, y: 0, z: 0 } }),
      loft('düz yalın', false, undefined, sec, { position: { x: 900, y: 0, z: 0 } }),
      loft('delikli', true, [0, 1, 2, 3, 4], sec, { position: { x: 0, y: 400, z: 0 } }),
      cyl('delik', 30, 40, { x: 0, y: 500, z: 62 }, { role: 'hole', cuts: ['delikli'] }),
      { op: 'mirror', part: 'işaretli', plane: 'x', at: -200, name: 'ayna' },
    ]);
    for (const name of ['işaretli', 'düz', 'delikli', 'ayna']) {
      const by = ridge(p, name);
      expect(by.size, name).toBeGreaterThanOrEqual(name === 'delikli' ? 4 : 2); // delik sırtta yeni köşeler açar
      for (const set of by.values()) expect([...set].sort().join('|'), name).toBe(split.split('|').sort().join('|'));
    }
    for (const name of ['işaretsiz', 'düz yalın']) {
      const by = ridge(p, name);
      expect(by.size, name).toBe(2);
      for (const set of by.values()) expect(set.size, name).toBe(1); // işaretsiz kırım 50°'nin altında: ortalanır
    }
    // Görünüm (snapshot): kırılımlı gölgeleme de sert kenarda bölünür (30° eşiğin altında olsa da).
    const view = (name: string) => {
      const g = solidGeometry(p, byName(p, name)).geometry;
      const [pos, nor] = [g.getAttribute('position'), g.getAttribute('normal')];
      const out = new Set<string>();
      for (let i = 0; i < pos.count; i++) {
        if (Math.abs(pos.getX(i)) < 1e-3 && Math.abs(pos.getZ(i) - 62) < 1e-3 && Math.abs(nor.getY(i)) < 0.5) out.add(`${nor.getX(i).toFixed(3)},${nor.getZ(i).toFixed(3)}`);
      }
      g.dispose();
      return [...out].sort();
    };
    expect(view('işaretli')).toEqual([`${(-slope.x).toFixed(3)},${slope.y.toFixed(3)}`, `${slope.x.toFixed(3)},${slope.y.toFixed(3)}`]);
    expect(view('delikli')).toHaveLength(2);
    expect(view('işaretsiz')).toHaveLength(2); // uçtaki iki köşe, her biri tek (ortalanmış) normal
    expect(view('işaretsiz').every((n) => Math.abs(Number(n.split(',')[0])) < 0.1)).toBe(true);
    // Saat yönünde verilen kesitte `sharp` indisi verilen sıradadır (sırt = indis 2): ağ ve GLB saat yönünün tersindekiyle aynı.
    const cw: [number, number][] = [sec[0], sec[4], sec[3], sec[2], sec[1]];
    const a = project([loft('a', true, [3])]);
    const b = project([loft('a', true, [2], cw)]);
    expect(worldMesh(b, b.parts[0])).toEqual(worldMesh(a, a.parts[0]));
    expect(buildGlb(b, { normals: 'smooth' })).toEqual(buildGlb(a, { normals: 'smooth' }));
  });

  it('sert kenarlar: uç noktası, çakışık noktalar, saat yönü + ayna gerçek ağ kenarı; bölünen kenar; yüksek dereceli tepe hızlı (#31)', () => {
    const hex: [number, number][] = [[-60, -40], [60, -40], [80, 0], [60, 40], [-60, 40], [-80, 0]];
    const cases: [string, PartGeom, number][] = [
      // [ad, geom, beklenen sert kenar sayısı]
      ['yumuşak + uç noktası', { kind: 'loft', axis: 'z', smooth: true, sharp: [0, 3], sections: [{ at: 0, points: hex }, { at: 50, points: hex.map(([x, y]) => [x * 0.8, y * 0.8] as [number, number]) }, { at: 90, points: [[0, 0]] }] }, 2 * 4],
      ['düz + çakışık noktalar', { kind: 'loft', axis: 'z', sharp: [1, 2], sections: [{ at: 0, points: [hex[0], hex[1], hex[1], ...hex.slice(2)] }, { at: 60, points: [hex[0], hex[1], [70, -20], ...hex.slice(2)] }] }, 2],
      ['saat yönü', { kind: 'loft', axis: 'z', smooth: true, sharp: [2], sections: [0, 60].map((at) => ({ at, points: [hex[0], ...hex.slice(1).reverse()] })) }, 1],
    ];
    const ops: Op[] = cases.map(([name, geom]) => ({ op: 'create', shape: 'loft', name, resolution: 48, position: { x: 0, y: 0, z: 0 }, geom }));
    ops.push({ op: 'mirror', part: 'saat yönü', plane: 'x', at: 0, name: 'ayna' });
    const p = project(ops);
    const hardOf = (name: string) => {
      const g = exportGeometry(p, byName(p, name));
      const pairs = hardEdgesOf(g) ?? [];
      const tris = Array.from(g.getIndex()!.array);
      const edges = new Set<string>();
      for (let i = 0; i < tris.length; i += 3) for (let k = 0; k < 3; k++) edges.add(`${tris[i + k]},${tris[i + ((k + 1) % 3)]}`);
      const pos = g.getAttribute('position');
      const pts = [];
      for (let i = 0; i < pairs.length; i += 2) {
        expect(edges.has(`${pairs[i]},${pairs[i + 1]}`) || edges.has(`${pairs[i + 1]},${pairs[i]}`), name).toBe(true);
        pts.push([pos.getX(pairs[i]), pos.getY(pairs[i])], [pos.getX(pairs[i + 1]), pos.getY(pairs[i + 1])]);
      }
      g.dispose();
      return { n: pairs.length / 2, pts };
    };
    // Yumuşak, iki kesit aralığı (48: aralık başına 2 alt bölüm) → çizgi başına 4 kenar, sonuncusu uç noktasına iner.
    expect(hardOf('yumuşak + uç noktası').n).toBe(cases[0][2]);
    expect(hardOf('düz + çakışık noktalar').n).toBe(cases[1][2]);
    // Saat yönünde verilen kesitte ([h0, h5, h4, …]) indis 2 = h4 = (−60, 40) noktası; x aynasında (60, 40).
    const at = (name: string, x0: number) => {
      const { n, pts } = hardOf(name);
      return n > 0 && pts.every(([x, y]) => Math.abs(x - x0) < 1e-4 && Math.abs(y - 40) < 1e-4);
    };
    expect(at('saat yönü', -60)).toBe(true);
    expect(at('ayna', 60)).toBe(true);
    // Sonradan eklenen köşe (T-kavşağı onarımı) sert kenarı bölerse parçalar da sert; kenarın dışındaki köşe bölmez.
    const pos = [0, 0, 0, 10, 0, 0, 0, 5, 0, 7, 0, 0, 2.5, 0, 0, 5, 1, 0];
    expect(splitHardEdges(pos, 3, [0, 1])).toEqual([0, 1, 0, 4, 4, 3, 3, 1]);
    expect(splitHardEdges(pos, 6, [0, 1])).toEqual([0, 1]);
    // Yüksek dereceli uç noktası (tek sharp çizgi yelpazeyi bölmez; 1200 üçgenli köşe): GLB ve görünüm hızlı.
    const ring = Array.from({ length: 300 }, (_, i) => [50 * Math.cos((2 * Math.PI * i) / 300), 40 * Math.sin((2 * Math.PI * i) / 300)] as [number, number]);
    const q = project([{ op: 'create', shape: 'loft', name: 'tepe', resolution: 96, position: { x: 0, y: 0, z: 0 }, geom: { kind: 'loft', axis: 'z', smooth: true, sharp: [0], sections: [{ at: 0, points: ring }, { at: 60, points: [[0, 0]] }] } }]);
    const t0 = performance.now();
    buildGlb(q, { normals: 'smooth' });
    solidGeometry(q, q.parts[0]).geometry.dispose();
    expect(performance.now() - t0).toBeLessThan(10000); // O(D³) yelpaze burada ~3 dk sürüyordu
  });

  it('delikler uygulanır; delik ve referans parçalar dışa aktarılmaz; parts süzgeci', () => {
    const p = project([
      box('plaka', 20, 20, 4, { x: 0, y: 0, z: 2 }),
      cyl('delik', 6, 6, { x: 0, y: 0, z: 2 }, { role: 'hole' }),
      box('ref', 5, 5, 5, { x: 40, y: 0, z: 2.5 }, { role: 'reference' }),
      box('diğer', 5, 5, 5, { x: -40, y: 0, z: 2.5 }),
    ]);
    const g = parseGlb(buildGlb(p));
    expect(g.json.nodes.map((n: { name: string }) => n.name)).toEqual(['plaka', 'diğer']);
    expect(prim(g, 0).idx.length / 3).toBe(worldMesh(p, byName(p, 'plaka')).tris.length / 3);
    const only = parseGlb(buildGlb(p, { parts: ['diğer'] }));
    expect(only.json.nodes.map((n: { name: string }) => n.name)).toEqual(['diğer']);
    expect(() => buildGlb(p, { parts: ['ref'] })).toThrow(/katı parça değil/);
    expect(() => buildGlb(p, { parts: ['yok'] })).toThrow(/bulunamadı/);
  });

  it('grup düğümü: çeviri = pivot, üyeler çocuk düğüm (ofset = merkez − pivot)', () => {
    const p = project([
      box('gövde', 40, 20, 10, { x: 0, y: 0, z: 15 }),
      cyl('lastik', 16, 6, { x: 15, y: 13, z: 8 }, { rotation: { x: 90, y: 0, z: 0 } }),
      cyl('göbek', 6, 2, { x: 15, y: 17, z: 8 }, { rotation: { x: 90, y: 0, z: 0 } }),
      { op: 'group', name: 'teker', parts: ['lastik', 'göbek'], pivot: { x: 15, y: 13, z: 8 } },
    ]);
    const g = parseGlb(buildGlb(p, { units: 'mm' }));
    const nodes = g.json.nodes as { name: string; translation: number[]; children?: number[]; mesh?: number }[];
    expect(nodes.map((n) => n.name)).toEqual(['gövde', 'teker', 'lastik', 'göbek']);
    expect(g.json.scenes[0].nodes).toEqual([0, 1]);
    expect(nodes[1].translation).toEqual([15, 8, -13]);
    expect(nodes[1].mesh).toBeUndefined();
    expect(nodes[1].children).toEqual([2, 3]);
    nodes[2].translation.forEach((v, i) => expect(v).toBeCloseTo([0, 0, 0][i], 9));
    nodes[3].translation.forEach((v, i) => expect(v).toBeCloseTo([0, 0, -4][i], 9));
    // köşeler düğüme göre: lastik döndürülmüş (eksen P3D Y → glTF −Z), yarıçap 8, kalınlık 6
    const a = g.json.accessors[g.json.meshes[nodes[2].mesh!].primitives[0].attributes.POSITION];
    expect(a.max[0]).toBeCloseTo(8, 4);
    expect(a.max[2]).toBeCloseTo(3, 4);
  });

  it('iskelet: kök + grup başına eklem, ağırlık 1, inverseBindMatrices = çevirinin tersi', () => {
    const p = project([
      box('gövde', 40, 20, 10, { x: 0, y: 0, z: 15 }, { color: '#cccccc' }),
      cyl('sol', 16, 6, { x: 15, y: 13, z: 8 }, { rotation: { x: 90, y: 0, z: 0 }, color: '#222222' }),
      cyl('sağ', 16, 6, { x: 15, y: -13, z: 8 }, { rotation: { x: 90, y: 0, z: 0 }, color: '#333333' }),
      { op: 'group', name: 'teker_sol', parts: ['sol'], pivot: null },
      { op: 'group', name: 'teker_sag', parts: ['sağ'], pivot: null },
    ]);
    const g = parseGlb(buildGlb(p, { skeleton: true }));
    const { json } = g;
    expect(json.skins).toHaveLength(1);
    const skin = json.skins[0];
    expect(skin.joints.map((j: number) => json.nodes[j].name)).toEqual(['root', 'teker_sol', 'teker_sag']);
    expect(skin.skeleton).toBe(skin.joints[0]);
    expect(json.nodes[skin.joints[0]].children).toEqual(skin.joints.slice(1));
    const meshNode = json.nodes.find((n: { skin?: number }) => n.skin === 0);
    expect(meshNode.mesh).toBe(0);
    expect(meshNode.translation).toBeUndefined();
    expect(json.meshes).toHaveLength(1);
    expect(json.scenes[0].nodes).toContain(skin.joints[0]);
    // eklem çevirileri = pivot (glTF, metre)
    const tSol = json.nodes[skin.joints[1]].translation;
    [0.015, 0.008, -0.013].forEach((v, i) => expect(tSol[i]).toBeCloseTo(v, 9));
    const ibm = g.read(skin.inverseBindMatrices);
    expect(json.accessors[skin.inverseBindMatrices].type).toBe('MAT4');
    expect(ibm.slice(0, 16)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    skin.joints.forEach((j: number, k: number) => {
      const t = json.nodes[j].translation ?? [0, 0, 0];
      const m = new THREE.Matrix4().fromArray(ibm.slice(16 * k, 16 * k + 16));
      const expected = new THREE.Matrix4().makeTranslation(t[0], t[1], t[2]).invert();
      m.elements.forEach((v, i) => expect(v).toBeCloseTo(expected.elements[i], 6));
    });
    // renk başına primitif; köşe eklemleri: gövde → 0, sol → 1, sağ → 2
    const jointOfColor: Record<string, number> = { cccccc: 0, '222222': 1, '333333': 2 };
    for (const pr of json.meshes[0].primitives) {
      const color = json.materials[pr.material].name.replace('P3D_', '');
      const joints = g.read(pr.attributes.JOINTS_0);
      const weights = g.read(pr.attributes.WEIGHTS_0);
      expect(json.accessors[pr.attributes.JOINTS_0].componentType).toBe(5121);
      for (let i = 0; i < joints.length; i += 4) {
        expect(joints.slice(i, i + 4)).toEqual([jointOfColor[color], 0, 0, 0]);
        expect(weights.slice(i, i + 4)).toEqual([1, 0, 0, 0]);
      }
    }
  });

  it("three'nin GLTFLoader'ı Node'da geri yükler (iskeletli ve iskeletsiz)", async () => {
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    const p = project([
      box('gövde', 40, 20, 10, { x: 0, y: 0, z: 15 }),
      cyl('sol', 16, 6, { x: 15, y: 13, z: 8 }, { rotation: { x: 90, y: 0, z: 0 } }),
      { op: 'group', name: 'teker', parts: ['sol'], pivot: null },
    ]);
    const load = (bytes: Uint8Array) =>
      new Promise<{ scene: THREE.Group }>((ok, fail) => new GLTFLoader().parse(bytes.slice().buffer, '', ok as never, fail));
    const plain = await load(buildGlb(p));
    expect(plain.scene.getObjectByName('teker')).toBeTruthy();
    const box3 = new THREE.Box3().setFromObject(plain.scene);
    expect(box3.max.y).toBeCloseTo(0.02, 5); // gövde üstü 20 mm
    const rig = await load(buildGlb(p, { skeleton: true }));
    // Renk (primitif) başına bir SkinnedMesh; hepsi aynı iskelet: root + teker
    const meshes: THREE.Mesh[] = [];
    rig.scene.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
    });
    expect(meshes).toHaveLength(2);
    for (const m of meshes) {
      expect((m as THREE.SkinnedMesh).isSkinnedMesh).toBe(true);
      expect((m as THREE.SkinnedMesh).skeleton.bones.map((b) => b.name)).toEqual(['root', 'teker']);
    }
  });

  it('parts süzgecinde grup adı: görünür katı üyeler (proje sırasıyla) grup düğümüyle; delik üyesi keser ama çıkmaz', () => {
    const r90 = { rotation: { x: 90, y: 0, z: 0 } };
    const p = project([
      box('gövde', 40, 20, 10, { x: 0, y: 0, z: 15 }),
      cyl('lastik', 16, 6, { x: 15, y: 13, z: 8 }, r90),
      cyl('göbek', 6, 2, { x: 15, y: 17, z: 8 }, r90),
      cyl('mil deliği', 3, 10, { x: 15, y: 13, z: 8 }, { ...r90, role: 'hole', cuts: ['lastik'] }),
      box('jant ref', 2, 2, 2, { x: 15, y: 20, z: 8 }, { role: 'reference' }),
      { op: 'group', name: 'teker', parts: ['göbek', 'lastik', 'mil deliği', 'jant ref'], pivot: { x: 15, y: 13, z: 8 } },
    ]);
    const names = (g: ReturnType<typeof parseGlb>) => g.json.nodes.map((n: { name: string }) => n.name);
    const g = parseGlb(buildGlb(p, { parts: ['teker'] }));
    expect(names(g)).toEqual(['teker', 'lastik', 'göbek']);
    expect(g.json.scenes[0].nodes).toEqual([0]);
    expect(g.json.nodes[0].children).toEqual([1, 2]);
    expect(prim(g, 0).idx.length / 3).toBe(worldMesh(p, byName(p, 'lastik')).tris.length / 3); // mil deliği uygulanmış
    expect(names(parseGlb(buildGlb(p, { parts: ['TEKER', 'gövde'] })))).toEqual(['gövde', 'teker', 'lastik', 'göbek']);
    const rig = parseGlb(buildGlb(p, { parts: ['teker'], skeleton: true }));
    expect(rig.json.skins[0].joints.map((j: number) => rig.json.nodes[j].name)).toEqual(['root', 'teker']);
    expect(() => buildGlb(p, { parts: ['jant ref'] })).toThrow(/katı parça değil/);
  });

  it('delikle tamamen yenen parça atlanır (boş erişimci yok); grup düğümü/eklemi de; hiç kalmazsa hata', () => {
    const p = project([
      box('gövde', 20, 20, 10, { x: 0, y: 0, z: 5 }),
      box('yenen', 6, 6, 6, { x: 30, y: 0, z: 3 }),
      box('oyuk', 10, 10, 10, { x: 30, y: 0, z: 3 }, { role: 'hole', cuts: ['yenen'] }),
      { op: 'group', name: 'kapak', parts: ['yenen'], pivot: null },
    ]);
    expect(worldMesh(p, byName(p, 'yenen')).tris).toHaveLength(0);
    const valid = (g: ReturnType<typeof parseGlb>) => {
      for (const a of g.json.accessors) {
        expect(a.count).toBeGreaterThan(0);
        for (const v of [...(a.min ?? []), ...(a.max ?? [])]) expect(Number.isFinite(v)).toBe(true);
      }
      for (const v of g.json.bufferViews) expect(v.byteLength).toBeGreaterThan(0);
    };
    const plain = parseGlb(buildGlb(p));
    valid(plain);
    expect(plain.json.nodes.map((n: { name: string }) => n.name)).toEqual(['gövde']);
    expect(plain.json.meshes).toHaveLength(1);
    const rig = parseGlb(buildGlb(p, { skeleton: true }));
    valid(rig);
    expect(rig.json.skins[0].joints.map((j: number) => rig.json.nodes[j].name)).toEqual(['root']);
    expect(prim(rig, 0).idx.length / 3).toBe(12); // yalnızca gövde
    for (const skeleton of [false, true]) {
      expect(() => buildGlb(p, { parts: ['kapak'], skeleton })).toThrow(/görünür katı parça yok/);
      expect(() => buildGlb(p, { parts: ['yenen'], skeleton })).toThrow(/görünür katı parça yok/);
    }
  });

  it('iskelet adları Unreal için güvenli: ASCII, geçersiz karakter _, harf duyarsız çakışmada sonek; özgün ad extras.name', () => {
    const groups = ['Sağ Teker', 'sag-teker', 'ön/arka (1)', 'Root', '???', 'Çığ_Öşü'];
    const ops: Op[] = groups.flatMap((name, i): Op[] => [box(`p${i}`, 2, 2, 2, { x: i * 5, y: 0, z: 1 }), { op: 'group', name, parts: [`p${i}`], pivot: null }]);
    const p = project([...ops, box('gövde', 4, 4, 4, { x: -10, y: 0, z: 2 })]);
    p.name = 'Araç #1';
    const { json } = parseGlb(buildGlb(p, { skeleton: true }));
    const joints = json.skins[0].joints.map((j: number) => json.nodes[j]);
    expect(joints.map((n: { name: string }) => n.name)).toEqual(['root_2', 'Sag_Teker', 'sag_teker_2', 'on_arka_1', 'Root', 'grup', 'Cig_Osu']);
    expect(joints.slice(1).map((n: { extras: { name: string } }) => n.extras.name)).toEqual(groups);
    expect(joints[0].extras).toBeUndefined();
    const meshNode = json.nodes.find((n: { skin?: number }) => n.skin === 0);
    expect(meshNode.name).toBe('Arac_1');
    expect(meshNode.extras).toEqual({ name: 'Araç #1' });
    expect(json.meshes[0].name).toBe('Arac_1');
    for (const n of json.nodes) expect(n.name).toMatch(/^[A-Za-z0-9_]+$/);
    // İskeletsiz modda adlar olduğu gibi, extras yok
    const plain = parseGlb(buildGlb(p)).json;
    expect(plain.nodes.filter((n: { children?: number[] }) => n.children).map((n: { name: string }) => n.name)).toEqual(groups);
    expect(plain.nodes.every((n: { extras?: unknown }) => n.extras === undefined)).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('gruplar ve pivot', () => {
  const wheel = (): Op[] => [
    box('gövde', 40, 20, 10, { x: 0, y: 0, z: 15 }),
    cyl('lastik', 16, 6, { x: 10, y: 0, z: 8 }, { rotation: { x: 90, y: 0, z: 0 } }),
    box('cıvata', 2, 2, 2, { x: 14, y: 0, z: 8 }),
    { op: 'group', name: 'teker', parts: ['lastik', 'cıvata'], pivot: null },
  ];

  it('grup: varsayılan pivot kutu merkezi; sahne özeti ve dosya gidiş-dönüşü', () => {
    const p = project(wheel());
    expect(p.groups).toHaveLength(1);
    expect(p.groups![0].pivot).toEqual({ x: 10, y: 0, z: 8 }); // lastik kutusu cıvatayı kapsar
    expect(byName(p, 'lastik').group).toBe('teker');
    expect(byName(p, 'gövde').group).toBeUndefined();
    const s = sceneSummary(p, null);
    expect(s.groups).toEqual([{ name: 'teker', pivot: { x: 10, y: 0, z: 8 } }]);
    expect(s.parts.find((x) => x.name === 'cıvata')!.group).toBe('teker');
    expect(parseProject(JSON.parse(projectToJson(p)))).toEqual(p);
    // grupsuz projede alan yok
    const q = project([box('a', 1, 1, 1, { x: 0, y: 0, z: 0.5 })]);
    expect('groups' in parseProject(JSON.parse(projectToJson(q)))).toBe(false);
    expect(sceneSummary(q, null).groups).toBeUndefined();
  });

  it('move: üyeler ve pivot birlikte taşınır', () => {
    const p = project(wheel());
    const r = applyOps(p, [{ op: 'move', part: 'teker', dx: 5, dy: -2, dz: 1 }], null);
    expect(r.errors).toEqual([]);
    expect(byName(p, 'lastik').position).toEqual({ x: 15, y: -2, z: 9 });
    expect(byName(p, 'cıvata').position).toEqual({ x: 19, y: -2, z: 9 });
    expect(byName(p, 'gövde').position).toEqual({ x: 0, y: 0, z: 15 });
    expect(p.groups![0].pivot).toEqual({ x: 15, y: -2, z: 9 });
  });

  it('rotate: pivot etrafında 90° — konumlar ve döndürmeler (dünya köşeleri döner)', () => {
    const p = project(wheel());
    const before = new Map(p.parts.map((x) => [x.name, worldMesh(p, x).pos.slice()]));
    const r = applyOps(p, [{ op: 'rotate', part: 'teker', axis: 'y', degrees: 90 }], null);
    expect(r.errors).toEqual([]);
    expect(byName(p, 'cıvata').position).toEqual({ x: 10, y: 0, z: 4 }); // (4, 0, 0) göreli → Y'de 90°: (0, 0, −4)
    expect(byName(p, 'lastik').position).toEqual({ x: 10, y: 0, z: 8 });
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    const pivot = new THREE.Vector3(10, 0, 8);
    for (const name of ['lastik', 'cıvata']) {
      const a = before.get(name)!;
      const b = worldMesh(p, byName(p, name)).pos;
      for (let i = 0; i < a.length; i += 3) {
        const v = new THREE.Vector3(a[i], a[i + 1], a[i + 2]).sub(pivot).applyQuaternion(q).add(pivot);
        expect(Math.hypot(v.x - b[i], v.y - b[i + 1], v.z - b[i + 2])).toBeLessThan(1e-3);
      }
    }
    expect(byName(p, 'gövde').rotation).toEqual({ x: 0, y: 0, z: 0 });
    expect(p.groups![0].pivot).toEqual({ x: 10, y: 0, z: 8 });
  });

  it('duplicate: grup kopyası (adet + kaydırma), delik hedefi kopyaya yönelir', () => {
    const p = project([
      ...wheel(),
      cyl('mil deliği', 3, 10, { x: 10, y: 0, z: 8 }, { rotation: { x: 90, y: 0, z: 0 }, role: 'hole', cuts: ['lastik'] }),
      { op: 'group', name: 'teker', parts: ['lastik', 'cıvata', 'mil deliği'], pivot: null },
    ]);
    const r = applyOps(p, [{ op: 'duplicate', part: 'teker', new_name: 'teker', offset: { x: 0, y: 30, z: 0 }, count: 2 }], null);
    expect(r.errors).toEqual([]);
    expect(p.groups!.map((g) => g.name)).toEqual(['teker', 'teker 1', 'teker 2']);
    expect(p.groups![2].pivot).toEqual({ x: 10, y: 60, z: 8 });
    const second = p.parts.filter((x) => x.group === 'teker 2');
    expect(second).toHaveLength(3);
    expect(new Set(p.parts.map((x) => x.name)).size).toBe(p.parts.length); // adlar benzersiz
    expect(second.map((x) => x.position.y)).toEqual([60, 60, 60]);
    const hole = second.find((x) => x.role === 'hole')!;
    const rim = second.find((x) => x.shape === 'cylinder' && x.role !== 'hole')!;
    expect(hole.cuts).toEqual([rim.id]);
    // kopyanın deliği kopyanın lastiğini keser (hacmi özgünle aynı, kesimsizden küçük)
    const uncut = 0.5 * 24 * 64 * Math.sin((2 * Math.PI) / 24) * 6;
    expect(solidVolume(p, byName(p, 'lastik'))).toBeLessThan(uncut - 10);
    expect(solidVolume(p, rim)).toBeCloseTo(solidVolume(p, byName(p, 'lastik')), 3);
    const r2 = applyOps(p, [{ op: 'duplicate', part: 'teker', count: 3 }], null);
    expect(r2.errors.join(' ')).toMatch(/kaydırma \(offset\) gerekli/);
  });

  it('duplicate: grup varsayılanı — yanına tek kopya, ad soneki, aynı göreli yerleşim', () => {
    const p = project(wheel());
    const r = applyOps(p, [{ op: 'duplicate', part: 'teker' }], null);
    expect(r.errors).toEqual([]);
    expect(p.groups!.map((g) => g.name)).toEqual(['teker', 'teker kopya']);
    const copies = p.parts.filter((x) => x.group === 'teker kopya');
    expect(copies.map((x) => x.name)).toEqual(['lastik kopya', 'cıvata kopya']);
    const dx = copies[0].position.x - byName(p, 'lastik').position.x;
    expect(dx).toBeCloseTo(16 + 5, 3); // grup kutusu genişliği + 5 mm
    expect(copies[1].position.x - byName(p, 'cıvata').position.x).toBeCloseTo(dx, 6);
    expect(p.groups![1].pivot.x - p.groups![0].pivot.x).toBeCloseTo(dx, 6);
  });

  it('delete grubu ve üyelerini siler; ungroup üyeliği kaldırır; set_pivot', () => {
    const p = project(wheel());
    applyOps(p, [{ op: 'set_pivot', group: 'teker', pivot: { x: 1, y: 2, z: 3 } }], null);
    expect(p.groups![0].pivot).toEqual({ x: 1, y: 2, z: 3 });
    const q = structuredClone(p);
    const r = applyOps(p, [{ op: 'delete', part: 'teker' }], byName(p, 'lastik').id);
    expect(r.errors).toEqual([]);
    expect(r.clearSelection).toBe(true);
    expect(p.parts.map((x) => x.name)).toEqual(['gövde']);
    expect(p.groups).toBeUndefined();
    applyOps(q, [{ op: 'ungroup', name: 'teker' }], null);
    expect(q.parts.every((x) => x.group === undefined)).toBe(true);
    expect(q.groups).toBeUndefined();
    expect(q.parts).toHaveLength(3);
  });

  it('üyelik tutarlı: başka gruba alma, parça silme, yeniden adlandırma, ad çakışması', () => {
    const p = project(wheel());
    applyOps(p, [{ op: 'group', name: 'tek', parts: ['cıvata'], pivot: null }], null);
    expect(byName(p, 'cıvata').group).toBe('tek');
    expect(p.groups!.map((g) => g.name)).toEqual(['teker', 'tek']);
    applyOps(p, [{ op: 'delete', part: 'cıvata' }], null);
    expect(p.groups!.map((g) => g.name)).toEqual(['teker']); // üyesiz grup kalmaz
    applyOps(p, [{ op: 'update', part: 'lastik', name: 'ön lastik' }], null);
    expect(byName(p, 'ön lastik').group).toBe('teker');
    const r = applyOps(p, [{ op: 'group', name: 'gövde', parts: ['ön lastik'], pivot: null }], null);
    expect(r.errors.join(' ')).toMatch(/adında bir parça var/);
    const r2 = applyOps(p, [{ op: 'scale', part: 'teker', factor: 2 }], null);
    expect(r2.errors.join(' ')).toMatch(/bir grup/);
    const r3 = applyOps(p, [{ op: 'group', name: 'yeni', parts: [], pivot: null }], null);
    expect(r3.errors.join(' ')).toMatch(/üye parçalar/);
  });

  it('parça ve grup adları çakışmaz: açık ad hata, otomatik ad benzersizleşir', () => {
    const p = project(wheel());
    const count = () => p.parts.length;
    const errs = (ops: Op[]) => applyOps(p, ops, null).errors.join(' ');
    const n0 = count();
    // Açık ad bir grubun adı (büyük/küçük harf ve aksan duyarsız): hata, parça eklenmez/değişmez
    expect(errs([box('Teker', 5, 5, 5, { x: 50, y: 0, z: 2.5 })])).toMatch(/'teker' bir grubun adı/);
    expect(errs([{ op: 'update', part: 'gövde', name: 'teker' }])).toMatch(/bir grubun adı/);
    expect(errs([{ op: 'update', part: 'lastik', name: 'teker' }])).toMatch(/bir grubun adı/); // kendi grubunun adı da olmaz
    expect(errs([{ op: 'duplicate', part: 'gövde', new_name: 'teker' }])).toMatch(/bir grubun adı/);
    expect(errs([{ op: 'mirror', part: 'gövde', plane: 'y', name: 'TEKER' }])).toMatch(/bir grubun adı/);
    const asset = makeAsset('teker', new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10]), new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]));
    expect(errs([{ op: 'import_mesh', asset, name: 'teker' }])).toMatch(/bir grubun adı/);
    expect(count()).toBe(n0);
    expect(byName(p, 'gövde').name).toBe('gövde');
    expect(byName(p, 'lastik').group).toBe('teker');
    // Çoklu kopyada üretilen adlardan biri grup adıysa hiç kopya eklenmez
    applyOps(p, [{ op: 'group', name: 'dilim 2', parts: ['cıvata'], pivot: null }], null);
    expect(errs([{ op: 'duplicate', part: 'gövde', new_name: 'dilim', offset: { x: 0, y: 30, z: 0 }, count: 3 }])).toMatch(/'dilim 2' bir grubun adı/);
    expect(count()).toBe(n0);
    // Otomatik adlar grup adını atlar: ağ adı, varsayılan ad, kopya ve ayna adı
    expect(errs([{ op: 'import_mesh', asset, name: '' }])).toBe('');
    expect(p.parts[p.parts.length - 1].name).toBe('teker 2');
    applyOps(p, [{ op: 'group', name: 'Kutu 1', parts: ['teker 2'], pivot: null }], null);
    expect(errs([{ op: 'create', shape: 'box' }])).toBe('');
    expect(p.parts[p.parts.length - 1].name).toBe('Kutu 2');
    applyOps(p, [{ op: 'group', name: 'gövde kopya', parts: ['Kutu 2'], pivot: null }, { op: 'group', name: 'gövde ayna', parts: ['teker 2'], pivot: null }], null);
    expect(p.groups!.map((g) => g.name)).toEqual(['teker', 'dilim 2', 'gövde kopya', 'gövde ayna']);
    expect(errs([{ op: 'duplicate', part: 'gövde' }, { op: 'mirror', part: 'gövde', plane: 'y', at: 30 }])).toBe('');
    expect(p.parts.slice(-2).map((x) => x.name)).toEqual(['gövde kopya 2', 'gövde ayna 2']);
    // Grup kopyası/aynası: üye adı yeni grubun adıyla çakışmaz
    expect(errs([{ op: 'duplicate', part: 'teker', new_name: 'lastik kopya' }])).toBe('');
    expect(p.groups!.some((g) => g.name === 'lastik kopya')).toBe(true);
    expect(p.parts.filter((x) => x.group === 'lastik kopya').map((x) => x.name)).toEqual(['lastik kopya 2']);
    // group işlemi mevcut grubu güncellemeye devam eder (üyeler, pivot)
    expect(errs([{ op: 'group', name: 'teker', parts: ['lastik', 'gövde'], pivot: { x: 1, y: 2, z: 3 } }])).toBe('');
    expect(p.parts.filter((x) => x.group === 'teker').map((x) => x.name)).toEqual(['gövde', 'lastik']);
    expect(p.groups!.find((g) => g.name === 'teker')!.pivot).toEqual({ x: 1, y: 2, z: 3 });
    expect(errs([{ op: 'set_pivot', group: 'teker', pivot: { x: 0, y: 0, z: 0 } }])).toBe('');
    // Tüm adlar (parça + grup) katlanmış biçimde benzersiz
    const all = [...p.parts.map((x) => x.name), ...p.groups!.map((g) => g.name)].map((s) => s.toLocaleLowerCase('tr'));
    expect(new Set(all).size).toBe(all.length);
  });

  it('parseProject grup onarımı: bilinmeyen gruba üyelik, yinelenen grup adı, bozuk pivot, üyesiz/adsız grup', () => {
    const part = (id: string, group: unknown) => ({ id, name: id, shape: 'box', group });
    const raw = {
      format: 'p3d',
      version: 1,
      name: 'onarım',
      parts: [part('a', 'teker'), part('b', 'yok'), part('c', 'Teker'), part('d', 'kol'), part('e', 42)],
      groups: [
        { name: ' teker ', pivot: { x: 'a', y: null, z: 1e9 } }, // ad kırpılır; sayı olmayan → 0, sınır ±1e5
        { name: 'Teker', pivot: { x: 1, y: 2, z: 3 } }, // katlanmış adı yineleniyor → atlanır (üyesi 'c' gruptan düşer)
        { name: 'kol', pivot: 'bozuk' }, // pivot nesne değil → orijin
        { name: 'boş', pivot: { x: 1, y: 1, z: 1 } }, // üyesiz → atılır
        { name: '', pivot: {} },
        null,
        'x',
        { pivot: { x: 1, y: 1, z: 1 } },
      ],
    };
    const p = parseProject(raw);
    expect(p.groups).toEqual([
      { name: 'teker', pivot: { x: 0, y: 0, z: 1e5 } },
      { name: 'kol', pivot: { x: 0, y: 0, z: 0 } },
    ]);
    expect(p.parts.map((x) => [x.name, x.group])).toEqual([
      ['a', 'teker'],
      ['b', undefined],
      ['c', undefined],
      ['d', 'kol'],
      ['e', undefined],
    ]);
    expect(p.parts.filter((x) => 'group' in x).map((x) => x.name)).toEqual(['a', 'd']);
    expect(parseProject(JSON.parse(projectToJson(p)))).toEqual(p); // onarılmış dosya kararlı
    // Onarılmış gruplar işlem görür
    expect(applyOps(p, [{ op: 'move', part: 'teker', dx: 1, dy: 0, dz: 0 }], null).errors).toEqual([]);
    expect(p.groups![0].pivot).toEqual({ x: 1, y: 0, z: 1e5 });
    // groups dizi değilse yok sayılır; üyelikler düşer
    const q = parseProject({ ...raw, groups: { teker: { pivot: { x: 0, y: 0, z: 0 } } } });
    expect('groups' in q).toBe(false);
    expect(q.parts.every((x) => !('group' in x))).toBe(true);
  });

  it('update ile grup rengi ve görünürlüğü; diğer alanlar reddedilir', () => {
    const p = project(wheel());
    applyOps(p, [{ op: 'update', part: 'teker', color: '#112233', visible: false }], null);
    expect(p.parts.filter((x) => x.group === 'teker').every((x) => x.color === '#112233' && !x.visible)).toBe(true);
    expect(byName(p, 'gövde').visible).toBe(true);
    const r = applyOps(p, [{ op: 'update', part: 'teker', params: [{ name: 'height', value: 3 }] }], null);
    expect(r.errors.join(' ')).toMatch(/yalnızca renk, görünürlük ve saydamlık/);
  });
});

describe('duplicate count', () => {
  it('count kopya, kaydırma birikerek; offset yoksa hata; adlar', () => {
    const p = project([box('çıta', 2, 20, 2, { x: 0, y: 0, z: 1 })]);
    const r = applyOps(p, [{ op: 'duplicate', part: 'çıta', offset: { x: 5, y: 0, z: 0 }, count: 3 }], null);
    expect(r.errors).toEqual([]);
    expect(p.parts.map((x) => [x.name, x.position.x])).toEqual([
      ['çıta', 0],
      ['çıta kopya', 5],
      ['çıta kopya 2', 10],
      ['çıta kopya 3', 15],
    ]);
    applyOps(p, [{ op: 'duplicate', part: 'çıta', new_name: 'dilim', offset: { x: 0, y: 0, z: 3 }, count: 2 }], null);
    expect(p.parts.slice(-2).map((x) => [x.name, x.position.z])).toEqual([
      ['dilim 1', 4],
      ['dilim 2', 7],
    ]);
    expect(applyOps(p, [{ op: 'duplicate', part: 'çıta', count: 2 }], null).errors.join(' ')).toMatch(/offset/);
    expect(applyOps(p, [{ op: 'duplicate', part: 'çıta', offset: { x: 1, y: 0, z: 0 }, count: 2.5 }], null).errors.join(' ')).toMatch(/count/);
    const n = p.parts.length;
    applyOps(p, [{ op: 'duplicate', part: 'çıta', count: 0 }], null); // 0 = tek kopya
    expect(p.parts.length).toBe(n + 1);
  });

  it('normalizeLlmOp: count 0/1 opsiyonel alana çevrilir', () => {
    expect(normalizeLlmOp({ op: 'duplicate', part: 'a', new_name: '', offset: null, count: 0 })).toEqual({ op: 'duplicate', part: 'a' });
    expect(normalizeLlmOp({ op: 'duplicate', part: 'a', new_name: '', offset: null, count: 1 })).toEqual({ op: 'duplicate', part: 'a' });
    expect(normalizeLlmOp({ op: 'duplicate', part: 'a', new_name: 'b', offset: { x: 1, y: 0, z: 0 }, count: 4 })).toEqual({
      op: 'duplicate',
      part: 'a',
      new_name: 'b',
      offset: { x: 1, y: 0, z: 0 },
      count: 4,
    });
    expect(normalizeLlmOp({ op: 'mirror', part: 'a', plane: 'y', at: null, name: '' })).toEqual({ op: 'mirror', part: 'a', plane: 'y' });
  });
});

// ---------------------------------------------------------------------------

describe('ayna', () => {
  const L: [number, number][] = [[0, 0], [30, 0], [30, 6], [6, 6], [6, 20], [0, 20]];
  const sq = (h: number, dx = 0): [number, number][] => [[-h + dx, -h], [h + dx, -h], [h + dx, h], [-h + dx, h]];
  const hex = (r: number, dx: number): [number, number][] =>
    Array.from({ length: 6 }, (_, i) => [Number((dx + r * Math.cos((Math.PI * i) / 3 + 0.3)).toFixed(4)), Number((r * Math.sin((Math.PI * i) / 3 + 0.3)).toFixed(4))]);
  const geomOps: [string, Op][] = [
    ['box', box('box', 10, 6, 4, { x: 0, y: 0, z: 0 })],
    ['cylinder', cyl('cylinder', 10, 6, { x: 0, y: 0, z: 0 })],
    ['tube', { op: 'create', shape: 'tube', name: 'tube' }],
    ['cone', { op: 'create', shape: 'cone', name: 'cone', params: [{ name: 'topDiameter', value: 6 }] }],
    ['sphere', { op: 'create', shape: 'sphere', name: 'sphere' }],
    ['torus', { op: 'create', shape: 'torus', name: 'torus' }],
    ['prism', { op: 'create', shape: 'prism', name: 'prism', params: [{ name: 'sides', value: 5 }] }],
    ['extrude', { op: 'create', shape: 'extrude', name: 'extrude', geom: { kind: 'extrude', axis: 'x', profile: L, holes: [[[1, 1], [4, 1], [4, 4]]] } }],
    ['extrude frame', { op: 'create', shape: 'extrude', name: 'extrude frame', geom: { kind: 'extrude', axis: 'z', profile: [[5, 0], [5, 8], [-3, 8], [-3, 0]], frame: 1, open: true } }],
    ['revolve', { op: 'create', shape: 'revolve', name: 'revolve', geom: { kind: 'revolve', axis: 'y', profile: [[0, 0], [5, 0], [5, 10], [2, 14], [0, 14]] } }],
    [
      'loft',
      {
        op: 'create',
        shape: 'loft',
        name: 'loft',
        geom: { kind: 'loft', axis: 'y', sections: [{ at: 0, points: sq(5) }, { at: 8, points: sq(3, 2) }, { at: 12, points: [[3, 1]] }], smooth: true, sharp: [0, 1] } as PartGeom,
      },
    ],
    // Farklı nokta sayılı kesitler (kare → altıgen; karede alttaki iki nokta ortaya eşit uzak): kopyada ortak sayıya örneklenir
    [
      'loft 4/6',
      {
        op: 'create',
        shape: 'loft',
        name: 'loft 4/6',
        geom: { kind: 'loft', axis: 'z', sections: [{ at: 0, points: sq(5) }, { at: 10, points: hex(4, 1) }] } as PartGeom,
      },
    ],
    [
      'loft 4/6 yumuşak',
      {
        op: 'create',
        shape: 'loft',
        name: 'loft 4/6 yumuşak',
        geom: { kind: 'loft', axis: 'x', sections: [{ at: 0, points: hex(4, 0) }, { at: 6, points: sq(5, 1) }, { at: 14, points: hex(3, 2) }], smooth: true } as PartGeom,
      },
    ],
    ['hull', { op: 'create', shape: 'hull', name: 'hull' }],
    // Süpürme: 3B yol (yay + gönye), asimetrik profil 'up' çerçevesinde (köşeler arası burulan dörtgenler: köşegen seçimi)
    [
      'sweep',
      {
        op: 'create',
        shape: 'sweep',
        name: 'sweep',
        geom: { kind: 'sweep', path: [[0, 0, 0], [30, 0, 4, 5], [30, 20, 10], [5, 25, 16]], profile: [[-2, 0], [3, 0], [3, 4], [-3, 4], [-3, 1]] },
      },
    ],
    // Yuvarlak, içi boş, açık 3B boru (rmf, son uç up'a hizalı) ve kapalı 3B boru (dikişte halka indisi kayar; 8 kenar)
    [
      'sweep rmf',
      { op: 'create', shape: 'sweep', name: 'sweep rmf', resolution: 8, geom: { kind: 'sweep', path: [[0, 0, 0], [30, 0, 4], [30, 20, 10], [5, 25, 16]], bend: 5, diameter: 4, innerDiameter: 2 } },
    ],
    [
      'sweep kapalı',
      {
        op: 'create',
        shape: 'sweep',
        name: 'sweep kapalı',
        resolution: 8,
        geom: { kind: 'sweep', path: [[0, 0, 0], [40, 0, 0], [40, 30, 20], [0, 30, 40], [0, 0, 60]], closed: true, bend: 8, diameter: 6 },
      },
    ],
  ];

  /** Her köşenin yansıması öbür ağda bir köşeye denk gelir. */
  function sameUnderReflection(a: Float32Array, b: Float32Array, plane: 'x' | 'y' | 'z', at: number, tol: number) {
    const k = { x: 0, y: 1, z: 2 }[plane];
    let worst = 0;
    for (let i = 0; i < a.length; i += 3) {
      const r = [a[i], a[i + 1], a[i + 2]];
      r[k] = 2 * at - r[k];
      let best = Infinity;
      for (let j = 0; j < b.length; j += 3) best = Math.min(best, Math.hypot(r[0] - b[j], r[1] - b[j + 1], r[2] - b[j + 2]));
      worst = Math.max(worst, best);
    }
    expect(worst).toBeLessThan(tol);
  }

  /**
   * Yüzey de yansımış: kopyanın her üçgeninin ağırlık merkezi, yansıtılınca özgün yüzeyin üstünde. Köşeler aynı olsa da
   * bükülmüş dörtgen öbür köşegenden bölünürse merkez yüzeyden ayrılır (düzlemsel kapakta bölünüş farkı önemsizdir).
   */
  function onReflectedSurface(a: { pos: Float32Array; tris: number[] }, b: { pos: Float32Array; tris: number[] }, plane: 'x' | 'y' | 'z', at: number, tol: number) {
    const k = { x: 0, y: 1, z: 2 }[plane];
    const v = (m: typeof a, i: number) => new THREE.Vector3(m.pos[3 * i], m.pos[3 * i + 1], m.pos[3 * i + 2]);
    const tris = Array.from({ length: a.tris.length / 3 }, (_, t) => new THREE.Triangle(v(a, a.tris[3 * t]), v(a, a.tris[3 * t + 1]), v(a, a.tris[3 * t + 2])));
    const q = new THREE.Vector3();
    let worst = 0;
    for (let t = 0; t < b.tris.length; t += 3) {
      const c = v(b, b.tris[t]).add(v(b, b.tris[t + 1])).add(v(b, b.tris[t + 2])).divideScalar(3);
      c.setComponent(k, 2 * at - c.getComponent(k));
      let best = Infinity;
      for (const tri of tris) best = Math.min(best, tri.closestPointToPoint(c, q).distanceTo(c));
      worst = Math.max(worst, best);
    }
    expect(worst, 'yüzey yansımış').toBeLessThan(tol);
  }

  /**
   * exact: köşeler birebir yansımış, hacim eşit (loft dahil: aynalanmış loft yan dörtgenleri öbür köşegenden böler).
   * hull: örtük yüzey ağı tam simetrik değil (kenar ~1 mm), aynı ağ döndürülür.
   */
  function checkMirror(p: Project, orig: Part, copy: Part, plane: 'x' | 'y' | 'z', at: number, mode: 'exact' | 'hull') {
    const a = worldMesh(p, orig);
    const b = worldMesh(p, copy);
    const cb = closed(b.pos, b.tris);
    expect(cb.bad, `${orig.shape}: kapalı`).toBe(0);
    expect(cb.vol / closed(a.pos, a.tris).vol, `${orig.shape}: hacim`).toBeCloseTo(1, 5);
    const ba = partBox(orig, p.settings.resolution);
    const bb = partBox(copy, p.settings.resolution);
    const tol = mode === 'hull' ? 0.6 : 2e-3;
    const near = (x: number, y: number, what: string) => expect(Math.abs(x - y), `${orig.shape} ${what}`).toBeLessThan(tol);
    near(bb.min[plane], 2 * at - ba.max[plane], `min ${plane}`);
    near(bb.max[plane], 2 * at - ba.min[plane], `max ${plane}`);
    for (const o of (['x', 'y', 'z'] as const).filter((x) => x !== plane)) {
      near(bb.min[o], ba.min[o], `min ${o}`);
      near(bb.max[o], ba.max[o], `max ${o}`);
    }
    if (mode !== 'hull') {
      expect(b.pos.length).toBe(a.pos.length);
      sameUnderReflection(a.pos, b.pos, plane, at, 2e-3);
    }
    if (orig.shape === 'loft' || orig.shape === 'sweep') onReflectedSurface(a, b, plane, at, 2e-3);
    // det(R') = +1: geçerli döndürme
    expect(new THREE.Matrix4().extractRotation(partMatrix(copy)).determinant()).toBeCloseTo(1, 6);
  }

  it.each(geomOps)('%s: aynalanmış kopya — hacim aynı, kutu ve köşeler yansımış, ağ kapalı (döndürülmüş ve düz, üç düzlem)', (label, op) => {
    const mode = label === 'hull' ? 'hull' : 'exact';
    for (const rotation of [{ x: 20, y: 35, z: 50 }, { x: 0, y: 0, z: 0 }]) {
      const p = project([{ ...(op as Extract<Op, { op: 'create' }>), position: { x: 3, y: -4, z: 12 }, rotation }]);
      const orig = byName(p, label);
      for (const [plane, at] of [['x', 7], ['y', -2], ['z', 0]] as const) {
        const r = applyOps(p, [{ op: 'mirror', part: label, plane, at, name: `${label} ${plane}` }], null);
        expect(r.errors).toEqual([]);
        checkMirror(p, orig, byName(p, `${label} ${plane}`), plane, at, mode);
      }
    }
  });

  it('döndürülmemiş parça simetri ekseninde aynalanınca döndürme değişmez', () => {
    const p = project([box('k', 10, 6, 4, { x: 20, y: 5, z: 2 }), cyl('s', 8, 4, { x: 0, y: 20, z: 2 })]);
    applyOps(p, [{ op: 'mirror', part: 'k', plane: 'x', at: 0 }, { op: 'mirror', part: 's', plane: 'y', at: 0 }], null);
    expect(byName(p, 'k ayna').rotation).toEqual({ x: 0, y: 0, z: 0 });
    expect(byName(p, 'k ayna').position).toEqual({ x: -20, y: 5, z: 2 });
    // silindir yerel y'de simetri adayı değil (tek segment sayısı); x'te aynalanır, Z'de 180° döner — aynı şekil
    expect(byName(p, 's ayna').position).toEqual({ x: 0, y: -20, z: 2 });
  });

  it('mesh: x negatif + sarım ters yeni ağ; aynanın aynası özgün ağdır', () => {
    const src = project([{ op: 'create', shape: 'extrude', name: 'L', geom: { kind: 'extrude', axis: 'z', profile: L }, position: { x: 0, y: 0, z: 0 } }]);
    const m = worldMesh(src, src.parts[0]);
    const asset = makeAsset('L ağı', m.pos, Uint32Array.from(m.tris));
    const p = project([{ op: 'import_mesh', asset, name: 'ağ', position: { x: 5, y: 0, z: 10 } }]);
    applyOps(p, [{ op: 'rotate', part: 'ağ', axis: 'z', degrees: 30 }], null);
    const r = applyOps(p, [{ op: 'mirror', part: 'ağ', plane: 'y', at: 3 }], null);
    expect(r.errors).toEqual([]);
    const copy = byName(p, 'ağ ayna');
    // z'de 30° döndürülmüş parça, y düzlemi: yerel y ekseni normale en yakın
    expect(copy.geom).toEqual({ kind: 'mesh', asset: `${asset.id}_my` });
    expect(getAsset(`${asset.id}_my`)!.triangles).toBe(asset.triangles);
    checkMirror(p, byName(p, 'ağ'), copy, 'y', 3, 'exact');
    applyOps(p, [{ op: 'mirror', part: 'ağ ayna', plane: 'y', at: 0, name: 'geri' }], null);
    expect(byName(p, 'geri').geom).toEqual({ kind: 'mesh', asset: asset.id });
  });

  it.each([7, 9, 13])('ilkel şekiller tek segment sayısında (%i) birebir aynalanır', (seg) => {
    const prims = ['cylinder', 'tube', 'cone', 'sphere', 'torus', 'prism'];
    for (const [label, op] of geomOps.filter(([l]) => prims.includes(l))) {
      for (const rotation of [{ x: 20, y: 35, z: 50 }, { x: 0, y: 0, z: 0 }]) {
        const create = { ...(op as Extract<Op, { op: 'create' }>), position: { x: 3, y: -4, z: 12 }, rotation };
        if (label === 'prism') create.params = [{ name: 'sides', value: seg }];
        const p = project([create], seg);
        for (const [plane, at] of [['x', 7], ['y', -2], ['z', 0]] as const) {
          const r = applyOps(p, [{ op: 'mirror', part: label, plane, at, name: `${label} ${plane}` }], null);
          expect(r.errors).toEqual([]);
          checkMirror(p, byName(p, label), byName(p, `${label} ${plane}`), plane, at, 'exact');
        }
      }
    }
  });

  it('loft aynası: farklı nokta sayısı ortak sayıya örneklenir, mirrored işareti; aynanın aynası özgün ağ; dosyada korunur', () => {
    const p = project([
      { op: 'create', shape: 'loft', name: 'geçiş', geom: { kind: 'loft', axis: 'z', sections: [{ at: 0, points: sq(5) }, { at: 10, points: hex(4, 1) }] }, position: { x: 0, y: 20, z: 0 } },
      { ...(geomOps.find(([l]) => l === 'loft')![1] as Extract<Op, { op: 'create' }>), position: { x: 30, y: 20, z: 6 } },
    ]);
    const r = applyOps(
      p,
      [
        { op: 'mirror', part: 'geçiş', plane: 'y', at: 0, name: 'geçiş sağ' },
        { op: 'mirror', part: 'geçiş sağ', plane: 'y', at: 0, name: 'geçiş geri' },
        { op: 'mirror', part: 'loft', plane: 'y', at: 0, name: 'loft sağ' },
        { op: 'mirror', part: 'loft sağ', plane: 'y', at: 0, name: 'loft geri' },
      ],
      null,
    );
    expect(r.errors).toEqual([]);
    const geom = (name: string) => byName(p, name).geom as LoftGeom;
    expect(geom('geçiş').mirrored).toBeUndefined();
    expect(geom('geçiş sağ').mirrored).toBe(true);
    expect(geom('geçiş sağ').sections.map((s) => s.points.length)).toEqual([6, 6]);
    expect(geom('geçiş geri').mirrored).toBeUndefined();
    // Eşit nokta sayısında aynanın aynası özgün geometrinin kendisi (sharp indisleri dahil)
    expect(geom('loft sağ').sharp).toEqual([0, 3]);
    expect(geom('loft geri')).toEqual(geom('loft'));
    // Farklı sayıda: kesitler örneklenmiş kalır ama ağ özgünle aynı (köşe köşe)
    const a = worldMesh(p, byName(p, 'geçiş'));
    const b = worldMesh(p, byName(p, 'geçiş geri'));
    expect(b.tris).toEqual(a.tris);
    expect(Math.max(...a.pos.map((v, i) => Math.abs(v - b.pos[i])))).toBeLessThan(1e-5);
    expect(parseProject(JSON.parse(projectToJson(p)))).toEqual(p);
  });

  it('grup aynası: yeni grup, pivot yansır, üye adları önekle; tek parçanın aynası gruba girmez', () => {
    const p = project([
      cyl('sol_lastik', 16, 6, { x: 10, y: 20, z: 8 }, { rotation: { x: 90, y: 0, z: 0 } }),
      box('sol_cıvata', 2, 2, 2, { x: 14, y: 24, z: 8 }),
      { op: 'group', name: 'sol', parts: ['sol_lastik', 'sol_cıvata'], pivot: { x: 10, y: 20, z: 8 } },
    ]);
    const r = applyOps(p, [{ op: 'mirror', part: 'sol', plane: 'y', at: 0, name: 'sag' }], null);
    expect(r.errors).toEqual([]);
    expect(p.groups!.map((g) => [g.name, g.pivot])).toEqual([
      ['sol', { x: 10, y: 20, z: 8 }],
      ['sag', { x: 10, y: -20, z: 8 }],
    ]);
    expect(p.parts.filter((x) => x.group === 'sag').map((x) => x.name)).toEqual(['sag_lastik', 'sag_cıvata']);
    expect(byName(p, 'sag_cıvata').position).toEqual({ x: 14, y: -24, z: 8 });
    expect(byName(p, 'sag_cıvata').rotation).toEqual({ x: 0, y: 0, z: 0 });
    expect(byName(p, 'sag_lastik').rotation).toEqual({ x: 90, y: 0, z: 0 });
    checkMirror(p, byName(p, 'sol_lastik'), byName(p, 'sag_lastik'), 'y', 0, 'exact');
    applyOps(p, [{ op: 'mirror', part: 'sol_cıvata', plane: 'x', at: 0 }], null);
    expect(byName(p, 'sol_cıvata ayna').group).toBeUndefined();
    expect(applyOps(p, [{ op: 'mirror', part: 'sol', plane: 'w' as never }], null).errors.join(' ')).toMatch(/düzlemi/);
  });
});

// ---------------------------------------------------------------------------

describe('check: oyun profili', () => {
  it('print davranışı değişmedi: ince parça ve tabla teması yalnızca print; game bunları atlar', () => {
    const p = project([box('levha', 10, 10, 0.5, { x: 0, y: 0, z: 10 })]);
    const print = checkProject(p);
    expect(checkProject(p, { profile: 'print' })).toEqual(print);
    expect(print.map((i) => i.message).join(' ')).toMatch(/0\.50 mm kalınlığında/);
    expect(print.map((i) => i.message).join(' ')).toMatch(/tablaya değmiyor/);
    expect(checkProject(p, { profile: 'game' })).toEqual([]);
  });

  it('üçgen bütçesi aşılınca uyarı ve parça başına dağılım', () => {
    const p = project(
      [
        { op: 'create', shape: 'sphere', name: 'küre', params: [{ name: 'diameter', value: 20 }], position: { x: 0, y: 0, z: 10 } },
        box('kutu', 10, 10, 10, { x: 30, y: 0, z: 5 }),
      ],
      48,
    );
    const tris = p.parts.map((x) => worldMesh(p, x).tris.length / 3);
    const total = tris[0] + tris[1];
    expect(checkProject(p, { profile: 'game' })).toEqual([]); // varsayılan 20000
    const issues = checkProject(p, { profile: 'game', maxTris: 1000 });
    expect(issues).toHaveLength(1);
    expect(issues[0].level).toBe('uyarı');
    expect(issues[0].message).toContain(`Toplam ${total.toLocaleString('tr-TR')} üçgen`);
    expect(issues[0].message).toMatch(/küre [\d.]+, kutu 12/);
  });

  it('bozuk (alanı ~0) üçgenleri bulur; z-fighting oyun profilinde de hata', () => {
    // Dörtyüzlü + doğrusal köşeli (alanı sıfır) bir üçgen
    const pos = new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10, 5, 0, 0]);
    const idx = new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3, 0, 4, 1]);
    const p = project([{ op: 'import_mesh', asset: makeAsset('bozuk', pos, idx), name: 'bozuk', position: { x: 0, y: 0, z: 5 } }]);
    const issues = checkProject(p, { profile: 'game' });
    expect(issues.map((i) => i.message).join(' ')).toMatch(/'bozuk': 1 bozuk/);
    const q = project([box('zemin', 20, 20, 2, { x: 0, y: 0, z: 1 }), box('levha', 10, 10, 2, { x: 0, y: 0, z: 1 })]);
    expect(checkProject(q, { profile: 'game' }).some((i) => i.level === 'hata' && /z-fighting/.test(i.message))).toBe(true);
  });

  it('z-fighting: 45° yüzlerde izdüşüm kova normalinden — uzak parçalar çakışık sayılmaz, gerçek çakışma bulunur', () => {
    // 12 segmentte silindir ve borunun 45° (|nx| = |ny|) yan yüzleri aynı kovaya düşer; aralarında 35 mm boşluk var.
    const tube: Op = { op: 'create', shape: 'tube', name: 'boru', params: [{ name: 'height', value: 20 }], position: { x: 0, y: -25, z: 10 } };
    const p = project([cyl('silindir', 20, 20, { x: -25, y: 0, z: 10 }), tube], 12);
    expect(checkProject(p).filter((i) => /z-fighting/.test(i.message))).toEqual([]);
    expect(checkProject(p, { profile: 'game' })).toEqual([]);
    // Aynı iki parça üst üste (borunun dış yüzü silindirin yan yüzüyle çakışık): hata sürer
    const q = project([cyl('silindir', 20, 20, { x: 0, y: 0, z: 10 }), { ...tube, position: { x: 0, y: 0, z: 10 } } as Op], 12);
    expect(checkProject(q).some((i) => i.level === 'hata' && /z-fighting/.test(i.message))).toBe(true);
  });
});
