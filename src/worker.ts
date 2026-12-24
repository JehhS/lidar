import { toCollada } from './collada';
import { ScanError, type Mesh, type Options } from './mesh';
import { processScan } from './pipeline';
import { processPiece, toStl, type Solid } from './solid';

export type Request =
  | { type: 'load'; scan: Mesh }
  | { type: 'process'; id: number; options: Options }
  | { type: 'export'; id: number; name: string };

export type Model = { mesh: Mesh; solid?: Omit<Solid, 'mesh'> };
export type Response = { id: number } & (Model | { file: string | ArrayBuffer } | { error: string });

const reply = (response: Response) => postMessage(response);

let scan: Mesh;
let model: Model;

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  if (data.type === 'load') {
    scan = data.scan;
    return;
  }
  try {
    if (data.type === 'process') {
      if (data.options.mode === 'piece') {
        const { mesh, ...solid } = await processPiece(scan, data.options);
        model = { mesh, solid };
      } else {
        model = { mesh: await processScan(scan, data.options) };
      }
      reply({ id: data.id, ...model });
    } else {
      reply({ id: data.id, file: model.solid ? toStl(model.mesh) : toCollada(model.mesh, data.name) });
    }
  } catch (error) {
    console.error(error);
    reply({
      id: data.id,
      error: error instanceof ScanError ? error.message : 'No se pudo procesar el escaneo. Si es muy grande, probá desde una computadora.',
    });
  }
};
