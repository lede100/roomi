import { flushActiveCharToList } from './state.js';
import { todayKey } from './utils.js';
import { pruneDailyLogs } from './workspace.js';
import {
  isMediaRef,
  isSafeMediaId,
  extractMediaId,
  readMediaAsBytesStrict,
  saveMediaFromBytes,
  mimeFromExt
} from './media-store.js';

export const APP_VERSION = '2.0.3';
// 1 = 不含语音条；2 = 收录 voiceUrl；3 = 全媒体加密；4 = 加入 workspace Markdown 文档。
export const BACKUP_FORMAT_VERSION = 4;
const PBKDF2_ITERATIONS = 120000;
const encryptedArchiveRefMap = new WeakMap();
const MAX_ZIP_ENTRIES = 2500;
const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_JSON_BYTES = 48 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 180 * 1024 * 1024;
export const MAX_BACKUP_FILE_BYTES = 80 * 1024 * 1024;
// archive.enc 是整份 inner ZIP 的 AES-GCM 聚合密文，不是普通单媒体。
// 只允许受控外层 ZIP 使用此独立额度；内层仍执行 32/48/180 MiB 等完整预算。
export const MAX_ENCRYPTED_ENVELOPE_BYTES = MAX_BACKUP_FILE_BYTES;

const ZIP_INFLATE_INPUT_CHUNK = 16 * 1024;
let zipCrcTable = null;

function zipIntegrityError(message) {
  return new Error(`ZIP 完整性校验失败：${message}`);
}

function assertZipRange(bytes, offset, length, label = '条目') {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > bytes.length) {
    throw zipIntegrityError(`${label}越界或被截断`);
  }
}

function readZipUint64(dv, offset) {
  const value = dv.getUint32(offset, true) + dv.getUint32(offset + 4, true) * 4294967296;
  if (!Number.isSafeInteger(value)) throw zipIntegrityError('ZIP64 数值超出安全范围');
  return value;
}

function findZipDirectory(bytes, dv) {
  assertZipRange(bytes, 0, 22, 'EOCD');
  const minEocd = Math.max(0, bytes.length - 22 - 65535);
  let eocd = -1;
  for (let p = bytes.length - 22; p >= minEocd; p--) {
    if (dv.getUint32(p, true) === 0x06054b50 && p + 22 + dv.getUint16(p + 20, true) === bytes.length) {
      eocd = p;
      break;
    }
  }
  if (eocd < 0) throw zipIntegrityError('缺少有效的中央目录结束记录');

  let count = dv.getUint16(eocd + 10, true);
  let centralSize = dv.getUint32(eocd + 12, true);
  let centralOffset = dv.getUint32(eocd + 16, true);
  const needsZip64 = count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff ||
    dv.getUint16(eocd + 8, true) === 0xffff;
  if (needsZip64) {
    const locator = eocd - 20;
    assertZipRange(bytes, locator, 20, 'ZIP64 locator');
    if (dv.getUint32(locator, true) !== 0x07064b50) throw zipIntegrityError('缺少 ZIP64 locator');
    const zip64Offset = readZipUint64(dv, locator + 8);
    assertZipRange(bytes, zip64Offset, 56, 'ZIP64 EOCD');
    if (dv.getUint32(zip64Offset, true) !== 0x06064b50) throw zipIntegrityError('ZIP64 EOCD 签名错误');
    if (dv.getUint32(zip64Offset + 16, true) !== 0 || dv.getUint32(zip64Offset + 20, true) !== 0) {
      throw zipIntegrityError('不支持多磁盘 ZIP');
    }
    count = readZipUint64(dv, zip64Offset + 32);
    centralSize = readZipUint64(dv, zip64Offset + 40);
    centralOffset = readZipUint64(dv, zip64Offset + 48);
  } else if (dv.getUint16(eocd + 4, true) !== 0 || dv.getUint16(eocd + 6, true) !== 0 ||
    dv.getUint16(eocd + 8, true) !== count) {
    throw zipIntegrityError('不支持多磁盘或条目计数不一致的 ZIP');
  }
  assertZipRange(bytes, centralOffset, centralSize, '中央目录');
  if (centralOffset + centralSize > eocd) throw zipIntegrityError('中央目录位置无效');
  return { count, centralSize, centralOffset };
}

function readZip64Extra(dv, start, end, requests) {
  const values = [];
  for (let p = start; p + 4 <= end;) {
    const id = dv.getUint16(p, true);
    const size = dv.getUint16(p + 2, true);
    const dataStart = p + 4;
    const dataEnd = dataStart + size;
    if (dataEnd > end) throw zipIntegrityError('extra field 被截断');
    if (id === 0x0001) {
      let q = dataStart;
      for (const needed of requests) {
        if (!needed) continue;
        if (q + 8 > dataEnd) throw zipIntegrityError('ZIP64 extra field 不完整');
        values.push(readZipUint64(dv, q));
        q += 8;
      }
      return values;
    }
    p = dataEnd;
  }
  if (requests.some(Boolean)) throw zipIntegrityError('缺少 ZIP64 大小或偏移');
  return values;
}

function parseZipEntries(bytes, dv, directory, maxEntries) {
  if (directory.count > maxEntries) throw new Error(`备份包内文件数量超过上限（${maxEntries}）`);
  const entries = [];
  let p = directory.centralOffset;
  const centralEnd = directory.centralOffset + directory.centralSize;
  const names = new Set();
  for (let index = 0; index < directory.count; index++) {
    if (p + 46 > centralEnd) throw zipIntegrityError('中央目录条目被截断');
    if (dv.getUint32(p, true) !== 0x02014b50) throw zipIntegrityError('中央目录条目签名错误');
    const flags = dv.getUint16(p + 8, true);
    const compression = dv.getUint16(p + 10, true);
    const crc = dv.getUint32(p + 16, true);
    let compressedSize = dv.getUint32(p + 20, true);
    let originalSize = dv.getUint32(p + 24, true);
    const nameLength = dv.getUint16(p + 28, true);
    const extraLength = dv.getUint16(p + 30, true);
    const commentLength = dv.getUint16(p + 32, true);
    let localOffset = dv.getUint32(p + 42, true);
    const next = p + 46 + nameLength + extraLength + commentLength;
    if (next > centralEnd) throw zipIntegrityError('中央目录条目长度无效');
    const nameBytes = bytes.subarray(p + 46, p + 46 + nameLength);
    const fflate = globalThis.window.fflate;
    const name = typeof fflate.strFromU8 === 'function'
      ? fflate.strFromU8(nameBytes, !(flags & 0x800))
      : new TextDecoder().decode(nameBytes);
    if (names.has(name)) throw zipIntegrityError(`存在重复条目「${name}」`);
    names.add(name);
    const extraStart = p + 46 + nameLength;
    const extraEnd = extraStart + extraLength;
    const zip64Requests = [originalSize === 0xffffffff, compressedSize === 0xffffffff, localOffset === 0xffffffff];
    if (zip64Requests.some(Boolean)) {
      const values = readZip64Extra(dv, extraStart, extraEnd, zip64Requests);
      let valueIndex = 0;
      if (zip64Requests[0]) originalSize = values[valueIndex++];
      if (zip64Requests[1]) compressedSize = values[valueIndex++];
      if (zip64Requests[2]) localOffset = values[valueIndex++];
    }
    entries.push({ name, nameBytes, flags, compression, crc, compressedSize, originalSize, localOffset });
    p = next;
  }
  if (p !== centralEnd) throw zipIntegrityError('中央目录大小与条目记录不一致');
  return entries;
}

function getZipEntryData(bytes, dv, entry, centralOffset) {
  const p = entry.localOffset;
  assertZipRange(bytes, p, 30, `条目「${entry.name}」的本地头`);
  if (dv.getUint32(p, true) !== 0x04034b50) throw zipIntegrityError(`条目「${entry.name}」本地头签名错误`);
  const localFlags = dv.getUint16(p + 6, true);
  if ((entry.flags & 1) || (localFlags & 1)) throw zipIntegrityError('不支持 ZIP 传统加密条目');
  if (dv.getUint16(p + 8, true) !== entry.compression) throw zipIntegrityError(`条目「${entry.name}」压缩方式声明不一致`);
  const nameLength = dv.getUint16(p + 26, true);
  const extraLength = dv.getUint16(p + 28, true);
  const dataStart = p + 30 + nameLength + extraLength;
  assertZipRange(bytes, p + 30, nameLength + extraLength, `条目「${entry.name}」本地头`);
  const localName = bytes.subarray(p + 30, p + 30 + nameLength);
  if (localName.length !== entry.nameBytes.length || localName.some((b, i) => b !== entry.nameBytes[i])) {
    throw zipIntegrityError(`条目「${entry.name}」本地名与中央目录不一致`);
  }
  let localCompressed = dv.getUint32(p + 18, true);
  let localOriginal = dv.getUint32(p + 22, true);
  if (localCompressed === 0xffffffff || localOriginal === 0xffffffff) {
    const values = readZip64Extra(dv, p + 30 + nameLength, dataStart,
      [localOriginal === 0xffffffff, localCompressed === 0xffffffff]);
    let valueIndex = 0;
    if (localOriginal === 0xffffffff) localOriginal = values[valueIndex++];
    if (localCompressed === 0xffffffff) localCompressed = values[valueIndex++];
  }
  const hasDescriptor = Boolean(entry.flags & 8);
  if ((!hasDescriptor || localOriginal !== 0) && localOriginal !== entry.originalSize) {
    throw zipIntegrityError(`条目「${entry.name}」本地与中央目录原始大小声明不一致`);
  }
  if ((!hasDescriptor || localCompressed !== 0) && localCompressed !== entry.compressedSize) {
    throw zipIntegrityError(`条目「${entry.name}」本地与中央目录压缩大小声明不一致`);
  }
  if (!hasDescriptor && dv.getUint32(p + 14, true) !== entry.crc) {
    throw zipIntegrityError(`条目「${entry.name}」CRC 声明不一致`);
  }
  assertZipRange(bytes, dataStart, entry.compressedSize, `条目「${entry.name}」数据`);
  if (dataStart + entry.compressedSize > centralOffset) throw zipIntegrityError(`条目「${entry.name}」数据与中央目录重叠`);
  return { dataStart, data: bytes.subarray(dataStart, dataStart + entry.compressedSize) };
}

function updateZipCrc(state, bytes) {
  if (!zipCrcTable) {
    zipCrcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      zipCrcTable[n] = c >>> 0;
    }
  }
  let crc = state;
  for (let i = 0; i < bytes.length; i++) crc = zipCrcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return crc >>> 0;
}

function processZipWithBudget(zipBytes, limits, collectEntries) {
  if (!hasZipSupport()) {
    throw new Error('当前环境未加载 ZIP 解压库（fflate），请使用 .json 备份文件或更新完整安装包');
  }
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const maxEntries = Number(limits.maxEntries) || MAX_ZIP_ENTRIES;
  const maxEntryBytes = Number(limits.maxEntryBytes) || MAX_ZIP_ENTRY_BYTES;
  const maxJsonBytes = Number(limits.maxJsonBytes) || MAX_ZIP_JSON_BYTES;
  const maxTotalBytes = Number(limits.maxTotalBytes) || MAX_ZIP_TOTAL_BYTES;
  const requestedEnvelopeBytes = Number(limits.maxEncryptedEnvelopeBytes);
  const maxEnvelopeBytes = Number.isFinite(requestedEnvelopeBytes) && requestedEnvelopeBytes > 0
    ? Math.min(requestedEnvelopeBytes, MAX_ENCRYPTED_ENVELOPE_BYTES)
    : MAX_ENCRYPTED_ENVELOPE_BYTES;
  const allowEncryptedEnvelope = limits.allowEncryptedEnvelope === true;
  const entryLimitFor = name => {
    const lower = String(name || '').toLowerCase();
    if (allowEncryptedEnvelope && lower === 'archive.enc') return maxEnvelopeBytes;
    return lower.endsWith('.json') ? Math.max(maxEntryBytes, maxJsonBytes) : maxEntryBytes;
  };
  const directory = findZipDirectory(bytes, dv);
  const parsedEntries = parseZipEntries(bytes, dv, directory, maxEntries);
  let declaredTotal = 0;
  for (const entry of parsedEntries) {
    const entryLimit = entryLimitFor(entry.name);
    if (entry.originalSize > entryLimit) {
      throw new Error(`备份包内单文件超过解压上限（${Math.round(entryLimit / (1024 * 1024))} MB）`);
    }
    declaredTotal += entry.originalSize;
    if (declaredTotal > maxTotalBytes) {
      throw new Error(`备份包解压总大小超过安全上限（${Math.round(maxTotalBytes / (1024 * 1024))} MB）`);
    }
  }

  const outputEntries = {};
  let actualTotal = 0;
  for (const entry of parsedEntries) {
    const { data } = getZipEntryData(bytes, dv, entry, directory.centralOffset);
    if (entry.compression !== 0 && entry.compression !== 8) {
      throw zipIntegrityError(`条目「${entry.name}」使用不支持的压缩方式 ${entry.compression}`);
    }
    const entryLimit = entryLimitFor(entry.name);
    const chunks = [];
    let actualSize = 0;
    let crcState = 0xffffffff;
    const onOutput = chunk => {
      const len = chunk?.byteLength || 0;
      if (!len) return;
      actualSize += len;
      actualTotal += len;
      // 声明值只是完整性强约束，绝不用于预分配输出；真实块一超过它立即 fail closed。
      if (actualSize > entry.originalSize) throw zipIntegrityError(`条目「${entry.name}」实际输出超过声明大小`);
      if (actualSize > entryLimit) throw new Error(`备份包内文件「${entry.name}」实际大小超过上限`);
      if (actualTotal > maxTotalBytes) throw new Error('备份包实际解压总大小超过安全上限');
      crcState = updateZipCrc(crcState, chunk);
      if (collectEntries && entry.compression === 8) chunks.push(new Uint8Array(chunk));
    };
    if (entry.compression === 0) {
      onOutput(data);
    } else {
      const Inflate = globalThis.window.fflate.Inflate;
      if (typeof Inflate !== 'function') throw new Error('当前 fflate 缺少有界 Inflate 解压能力');
      const inflater = new Inflate(onOutput);
      // fflate 同步 API 在每个输入块结束时才回调；16KiB 输入限制单次扩展的回调粒度，
      // 但这不是硬 CPU/墙钟截止时间，单个压缩块仍可能消耗较多 CPU 或临时内存。
      if (!data.length) {
        inflater.push(new Uint8Array(0), true);
      } else {
        for (let offset = 0; offset < data.length; offset += ZIP_INFLATE_INPUT_CHUNK) {
          const end = Math.min(offset + ZIP_INFLATE_INPUT_CHUNK, data.length);
          inflater.push(data.subarray(offset, end), end === data.length);
        }
      }
      // 当前 fflate Inflate 的 s.f 表示已读到 DEFLATE final block；防止只凑齐长度/CRC 的截断流。
      if (!inflater.s?.f) throw zipIntegrityError(`条目「${entry.name}」压缩流未正常结束`);
    }
    if (actualSize !== entry.originalSize) throw zipIntegrityError(`条目「${entry.name}」声明大小与实际输出不一致`);
    if (((crcState ^ 0xffffffff) >>> 0) !== entry.crc) throw zipIntegrityError(`条目「${entry.name}」CRC 不匹配`);
    if (collectEntries) {
      let output;
      if (entry.compression === 0) {
        output = new Uint8Array(data);
      } else {
        output = new Uint8Array(actualSize);
        let offset = 0;
        for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length; }
      }
      Object.defineProperty(outputEntries, entry.name, { value: output, enumerable: true, configurable: true, writable: true });
    }
  }
  return collectEntries ? outputEntries : { entryCount: parsedEntries.length, totalBytes: actualTotal };
}

export function unzipWithBudget(zipBytes, limits = {}) {
  return processZipWithBudget(zipBytes, limits, true);
}

// DOCX 等只需预检的调用方不保留所有展开条目，但仍执行相同声明、实际输出与 CRC 校验。
export function validateZipWithBudget(zipBytes, limits = {}) {
  return processZipWithBudget(zipBytes, limits, false);
}

async function sha256Base64(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('当前环境不支持本地摘要校验（Web Crypto）');
  const buf = await subtle.digest('SHA-256', bytes);
  return bytesToBase64(new Uint8Array(buf));
}
const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const AUTO_BACKUP_MSG_THRESHOLD = 50;
// First-ever auto backup waits for a little history instead of firing on the very first message
const AUTO_BACKUP_FIRST_MIN_MSGS = 20;
// Never run silent auto backup more often than this, even if called on every send/foreground
const AUTO_BACKUP_MIN_GAP_MS = 30 * 60 * 1000;
// Hard cap on media bytes packed into one auto backup. Measured peak RSS is roughly 2.2× the
// media volume (bytes + zip buffer), so 40MB keeps the spike near 90MB instead of unbounded.
const AUTO_BACKUP_MEDIA_BUDGET = 40 * 1024 * 1024;
const AUTO_BACKUP_ZIP_LEVEL = 1;
let autoBackupInFlight = false;
let autoBackupRetryBlockUntil = 0;

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(String(b64 || '').trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveAesKey(passphrase, saltBytes, iterations = PBKDF2_ITERATIONS) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('当前环境不支持本地加密接口（Web Crypto）');
  const enc = new TextEncoder();
  const baseKey = await subtle.importKey(
    'raw',
    enc.encode(String(passphrase)),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: Math.max(10000, Math.min(1000000, Number(iterations) || PBKDF2_ITERATIONS)),
      hash: 'SHA-256'
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptBackupPayload(plainObj, passphrase) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('当前环境不支持本地加密接口（Web Crypto）');
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS);
  const encoded = new TextEncoder().encode(JSON.stringify(plainObj));
  const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  return {
    _type: 'roomi_encrypted_backup',
    version: 1,
    alg: 'AES-GCM-256',
    iter: PBKDF2_ITERATIONS,
    exportedAt: Date.now(),
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    cipher: bytesToBase64(new Uint8Array(cipherBuf))
  };
}

export async function decryptBackupPayload(encObj, passphrase) {
  if (!encObj || encObj._type !== 'roomi_encrypted_backup' || !encObj.salt || !encObj.iv || !encObj.cipher) {
    throw new Error('加密备份文件格式不完整');
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('当前环境不支持本地解密接口（Web Crypto）');
  const bundleCtx = encryptedArchiveRefMap.get(encObj) || null;
  try {
    const salt = base64ToBytes(encObj.salt);
    const iv = base64ToBytes(encObj.iv);
    const cipher = base64ToBytes(encObj.cipher);
    const fileIter = Number(encObj.iter) || PBKDF2_ITERATIONS;
    const key = await deriveAesKey(passphrase, salt, fileIter);
    const plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    const decoded = JSON.parse(new TextDecoder().decode(plainBuf));
    if (decoded && decoded._type === 'roomi_encrypted_zip_manifest') {
      if (!bundleCtx?.bundleBytes || !decoded.bundleIv || !decoded.bundleSha256) {
        throw new Error('加密媒体档案不完整');
      }
      if (!hasZipSupport()) {
        throw new Error('当前环境未加载 ZIP 解压库（fflate）');
      }
      const actualHash = await sha256Base64(bundleCtx.bundleBytes);
      if (actualHash !== decoded.bundleSha256) {
        throw new Error('加密备份完整性校验未通过');
      }
      const bundleIv = base64ToBytes(decoded.bundleIv);
      const innerZipBuf = await subtle.decrypt({ name: 'AES-GCM', iv: bundleIv }, key, bundleCtx.bundleBytes);
      let innerEntries;
      try {
        innerEntries = unzipWithBudget(new Uint8Array(innerZipBuf));
      } catch (zipErr) {
        zipErr.isBudgetError = true;
        throw zipErr;
      }
      const innerData = innerEntries['data.json'];
      if (!innerData) throw new Error('ZIP 备份包中缺少 data.json');
      const stateObj = JSON.parse(new TextDecoder().decode(innerData));
      for (const [entryName, bytes] of Object.entries(innerEntries)) {
        if (entryName.startsWith('media/') && bytes?.length) {
          const id = entryName.slice('media/'.length).trim();
          if (isSafeMediaId(id)) bundleCtx.result.mediaEntries.push({ id, bytes });
          else bundleCtx.result.skippedMediaCount += 1;
        }
      }
      encryptedArchiveRefMap.delete(encObj);
      return stateObj;
    }
    return decoded;
  } catch (err) {
    if (err?.isBudgetError) throw err;
    throw new Error('口令不正确或备份文件已损坏');
  }
}

export function isEncryptedBackup(obj) {
  return Boolean(obj && typeof obj === 'object' && obj._type === 'roomi_encrypted_backup' && obj.cipher);
}

export function countTotalMessages(data) {
  const chars = Array.isArray(data?.characters) ? data.characters : [];
  if (chars.length) {
    return chars.reduce((sum, c) => sum + (Array.isArray(c?.messages) ? c.messages.length : 0), 0);
  }
  return Array.isArray(data?.messages) ? data.messages.length : 0;
}

export function summarizeBackupData(data) {
  const chars = Array.isArray(data?.characters) ? data.characters : [];
  let msgCount = 0;
  let imgCount = 0;
  let memCount = 0;
  let widgetCount = 0;
  if (chars.length) {
    for (const c of chars) {
      const msgs = Array.isArray(c?.messages) ? c.messages : [];
      msgCount += msgs.length;
      imgCount += msgs.filter(m => m && m.image).length;
      memCount += typeof c?.memoryMd === 'string'
        ? c.memoryMd.split(/\r?\n/).filter(line => line.trim() && !/^\s*#/.test(line)).length
        : (Array.isArray(c?.memories) ? c.memories.length : 0);
      widgetCount += Array.isArray(c?.widgets) ? c.widgets.length : 0;
    }
  } else {
    const msgs = Array.isArray(data?.messages) ? data.messages : [];
    msgCount = msgs.length;
    imgCount = msgs.filter(m => m && m.image).length;
    memCount = Array.isArray(data?.memories) ? data.memories.length : 0;
    widgetCount = Array.isArray(data?.widgets) ? data.widgets.length : 0;
  }
  const hasApiKey = Boolean(
    String(data?.settings?.apiKey || '').trim() ||
    String(data?.settings?.utilityApiKey || '').trim() ||
    String(data?.settings?.ttsApiKey || '').trim() ||
    Object.values(data?.settings?.providerProfiles || {}).some(p => String(p?.apiKey || '').trim()) ||
    chars.some(c => String(c?.modelOverride?.apiKey || '').trim())
  );
  const hasImgApiKey = Boolean(
    String(data?.settings?.imgApiKey || '').trim() ||
    String(data?.settings?.msImgApiKey || '').trim() ||
    String(data?.settings?.openaiImgApiKey || '').trim()
  );
  const charCount = chars.length || 1;
  return { charCount, msgCount, imgCount, memCount, widgetCount, hasApiKey, hasImgApiKey };
}

// Budget-aware ordering: profile assets first, then chat photos newest → oldest, so a 40MB cap
// drops the oldest pictures instead of the ones the user just sent.
function collectMediaRefsByPriority(copy) {
  const ordered = [];
  const seen = new Set();
  const push = ref => {
    if (!isMediaRef(ref) || seen.has(ref)) return;
    seen.add(ref);
    ordered.push(ref);
  };
  push(copy?.settings?.avatarImage);
  push(copy?.settings?.refImage);
  push(copy?.settings?.wallpaper);
  for (const s of (copy?.stickers || [])) push(s?.dataUrl);
  for (const c of (copy?.characters || [])) {
    push(c?.avatarImage);
    push(c?.refImage);
    push(c?.wallpaper);
    if (c?.emotionAvatars && typeof c.emotionAvatars === 'object') Object.values(c.emotionAvatars).forEach(push);
  }

  const items = [];
  const addList = list => {
    // 脏群聊/分支不能因普通对象不可迭代而拖垮整库文字备份；导入边界会明确拒绝，
    // 这里仍对旧库或外部调用保持 fail-safe。
    if (!Array.isArray(list)) return;
    for (const m of list) {
      if (!m) continue;
      const at = Number(m.createdAt) || 0;
      if (isMediaRef(m.image)) items.push({ ref: m.image, at });
      if (isMediaRef(m.stickerImg)) items.push({ ref: m.stickerImg, at });
      // v1.4.2 R-02：语音条之前完全没进打包列表，备份里当然没有 mp3
      if (isMediaRef(m.voiceUrl)) items.push({ ref: m.voiceUrl, at });
    }
  };
  for (const c of (copy?.characters || [])) {
    addList(c?.messages);
    for (const b of (c?.branches || [])) addList(b?.messages);
  }
  for (const g of (copy?.groups || [])) addList(g?.messages);
  for (const mo of (copy?.moments || [])) {
    if (mo && isMediaRef(mo.image)) items.push({ ref: mo.image, at: Number(mo.createdAt || mo.at) || 0 });
  }
  items.sort((a, b) => b.at - a.at);
  for (const it of items) push(it.ref);
  return ordered;
}

async function inlineMediaRefsForJsonFallback(obj, skippedMediaIds = new Set()) {
  if (!obj) return obj;
  if (typeof obj === 'string') {
    if (isMediaRef(obj)) {
      // null 才代表媒体确实不存在；IDB / 文件系统异常由 strict reader 上抛，整份备份必须中止。
      const item = await readMediaAsBytesStrict(obj);
      if (item?.bytes?.length) return `data:${item.mime || mimeFromExt(item.ext)};base64,${bytesToBase64(item.bytes)}`;
      skippedMediaIds.add(extractMediaId(obj) || obj.slice(6));
      return obj;
    }
    return obj;
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      obj[i] = await inlineMediaRefsForJsonFallback(obj[i], skippedMediaIds);
    }
    return obj;
  }
  if (typeof obj === 'object') {
    for (const k of Object.keys(obj)) {
      obj[k] = await inlineMediaRefsForJsonFallback(obj[k], skippedMediaIds);
    }
  }
  return obj;
}

const NON_SECRET_KEY_SETTINGS = new Set([
  'imgReuseChatKey',
  'backupIncludeKeys'
]);

function scrubKeysFromCopy(copy) {
  if (copy.settings) {
    copy.settings.apiKey = '';
    copy.settings.utilityApiKey = '';
    copy.settings.ttsApiKey = '';
    if (copy.settings.providerProfiles && typeof copy.settings.providerProfiles === 'object') {
      for (const slot of Object.keys(copy.settings.providerProfiles)) {
        if (copy.settings.providerProfiles[slot] && typeof copy.settings.providerProfiles[slot] === 'object') {
          copy.settings.providerProfiles[slot].apiKey = '';
        }
      }
    }
    copy.settings.imgApiKey = '';
    copy.settings.msImgApiKey = '';
    copy.settings.openaiImgApiKey = '';
    copy.settings.privacyPin = '';
    copy.settings.privacyLock = false;
    // 防未来新增密钥字段再次漏洗：通配清空 settings 下所有字符串类型的 key/token/pin/secret 字段
    for (const k of Object.keys(copy.settings)) {
      if (NON_SECRET_KEY_SETTINGS.has(k)) continue;
      if (/(?:key|token|pin|secret|password)/i.test(k) && typeof copy.settings[k] === 'string') {
        copy.settings[k] = '';
      }
    }
  }
  if (Array.isArray(copy.characters)) {
    for (const c of copy.characters) {
      if (c?.modelOverride && typeof c.modelOverride === 'object') {
        c.modelOverride.apiKey = '';
      }
    }
  }
}

export function hasZipSupport() {
  return Boolean(globalThis.window?.fflate?.zipSync && globalThis.window?.fflate?.unzipSync);
}

function cloneStateSnapshot(stateSnapshot) {
  try {
    if (typeof globalThis.structuredClone === 'function') return globalThis.structuredClone(stateSnapshot);
  } catch {}
  return JSON.parse(JSON.stringify(stateSnapshot));
}

function zipFilesFromMap(files, level, useAsync) {
  const fflate = globalThis.window.fflate;
  if (!useAsync || typeof fflate.zip !== 'function') {
    return Promise.resolve(fflate.zipSync(files, { level }));
  }
  // Async zip keeps the WebView main thread mostly free, avoiding ANR/watchdog kills on big backups
  return new Promise((resolve, reject) => {
    let done = false;
    try {
      fflate.zip(files, { level }, (err, data) => {
        done = true;
        if (err) reject(err);
        else resolve(data);
      });
    } catch (err) {
      if (!done) reject(err);
    }
  });
}

function addWorkspaceFiles(files, copy, compact) {
  const enc = new TextEncoder();
  const put = (path, value) => {
    const bytes = enc.encode(typeof value === 'string' ? value : '');
    if (bytes.length > MAX_ZIP_ENTRY_BYTES) throw new Error('工作区文档超过备份单文件上限');
    files[path] = [bytes, { level: compact ? AUTO_BACKUP_ZIP_LEVEL : 6 }];
  };
  put('workspace/USER.md', copy.settings?.userMd);
  const used = new Set();
  for (const char of (Array.isArray(copy.characters) ? copy.characters : [])) {
    if (!char || typeof char !== 'object') continue;
    // 仅保留字母、数字、连字符与下划线；拒绝分隔符、点路径、盘符与 Windows 设备名。
    let base = String(char.name || '角色').normalize('NFKC')
      .replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 64) || '角色';
    if (/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(base)) base = `角色_${base}`;
    let folder = base;
    let suffix = 2;
    while (used.has(folder.toLowerCase())) folder = `${base}_${suffix++}`;
    used.add(folder.toLowerCase());
    const root = `workspace/${folder}`;
    put(`${root}/SOUL.md`, char.soulMd);
    put(`${root}/MEMORY.md`, char.memoryMd);
    for (const [key, content] of Object.entries(pruneDailyLogs(char.dailyLogs))) {
      put(`${root}/memory/${key}.md`, content);
    }
  }
  // 文档和媒体共用原有导入预算，不能导出本版本无法恢复的包。
  const entries = Object.values(files);
  if (entries.length + 1 > MAX_ZIP_ENTRIES) throw new Error(`备份包内文件数量超过上限（${MAX_ZIP_ENTRIES}）`);
  const jsonBytes = enc.encode(compact ? JSON.stringify(copy) : JSON.stringify(copy, null, 2)).length;
  const total = entries.reduce((sum, entry) => sum + entry[0].length, jsonBytes);
  if (total > MAX_ZIP_TOTAL_BYTES) throw new Error('备份内容超过解压总大小安全上限');
}

export async function buildBackupPackage(stateSnapshot, {
  includeKeys = true,
  passphrase = '',
  preferZip = true,
  compact = false,
  asyncZip = false,
  mediaBudget = 0
} = {}) {
  const copy = cloneStateSnapshot(stateSnapshot);
  if (!copy || typeof copy !== 'object') throw new Error('无效备份状态快照');
  delete copy.diaries;
  delete copy.dailyNote;
  delete copy.dailyLife;
  if (Array.isArray(copy.characters)) {
    for (const c of copy.characters) {
      if (c && typeof c === 'object') {
        delete c.dailyNote;
        delete c.dailyLife;
      }
    }
  }
  copy._backupMeta = {
    app: 'Roomi',
    version: APP_VERSION,
    formatVersion: BACKUP_FORMAT_VERSION,
    exportedAt: Date.now(),
    includesKeys: Boolean(includeKeys)
  };
  if (!includeKeys) scrubKeysFromCopy(copy);

  const pass = String(passphrase || '').trim();
  // v1.5.0：彻底废除「明文含 Key」备份，含 Key 导出必须加密
  if (includeKeys && !pass) {
    throw new Error('含 Key 备份必须设置加密口令（不设口令请取消勾选含 Key）');
  }
  const encrypted = Boolean(pass);
  const suffix = encrypted ? '-enc' : '';

  if (preferZip && hasZipSupport()) {
    const refs = collectMediaRefsByPriority(copy);
    const files = {};
    let mediaBytes = 0;
    let skippedMedia = 0;
    const skippedMediaIds = [];
    for (const ref of refs) {
      const id = extractMediaId(ref);
      if (!id) continue;
      const item = await readMediaAsBytesStrict(ref);
      const len = item?.bytes?.length || 0;
      if (!len) {
        skippedMedia += 1;
        skippedMediaIds.push(id);
        continue;
      }
      if (len > MAX_ZIP_ENTRY_BYTES) {
        // 内层仍按普通媒体 32 MiB 限额导入；导出不能把这种条目称为完整备份。
        skippedMedia += 1;
        skippedMediaIds.push(id);
        continue;
      }
      if (mediaBudget > 0 && mediaBytes + len > mediaBudget) {
        skippedMedia += 1;
        skippedMediaIds.push(id);
        continue;
      }
      mediaBytes += len;
      files[`media/${id}`] = [item.bytes, { level: 0 }];
    }
    if (skippedMedia) {
      copy._backupMeta.skippedMedia = skippedMedia;
      copy._backupMeta.skippedMediaIds = skippedMediaIds;
      copy._backupMeta.skippedMediaNote = '部分媒体不存在、超过单项上限或超出单份备份预算，已跳过（文字聊天完整保留）';
    }
    // 复用同一内包 files；加密时 workspace/** 绝不出现在外层 ZIP。
    addWorkspaceFiles(files, copy, compact);
    let zipped = null;
    if (encrypted) {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle) throw new Error('当前环境不支持本地加密接口（Web Crypto）');
      const innerJsonBytes = new TextEncoder().encode(compact ? JSON.stringify(copy) : JSON.stringify(copy, null, 2));
      if (innerJsonBytes.length > MAX_ZIP_JSON_BYTES) {
        throw new Error('备份内 data.json 超过 48 MB，无法生成可由本版本恢复的备份');
      }
      files['data.json'] = [innerJsonBytes, { level: compact ? AUTO_BACKUP_ZIP_LEVEL : 6 }];
      const innerZipBytes = await zipFilesFromMap(files, AUTO_BACKUP_ZIP_LEVEL, asyncZip);
      const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const bundleIv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const key = await deriveAesKey(pass, salt, PBKDF2_ITERATIONS);
      const bundleCipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv: bundleIv }, key, innerZipBytes);
      const bundleBytes = new Uint8Array(bundleCipherBuf);
      if (bundleBytes.length > MAX_ENCRYPTED_ENVELOPE_BYTES) {
        throw new Error('加密媒体档案超过 80 MB envelope 上限，备份未生成；请先清理部分媒体');
      }
      const bundleSha256 = await sha256Base64(bundleBytes);
      const manifestPlain = {
        _type: 'roomi_encrypted_zip_manifest',
        version: BACKUP_FORMAT_VERSION,
        bundle: 'archive.enc',
        bundleSha256,
        bundleIv: bytesToBase64(bundleIv),
        includesKeys: Boolean(includeKeys)
      };
      const manifestCipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(manifestPlain)));
      const wrapper = {
        _type: 'roomi_encrypted_backup',
        version: 2,
        alg: 'AES-GCM-256',
        iter: PBKDF2_ITERATIONS,
        exportedAt: Date.now(),
        bundle: 'archive.enc',
        mediaEncrypted: true,
        salt: bytesToBase64(salt),
        iv: bytesToBase64(iv),
        cipher: bytesToBase64(new Uint8Array(manifestCipherBuf))
      };
      const outerFiles = {
        'data.json': [new TextEncoder().encode(JSON.stringify(wrapper)), { level: 6 }],
        'archive.enc': [bundleBytes, { level: 0 }]
      };
      zipped = await zipFilesFromMap(outerFiles, 0, asyncZip);
    } else {
      const jsonBytes = new TextEncoder().encode(compact ? JSON.stringify(copy) : JSON.stringify(copy, null, 2));
      if (jsonBytes.length > MAX_ZIP_JSON_BYTES) {
        throw new Error('备份内 data.json 超过 48 MB，无法生成可由本版本恢复的备份');
      }
      files['data.json'] = [jsonBytes, { level: compact ? AUTO_BACKUP_ZIP_LEVEL : 6 }];
      zipped = await zipFilesFromMap(files, AUTO_BACKUP_ZIP_LEVEL, asyncZip);
    }
    if (zipped.length > MAX_BACKUP_FILE_BYTES) {
      throw new Error('备份 ZIP 超过 80 MB 导入上限，文件未导出；请先清理部分媒体或拆分数据');
    }
    const fileName = `roomi-backup-${todayKey()}${suffix}.zip`;
    return {
      format: 'zip',
      fileName,
      encrypted,
      zipBytes: zipped,
      jsonText: '',
      skippedMedia,
      skippedMediaIds
    };
  }

  // Fallback to self-contained JSON when fflate is unavailable
  const skippedMediaIdSet = new Set();
  await inlineMediaRefsForJsonFallback(copy, skippedMediaIdSet);
  const skippedMediaIds = [...skippedMediaIdSet];
  const skippedMedia = skippedMediaIds.length;
  if (skippedMedia) {
    copy._backupMeta.skippedMedia = skippedMedia;
    copy._backupMeta.skippedMediaIds = skippedMediaIds;
    copy._backupMeta.skippedMediaNote = '部分媒体不存在，原 media: 引用已保留；此备份不是完整迁移包';
  }
  const payload = encrypted ? await encryptBackupPayload(copy, pass) : copy;
  const fileName = `roomi-backup-${todayKey()}${suffix}.json`;
  const jsonText = compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
  if (new TextEncoder().encode(jsonText).byteLength > MAX_ZIP_JSON_BYTES) {
    throw new Error('JSON 备份超过 48 MiB 导入上限，文件未导出');
  }
  return {
    format: 'json',
    fileName,
    encrypted,
    zipBytes: null,
    jsonText,
    skippedMedia,
    skippedMediaIds
  };
}

export async function parseImportedBackupFile(file) {
  const name = String(file?.name || '').toLowerCase();
  const isZip = name.endsWith('.zip') || name.endsWith('.rzip');
  if (isZip) {
    if (!hasZipSupport()) {
      throw new Error('当前环境未加载 ZIP 解压库（fflate），请使用 .json 备份文件或更新完整安装包');
    }
    const buf = new Uint8Array(await file.arrayBuffer());
    const entries = unzipWithBudget(buf, { allowEncryptedEnvelope: true });
    const dataBytes = entries['data.json'];
    if (!dataBytes) throw new Error('ZIP 备份包中缺少 data.json');
    const parsed = JSON.parse(new TextDecoder().decode(dataBytes));
    const mediaEntries = [];
    let skippedMediaCount = 0;
    const bundleBytes = entries['archive.enc'];
    if (bundleBytes?.length && isEncryptedBackup(parsed)) {
      const result = { parsed, mediaEntries, skippedMediaCount, format: 'zip', hasEncryptedMediaBundle: true };
      encryptedArchiveRefMap.set(parsed, { bundleBytes, result });
      return result;
    }
    for (const [entryName, bytes] of Object.entries(entries)) {
      if (entryName.startsWith('media/') && bytes?.length) {
        const id = entryName.slice('media/'.length).trim();
        if (isSafeMediaId(id)) mediaEntries.push({ id, bytes });
        else skippedMediaCount++;
      }
    }
    return {
      parsed,
      mediaEntries,
      skippedMediaCount,
      format: 'zip',
      hasUnencryptedMediaInEncryptedZip: isEncryptedBackup(parsed) && mediaEntries.length > 0
    };
  }
  if (Number(file?.size) > MAX_ZIP_JSON_BYTES) {
    throw new Error(`JSON 备份内容超过上限（${Math.round(MAX_ZIP_JSON_BYTES / (1024 * 1024))} MiB）`);
  }
  const text = await file.text();
  if (new TextEncoder().encode(text).byteLength > MAX_ZIP_JSON_BYTES) {
    throw new Error(`JSON 备份内容超过上限（${Math.round(MAX_ZIP_JSON_BYTES / (1024 * 1024))} MiB）`);
  }
  return { parsed: JSON.parse(text), mediaEntries: [], format: 'json' };
}

// v1.4.2 R-02：备份格式版本。加密包要等解密后才看得到 _backupMeta，所以由调用方在解密后调用。
export function getBackupFormatVersion(parsed) {
  return Number(parsed?._backupMeta?.formatVersion) || 1;
}

export function assertBackupFormatCompatible(parsed) {
  const fv = getBackupFormatVersion(parsed);
  if (fv > BACKUP_FORMAT_VERSION) {
    throw new Error(`这份备份来自更新版本的 Roomi（格式 v${fv}），请先把 App 升级到最新版再导入。`);
  }
  return fv;
}

export async function restoreMediaEntries(mediaEntries = [], opts = null) {
  let restored = 0;
  let skipped = 0;
  const strict = Boolean(opts?.strict);
  for (const item of mediaEntries) {
    if (!item?.id || !isSafeMediaId(String(item.id).trim()) || !item?.bytes?.length) {
      if (item?.id) skipped++;
      continue;
    }
    const safeId = String(item.id).trim();
    const lower = safeId.toLowerCase();
    // v1.4.2 R-02：不再默认 jpg，按真实扩展名还原 mp3 / m4a / wav 等
    const ext = lower.split('.').pop() || 'jpg';
    const savedRef = await saveMediaFromBytes(item.bytes, ext, mimeFromExt(ext), safeId, { strict });
    if (savedRef) restored++;
    else skipped++;
  }
  return { restored, skipped };
}

const CHUNK_BYTES = 3 * 1024 * 1024; // multiple of 3 so each base64 chunk stays aligned

// Capacitor writeFile takes one base64 string, which would double the peak again for a 40MB zip.
// Create the file empty, then append base64 slices (3MB → 4MB string at a time).
async function writeZipInChunks(fs, dirPath, bytes) {
  await fs.writeFile({ path: dirPath, data: '', directory: 'DOCUMENTS', encoding: 'utf8', recursive: true });
  try {
    for (let i = 0; i < bytes.length; i += CHUNK_BYTES) {
      await fs.appendFile({
        path: dirPath,
        data: bytesToBase64(bytes.subarray(i, Math.min(i + CHUNK_BYTES, bytes.length))),
        directory: 'DOCUMENTS'
      });
    }
  } catch (err) {
    try { await fs.deleteFile({ path: dirPath, directory: 'DOCUMENTS' }); } catch {}
    throw err;
  }
}

export async function saveLocalBackupFile(pkgOrText, fileName, subDir = '', options = {}) {
  const isZip = pkgOrText instanceof Uint8Array;
  // Silent auto-backup must not pretend to succeed when the native write failed: a browser blob
  // download inside a WebView does nothing at all.
  const requireNative = Boolean(options?.requireNative);
  const dirPath = subDir ? `Roomi/${subDir}/${fileName}` : `Roomi/${fileName}`;
  const fs = globalThis.window?.Capacitor?.Plugins?.Filesystem;
  if (fs?.writeFile) {
    try {
      if (isZip && typeof fs.appendFile === 'function') {
        await writeZipInChunks(fs, dirPath, pkgOrText);
      } else {
        await fs.writeFile({
          path: dirPath,
          data: isZip ? bytesToBase64(pkgOrText) : String(pkgOrText),
          directory: 'DOCUMENTS',
          ...(isZip ? {} : { encoding: 'utf8' }),
          recursive: true
        });
      }
      return { mode: 'capacitor_documents', path: `Documents/${dirPath}` };
    } catch (err) {
      if (requireNative) throw new Error(`写入手机 Documents 失败：${err?.message || '未知错误'}`);
    }
  }
  if (requireNative) throw new Error('未检测到可用的手机文件写入能力');
  const blob = isZip
    ? new Blob([pkgOrText], { type: 'application/zip' })
    : new Blob([String(pkgOrText)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { mode: 'browser_download', path: fileName };
}

// Rolling 3-slot silent local auto-backup (Documents/Roomi/auto/roomi-auto-1..3)
export async function maybeRunAutoBackup(state, onStateMutated = null, { allowWhileHidden = false } = {}) {
  if (!state?.settings || state.settings.autoBackup === false) return false;
  const fs = globalThis.window?.Capacitor?.Plugins?.Filesystem;
  if (!fs?.writeFile) return false; // Only run silent auto-backup on Android/Capacitor FS to avoid surprise browser downloads
  if (autoBackupInFlight) return false;
  if (Date.now() < autoBackupRetryBlockUntil) return false;
  // Never start a multi-second memory-heavy job while the WebView is about to be frozen by the OS
  if (!allowWhileHidden && globalThis.document?.visibilityState === 'hidden') return false;

  const now = Date.now();
  const lastAt = Number(state.settings.lastAutoBackupAt) || 0;
  const lastCount = Number(state.settings.lastAutoBackupMsgCount) || 0;
  const curCount = countTotalMessages(state);
  if (curCount < 4) return false;
  if (lastAt && now - lastAt < AUTO_BACKUP_MIN_GAP_MS) return false;

  const dueByTime = lastAt ? (now - lastAt >= AUTO_BACKUP_INTERVAL_MS) : (curCount >= AUTO_BACKUP_FIRST_MIN_MSGS);
  const dueByMsgs = (curCount - lastCount) >= AUTO_BACKUP_MSG_THRESHOLD;
  if (!dueByTime && !dueByMsgs) return false;

  autoBackupInFlight = true;
  try {
    // Whole-library serialisation is the single heaviest thing the app does; give the UI a chance
    // to go idle first so it never lands in the middle of bubble rendering.
    await new Promise(resolve => {
      if (typeof globalThis.requestIdleCallback === 'function') {
        globalThis.requestIdleCallback(() => resolve(), { timeout: 3000 });
      } else {
        setTimeout(resolve, 300);
      }
    });
    if (!allowWhileHidden && globalThis.document?.visibilityState === 'hidden') return false;
    const nextSlot = ((Number(state.settings.autoBackupSlot) || 0) % 3) + 1;
    flushActiveCharToList();
    const pkg = await buildBackupPackage(state, {
      includeKeys: false,
      preferZip: true,
      compact: true,
      asyncZip: true,
      mediaBudget: AUTO_BACKUP_MEDIA_BUDGET
    });
    const ext = pkg.format === 'zip' ? 'zip' : 'json';
    const fileName = `roomi-auto-${nextSlot}.${ext}`;
    await saveLocalBackupFile(pkg.format === 'zip' ? pkg.zipBytes : pkg.jsonText, fileName, 'auto', { requireNative: true });

    state.settings.lastAutoBackupAt = now;
    state.settings.lastAutoBackupMsgCount = curCount;
    state.settings.autoBackupSlot = nextSlot;
    if (typeof onStateMutated === 'function') onStateMutated();
    autoBackupRetryBlockUntil = 0;
    return true;
  } catch {
    // Back off for 2h so a failing backup never turns into a retry storm while the user chats
    autoBackupRetryBlockUntil = Date.now() + 2 * 60 * 60 * 1000;
    return false;
  } finally {
    autoBackupInFlight = false;
  }
}

// Deferred wrapper: keeps the send path instant, runs the heavy work when the UI is idle.
// Only one timer is kept: sending several messages used to queue one timer per message.
let autoBackupTimer = null;
export function scheduleAutoBackup(state, onStateMutated = null, delayMs = 2500) {
  if (!state?.settings || state.settings.autoBackup === false) return;
  if (autoBackupTimer) return;
  autoBackupTimer = setTimeout(() => {
    autoBackupTimer = null;
    void maybeRunAutoBackup(state, onStateMutated);
  }, Math.max(0, delayMs));
}
