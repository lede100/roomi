// RoomiDB_v2: Partitioned IndexedDB storage engine with auto-reconnect
export const DB_V2_NAME = 'RoomiDB_v2';
export const DB_V2_VERSION = 1;

export const DB_STORES = {
  META: 'meta',
  CHARACTERS: 'characters',
  MESSAGES: 'messages',
  DIARIES: 'diaries',
  MOMENTS: 'moments',
  WORLDBOOK: 'worldbook',
  GROUPS: 'groups',
  MEDIA_BLOBS: 'media_blobs'
};

let dbV2Promise = null;

export function isIdbAvailable() {
  return typeof globalThis !== 'undefined' && 'indexedDB' in globalThis && Boolean(globalThis.indexedDB);
}

export function resetDbV2Connection() {
  dbV2Promise = null;
}

export function openRoomiDB() {
  if (!isIdbAvailable()) return Promise.reject(new Error('No IndexedDB'));
  if (dbV2Promise) return dbV2Promise;
  dbV2Promise = new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(DB_V2_NAME, DB_V2_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const storeName of Object.values(DB_STORES)) {
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName);
        }
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { dbV2Promise = null; };
      db.onversionchange = () => {
        try { db.close(); } catch {}
        dbV2Promise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbV2Promise = null;
      reject(req.error || new Error('RoomiDB_v2 open failed'));
    };
  });
  return dbV2Promise;
}

export async function dbGet(storeName, key) {
  try {
    const db = await openRoomiDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('dbGet error'));
    });
  } catch (err) {
    dbV2Promise = null;
    throw err;
  }
}

export async function dbPut(storeName, key, value) {
  try {
    const db = await openRoomiDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('dbPut error'));
      tx.onabort = () => reject(tx.error || new Error('dbPut aborted'));
    });
  } catch (err) {
    dbV2Promise = null;
    throw err;
  }
}

export async function dbDelete(storeName, key) {
  try {
    const db = await openRoomiDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('dbDelete error'));
      tx.onabort = () => reject(tx.error || new Error('dbDelete aborted'));
    });
  } catch (err) {
    dbV2Promise = null;
    throw err;
  }
}

export async function dbGetAllEntries(storeName) {
  try {
    const db = await openRoomiDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const out = [];
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          out.push({ key: cursor.key, value: cursor.value });
          cursor.continue();
        } else {
          resolve(out);
        }
      };
      req.onerror = () => reject(req.error || new Error('dbGetAllEntries error'));
    });
  } catch (err) {
    dbV2Promise = null;
    throw err;
  }
}

export async function dbGetAllKeys(storeName) {
  try {
    const db = await openRoomiDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAllKeys();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error || new Error('dbGetAllKeys error'));
    });
  } catch (err) {
    dbV2Promise = null;
    throw err;
  }
}

export async function dbClearStore(storeName) {
  try {
    const db = await openRoomiDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('dbClearStore error'));
      tx.onabort = () => reject(tx.error || new Error('dbClearStore aborted'));
    });
  } catch (err) {
    dbV2Promise = null;
    throw err;
  }
}
