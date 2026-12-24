import { align } from './align';
import { bounds, faceCount, scaledNormal, ScanError, type Mesh, type Options } from './mesh';

/** Un punto del plano, en metros. */
export type Point = [number, number];
export type OpeningKind = 'puerta' | 'ventana' | 'hueco' | 'espejo';
export type FurnitureKind = 'cama' | 'ropero' | 'mesa' | 'silla' | 'mueble' | 'hoja';

export interface Opening {
  kind: OpeningKind;
  /** Índice de la pared: va de outline[wall] al vértice siguiente. */
  wall: number;
  /** Tramo sobre la pared, en metros desde su comienzo, y alturas sobre el piso. */
  from: number;
  to: number;
  bottom: number;
  top: number;
}

export interface Furniture {
  kind: FurnitureKind;
  min: Point;
  max: Point;
  bottom: number;
  top: number;
  color: [number, number, number];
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
  const outline = findOutline(points, region, ceiling);
  const openings = outline.flatMap((_, wall) => findOpenings(points, outline, wall, ceiling!));
  const { furniture, doors } = findFurniture(points, outline, ceiling, openings);
  // Con poca luz los colores salen apagados: se aclaran todos en la proporción que deja clara la pared.
  const wall = medianColor(points, select(points, (i) => Math.abs(points.normal[i + 2]) < 0.2 && points.position[i + 2] > 1.4
    && region.has(points.position[i], points.position[i + 1])), [0.87, 0.85, 0.8]);
  const gain = Math.min(Math.max(0.88 / Math.max(...wall, 0.01), 1), 2);
  const lighten = (color: Furniture['color']) => color.map((v) => Math.min(v * gain, 1)) as Furniture['color'];
  // La esquina en el origen facilita ubicar el modelo en SketchUp.
  const corner: Point = [Math.min(...outline.map(([x]) => x)), Math.min(...outline.map(([, y]) => y))];
  const move = ([x, y]: Point): Point => [x - corner[0], y - corner[1]];
  return {
    outline: outline.map(move),
    ceiling: [ceiling[0], ceiling[1], ceilingAt(ceiling, corner)],
    ceilingSeen, openings,
    furniture: [...doors, ...furniture].map((item) => ({ ...item, min: move(item.min), max: move(item.max), color: lighten(item.color) })),
    colors: {
      wall: lighten(wall),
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
function findOutline(points: Points, region: Region, ceiling: Room['ceiling']): Point[] {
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
    const area = corners.reduce((sum, [x, y], k) => {
      const [a, b] = corners[(k + 1) % corners.length];
      return sum + (x * b - a * y) / 2;
    }, 0);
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
function findOpenings(points: Points, outline: Point[], wall: number, ceiling: Room['ceiling']): Opening[] {
  const { position: p, normal: n } = points;
  const frame = wallFrame(outline, wall);
  if (frame.length < 0.5) return [];
  const top = Math.min(ceilingAt(ceiling, frame.at(0)), ceilingAt(ceiling, frame.at(frame.length)));
  const grid = new Grid(0, 0, frame.length, top);
  const solid = new Uint8Array(grid.size);
  const front = new Uint8Array(grid.size);
  const crossing = new Set<number>();
  for (let i = 0; i < points.count * 3; i += 3) {
    const [u, out] = frame.to(p[i], p[i + 1]);
    if (u < 0 || u >= frame.length || out < -1 || out > 0.6) continue;
    const cell = grid.at(u, p[i + 2]);
    if (out > 0.12 && isFloor(points, i)) crossing.add(Math.floor(u / CELL));
    if (cell < 0) continue;
    const facing = -(n[i] * frame.outward[0] + n[i + 1] * frame.outward[1]);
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
    const width = (end - start) * CELL;
    const passable = passes * CELL > 0.4 && passes > 0.4 * (end - start);
    if (width >= 0.55 && (passable || (width <= 2.6 && covered < 0.3))) {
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
    openings.push({ kind: 'ventana', wall, from: u0 * CELL, to: u1 * CELL, bottom: z0 * CELL, top: z1 * CELL });
  }
  return openings;
}

/** Agrupa lo que sobresale del piso en cajas alineadas con las paredes y les pone nombre por su tamaño. */
function findFurniture(points: Points, outline: Point[], ceiling: Room['ceiling'], openings: Opening[]) {
  const { position: p, normal: n } = points;
  const frames = outline.map((_, wall) => wallFrame(outline, wall));
  const xs = outline.map(([x]) => x);
  const ys = outline.map(([, y]) => y);
  const grid = new Grid(Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const samples = Array.from({ length: grid.size }, (): number[] => []);
  const floor = new Uint8Array(grid.size);
  const doors = openings.filter((o) => o.kind === 'puerta').flatMap((o) => findLeaf(points, frames[o.wall], o) ?? []);
  const indices = Array.from({ length: grid.size }, (): number[] => []);
  const inside = Uint8Array.from({ length: grid.size }, (_, cell) => (contains(outline, grid.center(cell)) ? 1 : 0));
  for (let i = 0; i < points.count * 3; i += 3) {
    const cell = grid.at(p[i], p[i + 1]);
    if (cell < 0 || !inside[cell]) continue;
    if (isFloor(points, i)) floor[cell] = 1;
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
  const height = Float32Array.from(samples, (values) => (values.length > 1 ? quantile(values, 0.9) : 0));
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
    return quantile([v, ...grid.neighbors(cell, 2).map((next) => height[next]).filter((h) => h > 0)], 0.5);
  });
  const boxes = grid
    .components((cell) => smooth[cell] > 0.12, (a, b) => Math.abs(smooth[a] - smooth[b]) < 0.13 || Math.min(smooth[a], smooth[b]) > 1.6)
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
        color: medianColor(points, members, [0.65, 0.6, 0.55]),
      };
    })
    .filter(({ min, max, cells }) => cells * CELL * CELL > 0.04 && Math.max(max[0] - min[0], max[1] - min[1]) > 0.3);

  const furniture = boxes.flatMap(({ cells, ...box }): Furniture[] => {
    const [short, long] = [box.max[0] - box.min[0], box.max[1] - box.min[1]].sort((a, b) => a - b);
    return cells * CELL * CELL > 0.1 && short > 0.2 ? [{ ...box, kind: classify(short, long, box.top) }] : [];
  });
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

function classify(short: number, long: number, height: number): FurnitureKind {
  if (height > 1.5) return 'ropero';
  if (short > 0.75 && long > 1.6 && height > 0.25 && height < 0.85) return 'cama';
  if (height > 0.55 && height < 1 && long > 0.65) return 'mesa';
  if (long < 0.7 && height > 0.35 && height < 1.1) return 'silla';
  return 'mueble';
}

export function contains(outline: Point[], [x, y]: Point): boolean {
  let result = false;
  outline.forEach(([ax, ay], k) => {
    const [bx, by] = outline[(k + 1) % outline.length];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) result = !result;
  });
  return result;
}
