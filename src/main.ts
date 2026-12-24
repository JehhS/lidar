import * as THREE from 'three';
import './style.css';
import { extractMesh, loadScan, toObject } from './load';
import { bounds, DEFAULT_OPTIONS, defaultOptions, faceCount, ScanError, type Mesh, type Mode, type Options, type UpAxis } from './mesh';
import { roomObject } from './plan';
import { ceilingAt, wallEnds, type FurnitureKind, type OpeningKind, type Room } from './room';
import { samplePiece, sampleRoom } from './sample';
import { deleteScan, listScans, saveScan, type StoredScan } from './store';
import { Viewer } from './viewer';
import type { Model, Request, Response } from './worker';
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

  async process(options: Options): Promise<Model> {
    return (await this.request((id) => ({ type: 'process', id, options }))) as Response & Model;
  }

  async exportRoom(room: Room): Promise<string | ArrayBuffer> {
    return ((await this.request((id) => ({ type: 'skp', id, room }))) as { file: string | ArrayBuffer }).file;
  }

  async export(name: string): Promise<string | ArrayBuffer> {
    return ((await this.request((id) => ({ type: 'export', id, name }))) as { file: string | ArrayBuffer }).file;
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
  /** Solo habitaciones: lo que se reconoció, con las correcciones hechas a mano. */
  room?: Room;
  edited?: { key: string; value: Room };
  /** Medidas del modelo procesado, ya con su unidad. */
  size?: string;
  /** Caras del modelo procesado. */
  faces?: number;
  /** Solo piezas: lleva puntos del modelo de vuelta a coordenadas del archivo. */
  toFile?: THREE.Matrix4;
}

let viewer: Viewer | undefined;
let session: Session | undefined;
let picked: THREE.Vector3[] = [];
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

async function openScan(name: string, mode: Mode, load: () => Promise<THREE.Object3D>, stored?: StoredScan) {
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
      name, original, originalFaces, stored, edited: stored?.room,
      options: { ...defaultOptions(mode), ...stored?.options },
      processor: new Processor(scan),
    };
    document.body.dataset.view = 'model';
    $('workspace').dataset.mode = mode;
    $('model-label').textContent = mode === 'piece' ? 'Para imprimir' : 'Malla';
    $('next-steps').hidden = true;
    $('scan-name').textContent = name;
    viewer ??= createViewer();
    input('see-through').checked = mode === 'room';
    viewer.setSeeThrough(mode === 'room');
    writeOptions(session.options);
    selectView(mode === 'room' ? 'original' : 'model');
    if (mode === 'room') showCurrent();
    await update(true);
    if (session?.original === original && session.room && currentView() === 'original') {
      selectView('room');
      showCurrent();
    }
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
        const { mesh, solid, room, roomError } = await current.processor.process(current.options);
        if (current !== session) {
          reframe = true;
          continue;
        }
        const { size } = bounds(mesh.positions);
        if (current.options.mode === 'room') {
          const saved = current.edited;
          current.room = saved?.key === roomKey(current.options) ? saved.value : room;
          $('room-error').hidden = !roomError;
          $('room-error').textContent = roomError ?? '';
          input('view-room').disabled = !room;
          if (!room && currentView() === 'room') {
            selectView('original');
            showCurrent();
          }
          describeRoom();
        }
        current.faces = faceCount(mesh);
        current.size = solid
          ? `${size.map((v) => number(v, 1)).join(' × ')} mm`
          : `${size.map((v) => number(v, 2)).join(' × ')} m`;
        if (solid) {
          $('volume').textContent = `${number(solid.volume, 1)} cm³`;
          $('solid').textContent = solid.rebuilt ? 'Cerrado (reconstruido)' : 'Cerrado';
          $('discarded').hidden = !solid.discarded;
          const [a, b, c, d, e, f, g, h, i, j, k, l] = solid.transform;
          current.toFile = new THREE.Matrix4().set(a, b, c, d, e, f, g, h, i, j, k, l, 0, 0, 0, 1).invert();
        }
        describeFaces();
        current.model = toObject(mesh);
        $('error').hidden = true;
        if (currentView() === 'model') viewer!.show(current.model, reframe, solid ? 10 : 1);
        if (currentView() === 'room') viewer!.show(roomObject(current.room!), reframe, 1);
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
  created.onPick = (points) => {
    picked = points;
    if (input('pick-base').checked) {
      $('base-value').textContent = `Tocá tres puntos separados de la mesa (${points.length} de 3)`;
      if (points.length === 3) setBase(points);
      return;
    }
    const distance = measuredDistance();
    $('measure-value').textContent = distance === null
      ? 'Tocá dos puntos del modelo'
      : `Distancia: ${isPiece() ? `${number(distance, 1)} mm` : `${number(distance, 3)} m`}`;
    $('calibrate').hidden = distance === null;
  };
  return created;
}

const isPiece = () => session?.options.mode === 'piece';
const measuredDistance = () => (picked.length === 2 ? picked[0].distanceTo(picked[1]) : null);

/** Guarda la mesa en coordenadas del archivo, para que no dependa de los demás ajustes. */
function setBase(points: THREE.Vector3[]) {
  const [a, b, c] = points;
  const { toFile } = session!;
  const sides = [b.clone().sub(a), c.clone().sub(a)];
  if (!toFile || sides[0].clone().cross(sides[1]).length() < 0.1 * sides[0].length() * sides[1].length()) {
    $('base-value').textContent = 'Los puntos están casi en línea. Tocá tres más separados.';
    return;
  }
  input('pick-base').checked = false;
  togglePicking();
  // Con la mesa nivelada, cortar un poco por encima quita la mesa y su ruido.
  if (Number(input('base-cut').value) === 0) input('base-cut').value = '1';
  changeOptions({ base: points.flatMap((p) => p.clone().applyMatrix4(toFile).toArray()) }, true);
}

type View = 'room' | 'model' | 'original';
const currentView = () => document.querySelector<HTMLInputElement>('input[name=view]:checked')!.value as View;

function selectView(view: View) {
  $('workspace').dataset.view = view;
  document.querySelector<HTMLInputElement>(`input[name=view][value=${view}]`)!.checked = true;
  for (const id of ['measure', 'pick-base']) {
    input(id).checked = false;
  }
  togglePicking();
  describeFaces();
  const mesh = view === 'model' || !session?.room;
  $('export').textContent = isPiece() ? 'Descargar STL para imprimir' : mesh ? 'Descargar malla (.dae)' : 'Descargar para SketchUp';
}

/** Versión del reconocimiento y ajustes que lo cambian: si son otros, las correcciones guardadas ya no valen. */
const roomKey = ({ scale, upAxis }: Options) => `2|${scale}|${upAxis}`;

const OPENING_LABELS: Record<OpeningKind, string> = { puerta: 'Puerta', porton: 'Portón', ventana: 'Ventana', espejo: 'Espejo', hueco: 'Vano' };
const FURNITURE_LABELS: Record<Exclude<FurnitureKind, 'hoja'>, string> = {
  mueble: 'Mueble (caja)', cama: 'Cama', ropero: 'Ropero', mesa: 'Mesa', silla: 'Silla', banqueta: 'Banqueta',
  banera: 'Bañera', inodoro: 'Inodoro', bidet: 'Bidet', vanitory: 'Vanitory',
  heladera: 'Heladera', termotanque: 'Termotanque', auto: 'Auto', entrepiso: 'Entrepiso',
};

/** Lista de lo reconocido, para corregir el tipo o quitar lo que sobra. */
function describeRoom() {
  if (!session?.room) return $('elements').replaceChildren();
  const { room } = session;
  const row = (name: string, detail: string, kinds: Record<string, string> | null, kind: string, change: (kind: string | null) => void) => {
    const item = document.createElement('li');
    const text = Object.assign(document.createElement('button'), { type: 'button', className: 'link', textContent: detail });
    text.setAttribute('aria-label', `Ubicar ${detail}`);
    text.onclick = () => viewer!.highlight(name);
    const select = document.createElement('select');
    select.setAttribute('aria-label', `Tipo de elemento de ${detail}`);
    select.append(...Object.entries({ ...(kinds ?? { [kind]: 'Hoja de puerta' }), '': 'Quitar' })
      .map(([value, label]) => new Option(label, value, false, value === kind)));
    select.onchange = () => change(select.value || null);
    select.onfocus = () => viewer!.highlight(name);
    item.append(select, text);
    return item;
  };
  const replace = <T extends { kind: string }>(list: T[], index: number, kind: string | null) =>
    list.flatMap((entry, k) => (k !== index ? [entry] : kind ? [{ ...entry, kind }] : []));
  $('elements').replaceChildren(
    ...room.openings.map((o, k) => row(`opening-${k}`, `${number(o.to - o.from, 2)} × ${number(o.top - o.bottom, 2)} m`, OPENING_LABELS, o.kind,
      (kind) => editRoom({ ...room, openings: replace(room.openings, k, kind) }))),
    ...room.furniture.map((f, k) => row(`furniture-${k}`,
      `${number(f.max[0] - f.min[0], 2)} × ${number(f.max[1] - f.min[1], 2)} × ${number(f.top, 2)} m`,
      f.kind === 'hoja' ? null : FURNITURE_LABELS, f.kind,
      (kind) => editRoom({ ...room, furniture: replace(room.furniture, k, kind) }))),
  );
  const walls = room.outline.map((_, k) => {
    const [a, b] = wallEnds(room.outline, k);
    return number(Math.hypot(b[0] - a[0], b[1] - a[1]), 2);
  });
  $('walls').textContent = `Paredes: ${walls.join(' · ')} m${room.ceilingSeen ? '' : '. No se escaneó el techo: la altura es aproximada'}`;
}

function editRoom(room: Room) {
  if (!session) return;
  session.room = room;
  session.edited = { key: roomKey(session.options), value: room };
  if (session.stored) {
    session.stored = { ...session.stored, room: session.edited };
    void remember(session.stored);
  }
  describeRoom();
  viewer!.show(roomObject(room), false, 1);
}

function describeFaces() {
  if (!session) return;
  const { room } = session;
  if (currentView() === 'room' && room) {
    const heights = room.outline.map((point) => ceilingAt(room.ceiling, point));
    const [low, high] = [Math.min(...heights), Math.max(...heights)].map((v) => number(v, 2));
    const sides = [0, 1].map((axis) => number(Math.max(...room.outline.map((point) => point[axis])), 2));
    $('size').textContent = `${sides.join(' × ')} m, alto ${low === high ? low : `${low} a ${high}`} m`;
  } else {
    $('size').textContent = session.size ?? '–';
  }
  const total = number(session.originalFaces);
  $('faces').textContent = currentView() === 'original' ? total : `${number(session.faces ?? 0)} de ${total}`;
}

/** Muestra la vista elegida, encuadrada. */
function showCurrent() {
  if (!session) return;
  if (currentView() === 'original') {
    session.original.rotation.x = session.options.upAxis === 'Y' ? Math.PI / 2 : 0;
    viewer!.show(session.original, true, 0);
  } else if (currentView() === 'room') {
    if (session.room) viewer!.show(roomObject(session.room), true, 1);
  } else if (session.model) {
    viewer!.show(session.model, true, isPiece() ? 10 : 1);
  }
}

function setFullScreen(enabled: boolean) {
  document.body.classList.toggle('full', enabled);
  $('full').setAttribute('aria-pressed', String(enabled));
  $('full-label').textContent = enabled ? 'Salir' : 'Pantalla completa';
  viewer?.fit();
}

function togglePicking() {
  $('measure-panel').hidden = !input('measure').checked;
  $('base-value').hidden = !input('pick-base').checked;
  viewer?.setPicking(input('pick-base').checked ? 3 : input('measure').checked ? 2 : 0);
}

function writeOptions(options: Options) {
  input('max-faces').max = options.mode === 'piece' ? '300000' : '150000';
  input('base-cut').value = String(options.baseCut);
  $('real-label').textContent = options.mode === 'piece' ? 'Medida real en milímetros' : 'Medida real en metros';
  input('real').placeholder = options.mode === 'piece' ? '40,5' : '3,42';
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
  $('base-cut-value').textContent = `${number(Number(input('base-cut').value), 1)} mm`;
  $('reset-base').hidden = !session?.options.base;
  $('cut-row').hidden = !input('cut').checked;
  const scale = session?.options.scale ?? 1;
  $('scale').textContent = scale === 1 ? 'Sin corregir' : `× ${number(scale, 4)}`;
  $('reset-scale').hidden = scale === 1;
}

function changeOptions(changes: Partial<Options> = {}, reframe = false) {
  if (!session) return;
  const previousAxis = session.options.upAxis;
  session.options = {
    ...session.options,
    baseCut: Number(input('base-cut').value),
    maxFaces: Number(input('max-faces').value),
    cutHeight: input('cut').checked ? Number(input('cut-height').value) : null,
    align: input('align').checked,
    minFragment: input('fragments').checked ? DEFAULT_OPTIONS.minFragment : 0,
    upAxis: $<HTMLSelectElement>('up-axis').value as UpAxis,
    ...changes,
  };
  describeOptions();
  if (session.stored) {
    session.stored = { ...session.stored, options: session.options };
    void remember(session.stored);
  }
  if (currentView() === 'original' && previousAxis !== session.options.upAxis) {
    showCurrent();
  }
  void update(reframe);
}

const chosenMode = () => document.querySelector<HTMLInputElement>('input[name=mode]:checked')!.value as Mode;

async function importFile(file: File) {
  const name = file.name.replace(/\.[^.]*$/, '') || 'Escaneo';
  const mode = chosenMode();
  // Los STL suelen venir de programas de impresión, que usan Z arriba.
  const options: Options = { ...defaultOptions(mode), upAxis: /\.stl$/i.test(file.name) ? 'Z' : 'Y' };
  await openScan(name, mode, () => loadScan(file, file.name), {
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    name, filename: file.name, file, options, createdAt: Date.now(),
  });
}

async function exportModel() {
  if (!session) return;
  const { name, processor, room } = session;
  const clean = room && currentView() !== 'model';
  const [extension, type] = isPiece() ? ['stl', 'model/stl'] : clean ? ['skp', 'application/vnd.sketchup.skp'] : ['dae', 'model/vnd.collada+xml'];
  $('next-steps').dataset.format = extension;
  setBusy('Generando el archivo…');
  try {
    const url = URL.createObjectURL(new Blob([clean ? await processor.exportRoom(room) : await processor.export(name)], { type }));
    const link = Object.assign(document.createElement('a'), { href: url, download: `${name}.${extension}` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    $('next-steps').hidden = false;
    $('next-steps').scrollIntoView({ block: 'nearest' });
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
      textContent: `${scan.options.mode === 'piece' ? 'Pieza' : 'Habitación'} · ${new Date(scan.createdAt).toLocaleDateString('es')} · ${number(scan.file.size / 1e6, 1)} MB`,
    });
    open.append(title, detail);
    open.onclick = () => openScan(scan.name, scan.options.mode ?? 'room', () => loadScan(scan.file, scan.filename), scan);
    const remove = Object.assign(document.createElement('button'), { className: 'button small', type: 'button', textContent: 'Borrar' });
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
$('sample').addEventListener('click', () => {
  const mode = chosenMode();
  void openScan(mode === 'piece' ? 'Perilla de ejemplo' : 'Habitación de ejemplo', mode,
    async () => toObject(mode === 'piece' ? samplePiece() : sampleRoom()));
});
$('back').addEventListener('click', () => {
  session?.processor.close();
  session = undefined;
  $('error').hidden = true;
  $('next-steps').hidden = true;
  setBusy(null);
  document.body.dataset.view = 'home';
  void showLibrary();
});
$('full').addEventListener('click', () => setFullScreen(!document.body.classList.contains('full')));
$('close-error').addEventListener('click', () => ($('error').hidden = true));
$('export').addEventListener('click', exportModel);

for (const id of ['max-faces', 'cut-height', 'base-cut']) input(id).addEventListener('input', describeOptions);
for (const id of ['max-faces', 'cut-height', 'base-cut', 'cut', 'align', 'fragments', 'up-axis']) {
  $(id).addEventListener('change', () => changeOptions());
}
for (const radio of document.querySelectorAll<HTMLInputElement>('input[name=view]')) {
  radio.addEventListener('change', () => {
    if (!session) return;
    selectView(radio.value as View);
    showCurrent();
  });
}
input('see-through').addEventListener('change', () => viewer?.setSeeThrough(input('see-through').checked));
for (const [id, other] of [['measure', 'pick-base'], ['pick-base', 'measure']]) {
  input(id).addEventListener('change', () => {
    if (input(id).checked && currentView() === 'original') {
      selectView(session?.room ? 'room' : 'model'); // se mide sobre el modelo que se descarga
      showCurrent();
      input(id).checked = true;
    }
    if (input(id).checked) input(other).checked = false;
    togglePicking();
  });
}
$('reset-base').addEventListener('click', () => {
  input('base-cut').value = '0';
  changeOptions({ base: null }, true);
});
for (const radio of document.querySelectorAll<HTMLInputElement>('input[name=mode]')) {
  radio.addEventListener('change', () => ($('home').dataset.mode = radio.value));
}
$('home').dataset.mode = chosenMode(); // el navegador puede restaurar la elección al recargar
$('calibrate').addEventListener('submit', (event) => {
  event.preventDefault();
  const measured = measuredDistance();
  const real = Number(input('real').value.replace(',', '.'));
  if (!session || !measured || !(real > 0)) {
    input('real').setCustomValidity(isPiece() ? 'Escribí la medida en milímetros, por ejemplo 40,5' : 'Escribí la medida en metros, por ejemplo 3,42');
    input('real').reportValidity();
    return;
  }
  input('real').value = '';
  changeOptions({ scale: (session.options.scale * real) / measured }, true);
});
input('real').addEventListener('input', () => input('real').setCustomValidity(''));
$('reset-scale').addEventListener('click', () => changeOptions({ scale: 1 }, true));

void showLibrary();
