import { STORE_KEY, StorageAdapter } from './storage.js';
import { DB_STORES } from './db.js';
import { normalizeEndpointUrl } from './utils.js';
import { bumpMediaGcEpoch } from './media-store.js';
import {
  DEFAULT_PERSONA,
  CONTEXT_TIERS,
  LEGACY_LONG_TIER,
  CHAR_TEMPLATES,
  STARTER_WIDGET,
  cloneStarterWidget,
  buildNaturalStarter
} from './presets.js';

import { buildDefaultSoulMd, buildDefaultUserMd, migrateCharacterToV16, pruneDailyLogs } from './workspace.js';

// 设置结构版本唯一来源。
export const STATE_VERSION = 16;

function workspaceTimestamp(value, fallback = 0) {
  if (value === '' || value == null || typeof value === 'boolean' || typeof value === 'object') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const RETIRED_MEMORY_FIELD_RE = /^(?:voiceSamples|moodCarry|memories|sceneStates|trackedItems|memorySummary|manualMemorySummary|coreMemory|episodes|summarizedCount|lastExtractedAt)$|^(?:lastFactsMsg|lastExtractedMsg)/;

function removeRetiredMemoryFields(obj) {
  if (!obj || typeof obj !== 'object') return;
  for (const key of Object.keys(obj)) {
    if (RETIRED_MEMORY_FIELD_RE.test(key)) delete obj[key];
  }
}

function normalizeMessages(messages, now) {
  return (Array.isArray(messages) ? messages : [])
    .filter(m => m && typeof m === 'object')
    .map((m, idx) => ({
      ...m,
      id: m.id || `msg_${now}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
      forgotten: m.forgotten === true
    }));
}

export function sanitizeMediaUrl(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.startsWith('media:') && s.length > 6) return s;
  if (/^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(s)) return s;
  return '';
}

function sanitizeColorCss(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (/^(?:rgb|hsl)a?\([\d\s.,%]+\)$/i.test(s)) return s;
  if (/^[a-zA-Z]{3,24}$/.test(s)) return s;
  if (/^linear-gradient\(\s*(?:\d{1,3}deg|to\s+(?:top|bottom|left|right)(?:\s+(?:top|bottom|left|right))?)(?:\s*,\s*(?:#[0-9a-fA-F]{3,8}|(?:rgb|hsl)a?\([\d\s.,%]+\))(?:\s+\d{1,3}%)?){2,4}\s*\)$/i.test(s)) {
    return s;
  }
  return '';
}

export const PRESET_PROVIDER_URLS = {
  deepseek: 'https://api.deepseek.com/v1',
  openai: 'https://api.openai.com/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  siliconflow: 'https://api.siliconflow.cn/v1',
  openrouter: 'https://openrouter.ai/api/v1'
};

export function getProviderSlotKey(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  for (const [slot, url] of Object.entries(PRESET_PROVIDER_URLS)) {
    if (url.toLowerCase() === clean) return slot;
  }
  return 'custom';
}

export function normalizeAgeInput(val) {
  return String(val ?? '').trim().replace(/岁+$/, '').trim();
}

export function clampFiniteNumber(val, min, max, fallback) {
  if (val === '' || val === null || val === undefined || typeof val === 'boolean' || typeof val === 'object') {
    return fallback;
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

const msgArrayRevMap = new WeakMap();
export function getMsgArrayRev(msgs) {
  return Array.isArray(msgs) ? (msgArrayRevMap.get(msgs) || 0) : 0;
}
export function bumpMsgArrayRev(msgs) {
  if (!Array.isArray(msgs)) return 0;
  const next = (msgArrayRevMap.get(msgs) || 0) + 1;
  msgArrayRevMap.set(msgs, next);
  return next;
}

export function makeCharacterCard(opts = {}) {
  const rawId = typeof opts.id === 'string' ? opts.id.trim() : '';
  const id = rawId || ('char_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6));
  const name = String(opts.name || '林澈').trim() || '林澈';
  const nowTs = Date.now();
  const branches = Array.isArray(opts.branches)
    ? opts.branches.filter(b => b && b.id && Array.isArray(b.messages))
      .map(b => ({ ...b, messages: normalizeMessages(b.messages, nowTs) }))
    : [];
  const currentBranch = branches.find(b => b.id === opts.activeBranchId) || branches[0];
  // 缺少顶层消息时回收当前分支，不能用默认开场白覆盖历史；过期生图占位也保留原文。
  const rawMsgs = normalizeMessages(Array.isArray(opts.messages) ? opts.messages
    : currentBranch ? currentBranch.messages
    : (Array.isArray(opts.greeting)
        ? opts.greeting.map((t, idx) => ({ id: `msg_init_${nowTs}_${idx}`, role: 'assistant', text: t, isStarter: true, createdAt: nowTs }))
        : [{ id: `msg_init_${nowTs}`, role: 'assistant', text: buildNaturalStarter(name), isStarter: true, createdAt: nowTs }]), nowTs);
  const pending = opts.memoryMdPending;
  const firstGreetText = rawMsgs.find(m => m && (m.isStarter || m.role === 'assistant'))?.text || '';
  const altList = Array.isArray(opts.alternateGreetings)
    ? opts.alternateGreetings.map(g => String(g || '').trim()).filter(Boolean)
    : [];
  const greetingPoolRaw = Array.isArray(opts.greetingPool) && opts.greetingPool.length
    ? opts.greetingPool.map(g => String(g || '').trim()).filter(Boolean)
    : [...new Set([firstGreetText, ...altList].filter(Boolean))];
  const card = {
    id,
    name,
    age: normalizeAgeInput(opts.age),
    gender: String(opts.gender || '').trim(),
    chatMode: opts.chatMode === 'story' ? 'story' : 'wechat',
    persona: String(opts.persona || DEFAULT_PERSONA).trim() || DEFAULT_PERSONA,
    anchors: String(opts.anchors || '').trim(),
    sampleDialogue: String(opts.sampleDialogue || '').trim(),
    appearance: String(opts.appearance || '').trim(),
    soulMd: typeof opts.soulMd === 'string' ? opts.soulMd : buildDefaultSoulMd({ ...opts, name, persona: opts.persona || DEFAULT_PERSONA }),
    soulUpdatedAt: workspaceTimestamp(opts.soulUpdatedAt, nowTs),
    memoryMd: typeof opts.memoryMd === 'string' ? opts.memoryMd.slice(0, 2400) : '',
    memoryUpdatedAt: workspaceTimestamp(opts.memoryUpdatedAt, nowTs),
    memoryMdPrev: typeof opts.memoryMdPrev === 'string' ? opts.memoryMdPrev.slice(0, 2400) : '',
    memoryMdPending: pending && typeof pending === 'object' && !Array.isArray(pending) && typeof pending.content === 'string'
      ? { content: pending.content.slice(0, 2400), diffHint: typeof pending.diffHint === 'string' ? pending.diffHint : '', createdAt: workspaceTimestamp(pending.createdAt, nowTs) }
      : null,
    dailyLogs: pruneDailyLogs(opts.dailyLogs, 30, nowTs),
    lastCuratedMsgId: typeof opts.lastCuratedMsgId === 'string' ? opts.lastCuratedMsgId : '',
    lastCuratedAt: workspaceTimestamp(opts.lastCuratedAt),
    avatarImage: sanitizeMediaUrl(opts.avatarImage),
    refImage: sanitizeMediaUrl(opts.refImage),
    wallpaper: sanitizeMediaUrl(opts.wallpaper),
    avatarColor: sanitizeColorCss(opts.avatarColor),
    emotionAvatars: (opts.emotionAvatars && typeof opts.emotionAvatars === 'object')
      ? {
          happy: sanitizeMediaUrl(opts.emotionAvatars.happy),
          sad: sanitizeMediaUrl(opts.emotionAvatars.sad),
          shy: sanitizeMediaUrl(opts.emotionAvatars.shy),
          angry: sanitizeMediaUrl(opts.emotionAvatars.angry)
        }
      : { happy: '', sad: '', shy: '', angry: '' },
    imageStyleAnchor: String(opts.imageStyleAnchor || '').trim(),
    imageModel: String(opts.imageModel || '').trim().slice(0, 120),
    imageTriggerWord: String(opts.imageTriggerWord || '').trim().slice(0, 160),
    imageBaseArch: String(opts.imageBaseArch || '').trim().slice(0, 120),
    // v1.4.0 角色专属音色（留空回落全局 settings.ttsVoice）
    voiceId: String(opts.voiceId || '').trim().slice(0, 40),
    modelOverride: (opts.modelOverride && typeof opts.modelOverride === 'object')
      ? {
          enabled: Boolean(opts.modelOverride.enabled),
          baseUrl: String(opts.modelOverride.baseUrl || '').trim(),
          apiKey: String(opts.modelOverride.apiKey || '').trim(),
          model: String(opts.modelOverride.model || '').trim()
        }
      : { enabled: false, baseUrl: '', apiKey: '', model: '' },
    branches,
    activeBranchId: String(opts.activeBranchId || 'main').trim() || 'main',
    milestones: Array.isArray(opts.milestones) ? opts.milestones.filter(m => m && m.id && m.title) : [],
    lastActiveAt: Number(opts.lastActiveAt) || Date.now(),
    affection: clampFiniteNumber(opts.affection, 0, 100, 68),
    mood: (!opts.mood || opts.mood === '正在传照片…') ? '在线等你' : opts.mood,
    favorites: Array.isArray(opts.favorites) ? opts.favorites.filter(f => f && f.text) : [],
    alternateGreetings: altList,
    greetingPool: greetingPoolRaw,
    greetingIndex: Math.max(0, Math.min(Math.max(0, greetingPoolRaw.length - 1), Number(opts.greetingIndex) || 0)),
    messages: rawMsgs,
    widgets: Array.isArray(opts.widgets)
      ? opts.widgets
          .filter(w => w && typeof w === 'object' && typeof w.id === 'string' && w.id.trim() && typeof w.html === 'string' && w.html && !['__proto__', 'prototype', 'constructor'].includes(w.id.trim()))
          .map(w => {
            const cleanHtml = w.id === 'starter_checkin' && String(w.html).includes('background: #ffffff')
              ? STARTER_WIDGET.html
              : String(w.html);
            return {
              ...w,
              id: w.id.trim(),
              title: String(w.title || '专属小组件'),
              height: clampFiniteNumber(w.height, 140, 460, 220),
              html: cleanHtml
            };
          })
      : [cloneStarterWidget()],
    widgetStates: (() => {
      const out = {};
      if (opts.widgetStates && typeof opts.widgetStates === 'object') {
        for (const k of Object.keys(opts.widgetStates)) {
          if (k === '__proto__' || k === 'prototype' || k === 'constructor') continue;
          out[k] = opts.widgetStates[k];
        }
      }
      return out;
    })()
  };

  // 归一化不修改输入分支；当前分支与角色消息共享同一新数组，防止切换后编辑丢失。
  if (card.branches.length) {
    // 遗忘标记永不因另一个陈旧镜像而丢失（分支共享的同 ID 消息也一并保留标记）。
    const lists = [card.messages, ...card.branches.map(b => b.messages)];
    const forgottenIds = new Set();
    for (const list of lists) for (const m of list) if (m.forgotten) forgottenIds.add(m.id);
    for (const list of lists) for (const m of list) if (forgottenIds.has(m.id)) m.forgotten = true;
    let activeBranch = card.branches.find(b => b.id === card.activeBranchId);
    if (!activeBranch && !Array.isArray(opts.messages)) activeBranch = card.branches[0];
    if (!activeBranch) {
      // 旧备份只有支线快照而没有 main 时，不能拿当前对话覆盖第一条支线。
      activeBranch = { id: card.activeBranchId, name: '主线', messages: card.messages, createdAt: nowTs };
      card.branches.unshift(activeBranch);
    } else {
      const currentById = new Map(card.messages.map(m => [m.id, m]));
      const hasUnmirroredData = activeBranch.messages.some(m => {
        const current = currentById.get(m.id);
        return !current || Object.keys(m).some(key => key !== 'forgotten' && JSON.stringify(m[key]) !== JSON.stringify(current[key]));
      });
      if (hasUnmirroredData) {
        // 顶层消息仍为当前对话权威；冲突的旧快照另留分支，不丢消息、媒体或用户编辑。
        let recoveredId = `${activeBranch.id}_recovered`;
        let suffix = 2;
        while (card.branches.some(b => b.id === recoveredId)) recoveredId = `${activeBranch.id}_recovered_${suffix++}`;
        card.branches.push({ ...activeBranch, id: recoveredId, name: `${activeBranch.name || '对话'}（恢复快照）` });
      }
    }
    card.activeBranchId = activeBranch.id;
    activeBranch.messages = card.messages;
  }

  return card;
}

export function defaultState() {
  const firstChar = makeCharacterCard({
    id: 'char_linche',
    ...CHAR_TEMPLATES.linche,
    widgets: [cloneStarterWidget()]
  });
  return {
    settings: {
      _v: STATE_VERSION,
      theme: 'claude',
      baseUrl: '',
      apiKey: '',
      model: '',
      thinkingMode: 'auto',
      contextMode: 'short',
      maxContextChars: CONTEXT_TIERS.short.chars,
      maxContextMsgs: CONTEXT_TIERS.short.msgs,
      temperatureMode: 'balanced',
      name: firstChar.name,
      age: firstChar.age,
      gender: firstChar.gender,
      chatMode: firstChar.chatMode || 'wechat',
      persona: firstChar.persona,
      anchors: firstChar.anchors || '',
      sampleDialogue: firstChar.sampleDialogue || '',
      appearance: firstChar.appearance,
      avatarImage: firstChar.avatarImage,
      refImage: firstChar.refImage || '',
      wallpaper: firstChar.wallpaper || '',
      autoReact: true,
      debounceSend: false,
      autoGreetOnOpen: true,
      dailyNotify: false,
      notifyMorning: '08:30',
      notifyNight: '23:30',
      privacyLock: false,
      privacyPin: '',
      stream: true,
      nativeStream: false,
      userName: '',
      userGender: '',
      userBio: '',
      userMd: buildDefaultUserMd(),
      userMdUpdatedAt: Date.now(),
      curatorAutoMerge: false,
      providerProfiles: {},
      imgProvider: 'off',
      imgBaseUrl: '',
      imgApiKey: '',
      msImgApiKey: '',
      openaiImgApiKey: '',
      // v1.2.0：OpenAI 兼容渠道默认复用对话 Key，老用户由 normalizeState 精准判定
      imgReuseChatKey: true,
      imgModel: 'Tongyi-MAI/Z-Image-Turbo',
      msImgPreset: 'Tongyi-MAI/Z-Image-Turbo',
      msImgCustomModel: '',
      imgMsTriggerWord: '',
      imgMsBaseArch: '',
      imgEditModel: '',
      openaiImgModel: '',
      imgTrigger: 'asked',
      imgPromptLang: 'auto',
      imgCompatCache: {},
      imgDefaultSize: '1152x1536',
      imgCustomSize: '',
      autoBackup: true,
      lastAutoBackupAt: 0,
      lastAutoBackupMsgCount: 0,
      autoBackupSlot: 0,
      hapticsEnabled: true,
      fontFamily: 'system',
      fontSize: 15,
      lineHeight: 1.58,
      wallpaperOpacity: 0.42,
      wallpaperBlur: 0,
      bubbleOpacity: 0.94,
      ambientSound: 'off',
      ambientVolume: 0.35,
      ambientTimerMin: 0,
      // v1.4.0 轻量副模型：留空则复用主对话模型/地址/Key，专接后台记忆提炼与事件卡归档
      utilityModel: '',
      utilityBaseUrl: '',
      utilityApiKey: '',
      // v1.4.0 语音条：OpenAI 兼容 TTS，默认关闭
      ttsProvider: 'off',
      ttsReuseChat: true,
      ttsBaseUrl: '',
      ttsApiKey: '',
      ttsModel: 'tts-1',
      ttsVoice: 'alloy',
      ttsAutoPlay: false,
      // v1.4.0 情境记挂通知：对话里出现明确时间节点时排一条一次性本地通知
      contextNotify: false,
      // v1.4.0 群聊趣事记忆：满 15 条提炼一句写进成员情景，回私聊能接茬
      groupMemory: true
    },
    activeCharId: firstChar.id,
    activeGroupId: '',
    characters: [firstChar],
    worldbook: [],
    moments: [],
    groups: [],
    affection: firstChar.affection,
    mood: firstChar.mood,
    favorites: firstChar.favorites,
    stickers: [],
    nonVisionModels: [],
    nonThinkingModels: [],
    noReasoningModels: [],
    pendingImageTasks: [],
    messages: firstChar.messages,
    widgets: firstChar.widgets,
    widgetStates: firstChar.widgetStates
  };
}

export const runtime = {
  state: defaultState(),
  // v1.4.2 R-09：存档归一化失败时置位，本次会话禁止写回，防止默认库覆盖真存档
  storageDegraded: false,
  currentPage: 0,
  isBusy: false,
  libraryMutationBusy: false,
  activeAbortController: null,
  groupAbortController: null,
  groupReplyToken: 0,
  pendingGroupSend: null,
  bannerTimer: null,
  saveTimer: null,
  saveIdleHandle: null,
  widgetRenderEpoch: 0,
  memoryResetEpoch: 0,
  libraryEpoch: 0,
  keyGuideDismissedSession: false,
  personaShiftPending: false,
  iframeRegistry: new Map(),
  pendingEventQueue: [],
  eventFlushTimer: null,
  pendingImgCountByChar: new Map(),
  visibleChatStart: -1,
  lastWindowStartIndex: 0,
  replyAbortRequested: false,
  isDeliveringBubbles: false,
  interruptForNewSend: false,
  pendingInterruptSend: null,
  isProactiveGreeting: false,
  onVisionCompatChange: null
};

const libraryEpochListeners = new Set();
export function registerLibraryEpochListener(listener) {
  libraryEpochListeners.add(listener);
  return () => libraryEpochListeners.delete(listener);
}

export function bumpLibraryEpoch() {
  runtime.libraryEpoch = (runtime.libraryEpoch || 0) + 1;
  runtime.widgetRenderEpoch = (runtime.widgetRenderEpoch || 0) + 1;
  runtime.memoryResetEpoch = (runtime.memoryResetEpoch || 0) + 1;
  bumpMediaGcEpoch();
  for (const listener of libraryEpochListeners) {
    try { listener(runtime.libraryEpoch); } catch {}
  }
  return runtime.libraryEpoch;
}

export function getState() {
  return runtime.state;
}

export function setState(nextState) {
  runtime.state = nextState;
}

export function getActiveCharacter() {
  const state = runtime.state;
  if (!Array.isArray(state.characters) || !state.characters.length) return null;
  return state.characters.find(c => c.id === state.activeCharId) || state.characters[0];
}

export function flushActiveCharToList() {
  const state = runtime.state;
  const active = getActiveCharacter();
  if (!active) return;
  active.name = state.settings.name || active.name || '林澈';
  active.age = normalizeAgeInput(state.settings.age);
  active.gender = state.settings.gender || '';
  active.chatMode = state.settings.chatMode === 'story' ? 'story' : 'wechat';
  active.persona = state.settings.persona || active.persona || DEFAULT_PERSONA;
  active.anchors = state.settings.anchors || '';
  active.sampleDialogue = state.settings.sampleDialogue || '';
  active.appearance = state.settings.appearance || '';
  active.avatarImage = state.settings.avatarImage || '';
  active.refImage = state.settings.refImage || '';
  active.wallpaper = state.settings.wallpaper || '';
  active.affection = state.affection;
  active.mood = state.mood;
  // Workspace 文档只存角色，不从 settings / 顶层镜像写回，避免覆盖编辑器的直接修改。
  removeRetiredMemoryFields(state);
  removeRetiredMemoryFields(state.settings);
  for (const char of state.characters || []) removeRetiredMemoryFields(char);
  active.favorites = Array.isArray(state.favorites) ? state.favorites : [];
  setActiveMessages(state.messages);
  active.widgets = Array.isArray(state.widgets) ? state.widgets : [];
  active.widgetStates = state.widgetStates || {};
}

export function loadCharacterIntoRuntime(char) {
  if (!char) return;
  const state = runtime.state;
  state.activeCharId = char.id;
  state.settings.name = char.name || '林澈';
  state.settings.age = normalizeAgeInput(char.age);
  state.settings.gender = char.gender || '';
  state.settings.chatMode = char.chatMode === 'story' ? 'story' : 'wechat';
  state.settings.persona = char.persona || DEFAULT_PERSONA;
  state.settings.anchors = char.anchors || '';
  state.settings.sampleDialogue = char.sampleDialogue || '';
  state.settings.appearance = char.appearance || '';
  state.settings.avatarImage = char.avatarImage || '';
  state.settings.refImage = char.refImage || '';
  state.settings.wallpaper = char.wallpaper || '';
  state.affection = typeof char.affection === 'number' ? char.affection : 68;
  state.mood = char.mood || '在线等你';
  removeRetiredMemoryFields(state);
  removeRetiredMemoryFields(state.settings);
  removeRetiredMemoryFields(char);
  state.favorites = Array.isArray(char.favorites) ? char.favorites : [];
  state.messages = Array.isArray(char.messages) ? char.messages : [];
  state.widgets = Array.isArray(char.widgets) ? char.widgets : [];
  state.widgetStates = (char.widgetStates && typeof char.widgetStates === 'object') ? char.widgetStates : {};
}

// v1.3.1 #6：生图后端 parse_size 硬性要求宽高为 16 的倍数，这里统一向下取整到 32 的倍数，
// 比后端门槛再留一档余量。空值/格式非法一律返回 ''，合法值才取整（floor，不四舍五入）。
// 例：900x1350 → 896x1344；1000x700 → 992x672；1024x1024 不变。
export function normalizeImgCustomSize(value) {
  const raw = String(value == null ? '' : value)
    .toLowerCase()
    .replace(/\*/g, 'x')
    .replace(/\s+/g, '')
    .trim();
  if (!/^\d{3,4}x\d{3,4}$/.test(raw)) return '';
  const [w, h] = raw.split('x').map(Number);
  const round32 = n => Math.floor(n / 32) * 32;
  const nw = round32(w);
  const nh = round32(h);
  if (nw < 32 || nh < 32) return '';
  return `${nw}x${nh}`;
}

export function normalizeState(raw) {
  // 必须先取原始版本/对象；默认 settings._v 已是 16，不能用合并结果判定迁移。
  const rawSettings = raw?.settings && typeof raw.settings === 'object' ? raw.settings : {};
  const rawVersion = Number(rawSettings._v) || 0;
  const now = Date.now();
  const base = defaultState();
  const mergedSettings = Object.assign(base.settings, rawSettings);
  mergedSettings.userMd = typeof rawSettings.userMd === 'string'
    ? rawSettings.userMd : buildDefaultUserMd(rawSettings);
  mergedSettings.userMdUpdatedAt = workspaceTimestamp(rawSettings.userMdUpdatedAt, now);
  mergedSettings.curatorAutoMerge = rawSettings.curatorAutoMerge === true;
  mergedSettings.apiKey = String(mergedSettings.apiKey || '');
  mergedSettings.baseUrl = String(mergedSettings.baseUrl || '');
  mergedSettings.model = String(mergedSettings.model || '');
  const next = Object.assign(base, raw || {}, { settings: mergedSettings });
  delete next._backupMeta;
  delete next.__needsV2Write;
  delete next.diaries;
  delete next.dailyNote;
  delete next.dailyLife;

  // v1.4.3：characters 字段存在但不是数组（如被写成字符串），且存档看起来是现代结构，
  // 说明是真的损坏。必须拦住——否则会掉进下面的 legacy 迁移，把顶层 messages 塞进一个
  // 新建的默认角色里，原角色的对话全部丢失。
  const rawChars = raw?.characters;
  const looksModernShape = rawVersion >= 4 || Boolean(raw?.activeCharId);
  if (rawChars != null && !Array.isArray(rawChars) && looksModernShape) {
    throw new Error('存档中的角色列表已损坏');
  }

  // v3 -> v4 migration: promote legacy single companion into first CharacterCard
  // NOTE: must look at the *raw* payload — `base` already carries the default 林澈 card, so
  // testing next.characters here silently kept the default card and threw away old messages.
  if (!Array.isArray(raw?.characters) || !raw.characters.length) {
    // 所有单角色旧字段先进入迁移，不能经 makeCharacterCard 的新字段白名单提前丢失。
    const legacySource = {
      ...rawSettings,
      ...raw,
      id: raw?.activeCharId || 'char_linche',
      name: rawSettings.name || '林澈',
      persona: rawSettings.persona || DEFAULT_PERSONA
    };
    const legacyChar = makeCharacterCard(rawVersion < 16
      ? migrateCharacterToV16(legacySource, rawSettings, now) : legacySource);
    next.characters = [legacyChar];
    next.activeCharId = legacyChar.id;
  } else {
    const rawList = Array.isArray(next.characters) ? next.characters : [];
    const cleanList = rawList.filter(c => c && typeof c === 'object');
    // v1.4.2 R-09：characters:[null] 会让 makeCharacterCard(null) 直接读 opts.id 抛错，
    // 一个 null 就能让整库加载失败，启动 catch 吞掉后会用默认库覆盖存档。
    // 这里先过滤；过滤后一个都不剩，说明存档真坏了，抛出去交给启动层备份 + 降级。
    if (rawList.length > 0 && cleanList.length === 0) {
      throw new Error('存档中的角色列表已损坏');
    }
    const seenCharIds = new Set();
    const rawActive = cleanList.find(c => c.id === raw?.activeCharId) || cleanList[0];
    const mapped = cleanList.map(c => {
      const source = { ...c };
      if (rawVersion < 16 && c === rawActive) {
        // 极早期/未 flush 的备份可能仅在顶层保留旧记忆；角色已有字段（含空值）仍优先。
        for (const key of Object.keys(raw || {})) {
          if (RETIRED_MEMORY_FIELD_RE.test(key) && !Object.hasOwn(source, key)) source[key] = raw[key];
        }
      }
      const card = makeCharacterCard(rawVersion < 16
        ? migrateCharacterToV16(source, c === rawActive ? rawSettings : {}, now)
        : source);
      if (seenCharIds.has(card.id)) {
        let dedupId = `${card.id}_${seenCharIds.size + 1}`;
        while (seenCharIds.has(dedupId)) {
          dedupId = `${card.id}_${Math.random().toString(36).slice(2, 6)}`;
        }
        card.id = dedupId;
      }
      seenCharIds.add(card.id);
      return card;
    });
    next.characters = mapped;
    if (!next.characters.length) next.characters = [makeCharacterCard({})];
    if (!next.characters.some(c => c.id === next.activeCharId)) {
      next.activeCharId = next.characters[0].id;
    }
  }
  const isLegacyDemoText = t => /(零配置演示模式|离线演示模式|点上方「第一步」填好 API Key|点上方蓝色横条填上对话 Key)/.test(String(t || ''));
  next.characters.forEach(card => {
    (card.messages || []).forEach(m => {
      if (m && m.role === 'assistant' && !m.isDemo && isLegacyDemoText(m.text)) m.isDemo = true;
    });
  });

  if (rawVersion < 3) {
    if (rawVersion < 2 && !String(mergedSettings.apiKey || "").trim()) {
      mergedSettings.baseUrl = '';
      mergedSettings.model = '';
    }
    if (mergedSettings.theme === 'deepseek') {
      mergedSettings.theme = 'claude';
    }
  }
  if (!['claude', 'deepseek', 'glass-light', 'glass-dark'].includes(mergedSettings.theme)) {
    mergedSettings.theme = 'claude';
  }
  if (String(mergedSettings.baseUrl || '').includes('opencode.ai/zen') && mergedSettings.apiKey === 'public') {
    mergedSettings.baseUrl = '';
    mergedSettings.apiKey = '';
    mergedSettings.model = '';
  }
  if (rawVersion < 6 && (!raw?.settings?.contextMode || (mergedSettings.maxContextChars || 16000) <= 16000)) {
    mergedSettings.contextMode = 'long';
    mergedSettings.maxContextChars = CONTEXT_TIERS.long.chars;
    mergedSettings.maxContextMsgs = CONTEXT_TIERS.long.msgs;
  }
  // v1.4.0 防飘迁移：旧「超长」默认 12 万字会让人设被超长历史稀释，
  // 只把「从来没手动改过」的存档一次性降到新推荐档，用户自己调过的不动。
  if (rawVersion < 14
      && mergedSettings.contextMode === 'long'
      && Number(raw?.settings?.maxContextChars) === LEGACY_LONG_TIER.chars) {
    mergedSettings.contextMode = 'short';
  }
  const ctxTier = CONTEXT_TIERS[mergedSettings.contextMode] || CONTEXT_TIERS.long;
  if (!mergedSettings.contextMode || !CONTEXT_TIERS[mergedSettings.contextMode]) {
    mergedSettings.contextMode = 'long';
  }
  mergedSettings.maxContextChars = ctxTier.chars;
  mergedSettings.maxContextMsgs = ctxTier.msgs;
  if (!['auto', 'off', 'low', 'high'].includes(mergedSettings.thinkingMode)) {
    mergedSettings.thinkingMode = 'auto';
  }
  if (!['calm', 'balanced', 'vivid'].includes(mergedSettings.temperatureMode)) {
    mergedSettings.temperatureMode = 'balanced';
  }
  if (rawVersion < 11) {
    // Reset previously un-scoped / over-broad model compat caches so endpoints probe cleanly with TTL
    next.nonThinkingModels = [];
    next.noReasoningModels = [];
    next.nonVisionModels = [];
  }
  if (!Array.isArray(next.nonThinkingModels)) next.nonThinkingModels = [];
  if (!Array.isArray(next.noReasoningModels)) next.noReasoningModels = [];
  if (!Array.isArray(next.stickers)) next.stickers = [];
  const pendingCutoff = Date.now() - 20 * 60 * 1000;
  next.pendingImageTasks = Array.isArray(next.pendingImageTasks)
    ? next.pendingImageTasks.filter(t => t && t.placeholderId && t.taskId && (Number(t.createdAt) || 0) >= pendingCutoff)
    : [];
  if (typeof mergedSettings.autoGreetOnOpen !== 'boolean') mergedSettings.autoGreetOnOpen = true;
  mergedSettings.debounceSend = Boolean(mergedSettings.debounceSend);
  mergedSettings.dailyNotify = Boolean(mergedSettings.dailyNotify);
  if (!/^\d{2}:\d{2}$/.test(mergedSettings.notifyMorning || '')) mergedSettings.notifyMorning = '08:30';
  if (!/^\d{2}:\d{2}$/.test(mergedSettings.notifyNight || '')) mergedSettings.notifyNight = '23:30';
  if (!/^\d{3,4}x\d{3,4}$/.test(mergedSettings.imgDefaultSize || '')) mergedSettings.imgDefaultSize = '1152x1536';
  // v1.3.1 #6：存量里像 900x1350 这种非 32 倍数的值，归一化时一并向下取整，
  // 不必等到后端 parse_size 才被拒（格式非法仍清空）
  mergedSettings.imgCustomSize = normalizeImgCustomSize(mergedSettings.imgCustomSize);
  const msFixedModels = ['Tongyi-MAI/Z-Image-Turbo', 'krea/Krea-2-Turbo', 'Qwen/Qwen-Image-2.1'];
  if (!mergedSettings.msImgPreset && !mergedSettings.msImgCustomModel) {
    if (mergedSettings.imgProvider === 'modelscope' && mergedSettings.imgModel) {
      if (msFixedModels.includes(mergedSettings.imgModel)) {
        mergedSettings.msImgPreset = mergedSettings.imgModel;
        mergedSettings.msImgCustomModel = '';
      } else {
        mergedSettings.msImgPreset = 'Tongyi-MAI/Z-Image-Turbo';
        mergedSettings.msImgCustomModel = mergedSettings.imgModel;
      }
    } else {
      mergedSettings.msImgPreset = 'Tongyi-MAI/Z-Image-Turbo';
      mergedSettings.msImgCustomModel = '';
    }
  }
  if (!msFixedModels.includes(mergedSettings.msImgPreset)) mergedSettings.msImgPreset = 'Tongyi-MAI/Z-Image-Turbo';
  mergedSettings.msImgCustomModel = String(mergedSettings.msImgCustomModel || '').trim();
  mergedSettings.imgMsTriggerWord = String(mergedSettings.imgMsTriggerWord || '').trim().slice(0, 160);
  mergedSettings.imgMsBaseArch = String(mergedSettings.imgMsBaseArch || '').trim().slice(0, 120);
  mergedSettings.imgEditModel = String(mergedSettings.imgEditModel || '').trim();
  if (!['auto', 'zh', 'en'].includes(mergedSettings.imgPromptLang)) mergedSettings.imgPromptLang = 'auto';
  // v1.1.0 生图接口能力缓存：按 baseUrl+model 记忆，最多 30 条，超出淘汰最旧项
  {
    const rawImgCompat = (mergedSettings.imgCompatCache && typeof mergedSettings.imgCompatCache === 'object' && !Array.isArray(mergedSettings.imgCompatCache))
      ? mergedSettings.imgCompatCache
      : {};
    const cleanedEntries = [];
    for (const [k, v] of Object.entries(rawImgCompat)) {
      if (!k || !v || typeof v !== 'object') continue;
      cleanedEntries.push([String(k), {
        noResponseFormat: Boolean(v.noResponseFormat),
        noEditSize: Boolean(v.noEditSize),
        editsUseJsonFallback: Boolean(v.editsUseJsonFallback),
        updatedAt: Number(v.updatedAt) || 0
      }]);
    }
    cleanedEntries.sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
    while (cleanedEntries.length > 30) cleanedEntries.shift();
    mergedSettings.imgCompatCache = Object.fromEntries(cleanedEntries);
  }
  if (!mergedSettings.openaiImgModel && mergedSettings.imgProvider === 'openai' && mergedSettings.imgModel) {
    mergedSettings.openaiImgModel = String(mergedSettings.imgModel).trim();
  }
  mergedSettings.openaiImgModel = String(mergedSettings.openaiImgModel || '').trim();
  mergedSettings.msImgApiKey = String(mergedSettings.msImgApiKey || '').trim();
  mergedSettings.openaiImgApiKey = String(mergedSettings.openaiImgApiKey || '').trim();
  // v1.2.0：生图 Key 复用开关的向后兼容。
  // 老备份没有该字段：当初填过独立生图 Key 且与对话 Key 不同 → 视为「不复用」；
  // 否则（从没填过、或填的和对话 Key 一样）→ 复用，保证升级后生图行为零变化。
  // 注意：base.settings 已有该字段默认值，必须看 raw 里是否真的存在，不能看合并后的值
  const rawReuseKey = raw?.settings ? raw.settings.imgReuseChatKey : undefined;
  if (rawReuseKey === undefined || rawReuseKey === null) {
    const chatKey = String(mergedSettings.apiKey || '').trim();
    const rawOwn = String(mergedSettings.imgApiKey || '').trim();
    // 魔搭 ms- 令牌不算「独立 OpenAI Key」，避免老魔搭用户被误判成不复用
    const ownImgKey = String(mergedSettings.openaiImgApiKey || '').trim()
      || (/^ms-/i.test(rawOwn) ? '' : rawOwn);
    mergedSettings.imgReuseChatKey = !(ownImgKey && ownImgKey !== chatKey);
  } else {
    mergedSettings.imgReuseChatKey = Boolean(mergedSettings.imgReuseChatKey);
  }
  const legacyImgKey = String(mergedSettings.imgApiKey || '').trim();
  if (legacyImgKey) {
    if (mergedSettings.imgProvider === 'modelscope' || /^ms-/i.test(legacyImgKey)) {
      if (!mergedSettings.msImgApiKey) mergedSettings.msImgApiKey = legacyImgKey;
    } else {
      if (!mergedSettings.openaiImgApiKey) mergedSettings.openaiImgApiKey = legacyImgKey;
    }
  }
  mergedSettings.privacyLock = Boolean(mergedSettings.privacyLock);
  mergedSettings.privacyPin = String(mergedSettings.privacyPin || '').replace(/\D/g, '').slice(0, 4);
  mergedSettings.nativeStream = Boolean(mergedSettings.nativeStream);
  mergedSettings.userName = String(mergedSettings.userName || '').trim().slice(0, 24);
  mergedSettings.userGender = ['女', '男', ''].includes(mergedSettings.userGender) ? mergedSettings.userGender : '';
  mergedSettings.userBio = String(mergedSettings.userBio || '').trim().slice(0, 180);
  const rawProfiles = (mergedSettings.providerProfiles && typeof mergedSettings.providerProfiles === 'object') ? mergedSettings.providerProfiles : {};
  const cleanProfiles = {};
  for (const [k, v] of Object.entries(rawProfiles)) {
    if (!v || typeof v !== 'object') continue;
    cleanProfiles[k] = {
      baseUrl: String(v.baseUrl || '').trim(),
      apiKey: String(v.apiKey || '').trim(),
      model: String(v.model || '').trim()
    };
  }
  const curBase = String(mergedSettings.baseUrl || '').trim();
  const curKey = String(mergedSettings.apiKey || '').trim();
  const curModel = String(mergedSettings.model || '').trim();
  if (curBase || curKey || curModel) {
    const slot = getProviderSlotKey(curBase);
    if (!cleanProfiles[slot] || (!cleanProfiles[slot].apiKey && curKey)) {
      cleanProfiles[slot] = { baseUrl: curBase, apiKey: curKey, model: curModel };
    }
  }
  // v1.5.0 P1-6：老隐藏槽（openai / siliconflow / openrouter）若不在 custom 且 custom 为空，做一次无损迁移
  if (!cleanProfiles.custom || (!cleanProfiles.custom.baseUrl && !cleanProfiles.custom.apiKey)) {
    for (const hiddenSlot of ['openai', 'siliconflow', 'openrouter']) {
      const hp = cleanProfiles[hiddenSlot];
      if (hp && (hp.apiKey || hp.model)) {
        cleanProfiles.custom = {
          baseUrl: hp.baseUrl || PRESET_PROVIDER_URLS[hiddenSlot] || '',
          apiKey: hp.apiKey || '',
          model: hp.model || ''
        };
        break;
      }
    }
  }
  mergedSettings.providerProfiles = cleanProfiles;
  mergedSettings.autoBackup = mergedSettings.autoBackup !== false;
  mergedSettings.lastAutoBackupAt = Number(mergedSettings.lastAutoBackupAt) || 0;
  mergedSettings.lastAutoBackupMsgCount = Number(mergedSettings.lastAutoBackupMsgCount) || 0;
  mergedSettings.autoBackupSlot = Number(mergedSettings.autoBackupSlot) || 0;
  mergedSettings.hapticsEnabled = mergedSettings.hapticsEnabled !== false;
  if (!['system', 'wenkai', 'serif'].includes(mergedSettings.fontFamily)) mergedSettings.fontFamily = 'system';
  mergedSettings.fontSize = clampFiniteNumber(mergedSettings.fontSize, 13, 20, 15);
  mergedSettings.lineHeight = clampFiniteNumber(mergedSettings.lineHeight, 1.35, 1.9, 1.58);
  mergedSettings.wallpaperOpacity = clampFiniteNumber(mergedSettings.wallpaperOpacity, 0.1, 0.85, 0.42);
  mergedSettings.wallpaperBlur = clampFiniteNumber(mergedSettings.wallpaperBlur, 0, 12, 0);
  mergedSettings.bubbleOpacity = clampFiniteNumber(mergedSettings.bubbleOpacity, 0.65, 1, 0.94);
  if (!['off', 'rain', 'fireplace', 'breeze', 'pink'].includes(mergedSettings.ambientSound)) mergedSettings.ambientSound = 'off';
  mergedSettings.ambientVolume = clampFiniteNumber(mergedSettings.ambientVolume, 0.05, 1, 0.35);
  mergedSettings.ambientTimerMin = clampFiniteNumber(mergedSettings.ambientTimerMin, 0, 120, 0);
  // v1.4.0 副模型与 TTS 字段规整（老存档经 Object.assign 已带默认值，这里只做类型兜底）
  mergedSettings.utilityModel = String(mergedSettings.utilityModel || '').trim();
  mergedSettings.utilityBaseUrl = String(mergedSettings.utilityBaseUrl || '').trim();
  mergedSettings.utilityApiKey = String(mergedSettings.utilityApiKey || '');
  if (!['off', 'openai'].includes(mergedSettings.ttsProvider)) mergedSettings.ttsProvider = 'off';
  mergedSettings.ttsReuseChat = mergedSettings.ttsReuseChat !== false;
  mergedSettings.ttsBaseUrl = String(mergedSettings.ttsBaseUrl || '').trim();
  mergedSettings.ttsApiKey = String(mergedSettings.ttsApiKey || '');
  mergedSettings.ttsModel = String(mergedSettings.ttsModel || 'tts-1').trim() || 'tts-1';
  mergedSettings.ttsVoice = String(mergedSettings.ttsVoice || 'alloy').trim() || 'alloy';
  mergedSettings.ttsAutoPlay = Boolean(mergedSettings.ttsAutoPlay);
  mergedSettings.contextNotify = Boolean(mergedSettings.contextNotify);
  mergedSettings.groupMemory = mergedSettings.groupMemory !== false;
  if (!Array.isArray(next.worldbook)) next.worldbook = [];
  next.worldbook = next.worldbook
    .filter(w => w && typeof w === 'object' && !Array.isArray(w))
    .map((w, idx) => {
      const keys = (Array.isArray(w.keys)
        ? w.keys
        : String(w.keys ?? '').split(/[,，、;\n]+/))
        .map(k => String(k ?? '').trim()).filter(Boolean);
      return {
        ...w,
        id: String(w.id || `wb_import_${Date.now()}_${idx}`),
        name: String(w.name ?? w.comment ?? keys[0] ?? '未命名设定').trim().slice(0, 48),
        keys,
        content: String(w.content ?? '').trim().slice(0, 1200),
        scope: String(w.scope || 'global').trim() || 'global',
        enabled: w.enabled !== false,
        constant: w.constant !== undefined ? Boolean(w.constant) : keys.length === 0,
        priority: Number.isFinite(Number(w.priority)) ? Number(w.priority) : 10,
        createdAt: Number(w.createdAt) || Date.now()
      };
    })
    .filter(w => w.content);
  if (!Array.isArray(next.moments)) next.moments = [];
  if (!Array.isArray(next.groups)) next.groups = [];
  next.groups = next.groups.map(g => g && Array.isArray(g.messages)
    ? { ...g, messages: normalizeMessages(g.messages, now) } : g);
  next.activeGroupId = String(next.activeGroupId || '').trim();
  if (next.activeGroupId && !next.groups.some(g => g && g.id === next.activeGroupId)) {
    next.activeGroupId = '';
  }
  mergedSettings._v = STATE_VERSION;
  next._v = STATE_VERSION;

  const active = next.characters.find(c => c.id === next.activeCharId) || next.characters[0];
  next.activeCharId = active.id;
  next.settings.name = active.name;
  next.settings.age = normalizeAgeInput(active.age);
  next.settings.gender = active.gender || '';
  next.settings.chatMode = active.chatMode === 'story' ? 'story' : 'wechat';
  next.settings.persona = active.persona;
  next.settings.anchors = active.anchors || '';
  next.settings.sampleDialogue = active.sampleDialogue || '';
  next.settings.appearance = active.appearance || '';
  next.settings.avatarImage = sanitizeMediaUrl(active.avatarImage || next.settings.avatarImage);
  next.settings.refImage = sanitizeMediaUrl(active.refImage);
  next.settings.wallpaper = sanitizeMediaUrl(active.wallpaper || next.settings.wallpaper);
  next.affection = active.affection;
  next.mood = active.mood;
  removeRetiredMemoryFields(next);
  removeRetiredMemoryFields(mergedSettings);
  next.favorites = active.favorites;
  next.messages = active.messages;
  next.widgets = active.widgets;
  next.widgetStates = active.widgetStates;
  return next;
}

// v1.5.0 P0-4：安全 setter，修改活跃角色数组时同步写回 activeChar（及当前分支），防止双镜像引用断裂。
export function setActiveMessages(nextMessages) {
  const arr = Array.isArray(nextMessages) ? nextMessages : [];
  runtime.state.messages = arr;
  const active = getActiveCharacter();
  if (active) {
    active.messages = arr;
    if (Array.isArray(active.branches) && active.branches.length) {
      const activeBranch = active.branches.find(b => b && b.id === active.activeBranchId) || active.branches[0];
      if (activeBranch) activeBranch.messages = arr;
    }
  }
  return arr;
}

// v1.5.0 P1-2：删角色联动清理孤儿数据（日记 / 群聊成员 / 生图任务 / 角色专属世界观 / 窗口锚点）
export function deleteCharacterById(charId) {
  const state = runtime.state;
  if (!charId || !Array.isArray(state.characters) || state.characters.length <= 1) return false;
  if (!state.characters.some(c => c && c.id === charId)) return false;

  state.characters = state.characters.filter(c => c && c.id !== charId);
  if (Array.isArray(state.pendingImageTasks)) {
    state.pendingImageTasks = state.pendingImageTasks.filter(t => t && t.charId !== charId);
  }
  if (Array.isArray(state.worldbook)) {
    state.worldbook = state.worldbook.filter(w => w && w.scope !== charId);
  }
  if (Array.isArray(state.moments)) {
    state.moments = state.moments.filter(m => m && m.charId !== charId);
  }
  if (Array.isArray(state.groups)) {
    const nextGroups = [];
    for (const g of state.groups) {
      if (!g) continue;
      if (Array.isArray(g.memberIds)) {
        g.memberIds = g.memberIds.filter(id => id !== charId);
      }
      if (!Array.isArray(g.memberIds) || g.memberIds.length < 2) {
        if (state.activeGroupId === g.id) state.activeGroupId = '';
        continue;
      }
      nextGroups.push(g);
    }
    state.groups = nextGroups;
  }
  if (runtime.windowAnchorByChar instanceof Map) {
    const prefix = `${charId}@`;
    for (const k of [...runtime.windowAnchorByChar.keys()]) {
      if (k.startsWith(prefix)) runtime.windowAnchorByChar.delete(k);
    }
  }
  if (runtime.pendingImgCountByChar instanceof Map) {
    runtime.pendingImgCountByChar.delete(charId);
  }
  markStateDirty({ all: true });
  return true;
}

let warnTimer = null;

export function showWarn(msg, isInfo = false, action = null, durationMs = 0) {
  const box = document.getElementById('warnToast');
  const txt = document.getElementById('warnToastText');
  if (!box || !txt) return;
  if (warnTimer) {
    clearTimeout(warnTimer);
    warnTimer = null;
  }
  const oldAct = box.querySelector('.warn-toast-act');
  if (oldAct) oldAct.remove();
  txt.textContent = msg;
  box.classList.toggle('info', Boolean(isInfo));
  if (action && action.label && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'warn-toast-act';
    btn.textContent = action.label;
    btn.onclick = () => {
      if (warnTimer) { clearTimeout(warnTimer); warnTimer = null; }
      box.classList.remove('show');
      btn.remove();
      action.onClick();
    };
    const closeBtn = document.getElementById('closeWarnBtn');
    box.insertBefore(btn, closeBtn || null);
  }
  box.classList.add('show');
  if (durationMs > 0) {
    warnTimer = setTimeout(() => {
      warnTimer = null;
      box.classList.remove('show');
    }, durationMs);
  }
}

// Saves are serialised on one chain: a caller that mutates state and then awaits flushSaveNow()
// is guaranteed to have its snapshot on disk, even when an earlier write is still running.
// Duplicate calls with no mutation in between (visibilitychange + appStateChange) are merged.
let saveChain = Promise.resolve();
let mutationSeq = 0;
let lastQueuedSeq = -1;
let dirtyAll = false;
const dirtyCharIds = new Set();
const dirtyStores = new Set();

export function markStateDirty(opts = null) {
  if (!opts || opts.all) {
    dirtyAll = true;
    return;
  }
  if (opts.charId) dirtyCharIds.add(String(opts.charId));
  if (Array.isArray(opts.charIds)) {
    for (const cid of opts.charIds) if (cid) dirtyCharIds.add(String(cid));
  }
  if (opts.store) dirtyStores.add(String(opts.store));
  if (Array.isArray(opts.stores)) {
    for (const s of opts.stores) if (s) dirtyStores.add(String(s));
  }
}

function consumeDirtyHint(forceAll = false, forceCharFlush = false) {
  const hint = {
    all: Boolean(forceAll || dirtyAll),
    charIds: new Set(dirtyCharIds),
    stores: new Set(dirtyStores)
  };
  if (forceCharFlush && !hint.all && runtime.state?.activeCharId) {
    hint.charIds.add(runtime.state.activeCharId);
  }
  if (!hint.all && !hint.charIds.size && !hint.stores.size) {
    if (runtime.state?.activeCharId) hint.charIds.add(runtime.state.activeCharId);
    hint.stores.add(DB_STORES.MOMENTS);
    hint.stores.add(DB_STORES.WORLDBOOK);
    hint.stores.add(DB_STORES.GROUPS);
  }
  dirtyAll = false;
  dirtyCharIds.clear();
  dirtyStores.clear();
  return hint;
}

function clearPendingSaveTimers() {
  clearTimeout(runtime.saveTimer);
  runtime.saveTimer = null;
  if (runtime.saveIdleHandle && typeof globalThis.cancelIdleCallback === 'function') {
    try { globalThis.cancelIdleCallback(runtime.saveIdleHandle); } catch {}
  }
  runtime.saveIdleHandle = null;
}

let lastFailedSave = false;

function isSaveCommittedAt(seq) {
  return Boolean(
    !runtime.storageDegraded && !lastFailedSave
    && mutationSeq === seq && lastQueuedSeq === seq
    && !runtime.saveTimer && !runtime.saveIdleHandle
  );
}

// Resolves to true only when the current state is fully saved with no newer mutation pending.
export async function flushSaveNow(options = {}) {
  clearPendingSaveTimers();
  const force = Boolean(options?.force);
  const seq = mutationSeq;
  // v1.4.2 R-09：存档读坏时处于降级只读态，任何写回都会用默认库覆盖原始数据
  if (runtime.storageDegraded) return false;
  if (!force && !lastFailedSave && seq === lastQueuedSeq) {
    // 与普通写入分支共用严格的提交谓词。saveChain 会消费写入异常，单看链已完成
    // 不能把失败保存当成 GC 可信任的提交证明。
    return saveChain.then(() => isSaveCommittedAt(seq));
  }
  lastQueuedSeq = seq;
  const dirtyHint = consumeDirtyHint(Boolean(options?.all || lastFailedSave), force);
  saveChain = saveChain
    .then(async () => {
      const effectiveHint = (dirtyAll || lastFailedSave)
        ? { all: true, charIds: new Set(dirtyHint.charIds), stores: new Set(dirtyHint.stores) }
        : dirtyHint;
      try {
        flushActiveCharToList();
        await StorageAdapter.set(STORE_KEY, runtime.state, effectiveHint);
        lastFailedSave = false;
      } catch (err) {
        // 下次重试回退全量并撤销已提交序号，确保无新改动时普通 flush 仍会补写失败分片
        lastFailedSave = true;
        lastQueuedSeq = -1;
        dirtyAll = true;
        showWarn(`本地存储空间不足或写入失败：${err.message || '请导出备份并清理部分旧组件'}`);
      }
    })
    .catch(() => {});
  return saveChain.then(() => isSaveCommittedAt(seq));
}

// Import / reset replace the whole library: any write already queued or running still holds the
// OLD state and would land after the new snapshot. Wait for the chain to drain before swapping.
export async function cancelPendingSavesAndWait() {
  clearPendingSaveTimers();
  lastFailedSave = false;
  lastQueuedSeq = -1;
  dirtyAll = true;
  dirtyCharIds.clear();
  dirtyStores.clear();
  try {
    await saveChain;
  } catch {}
}

// Destructive library replacement must share the exact same write chain as ordinary saves.
// The returned promise preserves commit errors for the caller's rollback, while the chain
// itself remains usable for saves queued after this snapshot.
export function commitStateSnapshotNow(snapshot) {
  clearPendingSaveTimers();
  const commit = saveChain.then(() => StorageAdapter.set(STORE_KEY, snapshot, { all: true }));
  saveChain = commit.catch(() => {});
  return commit;
}

export function removeStateStorageNow() {
  clearPendingSaveTimers();
  const removal = saveChain.then(() => StorageAdapter.remove(STORE_KEY));
  saveChain = removal.catch(() => {});
  return removal;
}

// 注意：传入 { store } 时仅标记对应分片表，若同时改动了角色/消息请一并传 charId 或使用 { all: true }
export function scheduleSave(dirtyOpts = null) {
  mutationSeq++;
  bumpMediaGcEpoch();
  if (dirtyOpts) {
    markStateDirty(dirtyOpts);
  } else {
    if (runtime.state?.activeCharId) dirtyCharIds.add(runtime.state.activeCharId);
    // 无参调用可能伴随世界书/群聊/动态变更，补足单键小表防止分片写漏
    dirtyStores.add(DB_STORES.MOMENTS);
    dirtyStores.add(DB_STORES.WORLDBOOK);
    dirtyStores.add(DB_STORES.GROUPS);
  }
  clearTimeout(runtime.saveTimer);
  runtime.saveTimer = setTimeout(() => {
    runtime.saveTimer = null;
    // The write serialises the whole library; run it when the main thread is idle so it does not
    // collide with bubble rendering / image decode (the "回两条消息会卡" symptom).
    if (typeof globalThis.requestIdleCallback === 'function') {
      if (runtime.saveIdleHandle) {
        try { globalThis.cancelIdleCallback(runtime.saveIdleHandle); } catch {}
      }
      runtime.saveIdleHandle = globalThis.requestIdleCallback(() => {
        runtime.saveIdleHandle = null;
        void flushSaveNow();
      }, { timeout: 1500 });
      return;
    }
    void flushSaveNow();
  }, 350);
}

// ---- Model Compatibility Cache (BaseURL + Model Scoped with TTL) ----
export const MODEL_COMPAT_TTL_MS = 6 * 60 * 60 * 1000;
export const VISION_COMPAT_TTL_MS = 24 * 60 * 60 * 1000;

export function getModelEndpointKey(baseUrl, modelName) {
  const m = String(modelName || '').trim().toLowerCase();
  if (!m) return '';
  let hostKey = String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  try {
    const u = new URL(hostKey);
    hostKey = `${u.origin}${u.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {}
  return `${hostKey || 'default'}::${m}`;
}

export function isModelFieldUnsupported(list, modelName, baseUrl = runtime.state.settings.baseUrl, ttlMs = MODEL_COMPAT_TTL_MS) {
  const epKey = getModelEndpointKey(baseUrl, modelName);
  if (!epKey || !Array.isArray(list)) return false;
  const now = Date.now();
  return list.some(item => {
    if (typeof item === 'string') return false;
    if (!item || typeof item !== 'object') return false;
    return item.key === epKey && (now - (Number(item.at) || 0) <= ttlMs);
  });
}

export function markModelFieldUnsupported(prop, modelName, baseUrl = runtime.state.settings.baseUrl) {
  const state = runtime.state;
  const epKey = getModelEndpointKey(baseUrl, modelName);
  if (!epKey) return;
  if (!Array.isArray(state[prop])) state[prop] = [];
  const now = Date.now();
  state[prop] = state[prop].filter(item => item && typeof item === 'object' && item.key && item.key !== epKey);
  state[prop].push({ key: epKey, at: now });
  if (state[prop].length > 40) state[prop] = state[prop].slice(-40);
  scheduleSave();
}

export function clearModelCompatCache(baseUrl = '', modelName = '', clearAll = false) {
  const state = runtime.state;
  if (clearAll) {
    state.nonThinkingModels = [];
    state.noReasoningModels = [];
    state.nonVisionModels = [];
    // v1.1.0：设置页「清理兼容缓存」语义统一，连带清空生图端点能力缓存
    state.settings.imgCompatCache = {};
    if (runtime.onVisionCompatChange) runtime.onVisionCompatChange();
    return;
  }
  const epKey = getModelEndpointKey(baseUrl, modelName);
  if (!epKey) return;
  for (const prop of ['nonThinkingModels', 'noReasoningModels', 'nonVisionModels']) {
    if (Array.isArray(state[prop])) {
      state[prop] = state[prop].filter(item => item && typeof item === 'object' && item.key !== epKey);
    }
  }
  if (state.settings.imgCompatCache && typeof state.settings.imgCompatCache === 'object') {
    delete state.settings.imgCompatCache[epKey];
  }
  if (runtime.onVisionCompatChange) runtime.onVisionCompatChange();
}

// ---- v1.1.0 生图端点能力缓存（imgCompatCache：键 `${base}::${model}`，上限 30 条）----
export function getImgCompatEntry(baseUrl, modelName) {
  const cache = runtime.state.settings.imgCompatCache;
  const epKey = getModelEndpointKey(baseUrl, modelName);
  if (!epKey || !cache || typeof cache !== 'object') return null;
  const entry = cache[epKey];
  return (entry && typeof entry === 'object') ? entry : null;
}

export function updateImgCompatEntry(baseUrl, modelName, patch = {}) {
  const state = runtime.state;
  const epKey = getModelEndpointKey(baseUrl, modelName);
  if (!epKey) return;
  if (!state.settings.imgCompatCache || typeof state.settings.imgCompatCache !== 'object') {
    state.settings.imgCompatCache = {};
  }
  const prev = (state.settings.imgCompatCache[epKey] && typeof state.settings.imgCompatCache[epKey] === 'object')
    ? state.settings.imgCompatCache[epKey]
    : {};
  state.settings.imgCompatCache[epKey] = {
    noResponseFormat: Boolean(prev.noResponseFormat) || Boolean(patch.noResponseFormat),
    noEditSize: Boolean(prev.noEditSize) || Boolean(patch.noEditSize),
    editsUseJsonFallback: Boolean(prev.editsUseJsonFallback) || Boolean(patch.editsUseJsonFallback),
    updatedAt: Date.now()
  };
  // 上限保护：最多 30 条，超出按 updatedAt 淘汰最旧项
  const entries = Object.entries(state.settings.imgCompatCache)
    .sort((a, b) => (a[1]?.updatedAt || 0) - (b[1]?.updatedAt || 0));
  while (entries.length > 30) {
    const oldest = entries.shift();
    if (oldest) delete state.settings.imgCompatCache[oldest[0]];
  }
  scheduleSave();
}

export function deleteImgCompatEntry(baseUrl, modelName) {
  const cache = runtime.state.settings.imgCompatCache;
  const epKey = getModelEndpointKey(baseUrl, modelName);
  if (!epKey || !cache || typeof cache !== 'object') return;
  if (cache[epKey]) {
    delete cache[epKey];
    scheduleSave();
  }
}

export function isModelMarkedNonVision(modelName, baseUrl = runtime.state.settings.baseUrl) {
  return isModelFieldUnsupported(runtime.state.nonVisionModels, modelName, baseUrl, VISION_COMPAT_TTL_MS);
}

export function markModelNonVision(modelName, baseUrl = runtime.state.settings.baseUrl) {
  markModelFieldUnsupported('nonVisionModels', modelName, baseUrl);
  if (runtime.onVisionCompatChange) runtime.onVisionCompatChange();
}

export function isModelMarkedNoThinking(modelName, baseUrl = runtime.state.settings.baseUrl) {
  return isModelFieldUnsupported(runtime.state.nonThinkingModels, modelName, baseUrl, MODEL_COMPAT_TTL_MS);
}

export function isModelMarkedNoReasoning(modelName, baseUrl = runtime.state.settings.baseUrl) {
  return isModelFieldUnsupported(runtime.state.noReasoningModels, modelName, baseUrl, MODEL_COMPAT_TTL_MS);
}


export function getEffectiveChatConfig(charId = runtime.state.activeCharId) {
  const state = runtime.state;
  const char = (state.characters || []).find(c => c.id === charId) || getActiveCharacter();
  const ov = char?.modelOverride;
  if (ov?.enabled && ov.baseUrl && ov.model) {
    const ovBase = String(ov.baseUrl).trim();
    const sameEndpoint = !ovBase || normalizeEndpointUrl(ovBase) === normalizeEndpointUrl(state.settings.baseUrl);
    return {
      baseUrl: ovBase,
      apiKey: String(ov.apiKey || (sameEndpoint ? state.settings.apiKey : '') || '').trim(),
      model: String(ov.model).trim(),
      isOverride: true
    };
  }
  return {
    baseUrl: String(state.settings.baseUrl || '').trim(),
    apiKey: String(state.settings.apiKey || '').trim(),
    model: String(state.settings.model || '').trim(),
    isOverride: false
  };
}
