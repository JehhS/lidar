import * as THREE from 'three';
import { buildParts, prismFaces, type Vec } from './parts';
import type { Room } from './room';

/** Dibuja la habitación limpia con las mismas caras que lleva el archivo de SketchUp. */
export function roomObject(room: Room): THREE.Group {
  const { parts, materials } = buildParts(room);
  const shared = Object.fromEntries(Object.entries(materials).map(([name, { color, opacity }]) => [name, new THREE.MeshLambertMaterial({
    color: new THREE.Color().setRGB(...color, THREE.SRGBColorSpace), opacity, transparent: opacity < 1,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, // deja las aristas por delante de las caras
  })]));
  const ink = new THREE.LineBasicMaterial({ color: '#2b2b2b' });
  const result = new THREE.Group();
  for (const part of parts) {
    const group = new THREE.Group();
    group.name = part.source ?? part.name;
    const edges: number[] = [];
    for (const prism of part.prisms) {
      const positions: number[] = [];
      for (const { points, holes } of prismFaces(prism)) {
        for (const loop of [points, ...holes]) {
          loop.forEach((point, i) => edges.push(...point, ...loop[(i + 1) % loop.length]));
        }
        positions.push(...triangulate(points, holes));
      }
      const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.computeVertexNormals();
      group.add(new THREE.Mesh(geometry, shared[prism.material]));
    }
    group.add(new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(edges, 3)), ink));
    if (part.outward) group.userData.outward = new THREE.Vector3(...part.outward);
    result.add(group);
  }
  return result;
}

/** Proyecta la cara sobre el plano donde se ve más grande y la parte en triángulos. */
function triangulate(points: Vec[], holes: Vec[][]): number[] {
  const normal = [0, 0, 0];
  points.forEach((p, i) => {
    const q = points[(i + 1) % points.length];
    for (let k = 0; k < 3; k++) normal[k] += (p[(k + 1) % 3] - q[(k + 1) % 3]) * (p[(k + 2) % 3] + q[(k + 2) % 3]);
  });
  const axis = normal.reduce((best, v, k) => (Math.abs(v) > Math.abs(normal[best]) ? k : best), 0);
  const flat = (loop: Vec[]) => loop.map((p) => new THREE.Vector2(p[(axis + 1) % 3], p[(axis + 2) % 3]));
  const all = [points, ...holes].flat();
  return THREE.ShapeUtils.triangulateShape(flat(points), holes.map(flat)).flatMap(([a, b, c]) => {
    const [p, q, r] = [a, b, c].map((i) => all[i]);
    const turn = (q[(axis + 1) % 3] - p[(axis + 1) % 3]) * (r[(axis + 2) % 3] - p[(axis + 2) % 3])
      - (q[(axis + 2) % 3] - p[(axis + 2) % 3]) * (r[(axis + 1) % 3] - p[(axis + 1) % 3]);
    return turn * normal[axis] > 0 ? [...p, ...q, ...r] : [...p, ...r, ...q];
  });
}
