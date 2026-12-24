import { buildScene, checkIntegrity, parseSkp } from 'openskp';
import { describe, expect, it } from 'vitest';
import { DEFAULT_OPTIONS } from '../src/mesh';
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
    { kind: 'espejo', wall: 4, from: 1, to: 1.5, bottom: 0.7, top: 1.8 },
  ],
  furniture: (['cama', 'ropero', 'mesa', 'silla', 'mueble', 'hoja'] as const).map((kind, k) => ({
    kind, min: [0.2 + k * 0.4, 0.5], max: [0.25 + k * 0.4, 1.3], bottom: 0, top: 0.7, color: [0.5, 0.5, 0.5],
  })),
  colors: { wall: [0.9, 0.9, 0.9], floor: [0.6, 0.5, 0.4], ceiling: [1, 1, 1] },
};

describe('detectRoom', () => {
  it('mide paredes, techo y muebles de la habitación de ejemplo', () => {
    const room = sample();
    expect(room.outline).toHaveLength(4);
    const size = [0, 1].map((axis) => Math.max(...room.outline.map((p) => p[axis])));
    size.sort().forEach((v, k) => expect(Math.abs(v - [3, 4][k])).toBeLessThan(0.03));
    expect(Math.abs(ceilingAt(room.ceiling, [1, 1]) - 2.5)).toBeLessThan(0.02);
    expect(room.openings).toEqual([]);
    expect(room.furniture.map((f) => f.kind).sort()).toEqual(['cama', 'mesa']);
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
