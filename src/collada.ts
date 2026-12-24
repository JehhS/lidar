import { faceCount, scaledNormal, type Mesh } from './mesh';

const MAX_MATERIALS = 24;
type Rgb = number[];

/** Escribe COLLADA 1.4.1 en metros y Z arriba, los ejes de SketchUp, para que importe a escala real. */
export function toCollada(mesh: Mesh, name: string): string {
  const { colors, faceColor } = palette(mesh, MAX_MATERIALS);
  const facesByColor: number[][] = colors.map(() => []);
  faceColor.forEach((color, face) => facesByColor[color].push(face));
  const used = colors.map((_, i) => i).filter((i) => facesByColor[i].length > 0);
  const now = new Date().toISOString();
  const each = (render: (i: number) => string) => used.map(render).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
<asset><created>${now}</created><modified>${now}</modified><unit name="meter" meter="1"/><up_axis>Z_UP</up_axis></asset>
<library_effects>
${each((i) => `<effect id="effect${i}"><profile_COMMON><technique sid="common"><lambert><diffuse><color>${colors[i].map((c) => c.toFixed(4)).join(' ')} 1</color></diffuse></lambert></technique></profile_COMMON></effect>`)}
</library_effects>
<library_materials>
${each((i) => `<material id="material${i}" name="Escaneo_${i + 1}"><instance_effect url="#effect${i}"/></material>`)}
</library_materials>
<library_geometries><geometry id="scan"><mesh>
<source id="positions"><float_array id="positions-array" count="${mesh.positions.length}">${Array.from(mesh.positions, (v) => v.toFixed(4)).join(' ')}</float_array><technique_common><accessor source="#positions-array" count="${mesh.positions.length / 3}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
<vertices id="vertices"><input semantic="POSITION" source="#positions"/></vertices>
${each((i) => `<triangles material="m${i}" count="${facesByColor[i].length}"><input semantic="VERTEX" source="#vertices" offset="0"/><p>${facesByColor[i].map((f) => mesh.triangles.subarray(f * 3, f * 3 + 3).join(' ')).join(' ')}</p></triangles>`)}
</mesh></geometry></library_geometries>
<library_visual_scenes><visual_scene id="scene"><node id="scan-node" name="${escapeXml(name)}"><instance_geometry url="#scan"><bind_material><technique_common>
${each((i) => `<instance_material symbol="m${i}" target="#material${i}"/>`)}
</technique_common></bind_material></instance_geometry></node></visual_scene></library_visual_scenes>
<scene><instance_visual_scene url="#scene"/></scene>
</COLLADA>
`;
}

const escapeXml = (text: string) =>
  text.replace(/[\u0000-\u001f]/g, ' ').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Reduce los colores a pocos materiales: SketchUp no admite color por vértice y un material por cara
 * sería inmanejable. K-means ponderado por área, con semillas deterministas.
 */
export function palette(mesh: Mesh, maxColors: number): { colors: Rgb[]; faceColor: Uint8Array } {
  // Agrupar en una grilla de 32 niveles por canal hace el costo independiente del número de caras.
  const cells = new Map<number, number[]>();
  const faceCell = new Uint16Array(faceCount(mesh));
  for (let f = 0; f < faceCell.length; f++) {
    const area = Math.hypot(...scaledNormal(mesh, f)) + 1e-12;
    const corners = mesh.triangles.subarray(f * 3, f * 3 + 3);
    const rgb = [0, 1, 2].map((c) => corners.reduce((sum, v) => sum + mesh.colors[v * 3 + c], 0) / 3);
    const key = rgb.reduce((k, v) => (k << 5) | Math.round(Math.min(Math.max(v, 0), 1) * 31), 0);
    faceCell[f] = key;
    const cell = cells.get(key) ?? [0, 0, 0, 0];
    rgb.forEach((v, c) => (cell[c] += v * area));
    cell[3] += area;
    cells.set(key, cell);
  }
  const samples = [...cells].map(([key, [r, g, b, w]]) => ({ key, rgb: [r / w, g / w, b / w], weight: w }));

  const start = samples.reduce((a, b) => (b.weight > a.weight ? b : a));
  let colors: Rgb[] = [start.rgb];
  while (colors.length < maxColors) {
    const distances = samples.map((s) => distance(s.rgb, colors[nearest(colors, s.rgb)]));
    const farthest = distances.indexOf(Math.max(...distances));
    if (distances[farthest] < 1e-4) break;
    colors.push(samples[farthest].rgb);
  }
  for (let iteration = 0; iteration < 12; iteration++) {
    const sums = colors.map(() => [0, 0, 0, 0]);
    for (const { rgb, weight } of samples) {
      const sum = sums[nearest(colors, rgb)];
      rgb.forEach((v, c) => (sum[c] += v * weight));
      sum[3] += weight;
    }
    colors = sums.map(([r, g, b, w], i) => (w > 0 ? [r / w, g / w, b / w] : colors[i]));
  }
  const cellColor = new Map(samples.map((s) => [s.key, nearest(colors, s.rgb)]));
  return { colors, faceColor: Uint8Array.from(faceCell, (key) => cellColor.get(key)!) };
}

const distance = (a: Rgb, b: Rgb) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

function nearest(colors: Rgb[], rgb: Rgb): number {
  let best = 0;
  for (let i = 1; i < colors.length; i++) {
    if (distance(colors[i], rgb) < distance(colors[best], rgb)) best = i;
  }
  return best;
}
