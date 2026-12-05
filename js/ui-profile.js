import { runtime, getActiveCharacter, flushActiveCharToList, scheduleSave, flushSaveNow, showWarn } from './state.js';
import { ui, registerUI } from './ui-bridge.js';
import { escapeHtml, todayKey } from './utils.js';
import { formatShortDate, pruneDailyLogs, buildDefaultSoulMd, buildDefaultUserMd } from './workspace.js';
import { curateCharacter, acceptMemoryProposal, undoMemoryMerge } from './curator.js';
import { forgetByKeyword } from './tools.js';
import { callUtilityLLM, getUtilityConfig } from './utility-llm.js';
import { getWorldbookEntries, upsertWorldbookEntry, deleteWorldbookEntry } from './worldbook.js';
import { renderMomentsView } from './ui-v1.js';
import { showConfirm } from './ui-dialog.js';
import { getIconSvg, hydrateIcons, initSegmentedControls, syncSegmentedControl } from './ui-icons.js';

let controller;
export function openCompanionHome(page = 'core') { return controller?.open(page); }
// Hardware-back contract: synchronous boolean means “this layer handled back”.
// Confirmation itself is asynchronous; callers must not mistake an unopened layer for a Promise.
export function closeCompanionHome(options = {}) {
  const shown = ['companionHomeModal','companionEditModal','characterCreateModal'].some(id => document.getElementById(id)?.classList.contains('show'));
  if (!shown) return false;
  const above = ['msMarketModal','archiveModal','milestonesModal','groupCreateModal','branchModal','imgLightbox','markdownEditorModal'].some(id => document.getElementById(id)?.classList.contains('show'));
  if (!options.force && above) return false;
  void controller?.close(options); return true;
}
export function openMarkdownEditor(kind = 'soul', options = {}) { return controller?.edit(kind, options); }
export function closeMarkdownEditor(options = {}) {
  if (!document.getElementById('markdownEditorModal')?.classList.contains('show')) return false;
  void controller?.closeEditor(options); return true;
}

export function initProfileUI(ctx, character) {
  const $ = ctx.$, home = $('companionHomeModal'), editorModal = $('markdownEditorModal'), textarea = $('markdownEditorInput');
  let homeCharId = '', homeFocus = null, editor = null, serial = 0, revision = 0, polishPrevious = null, wbEditing = null;
  let appearanceBaseline = '', characterListKey = '';
  const appearanceFingerprint = () => JSON.stringify([...home.querySelectorAll('[data-profile-pane="appearance"] input')].map(e => e.type === 'checkbox' ? e.checked : e.value));
  const canWrite = () => {
    if (runtime.storageDegraded || runtime.libraryMutationBusy || runtime.profileSaveBusy || ui.isPrivacyLocked?.()) { showWarn('当前无法写入，请先恢复存储或解锁'); return false; }
    if (runtime.isBusy || runtime.isDeliveringBubbles) { showWarn('TA 还在回复，请稍后再修改'); return false; }
    return true;
  };
  function owned(c, state, epoch) { return c === getActiveCharacter() && runtime.state === state && (runtime.libraryEpoch || 0) === epoch; }
  function invalidateMemoryWindow(id) {
    runtime.memoryResetEpoch = (runtime.memoryResetEpoch || 0) + 1;
    if (runtime.windowAnchorByChar instanceof Map) for (const key of [...runtime.windowAnchorByChar.keys()]) if (key === id || key.startsWith(`${id}@`)) runtime.windowAnchorByChar.delete(key);
    runtime.personaShiftPending = true;
  }
  function setPage(page) {
    const key = ['core','appearance','manage'].includes(page) ? page : 'core';
    home.querySelectorAll('[data-profile-tab]').forEach(b => {
      const active = b.dataset.profileTab === key; b.classList.toggle('active',active); b.setAttribute('aria-selected',String(active)); b.tabIndex = active ? 0 : -1;
    });
    home.querySelectorAll('[data-profile-pane]').forEach(p => { const active = p.dataset.profilePane === key; p.classList.toggle('active',active); p.hidden = !active; });
    if (key === 'manage') renderMomentsView();
  }
  function open(page = 'core') {
    if (ui.isPrivacyLocked?.()) return false;
    const c = getActiveCharacter(); if (!c) return false;
    if (!home.classList.contains('show') || homeCharId !== c.id) {
      homeFocus = document.activeElement; homeCharId = c.id;
      runtime.profileSessionToken = (runtime.profileSessionToken || 0) + 1;
      character.loadFromState(); appearanceBaseline = appearanceFingerprint(); resetWorldbook();
    }
    home.classList.add('show'); home.scrollTop = 0; setPage(typeof page === 'string' ? page : 'core'); refresh(); home.focus({preventScroll:true}); return true;
  }
  async function close({ force = false } = {}) {
    if (!force && $('companionEditModal').classList.contains('show')) { $('companionEditModal').classList.remove('show'); return true; }
    if (!force && $('characterCreateModal').classList.contains('show')) { character.setCompanionSubView('edit'); return true; }
    if (!force && appearanceBaseline && appearanceFingerprint() !== appearanceBaseline) {
      if (!await showConfirm({title:'放弃未保存的形象设置？',message:'上传的图片已保存，尚未保存的模型与画风草稿将被放弃。',confirmText:'放弃草稿',danger:true})) return false;
    }
    home.classList.remove('show'); $('companionEditModal').classList.remove('show'); $('characterCreateModal').classList.remove('show');
    character.bumpCharEditEpoch(); runtime.profileSessionToken = (runtime.profileSessionToken || 0) + 1;
    homeCharId = ''; homeFocus?.focus?.({preventScroll:true}); return true;
  }
  async function navigateCharacter(action) {
    if (!canWrite() || !home.classList.contains('show')) return false;
    const state = runtime.state, c = getActiveCharacter(), epoch = runtime.libraryEpoch || 0;
    const session = runtime.profileSessionToken;
    if (editor && !await closeEditor()) return false;
    if (!owned(c, state, epoch) || runtime.profileSessionToken !== session) return false;
    if (appearanceBaseline && appearanceFingerprint() !== appearanceBaseline) {
      const discard = await showConfirm({ title: '放弃未保存的装扮设置？', message: '切换或新建角色前，需要先放弃尚未保存的模型与画风草稿。已保存的图片不受影响。', confirmText: '放弃草稿', danger: true });
      if (!discard) return false;
    }
    if (!owned(c, state, epoch) || runtime.profileSessionToken !== session || !home.classList.contains('show') || !canWrite()) return false;
    character.loadFromState();
    appearanceBaseline = appearanceFingerprint();
    action();
    return true;
  }
  function renderCharacterList() {
    const state = runtime.state;
    const key = JSON.stringify([state.activeCharId, state.activeGroupId, state.characters.map(c => [c.id, c.name])]);
    if (key === characterListKey) return;
    characterListKey = key;
    const list = $('profileCharacterList'), fragment = document.createDocumentFragment();
    let activeButton;
    for (const c of state.characters) {
      const active = c.id === state.activeCharId && !state.activeGroupId;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'muse-character-chip' + (active ? ' active' : '');
      button.dataset.profileCharacter = c.id;
      button.setAttribute('aria-pressed', String(active));
      button.title = c.name || '未命名';
      const name = document.createElement('span');
      name.textContent = c.name || '未命名';
      button.append(name);
      if (active) {
        const mark = document.createElement('span');
        mark.dataset.icon = 'checkSquare';
        mark.setAttribute('aria-hidden', 'true');
        mark.innerHTML = getIconSvg('checkSquare');
        button.append(mark);
        activeButton = button;
      }
      fragment.append(button);
    }
    list.replaceChildren(fragment);
    if (activeButton && (activeButton.offsetLeft < list.scrollLeft || activeButton.offsetLeft + activeButton.offsetWidth > list.scrollLeft + list.clientWidth)) {
      list.scrollLeft = Math.max(0, activeButton.offsetLeft - (list.clientWidth - activeButton.offsetWidth) / 2);
    }
  }
  $('profileCharacterList').onclick = e => {
    const button = e.target.closest('[data-profile-character]');
    if (!button) return;
    const id = button.dataset.profileCharacter;
    if (id === runtime.state.activeCharId && !runtime.state.activeGroupId) return;
    void navigateCharacter(() => {
      if (character.switchCharacter(id)) {
        home.scrollTop = 0;
        [...$('profileCharacterList').querySelectorAll('[data-profile-character]')].find(b => b.dataset.profileCharacter === id)?.focus({ preventScroll: true });
      }
    });
  };
  $('profileNewCharacterBtn').onclick = () => navigateCharacter(() => character.setCompanionSubView('create'));
  function refresh() {
    if (!home.classList.contains('show')) return;
    const c = getActiveCharacter(); if (!c) return;
    if (homeCharId !== c.id) { homeCharId = c.id; runtime.profileSessionToken = (runtime.profileSessionToken || 0) + 1; resetWorldbook(); appearanceBaseline = appearanceFingerprint(); }
    $('companionHomeName').textContent = c.name;
    $('companionHomeStatus').innerHTML = `<span class="heart-pill">${getIconSvg('heart')}${Math.round(Number(runtime.state.affection ?? c.affection) || 0)} 亲密度</span><span aria-hidden="true">·</span><span class="muse-status-text">${escapeHtml(runtime.state.mood || c.mood || '在线等你')}</span>`;
    renderCharacterList();
    character.refreshAvatarEditPreview();
    $('soulUpdatedDate').textContent = formatShortDate(c.soulUpdatedAt) || '尚未编辑';
    $('memoryUpdatedDate').textContent = formatShortDate(c.memoryUpdatedAt) || '尚未编辑';
    $('memoryPendingDot').hidden = !c.memoryMdPending;
    $('memoryEntryHint').textContent = c.memoryMdPending ? '有待采纳的记忆提案' : '长期记忆与整理';
    renderLogs(); renderWorldbook();
  }
  function renderLogs() {
    const c = getActiveCharacter(); if (!c) return;
    const list = $('profileDailyLogs'); list.replaceChildren();
    const logs = pruneDailyLogs(c.dailyLogs);
    const add = document.createElement('button'); add.type = 'button'; add.className = 'muse-list-row'; add.innerHTML = `${getIconSvg('edit')} 写今日日志`;
    add.onclick = () => edit('log',{date:todayKey()}); list.append(add);
    for (const day of Object.keys(logs).sort().reverse()) {
      const detail = document.createElement('details'); detail.className = 'muse-log';
      detail.innerHTML = `<summary>${escapeHtml(day)} <small>${logs[day].length} 字</small></summary><pre>${escapeHtml(logs[day])}</pre><div class="btn-row"><button type="button" class="mini-btn" data-log-edit>编辑</button><button type="button" class="mini-btn danger" data-log-delete>删除</button></div>`;
      detail.querySelector('[data-log-edit]').onclick = () => edit('log',{date:day});
      detail.querySelector('[data-log-delete]').onclick = async () => {
        if (!canWrite()) return;
        const state=runtime.state,epoch=runtime.libraryEpoch||0;
        if(!await showConfirm({title:'删除当日日志',message:`删除 ${day} 的日志？长期记忆与聊天记录不会被改动。`,confirmText:'删除日志',danger:true}))return;
        if(!owned(c,state,epoch)||!canWrite())return;
        invalidateMemoryWindow(c.id); delete c.dailyLogs[day]; scheduleSave({charId:c.id}); renderLogs();
      };
      list.append(detail);
    }
    if (!Object.keys(logs).length) { const p=document.createElement('p');p.className='hint';p.textContent='还没有日志。聊起来之后，整理器会记下值得留住的日常。';list.append(p); }
  }
  function resetWorldbook() {
    wbEditing = null; $('profileWorldbookForm').reset(); syncSegmentedControl('profileWbScope','character'); $('profileWbSaveBtn').textContent='新增条目';
  }
  function renderWorldbook() {
    const c=getActiveCharacter(); if(!c)return;const list=$('profileWorldbookList');list.replaceChildren();
    for(const entry of getWorldbookEntries(c.id)) {
      const row=document.createElement('article');row.className='muse-worldbook-entry';
      row.innerHTML=`<h3>${escapeHtml(entry.name)} <small>${entry.scope==='global'?'全角色通用':'仅本角色'}${entry.enabled===false?' · 已停用':''}</small></h3><p>${escapeHtml(entry.content)}</p><small>${escapeHtml((entry.keys||[]).join('、')||'常驻设定')}</small><div class="btn-row"><button type="button" class="mini-btn" data-wb-edit>编辑</button><button type="button" class="mini-btn danger" data-wb-delete>删除</button></div>`;
      row.querySelector('[data-wb-edit]').onclick=()=>{
        wbEditing=entry; $('profileWbName').value=entry.name; $('profileWbKeys').value=(entry.keys||[]).join('、'); $('profileWbContent').value=entry.content; $('profileWbEnabled').checked=entry.enabled!==false;
        syncSegmentedControl('profileWbScope',entry.scope==='global'?'global':'character'); $('profileWbSaveBtn').textContent='保存修改'; $('profileWbName').focus();
      };
      row.querySelector('[data-wb-delete]').onclick=async()=>{
        if(!canWrite())return;const state=runtime.state,epoch=runtime.libraryEpoch||0;
        if(!await showConfirm({title:'删除世界书条目',message:`删除「${entry.name}」${entry.scope==='global'?'？这是所有角色共用的条目。':'？'}`,confirmText:'删除条目',danger:true}))return;
        if(!owned(c,state,epoch)||!canWrite())return;deleteWorldbookEntry(entry.id);if(wbEditing?.id===entry.id)resetWorldbook();renderWorldbook();
      };
      list.append(row);
    }
    if(!list.children.length) {const p=document.createElement('p');p.className='hint';p.textContent='世界书还是空的。背景地点、人物与设定可以放在这里，按需浮现。';list.append(p);}
  }
  $('profileWorldbookForm').onsubmit=e=>{
    e.preventDefault();if(!canWrite())return;const c=getActiveCharacter();
    if(!c||c.id!==homeCharId)return;
    const keys=$('profileWbKeys').value.split(/[,，、;\n]+/).map(s=>s.trim()).filter(Boolean);
    const result=upsertWorldbookEntry({...wbEditing,name:$('profileWbName').value,keys,constant:keys.length===0,content:$('profileWbContent').value,scope:$('profileWbScope').value==='global'?'global':c.id,enabled:$('profileWbEnabled').checked});
    if(result){resetWorldbook();renderWorldbook();showWarn('世界书已保存',true);}
  };
  $('profileWbCancelBtn').onclick=resetWorldbook;
  function documentValue(session=editor) {
    if(!session)return '';
    if(session.kind==='user')return String(session.state.settings.userMd||'');
    const c=session.state.characters.find(c=>c.id===session.charId);if(!c)return '';
    return String(session.kind==='log'?c.dailyLogs?.[session.date]||'':c[session.kind==='soul'?'soulMd':'memoryMd']||'');
  }
  function current(session=editor) { return Boolean(session && editor===session && runtime.state===session.state && (runtime.libraryEpoch||0)===session.epoch && (session.kind==='user'||runtime.state.activeCharId===session.charId) && editorModal.classList.contains('show')); }
  function updateEditorTools() {
    if(!editor)return;const memory=editor.kind==='memory';const c=getActiveCharacter();
    $('curateMemoryBtn').hidden=!memory; $('acceptMemoryProposalBtn').hidden=!memory||!c?.memoryMdPending;
    $('undoMemoryMergeBtn').hidden=!memory||typeof c?.memoryMdPrev!=='string'||c.memoryMdPrev===c.memoryMd;
    $('polishMarkdownBtn').hidden=memory; $('markdownProposalPanel').hidden=!memory||!c?.memoryMdPending;
    $('markdownProposalHint').textContent=c?.memoryMdPending?.diffHint||'待采纳的记忆提案';$('markdownProposalContent').textContent=c?.memoryMdPending?.content||'';
    $('markdownEditorCount').textContent=`${textarea.value.length}${editor.limit?` / ${editor.limit}`:''} 字`;
  }
  async function edit(kind='soul',options={}) {
    const key=String(kind).replace(/\.md$/i,'').toLowerCase();if(!['soul','memory','user','log'].includes(key)||ui.isPrivacyLocked?.())return false;
    if(editor && !await closeEditor())return false;
    const c=getActiveCharacter();if(!c)return false;
    const date=options.date||todayKey();if(key==='log'&&!/^\d{4}-\d{2}-\d{2}$/.test(date))return false;
    editor={kind:key,charId:c.id,date,state:runtime.state,epoch:runtime.libraryEpoch||0,token:++serial,focus:document.activeElement,limit:key==='memory'?2400:key==='log'?1200:24000};
    editor.saved=documentValue();textarea.value=editor.saved || (key==='soul'?buildDefaultSoulMd(c):key==='user'?buildDefaultUserMd(runtime.state.settings):'');
    editor.initial=textarea.value;textarea.maxLength=editor.limit;revision=0;polishPrevious=null;$('undoMarkdownPolishBtn').hidden=true;
    $('markdownEditorTitle').textContent=key==='log'?`memory/${date}.md`:`${key.toUpperCase()}.md`;
    $('markdownEditorSubtitle').textContent=key==='user'?'全局用户档案':c.name;$('markdownEditorStatus').textContent='仅保存在本机；Markdown 原文编辑';
    ['saveMarkdownBtn','polishMarkdownBtn','curateMemoryBtn','acceptMemoryProposalBtn','undoMemoryMergeBtn'].forEach(id=>{$(id).disabled=false;});
    editorModal.classList.add('show');updateEditorTools();editorModal.focus({preventScroll:true});return true;
  }
  async function closeEditor({force=false}={}) {
    if(!editor)return true;const session=editor;
    if(!force && textarea.value!==session.initial) {
      if(!await showConfirm({title:'放弃未保存的文字？',message:'这份 Markdown 草稿还没有保存。',confirmText:'放弃草稿',danger:true}))return false;
      if(editor!==session)return false;
    }
    editor=null;++serial;editorModal.classList.remove('show');session.focus?.focus?.({preventScroll:true});return true;
  }
  textarea.oninput=()=>{++revision;$('markdownEditorStatus').textContent='未保存';updateEditorTools();};
  $('saveMarkdownBtn').onclick=async()=>{
    const session=editor;if(!current(session)||!canWrite())return;
    const value=textarea.value;if(value.length>session.limit){showWarn(`正文不能超过 ${session.limit} 字`);return;}
    if(documentValue(session)!==session.saved){showWarn('原文已在后台更新，请重新打开后再编辑，当前草稿未覆盖它');return;}
    const c=getActiveCharacter(),target=session.kind==='user'?runtime.state.settings:c;
    let patch;
    if(session.kind==='log')patch={dailyLogs:pruneDailyLogs({...c.dailyLogs,[session.date]:value})};
    else if(session.kind==='memory')patch={memoryMd:value,memoryUpdatedAt:Date.now(),memoryMdPrev:c.memoryMd,memoryMdPending:null};
    else {const field=session.kind==='soul'?'soulMd':'userMd';patch={[field]:value,[session.kind==='soul'?'soulUpdatedAt':'userMdUpdatedAt']:Date.now()};}
    const previous=Object.fromEntries(Object.keys(patch).map(k=>[k,target[k]]));Object.assign(target,patch);
    invalidateMemoryWindow(c.id);flushActiveCharToList();const btn=$('saveMarkdownBtn');btn.disabled=true;textarea.readOnly=true;runtime.profileSaveBusy=true;
    let saved=false;
    try{saved=await flushSaveNow({force:true,all:true})===true;}catch(e){if(current(session))showWarn(`保存失败：${e.message}`);}finally{runtime.profileSaveBusy=false;}
    if(runtime.state===session.state && !saved){for(const k of Object.keys(patch))if(target[k]===patch[k])target[k]=previous[k];}
    if(current(session)){
      if(saved){session.saved=value;session.initial=value;$('markdownEditorStatus').textContent='已保存';}else $('markdownEditorStatus').textContent='未写入本地，草稿已保留，请重试';
      btn.disabled=false;textarea.readOnly=false;updateEditorTools();refresh();
    }else textarea.readOnly=false;
  };
  $('polishMarkdownBtn').onclick=async()=>{
    const session=editor;if(!current(session)||!canWrite())return;const config=getUtilityConfig();
    if(!config?.apiKey){showWarn('请先配置主模型或副模型；不同端点需要独立 Key');return;}
    const original=textarea.value,rev=revision,reset=runtime.memoryResetEpoch||0,configKey=JSON.stringify(config),btn=$('polishMarkdownBtn');
    const valid=()=>current(session)&&revision===rev&&textarea.value===original&&(runtime.memoryResetEpoch||0)===reset&&JSON.stringify(getUtilityConfig())===configKey;
    btn.disabled=true;$('markdownEditorStatus').textContent='正在润色；你可以继续编辑，后续手写内容不会被覆盖';
    try{
      const text=await callUtilityLLM([{role:'system',content:'你是谨慎的中文 Markdown 编辑。只润色表达和结构，保留事实、边界和说话风格，不虚构经历。不输出解释或代码围栏。'},{role:'user',content:`润色 ${$('markdownEditorTitle').textContent}，不超过 ${session.limit} 字：\n${original}`}],{temperature:0.35,maxTokens:Math.min(6000,session.limit*2)});
      if(!valid()){if(current(session))$('markdownEditorStatus').textContent='编辑或上下文已变化，已忽略润色结果';return;}
      const clean=String(text||'').replace(/<think>[\s\S]*?<\/think>/gi,'').replace(/^```(?:markdown|md)?\s*\n?|\n?```$/g,'').trim();
      if(!clean)throw new Error('未收到有效内容');if(clean.length>session.limit)throw new Error('润色结果超出字数限制，原稿已保留');
      polishPrevious=original;textarea.value=clean;++revision;$('undoMarkdownPolishBtn').hidden=false;$('markdownEditorStatus').textContent='润色完成，请检查后保存';updateEditorTools();
    }catch(e){if(valid())$('markdownEditorStatus').textContent=`润色失败：${e.message}`;}finally{if(current(session))btn.disabled=false;}
  };
  $('undoMarkdownPolishBtn').onclick=()=>{if(polishPrevious===null)return;textarea.value=polishPrevious;polishPrevious=null;++revision;$('undoMarkdownPolishBtn').hidden=true;$('markdownEditorStatus').textContent='已撤销润色，尚未保存';updateEditorTools();};
  $('curateMemoryBtn').onclick=async()=>{
    const session=editor;if(!current(session)||!canWrite())return;const btn=$('curateMemoryBtn');btn.disabled=true;$('markdownEditorStatus').textContent='正在整理聊天与近期日志…';
    try{const result=await curateCharacter(session.charId,{force:true});if(current(session)){$('markdownEditorStatus').textContent=result?'整理完成。长期记忆的改动需要采纳提案。':'暂无可整理的新消息，或模型未返回有效结果';updateEditorTools();refresh();}}
    catch(e){if(current(session))$('markdownEditorStatus').textContent=`整理失败：${e.message}`;}finally{if(current(session))btn.disabled=false;}
  };
  async function mergeMemory(undo=false) {
    const session=editor;if(!current(session)||!canWrite())return;
    if(textarea.value!==session.initial){showWarn('请先保存或放弃当前草稿，再操作记忆提案');return;}
    const c=getActiveCharacter(),expected=c.memoryMd,proposal=c.memoryMdPending,previous=c.memoryMdPrev;
    if(!await showConfirm({title:undo?'撤销上次记忆合并':'采纳记忆提案',message:undo?'恢复上一次长期记忆快照？':'提案将替换 MEMORY.md，原文保留为撤销快照。',confirmText:undo?'撤销合并':'采纳提案',danger:undo}))return;
    if(!current(session)||!canWrite()||c.memoryMd!==expected||c.memoryMdPending!==proposal||c.memoryMdPrev!==previous)return;
    const changed=undo?undoMemoryMerge(c.id):acceptMemoryProposal(c.id);
    if(changed){session.saved=documentValue();session.initial=session.saved;textarea.value=session.saved;++revision;$('markdownEditorStatus').textContent=undo?'已撤销上次合并':'已采纳提案';updateEditorTools();refresh();}
  }
  $('acceptMemoryProposalBtn').onclick=()=>mergeMemory(false);$('undoMemoryMergeBtn').onclick=()=>mergeMemory(true);
  $('profileForgetBtn').onclick=async()=>{
    const query=$('profileForgetQuery').value.trim();if(!query){$('profileForgetQuery').focus();showWarn('请先输入要遗忘的关键词');return;}if(!canWrite())return;
    const c=getActiveCharacter(),state=runtime.state,epoch=runtime.libraryEpoch||0;
    if(!await showConfirm({title:'彻底遗忘',message:`从「${c.name}」的记忆与日志中移除“${query}”，并排除所有命中消息（含分支）？`,confirmText:'彻底遗忘',danger:true}))return;
    if(!owned(c,state,epoch)||!canWrite())return;
    if(forgetByKeyword(query,c.id)){$('profileForgetQuery').value='';refresh();ui.renderChat?.();showWarn('已执行遗忘，命中的历史消息不再进入模型上下文',true);}
  };
  $('companionHomeNav').onclick=e=>{const b=e.target.closest('[data-profile-tab]');if(b)setPage(b.dataset.profileTab);};
  $('companionHomeNav').onkeydown=e=>{if(!['ArrowLeft','ArrowRight'].includes(e.key))return;const buttons=[...$('companionHomeNav').querySelectorAll('button')],index=buttons.indexOf(document.activeElement);if(index<0)return;e.preventDefault();const b=buttons[(index+(e.key==='ArrowRight'?1:buttons.length-1))%buttons.length];b.click();b.focus();};
  $('closeCompanionHomeBtn').onclick=()=>close();$('closeMarkdownEditorBtn').onclick=()=>closeEditor();
  $('editCompanionBtn').onclick=()=>{character.loadBasicFields();$('companionEditModal').classList.add('show');$('cfgName').focus();};
  $('closeCompanionEditBtn').onclick=()=>{$('companionEditModal').classList.remove('show');};
  $('companionEditModal').onclick=e=>{if(e.target===e.currentTarget)e.currentTarget.classList.remove('show');};
  $('openSoulMdBtn').onclick=()=>edit('soul');$('openMemoryMdBtn').onclick=()=>edit('memory');$('openUserMdBtn').onclick=()=>edit('user');
  // Existing record/calendar jump handlers return to chat; close the workspace underneath, not the archive itself.
  ['archiveSearchList','favList','archiveCalGrid'].forEach(id=>$(id)?.addEventListener('click',()=>{if(!$('archiveModal').classList.contains('show'))void close({force:true});}));
  ctx.fns.profileAppearanceSaved=()=>{appearanceBaseline=appearanceFingerprint();};
  document.addEventListener('keydown',e=>{
    if(e.key!=='Escape'||$('appDialogBackdrop')?.classList.contains('show'))return;
    if(editorModal.classList.contains('show')){e.preventDefault();void closeEditor();}
    else if([home,$('companionEditModal'),$('characterCreateModal')].some(el=>el.classList.contains('show')) && ![...document.querySelectorAll('.modal-backdrop.show')].some(el=>!['companionEditModal','characterCreateModal'].includes(el.id))){e.preventDefault();void close();}
  });
  hydrateIcons();initSegmentedControls();
  controller={open,close,edit,closeEditor};
  registerUI({openCompanionHome,closeCompanionHome,openMarkdownEditor,closeMarkdownEditor,refreshCompanionHome:refresh});
  return controller;
}
