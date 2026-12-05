// Independent Media Storage Engine (Capacitor Filesystem on Android, IDB media_blobs + LRU ObjectURL on Web)
import { DB_STORES, dbGet, dbPut, dbDelete, dbGetAllKeys, dbClearStore, isIdbAvailable } from './db.js';

const MEDIA_PREFIX = 'media:';
const MEDIA_DIR = 'roomi_media';
const MAX_URL_CACHE = 120;

// v1.4.2 R-02：原来只有图片三件套，mp3 一律被标成 image/jpeg，备份里认不出语音条。
// 统一一张扩展名 ↔ MIME 表，读写与恢复共用，避免三处各写一份。
const EXT_TO_MIME = {
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  webm: 'audio/webm'
};
const MIME_TO_EXT = {
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm'
};

export function mimeFromExt(ext) {
  return EXT_TO_MIME[String(ext || '').toLowerCase()] || 'image/jpeg';
}

export function extFromMime(mime) {
  const key = String(mime || '').toLowerCase().trim();
  return MIME_TO_EXT[key] || (key.startsWith('audio/') ? 'mp3' : 'jpg');
}

// LRU Map: mediaId -> resolved URL (ObjectURL or Capacitor file src)
const resolvedUrlCache = new Map();
const pendingResolveMap = new Map();

const MEDIA_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function isSafeMediaId(id) {
  return typeof id === 'string' && id.length > 0 && id !== '.' && id !== '..' && !id.includes('..') && MEDIA_ID_RE.test(id);
}

export function isMediaRef(val) {
  return typeof val === 'string' && val.startsWith(MEDIA_PREFIX) && val.length > MEDIA_PREFIX.length;
}

export function extractMediaId(ref) {
  if (!isMediaRef(ref)) return '';
  const id = ref.slice(MEDIA_PREFIX.length);
  return isSafeMediaId(id) ? id : '';
}

function getCapFs() {
  const cap = globalThis.window?.Capacitor;
  if (cap?.isNativePlatform?.() && cap?.Plugins?.Filesystem?.writeFile) {
    return cap.Plugins.Filesystem;
  }
  return null;
}

const activeSavingMediaIds = new Set();
const protectedImportMediaIds = new Set();
const transientMediaCollectors = new Set();
const mediaBindTokens = new WeakMap();
let importMediaPauseCount = 0;
let mediaGcEpoch = 0;

export function bumpMediaGcEpoch() {
  mediaGcEpoch += 1;
  return mediaGcEpoch;
}

export function beginImportMediaGuard(ids = []) {
  importMediaPauseCount += 1;
  mediaGcEpoch += 1;
  const added = [];
  for (const rawId of (ids || [])) {
    const id = String(rawId || '').trim();
    if (isSafeMediaId(id)) {
      protectedImportMediaIds.add(id);
      added.push(id);
    }
  }
  let released = false;
  return {
    addProtectedId(rawId) {
      const id = String(rawId || '').trim();
      if (isSafeMediaId(id) && !protectedImportMediaIds.has(id)) {
        protectedImportMediaIds.add(id);
        added.push(id);
      }
    },
    release() {
      if (released) return;
      released = true;
      importMediaPauseCount = Math.max(0, importMediaPauseCount - 1);
      for (const id of added) protectedImportMediaIds.delete(id);
      mediaGcEpoch += 1;
    }
  };
}

export function registerTransientMediaCollector(fn) {
  if (typeof fn !== 'function') return () => {};
  transientMediaCollectors.add(fn);
  return () => transientMediaCollectors.delete(fn);
}

function collectTransientMediaIds() {
  const ids = new Set(activeSavingMediaIds);
  for (const fn of transientMediaCollectors) {
    try {
      const refs = fn() || [];
      for (const r of refs) {
        if (isMediaRef(r)) {
          const id = extractMediaId(r);
          if (id) ids.add(id);
        }
      }
    } catch {}
  }
  return ids;
}

function touchCache(id, url, isObjectUrl = false, replace = false) {
  if (resolvedUrlCache.has(id)) {
    const existing = resolvedUrlCache.get(id);
    resolvedUrlCache.delete(id);
    if (replace && url) {
      if (existing?.isObjectUrl && existing.url !== url && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try { URL.revokeObjectURL(existing.url); } catch {}
      }
      resolvedUrlCache.set(id, { url, isObjectUrl });
      return url;
    }
    resolvedUrlCache.set(id, existing);
    if (isObjectUrl && url && url !== existing?.url && typeof URL !== 'undefined' && URL.revokeObjectURL) {
      try { URL.revokeObjectURL(url); } catch {}
    }
    return existing.url;
  }
  resolvedUrlCache.set(id, { url, isObjectUrl });
  if (resolvedUrlCache.size > MAX_URL_CACHE) {
    const oldestKey = resolvedUrlCache.keys().next().value;
    const oldest = resolvedUrlCache.get(oldestKey);
    resolvedUrlCache.delete(oldestKey);
    if (oldest?.isObjectUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
      try { URL.revokeObjectURL(oldest.url); } catch {}
    }
  }
  return url;
}

function parseDataUrl(dataUrl) {
  // v1.4.2 R-02：从只接受 image/* 放宽到 image|audio，否则 mp3 的 dataURL 直接判为非法
  const m = String(dataUrl || '').match(/^data:((?:image|audio)\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
  if (!m) return null;
  const mime = m[1].toLowerCase();
  const b64 = m[2].replace(/\s+/g, '');
  const ext = extFromMime(mime);
  return { mime, b64, ext };
}

function base64ToBlob(b64, mime) {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Blob 读取失败'));
    reader.readAsDataURL(blob);
  });
}

function genMediaId(ext = 'jpg') {
  const rawExt = String(ext || '').trim().toLowerCase();
  const safeExt = /^[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : 'jpg';
  return `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.${safeExt}`;
}

export async function saveMediaFromDataUrl(dataUrl) {
  if (isMediaRef(dataUrl)) return dataUrl;
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return String(dataUrl || '');
  const id = genMediaId(parsed.ext);
  activeSavingMediaIds.add(id);
  try {
    const fs = getCapFs();
    if (fs) {
      try {
        const res = await fs.writeFile({
          path: `${MEDIA_DIR}/${id}`,
          data: parsed.b64,
          directory: 'DATA',
          recursive: true
        });
        if (res?.uri && globalThis.window?.Capacitor?.convertFileSrc) {
          touchCache(id, globalThis.window.Capacitor.convertFileSrc(res.uri), false, true);
        }
        return MEDIA_PREFIX + id;
      } catch {}
    }
    if (isIdbAvailable() && typeof Blob !== 'undefined') {
      try {
        const blob = base64ToBlob(parsed.b64, parsed.mime);
        await dbPut(DB_STORES.MEDIA_BLOBS, id, blob);
        if (typeof URL !== 'undefined' && URL.createObjectURL) {
          touchCache(id, URL.createObjectURL(blob), true, true);
        }
        return MEDIA_PREFIX + id;
      } catch {}
    }
    return dataUrl;
  } finally {
    activeSavingMediaIds.delete(id);
  }
}

export async function saveMediaFromBytes(bytes, ext = 'jpg', mime = 'image/jpeg', preferredId = '', opts = null) {
  const safePref = (typeof preferredId === 'string' && isSafeMediaId(preferredId.trim())) ? preferredId.trim() : '';
  const id = safePref || genMediaId(ext);
  const throwOnError = Boolean(opts?.strict);
  let lastErr = null;
  activeSavingMediaIds.add(id);
  try {
    const fs = getCapFs();
    if (fs) {
      let nativeClean = true;
      try {
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        const b64 = btoa(bin);
        const res = await fs.writeFile({
          path: `${MEDIA_DIR}/${id}`,
          data: b64,
          directory: 'DATA',
          recursive: true
        });
        if (res?.uri && globalThis.window?.Capacitor?.convertFileSrc) {
          touchCache(id, globalThis.window.Capacitor.convertFileSrc(res.uri), false, true);
        }
        return MEDIA_PREFIX + id;
      } catch (err) {
        lastErr = err;
        // P2-02: 若原生写失败且同 ID 旧文件仍存在，先删旧原生文件再降级 IDB，防止重启后旧文件遮蔽新媒体
        try {
          if (fs.deleteFile) {
            await fs.deleteFile({ path: `${MEDIA_DIR}/${id}`, directory: 'DATA' });
          } else {
            nativeClean = false;
          }
        } catch (delErr) {
          const msg = String(delErr?.message || delErr || '');
          if (!/not\s*exist|enoent|no such file/i.test(msg)) {
            nativeClean = false;
          }
        }
      }
      if (!nativeClean) {
        if (throwOnError) throw (lastErr || new Error('原生媒体写入失败且旧文件无法清理'));
        return '';
      }
    }
    if (isIdbAvailable() && typeof Blob !== 'undefined') {
      try {
        const blob = new Blob([bytes], { type: mime });
        await dbPut(DB_STORES.MEDIA_BLOBS, id, blob);
        if (typeof URL !== 'undefined' && URL.createObjectURL) {
          touchCache(id, URL.createObjectURL(blob), true, true);
        }
        return MEDIA_PREFIX + id;
      } catch (err) {
        lastErr = err;
      }
    }
    if (throwOnError) throw (lastErr || new Error('媒体写入失败'));
    return '';
  } finally {
    activeSavingMediaIds.delete(id);
  }
}

export async function deleteMediaById(rawId) {
  const id = isSafeMediaId(String(rawId || '').trim()) ? String(rawId).trim() : '';
  if (!id) return;
  const cached = resolvedUrlCache.get(id);
  if (cached) {
    resolvedUrlCache.delete(id);
    if (cached.isObjectUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
      try { URL.revokeObjectURL(cached.url); } catch {}
    }
  }
  const fs = getCapFs();
  if (fs?.deleteFile) {
    await fs.deleteFile({ path: `${MEDIA_DIR}/${id}`, directory: 'DATA' }).catch(err => {
      if (!/not\s*exist|enoent|no such file/i.test(String(err?.message || err || ''))) throw err;
    });
  }
  if (isIdbAvailable()) {
    await dbDelete(DB_STORES.MEDIA_BLOBS, id);
  }
}

export function resolveMediaSrcSync(ref) {
  if (!isMediaRef(ref)) return String(ref || '');
  const id = extractMediaId(ref);
  const hit = resolvedUrlCache.get(id);
  return hit ? hit.url : '';
}

export async function resolveMediaSrc(ref) {
  if (!isMediaRef(ref)) return String(ref || '');
  const id = extractMediaId(ref);
  const hit = resolvedUrlCache.get(id);
  if (hit) return touchCache(id, hit.url, hit.isObjectUrl);
  if (pendingResolveMap.has(id)) return pendingResolveMap.get(id);

  const p = (async () => {
    const fs = getCapFs();
    if (fs?.getUri) {
      try {
        if (typeof fs.stat === 'function') {
          await fs.stat({ path: `${MEDIA_DIR}/${id}`, directory: 'DATA' });
        }
        const uriRes = await fs.getUri({ path: `${MEDIA_DIR}/${id}`, directory: 'DATA' });
        if (uriRes?.uri && globalThis.window?.Capacitor?.convertFileSrc) {
          return touchCache(id, globalThis.window.Capacitor.convertFileSrc(uriRes.uri), false);
        }
      } catch {}
    }
    if (isIdbAvailable()) {
      try {
        const blob = await dbGet(DB_STORES.MEDIA_BLOBS, id);
        if (blob instanceof Blob && typeof URL !== 'undefined' && URL.createObjectURL) {
          return touchCache(id, URL.createObjectURL(blob), true);
        }
      } catch {}
    }
    return '';
  })().finally(() => {
    pendingResolveMap.delete(id);
  });
  pendingResolveMap.set(id, p);
  return p;
}

export function isSafeImageRef(val) {
  const s = String(val || '').trim();
  if (!s) return false;
  if (isMediaRef(s)) return true;
  if (/^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(s)) return true;
  // Local resolved blob/capacitor URLs are allowed at render time, never external http(s)
  if (/^(?:blob:|capacitor:\/\/|http:\/\/localhost(?:[:/]|$)|https:\/\/localhost(?:[:/]|$))/i.test(s)) return true;
  return false;
}

function escapeCssUrl(url) {
  return String(url || '').replace(/["\\()\r\n]/g, ch => '\\' + ch.charCodeAt(0).toString(16) + ' ');
}

export function bindMediaSrcToImg(imgEl, ref) {
  if (!imgEl || !ref) return;
  const token = (mediaBindTokens.get(imgEl) || 0) + 1;
  mediaBindTokens.set(imgEl, token);
  if (!isMediaRef(ref)) {
    if (isSafeImageRef(ref)) imgEl.src = ref;
    return;
  }
  const syncUrl = resolveMediaSrcSync(ref);
  if (syncUrl) {
    imgEl.src = syncUrl;
    return;
  }
  resolveMediaSrc(ref).then(url => {
    if (url && imgEl.isConnected !== false && mediaBindTokens.get(imgEl) === token) imgEl.src = url;
  }).catch(() => {});
}

export function bindMediaBgToEl(el, ref) {
  if (!el) return;
  const token = (mediaBindTokens.get(el) || 0) + 1;
  mediaBindTokens.set(el, token);
  if (!ref) {
    el.style.backgroundImage = '';
    return;
  }
  if (!isMediaRef(ref)) {
    if (isSafeImageRef(ref)) {
      el.style.backgroundImage = `url("${escapeCssUrl(ref)}")`;
    } else {
      el.style.backgroundImage = '';
    }
    return;
  }
  const syncUrl = resolveMediaSrcSync(ref);
  if (syncUrl) {
    el.style.backgroundImage = `url("${escapeCssUrl(syncUrl)}")`;
    return;
  }
  resolveMediaSrc(ref).then(url => {
    if (url && el.isConnected !== false && mediaBindTokens.get(el) === token) {
      el.style.backgroundImage = `url("${escapeCssUrl(url)}")`;
    }
  }).catch(() => {});
}

export async function readMediaAsDataUrl(ref) {
  if (!ref) return '';
  if (!isMediaRef(ref)) return String(ref);
  const id = extractMediaId(ref);
  const ext = id.split('.').pop()?.toLowerCase() || 'jpg';
  const mime = mimeFromExt(ext);
  const fs = getCapFs();
  if (fs?.readFile) {
    try {
      const res = await fs.readFile({ path: `${MEDIA_DIR}/${id}`, directory: 'DATA' });
      if (res?.data) return `data:${mime};base64,${String(res.data).replace(/\s+/g, '')}`;
    } catch {}
  }
  if (isIdbAvailable()) {
    try {
      const blob = await dbGet(DB_STORES.MEDIA_BLOBS, id);
      if (blob instanceof Blob) return await blobToDataUrl(blob);
    } catch {}
  }
  return '';
}

export async function readMediaAsBytes(ref) {
  const dataUrl = await readMediaAsDataUrl(ref);
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return null;
  const bin = atob(parsed.b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { id: extractMediaId(ref) || genMediaId(parsed.ext), bytes, mime: parsed.mime, ext: parsed.ext };
}

// B03 / P2-01: 严格快照读取：真正不存在返回 null，底层 I/O / IDB 报错则上抛，避免误判为无需备份原图
export async function readMediaAsBytesStrict(ref) {
  if (!ref) return null;
  if (!isMediaRef(ref)) return await readMediaAsBytes(ref);
  const id = extractMediaId(ref);
  if (!id) return null;
  const ext = id.split('.').pop()?.toLowerCase() || 'jpg';
  const mime = mimeFromExt(ext);
  const fs = getCapFs();
  if (fs?.readFile) {
    try {
      const res = await fs.readFile({ path: `${MEDIA_DIR}/${id}`, directory: 'DATA' });
      if (res?.data) {
        const bin = atob(String(res.data).replace(/\s+/g, ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return { id, bytes, mime, ext };
      }
    } catch (err) {
      if (!/not\s*exist|enoent|no such file/i.test(String(err?.message || err || ''))) {
        throw err;
      }
    }
  }
  if (isIdbAvailable()) {
    const blob = await dbGet(DB_STORES.MEDIA_BLOBS, id);
    if (blob === undefined || blob === null) return null;
    if (blob instanceof Blob) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return { id, bytes, mime: blob.type || mime, ext: extFromMime(blob.type) || ext };
    }
    const dataUrl = await blobToDataUrl(blob);
    const parsed = parseDataUrl(dataUrl);
    if (!parsed) throw new Error(`媒体 ${id} 数据格式损坏`);
    const bin = atob(parsed.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { id, bytes, mime: parsed.mime, ext: parsed.ext };
  }
  return null;
}

export function getMediaReferenceSlots(stateSnapshot) {
  const slots = [];
  const addProfile = target => {
    if (!target || typeof target !== 'object') return;
    for (const key of ['avatarImage', 'refImage', 'wallpaper']) slots.push({ target, key });
  };
  addProfile(stateSnapshot?.settings);
  for (const sticker of (stateSnapshot?.stickers || [])) {
    if (sticker) slots.push({ target: sticker, key: 'dataUrl' });
  }
  for (const char of (stateSnapshot?.characters || [])) {
    addProfile(char);
    if (char?.emotionAvatars && typeof char.emotionAvatars === 'object') {
      for (const key of Object.keys(char.emotionAvatars)) slots.push({ target: char.emotionAvatars, key });
    }
  }
  const messages = [];
  const addMessages = list => {
    if (!Array.isArray(list)) return;
    for (const message of list) {
      if (message && typeof message === 'object') messages.push(message);
    }
  };
  addMessages(stateSnapshot?.messages);
  for (const char of (stateSnapshot?.characters || [])) {
    addMessages(char?.messages);
    for (const branch of (char?.branches || [])) addMessages(branch?.messages);
  }
  for (const group of (stateSnapshot?.groups || [])) addMessages(group?.messages);
  const media = [];
  for (const message of messages) {
    for (const key of ['image', 'stickerImg', 'voiceUrl']) {
      media.push({ target: message, key, at: Number(message.createdAt) || 0 });
    }
  }
  for (const moment of (stateSnapshot?.moments || [])) {
    if (moment) media.push({ target: moment, key: 'image', at: Number(moment.createdAt || moment.at) || 0 });
  }
  media.sort((a, b) => b.at - a.at);
  for (const { target, key } of media) slots.push({ target, key });
  return slots;
}

export function collectReferencedMediaIds(stateSnapshot) {
  const ids = new Set();
  if (!stateSnapshot || typeof stateSnapshot !== 'object') return ids;
  // Deep scan: any string that looks like a media ref counts as "in use". Whitelisting beats
  // enumerating fields — a missed field here means the GC deletes a user's photos.
  const stack = [stateSnapshot];
  const seen = new Set();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const values = Array.isArray(node) ? node : Object.values(node);
    for (const val of values) {
      if (typeof val === 'string') {
        if (isMediaRef(val)) ids.add(extractMediaId(val));
      } else if (val && typeof val === 'object') {
        stack.push(val);
      }
    }
  }
  return ids;
}

export async function gcUnusedMedia(stateSnapshot, opts = null) {
  try {
    // Safety belt: never GC when the in-memory state is not a real library (e.g. boot fell back to
    // the default single character because storage failed). That used to wipe every stored photo.
    if (importMediaPauseCount > 0) return;
    if (!stateSnapshot || !Array.isArray(stateSnapshot.characters) || !stateSnapshot.characters.length) return;
    const startGcEpoch = mediaGcEpoch;
    const initialKeep = collectReferencedMediaIds(stateSnapshot);
    // Empty references are collectible only after the caller proves this exact state was committed.
    if (!initialKeep.size && opts?.trustedCommitted !== true) return;
    const isProtectedId = id => (
      initialKeep.has(id) ||
      protectedImportMediaIds.has(id) ||
      collectTransientMediaIds().has(id)
    );
    const fs = getCapFs();
    if (fs?.readdir) {
      try {
        const dir = await fs.readdir({ path: MEDIA_DIR, directory: 'DATA' });
        for (const f of (dir?.files || [])) {
          if (importMediaPauseCount > 0 || mediaGcEpoch !== startGcEpoch) return;
          const name = typeof f === 'string' ? f : f?.name;
          if (name && !isProtectedId(name)) {
            await fs.deleteFile({ path: `${MEDIA_DIR}/${name}`, directory: 'DATA' }).catch(() => {});
          }
        }
      } catch {}
    }
    if (isIdbAvailable()) {
      const allKeys = await dbGetAllKeys(DB_STORES.MEDIA_BLOBS);
      for (const k of allKeys) {
        if (importMediaPauseCount > 0 || mediaGcEpoch !== startGcEpoch) return;
        if (typeof k === 'string' && !isProtectedId(k)) {
          await dbDelete(DB_STORES.MEDIA_BLOBS, k).catch(() => {});
        }
      }
    }
  } catch {}
}

// v1.5.0 P0-2：全量重置 / 忘密清空时必须连同 Capacitor 沙盒目录 DATA/roomi_media 一起抹除，
// 否则 gcUnusedMedia 因空库守卫跳过，私密照片与语音 MP3 会永久滞留在设备存储里。
export async function purgeAllMediaFiles() {
  for (const entry of resolvedUrlCache.values()) {
    if (entry?.isObjectUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
      try { URL.revokeObjectURL(entry.url); } catch {}
    }
  }
  resolvedUrlCache.clear();
  pendingResolveMap.clear();

  let firstErr = null;
  const fs = getCapFs();
  if (fs) {
    let removedDir = false;
    if (typeof fs.rmdir === 'function') {
      try {
        await fs.rmdir({ path: MEDIA_DIR, directory: 'DATA', recursive: true });
        removedDir = true;
      } catch (err) {
        if (/not exist|enoent|not found/i.test(String(err?.message || err))) removedDir = true;
      }
    }
    if (!removedDir && typeof fs.readdir === 'function' && typeof fs.deleteFile === 'function') {
      try {
        const dir = await fs.readdir({ path: MEDIA_DIR, directory: 'DATA' });
        for (const f of (dir?.files || [])) {
          const name = typeof f === 'string' ? f : f?.name;
          if (name) {
            await fs.deleteFile({ path: `${MEDIA_DIR}/${name}`, directory: 'DATA' });
          }
        }
      } catch (err) {
        if (!/not exist|enoent|not found/i.test(String(err?.message || err))) {
          firstErr = firstErr || err;
        }
      }
    }
  }

  if (isIdbAvailable()) {
    try {
      await dbClearStore(DB_STORES.MEDIA_BLOBS);
    } catch (err) {
      firstErr = firstErr || err;
    }
  }
  if (firstErr) throw firstErr;
}

export async function extractAllInlineDataUrlsToMedia(stateObj, opts = null) {
  if (!stateObj || typeof stateObj !== 'object') return stateObj;
  const convert = async (val, prefix = 'data:image/') => {
    if (typeof val !== 'string' || !val.startsWith(prefix)) return val;
    const ref = await saveMediaFromDataUrl(val);
    if (isMediaRef(ref)) opts?.onCreated?.(extractMediaId(ref));
    return ref;
  };
  const convertAudio = val => convert(val, 'data:audio/');

  if (stateObj.settings) {
    stateObj.settings.avatarImage = await convert(stateObj.settings.avatarImage);
    stateObj.settings.refImage = await convert(stateObj.settings.refImage);
    stateObj.settings.wallpaper = await convert(stateObj.settings.wallpaper);
  }
  for (const s of (stateObj.stickers || [])) {
    if (s && s.dataUrl) s.dataUrl = await convert(s.dataUrl);
  }
  const convertMsgs = async list => {
    if (!Array.isArray(list)) return;
    for (const m of list) {
      if (!m) continue;
      if (m.image) m.image = await convert(m.image);
      if (m.stickerImg) m.stickerImg = await convert(m.stickerImg);
      if (m.voiceUrl) m.voiceUrl = await convertAudio(m.voiceUrl);
    }
  };
  await convertMsgs(stateObj.messages);
  for (const c of (stateObj.characters || [])) {
    if (!c) continue;
    c.avatarImage = await convert(c.avatarImage);
    c.refImage = await convert(c.refImage);
    c.wallpaper = await convert(c.wallpaper);
    if (c.emotionAvatars && typeof c.emotionAvatars === 'object') {
      for (const k of Object.keys(c.emotionAvatars)) {
        c.emotionAvatars[k] = await convert(c.emotionAvatars[k]);
      }
    }
    await convertMsgs(c.messages);
    for (const b of (c.branches || [])) await convertMsgs(b?.messages);
  }
  for (const g of (stateObj.groups || [])) {
    await convertMsgs(g?.messages);
  }
  for (const mom of (stateObj.moments || [])) {
    if (mom && mom.image) mom.image = await convert(mom.image);
  }
  return stateObj;
}
