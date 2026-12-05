import {
  DB_STORES,
  isIdbAvailable,
  openRoomiDB,
  dbGet,
  dbPut,
  dbDelete,
  dbGetAllKeys,
  dbGetAllEntries,
  resetDbV2Connection
} from './db.js';
import { extractAllInlineDataUrlsToMedia, purgeAllMediaFiles } from './media-store.js';

export const STORE_KEY = 'loom_companion_proto_v1';
export const IDB_NAME = 'LoomCompanionDB';
export const IDB_STORE = 'kv';
const META_ROOT_KEY = 'root_v2';

// ---- Legacy v0.23.x Read-Only Fallback (preserved intact as safety net) ----
let legacyDbPromise = null;
function openLegacyDB() {
  if (!isIdbAvailable()) return Promise.reject(new Error('No IndexedDB'));
  if (legacyDbPromise) return legacyDbPromise;
  legacyDbPromise = new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { legacyDbPromise = null; };
      db.onversionchange = () => {
        try { db.close(); } catch {}
        legacyDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      legacyDbPromise = null;
      reject(req.error || new Error('Legacy IDB open failed'));
    };
  });
  return legacyDbPromise;
}

async function readLegacyState(key) {
  if (isIdbAvailable()) {
    const readOnce = async () => {
      const db = await openLegacyDB();
      if (!db?.objectStoreNames?.contains?.(IDB_STORE)) return undefined;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('旧版数据库读取失败'));
        tx.onerror = () => reject(tx.error || req.error || new Error('旧版数据库事务失败'));
        tx.onabort = () => reject(tx.error || new Error('旧版数据库事务中止'));
      });
    };
    let val;
    try {
      val = await readOnce();
    } catch {
      legacyDbPromise = null;
      val = await readOnce();
    }
    if (val !== undefined && val !== null) return val;
  }

  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw) return JSON.parse(raw);
  } catch {
    let hasBackup = false;
    try {
      const broken = globalThis.localStorage?.getItem(key);
      if (broken) {
        globalThis.localStorage.setItem(`roomi_corrupt_backup_${Date.now()}`, broken.slice(0, 120000));
        hasBackup = true;
      }
    } catch {}
    if (typeof window !== 'undefined') window.__roomiCorruptNotice = true;
    const legacyErr = new Error(hasBackup ? '旧版存档 JSON 损坏，已转存备份' : '旧版存档 JSON 损坏');
    legacyErr.code = 'LEGACY_CORRUPT';
    throw legacyErr;
  }
  return null;
}

// ---- Partitioned RoomiDB_v2 Read / Write ----
async function readV2State() {
  const meta = await dbGet(DB_STORES.META, META_ROOT_KEY);
  if (!meta || typeof meta !== 'object') return null;

  const [charEntries, msgEntries, momentEntries, wbEntries, groupEntries] = await Promise.all([
    dbGetAllEntries(DB_STORES.CHARACTERS),
    dbGetAllEntries(DB_STORES.MESSAGES),
    dbGetAllEntries(DB_STORES.MOMENTS),
    dbGetAllEntries(DB_STORES.WORLDBOOK),
    dbGetAllEntries(DB_STORES.GROUPS)
  ]);

  const rawPayload = { meta, charEntries, msgEntries, momentEntries, wbEntries, groupEntries };
  const msgMap = new Map();
  for (const e of msgEntries) {
    if (!Array.isArray(e.value)) {
      const corruptErr = new Error(`消息分片损坏: ${e.key}`);
      corruptErr.code = 'CORRUPT_V2_SHARD';
      corruptErr.corruptPayload = rawPayload;
      throw corruptErr;
    }
    msgMap.set(e.key, e.value);
  }
  const charMap = new Map();
  for (const e of charEntries) {
    if (!e.value || typeof e.value !== 'object' || Array.isArray(e.value)) {
      const corruptErr = new Error(`角色分片损坏: ${e.key}`);
      corruptErr.code = 'CORRUPT_V2_SHARD';
      corruptErr.corruptPayload = rawPayload;
      throw corruptErr;
    }
    charMap.set(e.key, e.value);
  }
  const order = Array.isArray(meta.characterOrder) && meta.characterOrder.length
    ? meta.characterOrder
    : charEntries.map(e => e.key);

  const characters = [];
  const seen = new Set();
  for (const id of order) {
    const card = charMap.get(id);
    if (!card || seen.has(id)) continue;
    seen.add(id);
    characters.push({ ...card, messages: msgMap.get(id) || [] });
  }
  for (const { key, value } of charEntries) {
    if (!seen.has(key) && value) {
      characters.push({ ...value, messages: msgMap.get(key) || [] });
    }
  }

  const momentsEntry = momentEntries.find(e => e.key === 'list');
  const moments = Array.isArray(momentsEntry?.value)
    ? momentsEntry.value
    : momentEntries.map(e => e.value).filter(v => v && typeof v === 'object' && v.id);

  const wbEntry = wbEntries.find(e => e.key === 'list');
  const worldbook = Array.isArray(wbEntry?.value)
    ? wbEntry.value
    : wbEntries.map(e => e.value).filter(v => v && typeof v === 'object' && v.id);

  const groupEntry = groupEntries.find(e => e.key === 'list');
  const groups = Array.isArray(groupEntry?.value)
    ? groupEntry.value
    : groupEntries.map(e => e.value).filter(v => v && typeof v === 'object' && v.id);

  return {
    settings: meta.settings || {},
    activeCharId: meta.activeCharId || '',
    activeGroupId: meta.activeGroupId || '',
    stickers: Array.isArray(meta.stickers) ? meta.stickers : [],
    nonVisionModels: Array.isArray(meta.nonVisionModels) ? meta.nonVisionModels : [],
    nonThinkingModels: Array.isArray(meta.nonThinkingModels) ? meta.nonThinkingModels : [],
    noReasoningModels: Array.isArray(meta.noReasoningModels) ? meta.noReasoningModels : [],
    pendingImageTasks: Array.isArray(meta.pendingImageTasks) ? meta.pendingImageTasks : [],
    characters,
    moments,
    worldbook,
    groups
  };
}

let lastSavedCharIds = new Set();

function isSameIdSet(a, b) {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

// v1.5.0 P0-1：损坏存档的孤立保存接口，严禁复用 StorageAdapter.set() 覆写 root_v2 主库（最多保留最近 3 份）。
export async function saveCorruptBackup(rawPayload) {
  if (!rawPayload) return false;
  const key = `corrupt_backup_${Date.now()}`;
  if (isIdbAvailable()) {
    try {
      await dbPut(DB_STORES.META, key, { savedAt: Date.now(), payload: rawPayload });
      try {
        const allKeys = await dbGetAllKeys(DB_STORES.META);
        const oldKeys = allKeys.filter(k => typeof k === 'string' && k.startsWith('corrupt_backup_')).sort();
        while (oldKeys.length > 3) {
          await dbDelete(DB_STORES.META, oldKeys.shift());
        }
      } catch {}
      return true;
    } catch {}
  }
  try {
    const serialized = typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload);
    globalThis.localStorage?.setItem(`roomi_${key}`, serialized.slice(0, 120000));
    try {
      const ls = globalThis.localStorage;
      if (ls) {
        const lsKeys = [];
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i);
          if (k && k.startsWith('roomi_corrupt_backup_')) lsKeys.push(k);
        }
        lsKeys.sort();
        while (lsKeys.length > 3) ls.removeItem(lsKeys.shift());
      }
    } catch {}
    return true;
  } catch {
    return false;
  }
}

async function writeV2State(value, dirtyHint = null) {
  const db = await openRoomiDB();
  const chars = (Array.isArray(value?.characters) ? value.characters : []).filter(c => c && c.id);
  const charIds = chars.map(c => c.id);
  const currentSet = new Set(charIds);

  // Refuse to overwrite a non-empty library with an empty one: that state only happens when
  // something upstream failed, and committing it would look like "all characters vanished".
  if (!charIds.length && lastSavedCharIds.size > 0) {
    const guardErr = new Error('拒绝写入空角色列表（当前库里有数据）');
    guardErr.code = 'EMPTY_LIBRARY_GUARD';
    throw guardErr;
  }

  const meta = {
    schemaVersion: 2,
    savedAt: Date.now(),
    settings: value.settings || {},
    activeCharId: value.activeCharId || '',
    activeGroupId: value.activeGroupId || '',
    characterOrder: charIds,
    stickers: Array.isArray(value.stickers) ? value.stickers : [],
    nonVisionModels: Array.isArray(value.nonVisionModels) ? value.nonVisionModels : [],
    nonThinkingModels: Array.isArray(value.nonThinkingModels) ? value.nonThinkingModels : [],
    noReasoningModels: Array.isArray(value.noReasoningModels) ? value.noReasoningModels : [],
    pendingImageTasks: Array.isArray(value.pendingImageTasks) ? value.pendingImageTasks : []
  };

  // v1.5.0：按脏标记分片写入。长聊万条消息时，常规对话只写变动的角色分片 + meta，
  // 不在每次保存时重新克隆/落盘所有角色的 messages；首次写入或角色集合变化则全量对账。
  const canPartial = Boolean(
    dirtyHint &&
    !dirtyHint.all &&
    lastSavedCharIds.size > 0 &&
    isSameIdSet(currentSet, lastSavedCharIds)
  );
  const dirtyChars = canPartial && dirtyHint.charIds instanceof Set ? dirtyHint.charIds : null;
  const dirtyStores = canPartial && dirtyHint.stores instanceof Set ? dirtyHint.stores : null;

  const stores = canPartial
    ? [...new Set([
        DB_STORES.META,
        ...(dirtyChars && dirtyChars.size ? [DB_STORES.CHARACTERS, DB_STORES.MESSAGES] : []),
        ...(dirtyStores ? [...dirtyStores] : [])
      ])]
    : [
        DB_STORES.META,
        DB_STORES.CHARACTERS,
        DB_STORES.MESSAGES,
        ...(db.objectStoreNames?.contains?.(DB_STORES.DIARIES) ? [DB_STORES.DIARIES] : []),
        DB_STORES.MOMENTS,
        DB_STORES.WORLDBOOK,
        DB_STORES.GROUPS
      ];

  const tx = db.transaction(stores, 'readwrite');
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('保存事务失败'));
    tx.onabort = () => reject(tx.error || new Error('保存事务已回滚'));
  });

  try {
    if (!canPartial) {
      // 全量写是权威替换，不能依赖成功读库后才初始化的 lastSavedCharIds。
      // 尤其在只读降级后的恢复中，该集合仍为空；直接在同一事务清空再重写，
      // 才能清除实际旧角色及损坏/孤立消息分片。meta 表不清，corrupt_backup_* 仍保留。
      tx.objectStore(DB_STORES.CHARACTERS).clear();
      tx.objectStore(DB_STORES.MESSAGES).clear();
    }
    if (!canPartial || (dirtyChars && dirtyChars.size)) {
      const charStore = tx.objectStore(DB_STORES.CHARACTERS);
      const msgStore = tx.objectStore(DB_STORES.MESSAGES);
      for (const c of chars) {
        if (canPartial && !dirtyChars.has(c.id)) continue;
        const { messages, ...charMeta } = c;
        charStore.put(charMeta, c.id);
        msgStore.put(Array.isArray(messages) ? messages : [], c.id);
      }
    }

    if (!canPartial) {
      if (stores.includes(DB_STORES.DIARIES)) {
        tx.objectStore(DB_STORES.DIARIES).clear();
      }
      tx.objectStore(DB_STORES.MOMENTS).put(Array.isArray(value?.moments) ? value.moments : [], 'list');
      tx.objectStore(DB_STORES.WORLDBOOK).put(Array.isArray(value?.worldbook) ? value.worldbook : [], 'list');
      tx.objectStore(DB_STORES.GROUPS).put(Array.isArray(value?.groups) ? value.groups : [], 'list');
    } else {
      if (stores.includes(DB_STORES.MOMENTS)) {
        tx.objectStore(DB_STORES.MOMENTS).put(Array.isArray(value?.moments) ? value.moments : [], 'list');
      }
      if (stores.includes(DB_STORES.WORLDBOOK)) {
        tx.objectStore(DB_STORES.WORLDBOOK).put(Array.isArray(value?.worldbook) ? value.worldbook : [], 'list');
      }
      if (stores.includes(DB_STORES.GROUPS)) {
        tx.objectStore(DB_STORES.GROUPS).put(Array.isArray(value?.groups) ? value.groups : [], 'list');
      }
    }

    // meta last: it is what "publishes" the snapshot on next boot
    tx.objectStore(DB_STORES.META).put(meta, META_ROOT_KEY);
  } catch (err) {
    // 同步 put 失败后 tx.abort() 仍会让 done 异步拒绝；提前挂载消费避免未处理 Promise 拒绝泄漏
    done.catch(() => {});
    try { tx.abort(); } catch {}
    throw err;
  }

  await done;
  lastSavedCharIds = currentSet;
}

// ---- Async Storage Adapter (v2 with automatic v0.23.x migration) ----
export const StorageAdapter = (() => {
  async function get(key) {
    if (isIdbAvailable()) {
      const tryReadV2 = async () => {
        const v2 = await readV2State();
        // A meta row with no character rows means a previous migration wrote a half-empty v2 —
        // fall through to the legacy store instead of booting an empty library.
        if (v2 && Array.isArray(v2.characters) && v2.characters.length) {
          lastSavedCharIds = new Set(v2.characters.map(c => c.id).filter(Boolean));
          return v2;
        }
        return null;
      };
      try {
        const hit = await tryReadV2();
        if (hit) return hit;
      } catch (err) {
        if (err?.code === 'CORRUPT_V2_SHARD') throw err;
        // P1-01/B01: 非分片损坏的读取异常只允许重置连接重试一次；再失败必须抛出触发只读降级，绝不降级成空库
        resetDbV2Connection();
        const retryHit = await tryReadV2();
        if (retryHit) return retryHit;
      }
    }

    // Attempt seamless migration from legacy v0.23.x store (keep legacy DB intact as safety net)
    const legacy = await readLegacyState(key);
    if (legacy && typeof legacy === 'object') {
      try {
        const migrated = JSON.parse(JSON.stringify(legacy));
        if (isIdbAvailable()) {
          await extractAllInlineDataUrlsToMedia(migrated).catch(() => {});
          // Do NOT write v2 here: at this point the payload is still the pre-normalisation shape,
          // writing it produced a meta row with an empty character list and lost every message.
          // The app persists the normalised state right after boot instead.
          migrated.__needsV2Write = true;
        }
        return migrated;
      } catch {
        return legacy;
      }
    }
    return null;
  }

  async function set(key, value, dirtyHint = null) {
    if (isIdbAvailable()) {
      try {
        await writeV2State(value, dirtyHint);
        return;
      } catch (err) {
        // Never fall back to localStorage for the guard: that would write the empty snapshot
        // into the legacy key and poison a later recovery.
        if (err?.code === 'EMPTY_LIBRARY_GUARD') throw err;
        // v1.3.3 P0-6：Android WebView 冻结回收后，缓存住的 IDB 连接会失效并持续抛
        // InvalidStateError，而句柄不重置的话每次存盘都失败。先重置再重试一次；
        // 仍然失败就直接抛——绝不能把整份 state 塞进 legacy localStorage，
        // 那会撞 5MB 配额抛未捕获异常，还会把脏数据写进恢复路径。
        resetDbV2Connection();
        try {
          await writeV2State(value);
          return;
        } catch (retryErr) {
          throw retryErr;
        }
      }
    }
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  }

  async function remove(key) {
    if (isIdbAvailable()) {
      const allStores = [
        DB_STORES.META,
        DB_STORES.CHARACTERS,
        DB_STORES.MESSAGES,
        DB_STORES.DIARIES,
        DB_STORES.MOMENTS,
        DB_STORES.WORLDBOOK,
        DB_STORES.GROUPS,
        DB_STORES.MEDIA_BLOBS
      ];
      const db = await openRoomiDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(allStores, 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('清空本地数据库失败'));
        tx.onabort = () => reject(tx.error || new Error('清空本地数据库已中止'));
        try {
          for (const s of allStores) tx.objectStore(s).clear();
        } catch (err) {
          try { tx.abort(); } catch {}
          reject(err);
        }
      });
      lastSavedCharIds.clear();
      const legacyDb = await openLegacyDB();
      if (legacyDb?.objectStoreNames?.contains?.(IDB_STORE)) {
        await new Promise((resolve, reject) => {
          const tx = legacyDb.transaction(IDB_STORE, 'readwrite');
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('清空旧版数据库失败'));
          tx.onabort = () => reject(tx.error || new Error('清空旧版数据库已中止'));
          try {
            tx.objectStore(IDB_STORE).delete(key);
          } catch (err) {
            try { tx.abort(); } catch {}
            reject(err);
          }
        });
      }
    }
    await purgeAllMediaFiles();
    const ls = globalThis.localStorage;
    if (ls?.removeItem) {
      // 先快照键名再删除，避免 localStorage 的实时索引在循环中位移而漏删。
      const corruptBackupKeys = [];
      for (let i = 0; i < ls.length; i++) {
        const storedKey = ls.key(i);
        if (storedKey?.startsWith('roomi_corrupt_backup_')) corruptBackupKeys.push(storedKey);
      }
      ls.removeItem(key);
      for (const storedKey of corruptBackupKeys) ls.removeItem(storedKey);
    }
  }

  return { get, set, remove };
})();
