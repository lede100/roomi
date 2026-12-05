#!/usr/bin/env node
// Roomi storage/backup repair regression: real Chrome + real IndexedDB.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RESULT_PATH = process.platform === 'win32'
  ? join(process.env.TEMP || 'C:/Users/ADMINI~1/AppData/Local/Temp', 'roomi-storage-repair-result.json')
  : '/tmp/roomi-storage-repair-result.json';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2'
};

const server = await new Promise(resolveServer => {
  const s = createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const rel = normalize(urlPath === '/' ? 'index.html' : urlPath.replace(/^[/\\]+/, ''));
      const filePath = resolve(ROOT, rel);
      if (filePath !== ROOT && !filePath.startsWith(ROOT + sep)) {
        res.writeHead(403).end(); return;
      }
      const body = await readFile(filePath);
      res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  s.listen(0, '127.0.0.1', () => resolveServer(s));
});
const baseURL = `http://127.0.0.1:${server.address().port}/index.html`;
const browser = await chromium.launch({
  executablePath: existsSync(CHROME) ? CHROME : undefined,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage']
});

const results = [];
let passed = 0;
let failed = 0;

async function poll(page, fn, arg = null, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await page.evaluate(fn, arg);
    if (last) return last;
    await page.waitForTimeout(50);
  }
  throw new Error(`页面状态轮询超时：${String(last).slice(0, 300)}`);
}

async function newPage() {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const page = await context.newPage();
  const events = { pageerror: [], consoleError: [], requestfailed: [] };
  page.on('pageerror', err => events.pageerror.push(String(err?.message || err)));
  page.on('console', msg => { if (msg.type() === 'error') events.consoleError.push(msg.text()); });
  page.on('requestfailed', req => events.requestfailed.push(`${req.method()} ${req.url()} ${req.failure()?.errorText || ''}`));
  await page.goto(baseURL, { waitUntil: 'load', timeout: 30000 });
  await poll(page, () => Boolean(document.getElementById('importFileInput')?.onchange && window.fflate?.zipSync));
  await page.evaluate(async () => {
    const { runtime } = await import('/js/state.js');
    runtime.state.settings.autoBackup = false;
    runtime.state.settings.autoGreetOnOpen = false;
    runtime.state.settings.autoReact = false;
  });
  return { context, page, events };
}

async function runCase(name, fn) {
  const { context, page, events } = await newPage();
  const startedAt = Date.now();
  try {
    await fn(page);
    const unexpected = Object.entries(events).filter(([, list]) => list.length);
    assert.deepEqual(unexpected, [], `浏览器错误事件：${JSON.stringify(events)}`);
    passed++;
    results.push({ name, ok: true, durationMs: Date.now() - startedAt, events });
    console.log(`  ✓ ${name} (${Date.now() - startedAt}ms)`);
  } catch (err) {
    failed++;
    results.push({ name, ok: false, error: String(err?.stack || err), durationMs: Date.now() - startedAt, events });
    console.error(`  ✗ ${name}\n${err?.stack || err}`);
  } finally {
    await context.close();
  }
}

async function requestResetViaUi(page) {
  if (!(await page.locator('#settingsModal.show').count())) await page.locator('#openSettingsBtn').click();
  await page.locator('#settingsModal.show').waitFor();
  await page.locator('#setTabBar [data-set-tab="data"]').click();
  if (!(await page.locator('#accBackup').evaluate(el => el.open))) await page.locator('#accBackup > summary').click();
  await page.locator('#accBackup #resetAllBtn').click();
}

async function confirmImport(page) {
  await page.locator('#appDialogBackdrop.show').waitFor({ timeout: 10000 });
  await page.click('#appDialogConfirmBtn');
}

async function setJsonImport(page, name, text) {
  await page.setInputFiles('#importFileInput', {
    name, mimeType: 'application/json', buffer: Buffer.from(text)
  });
}

try {
  await runCase('S-STORAGE-01 重复等待者与首次 flush 都拒绝失败提交，随后无新 mutation 可补写', async page => {
    const out = await page.evaluate(async () => {
      const state = await import('/js/state.js');
      const { runtime, defaultState, cancelPendingSavesAndWait, scheduleSave, flushSaveNow } = state;
      await cancelPendingSavesAndWait();
      runtime.state = defaultState();
      runtime.storageDegraded = false;
      const initial = await flushSaveNow({ force: true, all: true });
      scheduleSave({ all: true });
      const originalPut = IDBObjectStore.prototype.put;
      let failures = 2;
      let attempts = 0;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'meta' && failures > 0) {
          failures--; attempts++;
          throw new DOMException('controlled duplicate-flush failure', 'QuotaExceededError');
        }
        return originalPut.apply(this, args);
      };
      let first;
      let duplicate;
      try {
        const p1 = flushSaveNow();
        const p2 = flushSaveNow();
        [first, duplicate] = await Promise.all([p1, p2]);
      } finally {
        IDBObjectStore.prototype.put = originalPut;
      }
      const recovered = await flushSaveNow();
      const unchanged = await flushSaveNow();
      return { initial, first, duplicate, recovered, unchanged, attempts, failures };
    });
    assert.deepEqual(out, { initial: true, first: false, duplicate: false, recovered: true, unchanged: true, attempts: 2, failures: 0 });
  });

  await runCase('前序失败后排队的新提交成功时，返回值与真实 IndexedDB 一致', async page => {
    const out = await page.evaluate(async () => {
      const { runtime, cancelPendingSavesAndWait, scheduleSave, flushSaveNow } = await import('/js/state.js');
      const { StorageAdapter } = await import('/js/storage.js');
      const { dbGet, DB_STORES } = await import('/js/db.js');
      await cancelPendingSavesAndWait();
      const originalSet = StorageAdapter.set;
      let release, signalStarted;
      const gate = new Promise(resolve => { release = resolve; });
      const started = new Promise(resolve => { signalStarted = resolve; });
      let attempts = 0;
      StorageAdapter.set = async (...args) => {
        if (++attempts === 1) {
          signalStarted();
          await gate;
          throw new Error('controlled first-save failure');
        }
        return originalSet(...args);
      };
      try {
        runtime.state.settings.userName = 'first';
        scheduleSave({ all: true });
        const first = flushSaveNow();
        await started;
        runtime.state.settings.userName = 'second';
        scheduleSave({ all: true });
        const second = flushSaveNow({ force: true, all: true });
        release();
        const results = await Promise.all([first, second]);
        const stored = await dbGet(DB_STORES.META, 'root_v2');
        return { results, attempts, persisted: stored.settings.userName, unchanged: await flushSaveNow() };
      } finally {
        release();
        StorageAdapter.set = originalSet;
      }
    });
    assert.deepEqual(out, { results: [false, true], attempts: 2, persisted: 'second', unchanged: true });
  });

  await runCase('S-STORAGE-02 冷启动损坏读失败后，全量写按实际旧键权威清除角色与消息', async page => {
    const out = await page.evaluate(async () => {
      const { runtime, cancelPendingSavesAndWait } = await import('/js/state.js');
      const dbMod = await import('/js/db.js');
      const { DB_STORES, openRoomiDB, dbGetAllKeys, dbGet } = dbMod;
      await cancelPendingSavesAndWait();
      runtime.storageDegraded = true;
      const db = await openRoomiDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction([DB_STORES.META, DB_STORES.CHARACTERS, DB_STORES.MESSAGES], 'readwrite');
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
        tx.objectStore(DB_STORES.CHARACTERS).clear();
        tx.objectStore(DB_STORES.MESSAGES).clear();
        tx.objectStore(DB_STORES.CHARACTERS).put({ id: 'old-a', name: '旧A' }, 'old-a');
        tx.objectStore(DB_STORES.CHARACTERS).put({ id: 'old-orphan', name: '旧孤立' }, 'old-orphan');
        tx.objectStore(DB_STORES.MESSAGES).put({ corrupt: true }, 'old-a');
        tx.objectStore(DB_STORES.MESSAGES).put([], 'old-orphan');
        tx.objectStore(DB_STORES.META).put({ schemaVersion: 2, characterOrder: ['old-a'], settings: {} }, 'root_v2');
        tx.objectStore(DB_STORES.META).put({ retained: true }, 'corrupt_backup_keep');
      });
      const cold = await import(`/js/storage.js?cold-recovery=${Date.now()}`);
      let corruptCode = '';
      try { await cold.StorageAdapter.get(cold.STORE_KEY); } catch (err) { corruptCode = err?.code || ''; }
      await cold.StorageAdapter.set(cold.STORE_KEY, {
        settings: {}, activeCharId: 'new-b', activeGroupId: '', stickers: [],
        nonVisionModels: [], nonThinkingModels: [], noReasoningModels: [], pendingImageTasks: [],
        characters: [{ id: 'new-b', name: '新B', messages: [{ id: 'b1', role: 'user', text: 'B' }] }],
        diaries: {}, moments: [], worldbook: [], groups: []
      });
      const charKeys = await dbGetAllKeys(DB_STORES.CHARACTERS);
      const msgKeys = await dbGetAllKeys(DB_STORES.MESSAGES);
      const reread = await cold.StorageAdapter.get(cold.STORE_KEY);
      const corruptBackup = await dbGet(DB_STORES.META, 'corrupt_backup_keep');
      return {
        corruptCode, charKeys, msgKeys,
        rereadIds: reread.characters.map(c => c.id),
        rereadMessages: reread.characters[0].messages.map(m => m.id),
        corruptBackupRetained: corruptBackup?.retained === true
      };
    });
    assert.equal(out.corruptCode, 'CORRUPT_V2_SHARD');
    assert.deepEqual(out.charKeys, ['new-b']);
    assert.deepEqual(out.msgKeys, ['new-b']);
    assert.deepEqual(out.rereadIds, ['new-b']);
    assert.deepEqual(out.rereadMessages, ['b1']);
    assert.equal(out.corruptBackupRetained, true);
  });

  await runCase('S-STORAGE-03 33MiB+ 加密 envelope 可回导，内层普通媒体与 envelope 仍有界', async page => {
    const out = await page.evaluate(async () => {
      const media = await import('/js/media-store.js');
      const backup = await import('/js/backup.js');
      const ids = [];
      const guard = media.beginImportMediaGuard(ids);
      try {
        const messages = [];
        for (let i = 0; i < 11; i++) {
          const bytes = new Uint8Array(3 * 1024 * 1024);
          bytes[0] = i + 1; bytes[bytes.length - 1] = 255 - i;
          const id = `large-${i}.png`;
          ids.push(id); guard.addProtectedId(id);
          await media.saveMediaFromBytes(bytes, 'png', 'image/png', id, { strict: true });
          messages.push({ id: `large-msg-${i}`, role: 'user', text: '', image: `media:${id}`, createdAt: i + 1 });
        }
        const state = {
          settings: { apiKey: 'large-backup-key' }, characters: [{ id: 'large-char', name: '大包', messages }]
        };
        const pkg = await backup.buildBackupPackage(state,
          { includeKeys: false, passphrase: 'envelope-roundtrip-pass', preferZip: true, compact: true });
        const pkgWithKeys = await backup.buildBackupPackage(state,
          { includeKeys: true, passphrase: 'envelope-roundtrip-pass', preferZip: true, compact: true });
        const outerEntries = backup.unzipWithBudget(pkg.zipBytes, { allowEncryptedEnvelope: true });
        const envelopeBytes = outerEntries['archive.enc']?.length || 0;
        const parsed = await backup.parseImportedBackupFile(new File([pkg.zipBytes], pkg.fileName, { type: 'application/zip' }));
        const decrypted = await backup.decryptBackupPayload(parsed.parsed, 'envelope-roundtrip-pass');
        const parsedWithKeys = await backup.parseImportedBackupFile(new File([pkgWithKeys.zipBytes], pkgWithKeys.fileName, { type: 'application/zip' }));
        const decryptedWithKeys = await backup.decryptBackupPayload(parsedWithKeys.parsed, 'envelope-roundtrip-pass');
        const restoredIds = parsed.mediaEntries.map(e => e.id).sort();
        const ordinaryZip = window.fflate.zipSync({ 'media/ordinary.bin': new Uint8Array(2048) });
        let ordinaryRejected = false;
        try { backup.unzipWithBudget(ordinaryZip, { maxEntryBytes: 1024 }); } catch { ordinaryRejected = true; }
        const envelopeZip = window.fflate.zipSync({ 'archive.enc': new Uint8Array(2048) });
        let envelopeRejected = false;
        let defaultInnerEnvelopeRejected = false;
        try {
          backup.unzipWithBudget(envelopeZip, { allowEncryptedEnvelope: true, maxEncryptedEnvelopeBytes: 1024 });
        } catch { envelopeRejected = true; }
        try { backup.unzipWithBudget(envelopeZip, { maxEntryBytes: 1024 }); } catch { defaultInnerEnvelopeRejected = true; }
        return {
          envelopeBytes, packageBytes: pkg.zipBytes.length, skippedMedia: pkg.skippedMedia,
          restoredCount: restoredIds.length, restoredIdsMatch: JSON.stringify(restoredIds) === JSON.stringify([...ids].sort()),
          decryptedMessages: decrypted.characters[0].messages.length,
          withKeysPackageBytes: pkgWithKeys.zipBytes.length,
          withKeysRestoredCount: parsedWithKeys.mediaEntries.length,
          withKeysApiKey: decryptedWithKeys.settings.apiKey,
          ordinaryRejected, envelopeRejected, defaultInnerEnvelopeRejected,
          maxEnvelope: backup.MAX_ENCRYPTED_ENVELOPE_BYTES, maxFile: backup.MAX_BACKUP_FILE_BYTES
        };
      } finally { guard.release(); }
    });
    assert.ok(out.envelopeBytes > 32 * 1024 * 1024, JSON.stringify(out));
    assert.ok(out.packageBytes < 80 * 1024 * 1024, JSON.stringify(out));
    assert.equal(out.skippedMedia, 0);
    assert.equal(out.restoredCount, 11);
    assert.equal(out.restoredIdsMatch, true);
    assert.equal(out.decryptedMessages, 11);
    assert.ok(out.withKeysPackageBytes < 80 * 1024 * 1024);
    assert.equal(out.withKeysRestoredCount, 11);
    assert.equal(out.withKeysApiKey, 'large-backup-key');
    assert.equal(out.ordinaryRejected, true);
    assert.equal(out.envelopeRejected, true);
    assert.equal(out.defaultInnerEnvelopeRejected, true);
    assert.equal(out.maxEnvelope, out.maxFile);
  });

  await runCase('S-STORAGE-06 + D03 消息/群聊结构校验与备份 iterable 防线', async page => {
    const out = await page.evaluate(async () => {
      const { validateImportedBackupData } = await import('/js/ui-settings-data.js');
      const { buildBackupPackage } = await import('/js/backup.js');
      const base = () => ({
        settings: { _v: 15 }, activeCharId: 'c',
        characters: [{ id: 'c', name: 'C', messages: [{ id: 'm1', role: 'user', text: 'ok' }] }],
        groups: []
      });
      const rejects = (value, pattern) => {
        try { validateImportedBackupData(value); return false; } catch (err) { return pattern.test(String(err?.message || err)); }
      };
      const duplicate = base();
      duplicate.characters[0].messages.push({ id: 'm1', role: 'assistant', text: 'dup' });
      const nullMessage = base(); nullMessage.characters[0].messages.push(null);
      const objectText = base(); objectText.characters[0].messages[0].text = { bad: true };
      const badGroup = base(); badGroup.groups = [{ id: 'g', messages: {} }];
      const missingGroupMessages = base(); missingGroupMessages.groups = [{ id: 'g' }];
      const branchDup = base();
      branchDup.characters[0].branches = [{ id: 'fork', messages: [{ id: 'x' }, { id: 'x' }] }];
      const validAttachments = base();
      validAttachments.characters[0].messages = [{ id: 'attachment', role: 'user', image: 'data:image/png;base64,AA==' }];
      validAttachments.characters[0].branches = [
        { id: 'main', messages: validAttachments.characters[0].messages },
        { id: 'fork', messages: [{ id: 'attachment', role: 'assistant', text: '跨分支允许同 ID' }] }
      ];
      let validAccepted = true;
      try { validateImportedBackupData(validAttachments); } catch { validAccepted = false; }
      const dirtyGroupBackup = await buildBackupPackage({
        settings: {}, characters: [{ id: 'c', messages: [] }], groups: [{ id: 'g', messages: { notIterable: true } }]
      }, { includeKeys: false, preferZip: true });
      return {
        duplicate: rejects(duplicate, /重复消息 ID/),
        nullMessage: rejects(nullMessage, /消息记录损坏/),
        objectText: rejects(objectText, /text 不是字符串/),
        badGroup: rejects(badGroup, /消息数组/),
        missingGroupMessages: rejects(missingGroupMessages, /消息数组/),
        branchDup: rejects(branchDup, /重复消息 ID/),
        validAccepted,
        dirtyGroupBackupBytes: dirtyGroupBackup.zipBytes.length
      };
    });
    assert.deepEqual(out, {
      duplicate: true, nullMessage: true, objectText: true, badGroup: true, missingGroupMessages: true, branchDup: true,
      validAccepted: true, dirtyGroupBackupBytes: out.dirtyGroupBackupBytes
    });
    assert.ok(out.dirtyGroupBackupBytes > 0);
  });

  await runCase('D03 实际导入重复消息 ID 被拒绝，原运行时/IDB/媒体保持不变', async page => {
    const before = await page.evaluate(async () => {
      const { runtime, cancelPendingSavesAndWait } = await import('/js/state.js');
      const { StorageAdapter, STORE_KEY } = await import('/js/storage.js');
      const { dbGet, dbGetAllKeys, DB_STORES } = await import('/js/db.js');
      await cancelPendingSavesAndWait();
      await StorageAdapter.set(STORE_KEY, runtime.state);
      return {
        state: JSON.stringify(runtime.state), savedAt: (await dbGet(DB_STORES.META, 'root_v2')).savedAt,
        media: await dbGetAllKeys(DB_STORES.MEDIA_BLOBS)
      };
    });
    const bad = {
      settings: { _v: 15 }, activeCharId: 'dup-c', characters: [{
        id: 'dup-c', name: '重复', messages: [
          { id: 'same', role: 'user', image: 'data:image/png;base64,iVBORw0KGgo=' },
          { id: 'same', role: 'assistant', text: '第二条' }
        ]
      }], groups: []
    };
    await setJsonImport(page, 'duplicate.json', JSON.stringify(bad));
    const warning = await poll(page, () => document.getElementById('warnToastText').textContent.includes('重复消息 ID')
      ? document.getElementById('warnToastText').textContent : '');
    assert.match(warning, /已中止导入/);
    const after = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      const { dbGet, dbGetAllKeys, DB_STORES } = await import('/js/db.js');
      return {
        state: JSON.stringify(runtime.state), savedAt: (await dbGet(DB_STORES.META, 'root_v2')).savedAt,
        media: await dbGetAllKeys(DB_STORES.MEDIA_BLOBS),
        confirmShown: document.getElementById('appDialogBackdrop').classList.contains('show')
      };
    });
    assert.equal(after.state, before.state);
    assert.equal(after.savedAt, before.savedAt);
    assert.deepEqual(after.media, before.media);
    assert.equal(after.confirmShown, false);
  });

  await runCase('D04 ZIP 全域媒体引用对账，未声明及超出 skippedMedia 的缺失均提交前拒绝', async page => {
    const fixture = await page.evaluate(async () => {
      const { runtime, cancelPendingSavesAndWait } = await import('/js/state.js');
      const { StorageAdapter, STORE_KEY } = await import('/js/storage.js');
      const { dbGet, DB_STORES } = await import('/js/db.js');
      const { collectReferencedMediaIds } = await import('/js/media-store.js');
      await cancelPendingSavesAndWait(); await StorageAdapter.set(STORE_KEY, runtime.state);
      const mainMessages = [
        { id: 'm1', role: 'user', image: 'media:missing-message.png' },
        { id: 'm2', role: 'assistant', text: '语音', voiceUrl: 'media:missing-voice.mp3' },
        { id: 'm3', role: 'user', text: '外部 URL 不应计入', image: 'https://example.invalid/external.png' }
      ];
      const data = {
        settings: { _v: 15, avatarImage: 'media:missing-settings.png', refImage: 'https://example.invalid/ref.png' },
        activeCharId: 'c', characters: [{
          id: 'c', name: '缺媒体', avatarImage: 'media:missing-char.png', messages: mainMessages,
          branches: [{ id: 'main', messages: mainMessages }, { id: 'fork', messages: [{ id: 'b1', stickerImg: 'media:missing-branch.png' }] }]
        }],
        groups: [{ id: 'g', name: 'G', messages: [{ id: 'g1', image: 'media:missing-group.png' }] }],
        moments: [{ id: 'mo', image: 'media:missing-moment.png' }],
        stickers: [{ id: 's', dataUrl: 'media:missing-sticker.png' }]
      };
      const expectedMissing = [...collectReferencedMediaIds(data)].filter(Boolean).length;
      return {
        expectedMissing,
        savedAt: (await dbGet(DB_STORES.META, 'root_v2')).savedAt,
        state: JSON.stringify(runtime.state),
        zip: Array.from(window.fflate.zipSync({ 'data.json': new TextEncoder().encode(JSON.stringify(data)) })),
        lyingZip: Array.from(window.fflate.zipSync({ 'data.json': new TextEncoder().encode(JSON.stringify({ ...data, _backupMeta: { skippedMedia: 1 } })) }))
      };
    });
    assert.equal(fixture.expectedMissing, 8, '设置/角色/主消息/语音/分支/群聊/动态/贴纸共 8 个唯一缺失引用');
    for (const field of ['zip', 'lyingZip']) {
      await page.evaluate(() => { document.getElementById('warnToastText').textContent = ''; });
      await page.setInputFiles('#importFileInput', { name: 'missing.zip', mimeType: 'application/zip', buffer: Buffer.from(fixture[field]) });
      const warning = await poll(page, () => document.getElementById('warnToastText').textContent.includes('备份缺少')
        ? document.getElementById('warnToastText').textContent : '');
      assert.match(warning, new RegExp(`备份缺少 ${fixture.expectedMissing} 个`));
      assert.match(warning, /已中止导入/);
    }
    const after = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js'); const { dbGet, DB_STORES } = await import('/js/db.js');
      return { state: JSON.stringify(runtime.state), savedAt: (await dbGet(DB_STORES.META, 'root_v2')).savedAt };
    });
    assert.equal(after.state, fixture.state);
    assert.equal(after.savedAt, fixture.savedAt);

    const localOnlyZip = await page.evaluate(async () => {
      const { saveMediaFromBytes } = await import('/js/media-store.js');
      await saveMediaFromBytes(new Uint8Array([9, 8, 7]), 'png', 'image/png', 'local-only.png', { strict: true });
      const localData = {
        settings: { _v: 15, avatarImage: 'media:local-only.png' }, activeCharId: 'local-c',
        characters: [{ id: 'local-c', name: '本机续传', messages: [] }], groups: []
      };
      return Array.from(window.fflate.zipSync({ 'data.json': new TextEncoder().encode(JSON.stringify(localData)) }));
    });
    await page.evaluate(() => { document.getElementById('warnToastText').textContent = ''; });
    await page.setInputFiles('#importFileInput', { name: 'local-only.zip', mimeType: 'application/zip', buffer: Buffer.from(localOnlyZip) });
    await page.locator('#appDialogBackdrop.show').waitFor();
    const confirmText = await page.locator('#appDialogBackdrop').innerText();
    assert.match(confirmText, /不是完整迁移包/);
    await page.click('#appDialogConfirmBtn');
    const localWarning = await poll(page, () => document.getElementById('warnToastText').textContent.startsWith('✓ 已恢复')
      ? document.getElementById('warnToastText').textContent : '');
    assert.match(localWarning, /缺失或跳过媒体/);
    const localBytes = await page.evaluate(async () => {
      const { readMediaAsBytesStrict } = await import('/js/media-store.js');
      return [...(await readMediaAsBytesStrict('media:local-only.png')).bytes];
    });
    assert.deepEqual(localBytes, [9, 8, 7]);
  });

  await runCase('ZIP 导入允许 media: 自由文本且保持原文', async page => {
    const zip = await page.evaluate(async () => {
      const { defaultState } = await import('/js/state.js');
      const { buildBackupPackage } = await import('/js/backup.js');
      const state = defaultState();
      state.settings.autoBackup = false;
      state.settings.autoGreetOnOpen = false;
      state.settings.userMd = 'media: test';
      const char = state.characters[0];
      char.soulMd = 'media:123';
      char.memoryMd = 'media: test';
      char.messages = [
        { id: 'literal-invalid', role: 'user', text: 'media: test' },
        { id: 'literal-valid', role: 'assistant', text: 'media:123' }
      ];
      char.branches = [{ id: 'main', messages: char.messages }];
      char.activeBranchId = 'main';
      char.widgets = [{ id: 'literal-widget', title: 'literal', html: 'media: test' }];
      state.messages = char.messages;
      state.widgets = char.widgets;
      state.worldbook = [{ id: 'literal-world', scope: 'global', name: 'literal', keys: ['literal'], content: 'media: test' }];
      const result = await buildBackupPackage(state, { includeKeys: false });
      return Array.from(result.zipBytes);
    });
    await page.setInputFiles('#importFileInput', { name: 'literal-media.zip', mimeType: 'application/zip', buffer: Buffer.from(zip) });
    await confirmImport(page);
    await poll(page, () => document.getElementById('warnToastText').textContent.startsWith('✓ 已恢复'));
    const restored = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      const char = runtime.state.characters[0];
      return [runtime.state.settings.userMd, char.soulMd, char.memoryMd,
        ...char.messages.map(message => message.text), char.widgets[0].html, runtime.state.worldbook[0].content];
    });
    assert.deepEqual(restored, ['media: test', 'media:123', 'media: test', 'media: test', 'media:123', 'media: test', 'media: test']);
  });

  await runCase('真实媒体槽位的非法 media: ID 仍在导入前拒绝', async page => {
    const before = await page.evaluate(async () => JSON.stringify((await import('/js/state.js')).runtime.state));
    await setJsonImport(page, 'invalid-media.json', JSON.stringify({
      settings: { _v: 16 }, activeCharId: 'bad-media',
      characters: [{ id: 'bad-media', name: 'invalid', messages: [{ id: 'm', role: 'user', text: 'media:123', image: 'media: test' }] }]
    }));
    await poll(page, () => document.getElementById('warnToastText').textContent.includes('无效的 media:'));
    assert.equal(await page.evaluate(async () => JSON.stringify((await import('/js/state.js')).runtime.state)), before);
    assert.equal(await page.locator('#appDialogBackdrop').evaluate(el => el.classList.contains('show')), false);
  });

  await runCase('S-STORAGE-04 legacy imgApiKey 禁止跨 provider，同 provider 同实际端点可继承', async page => {
    await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      Object.assign(runtime.state.settings, {
        _v: 15, imgProvider: 'openai', imgBaseUrl: 'https://images.example/v1',
        imgApiKey: 'legacy-openai-secret', openaiImgApiKey: 'openai-slot-secret', msImgApiKey: '',
        imgReuseChatKey: false, baseUrl: 'https://chat.example/v1', apiKey: 'chat-secret'
      });
    });
    const imported = provider => JSON.stringify({
      settings: {
        _v: 15, imgProvider: provider, imgBaseUrl: 'https://images.example/v1',
        imgApiKey: '', openaiImgApiKey: '', msImgApiKey: '', imgReuseChatKey: false,
        baseUrl: 'https://chat.example/v1', apiKey: ''
      }, activeCharId: `c-${provider}`, characters: [{ id: `c-${provider}`, name: provider, messages: [] }], groups: []
    });
    await setJsonImport(page, 'modelscope.json', imported('modelscope'));
    await confirmImport(page);
    await poll(page, () => document.getElementById('warnToastText').textContent.startsWith('✓ 已恢复'));
    const cross = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js'); const { getImageApiKey } = await import('/js/image-gen.js');
      return { legacy: runtime.state.settings.imgApiKey, effective: getImageApiKey('modelscope') };
    });
    assert.deepEqual(cross, { legacy: '', effective: '' });

    await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      Object.assign(runtime.state.settings, {
        imgProvider: 'openai', imgBaseUrl: 'https://images.example/v1', imgApiKey: 'legacy-openai-secret',
        openaiImgApiKey: 'openai-slot-secret', msImgApiKey: '', imgReuseChatKey: false
      });
      document.getElementById('warnToastText').textContent = '';
    });
    await setJsonImport(page, 'openai.json', imported('openai'));
    await confirmImport(page);
    await poll(page, () => document.getElementById('warnToastText').textContent.startsWith('✓ 已恢复'));
    const same = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      return { provider: runtime.state.settings.imgProvider, legacy: runtime.state.settings.imgApiKey };
    });
    assert.deepEqual(same, { provider: 'openai', legacy: 'legacy-openai-secret' });
  });

  await runCase('S-STORAGE-07 JSON fallback 计数/ID/加密元数据/UI 非完整提示及恢复告警', async page => {
    const direct = await page.evaluate(async () => {
      const media = await import('/js/media-store.js'); const backup = await import('/js/backup.js');
      await media.saveMediaFromBytes(new Uint8Array([1, 2, 3, 4]), 'png', 'image/png', 'json-ok.png', { strict: true });
      const state = {
        settings: { _v: 15, backupIncludeKeys: false }, activeCharId: 'json-c',
        characters: [{ id: 'json-c', name: 'JSON', messages: [
          { id: 'ok', role: 'user', image: 'media:json-ok.png' },
          { id: 'missing', role: 'user', image: 'media:json-missing.png' }
        ] }], groups: []
      };
      const plain = await backup.buildBackupPackage(state, { includeKeys: false, preferZip: false });
      const encrypted = await backup.buildBackupPackage(state, { includeKeys: false, passphrase: 'json-fallback-pass', preferZip: false });
      const encryptedCopy = await backup.decryptBackupPayload(JSON.parse(encrypted.jsonText), 'json-fallback-pass');
      const plainCopy = JSON.parse(plain.jsonText);
      return {
        jsonText: plain.jsonText,
        plainSkipped: plain.skippedMedia, plainIds: plain.skippedMediaIds,
        metaSkipped: plainCopy._backupMeta.skippedMedia, metaIds: plainCopy._backupMeta.skippedMediaIds,
        retainedRef: plainCopy.characters[0].messages[1].image,
        inlinedOk: plainCopy.characters[0].messages[0].image.startsWith('data:image/'),
        encryptedSkipped: encrypted.skippedMedia, encryptedMetaSkipped: encryptedCopy._backupMeta.skippedMedia,
        encryptedMetaIds: encryptedCopy._backupMeta.skippedMediaIds
      };
    });
    assert.equal(direct.plainSkipped, 1);
    assert.deepEqual(direct.plainIds, ['json-missing.png']);
    assert.equal(direct.metaSkipped, 1);
    assert.deepEqual(direct.metaIds, ['json-missing.png']);
    assert.equal(direct.retainedRef, 'media:json-missing.png');
    assert.equal(direct.inlinedOk, true);
    assert.equal(direct.encryptedSkipped, 1);
    assert.equal(direct.encryptedMetaSkipped, 1);
    assert.deepEqual(direct.encryptedMetaIds, ['json-missing.png']);

    await page.evaluate(async jsonText => {
      const { runtime, normalizeState } = await import('/js/state.js');
      runtime.state = normalizeState(JSON.parse(jsonText));
      document.getElementById('cfgBackupIncludeKeys').checked = false;
      document.getElementById('cfgBackupPassphrase').value = '';
      window.savedFflateForFallbackTest = window.fflate;
      window.fflate = undefined;
      document.getElementById('warnToastText').textContent = '';
    }, direct.jsonText);
    await page.evaluate(() => { document.getElementById('exportDataBtn').click(); });
    const warning = await poll(page, () => document.getElementById('warnToastText').textContent.includes('非完整备份')
      ? document.getElementById('warnToastText').textContent : '');
    assert.doesNotMatch(warning, /全量备份完成/);
    await page.evaluate(() => { window.fflate = window.savedFflateForFallbackTest; document.getElementById('warnToastText').textContent = ''; });

    await setJsonImport(page, 'incomplete.json', direct.jsonText);
    await confirmImport(page);
    const restoreWarning = await poll(page, () => document.getElementById('warnToastText').textContent.startsWith('✓ 已恢复')
      ? document.getElementById('warnToastText').textContent : '');
    assert.match(restoreWarning, /缺失或跳过媒体/);
  });

  await runCase('S-STORAGE-05 导入写库失败恢复旧提醒，成功导入撤销且不复活旧提醒', async page => {
    const payload = JSON.stringify({
      settings: { _v: 15, contextNotify: true, contextReminders: [] }, activeCharId: 'rem-new',
      characters: [{ id: 'rem-new', name: '新库', messages: [] }], groups: []
    });
    await page.evaluate(async () => {
      const { runtime, flushSaveNow } = await import('/js/state.js');
      const reminders = await import('/js/reminders.js');
      const native = new Map(); const log = { schedule: [], cancel: [] };
      window.reminderNative = native; window.reminderLog = log;
      window.Capacitor = { isNativePlatform: () => false, Plugins: { LocalNotifications: {
        checkPermissions: async () => ({ display: 'granted' }),
        schedule: async ({ notifications }) => {
          for (const n of notifications) { log.schedule.push(n.id); native.set(n.id, n); }
        },
        cancel: async ({ notifications }) => {
          for (const n of notifications) { log.cancel.push(n.id); native.delete(n.id); }
        }
      } } };
      runtime.state.settings.contextNotify = true;
      runtime.state.settings.contextReminders = [{ id: 2001, when: Date.now() + 3600000, title: '旧提醒', body: '必须回滚', createdAt: Date.now() }];
      await reminders.restoreScheduledReminders({ strict: true });
      await flushSaveNow({ force: true, all: true });
      window.oldReminderState = runtime.state;
    });
    await setJsonImport(page, 'reminder.json', payload);
    await page.locator('#appDialogBackdrop.show').waitFor();
    await page.evaluate(() => {
      const original = IDBObjectStore.prototype.put; window.originalReminderPut = original; window.reminderMetaFailures = 2;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'meta' && window.reminderMetaFailures > 0) {
          window.reminderMetaFailures--;
          throw new DOMException('controlled reminder rollback', 'QuotaExceededError');
        }
        return original.apply(this, args);
      };
    });
    await page.click('#appDialogConfirmBtn');
    await poll(page, () => document.getElementById('warnToastText').textContent.includes('已自动回滚原数据'));
    const rolledBack = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js'); const { dbGet, DB_STORES } = await import('/js/db.js');
      IDBObjectStore.prototype.put = window.originalReminderPut;
      return {
        sameState: runtime.state === window.oldReminderState,
        reminders: runtime.state.settings.contextReminders,
        nativeIds: [...window.reminderNative.keys()], schedule: window.reminderLog.schedule, cancel: window.reminderLog.cancel,
        persistedActive: (await dbGet(DB_STORES.META, 'root_v2')).activeCharId
      };
    });
    assert.equal(rolledBack.sameState, true);
    assert.equal(rolledBack.reminders.length, 1);
    assert.equal(rolledBack.reminders[0].title, '旧提醒');
    assert.deepEqual(rolledBack.nativeIds, [2001]);
    assert.ok(rolledBack.schedule.filter(id => id === 2001).length >= 2);
    assert.equal(rolledBack.cancel.includes(2001), false);
    assert.notEqual(rolledBack.persistedActive, 'rem-new');

    await page.evaluate(() => { document.getElementById('warnToastText').textContent = ''; });
    await setJsonImport(page, 'reminder.json', payload);
    await confirmImport(page);
    await poll(page, () => document.getElementById('warnToastText').textContent.startsWith('✓ 已恢复'));
    const committed = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      return {
        active: runtime.state.activeCharId, reminders: runtime.state.settings.contextReminders,
        nativeIds: [...window.reminderNative.keys()], cancel: window.reminderLog.cancel
      };
    });
    assert.equal(committed.active, 'rem-new');
    assert.deepEqual(committed.reminders, []);
    assert.equal(committed.nativeIds.includes(2001), false);
    assert.equal(committed.cancel.includes(2001), true);
  });

  await runCase('S-STORAGE-05 reset remove 失败补偿旧提醒且不解除原库', async page => {
    await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js'); const reminders = await import('/js/reminders.js');
      const native = new Map(); window.resetNative = native;
      window.Capacitor = { isNativePlatform: () => false, Plugins: { LocalNotifications: {
        checkPermissions: async () => ({ display: 'granted' }),
        schedule: async ({ notifications }) => {
          if (window.resetScheduleFailures > 0) {
            window.resetScheduleFailures--;
            throw new Error('controlled reminder compensation failure');
          }
          for (const n of notifications) native.set(n.id, n);
        },
        cancel: async ({ notifications }) => { for (const n of notifications) native.delete(n.id); }
      } } };
      runtime.state.settings.contextNotify = true;
      runtime.state.settings.contextReminders = [{ id: 2002, when: Date.now() + 3600000, title: '重置回滚', body: '保留', createdAt: Date.now() }];
      window.resetOldState = runtime.state;
      await reminders.restoreScheduledReminders({ strict: true });
    });
    await requestResetViaUi(page);
    await page.locator('#appDialogBackdrop.show').waitFor();
    await page.evaluate(() => {
      const original = IDBObjectStore.prototype.clear; window.originalResetClear = original; window.resetClearFailures = 1;
      IDBObjectStore.prototype.clear = function (...args) {
        if (this.name === 'meta' && window.resetClearFailures > 0) {
          window.resetClearFailures--;
          throw new DOMException('controlled reset remove failure', 'QuotaExceededError');
        }
        return original.apply(this, args);
      };
    });
    await page.click('#appDialogConfirmBtn');
    const warning = await poll(page, () => document.getElementById('warnToastText').textContent.includes('彻底重置未完成')
      ? document.getElementById('warnToastText').textContent : '');
    assert.match(warning, /旧提醒已恢复/);
    const out = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      IDBObjectStore.prototype.clear = window.originalResetClear;
      return {
        sameState: runtime.state === window.resetOldState,
        reminders: runtime.state.settings.contextReminders,
        nativeIds: [...window.resetNative.keys()]
      };
    });
    assert.equal(out.sameState, true);
    assert.equal(out.reminders[0].title, '重置回滚');
    assert.deepEqual(out.nativeIds, [2002]);

    // 补偿本身的异步异常必须上抛到 UI，不能仍声称旧提醒已完整恢复。
    await page.evaluate(() => { document.getElementById('warnToastText').textContent = ''; });
    await requestResetViaUi(page);
    await page.locator('#appDialogBackdrop.show').waitFor();
    await page.evaluate(() => {
      const original = window.originalResetClear; window.resetClearFailures = 1; window.resetScheduleFailures = 1;
      IDBObjectStore.prototype.clear = function (...args) {
        if (this.name === 'meta' && window.resetClearFailures > 0) {
          window.resetClearFailures--;
          throw new DOMException('controlled reset remove failure 2', 'QuotaExceededError');
        }
        return original.apply(this, args);
      };
    });
    await page.click('#appDialogConfirmBtn');
    const compensationWarning = await poll(page, () => document.getElementById('warnToastText').textContent.includes('旧提醒重排也失败')
      ? document.getElementById('warnToastText').textContent : '');
    assert.match(compensationWarning, /彻底重置未完成/);
    await page.evaluate(() => { IDBObjectStore.prototype.clear = window.originalResetClear; });
  });

  await runCase('普通 JSON 无元数据也对账缺失媒体，本机续传明确告警', async page => {
    const fixture = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      const state = structuredClone(runtime.state);
      delete state._backupMeta;
      const message = { id: 'plain-json-media', role: 'user', text: '普通JSON媒体', image: 'media:definitely-absent.png', createdAt: Date.now() };
      state.characters[0].messages = [message];
      state.messages = state.characters[0].messages;
      window.__plainJsonOriginalState = runtime.state;
      return JSON.stringify(state);
    });
    await setJsonImport(page, 'plain-missing.json', fixture);
    const warning = await poll(page, () => document.getElementById('warnToastText').textContent.includes('缺少')
      ? document.getElementById('warnToastText').textContent : '');
    assert.match(warning, /未声明跳过/);
    assert.equal(await page.evaluate(async () => (await import('/js/state.js')).runtime.state === window.__plainJsonOriginalState), true);
    await page.evaluate(async () => {
      const { saveMediaFromBytes } = await import('/js/media-store.js');
      await saveMediaFromBytes(new Uint8Array([1, 2, 3]), 'png', 'image/png', 'definitely-absent.png', { strict: true });
    });
    await setJsonImport(page, 'plain-local-only.json', fixture);
    await page.locator('#appDialogBackdrop.show').waitFor();
    assert.match(await page.locator('#appDialogMsg').innerText(), /本机文件|不是完整迁移包/);
    await page.click('#appDialogConfirmBtn');
    const restored = await poll(page, () => document.getElementById('warnToastText').textContent.includes('已恢复')
      ? document.getElementById('warnToastText').textContent : '');
    assert.match(restored, /缺失|跳过/);
  });

  await runCase('普通 JSON 按 UTF-8 字节执行 48 MiB 边界且解码前拒绝超限', async page => {
    const out = await page.evaluate(async () => {
      const { parseImportedBackupFile } = await import('/js/backup.js');
      const limit = 48 * 1024 * 1024;
      const base = '{"characters":[]}';
      const padding = limit - new TextEncoder().encode(base).length;
      const exact = await parseImportedBackupFile(new File([base, ' '.repeat(padding)], 'exact.json'));
      let plusOne = '';
      try { await parseImportedBackupFile(new File([base, ' '.repeat(padding + 1)], 'plus-one.json')); }
      catch (err) { plusOne = err.message; }
      let unicode = '';
      try { await parseImportedBackupFile(new File([JSON.stringify({ text: '汉'.repeat(17 * 1024 * 1024) })], 'unicode.json')); }
      catch (err) { unicode = err.message; }
      let decoded = false;
      try {
        await parseImportedBackupFile({
          name: 'before-decode.json', size: limit + 1,
          text: async () => { decoded = true; return '{}'; }
        });
      } catch {}
      return { exact: exact.parsed.characters.length, plusOne, unicode, decoded };
    });
    assert.equal(out.exact, 0);
    assert.match(out.plusOne, /48 MiB/);
    assert.match(out.unicode, /48 MiB/);
    assert.equal(out.decoded, false);
  });

  await runCase('JSON fallback 按 UTF-8 字节拒绝不可回导的超预算备份', async page => {
    const message = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      const { buildBackupPackage } = await import('/js/backup.js');
      const target = runtime.state.messages.find(m => m && typeof m.text === 'string') || runtime.state.messages[0];
      const original = target.text;
      target.text = '汉'.repeat(17 * 1024 * 1024);
      try {
        await buildBackupPackage(runtime.state, { includeKeys: false, preferZip: false });
        return 'unexpected-success';
      } catch (err) {
        return String(err?.message || err);
      } finally {
        target.text = original;
      }
    });
    assert.match(message, /48 MiB/);
  });

  await runCase('ZIP 小声明高膨胀 fail-closed、CRC/截断完整性与 worldbook priority=0', async page => {
    const out = await page.evaluate(async () => {
      const { unzipWithBudget } = await import('/js/backup.js');
      const { matchWorldbookEntries } = await import('/js/worldbook.js');
      const payload = new Uint8Array(256 * 1024).fill(65);
      const validZip = window.fflate.zipSync({ 'data.json': payload });
      const lyingZip = new Uint8Array(validZip);
      const lyingView = new DataView(lyingZip.buffer, lyingZip.byteOffset, lyingZip.byteLength);
      let central = -1;
      for (let i = lyingZip.length - 46; i >= 0; i--) {
        if (lyingView.getUint32(i, true) === 0x02014b50) { central = i; break; }
      }
      const localOffset = lyingView.getUint32(central + 42, true);
      lyingView.setUint32(central + 24, 16, true);
      lyingView.setUint32(localOffset + 22, 16, true);
      const capture = fn => { try { fn(); return ''; } catch (err) { return String(err?.message || err); } };
      const smallDeclaration = capture(() => unzipWithBudget(lyingZip));
      const truncated = capture(() => unzipWithBudget(validZip.slice(0, -1)));
      const storedZip = window.fflate.zipSync({ 'media/crc.bin': [new Uint8Array([1, 2, 3, 4]), { level: 0 }] });
      const storedView = new DataView(storedZip.buffer, storedZip.byteOffset, storedZip.byteLength);
      const dataStart = 30 + storedView.getUint16(26, true) + storedView.getUint16(28, true);
      storedZip[dataStart] ^= 0xff;
      const badCrc = capture(() => unzipWithBudget(storedZip));
      const validLength = unzipWithBudget(validZip)['data.json'].length;
      const order = matchWorldbookEntries([
        { id: 'zero', name: 'zero', content: '0', constant: true, priority: 0, createdAt: 1 },
        { id: 'high', name: 'high', content: '10', constant: true, priority: 10, createdAt: 2 }
      ], null, '', 2, 900).map(item => item.id);
      return { smallDeclaration, truncated, badCrc, validLength, order };
    });
    assert.match(out.smallDeclaration, /声明|完整性/);
    assert.match(out.truncated, /完整性|截断/);
    assert.match(out.badCrc, /CRC/);
    assert.equal(out.validLength, 256 * 1024);
    assert.deepEqual(out.order, ['high', 'zero']);
  });

  await runCase('C01 characterOrder 去重且彻底 remove 清除 localStorage 损坏备份前缀', async page => {
    const out = await page.evaluate(async () => {
      const { DB_STORES, openRoomiDB } = await import('/js/db.js');
      const db = await openRoomiDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction([DB_STORES.META, DB_STORES.CHARACTERS, DB_STORES.MESSAGES], 'readwrite');
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
        tx.objectStore(DB_STORES.META).clear();
        tx.objectStore(DB_STORES.CHARACTERS).clear();
        tx.objectStore(DB_STORES.MESSAGES).clear();
        tx.objectStore(DB_STORES.CHARACTERS).put({ id: 'dup', name: 'D' }, 'dup');
        tx.objectStore(DB_STORES.CHARACTERS).put({ id: 'other', name: 'O' }, 'other');
        tx.objectStore(DB_STORES.MESSAGES).put([{ id: 'd1', text: 'one' }], 'dup');
        tx.objectStore(DB_STORES.MESSAGES).put([], 'other');
        tx.objectStore(DB_STORES.META).put({ schemaVersion: 2, settings: {}, characterOrder: ['dup', 'dup', 'other', 'dup'] }, 'root_v2');
      });
      const cold = await import(`/js/storage.js?dedup=${Date.now()}`);
      const state = await cold.StorageAdapter.get(cold.STORE_KEY);
      localStorage.setItem(cold.STORE_KEY, '{"legacy":true}');
      localStorage.setItem('roomi_corrupt_backup_1', 'bad-1');
      localStorage.setItem('roomi_corrupt_backup_2', 'bad-2');
      localStorage.setItem('unrelated_keep', 'keep');
      await cold.StorageAdapter.remove(cold.STORE_KEY);
      return {
        ids: state.characters.map(c => c.id), messages: state.characters[0].messages.map(m => m.id),
        main: localStorage.getItem(cold.STORE_KEY),
        corrupt1: localStorage.getItem('roomi_corrupt_backup_1'),
        corrupt2: localStorage.getItem('roomi_corrupt_backup_2'),
        unrelated: localStorage.getItem('unrelated_keep')
      };
    });
    assert.deepEqual(out.ids, ['dup', 'other']);
    assert.deepEqual(out.messages, ['d1']);
    assert.equal(out.main, null);
    assert.equal(out.corrupt1, null);
    assert.equal(out.corrupt2, null);
    assert.equal(out.unrelated, 'keep');
  });

  await runCase('备份媒体 I/O 故障中止 ZIP/JSON，自动备份不写入也不轮换', async page => {
    const out = await page.evaluate(async () => {
      const media = await import('/js/media-store.js');
      const backup = await import('/js/backup.js');
      const { runtime } = await import('/js/state.js');
      window.Capacitor = { Plugins: {} };
      const missing = await backup.buildBackupPackage({
        settings: {}, characters: [{ id: 'missing-io', messages: [{ id: 'm', image: 'media:definitely-not-present.png' }] }]
      }, { includeKeys: false, preferZip: true });
      await media.saveMediaFromBytes(new Uint8Array([4, 5, 6]), 'png', 'image/png', 'io-failure.png', { strict: true });
      const originalGet = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (...args) {
        if (this.name === 'media_blobs') throw new Error('controlled media I/O outage');
        return originalGet.apply(this, args);
      };
      const snapshot = () => ({ settings: {}, characters: [{ id: 'io-char', messages: [{ id: 'io-msg', image: 'media:io-failure.png' }] }] });
      const capture = async fn => { try { await fn(); return ''; } catch (err) { return String(err?.message || err); } };
      let zipError = '';
      let jsonError = '';
      let autoResult = null;
      let writes = 0;
      let mutations = 0;
      try {
        zipError = await capture(() => backup.buildBackupPackage(snapshot(), { includeKeys: false, preferZip: true }));
        jsonError = await capture(() => backup.buildBackupPackage(snapshot(), { includeKeys: false, preferZip: false }));
        const state = runtime.state;
        const active = state.characters[0];
        active.messages = Array.from({ length: 20 }, (_, i) => ({ id: `auto-io-${i}`, role: 'user', text: 'x', createdAt: i + 1 }));
        active.messages[0].image = 'media:io-failure.png';
        state.messages = active.messages;
        state.activeCharId = active.id;
        Object.assign(state.settings, { autoBackup: true, lastAutoBackupAt: 0, lastAutoBackupMsgCount: 0, autoBackupSlot: 2 });
        window.Capacitor = { Plugins: { Filesystem: {
          writeFile: async () => { writes++; return {}; },
          appendFile: async () => { writes++; return {}; }
        } } };
        autoResult = await backup.maybeRunAutoBackup(state, () => { mutations++; }, { allowWhileHidden: true });
      } finally {
        IDBObjectStore.prototype.get = originalGet;
      }
      return {
        missingSkipped: missing.skippedMedia, zipError, jsonError, autoResult, writes, mutations,
        slot: runtime.state.settings.autoBackupSlot,
        lastAt: runtime.state.settings.lastAutoBackupAt
      };
    });
    assert.equal(out.missingSkipped, 1);
    assert.match(out.zipError, /controlled media I\/O outage/);
    assert.match(out.jsonError, /controlled media I\/O outage/);
    assert.equal(out.autoResult, false);
    assert.equal(out.writes, 0);
    assert.equal(out.mutations, 0);
    assert.equal(out.slot, 2);
    assert.equal(out.lastAt, 0);
  });

  await runCase('DOCX 先执行 ZIP 预算再进入 Mammoth，正常文本行为保持', async page => {
    const out = await page.evaluate(async () => {
      const { readLocalDocumentFile } = await import('/js/file-reader.js');
      const encode = text => new TextEncoder().encode(text);
      const validZip = window.fflate.zipSync({
        '[Content_Types].xml': encode('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
        '_rels/.rels': encode('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
        'word/document.xml': encode('<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello bounded DOCX</w:t></w:r></w:p></w:body></w:document>')
      });
      const valid = await readLocalDocumentFile(new File([validZip], 'valid.docx'));
      const tooMany = {};
      for (let i = 0; i <= 512; i++) tooMany[`word/part-${i}.xml`] = new Uint8Array(0);
      const badZip = window.fflate.zipSync(tooMany);
      const originalExtract = window.mammoth.extractRawText;
      let mammothCalls = 0;
      window.mammoth.extractRawText = async () => { mammothCalls++; return { value: 'must not run' }; };
      let rejected = '';
      try {
        await readLocalDocumentFile(new File([badZip], 'too-many.docx'));
      } catch (err) {
        rejected = String(err?.message || err);
      } finally {
        window.mammoth.extractRawText = originalExtract;
      }
      const txt = await readLocalDocumentFile(new File(['  plain text  '], 'plain.txt'));
      return { validText: valid.text, rejected, mammothCalls, txtText: txt.text, txtTruncated: txt.truncated };
    });
    assert.match(out.validText, /Hello bounded DOCX/);
    assert.match(out.rejected, /ZIP|文件数量/);
    assert.equal(out.mammothCalls, 0);
    assert.equal(out.txtText, 'plain text');
    assert.equal(out.txtTruncated, false);
  });

  await runCase('S-STORAGE-PRE-COMMIT failure never writes rollback over the only old snapshot', async page => {
    const payload = await page.evaluate(async () => {
      const { runtime, cancelPendingSavesAndWait } = await import('/js/state.js');
      const { StorageAdapter, STORE_KEY } = await import('/js/storage.js');
      await cancelPendingSavesAndWait();
      runtime.state.characters[0].name = '唯一旧库';
      await StorageAdapter.set(STORE_KEY, runtime.state);
      const incoming = JSON.parse(JSON.stringify(runtime.state));
      incoming.characters[0].name = '候选新库';
      const zipped = window.fflate.zipSync({
        'data.json': new TextEncoder().encode(JSON.stringify(incoming)),
        'media/new.png': new Uint8Array([1, 2, 3])
      });
      window.__preCommitMetaPuts = 0;
      const put = IDBObjectStore.prototype.put;
      window.__preCommitOriginalPut = put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'meta') window.__preCommitMetaPuts++;
        if (this.name === 'media_blobs') throw new DOMException('Controlled pre-commit media failure', 'QuotaExceededError');
        return put.apply(this, args);
      };
      return [...zipped];
    });
    await page.setInputFiles('#importFileInput', { name: 'pre-commit.zip', mimeType: 'application/zip', buffer: Buffer.from(payload) });
    await confirmImport(page);
    await page.waitForFunction(() => document.getElementById('warnToastText').textContent.includes('导入失败'), null, { timeout: 15000 });
    const after = await page.evaluate(async () => {
      IDBObjectStore.prototype.put = window.__preCommitOriginalPut;
      const { runtime } = await import('/js/state.js');
      const { dbGetAllEntries, DB_STORES } = await import('/js/db.js');
      return {
        metaPuts: window.__preCommitMetaPuts,
        runtimeName: runtime.state.characters[0].name,
        diskNames: (await dbGetAllEntries(DB_STORES.CHARACTERS)).map(row => row.value?.name),
        toast: document.getElementById('warnToastText').textContent
      };
    });
    assert.equal(after.metaPuts, 0, JSON.stringify(after));
    assert.equal(after.runtimeName, '唯一旧库');
    assert.deepEqual(after.diskNames, ['唯一旧库']);
  });

  await runCase('S-STORAGE-IMPORT-LOCK delayed media write blocks real send and request', async page => {
    let chatRequests = 0;
    await page.route('**/chat/completions', async route => {
      chatRequests++;
      const body = JSON.stringify({
        choices: [
          { message: { content: 'MUST_NOT_SEND' } }
        ]
      });
      await route.fulfill({ status: 200, contentType: 'application/json', body });
    });
    const payload = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      const clone = JSON.parse(JSON.stringify(runtime.state));
      const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPg8bz7HwADyQIy1wYouQAAAABJRU5ErkJggg==';
      clone.characters[0].messages.push({ id: 'lock-inline-image', role: 'user', text: '锁测试图片', image, createdAt: Date.now() });
      clone.messages = clone.characters[0].messages;
      window.__lockWrites = [];
      window.Capacitor = { isNativePlatform: () => true, Plugins: { Filesystem: {
        writeFile: opts => {
          window.__lockWrites.push(opts.path);
          return new Promise(resolve => { window.__releaseLockWrite = () => resolve({}); });
        },
        readFile: async () => { throw new Error('not found'); },
        deleteFile: async () => ({}),
        getUri: async opts => ({ uri: opts.path })
      } } };
      return JSON.stringify(clone);
    });
    await page.locator('#openSettingsBtn').click();
    await page.setInputFiles('#importFileInput', { name: 'lock.json', mimeType: 'application/json', buffer: Buffer.from(payload) });
    await confirmImport(page);
    await page.waitForFunction(() => typeof window.__releaseLockWrite === 'function', null, { timeout: 10000 });
    await page.locator('#closeSettingsBtn').click();
    await page.fill('#chatInput', '锁期间不得发送');
    await page.locator('#sendBtn').click();
    await page.waitForTimeout(400);
    const locked = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      return {
        busy: runtime.libraryMutationBusy,
        messages: runtime.state.messages.map(m => m.text),
        toast: document.getElementById('warnToastText').textContent
      };
    });
    assert.equal(locked.busy, true);
    assert.equal(chatRequests, 0);
    assert(!locked.messages.includes('锁期间不得发送'));
    await page.evaluate(() => { window.__releaseLockWrite(); });
    await page.waitForFunction(() => document.getElementById('warnToastText').textContent.includes('已恢复'), null, { timeout: 20000 });
    const unlocked = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      return { busy: runtime.libraryMutationBusy, messages: runtime.state.messages.map(m => m.text) };
    });
    assert.equal(unlocked.busy, false);
    assert(!unlocked.messages.includes('锁期间不得发送'));
  });

  await runCase('ZIP64 local/central/EOCD headers remain import-compatible', async page => {
    const out = await page.evaluate(async () => {
      const { unzipWithBudget } = await import('/js/backup.js');
      const plain = window.fflate.zipSync({ 'data.json': new TextEncoder().encode('{"zip64":true}') }, { level: 0 });
      const dv = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
      const nameLength = dv.getUint16(26, true);
      const extraLength = dv.getUint16(28, true);
      const dataStart = 30 + nameLength + extraLength;
      let central = -1;
      for (let i = dataStart; i < plain.length - 4; i++) {
        if (dv.getUint32(i, true) === 0x02014b50) { central = i; break; }
      }
      const centralNameLength = dv.getUint16(central + 28, true);
      const centralExtraLength = dv.getUint16(central + 30, true);
      const centralCommentLength = dv.getUint16(central + 32, true);
      const centralRecordLength = 46 + centralNameLength + centralExtraLength + centralCommentLength;
      const local = plain.slice(0, 30);
      const centralRecord = plain.slice(central, central + centralRecordLength);
      const originalSize = dv.getUint32(central + 24, true);
      const compressedSize = dv.getUint32(central + 20, true);
      const payload = plain.slice(dataStart, central);
      const extra = values => {
        const out = new Uint8Array(4 + values.length * 8);
        const view = new DataView(out.buffer);
        view.setUint16(0, 1, true);
        view.setUint16(2, values.length * 8, true);
        values.forEach((value, idx) => {
          view.setUint32(4 + idx * 8, value, true);
          view.setUint32(8 + idx * 8, 0, true);
        });
        return out;
      };
      const localExtra = extra([originalSize, compressedSize]);
      const centralExtra = extra([originalSize, compressedSize, 0]);
      const localView = new DataView(local.buffer, local.byteOffset, local.byteLength);
      const centralView = new DataView(centralRecord.buffer, centralRecord.byteOffset, centralRecord.byteLength);
      localView.setUint32(18, 0xffffffff, true);
      localView.setUint32(22, 0xffffffff, true);
      localView.setUint16(28, localExtra.length, true);
      centralView.setUint32(20, 0xffffffff, true);
      centralView.setUint32(24, 0xffffffff, true);
      centralView.setUint32(42, 0xffffffff, true);
      centralView.setUint16(30, centralExtra.length, true);
      const localName = plain.slice(30, 30 + nameLength);
      const centralBytes = new Uint8Array(local.length + localName.length + localExtra.length + payload.length + centralRecord.length + centralExtra.length);
      let at = 0;
      for (const part of [local, localName, localExtra, payload, centralRecord, centralExtra]) { centralBytes.set(part, at); at += part.length; }
      const centralSize = centralRecord.length + centralExtra.length;
      const centralOffset = local.length + localName.length + localExtra.length + payload.length;
      const zip64Eocd = new Uint8Array(56);
      const z64 = new DataView(zip64Eocd.buffer);
      z64.setUint32(0, 0x06064b50, true);
      z64.setUint32(4, 44, true); z64.setUint32(8, 0, true);
      z64.setUint16(12, 45, true); z64.setUint16(14, 45, true);
      z64.setUint32(32, 1, true); z64.setUint32(36, 0, true);
      z64.setUint32(40, centralSize, true); z64.setUint32(44, 0, true);
      z64.setUint32(48, centralOffset, true); z64.setUint32(52, 0, true);
      const locator = new Uint8Array(20);
      const loc = new DataView(locator.buffer);
      loc.setUint32(0, 0x07064b50, true);
      loc.setUint32(8, centralBytes.length, true); loc.setUint32(12, 0, true);
      loc.setUint32(16, 1, true);
      const eocd = new Uint8Array(22);
      const end = new DataView(eocd.buffer);
      end.setUint32(0, 0x06054b50, true);
      end.setUint16(8, 0xffff, true); end.setUint16(10, 0xffff, true);
      end.setUint32(12, 0xffffffff, true); end.setUint32(16, 0xffffffff, true);
      const zip64 = new Uint8Array(centralBytes.length + zip64Eocd.length + locator.length + eocd.length);
      at = 0;
      for (const part of [centralBytes, zip64Eocd, locator, eocd]) { zip64.set(part, at); at += part.length; }
      const entries = unzipWithBudget(zip64);
      return { text: new TextDecoder().decode(entries['data.json']), centralOffset, centralSize };
    });
    assert.equal(out.text, '{"zip64":true}');
    assert.ok(out.centralOffset > 0 && out.centralSize > 0);
  });

  await runCase('PNG 角色卡有界读取、iTXt/Base64/JSON 与 200 万字 persona 拒绝', async page => {
    const out = await page.evaluate(async () => {
      const { extractCharaFromPng, normalizeImportedCardData } = await import('/js/utils.js');
      const encoder = new TextEncoder();
      const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const concat = arrays => {
        const size = arrays.reduce((sum, a) => sum + a.length, 0);
        const result = new Uint8Array(size); let offset = 0;
        for (const array of arrays) { result.set(array, offset); offset += array.length; }
        return result;
      };
      const chunk = (type, data) => {
        const head = new Uint8Array(8); const view = new DataView(head.buffer);
        view.setUint32(0, data.length, false);
        for (let i = 0; i < 4; i++) head[4 + i] = type.charCodeAt(i);
        return concat([head, data, new Uint8Array(4)]);
      };
      const makePng = (payload, type = 'tEXt') => {
        const keyword = encoder.encode('chara');
        const text = type === 'iTXt'
          ? concat([keyword, new Uint8Array([0, 1, 0, 0, 0]), payload])
          : concat([keyword, new Uint8Array([0]), payload]);
        return new File([signature, chunk('IHDR', new Uint8Array(13)), chunk(type, text), chunk('IEND', new Uint8Array(0))], 'card.png', { type: 'image/png' });
      };
      const jsonBytes = encoder.encode(JSON.stringify({ name: 'safe', persona: 'bounded' }));
      let binary = '';
      for (const byte of jsonBytes) binary += String.fromCharCode(byte);
      const valid = await extractCharaFromPng(makePng(encoder.encode(btoa(binary))));
      const capture = async fn => { try { await fn(); return ''; } catch (err) { return String(err?.message || err); } };
      const base64Size = Math.ceil(2.66 * 1024 * 1024);
      const largeBase64 = await capture(() => extractCharaFromPng(makePng(encoder.encode('A'.repeat(base64Size)))));
      const compressed = window.fflate.zlibSync(new Uint8Array(1024 * 1024 + 1));
      const largeItxt = await capture(() => extractCharaFromPng(makePng(compressed, 'iTXt')));
      const longPersona = await capture(async () => normalizeImportedCardData({ name: 'bad', persona: '人'.repeat(2000000) }));
      return { validName: valid.name, largeBase64, largeItxt, longPersona };
    });
    assert.equal(out.validName, 'safe');
    assert.match(out.largeBase64, /Base64|上限/);
    assert.match(out.largeItxt, /iTXt|上限/);
    assert.match(out.longPersona, /persona|长度/);
  });
} finally {
  const summary = {
    scope: 'Roomi storage/backup v1.6.9 repair browser regression',
    baseURL, passed, failed, ok: failed === 0,
    startedAt: results[0]?.startedAt || undefined,
    finishedAt: new Date().toISOString(), tests: results
  };
  await writeFile(RESULT_PATH, JSON.stringify(summary, null, 2));
  await browser.close();
  await new Promise(resolveClose => server.close(resolveClose));
  console.log(`\n========== storage browser：${passed} 通过 / ${failed} 失败 ==========`);
  console.log(`summary: ${RESULT_PATH}`);
}

if (failed) process.exit(1);
