// 原事件卡/双游标已退役；保留入口，改测 curator 单水位与生命周期竞态。
// 真实调用生产模块，网络只返回受控 JSON；缺模块/缺实现必须失败。
import assert from 'node:assert/strict';
const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k), clear: () => store.clear(), key: i => [...store.keys()][i] ?? null,
  get length() { return store.size; } };
globalThis.window = globalThis;
const fakeEl = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
  appendChild() {}, setAttribute() {}, addEventListener() {}, remove() {}, querySelectorAll: () => [], querySelector: () => null });
globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
  createElement: fakeEl, addEventListener() {}, body: fakeEl(), documentElement: fakeEl() };
globalThis.CustomEvent = class { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } };
const { runtime, defaultState, bumpMsgArrayRev, cancelPendingSavesAndWait } = await import('../js/state.js');
const { curateCharacter, acceptMemoryProposal, undoMemoryMerge, mergePendingMemoryOnStartup } = await import('../js/curator.js');
const { todayKey } = await import('../js/utils.js');
const { forgetByKeyword } = await import('../js/tools.js');
let calls = [];
const proposal = { dailyAppend: ['一起聊了咖啡'], memoryPatch: '偏好手冲咖啡，不加糖。', diffHint: '更新咖啡偏好' };
function response(value = proposal) { return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }),
  { status: 200, headers: { 'content-type': 'application/json' } }); }
function seed(n = 20) {
  runtime.state = defaultState(); runtime.libraryEpoch = (runtime.libraryEpoch || 0) + 1;
  const st = runtime.state, char = st.characters[0];
  Object.assign(st.settings, { baseUrl: 'https://curator.invalid/v1', apiKey: 'fake-key', model: 'fake-model',
    utilityBaseUrl: '', utilityApiKey: '', utilityModel: '', curatorAutoMerge: false });
  Object.assign(char, { memoryMd: '原有长期记忆', memoryMdPrev: '', memoryMdPending: null,
    dailyLogs: {}, lastCuratedMsgId: '', lastCuratedAt: 0, activeBranchId: 'main', branches: [] });
  st.messages = char.messages = Array.from({ length: n }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user',
    text: `第${i}条咖啡对话`, createdAt: Date.now() - 100000 + i * 1000 }));
  calls = [];
  globalThis.fetch = async (_url, init) => { calls.push(JSON.parse(init.body)); return response(); };
  return { st, char };
}
let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failed++; console.error(`  ✗ ${name}\n    ${err.stack || err}`); }
}
console.log('\n== 单水位、过滤与提案 ==');
await check('单次整理追加日志、只写提案、推进至实际消息 ID；不重复消费', async () => {
  const { char } = seed();
  await curateCharacter(char.id, { force: true });
  assert.equal(calls.length, 1);
  assert.ok(char.dailyLogs[todayKey()].includes('一起聊了咖啡'));
  assert.equal(char.memoryMd, '原有长期记忆');
  assert.equal(char.memoryMdPending.content, proposal.memoryPatch);
  assert.equal(char.lastCuratedMsgId, 'm19');
  assert.ok(char.lastCuratedAt > 0);
  await curateCharacter(char.id);
  assert.equal(calls.length, 1);
});
await check('事件/错误/遗忘前缀不使管线卡死，也不会被发给模型', async () => {
  const { st, char } = seed(40);
  for (let i = 0; i < 20; i++) Object.assign(st.messages[i], i % 3 === 0 ? { role: 'event', text: '事件哨兵' }
    : i % 3 === 1 ? { forgotten: true, text: '遗忘哨兵' } : { isError: true, text: '错误哨兵' });
  await curateCharacter(char.id);
  assert.equal(calls.length, 1, '后面有 20 条可用消息，应触发整理');
  const sent = JSON.stringify(calls[0].messages);
  assert.ok(!/事件哨兵|遗忘哨兵|错误哨兵/.test(sent));
  assert.ok(sent.includes('第39条咖啡对话'));
  assert.equal(char.lastCuratedMsgId, 'm39');
});
await check('不足 16 条可用消息不自动请求；force 可手动整理', async () => {
  const { char } = seed(15);
  await curateCharacter(char.id); assert.equal(calls.length, 0); assert.equal(char.lastCuratedMsgId, '');
  await curateCharacter(char.id, { force: true }); assert.equal(calls.length, 1);
  assert.equal(char.lastCuratedMsgId, 'm14');
});
await check('水位消息删除后从存活时间线重新建水位，不遗漏新增或反复空转', async () => {
  const { st, char } = seed(20);
  await curateCharacter(char.id, { force: true });
  const next = Array.from({ length: 16 }, (_, i) => ({ id: `next${i}`, role: 'user', text: `新增哨兵${i}`, createdAt: Date.now() + i + 1 }));
  st.messages = char.messages = [...char.messages.slice(10, 19), ...next];
  const started = Date.now();
  await curateCharacter(char.id, { force: true });
  assert.equal(calls.length, 2);
  // v2 只用 ID 水位；lastCuratedAt 是整理时间，不再假设它是消息时间游标。
  const batch = JSON.parse(calls[1].messages.at(-1).content).messages;
  assert.deepEqual(batch.map(m => m.id), st.messages.map(m => m.id));
  assert.ok(batch.some(m => m.text === '新增哨兵15'));
  assert.equal(char.lastCuratedMsgId, 'next15');
  assert.ok(char.lastCuratedAt >= started && char.lastCuratedAt <= Date.now());
  await curateCharacter(char.id, { force: true });
  assert.equal(calls.length, 2, '重建后的 ID 水位必须阻止重复消费');
});
await check('采纳与撤销保存快照；autoMerge 只在冷启动合并', async () => {
  const { st, char } = seed(); st.settings.curatorAutoMerge = true;
  await curateCharacter(char.id, { force: true });
  assert.equal(char.memoryMd, '原有长期记忆', '即使开启自动合并，会话中也不能覆写');
  acceptMemoryProposal(char.id);
  assert.equal(char.memoryMd, proposal.memoryPatch); assert.equal(char.memoryMdPrev, '原有长期记忆');
  assert.equal(char.memoryMdPending, null);
  undoMemoryMerge(char.id); assert.equal(char.memoryMd, '原有长期记忆');
  char.memoryMdPending = { content: '冷启动提案', diffHint: '', createdAt: Date.now() };
  st.settings.curatorAutoMerge = false; mergePendingMemoryOnStartup();
  assert.equal(char.memoryMd, '原有长期记忆'); assert.ok(char.memoryMdPending);
  st.settings.curatorAutoMerge = true; mergePendingMemoryOnStartup();
  assert.equal(char.memoryMd, '冷启动提案'); assert.equal(char.memoryMdPrev, '原有长期记忆'); assert.equal(char.memoryMdPending, null);
});
await check('无效输出不得推进水位、清空记忆或生成提案', async () => {
  for (const payload of [{}, { dailyAppend: 'wrong type', memoryPatch: '', diffHint: '' }]) {
    const { char } = seed(); globalThis.fetch = async () => response(payload);
    await curateCharacter(char.id, { force: true });
    assert.equal(char.lastCuratedMsgId, ''); assert.equal(char.memoryMd, '原有长期记忆');
    assert.equal(char.memoryMdPending, null); assert.deepEqual(char.dailyLogs, {});
  }
});
await check('合法无新事实结果消费水位，但不生成空提案或覆盖记忆', async () => {
  const { char } = seed();
  globalThis.fetch = async () => response({ dailyAppend: [], memoryPatch: '', diffHint: '' });
  await curateCharacter(char.id, { force: true });
  assert.equal(char.lastCuratedMsgId, 'm19'); assert.equal(char.memoryMd, '原有长期记忆');
  assert.equal(char.memoryMdPending, null); assert.deepEqual(char.dailyLogs, {});
});
console.log('\n== library / memoryReset / 真实遗忘操作与消息 revision ==');
for (const [label, mutate] of [
  ['libraryEpoch', () => { runtime.libraryEpoch++; }],
  ['memoryResetEpoch', () => { runtime.memoryResetEpoch = (runtime.memoryResetEpoch || 0) + 1; }],
  ['forgetByKeyword', ({ char }) => {
    assert.equal(forgetByKeyword('咖啡', char.id), true);
    assert.ok(char.messages.every(m => m.forgotten === true));
  }],
  ['msgArrayRev 原地编辑', ({ char }) => { char.messages[1].text = '已编辑'; bumpMsgArrayRev(char.messages); }],
  ['消息数组替换', ({ st, char }) => { st.messages = char.messages = char.messages.slice(); }],
  ['切换分支', ({ char }) => { char.activeBranchId = 'branch-other'; }],
  ['删除角色', ({ st }) => { st.characters = []; }]
]) await check(`在途 ${label} 变化丢弃旧结果，不推进水位`, async () => {
  const ctx = seed(); let release, entered;
  const requestEntered = new Promise(resolve => { entered = resolve; });
  globalThis.fetch = async (_url, init) => { calls.push(JSON.parse(init.body)); entered(); return new Promise(resolve => { release = resolve; }); };
  const pending = curateCharacter(ctx.char.id, { force: true });
  let timer;
  try {
    await Promise.race([requestEntered, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('整理器未发起预期请求')), 1500); })]);
    mutate(ctx); release(response()); await pending;
    assert.equal(calls.length, 1);
    assert.equal(ctx.char.memoryMd, '原有长期记忆'); assert.equal(ctx.char.memoryMdPending, null);
    assert.deepEqual(ctx.char.dailyLogs, {}); assert.equal(ctx.char.lastCuratedMsgId, ''); assert.equal(ctx.char.lastCuratedAt, 0);
  } finally { clearTimeout(timer); if (release) release(response()); await pending; }
});
await cancelPendingSavesAndWait();
console.log(`\n========== test-episodes (curator v2)：${passed} 通过 / ${failed} 失败 ==========`);
process.exitCode = failed ? 1 : 0;
