#!/usr/bin/env node
// Real Chrome lifecycle regressions for CHAT-F02..F05 and SL-F02/F03/F04/F06.
// Fixture boundary: controlled messages/voice refs seed UI state; uploads use real file inputs,
// image decoding and canvas compression, with only FileReader/Filesystem completion delayed.
// No test sets pendingInterruptSend or claims an async upload completed by mutating business state.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../node_modules/playwright-core/index.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VALID_MP3 = readFileSync(join(ROOT, 'scripts/fixtures/valid-tone.mp3'));
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2',
  '.png': 'image/png', '.svg': 'image/svg+xml'
};

function startServer() {
  return new Promise(resolve => {
    const server = createServer(async (req, res) => {
      try {
        const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
        const rel = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^(\.\.[/\\])+/, '');
        const filePath = join(ROOT, rel);
        if (!filePath.startsWith(ROOT)) { res.writeHead(403).end(); return; }
        const body = await readFile(filePath);
        res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' });
        res.end(body);
      } catch {
        res.writeHead(404).end();
      }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function poll(page, predicate, arg = undefined, timeout = 12000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await page.evaluate(predicate, arg);
      if (value) return value;
    } catch (err) { lastError = err; }
    await page.waitForTimeout(40);
  }
  throw new Error(`页面条件等待超时${lastError ? `：${lastError.message}` : ''}`);
}

function installIoFixture() {
  const originalRead = FileReader.prototype.readAsDataURL;
  const io = {
    reads: new Map(), writes: [], deleted: [],
    enableNativeMedia() {
      const fs = {
        writeFile(args) {
          return new Promise(resolve => io.writes.push({ path: args.path, args, resolve, released: false }));
        },
        async deleteFile(args) { io.deleted.push(args.path); },
        async readdir() { return { files: [] }; },
        async mkdir() {},
        async getUri(args) { return { uri: `file:///fixture/${args.path}` }; }
      };
      const previous = window.Capacitor || {};
      window.Capacitor = {
        ...previous,
        isNativePlatform: () => true,
        convertFileSrc: () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        Plugins: { ...(previous.Plugins || {}), Filesystem: fs }
      };
    },
    releaseRead(name) {
      const held = io.reads.get(name);
      if (!held) throw new Error(`No held read: ${name}`);
      io.reads.delete(name);
      originalRead.call(held.reader, held.file);
    },
    releaseWrite(index) {
      const held = io.writes[index];
      if (!held || held.released) throw new Error(`No held write: ${index}`);
      held.released = true;
      held.resolve({ uri: `file:///fixture/${held.path}` });
    }
  };
  window.__v170Io = io;
  FileReader.prototype.readAsDataURL = function(file) {
    const name = String(file?.name || '');
    if (name.endsWith('-hold-read.png')) {
      io.reads.set(name, { reader: this, file });
      return;
    }
    return originalRead.call(this, file);
  };
}

async function exposeRuntime(page) {
  await page.evaluate(async () => {
    const state = await import('./js/state.js');
    const { ui } = await import('./js/ui-bridge.js');
    const ambient = await import('./js/ambient.js');
    window.__v170 = { runtime: state.runtime, state, ui, ambient };
  });
}

async function openCompanionHome(page) {
  if (await page.locator('#companionHomeModal.show').count()) return;
  // 避开头像 340ms 双击拍一拍窗口，保留真实点击入口。
  await page.waitForTimeout(360);
  await page.locator('#avatarText').click();
  await page.locator('#companionHomeModal.show').waitFor();
}

async function resetViaUi(page) {
  const epoch = await page.evaluate(() => window.__v170.runtime.libraryEpoch || 0);
  if (!(await page.locator('#settingsModal.show').count())) await page.locator('#openSettingsBtn').click();
  await page.locator('#settingsModal.show').waitFor();
  await page.locator('#setTabBar [data-set-tab="data"]').click();
  if (!(await page.locator('#accBackup').evaluate(el => el.open))) await page.locator('#accBackup > summary').click();
  await page.locator('#accBackup #resetAllBtn').click();
  await poll(page, () => document.getElementById('appDialogBackdrop')?.classList.contains('show'));
  await page.locator('#appDialogConfirmBtn').click();
  await poll(page, before => (window.__v170.runtime.libraryEpoch || 0) > before && !window.__v170.runtime.isBusy && !window.__v170.runtime.libraryMutationBusy, epoch);
  await page.locator('#settingsModal.show').waitFor({ state: 'hidden' });
  await page.waitForTimeout(80);
}

const server = await startServer();
const baseURL = `http://127.0.0.1:${server.address().port}/index.html`;
let browser = null;
const results = [];
const seenPages = new WeakSet();

function observePage(page, observed) {
  if (seenPages.has(page)) return;
  seenPages.add(page);
  page.on('pageerror', err => observed.pageErrors.push(String(err.stack || err.message || err)));
  page.on('console', msg => {
    if (msg.type() === 'error') observed.consoleErrors.push({ text: msg.text(), location: msg.location() });
  });
  page.on('requestfailed', req => observed.requestFailures.push({ url: req.url(), error: req.failure()?.errorText || '' }));
}

async function section(name, fn) {
  let context = null;
  const observed = { pageErrors: [], consoleErrors: [], requestFailures: [] };
  try {
    context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
    context.on('page', page => observePage(page, observed));
    const page = await context.newPage();
    observePage(page, observed);
    await page.addInitScript(installIoFixture);
    await page.goto(baseURL, { waitUntil: 'load', timeout: 30000 });
    await exposeRuntime(page);
    await poll(page, () => document.querySelectorAll('#chatScroll .msg-row').length > 0);
    await fn(page, observed);
    await page.waitForTimeout(60);
    assert.deepEqual(observed.pageErrors, [], '不得有 pageerror');
    assert.deepEqual(observed.consoleErrors, [], '不得有 console.error');
    assert.deepEqual(observed.requestFailures, [], '不得有 requestfailed');
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: String(err.stack || err), observed });
    console.error(`  ✗ ${name}\n${err.stack || err}`);
  } finally {
    if (context) await context.close().catch(() => {});
  }
}

try {
  browser = await chromium.launch({ executablePath: existsSync(CHROME) ? CHROME : undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  await section('SL-F02 整理水位删除后从 0 推进，既有水位从其后续继续', async page => {
    const batches = [];
    await page.route('http://roomi-curator.test/v1/chat/completions', async route => {
      try {
        const body = route.request().postDataJSON();
        batches.push(JSON.parse(body.messages.at(-1).content).messages.map(m => m.id));
      } catch { batches.push([]); }
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ choices: [{ message: { content: JSON.stringify({ dailyAppend: [], memoryPatch: '', diffHint: '' }) } }] })
      });
    });
    const result = await page.evaluate(async () => {
      const { runtime, state } = window.__v170;
      Object.assign(runtime.state.settings, {
        baseUrl: 'http://roomi-curator.test/v1', apiKey: 'sk-curator', model: 'chat-fixture',
        utilityBaseUrl: '', utilityApiKey: '', utilityModel: '', curatorAutoMerge: false
      });
      const char = state.getActiveCharacter();
      const mk = (id, text, t) => ({ id, role: id.endsWith('u') ? 'user' : 'assistant', text, createdAt: t });
      state.setActiveMessages([mk('c1u', '第一条', 1), mk('c2a', '第二条', 2), mk('c3u', '第三条', 3)]);
      const { curateCharacter, getLastCuratedMsgId, setLastCuratedMsgId } = await import('./js/curator.js');
      setLastCuratedMsgId(char, 'gone');
      const first = await curateCharacter(char.id, { force: true });
      const firstWatermark = getLastCuratedMsgId(char);
      state.setActiveMessages([
        mk('c1u', '第一条', 1), mk('c2a', '第二条', 2), mk('c3u', '第三条', 3),
        mk('c4a', '第四条', 4), mk('c5u', '第五条', 5)
      ]);
      setLastCuratedMsgId(char, 'c2a');
      const second = await curateCharacter(char.id, { force: true });
      return { first: Boolean(first), second: Boolean(second), firstWatermark, secondWatermark: getLastCuratedMsgId(char) };
    });
    assert.deepEqual(batches[0], ['c1u', 'c2a', 'c3u']);
    assert.deepEqual(batches[1], ['c3u', 'c4a', 'c5u']);
    assert.equal(result.first, true);
    assert.equal(result.second, true);
    assert.equal(result.firstWatermark, 'c3u');
    assert.equal(result.secondWatermark, 'c5u');
  });

  await section('v2.0.3 P1-1 清空当前分支不影响其他分支游标，空值不回退', async page => {
    const before = await page.evaluate(() => {
      const { runtime, state } = window.__v170, char = state.getActiveCharacter();
      const main = { id: 'main', name: '主线', lastCuratedMsgId: 'main-end', messages: [{ id: 'main-end', role: 'user', text: '清空当前分支' }] };
      const other = { id: 'other', name: '保留分支', lastCuratedMsgId: 'other-end', messages: [{ id: 'other-end', role: 'user', text: '不可清空' }] };
      Object.assign(char, { branches: [main, other], activeBranchId: 'main', lastCuratedMsgId: 'legacy-top', memoryMd: '长期记忆不动' });
      state.setActiveMessages(main.messages);
      return { other: structuredClone(other), soulMd: char.soulMd };
    });
    await openCompanionHome(page);
    await page.locator('#companionHomeNav [data-profile-tab="manage"]').click();
    if (!(await page.locator('#profileMaintenanceFold').evaluate(el => el.open))) await page.locator('#profileMaintenanceFold > summary').click();
    await page.locator('#clearCurrentChatBtn').click();
    await page.locator('#appDialogBackdrop.show').waitFor();
    await page.locator('#appDialogConfirmBtn').click();
    await poll(page, () => window.__v170.runtime.state.messages.length === 0);
    const after = await page.evaluate(async () => {
      const { state } = window.__v170, char = state.getActiveCharacter();
      const { getLastCuratedMsgId } = await import('./js/curator.js');
      return { main: char.branches.find(b => b.id === 'main'), other: char.branches.find(b => b.id === 'other'),
        cursor: getLastCuratedMsgId(char), legacy: char.lastCuratedMsgId, memoryMd: char.memoryMd, soulMd: char.soulMd };
    });
    assert.deepEqual(after.main.messages, []);
    assert.equal(after.main.lastCuratedMsgId, '');
    assert.equal(after.cursor, '');
    assert.equal(after.legacy, 'legacy-top');
    assert.deepEqual(after.other, before.other);
    assert.equal(after.memoryMd, '长期记忆不动');
    assert.equal(after.soulMd, before.soulMd);
  });

  await section('CHAT-F02/F03 候选游标与开场白语音失效', async page => {
    const before = await page.evaluate(() => {
      const { runtime, state, ui } = window.__v170;
      const char = state.getActiveCharacter();
      const msgs = Array.from({ length: 12 }, (_, i) => ({
        id: `m${i}`, role: i % 2 ? 'assistant' : 'user', text: `消息 ${i}`, createdAt: 1000 + i
      }));
      msgs[2] = {
        id: 'owner', role: 'assistant', text: 'A1', turnGroupId: 'turn', activeCandidateIdx: 0,
        candidates: ['A1 A2 A3', 'Solo'], candidateBubbles: [['A1', 'A2', 'A3'], ['Solo']], createdAt: 1002
      };
      msgs[3] = { id: 'a2', role: 'assistant', text: 'A2', turnGroupId: 'turn', createdAt: 1003 };
      msgs[4] = { id: 'a3', role: 'assistant', text: 'A3', turnGroupId: 'turn', createdAt: 1004 };
      state.setActiveMessages(msgs);
      runtime.visibleChatStart = -1;
      runtime.windowAnchorByChar = new Map([[`${char.id}@short@main`, 7], ['other@short@main', 4]]);
      ui.renderChat(true);
      return { charId: char.id, rev: state.getMsgArrayRev(msgs) };
    });
    await page.locator('[data-msg-id="owner"] .cand-switcher button').nth(1).click();
    await poll(page, () => window.__v170.runtime.state.messages.length === 10);
    let cursor = await page.evaluate(charId => {
      const { runtime, state } = window.__v170;
      return {
        length: runtime.state.messages.length,
        nextId: runtime.state.messages[7]?.id,
        ownAnchor: runtime.windowAnchorByChar.has(`${charId}@short@main`),
        otherAnchor: runtime.windowAnchorByChar.get('other@short@main'),
        rev: state.getMsgArrayRev(runtime.state.messages)
      };
    }, before.charId);
    assert.deepEqual(cursor, { length: 10, nextId: 'm9', ownAnchor: false, otherAnchor: 4, rev: before.rev + 1 });

    await page.evaluate(charId => {
      window.__v170.runtime.windowAnchorByChar.set(`${charId}@short@main`, 5);
    }, before.charId);
    const revBeforeBack = await page.evaluate(() => window.__v170.state.getMsgArrayRev(window.__v170.runtime.state.messages));
    await poll(page, () => !window.__v170.runtime.isBusy
      && Boolean(document.querySelector('[data-msg-id="owner"] .cand-switcher')));
    await page.locator('[data-msg-id="owner"] .cand-switcher button').nth(0).click();
    try {
      await poll(page, () => window.__v170.runtime.state.messages.length === 12);
    } catch (err) {
      console.error('CANDIDATE_SWITCH_BACK_DEBUG', JSON.stringify(await page.evaluate(() => ({
        busy: window.__v170.runtime.isBusy,
        length: window.__v170.runtime.state.messages.length,
        activeCandidateIdx: window.__v170.runtime.state.messages.find(m => m?.id === 'owner')?.activeCandidateIdx,
        switcher: document.querySelector('[data-msg-id="owner"] .cand-switcher')?.outerHTML
      }))));
      throw err;
    }
    cursor = await page.evaluate(charId => {
      const { runtime, state } = window.__v170;
      return {
        length: runtime.state.messages.length,
        nextId: runtime.state.messages[9]?.id,
        ownAnchor: runtime.windowAnchorByChar.has(`${charId}@short@main`),
        rev: state.getMsgArrayRev(runtime.state.messages)
      };
    }, before.charId);
    assert.equal(cursor.length, 12);
    assert.equal(cursor.nextId, 'm9');
    assert.equal(cursor.ownAnchor, false);
    assert.equal(cursor.rev, revBeforeBack + 1);

    await page.evaluate(() => {
      const { runtime, state, ui } = window.__v170;
      const msgs = Array.from({ length: 14 }, (_, i) => ({ id: `frontier-${i}`, role: 'user', text: `前沿 ${i}`, createdAt: i }));
      msgs[10] = {
        id: 'frontier-owner', role: 'assistant', text: '旧一', turnGroupId: 'frontier-turn', activeCandidateIdx: 0,
        candidates: ['旧一 旧二 旧三', '新一 新二 新三'],
        candidateBubbles: [['旧一', '旧二', '旧三'], ['新一', '新二', '新三']], createdAt: 10
      };
      msgs[11] = { id: 'frontier-old-2', role: 'assistant', text: '旧二', turnGroupId: 'frontier-turn', createdAt: 11 };
      msgs[12] = { id: 'frontier-old-3', role: 'assistant', text: '旧三', turnGroupId: 'frontier-turn', createdAt: 12 };
      state.setActiveMessages(msgs);
      runtime.visibleChatStart = -1;
      ui.renderChat(true);
    });
    await page.locator('[data-msg-id="frontier-owner"] .cand-switcher button').nth(1).click();
    await poll(page, () => window.__v170.runtime.state.messages[10]?.activeCandidateIdx === 1);
    const frontier = await page.evaluate(() => ({
      length: window.__v170.runtime.state.messages.length,
      nextText: window.__v170.runtime.state.messages[11]?.text
    }));
    assert.deepEqual(frontier, { length: 14, nextText: '新二' });

    await page.evaluate(() => {
      const { runtime, state, ui } = window.__v170;
      const char = state.getActiveCharacter();
      char.greetingPool = ['开场白 A', '开场白 B'];
      char.greetingIndex = 0;
      state.setActiveMessages([{
        id: 'starter-voice', role: 'assistant', text: '开场白 A', isStarter: true,
        voiceUrl: 'media:old-greeting.mp3', voiceSeconds: 8, _textVersion: 4, createdAt: 1
      }]);
      runtime.visibleChatStart = -1;
      ui.renderChat(true);
    });
    assert.equal(await page.locator('[data-msg-id="starter-voice"] .voice-bar').count(), 1);
    await page.locator('[data-msg-id="starter-voice"] .greeting-switcher button').nth(1).click();
    const greeting = await page.evaluate(() => {
      const { runtime, state, ui } = window.__v170;
      const msg = runtime.state.messages[0];
      const char = state.getActiveCharacter();
      const result = {
        text: msg.text, voiceUrl: msg.voiceUrl, voiceSeconds: msg.voiceSeconds,
        version: msg._textVersion, greetingIndex: char.greetingIndex
      };
      ui.renderChat(true);
      return result;
    });
    assert.deepEqual(greeting, { text: '开场白 B', voiceUrl: undefined, voiceSeconds: undefined, version: 5, greetingIndex: 1 });
    assert.equal(await page.locator('[data-msg-id="starter-voice"] .voice-bar').count(), 0);
  });

  await section('CHAT-F04 表情读取/保存交错重置均不污染新库', async page => {
    await page.evaluate(() => window.__v170Io.enableNativeMedia());
    await page.setInputFiles('#stickerFileInput', { name: 'old-hold-read.png', mimeType: 'image/png', buffer: PNG });
    await poll(page, () => window.__v170Io.reads.has('old-hold-read.png'));
    await resetViaUi(page);
    const toastAfterReset = await page.locator('#warnToastText').textContent();
    await page.evaluate(() => window.__v170Io.releaseRead('old-hold-read.png'));
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => window.__v170Io.writes.length), 0, '压缩后守卫应阻止旧任务保存');
    assert.equal(await page.evaluate(() => window.__v170.runtime.state.stickers.length), 0);
    assert.equal(await page.locator('#warnToastText').textContent(), toastAfterReset);

    await page.setInputFiles('#stickerFileInput', { name: 'old-save.png', mimeType: 'image/png', buffer: PNG });
    await poll(page, () => window.__v170Io.writes.length === 1);
    const oldPath = await page.evaluate(() => window.__v170Io.writes[0].path);
    await resetViaUi(page);
    const toastBeforeLateSave = await page.locator('#warnToastText').textContent();
    await page.evaluate(() => window.__v170Io.releaseWrite(0));
    await poll(page, path => window.__v170Io.deleted.includes(path), oldPath);
    assert.equal(await page.evaluate(() => window.__v170.runtime.state.stickers.length), 0);
    assert.equal(await page.locator('#warnToastText').textContent(), toastBeforeLateSave);

    await page.setInputFiles('#stickerFileInput', { name: 'fresh.png', mimeType: 'image/png', buffer: PNG });
    await poll(page, () => window.__v170Io.writes.length === 2);
    await page.evaluate(() => window.__v170Io.releaseWrite(1));
    await poll(page, () => window.__v170.runtime.state.stickers.length === 1);
    const fresh = await page.evaluate(() => window.__v170.runtime.state.stickers[0]);
    assert.equal(fresh.label, 'fresh');
    assert.ok(fresh.dataUrl.startsWith('media:'));
  });

  await section('CHAT-F03c 消息删除后迟到 TTS 新媒体被回收', async page => {
    let releaseSpeech;
    let speechArrived;
    const arrived = new Promise(resolve => { speechArrived = resolve; });
    const gate = new Promise(resolve => { releaseSpeech = resolve; });
    await page.route('http://roomi-tts-late.test/v1/audio/speech', async route => {
      speechArrived();
      await gate;
      await route.fulfill({ status: 200, contentType: 'audio/mpeg', body: VALID_MP3 });
    });
    await page.evaluate(() => {
      const { runtime, state, ui } = window.__v170;
      Object.assign(runtime.state.settings, {
        baseUrl: 'http://roomi-tts-late.test/v1', apiKey: 'sk-tts', model: 'chat-fixture',
        ttsProvider: 'openai', ttsReuseChat: true, ttsModel: 'tts-fixture', ttsVoice: 'alloy'
      });
      state.setActiveMessages([{ id: 'late-tts', role: 'assistant', text: '删除后才返回的语音', createdAt: Date.now() }]);
      ui.renderChat(true);
      window.__ttsLateMedia = { created: [], deleted: [] };
      const put = IDBObjectStore.prototype.put;
      const del = IDBObjectStore.prototype.delete;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'media_blobs') window.__ttsLateMedia.created.push(args[1]);
        return put.apply(this, args);
      };
      IDBObjectStore.prototype.delete = function (...args) {
        if (this.name === 'media_blobs') window.__ttsLateMedia.deleted.push(args[0]);
        return del.apply(this, args);
      };
    });
    const openMenu = () => page.evaluate(() => {
      document.querySelector('[data-msg-id="late-tts"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await openMenu();
    await page.locator('#msgPopover button').filter({ hasText: '听 TA 说' }).click();
    await arrived;
    await openMenu();
    await page.locator('#msgPopover button').filter({ hasText: '删除' }).click();
    await page.locator('#appDialogBackdrop.show').waitFor();
    await page.locator('#appDialogConfirmBtn').click();
    releaseSpeech();
    await poll(page, () => {
      const media = window.__ttsLateMedia;
      return media.created.length > 0 && media.deleted.includes(media.created[0]);
    });
    const media = await page.evaluate(() => window.__ttsLateMedia);
    assert.equal(media.created.length, 1);
    assert(media.deleted.includes(media.created[0]));
  });

  await section('CHAT-F03b 删除与编辑正在播放的旧语音均停止播放器', async page => {
    const voiceRef = await page.evaluate(async () => {
      const { state, ui } = window.__v170;
      const { saveMediaFromBytes } = await import('./js/media-store.js');
      window.__voicePauses = 0;
      window.__voicePlayCalls = 0;
      Audio.prototype.play = function () { window.__voicePlayCalls++; return Promise.resolve(); };
      Audio.prototype.pause = function () { window.__voicePauses++; };
      const wav = new Uint8Array(46);
      const view = new DataView(wav.buffer);
      for (const [offset, text] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']]) wav.set(new TextEncoder().encode(text), offset);
      view.setUint32(4, 38, true); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); view.setUint32(40, 2, true);
      const ref = await saveMediaFromBytes(wav, 'wav', 'audio/wav', 'voice-delete-edit.wav', { strict: true });
      state.setActiveMessages([{ id: 'voice-delete', role: 'assistant', text: '待删除语音', voiceUrl: ref, voiceSeconds: 1, createdAt: Date.now() }]);
      ui.renderChat(true);
      return ref;
    });
    const play = async id => {
      const before = await page.evaluate(() => window.__voicePlayCalls);
      await page.locator(`[data-msg-id="${id}"] .voice-bar`).click();
      await poll(page, before => window.__voicePlayCalls > before, before);
      await poll(page, ref => import('./js/tts.js').then(m => m.getPlayingRef() === ref), voiceRef);
    };
    const openMenu = async id => {
      await page.evaluate(id => {
        document.querySelector(`[data-msg-id="${id}"]`).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      }, id);
      await page.locator('#msgPopoverBackdrop.show').waitFor({ timeout: 5000 });
      await page.locator('#msgPopover button').first().waitFor({ state: 'visible', timeout: 5000 });
    };
    await play('voice-delete');
    await openMenu('voice-delete');
    await page.locator('#msgPopover button').filter({ hasText: '删除' }).click();
    await page.locator('#appDialogBackdrop.show').waitFor();
    await page.locator('#appDialogConfirmBtn').click();
    await poll(page, () => import('./js/tts.js').then(m => !m.getPlayingRef()));
    assert.equal(await page.evaluate(() => window.__v170.runtime.state.messages.some(m => m.id === 'voice-delete')), false);

    await page.evaluate(ref => {
      const { state, ui } = window.__v170;
      state.setActiveMessages([{ id: 'voice-edit', role: 'assistant', text: '编辑前正文', voiceUrl: ref, voiceSeconds: 1, createdAt: Date.now() }]);
      ui.renderChat(true);
    }, voiceRef);
    await page.waitForTimeout(120);
    await play('voice-edit');
    await openMenu('voice-edit');
    await page.locator('#msgPopover button').filter({ hasText: '编辑' }).click();
    await page.locator('[data-msg-id="voice-edit"] .bubble-edit-ta').fill('编辑后正文');
    await page.locator('[data-msg-id="voice-edit"] .bubble-edit-btns button').filter({ hasText: '保存' }).click();
    await poll(page, () => import('./js/tts.js').then(m => !m.getPlayingRef()));
    const result = await page.evaluate(() => ({
      text: window.__v170.runtime.state.messages[0].text,
      voiceUrl: window.__v170.runtime.state.messages[0].voiceUrl,
      pauses: window.__voicePauses
    }));
    assert.equal(result.text, '编辑后正文');
    assert.equal(result.voiceUrl, undefined);
    assert(result.pauses >= 2);
  });

  await section('一键续回旧 Toast 校验库、角色、分支、消息及写入权限', async page => {
    await page.addInitScript(() => {
      window.Capacitor = { Plugins: { App: { addListener(event, callback) {
        if (event === 'appStateChange') window.__interruptedAppState = callback;
        return { remove() {} };
      } } } };
    });
    const cases = ['state', 'epoch', 'character', 'branch', 'group', 'storageDegraded', 'libraryMutationBusy',
      'isBusy', 'isDeliveringBubbles', 'overlay', 'locked', 'deleted', 'replaced', 'new-user', 'answered', 'forgotten'];
    for (const change of cases) {
      await page.evaluate(async () => {
        const { runtime, state } = window.__v170;
        Object.assign(runtime, { state: state.defaultState(), storageDegraded: false, libraryMutationBusy: false, isBusy: false, isDeliveringBubbles: false });
        Object.assign(runtime.state.settings, { baseUrl: location.origin + '/interrupted/v1', apiKey: 'fixture-key', model: 'fixture-model', autoGreetOnOpen: false, autoBackup: false });
        state.setActiveMessages([{ id: 'interrupted-user', role: 'user', text: '只回答这一条', createdAt: Date.now() }]);
        if (!await state.flushSaveNow({ force: true, all: true })) throw new Error('fixture save failed');
      });
      await page.reload({ waitUntil: 'load' });
      await exposeRuntime(page);
      await page.locator('#warnToast .warn-toast-act').waitFor();
      const result = await page.evaluate(change => {
        const { runtime, state, ui } = window.__v170;
        const action = document.querySelector('#warnToast .warn-toast-act');
        const original = ui.triggerCompanionReply;
        let calls = 0;
        ui.triggerCompanionReply = () => { calls++; };
        const last = runtime.state.messages.at(-1);
        switch (change) {
          case 'state': runtime.state = structuredClone(runtime.state); break;
          case 'epoch': state.bumpLibraryEpoch(); break;
          case 'character': {
            const other = state.makeCharacterCard({ name: '另一角色' });
            runtime.state.characters.push(other);
            runtime.state.activeCharId = other.id;
            break;
          }
          case 'branch': state.getActiveCharacter().activeBranchId = 'other-branch'; break;
          case 'group': runtime.state.activeGroupId = 'other-group'; break;
          case 'overlay': document.getElementById('privacyLockOverlay').classList.add('show'); break;
          case 'locked': {
            Object.assign(runtime.state.settings, { privacyLock: true, privacyPin: '2468' });
            window.__interruptedAppState({ isActive: false });
            const now = Date.now;
            Date.now = () => now() + 46000;
            try { window.__interruptedAppState({ isActive: true }); } finally { Date.now = now; }
            if (!ui.isPrivacyLocked()) throw new Error('fixture did not lock');
            break;
          }
          case 'deleted': state.setActiveMessages([]); break;
          case 'replaced': state.setActiveMessages([{ ...last }]); break;
          case 'new-user': runtime.state.messages.push({ id: 'new-user', role: 'user', text: '新问题', createdAt: Date.now() }); break;
          case 'answered': runtime.state.messages.push({ id: 'reply', role: 'assistant', text: '已回复', createdAt: Date.now() }); break;
          case 'forgotten': last.forgotten = true; break;
          default: runtime[change] = true;
        }
        try { action.onclick(); } finally { ui.triggerCompanionReply = original; }
        return { calls };
      }, change);
      assert.equal(result.calls, 0, `${change}: 旧 Toast 不发起续回`);
    }
  });

  await section('一键续回有效会话仅使用当前历史，不重复发送旧正文', async page => {
    const requests = [];
    await page.route('**/interrupted-live/v1/chat/completions', async route => {
      requests.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: '续回完成' } }] }) });
    });
    await page.evaluate(async () => {
      const { runtime, state } = window.__v170;
      Object.assign(runtime.state.settings, { baseUrl: location.origin + '/interrupted-live/v1', apiKey: 'fixture-key', model: 'fixture-model',
        stream: false, ttsProvider: 'off', autoGreetOnOpen: false, autoBackup: false });
      state.setActiveMessages([{ id: 'interrupted-user', role: 'user', text: '唯一的待回复正文', createdAt: Date.now() }]);
      if (!await state.flushSaveNow({ force: true, all: true })) throw new Error('fixture save failed');
    });
    await page.reload({ waitUntil: 'load' });
    await exposeRuntime(page);
    await page.locator('#warnToast .warn-toast-act').waitFor();
    await page.evaluate(() => {
      const { runtime } = window.__v170;
      runtime.state.messages[0].text = '编辑后的待回复正文';
      runtime.state.messages.push({ id: 'failed-placeholder', role: 'assistant', text: '请求失败', isError: true });
    });
    await page.locator('#warnToast .warn-toast-act').click();
    await poll(page, () => !window.__v170.runtime.isBusy && window.__v170.runtime.state.messages.some(m => m.text === '续回完成'));
    assert.equal(requests.length, 1, '合法续回只发起一轮对话请求');
    const users = requests[0].messages.filter(m => m.role === 'user');
    assert.equal(users.filter(m => JSON.stringify(m.content).includes('编辑后的待回复正文')).length, 1, '在线以当前历史为准，不额外追加正文');
    assert(!JSON.stringify(requests[0]).includes('唯一的待回复正文'), '不发送捕获时的旧正文');
  });

  await section('CHAT-F04b 导入重置锁阻止发送入口', async page => {
    const locked = await page.evaluate(() => {
      const { runtime, ui } = window.__v170;
      const before = runtime.state.messages.length;
      runtime.libraryMutationBusy = true;
      document.getElementById('chatInput').value = '导入期间不得发送';
      try { ui.handleSend(); } finally { runtime.libraryMutationBusy = false; }
      return { before, after: runtime.state.messages.length, busy: runtime.isBusy, draft: document.getElementById('chatInput').value };
    });
    assert.equal(locked.after, locked.before);
    assert.equal(locked.busy, false);
    assert.equal(locked.draft, '导入期间不得发送');
  });

  await section('CHAT-F05 Enter 后停止撤销待发，仅 Enter 仍平滑衔接', async page => {
    let apiCalls = 0;
    const apiRequests = [];
    await page.route('http://roomi-utility.test/v1/chat/completions', async route => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: '{"facts":[]}' } }] }) });
    });
    await page.route('http://roomi.test/v1/chat/completions', async route => {
      apiCalls += 1;
      apiRequests.push({ method: route.request().method(), body: route.request().postData() });
      const body = [
        `第 ${apiCalls} 轮第一气泡，故意保留足够长度让分气泡间隔可被真实操作。`,
        `第 ${apiCalls} 轮第二气泡，同样使用受控模型文本而不是内部状态跳转。`,
        `第 ${apiCalls} 轮第三气泡，用于覆盖停止与平滑发送两种最后意图。`
      ].join('|||');
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: body } }] }) });
    });
    await page.evaluate(() => {
      const s = window.__v170.runtime.state.settings;
      s.baseUrl = 'http://roomi.test/v1'; s.apiKey = 'sk-fixture'; s.model = 'fixture-model';
      s.utilityBaseUrl = 'http://roomi-utility.test/v1'; s.utilityApiKey = 'sk-utility'; s.utilityModel = 'utility-fixture';
      s.stream = false; s.debounceSend = false; s.ttsProvider = 'off'; s.autoGreetOnOpen = false;
    });

    await page.fill('#chatInput', 'begin-stop');
    await page.locator('#sendBtn').click();
    await poll(page, () => window.__v170.runtime.isDeliveringBubbles);
    const queuedBeforeStop = await page.evaluate(() => {
      const input = document.getElementById('chatInput');
      input.value = 'X-must-not-auto-send';
      // Enter sets replyAbortRequested, leaving <60ms before the delivery loop exits.
      // Dispatch the two real UI events in one task so the test cannot miss that window.
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      const queued = Boolean(window.__v170.runtime.pendingInterruptSend);
      document.getElementById('sendBtn').click();
      return queued;
    });
    assert.equal(queuedBeforeStop, true, 'Enter 必须先建立真实待发项');
    await poll(page, () => !window.__v170.runtime.isBusy && !window.__v170.runtime.pendingInterruptSend);
    await page.waitForTimeout(450);
    assert.equal(apiCalls, 1, `停止后不得发起新一轮 API 请求：${JSON.stringify(apiRequests)}`);
    assert.equal(await page.evaluate(() => window.__v170.runtime.state.messages.filter(m => m.role === 'user' && m.text === 'X-must-not-auto-send').length), 0);
    assert.equal(await page.locator('#chatInput').inputValue(), 'X-must-not-auto-send', '停止不应毁掉输入快照');
    assert.equal(await page.evaluate(() => window.__v170.runtime.interruptForNewSend), false);

    await page.fill('#chatInput', 'begin-smooth');
    await page.locator('#sendBtn').click();
    await poll(page, () => window.__v170.runtime.isDeliveringBubbles);
    await page.fill('#chatInput', 'smooth-exactly-once');
    await page.locator('#chatInput').press('Enter');
    await poll(page, () => window.__v170.runtime.state.messages.some(m => m.role === 'user' && m.text === 'smooth-exactly-once'));
    await poll(page, () => !window.__v170.runtime.isBusy);
    assert.equal(apiCalls, 3, '初始两轮 + Enter 衔接一轮，恰好三次请求');
    assert.equal(await page.evaluate(() => window.__v170.runtime.state.messages.filter(m => m.role === 'user' && m.text === 'smooth-exactly-once').length), 1);
    assert.equal(await page.locator('#chatInput').inputValue(), '');
  });

  await section('SL-F03 白噪音 60 分钟重载/播放/重置一致', async page => {
    await page.locator('#ambientBtn').click();
    // v2 已把原生 select 换成隐藏 input + 分段胶囊，点击胶囊必须仍走同一 change 契约
    await page.locator('[data-segment-for="ambientTimerSelect"] [data-value="60"]').click();
    assert.equal(await page.evaluate(() => window.__v170.runtime.state.settings.ambientTimerMin), 60);
    await page.evaluate(async () => { await window.__v170.state.flushSaveNow({ force: true }); });
    await page.reload({ waitUntil: 'load' });
    await exposeRuntime(page);
    await poll(page, () => document.querySelectorAll('#chatScroll .msg-row').length > 0);
    await page.locator('#ambientBtn').click();
    assert.equal(await page.locator('#ambientTimerSelect').inputValue(), '60');
    await page.evaluate(() => { document.getElementById('ambientTimerSelect').value = '0'; });
    await page.locator('#ambientPresetGrid .ambient-chip').nth(1).click();
    await poll(page, () => window.__v170.ambient.getAmbientState().sleepEndsAt > Date.now() + 59 * 60 * 1000);
    assert.equal(await page.evaluate(() => window.__v170.runtime.state.settings.ambientTimerMin), 60);

    await page.locator('#closeAmbientBtn').click();
    await page.locator('#ambientModal.show').waitFor({ state: 'hidden' });
    await resetViaUi(page);
    await page.locator('#ambientBtn').click();
    assert.equal(await page.locator('#ambientTimerSelect').inputValue(), '0');
    await page.evaluate(() => { document.getElementById('ambientTimerSelect').value = '60'; });
    await page.locator('#ambientPresetGrid .ambient-chip').nth(1).click();
    await page.waitForTimeout(120);
    assert.equal(await page.evaluate(() => window.__v170.ambient.getAmbientState().sleepEndsAt), 0, '播放必须读业务状态而非陈旧 DOM');
  });

  await section('SL-F04 退出群聊回到原角色私聊并保持消息隔离', async page => {
    const groupId = await page.evaluate(async () => {
      const { runtime, state } = window.__v170;
      const original = state.getActiveCharacter();
      const second = structuredClone(original);
      second.id = 'char_lifecycle_second'; second.name = '第二角色';
      second.messages = []; second.branches = [];
      runtime.state.characters.push(second);
      const { createGroupChat } = await import('./js/group-chat.js');
      const group = createGroupChat('Lifecycle Group', [original.id, second.id]);
      return group.id;
    });
    // 头像打开主页；包含名字的切换按钮打开角色与群聊菜单。
    await openCompanionHome(page);
    await page.locator('#closeCompanionHomeBtn').click();
    await page.locator('#companionHomeModal.show').waitFor({ state: 'hidden' });
    await page.locator('#companionSwitcherBtn').click();
    await page.locator('#charQuickMenu.show').waitFor();
    await page.locator('#charQuickMenu .char-quick-item').filter({ hasText: 'Lifecycle Group' }).click();
    await poll(page, id => window.__v170.runtime.state.activeGroupId === id, groupId);
    const groupCount = await page.evaluate(id => window.__v170.runtime.state.groups.find(g => g.id === id).messages.length, groupId);
    await page.locator('#exitGroupBtn').click();
    await poll(page, () => !window.__v170.runtime.state.activeGroupId);
    await page.locator('#chatInput').fill('退出群聊回到私聊的测试消息');
    await page.locator('#sendBtn').click();
    await poll(page, () => window.__v170.runtime.state.messages.some(m => m.role === 'user' && m.text.includes('退出群聊回到私聊的测试消息')));
    assert.equal(await page.evaluate(id => window.__v170.runtime.state.groups.find(g => g.id === id).messages.length, groupId), groupCount);
    assert.equal(await page.evaluate(() => window.__v170.runtime.state.activeGroupId), '');
    await poll(page, () => !window.__v170.runtime.isBusy);
  });

  await section('CHAT-F06 主动问候控制器按所有权释放且群聊停止不受外通道影响', async page => {
    let releaseReply;
    let markArrived;
    const replyArrived = new Promise(resolve => { markArrived = resolve; });
    const replyGate = new Promise(resolve => { releaseReply = resolve; });
    await page.route('http://roomi-proactive.test/v1/chat/completions', async route => {
      markArrived();
      await replyGate;
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ choices: [{ message: { content: '主动问候回归测试' } }] })
      });
    });
    await page.evaluate(async () => {
      const { runtime, state } = window.__v170;
      Object.assign(runtime.state.settings, {
        baseUrl: 'http://roomi-proactive.test/v1', apiKey: 'sk-proactive', model: 'fixture-model',
        stream: false, autoGreetOnOpen: true, ttsProvider: 'off'
      });
      state.setActiveMessages([
        { id: 'old-user', role: 'user', text: '之前的聊天', createdAt: Date.now() - 5 * 3600 * 1000 }
      ]);
      state.flushActiveCharToList();
      if (!await state.flushSaveNow({ force: true, all: true })) throw new Error('fixture save failed');
    });
    await page.reload({ waitUntil: 'load' });
    await exposeRuntime(page);
    await poll(page, () => window.__v170.runtime.isProactiveGreeting && Boolean(window.__v170.runtime.activeAbortController));
    await replyArrived;
    releaseReply();
    await poll(page, () => !window.__v170.runtime.isBusy && !window.__v170.runtime.activeAbortController);
    assert(await page.evaluate(() => window.__v170.runtime.state.messages.some(m => m.text === '主动问候回归测试')));

    const ownership = await page.evaluate(async () => {
      const { runtime } = window.__v170;
      const { stopGroupReply } = await import('./js/ui-v1.js');
      const foreign = new AbortController();
      const group = new AbortController();
      runtime.activeAbortController = foreign;
      runtime.groupAbortController = group;
      runtime.state.activeGroupId = 'fixture-group';
      runtime.isBusy = true;
      stopGroupReply();
      const groupResult = {
        busy: runtime.isBusy, groupAborted: group.signal.aborted,
        foreignAborted: foreign.signal.aborted, foreignKept: runtime.activeAbortController === foreign
      };
      runtime.state.activeGroupId = '';
      runtime.groupAbortController = null;
      runtime.replyAbortRequested = false;
      runtime.isBusy = true;
      stopGroupReply();
      const privateResult = { busy: runtime.isBusy, foreignKept: runtime.activeAbortController === foreign, foreignAborted: foreign.signal.aborted };
      runtime.isBusy = false;
      runtime.activeAbortController = null;
      runtime.replyAbortRequested = false;
      return { groupResult, privateResult };
    });
    assert.deepEqual(ownership, {
      groupResult: { busy: false, groupAborted: true, foreignAborted: false, foreignKept: true },
      privateResult: { busy: true, foreignKept: true, foreignAborted: false }
    });
  });

  await section('SL-F07 日常通知代际与提醒撤销失败保留记录', async page => {
    const notificationRace = await page.evaluate(async () => {
      const { runtime, state, ui } = window.__v170;
      const releases = [];
      let requestStarts = 0;
      let schedules = 0;
      let cancels = 0;
      const LN = {
        cancel: async () => { cancels++; },
        checkPermissions: async () => ({ display: 'prompt' }),
        requestPermissions: () => {
          requestStarts++;
          return new Promise(resolve => releases.push(() => resolve({ display: 'granted' })));
        },
        schedule: async () => { schedules++; }
      };
      window.Capacitor = { ...(window.Capacitor || {}), Plugins: { ...(window.Capacitor?.Plugins || {}), LocalNotifications: LN } };
      const waitRequest = async count => {
        while (requestStarts < count) await new Promise(resolve => setTimeout(resolve, 0));
      };
      runtime.state.settings.dailyNotify = true;
      const oldEnable = ui.syncDailyNotifications(true);
      await waitRequest(1);
      runtime.state.settings.dailyNotify = false;
      await ui.syncDailyNotifications(false);
      releases[0]();
      await oldEnable;

      runtime.state.settings.dailyNotify = true;
      const oldLibraryEnable = ui.syncDailyNotifications(true);
      await waitRequest(2);
      state.bumpLibraryEpoch();
      runtime.state.settings.dailyNotify = false;
      await ui.syncDailyNotifications(false);
      releases[1]();
      await oldLibraryEnable;
      return { schedules, cancels, requestStarts };
    });
    assert.deepEqual(notificationRace, { schedules: 0, cancels: 4, requestStarts: 2 });

    const reminderResult = await page.evaluate(async () => {
      const { runtime } = window.__v170;
      const reminders = await import('./js/reminders.js');
      const records = [{ id: 2001, when: Date.now() + 3600000, title: '保留', body: '撤销失败不能丢记录' }];
      runtime.state.settings.contextReminders = structuredClone(records);
      let shouldFail = true;
      window.Capacitor.Plugins.LocalNotifications.cancel = async () => {
        if (shouldFail) throw new Error('controlled native cancel failure');
      };
      let threw = false;
      try { await reminders.cancelAllContextReminders({ persist: false }); } catch { threw = true; }
      const retained = structuredClone(runtime.state.settings.contextReminders);
      shouldFail = false;
      await reminders.cancelAllContextReminders({ persist: false });
      return { threw, retained, cleared: runtime.state.settings.contextReminders.length };
    });
    assert.equal(reminderResult.threw, true);
    assert.equal(reminderResult.retained.length, 1);
    assert.equal(reminderResult.retained[0].id, 2001);
    assert.equal(reminderResult.cleared, 0);
  });

  await section('CHAT-F07 迟到附件与壁纸写盘失效后回收新媒体', async page => {
    await page.evaluate(() => window.__v170Io.enableNativeMedia());
    await page.setInputFiles('#imgFileInput', { name: 'late-attachment.png', mimeType: 'image/png', buffer: PNG });
    await poll(page, () => window.__v170Io.writes.length === 1);
    const attachmentPath = await page.evaluate(() => window.__v170Io.writes[0].path);
    await resetViaUi(page);
    await page.evaluate(() => window.__v170Io.releaseWrite(0));
    await poll(page, path => window.__v170Io.deleted.includes(path), attachmentPath);
    assert.equal(await page.locator('#imgPreviewBar.show').count(), 0);

    await page.setInputFiles('#wallpaperFileInput', { name: 'late-wallpaper.png', mimeType: 'image/png', buffer: PNG });
    await poll(page, () => window.__v170Io.writes.length === 2);
    const wallpaperPath = await page.evaluate(() => window.__v170Io.writes[1].path);
    await resetViaUi(page);
    await page.evaluate(() => window.__v170Io.releaseWrite(1));
    await poll(page, path => window.__v170Io.deleted.includes(path), wallpaperPath);
    assert.equal(await page.evaluate(() => window.__v170.runtime.state.settings.wallpaper || ''), '');
  });

  await section('SL-F06 同槽情绪头像后选先完成仍保持最后选择', async page => {
    await page.evaluate(() => window.__v170Io.enableNativeMedia());
    await page.setInputFiles('#emoAvatarInput', { name: 'first.png', mimeType: 'image/png', buffer: PNG });
    await poll(page, () => window.__v170Io.writes.length === 1);
    await page.setInputFiles('#emoAvatarInput', { name: 'second.png', mimeType: 'image/png', buffer: PNG });
    await poll(page, () => window.__v170Io.writes.length === 2);
    const paths = await page.evaluate(() => window.__v170Io.writes.map(w => w.path));
    await page.evaluate(() => window.__v170Io.releaseWrite(1));
    await poll(page, path => {
      const ref = window.__v170.state.getActiveCharacter().emotionAvatars?.happy || '';
      return ref.includes(path.split('/').pop());
    }, paths[1]);
    await page.evaluate(() => window.__v170Io.releaseWrite(0));
    await poll(page, path => window.__v170Io.deleted.includes(path), paths[0]);
    const finalRef = await page.evaluate(() => window.__v170.state.getActiveCharacter().emotionAvatars.happy);
    assert.ok(finalRef.includes(paths[1].split('/').pop()));
    assert.ok(!finalRef.includes(paths[0].split('/').pop()));
    assert.equal(await page.evaluate(path => window.__v170Io.deleted.includes(path), paths[1]), false, '不得误删最后选择媒体');
  });
} catch (err) {
  results.push({ name: 'runner', ok: false, error: String(err.stack || err) });
  console.error(err);
} finally {
  if (browser) await browser.close().catch(() => {});
  await new Promise(resolve => server.close(resolve));
}

const failed = results.filter(r => !r.ok);
console.log(`\n========== test-lifecycle-v170：${results.length - failed.length} 通过 / ${failed.length} 失败 ==========`);
if (failed.length) {
  console.log(JSON.stringify({ failed }, null, 2));
  process.exitCode = 1;
}
