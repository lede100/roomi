// 数据与外观设置子模块（Stage B 拆分）
// 约束：只接收总控传入的 ctx，严禁 import './ui-settings.js'，严禁与其它子模块互相 import。
import {
  runtime,
  defaultState,
  normalizeState,
  getActiveCharacter,
  setActiveMessages,
  flushActiveCharToList,
  scheduleSave,
  showWarn,
  clearModelCompatCache,
  cancelPendingSavesAndWait,
  commitStateSnapshotNow,
  removeStateStorageNow,
  bumpLibraryEpoch
} from './state.js';
import { todayKey, normalizeEndpointUrl } from './utils.js';
import { showConfirm, showPrompt } from './ui-dialog.js';
import { applyTypographyAndWallpaperVars, renderMomentsView } from './ui-v1.js';
import { stopAmbient } from './ambient.js';
import { stopVoice } from './tts.js';
import {
  buildBackupPackage,
  parseImportedBackupFile,
  restoreMediaEntries,
  saveLocalBackupFile,
  isEncryptedBackup,
  decryptBackupPayload,
  summarizeBackupData,
  assertBackupFormatCompatible,
  MAX_BACKUP_FILE_BYTES
} from './backup.js';
import {
  readMediaAsBytesStrict,
  saveMediaFromBytes,
  deleteMediaById,
  beginImportMediaGuard,
  mimeFromExt,
  isSafeMediaId,
  collectReferencedMediaIds,
  extractAllInlineDataUrlsToMedia
} from './media-store.js';
import { resumePendingImageTasks, removePendingImageTask, hasMessageInOtherBranch } from './image-gen.js';
import { syncActiveBranchMessages } from './ui-v1.js';

function validateImportedMessageList(list, label) {
  if (!Array.isArray(list)) throw new Error(`${label}不是有效的消息数组，已中止导入`);
  const seenMessageIds = new Set();
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      throw new Error(`${label}第 ${i + 1} 条消息记录损坏，已中止导入`);
    }
    if (m.text !== undefined && m.text !== null && typeof m.text !== 'string') {
      throw new Error(`${label}第 ${i + 1} 条消息的 text 不是字符串，已中止导入`);
    }
    if (m.id !== undefined && m.id !== null && m.id !== '') {
      if (typeof m.id !== 'string' || !m.id.trim()) {
        throw new Error(`${label}第 ${i + 1} 条消息缺少有效的字符串 ID`);
      }
      const mid = m.id.trim();
      if (seenMessageIds.has(mid)) {
        throw new Error(`${label}存在重复消息 ID（${mid}），已中止导入以免误编辑或误删`);
      }
      seenMessageIds.add(mid);
    }
  }
}

function validateImportedAuxiliaryData(parsed) {
  const scalar = (value, label) => {
    if (value === undefined || value === null) return;
    if (!['string', 'number', 'boolean'].includes(typeof value)) {
      throw new Error(`${label}包含无法安全解释的嵌套值，已中止导入`);
    }
  };
  const memories = list => {
    if (list === undefined || list === null) return;
    if (!Array.isArray(list)) throw new Error('长期记忆列表已损坏，已中止导入');
    for (const m of list) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('长期记忆包含无效记录，已中止导入');
      scalar(m.key, '长期记忆标签');
      scalar(m.value, '长期记忆内容');
    }
  };
  memories(parsed.memories);
  for (const c of Array.isArray(parsed.characters) ? parsed.characters : []) memories(c?.memories);
  if (parsed.worldbook !== undefined && parsed.worldbook !== null) {
    if (!Array.isArray(parsed.worldbook)) throw new Error('世界书列表已损坏，已中止导入');
    for (const w of parsed.worldbook) {
      if (!w || typeof w !== 'object' || Array.isArray(w)) throw new Error('世界书包含无效记录，已中止导入');
      scalar(w.name, '世界书名称');
      scalar(w.content, '世界书内容');
      if (w.keys !== undefined && w.keys !== null && !Array.isArray(w.keys) && typeof w.keys !== 'string') {
        throw new Error('世界书触发词必须是数组或字符串，已中止导入');
      }
      if (Array.isArray(w.keys)) for (const key of w.keys) scalar(key, '世界书触发词');
    }
  }
}

export function validateImportedBackupData(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('备份文件格式不对');
  }
  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  if (hasOwn(parsed, 'messages')) validateImportedMessageList(parsed.messages, '顶层聊天');
  if (Array.isArray(parsed.characters)) {
    const seenCharIds = new Set();
    for (let i = 0; i < parsed.characters.length; i++) {
      const c = parsed.characters[i];
      if (!c || typeof c !== 'object' || Array.isArray(c)) {
        throw new Error(`备份中的第 ${i + 1} 个角色记录损坏`);
      }
      if (typeof c.id !== 'string' || !c.id.trim()) {
        throw new Error(`备份中的角色「${String(c.name || i + 1)}」缺少有效的字符串 ID`);
      }
      const cleanId = c.id.trim();
      if (seenCharIds.has(cleanId)) {
        throw new Error(`备份中存在重复的角色 ID（${cleanId}），已中止导入以免覆盖对话`);
      }
      seenCharIds.add(cleanId);
      const charLabel = `角色「${String(c.name || cleanId)}」`;
      if (hasOwn(c, 'messages')) validateImportedMessageList(c.messages, `${charLabel}主消息列表`);
      if (hasOwn(c, 'branches')) {
        if (!Array.isArray(c.branches)) throw new Error(`${charLabel}的分支列表已损坏`);
        const seenBranchIds = new Set();
        for (const b of c.branches) {
          if (!b || typeof b !== 'object' || typeof b.id !== 'string' || !b.id.trim()) {
            throw new Error(`${charLabel}存在无效分支记录`);
          }
          const bid = b.id.trim();
          if (seenBranchIds.has(bid)) {
            throw new Error(`${charLabel}存在重复分支 ID（${bid}）`);
          }
          seenBranchIds.add(bid);
          validateImportedMessageList(b.messages, `${charLabel}分支「${bid}」`);
        }
      }
    }
  }
  if (parsed.groups !== undefined && parsed.groups !== null) {
    if (!Array.isArray(parsed.groups)) throw new Error('备份中的群聊列表已损坏');
    for (let i = 0; i < parsed.groups.length; i++) {
      const g = parsed.groups[i];
      if (!g || typeof g !== 'object' || Array.isArray(g)) {
        throw new Error(`备份中的第 ${i + 1} 个群聊记录损坏`);
      }
      validateImportedMessageList(g.messages, `群聊「${String(g.name || g.id || i + 1)}」`);
    }
  }
  validateImportedAuxiliaryData(parsed);
}

function missingPortableMediaIds(state, availableIds) {
  const referenced = collectReferencedMediaIds(state);
  if (referenced.has('')) throw new Error('备份包含无效的 media: 媒体 ID，已中止导入');
  return [...referenced].filter(id => id && !availableIds.has(id)).sort();
}

function undeclaredPortableMediaIds(missing, declaredSkipped, declaredSkippedIds) {
  if (Array.isArray(declaredSkippedIds)) {
    const declaredIds = new Set(declaredSkippedIds.map(id => String(id || '')));
    return missing.filter(id => !declaredIds.has(id));
  }
  return missing.slice(Math.max(0, Number(declaredSkipped) || 0));
}

function assertPortableMediaRefs(state, availableIds, declaredSkipped, declaredSkippedIds) {
  const missing = missingPortableMediaIds(state, availableIds);
  if (!missing.length) return missing;
  const undeclared = undeclaredPortableMediaIds(missing, declaredSkipped, declaredSkippedIds);
  if (undeclared.length) {
    const preview = undeclared.slice(0, 5).join('、');
    throw new Error(`备份缺少 ${missing.length} 个被引用的媒体文件，其中 ${undeclared.length} 个未声明跳过（${preview}）；已中止导入以免产生残缺库`);
  }
  return missing;
}

export function initSettingsData(ctx) {
  const draft = ctx.draft;
  const $ = ctx.$;
  const ui = ctx.ui;
  const settingsModal = ctx.settingsModal;
  const syncBadges = () => ctx.fns.syncSettingsAccordionBadges?.();

  // ---- 通知时间行 ----
  function syncNotifyTimesRowUI() {
    const chk = $('cfgDailyNotify');
    const row = $('notifyTimesRow');
    if (chk && row) row.style.display = chk.checked ? 'flex' : 'none';
  }
  const cfgDailyNotifyEl = $('cfgDailyNotify');
  if (cfgDailyNotifyEl) cfgDailyNotifyEl.onchange = syncNotifyTimesRowUI;
  $('cfgPrivacyLock')?.addEventListener('change', syncBadges);

  // ---- 隐私锁状态文案 ----
  function syncPrivacyPinStatusUI() {
    const el = $('privacyPinStatus');
    if (el) {
      el.textContent = draft.privacyPin && draft.privacyPin.length === 4 ? '✓ 已设置 4 位隐私密码' : '尚未设置隐私密码';
    }
  }

  // ---- 清空当前聊天：只动当前分支消息、日志和整理水位，文档保持原样 ----
  $('clearCurrentChatBtn').onclick = async () => {
    if (runtime.isBusy || runtime.isDeliveringBubbles || runtime.storageDegraded || runtime.libraryMutationBusy || runtime.profileSaveBusy) { showWarn('当前无法清空记录，请稍后重试'); return; }
    const char = getActiveCharacter(), state = runtime.state, epoch = runtime.libraryEpoch || 0;
    if (!char) return;
    const branchId = char.activeBranchId;
    const ok = await showConfirm({ title: '清空当前聊天记录', message: '清空与「' + char.name + '」当前分支的聊天与近期日志？人设、长期记忆、其他分支与小组件都会保留。', confirmText: '清空记录', danger: true });
    if (!ok || runtime.isBusy || runtime.isDeliveringBubbles || runtime.storageDegraded || runtime.libraryMutationBusy || state !== runtime.state || epoch !== (runtime.libraryEpoch || 0) || char !== getActiveCharacter() || branchId !== char.activeBranchId) return;
    runtime.memoryResetEpoch = (runtime.memoryResetEpoch || 0) + 1;
    setActiveMessages([]);
    char.dailyLogs = {};
    char.lastCuratedMsgId = '';
    char.lastCuratedAt = 0;
    syncActiveBranchMessages();
    flushActiveCharToList();
    (state.pendingImageTasks || []).filter(t => t && t.charId === char.id && !hasMessageInOtherBranch(char.id, t.placeholderId)).forEach(t => removePendingImageTask(t.placeholderId));
    if (runtime.windowAnchorByChar instanceof Map) {
      for (const key of [...runtime.windowAnchorByChar.keys()]) if (key === char.id || key.startsWith(char.id + '@')) runtime.windowAnchorByChar.delete(key);
    }
    ctx.fns.resetTransientChatState?.();
    runtime.visibleChatStart = -1;
    ctx.fns.refreshMemoryView?.();
    scheduleSave({ charId: char.id });
    ui.renderChat?.();
    ui.refreshCompanionHome?.();
    showWarn('已清空「' + char.name + '」的当前聊天；长期记忆保留', true, null, 2600);
  };

  // ---- 导出聊天 TXT ----
  $('exportChatTxtBtn').onclick = async () => {
    flushActiveCharToList();
    const active = getActiveCharacter();
    if (!active) return;
    const lines = active.messages
      .filter(m => m && !m.imgPending && (m.role === 'user' || m.role === 'assistant'))
      .map(m => {
        const who = m.role === 'user' ? '我' : (active.name || '伴侣');
        const ts = m.createdAt ? new Date(m.createdAt).toLocaleString('zh-CN', { hour12: false }) : '';
        const body = m.image ? `[图片] ${m.text || ''}`.trim() : (m.text || '');
        return `[${ts}] ${who}：${body}`;
      });
    const txt = `Roomi 聊天记录 · ${active.name || '伴侣'}\n导出时间：${new Date().toLocaleString('zh-CN', { hour12: false })}\n====================================\n\n` + lines.join('\n\n');
    const fileName = `roomi-chat-${ctx.fns.sanitizeFilePart?.(active.name, 'chat') || 'chat'}-${todayKey()}.txt`;
    const fs = window.Capacitor?.Plugins?.Filesystem;
    if (fs?.writeFile) {
      try {
        await fs.writeFile({ path: `Roomi/${fileName}`, data: txt, directory: 'DOCUMENTS', encoding: 'utf8', recursive: true });
        showWarn(`✓ 已导出到文档 Roomi/${fileName}`, true, null, 2600);
        return;
      } catch {}
    }
    const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  };

  // ---- 一键清理兼容缓存（与模型页重置缓存同源逻辑）----
  const clearCompatCacheBtn = $('clearCompatCacheBtn');
  if (clearCompatCacheBtn) {
    clearCompatCacheBtn.onclick = () => {
      clearModelCompatCache('', '', true);
      scheduleSave({ store: 'meta' });
      showWarn('已清理模型思考与识图兼容缓存，下一条消息会自动重新探测', true, null, 2600);
    };
  }

  // ---- 全量备份 / 恢复 / 重置 ----
  $('exportDataBtn').onclick = async () => {
    const btn = $('exportDataBtn');
    const includeKeys = $('cfgBackupIncludeKeys')?.checked !== false;
    const passEl = $('cfgBackupPassphrase');
    const passphrase = passEl ? passEl.value.trim() : '';
    if (includeKeys && !passphrase) {
      showWarn('含 Key 备份必须设置加密口令（不设口令请取消勾选含 Key）', false, null, 3400);
      passEl?.focus();
      return;
    }
    flushActiveCharToList();
    const backupState = typeof globalThis.structuredClone === 'function'
      ? globalThis.structuredClone(runtime.state)
      : JSON.parse(JSON.stringify(runtime.state));
    btn.disabled = true;
    btn.textContent = passphrase ? '加密备份中…' : '备份中…';
    try {
      const pkg = await buildBackupPackage(backupState, { includeKeys, passphrase, preferZip: true });
      const res = await saveLocalBackupFile(pkg.format === 'zip' ? pkg.zipBytes : pkg.jsonText, pkg.fileName);
      if (passEl) passEl.value = '';
      const keyTip = includeKeys ? '已加密含 Key' : '不含 Key';
      const locTip = res.mode === 'capacitor_documents' ? `已存至手机 ${res.path}` : `已导出 ${res.path}`;
      const skipped = Number(pkg.skippedMedia) || 0;
      if (skipped > 0) {
        showWarn(`备份已导出（${keyTip}），但有 ${skipped} 个媒体文件读取失败未打包，非完整备份：${locTip}`, false, null, 5600);
      } else {
        showWarn(`✓ 全量备份完成（${keyTip}）：${locTip}`, true, null, 4200);
      }
    } catch (err) {
      showWarn(`备份失败：${err.message || '请稍后重试'}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '一键备份';
    }
  };

  const importFileInput = $('importFileInput');
  $('importDataBtn').onclick = () => {
    if (!runtime.isBusy && !runtime.libraryMutationBusy) importFileInput.click();
  };
  importFileInput.onchange = async e => {
    const file = e.target.files?.[0];
    if (!file || runtime.isBusy || runtime.libraryMutationBusy) {
      importFileInput.value = '';
      return;
    }
    let ownsLibraryMutation = false;
    try {
      if (file.size > MAX_BACKUP_FILE_BYTES) {
        throw new Error('备份文件超过 80 MB，请确认是否选错了文件');
      }
      const impRes = await parseImportedBackupFile(file);
      let parsed = impRes.parsed;
      if (isEncryptedBackup(parsed)) {
        const pass = await showPrompt({
          title: '解密备份文件',
          message: '这是一份加密备份，请输入导出时设置的解密口令：',
          placeholder: '输入解密口令',
          inputType: 'password',
          confirmText: '解密'
        });
        if (pass === null) return;
        parsed = await decryptBackupPayload(parsed, pass.trim());
      }
      const importedMediaEntries = impRes.mediaEntries || [];
      const exportSkippedMediaIds = Array.isArray(parsed?._backupMeta?.skippedMediaIds)
        ? [...new Set(parsed._backupMeta.skippedMediaIds.map(id => String(id || '')).filter(Boolean))]
        : null;
      const exportSkippedMedia = Math.max(
        Number(parsed?._backupMeta?.skippedMedia) || 0,
        exportSkippedMediaIds?.length || 0
      );
      let totalSkippedMedia = (Number(impRes.skippedMediaCount) || 0) + exportSkippedMedia;
      const availableMediaIds = new Set(importedMediaEntries
        .map(e => String(e?.id || '').trim())
        .filter(id => isSafeMediaId(id)));
      const localOnlyMediaIds = new Set();
      const declaredPortableSkips = exportSkippedMedia + (Number(impRes.skippedMediaCount) || 0);
      if (!parsed || (!Array.isArray(parsed.characters) && (!Array.isArray(parsed.messages) || !Array.isArray(parsed.widgets)))) {
        throw new Error('备份文件格式不对');
      }
      validateImportedBackupData(parsed);
      {
        const initialMissing = missingPortableMediaIds(parsed, availableMediaIds);
        const undeclared = undeclaredPortableMediaIds(initialMissing, declaredPortableSkips, exportSkippedMediaIds);
        // 兼容旧的手工/本机续传包：只有严格读到本机字节的未入包引用才可继续使用，
        // 且必须在确认框和结果中告警。真正不存在的未声明引用仍在任何写入前拒绝。
        for (const id of undeclared) {
          const existing = await readMediaAsBytesStrict(`media:${id}`);
          if (existing?.bytes?.length) {
            availableMediaIds.add(id);
            localOnlyMediaIds.add(id);
          }
        }
        assertPortableMediaRefs(parsed, availableMediaIds, declaredPortableSkips, exportSkippedMediaIds);
        totalSkippedMedia += localOnlyMediaIds.size;
      }
      // v1.4.2 R-02：加密包要解密后才看得到 _backupMeta，所以检查放在这里
      const backupFv = assertBackupFormatCompatible(parsed);
      const sum = summarizeBackupData(parsed);
      const keyLabel = (sum.hasApiKey || sum.hasImgApiKey)
        ? `包含${[sum.hasApiKey ? '对话 API Key' : '', sum.hasImgApiKey ? '生图 Token' : ''].filter(Boolean).join('与')}`
        : '不含 API Key（仅同端点会保留当前密钥）';
      const legacyMediaTip = impRes.hasUnencryptedMediaInEncryptedZip
        ? '\n• 提示：此为旧版加密备份，内含媒体未经口令加密'
        : '';
      const exportSkippedTip = exportSkippedMedia > 0
        ? `\n• 注意：原备份导出时曾跳过 ${exportSkippedMedia} 个缺失媒体`
        : '';
      const localOnlyMediaTip = localOnlyMediaIds.size > 0
        ? `\n• 注意：${localOnlyMediaIds.size} 个媒体不在包内，将使用已核验的本机文件；这不是完整迁移包`
        : '';
      const ok = await showConfirm({
        title: '恢复本地备份',
        message:
          `确认恢复这份本地备份吗？（将覆盖当前本地数据）\n` +
          `• 角色数：${sum.charCount} 个\n` +
          `• 聊天记录：${sum.msgCount} 条（含 ${sum.imgCount} 张照片）\n` +
          `• 长期记忆：${sum.memCount} 条 · 小组件：${sum.widgetCount} 个\n` +
          `• 密钥：${keyLabel}` +
          (backupFv < 2 ? '\n• 注意：这是一份旧版备份，不含语音条' : '') +
          legacyMediaTip +
          exportSkippedTip +
          localOnlyMediaTip,
        confirmText: '确认恢复',
        danger: true
      });
      if (!ok) return;
      if (runtime.isBusy || runtime.libraryMutationBusy) { showWarn('TA 还在回复，等这条说完再恢复备份', false, null, 2800); return; }
      runtime.libraryMutationBusy = true;
      ownsLibraryMutation = true;

      const rollbackSnapshot = runtime.state;
      const prevDegraded = Boolean(runtime.storageDegraded);
      const prevS = runtime.state.settings || {};
      const prevKey = prevS.apiKey;
      const prevUtilityKey = prevS.utilityApiKey;
      const prevTtsKey = prevS.ttsApiKey;
      const prevProfiles = JSON.parse(JSON.stringify(prevS.providerProfiles || {}));
      const prevImgKey = prevS.imgApiKey;
      const prevMsImgKey = prevS.msImgApiKey;
      const prevOpenaiImgKey = prevS.openaiImgApiKey;
      const prevChatBase = normalizeEndpointUrl(prevS.baseUrl);
      const prevUtilityBase = normalizeEndpointUrl(prevS.utilityBaseUrl || prevS.baseUrl);
      const prevTtsBase = normalizeEndpointUrl(prevS.ttsBaseUrl || prevS.baseUrl);
      const prevImgBase = normalizeEndpointUrl(prevS.imgBaseUrl || prevS.baseUrl);
      const prevPin = prevS.privacyPin;
      const prevLock = prevS.privacyLock;
      const prevMediaBackups = [];
      const createdMediaIds = new Set();
      const importMediaIds = [
        ...importedMediaEntries.map(e => String(e?.id || '').trim()),
        ...localOnlyMediaIds
      ].filter(id => isSafeMediaId(id));
      const gcGuard = beginImportMediaGuard(importMediaIds);
      let committedToDb = false;
      let commitAttempted = false;
      let reminderApi = null;
      let reminderSnapshot = null;
      let reminderCommitError = null;
      let reminderRestoreError = null;
      try {
        // 先校验并归一化导入数据，再动媒体和写盘
        const nextState = normalizeState(parsed);
        const nextChatBase = normalizeEndpointUrl(nextState.settings.baseUrl);
        const nextUtilityBase = normalizeEndpointUrl(nextState.settings.utilityBaseUrl || nextState.settings.baseUrl);
        const nextTtsBase = normalizeEndpointUrl(nextState.settings.ttsBaseUrl || nextState.settings.baseUrl);
        const nextImgBase = normalizeEndpointUrl(nextState.settings.imgBaseUrl || nextState.settings.baseUrl);
        const backupHadTtsKey = Boolean(String(parsed?.settings?.ttsApiKey || '').trim());
        // P1-03: 只有目标端点与本机原端点一致时才允许继承本机密钥，禁止第三方备份把本机 Key 带去陌生 URL
        let inheritedChatKey = false;
        if (!nextState.settings.apiKey && prevKey && nextChatBase && nextChatBase === prevChatBase) {
          nextState.settings.apiKey = prevKey;
          inheritedChatKey = true;
        }
        if (!nextState.settings.utilityApiKey && prevUtilityKey && nextUtilityBase && nextUtilityBase === prevUtilityBase) {
          nextState.settings.utilityApiKey = prevUtilityKey;
        }
        if (!nextState.settings.ttsApiKey && prevTtsKey && nextTtsBase && nextTtsBase === prevTtsBase) {
          nextState.settings.ttsApiKey = prevTtsKey;
        }
        // P1-02: 外部无密钥备份带陌生生图/语音端点时，禁止凭备份内 reuse 开关窃取保留的本机主 Key
        if (inheritedChatKey && nextState.settings.imgBaseUrl && nextImgBase && nextImgBase !== prevImgBase && nextImgBase !== prevChatBase) {
          nextState.settings.imgReuseChatKey = false;
        }
        if ((inheritedChatKey || !backupHadTtsKey) && nextState.settings.ttsBaseUrl && nextTtsBase && nextTtsBase !== prevTtsBase && nextTtsBase !== prevChatBase) {
          nextState.settings.ttsReuseChat = false;
        }
        if (nextState.settings.providerProfiles && typeof nextState.settings.providerProfiles === 'object') {
          for (const [slot, prof] of Object.entries(prevProfiles)) {
            if (!prof?.apiKey) continue;
            const curProf = nextState.settings.providerProfiles[slot];
            if (!curProf) {
              if (!nextChatBase || normalizeEndpointUrl(prof.baseUrl) === nextChatBase) {
                nextState.settings.providerProfiles[slot] = { ...prof };
              }
            } else if (!curProf.apiKey) {
              const curProfBase = normalizeEndpointUrl(curProf.baseUrl || nextState.settings.baseUrl);
              const prevProfBase = normalizeEndpointUrl(prof.baseUrl || prevS.baseUrl);
              if (curProfBase && prevProfBase && curProfBase === prevProfBase) {
                nextState.settings.providerProfiles[slot].apiKey = prof.apiKey;
              }
            }
          }
        }
        if (!nextState.settings.imgApiKey && prevImgKey) {
          const prevImgProvider = String(prevS.imgProvider || 'off');
          const nextImgProvider = String(nextState.settings.imgProvider || 'off');
          const sameImgProvider = prevImgProvider === nextImgProvider;
          // ModelScope 实际端点固定；OpenAI 兼容渠道必须比较真实生效的 URL。
          // 无论闲置 imgBaseUrl 是否碰巧相同，legacy 别名都不得跨 provider 继承。
          const sameImgEp = sameImgProvider && (
            nextImgProvider === 'modelscope'
            || (nextImgProvider !== 'off' && nextImgBase && nextImgBase === prevImgBase)
          );
          if (sameImgEp) nextState.settings.imgApiKey = prevImgKey;
        }
        if (!nextState.settings.msImgApiKey && prevMsImgKey && nextState.settings.imgProvider === 'modelscope') {
          nextState.settings.msImgApiKey = prevMsImgKey;
        }
        if (!nextState.settings.openaiImgApiKey && prevOpenaiImgKey && nextImgBase && nextImgBase === prevImgBase) {
          nextState.settings.openaiImgApiKey = prevOpenaiImgKey;
        }
        if (inheritedChatKey) {
          for (const c of (nextState.characters || [])) {
            if (c?.modelOverride?.enabled && !c.modelOverride.apiKey) {
              const ovBase = normalizeEndpointUrl(c.modelOverride.baseUrl);
              if (ovBase && ovBase !== nextChatBase) c.modelOverride.enabled = false;
            }
          }
        }
        // P1-04: 校验导入的 pendingImageTasks，拦截跨源/非可信轮询 URL 防止重启恢复时外发本机 Key
        if (Array.isArray(nextState.pendingImageTasks)) {
          const trustedImgOrigin = (() => {
            try { return nextImgBase ? new URL(nextImgBase).origin : ''; } catch { return ''; }
          })();
          nextState.pendingImageTasks = nextState.pendingImageTasks.filter(t => {
            if (!t || !t.placeholderId || !t.taskId) return false;
            const isMs = t.provider === 'modelscope';
            const allowedOrigin = isMs ? 'https://api-inference.modelscope.cn' : trustedImgOrigin;
            if (!allowedOrigin) return false;
            if (!isMs && !sum.hasImgApiKey && inheritedChatKey && (!nextImgBase || nextImgBase !== prevImgBase)) {
              return false;
            }
            const rawUrls = [t.pollUrl, ...(Array.isArray(t.candidateUrls) ? t.candidateUrls : [])].filter(Boolean);
            const validUrls = rawUrls.filter(u => {
              try { return new URL(String(u)).origin === allowedOrigin; } catch { return false; }
            });
            if (!validUrls.length || validUrls.length !== rawUrls.length) return false;
            t.candidateUrls = validUrls;
            t.pollUrl = validUrls[0];
            return true;
          });
        }
        if (!nextState.settings.privacyPin && prevPin) {
          nextState.settings.privacyPin = prevPin;
          nextState.settings.privacyLock = prevLock;
        }

        // 先排空旧状态的在途写入并吊销旧小组件授权与旧库后台任务（P1-07/P2-04）
        await cancelPendingSavesAndWait();
        runtime.iframeRegistry.clear();

        if (importedMediaEntries.length) {
          // B03 / P1-05: 覆盖同名媒体前严格快照旧字节；若读失败则立即中止，避免覆盖后无法回滚
          for (const entry of importedMediaEntries) {
            const safeId = isSafeMediaId(String(entry?.id || '').trim()) ? String(entry.id).trim() : '';
            if (!safeId) continue;
            const existing = await readMediaAsBytesStrict(`media:${safeId}`);
            if (existing) {
              prevMediaBackups.push({ id: safeId, ext: existing.ext, mime: existing.mime, bytes: existing.bytes });
            } else {
              createdMediaIds.add(safeId);
            }
          }
          const mediaRes = await restoreMediaEntries(importedMediaEntries, { strict: true });
          totalSkippedMedia += Number(mediaRes?.skipped) || 0;
          if ((Number(mediaRes?.skipped) || 0) > 0) {
            throw new Error(`有 ${mediaRes.skipped} 个媒体写入失败`);
          }
        }
        await extractAllInlineDataUrlsToMedia(nextState, {
          onCreated(id) {
            createdMediaIds.add(id);
            gcGuard.addProtectedId(id);
          }
        });
        {
          // 内联图片/语音可能已转换成新 media: 引用，提交前再按最终状态对账一次。
          const finalAvailableIds = new Set([...availableMediaIds, ...createdMediaIds]);
          const finalMissing = assertPortableMediaRefs(
            nextState, finalAvailableIds, declaredPortableSkips, exportSkippedMediaIds
          );
          totalSkippedMedia = Math.max(totalSkippedMedia, finalMissing.length);
        }

        // 准备阶段只保存独立提醒快照并使旧异步任务失效；旧业务数组和原生通知
        // 必须保留到新库提交之后，失败才可真正补偿。
        reminderApi = await import('./reminders.js');
        reminderSnapshot = reminderApi.beginContextReminderReplacement();

        // Drain writes produced during media preparation, then commit through the same chain
        // used by ordinary saves so late flushes cannot overtake the library snapshot.
        await cancelPendingSavesAndWait();
        bumpLibraryEpoch();
        commitAttempted = true;
        runtime.state = nextState;
        await commitStateSnapshotNow(nextState);
        committedToDb = true;
        try {
          await reminderApi.commitContextReminderReplacement(reminderSnapshot);
        } catch (remErr) {
          reminderCommitError = remErr;
        }
        // v1.4.2 R-09：仅在写库真正成功后才解除只读降级，避免写入失败后失去写保护
        runtime.storageDegraded = false;
        try {
          stopAmbient();
          stopVoice();
          ctx.fns.resetTransientChatState?.();
          ctx.fns.applyTheme?.(runtime.state.settings.theme);
          applyTypographyAndWallpaperVars();
          ui.renderHeader?.();
          ui.syncChatModeQuickBtn?.();
          ui.renderChat?.();
          ui.renderWidgets?.();
          renderMomentsView();
          ctx.fns.refreshMemoryView?.();
          ui.syncDailyNotifications?.(runtime.state.settings.dailyNotify);
          try {
            await reminderApi.restoreScheduledReminders({ strict: true });
          } catch (remErr) {
            reminderRestoreError = remErr;
          }
          void resumePendingImageTasks();
          settingsModal.classList.remove('show');
        } catch (renderErr) {
          console.warn('[roomi] 导入后界面刷新异常', renderErr);
        }
        const skipNote = totalSkippedMedia > 0 ? `（有 ${totalSkippedMedia} 个缺失或跳过媒体，请检查提示）` : '';
        const reminderNotes = [];
        if (reminderCommitError) reminderNotes.push('旧系统提醒撤回失败，请在系统通知中检查');
        if (reminderRestoreError) reminderNotes.push('新提醒重排失败');
        const reminderNote = reminderNotes.length ? `（${reminderNotes.join('；')}）` : '';
        showWarn(
          `✓ 已恢复 ${sum.charCount} 个角色与 ${sum.msgCount} 条聊天记录${skipNote}${reminderNote}`,
          totalSkippedMedia === 0 && !reminderCommitError && !reminderRestoreError,
          null,
          reminderNotes.length ? 6200 : 3800
        );
      } catch (restoreErr) {
        if (!committedToDb) {
          const rollbackErrors = [];
          let reminderRollbackError = null;
          // Invalidate work owned by the candidate library before any rollback await.
          bumpLibraryEpoch();
          runtime.state = rollbackSnapshot;
          for (const bak of prevMediaBackups) {
            try {
              await saveMediaFromBytes(bak.bytes, bak.ext || 'jpg', bak.mime || mimeFromExt(bak.ext || 'jpg'), bak.id, { strict: true });
            } catch (rbErr) {
              rollbackErrors.push(rbErr);
            }
          }
          for (const newId of createdMediaIds) {
            try {
              await deleteMediaById(newId);
            } catch (delErr) {
              rollbackErrors.push(delErr);
            }
          }
          try {
            await cancelPendingSavesAndWait();
            // A failure before the first snapshot write must never write a degraded/default
            // in-memory rollback over the only remaining on-disk copy.
            if (commitAttempted) await commitStateSnapshotNow(rollbackSnapshot);
          } catch (stateRollbackErr) {
            rollbackErrors.push(stateRollbackErr);
          }
          runtime.storageDegraded = rollbackErrors.length ? true : prevDegraded;
          if (reminderSnapshot && reminderApi) {
            try {
              await reminderApi.rollbackContextReminderReplacement(reminderSnapshot);
            } catch (remRbErr) {
              reminderRollbackError = remRbErr;
            }
          }
          try {
            ctx.fns.applyTheme?.(runtime.state.settings.theme);
            ui.renderHeader?.();
            ui.renderChat?.();
            ui.renderWidgets?.();
          } catch {}
          if (rollbackErrors.length || reminderRollbackError) {
            const reminderDetail = reminderRollbackError ? `；旧提醒重排失败：${reminderRollbackError.message || '未知错误'}` : '';
            throw new Error(`恢复写入异常，且部分媒体、状态或提醒回滚失败（${restoreErr.message || '未知错误'}${reminderDetail}）`);
          }
          throw new Error(`恢复写入异常，已自动回滚原数据（${restoreErr.message || '未知错误'}）`);
        }
        throw restoreErr;
      } finally {
        gcGuard.release();
      }
    } catch (err) {
      showWarn(`导入失败：${err.message}`);
    } finally {
      if (ownsLibraryMutation) runtime.libraryMutationBusy = false;
      importFileInput.value = '';
    }
  };

  $('resetAllBtn').onclick = async () => {
    if (runtime.isBusy || runtime.libraryMutationBusy) { showWarn('TA 还在回复，等这条说完再重置', false, null, 2800); return; }
    const ok = await showConfirm({
      title: '彻底重置数据',
      message: '确定清空所有角色、聊天记录和自定义小组件吗？此操作无法撤销。',
      confirmText: '彻底重置',
      danger: true
    });
    if (!ok) return;
    if (runtime.isBusy || runtime.libraryMutationBusy) { showWarn('TA 还在回复，等这条说完再重置', false, null, 2800); return; }
    runtime.libraryMutationBusy = true;
    try {
    await cancelPendingSavesAndWait();
    bumpLibraryEpoch();
    let reminderApi = null;
    let reminderSnapshot = null;
    try {
      reminderApi = await import('./reminders.js');
      reminderSnapshot = reminderApi.beginContextReminderReplacement();
    } catch (remErr) {
      showWarn(`彻底重置未开始，提醒快照失败（${remErr?.message || '未知错误'}）`);
      return;
    }
    try {
      await removeStateStorageNow();
      // Once deletion commits, only the fresh state may be written by later queued saves.
      runtime.state = defaultState();
      runtime.storageDegraded = false;
    } catch (err) {
      let reminderRollbackError = null;
      try {
        await reminderApi.rollbackContextReminderReplacement(reminderSnapshot);
      } catch (remRbErr) {
        reminderRollbackError = remRbErr;
      }
      const reminderDetail = reminderRollbackError
        ? `；旧提醒重排也失败（${reminderRollbackError?.message || '未知错误'}）`
        : '；旧提醒已恢复';
      runtime.storageDegraded = true;
      showWarn(`彻底重置未完成，底层数据清除失败（${err?.message || '请稍后重试'}）${reminderDetail}；已进入只读保护，请刷新后重试`);
      return;
    }
    let reminderCommitError = null;
    try {
      await reminderApi.commitContextReminderReplacement(reminderSnapshot);
    } catch (remErr) {
      reminderCommitError = remErr;
    }
    if (typeof window !== 'undefined') window.__roomiCorruptNotice = false;
    stopAmbient();
    stopVoice();
    ctx.fns.resetTransientChatState?.();
    ctx.fns.applyTheme?.(runtime.state.settings.theme);
    applyTypographyAndWallpaperVars();
    ui.renderHeader?.();
    ui.syncChatModeQuickBtn?.();
    ui.renderChat?.();
    ui.renderWidgets?.();
    renderMomentsView();
    ctx.fns.refreshMemoryView?.();
    ui.syncDailyNotifications?.(runtime.state.settings.dailyNotify);
    settingsModal.classList.remove('show');
    window.scrollTo?.(0, 0);
    document.getElementById('chatScroll')?.scrollTo?.(0, 0);
    if (reminderCommitError) {
      showWarn(`数据已重置，但旧系统提醒撤回失败，请在系统通知中检查（${reminderCommitError?.message || '未知错误'}）`, false, null, 6200);
    }
    } finally {
      runtime.libraryMutationBusy = false;
    }
  };

  function loadFromState() {
    const st = runtime.state.settings;
    $('cfgCuratorAutoMerge').checked = st.curatorAutoMerge === true;
    $('cfgDebounceSend').checked = Boolean(st.debounceSend);
    $('cfgAutoGreet').checked = st.autoGreetOnOpen !== false;
    $('cfgDailyNotify').checked = Boolean(st.dailyNotify);
    $('cfgNotifyMorning').value = st.notifyMorning || '08:30';
    $('cfgNotifyNight').value = st.notifyNight || '23:30';
    syncNotifyTimesRowUI();
    $('cfgPrivacyLock').checked = Boolean(st.privacyLock);
    // v1.4.0 互动开关
    const cn = $('cfgContextNotify');
    if (cn) cn.checked = st.contextNotify === true;
    const gm = $('cfgGroupMemory');
    if (gm) gm.checked = st.groupMemory !== false;
    // v1.4.0：备份口令框只在「含 Key」时才展开
    const incKeys = $('cfgBackupIncludeKeys');
    if (incKeys) incKeys.checked = st.backupIncludeKeys !== false;
    const passWrap = $('backupPassWrap');
    if (passWrap) passWrap.style.display = (incKeys && incKeys.checked === false) ? 'none' : 'block';
    draft.privacyPin = st.privacyPin || '';
    syncPrivacyPinStatusUI();
  }

  $('cfgBackupIncludeKeys')?.addEventListener('change', () => {
    const passWrap = $('backupPassWrap');
    if (passWrap) passWrap.style.display = $('cfgBackupIncludeKeys').checked ? 'block' : 'none';
  });

  return {
    loadFromState,
    syncNotifyTimesRowUI,
    syncPrivacyPinStatusUI
  };
}
