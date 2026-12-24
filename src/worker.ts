import { toCollada } from './collada';
import { ScanError, type Mesh, type Options } from './mesh';
import { processScan } from './pipeline';

export type Request =
  | { type: 'load'; scan: Mesh }
  | { type: 'process'; id: number; options: Options }
  | { type: 'export'; id: number; name: string };

export type Response = { id: number } & ({ mesh: Mesh } | { collada: string } | { error: string });

const reply = (response: Response) => postMessage(response);

let scan: Mesh;
let model: Mesh;

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  if (data.type === 'load') {
    scan = data.scan;
    return;
  }
  try {
    if (data.type === 'process') {
      model = await processScan(scan, data.options);
      reply({ id: data.id, mesh: model });
    } else {
      reply({ id: data.id, collada: toCollada(model, data.name) });
    }
  } catch (error) {
    console.error(error);
    reply({
      id: data.id,
      error: error instanceof ScanError ? error.message : 'No se pudo procesar el escaneo. Si es muy grande, probá desde una computadora.',
    });
  }
};
