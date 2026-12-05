// v2 三明治上下文行为回归：文档静态冻结、日志不被旧硬预算挤掉、按需 skill。
// 保留历史文件名以避免 package 脚本冲突。
import assert from 'node:assert/strict';
const store = new Map();
globalThis.localStorage = {
  getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k), clear: () => store.clear(),
  key: i => [...store.keys()][i] ?? null, get length() { return store.size; }
};
globalThis.window = globalThis;
const fakeEl = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
  appendChild() {}, setAttribute() {}, addEventListener() {}, remove() {},
  querySelector: () => null, querySelectorAll: () => [] });
globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
  createElement: fakeEl, addEventListener() {}, body: fakeEl(), documentElement: fakeEl(), head: fakeEl() };
globalThis.CustomEvent = class { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } };
const { runtime, defaultState, cancelPendingSavesAndWait } = await import('../js/state.js');
const { buildDynamicContextNote, buildSystemPrompt, buildConversationHistory } = await import('../js/prompt.js');
const { todayKey } = await import('../js/utils.js');
function dayKey(offset) {
  const d = new Date(); d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function seed() {
  runtime.state = defaultState();
  runtime.libraryEpoch = (runtime.libraryEpoch || 0) + 1;
  runtime.windowAnchorByChar = new Map();
  const st = runtime.state, char = st.characters[0];
  char.soulMd = '## 我是谁\n静态人设哨兵\n## 说话示范\n你好，回来啦。';
  char.memoryMd = '长期记忆哨兵：咖啡不要糖。';
  char.memoryMdPending = null;
  char.dailyLogs = { [todayKey()]: `今日日志开头${'日志完整内容'.repeat(195)}今日日志结尾`,
    [dayKey(-1)]: `昨日早段不该注入${'昨'.repeat(350)}昨日尾部哨兵`,
    [dayKey(-2)]: '前日日志不该自动注入' };
  st.settings.userMd = '全局用户档案哨兵';
  st.settings.apiKey = 'fake-chat-key';
  st.settings.imgProvider = 'openai'; st.settings.imgBaseUrl = 'https://image.invalid/v1';
  st.settings.openaiImgApiKey = 'fake-key'; st.settings.openaiImgModel = 'qwen-image';
  st.settings.imgTrigger = 'asked'; st.settings.imgReuseChatKey = false;
  char.messages = [{ id: 'u', role: 'user', text: '你好', createdAt: Date.now() }];
  st.messages = char.messages;
  st.widgets = [{ id: 'w1', title: '喝水打卡', html: '<div>水杯</div>' }];
  st.widgetStates = {};
  st.worldbook = [];
  return { st, char };
}
let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failed++; console.error(`  ✗ ${name}\n    ${err.stack || err}`); }
}
console.log('\n== v2 文档与动态上下文 ==');
check('SOUL / USER / MEMORY 只在静态文件前缀，动态日志不污染前缀', () => {
  const { st, char } = seed();
  const prefix = buildSystemPrompt();
  for (const [name, body] of [['SOUL.md', char.soulMd], ['USER.md', st.settings.userMd], ['MEMORY.md', char.memoryMd]]) {
    assert.ok(prefix.includes(`<file name="${name}">`), name);
    assert.ok(prefix.includes(body), name + ' 正文完整');
  }
  assert.ok(!prefix.includes('今日日志开头'));
  const note = buildDynamicContextNote(false, null, false);
  assert.ok(!note.includes('长期记忆哨兵') && !note.includes('静态人设哨兵'));
  char.dailyLogs[todayKey()] += '\n追加日志'; st.affection = 90; st.mood = '开心';
  char.memoryMdPending = { content: '未采纳提案', diffHint: '新偏好', createdAt: Date.now() };
  buildDynamicContextNote(true, null, true);
  assert.equal(buildSystemPrompt(), prefix, '动态变化和未采纳提案不得改变 system 字节');
});
check('今日完整 1200 字合法日志不受旧 1100 上限裁剪，昨日仅尾部 300 字', () => {
  const { char } = seed();
  const note = buildDynamicContextNote(false, null, false);
  assert.ok(note.startsWith('[此刻]'));
  assert.ok(note.includes('[今日日志]'));
  assert.ok(note.includes(char.dailyLogs[todayKey()]));
  assert.ok(note.includes('昨日尾部哨兵'));
  assert.ok(!note.includes('昨日早段不该注入') && !note.includes('前日日志不该自动注入'));
  assert.ok(note.length > 1100, '日志不能为了沿用旧断言被整体吞掉');
  for (const old of ['节奏', '语感', '情绪', '状态', '记忆', '锚点', '校准']) assert.ok(!note.includes(`[${old}]`));
  assert.ok(!note.includes('[skill:'));
});
check('同时需要 widget/photo 时技能完整，不相互挤掉今日或昨日内容', () => {
  const { char } = seed();
  const note = buildDynamicContextNote(true, null, true);
  assert.ok(note.includes('[skill:widget]') && note.includes('[skill:photo]'));
  assert.ok(note.includes('<WIDGET') && note.includes('</WIDGET>') && note.includes('<IMAGE'));
  assert.ok(note.includes(char.dailyLogs[todayKey()]) && note.includes('昨日尾部哨兵'));
  assert.ok(!/<(?:IMAGE|WIDGET)\b[^>]*$/.test(note), '不允许截断工具标签');
});
check('看板与世界书只在相关意图下出现且完整保留命中资料', () => {
  const { st } = seed();
  st.worldbook = [{ id: 'wb', name: '松林咖啡', keys: ['松林'], content: '世界书哨兵：周三营业至十点。', scope: 'global', enabled: true }];
  assert.ok(!buildDynamicContextNote(false, null, false).includes('世界书哨兵'));
  st.messages[0].text = '松林的看板里都有什么';
  const note = buildDynamicContextNote(false, null, false);
  assert.ok(note.includes('[skill:worldbook]') && note.includes('世界书哨兵'));
  assert.ok(note.includes('[skill:board]') && note.includes('喝水打卡'));
});
check('遗忘标记过滤原始历史，不改写本地消息也不混入虚构示范', () => {
  const { st, char } = seed();
  st.messages = char.messages = [
    { id: 'old', role: 'user', text: '遗忘秘密哨兵', forgotten: true, createdAt: Date.now() - 2000 },
    { id: 'keep', role: 'assistant', text: '保留真实回复', createdAt: Date.now() - 1000 },
    { id: 'now', role: 'user', text: '当前用户消息', createdAt: Date.now() }
  ];
  const before = JSON.stringify(st.messages);
  const history = buildConversationHistory().msgs;
  assert.ok(!JSON.stringify(history).includes('遗忘秘密哨兵'));
  assert.ok(JSON.stringify(history).includes('保留真实回复'));
  assert.ok(!JSON.stringify(history).includes('你好，回来啦'));
  assert.equal(JSON.stringify(st.messages), before);
});
await cancelPendingSavesAndWait();
console.log(`\n========== test-context-budget：${passed} 通过 / ${failed} 失败 ==========`);
process.exitCode = failed ? 1 : 0;
