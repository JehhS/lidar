import { createVff } from 'openskp';
import { ceilingAt, type Room } from './room';
import { buildParts, prismFaces, type Vec } from './parts';

const INCHES = 39.37007874;
const inches = (point: Vec): Vec => [point[0] * INCHES, point[1] * INCHES, point[2] * INCHES];

/** Archivo de SketchUp 2021 o posterior: un grupo por elemento, con etiquetas, materiales y tres escenas. */
export function toSkp(room: Room): Uint8Array {
  const { parts, materials } = buildParts(room);
  const model = createVff();
  const handles = Object.fromEntries(Object.entries(materials).map(([name, { color, opacity }]) => [
    name, model.addMaterial(name, color.map((v) => Math.round(Math.min(Math.max(v, 0), 1) * 255)), opacity),
  ]));
  const tags = Object.fromEntries((['Paredes', 'Paredes frente', 'Piso', 'Techo', 'Aberturas', 'Muebles'] as const).map((name) => [
    name, model.addLayer(name, { hidden: name === 'Paredes frente' || name === 'Techo' }),
  ]));
  for (const part of parts) {
    model.addGroup(part.name, (group) => {
      for (const prism of part.prisms) {
        const material = handles[prism.material];
        for (const { points, holes } of prismFaces(prism)) {
          group.addFace(points.map(inches), { material, backMaterial: material, holes: holes.map((hole) => hole.map(inches)) });
        }
      }
    }, { layer: tags[part.tag] });
  }

  const xs = room.outline.map(([x]) => x);
  const ys = room.outline.map(([, y]) => y);
  const [width, depth] = [Math.max(...xs), Math.max(...ys)];
  const extent = Math.max(width, depth, 3);
  const target: Vec = [width / 2, depth / 2, ceilingAt(room.ceiling, [width / 2, depth / 2]) * 0.35];
  const eye: Vec = [target[0] - extent * 1.1, target[1] - extent * 1.3, target[2] + extent * 1.2];
  const front = tags['Paredes frente'];
  model.setCamera(inches(eye), inches(target), { perspective: true, fov: 35 });
  model.addScene('Interior', inches(eye), inches(target), { hiddenLayers: [front, tags.Techo] });
  model.addScene('Paredes completas', inches(eye), inches(target), { hiddenLayers: [tags.Techo] });
  model.addScene('Planta', inches([target[0], target[1], extent * 2.4]), inches([target[0], target[1], 0]), { up: [0, 1, 0], hiddenLayers: [tags.Techo] });
  return model.toBytes();
}
