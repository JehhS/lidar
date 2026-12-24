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

export const TAGS = ['Paredes', 'Paredes frente', 'Piso', 'Techo', 'Entrepiso', 'Aberturas', 'Aberturas frente', 'Muebles'] as const;
export type Tag = (typeof TAGS)[number];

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
  banqueta: 'Banqueta', heladera: 'Heladera', termotanque: 'Termotanque', auto: 'Auto', entrepiso: 'Entrepiso',
  banera: 'Bañera', inodoro: 'Inodoro', bidet: 'Bidet', vanitory: 'Vanitory',
};
const OPENING_NAMES: Record<Opening['kind'], string> = {
  puerta: 'Puerta', porton: 'Portón', ventana: 'Ventana', hueco: 'Vano', espejo: 'Espejo',
};

export function buildParts(room: Room): { parts: Part[]; materials: Record<string, Material> } {
  const materials: Record<string, Material> = {
    Pared: { color: room.colors.wall, opacity: 1 },
    Piso: { color: room.colors.floor, opacity: 1 },
    Techo: { color: room.colors.ceiling, opacity: 1 },
    Marco: { color: [0.35, 0.24, 0.16], opacity: 1 },
    Vidrio: { color: [0.75, 0.84, 0.88], opacity: 0.5 },
    Herrajes: { color: [0.2, 0.2, 0.21], opacity: 1 },
    'Vidrio oscuro': { color: [0.16, 0.19, 0.22], opacity: 1 },
    'Ropa de cama': { color: [0.93, 0.9, 0.86], opacity: 1 },
  };
  const parts: Part[] = [];
  const { outline } = room;
  // Se ocultan al abrir las dos paredes que miran a la cámara, como en una vista en corte.
  const isFront = ([x, y]: Point) => x + y < 0;

  outline.forEach((_, wall) => {
    const openings = room.openings.filter((o) => o.wall === wall && o.kind !== 'espejo');
    const { outward } = wallFrame(outline, wall);
    parts.push({
      name: `Pared ${wall + 1}`, tag: isFront(outward) ? 'Paredes frente' : 'Paredes', outward: [...outward, 0],
      prisms: [buildWall(room, wall, openings)],
    });
  });
  const slab = offset(outline, WALL_THICKNESS);
  const roof = slab.map((point): Vec => [...point, ceilingAt(room.ceiling, point)]);
  parts.push({ name: 'Piso', tag: 'Piso', prisms: [{ loop: slab.map((p): Vec => [...p, -0.1]), holes: [], extrude: [0, 0, 0.1], material: 'Piso' }] });
  parts.push({ name: 'Techo', tag: 'Techo', outward: [0, 0, 1], prisms: [{ loop: roof, holes: [], extrude: [0, 0, 0.12], material: 'Techo' }] });

  room.openings.forEach((opening, k) => {
    const name = `${OPENING_NAMES[opening.kind]} ${k + 1}`;
    if (opening.leaf) materials[name] = { color: opening.leaf, opacity: 1 };
    const prisms = buildOpening(room, opening, name);
    const { outward } = wallFrame(outline, opening.wall);
    if (prisms.length) parts.push({ name, tag: isFront(outward) ? 'Aberturas frente' : 'Aberturas', outward: [...outward, 0], prisms, source: `opening-${k}` });
  });
  room.furniture.forEach((item, k) => {
    const material = `${FURNITURE_NAMES[item.kind]} ${k + 1}`;
    materials[material] = { color: finish(item), opacity: 1 };
    parts.push({
      name: material, tag: item.kind === 'hoja' ? 'Aberturas' : item.kind === 'entrepiso' ? 'Entrepiso' : 'Muebles', source: `furniture-${k}`,
      prisms: buildFurniture(room, item, material),
    });
  });
  return { parts, materials };
}

/** La loza y los artefactos blancos salen grises por la sombra: se dibujan blancos. */
function finish({ kind, color }: Furniture): Rgb {
  if (['banera', 'inodoro', 'bidet', 'vanitory'].includes(kind)) return [0.95, 0.95, 0.94];
  const pale = Math.max(...color) - Math.min(...color) < 0.15 && Math.max(...color) > 0.5;
  return pale && ['heladera', 'termotanque', 'auto'].includes(kind) ? [0.92, 0.92, 0.91] : color;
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

function buildOpening(room: Room, { kind, wall, from, to, bottom, top, leaf, transom }: Opening, own: string): Prism[] {
  if (kind === 'hueco') return [];
  const frame = wallFrame(room.outline, wall);
  const box = boxes(frame.at(0), [frame.outward[1] * -1, frame.outward[0]], frame.outward);
  if (kind === 'puerta' || kind === 'porton') {
    const w = 0.05;
    const inner = transom ?? top - w;
    const prisms = [
      box(from, from + w, 0, 0.12, 0, top - w, 'Marco'),
      box(to - w, to, 0, 0.12, 0, top - w, 'Marco'),
      box(from, to, 0, 0.12, top - w, top, 'Marco'),
    ];
    if (transom) {
      const panes = Math.max(1, Math.round((to - from) / 0.8));
      const share = (to - from - 2 * w) / panes;
      prisms.push(box(from + w, to - w, 0.02, 0.1, transom, transom + w, 'Marco'));
      for (let k = 0; k < panes; k++) {
        const u = from + w + k * share;
        prisms.push(box(u, u + share - (k < panes - 1 ? 0.04 : 0), 0.05, 0.06, transom + w, top - w, 'Vidrio'));
        if (k < panes - 1) prisms.push(box(u + share - 0.04, u + share, 0.03, 0.09, transom + w, top - w, 'Marco'));
      }
    }
    if (!leaf) return prisms;
    const leaves = kind === 'puerta' ? 1 : Math.max(2, Math.round((to - from) / 1.2));
    const share = (to - from - 2 * w) / leaves;
    for (let k = 0; k < leaves; k++) {
      const u = from + w + k * share;
      prisms.push(box(u + 0.004, u + share - 0.004, 0.03, 0.07, 0.01, inner - 0.004, own));
      const handle = k % 2 ? u + 0.05 : u + share - 0.09;
      prisms.push(box(handle, handle + 0.04, -0.01, 0.03, 0.98, kind === 'puerta' ? 1.02 : 1.2, 'Herrajes'));
    }
    return prisms;
  }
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

function buildFurniture(room: Room, { kind, min, max, top, color: _, bottom, front }: Furniture, own: string): Prism[] {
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
  const back: Point = front ? [-front[0], -front[1]] : allowed.reduce((best, d) => (gap(d) < gap(best) ? d : best));
  const forward: Point = [-back[0], -back[1]];
  const across: Point = [-back[1], back[0]];
  const width = back[0] ? size[1] : size[0];
  const depth = back[0] ? size[0] : size[1];
  const origin: Point = [
    center[0] + (back[0] * depth) / 2 - (across[0] * width) / 2,
    center[1] + (back[1] * depth) / 2 - (across[1] * width) / 2,
  ];
  const box = boxes(origin, across, forward);
  /** Forma cualquiera vista en planta, por ejemplo un óvalo o un borde con hueco. */
  const plan = (loop: Point[], holes: Point[][], z0: number, z1: number, material: string): Prism => {
    const at = ([u, v]: Point): Vec => [origin[0] + across[0] * u + forward[0] * v, origin[1] + across[1] * u + forward[1] * v, z0];
    return { loop: loop.map(at), holes: holes.map((hole) => hole.map(at)), extrude: [0, 0, z1 - z0], material };
  };
  const oval = (u: number, v: number, ru: number, rv: number): Point[] => Array.from({ length: 16 }, (__, k) => {
    const angle = (k * Math.PI) / 8;
    return [u + ru * Math.cos(angle), v + rv * Math.sin(angle)];
  });
  const rectangle = (u0: number, u1: number, v0: number, v1: number): Point[] => [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
  /** Perfil visto de costado (distancia desde atrás y altura) que se extiende a lo ancho entre u0 y u1. */
  const side = (profile: Point[], u0: number, u1: number, material: string): Prism => ({
    loop: profile.map(([v, z]): Vec => [origin[0] + across[0] * u0 + forward[0] * v, origin[1] + across[1] * u0 + forward[1] * v, z]),
    holes: [], extrude: [across[0] * (u1 - u0), across[1] * (u1 - u0), 0], material,
  });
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
    case 'banqueta':
      return [box(0, width, 0, depth, top - 0.05, top, own), ...legs(top - 0.05, 0.04)];
    case 'entrepiso': {
      // Las vigas cruzan el lado más corto.
      const [span, run] = width < depth ? [width, depth] : [depth, width];
      const beams = Math.max(2, Math.round(run / 0.7) + 1);
      return [
        box(0, width, 0, depth, top - 0.03, top, own),
        ...Array.from({ length: beams }, (__, k) => {
          const start = (k * (run - 0.08)) / (beams - 1);
          return width < depth ? box(0, span, start, start + 0.08, bottom, top - 0.03, own) : box(start, start + 0.08, 0, span, bottom, top - 0.03, own);
        }),
      ];
    }
    case 'heladera': {
      const split = top * 0.68;
      return [
        box(0, width, 0, depth - 0.06, 0.03, top, own),
        box(0, width, depth - 0.055, depth, 0.05, split - 0.005, own),
        box(0, width, depth - 0.055, depth, split + 0.005, top, own),
        box(0.04, 0.06, depth, depth + 0.03, split - 0.4, split - 0.05, 'Herrajes'),
        box(0.04, 0.06, depth, depth + 0.03, split + 0.05, Math.min(split + 0.3, top - 0.05), 'Herrajes'),
      ];
    }
    case 'termotanque': {
      const radius = Math.min(width, depth) / 2;
      return [
        plan(oval(width / 2, radius, radius, radius), [], bottom, top, own),
        plan(oval(width / 2, radius, 0.05, 0.05), [], top, top + 0.25, 'Herrajes'),
      ];
    }
    case 'banera':
      return [
        box(0, width, 0, depth, 0, 0.12, own),
        plan(rectangle(0, width, 0, depth), [oval(width / 2, depth / 2, width / 2 - 0.08, depth / 2 - 0.07)], 0.12, top, own),
      ];
    case 'inodoro': {
      const seat = Math.min(0.42, top);
      const tank = top > 0.6 ? Math.min(0.2, depth * 0.35) : 0;
      const bowl = depth - tank;
      const half = Math.min(width / 2, 0.2);
      return [
        ...(tank ? [box(width / 2 - Math.min(width / 2, 0.2), width / 2 + Math.min(width / 2, 0.2), 0, tank, seat - 0.05, top, own)] : []),
        plan(oval(width / 2, tank + bowl * 0.45, half * 0.65, bowl * 0.4), [], 0, seat - 0.12, own),
        plan(oval(width / 2, tank + bowl / 2, half, bowl / 2), [], seat - 0.12, seat - 0.02, own),
        plan(oval(width / 2, tank + bowl / 2, half + 0.005, bowl / 2 + 0.005), [], seat - 0.02, seat, own),
      ];
    }
    case 'bidet': {
      const height = Math.max(top, 0.36);
      return [
        plan(oval(width / 2, depth * 0.45, width * 0.32, depth * 0.4), [], 0, height - 0.12, own),
        box(0, width, 0, depth, height - 0.12, height - 0.08, own),
        plan(rectangle(0, width, 0, depth), [oval(width / 2, depth * 0.55, width * 0.38, depth * 0.36)], height - 0.08, height, own),
        box(width / 2 - 0.015, width / 2 + 0.015, 0.04, 0.12, height, height + 0.08, 'Herrajes'),
      ];
    }
    case 'vanitory': {
      const doors = Math.max(2, Math.round(width / 0.4));
      const share = width / doors;
      return [
        box(0.02, width - 0.02, 0, depth - 0.05, 0.06, top - 0.12, own),
        ...Array.from({ length: doors }, (__, k) => box(0.02 + k * (share - 0.04 / doors) + 0.005, 0.02 + (k + 1) * (share - 0.04 / doors) - 0.005, depth - 0.05, depth - 0.03, 0.1, top - 0.14, own)),
        box(0, width, 0, depth, top - 0.12, top - 0.1, own),
        plan(rectangle(0, width, 0, depth), [oval(width / 2, depth * 0.56, width * 0.36, depth * 0.33)], top - 0.1, top, own),
        box(width / 2 - 0.015, width / 2 + 0.015, 0.04, 0.16, top, top + 0.14, 'Herrajes'),
      ];
    }
    case 'auto': {
      const profile = (points: Point[]) => points.map(([v, z]): Point => [v * depth, z * top]);
      const wheel = 0.29;
      const circle = (v: number): Point[] => oval(v * depth, wheel, wheel, wheel);
      /** Vidrio inclinado: una lámina sobre el tramo del perfil entre dos puntos. */
      const pane = ([a, b]: Point[], lift: Point): Prism => ({
        ...side([a, b, [b[0] + lift[0], b[1] + lift[1]], [a[0] + lift[0], a[1] + lift[1]]], width * 0.12, width * 0.88, 'Vidrio oscuro'),
      });
      return [
        side(profile([[0, 0.17], [0, 0.6], [0.07, 0.96], [0.15, 1], [0.5, 1], [0.71, 0.68], [0.96, 0.57], [1, 0.45], [1, 0.17]]), 0.02, width - 0.02, own),
        pane(profile([[0.53, 0.955], [0.69, 0.71]]), [0.008, 0.012]),
        pane(profile([[0.009, 0.645], [0.062, 0.92]]), [-0.012, 0.004]),
        ...[[0.01, 0.02], [width - 0.02, width - 0.01]].map(([u0, u1]) => side(profile([[0.1, 0.68], [0.14, 0.92], [0.49, 0.92], [0.63, 0.7]]), u0, u1, 'Vidrio oscuro')),
        ...[0.17, 0.82].flatMap((v) => [side(circle(v), 0, 0.2, 'Herrajes'), side(circle(v), width - 0.2, width, 'Herrajes')]),
      ];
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
