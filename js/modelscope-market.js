import { escapeHtml, fetchWithTimeout, openExternalUrl } from './utils.js';

const MODELSCOPE_OPTIONS_URL = 'https://modelscope.cn/openapi/v1/model/aigc/options';
const MODELSCOPE_MODELS_URL = 'https://modelscope.cn/api/v1/dolphin/models';
const MODELSCOPE_DETAIL_BASE_URL = 'https://modelscope.cn/api/v1/models/';

export const MS_ARCH_BLACKLIST_RE = /(^|[-_])(wan|ltx|video|t2v|i2v|music|audio|ace[-_]?step|tts|speech|cogvideo|hunyuan[-_]?video|mochi|kling|seedance)/i;
export const MS_LORA_CONTROL_RE = /(controlnet|openpose|canny|depth|inpaint|ip-?adapter)/i;
const MS_TRIGGER_NEGATIVE_RE = /(无需触发词|不需要触发词|无触发词|no\s*trigger|not\s*required)/i;
const MS_TRIGGER_EMPTY_EXACT_RE = /^(?:无|无需|没有|暂无|none|null|n\/a|-)$/i;
const MS_TRIGGER_LINE_RE = /(?:触发词|Trigger\s*Words?)\s*(?:\*\*|__)?\s*[：:]\s*(?:\*\*|__)?\s*([^\n\r。；;]{1,80})/i;

export const MS_PRIORITY_ARCH_LABELS = [
  'Z-Image',
  'Qwen-Image',
  'Krea-2',
  'FLUX.2',
  'HiDream-Image',
  'Ideogram-4',
  'MOSS-Image',
  'Fibo-2.0',
  'MiniMax-H3-Image',
  'Ming-Image'
];

export const MS_FALLBACK_ARCHITECTURES = [
  { label: 'Z-Image', values: ['Z_IMAGE_TURBO', 'Z_IMAGE'] },
  {
    label: 'Qwen-Image',
    values: [
      'QWEN_IMAGE_20_B', 'FIRERED_IMAGE_EDIT', 'QWEN_IMAGE_2512',
      'QWEN_IMAGE_EDIT_2509', 'QWEN_IMAGE_EDIT_2511', 'QWEN_IMAGE_EDIT',
      'QWEN_IMAGE_2_1', 'QWEN_IMAGE_2_1_TURBO'
    ]
  },
  { label: 'Krea-2', values: ['KREA_2', 'KREA_2_TURBO'] },
  {
    label: 'FLUX.2',
    values: ['FLUX_2', 'FLUX2_KLEIN_BASE_4B', 'FLUX2_KLEIN_BASE_9B', 'FLUX2_KLEIN_9B', 'FLUX2_KLEIN_4B', 'FLUX2_DEV']
  },
  { label: 'HiDream-Image', values: ['HIDREAM_O1', 'HIDREAM_O1_IMAGE'] },
  { label: 'Ideogram-4', values: ['IDEOGRAM_4', 'IDEOGRAM_4_FP8_IMAGE'] },
  { label: 'MOSS-Image', values: ['MOSS_IMAGE_SFT'] },
  { label: 'Fibo-2.0', values: ['FIBO_2_0', 'FIBO_2_0_DEV', 'FIBO_2_0_EDIT_TURBO'] },
  { label: 'MiniMax-H3-Image', values: ['MINIMAX_H3_IMAGE'] },
  { label: 'Ming-Image', values: ['MING_IMAGE_0_2_DESIGN'] },
  { label: 'FLUX.1', values: ['FLUX_1', 'FLUX1_DEV', 'FLUX1_KONTEXT'] },
  { label: 'SDXL', values: ['SD_XL'] },
  { label: 'SD1.5', values: ['SD_1_5'] },
  { label: 'SD3', values: ['SD_3'] }
];

const MS_SORT_VALUES = new Set(['AigcRecommend', 'DownloadsCount', 'StarsCount', 'GmtModified']);
const MS_STYLE_SHORTCUTS = ['写实', '胶片', '二次元', '古风', '人像'];
const MS_VIDEO_EXT_RE = /\.(mp4|webm|mov|avi|m4v)(\?|$)/i;
const MS_DIRECT_REPO_RE = /^[^\s/]+\/[^\s/]+$/;

let cachedArchitectures = null;

function cloneArchitectures(list) {
  return list.map(item => ({
    label: item.label,
    values: [...item.values]
  }));
}

export function parseModelScopeArchitectures(rawList) {
  if (!Array.isArray(rawList) || !rawList.length) {
    return cloneArchitectures(MS_FALLBACK_ARCHITECTURES);
  }
  const byLabel = new Map();
  const orderKeys = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const code = String(raw.id || raw.code || raw.value || '').trim();
    const label = String(raw.label || raw.name || raw.Name || code).trim();
    if (!code && !label) continue;
    if (MS_ARCH_BLACKLIST_RE.test(code) || MS_ARCH_BLACKLIST_RE.test(label)) continue;

    const codes = [];
    if (code) codes.push(code);
    if (Array.isArray(raw.subtypes)) {
      for (const sub of raw.subtypes) {
        const subCode = String(sub?.id || sub?.code || sub?.value || '').trim();
        const subLabel = String(sub?.label || sub?.name || '').trim();
        if (!subCode) continue;
        if (MS_ARCH_BLACKLIST_RE.test(subCode) || (subLabel && MS_ARCH_BLACKLIST_RE.test(subLabel))) continue;
        if (!codes.includes(subCode)) codes.push(subCode);
      }
    }
    if (!codes.length) continue;

    const key = label.toLowerCase();
    if (!byLabel.has(key)) {
      byLabel.set(key, { label, values: [...codes] });
      orderKeys.push(key);
    } else {
      const existing = byLabel.get(key);
      for (const c of codes) {
        if (!existing.values.includes(c)) existing.values.push(c);
      }
    }
  }
  if (!orderKeys.length) {
    return cloneArchitectures(MS_FALLBACK_ARCHITECTURES);
  }

  const priorityRank = new Map(MS_PRIORITY_ARCH_LABELS.map((lbl, idx) => [lbl.toLowerCase(), idx]));
  const prioritized = [];
  const rest = [];
  for (const key of orderKeys) {
    const entry = byLabel.get(key);
    if (priorityRank.has(key)) prioritized.push({ entry, rank: priorityRank.get(key) });
    else rest.push(entry);
  }
  prioritized.sort((a, b) => a.rank - b.rank);
  return [...prioritized.map(x => x.entry), ...rest];
}

export async function fetchModelScopeArchitectures({ forceRefresh = false } = {}) {
  if (!forceRefresh && Array.isArray(cachedArchitectures) && cachedArchitectures.length) {
    return cloneArchitectures(cachedArchitectures);
  }
  try {
    const res = await fetchWithTimeout(MODELSCOPE_OPTIONS_URL, { method: 'GET' }, 10000);
    if (!res?.ok) throw new Error(`HTTP ${res?.status || 0}`);
    const json = await res.json();
    const raw = json?.data?.base_architectures || json?.Data?.base_architectures || json?.base_architectures;
    const parsed = parseModelScopeArchitectures(raw);
    if (Array.isArray(raw) && raw.length && parsed.length) {
      cachedArchitectures = parsed;
    }
    return cloneArchitectures(parsed);
  } catch {
    return cloneArchitectures(MS_FALLBACK_ARCHITECTURES);
  }
}

export function buildModelScopeModelsPayload({
  aigcType = 'LoRA',
  sortBy = 'AigcRecommend',
  foundationValues = [],
  keyword = '',
  pageNumber = 1,
  pageSize = 30
} = {}) {
  const safeSort = MS_SORT_VALUES.has(sortBy) ? sortBy : 'AigcRecommend';
  const safePageSize = Math.max(1, Math.min(50, Number(pageSize) || 30));
  const safePageNum = Math.max(1, Number(pageNumber) || 1);
  const body = {
    PageSize: safePageSize,
    PageNumber: safePageNum,
    SortBy: safeSort,
    IsAigc: true,
    Name: String(keyword || '').trim(),
    IsStar: false
  };
  if (aigcType === 'LoRA' || aigcType === 'Checkpoint') {
    body.SingleCriterion = [
      {
        category: 'aigc_type',
        DateType: 'string',
        predicate: 'equal',
        StringValue: aigcType
      }
    ];
  }
  const cleanFoundation = Array.isArray(foundationValues)
    ? foundationValues.map(v => String(v || '').trim()).filter(Boolean)
    : [];
  if (cleanFoundation.length) {
    body.Criterion = [
      {
        category: 'sub_vision_foundation',
        predicate: 'contains',
        values: cleanFoundation
      }
    ];
  }
  return body;
}

export function extractModelScopeRepoId(item) {
  if (!item || typeof item !== 'object') return '';
  const path = String(item.Path ?? item.path ?? '').trim();
  const name = String(item.Name ?? item.name ?? '').trim();
  if (path && name) return `${path}/${name}`;
  return String(item.ModelId || item.modelId || item.Id || item.id || name || '').trim();
}

function normalizeCoverUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || MS_VIDEO_EXT_RE.test(s)) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('/')) return `https://modelscope.cn${s}`;
  if (/^[\w.-]+\//.test(s)) return `https://modelscope.cn/${s}`;
  return '';
}

export function extractModelScopeCoverUrl(item) {
  if (!item || typeof item !== 'object') return '';
  const candidates = [];
  if (Array.isArray(item.CoverImages)) {
    for (const c of item.CoverImages) {
      candidates.push(typeof c === 'string' ? c : (c?.url || c?.Url || c?.imageUrl || c?.coverUrl || ''));
    }
  }
  const versions = item.MuseInfo?.versions;
  if (Array.isArray(versions)) {
    for (const ver of versions) {
      if (Array.isArray(ver?.coverImages)) {
        for (const c of ver.coverImages) {
          candidates.push(typeof c === 'string' ? c : (c?.url || c?.Url || c?.imageUrl || ''));
        }
      }
    }
  }
  if (Array.isArray(item.MuseInfo?.model?.coverImages)) {
    for (const c of item.MuseInfo.model.coverImages) {
      candidates.push(typeof c === 'string' ? c : (c?.url || c?.Url || ''));
    }
  }
  if (item.MuseInfo?.model?.coverImage) candidates.push(item.MuseInfo.model.coverImage);
  if (item.CoverImage) candidates.push(item.CoverImage);

  for (const raw of candidates) {
    const normalized = normalizeCoverUrl(raw);
    if (normalized) return normalized;
  }
  return '';
}

export function normalizeAndFilterModelScopeItems(rawModels, aigcType = 'LoRA') {
  if (!Array.isArray(rawModels)) return [];
  const out = [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const repoId = extractModelScopeRepoId(item);
    if (!repoId) continue;

    const sup = String(item.SupportInference || '').trim();
    const itemType = String(item.AigcType || '').trim();
    if (aigcType === 'LoRA') {
      if (sup !== 'txt2img') continue;
    } else {
      if (sup !== 'txt2img' && sup !== 'img2img') continue;
    }

    const chineseName = String(item.ChineseName || '').trim();
    const description = String(item.Description || '').replace(/\s+/g, ' ').trim();
    if (aigcType === 'LoRA' || itemType === 'LoRA') {
      const checkText = `${repoId} ${chineseName} ${description}`;
      if (MS_LORA_CONTROL_RE.test(checkText)) continue;
    }

    const subFoundation = String(item.SubVisionFoundation || item.MuseInfo?.stableDiffusionSubVersion || '').trim();
    const foundationDesc = String(
      item.MuseInfo?.stableDiffusionSubVersionDesc ||
      item.MuseInfo?.stableDiffusionVersionDesc ||
      subFoundation
    ).trim();

    out.push({
      repoId,
      name: String(item.Name || '').trim(),
      path: String(item.Path || '').trim(),
      chineseName,
      description,
      aigcType: itemType || (aigcType !== 'all' ? aigcType : ''),
      supportInference: sup,
      subVisionFoundation: subFoundation,
      foundationDesc,
      downloads: Number(item.Downloads) || 0,
      stars: Number(item.Stars) || 0,
      coverUrl: extractModelScopeCoverUrl(item),
      triggerWords: Array.isArray(item.TriggerWords)
        ? item.TriggerWords.map(w => String(w || '').trim()).filter(Boolean)
        : []
    });
  }
  return out;
}

function cleanTriggerToken(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s
    .replace(/[(（]\s*(?:推荐)?(?:权重|weight|strength)?\s*[:：]?\s*\d+(?:\.\d+)?\s*[)）]/gi, '')
    .replace(/[:：]\s*\d+(?:\.\d+)?\s*$/g, '')
    .replace(/^[\s'"`“”‘’*]+|[\s'"`“”‘’*]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  if (MS_TRIGGER_NEGATIVE_RE.test(s)) return '';
  if (MS_TRIGGER_EMPTY_EXACT_RE.test(s.replace(/\s+/g, ''))) return '';
  return s;
}

function finalizeTriggerList(tokens) {
  const seen = new Set();
  const list = [];
  for (const raw of tokens) {
    const cleaned = cleanTriggerToken(raw);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(cleaned);
  }
  return list.join(', ').slice(0, 160).trim();
}

export function extractModelScopeTriggerWords(detailOrItem) {
  if (!detailOrItem || typeof detailOrItem !== 'object') return '';
  const d = (detailOrItem.Data && typeof detailOrItem.Data === 'object')
    ? detailOrItem.Data
    : ((detailOrItem.data && typeof detailOrItem.data === 'object') ? detailOrItem.data : detailOrItem);

  const structuredCandidates = [
    d.TriggerWords,
    d.triggerWords,
    d.trigger_words,
    d.AigcInfo?.TriggerWords,
    d.AigcInfo?.trigger_words,
    d.MuseInfo?.TriggerWords,
    d.MuseInfo?.triggerWords,
    d.MuseInfo?.versions?.[0]?.triggerWords
  ];
  for (const cand of structuredCandidates) {
    if (Array.isArray(cand)) {
      const joinedRaw = cand.map(x => String(x || '').trim()).filter(Boolean).join(', ');
      if (joinedRaw && MS_TRIGGER_NEGATIVE_RE.test(joinedRaw)) return '';
      const result = finalizeTriggerList(cand);
      if (result) return result;
    } else if (typeof cand === 'string' && cand.trim()) {
      if (MS_TRIGGER_NEGATIVE_RE.test(cand)) return '';
      const result = finalizeTriggerList(cand.split(/[,，\n]+/));
      if (result) return result;
    }
  }

  const textSources = [d.Description, d.description, d.ReadMeContent, d.readme];
  for (const src of textSources) {
    const txt = String(src || '');
    if (!txt) continue;
    const match = txt.match(MS_TRIGGER_LINE_RE);
    if (!match?.[1]) continue;
    const rawLine = match[1].trim();
    if (MS_TRIGGER_NEGATIVE_RE.test(rawLine)) return '';
    const cleaned = finalizeTriggerList(rawLine.split(/[,，、\n]+/));
    if (cleaned) return cleaned.slice(0, 160);
  }
  return '';
}

export async function fetchModelScopeTriggerWords(repoId, listItem = null) {
  if (listItem) {
    const fromItem = extractModelScopeTriggerWords(listItem);
    if (fromItem) return fromItem;
  }
  const cleanRepo = String(repoId || '').trim();
  if (!cleanRepo || !MS_DIRECT_REPO_RE.test(cleanRepo)) return '';
  try {
    const safePath = cleanRepo.split('/').map(seg => encodeURIComponent(seg)).join('/');
    const res = await fetchWithTimeout(`${MODELSCOPE_DETAIL_BASE_URL}${safePath}`, { method: 'GET' }, 3500);
    if (!res?.ok) return '';
    const json = await res.json();
    return extractModelScopeTriggerWords(json);
  } catch {
    return '';
  }
}

// 选择元数据和模型 ID 绑定；普通模型、直接手填或不匹配的列表项必须清空旧 LoRA 信息。
export function getModelScopeSelectionMetadata(repoId, item = null) {
  const cleanRepo = String(repoId || '').trim();
  const itemRepo = String(item?.repoId || extractModelScopeRepoId(item) || '').trim();
  const isLora = String(item?.aigcType || item?.AigcType || '').toLowerCase() === 'lora';
  if (!cleanRepo || cleanRepo !== itemRepo || !isLora) return { baseArch: '', triggerWord: '' };
  return {
    baseArch: String(item.subVisionFoundation || item.SubVisionFoundation || item.MuseInfo?.stableDiffusionSubVersion || '').trim().slice(0, 120),
    triggerWord: extractModelScopeTriggerWords(item)
  };
}

const triggerFillSessions = new WeakMap();
export function invalidateModelScopeTriggerFill(triggerInput) {
  if (triggerInput) triggerFillSessions.delete(triggerInput);
}

export function fillTriggerWordsForSelection({
  repoId,
  listItem = null,
  modelInput = null,
  triggerInput = null,
  onFilled = null,
  shouldCommit = null
} = {}) {
  const cleanRepo = String(repoId || '').trim();
  const ownerCurrent = () => (typeof shouldCommit !== 'function' || shouldCommit()) &&
    (!modelInput || modelInput.value.trim() === cleanRepo);
  if (!triggerInput || !ownerCurrent()) return;
  const selection = {};
  triggerFillSessions.set(triggerInput, selection);
  triggerInput.value = '';
  triggerInput.dataset.userEdited = '0';
  if (!cleanRepo) return;
  const itemRepo = String(listItem?.repoId || extractModelScopeRepoId(listItem) || '').trim();
  if (itemRepo && itemRepo !== cleanRepo) return;
  const itemType = String(listItem?.aigcType || listItem?.AigcType || '').toLowerCase();
  if (itemType && itemType !== 'lora') return;

  const commit = tw => {
    if (!tw || !ownerCurrent() || triggerFillSessions.get(triggerInput) !== selection) return;
    if (triggerInput.dataset.userEdited === '1' || triggerInput.value.trim() !== '') return;
    triggerInput.value = tw;
    onFilled?.(tw);
  };
  const inline = listItem ? extractModelScopeTriggerWords(listItem) : '';
  if (inline) {
    commit(inline);
    return;
  }

  return fetchModelScopeTriggerWords(cleanRepo, listItem).then(commit).catch(() => {});
}

export async function queryModelScopeAigcModels({
  aigcType = 'LoRA',
  sortBy = 'AigcRecommend',
  foundationValues = [],
  keyword = '',
  pageNumber = 1,
  pageSize = 30,
  signal = null
} = {}) {
  const safePageSize = Math.max(1, Math.min(50, Number(pageSize) || 30));
  let curPage = Math.max(1, Number(pageNumber) || 1);
  const collected = [];
  const seen = new Set();
  let hasMore = false;

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) {
        return { items: collected, nextPage: curPage, hasMore: false, error: '', aborted: true };
      }
      const payload = buildModelScopeModelsPayload({
        aigcType,
        sortBy,
        foundationValues,
        keyword,
        pageNumber: curPage,
        pageSize: safePageSize
      });
      const res = await fetchWithTimeout(MODELSCOPE_MODELS_URL, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: signal || undefined
      }, 15000);
      if (!res?.ok) {
        throw new Error(`HTTP ${res?.status || 0}`);
      }
      const json = await res.json();
      const rawModels = json?.Data?.Model?.Models || json?.Data?.Models || json?.Data?.models || json?.data?.models || json?.Models || [];
      const totalCount = Number(json?.Data?.Model?.TotalCount ?? json?.Data?.TotalCount ?? json?.total ?? 0);
      const filtered = normalizeAndFilterModelScopeItems(rawModels, aigcType);
      for (const item of filtered) {
        if (seen.has(item.repoId)) continue;
        seen.add(item.repoId);
        collected.push(item);
      }
      const pageHasMore = Array.isArray(rawModels) && rawModels.length > 0 && (
        totalCount > 0 ? (curPage * safePageSize < totalCount) : (rawModels.length >= safePageSize)
      );
      curPage += 1;
      hasMore = pageHasMore;
      if (!pageHasMore || collected.length >= 12) break;
    }
    return { items: collected, nextPage: curPage, hasMore, error: '' };
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      return { items: collected, nextPage: curPage, hasMore: false, error: '', aborted: true };
    }
    return {
      items: collected,
      nextPage: curPage,
      hasMore: false,
      error: '无法连接魔搭广场（可能是浏览器跨域或网络限制）。安卓端可直接在线浏览；当前环境也可在上方搜索框直接粘贴 作者/模型名 点击使用'
    };
  }
}

function formatCount(n) {
  const num = Number(n) || 0;
  if (num >= 10000) return `${(num / 10000).toFixed(1).replace(/\.0$/, '')}w`;
  if (num >= 1000) return `${(num / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(num);
}

let marketInitialized = false;
let marketApi = null;

export function initModelScopeMarketModal() {
  if (marketInitialized && marketApi) return marketApi;
  const modal = typeof document !== 'undefined' ? document.getElementById('msMarketModal') : null;
  if (!modal) return null;

  const titleEl = document.getElementById('msMarketTitle');
  const closeBtn = document.getElementById('closeMsMarketBtn');
  const searchInput = document.getElementById('msMarketSearchInput');
  const searchBtn = document.getElementById('msMarketSearchBtn');
  const styleTagsEl = document.getElementById('msMarketStyleTags');
  const typePickerEl = document.getElementById('msMarketTypePicker');
  const sortPickerEl = document.getElementById('msMarketSortPicker');
  const archBarEl = document.getElementById('msMarketArchBar');
  const bodyEl = document.getElementById('msMarketBody');
  const directBarEl = document.getElementById('msMarketDirectBar');
  const statusEl = document.getElementById('msMarketStatus');
  const listEl = document.getElementById('msMarketList');
  const loadMoreBtn = document.getElementById('msMarketLoadMoreBtn');
  const previewOverlay = document.getElementById('msMarketImgPreview');
  const previewImg = document.getElementById('msMarketImgPreviewSrc');

  const state = {
    aigcType: 'LoRA',
    sortBy: 'AigcRecommend',
    foundationLabel: '',
    foundationValues: [],
    keyword: '',
    nextPage: 1,
    hasMore: false,
    loading: false,
    items: [],
    currentModel: '',
    onSelect: null,
    querySeq: 0,
    activeQueryController: null,
    architectures: cloneArchitectures(MS_FALLBACK_ARCHITECTURES)
  };

  function abortActiveQuery() {
    if (state.activeQueryController) {
      try { state.activeQueryController.abort(); } catch {}
      state.activeQueryController = null;
    }
  }

  function closePreview() {
    if (!previewOverlay) return;
    previewOverlay.classList.remove('show');
    if (previewImg) previewImg.removeAttribute('src');
  }

  function openPreview(url) {
    if (!previewOverlay || !previewImg || !url) return;
    previewImg.src = url;
    previewOverlay.classList.add('show');
  }

  function closeModal() {
    state.querySeq++;
    state.loading = false;
    abortActiveQuery();
    closePreview();
    modal.classList.remove('show');
  }

  function selectModel(repoId, item = null) {
    const clean = String(repoId || '').trim();
    if (!clean) return;
    const cb = state.onSelect;
    closeModal();
    cb?.(clean, item);
  }

  function renderDirectBar() {
    if (!directBarEl || !searchInput) return;
    const val = searchInput.value.trim();
    if (MS_DIRECT_REPO_RE.test(val)) {
      directBarEl.style.display = 'flex';
      directBarEl.innerHTML = `<span class="ms-direct-txt">直接使用模型：<code>${escapeHtml(val)}</code></span><span class="ms-direct-go">点击选中 →</span>`;
    } else {
      directBarEl.style.display = 'none';
      directBarEl.innerHTML = '';
    }
  }

  function renderStyleTags() {
    if (!styleTagsEl) return;
    const curKw = searchInput?.value.trim() || '';
    styleTagsEl.innerHTML = '';
    for (const tag of MS_STYLE_SHORTCUTS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `preset-btn ms-style-chip${curKw === tag ? ' active' : ''}`;
      btn.textContent = tag;
      btn.onclick = () => {
        if (searchInput) searchInput.value = tag;
        state.keyword = tag;
        renderStyleTags();
        renderDirectBar();
        runQuery(false);
      };
      styleTagsEl.appendChild(btn);
    }
  }

  function renderArchBar() {
    if (!archBarEl) return;
    archBarEl.innerHTML = '';
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `preset-btn ms-arch-chip${!state.foundationLabel ? ' active' : ''}`;
    allBtn.textContent = '全部';
    allBtn.onclick = () => {
      state.foundationLabel = '';
      state.foundationValues = [];
      renderArchBar();
      runQuery(false);
    };
    archBarEl.appendChild(allBtn);

    for (const arch of state.architectures) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `preset-btn ms-arch-chip${state.foundationLabel === arch.label ? ' active' : ''}`;
      btn.textContent = arch.label;
      btn.onclick = () => {
        state.foundationLabel = arch.label;
        state.foundationValues = [...arch.values];
        renderArchBar();
        runQuery(false);
      };
      archBarEl.appendChild(btn);
    }
  }

  function syncTypeAndSortUI() {
    typePickerEl?.querySelectorAll('[data-ms-type]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.msType === state.aigcType);
    });
    sortPickerEl?.querySelectorAll('[data-ms-sort]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.msSort === state.sortBy);
    });
  }

  function renderCards() {
    if (!listEl) return;
    listEl.innerHTML = '';
    for (const item of state.items) {
      const card = document.createElement('div');
      const isSelected = Boolean(state.currentModel && state.currentModel === item.repoId);
      const hasCover = Boolean(item.coverUrl);
      card.className = `ms-model-card${isSelected ? ' selected' : ''}${hasCover ? '' : ' no-thumb'}`;
      card.setAttribute('role', 'button');
      card.setAttribute('tabindex', '0');

      if (hasCover) {
        const thumbWrap = document.createElement('div');
        thumbWrap.className = 'ms-card-thumb';
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.alt = item.chineseName || item.repoId;
        img.src = item.coverUrl;
        img.addEventListener('error', () => {
          thumbWrap.remove();
          card.classList.add('no-thumb');
        });
        thumbWrap.addEventListener('click', e => {
          e.stopPropagation();
          openPreview(item.coverUrl);
        });
        thumbWrap.appendChild(img);
        card.appendChild(thumbWrap);
      }

      const info = document.createElement('div');
      info.className = 'ms-card-info';

      const head = document.createElement('div');
      head.className = 'ms-card-head';
      const titleSpan = document.createElement('div');
      titleSpan.className = 'ms-card-title';
      titleSpan.textContent = item.chineseName || item.name || item.repoId;
      head.appendChild(titleSpan);
      if (isSelected) {
        const curBadge = document.createElement('span');
        curBadge.className = 'ms-card-selected-badge';
        curBadge.textContent = '已选';
        head.appendChild(curBadge);
      }
      info.appendChild(head);

      const repoEl = document.createElement('div');
      repoEl.className = 'ms-card-repo';
      repoEl.textContent = item.repoId;
      info.appendChild(repoEl);

      const meta = document.createElement('div');
      meta.className = 'ms-card-meta';
      const tags = [];
      if (item.foundationDesc || item.subVisionFoundation) {
        tags.push(`<span class="ms-meta-tag arch">${escapeHtml(item.foundationDesc || item.subVisionFoundation)}</span>`);
      }
      if (item.supportInference) {
        tags.push(`<span class="ms-meta-tag mode">${item.supportInference === 'img2img' ? '图生图' : '文生图'}</span>`);
      }
      tags.push(`<span class="ms-meta-stat">↓ ${formatCount(item.downloads)}</span>`);
      tags.push(`<span class="ms-meta-stat">★ ${formatCount(item.stars)}</span>`);
      meta.innerHTML = tags.join('');
      info.appendChild(meta);

      if (item.description) {
        const desc = document.createElement('div');
        desc.className = 'ms-card-desc';
        desc.textContent = item.description;
        info.appendChild(desc);
      }

      const actions = document.createElement('div');
      actions.className = 'ms-card-actions';
      const detailBtn = document.createElement('button');
      detailBtn.type = 'button';
      detailBtn.className = 'ms-detail-btn';
      detailBtn.textContent = '详情 / 触发词 ↗';
      detailBtn.addEventListener('click', e => {
        e.stopPropagation();
        const safePath = item.repoId.split('/').map(seg => encodeURIComponent(seg)).join('/');
        openExternalUrl(`https://modelscope.cn/models/${safePath}`);
      });
      actions.appendChild(detailBtn);
      info.appendChild(actions);

      card.appendChild(info);
      card.addEventListener('click', () => selectModel(item.repoId, item));
      card.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectModel(item.repoId, item);
        }
      });
      listEl.appendChild(card);
    }
  }

  async function runQuery(append = false) {
    abortActiveQuery();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    state.activeQueryController = controller;
    const seq = ++state.querySeq;
    state.loading = true;
    if (!append) {
      state.nextPage = 1;
      state.hasMore = false;
      state.items = [];
      renderCards();
      if (bodyEl) bodyEl.scrollTop = 0;
    }
    if (statusEl) {
      statusEl.className = 'ms-market-status';
      statusEl.textContent = append ? '正在加载更多…' : '正在加载魔搭模型…';
      statusEl.style.display = 'block';
    }
    if (loadMoreBtn) {
      loadMoreBtn.style.display = append && state.hasMore ? 'block' : 'none';
      loadMoreBtn.disabled = true;
    }

    const res = await queryModelScopeAigcModels({
      aigcType: state.aigcType,
      sortBy: state.sortBy,
      foundationValues: state.foundationValues,
      keyword: state.keyword,
      pageNumber: append ? state.nextPage : 1,
      pageSize: 30,
      signal: controller?.signal || null
    });
    if (state.activeQueryController === controller) state.activeQueryController = null;
    if (res.aborted || seq !== state.querySeq) return;
    state.loading = false;

    if (append) {
      const seen = new Set(state.items.map(i => i.repoId));
      for (const item of res.items) {
        if (!seen.has(item.repoId)) state.items.push(item);
      }
    } else {
      state.items = res.items;
    }
    state.nextPage = res.nextPage;
    state.hasMore = Boolean(res.hasMore);
    renderCards();

    if (res.error) {
      if (statusEl) {
        statusEl.className = 'ms-market-status err';
        statusEl.textContent = res.error;
        statusEl.style.display = 'block';
      }
    } else if (!state.items.length) {
      if (statusEl) {
        statusEl.className = 'ms-market-status';
        statusEl.textContent = '暂无符合条件的 API 可调用模型，试试切换底模或关键词';
        statusEl.style.display = 'block';
      }
    } else if (statusEl) {
      statusEl.style.display = 'none';
      statusEl.textContent = '';
    }
    if (loadMoreBtn) {
      loadMoreBtn.disabled = false;
      loadMoreBtn.style.display = state.hasMore ? 'block' : 'none';
    }
  }

  closeBtn?.addEventListener('click', closeModal);
  modal.addEventListener('click', e => {
    if (e.target === modal) closeModal();
  });
  previewOverlay?.addEventListener('click', closePreview);
  directBarEl?.addEventListener('click', () => {
    const val = searchInput?.value.trim() || '';
    if (MS_DIRECT_REPO_RE.test(val)) selectModel(val, null);
  });

  const triggerSearch = () => {
    state.keyword = searchInput?.value.trim() || '';
    renderStyleTags();
    renderDirectBar();
    runQuery(false);
  };
  searchBtn?.addEventListener('click', triggerSearch);
  searchInput?.addEventListener('input', () => {
    renderStyleTags();
    renderDirectBar();
  });
  searchInput?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      triggerSearch();
    }
  });

  typePickerEl?.addEventListener('click', e => {
    const btn = e.target.closest('[data-ms-type]');
    if (!btn) return;
    state.aigcType = btn.dataset.msType || 'LoRA';
    syncTypeAndSortUI();
    runQuery(false);
  });
  sortPickerEl?.addEventListener('click', e => {
    const btn = e.target.closest('[data-ms-sort]');
    if (!btn) return;
    state.sortBy = btn.dataset.msSort || 'AigcRecommend';
    syncTypeAndSortUI();
    runQuery(false);
  });
  loadMoreBtn?.addEventListener('click', () => {
    if (!state.loading && state.hasMore) runQuery(true);
  });

  marketApi = {
    open({ currentModel = '', title = '魔搭 LoRA / 模型广场', onSelect = null } = {}) {
      state.currentModel = String(currentModel || '').trim();
      state.onSelect = typeof onSelect === 'function' ? onSelect : null;
      state.keyword = '';
      if (searchInput) searchInput.value = '';
      if (titleEl) titleEl.textContent = title || '魔搭 LoRA / 模型广场';
      renderStyleTags();
      renderDirectBar();
      syncTypeAndSortUI();
      renderArchBar();
      closePreview();
      modal.classList.add('show');

      fetchModelScopeArchitectures().then(archs => {
        state.architectures = archs;
        if (state.foundationLabel && !archs.some(a => a.label === state.foundationLabel)) {
          state.foundationLabel = '';
          state.foundationValues = [];
        }
        renderArchBar();
      }).catch(() => {});

      runQuery(false);
    },
    close: closeModal
  };
  marketInitialized = true;
  return marketApi;
}

export function openModelScopeMarket(opts = {}) {
  const api = initModelScopeMarketModal();
  if (!api) return;
  api.open(opts);
}
