import { bounds, faceCount, faceHeight, scaledNormal, type Mesh, type Options } from './mesh';

const FLOOR_BIN = 0.02;
const MAX_FLOOR_BINS = 5_000;

const mod90 = (degrees: number) => degrees - 90 * Math.floor(degrees / 90);

/** Lleva el escaneo a los ejes de SketchUp: Z arriba, piso en cero y paredes sobre los ejes X e Y. */
export function align(mesh: Mesh, { scale, upAxis, align: rotateWalls }: Options): Mesh {
  const source = mesh.positions;
  const p = new Float32Array(source.length);
  for (let i = 0; i < p.length; i += 3) {
    p[i] = source[i] * scale;
    p[i + 1] = (upAxis === 'Y' ? -source[i + 2] : source[i + 1]) * scale;
    p[i + 2] = (upAxis === 'Y' ? source[i + 1] : source[i + 2]) * scale;
  }
  const result: Mesh = { ...mesh, positions: p };
  if (rotateWalls) {
    const angle = -wallAngle(result);
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i];
      const y = p[i + 1];
      p[i] = x * cos - y * sin;
      p[i + 1] = x * sin + y * cos;
    }
  }
  const floor = floorHeight(result);
  for (let i = 2; i < p.length; i += 3) p[i] -= floor;
  return result;
}

/**
 * Ángulo dominante de las paredes en radianes, módulo 90°. Busca el pico de un histograma ponderado
 * por área y lo refina con la media de su entorno, para ignorar muebles puestos en otros ángulos.
 */
export function wallAngle(mesh: Mesh): number {
  const walls: { angle: number; area: number }[] = [];
  const histogram = new Float64Array(90);
  for (let f = 0; f < faceCount(mesh); f++) {
    const [x, y, z] = scaledNormal(mesh, f);
    const area = Math.hypot(x, y, z);
    if (area > 0 && Math.abs(z) < 0.2 * area) {
      const angle = mod90((Math.atan2(y, x) * 180) / Math.PI);
      walls.push({ angle, area });
      histogram[Math.min(Math.floor(angle), 89)] += area;
    }
  }
  if (walls.length === 0) return 0;

  // Suma tres intervalos para que un pico repartido entre dos no pierda contra el ruido.
  const smoothed = histogram.map((v, i) => histogram[(i + 89) % 90] + v + histogram[(i + 1) % 90]);
  let center = smoothed.indexOf(Math.max(...smoothed)) + 0.5;
  // Recentrar la ventana en cada paso evita que el recorte sesgue la media hacia el pico inicial.
  for (let step = 0; step < 10; step++) {
    let weight = 0;
    let offset = 0;
    for (const { angle, area } of walls) {
      const delta = mod90(angle - center + 45) - 45;
      if (Math.abs(delta) < 12) {
        offset += delta * area;
        weight += area;
      }
    }
    if (weight > 0) center += offset / weight;
  }
  return ((mod90(center + 45) - 45) * Math.PI) / 180;
}

/** Altura con más superficie horizontal en la mitad inferior; el mínimo absoluto suele ser ruido. */
function floorHeight(mesh: Mesh): number {
  const { min, size } = bounds(mesh.positions);
  const bins = Math.min(Math.floor(size[2] / 2 / FLOOR_BIN) + 1, MAX_FLOOR_BINS);
  const areas = new Float64Array(bins);
  const heights = new Float64Array(bins);
  for (let f = 0; f < faceCount(mesh); f++) {
    const [x, y, z] = scaledNormal(mesh, f);
    const area = Math.hypot(x, y, z);
    const height = faceHeight(mesh, f);
    const bin = Math.floor((height - min[2]) / FLOOR_BIN);
    if (area > 0 && Math.abs(z) > 0.9 * area && bin < bins) {
      areas[bin] += area;
      heights[bin] += height * area;
    }
  }
  const best = areas.indexOf(Math.max(...areas));
  return areas[best] > 0 ? heights[best] / areas[best] : min[2];
}
