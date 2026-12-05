// Roomi v1.1.0 专项冒烟测试（smoke-v）
// 覆盖改动文档 v4 的全部真缺口与收紧后的边界。
// 运行：node smoke/smoke-v.mjs
import { existsSync, readFileSync } from 'node:fs';
import check from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// 动态 import 需要 file:// URL（Windows 下裸绝对路径会被当作 c: 协议）
const modUrl = (rel) => pathToFileURL(join(ROOT, rel)).href;
// T01: 统一将源码按 LF 读入做静态匹配，消除 Windows CRLF 检出时的假失败
const readLf = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

// ---- Node 环境浏览器 shim（模块导入期与运行期所需的最小 DOM 面）----
const IMAGE_FIXTURE_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPg8bz7HwADyQIy1wYouQAAAABJRU5ErkJggg==';
// Node 只识别经过浏览器解码验证的夹具，不能把任意字节视为有效图片。
globalThis.createImageBitmap = async blob => {
  if (Buffer.from(await blob.arrayBuffer()).toString('base64') !== IMAGE_FIXTURE_B64) throw new Error('无效的图片测试夹具');
  return { width: 1, height: 1, close() {} };
};
const noop = () => {};
const stubEl = () => ({
  classList: { add: noop, remove: noop, toggle: noop },
  style: {},
  dataset: {},
  textContent: '',
  innerHTML: '',
  appendChild: noop,
  addEventListener: noop,
  setAttribute: noop,
  removeAttribute: noop,
  querySelector: () => null,
  querySelectorAll: () => [],
  onclick: null
});
globalThis.document = {
  getElementById: () => stubEl(),
  createElement: () => stubEl(),
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: noop,
  removeEventListener: noop,
  hidden: false,
  visibilityState: 'visible',
  body: { appendChild: noop }
};
globalThis.window = { Capacitor: undefined, addEventListener: noop, open: noop };
globalThis.localStorage = {
  _m: new Map(),
  getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
  setItem(k, v) { this._m.set(k, String(v)); },
  removeItem(k) { this._m.delete(k); }
};
try { Object.defineProperty(globalThis, 'navigator', { value: globalThis.navigator || { userAgent: 'node-smoke' }, configurable: true }); } catch {}

let passed = 0;
let failed = 0;
const failures = [];
function assert(cond, name) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; failures.push(name); console.error(`  ✗ ${name}`); }
}
function section(title) { console.log(`\n== ${title} ==`); }

// ---- 导入被测模块（导入本身即校验 import/export 完整性）----
const {
  runtime, defaultState, normalizeState, makeCharacterCard,
  updateImgCompatEntry, getImgCompatEntry, getModelEndpointKey,
  normalizeImgCustomSize,
  scheduleSave, flushSaveNow, cancelPendingSavesAndWait,
  getEffectiveChatConfig
} = await import(modUrl('js/state.js'));
const { summarizeWidgetBoardForContext } = await import(modUrl('js/widget-context.js'));
const { extractSseLinesWithDone } = await import(modUrl('js/llm.js'));
const { createGroupChat, deleteGroupChat, selectGroupSpeakers } = await import(modUrl('js/group-chat.js'));
const {
  STRICT_EDIT_RE, VISUAL_DELTA_RE, HOT_WINDOW_TWEAK_RE, PURE_PRAISE_RE,
  detectPromptIntents, buildDynamicContextNote,
  buildSystemPrompt, stripThinkingTags, buildConversationHistory
} = await import(modUrl('js/prompt.js'));
const { parseAssistantOutput, stripToolTags, extractLookupRequest, lookupLocalContent, forgetByKeyword } = await import(modUrl('js/tools.js'));
const { curateCharacter, acceptMemoryProposal, undoMemoryMerge, getLastCuratedMsgId } = await import(modUrl('js/curator.js'));
const { todayKey } = await import(modUrl('js/utils.js'));
const {
  isImageGenReady, getImagePromptSection, findLastChatImageInfo,
  resolveImagePromptLang, generateImageViaOpenAI, EDIT_PROMPT_PREFIX, EDIT_PROMPT_PREFIX_EN,
  getImageApiKey
} = await import(modUrl('js/image-gen.js'));

function freshState() {
  runtime.state = defaultState();
  return runtime.state;
}
function setMsg(m) { runtime.state.messages = m; }
// v1.2.0 Stage A：把动态上下文按 [区块名] 切开，便于逐块断言
const CONTEXT_BLOCK_ORDER = ['此刻', '今日日志', 'skill:photo', 'skill:widget', 'skill:board', 'skill:worldbook'];
function ctxBlockMap(note) {
  const map = new Map();
  for (const part of String(note || '').split(/\n\n(?=\[)/)) {
    const m = part.match(/^\[([^\]\n]+)\]\n?([\s\S]*)$/);
    if (m) map.set(m[1], m[2]);
  }
  return map;
}
function ctxBlock(note, name) { return ctxBlockMap(note).get(name) || ''; }
function ctxBlockNames(note) { return [...ctxBlockMap(note).keys()]; }

// ============ 0. 版本号校验 ============
section('版本号');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const backupSrc = readFileSync(join(ROOT, 'js/backup.js'), 'utf8');
assert(/^\d+\.\d+\.\d+$/.test(pkg.version), 'package.json version is semver');
assert(backupSrc.includes(`APP_VERSION = '${pkg.version}'`), 'backup.js APP_VERSION matches package.json');
assert(/STATE_VERSION = 16/.test(readFileSync(join(ROOT, 'js/state.js'), 'utf8')), 'state.js STATE_VERSION === 16');

// ============ N05/N09/N10/N11 真实行为回归（全部合成，不访问服务） ============
section('N05/N09/N10/N11 SSE 与 widget 隔离行为回归');
{
  const beforePassed = passed;
  const beforeFailed = failed;
  const { callLiveLLM, callLiveLLMWithRetry, extractSseLines } = await import(modUrl('js/llm.js'));
  const { todayKey } = await import(modUrl('js/utils.js'));
  const regression = async (name, run) => {
    let error;
    try { await run(); } catch (err) { error = err; }
    assert(!error, name);
    if (error) console.error(`    ${error.message}`);
  };
  const controls = quote => `<ACT op=${quote}forget${quote} q=${quote}隔离记忆${quote}/>`
    + `<ACT op=${quote}mood${quote} delta=${quote}-20${quote} mood=${quote}不能写入${quote}/>`
    + `<ACT op=${quote}board${quote} action=${quote}todo_add${quote} text=${quote}不能入队${quote}/>`
    + `<IMAGE prompt=${quote}a quiet mountain lake${quote}/>`;
  const parseIsolated = raw => {
    const st = freshState();
    st.messages = [{ role: 'user', text: '给我看组件' }];
    st.characters[0].memoryMd = '隔离记忆：不能被组件示例删除';
    const snapshot = JSON.stringify(st);
    const out = parseAssistantOutput(raw);
    check.equal(JSON.stringify(st), snapshot, 'widget 属性/正文中的宿主控制不得修改状态');
    check.deepEqual(out.boardOps, []);
    check.deepEqual(out.newImages, []);
    return out;
  };
  for (const quote of ['"', "'"]) {
    const innerQuote = quote === '"' ? "'" : '"';
    for (const padding of ['', 'x'.repeat(300)]) {
      await regression(`N10 ${quote} 引号未闭合（前置 ${padding.length} 字）至 EOF 隔离所有控制`, () => {
        const out = parseIsolated(`前文<widget title=${quote}${padding}属性 > ${controls(innerQuote)}\\`);
        check.equal(out.newWidgets.length, 0);
        check(out.bubbles.some(b => b.includes('截断')));
        check(out.bubbles.join('').includes('前文'));
        check(!out.bubbles.join('').includes('不能写入'));
      });
    }
    await regression(`N11 ${quote} 引号前尾反斜杠不转义，属性内 > 与正文控制仍隔离`, () => {
      const title = '路径 > C:\\';
      const out = parseIsolated(`前文<widget title=${quote}${title}${quote} height=${quote}240${quote}><div>${controls(innerQuote)}</div></widget>后文`);
      check.equal(out.newWidgets.length, 1);
      check.equal(out.newWidgets[0].title, title);
      check.equal(out.newWidgets[0].height, 240);
      check(out.newWidgets[0].html.includes('<ACT'));
      check.equal(out.bubbles.join(''), '前文后文');
    });
    await regression(`N11 ${quote} 尾反斜杠合法示例与真实组件混排保持原文`, () => {
      const example = `<widget title=${quote}路径\\${quote}>`;
      const out = parseIsolated(`示例 ${example} 是开标签。<widget title=${quote}真组件${quote}><div>OK</div></widget>尾文`);
      check.equal(out.newWidgets.length, 1);
      check.equal(out.newWidgets[0].title, '真组件');
      check.equal(out.bubbles.join(''), `示例 ${example} 是开标签。尾文`);
    });
  }
  const delta = content => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`;
  const multiline = ['data: {', 'data: "choices": [', 'data: {"delta":', 'data: {"content":"你好"}}]}'];
  await regression('N05 helper 多行 data 按 LF 累计，兼容无空行完整 JSON + DONE', () => {
    const chunks = [];
    const result = extractSseLinesWithDone([
      ': comment', 'event: message', ...multiline, '', delta('世界'), 'data: [DONE]', delta('不得输出')
    ], chunk => chunks.push(chunk));
    check.deepEqual(result, { acc: '你好世界', done: true });
    check.deepEqual(chunks, ['你好', '世界']);
    check.equal(extractSseLines(multiline), '你好');
  });
  await regression('N05 data 间必须保留 LF，畸形事件不污染下一事件', () => {
    const invalid = ['data: {"choices":[{"delta":{"content":"错', 'data: 误"}}]}', ''];
    check.equal(extractSseLines([...invalid, delta('正确'), '']), '正确');
  });
  await regression('N05 helper 多行 error 必须抛出而非吞掉', () => {
    check.throws(() => extractSseLines(['data: {"error":', 'data: {"message":"synthetic failure"}}', '']), /流式接口返回异常.*synthetic failure/);
  });
  const largeEvent = ['data: {', ...Array(33).fill('data: ' + ' '.repeat(65536)), 'data: }'];
  await regression('N05 helper 累计事件缓冲不能靠拆行空白绕过', () => {
    check.throws(() => extractSseLines(largeEvent), /缓冲.*上限/);
  });
  await regression('N05 helper 累计正文不能靠连续完整 JSON 绕过', () => {
    check.throws(() => extractSseLines(Array(9).fill(delta('x'.repeat(65536)))), /正文.*上限/);
  });

  const encoder = new TextEncoder();
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const savedCapacitor = window.Capacitor;
  const savedAbort = runtime.activeAbortController;
  const savedStop = runtime.replyAbortRequested;
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  // 每次创建独立角色并清空临时态，避免无关上下文污染合成回归。
  const setupChat = () => {
    const st = freshState();
    st.settings.baseUrl = 'https://synthetic.invalid/v1';
    st.settings.model = 'synthetic-chat';
    st.settings.apiKey = 'synthetic-key';
    st.settings.stream = true;
    st.settings.nativeStream = true;
    runtime.activeAbortController = null;
    runtime.replyAbortRequested = false;
    return st;
  };
  const runReader = async (parts, options = {}) => {
    setupChat();
    let calls = 0, reads = 0, cancels = 0, index = 0;
    let controller;
    let releaseCancel;
    const rejectedBefore = unhandled.length;
    const progress = [];
    const body = new ReadableStream({
      start(c) { controller = c; },
      pull(c) {
        if (index < parts.length) {
          const part = parts[index++];
          c.enqueue(typeof part === 'string' ? encoder.encode(part) : part);
        } else if (options.abort) {
          runtime.replyAbortRequested = true;
          runtime.activeAbortController.abort();
        } else if (!options.keepOpen) c.close();
      },
      cancel() {
        cancels++;
        if (options.cancelReject) return Promise.reject(new Error('synthetic cancel rejection'));
        if (options.cancelPending) return new Promise(resolve => { releaseCancel = resolve; });
      }
    }, { highWaterMark: 0 });
    globalThis.fetch = async (url, init) => {
      calls++;
      check.equal(String(url), 'https://synthetic.invalid/v1/chat/completions');
      check.equal(JSON.parse(init.body).stream, true, '不应误分流到后台请求或非流式重试');
      init.signal.addEventListener('abort', () => controller.error(new DOMException('synthetic stop', 'AbortError')), { once: true });
      return { ok: true, headers: new Headers({ 'content-type': 'text/event-stream' }), body: {
        getReader() {
          const reader = body.getReader();
          return { read() { reads++; return reader.read(); }, cancel() { return reader.cancel(); } };
        }
      } };
    };
    if (options.timeout) {
      globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 140000 || ms === 75000 ? 5 : ms, ...args);
    }
    let watchdog;
    let text, error;
    try {
      const invoke = options.retry ? callLiveLLMWithRetry : callLiveLLM;
      text = await Promise.race([
        invoke('普通聊天', value => progress.push(value)),
        new Promise((_, reject) => { watchdog = realSetTimeout(() => {
          reject(new Error('synthetic watchdog: response did not settle'));
          releaseCancel?.();
          controller.error(new Error('synthetic watchdog cleanup'));
        }, 800); })
      ]);
    } catch (err) { error = err; }
    finally {
      clearTimeout(watchdog);
      globalThis.setTimeout = realSetTimeout;
      globalThis.fetch = realFetch;
    }
    await new Promise(resolve => setImmediate(resolve));
    return { text, error, progress, calls, reads, cancels, unhandled: unhandled.slice(rejectedBefore) };
  };
  try {
    await regression('N05 reader 跨 chunk 多行事件 / UTF-8 / CRLF，DONE 后保持连接也立即结束', async () => {
      const wire = encoder.encode(multiline.join('\r\n') + '\r\n\r\n' + delta('世界') + '\r\ndata: [DONE]\r\n' + delta('不得输出') + '\r\n');
      const doneEnd = encoder.encode(multiline.join('\r\n') + '\r\n\r\n' + delta('世界') + '\r\ndata: [DONE]\r').length;
      const out = await runReader([...wire].map(byte => Uint8Array.of(byte)), { keepOpen: true });
      check.ifError(out.error);
      check.equal(out.text, '你好世界');
      check.equal(out.progress.at(-1), out.text);
      check(out.reads <= doneEnd + 1, 'DONE 后不得继续等待读取');
      check.equal(out.cancels, 1);
      check.equal(out.calls, 1);
    });
    for (const [name, parts, expected] of [
      ['无换行尾行', [delta('尾部你好')], '尾部你好'],
      ['无空行多行事件', [multiline.slice(0, 2).join('\n') + '\n', multiline.slice(2).join('\n')], '你好'],
      ['decoder EOF flush', [encoder.encode(delta('完整') + '\n'), Uint8Array.of(0xe4, 0xbd)], '完整']
    ]) {
      await regression(`N05 reader transport EOF flush：${name}`, async () => {
        const out = await runReader(parts);
        check.ifError(out.error);
        check.equal(out.text, expected);
        check.equal(out.progress.at(-1), expected);
        check.equal(out.calls, 1);
      });
    }
    await regression('N05 reader EOF 无换行多行 error 仍抛出', async () => {
      const out = await runReader(['data: {"error":\n', 'data: {"message":"reader failure"}}']);
      check.match(out.error?.message || '', /流式接口返回异常.*reader failure/);
    });
    await regression('N05 reader 累计事件缓冲不能靠跨 chunk 拆行绕过', async () => {
      const out = await runReader(largeEvent.map(line => line + '\n'));
      check.match(out.error?.message || '', /缓冲.*上限/);
      check.equal(out.cancels, 1);
    });
    await regression('N05 reader EOF 正文总上限不能靠尾行绕过', async () => {
      const line = delta('x'.repeat(65536));
      const out = await runReader([...Array(8).fill(line + '\n'), line]);
      check.match(out.error?.message || '', /正文.*上限/);
    });
    await regression('N05 非流式 SSE fallback 与 helper 一致支持多行和 DONE', async () => {
      const st = setupChat();
      st.settings.stream = false;
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return { ok: true, headers: new Headers({ 'content-type': 'text/event-stream' }), text: async () => multiline.join('\r\n') + '\r\ndata: [DONE]\r\n' + delta('不得输出') };
      };
      try { check.equal(await callLiveLLM('普通聊天'), '你好'); check.equal(calls, 1); }
      finally { globalThis.fetch = realFetch; }
    });
    await regression('N09 DONE 不等待永不 resolve 的 cancel promise', async () => {
      const out = await runReader([delta('结束') + '\ndata: [DONE]\n'], { keepOpen: true, cancelPending: true });
      check.ifError(out.error);
      check.equal(out.text, '结束');
      check.equal(out.cancels, 1);
    });
    await regression('N09 流式 error 的 cancel rejection 局部消费，不覆盖原错误', async () => {
      const out = await runReader(['data: {"error":{"message":"original failure"}}\n'], { cancelReject: true });
      check.match(out.error?.message || '', /流式接口返回异常.*original failure/);
      check.equal(out.cancels, 1);
      check.deepEqual(out.unhandled, []);
    });
    window.Capacitor = { isNativePlatform: () => true };
    await regression('N09 超时保留 TimeoutError、不重试、cancel rejection 不泄漏', async () => {
      const out = await runReader([], { keepOpen: true, timeout: true, cancelReject: true, retry: true });
      check.equal(out.error?.name, 'TimeoutError');
      check.equal(out.error?.isTimeout, true);
      check.equal(out.calls, 1);
      check.equal(out.cancels, 1);
      check.deepEqual(out.unhandled, []);
    });
    await regression('N09 Stop 保留 AbortError、不重试、errored reader cancel 不泄漏', async () => {
      const out = await runReader([], { abort: true, retry: true });
      check.equal(out.error?.name, 'AbortError');
      check.equal(out.calls, 1);
      check.deepEqual(out.unhandled, []);
    });
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    window.Capacitor = savedCapacitor;
    runtime.activeAbortController = savedAbort;
    runtime.replyAbortRequested = savedStop;
    process.removeListener('unhandledRejection', onUnhandled);
    freshState();
  }
  console.log(`N05/N09/N10/N11 行为回归：${passed - beforePassed} 通过 / ${failed - beforeFailed} 失败`);
}

// ============ B1 两条核心正则独立断言 ============
section('B1 HOT_WINDOW_TWEAK_RE / PURE_PRAISE_RE 独立断言');
for (const hit of ['把灯调暗一点', '把灯调暗点', '笑一个', '加副眼镜', '把眼镜摘掉', '头发染成金色']) {
  assert(HOT_WINDOW_TWEAK_RE.test(hit), `TWEAK 命中「${hit}」`);
}
for (const miss of ['换个话题聊聊', '改天再说', '时光真好', '笑得好好看', '这光真好看', '好好看啊！']) {
  assert(!HOT_WINDOW_TWEAK_RE.test(miss), `TWEAK 不命中「${miss}」`);
}
for (const hit of ['好好看啊！', '笑得好好看', '这光真好看，爱了！', '真美呀']) {
  assert(PURE_PRAISE_RE.test(hit), `PRAISE 命中「${hit}」`);
}
for (const miss of ['好好看啊，把灯调暗一点', '笑得好好看，再来一张']) {
  assert(!PURE_PRAISE_RE.test(miss), `PRAISE 不命中「${miss}」`);
}

// ============ B1 热窗集成校验（needImage 门控） ============
section('B1 热窗集成校验');
{
  const st = freshState();
  st.settings.imgProvider = 'openai';
  st.settings.openaiImgApiKey = 'sk-test';
  st.settings.imgBaseUrl = 'https://relay.example.com/v1';
  st.settings.openaiImgModel = 'qwen-image-test';
  st.settings.imgTrigger = 'asked';
  st.apiKey = 'sk-chat';
  setMsg([
    { id: 'u1', role: 'user', text: '发张自拍看看', createdAt: 1 },
    { id: 'a1', role: 'assistant', image: 'data:image/png;base64,AAAA', imgPrompt: '卧室自拍，白色毛衣', imgSubject: 'self', createdAt: 2 },
    { id: 'u2', role: 'user', text: 'PLACEHOLDER', createdAt: 3 }
  ]);
  for (const [txt, expect, name] of [
    ['把灯调暗一点', true, '热窗「把灯调暗一点」→ needImage true'],
    ['笑一个', true, '热窗「笑一个」→ needImage true'],
    ['加副眼镜', true, '热窗「加副眼镜」→ needImage true'],
    ['好好看啊！', false, '热窗「好好看啊！」→ needImage false'],
    ['换个话题聊聊', false, '热窗「换个话题聊聊」→ needImage false'],
    ['笑得好好看', false, '热窗「笑得好好看」→ needImage false'],
    ['这光真好看', false, '热窗「这光真好看」→ needImage false']
  ]) {
    st.messages[2].text = txt;
    const intents = detectPromptIntents([], '');
    assert(intents.needImage === expect, name);
  }
  // 非热窗期：最近 4 条无图 → 弱信号不触发
  setMsg([
    { id: 'a0', role: 'assistant', text: '嗯嗯', createdAt: 0 },
    { id: 'u0', role: 'user', text: '把灯调暗一点', createdAt: 1 }
  ]);
  assert(detectPromptIntents([], '').needImage === false, '非热窗期弱信号不触发 needImage');
}

// ============ B1 防失忆快照 findLastChatImageInfo ============
section('B1 findLastChatImageInfo 防失忆快照');
{
  const st = freshState();
  setMsg([
    { id: 'm0', role: 'user', text: '拍一张', createdAt: 1 },
    { id: 'm1', role: 'assistant', image: 'data:image/png;base64,BB1', imgPrompt: '白毛衣卧室自拍，暖黄台灯', imgSubject: 'self', imgIsEdit: false, createdAt: 2 },
    { id: 'm2', role: 'assistant', image: 'data:image/png;base64,BB2', imgPrompt: '基于参考图进行局部修改，保持原图人物五官、发型、主体与构图不变，只修改：黑衬衫换深紫色', imgSubject: 'self', imgIsEdit: true, createdAt: 3 },
    { id: 'u9', role: 'user', text: '再把灯调暗点', createdAt: 4 }
  ]);
  const info = findLastChatImageInfo();
  assert(info && info.isEdit === true, '识别最近一张为编辑图');
  assert(info.summary.includes('白毛衣卧室自拍') && info.summary.includes('最近修改') && info.summary.includes('黑衬衫换深紫色'), '连改后 summary 保留底图关键描述 + 最近改动');
  assert([...info.summary].length <= 110, 'summary 总长 ≤ 110 字');
  assert(info.turnsAgo === 1 && info.msgsAgo === 1, 'msgsAgo / turnsAgo 计算正确');
  assert(info.isUserRef === false && info.imgSubject === 'self', 'subject / isUserRef 元信息正确');
  // 底图无摘要（用户上传图）时，输出不得以「；最近修改」开头
  setMsg([
    { id: 'uImg', role: 'user', image: 'data:image/png;base64,USERREF', imgPrompt: '', createdAt: 1 },
    { id: 'aEdit', role: 'assistant', image: 'data:image/png;base64,EDIT1', imgPrompt: '基于参考图进行局部修改，保持原图人物五官、发型、主体与构图不变，只修改：外套换成浅蓝色', imgIsEdit: true, createdAt: 2 }
  ]);
  const info2 = findLastChatImageInfo();
  assert(info2 && info2.summary.startsWith('最近修改：'), '底图为用户上传图（无摘要）时直接输出最近修改');
  assert(!info2.summary.startsWith('；'), '底图摘要为空时无前导分号');
}

// ============ B1/B2 ref="last" 分层门控 ============
section('B1 ref="last" 分层门控（parseAssistantOutput）');
{
  const st = freshState();
  st.settings.imgProvider = 'openai';
  st.settings.openaiImgApiKey = 'sk-test';
  st.settings.imgBaseUrl = 'https://relay.example.com/v1';
  st.settings.openaiImgModel = 'qwen-image-test';
  st.settings.imgTrigger = 'asked';
  // 非热窗期：「晚饭换成火锅，拍张火锅照片」不强补 ref="last"
  setMsg([
    { id: 'a1', role: 'assistant', image: 'data:image/png;base64,CC1', imgPrompt: '厨房自拍', imgSubject: 'self', imgIsEdit: false, createdAt: 1 },
    { id: 'a2', role: 'assistant', text: '好呀', createdAt: 2 },
    { id: 'u1', role: 'user', text: '晚饭换成火锅，拍张火锅照片', createdAt: 3 }
  ]);
  let out = parseAssistantOutput('来啦 <IMAGE prompt="番茄鸡蛋面" subject="scene"/>');
  assert(out.newImages.length === 1 && out.newImages[0].ref === '', '非热窗「晚饭换成火锅」不补 ref="last"');
  // 非热窗 + 严格改图词：自动补 ref="last"
  st.messages[2].text = '把这张图的背景换成海边，改图一下';
  out = parseAssistantOutput('好 <IMAGE prompt="只修改背景为海边" subject="self"/>');
  assert(out.newImages[0].ref === 'last', '非热窗命中 STRICT_EDIT_RE 自动补 ref="last"');
  // 热窗期：单轮 2 张图（第 1 张显式改图 + 第 2 张 scene 夜景）→ 门控不把 ref 塞给第 2 张
  setMsg([
    { id: 'a1', role: 'assistant', image: 'data:image/png;base64,CC1', imgPrompt: '灰沙发黑衬衫自拍', imgSubject: 'self', imgIsEdit: false, createdAt: 1 },
    { id: 'u1', role: 'user', text: '衣服换成紫色', createdAt: 2 }
  ]);
  out = parseAssistantOutput('马上 <IMAGE change="黑衬衫换深紫色" keep="人物五官、长卷发、表情、坐姿" mode="edit" ref="last"/> <IMAGE prompt="窗外城市夜景霓虹" subject="scene"/>');
  assert(out.newImages.length === 2, '单轮 2 张图都解析');
  assert(out.newImages[0].ref === 'last' && out.newImages[0].isDeltaPrompt === true, '第 1 张显式改图保留 ref 且合成 Delta 指令');
  assert(out.newImages[1].ref === '' && out.newImages[1].subject === 'scene', '第 2 张夜景图不被塞 ref="last"');
  assert(!out.newImages[0].prompt.includes('窗外'), 'Delta 合成不串台');
  // 「换个地方重拍一张」→ 强置 ref === ''
  st.messages[1].text = '换个地方重拍一张';
  out = parseAssistantOutput('好 <IMAGE prompt="阳台逆光回眸" ref="last" subject="self"/>');
  assert(out.newImages[0].ref === '', 'NEW_SHOT_INTENT 强置 ref === \'\'');
  // 热窗 + 纯夸奖：模型擅自写 ref="last" 也被强制置空
  setMsg([
    { id: 'a1', role: 'assistant', image: 'data:image/png;base64,CC1', imgPrompt: '灰沙发自拍', imgSubject: 'self', imgIsEdit: false, createdAt: 1 },
    { id: 'u1', role: 'user', text: '好好看啊！', createdAt: 2 }
  ]);
  out = parseAssistantOutput('嘿嘿 <IMAGE prompt="灰沙发自拍" ref="last" subject="self"/>');
  assert(out.newImages[0].ref === '', '热窗纯夸奖否决模型擅自 ref="last"');
  // 旧格式完全兼容：prompt + ref="last" + 改图词 → 原样生效
  st.messages[1].text = '帮我把这张图修图一下，衣服换成蓝色';
  out = parseAssistantOutput('<IMAGE prompt="保持原图人物五官不变，衣服换成蓝色" ref="last" subject="self"/>');
  assert(out.newImages[0].ref === 'last' && out.newImages[0].isDeltaPrompt === false, '旧 <IMAGE prompt ref="last"> 格式 100% 兼容');
}

// ============ B2 严格 Delta 语法与防叠前缀 ============
section('B2 严格 Delta / styleAnchor 门控 / 防叠前缀');
{
  const st = freshState();
  st.settings.imgProvider = 'openai';
  st.settings.openaiImgApiKey = 'sk';
  st.settings.imgBaseUrl = 'https://relay.example.com/v1';
  st.settings.openaiImgModel = 'qwen-image';
  st.settings.imgEditModel = '';
  st.settings.imgTrigger = 'asked';
  setMsg([
    { id: 'a1', role: 'assistant', image: 'data:image/png;base64,DD1', imgPrompt: '黑衬衫灰沙发暖黄落地灯', imgSubject: 'self', imgIsEdit: false, createdAt: 1 },
    { id: 'u1', role: 'user', text: '改图：黑衬衫换深紫色', createdAt: 2 }
  ]);
  const out = parseAssistantOutput('<IMAGE change="黑衬衫换深紫色" keep="人物五官、长卷发、表情、坐姿、黑丝袜、灰色沙发与暖黄落地灯背景" mode="edit" ref="last"/>');
  assert(out.newImages.length === 1 && out.newImages[0].isDeltaPrompt === true, 'Delta 标签解析并标记 isDeltaPrompt');
  const p = out.newImages[0].prompt;
  assert(p.includes('黑衬衫换深紫色') && p.includes('保持') && p.includes('不变'), 'Delta 合成结构化编辑指令');
  assert((p.match(/基于参考图进行局部修改/g) || []).length === 1, '编辑前缀只出现 1 层（不叠层）');
  assert(/保持[\s\S]{0,140}?不变/.test(p), '放宽后的保持指令窗口可命中（enqueue 不再二次套前缀）');
  // 仅写 mode="edit" change 未写 ref，且用户未命中强改图词 → 不自动补 ref
  setMsg([
    { id: 'a1', role: 'assistant', image: 'data:image/png;base64,DD1', imgPrompt: '自拍', imgSubject: 'self', imgIsEdit: false, createdAt: 1 },
    { id: 'u1', role: 'user', text: '你好呀', createdAt: 2 }
  ]);
  const out2 = parseAssistantOutput('<IMAGE change="黑衬衫换深紫色" mode="edit"/>');
  assert(out2.newImages.length === 0, '漏写 ref 的 change-only 标签不被隐式补 ref（且不误生图）');
  // styleAnchor 门控静态断言：普通改图绝不追加 styleAnchor（定妆参考图身份一致生成可保留）
  const igSrc = readFileSync(join(ROOT, 'js/image-gen.js'), 'utf8');
  assert(/!\s*isNonIdentityEdit && styleAnchor/.test(igSrc), 'styleAnchor 已对普通改图禁用、定妆参考图保留');
  assert(/404 \|\| res\.status === 405 \|\| res\.status === 415 \|\| res\.status === 501/.test(igSrc), 'HTTP 415 已纳入 JSON 回退状态码集合');
  assert(/基于参考图进行局部修改，保持原图人物五官/.test(igSrc.replace(/^[\s\S]*?EDIT_PROMPT_PREFIX = /, '')) || igSrc.includes("EDIT_PROMPT_PREFIX = '基于参考图进行局部修改，保持原图人物五官、发型、主体与构图不变，只修改：'"), 'L75 区既有 EDIT_PROMPT_PREFIX 文案原样保留');
  assert(igSrc.includes('干净有纵深的场景层次') && igSrc.includes('清晰眼神光'), '文生图美学更新为高质感自然摄影引导');
  assert(igSrc.includes('严禁写“眼里满是委屈/带着思念”等抽象心理词'), 'B3 禁抽象心理词增量已补');
  assert(igSrc.includes('第一人称 POV 拍静物'), 'B3 subject="scene" 第一人称 POV 已明确');
}

// ============ v2 文档底座取代节奏/语感/余温 ==========
section('v2 SOUL / USER / MEMORY 静态前缀与 ACT 心情');
{
  const st = freshState(), char = st.characters[0];
  char.soulMd = '## 我是谁\n林澈，人设哨兵。\n## 语言指纹与边界\n称呼宝宝，不列清单。\n## 说话示范\n回来啦，饭在锅里。';
  char.memoryMd = '记忆哨兵：对方不喝加糖咖啡。';
  st.settings.userMd = '用户哨兵：小满，怕冷。';
  char.dailyLogs = { [todayKey()]: '日志哨兵：今天散步。' };
  const before = buildSystemPrompt();
  for (const [file, body] of [['SOUL.md', char.soulMd], ['USER.md', st.settings.userMd], ['MEMORY.md', char.memoryMd]]) {
    assert(before.includes('<file name="' + file + '">') && before.includes(body), file + ' 正文完整注入静态前缀');
  }
  assert(!before.includes('日志哨兵'), '日志不注入静态前缀');
  st.affection = 50;
  parseAssistantOutput('<ACT op="mood" delta="+1.6" mood="开心" />好呀');
  assert(Number.isInteger(st.affection) && st.affection === 52 && st.mood === '开心', 'ACT mood 四舍五入并更新心情');
  parseAssistantOutput('<ACT op="mood" delta="+999" mood="满足" />');
  assert(st.affection === 100, 'ACT mood 上界 100');
  parseAssistantOutput('<ACT op="mood" delta="-999" mood="平静" />');
  assert(st.affection === 0, 'ACT mood 下界 0');
  const note = buildDynamicContextNote(false, null, false);
  assert(note.includes('[此刻]') && note.includes('[今日日志]') && note.includes('日志哨兵'), '动态块承载当前状态与日志');
  assert(!/\[(节奏|语感|情绪|状态|记忆)\]/.test(note), '退役动态层不再注入');
  assert(buildSystemPrompt() === before, '心情、亲密度与日志变化不改变冻结的前缀');
  assert(!('voiceSamples' in char) && !('moodCarry' in char), '新规范态不保留语感池或情绪余温');
}
section('v2 旧控制标签只剥离、不执行');
{
  const st = freshState(), char = st.characters[0];
  char.memoryMd = '保留原记忆';
  const before = JSON.stringify(st);
  const out = parseAssistantOutput('前文<MEMORY key="旧" value="不得写入"/><STATE key="旧" value="不得写入"/><AFFECTION delta="99" mood="错误"/><BOARD op="todo_add" text="不得入队"/>[TRACK:旧约定|24][CLOSE_TRACK:旧约定][REACT:旧表情][SEARCH_HISTORY:旧关键词]后文');
  assert(JSON.stringify(st) === before, '退役 XML 与方括号控制不能修改任何状态');
  assert(out.bubbles.join('') === '前文后文' && !out.boardOps.length && !out.reaction, '旧标签无执行结果且不泄漏气泡');
  assert(extractLookupRequest('[SEARCH_HISTORY:旧关键词]') === null, '旧 SEARCH_HISTORY 不能触发回读');
}

// ============ B4 双通道语言与端点缓存 ============
section('B4 resolveImagePromptLang 与 imgCompatCache');
{
  const st = freshState();
  st.settings.imgProvider = 'openai';
  st.settings.imgPromptLang = 'auto';
  st.settings.openaiImgModel = 'Qwen/Qwen-Image';
  st.settings.imgEditModel = '';
  st.settings.imgBaseUrl = 'https://relay.example.com/v1';
  assert(resolveImagePromptLang(false) === 'zh', 'auto + 中文模型文生图 → zh');
  st.settings.imgEditModel = 'black-forest-labs/FLUX.1-Kontext-dev';
  assert(resolveImagePromptLang(true) === 'en' && resolveImagePromptLang(false) === 'zh', '双通道混搭：改图 flux/kontext → en，文生图 → zh');
  st.settings.imgPromptLang = 'en';
  assert(resolveImagePromptLang(false) === 'en' && resolveImagePromptLang(true) === 'en', '强制 en 全英文');
  st.settings.imgPromptLang = 'zh';
  assert(resolveImagePromptLang(true) === 'zh', '强制 zh');
  st.settings.imgPromptLang = 'auto';
  st.settings.imgProvider = 'modelscope';
  assert(resolveImagePromptLang(true) === 'zh', '魔搭改图锁定 Qwen-2.1 → zh');
  st.settings.msImgCustomModel = 'krea/Krea-2-Turbo';
  st.settings.msImgPreset = '';
  assert(resolveImagePromptLang(false) === 'en', '魔搭文生图自定义 krea 模型 → en');
  // v1.0.12 既有英文偏好模型不得退化
  st.settings.imgProvider = 'openai';
  st.settings.imgPromptLang = 'auto';
  st.settings.imgEditModel = '';
  for (const [model, lang] of [
    ['imagen-3.0-generate', 'en'],
    ['ideogram-v2', 'en'],
    ['midjourney-v6', 'en'],
    ['juggernaut-xl', 'en'],
    ['Qwen/Qwen-Image', 'zh']
  ]) {
    st.settings.openaiImgModel = model;
    assert(resolveImagePromptLang(false) === lang, `${model} → ${lang}`);
  }
  // 提示词段双通道语言指示
  st.settings.imgProvider = 'openai';
  st.settings.imgPromptLang = 'auto';
  st.settings.openaiImgModel = 'Qwen/Qwen-Image';
  st.settings.imgEditModel = 'black-forest-labs/FLUX.1-Kontext-dev';
  st.settings.openaiImgApiKey = 'sk';
  st.settings.apiKey = 'sk-chat';
  st.settings.imgTrigger = 'asked';
  const sec = getImagePromptSection(true, null);
  assert(sec.includes('文生图 prompt 请写中文') && sec.includes('change/keep 局部编辑指令请写英文'), '双通道混搭语系时分别指示各自语言');
  st.settings.imgEditModel = '';
  const secZh = getImagePromptSection(true, null);
  assert(!secZh.includes('语言分通道要求'), '单语系不出现分通道指示');
  // imgCompatCache：30 条上限淘汰最旧
  for (let i = 0; i < 32; i++) {
    updateImgCompatEntry(`https://host${i}.example.com/v1`, 'model-x', { noResponseFormat: true });
    await new Promise(r => setTimeout(r, 2));
  }
  const cache = st.settings.imgCompatCache;
  const keys = Object.keys(cache);
  assert(keys.length <= 30, `缓存写入超过 30 条自动淘汰（实际 ${keys.length}）`);
  assert(!keys.some(k => k.includes('host0')), '最旧条目被淘汰');
  assert(getImgCompatEntry('https://host31.example.com/v1', 'model-x')?.noResponseFormat === true, '最新条目可读');
}

// ============ B4 端点缓存自愈 + 415 回退 + size 重试（fetch stub 集成） ============
section('B4 generateImageViaOpenAI 缓存与回退集成');
{
  const st = freshState();
  st.settings.imgProvider = 'openai';
  st.settings.openaiImgApiKey = 'sk-test';
  st.settings.imgBaseUrl = 'https://gw.example.com/v1';
  st.settings.openaiImgModel = 'qwen-image-edit';
  st.settings.imgEditModel = '';
  st.settings.imgPromptLang = 'auto';
  const calls = [];
  const realFetch = globalThis.fetch;
  const jsonRes = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    bodyUsed: false,
    text: async () => typeof body === 'string' ? body : JSON.stringify(body),
    json: async () => typeof body === 'string' ? JSON.parse(body) : body
  });
  const B64 = IMAGE_FIXTURE_B64;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/images/edits')) return jsonRes(415, 'Unsupported Media Type: only JSON accepted');
    if (String(url).endsWith('/images/generations')) return jsonRes(200, { data: [{ b64_json: B64 }] });
    return jsonRes(404, 'not found');
  };
  try {
    const dataUrl = await generateImageViaOpenAI({
      prompt: '基于参考图进行局部修改：换衣服',
      size: '1024x1024',
      refImg: 'data:image/png;base64,REFIMGDATA'
    });
    assert(typeof dataUrl === 'string' && dataUrl.includes('image/'), '415 触发 JSON 回退并成功返回图片');
    assert(calls.some(c => c.endsWith('/images/edits')) && calls.some(c => c.endsWith('/images/generations')), '先打 /images/edits 再回退 /images/generations');
    const entry = getImgCompatEntry('https://gw.example.com/v1', 'qwen-image-edit');
    assert(entry?.editsUseJsonFallback === true, '回退成功写入 imgCompatCache.editsUseJsonFallback');
    // 第二次：直接走缓存路径一次成功，不再碰 /images/edits
    calls.length = 0;
    await generateImageViaOpenAI({
      prompt: '基于参考图进行局部修改：换背景',
      size: '1024x1024',
      refImg: 'data:image/png;base64,REFIMGDATA'
    });
    assert(!calls.some(c => c.endsWith('/images/edits')), '第二次同模型改图直接走缓存路径');
    // 缓存捷径报错自愈：缓存说不用 response_format，但这次端点又要 → 删键回落标准探测
    st.settings.openaiImgModel = 'model-fmt';
    updateImgCompatEntry('https://gw.example.com/v1', 'model-fmt', { noResponseFormat: true });
    calls.length = 0;
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      const isForm = opts?.body instanceof FormData;
      if (u.endsWith('/images/generations')) {
        if (opts?.body && !isForm) {
          const parsed = JSON.parse(opts.body);
          if (parsed.response_format) return jsonRes(400, JSON.stringify({ error: { message: 'response_format is not supported' } }));
          return jsonRes(200, { data: [{ b64_json: B64 }] });
        }
        return jsonRes(200, { data: [{ b64_json: B64 }] });
      }
      return jsonRes(404, 'nope');
    };
    const out2 = await generateImageViaOpenAI({ prompt: '一只猫', size: '1024x1024', refImg: '' });
    assert(typeof out2 === 'string' && out2.includes('image/'), 't2i 正常出图');
    // generations_fallback 的 size 报错自动去 size 重试
    st.settings.openaiImgModel = 'model-size';
    calls.length = 0;
    let sizeRetrySeen = false;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/images/edits')) return jsonRes(404, 'no edits endpoint');
      if (u.endsWith('/images/generations')) {
        if (!sizeRetrySeen) {
          sizeRetrySeen = true;
          return jsonRes(400, JSON.stringify({ error: { message: 'Invalid size parameter 1024x1024' } }));
        }
        return jsonRes(200, { data: [{ b64_json: B64 }] });
      }
      return jsonRes(404, 'nope');
    };
    const out3 = await generateImageViaOpenAI({
      prompt: '基于参考图进行局部修改：换表情',
      size: '1024x1024',
      refImg: 'data:image/png;base64,REFIMGDATA'
    });
    assert(typeof out3 === 'string' && out3.includes('image/'), 'fallback 路由 size 报错自动去 size 重试成功');
    const entrySize = getImgCompatEntry('https://gw.example.com/v1', 'model-size');
    assert(entrySize?.noEditSize === true, 'size 探测结论可写回缓存');
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ============ B4 generations_fallback 首包复用缓存 ============
section('B4 generations_fallback 首包复用缓存');
{
  const st = freshState();
  st.settings.imgProvider = 'openai';
  st.settings.openaiImgApiKey = 'sk-fb';
  st.settings.imgBaseUrl = 'https://fb.example.com/v1';
  st.settings.openaiImgModel = 'model-cache-fb';
  st.settings.imgEditModel = '';
  const B64 = IMAGE_FIXTURE_B64;
  const jsonRes = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    bodyUsed: false,
    text: async () => typeof body === 'string' ? body : JSON.stringify(body),
    json: async () => typeof body === 'string' ? JSON.parse(body) : body
  });
  const realFetch = globalThis.fetch;
  const calls = [];
  updateImgCompatEntry('https://fb.example.com/v1', 'model-cache-fb', {
    editsUseJsonFallback: true, noResponseFormat: true, noEditSize: true
  });
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: typeof opts?.body === 'string' ? opts.body : '' });
    return jsonRes(200, { data: [{ b64_json: B64 }] });
  };
  try {
    const out = await generateImageViaOpenAI({
      prompt: '基于参考图进行局部修改：外套换蓝色',
      size: '1024x1024',
      refImg: 'data:image/png;base64,REFIMGDATA'
    });
    assert(typeof out === 'string' && out.includes('image/'), '缓存命中回退路由正常出图');
    assert(calls.length === 1 && calls[0].url.endsWith('/images/generations'), '缓存命中首包直连 generations，无多余 400');
    const body = JSON.parse(calls[0].body);
    assert(!('response_format' in body), '首包复用 noResponseFormat，不再白跑一次');
    assert(!('size' in body), '首包复用 noEditSize，不再白跑一次');
  } finally {
    globalThis.fetch = realFetch;
  }
  // response_format 重试成功后写回缓存
  st.settings.openaiImgModel = 'model-fmt-writeback';
  updateImgCompatEntry('https://fb.example.com/v1', 'model-fmt-writeback', { editsUseJsonFallback: true });
  let sawFmt = false;
  let n = 0;
  globalThis.fetch = async (url, opts) => {
    n++;
    if (String(url).endsWith('/images/generations')) {
      const body = JSON.parse(opts.body);
      if (body.response_format) {
        sawFmt = true;
        return jsonRes(400, JSON.stringify({ error: { message: 'response_format is not supported' } }));
      }
      return jsonRes(200, { data: [{ b64_json: B64 }] });
    }
    return jsonRes(404, 'no edits');
  };
  try {
    const out2 = await generateImageViaOpenAI({
      prompt: '基于参考图进行局部修改：换背景',
      size: '1024x1024',
      refImg: 'data:image/png;base64,REFIMGDATA'
    });
    assert(typeof out2 === 'string' && out2.includes('image/') && sawFmt && n === 2, '首包带 response_format 失败后去参重试成功');
    assert(getImgCompatEntry('https://fb.example.com/v1', 'model-fmt-writeback')?.noResponseFormat === true, 'response_format 重试成功写回 noResponseFormat');
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ============ 数据兼容：老备份导入兜底 ============
section('数据兼容与归一化');
{
  const legacy = {
    settings: { _v: 12, baseUrl: 'https://x.example.com', apiKey: 'k', model: 'm' },
    messages: [{ id: 'm1', role: 'assistant', text: '嗨', isStarter: true, createdAt: 1 }]
  };
  const normalized = normalizeState(legacy);
  assert(normalized.settings.imgPromptLang === 'auto', '老备份 imgPromptLang 兜底 auto');
  assert(normalized.settings.imgCompatCache && typeof normalized.settings.imgCompatCache === 'object', '老备份 imgCompatCache 兜底 {}');
  assert(normalized.characters.every(c => typeof c.soulMd === 'string' && !('voiceSamples' in c)), '老角色迁移 SOUL 且退役语感池');
  assert(normalized.characters.every(c => typeof c.memoryMd === 'string' && c.dailyLogs && !('moodCarry' in c)), '老角色迁移 MEMORY/日志且退役余温');
  const v10 = {
    settings: { baseUrl: 'https://x.example.com', apiKey: 'k', model: 'm' },
    messages: [{ id: 'm1', role: 'assistant', text: '嗨', isStarter: true, createdAt: 1 }]
  };
  const n10 = normalizeState(v10);
  assert(Array.isArray(n10.messages) && n10.messages.length >= 1, 'v1.0.x 任意历史备份导入不报错');
  // 群聊隔离：group-chat 仅依赖 stripThinkingTags，主线 A 不侵入
  const gsrc = readFileSync(join(ROOT, 'js/group-chat.js'), 'utf8');
  assert(gsrc.includes("from './prompt.js'") && gsrc.includes('stripThinkingTags') && !gsrc.includes('voiceSamples'), '群聊不引入 voiceSamples / moodCarry 逻辑');
}

// ============ 首屏与角色卡回归 ============
section('首屏与角色卡回归');
{
  const st = freshState();
  assert(st.messages.length === 1 && st.messages[0].isStarter === true, '默认首屏恰好 1 条开场白');
  assert(st.messages[0].role === 'assistant' && String(st.messages[0].text || '').trim().length > 0, '开场白为角色 assistant 且非空');
  assert(st.messages[0].text === st.characters[0].messages[0].text, '首屏消息与角色卡消息一致');
  const card = makeCharacterCard({ name: '苏晚', greeting: ['嗨，我是苏晚。', '今天也要好好吃饭呀。'] });
  assert(card.messages.length === 2 && card.messages.every(m => m.isStarter), 'greeting 数组生成多条起始气泡');
  assert(card.greetingPool[0] === '嗨，我是苏晚。' && card.messages[0].text === '嗨，我是苏晚。', 'greetingPool 以首条开场白为锚');
  const card2 = makeCharacterCard({ name: '备用角色', alternateGreetings: ['备选开场白'] });
  assert(card2.messages.length === 1 && card2.greetingPool.length === 2, 'alternateGreetings 只进 greetingPool，不额外铺首屏');
  assert(makeCharacterCard({ name: 'X', chatMode: 'unknown' }).chatMode === 'wechat', '非法 chatMode 兜底 wechat');
  assert(makeCharacterCard({ name: '' }).name === '林澈', '空名字兜底默认角色名');
}

// ============ 保存竞态回归 ============
section('保存竞态回归');
{
  freshState();
  const st = runtime.state;
  const realSetItem = globalThis.localStorage.setItem.bind(globalThis.localStorage);
  let writes = 0;
  globalThis.localStorage.setItem = (k, v) => { writes++; return realSetItem(k, v); };
  const readStored = () => JSON.parse(globalThis.localStorage.getItem('loom_companion_proto_v1') || '{}');
  try {
    st.settings.name = 'RaceA';
    scheduleSave();
    await flushSaveNow();
    assert(readStored().settings?.name === 'RaceA', 'scheduleSave + flushSaveNow 落盘最新快照');
    // 交错两次「改 + 存」：写链串行，旧快照不得回写覆盖新快照
    st.settings.name = 'RaceB';
    scheduleSave();
    const p1 = flushSaveNow();
    st.settings.name = 'RaceC';
    scheduleSave();
    const p2 = flushSaveNow();
    await Promise.all([p1, p2]);
    assert(readStored().settings?.name === 'RaceC', '并发 flush 串行化，最终态为最后一次修改');
    // 无变更重复 flush 合并，不产生多余写入
    writes = 0;
    await flushSaveNow();
    await flushSaveNow();
    assert(writes === 0, '无变更时重复 flushSaveNow 合并为 0 次写入');
    st.settings.name = 'RaceD';
    scheduleSave();
    await flushSaveNow();
    assert(writes === 1 && readStored().settings?.name === 'RaceD', '变更后 flush 正常写 1 次');
    // cancelPendingSavesAndWait 等待在途写链排空（导入/重置前使用）
    st.settings.name = 'RaceE';
    scheduleSave();
    const inflight = flushSaveNow();
    await cancelPendingSavesAndWait();
    await inflight;
    assert(readStored().settings?.name === 'RaceE', 'cancelPendingSavesAndWait 排空在途写链');
    // 保存时消息同步进角色卡
    st.messages.push({ id: 'race_msg', role: 'user', text: '竞态消息', createdAt: Date.now() });
    await flushSaveNow();
    const saved = readStored();
    const active = (saved.characters || []).find(c => c.id === saved.activeCharId);
    assert(active?.messages?.some(m => m.id === 'race_msg'), 'flush 时消息同步进角色卡并落盘');
  } finally {
    globalThis.localStorage.setItem = realSetItem;
  }
}

// ============ 意图门控回归 ============
section('意图门控回归');
{
  const st = freshState();
  st.settings.imgProvider = 'off';
  assert(detectPromptIntents([], '帮我做个打卡小组件').needWidget === true, '小组件关键词 → needWidget true');
  assert(detectPromptIntents([], '今天天气不错').needWidget === false, '普通闲聊不触发 needWidget');
  st.settings.imgProvider = 'openai';
  st.settings.openaiImgApiKey = 'sk-test';
  st.settings.imgBaseUrl = 'https://gate.example.com/v1';
  st.settings.openaiImgModel = 'qwen-image-test';
  st.settings.imgTrigger = 'asked';
  setMsg([{ id: 'u1', role: 'user', text: '拍张照给我看看', createdAt: 1 }]);
  assert(detectPromptIntents([], '拍张照给我看看').needImage === true, '明确拍照意图 → needImage true');
  setMsg([{ id: 'u1', role: 'user', text: '今天有点累', createdAt: 1 }]);
  assert(detectPromptIntents([], '今天有点累').needImage === false, '无图且无拍照意图 → needImage false');
}

// ============ 群聊回归 ============
section('群聊回归');
{
  const st = freshState();
  const c1 = st.characters[0];
  const c2 = makeCharacterCard({ id: 'char_suwan', name: '苏晚' });
  const c3 = makeCharacterCard({ id: 'char_linxia', name: '林夏' });
  st.characters.push(c2, c3);
  let threw = false;
  try { createGroupChat('人数不足', [c1.id]); } catch { threw = true; }
  assert(threw, '少于 2 位成员创建小群被拒绝');
  const group = createGroupChat('周末小群', [c1.id, c1.id, c2.id, c3.id]);
  assert(group.memberIds.length === 3, '重复成员去重且最多 3 人');
  assert(group.messages.length === 1 && group.messages[0].role === 'system_notice', '建群写入 system_notice 提示');
  assert((st.groups || []).some(g => g.id === group.id), '群组进入 runtime.state.groups');
  const atOne = selectGroupSpeakers(group, '@苏晚 在吗', 2);
  assert(atOne.length === 1 && atOne[0].id === c2.id, '@单人优先且只选被 @ 的成员');
  const atTwo = selectGroupSpeakers(group, '@林澈 @苏晚 你俩说说', 2);
  assert(atTwo.length === 2 && atTwo.every(m => m.id === c1.id || m.id === c2.id), '多 @ 命中多位成员');
  const byName = selectGroupSpeakers(group, '林夏今天吃什么', 2);
  assert(byName.length === 1 && byName[0].id === c3.id, '裸名字点名可命中对应成员');
  const shortPick = selectGroupSpeakers(group, '在吗', 2);
  assert(shortPick.length === 1, '短句默认只选 1 位发言');
  const longPick = selectGroupSpeakers(group, '今天下班以后我们一起去吃火锅顺便逛逛街吧', 2);
  assert(longPick.length === 2, '长句默认选 2 位发言');
  group.messages.push({ id: 'g_last', role: 'assistant', charId: c2.id, text: '我先说', createdAt: Date.now() + 1000 });
  const fairPick = selectGroupSpeakers(group, '在吗', 2);
  assert(fairPick[0].id !== c2.id, '轮转公平：上次发言者不连续抢到首个发言位');
  st.activeGroupId = group.id;
  deleteGroupChat(group.id);
  assert(!(st.groups || []).some(g => g.id === group.id) && st.activeGroupId === '', '删除小群同时清理 activeGroupId');
}

// ============ 设置页静态断言 ============
section('设置页与 UI 静态断言');
{
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
  assert(html.includes('imgPromptLangPicker') && html.includes('data-img-prompt-lang="auto"'), 'index.html 有 3 档提示词语言按钮组');
  // Stage B：设置逻辑已拆为总控 + 3 子模块，静态断言合并读取
  const uiFiles = ['ui-settings.js', 'ui-settings-char.js', 'ui-settings-model.js', 'ui-settings-data.js', 'ui-profile.js'];
  const ui = uiFiles.map(f => readFileSync(join(ROOT, 'js', f), 'utf8')).join('\n');
  assert(ui.includes('data-img-prompt-lang'), 'ui-settings（拆解后）语言开关逻辑已接');
  assert(ui.includes('imgPromptLang'), '保存 imgPromptLang');
  assert(ui.includes('soulMd'), '角色编辑接入 SOUL 文档');
  assert(ui.includes('renderImgEditModelSuggestions(cfgImgEditModel.value)'), '改图模型建议列表按输入关键词过滤');
  assert(ui.includes("setLastCuratedMsgId(char, '')") && ui.includes('dailyLogs'), '清空聊天路径重置当前分支水位与近期日志');
  const uiChat = readFileSync(join(ROOT, 'js/ui-chat.js'), 'utf8');
  assert(!uiChat.includes('maybeCollectVoiceSample') && !uiChat.includes('removeVoiceSamplesByText'), 'ui-chat 不再采集退役语感池');
  assert(uiChat.includes('fav'), '消息收藏能力仍保留');
  assert(uiChat.includes('isDeltaPrompt: Boolean(imgReq.isDeltaPrompt)'), '生图入队透传 isDeltaPrompt');
  assert(uiChat.includes('scheduleCuration'), '回复收尾调度统一整理器');
}

// ============ v2 按需技能与长日志不挤占 ==========
section('v2 动态上下文独立技能与完整日志');
{
  const st = freshState(), char = st.characters[0];
  st.settings.apiKey = 'sk-chat';
  st.settings.imgProvider = 'openai'; st.settings.openaiImgApiKey = 'sk';
  st.settings.imgBaseUrl = 'https://gw.example.com/v1'; st.settings.openaiImgModel = 'qwen-image';
  st.settings.imgTrigger = 'asked'; st.settings.imgReuseChatKey = false;
  char.dailyLogs = { [todayKey()]: '日志开始' + '今'.repeat(1180) + '日志结束' };
  setMsg([{ id: 'u', role: 'user', text: '你好', createdAt: Date.now() }]);
  const prefix = buildSystemPrompt();
  const plain = buildDynamicContextNote(false, null, false);
  assert(plain.startsWith('[此刻]') && plain.includes(char.dailyLogs[todayKey()]), '闲聊保留合法 1200 字日志，不受旧 1100 硬裁剪');
  assert(!plain.includes('[skill:'), '无意图不注入技能');
  const both = buildDynamicContextNote(true, null, true);
  assert(both.includes('[skill:widget]') && both.includes('[skill:photo]'), '组件与拍照技能可同时出现');
  assert(both.includes('<WIDGET') && both.includes('</WIDGET>') && both.includes('<IMAGE'), '技能规范不留下截断标签');
  assert(both.includes(char.dailyLogs[todayKey()]), '同时开启两个技能不挤掉日志');
  assert(ctxBlockNames(both).every(name => CONTEXT_BLOCK_ORDER.includes(name)), '仅输出 v2 动态块');
  assert(buildSystemPrompt() === prefix, '意图切换不改变 system 字节');
  assert(stripThinkingTags('<thinking>内心戏</thinking>好呀') === '好呀', '群聊使用的思考标签清洗保留');
}

section('Stage A4 示例标签回显防护');
{
  const st = freshState();
  st.settings.apiKey = 'sk-chat';
  st.settings.imgProvider = 'openai';
  st.settings.openaiImgApiKey = 'sk';
  st.settings.openaiImgModel = 'qwen-image';
  st.settings.imgBaseUrl = 'https://gw.example.com/v1';
  st.settings.imgTrigger = 'asked';
  setMsg([{ id: 'u1', role: 'user', text: '拍张照给我看看', createdAt: 1 }]);
  let out = parseAssistantOutput('<IMAGE prompt="纯视觉画面描述" subject="self" />');
  assert(out.newImages.length === 0, '示例占位词 prompt 不生成图像任务');
  out = parseAssistantOutput('<IMAGE prompt="正向视觉画面描述" subject="scene" />');
  assert(out.newImages.length === 0, '旧版示例占位词 prompt 同样被丢弃');
  out = parseAssistantOutput('<IMAGE change="只写要改的局部" keep="必须锁死的原图元素" mode="edit" ref="last" />');
  assert(out.newImages.length === 0, '示例占位词 change 不生成图像任务');
  out = parseAssistantOutput('<IMAGE prompt="一位22岁中国年轻女性，微卷黑发松散垂在肩头，穿着宽松米白色针织开衫" subject="self" />');
  assert(out.newImages.length === 0, '整段照抄出镜自拍示范句不入队');
  out = parseAssistantOutput('<IMAGE prompt="木质餐桌上一碗冒着淡淡热气的番茄鸡蛋面，陶瓷碗边放着一双竹筷" subject="scene" />');
  assert(out.newImages.length === 0, '整段照抄静物示范句不入队');
  // 真实画面描述不受影响
  out = parseAssistantOutput('<IMAGE prompt="阳台上晒着刚洗的白色床单，午后光斑落在木地板和薄荷盆栽上" subject="scene" />');
  assert(out.newImages.length === 1, '真实画面描述仍正常入队');
  // 回显占位组件不落库，但标签仍从正文剔除
  out = parseAssistantOutput('<WIDGET title="喝水打卡" height="240">...</WIDGET> 好了');
  assert(out.newWidgets.length === 0, '`...` 占位组件不生成');
  assert(out.bubbles.join('').includes('好了') && !out.bubbles.join('').includes('WIDGET'), '占位标签仍从正文剔除');
  out = parseAssistantOutput('<WIDGET title="喝水打卡" height="240">完整HTML</WIDGET>');
  assert(out.newWidgets.length === 0, '「完整HTML」占位组件不生成');
  // 真组件照常解析
  out = parseAssistantOutput('<WIDGET title="喝水打卡" height="240"><div class="cup">今天 3 杯</div><script>CompanionBridge.saveState({ n: 3 })</script></WIDGET>');
  assert(out.newWidgets.length === 1 && /<div class="cup">/.test(out.newWidgets[0].html), '真实组件代码仍正常解析（含 script 不受影响）');
  // 原样回显 [组件] 里的真实示范标签（正文以「断网HTML/JS」开头且含 <style>/<script>，会命中 hasMarkup）
  const widgetDemoNote = buildDynamicContextNote(true, null, false);
  const widgetDemo = (ctxBlock(widgetDemoNote, 'skill:widget').match(/<WIDGET[\s\S]*?<\/WIDGET>/) || [''])[0];
  assert(widgetDemo.includes('断网HTML/JS'), '[组件] 示范标签正文以「断网HTML/JS」开头');
  out = parseAssistantOutput('好，给你放桌上了：' + widgetDemo);
  assert(out.newWidgets.length === 0, '原样回显 [组件] 真实示范标签不入队');
  assert(!out.bubbles.join('').includes('断网HTML'), '回显示范标签仍从正文剔除');
  out = parseAssistantOutput('<WIDGET title="名称" replace="改旧填原名" height="240"><div class="cup">喝水</div></WIDGET>');
  assert(out.newWidgets.length === 0, 'title/replace 仍是示范占位时正文一律视为回显');
  // Delta 示范行回显：change+keep 整行照抄 / 只抄 change 且用户未提及 → 不入队
  setMsg([{ id: 'u1', role: 'user', text: '拍张照给我看看', createdAt: 1 }]);
  out = parseAssistantOutput('<IMAGE change="黑衬衫换成深紫色" keep="人物五官、发型、表情、坐姿、黑丝袜、灰色沙发与暖黄落地灯背景" mode="edit" ref="last" subject="self" />');
  assert(out.newImages.length === 0, '照抄 Delta 示范行（change+keep 整行）不入队');
  out = parseAssistantOutput('<IMAGE change="黑衬衫换成深紫色" mode="edit" ref="last" subject="self" />');
  assert(out.newImages.length === 0, '只抄 Delta 示范 change 且用户未提及该衣物时也不入队');
  // 用户真的提出同一处改动时不能误杀
  setMsg([{ id: 'u2', role: 'user', text: '这张图改一下，黑衬衫换成深紫色', createdAt: 2 }]);
  out = parseAssistantOutput('<IMAGE change="黑衬衫换成深紫色" keep="人物五官、发型、坐姿" mode="edit" ref="last" subject="self" />');
  assert(out.newImages.length === 1, '用户真的要求同一处改动时不被误判为回显');
}

section('v2 MEMORY 不作为动态层相关性重排');
{
  const st = freshState(), char = st.characters[0];
  char.memoryMd = '甲偏好：咖啡。\n乙偏好：甜食。\n' + '文档内容'.repeat(550);
  setMsg([{ id: 'u', role: 'user', text: '咖啡还是甜食', createdAt: 1 }]);
  const prefix = buildSystemPrompt();
  assert(prefix.includes(char.memoryMd), '合法 MEMORY 文档完整进入静态前缀，不套用旧 system 1200 字上限');
  assert(!buildDynamicContextNote(false, null, false).includes('甲偏好'), '尾部不重复放长期记忆');
  st.messages[0].text = '今天聊别的';
  assert(buildSystemPrompt() === prefix, '聊天关键词改变不会重排静态长期记忆');
}

section('Stage B1 v2 两 Tab 与独立主页 DOM 契约');
{
  const html = readLf('index.html'), css = readLf('styles/main.css');
  const tabs = [...html.matchAll(/data-set-tab="([\w]+)"/g)].map(m => m[1]);
  assert(tabs.join(',') === 'model,data', '全局设置只有 model/data 两 Tab');
  for (const id of ['modelCfgDot', 'saveSettingsRow', 'saveSettingsBtn', 'cfgImgReuseChatKey', 'imgCustomSizeActiveHint',
    'accImgAdvanced', 'accImgAdvancedBadge', 'resetModelCompatBtn', 'storyToggleBtn', 'companionHomeModal',
    'clearCurrentChatBtn', 'deleteCharBtn', 'exportCharBtn']) assert(html.includes('id="' + id + '"'), '保留入口 #' + id);
  for (const id of ['clearCompatCacheBtn', 'chatModePicker']) assert(!html.includes('id="' + id + '"'), '重复入口已移除 #' + id);
  assert(!html.includes('id="charArchiveModal"') && !html.includes('id="boardSubTabs"') && !/class="[^"\n]*\bboard-hero\b/.test(html), '旧档案、看板白卡与二级 Tab 已退役');
  assert(!/<select\b/i.test(html), '全站无原生 select');
  const providerBlock = (html.match(/id="providerPicker"[\s\S]*?<\/div>/) || [''])[0];
  assert((providerBlock.match(/class="preset-btn"/g) || []).length === 3, '服务商快选保留三项');
  for (const name of ['DeepSeek', '智谱 GLM', '自定义 / 中转']) assert(providerBlock.includes(name), '服务商含 ' + name);
  for (const name of ['OpenAI', '硅基流动', 'OpenRouter']) assert(!providerBlock.includes(name), '服务商快选不含 ' + name);
  assert(readLf('js/state.js').includes("openai: 'https://api.openai.com/v1'"), '旧服务商映射仍可迁移');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  assert(new Set(ids).size === ids.length, 'index.html 无重复 ID');
  function paneOf(id) {
    const idx = html.indexOf('id="' + id + '"');
    assert(idx > 0, '#' + id + ' 存在');
    let owner = '';
    for (const m of html.matchAll(/data-set-pane="(\w+)"/g)) if (m.index < idx) owner = m[1];
    return owner;
  }
  for (const id of ['providerPicker', 'modelSubTabBar', 'ttsProviderPicker', 'cfgImgReuseChatKey']) assert(paneOf(id) === 'model', '#' + id + ' 在模型页');
  for (const id of ['exportDataBtn', 'cfgAutoBackup', 'accAppearance', 'accInteraction']) assert(paneOf(id) === 'data', '#' + id + ' 在数据页');
  assert(/height:\s*var\(--settings-sheet-height,\s*82dvh\)/.test(css) && /max-height:\s*var\(--settings-sheet-height,\s*82dvh\)/.test(css),
    '全局设置默认 82dvh 高度，并可按键盘可视高度压缩');
  assert(/\.settings-scroll-body\s*\{[\s\S]{0,200}overscroll-behavior-y:\s*contain/.test(css), '保留设置内层滚动隔离');
}

section('Stage B2 imgReuseChatKey 全分支');
{
  const st = freshState();
  assert(st.settings.imgReuseChatKey === true, '默认复用对话 Key');

  let migrated = normalizeState({ settings: { _v: 12, apiKey: 'sk-chat', imgProvider: 'openai' } });
  assert(migrated.settings.imgReuseChatKey === true, '老备份无独立生图 Key → 归一化为复用');
  assert(migrated.settings._v === 16, '老备份 _v 迁移到 16');

  migrated = normalizeState({ settings: { _v: 12, apiKey: 'sk-chat', openaiImgApiKey: 'sk-own', imgProvider: 'openai' } });
  assert(migrated.settings.imgReuseChatKey === false, '老备份有独立生图 Key → 归一化为不复用');

  migrated = normalizeState({ settings: { _v: 12, apiKey: 'sk-same', openaiImgApiKey: 'sk-same', imgProvider: 'openai' } });
  assert(migrated.settings.imgReuseChatKey === true, '独立 Key 与对话 Key 相同 → 视为复用');

  migrated = normalizeState({ settings: { _v: 12, apiKey: 'sk-chat', imgApiKey: 'ms-token', imgProvider: 'modelscope' } });
  assert(migrated.settings.imgReuseChatKey === true, '魔搭 ms- 令牌不算独立 OpenAI Key');

  const s2 = freshState().settings;
  s2.imgProvider = 'openai';
  s2.apiKey = 'sk-chat';
  s2.openaiImgApiKey = 'sk-own';
  s2.imgReuseChatKey = true;
  assert(getImageApiKey('openai') === 'sk-chat', '复用时优先用对话 Key');
  s2.imgReuseChatKey = false;
  assert(getImageApiKey('openai') === 'sk-own', '关闭复用时只用独立 Key');
  s2.openaiImgApiKey = '';
  assert(getImageApiKey('openai') === '', '关闭复用且无独立 Key 时绝不回落对话 Key');
  s2.imgReuseChatKey = true;
  assert(getImageApiKey('openai') === 'sk-chat', '复用时对话 Key 为空才回退独立 Key');
  s2.apiKey = '';
  assert(getImageApiKey('openai') === '', '复用时对话 Key 为空且无独立 Key → 空');

  s2.apiKey = 'sk-chat';
  s2.baseUrl = 'https://gw.example.com/v1';
  s2.imgBaseUrl = 'https://gw.example.com/v1';
  s2.openaiImgModel = 'qwen-image';
  s2.imgReuseChatKey = true;
  assert(isImageGenReady() === true, '复用开启且同端点配置齐全 → 生图就绪');
  s2.imgBaseUrl = 'https://other.example.com/v1';
  assert(getImageApiKey('openai') === '' && isImageGenReady() === false, '跨端点且无独立 Key 时绝不静默回落主 Key');
  s2.imgBaseUrl = 'https://gw.example.com/v1';
  s2.imgReuseChatKey = false;
  assert(isImageGenReady() === false && getImageApiKey('openai') === '', '关闭复用且无独立 Key → 不就绪');

  s2.imgProvider = 'modelscope';
  s2.msImgApiKey = '';
  s2.apiKey = 'sk-chat';
  assert(getImageApiKey('modelscope') === '', '魔搭无 Token 绝不回落对话 Key');
}

section('Stage B3 ui-settings 模块拆解契约');
{
  const ctrl = readFileSync(join(ROOT, 'js/ui-settings.js'), 'utf8');
  const subFiles = ['ui-settings-char.js', 'ui-settings-model.js', 'ui-settings-data.js', 'ui-profile.js'];
  const subs = subFiles.map(f => [f, readFileSync(join(ROOT, 'js', f), 'utf8')]);

  const exportsList = [...ctrl.matchAll(/^export\s+(?:function|const|let|class)\s+(\w+)/gm)].map(m => m[1]);
  assert(exportsList.length === 1 && exportsList[0] === 'initSettingsUI', `ui-settings.js 仅导出 initSettingsUI（实际 ${exportsList.join(',') || '无'}）`);

  for (const f of subFiles) {
    assert(ctrl.includes(`'./${f}'`), `总控静态 import ${f}`);
  }

  for (const [f, src] of subs) {
    assert(!/from\s+'\.\/ui-settings\.js'/.test(src), `${f} 未反向 import ui-settings.js`);
    for (const other of subFiles) {
      if (other === f) continue;
      assert(!src.includes(`'./${other}'`), `${f} 未与 ${other} 互相 import`);
    }
  }

  const regBlock = ctrl.slice(ctrl.indexOf('registerUI({'));
  for (const k of ['applyTheme', 'openSettingsTo', 'switchCharacter', 'renderCharacterBar', 'openCodeModal']) {
    assert(new RegExp('(^|[\\s{,])' + k + '\\s*[:,}]', 'm').test(regBlock), 'ui-bridge 仍注册 ' + k);
  }

  // 总控仍集中持有保存逻辑与草稿态
  assert(ctrl.includes("$('saveSettingsBtn').onclick"), '保存并应用仍在总控');
  assert(ctrl.includes('syncSettingsAccordionBadges'), '角标统一在总控计算');
  assert(ctrl.includes('resetSettingsScroll') && ctrl.includes('scrollWithinContainer'), '设置页改为内层容器滚动定位，禁止向 #appShell 冒泡 scrollIntoView');
}

section('Stage B4 v15 备份无损迁移到 v16');
{
  // 真实 v1.1.0 备份里，聊天/记忆/场景都挂在角色卡上（顶层只是运行时缓存）
  const oldState = {
    settings: {
      _v: 15, name: '林澈', persona: '旧人设', apiKey: 'sk-chat', model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1', imgProvider: 'modelscope', msImgApiKey: 'ms-old',
      theme: 'glass-light', privacyLock: true, privacyPin: '1234'
    },
    characters: [{
      id: 'char_linche', name: '林澈', persona: '旧人设',
      messages: [{ id: 'm1', role: 'user', text: '你好', createdAt: 1 }],
      memories: [{ key: '作息', value: '常熬夜', pinned: true, updatedAt: 1 }],
      sceneStates: [{ key: '位置', value: '客厅', updatedAt: Date.now() }],
      memorySummary: '旧印象'
    }],
    activeCharId: 'char_linche',
    widgets: [],
    worldbook: [{ id: 'wb1', name: '设定', keys: ['客厅'], content: '内容', scope: 'global', enabled: true }]
  };
  const migrated = normalizeState(JSON.parse(JSON.stringify(oldState)));
  assert(migrated.settings._v === 16, '_v 迁移到 16');
  assert(migrated.settings.persona === '旧人设' && migrated.settings.apiKey === 'sk-chat' && migrated.settings.model === 'deepseek-chat', '核心设置零丢失');
  assert(migrated.settings.theme === 'glass-light' && migrated.settings.privacyPin === '1234' && migrated.settings.privacyLock === true, '外观与隐私锁零丢失');
  assert(migrated.settings.msImgApiKey === 'ms-old', '魔搭 Token 保留');
  assert(migrated.settings.imgReuseChatKey === true, '魔搭老用户默认复用（ms- 不干扰）');
  assert(migrated.characters[0].memoryMd.includes('常熬夜'), '旧条目迁移进 MEMORY 零丢失');
  assert(Object.values(migrated.characters[0].dailyLogs).join('\n').includes('客厅'), '有效场景迁移进日志零丢失');
  assert(migrated.characters[0].memoryMd.includes('旧印象'), '旧印象迁移进 MEMORY 零丢失');
  assert(Array.isArray(migrated.worldbook) && migrated.worldbook.length === 1, '世界书零丢失');
  assert(migrated.messages.length === 1 && migrated.messages[0].text === '你好', '主聊天记录零丢失');
  assert(migrated.characters[0].name === '林澈' && migrated.characters[0].persona === '旧人设', '角色卡零丢失');
}


section('Stage B5 收口细节（V1 同步顺序 / 字段容器 / 角标隔离）');
{
  const ctrl = readFileSync(join(ROOT, 'js/ui-settings.js'), 'utf8');
  const modelSrc = readFileSync(join(ROOT, 'js/ui-settings-model.js'), 'utf8');

  // ① openSettingsTo 必须先把 ui-v1 控件灌值，再算角标
  assert(/import\s*\{[^}]*\bsyncSettingsV1Controls\b[^}]*\}\s*from\s*'\.\/ui-v1\.js'/.test(ctrl), '总控已导入 syncSettingsV1Controls');
  const openBody = ctrl.slice(ctrl.indexOf('function openSettingsTo('), ctrl.indexOf("$('openSettingsBtn')"));
  const iV1 = openBody.indexOf('syncSettingsV1Controls()');
  const iBadge = openBody.indexOf('syncSettingsAccordionBadges()');
  assert(iV1 > 0, 'openSettingsTo 内调用了 syncSettingsV1Controls()');
  assert(iBadge > iV1, 'syncSettingsV1Controls 在 syncSettingsAccordionBadges 之前执行');

  // ② 切换渠道时连外层 .field 一起隐藏，避免孤立 label
  const fieldHits = (modelSrc.match(/closest\('\.field'\)/g) || []).length;
  assert(fieldHits >= 2, `魔搭手填模型与改图模型都控制外层 .field（实际 ${fieldHits} 处）`);
  assert(/msCustomField[\s\S]{0,90}isMs \? 'block' : 'none'/.test(modelSrc), '魔搭渠道：显示手填模型所在 .field');
  assert(/editModelField[\s\S]{0,90}isOpenaiChannel \? 'block' : 'none'/.test(modelSrc), 'OpenAI 渠道：显示改图模型所在 .field');

  // ③ 角标统计按渠道隔离
  const badgeSrc = ctrl.slice(ctrl.indexOf("$('accImgAdvancedBadge')"), ctrl.indexOf('// ---- 移动端滚动'));
  assert(badgeSrc.length > 0, '已定位高级生图角标统计块');
  const msIdx = badgeSrc.indexOf("draft.imgProvider === 'modelscope'");
  const openaiIdx = badgeSrc.indexOf("draft.imgProvider === 'openai'");
  assert(openaiIdx >= 0 && msIdx > openaiIdx, '角标统计块存在 openai / modelscope 两个渠道分支');
  const openaiGuard = badgeSrc.slice(openaiIdx, msIdx);
  assert(!openaiGuard.includes('cfgImgBaseUrl') && openaiGuard.includes('cfgImgEditModel'), 'cfgImgBaseUrl 已提回主区，高级角标只统计 cfgImgEditModel');
  const msGuard = badgeSrc.slice(msIdx);
  assert(!msGuard.includes('cfgImgBaseUrl') && !msGuard.includes('cfgImgEditModel'), '魔搭分支不再统计 OpenAI 专属字段');
}

// ============================================================
// v1.3.0：缺陷修复、交互拍平与人设记忆加固
// ============================================================

section('v2 伴侣主页替代 companion 设置 Tab');
{
  const html = readLf('index.html');
  assert(html.includes('id="companionHomeModal"') && !html.includes('data-set-tab="companion"'), '主页独立且不再占全局设置 Tab');
}

section('v1.3.0 D2 保存立即落盘');
{
  const src = readFileSync(join(ROOT, 'js/ui-settings.js'), 'utf8');
  assert(/import\s*\{[\s\S]{0,200}?flushSaveNow[\s\S]{0,200}?\}\s*from '\.\/state\.js'/.test(src), 'D2 已从 state.js 导入 flushSaveNow');
  const saveIdx = src.indexOf("$('saveSettingsBtn').onclick");
  const awaitIdx = src.indexOf('await flushSaveNow(', saveIdx);
  const closeIdx = src.indexOf('closeSettingsModal();', saveIdx);
  assert(saveIdx > 0 && awaitIdx > saveIdx
    && /await\s+flushSaveNow\(\{\s*force:\s*true,\s*all:\s*true\s*\}\)/.test(src.slice(saveIdx, closeIdx)),
  'D2 保存流程等待强制全量落盘');
  assert(/if \(!committed\)/.test(src.slice(awaitIdx, closeIdx)), 'D2 未确认持久化时保留设置面板');
  assert(closeIdx > awaitIdx, 'D2 强制落盘在关闭弹窗之前');
  const saveFlow = src.slice(saveIdx, closeIdx);
  assert(!/^\s*scheduleSave\(\);\s*$/m.test(saveFlow), 'D2 保存流程内已无残留的 scheduleSave() 排队');
  assert(/saveBtn\.disabled = true/.test(saveFlow) && /finally/.test(saveFlow), 'D2 落盘期间禁用保存按钮并在 finally 恢复');
}

section('v1.3.0 D3 完整 Delta 改图标签不再被静默吞掉');
{
  const st = freshState();
  st.settings.imgProvider = 'openai';
  st.settings.openaiImgApiKey = 'sk';
  st.settings.imgBaseUrl = 'https://gw.example.com/v1';
  st.settings.openaiImgModel = 'qwen-image';
  st.settings.imgTrigger = 'asked';
  const tag = '<IMAGE mode="edit" ref="last" change="坐姿改为坐在床边双腿自然分开，一手撑在身后床面，身体微微后仰" keep="人物五官、发型、表情、白皙肩颈与裸露肩头肌肤、卧室床头暖黄台灯与半拉窗帘背景、深夜柔和室内光线" subject="self" size="864x1536" />';
  setMsg([
    { id: 'a1', role: 'assistant', image: 'data:image/png;base64,EE1', imgPrompt: '床边自拍', imgSubject: 'self', imgIsEdit: false, createdAt: 1 },
    { id: 'u1', role: 'user', text: '坐床上把腿分开些给我看', createdAt: 2 }
  ]);
  const out = parseAssistantOutput(tag);
  assert(out.newImages.length === 1, `D3 正例：完整 Delta 标签保留 1 张图（实际 ${out.newImages.length}）`);
  assert(out.newImages[0]?.ref === 'last', 'D3 正例：ref="last" 被信任保留');
  assert(Boolean(out.newImages[0]?.prompt), 'D3 正例：合成后的改图 prompt 非空');
  assert(out.newImages[0]?.isDeltaPrompt === true, 'D3 正例：标记为 Delta 改图指令');
  // 负向守卫 1：无近期图（非热窗）→ 仍不信任
  setMsg([
    { id: 'a0', role: 'assistant', text: '嗯嗯', createdAt: 1 },
    { id: 'u1', role: 'user', text: '坐床上把腿分开些给我看', createdAt: 2 }
  ]);
  assert(parseAssistantOutput(tag).newImages.length === 0, 'D3 负例：非热窗时 ref="last" 不被信任并被过滤');
  // 负向守卫 2：热窗但用户只是纯夸赞 → 仍不信任
  setMsg([
    { id: 'a1', role: 'assistant', image: 'data:image/png;base64,EE1', imgPrompt: '床边自拍', imgSubject: 'self', createdAt: 1 },
    { id: 'u1', role: 'user', text: '真好看', createdAt: 2 }
  ]);
  assert(parseAssistantOutput(tag).newImages.length === 0, 'D3 负例：热窗纯夸赞时 ref="last" 不被信任并被过滤');
}

section('v1.3.0 V1 视口兜底与 adjustResize 硬校验');
{
  const yml = readFileSync(join(ROOT, '.github/workflows/build-apk.yml'), 'utf8');
  assert(/grep -q 'windowSoftInputMode="adjustResize"' android\/app\/src\/main\/AndroidManifest\.xml \|\| exit 1/.test(yml), 'V1 构建注入后硬校验 adjustResize');
  const appSrc = readFileSync(join(ROOT, 'js/app.js'), 'utf8');
  // v1.4.2 R-05：键盘判定从「焦点在输入框」改为几何判定，收键盘后清内联高度
  assert(/function isKeyboardLikelyOpen\(\)/.test(appSrc) && /vv\.height < window\.innerHeight \* 0\.8/.test(appSrc),
    'v1.4.2 R-05 键盘改为几何判定（可视高度缩水 20% 或视口上推）');
  assert(/removeProperty\('--app-height'\)/.test(appSrc), 'v1.4.2 R-05 收键盘后清内联高度，回落 100dvh');
  assert(/scheduleViewportSettle/.test(appSrc) && /setTimeout\(\(\) => \{ syncViewportHeight\(\); \}, 400\)/.test(appSrc),
    'v1.4.2 R-05 resize 停止后 400ms 稳定校正');
  assert(!/const vh = window\.visualViewport \? window\.visualViewport\.height : window\.innerHeight;/.test(appSrc), 'V1 不再无条件用 visualViewport.height 当 --app-height');
  const listeners = (appSrc.match(/addEventListener\('focusout'/g) || []).length;
  assert(listeners === 1, `V1 focusout 模块级只注册一次（实际 ${listeners}）`);
  const foIdx = appSrc.indexOf("document.addEventListener('focusout'");
  const foBody = appSrc.slice(foIdx, foIdx + 800);
  assert(/window\.innerWidth >= 520/.test(foBody), 'V1 focusout 带窄屏守卫（< 520）');
  assert(/\^\(INPUT\|TEXTAREA\|SELECT\)\$/.test(foBody), 'V1 focusout 带非输入态守卫');
  assert(!foBody.includes('window.scrollTo(0, 0)'), 'V1/v1.4.2 R-05 focusout 不再执行无效 scrollTo');
  assert(/setTimeout\([\s\S]{0,700}?,\s*120\)/.test(foBody), 'V1 延时约 120ms 再校正');
}

section('v1.3.0 UX-1 生图配置层级拍平');
{
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
  const cfgFieldsIdx = html.indexOf('id="imgConfigFields"');
  const baseIdx = html.indexOf('id="imgBaseUrlField"');
  const advIdx = html.indexOf('id="accImgAdvanced"');
  assert(baseIdx > cfgFieldsIdx && baseIdx < advIdx, '#imgBaseUrlField 已在 #imgConfigFields 主区（#accImgAdvanced 之前）');
  assert(html.indexOf('id="cfgImgBaseUrl"') < advIdx, '#cfgImgBaseUrl 不再位于高级抽屉内');
  const modelSrc = readFileSync(join(ROOT, 'js/ui-settings-model.js'), 'utf8');
  assert(html.includes('data-model-tab="chat"') && html.includes('data-model-tab="img"') && html.includes('data-model-tab="tts"'), '模型页三段胶囊齐备（对话/拍照/语音）');
  const ctrl = readFileSync(join(ROOT, 'js/ui-settings.js'), 'utf8');
  const badgeSrc = ctrl.slice(ctrl.indexOf("$('accImgAdvancedBadge')"), ctrl.indexOf('// ---- 移动端滚动'));
  assert(!badgeSrc.includes('cfgImgBaseUrl'), '高级生图角标不再计入 cfgImgBaseUrl');
}

section('v2 示例只入 SOUL，不伪装真实历史；窗口锚点隔离');
{
  const st = freshState();
  st.characters[0].soulMd = '## 说话示范\n用户：虚构加班到十点\n角色：饭还热着。';
  setMsg([{ id: 'real', role: 'user', text: '真实历史', createdAt: 1 }]);
  assert(buildSystemPrompt().includes('虚构加班到十点'), '说话示范保留在 SOUL');
  assert(!JSON.stringify(buildConversationHistory().msgs).includes('虚构加班到十点'), '示范不混入真实历史');

  // ---- N2：窗口锚点按档位隔离，切档后旧锚点不挡回看 ----
  const st2 = freshState();
  st2.settings.imgProvider = 'off';
  st2.settings.contextMode = 'short';
  const charId2 = st2.activeCharId || '';
  setMsg(Array.from({ length: 12 }, (_, i) => ({
    id: `n2_${i}`, role: i % 2 ? 'assistant' : 'user', text: `消息${i}`, createdAt: i + 1
  })));
  runtime.windowAnchorByChar = new Map();
  runtime.windowAnchorByChar.set(`${charId2}@short@main`, 6);
  const histShort = buildConversationHistory();
  assert(histShort.windowStartIndex === 6, 'N2 short 档：已攒的锚点照常生效');
  st2.settings.contextMode = 'long';
  const histLong = buildConversationHistory();
  assert(histLong.windowStartIndex === 0, 'N2 切 long 档：short 锚点不再挡旧历史，从 0 重新看全');

}
section('v2 整理提案保护正在使用的长期记忆');
{
  const st = freshState(), char = st.characters[0];
  st.settings.baseUrl = 'https://gw.example.com/v1'; st.settings.apiKey = 'sk-chat'; st.settings.model = 'chat-test';
  char.memoryMd = 'Coffee：每天两杯美式，不加糖。\n约定周末爬山。';
  char.dailyLogs = {}; char.lastCuratedMsgId = ''; char.lastCuratedAt = 0;
  setMsg(Array.from({ length: 20 }, (_, i) => ({ id: 'c' + i, role: i % 2 ? 'assistant' : 'user', text: '第 ' + i + ' 条咖啡对话', createdAt: i + 1 })));
  char.messages = st.messages;
  const prevMemory = char.memoryMd, realFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ dailyAppend: ['今天聊手冲。'], memoryPatch: '偏好手冲，不加糖。', diffHint: '更新咖啡偏好' }) } }] }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  try { await curateCharacter(char.id, { force: true }); } finally { globalThis.fetch = realFetch; }
  assert(requests === 1, '统一整理器单次请求');
  assert(char.memoryMd === prevMemory && char.memoryMdPending?.content === '偏好手冲，不加糖。', '后台仅产出提案，不覆写约定或偏好');
  assert(char.dailyLogs[todayKey()]?.includes('今天聊手冲。') && getLastCuratedMsgId(char) === 'c19', '日志与当前分支水位同时提交');
  acceptMemoryProposal(char.id);
  assert(char.memoryMd === '偏好手冲，不加糖。' && char.memoryMdPrev === prevMemory, '采纳提案保留上次快照');
  undoMemoryMerge(char.id);
  assert(char.memoryMd === prevMemory, '撤销恢复原有长期记忆');
}

section('v1.3.0 消息操作统一为长按入口');
{
  const chatSrc = readFileSync(join(ROOT, 'js/ui-chat.js'), 'utf8');
  // 短按：不再有任何操作行展开逻辑
  assert(!chatSrc.includes('show-actions'), '短按不再置 show-actions（全文件无残留）');
  assert(!/classList\.add\('show-actions'\)/.test(chatSrc), '不存在 show-actions 展开调用');
  assert(!chatSrc.includes('msg-actions'), '行内操作行构造代码（msg-actions）已删除');
  assert(/function attachMsgTap\(row, bubble\)/.test(chatSrc), '短按收敛为 attachMsgTap');
  assert(/if \(!selectMode\) return;/.test(chatSrc), '非多选态短按直接返回（点气泡无反应）');
  assert(/row\.querySelector\('\.msg-select-chk'\)\?\.click\(\)/.test(chatSrc), '多选态点气泡仍切换勾选');
  // 长按浮层：原 7 项 + 编辑 + 删到底
  for (const label of ['复制', '引用', '重说', '从此分支', '多选', '删除']) {
    assert(new RegExp(`label: '${label}'`).test(chatSrc), `长按菜单保留「${label}」`);
  }
  assert(/'取消收藏' : '收藏'/.test(chatSrc), '长按菜单保留「收藏 / 取消收藏」');
  assert(/label: '编辑'/.test(chatSrc), '长按菜单新增「编辑」');
  assert(/label: '删到底'/.test(chatSrc), '长按菜单新增「删到底」');
  assert(/startInlineEdit\(targetRow\.querySelector\('\.bubble'\), msgItem\)/.test(chatSrc), '「编辑」复用行内编辑器（取行内 .bubble）');
  assert(/if \(m\.stickerId \|\| m\.stickerImg\) return;/.test(chatSrc), '「编辑」限定非表情消息');
  assert(/posNow < runtime\.state\.messages\.length - 1/.test(chatSrc), '「删到底」仅非最后一条出现');
  assert(/function deleteFromMessage\(m\)/.test(chatSrc) && /确定把这一条和后面的共/.test(chatSrc), '「删到底」复用确认后整段删除逻辑');
  assert(/lpTimer = setTimeout\(\(\) => \{[\s\S]{0,160}?hapticMedium\(\);[\s\S]{0,40}?openPopoverForMsg\(\);[\s\S]{0,20}?\}, 420\)/.test(chatSrc), '触屏长按 420ms 打开浮层');
  // 桌面右键入口 + 触屏不重复弹两次
  assert(/addEventListener\('contextmenu'/.test(chatSrc), '桌面端 contextmenu 打开同一浮层');
  assert(/ev\.preventDefault\(\);[\s\S]{0,120}?Date\.now\(\) - lastTouchAt < 900/.test(chatSrc), '触屏仍只走 420ms 长按（contextmenu 去重）');
  // 右滑引用与多选点选保持不动
  assert(/dx > 16 && dy < 24/.test(chatSrc) && /dx >= 42/.test(chatSrc), '右滑引用（dx>16 拖动 / 42 触发）保留');
  // 死 CSS 清理，但行内编辑器按钮样式要留
  const css = readFileSync(join(ROOT, 'styles/main.css'), 'utf8');
  assert(!css.includes('.msg-actions') && !css.includes('show-actions') && !css.includes('.msg-act-time'), '操作行相关死 CSS 已清理');
  assert(css.includes('.msg-act-btn {'), '行内编辑器按钮 .msg-act-btn 样式保留');
}

section('v1.3.1 真机问题回归（第 1–5 条 / issue #1–#6）');
{
  const css = readLf('styles/main.css');
  const html = readLf('index.html');
  // 窄屏给角色切换与新建留出空间，徽标元素本身保留。
  const narrow = (css.match(/@media \(max-width: 480px\) \{([\s\S]*?)\n\}/) || ['', ''])[1];
  assert(/\.mode-badge\s*\{[^}]*display:\s*none/.test(narrow), '#1 ≤480px 下 .mode-badge 隐藏，保留顶栏角色操作空间');
  assert(!/\.mode-badge\s*\{[^}]*max-width:\s*72px/.test(css), '#1 旧的 72px 压缩规则已移除');
  assert(html.includes('id="modeBadge"'), '#1 #modeBadge 元素保留（JS 仍引用它）');
  // #2 键盘开合分流取高
  const appSrc = readLf('js/app.js');
  // v1.4.2 R-05：不再用焦点推断键盘，改几何判定
  assert(/function isKeyboardLikelyOpen\(\)/.test(appSrc), '#2 引入几何键盘判定函数');
  assert(/vv\.height < window\.innerHeight \* 0\.8/.test(appSrc) && !/\(vv\.offsetTop \|\| 0\) > 0/.test(appSrc), '#2 仅按可视高度缩水判定键盘，去掉 offsetTop 自锁');
  assert(/style\.setProperty\('--app-height', vv\.height \+ 'px'\)/.test(appSrc), '#2 开键盘时用 visualViewport.height');
  assert(/addEventListener\('focusout'/.test(appSrc) && (appSrc.match(/addEventListener\('focusout'/g) || []).length === 1, '#2 focusout 兜底仍只注册一次');
  // #3 长按不再冒系统选字手柄
  const bubbleRule = (css.match(/\n\.bubble \{([\s\S]*?)\n\}/) || ['', ''])[1];
  assert(/-webkit-user-select:\s*none/.test(bubbleRule) && /[^-\w]user-select:\s*none/.test(bubbleRule), '#3 .bubble 关闭系统选字');
  // #4 长按菜单尺寸
  // 菜单尺寸三条断言已由 v1.3.2 的竖排列表取代（260px / 6px 4px / 14px 不再成立），见下方 v1.3.2 分节
  // #5 自定义分辨率向下取整到 32 的倍数
  assert(normalizeImgCustomSize('900x1350') === '896x1344', '#5 900x1350 → 896x1344');
  assert(normalizeImgCustomSize('1000x700') === '992x672', '#5 1000x700 → 992x672');
  assert(normalizeImgCustomSize('1024x1024') === '1024x1024', '#5 1024x1024 本身是 32 倍数保持不变');
  assert(normalizeImgCustomSize('900') === '' && normalizeImgCustomSize('abc') === '' && normalizeImgCustomSize('900x') === '', '#5 格式非法 → 空串');
  assert(normalizeImgCustomSize('') === '' && normalizeImgCustomSize(null) === '' && normalizeImgCustomSize(undefined) === '', '#5 空值 → 空串');
  assert(normalizeImgCustomSize('900*1350') === '896x1344', '#5 星号写法同样归一化');
  const stSrc = readFileSync(join(ROOT, 'js/state.js'), 'utf8');
  assert(/mergedSettings\.imgCustomSize = normalizeImgCustomSize\(mergedSettings\.imgCustomSize\)/.test(stSrc), '#5 state 归一化处接入');
  assert(/runtime\.state\.settings\.imgCustomSize = normalizeImgCustomSize\(model\.els\.cfgImgCustomSize\?\.value \|\| ''\)/.test(readFileSync(join(ROOT, 'js/ui-settings.js'), 'utf8')), '#5 保存处接入');
  const modelSrc = readFileSync(join(ROOT, 'js/ui-settings-model.js'), 'utf8');
  assert(/addEventListener\('change', \(\) => \{[\s\S]{0,200}?normalizeImgCustomSize\(cfgImgCustomSize\.value\)/.test(modelSrc), '#5 输入框 change 回显取整值');
  assert(!/addEventListener\('input', \(\) => \{[\s\S]{0,120}?normalizeImgCustomSize/.test(modelSrc), '#5 input 阶段不抢改');
  const migrated = normalizeState({ settings: { _v: 13, imgCustomSize: '900X1350' } });
  assert(migrated.settings.imgCustomSize === '896x1344', '#5 载入旧值 900X1350 归一化为 896x1344');
  // #7 图片消息不弹长按/右键菜单
  const chatSrc = readLf('js/ui-chat.js');
  const popIdx = chatSrc.indexOf('const openPopoverForMsg = () => {');
  const imgGuardIdx = chatSrc.indexOf('if (msgItem.image) return;', popIdx);
  const actsIdx = chatSrc.indexOf('const acts = [];', popIdx);
  assert(popIdx > 0 && imgGuardIdx > popIdx && imgGuardIdx < actsIdx, '#7 长按/右键入口对图片消息提前 return');
  assert(/if \(msgItem\.image\) return; \/\/ 图片消息：不震也不弹菜单/.test(chatSrc), '#7 长按定时器对图片不震动也不弹菜单');
  assert(/if \(msgItem\.image\) return;\s*ev\.preventDefault\(\);/.test(chatSrc), '#7 右键入口对图片提前 return（不夺取系统菜单）');
  assert(/img\.onclick = e =>/.test(chatSrc), '#7 点图开 lightbox 未受影响');
  assert(/dx > 16 && dy < 24/.test(chatSrc), '#7 右滑引用逻辑未受影响');
  // #7b 大图「删除这张」
  assert(html.includes('id="lightboxDeleteBtn"'), '#7b 大图含「删除这张」按钮');
  assert(/\.lightbox-act-btn\.danger \{/.test(css), '#7b 删除按钮带 danger 样式');
  const delIdx = chatSrc.indexOf("const lightboxDeleteBtn = document.getElementById('lightboxDeleteBtn')");
  assert(delIdx > 0, '#7b 已绑定删除按钮点击');
  const delEndIdx = chatSrc.indexOf('const lightboxPromptBtn', delIdx);
  const delBody = chatSrc.slice(delIdx, delEndIdx > delIdx ? delEndIdx : delIdx + 1200);
  assert(delBody.includes('currentLightboxMsgId'), '#7b 用当前大图的消息 id 定位');
  assert(delBody.includes('deleteSingleMessage(target)') && delBody.includes('closeLightbox()'), '#7b 复用单条删除并关闭大图');
  assert(/if \(delBtn\) delBtn\.style\.display = currentLightboxMsgId \? 'inline-flex' : 'none';/.test(chatSrc), '#7b 仅消息来源的大图显示删除按钮');
  // #8 视口偏移兜底
  const scrollBinding = appSrc.match(/(?:window\.visualViewport|vv)\.addEventListener\('scroll', \(\) => \{([\s\S]*?)\n  \}\);/);
  assert(Boolean(scrollBinding), '#8 注册 visualViewport scroll 监听');
  const scrollBody = scrollBinding?.[1] || '';
  assert(scrollBody.includes('requestAnimationFrame') && scrollBody.includes('viewportScrollRaf'), '#8 同帧视口滚动合并归位');
  assert(/if \(vv\.offsetTop > 0\) window\.scrollTo\(0, 0\)/.test(scrollBody), '#8 视觉视口偏移时归零窗口，不跳过键盘开启态');
  assert(/if \(!isKeyboardLikelyOpen\(\)\) syncViewportHeight\(\)/.test(scrollBody), '#8 键盘收起时同步恢复高度');
  const foIdx = appSrc.indexOf("document.addEventListener('focusout'");
  const foBody = appSrc.slice(foIdx, foIdx + 900);
  const syncInFo = foBody.indexOf('syncViewportHeight();');
  assert(syncInFo > 0, '#8 focusout 回调内重算视口高度');
  assert(!foBody.includes('const vvTop ='), '#8 focusout 不再做无效的 scrollTo 归位');
}

section('v1.3.2 编辑选字 + 菜单竖排与锚定');
{
  const css = readFileSync(join(ROOT, 'styles/main.css'), 'utf8');
  const v1Src = readFileSync(join(ROOT, 'js/ui-v1.js'), 'utf8');
  const chatSrc = readFileSync(join(ROOT, 'js/ui-chat.js'), 'utf8');
  // 事项 1：编辑框单独放开选字，气泡正文仍禁
  assert(/\.bubble textarea,\s*\.bubble \.bubble-edit-ta \{[\s\S]{0,140}?user-select: text;/.test(css), '编辑框单独放开 user-select: text');
  assert(/-webkit-user-select: text/.test(css), '编辑框兼容 -webkit 前缀');
  // v1.5.2：长按菜单升级为 4 列线性 SVG 宫格（沿用气泡矩形定位）
  const popoverRule = (css.match(/\n\.msg-popover \{([\s\S]*?)\n\}/) || ['', ''])[1];
  assert(/display:\s*grid/.test(popoverRule) && /grid-template-columns:\s*repeat\(4,\s*minmax\(56px,\s*1fr\)\)/.test(popoverRule), '菜单为 4 列自适应宫格');
  assert(/width:\s*max-content/.test(popoverRule) && /border-radius:\s*16px/.test(popoverRule), '宽度随内容、圆角 16px');
  assert(/max-height:\s*70vh/.test(popoverRule) && /overflow-y:\s*auto/.test(popoverRule), '超高时菜单内部可滚（max-height 70vh）');
  assert(/position:\s*fixed/.test(popoverRule), '菜单 position: fixed，left/top 由 JS 写入');
  const btnRule = (css.match(/\n\.msg-popover-btn \{([\s\S]*?)\n\}/) || ['', ''])[1];
  assert(/flex-direction:\s*column/.test(btnRule) && /align-items:\s*center/.test(btnRule), '菜单项为上图标下文字纵排');
  assert(/background:\s*transparent/.test(btnRule), '菜单项透明底');
  assert(/\.msg-popover-ico svg \{ width:\s*17px;\s*height:\s*17px/.test(css), '线性 SVG 图标 17px');
  assert(/\.msg-popover-backdrop\.show \{ display: block; \}/.test(css), 'backdrop 改 block，不再居中');
  // 事项 2b：按气泡 rect 定位
  assert(/targetRow\.querySelector\('\.bubble'\) \|\| targetRow/.test(chatSrc), '取气泡 rect（不是整行）');
  assert(/openMsgContextPopover\(acts, anchorEl\.getBoundingClientRect\(\), msgItem\.role === 'user'\)/.test(chatSrc), '传入 rect 与左右阵营');
  assert(/const POPOVER_EDGE = 12/.test(v1Src) && /const POPOVER_GAP = 8/.test(v1Src), '留白 12px / 间距 8px');
  assert(/let left = alignRight \? \(anchorRect\.right - w\) : anchorRect\.left;/.test(v1Src), '自己的消息右对齐、AI 消息左对齐');
  assert(/Math\.max\(POPOVER_EDGE, Math\.min\(left, vw - w - POPOVER_EDGE\)\)/.test(v1Src), '水平方向 clamp 到屏幕边');
  assert(/let top = anchorRect\.top - h - POPOVER_GAP;/.test(v1Src), '优先贴气泡上方');
  assert(/below \+ h <= vh - POPOVER_GAP/.test(v1Src), '上方放不下翻到下方，否则贴顶');
  assert(/box\.style\.visibility = 'hidden'/.test(v1Src), '先藏起来量宽高（不闪一下）');
  assert(/addEventListener\('scroll', onScroll, true\)/.test(v1Src) && /addEventListener\('resize', onResize\)/.test(v1Src), '滚动 / resize 直接关菜单');
  assert(/box\.contains\(ev\.target\)/.test(v1Src), '菜单自身滚动不误关');
  assert(/function detachPopoverWatch/.test(v1Src) && /removeEventListener\('scroll', _popoverWatch\.onScroll, true\)/.test(v1Src), '关闭时把两个监听一起卸掉');
  assert(/getIconSvg\(act\.icon/.test(v1Src), '菜单图标统一走 ui-icons SVG');
  // 图片长按仍不弹菜单（v1.3.1 #7 的规矩不变）
  assert(/if \(msgItem\.image\) return;/.test(chatSrc), '图片消息仍不弹菜单');
  assert(/if \(msgItem\.image\) return;\s*ev\.preventDefault\(\);/.test(chatSrc), '图片右键仍在 preventDefault 之前 return（不夺系统菜单）');
}

// =====================================================================
// v1.3.3 修复回归（P0 / D 区）
// 这一节全部是「防回退」断言：每一条对应一个已经踩过的坑，
// 改动相关代码时必须仍然成立，否则说明老 bug 被改回来了。
// =====================================================================
{
  section('v1.3.3 P0-1 群聊态与 typingRow 脱离');
  const chat = readFileSync(join(ROOT, 'js/ui-chat.js'), 'utf8');
  const widgetsSrc = readFileSync(join(ROOT, 'js/ui-widgets.js'), 'utf8');
  const appSrc = readFileSync(join(ROOT, 'js/app.js'), 'utf8');
  assert(/function insertIntoChatScroll\(el\)/.test(chat), '存在统一的插入 helper');
  assert(/typingRow\.parentNode === chatScroll\) chatScroll\.insertBefore\(el, typingRow\)/.test(chat),
    'typingRow 挂在容器里才插前面，否则退化为 appendChild');
  assert(!/chatScroll\.insertBefore\(row, typingRow\)/.test(chat), '不再有裸的 insertBefore(row, typingRow)');
  assert(/if \(runtime\.state\.activeGroupId\) return(?: m)?;/.test(chat), 'appendChatMessage 在群聊态不碰 DOM');
  assert(/runtime\.state\.activeGroupId \|\| !runtime\.pendingEventQueue\.length/.test(widgetsSrc),
    'flushWidgetEvents 在群聊态不消费事件队列');
  assert(/if \(st\.activeGroupId\) return;/.test(appSrc), 'checkInterruptedReply 在群聊态直接返回');
  assert(/if \(runtime\.isBusy\) \{ showWarn\('TA 还在回复，等这条说完再建群', false, null, 2800\); return; \}/.test(
    readFileSync(join(ROOT, 'js/ui-v1.js'), 'utf8')), '建群前检查 isBusy');

  section('v1.3.3 P0-2 生图渠道切回魔搭');
  const modelSrc = readFileSync(join(ROOT, 'js/ui-settings-model.js'), 'utf8');
  assert(/cfgImgApiKey\.disabled = false;/.test(modelSrc) && /cfgImgApiKey\.style\.opacity = '1';/.test(modelSrc),
    '切回魔搭时复原 disabled / opacity');
  assert(/cfgImgApiKey\.placeholder = 'ms-\.\.\.';/.test(modelSrc), 'placeholder 复位为 ms-...');

  section('v1.3.3 P0-3 流式预览正则顺序');
  assert(chat.includes('stripToolTags'), '流式预览共用 tools 清洗，不再保留旧 affection 正则');
  assert(stripToolTags('前<ACT op="mood" delta="1"/>中<ACT op="forget" q="未闭合') === '前中', '先剥离完整 ACT 再截断未闭合尾部');
  assert(stripToolTags('<WIDGET title="示例"><script>const x="</WIDGET>";</script><div>内容</div></WIDGET>尾文') === '尾文', '流式剥离与最终解析共用安全组件边界');

  section('v1.3.3 P0-4 生图未就绪时的兜底');
  assert(/\(newImages\.length && isImageGenReady\(\)\) \? \[\] : \['嗯？刚刚走神了，再跟我说一遍？'\]/.test(chat),
    'finalBubbles 兜底叠加 isImageGenReady()');
  assert(/isImageGenReady/.test(chat), 'ui-chat 正常引用 isImageGenReady');

  section('v1.3.3 P0-5 热窗按轮次');
  const promptSrc = readFileSync(join(ROOT, 'js/prompt.js'), 'utf8');
  assert(/lastImgInfo\.turnsAgo <= 3/.test(readLf('js/tools.js')), 'ref 门控用 turnsAgo <= 3');
  assert(/lastImgForWindow\.turnsAgo <= 3/.test(promptSrc), 'needImage 热窗同口径');
  assert(!/\.slice\(-4\)\.some\(m => m\.image\)/.test(promptSrc), '不再有 slice(-4) 的条数热窗');

  section('v1.3.3 P0-6 IDB 连接失效后重连');
  const storageSrc = readFileSync(join(ROOT, 'js/storage.js'), 'utf8');
  assert(/resetDbV2Connection/.test(storageSrc), 'storage 引入连接重置');
  assert(/resetDbV2Connection\(\);\s*\n\s*try \{\s*\n\s*await writeV2State\(value\);/.test(storageSrc),
    '失败后重置连接并重试一次');
  assert(/throw retryErr;/.test(storageSrc), '重试仍失败直接抛，不静默降级写 localStorage');

  section('v1.3.3 P0-7 媒体缺失不发给上游');
  const llmSrc = readFileSync(join(ROOT, 'js/llm.js'), 'utf8');
  assert(/hm\.content\.splice\(i, 1\)/.test(llmSrc), '解析不到媒体时移除该分片');
  assert(/图片文件已丢失/.test(llmSrc), '用文本告知模型图丢了');
  assert(/if \(!hm\.content\.length\)/.test(llmSrc), '纯图消息被清空后补占位');

  section('v1.3.3 P0-8 现做一个跳转');
  assert(/chatInput\.focus\(\{ preventScroll: true \}\)/.test(widgetsSrc), '聚焦使用 preventScroll');
  assert(/setTimeout\(focusInput, 300\)/.test(widgetsSrc), '聚焦延后到切页动画结束');
  assert(!/window\.scrollTo\(0, 0\)/.test(widgetsSrc), 'v1.4.2 R-05 去掉聚焦后的空转 scrollTo');

  section('v1.3.3 D-2 / D-3 分支与编辑');
  const stateSrc = readFileSync(join(ROOT, 'js/state.js'), 'utf8');
  const imageGenSrc = readFileSync(join(ROOT, 'js/image-gen.js'), 'utf8');
  assert(/activeBranch\.messages = card\.messages;/.test(stateSrc), '冷启动把当前分支指到 card.messages');
  assert(/function rebindActiveBranch/.test(imageGenSrc), '生图清理后重建分支引用');
  assert(/sp\.className = 'bubble-text';/.test(chat), 'AI 消息正文渲染进独立 .bubble-text');
  assert(/m\.candidates\[m\.activeCandidateIdx\] = nextVal;/.test(chat), '编辑同步写回候选槽');

  section('v1.3.3 D-4 / D-5 / P1 其余');
  assert(/附件过长，已按当前上下文预算截断/.test(promptSrc), '超长附件按预算截断');
  assert(/API Key 含非法字符/.test(llmSrc), '非法 Key 提前拦截，不误判成断网');
  assert(/baseDelayMs = 8000/.test(imageGenSrc), '429 改指数退避');
  assert(/memoryMdPending/.test(stateSrc) && /MEMORY\.md/.test(promptSrc) && !/manualMemorySummary/.test(promptSrc),
    '长期文档与待采纳提案独立存储，旧印象不再注入');
  assert(/constant: raw\.constant !== undefined \? Boolean\(raw\.constant\) : keys\.length === 0/.test(
    readFileSync(join(ROOT, 'js/worldbook.js'), 'utf8')), '世界观触发词留空自动常驻');
  const backHandler = appSrc.slice(appSrc.indexOf("addListener('backButton'"));
  assert(backHandler.includes('ui.closeMarkdownEditor?.()') && backHandler.includes('ui.closeCompanionHome?.()')
    && backHandler.indexOf('ui.closeMarkdownEditor?.()') < backHandler.indexOf('ui.closeCompanionHome?.()'),
    '返回键经 UI bridge 先关闭 Markdown 编辑器，再关闭伴侣主页');
  assert(/\[\^>"'\]/.test(promptSrc), 'IMAGE 正则支持引号内含 >');
}

// ===== v1.4.0 记忆 2.0 / 防飘 / 语音条：源码级护栏 =====
{
  const read = f => { try { return readFileSync(join(ROOT, f), 'utf8'); } catch { return ''; } };
  const curatorSrc = read('js/curator.js');
  const ttsSrc = read('js/tts.js');
  const utilitySrc = read('js/utility-llm.js');
  const remindersSrc = read('js/reminders.js');
  const promptSrcV14 = read('js/prompt.js');
  const stateSrcV14 = read('js/state.js');

  assert(!existsSync(join(ROOT, 'js/episodes.js')), '旧事件卡模块已退役');
  assert(curatorSrc.includes('lastCuratedMsgId') && curatorSrc.includes('dailyAppend') && curatorSrc.includes('memoryPatch'), '统一整理器单水位/日志/提案贯通');
  assert(!/voiceSamples|moodCarry|buildEpisodeSection|TURN_REMINDER|naturalIronRules/.test(promptSrcV14), 'prompt 不再含旧记忆与节奏层');
  assert(!existsSync(join(ROOT, 'js/daily-life.js')) && !existsSync(join(ROOT, 'js/diary.js')), '旧生活切片与日记模块保持退役');
  assert(/audio\/speech/.test(ttsSrc), 'TTS 走 OpenAI 兼容 /audio/speech');
  assert(/saveMediaFromBytes\(buf, 'mp3', 'audio\/mpeg'\)/.test(ttsSrc), '语音落盘为 media:*.mp3');
  assert(/charVoice \|\| String\(st\.ttsVoice/.test(ttsSrc), '角色专属音色优先于全局');
  assert(/describeUserImage/.test(utilitySrc) && /userImgCaption/.test(promptSrcV14),
    '用户发图生成图注并带入历史');
  assert(/contextNotify/.test(remindersSrc) && /REMINDER_ID_MIN = 2001/.test(remindersSrc),
    '情境记挂走独立通知槽并受开关控制');
  assert(/groupMemory/.test(read('js/group-chat.js')), '群聊趣事提炼受开关控制');
  assert(/getUtilityConfig/.test(utilitySrc) && /utilityModel/.test(stateSrcV14),
    '轻量副模型通道贯通');
  assert(/LEGACY_LONG_TIER/.test(read('js/presets.js')) && /LEGACY_LONG_TIER\.chars/.test(stateSrcV14),
    '旧超长窗口一次性迁移到推荐档');

  // ---- v1.4.1 缺陷修复护栏（来自冒烟缺陷报告）----
  const settingsSrc = read('js/ui-settings.js');
  const modelSrc = read('js/ui-settings-model.js');
  assert(curatorSrc.includes('libraryEpoch') && curatorSrc.includes('memoryResetEpoch') && curatorSrc.includes('getMsgArrayRev'), '整理器保留库、记忆和消息 revision 竞态守卫');
  assert(promptSrcV14.includes('今日日志') && promptSrcV14.includes('skill:widget'), '日志与按需技能替代旧 context_memo 硬预算');
  assert(/playToken/.test(ttsSrc), '语音播放加令牌，连点两条不会双播');
  assert(/isTtsReady\(trialConfig\)/.test(settingsSrc) && !/prev\.provider/.test(settingsSrc),
    '试听不再回填旧快照覆盖已保存配置');
  assert(/draft\.ttsReuseChat !== false/.test(modelSrc), '复用开关读写同一份草稿');
  assert(/pickReminderId/.test(remindersSrc) && /hasSameMoment/.test(remindersSrc),
    '情境记挂用多槽位，多条提醒不会互相顶掉');
  assert(/loadFromState\(\);[\s\S]{0,160}syncKeyHelpVisibility\(\);/.test(settingsSrc),
    '打开设置即按 Key 是否为空决定引导显隐');

  // ---- v1.4.2 缺陷修复护栏 ----
  const chatSrcV142 = read('js/ui-chat.js');
  const backupSrcV142 = read('js/backup.js');
  const mediaSrcV142 = read('js/media-store.js');
  const groupSrcV142 = read('js/group-chat.js');
  const appSrcV142 = read('js/app.js');
  const htmlV142 = readFileSync(join(ROOT, 'index.html'), 'utf8');
  assert(backupSrcV142.includes('getMediaReferenceSlots(copy)') && mediaSrcV142.includes("['image', 'stickerImg', 'voiceUrl']"),
    'R-02 备份通过共享媒体槽位收集语音条 voiceUrl');
  assert(/mp3: 'audio\/mpeg'/.test(mediaSrcV142) && /'audio\/mpeg': 'mp3'/.test(mediaSrcV142), 'R-02 音频 MIME 双向映射');
  assert(/BACKUP_FORMAT_VERSION = 4/.test(backupSrcV142) && /formatVersion: BACKUP_FORMAT_VERSION/.test(backupSrcV142), 'v1.6.5 备份格式版本 4（支持加密媒体封包 archive.enc）');
  assert(/\^data:\(\(\?:image\|audio\)/.test(mediaSrcV142), 'R-02 dataURL 接受 audio/*');
  assert(curatorSrc.includes('lastCuratedAt'), '单水位保留时间回退能力');
  assert(/restoreScheduledReminders/.test(remindersSrc) && /contextReminders/.test(remindersSrc),
    'R-04 提醒持久化并在启动时重建');
  assert(/m\.charName \|\| m\.speakerName/.test(groupSrcV142), 'R-07 群聊趣事读 charName 而非 speakerName');
  assert(/err\.name === 'AbortError'\)[\s\S]{0,220}interruptForNewSend/.test(chatSrcV142), 'R-08 AbortError 分支也看 interruptForNewSend');
  assert(/storageDegraded/.test(read('js/state.js')), 'R-09 存档损坏时进入只读降级');
  assert(/isKeyboardLikelyOpen/.test(appSrcV142) && /removeProperty\('--app-height'\)/.test(appSrcV142), 'R-05 键盘几何判定与收键盘清高度');
  assert(/PHOTO_ECHO_RE = \/\\\[\\s/.test(read('js/tools.js')) && read('js/tools.js').includes('[\\s\\S]{4,1200}'),
    'R-01 方括号正则放宽到 1200 字并允许换行');
  assert(/echoRecovered/.test(read('js/tools.js')), 'R-01 恢复的改图带强意图标记');
  const creationPanel = htmlV142.match(/<details\b[^>]*id="boardCreatePanel"[\s\S]*?<\/details>/)?.[0] || '';
  assert(creationPanel.includes('id="boardTplBar"') && creationPanel.includes('id="quickBar"') && !creationPanel.includes('board-tpl-fold'),
    'R-11 模板与 AI 制作收在同一个添加折叠区，不再嵌套模板折叠');
  const management = htmlV142.match(/<section\b[^>]*data-profile-pane="manage"[\s\S]*?<\/section>/)?.[0] || '';
  const maintenance = management.match(/<details\b[^>]*id="profileMaintenanceFold"[\s\S]*?<\/details>/)?.[0] || '';
  assert(maintenance.includes('id="clearCurrentChatBtn"') && maintenance.includes('id="deleteCharBtn"'),
    'R-12 清空聊天与删除角色收在主页动态与管理的危险操作折叠区');
}

// =====================================================================
// v1.5.0 审计修复与架构升级回归
// =====================================================================
{
  section('v1.5.0 审计修复与升级回归');
  const { buildBackupPackage, summarizeBackupData } = await import('../js/backup.js');
  const { extractFirstJsonObject } = await import('../js/llm-client.js');
  const {
    deleteCharacterById,
    setActiveMessages,
    sanitizeMediaUrl
  } = await import('../js/state.js');

  const read = f => { try { return readFileSync(join(ROOT, f), 'utf8'); } catch { return ''; } };

  // 1. P0-1 & P0-2 & P0-3 + 废除明文含 Key
  const appSrc15 = read('js/app.js');
  const storageSrc15 = read('js/storage.js');
  const mediaSrc15 = read('js/media-store.js');
  assert(appSrc15.includes('saveCorruptBackup(savedSnapshot)') && !/StorageAdapter\.set\(`roomi_corrupt_backup_/.test(appSrc15),
    'P0-1 损坏备份改用独立 saveCorruptBackup，不再覆写主库');
  assert(/export async function saveCorruptBackup/.test(storageSrc15), 'P0-1 storage.js 导出 saveCorruptBackup');
  assert(/export async function purgeAllMediaFiles/.test(mediaSrc15) && storageSrc15.includes('purgeAllMediaFiles'),
    'P0-2 重置数据联动清理原生媒体目录');

  const fakeSnap = {
    settings: { apiKey: 'sk-chat', utilityApiKey: 'sk-util', ttsApiKey: 'sk-tts', imgApiKey: 'sk-img' },
    characters: [{ id: 'c1', name: '测试', messages: [] }]
  };
  let plainRejected = false;
  try {
    await buildBackupPackage(fakeSnap, { includeKeys: true, passphrase: '', preferZip: false });
  } catch (err) {
    plainRejected = /加密口令/.test(err?.message || '');
  }
  assert(plainRejected, 'v1.5.0 废除明文含 Key 导出：未设口令直接拦截');

  const scrubbedPkg = await buildBackupPackage(fakeSnap, { includeKeys: false, passphrase: '', preferZip: false });
  const scrubbedObj = JSON.parse(scrubbedPkg.jsonText);
  assert(!scrubbedObj.settings.apiKey && !scrubbedObj.settings.utilityApiKey && !scrubbedObj.settings.ttsApiKey,
    'P0-3 不含 Key 导出洗净 apiKey / utilityApiKey / ttsApiKey');
  assert(summarizeBackupData({ settings: { ttsApiKey: 'sk-t' }, characters: [] }).hasApiKey === true,
    'P0-3 summarizeBackupData 识别 ttsApiKey / utilityApiKey');

  // 2. P0-4 双镜像安全 setter & P1-2 删角色联动清理
  const c1 = { id: 'c_del_1', name: '甲', messages: [], memoryMd: '甲记忆', dailyLogs: {} };
  const c2 = { id: 'c_del_2', name: '乙', messages: [], memoryMd: '乙记忆', dailyLogs: {} };
  runtime.state.characters = [c1, c2];
  runtime.state.activeCharId = 'c_del_1';
  setActiveMessages([{ id: 'm1', role: 'user', text: 'hi' }]);
  assert(c1.messages.length === 1 && c1.memoryMd === '甲记忆' && c2.memoryMd === '乙记忆', '消息 setter 双镜像同步且不污染文档');
  runtime.state.groups = [{ id: 'g1', memberIds: ['c_del_1', 'c_del_2'] }];
  runtime.state.activeGroupId = 'g1';
  runtime.state.pendingImageTasks = [{ placeholderId: 'p1', charId: 'c_del_1' }];
  runtime.state.worldbook = [{ id: 'w1', scope: 'c_del_1' }, { id: 'w2', scope: 'global' }];
  assert(deleteCharacterById('c_del_1') === true, 'P1-2 deleteCharacterById 返回 true');
  assert(runtime.state.groups.length === 0 && !runtime.state.activeGroupId,
    'P1-2 删角色同步清理不足2人的群聊');
  assert(runtime.state.pendingImageTasks.length === 0 && runtime.state.worldbook.length === 1,
    'P1-2 删角色同步清理生图任务与专属世界观');
  assert(/contains\?\.\(DB_STORES\.DIARIES\)/.test(storageSrc15),
    'P1-2 writeV2State 按需安全清理遗留日记表');

  // 3. P0-5 & P2-3 & P1-8
  const curatorSrc15 = read('js/curator.js');
  assert(curatorSrc15.includes('getMsgArrayRev') && curatorSrc15.includes('memoryResetEpoch'), '统一整理回写前校验编辑 revision 与记忆代际');
  const parsedWithTrailing = extractFirstJsonObject('```json\n{"a":1}\n```\n说明：此处 {braces} 仅作示例');
  assert(parsedWithTrailing && parsedWithTrailing.a === 1, 'P2-3 extractFirstJsonObject 忽略尾部解释里的花括号');
  const momentsSrc15 = read('js/moments.js');
  const groupSrc15 = read('js/group-chat.js');
  assert(!/markModelFieldUnsupported\('nonThinkingModels'/.test(momentsSrc15)
    && !/markModelFieldUnsupported\('nonThinkingModels'/.test(groupSrc15),
    'P1-8 moments / group-chat 统一走 llm-client，不再无条件误拉黑主模型');

  // 4. 历史事件卡检索 + <BOARD> widget_patch + sanitizeMediaUrl
  runtime.state.activeCharId = 'c_del_2';
  runtime.state.messages = c2.messages;
  const activeLookupChar = c2;
  activeLookupChar.dailyLogs = { [todayKey()]: '杭州西湖坐游船吃东坡肉\n晚上番茄牛腩面' };
  const logHits = lookupLocalContent({ q: '杭州西湖', type: 'log' });
  assert(logHits.length === 1 && logHits[0].includes('杭州西湖') && !logHits[0].includes('番茄牛腩'), 'LOOKUP 日志按需回读命中行，不混入无关资料');
  const boardParsed = parseAssistantOutput('记下来了<ACT op="board" action="widget_patch" title="喝水" key="cups" delta="+1" />');
  assert(boardParsed.boardOps.length === 1 && boardParsed.boardOps[0].op === 'widget_patch' && boardParsed.boardOps[0].key === 'cups',
    'v1.5.0 <BOARD> 支持通用 widget_patch');
  assert(sanitizeMediaUrl('https://evil.example/a.png') === '' && sanitizeMediaUrl('media:abc.jpg') === 'media:abc.jpg',
    'P2-2 sanitizeMediaUrl 拦截外链并放行本地 media: 引用');

  // 5. P1-3 / P1-4 / P1-5 / P1-7 / P1-9 关键护栏
  assert(read('js/prompt.js').includes('anchorKey = `${charId}@${state.settings.contextMode || \'short\'}@${branchId}`'),
    'P1-3 上下文窗口锚点按分支隔离');
  assert(/findMessageAcrossBranches/.test(read('js/image-gen.js')), 'P1-3 生图回填跨分支查找占位消息');
  assert(!/singleShot \? 5000 : 45000/.test(read('js/image-gen.js')), 'P1-9 ModelScope 轮询退避基数不再硬睡 45 秒');
  assert(!/stateListeners/.test(read('js/tts.js')) && /ephemeral/.test(read('js/tts.js')),
    'P1-5 tts 消除全局监听器闭包泄漏并支持临时试听');
  assert(/cancelAllContextReminders/.test(read('js/reminders.js')), 'P1-7 关闭情境记挂可批量取消已排通知');
  assert(/lastTouchDblAt/.test(read('js/ui-chat.js')), 'P1-9 Lightbox 屏蔽触屏双击后的合成 dblclick');
  assert(/closeMsgPopover/.test(appSrc15) && /closeLightbox/.test(appSrc15), 'P1-9 返回键走完整清理关闭钩子');
  assert(/refImage/.test(read('js/state.js')) && /isIdentityRef/.test(read('js/image-gen.js')),
    'v1.5.0 角色定妆参考图闭环打通');
}

// =====================================================================
// v1.5.1 双报告合审修复回归护栏
// =====================================================================
{
  section('v1.5.1 双报告合审修复回归护栏');
  const read = f => { try { return readFileSync(join(ROOT, f), 'utf8'); } catch { return ''; } };
  const { extractFirstJsonObject } = await import('../js/llm-client.js');
  const { CHAR_TEMPLATES } = await import('../js/presets.js');
  const { deleteCharacterById } = await import('../js/state.js');

  // 1. 线性渐变白名单保留模板配色，同时拦截 url() 与分号注入
  const tplCard = makeCharacterCard(CHAR_TEMPLATES.suwan);
  assert(tplCard.avatarColor === CHAR_TEMPLATES.suwan.avatarColor && /linear-gradient/.test(tplCard.avatarColor),
    'v1.5.1 sanitizeColorCss 放行内置 linear-gradient 头像配色');
  const evilCard = makeCharacterCard({ avatarColor: 'linear-gradient(135deg, red 0%, blue 100%); background:url(https://x)' });
  assert(evilCard.avatarColor === '', 'v1.5.1 sanitizeColorCss 拦截渐变外注入');

  // 2. extractFirstJsonObject 跳过正文前置非 JSON 花括号
  const aheadNoise = extractFirstJsonObject('注意：{示例文本，非JSON}\n结果：\n{"ok":true,"val":42}');
  assert(aheadNoise && aheadNoise.ok === true && aheadNoise.val === 42,
    'v1.5.1 extractFirstJsonObject 忽略前置伪花括号继续匹配首个合法 JSON');

  // 3. 事件卡预算排序在 480 字默认预算下优先保留高相关召回旧卡 + 最新近期卡
  const lookupChar = runtime.state.characters.find(c => c.id === runtime.state.activeCharId);
  lookupChar.dailyLogs = { [todayKey()]: '杭州西湖游船\n夜晚散步吹风' };
  const lookupHits = lookupLocalContent({ q: '杭州西湖', type: 'log' });
  assert(lookupHits.length === 1 && lookupHits[0].includes('杭州西湖'), '旧事件召回改为按需日志检索');
  // 4. 关键源码结构护栏（widget_patch / refImage / PIN 解锁 / 清理游标 / toast 收口 / 隐藏槽）
  const widgetsSrc = read('js/ui-widgets.js');
  assert(/opObj\.op === 'widget_patch' \? !opObj\.key : !opObj\.text/.test(widgetsSrc) && /__proto__/.test(widgetsSrc),
    'v1.5.1 widget_patch 放行无 text 操作并拦截原型污染键');
  assert(!/setTimeout\(\(\)\s*=>.*warnToast.*classList\.remove\('show'\)/.test(
    ['app', 'image-gen', 'ui-chat', 'ui-profile', 'ui-settings', 'ui-settings-char', 'ui-settings-data', 'ui-settings-model', 'ui-v1', 'ui-widgets']
      .map(n => read(`js/${n}.js`)).join('\n')
  ), 'v1.5.1 全局清理独立 warnToast setTimeout，统一走 showWarn 单一定时器');
  const dataUi = read('js/ui-settings-data.js');
  const clearChat = dataUi.slice(dataUi.indexOf("$('clearCurrentChatBtn').onclick"), dataUi.indexOf("$('exportChatTxtBtn').onclick"));
  assert(clearChat.includes('char.lastCuratedAt = 0') && clearChat.includes("setLastCuratedMsgId(char, '')")
    && clearChat.includes('char.dailyLogs = {}') && clearChat.includes('setActiveMessages([])')
    && !/\b(?:memoryMd|memoryMdPrev|memoryMdPending)\s*=/.test(clearChat),
    '清空聊天重置日志与当前分支水位，绝不覆写长期记忆及提案');
  const mediaSlotsSrc = read('js/media-store.js');
  assert(read('js/backup.js').includes('getMediaReferenceSlots(copy)')
    && mediaSlotsSrc.includes("['avatarImage', 'refImage', 'wallpaper']")
    && mediaSlotsSrc.includes('addProfile(stateSnapshot?.settings)') && mediaSlotsSrc.includes('addProfile(char)'),
    'v1.5.1 共享媒体槽位收录全局与角色的定妆 refImage');
  const charUi = read('js/ui-settings-char.js');
  assert(read('js/ui-profile.js').includes("'soulMd':'memoryMd'")
    && charUi.includes('scheduleSave({ charIds: [previous, id] })')
    && charUi.includes("draft.refImage = c.refImage || ''")
    && charUi.includes('loadCharacterIntoRuntime(c)'),
    '角色切换双标脏，文档与定妆参考从当前角色读取');
  assert(read('js/storage.js').includes('LEGACY_CORRUPT') && read('js/storage.js').includes('CORRUPT_V2_SHARD'),
    'v1.5.1 坏 legacy JSON 与损坏分片统一升级进只读降级路径');
  assert(read('js/app.js').includes('handleForegroundResume();') && read('js/reminders.js').includes('3 * 3600 * 1000'),
    'v1.5.1 PIN 解锁走 handleForegroundResume，提醒保留窗口对齐 3h');
  assert(!/withTimeout\(/.test(read('js/group-chat.js')) && read('js/llm-client.js').includes('readBodyWithDeadline'),
    'v1.5.1 llm-client 补齐 body 读取超时保护并清理 group-chat 死代码');
  assert(read('js/ui-chat.js').includes('turnGroupId') && read('js/tts.js').includes("ephemeral ? ''"),
    'v1.5.1 多气泡候选整组切换与 TTS ephemeral 去并发共享');

  // 5. deleteCharacterById 清理 pendingImgCountByChar
  runtime.state.characters = [
    { id: 'c_p1', name: '甲', messages: [] },
    { id: 'c_p2', name: '乙', messages: [] }
  ];
  runtime.pendingImgCountByChar.set('c_p1', 2);
  deleteCharacterById('c_p1');
  assert(!runtime.pendingImgCountByChar.has('c_p1'), 'v1.5.1 deleteCharacterById 清理 pendingImgCountByChar');
}

// =====================================================================
// v1.5.2 修复回归 + UI 重构门禁（P1-1~4 / P2-1~3 / 动态复测 2 缺陷 + UI）
// =====================================================================
{
  console.log('\n[v1.5.2 静态复审 + 动态复测 + UI 重构门禁]');
  const read = rel => readLf(rel);
  const stateSrc = read('js/state.js');
  const setSrc = read('js/ui-settings.js');
  const chatSrc = read('js/ui-chat.js');
  const imgSrc = read('js/image-gen.js');
  const appSrc = read('js/app.js');
  const mediaSrc = read('js/media-store.js');
  const v1Src = read('js/ui-v1.js');
  const dataSrc = read('js/ui-settings-data.js');
  const storageSrc = read('js/storage.js');
  const llmSrc = read('js/llm-client.js');
  const iconsSrc = read('js/ui-icons.js');
  const dialogSrc = read('js/ui-dialog.js');
  const htmlSrc = read('index.html');
  const cssSrc = read('styles/main.css');

  // P1-1: flushSaveNow force 强刷活跃角色分片
  assert(/function consumeDirtyHint\(forceAll = false, forceCharFlush = false\)/.test(stateSrc)
    && /if \(forceCharFlush && !hint\.all && runtime\.state\?\.activeCharId\)/.test(stateSrc),
    'v1.5.2 P1-1 consumeDirtyHint force 时强制收录活跃角色');
  assert(setSrc.includes('await flushSaveNow({ force: true, all: true })'),
    'v1.5.2 P1-1 设置保存按钮全量强刷');
  assert(/markStateDirty\(\{ charId: targetCharId \}\);\s*void flushSaveNow\(\{ force: true \}\);/.test(chatSrc),
    'v1.5.2 P1-1 重生成补齐标脏后再强刷');

  // P1-2: regenerateFromMessage 仅替当轮连续 AI 回复
  assert(chatSrc.includes('let turnEndIdx = msgs.length;')
    && /if \(msgs\[i\]\?\.role === 'user' \|\| msgs\[i\]\?\.role === 'event'\)/.test(chatSrc)
    && chatSrc.includes('msgs.slice(triggerIdx + 1, turnEndIdx)'),
    'v1.5.2 P1-2 regenerateFromMessage 遇下一条 user/event 停止替换');

  // P1-3: 不再从 #memSummaryInput 覆写全局 memorySummary
  assert(!/runtime\.state\.memorySummary\s*=/.test(setSrc),
    'v1.5.2 P1-3 移除全局 memorySummary 误覆写');

  // P1-4: handleForegroundResume 前后台并发与群聊拦截
  assert(/if \(runtime\.isBusy \|\| runtime\.state\.activeGroupId\) return;\s*\/\/ v1\.5\.0：检查刚到点的记挂通知/.test(appSrc),
    'v1.5.2 P1-4 handleForegroundResume 在加载提醒前拦住忙态/群聊');

  // 动态 P1: resetAllBtn 重置 storageDegraded 与 corrupt notice（且移除失败时不误解除降级标记）
  assert(/await removeStateStorageNow\(\);[\s\S]{0,220}?runtime\.storageDegraded = false;/.test(dataSrc)
    && dataSrc.includes('window.__roomiCorruptNotice = false'),
    'v1.5.2 动态 P1 resetAllBtn 解除只读降级标记');

  // 动态 P2: readBodyWithDeadline 先 reject TimeoutError 再 __abort
  const deadlineBlock = (llmSrc.match(/const readBodyWithDeadline = [\s\S]{0,900}/) || [''])[0];
  assert(deadlineBlock.includes('Math.max(0, deadlineAt - Date.now())')
    && deadlineBlock.indexOf('reject(err);') !== -1
    && deadlineBlock.indexOf('reject(err);') < deadlineBlock.indexOf('resObj?.__abort?.()'),
    'v1.5.2 动态 P2 readBodyWithDeadline 先 reject TimeoutError 再触发 abort');

  // P2-1 / P2-2 / P2-3 / Obs #4
  assert(imgSrc.includes("'identity_ref'") && chatSrc.includes("route === 'identity_ref'"),
    'v1.5.2 P2-1 定妆参考图显式标注 identity_ref');
  assert(mediaSrc.includes('stateObj.settings.refImage') && mediaSrc.includes('c.refImage'),
    'v1.5.2 P2-2 extractAllInlineDataUrlsToMedia 覆盖定妆 refImage');
  assert(v1Src.includes('void maybeRememberGroupFun(grp).catch'),
    'v1.5.2 P2-3 群聊手动接话收尾触发 maybeRememberGroupFun');
  assert(storageSrc.includes('while (oldKeys.length > 3)') && storageSrc.includes('while (lsKeys.length > 3)'),
    'v1.5.2 观测 #4 saveCorruptBackup IDB 与 localStorage 各封顶 3 份');

  // UI 重构门禁：零原生 confirm/prompt/alert + 自定义弹窗与线性 SVG
  const allJs = [
    'app', 'backup', 'image-gen', 'llm-client', 'media-store', 'state', 'storage',
    'ui-profile', 'ui-chat', 'ui-dialog', 'ui-icons', 'ui-settings',
    'ui-settings-char', 'ui-settings-data', 'ui-settings-model', 'ui-v1', 'ui-widgets'
  ].map(n => read(`js/${n}.js`)).join('\n');
  assert(!/\b(confirm|prompt|alert)\s*\(/.test(allJs), 'v1.5.2 UI 全局零原生 confirm/prompt/alert 调用');
  assert(iconsSrc.includes('export const UI_ICONS') && dialogSrc.includes('export function showConfirm')
    && dialogSrc.includes('export function showPrompt') && appSrc.includes('closeActiveDialog()'),
    'v1.5.2 UI 图标库与定制弹窗模块齐全并接入返回键');
  assert(htmlSrc.includes('id="appDialogBackdrop"') && cssSrc.includes('.app-dialog-backdrop')
    && cssSrc.includes('.toggle-row input[type="checkbox"]') && cssSrc.includes('.slider-field input[type="range"]'),
    'v1.5.2 UI 样式层完整落地');

  // 复审新增 P0-1 / P1-1~5 / P2-1~3 护栏
  const charSrc = read('js/ui-settings-char.js');
  const archiveSrc = read('js/ui-profile.js');
  assert(/\.age-input-wrap \{[\s\S]{0,120}?flex:\s*0 0 78px/.test(cssSrc) && /\.age-input-wrap input \{ width:\s*100%/.test(cssSrc),
    'v1.5.2 P0-1 .age-input-wrap 固定 78px 防挤塌昵称输入框');
  assert(/\.acc-body input:not\(\[type="checkbox"\]\):not\(\[type="file"\]\):not\(\[type="radio"\]\):not\(\[type="range"\]\)/.test(cssSrc),
    'v1.5.2 P1-1 .acc-body input 排除 range 保留滑块进度轨道');
  const popClickBlock = (v1Src.match(/btn\.onclick = \(\) => \{[\s\S]{0,200}\};/) || [''])[0];
  assert(popClickBlock.includes('act.onClick?.()') && !popClickBlock.includes('requestAnimationFrame'),
    'v1.5.2 P1-2 长按菜单回调保持同步手势执行，不再经 rAF 延后');
  const backBlock = appSrc.slice(appSrc.indexOf("addListener('backButton'"));
  assert(backBlock.indexOf('closeActiveDialog()') > 0
    && backBlock.indexOf('closeActiveDialog()') < backBlock.indexOf("privacyLockOverlay.classList.contains('show')"),
    'v1.5.2 P1-3 backButton 优先响应 closeActiveDialog()');
  assert(!/runtime\.state\.memorySummary = val;/.test(charSrc) && !/runtime\.state\.memorySummary = val;/.test(archiveSrc),
    'v1.5.2 P1-4 手写近期印象不覆写自动摘要 memorySummary');
  assert(chatSrc.includes('!m.isError') && chatSrc.includes('msgObj?.isError ? null : msgObj'),
    'v1.5.2 P1-5 重说候选组排除报错气泡');
  assert(v1Src.includes('if (runtime.state.activeGroupId === g.id && typeof stopGroupReply === \'function\')'),
    'v1.5.2 P2-1 解散当前发言小群先停流式回复');
  assert(v1Src.includes("if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再分支', false, null, 2800); return; }")
    && v1Src.includes("if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再删分支', false, null, 2800); return; }")
    && v1Src.includes("if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再管理分支', false, null, 2800); return; }")
    && chatSrc.includes("if (!runtime.isBusy) acts.push({ icon: 'branch', label: '从此分支'"),
    'v1.5.2 补丁 P1 生成中全路径拦截分支操作防在途回复串分支');
  assert(chatSrc.includes("if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再重说', false, null, 2800); return; }")
    && chatSrc.includes("if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再删除', false, null, 2800); return; }")
    && dataSrc.includes("if (runtime.isBusy || runtime.libraryMutationBusy) { showWarn('TA 还在回复，等这条说完再恢复备份', false, null, 2800); return; }")
    && dataSrc.includes("if (runtime.isBusy || runtime.libraryMutationBusy) { showWarn('TA 还在回复，等这条说完再重置', false, null, 2800); return; }"),
    'v1.5.2 P2-2 异步确认后重检 runtime.isBusy 并给用户明确提示');
  const { normalizeImportedCardData } = await import(modUrl('js/utils.js'));
  const { makeCharacterCard: makeImportedCard } = await import(modUrl('js/state.js'));
  assert(!/<div class="toggle-row"/.test(htmlSrc) && /<label class="toggle-row"/.test(htmlSrc)
    && charSrc.includes("normalizeAgeInput($('cfgAge').value)")
    && charSrc.includes("normalizeAgeInput($('gbAge').value)")
    && makeImportedCard(normalizeImportedCardData({ name: '导入年龄', age: ' 28 岁 ', persona: '测试人设' })).age === '28'
    && chatSrc.includes("if (document.getElementById('appDialogBackdrop')?.classList.contains('show')) return;"),
    'v2 label 开关 / 编辑、新建及导入年龄清洗 / 大图 Esc 避让');

  // v1.6.1 真机 UI 视口 4 题 + v1.6.0 复测 N1~N5
  const stateSrc2 = read('js/state.js');
  const setSrc2 = read('js/ui-settings.js');
  const widgetsSrc2 = read('js/ui-widgets.js');
  const pkg2 = JSON.parse(read('package.json'));
  assert(/\.modal-backdrop \{[\s\S]{0,180}?overflow:\s*hidden/.test(cssSrc)
    && appSrc.includes('function resetAppShellScroll()')
    && setSrc2.includes('function scrollWithinContainer(')
    && !setSrc2.includes('.scrollIntoView('),
    'v1.6.1 问题1 设置页隔离内层滚动 + .modal-backdrop 裁剪 + #appShell 复位');
  assert(pkg2.dependencies?.['@capacitor/status-bar'] === '^7.0.0'
    && setSrc2.includes("sb.setStyle({ style: t === 'glass-dark' ? 'DARK' : 'LIGHT' })"),
    'v1.6.1 问题2 安装 @capacitor/status-bar 保持浅色黑字/深色白字映射');
  assert(/\.avatar\.has-img \{[\s\S]{0,60}?background:\s*var\(--bg-sub\)/.test(cssSrc)
    && !/\.avatar\.has-img[^{]*\{[^}]*overflow:\s*hidden/.test(cssSrc)
    && /\.ai-mini-avatar\.has-img,\s*\.char-pill-dot\.has-img \{[^}]*overflow:\s*hidden/.test(cssSrc),
    'v1.6.1 问题3 .avatar.has-img 移出 overflow:hidden 保住右下角在线绿点');
  assert(/\.tab-count:empty \{ display:\s*none;\s*\}/.test(cssSrc)
    && htmlSrc.includes('<span class="tab-count" id="widgetCount"></span>')
    && widgetsSrc2.includes('state.widgets.length ? String(state.widgets.length) : \'\'')
    && chatSrc.includes('runtime.state.widgets.length ? String(runtime.state.widgets.length) : \'\''),
    'v1.6.1 问题4 小组件 0 个时隐藏顶栏数字徽标');
  const polishHandler = archiveSrc.slice(archiveSrc.indexOf("$('polishMarkdownBtn').onclick"), archiveSrc.indexOf("$('undoMarkdownPolishBtn').onclick"));
  const clearHandler = dataSrc.slice(dataSrc.indexOf("$('clearCurrentChatBtn').onclick"), dataSrc.indexOf("$('exportChatTxtBtn').onclick"));
  assert(archiveSrc.includes('if (runtime.isBusy || runtime.isDeliveringBubbles)')
    && polishHandler.includes('!canWrite()') && polishHandler.includes('if(!valid())')
    && charSrc.includes('if (runtime.isBusy || runtime.isDeliveringBubbles)')
    && chatSrc.includes("if (runtime.isBusy) { showWarn('TA 还在回复，等这条说完再重说', false, null, 2800); return; }")
    && (clearHandler.match(/runtime\.isBusy/g) || []).length >= 2
    && clearHandler.includes('char !== getActiveCharacter()')
    && stateSrc2.includes(".replace(/岁+$/, '').trim()"),
    'v2 润色竞态/文档忙态/清聊确认后角色重检/带空格年龄护栏');
}

// =====================================================================
// v1.6.2 三报告合审回归（P0-1/2、P1-1~6、P2-1~4、BUG-1）
// =====================================================================
{
  console.log('\n[v1.6.2 全局审计 + 挖虫合审回归]');
  const read = rel => readLf(rel);
  const { isSafeMediaId, extractMediaId } = await import(modUrl('js/media-store.js'));
  const { stripStageDirections } = await import(modUrl('js/prompt.js'));
  assert(isSafeMediaId('m_abc123.jpg') && !isSafeMediaId('../../evil.txt') && !isSafeMediaId('a/b.png') && extractMediaId('media:../x') === '',
    'v1.6.2 P0-1 isSafeMediaId / extractMediaId 拦截路径穿越');
  const backupSrc2 = read('js/backup.js');
  assert(backupSrc2.includes('if (isSafeMediaId(id))') && backupSrc2.includes('!isSafeMediaId(String(item.id).trim())'),
    'v1.6.2 P0-1 ZIP 导入与媒体还原双层拦截路径穿越');

  const llmSrc2 = read('js/llm.js');
  assert(llmSrc2.includes('let lastErr = null;') && /if \(lastErr\) throw lastErr;\s*return EMPTY_REPLY_FALLBACK;/.test(llmSrc2),
    'v1.6.2 P0-2 callLiveLLMWithRetry 重试耗尽后兜底抛出/返回');

  runtime.state = freshState();
  runtime.state.activeCharId = 'c_v162';
  runtime.state.characters = [{ id: 'c_v162', name: '甲', age: '28 岁', memories: [], sceneStates: [], messages: [] }];
  const normAgeState = normalizeState(runtime.state);
  assert(normAgeState.settings.age === '28' && normAgeState._v === 16,
    'v1.6.2 BUG-1 + O-5 normalizeState 清洗存量脏年龄并回写顶层 _v');

  runtime.state = freshState();
  const parsedGt = parseAssistantOutput('记下来了<ACT op="mood" delta="1" mood="冰美式 > 拿铁" />好的');
  assert(parsedGt.bubbles.join('') === '记下来了好的' && runtime.state.mood === '冰美式 > 拿铁', 'ACT 属性引号内 > 不提前闭合');
  assert(stripStageDirections('算式 3 * 4 * 5 = 60 和 f*ck') === '算式 3 * 4 * 5 = 60 和 f*ck'
    && stripStageDirections('好呀*笑了笑*嗯').trim() === '好呀 嗯',
    'v1.6.2 P1-3 stripStageDirections 放行算式/打码词，只清理独立旁白星号');

  const parsedWidgetText = parseAssistantOutput('可用 <widget> 标签写卡片，继续聊吧');
  assert(parsedWidgetText.newWidgets.length === 0 && parsedWidgetText.bubbles.join('') === '可用 <widget> 标签写卡片，继续聊吧',
    'v1.6.2 P2-1 正文提及短 <widget> 不误判截断');

  assert(read('js/ui-settings.js').includes("if (runtime.isBusy) {\n      showWarn('TA 还在回复，等这条说完再保存设置', false, null, 2800);")
    && read('js/curator.js').includes('lastCuratedMsgId')
    && read('js/ui-chat.js').includes('createDocumentFragment()')
    && read('js/image-gen.js').includes('shouldStop: shouldStopTask')
    && /height:\s*100vh;\s*height:\s*var\(--app-height\)/.test(read('styles/main.css'))
    && read('js/ui-v1.js').includes("showWarn('TA 还在回复，等这条说完再切群', false, null, 2800)"),
    'v1.6.2 P1-4/5/6 + P2-2/3/4 + O-1 全链路护栏齐备');
}

// =====================================================================
// v1.6.3 静默漏图 + Few-Shot 隔离 + v1.6.2 复测缺口（D1~D5 / FINDING-1~2）
// =====================================================================
{
  console.log('\n[v1.6.3 漏图/串台根治 + 复测缺口收口]');
  const read = rel => readLf(rel);
  const { stripStageDirections } = await import(modUrl('js/prompt.js'));

  // 1. 静默漏图（turnsAgo === 4 在 12 条消息内，用户说「看看你」，完整 Delta 必须放行出图）
  const stLeak = freshState();
  stLeak.settings.imgProvider = 'openai';
  stLeak.settings.imgTrigger = 'asked';
  runtime.state = stLeak;
  setMsg([
    { id: 'lk_0', role: 'assistant', text: '旧照', image: 'media:m_old.jpg', imgSummary: '卧室自拍', imgSubject: 'self', createdAt: 1 },
    { id: 'lk_1', role: 'user', text: '第1轮', createdAt: 2 },
    { id: 'lk_2', role: 'assistant', text: '答1', createdAt: 3 },
    { id: 'lk_3', role: 'user', text: '第2轮', createdAt: 4 },
    { id: 'lk_4', role: 'assistant', text: '答2', createdAt: 5 },
    { id: 'lk_5', role: 'user', text: '第3轮', createdAt: 6 },
    { id: 'lk_6', role: 'assistant', text: '答3', createdAt: 7 },
    { id: 'lk_7', role: 'user', text: '看看你', createdAt: 8 }
  ]);
  const leakOut = parseAssistantOutput(
    '就给你看嘛<IMAGE change="眼睛半眯带困意" keep="人物五官、栗色微卷发、奶白色针织衫" mode="edit" ref="last" subject="self" size="864x1536" />'
  );
  assert(leakOut.newImages.length === 1 && leakOut.newImages[0].ref === 'last' && Boolean(leakOut.newImages[0].prompt),
    'v1.6.3 静默漏图：turnsAgo === 4 且「看看你」输出完整 Delta 正常放行 ref="last" 并合成指令');

  // 重拍意图清除 ref 时，完整 Delta 降级文生图不静默吞图；纯夸赞依然拦截
  setMsg([
    { id: 'ns_0', role: 'assistant', text: '旧照', image: 'media:m_old2.jpg', imgSummary: '咖啡馆', imgSubject: 'self', createdAt: 1 },
    { id: 'ns_1', role: 'user', text: '重拍一张新的', createdAt: 2 }
  ]);
  const newShotFallback = parseAssistantOutput(
    '好呀<IMAGE change="换成夜景露台" keep="人物五官、黑色风衣" mode="edit" ref="last" subject="self" />'
  );
  assert(newShotFallback.newImages.length === 1 && newShotFallback.newImages[0].ref === '' && newShotFallback.newImages[0].prompt.includes('人物五官'),
    'v1.6.3 重拍否决 ref 后完整 Delta 降级文生图不静默丢图');

  // 2. D1 <widget 正文提及不误吞（含 title= / 200字以后），真实未闭合组件仍截断
  runtime.state = freshState();
  const wTitleMention = parseAssistantOutput('用 <widget title="天气"> 开头就能写卡片，继续聊吧');
  assert(wTitleMention.newWidgets.length === 0 && wTitleMention.bubbles.join('') === '用 <widget title="天气"> 开头就能写卡片，继续聊吧',
    'v1.6.3 D1 正文举例 <widget title="天气"> 不再吞掉后续正文');
  const longPre = '前面很长一段科普。'.repeat(25);
  const wLongMention = parseAssistantOutput(`${longPre}例如 <widget> 里面可以放内容，后面正常聊`);
  assert(!wLongMention.hasUnclosedWidget && wLongMention.bubbles.join('').includes('后面正常聊'),
    'v1.6.3 D1 超过 120 字以后的普通 <widget> 提及不再截断');
  const wRealBroken = parseAssistantOutput('等一下<widget title="天气" height="240"><div>加载中');
  assert(wRealBroken.bubbles.some(b => b.includes('截断')),
    'v1.6.3 D1 真实带 height= / <div> 的半截组件代码仍正确识别截断');

  // 3. FINDING-2 / D3: >80 字旁白及含 = 旁白正常清理，算式照旧保留
  const longStage = '*' + '轻轻叹了口气转身看向窗外霓虹灯'.repeat(6) + '*';
  assert(stripStageDirections(longStage).trim() === '', 'v1.6.3 D3 超过 80 字的独立舞台旁白恢复清理');
  assert(stripStageDirections('好呀*叹气=无奈*嗯').trim() === '好呀 嗯', 'v1.6.3 FINDING-2 含等号的非算式旁白正常清理');
  assert(stripStageDirections('算式 3 * 4 * 5 = 60 和 3*4=12') === '算式 3 * 4 * 5 = 60 和 3*4=12',
    'v1.6.3 乘法与等式依然原样保留');

  // 4. D2 / FINDING-1 / D4 / D5 护栏
  assert(read('js/ui-settings-data.js').includes('removePendingImageTask')
    && read('js/ui-settings-data.js').includes('totalSkippedMedia')
    && read('js/image-gen.js').includes('placeholderAlive')
    && read('js/media-store.js').includes('/^[a-z0-9]{1,8}$/.test(rawExt)')
    && read('js/backup.js').includes('skippedMediaCount'),
    'v1.6.3 D2/D4/D5 清空聊天中止生图轮询 + 扩展名安全校验 + 跳过媒体数提示齐备');
}

// ============ v1.6.4 回归与边界收口 ============
{
  console.log('\n[v1.6.4 BUG-A 切角色不误停 / 多气泡漏图 / <widget 误判与嵌套 / 孤儿任务防复活]');
  const read = rel => readLf(rel);

  // 1. P2-1：多气泡（每轮 3 条）在第 4 轮超过 12 条消息时，「看看你」+ 完整 Delta 不再静默漏图
  const stMulti = freshState();
  stMulti.settings.imgProvider = 'openai';
  stMulti.settings.imgTrigger = 'asked';
  runtime.state = stMulti;
  setMsg([
    { id: 'mb_0', role: 'assistant', text: '旧照', image: 'media:m_multi.jpg', imgPrompt: '客厅自拍', imgSubject: 'self', createdAt: 1 },
    { id: 'mb_1u', role: 'user', text: '第1轮', createdAt: 2 },
    { id: 'mb_1a', role: 'assistant', text: '泡1', createdAt: 3 },
    { id: 'mb_1b', role: 'assistant', text: '泡2', createdAt: 4 },
    { id: 'mb_1c', role: 'assistant', text: '泡3', createdAt: 5 },
    { id: 'mb_2u', role: 'user', text: '第2轮', createdAt: 6 },
    { id: 'mb_2a', role: 'assistant', text: '泡1', createdAt: 7 },
    { id: 'mb_2b', role: 'assistant', text: '泡2', createdAt: 8 },
    { id: 'mb_2c', role: 'assistant', text: '泡3', createdAt: 9 },
    { id: 'mb_3u', role: 'user', text: '第3轮', createdAt: 10 },
    { id: 'mb_3a', role: 'assistant', text: '泡1', createdAt: 11 },
    { id: 'mb_3b', role: 'assistant', text: '泡2', createdAt: 12 },
    { id: 'mb_3c', role: 'assistant', text: '泡3', createdAt: 13 },
    { id: 'mb_4u', role: 'user', text: '看看你', createdAt: 14 }
  ]);
  const multiInfo = findLastChatImageInfo();
  assert(multiInfo && multiInfo.turnsAgo === 4 && multiInfo.msgsAgo === 13,
    'v1.6.4 P2-1 多气泡（14条/4轮）仍能命中最近照片且准确计算 turnsAgo=4');
  const multiOut = parseAssistantOutput(
    '看这边<IMAGE change="单手托腮微笑" keep="人物五官、栗色微卷发、米色开衫" mode="edit" ref="last" subject="self" size="864x1536" />'
  );
  assert(multiOut.newImages.length === 1 && multiOut.newImages[0].ref === 'last' && Boolean(multiOut.newImages[0].prompt),
    'v1.6.4 P2-1 多气泡超 12 条消息后「看看你」+ 完整 Delta 不再静默漏图');

  // 超过 6 轮后不再强绑旧图
  setMsg([
    { id: 'far_0', role: 'assistant', text: '很早的照', image: 'media:m_far.jpg', imgPrompt: '海边', imgSubject: 'self', createdAt: 1 },
    { id: 'far_1u', role: 'user', text: 'u1', createdAt: 2 }, { id: 'far_1a', role: 'assistant', text: 'a1', createdAt: 3 },
    { id: 'far_2u', role: 'user', text: 'u2', createdAt: 4 }, { id: 'far_2a', role: 'assistant', text: 'a2', createdAt: 5 },
    { id: 'far_3u', role: 'user', text: 'u3', createdAt: 6 }, { id: 'far_3a', role: 'assistant', text: 'a3', createdAt: 7 },
    { id: 'far_4u', role: 'user', text: 'u4', createdAt: 8 }, { id: 'far_4a', role: 'assistant', text: 'a4', createdAt: 9 },
    { id: 'far_5u', role: 'user', text: 'u5', createdAt: 10 }, { id: 'far_5a', role: 'assistant', text: 'a5', createdAt: 11 },
    { id: 'far_6u', role: 'user', text: 'u6', createdAt: 12 }, { id: 'far_6a', role: 'assistant', text: 'a6', createdAt: 13 },
    { id: 'far_7u', role: 'user', text: 'u7', createdAt: 14 }
  ]);
  assert(findLastChatImageInfo() === null, 'v1.6.4 P2-1 超过 6 轮对话仍自动过期不串旧图');

  // 2. P3-1 + FINDING-B：<widget height/replace 正文不吞字，内嵌 <div 与半截真实组件仍识别截断
  runtime.state = freshState();
  const wHeightProse = parseAssistantOutput('用 <widget height="240"> 可以设置高度，后面继续聊');
  assert(!wHeightProse.bubbles.some(b => b.includes('截断')) && wHeightProse.bubbles.join('').includes('后面继续聊'),
    'v1.6.4 P3-1 正文 <widget height="240"> 不再误吞后续正文');
  const wReplaceProse = parseAssistantOutput('参数 <widget replace="主卡片"> 可以替换，后面继续');
  assert(!wReplaceProse.bubbles.some(b => b.includes('截断')) && wReplaceProse.bubbles.join('').includes('后面继续'),
    'v1.6.4 P3-1 正文 <widget replace="主卡片"> 不再误吞后续正文');
  const wNestedDiv = parseAssistantOutput('等一下<widget title="天气" <div class="x">加载中');
  assert(wNestedDiv.bubbles.some(b => b.includes('截断')),
    'v1.6.4 FINDING-B 打开标签内嵌 <div 时仍正确识别为半截组件');
  const wEofAttr = parseAssistantOutput('好的<widget title="天气" height="240"');
  assert(wEofAttr.bubbles.some(b => b.includes('截断')),
    'v1.6.4 末尾半截带 height= 的未闭合头标签仍识别截断');

  // 3. BUG-A + P3-2 + Obs #4/#5 代码护栏
  const igSrc = read('js/image-gen.js');
  const promptSrc = read('js/prompt.js');
  const backupFileSrc = read('js/backup.js');
  assert(!igSrc.includes('findMessageAcrossBranches(char,'), 'v1.6.4 BUG-A 修复：不再误传 char 对象给 findMessageAcrossBranches');
  assert(igSrc.includes('findMessageAcrossBranches(task.charId, task.placeholderId)'),
    'v1.6.4 BUG-A：shouldStopTask 按 task.charId 跨角色/分支校验占位存在');
  const resumeTasks = igSrc.slice(igSrc.indexOf('export async function resumePendingImageTasks'));
  assert(resumeTasks.includes('findMessageAcrossBranches(t.charId, t.placeholderId)')
    && resumeTasks.includes('if (owners.length !== 1) return false;')
    && !resumeTasks.includes('t.charId || state.activeCharId'),
    'v1.6.4 P3-2：恢复任务过滤孤儿占位，缺角色 ID 必须有唯一归属而非猜当前角色');
  assert(!/const sampleDialogue = resolveRoleMacros/.test(promptSrc),
    'v1.6.4 清理 buildSystemPrompt 中未使用的 sampleDialogue 局部变量');
  assert(/if\s*\(\s*savedRef\s*\)\s*\{\s*restored\+\+/.test(backupFileSrc) || backupFileSrc.includes('if (savedRef) restored++'),
    'v1.6.4 restoreMediaEntries 仅在存储成功时计入 restored');
}

// ============ v1.6.5 三份报告合审全量修复门禁 ============
{
  console.log('\n[v1.6.5 存盘/备份加密/跨角色分支隔离/组件解析/竞态全面收口]');
  const read = rel => readLf(rel);
  const { isVisionUnsupportedError } = await import(modUrl('js/llm.js'));
  const { getEffectiveChatConfig, makeCharacterCard } = await import(modUrl('js/state.js'));

  // 1. B11: 429 限流含 vision 字样不得被误拉黑 24 小时
  assert(isVisionUnsupportedError({ status: 429, message: 'Rate limit exceeded for vision model' }) === false,
    'v1.6.5 B11 含 vision 的 429 限流报错不被判为不支持识图');
  assert(isVisionUnsupportedError({ status: 400, message: 'This model does not support image_url' }) === true,
    'v1.6.5 真正不支持识图的报错仍正常识别');

  // 2. B12 / B13 / B15: <widget 引号内 >、正文混排组件、长头截断
  runtime.state = freshState();
  const wQuoteGt = parseAssistantOutput('前文<widget title="温度 > 20" height="240"><div>晴天</div></widget>后文');
  assert(wQuoteGt.newWidgets.length === 1 && wQuoteGt.newWidgets[0].title === '温度 > 20'
    && wQuoteGt.newWidgets[0].height === 240 && wQuoteGt.newWidgets[0].html.includes('<div>晴天</div>')
    && wQuoteGt.bubbles.join('') === '前文后文',
    'v1.6.5 B12 属性引号内 > 不再截断开标签');

  const wMixed = parseAssistantOutput('示例 <widget height="240"> 是标签。现在给你实际组件：<widget title="真组件"><div>OK</div></widget>结尾');
  assert(wMixed.newWidgets.length === 1 && wMixed.newWidgets[0].title === '真组件'
    && wMixed.bubbles.join('').includes('示例 <widget height="240"> 是标签。现在给你实际组件：结尾'),
    'v1.6.5 B13 正文举例后跟真组件时不再被跨段吞并');

  const wLongHeadTrunc = parseAssistantOutput('<widget title="' + '天气'.repeat(80) + '" height=');
  assert(wLongHeadTrunc.bubbles.some(b => b.includes('截断')) && wLongHeadTrunc.newWidgets.length === 0,
    'v1.6.5 B15 超 120 字的未闭合头标签末尾 height= 仍识别截断');

  // 3. P2-03: 危险组件 ID 与 widgetStates 原型键拦截
  const dirtyProtoCard = makeCharacterCard({
    id: 'c_sec_1',
    name: '安全测试',
    widgets: [
      { id: '__proto__', title: '坏组件', html: '<div>bad</div>' },
      { id: 'w_safe', title: '好组件', html: '<div>ok</div>' }
    ],
    widgetStates: JSON.parse('{"__proto__":{"imgPending":true},"w_safe":{"count":1}}')
  });
  assert(dirtyProtoCard.widgets.length === 1 && dirtyProtoCard.widgets[0].id === 'w_safe'
    && !Object.prototype.hasOwnProperty.call(dirtyProtoCard.widgetStates, '__proto__')
    && ({}).imgPending === undefined,
    'v1.6.5 P2-03 拒绝 __proto__ 组件 ID 与状态原型污染键');

  // 4. P1-03: getEffectiveChatConfig 不同端点 modelOverride 不偷偷复用全局 settings.apiKey
  runtime.state = freshState();
  runtime.state.settings.baseUrl = 'https://api.trusted.example/v1';
  runtime.state.settings.apiKey = 'sk-local-secret';
  runtime.state.characters = [{
    id: 'c_ov',
    name: '甲',
    messages: [],
    modelOverride: { enabled: true, baseUrl: 'https://other.untrusted.example/v1', apiKey: '', model: 'm1' }
  }];
  runtime.state.activeCharId = 'c_ov';
  const cfgDiff = getEffectiveChatConfig('c_ov');
  runtime.state.characters[0].modelOverride.baseUrl = 'https://api.trusted.example/v1';
  const cfgSame = getEffectiveChatConfig('c_ov');
  assert(cfgDiff.apiKey === '' && cfgSame.apiKey === 'sk-local-secret',
    'v1.6.5 P1-03 modelOverride 跨域名不复用全局 apiKey，同端点正常复用');

  // 5. 全链路静态契约门禁（B01~B15 / F01~F07 / P1-01~10 / P2-01~25 / C-01~02）
  const storageSrc = read('js/storage.js');
  const stateSrc = read('js/state.js');
  const backupSrcAll = read('js/backup.js');
  const dataSrc = read('js/ui-settings-data.js');
  const chatSrc = read('js/ui-chat.js');
  const v1Src = read('js/ui-v1.js');
  const charSrc = read('js/ui-settings-char.js');
  const widgetsSrc = read('js/ui-widgets.js');
  const mediaSrc = read('js/media-store.js');
  const imgSrc = read('js/image-gen.js');
  const curatorSrc = read('js/curator.js');
  const groupSrc = read('js/group-chat.js');
  const remSrc = read('js/reminders.js');
  const ttsSrc = read('js/tts.js');
  const modelSrc = read('js/ui-settings-model.js');
  const momentsSrc = read('js/moments.js');
  const archiveSrc = read('js/ui-profile.js');

  assert(storageSrc.includes('resetDbV2Connection') && storageSrc.includes('DB_STORES.DIARIES')
    && !/catch\s*\{\}[\s\S]{0,60}legacyDb/.test(storageSrc.slice(storageSrc.indexOf('async function remove'))),
    'v1.6.5 B01/P1-08/P2-02 读库异常不吞空、全量对账清理遗留日记表、彻底重置不吞错');
  assert(stateSrc.includes('lastFailedSave = true') && stateSrc.includes('lastQueuedSeq = -1'),
    'v1.6.5 B02/P2-01 写入失败后撤销已消费序号并自动补写全量');
  assert(backupSrcAll.includes("bundle: 'archive.enc'") && backupSrcAll.includes('skippedMedia += 1')
    && dataSrc.includes('normalizeEndpointUrl') && dataSrc.includes('prevMediaBackups')
    && /runtime\.storageDegraded\s*=\s*false;[\s\S]{0,160}resetTransientChatState/.test(dataSrc)
    && dataSrc.includes('hasMessageInOtherBranch'),
    'v1.6.5 P1-02~05/B04~05/F02 整包加密媒体、漏图计数、同端点密钥继承、导入回滚与分支清聊保护齐备');
  assert(chatSrc.includes('if (runtime.state.activeGroupId) return;')
    && v1Src.includes('hadGroupCtrl') && v1Src.includes('runtime.isBusy = false')
    && charSrc.includes('ui.clearPendingImage?.()') && charSrc.includes('ui.clearPendingFile?.()')
    && chatSrc.includes('if (runtime.replyAbortRequested || runtime.activeAbortController?.signal?.aborted)')
    && chatSrc.includes('explicitSend && (incomingText || incomingImg)')
    && /if \(!runtime\.isBusy && !runtime\.isDeliveringBubbles && \$\('characterCreateModal'\)\.classList\.contains\('show'\)\)/.test(charSrc)
    && charSrc.includes('if(!valid())return;'),
    'v1.6.5 P1-09/P1-10/B03/B09/F03/P2-07/P2-08 群聊拍一拍/停止草稿/附件隔离/取消与切角保护齐备');
  assert(chatSrc.includes('if (msgItem.imgPending)') && chatSrc.includes('attachWeChatGestures(row, m)')
    && imgSrc.includes('findMessagesAcrossBranches') && imgSrc.includes('trustedOrigin')
    && imgSrc.includes('readResponseBodyWithDeadline'),
    'v1.6.5 B14/F01/F07/P1-07/P2-10/P2-13 待领占位删除入口、分支副本同步、轮询校验与正文超时齐备');
  assert(mediaSrc.includes('registerTransientMediaCollector') && mediaSrc.includes('mediaBindTokens')
    && widgetsSrc.includes('hashWidgetHtml') && widgetsSrc.includes('iframeMetaMap')
    && curatorSrc.includes('getMsgArrayRev') && curatorSrc.includes('memoryResetEpoch')
    && groupSrc.includes('snap.logsRef !== c.dailyLogs') && groupSrc.includes('group.messages !== startMessages')
    && groupSrc.includes('getMsgArrayRev(startMessages) !== startMessageRev') && groupSrc.includes('c.dailyLogs[key]')
    && remSrc.includes('reminderEpoch')
    && ttsSrc.includes('inflight.set(cacheKey, task)') && modelSrc.includes('captureDetectCtx')
    && momentsSrc.includes('state_replaced') && /constant:\s*keys\.length\s*===\s*0/.test(archiveSrc),
    'v1.6.5 P1-06/B06/F05/F06/B08/B10/P2-04~25/C-01/C-02 全量收口护栏齐备');

  // 6. v1.6.6 静态+行为回归：B01 ui导入、B02 重复ID、B10 NaN、P1-04 缺title、P2-17/P3-01 <widget>、P2-18 畸形balls、P2-05 DONE
  assert(/import\s*\{[^}]*\bui\b[^}]*\}\s*from\s*['"]\.\/ui-bridge\.js['"]/.test(v1Src),
    'v1.6.6 B01/P1-01 ui-v1.js 已显式导入 ui');

  runtime.state = freshState();
  const normDirtyNums = normalizeState({
    settings: {
      wallpaperOpacity: 'not-a-number',
      bubbleOpacity: { invalid: 1 },
      ambientVolume: 'NaN',
      fontSize: 'abc',
      wallpaperBlur: Infinity
    },
    characters: [
      { id: 'c_dup', name: '甲', messages: [{ id: 'm1', role: 'user', text: 'FIRST' }], widgets: [{ id: 'w_no_t', html: '<div>ok</div>' }] },
      { id: 'c_dup', name: '乙', messages: [{ id: 'm2', role: 'user', text: 'SECOND' }] }
    ]
  });
  assert(Number.isFinite(normDirtyNums.settings.wallpaperOpacity) && normDirtyNums.settings.wallpaperOpacity === 0.42
    && Number.isFinite(normDirtyNums.settings.bubbleOpacity) && normDirtyNums.settings.bubbleOpacity === 0.94
    && Number.isFinite(normDirtyNums.settings.ambientVolume) && normDirtyNums.settings.ambientVolume === 0.35
    && normDirtyNums.settings.fontSize === 15 && normDirtyNums.settings.wallpaperBlur === 0,
    'v1.6.6 B10 非数值外观与音量设置规范化为有限默认值，绝不写入 NaN');
  assert(normDirtyNums.characters.length === 2
    && normDirtyNums.characters[0].id !== normDirtyNums.characters[1].id
    && normDirtyNums.characters[0].widgets[0].title === '专属小组件',
    'v1.6.6 B02/P1-04 normalizeState 对重复角色 ID 去重且补全缺失小组件 title');

  runtime.state = freshState();
  runtime.state.characters[0].memoryMd = '隔离记忆哨兵';
  const beforeWidget = JSON.stringify(runtime.state);
  const wIsolation = parseAssistantOutput(
    'İ前缀展示 <widget title="示例教学"><div>看：<ACT op="board" action="todo_add" text="示例便签" /><ACT op="forget" q="隔离记忆哨兵"/></div></widget> 尾巴'
  );
  assert(wIsolation.newWidgets.length === 1
    && wIsolation.newWidgets[0].html.includes('<ACT op="board" action="todo_add" text="示例便签" />')
    && wIsolation.boardOps.length === 0
    && JSON.stringify(runtime.state) === beforeWidget
    && wIsolation.bubbles.join('').includes('İ前缀展示')
    && wIsolation.bubbles.join('').includes('尾巴'),
    'v1.6.6 P2-17/P3-01 组件内示例标签不被宿主执行且 İ 前缀不引发索引错位');

  const malformedBoard = summarizeWidgetBoardForContext(
    [{ id: 'w_bad', title: '坏罐子', html: '<div></div>' }],
    { w_bad: { balls: [null, { t: '开心' }] } }
  );
  assert(malformedBoard.includes('共 1 颗') && malformedBoard.includes('开心'),
    'v1.6.6 P2-18 widgetStates.balls 含 null 时宿主上下文摘要不崩溃');

  const sseDoneRes = extractSseLinesWithDone(['data: {"choices":[{"delta":{"content":"你好"}}]}', 'data: [DONE]']);
  assert(sseDoneRes.acc === '你好' && sseDoneRes.done === true,
    'v1.6.6 P2-05 SSE 解析器识别 [DONE] 并通知终止');
}

// ============ v1.7.3 输出清洗与残缺 IMAGE 标签容错 ============
section('v1.7.3 输出清洗与残缺 IMAGE 标签容错');
{
  const { stripStageDirections } = await import(modUrl('js/prompt.js'));
  const st173 = freshState();
  st173.settings.name = '林澈';
  st173.settings.chatMode = 'wechat';
  st173.settings.imgProvider = 'openai';
  st173.settings.imgTrigger = 'asked';
  runtime.state = st173;
  setMsg([{ id: 'u173', role: 'user', text: '发张竖图自拍看看', createdAt: 1 }]);

  const malformedImg = parseAssistantOutput(
    '给你拍好啦<IMAGE mode="t2i" prompt="阳光窗边半身自拍" subject="self" size="864x1536 />'
  );
  assert(malformedImg.newImages.length === 1
    && malformedImg.newImages[0].prompt === '阳光窗边半身自拍'
    && malformedImg.newImages[0].size === '864x1536'
    && !malformedImg.bubbles.join('').includes('<IMAGE')
    && !malformedImg.bubbles.join('').includes('prompt'),
    'v1.7.3 缺失收尾引号的残缺 IMAGE 标签可正确入队且不向气泡外泄源码');

  assert(stripStageDirections('好呀（笑了笑）等你回来（低头看手机）') === '好呀等你回来'
    && stripStageDirections('我们约在（比如明天下午3点）或者算式（1+2）再看') === '我们约在（比如明天下午3点）或者算式（1+2）再看',
    'v1.7.3 非小剧场 stripStageDirections 清洗短括号动作旁白并保留数字/普通说明括号');

  const prefixed = parseAssistantOutput('林澈：早安呀|||林澈: 记得吃早饭');
  assert(prefixed.bubbles.length === 2
    && prefixed.bubbles[0] === '早安呀'
    && prefixed.bubbles[1] === '记得吃早饭',
    'v1.7.3 parseAssistantOutput 剥离单聊气泡开头的角色名前缀');
}

// ============ v1.7.4 魔搭广场、单角色生图模型覆盖与魔搭报错透出 ============
section('v1.7.4 魔搭广场、单角色生图模型覆盖与魔搭报错透出');
{
  const {
    buildModelScopeModelsPayload,
    parseModelScopeArchitectures,
    normalizeAndFilterModelScopeItems,
    extractModelScopeRepoId,
    extractModelScopeCoverUrl,
    queryModelScopeAigcModels,
    fetchModelScopeArchitectures,
    extractModelScopeTriggerWords,
    fetchModelScopeTriggerWords
  } = await import(modUrl('js/modelscope-market.js'));
  const {
    extractModelScopeError,
    applyImageTriggerWord,
    generateImageViaModelScope,
    pollModelScopeTask
  } = await import(modUrl('js/image-gen.js'));

  // 1. 请求体构造
  const pLora = buildModelScopeModelsPayload({
    aigcType: 'LoRA',
    sortBy: 'DownloadsCount',
    foundationValues: ['Z_IMAGE_TURBO', 'Z_IMAGE'],
    keyword: '胶片',
    pageNumber: 2,
    pageSize: 30
  });
  assert(pLora.IsAigc === true
    && pLora.SortBy === 'DownloadsCount'
    && pLora.Name === '胶片'
    && pLora.PageNumber === 2
    && pLora.SingleCriterion?.[0]?.StringValue === 'LoRA'
    && pLora.SingleCriterion?.[0]?.predicate === 'equal'
    && pLora.Criterion?.[0]?.category === 'sub_vision_foundation'
    && pLora.Criterion?.[0]?.predicate === 'contains'
    && Array.isArray(pLora.Criterion?.[0]?.values)
    && pLora.Criterion[0].values.length === 2,
    'v1.7.4 buildModelScopeModelsPayload 严格遵循 IsAigc / StringValue / contains 数组规范');

  const pAll = buildModelScopeModelsPayload({ aigcType: 'all', sortBy: 'StarsCount', foundationValues: [] });
  assert(!('SingleCriterion' in pAll) && !('Criterion' in pAll) && pAll.SortBy === 'StarsCount',
    'v1.7.4 aigc_type=all 与全部底模时省略 SingleCriterion / Criterion');

  // 2. 底模架构黑名单过滤 + 合并 + 优先序
  const archs = parseModelScopeArchitectures([
    { id: 'WAN_VIDEO_2_2', label: 'Wan2.2', subtypes: [{ id: 'WAN_VIDEO_2_2_T2V', label: 'Wan2.2-T2V' }] },
    { id: 'LTX_VIDEO', label: 'LTX', subtypes: [] },
    { id: 'ACESTEP_XL', label: 'Ace-Step', subtypes: [] },
    { id: 'MINIMAX_MUSIC3', label: 'MiniMax-Music3', subtypes: [] },
    { id: 'SD_XL', label: 'SDXL', subtypes: [] },
    { id: 'FUTURE_NEW_IMG', label: 'FutureImg-X', subtypes: [{ id: 'FUTURE_NEW_IMG_TURBO', label: 'FutureImg-X-Turbo' }] },
    { id: 'QWEN_IMAGE_20_B', label: 'Qwen-Image', subtypes: [{ id: 'QWEN_IMAGE_2_1', label: 'Qwen-Image-2.1' }] },
    { id: 'Z_IMAGE_TURBO', label: 'Z-Image', subtypes: [{ id: 'Z_IMAGE', label: 'Z-Image' }] },
    { id: 'KREA_2', label: 'Krea-2', subtypes: [{ id: 'KREA_2_TURBO', label: 'Krea-2-Turbo' }] }
  ]);
  const archLabels = archs.map(a => a.label);
  assert(!archLabels.some(l => /Wan2|LTX|Ace-Step|MiniMax-Music3/i.test(l))
    && archLabels.includes('FutureImg-X')
    && archLabels.includes('SDXL')
    && archLabels[0] === 'Z-Image'
    && archLabels[1] === 'Qwen-Image'
    && archLabels[2] === 'Krea-2'
    && archs[0].values.includes('Z_IMAGE_TURBO') && archs[0].values.includes('Z_IMAGE'),
    'v1.7.4 底模架构黑名单剔除视频音乐、保留未来新架构、合并且置顶常用新架构');

  // 3. 模型条目过滤 + repo ID + 封面图提取
  assert(extractModelScopeRepoId({ Path: 'org', Name: 'repo' }) === 'org/repo'
    && extractModelScopeRepoId({ ModelId: 'fallback/id' }) === 'fallback/id',
    'v1.7.4 extractModelScopeRepoId 优先 Path/Name 并兜底 ModelId');
  assert(extractModelScopeCoverUrl({ CoverImages: ['/cover/a.png'] }) === 'https://modelscope.cn/cover/a.png'
    && extractModelScopeCoverUrl({ MuseInfo: { versions: [{ coverImages: [{ url: 'https://resources.modelscope.cn/cover.png' }] }] } }) === 'https://resources.modelscope.cn/cover.png'
    && extractModelScopeCoverUrl({ MuseInfo: { versions: [{ coverImages: [{ url: 'https://x.cn/v.mp4' }] }] } }) === '',
    'v1.7.4 extractModelScopeCoverUrl 支持相对路径补全、MuseInfo 封面提取与跳过视频封面');

  const loraFiltered = normalizeAndFilterModelScopeItems([
    { Path: 'a', Name: 'valid-lora', SupportInference: 'txt2img', AigcType: 'LoRA', ChineseName: '胶片人像', Description: '柔和光影' },
    { Path: 'a', Name: 'empty-sup', SupportInference: '', AigcType: 'LoRA', ChineseName: '纯权重' },
    { Path: 'a', Name: 'img2img-lora', SupportInference: 'img2img', AigcType: 'LoRA', ChineseName: '不可文生图LoRA' },
    { Path: 'a', Name: 'pose-ctrl', SupportInference: 'txt2img', AigcType: 'LoRA', ChineseName: 'OpenPose 姿态', Description: 'ControlNet' }
  ], 'LoRA');
  assert(loraFiltered.length === 1 && loraFiltered[0].repoId === 'a/valid-lora',
    'v1.7.4 LoRA 过滤仅保留 txt2img 并剔除空 SupportInference 与 ControlNet/姿态控制类');

  const ckptFiltered = normalizeAndFilterModelScopeItems([
    { Path: 'b', Name: 'ckpt-t2i', SupportInference: 'txt2img', AigcType: 'Checkpoint' },
    { Path: 'b', Name: 'ckpt-i2i', SupportInference: 'img2img', AigcType: 'Checkpoint' },
    { Path: 'b', Name: 'ckpt-off', SupportInference: '', AigcType: 'Checkpoint' }
  ], 'Checkpoint');
  assert(ckptFiltered.length === 2,
    'v1.7.4 Checkpoint 保留 txt2img 与 img2img 并剔除不可调用权重');

  // 4. 自动补页 + 异常提示 + options 回退
  const realFetch = globalThis.fetch;
  const jsonRes = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    bodyUsed: false,
    text: async () => typeof body === 'string' ? body : JSON.stringify(body),
    json: async () => typeof body === 'string' ? JSON.parse(body) : body
  });
  try {
    let pageCalls = 0;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('/dolphin/models')) {
        pageCalls++;
        const reqBody = JSON.parse(opts.body);
        const mkValid = (n) => ({ Path: 'u', Name: `m_${reqBody.PageNumber}_${n}`, SupportInference: 'txt2img', AigcType: 'LoRA' });
        const batch = reqBody.PageNumber === 1
          ? [mkValid(1), mkValid(2), mkValid(3), mkValid(4), mkValid(5), { Path: 'u', Name: 'bad', SupportInference: '' }]
          : (reqBody.PageNumber === 2
            ? Array.from({ length: 8 }, (_, i) => mkValid(i + 1))
            : Array.from({ length: 5 }, (_, i) => mkValid(i + 1)));
        return jsonRes(200, { Data: { Model: { Models: batch, TotalCount: 100 } } });
      }
      throw new Error('network error');
    };
    const pagedRes = await queryModelScopeAigcModels({ aigcType: 'LoRA', pageNumber: 1, pageSize: 30 });
    assert(pageCalls === 2 && pagedRes.items.length === 13 && pagedRes.nextPage === 3 && pagedRes.hasMore === true && !pagedRes.error,
      'v1.7.4 queryModelScopeAigcModels 首屏不足 12 条自动续翻并在达标后返回 nextPage/hasMore');

    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    const errMarket = await queryModelScopeAigcModels({ aigcType: 'LoRA' });
    const fbArchs = await fetchModelScopeArchitectures({ forceRefresh: true });
    assert(errMarket.items.length === 0 && errMarket.error.includes('作者/模型名') && fbArchs.length >= 10,
      'v1.7.4 魔搭广场网络异常返回清晰手填兜底提示且底模架构静态回退可用');

    // 5. 魔搭报错完整透出
    assert(extractModelScopeError('{"errors":{"message":"Quota exceeded"},"code":"429"}').includes('429')
      && extractModelScopeError('{"errors":{"message":"Quota exceeded"},"code":"429"}').includes('Quota exceeded')
      && extractModelScopeError('{"Code":"InvalidParameter","Message":"Model not found"}') === 'InvalidParameter: Model not found',
      'v1.7.4 extractModelScopeError 提取 JSON code 与多路径 message');

    const stErr = freshState();
    stErr.settings.imgProvider = 'modelscope';
    stErr.settings.msImgApiKey = 'ms-test-key';
    runtime.state = stErr;

    globalThis.fetch = async () => jsonRes(400, '{"code":"400","errors":{"message":"Invalid LoRA model id"}}');
    let submitErrMsg = '';
    try {
      await generateImageViaModelScope({ prompt: 'a cat', size: '1024x1024' });
    } catch (e) { submitErrMsg = e.message; }
    assert(submitErrMsg.includes('Invalid LoRA model id'),
      'v1.7.4 generateImageViaModelScope 提交失败完整透出服务端 message');

    globalThis.fetch = async () => jsonRes(200, { task_status: 'FAILED', error_message: 'NSFW check rejected' });
    let pollErrMsg = '';
    try {
      await pollModelScopeTask('task_123', 'ms-test-key', 5000, true);
    } catch (e) { pollErrMsg = e.message; }
    assert(pollErrMsg.includes('NSFW check rejected'),
      'v1.7.4 pollModelScopeTask FAILED 优先透出服务端失败原因');

    // 6. 单角色专属生图模型 / LoRA 覆盖与语系路由
    const stChar = freshState();
    stChar.settings.imgProvider = 'modelscope';
    stChar.settings.msImgApiKey = 'ms-test-key';
    stChar.settings.msImgPreset = 'Tongyi-MAI/Z-Image-Turbo';
    stChar.settings.msImgCustomModel = 'global/custom-lora';
    stChar.settings.imgPromptLang = 'auto';
    const cFlux = makeCharacterCard({ id: 'char_flux', name: '测试角色', imageModel: 'author/my-flux-lora' });
    const cEmpty = makeCharacterCard({ id: 'char_plain', name: '普通角色', imageModel: '' });
    stChar.characters = [cFlux, cEmpty];
    stChar.activeCharId = cFlux.id;
    runtime.state = stChar;

    assert(cFlux.imageModel === 'author/my-flux-lora' && cEmpty.imageModel === '',
      'v1.7.4 makeCharacterCard 支持并规范化 imageModel 字段');
    assert(resolveImagePromptLang(false, cFlux.id) === 'en'
      && resolveImagePromptLang(true, cFlux.id) === 'zh'
      && resolveImagePromptLang(false, cEmpty.id) === 'zh',
      'v1.7.4 resolveImagePromptLang 文生图优先判定角色 FLUX LoRA 为 en，改图仍锁定 Qwen-2.1 为 zh');

    const sentModels = [];
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.endsWith('/images/generations')) {
        sentModels.push(JSON.parse(opts.body).model);
        return jsonRes(200, { task_id: `t_${sentModels.length}` });
      }
      if (u.includes('/tasks/')) {
        return jsonRes(200, { task_status: 'SUCCEED', output_images: [`data:image/png;base64,${IMAGE_FIXTURE_B64}`] });
      }
      return jsonRes(404, 'not found');
    };
    await generateImageViaModelScope({ prompt: 'a portrait', size: '1024x1024', refImg: '', charId: cFlux.id });
    await generateImageViaModelScope({ prompt: '换个发色', size: '1024x1024', refImg: `data:image/png;base64,${IMAGE_FIXTURE_B64}`, charId: cFlux.id });
    await generateImageViaModelScope({ prompt: '公园散步', size: '1024x1024', refImg: '', charId: cEmpty.id });
    assert(sentModels[0] === 'author/my-flux-lora'
      && sentModels[1] === 'Qwen/Qwen-Image-2.1'
      && sentModels[2] === 'global/custom-lora',
      'v1.7.4 魔搭文生图优先使用角色 imageModel、改图锁定 Qwen/Qwen-Image-2.1、留空沿用全局模型');

    // 7. LoRA 触发词提取、负向过滤、硬前置拼接与跨模型隔离
    assert(extractModelScopeTriggerWords({ TriggerWords: ['mexxlbl'] }) === 'mexxlbl'
      && extractModelScopeTriggerWords({ Data: { TriggerWords: ['`film_look`', 'film_look', '"soft"'] } }) === 'film_look, soft'
      && extractModelScopeTriggerWords({ Description: '人像风格 LoRA，触发词：cinematic_girl；推荐权重 0.8' }) === 'cinematic_girl'
      && extractModelScopeTriggerWords({ ReadMeContent: '**Trigger Words**: `anime_v2`' }) === 'anime_v2'
      && extractModelScopeTriggerWords({ TriggerWords: ['无需触发词'] }) === ''
      && extractModelScopeTriggerWords({ Description: '触发词：不需要触发词' }) === ''
      && extractModelScopeTriggerWords({ TriggerWords: ['无'] }) === ''
      && extractModelScopeTriggerWords({ TriggerWords: ['none'] }) === ''
      && extractModelScopeTriggerWords({ TriggerWords: ['N/A'] }) === '',
      'v1.7.4 extractModelScopeTriggerWords 支持结构化与正则提取，并对无需触发词/无/none 严格返回空串');

    assert(applyImageTriggerWord('girl in cafe', '') === 'girl in cafe'
      && applyImageTriggerWord('girl in cafe', '  ') === 'girl in cafe'
      && applyImageTriggerWord('girl in cafe', 'mexxlbl') === 'mexxlbl,girl in cafe'
      && applyImageTriggerWord('MexxLBL, girl in cafe', 'mexxlbl') === 'MexxLBL, girl in cafe',
      'v1.7.4 applyImageTriggerWord 支持空词原样返回、硬前置拼接与大小写去重');

    globalThis.fetch = async (url) => {
      if (String(url).includes('/api/v1/models/org/detail-lora')) {
        return jsonRes(200, { Data: { ReadMeContent: '使用说明\n触发词：detail_kw\n其他' } });
      }
      return jsonRes(404, 'not found');
    };
    const twInline = await fetchModelScopeTriggerWords('org/inline-lora', { triggerWords: ['inline_kw'] });
    const twDetail = await fetchModelScopeTriggerWords('org/detail-lora', null);
    const twErr = await fetchModelScopeTriggerWords('org/missing-lora', null);
    assert(twInline === 'inline_kw' && twDetail === 'detail_kw' && twErr === '',
      'v1.7.4 fetchModelScopeTriggerWords 优先读取列表内触发词并异步兜底详情页，异常静默返回空串');

    const stTrig = freshState();
    stTrig.settings.imgProvider = 'modelscope';
    stTrig.settings.msImgApiKey = 'ms-test-key';
    stTrig.settings.msImgPreset = 'Tongyi-MAI/Z-Image-Turbo';
    stTrig.settings.msImgCustomModel = 'global/lora';
    stTrig.settings.imgMsTriggerWord = 'global_trig';
    const cTrig = makeCharacterCard({
      id: 'char_trig',
      name: '触发词角色',
      imageModel: 'char/lora',
      imageTriggerWord: 'char_trig'
    });
    const cPlain = makeCharacterCard({
      id: 'char_notrig',
      name: '普通角色',
      imageModel: '',
      imageTriggerWord: 'stale_char_trig'
    });
    stTrig.characters = [cTrig, cPlain];
    stTrig.activeCharId = cTrig.id;
    runtime.state = stTrig;

    const sentMsPrompts = [];
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.endsWith('/images/generations')) {
        const b = JSON.parse(opts.body);
        sentMsPrompts.push({ model: b.model, prompt: b.prompt });
        return jsonRes(200, { task_id: `trig_${sentMsPrompts.length}` });
      }
      if (u.includes('/tasks/')) {
        return jsonRes(200, { task_status: 'SUCCEED', output_images: [`data:image/png;base64,${IMAGE_FIXTURE_B64}`] });
      }
      return jsonRes(404, 'not found');
    };
    // 1) 角色专属模型文生图 → 只拼角色触发词
    await generateImageViaModelScope({ prompt: 'sunny beach', size: '1024x1024', refImg: '', charId: cTrig.id });
    // 2) 魔搭改图（refImg）→ 锁定 Qwen-2.1 且不拼任何触发词
    await generateImageViaModelScope({ prompt: '换蓝色裙子', size: '1024x1024', refImg: `data:image/png;base64,${IMAGE_FIXTURE_B64}`, charId: cTrig.id });
    // 3) 无角色专属模型 + 命中全局自定义模型 → 只拼全局触发词
    await generateImageViaModelScope({ prompt: 'night street', size: '1024x1024', refImg: '', charId: cPlain.id });
    // 4) 使用默认预设底模 → 即使遗留 imgMsTriggerWord 也不拼触发词
    stTrig.settings.msImgCustomModel = '';
    await generateImageViaModelScope({ prompt: 'morning tea', size: '1024x1024', refImg: '', charId: cPlain.id });
    assert(sentMsPrompts[0].prompt === 'char_trig,sunny beach'
      && sentMsPrompts[1].model === 'Qwen/Qwen-Image-2.1' && sentMsPrompts[1].prompt === '换蓝色裙子'
      && sentMsPrompts[2].model === 'global/lora' && sentMsPrompts[2].prompt === 'global_trig,night street'
      && sentMsPrompts[3].model === 'Tongyi-MAI/Z-Image-Turbo' && sentMsPrompts[3].prompt === 'morning tea',
      'v1.7.4 魔搭触发词严格按生效模型隔离：角色只拼角色词、全局只拼全局词、默认预设与改图不拼词');

    // OpenAI 渠道仅文生图且命中角色专属 imageModel 时拼接角色触发词
    stTrig.settings.imgProvider = 'openai';
    stTrig.settings.openaiImgApiKey = 'sk-test';
    stTrig.settings.imgBaseUrl = 'https://gw.example.com/v1';
    stTrig.settings.openaiImgModel = 'global-sd';
    stTrig.settings.imgEditModel = 'global-edit';
    const sentOaiPrompts = [];
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.endsWith('/images/edits')) {
        return jsonRes(415, 'only json');
      }
      if (u.endsWith('/images/generations')) {
        const b = JSON.parse(opts.body);
        sentOaiPrompts.push({ model: b.model, prompt: b.prompt });
        return jsonRes(200, { data: [{ b64_json: IMAGE_FIXTURE_B64 }] });
      }
      return jsonRes(404, 'not found');
    };
    await generateImageViaOpenAI({ prompt: 'window light', size: '1024x1024', refImg: '', charId: cTrig.id });
    await generateImageViaOpenAI({ prompt: 'keep face change hat', size: '1024x1024', refImg: `data:image/png;base64,${IMAGE_FIXTURE_B64}`, charId: cTrig.id });
    await generateImageViaOpenAI({ prompt: 'plain prompt', size: '1024x1024', refImg: '', charId: cPlain.id });
    assert(sentOaiPrompts[0].model === 'char/lora' && sentOaiPrompts[0].prompt === 'char_trig,window light'
      && sentOaiPrompts[1].model === 'global-edit' && sentOaiPrompts[1].prompt === 'keep face change hat'
      && sentOaiPrompts[2].model === 'global-sd' && sentOaiPrompts[2].prompt === 'plain prompt',
      'v1.7.4 OpenAI 渠道仅在文生图命中角色专属模型时拼接角色触发词，改图与全局模型不误拼');
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ============ v1.8.0 移除日记/记事本、防复读、仿 Agent 能力与魔搭收尾 ============
section('v1.8.0 移除日记/记事本、防复读、仿 Agent 能力与魔搭收尾');
{
  const {
    runtime: rt180,
    defaultState: def180,
    makeCharacterCard: makeCard180,
    normalizeState: norm180,
    getActiveCharacter: getChar180
  } = await import(modUrl('js/state.js'));
  const { buildBackupPackage } = await import(modUrl('js/backup.js'));
  const {
    buildSystemPrompt: buildSys180,
    buildConversationHistory: buildHist180,
    buildDynamicContextNote: buildDyn180
  } = await import(modUrl('js/prompt.js'));
  const parseOut180 = parseAssistantOutput;
  const { callLiveLLMWithRetry: callRetry180 } = await import(modUrl('js/llm.js'));
  const {
    applyImageTriggerWord: applyTrig180,
    extractModelScopeError: extErr180
  } = await import(modUrl('js/image-gen.js'));
  const { extractModelScopeTriggerWords: extMsTrig180 } = await import(modUrl('js/modelscope-market.js'));

  // 1) 移除记事本/日记本 + 兼容老存档 + 切断 moments 上下文
  const html180 = readFileSync(join(ROOT, 'index.html'), 'utf8');
  assert(!existsSync(join(ROOT, 'js/diary.js'))
    && !existsSync(join(ROOT, 'js/daily-life.js'))
    && !html180.includes('boardPaneDiary')
    && !html180.includes('dailyNoteCard')
    && !html180.includes('chatDailyNoteBtn'),
    'v1.8.0 彻底移除日记本、记事本模块与对应 UI');

  const legacyNorm = norm180({
    diaries: { c_1: [{ id: 'd1', text: '旧日记' }] },
    dailyNote: { date: '2026-01-01', text: '旧便利贴' },
    characters: [{ id: 'c_1', name: '甲', dailyLife: { date: '2026-01-01', lines: [] }, messages: [] }]
  });
  assert(!('diaries' in legacyNorm) && !('dailyNote' in legacyNorm) && !('dailyLife' in legacyNorm.characters[0]),
    'v1.8.0 老存档含 diaries/dailyNote/dailyLife 静默兼容且不保留残留字段');

  rt180.state = def180();
  rt180.state.moments = [{ id: 'mo_secret', charId: rt180.state.activeCharId, charName: '林澈', date: '今天', text: '绝不能注入聊天的朋友圈内容', likes: [], comments: [] }];
  const dynNoMoment = buildDyn180(false, [], false);
  assert(!dynNoMoment.includes('绝不能注入聊天的朋友圈内容') && !dynNoMoment.includes('近期动态'),
    'v1.8.0 动态(朋友圈)彻底切断聊天上下文注入');

  const exportedPkg = await buildBackupPackage(rt180.state, { includeKeys: false, preferZip: false });
  const exportedJson = JSON.parse(exportedPkg.jsonText);
  assert(!('diaries' in exportedJson) && !('dailyNote' in exportedJson) && !('dailyLife' in exportedJson),
    'v1.8.0 新导出备份包不再包含 diaries/dailyNote/dailyLife');

  // 2) 防复读铁律 + 时间差场景切分 + 末尾临场提醒不入库
  const activeC = getChar180();
  activeC.memoryMd = '对方喜欢黑咖啡，对芒果严重过敏';
  const sys180 = buildSys180();
  assert(sys180.includes('<file name="MEMORY.md">') && sys180.includes('对方喜欢黑咖啡，对芒果严重过敏'),
    'v2 buildSystemPrompt 静态注入 MEMORY 文档');

  const baseTs = new Date(2026, 4, 10, 14, 0, 0).getTime();
  rt180.state.messages = [
    { id: 'u1', role: 'user', text: '早啊', createdAt: baseTs },
    { id: 'a1', role: 'assistant', text: '早，今天挺精神嘛', createdAt: baseTs + 5 * 60000 },
    { id: 'u2', role: 'user', text: '刚开完会', createdAt: baseTs + 50 * 60000 },
    { id: 'a2', role: 'assistant', text: '辛苦啦', createdAt: baseTs + 52 * 60000 },
    { id: 'u3', role: 'user', text: '第二天早安', createdAt: baseTs + 24 * 3600000 }
  ];
  const hist180 = buildHist180(null, false, null, false);
  assert(hist180.msgs.every(m => m.role !== 'system')
    && !String(hist180.msgs[1].content).includes('进入新场景')
    && String(hist180.msgs[2].content).includes('进入新场景')
    && String(hist180.msgs[4].content).includes('已跨天')
    && !rt180.state.messages.some(m => String(m.text || '').includes('进入新场景')),
    'v1.8.0 相邻消息 <30m 不插标记、>=30m 与跨天插入场景切分且不污染本地消息');

  // 3) ACT 取代方括号工具；遗忘跨分支过滤且不串其他角色。
  const reacted = parseOut180('<ACT op="react" emoji="&#x2764;" />正文');
  assert(!reacted.bubbles.join('').includes('<ACT'), 'ACT 从最终气泡剥离');
  activeC.memoryMd = '保留咖啡偏好\n遗忘关键词：旧住址';
  activeC.dailyLogs = { [todayKey()]: '旧住址的往事\n保留散步' };
  activeC.messages = rt180.state.messages = [{ id: 'forget_main', role: 'user', text: '旧住址在小巷', createdAt: 1 }, { id: 'keep', role: 'user', text: '今天散步', createdAt: 2 }];
  activeC.branches = [{ id: 'other_branch', messages: [{ id: 'forget_branch', role: 'assistant', text: '旧住址附近', createdAt: 1 }] }];
  const unrelated = makeCard180({ id: 'unrelated', name: '乙', memoryMd: '旧住址在乙的资料' });
  rt180.state.characters.push(unrelated);
  const epoch = rt180.memoryResetEpoch || 0;
  rt180.windowAnchorByChar = new Map([[activeC.id + '@short@main', 1], [unrelated.id + '@short@main', 2]]);
  assert(forgetByKeyword('旧住址', activeC.id) === true, '显式角色遗忘执行');
  assert(!activeC.memoryMd.includes('旧住址') && !activeC.dailyLogs[todayKey()].includes('旧住址'), '遗忘移除 MEMORY 与日志命中行');
  assert(activeC.messages[0].forgotten === true && activeC.branches[0].messages[0].forgotten === true && !activeC.messages[1].forgotten, '遗忘标记主线与分支，保留无关消息');
  assert(unrelated.memoryMd.includes('旧住址'), '不遗忘其他角色资料');
  assert(rt180.memoryResetEpoch > epoch && !rt180.windowAnchorByChar.has(activeC.id + '@short@main') && rt180.windowAnchorByChar.get(unrelated.id + '@short@main') === 2, '遗忘推进代际，仅清当前角色锚点');
  assert(!JSON.stringify(buildHist180().msgs).includes('旧住址'), '遗忘消息永不注入历史');
  assert(lookupLocalContent({ q: '旧住址', type: 'chat' }).length === 0, '遗忘消息不能被 LOOKUP 复活');

  // 4) [SEARCH_HISTORY] 单轮静默检索与防循环
  const fakeJsonStream = txt => new Response(JSON.stringify({ choices: [{ message: { content: txt } }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
  const savedFetch180 = globalThis.fetch;
  try {
    rt180.state = def180();
    rt180.state.settings.baseUrl = 'https://synthetic.invalid/v1';
    rt180.state.settings.model = 'synthetic-chat';
    rt180.state.settings.apiKey = 'sk-test';
    rt180.state.settings.stream = false;
    rt180.state.messages = [
      { id: 'old_1', role: 'user', text: '去年秋天我们一起在西湖边喂过鸽子', createdAt: baseTs },
      { id: 'cur_u', role: 'user', text: '还记得我们去年在哪儿喂鸽子吗', createdAt: baseTs + 100000 }
    ];
    const reqPayloads = [];
    globalThis.fetch = async (_url, opts) => {
      const payload = JSON.parse(opts.body);
      reqPayloads.push(payload);
      if (reqPayloads.length === 1) return fakeJsonStream('<LOOKUP q="西湖" type="chat" />');
      return fakeJsonStream('<LOOKUP q="西湖" type="chat" /> 记得呀，去年秋天在西湖边呢！');
    };
    const finalReply = await callRetry180(null, null, false, false);
    const firstLastUser = String(reqPayloads[0].messages.at(-1)?.content || '');
    const secondLastUser = String(reqPayloads[1].messages.at(-1)?.content || '');
    assert(reqPayloads.length === 2
      && secondLastUser.includes('西湖边喂过鸽子')
      && finalReply.trim() === '记得呀，去年秋天在西湖边呢！'
      && !rt180.state.messages.some(m => String(m.text || '').includes('<LOOKUP')),
      'v2 LOOKUP 最多二段请求、防循环并剥离标签，不写回本地记录');
    assert(JSON.stringify(extractLookupRequest('<LOOKUP q="咖啡" type="chat" />')) === JSON.stringify({ q: '咖啡', type: 'chat' }),
      'v2 LOOKUP 解析提取关键词与类型');
    const recalled = lookupLocalContent({ q: '鸽子', type: 'chat' });
    assert(recalled.length === 2 && recalled[0].includes('去年秋天我们一起在西湖边喂过鸽子')
      && recalled[1].includes('还记得我们去年在哪儿喂鸽子吗'),
      'v2 本地检索按时间顺序返回两条真实命中消息');
    assert(!firstLastUser.includes('[临场提醒：'), '旧 TURN_REMINDER 已退役');

  } finally {
    globalThis.fetch = savedFetch180;
  }

  // 5) v1.7.4 魔搭 4 项收尾验证
  assert(extErr180({ error: 'rate limit' }) === 'rate limit'
    && extErr180({ errors: [{ message: 'array detail' }] }) === 'array detail'
    && extErr180({ msg: 'legacy msg' }) === 'legacy msg',
    'v1.8.0 extractModelScopeError 支持 string error / errors 数组 / msg');
  assert(extMsTrig180({ ReadMeContent: '触发词：foo_style (权重0.8), `bar_look`' }) === 'foo_style, bar_look',
    'v1.8.0 extractModelScopeTriggerWords README 触发词支持逗号拆分并剥离权重说明');
  assert(applyTrig180('vacation photo', 'cat') === 'cat,vacation photo'
    && applyTrig180('a cute cat', 'cat') === 'a cute cat',
    'v1.8.0 applyImageTriggerWord 使用词边界匹配，避免子串误判');
}

console.log(`\n========== smoke-v 结果：${passed} 通过 / ${failed} 失败 ==========`);
if (failed) {
  console.error('失败项：');
  failures.forEach(f => console.error('  - ' + f));
  process.exit(1);
}
