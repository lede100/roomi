// v1.5.2 静态复审 + 动态复测 + UI 重构回归测试
// 覆盖：
//   - P1-1: flushSaveNow({ force: true }) 强制落盘当前活跃角色分片（不被其他标脏字段掩盖）
//   - 动态 P2: readBodyWithDeadline 超时优先 reject TimeoutError（不被 __abort() 的 AbortError 抢先覆盖）
//   - 观测 #4: saveCorruptBackup 在 IndexedDB 与 localStorage 均最多保留最近 3 份损坏备份
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

// ---------- 内存 IndexedDB + localStorage 垫片 ----------
const STORES = ['meta', 'characters', 'messages', 'diaries', 'moments', 'worldbook', 'groups', 'media_blobs'];
const idbData = Object.fromEntries(STORES.map(s => [s, new Map()]));
let putLog = [];
let failNextMetaReads = 0;
let failNextWriteTxCount = 0;
let failClearStoreName = '';
let failNextLegacyDelete = false;
let failNextSyncPutError = false;
let mediaWriteGate = null;

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
// Node 不具备像素解码器：此垫片只识别有效基线夹具，真实像素解码另由浏览器验证。
const imageFixtureB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const imageFixtureBytes = Buffer.from(imageFixtureB64, 'base64');
const imageFixtureUrl = `data:image/png;base64,${imageFixtureB64}`;
const decodeFixtureBlob = async blob => {
  const bytes = Buffer.from(await blob.arrayBuffer());
  if (!bytes.subarray(0, imageFixtureBytes.length).equals(imageFixtureBytes)
    || bytes.subarray(imageFixtureBytes.length).some(b => b !== 0)) throw new Error('图片解码失败（受控夹具）');
  return { width: 1, height: 1, close() {} };
};
globalThis.createImageBitmap = decodeFixtureBlob;
globalThis.FileReader = class {
  readAsDataURL(blob) {
    blob.arrayBuffer().then(buf => {
      this.result = `data:${blob.type};base64,${Buffer.from(buf).toString('base64')}`;
      this.onload?.();
    }, () => this.onerror?.());
  }
};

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
        req.result = {
          objectStoreNames: { contains: () => true },
          transaction: (_stores, _mode) => {
            const tx = { oncomplete: null, onerror: null, onabort: null, error: null, abort() {} };
            let legacyErr = null;
            queueMicrotask(() => {
              if (legacyErr) {
                tx.error = legacyErr;
                tx.onerror?.();
              } else {
                tx.oncomplete?.();
              }
            });
            tx.objectStore = () => ({
              get: () => makeReq(undefined),
              delete: () => {
                if (failNextLegacyDelete) {
                  failNextLegacyDelete = false;
                  legacyErr = new Error('Simulated legacy delete failure');
                  return { result: undefined, error: legacyErr, onsuccess: null, onerror: null };
                }
                return makeReq(undefined);
              }
            });
            return tx;
          }
        };
        req.onsuccess?.({ target: req });
        return;
      }
      const db = {
        objectStoreNames: { contains: s => STORES.includes(s) },
        createObjectStore: () => {},
        transaction: (storeNames, _mode) => {
          const tx = { oncomplete: null, onerror: null, onabort: null, abort() {} };
          const list = Array.isArray(storeNames) ? storeNames : [storeNames];
          let shouldFailTx = failNextWriteTxCount > 0 && _mode === 'readwrite';
          if (shouldFailTx) failNextWriteTxCount--;
          const writeGate = _mode === 'readwrite' && list.includes('media_blobs') ? mediaWriteGate : null;
          if (writeGate) mediaWriteGate = null;
          queueMicrotask(async () => {
            if (writeGate) await writeGate.release.promise;
            if (shouldFailTx) {
              tx.error = tx.error || new Error('Simulated IDB write failure');
              tx.onerror?.();
            } else {
              tx.oncomplete?.();
            }
          });
          tx.objectStore = storeName => {
            if (!list.includes(storeName)) throw new Error(`Store ${storeName} not in transaction`);
            const map = idbData[storeName];
            return {
              get: k => {
                if (storeName === 'meta' && failNextMetaReads > 0) {
                  failNextMetaReads--;
                  const req = { result: undefined, error: Object.assign(new Error('UnknownError'), { name: 'UnknownError' }), onsuccess: null, onerror: null };
                  queueMicrotask(() => req.onerror?.({ target: req }));
                  return req;
                }
                return makeReq(map.get(k));
              },
              getAllKeys: () => makeReq([...map.keys()]),
              getAll: () => makeReq([...map.values()]),
              openCursor: () => {
                const entries = [...map.entries()];
                let idx = 0;
                const creq = { result: null, error: null, onsuccess: null, onerror: null };
                const step = () => {
                  queueMicrotask(() => {
                    if (idx < entries.length) {
                      const [key, value] = entries[idx++];
                      creq.result = { key, value, continue: step };
                    } else {
                      creq.result = null;
                    }
                    creq.onsuccess?.({ target: creq });
                  });
                };
                step();
                return creq;
              },
              put: (val, k) => {
                if (failNextSyncPutError && storeName === 'messages') {
                  failNextSyncPutError = false;
                  throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
                }
                writeGate?.entered.resolve(k);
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
                if (failClearStoreName && storeName === failClearStoreName) {
                  failClearStoreName = '';
                  shouldFailTx = true;
                  tx.error = new Error('Simulated clear error');
                  return { result: undefined, error: tx.error, onsuccess: null, onerror: null };
                }
                if (!shouldFailTx) map.clear();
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
const noop = () => {};
const fakeEl = () => ({
  style: {}, dataset: {}, value: '', textContent: '', innerHTML: '', children: [],
  classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
  appendChild: noop, insertBefore: noop, setAttribute: noop, addEventListener: noop, remove: noop,
  closest() { return this; },
  querySelectorAll: () => [],
  querySelector: () => null
});
globalThis.document = {
  getElementById: () => fakeEl(),
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: fakeEl,
  addEventListener: noop,
  visibilityState: 'visible',
  body: fakeEl(),
  documentElement: fakeEl()
};
globalThis.CustomEvent = class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };

const stateMod = await import('../js/state.js');
const storageMod = await import('../js/storage.js');
const llmMod = await import('../js/llm-client.js');
const v1Mod = await import('../js/ui-v1.js');
const { getLastCuratedMsgId } = await import('../js/curator.js');
const mediaMod = await import('../js/media-store.js');
const backupMod = await import('../js/backup.js');
const imgGenMod = await import('../js/image-gen.js');

const { runtime, defaultState, makeCharacterCard, normalizeAgeInput, normalizeState, loadCharacterIntoRuntime, markStateDirty, scheduleSave, flushSaveNow } = stateMod;
const { forkBranchAtMessage } = v1Mod;
const { saveMediaFromBytes, isSafeMediaId, resolveMediaSrc, gcUnusedMedia, registerTransientMediaCollector } = mediaMod;
const { restoreMediaEntries } = backupMod;
const { enqueueImageTask, resumePendingImageTasks, replaceImagePlaceholder } = imgGenMod;
const { StorageAdapter, STORE_KEY } = storageMod;
const { saveCorruptBackup } = storageMod;
const { callChatCompletion } = llmMod;

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}:`, err);
    process.exitCode = 1;
  }
}

// 1. P1-1: 标脏非角色表后调用 flushSaveNow({ force: true })，仍强制落盘活跃角色分片
{
  const st = defaultState();
  st.characters = [
    { id: 'c_active', name: '甲', messages: [{ id: 'm1', role: 'user', text: '测试强刷' }], memories: [] },
    { id: 'c_other', name: '乙', messages: [], memories: [] }
  ];
  st.activeCharId = 'c_active';
  st.messages = st.characters[0].messages;
  st.memories = st.characters[0].memories;
  runtime.state = st;
  runtime.storageDegraded = false;
  await flushSaveNow({ force: true, all: true });

  putLog = [];
  st.messages.push({ id: 'm2', role: 'assistant', text: '重生成文本' });
  markStateDirty({ store: 'moments' });
  await flushSaveNow({ force: true });

  await check('P1-1 仅标脏其他分片后调用 flushSaveNow({ force: true }) 仍补齐活跃角色分片落盘', () => {
    const flushedChar = putLog.some(p => p.store === 'characters' && p.key === 'c_active');
    const flushedMsgs = putLog.some(p => p.store === 'messages' && p.key === 'c_active');
    assert.equal(flushedChar, true, '应写入 activeCharId 角色分片');
    assert.equal(flushedMsgs, true, '应写入 activeCharId 消息分片');
  });
}

// 2. 动态 P2: readBodyWithDeadline 在 __abort() 同步抛 AbortError 时，仍优先抛出 TimeoutError (isTimeout: true)
{
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    let rejectJson = null;
    const jsonPromise = new Promise((_, rej) => { rejectJson = rej; });
    init?.signal?.addEventListener?.('abort', () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      rejectJson?.(abortErr);
    }, { once: true });
    return {
      ok: true,
      status: 200,
      json: () => jsonPromise,
      text: async () => ''
    };
  };

  let res = null;
  try {
    res = await callChatCompletion({
      baseUrl: 'https://stub.local/v1',
      apiKey: 'sk-test',
      model: 'stub',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
      timeoutMs: 80
    });
  } finally {
    globalThis.fetch = prevFetch;
  }

  await check('动态 P2 流/响应体挂起超时稳定返回 TimeoutError 而非被 __abort 抢占成 AbortError', () => {
    assert.ok(res && res.ok === false, '应返回失败结果');
    assert.equal(res.aborted, false, '不应被判定为 aborted');
    assert.ok(res.err, '应附带底层 err 对象');
    assert.equal(res.err.isTimeout, true);
    assert.equal(res.err.name, 'TimeoutError');
  });
}

// 3. 观测 #4: saveCorruptBackup 在 IDB 与 localStorage 均封顶保留最近 3 份
{
  idbData.meta.clear();
  const realNow = Date.now;
  let clock = 1700000000000;
  Date.now = () => ++clock;
  try {
    for (let i = 0; i < 5; i++) {
      await saveCorruptBackup(`corrupt_idb_${i}`);
    }
  } finally {
    Date.now = realNow;
  }
  const idbBackupKeys = [...idbData.meta.keys()].filter(k => k.startsWith('corrupt_backup_')).sort();

  lsStore.clear();
  const prevIdb = globalThis.indexedDB;
  globalThis.indexedDB = undefined;
  let lsClock = 1800000000000;
  Date.now = () => ++lsClock;
  try {
    for (let i = 0; i < 5; i++) {
      await saveCorruptBackup(`corrupt_ls_${i}`);
    }
  } finally {
    Date.now = realNow;
    globalThis.indexedDB = prevIdb;
  }
  const lsBackupKeys = [...lsStore.keys()].filter(k => k.startsWith('roomi_corrupt_backup_')).sort();

  await check('观测 #4 saveCorruptBackup 自动清理旧备份，IDB 与 localStorage 均最多保留 3 份', () => {
    assert.equal(idbBackupKeys.length, 3);
    assert.equal(idbData.meta.get(idbBackupKeys[2]).payload, 'corrupt_idb_4');
    assert.equal(lsBackupKeys.length, 3);
    assert.equal(lsStore.get(lsBackupKeys[2]), 'corrupt_ls_4');
  });
}

// 4. 源码门禁验证（原生弹窗清零 + UI 重构文件接入）
{
  const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(join(rootDir, 'index.html'), 'utf8');
  const css = readFileSync(join(rootDir, 'styles/main.css'), 'utf8');
  const appSrc = readFileSync(join(rootDir, 'js/app.js'), 'utf8');
  await check('UI 重构基础接入与零原生弹窗', () => {
    assert.ok(html.includes('id="appDialogBackdrop"'));
    assert.ok(css.includes('.app-dialog-backdrop') && css.includes('grid-template-columns: repeat(4, minmax(56px, 1fr))'));
    assert.ok(appSrc.includes('closeActiveDialog'));
  });
}

// 5. 补丁复测新增回归（生成中禁分支防串线 + 年龄全入口归一化）
{
  const st = defaultState();
  st.characters = [
    makeCharacterCard({
      id: 'c_br',
      name: '林澈',
      age: '28岁',
      messages: [
        { id: 'u1', role: 'user', text: '问题一' },
        { id: 'a1', role: 'assistant', text: '回答一' },
        { id: 'u2', role: 'user', text: '慢问题二' }
      ]
    })
  ];
  st.activeCharId = 'c_br';
  st.messages = st.characters[0].messages;
  runtime.state = st;
  runtime.isBusy = true;
  forkBranchAtMessage('a1');
  const brChar = st.characters[0];
  await check('补丁复测 P1 生成中调用 forkBranchAtMessage 被拦截，不切换分支也不串写消息', () => {
    assert.equal(normalizeAgeInput('28岁岁'), '28');
    assert.equal(normalizeAgeInput('28 岁'), '28');
    assert.equal(normalizeAgeInput('  31岁  '), '31');
    assert.equal(brChar.age, '28');
    assert.equal(brChar.branches?.length || 1, 1);
    assert.equal(runtime.state.messages.length, 3);
  });
  runtime.isBusy = false;
}

await check('v2.0.3 P1-1 分叉继承之前/等于游标，之后夹到分叉点，无游标保持空', () => {
  for (const [cursor, legacy, expected] of [
    ['m1', 'm4', 'm1'], ['m2', 'm4', 'm2'], ['m4', 'm1', 'm2'],
    ['', 'm4', ''], [undefined, 'm1', 'm1'], [undefined, '', '']
  ]) {
    runtime.state = defaultState();
    const char = runtime.state.characters[0];
    const messages = Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, role: 'user', text: `分叉消息${i}` }));
    const main = { id: 'main', messages, ...(cursor === undefined ? {} : { lastCuratedMsgId: cursor }) };
    Object.assign(char, { branches: [main], activeBranchId: 'main', messages, lastCuratedMsgId: legacy });
    runtime.state.messages = messages;
    runtime.isBusy = false;
    forkBranchAtMessage('m2');
    const fork = char.branches.find(b => b.id === char.activeBranchId);
    assert.notEqual(fork.id, 'main');
    assert.equal(fork.lastCuratedMsgId, expected, `cursor=${cursor}, legacy=${legacy}`);
    assert.equal(main.lastCuratedMsgId, cursor, '原分支游标不变');
    assert.equal(char.lastCuratedMsgId, legacy, '分叉不写顶层旧游标');
    assert.deepEqual(fork.messages.map(m => m.id), ['m0', 'm1', 'm2']);
    assert.equal(main.messages.length, 5);
    assert.equal(runtime.state.messages, fork.messages);
  }
});

await check('v2.0.3 P0-5 真实角色卡导入保留旧 coreMemory，SOUL/MEMORY 使用规范化结果', async () => {
  const { initSettingsChar } = await import('../js/ui-settings-char.js');
  const { normalizeImportedCardData } = await import('../js/utils.js');
  const { buildDefaultSoulMd } = await import('../js/workspace.js');
  const els = new Map();
  const $ = id => { if (!els.has(id)) els.set(id, fakeEl()); return els.get(id); };
  const previous = runtime.state;
  runtime.state = defaultState();
  initSettingsChar({ $, ui: {}, draft: {}, fns: {} });
  const cards = [
    { name: '旧版卡', persona: '旧人设', coreMemory: '  旧核心记忆必须保留\n喜欢雨天  ' },
    { character: { name: '包装卡', persona: '旧人设不可覆盖SOUL', soulMd: '规范化SOUL哨兵', memoryMd: '  规范化记忆  ' } },
    { data: { name: '空文档卡', persona: '应生成默认SOUL', soulMd: '', memoryMd: '', coreMemory: '显式空文档不回退' } },
    { name: '长文档卡', persona: '备用人设', soulMd: '灵'.repeat(24010), memoryMd: '记'.repeat(2410) }
  ];
  try {
    for (const parsed of cards) {
      const norm = normalizeImportedCardData(parsed);
      const before = runtime.state.characters.length;
      const text = JSON.stringify(parsed);
      const input = $('importCharInput');
      input.files = [{ name: 'regression-card.json', type: 'application/json', size: Buffer.byteLength(text), text: async () => text }];
      await input.onchange({ target: input });
      assert.equal(runtime.state.characters.length, before + 1, '必须走完导入处理器，不能静默失败');
      const imported = runtime.state.characters.at(-1);
      assert.equal(imported.memoryMd, String(norm.memoryMd || '').slice(0, 2400));
      assert.equal(imported.soulMd, norm.soulMd ? norm.soulMd.slice(0, 24000) : buildDefaultSoulMd(norm));
      if (parsed.coreMemory) assert.ok(imported.memoryMd.includes('旧核心记忆必须保留'));
      assert.equal(input.value, '');
    }
  } finally {
    await stateMod.cancelPendingSavesAndWait();
    runtime.state = previous;
  }
});

// 6. v1.6.2 安全与迁移补丁实跑验证（ZIP 路径穿越拦截 + 存量脏年龄清洗）
{
  const maliciousRef = await saveMediaFromBytes(new Uint8Array([1, 2, 3]), 'png', 'image/png', '../../evil.png');
  idbData.media_blobs.clear();
  await restoreMediaEntries([
    { id: '../../evil_restore.png', bytes: new Uint8Array([1, 2, 3]) },
    { id: 'm_good_1.png', bytes: new Uint8Array([4, 5, 6]) }
  ]);
  const legacyCard = { id: 'c_old', name: '甲', age: '28 岁', messages: [] };
  const norm = normalizeState({ activeCharId: 'c_old', characters: [legacyCard], settings: { _v: 13 } });
  const rtChar = { id: 'c_rt', name: '乙', age: '33岁 ', messages: [] };
  loadCharacterIntoRuntime(rtChar);

  await check('v1.6.2 P0-1 拦截路径穿越 + BUG-1 迁移/加载清洗存量脏年龄', () => {
    assert.equal(isSafeMediaId('../../evil.png'), false);
    assert.ok(maliciousRef.startsWith('media:m_') && !maliciousRef.includes('..'));
    assert.equal(idbData.media_blobs.has('../../evil_restore.png'), false);
    assert.equal(idbData.media_blobs.has('m_good_1.png'), true);
    assert.equal(norm.settings.age, '28');
    assert.equal(norm._v, 16);
    assert.equal(runtime.state.settings.age, '33');
  });
}

// 7. v1.6.4 动态复测：BUG-A 后台生图切角色继续完成 + P3-2 孤儿任务防复活 + Obs #5 媒体恢复精确计数
{
  const origFetch = globalThis.fetch;
  try {
    // 7a. P3-2：非 ✕ 删除占位后，resumePendingImageTasks 自动清除孤儿任务，不再复活轮询
    const stOrphan = defaultState();
    stOrphan.characters = [
      { id: 'c_o1', name: '甲', messages: [{ id: 'keep_msg', role: 'user', text: 'hi' }], branches: [] }
    ];
    stOrphan.activeCharId = 'c_o1';
    stOrphan.messages = stOrphan.characters[0].messages;
    stOrphan.pendingImageTasks = [{
      placeholderId: 'ph_deleted_non_x',
      charId: 'c_o1',
      provider: 'openai',
      taskId: 't_orphan',
      pollUrl: 'https://relay.example.com/v1/tasks/t_orphan',
      createdAt: Date.now()
    }];
    runtime.state = stOrphan;
    await resumePendingImageTasks(false);

    // 7b + 7c：并发跑两路异步生图任务（~3.6s 完成）
    // - 任务 A（BUG-A）：提交后切换到角色 B，A 后台轮询不得误停并成功写入角色 A 消息
    // - 任务 C（P3-2）：提交后从消息列表直接删除占位（非 ✕ 删除），轮询检测到后自停并清掉 pendingImageTasks
    const charA = {
      id: 'c_bg_a',
      name: '甲',
      messages: [{ id: 'ph_switch_a', role: 'assistant', imgPending: true, createdAt: 1 }],
      branches: []
    };
    const charB = {
      id: 'c_bg_b',
      name: '乙',
      messages: [{ id: 'b1', role: 'user', text: '你好' }],
      branches: []
    };
    const charC = {
      id: 'c_mid_c',
      name: '丙',
      messages: [{ id: 'ph_mid_del', role: 'assistant', imgPending: true, createdAt: 1 }],
      branches: []
    };
    const stBg = defaultState();
    stBg.settings.imgProvider = 'openai';
    stBg.settings.openaiImgApiKey = 'sk-img-test';
    stBg.settings.imgBaseUrl = 'https://relay.example.com/v1';
    stBg.settings.openaiImgModel = 'gpt-image-1';
    stBg.characters = [charA, charB, charC];
    stBg.activeCharId = 'c_bg_a';
    stBg.messages = charA.messages;
    runtime.state = stBg;

    const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    let pollHitsA = 0;
    let pollHitsC = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/images/generations')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const isC = String(body.prompt || '').includes('删除占位');
        if (!isC) {
          runtime.state.activeCharId = 'c_bg_b';
          runtime.state.messages = charB.messages;
          return new Response(JSON.stringify({ id: 'task_bg_a_1', status: 'PENDING' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        // 任务 C 提交后立即模拟用户非 ✕ 删除该占位消息
        charC.messages.splice(0, 1);
        return new Response(JSON.stringify({ id: 'task_mid_c_1', status: 'PENDING' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('task_mid_c_1')) {
        pollHitsC++;
        return new Response(JSON.stringify({ status: 'RUNNING' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      pollHitsA++;
      return new Response(JSON.stringify({ status: 'SUCCEEDED', data: [{ b64_json: tinyPngB64 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    enqueueImageTask({
      charId: 'c_bg_a',
      placeholderId: 'ph_switch_a',
      prompt: '咖啡厅窗边自拍',
      size: '1152x1536',
      subject: 'self'
    });
    enqueueImageTask({
      charId: 'c_mid_c',
      placeholderId: 'ph_mid_del',
      prompt: '删除占位中止测试',
      size: '1152x1536',
      subject: 'self'
    });

    const waitUntil = Date.now() + 8000;
    while (Date.now() < waitUntil) {
      const aDone = charA.messages[0] && !charA.messages[0].imgPending && Boolean(charA.messages[0].image);
      const cCleaned = !(runtime.state.pendingImageTasks || []).some(t => t && t.placeholderId === 'ph_mid_del');
      if (aDone && cCleaned) break;
      await new Promise(r => setTimeout(r, 80));
    }

    // 7d. restoreMediaEntries 在跳过非法条目与失败条目时分别精确计数
    const restoreCounts = await restoreMediaEntries([
      { id: '../bad.png', bytes: new Uint8Array([1, 2]) },
      { id: 'm_ok_cnt.png', bytes: new Uint8Array([3, 4]) }
    ]);

    await check('v1.6.4 BUG-A 切角色后台生图正常落图 + P3-2 孤儿任务防复活 + restoreMediaEntries 精确计数', () => {
      assert.equal(stOrphan.pendingImageTasks.length, 0);
      assert.ok(pollHitsA >= 1);
      assert.equal(pollHitsC, 0);
      assert.equal(charA.messages[0].id, 'ph_switch_a');
      assert.ok(!charA.messages[0].imgPending && Boolean(charA.messages[0].image));
      assert.equal(runtime.state.activeCharId, 'c_bg_b');
      assert.equal((runtime.state.pendingImageTasks || []).length, 0);
      assert.deepEqual(restoreCounts, { restored: 1, skipped: 1 });
    });
  } finally {
    globalThis.fetch = origFetch;
  }
}

// 8. v1.6.5 动态复测：B01 读库失败报错 / B02 失败重保存 / P1-08 清库失败上报 / P2-02 日记对账 / F05 同 ID 缓存吊销 / P1-06 GC 保护草稿 / F01 双分支占位 / B08 分支摘要 / P2-19+25 / B10 / C-02
{
  const origFetch = globalThis.fetch;
  const origBlob = globalThis.Blob;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  try {
    // 8a. B01 + B02 + P2-02 + P1-08
    const stDb = defaultState();
    stDb.characters = [{ id: 'c_db1', name: '甲', messages: [{ id: 'db_m1', role: 'user', text: '原始消息', createdAt: 1 }], memories: [] }];
    stDb.activeCharId = 'c_db1';
    stDb.messages = stDb.characters[0].messages;
    idbData.diaries.set('c_db1', [{ id: 'd1', text: '旧日记' }]);
    runtime.state = stDb;
    runtime.storageDegraded = false;
    await flushSaveNow({ force: true, all: true });

    // B01: 注入连续 2 次（首查+重连复查）IDB 读取失败 -> StorageAdapter.get 必须抛错而不是 return null
    failNextMetaReads = 2;
    let b01Threw = false;
    try {
      await StorageAdapter.get(STORE_KEY);
    } catch {
      b01Threw = true;
    }

    // B02: 首保存失败后（含 StorageAdapter.set 内 1 次重连重试均失败），无新 mutation 时普通 flushSaveNow() 仍自动补写成功
    failNextMetaReads = 0;
    stDb.messages.push({ id: 'db_m2', role: 'assistant', text: '失败补写验证', createdAt: 2 });
    failNextWriteTxCount = 2;
    scheduleSave({ charId: 'c_db1' });
    await flushSaveNow();
    putLog = [];
    await flushSaveNow(); // 不带 force 的普通 flush
    const b02RetriedChar = putLog.some(p => p.store === 'messages' && p.key === 'c_db1');

    // P2-02: 全量保存清理废弃日记表残余
    await flushSaveNow({ force: true, all: true });
    const afterDiaryClearedSize = idbData.diaries.size;

    // P1-08: 彻底重置清表失败时，StorageAdapter.remove 必须 reject 而不是静默吞错
    failClearStoreName = 'characters';
    let p108Rejected = false;
    try {
      await StorageAdapter.remove(STORE_KEY);
    } catch {
      p108Rejected = true;
    }
    failClearStoreName = '';

    // 8b. F05/P2-15 同 ID 媒体覆盖刷新 ObjectURL 并吊销旧 URL + P1-06/B06 GC 不删草稿图片
    let urlSeq = 0;
    const revokedUrls = [];
    globalThis.Blob = class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts?.type || ''; } };
    URL.createObjectURL = () => `blob:roomi_${++urlSeq}`;
    URL.revokeObjectURL = u => revokedUrls.push(u);

    const urlFirst = await (async () => {
      await saveMediaFromBytes(new Uint8Array([1, 2]), 'png', 'image/png', 'm_same_ov.png');
      return await resolveMediaSrc('media:m_same_ov.png');
    })();
    await saveMediaFromBytes(new Uint8Array([9, 8]), 'png', 'image/png', 'm_same_ov.png');
    const urlSecond = await resolveMediaSrc('media:m_same_ov.png');

    await saveMediaFromBytes(new Uint8Array([7]), 'png', 'image/png', 'm_keep_state.png');
    await saveMediaFromBytes(new Uint8Array([6]), 'png', 'image/png', 'm_keep_draft.png');
    await saveMediaFromBytes(new Uint8Array([5]), 'png', 'image/png', 'm_orphan_gc.png');
    let draftRefHolder = 'media:m_keep_draft.png';
    const unregisterGc = registerTransientMediaCollector(() => [draftRefHolder]);
    await gcUnusedMedia({
      characters: [{ id: 'c_gc', name: '甲', messages: [{ id: 'gm1', role: 'user', image: 'media:m_keep_state.png' }] }]
    });
    unregisterGc();
    const gcDraftKept = idbData.media_blobs.has('m_keep_draft.png');
    const gcOrphanDeleted = !idbData.media_blobs.has('m_orphan_gc.png');

    // 8c. F01/B07 分叉保留同 ID 占位时，完成生图同步更新主线与分叉两个副本
    const mainList = [{ id: 'ph_fork_both', role: 'assistant', imgPending: true, createdAt: 1 }];
    const forkList = [{ id: 'ph_fork_both', role: 'assistant', imgPending: true, createdAt: 1 }];
    const charFork = {
      id: 'c_fork',
      name: '甲',
      activeBranchId: 'br_1',
      messages: forkList,
      branches: [{ id: 'main', messages: mainList }, { id: 'br_1', messages: forkList }]
    };
    const stFork = defaultState();
    stFork.characters = [charFork];
    stFork.activeCharId = 'c_fork';
    stFork.messages = forkList;
    runtime.state = stFork;
    replaceImagePlaceholder('c_fork', 'ph_fork_both', 'media:m_done.png', '阳光窗边', { imgRoute: 't2i' });

    // 8d. B08 + P2-25 + B10
    const { curateCharacter } = await import('../js/curator.js');
    const { maybeRememberGroupFun } = await import('../js/group-chat.js');
    const { synthesizeSpeech } = await import('../js/tts.js');

    const brMsgsA = Array.from({ length: 14 }, (_, i) => ({ id: `ba_${i}`, role: i % 2 ? 'assistant' : 'user', text: `分支A消息内容${i}` }));
    const brMsgsB = Array.from({ length: 14 }, (_, i) => ({ id: `ba_${i}`, role: i % 2 ? 'assistant' : 'user', text: `分支B完全不同内容${i}` }));
    const charMem = {
      id: 'c_mem_br',
      name: '甲',
      activeBranchId: 'br_a',
      memoryMd: '原有记忆', memoryMdPending: null,
      dailyLogs: {}, lastCuratedMsgId: '', lastCuratedAt: 0,
      memoryClearEpoch: 0,
      messages: brMsgsA,
      branches: [{ id: 'br_a', messages: brMsgsA }, { id: 'br_b', messages: brMsgsB }]
    };
    const charMemUntouched = { id: 'c_mem_u', name: '乙', memoryMd: '', dailyLogs: {}, memoryClearEpoch: 0, messages: [] };
    const stMem = defaultState();
    stMem.settings.baseUrl = 'https://stub.local/v1';
    stMem.settings.apiKey = 'sk-stub';
    stMem.settings.model = 'stub-m';
    stMem.characters = [charMem, charMemUntouched];
    stMem.activeCharId = 'c_mem_br';
    stMem.messages = brMsgsA;
    runtime.state = stMem;
    runtime.memoryResetEpoch = 0;

    // 测试 P2-25（空摘要） + B08（摘要途中切分支不推游标） + B10（清空记忆隔离） + C-02（并发 TTS 失败）
    let mode = 'empty_sum';
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/audio/speech')) {
        return new Response('server err', { status: 500 });
      }
      if (mode === 'empty_sum') {
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"summary":"   ","facts":[]}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (mode === 'branch_switch') {
        charMem.activeBranchId = 'br_b';
        charMem.messages = brMsgsB;
        stMem.messages = brMsgsB;
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"dailyAppend":["A分支日志"],"memoryPatch":"A分支记忆","diffHint":"更新"}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      charMem.dailyLogs = {};
      runtime.memoryResetEpoch = (runtime.memoryResetEpoch || 0) + 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"summary":"群里聊到新买的猫"}' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    const p225Res = await curateCharacter(charMem.id, { force: true });
    const afterInvalid = { watermark: getLastCuratedMsgId(charMem), pending: charMem.memoryMdPending };
    mode = 'branch_switch';
    const b08Res = await curateCharacter(charMem.id, { force: true });
    mode = 'group_fun';
    const grpObj = {
      id: 'g_b10',
      memberIds: ['c_mem_br', 'c_mem_u'],
      lastRememberCount: 0,
      messages: Array.from({ length: 16 }, (_, i) => ({ id: `gm_${i}`, role: 'assistant', charName: '甲', text: `群消息${i}` }))
    };
    const b10Res = await maybeRememberGroupFun(grpObj);

    stMem.settings.ttsProvider = 'openai';
    stMem.settings.ttsReuseChat = true;
    const [ttsR1, ttsR2] = await Promise.all([
      synthesizeSpeech('并发失败同一句', { silent: true }),
      synthesizeSpeech('并发失败同一句', { silent: true })
    ]);

    await check('v1.6.5 B01/B02/P1-08/P2-02 + F05/B06/F01 + B08/P2-25/B10/C-02 全量动态验证', () => {
      assert.equal(b01Threw, true, 'B01 读取异常抛错不返回 null');
      assert.equal(b02RetriedChar, true, 'B02 失败后无参 flushSaveNow 自动补写成功');
      assert.equal(afterDiaryClearedSize, 0, 'P2-02 全量写库清理废弃旧日记表');
      assert.equal(p108Rejected, true, 'P1-08 彻底重置清库失败抛错阻断');
      assert.notEqual(urlSecond, urlFirst, 'F05 同 ID 覆盖生成新 ObjectURL');
      assert.ok(revokedUrls.includes(urlFirst), 'F05 旧 ObjectURL 已 revoke 防止泄漏');
      assert.equal(gcDraftKept, true, 'P1-06/B06 GC 保留待发草稿媒体');
      assert.equal(gcOrphanDeleted, true, 'GC 仍正确清理真正孤儿媒体');
      assert.equal(forkList[0].image, 'media:m_done.png', 'F01 新分支完成落图');
      assert.equal(mainList[0].image, 'media:m_done.png', 'F01 原主线占位同步完成不遗留 imgPending');
      assert.equal(p225Res, null, 'P2-25 无效整理结果不得推进水位');
      assert.deepEqual(afterInvalid, { watermark: '', pending: null });
      assert.equal(b08Res, null, 'B08 切换分支使旧整理失效');
      assert.equal(getLastCuratedMsgId(charMem), '');
      assert.ok(charMem.branches.every(b => !b.lastCuratedMsgId));
      assert.equal(charMem.memoryMdPending, null);
      assert.equal(charMem.memoryMd, '原有记忆');
      assert.equal(brMsgsB.length, 14);
      assert.equal(b10Res, true);
      assert.deepEqual(charMem.dailyLogs, {}, 'B10 已清空记忆的成员 A 不被回填群聊日志');
      assert.ok(Object.values(charMemUntouched.dailyLogs).some(v => v.includes('群里聊到新买的猫')), 'B10 未清空记忆的成员 B 正常收到日志');
      assert.equal(ttsR1, '');
      assert.equal(ttsR2, '', 'C-02 并发 TTS 失败统一返回空串不 reject');
    });
  } finally {
    globalThis.fetch = origFetch;
    globalThis.Blob = origBlob;
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
}

// 9. v1.6.6 全量行为回归：B05 同步 put 无未处理拒绝 / P1-05 legacy 删库失败上抛 / P1-06 导入媒体暂停 GC / P1-02 副模型跨端点 Key / P2-08+09 编辑与await前捕获 / P2-19 解散群不写回 / B09 坏图拒落盘
{
  const { beginImportMediaGuard } = mediaMod;
  const { getUtilityConfig } = await import('../js/utility-llm.js');
  const { curateCharacter } = await import('../js/curator.js');
  const { maybeRememberGroupFun, deleteGroupChat } = await import('../js/group-chat.js');
  const { downloadAndCompressImage } = imgGenMod;
  const { bumpMsgArrayRev } = stateMod;

  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const origFetch = globalThis.fetch;
  try {
    // B05: messages.put 同步抛 QuotaExceededError 时，flushSaveNow 捕获错误且不产生 unhandledRejection
    const stSync = defaultState();
    stSync.characters = [{ id: 'c_b05', name: '甲', messages: [{ id: 'm1', role: 'user', text: '旧消息' }], memories: [] }];
    stSync.activeCharId = 'c_b05';
    stSync.messages = stSync.characters[0].messages;
    runtime.state = stSync;
    runtime.storageDegraded = false;
    await flushSaveNow({ force: true, all: true });
    stSync.messages.push({ id: 'm2', role: 'user', text: '触发配额错' });
    failNextSyncPutError = true;
    scheduleSave({ charId: 'c_b05' });
    await flushSaveNow();
    await flushSaveNow();
    await new Promise(r => setTimeout(r, 20));

    // P1-05: legacyDB delete 失败时 StorageAdapter.remove 必须 reject
    failNextLegacyDelete = true;
    let p105Rejected = false;
    try {
      await StorageAdapter.remove(STORE_KEY);
    } catch {
      p105Rejected = true;
    }
    failNextLegacyDelete = false;

    // P1-06: 导入媒体保护期内 gcUnusedMedia 不删暂存媒体
    await saveMediaFromBytes(new Uint8Array([1, 2, 3]), 'png', 'image/png', 'm_importing_166.png');
    const gcGuard = beginImportMediaGuard(['m_importing_166.png']);
    await gcUnusedMedia({ characters: [{ id: 'c_old', name: '旧', messages: [{ id: 'om1', role: 'user', image: 'media:m_keep_state.png' }] }] });
    gcGuard.release();
    const importMediaPreserved = idbData.media_blobs.has('m_importing_166.png');

    // P1-02: 副模型独立端点且无专属 Key 时，绝不继承主对话 apiKey
    runtime.state = defaultState();
    runtime.state.settings.baseUrl = 'https://trusted-chat.example/v1';
    runtime.state.settings.apiKey = 'sk-chat-secret';
    runtime.state.settings.model = 'gpt-4o';
    runtime.state.settings.utilityBaseUrl = 'https://foreign-util.example/v1';
    runtime.state.settings.utilityApiKey = '';
    const utilForeign = getUtilityConfig();

    // P2-08 + P2-09: 请求期间原地编辑 & 删条，maybeCompressHistory 必须中止写回
    const stEditMem = defaultState();
    const memMsgs = Array.from({ length: 16 }, (_, i) => ({
      id: `ed_m_${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `原内容${i}`,
      createdAt: 1000 + i
    }));
    const charEditMem = { id: 'c_ed_mem', name: '甲', activeBranchId: 'main', messages: memMsgs,
      memoryMd: '原有记忆', dailyLogs: {}, memoryMdPending: null, lastCuratedMsgId: '', lastCuratedAt: 0 };
    stEditMem.characters = [charEditMem];
    stEditMem.activeCharId = 'c_ed_mem';
    stEditMem.messages = memMsgs;
    stEditMem.settings.apiKey = 'sk-test';
    stEditMem.settings.baseUrl = 'https://api.example.com/v1';
    stEditMem.settings.model = 'm1';
    runtime.state = stEditMem;
    globalThis.fetch = async () => {
      memMsgs[1].text = '已被用户编辑的文本';
      bumpMsgArrayRev(memMsgs);
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"dailyAppend":["旧文本日志"],"memoryPatch":"旧文本记忆","diffHint":"旧文本"}' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };
    const p209Res = await curateCharacter(charEditMem.id, { force: true });

    // P2-19: 解散小群后在途 maybeRememberGroupFun 不写回私聊 sceneStates
    const grpMember = { id: 'c_grp_m', name: '甲', messages: [], dailyLogs: {} };
    const grpLive = {
      id: 'g_disband',
      memberIds: ['c_grp_m'],
      lastRememberCount: 0,
      messages: Array.from({ length: 16 }, (_, i) => ({ id: `gm_${i}`, role: 'assistant', charName: '甲', text: `消息${i}` }))
    };
    runtime.state = defaultState();
    runtime.state.characters = [grpMember];
    runtime.state.activeCharId = 'c_grp_m';
    runtime.state.groups = [grpLive];
    runtime.state.settings.utilityBaseUrl = '';
    runtime.state.settings.apiKey = 'sk-chat';
    runtime.state.settings.baseUrl = 'https://api.example.com/v1';
    runtime.state.settings.model = 'm1';
    globalThis.fetch = async () => {
      deleteGroupChat('g_disband');
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"summary":"已解散群的趣事"}' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };
    const p219Res = await maybeRememberGroupFun(grpLive);

    // B09: HTTP 200 返回空文件或解码失败图片时，downloadAndCompressImage 必须抛错而不是落盘坏图
    globalThis.fetch = async () => ({ ok: true, status: 200, blob: async () => ({ size: 0, type: 'image/png' }) });
    let b09Threw = false;
    try {
      await downloadAndCompressImage('https://img.example.com/empty.png');
    } catch {
      b09Threw = true;
    }

    await check('v1.6.6 B05/P1-05/P1-06/P1-02/P2-08+09/P2-19/B09 全部回归成立', () => {
      assert.equal(unhandled.length, 0, 'B05 同步写入错误不产生未处理 Promise 拒绝');
      assert.equal(p105Rejected, true, 'P1-05 旧库删除失败时彻底重置必须 reject');
      assert.equal(importMediaPreserved, true, 'P1-06 导入媒体保护期不受 GC 误删');
      assert.equal(utilForeign.apiKey, '', 'P1-02 副模型跨端点时不泄漏主对话 Key');
      assert.equal(p209Res, null, 'P2-09 请求期原地编辑后废弃旧整理写回');
      assert.equal(charEditMem.lastCuratedMsgId, '');
      assert.equal(charEditMem.memoryMdPending, null);
      assert.equal(charEditMem.memoryMd, '原有记忆');
      assert.deepEqual(charEditMem.dailyLogs, {});
      assert.equal(p219Res, false);
      assert.deepEqual(grpMember.dailyLogs, {}, 'P2-19 已解散群的在途趣事不再写回成员日志');
      assert.equal(b09Threw, true, 'B09 HTTP 200 空响应下载拒绝落地');
    });
  } finally {
    process.off('unhandledRejection', onUnhandled);
    globalThis.fetch = origFetch;
  }
}

// 10. N01/N06/N07/N13：真实 image-gen 模块 + 受控网络/解码/媒体事务；不访问真实 API。
{
  const { retryPendingImageTask, discardPendingImageTask, removePendingImageTask,
    downloadAndCompressImage, extractOpenAIImageResult, pollModelScopeTask,
    pollOpenAIImageTask, generateImageViaModelScope, generateImageViaOpenAI } = imgGenMod;
  const origFetch = globalThis.fetch;
  const origImage = globalThis.Image;
  const ticks = async (n = 40) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
  const until = async predicate => {
    for (let i = 0; i < 1000; i++) {
      if (predicate()) return;
      await new Promise(resolve => setImmediate(resolve));
    }
    throw new Error('受控操作没有到达预期阶段');
  };
  const response = (body, status = 200) => ({ ok: status === 200, status,
    json: async () => body, text: async () => String(body) });
  const freshImageState = (provider = 'openai', withTask = true) => {
    const st = defaultState();
    Object.assign(st.settings, { imgProvider: provider, imgReuseChatKey: false,
      openaiImgApiKey: 'fake-key', msImgApiKey: 'fake-token',
      imgBaseUrl: 'https://image.test/v1', openaiImgModel: 'fake-model' });
    const char = { id: 'n_char', name: '测试', messages: [{ id: 'n_ph', role: 'assistant', imgPending: true }], branches: [] };
    st.characters = [char];
    st.activeCharId = char.id;
    st.messages = char.messages;
    st.pendingImageTasks = withTask ? [{ charId: char.id, placeholderId: 'n_ph', provider,
      taskId: 'n_task', pollUrl: 'https://image.test/v1/tasks/n_task', createdAt: Date.now() }] : [];
    runtime.state = st;
    runtime.libraryEpoch += 1;
    runtime.pendingImgCountByChar = new Map();
    return st;
  };
  const enqueue = () => enqueueImageTask({ charId: 'n_char', placeholderId: 'n_ph', prompt: '测试风景', subject: 'scene', size: '1024x1024' });
  const enqueueDone = () => until(() => runtime.pendingImgCountByChar.get('n_char') === 0);
  const mediaKeys = () => [...idbData.media_blobs.keys()].sort();
  try {
    for (const [name, value, extract] of [
      ['短 b64_json', Buffer.from('not an image').toString('base64'), true],
      ['短 data URL', 'data:image/png;base64,bm90IGFuIGltYWdl', false],
      ['超 450k 坏 data URL', `data:image/png;base64,${Buffer.alloc(350000, 65).toString('base64')}`, false]
    ]) {
      await check(`N06 ${name} 必须解码失败而非直接返回/压缩失败回原串`, async () => {
        await assert.rejects(extract ? extractOpenAIImageResult({ data: [{ b64_json: value }] }) : downloadAndCompressImage(value));
      });
    }
    await check('N06 有效小图先解码且保留 PNG；有效大图压缩失败允许返回已验证原图', async () => {
      let decoded = 0;
      globalThis.createImageBitmap = async blob => { decoded++; return decodeFixtureBlob(blob); };
      try {
        assert.equal(await extractOpenAIImageResult({ b64_json: imageFixtureB64 }), imageFixtureUrl);
        const largeUrl = `data:image/png;base64,${Buffer.concat([imageFixtureBytes, Buffer.alloc(350000)]).toString('base64')}`;
        assert.equal(await downloadAndCompressImage(largeUrl), largeUrl);
        assert.equal(decoded, 2);
      } finally { globalThis.createImageBitmap = decodeFixtureBlob; }
    });
    await check('N06 无任何解码器时不能静默接受生成图片', async () => {
      delete globalThis.createImageBitmap;
      delete globalThis.Image;
      try { await assert.rejects(downloadAndCompressImage(imageFixtureUrl)); }
      finally { globalThis.createImageBitmap = decodeFixtureBlob; globalThis.Image = origImage; }
    });
    await check('N06 Image 回退解码验证尺寸并拒绝坏图', async () => {
      delete globalThis.createImageBitmap;
      globalThis.Image = class {
        set src(value) {
          this.naturalWidth = this.naturalHeight = value === imageFixtureUrl ? 1 : 0;
          queueMicrotask(() => value === imageFixtureUrl ? this.onload?.() : this.onerror?.());
        }
      };
      try {
        assert.equal(await downloadAndCompressImage(imageFixtureUrl), imageFixtureUrl);
        await assert.rejects(downloadAndCompressImage('data:image/png;base64,bm90IGltYWdl'));
      } finally { globalThis.createImageBitmap = decodeFixtureBlob; globalThis.Image = origImage; }
    });
    await check('N07 PNG 字节配 text/plain 安全拒绝，已有任务保留重试，不写不可渲染 URL', async () => {
      const st = freshImageState();
      const keys = mediaKeys();
      globalThis.fetch = async url => String(url).includes('/tasks/')
        ? response({ data: [{ url: 'https://image.test/output' }] })
        : new Response(imageFixtureBytes, { headers: { 'content-type': 'text/plain' } });
      assert.equal(await retryPendingImageTask('n_char', 'n_ph', true), false);
      assert.equal(st.pendingImageTasks.length, 1);
      assert.equal(st.messages[0].imgStalled, true);
      assert.equal(st.messages[0].image, undefined);
      assert.deepEqual(mediaKeys(), keys);
    });
    await check('N06 坏 b64 成品保留真实异步任务；同步失败不创建虚拟任务', async () => {
      let st = freshImageState();
      const keys = mediaKeys();
      globalThis.fetch = async () => response({ data: [{ b64_json: 'bm90IGltYWdl' }] });
      assert.equal(await retryPendingImageTask('n_char', 'n_ph', true), false);
      assert.equal(st.pendingImageTasks[0]?.taskId, 'n_task');
      assert.equal(st.messages[0].imgStalled, true);
      st = freshImageState('openai', false);
      enqueue();
      await enqueueDone();
      assert.equal(st.pendingImageTasks.length, 0);
      assert.equal(st.messages.length, 0);
      assert.deepEqual(mediaKeys(), keys);
    });
    for (const status of [500, 404]) {
      await check(`N01 旧库 ${status} 不 mark/discard 新库同 ID 占位或任务`, async () => {
        freshImageState('modelscope');
        const headers = deferred();
        let requested = false;
        globalThis.fetch = () => { requested = true; return headers.promise; };
        const oldRun = retryPendingImageTask('n_char', 'n_ph', true);
        await until(() => requested);
        const st = freshImageState('modelscope');
        const before = JSON.stringify(st.pendingImageTasks);
        headers.resolve(response('old error', status));
        assert.equal(await oldRun, false);
        assert.equal(JSON.stringify(st.pendingImageTasks), before);
        assert.equal(st.messages.length, 1);
        assert.equal(st.messages[0].imgStalled, undefined);
      });
    }
    await check('N01 同库被替换的任务归属不被旧失败修改，错误角色也不能领取', async () => {
      const st = freshImageState('modelscope');
      const headers = deferred();
      let requested = false;
      globalThis.fetch = () => { requested = true; return headers.promise; };
      const run = retryPendingImageTask('n_char', 'n_ph', true);
      await until(() => requested);
      st.pendingImageTasks[0] = { ...st.pendingImageTasks[0], taskId: 'replacement' };
      headers.resolve(response('error', 500));
      await run;
      assert.equal(st.messages[0].imgStalled, undefined);
      assert.equal(await retryPendingImageTask('wrong_char', 'n_ph', true), false);
      assert.equal(st.pendingImageTasks[0]?.taskId, 'replacement');
    });
    await check('N01 当前任务 500 仍标记可重试，404 仍清理失效任务', async () => {
      for (const status of [500, 404]) {
        const st = freshImageState('modelscope');
        globalThis.fetch = async () => response('error', status);
        assert.equal(await retryPendingImageTask('n_char', 'n_ph', true), false);
        assert.equal(st.pendingImageTasks.length, status === 500 ? 1 : 0);
        assert.equal(st.messages.length, status === 500 ? 1 : 0);
        if (status === 500) assert.equal(st.messages[0].imgStalled, true);
      }
    });
    for (const provider of ['modelscope', 'openai']) {
      for (const submit of [false, true]) {
        await check(`N13 ${provider} ${submit ? '提交' : '轮询'} JSON 等待期间取消后不下载/注册任务`, async () => {
          freshImageState(provider);
          const body = deferred();
          let reading = false, cancelled = false, downloads = 0, registered = 0;
          globalThis.fetch = async url => {
            if (String(url).includes('/output')) { downloads++; return new Response(imageFixtureBytes, { headers: { 'content-type': 'image/png' } }); }
            return { ok: true, status: 200, json: () => { reading = true; return body.promise; } };
          };
          const options = { shouldStop: () => cancelled };
          const run = submit
            ? (provider === 'modelscope' ? generateImageViaModelScope : generateImageViaOpenAI)({ prompt: '测试', ...options, onTaskCreated: () => registered++ })
            : provider === 'modelscope'
              ? pollModelScopeTask('n_task', 'fake', 1000, true, options)
              : pollOpenAIImageTask({ candidateUrls: ['https://image.test/v1/tasks/n_task'], key: 'fake', singleShot: true, ...options });
          // 立即订阅，取消时的 rejection 不得成为未处理拒绝。
          const outcome = run.then(value => ({ value }), error => ({ error }));
          await until(() => reading);
          cancelled = true;
          body.resolve(provider === 'modelscope'
            ? (submit ? { task_id: 'n_task' } : { task_status: 'SUCCEED', output_images: ['https://image.test/output'] })
            : { data: [{ url: 'https://image.test/output' }] });
          assert.equal((await outcome).error?.isCancelled, true);
          assert.equal(downloads, 0);
          assert.equal(registered, 0);
        });
      }
    }
    for (const source of ['retry', 'enqueue']) {
      await check(`N13 ${source} 解码期间取消，不保存、不复活占位`, async () => {
        const st = freshImageState('openai', source === 'retry');
        const gate = deferred();
        let decoding = false;
        const keys = mediaKeys();
        globalThis.fetch = async () => response({ data: [{ b64_json: imageFixtureB64 }] });
        globalThis.createImageBitmap = async blob => { decoding = true; await gate.promise; return decodeFixtureBlob(blob); };
        const run = source === 'retry' ? retryPendingImageTask('n_char', 'n_ph', true) : (enqueue(), null);
        try {
          await until(() => decoding);
          // 仅移除任务，保留同 ID 消息，证明不只检查 epoch/占位存在。
          if (source === 'retry') removePendingImageTask('n_ph');
          else discardPendingImageTask('n_char', 'n_ph');
        } finally { gate.resolve(); globalThis.createImageBitmap = decodeFixtureBlob; }
        if (run) assert.equal(await run, false); else await enqueueDone();
        assert.equal(st.pendingImageTasks.length, 0);
        assert.ok(!st.messages.some(m => m.image));
        assert.deepEqual(mediaKeys(), keys);
      });
    }
    for (const source of ['retry', 'enqueue']) {
      for (const switchLibrary of [false, true]) {
        await check(`N13 ${source} 媒体保存期间${switchLibrary ? '换同 ID 库' : '取消'}，只清理本次未绑定媒体`, async () => {
          const st = freshImageState('openai', source === 'retry');
          const keys = mediaKeys();
          const gate = { entered: deferred(), release: deferred() };
          mediaWriteGate = gate;
          globalThis.fetch = async () => response({ data: [{ b64_json: imageFixtureB64 }] });
          const run = source === 'retry' ? retryPendingImageTask('n_char', 'n_ph', true) : (enqueue(), null);
          const writtenId = await gate.entered.promise;
          const retainedDuringSave = st.pendingImageTasks.length;
          const newSt = switchLibrary ? freshImageState() : st;
          if (!switchLibrary) discardPendingImageTask('n_char', 'n_ph');
          gate.release.resolve();
          if (run) await run;
          else if (!switchLibrary) await enqueueDone();
          else await until(() => !idbData.media_blobs.has(writtenId));
          if (source === 'retry') assert.equal(retainedDuringSave, 1, '媒体绑定前保留任务用于取消判定');
          assert.equal(idbData.media_blobs.has(writtenId), false);
          assert.deepEqual(mediaKeys(), keys, '不得扫描/清理其他媒体');
          assert.ok(!newSt.messages.some(m => m.image));
          assert.equal(newSt.pendingImageTasks.length, switchLibrary ? 1 : 0);
        });
      }
    }
    await check('N13 仅删当前分支占位且切角色，其他分支仍存活则成功落图', async () => {
      const st = freshImageState();
      const char = st.characters[0];
      const branch = [{ ...char.messages[0] }];
      char.branches = [{ id: 'other', messages: branch }];
      globalThis.fetch = async () => {
        char.messages.splice(0);
        const otherChar = { id: 'other_char', messages: [] };
        st.characters.push(otherChar);
        st.activeCharId = otherChar.id;
        st.messages = otherChar.messages;
        return response({ data: [{ b64_json: imageFixtureB64 }] });
      };
      assert.equal(await retryPendingImageTask('n_char', 'n_ph', true), true);
      assert.ok(branch[0].image?.startsWith('media:'));
      assert.equal(branch[0].imgPending, undefined);
      assert.equal(st.pendingImageTasks.length, 0);
      assert.equal(st.messages.length, 0);
    });
    await check('N01/N13 同 ID 换库可立即重试，旧 finally 不解锁新库 inFlight', async () => {
      freshImageState();
      const oldHeaders = deferred(), newHeaders = deferred();
      let requests = 0;
      globalThis.fetch = () => (++requests === 1 ? oldHeaders : newHeaders).promise;
      const oldRun = retryPendingImageTask('n_char', 'n_ph', true);
      await until(() => requests === 1);
      const st = freshImageState();
      const newRun = retryPendingImageTask('n_char', 'n_ph', true);
      await ticks();
      oldHeaders.resolve(response('old error', 500));
      await oldRun;
      const duplicate = retryPendingImageTask('n_char', 'n_ph', true);
      await ticks();
      const requestCount = requests;
      newHeaders.resolve(response({ data: [{ b64_json: imageFixtureB64 }] }));
      const [newResult, duplicateResult] = await Promise.all([newRun, duplicate]);
      assert.equal(requestCount, 2);
      assert.equal(newResult, true);
      assert.equal(duplicateResult, false);
      assert.ok(st.messages[0].image?.startsWith('media:'));
    });
  } finally {
    globalThis.fetch = origFetch;
    globalThis.Image = origImage;
    globalThis.createImageBitmap = decodeFixtureBlob;
    mediaWriteGate = null;
  }
}

// 11. v1.6.8 零引用媒体回收：可信落盘边界与保存/并发安全对照
{
  const { gcUnusedMedia, beginImportMediaGuard } = mediaMod;
  idbData.media_blobs.clear();
  const zeroState = () => ({ characters: [{ id: 'c_zero', name: '零引用', messages: [{ id: 'plain', role: 'user', text: '无媒体' }] }] });
  await saveMediaFromBytes(new Uint8Array([1, 2, 3]), 'png', 'image/png', 'm_zero_untrusted.png');
  await gcUnusedMedia(zeroState());
  await check('GC 未经可信落盘授权的零引用状态仍保持保守，不删除媒体', () => {
    assert.equal(idbData.media_blobs.has('m_zero_untrusted.png'), true);
  });

  await saveMediaFromBytes(new Uint8Array([4, 5, 6]), 'png', 'image/png', 'm_zero_orphan.png');
  await saveMediaFromBytes(new Uint8Array([7, 8, 9]), 'png', 'image/png', 'm_zero_draft.png');
  const unregister = registerTransientMediaCollector(() => ['media:m_zero_draft.png']);
  await gcUnusedMedia(zeroState(), { trustedCommitted: true });
  unregister();
  await check('GC 可信非空库零引用会删除孤儿并保留真实待发草稿', () => {
    assert.equal(idbData.media_blobs.has('m_zero_orphan.png'), false);
    assert.equal(idbData.media_blobs.has('m_zero_draft.png'), true);
    assert.equal(idbData.media_blobs.has('m_zero_untrusted.png'), false);
  });

  await saveMediaFromBytes(new Uint8Array([10]), 'png', 'image/png', 'm_zero_import.png');
  const importing = beginImportMediaGuard(['m_zero_import.png']);
  await gcUnusedMedia(zeroState(), { trustedCommitted: true });
  importing.release();
  await saveMediaFromBytes(new Uint8Array([11]), 'png', 'image/png', 'm_zero_invalid.png');
  await gcUnusedMedia(null, { trustedCommitted: true });
  await gcUnusedMedia({ characters: [] }, { trustedCommitted: true });
  await check('GC 零引用仍服从导入暂停及非法/空角色库安全防线', () => {
    assert.equal(idbData.media_blobs.has('m_zero_import.png'), true);
    assert.equal(idbData.media_blobs.has('m_zero_invalid.png'), true);
  });

  runtime.state = defaultState();
  await flushSaveNow({ force: true, all: true });
  await saveMediaFromBytes(new Uint8Array([12]), 'png', 'image/png', 'm_zero_racing.png');
  const racingGc = gcUnusedMedia(zeroState(), { trustedCommitted: true });
  scheduleSave({ all: true });
  await racingGc;
  await check('GC 扫描期间出现新保存变更会立即中止，不删除可能刚绑定的媒体', () => {
    assert.equal(idbData.media_blobs.has('m_zero_racing.png'), true);
  });

  const previousCapacitor = window.Capacitor;
  const nativeFiles = new Set(['roomi_media/m_zero_native.png']);
  window.Capacitor = { isNativePlatform: () => true, Plugins: { Filesystem: {
    writeFile: async () => ({}),
    readdir: async () => ({ files: [...nativeFiles].map(path => ({ name: path.split('/').pop() })) }),
    deleteFile: async ({ path }) => { nativeFiles.delete(path); }
  } } };
  try {
    await gcUnusedMedia(zeroState(), { trustedCommitted: true });
  } finally {
    window.Capacitor = previousCapacitor;
  }
  await check('GC 可信零引用同样清理 Capacitor 原生目录中的孤儿文件（合成后端）', () => {
    assert.equal(nativeFiles.has('roomi_media/m_zero_native.png'), false);
  });

  runtime.state = defaultState();
  await flushSaveNow({ force: true, all: true });
  runtime.state.settings.name = '保存失败边界';
  failNextWriteTxCount = 2;
  scheduleSave({ all: true });
  const failedSave = await flushSaveNow();
  const recoveredSave = await flushSaveNow();
  const unchangedSave = await flushSaveNow();
  await check('flushSaveNow 明确返回本次是否完整落盘，供零引用 GC 授权', () => {
    assert.equal(failedSave, false);
    assert.equal(recoveredSave, true);
    assert.equal(unchangedSave, true);
  });
}

await check('前序保存失败不会使排队中的成功提交返回 false', async () => {
  await stateMod.cancelPendingSavesAndWait();
  runtime.state = defaultState();
  runtime.storageDegraded = false;
  const originalSet = StorageAdapter.set;
  const started = deferred();
  const release = deferred();
  let writes = 0;
  StorageAdapter.set = async (...args) => {
    if (++writes === 1) {
      started.resolve();
      await release.promise;
      throw new Error('controlled first-write failure');
    }
    return originalSet(...args);
  };
  try {
    runtime.state.settings.userName = 'first';
    scheduleSave({ all: true });
    const first = flushSaveNow();
    await started.promise;
    runtime.state.settings.userName = 'second';
    scheduleSave({ all: true });
    const second = flushSaveNow({ force: true, all: true });
    release.resolve();
    assert.deepEqual(await Promise.all([first, second]), [false, true]);
    assert.equal(idbData.meta.get('root_v2').settings.userName, 'second');
    assert.equal(await flushSaveNow(), true);
    assert.equal(writes, 2);
  } finally {
    release.resolve();
    StorageAdapter.set = originalSet;
    await stateMod.cancelPendingSavesAndWait();
  }
});

await check('在途写入不能为更新的未排队变更证明已提交', async () => {
  runtime.state = defaultState();
  const originalSet = StorageAdapter.set;
  const started = deferred();
  const release = deferred();
  StorageAdapter.set = async (...args) => {
    started.resolve();
    await release.promise;
    return originalSet(...args);
  };
  try {
    scheduleSave({ all: true });
    const pending = flushSaveNow();
    await started.promise;
    runtime.state.settings.userName = 'newer';
    scheduleSave({ all: true });
    release.resolve();
    assert.equal(await pending, false);
    StorageAdapter.set = originalSet;
    assert.equal(await flushSaveNow(), true);
  } finally {
    release.resolve();
    StorageAdapter.set = originalSet;
    await stateMod.cancelPendingSavesAndWait();
  }
});

{
  const previousFflate = window.fflate;
  const module = { exports: {} };
  runInNewContext(readFileSync(new URL('../vendor/fflate.min.js', import.meta.url), 'utf8'), { module, exports: module.exports });
  window.fflate = module.exports;
  const snapshot = {
    settings: { avatarImage: 'media:avatar.png', refImage: 'media:ref.png', wallpaper: 'media:wall.png', userMd: 'media: test' },
    activeCharId: 'portable',
    characters: [{
      id: 'portable', name: 'Portable', soulMd: 'media:123', memoryMd: 'media: test',
      avatarImage: 'media:char-avatar.png', refImage: 'media:char-ref.png', wallpaper: 'media:char-wall.png',
      emotionAvatars: { happy: 'media:happy.png' },
      messages: [{ id: 'm', role: 'user', text: 'media:avatar.png', image: 'media:photo.png', stickerImg: 'media:sticker.png', voiceUrl: 'media:voice.mp3' }],
      branches: [{ id: 'fork', messages: [{ id: 'b', role: 'user', text: 'media: test', image: 'media:branch.png' }] }],
      widgets: [{ id: 'w', html: 'media: test' }]
    }],
    groups: [{ id: 'g', messages: [{ id: 'gm', role: 'user', text: 'media:123', image: 'media:group.png' }] }],
    moments: [{ id: 'mo', text: 'media: test', image: 'media:moment.png' }],
    stickers: [{ id: 's', dataUrl: 'media:pack.png' }],
    worldbook: [{ content: 'media: test' }]
  };
  const expectedIds = ['avatar.png', 'ref.png', 'wall.png', 'char-avatar.png', 'char-ref.png', 'char-wall.png', 'happy.png',
    'photo.png', 'sticker.png', 'voice.mp3', 'branch.png', 'group.png', 'moment.png', 'pack.png'].sort();
  const freeText = data => [data.settings.userMd, data.characters[0].soulMd, data.characters[0].memoryMd,
    data.characters[0].messages[0].text, data.characters[0].branches[0].messages[0].text,
    data.characters[0].widgets[0].html, data.groups[0].messages[0].text, data.moments[0].text, data.worldbook[0].content];
  try {
    for (const id of expectedIds) {
      await saveMediaFromBytes(imageFixtureBytes, id.endsWith('.mp3') ? 'mp3' : 'png', id.endsWith('.mp3') ? 'audio/mpeg' : 'image/png', id);
    }
    await check('可移植媒体扫描覆盖声明槽位，不解释自由文本且不改变 GC 保守扫描', () => {
      const ids = mediaMod.getMediaReferenceSlots(snapshot).map(({ target, key }) => target[key])
        .filter(mediaMod.isMediaRef).map(mediaMod.extractMediaId).sort();
      assert.deepEqual(ids, expectedIds);
      const gcIds = mediaMod.collectReferencedMediaIds(snapshot);
      assert.equal(gcIds.has(''), true);
      assert.equal(gcIds.has('123'), true);
    });
    for (const preferZip of [true, false]) {
      await check(`${preferZip ? 'ZIP' : 'JSON'} 备份保留 media: 自由文本并仅打包真实媒体`, async () => {
        const result = await backupMod.buildBackupPackage(snapshot, { includeKeys: false, preferZip });
        const restored = await backupMod.parseImportedBackupFile({
          name: result.fileName,
          arrayBuffer: async () => result.zipBytes,
          text: async () => result.jsonText
        });
        assert.deepEqual(freeText(restored.parsed), freeText(snapshot));
        assert.deepEqual(result.skippedMediaIds, []);
        if (preferZip) {
          assert.deepEqual(restored.mediaEntries.map(entry => entry.id).sort(), expectedIds);
        } else {
          const refs = mediaMod.getMediaReferenceSlots(restored.parsed).map(({ target, key }) => target[key]).filter(Boolean);
          assert.equal(refs.length, expectedIds.length);
          assert.ok(refs.every(ref => ref.startsWith('data:')));
        }
      });
    }
    await check('备份预算仍优先人设媒体和最新消息，跳过清单不含自由文本', async () => {
      const budgetState = {
        settings: { avatarImage: 'media:avatar.png' },
        characters: [{ id: 'budget', name: 'Budget', messages: [
          { id: 'old', text: 'media:123', image: 'media:photo.png', createdAt: 1 },
          { id: 'new', text: 'media: test', image: 'media:branch.png', createdAt: 2 }
        ] }]
      };
      const pkg = await backupMod.buildBackupPackage(budgetState, { includeKeys: false, mediaBudget: imageFixtureBytes.length * 2 });
      const restored = await backupMod.parseImportedBackupFile({ name: pkg.fileName, arrayBuffer: async () => pkg.zipBytes });
      assert.deepEqual(restored.mediaEntries.map(entry => entry.id).sort(), ['avatar.png', 'branch.png']);
      assert.deepEqual(pkg.skippedMediaIds, ['photo.png']);
    });
    await check('ZIP 与 JSON 均仅将真实缺失媒体记入跳过清单', async () => {
      const missingState = { settings: {}, characters: [{ id: 'missing', name: 'Missing', messages: [
        { id: 'm', text: 'media: test', image: 'media:missing-regression.png' }
      ] }] };
      for (const preferZip of [true, false]) {
        const pkg = await backupMod.buildBackupPackage(missingState, { includeKeys: false, preferZip });
        assert.deepEqual(pkg.skippedMediaIds, ['missing-regression.png']);
      }
    });
  } finally {
    window.fflate = previousFflate;
  }
}

{
  const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  const appSource = readFileSync(join(rootDir, 'js/app.js'), 'utf8');
  const start = appSource.indexOf('function resetAppShellScroll()');
  const end = appSource.indexOf('// ---- Page Switching + Follow-finger Swipe ----', start);
  assert.ok(start >= 0 && end > start);
  const viewportSource = appSource.slice(start, end);

  function viewportFixture() {
    const target = extra => ({ ...extra, listeners: new Map(), addEventListener(type, fn, options) { this.listeners.set(type, { fn, options }); } });
    const style = () => ({ values: new Map(), setProperty(key, value) { this.values.set(key, value); }, removeProperty(key) { this.values.delete(key); } });
    const wrap = target({ closest: () => null });
    const input = { tagName: 'TEXTAREA', clientHeight: 34, scrollHeight: 34, scrollTop: 0, selectionStart: 0, selectionEnd: 0,
      closest: selector => selector === '.composer-wrap' ? wrap : null };
    const sheet = { style: style(), scrollTop: 71 };
    const shell = target({ scrollTop: 0, scrollLeft: 0 });
    const rootStyle = style();
    const elements = { appShell: shell, chatInput: input,
      chatScroll: { scrollHeight: 900, scrollTop: 0, clientHeight: 200 },
      settingsModal: { classList: { contains: name => name === 'show' }, querySelector: () => sheet } };
    const doc = target({ activeElement: input, documentElement: { style: rootStyle }, getElementById: id => elements[id] || null });
    const vv = target({ height: 430, offsetTop: 80 });
    const frames = new Map(), timers = new Map(), scrolls = [];
    let nextId = 0, now = 1000, gestureTarget = input;
    const win = target({ innerWidth: 390, innerHeight: 800, visualViewport: vv, scrollY: 0, scrollX: 0,
      scrollTo(x, y) { scrolls.push([x, y]); vv.offsetTop = 0; vv.listeners.get('scroll')?.fn(); } });
    runInNewContext(viewportSource, {
      window: win, document: doc, ui: {}, Date: { now: () => now },
      requestAnimationFrame: fn => { const id = ++nextId; frames.set(id, fn); return id; },
      setTimeout: fn => { const id = ++nextId; timers.set(id, fn); return id; },
      clearTimeout: id => timers.delete(id)
    });
    const event = (x, y, options = {}) => ({ target: gestureTarget, touches: [{ identifier: 1, clientX: x, clientY: y }],
      cancelable: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...options });
    return { input, wrap, sheet, rootStyle, vv, win, frames, scrolls,
      emit(type) { vv.listeners.get(type).fn(); },
      frame() { const pending = [...frames.values()]; frames.clear(); pending.forEach(fn => fn()); },
      start(target = input) { gestureTarget = target; wrap.listeners.get('touchstart').fn(event(0, 100)); },
      move(y, x = 0, options = {}) { const e = event(x, y, options); wrap.listeners.get('touchmove').fn(e); return e.defaultPrevented; },
      elapse(ms) { now += ms; }
    };
  }

  await check('视口开启键盘时仍归位，同帧合并且不改设置内滚动', () => {
    const f = viewportFixture();
    f.emit('resize');
    assert.equal(f.rootStyle.values.get('--app-height'), '430px');
    f.emit('scroll'); f.emit('scroll');
    assert.equal(f.frames.size, 1);
    f.frame();
    assert.deepEqual(f.scrolls, [[0, 0]]);
    assert.equal(f.frames.size, 0, '同步 scroll 回调不重入安排下一帧');
    assert.equal(f.rootStyle.values.get('--app-height'), '430px');
    assert.equal(f.sheet.scrollTop, 71);
    f.vv.height = 800; f.vv.offsetTop = 60;
    f.emit('scroll'); f.frame();
    assert.deepEqual(f.scrolls, [[0, 0], [0, 0]]);
    assert.equal(f.rootStyle.values.has('--app-height'), false);
    assert.equal(f.sheet.style.values.has('--settings-sheet-height'), false);
    assert.equal(f.sheet.scrollTop, 71);
    f.win.innerWidth = 800; f.vv.offsetTop = 40;
    f.emit('scroll');
    assert.equal(f.frames.size, 0, '宽屏不接管视觉视口平移');
  });

  await check('输入栏阻止单行及边界穿透，同时保留多行滚动、轻点和选区', () => {
    const f = viewportFixture();
    assert.equal(f.wrap.listeners.get('touchmove').options.passive, false);
    f.start(); assert.equal(f.move(120), true);
    f.start(f.wrap); assert.equal(f.move(80), true);
    f.input.scrollHeight = 220; f.input.clientHeight = 100; f.input.scrollTop = 60;
    f.start(); assert.equal(f.move(80), false);
    f.input.scrollTop = 0;
    f.start(); assert.equal(f.move(120), true);
    f.input.scrollTop = 120;
    f.start(); assert.equal(f.move(80), true);
    assert.equal(f.move(95), false, '手势反转可恢复输入框内部滚动');
    f.input.scrollHeight = f.input.clientHeight;
    f.start(); assert.equal(f.move(103), false, '轻点抖动不被取消');
    f.start(); assert.equal(f.move(100, 20), false, '水平选择手势不被垂直守卫吞掉');
    f.input.selectionEnd = 3;
    f.start(); assert.equal(f.move(130), false);
    f.input.selectionEnd = 0;
    f.start(); f.elapse(400); assert.equal(f.move(130), false, '长按选区操作保持可用');
    f.start(); assert.equal(f.move(130, 0, { cancelable: false }), false);
    f.start({ closest: () => ({}) }); assert.equal(f.move(130), false, '贴纸抽屉保留自己的滚动');
  });

  await check('主页三分区、角色切换与新建入口的 DOM 契约保持一致', () => {
    const html = readFileSync(join(rootDir, 'index.html'), 'utf8');
    const chat = readFileSync(join(rootDir, 'js/ui-chat.js'), 'utf8');
    const header = html.match(/<header class="header">[\s\S]*?<\/header>/)?.[0] || '';
    assert.deepEqual([...html.matchAll(/data-profile-tab="([^"]+)"/g)].map(m => m[1]), ['core', 'appearance', 'manage']);
    assert.deepEqual([...html.matchAll(/data-profile-pane="([^"]+)"/g)].map(m => m[1]), ['core', 'appearance', 'manage']);
    assert.match(header, /<button[^>]*id="companionSwitcherBtn"[^>]*>\s*<span[^>]*id="companionNameDisplay"/);
    assert.ok(!header.includes('id="newCharacterBtn"'));
    assert.ok(!html.includes('id="companionCoreName"'));
    assert.ok(html.includes('id="profileCharacterList"') && html.includes('id="profileNewCharacterBtn"'));
    assert.ok(html.includes('interactive-widget=resizes-content'));
    const menu = chat.slice(chat.indexOf('function renderQuickCharMenu()'), chat.indexOf('let lastAvatarTapTime'));
    assert.ok(menu.includes("createBtn.id = 'newCharacterBtn'"));
    assert.ok(menu.indexOf('charQuickMenu.appendChild(createBtn)') < menu.indexOf('appendGroupsToQuickMenu(charQuickMenu)'));
    assert.ok(!chat.includes("companionNameDisplay.addEventListener('click'"));
  });

  await check('文档零时间戳显示未编辑，合法本地日期仍正确格式化', async () => {
    const { formatShortDate } = await import('../js/workspace.js');
    for (const value of [0, '0', -1, '', null, undefined, NaN, Infinity]) assert.equal(formatShortDate(value), '');
    assert.equal(formatShortDate(new Date(2026, 11, 6).getTime()), '2026/12/6');
  });
}

await check('三页整理保留原入口并将设置放入对应分组', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(join(root, 'index.html'), 'utf8');
  const details = id => html.match(new RegExp(`<details\\b[^>]*id="${id}"[^>]*>([\\s\\S]*?)<\\/details>`))?.[1] || '';
  const groups = {
    accChat: ['cfgDebounceSend', 'cfgAutoGreet', 'cfgGroupMemory', 'cfgCuratorAutoMerge'],
    accAppearance: ['themePicker', 'cfgFontFamily', 'cfgFontSize', 'cfgLineHeight', 'cfgHaptics'],
    accInteraction: ['cfgDailyNotify', 'cfgNotifyMorning', 'cfgNotifyNight', 'cfgContextNotify', 'cfgPrivacyLock', 'setPrivacyPinBtn'],
    accBackup: ['exportDataBtn', 'importDataBtn', 'exportChatTxtBtn', 'cfgAutoBackup', 'cfgBackupIncludeKeys', 'resetAllBtn']
  };
  for (const [id, controls] of Object.entries(groups)) {
    const group = details(id);
    assert.ok(group, `缺少分组 ${id}`);
    for (const control of controls) {
      assert.ok(group.includes(`id="${control}"`), `${control} 必须位于 ${id}`);
      assert.equal(html.split(`id="${control}"`).length - 1, 1, `${control} 只能保留一个入口`);
    }
  }
  const panel = details('boardCreatePanel');
  for (const id of ['quickBar', 'askNewWidgetBtn', 'boardTplBar']) assert.ok(panel.includes(`id="${id}"`));
  assert.equal((panel.match(/data-prompt=/g) || []).length, 4);
  assert.equal((panel.match(/data-board-tpl=/g) || []).length, 4);
  assert.ok(panel.includes('让 AI 制作') && panel.includes('直接添加模板'));
  assert.ok(!panel.includes('<details'), '添加模板不再多套一层折叠');
  assert.ok(html.indexOf('id="boardCreatePanel"') < html.indexOf('id="widgetList"'));
  for (const id of ['openSoulMdBtn', 'openMemoryMdBtn', 'memoryPendingDot', 'memoryEntryHint', 'soulUpdatedDate', 'memoryUpdatedDate', 'profileLogsFold', 'profileWorldbookFold']) {
    assert.ok(html.includes(`id="${id}"`));
  }
  assert.ok(!html.includes('请谨慎访问'));
  assert.ok(html.includes('id="saveSettingsRow"') && html.includes('id="saveSettingsBtn"'));
});

await check('小窝添加区随空状态、角色和换库切换，普通刷新保留手动展开', async () => {
  const { renderWidgets } = await import('../js/ui-widgets.js');
  const previous = { document: globalThis.document, state: runtime.state, epoch: runtime.libraryEpoch, registry: runtime.iframeRegistry };
  const addButton = {};
  let focusCount = 0;
  const panel = {
    dataset: {}, open: false,
    contains: el => el === addButton,
    querySelector: () => ({ focus: () => { focusCount++; } })
  };
  const list = fakeEl(), count = fakeEl();
  globalThis.document = {
    ...previous.document,
    activeElement: addButton,
    getElementById: id => ({ boardCreatePanel: panel, widgetList: list, widgetCount: count })[id] || fakeEl(),
    createElement: () => {
      const el = fakeEl();
      el.attributes = {};
      el.setAttribute = (key, value) => { el.attributes[key] = value; };
      el.querySelector = () => fakeEl();
      return el;
    }
  };
  runtime.state = defaultState();
  runtime.libraryEpoch = 50;
  runtime.iframeRegistry = new Map();
  const state = runtime.state;
  state.widgets = [];
  state.widgetStates = {};
  try {
    renderWidgets();
    assert.equal(panel.open, true, '空小窝展开添加入口');
    assert.equal(count.textContent, '');
    const widget = { id: 'layout-widget', title: '已有组件', html: '<p>保留原组件</p>', height: 200 };
    state.widgets.push(widget);
    state.widgetStates[widget.id] = { checked: 3 };
    renderWidgets();
    assert.equal(panel.open, false, '添加首个组件后收拢添加区');
    assert.equal(focusCount, 1, '收起时将焦点移回添加入口');
    assert.equal(count.textContent, '1');
    const frame = runtime.iframeRegistry.get(widget.id);
    assert.equal(frame.attributes.sandbox, 'allow-scripts');
    assert.ok(frame.srcdoc.includes("connect-src 'none'"));
    assert.ok(frame.srcdoc.includes(widget.html));
    panel.open = true;
    globalThis.document.activeElement = null;
    renderWidgets();
    assert.equal(panel.open, true, '同角色普通刷新不收起用户展开的面板');
    assert.deepEqual(state.widgetStates[widget.id], { checked: 3 });
    state.activeCharId = 'another-character';
    renderWidgets();
    assert.equal(panel.open, false, '切换到有组件的角色默认收起');
    panel.open = true;
    runtime.libraryEpoch++;
    renderWidgets();
    assert.equal(panel.open, false, '恢复其他库后重新计算展开状态');
    state.widgets = [];
    renderWidgets();
    assert.equal(panel.open, true, '删除所有组件后重新展开');
    assert.equal(runtime.iframeRegistry.size, 0);
  } finally {
    globalThis.document = previous.document;
    runtime.state = previous.state;
    runtime.libraryEpoch = previous.epoch;
    runtime.iframeRegistry = previous.registry;
  }
});

await check('浏览器测试等待真实异步条件，Toast 点击与旧提示清理有回归契约', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  for (const file of ['scripts/browser-smoke.mjs', 'scripts/test-settings-v170.mjs']) {
    const source = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(source, /waitForFunction\(\s*async/, `${file} 不得把 Promise 当真值等待`);
  }
  const settingsTest = readFileSync(join(root, 'scripts/test-settings-v170.mjs'), 'utf8');
  assert.ok(settingsTest.includes('if (await page.evaluate(fn, arg)) return;'), '异步条件通过 page.evaluate 轮询');
  const css = readFileSync(join(root, 'styles/main.css'), 'utf8');
  const toast = css.match(/\.warn-toast\s*\{[\s\S]*?\}/)?.[0] || '';
  assert.match(toast, /pointer-events:\s*none/);
  assert.match(css, /\.warn-toast button\s*\{\s*pointer-events:\s*auto/);
  const settings = readFileSync(join(root, 'js/ui-settings.js'), 'utf8');
  assert.ok(settings.includes('currentWarning === lastFailedSaveWarning'), '只清除与本次失败完全一致的旧提示');
  assert.ok(settings.indexOf('currentWarning === lastFailedSaveWarning') < settings.indexOf('closeSettingsModal();', settings.indexOf('currentWarning === lastFailedSaveWarning')));
});

console.log(`\n========== test-v152 结果：${passed} 通过 ==========`);
if (process.exitCode) process.exit(process.exitCode);
