import * as THREE from 'three';
import { MeshoptDecoder } from 'meshoptimizer';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { ScanError, type Mesh } from './mesh';

/** Lado máximo al leer texturas: Safari en iPhone no admite canvas mucho más grandes. */
const MAX_TEXTURE = 2048;

/** Lado máximo de las fotos que se muestran en un teléfono: una de 8192 ocupa más de 300 MB de video. */
const MAX_PHONE_TEXTURE = 4096;

export async function loadScan(file: Blob, filename: string): Promise<THREE.Object3D> {
  const extension = filename.split('.').pop()!.toLowerCase();
  if (['dae', 'skp'].includes(extension)) {
    throw new ScanError(`Los .${extension} se abren en SketchUp, no acá. Para volver a editar el escaneo, abrí el GLB original que exportó la app de escaneo.`);
  }
  if (!['glb', 'obj', 'ply', 'stl'].includes(extension)) {
    throw new ScanError('Ese formato no se puede leer. Exportá el escaneo como GLB (recomendado), OBJ, PLY o STL.');
  }
  let object: THREE.Object3D;
  try {
    object = await parse(file, extension);
  } catch (error) {
    if (error instanceof ScanError) throw error;
    console.error(error);
    throw new ScanError('No se pudo leer el archivo: está dañado o usa una compresión no soportada. Probá exportarlo de nuevo como GLB u OBJ.');
  }
  return object;
}

async function parse(file: Blob, extension: string): Promise<THREE.Object3D> {
  if (extension === 'obj') return new OBJLoader().parse(await file.text());
  const data = await file.arrayBuffer();
  if (extension === 'stl') {
    const geometry = new STLLoader().parse(data);
    geometry.scale(0.001, 0.001, 0.001); // STL no guarda unidades; lo habitual son milímetros
    return new THREE.Mesh(geometry, new THREE.MeshLambertMaterial());
  }
  if (extension === 'ply') {
    const geometry = new PLYLoader().parse(data);
    if (!geometry.index) {
      throw new ScanError('Este PLY es una nube de puntos o un splat, no una malla. Escaneá en modo malla (Mesh) y exportá como GLB.');
    }
    geometry.computeVertexNormals();
    return new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ vertexColors: geometry.hasAttribute('color') }));
  }
  const { scene } = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(data, '');
  if (matchMedia('(pointer: coarse)').matches) shrinkTextures(scene);
  return scene;
}

function shrinkTextures(object: THREE.Object3D) {
  object.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    for (const { map } of [child.material].flat()) {
      const image = map?.image;
      const ratio = image ? MAX_PHONE_TEXTURE / Math.max(image.width, image.height) : 1;
      if (ratio >= 1) continue;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(image.width * ratio);
      canvas.height = Math.round(image.height * ratio);
      canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
      image.close?.();
      map.image = canvas;
      map.needsUpdate = true;
    }
  });
}

/** Junta todas las mallas del objeto en una, con el color de la textura fijado en cada vértice. */
export function extractMesh(object: THREE.Object3D): Mesh {
  object.updateMatrixWorld(true);
  const meshes: THREE.Mesh[] = [];
  object.traverse((child) => {
    if (child instanceof THREE.Mesh && child.geometry.hasAttribute('position')) meshes.push(child);
  });
  const vertices = meshes.reduce((sum, m) => sum + m.geometry.attributes.position.count, 0);
  const indices = meshes.reduce((sum, m) => sum + indexCount(m.geometry), 0);
  if (indices === 0) {
    throw new ScanError('El archivo no tiene una malla de triángulos. Exportá el escaneo como malla (Mesh), no como splat ni nube de puntos.');
  }

  const positions = new Float32Array(vertices * 3);
  const colors = new Float32Array(vertices * 3);
  const triangles = new Uint32Array(indices);
  const point = new THREE.Vector3();
  const color = new THREE.Color();
  let vertexOffset = 0;
  let indexOffset = 0;
  for (const mesh of meshes) {
    const { position, color: vertexColor } = mesh.geometry.attributes;
    const material = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
    const texel = textureSampler(mesh.geometry, material.map);
    for (let i = 0; i < position.count; i++) {
      point.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
      if (!Number.isFinite(point.x + point.y + point.z)) throw new ScanError('El archivo tiene coordenadas inválidas.');
      point.toArray(positions, (vertexOffset + i) * 3);
      if (material.color) color.copy(material.color);
      else color.set(0xffffff);
      if (vertexColor) {
        color.r *= vertexColor.getX(i);
        color.g *= vertexColor.getY(i);
        color.b *= vertexColor.getZ(i);
      }
      texel?.(i, color);
      color.convertLinearToSRGB().toArray(colors, (vertexOffset + i) * 3);
    }
    const count = indexCount(mesh.geometry);
    const { index } = mesh.geometry;
    for (let i = 0; i < count; i++) triangles[indexOffset + i] = vertexOffset + (index ? index.getX(i) : i);
    vertexOffset += position.count;
    indexOffset += count;
  }
  return { positions, colors, triangles };
}

function indexCount(geometry: THREE.BufferGeometry): number {
  const count = geometry.index?.count ?? geometry.attributes.position.count;
  return count - (count % 3);
}

/** Devuelve una función que multiplica un color por el de la textura en un vértice. */
function textureSampler(geometry: THREE.BufferGeometry, map: THREE.Texture | null | undefined) {
  const uv = map && geometry.getAttribute(map.channel ? `uv${map.channel}` : 'uv');
  const image = map?.image as (CanvasImageSource & { width: number; height: number }) | undefined;
  if (!map || !uv || !image) return null;
  const ratio = Math.min(1, MAX_TEXTURE / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * ratio));
  const height = Math.max(1, Math.round(image.height * ratio));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(image, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height);
  canvas.width = 0; // libera la memoria ya mismo en iOS
  const coordinates = new THREE.Vector2();
  const texel = new THREE.Color();
  map.updateMatrix();
  return (vertex: number, color: THREE.Color) => {
    coordinates.set(uv.getX(vertex), uv.getY(vertex));
    map.transformUv(coordinates);
    const x = Math.min(Math.floor(coordinates.x * width), width - 1);
    const y = Math.min(Math.floor(coordinates.y * height), height - 1);
    const at = (y * width + x) * 4;
    color.multiply(texel.setRGB(data[at] / 255, data[at + 1] / 255, data[at + 2] / 255, THREE.SRGBColorSpace));
  };
}

/** Objeto de three.js a partir de una malla propia. */
export function toObject(mesh: Mesh): THREE.Mesh {
  const geometry = new THREE.BufferGeometry();
  const linear = mesh.colors.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(linear, 3));
  geometry.setIndex(new THREE.BufferAttribute(mesh.triangles, 1));
  return new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true }));
}
