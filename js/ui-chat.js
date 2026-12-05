import { bindMediaSrcToImg, bindMediaBgToEl, saveMediaFromDataUrl, isMediaRef, readMediaAsDataUrl, registerTransientMediaCollector, collectReferencedMediaIds, extractMediaId, deleteMediaById } from './media-store.js';
import { readLocalDocumentFile } from './file-reader.js';
import { hapticLight, hapticMedium } from './haptics.js';
import { isTtsReady, synthesizeSpeech, createVoiceBar, playVoice, stopVoice, getPlayingRef, estimateSpeechSeconds } from './tts.js';
import { scheduleCuration } from './curator.js';
import { describeUserImage } from './utility-llm.js';
import { maybeScheduleContextReminder } from './reminders.js';
import { getActiveGroup } from './group-chat.js';
import { scheduleAutoBackup } from './backup.js';
import { checkAutoMilestones } from './milestones.js';
import { showConfirm } from './ui-dialog.js';
import {
  resolveEmotionAvatar,
  openMsgContextPopover,
  forkBranchAtMessage,
  syncActiveBranchMessages,
  renderBranchBar,
  renderGroupBar,
  renderGroupChatMessages,
  handleGroupSend,
  appendGroupsToQuickMenu
} from './ui-v1.js';
import {
  runtime,
  getActiveCharacter,
  getEffectiveChatConfig,
  flushActiveCharToList,
  setActiveMessages,
  markStateDirty,
  scheduleSave,
  flushSaveNow,
  showWarn,
  isModelMarkedNonVision,
  bumpMsgArrayRev
} from './state.js';
import {
  SEND_SVG,
  STOP_SVG,
  BUILTIN_STICKERS,
  buildStickerSvg
} from './presets.js';
import {
  sleep,
  escapeHtml,
  copyText,
  formatShortDateTime,
  formatChatDividerTime,
  shouldShowTimeDivider,
  compressImageFile,
  compressImageSrcToJpeg
} from './utils.js';
import { stripStageDirections, resolveRoleMacros, commitCompiledBoardContext } from './prompt.js';
import { parseAssistantOutput, stripToolTags } from './tools.js';
import { callLiveLLMWithRetry, callDemoEngine } from './llm.js';
import {
  isImageGenReady,
  getEffectiveImageSize,
  aspectRatioFromSize,
  findLastChatImage,
  enqueueImageTask,
  retryPendingImageTask,
  discardPendingImageTask,
  hasMessageInOtherBranch,
  fitEditSize,
  bindImageGenHooks
} from './image-gen.js';
import { ui, registerUI } from './ui-bridge.js';

export function initChatUI() {
  const chatScroll = document.getElementById('chatScroll');
  const chatInput = document.getElementById('chatInput');
  const sendBtn = document.getElementById('sendBtn');
  const widgetCount = document.getElementById('widgetCount');
  const boardDot = document.getElementById('boardDot');
  const floatingBanner = document.getElementById('floatingBanner');
  const floatingBannerText = document.getElementById('floatingBannerText');
  const modeBadge = document.getElementById('modeBadge');
  const companionNameDisplay = document.getElementById('companionNameDisplay');
  const avatarText = document.getElementById('avatarText');
  const affectionDisplay = document.getElementById('affectionDisplay');
  const moodDisplay = document.getElementById('moodDisplay');

  const typingRow = document.createElement('div');
  typingRow.className = 'typing-row';
  typingRow.innerHTML = `<span id="typingLabel">对方正在输入</span><span class="dots"><span></span><span></span><span></span></span>`;

  // v1.3.3 P0-1：renderGroupChatMessages() 会 chatScroll.innerHTML = '' 整体清场，
  // typingRow 跟着脱离父节点，而且不会重新挂载。之后任何 insertBefore(x, typingRow)
  // 都会抛 NotFoundError（"node before which the new node is to be inserted is not a child"），
  // 整条回复链路就此断掉，用户看到的是消息发出去但没有任何反应。
  // 所有「插到输入提示前面」的地方统一走这个 helper：能插前面就插，否则退化成末尾追加。
  function insertIntoChatScroll(el) {
    if (typingRow.parentNode === chatScroll) chatScroll.insertBefore(el, typingRow);
    else chatScroll.appendChild(el);
  }

  const charQuickMenu = document.getElementById('charQuickMenu');
  const companionSwitcherBtn = document.getElementById('companionSwitcherBtn');

  function applyAvatarToEl(el, name, avatarImage, avatarColor = '') {
    if (!el) return;
    el.innerHTML = '';
    if (avatarImage) {
      el.classList.add('has-img');
      el.style.background = '';
      const img = document.createElement('img');
      bindMediaSrcToImg(img, avatarImage);
      img.alt = name || '头像';
      el.appendChild(img);
    } else {
      el.classList.remove('has-img');
      el.style.background = avatarColor || '';
      el.textContent = (name || '林').slice(-1);
    }
  }

  function renderQuickCharMenu() {
    if (!charQuickMenu) return;
    const chars = Array.isArray(runtime.state.characters) ? runtime.state.characters : [];
    charQuickMenu.innerHTML = '';
    chars.forEach(c => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'char-quick-item' + (c.id === runtime.state.activeCharId ? ' active' : '');
      const left = document.createElement('span');
      left.className = 'char-quick-left';
      const dot = document.createElement('span');
      dot.className = 'char-pill-dot';
      applyAvatarToEl(dot, c.name, c.avatarImage, c.avatarColor);
      const nameSpan = document.createElement('span');
      nameSpan.textContent = c.name || '未命名';
      left.appendChild(dot);
      left.appendChild(nameSpan);
      const mark = document.createElement('span');
      mark.textContent = c.id === runtime.state.activeCharId ? '✓' : '';
      mark.style.fontSize = '12px';
      btn.appendChild(left);
      btn.appendChild(mark);
      btn.onclick = () => {
        charQuickMenu.classList.remove('show');
        ui.switchCharacter?.(c.id);
      };
      charQuickMenu.appendChild(btn);
    });
    appendGroupsToQuickMenu(charQuickMenu);
    const div = document.createElement('div');
    div.className = 'char-quick-divider';
    charQuickMenu.appendChild(div);
    const manageBtn = document.createElement('button');
    manageBtn.type = 'button';
    manageBtn.className = 'char-quick-item';
    manageBtn.innerHTML = `<span style="color:var(--blue);font-weight:500;">+ 新建 / 管理伴侣角色</span>`;
    manageBtn.onclick = () => {
      charQuickMenu.classList.remove('show');
      ui.openSettingsTo?.('companion', false);
      ui.setCompanionSubView?.('create');
    };
    charQuickMenu.appendChild(manageBtn);
  }

  let lastAvatarTapTime = 0;
  let lastPatSentAt = 0;
  let avatarOpenTimer = 0;
  avatarText.addEventListener('click', e => {
    if (runtime.state.activeGroupId) return;
    e.stopPropagation();
    clearTimeout(avatarOpenTimer);
    const now = Date.now();
    if (now - lastAvatarTapTime < 340) {
      e.stopPropagation();
      e.preventDefault();
      lastAvatarTapTime = 0;
      charQuickMenu.classList.remove('show');
      avatarText.classList.remove('nudged');
      void avatarText.offsetWidth;
      avatarText.classList.add('nudged');
      if (runtime.isBusy || now - lastPatSentAt < 2500) return;
      lastPatSentAt = now;
      const name = runtime.state.settings.name || '伴侣';
      appendChatMessage({ role: 'event', text: `你拍了拍「${name}」的小脑袋` });
      scheduleSave();
      triggerCompanionReply(`[系统互动：用户刚刚双击头像拍了拍你的小脑袋，用你当下最自然的口吻轻轻回应一下，别当客服。]`, true);
      return;
    }
    lastAvatarTapTime = now;
    const charId = runtime.state.activeCharId;
    avatarOpenTimer = setTimeout(() => {
      if (runtime.state.activeCharId === charId && !runtime.state.activeGroupId) ui.openCompanionHome?.();
    }, 340);
  });
  companionNameDisplay.addEventListener('click', e => {
    if (runtime.state.activeGroupId) return;
    e.stopPropagation();
    ui.openCompanionHome?.();
  });

  companionSwitcherBtn.onclick = e => {
    e.stopPropagation();
    const willOpen = !charQuickMenu.classList.contains('show');
    if (willOpen) renderQuickCharMenu();
    charQuickMenu.classList.toggle('show', willOpen);
    if (willOpen) requestAnimationFrame(() => charQuickMenu.querySelector('.char-quick-item.active')?.scrollIntoView({ inline: 'center', block: 'nearest' }));
  };
  document.addEventListener('click', e => {
    if (charQuickMenu.classList.contains('show') && !charQuickMenu.contains(e.target) && !companionSwitcherBtn.contains(e.target)) {
      charQuickMenu.classList.remove('show');
    }
  });

  function renderHeader() {
    const activeChar = getActiveCharacter();
    const name = runtime.state.settings.name || activeChar?.name || '林澈';
    const activeGrp = runtime.state.activeGroupId
      ? (runtime.state.groups || []).find(g => g && g.id === runtime.state.activeGroupId)
      : null;
    companionNameDisplay.textContent = activeGrp ? activeGrp.name : name;
    const effAvatar = resolveEmotionAvatar(activeChar) || runtime.state.settings.avatarImage || activeChar?.avatarImage;
    applyAvatarToEl(avatarText, name, effAvatar, activeChar?.avatarColor);
    chatInput.placeholder = activeGrp ? `在「${activeGrp.name}」群里发消息（可 @名字）…` : `给${name}发消息…`;
    const bTabEl = document.getElementById('boardTabLabel');
    if (bTabEl) bTabEl.textContent = `${name}的家`;
    const sBtn = document.getElementById('storyToggleBtn');
    if (sBtn) sBtn.classList.toggle('active', runtime.state.settings.chatMode === 'story');
    applyChatWallpaper(runtime.state.settings.wallpaper || activeChar?.wallpaper || '');
    affectionDisplay.textContent = `♥ ${runtime.state.affection}`;
    const sendingImg = (runtime.pendingImgCountByChar.get(runtime.state.activeCharId) || 0) > 0;
    moodDisplay.textContent = sendingImg ? '正在传照片…' : (runtime.state.mood === '正在传照片…' ? '在线等你' : runtime.state.mood);
    const effCfg = getEffectiveChatConfig();
    const isLive = Boolean(effCfg.apiKey);
    const quickBar = document.getElementById('quickBar');
    if (quickBar) quickBar.style.display = isLive ? 'none' : 'flex';
    if (isLive) {
      modeBadge.textContent = effCfg.model || '已连线 · 未选模型';
      modeBadge.classList.add('live');
      modeBadge.classList.remove('guide');
      modeBadge.title = '点击切换或配置模型';
    } else {
      modeBadge.textContent = '去填 Key · 演示中';
      modeBadge.classList.remove('live');
      modeBadge.classList.add('guide');
      modeBadge.title = '第一步：填入 API Key 解锁真 AI';
    }
    const guideBanner = document.getElementById('keyGuideBanner');
    if (guideBanner) {
      guideBanner.classList.toggle('show', !isLive && !runtime.keyGuideDismissedSession);
    }
    widgetCount.textContent = runtime.state.widgets.length ? String(runtime.state.widgets.length) : '';
    updateVisionBtnState();
  }

  const CHAT_PAGE_SIZE = 60;
  // "Sticky bottom": stay pinned to the newest message while async media / webfonts grow the list.
  let stickBottom = true;
  let stickTimers = [];
  function pinToBottomNow() {
    if (!stickBottom) return;
    chatScroll.scrollTop = chatScroll.scrollHeight;
  }
  function repinAfterLayoutChange() {
    if (!stickBottom) return;
    requestAnimationFrame(pinToBottomNow);
  }
  function applyChatWallpaper(wpUrl) {
    const layer = document.getElementById('chatBgLayer');
    const veil = document.getElementById('chatBgVeil');
    if (!layer || !veil) return;
    if (wpUrl) {
      bindMediaBgToEl(layer, wpUrl);
      layer.classList.add('show');
      veil.classList.add('show');
    } else {
      layer.style.backgroundImage = '';
      layer.classList.remove('show');
      veil.classList.remove('show');
    }
  }

  let currentLightboxSrc = '';
  let currentLightboxMsgId = '';
  let lightboxItems = [];
  let lightboxIndex = 0;
  let lightboxPanelMode = 'prompt';
  let lbScale = 1;
  let lbTx = 0;
  let lbTy = 0;

  function applyLightboxTransform(animated = false) {
    const imgEl = document.getElementById('imgLightboxSrc');
    if (!imgEl) return;
    imgEl.style.transition = animated ? 'transform 0.2s cubic-bezier(0.22, 1, 0.36, 1)' : 'none';
    imgEl.style.transform = `translate3d(${lbTx}px, ${lbTy}px, 0) scale(${lbScale})`;
  }

  function resetLightboxTransform(animated = false) {
    lbScale = 1;
    lbTx = 0;
    lbTy = 0;
    applyLightboxTransform(animated);
  }

  function renderLightboxAt(idx, animated = false) {
    if (!lightboxItems.length) return;
    lightboxIndex = Math.max(0, Math.min(lightboxItems.length - 1, idx));
    const item = lightboxItems[lightboxIndex];
    currentLightboxSrc = item.src;
    currentLightboxMsgId = item.msgId || '';
    const imgEl = document.getElementById('imgLightboxSrc');
    if (imgEl) bindMediaSrcToImg(imgEl, item.src);
    resetLightboxTransform(animated);
    const counter = document.getElementById('lightboxCounter');
    if (counter) {
      counter.textContent = lightboxItems.length > 1 ? `${lightboxIndex + 1} / ${lightboxItems.length}` : '1 / 1';
    }
    const prevBtn = document.getElementById('lightboxPrevBtn');
    const nextBtn = document.getElementById('lightboxNextBtn');
    if (prevBtn) prevBtn.classList.toggle('hidden', lightboxIndex <= 0);
    if (nextBtn) nextBtn.classList.toggle('hidden', lightboxIndex >= lightboxItems.length - 1);
    const jBtn = document.getElementById('lightboxJumpBtn');
    if (jBtn) jBtn.style.display = currentLightboxMsgId ? 'inline-flex' : 'none';
    // v1.3.1：只有从对话消息打开的大图才能删（有 msgId），头像预览之类不显示
    const delBtn = document.getElementById('lightboxDeleteBtn');
    if (delBtn) delBtn.style.display = currentLightboxMsgId ? 'inline-flex' : 'none';
    const promptPanel = document.getElementById('lightboxPromptPanel');
    const promptInput = document.getElementById('lightboxPromptInput');
    const promptBtn = document.getElementById('lightboxPromptBtn');
    const redrawBtn = document.getElementById('lightboxRedrawBtn');
    const editImgBtn = document.getElementById('lightboxEditImgBtn');
    lightboxPanelMode = 'prompt';
    if (promptPanel) promptPanel.classList.remove('show');
    if (promptInput) promptInput.value = item.imgPrompt || '';
    const hasPrompt = Boolean(item.imgPrompt);
    const imgReady = isImageGenReady();
    if (promptBtn) promptBtn.style.display = hasPrompt ? 'inline-flex' : 'none';
    if (redrawBtn) redrawBtn.style.display = (hasPrompt && imgReady) ? 'inline-flex' : 'none';
    if (editImgBtn) editImgBtn.style.display = (Boolean(item.src) && imgReady) ? 'inline-flex' : 'none';
  }

  function renderFormattedBubbleText(containerEl, rawText, allowStageItalic = false) {
    containerEl.textContent = '';
    const text = String(rawText || '');
    if (!text) return;
    const frag = document.createDocumentFragment();
    const tokenRe = allowStageItalic
      ? /(\*\*[^*\n]{1,120}\*\*|\*[^*\n]{1,220}\*)/g
      : /(\*\*[^*\n]{1,120}\*\*)/g;
    let lastIdx = 0;
    let match;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > lastIdx) {
        frag.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
      }
      const tok = match[0];
      if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
        const strong = document.createElement('strong');
        strong.className = 'bubble-bold';
        strong.textContent = tok.slice(2, -2);
        frag.appendChild(strong);
      } else if (allowStageItalic && tok.startsWith('*') && tok.endsWith('*') && tok.length > 2) {
        const em = document.createElement('em');
        em.className = 'bubble-stage';
        em.textContent = tok.slice(1, -1);
        frag.appendChild(em);
      } else {
        frag.appendChild(document.createTextNode(tok));
      }
      lastIdx = match.index + tok.length;
    }
    if (lastIdx < text.length) {
      frag.appendChild(document.createTextNode(text.slice(lastIdx)));
    }
    containerEl.appendChild(frag);
  }

  function fillImageBubble(bubble, imageUrl, text, msgId = '', sizeStr = '', meta = null) {
    bubble.className = 'bubble' + (text ? '' : ' img-only');
    // Reserve the final box before the media: ref resolves, otherwise every photo pushes the
    // list down and the "scroll to newest" lands in the wrong place.
    const frame = document.createElement('div');
    frame.className = 'bubble-img-frame';
    const ratio = aspectRatioFromSize(sizeStr || '');
    if (ratio) frame.style.aspectRatio = ratio;
    const img = document.createElement('img');
    img.className = 'bubble-img';
    img.alt = '图片';
    // Bind before the src: cached data URLs can decode synchronously and fire load immediately.
    img.onload = () => {
      frame.classList.add('loaded');
      repinAfterLayoutChange();
    };
    bindMediaSrcToImg(img, imageUrl);
    img.onclick = e => {
      e.stopPropagation();
      openLightboxWithImage(imageUrl, msgId);
    };
    frame.appendChild(img);
    // Small visible hint for the edit channel: the same info is in the lightbox prompt panel.
    if (meta?.imgIsEdit) {
      const badge = document.createElement('span');
      badge.className = 'img-mode-badge';
      badge.textContent = meta?.imgRoute === 'generations_fallback' ? '原图编辑 · 回退' : '原图编辑';
      frame.appendChild(badge);
    }
    bubble.appendChild(frame);
    if (text) {
      const span = document.createElement('div');
      span.className = 'bubble-text';
      renderFormattedBubbleText(span, resolveRoleMacros(text), runtime.state.settings.chatMode === 'story');
      bubble.appendChild(span);
    }
  }

  function openLightboxWithImage(imageUrl, msgId = '') {
    const imgs = [];
    for (const m of (runtime.state.messages || [])) {
      if (m && m.image && !m.imgPending) {
        imgs.push({
          src: m.image,
          msgId: m.id || '',
          imgPrompt: m.imgPrompt || '',
          imgSize: m.imgSize || '',
          imgSubject: m.imgSubject || 'auto',
          imgModel: m.imgModel || '',
          imgIsEdit: Boolean(m.imgIsEdit),
          imgRoute: m.imgRoute || '',
          imgTriggerWord: m.imgTriggerWord || ''
        });
      }
    }
    let idx = msgId ? imgs.findIndex(it => it.msgId === msgId) : -1;
    if (idx < 0) idx = imgs.findIndex(it => it.src === imageUrl);
    if (idx < 0) {
      lightboxItems = [{ src: imageUrl, msgId: msgId || '', imgPrompt: '', imgSize: '', imgSubject: 'auto', imgModel: '', imgIsEdit: false, imgRoute: '', imgTriggerWord: '' }];
      idx = 0;
    } else {
      lightboxItems = imgs;
    }
    renderLightboxAt(idx, false);
    document.getElementById('imgLightbox').classList.add('show');
  }

  function jumpToMessage(msgId, fallbackIdx = -1) {
    let idx = msgId ? runtime.state.messages.findIndex(item => item && item.id === msgId) : -1;
    if (idx < 0) idx = fallbackIdx;
    if (idx < 0 || idx >= runtime.state.messages.length) return;
    ui.switchPage?.(0);
    if (idx < runtime.visibleChatStart) {
      runtime.visibleChatStart = Math.max(0, idx - 12);
      renderChat(true);
    }
    requestAnimationFrame(() => {
      const targetMsg = runtime.state.messages[idx];
      const row = targetMsg?.id ? chatScroll.querySelector(`[data-msg-id="${targetMsg.id}"]`) : null;
      if (row) {
        row.scrollIntoView({ behavior: 'smooth', block: 'center' });
        row.classList.add('jump-flash');
        setTimeout(() => row.classList.remove('jump-flash'), 1600);
      }
    });
  }

  function clearCharWindowAnchor(charId = runtime.state.activeCharId) {
    if (!(runtime.windowAnchorByChar instanceof Map)) return;
    const prefix = `${charId || ''}@`;
    for (const k of [...runtime.windowAnchorByChar.keys()]) {
      if (k.startsWith(prefix)) runtime.windowAnchorByChar.delete(k);
    }
  }

  function stopMessageVoice(m) {
    const ref = String(m?.voiceUrl || '');
    if (ref && getPlayingRef() === ref) stopVoice();
  }

  function stopRemovedMessagesVoice(messages) {
    for (const msg of messages || []) stopMessageVoice(msg);
  }

  function discardRemovedPendingImages(charId, placeholderIds) {
    for (const placeholderId of placeholderIds || []) {
      if (!hasMessageInOtherBranch(charId, placeholderId)) {
        discardPendingImageTask(charId, placeholderId);
      }
    }
  }

  function invalidateMessageVoice(m, bubbleEl = null) {
    if (!m) return;
    stopMessageVoice(m);
    delete m.voiceUrl;
    delete m.voiceSeconds;
    bubbleEl?.querySelectorAll?.('.voice-bar').forEach(el => el.remove());
  }

  // A late upload may have just created a new media object. Collect that object only when
  // neither the old nor the current library references it; shared refs are never deleted here.
  async function cleanupUnreferencedNewMedia(ref, ownerStateRef) {
    const id = extractMediaId(ref);
    if (!id) return;
    const referenced = collectReferencedMediaIds(runtime.state);
    if (ownerStateRef && ownerStateRef !== runtime.state) {
      for (const refId of collectReferencedMediaIds(ownerStateRef)) referenced.add(refId);
    }
    if (referenced.has(id)) return;
    try { await deleteMediaById(id); } catch { /* the regular media GC can retry later */ }
  }

  async function regenerateFromMessage(msgObj) {
    if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再重说', false, null, 2800); return; }
    const msgs = runtime.state.messages;
    const idx = msgs.indexOf(msgObj);
    if (idx < 0) return;
    // Find latest user/event trigger before idx
    let triggerIdx = -1;
    for (let i = idx - 1; i >= 0; i--) {
      if (msgs[i]?.role === 'user' || msgs[i]?.role === 'event') {
        triggerIdx = i;
        break;
      }
    }
    if (triggerIdx < 0) {
      showWarn('开场白前面没有你的提问，直接发一句话试试吧', true, null, 2400);
      return;
    }
    // v1.5.0 P1-4：若后面还有新的用户轮次，重说会清除后续全部对话，必须二次确认
    const hasLaterUserTurn = msgs.slice(idx + 1).some(m => m && (m.role === 'user' || m.role === 'event'));
    if (hasLaterUserTurn) {
      const ok = await showConfirm({
        title: '重新生成这条回复',
        message: '重说这条回复将清除它后面的后续对话，确定继续吗？',
        confirmText: '继续重说',
        danger: true
      });
      if (!ok) return;
      if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再重说', false, null, 2800); return; }
      if (runtime.state.messages !== msgs) return;
      const curIdx = msgs.indexOf(msgObj);
      if (curIdx < 0) return;
      triggerIdx = -1;
      for (let i = curIdx - 1; i >= 0; i--) {
        if (msgs[i]?.role === 'user' || msgs[i]?.role === 'event') {
          triggerIdx = i;
          break;
        }
      }
      if (triggerIdx < 0) return;
    }
    const triggerMsg = msgs[triggerIdx];
    // 仅截取本轮截止到下一条 user / event 之间的助手气泡，且排除报错占位气泡
    let turnEndIdx = msgs.length;
    for (let i = triggerIdx + 1; i < msgs.length; i++) {
      if (msgs[i]?.role === 'user' || msgs[i]?.role === 'event') {
        turnEndIdx = i;
        break;
      }
    }
    const turnAsstMsgs = msgs.slice(triggerIdx + 1, turnEndIdx).filter(m => m && m.role === 'assistant' && m.text && !m.isError);
    const turnAsstTexts = turnAsstMsgs.map(m => m.text);
    const ownerMsg = turnAsstMsgs.find(m => Array.isArray(m.candidates) && m.candidates.length) || (msgObj?.isError ? null : msgObj);
    const mergedPrevText = turnAsstTexts.length > 1 ? turnAsstTexts.join(' ') : (ownerMsg?.text || '');
    let prevTexts;
    let prevBubbles;
    if (Array.isArray(ownerMsg?.candidates) && ownerMsg.candidates.length) {
      prevTexts = [...ownerMsg.candidates];
      prevBubbles = Array.isArray(ownerMsg.candidateBubbles) && ownerMsg.candidateBubbles.length === prevTexts.length
        ? ownerMsg.candidateBubbles.map(b => (Array.isArray(b) && b.length ? [...b] : [String(b || '')]))
        : prevTexts.map(t => [t]);
      const curCandIdx = Math.max(0, Math.min(prevTexts.length - 1, Number(ownerMsg.activeCandidateIdx) || 0));
      if (turnAsstTexts.length > 1) {
        prevBubbles[curCandIdx] = [...turnAsstTexts];
        prevTexts[curCandIdx] = mergedPrevText;
      }
    } else {
      prevTexts = mergedPrevText ? [mergedPrevText] : [];
      prevBubbles = turnAsstTexts.length ? [[...turnAsstTexts]] : [];
    }
    runtime.__pendingRegenCandidates = prevTexts.length
      ? { texts: prevTexts.slice(-4), bubbles: prevBubbles.slice(-4) }
      : null;
    const removedMsgs = msgs.slice(triggerIdx + 1);
    stopRemovedMessagesVoice(removedMsgs);
    msgs.splice(triggerIdx + 1);
    bumpMsgArrayRev(msgs);
    clearCharWindowAnchor(runtime.state.activeCharId);
    syncActiveBranchMessages();
    discardRemovedPendingImages(runtime.state.activeCharId, removedMsgs.filter(m => m?.imgPending && m.id).map(m => m.id));
    scheduleSave({ charId: runtime.state.activeCharId });
    renderChat(true);
    await triggerCompanionReply(triggerMsg.text || '', triggerMsg.role === 'event', Boolean(triggerMsg.image));
  }

  let selectMode = false;
  const selectedMsgIds = new Set();
  const multiSelectBar = document.getElementById('multiSelectBar');
  const multiSelectCountEl = document.getElementById('multiSelectCount');
  const composerBar = document.getElementById('composerBar');

  function updateMultiSelectBarUI() {
    if (multiSelectCountEl) multiSelectCountEl.textContent = `已选 ${selectedMsgIds.size} 条`;
    if (multiSelectBar) multiSelectBar.classList.toggle('show', selectMode);
    if (composerBar) composerBar.style.display = selectMode ? 'none' : 'flex';
    chatScroll.classList.toggle('select-mode', selectMode);
  }

  function enterSelectMode(initialId = '') {
    selectMode = true;
    selectedMsgIds.clear();
    if (initialId) selectedMsgIds.add(initialId);
    chatScroll.querySelectorAll('.msg-row[data-msg-id]').forEach(r => {
      const hit = selectedMsgIds.has(r.dataset.msgId);
      r.classList.toggle('is-selected', hit);
      const chk = r.querySelector('.msg-select-chk');
      if (chk) chk.textContent = hit ? '✓' : '';
    });
    updateMultiSelectBarUI();
  }

  function exitSelectMode() {
    selectMode = false;
    selectedMsgIds.clear();
    chatScroll.querySelectorAll('.msg-row.is-selected').forEach(r => {
      r.classList.remove('is-selected');
      const chk = r.querySelector('.msg-select-chk');
      if (chk) chk.textContent = '';
    });
    updateMultiSelectBarUI();
  }

  const cancelMultiSelectBtn = document.getElementById('cancelMultiSelectBtn');
  if (cancelMultiSelectBtn) cancelMultiSelectBtn.onclick = exitSelectMode;
  const deleteMultiSelectBtn = document.getElementById('deleteMultiSelectBtn');
  if (deleteMultiSelectBtn) {
    deleteMultiSelectBtn.onclick = async () => {
      if (!selectedMsgIds.size) return;
      const ok = await showConfirm({
        title: '批量删除消息',
        message: `确定删除选中的 ${selectedMsgIds.size} 条消息吗？`,
        confirmText: '删除',
        danger: true
      });
      if (!ok) return;
      if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再删除', false, null, 2800); return; }
      if (!selectedMsgIds.size) return;
      const removedPendingIds = [];
      const removedMsgs = [];
      const nextMsgs = [];
      runtime.state.messages.forEach(msg => {
        if (msg && selectedMsgIds.has(msg.id)) {
          removedMsgs.push(msg);
          if (msg.imgPending && msg.id) removedPendingIds.push(msg.id);
        } else {
          nextMsgs.push(msg);
        }
      });
      stopRemovedMessagesVoice(removedMsgs);
      setActiveMessages(nextMsgs);
      bumpMsgArrayRev(nextMsgs);
      const curCharId = runtime.state.activeCharId;
      discardRemovedPendingImages(curCharId, removedPendingIds);
      clearCharWindowAnchor(curCharId);
      exitSelectMode();
      scheduleSave();
      renderChat(true);
    };
  }

  function isMessageFavorited(m) {
    if (!m || !Array.isArray(runtime.state.favorites)) return false;
    return runtime.state.favorites.some(f => (m.id && f.msgId === m.id) || (f.text && f.text === m.text && f.savedAt && Math.abs((f.msgCreatedAt || 0) - (m.createdAt || 0)) < 1000));
  }

  function toggleFavoriteMessage(m) {
    if (!m) return false;
    if (!Array.isArray(runtime.state.favorites)) runtime.state.favorites = [];
    const text = m.stickerLabel ? `[表情：${m.stickerLabel}]` : String(m.text || (m.image ? '[照片]' : '')).trim();
    if (!text) return false;
    const existIdx = runtime.state.favorites.findIndex(f => (m.id && f.msgId === m.id) || (f.text === text && Math.abs((f.msgCreatedAt || 0) - (m.createdAt || 0)) < 1000));
    if (existIdx >= 0) {
      runtime.state.favorites.splice(existIdx, 1);
      scheduleSave();
      return false;
    }
    runtime.state.favorites.unshift({
      id: 'fav_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
      msgId: m.id || '',
      who: m.role === 'user' ? '我' : (runtime.state.settings.name || 'TA'),
      text,
      msgCreatedAt: m.createdAt || Date.now(),
      savedAt: Date.now()
    });
    scheduleSave();
    return true;
  }

  // v1.4.0 用户图注：后台生成 25~40 字客观描述，写回消息供历史注入（仅限近 4 轮内落盘，防长窗中途改写旧消息打穿 KV Cache）
  async function generateUserImgCaption(msg) {
    if (!msg || !msg.image || msg.userImgCaption) return;
    const targetCharId = runtime.state.activeCharId;
    try {
      const cap = await describeUserImage(msg.image);
      if (!cap) return;
      const char = (runtime.state.characters || []).find(c => c && c.id === targetCharId);
      const list = targetCharId === runtime.state.activeCharId ? runtime.state.messages : char?.messages;
      if (!Array.isArray(list)) return;
      const pos = list.indexOf(msg);
      if (pos < 0 || list.length - pos > 8) return;
      msg.userImgCaption = cap;
      scheduleSave({ charId: targetCharId });
    } catch {}
  }

  // ---- v1.3.0：消息操作统一收口到「长按 / 右键」浮层 ----
  // 短按气泡不再展开行内操作行（actions 元素及其展开/收起逻辑已整体删除），
  // 只有多选态下短按等价于点勾选框；其余能力全部由长按菜单（触屏 420ms）与桌面右键菜单提供。
  function startInlineEdit(bubble, m) {
    if (!bubble || !m) return;
    if (runtime.isBusy || bubble.dataset.editing === '1') return;
    if (m.stickerId || m.stickerImg) return; // 表情消息不参与编辑
    bubble.dataset.editing = '1';
    const origText = m.text || '';
    const wrap = document.createElement('div');
    wrap.className = 'bubble-edit-wrap';
    wrap.onclick = ev => ev.stopPropagation();
    const ta = document.createElement('textarea');
    ta.className = 'bubble-edit-ta';
    ta.value = origText;
    const btns = document.createElement('div');
    btns.className = 'bubble-edit-btns';
    const cancelB = document.createElement('button');
    cancelB.type = 'button';
    cancelB.className = 'msg-act-btn';
    cancelB.textContent = '取消';
    const saveB = document.createElement('button');
    saveB.type = 'button';
    saveB.className = 'msg-act-btn';
    saveB.style.color = 'var(--blue)';
    saveB.style.borderColor = 'var(--blue-border)';
    saveB.textContent = '保存';
    const restoreView = () => {
      delete bubble.dataset.editing;
      bubble.innerHTML = '';
      if (m.replyTo) {
        const q = document.createElement('div');
        q.className = 'bubble-quote';
        q.textContent = `↩ ${m.replyTo.who}：${m.replyTo.preview}`;
        q.onclick = ev => { ev.stopPropagation(); if (m.replyTo.id) jumpToMessage(m.replyTo.id); };
        bubble.appendChild(q);
      }
      if (m.image) {
        fillImageBubble(bubble, m.image, m.text, m.id, m.imgSize || '', m);
      } else {
        bubble.className = 'bubble';
        const isAi = m.role === 'assistant';
        const sp = document.createElement('div');
        sp.className = 'bubble-text';
        renderFormattedBubbleText(sp, isAi ? resolveRoleMacros(m.text || '') : (m.text || ''), isAi && runtime.state.settings.chatMode === 'story');
        bubble.appendChild(sp);
        // v1.5.0 P1-4：编辑保存或取消后，同步重建语音条与文件卡片，防止组件消失
        const voiceBar = createVoiceBar(m, {
          onDuration: d => { m.voiceSeconds = d; scheduleSave(); }
        });
        if (voiceBar) bubble.appendChild(voiceBar);
      }
      if (m.fileAttachment && m.fileAttachment.name) {
        const fCard = document.createElement('div');
        fCard.className = 'msg-file-card';
        fCard.textContent = `${m.fileAttachment.name}（约 ${m.fileAttachment.charCount || 0} 字）`;
        bubble.appendChild(fCard);
      }
    };
    cancelB.onclick = restoreView;
    saveB.onclick = () => {
      // B07: 预先打开行内编辑器时，若回复已进入忙碌态，禁止保存以免本地历史与在途请求上下文分裂
      if (runtime.isBusy) {
        showWarn('TA 还在回复，等这条说完再保存编辑', false, null, 2200);
        return;
      }
      const nextVal = ta.value.trim();
      if (!nextVal && !m.image) {
        showWarn('纯文字消息不能改成空的，想去掉可以直接点删除哦', true, null, 2200);
        return;
      }
      const prevText = m.text;
      m.text = nextVal;
      if (nextVal !== prevText) {
        m._textVersion = (m._textVersion || 0) + 1;
        bumpMsgArrayRev(runtime.state.messages);
      }
      // v1.5.0 P1-4：正文变更后旧语音条作废，避免播放错词旧音频
      if (nextVal !== prevText) invalidateMessageVoice(m, bubble);
      // v1.3.3 D-3：带候选的消息要同步写回当前候选槽，
      // 否则切一次候选取回的是旧文本，手动编辑等于白改。
      if (Array.isArray(m.candidates) && Number.isInteger(m.activeCandidateIdx)
          && m.candidates[m.activeCandidateIdx] !== undefined) {
        if (Array.isArray(m.candidateBubbles?.[m.activeCandidateIdx])) {
          m.candidateBubbles[m.activeCandidateIdx][0] = nextVal;
          m.candidates[m.activeCandidateIdx] = m.candidateBubbles[m.activeCandidateIdx].join(' ');
        } else {
          m.candidates[m.activeCandidateIdx] = nextVal;
        }
      } else if (m.turnGroupId) {
        const groupMsgs = runtime.state.messages.filter(x => x && x.turnGroupId === m.turnGroupId && x.role === 'assistant' && x.text);
        const owner = groupMsgs.find(x => Array.isArray(x.candidates) && Number.isInteger(x.activeCandidateIdx));
        const offsetInTurn = groupMsgs.indexOf(m);
        if (owner && offsetInTurn >= 0 && Array.isArray(owner.candidateBubbles?.[owner.activeCandidateIdx])) {
          owner.candidateBubbles[owner.activeCandidateIdx][offsetInTurn] = nextVal;
          owner.candidates[owner.activeCandidateIdx] = owner.candidateBubbles[owner.activeCandidateIdx].join(' ');
        }
      }
      scheduleSave({ charId: runtime.state.activeCharId });
      restoreView();
    };
    btns.appendChild(cancelB);
    btns.appendChild(saveB);
    wrap.appendChild(ta);
    wrap.appendChild(btns);
    bubble.className = 'bubble';
    bubble.innerHTML = '';
    bubble.appendChild(wrap);
    ta.focus();
  }

  // 「删到底」：删掉本条与它之后的全部消息（只有非最后一条才出现在菜单里）
  async function deleteFromMessage(m) {
    if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再删除', false, null, 2800); return; }
    const pos = runtime.state.messages.indexOf(m);
    if (pos < 0) return;
    const count = runtime.state.messages.length - pos;
    const ok = await showConfirm({
      title: '清理后续对话',
      message: `确定把这一条和后面的共 ${count} 条消息全部删掉吗？`,
      confirmText: '删到底',
      danger: true
    });
    if (!ok) return;
    if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再删除', false, null, 2800); return; }
    const nextPos = runtime.state.messages.indexOf(m);
    if (nextPos < 0) return;
    const removedMsgs = runtime.state.messages.slice(nextPos);
    const removedPendingIds = removedMsgs.filter(x => x?.imgPending && x.id).map(x => x.id);
    stopRemovedMessagesVoice(removedMsgs);
    runtime.state.messages.splice(nextPos);
    bumpMsgArrayRev(runtime.state.messages);
    clearCharWindowAnchor(runtime.state.activeCharId);
    syncActiveBranchMessages();
    const curCharId = runtime.state.activeCharId;
    discardRemovedPendingImages(curCharId, removedPendingIds);
    scheduleSave();
    renderChat(true);
  }

  async function deleteSingleMessage(m) {
    if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再删除', false, null, 2800); return; }
    const stateRef = runtime.state;
    const messages = stateRef.messages;
    const confirmed = await showConfirm({ title: m.image ? '删除照片' : '删除消息', message: m.image ? '确定从聊天记录中删除这张照片吗？' : '确定删除这条消息吗？', confirmText: '删除', danger: true });
    if (!confirmed || runtime.isBusy || runtime.state !== stateRef || runtime.state.messages !== messages) return;
    const idx = runtime.state.messages.indexOf(m);
    if (idx < 0) return;
    stopMessageVoice(m);
    runtime.state.messages.splice(idx, 1);
    bumpMsgArrayRev(runtime.state.messages);
    clearCharWindowAnchor(runtime.state.activeCharId);
    syncActiveBranchMessages();
    if (m?.imgPending && m.id && !hasMessageInOtherBranch(runtime.state.activeCharId, m.id)) {
      discardPendingImageTask(runtime.state.activeCharId, m.id);
    }
    scheduleSave();
    renderChat(true);
    return true;
  }

  function attachMsgTap(row, bubble) {
    bubble.addEventListener('click', e => {
      if (!selectMode) return; // 日常短按：不展开操作行，也不做别的事
      if (e.target.closest?.('button[data-act]')) return;
      e.stopPropagation();
      row.querySelector('.msg-select-chk')?.click();
    });
  }

  // v1.4.0 语音条：按需合成一条 AI 消息的语音，成功后就地插入语音条
  const voiceBusyMsgIds = new Set();
  async function generateVoiceForMessage(msgItem, rowEl, opts = {}) {
    if (!msgItem || !msgItem.text || !isTtsReady()) return '';
    if (voiceBusyMsgIds.has(msgItem.id)) return '';
    const ownerStateRef = runtime.state;
    const ownerCharId = ownerStateRef.activeCharId;
    const ownerChar = getActiveCharacter();
    const ownerBranchId = ownerChar?.activeBranchId || 'main';
    const ownerLibEpoch = runtime.libraryEpoch || 0;
    const startText = msgItem.text;
    const startTextVer = msgItem._textVersion || 0;
    voiceBusyMsgIds.add(msgItem.id);
    if (opts.silent !== true) showWarn('正在生成语音…', true);
    try {
      const ref = await synthesizeSpeech(msgItem.text, { silent: opts.silent });
      if (!ref) return '';
      const destChar = (runtime.state.characters || []).find(c => c && c.id === ownerCharId);
      const curBranchId = destChar?.activeBranchId || 'main';
      const ownerBranch = Array.isArray(destChar?.branches)
        ? destChar.branches.find(b => b && b.id === ownerBranchId)
        : null;
      const branchMsgs = (runtime.state.activeCharId === ownerCharId && curBranchId === ownerBranchId)
        ? runtime.state.messages
        : (ownerBranch ? ownerBranch.messages : (ownerBranchId === 'main' ? destChar?.messages : null));
      const stillValid = (
        runtime.state === ownerStateRef &&
        (runtime.libraryEpoch || 0) === ownerLibEpoch &&
        curBranchId === ownerBranchId &&
        msgItem.text === startText &&
        (msgItem._textVersion || 0) === startTextVer &&
        Array.isArray(branchMsgs) &&
        branchMsgs.includes(msgItem)
      );
      if (!stillValid) {
        await cleanupUnreferencedNewMedia(ref, ownerStateRef);
        return '';
      }
      msgItem.voiceUrl = ref;
      msgItem.voiceSeconds = estimateSpeechSeconds(msgItem.text);
      scheduleSave({ charId: ownerCharId });
      const bubble = rowEl?.isConnected ? rowEl.querySelector?.('.bubble') : null;
      if (bubble && !bubble.querySelector('.voice-bar') && runtime.state.activeCharId === ownerCharId) {
        const bar = createVoiceBar(msgItem, {
          onDuration: d => { msgItem.voiceSeconds = d; scheduleSave({ charId: ownerCharId }); }
        });
        if (bar) bubble.appendChild(bar);
      }
      if (runtime.state.settings.ttsAutoPlay === true
          && runtime.state === ownerStateRef
          && runtime.state.activeCharId === ownerCharId
          && !runtime.state.activeGroupId) {
        playVoice(ref);
      }
      return ref;
    } finally {
      voiceBusyMsgIds.delete(msgItem.id);
    }
  }

  function createMsgRowElement(m) {
    if (m.role === 'event') {
      const row = document.createElement('div');
      row.className = 'msg-row event';
      row.innerHTML = `<div class="event-pill">⚡ ${escapeHtml(m.text)}</div>`;
      return row;
    }
    if (m.role === 'spawn') {
      const row = document.createElement('div');
      row.className = 'msg-row ai';
      const homeLabel = `${runtime.state.settings.name || '伴侣'}的家`;
      const tagLabel = m.updated ? `✨ ${homeLabel}已更新` : `✨ ${homeLabel}已上新`;
      row.innerHTML = `
        <div class="spawn-card" data-jump="${escapeHtml(m.widgetId)}">
          <div class="spawn-meta">
            <div class="spawn-tag">${escapeHtml(tagLabel)}</div>
            <div class="spawn-title">${escapeHtml(m.title)}</div>
          </div>
          <div class="spawn-go">去互动 →</div>
        </div>`;
      row.querySelector('.spawn-card').onclick = () => ui.switchPage?.(1, m.widgetId);
      return row;
    }

    const makeSelectCheck = () => {
      const chk = document.createElement('button');
      chk.type = 'button';
      chk.className = 'msg-select-chk';
      const hit = m.id && selectedMsgIds.has(m.id);
      chk.textContent = hit ? '✓' : '';
      chk.onclick = ev => {
        ev.stopPropagation();
        if (!m.id) return;
        const rowEl = chk.closest('.msg-row');
        if (selectedMsgIds.has(m.id)) {
          selectedMsgIds.delete(m.id);
          rowEl?.classList.remove('is-selected');
          chk.textContent = '';
        } else {
          selectedMsgIds.add(m.id);
          rowEl?.classList.add('is-selected');
          chk.textContent = '✓';
        }
        updateMultiSelectBarUI();
      };
      return chk;
    };

    const attachWeChatGestures = (targetRow, msgItem) => {
      let swStartX = 0, swStartY = 0, swActive = false, lpTimer = null;
      let lastTouchAt = 0;
      const openPopoverForMsg = () => {
        // v1.3.1 #7（issue #7）：图片消息不弹长按/右键菜单——编辑、重说等项对图片没有意义。
        // 点图看大图、右滑引用、多选点选全部不受影响；图片删除走多选模式（lightbox 无删除入口）。
        if (msgItem.image) return;
        const acts = [];
        if (msgItem.imgPending) {
          acts.push({ icon: 'checkSquare', label: '多选', onClick: () => enterSelectMode(msgItem.id) });
          const posPending = runtime.state.messages.indexOf(msgItem);
          if (posPending >= 0 && posPending < runtime.state.messages.length - 1) {
            acts.push({ icon: 'scissors', label: '删到底', danger: true, onClick: () => deleteFromMessage(msgItem) });
          }
          acts.push({ icon: 'trash', label: '删除', danger: true, onClick: () => deleteSingleMessage(msgItem) });
          const anchorPending = targetRow.querySelector('.img-retry-card, .img-skeleton') || targetRow;
          openMsgContextPopover(acts, anchorPending.getBoundingClientRect(), false);
          return;
        }
        if (msgItem.text) acts.push({ icon: 'copy', label: '复制', onClick: () => copyText(msgItem.text) });
        if (!msgItem.stickerId && !msgItem.stickerImg) {
          acts.push({
            icon: 'edit', label: '编辑',
            onClick: () => startInlineEdit(targetRow.querySelector('.bubble'), msgItem)
          });
        }
        acts.push({ icon: 'quote', label: '引用', onClick: () => setPendingQuote(msgItem) });
        if (msgItem.text || msgItem.stickerLabel) {
          acts.push({
            icon: isMessageFavorited(msgItem) ? 'starFilled' : 'star',
            label: isMessageFavorited(msgItem) ? '取消收藏' : '收藏',
            onClick: () => { toggleFavoriteMessage(msgItem); }
          });
        }
        if (msgItem.role === 'assistant') acts.push({ icon: 'refresh', label: '重说', onClick: () => regenerateFromMessage(msgItem) });
        // v1.4.0 语音条：TTS 开启时才出现在菜单里，未生成的给「听 TA 说」，已生成的给「重播」
        if (msgItem.role === 'assistant' && msgItem.text && !msgItem.stickerId && !msgItem.stickerImg && !msgItem.isError && isTtsReady()) {
          if (msgItem.voiceUrl) {
            acts.push({ icon: 'volume', label: '重播语音', onClick: () => playVoice(msgItem.voiceUrl) });
          } else {
            acts.push({ icon: 'volume', label: '听 TA 说', onClick: () => generateVoiceForMessage(msgItem, targetRow) });
          }
        }
        if (!runtime.isBusy) acts.push({ icon: 'branch', label: '从此分支', onClick: () => forkBranchAtMessage(msgItem.id) });
        acts.push({ icon: 'checkSquare', label: '多选', onClick: () => enterSelectMode(msgItem.id) });
        const posNow = runtime.state.messages.indexOf(msgItem);
        if (posNow >= 0 && posNow < runtime.state.messages.length - 1) {
          acts.push({ icon: 'scissors', label: '删到底', danger: true, onClick: () => deleteFromMessage(msgItem) });
        }
        acts.push({
          icon: 'trash', label: '删除', danger: true,
          onClick: () => { deleteSingleMessage(msgItem); }
        });
        // v1.3.2：菜单紧贴气泡弹出——必须取 .bubble 的 rect（整行是满宽的），
        // 自己的消息右对齐、AI 消息左对齐，由 openMsgContextPopover 计算并 clamp。
        const anchorEl = targetRow.querySelector('.bubble') || targetRow;
        openMsgContextPopover(acts, anchorEl.getBoundingClientRect(), msgItem.role === 'user');
      };
      // 桌面端右键补同一入口（去掉短按操作行后 PC 端否则无处可点）；
      // 触屏长按在部分浏览器会在 ~500ms 补发 contextmenu，用最近一次 touchstart 挡掉，仍只认 420ms 长按。
      targetRow.addEventListener('contextmenu', ev => {
        // v1.3.1 #7：图片消息不接管右键——桌面端保留系统菜单（另存图片），安卓长按交给系统
        if (msgItem.image) return;
        ev.preventDefault();
        if (Date.now() - lastTouchAt < 900) return;
        openPopoverForMsg();
      });
      targetRow.addEventListener('touchstart', ev => {
        lastTouchAt = Date.now();
        if (ev.touches.length !== 1) return;
        swStartX = ev.touches[0].clientX;
        swStartY = ev.touches[0].clientY;
        swActive = false;
        clearTimeout(lpTimer);
        lpTimer = setTimeout(() => {
          if (msgItem.image) return; // 图片消息：不震也不弹菜单（长按交给系统/无操作，点按仍开大图）
          hapticMedium();
          openPopoverForMsg();
        }, 420);
      }, { passive: true });
      targetRow.addEventListener('touchmove', ev => {
        if (ev.touches.length !== 1) return;
        const dx = ev.touches[0].clientX - swStartX;
        const dy = Math.abs(ev.touches[0].clientY - swStartY);
        if (Math.abs(dx) > 10 || dy > 10) clearTimeout(lpTimer);
        if (dx > 16 && dy < 24) {
          swActive = true;
          const clamped = Math.min(64, Math.max(0, dx));
          targetRow.style.transform = `translateX(${clamped}px)`;
        }
      }, { passive: true });
      targetRow.addEventListener('touchend', ev => {
        clearTimeout(lpTimer);
        if (swActive) {
          const dx = (ev.changedTouches?.[0]?.clientX || swStartX) - swStartX;
          targetRow.style.transition = 'transform 0.18s ease';
          targetRow.style.transform = '';
          setTimeout(() => { targetRow.style.transition = ''; }, 200);
          if (dx >= 42) {
            hapticLight();
            setPendingQuote(msgItem);
          }
          swActive = false;
        }
      }, { passive: true });
    };

    const fillStickerBubble = bubble => {
      bubble.className = 'bubble sticker-only';
      if (m.stickerImg) {
        const img = document.createElement('img');
        bindMediaSrcToImg(img, m.stickerImg);
        img.alt = m.stickerLabel || '表情';
        img.style.cssText = 'width:108px;height:108px;object-fit:contain;border-radius:14px;display:block;';
        bubble.appendChild(img);
      } else {
        const st = BUILTIN_STICKERS.find(s => s.id === m.stickerId) || BUILTIN_STICKERS[0];
        const card = document.createElement('div');
        card.className = 'sticker-bubble-card';
        card.innerHTML = `${buildStickerSvg(st)}<span>${escapeHtml(m.stickerLabel || st.label)}</span>`;
        bubble.appendChild(card);
      }
    };

    if (m.role === 'user') {
      const row = document.createElement('div');
      row.className = 'msg-row user' + (m.id && selectedMsgIds.has(m.id) ? ' is-selected' : '');
      if (m.id) row.dataset.msgId = m.id;
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      if (m.replyTo) {
        const q = document.createElement('div');
        q.className = 'bubble-quote';
        q.textContent = `↩ ${m.replyTo.who}：${m.replyTo.preview}`;
        q.onclick = ev => { ev.stopPropagation(); if (m.replyTo.id) jumpToMessage(m.replyTo.id); };
        bubble.appendChild(q);
      }
      if (m.stickerId || m.stickerImg) {
        fillStickerBubble(bubble);
      } else if (m.image) {
        fillImageBubble(bubble, m.image, m.text, m.id, '', m);
      } else if (m.text) {
        const span = document.createElement('div');
        span.className = 'bubble-text';
        span.textContent = m.text;
        bubble.appendChild(span);
      }
      if (m.fileAttachment && m.fileAttachment.name) {
        const fCard = document.createElement('div');
        fCard.className = 'msg-file-card';
        fCard.textContent = `${m.fileAttachment.name}（约 ${m.fileAttachment.charCount || 0} 字）`;
        bubble.appendChild(fCard);
      }
      if (m.reaction) {
        const rBadge = document.createElement('span');
        rBadge.className = 'msg-reaction-badge';
        rBadge.textContent = m.reaction;
        rBadge.setAttribute('aria-label', `回应：${m.reaction}`);
        bubble.appendChild(rBadge);
      }
      row.appendChild(makeSelectCheck());
      row.appendChild(bubble);
      attachWeChatGestures(row, m);
      attachMsgTap(row, bubble);
      return row;
    }
    if (m.imgPending) {
      const row = document.createElement('div');
      row.className = 'msg-row ai' + (m.id && selectedMsgIds.has(m.id) ? ' is-selected' : '');
      if (m.id) row.dataset.msgId = m.id;
      row.dataset.pendingId = m.id;
      const ratio = m.aspectRatio || '3 / 4';
      const wrap = document.createElement('div');
      wrap.className = 'ai-row-wrap';
      const av = document.createElement('div');
      av.className = 'ai-mini-avatar';
      const ac = getActiveCharacter();
      applyAvatarToEl(av, runtime.state.settings.name || '林澈', resolveEmotionAvatar(ac) || runtime.state.settings.avatarImage || ac?.avatarImage, ac?.avatarColor);
      wrap.appendChild(av);
      if (m.imgStalled) {
        const card = document.createElement('div');
        card.className = 'img-retry-card';
        card.innerHTML = `
          <div class="img-retry-title">图片仍在后台生成中</div>
          <div class="img-retry-sub">20 分钟内随时可点下面领取，不会丢图</div>
          <div class="img-retry-ops">
            <button type="button" class="detect-btn" data-act="retry">↻ 再领一次</button>
            <button type="button" class="mini-btn danger" data-act="drop" title="放弃这张图">✕</button>
          </div>`;
        const retryBtn = card.querySelector('[data-act="retry"]');
        retryBtn.onclick = async ev => {
          ev.stopPropagation();
          retryBtn.disabled = true;
          retryBtn.textContent = '领取中…';
          await retryPendingImageTask(runtime.state.activeCharId, m.id, false);
          if (retryBtn.isConnected) {
            retryBtn.disabled = false;
            retryBtn.textContent = '↻ 再领一次';
          }
        };
        card.querySelector('[data-act="drop"]').onclick = ev => {
          ev.stopPropagation();
          discardPendingImageTask(runtime.state.activeCharId, m.id);
        };
        wrap.appendChild(card);
      } else {
        const skel = document.createElement('div');
        skel.className = 'img-skeleton';
        skel.style.aspectRatio = ratio;
        wrap.appendChild(skel);
      }
      row.appendChild(makeSelectCheck());
      row.appendChild(wrap);
      attachWeChatGestures(row, m);
      attachMsgTap(row, wrap);
      return row;
    }
    const row = document.createElement('div');
    row.className = 'msg-row ai' + (m.id && selectedMsgIds.has(m.id) ? ' is-selected' : '');
    if (m.id) row.dataset.msgId = m.id;
    const wrap = document.createElement('div');
    wrap.className = 'ai-row-wrap';
    const av = document.createElement('div');
    av.className = 'ai-mini-avatar';
    const ac = getActiveCharacter();
    applyAvatarToEl(av, runtime.state.settings.name || '林澈', resolveEmotionAvatar(ac) || runtime.state.settings.avatarImage || ac?.avatarImage, ac?.avatarColor);
    const messageIndex = runtime.state.messages.indexOf(m);
    const previousMessage = runtime.state.messages[messageIndex - 1];
    if (m.turnGroupId && previousMessage?.role === 'assistant' && previousMessage.turnGroupId === m.turnGroupId) {
      av.style.visibility = 'hidden';
      av.setAttribute('aria-hidden', 'true');
      row.classList.add('turn-continuation');
    }
    const bubble = document.createElement('div');
    let bubbleTextEl = null;
    if (m.image) {
      fillImageBubble(bubble, m.image, m.text, m.id, m.imgSize || '', m);
    } else {
      bubble.className = 'bubble';
      bubbleTextEl = document.createElement('div');
      bubbleTextEl.className = 'bubble-text';
      renderFormattedBubbleText(bubbleTextEl, resolveRoleMacros(m.text || ''), !m.isError && runtime.state.settings.chatMode === 'story');
      bubble.appendChild(bubbleTextEl);
      if (m.isError && !m.isVisionNotice) {
        const retryWrap = document.createElement('div');
        retryWrap.className = 'msg-err-retry-wrap';
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'msg-err-retry-btn';
        retryBtn.textContent = '↻ 点击重试';
        retryBtn.onclick = ev => {
          ev.stopPropagation();
          if (runtime.isBusy) return;
          regenerateFromMessage(m);
        };
        retryWrap.appendChild(retryBtn);
        bubble.appendChild(retryWrap);
      }
      // v1.4.0 语音条：只在已有语音时渲染；未生成不占位，入口在长按菜单
      const voiceBar = createVoiceBar(m, {
        onDuration: d => { m.voiceSeconds = d; scheduleSave(); }
      });
      if (voiceBar) bubble.appendChild(voiceBar);
    }
    wrap.appendChild(av);
    wrap.appendChild(bubble);
    row.appendChild(makeSelectCheck());
    row.appendChild(wrap);
    const hasStartedChat = runtime.state.messages.some(x => x && (x.role === 'user' || x.role === 'event'));
    if (m.isStarter && !hasStartedChat && Array.isArray(ac?.greetingPool) && ac.greetingPool.length > 1 && bubbleTextEl) {
      const switcher = document.createElement('div');
      switcher.className = 'greeting-switcher';
      const prevB = document.createElement('button');
      prevB.type = 'button';
      prevB.className = 'greeting-sw-btn';
      prevB.textContent = '‹';
      prevB.title = '上一条开场白';
      const label = document.createElement('span');
      const syncSwLabel = () => {
        const total = ac.greetingPool.length;
        const cur = Math.max(0, Math.min(total - 1, Number(ac.greetingIndex) || 0));
        label.textContent = `开场白 ${cur + 1} / ${total}`;
      };
      syncSwLabel();
      const nextB = document.createElement('button');
      nextB.type = 'button';
      nextB.className = 'greeting-sw-btn';
      nextB.textContent = '›';
      nextB.title = '下一条开场白';
      const stepGreeting = delta => {
        const total = ac.greetingPool.length;
        if (total <= 1) return;
        const cur = Math.max(0, Math.min(total - 1, Number(ac.greetingIndex) || 0));
        const nextIdx = (cur + delta + total) % total;
        ac.greetingIndex = nextIdx;
        const nextText = ac.greetingPool[nextIdx];
        if (nextText !== m.text) {
          m.text = nextText;
          m._textVersion = (m._textVersion || 0) + 1;
          bumpMsgArrayRev(runtime.state.messages);
          invalidateMessageVoice(m, bubble);
        }
        renderFormattedBubbleText(bubbleTextEl, resolveRoleMacros(m.text), runtime.state.settings.chatMode === 'story');
        const cfgG = document.getElementById('cfgGreeting');
        if (cfgG && !cfgG.disabled) cfgG.value = m.text;
        syncSwLabel();
        scheduleSave();
      };
      prevB.onclick = ev => { ev.stopPropagation(); stepGreeting(-1); };
      nextB.onclick = ev => { ev.stopPropagation(); stepGreeting(1); };
      switcher.appendChild(prevB);
      switcher.appendChild(label);
      switcher.appendChild(nextB);
      row.appendChild(switcher);
    }
    if (m.fileAttachment && m.fileAttachment.name) {
      const fCard = document.createElement('div');
      fCard.className = 'msg-file-card';
      fCard.textContent = `${m.fileAttachment.name}（约 ${m.fileAttachment.charCount || 0} 字）`;
      bubble.appendChild(fCard);
    }
    if (m.role === 'assistant' && Array.isArray(m.candidates) && m.candidates.length > 1) {
      const cIdx = Math.max(0, Math.min(m.candidates.length - 1, Number(m.activeCandidateIdx) || 0));
      const sw = document.createElement('div');
      sw.className = 'cand-switcher';
      const prevB = document.createElement('button');
      prevB.type = 'button';
      prevB.textContent = '‹';
      const lbl = document.createElement('span');
      lbl.textContent = `${cIdx + 1} / ${m.candidates.length}`;
      const nextB = document.createElement('button');
      nextB.type = 'button';
      nextB.textContent = '›';
      const switchTo = nextIdx => {
        if (runtime.isBusy) return;
        const clamped = (nextIdx + m.candidates.length) % m.candidates.length;
        const prevText = m.text;
        const targetBubbles = Array.isArray(m.candidateBubbles?.[clamped]) && m.candidateBubbles[clamped].length
          ? m.candidateBubbles[clamped]
          : [m.candidates[clamped]];
        m.activeCandidateIdx = clamped;
        m.text = targetBubbles[0];
        bumpMsgArrayRev(runtime.state.messages);
        if (m.text !== prevText) {
          m._textVersion = (m._textVersion || 0) + 1;
          invalidateMessageVoice(m, bubble);
        }
        const msgsList = runtime.state.messages;
        const firstPos = msgsList.indexOf(m);
        if (firstPos >= 0) {
          let removeEnd = firstPos + 1;
          if (m.turnGroupId) {
            while (removeEnd < msgsList.length && msgsList[removeEnd]?.turnGroupId === m.turnGroupId) {
              removeEnd++;
            }
          }
          const removedRows = msgsList.slice(firstPos + 1, removeEnd);
          stopRemovedMessagesVoice(removedRows);
          if (m.turnGroupId) {
            const extraRows = targetBubbles.slice(1).map((txt, offset) => ({
              id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${offset}`,
              role: 'assistant',
              text: txt,
              turnGroupId: m.turnGroupId,
              forgotten: m.forgotten === true,
              ...(m.isDemo ? { isDemo: true } : {}),
              createdAt: (Number(m.createdAt) || Date.now()) + offset + 1
            }));
            msgsList.splice(firstPos + 1, removeEnd - (firstPos + 1), ...extraRows);
          }
          clearCharWindowAnchor(runtime.state.activeCharId);
          syncActiveBranchMessages();
        }
        scheduleSave({ charId: runtime.state.activeCharId });
        renderChat(true);
      };
      prevB.onclick = e => { e.stopPropagation(); switchTo(cIdx - 1); };
      nextB.onclick = e => { e.stopPropagation(); switchTo(cIdx + 1); };
      sw.appendChild(prevB);
      sw.appendChild(lbl);
      sw.appendChild(nextB);
      row.appendChild(sw);
    }
    attachWeChatGestures(row, m);
    attachMsgTap(row, bubble);
    return row;
  }

  function createTimeDividerEl(ts) {
    const div = document.createElement('div');
    div.className = 'msg-time-divider';
    div.innerHTML = `<span>${escapeHtml(formatChatDividerTime(ts))}</span>`;
    return div;
  }

  function appendChatMessage(m) {
    if (!m.createdAt) m.createdAt = Date.now();
    if (!m.id) m.id = `msg_${m.createdAt}_${Math.random().toString(36).slice(2, 6)}`;
    let prevTs = 0;
    for (let i = runtime.state.messages.length - 1; i >= 0; i--) {
      if (runtime.state.messages[i]?.createdAt && !runtime.state.messages[i]?.imgPending) {
        prevTs = runtime.state.messages[i].createdAt;
        break;
      }
    }
    if (m.role === 'user' || m.role === 'event') {
      chatScroll.querySelectorAll('.greeting-switcher').forEach(el => el.remove());
    }
    const turnAll = Array.isArray(m._turnAllBubbles) ? [...m._turnAllBubbles] : null;
    if ('_turnAllBubbles' in m) delete m._turnAllBubbles;
    if (m.role === 'assistant' && m.text && runtime.__pendingRegenCandidates) {
      const pending = runtime.__pendingRegenCandidates;
      const prevTexts = Array.isArray(pending) ? pending : (pending.texts || []);
      const prevBubbles = Array.isArray(pending) ? prevTexts.map(t => [t]) : (pending.bubbles || prevTexts.map(t => [t]));
      if (prevTexts.length) {
        const nextTexts = turnAll && turnAll.length ? turnAll : [m.text];
        const merged = [...prevTexts, nextTexts.join(' ')].slice(-5);
        const mergedBubbles = [...prevBubbles, nextTexts].slice(-5);
        m.candidates = merged;
        m.candidateBubbles = mergedBubbles;
        m.activeCandidateIdx = merged.length - 1;
      }
      runtime.__pendingRegenCandidates = null;
    }
    runtime.state.messages.push(m);
    syncActiveBranchMessages();
    const activeChar = getActiveCharacter();
    if (activeChar) activeChar.lastActiveAt = m.createdAt;
    // v1.3.3 P0-1：群聊态下 chatScroll 归 renderGroupChatMessages 管，私聊消息只落数据不碰 DOM。
    // 否则 1:1 的回复会被插进群聊界面，且 typingRow 已脱离时会直接抛错。
    if (runtime.state.activeGroupId) return m;
    if (!m.imgPending && shouldShowTimeDivider(prevTs, m.createdAt)) {
      insertIntoChatScroll(createTimeDividerEl(m.createdAt));
    }
    const row = createMsgRowElement(m);
    insertIntoChatScroll(row);
    // Own message → always jump down. Incoming reply → only follow if the user was already at the
    // bottom, otherwise reading older messages would be interrupted on every reply.
    if (m.role === 'user') scrollChatBottom();
    else repinAfterLayoutChange();
    // v1.4.0 自动语音：开关打开且 TTS 就绪时，新 AI 气泡后台合成一条语音条（失败只提示一次）
    if (m.role === 'assistant' && m.text && !m.isError && !m.voiceUrl
        && runtime.state.settings.ttsAutoPlay === true && isTtsReady()) {
      generateVoiceForMessage(m, row, { silent: true });
    }
    if ((m.role === 'user' || m.role === 'assistant') && !m.isError && !m.forgotten) scheduleCuration();
    return m;
  }

  function renderChat(keepWindow = false) {
    renderGroupBar();
    renderBranchBar();
    if (runtime.state.activeGroupId && renderGroupChatMessages()) return;
    const total = runtime.state.messages.length;
    if (!keepWindow || runtime.visibleChatStart < 0 || runtime.visibleChatStart > total) {
      runtime.visibleChatStart = Math.max(0, total - CHAT_PAGE_SIZE);
    }
    chatScroll.innerHTML = '';

    if (runtime.visibleChatStart > 0) {
      const loadRow = document.createElement('div');
      loadRow.className = 'msg-row event';
      loadRow.innerHTML = `<button type="button" class="event-pill" style="cursor:pointer;">↑ 查看更早消息（还有 ${runtime.visibleChatStart} 条）</button>`;
      const loadBtn = loadRow.querySelector('button');
      loadBtn.onclick = () => {
        const prevStart = runtime.visibleChatStart;
        if (prevStart <= 0) return;
        const prevH = chatScroll.scrollHeight;
        const nextStart = Math.max(0, prevStart - CHAT_PAGE_SIZE);
        runtime.visibleChatStart = nextStart;
        const frag = document.createDocumentFragment();
        let slicePrevTs = nextStart > 0 ? (runtime.state.messages[nextStart - 1]?.createdAt || 0) : 0;
        runtime.state.messages.slice(nextStart, prevStart).forEach(m => {
          if (m && !m.imgPending && m.createdAt && shouldShowTimeDivider(slicePrevTs, m.createdAt)) {
            frag.appendChild(createTimeDividerEl(m.createdAt));
            slicePrevTs = m.createdAt;
          } else if (m && m.createdAt) {
            slicePrevTs = m.createdAt;
          }
          frag.appendChild(createMsgRowElement(m));
        });
        const anchor = loadRow.nextSibling;
        if (nextStart > 0) {
          loadBtn.textContent = `↑ 查看更早消息（还有 ${nextStart} 条）`;
        } else {
          loadRow.remove();
        }
        chatScroll.insertBefore(frag, anchor);
        requestAnimationFrame(() => {
          chatScroll.scrollTop += Math.max(0, chatScroll.scrollHeight - prevH);
        });
      };
      chatScroll.appendChild(loadRow);
    }

    let prevDividerTs = runtime.visibleChatStart > 0 ? (runtime.state.messages[runtime.visibleChatStart - 1]?.createdAt || 0) : 0;
    runtime.state.messages.slice(runtime.visibleChatStart).forEach(m => {
      if (m && !m.imgPending && m.createdAt && shouldShowTimeDivider(prevDividerTs, m.createdAt)) {
        chatScroll.appendChild(createTimeDividerEl(m.createdAt));
        prevDividerTs = m.createdAt;
      } else if (m && m.createdAt) {
        prevDividerTs = m.createdAt;
      }
      chatScroll.appendChild(createMsgRowElement(m));
    });
    chatScroll.appendChild(typingRow);
    if (!keepWindow) scrollChatBottom();
  }

  function scrollChatBottom() {
    stickBottom = true;
    requestAnimationFrame(pinToBottomNow);
    // Images (media: refs) and woff2 fonts finish after the first frame; follow up so the view
    // really lands on the newest bubble instead of stopping mid-list.
    for (const t of stickTimers) clearTimeout(t);
    stickTimers = [
      setTimeout(pinToBottomNow, 120),
      setTimeout(pinToBottomNow, 480)
    ];
  }

  function setTyping(show, label) {
    if (show && !typingRow.isConnected) chatScroll.appendChild(typingRow);
    // Group rendering wipes chatScroll, which detaches typingRow. Looking the label up on the
    // document then returns null and setTyping(false) threw, aborting the whole cleanup chain.
    const labelEl = typingRow.querySelector('#typingLabel');
    if (labelEl) labelEl.textContent = label || `${runtime.state.settings.name}正在输入`;
    typingRow.classList.toggle('show', show);
    if (show) repinAfterLayoutChange();
  }

  function showFloatingBanner(text) {
    if (runtime.currentPage === 0) return;
    floatingBannerText.textContent = `${runtime.state.settings.name}：${text}`;
    floatingBanner.classList.add('show');
    clearTimeout(runtime.bannerTimer);
    runtime.bannerTimer = setTimeout(() => floatingBanner.classList.remove('show'), 4500);
  }
  floatingBanner.onclick = () => {
    floatingBanner.classList.remove('show');
    ui.switchPage?.(0);
  };

  async function triggerCompanionReply(userText, isEvent = false, hasImage = false) {
    const turnToken = (runtime._chatTurnSeq = (runtime._chatTurnSeq || 0) + 1);
    const turnStateRef = runtime.state;
    const targetCharId = turnStateRef.activeCharId;
    const targetBranchId = getActiveCharacter()?.activeBranchId || 'main';
    const turnLibraryEpoch = runtime.libraryEpoch || 0;
    let turnMemoryEpoch = runtime.memoryResetEpoch || 0;
    const isStillTurnOwner = () => (
      runtime._chatTurnSeq === turnToken &&
      (runtime.libraryEpoch || 0) === turnLibraryEpoch &&
      (runtime.memoryResetEpoch || 0) === turnMemoryEpoch &&
      runtime.state === turnStateRef &&
      runtime.state.activeCharId === targetCharId &&
      !runtime.state.activeGroupId &&
      (getActiveCharacter()?.activeBranchId || 'main') === targetBranchId
    );
    runtime.isBusy = true;
    runtime.replyAbortRequested = false;
    sendBtn.innerHTML = STOP_SVG;
    sendBtn.classList.add('stop');
    sendBtn.setAttribute('aria-label', '停止');
    setTyping(true, isEvent ? `${runtime.state.settings.name}看到了你的动态` : `${runtime.state.settings.name}正在输入`);

    let streamPreviewRow = null;
    let targetReactionUserMsg = null;
    if (!isEvent) {
      for (let i = (runtime.state.messages || []).length - 1; i >= 0; i--) {
        const m = runtime.state.messages[i];
        if (m && m.role === 'user' && !m.imgPending) {
          targetReactionUserMsg = m;
          break;
        }
      }
    }
    const ensureStreamRow = () => {
      if (streamPreviewRow) return streamPreviewRow;
      streamPreviewRow = document.createElement('div');
      streamPreviewRow.className = 'msg-row ai streaming';
      const wrap = document.createElement('div');
      wrap.className = 'ai-row-wrap';
      const av = document.createElement('div');
      av.className = 'ai-mini-avatar';
      const ac = getActiveCharacter();
      applyAvatarToEl(av, runtime.state.settings.name || '林澈', resolveEmotionAvatar(ac) || runtime.state.settings.avatarImage || ac?.avatarImage, ac?.avatarColor);
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      wrap.appendChild(av);
      wrap.appendChild(bubble);
      streamPreviewRow.appendChild(wrap);
      insertIntoChatScroll(streamPreviewRow);
      return streamPreviewRow;
    };

    const wantsWidgetHint = !isEvent && /(组件|家里|小窝|工具|转盘|打卡|倒计时|罐子|做个)/i.test(userText || '');
    const slowHintTimer = setTimeout(() => {
      if (!runtime.isBusy) return;
      if (wantsWidgetHint) {
        setTyping(true, `${runtime.state.settings.name}正在为你做小组件…`);
      } else if (runtime.state.settings.thinkingMode === 'high' || runtime.state.settings.thinkingMode === 'low') {
        setTyping(true, `${runtime.state.settings.name}正在细想怎么回你…`);
      } else {
        setTyping(true, `${runtime.state.settings.name}正在打字…`);
      }
    }, 3600);

    try {
      const hasKey = Boolean(getEffectiveChatConfig().apiKey);
      let raw = '';

      if (hasKey) {
        let streamRaf = 0;
        let latestPartial = '';
        let lastRenderedVisible = '';
        const flushStreamPreview = () => {
          streamRaf = 0;
          if (!isStillTurnOwner()) return;
          const partial = latestPartial;
          const widgetPos = partial.search(/<widget/i);
          let visible = stripToolTags(partial).replace(/\|\|\|/g, '\n');

          if (widgetPos >= 0) {
            setTyping(true, `${runtime.state.settings.name}正在为你现做小组件`);
          }
          if (runtime.state.settings.chatMode !== 'story') {
            visible = stripStageDirections(visible, true);
          }
          const trimmedVisible = visible.trim();
          if (trimmedVisible !== lastRenderedVisible) {
            lastRenderedVisible = trimmedVisible;
            if (!trimmedVisible) {
              streamPreviewRow?.remove();
              streamPreviewRow = null;
            } else {
              const row = ensureStreamRow();
              renderFormattedBubbleText(row.querySelector('.bubble'), resolveRoleMacros(trimmedVisible), runtime.state.settings.chatMode === 'story');
              pinToBottomNow();
            }
          }
        };
        try {
          raw = await callLiveLLMWithRetry(isEvent ? userText : null, partial => {
            latestPartial = partial;
            if (partial === '') {
              if (streamRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(streamRaf);
              flushStreamPreview();
              return;
            }
            if (!streamRaf && typeof requestAnimationFrame === 'function') {
              streamRaf = requestAnimationFrame(flushStreamPreview);
            } else if (!streamRaf) {
              flushStreamPreview();
            }
          }, isEvent, hasImage);
        } finally {
          if (streamRaf && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(streamRaf);
            streamRaf = 0;
          }
        }
      } else {
        raw = await callDemoEngine(userText, isEvent, hasImage);
      }

      if (streamPreviewRow) {
        streamPreviewRow.remove();
        streamPreviewRow = null;
      }

      // 取消后不能执行模型输出中的任何工具副作用。
      if (runtime.replyAbortRequested || runtime.activeAbortController?.signal?.aborted) {
        if (!runtime.interruptForNewSend && isStillTurnOwner()) {
          appendChatMessage({ role: 'event', text: '已停止本次生成' });
          scheduleSave({ charId: targetCharId });
        }
        return;
      }
      // P1-09 / B03: 若期间发生了强制切角/切群/换库，直接丢弃旧归属响应避免串台污染
      if (!isStillTurnOwner()) return;
      if (hasKey) commitCompiledBoardContext();

      const { bubbles, newWidgets, newImages, boardOps, reaction, forgottenQueries = [] } = parseAssistantOutput(raw);
      turnMemoryEpoch = runtime.memoryResetEpoch || 0;
      if (reaction && !isEvent && targetReactionUserMsg) {
        targetReactionUserMsg.reaction = reaction;
        const rows = chatScroll?.querySelectorAll?.('.msg-row.user') || [];
        for (const r of rows) {
          if (r?.dataset?.msgId === targetReactionUserMsg.id) {
            const bEl = r.querySelector('.bubble');
            if (bEl) {
              let badge = bEl.querySelector('.msg-reaction-badge');
              if (!badge) {
                badge = document.createElement('span');
                badge.className = 'msg-reaction-badge';
                bEl.appendChild(badge);
              }
              badge.textContent = reaction;
              badge.setAttribute('aria-label', `回应：${reaction}`);
            }
            break;
          }
        }
      }
      if (boardOps?.length && ui.applyBoardOperations?.(boardOps)) {
        if (runtime.currentPage === 0) boardDot.classList.add('show');
      }
      const mountedWidgets = [];

      if (newWidgets.length) {
        newWidgets.forEach(w => {
          const targetName = (w.replace || '').trim().replace(/[「」]/g, '');
          let existingIdx = -1;
          if (targetName) {
            existingIdx = runtime.state.widgets.findIndex(item => item.title.trim() === targetName);
            if (existingIdx < 0) {
              existingIdx = runtime.state.widgets.findIndex(item => {
                const t = item.title.trim();
                return t.includes(targetName) || targetName.includes(t);
              });
            }
          } else {
            existingIdx = runtime.state.widgets.findIndex(item => item.title.trim() === w.title.trim());
          }
          if (existingIdx >= 0) {
            const existing = runtime.state.widgets[existingIdx];
            existing.title = w.title || existing.title;
            existing.html = w.html;
            existing.height = w.height;
            mountedWidgets.push({ id: existing.id, title: existing.title, updated: true });
          } else {
            runtime.state.widgets.unshift({
              id: w.id,
              title: w.title,
              height: w.height,
              createdAt: w.createdAt,
              html: w.html
            });
            mountedWidgets.push({ id: w.id, title: w.title, updated: false });
          }
        });
        const updatedWidgetIds = new Set(mountedWidgets.filter(w => w.updated).map(w => w.id));
        ui.renderWidgets?.(updatedWidgetIds.size ? updatedWidgetIds : null);
        if (runtime.currentPage === 0) boardDot.classList.add('show');
      }

      // v1.3.3 P0-4：newImages 只在解析到 <IMAGE> 标签时非空，不代表生图真的可用。
      // 之前只判 newImages.length，生图关掉时模型仍可能吐一个 <IMAGE> 标签，
      // 结果既没有图也没有文字，整条回复凭空消失。必须叠加 isImageGenReady()。
      const finalBubbles = bubbles.length
        ? bubbles
        : (mountedWidgets.length
          ? [`好啦，已经帮你摆在「${runtime.state.settings.name || '我'}的家」里咯～`]
          : ((newImages.length && isImageGenReady()) ? [] : ['嗯？刚刚走神了，再跟我说一遍？']));

      runtime.isDeliveringBubbles = true;
      runtime.interruptForNewSend = false;
      const turnGroupId = finalBubbles.length ? `tg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` : '';
      for (let i = 0; i < finalBubbles.length; i++) {
        if (runtime.replyAbortRequested || !isStillTurnOwner()) break;
        if (i > 0 && document.visibilityState === 'visible') {
          // Keep the "typing then send" feel, but short: the old 260–1200ms pause per bubble made
          // 双气泡 replies feel like the app had frozen.
          const jitter = Math.round(Math.random() * 120 - 40);
          const delayMs = Math.max(90, Math.min(420, 90 + finalBubbles[i].length * 6) + jitter);
          if (delayMs > 220) setTyping(true, `${runtime.state.settings.name}正在输入`);
          const endAt = Date.now() + delayMs;
          while (Date.now() < endAt && !runtime.replyAbortRequested && isStillTurnOwner() && document.visibilityState === 'visible') {
            await sleep(Math.min(60, Math.max(10, endAt - Date.now())));
          }
          if (runtime.replyAbortRequested || !isStillTurnOwner()) break;
        }
        setTyping(false);
        appendChatMessage({
          role: 'assistant',
          text: finalBubbles[i],
          forgotten: forgottenQueries.some(query => finalBubbles[i].toLowerCase().includes(query)),
          ...(hasKey ? {} : { isDemo: true }),
          ...(turnGroupId ? { turnGroupId } : {}),
          ...(i === 0 ? { _turnAllBubbles: finalBubbles } : {})
        });
        // One save at the end of the turn instead of a full IndexedDB write per bubble
        if (i === 0) showFloatingBanner(finalBubbles[i]);
      }
      runtime.isDeliveringBubbles = false;

      if (runtime.replyAbortRequested) {
        if (!runtime.interruptForNewSend) {
          appendChatMessage({ role: 'event', text: '已停止本次生成' });
        }
      } else if (newImages.length && isImageGenReady()) {
        setTyping(false);
        const lastImg = findLastChatImage(targetCharId);
        for (const imgReq of newImages) {
          const placeholderId = 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
          appendChatMessage({
            id: placeholderId,
            role: 'assistant',
            imgPending: true,
            aspectRatio: aspectRatioFromSize(imgReq.size),
            createdAt: Date.now()
          });
          enqueueImageTask({
            charId: targetCharId,
            placeholderId,
            prompt: imgReq.prompt,
            size: imgReq.size,
            refImg: imgReq.ref === 'last' ? lastImg : '',
            subject: imgReq.subject || 'auto',
            isDeltaPrompt: Boolean(imgReq.isDeltaPrompt)
          });
        }
      }

      mountedWidgets.forEach(w => {
        appendChatMessage({ role: 'spawn', widgetId: w.id, title: w.title, updated: w.updated });
      });

      if (document.visibilityState === 'hidden' || newImages.length > 0) {
        markStateDirty({ charId: targetCharId });
        void flushSaveNow({ force: true });
      } else {
        scheduleSave({ charId: targetCharId });
      }
      renderHeader();
      ui.refreshCompanionHome?.();
      if (hasKey) scheduleCuration();
    } catch (err) {
      if (streamPreviewRow) {
        streamPreviewRow.remove();
        streamPreviewRow = null;
      }
      if (!isStillTurnOwner()) return;
      setTyping(false);
      if (err.name === 'AbortError') {
        // v1.4.2 R-08：边流式边发新消息时，abort 是我们自己触发的，不该插「已停止本次生成」，
        // 成功分支早就有这个守卫，这里漏了。
        if (!runtime.interruptForNewSend) {
          appendChatMessage({ role: 'event', text: '已停止本次生成' });
        }
      } else if (err.isVisionNotice) {
        appendChatMessage({ role: 'assistant', text: err.message, isError: true, isVisionNotice: true });
      } else {
        appendChatMessage({
          role: 'assistant',
          text: `哎呀，接口连不上（${err.message}）。请检查右上角设置里的 Base URL、Model 或 API Key。`,
          isError: true
        });
      }
      scheduleSave({ charId: targetCharId });
    } finally {
      clearTimeout(slowHintTimer);
      if (runtime._chatTurnSeq === turnToken) {
        runtime.activeAbortController = null;
        setTyping(false);
        const nextInterrupt = runtime.pendingInterruptSend;
        runtime.pendingInterruptSend = null;
        runtime.isDeliveringBubbles = false;
        runtime.interruptForNewSend = false;
        runtime.__pendingRegenCandidates = null;
        runtime.isBusy = false;
        sendBtn.innerHTML = SEND_SVG;
        if (nextInterrupt) {
          queueMicrotask(() => handleSend(nextInterrupt.overrideText, { viaEnter: true }));
        }
        sendBtn.classList.remove('stop');
        sendBtn.setAttribute('aria-label', '发送');
        if (runtime.pendingEventQueue.length && runtime.state.settings.autoReact) {
          clearTimeout(runtime.eventFlushTimer);
          runtime.eventFlushTimer = setTimeout(ui.flushWidgetEvents, 300);
        }
      }
    }
  }

  const attachBtn = document.getElementById('attachBtn');
  const attachMenu = document.getElementById('attachMenu');
  const attachImgHint = document.getElementById('attachImgHint');
  const imgFileInput = document.getElementById('imgFileInput');
  const docFileInput = document.getElementById('docFileInput');
  const imgPreviewBar = document.getElementById('imgPreviewBar');
  const imgPreviewThumb = document.getElementById('imgPreviewThumb');
  const imgPreviewMeta = document.getElementById('imgPreviewMeta');
  const imgLightbox = document.getElementById('imgLightbox');
  let pendingImageUrl = '';
  registerTransientMediaCollector(() => [pendingImageUrl]);
  let attachOpen = false;

  function isVisionBlocked() {
    // Must use the effective (per-character / per-slot) endpoint: the non-vision marker is scoped
    // by baseUrl, so checking the global model only gives the wrong answer with provider profiles.
    const eff = getEffectiveChatConfig(runtime.state.activeCharId);
    return Boolean(String(eff.apiKey || '').trim()) && isModelMarkedNonVision(eff.model, eff.baseUrl);
  }

  function setAttachOpen(open) {
    attachOpen = Boolean(open) && Boolean(attachMenu);
    if (!attachMenu) return;
    attachMenu.classList.toggle('show', attachOpen);
    attachBtn?.setAttribute('aria-expanded', attachOpen ? 'true' : 'false');
  }

  function updateVisionBtnState() {
    const blocked = isVisionBlocked();
    const imgItem = attachMenu?.querySelector('[data-attach="image"]');
    if (imgItem) imgItem.classList.toggle('unsupported', blocked);
    if (attachImgHint) {
      const effModel = getEffectiveChatConfig(runtime.state.activeCharId).model || runtime.state.settings.model;
      attachImgHint.textContent = blocked
        ? `当前模型「${effModel}」不支持识图`
        : '照片会先压缩再发出';
    }
    if (attachBtn) attachBtn.title = '发送图片或文档';
  }

  let pendingImgSelectSeq = 0;
  function clearPendingImage() {
    pendingImgSelectSeq += 1;
    pendingImageUrl = '';
    imgFileInput.value = '';
    imgPreviewBar.classList.remove('show');
    imgPreviewThumb.removeAttribute('src');
  }

  // 一个入口，两种附件：点开再选「图片 / 文档」，省一个按钮位
  if (attachBtn && attachMenu) {
    attachBtn.onclick = e => {
      e.stopPropagation();
      if (runtime.isBusy) return;
      if (!attachOpen) stickerDrawer?.classList.remove('show');
      setAttachOpen(!attachOpen);
    };
    attachMenu.querySelectorAll('[data-attach]').forEach(item => {
      item.onclick = ev => {
        ev.stopPropagation();
        const kind = item.dataset.attach;
        setAttachOpen(false);
        if (kind === 'image') {
          if (isVisionBlocked()) {
            const effModel = getEffectiveChatConfig(runtime.state.activeCharId).model || runtime.state.settings.model;
            showWarn(`当前模型「${effModel}」暂不支持识图，请在右上角设置更换支持视觉的模型`, true, null, 2800);
            return;
          }
          imgFileInput.click();
        } else {
          docFileInput?.click();
        }
      };
    });
    document.addEventListener('click', e => {
      if (!attachOpen) return;
      if (e.target.closest('#attachWrap') || e.target.closest('#attachMenu')) return;
      setAttachOpen(false);
    });
  }

  imgFileInput.onchange = async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    const mySeq = ++pendingImgSelectSeq;
    const startStateRef = runtime.state;
    const startCharId = runtime.state.activeCharId;
    const startLibEpoch = runtime.libraryEpoch || 0;
    const isCurrentUpload = () => (
      mySeq === pendingImgSelectSeq &&
      runtime.state === startStateRef &&
      (runtime.libraryEpoch || 0) === startLibEpoch &&
      runtime.state.activeCharId === startCharId &&
      !runtime.state.activeGroupId
    );
    try {
      const res = await compressImageFile(file);
      if (!isCurrentUpload()) return;
      const mediaRef = await saveMediaFromDataUrl(res.dataUrl);
      if (!isCurrentUpload()) {
        await cleanupUnreferencedNewMedia(mediaRef, startStateRef);
        return;
      }
      pendingImageUrl = mediaRef;
      imgPreviewThumb.src = res.dataUrl;
      imgPreviewMeta.textContent = `已压缩至 ${res.width}×${res.height}（约 ${res.kb} KB）`;
      imgPreviewBar.classList.add('show');
      chatInput.focus();
    } catch (err) {
      if (isCurrentUpload()) {
        showWarn(err.message);
        clearPendingImage();
      }
    }
  };
  document.getElementById('clearImgBtn').onclick = clearPendingImage;
  let pendingFileAttachment = null;
  let pendingFileSelectSeq = 0;
  const filePreviewBar = document.getElementById('filePreviewBar');
  const filePreviewMeta = document.getElementById('filePreviewMeta');
  function clearPendingFile() {
    pendingFileSelectSeq += 1;
    pendingFileAttachment = null;
    if (docFileInput) docFileInput.value = '';
    if (filePreviewBar) filePreviewBar.classList.remove('show');
  }
  if (docFileInput) {
    docFileInput.onchange = async e => {
      const f = e.target.files?.[0];
      if (!f) return;
      const mySeq = ++pendingFileSelectSeq;
      const startStateRef = runtime.state;
      const startCharId = runtime.state.activeCharId;
      try {
        const parsed = await readLocalDocumentFile(f);
        if (mySeq !== pendingFileSelectSeq || runtime.state !== startStateRef || runtime.state.activeCharId !== startCharId || runtime.state.activeGroupId) {
          return;
        }
        pendingFileAttachment = parsed;
        if (filePreviewMeta) filePreviewMeta.textContent = `${parsed.name}（约 ${parsed.charCount} 字${parsed.truncated ? ' · 已智能精简' : ''}）`;
        if (filePreviewBar) filePreviewBar.classList.add('show');
        chatInput.focus();
      } catch (err) {
        if (mySeq === pendingFileSelectSeq) {
          showWarn(err.message || '文档读取失败');
          clearPendingFile();
        }
      }
    };
  }
  document.getElementById('clearFileBtn')?.addEventListener('click', clearPendingFile);
  const lightboxStage = document.getElementById('lightboxStage');
  const lightboxCloseBtn = document.getElementById('lightboxCloseBtn');
  const lightboxPrevBtn = document.getElementById('lightboxPrevBtn');
  const lightboxNextBtn = document.getElementById('lightboxNextBtn');
  const closeLightbox = () => {
    resetLightboxTransform(false);
    imgLightbox.classList.remove('show');
  };
  if (lightboxCloseBtn) lightboxCloseBtn.onclick = e => { e.stopPropagation(); closeLightbox(); };
  document.getElementById('lightboxTop')?.addEventListener('click', e => e.stopPropagation());
  document.getElementById('lightboxActions').onclick = e => e.stopPropagation();
  if (lightboxPrevBtn) {
    lightboxPrevBtn.onclick = e => {
      e.stopPropagation();
      if (lightboxIndex > 0) renderLightboxAt(lightboxIndex - 1, true);
    };
  }
  if (lightboxNextBtn) {
    lightboxNextBtn.onclick = e => {
      e.stopPropagation();
      if (lightboxIndex < lightboxItems.length - 1) renderLightboxAt(lightboxIndex + 1, true);
    };
  }

  // Swipe left/right + Pinch-to-zoom (1x-4x) + Double-tap zoom + Pan when zoomed
  if (lightboxStage) {
    let lbMode = 'none'; // 'swipe' | 'pan' | 'pinch'
    let startX = 0, startY = 0, startTx = 0, startTy = 0;
    let pinchStartDist = 0, pinchStartScale = 1;
    let movedDuringTouch = false;
    let lastTapAt = 0;
    let lastTouchDblAt = 0;
    const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
    const clampPan = (val, limit) => Math.max(-limit, Math.min(limit, val));

    lightboxStage.addEventListener('touchstart', e => {
      if (e.target.closest('.lightbox-nav')) return;
      movedDuringTouch = false;
      if (e.touches.length === 2) {
        if (lbScale <= 1.05) { lbTx = 0; lbTy = 0; }
        lbMode = 'pinch';
        pinchStartDist = Math.max(10, touchDist(e.touches[0], e.touches[1]));
        pinchStartScale = lbScale;
      } else if (e.touches.length === 1) {
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        startTx = lbTx;
        startTy = lbTy;
        lbMode = lbScale > 1.05 ? 'pan' : 'swipe';
      }
    }, { passive: true });

    lightboxStage.addEventListener('touchmove', e => {
      if (lbMode === 'pinch' && e.touches.length === 2) {
        movedDuringTouch = true;
        const ratio = touchDist(e.touches[0], e.touches[1]) / pinchStartDist;
        lbScale = Math.max(1, Math.min(4, pinchStartScale * ratio));
        if (lbScale <= 1.02) { lbTx = 0; lbTy = 0; }
        applyLightboxTransform(false);
        return;
      }
      if (e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) movedDuringTouch = true;
      if (lbMode === 'pan') {
        const maxPanX = Math.max(80, (window.innerWidth || 380) * (lbScale - 1) * 0.6);
        const maxPanY = Math.max(80, (window.innerHeight || 720) * (lbScale - 1) * 0.5);
        lbTx = clampPan(startTx + dx, maxPanX);
        lbTy = clampPan(startTy + dy, maxPanY);
        applyLightboxTransform(false);
      } else if (lbMode === 'swipe' && lightboxItems.length > 1) {
        const edgeDamp = ((lightboxIndex === 0 && dx > 0) || (lightboxIndex === lightboxItems.length - 1 && dx < 0)) ? 0.32 : 1;
        lbTx = dx * edgeDamp;
        lbTy = 0;
        applyLightboxTransform(false);
      }
    }, { passive: true });

    lightboxStage.addEventListener('touchend', e => {
      if (e.target.closest('.lightbox-nav')) return;
      if (lbMode === 'pinch') {
        if (lbScale < 1.08) resetLightboxTransform(true);
        lbMode = 'none';
        return;
      }
      if (!movedDuringTouch && e.changedTouches.length === 1) {
        const now = Date.now();
        if (now - lastTapAt < 300) {
          lastTapAt = 0;
          lastTouchDblAt = now;
          if (lbScale > 1.1) {
            resetLightboxTransform(true);
          } else {
            lbScale = 2.2;
            lbTx = 0;
            lbTy = 0;
            applyLightboxTransform(true);
          }
        } else {
          lastTapAt = now;
          const tappedBackdrop = !e.target.closest('#imgLightboxSrc');
          if (tappedBackdrop) {
            setTimeout(() => {
              if (lastTapAt === now) closeLightbox();
            }, 310);
          }
        }
        lbMode = 'none';
        return;
      }
      if (lbMode === 'swipe') {
        const dx = lbTx;
        if (dx < -52 && lightboxIndex < lightboxItems.length - 1) {
          renderLightboxAt(lightboxIndex + 1, true);
        } else if (dx > 52 && lightboxIndex > 0) {
          renderLightboxAt(lightboxIndex - 1, true);
        } else {
          resetLightboxTransform(true);
        }
      }
      lbMode = 'none';
    }, { passive: true });

    lightboxStage.addEventListener('touchcancel', () => {
      lbMode = 'none';
      resetLightboxTransform(true);
    }, { passive: true });

    lightboxStage.addEventListener('dblclick', e => {
      if (e.target.closest('.lightbox-nav')) return;
      // v1.5.0 P1-9：移动端 touchend 已完成双击缩放后，屏蔽紧随的合成 dblclick，防止放大瞬间缩回 1x
      if (Date.now() - lastTouchDblAt < 500) return;
      e.stopPropagation();
      if (lbScale > 1.1) resetLightboxTransform(true);
      else { lbScale = 2.2; lbTx = 0; lbTy = 0; applyLightboxTransform(true); }
    });

    lightboxStage.addEventListener('wheel', e => {
      if (!imgLightbox.classList.contains('show')) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.25 : -0.25;
      lbScale = Math.max(1, Math.min(4, lbScale + delta));
      if (lbScale <= 1.02) { lbTx = 0; lbTy = 0; }
      applyLightboxTransform(false);
    }, { passive: false });

    lightboxStage.addEventListener('click', e => {
      if (e.target === lightboxStage && lbScale <= 1.05) closeLightbox();
    });
  }

  document.addEventListener('keydown', e => {
    if (!imgLightbox.classList.contains('show')) return;
    if (document.activeElement?.id === 'lightboxPromptInput' && e.key !== 'Escape') return;
    if (e.key === 'Escape') {
      if (document.getElementById('appDialogBackdrop')?.classList.contains('show')) return;
      closeLightbox();
    }
    else if (e.key === 'ArrowLeft' && lightboxIndex > 0) renderLightboxAt(lightboxIndex - 1, true);
    else if (e.key === 'ArrowRight' && lightboxIndex < lightboxItems.length - 1) renderLightboxAt(lightboxIndex + 1, true);
  });

  document.getElementById('lightboxSaveBtn').onclick = async e => {
    e.stopPropagation();
    const rawSrc = currentLightboxSrc || document.getElementById('imgLightboxSrc').src;
    if (!rawSrc) return;
    const src = isMediaRef(rawSrc) ? await readMediaAsDataUrl(rawSrc) : rawSrc;
    if (!src) return;
    const isPng = src.startsWith('data:image/png');
    const isWebp = src.startsWith('data:image/webp');
    const ext = isPng ? 'png' : (isWebp ? 'webp' : 'jpg');
    const fileName = `roomi-${Date.now()}.${ext}`;
    const fs = window.Capacitor?.Plugins?.Filesystem;
    if (fs?.writeFile && src.startsWith('data:')) {
      const base64Data = src.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
      try {
        await fs.writeFile({ path: `Pictures/Roomi/${fileName}`, data: base64Data, directory: 'EXTERNAL_STORAGE', recursive: true });
        showWarn(`✓ 原图已保存到相册 Pictures/Roomi/${fileName}`, true, null, 2500);
        return;
      } catch {
        try {
          await fs.writeFile({ path: `Roomi/${fileName}`, data: base64Data, directory: 'DOCUMENTS', recursive: true });
          showWarn(`✓ 原图已保存到文档 Roomi/${fileName}`, true, null, 2500);
          return;
        } catch {}
      }
    }
    const a = document.createElement('a');
    a.href = src;
    a.download = fileName;
    a.click();
    showWarn('✓ 已触发原图保存', true, null, 2000);
  };

  document.getElementById('lightboxAvatarBtn').onclick = async e => {
    e.stopPropagation();
    const rawSrc = currentLightboxSrc || document.getElementById('imgLightboxSrc').src;
    if (!rawSrc) return;
    const targetStateRef = runtime.state;
    const targetCharId = runtime.state.activeCharId;
    const startLibEpoch = runtime.libraryEpoch || 0;
    const src = isMediaRef(rawSrc) ? await readMediaAsDataUrl(rawSrc) : rawSrc;
    if (!src) return;
    try {
      const avUrl = await compressImageSrcToJpeg(src, 256, 0.88);
      const savedAv = await saveMediaFromDataUrl(avUrl);
      if ((runtime.libraryEpoch || 0) !== startLibEpoch || runtime.state !== targetStateRef) {
        await cleanupUnreferencedNewMedia(savedAv, targetStateRef);
        return;
      }
      const destChar = (runtime.state.characters || []).find(c => c && c.id === targetCharId);
      if (!destChar) {
        await cleanupUnreferencedNewMedia(savedAv, targetStateRef);
        return;
      }
      destChar.avatarImage = savedAv;
      scheduleSave({ charId: targetCharId });
      if (runtime.state.activeCharId === targetCharId) {
        runtime.state.settings.avatarImage = savedAv;
        ui.setDraftAvatarImage?.(savedAv);
        flushActiveCharToList();
        renderHeader();
        renderChat();
      }
      ui.renderCharacterBar?.();
      imgLightbox.classList.remove('show');
      showWarn(`✓ 已设为「${destChar.name || '伴侣'}」的新头像`, true, null, 2200);
    } catch (err) {
      if ((runtime.libraryEpoch || 0) === startLibEpoch) {
        showWarn(`设为头像失败：${err.message || '图片跨域受限'}`);
      }
    }
  };

  const lightboxJumpBtn = document.getElementById('lightboxJumpBtn');
  if (lightboxJumpBtn) {
    lightboxJumpBtn.onclick = e => {
      e.stopPropagation();
      const targetId = currentLightboxMsgId;
      imgLightbox.classList.remove('show');
      if (targetId) jumpToMessage(targetId);
    };
  }

  const lightboxDeleteBtn = document.getElementById('lightboxDeleteBtn');
  if (lightboxDeleteBtn) {
    lightboxDeleteBtn.onclick = async e => {
      e.stopPropagation();
      const msgId = currentLightboxMsgId;
      const target = msgId ? runtime.state.messages.find(m => m && m.id === msgId) : null;
      if (!target || !target.image) { closeLightbox(); return; }
      if (runtime.isBusy) {
        showWarn('正在回复中，稍等一下再删哦', true, null, 2800);
        return;
      }
      if (await deleteSingleMessage(target)) closeLightbox();
    };
  }

  const lightboxPromptPanel = document.getElementById('lightboxPromptPanel');
  const lightboxPromptPanelTitle = document.getElementById('lightboxPromptPanelTitle');
  const lightboxPromptInput = document.getElementById('lightboxPromptInput');
  const lightboxPromptBtn = document.getElementById('lightboxPromptBtn');
  const lightboxCopyPromptBtn = document.getElementById('lightboxCopyPromptBtn');
  const lightboxPromptGoBtn = document.getElementById('lightboxPromptGoBtn');
  const lightboxRedrawBtn = document.getElementById('lightboxRedrawBtn');
  const lightboxEditImgBtn = document.getElementById('lightboxEditImgBtn');
  if (lightboxPromptPanel) {
    lightboxPromptPanel.addEventListener('click', e => e.stopPropagation());
    lightboxPromptPanel.addEventListener('touchstart', e => e.stopPropagation(), { passive: true });
    lightboxPromptPanel.addEventListener('touchmove', e => e.stopPropagation(), { passive: true });
  }
  async function readNaturalSize(srcRef) {
    try {
      const src = isMediaRef(srcRef) ? await readMediaAsDataUrl(srcRef) : srcRef;
      if (!src) return null;
      return await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve({ w: im.naturalWidth, h: im.naturalHeight });
        im.onerror = () => reject(new Error('decode failed'));
        im.src = src;
      });
    } catch {
      return null;
    }
  }

  // "gpt-image-1 · 原图编辑 (edits)" / "Z-Image-Turbo · 文生图" — makes it obvious whether the
  // request actually used the edit channel and the intended model.
  function describeImageMeta(item) {
    if (!item) return '';
    const model = String(item.imgModel || '').split('/').filter(Boolean).pop() || '';
    const route = String(item.imgRoute || '');
    let modeTxt = item.imgIsEdit ? '原图编辑' : '文生图';
    if (route === 'edits') modeTxt = '原图编辑 (edits)';
    else if (route === 'generations_fallback') modeTxt = '原图编辑 (回退通道)';
    else if (route === 'modelscope_edit') modeTxt = '原图编辑';
    else if (route === 'identity_ref') modeTxt = '定妆参考';
    else if (route === 't2i') modeTxt = '文生图';
    const tw = String(item.imgTriggerWord || '').trim();
    return [model, modeTxt, tw ? `触发词: ${tw}` : ''].filter(Boolean).join(' · ');
  }

  const triggerLightboxImageGen = async (mode) => {
    const item = lightboxItems[lightboxIndex];
    if (!item) return;
    if (!isImageGenReady()) {
      showWarn('请先在设置里配置生图接口后再操作');
      return;
    }
    const edited = (lightboxPromptInput?.value || '').trim();
    if (mode === 'edit') {
      if (!edited) {
        showWarn('请先写一句你想怎么改这张图', true, null, 2200);
        lightboxPromptInput?.focus();
        return;
      }
    }
    const finalPrompt = mode === 'edit' ? edited : (edited || item.imgPrompt || '');
    if (!finalPrompt) return;
    const targetStateRef = runtime.state;
    const targetCharId = targetStateRef.activeCharId;
    const targetBranchId = getActiveCharacter()?.activeBranchId || 'main';
    imgLightbox.classList.remove('show');
    if (lightboxPromptPanel) lightboxPromptPanel.classList.remove('show');
    // Editing should keep the source framing; read its real size and fit it into the API range.
    let targetSize = item.imgSize || getEffectiveImageSize();
    if (mode === 'edit') {
      const nat = await readNaturalSize(item.src);
      const fitted = nat ? fitEditSize(nat.w, nat.h) : '';
      if (fitted) targetSize = fitted;
    }
    if (runtime.state !== targetStateRef || runtime.state.activeCharId !== targetCharId || runtime.state.activeGroupId || (getActiveCharacter()?.activeBranchId || 'main') !== targetBranchId) {
      showWarn('切换了对话或分支，已取消这次图片编辑');
      return;
    }
    ui.switchPage?.(0);
    const placeholderId = 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    appendChatMessage({
      id: placeholderId,
      role: 'assistant',
      imgPending: true,
      aspectRatio: aspectRatioFromSize(targetSize),
      createdAt: Date.now()
    });
    enqueueImageTask({
      charId: targetCharId,
      placeholderId,
      prompt: finalPrompt,
      size: targetSize,
      refImg: mode === 'edit' ? item.src : '',
      subject: item.imgSubject || 'auto'
    });
    void flushSaveNow({ force: true });
  };
  if (lightboxPromptBtn && lightboxPromptPanel) {
    lightboxPromptBtn.onclick = e => {
      e.stopPropagation();
      const item = lightboxItems[lightboxIndex];
      if (!item) return;
      if (lightboxPromptPanel.classList.contains('show') && lightboxPanelMode === 'prompt') {
        lightboxPromptPanel.classList.remove('show');
        return;
      }
      lightboxPanelMode = 'prompt';
      const promptMeta = describeImageMeta(item);
      if (lightboxPromptPanelTitle) lightboxPromptPanelTitle.textContent = `${promptMeta ? promptMeta + '｜' : ''}本次生图提示词（可微调后重画）`;
      if (lightboxPromptInput) {
        lightboxPromptInput.value = item.imgPrompt || '';
        lightboxPromptInput.placeholder = '暂无提示词';
      }
      if (lightboxCopyPromptBtn) lightboxCopyPromptBtn.style.display = 'inline-flex';
      if (lightboxPromptGoBtn) lightboxPromptGoBtn.textContent = '↻ 按此词重新生成';
      lightboxPromptPanel.classList.add('show');
    };
  }
  if (lightboxEditImgBtn && lightboxPromptPanel) {
    lightboxEditImgBtn.onclick = e => {
      e.stopPropagation();
      if (lightboxPromptPanel.classList.contains('show') && lightboxPanelMode === 'edit') {
        lightboxPromptPanel.classList.remove('show');
        return;
      }
      lightboxPanelMode = 'edit';
      const editMeta = describeImageMeta(lightboxItems[lightboxIndex]);
      if (lightboxPromptPanelTitle) lightboxPromptPanelTitle.textContent = `${editMeta ? editMeta + '｜' : ''}基于这张图局部修改（图生图）`;
      if (lightboxPromptInput) {
        lightboxPromptInput.value = '';
        lightboxPromptInput.placeholder = '输入怎么改这张图（如：把背景换成傍晚海边、换件浅蓝牛仔外套）…';
      }
      if (lightboxCopyPromptBtn) lightboxCopyPromptBtn.style.display = 'none';
      if (lightboxPromptGoBtn) lightboxPromptGoBtn.textContent = '基于原图修改';
      lightboxPromptPanel.classList.add('show');
      setTimeout(() => lightboxPromptInput?.focus(), 60);
    };
  }
  if (lightboxCopyPromptBtn && lightboxPromptInput) {
    lightboxCopyPromptBtn.onclick = async e => {
      e.stopPropagation();
      const val = lightboxPromptInput.value.trim();
      if (!val) return;
      await copyText(val);
      showWarn('✓ 已复制生图提示词', true, null, 1800);
    };
  }
  if (lightboxPromptGoBtn) {
    lightboxPromptGoBtn.onclick = e => {
      e.stopPropagation();
      void triggerLightboxImageGen(lightboxPanelMode);
    };
  }
  if (lightboxRedrawBtn) {
    lightboxRedrawBtn.onclick = e => {
      e.stopPropagation();
      void triggerLightboxImageGen('prompt');
    };
  }

  let pendingQuote = null;
  let sendMergeTimer = null;
  let pendingBurstTexts = [];
  let pendingBurstHasImg = false;
  let pendingBurstMeta = null;
  const quotePreviewBar = document.getElementById('quotePreviewBar');
  const quotePreviewText = document.getElementById('quotePreviewText');

  function clearPendingQuote() {
    pendingQuote = null;
    if (quotePreviewBar) quotePreviewBar.classList.remove('show');
  }

  function setPendingQuote(m) {
    if (!m) return;
    const who = m.role === 'user' ? '我' : (runtime.state.settings.name || 'TA');
    const raw = m.image && !m.text ? '[图片]' : String(m.text || '').replace(/\s+/g, ' ').trim();
    const preview = raw.slice(0, 60) + (raw.length > 60 ? '…' : '');
    pendingQuote = { id: m.id || '', who, preview: preview || '[消息]' };
    if (quotePreviewText) quotePreviewText.textContent = `回复 ${who}：${pendingQuote.preview}`;
    if (quotePreviewBar) quotePreviewBar.classList.add('show');
    chatInput.focus();
  }

  function cancelPendingSendBurst() {
    clearTimeout(sendMergeTimer);
    sendMergeTimer = null;
    pendingBurstTexts = [];
    pendingBurstHasImg = false;
    pendingBurstMeta = null;
  }

  const clearQuoteBtn = document.getElementById('clearQuoteBtn');
  if (clearQuoteBtn) clearQuoteBtn.onclick = clearPendingQuote;

  function flushSendBurst() {
    sendMergeTimer = null;
    if (!pendingBurstTexts.length) return;
    if (pendingBurstMeta) {
      const curBranchId = getActiveCharacter()?.activeBranchId || 'main';
      if (runtime.state !== pendingBurstMeta.stateRef ||
          runtime.state.activeCharId !== pendingBurstMeta.charId ||
          curBranchId !== pendingBurstMeta.branchId ||
          runtime.state.activeGroupId) {
        cancelPendingSendBurst();
        return;
      }
    }
    if (runtime.libraryMutationBusy || runtime.storageDegraded || runtime.isBusy) {
      // Wait for the library mutation/current turn instead of sending against a half-replaced state.
      sendMergeTimer = setTimeout(flushSendBurst, 320);
      return;
    }
    const merged = pendingBurstTexts.join('\n').trim();
    const hasImg = pendingBurstHasImg;
    pendingBurstTexts = [];
    pendingBurstHasImg = false;
    pendingBurstMeta = null;
    triggerCompanionReply(merged, false, hasImg);
  }

  function setBusySendBtn(busy) {
    sendBtn.innerHTML = busy ? STOP_SVG : SEND_SVG;
    sendBtn.classList.toggle('stop', Boolean(busy));
    sendBtn.setAttribute('aria-label', busy ? '停止' : '发送');
  }

  function handleSend(overrideText, opts = {}) {
    if (runtime.storageDegraded) {
      showWarn('本地存档处于只读保护，请先刷新或恢复存储后再发送', false, null, 2800);
      return;
    }
    if (runtime.libraryMutationBusy) {
      showWarn('正在导入或重置数据，完成后再发送', true, null, 2400);
      return;
    }
    const incomingText = (overrideText ?? chatInput.value).trim();
    const incomingImg = overrideText ? '' : pendingImageUrl;
    if (runtime.isBusy) {
      const explicitSend = Boolean(String(overrideText || '').trim()) || opts.viaEnter === true;
      // Group replies run their own AbortController; the old stop path only aborted the 1:1 stream
      // controller (null in group mode), so "停止" did nothing at all.
      if (runtime.state.activeGroupId) {
        // Clicking the stop button must only stop — it used to queue whatever draft was in the
        // box and send it behind the user's back.
        if (explicitSend && incomingText) {
          runtime.pendingGroupSend = incomingText;
          chatInput.value = '';
          chatInput.style.height = '34px';
        }
        ui.stopGroupReply?.();
        return;
      }
      if ((runtime.isDeliveringBubbles || runtime.isProactiveGreeting) && explicitSend && (incomingText || incomingImg)) {
        // Seamless WeChat-style interruption: stop remaining queued bubbles quietly and flush new send deterministically in finally()
        runtime.pendingInterruptSend = { overrideText };
        runtime.interruptForNewSend = true;
        runtime.replyAbortRequested = true;
        if (runtime.isProactiveGreeting && runtime.activeAbortController) runtime.activeAbortController.abort();
        return;
      }
      // A later explicit stop revokes an earlier Enter interruption. Keeping the queued
      // intent here would make finally() send the draft after the user asked to stop.
      runtime.pendingInterruptSend = null;
      runtime.interruptForNewSend = false;
      runtime.replyAbortRequested = true;
      if (runtime.activeAbortController) runtime.activeAbortController.abort();
      cancelPendingSendBurst();
      return;
    }
    const text = (overrideText ?? chatInput.value).trim();
    const image = overrideText ? '' : pendingImageUrl;
    const fileAtt = overrideText ? null : pendingFileAttachment;
    if (!text && !image && !fileAtt) return;
    if (runtime.state.activeGroupId) {
      // Group messages are text-only; sending a photo here used to be dropped without any hint.
      if (image) {
        clearPendingImage();
        showWarn('多角色小群暂不支持发图片，去单聊里发吧', true, null, 2800);
      }
      if (fileAtt) {
        clearPendingFile();
        showWarn('多角色小群暂不支持发文档，去单聊里发吧', true, null, 2800);
      }
      if (!text) return;
      chatInput.value = '';
      chatInput.style.height = '34px';
      hapticLight();
      void handleGroupSend(text);
      return;
    }
    const quote = overrideText ? null : pendingQuote;

    setAttachOpen(false);
    chatInput.value = '';
    chatInput.style.height = '34px';
    if (image) clearPendingImage();
    if (fileAtt) clearPendingFile();
    if (quote) clearPendingQuote();
    hapticLight();

    const sentMsg = appendChatMessage({
      role: 'user',
      text,
      image: image || undefined,
      fileAttachment: fileAtt || undefined,
      replyTo: quote || undefined
    });
    // v1.4.0：用户发图后后台补一条客观图注，几十轮后仍能记住这张照片
    if (image && sentMsg) void generateUserImgCaption(sentMsg);
    // v1.4.0 情境记挂：这句话里若有明确时间节点，后台排一条一次性提醒（需用户手动开启）
    if (text && runtime.state.settings.contextNotify === true) void maybeScheduleContextReminder(text);
    checkAutoMilestones();
    scheduleSave({ charId: runtime.state.activeCharId });
    scheduleAutoBackup(runtime.state, scheduleSave);

    if (!overrideText && runtime.state.settings.debounceSend) {
      pendingBurstMeta = {
        stateRef: runtime.state,
        charId: runtime.state.activeCharId,
        branchId: getActiveCharacter()?.activeBranchId || 'main'
      };
      pendingBurstTexts.push(text || (image ? '[发来一张图片]' : ''));
      pendingBurstHasImg = pendingBurstHasImg || Boolean(image);
      clearTimeout(sendMergeTimer);
      sendMergeTimer = setTimeout(flushSendBurst, 1800);
      return;
    }

    if (pendingBurstTexts.length) {
      pendingBurstTexts.push(text || (image ? '[发来一张图片]' : ''));
      const merged = pendingBurstTexts.join('\n').trim();
      const hasImg = pendingBurstHasImg || Boolean(image);
      cancelPendingSendBurst();
      triggerCompanionReply(merged, false, hasImg);
      return;
    }

    cancelPendingSendBurst();
    triggerCompanionReply(text, false, Boolean(image));
  }

  const stickerDrawer = document.getElementById('stickerDrawer');
  const stickerGrid = document.getElementById('stickerGrid');
  const pickStickerBtn = document.getElementById('pickStickerBtn');
  const stickerFileInput = document.getElementById('stickerFileInput');
  let stickerUploadOpSeq = 0;
  function invalidateStickerUploads() {
    stickerUploadOpSeq += 1;
    if (stickerFileInput) stickerFileInput.value = '';
  }

  function sendUserSticker({ stickerId = '', stickerImg = '', stickerLabel = '贴纸' }) {
    if (runtime.isBusy) return;
    if (stickerDrawer) stickerDrawer.classList.remove('show');
    if (runtime.state.activeGroupId) {
      hapticLight();
      void handleGroupSend(`[表情包：${stickerLabel}]`);
      return;
    }
    const quote = pendingQuote;
    if (quote) clearPendingQuote();
    appendChatMessage({
      role: 'user',
      text: '',
      stickerId: stickerId || undefined,
      stickerImg: stickerImg || undefined,
      stickerLabel,
      replyTo: quote || undefined
    });
    scheduleSave({ charId: runtime.state.activeCharId });
    if (runtime.state.settings.debounceSend) {
      pendingBurstMeta = {
        stateRef: runtime.state,
        charId: runtime.state.activeCharId,
        branchId: getActiveCharacter()?.activeBranchId || 'main'
      };
      pendingBurstTexts.push(`[发送了表情包：${stickerLabel}]`);
      clearTimeout(sendMergeTimer);
      sendMergeTimer = setTimeout(flushSendBurst, 1800);
      return;
    }
    triggerCompanionReply(`[用户发送了表情包：${stickerLabel}]`, false, false);
  }

  function renderStickerDrawer() {
    if (!stickerGrid) return;
    stickerGrid.innerHTML = '';
    BUILTIN_STICKERS.forEach(st => {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = 'sticker-cell';
      cell.innerHTML = `${buildStickerSvg(st)}<span>${escapeHtml(st.label)}</span>`;
      cell.onclick = () => sendUserSticker({ stickerId: st.id, stickerLabel: st.label });
      stickerGrid.appendChild(cell);
    });
    const customs = Array.isArray(runtime.state.stickers) ? runtime.state.stickers : [];
    customs.forEach((st, idx) => {
      const cell = document.createElement('div');
      cell.className = 'sticker-cell';
      const img = document.createElement('img');
      bindMediaSrcToImg(img, st.dataUrl);
      img.alt = st.label || '表情';
      const lbl = document.createElement('span');
      lbl.textContent = st.label || '自定义';
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'sticker-del-badge';
      del.textContent = '✕';
      del.onclick = ev => {
        ev.stopPropagation();
        runtime.state.stickers.splice(idx, 1);
        scheduleSave();
        renderStickerDrawer();
      };
      cell.appendChild(img);
      cell.appendChild(lbl);
      cell.appendChild(del);
      cell.onclick = () => sendUserSticker({ stickerImg: st.dataUrl, stickerLabel: st.label || '自定义表情' });
      stickerGrid.appendChild(cell);
    });
  }

  if (pickStickerBtn && stickerDrawer) {
    pickStickerBtn.onclick = e => {
      e.stopPropagation();
      if (selectMode) return;
      ui.closeAttachMenu?.();
      renderStickerDrawer();
      stickerDrawer.classList.toggle('show');
    };
  }
  const closeStickerDrawerBtn = document.getElementById('closeStickerDrawerBtn');
  if (closeStickerDrawerBtn && stickerDrawer) {
    closeStickerDrawerBtn.onclick = () => stickerDrawer.classList.remove('show');
  }
  const addCustomStickerBtn = document.getElementById('addCustomStickerBtn');
  if (addCustomStickerBtn && stickerFileInput) {
    addCustomStickerBtn.onclick = () => stickerFileInput.click();
    stickerFileInput.onchange = async e => {
      const file = e.target.files?.[0];
      if (!file) return;
      const ownerStateRef = runtime.state;
      const ownerLibEpoch = runtime.libraryEpoch || 0;
      const opSeq = ++stickerUploadOpSeq;
      const isCurrentUpload = () => (
        runtime.state === ownerStateRef &&
        (runtime.libraryEpoch || 0) === ownerLibEpoch &&
        stickerUploadOpSeq === opSeq
      );
      try {
        const res = await compressImageFile(file, 220, 0.85);
        if (!isCurrentUpload()) return;
        const label = (file.name || '').replace(/\.[^.]+$/, '').slice(0, 8) || '表情';
        const stkRef = await saveMediaFromDataUrl(res.dataUrl);
        if (!isCurrentUpload()) {
          await cleanupUnreferencedNewMedia(stkRef, ownerStateRef);
          return;
        }
        if (!Array.isArray(runtime.state.stickers)) runtime.state.stickers = [];
        runtime.state.stickers.unshift({ id: 'stk_' + Date.now(), label, dataUrl: stkRef });
        if (runtime.state.stickers.length > 24) runtime.state.stickers.length = 24;
        scheduleSave();
        renderStickerDrawer();
      } catch (err) {
        if (isCurrentUpload()) showWarn(err.message);
      } finally {
        if (stickerUploadOpSeq === opSeq) stickerFileInput.value = '';
      }
    };
  }

  sendBtn.addEventListener('click', () => handleSend(undefined, { viaButton: true }));
  chatInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend(undefined, { viaEnter: true });
    }
  });
  chatInput.addEventListener('input', () => {
    chatInput.style.height = '34px';
    chatInput.style.height = Math.max(34, Math.min(chatInput.scrollHeight, 112)) + 'px';
  });

  const storyToggleBtn = document.getElementById('storyToggleBtn');
  function syncChatModeQuickBtn() {
    if (storyToggleBtn) {
      storyToggleBtn.classList.toggle('active', runtime.state.settings.chatMode === 'story');
    }
  }

  storyToggleBtn.onclick = e => {
    e.stopPropagation();
    if (runtime.isBusy) return;
    const nextStory = runtime.state.settings.chatMode !== 'story';
    runtime.state.settings.chatMode = nextStory ? 'story' : 'wechat';
    ui.setDraftChatMode?.(runtime.state.settings.chatMode);
    runtime.personaShiftPending = true;
    flushActiveCharToList();
    scheduleSave();
    syncChatModeQuickBtn();
    ui.syncChatModePickerUI?.();
    showWarn(nextStory ? '已开启小剧场模式（带神态动作描写）' : '已切回默认自然聊天', true, null, 1800);
  };

  const archiveModal = document.getElementById('archiveModal');
  const archiveModalTitle = document.getElementById('archiveModalTitle');
  const archiveSearchInput = document.getElementById('archiveSearchInput');
  const archiveSearchClearBtn = document.getElementById('archiveSearchClearBtn');
  const archiveSearchList = document.getElementById('archiveSearchList');
  const favListEl = document.getElementById('favList');
  const favCountEl = document.getElementById('favCount');
  const galleryGrid = document.getElementById('galleryGrid');
  const galleryCountEl = document.getElementById('galleryCount');


  function renderArchiveSearch() {
    if (!archiveSearchList) return;
    const q = (archiveSearchInput?.value || '').trim().toLowerCase();
    if (archiveSearchClearBtn) archiveSearchClearBtn.classList.toggle('show', Boolean(q));
    const name = runtime.state.settings.name || '伴侣';
    const matches = [];
    for (let i = runtime.state.messages.length - 1; i >= 0; i--) {
      const m = runtime.state.messages[i];
      if (!m || m.imgPending || (m.role !== 'user' && m.role !== 'assistant')) continue;
      const txt = String(m.text || '').trim();
      if (!txt) continue;
      if (!q || txt.toLowerCase().includes(q)) {
        matches.push({ m, idx: i, txt });
        if (matches.length >= (q ? 60 : 25)) break;
      }
    }
    archiveSearchList.innerHTML = '';
    if (!matches.length) {
      archiveSearchList.innerHTML = `<div class="empty-note">${q ? `没有找到包含「${escapeHtml(q)}」的记录` : '还没有可检索的聊天文字记录'}</div>`;
      return;
    }
    matches.forEach(({ m, idx, txt }) => {
      const item = document.createElement('div');
      item.className = 'archive-hit';
      const who = m.role === 'user' ? '我' : name;
      let htmlSnippet = '';
      if (q) {
        const pos = txt.toLowerCase().indexOf(q);
        const start = Math.max(0, pos - 18);
        const end = Math.min(txt.length, pos + q.length + 34);
        const prefix = start > 0 ? '…' : '';
        const suffix = end < txt.length ? '…' : '';
        const before = escapeHtml(txt.slice(start, pos));
        const hit = escapeHtml(txt.slice(pos, pos + q.length));
        const after = escapeHtml(txt.slice(pos + q.length, end));
        htmlSnippet = `${prefix}${before}<mark>${hit}</mark>${after}${suffix}`;
      } else {
        htmlSnippet = escapeHtml(txt.slice(0, 72) + (txt.length > 72 ? '…' : ''));
      }
      item.innerHTML = `
        <div class="archive-hit-meta">
          <span class="archive-hit-who"><span class="archive-hit-dot ${m.role === 'user' ? 'me' : ''}"></span>${escapeHtml(who)}</span>
          <span>${formatShortDateTime(m.createdAt)}</span>
        </div>
        <div class="archive-hit-body">${htmlSnippet}</div>`;
      item.onclick = () => {
        archiveModal.classList.remove('show');
        ui.switchPage?.(0);
        jumpToMessage(m.id || '', idx);
      };
      archiveSearchList.appendChild(item);
    });
  }

  function renderFavoritesTab() {
    if (!favListEl) return;
    const list = Array.isArray(runtime.state.favorites) ? runtime.state.favorites : [];
    if (favCountEl) favCountEl.textContent = list.length ? `(${list.length})` : '';
    favListEl.innerHTML = '';
    if (!list.length) {
      favListEl.innerHTML = '<div class="empty-note">还没有心动收藏哦～<br/>在聊天里点任一气泡上的「☆ 收藏」，就能收进这里。</div>';
      return;
    }
    list.forEach((f, idx) => {
      const card = document.createElement('div');
      card.className = 'fav-card';
      card.innerHTML = `
        <div class="fav-card-quote">${escapeHtml(f.text)}</div>
        <div class="fav-card-foot">
          <span>${escapeHtml(f.who || 'TA')} · ${formatShortDateTime(f.msgCreatedAt || f.savedAt)}</span>
          <div class="fav-card-ops">
            <button type="button" class="mini-btn" data-fav="copy">复制</button>
            ${f.msgId ? '<button type="button" class="mini-btn" data-fav="jump">定位</button>' : ''}
            <button type="button" class="mini-btn danger" data-fav="del">移出</button>
          </div>
        </div>`;
      card.querySelector('[data-fav="copy"]').onclick = async () => {
        if (await copyText(f.text)) {
          showWarn('已复制收藏内容', true, null, 1400);
        }
      };
      const jumpBtn = card.querySelector('[data-fav="jump"]');
      if (jumpBtn) {
        jumpBtn.onclick = () => {
          archiveModal.classList.remove('show');
          ui.switchPage?.(0);
          jumpToMessage(f.msgId);
        };
      }
      card.querySelector('[data-fav="del"]').onclick = () => {
        runtime.state.favorites.splice(idx, 1);
        scheduleSave();
        renderFavoritesTab();
      };
      favListEl.appendChild(card);
    });
  }

  function renderGalleryTab() {
    if (!galleryGrid) return;
    const imgs = [];
    for (let i = runtime.state.messages.length - 1; i >= 0; i--) {
      const m = runtime.state.messages[i];
      if (m && m.image && !m.imgPending) imgs.push(m);
    }
    if (galleryCountEl) galleryCountEl.textContent = imgs.length ? `(${imgs.length})` : '';
    galleryGrid.innerHTML = '';
    if (!imgs.length) {
      galleryGrid.innerHTML = '<div class="empty-note" style="grid-column:1 / -1;">还没有收发过照片哦，可以让 TA 拍照或用左下角相册发图～</div>';
      return;
    }
    imgs.forEach(m => {
      const tile = document.createElement('div');
      tile.className = 'gallery-tile';
      const img = document.createElement('img');
      bindMediaSrcToImg(img, m.image);
      img.alt = m.text || '照片';
      img.loading = 'lazy';
      const tag = document.createElement('div');
      tag.className = 'gallery-tag';
      tag.textContent = `${m.role === 'user' ? '我' : (runtime.state.settings.name || 'TA')} · ${formatShortDateTime(m.createdAt) || '照片'}`;
      tile.appendChild(img);
      tile.appendChild(tag);
      tile.onclick = () => {
        archiveModal.classList.remove('show');
        openLightboxWithImage(m.image, m.id || '');
      };
      galleryGrid.appendChild(tile);
    });
  }

  function switchArchiveTab(tabName) {
    document.querySelectorAll('#archiveTabBar [data-arch-tab]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.archTab === tabName);
    });
    document.querySelectorAll('#archiveModal [data-arch-pane]').forEach(pane => {
      pane.classList.toggle('active', pane.dataset.archPane === tabName);
    });
    if (tabName === 'gallery') {
      renderGalleryTab();
    } else if (tabName === 'favorites') {
      renderFavoritesTab();
    } else {
      renderArchiveSearch();
      setTimeout(() => archiveSearchInput && archiveSearchInput.focus(), 80);
    }
  }

  function openArchiveModal(tabName = 'search') {
    if (!archiveModal) return;
    const name = runtime.state.settings.name || '伴侣';
    if (archiveModalTitle) archiveModalTitle.textContent = `${name} · 记录与收藏`;
    if (archiveSearchInput) archiveSearchInput.value = '';
    const totalImgs = runtime.state.messages.filter(m => m && m.image && !m.imgPending).length;
    if (galleryCountEl) galleryCountEl.textContent = totalImgs ? `(${totalImgs})` : '';
    const totalFavs = Array.isArray(runtime.state.favorites) ? runtime.state.favorites.length : 0;
    if (favCountEl) favCountEl.textContent = totalFavs ? `(${totalFavs})` : '';
    const calPanel = document.getElementById('archiveCalPanel');
    if (calPanel) calPanel.style.display = 'none';
    archiveModal.classList.add('show');
    switchArchiveTab(tabName);
  }

  const searchChatBtn = document.getElementById('searchChatBtn');
  if (searchChatBtn) searchChatBtn.onclick = () => openArchiveModal('search');
  const openGalleryBtn = document.getElementById('openGalleryBtn');
  if (openGalleryBtn) openGalleryBtn.onclick = () => openArchiveModal('gallery');
  const closeArchiveBtn = document.getElementById('closeArchiveBtn');
  if (closeArchiveBtn) closeArchiveBtn.onclick = () => archiveModal.classList.remove('show');
  if (archiveModal) {
    archiveModal.addEventListener('click', e => {
      if (e.target === archiveModal) archiveModal.classList.remove('show');
    });
  }
  document.querySelectorAll('#archiveTabBar [data-arch-tab]').forEach(btn => {
    btn.onclick = () => switchArchiveTab(btn.dataset.archTab || 'search');
  });
  if (archiveSearchInput) archiveSearchInput.oninput = renderArchiveSearch;
  if (archiveSearchClearBtn) {
    archiveSearchClearBtn.onclick = () => {
      if (archiveSearchInput) {
        archiveSearchInput.value = '';
        archiveSearchInput.focus();
      }
      renderArchiveSearch();
    };
  }

  const scrollBottomBtn = document.getElementById('scrollBottomBtn');
  chatScroll.addEventListener('scroll', () => {
    const dist = chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight;
    scrollBottomBtn.classList.toggle('show', dist > 240);
    if (dist > 90) stickBottom = false;
    else if (dist < 24) stickBottom = true;
  }, { passive: true });
  scrollBottomBtn.onclick = () => {
    chatScroll.scrollTo({ top: chatScroll.scrollHeight, behavior: 'smooth' });
  };

  document.getElementById('quickBar').addEventListener('click', e => {
    const chip = e.target.closest('.chip');
    if (chip && chip.dataset.prompt && !runtime.isBusy) handleSend(chip.dataset.prompt);
  });

  runtime.onVisionCompatChange = updateVisionBtnState;
  bindImageGenHooks({
    createMsgRowElement,
    renderHeader,
    renderChat,
    scrollChatBottom,
    showFloatingBanner
  });

  registerUI({
    applyAvatarToEl,
    renderHeader,
    renderChat,
    jumpToMessage,
    appendChatMessage,
    scrollChatBottom,
    setTyping,
    setBusySendBtn,
    showFloatingBanner,
    triggerCompanionReply,
    handleSend,
    syncChatModeQuickBtn,
    updateVisionBtnState,
    exitSelectMode,
    cancelPendingSendBurst,
    clearPendingQuote,
    clearPendingImage,
    clearPendingFile,
    invalidateStickerUploads,
    closeStickerDrawer: () => {
      invalidateStickerUploads();
      if (stickerDrawer) stickerDrawer.classList.remove('show');
    },
    closeAttachMenu: () => setAttachOpen(false),
    closeLightbox,
    isSelectMode: () => selectMode
  });
}
