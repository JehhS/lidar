import { describe, expect, it } from 'vitest';
import { toCollada } from '../src/collada';
import { removeFragments, weld } from '../src/clean';
import { wallAngle } from '../src/align';
import { bounds, DEFAULT_OPTIONS, faceCount, type Mesh } from '../src/mesh';
import { processScan } from '../src/pipeline';
import { sampleRoom } from '../src/sample';

const options = (changes = {}) => ({ ...DEFAULT_OPTIONS, ...changes });

describe('processScan', () => {
  it('entrega la habitación a escala, derecha, con el piso en cero y dentro del tope de caras', async () => {
    const scan = sampleRoom();
    expect(faceCount(scan)).toBeGreaterThan(40_000);
    const model = await processScan(scan, options({ maxFaces: 5_000 }));
    expect(faceCount(model)).toBeLessThanOrEqual(5_000);
    expect(faceCount(model)).toBeGreaterThan(4_000);
    const { min, size } = bounds(model.positions);
    [4, 3, 2.5].forEach((expected, axis) => expect(Math.abs(size[axis] - expected)).toBeLessThan(0.02));
    min.forEach((v) => expect(Math.abs(v)).toBeLessThan(0.01));
  });

  it('quita el techo', async () => {
    const model = await processScan(sampleRoom(), options({ cutHeight: 2.2 }));
    expect(bounds(model.positions).size[2]).toBeLessThan(2.25);
  });

  it('aplica la corrección de escala', async () => {
    const model = await processScan(sampleRoom(), options({ scale: 1.1 }));
    expect(bounds(model.positions).size[0]).toBeCloseTo(4.4, 1);
  });

  it('avisa si los ajustes no dejan nada', async () => {
    await expect(processScan(sampleRoom(), options({ scale: 0.001 }))).rejects.toThrow('no queda nada');
  });
});

describe('limpieza y alineación', () => {
  it.each([-40, -10, 0, 23, 44])('detecta paredes giradas %i°', (angle) => {
    const { positions, ...rest } = sampleRoom({ angle });
    const zUp = positions.map((_, i) => (i % 3 === 0 ? positions[i] : i % 3 === 1 ? -positions[i + 1] : positions[i - 1]));
    const error = (wallAngle({ ...rest, positions: zUp }) * 180) / Math.PI - angle;
    expect(Math.abs(error)).toBeLessThan(0.15);
  });

  it('suelda costuras y promedia el color', () => {
    const welded = weld({
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
      colors: new Float32Array(18).fill(1, 0, 9),
      triangles: new Uint32Array([0, 1, 2, 3, 4, 5]),
    });
    expect(welded.positions.length / 3).toBe(4);
    expect(welded.colors[3]).toBeCloseTo(0.5);
  });

  it('quita solo las piezas sueltas chicas', () => {
    const room = weld(sampleRoom());
    const isRed = (m: Mesh) => m.colors.some((c, i) => i % 3 === 0 && c > 0.99 && m.colors[i + 1] < 0.01);
    expect(isRed(room)).toBe(true);
    const clean = removeFragments(room, 0.3);
    expect(isRed(clean)).toBe(false);
    expect(faceCount(room) - faceCount(clean)).toBeLessThan(20);
  });
});

describe('toCollada', () => {
  it('declara metros y Z arriba, conserva todas las caras y escapa el nombre', async () => {
    const model = await processScan(sampleRoom(), options({ maxFaces: 5_000 }));
    const xml = toCollada(model, 'Living <&"> 1');
    expect(xml).toContain('<unit name="meter" meter="1"/><up_axis>Z_UP</up_axis>');
    expect(xml).toContain('name="Living &#60;&#38;&#34;&#62; 1"');
    expect(xml).not.toContain('NaN');
    const counts = [...xml.matchAll(/<triangles [^>]*count="(\d+)"/g)].map((m) => Number(m[1]));
    expect(counts.reduce((a, b) => a + b)).toBe(faceCount(model));
    expect(counts.length).toBeGreaterThan(3);
    expect(counts.length).toBeLessThanOrEqual(24);
  });
});
