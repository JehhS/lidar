import type * as THREE from 'three';
import './style.css';
import { extractMesh, loadScan, toObject } from './load';
import { bounds, DEFAULT_OPTIONS, faceCount, ScanError, type Mesh, type Options, type UpAxis } from './mesh';
import { sampleRoom } from './sample';
import { deleteScan, listScans, saveScan, type StoredScan } from './store';
import { Viewer } from './viewer';
import type { Request, Response } from './worker';
import ScanWorker from './worker?worker&inline';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const number = (value: number, digits = 0) =>
  value.toLocaleString('es', { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: 'always' as never });

/** Un worker por escaneo: cerrarlo libera de inmediato la memoria del anterior. */
class Processor {
  private readonly worker = new ScanWorker();
  private readonly waiting = new Map<number, { resolve: (r: Response) => void; reject: (e: Error) => void }>();
  private nextId = 0;

  constructor(scan: Mesh) {
    this.worker.onmessage = ({ data }: MessageEvent<Response>) => {
      const request = this.waiting.get(data.id);
      this.waiting.delete(data.id);
      if ('error' in data) request?.reject(new ScanError(data.error));
      else request?.resolve(data);
    };
    this.worker.onerror = (event) => {
      console.error(event);
      this.waiting.forEach(({ reject }) => reject(new ScanError('El escaneo no entra en la memoria de este dispositivo. Probá desde una computadora.')));
      this.waiting.clear();
    };
    this.send({ type: 'load', scan }, [scan.positions.buffer, scan.colors.buffer, scan.triangles.buffer]);
  }

  async process(options: Options): Promise<Mesh> {
    return ((await this.request((id) => ({ type: 'process', id, options }))) as { mesh: Mesh }).mesh;
  }

  async export(name: string): Promise<string> {
    return ((await this.request((id) => ({ type: 'export', id, name }))) as { collada: string }).collada;
  }

  close() {
    this.worker.terminate();
  }

  private request(build: (id: number) => Request): Promise<Response> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.send(build(id));
    });
  }

  private send(request: Request, transfer: ArrayBufferLike[] = []) {
    this.worker.postMessage(request, transfer as ArrayBuffer[]);
  }
}

interface Session {
  name: string;
  original: THREE.Object3D;
  originalFaces: number;
  processor: Processor;
  options: Options;
  /** Ausente en el ejemplo, que no se guarda. */
  stored?: StoredScan;
  model?: THREE.Object3D;
}

let viewer: Viewer | undefined;
let session: Session | undefined;
let measured: number | null = null;
let running = false;
let dirty = false;

function showError(error: unknown) {
  if (!(error instanceof ScanError)) console.error(error);
  $('error-text').textContent = error instanceof ScanError ? error.message : 'Algo falló. Recargá la página y probá de nuevo.';
  $('error').hidden = false;
}

function setBusy(text: string | null) {
  $('busy').hidden = text === null;
  $('busy-text').textContent = text ?? '';
  $<HTMLButtonElement>('export').disabled = text !== null || !session?.model;
}

/** Deja que el navegador pinte el aviso antes de bloquear el hilo principal. */
const nextPaint = () => new Promise((resolve) => setTimeout(resolve, 50));

async function openScan(name: string, load: () => Promise<THREE.Object3D>, stored?: StoredScan) {
  $('error').hidden = true;
  setBusy('Leyendo el escaneo…');
  await nextPaint();
  try {
    const original = await load();
    const scan = extractMesh(original);
    const originalFaces = faceCount(scan);
    if (stored) await remember(stored);
    session?.processor.close();
    session = {
      name, original, originalFaces, stored,
      options: { ...DEFAULT_OPTIONS, ...stored?.options },
      processor: new Processor(scan),
    };
    document.body.dataset.view = 'model';
    $('scan-name').textContent = name;
    viewer ??= createViewer();
    writeOptions(session.options);
    selectView('model');
    await update(true);
  } catch (error) {
    setBusy(null);
    showError(error);
  }
}

/** Si el navegador no deja guardar (modo privado, sin espacio), se puede seguir trabajando igual. */
async function remember(scan: StoredScan) {
  try {
    await saveScan(scan);
  } catch (error) {
    console.warn('No se pudo guardar el escaneo en este navegador', error);
  }
}

/** Reprocesa con los ajustes actuales. Si cambian durante el proceso, repite solo con los últimos. */
async function update(reframe = false) {
  dirty = true;
  if (running) return;
  running = true;
  try {
    while (dirty && session) {
      dirty = false;
      const current: Session = session;
      setBusy('Preparando el modelo…');
      try {
        const mesh = await current.processor.process(current.options);
        if (current !== session) {
          reframe = true;
          continue;
        }
        const { size } = bounds(mesh.positions);
        $('faces').textContent = `${number(faceCount(mesh))} de ${number(current.originalFaces)}`;
        $('size').textContent = `${size.map((v) => number(v, 2)).join(' × ')} m`;
        current.model = toObject(mesh);
        $('error').hidden = true;
        if (currentView() === 'model') viewer!.show(current.model, reframe);
        reframe = false;
      } catch (error) {
        if (current === session) showError(error);
      }
    }
  } finally {
    running = false;
    setBusy(null);
  }
}

function createViewer() {
  const created = new Viewer($('canvas'));
  created.onMeasure = (distance) => {
    measured = distance;
    $('measure-value').textContent = distance === null ? 'Tocá dos puntos del modelo' : `Distancia: ${number(distance, 3)} m`;
    $('calibrate').hidden = distance === null;
  };
  return created;
}

const currentView = () => document.querySelector<HTMLInputElement>('input[name=view]:checked')!.value;

function selectView(view: 'model' | 'original') {
  document.querySelector<HTMLInputElement>(`input[name=view][value=${view}]`)!.checked = true;
  input('measure').disabled = view === 'original';
  if (view === 'original') input('measure').checked = false;
  toggleMeasure();
}

function toggleMeasure() {
  $('measure-panel').hidden = !input('measure').checked;
  viewer?.setMeasuring(input('measure').checked);
}

function writeOptions(options: Options) {
  input('max-faces').value = String(options.maxFaces);
  input('cut').checked = options.cutHeight !== null;
  if (options.cutHeight !== null) input('cut-height').value = String(options.cutHeight);
  input('align').checked = options.align;
  input('fragments').checked = options.minFragment > 0;
  $<HTMLSelectElement>('up-axis').value = options.upAxis;
  describeOptions();
}

function describeOptions() {
  $('max-faces-value').textContent = number(Number(input('max-faces').value));
  $('cut-value').textContent = `${number(Number(input('cut-height').value), 2)} m`;
  $('cut-row').hidden = !input('cut').checked;
  const scale = session?.options.scale ?? 1;
  $('scale').textContent = scale === 1 ? 'Sin corregir' : `× ${number(scale, 4)}`;
  $('reset-scale').hidden = scale === 1;
}

function changeOptions(changes: Partial<Options> = {}) {
  if (!session) return;
  session.options = {
    maxFaces: Number(input('max-faces').value),
    cutHeight: input('cut').checked ? Number(input('cut-height').value) : null,
    align: input('align').checked,
    minFragment: input('fragments').checked ? DEFAULT_OPTIONS.minFragment : 0,
    upAxis: $<HTMLSelectElement>('up-axis').value as UpAxis,
    scale: session.options.scale,
    ...changes,
  };
  describeOptions();
  if (session.stored) {
    session.stored = { ...session.stored, options: session.options };
    void remember(session.stored);
  }
  void update();
}

async function importFile(file: File) {
  const name = file.name.replace(/\.[^.]*$/, '') || 'Escaneo';
  await openScan(name, () => loadScan(file, file.name), {
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    name, filename: file.name, file, options: DEFAULT_OPTIONS, createdAt: Date.now(),
  });
}

async function exportModel() {
  if (!session) return;
  const { name, processor } = session;
  setBusy('Generando el archivo…');
  try {
    const url = URL.createObjectURL(new Blob([await processor.export(name)], { type: 'model/vnd.collada+xml' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: `${name}.dae` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    $('next-steps').hidden = false;
  } catch (error) {
    showError(error);
  } finally {
    setBusy(null);
  }
}

async function showLibrary() {
  let scans: StoredScan[] = [];
  try {
    scans = await listScans();
  } catch (error) {
    console.warn('No se pudieron leer los escaneos guardados', error);
  }
  $('library').hidden = scans.length === 0;
  $('scans').replaceChildren(...scans.map((scan) => {
    const item = document.createElement('li');
    const open = Object.assign(document.createElement('button'), { className: 'scan', type: 'button' });
    const title = Object.assign(document.createElement('strong'), { textContent: scan.name });
    const detail = Object.assign(document.createElement('span'), {
      textContent: `${new Date(scan.createdAt).toLocaleDateString('es')} · ${number(scan.file.size / 1e6, 1)} MB`,
    });
    open.append(title, detail);
    open.onclick = () => openScan(scan.name, () => loadScan(scan.file, scan.filename), scan);
    const remove = Object.assign(document.createElement('button'), { className: 'link', type: 'button', textContent: 'Borrar' });
    remove.setAttribute('aria-label', `Borrar ${scan.name}`);
    remove.onclick = async () => {
      if (!confirm(`¿Borrar «${scan.name}» de este navegador?`)) return;
      await deleteScan(scan.id).catch(showError);
      await showLibrary();
    };
    item.append(open, remove);
    return item;
  }));
}

$('file').addEventListener('change', () => {
  const file = input('file').files?.[0];
  input('file').value = ''; // permite volver a elegir el mismo archivo
  if (file) void importFile(file);
});
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('drop', (event) => {
  event.preventDefault();
  const file = event.dataTransfer?.files[0];
  if (file) void importFile(file);
});
$('sample').addEventListener('click', () => openScan('Habitación de ejemplo', async () => toObject(sampleRoom())));
$('back').addEventListener('click', () => {
  session?.processor.close();
  session = undefined;
  $('error').hidden = true;
  $('next-steps').hidden = true;
  setBusy(null);
  document.body.dataset.view = 'home';
  void showLibrary();
});
$('close-error').addEventListener('click', () => ($('error').hidden = true));
$('export').addEventListener('click', exportModel);

for (const id of ['max-faces', 'cut-height']) input(id).addEventListener('input', describeOptions);
for (const id of ['max-faces', 'cut-height', 'cut', 'align', 'fragments', 'up-axis']) {
  $(id).addEventListener('change', () => changeOptions());
}
for (const radio of document.querySelectorAll<HTMLInputElement>('input[name=view]')) {
  radio.addEventListener('change', () => {
    if (!session) return;
    selectView(radio.value as 'model' | 'original');
    if (radio.value === 'original') {
      session.original.rotation.x = session.options.upAxis === 'Y' ? Math.PI / 2 : 0;
      viewer!.show(session.original, true);
    } else if (session.model) {
      viewer!.show(session.model, true);
    }
  });
}
input('see-through').addEventListener('change', () => viewer?.setSeeThrough(input('see-through').checked));
input('measure').addEventListener('change', toggleMeasure);
$('calibrate').addEventListener('submit', (event) => {
  event.preventDefault();
  const real = Number(input('real').value.replace(',', '.'));
  if (!session || !measured || !(real > 0)) {
    input('real').setCustomValidity('Escribí la medida en metros, por ejemplo 3,42');
    input('real').reportValidity();
    return;
  }
  input('real').value = '';
  changeOptions({ scale: (session.options.scale * real) / measured });
});
input('real').addEventListener('input', () => input('real').setCustomValidity(''));
$('reset-scale').addEventListener('click', () => changeOptions({ scale: 1 }));

void showLibrary();
