import { faceCount, scaledNormal, type Mesh } from './mesh';

/** Tolerancia de soldadura: 0,1 mm. Une vértices duplicados en las costuras de textura. */
const WELD = 1e-4;

/** Une vértices coincidentes (promediando su color) y descarta triángulos degenerados. */
export function weld(mesh: Mesh): Mesh {
  const { positions: p, colors, triangles } = mesh;
  const n = p.length / 3;
  // Tabla hash abierta sobre enteros: un Map con claves de texto es lento con un millón de vértices.
  const size = 2 ** Math.ceil(Math.log2(n * 2 + 1));
  const table = new Int32Array(size).fill(-1);
  const cells = new Int32Array(n * 3);
  const remap = new Uint32Array(n);
  const merged = new Uint32Array(n);
  const outPositions = new Float32Array(n * 3);
  const outColors = new Float32Array(n * 3);
  let count = 0;
  for (let v = 0; v < n; v++) {
    const x = Math.round(p[v * 3] / WELD);
    const y = Math.round(p[v * 3 + 1] / WELD);
    const z = Math.round(p[v * 3 + 2] / WELD);
    let slot = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & (size - 1);
    let target = table[slot];
    while (target >= 0 && (cells[target * 3] !== x || cells[target * 3 + 1] !== y || cells[target * 3 + 2] !== z)) {
      slot = (slot + 1) & (size - 1);
      target = table[slot];
    }
    if (target < 0) {
      target = count++;
      table[slot] = target;
      cells.set([x, y, z], target * 3);
      outPositions.set([p[v * 3], p[v * 3 + 1], p[v * 3 + 2]], target * 3);
    }
    remap[v] = target;
    merged[target]++;
    for (let c = 0; c < 3; c++) {
      outColors[target * 3 + c] += (colors[v * 3 + c] - outColors[target * 3 + c]) / merged[target];
    }
  }
  const welded: Mesh = {
    positions: outPositions.slice(0, count * 3),
    colors: outColors.slice(0, count * 3),
    triangles: triangles.map((v) => remap[v]),
  };
  const t = welded.triangles;
  return keepFaces(welded, (f) => t[f * 3] !== t[f * 3 + 1] && t[f * 3 + 1] !== t[f * 3 + 2] && t[f * 3] !== t[f * 3 + 2]);
}

/** Una parte alejada de la principal se conserva solo si tiene al menos esta fracción de su superficie. */
const DISTANT_AREA = 0.1;

/**
 * Quita piezas sueltas cuya caja envolvente tenga una diagonal menor a la indicada, y las que estén a
 * más de esa distancia de la parte principal (reflejos, cosas vistas por una puerta) si son menores.
 */
export function removeFragments(mesh: Mesh, minDiagonal: number): Mesh {
  const { positions: p, triangles: t } = mesh;
  const parent = new Uint32Array(p.length / 3).map((_, i) => i);
  const root = (v: number) => {
    while (parent[v] !== v) {
      parent[v] = parent[parent[v]];
      v = parent[v];
    }
    return v;
  };
  for (let i = 0; i < t.length; i += 3) {
    parent[root(t[i])] = root(t[i + 1]);
    parent[root(t[i + 1])] = root(t[i + 2]);
  }
  const boxes = new Map<number, number[]>();
  for (let v = 0; v < parent.length; v++) {
    const key = root(v);
    let box = boxes.get(key);
    if (!box) boxes.set(key, (box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]));
    for (let axis = 0; axis < 3; axis++) {
      box[axis] = Math.min(box[axis], p[v * 3 + axis]);
      box[axis + 3] = Math.max(box[axis + 3], p[v * 3 + axis]);
    }
  }
  const areas = new Map<number, number>();
  for (let f = 0; f < faceCount(mesh); f++) {
    const key = root(t[f * 3]);
    areas.set(key, (areas.get(key) ?? 0) + Math.hypot(...scaledNormal(mesh, f)));
  }
  let main = -1;
  for (const [key, area] of areas) if (main < 0 || area > areas.get(main)!) main = key;
  const mainBox = boxes.get(main);
  const kept = new Set<number>();
  for (const [key, area] of areas) {
    const box = boxes.get(key)!;
    const diagonal = Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]);
    const gap = Math.hypot(...[0, 1, 2].map((axis) => Math.max(0, box[axis] - mainBox![axis + 3], mainBox![axis] - box[axis + 3])));
    if (diagonal >= minDiagonal && (gap <= minDiagonal || area >= DISTANT_AREA * areas.get(main)!)) kept.add(key);
  }
  return keepFaces(mesh, (f) => kept.has(root(t[f * 3])));
}

/** Conserva las caras elegidas y compacta los vértices que quedan en uso. */
export function keepFaces(mesh: Mesh, keep: (face: number) => boolean): Mesh {
  const remap = new Int32Array(mesh.positions.length / 3).fill(-1);
  const positions = new Float32Array(mesh.positions.length);
  const colors = new Float32Array(mesh.colors.length);
  const triangles = new Uint32Array(mesh.triangles.length);
  let vertices = 0;
  let size = 0;
  for (let f = 0; f < faceCount(mesh); f++) {
    if (!keep(f)) continue;
    for (let i = f * 3; i < f * 3 + 3; i++) {
      const v = mesh.triangles[i];
      if (remap[v] < 0) {
        for (let c = 0; c < 3; c++) {
          positions[vertices * 3 + c] = mesh.positions[v * 3 + c];
          colors[vertices * 3 + c] = mesh.colors[v * 3 + c];
        }
        remap[v] = vertices++;
      }
      triangles[size++] = remap[v];
    }
  }
  return {
    positions: positions.slice(0, vertices * 3),
    colors: colors.slice(0, vertices * 3),
    triangles: triangles.slice(0, size),
  };
}
