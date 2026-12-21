/**
 * The loaded Excel file's handle (File System Access API), kept so "🔄 רענן" can read the
 * same file again from disk - e.g. after it was edited - without picking it again.
 *
 * A handle can't go in chrome.storage (it isn't JSON), but IndexedDB stores it as is. Chrome
 * keeps the handle across panel reopens; reading it again may need the operator's OK once
 * per panel (requestPermission - only from a click).
 */
const DB_NAME = 'excelFile';
const STORE = 'handles';
const KEY = 'current';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function canPickFileHandle() {
  return typeof window.showOpenFilePicker === 'function';
}

/** Opens the picker for one Excel file; returns its handle, or null if cancelled. */
export async function pickExcelFileHandle() {
  try {
    const [handle] = await window.showOpenFilePicker({
      multiple: false,
      types: [
        {
          description: 'Excel',
          accept: {
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
            'application/vnd.ms-excel': ['.xls'],
          },
        },
      ],
    });
    return handle || null;
  } catch (e) {
    if (e?.name === 'AbortError') return null;
    throw e;
  }
}

export async function saveFileHandle(handle) {
  await withStore('readwrite', (s) => s.put(handle, KEY));
}

export async function loadFileHandle() {
  try {
    return (await withStore('readonly', (s) => s.get(KEY))) || null;
  } catch (e) {
    return null;
  }
}

/** Read access to a stored handle; asks the operator if needed (call from a click, before
 * any slow await, so the browser still counts it as the operator's action). */
export async function ensureReadPermission(handle) {
  const opts = { mode: 'read' };
  if ((await handle.queryPermission?.(opts)) === 'granted') return true;
  try {
    return (await handle.requestPermission?.(opts)) === 'granted';
  } catch (e) {
    return false;
  }
}

/** The dashboard's picker: any number of Excel files at once; [] if cancelled. */
export async function pickExcelFileHandles() {
  try {
    return await window.showOpenFilePicker({
      multiple: true,
      types: [
        {
          description: 'Excel',
          accept: {
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
            'application/vnd.ms-excel': ['.xls'],
          },
        },
      ],
    });
  } catch (e) {
    if (e?.name === 'AbortError') return [];
    throw e;
  }
}

/** A dashboard file's handle, kept per city + file so 🔄 can read that file again. */
export async function saveFileHandleFor(key, handle) {
  if (!handle) return;
  await withStore('readwrite', (s) => s.put(handle, `ws::${key}`));
}

export async function loadFileHandleFor(key) {
  try {
    return (await withStore('readonly', (s) => s.get(`ws::${key}`))) || null;
  } catch (e) {
    return null;
  }
}
