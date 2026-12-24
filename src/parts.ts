import { ceilingAt, wallFrame, type Furniture, type Opening, type Point, type Room } from './room';

export type Vec = [number, number, number];
export type Rgb = [number, number, number];

/** Contorno plano, con agujeros, extruido según un vector. Las caras miran hacia afuera del cuerpo. */
export interface Prism {
  loop: Vec[];
  holes: Vec[][];
  extrude: Vec;
  material: string;
}

export type Tag = 'Paredes' | 'Paredes frente' | 'Piso' | 'Techo' | 'Aberturas' | 'Muebles';

/** Un grupo de SketchUp con nombre y etiqueta. */
export interface Part {
  name: string;
  tag: Tag;
  prisms: Prism[];
  /** Hacia dónde mira la cara exterior de paredes y techo, para ocultar los que tapan la vista. */
  outward?: Vec;
  /** Elemento detectado que representa, por ejemplo «opening-0» o «furniture-2». */
  source?: string;
}

export interface Material { color: Rgb; opacity: number }

/** Espesor supuesto: el escaneo solo ve la cara interior de las paredes. */
export const WALL_THICKNESS = 0.15;

const FURNITURE_NAMES: Record<Furniture['kind'], string> = {
  cama: 'Cama', ropero: 'Ropero', mesa: 'Mesa', silla: 'Silla', mueble: 'Mueble', hoja: 'Hoja de puerta',
};

export function buildParts(room: Room): { parts: Part[]; materials: Record<string, Material> } {
  const materials: Record<string, Material> = {
    Pared: { color: room.colors.wall, opacity: 1 },
    Piso: { color: room.colors.floor, opacity: 1 },
    Techo: { color: room.colors.ceiling, opacity: 1 },
    Marco: { color: [0.35, 0.24, 0.16], opacity: 1 },
    Vidrio: { color: [0.75, 0.84, 0.88], opacity: 0.5 },
    Herrajes: { color: [0.2, 0.2, 0.21], opacity: 1 },
    'Ropa de cama': { color: [0.93, 0.9, 0.86], opacity: 1 },
  };
  const parts: Part[] = [];
  const { outline } = room;

  outline.forEach((_, wall) => {
    const openings = room.openings.filter((o) => o.wall === wall && o.kind !== 'espejo');
    const { outward } = wallFrame(outline, wall);
    // Se ocultan al abrir las dos que miran a la cámara, como en una vista en corte.
    const front = outward[0] + outward[1] < 0;
    parts.push({
      name: `Pared ${wall + 1}`, tag: front ? 'Paredes frente' : 'Paredes', outward: [...outward, 0],
      prisms: [buildWall(room, wall, openings)],
    });
  });
  const slab = offset(outline, WALL_THICKNESS);
  const roof = slab.map((point): Vec => [...point, ceilingAt(room.ceiling, point)]);
  parts.push({ name: 'Piso', tag: 'Piso', prisms: [{ loop: slab.map((p): Vec => [...p, -0.1]), holes: [], extrude: [0, 0, 0.1], material: 'Piso' }] });
  parts.push({ name: 'Techo', tag: 'Techo', outward: [0, 0, 1], prisms: [{ loop: roof, holes: [], extrude: [0, 0, 0.12], material: 'Techo' }] });

  room.openings.forEach((opening, k) => {
    const prisms = buildOpening(room, opening);
    if (prisms.length) {
      parts.push({ name: `${opening.kind[0].toUpperCase()}${opening.kind.slice(1)} ${k + 1}`, tag: 'Aberturas', prisms, source: `opening-${k}` });
    }
  });
  room.furniture.forEach((item, k) => {
    const material = `${FURNITURE_NAMES[item.kind]} ${k + 1}`;
    materials[material] = { color: item.color, opacity: 1 };
    parts.push({
      name: material, tag: item.kind === 'hoja' ? 'Aberturas' : 'Muebles', source: `furniture-${k}`,
      prisms: buildFurniture(room, item, material),
    });
  });
  return { parts, materials };
}

const isConvex = (outline: Point[], k: number) => {
  const [a, b, c] = [-1, 0, 1].map((d) => outline[(k + d + outline.length) % outline.length]);
  return (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) > 0;
};

/** Pared con sus vanos. Cada una cubre la esquina donde empieza, así no se superponen. */
function buildWall(room: Room, wall: number, openings: Opening[]): Prism {
  const { outline, ceiling } = room;
  const frame = wallFrame(outline, wall);
  const start = isConvex(outline, wall) ? -WALL_THICKNESS : WALL_THICKNESS;
  const end = frame.length;
  const at = (u: number, z: number): Vec => [...frame.at(u), z];
  const loop: Vec[] = [at(start, 0)];
  const holes: Vec[][] = [];
  let reached = start;
  for (const opening of [...openings].sort((a, b) => a.from - b.from)) {
    const from = Math.max(opening.from, reached + 0.02);
    const to = Math.min(opening.to, end - 0.02);
    const top = Math.min(opening.top, ceilingAt(ceiling, frame.at(from)) - 0.05, ceilingAt(ceiling, frame.at(to)) - 0.05);
    if (to - from < 0.05 || top - opening.bottom < 0.05) continue;
    reached = to;
    if (opening.bottom < 0.05) loop.push(at(from, 0), at(from, top), at(to, top), at(to, 0));
    else holes.push([at(from, opening.bottom), at(to, opening.bottom), at(to, top), at(from, top)]);
  }
  loop.push(at(end, 0), at(end, ceilingAt(ceiling, frame.at(end))), at(start, ceilingAt(ceiling, frame.at(start))));
  return { loop, holes, extrude: [frame.outward[0] * WALL_THICKNESS, frame.outward[1] * WALL_THICKNESS, 0], material: 'Pared' };
}

/** Agranda el contorno hacia afuera. Vale para contornos de ángulos rectos. */
function offset(outline: Point[], distance: number): Point[] {
  return outline.map((point, k) => {
    const before = wallFrame(outline, (k + outline.length - 1) % outline.length).outward;
    const after = wallFrame(outline, k).outward;
    return [point[0] + (before[0] + after[0]) * distance, point[1] + (before[1] + after[1]) * distance];
  });
}

/** Caja en un sistema propio: u a lo ancho, v de atrás hacia adelante y z hacia arriba. */
type Box = (u0: number, u1: number, v0: number, v1: number, z0: number, z1: number, material: string) => Prism;

const boxes = (origin: Point, across: Point, forward: Point): Box => (u0, u1, v0, v1, z0, z1, material) => {
  const at = (u: number, v: number): Vec => [origin[0] + across[0] * u + forward[0] * v, origin[1] + across[1] * u + forward[1] * v, z0];
  return { loop: [at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)], holes: [], extrude: [0, 0, z1 - z0], material };
};

function buildOpening(room: Room, { kind, wall, from, to, bottom, top }: Opening): Prism[] {
  if (kind !== 'ventana' && kind !== 'espejo') return [];
  const frame = wallFrame(room.outline, wall);
  const box = boxes(frame.at(0), [frame.outward[1] * -1, frame.outward[0]], frame.outward);
  const [near, far, glass] = kind === 'ventana' ? [0.04, 0.1, 0.07] : [-0.03, 0, -0.03];
  const w = 0.05;
  return [
    box(from, to, near, far, bottom, bottom + w, 'Marco'),
    box(from, to, near, far, top - w, top, 'Marco'),
    box(from, from + w, near, far, bottom + w, top - w, 'Marco'),
    box(to - w, to, near, far, bottom + w, top - w, 'Marco'),
    box(from + w, to - w, glass, glass + 0.01, bottom + w, top - w, 'Vidrio'),
  ];
}

function buildFurniture(room: Room, { kind, min, max, top, color: _, bottom }: Furniture, own: string): Prism[] {
  const size: Point = [max[0] - min[0], max[1] - min[1]];
  // El respaldo va contra la pared más cercana; en una cama, contra la de uno de los lados cortos.
  const directions: Point[] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const allowed = kind === 'cama' ? directions.filter((d) => (size[0] > size[1] ? d[0] : d[1]) !== 0) : directions;
  const center: Point = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2];
  const gap = (back: Point) => {
    const edge: Point = [center[0] + (back[0] * size[0]) / 2, center[1] + (back[1] * size[1]) / 2];
    return Math.min(...room.outline.map((__, wall) => {
      const frame = wallFrame(room.outline, wall);
      const [u, out] = frame.to(...edge);
      const faces = frame.outward[0] * back[0] + frame.outward[1] * back[1] > 0.9;
      return faces && u > -0.1 && u < frame.length + 0.1 ? Math.abs(out) : Infinity;
    }));
  };
  const back = allowed.reduce((best, d) => (gap(d) < gap(best) ? d : best));
  const forward: Point = [-back[0], -back[1]];
  const across: Point = [-back[1], back[0]];
  const width = back[0] ? size[1] : size[0];
  const depth = back[0] ? size[0] : size[1];
  const origin: Point = [
    center[0] + (back[0] * depth) / 2 - (across[0] * width) / 2,
    center[1] + (back[1] * depth) / 2 - (across[1] * width) / 2,
  ];
  const box = boxes(origin, across, forward);
  const legs = (height: number, leg: number) => [0.02, width - 0.02 - leg].flatMap((u) => [0.02, depth - 0.02 - leg]
    .map((v) => box(u, u + leg, v, v + leg, 0, height, own)));

  switch (kind) {
    case 'cama': {
      const mattress = Math.max(top - 0.05, 0.3);
      const pillows = width > 1.25 ? 2 : 1;
      const share = width / pillows;
      return [
        box(0, width, 0.06, depth, 0.08, mattress * 0.55, own),
        box(0, width, 0.06, depth, mattress * 0.55, mattress, 'Ropa de cama'),
        box(-0.01, width + 0.01, depth * 0.45, depth + 0.01, mattress * 0.6, mattress + 0.03, own),
        box(-0.05, width + 0.05, 0, 0.06, 0, mattress + 0.55, own),
        ...Array.from({ length: pillows }, (__, k) => box(k * share + 0.08, (k + 1) * share - 0.08, 0.1, 0.48, mattress, mattress + 0.12, 'Ropa de cama')),
      ];
    }
    case 'ropero': {
      const doors = Math.max(2, Math.round(width / 0.6));
      const share = width / doors;
      return [
        box(0, width, 0, depth - 0.02, 0, top, own),
        ...Array.from({ length: doors }, (__, k) => box(k * share + 0.01, (k + 1) * share - 0.01, depth - 0.02, depth, 0.05, top - 0.03, own)),
        ...Array.from({ length: doors }, (__, k) => {
          const u = k % 2 ? k * share + 0.05 : (k + 1) * share - 0.07;
          return box(u, u + 0.02, depth, depth + 0.02, top * 0.45, top * 0.45 + 0.15, 'Herrajes');
        }),
      ];
    }
    case 'mesa':
      return [box(0, width, 0, depth, top - 0.04, top, own), ...legs(top - 0.04, 0.05)];
    case 'silla': {
      const seat = Math.min(top, 0.47);
      return [box(0, width, 0, depth, seat - 0.04, seat, own), box(0, width, 0, 0.04, seat, Math.max(top, 0.88), own), ...legs(seat - 0.04, 0.04)];
    }
    case 'hoja': {
      const handle: Prism[] = [];
      const [thin, long] = size[0] < size[1] ? [0, 1] : [1, 0];
      const free = gapToWalls(room, min, long) > gapToWalls(room, max, long) ? min[long] + 0.06 : max[long] - 0.06;
      const [low, high]: Point[] = [[0, 0], [0, 0]];
      low[thin] = min[thin] - 0.05; high[thin] = max[thin] + 0.05;
      low[long] = free - 0.02; high[long] = free + 0.02;
      handle.push(boxes([0, 0], [1, 0], [0, 1])(low[0], high[0], low[1], high[1], 0.98, 1.02, 'Herrajes'));
      return [boxes([0, 0], [1, 0], [0, 1])(min[0], max[0], min[1], max[1], 0.01, top, own), ...handle];
    }
    default:
      return [box(0, width, 0, depth, bottom, top, own)];
  }
}

const gapToWalls = ({ outline }: Room, point: Point, axis: number) => Math.min(...outline.map((corner) => Math.abs(corner[axis] - point[axis])));

/** Caras del cuerpo, orientadas hacia afuera. Los laterales son cuadriláteros; las tapas pueden tener agujeros. */
export function prismFaces({ loop, holes, extrude }: Prism): { points: Vec[]; holes: Vec[][] }[] {
  const moved = (point: Vec): Vec => [point[0] + extrude[0], point[1] + extrude[1], point[2] + extrude[2]];
  const forward = (points: Vec[]) => {
    const normal = [0, 0, 0];
    points.forEach((p, i) => {
      const q = points[(i + 1) % points.length];
      normal[0] += (p[1] - q[1]) * (p[2] + q[2]);
      normal[1] += (p[2] - q[2]) * (p[0] + q[0]);
      normal[2] += (p[0] - q[0]) * (p[1] + q[1]);
    });
    return normal[0] * extrude[0] + normal[1] * extrude[1] + normal[2] * extrude[2] > 0;
  };
  const oriented = (points: Vec[], ahead: boolean) => (forward(points) === ahead ? points : [...points].reverse());
  const outer = oriented(loop, true);
  const inner = holes.map((hole) => oriented(hole, false));
  const sides = (points: Vec[]) => points.map((p, i) => {
    const q = points[(i + 1) % points.length];
    return { points: [p, q, moved(q), moved(p)], holes: [] };
  });
  return [
    { points: [...outer].reverse(), holes: inner.map((hole) => [...hole].reverse()) },
    { points: outer.map(moved), holes: inner.map((hole) => hole.map(moved)) },
    ...sides(outer), ...inner.flatMap(sides),
  ];
}
