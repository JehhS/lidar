import { buildScene, checkIntegrity, parseSkp } from 'openskp';
import { describe, expect, it } from 'vitest';
import { DEFAULT_OPTIONS, type Mesh } from '../src/mesh';
import { buildParts, prismFaces } from '../src/parts';
import { ceilingAt, detectRoom, type Room } from '../src/room';
import { sampleRoom } from '../src/sample';
import { toSkp } from '../src/skp';

const sample = (changes = {}) => detectRoom(sampleRoom(), { ...DEFAULT_OPTIONS, ...changes });

/** Planta en L con techo inclinado, puerta en una esquina, ventana y un mueble de cada tipo. */
const lShaped: Room = {
  outline: [[0, 0], [5, 0], [5, 2], [3, 2], [3, 4], [0, 4]],
  ceiling: [0, 0.1, 2.5], ceilingSeen: true,
  openings: [
    { kind: 'puerta', wall: 0, from: 0, to: 0.8, bottom: 0, top: 2 },
    { kind: 'ventana', wall: 5, from: 1, to: 2.2, bottom: 0.9, top: 2 },
    { kind: 'porton', wall: 2, from: 0.1, to: 1.9, bottom: 0, top: 2.4, transom: 1.9, leaf: [0.4, 0.1, 0.1] },
    { kind: 'espejo', wall: 4, from: 1, to: 1.5, bottom: 0.7, top: 1.8 },
  ],
  furniture: (['cama', 'ropero', 'mesa', 'silla', 'mueble', 'hoja', 'banqueta', 'heladera', 'termotanque', 'auto', 'entrepiso', 'banera', 'inodoro', 'bidet', 'vanitory'] as const).map((kind, k) => ({
    kind, min: [0.2 + k * 0.2, 0.5], max: [0.25 + k * 0.2, 1.3], bottom: 0, top: 0.7, color: [0.5, 0.5, 0.5],
  })),
  colors: { wall: [0.9, 0.9, 0.9], floor: [0.6, 0.5, 0.4], ceiling: [1, 1, 1] },
};

type P3 = [number, number, number];
/** Junta cuadriláteros de colores en una malla con Y hacia arriba, como la de un escaneo. */
function scan(quads: { at: P3; u: P3; v: P3; color: P3 }[]): Mesh {
  const positions = quads.flatMap(({ at, u, v }) => [[0, 0], [1, 0], [1, 1], [0, 1]]
    .flatMap(([s, t]) => { const [x, y, z] = at.map((a, k) => a + u[k] * s + v[k] * t); return [x, z, -y]; }));
  return {
    positions: Float32Array.from(positions),
    colors: Float32Array.from(quads.flatMap(({ color }) => [color, color, color, color].flat())),
    triangles: Uint32Array.from(quads.flatMap((_, k) => [0, 1, 2, 0, 2, 3].map((i) => k * 4 + i))),
  };
}
const WHITE: P3 = [0.8, 0.8, 0.8];
const WOOD: P3 = [0.4, 0.15, 0.08];
/** Piso o techo; hacia abajo si `down`. */
const slab = (x0: number, x1: number, y0: number, y1: number, z: number, down = false, color = WHITE) =>
  (down ? { at: [x0, y0, z], u: [0, y1 - y0, 0], v: [x1 - x0, 0, 0], color } : { at: [x0, y0, z], u: [x1 - x0, 0, 0], v: [0, y1 - y0, 0], color }) as { at: P3; u: P3; v: P3; color: P3 };
/** Pared de (x0, y0) a (x1, y1) que mira hacia la izquierda de ese recorrido. */
const wall = (x0: number, y0: number, x1: number, y1: number, z0: number, z1: number, color = WHITE) =>
  ({ at: [x1, y1, z0], u: [x0 - x1, y0 - y1, 0], v: [0, 0, z1 - z0], color }) as { at: P3; u: P3; v: P3; color: P3 };

describe('aberturas y ambientes difíciles', () => {
  it('reconoce una puerta cerrada por su color y un espejo por lo que refleja', () => {
    const room = detectRoom(scan([
      slab(0, 2, 0, 3, 0), slab(0, 2, 0, 3, 2.6, true),
      wall(0, 0, 0.3, 0, 0, 2.6), wall(0.3, 0, 1.1, 0, 0, 2, WOOD), wall(0.3, 0, 1.1, 0, 2, 2.6), wall(1.1, 0, 2, 0, 0, 2.6),
      wall(2, 0, 2, 1, 0, 2.6), wall(2, 1, 2, 2, 0, 1), wall(2, 1, 2, 2, 2, 2.6), wall(2, 2, 2, 3, 0, 2.6),
      wall(2, 3, 0, 3, 0, 2.6), wall(0, 3, 0, 0, 0, 2.6),
      { at: [4, 0.6, 0.8], u: [0, 1.8, 0], v: [0, 0, 1.4], color: WHITE }, // la pared de enfrente, reflejada
    ]), DEFAULT_OPTIONS);
    expect(room.openings.map((o) => o.kind).sort()).toEqual(['espejo', 'puerta']);
    const door = room.openings.find((o) => o.kind === 'puerta')!;
    expect(door.leaf).toBeDefined();
    expect(door.to - door.from).toBeCloseTo(0.8, 0.9);
    expect(Math.abs(door.top - 2)).toBeLessThan(0.08);
  });

  it('sigue la habitación por debajo de un entrepiso', () => {
    const room = detectRoom(scan([
      slab(0, 8, 0, 2.5, 0), slab(2.5, 8, 0, 2.5, 3.2, true), slab(0, 2.5, 0, 2.5, 2.1, true, WOOD),
      wall(2.5, 2.5, 2.5, 0, 2.1, 3.2), // cortina que cierra el entrepiso
      wall(0, 0, 8, 0, 0, 2.1), wall(2.5, 0, 8, 0, 2.1, 3.2), wall(8, 0, 8, 2.5, 0, 3.2),
      wall(8, 2.5, 0, 2.5, 0, 2.1), wall(8, 2.5, 2.5, 2.5, 2.1, 3.2), wall(0, 2.5, 0, 0, 0, 2.1),
    ]), DEFAULT_OPTIONS);
    const sizes = [0, 1].map((axis) => Math.max(...room.outline.map((p) => p[axis]))).sort();
    [2.5, 8].forEach((size, k) => expect(Math.abs(sizes[k] - size)).toBeLessThan(0.08));
    const loft = room.furniture.find((f) => f.kind === 'entrepiso');
    expect(loft && Math.abs(loft.bottom - 2.1)).toBeLessThan(0.05);
  });

  it('no confunde un sector sin escanear con un vano', () => {
    const room = detectRoom(scan([
      slab(0, 4, 0, 3, 0), slab(0, 4, 0, 3, 2.6, true), wall(0, 0, 4, 0, 0, 2.6), wall(4, 0, 4, 3, 0, 2.6),
      wall(4, 3, 0, 3, 0, 2.6), wall(0, 3, 0, 2, 0, 2.6), wall(0, 2, 0, 1.2, 2, 2.6), wall(0, 1.2, 0, 0, 0, 2.6),
    ]), DEFAULT_OPTIONS);
    expect(room.openings).toEqual([]);
  });
});

describe('detectRoom', () => {
  it('mide paredes, techo y muebles de la habitación de ejemplo', () => {
    const room = sample();
    expect(room.outline).toHaveLength(4);
    const size = [0, 1].map((axis) => Math.max(...room.outline.map((p) => p[axis])));
    size.sort().forEach((v, k) => expect(Math.abs(v - [3, 4][k])).toBeLessThan(0.03));
    expect(Math.abs(ceilingAt(room.ceiling, [1, 1]) - 2.5)).toBeLessThan(0.02);
    expect(room.openings).toEqual([]);
    expect(room.furniture.map((f) => f.kind).sort()).toEqual(['cama', 'mueble']); // la mesa de ejemplo es un bloque cerrado
  });

  it('respeta la corrección de escala', () => {
    expect(Math.max(...sample({ scale: 1.1 }).outline.flat())).toBeCloseTo(4.4, 1);
  });
});

describe('cuerpos', () => {
  it('cierra todos los cuerpos, con las caras hacia afuera', () => {
    for (const { name, prisms } of buildParts(lShaped).parts) {
      for (const prism of prisms) {
        const edges = new Map<string, number>();
        for (const { points, holes } of prismFaces(prism)) {
          for (const loop of [points, ...holes]) {
            loop.forEach((p, i) => {
              const [a, b] = [p, loop[(i + 1) % loop.length]].map((v) => v.map((x) => x.toFixed(4)).join());
              edges.set(`${a}|${b}`, (edges.get(`${a}|${b}`) ?? 0) + 1);
            });
          }
        }
        for (const [edge, count] of edges) {
          expect(count, name).toBe(1);
          expect(edges.has(edge.split('|').reverse().join('|')), name).toBe(true);
        }
      }
    }
  });
});

describe('toSkp', () => {
  it('escribe un archivo que se vuelve a leer con sus grupos, etiquetas, escenas y medidas', () => {
    const bytes = toSkp(lShaped);
    expect(checkIntegrity(bytes)).toBe(true);
    const file = parseSkp(bytes);
    expect(file.layers.map((l) => l.name)).toEqual(expect.arrayContaining(['Paredes', 'Techo', 'Aberturas', 'Muebles']));
    expect(file.pages.map((p) => p.name)).toEqual(['Interior', 'Paredes completas', 'Planta']);
    expect(file.definitions.size).toBe(buildParts(lShaped).parts.length);
    expect(buildScene(bytes).glbPrimitives.length).toBeGreaterThan(5);
  });
});
