import {
  runtime,
  flushActiveCharToList,
  scheduleSave,
  flushSaveNow,
  normalizeImgCustomSize,
  showWarn,
  clearModelCompatCache,
  STATE_VERSION
} from './state.js';
import { CONTEXT_TIERS, THEME_ORDER, THEME_LABELS } from './presets.js';
import { applyTypographyAndWallpaperVars, readSettingsV1Controls, syncSettingsV1Controls } from './ui-v1.js';
import { ui, registerUI } from './ui-bridge.js';
import { initSettingsChar } from './ui-settings-char.js';
import { initSettingsModel } from './ui-settings-model.js';
import { initSettingsData } from './ui-settings-data.js';
import { initProfileUI } from './ui-profile.js';

export function initSettingsUI() {
  const $ = id => document.getElementById(id);
  const settingsModal = $('settingsModal');
  let settingsSessionToken = 0;
  let lastFailedSaveWarning = '';

  // 共享草稿态：子模块通过 ctx.draft 读写，保证总控保存时拿到同一份值
  const ctx = {
    runtime,
    ui,
    settingsModal,
    $,
    draft: {
      avatarImage: '',
      refImage: '',
      wallpaper: '',
      gender: '',
      gbGender: '',
      chatMode: 'wechat',
      privacyPin: '',
      imgProvider: 'off',
      imgTrigger: 'asked',
      imgPromptLang: 'auto',
      imgSize: '1152x1536',
      imgReuseChatKey: true,
      msImgApiKey: '',
      openaiImgApiKey: '',
      msPreset: 'Tongyi-MAI/Z-Image-Turbo',
      thinkingMode: 'auto',
      contextMode: 'short',
      tempMode: 'balanced',
      providerProfiles: {},
      activeProviderSlot: 'custom',
      // v1.4.0
      ttsProvider: 'off',
      ttsAuto: false,
      ttsReuseChat: true
    },
    getSettingsSessionToken: () => settingsSessionToken,
    isSettingsSessionCurrent: token => token === settingsSessionToken && settingsModal.classList.contains('show'),
    fns: {}
  };
  const draft = ctx.draft;

  function syncThemePickerUI(theme) {
    const activeT = THEME_ORDER.includes(theme) ? theme : 'claude';
    document.querySelectorAll('#themePicker [data-theme-choice]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.themeChoice === activeT);
    });
  }

  function applyTheme(theme) {
    const t = THEME_ORDER.includes(theme) ? theme : 'claude';
    if (document.documentElement.getAttribute('data-theme') !== t) {
      document.documentElement.setAttribute('data-theme', t);
    }
    syncThemePickerUI(t);
    const sb = window.Capacitor?.Plugins?.StatusBar;
    if (sb?.setStyle) {
      // Capacitor StatusBar: LIGHT = dark text on light bg, DARK = light text on dark bg
      sb.setStyle({ style: t === 'glass-dark' ? 'DARK' : 'LIGHT' }).catch(() => {});
    }
  }

  document.querySelectorAll('#themePicker [data-theme-choice]').forEach(btn => {
    btn.onclick = () => {
      const next = btn.dataset.themeChoice || 'claude';
      runtime.state.settings.theme = next;
      applyTheme(next);
      syncSettingsAccordionBadges();
    syncKeyHelpVisibility();
      ui.renderWidgets?.();
      scheduleSave();
    };
  });

  // ---- 两个全局设置页与底部保存栏 ----
  function syncSaveRowVisibility() {
    const saveRow = $('saveSettingsRow');
    if (!saveRow) return;
    saveRow.style.display = 'flex';
  }

  function switchSettingsTab(tabKey) {
    const safeKey = ['model', 'data'].includes(tabKey) ? tabKey : 'model';
    document.querySelectorAll('#setTabBar .set-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.setTab === safeKey);
    });
    document.querySelectorAll('#settingsModal .set-pane').forEach(pane => {
      pane.classList.toggle('active', pane.dataset.setPane === safeKey);
    });
    syncSaveRowVisibility(safeKey);
    resetSettingsScroll();
  }

  document.querySelectorAll('#setTabBar .set-tab').forEach(btn => {
    btn.addEventListener('click', () => switchSettingsTab(btn.dataset.setTab));
  });

  // ---- 折叠抽屉角标 ----
  function syncSettingsAccordionBadges() {
    const thinkMap = { auto: '默认思考', off: '关思考', low: '轻量思考', high: '深度思考' };
    const ctxMap = { short: '推荐', long: '长窗', ultra: '超长' };
    const tempMap = { calm: '0.65', balanced: '0.78', vivid: '0.88' };

    const tuningBadge = $('accModelTuningBadge');
    if (tuningBadge) {
      tuningBadge.textContent = `${thinkMap[draft.thinkingMode] || '默认思考'} · ${ctxMap[draft.contextMode] || '推荐'} · ${tempMap[draft.tempMode] || '0.78'}`;
    }

    const appBadge = $('accAppearanceBadge');
    if (appBadge) {
      const tName = THEME_LABELS[runtime.state.settings.theme] || '暖纸张';
      appBadge.textContent = tName;
    }
    const interactionBadge = $('accInteractionBadge');
    if (interactionBadge) {
      const lockOn = $('cfgPrivacyLock')?.checked;
      interactionBadge.textContent = lockOn ? '隐私锁已开启' : '提醒 · 隐私锁';
      interactionBadge.classList.toggle('on', Boolean(lockOn));
    }

    // 高级生图设置：统计非默认项（按当前渠道隔离，隐藏的 OpenAI 字段不计入魔搭）
    // v1.3.0 UX-1：cfgImgBaseUrl 已提回主区，不再属于「高级」抽屉，只统计抽屉内剩余 4 项：
    // cfgMsCustomModel / cfgImgEditModel / imgPromptLang / cfgImgCustomSize
    const imgAdvBadge = $('accImgAdvancedBadge');
    if (imgAdvBadge) {
      let custom = draft.imgTrigger === 'auto' ? 1 : 0;
      if (draft.imgProvider === 'openai') {
        if (($('cfgImgEditModel')?.value || '').trim()) custom++;
      }
      if (draft.imgProvider === 'modelscope' && ($('cfgMsCustomModel')?.value || '').trim()) custom++;
      if (draft.imgPromptLang && draft.imgPromptLang !== 'auto') custom++;
      if (($('cfgImgCustomSize')?.value || '').trim()) custom++;
      imgAdvBadge.textContent = custom ? `已自定义 ${custom} 项` : '默认';
      imgAdvBadge.classList.toggle('on', custom > 0);
    }
  }

  // ---- 移动端滚动 / 软键盘 ----
  function settingsScrollBody() {
    return settingsModal?.querySelector('.settings-scroll-body') || null;
  }
  function resetSettingsScroll() {
    const body = settingsScrollBody();
    if (body) body.scrollTop = 0;
  }
  function scrollWithinContainer(container, el, align = 'center') {
    if (!container || !el || typeof container.getBoundingClientRect !== 'function') return;
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    let nextTop = container.scrollTop;
    if (align === 'center') {
      nextTop += (eRect.top - cRect.top) - Math.max(0, (cRect.height - eRect.height) / 2);
    } else if (align === 'nearest') {
      if (eRect.top < cRect.top) nextTop += eRect.top - cRect.top - 8;
      else if (eRect.bottom > cRect.bottom) nextTop += eRect.bottom - cRect.bottom + 8;
      else return;
    }
    const maxTop = Math.max(0, (container.scrollHeight || 0) - (container.clientHeight || 0));
    const clamped = Math.max(0, Math.min(maxTop, Math.round(nextTop)));
    if (typeof container.scrollTo === 'function') {
      container.scrollTo({ top: clamped, behavior: 'smooth' });
    } else {
      container.scrollTop = clamped;
    }
  }
  function bindSettingsScrollUX() {
    const body = settingsScrollBody();
    if (!body) return;
    let focusTimer = null;
    body.addEventListener('focusin', e => {
      const target = e.target;
      if (!target || !/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      clearTimeout(focusTimer);
      // 安卓软键盘弹出有延迟，等布局稳定后仅在内层滚动容器居中，严禁向 #appShell 冒泡滚动
      focusTimer = setTimeout(() => {
        scrollWithinContainer(body, target, 'center');
      }, 260);
    });
    body.addEventListener('toggle', e => {
      const el = e.target;
      if (!el || !el.classList || !el.classList.contains('set-accordion')) return;
      if (!el.open) return;
      setTimeout(() => {
        scrollWithinContainer(body, el, 'nearest');
      }, 60);
    }, true);
  }

  // ---- 子模块初始化（严格单向：只把 ctx 传下去） ----
  const model = initSettingsModel(ctx);
  const char = initSettingsChar(ctx);
  const data = initSettingsData(ctx);
  initProfileUI(ctx, char);

  // 跨模块共享函数，init 完成后统一挂到 ctx.fns
  Object.assign(ctx.fns, {
    applyTheme,
    closeSettingsModal,
    closeSettingsAfterLibraryReplacement: finishSettingsClose,
    switchSettingsTab,
    syncSaveRowVisibility,
    syncSettingsAccordionBadges,
    setCompanionSubView: char.setCompanionSubView,
    refreshMemoryView: char.refreshMemoryView,
    updateMemStats: char.updateMemStats,
    applyCardToEditorFields: char.applyCardToEditorFields,
    resetTransientChatState: char.resetTransientChatState,
    sanitizeFilePart: char.sanitizeFilePart,
    syncPrivacyPinStatusUI: data.syncPrivacyPinStatusUI
  });

  // ---- 打开设置 ----
  function openSettingsTo(defaultTab = null, focusKey = false) {
    if (ui.isPrivacyLocked?.()) return false;
    if (defaultTab === 'companion') return ui.openCompanionHome?.();
    settingsSessionToken++;
    runtime.settingsSessionToken = settingsSessionToken;
    model.invalidateOperations?.();
    invalidateTtsPreview(false);
    applyTheme(runtime.state.settings.theme);
    model.loadFromState();
    // 已有 Key 的用户不该再看到「获取 Key →」引导：灌完值立刻算一次显隐
    syncKeyHelpVisibility();
    data.loadFromState();
    // 灌入全局排版与备份控件。角色文档不参与全局草稿保存。
    syncSettingsV1Controls();
    syncSettingsAccordionBadges();
    const chosenTab = defaultTab || (String(runtime.state.settings.apiKey || '').trim() && String(runtime.state.settings.model || '').trim() ? 'data' : 'model');
    switchSettingsTab(chosenTab);
    resetSettingsScroll();
    settingsModal.querySelector('.modal-sheet')?.style.removeProperty('--settings-sheet-height');
    settingsModal.classList.add('show');
    ui.syncSettingsSheetViewport?.();
    ctx.fns.bumpCharEditEpoch?.();
    if (focusKey && chosenTab === 'model') {
      setTimeout(() => {
        const { cfgBaseUrl, cfgApiKey } = model.els;
        const target = $('customUrlField')?.style.display === 'block' && !cfgBaseUrl.value.trim() ? cfgBaseUrl : cfgApiKey;
        target.focus();
      }, 180);
    }
  }

  $('openSettingsBtn').onclick = () => {
    openSettingsTo(null, !String(runtime.state.settings.apiKey || '').trim());
  };
  $('modeBadge').onclick = () => {
    openSettingsTo('model', !String(runtime.state.settings.apiKey || '').trim());
  };

  // ---- v1.4.0 模型页三段胶囊（对话 / 拍照 / 语音） ----
  function switchModelSubTab(tab) {
    const want = ['chat', 'img', 'tts'].includes(tab) ? tab : 'chat';
    document.querySelectorAll('#modelSubTabBar [data-model-tab]').forEach(b => {
      b.classList.toggle('active', b.dataset.modelTab === want);
    });
    document.querySelectorAll('#settingsModal [data-model-pane]').forEach(p => {
      p.classList.toggle('active', p.dataset.modelPane === want);
    });
    const body = settingsModal.querySelector('.settings-scroll-body');
    if (body) body.scrollTop = 0;
  }
  $('modelSubTabBar')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-model-tab]');
    if (!btn) return;
    switchModelSubTab(btn.dataset.modelTab);
  });

  // ---- v1.4.0 语音子屏交互 ----
  let ttsPreviewSeq = 0;
  let ttsPreviewRef = '';
  let ttsModule = null;

  function readTtsTrialConfig() {
    const reuseChat = $('cfgTtsReuseChat')?.checked !== false;
    const chatBaseInput = $('cfgBaseUrl');
    const draftBase = (chatBaseInput?.value || '').trim();
    const draftKey = ($('cfgApiKey')?.value || '').trim();
    const atomicChatBase = chatBaseInput ? draftBase : String(runtime.state.settings.baseUrl || '').trim();
    const atomicChatKey = chatBaseInput ? draftKey : String(runtime.state.settings.apiKey || '').trim();
    return {
      provider: draft.ttsProvider === 'openai' ? 'openai' : 'off',
      reuse: false,
      baseUrl: reuseChat ? atomicChatBase : ($('cfgTtsBaseUrl')?.value || '').trim(),
      apiKey: reuseChat ? atomicChatKey : ($('cfgTtsApiKey')?.value || '').trim(),
      model: ($('cfgTtsModel')?.value || '').trim() || 'tts-1',
      voice: ($('cfgTtsVoice')?.value || '').trim() || 'alloy',
      reuseChat
    };
  }

  function ttsTrialFingerprint() {
    const { reuseChat, ...config } = readTtsTrialConfig();
    return JSON.stringify({ ...config, reuseChat, auto: draft.ttsAuto === true });
  }

  function revokeTtsPreviewRef(ref) {
    if (typeof ref === 'string' && ref.startsWith('blob:')) {
      try { URL.revokeObjectURL(ref); } catch {}
    }
  }

  function invalidateTtsPreview(updateStatus = true) {
    ttsPreviewSeq++;
    const btn = $('ttsTestBtn');
    if (btn) btn.disabled = false;
    const statusEl = $('ttsTestStatus');
    if (updateStatus && statusEl && /正在生成|正在播放/.test(statusEl.textContent)) {
      statusEl.textContent = '配置或会话已变化，请重新试听';
    }
    if (ttsPreviewRef) ttsModule?.stopVoice?.();
    ttsPreviewRef = '';
  }

  ['cfgBaseUrl', 'cfgApiKey', 'cfgTtsBaseUrl', 'cfgTtsApiKey', 'cfgTtsModel', 'cfgTtsVoice'].forEach(id => {
    const el = $(id);
    el?.addEventListener('input', () => invalidateTtsPreview());
    el?.addEventListener('change', () => invalidateTtsPreview());
  });

  $('ttsProviderPicker')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-tts-provider]');
    if (!btn) return;
    invalidateTtsPreview();
    draft.ttsProvider = btn.dataset.ttsProvider === 'openai' ? 'openai' : 'off';
    model.syncTtsProviderUI();
  });
  $('cfgTtsReuseChat')?.addEventListener('change', () => {
    invalidateTtsPreview();
    draft.ttsReuseChat = $('cfgTtsReuseChat').checked !== false;
    const baseField = $('ttsBaseUrlField');
    if (baseField) baseField.style.display = draft.ttsReuseChat ? 'none' : 'block';
  });
  $('ttsTriggerPicker')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-tts-auto]');
    if (!btn) return;
    invalidateTtsPreview();
    draft.ttsAuto = btn.dataset.ttsAuto === '1';
    model.syncTtsProviderUI();
  });
  $('ttsTestBtn')?.addEventListener('click', async () => {
    const btn = $('ttsTestBtn');
    const statusEl = $('ttsTestStatus');
    if (!btn || ui.isPrivacyLocked?.()) return;
    const trialConfig = readTtsTrialConfig();
    delete trialConfig.reuseChat;
    const fingerprint = ttsTrialFingerprint();
    const sessionToken = ctx.getSettingsSessionToken();
    const stateRef = runtime.state;
    const startLibEpoch = runtime.libraryEpoch || 0;
    const mySeq = ++ttsPreviewSeq;
    const isCurrent = () => mySeq === ttsPreviewSeq &&
      ctx.isSettingsSessionCurrent(sessionToken) &&
      runtime.state === stateRef && (runtime.libraryEpoch || 0) === startLibEpoch &&
      ttsTrialFingerprint() === fingerprint;

    btn.disabled = true;
    if (statusEl) statusEl.textContent = '正在生成试听…';
    try {
      ttsModule = await import('./tts.js');
      if (!isCurrent()) return;
      const { synthesizeSpeech, playVoice, isTtsReady } = ttsModule;
      if (!isTtsReady(trialConfig)) {
        if (statusEl) statusEl.textContent = '请先填好地址 / 模型（或确认已填对话 Key）';
        return;
      }
      const ref = await synthesizeSpeech('你好呀，我是你的伴侣，这是一段试听。', { silent: true, ephemeral: true, config: trialConfig });
      if (!isCurrent()) {
        revokeTtsPreviewRef(ref);
        return;
      }
      if (!ref) {
        if (statusEl) statusEl.textContent = '生成失败，请检查地址、Key、模型名是否正确';
        return;
      }
      ttsPreviewRef = ref;
      if (statusEl) statusEl.textContent = '✓ 生成成功，正在播放';
      await playVoice(ref);
      if (!isCurrent() && ttsPreviewRef === ref) {
        ttsModule.stopVoice();
        ttsPreviewRef = '';
      }
    } catch (err) {
      if (isCurrent() && statusEl) statusEl.textContent = `试听失败：${err?.message || '请稍后重试'}`;
    } finally {
      if (mySeq === ttsPreviewSeq) btn.disabled = false;
    }
  });

  // ---- v1.4.0 副模型独立地址开关 ----
  $('cfgUtilityIndependent')?.addEventListener('change', () => {
    const box = $('utilityIndepFields');
    if (box) box.style.display = $('cfgUtilityIndependent').checked ? 'block' : 'none';
  });

  // ---- v1.4.0 Key 为空时才露出「获取 Key →」 ----
  function syncKeyHelpVisibility() {
    const box = $('keyHelpBox');
    const empty = !String($('cfgApiKey')?.value || '').trim();
    if (box) box.style.display = empty ? 'block' : 'none';
  }
  $('cfgApiKey')?.addEventListener('input', syncKeyHelpVisibility);

  function closeSettingsModal() {
    if (ui.isPrivacyLocked?.()) return false;
    return finishSettingsClose();
  }

  function finishSettingsClose() {
    settingsSessionToken++;
    runtime.settingsSessionToken = settingsSessionToken;
    model.invalidateOperations?.();
    invalidateTtsPreview(false);
    ctx.fns.bumpCharEditEpoch?.();
    if (settingsModal?.contains(document.activeElement)) {
      document.activeElement?.blur?.();
    }
    settingsModal.classList.remove('show');
    settingsModal.querySelector('.modal-sheet')?.style.removeProperty('--settings-sheet-height');
    applyTypographyAndWallpaperVars();
    const shell = document.getElementById('appShell');
    if (shell) {
      shell.scrollTop = 0;
      shell.scrollLeft = 0;
    }
  }

  $('closeSettingsBtn').onclick = closeSettingsModal;
  settingsModal.addEventListener('click', e => {
    if (e.target === settingsModal) closeSettingsModal();
  });

  // ---- 保存并应用 ----
  $('saveSettingsBtn').onclick = async () => {
    if (ui.isPrivacyLocked?.()) return;
    if (runtime.storageDegraded) {
      showWarn('当前处于只读保护模式，无法保存设置，请先备份或刷新恢复存储', false, null, 3600);
      return;
    }
    if (runtime.isBusy) {
      showWarn('TA 还在回复，等这条说完再保存设置', false, null, 2800);
      return;
    }
    const prevBaseUrl = runtime.state.settings.baseUrl || '';
    const prevModel = runtime.state.settings.model || '';
    const prevThinkingMode = runtime.state.settings.thinkingMode || 'auto';
    const wantLock = $('cfgPrivacyLock').checked;
    if (wantLock && (!draft.privacyPin || draft.privacyPin.length !== 4)) {
      showWarn('开启隐私锁前，请先点击下方「设置密码」设好 4 位数字密码', true, null, 2500);
      return;
    }
    const prevSettingsSnap = structuredClone(runtime.state.settings || {});
    const savedState = runtime.state;
    const savedEpoch = runtime.libraryEpoch || 0;
    readSettingsV1Controls();

    const ctxTier = CONTEXT_TIERS[draft.contextMode] || CONTEXT_TIERS.long;
    runtime.state.settings._v = STATE_VERSION;
    model.saveCurrentProviderDraft();
    runtime.state.settings.baseUrl = model.els.cfgBaseUrl.value.trim();
    runtime.state.settings.apiKey = model.els.cfgApiKey.value.trim();
    runtime.state.settings.model = model.els.cfgModel.value.trim();
    runtime.state.settings.providerProfiles = JSON.parse(JSON.stringify(draft.providerProfiles));
    const cfgNativeStreamEl = $('cfgNativeStream');
    if (cfgNativeStreamEl) runtime.state.settings.nativeStream = Boolean(cfgNativeStreamEl.checked);
    runtime.state.settings.thinkingMode = draft.thinkingMode || 'auto';
    if (
      prevBaseUrl !== runtime.state.settings.baseUrl ||
      prevModel !== runtime.state.settings.model ||
      prevThinkingMode !== runtime.state.settings.thinkingMode
    ) {
      clearModelCompatCache(prevBaseUrl, prevModel);
      clearModelCompatCache(runtime.state.settings.baseUrl, runtime.state.settings.model);
    }
    runtime.state.settings.contextMode = draft.contextMode || 'long';
    runtime.state.settings.maxContextChars = ctxTier.chars;
    runtime.state.settings.maxContextMsgs = ctxTier.msgs;
    runtime.state.settings.temperatureMode = draft.tempMode || 'balanced';
    const curImgKeyVal = model.els.cfgImgApiKey.value.trim();
    if (draft.imgProvider === 'modelscope') draft.msImgApiKey = curImgKeyVal;
    else if (draft.imgProvider === 'openai') draft.openaiImgApiKey = curImgKeyVal;
    runtime.state.settings.imgProvider = draft.imgProvider;
    runtime.state.settings.imgBaseUrl = model.els.cfgImgBaseUrl.value.trim();
    runtime.state.settings.imgReuseChatKey = draft.imgReuseChatKey !== false;
    runtime.state.settings.msImgApiKey = draft.msImgApiKey;
    runtime.state.settings.openaiImgApiKey = draft.openaiImgApiKey;
    runtime.state.settings.imgApiKey = draft.imgProvider === 'modelscope'
      ? draft.msImgApiKey
      : (draft.imgProvider === 'openai' ? draft.openaiImgApiKey : '');
    runtime.state.settings.msImgPreset = draft.msPreset || 'Tongyi-MAI/Z-Image-Turbo';
    runtime.state.settings.msImgCustomModel = model.els.cfgMsCustomModel ? model.els.cfgMsCustomModel.value.trim() : '';
    runtime.state.settings.imgMsBaseArch = model.getMsImageBaseArch();
    runtime.state.settings.imgMsTriggerWord = (runtime.state.settings.msImgCustomModel && model.els.cfgMsTriggerWord)
      ? model.els.cfgMsTriggerWord.value.trim().slice(0, 160)
      : '';
    runtime.state.settings.imgEditModel = model.els.cfgImgEditModel ? model.els.cfgImgEditModel.value.trim() : '';
    runtime.state.settings.openaiImgModel = model.els.cfgImgModel.value.trim();
    runtime.state.settings.imgModel = draft.imgProvider === 'modelscope'
      ? (runtime.state.settings.msImgCustomModel || runtime.state.settings.msImgPreset)
      : (draft.imgProvider === 'openai' ? runtime.state.settings.openaiImgModel : (runtime.state.settings.imgModel || ''));
    runtime.state.settings.imgTrigger = draft.imgTrigger;
    runtime.state.settings.imgPromptLang = ['auto', 'zh', 'en'].includes(draft.imgPromptLang) ? draft.imgPromptLang : 'auto';
    runtime.state.settings.imgDefaultSize = draft.imgSize || '1152x1536';
    // v1.3.1 #6：保存前统一向下取整到 32 的倍数，避免 900 这类值存进去、到后端才被 parse_size 拒
    runtime.state.settings.imgCustomSize = normalizeImgCustomSize(model.els.cfgImgCustomSize?.value || '');
    runtime.state.settings.debounceSend = $('cfgDebounceSend').checked;
    runtime.state.settings.autoGreetOnOpen = $('cfgAutoGreet').checked;
    runtime.state.settings.dailyNotify = $('cfgDailyNotify').checked;
    runtime.state.settings.notifyMorning = $('cfgNotifyMorning').value || '08:30';
    runtime.state.settings.notifyNight = $('cfgNotifyNight').value || '23:30';
    runtime.state.settings.privacyLock = wantLock;
    runtime.state.settings.privacyPin = draft.privacyPin;
    // v1.4.0 副模型（留空即复用主模型/地址/Key）
    runtime.state.settings.utilityModel = ($('cfgUtilityModel')?.value || '').trim();
    if ($('cfgUtilityIndependent')?.checked) {
      runtime.state.settings.utilityBaseUrl = ($('cfgUtilityBaseUrl')?.value || '').trim();
      runtime.state.settings.utilityApiKey = ($('cfgUtilityApiKey')?.value || '').trim();
    } else {
      runtime.state.settings.utilityBaseUrl = '';
      runtime.state.settings.utilityApiKey = '';
    }
    // v1.4.0 语音条
    runtime.state.settings.ttsProvider = draft.ttsProvider === 'openai' ? 'openai' : 'off';
    runtime.state.settings.ttsReuseChat = $('cfgTtsReuseChat')?.checked !== false;
    runtime.state.settings.ttsBaseUrl = ($('cfgTtsBaseUrl')?.value || '').trim();
    runtime.state.settings.ttsApiKey = ($('cfgTtsApiKey')?.value || '').trim();
    runtime.state.settings.ttsModel = ($('cfgTtsModel')?.value || '').trim() || 'tts-1';
    runtime.state.settings.ttsVoice = ($('cfgTtsVoice')?.value || '').trim() || 'alloy';
    runtime.state.settings.ttsAutoPlay = draft.ttsAuto === true;
    // v1.4.0 互动开关
    const prevContextNotify = runtime.state.settings.contextNotify === true;
    runtime.state.settings.contextNotify = $('cfgContextNotify')?.checked === true;
    const shouldCancelContextReminders = prevContextNotify && !runtime.state.settings.contextNotify;
    runtime.state.settings.backupIncludeKeys = $('cfgBackupIncludeKeys')?.checked !== false;
    runtime.state.settings.groupMemory = $('cfgGroupMemory')?.checked !== false;
    runtime.state.settings.curatorAutoMerge = $('cfgCuratorAutoMerge').checked;
    runtime.state.settings.stream = true;

    flushActiveCharToList();
    ui.renderHeader?.();
    ui.syncChatModeQuickBtn?.();
    ui.renderChat?.();
    char.updateMemStats();
    const appliedSettingsSnap = structuredClone(runtime.state.settings);
    const saveBtn = $('saveSettingsBtn');
    const prevSaveBtnDisabled = Boolean(saveBtn?.disabled);
    const warnBox = $('warnToast');
    const warnText = $('warnToastText');
    const warningBeforeFlush = `${warnBox?.classList.contains('show') ? '1' : '0'}|${warnText?.textContent || ''}`;
    let committed = false;
    let saveError = null;
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中…';
    }
    try {
      committed = await flushSaveNow({ force: true, all: true }) === true;
    } catch (err) {
      saveError = err;
    } finally {
      if (saveBtn) saveBtn.disabled = prevSaveBtnDisabled;
    }
    if (runtime.state !== savedState || (runtime.libraryEpoch || 0) !== savedEpoch) return;
    if (!committed) {
      for (const key of Object.keys(appliedSettingsSnap)) {
        if (JSON.stringify(runtime.state.settings[key]) === JSON.stringify(appliedSettingsSnap[key]) && JSON.stringify(prevSettingsSnap[key]) !== JSON.stringify(appliedSettingsSnap[key])) {
          runtime.state.settings[key] = prevSettingsSnap[key];
        }
      }
      flushActiveCharToList();
      applyTypographyAndWallpaperVars();
      ui.renderHeader?.();
      ui.syncChatModeQuickBtn?.();
      ui.renderChat?.();
      char.updateMemStats();
      if (saveBtn) saveBtn.textContent = '未保存 · 点击重试';
      const warningAfterFlush = `${warnBox?.classList.contains('show') ? '1' : '0'}|${warnText?.textContent || ''}`;
      if (saveError || warningAfterFlush === warningBeforeFlush) {
        showWarn(saveError
          ? `设置未保存：${saveError?.message || '存储写入失败'}，草稿已保留，请重试`
          : '设置尚未保存，草稿已保留；请检查存储权限或空间后重试', false, null, 4200);
      }
      lastFailedSaveWarning = `${warnBox?.classList.contains('show') ? '1' : '0'}|${warnText?.textContent || ''}`;
      return;
    }
    if (saveBtn) saveBtn.textContent = '保存并应用';
    const currentWarning = `${warnBox?.classList.contains('show') ? '1' : '0'}|${warnText?.textContent || ''}`;
    if (lastFailedSaveWarning && currentWarning === lastFailedSaveWarning) warnBox?.classList.remove('show');
    lastFailedSaveWarning = '';
    closeSettingsModal();
    if (shouldCancelContextReminders) {
      import('./reminders.js').then(m => m.cancelAllContextReminders?.()).catch(() => {});
    }
    ui.syncDailyNotifications?.(runtime.state.settings.dailyNotify);
  };

  // ---- Code Inspector Modal ----
  const codeModal = $('codeModal');
  function openCodeModal(w) {
    $('codeModalTitle').textContent = `${w.title} · 源码`;
    $('codePreview').textContent = w.html;
    codeModal.classList.add('show');
  }
  $('closeCodeBtn').onclick = () => codeModal.classList.remove('show');
  codeModal.addEventListener('click', e => {
    if (e.target === codeModal) codeModal.classList.remove('show');
  });

  bindSettingsScrollUX();

  registerUI({
    applyTheme,
    openSettingsTo,
    closeSettingsModal,
    setCompanionSubView: char.setCompanionSubView,
    switchCharacter: char.switchCharacter,
    renderCharacterBar: char.renderCharacterBar,
    updateMemStats: char.updateMemStats,
    refreshMemoryView: char.refreshMemoryView,
    openCodeModal,
    setDraftAvatarImage: val => { draft.avatarImage = val; },
    setDraftChatMode: val => { draft.chatMode = val; },
    setDraftPrivacyPin: val => { draft.privacyPin = val; data.syncPrivacyPinStatusUI(); }
  });


}
