// 模型与生图设置子模块（Stage B 拆分）
// 约束：只接收总控传入的 ctx，严禁 import './ui-settings.js'，严禁与其它子模块互相 import。
import { getProviderSlotKey, PRESET_PROVIDER_URLS, clearModelCompatCache, scheduleSave, normalizeImgCustomSize, showWarn } from './state.js';
import { fetchWithTimeout, readResponseBodyWithDeadline, normalizeEndpointUrl } from './utils.js';
import { openModelScopeMarket, fillTriggerWordsForSelection, getModelScopeSelectionMetadata, invalidateModelScopeTriggerFill } from './modelscope-market.js';

export function initSettingsModel(ctx) {
  const { runtime } = ctx;
  const draft = ctx.draft;
  const $ = ctx.$;

  // ---- 对话大模型 ----
  const cfgBaseUrl = $('cfgBaseUrl');
  const cfgApiKey = $('cfgApiKey');
  const cfgModel = $('cfgModel');
  const fetchModelsBtn = $('fetchModelsBtn');
  const testConnBtn = $('testConnBtn');
  const modelStatus = $('modelStatus');
  const modelSuggestions = $('modelSuggestions');
  const customUrlField = $('customUrlField');
  let detectedModels = [];
  let keyDetectTimer = null;
  let detectSeq = 0;
  let testConnSeq = 0;
  // 与会随地址 input 更新的 providerProfiles 分离，按槽保留 Key 的来源端点。
  const keyEndpointBaselines = new Map();
  const rememberKeyEndpoint = () => keyEndpointBaselines.set(draft.activeProviderSlot, normalizeEndpointUrl(cfgBaseUrl.value));
  const sessionCurrent = token => ctx.isSettingsSessionCurrent ? ctx.isSettingsSessionCurrent(token) : true;
  const libraryCurrent = (stateRef, epoch) => runtime.state === stateRef && (runtime.libraryEpoch || 0) === epoch;

  const syncBadges = () => ctx.fns.syncSettingsAccordionBadges?.();

  function setModelStatus(text, type = '') {
    modelStatus.textContent = text;
    modelStatus.className = 'model-status' + (type ? ' ' + type : '');
  }

  function renderModelSuggestions(filterText = '') {
    if (!detectedModels.length) {
      modelSuggestions.classList.remove('show');
      modelSuggestions.innerHTML = '';
      return;
    }
    const q = filterText.trim().toLowerCase();
    const matched = q
      ? detectedModels.filter(id => id.toLowerCase().includes(q))
      : detectedModels;
    const list = matched.slice(0, 60);
    if (!list.length) {
      modelSuggestions.classList.remove('show');
      return;
    }
    const currentVal = cfgModel.value.trim();
    modelSuggestions.innerHTML = '';
    list.forEach(id => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'model-pill' + (id === currentVal ? ' active' : '');
      btn.textContent = id;
      btn.onclick = () => {
        cfgModel.value = id;
        renderModelSuggestions('');
      };
      modelSuggestions.appendChild(btn);
    });
    modelSuggestions.classList.add('show');
  }

  const captureDetectCtx = () => `${cfgBaseUrl.value.trim()}|${cfgApiKey.value.trim()}|${draft.activeProviderSlot || ''}`;

  async function detectAvailableModels(autoPickIfDefault = true) {
    const base = cfgBaseUrl.value.trim().replace(/\/+$/, '');
    const key = cfgApiKey.value.trim();
    if (!base || !key) {
      setModelStatus('选择服务商并填入 API Key 后会自动检测模型');
      detectedModels = [];
      renderModelSuggestions();
      return;
    }
    // 所有自动入口（包括已排队的 Key 定时器、切服务商）统一在发送前校验。
    if (keyEndpointBaselines.get(draft.activeProviderSlot) !== normalizeEndpointUrl(base)) {
      detectedModels = [];
      renderModelSuggestions();
      setModelStatus('地址已变更，请重新填写 API Key 或点击「检测模型」确认使用');
      return;
    }
    const startCtx = captureDetectCtx();
    const mySeq = ++detectSeq;
    const sessionToken = ctx.getSettingsSessionToken?.();
    const stateRef = runtime.state;
    const startLibEpoch = runtime.libraryEpoch || 0;
    const isCurrent = () => mySeq === detectSeq && sessionCurrent(sessionToken) &&
      libraryCurrent(stateRef, startLibEpoch) && captureDetectCtx() === startCtx;
    fetchModelsBtn.disabled = true;
    fetchModelsBtn.textContent = '检测中…';
    setModelStatus('正在查询 /models 接口…');
    try {
      const res = await fetchWithTimeout(`${base}/models`, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${key}` }
      }, 25000);
      if (!isCurrent()) return;
      if (!res.ok) {
        const errText = await readResponseBodyWithDeadline(res, 'text', 15000).catch(() => '');
        throw new Error(`HTTP ${res.status} ${errText.slice(0, 80)}`);
      }
      const json = await readResponseBodyWithDeadline(res, 'json', 20000);
      if (!isCurrent()) return;
      const rawList = Array.isArray(json.data) ? json.data : (Array.isArray(json.models) ? json.models : []);
      const ids = [...new Set(rawList.map(item => (typeof item === 'string' ? item : item?.id || item?.name)).filter(Boolean))].sort();
      if (!ids.length) {
        detectedModels = [];
        renderModelSuggestions();
        setModelStatus('接口未返回模型列表，请手动填写模型名称');
        return;
      }
      detectedModels = ids;
      const cur = cfgModel.value.trim();
      if (!cur || !ids.includes(cur)) {
        const preferred = ids.find(id => /chat|deepseek|gpt|claude|gemini|qwen/i.test(id)) || ids[0];
        cfgModel.value = autoPickIfDefault ? preferred : '';
      }
      setModelStatus(`✓ 已检测到 ${ids.length} 个模型${ids.length > 60 ? '（输入关键词可筛选）' : '，点击下方即可选用'}`, 'ok');
      renderModelSuggestions('');
    } catch (err) {
      if (!isCurrent()) return;
      detectedModels = [];
      renderModelSuggestions();
      setModelStatus(`未能自动获取模型列表（${err.message}），可手动填写`, 'err');
    } finally {
      if (mySeq === detectSeq && sessionCurrent(sessionToken)) {
        fetchModelsBtn.disabled = false;
        fetchModelsBtn.textContent = '检测模型';
      }
    }
  }

  fetchModelsBtn.onclick = () => {
    clearTimeout(keyDetectTimer);
    rememberKeyEndpoint();
    return detectAvailableModels(false);
  };

  function captureTestConnFingerprint() {
    return JSON.stringify({
      provider: draft.activeProviderSlot || '',
      base: normalizeEndpointUrl(cfgBaseUrl.value),
      key: cfgApiKey.value.trim(),
      model: cfgModel.value.trim()
    });
  }

  function invalidateTestConn() {
    const wasRunning = testConnBtn.disabled;
    testConnSeq++;
    testConnBtn.disabled = false;
    testConnBtn.textContent = '测通对话';
    if (wasRunning) setModelStatus('对话配置已更改，请重新测通');
  }

  testConnBtn.onclick = async () => {
    const base = cfgBaseUrl.value.trim().replace(/\/+$/, '');
    const key = cfgApiKey.value.trim();
    const model = cfgModel.value.trim();
    if (!base) {
      setModelStatus('请先点选上方的接口服务商（或填写自定义地址）', 'err');
      return;
    }
    if (!key) {
      setModelStatus('请先填入 API Key', 'err');
      cfgApiKey.focus();
      return;
    }
    if (!model) {
      setModelStatus('请先检测或填写模型名称', 'err');
      cfgModel.focus();
      return;
    }
    const mySeq = ++testConnSeq;
    const sessionToken = ctx.getSettingsSessionToken?.();
    const stateRef = runtime.state;
    const startLibEpoch = runtime.libraryEpoch || 0;
    const fingerprint = captureTestConnFingerprint();
    const isCurrent = () => mySeq === testConnSeq && sessionCurrent(sessionToken) &&
      libraryCurrent(stateRef, startLibEpoch) && captureTestConnFingerprint() === fingerprint;
    testConnBtn.disabled = true;
    testConnBtn.textContent = '测通中…';
    setModelStatus('正在测试对话连通性…');
    const t0 = Date.now();
    try {
      const res = await fetchWithTimeout(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
        body: JSON.stringify({
          model,
          max_tokens: 12,
          temperature: 0.1,
          stream: false,
          messages: [{ role: 'user', content: 'hi' }]
        })
      }, 25000);
      if (!isCurrent()) return;
      if (!res.ok) {
        const txt = await readResponseBodyWithDeadline(res, 'text', 15000).catch(() => '');
        const hint = res.status === 401 ? '（Key 无效或已过期）'
          : (res.status === 402 || res.status === 429) ? '（额度不足或限流）'
          : res.status === 404 ? '（模型名或接口地址有误）' : '';
        throw new Error(`HTTP ${res.status}${hint} ${txt.slice(0, 60)}`);
      }
      const data = await readResponseBodyWithDeadline(res, 'json', 15000);
      if (!isCurrent()) return;
      if (data?.error) {
        const errMsg = data.error.message || (typeof data.error === 'string' ? data.error : JSON.stringify(data.error));
        throw new Error(String(errMsg).slice(0, 120));
      }
      if (!Array.isArray(data?.choices)) {
        throw new Error('接口返回格式异常（缺少 choices）');
      }
      if (!data.choices.length) {
        throw new Error('接口可达但未获得正文（choices 为空）');
      }
      const choice = data.choices.find(item => item && typeof item === 'object');
      const content = choice?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        const reasoning = choice?.message?.reasoning_content || choice?.message?.reasoning || choice?.reasoning_content;
        const detail = choice?.finish_reason === 'length'
          ? '响应被截断，只有思考或 token 已耗尽'
          : reasoning ? '仅返回思考内容，没有可展示正文' : '缺少有效 message.content 字符串';
        throw new Error(`接口可达但未获得正文（${detail}）`);
      }
      const ms = Date.now() - t0;
      setModelStatus(`✓ 对话接口可用（响应 ${ms}ms），点下方「保存并应用」即可开聊`, 'ok');
    } catch (err) {
      if (!isCurrent()) return;
      const message = String(err?.message || err);
      setModelStatus(message.startsWith('接口可达') ? `⚠ ${message}` : `✗ 测通失败：${message}`, 'err');
    } finally {
      if (mySeq === testConnSeq && sessionCurrent(sessionToken)) {
        testConnBtn.disabled = false;
        testConnBtn.textContent = '测通对话';
      }
    }
  };

  cfgApiKey.addEventListener('input', () => {
    rememberKeyEndpoint();
    clearTimeout(keyDetectTimer);
    detectSeq++;
    if (!cfgApiKey.value.trim()) {
      detectedModels = [];
      renderModelSuggestions();
      setModelStatus('');
      return;
    }
    keyDetectTimer = setTimeout(() => detectAvailableModels(true), 750);
  });
  cfgApiKey.addEventListener('change', () => {
    clearTimeout(keyDetectTimer);
    if (cfgApiKey.value.trim()) detectAvailableModels(true);
  });
  cfgBaseUrl.addEventListener('change', () => {
    if (cfgApiKey.value.trim()) detectAvailableModels(true);
  });
  cfgModel.addEventListener('input', () => renderModelSuggestions(cfgModel.value));
  cfgModel.addEventListener('focus', () => {
    if (detectedModels.length) renderModelSuggestions('');
  });

  // ---- 服务商快选 ----
  function syncProviderPickerUI(urlVal, forceCustom = false) {
    const clean = String(urlVal || '').trim().replace(/\/+$/, '');
    let matchedBtn = null;
    document.querySelectorAll('#providerPicker .preset-btn').forEach(btn => {
      const u = (btn.dataset.url || '').replace(/\/+$/, '');
      const isMatch = !forceCustom && clean && u === clean;
      if (isMatch) matchedBtn = btn;
      btn.classList.toggle('active', isMatch);
    });
    const customBtn = document.querySelector('#providerPicker .preset-btn[data-custom]');
    const showCustom = forceCustom || (Boolean(clean) && !matchedBtn);
    if (customBtn) customBtn.classList.toggle('active', showCustom);
    customUrlField.style.display = showCustom ? 'block' : 'none';
  }

  function saveCurrentProviderDraft() {
    draft.providerProfiles[draft.activeProviderSlot] = {
      baseUrl: cfgBaseUrl.value.trim(),
      apiKey: cfgApiKey.value.trim(),
      model: cfgModel.value.trim()
    };
  }

  [cfgBaseUrl, cfgApiKey, cfgModel].forEach(el => {
    if (!el) return;
    el.addEventListener('input', saveCurrentProviderDraft);
    el.addEventListener('change', saveCurrentProviderDraft);
    el.addEventListener('input', invalidateTestConn);
    el.addEventListener('change', invalidateTestConn);
  });

  const LEGACY_PROVIDER_LABELS = {
    openai: 'OpenAI (旧)',
    siliconflow: '硅基流动 (旧)',
    openrouter: 'OpenRouter (旧)'
  };
  function syncLegacyProviderButtons() {
    const picker = $('providerPicker');
    if (!picker) return;
    picker.querySelectorAll('[data-legacy-slot]').forEach(el => el.remove());
    const customBtn = picker.querySelector('[data-custom]');
    for (const slot of ['openai', 'siliconflow', 'openrouter']) {
      const p = draft.providerProfiles?.[slot];
      if (!p || (!p.apiKey && !p.model)) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'preset-btn';
      btn.dataset.url = p.baseUrl || PRESET_PROVIDER_URLS[slot] || '';
      btn.dataset.legacySlot = slot;
      btn.textContent = LEGACY_PROVIDER_LABELS[slot] || slot;
      picker.insertBefore(btn, customBtn || null);
    }
  }

  $('providerPicker')?.addEventListener('click', e => {
    const btn = e.target.closest('.preset-btn');
    if (!btn) return;
    invalidateTestConn();
    detectSeq++;
    clearTimeout(keyDetectTimer);
    saveCurrentProviderDraft();
    const nextSlot = btn.dataset.custom ? 'custom' : (btn.dataset.legacySlot || getProviderSlotKey(btn.dataset.url));
    draft.activeProviderSlot = nextSlot;
    const saved = draft.providerProfiles[nextSlot] || {};
    if (btn.dataset.custom) {
      cfgBaseUrl.value = saved.baseUrl || '';
      cfgApiKey.value = saved.apiKey || '';
      cfgModel.value = saved.model || '';
      detectedModels = [];
      renderModelSuggestions();
      syncProviderPickerUI(cfgBaseUrl.value, true);
      if (!cfgBaseUrl.value) cfgBaseUrl.focus();
      else if (cfgModel.value) setModelStatus('已切回上次保存的自定义配置', 'ok');
      else if (cfgApiKey.value) detectAvailableModels(true);
      return;
    }
    cfgBaseUrl.value = btn.dataset.url || '';
    cfgApiKey.value = saved.apiKey || '';
    cfgModel.value = saved.model || '';
    detectedModels = [];
    renderModelSuggestions();
    syncProviderPickerUI(btn.dataset.url, false);
    if (cfgApiKey.value.trim()) {
      if (cfgModel.value.trim()) setModelStatus('已切回上次保存的配置', 'ok');
      else detectAvailableModels(true);
    } else {
      setModelStatus('填入 API Key 后会自动检测可用模型');
    }
  });

  // ---- 生图 / 改图 ----
  const cfgImgBaseUrl = $('cfgImgBaseUrl');
  const cfgImgApiKey = $('cfgImgApiKey');
  const cfgMsCustomModel = $('cfgMsCustomModel');
  const cfgImgEditModel = $('cfgImgEditModel');
  const imgEditModelSuggestions = $('imgEditModelSuggestions');
  const cfgImgModel = $('cfgImgModel');
  const fetchImgModelsBtn = $('fetchImgModelsBtn');
  const openMsMarketBtn = $('openMsMarketBtn');
  const msCustomModelBar = $('msCustomModelBar');
  const msCustomModelName = $('msCustomModelName');
  const msCustomModelResetBtn = $('msCustomModelResetBtn');
  const msTriggerWordField = $('msTriggerWordField');
  const cfgMsTriggerWord = $('cfgMsTriggerWord');
  const imgModelStatus = $('imgModelStatus');
  const imgModelSuggestions = $('imgModelSuggestions');
  const imgConfigFields = $('imgConfigFields');
  const imgBaseUrlField = $('imgBaseUrlField');
  const imgKeyLabel = $('imgKeyLabel');
  const imgModelLabel = $('imgModelLabel');
  const imgModelPresets = $('imgModelPresets');
  const imgHintText = $('imgHintText');
  const msTokenHelpLink = $('msTokenHelpLink');
  const cfgImgCustomSize = $('cfgImgCustomSize');
  const cfgImgReuseChatKey = $('cfgImgReuseChatKey');
  const imgCustomSizeActiveHint = $('imgCustomSizeActiveHint');
  let detectedImgModels = [];
  let detectImgSeq = 0;
  let msMetadataModel = '';

  function resetMsSelectionMetadata() {
    draft.imgMsBaseArch = '';
    msMetadataModel = cfgMsCustomModel?.value.trim() || '';
    invalidateModelScopeTriggerFill(cfgMsTriggerWord);
    if (cfgMsTriggerWord) {
      cfgMsTriggerWord.value = '';
      cfgMsTriggerWord.dataset.userEdited = '0';
    }
  }

  // 总控保存时调用；即使调用方程序化改了模型而未触发 input，也不携带旧架构。
  function getMsImageBaseArch() {
    const model = cfgMsCustomModel?.value.trim() || '';
    return model && model === msMetadataModel ? String(draft.imgMsBaseArch || '').trim() : '';
  }

  function syncMsTokenHelpLink() {
    if (msTokenHelpLink) msTokenHelpLink.style.display = draft.imgProvider === 'modelscope' && !cfgImgApiKey.value.trim() ? 'inline-flex' : 'none';
  }

  function setImgModelStatus(text, type = '') {
    if (!imgModelStatus) return;
    imgModelStatus.textContent = text;
    imgModelStatus.className = 'model-status' + (type ? ' ' + type : '');
  }

  function renderImgEditModelSuggestions(filterText = '') {
    if (!imgEditModelSuggestions || !cfgImgEditModel) return;
    if (draft.imgProvider !== 'openai' || !detectedImgModels.length) {
      imgEditModelSuggestions.classList.remove('show');
      imgEditModelSuggestions.innerHTML = '';
      return;
    }
    const q = String(filterText || '').trim().toLowerCase();
    const matched = q
      ? detectedImgModels.filter(id => id.toLowerCase().includes(q))
      : detectedImgModels;
    const list = matched.slice(0, 40);
    imgEditModelSuggestions.innerHTML = '';
    if (!list.length) {
      imgEditModelSuggestions.classList.remove('show');
      return;
    }
    const current = cfgImgEditModel.value.trim();
    list.forEach(id => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'model-pill' + (id === current ? ' active' : '');
      btn.textContent = id;
      btn.onclick = () => {
        cfgImgEditModel.value = id;
        renderImgEditModelSuggestions('');
      };
      imgEditModelSuggestions.appendChild(btn);
    });
    imgEditModelSuggestions.classList.add('show');
  }

  function renderImgModelSuggestions(filterText = '') {
    if (!imgModelSuggestions) return;
    if (draft.imgProvider !== 'openai' || !detectedImgModels.length) {
      imgModelSuggestions.classList.remove('show');
      imgModelSuggestions.innerHTML = '';
      return;
    }
    const q = filterText.trim().toLowerCase();
    const matched = q
      ? detectedImgModels.filter(id => id.toLowerCase().includes(q))
      : detectedImgModels;
    const list = matched.slice(0, 60);
    imgModelSuggestions.innerHTML = '';
    if (!list.length) {
      imgModelSuggestions.classList.remove('show');
      return;
    }
    const currentVal = cfgImgModel.value.trim();
    list.forEach(id => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'model-pill' + (id === currentVal ? ' active' : '');
      btn.textContent = id;
      btn.onclick = () => {
        cfgImgModel.value = id;
        renderImgModelSuggestions('');
      };
      imgModelSuggestions.appendChild(btn);
    });
    imgModelSuggestions.classList.add('show');
  }

  function getImgKeyDecision() {
    const ownKey = cfgImgApiKey.value.trim();
    const chatKey = cfgApiKey.value.trim();
    const chatBase = cfgBaseUrl.value.trim().replace(/\/+$/, '');
    const base = (cfgImgBaseUrl.value.trim() || chatBase).replace(/\/+$/, '');
    const normalizedChat = normalizeEndpointUrl(chatBase);
    const normalizedImg = normalizeEndpointUrl(base);
    const sameEndpoint = Boolean(normalizedChat && normalizedImg && normalizedChat === normalizedImg);
    const reuseRequested = draft.imgProvider === 'openai' && draft.imgReuseChatKey !== false;
    const canReuseChatKey = reuseRequested && sameEndpoint;
    return {
      base,
      ownKey,
      chatKey,
      sameEndpoint,
      reuseRequested,
      key: canReuseChatKey ? (chatKey || ownKey) : ownKey
    };
  }

  function effectiveImgKey() {
    return getImgKeyDecision().key;
  }

  function captureImgDetectFingerprint() {
    return JSON.stringify({
      provider: draft.imgProvider,
      chatProvider: draft.activeProviderSlot || '',
      chatBase: normalizeEndpointUrl(cfgBaseUrl.value),
      chatKey: cfgApiKey.value.trim(),
      imgBase: normalizeEndpointUrl(cfgImgBaseUrl.value.trim() || cfgBaseUrl.value),
      imgKey: cfgImgApiKey.value.trim(),
      effectiveKey: effectiveImgKey(),
      reuse: draft.imgReuseChatKey !== false,
      model: cfgImgModel.value.trim(),
      editModel: cfgImgEditModel?.value.trim() || '',
      msModel: cfgMsCustomModel?.value.trim() || '',
      msPreset: draft.msPreset || ''
    });
  }

  function invalidateImgDetection(clearModels = false) {
    const wasRunning = fetchImgModelsBtn?.disabled;
    detectImgSeq++;
    if (fetchImgModelsBtn) {
      fetchImgModelsBtn.disabled = false;
      fetchImgModelsBtn.textContent = '检测模型';
    }
    if (clearModels) {
      detectedImgModels = [];
      renderImgModelSuggestions();
      renderImgEditModelSuggestions();
    }
    if (wasRunning) setImgModelStatus('生图配置已更改，请重新检测');
  }

  async function detectAvailableImgModels() {
    const decision = getImgKeyDecision();
    const base = decision.base;
    const key = decision.key;
    if (!base || !key) {
      setImgModelStatus(decision.reuseRequested && !decision.sameEndpoint && !decision.ownKey
        ? '图片与对话端点不同，请填写独立生图 API Key；不会向该端点发送对话 Key'
        : draft.imgReuseChatKey === false
          ? '请先填好生图 Base URL 与生图 API Key（已关闭复用对话 Key）'
          : '请先填好生图或对话的 Base URL 和 API Key', 'err');
      return;
    }
    const mySeq = ++detectImgSeq;
    const sessionToken = ctx.getSettingsSessionToken?.();
    const stateRef = runtime.state;
    const startLibEpoch = runtime.libraryEpoch || 0;
    const fingerprint = captureImgDetectFingerprint();
    const isCurrent = () => mySeq === detectImgSeq && sessionCurrent(sessionToken) &&
      libraryCurrent(stateRef, startLibEpoch) && captureImgDetectFingerprint() === fingerprint;
    fetchImgModelsBtn.disabled = true;
    fetchImgModelsBtn.textContent = '检测中…';
    setImgModelStatus('正在查询 /models 接口…');
    try {
      const candidates = /\/v\d+$/i.test(base)
        ? [`${base}/models`]
        : [`${base}/models`, `${base}/v1/models`];
      let res = null;
      const deadlineAt = Date.now() + 25000;
      for (const ep of candidates) {
        const leftMs = Math.max(1000, deadlineAt - Date.now());
        res = await fetchWithTimeout(ep, {
          method: 'GET',
          headers: { 'Authorization': `Bearer ${key}` }
        }, leftMs);
        if (!isCurrent()) return;
        if (res.ok || (res.status !== 404 && res.status !== 405)) break;
      }
      if (!res || !res.ok) {
        const errLeftMs = Math.max(1000, Math.min(15000, deadlineAt - Date.now()));
        const errText = res ? await readResponseBodyWithDeadline(res, 'text', errLeftMs).catch(() => '') : '';
        throw new Error(`HTTP ${res?.status || 'ERR'} ${errText.slice(0, 80)}`);
      }
      const jsonLeftMs = Math.max(1000, deadlineAt - Date.now());
      const json = await readResponseBodyWithDeadline(res, 'json', jsonLeftMs);
      if (!isCurrent()) return;
      const rawList = Array.isArray(json.data) ? json.data : (Array.isArray(json.models) ? json.models : []);
      const ids = [...new Set(rawList.map(item => (typeof item === 'string' ? item : item?.id || item?.name)).filter(Boolean))].sort();
      if (!ids.length) {
        detectedImgModels = [];
        renderImgModelSuggestions();
        setImgModelStatus('接口未返回模型列表，可手动填写模型名称');
        return;
      }
      detectedImgModels = ids;
      setImgModelStatus(`✓ 已检测到 ${ids.length} 个模型${ids.length > 60 ? '（输入关键词可筛选）' : '，点击下方即可选用'}`, 'ok');
      renderImgModelSuggestions('');
      renderImgEditModelSuggestions();
    } catch (err) {
      if (!isCurrent()) return;
      detectedImgModels = [];
      renderImgModelSuggestions();
      setImgModelStatus(`未能获取模型列表（${err.message}），可手动填写`, 'err');
    } finally {
      if (mySeq === detectImgSeq && sessionCurrent(sessionToken)) {
        fetchImgModelsBtn.disabled = false;
        fetchImgModelsBtn.textContent = '检测模型';
      }
    }
  }

  // 复用开关：仅 OpenAI 兼容渠道可见；开启时弱化独立 Key 输入
  function syncImgReuseUI(isOpenaiChannel) {
    if (!cfgImgReuseChatKey) return;
    cfgImgReuseChatKey.checked = draft.imgReuseChatKey !== false;
    const wrap = cfgImgReuseChatKey.closest('.toggle-row');
    if (wrap) wrap.style.display = isOpenaiChannel ? 'flex' : 'none';
    if (!isOpenaiChannel) {
      // v1.3.3 P0-2：魔搭渠道没有「复用对话 Key」这个概念，切换时直接 return 会把 OpenAI
      // 分支留下的 disabled / opacity / placeholder 全部残留下来，Token 输入框被永久锁死
      // （用户能看到框、但点不进去、也改不了）。这里必须显式复原三态。
      if (cfgImgApiKey) {
        cfgImgApiKey.disabled = false;
        cfgImgApiKey.style.opacity = '1';
        cfgImgApiKey.placeholder = 'ms-...';
      }
      return;
    }
    const decision = getImgKeyDecision();
    const reuseOn = decision.reuseRequested;
    const useChatKey = reuseOn && decision.sameEndpoint;
    cfgImgApiKey.disabled = useChatKey;
    cfgImgApiKey.style.opacity = useChatKey ? '0.55' : '1';
    if (useChatKey) cfgImgApiKey.placeholder = '当前端点相同，自动复用上方对话 Key';
    else if (reuseOn) cfgImgApiKey.placeholder = '端点不同：必须填写独立生图 Key';
    else cfgImgApiKey.placeholder = 'sk-...（不复用，必须单独填）';
  }

  if (cfgImgReuseChatKey) {
    cfgImgReuseChatKey.addEventListener('change', () => {
      invalidateImgDetection(true);
      draft.imgReuseChatKey = cfgImgReuseChatKey.checked;
      syncImgProviderUI(draft.imgProvider, draft.imgTrigger);
      syncBadges();
    });
  }

  function syncImgProviderUI(provider, trigger = draft.imgTrigger) {
    draft.imgProvider = provider || 'off';
    draft.imgTrigger = trigger === 'auto' ? 'auto' : 'asked';
    document.querySelectorAll('#imgProviderPicker [data-img-provider]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.imgProvider === draft.imgProvider);
    });
    document.querySelectorAll('#imgTriggerPicker [data-img-trigger]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.imgTrigger === draft.imgTrigger);
    });
    const enabled = draft.imgProvider !== 'off';
    const pickCharMsLoraBtn = $('pickCharMsLoraBtn');
    if (pickCharMsLoraBtn) pickCharMsLoraBtn.style.display = draft.imgProvider === 'modelscope' ? 'inline-flex' : 'none';
    imgConfigFields.style.display = enabled ? 'block' : 'none';
    if (!enabled) {
      syncMsTokenHelpLink();
      return;
    }
    const isMs = draft.imgProvider === 'modelscope';
    const isOpenaiChannel = draft.imgProvider === 'openai';
    imgBaseUrlField.style.display = isMs ? 'none' : 'block';
    imgModelPresets.style.display = isMs ? 'flex' : 'none';
    // 连外层 .field 一起切，避免抽屉里留下没有输入框的孤立 <label>
    const msCustomField = cfgMsCustomModel ? cfgMsCustomModel.closest('.field') : null;
    const editModelField = cfgImgEditModel ? cfgImgEditModel.closest('.field') : null;
    if (msCustomField) msCustomField.style.display = isMs ? 'block' : 'none';
    if (editModelField) editModelField.style.display = isOpenaiChannel ? 'block' : 'none';
    if (cfgMsCustomModel) cfgMsCustomModel.style.display = isMs ? 'block' : 'none';
    if (cfgImgEditModel) {
      // ModelScope 改图锁定 Qwen-Image-2.1，字段只在 OpenAI 兼容渠道有意义
      cfgImgEditModel.style.display = isOpenaiChannel ? 'block' : 'none';
      cfgImgEditModel.placeholder = '可选：改图专用模型，留空则沿用上方生图模型';
      if (isOpenaiChannel) renderImgEditModelSuggestions();
      else if (imgEditModelSuggestions) { imgEditModelSuggestions.classList.remove('show'); imgEditModelSuggestions.innerHTML = ''; }
    }
    cfgImgModel.style.display = isMs ? 'none' : 'block';
    if (fetchImgModelsBtn) fetchImgModelsBtn.style.display = isMs ? 'none' : 'inline-flex';
    if (openMsMarketBtn) openMsMarketBtn.style.display = isMs ? 'inline-flex' : 'none';
    imgKeyLabel.textContent = isMs ? '魔搭访问令牌（Access Token）' : '生图 API Key';
    syncImgReuseUI(!isMs);
    if (draft.imgProvider === 'modelscope') {
      cfgImgApiKey.value = draft.msImgApiKey;
    } else if (draft.imgProvider === 'openai') {
      cfgImgApiKey.value = draft.openaiImgApiKey;
    }
    syncMsTokenHelpLink();
    imgModelLabel.textContent = isMs ? '默认生图模型（可选预设，或自选模型 / LoRA）' : '默认生图模型名称（角色专属模型优先）';
    if (isMs) {
      const customVal = cfgMsCustomModel.value.trim();
      const activePreset = customVal ? '' : (draft.msPreset || 'Tongyi-MAI/Z-Image-Turbo');
      document.querySelectorAll('#imgModelPresets [data-img-model]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.imgModel === activePreset);
      });
      if (msCustomModelBar) msCustomModelBar.style.display = customVal ? 'flex' : 'none';
      if (msCustomModelName) msCustomModelName.textContent = customVal;
      if (msTriggerWordField) msTriggerWordField.style.display = customVal ? 'block' : 'none';
      imgModelSuggestions.classList.remove('show');
      setImgModelStatus(customVal ? `全局自选模型 / LoRA：${customVal}（角色专属模型优先）` : `全局预设模型：${activePreset}（角色专属模型优先）`);
    } else {
      if (msCustomModelBar) msCustomModelBar.style.display = 'none';
      if (msTriggerWordField) msTriggerWordField.style.display = 'none';
      renderImgModelSuggestions(cfgImgModel.value);
      if (!detectedImgModels.length) {
        const decision = getImgKeyDecision();
        setImgModelStatus(decision.reuseRequested && !decision.sameEndpoint && !decision.ownKey
          ? '图片端点已变化：请填写独立生图 API Key，不会复用对话 Key'
          : '');
      }
    }
    imgHintText.textContent = isMs
      ? '魔搭每日约 250 魔粒免费额度；改图固定使用 Qwen/Qwen-Image-2.1（该渠道唯一支持改图的模型）。'
      : '支持标准同步、/images/edits 原图编辑与 task_id 异步轮询（后台并发，超时 300 秒）。点「检测模型」后，改图模型可从检测结果里直接选。';
  }

  if (fetchImgModelsBtn) {
    fetchImgModelsBtn.onclick = () => detectAvailableImgModels();
  }
  if (openMsMarketBtn) {
    openMsMarketBtn.onclick = () => {
      const sessionToken = ctx.getSettingsSessionToken ? ctx.getSettingsSessionToken() : 0;
      const stateRef = runtime.state;
      const epochRef = runtime.libraryEpoch || 0;
      openModelScopeMarket({
        currentModel: (cfgMsCustomModel?.value || '').trim() || draft.msPreset || 'Tongyi-MAI/Z-Image-Turbo',
        title: '魔搭 LoRA / 模型广场',
        onSelect: (repoId, item) => {
          if (!sessionCurrent(sessionToken) || !libraryCurrent(stateRef, epochRef) || draft.imgProvider !== 'modelscope') return;
          if (cfgMsCustomModel) cfgMsCustomModel.value = repoId;
          resetMsSelectionMetadata();
          draft.imgMsBaseArch = getModelScopeSelectionMetadata(repoId, item).baseArch;
          invalidateImgDetection(true);
          syncImgProviderUI(draft.imgProvider, draft.imgTrigger);
          syncBadges();
          fillTriggerWordsForSelection({
            repoId,
            listItem: item,
            modelInput: cfgMsCustomModel,
            triggerInput: cfgMsTriggerWord,
            shouldCommit: () => sessionCurrent(sessionToken) && libraryCurrent(stateRef, epochRef) && draft.imgProvider === 'modelscope',
            onFilled: tw => {
              showWarn(`已自动填入触发词：${tw}`, true, null, 2200);
            }
          });
        }
      });
    };
  }
  if (msCustomModelResetBtn) {
    msCustomModelResetBtn.onclick = () => {
      if (cfgMsCustomModel) cfgMsCustomModel.value = '';
      resetMsSelectionMetadata();
      invalidateImgDetection(true);
      syncImgProviderUI(draft.imgProvider, draft.imgTrigger);
      syncBadges();
    };
  }
  if (cfgMsTriggerWord) {
    cfgMsTriggerWord.addEventListener('input', () => {
      cfgMsTriggerWord.dataset.userEdited = '1';
    });
  }
  [cfgBaseUrl, cfgApiKey].forEach(el => {
    const syncImageEndpoint = () => {
      invalidateImgDetection(true);
      syncImgReuseUI(draft.imgProvider === 'openai');
    };
    el.addEventListener('input', syncImageEndpoint);
    el.addEventListener('change', syncImageEndpoint);
  });
  cfgModel.addEventListener('input', () => invalidateImgDetection(false));
  cfgModel.addEventListener('change', () => invalidateImgDetection(false));
  if (cfgImgBaseUrl) {
    const syncImageBase = () => {
      invalidateImgDetection(true);
      syncImgReuseUI(draft.imgProvider === 'openai');
      const decision = getImgKeyDecision();
      if (decision.reuseRequested && !decision.sameEndpoint && !decision.ownKey) {
        setImgModelStatus('图片端点已变化：请填写独立生图 API Key，不会复用对话 Key');
      }
    };
    cfgImgBaseUrl.addEventListener('input', syncImageBase);
    cfgImgBaseUrl.addEventListener('change', syncImageBase);
  }
  document.querySelectorAll('#imgProviderPicker [data-img-provider]').forEach(btn => {
    btn.onclick = () => {
      invalidateImgDetection(true);
      syncImgProviderUI(btn.dataset.imgProvider, draft.imgTrigger);
      syncBadges();
    };
  });
  document.querySelectorAll('#imgModelPresets [data-img-model]').forEach(btn => {
    btn.onclick = () => {
      invalidateImgDetection(true);
      draft.msPreset = btn.dataset.imgModel;
      if (cfgMsCustomModel) cfgMsCustomModel.value = '';
      resetMsSelectionMetadata();
      syncImgProviderUI(draft.imgProvider, draft.imgTrigger);
    };
  });
  if (cfgImgApiKey) {
    const syncImgKeyDraft = () => {
      invalidateImgDetection(true);
      const val = cfgImgApiKey.value.trim();
      if (draft.imgProvider === 'modelscope') draft.msImgApiKey = val;
      else if (draft.imgProvider === 'openai') draft.openaiImgApiKey = val;
      syncMsTokenHelpLink();
    };
    cfgImgApiKey.addEventListener('input', syncImgKeyDraft);
    cfgImgApiKey.addEventListener('change', syncImgKeyDraft);
  }
  if (cfgMsCustomModel) {
    const syncMsCustomModel = () => {
      if (cfgMsCustomModel.value.trim() !== msMetadataModel) resetMsSelectionMetadata();
      invalidateImgDetection(true);
      syncImgProviderUI(draft.imgProvider, draft.imgTrigger);
      syncBadges();
    };
    cfgMsCustomModel.addEventListener('input', syncMsCustomModel);
    cfgMsCustomModel.addEventListener('change', syncMsCustomModel);
  }
  cfgImgModel.addEventListener('input', () => {
    invalidateImgDetection(false);
    renderImgModelSuggestions(cfgImgModel.value);
  });
  cfgImgEditModel?.addEventListener('input', () => {
    invalidateImgDetection(false);
    renderImgEditModelSuggestions(cfgImgEditModel.value);
  });
  document.querySelectorAll('#imgPromptLangPicker [data-img-prompt-lang]').forEach(btn => {
    btn.onclick = () => {
      draft.imgPromptLang = ['auto', 'zh', 'en'].includes(btn.dataset.imgPromptLang) ? btn.dataset.imgPromptLang : 'auto';
      document.querySelectorAll('#imgPromptLangPicker [data-img-prompt-lang]').forEach(b => {
        b.classList.toggle('active', (b.dataset.imgPromptLang || '') === draft.imgPromptLang);
      });
      syncBadges();
    };
  });
  document.querySelectorAll('#imgTriggerPicker [data-img-trigger]').forEach(btn => {
    btn.onclick = () => {
      draft.imgTrigger = btn.dataset.imgTrigger === 'auto' ? 'auto' : 'asked';
      syncImgProviderUI(draft.imgProvider, draft.imgTrigger);
      syncBadges();
    };
  });

  // ---- 画幅与自定义分辨率 ----
  function syncImgSizePickerUI() {
    const customVal = (cfgImgCustomSize?.value || '').trim();
    document.querySelectorAll('#imgSizePicker [data-img-size]').forEach(btn => {
      btn.classList.toggle('active', !customVal && btn.dataset.imgSize === draft.imgSize);
    });
    if (imgCustomSizeActiveHint) imgCustomSizeActiveHint.style.display = customVal ? 'block' : 'none';
    syncBadges();
  }
  document.querySelectorAll('#imgSizePicker [data-img-size]').forEach(btn => {
    btn.onclick = () => {
      draft.imgSize = btn.dataset.imgSize || '1152x1536';
      if (cfgImgCustomSize) cfgImgCustomSize.value = '';
      syncImgSizePickerUI();
    };
  });
  if (cfgImgCustomSize) {
    cfgImgCustomSize.addEventListener('input', syncImgSizePickerUI);
    // v1.3.1 #6：失焦时才把取整后的值回显（input 阶段不抢改，免得打字打到一半被改写）
    cfgImgCustomSize.addEventListener('change', () => {
      const normalized = normalizeImgCustomSize(cfgImgCustomSize.value);
      if (normalized && normalized !== cfgImgCustomSize.value.trim()) cfgImgCustomSize.value = normalized;
      syncImgSizePickerUI();
    });
  }

  // ---- 模型进阶调优 ----
  function syncTempPickerUI() {
    document.querySelectorAll('#tempPicker [data-temp]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.temp === draft.tempMode);
    });
  }
  document.querySelectorAll('#tempPicker [data-temp]').forEach(btn => {
    btn.onclick = () => {
      draft.tempMode = btn.dataset.temp || 'balanced';
      syncTempPickerUI();
      syncBadges();
    };
  });

  function syncModelTuningPickersUI() {
    document.querySelectorAll('#thinkingPicker [data-thinking]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.thinking === draft.thinkingMode);
    });
    document.querySelectorAll('#contextPicker [data-context]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.context === draft.contextMode);
    });
  }

  document.querySelectorAll('#thinkingPicker [data-thinking]').forEach(btn => {
    btn.onclick = () => {
      draft.thinkingMode = btn.dataset.thinking || 'auto';
      syncModelTuningPickersUI();
      syncBadges();
    };
  });
  document.querySelectorAll('#contextPicker [data-context]').forEach(btn => {
    btn.onclick = () => {
      draft.contextMode = btn.dataset.context || 'long';
      syncModelTuningPickersUI();
      syncBadges();
    };
  });

  $('resetModelCompatBtn').onclick = () => {
    clearModelCompatCache('', '', true);
    scheduleSave({ store: 'meta' });
    showWarn('已重置模型思考与识图兼容缓存，下一条消息会自动重新探测', true, null, 2600);
  };

  // 打开设置时把 runtime 配置灌进控件
  // v1.4.0 语音子屏：开关联动 + 复用/独立地址切换
  function syncTtsProviderUI() {
    document.querySelectorAll('#ttsProviderPicker [data-tts-provider]').forEach(b => {
      b.classList.toggle('active', (b.dataset.ttsProvider || 'off') === draft.ttsProvider);
    });
    const fields = $('ttsConfigFields');
    if (fields) fields.style.display = draft.ttsProvider === 'openai' ? 'block' : 'none';
    const reuse = $('cfgTtsReuseChat');
    // 口径必须跟 provider / trigger 一致走 draft，否则用户刚取消勾选、再点一下触发方式就被打回已保存值
    if (reuse) reuse.checked = draft.ttsReuseChat !== false;
    const baseField = $('ttsBaseUrlField');
    if (baseField) baseField.style.display = draft.ttsReuseChat === false ? 'block' : 'none';
    document.querySelectorAll('#ttsTriggerPicker [data-tts-auto]').forEach(b => {
      b.classList.toggle('active', (b.dataset.ttsAuto === '1') === Boolean(draft.ttsAuto));
    });
  }

  function invalidateOperations() {
    invalidateModelScopeTriggerFill(cfgMsTriggerWord);
    clearTimeout(keyDetectTimer);
    detectSeq++;
    testConnSeq++;
    detectImgSeq++;
    fetchModelsBtn.disabled = false;
    fetchModelsBtn.textContent = '检测模型';
    testConnBtn.disabled = false;
    testConnBtn.textContent = '测通对话';
    if (fetchImgModelsBtn) {
      fetchImgModelsBtn.disabled = false;
      fetchImgModelsBtn.textContent = '检测模型';
    }
  }

  function loadFromState() {
    const st = runtime.state.settings;
    invalidateOperations();
    keyEndpointBaselines.clear();
    for (const [slot, profile] of Object.entries(st.providerProfiles || {})) {
      keyEndpointBaselines.set(slot, normalizeEndpointUrl(profile?.baseUrl || PRESET_PROVIDER_URLS[slot] || ''));
    }
    cfgBaseUrl.value = st.baseUrl || '';
    cfgApiKey.value = st.apiKey || '';
    cfgModel.value = st.model || '';
    draft.providerProfiles = JSON.parse(JSON.stringify(st.providerProfiles || {}));
    // v1.4.3 修 R-14：v1.4.2 曾把隐藏槽映射到 custom，会无条件覆盖用户已有的中转配置。
    // activeProviderSlot 只决定「写入哪个槽」，UI 高亮由 syncProviderPickerUI 按 URL 匹配，
    // 两者本来就独立，不需要映射。隐藏槽的配置继续留在自己的槽里，custom 槽原样保留。
    draft.activeProviderSlot = getProviderSlotKey(cfgBaseUrl.value);
    rememberKeyEndpoint();
    if (cfgBaseUrl.value.trim() || cfgApiKey.value.trim() || cfgModel.value.trim()) {
      draft.providerProfiles[draft.activeProviderSlot] = {
        baseUrl: cfgBaseUrl.value.trim(),
        apiKey: cfgApiKey.value.trim(),
        model: cfgModel.value.trim()
      };
    }
    cfgImgBaseUrl.value = st.imgBaseUrl || '';
    const rawLegacyImgKey = String(st.imgApiKey || '').trim();
    draft.msImgApiKey = String(st.msImgApiKey || ((st.imgProvider === 'modelscope' || /^ms-/i.test(rawLegacyImgKey)) ? rawLegacyImgKey : '') || '').trim();
    draft.openaiImgApiKey = String(st.openaiImgApiKey || ((st.imgProvider === 'openai' && !/^ms-/i.test(rawLegacyImgKey)) ? rawLegacyImgKey : '') || '').trim();
    draft.imgReuseChatKey = st.imgReuseChatKey !== false;
    draft.msPreset = st.msImgPreset || 'Tongyi-MAI/Z-Image-Turbo';
    if (cfgMsCustomModel) cfgMsCustomModel.value = st.msImgCustomModel || '';
    msMetadataModel = cfgMsCustomModel?.value.trim() || '';
    draft.imgMsBaseArch = msMetadataModel ? String(st.imgMsBaseArch || '').trim() : '';
    if (cfgMsTriggerWord) {
      cfgMsTriggerWord.value = st.msImgCustomModel ? (st.imgMsTriggerWord || '') : '';
      cfgMsTriggerWord.dataset.userEdited = '0';
    }
    if (cfgImgEditModel) cfgImgEditModel.value = st.imgEditModel || '';
    cfgImgModel.value = st.openaiImgModel || (st.imgProvider === 'openai' ? (st.imgModel || '') : '');
    detectedImgModels = [];
    syncImgProviderUI(st.imgProvider || 'off', st.imgTrigger || 'asked');
    draft.imgPromptLang = ['auto', 'zh', 'en'].includes(st.imgPromptLang) ? st.imgPromptLang : 'auto';
    document.querySelectorAll('#imgPromptLangPicker [data-img-prompt-lang]').forEach(b => {
      b.classList.toggle('active', (b.dataset.imgPromptLang || '') === draft.imgPromptLang);
    });
    draft.imgSize = st.imgDefaultSize || '1152x1536';
    if (cfgImgCustomSize) cfgImgCustomSize.value = st.imgCustomSize || '';
    syncImgSizePickerUI();
    draft.thinkingMode = st.thinkingMode || 'auto';
    draft.contextMode = st.contextMode || 'long';
    draft.tempMode = st.temperatureMode || 'balanced';
    syncModelTuningPickersUI();
    syncTempPickerUI();
    const nativeStreamEl = $('cfgNativeStream');
    if (nativeStreamEl) nativeStreamEl.checked = Boolean(st.nativeStream);
    syncLegacyProviderButtons();
    syncProviderPickerUI(st.baseUrl, false);
    if (detectedModels.length) {
      renderModelSuggestions('');
    } else if (cfgApiKey.value.trim()) {
      setModelStatus('点右上「检测模型」可拉取最新列表');
    } else {
      setModelStatus('');
      renderModelSuggestions();
    }

    // v1.4.0 副模型
    const um = $('cfgUtilityModel');
    if (um) um.value = st.utilityModel || '';
    const hasIndep = Boolean(String(st.utilityBaseUrl || '').trim() || String(st.utilityApiKey || '').trim());
    const uiIndep = $('cfgUtilityIndependent');
    if (uiIndep) uiIndep.checked = hasIndep;
    const ub = $('cfgUtilityBaseUrl');
    if (ub) ub.value = st.utilityBaseUrl || '';
    const uk = $('cfgUtilityApiKey');
    if (uk) uk.value = st.utilityApiKey || '';
    const uf = $('utilityIndepFields');
    if (uf) uf.style.display = hasIndep ? 'block' : 'none';

    // v1.4.0 语音
    draft.ttsProvider = st.ttsProvider === 'openai' ? 'openai' : 'off';
    draft.ttsAuto = Boolean(st.ttsAutoPlay);
    draft.ttsReuseChat = st.ttsReuseChat !== false;
    const tm = $('cfgTtsModel'); if (tm) tm.value = st.ttsModel || 'tts-1';
    const tv = $('cfgTtsVoice'); if (tv) tv.value = st.ttsVoice || '';
    const tb = $('cfgTtsBaseUrl'); if (tb) tb.value = st.ttsBaseUrl || '';
    const tk = $('cfgTtsApiKey'); if (tk) tk.value = st.ttsApiKey || '';
    const ts = $('ttsTestStatus'); if (ts) ts.textContent = '';
    syncTtsProviderUI();
  }

  return {
    els: { cfgBaseUrl, cfgApiKey, cfgModel, cfgImgApiKey, cfgImgBaseUrl, cfgMsCustomModel, cfgMsTriggerWord, cfgImgEditModel, cfgImgModel, cfgImgCustomSize, cfgImgReuseChatKey },
    loadFromState,
    saveCurrentProviderDraft,
    syncProviderPickerUI,
    syncImgProviderUI,
    getMsImageBaseArch,
    syncImgSizePickerUI,
    syncTempPickerUI,
    syncModelTuningPickersUI,
    syncTtsProviderUI,
    setModelStatus,
    renderModelSuggestions,
    detectAvailableModels,
    invalidateOperations
  };
}
