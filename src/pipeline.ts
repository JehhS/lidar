import { MeshoptSimplifier } from 'meshoptimizer';
import { align } from './align';
import { keepFaces, removeFragments, weld } from './clean';
import { bounds, faceCount, faceHeight, ScanError, type Mesh, type Options } from './mesh';

/** Un cambio total de color pesa como una desviación de esta distancia en metros. */
const COLOR_TOLERANCE = 0.02;

/** Convierte un escaneo crudo en una malla lista para SketchUp: metros, Z arriba y pocas caras. */
export async function processScan(scan: Mesh, options: Options): Promise<Mesh> {
  let mesh = weld(align(scan, options));
  const { cutHeight } = options;
  if (cutHeight !== null) {
    const uncut = mesh;
    mesh = keepFaces(uncut, (f) => faceHeight(uncut, f) <= cutHeight);
  }
  if (options.minFragment > 0) mesh = removeFragments(mesh, options.minFragment);
  if (faceCount(mesh) === 0) {
    throw new ScanError('Con estos ajustes no queda nada del escaneo. Revisá la escala, el eje vertical y el corte del techo.');
  }
  mesh = await simplify(mesh, options.maxFaces);

  // La esquina en el origen facilita ubicar el modelo en SketchUp.
  const { min } = bounds(mesh.positions);
  for (let i = 0; i < mesh.positions.length; i += 3) {
    mesh.positions[i] -= min[0];
    mesh.positions[i + 1] -= min[1];
  }
  return mesh;
}

async function simplify(mesh: Mesh, maxFaces: number): Promise<Mesh> {
  if (faceCount(mesh) <= maxFaces) return mesh;
  await MeshoptSimplifier.ready;
  const weight = COLOR_TOLERANCE / Math.max(...bounds(mesh.positions).size);
  const [triangles] = MeshoptSimplifier.simplifyWithAttributes(
    mesh.triangles, mesh.positions, 3, mesh.colors, 3, [weight, weight, weight], null, maxFaces * 3, 1,
  );
  return keepFaces({ ...mesh, triangles }, () => true);
}
