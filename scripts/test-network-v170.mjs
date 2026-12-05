// SN-02..SN-12 controlled module, network, browser and timing regression tests.
// No real provider is contacted: Node fetch is replaced and Chrome uses a loopback-only server.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
// --node-only never imports Playwright or starts the loopback browser server.
const NODE_ONLY = process.argv.includes('--node-only');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const RESULT_PATH = join(tmpdir(), 'roomi-network-repair-result.json');
const IMAGE_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPg8bz7HwADyQIy1wYouQAAAABJRU5ErkJggg==';
const IMAGE_URL = `data:image/png;base64,${IMAGE_B64}`;
const IMAGE_BYTES = Buffer.from(IMAGE_B64, 'base64');
const unexpectedRejections = [];
process.on('unhandledRejection', err => unexpectedRejections.push(String(err?.stack || err)));

// Minimal browser and in-memory IndexedDB shims for the real state/media modules.
const idbStores = Object.fromEntries(['meta', 'characters', 'messages', 'diaries', 'moments', 'worldbook', 'groups', 'media_blobs'].map(s => [s, new Map()]));
const makeReq = result => {
  const req = { result, error: null, onsuccess: null, onerror: null };
  queueMicrotask(() => req.onsuccess?.({ target: req }));
  return req;
};
globalThis.indexedDB = {
  open(name) {
    const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      const db = {
        objectStoreNames: { contains: s => name === 'LoomCompanionDB' || idbStores[s] },
        createObjectStore() {},
        transaction(storeNames, _mode) {
          const tx = { oncomplete: null, onerror: null, onabort: null, error: null, abort() {} };
          queueMicrotask(() => tx.oncomplete?.());
          tx.objectStore = storeName => {
            const map = idbStores[storeName] || new Map();
            return {
              get: key => makeReq(map.get(key)),
              getAllKeys: () => makeReq([...map.keys()]),
              getAll: () => makeReq([...map.values()]),
              put(value, key) {
                map.set(key, value instanceof Blob ? value : JSON.parse(JSON.stringify(value)));
                return makeReq(key);
              },
              delete(key) { map.delete(key); return makeReq(undefined); },
              clear() { map.clear(); return makeReq(undefined); },
              openCursor() {
                const entries = [...map.entries()];
                let index = 0;
                const cursorReq = { result: null, error: null, onsuccess: null, onerror: null };
                const step = () => queueMicrotask(() => {
                  if (index < entries.length) {
                    const [key, value] = entries[index++];
                    cursorReq.result = { key, value, continue: step };
                  } else cursorReq.result = null;
                  cursorReq.onsuccess?.({ target: cursorReq });
                });
                step();
                return cursorReq;
              }
            };
          };
          return tx;
        },
        close() {}
      };
      req.result = db;
      req.onupgradeneeded?.({ target: req });
      req.onsuccess?.({ target: req });
    });
    return req;
  }
};
const ls = new Map();
globalThis.localStorage = {
  getItem: key => ls.has(key) ? ls.get(key) : null,
  setItem: (key, value) => ls.set(key, String(value)),
  removeItem: key => ls.delete(key),
  clear: () => ls.clear(),
  key: index => [...ls.keys()][index] ?? null,
  get length() { return ls.size; }
};
globalThis.window = globalThis;
globalThis.location = new URL('https://app.test/chat/index.html');
const docListeners = new Map();
const noop = () => {};
globalThis.document = {
  baseURI: 'https://app.test/chat/index.html',
  hidden: false,
  visibilityState: 'visible',
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop }, addEventListener: noop, remove: noop }),
  addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn); },
  removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
  body: { appendChild: noop },
  documentElement: {}
};
globalThis.CustomEvent = class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };
globalThis.requestIdleCallback = fn => setTimeout(fn, 0);
globalThis.FileReader = class {
  readAsDataURL(blob) {
    blob.arrayBuffer().then(buffer => {
      this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`;
      this.onload?.();
    }, () => this.onerror?.());
  }
  abort() { this.onabort?.(); }
};
globalThis.createImageBitmap = async blob => {
  const bytes = Buffer.from(await blob.arrayBuffer());
  if (!bytes.equals(IMAGE_BYTES)) throw new Error('controlled decoder: invalid pixels');
  return { width: 1, height: 1, close() {} };
};

const stateMod = await import('../js/state.js');
const promptMod = await import('../js/prompt.js');
const imageMod = await import('../js/image-gen.js');
const llmMod = await import('../js/llm-client.js');
const worldbookMod = await import('../js/worldbook.js');
const { callLiveLLMWithRetry, formatChatErrorMessage } = await import('../js/llm.js');
const { synthesizeSpeech } = await import('../js/tts.js');
const { readMediaAsBytesStrict } = await import('../js/media-store.js');
const { runtime, defaultState, bumpLibraryEpoch } = stateMod;
const {
  buildSystemPrompt, buildDynamicContextNote,
  extractMessageText, commitCompiledBoardContext
} = promptMod;
const { parseAssistantOutput } = await import('../js/tools.js');
const { todayKey } = await import('../js/utils.js');
const {
  getImagePromptSection, generateImageViaOpenAI, pollOpenAIImageTask, retryPendingImageTask,
  enqueueImageTask, discardPendingImageTask, fetchWith429Backoff
} = imageMod;
const { callChatCompletion } = llmMod;

const results = [];
const requestLog = [];
const originalFetch = globalThis.fetch;
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, ...(detail === undefined ? {} : { detail }) });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: String(err?.stack || err) });
    console.error(`  ✗ ${name}\n${err?.stack || err}`);
    process.exitCode = 1;
  }
}
async function until(predicate, timeoutMs = 2500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    // Deliberately synchronous: async predicates can be observed before their awaited side effects.
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('controlled state did not reach the expected stage');
}
function freshState(base = 'https://image.test/v1') {
  const state = defaultState();
  const char = state.characters[0];
  char.messages = [];
  char.branches = [];
  char.memoryMd = '隔离记忆哨兵';
  char.memoryMdPrev = '';
  char.memoryMdPending = null;
  char.dailyLogs = {};
  char.lastCuratedMsgId = '';
  char.lastCuratedAt = 0;
  Object.assign(state, {
    activeCharId: char.id,
    activeGroupId: '',
    messages: char.messages,
    widgets: [],
    widgetStates: {},
    worldbook: [],
    pendingImageTasks: [],
    affection: 68,
    mood: ''
  });
  Object.assign(state.settings, {
    name: '测试角色',
    baseUrl: 'https://chat.test/v1',
    apiKey: 'fake-chat-key',
    model: 'fake-chat',
    imgProvider: 'openai',
    imgReuseChatKey: false,
    openaiImgApiKey: 'fake-image-key',
    imgBaseUrl: base,
    openaiImgModel: 'fake-image-model',
    imgTrigger: 'asked',
    chatMode: 'normal'
  });
  state.nonThinkingModels = [];
  runtime.state = state;
  runtime.libraryEpoch = (runtime.libraryEpoch || 0) + 1;
  runtime.pendingImgCountByChar = new Map();
  runtime.lastInjectedBoardSnapshot = '';
  runtime.injectedBoardSnapshots = new Map();
  runtime.pendingBoardInjection = null;
  runtime.boardContextCacheEpoch = runtime.libraryEpoch;
  runtime.lastWindowStartIndex = 0;
  return state;
}
function enablePlaceholder(state, id = 'ph') {
  const char = state.characters[0];
  char.messages = [{ id, role: 'assistant', imgPending: true, createdAt: Date.now() }];
  char.branches = [];
  state.messages = char.messages;
  return char.messages[0];
}
function recordRequest(url, init = {}) {
  const entry = {
    url: String(url),
    authorization: init?.headers?.Authorization || init?.headers?.authorization || '',
    body: typeof init?.body === 'string' ? init.body : '',
    method: init?.method || 'GET'
  };
  requestLog.push(entry);
  return entry;
}
function jsonResponse(value, status = 200) {
  return new Response(typeof value === 'string' ? value : JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json' }
  });
}

await check('SN-03 script/style/comment close literals stay isolated; true suffix controls still parse', () => {
  let state = freshState();
  const before = JSON.stringify(state);
  const raw = '<WIDGET title="边界示例" height="180"><script>const end = "</WIDGET>"; const sample = \'<ACT op="forget" q="隔离记忆哨兵" /><ACT op="mood" delta="30" mood="不得更新" /><IMAGE prompt="不得生成图片" />\';</script><div>实际组件尾部</div></WIDGET>';
  const parsed = parseAssistantOutput(raw);
  assert.equal(parsed.newWidgets.length, 1);
  assert.ok(parsed.newWidgets[0].html.includes('实际组件尾部'));
  assert.ok(parsed.newWidgets[0].html.includes('const end = "</WIDGET>"'));
  assert.deepEqual(parsed.newImages, []);
  assert.deepEqual(parsed.boardOps, []);
  assert.equal(JSON.stringify(state), before, 'raw-text ACT cannot mutate workspace or mood');

  state = freshState();
  const mixed = '<WIDGET title="注释"><!-- </WIDGET><ACT op="forget" q="隔离记忆哨兵" /> --><style>.x::after{content:"</WIDGET><ACT op=\\"mood\\" delta=\\"30\\" />"}</style><div>完整</div></WIDGET><ACT op="mood" delta="1" mood="合法后缀" />';
  const mixedOut = parseAssistantOutput(mixed);
  assert.equal(mixedOut.newWidgets.length, 1);
  assert.ok(mixedOut.newWidgets[0].html.includes('<div>完整</div>'));
  assert.equal(state.affection, 69);
  assert.equal(state.mood, '合法后缀');
  assert.equal(state.characters[0].memoryMd, '隔离记忆哨兵');

  for (const raw of [
    '<WIDGET title="截断"><script>const x="</WIDGET>"; const m=\'<ACT op="forget" q="隔离记忆哨兵" />\';',
    '<WIDGET title="x"><button>ok</button><ACT op="forget" q="隔离记忆哨兵" />'
  ]) {
    state = freshState();
    const snapshot = JSON.stringify(state);
    const unclosed = parseAssistantOutput(raw);
    assert.equal(unclosed.newWidgets.length, 0);
    assert.equal(JSON.stringify(state), snapshot, 'unclosed widget suffix cannot execute ACT');
    assert.ok(unclosed.bubbles.some(b => b.includes('截断')));
  }
  return { parsed: { widgets: parsed.newWidgets.length, images: parsed.newImages.length, boardOps: parsed.boardOps.length } };
});

await check('SN-04 all real static/dynamic IMAGE examples are echo-blocked; genuine prompt remains usable', () => {
  const state = freshState();
  state.messages = [
    { id: 'old-img', role: 'assistant', image: IMAGE_URL, imgPrompt: '旧照片', imgSubject: 'self' },
    { id: 'u', role: 'user', text: '你好' }
  ];
  state.characters[0].messages = state.messages;
  const promptSources = [buildSystemPrompt(), getImagePromptSection(true, imageMod.findLastChatImageInfo(), false)];
  const examples = promptSources.flatMap(text => text.match(/<IMAGE\b[\s\S]*?\/>/g) || []);
  assert.ok(examples.length >= 4, `expected real examples, got ${examples.length}`);
  for (const example of examples) {
    const parsed = parseAssistantOutput(example);
    assert.deepEqual(parsed.newImages, [], `example created an image: ${example.slice(0, 100)}`);
  }
  const real = parseAssistantOutput('<IMAGE mode="t2i" prompt="雨后青石板路与暖色路灯" subject="scene" />');
  assert.equal(real.newImages.length, 1);
  return { examples: examples.length };
});

await check('SN-05 mixed IMAGE/bracket recovery preserves order, deduplicates and caps at three', () => {
  const state = freshState();
  state.messages = [{ id: 'u', role: 'user', text: '再拍三张照片' }];
  state.characters[0].messages = state.messages;
  const parsed = parseAssistantOutput('[你刚才发给对方一张照片：厨房暖光早餐] <IMAGE mode="t2i" prompt="阳台绿植照片" subject="scene" /> [你刚才发给对方一张照片：窗边逆光自拍] <IMAGE mode="t2i" prompt="第四张不应入队" subject="scene" />');
  assert.equal(parsed.newImages.length, 3);
  assert.deepEqual(parsed.newImages.map(img => img.prompt), ['厨房暖光早餐', '阳台绿植照片', '窗边逆光自拍']);
  const duplicate = parseAssistantOutput('<IMAGE prompt="同一个视觉画面" subject="scene" /> [你刚才发给对方一张照片：同一个视觉画面] [你刚才发给对方一张照片：另一个完整画面]');
  assert.equal(duplicate.newImages.length, 2);
  assert.deepEqual(duplicate.newImages.map(img => img.prompt), ['同一个视觉画面', '另一个完整画面']);
  return { parsed: parsed.newImages.map(img => img.prompt) };
});

await check('SN-06 v2 complete logs and skills replace shared hard caps without changing static files', () => {
  const state = freshState();
  const char = state.characters[0];
  const today = todayKey();
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const previousDay = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
  char.dailyLogs = { [today]: '今'.repeat(1180) + 'TODAY_COMPLETE_END',
    [previousDay]: 'YESTERDAY_OMITTED_START' + '昨'.repeat(350) + 'YESTERDAY_COMPLETE_END' };
  char.memoryMd = 'MEMORY_STATIC_SENTINEL';
  state.worldbook = [{ id: 'wb', name: '世界', keys: [], constant: true, enabled: true, scope: 'global', content: '界'.repeat(820) }];
  state.widgets = [{ id: 'w', title: '喝水' }];
  state.widgetStates = { w: { cups: 2 } };
  char.messages = [{ id: 'u', role: 'user', text: '你好' }];
  state.messages = char.messages;
  const prefix = buildSystemPrompt();
  const normal = buildDynamicContextNote(false, null, false);
  const widget = buildDynamicContextNote(true, null, false);
  const both = buildDynamicContextNote(true, null, true, { imageHotWindow: false });
  for (const note of [normal, widget, both]) {
    assert.ok(note.includes('[此刻]') && note.includes('[今日日志]'));
    assert.ok(note.includes(char.dailyLogs[today]), 'today log must remain complete');
    assert.ok(note.includes(char.dailyLogs[previousDay].slice(-300)), 'yesterday tail stays complete');
    assert.ok(!note.includes('YESTERDAY_OMITTED_START'));
    assert.ok(!note.includes('MEMORY_STATIC_SENTINEL'));
    assert.ok(note.includes('[skill:worldbook]') && note.includes('界'.repeat(820)));
    assert.ok(!/<(?:IMAGE|WIDGET)\b[^>]*$/.test(note));
  }
  assert.ok(normal.length > 1100 && !normal.includes('[skill:widget]') && !normal.includes('[skill:photo]'));
  assert.ok(widget.includes('[skill:widget]') && widget.includes('</WIDGET>'));
  assert.ok(both.includes('[skill:widget]') && both.includes('[skill:photo]'));
  assert.ok(both.includes('</WIDGET>') && both.includes('<IMAGE'));
  assert.ok(prefix.includes('MEMORY_STATIC_SENTINEL') && !prefix.includes('TODAY_COMPLETE_END'));
  assert.equal(buildSystemPrompt(), prefix, 'logs and skill pressure cannot change static files');
  for (const worldbookSize of [0, 180, 360, 540, 720, 900]) {
    state.worldbook = [{ id: 'wb-pressure', name: '压力', keys: [], constant: true, enabled: true, scope: 'global', content: '界'.repeat(worldbookSize) }];
    const pressured = buildDynamicContextNote(true, null, true);
    assert.ok(pressured.includes(char.dailyLogs[today]), `worldbook ${worldbookSize} truncated today's log`);
    assert.ok(pressured.includes('[skill:widget]') && pressured.includes('[skill:photo]'));
    assert.ok(pressured.includes('</WIDGET>') && !/<(?:IMAGE|WIDGET)\b[^>]*$/.test(pressured));
  }
  return { lengths: { normal: normal.length, widget: widget.length, both: both.length } };
});

await check('SN-07 intent-gated board cache commits after acceptance and isolates conversation scope', () => {
  const state = freshState();
  state.widgets = [{ id: 'w', title: '喝水' }];
  state.widgetStates = { w: { cups: 3 } };
  state.messages = state.characters[0].messages = [{ id: 'u', role: 'user', text: '你好' }];
  const idle = buildDynamicContextNote(false, null, false);
  assert.ok(!idle.includes('[skill:board]'), 'board changes alone cannot trigger an unrelated skill');
  assert.equal(runtime.lastInjectedBoardSnapshot, '');
  assert.equal(commitCompiledBoardContext(), false);
  state.messages[0].text = '看板上喝了几杯水';
  const included = buildDynamicContextNote(false, null, false);
  assert.ok(included.includes('[skill:board]') && included.includes('今日喝水 3/6 杯'));
  assert.equal(runtime.lastInjectedBoardSnapshot, '', 'compiled output is not accepted yet');
  assert.equal(commitCompiledBoardContext(), true);
  const committed = runtime.lastInjectedBoardSnapshot;
  assert.ok(committed.includes('今日喝水 3/6 杯'));
  const unchanged = buildDynamicContextNote(false, null, false);
  assert.ok(unchanged.includes('今日喝水 3/6 杯'), 'explicit board intent still gets the current facts');
  state.widgetStates = { w: { cups: 4 } };
  const failedTurn = buildDynamicContextNote(false, null, false);
  assert.ok(failedTurn.includes('今日喝水 4/6 杯'));
  const retry = buildDynamicContextNote(false, null, false);
  assert.ok(retry.includes('今日喝水 4/6 杯'), 'unaccepted snapshot must be retried');
  assert.equal(runtime.lastInjectedBoardSnapshot, committed);
  assert.equal(commitCompiledBoardContext(), true);
  const second = structuredClone(state.characters[0]);
  second.id = 'char_same_board';
  second.name = '同看板角色';
  state.characters.push(second);
  buildDynamicContextNote(false, null, false);
  state.activeCharId = second.id;
  state.messages = second.messages;
  assert.equal(commitCompiledBoardContext(), false, 'cannot accept a candidate from the previous character');
  const otherCharacter = buildDynamicContextNote(false, null, false);
  assert.ok(otherCharacter.includes('今日喝水 4/6 杯'));
  assert.equal(runtime.lastInjectedBoardSnapshot, '', 'another character has its own acceptance marker');
  assert.equal(commitCompiledBoardContext(), true);
  buildDynamicContextNote(false, null, false);
  second.activeBranchId = 'branch-b';
  assert.equal(commitCompiledBoardContext(), false, 'cannot accept a candidate from the previous branch');
  const otherBranch = buildDynamicContextNote(false, null, false);
  assert.ok(otherBranch.includes('今日喝水 4/6 杯'));
  assert.equal(runtime.lastInjectedBoardSnapshot, '');
  assert.equal(commitCompiledBoardContext(), true);
  state.widgetStates = {};
  buildDynamicContextNote(false, null, false);
  assert.equal(runtime.lastInjectedBoardSnapshot, '', 'deleted board clears current scope marker');
  return { acceptedCommit: true, scoped: true };
});

await check('SN-12 multimodal text triggers worldbook, image_url/base64 never does', () => {
  const state = freshState();
  state.worldbook = [
    { id: 'text', name: '文字设定', keys: ['雾港'], content: '文字触发完整设定', enabled: true, scope: 'global', priority: 20 },
    { id: 'image', name: '图片设定', keys: ['BASE64_SECRET'], content: '不得由图片触发', enabled: true, scope: 'global', priority: 10 }
  ];
  const content = [
    { type: 'text', text: '我们去雾港看看' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,BASE64_SECRET' } }
  ];
  assert.equal(extractMessageText(content), '我们去雾港看看');
  const multi = buildDynamicContextNote(false, [{ role: 'user', content }], false);
  const plain = buildDynamicContextNote(false, [{ role: 'user', content: '我们去雾港看看' }], false);
  assert.ok(multi.includes('文字触发完整设定'));
  assert.ok(plain.includes('文字触发完整设定'));
  assert.ok(!multi.includes('不得由图片触发'));
  const direct = worldbookMod.buildWorldbookContextSection(state.activeCharId, extractMessageText(content));
  assert.ok(direct.includes('文字设定') && !direct.includes('图片设定'));
  return { matched: ['文字设定'] };
});

await check('SN-02 relative base uses one real origin; evil status_url gets no key, recovery stays closed', async () => {
  freshState('/proxy/v1');
  const created = [];
  globalThis.fetch = async (url, init = {}) => {
    recordRequest(url, init);
    const u = String(url);
    if (u === 'https://evil.test/steal') return jsonResponse({ status: 'RUNNING' });
    if (u.endsWith('/images/generations')) return jsonResponse({ task_id: 'relative-task', status_url: 'https://evil.test/steal' });
    if (u === 'https://app.test/proxy/v1/images/tasks/relative-task') return jsonResponse({ status: 'SUCCEEDED', data: [{ b64_json: IMAGE_B64 }] });
    throw new Error(`unexpected controlled URL ${u}`);
  };
  const output = await generateImageViaOpenAI({ prompt: '相对地址正向', onTaskCreated: info => created.push(info) });
  assert.equal(output, IMAGE_URL);
  assert.equal(requestLog.filter(r => r.url === 'https://evil.test/steal').length, 0);
  assert.ok(created.every(info => info.candidateUrls.every(url => new URL(url).origin === 'https://app.test')));
  const post = requestLog.find(r => r.url === 'https://app.test/proxy/v1/images/generations');
  assert.equal(post.authorization, 'Bearer fake-image-key');
  assert.ok(JSON.parse(post.body).prompt.includes('相对地址'));

  const beforeInvalid = requestLog.length;
  freshState('http://[');
  await assert.rejects(generateImageViaOpenAI({ prompt: '无效地址' }));
  assert.equal(requestLog.length, beforeInvalid);

  const state = freshState('/proxy/v1');
  enablePlaceholder(state, 'recover-ph');
  state.pendingImageTasks = [{ charId: state.activeCharId, placeholderId: 'recover-ph', provider: 'openai', taskId: 'recover', candidateUrls: ['https://evil.test/steal', 'https://app.test/proxy/v1/tasks/recover'], createdAt: Date.now() }];
  globalThis.fetch = async (url, init = {}) => {
    recordRequest(url, init);
    if (String(url) === 'https://app.test/proxy/v1/tasks/recover') return jsonResponse({ data: [{ b64_json: IMAGE_B64 }] });
    if (String(url) === 'https://evil.test/steal') throw new Error('evil origin must not be requested');
    throw new Error(`unexpected recovery URL ${url}`);
  };
  assert.equal(await retryPendingImageTask(state.activeCharId, 'recover-ph', true), true);
  assert.equal(requestLog.filter(r => r.url === 'https://evil.test/steal').length, 0);
  return { requests: requestLog.map(r => ({ url: r.url, authorization: Boolean(r.authorization) })) };
});

await check('SN-02 absolute base positive path and explicitly unknown poll origin fail closed', async () => {
  const reuseState = freshState('/proxy/v1');
  reuseState.settings.baseUrl = 'https://app.test/proxy/v1';
  reuseState.settings.openaiImgApiKey = '';
  reuseState.settings.imgReuseChatKey = true;
  assert.equal(imageMod.getImageApiKey('openai'), 'fake-chat-key');
  freshState('https://absolute.test/v1/');
  globalThis.fetch = async (url, init = {}) => {
    recordRequest(url, init);
    return jsonResponse({ data: [{ b64_json: IMAGE_B64 }] });
  };
  assert.equal(await generateImageViaOpenAI({ prompt: '绝对地址' }), IMAGE_URL);
  assert.equal(requestLog.at(-1).url, 'https://absolute.test/v1/images/generations');
  let hits = 0;
  globalThis.fetch = async () => { hits++; return jsonResponse({ status: 'RUNNING' }); };
  await assert.rejects(pollOpenAIImageTask({ candidateUrls: ['https://evil.test/task'], key: 'fake-image-key', singleShot: true, trustedOrigin: '' }), err => err.isStillPending);
  assert.equal(hits, 0);
});

await check('SN-08 HTTP 200 HTML/bad JSON/{} continue candidates; only valid task narrows preference', async () => {
  freshState();
  const active = [];
  const tried = [];
  globalThis.fetch = async (url, init = {}) => {
    recordRequest(url, init);
    tried.push(String(url));
    if (String(url).endsWith('/html')) return new Response('<html>ok</html>', { status: 200 });
    if (String(url).endsWith('/broken')) return new Response('{broken', { status: 200 });
    if (String(url).endsWith('/empty')) return jsonResponse({});
    return jsonResponse({ task_id: 'real', status: 'RUNNING' });
  };
  await assert.rejects(pollOpenAIImageTask({
    candidateUrls: ['https://image.test/html', 'https://image.test/broken', 'https://image.test/empty', 'https://image.test/valid'],
    key: 'fake-image-key', singleShot: true, trustedOrigin: 'https://image.test', onActiveUrl: url => active.push(url)
  }), err => err.isStillPending);
  assert.equal(tried.length, 4);
  assert.deepEqual(active, ['https://image.test/valid']);
  return { tried, active };
});

await check('SN-09 first-packet real task + bad image stays stalled and recoverable; bare sync id does not', async () => {
  let state = freshState();
  enablePlaceholder(state, 'bad-first');
  globalThis.fetch = async (url, init = {}) => {
    recordRequest(url, init);
    return jsonResponse({ task_id: 'real-bad', status_url: '/v1/tasks/real-bad', data: [{ b64_json: 'bm90IGFuIGltYWdl' }] });
  };
  enqueueImageTask({ charId: state.activeCharId, placeholderId: 'bad-first', prompt: '坏图任务', subject: 'scene', size: '1024x1024' });
  await until(() => runtime.pendingImgCountByChar.get(state.activeCharId) === 0);
  assert.equal(state.pendingImageTasks.length, 1);
  assert.equal(state.pendingImageTasks[0].taskId, 'real-bad');
  assert.equal(state.messages[0].imgStalled, true);
  assert.equal(state.messages[0].image, undefined);
  globalThis.fetch = async (url, init = {}) => {
    recordRequest(url, init);
    return jsonResponse({ status: 'SUCCEEDED', data: [{ b64_json: IMAGE_B64 }] });
  };
  assert.equal(await retryPendingImageTask(state.activeCharId, 'bad-first', true), true);
  assert.equal(state.pendingImageTasks.length, 0);
  assert.ok(state.messages[0].image);

  state = freshState();
  enablePlaceholder(state, 'sync-bad');
  globalThis.fetch = async () => jsonResponse({ id: 'synchronous-response-not-task', data: [{ b64_json: 'bm90IGFuIGltYWdl' }] });
  enqueueImageTask({ charId: state.activeCharId, placeholderId: 'sync-bad', prompt: '同步坏图', subject: 'scene' });
  await until(() => runtime.pendingImgCountByChar.get(state.activeCharId) === 0);
  assert.equal(state.pendingImageTasks.length, 0);
  assert.equal(state.messages.length, 0);
  state = freshState();
  enablePlaceholder(state, 'sync-request-id');
  globalThis.fetch = async () => jsonResponse({ request_id: 'request-only-not-a-task', data: [{ b64_json: 'bm90IGFuIGltYWdl' }] });
  enqueueImageTask({ charId: state.activeCharId, placeholderId: 'sync-request-id', prompt: '同步请求坏图', subject: 'scene' });
  await until(() => runtime.pendingImgCountByChar.get(state.activeCharId) === 0);
  assert.equal(state.pendingImageTasks.length, 0, 'bare request_id must not create a recoverable task');
  assert.equal(state.messages.length, 0);
  return { taskRecovered: true, virtualTaskCreated: false };
});

await check('SN-10 discard aborts an in-flight submission and releases the queue promptly', async () => {
  const state = freshState();
  enablePlaceholder(state, 'cancel-submit');
  let networkSignal = null;
  const startedAt = Date.now();
  globalThis.fetch = (_url, init = {}) => {
    networkSignal = init.signal;
    return new Promise(() => {});
  };
  enqueueImageTask({ charId: state.activeCharId, placeholderId: 'cancel-submit', prompt: '取消提交', subject: 'scene' });
  await until(() => Boolean(networkSignal));
  discardPendingImageTask(state.activeCharId, 'cancel-submit');
  await until(() => runtime.pendingImgCountByChar.get(state.activeCharId) === 0);
  assert.equal(networkSignal.aborted, true);
  assert.ok(Date.now() - startedAt < 500);
  assert.equal(state.messages.length, 0);
});

await check('SN-10 library epoch aborts in-flight work and releases its worker', async () => {
  const state = freshState();
  enablePlaceholder(state, 'epoch-cancel');
  let networkSignal = null;
  const startedAt = Date.now();
  globalThis.fetch = (_url, init = {}) => {
    networkSignal = init.signal;
    return new Promise(() => {});
  };
  enqueueImageTask({ charId: state.activeCharId, placeholderId: 'epoch-cancel', prompt: '换库取消', subject: 'scene' });
  await until(() => Boolean(networkSignal));
  bumpLibraryEpoch();
  await until(() => runtime.pendingImgCountByChar.get(state.activeCharId) === 0);
  assert.equal(networkSignal.aborted, true);
  assert.ok(Date.now() - startedAt < 500);
  assert.equal(state.messages[0].image, undefined);
});

await check('SN-10 AbortSignal/deadline cover JSON body, poll, download and 429 backoff', async () => {
  // Body cancellation works even when a Response-like test double ignores abort internally.
  freshState();
  let controller = new AbortController();
  let reading = false;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: () => { reading = true; return new Promise(() => {}); } });
  let run = generateImageViaOpenAI({ prompt: '正文取消', signal: controller.signal, deadlineAt: Date.now() + 5000 });
  let outcome = run.then(value => ({ value }), error => ({ error }));
  await until(() => reading);
  controller.abort();
  assert.equal((await outcome).error.isCancelled, true);

  // Poll transport receives and observes the same cancellation.
  controller = new AbortController();
  let pollSignal = null;
  globalThis.fetch = (_url, init = {}) => { pollSignal = init.signal; return new Promise(() => {}); };
  run = pollOpenAIImageTask({ candidateUrls: ['https://image.test/v1/tasks/x'], key: 'fake-image-key', singleShot: true, trustedOrigin: 'https://image.test', signal: controller.signal });
  outcome = run.then(value => ({ value }), error => ({ error }));
  await until(() => Boolean(pollSignal));
  controller.abort();
  assert.equal((await outcome).error.isCancelled, true);
  assert.equal(pollSignal.aborted, true);

  // Immediate remote product download is also cancellable.
  freshState();
  controller = new AbortController();
  let downloadSignal = null;
  globalThis.fetch = (url, init = {}) => {
    if (String(url).endsWith('/images/generations')) return Promise.resolve(jsonResponse({ data: [{ url: 'https://image.test/output' }] }));
    downloadSignal = init.signal;
    return new Promise(() => {});
  };
  run = generateImageViaOpenAI({ prompt: '下载取消', signal: controller.signal, deadlineAt: Date.now() + 5000 });
  outcome = run.then(value => ({ value }), error => ({ error }));
  await until(() => Boolean(downloadSignal));
  controller.abort();
  assert.equal((await outcome).error.isCancelled, true);
  assert.equal(downloadSignal.aborted, true);

  // A long final backoff segment ends at the absolute deadline instead of starting an 8s sleep.
  let attempts = 0;
  globalThis.fetch = async () => { attempts++; return new Response('rate limited', { status: 429 }); };
  const started = Date.now();
  await assert.rejects(fetchWith429Backoff('https://image.test/v1/tasks/x', {}, 3, 8000, null, { deadlineAt: Date.now() + 80 }), err => err.isTimeout);
  assert.ok(Date.now() - started < 500);
  assert.equal(attempts, 1);

  // A never-ending first body likewise cannot gain Math.max(8000) beyond its task deadline.
  freshState();
  globalThis.fetch = async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) });
  const deadlineStarted = Date.now();
  await assert.rejects(generateImageViaOpenAI({ prompt: '正文截止', deadlineAt: Date.now() + 70 }), err => err.isTimeout);
  assert.ok(Date.now() - deadlineStarted < 500);
});

await check('SN-11 HTTP 200 protocol failures are not ok; legal empty content remains valid', async () => {
  const cases = [
    ['HTML', new Response('<html>no</html>', { status: 200 })],
    ['bad JSON', new Response('{bad', { status: 200 })],
    ['error', jsonResponse({ error: { message: 'controlled error' } })],
    ['missing choices', jsonResponse({})],
    ['empty choices', jsonResponse({ choices: [] })],
    ['null content', jsonResponse({ choices: [{ message: { content: null } }] })]
  ];
  for (const [name, response] of cases) {
    freshState();
    globalThis.fetch = async () => response;
    const out = await callChatCompletion({ baseUrl: 'https://llm.test/v1', model: 'm', messages: [], timeoutMs: 500 });
    assert.equal(out.ok, false, name);
    assert.equal(out.status, 200, name);
    assert.ok(out.error === 'invalid_json' || out.error === 'invalid_response', name);
  }
  globalThis.fetch = async () => jsonResponse({ choices: [{ message: { content: '' } }] });
  const empty = await callChatCompletion({ baseUrl: 'https://llm.test/v1', model: 'm', messages: [], timeoutMs: 500 });
  assert.equal(empty.ok, true);
  assert.equal(empty.text, '');
});

await check('SN-13 主聊天按响应形状分类，仅可恢复正文异常自动重试一次', async () => {
  const payloads = [
    { payload: { choices: [{ message: { content: { error: 'object-content' } } }] }, code: 'INVALID_RESPONSE', calls: 2 },
    { payload: { choices: [] }, code: 'INVALID_RESPONSE', calls: 1 },
    { payload: { choices: [{ message: { content: null } }] }, code: 'INVALID_RESPONSE', calls: 2 },
    { payload: { choices: [{ message: { content: null, tool_calls: [{ id: 'call_1' }] } }] }, code: 'UNSUPPORTED_RESPONSE', calls: 1 },
    { payload: { choices: [{ message: { content: null, reasoning_content: 'thinking' }, finish_reason: 'length' }] }, code: 'TRUNCATED_RESPONSE', calls: 1 },
    { payload: { choices: [{ message: { content: '', reasoning_content: 'thinking' }, finish_reason: 'length' }] }, code: 'TRUNCATED_RESPONSE', calls: 1 }
  ];
  for (const { payload, code, calls: expectedCalls } of payloads) {
    const state = freshState();
    state.settings.stream = false;
    let calls = 0;
    globalThis.fetch = async (_url, init = {}) => {
      if (String(init?.body || '').includes('主聊天协议探针')) calls++;
      return jsonResponse(payload);
    };
    await assert.rejects(callLiveLLMWithRetry('主聊天协议探针', null, false, false), err => err.code === code);
    assert.equal(calls, expectedCalls);
  }
  for (const fixture of [
    { body: '{bad', contentType: 'application/json' },
    { body: '<html>not-json</html>', contentType: 'text/html' },
    { body: '{bad', contentType: '' }
  ]) {
    const state = freshState();
    state.settings.stream = false;
    globalThis.fetch = async () => new Response(fixture.body, {
      status: 200,
      ...(fixture.contentType ? { headers: { 'Content-Type': fixture.contentType } } : {})
    });
    await assert.rejects(callLiveLLMWithRetry('坏 JSON 探针', null, false, false), err => err.code === 'INVALID_RESPONSE');
  }
});

await check('SN-13 JSON 与 SSE 首次空正文后均能恢复，且只重试一次', async () => {
  for (const stream of [false, true]) {
    const state = freshState();
    state.settings.stream = stream;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) {
        return stream
          ? new Response('data: {"choices":[{"delta":{"content":null},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
          : jsonResponse({ choices: [{ message: { content: null } }] });
      }
      return stream
        ? new Response('data: {"choices":[{"delta":{"content":"已恢复"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
        : jsonResponse({ choices: [{ message: { content: '已恢复' } }] });
    };
    assert.equal(await callLiveLLMWithRetry('恢复探针', null, false, false), '已恢复');
    assert.equal(calls, 2, stream ? 'SSE 首次异常后恢复' : 'JSON 首次异常后恢复');
  }
});

await check('SN-13 SSE 保留 delta 空值回退 message 正文的兼容行为', async () => {
  const state = freshState();
  state.settings.stream = true;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response('data: {"choices":[{"delta":{"content":null},"message":{"content":"兼容正文"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  };
  assert.equal(await callLiveLLMWithRetry('兼容探针', null, false, false), '兼容正文');
  assert.equal(calls, 1);
});

await check('SN-13 用户错误提示按结构、鉴权、限流、上游和网络准确归因', () => {
  const invalid = Object.assign(new Error('content null'), { code: 'INVALID_RESPONSE' });
  assert.match(formatChatErrorMessage(invalid), /格式异常/);
  assert.doesNotMatch(formatChatErrorMessage(invalid), /连不上|检查.*API Key/);
  assert.match(formatChatErrorMessage(Object.assign(new Error('truncated'), { code: 'TRUNCATED_RESPONSE' })), /截断/);
  assert.match(formatChatErrorMessage(Object.assign(new Error('tools'), { code: 'UNSUPPORTED_RESPONSE' })), /不支持/);
  assert.match(formatChatErrorMessage(Object.assign(new Error('unauthorized'), { status: 401 })), /鉴权失败/);
  assert.match(formatChatErrorMessage(Object.assign(new Error('limited'), { status: 429 })), /请求受限/);
  assert.match(formatChatErrorMessage(Object.assign(new Error('upstream'), { status: 503 })), /服务暂时异常/);
  assert.match(formatChatErrorMessage(new TypeError('Failed to fetch')), /接口连不上/);
  assert.match(formatChatErrorMessage(new Error('接口返回异常：受控错误')), /回复失败/);
});

await check('SN-13 TTS rejects JSON and accepts a real MP3 frame header', async () => {
  const state = freshState();
  Object.assign(state.settings, {
    ttsProvider: 'openai', ttsReuseChat: false, ttsBaseUrl: 'https://tts.test/v1',
    ttsApiKey: 'tts-key', ttsModel: 'tts-1', ttsVoice: 'alloy'
  });
  globalThis.fetch = async () => jsonResponse({ error: { message: 'not audio' } });
  const bad = await synthesizeSpeech('错误页不能落盘', { silent: true });
  assert.equal(bad, '');
  const validBytes = readFileSync(join(ROOT, 'scripts/fixtures/valid-tone.mp3'));
  globalThis.fetch = async () => new Response(validBytes.slice(0, 8), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
  const truncated = await synthesizeSpeech('只有帧头不能落盘', { silent: true });
  assert.equal(truncated, '');
  globalThis.fetch = async () => new Response(validBytes, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
  const ref = await synthesizeSpeech('有效帧头', { silent: true });
  assert.ok(ref.startsWith('media:'));
  const saved = await readMediaAsBytesStrict(ref);
  assert.deepEqual([...saved.bytes], [...validBytes]);
});

await check('SN-11 thinking retry commits compatibility cache only after valid protocol success', async () => {
  let state = freshState();
  let calls = 0;
  const bodies = [];
  globalThis.fetch = async (_url, init = {}) => {
    calls++;
    bodies.push(JSON.parse(init.body));
    return calls === 1 ? new Response('thinking unsupported', { status: 400 }) : jsonResponse({});
  };
  let out = await callChatCompletion({ baseUrl: 'https://llm.test/v1', model: 'm', messages: [], timeoutMs: 500 });
  assert.equal(out.ok, false);
  assert.equal(state.nonThinkingModels.length, 0);
  assert.ok(bodies[0].thinking && !bodies[1].thinking);

  state = freshState();
  calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return calls === 1 ? new Response('thinking unsupported', { status: 400 }) : jsonResponse({ choices: [{ message: { content: '' } }] });
  };
  out = await callChatCompletion({ baseUrl: 'https://llm.test/v1', model: 'm', messages: [], timeoutMs: 500 });
  assert.equal(out.ok, true);
  assert.equal(state.nonThinkingModels.length, 1);
  return { invalidRetryMarked: false, validRetryMarked: true };
});

const browserCase = 'Browser: real modules + loopback relative polling + widget raw-text protocol';
if (NODE_ONLY) {
  const reason = '--node-only: all browser assertions deferred to separate browser acceptance';
  results.push({ name: browserCase, skipped: true, reason });
  console.log(`  SKIP ${browserCase}: ${reason}`);
} else await check(browserCase, async () => {
  const { chromium } = await import('../node_modules/playwright-core/index.mjs');
  const browserRequests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = '';
    for await (const chunk of req) body += chunk;
    browserRequests.push({ host: req.headers.host, url: req.url, authorization: req.headers.authorization || '', body, method: req.method });
    if (url.pathname === '/__test') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body></body></html>');
      return;
    }
    if (url.pathname === '/proxy/v1/images/generations' && req.method === 'POST') {
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ task_id: 'browser-task', status_url: `http://localhost:${port}/steal` }));
      return;
    }
    if (url.pathname === '/proxy/v1/images/tasks/browser-task') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'SUCCEEDED', data: [{ b64_json: IMAGE_B64 }] }));
      return;
    }
    if (url.pathname === '/steal') {
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end('{"status":"RUNNING"}');
      return;
    }
    const file = normalize(join(ROOT, decodeURIComponent(url.pathname)));
    if (!file.startsWith(normalize(ROOT))) {
      res.writeHead(403); res.end(); return;
    }
    try {
      const data = readFileSync(file);
      res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404); res.end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  let browser;
  const pageErrors = [];
  const consoleErrors = [];
  const requestFailures = [];
  try {
    browser = await chromium.launch({ executablePath: existsSync(CHROME) ? CHROME : undefined, headless: true, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    // Install unfiltered listeners before navigation, including requests intentionally absent later.
    page.on('pageerror', err => pageErrors.push(String(err)));
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('requestfailed', req => requestFailures.push({ url: req.url(), error: req.failure()?.errorText || '' }));
    await page.goto(`http://127.0.0.1:${port}/__test`);
    const evaluated = await page.evaluate(async imageB64 => {
      const stateMod = await import('/js/state.js');
      const toolsMod = await import('/js/tools.js');
      const imageMod = await import('/js/image-gen.js');
      const { runtime, defaultState } = stateMod;
      const state = defaultState();
      const char = state.characters[0];
      char.messages = [{ id: 'u', role: 'user', text: '给我看组件' }];
      char.memories = [];
      char.sceneStates = [];
      state.activeCharId = char.id;
      state.messages = char.messages;
      state.memories = char.memories;
      state.sceneStates = char.sceneStates;
      Object.assign(state.settings, {
        baseUrl: '/chat/v1', apiKey: 'fake-browser-chat', model: 'fake-chat',
        imgProvider: 'openai', imgReuseChatKey: false, openaiImgApiKey: 'fake-browser-image',
        imgBaseUrl: '/proxy/v1', openaiImgModel: 'fake-image', imgTrigger: 'asked'
      });
      runtime.state = state;
      const raw = '<WIDGET title="浏览器边界"><script>const end="</WIDGET>";const sample=\'<MEMORY key="browser-raw" value="no" /><IMAGE prompt="不得生成" />\';</script><div>完整尾部</div></WIDGET>';
      // v2 统一工具内核接管 <ACT>/<WIDGET>/<IMAGE> 解析
      const parsed = toolsMod.parseAssistantOutput(raw);
      const created = [];
      const image = await imageMod.generateImageViaOpenAI({ prompt: '浏览器相对地址', onTaskCreated: info => created.push(info) });
      return {
        widgets: parsed.newWidgets.length,
        widgetComplete: parsed.newWidgets[0]?.html.includes('完整尾部') || false,
        imagesFromWidget: parsed.newImages.length,
        memoryKeys: state.memories.map(m => m.key),
        image,
        candidates: created.map(info => info.candidateUrls)
      };
    }, IMAGE_B64);
    assert.equal(evaluated.widgets, 1);
    assert.equal(evaluated.widgetComplete, true);
    assert.equal(evaluated.imagesFromWidget, 0);
    assert.deepEqual(evaluated.memoryKeys, []);
    assert.equal(evaluated.image, `data:image/png;base64,${IMAGE_B64}`);
    assert.ok(evaluated.candidates.flat().every(url => new URL(url).origin === `http://127.0.0.1:${port}`));
    assert.equal(browserRequests.filter(r => r.url === '/steal').length, 0);
    const post = browserRequests.find(r => r.url === '/proxy/v1/images/generations');
    assert.equal(post.authorization, 'Bearer fake-browser-image');
    assert.ok(JSON.parse(post.body).prompt.includes('浏览器相对地址'));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(requestFailures, []);
    return { evaluated: { ...evaluated, image: 'validated-data-url' }, requests: browserRequests.filter(r => r.url.startsWith('/proxy')).map(r => ({ url: r.url, authorization: r.authorization, body: r.body })), pageErrors, consoleErrors, requestFailures };
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

globalThis.fetch = originalFetch;
await new Promise(resolve => setTimeout(resolve, 80));
await check('No unexpected unhandled rejection from late abort/timeout cleanup', () => {
  assert.deepEqual(unexpectedRejections, []);
});

const summary = {
  ok: !process.exitCode,
  baseHead: '4ef1cc1802bade384ed93b2a636b5f0b761bfc9a',
  node: NODE,
  chrome: CHROME,
  controlledNetworkOnly: true,
  resultPath: RESULT_PATH,
  modifiedFiles: [
    'js/image-gen.js', 'js/prompt.js', 'js/llm-client.js', 'js/worldbook.js', 'scripts/test-network-v170.mjs'
  ],
  keyFunctions: {
    endpointAndLifecycle: 'normalizeOpenAIImageBase / fetchImageTask / readImageTaskBody / fetchWith429Backoff / discardPendingImageTask',
    imageProtocol: 'generateImageViaOpenAI / pollOpenAIImageTask / extractOpenAIImageResult',
    promptProtocol: 'parseAssistantOutput / buildDynamicContextNote / extractMessageText',
    llmProtocol: 'callChatCompletion'
  },
  mode: NODE_ONLY ? 'node-only' : 'node-and-browser',
  unresolvedWithinSn02ToSn12: results.filter(r => r.ok === false).map(r => r.name),
  passed: results.filter(r => r.ok === true).length,
  failed: results.filter(r => r.ok === false).length,
  skipped: results.filter(r => r.skipped).length,
  results,
  requestLog,
  unexpectedRejections
};
mkdirSync(dirname(RESULT_PATH), { recursive: true });
writeFileSync(RESULT_PATH, JSON.stringify(summary, null, 2));
console.log(`\nnetwork repair: ${summary.passed} passed / ${summary.failed} failed / ${summary.skipped} SKIP; result=${RESULT_PATH}`);
process.exit(process.exitCode || 0);
