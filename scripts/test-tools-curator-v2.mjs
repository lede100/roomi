// Run directly with Node; browser/storage/network shims, real production modules.
import assert from 'node:assert/strict';

const storage = new Map();
globalThis.localStorage = {
  getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)),
  removeItem: k => storage.delete(k), clear: () => storage.clear(), key: i => [...storage.keys()][i] ?? null,
  get length() { return storage.size; }
};
globalThis.window = globalThis;
const element = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
  appendChild() {}, setAttribute() {}, addEventListener() {}, remove() {}, querySelector: () => null, querySelectorAll: () => [] });
globalThis.document = { visibilityState: 'visible', getElementById: () => null, querySelector: () => null,
  querySelectorAll: () => [], createElement: element, addEventListener() {}, removeEventListener() {},
  body: element(), head: element(), documentElement: element() };
globalThis.CustomEvent = class { constructor(type, options = {}) { this.type = type; this.detail = options.detail; } };
globalThis.requestIdleCallback = () => 1;
globalThis.cancelIdleCallback = () => {};
globalThis.fetch = async () => { throw new Error('测试未配置网络响应'); };

const { runtime, defaultState, getMsgArrayRev, bumpMsgArrayRev } = await import('../js/state.js');
const tools = await import('../js/tools.js');
const prompt = await import('../js/prompt.js');
const curator = await import('../js/curator.js');
const llm = await import('../js/llm.js');
const { publishMomentForChar, commentOnMoment } = await import('../js/moments.js');
const { buildMemoirHtml } = await import('../js/memoir-export.js');
const { IMAGE_PROMPT_PLACEHOLDER } = await import('../js/image-gen.js');
const key = (offset = 0) => { const d = new Date(); d.setDate(d.getDate() + offset); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const message = (i, extra = {}) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', text: `本轮事实${i}`, createdAt: Date.now() - 60000 + i, ...extra });
function seed(count = 20) {
  clearTimeout(runtime.saveTimer);
  runtime.state = defaultState();
  const state = runtime.state;
  const char = { id: 'c1', name: '小满', chatMode: 'wechat', soulMd: '  灵魂原文\r\n第二行\n', soulUpdatedAt: 1,
    memoryMd: '喜欢桂花茶', memoryMdPrev: '', memoryMdPending: null, memoryUpdatedAt: 1,
    dailyLogs: {}, lastCuratedMsgId: '', lastCuratedAt: 0, activeBranchId: 'main',
    messages: Array.from({ length: count }, (_, i) => message(i)), widgets: [], widgetStates: {} };
  char.branches = [{ id: 'main', messages: char.messages }];
  state.characters = [char]; state.activeCharId = char.id; state.messages = char.messages;
  Object.assign(state.settings, { name: char.name, userMd: '用户档案\n', contextMode: 'long', maxContextChars: 100000,
    maxContextMsgs: 200, chatMode: 'wechat', baseUrl: 'https://test.invalid/v1', model: 'chat-test', apiKey: 'test-key',
    utilityBaseUrl: '', utilityModel: '', utilityApiKey: '', stream: false, nativeStream: true,
    thinkingMode: 'off', imgProvider: 'openai', imgModel: 'image-test', imgTrigger: 'manual', imgPromptLang: 'zh',
    curatorAutoMerge: false });
  state.widgets = []; state.widgetStates = {}; state.worldbook = []; state.affection = 24;
  Object.assign(runtime, { activeAbortController: null, replyAbortRequested: false, isBusy: false,
    isDeliveringBubbles: false, libraryMutationBusy: false, windowAnchorByChar: new Map(), injectedBoardSnapshots: new Map(),
    pendingBoardInjection: null, lastInjectedBoardSnapshot: '' });
  window.Capacitor = { isNativePlatform: () => false };
  return char;
}
const reply = content => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { headers: { 'content-type': 'application/json' } });
const proposal = (extra = {}) => JSON.stringify({ dailyAppend: ['今天约好了周末看展'], memoryPatch: '喜欢桂花茶\n喜欢看展', diffHint: '新增看展偏好', ...extra });
const sse = chunks => {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({ start(controller) {
    for (const content of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`));
    controller.enqueue(encoder.encode('data: [DONE]\n\n')); controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
};
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) { process.exitCode = 1; console.error(`FAIL ${name}\n${error.stack}`); }
}

await test('四标签返回形状、ACT react/mood/board 与数值边界', () => {
  seed();
  const parsed = tools.parseAssistantOutput('小满：你好|||我在<ACT op="react" emoji="爱心" /><ACT op="mood" delta="+0.6" mood="开心" /><ACT op="board" action="todo_add" text="看展" /><ACT op="board" action="widget_patch" title="计数" key="count" delta="+1" /><LOOKUP q="旧事" type="chat" />');
  assert.deepEqual(Object.keys(parsed), ['bubbles', 'newWidgets', 'newImages', 'boardOps', 'reaction']);
  assert.deepEqual(parsed.bubbles, ['你好', '我在']); assert.equal(parsed.reaction, '爱心');
  assert.equal(runtime.state.affection, 25); assert.equal(runtime.state.mood, '开心');
  assert.equal(parsed.boardOps[0].op, 'todo_add'); assert.equal(parsed.boardOps[1].key, 'count');
  tools.parseAssistantOutput('<ACT op="mood" delta="1000" />'); assert.equal(runtime.state.affection, 100);
  tools.parseAssistantOutput('<ACT op="mood" delta="-1000" />'); assert.equal(runtime.state.affection, 0);
  tools.parseAssistantOutput('<ACT op="mood" delta="Infinity" />'); assert.equal(runtime.state.affection, 0);
});

const hostileWidget = `<WIDGET title="真实卡片" height="240"><script>const demo='</WIDGET><ACT op="forget" q="桂花" />';const lookup='<LOOKUP q="隐私" type="chat" />';</script><style>.x::after{content:'</WIDGET><ACT op="mood" delta="99" />'}</style><!-- </WIDGET><ACT op="react" emoji="坏" /> --><div data-demo='</WIDGET><ACT op="mood" delta="99" />'>真实内容</div></WIDGET>`;
await test('WIDGET HTML/script/style/属性/注释隔离与 Unicode 索引', () => {
  const char = seed();
  const parsed = tools.parseAssistantOutput(`İ前文${hostileWidget}后文<ACT op="mood" delta="+1" />`);
  assert.equal(parsed.newWidgets.length, 1); assert.ok(parsed.newWidgets[0].html.includes("const demo='</WIDGET>"));
  assert.equal(runtime.state.affection, 25); assert.equal(char.memoryMd, '喜欢桂花茶');
  assert.equal(parsed.reaction, ''); assert.equal(tools.extractLookupRequest(hostileWidget), null);
  assert.deepEqual(parsed.bubbles, ['İ前文后文']);
  assert.equal(tools.stripToolTags(`前文${hostileWidget}后文`), '前文后文');
});

await test('嵌套WIDGET与HTML raw-text自闭合写法仍隔离', () => {
  seed();
  for (const inner of [
    '<script/>const x=\'</WIDGET><ACT op="mood" delta="99" />\';</script>',
    '<textarea></WIDGET><ACT op="mood" delta="99" /></textarea>',
    '<WIDGET><div>内部</div></WIDGET><ACT op="mood" delta="99" />'
  ]) {
    const source = `<WIDGET title="卡片"><div>${inner}</div></WIDGET><ACT op="mood" delta="1" />`;
    const before = runtime.state.affection;
    assert.equal(tools.parseAssistantOutput(source).newWidgets.length, 1);
    assert.equal(runtime.state.affection, before + 1);
    assert.equal(tools.stripToolTags(source), '');
  }
  assert.equal(tools.extractLookupRequest('<IMAGE prompt=\'<LOOKUP q="内嵌" type="chat" />\' />'), null);
});

await test('流式每个字符前缀纯投影，不泄漏半标签或执行副作用', () => {
  const char = seed();
  for (const source of [hostileWidget, '<ACT op="forget" q="桂花" />', '<LOOKUP q="隐私" type="log" />', '<IMAGE prompt="真实画面 > 蓝天" />', '<think>隐藏思考<ACT op="mood" delta="99" /></think>']) {
    for (let i = 1; i <= source.length; i++) assert.equal(tools.stripToolTags(`前文${source.slice(0, i)}`), '前文', `prefix ${i}: ${source.slice(0, i)}`);
  }
  assert.equal(char.memoryMd, '喜欢桂花茶'); assert.equal(runtime.state.affection, 24);
});

await test('普通小于号与残缺控制前缀：最终保留、stream 暂藏且不吞后续控制', () => {
  seed();
  for (const source of ['x<a', 'x<b', 'x<ac', 'x<', 'x＜a']) {
    assert.deepEqual(tools.parseAssistantOutput(source).bubbles, [source]);
    assert.equal(tools.removeLookupTags(source), source);
    assert.equal(tools.stripToolTags(source), 'x');
  }
  for (const prose of ['x<y 很好 ', "x<y it's fine ", 'x<y value=plain\'text ', 'x＜y 很好 ']) {
    const source = `${prose}<ACT op="mood" delta="1" /><LOOKUP q="后段" type="chat" />结尾`;
    const before = runtime.state.affection;
    assert.deepEqual(tools.extractLookupRequest(source), { q: '后段', type: 'chat' });
    assert.deepEqual(tools.parseAssistantOutput(source).bubbles, [`${prose}结尾`]);
    assert.equal(runtime.state.affection, before + 1);
    assert.equal(tools.stripToolTags(source), `${prose}结尾`);
  }
});

await test('未知 HTML 完整/残缺 quoted 属性原子隔离，合法后缀仍执行', () => {
  seed();
  for (const tag of ['div', 'a', 'h1', 'custom-card', 'svg:g']) {
    for (const quote of ['"', "'"]) {
      const innerQuote = quote === '"' ? "'" : '"';
      const fake = `<ACT op=${innerQuote}mood${innerQuote} delta=${innerQuote}99${innerQuote} /><LOOKUP q=${innerQuote}伪请求${innerQuote} />`;
      const head = `<${tag} disabled data-demo = ${quote}${quote === '"' ? "it's" : 'plain "text"'} > ${fake}`;
      const complete = `${head}${quote}>内容</${tag}>`;
      const before = runtime.state.affection;
      for (const literal of [head, complete]) {
        assert.equal(tools.extractLookupRequest(literal), null);
        assert.equal(tools.parseAssistantOutput(literal).reaction, '');
        assert.equal(runtime.state.affection, before);
        assert.equal(tools.removeLookupTags(literal), literal);
        assert.equal(tools.stripToolTags(literal), literal);
      }
      const suffix = '<ACT op="mood" delta="1" /><LOOKUP q="真请求" />';
      assert.deepEqual(tools.extractLookupRequest(complete + suffix), { q: '真请求', type: 'chat' });
      tools.parseAssistantOutput(complete + suffix);
      assert.equal(runtime.state.affection, before + 1);
      assert.equal(tools.stripToolTags(complete + suffix), complete);
      // 每个流式前缀都不得执行嵌套控制；尤其未闭合属性不能释放伪 LOOKUP。
      for (let n = 1; n <= head.length; n++) {
        assert.equal(tools.extractLookupRequest(head.slice(0, n)), null);
        tools.stripToolTags(head.slice(0, n));
      }
      assert.equal(runtime.state.affection, before + 1);
    }
  }
});

await test('未知标签的未加引号属性也不能释放嵌套控制', () => {
  seed();
  for (const value of ['<ACT op="mood" delta="99" />', 'prefix<ACT op="mood" delta="99" />', '<LOOKUP q="伪请求" />']) {
    const literal = `<custom-card data-demo=${value}`;
    const before = runtime.state.affection;
    assert.equal(tools.extractLookupRequest(literal), null);
    assert.deepEqual(tools.parseAssistantOutput(literal).bubbles, [literal]);
    assert.equal(runtime.state.affection, before);
    assert.equal(tools.stripToolTags(literal), literal);
    tools.parseAssistantOutput(`${literal}<ACT op="mood" delta="1" />`);
    assert.equal(runtime.state.affection, before + 1);
  }
});

await test('不完整 WIDGET fail-closed，旧标签不再执行', () => {
  const char = seed();
  for (const source of ['<WIDGET title="没结束<ACT op=\'forget\' q=\'桂花\' />', '<WIDGET><script>未结束</WIDGET><ACT op="mood" delta="99" />', '<WIDGET><div title="</WIDGET><ACT op=\'mood\' delta=\'99\' />']) {
    const out = tools.parseAssistantOutput(source); assert.equal(out.newWidgets.length, 0);
    assert.ok(!out.bubbles.join('').includes('<')); assert.equal(runtime.state.affection, 24);
  }
  const old = tools.parseAssistantOutput('正文<AFFECTION delta="99" /><MEMORY key="秘密" value="值" /><STATE key="位置" value="家" /><BOARD op="todo_add" text="错" />[REACT:错][SEARCH_HISTORY:错][TRACK:错|24][CLOSE_TRACK:错]');
  assert.deepEqual(old.bubbles, ['正文']); assert.deepEqual(old.boardOps, []); assert.equal(old.reaction, '');
  assert.equal(char.memoryMd, '喜欢桂花茶'); assert.equal(runtime.state.affection, 24);
});

await test('IMAGE Delta、回显防护、全角/标签体/混合顺序保持', () => {
  seed(0);
  runtime.state.messages.push(message(1, { image: 'data:image/png;base64,AA==', imgPrompt: '原人物穿蓝衣', imgSubject: 'self' }), message(2, { text: '把上一张背景换成星空' }));
  const out = tools.parseAssistantOutput('<IMAGE mode="edit" ref="last" change="背景换成星空" keep="人物五官" subject="self" />');
  assert.equal(out.newImages.length, 1); assert.equal(out.newImages[0].ref, 'last'); assert.equal(out.newImages[0].isDeltaPrompt, true);
  assert.match(out.newImages[0].prompt, /星空/);
  assert.equal(tools.parseAssistantOutput(`<IMAGE prompt="${IMAGE_PROMPT_PLACEHOLDER}" />`).newImages.length, 0);
  assert.equal(tools.parseAssistantOutput('<WIDGET title="名称" replace="改旧填原名">完整HTML</WIDGET>').newWidgets.length, 0);
  runtime.state.messages.push(message(4, { text: '重新拍一张新的照片' }));
  const fresh = tools.parseAssistantOutput('<IMAGE mode="edit" ref="last" prompt="海边 > 日落" />＜IMAGE prompt="林间小屋" /＞<IMAGE>城市夜景</IMAGE>');
  assert.equal(fresh.newImages.length, 3); assert.equal(fresh.newImages[0].ref, '');
  assert.deepEqual(fresh.newImages.map(i => i.prompt), ['海边 > 日落', '林间小屋', '城市夜景']);
});

await test('LOOKUP chat/log 作用域、未遗忘消息与30天窗口', () => {
  const char = seed(0);
  char.messages.push(message(1, { text: '茶会真实记录' }), message(2, { text: '茶会已遗忘', forgotten: true }), message(3, { text: '茶会错误', isError: true }));
  char.dailyLogs = { [key()]: '茶会今日日志', [key(-29)]: '茶会边界', [key(-30)]: '茶会过期', [key(1)]: '茶会未来' };
  assert.equal(tools.extractLookupRequest('<LOOKUP q="茶会" type="wrong" />'), null);
  assert.deepEqual(tools.extractLookupRequest('<LOOKUP q="茶会 >" type="log" />'), { q: '茶会 >', type: 'log' });
  assert.equal(tools.lookupLocalContent({ q: '茶会', type: 'chat' }).length, 1);
  assert.equal(tools.lookupLocalContent({ q: '茶会', type: 'log' }).length, 2);
  assert.deepEqual(tools.lookupLocalContent({ q: '茶会', type: 'chat' }, '不存在'), []);
});

await test('P0-1 动态发布/评论优先 SOUL 并兼容 persona，近期聊天排除 forgotten', async () => {
  for (const soulMd of ['SOUL哨兵' + '灵'.repeat(400) + '截断哨兵', '']) {
    const char = seed(0), requests = [];
    Object.assign(char, { soulMd, persona: '旧persona哨兵' });
    char.messages.push(message(1, { text: '保留的近期聊天' }), message(2, { text: '遗忘聊天哨兵', forgotten: true }));
    globalThis.fetch = async (_url, opts) => { requests.push(JSON.parse(opts.body)); return reply('今天散步看到了晚霞'); };
    const published = await publishMomentForChar(char.id, { force: true });
    assert.equal(published.ok, true);
    const commented = await commentOnMoment(published.item.id, '晚霞真好看');
    assert.equal(commented.replied, true);
    assert.equal(requests.length, 2);
    const persona = soulMd || char.persona;
    assert.ok(requests[0].messages.at(-1).content.includes(persona.slice(0, 400)));
    assert.ok(requests[1].messages[0].content.includes(persona.slice(0, 350)));
    assert.ok(requests[0].messages.at(-1).content.includes('保留的近期聊天'));
    assert.ok(!JSON.stringify(requests).includes('遗忘聊天哨兵'));
    assert.ok(!JSON.stringify(requests).includes('截断哨兵'));
    if (soulMd) assert.ok(!JSON.stringify(requests).includes(char.persona));
  }
});

await test('P0-1 回忆录 SOUL 优先、HTML 转义及旧 persona 回退', async () => {
  const card = { name: '回忆录角色', soulMd: '<SOUL哨兵>\n第二行', persona: '旧persona哨兵', messages: [] };
  const html = await buildMemoirHtml(card);
  assert.ok(html.includes('&lt;SOUL哨兵&gt;<br/>第二行'));
  assert.ok(!html.includes(card.persona));
  for (const soulMd of ['', undefined]) {
    const legacy = await buildMemoirHtml({ ...card, soulMd });
    assert.ok(legacy.includes(card.persona));
    assert.ok(!legacy.includes('SOUL哨兵'));
  }
});

await test('P2-3 forget 全分支闭环、撤销快照过滤与安全撤销、revision/epoch/锚点/保存', async () => {
  const char = seed(0);
  char.memoryMd = '桂花秘密\n保留咖啡'; char.memoryMdPrev = '以前的桂花秘密\n撤销保留乌龙';
  char.memoryMdPending = { content: '桂花秘密提案', createdAt: 1, diffHint: '' };
  char.messages.push(message(1, { text: '桂花秘密' }), message(2, { text: '咖啡保留' }));
  const alternate = [message(3, { text: '另一个分支桂花秘密' })];
  char.branches.push({ id: 'alternate', messages: alternate });
  char.dailyLogs = { [key()]: '桂花秘密\n留下咖啡', [key(-1)]: '昨天桂花秘密', [key(-31)]: '过期桂花秘密' };
  const other = { id: 'c2', memoryMd: '桂花秘密仍属于另一角色', messages: [message(9, { text: '桂花秘密' })] };
  runtime.state.characters.push(other);
  runtime.windowAnchorByChar.set('c1@long@main', 3); runtime.windowAnchorByChar.set('c1@short@alternate', 4); runtime.windowAnchorByChar.set('c2@long@main', 5);
  const epoch = runtime.memoryResetEpoch || 0, rev = getMsgArrayRev(char.messages), altRev = getMsgArrayRev(alternate);
  prompt.buildSystemPrompt();
  assert.equal(tools.forgetByKeyword('桂花'), true);
  assert.equal(char.memoryMd, '保留咖啡'); assert.equal(char.memoryMdPrev, '撤销保留乌龙'); assert.equal(char.memoryMdPending, null);
  assert.ok(char.messages[0].forgotten && alternate[0].forgotten); assert.ok(!char.messages[1].forgotten);
  assert.equal(other.messages[0].forgotten, undefined); assert.ok(other.memoryMd.includes('桂花'));
  assert.equal(getMsgArrayRev(char.messages), rev + 1); assert.equal(getMsgArrayRev(alternate), altRev + 1);
  assert.equal(runtime.memoryResetEpoch, epoch + 1); assert.deepEqual([...runtime.windowAnchorByChar.keys()], ['c2@long@main']);
  assert.ok(runtime.saveTimer); assert.ok(!JSON.stringify(char.dailyLogs).includes('桂花'));
  assert.equal(curator.acceptMemoryProposal(), false);
  runtime.state.settings.curatorAutoMerge = true;
  assert.equal(curator.mergePendingMemoryOnStartup(), 0);
  assert.ok(!char.memoryMd.includes('桂花')); assert.ok(!prompt.buildSystemPrompt().includes('桂花'));
  assert.ok(!JSON.stringify(prompt.buildConversationHistory().msgs).includes('桂花'));
  assert.equal(tools.lookupLocalContent({ q: '桂花', type: 'chat' }).length, 0);
  let request;
  globalThis.fetch = async (_url, opts) => { request = JSON.parse(opts.body); return reply(proposal({ memoryPatch: '', dailyAppend: [] })); };
  await curator.curateCharacter(char.id, { force: true });
  assert.ok(!JSON.stringify(request).includes('桂花'));
  assert.equal(curator.undoMemoryMerge(), true);
  assert.equal(char.memoryMd, '撤销保留乌龙');
  assert.equal(char.memoryMdPrev, '保留咖啡');
  assert.ok(!prompt.buildSystemPrompt().includes('桂花'));
  assert.equal(curator.undoMemoryMerge(), true);
  assert.equal(char.memoryMd, '保留咖啡');
  assert.ok(!char.memoryMdPrev.includes('桂花'), '反复撤销也不能恢复已忘条目');
  assert.equal(char.messages[0].forgotten, true);
  const confirmation = tools.parseAssistantOutput('我不会再提桂花了。<ACT op="forget" q="桂花" />');
  assert.deepEqual(confirmation.forgottenQueries, ['桂花']);
  assert.ok(!prompt.buildSystemPrompt().includes('桂花'));
});

await test('遗忘照片不经动态photo skill或Delta参考重新注入', () => {
  seed(0);
  runtime.state.messages.push(message(1, { image: 'data:image/png;base64,AA==', imgPrompt: '秘密照片哨兵', forgotten: true }), message(2, { text: '修改上一张图' }));
  assert.equal(prompt.getPromptImageInfo(), null);
  assert.ok(!prompt.buildDynamicContextNote(false, null, true).includes('秘密照片哨兵'));
  const out = tools.parseAssistantOutput('<IMAGE mode="edit" ref="last" change="背景换成星空" keep="脸型" />');
  assert.equal(out.newImages.length, 0);
  runtime.state.messages.splice(1, 0, message(3, { image: 'data:image/png;base64,BB==', imgPrompt: '最新安全修改', imgIsEdit: true }));
  assert.ok(!prompt.getPromptImageInfo().summary.includes('秘密照片哨兵'));
});

await test('静态逐字节缓存隔离，动态今昨日志/skill无1100硬裁', () => {
  const char = seed();
  const frozen = prompt.buildSystemPrompt();
  assert.ok(frozen.includes(`<file name="SOUL.md">${char.soulMd}</file>`));
  assert.ok(frozen.includes('<file name="USER.md">用户档案\n</file>'));
  char.dailyLogs = { [key()]: '今日日志'.repeat(300), [key(-1)]: '昨日'.repeat(250) };
  char.memoryMdPending = { content: '不会注入静态的提案', createdAt: Date.now() };
  runtime.state.affection = 99; runtime.state.mood = '开心';
  const dyn = prompt.buildDynamicContextNote(true, [{ role: 'user', content: '小组件、拍照，星城' }], true);
  assert.equal(prompt.buildSystemPrompt(), frozen); assert.ok(dyn.includes('[此刻]')); assert.ok(dyn.includes('[今日日志]'));
  assert.ok(dyn.includes(char.dailyLogs[key()])); assert.ok(dyn.includes(`昨日末尾：\n${char.dailyLogs[key(-1)].slice(-300)}`));
  assert.ok(dyn.includes('[skill:widget]') && dyn.includes('[skill:photo]')); assert.ok(dyn.length > 1100);
  assert.ok(!/\[节奏\]|\[语感\]|\[情绪\]/.test(dyn));
  runtime.state.worldbook.push({ keys: ['星城'], scope: 'c1', name: '城市', content: '世界书哨兵' });
  assert.ok(prompt.buildDynamicContextNote(false, [{ role: 'user', content: '星城' }]).includes('[skill:worldbook]'));
  assert.ok(!prompt.buildDynamicContextNote(false, [{ role: 'user', content: '普通闲聊' }]).includes('[skill:worldbook]'));
  char.soulMd += '编辑后'; assert.notEqual(prompt.buildSystemPrompt(), frozen);
  runtime.windowAnchorByChar.set('c1@long@main', 1); prompt.resetPromptCache('c1'); assert.equal(runtime.windowAnchorByChar.size, 0);
});

await test('角色静态缓存与看板事务按角色/分支/换库隔离', () => {
  const first = seed();
  const prefix = prompt.buildSystemPrompt();
  const second = { ...first, id: 'c2', soulMd: '另一个角色', messages: [], branches: [] };
  runtime.state.characters.push(second); runtime.state.activeCharId = 'c2';
  assert.ok(prompt.buildSystemPrompt().includes('另一个角色'));
  runtime.state.activeCharId = 'c1'; assert.equal(prompt.buildSystemPrompt(), prefix);
  runtime.state.widgets = [{ id: 'w', title: '喝水', html: '<div>喝水</div>' }];
  runtime.state.widgetStates = { w: { count: 3 } };
  const quiet = prompt.buildDynamicContextNote(false, [{ role: 'user', content: '好久不见' }]);
  assert.ok(!quiet.includes('[skill:board]')); assert.equal(runtime.pendingBoardInjection, null);
  prompt.buildDynamicContextNote(true); const pending = runtime.pendingBoardInjection;
  assert.ok(pending); assert.equal(runtime.injectedBoardSnapshots.has(pending.key), false);
  assert.equal(prompt.commitCompiledBoardContext(), true); assert.equal(runtime.injectedBoardSnapshots.get(pending.key), pending.snapshot);
  prompt.buildDynamicContextNote(true); first.activeBranchId = 'alternate';
  assert.equal(prompt.commitCompiledBoardContext(), false);
  prompt.buildDynamicContextNote(true); runtime.libraryEpoch = (runtime.libraryEpoch || 0) + 1;
  assert.equal(prompt.commitCompiledBoardContext(), false);
});

await test('history forgotten过滤、阶梯18%锚点、附件与图片保留', () => {
  const char = seed(60);
  for (const m of char.messages) m.text = '真实历史'.repeat(20);
  char.messages[58].forgotten = true; char.messages[58].text = '遗忘哨兵';
  Object.assign(runtime.state.settings, { maxContextMsgs: 30, maxContextChars: 100000 });
  const first = prompt.buildConversationHistory();
  const anchor = runtime.windowAnchorByChar.get('c1@long@main'); assert.ok(anchor > 30);
  const second = prompt.buildConversationHistory(); assert.equal(second.windowStartIndex, first.windowStartIndex);
  char.messages.push(message(60, { text: '附件问题', image: 'data:image/png;base64,AA==', fileAttachment: { name: 'a.txt', text: '附件哨兵', charCount: 4 } }));
  const latest = prompt.buildConversationHistory(); const serialized = JSON.stringify(latest.msgs);
  assert.ok(!serialized.includes('遗忘哨兵')); assert.ok(serialized.includes('附件哨兵')); assert.ok(serialized.includes('image_url'));
});

await test('P1-1 游标 helper 分支隔离、旧字段回退与显式空值', () => {
  const char = seed(0), main = char.branches[0];
  char.lastCuratedMsgId = 'legacy';
  char.branches.push({ id: 'alternate', messages: [], lastCuratedMsgId: 'other' });
  assert.equal(curator.getLastCuratedMsgId(char), 'legacy', '仅缺少分支字段时兼容顶层游标');
  curator.setLastCuratedMsgId(char, 'main-only');
  assert.equal(main.lastCuratedMsgId, 'main-only');
  assert.equal(char.lastCuratedMsgId, 'legacy');
  assert.equal(char.branches[1].lastCuratedMsgId, 'other');
  curator.setLastCuratedMsgId(char, '');
  assert.equal(main.lastCuratedMsgId, '');
  assert.equal(curator.getLastCuratedMsgId(char), '', '空字符串不回退到旧顶层游标');
  char.activeBranchId = 'alternate';
  assert.equal(curator.getLastCuratedMsgId(char), 'other');
  for (const legacy of [{ lastCuratedMsgId: 'old' }, { branches: [], lastCuratedMsgId: 'old' }]) {
    assert.equal(curator.getLastCuratedMsgId(legacy), 'old');
    curator.setLastCuratedMsgId(legacy, 'new');
    assert.equal(legacy.lastCuratedMsgId, 'new');
    curator.setLastCuratedMsgId(legacy, '');
    assert.equal(curator.getLastCuratedMsgId(legacy), '');
  }
});

await test('P1-1 实际整理按分支读写游标，切回不重跑且空游标不被顶层跳过', async () => {
  const char = seed(20), main = char.branches[0], batches = [];
  char.lastCuratedMsgId = 'm19';
  main.lastCuratedMsgId = 'm3';
  const alternate = { id: 'alternate', lastCuratedMsgId: 'm8', messages: char.messages.map(m => ({ ...m, text: '另一分支' + m.text })) };
  char.branches.push(alternate);
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    batches.push(JSON.parse(body.messages.at(-1).content).messages.map(m => m.id));
    return reply(proposal({ memoryPatch: '', dailyAppend: [] }));
  };
  const select = branch => { char.activeBranchId = branch.id; runtime.state.messages = char.messages = branch.messages; };
  assert.equal((await curator.curateCharacter(char.id, { force: true })).lastCuratedMsgId, 'm19');
  assert.deepEqual(batches[0], main.messages.slice(4).map(m => m.id));
  assert.equal(main.lastCuratedMsgId, 'm19');
  assert.equal(alternate.lastCuratedMsgId, 'm8');
  select(alternate);
  assert.ok(await curator.curateCharacter(char.id, { force: true }));
  assert.deepEqual(batches[1], alternate.messages.slice(9).map(m => m.id));
  assert.equal(alternate.lastCuratedMsgId, 'm19');
  select(main);
  assert.equal(await curator.curateCharacter(char.id, { force: true }), null);
  assert.equal(batches.length, 2);
  select(alternate); curator.setLastCuratedMsgId(char, '');
  assert.ok(await curator.curateCharacter(char.id, { force: true }));
  assert.deepEqual(batches[2], alternate.messages.map(m => m.id));
  assert.equal(main.lastCuratedMsgId, 'm19');
  assert.equal(char.lastCuratedMsgId, 'm19', '分支整理不覆写顶层旧字段');
});

await test('curator 副模型、16条门槛、pending隔离、采纳与撤销', async () => {
  const char = seed(15); let calls = 0, request;
  runtime.state.settings.utilityModel = 'utility-test';
  globalThis.fetch = async (_url, opts) => { calls++; request = JSON.parse(opts.body); return reply(proposal()); };
  assert.equal(await curator.curateCharacter(), null); assert.equal(calls, 0);
  char.messages.push(message(15));
  const before = prompt.buildSystemPrompt();
  const result = await curator.curateCharacter();
  assert.ok(result); assert.equal(calls, 1); assert.equal(request.model, 'utility-test');
  assert.equal(curator.getLastCuratedMsgId(char), 'm15'); assert.equal(char.lastCuratedMsgId, ''); assert.equal(char.memoryMd, '喜欢桂花茶');
  assert.ok(char.dailyLogs[key()].includes('看展')); assert.ok(char.memoryMdPending.content.includes('看展'));
  assert.equal(prompt.buildSystemPrompt(), before);
  const old = char.memoryMd; assert.equal(curator.acceptMemoryProposal(), true); assert.equal(char.memoryMdPrev, old);
  assert.ok(char.memoryMd.includes('看展')); assert.equal(char.memoryMdPending, null); assert.ok(char.memoryUpdatedAt > 1);
  assert.notEqual(prompt.buildSystemPrompt(), before); assert.equal(curator.undoMemoryMerge(), true); assert.equal(char.memoryMd, old);
  assert.equal(await curator.curateCharacter(), null); assert.equal(calls, 1);
});

await test('curator 非遗忘/非错误计数，force与失败水位、日志上限', async () => {
  const char = seed(20);
  for (const m of char.messages.slice(0, 6)) m.forgotten = true;
  char.messages[6].isError = true; char.messages[7].isDemo = true;
  let calls = 0, body;
  globalThis.fetch = async (_url, opts) => { calls++; body = opts.body; return reply('not-json'); };
  assert.equal(await curator.curateCharacter(), null); assert.equal(calls, 0);
  assert.equal(await curator.curateCharacter('c1', { force: true }), null); assert.equal(curator.getLastCuratedMsgId(char), '');
  assert.ok(!body.includes('本轮事实0"')); assert.ok(!body.includes('本轮事实6"'));
  char.dailyLogs = { [key()]: '旧'.repeat(1100), [key(-29)]: '保留', [key(-30)]: '删除' };
  globalThis.fetch = async () => reply(proposal({ dailyAppend: ['新'.repeat(1300)], memoryPatch: '记'.repeat(2600) }));
  assert.ok(await curator.curateCharacter('c1', { force: true }));
  assert.equal(char.dailyLogs[key()].length, 1200); assert.equal(char.dailyLogs[key(-30)], undefined);
  assert.equal(char.dailyLogs[key(-29)], '保留'); assert.equal(char.memoryMdPending.content.length, 2400);
});

await test('curator 独立 dailyAppend 允许缺省/null diffHint，保存并推进游标', async () => {
  for (const diffHint of [undefined, null, '']) {
    const char = seed();
    globalThis.fetch = async () => reply(proposal({ memoryPatch: ' \n\t ', dailyAppend: ['  仅今日日志  '], diffHint }));
    const result = await curator.curateCharacter();
    assert.ok(result);
    assert.equal(result.diffHint, '');
    assert.deepEqual(result.dailyAppend, ['仅今日日志']);
    assert.equal(char.dailyLogs[key()], '仅今日日志');
    assert.equal(char.memoryMdPending, null);
    assert.equal(char.memoryMd, '喜欢桂花茶');
    assert.equal(curator.getLastCuratedMsgId(char), 'm19');
    assert.ok(char.lastCuratedAt && runtime.saveTimer);
  }
  for (const memoryPatch of ['', '新增长期记忆']) {
    for (const diffHint of [undefined, null, 42, {}, []]) {
      if (!memoryPatch && diffHint == null) continue;
      const char = seed();
      globalThis.fetch = async () => reply(proposal({ memoryPatch, diffHint }));
      assert.equal(await curator.curateCharacter(), null);
      assert.deepEqual(char.dailyLogs, {});
      assert.equal(curator.getLastCuratedMsgId(char), '');
      assert.equal(char.memoryMdPending, null);
      assert.equal(char.lastCuratedAt, 0);
    }
  }
});

await test('autoMerge仅显式冷启动，默认提案制且幂等', async () => {
  const char = seed(); runtime.state.settings.curatorAutoMerge = true;
  globalThis.fetch = async () => reply(proposal());
  await curator.curateCharacter(); assert.equal(char.memoryMd, '喜欢桂花茶'); assert.ok(char.memoryMdPending);
  runtime.state.settings.curatorAutoMerge = false; assert.equal(curator.mergePendingMemoryOnStartup(), 0);
  runtime.state.settings.curatorAutoMerge = true; assert.equal(curator.mergePendingMemoryOnStartup(), 1);
  assert.equal(curator.mergePendingMemoryOnStartup(), 0); assert.ok(char.memoryMd.includes('看展'));
});

for (const [name, mutate] of Object.entries({
  libraryEpoch: () => { runtime.libraryEpoch = (runtime.libraryEpoch || 0) + 1; },
  memoryResetEpoch: () => { runtime.memoryResetEpoch = (runtime.memoryResetEpoch || 0) + 1; },
  msgArrayRev: char => bumpMsgArrayRev(char.messages),
  characterIdentity: char => { runtime.state.characters[0] = { ...char }; },
  messageArray: char => { char.messages = [...char.messages]; runtime.state.messages = char.messages; },
  branch: char => { char.activeBranchId = 'alternate'; },
  branchArray: char => { char.branches[0].messages = [...char.messages]; },
  inPlaceEdit: char => { char.messages[0].text = '编辑'; },
  appendDuringFlight: char => char.messages.push(message(100)),
  forgottenDuringFlight: char => tools.forgetByKeyword('事实0', char.id),
  workspaceEdit: char => { char.memoryMd = '用户新写的记忆'; },
  logEdit: char => { char.dailyLogs[key()] = '用户日志'; },
  cursorEdit: char => { curator.setLastCuratedMsgId(char, 'm3'); }
})) {
  await test(`curator竞态丢弃：${name}`, async () => {
    const char = seed(); let release;
    globalThis.fetch = () => new Promise(resolve => { release = resolve; });
    const pending = curator.curateCharacter('c1', { force: true });
    assert.equal(typeof release, 'function'); mutate(char); release(reply(proposal()));
    assert.equal(await pending, null);
    assert.equal(curator.getLastCuratedMsgId(char), name === 'cursorEdit' ? 'm3' : '');
    assert.equal(char.branches[0].lastCuratedMsgId || '', name === 'cursorEdit' ? 'm3' : '');
    assert.equal(char.lastCuratedMsgId, ''); assert.equal(char.lastCuratedAt, 0);
    assert.equal(char.memoryMdPending, null);
  });
}

await test('scheduleCuration 去抖、静默30秒与活跃聊天抑制', async () => {
  const char = seed(); let calls = 0;
  globalThis.fetch = async () => { calls++; return reply(proposal()); };
  const first = curator.scheduleCuration(0); const second = curator.scheduleCuration(0); assert.notEqual(first, second);
  await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(calls, 1);
  curator.setLastCuratedMsgId(char, ''); char.messages.at(-1).createdAt = Date.now();
  curator.scheduleCuration(0); await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(calls, 1);
  runtime.memoryResetEpoch = (runtime.memoryResetEpoch || 0) + 1;
  clearTimeout(curator.scheduleCuration(60000));
});

await test('LOOKUP 两段chat/log回读、首段清空、禁止第二次LOOKUP', async () => {
  for (const type of ['chat', 'log']) {
    const char = seed(0);
    char.messages.push(message(0, { text: '茶会未忘记的真实往事' }), message(1, { text: '茶会遗忘哨兵', forgotten: true }), message(2, { text: '茶会是什么时候？' }));
    char.dailyLogs[key()] = '茶会今日日志真实记录';
    runtime.state.settings.stream = true;
    const requests = [], progress = [];
    globalThis.fetch = async (_url, opts) => {
      requests.push(JSON.parse(opts.body));
      return requests.length === 1 ? sse(['查一下', `<LOOKUP q="茶会" type="${type}" />`])
        : sse(['想起来了', '<LOOKUP q="再查" type="chat" />', '<ACT op="mood" delta="1" />']);
    };
    const out = await llm.callLiveLLMWithRetry('', text => progress.push(text));
    assert.equal(requests.length, 2); assert.ok(progress.includes('')); assert.ok(!out.includes('LOOKUP'));
    assert.ok(out.includes('ACT')); assert.equal(runtime.state.affection, 24, '流式投影不能执行ACT');
    const context = JSON.stringify(requests[1]); assert.ok(context.includes('本地回读结果')); assert.ok(context.includes('禁止再次输出'));
    assert.ok(context.includes(type === 'chat' ? '未忘记的真实往事' : '今日日志真实记录'));
    assert.ok(!context.includes('遗忘哨兵'));
    // 流回调传原文供 UI 检测工具状态；展示层再做纯投影，不能执行 ACT。
    assert.ok(progress.some(t => t.includes('<ACT')));
    assert.ok(!progress.some(t => /<LOOKUP|<ACT/.test(tools.stripToolTags(t))));
    assert.equal(requests[0].messages[0].content, requests[1].messages[0].content);
  }
});

await test('安卓第二段首包失败fallback保留第7参数opts', async () => {
  seed(0); runtime.state.messages.push(message(0, { text: '之前的茶会记录' }));
  runtime.state.settings.stream = true; window.Capacitor.isNativePlatform = () => true;
  const requests = []; let cancelled = 0;
  globalThis.fetch = async (_url, opts) => {
    requests.push(JSON.parse(opts.body));
    if (requests.length === 1) return reply('<LOOKUP q="茶会" type="chat" />');
    if (requests.length === 2) return { ok: true, headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: { getReader: () => ({ read: async () => { throw new TypeError('native first packet failed'); }, cancel: async () => { cancelled++; } }) } };
    return reply('记起那次茶会了');
  };
  assert.equal(await llm.callLiveLLMWithRetry('', () => {}), '记起那次茶会了');
  assert.equal(requests.length, 3); assert.equal(requests[2].stream, false); assert.ok(cancelled > 0);
  assert.deepEqual(requests[2].messages, requests[1].messages);
  assert.ok(JSON.stringify(requests[2]).includes('本地回读结果'));
});

await test('SSE 首包/空闲/总时限超时只 abort 响应自身并保持 TimeoutError', async () => {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout, realNow = Date.now;
  for (const mode of ['first', 'idle', 'total-wait', 'total-expired']) {
    seed(); runtime.state.settings.stream = true;
    const timers = new Map(), replacement = new AbortController();
    const started = realNow(); let elapsed = 0;
    let responseSignal, originalController, rejectRead, reads = 0, cancelled = 0, cleaned = 0, aborted = 0;
    const reader = {
      read() {
        if (reads++ === 0 && mode !== 'first') return Promise.resolve({ done: false,
          value: new TextEncoder().encode('data: {"choices":[{"delta":{"content":"已收到"}}]}\n\n') });
        return new Promise((_, reject) => { rejectRead = reject; });
      },
      cancel() { cancelled++; return Promise.resolve(); }
    };
    const response = { ok: true, headers: new Headers({ 'content-type': 'text/event-stream' }), body: {
      getReader() {
        originalController = runtime.activeAbortController;
        runtime.activeAbortController = replacement;
        const cleanup = response.__cleanupAbort;
        response.__cleanupAbort = () => { cleaned++; cleanup(); };
        return reader;
      }
    } };
    globalThis.fetch = async (_url, opts) => {
      responseSignal = opts.signal;
      responseSignal.addEventListener('abort', () => {
        aborted++;
        rejectRead?.(Object.assign(new Error('controlled stream abort'), { name: 'AbortError' }));
      });
      return response;
    };
    try {
      Date.now = () => started + elapsed;
      globalThis.setTimeout = (fn, ms, ...args) => {
        if ([140000, 75000, 10].includes(ms)) {
          const handle = {}; timers.set(handle, { fn, ms }); return handle;
        }
        return realSet(fn, ms, ...args);
      };
      globalThis.clearTimeout = handle => { if (!timers.delete(handle)) realClear(handle); };
      const run = llm.callLiveLLM('', () => {
        if (mode === 'total-wait') elapsed = 239990;
        if (mode === 'total-expired') elapsed = 240001;
      });
      const outcome = run.then(value => ({ value }), error => ({ error }));
      if (mode !== 'total-expired') {
        const waitMs = mode === 'first' ? 140000 : mode === 'idle' ? 75000 : 10;
        for (let n = 0; n < 30 && ![...timers.values()].some(t => t.ms === waitMs); n++) {
          await new Promise(resolve => setImmediate(resolve));
        }
        const timer = [...timers.values()].find(t => t.ms === waitMs);
        assert.ok(timer, `missing controlled timeout: ${mode}`);
        assert.equal(responseSignal.aborted, false);
        timer.fn();
      }
      const { error } = await outcome;
      assert.equal(error?.name, 'TimeoutError', mode);
      assert.equal(error?.isTimeout, true, mode);
      assert.equal(responseSignal.aborted, true);
      assert.equal(aborted, 1);
      assert.equal(originalController.signal.aborted, false);
      assert.equal(replacement.signal.aborted, false, '不能中止后来替换的全局控制器');
      assert.ok(cancelled >= 1); assert.equal(cleaned, 1); assert.equal(timers.size, 0);
    } finally {
      globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; Date.now = realNow;
    }
  }
});

await test('离线提示指向右上角设置和右侧 TA的家，不再描述旧入口', async () => {
  const realSet = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => realSet(fn, ms === 500 ? 0 : ms, ...args);
  try {
    const photo = await llm.callDemoEngine('拍照', false);
    const chat = await llm.callDemoEngine('你好', false);
    for (const text of [photo, chat]) {
      assert.match(text, /右上角「设置」.*填写.*Key/);
      assert.doesNotMatch(text, /蓝色横条|第一步|下方快捷标签/);
    }
    assert.match(chat, /右侧「TA的家」的组件入口/);
  } finally { globalThis.setTimeout = realSet; }
});

await test('SSE预算、DONE与主动取消仍生效', async () => {
  const data = value => `data: ${JSON.stringify({ choices: [{ delta: { content: value } }] })}`;
  assert.equal(llm.extractSseLines([data('甲'), 'data: [DONE]', data('乙')]), '甲');
  assert.throws(() => llm.extractSseLines([data('x'.repeat(512 * 1024 + 1))]), /安全长度/);
  seed(); runtime.replyAbortRequested = true; let called = false;
  globalThis.fetch = async () => { called = true; return reply('不应请求'); };
  await assert.rejects(llm.callLiveLLM('', () => {}), { name: 'AbortError' }); assert.equal(called, false);
});

clearTimeout(runtime.saveTimer);
console.log(`\n${passed} behavior tests passed${process.exitCode ? ' (failures above)' : ''}.`);
