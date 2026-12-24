import { align } from './align';
import { bounds, faceCount, scaledNormal, ScanError, type Mesh, type Options } from './mesh';

/** Un punto del plano, en metros. */
export type Point = [number, number];
export type OpeningKind = 'puerta' | 'porton' | 'ventana' | 'hueco' | 'espejo';
export type FurnitureKind = 'cama' | 'ropero' | 'mesa' | 'silla' | 'banqueta' | 'mueble' | 'hoja'
  | 'heladera' | 'termotanque' | 'auto' | 'entrepiso' | 'banera' | 'inodoro' | 'bidet' | 'vanitory';

export interface Opening {
  kind: OpeningKind;
  /** Índice de la pared: va de outline[wall] al vértice siguiente. */
  wall: number;
  /** Tramo sobre la pared, en metros desde su comienzo, y alturas sobre el piso. */
  from: number;
  to: number;
  bottom: number;
  top: number;
  /** En un portón con vidrio arriba, altura donde empieza el vidrio. */
  transom?: number;
  /** Color de la hoja, si estaba cerrada al escanear. */
  leaf?: [number, number, number];
}

export interface Furniture {
  kind: FurnitureKind;
  min: Point;
  max: Point;
  bottom: number;
  top: number;
  color: [number, number, number];
  /** Hacia dónde mira el frente, cuando el escaneo permite saberlo. */
  front?: Point;
}

/** Habitación reducida a lo que dibujaría una arquitecta: contorno, techo, aberturas y muebles. */
export interface Room {
  /** Contorno interior en sentido antihorario. */
  outline: Point[];
  /** Altura del techo: z = a·x + b·y + c. */
  ceiling: [number, number, number];
  /** Falso si no se escaneó el techo y la altura sale de las paredes. */
  ceilingSeen: boolean;
  openings: Opening[];
  furniture: Furniture[];
  colors: { wall: [number, number, number]; floor: [number, number, number]; ceiling: [number, number, number] };
}

/** Superficie que representa cada punto de muestreo, en m². */
const SAMPLE_AREA = 0.0008;
const CELL = 0.05;
/** Fracción de lo que se ve detrás de un vidrio que tiene que repetir la habitación para que sea un espejo. */
const MIRRORED = 0.45;
/** Paredes con menos separación que esta se toman como una sola. */
const SAME_WALL = 0.18;

interface Points {
  count: number;
  position: Float32Array;
  normal: Float32Array;
  color: Float32Array;
}

export function detectRoom(scan: Mesh, options: Options): Room {
  const points = sample(align(scan, { ...options, align: true }));
  const ceilingPoints = select(points, (i) => points.normal[i + 2] < -0.7 && points.position[i + 2] > 1.9);
  const region = mainRegion(points, ceilingPoints);
  let ceiling = fitCeiling(points, ceilingPoints.filter((i) => region.has(points.position[i], points.position[i + 1])));
  const ceilingSeen = ceiling !== null;
  if (!ceiling) {
    const heights = select(points, (i) => Math.abs(points.normal[i + 2]) < 0.2
      && region.has(points.position[i], points.position[i + 1])).map((i) => points.position[i + 2]);
    ceiling = [0, 0, Math.max(quantile(heights, 0.98), 2)];
  }
  let outline = findOutline(points, region, ceiling);
  const loft = findLoft(points, region, ceiling, outline);
  if (loft) outline = loft.outline;
  // Con poca luz los colores salen apagados: se aclaran todos en la proporción que deja clara la pared.
  const wallColor = medianColor(points, select(points, (i) => Math.abs(points.normal[i + 2]) < 0.2 && points.position[i + 2] > 1.4
    && region.has(points.position[i], points.position[i + 1])), [0.87, 0.85, 0.8]);
  const gain = Math.min(Math.max(0.88 / Math.max(...wallColor, 0.01), 1), 2);
  const lighten = (color: Furniture['color']) => color.map((v) => Math.min(v * gain, 1)) as Furniture['color'];
  const seen = new Occupancy(points, outline);
  const openings = outline.flatMap((_, wall) => findOpenings(points, outline, wall, ceiling!, wallColor, seen));
  const { furniture, doors } = findFurniture(points, outline, ceiling, openings, loft?.slab ?? null);
  // La esquina en el origen facilita ubicar el modelo en SketchUp.
  const corner: Point = [Math.min(...outline.map(([x]) => x)), Math.min(...outline.map(([, y]) => y))];
  const move = ([x, y]: Point): Point => [x - corner[0], y - corner[1]];
  return {
    outline: outline.map(move),
    ceiling: [ceiling[0], ceiling[1], ceilingAt(ceiling, corner)],
    ceilingSeen,
    openings: openings.map((o) => (o.leaf ? { ...o, leaf: lighten(o.leaf) } : o)),
    furniture: [...(loft?.slab ? [loft.slab] : []), ...doors, ...furniture].map((item) => ({ ...item, min: move(item.min), max: move(item.max), color: lighten(item.color) })),
    colors: {
      wall: lighten(wallColor),
      floor: lighten(medianColor(points, select(points, (i) => isFloor(points, i)), [0.77, 0.59, 0.4])),
      ceiling: lighten(medianColor(points, ceilingPoints, [0.9, 0.9, 0.88])),
    },
  };
}

export const ceilingAt = ([a, b, c]: Room['ceiling'], [x, y]: Point) => a * x + b * y + c;

export const wallEnds = (outline: Point[], wall: number): [Point, Point] => [outline[wall], outline[(wall + 1) % outline.length]];

const isFloor = ({ position, normal }: Points, i: number) => normal[i + 2] > 0.8 && Math.abs(position[i + 2]) < 0.07;

/** Reparte puntos sobre las caras en proporción a su superficie, siempre los mismos para el mismo escaneo. */
function sample(mesh: Mesh): Points {
  const { positions: p, colors: c, triangles: t } = mesh;
  let total = 0;
  for (let f = 0; f < faceCount(mesh); f++) total += Math.hypot(...scaledNormal(mesh, f)) / 2;
  const area = Math.max(SAMPLE_AREA, total / 600_000);
  const position: number[] = [];
  const normal: number[] = [];
  const color: number[] = [];
  let pending = 0;
  let u = 0.5;
  let v = 0.5;
  for (let f = 0; f < faceCount(mesh); f++) {
    const n = scaledNormal(mesh, f);
    const length = Math.hypot(...n);
    if (!(length > 0)) continue;
    for (pending += length / 2 / area; pending >= 1; pending--) {
      u = (u + 0.7548776662) % 1;
      v = (v + 0.5698402909) % 1;
      const [s, q] = u + v > 1 ? [1 - u, 1 - v] : [u, v];
      const corners = [t[f * 3] * 3, t[f * 3 + 1] * 3, t[f * 3 + 2] * 3];
      for (let k = 0; k < 3; k++) {
        const mix = (values: Float32Array) => values[corners[0] + k] * (1 - s - q) + values[corners[1] + k] * s + values[corners[2] + k] * q;
        position.push(mix(p));
        color.push(mix(c));
        normal.push(n[k] / length);
      }
    }
  }
  return { count: position.length / 3, position: Float32Array.from(position), normal: Float32Array.from(normal), color: Float32Array.from(color) };
}

/** Índices (ya multiplicados por tres) de los puntos que cumplen la condición. */
function select(points: Points, test: (i: number) => boolean): number[] {
  const result: number[] = [];
  for (let i = 0; i < points.count * 3; i += 3) if (test(i)) result.push(i);
  return result;
}

function quantile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = Float64Array.from(values).sort();
  return sorted[Math.floor((sorted.length - 1) * fraction)];
}

function medianColor({ color }: Points, indices: number[], fallback: [number, number, number]): [number, number, number] {
  if (indices.length < 20) return fallback;
  return [0, 1, 2].map((k) => quantile(indices.map((i) => color[i + k]), 0.5)) as [number, number, number];
}

/** Grilla sobre un rectángulo del plano. */
class Grid {
  readonly width: number;
  readonly height: number;
  constructor(readonly x: number, readonly y: number, w: number, h: number) {
    this.width = Math.max(1, Math.ceil(w / CELL));
    this.height = Math.max(1, Math.ceil(h / CELL));
  }
  get size() { return this.width * this.height; }
  /** Celda que contiene al punto, o -1 si queda afuera. */
  at(x: number, y: number) {
    const i = Math.floor((x - this.x) / CELL);
    const j = Math.floor((y - this.y) / CELL);
    return i >= 0 && i < this.width && j >= 0 && j < this.height ? j * this.width + i : -1;
  }
  center(cell: number): Point {
    return [this.x + ((cell % this.width) + 0.5) * CELL, this.y + (Math.floor(cell / this.width) + 0.5) * CELL];
  }
  neighbors(cell: number, radius = 1): number[] {
    const i = cell % this.width;
    const j = Math.floor(cell / this.width);
    const result: number[] = [];
    for (let dj = -radius; dj <= radius; dj++) {
      for (let di = -radius; di <= radius; di++) {
        const [a, b] = [i + di, j + dj];
        if ((di || dj) && a >= 0 && a < this.width && b >= 0 && b < this.height) result.push(b * this.width + a);
      }
    }
    return result;
  }
  /** Grupos de celdas vecinas que cumplen la condición, de mayor a menor. */
  components(test: (cell: number) => boolean, joined: (a: number, b: number) => boolean = () => true): number[][] {
    const seen = new Uint8Array(this.size);
    const result: number[][] = [];
    for (let start = 0; start < this.size; start++) {
      if (seen[start] || !test(start)) continue;
      const group = [start];
      seen[start] = 1;
      for (let k = 0; k < group.length; k++) {
        for (const next of this.neighbors(group[k])) {
          if (!seen[next] && test(next) && joined(group[k], next)) {
            seen[next] = 1;
            group.push(next);
          }
        }
      }
      result.push(group);
    }
    return result.sort((a, b) => b.length - a.length);
  }
  /** Agranda y vuelve a achicar, para tapar agujeros de hasta dos radios. */
  close(mask: Uint8Array, radius: number): Uint8Array {
    const grown = mask.map((v, cell) => (v || this.neighbors(cell, radius).some((n) => mask[n]) ? 1 : 0));
    return grown.map((v, cell) => (v && this.neighbors(cell, radius).every((n) => grown[n]) ? 1 : 0));
  }
}

interface Region { grid: Grid; mask: Uint8Array; has(x: number, y: number): boolean }

/** Superficie que ocupa la habitación principal, según el techo o, si falta, el piso y los muebles. */
function mainRegion(points: Points, ceilingPoints: number[]): Region {
  const { min, size } = bounds(points.position);
  if (Math.max(size[0], size[1]) > 60) throw new ScanError('El escaneo mide más de 60 metros. Corregí la escala o escaneá una habitación por vez.');
  const grid = new Grid(min[0] - 0.5, min[1] - 0.5, size[0] + 1, size[1] + 1);
  const build = (indices: number[]) => {
    const mask = new Uint8Array(grid.size);
    for (const i of indices) mask[grid.at(points.position[i], points.position[i + 1])] = 1;
    return grid.close(mask, 3);
  };
  const largest = (mask: Uint8Array) => grid.components((cell) => mask[cell] === 1)[0] ?? [];
  let cells = largest(build(ceilingPoints));
  if (cells.length * CELL * CELL < 1.5) cells = largest(build(select(points, (i) => points.normal[i + 2] > 0.7 && points.position[i + 2] < 1.8)));
  if (cells.length * CELL * CELL < 1) throw new ScanError('No encontré el piso ni el techo de la habitación. Volvé a escanear recorriendo piso, paredes y techo.');
  const mask = new Uint8Array(grid.size);
  for (const cell of cells) mask[cell] = 1;
  return { grid, mask, has: (x, y) => mask[grid.at(x, y)] === 1 };
}

/** Plano del techo por mínimos cuadrados, descartando en cada paso vigas, lámparas y ruido. */
function fitCeiling({ position: p }: Points, indices: number[]): Room['ceiling'] | null {
  if (indices.length * SAMPLE_AREA < 0.8) return null;
  let plane: Room['ceiling'] = [0, 0, quantile(indices.map((i) => p[i + 2]), 0.5)];
  for (let tolerance = 0.6; tolerance > 0.06; tolerance *= 0.7) {
    const near = indices.filter((i) => Math.abs(p[i + 2] - ceilingAt(plane, [p[i], p[i + 1]])) < tolerance);
    const next = near.length > 100 ? leastSquares(p, near) : null;
    if (!next) break;
    plane = next;
  }
  // Menos de 1,5° es error de medición: conviene un techo a nivel.
  if (Math.hypot(plane[0], plane[1]) < 0.026) return [0, 0, quantile(indices.map((i) => p[i + 2]), 0.5)];
  return plane;
}

function leastSquares(p: Float32Array, indices: number[]): Room['ceiling'] | null {
  const mean = [0, 1, 2].map((k) => indices.reduce((sum, i) => sum + p[i + k], 0) / indices.length);
  let xx = 0, xy = 0, yy = 0, xz = 0, yz = 0;
  for (const i of indices) {
    const [x, y, z] = [p[i] - mean[0], p[i + 1] - mean[1], p[i + 2] - mean[2]];
    xx += x * x; xy += x * y; yy += y * y; xz += x * z; yz += y * z;
  }
  const determinant = xx * yy - xy * xy;
  if (determinant < 1e-6 * xx * yy) return null;
  const a = (xz * yy - yz * xy) / determinant;
  const b = (yz * xx - xz * xy) / determinant;
  return [a, b, mean[2] - a * mean[0] - b * mean[1]];
}

/**
 * Las paredes parten el plano en celdas; quedan las que cubre la habitación y no están separadas de
 * la principal por otra pared. Se miran cerca del techo, donde no hay muebles que confundan.
 */
function findOutline(points: Points, region: Region, ceiling: Room['ceiling'], passage?: { axis: number; line: number }): Point[] {
  const { position: p, normal: n } = points;
  const wallPoints = [0, 1].map((axis) => select(points, (i) => {
    const top = ceilingAt(ceiling, [p[i], p[i + 1]]);
    return Math.abs(n[i + axis]) > 0.9 && p[i + 2] > Math.min(2.2, top - 0.45) && p[i + 2] < top + 0.1;
  }));
  const occupied = [0, 1].map((axis) => {
    const values: number[] = [];
    region.mask.forEach((v, cell) => v && values.push(region.grid.center(cell)[axis]));
    return [quantile(values, 0.005) - CELL / 2, quantile(values, 0.995) + CELL / 2];
  });
  const lines = [0, 1].map((axis) => {
    const [low, high] = occupied[axis];
    const found = wallLines(points, wallPoints[axis], axis).filter((v) => v > low - 0.3 && v < high + 0.3);
    if (!found.some((v) => v < low + 0.35)) found.unshift(low);
    if (!found.some((v) => v > high - 0.35)) found.push(high);
    return found.sort((a, b) => a - b);
  });

  const [columns, rows] = [lines[0].length - 1, lines[1].length - 1];
  const inside = Array.from({ length: columns * rows }, (_, cell) => {
    const [i, j] = [cell % columns, Math.floor(cell / columns)];
    let covered = 0;
    for (let k = 0; k < 100; k++) {
      const x = lines[0][i] + ((k % 10) + 0.5) / 10 * (lines[0][i + 1] - lines[0][i]);
      const y = lines[1][j] + (Math.floor(k / 10) + 0.5) / 10 * (lines[1][j + 1] - lines[1][j]);
      if (region.has(x, y)) covered++;
    }
    return covered > 50;
  });
  /** Hay pared sobre más de la mitad del borde entre dos celdas, y no solo una viga pegada al techo. */
  const walled = (axis: number, line: number, from: number, to: number) => {
    if (passage?.axis === axis && Math.abs(passage.line - line) < 0.2) return false;
    const seen = new Set<number>();
    for (const i of wallPoints[axis]) {
      const along = p[i + 1 - axis];
      const depth = Math.floor((ceilingAt(ceiling, [p[i], p[i + 1]]) - p[i + 2]) / CELL);
      if (Math.abs(p[i + axis] - line) < SAME_WALL && along > from && along < to && depth > 4 && depth < 9) {
        seen.add(Math.floor((along - from) / CELL) * 10 + depth);
      }
    }
    return seen.size * CELL > 0.5 * 4 * (to - from);
  };
  const cellArea = (cell: number) => {
    const [i, j] = [cell % columns, Math.floor(cell / columns)];
    return (lines[0][i + 1] - lines[0][i]) * (lines[1][j + 1] - lines[1][j]);
  };
  let best: number[] = [];
  let bestArea = 0;
  const visited = new Set<number>();
  for (let start = 0; start < inside.length; start++) {
    if (!inside[start] || visited.has(start)) continue;
    const group = [start];
    visited.add(start);
    for (let k = 0; k < group.length; k++) {
      const [i, j] = [group[k] % columns, Math.floor(group[k] / columns)];
      const visit = (a: number, b: number, axis: number, line: number, from: number, to: number) => {
        const next = b * columns + a;
        if (a < 0 || b < 0 || a >= columns || b >= rows || !inside[next] || visited.has(next) || walled(axis, line, from, to)) return;
        visited.add(next);
        group.push(next);
      };
      visit(i - 1, j, 0, lines[0][i], lines[1][j], lines[1][j + 1]);
      visit(i + 1, j, 0, lines[0][i + 1], lines[1][j], lines[1][j + 1]);
      visit(i, j - 1, 1, lines[1][j], lines[0][i], lines[0][i + 1]);
      visit(i, j + 1, 1, lines[1][j + 1], lines[0][i], lines[0][i + 1]);
    }
    const area = group.reduce((sum, cell) => sum + cellArea(cell), 0);
    if (area > bestArea) [best, bestArea] = [group, area];
  }
  if (bestArea < 1) throw new ScanError('No encontré las paredes de la habitación. Volvé a escanear recorriendo las cuatro paredes hasta el techo.');
  return trace(new Set(best), columns, lines);
}

interface Loft { outline: Point[]; slab: Furniture | null }

/**
 * Bajo un entrepiso el techo no se ve, y la planta quedaría cortada en su borde. Si un lado del contorno
 * no tiene pared a la altura de una persona y el piso sigue, la habitación continúa hasta la pared del fondo.
 */
function findLoft(points: Points, region: Region, ceiling: Room['ceiling'], outline: Point[]): Loft | null {
  const { position: p, normal: n } = points;
  for (let wall = 0; wall < outline.length; wall++) {
    const frame = wallFrame(outline, wall);
    if (frame.length < 1.2) continue;
    const front = new Grid(0, 0.3, frame.length, 1.6);
    const solid = new Uint8Array(front.size);
    const beyond = new Uint8Array(region.grid.size);
    for (let i = 0; i < points.count * 3; i += 3) {
      const [u, out] = frame.to(p[i], p[i + 1]);
      if (u < 0 || u >= frame.length || out < -0.15) continue;
      if (out < 0.15) {
        const cell = front.at(u, p[i + 2]);
        if (cell >= 0 && -(n[i] * frame.outward[0] + n[i + 1] * frame.outward[1]) > 0.6) solid[cell] = 1;
      }
      if (out > 0 && n[i + 2] > 0.7 && p[i + 2] < 1.8) beyond[region.grid.at(p[i], p[i + 1])] = 1;
    }
    if (solid.reduce((sum, v) => sum + v, 0) > 0.2 * front.size) continue;
    const closed = region.grid.close(beyond, 3);
    const cells = region.grid.components((cell) => closed[cell] === 1)[0] ?? [];
    const across = new Set(cells.map((cell) => Math.floor(frame.to(...region.grid.center(cell))[0] / CELL)));
    if (cells.length * CELL * CELL < 1.5 || across.size * CELL < 0.7 * frame.length) continue;

    const mask = region.mask.slice();
    for (const cell of cells) mask[cell] = 1;
    const joined = region.grid.close(mask, 3);
    const extended = { grid: region.grid, mask: joined, has: (x: number, y: number) => joined[region.grid.at(x, y)] === 1 };
    const axis = Math.abs(frame.outward[0]) > 0.5 ? 0 : 1;
    const bigger = findOutline(points, extended, ceiling, { axis, line: outline[wall][axis] });
    if (polygonArea(bigger) < polygonArea(outline) + 1) continue;

    // El entrepiso es una superficie que mira hacia abajo, bien por debajo del techo.
    const depth = Math.max(...bigger.map((corner) => frame.to(...corner)[1]));
    const under = select(points, (i) => {
      const [u, out] = frame.to(p[i], p[i + 1]);
      return n[i + 2] < -0.7 && u > 0 && u < frame.length && out > 0 && out < depth
        && p[i + 2] > 1.7 && p[i + 2] < ceilingAt(ceiling, [p[i], p[i + 1]]) - 0.6;
    });
    if (under.length * SAMPLE_AREA < 0.3 * frame.length * depth) return { outline: bigger, slab: null };
    const corners = [frame.at(0), frame.at(frame.length)].flatMap(([x, y]): Point[] => [
      [x, y], [x + frame.outward[0] * depth, y + frame.outward[1] * depth],
    ]);
    const bottom = quantile(under.map((i) => p[i + 2]), 0.3);
    const slab: Furniture = {
      kind: 'entrepiso', bottom, top: bottom + 0.18, color: medianColor(points, under, [0.6, 0.42, 0.25]),
      min: [Math.min(...corners.map(([x]) => x)), Math.min(...corners.map(([, y]) => y))],
      max: [Math.max(...corners.map(([x]) => x)), Math.max(...corners.map(([, y]) => y))],
    };
    return { outline: bigger, slab };
  }
  return null;
}

const polygonArea = (corners: Point[]) => corners.reduce((sum, [x, y], k) => {
  const [a, b] = corners[(k + 1) % corners.length];
  return sum + (x * b - a * y) / 2;
}, 0);

/** Lugares de la habitación donde el escaneo tiene algo. Sirve para reconocer reflejos. */
class Occupancy {
  private static readonly STEP = 0.1;
  private readonly cells = new Set<string>();
  constructor({ position: p, count }: Points, outline: Point[]) {
    for (let i = 0; i < count * 3; i += 3) if (contains(outline, [p[i], p[i + 1]])) this.cells.add(this.key(p[i], p[i + 1], p[i + 2]));
  }
  private key(x: number, y: number, z: number) { return [x, y, z].map((v) => Math.floor(v / Occupancy.STEP)).join(); }
  has(x: number, y: number, z: number) { return this.cells.has(this.key(x, y, z)); }
}

/** Posiciones donde se acumula pared, una por cada pared real. */
function wallLines({ position: p, normal: n }: Points, indices: number[], axis: number): number[] {
  const found: { value: number; area: number }[] = [];
  for (const sign of [1, -1]) {
    const values = indices.filter((i) => n[i + axis] * sign > 0).map((i) => p[i + axis]).sort((a, b) => a - b);
    const peaks: { value: number; area: number }[] = [];
    let rest = values;
    while (rest.length * SAMPLE_AREA > 0.15) {
      let start = 0;
      let length = 0;
      for (let a = 0, b = 0; b < rest.length; b++) {
        while (rest[b] - rest[a] > 0.08) a++;
        if (b - a + 1 > length) [start, length] = [a, b - a + 1];
      }
      if (length * SAMPLE_AREA < 0.15) break;
      const value = rest[start + Math.floor(length / 2)];
      if (!peaks.some((peak) => Math.abs(peak.value - value) < SAME_WALL)) peaks.push({ value, area: length });
      rest = rest.filter((v) => Math.abs(v - value) > 0.08);
    }
    found.push(...peaks);
  }
  // Dos caras de un mismo tabique no se juntan; dos líneas casi iguales, sí: gana la más grande.
  found.sort((a, b) => b.area - a.area);
  const result: number[] = [];
  for (const { value } of found) if (!result.some((v) => Math.abs(v - value) < 0.07)) result.push(value);
  return result;
}

/** Recorre el borde de las celdas dejando el interior a la izquierda. */
function trace(cells: Set<number>, columns: number, lines: number[][]): Point[] {
  const next = new Map<string, [number, number][]>();
  const add = (a: [number, number], b: [number, number]) => next.set(a.join(), [...(next.get(a.join()) ?? []), b]);
  const has = (i: number, j: number) => i >= 0 && i < columns && cells.has(j * columns + i);
  for (const cell of cells) {
    const [i, j] = [cell % columns, Math.floor(cell / columns)];
    if (!has(i, j - 1)) add([i, j], [i + 1, j]);
    if (!has(i + 1, j)) add([i + 1, j], [i + 1, j + 1]);
    if (!has(i, j + 1)) add([i + 1, j + 1], [i, j + 1]);
    if (!has(i - 1, j)) add([i, j + 1], [i, j]);
  }
  let longest: Point[] = [];
  let longestArea = 0;
  while (next.size > 0) {
    const loop: [number, number][] = [];
    let current = [...next.keys()][0].split(',').map(Number) as [number, number];
    while (next.has(current.join())) {
      loop.push(current);
      const options = next.get(current.join())!;
      const following = options.pop()!;
      if (options.length === 0) next.delete(current.join());
      current = following;
    }
    const corners = loop
      .filter((point, k) => {
        const before = loop[(k + loop.length - 1) % loop.length];
        const after = loop[(k + 1) % loop.length];
        return !(before[0] === point[0] && point[0] === after[0]) && !(before[1] === point[1] && point[1] === after[1]);
      })
      .map(([i, j]): Point => [lines[0][i], lines[1][j]]);
    const area = polygonArea(corners);
    if (area > longestArea) [longest, longestArea] = [corners, area];
  }
  return longest;
}

/** Distancia a lo largo de la pared y hacia afuera de ella. */
export function wallFrame(outline: Point[], wall: number) {
  const [a, b] = wallEnds(outline, wall);
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const along: Point = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
  const outward: Point = [along[1], -along[0]];
  return {
    length, outward,
    to: (x: number, y: number): Point => [
      (x - a[0]) * along[0] + (y - a[1]) * along[1],
      (x - a[0]) * outward[0] + (y - a[1]) * outward[1],
    ],
    at: (u: number): Point => [a[0] + along[0] * u, a[1] + along[1] * u],
  };
}

/** Busca zonas sin pared: puertas donde el piso sigue del otro lado y ventanas rodeadas de pared. */
function findOpenings(points: Points, outline: Point[], wall: number, ceiling: Room['ceiling'], wallColor: Furniture['color'], seen: Occupancy): Opening[] {
  const { position: p, normal: n } = points;
  const frame = wallFrame(outline, wall);
  if (frame.length < 0.5) return [];
  const top = Math.min(ceilingAt(ceiling, frame.at(0)), ceilingAt(ceiling, frame.at(frame.length)));
  const grid = new Grid(0, 0, frame.length, top);
  const solid = new Uint8Array(grid.size);
  const front = new Uint8Array(grid.size);
  const crossing = new Set<number>();
  const behind = new Uint8Array(grid.size);
  const surface = Array.from({ length: grid.size }, (): number[] => []);
  const reflections: { u: number; z: number; real: boolean }[] = [];
  for (let i = 0; i < points.count * 3; i += 3) {
    const [u, out] = frame.to(p[i], p[i + 1]);
    if (out > 0.2 && out < 3) {
      const [x, y] = [p[i] - 2 * out * frame.outward[0], p[i + 1] - 2 * out * frame.outward[1]];
      if (contains(outline, [x, y])) reflections.push({ u, z: p[i + 2], real: seen.has(x, y, p[i + 2]) });
    }
    if (u < 0 || u >= frame.length || out < -1 || out > 3) continue;
    const cell = grid.at(u, p[i + 2]);
    if (cell >= 0 && out > 0.25) behind[cell] = 1;
    if (out > 0.6) continue;
    if (out > 0.12 && isFloor(points, i)) crossing.add(Math.floor(u / CELL));
    if (cell < 0) continue;
    const facing = -(n[i] * frame.outward[0] + n[i + 1] * frame.outward[1]);
    if (out > -0.1 && out < 0.35 && facing > 0.5) surface[cell].push(i);
    if (Math.abs(out) < 0.15 && facing > 0.6) solid[cell] = 1;
    else if (out < -0.08 && p[i + 2] > 0.1) front[cell] = 1;
  }
  const filled = grid.close(solid, 1);
  const openings: Opening[] = [];
  const column = (u: number, from: number, to: number, mask: Uint8Array) => {
    let total = 0;
    let count = 0;
    for (let z = from; z < to; z += CELL, total++) if (mask[grid.at((u + 0.5) * CELL, z + CELL / 2)]) count++;
    return count / total;
  };

  // Puertas: el piso continúa del otro lado y en esa franja no hay pared.
  const open = Array.from({ length: grid.width }, (_, u) => column(u, 0.3, 1.7, filled) < 0.35);
  for (let start = 0; start < grid.width; start++) {
    if (!open[start]) continue;
    let end = start;
    while (end < grid.width && open[end]) end++;
    const passes = Array.from({ length: end - start }, (_, k) => crossing.has(start + k)).filter(Boolean).length;
    const covered = Array.from({ length: end - start }, (_, k) => column(start + k, 0.3, 1.9, front)).reduce((a, b) => a + b, 0) / (end - start);
    // Un sector que no se escaneó no es un vano: tiene que verse algo del otro lado.
    const visible = Array.from({ length: end - start }, (_, k) => column(start + k, 0.3, 1.9, behind)).reduce((a, b) => a + b, 0) / (end - start);
    const width = (end - start) * CELL;
    const passable = passes * CELL > 0.4 && passes > 0.4 * (end - start);
    if (width >= 0.55 && (passable || (width <= 2.6 && covered < 0.3 && visible > 0.3))) {
      const lintels = Array.from({ length: end - start }, (_, k) => {
        for (let z = 1.75; z < Math.min(2.7, top - 0.1); z += CELL) if (filled[grid.at((start + k + 0.5) * CELL, z)]) return z - CELL / 2;
        return NaN;
      }).filter((z) => !Number.isNaN(z));
      openings.push({
        kind: passable && width < 1.3 ? 'puerta' : 'hueco', wall, bottom: 0,
        from: start * CELL, to: Math.min(end * CELL, frame.length),
        top: lintels.length > 0.3 * (end - start) ? quantile(lintels, 0.5) : 2.05,
      });
    }
    start = end;
  }

  openings.push(...findClosed(points, frame, wall, top, grid, surface, wallColor)
    .filter((o) => !openings.some((other) => other.from < o.to && other.to > o.from)));

  // Ventanas: agujeros rectangulares con pared alrededor y nada adelante que los tape.
  for (const cells of grid.components((cell) => !filled[cell])) {
    const us = cells.map((cell) => cell % grid.width);
    const zs = cells.map((cell) => Math.floor(cell / grid.width));
    const [u0, u1, z0, z1] = [quantile(us, 0.03), quantile(us, 0.97) + 1, quantile(zs, 0.03), quantile(zs, 0.97) + 1];
    const [width, height] = [(u1 - u0) * CELL, (z1 - z0) * CELL];
    if (width < 0.35 || height < 0.35 || z0 * CELL < 0.3 || z0 * CELL > 1.9 || z1 * CELL > top - 0.1) continue;
    if (cells.length < 0.75 * (u1 - u0) * (z1 - z0) || cells.length > 1.35 * (u1 - u0) * (z1 - z0)) continue;
    if (cells.filter((cell) => front[cell]).length > 0.3 * cells.length) continue;
    if (openings.some((o) => o.from < u1 * CELL && o.to > u0 * CELL)) continue;
    // Detrás de un espejo el escáner ve la misma habitación, dada vuelta.
    const reflected = reflections.filter(({ u, z }) => u > u0 * CELL - 0.8 && u < u1 * CELL + 0.8 && z > z0 * CELL - 0.3 && z < z1 * CELL + 0.3);
    const mirror = reflected.length > 30 && reflected.filter(({ real }) => real).length > MIRRORED * reflected.length;
    // Un hueco chico o cortado por una esquina, sin nada detrás, es una zona sin escanear.
    const seenThrough = cells.filter((cell) => behind[cell]).length > 0.3 * cells.length;
    const whole = u0 > 1 && u1 < grid.width - 1 && width >= 0.5 && height >= 0.5;
    if (!mirror && !seenThrough && !whole) continue;
    openings.push({ kind: mirror ? 'espejo' : 'ventana', wall, from: u0 * CELL, to: u1 * CELL, bottom: z0 * CELL, top: z1 * CELL });
  }
  return openings;
}

/** Puertas, portones y ventanas cerradas: no son agujeros, pero cambian de color o están hundidas en la pared. */
function findClosed(points: Points, frame: ReturnType<typeof wallFrame>, wall: number, top: number, grid: Grid, surface: number[][], wallColor: Furniture['color']): Opening[] {
  const { position: p, color: c } = points;
  const share = (color: number[]) => {
    const sum = Math.max(color[0] + color[1] + color[2], 0.05);
    return color.map((v) => v / sum);
  };
  const luma = (color: number[]) => (color[0] + color[1] + color[2]) / 3;
  const usual = share(wallColor);
  const colors = surface.map((indices) => (indices.length ? [0, 1, 2].map((k) => indices.reduce((sum, i) => sum + c[i + k], 0) / indices.length) : null));
  const depths = surface.map((indices) => (indices.length ? indices.reduce((sum, i) => sum + frame.to(p[i], p[i + 1])[1], 0) / indices.length : NaN));
  const tinted = Uint8Array.from(colors, (color) => (color && share(color).reduce((sum, v, k) => sum + Math.abs(v - usual[k]), 0) > 0.2 ? 1 : 0));
  const dark = Uint8Array.from(colors, (color) => (color && luma(color) < 0.55 * luma(wallColor) ? 1 : 0));
  const result: Opening[] = [];
  const overlaps = (a: Opening) => result.some((b) => a.from < b.to && a.to > b.from && a.bottom < b.top && a.top > b.bottom);
  const countSeen = (u0: number, u1: number, z0: number, z1: number) => {
    let count = 0;
    for (let z = z0; z < z1; z++) for (let u = u0; u < u1; u++) if (colors[z * grid.width + u]) count++;
    return count;
  };
  const measure = (cells: number[]) => {
    const us = cells.map((cell) => cell % grid.width);
    const zs = cells.map((cell) => Math.floor(cell / grid.width));
    const [u0, u1, z0, z1] = [quantile(us, 0.03), quantile(us, 0.97) + 1, quantile(zs, 0.03), quantile(zs, 0.97) + 1];
    return {
      from: u0 * CELL, to: Math.min(u1 * CELL, frame.length), bottom: z0 * CELL, top: z1 * CELL,
      // Lo que no devolvió el láser, como un vidrio, no cuenta en contra.
      fill: cells.length / Math.max(countSeen(u0, u1, z0, z1), 1),
      color: medianColor(points, cells.flatMap((cell) => surface[cell]), [0.44, 0.22, 0.12]),
    };
  };
  const painted = grid.close(tinted, 1);
  for (const cells of grid.components((cell) => painted[cell] === 1)) {
    const { fill, color: leaf, ...box } = measure(cells);
    const [width, height] = [box.to - box.from, box.top - box.bottom];
    if (fill < 0.6 || box.bottom > 0.25) continue;
    if (width > 0.55 && width < 1.3 && height > 1.6 && box.top < 2.5) result.push({ kind: 'puerta', wall, ...box, bottom: 0, leaf });
    if (width > 1.9 && height > 0.8) {
      // Los portones suelen tener vidrio arriba: llegan hasta el último travesaño oscuro.
      const rows = Array.from({ length: grid.height }, (_, row) => {
        const values: number[] = [];
        for (let u = box.from + CELL / 2; u < box.to; u += CELL) {
          const color = colors[grid.at(u, (row + 0.5) * CELL)];
          if (color) values.push(luma(color));
        }
        return quantile(values, 0.5);
      });
      let lintel = box.top;
      for (let row = Math.ceil(1.7 / CELL); (row + 1) * CELL < Math.min(top - 0.25, 3); row++) {
        const around = Math.min(Math.max(rows[row - 1], rows[row - 2]), Math.max(rows[row + 1], rows[row + 2]));
        if (rows[row] < 0.85 * around) lintel = (row + 1) * CELL;
      }
      if (lintel < 1.6) continue;
      // Más arriba, contra la luz, el vidrio sale más claro que la pared.
      const above = rows.slice(Math.ceil(lintel / CELL) + 1, Math.floor((top - 0.15) / CELL));
      const glazed = above.length > 5 && quantile(above, 0.5) > 1.08 * luma(wallColor);
      const extent = { from: box.from, to: box.to, bottom: 0, leaf };
      result.push({ kind: 'porton', wall, ...extent, ...(glazed ? { transom: lintel, top: top - 0.06 } : { top: lintel }) });
    }
  }
  // Una ventana cerrada está hundida respecto de la pared que la rodea.
  const shaded = grid.close(dark, 1);
  for (const cells of [painted, shaded].flatMap((mask) => grid.components((cell) => mask[cell] === 1))) {
    const { fill, color: _, ...box } = measure(cells);
    const [width, height] = [box.to - box.from, box.top - box.bottom];
    if (fill < 0.6 || box.bottom < 0.6 || width < 0.3 || height < 0.15 || width > 3 || height > 1.8 || box.top > top - 0.1) continue;
    const members = new Set(cells);
    const around = new Set(cells.flatMap((cell) => grid.neighbors(cell, 4)).filter((cell) => !members.has(cell) && !dark[cell]));
    const depth = (list: Iterable<number>) => quantile([...list].map((cell) => depths[cell]).filter((v) => !Number.isNaN(v)), 0.5);
    const opening: Opening = { kind: 'ventana', wall, ...box };
    if (depth(cells) - depth(around) > 0.03 && !overlaps(opening)) result.push(opening);
  }
  return result;
}

/** Agrupa lo que sobresale del piso en cajas alineadas con las paredes y les pone nombre por su tamaño. */
function findFurniture(points: Points, outline: Point[], ceiling: Room['ceiling'], openings: Opening[], loft: Furniture | null) {
  const { position: p, normal: n } = points;
  const frames = outline.map((_, wall) => wallFrame(outline, wall));
  const xs = outline.map(([x]) => x);
  const ys = outline.map(([, y]) => y);
  const grid = new Grid(Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const samples = Array.from({ length: grid.size }, (): number[] => []);
  const floor = new Uint8Array(grid.size);
  const doors = openings.filter((o) => o.kind === 'puerta' && !o.leaf).flatMap((o) => findLeaf(points, frames[o.wall], o) ?? []);
  const indices = Array.from({ length: grid.size }, (): number[] => []);
  const inside = Uint8Array.from({ length: grid.size }, (_, cell) => (contains(outline, grid.center(cell)) ? 1 : 0));
  for (let i = 0; i < points.count * 3; i += 3) {
    const cell = grid.at(p[i], p[i + 1]);
    if (cell < 0 || !inside[cell]) continue;
    if (isFloor(points, i)) floor[cell] = 1;
    if (loft && p[i + 2] > loft.bottom - 0.15 && p[i] > loft.min[0] - 0.2 && p[i] < loft.max[0] + 0.2 && p[i + 1] > loft.min[1] - 0.2 && p[i + 1] < loft.max[1] + 0.2) continue;
    if (p[i + 2] < 0.1 || p[i + 2] > ceilingAt(ceiling, [p[i], p[i + 1]]) - 0.3) continue;
    const onWall = frames.some((frame) => {
      const [u, out] = frame.to(p[i], p[i + 1]);
      return u > -0.1 && u < frame.length + 0.1 && Math.abs(out) < 0.15 && -(n[i] * frame.outward[0] + n[i + 1] * frame.outward[1]) > 0.6;
    });
    const onDoor = doors.some(({ min, max }) => p[i] > min[0] - 0.06 && p[i] < max[0] + 0.06 && p[i + 1] > min[1] - 0.06 && p[i + 1] < max[1] + 0.06);
    if (onWall || onDoor) continue;
    samples[cell].push(p[i + 2]);
    indices[cell].push(i);
  }
  // La altura sale de las superficies de arriba; los costados solo cuentan en muebles altos, cuya tapa no se ve.
  const height = Float32Array.from(samples, (values, cell) => {
    const tops = indices[cell].filter((i) => n[i + 2] > 0.5).map((i) => p[i + 2]);
    if (tops.length > 1) return quantile(tops, 0.9);
    const high = values.length > 1 ? quantile(values, 0.9) : 0;
    return high > 1.6 && quantile(values, 0.05) < 1 ? high : 0;
  });
  // De los muebles altos solo se ve el frente: lo que queda sin ver hasta la pared es parte del mueble.
  for (const cell of [...height.keys()].filter((c) => height[c] > 1.6)) {
    const [x, y] = grid.center(cell);
    let outward: Point | null = null;
    let distance = 0.9;
    for (const frame of frames) {
      const [u, out] = frame.to(x, y);
      if (u > 0 && u < frame.length && out < 0 && -out < distance) [outward, distance] = [frame.outward, -out];
    }
    for (let step = CELL; outward && step < distance; step += CELL) {
      const next = grid.at(x + outward[0] * step, y + outward[1] * step);
      if (next < 0 || floor[next]) break;
      height[next] = Math.max(height[next], height[cell]);
    }
  }
  const smooth = height.map((v, cell) => {
    if (v === 0) return 0;
    return quantile([v, ...grid.neighbors(cell, 1).map((next) => height[next]).filter((h) => h > 0)], 0.5);
  });
  const tub = findTub(points, outline, grid);
  const taken = (cell: number) => {
    const [x, y] = grid.center(cell);
    return tub !== null && x > tub.min[0] && x < tub.max[0] && y > tub.min[1] && y < tub.max[1];
  };
  const boxes = grid
    .components((cell) => smooth[cell] > 0.12 && !taken(cell), (a, b) => Math.abs(smooth[a] - smooth[b]) < 0.13 || Math.min(smooth[a], smooth[b]) > 1.6)
    .map((cells) => {
      const centers = cells.map((cell) => grid.center(cell));
      /** Tramo donde el mueble ocupa buena parte de su largo; lo demás son cosas pegadas a él. */
      const range = (axis: number): [number, number] => {
        const slices = new Map<number, number>();
        for (const c of centers) slices.set(c[axis], (slices.get(c[axis]) ?? 0) + 1);
        const usual = quantile([...slices.values()], 0.75);
        const values = [...slices].filter(([, count]) => count >= 0.5 * usual).map(([value]) => value);
        return [Math.min(...values) - CELL / 2, Math.max(...values) + CELL / 2];
      };
      const [[x0, x1], [y0, y1]] = [range(0), range(1)];
      const members = cells.flatMap((cell) => indices[cell]);
      return {
        cells: cells.length, min: [x0, y0] as Point, max: [x1, y1] as Point, bottom: 0,
        top: quantile(cells.map((cell) => smooth[cell]), 0.6),
        color: medianColor(points, members, [0.65, 0.6, 0.55]), members,
      };
    })
    .filter(({ min, max, cells }) => cells * CELL * CELL > 0.04 && Math.max(max[0] - min[0], max[1] - min[1]) > 0.3);

  const small = polygonArea(outline) < 9;
  const bathroom = tub !== null || (small && openings.some((o) => o.kind === 'espejo'));
  const furniture = (bathroom ? joinToilets(boxes, frames) : joinChairs(boxes)).flatMap(({ cells, members, ...box }): Furniture[] => {
    const [short, long] = [box.max[0] - box.min[0], box.max[1] - box.min[1]].sort((a, b) => a - b);
    if (cells * CELL * CELL < 0.09 || short <= 0.2) return [];
    if ('kind' in box) return [box as Furniture];
    return [describe(points, box, members, short, long, bathroom, frames)];
  });
  // Con un solo artefacto bajo y sin mochila, lo más probable es que sea el inodoro.
  const bidets = furniture.filter((f) => f.kind === 'bidet');
  if (bidets.length && !furniture.some((f) => f.kind === 'inodoro')) bidets[0].kind = 'inodoro';
  if (tub) furniture.push(tub);
  // Lo que cae casi entero dentro de otro mueble más grande es algo apoyado encima.
  const area = (f: Furniture) => (f.max[0] - f.min[0]) * (f.max[1] - f.min[1]);
  furniture.sort((a, b) => area(b) - area(a));
  const kept: Furniture[] = [];
  for (const item of furniture) {
    const hidden = kept.some((other) => {
      const w = Math.min(item.max[0], other.max[0]) - Math.max(item.min[0], other.min[0]);
      const h = Math.min(item.max[1], other.max[1]) - Math.max(item.min[1], other.min[1]);
      return w > 0 && h > 0 && w * h > 0.55 * area(item);
    });
    if (!hidden) kept.push(item);
  }
  return { furniture: kept, doors };
}

/** Hoja abierta hacia adentro: una superficie vertical perpendicular a la pared, junto a una de las jambas. */
function findLeaf(points: Points, frame: ReturnType<typeof wallFrame>, door: Opening): Furniture | null {
  const { position: p, normal: n } = points;
  const width = Math.min(Math.max(door.to - door.from, 0.6), 1);
  let best: Furniture | null = null;
  let bestCoverage = 0.5;
  for (const jamb of [door.from, door.to]) {
    const seen = new Set<number>();
    const members: number[] = [];
    const offsets: number[] = [];
    for (let i = 0; i < points.count * 3; i += 3) {
      const [u, out] = frame.to(p[i], p[i + 1]);
      if (Math.abs(u - jamb) > 0.15 || out > -0.05 || out < -width || p[i + 2] < 0.3 || p[i + 2] > 1.8) continue;
      if (Math.abs(n[i] * frame.outward[1] - n[i + 1] * frame.outward[0]) < 0.85) continue;
      seen.add(Math.floor(-out / CELL) * 100 + Math.floor(p[i + 2] / CELL));
      members.push(i);
      offsets.push(u);
    }
    const coverage = (seen.size * CELL * CELL) / ((width - 0.05) * 1.5);
    if (coverage <= bestCoverage) continue;
    bestCoverage = coverage;
    const u = quantile(offsets, 0.5);
    const corners = [[u - 0.02, 0], [u + 0.02, -width]].map(([along, out]): Point => {
      const [x, y] = frame.at(along);
      return [x + frame.outward[0] * out, y + frame.outward[1] * out];
    });
    best = {
      kind: 'hoja', bottom: 0, top: door.top - 0.02, color: medianColor(points, members, [0.44, 0.22, 0.12]),
      min: [Math.min(corners[0][0], corners[1][0]), Math.min(corners[0][1], corners[1][1])],
      max: [Math.max(corners[0][0], corners[1][0]), Math.max(corners[0][1], corners[1][1])],
    };
  }
  return best;
}

interface Bulk { cells: number; members: number[]; min: Point; max: Point; bottom: number; top: number; color: Furniture['color']; kind?: FurnitureKind; front?: Point }

/** Bañera de pared a pared: un borde a la altura de las rodillas a lo largo de la pared y otro enfrente, con un hueco en el medio. */
function findTub(points: Points, outline: Point[], grid: Grid): Furniture | null {
  if (polygonArea(outline) > 14) return null;
  const { position: p, normal: n } = points;
  const edge = new Uint8Array(grid.size);
  for (const i of select(points, (k) => n[k + 2] > 0.5 && p[k + 2] > 0.27 && p[k + 2] < 0.65)) {
    const cell = grid.at(p[i], p[i + 1]);
    if (cell >= 0) edge[cell] = 1;
  }
  for (let wall = 0; wall < outline.length; wall++) {
    const frame = wallFrame(outline, wall);
    if (frame.length < 1.15 || frame.length > 2.1) continue;
    /** Parte de una franja paralela a la pared que está a la altura de un borde de bañera. */
    const rim = (...distances: number[]) => {
      let count = 0;
      let total = 0;
      for (let u = CELL / 2; u < frame.length; u += CELL, total++) {
        const [x, y] = frame.at(u);
        if (distances.some((d) => edge[grid.at(x - frame.outward[0] * d, y - frame.outward[1] * d)])) count++;
      }
      return count / total;
    };
    if (rim(0.03, 0.08, 0.13) < 0.6 || Math.min(rim(0.3), rim(0.35), rim(0.4)) > 0.5) continue;
    let depth = 0;
    for (let d = 0.5; d < 0.95; d += CELL / 2) if (rim(d) > 0.6) depth = d;
    if (!depth) continue;
    const corners = [frame.at(0), frame.at(frame.length)].flatMap(([x, y]): Point[] => [[x, y], [x - frame.outward[0] * depth, y - frame.outward[1] * depth]]);
    const min: Point = [Math.min(...corners.map(([x]) => x)), Math.min(...corners.map(([, y]) => y))];
    const max: Point = [Math.max(...corners.map(([x]) => x)), Math.max(...corners.map(([, y]) => y))];
    const members = select(points, (i) => {
      const [x, y, z] = [p[i], p[i + 1], p[i + 2]];
      return x > min[0] && x < max[0] && y > min[1] && y < max[1] && z > 0.2 && z < 0.6 && n[i + 2] > 0.7;
    });
    const top = quantile(members.map((i) => p[i + 2]), 0.6);
    return { kind: 'banera', min, max, bottom: 0, top, color: medianColor(points, members, [0.9, 0.9, 0.9]) };
  }
  return null;
}

/** Un artefacto bajo con otro angosto y más alto detrás, contra la pared, es un inodoro con su mochila. */
function joinToilets(boxes: Bulk[], frames: ReturnType<typeof wallFrame>[]): Bulk[] {
  const result = [...boxes];
  for (const bowl of boxes) {
    if (bowl.top < 0.28 || bowl.top > 0.55) continue;
    const tank = result.find((other) => {
      const sizes = [0, 1].map((k) => other.max[k] - other.min[k]).sort((a, b) => a - b);
      const gap = Math.max(...[0, 1].map((k) => Math.max(other.min[k] - bowl.max[k], bowl.min[k] - other.max[k])));
      // Tiene que estar justo detrás, no detrás del artefacto de al lado.
      const behind = [0, 1].some((k) => Math.min(other.max[k], bowl.max[k]) - Math.max(other.min[k], bowl.min[k]) > 0.6 * sizes[1]);
      const middle: Point = [(other.min[0] + other.max[0]) / 2, (other.min[1] + other.max[1]) / 2];
      const againstWall = frames.some((frame) => {
        const [u, out] = frame.to(...middle);
        return u > 0 && u < frame.length && out > -0.25;
      });
      return other !== bowl && other.top > 0.6 && other.top < 1.1 && sizes[0] < 0.3 && sizes[1] < 0.6 && gap < 0.12 && behind && againstWall;
    });
    if (!tank) continue;
    result.splice(result.indexOf(tank), 1);
    result[result.indexOf(bowl)] = {
      ...bowl, kind: 'inodoro', top: tank.top,
      min: [Math.min(bowl.min[0], tank.min[0]), Math.min(bowl.min[1], tank.min[1])],
      max: [Math.max(bowl.max[0], tank.max[0]), Math.max(bowl.max[1], tank.max[1])],
    };
  }
  return result;
}

/** Un asiento con una franja angosta y más alta en un costado es una silla con su respaldo, o varias en fila. */
function joinChairs(boxes: Bulk[]): Bulk[] {
  const result = [...boxes];
  for (const seat of boxes) {
    if (seat.top < 0.35 || seat.top > 0.65) continue;
    for (const axis of [0, 1]) {
      const other = 1 - axis;
      const length = seat.max[other] - seat.min[other];
      const depth = (b: Bulk) => Math.max(seat.max[axis], b.max[axis]) - Math.min(seat.min[axis], b.min[axis]);
      const back = result.find((b) => b !== seat && depth(b) > 0.38 && depth(b) < 0.75 && b.top > 0.7 && b.top < 1.15 && b.max[axis] - b.min[axis] < 0.3
        && Math.max(b.min[axis] - seat.max[axis], seat.min[axis] - b.max[axis]) < 0.12
        && Math.min(b.max[other], seat.max[other]) - Math.max(b.min[other], seat.min[other]) > 0.6 * length);
      if (!back || length < 0.35 || length > 2.2) continue;
      const count = Math.max(1, Math.round(length / 0.47));
      const away = back.min[axis] > seat.min[axis] ? -1 : 1;
      const [low, high] = [Math.min(seat.min[axis], back.min[axis]), Math.max(seat.max[axis], back.max[axis])];
      result.splice(result.indexOf(back), 1);
      result.splice(result.indexOf(seat), 1, ...Array.from({ length: count }, (_, k): Bulk => {
        const [min, max]: Point[] = [[0, 0], [0, 0]];
        [min[axis], max[axis]] = [low, high];
        [min[other], max[other]] = [seat.min[other] + (k * length) / count + 0.01, seat.min[other] + ((k + 1) * length) / count - 0.01];
        return { ...seat, kind: 'silla', top: back.top, min, max, front: axis ? [0, away] : [away, 0] };
      }));
      break;
    }
  }
  return result;
}

/** Le pone nombre a una caja por su tamaño, su color y lo que se ve de sus costados. */
function describe(points: Points, box: Omit<Bulk, 'cells' | 'members'>, members: number[], short: number, long: number, bathroom: boolean, frames: ReturnType<typeof wallFrame>[]): Furniture {
  const { position: p, normal: n } = points;
  const { min, max, top } = box;
  const area = (max[0] - min[0]) * (max[1] - min[1]);
  const pale = Math.max(...box.color) - Math.min(...box.color) < 0.12 && Math.max(...box.color) > 0.45;
  if (short > 1.2 && short < 2.2 && long > 3 && long < 5.6 && top > 0.8 && top < 2.2) {
    for (const k of [0, 1]) {
      const values = members.map((i) => p[i + k]);
      [min[k], max[k]] = [quantile(values, 0.002), quantile(values, 0.998)];
    }
    // El capó es más bajo que la parte de atrás.
    const axis = max[0] - min[0] > max[1] - min[1] ? 0 : 1;
    const end = (test: (t: number) => boolean) => quantile(members.filter((i) => n[i + 2] > 0.5 && test((p[i + axis] - min[axis]) / long)).map((i) => p[i + 2]), 0.6);
    const way = end((t) => t < 0.25) < end((t) => t > 0.75) ? -1 : 1;
    return { ...box, kind: 'auto', top: quantile(members.map((i) => p[i + 2]), 0.97), front: axis ? [0, way] : [way, 0] };
  }
  const bottom = quantile(members.map((i) => p[i + 2]), 0.15);
  if (top > 1.3 && bottom > 0.5 && long < 0.6 && short < 0.5) return { ...box, kind: 'termotanque', bottom };
  if (top > 1.3 && top < 2.05 && short > 0.45 && long < 0.95 && pale) return { ...box, kind: 'heladera' };
  if (top > 1.5) return { ...box, kind: 'ropero' };
  const byWall = frames.some((frame) => {
    const reach = [min, max, [min[0], max[1]] as Point, [max[0], min[1]] as Point].map((corner) => frame.to(...corner));
    return reach.some(([u, out]) => u > -0.1 && u < frame.length + 0.1 && out > -0.2);
  });
  if (bathroom && byWall) {
    if (top > 0.65 && top < 1.05 && short > 0.3) return { ...box, kind: 'vanitory' };
    if (top > 0.2 && top < 0.5 && short > 0.25 && long > 0.42 && long < 0.75 && pale) return { ...box, kind: 'bidet' };
  }
  if (short > 0.75 && long > 1.6 && top > 0.25 && top < 0.85) return { ...box, kind: 'cama' };
  // Una mesa deja ver por debajo; un mueble cerrado tiene los costados llenos.
  const sides = new Set<string>();
  for (const i of members) {
    if (Math.abs(n[i + 2]) < 0.4 && p[i + 2] > 0.15 && p[i + 2] < top - 0.12) sides.add([p[i], p[i + 1], p[i + 2]].map((v) => Math.floor(v / CELL)).join());
  }
  const closed = sides.size * CELL * CELL > 0.8 * long * (top - 0.27);
  if (top > 0.55 && top < 1.1 && long > 0.65) return { ...box, kind: closed ? 'mueble' : 'mesa' };
  if (long < 0.75 && area < 0.45 && top > 0.35 && top < 1.1) return { ...box, kind: top < 0.6 ? 'banqueta' : 'silla' };
  return { ...box, kind: 'mueble' };
}

export function contains(outline: Point[], [x, y]: Point): boolean {
  let result = false;
  outline.forEach(([ax, ay], k) => {
    const [bx, by] = outline[(k + 1) % outline.length];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) result = !result;
  });
  return result;
}
