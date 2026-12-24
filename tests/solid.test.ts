import { describe, expect, it } from 'vitest';
import { bounds, defaultOptions, faceCount, type Mesh } from '../src/mesh';
import { samplePiece } from '../src/sample';
import { processPiece, toStl } from '../src/solid';

const options = (changes = {}) => ({ ...defaultOptions('piece'), ...changes });

/** Tres esquinas de la mesa del escaneo de ejemplo, en coordenadas del archivo. */
function table({ positions }: Mesh) {
  const row = Math.sqrt(positions.length / 3);
  return [0, row - 1, row * (row - 1)].flatMap((v) => [...positions.slice(v * 3, v * 3 + 3)]);
}

/** En un sólido cerrado cada arista tiene exactamente una opuesta. */
function isClosed({ triangles }: Mesh) {
  const edges = new Set<string>();
  for (let i = 0; i < triangles.length; i++) {
    const to = i % 3 === 2 ? i - 2 : i + 1;
    edges.add(`${triangles[i]}-${triangles[to]}`);
  }
  return edges.size === triangles.length && [...edges].every((e) => edges.has(e.split('-').reverse().join('-')));
}

describe('processPiece', () => {
  it('nivela la mesa, la quita y entrega un sólido cerrado en milímetros', async () => {
    const scan = samplePiece();
    const { mesh, volume, transform } = await processPiece(scan, options({ base: table(scan), baseCut: 1 }));
    expect(isClosed(mesh)).toBe(true);
    const { min, size } = bounds(mesh.positions);
    expect(Math.abs(size[0] - 40)).toBeLessThan(0.8);
    expect(Math.abs(size[1] - 40)).toBeLessThan(0.8);
    expect(Math.abs(size[2] - 24)).toBeLessThan(0.3);
    expect(min[2]).toBeCloseTo(0, 3);
    const expected = (Math.PI * (19.2 ** 2 * 17 + 8 ** 2 * 7)) / 1000;
    expect(Math.abs(volume / expected - 1)).toBeLessThan(0.03);
    // La transformación lleva la mesa del archivo a 1 mm por debajo de la base cortada.
    const [x, y, z] = scan.positions;
    expect(transform[8] * x + transform[9] * y + transform[10] * z + transform[11]).toBeCloseTo(-1, 1);
  });

  it('acepta mallas con las caras al revés', async () => {
    const scan = samplePiece();
    const flipped = { ...scan, triangles: scan.triangles.slice().reverse() };
    const { volume } = await processPiece(flipped, options({ base: table(scan), baseCut: 1 }));
    expect(volume).toBeGreaterThan(15);
  });

  it('reconstruye la superficie si la malla no se puede cerrar tal cual', async () => {
    const scan = samplePiece({ cells: 120 });
    // Una aleta de tres caras sobre una misma arista, típica de la fotogrametría.
    const [a, b] = scan.triangles.slice(9000, 9002);
    const triangles = new Uint32Array([...scan.triangles, a, b, 3000]);
    const { mesh, rebuilt, volume } = await processPiece({ ...scan, triangles }, options({ base: table(scan), baseCut: 1 }));
    expect(rebuilt).toBe(true);
    expect(isClosed(mesh)).toBe(true);
    expect(volume).toBeGreaterThan(17);
    expect(volume).toBeLessThan(25);
  });

  it('avisa cuando descarta partes separadas', async () => {
    const one = samplePiece({ cells: 80 });
    const count = one.positions.length / 3;
    const both: Mesh = {
      positions: new Float32Array([...one.positions, ...one.positions.map((v, i) => (i % 3 === 0 ? v + 0.2 : v))]),
      colors: new Float32Array(count * 6),
      triangles: new Uint32Array([...one.triangles, ...one.triangles.map((v) => v + count)]),
    };
    expect((await processPiece(both, options())).discarded).toBe(true);
    expect((await processPiece(one, options())).discarded).toBe(false);
  });

  it('respeta el tope de caras y avisa si el corte no deja nada', async () => {
    const scan = samplePiece();
    const { mesh } = await processPiece(scan, options({ maxFaces: 10_000 }));
    expect(faceCount(mesh)).toBeLessThanOrEqual(10_000);
    expect(isClosed(mesh)).toBe(true);
    await expect(processPiece(scan, options({ base: table(scan), baseCut: 30 }))).rejects.toThrow('quitó toda la pieza');
  });
});

it('toStl escribe el formato binario', () => {
  const stl = toStl({ positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), colors: new Float32Array(9), triangles: new Uint32Array([0, 1, 2]) });
  const view = new DataView(stl);
  expect(stl.byteLength).toBe(134);
  expect(view.getUint32(80, true)).toBe(1);
  expect(view.getFloat32(84 + 8, true)).toBe(1); // normal hacia +Z
});
