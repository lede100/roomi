// v1.4.2 缺陷修复的行为测试（真实执行，不是源码正则）
// 覆盖：R-01 方括号发图 / R-02 音频 MIME / R-03 删消息后游标 / R-09 坏存档 / R-13 亲密度取整
// 用法：node scripts/test-fixes-142.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInThisContext, runInNewContext } from 'node:vm';

// ---------- 最小垫片 ----------
const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k),
  clear: () => store.clear(),
  key: i => [...store.keys()][i] ?? null,
  get length() { return store.size; }
};
globalThis.window = globalThis;
const fakeEl = () => ({
  style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
  appendChild() {}, setAttribute() {}, addEventListener() {}, remove() {},
  querySelectorAll: () => [], querySelector: () => null
});
globalThis.document = {
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: fakeEl,
  addEventListener() {},
  body: fakeEl(),
  documentElement: fakeEl()
};
globalThis.CustomEvent = class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };
globalThis.fetch = async () => ({
  ok: true,
  json: async () => ({ choices: [{ message: { content: JSON.stringify({ topic: '测试主题', tags: ['测试'], summary: '一段测试摘要内容。', memories: [] }) } }] })
});

const { runtime, normalizeState, defaultState } = await import('../js/state.js');
const { parseAssistantOutput } = await import('../js/tools.js');
const { curateCharacter, getLastCuratedMsgId } = await import('../js/curator.js');
const { mimeFromExt, extFromMime } = await import('../js/media-store.js');
const { getIntimacyStage } = await import('../js/milestones.js');
const { acceptMemoryProposal } = await import('../js/curator.js');
const { matchWorldbookEntries } = await import('../js/worldbook.js');

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (err) {
    failed += 1;
    console.log('  ✗ ' + name + ' → ' + err.message);
  }
}
function section(title) { console.log('\n== ' + title + ' =='); }

// 生图就绪（R-01 的恢复分支依赖它）
runtime.state.settings.imgProvider = 'openai';
runtime.state.settings.openaiImgApiKey = 'sk-img';
runtime.state.settings.baseUrl = 'http://stub.local/v1';
runtime.state.settings.openaiImgModel = 'gpt-image-1';
runtime.state.settings.imgModel = 'gpt-image-1';
runtime.state.settings.model = 'stub-model';
runtime.state.settings.apiKey = 'sk-test';

const LONG_DESC = '你坐在窗边的布艺沙发上，午后三点的阳光从纱帘后面斜斜照进来，落在你半侧的脸和锁骨上，头发被风吹得有一点乱，穿着一件宽松的米白色针织衫，袖口滑到手肘，背景里能看到桌上的玻璃杯和一小束洋桔梗。';
const DESC_209 = LONG_DESC + LONG_DESC + LONG_DESC.slice(0, 21);
const DESC_400_PLUS = LONG_DESC.repeat(5);
assert.equal(DESC_209.length, 209);
assert.ok(DESC_400_PLUS.length > 400);
const SHORT_DESC = '你换了齐耳短发，穿米色针织衫坐在沙发上。';

section('A. R-01 方括号发图（三例）');
{
  // A：改图意图 + 短描述 → 应恢复成 ref=last 的 edit
  runtime.state.messages = [
    { id: 'a1', role: 'assistant', image: 'data:image/png;base64,AAAA', imgPrompt: '窗边自拍，长发', imgSubject: 'self', imgSize: '1024x1536', createdAt: 1000 },
    { id: 'u1', role: 'user', text: '换成短发', createdAt: 2000 }
  ];
  const outA = parseAssistantOutput(`[你刚才发给对方一张照片：${SHORT_DESC}]`);
  check('A 改图意图能补出图', () => assert.equal(outA.newImages.length, 1));
  check('A 恢复为改图而非重新文生图', () => {
    assert.equal(outA.newImages[0].ref, 'last');
    assert.equal(outA.newImages[0].mode, 'edit');
  });
  check('A 沿用上一张图尺寸', () => assert.equal(outA.newImages[0].size, '1024x1536'));
  check('A 正文不残留方括号', () => assert.ok(!outA.bubbles.join('').includes('你刚才发给对方')));

  // B：209 字长描述（原来超过 200 字上限，正则不匹配 → 原样显示且无图）
  runtime.state.messages = [{ id: 'u2', role: 'user', text: '拍一张', createdAt: 3000 }];
  const outB = parseAssistantOutput(`[你刚才发给对方一张照片：${DESC_209}]`);
  check('B 200+ 字描述也能被识别', () => assert.equal(outB.newImages.length, 1));
  check('B 正文不再残留长段方括号', () => assert.equal(outB.bubbles.length, 0));

  // C：400 字描述（上限放宽到 1200）
  runtime.state.messages = [{ id: 'u3', role: 'user', text: '拍一张', createdAt: 4000 }];
  const outC = parseAssistantOutput(`[你刚才发给对方一张照片：${DESC_400_PLUS}]`);
  check('C 400+ 字描述仍能识别', () => assert.equal(outC.newImages.length, 1));

  // D：描述里明说基于原图改，用户只说「拍一张」→ 也要走 edit
  runtime.state.messages = [
    { id: 'a2', role: 'assistant', image: 'data:image/png;base64,BBBB', imgPrompt: '卧室自拍', imgSubject: 'self', imgSize: '896x1344', createdAt: 5000 },
    { id: 'u4', role: 'user', text: '拍一张', createdAt: 6000 }
  ];
  const outD = parseAssistantOutput('[你刚才发给对方一张照片：基于参考图进行局部修改，只把发型改成齐耳短发，其余保持不变。]');
  check('D 描述自称基于原图时保留 edit 语义', () => {
    assert.equal(outD.newImages.length, 1);
    assert.equal(outD.newImages[0].mode, 'edit');
    assert.equal(outD.newImages[0].ref, 'last');
  });

  // E：生图未配置时不留 200+ 字方括号
  runtime.state.settings.imgProvider = 'off';
  runtime.state.messages = [{ id: 'u5', role: 'user', text: '拍一张', createdAt: 7000 }];
  const outE = parseAssistantOutput(`[你刚才发给对方一张照片：${LONG_DESC}]`);
  check('E 生图未配置时剥离方括号', () => assert.ok(!outE.bubbles.join('').includes('沙发')));
  check('E 无正文时给一句短提示', () => assert.equal(outE.bubbles.length, 1));
  runtime.state.settings.imgProvider = 'openai';
}

section('B. R-02 音频 MIME 映射');
{
  check('mp3 → audio/mpeg', () => assert.equal(mimeFromExt('mp3'), 'audio/mpeg'));
  check('m4a → audio/mp4', () => assert.equal(mimeFromExt('m4a'), 'audio/mp4'));
  check('audio/mpeg → mp3', () => assert.equal(extFromMime('audio/mpeg'), 'mp3'));
  check('png 仍为 image/png', () => assert.equal(mimeFromExt('png'), 'image/png'));
  check('未知扩展名回落 jpg', () => assert.equal(mimeFromExt('xyz'), 'image/jpeg'));
}

section('C. R-03 单水位在删前缀后不重放已消费消息');
{
  runtime.state = defaultState();
  const st = runtime.state, char = st.characters[0];
  Object.assign(st.settings, { baseUrl: 'https://stub.invalid/v1', apiKey: 'fake', model: 'fake' });
  st.messages = char.messages = Array.from({ length: 60 }, (_, i) => ({
    id: `m${i}`, role: i % 2 ? 'assistant' : 'user', text: `测试消息内容 ${i}`, createdAt: 1000 + i * 10
  }));
  let calls = 0, lastPayload;
  globalThis.fetch = async (_url, init) => {
    calls++; lastPayload = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ dailyAppend: ['已整理'], memoryPatch: '', diffHint: '' }) } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  };
  await curateCharacter(char.id, { force: true });
  check('统一水位记住最后消费的消息 ID', () => assert.equal(getLastCuratedMsgId(char), 'm59'));
  st.messages = char.messages = char.messages.slice(50);
  await curateCharacter(char.id, { force: true });
  check('删除历史前缀不重复请求', () => assert.equal(calls, 1));
  char.messages.push({ id: 'new', role: 'user', text: '新增内容哨兵', createdAt: Date.now() });
  await curateCharacter(char.id, { force: true });
  check('后续新增内容仍被整理', () => { assert.equal(calls, 2); assert.equal(getLastCuratedMsgId(char), 'new'); });
  check('再次整理不带旧窗口', () => {
    const user = JSON.parse(lastPayload.messages.at(-1).content);
    assert.deepEqual(user.messages.map(m => m.id), ['new']);
  });
}

section('D. R-09 坏存档归一化');
{
  check('characters:[null] 不再抛 TypeError 之外的静默失败', () => {
    assert.throws(() => normalizeState({ characters: [null] }), /损坏/);
  });
  check('characters:[null,有效] 只保留有效角色', () => {
    const st = normalizeState({ characters: [null, { id: 'ok', name: 'B' }] });
    assert.equal(st.characters.length, 1);
    assert.equal(st.characters[0].id, 'ok');
  });
  check('characters 为空数组时补一个默认角色', () => {
    const st = normalizeState({ characters: [] });
    assert.equal(st.characters.length, 1);
  });
  // 必须用原始版本/activeCharId 表明现代结构，不能依赖默认版本误判 legacy 输入。
  check('characters 是字符串（现代结构）时抛损坏错误', () => {
    for (const settings of [{ _v: 4 }, { _v: 15 }, { _v: 16 }]) {
      assert.throws(() => normalizeState({ settings, characters: 'x' }), /角色列表已损坏/);
    }
    assert.throws(() => normalizeState({ activeCharId: 'lost', characters: 'x' }), /角色列表已损坏/);
  });
  check('messages:null 不炸', () => {
    const st = normalizeState({ messages: null });
    assert.ok(Array.isArray(st.messages));
  });
}

section('E. R-13 亲密度小数');
{
  check('24.5 → 熟络', () => assert.equal(getIntimacyStage(24.5).name, '熟络'));
  check('74.5 → 亲近', () => assert.equal(getIntimacyStage(74.5).name, '亲近'));
  // 89.5 四舍五入是 90，落进「心照不宣」；这里与缺陷报告的期望（亲近）不同，
  // 因为报告同时要求 24.5→熟络（向上）与 89.5→亲近（向下），两者无法用同一条规则满足。
  // 采用一致的四舍五入后，89.5 更接近 90，判为心照不宣。关键修复是「不再回落默契」。
  check('89.5 → 心照不宣（取整后 90）', () => assert.equal(getIntimacyStage(89.5).name, '心照不宣'));
  check('89.4 → 亲近', () => assert.equal(getIntimacyStage(89.4).name, '亲近'));
  check('24 → 初遇', () => assert.equal(getIntimacyStage(24).name, '初遇'));
  check('25 → 熟络', () => assert.equal(getIntimacyStage(25).name, '熟络'));
  check('90 → 心照不宣', () => assert.equal(getIntimacyStage(90).name, '心照不宣'));
  check('越界 120 钳制到心照不宣', () => assert.equal(getIntimacyStage(120).name, '心照不宣'));
}

section('F. v1.7.1 辅助导入结构与优先级');
{
  const st = normalizeState({
    settings: { _v: 15 },
    characters: [{
      id: 'aux', name: '辅助结构', messages: [],
      memories: [{ id: 'numeric', key: 7, value: '数字键已归一化' }]
    }],
    activeCharId: 'aux',
    worldbook: [{ id: 'wb-string', name: '字符串触发词', keys: 'alpha,beta', content: '设定', scope: 'global', priority: 0 }]
  });
  check('旧数字 memory.key 在迁移边界保留为 Markdown', () => {
    assert.ok(st.characters[0].memoryMd.includes('7') && st.characters[0].memoryMd.includes('数字键已归一化'));
    assert.ok(!('memories' in st.characters[0]) && !('memories' in st));
  });
  runtime.state = st;
  check('迁移后采纳新文档提案，不复活旧 memories 数组', () => {
    const char = st.characters[0], before = char.memoryMd;
    char.memoryMdPending = { content: before + '\n新增：正常写入', diffHint: '新增', createdAt: Date.now() };
    assert.equal(acceptMemoryProposal(char.id), true);
    assert.equal(char.memoryMdPrev, before);
    assert.ok(char.memoryMd.includes('新增：正常写入') && !('memories' in char));
  });
  check('字符串 worldbook.keys 统一变数组', () => assert.deepEqual(st.worldbook[0].keys, ['alpha', 'beta']));
  check('世界书数字零键与零内容不会静默丢失', () => {
    const zero = normalizeState({ worldbook: [{ name: 0, keys: [0], content: 0 }] });
    assert.deepEqual(zero.worldbook[0].keys, ['0']);
    assert.equal(zero.worldbook[0].content, '0');
  });
  check('priority 0 不被回退成 10', () => {
    const entries = [
      { id: 'zero', name: '零', keys: [], constant: true, enabled: true, scope: 'global', content: '零', priority: 0 },
      { id: 'five', name: '五', keys: [], constant: true, enabled: true, scope: 'global', content: '五', priority: 5 }
    ];
    assert.deepEqual(matchWorldbookEntries(entries, 'aux', '', 2, 100).map(e => e.name), ['五', '零']);
  });
}

section('G. DOCX Worker ready 握手与启动兼容降级（全 mock）');
{
  const require = createRequire(import.meta.url);
  const fflateModule = { exports: {} };
  const fflateSource = readFileSync(new URL('../vendor/fflate.min.js', import.meta.url), 'utf8');
  runInThisContext(`(function(module, exports, require) {\n${fflateSource}\n})`, { filename: 'fflate.min.js' })(fflateModule, fflateModule.exports, require);
  window.fflate = fflateModule.exports;
  const { readLocalDocumentFile } = await import('../js/file-reader.js');
  const original = { Worker: globalThis.Worker, create: URL.createObjectURL, revoke: URL.revokeObjectURL,
    set: globalThis.setTimeout, clear: globalThis.clearTimeout, mammoth: window.mammoth };
  const zip = window.fflate.zipSync({ 'word/document.xml': new TextEncoder().encode('<document>bounded</document>') });
  const oversizedZip = window.fflate.zipSync(Object.fromEntries(Array.from({ length: 513 }, (_, i) => [`entry${i}`, new Uint8Array([1])])));
  const scenarios = ['no-worker', 'no-url', 'create-url-failure', 'worker-constructor-failure', 'import-failure',
    'missing-mammoth', 'startup-error-event', 'success', 'parse-failure', 'parse-error-event', 'parse-timeout', 'startup-timeout', 'zip-budget'];
  try {
    for (const mode of scenarios) {
      try {
        const bytes = mode === 'zip-budget' ? oversizedZip : zip;
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        let fallbackCalls = 0, imports = 0, parses = 0, constructions = 0, created = 0, revoked = 0, terminated = 0, transfers = 0;
        let sourceBlob, ready = false, timeout, worker;
        const timeoutHandle = {};
        const fallback = ['no-worker', 'no-url', 'create-url-failure', 'worker-constructor-failure', 'import-failure', 'missing-mammoth', 'startup-error-event'].includes(mode);
        window.mammoth = { extractRawText: async ({ arrayBuffer }) => {
          fallbackCalls++;
          assert.equal(arrayBuffer, buffer, '降级必须拿到原始缓冲区');
          assert.deepEqual(new Uint8Array(arrayBuffer), bytes, '启动失败不能先转让/损坏缓冲区');
          return { value: '兼容解析成功' };
        } };
        URL.createObjectURL = blob => {
          if (mode === 'create-url-failure') throw new Error('object URLs unsupported');
          created++; sourceBlob = blob; return 'blob:controlled-docx';
        };
        URL.revokeObjectURL = url => { assert.equal(url, 'blob:controlled-docx'); revoked++; };
        globalThis.setTimeout = (fn, ms, ...args) => {
          if (ms === 20000) { timeout = fn; return timeoutHandle; }
          return original.set(fn, ms, ...args);
        };
        globalThis.clearTimeout = handle => {
          if (handle === timeoutHandle) timeout = null;
          else original.clear(handle);
        };
        globalThis.Worker = class {
          constructor(url) {
            constructions++;
            assert.equal(url, 'blob:controlled-docx');
            if (mode === 'worker-constructor-failure') throw new Error('Worker unsupported');
            worker = this;
          }
          async boot() {
            if (mode === 'startup-timeout') return;
            if (mode === 'startup-error-event') {
              this.onerror({ message: 'worker script blocked', preventDefault() {} }); return;
            }
            const self = {};
            this.scope = self;
            const sandbox = {
              self,
              importScripts(url) {
                imports++;
                assert.match(url, /vendor\/mammoth\.browser\.min\.js$/);
                if (mode === 'import-failure') throw new Error('importScripts blocked');
                if (mode === 'missing-mammoth') return;
                self.mammoth = { extractRawText: async ({ arrayBuffer }) => {
                  parses++;
                  assert.deepEqual(new Uint8Array(arrayBuffer), bytes);
                  if (mode === 'parse-failure') throw new Error('invalid document XML');
                  if (mode === 'parse-timeout') return new Promise(() => {});
                  return { value: 'Worker 解析成功' };
                } };
              },
              postMessage: data => {
                if (data.ready) {
                  assert.equal(typeof self.onmessage, 'function', 'ready 必须晚于处理器安装');
                  assert.equal(imports, 1);
                  assert.equal(transfers, 0);
                  assert.equal(buffer.byteLength, bytes.byteLength);
                  ready = true;
                }
                this.onmessage({ data });
              }
            };
            // 执行生产生成的 Worker 脚本，仅 importScripts/Mammoth/通信由测试控制。
            runInNewContext(await sourceBlob.text(), sandbox, { timeout: 1000 });
          }
          postMessage(value, transfer) {
            assert.equal(ready, true, '禁止 ready 前转移');
            assert.equal(value, buffer); assert.deepEqual(transfer, [buffer]);
            transfers++;
            const received = structuredClone(value, { transfer });
            assert.equal(buffer.byteLength, 0, '成功 ready 后必须实际转移唯一缓冲区');
            if (mode === 'parse-error-event') this.onerror({ message: 'parser crashed', preventDefault() {} });
            else void this.scope.onmessage({ data: received });
          }
          terminate() { terminated++; }
        };
        if (mode === 'no-worker') globalThis.Worker = undefined;
        if (mode === 'no-url') URL.createObjectURL = undefined;
        const run = readLocalDocumentFile({ name: 'fixture.docx', size: bytes.byteLength, arrayBuffer: async () => buffer });
        const outcome = run.then(value => ({ value }), error => ({ error }));
        // file.arrayBuffer 是异步的；给生产代码安装完 Worker 监听器。
        await Promise.resolve();
        if (worker) await worker.boot();
        if (mode.endsWith('timeout')) { assert.equal(typeof timeout, 'function'); timeout(); }
        const { value, error } = await outcome;
        if (fallback || mode === 'success') {
          assert.equal(error, undefined);
          assert.equal(value.text, fallback ? '兼容解析成功' : 'Worker 解析成功');
        } else {
          assert.ok(error, mode);
          if (mode.endsWith('timeout')) assert.equal(error.name, 'TimeoutError');
          else assert.match(error.message, mode === 'zip-budget' ? /ZIP 安全校验未通过/ : /解析失败/);
        }
        assert.equal(fallbackCalls, fallback ? 1 : 0, '文档解析失败或超时不得主线程重试');
        assert.equal(transfers, ['success', 'parse-failure', 'parse-error-event', 'parse-timeout'].includes(mode) ? 1 : 0);
        assert.equal(terminated, worker ? 1 : 0);
        assert.equal(revoked, created);
        assert.ok(timeout == null, '必须清理截止定时器');
        if (mode === 'zip-budget') { assert.equal(constructions, 0); assert.equal(imports, 0); assert.equal(parses, 0); }
        passed++; console.log(`  PASS DOCX ${mode}`);
      } catch (err) {
        failed++; console.error(`  FAIL DOCX ${mode}: ${err.stack}`);
      }
    }
  } finally {
    if (original.Worker === undefined) delete globalThis.Worker;
    else globalThis.Worker = original.Worker;
    URL.createObjectURL = original.create; URL.revokeObjectURL = original.revoke;
    globalThis.setTimeout = original.set; globalThis.clearTimeout = original.clear;
    window.mammoth = original.mammoth;
  }
}

console.log(`\n========== test-fixes-142 结果：${passed} 通过 / ${failed} 失败 ==========`);
process.exit(failed ? 1 : 0);
