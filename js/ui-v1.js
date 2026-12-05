// Roomi v1.0.0 Unified Feature Controller
// Handles: Typography/Wallpaper vars, Emotion Avatars, Ambient Soundscape, Worldbook,
// Milestones/Intimacy Timeline, Private Diary, Moments Feed, Conversation Branching,
// Archive Calendar Date Picker, Multi-Character Small Group Chat, Floating Message Popover, and HTML Memoir Export.

import { runtime, getActiveCharacter, flushActiveCharToList, setActiveMessages, scheduleSave, showWarn } from './state.js';
import { escapeHtml, compressImageSrcToJpeg, todayKey } from './utils.js';
import { saveMediaFromDataUrl, bindMediaBgToEl, bindMediaSrcToImg, collectReferencedMediaIds, extractMediaId, deleteMediaById } from './media-store.js';
import { exportMemoirFile } from './memoir-export.js';
import { hapticLight, hapticSuccess } from './haptics.js';
import { AMBIENT_PRESETS, playAmbient, stopAmbient, setAmbientVolume, setAmbientTimer, getAmbientState } from './ambient.js';
import { getWorldbookEntries } from './worldbook.js';
import { getIntimacyStage, addMilestone, deleteMilestone, checkAutoMilestones } from './milestones.js';
import { getAllMoments, publishMomentForChar, toggleLikeMoment, commentOnMoment } from './moments.js';
import { getAllGroups, getActiveGroup, createGroupChat, deleteGroupChat, selectGroupSpeakers, generateGroupMemberReply, maybeRememberGroupFun } from './group-chat.js';
import { ui, registerUI } from './ui-bridge.js';
import { showConfirm, showPrompt } from './ui-dialog.js';
import { getIconSvg, syncSegmentedControl } from './ui-icons.js';
import { getLastCuratedMsgId } from './curator.js';
import { openModelScopeMarket, fillTriggerWordsForSelection, getModelScopeSelectionMetadata, invalidateModelScopeTriggerFill } from './modelscope-market.js';

function syncRangeTrackPct(el) {
  if (!el) return;
  const min = Number(el.min || 0);
  const max = Number(el.max || 100);
  const val = Number(el.value || 0);
  const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
  el.style.setProperty('--pct', `${pct}%`);
}

let _hooks = {};
let _calYear = new Date().getFullYear();
let _calMonth = new Date().getMonth(); // 0-11
let _activeEmoSlot = 'happy';
let _emoAvatarOpSeq = 0;
const _latestEmoAvatarOpBySlot = new Map();

async function cleanupUnreferencedEmotionMedia(ref, ownerStateRef) {
  const id = extractMediaId(ref);
  if (!id) return;
  const referenced = collectReferencedMediaIds(runtime.state);
  if (ownerStateRef && ownerStateRef !== runtime.state) {
    for (const refId of collectReferencedMediaIds(ownerStateRef)) referenced.add(refId);
  }
  if (referenced.has(id)) return;
  try { await deleteMediaById(id); } catch { /* leave a retry to the regular media GC */ }
}

const AMBIENT_TIMER_OPTIONS = new Set([0, 15, 30, 60]);

function readAmbientTimerMinutes() {
  const raw = Number(runtime.state?.settings?.ambientTimerMin);
  return Number.isFinite(raw) && AMBIENT_TIMER_OPTIONS.has(raw) ? raw : 0;
}

export function syncAmbientControlsFromState() {
  const settings = runtime.state?.settings;
  if (!settings) return 0;
  const mins = readAmbientTimerMinutes();
  settings.ambientTimerMin = mins;
  const timer = document.getElementById('ambientTimerSelect');
  if (timer) syncSegmentedControl('ambientTimerSelect', mins);
  const volume = Math.max(0.05, Math.min(1, Number(settings.ambientVolume) || 0.35));
  const vol = document.getElementById('ambientVolSlider');
  if (vol) {
    vol.value = String(volume);
    syncRangeTrackPct(vol);
  }
  const volVal = document.getElementById('ambientVolVal');
  if (volVal) volVal.textContent = `${Math.round(volume * 100)}%`;
  document.getElementById('ambientBtn')?.classList.toggle('playing', Boolean(getAmbientState().playing));
  return mins;
}

export function applyTypographyAndWallpaperVars(override = null) {
  const s = override || runtime.state.settings || {};
  const root = document.documentElement;
  document.body.classList.remove('font-wenkai', 'font-serif');
  if (s.fontFamily === 'wenkai') document.body.classList.add('font-wenkai');
  else if (s.fontFamily === 'serif') document.body.classList.add('font-serif');

  root.style.setProperty('--roomi-font-size', `${Math.max(13, Math.min(20, Number(s.fontSize) || 15))}px`);
  root.style.setProperty('--roomi-line-height', String(Math.max(1.35, Math.min(1.9, Number(s.lineHeight) || 1.58))));
  root.style.setProperty('--roomi-wall-opacity', String(Math.max(0.1, Math.min(0.85, Number(s.wallpaperOpacity ?? 0.42)))));
  const wallBlurPx = Math.max(0, Math.min(12, Number(s.wallpaperBlur) || 0));
  root.style.setProperty('--roomi-wall-blur', `${wallBlurPx}px`);
  root.style.setProperty('--roomi-wall-scale', wallBlurPx > 0 ? '1.06' : '1');
  root.style.setProperty('--roomi-wall-filter', wallBlurPx > 0 ? `blur(${wallBlurPx}px)` : 'none');
  root.style.setProperty('--roomi-wall-transform', wallBlurPx > 0 ? 'scale(1.06)' : 'none');
  root.style.setProperty('--roomi-bubble-opacity', String(Math.max(0.65, Math.min(1, Number(s.bubbleOpacity ?? 0.94)))));
  // Import/reset already refresh typography; reuse that path so persisted ambient
  // controls cannot retain a previous library's DOM-only timer selection.
  syncAmbientControlsFromState();
}

export function previewTypographyAndWallpaperFromControls() {
  const s = runtime.state.settings || {};
  const getVal = id => document.getElementById(id)?.value;
  applyTypographyAndWallpaperVars({
    fontFamily: document.getElementById('cfgFontFamily') ? (getVal('cfgFontFamily') || 'system') : s.fontFamily,
    fontSize: document.getElementById('cfgFontSize') ? (Number(getVal('cfgFontSize')) || 15) : s.fontSize,
    lineHeight: document.getElementById('cfgLineHeight') ? (Number(getVal('cfgLineHeight')) || 1.58) : s.lineHeight,
    wallpaperOpacity: document.getElementById('cfgWallOpacity') ? Number(getVal('cfgWallOpacity') ?? 0.42) : s.wallpaperOpacity,
    wallpaperBlur: document.getElementById('cfgWallBlur') ? Number(getVal('cfgWallBlur') || 0) : s.wallpaperBlur,
    bubbleOpacity: document.getElementById('cfgBubbleOpacity') ? Number(getVal('cfgBubbleOpacity') ?? 0.94) : s.bubbleOpacity
  });
}

export function resolveEmotionAvatar(charCard = getActiveCharacter()) {
  if (!charCard) return '';
  const emos = charCard.emotionAvatars || {};
  const rawMood = (charCard.id === runtime.state.activeCharId)
    ? (runtime.state.mood || charCard.mood || '')
    : (charCard.mood || '');
  const mood = String(rawMood).toLowerCase();
  if (emos.happy && /(开心|高兴|愉悦|兴奋|笑|雀跃|期待|甜|喜欢|happy|joy)/i.test(mood)) return emos.happy;
  if (emos.sad && /(难过|低落|委屈|伤心|失落|想你|孤单|叹气|难受|sad|down)/i.test(mood)) return emos.sad;
  if (emos.shy && /(害羞|脸红|不好意思|羞|扭捏|心动|紧张|shy|blush)/i.test(mood)) return emos.shy;
  if (emos.angry && /(生气|气呼呼|哼|烦|吃醋|不满|气鼓鼓|恼|angry|mad)/i.test(mood)) return emos.angry;
  return charCard.avatarImage || '';
}

// ---- Floating WeChat-Style Message Context Popover ----
let _popoverOpenedAt = 0;
let _popoverWatch = null;

// v1.3.2：锚点一动（聊天滚动 / 窗口 resize）就关菜单，别硬跟着气泡跑；关闭时顺手卸掉监听
function detachPopoverWatch() {
  if (!_popoverWatch) return;
  window.removeEventListener('scroll', _popoverWatch.onScroll, true);
  window.removeEventListener('resize', _popoverWatch.onResize);
  _popoverWatch = null;
}

export function closeMsgPopover() {
  detachPopoverWatch();
  document.getElementById('msgPopoverBackdrop')?.classList.remove('show');
}

const POPOVER_EDGE = 12; // 离屏幕左右边至少留 12px
const POPOVER_GAP = 8;   // 与气泡的间距

// 先藏起来量实际宽高，再写 left/top，避免「先显示再挪位」的闪烁
function placeMsgPopover(box, anchorRect, alignRight) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  box.style.visibility = 'hidden';
  box.style.left = '0px';
  box.style.top = '0px';
  const w = box.offsetWidth;
  const h = box.offsetHeight;
  // 水平：自己的消息右沿对齐气泡右沿，AI 消息左沿对齐气泡左沿；再左右 clamp
  let left = alignRight ? (anchorRect.right - w) : anchorRect.left;
  left = Math.max(POPOVER_EDGE, Math.min(left, vw - w - POPOVER_EDGE));
  // 垂直：优先贴气泡上方；上方放不下翻到下方；上下都放不下就贴顶
  let top = anchorRect.top - h - POPOVER_GAP;
  if (top < POPOVER_GAP) {
    const below = anchorRect.bottom + POPOVER_GAP;
    top = (below + h <= vh - POPOVER_GAP) ? below : 8;
  }
  box.style.left = `${Math.round(left)}px`;
  box.style.top = `${Math.round(top)}px`;
  box.style.visibility = 'visible';
}

export function openMsgContextPopover(actions = [], anchorRect = null, alignRight = false) {
  const backdrop = document.getElementById('msgPopoverBackdrop');
  const box = document.getElementById('msgPopover');
  if (!backdrop || !box || !actions.length) return;
  detachPopoverWatch();
  box.innerHTML = '';
  for (const act of actions) {
    if (!act || !act.label) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `msg-popover-btn${act.danger ? ' danger' : ''}`;
    const iconSpan = document.createElement('span');
    iconSpan.className = 'msg-popover-ico';
    const svgHtml = getIconSvg(act.icon);
    if (svgHtml) iconSpan.innerHTML = svgHtml;
    else iconSpan.textContent = act.icon || '•';
    const labelSpan = document.createElement('span');
    labelSpan.className = 'msg-popover-label';
    labelSpan.textContent = act.label;
    btn.appendChild(iconSpan);
    btn.appendChild(labelSpan);
    btn.onclick = () => {
      detachPopoverWatch();
      backdrop.classList.remove('show');
      hapticLight();
      act.onClick?.();
    };
    box.appendChild(btn);
  }
  _popoverOpenedAt = Date.now();
  backdrop.classList.add('show');
  if (anchorRect) {
    placeMsgPopover(box, anchorRect, alignRight);
  } else {
    box.style.left = '12px';
    box.style.top = '12px';
    box.style.visibility = 'visible';
  }
  const closeNow = () => {
    detachPopoverWatch();
    backdrop.classList.remove('show');
  };
  const onScroll = ev => {
    if (!backdrop.classList.contains('show')) { detachPopoverWatch(); return; }
    // Ignore the initial layout/auto-scroll that can be emitted in the same frame as opening;
    // subsequent user scrolling still dismisses the anchored popover normally.
    if (Date.now() - _popoverOpenedAt < 250) return;
    if (box.contains(ev.target)) return; // 菜单自身滚动（max-height）不算锚点移动
    closeNow();
  };
  const onResize = () => closeNow();
  _popoverWatch = { onScroll, onResize };
  // capture: true 才能收到聊天列表这类内层容器的滚动
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onResize);
}

// ---- Conversation Branching (Fork) ----
function ensureMainBranchInitialized(char) {
  if (!char) return;
  if (!Array.isArray(char.branches)) char.branches = [];
  if (!char.activeBranchId) char.activeBranchId = 'main';
  if (!char.branches.some(b => b.id === 'main')) {
    char.branches.unshift({
      id: 'main',
      name: '主线',
      messages: Array.isArray(char.messages) ? char.messages : [],
      createdAt: Date.now()
    });
  }
}

export function syncActiveBranchMessages() {
  const char = getActiveCharacter();
  if (!char || !Array.isArray(char.branches) || !char.branches.length) return;
  const active = char.branches.find(b => b.id === (char.activeBranchId || 'main'));
  if (active) {
    active.messages = runtime.state.messages;
  }
}

export function forkBranchAtMessage(msgId) {
  if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再分支', false, null, 2800); return; }
  if (runtime.state.activeGroupId) return;
  const char = getActiveCharacter();
  if (!char) return;
  flushActiveCharToList();
  ensureMainBranchInitialized(char);
  syncActiveBranchMessages();

  const curMsgs = runtime.state.messages || [];
  const idx = curMsgs.findIndex(m => m && m.id === msgId);
  if (idx < 0) return;

  const forkedMsgs = JSON.parse(JSON.stringify(curMsgs.slice(0, idx + 1)));
  const lastCuratedMsgId = getLastCuratedMsgId(char);
  const curatedIdx = lastCuratedMsgId ? curMsgs.findIndex(m => m?.id === lastCuratedMsgId) : -1;
  const branchNum = char.branches.length;
  const newBranch = {
    id: `br_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    name: `平行分支 ${branchNum}`,
    messages: forkedMsgs,
    lastCuratedMsgId: curatedIdx < 0 ? '' : curMsgs[Math.min(curatedIdx, idx)].id,
    createdAt: Date.now()
  };
  char.branches.push(newBranch);
  char.activeBranchId = newBranch.id;
  setActiveMessages(newBranch.messages);
  if (runtime.windowAnchorByChar instanceof Map) {
    const prefix = `${char.id}@`;
    for (const k of [...runtime.windowAnchorByChar.keys()]) {
      if (k.startsWith(prefix)) runtime.windowAnchorByChar.delete(k);
    }
  }
  runtime.visibleChatStart = -1;
  ui.cancelPendingSendBurst?.();
  scheduleSave();
  renderBranchBar();
  _hooks.renderChat?.();
  hapticSuccess();
  showWarn(`已从该处创建「${newBranch.name}」，随时可点顶部切换回主线`, true, null, 3200);
}

export function renderBranchBar() {
  const bar = document.getElementById('branchBar');
  const label = document.getElementById('branchBarLabel');
  if (!bar || !label) return;
  if (runtime.state.activeGroupId) {
    bar.style.display = 'none';
    return;
  }
  const char = getActiveCharacter();
  const branches = Array.isArray(char?.branches) ? char.branches : [];
  if (branches.length <= 1) {
    bar.style.display = 'none';
    return;
  }
  const active = branches.find(b => b.id === char.activeBranchId) || branches[0];
  label.textContent = `当前分支：${active?.name || '主线'}（共 ${branches.length} 条）`;
  bar.style.display = 'flex';
}

function renderBranchModal() {
  const listEl = document.getElementById('branchList');
  if (!listEl) return;
  const char = getActiveCharacter();
  ensureMainBranchInitialized(char);
  syncActiveBranchMessages();
  listEl.innerHTML = '';
  for (const br of char.branches) {
    const isCur = br.id === (char.activeBranchId || 'main');
    const row = document.createElement('div');
    row.className = 'mem-item';
    row.style.alignItems = 'center';

    const info = document.createElement('div');
    info.style.flex = '1';
    const title = document.createElement('div');
    title.style.fontWeight = isCur ? '700' : '500';
    title.textContent = `${isCur ? '✓ ' : ''}${br.name}（${(br.messages || []).length} 条）`;
    info.appendChild(title);
    row.appendChild(info);

    const ops = document.createElement('div');
    ops.style.display = 'flex';
    ops.style.gap = '6px';

    if (!isCur) {
      const swBtn = document.createElement('button');
      swBtn.type = 'button';
      swBtn.className = 'detect-btn';
      swBtn.textContent = '切换';
      swBtn.onclick = () => {
        // v1.3.3 D-3：回复进行中切分支会把正在流式渲染的那条消息挂到另一条分支上
        if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再切分支', false, null, 2800); return; }
        char.activeBranchId = br.id;
        setActiveMessages(br.messages);
        if (runtime.windowAnchorByChar instanceof Map) {
          const prefix = `${char.id}@`;
          for (const k of [...runtime.windowAnchorByChar.keys()]) {
            if (k.startsWith(prefix)) runtime.windowAnchorByChar.delete(k);
          }
        }
        runtime.visibleChatStart = -1;
        ui.cancelPendingSendBurst?.();
        scheduleSave();
        renderBranchBar();
        _hooks.renderChat?.();
        document.getElementById('branchModal')?.classList.remove('show');
      };
      ops.appendChild(swBtn);
    }

    const rnBtn = document.createElement('button');
    rnBtn.type = 'button';
    rnBtn.className = 'mini-btn';
    rnBtn.textContent = '改名';
    rnBtn.onclick = async () => {
      const nextName = await showPrompt({
        title: '重命名分支',
        message: '输入新的分支名称：',
        defaultValue: br.name,
        placeholder: '分支名称',
        confirmText: '保存'
      });
      if (nextName && nextName.trim()) {
        br.name = nextName.trim().slice(0, 24);
        scheduleSave();
        renderBranchBar();
        renderBranchModal();
      }
    };
    ops.appendChild(rnBtn);

    if (br.id !== 'main') {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'mini-btn danger';
      delBtn.textContent = '删除';
      delBtn.onclick = async () => {
        if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再删分支', false, null, 2800); return; }
        const ok = await showConfirm({
          title: '删除分支',
          message: `确定删除分支「${br.name}」吗？`,
          confirmText: '删除',
          danger: true
        });
        if (!ok) return;
        if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再删分支', false, null, 2800); return; }
        char.branches = char.branches.filter(b => b.id !== br.id);
        if (char.activeBranchId === br.id) {
          const mainBr = char.branches.find(b => b.id === 'main') || char.branches[0];
          char.activeBranchId = mainBr.id;
          setActiveMessages(mainBr.messages);
          if (runtime.windowAnchorByChar instanceof Map) {
            const prefix = `${char.id}@`;
            for (const k of [...runtime.windowAnchorByChar.keys()]) {
              if (k.startsWith(prefix)) runtime.windowAnchorByChar.delete(k);
            }
          }
          runtime.visibleChatStart = -1;
          _hooks.renderChat?.();
        }
        scheduleSave();
        renderBranchBar();
        renderBranchModal();
      };
      ops.appendChild(delBtn);
    }

    row.appendChild(ops);
    listEl.appendChild(row);
  }
}

// ---- Ambient Soundscape UI ----
function renderAmbientUI() {
  syncAmbientControlsFromState();
  const grid = document.getElementById('ambientPresetGrid');
  const btn = document.getElementById('ambientBtn');
  if (!grid) return;
  const st = getAmbientState();
  btn?.classList.toggle('playing', st.playing);
  grid.innerHTML = '';
  for (const p of AMBIENT_PRESETS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `ambient-chip${st.type === p.id ? ' active' : ''}`;
    chip.innerHTML = `${getIconSvg(({ off: 'close', rain: 'rain', fireplace: 'zap', breeze: 'leaf', pink: 'cloud' })[p.id] || 'headphones')}<span>${escapeHtml(p.label)}</span>`;
    chip.onclick = () => {
      hapticLight();
      if (p.id === 'off') {
        stopAmbient();
        runtime.state.settings.ambientSound = 'off';
      } else {
        playAmbient(p.id, runtime.state.settings.ambientVolume || 0.35);
        runtime.state.settings.ambientSound = p.id;
        const mins = readAmbientTimerMinutes();
        setAmbientTimer(mins, () => renderAmbientUI());
      }
      scheduleSave();
      renderAmbientUI();
    };
    grid.appendChild(chip);
  }
}

// ---- Milestones & Intimacy Stage UI ----
function renderMilestonesModal() {
  const char = getActiveCharacter();
  if (!char) return;
  checkAutoMilestones(char);
  const banner = document.getElementById('intimacyStageBanner');
  const listEl = document.getElementById('milestonesList');
  const stage = getIntimacyStage(char.affection);
  if (banner) {
    banner.innerHTML = `<div style="font-weight:700;font-size:14px;color:var(--blue);margin-bottom:3px;">当前阶段：${escapeHtml(stage.name)} · 亲密度 ${Math.round(char.affection || 0)}/100</div><div style="font-size:12px;color:var(--text-2);">${escapeHtml(stage.desc)}</div>`;
  }
  if (!listEl) return;
  const items = Array.isArray(char.milestones) ? char.milestones : [];
  listEl.innerHTML = '';
  if (!items.length) {
    listEl.innerHTML = '<div class="hint" style="text-align:center;padding:12px;">聊起来之后，重要节点会自动记录在这里。</div>';
    return;
  }
  for (const m of items) {
    const card = document.createElement('div');
    card.className = 'milestone-card';
    const head = document.createElement('div');
    head.style.display = 'flex';
    head.style.justifyContent = 'space-between';
    head.style.alignItems = 'center';
    const left = document.createElement('div');
    left.innerHTML = `<span style="font-weight:700;font-size:13px;">${escapeHtml(m.title)}</span> <span style="font-size:11px;color:var(--text-muted);margin-left:6px;">${escapeHtml(m.date || '')}</span>`;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'mini-btn danger';
    del.textContent = '删除';
    del.onclick = async () => {
      if (!await showConfirm({ title: '删除里程碑', message: `删除「${m.title}」？`, confirmText: '删除', danger: true })) return;
      if (char !== getActiveCharacter()) return;
      deleteMilestone(char, m.id);
      renderMilestonesModal();
    };
    head.appendChild(left);
    head.appendChild(del);
    card.appendChild(head);
    if (m.note) {
      const noteEl = document.createElement('div');
      noteEl.style.fontSize = '12px';
      noteEl.style.color = 'var(--text-2)';
      noteEl.style.marginTop = '4px';
      noteEl.textContent = m.note;
      card.appendChild(noteEl);
    }
    listEl.appendChild(card);
  }
}

// ---- Moments Home View ----
export function renderMomentsView() {
  const listEl = document.getElementById('momentsList');
  const moments = getAllMoments().filter(m => m.charId === runtime.state.activeCharId);
  if (!listEl) return;
  listEl.innerHTML = '';
  if (!moments.length) {
    listEl.innerHTML = '<div class="hint" style="text-align:center;padding:18px;">还没有动态，点右上角让 TA 发一条生活碎片吧。</div>';
    return;
  }
  for (const m of moments) {
    const card = document.createElement('div');
    card.className = 'moment-card';
    const head = document.createElement('div');
    head.className = 'moment-head';
    head.innerHTML = `<strong style="color:var(--text);font-size:13px;">${escapeHtml(m.charName || '伴侣')}</strong><span>${escapeHtml(m.date || '')}</span>`;

    const body = document.createElement('div');
    body.className = 'moment-body';
    body.textContent = m.text || '';

    const actions = document.createElement('div');
    actions.className = 'moment-actions';
    const liked = Array.isArray(m.likes) && m.likes.includes('user');
    const likeBtn = document.createElement('button');
    likeBtn.type = 'button';
    likeBtn.className = 'mini-btn';
    likeBtn.style.color = liked ? 'var(--blue)' : 'var(--text-2)';
    likeBtn.innerHTML = `${getIconSvg('heart')} ${liked ? '已赞' : '赞'} ${m.likes?.length || 0}`;
    likeBtn.onclick = () => {
      toggleLikeMoment(m.id);
      hapticLight();
      renderMomentsView();
    };

    const cmtBtn = document.createElement('button');
    cmtBtn.type = 'button';
    cmtBtn.className = 'mini-btn';
    cmtBtn.innerHTML = `${getIconSvg('message')} 评论 (${m.comments?.length || 0})`;
    cmtBtn.onclick = async () => {
      const txt = await showPrompt({
        title: `评论 ${m.charName || 'TA'} 的动态`,
        placeholder: '写下你的评论…',
        confirmText: '发送'
      });
      if (!txt || !txt.trim()) return;
      cmtBtn.disabled = true;
      cmtBtn.textContent = '发送中…';
      await commentOnMoment(m.id, txt.trim());
      renderMomentsView();
    };
    actions.appendChild(likeBtn);
    actions.appendChild(cmtBtn);

    card.appendChild(head);
    card.appendChild(body);
    card.appendChild(actions);

    if (Array.isArray(m.comments) && m.comments.length) {
      const cBox = document.createElement('div');
      cBox.className = 'moment-comments';
      for (const c of m.comments) {
        const line = document.createElement('div');
        const who = document.createElement('strong');
        who.textContent = `${c.author || '我'}：`;
        const span = document.createElement('span');
        span.textContent = c.text || '';
        line.appendChild(who);
        line.appendChild(span);
        cBox.appendChild(line);
      }
      card.appendChild(cBox);
    }
    listEl.appendChild(card);
  }
}

// ---- Archive Calendar Date Picker ----
function renderArchiveCalendar() {
  const titleEl = document.getElementById('archiveCalMonthTitle');
  const gridEl = document.getElementById('archiveCalGrid');
  if (!titleEl || !gridEl) return;
  titleEl.textContent = `${_calYear} 年 ${_calMonth + 1} 月`;

  const msgs = runtime.state.messages || [];
  const dayFirstMsg = new Map();
  for (const m of msgs) {
    if (!m || !m.createdAt || !m.id) continue;
    const d = new Date(m.createdAt);
    if (d.getFullYear() === _calYear && d.getMonth() === _calMonth) {
      const day = d.getDate();
      if (!dayFirstMsg.has(day)) dayFirstMsg.set(day, m.id);
    }
  }

  const firstDow = new Date(_calYear, _calMonth, 1).getDay();
  const daysInMonth = new Date(_calYear, _calMonth + 1, 0).getDate();
  gridEl.innerHTML = '';
  for (let i = 0; i < firstDow; i++) {
    gridEl.appendChild(document.createElement('span'));
  }
  for (let day = 1; day <= daysInMonth; day++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const firstId = dayFirstMsg.get(day);
    btn.className = `cal-day-btn${firstId ? ' has-msg' : ''}`;
    btn.textContent = String(day);
    if (firstId) {
      btn.onclick = () => {
        document.getElementById('archiveModal')?.classList.remove('show');
        _hooks.jumpToMessageById?.(firstId);
      };
    }
    gridEl.appendChild(btn);
  }
}

// ---- Multi-Character Small Group Chat UI ----
export function renderGroupBar() {
  const bar = document.getElementById('groupBar');
  const label = document.getElementById('groupBarLabel');
  if (!bar || !label) return;
  const grp = getActiveGroup();
  if (!grp) {
    bar.style.display = 'none';
    return;
  }
  const names = (grp.memberIds || [])
    .map(id => (runtime.state.characters || []).find(c => c && c.id === id)?.name)
    .filter(Boolean);
  label.textContent = `${grp.name}（${names.join(' · ')}）`;
  bar.style.display = 'flex';
}

const GROUP_PAGE_SIZE = 60;
const visibleGroupStartById = new Map();

export function renderGroupChatMessages(keepWindow = false) {
  const grp = getActiveGroup();
  const chatScroll = document.getElementById('chatScroll');
  if (!grp || !chatScroll) return false;
  const allMsgs = Array.isArray(grp.messages) ? grp.messages : [];
  const total = allMsgs.length;
  let start = visibleGroupStartById.get(grp.id);
  if (!keepWindow || typeof start !== 'number' || start < 0 || start > total) {
    start = Math.max(0, total - GROUP_PAGE_SIZE);
    visibleGroupStartById.set(grp.id, start);
  }
  chatScroll.innerHTML = '';
  if (start > 0) {
    const loadRow = document.createElement('div');
    loadRow.className = 'msg-row event';
    loadRow.innerHTML = `<button type="button" class="event-pill" style="cursor:pointer;">↑ 查看更早群聊（还有 ${start} 条）</button>`;
    loadRow.querySelector('button').onclick = () => {
      const prevH = chatScroll.scrollHeight;
      visibleGroupStartById.set(grp.id, Math.max(0, start - GROUP_PAGE_SIZE));
      renderGroupChatMessages(true);
      requestAnimationFrame(() => {
        chatScroll.scrollTop = Math.max(0, chatScroll.scrollHeight - prevH);
      });
    };
    chatScroll.appendChild(loadRow);
  }
  for (const m of allMsgs.slice(start)) {
    if (m.role === 'system_notice') {
      const div = document.createElement('div');
      div.className = 'msg-row event';
      const pill = document.createElement('div');
      pill.className = 'event-pill';
      pill.textContent = m.text;
      div.appendChild(pill);
      chatScroll.appendChild(div);
      continue;
    }
    const isUser = m.role === 'user';
    const row = document.createElement('div');
    row.className = `msg-row ${isUser ? 'user' : 'ai'}`;
    if (isUser) {
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.textContent = m.text || '';
      row.appendChild(bubble);
    } else {
      const char = (runtime.state.characters || []).find(c => c && c.id === m.charId);
      const wrap = document.createElement('div');
      wrap.className = 'ai-row-wrap';
      const av = document.createElement('div');
      av.className = 'ai-mini-avatar';
      if (char?.avatarImage) {
        av.classList.add('has-img');
        const img = document.createElement('img');
        bindMediaSrcToImg(img, char.avatarImage);
        img.alt = m.charName || '头像';
        av.appendChild(img);
      } else {
        av.textContent = (m.charName || '伴').slice(-1);
      }
      const col = document.createElement('div');
      col.style.cssText = 'display:flex;flex-direction:column;min-width:0;max-width:100%;';
      const tag = document.createElement('div');
      tag.className = 'group-sender-tag';
      tag.textContent = m.charName || '群成员';
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.textContent = m.text || '';
      col.appendChild(tag);
      col.appendChild(bubble);
      wrap.appendChild(av);
      wrap.appendChild(col);
      row.appendChild(wrap);
    }
    chatScroll.appendChild(row);
  }
  if (!keepWindow) _hooks.scrollChatBottom?.(true);
  return true;
}

export function stopGroupReply() {
  runtime.groupReplyToken = (runtime.groupReplyToken || 0) + 1;
  const hadGroupCtrl = Boolean(runtime.groupAbortController);
  try { runtime.groupAbortController?.abort(); } catch {}
  runtime.groupAbortController = null;
  if (runtime.activeAbortController && !hadGroupCtrl && !runtime.state.activeGroupId) {
    // 1:1 request owns runtime.isBusy — never let unrelated group teardown clear active private turn busy state
    return;
  }
  runtime.replyAbortRequested = true;
  if (hadGroupCtrl || runtime.state.activeGroupId || !runtime.activeAbortController) {
    // A group stop owns group UI through groupAbortController/activeGroupId, never through the
    // shared 1:1 controller. A stale or foreign activeAbortController must not leave group UI busy.
    try { _hooks.setTyping?.(false); } catch {}
    try { _hooks.setBusySendBtn?.(false); } catch {}
    runtime.isBusy = false;
  }
  if (runtime.pendingGroupSend) {
    const next = runtime.pendingGroupSend;
    runtime.pendingGroupSend = null;
    queueMicrotask(() => { void handleGroupSend(next); });
  }
}

registerUI({ stopGroupReply, closeMsgPopover, syncAmbientControlsFromState });

export async function handleGroupSend(userText) {
  const grp = getActiveGroup();
  if (!grp || runtime.isBusy) return;
  const clean = String(userText || '').trim();
  if (!clean) return;

  grp.messages.push({
    id: `gmsg_${Date.now()}_u`,
    role: 'user',
    text: clean,
    createdAt: Date.now()
  });
  grp.lastActiveAt = Date.now();
  scheduleSave();
  renderGroupChatMessages();

  const speakers = selectGroupSpeakers(grp, clean, 2);
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const myToken = (runtime.groupReplyToken || 0) + 1;
  runtime.groupReplyToken = myToken;
  runtime.isBusy = true;
  runtime.replyAbortRequested = false;
  runtime.groupAbortController = controller;
  _hooks.setBusySendBtn?.(true);
  try {
    for (const sp of speakers) {
      if (myToken !== runtime.groupReplyToken) break;
      if (runtime.replyAbortRequested || controller?.signal.aborted) break;
      _hooks.setTyping?.(true, `${sp.name} 正在输入…`);
      try {
        await generateGroupMemberReply(grp, sp.id, { signal: controller?.signal || null });
        renderGroupChatMessages();
      } catch (err) {
        if (err?.name === 'AbortError' || controller?.signal.aborted) break;
        showWarn(`${sp.name} 发言失败：${err.message || '请检查模型配置'}`);
      }
      // Clear between speakers so the label never sticks on the previous name
      if (!runtime.replyAbortRequested && !controller?.signal.aborted) _hooks.setTyping?.(false);
    }
  } finally {
    // Only the turn that still owns the UI may clear it: a stopped/superseded turn must not stomp
    // on the state of the reply that replaced it.
    if (myToken === runtime.groupReplyToken) {
      try { _hooks.setTyping?.(false); } catch {}
      try { _hooks.setBusySendBtn?.(false); } catch {}
      runtime.isBusy = false;
      runtime.groupAbortController = null;
      runtime.replyAbortRequested = false;
      if (runtime.pendingGroupSend) {
        const next = runtime.pendingGroupSend;
        runtime.pendingGroupSend = null;
        queueMicrotask(() => { void handleGroupSend(next); });
      } else {
        void maybeRememberGroupFun(grp).catch(() => {});
      }
    }
  }
}

export function appendGroupsToQuickMenu(menuEl) {
  if (!menuEl) return;
  const groups = getAllGroups();
  const sep = document.createElement('div');
  sep.style.cssText = 'border-top:1px solid var(--border);margin:6px 0 4px;padding-top:6px;font-size:11px;color:var(--text-muted);display:flex;justify-content:space-between;align-items:center;';
  sep.innerHTML = '<span>多角色小群</span>';
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'mini-btn';
  addBtn.style.color = 'var(--blue)';
  addBtn.textContent = '+ 建群';
  addBtn.onclick = e => {
    e.stopPropagation();
    menuEl.classList.remove('show');
    document.getElementById('companionSwitcherBtn')?.setAttribute('aria-expanded', 'false');
    openGroupCreateModal();
  };
  sep.appendChild(addBtn);
  menuEl.appendChild(sep);

  for (const g of groups) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `char-quick-item${runtime.state.activeGroupId === g.id ? ' active' : ''}`;
    item.innerHTML = `<span style="flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(g.name)}</span>`;
    const del = document.createElement('span');
    del.style.cssText = 'font-size:11px;color:var(--text-muted);padding:2px 6px;';
    del.textContent = '✕';
    del.onclick = async ev => {
      ev.stopPropagation();
      const ok = await showConfirm({
        title: '解散小群',
        message: `确定解散小群「${g.name}」吗？`,
        confirmText: '解散',
        danger: true
      });
      if (!ok) return;
      if (runtime.state.activeGroupId === g.id && typeof stopGroupReply === 'function') {
        stopGroupReply();
      }
      deleteGroupChat(g.id);
      renderGroupBar();
      renderBranchBar();
      _hooks.renderHeader?.();
      _hooks.renderChat?.();
      menuEl.classList.remove('show');
      document.getElementById('companionSwitcherBtn')?.setAttribute('aria-expanded', 'false');
    };
    item.appendChild(del);
    item.onclick = () => {
      // v1.3.3 P0-1：与建群同理，回复进行中不许切群
      if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再切群', false, null, 2800); return; }
      ui.cancelPendingSendBurst?.();
      if (typeof stopGroupReply === 'function') stopGroupReply();
      runtime.state.activeGroupId = g.id;
      scheduleSave();
      menuEl.classList.remove('show');
      document.getElementById('companionSwitcherBtn')?.setAttribute('aria-expanded', 'false');
      renderGroupBar();
      renderBranchBar();
      _hooks.renderHeader?.();
      renderGroupChatMessages();
    };
    menuEl.appendChild(item);
  }
}

export function openGroupCreateModal() {
  const modal = document.getElementById('groupCreateModal');
  const picker = document.getElementById('groupMemberPicker');
  const nameIn = document.getElementById('groupNameInput');
  if (!modal || !picker) return;
  if (nameIn) nameIn.value = '';
  picker.innerHTML = '';
  const chars = runtime.state.characters || [];
  for (const c of chars) {
    const label = document.createElement('label');
    label.className = 'mem-item';
    label.style.cursor = 'pointer';
    label.innerHTML = `<input type="checkbox" value="${escapeHtml(c.id)}" style="width:16px;height:16px;accent-color:var(--blue);" /> <span style="font-weight:600;">${escapeHtml(c.name)}</span>`;
    picker.appendChild(label);
  }
  modal.classList.add('show');
}

// ---- Emotion Avatar Settings Sync ----
function renderEmotionAvatarThumbs(char) {
  if (!char) return;
  const map = { happy: 'emoThumbHappy', sad: 'emoThumbSad', shy: 'emoThumbShy', angry: 'emoThumbAngry' };
  const fallbackIcon = { happy: 'smile', sad: 'sad', shy: 'smile', angry: 'sad' };
  for (const [k, elId] of Object.entries(map)) {
    const thumb = document.getElementById(elId);
    if (!thumb) continue;
    const ref = char.emotionAvatars?.[k] || '';
    if (ref) {
      thumb.textContent = '';
      bindMediaBgToEl(thumb, ref);
    } else {
      thumb.style.backgroundImage = '';
      thumb.innerHTML = getIconSvg(fallbackIcon[k]);
    }
  }
}

export function syncSettingsV1Controls() {
  const s = runtime.state.settings || {};
  const char = getActiveCharacter();

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = val;
    if (el.type === 'range') syncRangeTrackPct(el);
  };
  const setChk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = Boolean(val); };
  const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };

  setChk('cfgAutoBackup', s.autoBackup !== false);
  setChk('cfgHaptics', s.hapticsEnabled !== false);
  syncSegmentedControl('cfgFontFamily', s.fontFamily || 'system');
  setVal('cfgFontSize', s.fontSize || 15);
  setTxt('fontSizeVal', `${s.fontSize || 15}px`);
  setVal('cfgLineHeight', s.lineHeight || 1.58);
  setTxt('lineHeightVal', String(s.lineHeight || 1.58));
  setVal('cfgWallOpacity', s.wallpaperOpacity ?? 0.42);
  setTxt('wallOpacityVal', `${Math.round((s.wallpaperOpacity ?? 0.42) * 100)}%`);
  setVal('cfgWallBlur', s.wallpaperBlur || 0);
  setTxt('wallBlurVal', `${s.wallpaperBlur || 0}px`);
  setVal('cfgBubbleOpacity', s.bubbleOpacity ?? 0.94);
  setTxt('bubbleOpacityVal', `${Math.round((s.bubbleOpacity ?? 0.94) * 100)}%`);

  if (char) {
    setVal('cfgCharImageStyle', char.imageStyleAnchor || '');
    setVal('cfgCharImageModel', char.imageModel || '');
    document.getElementById('cfgCharImageModel').dataset.baseArch = char.imageBaseArch || '';
    setVal('cfgCharImageTriggerWord', char.imageModel ? (char.imageTriggerWord || '') : '');
    const charTriggerEl = document.getElementById('cfgCharImageTriggerWord');
    if (charTriggerEl) charTriggerEl.dataset.userEdited = '0';
    const charTriggerField = document.getElementById('charImageTriggerField');
    if (charTriggerField) charTriggerField.style.display = char.imageModel ? 'block' : 'none';
    const pickLoraBtn = document.getElementById('pickCharMsLoraBtn');
    if (pickLoraBtn) pickLoraBtn.style.display = s.imgProvider === 'modelscope' ? 'inline-flex' : 'none';
    // v1.4.0 角色专属音色（写回在保存流程里统一处理）
    setVal('cfgCharVoiceId', char.voiceId || '');
    const ov = char.modelOverride || {};
    setChk('cfgCharModelOverride', Boolean(ov.enabled));
    setVal('cfgCharModelBaseUrl', ov.baseUrl || '');
    setVal('cfgCharModelApiKey', ov.apiKey || '');
    setVal('cfgCharModelName', ov.model || '');
    const fields = document.getElementById('charModelOverrideFields');
    if (fields) fields.style.display = ov.enabled ? 'block' : 'none';

    renderEmotionAvatarThumbs(char);
  }
}

export function readSettingsV1Controls() {
  const s = runtime.state.settings || {};
  const char = getActiveCharacter();
  const getVal = id => document.getElementById(id)?.value;
  const getChk = id => Boolean(document.getElementById(id)?.checked);

  if (document.getElementById('cfgAutoBackup')) s.autoBackup = getChk('cfgAutoBackup');
  if (document.getElementById('cfgHaptics')) s.hapticsEnabled = getChk('cfgHaptics');
  if (document.getElementById('cfgFontFamily')) s.fontFamily = getVal('cfgFontFamily') || 'system';
  if (document.getElementById('cfgFontSize')) s.fontSize = Number(getVal('cfgFontSize')) || 15;
  if (document.getElementById('cfgLineHeight')) s.lineHeight = Number(getVal('cfgLineHeight')) || 1.58;
  if (document.getElementById('cfgWallOpacity')) s.wallpaperOpacity = Number(getVal('cfgWallOpacity') ?? 0.42);
  if (document.getElementById('cfgWallBlur')) s.wallpaperBlur = Number(getVal('cfgWallBlur') || 0);
  if (document.getElementById('cfgBubbleOpacity')) s.bubbleOpacity = Number(getVal('cfgBubbleOpacity') ?? 0.94);

  applyTypographyAndWallpaperVars();
}

export function initV1Features(hooks = {}) {
  _hooks = hooks;
  applyTypographyAndWallpaperVars();
  renderBranchBar();
  renderGroupBar();
  renderMomentsView();

  // Floating message popover backdrop dismiss
  document.getElementById('msgPopoverBackdrop')?.addEventListener('click', e => {
    if (e.target.id === 'msgPopoverBackdrop' && (Date.now() - _popoverOpenedAt > 350)) {
      e.currentTarget.classList.remove('show');
      detachPopoverWatch();
    }
  });
  for (const mid of ['ambientModal', 'milestonesModal', 'branchModal', 'groupCreateModal']) {
    document.getElementById(mid)?.addEventListener('click', e => {
      if (e.target.id === mid) e.currentTarget.classList.remove('show');
    });
  }

  // Ambient Soundscape bindings
  document.getElementById('ambientBtn')?.addEventListener('click', () => {
    renderAmbientUI();
    document.getElementById('ambientModal')?.classList.add('show');
  });
  document.getElementById('closeAmbientBtn')?.addEventListener('click', () => {
    document.getElementById('ambientModal')?.classList.remove('show');
  });
  document.getElementById('ambientVolSlider')?.addEventListener('input', e => {
    syncRangeTrackPct(e.target);
    const v = Number(e.target.value) || 0.35;
    runtime.state.settings.ambientVolume = v;
    const lbl = document.getElementById('ambientVolVal');
    if (lbl) lbl.textContent = `${Math.round(v * 100)}%`;
    setAmbientVolume(v);
    scheduleSave();
  });
  document.getElementById('ambientTimerSelect')?.addEventListener('change', e => {
    const raw = Number(e.target.value);
    runtime.state.settings.ambientTimerMin = Number.isFinite(raw) && AMBIENT_TIMER_OPTIONS.has(raw) ? raw : 0;
    const mins = syncAmbientControlsFromState();
    setAmbientTimer(mins, () => renderAmbientUI());
    scheduleSave();
  });

  // Milestones bindings
  document.getElementById('openMilestonesBtn')?.addEventListener('click', () => {
    renderMilestonesModal();
    document.getElementById('milestonesModal')?.classList.add('show');
  });
  document.getElementById('closeMilestonesBtn')?.addEventListener('click', () => {
    document.getElementById('milestonesModal')?.classList.remove('show');
  });
  document.getElementById('msAddBtn')?.addEventListener('click', () => {
    const title = document.getElementById('msTitleInput')?.value?.trim() || '';
    if (!title) return;
    addMilestone(getActiveCharacter(), { title, date: todayKey() });
    document.getElementById('msTitleInput').value = '';
    renderMilestonesModal();
    hapticLight();
  });

  // Memoir HTML Export binding
  document.getElementById('exportMemoirBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('exportMemoirBtn');
    const char = getActiveCharacter();
    if (!char || !btn) return;
    btn.disabled = true;
    // v1.4.0：宫格按钮内是 icon+label 两段结构，只改 label，别把整块 innerHTML 冲掉
    const memoirLabel = btn.querySelector('.ag-label');
    if (memoirLabel) memoirLabel.textContent = '生成中…';
    else btn.textContent = '正在生成…';
    try {
      flushActiveCharToList();
      const res = await exportMemoirFile(char, {
        userName: runtime.state.settings.userName || '我'
      });
      hapticSuccess();
      showWarn(`电子回忆录已导出：${res.path || res.fileName}`, true, null, 4000);
    } catch (err) {
      showWarn(`导出回忆录失败：${err.message || '未知错误'}`);
    } finally {
      btn.disabled = false;
      if (memoirLabel) memoirLabel.textContent = '回忆录';
      else btn.textContent = '导出回忆录 (HTML)';
    }
  });

  // Moments button
  document.getElementById('publishMomentNowBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('publishMomentNowBtn');
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = '发布中…';
    const res = await publishMomentForChar(runtime.state.activeCharId, { force: true });
    btn.disabled = false;
    btn.textContent = '发一条新动态';
    if (res.ok) {
      renderMomentsView();
      hapticSuccess();
    } else {
      showWarn(res.reason === 'no_api' ? '请先配置对话 API Key 与模型' : '动态生成失败，请稍后重试');
    }
  });

  // Branch modal bindings
  document.getElementById('openBranchModalBtn')?.addEventListener('click', () => {
    if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再管理分支', false, null, 2800); return; }
    renderBranchModal();
    document.getElementById('branchModal')?.classList.add('show');
  });
  document.getElementById('closeBranchBtn')?.addEventListener('click', () => {
    document.getElementById('branchModal')?.classList.remove('show');
  });

  // Group chat modal & bar bindings
  document.getElementById('closeGroupCreateBtn')?.addEventListener('click', () => {
    document.getElementById('groupCreateModal')?.classList.remove('show');
  });
  document.getElementById('confirmCreateGroupBtn')?.addEventListener('click', () => {
    // v1.3.3 P0-1：回复进行中切群/建群会让正在流式渲染的那条回复失去落脚点
    if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再建群', false, null, 2800); return; }
    ui.cancelPendingSendBurst?.();
    const checked = [...document.querySelectorAll('#groupMemberPicker input[type="checkbox"]:checked')].map(i => i.value);
    const name = document.getElementById('groupNameInput')?.value?.trim() || '';
    try {
      const grp = createGroupChat(name, checked);
      runtime.state.activeGroupId = grp.id;
      scheduleSave({ store: 'groups' });
      document.getElementById('groupCreateModal')?.classList.remove('show');
      renderGroupBar();
      renderBranchBar();
      _hooks.renderHeader?.();
      renderGroupChatMessages();
      hapticSuccess();
    } catch (err) {
      showWarn(err.message || '建群失败');
    }
  });
  document.getElementById('exitGroupBtn')?.addEventListener('click', () => {
    stopGroupReply();
    runtime.state.activeGroupId = '';
    scheduleSave({ store: 'meta' });
    renderGroupBar();
    renderBranchBar();
    _hooks.renderHeader?.();
    _hooks.renderChat?.();
  });
  document.getElementById('groupNextSpeakerBtn')?.addEventListener('click', async () => {
    const grp = getActiveGroup();
    if (!grp || runtime.isBusy || runtime.storageDegraded || runtime.libraryMutationBusy) return;
    const speakers = selectGroupSpeakers(grp, '', 1);
    if (!speakers.length) return;
    const btn = document.getElementById('groupNextSpeakerBtn');
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const myToken = (runtime.groupReplyToken || 0) + 1;
    runtime.groupReplyToken = myToken;
    runtime.isBusy = true;
    runtime.replyAbortRequested = false;
    runtime.groupAbortController = controller;
    _hooks.setBusySendBtn?.(true);
    _hooks.setTyping?.(true, `${speakers[0].name} 正在输入…`);
    if (btn) btn.textContent = `${speakers[0].name} 接话中…`;
    try {
      await generateGroupMemberReply(grp, speakers[0].id, { signal: controller?.signal || null });
      renderGroupChatMessages();
    } catch (err) {
      if (err?.name !== 'AbortError' && !controller?.signal.aborted) showWarn(err.message || '接话失败');
    } finally {
      if (myToken === runtime.groupReplyToken) {
        try { _hooks.setTyping?.(false); } catch {}
        try { _hooks.setBusySendBtn?.(false); } catch {}
        runtime.isBusy = false;
        runtime.groupAbortController = null;
        runtime.replyAbortRequested = false;
        void maybeRememberGroupFun(grp).catch(() => {});
      }
      if (btn) btn.innerHTML = `${getIconSvg('chevronRight')} 让下一位接话`;
    }
  });

  // Archive Calendar bindings
  document.getElementById('toggleArchiveCalBtn')?.addEventListener('click', () => {
    const panel = document.getElementById('archiveCalPanel');
    if (!panel) return;
    const show = panel.style.display === 'none';
    panel.style.display = show ? 'block' : 'none';
    if (show) renderArchiveCalendar();
  });
  document.getElementById('archiveCalPrevBtn')?.addEventListener('click', () => {
    _calMonth--;
    if (_calMonth < 0) { _calMonth = 11; _calYear--; }
    renderArchiveCalendar();
  });
  document.getElementById('archiveCalNextBtn')?.addEventListener('click', () => {
    _calMonth++;
    if (_calMonth > 11) { _calMonth = 0; _calYear++; }
    renderArchiveCalendar();
  });

  // Emotion Avatar 4-slot uploader
  const emoInput = document.getElementById('emoAvatarInput');
  document.querySelectorAll('#emoAvatarGrid .emo-slot-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      _activeEmoSlot = btn.dataset.emo || 'happy';
      if (emoInput) emoInput.click();
    });
  });
  emoInput?.addEventListener('change', async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.type) || file.size > 20 * 1024 * 1024) { showWarn('请选择 20 MB 以内的本地图片'); return; }
    const char = getActiveCharacter();
    if (!char) return;
    const targetCharId = char.id;
    const targetSlot = _activeEmoSlot;
    const targetStateRef = runtime.state;
    const targetLibEpoch = runtime.libraryEpoch || 0;
    const opSeq = ++_emoAvatarOpSeq;
    const targetKey = `${targetLibEpoch}:${targetCharId}:${targetSlot}`;
    _latestEmoAvatarOpBySlot.set(targetKey, opSeq);
    const isCurrentUpload = () => (
      runtime.state === targetStateRef &&
      (runtime.libraryEpoch || 0) === targetLibEpoch &&
      _latestEmoAvatarOpBySlot.get(targetKey) === opSeq &&
      (runtime.state.characters || []).some(c => c && c.id === targetCharId)
    );
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      if (!isCurrentUpload()) return;
      const compact = await compressImageSrcToJpeg(dataUrl, 360, 0.82);
      if (!isCurrentUpload()) return;
      const ref = await saveMediaFromDataUrl(compact);
      if (!isCurrentUpload()) {
        await cleanupUnreferencedEmotionMedia(ref, targetStateRef);
        return;
      }
      const destChar = (runtime.state.characters || []).find(c => c && c.id === targetCharId);
      if (!destChar) {
        await cleanupUnreferencedEmotionMedia(ref, targetStateRef);
        return;
      }
      if (!destChar.emotionAvatars) destChar.emotionAvatars = { happy: '', sad: '', shy: '', angry: '' };
      destChar.emotionAvatars[targetSlot] = ref;
      scheduleSave({ charId: targetCharId });
      if (runtime.state.activeCharId === targetCharId) {
        renderEmotionAvatarThumbs(destChar);
        _hooks.renderHeader?.();
      }
      hapticLight();
    } catch {
      if (isCurrentUpload()) showWarn('情绪头像读取失败');
    }
  });

  // Character model override toggle + live typography slider previews
  const charImgModelEl = document.getElementById('cfgCharImageModel');
  const charImgTriggerEl = document.getElementById('cfgCharImageTriggerWord');
  const syncCharTriggerFieldUI = () => {
    const field = document.getElementById('charImageTriggerField');
    const hasModel = Boolean(charImgModelEl?.value?.trim());
    if (field) field.style.display = hasModel ? 'block' : 'none';
    if (!hasModel && charImgTriggerEl) {
      charImgTriggerEl.value = '';
      charImgTriggerEl.dataset.userEdited = '0';
    }
  };
  charImgModelEl?.addEventListener('input', () => { charImgModelEl.dataset.baseArch = ''; invalidateModelScopeTriggerFill(charImgTriggerEl); if (charImgTriggerEl) charImgTriggerEl.value = ''; syncCharTriggerFieldUI(); });
  charImgModelEl?.addEventListener('change', syncCharTriggerFieldUI);
  charImgTriggerEl?.addEventListener('input', () => {
    if (charImgTriggerEl) charImgTriggerEl.dataset.userEdited = '1';
  });
  document.getElementById('pickCharMsLoraBtn')?.addEventListener('click', () => {
    const startCharId = runtime.state.activeCharId;
    const startEpoch = runtime.libraryEpoch || 0;
    const startSessionToken = runtime.profileSessionToken || 0;
    const startState = runtime.state;
    openModelScopeMarket({
      currentModel: charImgModelEl?.value?.trim() || '',
      title: '选择角色专属模型 / LoRA',
      onSelect: (repoId, item) => {
        if (runtime.state !== startState || runtime.state.activeCharId !== startCharId || (runtime.libraryEpoch || 0) !== startEpoch || (runtime.profileSessionToken || 0) !== startSessionToken) return;
        if (charImgModelEl) charImgModelEl.dataset.baseArch = getModelScopeSelectionMetadata(repoId, item).baseArch;
        if (charImgModelEl) charImgModelEl.value = repoId;
        syncCharTriggerFieldUI();
        fillTriggerWordsForSelection({
          repoId,
          listItem: item,
          modelInput: charImgModelEl,
          triggerInput: charImgTriggerEl,
          shouldCommit: () => (
            runtime.state.activeCharId === startCharId &&
            (runtime.libraryEpoch || 0) === startEpoch &&
            (runtime.profileSessionToken || 0) === startSessionToken &&
            Boolean(document.getElementById('companionHomeModal')?.classList?.contains('show'))
          ),
          onFilled: tw => {
            showWarn(`已自动填入触发词：${tw}`, true, null, 2200);
          }
        });
      }
    });
  });
  document.getElementById('cfgCharModelOverride')?.addEventListener('change', e => {
    const box = document.getElementById('charModelOverrideFields');
    if (box) box.style.display = e.target.checked ? 'block' : 'none';
  });
  const liveSliders = [
    ['cfgFontSize', 'fontSizeVal', v => `${v}px`],
    ['cfgLineHeight', 'lineHeightVal', v => String(v)],
    ['cfgWallOpacity', 'wallOpacityVal', v => `${Math.round(Number(v) * 100)}%`],
    ['cfgWallBlur', 'wallBlurVal', v => `${v}px`],
    ['cfgBubbleOpacity', 'bubbleOpacityVal', v => `${Math.round(Number(v) * 100)}%`]
  ];
  for (const [inId, valId, fmt] of liveSliders) {
    const sliderEl = document.getElementById(inId);
    if (sliderEl) syncRangeTrackPct(sliderEl);
    sliderEl?.addEventListener('input', e => {
      syncRangeTrackPct(e.target);
      const lbl = document.getElementById(valId);
      if (lbl) lbl.textContent = fmt(e.target.value);
      previewTypographyAndWallpaperFromControls();
    });
  }
  document.getElementById('cfgFontFamily')?.addEventListener('change', () => previewTypographyAndWallpaperFromControls());
}
