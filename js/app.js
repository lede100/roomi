import { STORE_KEY, StorageAdapter, saveCorruptBackup } from './storage.js';
import { runtime, STATE_VERSION, normalizeState, defaultState, scheduleSave, flushSaveNow, flushActiveCharToList, getEffectiveChatConfig, showWarn, bumpLibraryEpoch, cancelPendingSavesAndWait, removeStateStorageNow } from './state.js';
import { openExternalUrl, parseHourMin } from './utils.js';
import { getSpecialDateCue } from './memory.js';
import { getLocalTimeContext } from './prompt.js';
import { parseAssistantOutput } from './tools.js';
import { mergePendingMemoryOnStartup } from './curator.js';
import { callLiveLLMWithRetry } from './llm.js';
import { summarizeWidgetBoardForContext } from './widget-context.js';
import { resumePendingImageTasks } from './image-gen.js';
import { ui, registerUI } from './ui-bridge.js';
import { initChatUI } from './ui-chat.js';
import { initWidgetBoard } from './ui-widgets.js';
import { initSettingsUI } from './ui-settings.js';
import { initModelScopeMarketModal } from './modelscope-market.js';
import { initV1Features, applyTypographyAndWallpaperVars } from './ui-v1.js';
import { scheduleAutoBackup } from './backup.js';
import { gcUnusedMedia } from './media-store.js';
import { suspendAmbientAudio, resumeAmbientAudio, checkAmbientSleepTimer } from './ambient.js';
import { showConfirm, closeActiveDialog } from './ui-dialog.js';

const track = document.getElementById('track');
const viewport = document.getElementById('viewport');
const tabBar = document.getElementById('tabBar');
const boardScroll = document.getElementById('boardScroll');
const boardDot = document.getElementById('boardDot');

// ---- Close Warn Toast & External Links ----
document.getElementById('closeWarnBtn').onclick = () => {
  if (isPrivacyLocked()) return;
  document.getElementById('warnToast').classList.remove('show');
};
document.querySelectorAll('[data-ext-url]').forEach(btn => {
  btn.addEventListener('click', () => openExternalUrl(btn.dataset.extUrl));
});

function resetAppShellScroll() {
  const shell = document.getElementById('appShell');
  if (shell) {
    if (shell.scrollTop !== 0) shell.scrollTop = 0;
    if (shell.scrollLeft !== 0) shell.scrollLeft = 0;
  }
  if ((window.scrollY || window.scrollX) && typeof window.scrollTo === 'function') {
    window.scrollTo(0, 0);
  }
}

document.getElementById('appShell')?.addEventListener('scroll', resetAppShellScroll, { passive: true });

// ---- VisualViewport Resize Fix ----
// v1.4.2 R-05：原来用「焦点在输入框」代替「键盘真的打开」，焦点还在但键盘已收起时
// visualViewport.height 停在旧值，界面被永久压到上半屏。改成几何判定。
function isKeyboardLikelyOpen() {
  const vv = window.visualViewport;
  if (!vv) return false;
  // 仅依据可视高度缩水比例判定键盘，不再把 offsetTop > 0 当作键盘开启防止残留偏移自锁；同时拦截切后台瞬态 0px 高度
  return vv.height > 120 && vv.height < window.innerHeight * 0.8;
}

let viewportSettleTimer = 0;
let lastLayoutHeight = window.innerHeight;
function scheduleViewportSettle() {
  clearTimeout(viewportSettleTimer);
  viewportSettleTimer = setTimeout(() => { syncViewportHeight(); }, 400);
}

// 软键盘或布局视口收缩时，设置面板保持原顶部位置、只压缩自身高度，让内部表单滚动，
// 避免 82dvh 面板底对齐后把标题与页签顶出屏幕。
function syncSettingsSheetViewport(shrunk) {
  const modal = document.getElementById('settingsModal');
  const sheet = modal?.querySelector('.modal-sheet');
  if (!sheet) return;
  if (shrunk === undefined) shrunk = isKeyboardLikelyOpen() || window.innerHeight < lastLayoutHeight - 40;
  if (window.innerWidth >= 520 || !modal.classList.contains('show') || !shrunk) {
    sheet.style.removeProperty('--settings-sheet-height');
    return;
  }
  const available = Math.min(window.innerHeight, window.visualViewport?.height || window.innerHeight);
  const topPad = Math.round(Math.min(lastLayoutHeight * 0.18, Math.max(0, available - 280)));
  sheet.style.setProperty('--settings-sheet-height', `${Math.round(available - topPad)}px`);
}

function syncViewportHeight() {
  if (window.innerWidth < 520) {
    const shrunk = isKeyboardLikelyOpen() || window.innerHeight < lastLayoutHeight - 40;
    if (!shrunk) lastLayoutHeight = window.innerHeight;
    syncSettingsSheetViewport(shrunk);
  }
  if (window.innerWidth >= 520) {
    // v1.4.3：横屏（或平板）不接管高度，但必须清掉竖屏/键盘态遗留的内联 --app-height，
    // 否则 #app 会按竖屏那个偏小的值撑高，横屏下出现溢出或底部留白。
    syncSettingsSheetViewport(false);
    document.documentElement.style.removeProperty('--app-height');
    resetAppShellScroll();
    return;
  }
  const vv = window.visualViewport;
  if (!vv) {
    document.documentElement.style.setProperty('--app-height', window.innerHeight + 'px');
    resetAppShellScroll();
    return;
  }
  if (isKeyboardLikelyOpen()) {
    document.documentElement.style.setProperty('--app-height', vv.height + 'px');
  } else {
    // 键盘已收起：清掉内联值，回落 CSS 的 100dvh，并复位外壳滚动偏移。
    document.documentElement.style.removeProperty('--app-height');
    resetAppShellScroll();
  }
  const chatScroll = document.getElementById('chatScroll');
  if (!chatScroll || (chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 140)) {
    ui.scrollChatBottom?.();
  }
}
if (window.visualViewport) {
  const vv = window.visualViewport;
  let viewportScrollRaf = 0;
  vv.addEventListener('resize', () => {
    syncViewportHeight();
    scheduleViewportSettle();
  });
  // 仅归零窗口并合并同帧事件，不干扰设置面板内部滚动。
  vv.addEventListener('scroll', () => {
    if (window.innerWidth >= 520 || viewportScrollRaf) return;
    viewportScrollRaf = requestAnimationFrame(() => {
      if (window.innerWidth < 520) {
        if (vv.offsetTop > 0) window.scrollTo(0, 0);
        if (!isKeyboardLikelyOpen()) syncViewportHeight();
      }
      viewportScrollRaf = 0;
    });
  });
}
window.addEventListener('resize', () => {
  syncViewportHeight();
  scheduleViewportSettle();
});

// v1.3.0 V1：安卓真机键盘收起后视口偶发停在偏移状态（底部露白 / 整页上移）。
// 模块级只注册这一次；延时 120ms 与 ui-settings.js 的 260ms scrollIntoView 错开，
// 且只在「焦点已不在输入控件、页面确实还被推上去」时归位，避免打断设置页的居中滚动。
document.addEventListener('focusout', e => {
  const target = e.target;
  if (!target || !/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName || '')) return;
  if (window.innerWidth >= 520) return;
  setTimeout(() => {
    const activeTag = document.activeElement?.tagName || '';
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(activeTag)) return; // 焦点还在别的输入框，别抢滚动
    // v1.3.1 #8：resize 若早于 blur 触发且之后不再触发，--app-height 会停在开键盘时的旧值。
    // v1.4.2 R-05：这里只需重算高度；scrollTo(0,0) 在 overflow:hidden 下没有滚动空间，已删。
    syncViewportHeight();
    scheduleViewportSettle();
  }, 120);
});

const composerInput = document.getElementById('chatInput');
const composerWrap = composerInput?.closest('.composer-wrap');
if (composerWrap) {
  let composerTouch = null;
  const clearComposerTouch = () => { composerTouch = null; };
  composerWrap.addEventListener('touchstart', e => {
    clearComposerTouch();
    // 贴纸抽屉有自己的滚动列表，不接管；多指手势也交还浏览器。
    if (e.touches.length !== 1 || e.target.closest('.sticker-drawer')) return;
    const touch = e.touches[0];
    composerTouch = {
      id: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      lastY: touch.clientY,
      startedAt: Date.now(),
      inInput: e.target === composerInput,
      axis: ''
    };
  }, { passive: true });
  composerWrap.addEventListener('touchmove', e => {
    if (!composerTouch) return;
    if (e.touches.length !== 1 || e.touches[0].identifier !== composerTouch.id) {
      clearComposerTouch();
      return;
    }
    const touch = e.touches[0];
    const dx = touch.clientX - composerTouch.startX;
    const dy = touch.clientY - composerTouch.startY;
    const stepY = touch.clientY - composerTouch.lastY;
    composerTouch.lastY = touch.clientY;
    // 不拦截已有选区的拖动或长按后的光标/选区操作。
    if (composerTouch.inInput && (
      (document.activeElement === composerInput && composerInput.selectionStart !== composerInput.selectionEnd) ||
      (!composerTouch.axis && Date.now() - composerTouch.startedAt >= 350)
    )) {
      clearComposerTouch();
      return;
    }
    if (!composerTouch.axis) {
      // 留出轻点抖动余量；不取消 touchstart/end，保留聚焦与按钮点击。
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 6) return;
      composerTouch.axis = Math.abs(dy) > Math.abs(dx) ? 'vertical' : 'horizontal';
    }
    if (composerTouch.axis !== 'vertical' || stepY === 0) return;
    if (composerTouch.inInput) {
      const maxScrollTop = composerInput.scrollHeight - composerInput.clientHeight;
      if (maxScrollTop > 1) {
        const canScroll = stepY > 0
          ? composerInput.scrollTop > 1
          : composerInput.scrollTop < maxScrollTop - 1;
        if (canScroll) return;
      }
    }
    // 空白、未溢出输入框及已到边界的外拖不传给页面；方向反转后仍可内滚。
    if (e.cancelable) e.preventDefault();
  }, { passive: false });
  composerWrap.addEventListener('touchend', clearComposerTouch, { passive: true });
  composerWrap.addEventListener('touchcancel', clearComposerTouch, { passive: true });
}

// ---- Page Switching + Follow-finger Swipe ----
function applyTrackOffset(page, dragDeltaPx = 0) {
  if (dragDeltaPx === 0) {
    track.style.transform = page === 1 ? 'translateX(-50%)' : 'translateX(0)';
    return;
  }
  const paneWidth = viewport.clientWidth || 1;
  const basePx = -page * paneWidth;
  const clamped = Math.max(-paneWidth, Math.min(0, basePx + dragDeltaPx));
  track.style.transform = `translateX(${clamped}px)`;
}

function switchPage(page, highlightWidgetId) {
  runtime.currentPage = page;
  ui.closeAttachMenu?.();
  ui.closeWidgetMenus?.();
  if (viewport.scrollLeft !== 0) viewport.scrollLeft = 0;
  track.classList.remove('dragging');
  applyTrackOffset(page, 0);
  tabBar.setAttribute('data-active', String(page));
  tabBar.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.toggle('active', Number(btn.dataset.tab) === page);
  });
  if (page === 1) {
    boardDot.classList.remove('show');
    if (highlightWidgetId) {
      const card = document.querySelector(`[data-widget-card="${highlightWidgetId}"]`);
      if (card) {
        const targetTop = Math.max(0, card.getBoundingClientRect().top - boardScroll.getBoundingClientRect().top + boardScroll.scrollTop - 14);
        boardScroll.scrollTo({ top: targetTop, behavior: 'smooth' });
        card.classList.add('highlight');
        setTimeout(() => card.classList.remove('highlight'), 1800);
      }
    }
  } else {
    // Always land on the newest message when entering the chat tab: media/woff2 load async,
    // so follow up a couple of times instead of relying on a single frame.
    ui.scrollChatBottom?.();
    setTimeout(() => ui.scrollChatBottom?.(), 90);
    setTimeout(() => ui.scrollChatBottom?.(), 420);
    void resumePendingImageTasks(false);
  }
}

viewport.addEventListener('scroll', () => {
  if (viewport.scrollLeft !== 0) viewport.scrollLeft = 0;
});

tabBar.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => switchPage(Number(btn.dataset.tab)));
});

let touchStartX = 0, touchStartY = 0, isHorizDragging = false, skipSwipe = false;
viewport.addEventListener('touchstart', e => {
  if (e.touches.length !== 1) return;
  if (e.target.closest('.quick-bar, .board-tpl-bar, .widget-actions, summary, textarea, input, button')) {
    skipSwipe = true;
    return;
  }
  skipSwipe = false;
  isHorizDragging = false;
  touchStartX = e.touches[0].clientX;
  touchStartY = e.touches[0].clientY;
}, { passive: true });

viewport.addEventListener('touchmove', e => {
  if (skipSwipe || e.touches.length !== 1) return;
  const dx = e.touches[0].clientX - touchStartX;
  const dy = e.touches[0].clientY - touchStartY;
  if (!isHorizDragging) {
    if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      isHorizDragging = true;
      track.classList.add('dragging');
    } else if (Math.abs(dy) > 14) {
      skipSwipe = true;
      return;
    }
  }
  if (isHorizDragging) applyTrackOffset(runtime.currentPage, dx);
}, { passive: true });

viewport.addEventListener('touchend', e => {
  if (skipSwipe || !isHorizDragging || !e.changedTouches.length) {
    isHorizDragging = false;
    track.classList.remove('dragging');
    return;
  }
  const dx = e.changedTouches[0].clientX - touchStartX;
  const threshold = Math.min(72, (viewport.clientWidth || 360) * 0.22);
  if (dx < -threshold && runtime.currentPage === 0) switchPage(1);
  else if (dx > threshold && runtime.currentPage === 1) switchPage(0);
  else switchPage(runtime.currentPage);
  isHorizDragging = false;
}, { passive: true });

viewport.addEventListener('touchcancel', () => {
  isHorizDragging = false;
  skipSwipe = false;
  track.classList.remove('dragging');
  switchPage(runtime.currentPage);
}, { passive: true });

// ---- Privacy PIN Lock, Daily Notifications & Proactive Opening Greeting ----
const privacyCurtain = document.getElementById('privacyCurtain');
const privacyLockOverlay = document.getElementById('privacyLockOverlay');
const pinLockHint = document.getElementById('pinLockHint');
const pinForgotBtn = document.getElementById('pinForgotBtn');
const pinLockTitle = privacyLockOverlay.querySelector('.pin-title');
document.body.appendChild(privacyCurtain);
document.body.appendChild(privacyLockOverlay);
let pinBuffer = '';
let pinMode = 'unlock';
let privacyAuthorization = 'unlocked';
let pinReturnFocus = null;
let pinDialogAuthorized = false;
let lastHiddenAt = 0;
let ambientWasSuspended = false;
const pinBackgroundRecords = new Map();

pinLockTitle.id = 'pinLockTitle';
privacyLockOverlay.setAttribute('role', 'dialog');
privacyLockOverlay.setAttribute('aria-modal', 'true');
privacyLockOverlay.setAttribute('aria-labelledby', 'pinLockTitle');
privacyLockOverlay.setAttribute('aria-describedby', 'pinLockHint');
privacyLockOverlay.setAttribute('aria-hidden', 'true');
privacyLockOverlay.inert = true;
privacyLockOverlay.style.zIndex = '2000';
privacyCurtain.setAttribute('aria-hidden', 'true');

function isPrivacyLocked() {
  return privacyAuthorization === 'locked';
}

function pinFocusable(root) {
  return [...root.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter(el => !el.inert && el.getClientRects().length > 0);
}

function focusPinLayer() {
  const root = activePinRoot();
  const target = pinFocusable(root)[0] || root.querySelector('[role="dialog"]') || root;
  if (!target.hasAttribute('tabindex') && !/^(BUTTON|INPUT)$/.test(target.tagName)) target.tabIndex = -1;
  try { target.focus({ preventScroll: true }); } catch {}
}

function isolatePinBackground() {
  for (const el of document.body.children) {
    if (el === privacyLockOverlay || el === privacyCurtain || /^(SCRIPT|STYLE)$/.test(el.tagName)) continue;
    if (!pinBackgroundRecords.has(el)) {
      pinBackgroundRecords.set(el, { inert: Boolean(el.inert), ariaHidden: el.getAttribute('aria-hidden') });
    }
    el.inert = true;
    el.setAttribute('aria-hidden', 'true');
  }
}

function restorePinBackground() {
  for (const [el, prev] of pinBackgroundRecords) {
    el.inert = prev.inert;
    if (prev.ariaHidden === null) el.removeAttribute('aria-hidden');
    else el.setAttribute('aria-hidden', prev.ariaHidden);
  }
  pinBackgroundRecords.clear();
}

function showPinLayer() {
  if (!privacyLockOverlay.classList.contains('show')) {
    const active = document.activeElement;
    pinReturnFocus = active && !privacyLockOverlay.contains(active) ? active : pinReturnFocus;
  }
  isolatePinBackground();
  privacyLockOverlay.inert = false;
  privacyLockOverlay.classList.add('show');
  privacyLockOverlay.removeAttribute('aria-hidden');
  const warning = document.getElementById('warnToast');
  warning?.classList.remove('show');
  warning?.querySelector('.warn-toast-act')?.remove();
  focusPinLayer();
  requestAnimationFrame(focusPinLayer);
}

function hidePinLayer() {
  pinDialogAuthorized = false;
  privacyLockOverlay.inert = true;
  privacyLockOverlay.classList.remove('show');
  privacyLockOverlay.setAttribute('aria-hidden', 'true');
  privacyLockOverlay.style.zIndex = '2000';
  restorePinBackground();
  const target = pinReturnFocus;
  pinReturnFocus = null;
  queueMicrotask(() => {
    if (target?.isConnected && !target.inert && typeof target.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch {}
    }
  });
}

function setPinDialogActive(active) {
  pinDialogAuthorized = Boolean(active);
  const dialog = document.getElementById('appDialogBackdrop');
  if (!dialog) return;
  if (pinDialogAuthorized) {
    dialog.inert = false;
    dialog.removeAttribute('aria-hidden');
    privacyLockOverlay.style.zIndex = '1400';
    privacyLockOverlay.setAttribute('aria-hidden', 'true');
    requestAnimationFrame(() => document.getElementById('appDialogConfirmBtn')?.focus({ preventScroll: true }));
  } else {
    privacyLockOverlay.style.zIndex = '2000';
    privacyLockOverlay.removeAttribute('aria-hidden');
    if (privacyLockOverlay.classList.contains('show')) {
      dialog.inert = true;
      dialog.setAttribute('aria-hidden', 'true');
    }
    queueMicrotask(focusPinLayer);
  }
}

function activePinRoot() {
  const dialog = document.getElementById('appDialogBackdrop');
  // An already-open ordinary confirmation is not part of PIN authorization. Only the explicit
  // forgot-PIN flow may promote it; auto-lock therefore always keeps the PIN as the sole root.
  return pinDialogAuthorized && dialog?.classList.contains('show') && !dialog.inert
    ? dialog
    : privacyLockOverlay;
}

document.addEventListener('click', e => {
  if (!privacyLockOverlay.classList.contains('show')) return;
  const root = activePinRoot();
  if (root.contains(e.target)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);

document.addEventListener('focusin', e => {
  if (!privacyLockOverlay.classList.contains('show')) return;
  if (!activePinRoot().contains(e.target)) focusPinLayer();
}, true);

document.addEventListener('keydown', e => {
  if (!privacyLockOverlay.classList.contains('show')) return;
  const root = activePinRoot();
  if (!root.contains(e.target)) {
    e.preventDefault();
    e.stopImmediatePropagation();
    focusPinLayer();
    return;
  }
  if (e.key === 'Escape' && root === privacyLockOverlay) {
    e.preventDefault();
    e.stopImmediatePropagation();
    if (pinMode === 'set' && !isPrivacyLocked()) hidePinLayer();
    return;
  }
  if (e.key !== 'Tab') return;
  const items = pinFocusable(root);
  if (!items.length) {
    e.preventDefault();
    focusPinLayer();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}, true);

function renderPinDots() {
  document.querySelectorAll('#pinDots .pin-dot').forEach((d, idx) => {
    d.classList.toggle('filled', idx < pinBuffer.length);
  });
}

function openPinLock(mode = 'unlock', hint = '') {
  if (mode === 'set' && isPrivacyLocked()) return false;
  if (mode === 'unlock') {
    privacyAuthorization = 'locked';
    pinDialogAuthorized = false;
  }
  pinMode = mode;
  pinBuffer = '';
  renderPinDots();
  pinLockTitle.textContent = mode === 'set' ? '设置 4 位隐私密码' : '输入隐私密码';
  pinLockHint.textContent = hint || (mode === 'set' ? '设置后每次冷启动或离开超过45秒需要解锁' : '请输入 4 位数字密码进入 Roomi');
  pinForgotBtn.textContent = mode === 'set' ? '取消' : '清空重置';
  showPinLayer();
  return true;
}

document.getElementById('setPrivacyPinBtn').onclick = () => {
  if (!isPrivacyLocked()) openPinLock('set');
};

document.querySelectorAll('#pinPad [data-digit]').forEach(btn => {
  btn.onclick = () => {
    if (pinBuffer.length >= 4) return;
    pinBuffer += btn.dataset.digit;
    renderPinDots();
    if (pinBuffer.length < 4) return;
    if (pinMode === 'set') {
      if (isPrivacyLocked()) return;
      ui.setDraftPrivacyPin?.(pinBuffer);
      document.getElementById('cfgPrivacyLock').checked = true;
      hidePinLayer();
      showWarn('✓ 密码已暂存，点底部「保存并应用」即生效', true, null, 2200);
      return;
    }
    if (isPrivacyLocked() && pinBuffer === runtime.state.settings.privacyPin) {
      privacyAuthorization = 'unlocked';
      hidePinLayer();
      lastHiddenAt = 0;
      lastForegroundResumeAt = 0;
      handleForegroundResume();
      maybeTriggerProactiveGreeting();
    } else {
      pinLockHint.textContent = '密码不对，再试一次';
      setTimeout(() => { pinBuffer = ''; renderPinDots(); }, 220);
    }
  };
});

document.getElementById('pinDelBtn').onclick = () => {
  pinBuffer = pinBuffer.slice(0, -1);
  renderPinDots();
};

pinForgotBtn.onclick = async () => {
  if (pinMode === 'set') {
    if (!isPrivacyLocked()) hidePinLayer();
    return;
  }
  if (!isPrivacyLocked()) return;
  let ok = false;
  setPinDialogActive(true);
  try {
    ok = await showConfirm({
      title: '清空重置',
      message: '忘记密码只能清空所有本地聊天与设置重新开始，确定清空吗？',
      confirmText: '确认清空',
      danger: true
    });
  } finally {
    setPinDialogActive(false);
  }
  if (!ok) return;
  runtime.libraryMutationBusy = true;
  try {
    await cancelPendingSavesAndWait();
    bumpLibraryEpoch();
    const rem = await import('./reminders.js');
    const reminderSnapshot = rem.beginContextReminderReplacement();
    try {
      await removeStateStorageNow();
      runtime.state = defaultState();
    } catch (err) {
      let rollbackError = null;
      try {
        await rem.rollbackContextReminderReplacement(reminderSnapshot);
      } catch (rbErr) {
        rollbackError = rbErr;
      }
      throw new Error(`${err?.message || '请检查存储权限后重试'}${rollbackError ? `；旧提醒重排也失败：${rollbackError.message || '未知错误'}` : '；旧提醒已恢复'}`);
    }
    try {
      await rem.commitContextReminderReplacement(reminderSnapshot);
    } catch (remErr) {
      const msg = `数据已清空，但旧系统提醒撤回失败，请在系统通知中检查（${remErr?.message || '未知错误'}）`;
      if (isPrivacyLocked()) pinLockHint.textContent = msg;
      else showWarn(msg, false, null, 3000);
      setTimeout(() => location.reload(), 3000);
      return;
    }
    location.reload();
  } catch (err) {
    runtime.libraryMutationBusy = false;
    runtime.storageDegraded = true;
    const msg = `清空重置未能完成（旧数据可能仍残留在本地）：${err?.message || '请检查存储权限后重试'}`;
    if (isPrivacyLocked()) pinLockHint.textContent = msg;
    else showWarn(msg);
  }
};

let lastForegroundResumeAt = 0;
function handleForegroundResume() {
  const now = Date.now();
  if (now - lastForegroundResumeAt < 1000) return;
  lastForegroundResumeAt = now;
  // v1.5.0 P1-7：visibilitychange 与 Capacitor appStateChange 共用同一入口判定 45 秒超时锁屏，消除锁前竞态
  if (runtime.state.settings.privacyLock && runtime.state.settings.privacyPin && lastHiddenAt && now - lastHiddenAt > 45000) {
    lastHiddenAt = 0;
    openPinLock('unlock');
    return;
  }
  if (isPrivacyLocked() || privacyLockOverlay.classList.contains('show')) return;
  syncViewportHeight();
  setTimeout(() => syncViewportHeight(), 180);
  if (viewport) {
    viewport.style.opacity = '0.999';
    requestAnimationFrame(() => {
      viewport.style.opacity = '';
    });
  }
  void resumePendingImageTasks(false);
  scheduleAutoBackup(runtime.state, scheduleSave, 6000);
  setTimeout(() => {
    if (!isPrivacyLocked() && !privacyLockOverlay.classList.contains('show')) {
      checkInterruptedReply();
      if (runtime.isBusy || runtime.state.activeGroupId) return;
      // v1.5.0：检查刚到点的记挂通知并触发轻关心（仅空闲且非群聊时消费，防止误标记已消费却不开口）
      import('./reminders.js').then(m => {
        if (isPrivacyLocked() || privacyLockOverlay.classList.contains('show') || runtime.isBusy || runtime.state.activeGroupId) return;
        const due = m.consumeDueRemindersForGreeting?.() || [];
        if (due.length) {
          const summary = due.map(d => d.title || d.body).filter(Boolean).slice(0, 2).join('、');
          if (summary) {
            ui.triggerCompanionReply?.(`[系统通知：你之前帮对方设的提醒「${summary}」刚刚到点了，对方刚回到聊天，请自然关心问一句进展或状态。]`, true);
          }
        }
      }).catch(() => {});
    }
  }, 600);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    lastHiddenAt = Date.now();
    void flushSaveNow();
    ambientWasSuspended = suspendAmbientAudio();
    if (runtime.state.settings.privacyLock && runtime.state.settings.privacyPin) {
      privacyCurtain.classList.add('show');
    }
  } else {
    privacyCurtain.classList.remove('show');
    if (ambientWasSuspended) {
      ambientWasSuspended = false;
      // Timers were frozen while hidden: if the sleep countdown already expired, stop for real.
      if (!checkAmbientSleepTimer()) resumeAmbientAudio();
    }
    handleForegroundResume();
  }
});
window.addEventListener('pagehide', () => {
  void flushSaveNow();
});

let dailyNotificationOpSeq = 0;
let dailyNotificationWriteQueue = Promise.resolve();
function enqueueDailyNotificationWrite(task) {
  const result = dailyNotificationWriteQueue.then(task, task);
  dailyNotificationWriteQueue = result.catch(() => {});
  return result;
}

async function syncDailyNotifications(enabled) {
  const wanted = Boolean(enabled);
  const opSeq = ++dailyNotificationOpSeq;
  const ownerState = runtime.state;
  const ownerLibEpoch = runtime.libraryEpoch || 0;
  const isCurrent = () => (
    opSeq === dailyNotificationOpSeq &&
    runtime.state === ownerState &&
    (runtime.libraryEpoch || 0) === ownerLibEpoch &&
    Boolean(runtime.state.settings?.dailyNotify) === wanted
  );
  const LN = window.Capacitor?.Plugins?.LocalNotifications;
  if (!LN || !isCurrent()) return;
  const cancelDaily = () => enqueueDailyNotificationWrite(() =>
    LN.cancel({ notifications: [{ id: 1001 }, { id: 1002 }] }).catch(() => {})
  );
  try {
    await cancelDaily();
    if (!wanted || !isCurrent()) return;
    let perm = await LN.checkPermissions();
    if (!isCurrent()) return;
    if (perm?.display !== 'granted') perm = await LN.requestPermissions();
    if (!isCurrent()) return;
    if (perm?.display !== 'granted') {
      showWarn('未获得手机通知权限，可在系统设置里为 Roomi 开启通知', true, null, 2600);
      return;
    }
    const state = runtime.state;
    const name = state.settings.name || '林澈';
    const morningTime = parseHourMin(state.settings.notifyMorning, 8, 30);
    const nightTime = parseHourMin(state.settings.notifyNight, 23, 30);
    const daySeed = new Date().getDate();
    const mLines = [
      `醒了没呀？早饭记得吃点热的。`,
      `早安，我在手机里等你消息呢～`,
      `新的一天啦，出门记得看下天气。`
    ];
    const nLines = [
      `都这个点了，忙完赶紧躺下休息吧。`,
      `早点睡哦，明天醒来再来找我聊天。`,
      `夜深了别一直盯着屏幕，去盖好被子吧。`
    ];
    // Native writes are serialized: if a newer disable arrives while schedule() is pending,
    // its cancel runs after that schedule, rather than being overtaken by the old completion.
    await enqueueDailyNotificationWrite(async () => {
      if (!isCurrent()) return;
      await LN.schedule({
        notifications: [
          { id: 1001, title: name, body: mLines[daySeed % mLines.length], schedule: { on: morningTime, repeats: true, allowWhileIdle: true } },
          { id: 1002, title: name, body: nLines[daySeed % nLines.length], schedule: { on: nightTime, repeats: true, allowWhileIdle: true } }
        ]
      });
    });
  } catch {}
}

let proactiveAttemptedSession = false;
async function maybeTriggerProactiveGreeting() {
  const state = runtime.state;
  // v1.3.3 D-3：群聊态下的主动问候会渲染到私聊容器里（群聊用的是另一套渲染）
  if (state.activeGroupId) return;
  if (proactiveAttemptedSession || runtime.isBusy || isPrivacyLocked() || privacyLockOverlay.classList.contains('show')) return;
  if (state.settings.autoGreetOnOpen === false) return;
  const effGreet = getEffectiveChatConfig();
  if (!effGreet.apiKey || !effGreet.model) return;
  const msgs = Array.isArray(state.messages) ? state.messages : [];
  const hasUserChat = msgs.some(m => m && !m.forgotten && m.role === 'user');
  if (!hasUserChat) return;
  let lastAt = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.createdAt && !msgs[i]?.isStarter && !msgs[i]?.forgotten) {
      lastAt = msgs[i].createdAt;
      break;
    }
  }
  const specialCue = getSpecialDateCue();
  const gapThreshold = specialCue ? (30 * 60 * 1000) : (4 * 3600 * 1000);
  if (!lastAt || Date.now() - lastAt < gapThreshold) return;
  proactiveAttemptedSession = true;
  const targetCharId = state.activeCharId;
  const targetChar = state.characters.find(c => c.id === targetCharId);
  const targetBranchId = targetChar?.activeBranchId;
  const startLibraryEpoch = runtime.libraryEpoch || 0;
  const startMemoryEpoch = runtime.memoryResetEpoch || 0;
  const previousAbortController = runtime.activeAbortController;
  const ownedAbortControllers = new Set();
  const claimProactiveController = () => {
    const active = runtime.activeAbortController;
    if (active && (active !== previousAbortController || ownedAbortControllers.size)) {
      ownedAbortControllers.add(active);
    }
  };
  try {
    runtime.isBusy = true;
    runtime.isProactiveGreeting = true;
    runtime.replyAbortRequested = false;
    ui.setBusySendBtn?.(true);
    ui.setTyping?.(true, `${state.settings.name}正想找你…`);
    const boardSnap = summarizeWidgetBoardForContext(state.widgets, state.widgetStates);
    const boardHint = boardSnap ? `（附：家里看板当前动态：${boardSnap.replace(/\n/g, '；')}，合适的话可以自然顺嘴关心一句。）` : '';
    const prompt = specialCue
      ? `[系统触发：今天是特别的日子！${specialCue} 现在是 ${getLocalTimeContext()}。用户刚刚打开 App，请你主动先开口说一句自然真挚的节日/纪念日问候，别像群发消息。]`
      : `[系统触发：用户时隔多小时刚刚重新打开 App，现在是 ${getLocalTimeContext()}。${boardHint}请你主动以亲密伴侣身份先开口发 1~2 句自然贴合当下时段的关心或想念问候，像真人微信刚发来的消息。]`;
    const request = callLiveLLMWithRetry(prompt, null, false, false);
    claimProactiveController();
    let raw;
    try {
      raw = await request;
    } finally {
      // Retries can replace the controller. The greeting owns the busy turn until this settles,
      // so claim the final controller too, then clear it only if it is still the active one.
      claimProactiveController();
    }
    ui.setTyping?.(false);
    if (runtime.replyAbortRequested || runtime.state.activeGroupId || runtime.state !== state ||
        state.activeCharId !== targetCharId || targetChar?.activeBranchId !== targetBranchId ||
        (runtime.libraryEpoch || 0) !== startLibraryEpoch || (runtime.memoryResetEpoch || 0) !== startMemoryEpoch) return;
    const { bubbles, forgottenQueries = [] } = parseAssistantOutput(raw);
    if (bubbles.length) {
      const turnGroupId = `tg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      bubbles.forEach((b, idx) => {
        ui.appendChatMessage?.({ role: 'assistant', text: b, turnGroupId, forgotten: forgottenQueries.some(query => b.toLowerCase().includes(query)) });
        if (idx === 0) ui.showFloatingBanner?.(b);
      });
      scheduleSave();
      ui.renderHeader?.();
    }
  } catch {
    ui.setTyping?.(false);
  } finally {
    const activeController = runtime.activeAbortController;
    if (activeController && ownedAbortControllers.has(activeController)) {
      runtime.activeAbortController = null;
    }
    const nextInterrupt = runtime.pendingInterruptSend;
    runtime.pendingInterruptSend = null;
    runtime.isProactiveGreeting = false;
    runtime.interruptForNewSend = false;
    runtime.isBusy = false;
    ui.setBusySendBtn?.(false);
    if (nextInterrupt) {
      queueMicrotask(() => ui.handleSend?.(nextInterrupt.overrideText));
    }
  }
}

registerUI({ switchPage, syncDailyNotifications, isPrivacyLocked, syncSettingsSheetViewport });

function checkInterruptedReply() {
  if (isPrivacyLocked() || privacyLockOverlay.classList.contains('show')) return;
  const st = runtime.state;
  const effIntr = getEffectiveChatConfig();
  // v1.3.3 P0-1：群聊态下的「一键续回」会把私聊回复插进群聊界面，且 typingRow 已脱离时直接抛错
  if (st.activeGroupId) return;
  if (runtime.isBusy || runtime.isDeliveringBubbles || runtime.storageDegraded || runtime.libraryMutationBusy || !effIntr.apiKey || !effIntr.model) return;
  const charId = st.activeCharId;
  const branchId = st.characters.find(c => c.id === charId)?.activeBranchId || 'main';
  const libraryEpoch = runtime.libraryEpoch || 0;
  const lastReplyMessage = () => {
    const realMsgs = (st.messages || []).filter(m => m && !m.imgPending && !m.isError);
    return realMsgs[realMsgs.length - 1];
  };
  const last = lastReplyMessage();
  if (last && last.role === 'user' && !last.forgotten && last.createdAt && (Date.now() - Number(last.createdAt) <= 10 * 60 * 1000)) {
    showWarn('上次退出时 TA 还没来得及回完消息', true, {
      label: '↻ 一键续回',
      onClick: () => {
        if (runtime.state !== st || (runtime.libraryEpoch || 0) !== libraryEpoch || st.activeCharId !== charId ||
            (st.characters.find(c => c.id === charId)?.activeBranchId || 'main') !== branchId || st.activeGroupId ||
            runtime.storageDegraded || runtime.libraryMutationBusy || isPrivacyLocked() ||
            privacyLockOverlay.classList.contains('show') || runtime.isBusy || runtime.isDeliveringBubbles ||
            lastReplyMessage() !== last || last.role !== 'user' || last.forgotten) return;
        ui.triggerCompanionReply?.(last.text || '', false, Boolean(last.image));
      }
    });
  }
}

// ---- Bootstrap: never paint the default companion before the real state is in ----
let bootSettled = false;
function finishBoot() {
  if (bootSettled) return;
  bootSettled = true;
  const cover = document.getElementById('bootCover');
  if (!cover) return;
  cover.classList.add('done');
  setTimeout(() => cover.remove(), 460);
}
// Fail-safe: if storage hangs or a module throws, still let the user in
setTimeout(finishBoot, 9000);

// ---- Init Async ----
(async () => {
  let stateLoaded = false;
  let savedSnapshot = null;
  try {
    savedSnapshot = await StorageAdapter.get(STORE_KEY);
    if (savedSnapshot) {
      const needsV2Write = Boolean(savedSnapshot.__needsV2Write);
      const hadPrevVersion = savedSnapshot?.settings?._v || 0;
      runtime.state = normalizeState(savedSnapshot);
      stateLoaded = true;
      if (hadPrevVersion < STATE_VERSION || needsV2Write) scheduleSave();
    }
  } catch (err) {
    // v1.4.2 R-09：存档里有 null 角色、类型错乱等都会让 normalizeState 抛错。
    // 原来这里静默吞掉，UI 用默认库跑起来，之后任意一次保存都会把真存档覆盖成「林澈」。
    // 现在：先把原始 payload 单独存一份，再进入只读降级，本次会话不写回。
    runtime.storageDegraded = true;
    if (savedSnapshot) {
      try {
        await saveCorruptBackup(savedSnapshot);
      } catch {}
    } else if (err?.corruptPayload) {
      try {
        await saveCorruptBackup(err.corruptPayload);
      } catch {}
    }
    window.__roomiCorruptNotice = true;
    console.warn('[roomi] 存档读取失败，已进入只读降级', err);
  }
  if (!runtime.storageDegraded) mergePendingMemoryOnStartup();
  // UI modules are initialised only after the persisted state is available, otherwise the
  // first frame renders the hard-coded default character (林澈) and then swaps.
  initChatUI();
  initWidgetBoard();
  initSettingsUI();
  initModelScopeMarketModal();
  syncViewportHeight();
  ui.applyTheme?.(runtime.state.settings.theme);
  applyTypographyAndWallpaperVars();
  initV1Features({
    renderHeader: () => ui.renderHeader?.(),
    renderChat: () => ui.renderChat?.(),
    scrollChatBottom: (...a) => ui.scrollChatBottom?.(...a),
    setTyping: (...a) => ui.setTyping?.(...a),
    setBusySendBtn: (...a) => ui.setBusySendBtn?.(...a),
    jumpToMessageById: id => { switchPage(0); ui.jumpToMessage?.(id); },
    switchToChatWithPrompt: p => { switchPage(0); ui.handleSend?.(p); }
  });
  // GC must never run on a fallback/default state: it would treat every stored photo as orphaned.
  if (stateLoaded) {
    setTimeout(async () => {
      const stateRef = runtime.state;
      const startLibEpoch = runtime.libraryEpoch || 0;
      const committed = await flushSaveNow();
      if (committed && runtime.state === stateRef && (runtime.libraryEpoch || 0) === startLibEpoch) {
        void gcUnusedMedia(stateRef, { trustedCommitted: true });
      }
    }, 8000);
  }
  ui.renderHeader?.();
  ui.syncChatModeQuickBtn?.();
  ui.renderChat?.();
  ui.renderWidgets?.();
  ui.refreshCompanionHome?.();
  if (window.__roomiCorruptNotice) {
    showWarn('本地存档读取失败，原始数据已另存为 roomi_corrupt_backup_*。本次为只读模式，不会覆盖存档，建议到设置里导入最近的备份');
  }
  void resumePendingImageTasks();
  // v1.4.2 R-04：重启后按 settings.contextReminders 重建系统通知，
  // 否则旧提醒的 ID 只活在内存里，新提醒会重复占用同一槽把它取消掉。
  import('./reminders.js').then(m => m.restoreScheduledReminders?.()).catch(() => {});
  finishBoot();
  // Follow up once after webfonts settle so the boot lands on the newest message
  if (document.fonts?.ready) {
    document.fonts.ready.then(() => ui.scrollChatBottom?.()).catch(() => {});
  }

  if (runtime.state.settings.privacyLock && runtime.state.settings.privacyPin) {
    openPinLock('unlock');
  } else {
    setTimeout(() => {
      checkInterruptedReply();
      maybeTriggerProactiveGreeting();
    }, 700);
  }

  // Android hardware/gesture back button handling via @capacitor/app
  const capApp = window.Capacitor?.Plugins?.App;
  if (capApp?.addListener) {
    capApp.addListener('appStateChange', ({ isActive }) => {
      if (!isActive) {
        lastHiddenAt = Date.now();
        // Only flush the (small) state here. Auto backup is deliberately NOT started while
        // going to background: the OS may freeze the WebView mid-zip and leave a half file.
        void flushSaveNow();
        flushActiveCharToList();
        if (suspendAmbientAudio()) ambientWasSuspended = true;
      } else {
        if (ambientWasSuspended) {
          ambientWasSuspended = false;
          if (!checkAmbientSleepTimer()) resumeAmbientAudio();
        }
        handleForegroundResume();
      }
    });
    let lastBackTime = 0;
    capApp.addListener('backButton', () => {
      if (closeActiveDialog()) {
        return;
      }
      if (isPrivacyLocked()) {
        capApp.exitApp();
        return;
      }
      if (privacyLockOverlay.classList.contains('show')) {
        hidePinLayer();
        return;
      }
      const msgPopoverBackdrop = document.getElementById('msgPopoverBackdrop');
      if (msgPopoverBackdrop?.classList.contains('show')) {
        if (ui.closeMsgPopover) ui.closeMsgPopover();
        else msgPopoverBackdrop.classList.remove('show');
        return;
      }
      const msPreview = document.getElementById('msMarketImgPreview');
      if (msPreview?.classList.contains('show')) {
        msPreview.classList.remove('show');
        const msPreviewSrc = document.getElementById('msMarketImgPreviewSrc');
        if (msPreviewSrc) msPreviewSrc.removeAttribute('src');
        return;
      }
      if (ui.closeMarkdownEditor?.()) return;
      if (ui.closeCompanionHome?.()) return;
      for (const mid of ['msMarketModal', 'ambientModal', 'milestonesModal', 'branchModal', 'groupCreateModal']) {
        const el = document.getElementById(mid);
        if (el?.classList.contains('show')) {
          if (mid === 'msMarketModal') {
            document.getElementById('closeMsMarketBtn')?.click();
          } else {
            el.classList.remove('show');
          }
          return;
        }
      }
      const charQuickMenu = document.getElementById('charQuickMenu');
      if (charQuickMenu?.classList.contains('show')) {
        charQuickMenu.classList.remove('show');
        document.getElementById('companionSwitcherBtn')?.setAttribute('aria-expanded', 'false');
        return;
      }
      if (ui.closeWidgetMenus?.(true)) return;
      const attachMenu = document.getElementById('attachMenu');
      if (attachMenu?.classList.contains('show')) {
        // Must go through the ui hook: it also resets the internal attachOpen flag, otherwise the
        // next tap on the paperclip only closes (what looks like) nothing.
        if (ui.closeAttachMenu) ui.closeAttachMenu();
        else {
          attachMenu.classList.remove('show');
          document.getElementById('attachBtn')?.setAttribute('aria-expanded', 'false');
        }
        return;
      }
      const stickerDrawer = document.getElementById('stickerDrawer');
      if (stickerDrawer?.classList.contains('show')) {
        ui.closeStickerDrawer?.();
        return;
      }
      if (ui.isSelectMode?.()) {
        ui.exitSelectMode?.();
        return;
      }
      const imgLightbox = document.getElementById('imgLightbox');
      if (imgLightbox?.classList.contains('show')) {
        if (ui.closeLightbox) ui.closeLightbox();
        else imgLightbox.classList.remove('show');
        return;
      }
      const archiveModal = document.getElementById('archiveModal');
      if (archiveModal?.classList.contains('show')) {
        archiveModal.classList.remove('show');
        return;
      }
      const codeModal = document.getElementById('codeModal');
      if (codeModal?.classList.contains('show')) {
        codeModal.classList.remove('show');
        return;
      }
      const settingsModal = document.getElementById('settingsModal');
      if (settingsModal?.classList.contains('show')) {
        if (ui.closeSettingsModal) {
          ui.closeSettingsModal();
        } else {
          if (settingsModal.contains(document.activeElement)) document.activeElement?.blur?.();
          settingsModal.classList.remove('show');
          resetAppShellScroll();
        }
        return;
      }
      if (runtime.currentPage === 1) {
        switchPage(0);
        return;
      }
      const now = Date.now();
      if (now - lastBackTime < 1800) {
        capApp.exitApp();
      } else {
        lastBackTime = now;
        showWarn('再按一次返回退出 Roomi', true, null, 1800);
      }
    });
  }
})();
