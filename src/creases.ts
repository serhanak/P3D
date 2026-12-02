// Sert kenarlar (BoltRush #31): gölgelemede iki yanındaki yüzlerin normali, aradaki açı kırılım eşiğinden küçük olsa da
// ortalanmayan kenarlar — loft'un `sharp` noktalarından geçen boyuna çizgiler. İndisli ağın köşe çiftleri olarak
// `geometry.userData.hardEdges`'te taşınır: üretici yazar (geom.ts → loftRaw), delik boolean'ının sonucuna konumla eşlenir
// (carryHardEdges), GLB yumuşak normali (gltf.ts) ve görünümün kırılımlı gölgelemesi (creasedNormals) okur. Sert kenarı
// olmayan ağların normalleri değişmez.
import * as THREE from 'three';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';

const KEY = 'hardEdges';

/** Ağın sert kenarları (köşe çiftleri, düz dizi); yoksa undefined. */
export function hardEdgesOf(g: THREE.BufferGeometry): number[] | undefined {
  const h = g.userData[KEY] as unknown;
  return Array.isArray(h) && h.length ? (h as number[]) : undefined;
}

export function setHardEdges(g: THREE.BufferGeometry, pairs: number[]): void {
  if (pairs.length) g.userData[KEY] = pairs;
  else delete g.userData[KEY];
}

/** Yönsüz kenar anahtarı (köşe indisleri < 2^26). */
export const edgeKey = (a: number, b: number) => (a < b ? a * 67108864 + b : b * 67108864 + a);

export const edgeKeySet = (pairs: ArrayLike<number>) => {
  const s = new Set<number>();
  for (let i = 0; i + 1 < pairs.length; i += 2) s.add(edgeKey(pairs[i], pairs[i + 1]));
  return s;
};

/** Köşe → değen üçgenler (CSR). */
export function incidence(tris: ArrayLike<number>, nv: number): { start: Uint32Array; faces: Uint32Array } {
  const start = new Uint32Array(nv + 1);
  for (let i = 0; i < tris.length; i++) start[tris[i] + 1]++;
  for (let i = 0; i < nv; i++) start[i + 1] += start[i];
  const fill = start.slice(0, nv);
  const faces = new Uint32Array(tris.length);
  for (let i = 0; i < tris.length; i++) faces[fill[tris[i]]++] = Math.floor(i / 3);
  return { start, faces };
}

/**
 * `v` köşesinin yelpazeleri: v'ye değen üçgenler (`faces`), v'den çıkan ortak kenarlar üzerinden bağlı öbeklere ayrılır. Sert kenar
 * geçilmez; `joins(f, g)` yanlışsa (iki komşu yüz arası kırılım) o kenar da geçilmez — yoksa yelpaze sert kenarın öbür yanına uç
 * kapağı gibi dik bir yüzün üstünden dolaşıp ulaşırdı. Dönen: üçgen → öbeğinin üçgenleri (O(D); D = köşenin derecesi).
 */
export function fanGroups(
  v: number,
  faces: ArrayLike<number>,
  tris: ArrayLike<number>,
  hard: Set<number>,
  joins: (f: number, g: number) => boolean,
): Map<number, number[]> {
  const others = (f: number): [number, number] => {
    const [a, b, c] = [tris[3 * f], tris[3 * f + 1], tris[3 * f + 2]];
    return a === v ? [b, c] : b === v ? [c, a] : [a, b];
  };
  // v'den çıkan kenar (öbür ucu w) → o kenarı taşıyan üçgenler; sert kenarlar hiç eklenmez.
  const byEdge = new Map<number, number[]>();
  for (let i = 0; i < faces.length; i++) {
    for (const w of others(faces[i])) {
      if (hard.has(edgeKey(v, w))) continue;
      const list = byEdge.get(w);
      if (list) list.push(faces[i]);
      else byEdge.set(w, [faces[i]]);
    }
  }
  const groupOf = new Map<number, number[]>();
  for (let i = 0; i < faces.length; i++) {
    const t = faces[i];
    if (groupOf.has(t)) continue;
    const group = [t];
    groupOf.set(t, group);
    for (let q = 0; q < group.length; q++) {
      const f = group[q];
      for (const w of others(f)) {
        for (const g of byEdge.get(w) ?? []) {
          if (groupOf.has(g) || !joins(f, g)) continue;
          groupOf.set(g, group);
          group.push(g);
        }
      }
    }
  }
  return groupOf;
}

/**
 * Görünüm için kırılımlı normaller (`toCreasedNormals` ile aynı biçim: indissiz, `crease` üstü kırılımlar keskin). Sert kenarlı
 * ağda sert kenarlara değen köşelerin normali yalnızca kendi yelpazesinden (fanGroups) hesaplanır; diğer köşeler aynen kalır.
 */
export function creasedNormals(g: THREE.BufferGeometry, crease: number): THREE.BufferGeometry {
  const out = toCreasedNormals(g, crease);
  const pairs = hardEdgesOf(g);
  const index = g.getIndex();
  if (!pairs || !index) return out;
  const pos = g.getAttribute('position').array as ArrayLike<number>;
  const tris = index.array as ArrayLike<number>;
  const nt = tris.length / 3;
  // Yüz normali toCreasedNormals'taki gibi: (c − b) × (a − b), birim.
  const unit = new Float64Array(nt * 3);
  for (let f = 0; f < nt; f++) {
    const [a, b, c] = [tris[3 * f] * 3, tris[3 * f + 1] * 3, tris[3 * f + 2] * 3];
    const [v1x, v1y, v1z] = [pos[c] - pos[b], pos[c + 1] - pos[b + 1], pos[c + 2] - pos[b + 2]];
    const [v2x, v2y, v2z] = [pos[a] - pos[b], pos[a + 1] - pos[b + 1], pos[a + 2] - pos[b + 2]];
    const [nx, ny, nz] = [v1y * v2z - v1z * v2y, v1z * v2x - v1x * v2z, v1x * v2y - v1y * v2x];
    const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
    unit.set([nx * inv, ny * inv, nz * inv], 3 * f);
  }
  const dot = (f: number, h: number) => unit[3 * f] * unit[3 * h] + unit[3 * f + 1] * unit[3 * h + 1] + unit[3 * f + 2] * unit[3 * h + 2];
  const cos = Math.cos(crease);
  const hard = edgeKeySet(pairs);
  const hardV = new Set(pairs);
  const { start, faces } = incidence(tris, pos.length / 3);
  const nor = out.getAttribute('normal');
  const fans = new Map<number, Map<number, number[]>>();
  for (let t = 0; t < nt; t++) {
    for (let k = 0; k < 3; k++) {
      const v = tris[3 * t + k];
      if (!hardV.has(v)) continue;
      let fan = fans.get(v);
      if (!fan) fans.set(v, (fan = fanGroups(v, faces.subarray(start[v], start[v + 1]), tris, hard, (a, b) => dot(a, b) > cos)));
      let [x, y, z] = [0, 0, 0];
      for (const f of fan.get(t)!) {
        if (dot(t, f) <= cos) continue;
        x += unit[3 * f];
        y += unit[3 * f + 1];
        z += unit[3 * f + 2];
      }
      const inv = 1 / (Math.sqrt(x * x + y * y + z * z) || 1);
      nor.setXYZ(3 * t + k, x * inv, y * inv, z * inv);
    }
  }
  return out;
}

/** p noktasının [a, b] parçasına uzaklığı `tol`'dan küçük mü (uçlar dahil). */
function onSegment(p: ArrayLike<number>, i: number, q: ArrayLike<number>, a: number, b: number, tol: number): boolean {
  const [ax, ay, az] = [q[3 * a], q[3 * a + 1], q[3 * a + 2]];
  const [dx, dy, dz] = [q[3 * b] - ax, q[3 * b + 1] - ay, q[3 * b + 2] - az];
  const [px, py, pz] = [p[3 * i] - ax, p[3 * i + 1] - ay, p[3 * i + 2] - az];
  const l2 = dx * dx + dy * dy + dz * dz;
  const s = l2 > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy + pz * dz) / l2)) : 0;
  return Math.hypot(px - s * dx, py - s * dy, pz - s * dz) <= tol;
}

/** Ağın kutu köşegeni (tolerans ölçeği). */
function diagonal(pos: ArrayLike<number>): number {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i++) {
    const c = i % 3;
    if (pos[i] < lo[c]) lo[c] = pos[i];
    if (pos[i] > hi[c]) hi[c] = pos[i];
  }
  return pos.length ? Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) : 0;
}

/**
 * Delik boolean'ının sonucuna (`out`) kesimsiz ağın (`base`) sert kenarlarını taşır. manifold dokunmadığı köşelerin konumunu
 * bit bit korur: iki ucu da sert kenarın ucu olan kenar sert kalır. Kesimin sert çizgi üstünde açtığı yeni köşelerde kenar, iki
 * ucu da aynı sert kenarın üstündeyse serttir (tolerans kutu köşegeninin 1e-6'sı).
 */
export function carryHardEdges(base: THREE.BufferGeometry, out: THREE.BufferGeometry): void {
  const pairs = hardEdgesOf(base);
  const index = out.getIndex();
  if (!pairs || !index) return;
  const bp = base.getAttribute('position').array as ArrayLike<number>;
  const op = out.getAttribute('position').array as ArrayLike<number>;
  // Tüm temel köşeler (konumun float32 bitleriyle karma; eşitlik ayrıca denetlenir): dokunulmamış köşe segment testine girmez,
  // yalnızca kesimin açtığı yeni köşeler.
  const bits = (p: ArrayLike<number>) => new Uint32Array(Float32Array.from(p, (x) => x + 0).buffer); // −0 → +0
  const [bb, ob] = [bits(bp), bits(op)];
  const hash = (b: Uint32Array, i: number) => (Math.imul(b[3 * i], 73856093) ^ Math.imul(b[3 * i + 1], 19349663) ^ Math.imul(b[3 * i + 2], 83492791)) >>> 0;
  const buckets = new Map<number, number[]>();
  for (let v = 0; v < bb.length / 3; v++) {
    const h = hash(bb, v);
    const list = buckets.get(h);
    if (list) list.push(v);
    else buckets.set(h, [v]);
  }
  const baseVertex = (i: number) =>
    buckets.get(hash(ob, i))?.find((v) => bb[3 * v] === ob[3 * i] && bb[3 * v + 1] === ob[3 * i + 1] && bb[3 * v + 2] === ob[3 * i + 2]);
  const hard = edgeKeySet(pairs);
  const hardV = new Set(pairs);
  const segs: [number, number][] = [];
  const incident = new Map<number, number[]>();
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const s = segs.push([pairs[i], pairs[i + 1]]) - 1;
    for (const v of [pairs[i], pairs[i + 1]]) incident.set(v, [...(incident.get(v) ?? []), s]);
  }
  const tol = 1e-6 * diagonal(bp) + 1e-9;
  // Sert kenarların toleransla büyütülmüş kutuları: kutunun dışındaki yeni köşe o kenarın üstünde olamaz.
  const segBox = segs.map(([a, b]) => [0, 1, 2].flatMap((c) => [Math.min(bp[3 * a + c], bp[3 * b + c]) - tol, Math.max(bp[3 * a + c], bp[3 * b + c]) + tol]));
  const all = [0, 1, 2].flatMap((c) => [Math.min(...segBox.map((q) => q[2 * c])), Math.max(...segBox.map((q) => q[2 * c + 1]))]);
  const inBox = (q: number[], x: number, y: number, z: number) => x >= q[0] && x <= q[1] && y >= q[2] && y <= q[3] && z >= q[4] && z <= q[5];
  const nOut = op.length / 3;
  const baseOf = new Int32Array(nOut).fill(-1);
  /** Köşe sert çizginin üstünde mi (temel sert köşe ya da sert kenarın üstündeki yeni köşe). */
  const onHard = new Uint8Array(nOut);
  /** Yeni köşenin üstünde durduğu sert kenarlar (yalnızca bir kenar üstündekiler aday). */
  const segsOf = new Map<number, number[]>();
  for (let i = 0; i < nOut; i++) {
    const b = baseVertex(i);
    if (b !== undefined) {
      baseOf[i] = b;
      if (hardV.has(b)) onHard[i] = 1;
      continue;
    }
    const [x, y, z] = [op[3 * i], op[3 * i + 1], op[3 * i + 2]];
    if (!inBox(all, x, y, z)) continue;
    const on: number[] = [];
    segs.forEach(([a, c], k) => {
      if (inBox(segBox[k], x, y, z) && onSegment(op, i, bp, a, c, tol)) on.push(k);
    });
    if (on.length) {
      segsOf.set(i, on);
      onHard[i] = 1;
    }
  }
  const tris = index.array as ArrayLike<number>;
  const done = new Set<number>();
  const result: number[] = [];
  for (let t = 0; t < tris.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const [u, v] = [tris[t + k], tris[t + ((k + 1) % 3)]];
      if (!onHard[u] || !onHard[v]) continue;
      const ek = edgeKey(u, v);
      if (done.has(ek)) continue;
      done.add(ek);
      const [bu, bv] = [baseOf[u], baseOf[v]];
      if (bu >= 0 && bv >= 0) {
        if (hard.has(edgeKey(bu, bv))) result.push(u, v);
        continue;
      }
      const cand = bu >= 0 ? incident.get(bu)! : bv >= 0 ? incident.get(bv)! : segsOf.get(u)!;
      if (cand.some((s) => onSegment(op, u, bp, segs[s][0], segs[s][1], tol) && onSegment(op, v, bp, segs[s][0], segs[s][1], tol))) result.push(u, v);
    }
  }
  setHardEdges(out, result);
}

/**
 * Sonradan eklenen köşeler (`from`. köşeden sonrası; GLB gizli yüz ayıklamasının T-kavşağı onarımı) sert kenarı bölerse parçalar
 * da sert kenar olur. Dönen: genişletilmiş çift listesi.
 */
export function splitHardEdges(pos: ArrayLike<number>, from: number, pairs: number[]): number[] {
  const n = pos.length / 3;
  if (from >= n) return pairs;
  const out = pairs.slice();
  const tol = 1e-6 * diagonal(pos) + 1e-9;
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const [a, b] = [pairs[i], pairs[i + 1]];
    const [dx, dy, dz] = [pos[3 * b] - pos[3 * a], pos[3 * b + 1] - pos[3 * a + 1], pos[3 * b + 2] - pos[3 * a + 2]];
    const l2 = dx * dx + dy * dy + dz * dz;
    const on: [number, number][] = [];
    for (let w = from; w < n; w++) {
      if (!onSegment(pos, w, pos, a, b, tol)) continue;
      const s = ((pos[3 * w] - pos[3 * a]) * dx + (pos[3 * w + 1] - pos[3 * a + 1]) * dy + (pos[3 * w + 2] - pos[3 * a + 2]) * dz) / (l2 || 1);
      on.push([s, w]);
    }
    if (!on.length) continue;
    on.sort((p, q) => p[0] - q[0]);
    const chain = [a, ...on.map(([, w]) => w), b];
    for (let k = 0; k + 1 < chain.length; k++) out.push(chain[k], chain[k + 1]);
  }
  return out;
}
