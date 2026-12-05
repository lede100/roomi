export function todayKey() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}


export function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
export function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, s => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[s]));
}

export async function openExternalUrl(url) {
  const browser = window.Capacitor?.Plugins?.Browser;
  if (browser?.open) {
    try {
      await browser.open({ url });
      return;
    } catch {}
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function copyText(str) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch {}
  }
  const ta = document.createElement('textarea');
  ta.value = str;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}

export function fetchWithTimeout(url, options = {}, timeoutMs = 45000) {
  const externalSignal = options.signal || null;
  const controller = new AbortController();
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanupAbort = () => {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    };
    const finishReject = err => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cleanupAbort();
      reject(err);
    };
    const onExternalAbort = () => {
      try { controller.abort(); } catch {}
      const err = new Error('已取消请求');
      err.name = 'AbortError';
      finishReject(err);
    };
    if (externalSignal?.aborted) {
      onExternalAbort();
      return;
    }
    if (externalSignal) externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    timer = setTimeout(() => {
      try { controller.abort(); } catch {}
      const err = new Error(`请求超时（已等待 ${Math.round(timeoutMs / 1000)} 秒），请重试`);
      err.name = 'TimeoutError';
      err.isTimeout = true;
      finishReject(err);
    }, timeoutMs);
    fetch(url, { ...options, signal: controller.signal }).then(
      res => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        // Keep externalSignal wired to controller.abort() so SSE / body reads can still be aborted cleanly.
        res.__cleanupAbort = cleanupAbort;
        res.__abort = () => { try { controller.abort(); } catch {} };
        resolve(res);
      },
      err => finishReject(err)
    );
  });
}

export function normalizeEndpointUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const p = u.pathname.replace(/\/+$/, '');
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${p}`;
  } catch {
    return s.replace(/\/+$/, '').toLowerCase();
  }
}

export async function readResponseBodyWithDeadline(res, kind = 'json', timeoutMs = 30000) {
  const cleanup = () => {
    if (typeof res?.__cleanupAbort === 'function') {
      try { res.__cleanupAbort(); } catch {}
    }
  };
  let bodyTimer = null;
  let timedOut = false;
  const deadlinePromise = new Promise((_, reject) => {
    bodyTimer = setTimeout(() => {
      timedOut = true;
      try { res?.__abort?.(); } catch {}
      const err = new Error(`读取响应超时（已等待 ${Math.max(1, Math.round((Number(timeoutMs) || 30000) / 1000))} 秒）`);
      err.name = 'TimeoutError';
      err.isTimeout = true;
      reject(err);
    }, Math.max(500, Number(timeoutMs) || 30000));
  });
  const readPromise = (typeof res?.[kind] === 'function'
    ? res[kind]()
    : Promise.reject(new Error(`不支持的响应读取方式: ${kind}`)))
    .catch(err => {
      if (timedOut) return new Promise(() => {});
      throw err;
    });
  try {
    return await Promise.race([readPromise, deadlinePromise]);
  } finally {
    if (bodyTimer) clearTimeout(bodyTimer);
    cleanup();
  }
}

export function formatShortDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatChatDividerTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const dayStart = dt => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
  const diffDays = Math.round((dayStart(now) - dayStart(d)) / 86400000);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (diffDays === 0) return hhmm;
  if (diffDays === 1) return `昨天 ${hhmm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
}

export function shouldShowTimeDivider(prevTs, nextTs) {
  if (!nextTs) return false;
  if (!prevTs) return true;
  if (nextTs - prevTs > 5 * 60 * 1000) return true;
  const a = new Date(prevTs), b = new Date(nextTs);
  return a.getFullYear() !== b.getFullYear() || a.getMonth() !== b.getMonth() || a.getDate() !== b.getDate();
}

export function formatCompactTimeAnchor(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const dayStart = dt => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
  const dayDiff = Math.round((dayStart(now) - dayStart(d)) / 86400000);
  const dayLabel = dayDiff === 0 ? '今天' : (dayDiff === 1 ? '昨天' : (dayDiff === 2 ? '前天' : `${d.getMonth() + 1}-${d.getDate()}`));
  const h = d.getHours();
  const min = String(d.getMinutes()).padStart(2, '0');
  const period = h < 5 ? '深夜' : h < 9 ? '清晨' : h < 12 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : h < 23 ? '晚上' : '深夜';
  return `${dayLabel} ${String(h).padStart(2, '0')}:${min} ${period}`;
}

export function cnNumToInt(str) {
  const map = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '廿': 20, '卅': 30 };
  const s = String(str || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (s.length === 1 && map[s] !== undefined) return map[s];
  if (s.startsWith('十') && s.length === 2 && map[s[1]] !== undefined) return 10 + map[s[1]];
  if (s.startsWith('廿') && s.length === 2 && map[s[1]] !== undefined) return 20 + map[s[1]];
  if (s.startsWith('卅') && s.length === 2 && map[s[1]] !== undefined) return 30 + map[s[1]];
  if (s.length >= 2 && map[s[0]] !== undefined && s[1] === '十') {
    return map[s[0]] * 10 + (s[2] && map[s[2]] !== undefined ? map[s[2]] : 0);
  }
  return 0;
}

export function parseHourMin(hhmm, defH, defM) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{1,2})$/);
  if (!m) return { hour: defH, minute: defM };
  return {
    hour: Math.max(0, Math.min(23, Number(m[1]))),
    minute: Math.max(0, Math.min(59, Number(m[2])))
  };
}

export function compressImageFile(file, maxSide = 1024, quality = 0.78) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('图片格式暂不支持解析'));
      img.onload = () => {
        let w = img.width;
        let h = img.height;
        if (w > maxSide || h > maxSide) {
          if (w >= h) {
            h = Math.round((h * maxSide) / w);
            w = maxSide;
          } else {
            w = Math.round((w * maxSide) / h);
            h = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve({ dataUrl, width: w, height: h, kb: Math.round((dataUrl.length * 3) / 4 / 1024) });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

export function compressImageSrcToJpeg(srcUrl, maxSide = 2560, quality = 0.94, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      if (err) {
        try { img.src = ''; } catch {}
        reject(err);
      } else {
        resolve(val);
      }
    };
    const timer = timeoutMs > 0
      ? setTimeout(() => finish(new Error('图片解码超时')), timeoutMs)
      : null;
    if (!String(srcUrl || '').startsWith('data:')) img.crossOrigin = 'anonymous';
    img.onerror = () => finish(new Error('图片解码失败'));
    img.onload = () => {
      try {
        let w = img.width || 1024;
        let h = img.height || 1024;
        if (w > maxSide || h > maxSide) {
          if (w >= h) {
            h = Math.round((h * maxSide) / w);
            w = maxSide;
          } else {
            w = Math.round((w * maxSide) / h);
            h = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        finish(null, canvas.toDataURL('image/jpeg', quality));
      } catch (err) {
        finish(err);
      }
    };
    img.src = srcUrl;
  });
}

const MAX_PNG_CARD_FILE_BYTES = 16 * 1024 * 1024;
const MAX_CARD_ITXT_BYTES = 1024 * 1024;
const MAX_CARD_BASE64_CHARS = 1024 * 1024;
const MAX_CARD_JSON_BYTES = 768 * 1024;
const MAX_CARD_PERSONA_CHARS = 120000;
const MAX_CARD_NAME_CHARS = 256;
const MAX_CARD_SHORT_FIELD_CHARS = 128;
const MAX_CARD_GREETING_CHARS = 20000;
const MAX_CARD_GREETING_COUNT = 100;
const MAX_CARD_GREETING_TOTAL_CHARS = 200000;
const MAX_CARD_INLINE_IMAGE_CHARS = 2 * 1024 * 1024;

async function readStreamBytesBounded(stream, maxBytes, label) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error(`${label}超过安全上限（${Math.round(maxBytes / 1024)} KiB）`);
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

async function readPngBytesBounded(file) {
  if (Number(file?.size) > MAX_PNG_CARD_FILE_BYTES) throw new Error('PNG 角色卡图片超过 16 MiB 上限');
  if (typeof file?.stream === 'function') {
    return await readStreamBytesBounded(file.stream(), MAX_PNG_CARD_FILE_BYTES, 'PNG 角色卡图片');
  }
  // 旧 WebView 无 Blob.stream 时也只读取 slice 的 max+1 字节，不调用无界 file.arrayBuffer()。
  if (typeof file?.slice === 'function') {
    const slice = file.slice(0, MAX_PNG_CARD_FILE_BYTES + 1);
    if (typeof slice.arrayBuffer === 'function') {
      const bytes = new Uint8Array(await slice.arrayBuffer());
      if (bytes.byteLength > MAX_PNG_CARD_FILE_BYTES) throw new Error('PNG 角色卡图片超过 16 MiB 上限');
      return bytes;
    }
  }
  throw new Error('当前环境不支持有界 PNG 读取');
}

async function inflatePngTextBounded(payloadBytes) {
  if (typeof DecompressionStream === 'undefined') throw new Error('当前环境无法安全展开压缩 iTXt 角色卡');
  const stream = new Blob([payloadBytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  // 逐 reader chunk 计量真实输出；超限会 cancel，而不是 Response.arrayBuffer() 全量展开后再截断。
  return await readStreamBytesBounded(stream, MAX_CARD_ITXT_BYTES, 'PNG iTXt 展开内容');
}

function importedCardRoot(parsed) {
  return parsed?._type === 'roomi_character_card' ? parsed : (parsed?.data || parsed?.character || parsed);
}

function assertCardStringLimit(value, maxChars, label) {
  if (typeof value === 'string' && value.length > maxChars) {
    throw new Error(`角色卡字段 ${label} 超过长度上限（${maxChars} 字）`);
  }
}

function assertCardGreetingLimits(value, label) {
  if (typeof value === 'string') {
    assertCardStringLimit(value, MAX_CARD_PERSONA_CHARS, label);
    return;
  }
  if (!Array.isArray(value)) return;
  if (value.length > MAX_CARD_GREETING_COUNT) throw new Error(`角色卡 ${label} 数量超过上限`);
  let total = 0;
  for (const item of value) {
    if (typeof item !== 'string') continue;
    assertCardStringLimit(item, MAX_CARD_GREETING_CHARS, label);
    total += item.length;
    if (total > MAX_CARD_GREETING_TOTAL_CHARS) throw new Error(`角色卡 ${label} 总长度超过上限`);
  }
}

function assertImportedCardLimits(parsed) {
  const root = importedCardRoot(parsed);
  if (!root || typeof root !== 'object') return;
  assertCardStringLimit(root.name, MAX_CARD_NAME_CHARS, 'name');
  for (const key of ['age', 'gender', 'chatMode', 'avatarColor']) {
    assertCardStringLimit(root[key], MAX_CARD_SHORT_FIELD_CHARS, key);
  }
  for (const key of ['persona', 'description', 'personality', 'scenario', 'mes_example', 'anchors', 'sampleDialogue', 'appearance', 'first_mes']) {
    assertCardStringLimit(root[key], MAX_CARD_PERSONA_CHARS, key);
  }
  assertCardGreetingLimits(root.greeting, 'greeting');
  assertCardGreetingLimits(root.alternate_greetings, 'alternate_greetings');
  for (const key of ['avatarImage', 'refImage', 'wallpaper']) {
    assertCardStringLimit(root[key], MAX_CARD_INLINE_IMAGE_CHARS, key);
  }
}

export async function extractCharaFromPng(file) {
  const bytes = await readPngBytesBounded(file);
  const sig = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
  if (bytes.length < 16 || !sig.every((b, i) => bytes[i] === b)) {
    throw new Error('不是有效的 PNG 图片');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder('utf-8');
  let offset = 8;
  let rawPayload = '';
  while (offset + 12 <= bytes.length) {
    const len = dv.getUint32(offset, false);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) throw new Error('PNG 数据块不完整');
    if (type === 'tEXt' || type === 'iTXt') {
      const chunk = bytes.subarray(dataStart, dataEnd);
      const nul = chunk.indexOf(0);
      if (nul > 0) {
        const kw = dec.decode(chunk.subarray(0, nul)).toLowerCase();
        if (kw === 'chara' || kw === 'ccv3') {
          if (type === 'tEXt') {
            const payloadBytes = chunk.subarray(nul + 1);
            if (payloadBytes.byteLength > MAX_CARD_ITXT_BYTES) throw new Error('PNG 角色卡文本超过 1 MiB 上限');
            rawPayload = dec.decode(payloadBytes);
          } else {
            // iTXt layout: kw \0 compFlag compMethod lang \0 transKw \0 text
            if (nul + 3 > chunk.length) throw new Error('PNG iTXt 元数据不完整');
            const compFlag = chunk[nul + 1];
            const compMethod = chunk[nul + 2];
            const p = nul + 3;
            const z1 = chunk.indexOf(0, p);
            const z2 = z1 === -1 ? -1 : chunk.indexOf(0, z1 + 1);
            if (z1 === -1 || z2 === -1) throw new Error('PNG iTXt 元数据不完整');
            const payloadBytes = chunk.subarray(z2 + 1);
            if (compFlag === 0) {
              if (payloadBytes.byteLength > MAX_CARD_ITXT_BYTES) throw new Error('PNG iTXt 内容超过 1 MiB 上限');
              rawPayload = dec.decode(payloadBytes);
            } else if (compFlag === 1) {
              if (compMethod !== 0) throw new Error('PNG iTXt 使用不支持的压缩方式');
              rawPayload = dec.decode(await inflatePngTextBounded(payloadBytes));
            } else {
              throw new Error('PNG iTXt 压缩标记无效');
            }
          }
          if (rawPayload) break;
        }
      }
    }
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }
  if (!rawPayload) {
    throw new Error('这张 PNG 里没有发现 SillyTavern 角色卡信息（chara）');
  }
  if (rawPayload.length > MAX_CARD_BASE64_CHARS) throw new Error('角色卡 Base64 内容超过 1 MiB 上限');
  const cleanB64 = rawPayload.replace(/\s+/g, '');
  if (cleanB64.length > MAX_CARD_BASE64_CHARS) throw new Error('角色卡 Base64 内容超过 1 MiB 上限');
  const binStr = atob(cleanB64);
  if (binStr.length > MAX_CARD_JSON_BYTES) throw new Error('角色卡 JSON 超过 768 KiB 上限');
  const utfBytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) utfBytes[i] = binStr.charCodeAt(i);
  const parsed = JSON.parse(dec.decode(utfBytes));
  assertImportedCardLimits(parsed);
  return parsed;
}

export function normalizeImportedCardData(parsed, fallbackAvatar = '') {
  assertImportedCardLimits(parsed);
  const root = importedCardRoot(parsed);
  if (!root || !root.name) throw new Error('角色卡缺少角色名称（name）');
  const personaParts = [];
  if (root.persona) {
    personaParts.push(root.persona);
  } else {
    if (root.description) personaParts.push(root.description);
    if (root.personality) personaParts.push(`性格特征：${root.personality}`);
    if (root.scenario) personaParts.push(`互动背景：${root.scenario}`);
    if (root.mes_example) personaParts.push(`说话参考：\n${String(root.mes_example).slice(0, 360)}`);
  }
  const persona = personaParts.filter(Boolean).join('\n\n').trim() || String(root.soulMd || '').trim();
  if (!persona) throw new Error('角色卡缺少人设描述（persona/description）');
  let primaryGreeting = '';
  if (typeof root.first_mes === 'string' && root.first_mes.trim()) {
    primaryGreeting = root.first_mes.trim();
  } else if (typeof root.greeting === 'string' && root.greeting.trim()) {
    primaryGreeting = root.greeting.trim();
  } else if (Array.isArray(root.greeting)) {
    primaryGreeting = root.greeting.map(g => String(g || '').trim()).find(Boolean) || '';
  }
  const altRaw = [];
  if (Array.isArray(root.alternate_greetings)) altRaw.push(...root.alternate_greetings);
  if (Array.isArray(root.greeting) && root.greeting.length > 1) altRaw.push(...root.greeting.slice(1));
  const alternateGreetings = [...new Set(altRaw.map(g => String(g || '').trim()).filter(g => g && g !== primaryGreeting))];
  return {
    name: root.name,
    age: root.age || '',
    gender: root.gender || '',
    chatMode: root.chatMode || 'wechat',
    persona,
    anchors: root.anchors || '',
    sampleDialogue: root.sampleDialogue || (root.mes_example ? String(root.mes_example).slice(0, 320) : ''),
    appearance: root.appearance || '',
    imageStyleAnchor: String(root.imageStyleAnchor || '').trim(),
    imageModel: String(root.imageModel || '').trim().slice(0, 120),
    imageTriggerWord: String(root.imageTriggerWord || '').trim().slice(0, 160),
    imageBaseArch: String(root.imageBaseArch || '').trim().slice(0, 120),
    soulMd: String(root.soulMd || ''),
    soulUpdatedAt: Number(root.soulUpdatedAt) || 0,
    memoryMd: String(root.memoryMd ?? root.coreMemory ?? '').trim().slice(0, 2400),
    memoryUpdatedAt: Number(root.memoryUpdatedAt) || 0,
    avatarImage: (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(String(root.avatarImage || '').trim()) ? String(root.avatarImage).trim() : '') || (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(String(fallbackAvatar || '').trim()) ? String(fallbackAvatar).trim() : ''),
    refImage: /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(String(root.refImage || '').trim()) ? String(root.refImage).trim() : '',
    wallpaper: /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(String(root.wallpaper || '').trim()) ? String(root.wallpaper).trim() : '',
    avatarColor: (typeof root.avatarColor === 'string' && !/[;]|url\s*\(/i.test(root.avatarColor)) ? root.avatarColor.trim() : '',
    greeting: primaryGreeting ? [primaryGreeting] : [],
    alternateGreetings
  };
}
