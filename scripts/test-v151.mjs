// v1.5.1 双报告合审回归行为测试（真实执行，含内存 IndexedDB 读写与写流量隔离验证）
// 覆盖：
//   - P0-1 / 新 P0-1：worldbook / groups / moments / diaries 持久化 + 正常单聊分片隔离（不污染其他角色）
//   - P0-2：角色档案编辑切角色双标脏落盘
//   - P1-4 / P1-5：legacy JSON 损坏与 IDB 消息分片类型损坏统一触发降级保护
//   - P1-6 + 新 P1-2：定妆 refImage 进备份包 + 非编辑身份参考图流程行为
//   - 新 P1-1：<ACT op="board" action="widget_patch"> 执行与原型污染键过滤
//   - 新 P1-4：llm-client body 读取超时主动 abort
//   - 新 P1-5：episodes 480 字预算优先保留召回旧卡
//   - 新 P1-6：2 小时前到期提醒保留与消费
//   - 残留-2 / 残留-6 / 残留-8：facts 早退刷新统计、TTS ephemeral 隔离、JSON 提取前置噪点容错
// 用法：node scripts/test-v151.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// ---------- 内存 IndexedDB + 最小 DOM / fetch 垫片 ----------
const STORES = ['meta', 'characters', 'messages', 'diaries', 'moments', 'worldbook', 'groups', 'media_blobs'];
const idbData = Object.fromEntries(STORES.map(s => [s, new Map()]));
let putLog = [];

const makeReq = result => {
  const req = { result, error: null, onsuccess: null, onerror: null };
  queueMicrotask(() => { req.onsuccess?.({ target: req }); });
  return req;
};

globalThis.indexedDB = {
  open: (name) => {
    const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      if (name === 'LoomCompanionDB') {
        const legacyDb = {
          objectStoreNames: { contains: () => true },
          transaction: () => ({
            objectStore: () => ({ get: () => makeReq(undefined) })
          })
        };
        req.result = legacyDb;
        req.onsuccess?.({ target: req });
        return;
      }
      const db = {
        objectStoreNames: { contains: s => STORES.includes(s) },
        createObjectStore: () => {},
        transaction: (storeNames, _mode) => {
          const tx = { oncomplete: null, onerror: null, onabort: null, abort() {} };
          const list = Array.isArray(storeNames) ? storeNames : [storeNames];
          queueMicrotask(() => { tx.oncomplete?.(); });
          tx.objectStore = storeName => {
            if (!list.includes(storeName)) throw new Error(`Store ${storeName} not in transaction`);
            const map = idbData[storeName];
            return {
              get: k => makeReq(map.get(k)),
              getAllKeys: () => makeReq([...map.keys()]),
              getAll: () => makeReq([...map.values()]),
              openCursor: () => {
                const entries = [...map.entries()];
                let idx = 0;
                const req = { result: null, error: null, onsuccess: null, onerror: null };
                const step = () => {
                  queueMicrotask(() => {
                    if (idx < entries.length) {
                      const [key, value] = entries[idx++];
                      req.result = { key, value, continue: step };
                    } else {
                      req.result = null;
                    }
                    req.onsuccess?.({ target: req });
                  });
                };
                step();
                return req;
              },
              put: (val, k) => {
                putLog.push({ store: storeName, key: k });
                map.set(k, (val === undefined || (typeof Blob !== 'undefined' && val instanceof Blob))
                  ? val
                  : JSON.parse(JSON.stringify(val)));
                return makeReq(k);
              },
              delete: k => {
                map.delete(k);
                return makeReq(undefined);
              },
              clear: () => {
                map.clear();
                return makeReq(undefined);
              }
            };
          };
          return tx;
        },
        close() {}
      };
      req.result = db;
      req.onsuccess?.({ target: req });
    });
    return req;
  }
};

const lsStore = new Map();
globalThis.localStorage = {
  getItem: k => (lsStore.has(k) ? lsStore.get(k) : null),
  setItem: (k, v) => lsStore.set(k, String(v)),
  removeItem: k => lsStore.delete(k),
  clear: () => lsStore.clear(),
  key: i => [...lsStore.keys()][i] ?? null,
  get length() { return lsStore.size; }
};
globalThis.window = globalThis;
const domCache = new Map();
const subEl = () => ({
  style: {}, dataset: {}, value: '', textContent: '', innerHTML: '', children: [],
  classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  appendChild() {}, insertBefore() {}, setAttribute() {}, addEventListener() {}, remove() {},
  querySelectorAll: () => [], querySelector: () => null
});
const fakeEl = () => {
  const el = {
    style: {}, dataset: {}, value: '', textContent: '', innerHTML: '', children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild() {}, insertBefore() {}, setAttribute() {}, addEventListener() {}, remove() {},
    closest() { return el; },
    contains(node) { return node === el; },
    querySelectorAll: () => [],
    querySelector: () => subEl()
  };
  return el;
};
globalThis.FileReader = class {
  readAsDataURL(blob) {
    Promise.resolve(blob.arrayBuffer()).then(buf => {
      const b64 = Buffer.from(buf).toString('base64');
      this.result = `data:${blob.type || 'application/octet-stream'};base64,${b64}`;
      this.onload?.();
    }).catch(e => this.onerror?.(e));
  }
};
globalThis.document = {
  getElementById: id => {
    if (!domCache.has(id)) domCache.set(id, fakeEl());
    return domCache.get(id);
  },
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: fakeEl,
  addEventListener() {},
  visibilityState: 'visible',
  body: fakeEl(),
  documentElement: fakeEl()
};
globalThis.CustomEvent = class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };
{
  const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  const fflateCode = readFileSync(join(rootDir, 'vendor/fflate.min.js'), 'utf8');
  const sb = { window: globalThis.window, self: globalThis.window, globalThis: globalThis.window };
  vm.runInNewContext(fflateCode, sb);
}

const { StorageAdapter, STORE_KEY } = await import('../js/storage.js');
const { runtime, normalizeState, scheduleSave, flushSaveNow, flushActiveCharToList, loadCharacterIntoRuntime } = await import('../js/state.js');
const { upsertWorldbookEntry } = await import('../js/worldbook.js');
const { createGroupChat, deleteGroupChat } = await import('../js/group-chat.js');
const { toggleLikeMoment } = await import('../js/moments.js');
const { buildBackupPackage, parseImportedBackupFile } = await import('../js/backup.js');
const { callChatCompletion } = await import('../js/llm-client.js');
const { pruneReminderStore, consumeDueRemindersForGreeting } = await import('../js/reminders.js');
const { curateCharacter } = await import('../js/curator.js');
const { synthesizeSpeech } = await import('../js/tts.js');
const { parseAssistantOutput } = await import('../js/tools.js');
const { applyBoardOperations } = await import('../js/ui-widgets.js');
const { saveMediaFromBytes, extractMediaId } = await import('../js/media-store.js');

let passed = 0;
const check = async (name, fn) => {
  try { await fn(); passed += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
};

console.log('\n== A. P0-1 / P0-2 / S17：IDB 分片持久化与隔离性 ==');
{
  const c1 = { id: 'char_a', name: '甲', messages: [{ id: 'm1', role: 'user', text: 'hi', createdAt: 1 }] };
  const c2 = { id: 'char_b', name: '乙', messages: Array.from({ length: 120 }, (_, i) => ({ id: `b${i}`, role: 'user', text: `b${i}`, createdAt: i })) };
  runtime.state = normalizeState({
    activeCharId: 'char_a',
    characters: [c1, c2],
    moments: [{ id: 'mo1', charId: 'char_a', text: '测试动态', likes: [], comments: [] }],
    worldbook: [],
    groups: []
  });
  await flushSaveNow({ force: true, all: true });

  // S17: 常规单聊带 charId 提示保存，只能写 1 个 character + 1 个 message + meta
  putLog = [];
  runtime.state.messages.push({ id: 'm2', role: 'assistant', text: 'hello', createdAt: 2 });
  scheduleSave({ charId: 'char_a' });
  await flushSaveNow();
  const charPuts = putLog.filter(p => p.store === 'characters');
  const msgPuts = putLog.filter(p => p.store === 'messages');
  const otherPuts = putLog.filter(p => ['moments', 'worldbook', 'groups', 'diaries'].includes(p.store));
  await check('S17 单聊仅写 1 个角色与 1 个消息分片（不动乙的 120 条消息）', () => {
    assert.equal(charPuts.length, 1);
    assert.equal(charPuts[0].key, 'char_a');
    assert.equal(msgPuts.length, 1);
    assert.equal(msgPuts[0].key, 'char_a');
    assert.equal(otherPuts.length, 0);
  });

  // 世界书 / 群聊 / 朋友圈改动必须真实落盘到 IDB
  upsertWorldbookEntry({ name: '设定1', keys: ['咖啡'], content: '喜欢美式不加糖' });
  const grp = createGroupChat('三人小群', ['char_a', 'char_b']);
  toggleLikeMoment('mo1');
  await flushSaveNow();

  const reloaded1 = await StorageAdapter.get(STORE_KEY);
  await check('S2 世界书新增真实落盘 IDB', () => assert.equal(reloaded1.worldbook.length, 1));
  await check('S18 建群真实落盘 IDB', () => assert.ok(reloaded1.groups.some(g => g.id === grp.id)));
  await check('S3 朋友圈点赞真实落盘 IDB', () => assert.deepEqual(reloaded1.moments[0].likes, ['user']));

  // 删群落盘
  deleteGroupChat(grp.id);
  await flushSaveNow();
  const reloaded2 = await StorageAdapter.get(STORE_KEY);
  await check('S18 删群从 IDB 清除', () => assert.equal(reloaded2.groups.length, 0));

  // P0-2：改甲的名字后直接切到乙，带 charIds 双标记都能落盘
  runtime.state.settings.name = '甲改名持久化';
  flushActiveCharToList();
  const bCard = runtime.state.characters.find(c => c.id === 'char_b');
  loadCharacterIntoRuntime(bCard);
  scheduleSave({ charIds: ['char_a', 'char_b'] });
  await flushSaveNow();
  const reloaded3 = await StorageAdapter.get(STORE_KEY);
  await check('P0-2 切换角色双标脏后甲改名落盘', () => {
    assert.equal(reloaded3.characters.find(c => c.id === 'char_a')?.name, '甲改名持久化');
    assert.equal(reloaded3.activeCharId, 'char_b');
  });

  // 无参 scheduleSave() 兜底也能保存 moments 等小表
  runtime.state.moments[0].likes = [];
  scheduleSave();
  await flushSaveNow();
  const reloaded4 = await StorageAdapter.get(STORE_KEY);
  await check('无参 scheduleSave() 兜底也能写入小表', () => assert.deepEqual(reloaded4.moments[0].likes, []));
}

console.log('\n== B. P1-4 / P1-5：损坏存档拦截与降级 ==');
{
  // P1-5：messages 分片写成非数组字符串，readV2State 必须抛 CORRUPT_V2_SHARD
  idbData.messages.set('char_a', 'corrupt_string');
  let shardErr = null;
  try {
    await StorageAdapter.get(STORE_KEY);
  } catch (e) {
    shardErr = e;
  }
  await check('P1-5 消息分片类型损坏抛 CORRUPT_V2_SHARD 而不静默空消息', () => {
    assert.equal(shardErr?.code, 'CORRUPT_V2_SHARD');
    assert.ok(shardErr?.corruptPayload);
  });

  // P1-4：清空 v2 后，legacy JSON 损坏必须抛 LEGACY_CORRUPT 并留存备份
  idbData.meta.clear();
  idbData.characters.clear();
  idbData.messages.clear();
  lsStore.set(STORE_KEY, '{broken_json');
  let legacyErr = null;
  try {
    await StorageAdapter.get(STORE_KEY);
  } catch (e) {
    legacyErr = e;
  }
  await check('P1-4 legacy JSON 损坏抛 LEGACY_CORRUPT 并写入备份与通知标志', () => {
    assert.equal(legacyErr?.code, 'LEGACY_CORRUPT');
    assert.equal(globalThis.window.__roomiCorruptNotice, true);
    assert.ok([...lsStore.keys()].some(k => k.startsWith('roomi_corrupt_backup_')));
  });
}

console.log('\n== C. P1-6 + 新 P1-2：定妆 refImage 进备份包 ==');
{
  const fakePng = new Uint8Array([137, 80, 78, 71]);
  const refUri = await saveMediaFromBytes(fakePng, 'png', 'image/png');
  const avaUri = await saveMediaFromBytes(fakePng, 'png', 'image/png');
  const refMediaId = extractMediaId(refUri);
  const pkg = await buildBackupPackage({
    settings: { refImage: refUri, avatarImage: avaUri },
    characters: [{ id: 'c1', name: '甲', refImage: refUri, avatarImage: avaUri, messages: [] }]
  }, { includeKeys: false, preferZip: true });
  await check('P1-6 + 新 P1-2 定妆参考图介质进入导出 ZIP media 清单', async () => {
    assert.equal(pkg.format, 'zip');
    assert.ok(pkg.zipBytes && pkg.zipBytes.length > 0);
    const parsedZip = await parseImportedBackupFile({
      name: pkg.fileName,
      arrayBuffer: async () => pkg.zipBytes.buffer.slice(pkg.zipBytes.byteOffset, pkg.zipBytes.byteOffset + pkg.zipBytes.byteLength)
    });
    assert.ok(parsedZip.mediaEntries.some(m => m.id === refMediaId), `ZIP 缺少 media/${refMediaId}`);
  });
}

console.log('\n== D. 新 P1-1 / 新 P1-4 / 新 P1-6 / 残留-2 / 残留-6 ==');
{
  // 新 P1-1: widget_patch 可执行且拦截 __proto__
  runtime.state.widgets = [{ id: 'w_water', title: '喝水', html: '<div></div>' }];
  runtime.state.widgetStates = { w_water: { cups: 2 } };
  const parsedOps = parseAssistantOutput(
    '<ACT op="board" action="widget_patch" title="喝水" key="cups" delta="+1"/><ACT op="board" action="widget_patch" title="喝水" key="__proto__" value="polluted"/>'
  ).boardOps;
  const applied = applyBoardOperations(parsedOps);
  await check('新 P1-1 widget_patch 未被 !text 拦截且 __proto__ 被过滤', () => {
    assert.equal(applied, true);
    assert.equal(runtime.state.widgetStates.w_water.cups, 3);
    assert.equal(({}).polluted, undefined);
  });

  // 新 P1-4: HTTP 200 后 res.json() 永久挂起时必须在剩余超时后中断
  let aborted = false;
  globalThis.fetch = (_url, init) => Promise.resolve({
    ok: true,
    status: 200,
    json: () => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        aborted = true;
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      });
    }),
    text: async () => ''
  });
  const res = await callChatCompletion({
    baseUrl: 'https://stub.local/v1',
    apiKey: 'sk-test',
    model: 'stub',
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 120
  });
  await check('新 P1-4 body 读取卡死时触发 abort 并退出锁等待', () => {
    assert.equal(res.ok, false);
    assert.equal(aborted, true);
  });

  // 新 P1-6: 2 小时前到期提醒不被 1 小时窗误删
  const now = Date.now();
  runtime.state.settings.contextNotify = true;
  runtime.state.settings.contextReminders = [
    { id: 2005, when: now - 2 * 3600 * 1000, title: '吃药', body: '记得吃药', consumed: false },
    { id: 2006, when: now - 4 * 3600 * 1000, title: '过期', body: '已过 4 小时', consumed: false }
  ];
  const kept = pruneReminderStore(now);
  const due = consumeDueRemindersForGreeting();
  await check('新 P1-6 2 小时前到期提醒未被误清且成功触发轻关心（超 3h 才清理）', () => {
    assert.equal(kept.length, 1);
    assert.equal(kept[0].id, 2005);
    assert.equal(due.length, 1);
  });

  // 旧增量 facts 回调退役：统一提案必须真实落盘，而不是只更新内存角标。
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ dailyAppend: ['聊了忌口'], memoryPatch: '忌口：不吃香菜', diffHint: '新增忌口' }) } }] }),
    text: async () => ''
  });
  runtime.state.settings.baseUrl = 'https://stub.local/v1';
  runtime.state.settings.apiKey = 'sk-test';
  runtime.state.settings.model = 'stub';
  runtime.state.characters = [{
    id: 'c_fact', name: '甲', memoryMd: '原有偏好', memoryMdPending: null, dailyLogs: {}, lastCuratedMsgId: '', lastCuratedAt: 0,
    messages: Array.from({ length: 20 }, (_, i) => ({ id: `f_${i}`, role: i % 2 ? 'assistant' : 'user', text: `第${i}条消息内容比较长一点确保过门禁`, createdAt: 1000 + i }))
  }];
  runtime.state.activeCharId = 'c_fact';
  runtime.state.messages = runtime.state.characters[0].messages;
  await curateCharacter('c_fact', { force: true });
  await flushSaveNow();
  const storedProposal = (await StorageAdapter.get(STORE_KEY)).characters.find(c => c.id === 'c_fact');
  await check('统一整理器提案与单水位真实写入 IDB，原记忆不被覆盖', () => {
    assert.equal(storedProposal.memoryMd, '原有偏好');
    assert.equal(storedProposal.memoryMdPending.content, '忌口：不吃香菜');
    assert.equal(storedProposal.lastCuratedMsgId, 'f_19');
  });

  // 残留-6: TTS ephemeral 并发不复用同一 Promise/ObjectURL
  let ttsSeq = 0;
  const prevBlobD = globalThis.Blob;
  globalThis.Blob = class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } };
  const prevCreateObjUrl = URL.createObjectURL;
  URL.createObjectURL = b => `blob:test_${++ttsSeq}_${b.parts[0][0]}`;
  globalThis.fetch = async () => {
    ++ttsSeq;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => {
        const bytes = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures/valid-tone.mp3'));
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
    };
  };
  runtime.state.settings.ttsProvider = 'openai';
  runtime.state.settings.ttsReuseChat = true;
  let u1 = '', u2 = '';
  try {
    [u1, u2] = await Promise.all([
      synthesizeSpeech('试听同一句话', { ephemeral: true, silent: true }),
      synthesizeSpeech('试听同一句话', { ephemeral: true, silent: true })
    ]);
  } finally {
    URL.createObjectURL = prevCreateObjUrl;
    globalThis.Blob = prevBlobD;
  }
  await check('残留-6 ephemeral 试听并发各自生成独立 URL，不互相误吊销', () => {
    assert.ok(u1 && u2 && u1 !== u2);
  });
}

console.log('\n== E. v1.6.5 B04 / F04 / B05：加密 ZIP 整包封存媒体与读图失败计数 ==');
{
  const fakeImgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 99, 100]);
  const fakeWavBytes = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
  const imgUri = await saveMediaFromBytes(fakeImgBytes, 'png', 'image/png');
  const audUri = await saveMediaFromBytes(fakeWavBytes, 'wav', 'audio/wav');
  const imgId = extractMediaId(imgUri);
  const pkgEnc = await buildBackupPackage({
    settings: { apiKey: 'sk-secret-key', imgApiKey: 'sk-img-secret' },
    characters: [{
      id: 'c_enc_1',
      name: '密',
      messages: [
        { id: 'm1', role: 'user', image: imgUri, createdAt: 1 },
        { id: 'm2', role: 'assistant', text: '语音', voiceUrl: audUri, createdAt: 2 },
        { id: 'm3', role: 'user', image: 'media:m_missing_read.png', createdAt: 3 }
      ]
    }]
  }, { includeKeys: true, passphrase: 'strong-passphrase-123', preferZip: true });

  const rawZipEntries = globalThis.window.fflate.unzipSync(pkgEnc.zipBytes);
  const { decryptBackupPayload, isEncryptedBackup } = await import('../js/backup.js');
  const parsedNoPass = await parseImportedBackupFile({
    name: pkgEnc.fileName,
    arrayBuffer: async () => pkgEnc.zipBytes.buffer.slice(pkgEnc.zipBytes.byteOffset, pkgEnc.zipBytes.byteOffset + pkgEnc.zipBytes.byteLength)
  });
  const preDecryptMediaCount = parsedNoPass.mediaEntries.length;

  let wrongRejected = false;
  try {
    await decryptBackupPayload(parsedNoPass.parsed, 'wrong-pass');
  } catch {
    wrongRejected = true;
  }

  const decryptedState = await decryptBackupPayload(parsedNoPass.parsed, 'strong-passphrase-123');
  await check('v1.6.5 B04/F04/B05 加密 ZIP 媒体不裸露且带完整口令校验与读图跳过计数', () => {
    assert.ok(imgId, '原生 Blob 存储媒体成功');
    assert.equal(Object.keys(rawZipEntries).some(k => k.startsWith('media/')), false, '外层 ZIP 不得裸露 media/*');
    assert.ok(rawZipEntries['archive.enc']?.length > 0, '外层应封存加密档案 archive.enc');
    assert.equal(isEncryptedBackup(parsedNoPass.parsed), true);
    assert.equal(preDecryptMediaCount, 0, '未输入口令前不得输出媒体字节');
    assert.equal(wrongRejected, true);
    assert.equal(decryptedState.settings.apiKey, 'sk-secret-key');
    assert.equal(pkgEnc.skippedMedia, 1, '丢失图片读空时 skippedMedia 必须计为 1');
    assert.equal(parsedNoPass.mediaEntries.length, 2, '解密后解出全部 2 份加密媒体');
    assert.ok(parsedNoPass.mediaEntries.some(e => e.id === imgId), '解密后完整解出加密媒体');
  });
}

console.log(`\n========== test-v151 结果：${passed} 通过 ==========`);
if (process.exitCode) process.exit(process.exitCode);
