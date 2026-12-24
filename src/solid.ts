import createManifold, { type Manifold, type ManifoldToplevel } from 'manifold-3d';
import wasmBase64 from 'virtual:manifold-wasm';
import { MeshoptSimplifier } from 'meshoptimizer';
import { removeFragments, weld } from './clean';
import { bounds, faceCount, ScanError, type Mesh, type Options } from './mesh';

type Vec = [number, number, number];

export interface Solid {
  /** Malla en milímetros, cerrada, apoyada en z = 0 y centrada en la cama. */
  mesh: Mesh;
  /** Volumen en cm³. */
  volume: number;
  /** Si hubo que reconstruir la superficie porque el escaneo tenía errores que no se podían cerrar. */
  rebuilt: boolean;
  /** Si se descartaron otras partes separadas de un volumen apreciable. */
  discarded: boolean;
  /** Lleva un punto del archivo al modelo: p' = filas · p + desplazamiento (matriz 3 × 4 por filas). */
  transform: number[];
}

/** Resolución de la reconstrucción: divisiones del lado mayor. Es el máximo que admite la librería. */
const REBUILD_RESOLUTION = 256;
/** Las piezas sueltas menores a esta fracción del total se descartan. */
const MIN_FRAGMENT = 0.05;

let library: Promise<ManifoldToplevel> | undefined;
function loadLibrary() {
  return (library ??= (async () => {
    const wasmBinary = Uint8Array.from(atob(wasmBase64), (c) => c.charCodeAt(0));
    // Emscripten acepta wasmBinary aunque los tipos de la librería no lo declaren.
    const module = await createManifold({ wasmBinary } as never);
    module.setup();
    return module;
  })());
}

/** Convierte el escaneo de una pieza en un sólido imprimible, en milímetros. */
export async function processPiece(scan: Mesh, options: Options): Promise<Solid> {
  const [{ Manifold, Mesh: ManifoldMesh }] = await Promise.all([loadLibrary(), MeshoptSimplifier.ready]);
  const toManifold = (mesh: Mesh): Manifold | null => {
    try {
      const solid = new Manifold(new ManifoldMesh({ numProp: 3, vertProperties: mesh.positions, triVerts: mesh.triangles }));
      return solid.status() === 'NoError' && !solid.isEmpty() ? solid : null;
    } catch {
      return null; // la superficie no encierra un volumen válido
    }
  };

  const { mesh: placed, rows } = place(scan, options);
  const extent = Math.hypot(...bounds(placed.positions).size);
  const welded = removeFragments(weld(placed), extent * MIN_FRAGMENT);
  if (faceCount(welded) === 0) throw new ScanError('No queda nada de la pieza. Revisá la escala.');

  const closed = outward(closeHoles(welded));
  let solid = toManifold(simplify(closed, options.maxFaces)) ?? toManifold(closed);
  const rebuilt = solid === null;
  if (rebuilt) {
    const triangles = MeshoptSimplifier.remesh(closed.triangles, closed.positions, 3, REBUILD_RESOLUTION);
    const remeshed = weld({
      positions: triangles,
      colors: new Float32Array(triangles.length),
      triangles: Uint32Array.from({ length: triangles.length / 3 }, (_, i) => i),
    });
    solid = toManifold(simplify(remeshed, options.maxFaces)) ?? toManifold(remeshed);
  }
  if (!solid) throw new ScanError('No se pudo cerrar la pieza como un sólido. Probá con un escaneo más completo.');

  if (options.baseCut > 0) {
    // Con la mesa marcada, z = 0 es la mesa; si no, es el punto más bajo.
    const floor = options.base ? 0 : solid.boundingBox().min[2];
    solid = solid.trimByPlane([0, 0, 1], floor + options.baseCut);
  }
  const parts = solid.decompose();
  const main = parts.reduce<Manifold | null>((a, b) => (a && a.volume() >= b.volume() ? a : b), null);
  if (!main || main.isEmpty() || main.volume() <= 0) {
    throw new ScanError('El corte de la base quitó toda la pieza. Bajá la altura o volvé a marcar la mesa.');
  }
  const { min, max } = main.boundingBox();
  const offset = [-(min[0] + max[0]) / 2, -(min[1] + max[1]) / 2, -min[2]];
  const result = main.translate(offset as Vec);
  const { vertProperties, triVerts, numProp } = result.getMesh();
  const positions = new Float32Array((vertProperties.length / numProp) * 3);
  for (let i = 0; i < positions.length; i++) positions[i] = vertProperties[Math.floor(i / 3) * numProp + (i % 3)];
  return {
    mesh: { positions, colors: new Float32Array(positions.length).fill(0.72), triangles: new Uint32Array(triVerts) },
    volume: result.volume() / 1000,
    rebuilt,
    discarded: main.volume() < 0.95 * parts.reduce((sum, part) => sum + Math.max(part.volume(), 0), 0),
    transform: rows.flatMap((row, axis) => [...row.slice(0, 3), row[3] + offset[axis]]),
  };
}

/** Pasa a milímetros con Z arriba. Si se marcó la mesa, la nivela y la pone en z = 0. */
function place(scan: Mesh, { scale, upAxis, base }: Options): { mesh: Mesh; rows: number[][] } {
  const p = scan.positions;
  let axes: Vec[] = upAxis === 'Y' ? [[1, 0, 0], [0, 0, -1], [0, 1, 0]] : [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  let height = 0;
  if (base) {
    const [a, b, c] = [0, 3, 6].map((i) => base.slice(i, i + 3) as Vec);
    let up = normalize(cross(subtract(b, a), subtract(c, a)));
    // La pieza está del lado de la mesa donde el escaneo sobresale más.
    let above = 0;
    let below = 0;
    for (let i = 0; i < p.length; i += 3) {
      const d = dot(up, [p[i] - a[0], p[i + 1] - a[1], p[i + 2] - a[2]]);
      above = Math.max(above, d);
      below = Math.max(below, -d);
    }
    if (below > above) up = up.map((v) => -v) as Vec;
    const x = normalize(cross(Math.abs(up[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0], up));
    axes = [x, cross(up, x), up];
    height = dot(up, a);
  }
  const factor = scale * 1000;
  const rows = axes.map((axis, i) => [...axis.map((v) => v * factor), i === 2 ? -height * factor : 0]);
  const positions = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += 3) {
    for (let r = 0; r < 3; r++) {
      const row = rows[r];
      positions[i + r] = row[0] * p[i] + row[1] * p[i + 1] + row[2] * p[i + 2] + row[3];
    }
  }
  return { mesh: { ...scan, positions }, rows };
}

/** Tapa cada borde abierto con un abanico de triángulos hacia su centro. */
export function closeHoles(mesh: Mesh): Mesh {
  const { positions: p, triangles: t } = mesh;
  const n = p.length / 3;
  const directed = new Set<number>();
  for (let i = 0; i < t.length; i += 3) {
    for (let k = 0; k < 3; k++) directed.add(t[i + k] * n + t[i + ((k + 1) % 3)]);
  }
  // Una arista sin su opuesta es un borde; la tapa la recorre al revés para seguir la orientación.
  const next = new Map<number, number[]>();
  for (const edge of directed) {
    const from = Math.floor(edge / n);
    const to = edge % n;
    if (!directed.has(to * n + from)) next.set(to, [...(next.get(to) ?? []), from]);
  }
  const extraPositions: number[] = [];
  const extraTriangles: number[] = [];
  for (const start of next.keys()) {
    while (next.get(start)?.length) {
      const loop = [start];
      for (let v = next.get(start)!.pop()!; v !== start; ) {
        loop.push(v);
        const following = next.get(v)?.pop();
        if (following === undefined) break; // borde mal formado: lo resolverá la reconstrucción
        v = following;
      }
      if (loop.length < 3) continue;
      const center = n + extraPositions.length / 3;
      for (let axis = 0; axis < 3; axis++) extraPositions.push(loop.reduce((sum, v) => sum + p[v * 3 + axis], 0) / loop.length);
      loop.forEach((v, i) => extraTriangles.push(v, loop[(i + 1) % loop.length], center));
    }
  }
  const positions = new Float32Array(p.length + extraPositions.length);
  positions.set(p);
  positions.set(extraPositions, p.length);
  const triangles = new Uint32Array(t.length + extraTriangles.length);
  triangles.set(t);
  triangles.set(extraTriangles, t.length);
  return { positions, triangles, colors: new Float32Array(positions.length) };
}

/** Da vuelta la malla si sus caras miran hacia adentro (volumen negativo). */
function outward(mesh: Mesh): Mesh {
  const { positions: p, triangles: t } = mesh;
  const vertex = (i: number) => [p[t[i] * 3] - p[0], p[t[i] * 3 + 1] - p[1], p[t[i] * 3 + 2] - p[2]] as Vec;
  let volume = 0;
  for (let i = 0; i < t.length; i += 3) volume += dot(vertex(i), cross(vertex(i + 1), vertex(i + 2)));
  if (volume >= 0) return mesh;
  const triangles = t.slice();
  for (let i = 0; i < t.length; i += 3) [triangles[i], triangles[i + 1]] = [t[i + 1], t[i]];
  return { ...mesh, triangles };
}

function simplify(mesh: Mesh, maxFaces: number): Mesh {
  if (faceCount(mesh) <= maxFaces) return mesh;
  const [triangles] = MeshoptSimplifier.simplify(mesh.triangles, mesh.positions, 3, maxFaces * 3, 1);
  return { ...mesh, triangles };
}

/** STL binario. El formato no guarda unidades; los laminadores asumen milímetros. */
export function toStl({ positions: p, triangles: t }: Mesh): ArrayBuffer {
  const buffer = new ArrayBuffer(84 + (t.length / 3) * 50);
  const view = new DataView(buffer);
  view.setUint32(80, t.length / 3, true);
  const vertex = (i: number) => [p[t[i] * 3], p[t[i] * 3 + 1], p[t[i] * 3 + 2]] as Vec;
  for (let i = 0, at = 84; i < t.length; i += 3, at += 50) {
    const [a, b, c] = [vertex(i), vertex(i + 1), vertex(i + 2)];
    const normal = normalize(cross(subtract(b, a), subtract(c, a)));
    [...normal, ...a, ...b, ...c].forEach((value, k) => view.setFloat32(at + k * 4, value, true));
  }
  return buffer;
}

const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const subtract = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (v: Vec): Vec => {
  const length = Math.hypot(...v) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
};
