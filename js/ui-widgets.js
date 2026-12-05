import { runtime, flushActiveCharToList, scheduleSave, showWarn } from './state.js';
import { escapeHtml } from './utils.js';
import { BOARD_PRESET_WIDGETS } from './presets.js';
import { buildWidgetSrcdoc } from './widget-context.js';
import { ui, registerUI } from './ui-bridge.js';
import { getIconSvg } from './ui-icons.js';
import { showConfirm } from './ui-dialog.js';

const widgetEmitTimestamps = new Map();
const iframeMetaMap = new WeakMap();
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
let widgetMenuListenersBound = false;

function hashWidgetHtml(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function setWidgetFrameDocument(iframe, widget) {
  const meta = iframeMetaMap.get(iframe);
  if (!meta || !widget) return;
  const state = meta.stateRef;
  iframe.srcdoc = buildWidgetSrcdoc(widget, state.widgetStates, state.settings.theme || 'claude');
}

export function closeWidgetMenus(restoreFocus = false) {
  const menus = [...document.querySelectorAll('.widget-actions[open]')];
  const focusMenu = restoreFocus
    ? menus.find(menu => menu.contains(document.activeElement)) || menus[0]
    : null;
  menus.forEach(menu => { menu.open = false; });
  focusMenu?.querySelector('summary')?.focus({ preventScroll: true });
  return menus.length > 0;
}

export function renderWidgets(forceReloadIds = null) {
  closeWidgetMenus();
  const state = runtime.state;
  const widgetList = document.getElementById('widgetList');
  const widgetCount = document.getElementById('widgetCount');
  widgetCount.textContent = state.widgets.length ? String(state.widgets.length) : '';
  const createPanel = document.getElementById('boardCreatePanel');
  if (createPanel) {
    const owner = `${runtime.libraryEpoch || 0}:${state.activeCharId || ''}`;
    const hasWidgets = String(state.widgets.length > 0);
    if (createPanel.dataset.owner !== owner || createPanel.dataset.hasWidgets !== hasWidgets) {
      createPanel.open = !state.widgets.length;
      if (!createPanel.open && createPanel.contains(document.activeElement)) {
        createPanel.querySelector('summary').focus({ preventScroll: true });
      }
    }
    createPanel.dataset.owner = owner;
    createPanel.dataset.hasWidgets = hasWidgets;
  }

  if (!state.widgets.length) {
    runtime.iframeRegistry.clear();
    const homeName = `${state.settings.name || '伴侣'}的家`;
    widgetList.innerHTML = `
      <div class="empty-board">
        <div style="width:28px;height:28px;margin:0 auto 12px;">${getIconSvg('home')}</div>
        <div style="font-size:14px;color:var(--text);font-weight:600;margin-bottom:4px;">${escapeHtml(homeName)}里还是空的</div>
        <div style="font-size:12px;">在上方直接添加模板，或让伴侣帮你制作一个小组件</div>
      </div>`;
    return;
  }

  const themeKey = state.settings.theme || 'claude';
  const existingCards = new Map();
  widgetList.querySelectorAll('.widget-card[data-widget-card]').forEach(el => {
    existingCards.set(el.dataset.widgetCard, el);
  });
  const emptyEl = widgetList.querySelector('.empty-board');
  if (emptyEl) emptyEl.remove();

  const activeIds = new Set(state.widgets.map(w => w.id));
  for (const [oldId, el] of existingCards.entries()) {
    if (!activeIds.has(oldId)) {
      el.remove();
      runtime.iframeRegistry.delete(oldId);
      existingCards.delete(oldId);
    }
  }

  const forceSet = forceReloadIds instanceof Set ? forceReloadIds : new Set();

  state.widgets.forEach((w, idx) => {
    const htmlStr = String(w.html || '');
    const sig = `${runtime.state.activeCharId || ''}::${runtime.widgetRenderEpoch || 0}::${themeKey}::${w.title}::${htmlStr.length}::${hashWidgetHtml(htmlStr)}`;
    let card = existingCards.get(w.id);
    const needRebuild = !card || card.dataset.widgetSig !== sig || forceSet.has(w.id);

    if (needRebuild) {
      if (card) card.remove();
      card = document.createElement('div');
      card.className = 'widget-card';
      card.dataset.widgetCard = w.id;
      card.dataset.widgetSig = sig;
      card.innerHTML = `
        <div class="widget-head">
          <div class="widget-title-wrap">
            <span class="widget-dot"></span>
            <span class="widget-title">${escapeHtml(w.title)}</span>
          </div>
          <details class="widget-actions">
            <summary class="widget-more-btn" aria-label="组件操作">更多</summary>
            <div class="widget-action-menu">
              <button type="button" class="mini-btn" data-act="up" title="上移" style="display:${idx > 0 ? 'inline-block' : 'none'}">上移</button>
              <button type="button" class="mini-btn" data-act="code" title="查看源码">查看源码</button>
              <button type="button" class="mini-btn" data-act="reload" title="刷新组件">刷新组件</button>
              <button type="button" class="mini-btn danger" data-act="del" title="移除组件">移除组件</button>
            </div>
          </details>
        </div>`;

      const iframe = document.createElement('iframe');
      iframe.className = 'widget-frame';
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.style.height = (w.height || 200) + 'px';
      iframeMetaMap.set(iframe, {
        stateRef: state,
        renderEpoch: runtime.widgetRenderEpoch || 0,
        charId: state.activeCharId || ''
      });
      setWidgetFrameDocument(iframe, w);
      card.appendChild(iframe);
      runtime.iframeRegistry.set(w.id, iframe);

      card.querySelector('[data-act="up"]').onclick = () => {
        closeWidgetMenus();
        const st = runtime.state;
        const curIdx = st.widgets.findIndex(item => item.id === w.id);
        if (curIdx > 0) {
          const [item] = st.widgets.splice(curIdx, 1);
          st.widgets.splice(curIdx - 1, 0, item);
          scheduleSave();
          // 搬动 iframe 会按旧文档重载并丢失实时界面；只重建这一张卡，直接用当前保存状态。
          renderWidgets(new Set([w.id]));
        }
      };
      card.querySelector('[data-act="code"]').onclick = () => {
        closeWidgetMenus();
        ui.openCodeModal?.(w);
      };
      card.querySelector('[data-act="reload"]').onclick = () => {
        closeWidgetMenus();
        card.querySelector('.widget-err-bar')?.remove();
        setWidgetFrameDocument(iframe, w);
      };
      card.querySelector('[data-act="del"]').onclick = async () => {
        closeWidgetMenus();
        const st = runtime.state, charId = st.activeCharId;
        if (!await showConfirm({ title: '移除小组件', message: `移除「${w.title}」及其保存的数据？`, confirmText: '移除', danger: true })) return;
        if (runtime.state !== st || st.activeCharId !== charId || runtime.storageDegraded) return;
        st.widgets = st.widgets.filter(item => item.id !== w.id);
        delete st.widgetStates[w.id];
        scheduleSave();
        renderWidgets();
      };
    } else {
      const upBtn = card.querySelector('[data-act="up"]');
      if (upBtn) upBtn.style.display = idx > 0 ? 'inline-block' : 'none';
    }

    const currentAtPos = widgetList.children[idx];
    if (currentAtPos !== card) {
      widgetList.insertBefore(card, currentAtPos || null);
    }
  });
}

export function enqueueWidgetEvent(eventText) {
  runtime.pendingEventQueue.push(eventText);
  clearTimeout(runtime.eventFlushTimer);
  runtime.eventFlushTimer = setTimeout(flushWidgetEvents, 550);
}

export function flushWidgetEvents() {
  // v1.3.3 P0-1：群聊态下的 chatScroll 归 renderGroupChatMessages 管，看板事件触发的
  // 1:1 回复没有可落脚的 DOM。这里直接不消费队列（事件保留），等回到私聊再发。
  if (runtime.isBusy || runtime.state.activeGroupId || !runtime.pendingEventQueue.length) return;
  const batch = runtime.pendingEventQueue.splice(0, runtime.pendingEventQueue.length);
  const summary = batch.length === 1
    ? batch[0]
    : batch.map((t, i) => `${i + 1}. ${t}`).join('；');
  ui.triggerCompanionReply?.(
    `[系统通知：用户刚刚在你们的看板组件里互动了——${summary}。请用自然亲密的伴侣口吻简短回应，不要重复创建组件。]`,
    true
  );
}


export function applyBoardOperations(boardOps) {
  if (!Array.isArray(boardOps) || !boardOps.length) return false;
  const state = runtime.state;
  let changed = false;
  const modifiedWidgetIds = new Set();

  const findTodoWidget = () => state.widgets.find(item => {
    if (!item) return false;
    if (item.title === BOARD_PRESET_WIDGETS.todo.title) return true;
    return /清单|todo/i.test(item.title || '') && Array.isArray(state.widgetStates[item.id]?.items);
  });

  const ensureTodoWidget = () => {
    let w = findTodoWidget();
    if (!w) {
      const tpl = BOARD_PRESET_WIDGETS.todo;
      w = {
        id: 'w_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        title: tpl.title,
        height: tpl.height,
        createdAt: Date.now(),
        html: tpl.html
      };
      state.widgets.unshift(w);
    }
    if (!state.widgetStates[w.id] || !Array.isArray(state.widgetStates[w.id].items)) {
      state.widgetStates[w.id] = {
        items: [
          { t: '一起看场电影', d: false },
          { t: '今晚按时睡觉', d: false }
        ]
      };
    }
    return { w, items: state.widgetStates[w.id].items };
  };

  for (const opObj of boardOps) {
    if (!opObj || !opObj.op) continue;
    if (opObj.op === 'widget_patch' ? !opObj.key : !opObj.text) continue;
    if (opObj.op === 'todo_add') {
      const { w, items } = ensureTodoWidget();
      const clean = opObj.text.trim().slice(0, 48);
      if (clean && !items.some(it => it && String(it.t || '').trim() === clean)) {
        items.unshift({ t: clean, d: false });
        if (items.length > 40) items.length = 40;
        modifiedWidgetIds.add(w.id);
        changed = true;
      }
    } else if (opObj.op === 'todo_done') {
      const w = findTodoWidget();
      const items = w ? state.widgetStates[w.id]?.items : null;
      if (Array.isArray(items)) {
        const kw = opObj.text.trim().toLowerCase();
        const hit = items.find(it => it && !it.d && String(it.t || '').toLowerCase().includes(kw));
        if (hit) {
          hit.d = true;
          modifiedWidgetIds.add(w.id);
          changed = true;
        }
      }
    } else if (opObj.op === 'widget_patch' && opObj.key) {
      const titleKw = String(opObj.title || '').trim().toLowerCase();
      const targetWidget = titleKw
        ? state.widgets.find(item => item && (String(item.title || '').toLowerCase() === titleKw || String(item.title || '').toLowerCase().includes(titleKw)))
        : null;
      if (targetWidget && !FORBIDDEN_KEYS.has(String(targetWidget.id))) {
        const cur = (Object.prototype.hasOwnProperty.call(state.widgetStates, targetWidget.id)
          && state.widgetStates[targetWidget.id]
          && typeof state.widgetStates[targetWidget.id] === 'object')
          ? state.widgetStates[targetWidget.id]
          : (state.widgetStates[targetWidget.id] = {});
        const keyName = String(opObj.key).trim().slice(0, 32);
        if (!keyName || FORBIDDEN_KEYS.has(keyName)) continue;
        const deltaNum = Number(opObj.delta);
        if (opObj.delta !== undefined && !Number.isNaN(deltaNum)) {
          const prevVal = Object.prototype.hasOwnProperty.call(cur, keyName) ? cur[keyName] : 0;
          cur[keyName] = (Number(prevVal) || 0) + deltaNum;
        } else if (opObj.value !== undefined) {
          const rawVal = String(opObj.value).trim();
          const asNum = Number(rawVal);
          if (rawVal === 'true') cur[keyName] = true;
          else if (rawVal === 'false') cur[keyName] = false;
          else if (rawVal !== '' && !Number.isNaN(asNum)) cur[keyName] = asNum;
          else cur[keyName] = rawVal.slice(0, 120);
        }
        modifiedWidgetIds.add(targetWidget.id);
        changed = true;
      }
    }
  }

  if (changed) {
    flushActiveCharToList();
    renderWidgets(modifiedWidgetIds);
    scheduleSave({ charId: state.activeCharId });
  }
  return changed;
}

export function initWidgetBoard() {
  registerUI({ renderWidgets, closeWidgetMenus, enqueueWidgetEvent, flushWidgetEvents, applyBoardOperations });

  if (!widgetMenuListenersBound) {
    widgetMenuListenersBound = true;
    document.addEventListener('click', e => {
      const summary = e.target.closest?.('.widget-actions > .widget-more-btn');
      if (summary) {
        // 在原生展开前关闭旧菜单，避免异步 toggle 竞争。
        if (!summary.parentElement.open) closeWidgetMenus();
        return;
      }
      if (!e.target.closest?.('.widget-actions')) closeWidgetMenus();
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && closeWidgetMenus(true)) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  }

  window.addEventListener('message', e => {
    const data = e.data;
    if (!data || typeof data !== 'object' || !data.widgetId) return;
    const registeredIframe = runtime.iframeRegistry.get(data.widgetId);
    if (!registeredIframe || e.source !== registeredIframe.contentWindow) return;
    const state = runtime.state;
    const frameMeta = iframeMetaMap.get(registeredIframe);
    if (frameMeta && (frameMeta.stateRef !== state || frameMeta.renderEpoch !== (runtime.widgetRenderEpoch || 0) || frameMeta.charId !== (state.activeCharId || ''))) {
      return;
    }

    if (data.type === 'loom:resize' && typeof data.height === 'number') {
      registeredIframe.style.height = Math.max(110, Math.min(680, data.height)) + 'px';
    } else if (data.type === 'loom:saveState') {
      try {
        const serialized = JSON.stringify(data.state ?? {});
        if (serialized.length > 65536) {
          showWarn('小组件保存的数据太大，已跳过保存');
          return;
        }
        state.widgetStates[data.widgetId] = JSON.parse(serialized);
        scheduleSave({ charId: state.activeCharId });
      } catch {}
    } else if (data.type === 'loom:emit' && data.message) {
      const targetWidget = state.widgets.find(w => w.id === data.widgetId);
      if (!targetWidget) return;
      const now = Date.now();
      const stamps = (widgetEmitTimestamps.get(data.widgetId) || []).filter(ts => now - ts < 10000);
      if (stamps.length >= 5) return;
      stamps.push(now);
      widgetEmitTimestamps.set(data.widgetId, stamps);
      // v1.5.0 P2-2：title 必须取宿主的 targetWidget.title，不信任 iframe 伪造的 title
      const eventText = `在「${targetWidget.title || '小组件'}」中：${String(data.message).slice(0, 200)}`;
      ui.appendChatMessage?.({ role: 'event', text: eventText });
      scheduleSave({ charId: state.activeCharId });

      if (state.settings.autoReact) {
        enqueueWidgetEvent(eventText);
      }
    } else if (data.type === 'loom:error' && data.message) {
      const message = String(data.message || '').slice(0, 160);
      const card = registeredIframe.closest?.('.widget-card') || null;
      const targetWidget = state.widgets.find(w => w.id === data.widgetId);
      if (card && targetWidget && !card.querySelector('.widget-err-bar')) {
        const bar = document.createElement('div');
        bar.className = 'widget-err-bar';
        bar.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${getIconSvg('zap')} 运行出错：${escapeHtml(message)}</span><button type="button" class="widget-err-fix">让 TA 修好</button>`;
        bar.querySelector('.widget-err-fix').onclick = () => {
          if (runtime.isBusy) return;
          if (runtime.state.activeGroupId) {
            ui.switchCharacter?.(runtime.state.activeCharId);
          }
          ui.switchPage?.(0);
          ui.handleSend?.(`小组件「${targetWidget.title}」运行报错了（${message}），请直接输出修复后的完整 <WIDGET title="${targetWidget.title}" replace="${targetWidget.title}"> 代码帮我修好。`);
        };
        card.appendChild(bar);
      }
    }
  });

  document.getElementById('boardTplBar')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-board-tpl]');
    if (!btn) return;
    const tpl = BOARD_PRESET_WIDGETS[btn.dataset.boardTpl];
    if (!tpl) return;
    const state = runtime.state;
    const existing = state.widgets.find(w => w.title === tpl.title);
    if (existing) {
      showWarn(`${state.settings.name || '家里'}已经有「${tpl.title}」啦`, true, null, 1800);
      return;
    }
    state.widgets.unshift({
      id: 'w_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      title: tpl.title,
      height: tpl.height,
      createdAt: Date.now(),
      html: tpl.html
    });
    renderWidgets();
    scheduleSave({ charId: state.activeCharId });
    showWarn(`✓ 已挂载「${tpl.title}」`, true, null, 1800);
  });

  const askNewWidgetBtn = document.getElementById('askNewWidgetBtn');
  if (askNewWidgetBtn) {
    askNewWidgetBtn.onclick = () => {
      ui.switchPage?.(0);
      const chatInput = document.getElementById('chatInput');
      if (!chatInput) return;
      chatInput.value = '帮我现做一个';
      // v1.3.3 P0-8：不能紧跟着 switchPage 同步 focus。
      // 切页是 .track 的 translateX 动画（0.28s），动画途中聚焦会让浏览器为了「把输入框挪进视野」
      // 去滚动 visualViewport（offsetTop > 0），表现为顶栏被顶出屏幕、首条消息被状态栏裁掉。
      // 而 app.js 的归位逻辑在「焦点在输入框」时是故意不抢的（怕打断打字），所以没人把它拉回来。
      // 这里等动画结束再聚焦，并强制 preventScroll，最后主动归位一次。
      const focusInput = () => {
        try { chatInput.focus({ preventScroll: true }); } catch { chatInput.focus(); }
        // v1.4.2 R-05：原来这里补了两次 window.scrollTo(0,0)，但 html/body 是
        // overflow:hidden，没有滚动空间，属于空转；真正负责归位的是 app.js 的高度校正。
      };
      setTimeout(focusInput, 300);
    };
  }
}
