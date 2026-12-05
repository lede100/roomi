// Character lifecycle and existing media controls. Documents live on the character, never in settings drafts.
import { runtime, makeCharacterCard, getActiveCharacter, flushActiveCharToList, setActiveMessages, loadCharacterIntoRuntime, deleteCharacterById, normalizeAgeInput, scheduleSave, flushSaveNow, showWarn } from './state.js';
import { CHAR_TEMPLATES, cloneStarterWidget, buildNaturalStarter } from './presets.js';
import { todayKey, compressImageFile, extractCharaFromPng, normalizeImportedCardData } from './utils.js';
import { buildDefaultSoulMd } from './workspace.js';
import { callUtilityLLM, getUtilityConfig, parseJsonLoose } from './utility-llm.js';
import { importSillyTavernCharacterBook, getWorldbookEntries } from './worldbook.js';
import { saveMediaFromDataUrl, isMediaRef, extractMediaId, deleteMediaById, readMediaAsDataUrl, bindMediaBgToEl, gcUnusedMedia, registerTransientMediaCollector, collectReferencedMediaIds } from './media-store.js';
import { syncSettingsV1Controls, renderMomentsView, renderBranchBar, renderGroupBar } from './ui-v1.js';
import { showConfirm } from './ui-dialog.js';

export function initSettingsChar(ctx) {
  const { $, ui, draft } = ctx;
  let editEpoch = 0, createSeq = 0, avatarSeq = 0, newAvatar = '';
  const mediaSeq = new Map();
  const writable = () => {
    if (ui.isPrivacyLocked?.() || runtime.libraryMutationBusy || runtime.storageDegraded || runtime.profileSaveBusy) { showWarn('当前无法修改，请先恢复存储或解锁'); return false; }
    if (runtime.isBusy || runtime.isDeliveringBubbles) { showWarn('TA 还在回复，请稍后再操作'); return false; }
    return true;
  };
  const bumpCharEditEpoch = () => ++editEpoch;
  ctx.fns.bumpCharEditEpoch = bumpCharEditEpoch;
  registerTransientMediaCollector(() => [newAvatar, draft.avatarImage, draft.refImage, draft.wallpaper]);
  async function discardMedia(ref) {
    const id = extractMediaId(ref);
    if (id && !collectReferencedMediaIds(runtime.state).has(id) && ref !== newAvatar) await deleteMediaById(id).catch(() => {});
  }
  function updateMemStats() {
    $('modelCfgDot')?.classList.toggle('show', !String(runtime.state.settings.apiKey || '').trim() || !String(runtime.state.settings.model || '').trim());
    ui.refreshCompanionHome?.();
  }
  function refreshMemoryView() { updateMemStats(); }
  function syncChatModePickerUI() {
    document.querySelectorAll('#chatModePicker [data-chat-mode]').forEach(b => b.classList.toggle('active', b.dataset.chatMode === draft.chatMode));
  }
  function syncGenderPickerUI(id, gender) {
    $(id)?.querySelectorAll('[data-gender]').forEach(b => b.classList.toggle('active', b.dataset.gender === gender));
  }
  for (const [id, key] of [['cfgGenderPicker', 'gender'], ['gbGenderPicker', 'gbGender']]) {
    $(id)?.querySelectorAll('[data-gender]').forEach(b => { b.onclick = () => { draft[key] = b.dataset.gender; syncGenderPickerUI(id, draft[key]); }; });
  }
  $('chatModePicker')?.querySelectorAll('[data-chat-mode]').forEach(b => { b.onclick = () => { draft.chatMode = b.dataset.chatMode; syncChatModePickerUI(); }; });
  function syncWallpaperBtnsUI() {
    $('cfgWallpaperBtn').textContent = draft.wallpaper ? '更换壁纸' : '选择图片';
    $('cfgWallpaperClearBtn').style.display = draft.wallpaper ? 'inline-flex' : 'none';
    $('cfgRefImageBtn').textContent = draft.refImage ? '更换参考图' : '上传参考图';
    $('cfgRefImageClearBtn').style.display = draft.refImage ? 'inline-flex' : 'none';
    $('refImagePreviewBadge').textContent = draft.refImage ? '已设定妆照（自拍时自动锚定）' : '';
  }
  function refreshAvatarEditPreview() {
    const c = getActiveCharacter();
    ui.applyAvatarToEl?.($('avatarEditBtn'), c?.name || '伴', c?.avatarImage || '', c?.avatarColor);
    $('avatarClearBadge').disabled = !c?.avatarImage;
  }
  function loadBasicFields(c = getActiveCharacter()) {
    if (!c) return;
    draft.gender = c.gender || ''; draft.chatMode = c.chatMode === 'story' ? 'story' : 'wechat';
    $('cfgName').value = c.name || ''; $('cfgAge').value = normalizeAgeInput(c.age);
    $('cfgGreeting').value = c.greetingPool?.[0] || c.messages?.find(m => m?.isStarter)?.text || '';
    syncGenderPickerUI('cfgGenderPicker', draft.gender); syncChatModePickerUI();
  }
  function applyCardToEditorFields(c = getActiveCharacter()) {
    if (!c) return;
    draft.avatarImage = c.avatarImage || ''; draft.refImage = c.refImage || ''; draft.wallpaper = c.wallpaper || '';
    loadBasicFields(c); $('cfgAppearance').value = c.appearance || '';
    $('cfgAutoReact').checked = runtime.state.settings.autoReact !== false;
    refreshAvatarEditPreview(); syncWallpaperBtnsUI(); syncSettingsV1Controls();
  }
  function loadFromState() { applyCardToEditorFields(); renderCharacterBar(); updateMemStats(); }
  function resetTransientChatState() {
    ++editEpoch; ++createSeq;
    ui.exitSelectMode?.(); ui.closeStickerDrawer?.(); ui.closeAttachMenu?.(); ui.cancelPendingSendBurst?.();
    ui.clearPendingQuote?.(); ui.clearPendingImage?.(); ui.clearPendingFile?.();
    clearTimeout(runtime.eventFlushTimer); runtime.eventFlushTimer = null; runtime.pendingEventQueue = [];
    runtime.lastWindowStartIndex = 0; runtime.visibleChatStart = -1; runtime.personaShiftPending = false; runtime.__pendingRegenCandidates = null;
  }
  function refreshAll() {
    applyCardToEditorFields(); renderCharacterBar(); ui.renderHeader?.(); ui.syncChatModeQuickBtn?.(); ui.renderChat?.(); ui.renderWidgets?.();
    renderMomentsView(); renderBranchBar(); renderGroupBar(); updateMemStats();
  }
  function switchCharacter(id) {
    if (!writable()) return false;
    const c = runtime.state.characters.find(c => c.id === id);
    if (!c) return false;
    const previous = runtime.state.activeCharId;
    if (id === previous && !runtime.state.activeGroupId) return true;
    flushActiveCharToList(); resetTransientChatState(); runtime.state.activeGroupId = '';
    ui.closeMarkdownEditor?.({ force: true }); $('companionEditModal').classList.remove('show');
    loadCharacterIntoRuntime(c); refreshAll(); scheduleSave({ charIds: [previous, id] });
    return true;
  }
  function setCompanionSubView(mode) {
    const creating = mode === 'create';
    ++editEpoch; ++createSeq;
    $('characterCreateModal').classList.toggle('show', creating);
    $('charCreateView').style.display = creating ? 'block' : 'none';
    if (creating) {
      ctx.fns.closeSettingsModal?.(); syncGenderPickerUI('gbGenderPicker', draft.gbGender || '');
      $('gbGenerateBtn').disabled = false; refreshNewAvatar();
    } else ui.openCompanionHome?.();
  }
  $('backToEditBtn').onclick = () => setCompanionSubView('edit');
  $('characterCreateModal').addEventListener('click', e => { if (e.target === e.currentTarget) setCompanionSubView('edit'); });
  function renderCharacterBar() {
    const bar = $('charBar'); bar.replaceChildren();
    for (const c of runtime.state.characters || []) {
      const b = document.createElement('button'); b.type = 'button'; b.className = `char-pill${c.id === runtime.state.activeCharId ? ' active' : ''}`;
      const av = document.createElement('span'); av.className = 'char-pill-dot'; ui.applyAvatarToEl?.(av, c.name, c.avatarImage, c.avatarColor);
      const name = document.createElement('span'); name.textContent = c.name || '未命名'; b.append(av, name);
      b.onclick = () => switchCharacter(c.id); bar.append(b);
    }
    const add = document.createElement('button'); add.type = 'button'; add.className = 'char-pill add'; add.textContent = '+ 新建 / 导入'; add.onclick = () => setCompanionSubView('create'); bar.append(add);
    $('deleteCharBtn').disabled = runtime.state.characters.length <= 1;
    if (!$('profileCharacterPicker').hidden) requestAnimationFrame(() => bar.querySelector('.active')?.scrollIntoView({ inline: 'center', block: 'nearest' }));
  }

  // Roll back only fields this transaction owns; SOUL/MEMORY/logs and concurrent curation are never restored from a stale snapshot.
  async function commitCharacterPatch(patch, button, settingsPatch = {}) {
    if (!writable()) return false;
    flushActiveCharToList();
    const state = runtime.state, c = getActiveCharacter(), epoch = runtime.libraryEpoch || 0;
    const keys = Object.keys(patch), prev = Object.fromEntries(keys.map(k => [k, c[k]]));
    const settingsKeys = [...keys.filter(k => ['name','age','gender','chatMode','appearance','avatarImage','refImage','wallpaper'].includes(k)), ...Object.keys(settingsPatch)];
    const prevSettings = Object.fromEntries(settingsKeys.map(k => [k, state.settings[k]]));
    Object.assign(c, patch); for (const k of settingsKeys) state.settings[k] = k in settingsPatch ? settingsPatch[k] : patch[k];
    const oldMessages = state.messages;
    if ('greetingPool' in patch && !oldMessages.some(m => m?.role === 'user' || m?.role === 'event')) {
      setActiveMessages([{ id: `msg_init_${Date.now()}`, role: 'assistant', text: patch.greetingPool[0] || buildNaturalStarter(c.name), isStarter: true, createdAt: Date.now() }]);
    }
    flushActiveCharToList(); button.disabled = true; runtime.profileSaveBusy = true;
    let committed = false;
    try { committed = await flushSaveNow({ force: true, all: true }) === true; }
    catch (e) { showWarn(`保存失败：${e.message}`); }
    finally { button.disabled = false; runtime.profileSaveBusy = false; }
    if (runtime.state !== state || (runtime.libraryEpoch || 0) !== epoch) return false;
    if (!committed) {
      for (const k of keys) if (c[k] === patch[k]) c[k] = prev[k];
      for (const k of settingsKeys) state.settings[k] = prevSettings[k];
      if (runtime.state.activeCharId === c.id) setActiveMessages(oldMessages); flushActiveCharToList(); showWarn('尚未写入本地存储，草稿已保留，请重试'); return false;
    }
    runtime.personaShiftPending = true; ui.renderHeader?.(); ui.syncChatModeQuickBtn?.(); ui.renderChat?.(); ui.refreshCompanionHome?.(); return true;
  }
  $('companionEditForm').onsubmit = async e => {
    e.preventDefault();
    const greeting = $('cfgGreeting').value.trim();
    const patch = { name: $('cfgName').value.trim() || '伴侣', age: normalizeAgeInput($('cfgAge').value), gender: draft.gender, chatMode: draft.chatMode, greetingPool: [greeting, ...(getActiveCharacter()?.greetingPool || []).slice(1)], greetingIndex: 0 };
    if (await commitCharacterPatch(patch, $('saveCompanionBasicsBtn'))) $('companionEditModal').classList.remove('show');
  };
  $('saveCompanionAppearanceBtn').onclick = async () => {
    const model = $('cfgCharImageModel').value.trim().slice(0,120);
    const patch = {
      appearance: $('cfgAppearance').value.trim(), imageStyleAnchor: $('cfgCharImageStyle').value.trim(), imageModel: model,
      imageBaseArch: model ? ($('cfgCharImageModel').dataset.baseArch || '') : '',
      imageTriggerWord: model ? $('cfgCharImageTriggerWord').value.trim().slice(0,160) : '', voiceId: $('cfgCharVoiceId').value.trim().slice(0,40),
      modelOverride: { enabled: $('cfgCharModelOverride').checked, baseUrl: $('cfgCharModelBaseUrl').value.trim(), apiKey: $('cfgCharModelApiKey').value.trim(), model: $('cfgCharModelName').value.trim() }
    };
    if (await commitCharacterPatch(patch, $('saveCompanionAppearanceBtn'), { autoReact: $('cfgAutoReact').checked })) { $('profileAppearanceStatus').textContent = '已保存'; ctx.fns.profileAppearanceSaved?.(); }
  };

  for (const [field, inputId, buttonId, clearId, size] of [
    ['avatarImage','charAvatarInput','avatarEditBtn','avatarClearBadge',256], ['refImage','refImageFileInput','cfgRefImageBtn','cfgRefImageClearBtn',1024], ['wallpaper','wallpaperFileInput','cfgWallpaperBtn','cfgWallpaperClearBtn',1440]
  ]) {
    const input = $(inputId);
    $(buttonId).onclick = () => { if (writable()) input.click(); };
    input.onchange = async () => {
      const file = input.files?.[0]; if (!file) return;
      const state = runtime.state, c = getActiveCharacter(), epoch = runtime.libraryEpoch || 0, key = `${c.id}:${field}`, seq = (mediaSeq.get(key) || 0)+1;
      mediaSeq.set(key, seq);
      const valid = () => runtime.state === state && (runtime.libraryEpoch || 0) === epoch && mediaSeq.get(key) === seq && state.characters.includes(c) && !runtime.storageDegraded;
      try {
        if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.type) || file.size > 20*1024*1024) throw new Error('请选择 20 MB 以内的 PNG/JPEG/WebP 图片');
        const compact = await compressImageFile(file, size, 0.86); if (!valid()) return;
        const ref = await saveMediaFromDataUrl(compact.dataUrl); if (!valid()) { await discardMedia(ref); return; }
        c[field] = ref;
        if (state.activeCharId === c.id) { state.settings[field] = ref; draft[field] = ref; refreshAvatarEditPreview(); syncWallpaperBtnsUI(); ui.renderHeader?.(); ui.refreshCompanionHome?.(); if(field==='wallpaper') applyWallpaper(ref); }
        scheduleSave({ charId: c.id });
      } catch(e) { if(valid()) showWarn(`图片处理失败：${e.message}`); }
      finally { if (input.files?.[0] === file) input.value = ''; }
    };
    $(clearId).onclick = async () => {
      if (!writable()) return;
      const c = getActiveCharacter(), state = runtime.state;
      if (!await showConfirm({ title: '清除图片', message: '还原当前图片设置？', confirmText: '清除', danger: true })) return;
      if (!writable() || state !== runtime.state || c !== getActiveCharacter()) return;
      const key = `${c.id}:${field}`; mediaSeq.set(key,(mediaSeq.get(key)||0)+1);
      c[field] = ''; state.settings[field] = ''; draft[field] = ''; scheduleSave({charId:c.id});
      refreshAvatarEditPreview(); syncWallpaperBtnsUI(); ui.renderHeader?.(); if(field==='wallpaper') applyWallpaper('');
    };
  }
  function applyWallpaper(ref) {
    const layer = $('chatBgLayer'), veil = $('chatBgVeil');
    if (ref) bindMediaBgToEl(layer,ref); else layer.style.backgroundImage = '';
    layer.classList.toggle('show',Boolean(ref)); veil.classList.toggle('show',Boolean(ref));
  }
  function refreshNewAvatar() {
    ui.applyAvatarToEl?.($('gbAvatarBtn'),$('gbName').value.trim() || '新',newAvatar);
    $('gbAvatarClearBadge').classList.toggle('show',Boolean(newAvatar));
  }
  $('gbAvatarBtn').onclick = () => $('gbAvatarInput').click();
  $('gbName').oninput = refreshNewAvatar;
  $('gbAvatarClearBadge').onclick = () => { ++avatarSeq; newAvatar = ''; refreshNewAvatar(); };
  $('gbAvatarInput').onchange = async e => {
    const file=e.target.files?.[0], seq=++avatarSeq, state=runtime.state, epoch=runtime.libraryEpoch||0; if(!file) return;
    try {
      if(!/^image\/(png|jpeg|webp|gif)$/i.test(file.type) || file.size>20*1024*1024) throw new Error('请选择有效的本地图片');
      const res=await compressImageFile(file,256,0.86); const ref=await saveMediaFromDataUrl(res.dataUrl);
      if(seq!==avatarSeq || state!==runtime.state || epoch!==(runtime.libraryEpoch||0)) {await discardMedia(ref);return;}
      newAvatar=ref;refreshNewAvatar();
    } catch(err) {showWarn(err.message);} finally {e.target.value='';}
  };
  document.querySelectorAll('.guide-chips[data-fill-target]').forEach(group => group.querySelectorAll('.mini-chip').forEach(b => {
    b.onclick=()=>{const input=$(group.dataset.fillTarget); const bits=input.value.split(/[、,，]+/).filter(Boolean); const text=b.textContent.trim(); input.value=bits.includes(text)?bits.filter(x=>x!==text).join('、'):[...bits,text].join('、'); b.classList.toggle('active',input.value.includes(text));};
  }));
  function installCard(card) {
    flushActiveCharToList(); runtime.state.characters.push(card);
    if (!runtime.isBusy && !runtime.isDeliveringBubbles && $('characterCreateModal').classList.contains('show')) {
      resetTransientChatState(); runtime.state.activeGroupId=''; loadCharacterIntoRuntime(card); setCompanionSubView('edit'); refreshAll();
    } else { renderCharacterBar(); showWarn(`已创建「${card.name}」，可从伴侣列表切换`); }
    scheduleSave({all:true});
  }
  document.querySelectorAll('#charTplPicker [data-char-tpl]').forEach(b=>{b.onclick=()=>{
    if(!writable())return; const t=CHAR_TEMPLATES[b.dataset.charTpl]||CHAR_TEMPLATES.blank;
    installCard(makeCharacterCard({...t,soulMd:t.soulMd||buildDefaultSoulMd(t),widgets:[cloneStarterWidget()]}));
  };});
  $('gbGenerateBtn').onclick=async()=>{
    if(!writable())return;
    const btn=$('gbGenerateBtn'), status=$('gbStatus'), state=runtime.state, epoch=runtime.libraryEpoch||0, seq=++createSeq, session=editEpoch;
    const fields=['gbName','gbAge','gbPersonality','gbRelation','gbAppearance','gbHabits'];
    const fingerprint=()=>JSON.stringify([fields.map(id=>$(id).value),draft.gbGender,newAvatar]); const initial=fingerprint();
    const valid=()=>state===runtime.state && epoch===(runtime.libraryEpoch||0) && seq===createSeq && session===editEpoch && initial===fingerprint();
    const name=$('gbName').value.trim()||'新伙伴', age=normalizeAgeInput($('gbAge').value), gender=draft.gbGender||'';
    let generated={name,age,gender,persona:`你是用户的${$('gbRelation').value.trim()||'伴侣'}，性格${$('gbPersonality').value.trim()||'温柔而有主见'}。${$('gbHabits').value.trim()}`,appearance:$('gbAppearance').value.trim(),greeting:buildNaturalStarter(name)};
    btn.disabled=true;status.textContent='正在准备角色卡…';
    try {
      const config=getUtilityConfig();
      if(config?.apiKey) {
        const raw=await callUtilityLLM([{role:'user',content:`根据设定创建自然、有生活感的伴侣，保留指定名字、年龄和性别。只输出 JSON：name,age,persona,anchors,sampleDialogue,appearance,greeting。设定：${JSON.stringify(generated)}`}],{temperature:0.85,maxTokens:1800});
        const result=parseJsonLoose(raw); if(!result)throw new Error('未收到有效角色卡，请重试');
        generated={...generated,...Object.fromEntries(['name','age','persona','anchors','sampleDialogue','appearance','greeting'].filter(k=>typeof result[k]==='string').map(k=>[k,result[k]])),gender};
        if($('gbName').value.trim())generated.name=name; if(age)generated.age=age;
      }
      if(!valid())return;
      const card=makeCharacterCard({...generated,greeting:[generated.greeting],soulMd:buildDefaultSoulMd(generated),avatarImage:newAvatar,widgets:[cloneStarterWidget()]});
      installCard(card);newAvatar='';++avatarSeq;fields.forEach(id=>{$(id).value='';});status.textContent='';
    } catch(e) {if(valid())status.textContent=`创建失败：${e.message}`;} finally {if(seq===createSeq || !$('characterCreateModal').classList.contains('show'))btn.disabled=false;}
  };
  $('deleteCharBtn').onclick=async()=>{
    if(!writable() || runtime.state.characters.length<=1)return;
    const c=getActiveCharacter(),state=runtime.state,epoch=runtime.libraryEpoch||0;
    if(!await showConfirm({title:'删除角色',message:`确定删除「${c.name}」及独立聊天与记忆？无法撤销。`,confirmText:'删除角色',danger:true}))return;
    if(!writable() || state!==runtime.state || c!==getActiveCharacter() || epoch!==(runtime.libraryEpoch||0))return;
    if(!deleteCharacterById(c.id))return;
    resetTransientChatState();loadCharacterIntoRuntime(state.characters[0]);refreshAll();scheduleSave({all:true});
    const committed=await flushSaveNow({force:true,all:true});
    if(committed && runtime.state===state)void gcUnusedMedia(state,{trustedCommitted:true});
  };
  const sanitizeFilePart=(str,fallback='roomi')=>String(str||'').replace(/[\\/:*?"<>|\s]+/g,'_').replace(/^\.+|\.+$/g,'').slice(0,32)||fallback;
  $('exportCharBtn').onclick=async()=>{
    if(ui.isPrivacyLocked?.())return;
    flushActiveCharToList();const source=getActiveCharacter();if(!source)return;
    const c=structuredClone(source),btn=$('exportCharBtn');btn.disabled=true;
    try {
      const payload={_type:'roomi_character_card',version:2};
      for(const key of ['name','age','gender','chatMode','soulMd','soulUpdatedAt','memoryMd','memoryUpdatedAt','appearance','imageStyleAnchor','imageModel','imageTriggerWord','imageBaseArch','avatarColor','voiceId'])payload[key]=c[key]??'';
      for(const key of ['avatarImage','refImage','wallpaper'])payload[key]=isMediaRef(c[key])?await readMediaAsDataUrl(c[key]):(c[key]||'');
      payload.emotionAvatars={};for(const [k,v] of Object.entries(c.emotionAvatars||{}))payload.emotionAvatars[k]=isMediaRef(v)?await readMediaAsDataUrl(v):v;
      payload.greeting=[c.greetingPool?.[0]||c.messages?.find(m=>m?.role==='assistant'&&m.text)?.text||''];payload.alternate_greetings=c.alternateGreetings||[];
      payload.character_book={entries:getWorldbookEntries(c.id).filter(e=>e.scope===c.id).map(e=>({...e,comment:e.name}))};
      const text=JSON.stringify(payload,null,2),name=`roomi-card-${sanitizeFilePart(c.name)}-${todayKey()}.json`;
      const fs=window.Capacitor?.Plugins?.Filesystem;
      if(fs?.writeFile){try{await fs.writeFile({path:`Roomi/${name}`,data:text,directory:'DOCUMENTS',encoding:'utf8',recursive:true});showWarn(`已导出 ${name}`,true);return;}catch{}}
      const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([text],{type:'application/json'}));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1500);
    }catch(e){showWarn(`导出失败：${e.message}`);}finally{btn.disabled=false;}
  };
  $('importCharBtn').onclick=()=>{if(writable())$('importCharInput').click();};
  $('importCharInput').onchange=async e=>{
    const file=e.target.files?.[0];if(!file)return;
    const state=runtime.state,epoch=runtime.libraryEpoch||0;const created=[];
    const portable=async value=>{
      if(!value)return '';if(typeof value!=='string'||!/^data:image\/(png|jpeg|webp|gif);base64,/i.test(value))throw new Error('角色卡图片必须为本地内嵌图片，已拒绝外部路径');
      const ref=await saveMediaFromDataUrl(value);created.push(ref);return ref;
    };
    try {
      if(file.size>20*1024*1024)throw new Error('角色卡不能超过 20 MB');
      const png=file.type==='image/png'||/\.png$/i.test(file.name); const parsed=png?await extractCharaFromPng(file):JSON.parse(await file.text());
      const avatar=png?(await compressImageFile(file,320,0.88)).dataUrl:'';const norm=normalizeImportedCardData(parsed,avatar);
      const raw=parsed?.data||parsed;const data={...norm,avatarImage:await portable(norm.avatarImage),refImage:await portable(norm.refImage),wallpaper:await portable(norm.wallpaper),widgets:[cloneStarterWidget()]};
      data.soulMd=typeof raw.soulMd==='string'?raw.soulMd.slice(0,24000):buildDefaultSoulMd(norm);
      data.memoryMd=typeof raw.memoryMd==='string'?raw.memoryMd.slice(0,2400):'';
      data.imageBaseArch=String(raw.imageBaseArch||'').slice(0,80);data.voiceId=String(raw.voiceId||'').slice(0,40);
      data.emotionAvatars={};for(const k of ['happy','sad','shy','angry'])data.emotionAvatars[k]=await portable(raw.emotionAvatars?.[k]);
      if(state!==runtime.state || epoch!==(runtime.libraryEpoch||0)){for(const ref of created)await discardMedia(ref);return;}
      const card=makeCharacterCard(data);installCard(card);
      const book=raw.character_book||parsed.character_book;if(book)importSillyTavernCharacterBook(book,card.id);
    }catch(err){for(const ref of created)await discardMedia(ref);showWarn(`导入角色卡失败：${err.message}`);}finally{e.target.value='';}
  };
  return {loadFromState,loadBasicFields,updateMemStats,refreshMemoryView,renderCharacterBar,switchCharacter,setCompanionSubView,syncChatModePickerUI,applyCardToEditorFields,resetTransientChatState,sanitizeFilePart,refreshAvatarEditPreview,syncWallpaperBtnsUI,bumpCharEditEpoch};
}
