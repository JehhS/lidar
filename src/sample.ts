import type { Mesh } from './mesh';

type Vec = [number, number, number];

/**
 * Habitación sintética de 4 × 3 × 2,5 m con los defectos típicos de un escaneo: ruido, giro
 * arbitrario, Y arriba y un fragmento flotante. Sirve de demostración y de caso de prueba.
 */
export function sampleRoom({ step = 0.04, noise = 0.004, angle = 23 } = {}): Mesh {
  const positions: number[] = [];
  const colors: number[] = [];
  const triangles: number[] = [];
  let seed = 1;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

  /** Grilla rectangular; la normal es u × v. */
  const grid = (origin: Vec, u: Vec, v: Vec, color: (s: number, t: number) => Vec) => {
    const nu = Math.max(1, Math.round(Math.hypot(...u) / step));
    const nv = Math.max(1, Math.round(Math.hypot(...v) / step));
    const base = positions.length / 3;
    for (let j = 0; j <= nv; j++) {
      for (let i = 0; i <= nu; i++) {
        const s = i / nu;
        const t = j / nv;
        const inner = i > 0 && i < nu && j > 0 && j < nv; // los bordes sin ruido, para que suelden
        for (let k = 0; k < 3; k++) positions.push(origin[k] + u[k] * s + v[k] * t + (inner ? random() * noise : 0));
        colors.push(...color(s, t));
      }
    }
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const a = base + j * (nu + 1) + i;
        triangles.push(a, a + 1, a + nu + 2, a, a + nu + 2, a + nu + 1);
      }
    }
  };
  const box = ([x, y, z]: Vec, [w, d, h]: Vec, color: Vec) => {
    const c = () => color;
    grid([x, y, z + h], [w, 0, 0], [0, d, 0], c);
    grid([x, y, z], [w, 0, 0], [0, 0, h], c);
    grid([x + w, y + d, z], [-w, 0, 0], [0, 0, h], c);
    grid([x, y + d, z], [0, -d, 0], [0, 0, h], c);
    grid([x + w, y, z], [0, d, 0], [0, 0, h], c);
  };

  const wall = (): Vec => [0.88, 0.86, 0.8];
  const wallWithPicture = (s: number, t: number): Vec =>
    s > 0.35 && s < 0.65 && t > 0.45 && t < 0.8 ? [0.18, 0.38, 0.52] : wall();
  grid([0, 0, 0], [4, 0, 0], [0, 3, 0], (s) => (Math.floor(s * 20) % 2 ? [0.62, 0.45, 0.3] : [0.56, 0.4, 0.26]));
  grid([0, 3, 2.5], [4, 0, 0], [0, -3, 0], () => [0.95, 0.95, 0.93]);
  grid([4, 0, 0], [-4, 0, 0], [0, 0, 2.5], wall);
  grid([0, 3, 0], [4, 0, 0], [0, 0, 2.5], wallWithPicture);
  grid([0, 0, 0], [0, 3, 0], [0, 0, 2.5], wall);
  grid([4, 3, 0], [0, -3, 0], [0, 0, 2.5], wall);
  box([0.3, 1.9, 0], [2, 0.9, 0.45], [0.35, 0.45, 0.4]);
  box([2.9, 0.4, 0], [0.8, 1.2, 0.75], [0.72, 0.53, 0.33]);
  box([1.6, 1.2, 1.5], [0.05, 0.05, 0.05], [1, 0, 0]);

  const cos = Math.cos((angle * Math.PI) / 180);
  const sin = Math.sin((angle * Math.PI) / 180);
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = positions.slice(i, i + 3);
    positions[i] = x * cos - y * sin;
    positions[i + 1] = z - 1.4; // ARKit pone el origen donde arrancó el teléfono
    positions[i + 2] = -(x * sin + y * cos);
  }
  return {
    positions: new Float32Array(positions),
    colors: new Float32Array(colors),
    triangles: new Uint32Array(triangles),
  };
}

/**
 * Perilla estriada de 40 mm de diámetro y 25 mm de alto escaneada sobre una mesa: una superficie
 * abierta por debajo, con ruido e inclinada 12°, como la que entrega la fotogrametría.
 */
export function samplePiece({ cells = 240, noise = 0.00005 } = {}): Mesh {
  const positions: number[] = [];
  const triangles: number[] = [];
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const cos = Math.cos((12 * Math.PI) / 180);
  const sin = Math.sin((12 * Math.PI) / 180);
  for (let j = 0; j <= cells; j++) {
    for (let i = 0; i <= cells; i++) {
      const x = (i / cells - 0.5) * 0.08;
      const y = (j / cells - 0.5) * 0.08;
      const radius = Math.hypot(x, y);
      const edge = 0.0192 + 0.0008 * Math.cos(Math.atan2(y, x) * 12);
      const top = radius < 0.008 ? 0.025 : 0.018;
      const z = (radius < edge ? top : 0) + random() * noise;
      positions.push(x, z * cos + y * sin, z * sin - y * cos);
    }
  }
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      const a = j * (cells + 1) + i;
      triangles.push(a, a + 1, a + cells + 2, a, a + cells + 2, a + cells + 1);
    }
  }
  return {
    positions: new Float32Array(positions),
    colors: new Float32Array(positions.length).fill(0.7),
    triangles: new Uint32Array(triangles),
  };
}
