import type { Options } from './mesh';
import type { Room } from './room';

export interface StoredScan {
  id: string;
  name: string;
  filename: string;
  file: Blob;
  options: Options;
  /** Habitación con las correcciones hechas a mano, y los ajustes con los que se detectó. */
  room?: { key: string; value: Room };
  createdAt: number;
}

/** Escaneos guardados en este navegador (IndexedDB). Nada se envía a ningún servidor. */
let database: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  return (database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('lidar', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('scans', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }));
}

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const transaction = (await open()).transaction('scans', mode);
  const request = action(transaction.objectStore('scans'));
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = transaction.onabort = () => reject(transaction.error);
  });
}

export const saveScan = (scan: StoredScan) => run('readwrite', (s) => s.put(scan));
export const deleteScan = (id: string) => run('readwrite', (s) => s.delete(id));
export const listScans = async (): Promise<StoredScan[]> =>
  (await run<StoredScan[]>('readonly', (s) => s.getAll())).sort((a, b) => b.createdAt - a.createdAt);
