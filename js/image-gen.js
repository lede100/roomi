import { saveMediaFromDataUrl, readMediaAsDataUrl, isMediaRef, extractMediaId, deleteMediaById } from './media-store.js';
import { runtime, scheduleSave, flushSaveNow, showWarn, getImgCompatEntry, updateImgCompatEntry, deleteImgCompatEntry, getEffectiveChatConfig, registerLibraryEpochListener } from './state.js';
import { escapeHtml, fetchWithTimeout, readResponseBodyWithDeadline, compressImageSrcToJpeg } from './utils.js';

const _hooks = {};
export function bindImageGenHooks(hooks) {
  Object.assign(_hooks, hooks);
}

export function getImageApiKey(provider = runtime.state.settings.imgProvider) {
  const s = runtime.state.settings || {};
  const p = provider || s.imgProvider || 'off';
  // 魔搭只认自己的 Token，绝不回落对话 Key
  if (p === 'modelscope') {
    return String(s.msImgApiKey || (s.imgProvider === 'modelscope' ? s.imgApiKey : '') || '').trim();
  }
  if (p === 'openai') {
    const ownKey = String(s.openaiImgApiKey || (s.imgProvider === 'openai' ? s.imgApiKey : '') || '').trim();
    const rawImgBase = String(s.imgBaseUrl || '').trim();
    const normalizedImgBase = normalizeOpenAIImageBase(rawImgBase);
    const normalizedChatBase = normalizeOpenAIImageBase(s.baseUrl);
    const sameEndpoint = !rawImgBase || Boolean(
      normalizedImgBase && normalizedChatBase && normalizedImgBase === normalizedChatBase
    );
    // v1.2.0：复用对话 Key 时以对话 Key 为主（为空才回退独立 Key）；
    // 关闭复用或跨端点时只用独立 Key，严禁静默回落 s.apiKey，否则「关闭复用」与跨端点隔离形同虚设。
    if (s.imgReuseChatKey !== false && sameEndpoint) {
      return String(s.apiKey || '').trim() || ownKey;
    }
    return ownKey;
  }
  return '';
}

export function isImageGenReady() {
  const p = runtime.state.settings.imgProvider || 'off';
  if (p === 'modelscope') {
    return Boolean(getImageApiKey('modelscope'));
  }
  if (p === 'openai') {
    const key = getImageApiKey('openai');
    const rawBase = (runtime.state.settings.imgBaseUrl || runtime.state.settings.baseUrl || '').trim();
    const base = normalizeOpenAIImageBase(rawBase);
    const model = getCharImageModel() || (runtime.state.settings.openaiImgModel || runtime.state.settings.imgModel || '').trim();
    return Boolean(key && base && model);
  }
  return false;
}

// v1.2.0 Stage A：回显防护常量与下方「优质写法示范」同源，prompt.js 直接导入，
// 避免示范文案改了一处、识别规则忘在另一处。
export const IMAGE_EXAMPLE_PROMPTS = {
  self: '一位22岁中国年轻女性，微卷黑发松散垂在肩头，穿着宽松米白色针织开衫，坐在卧室床边单手托腮，嘴角带着一点刚忙完的慵懒笑意看向镜头，手机前置手持微俯拍近景自拍，身后是微乱的浅灰棉麻被褥、亮着暖黄光的床头小台灯和半拉窗帘，深夜温暖柔和的室内侧光打在脸颊与发丝上，手机原相机直出实拍质感，自然皮肤纹理，轻微夜景颗粒感',
  scene: '木质餐桌上一碗冒着淡淡热气的番茄鸡蛋面，陶瓷碗边放着一双竹筷和半杯冰水，手机微俯拍生活随手拍视角，背景虚化可见暖色厨房吊灯和餐巾纸盒，晚上室内温暖柔和灯光，智能手机原相机真实摄影质感，色彩自然'
};
// 判「整段照抄示范句」用的开头片段（长度足以和真实画面描述区分开）
export const IMAGE_ECHO_OPENERS = [
  IMAGE_EXAMPLE_PROMPTS.self.slice(0, 22),
  IMAGE_EXAMPLE_PROMPTS.scene.slice(0, 19)
];
export const IMAGE_PROMPT_PLACEHOLDER = '纯视觉画面描述';
export const IMAGE_PROMPT_PLACEHOLDERS = new Set([
  IMAGE_PROMPT_PLACEHOLDER, '纯视觉描述', '正向视觉画面描述', '画面描述', '视觉画面描述'
]);
export const IMAGE_CHANGE_PLACEHOLDERS = new Set([
  '只写要改的局部', '必须锁死的原图元素', '要修改的局部'
]);
// Delta 示范行：change 与 keep 同时命中示范串 = 原样照抄；
// 只命中 change 时再看用户本轮是否真提过 key（提过就当作真实改图，不误杀）。
export const IMAGE_ECHO_DELTA_SIGNATURES = [
  {
    change: '黑衬衫换成深紫色',
    keep: '人物五官、发型、表情、坐姿、黑丝袜、灰色沙发与暖黄落地灯背景',
    key: '黑衬衫'
  }
];

export function getImagePromptSection(needImage = true, lastImgInfo = null, hotWindowGuard = false) {
  // v1.3.3 P1-4：角色可能配了独立模型/Key（modelOverride），只读全局 settings.apiKey
  // 会在「角色独享 Key、全局留空」时误判成没配 Key，把整段生图提示词静默掐掉。
  if (!(getEffectiveChatConfig().apiKey || '').trim() || !isImageGenReady()) return '';
  const isAuto = runtime.state.settings.imgTrigger === 'auto';
  if (!isAuto && !needImage) return '';
  const isModelScope = runtime.state.settings.imgProvider === 'modelscope';
  const canEdit = isModelScope || runtime.state.settings.imgProvider === 'openai';
  const defSize = normalizeImageSize(getEffectiveImageSize());
  // v1.1.0 双通道分判语言：文生图与改图各自解析实际生效模型，允许混搭语系
  const t2iLang = resolveImagePromptLang(false);
  const editLang = resolveImagePromptLang(true);
  const langName = l => (l === 'en' ? '英文' : '中文');
  const langRule = t2iLang === editLang
    ? (t2iLang === 'en'
      ? 'prompt 语言要求：当前生图模型偏好英文，请用细节丰富的自然英文写 prompt（55~100 words），不要中英夹杂；若下方给出了中文外貌参考，请自然翻译并融入英文画面描述。'
      : 'prompt 语言要求：请用高密度、具象的中文视觉描写写 prompt（65~140 字），避免空泛形容词。')
    : `语言分通道要求：文生图 prompt 请写${langName(t2iLang)}；改图的 change/keep 局部编辑指令请写${langName(editLang)}。两条通道分别按各自语言输出，不要混写。`;
  // v1.1.0 防失忆视觉快照：让模型在改图/重拍前先看清「上一张」到底是什么
  const subjectLabel = lastImgInfo
    ? (lastImgInfo.role === 'user'
      ? '用户发来的参考图'
      : (lastImgInfo.imgSubject === 'self' ? '人物出镜' : (lastImgInfo.imgSubject === 'scene' ? '静物场景' : '照片')))
    : '';
  const snapshotLine = lastImgInfo
    ? `\n[最近照片 #last | ${Number(lastImgInfo.turnsAgo) || 0}轮前 | ${subjectLabel} | ${String(lastImgInfo.summary || '').trim() || '参考原图'}]\n`
    : '';
  const hotGuardLine = hotWindowGuard
    ? `\n- 热窗护栏：仅当用户确实表达了对照片的修改、微调、重拍或继续看图意图时才输出 <IMAGE>；若只是闲聊或评价照片，只用文字接话，不要擅自发图。`
    : '';
  const activeChar = (runtime.state.characters || []).find(c => c && c.id === runtime.state.activeCharId);
  const styleAnchor = String(activeChar?.imageStyleAnchor || '').trim();
  const routeTable = !lastImgInfo
    ? '- 路线：当前对话尚无历史图片，只能走「全新文生图」（mode="t2i"，严禁带 ref="last"）。'
    : (!canEdit
      ? '- 路线：本渠道不支持图生图，只能走「全新文生图」（mode="t2i"，严禁带 ref="last"）。'
      : `- 三路决策（先判路线再写标签，ref="last" 只用于路线 1）：
  1 原地局部改图 = mode="edit" ref="last"：换衣换色、改表情、换背景、调光线、增减配饰或修用户参考图；严格 Delta 语法，change 只写改动局部，keep 写锁死的原图元素。
  2 同剧情换机位/大动作 = mode="t2i" 不带 ref：大幅换姿势、换机位或移步新位置时改用全新文生图，并在 prompt 沿用 #last 服饰、发型与环境时间。
  3 换主体/新场景/重拍 = mode="t2i" 不带 ref：人物与静物风景互切、进入新地点或用户要求重拍/画新的。`);
  const promptPolicy = isModelScope
    ? 'prompt 避开露骨敏感词。'
    : '当前接入用户自配 OpenAI 兼容生图接口，客户端不做尺度或题材限制，请如实完整写入构图、服饰、姿态与细节，勿自行回避删改。';
  const deltaSig = IMAGE_ECHO_DELTA_SIGNATURES[0];
  const deltaExampleLine = (canEdit && lastImgInfo)
    ? `\n  · 改图示范：<IMAGE change="${deltaSig.change}" keep="${deltaSig.keep}" mode="edit" ref="last" subject="self" size="${defSize}" />`
    : '';
  const styleGuidance = styleAnchor
    ? `- 画风与美学（最高优先级）：整段 prompt 必须以「${styleAnchor}」作为最高优先级视觉画风与光影基调，严格统一材质笔触与色调；兼顾主体清晰、多景别机位变化与有纵深的干净场景层次。`
    : `- 美学与摄影质感（高质感自然摄影）：强调干净有纵深的场景层次与自然浅景深虚化、面部受光通透与清晰眼神光、服装面料材质与色彩呼应、贴合当前时段的冷暖光线氛围，画面清透自然。`;
  return `${isAuto
    ? '你可以在聊到日常画面、分享穿搭风景、自拍或气氛刚好时自然配图，也可按用户要求拍照或画图。'
    : '平时不要主动发图；仅在用户明确让你拍照、发照片、画图或修图/改图时才生图。'}${snapshotLine}
需要发图时，先用 1~2 句自然口语接话，文末附隐藏标签（输出标签系统才会真正出图）；用户说“拍照、拍一张、拍吧、看看你、发照片”或短确认“拍吧/好/拍”须立即输出 <IMAGE>，严禁只在正文里演拍照或假装已发送。
- 标签格式：文生图 <IMAGE mode="t2i" prompt="${IMAGE_PROMPT_PLACEHOLDER}" subject="self或scene" size="${defSize}" />${canEdit && lastImgInfo ? `；改图 <IMAGE mode="edit" ref="last" change="只写要改的局部" keep="必须锁死的原图元素" subject="self或scene" size="${defSize}" />` : ''}${deltaExampleLine}
${routeTable}
- 通道与标记：客户端按路线自动选模型，勿写或讨论模型名；聊天记录中 [你刚才发给对方一张照片：…] 是系统标记，严禁原样复述。
- subject 必填：角色本人出镜/自拍/穿搭/合照填 subject="self"；纯静物/美食/宠物/风景/街景填 subject="scene"（第一人称 POV 拍静物/风景，不画人物正脸）。
- ${langRule}
- 构图与多景别动态选用：prompt 按「主体特征与本轮穿搭 + 瞬间动作神态 + 景别机位 + 环境层次与光线 + 画质细节」组织，按剧情在近景特写、半身人像、对镜拍、他拍抓拍、环境人像与 POV 静物/风景之间自然切换，切忌套用单一床头自拍构图。
${styleGuidance}
- 可见画面铁律：只写镜头拍得出的可见视觉细节（穿搭、手势、可看见的神态、环境元素与光线），严禁写“眼里满是委屈/带着思念”等抽象心理词。
- 正面词铁律：只写正面视觉词，将否定表达改写为正面描写（如“没戴眼镜”→“双眼清晰素颜”，“不开心”→“微微皱眉嘟嘴”），整段不出现否定词，也不加 negative 属性。${promptPolicy}${hotGuardLine}`;
}

export function getEffectiveImageSize() {
  const custom = String(runtime.state?.settings?.imgCustomSize || '').toLowerCase().replace(/\*/g, 'x').replace(/\s+/g, '').trim();
  if (/^\d{3,4}x\d{3,4}$/.test(custom)) return custom;
  const def = String(runtime.state?.settings?.imgDefaultSize || '1152x1536').toLowerCase().replace(/\*/g, 'x').trim();
  return /^\d{3,4}x\d{3,4}$/.test(def) ? def : '1152x1536';
}

export function normalizeImageSize(rawSize) {
  const fallback = getEffectiveImageSize();
  const clean = String(rawSize || fallback || '1152x1536').toLowerCase().replace(/\*/g, 'x').replace(/\s+/g, '').trim();
  const m = clean.match(/^(\d{3,4})x(\d{3,4})$/);
  if (!m) return fallback;
  const clamp = n => Math.max(256, Math.min(4096, Math.round(n / 8) * 8));
  return `${clamp(Number(m[1]))}x${clamp(Number(m[2]))}`;
}

export function aspectRatioFromSize(sizeStr) {
  const [w, h] = normalizeImageSize(sizeStr).split('x').map(Number);
  return (w && h) ? `${w} / ${h}` : '3 / 4';
}

export function findLastChatImageInfo(charId = runtime.state.activeCharId) {
  const msgs = charId === runtime.state.activeCharId
    ? runtime.state.messages
    : (runtime.state.characters.find(c => c.id === charId)?.messages || []);
  // Only a recent photo counts as "the last image": scanning the whole history made the model
  // attach ref="last" to something the user had long moved on from.
  // Multi-bubble replies (2~4 messages per turn) exhaust 12 messages in 3 turns, so gate by
  // user turns (<= 6) with a 36-message ceiling instead.
  const lowerBound = Math.max(0, msgs.length - 36);
  // Clean the fixed edit prefixes out of the visual summary so the snapshot stays readable.
  const cleanSummary = t => String(t || '')
    .replace(/^基于参考图进行局部修改[，,]?\s*只修改[:：]?\s*/i, '')
    .replace(/^基于参考图进行局部修改[:：]\s*/i, '')
    .replace(/^Edit the reference image locally\.?\s*(?:Keep[^;；.。]*;?\s*)?only change:\s*/i, '')
    .replace(/^Edit the reference image locally[:：]\s*/i, '')
    .replace(/\[你刚才发给对方一张照片[：:][^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  let hitIdx = -1;
  let hitMsg = null;
  let userTurnsSeen = 0;
  for (let i = msgs.length - 1; i >= lowerBound; i--) {
    const m = msgs[i];
    if (m && m.image && !m.imgPending) {
      hitIdx = i;
      hitMsg = m;
      break;
    }
    if (m && m.role === 'user') {
      userTurnsSeen++;
      if (userTurnsSeen > 6) break;
    }
  }
  if (!hitMsg) return null;
  const isEdit = Boolean(hitMsg.imgIsEdit);
  // 连续改图防失忆：最近一张图本身是编辑图时，往前找最近一张非编辑底图，
  // 合成「底图摘要 + 最近修改」，确保连改 2~3 轮后模型仍记得底图穿搭、背景与光线。
  let baseSummary = cleanSummary(hitMsg.imgPrompt);
  let recentChange = '';
  if (isEdit) {
    for (let j = hitIdx - 1; j >= lowerBound; j--) {
      const prev = msgs[j];
      if (prev && prev.image && !prev.imgPending && !prev.imgIsEdit) {
        baseSummary = cleanSummary(prev.imgPrompt).slice(0, 65);
        recentChange = cleanSummary(hitMsg.imgPrompt).slice(0, 45);
        break;
      }
    }
  }
  let summary = recentChange
    ? (baseSummary ? `${baseSummary}；最近修改：${recentChange}` : `最近修改：${recentChange}`)
    : baseSummary;
  summary = summary.slice(0, 110);
  let userTurnsAfter = 0;
  for (let j = hitIdx + 1; j < msgs.length; j++) {
    if (msgs[j]?.role === 'user') userTurnsAfter++;
  }
  return {
    image: hitMsg.image,
    role: hitMsg.role || 'assistant',
    imgPrompt: hitMsg.imgPrompt || '',
    imgSubject: hitMsg.imgSubject || 'auto',
    // v1.4.2 R-01：方括号恢复成改图时要沿用上一张图的尺寸，否则会掉回配置默认值
    size: String(hitMsg.imgSize || '').trim(),
    isUserRef: hitMsg.role === 'user',
    msgsAgo: Math.max(0, msgs.length - 1 - hitIdx),
    turnsAgo: userTurnsAfter,
    isEdit,
    summary
  };
}

export function findLastChatImage(charId = runtime.state.activeCharId) {
  return findLastChatImageInfo(charId)?.image || '';
}

async function ensureCompactImageDataUrl(dataUrl, blob = null, taskOptions = {}) {
  // 与图片渲染入口保持一致；不能把可嗅探为 PNG 的 text/plain 落成不可渲染的 URL。
  const deadlineAt = resolveImageTaskDeadline(taskOptions);
  const match = String(dataUrl || '').match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
  if (!match) throw new Error('生成图片 MIME 或数据格式不支持，稍后可重试领取');
  assertImageTaskActive(deadlineAt, taskOptions);
  if (!blob) {
    const bin = atob(match[2].replace(/\s+/g, ''));
    blob = new Blob([Uint8Array.from(bin, c => c.charCodeAt(0))], { type: match[1] });
  }
  // 无论来源和大小，都先验证；压缩只是优化，失败只能回退已验证的原图。
  await verifyImageBlobDecodable(blob, dataUrl, { ...taskOptions, deadlineAt });
  if (dataUrl.length <= 450000) return dataUrl;
  try {
    const compressed = await awaitImageTask(
      compressImageSrcToJpeg(dataUrl, 1600, 0.88), deadlineAt, taskOptions
    );
    return compressed && compressed.length < dataUrl.length ? compressed : dataUrl;
  } catch (err) {
    if (err?.isCancelled || err?.isTimeout) throw err;
    return dataUrl;
  }
}

async function verifyImageBlobDecodable(blob, dataUrl, taskOptions = {}) {
  const deadlineAt = resolveImageTaskDeadline(taskOptions);
  if (typeof globalThis.createImageBitmap === 'function' && blob && typeof blob.size === 'number') {
    const bmp = await awaitImageTask(
      globalThis.createImageBitmap(blob), deadlineAt, taskOptions, lateBmp => { try { lateBmp?.close?.(); } catch {} }
    );
    const w = bmp?.width || 0;
    const h = bmp?.height || 0;
    bmp?.close?.();
    if (w <= 0 || h <= 0) throw new Error('图片尺寸无效');
    return;
  }
  if (typeof Image !== 'undefined' && dataUrl) {
    const left = assertImageTaskActive(deadlineAt, taskOptions);
    await new Promise((resolve, reject) => {
      const img = new Image();
      let settled = false;
      const done = err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (taskOptions?.signal) taskOptions.signal.removeEventListener('abort', onAbort);
        img.onload = null;
        img.onerror = null;
        if (err) {
          try { img.src = ''; } catch {}
          reject(err);
        } else resolve();
      };
      const onAbort = () => done(imageTaskCancelError());
      if (taskOptions?.signal) taskOptions.signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => done(imageTaskTimeoutError()), Math.min(15000, left));
      img.onerror = () => done(new Error('图片解码失败'));
      img.onload = () => {
        if ((img.naturalWidth || img.width || 0) <= 0 || (img.naturalHeight || img.height || 0) <= 0) {
          done(new Error('图片尺寸无效'));
        } else {
          done(null);
        }
      };
      img.src = dataUrl;
    });
    return;
  }
  throw new Error('当前环境无法验证图片解码');
}

export async function downloadAndCompressImage(url, taskOptions = {}) {
  const deadlineAt = resolveImageTaskDeadline(taskOptions);
  const scoped = { ...taskOptions, deadlineAt };
  if (String(url).startsWith('data:')) {
    return await ensureCompactImageDataUrl(url, null, scoped);
  }
  let res = null;
  try {
    res = await fetchImageTask(url, {}, deadlineAt, scoped);
  } catch (err) {
    if (err?.isCancelled || err?.isTimeout) throw err;
    res = null;
  }
  if (res) {
    if (!res.ok) {
      throw new Error(`图片下载失败 (${res.status})，稍后可重试领取`);
    }
    const blob = await readImageTaskBody(res, 'blob', deadlineAt, scoped);
    if (!blob || (typeof blob.size === 'number' && blob.size === 0)) {
      throw new Error('下载的图片为空，稍后可重试领取');
    }
    const reader = new FileReader();
    const onAbort = () => { try { reader.abort(); } catch {} };
    if (scoped.signal) scoped.signal.addEventListener('abort', onAbort, { once: true });
    let rawDataUrl;
    try {
      rawDataUrl = await awaitImageTask(new Promise((resolve, reject) => {
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('读取图片流失败'));
        reader.onabort = () => reject(imageTaskCancelError());
        reader.readAsDataURL(blob);
      }), deadlineAt, scoped);
    } finally {
      if (scoped.signal) scoped.signal.removeEventListener('abort', onAbort);
    }
    // B09: HTTP 200 返回坏字节时拒绝落盘，保留重试任务而不显示 0x0 死图
    return await ensureCompactImageDataUrl(rawDataUrl, blob, scoped);
  }
  try {
    await verifyImageBlobDecodable(null, url, scoped);
    const compressed = await awaitImageTask(compressImageSrcToJpeg(url, 1600, 0.88, 25000), deadlineAt, scoped);
    return await ensureCompactImageDataUrl(compressed, null, scoped);
  } catch (err) {
    if (err?.isCancelled || err?.isTimeout) throw err;
    throw new Error('生成图片下载或解码失败，稍后可重试领取');
  }
}

export async function fetchWith429Backoff(url, options, maxRetries = 3, baseDelayMs = 8000, shouldStop = null, taskOptions = {}) {
  // One absolute deadline covers requests and every backoff segment. No final sleep can extend it.
  const scoped = { ...taskOptions, shouldStop: shouldStop || taskOptions?.shouldStop || null };
  if (!scoped.signal && options?.signal) scoped.signal = options.signal;
  const deadlineAt = resolveImageTaskDeadline(scoped);
  let lastRes = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    assertImageTaskActive(deadlineAt, scoped);
    const res = await fetchImageTask(url, options, deadlineAt, scoped);
    if (res.status !== 429) return res;
    lastRes = res;
    if (attempt === maxRetries) break;
    // This 429 response will not be consumed; release its external abort listener before sleeping.
    try { res?.__cleanupAbort?.(); } catch {}
    try { const cancelling = res?.body?.cancel?.(); cancelling?.catch?.(() => {}); } catch {}
    const waitTotal = Math.min(30000, baseDelayMs * Math.pow(2, attempt));
    await sleepImageTask(waitTotal, deadlineAt, scoped);
  }
  return lastRes;
}

function getCharImageConfig(charId = runtime.state?.activeCharId) {
  const chars = Array.isArray(runtime.state?.characters) ? runtime.state.characters : [];
  const target = chars.find(c => c && c.id === charId) || null;
  return {
    imageModel: String(target?.imageModel || '').trim(),
    imageTriggerWord: String(target?.imageTriggerWord || '').trim(),
    imageBaseArch: String(target?.imageBaseArch || '').trim()
  };
}

function getCharImageModel(charId = runtime.state?.activeCharId) {
  return getCharImageConfig(charId).imageModel;
}

function hasTriggerTokenInPrompt(promptText, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefix = /^[A-Za-z0-9_]/.test(token) ? '(?:^|[^A-Za-z0-9_])' : '';
  const suffix = /[A-Za-z0-9_]$/.test(token) ? '(?:$|[^A-Za-z0-9_])' : '';
  return new RegExp(`${prefix}${escaped}${suffix}`, 'i').test(promptText);
}

export function applyImageTriggerWord(prompt, triggerWord) {
  const rawPrompt = String(prompt ?? '');
  const cleanTrigger = String(triggerWord || '').trim();
  if (!cleanTrigger) return rawPrompt;
  const tokens = cleanTrigger.split(/[,，]+/).map(t => t.trim()).filter(Boolean);
  if (!tokens.length) return rawPrompt;
  const missing = tokens.filter(tok => !hasTriggerTokenInPrompt(rawPrompt, tok));
  if (!missing.length) return rawPrompt;
  return `${missing.join(', ')},${rawPrompt}`;
}

export function extractModelScopeError(rawText, fallback = '') {
  let parsed = null;
  if (rawText && typeof rawText === 'object') {
    parsed = rawText;
  } else {
    const s = String(rawText || '').trim();
    if (!s) return String(fallback || '').trim().slice(0, 180);
    try {
      parsed = JSON.parse(s);
    } catch {
      return s.slice(0, 180);
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return String(rawText || fallback || '').trim().slice(0, 180);
  }
  const msg = String(
    parsed.message ??
    parsed.Message ??
    parsed.msg ??
    (typeof parsed.error === 'string' ? parsed.error : parsed.error?.message) ??
    (Array.isArray(parsed.errors) ? parsed.errors[0]?.message : parsed.errors?.message) ??
    parsed.error_message ??
    ''
  ).trim();
  const code = String(
    parsed.code ??
    parsed.Code ??
    parsed.error?.code ??
    ''
  ).trim();
  let combined = '';
  if (code && msg) {
    combined = msg.includes(code) ? msg : `${code}: ${msg}`;
  } else {
    combined = msg || code;
  }
  if (!combined) {
    const rawStr = typeof rawText === 'string' ? rawText.trim() : '';
    return (rawStr || String(fallback || '')).trim().slice(0, 180);
  }
  return combined.slice(0, 180);
}

export async function generateImageViaModelScope({ prompt, size, refImg, charId = '', onTaskCreated = null, onMeta = null, shouldStop = null, signal = null, deadlineAt = null }) {
  const scoped = { signal, shouldStop, deadlineAt: resolveImageTaskDeadline({ deadlineAt }) };
  const token = getImageApiKey('modelscope');
  if (!token) throw new Error('未填写魔搭 Access Token');
  assertImageTaskActive(scoped.deadlineAt, scoped);
  const cleanSize = normalizeImageSize(size);
  const charCfg = getCharImageConfig(charId || runtime.state?.activeCharId);
  const charImageModel = charCfg.imageModel;
  const customModel = (runtime.state.settings.msImgCustomModel || '').trim();
  const presetModel = (runtime.state.settings.msImgPreset || runtime.state.settings.imgModel || '').trim() || 'Tongyi-MAI/Z-Image-Turbo';
  // Editing must never inherit a text-to-image custom model: that silently degrades 改图 into 重画.
  // ModelScope editing is locked to Qwen 2.1: it is the only model on that channel that can edit.
  const chosenModel = refImg ? 'Qwen/Qwen-Image-2.1' : (charImageModel || customModel || presetModel);
  const activeTriggerWord = refImg
    ? ''
    : (charImageModel
      ? charCfg.imageTriggerWord
      : (customModel ? String(runtime.state.settings.imgMsTriggerWord || '').trim() : ''));
  const finalPrompt = applyImageTriggerWord(prompt, activeTriggerWord);
  const editRoute = refImg ? 'modelscope_edit' : 't2i';
  onMeta?.({ model: chosenModel, isEdit: Boolean(refImg), route: editRoute, triggerWord: activeTriggerWord });

  const body = {
    model: chosenModel,
    prompt: finalPrompt,
    size: cleanSize
  };
  if (refImg) {
    let safeRef = isMediaRef(refImg) ? (await readMediaAsDataUrl(refImg)) : refImg;
    if (!safeRef || (!String(safeRef).startsWith('data:') && !/^https?:\/\//i.test(String(safeRef)))) {
      // Never post an empty image_url: the server would silently generate a brand-new picture.
      throw new Error('原图读取失败（文件可能已被清理），这次没法改图，请改用「重新生成」');
    }
    if (safeRef.startsWith('data:') && safeRef.length > 2500000) {
      try { safeRef = await awaitImageTask(compressImageSrcToJpeg(safeRef, 1536, 0.9), scoped.deadlineAt, scoped); } catch (err) {
        if (err?.isCancelled || err?.isTimeout) throw err;
      }
    }
    body.image_url = [safeRef];
  }

  const submitRes = await fetchWith429Backoff('https://api-inference.modelscope.cn/v1/images/generations', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-ModelScope-Async-Mode': 'true'
    },
    body: JSON.stringify(body)
  }, 3, 8000, shouldStop, scoped);
  if (!submitRes.ok) {
    const txt = await readImageTaskBody(submitRes, 'text', scoped.deadlineAt, scoped).catch(err => {
      if (err?.isCancelled || err?.isTimeout) throw err;
      return '';
    });
    const detail = extractModelScopeError(txt);
    throw new Error(detail ? `生图提交失败 (${submitRes.status})：${detail}` : `生图提交失败 (${submitRes.status})`);
  }
  const submitJson = await readImageTaskBody(submitRes, 'json', scoped.deadlineAt, scoped);
  assertImageTaskActive(scoped.deadlineAt, scoped);
  const taskId = submitJson?.task_id;
  if (!taskId) throw new Error('魔搭未返回 task_id');
  const pollUrl = `https://api-inference.modelscope.cn/v1/tasks/${taskId}`;
  if (onTaskCreated) onTaskCreated({ taskId, pollUrl, model: chosenModel, route: editRoute, triggerWord: activeTriggerWord });
  return await pollModelScopeTask(taskId, token, OPENAI_IMG_TIMEOUT_MS, false, scoped);
}

export function normalizeOpenAISize(rawSize, modelName = '') {
  const clean = normalizeImageSize(rawSize);
  const hasCustom = Boolean(String(runtime.state?.settings?.imgCustomSize || '').trim());
  if (hasCustom) return clean;
  // Only map to DALL-E 3 fixed buckets for official dall-e-3; custom relays & modern models receive exact WxH
  if (/dall-e-3/i.test(modelName)) {
    const [w, h] = clean.split('x').map(Number);
    if (w === h) return '1024x1024';
    return w > h ? '1792x1024' : '1024x1792';
  }
  return clean;
}

export const OPENAI_IMG_TIMEOUT_MS = 300000;
export const PENDING_IMG_TASK_TTL_MS = 20 * 60 * 1000;
export const DEFAULT_EDIT_MODEL = 'Qwen/Qwen-Image-2.1';

function imageTaskCancelError() {
  return Object.assign(new Error('已放弃这次生成'), { name: 'AbortError', isCancelled: true });
}

function imageTaskTimeoutError() {
  return Object.assign(new Error('生图超时（已等待 300 秒），请稍后再试'), {
    name: 'TimeoutError', isTimeout: true, isStillPending: true
  });
}

function resolveImageTaskDeadline(options = {}, fallbackMs = OPENAI_IMG_TIMEOUT_MS) {
  const explicit = Number(options?.deadlineAt);
  return Number.isFinite(explicit) && explicit > 0 ? explicit : Date.now() + Math.max(0, fallbackMs);
}

function assertImageTaskActive(deadlineAt, options = {}) {
  if (options?.signal?.aborted || options?.shouldStop?.()) throw imageTaskCancelError();
  const left = deadlineAt - Date.now();
  if (left <= 0) throw imageTaskTimeoutError();
  return left;
}

async function fetchImageTask(url, options, deadlineAt, taskOptions = {}) {
  const left = assertImageTaskActive(deadlineAt, taskOptions);
  try {
    const res = await fetchWithTimeout(url, {
      ...options,
      ...(taskOptions?.signal ? { signal: taskOptions.signal } : {})
    }, left);
    try {
      assertImageTaskActive(deadlineAt, taskOptions);
      return res;
    } catch (err) {
      try { res?.__abort?.(); } catch {}
      try { res?.__cleanupAbort?.(); } catch {}
      throw err;
    }
  } catch (err) {
    if (taskOptions?.signal?.aborted || taskOptions?.shouldStop?.()) throw imageTaskCancelError();
    if (err?.isTimeout && Date.now() >= deadlineAt) throw imageTaskTimeoutError();
    throw err;
  }
}

async function readImageTaskBody(res, kind, deadlineAt, taskOptions = {}) {
  const left = assertImageTaskActive(deadlineAt, taskOptions);
  let timer = null;
  let onAbort = null;
  const guard = new Promise((_, reject) => {
    onAbort = () => {
      try { res?.__abort?.(); } catch {}
      reject(imageTaskCancelError());
    };
    if (taskOptions?.signal) taskOptions.signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      try { res?.__abort?.(); } catch {}
      reject(imageTaskTimeoutError());
    }, left);
  });
  try {
    // The outer guard also works for controlled Response-like objects which do not implement abort.
    const value = await Promise.race([readResponseBodyWithDeadline(res, kind, left), guard]);
    assertImageTaskActive(deadlineAt, taskOptions);
    return value;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort && taskOptions?.signal) taskOptions.signal.removeEventListener('abort', onAbort);
  }
}

function sleepImageTask(ms, deadlineAt, taskOptions = {}) {
  const left = assertImageTaskActive(deadlineAt, taskOptions);
  return new Promise((resolve, reject) => {
    let timer = null;
    let poll = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      if (taskOptions?.signal) taskOptions.signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => { cleanup(); reject(imageTaskCancelError()); };
    if (taskOptions?.signal) taskOptions.signal.addEventListener('abort', onAbort, { once: true });
    if (taskOptions?.shouldStop) {
      poll = setInterval(() => {
        if (!taskOptions.shouldStop()) return;
        cleanup();
        reject(imageTaskCancelError());
      }, 50);
    }
    timer = setTimeout(() => {
      cleanup();
      if (ms >= left || Date.now() >= deadlineAt) reject(imageTaskTimeoutError());
      else resolve();
    }, Math.min(ms, left));
  });
}

async function awaitImageTask(promise, deadlineAt, taskOptions = {}, onLateValue = null) {
  const left = assertImageTaskActive(deadlineAt, taskOptions);
  const watched = Promise.resolve(promise);
  let settled = false;
  let timer = null;
  let onAbort = null;
  watched.then(value => { if (settled && onLateValue) onLateValue(value); }, () => {});
  const guard = new Promise((_, reject) => {
    onAbort = () => reject(imageTaskCancelError());
    if (taskOptions?.signal) taskOptions.signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => reject(imageTaskTimeoutError()), left);
  });
  try {
    const value = await Promise.race([watched, guard]);
    assertImageTaskActive(deadlineAt, taskOptions);
    return value;
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
    if (onAbort && taskOptions?.signal) taskOptions.signal.removeEventListener('abort', onAbort);
  }
}

const imageTaskControllers = new Map();
function registerImageTaskController(epoch, charId, placeholderId) {
  const key = `${epoch}:${charId}:${placeholderId}`;
  const context = { key, charId, placeholderId, controller: new AbortController() };
  imageTaskControllers.set(key, context);
  return context;
}
function releaseImageTaskController(context) {
  if (context && imageTaskControllers.get(context.key) === context) imageTaskControllers.delete(context.key);
}
function abortImageTaskControllers(charId, placeholderId) {
  for (const context of imageTaskControllers.values()) {
    if (context.charId === charId && context.placeholderId === placeholderId) {
      try { context.controller.abort(); } catch {}
    }
  }
}
registerLibraryEpochListener(() => {
  for (const context of imageTaskControllers.values()) {
    try { context.controller.abort(); } catch {}
  }
});
// Appended to every edit request so the model keeps the original composition instead of re-rolling
export const EDIT_PROMPT_PREFIX = '基于参考图进行局部修改，保持原图人物五官、发型、主体与构图不变，只修改：';
export const EDIT_PROMPT_PREFIX_EN = 'Edit the reference image locally. Keep the same person, face, hairstyle, subject and composition; only change: ';

export function getImageEditModel(fallbackToDefault = true) {
  const s = runtime.state.settings || {};
  const explicit = String(s.imgEditModel || '').trim();
  if (explicit) return explicit;
  return fallbackToDefault ? DEFAULT_EDIT_MODEL : '';
}

// v1.1.0 按通道分判的生图提示词语言：'auto' 时按实际生效模型名的英文偏好特征判断，
// 魔搭改图锁定 Qwen/Qwen-Image-2.1（中文），其余默认中文。
const IMG_LANG_EN_MODEL_RE = /(flux|krea|sdxl|sd3|dall-e|kontext|imagen|ideogram|midjourney|juggernaut)/i;

export function resolveImagePromptLang(isEdit = false, charId = runtime.state?.activeCharId) {
  const s = runtime.state.settings || {};
  const forced = String(s.imgPromptLang || 'auto');
  if (forced === 'zh') return 'zh';
  if (forced === 'en') return 'en';
  const charCfg = getCharImageConfig(charId);
  const charImageModel = !isEdit ? charCfg.imageModel : '';
  if (s.imgProvider === 'modelscope') {
    // 改图固定走 Qwen；文生图架构必须和实际选中的模型同槽，角色不能借用全局 LoRA 架构。
    if (isEdit) return 'zh';
    const customModel = String(s.msImgCustomModel || '').trim();
    const baseArch = String(charImageModel ? charCfg.imageBaseArch : (customModel ? s.imgMsBaseArch || '' : '')).trim().toUpperCase();
    if (baseArch) {
      // 按架构码精确匹配（含 SD_XL 的下划线），不被中文底模 LoRA 的仓库名误导。
      return /^(?:FLUX_[12]|FLUX1_(?:DEV|KONTEXT)|FLUX2_(?:DEV|KLEIN_(?:BASE_)?[49]B)|SD_XL|SD_1_5|SD_3|KREA_2(?:_TURBO)?|IDEOGRAM_4(?:_FP8_IMAGE)?)$/.test(baseArch) ? 'en' : 'zh';
    }
    const model = String(charImageModel || customModel || s.msImgPreset || s.imgModel || '').trim();
    return IMG_LANG_EN_MODEL_RE.test(model) ? 'en' : 'zh';
  }
  const model = isEdit
    ? String(getImageEditModel(false) || s.openaiImgModel || s.imgModel || '').trim()
    : String(charImageModel || s.openaiImgModel || s.imgModel || '').trim();
  return IMG_LANG_EN_MODEL_RE.test(model) ? 'en' : 'zh';
}

// Edit size must follow the source image, scaled into the range the API accepts.
export function fitEditSize(width, height) {
  let w = Number(width) || 0;
  let h = Number(height) || 0;
  if (w < 64 || h < 64) return '';
  const maxSide = 2048;
  if (w > maxSide || h > maxSide) {
    if (w >= h) {
      h = Math.round((h * maxSide) / w);
      w = maxSide;
    } else {
      w = Math.round((w * maxSide) / h);
      h = maxSide;
    }
  }
  const snap = v => Math.max(256, Math.min(4096, Math.round(v / 8) * 8));
  return `${snap(w)}x${snap(h)}`;
}

function hasOpenAIImageResultField(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const firstData = Array.isArray(payload.data) ? payload.data[0] : null;
  if (firstData?.b64_json || payload.b64_json || payload.result?.b64_json) return true;
  const candidates = [
    firstData?.url, payload.url, payload.image_url,
    Array.isArray(payload.output_images) ? payload.output_images[0] : null,
    Array.isArray(payload.images) ? (payload.images[0]?.url || payload.images[0]) : null,
    Array.isArray(payload.result?.images) ? (payload.result.images[0]?.url || payload.result.images[0]) : null,
    Array.isArray(payload.output) ? (payload.output[0]?.url || payload.output[0]) : null,
    payload.data?.url, payload.data?.image_url
  ];
  return candidates.some(u => typeof u === 'string' && /^(https?:|data:image\/)/i.test(u.trim()));
}

export async function extractOpenAIImageResult(payload, taskOptions = {}) {
  if (!payload || typeof payload !== 'object') return '';
  const scoped = { ...taskOptions, deadlineAt: resolveImageTaskDeadline(taskOptions) };
  const firstData = Array.isArray(payload.data) ? payload.data[0] : null;
  const rawB64 = firstData?.b64_json || payload.b64_json || payload.result?.b64_json;
  if (rawB64) {
    const clean = String(rawB64).trim();
    const rawDataUrl = clean.startsWith('data:')
      ? clean
      : `data:${clean.startsWith('/9j/') ? 'image/jpeg' : (clean.startsWith('UklGR') ? 'image/webp' : 'image/png')};base64,${clean}`;
    return await ensureCompactImageDataUrl(rawDataUrl, null, scoped);
  }
  const candidates = [
    firstData?.url,
    payload.url,
    payload.image_url,
    Array.isArray(payload.output_images) ? payload.output_images[0] : null,
    Array.isArray(payload.images) ? (payload.images[0]?.url || payload.images[0]) : null,
    Array.isArray(payload.result?.images) ? (payload.result.images[0]?.url || payload.result.images[0]) : null,
    Array.isArray(payload.output) ? (payload.output[0]?.url || payload.output[0]) : null,
    payload.data?.url,
    payload.data?.image_url
  ];
  const hitUrl = candidates.find(u => typeof u === 'string' && /^(https?:|data:image\/)/i.test(u.trim()));
  if (hitUrl) {
    return await downloadAndCompressImage(hitUrl.trim(), scoped);
  }
  return '';
}

export function normalizeOpenAIImageBase(rawBase) {
  const raw = String(rawBase || '').trim();
  if (!raw) return '';
  try {
    const pageBase = String(globalThis.document?.baseURI || globalThis.location?.href || '').trim();
    const url = pageBase ? new URL(raw, pageBase) : new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.href;
  } catch {
    return '';
  }
}

function joinOpenAIImageEndpoint(base, path) {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${String(path || '').replace(/^\/+/, '')}`;
  url.hash = '';
  return url.href;
}

function getOpenAITrustedOrigin(base) {
  const normalized = normalizeOpenAIImageBase(base);
  if (!normalized) return '';
  try {
    const url = new URL(normalized);
    return (url.protocol === 'http:' || url.protocol === 'https:') ? url.origin : '';
  } catch {
    return '';
  }
}

export function resolvePollUrl(rawUrl, base) {
  const s = String(rawUrl || '').trim();
  const normalizedBase = normalizeOpenAIImageBase(base);
  if (!s || !normalizedBase) return '';
  try {
    let resolved;
    if (/^https?:\/\//i.test(s)) {
      resolved = new URL(s);
    } else {
      const baseUrl = new URL(normalizedBase);
      baseUrl.pathname = `${baseUrl.pathname.replace(/\/+$/, '')}/`;
      resolved = new URL(s, baseUrl);
    }
    return (resolved.protocol === 'http:' || resolved.protocol === 'https:') ? resolved.href : '';
  } catch {
    return '';
  }
}

const IMG_MIME_EXT = { 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/jpeg': 'jpg', 'image/jpg': 'jpg' };

function mimeToExt(mime) {
  const key = String(mime || '').toLowerCase().split(';')[0].trim();
  return IMG_MIME_EXT[key] || 'jpg';
}

// Decode data URLs in plain JS: fetch('data:...') is unreliable on some Android WebViews (it can
// fail with no usable error), and the old path hard-coded a .jpg filename for every format.
export async function imageSrcToBlob(srcUrl, taskOptions = {}) {
  const deadlineAt = resolveImageTaskDeadline(taskOptions);
  const scoped = { ...taskOptions, deadlineAt };
  let safeSrc = String(srcUrl || '').trim();
  if (isMediaRef(safeSrc)) safeSrc = await readMediaAsDataUrl(safeSrc);
  if (!safeSrc) throw new Error('原图读取失败，无法改图');
  if (safeSrc.startsWith('data:') && safeSrc.length > 2500000) {
    try { safeSrc = await compressImageSrcToJpeg(safeSrc, 1536, 0.9); } catch {}
  }
  if (safeSrc.startsWith('data:')) {
    const m = safeSrc.match(/^data:([^;,]*)(;base64)?,([\s\S]*)$/i);
    if (!m) throw new Error('原图读取失败，无法改图');
    const mime = (m[1] || 'image/jpeg').trim() || 'image/jpeg';
    const payload = m[3] || '';
    let bytes;
    try {
      if (m[2]) {
        const bin = atob(payload.replace(/\s+/g, ''));
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else {
        bytes = new TextEncoder().encode(decodeURIComponent(payload));
      }
    } catch {
      throw new Error('原图读取失败，无法改图');
    }
    if (!bytes.length) throw new Error('原图读取失败，无法改图');
    return { blob: new Blob([bytes], { type: mime }), dataOrUrl: safeSrc, ext: mimeToExt(mime) };
  }
  let res;
  try { res = await fetchImageTask(safeSrc, {}, deadlineAt, scoped); } catch (err) {
    if (err?.isCancelled || err?.isTimeout) throw err;
    throw new Error('原图读取失败，无法改图');
  }
  if (!res.ok) throw new Error('原图读取失败，无法改图');
  const blob = await readImageTaskBody(res, 'blob', deadlineAt, scoped);
  return { blob, dataOrUrl: safeSrc, ext: mimeToExt(blob.type) };
}

export async function generateImageViaOpenAI({ prompt, size, refImg, charId = '', onTaskCreated = null, onMeta = null, shouldStop = null, signal = null, deadlineAt = null }) {
  const key = getImageApiKey('openai');
  const rawBase = (runtime.state.settings.imgBaseUrl || runtime.state.settings.baseUrl || '').trim();
  const base = normalizeOpenAIImageBase(rawBase);
  const trustedOrigin = getOpenAITrustedOrigin(base);
  const charCfg = getCharImageConfig(charId || runtime.state?.activeCharId);
  const charImageModel = charCfg.imageModel;
  const t2iModel = (runtime.state.settings.openaiImgModel || runtime.state.settings.imgModel || '').trim();
  // Edits may use a dedicated model; an empty imgEditModel means "reuse the normal image model"
  // (never the ModelScope default that getImageEditModel() falls back to).
  const model = refImg ? (getImageEditModel(false) || t2iModel) : (charImageModel || t2iModel);
  const activeTriggerWord = (!refImg && charImageModel) ? String(charCfg.imageTriggerWord || '').trim() : '';
  const t2iPrompt = activeTriggerWord
    ? applyImageTriggerWord(prompt, activeTriggerWord)
    : prompt;
  if (!key || !base || !trustedOrigin || !model) throw new Error('生图接口 Base URL、Key 或模型未填完整/无效');

  const deadline = resolveImageTaskDeadline({ deadlineAt });
  const scoped = { signal, shouldStop, deadlineAt: deadline };
  assertImageTaskActive(deadline, scoped);
  const cleanSize = normalizeOpenAISize(size, model);
  const authHeaders = {
    'Authorization': `Bearer ${key}`
  };

  const postWithDeadline = async (endpoint, headers, body) => fetchImageTask(endpoint, {
    method: 'POST',
    headers,
    body
  }, deadline, scoped);

  let res = null;
  let editRoute = refImg ? 'edits' : 't2i';
  // v1.1.0：按 baseUrl+model 读取生图接口能力缓存，命中已知兼容缺口时首包直接绕开
  const compat = getImgCompatEntry(base, model) || {};
  const jsonHeaders = { ...authHeaders, 'Content-Type': 'application/json' };
  if (refImg) {
    // Never swallow this: skipping /images/edits silently is exactly what turned 改图 into 重画.
    const refData = await imageSrcToBlob(refImg, scoped);
    const buildEditForm = ({ includeFmt = true, sizeValue = cleanSize } = {}) => {
      const fd = new FormData();
      fd.append('model', model);
      fd.append('prompt', prompt);
      if (sizeValue) fd.append('size', sizeValue);
      fd.append('n', '1');
      fd.append('image', refData.blob, `reference.${refData.ext || 'jpg'}`);
      if (includeFmt) fd.append('response_format', 'b64_json');
      return fd;
    };
    // /images/generations JSON 回退路由：兼容没有 /images/edits、或仅收 JSON 的自部署网关
    const runGenerationsEditFallback = async () => {
      let safeRef = refData.dataOrUrl;
      if (isMediaRef(safeRef)) safeRef = await readMediaAsDataUrl(safeRef);
      if (!safeRef || (!String(safeRef).startsWith('data:') && !/^https?:\/\//i.test(String(safeRef)))) {
        throw new Error('原图读取失败（文件可能已被清理），这次没法改图，请改用「重新生成」');
      }
      if (safeRef.startsWith('data:') && safeRef.length > 2500000) {
        try { safeRef = await compressImageSrcToJpeg(safeRef, 1536, 0.9); } catch {}
      }
      const editJsonBody = {
        model,
        prompt,
        n: 1,
        image: safeRef,
        image_url: safeRef
      };
      // 首包即复用缓存结论：已知不接受 response_format / size 的端点不再白跑一次 400
      if (!compat.noResponseFormat) editJsonBody.response_format = 'b64_json';
      if (!compat.noEditSize && cleanSize) editJsonBody.size = cleanSize;
      let r = await postWithDeadline(joinOpenAIImageEndpoint(base, 'images/generations'), jsonHeaders, JSON.stringify(editJsonBody));
      let fallbackErrText = '';
      // v1.5.0 P1-9：支持 response_format + size 组合剥离（最多 2 轮探测，与 /images/edits 对齐）
      for (let fbAttempt = 0; fbAttempt < 2 && !r.ok && (r.status === 400 || r.status === 422); fbAttempt++) {
        fallbackErrText = await readImageTaskBody(r, 'text', deadline, scoped).catch(err => { if (err?.isCancelled || err?.isTimeout) throw err; return ''; });
        const fmtIssue = Boolean(editJsonBody.response_format) &&
          /response_format|unknown[_ ]field|extra[_ ]inputs|unrecognized|unsupported/i.test(fallbackErrText);
        const sizeIssue = Boolean(editJsonBody.size) &&
          /size|resolution|dimension|width|height|尺寸|像素/i.test(fallbackErrText);
        if (!fmtIssue && !sizeIssue) {
          throw new Error(`改图请求失败 (${r.status}) ${fallbackErrText.slice(0, 100)}`);
        }
        if (fmtIssue) {
          delete editJsonBody.response_format;
          updateImgCompatEntry(base, model, { noResponseFormat: true });
        }
        if (sizeIssue) {
          delete editJsonBody.size;
          updateImgCompatEntry(base, model, { noEditSize: true });
        }
        r = await postWithDeadline(joinOpenAIImageEndpoint(base, 'images/generations'), jsonHeaders, JSON.stringify(editJsonBody));
      }
      if (!r.ok) {
        // The body above may already be consumed: reading it twice used to surface an empty error.
        const t = r.bodyUsed ? fallbackErrText : await readImageTaskBody(r, 'text', deadline, scoped).catch(err => { if (err?.isCancelled || err?.isTimeout) throw err; return ''; });
        throw new Error(`改图请求失败 (${r.status}) ${t.slice(0, 100)}`);
      }
      editRoute = 'generations_fallback';
      updateImgCompatEntry(base, model, { editsUseJsonFallback: true });
      return r;
    };

    if (compat.editsUseJsonFallback) {
      // 缓存捷径：该端点已知仅收 JSON，直接走 generations 回退；捷径报错则删除缓存键回落标准探测流程
      try {
        res = await runGenerationsEditFallback();
      } catch (err) {
        if (err?.isCancelled || err?.isTimeout) throw err;
        deleteImgCompatEntry(base, model);
        res = null;
      }
    }

    if (!res) {
      let includeFmt = !compat.noResponseFormat;
      let sizeValue = compat.noEditSize ? '' : cleanSize;
      const usedCachedShortcut = !includeFmt || (compat.noEditSize && Boolean(cleanSize));
      let retries = 0;
      res = await postWithDeadline(joinOpenAIImageEndpoint(base, 'images/edits'), authHeaders, buildEditForm({ includeFmt, sizeValue }));
      if (!res.ok && usedCachedShortcut) {
        // 缓存捷径报错：删除该键并回落标准探测流程
        deleteImgCompatEntry(base, model);
        includeFmt = true;
        sizeValue = cleanSize;
        res = await postWithDeadline(joinOpenAIImageEndpoint(base, 'images/edits'), authHeaders, buildEditForm({ includeFmt, sizeValue }));
      }
      let fmtFlagged = false;
      let sizeFlagged = false;
      while (!res.ok && (res.status === 400 || res.status === 422) && retries < 2) {
        const errText = await readImageTaskBody(res, 'text', deadline, scoped).catch(err => { if (err?.isCancelled || err?.isTimeout) throw err; return ''; });
        const fmtIssue = includeFmt && /response_format|unknown[_ ]field|extra[_ ]inputs|unrecognized|additional[_ ]properties|not[_ ]allowed/i.test(errText);
        const sizeIssue = Boolean(sizeValue) && /size|resolution|dimension|width|height|尺寸|像素/i.test(errText);
        if (fmtIssue) { includeFmt = false; fmtFlagged = true; }
        else if (sizeIssue) { sizeValue = ''; sizeFlagged = true; } // let the server use its own size for this edit
        else throw new Error(`改图请求失败 (${res.status}) ${errText.slice(0, 100)}`);
        retries++;
        res = await postWithDeadline(joinOpenAIImageEndpoint(base, 'images/edits'), authHeaders, buildEditForm({ includeFmt, sizeValue }));
      }
      // 探测结论写回缓存，下次同端点同模型首包直接绕开已知缺口
      if (fmtFlagged) updateImgCompatEntry(base, model, { noResponseFormat: true });
      if (sizeFlagged) updateImgCompatEntry(base, model, { noEditSize: true });
      if (!res.ok) {
        if (res.status === 404 || res.status === 405 || res.status === 415 || res.status === 501) {
          // 404/405/501 = 无 edits 端点；415 = 仅收 JSON 的自部署开源改图网关。
          // 统一回落 JSON generations，且仍携带参考图；其他错误原样抛出，绝不静默降级为无图重画。
          res = await runGenerationsEditFallback();
        } else {
          const t = await readImageTaskBody(res, 'text', deadline, scoped).catch(err => { if (err?.isCancelled || err?.isTimeout) throw err; return ''; });
          throw new Error(`改图请求失败 (${res.status}) ${t.slice(0, 100)}`);
        }
      }
    }
  } else {
    const reqBody = {
      model,
      prompt: t2iPrompt,
      size: cleanSize,
      n: 1,
      response_format: 'b64_json'
    };
    const usedFmtShortcut = Boolean(compat.noResponseFormat);
    if (usedFmtShortcut) delete reqBody.response_format;
    res = await postWithDeadline(joinOpenAIImageEndpoint(base, 'images/generations'), jsonHeaders, JSON.stringify(reqBody));
    if (!res.ok && usedFmtShortcut) {
      // 缓存捷径报错：删除该键并回落标准探测流程（带 response_format 重试）
      deleteImgCompatEntry(base, model);
      const stdBody = { model, prompt: t2iPrompt, size: cleanSize, n: 1, response_format: 'b64_json' };
      res = await postWithDeadline(joinOpenAIImageEndpoint(base, 'images/generations'), jsonHeaders, JSON.stringify(stdBody));
    }
    if (!res.ok && (res.status === 400 || res.status === 422)) {
      const errText = await readImageTaskBody(res, 'text', deadline, scoped).catch(err => { if (err?.isCancelled || err?.isTimeout) throw err; return ''; });
      if (/response_format|unknown[_ ]field|extra[_ ]inputs|unrecognized|unsupported/i.test(errText)) {
        const fallbackBody = { model, prompt: t2iPrompt, size: cleanSize, n: 1 };
        res = await postWithDeadline(joinOpenAIImageEndpoint(base, 'images/generations'), jsonHeaders, JSON.stringify(fallbackBody));
        if (res.ok) updateImgCompatEntry(base, model, { noResponseFormat: true });
      } else {
        throw new Error(`生图请求失败 (${res.status}) ${errText.slice(0, 80)}`);
      }
    }
  }

  if (!res.ok) {
    const txt = await readImageTaskBody(res, 'text', deadline, scoped).catch(err => { if (err?.isCancelled || err?.isTimeout) throw err; return ''; });
    throw new Error(`生图请求失败 (${res.status}) ${txt.slice(0, 80)}`);
  }

  const json = await readImageTaskBody(res, 'json', deadline, scoped);
  assertImageTaskActive(deadline, scoped);

  // Register a real recoverable task before touching an immediate image. A bare synchronous response
  // id is not a task protocol unless it is accompanied by an async status or explicit poll URL.
  const rawStatus = String(json?.status || json?.task_status || json?.state || json?.data?.status || '').toLowerCase();
  if (/^(failed|fail|error|cancelled|canceled|rejected)$/.test(rawStatus)) {
    throw new Error(`生图失败：${String(json?.error?.message || json?.message || rawStatus).slice(0, 100)}`);
  }
  const rawExplicitPoll = json?.status_url || json?.result_url || json?.poll_url || json?.urls?.get || json?.data?.status_url;
  const explicitPoll = resolvePollUrl(rawExplicitPoll, base);
  const protocolTaskId = String(
    json?.task_id || json?.job_id ||
    json?.data?.task_id || json?.data?.job_id || json?.data?.id || ''
  ).trim();
  const requestId = String(json?.request_id || json?.data?.request_id || '').trim();
  const hasAsyncStatus = /^(pending|processing|running|queued|submitted|created|waiting|in[_ -]?progress)$/.test(rawStatus);
  const taskId = protocolTaskId
    || ((rawExplicitPoll || hasAsyncStatus) ? requestId : '')
    || ((rawExplicitPoll || rawStatus) ? String(json?.id || '').trim() : '');
  const candidateUrls = [...new Set([
    explicitPoll,
    taskId ? joinOpenAIImageEndpoint(base, `images/tasks/${encodeURIComponent(taskId)}`) : '',
    taskId ? joinOpenAIImageEndpoint(base, `tasks/${encodeURIComponent(taskId)}`) : '',
    taskId ? joinOpenAIImageEndpoint(base, `images/generations/${encodeURIComponent(taskId)}`) : ''
  ].filter(url => {
    if (!url || !trustedOrigin) return false;
    try { return new URL(url).origin === trustedOrigin; } catch { return false; }
  }))];
  const recoverableTaskId = taskId || (explicitPoll && candidateUrls.includes(explicitPoll) ? explicitPoll : '');
  if (onTaskCreated && recoverableTaskId && candidateUrls.length) {
    onTaskCreated({
      taskId: recoverableTaskId,
      pollUrl: explicitPoll && candidateUrls.includes(explicitPoll) ? explicitPoll : candidateUrls[0],
      candidateUrls,
      model,
      route: editRoute,
      triggerWord: activeTriggerWord
    });
  }

  const directDataUrl = await extractOpenAIImageResult(json, scoped);
  assertImageTaskActive(deadline, scoped);
  if (directDataUrl) {
    onMeta?.({ model, isEdit: Boolean(refImg), route: editRoute, triggerWord: activeTriggerWord });
    return directDataUrl;
  }
  if (!candidateUrls.length || !recoverableTaskId) {
    throw new Error('接口未返回图片数据或异步任务 ID');
  }

  onMeta?.({ model, isEdit: Boolean(refImg), route: editRoute, triggerWord: activeTriggerWord });
  return await pollOpenAIImageTask({
    candidateUrls,
    key,
    timeoutMs: Math.max(0, deadline - Date.now()),
    deadlineAt: deadline,
    signal,
    shouldStop,
    trustedOrigin,
    onActiveUrl: u => {
      // Retain every trusted fallback; validating one route must not irreversibly narrow recovery.
      if (!shouldStop?.() && !signal?.aborted && onTaskCreated) {
        onTaskCreated({ taskId: recoverableTaskId, pollUrl: u, candidateUrls, model, route: editRoute, triggerWord: activeTriggerWord });
      }
    }
  });
}

let imgTaskChain = Promise.resolve();
const inFlightPlaceholders = new Set();
const RESUME_MAX_PARALLEL = 3;
const RESUME_COOLDOWN_MS = 12000;
let resumeRunning = 0;
let lastResumeAt = 0;

// Wall-clock deadlines are wrong on Android: the WebView freezes timers and drops sockets when the
// app goes background, so a normally-fast 30s wait can look like a 300s timeout. Pause the budget
// while hidden and resume it when the user comes back.
function waitWhileHidden(taskOptions = {}) {
  const deadlineAt = resolveImageTaskDeadline(taskOptions);
  assertImageTaskActive(deadlineAt, taskOptions);
  if (typeof document === 'undefined' || !document.hidden) return Promise.resolve(0);
  const left = deadlineAt - Date.now();
  return new Promise((resolve, reject) => {
    let timer = null;
    let poll = null;
    const cleanup = () => {
      document.removeEventListener('visibilitychange', onVisibility);
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      if (taskOptions?.signal) taskOptions.signal.removeEventListener('abort', onAbort);
    };
    const onVisibility = () => {
      if (!document.hidden) { cleanup(); resolve(0); }
    };
    const onAbort = () => { cleanup(); reject(imageTaskCancelError()); };
    document.addEventListener('visibilitychange', onVisibility);
    if (taskOptions?.signal) taskOptions.signal.addEventListener('abort', onAbort, { once: true });
    if (taskOptions?.shouldStop) {
      poll = setInterval(() => {
        if (!taskOptions.shouldStop()) return;
        cleanup();
        reject(imageTaskCancelError());
      }, 50);
    }
    // Background visibility no longer extends the task's absolute deadline.
    timer = setTimeout(() => { cleanup(); reject(imageTaskTimeoutError()); }, left);
  });
}

// v1.3.3 D-2：数组被 filter 重建后，必须把角色当前分支的 messages 重新指向新数组，
// 否则切一次分支再切回来，这次清理/替换的结果就全丢了。
// 放在本文件而不是复用 ui-v1 的 syncActiveBranchMessages，是为了避免 image-gen ⇄ ui-v1 循环依赖。
function rebindActiveBranch(msgs, charId) {
  const targetId = charId || runtime.state.activeCharId;
  const char = (runtime.state.characters || []).find(c => c && c.id === targetId);
  if (!char || !Array.isArray(char.branches) || !char.branches.length) return;
  const ab = char.branches.find(b => b && b.id === char.activeBranchId) || char.branches[0];
  if (ab) ab.messages = msgs;
}

// v1.5.0 P1-3：生图期间用户可能切换分支，占位消息必须跨主消息列表与所有分支查找，
// 避免找不到 placeholderId 时把成品图丢弃、原分支永久留骨架屏。
function findMessagesAcrossBranches(charId, msgId) {
  const hits = [];
  const seenLists = new Set();
  const isCurrentChar = runtime.state.activeCharId === charId;
  const char = (runtime.state.characters || []).find(c => c && c.id === charId);
  const checkList = (list, isCur) => {
    if (!Array.isArray(list) || seenLists.has(list)) return;
    seenLists.add(list);
    const idx = list.findIndex(m => m && m.id === msgId);
    if (idx >= 0) hits.push({ char, msgs: list, idx, isCurrentView: isCur });
  };
  if (isCurrentChar && Array.isArray(runtime.state.messages)) {
    checkList(runtime.state.messages, true);
  }
  if (char && Array.isArray(char.messages)) {
    checkList(char.messages, isCurrentChar && runtime.state.messages === char.messages);
  }
  if (char && Array.isArray(char.branches)) {
    for (const br of char.branches) {
      if (!br || !Array.isArray(br.messages)) continue;
      checkList(br.messages, isCurrentChar && runtime.state.messages === br.messages);
    }
  }
  return hits;
}

function findMessageAcrossBranches(charId, msgId) {
  return findMessagesAcrossBranches(charId, msgId)[0] || null;
}

export function hasMessageInOtherBranch(charId, msgId) {
  const char = (runtime.state.characters || []).find(c => c && c.id === charId);
  if (!char) return false;
  const curList = runtime.state.activeCharId === charId ? runtime.state.messages : null;
  if (Array.isArray(char.messages) && char.messages !== curList && char.messages.some(m => m && m.id === msgId)) {
    return true;
  }
  if (Array.isArray(char.branches)) {
    for (const br of char.branches) {
      if (br && Array.isArray(br.messages) && br.messages !== curList && br.messages.some(m => m && m.id === msgId)) {
        return true;
      }
    }
  }
  return false;
}

export function replaceImagePlaceholder(charId, placeholderId, finalDataUrl, imgPrompt = '', imgMeta = null) {
  const hits = findMessagesAcrossBranches(charId, placeholderId);
  const isCurrent = hits.some(h => h.isCurrentView) || (!hits.length && runtime.state.activeCharId === charId);
  let finalMsg = null;
  for (const hit of hits) {
    const { msgs, idx } = hit;
    if (finalDataUrl) {
      finalMsg = {
        id: placeholderId,
        role: 'assistant',
        image: finalDataUrl,
        imgPrompt: String(imgPrompt || '').slice(0, 600),
        imgSize: String(imgMeta?.size || '').trim() || undefined,
        imgSubject: String(imgMeta?.subject || '').trim() || undefined,
        imgModel: String(imgMeta?.imgModel || '').trim() || undefined,
        imgIsEdit: imgMeta?.imgIsEdit === undefined ? undefined : Boolean(imgMeta.imgIsEdit),
        imgRoute: String(imgMeta?.imgRoute || '').trim() || undefined,
        imgTriggerWord: String(imgMeta?.imgTriggerWord || '').trim() || undefined,
        text: '',
        createdAt: Date.now()
      };
      // 每个分支副本各自独立对象，避免后续跨分支编辑互相串改
      msgs[idx] = { ...finalMsg };
    } else {
      msgs.splice(idx, 1);
    }
  }
  if (isCurrent) {
    const chatScroll = document.getElementById('chatScroll');
    const row = chatScroll?.querySelector(`[data-pending-id="${placeholderId}"]`);
    if (row) {
      const nearBottom = chatScroll ? (chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 260) : false;
      if (finalDataUrl) {
        const miniChar = escapeHtml((runtime.state.settings.name || '林澈').slice(-1));
        const fresh = _hooks.createMsgRowElement?.(finalMsg || { id: placeholderId, role: 'assistant', image: finalDataUrl, text: '' }, miniChar);
        if (fresh) {
          row.replaceWith(fresh);
          if (nearBottom) _hooks.scrollChatBottom?.();
        }
      } else {
        row.remove();
      }
    }
  }
  scheduleSave({ charId });
}

export function upsertPendingImageTask(record) {
  if (!record || !record.placeholderId || !record.taskId) return;
  const state = runtime.state;
  if (!Array.isArray(state.pendingImageTasks)) state.pendingImageTasks = [];
  const idx = state.pendingImageTasks.findIndex(t => t && t.placeholderId === record.placeholderId && t.charId === record.charId);
  const previous = idx >= 0 ? state.pendingImageTasks[idx] : null;
  const sameTask = previous && previous.taskId === record.taskId && previous.provider === record.provider && previous.model === (record.model || '');
  const next = {
    placeholderId: record.placeholderId,
    charId: record.charId,
    provider: record.provider,
    taskId: record.taskId,
    pollUrl: record.pollUrl || '',
    candidateUrls: Array.isArray(record.candidateUrls) ? record.candidateUrls : (record.pollUrl ? [record.pollUrl] : []),
    prompt: String(record.prompt || '').slice(0, 600),
    size: record.size || '',
    subject: record.subject || 'auto',
    model: record.model || '',
    // 只快照本次请求实际使用的触发词；旧任务缺字段也不能读取当前角色/全局的新配置。
    triggerWord: record.isIdentityRef || record.isEdit || record.refImg || record.route === 'identity_ref'
      ? ''
      : String(record.triggerWord === undefined && sameTask ? previous.triggerWord || '' : record.triggerWord || '').trim().slice(0, 160),
    // Background claim re-reads this record to label the image, so the generation route and
    // whether it was an edit must survive the save (storing the raw reference image would bloat it).
    route: record.route || '',
    isEdit: record.isEdit !== undefined ? Boolean(record.isEdit) : (Boolean(record.refImg) && !record.isIdentityRef),
    createdAt: Number(record.createdAt) || Date.now()
  };
  const savedTask = sameTask ? { ...previous, ...next } : next;
  if (idx >= 0) state.pendingImageTasks[idx] = savedTask;
  else state.pendingImageTasks.push(savedTask);
  // scheduleSave first: if a write is already in flight it flags a follow-up write, so the task
  // record can never be dropped by save coalescing.
  scheduleSave();
  void flushSaveNow({ force: true });
  return savedTask;
}

export function removePendingImageTask(placeholderId, charId = null) {
  const state = runtime.state;
  if (!Array.isArray(state.pendingImageTasks)) return;
  const before = state.pendingImageTasks.length;
  state.pendingImageTasks = state.pendingImageTasks.filter(t => t && (t.placeholderId !== placeholderId || (charId !== null && t.charId !== charId)));
  if (state.pendingImageTasks.length !== before) scheduleSave();
}

export function markImagePlaceholderStalled(charId, placeholderId, stalled = true) {
  const hits = findMessagesAcrossBranches(charId, placeholderId);
  if (!hits.length) return;
  let currentTarget = null;
  for (const hit of hits) {
    const target = hit.msgs[hit.idx];
    target.imgStalled = Boolean(stalled);
    if (hit.isCurrentView) currentTarget = target;
  }
  if (currentTarget) {
    const chatScroll = document.getElementById('chatScroll');
    const row = chatScroll?.querySelector(`[data-pending-id="${placeholderId}"]`);
    if (row) {
      const miniChar = escapeHtml((runtime.state.settings.name || '林澈').slice(-1));
      const fresh = _hooks.createMsgRowElement?.(currentTarget, miniChar);
      if (fresh) row.replaceWith(fresh);
    }
  }
  scheduleSave({ charId });
}

export async function pollModelScopeTask(taskId, token, timeoutMs = OPENAI_IMG_TIMEOUT_MS, singleShot = false, options = {}) {
  const startAt = Date.now();
  const scoped = { ...options, deadlineAt: resolveImageTaskDeadline(options, timeoutMs) };
  const immediateFirstPoll = Boolean(options?.immediateFirstPoll);
  let firstPass = true;
  while (true) {
    assertImageTaskActive(scoped.deadlineAt, scoped);
    if (!singleShot) {
      await waitWhileHidden(scoped);
      if (!(immediateFirstPoll && firstPass)) {
        const elapsed = Math.max(0, Date.now() - startAt);
        const step = elapsed > 120000 ? 10000 : 6000;
        await sleepImageTask(step, scoped.deadlineAt, scoped);
        await waitWhileHidden(scoped);
      }
      assertImageTaskActive(scoped.deadlineAt, scoped);
    }
    firstPass = false;
    const pollRes = await fetchWith429Backoff(`https://api-inference.modelscope.cn/v1/tasks/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`,
        'X-ModelScope-Task-Type': 'image_generation'
      }
    }, singleShot ? 1 : 4, singleShot ? 5000 : 8000, options?.shouldStop, scoped);
    if (!pollRes.ok) {
      const txt = await readImageTaskBody(pollRes, 'text', scoped.deadlineAt, scoped).catch(err => {
        if (err?.isCancelled || err?.isTimeout) throw err;
        return '';
      });
      const detail = extractModelScopeError(txt);
      if (pollRes.status === 404 || /task not found/i.test(txt)) {
        const msg = detail && !/task not found/i.test(detail)
          ? `图片未通过审核或任务已过期：${detail}`
          : '图片未通过审核或任务已过期';
        const e = new Error(msg);
        e.isTerminal = true;
        throw e;
      }
      const e = new Error(detail ? `轮询生图失败 (${pollRes.status})：${detail}` : `轮询生图失败 (${pollRes.status})`);
      if (pollRes.status === 401 || pollRes.status === 403) e.isTerminal = true;
      throw e;
    }
    const pollJson = await readImageTaskBody(pollRes, 'json', scoped.deadlineAt, scoped);
    assertImageTaskActive(scoped.deadlineAt, scoped);
    const status = String(pollJson?.task_status || '').toUpperCase();
    if (status === 'SUCCEED') {
      const imgUrl = pollJson.output_images?.[0];
      if (!imgUrl) throw new Error('生图完成但未返回图片地址');
      const dataUrl = await downloadAndCompressImage(imgUrl, scoped);
      assertImageTaskActive(scoped.deadlineAt, scoped);
      return dataUrl;
    }
    if (status === 'FAILED') {
      const detail = extractModelScopeError(pollJson) || (pollJson && typeof pollJson === 'object' ? JSON.stringify(pollJson).slice(0, 180) : '');
      const e = new Error(detail ? `生图失败：${detail}` : '画面未通过审核或生成失败，换个自然点的描述试试');
      e.isTerminal = true;
      throw e;
    }
    if (singleShot) {
      const stalledErr = new Error('图片仍在后台生成中，稍后再点一次领取');
      stalledErr.isStillPending = true;
      throw stalledErr;
    }
  }
}

export async function pollOpenAIImageTask({ candidateUrls, key, timeoutMs = OPENAI_IMG_TIMEOUT_MS, singleShot = false, onActiveUrl = null, immediateFirstPoll = false, shouldStop = null, signal = null, deadlineAt = null, trustedOrigin = null }) {
  const startAt = Date.now();
  const scoped = { shouldStop, signal, deadlineAt: resolveImageTaskDeadline({ deadlineAt }, timeoutMs) };
  // Internal callers always pass the configured origin. The omitted-parameter compatibility path can
  // infer only one unanimous candidate origin; an explicitly empty/invalid origin is fail-closed.
  let trusted = '';
  if (trustedOrigin === null) {
    const origins = [...new Set((candidateUrls || []).map(url => {
      try {
        const u = new URL(String(url));
        return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : '';
      } catch { return ''; }
    }).filter(Boolean))];
    if (origins.length === 1 && origins.length === (candidateUrls || []).length) trusted = origins[0];
  } else {
    try {
      const u = new URL(String(trustedOrigin));
      trusted = (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : '';
    } catch { trusted = ''; }
  }
  let firstPass = true;
  let activePollUrl = '';
  while (true) {
    assertImageTaskActive(scoped.deadlineAt, scoped);
    if (!singleShot) {
      await waitWhileHidden(scoped);
      if (!(immediateFirstPoll && firstPass)) {
        const elapsed = Math.max(0, Date.now() - startAt);
        const step = elapsed > 120000 ? 10000 : 3500;
        await sleepImageTask(step, scoped.deadlineAt, scoped);
        await waitWhileHidden(scoped);
      }
      assertImageTaskActive(scoped.deadlineAt, scoped);
    }
    firstPass = false;
    const trustedCandidates = (candidateUrls || []).filter(url => {
      if (!trusted) return false;
      try { return new URL(String(url)).origin === trusted; } catch { return false; }
    });
    const urlsToTry = activePollUrl
      ? [activePollUrl, ...trustedCandidates.filter(u => u !== activePollUrl)]
      : trustedCandidates;
    let pollJson = null;
    let lastErrMsg = urlsToTry.length ? '' : '轮询地址来源不受信任';
    for (const pollUrl of urlsToTry) {
      assertImageTaskActive(scoped.deadlineAt, scoped);
      let pollRes;
      try {
        pollRes = await fetchImageTask(pollUrl, {
          method: 'GET',
          headers: { 'Authorization': `Bearer ${key}` }
        }, scoped.deadlineAt, scoped);
      } catch (err) {
        if (err?.isCancelled || err?.isTimeout || err?.name === 'AbortError') throw err;
        lastErrMsg = err?.message || '网络异常';
        continue;
      }
      if (!pollRes.ok) {
        if (pollRes.status === 404 || pollRes.status === 405 || pollRes.status === 501) {
          lastErrMsg = `HTTP ${pollRes.status}`;
          continue;
        }
        const txt = await readImageTaskBody(pollRes, 'text', scoped.deadlineAt, scoped).catch(err => {
          if (err?.isCancelled || err?.isTimeout) throw err;
          return '';
        });
        const e = new Error(`轮询生图失败 (${pollRes.status}) ${txt.slice(0, 80)}`);
        if (pollRes.status === 400 || pollRes.status === 401 || pollRes.status === 403) e.isTerminal = true;
        throw e;
      }
      let candidateJson;
      try {
        candidateJson = await readImageTaskBody(pollRes, 'json', scoped.deadlineAt, scoped);
      } catch (err) {
        if (err?.isCancelled || err?.isTimeout || err?.name === 'AbortError') throw err;
        lastErrMsg = '响应不是有效 JSON';
        continue;
      }
      const hasProduct = hasOpenAIImageResultField(candidateJson);
      const rawTaskStatus = candidateJson?.status ?? candidateJson?.task_status ?? candidateJson?.state ?? candidateJson?.data?.status;
      const hasTaskStatus = typeof rawTaskStatus === 'string' && Boolean(rawTaskStatus.trim());
      const hasTaskId = Boolean(candidateJson && typeof candidateJson === 'object' && (
        candidateJson.task_id || candidateJson.job_id || candidateJson.request_id || candidateJson.id ||
        candidateJson.data?.task_id || candidateJson.data?.job_id || candidateJson.data?.id
      ));
      if (!candidateJson || typeof candidateJson !== 'object' || Array.isArray(candidateJson) || (!hasProduct && !hasTaskStatus && !hasTaskId)) {
        lastErrMsg = '响应缺少任务语义或成品';
        continue;
      }
      // Publish/remember the route only after transport, JSON and minimum task/product validation.
      const routeChanged = activePollUrl !== pollUrl;
      activePollUrl = pollUrl;
      assertImageTaskActive(scoped.deadlineAt, scoped);
      if (routeChanged && onActiveUrl) onActiveUrl(pollUrl);
      pollJson = candidateJson;
      break;
    }
    if (!pollJson) {
      const stalledErr = new Error(lastErrMsg
        ? `暂未查到成品（${lastErrMsg}），稍后再点一次试试`
        : '暂未查到成品，稍后再点一次试试');
      stalledErr.isStillPending = true;
      throw stalledErr;
    }
    const polledDataUrl = await extractOpenAIImageResult(pollJson, scoped);
    assertImageTaskActive(scoped.deadlineAt, scoped);
    if (polledDataUrl) return polledDataUrl;
    const status = String(pollJson?.status || pollJson?.task_status || pollJson?.state || pollJson?.data?.status || '').toLowerCase();
    if (/^(failed|fail|error|cancelled|canceled|rejected)$/.test(status)) {
      const reason = pollJson?.error?.message || pollJson?.fail_reason || pollJson?.message || status;
      const e = new Error(`生图失败：${String(reason).slice(0, 100)}`);
      e.isTerminal = true;
      throw e;
    }
    if (singleShot) {
      const stalledErr = new Error('图片仍在后台生成中，稍后再点一次领取');
      stalledErr.isStillPending = true;
      throw stalledErr;
    }
  }
}

export function discardPendingImageTask(charId, placeholderId) {
  // Deleting a placeholder cancels transport as well as preventing a late result from landing.
  abortImageTaskControllers(charId, placeholderId);
  removePendingImageTask(placeholderId, charId);
  replaceImagePlaceholder(charId, placeholderId, null);
}

export async function retryPendingImageTask(charId, placeholderId, silentIfStillPending = false) {
  const startLibEpoch = runtime.libraryEpoch || 0;
  const stateRef = runtime.state;
  if (!charId) return false;
  const flightKey = `${startLibEpoch}:${charId}:${placeholderId}`;
  if (inFlightPlaceholders.has(flightKey)) return false;
  const list = Array.isArray(stateRef.pendingImageTasks) ? stateRef.pendingImageTasks : [];
  const task = list.find(t => t && t.placeholderId === placeholderId && t.charId === charId);
  if (!task && list.some(t => t && t.placeholderId === placeholderId)) return false;
  if (!task || (Date.now() - (Number(task.createdAt) || 0) > PENDING_IMG_TASK_TTL_MS)) {
    discardPendingImageTask(charId, placeholderId);
    if (!silentIfStillPending) {
      showWarn('该生图任务已超过 20 分钟有效期，已自动清理', true, null, 2600);
    }
    return false;
  }
  if (!findMessageAcrossBranches(charId, placeholderId)) {
    discardPendingImageTask(charId, placeholderId);
    return false;
  }
  // 成功、失败和保存后的出口共用同一归属检查；同 ID 的新任务不是本次任务。
  const isCancelled = () => {
    if (signal?.aborted) return true;
    if (runtime.state !== stateRef || (runtime.libraryEpoch || 0) !== startLibEpoch) return true;
    const tasks = Array.isArray(runtime.state.pendingImageTasks) ? runtime.state.pendingImageTasks : [];
    if (!tasks.includes(task) || task.charId !== charId || task.placeholderId !== placeholderId) return true;
    if (!findMessageAcrossBranches(charId, placeholderId)) {
      removePendingImageTask(placeholderId, charId);
      return true;
    }
    return false;
  };
  inFlightPlaceholders.add(flightKey);
  const taskController = registerImageTaskController(startLibEpoch, charId, placeholderId);
  const signal = taskController.controller.signal;
  try {
    // Auto-claim: keep polling until the task succeeds or its 20-minute TTL runs out, instead of
    // the old "one request then give up" behaviour that left slow ModelScope jobs unclaimed.
    const age = Date.now() - (Number(task.createdAt) || 0);
    const remainingMs = Math.max(0, PENDING_IMG_TASK_TTL_MS - age);
    const deadlineAt = Date.now() + remainingMs;
    const scoped = { shouldStop: isCancelled, signal, deadlineAt };
    let dataUrl = '';
    if (task.provider === 'modelscope') {
      const token = getImageApiKey('modelscope');
      if (!token) {
        const e = new Error('缺少魔搭 Token');
        e.isTerminal = true;
        throw e;
      }
      dataUrl = await pollModelScopeTask(task.taskId, token, remainingMs, false, { ...scoped, immediateFirstPoll: true });
    } else {
      const key = getImageApiKey('openai');
      if (!key) {
        const e = new Error('缺少生图 API Key');
        e.isTerminal = true;
        throw e;
      }
      const imgBase = normalizeOpenAIImageBase(runtime.state.settings.imgBaseUrl || runtime.state.settings.baseUrl || '');
      const trustedOrigin = getOpenAITrustedOrigin(imgBase);
      const rawUrls = Array.isArray(task.candidateUrls) && task.candidateUrls.length ? task.candidateUrls : [task.pollUrl].filter(Boolean);
      const urls = trustedOrigin
        ? rawUrls.filter(u => { try { return new URL(String(u)).origin === trustedOrigin; } catch { return false; } })
        : [];
      if (!urls.length) {
        const e = new Error('生图任务轮询地址来源无效，已清理');
        e.isTerminal = true;
        throw e;
      }
      dataUrl = await pollOpenAIImageTask({ candidateUrls: urls, key, timeoutMs: remainingMs, singleShot: false, immediateFirstPoll: true, shouldStop: isCancelled, signal, deadlineAt, trustedOrigin });
    }
    if (isCancelled()) return false;
    const savedRef = dataUrl && dataUrl.startsWith('data:image/') ? await saveMediaFromDataUrl(dataUrl) : dataUrl;
    if (isCancelled()) {
      // 只删除本次保存新生成、尚未绑定的媒体，不能对新库做全量 GC。
      if (savedRef !== dataUrl && isMediaRef(savedRef)) await deleteMediaById(extractMediaId(savedRef));
      return false;
    }
    replaceImagePlaceholder(charId, placeholderId, savedRef, task.prompt, {
      size: task.size,
      subject: task.subject,
      imgModel: task.model || '',
      imgIsEdit: task.isEdit === undefined ? Boolean(task.refImg) : Boolean(task.isEdit),
      imgRoute: task.route || '',
      imgTriggerWord: task.isEdit || task.refImg || task.isIdentityRef || task.route === 'identity_ref' ? '' : (task.triggerWord || '')
    });
    removePendingImageTask(placeholderId, charId);
    if (runtime.state.activeCharId === charId && runtime.currentPage === 1) {
      _hooks.showFloatingBanner?.('后台画好的照片已经领回来啦');
    }
    return true;
  } catch (err) {
    if (isCancelled() || err?.isCancelled) return false; // 旧错误不得标记/清除新任务，也不弹提示
    if (err?.isStillPending || !err?.isTerminal) {
      markImagePlaceholderStalled(charId, placeholderId, true);
      if (!silentIfStillPending) {
        showWarn(err?.isStillPending ? (err.message || '图片仍在后台生成中，稍后再点一次领取') : '网络波动暂未领到，稍后再点一次试试', true, null, 2600);
      }
      return false;
    }
    discardPendingImageTask(charId, placeholderId);
    if (!silentIfStillPending) {
      showWarn(err.message || '图片任务已失效，已自动清理', true, null, 3200);
    }
    return false;
  } finally {
    inFlightPlaceholders.delete(flightKey);
    releaseImageTaskController(taskController);
  }
}

export async function resumePendingImageTasks(isColdStart = true) {
  const startLibEpoch = runtime.libraryEpoch || 0;
  const state = runtime.state;
  const now = Date.now();
  const rawTasks = Array.isArray(state.pendingImageTasks) ? state.pendingImageTasks : [];
  const validTasks = rawTasks.filter(t => {
    if (!t || !t.placeholderId || !t.taskId) return false;
    if (now - (Number(t.createdAt) || 0) > PENDING_IMG_TASK_TTL_MS) return false;
    // 老记录无角色 ID 时仅在占位有唯一归属时恢复，绝不能猜当前活跃角色。
    if (!t.charId) {
      const owners = (state.characters || []).filter(c => c && findMessageAcrossBranches(c.id, t.placeholderId));
      if (owners.length !== 1) return false;
      t.charId = owners[0].id;
      scheduleSave();
    }
    return Boolean(findMessageAcrossBranches(t.charId, t.placeholderId));
  });
  state.pendingImageTasks = validTasks;
  if (validTasks.length !== rawTasks.length) scheduleSave();
  const validIds = new Set(validTasks.map(t => `${t.charId}:${t.placeholderId}`));

  // Switching tabs re-enters this function; without a cooldown every switch restarted polling.
  if (!isColdStart) {
    if (Date.now() - lastResumeAt < RESUME_COOLDOWN_MS) return;
  }
  lastResumeAt = Date.now();

  const applyListCleaner = cleanFn => {
    let changed = false;
    const runClean = (list, charId) => {
      if (!Array.isArray(list)) return list;
      const out = cleanFn(list, charId);
      if (out.changed) changed = true;
      return out.list;
    };
    for (const c of (state.characters || [])) {
      c.messages = runClean(c.messages, c.id);
      if (Array.isArray(c.branches)) {
        for (const br of c.branches) {
          if (br && Array.isArray(br.messages)) br.messages = runClean(br.messages, c.id);
        }
      }
      rebindActiveBranch(c.messages, c.id);
    }
    const activeChar = (state.characters || []).find(c => c && c.id === state.activeCharId);
    if (activeChar && Array.isArray(activeChar.messages)) {
      state.messages = activeChar.messages;
    } else {
      state.messages = runClean(state.messages, state.activeCharId);
    }
    rebindActiveBranch(state.messages, state.activeCharId);
    return changed;
  };

  if (isColdStart) {
    // Clean up any orphaned/sync/expired imgPending placeholders across all characters & branches
    const cleaned = applyListCleaner((list, charId) => {
      const filtered = list.filter(m => !(m && m.imgPending && !validIds.has(`${charId}:${m.id}`)));
      filtered.forEach(m => { if (m && m.imgPending) m.imgStalled = true; });
      return { list: filtered, changed: filtered.length !== list.length };
    });
    if (cleaned) {
      _hooks.renderChat?.(true);
      scheduleSave({ all: true });
    }
  }

  // Warm resume: only remove placeholders whose task window has clearly expired
  if (!isColdStart) {
    const isDeadPlaceholder = (m, charId) => m && m.imgPending && !validIds.has(`${charId}:${m.id}`)
      && (now - (Number(m.createdAt) || 0) > PENDING_IMG_TASK_TTL_MS);
    const cleanedWarm = applyListCleaner((list, charId) => {
      const filtered = list.filter(m => !isDeadPlaceholder(m, charId));
      return { list: filtered, changed: filtered.length !== list.length };
    });
    if (cleanedWarm) {
      _hooks.renderChat?.(true);
      scheduleSave({ all: true });
    }
  }

  // v1.5.0 P1-9：并发池队列替代 break，第 4+ 个待领图任务在前面完成后自动接力
  const queue = validTasks.filter(t => !inFlightPlaceholders.has(`${startLibEpoch}:${t.charId}:${t.placeholderId}`));
  const workersCount = Math.min(queue.length, Math.max(0, RESUME_MAX_PARALLEL - resumeRunning));
  const runWorker = async () => {
    while (queue.length && runtime.state === state && (runtime.libraryEpoch || 0) === startLibEpoch) {
      const task = queue.shift();
      if (!task || !state.pendingImageTasks.includes(task) || inFlightPlaceholders.has(`${startLibEpoch}:${task.charId}:${task.placeholderId}`)) continue;
      await retryPendingImageTask(task.charId, task.placeholderId, true).catch(() => {});
    }
  };
  for (let i = 0; i < workersCount; i++) {
    resumeRunning += 1;
    void runWorker().finally(() => { resumeRunning -= 1; });
  }
}

export function enqueueImageTask(task) {
  const startLibEpoch = runtime.libraryEpoch || 0;
  const stateRef = runtime.state;
  const taskController = registerImageTaskController(startLibEpoch, task.charId, task.placeholderId);
  const signal = taskController.controller.signal;
  const deadlineAt = Date.now() + OPENAI_IMG_TIMEOUT_MS;
  runtime.pendingImgCountByChar.set(task.charId, (runtime.pendingImgCountByChar.get(task.charId) || 0) + 1);
  if (runtime.state.activeCharId === task.charId) _hooks.renderHeader?.();
  const provider = runtime.state.settings.imgProvider;
  const runTask = async () => {
    if (runtime.state !== stateRef || (runtime.libraryEpoch || 0) !== startLibEpoch) {
      const left = Math.max(0, (runtime.pendingImgCountByChar.get(task.charId) || 1) - 1);
      runtime.pendingImgCountByChar.set(task.charId, left);
      return;
    }
    if (!findMessageAcrossBranches(task.charId, task.placeholderId)) {
      removePendingImageTask(task.placeholderId, task.charId);
      const left = Math.max(0, (runtime.pendingImgCountByChar.get(task.charId) || 1) - 1);
      runtime.pendingImgCountByChar.set(task.charId, left);
      if (runtime.state.activeCharId === task.charId) _hooks.renderHeader?.();
      return;
    }
    const flightKey = `${startLibEpoch}:${task.charId}:${task.placeholderId}`;
    inFlightPlaceholders.add(flightKey);
    let registeredTask = null;
    const shouldStopTask = () => {
      if (signal.aborted) return true;
      if (runtime.state !== stateRef || (runtime.libraryEpoch || 0) !== startLibEpoch) return true;
      if (registeredTask && (!(runtime.state.pendingImageTasks || []).includes(registeredTask) || registeredTask.charId !== task.charId)) return true;
      const placeholderAlive = Boolean(findMessageAcrossBranches(task.charId, task.placeholderId));
      if (!placeholderAlive) {
        if (registeredTask) removePendingImageTask(task.placeholderId, task.charId);
        return true;
      }
      return false;
    };
    try {
      const targetChar = runtime.state.characters.find(c => c.id === task.charId);
      if (!targetChar) return;
      // v1.5.0 角色定妆参考图：本人出镜且非局部改图时，若配置了定妆底图且渠道支持参考图生成，自动挂载以保人脸一致
      const charImageModel = String(targetChar.imageModel || '').trim();
      // 与文生图模型解析一致：角色覆盖优先，其次全局显式覆盖；预设不阻止自动定妆。
      const explicitModel = charImageModel || String(runtime.state.settings.msImgCustomModel || '').trim();
      let canUseIdentityRef = !task.refImg && task.subject === 'self' && Boolean(targetChar.refImage)
        && (provider === 'modelscope' || Boolean(getImageEditModel(false)))
        && !(provider === 'modelscope' && explicitModel && explicitModel !== 'Qwen/Qwen-Image-2.1');
      if (canUseIdentityRef && isMediaRef(targetChar.refImage)) {
        const refData = await readMediaAsDataUrl(targetChar.refImage).catch(() => '');
        if (!refData) canUseIdentityRef = false;
      }
      if (canUseIdentityRef) {
        task.refImg = targetChar.refImage;
        task.isIdentityRef = true;
      }
      const appearanceAnchor = (targetChar.appearance || '').trim();
      const isEnglishPrompt = !/[\u4e00-\u9fa5]/.test(String(task.prompt || ''));
      const looksLikeSceneOnly = task.subject === 'scene' || (
        task.subject !== 'self' &&
        !/(自拍|本人|出镜|穿搭|全身|半身|脸上|眼神|微笑|对镜|肖像|人物|女生|男生|女性|男性|girl|woman|man|boy|selfie|portrait)/i.test(String(task.prompt || ''))
      );
      const isNonIdentityEdit = Boolean(task.refImg) && !task.isIdentityRef;
      const hasAppearanceCue = /(黑发|长发|短发|卷发|直发|金发|棕发|银发|白发|马尾|刘海|丸子头|\d{2}岁|女性|男性|女生|男生|少女|少年|青年|穿着|身着|身穿|身披|外套|长裙|短裙|连衣裙|衬衫|毛衣|卫衣|大衣|礼服|制服|睡衣|吊带)/i.test(String(task.prompt || ''));
      const shouldMergeAppearance = !isNonIdentityEdit && Boolean(appearanceAnchor) && !looksLikeSceneOnly && !isEnglishPrompt && !hasAppearanceCue && !String(task.prompt || '').includes(appearanceAnchor);
      const styleAnchor = String(targetChar.imageStyleAnchor || '').trim();
      const buildApiPrompt = (withIdentityRef = Boolean(task.isIdentityRef)) => {
        let p = shouldMergeAppearance
          ? `${appearanceAnchor}，${task.prompt}`
          : task.prompt;
        // 普通改图不追加画风锚以免洗掉原图画风；角色定妆参考图属于人物身份一致性参考，保留外貌与画风锚点
        if (!isNonIdentityEdit && styleAnchor && !String(p || '').includes(styleAnchor)) {
          p = `${p}, ${styleAnchor}`;
        }
        if (task.refImg) {
          if (withIdentityRef) {
            p = resolveImagePromptLang(true) === 'en'
              ? `Keep the character's facial identity and features consistent with the reference portrait. New scene: ${p}`
              : `保持参考图中人物的面部五官与气质一致，按以下场景重新拍摄：${p}`;
          } else if (!task.isIdentityRef) {
            const startsWithEditPrefix = /^(?:基于参考图|Edit the reference image)/.test(String(p || '').trim());
            const hasKeepCn = /保持[\s\S]{0,140}?不变/.test(p);
            const hasKeepEn = /keep[\s\S]{0,180}?(?:unchanged|the same)/i.test(p);
            if (task.isDeltaPrompt !== true && !startsWithEditPrefix && !hasKeepCn && !hasKeepEn) {
              // 严格按通道解析出的改图语言拼装前缀（双通道混搭语系时与文生图语言无关）
              p = resolveImagePromptLang(true) === 'en'
                ? `${EDIT_PROMPT_PREFIX_EN}${p}`
                : `${EDIT_PROMPT_PREFIX}${p}`;
            }
          }
        }
        return p;
      };
      const apiPrompt = buildApiPrompt(Boolean(task.isIdentityRef));
      let genMeta = null;
      const buildReqTask = (promptVal, refImgVal, isIdentityVal) => ({
        ...task,
        refImg: refImgVal,
        isIdentityRef: isIdentityVal,
        prompt: promptVal,
        shouldStop: shouldStopTask,
        signal,
        deadlineAt,
        onMeta: info => { genMeta = info; },
        onTaskCreated: info => {
          if (shouldStopTask()) return;
          registeredTask = upsertPendingImageTask({
            placeholderId: task.placeholderId,
            charId: task.charId,
            provider,
            taskId: info.taskId,
            pollUrl: info.pollUrl || '',
            candidateUrls: info.candidateUrls || [],
            prompt: task.prompt,
            size: task.size || '',
            subject: task.subject || 'auto',
            model: info.model || '',
            triggerWord: isIdentityVal ? '' : (info.triggerWord ?? genMeta?.triggerWord ?? ''),
            route: isIdentityVal ? 'identity_ref' : (info.route || ''),
            refImg: refImgVal,
            isIdentityRef: isIdentityVal,
            isEdit: Boolean(refImgVal) && !isIdentityVal,
            createdAt: Date.now()
          });
        }
      });
      const invokeGen = req => (provider === 'modelscope'
        ? generateImageViaModelScope(req)
        : generateImageViaOpenAI(req));
      let dataUrl;
      try {
        dataUrl = await invokeGen(buildReqTask(apiPrompt, task.refImg || '', Boolean(task.isIdentityRef)));
      } catch (firstErr) {
        if (task.isIdentityRef && !registeredTask && !firstErr?.isCancelled && !shouldStopTask()) {
          // 定妆参考图读取/编辑端失败时自动降级为文生图，避免堵死普通自拍
          task.refImg = '';
          task.isIdentityRef = false;
          genMeta = null;
          const fallbackPrompt = buildApiPrompt(false);
          dataUrl = await invokeGen(buildReqTask(fallbackPrompt, '', false));
        } else {
          throw firstErr;
        }
      }
      if (shouldStopTask()) return;
      const savedRef = dataUrl && dataUrl.startsWith('data:image/') ? await saveMediaFromDataUrl(dataUrl) : dataUrl;
      if (shouldStopTask()) {
        if (savedRef !== dataUrl && isMediaRef(savedRef)) await deleteMediaById(extractMediaId(savedRef));
        return;
      }
      replaceImagePlaceholder(task.charId, task.placeholderId, savedRef, task.prompt, {
        size: task.size,
        subject: task.subject,
        imgModel: genMeta?.model || '',
        imgIsEdit: task.isIdentityRef ? false : (genMeta?.isEdit !== undefined ? genMeta.isEdit : Boolean(task.refImg)),
        imgRoute: task.isIdentityRef ? 'identity_ref' : (genMeta?.route || ''),
        imgTriggerWord: task.isIdentityRef ? '' : (genMeta?.triggerWord || '')
      });
      removePendingImageTask(task.placeholderId, task.charId);
      if (runtime.state.activeCharId === task.charId && runtime.currentPage === 1) {
        _hooks.showFloatingBanner?.('刚给你发了一张照片');
      }
    } catch (err) {
      if (shouldStopTask() || err?.isCancelled) return;
      if (registeredTask && !err?.isTerminal) {
        markImagePlaceholderStalled(task.charId, task.placeholderId, true);
        if (document.visibilityState === 'visible') {
          showWarn(err?.isStillPending ? (err.message || '图片仍在后台生成中，稍后可点卡片再领一次') : '切后台或网络波动导致连接断开，稍后可点卡片直接领回原图', true, null, 4000);
        }
      } else {
        removePendingImageTask(task.placeholderId, task.charId);
        replaceImagePlaceholder(task.charId, task.placeholderId, null);
        if (document.visibilityState === 'visible') {
          showWarn(err.message || '图片没发出来，稍后再试试', true, null, 4200);
        }
      }
    } finally {
      inFlightPlaceholders.delete(flightKey);
      const left = Math.max(0, (runtime.pendingImgCountByChar.get(task.charId) || 1) - 1);
      runtime.pendingImgCountByChar.set(task.charId, left);
      if ((runtime.libraryEpoch || 0) === startLibEpoch) {
        if (runtime.state.activeCharId === task.charId) _hooks.renderHeader?.();
        scheduleSave({ charId: task.charId });
      }
    }
  };
  if (provider === 'modelscope') {
    imgTaskChain = imgTaskChain.then(runTask).catch(() => {}).finally(() => releaseImageTaskController(taskController));
  } else {
    void runTask().finally(() => releaseImageTaskController(taskController));
  }
}
