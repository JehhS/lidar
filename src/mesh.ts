/** Malla de triángulos indexada, en metros. Colores por vértice en sRGB [0, 1]. */
export interface Mesh {
  positions: Float32Array;
  colors: Float32Array;
  triangles: Uint32Array;
}

export type UpAxis = 'Y' | 'Z';
/** Habitación para SketchUp o pieza para imprimir en 3D. */
export type Mode = 'room' | 'piece';

export interface Options {
  mode: Mode;
  /** Tope de caras: SketchUp se vuelve lento con mallas grandes. */
  maxFaces: number;
  /** Corrección de escala, por ejemplo a partir de una medida real. */
  scale: number;
  /** Altura en metros sobre el piso desde la que se descarta todo (techo). null no corta. */
  cutHeight: number | null;
  /** Eje vertical del archivo de origen. */
  upAxis: UpAxis;
  /** Girar las paredes para que coincidan con los ejes rojo y verde. */
  align: boolean;
  /** Diagonal mínima en metros de una pieza suelta para conservarla. */
  minFragment: number;
  /** Solo piezas: tres puntos de la mesa en coordenadas del archivo, o null si no se marcó. */
  base: number[] | null;
  /** Solo piezas: milímetros que se cortan desde la base, para dejarla plana. */
  baseCut: number;
}

export const DEFAULT_OPTIONS: Options = {
  mode: 'room',
  maxFaces: 30_000,
  scale: 1,
  cutHeight: null,
  upAxis: 'Y',
  align: true,
  minFragment: 0.3,
  base: null,
  baseCut: 0,
};

export const defaultOptions = (mode: Mode): Options =>
  mode === 'room' ? DEFAULT_OPTIONS : { ...DEFAULT_OPTIONS, mode, maxFaces: 100_000 };

/** Error cuyo mensaje está pensado para mostrarse en pantalla. */
export class ScanError extends Error {}

export const faceCount = (mesh: Mesh) => mesh.triangles.length / 3;

/** Normal sin normalizar de una cara: su longitud es el doble del área. */
export function scaledNormal({ positions: p, triangles: t }: Mesh, face: number): [number, number, number] {
  const a = t[face * 3] * 3;
  const b = t[face * 3 + 1] * 3;
  const c = t[face * 3 + 2] * 3;
  const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

export function faceHeight({ positions: p, triangles: t }: Mesh, face: number): number {
  return (p[t[face * 3] * 3 + 2] + p[t[face * 3 + 1] * 3 + 2] + p[t[face * 3 + 2] * 3 + 2]) / 3;
}

export function bounds(positions: Float32Array) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    const axis = i % 3;
    if (positions[i] < min[axis]) min[axis] = positions[i];
    if (positions[i] > max[axis]) max[axis] = positions[i];
  }
  return { min, max, size: max.map((v, axis) => v - min[axis]) };
}
