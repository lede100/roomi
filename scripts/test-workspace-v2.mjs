#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';

const require = createRequire(import.meta.url);
const appPkg = require('../package.json');
const fflateModule = { exports: {} };
const fflateSource = readFileSync(new URL('../vendor/fflate.min.js', import.meta.url), 'utf8');
// UMD 测试依赖保留 CommonJS 语义，不受项目 ESM 声明影响。
runInThisContext(`(function(module, exports, require) {\n${fflateSource}\n})`, { filename: 'fflate.min.js' })(fflateModule, fflateModule.exports, require);
const fflate = fflateModule.exports;
const media = new Map([
  ['portrait.png', Buffer.from('portrait-bytes')],
  ['branch.mp3', Buffer.from('branch-audio-bytes')],
  ['moment.jpg', Buffer.from('moment-photo-bytes')]
]);
// 使用原 media-store 严格读取路径，只 shim 平台 API，不替换待测函数。
globalThis.window = {
  fflate,
  Capacitor: {
    isNativePlatform: () => true,
    Plugins: { Filesystem: {
      writeFile: async () => {},
      readFile: async ({ path }) => {
        const bytes = media.get(path.replace(/^roomi_media\//, ''));
        if (!bytes) throw new Error('ENOENT');
        return { data: bytes.toString('base64') };
      }
    } }
  }
};
globalThis.document = { getElementById: () => null, visibilityState: 'visible' };
const localData = new Map();
globalThis.localStorage = {
  getItem: key => localData.get(key) ?? null,
  setItem: (key, value) => localData.set(key, String(value)),
  removeItem: key => localData.delete(key)
};
if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });

const workspace = await import('../js/workspace.js');
const state = await import('../js/state.js');
const backup = await import('../js/backup.js');
const { CHAR_TEMPLATES } = await import('../js/presets.js');
const { buildDefaultSoulMd, buildDefaultUserMd, migrateCharacterToV16, pruneDailyLogs, formatShortDate } = workspace;
const { normalizeState, defaultState, makeCharacterCard, flushActiveCharToList, loadCharacterIntoRuntime, setActiveMessages, runtime } = state;
const now = Date.now();
const realNow = Date.now;
Date.now = () => now;
const DAY = 86400000;
const keyAt = ts => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const today = keyAt(now);
const retired = /^(?:voiceSamples|moodCarry|memories|sceneStates|trackedItems|memorySummary|manualMemorySummary|coreMemory|episodes|summarizedCount|lastExtractedAt)$|^(?:lastFactsMsg|lastExtractedMsg)/;
const assertRetired = obj => assert.deepEqual(Object.keys(obj).filter(key => retired.test(key)), []);
const freeze = obj => {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const value of Object.values(obj)) freeze(value);
  }
  return obj;
};
let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

function legacyFields() {
  return {
    coreMemory: '职业：设计师\n喜欢雨天',
    memories: [
      { key: '职业', value: '设计师' },
      { key: '爱好', value: '喜欢雨天' },
      { key: '职业', value: '设计师' },
      { key: '饮食', value: '不吃香菜', type: 'preference' },
      { key: '出差', value: '正在杭州', type: 'temp', lastMentionedAt: now - DAY },
      { key: '失效一', value: '过期七天', type: 'temp', updatedAt: now - 8 * DAY },
      { key: '失效二', value: '显式过期', type: 'temp', expiresAt: now - 1 },
      { key: '刷新', value: '最近又提到了', type: 'temp', updatedAt: now - 20 * DAY, lastMentionedAt: now }
    ],
    manualMemorySummary: '职业：设计师\n约好周末看电影',
    memorySummary: '自动摘要不应覆盖手写摘要',
    episodes: [
      { id: 'e1', topic: '散步', summary: '一起沿河散步', createdAt: now - DAY },
      { id: 'e2', summary: '太久以前的事件', createdAt: now - 31 * DAY }
    ],
    sceneStates: [
      { key: '近况', value: '刚到家', updatedAt: now - 1000 },
      { key: '旧情境', value: '不该保留', updatedAt: now - 2 * DAY }
    ],
    trackedItems: [
      { id: 't1', text: '明早带伞', createdAt: now, expiresAt: now + DAY, status: 'active' },
      { id: 't2', text: '过期记挂', createdAt: now - 2 * DAY, expiresAt: now - 1 },
      { id: 't3', text: '已经关闭', createdAt: now, status: 'closed' }
    ],
    voiceSamples: [{ text: '旧语感', source: 'fav' }], moodCarry: { mood: '旧情绪' },
    summarizedCount: 12, lastFactsMsgIndex: 10, lastFactsMsgId: 'm1', lastFactsMsgAt: now,
    lastExtractedMsgIndex: 11, lastExtractedMsgId: 'm1', lastExtractedAt: now,
    lastFactsMsgCustom: '旧游标扩展', lastExtractedMsgCustom: '旧游标扩展'
  };
}

try {
  await test('标准四节模板、用户档案及四套预设', () => {
    const md = buildDefaultSoulMd({ name: '小林', age: '24岁', gender: '男', persona: '旧人设', anchors: '不爱套话', appearance: '黑发', sampleDialogue: '说话例子' });
    assert.deepEqual(md.match(/^## .+$/gm), ['## 我是谁', '## 语言指纹与边界', '## 外貌参考', '## 说话示范']);
    for (const part of ['小林', '24岁', '旧人设', '不爱套话', '黑发', '说话例子', '自然聊天', '不复读']) assert.ok(md.includes(part));
    assert.ok(!md.includes('岁岁'));
    assert.ok(buildDefaultUserMd({ userName: '小雨', userGender: '女', userBio: '喜欢摄影' }).includes('喜欢摄影'));
    for (const template of Object.values(CHAR_TEMPLATES)) {
      assert.equal(template.soulMd.match(/^## /gm).length, 4);
      assert.ok(template.soulMd.includes(template.name));
    }
    assert.equal(state.STATE_VERSION, 16);
    assert.equal(backup.APP_VERSION, appPkg.version);
    assert.equal(backup.BACKUP_FORMAT_VERSION, 4);
    for (const oldExport of ['normalizeTrackedItems', 'retainFavoriteVoiceSamples', 'setActiveMemories', 'setActiveSceneStates']) assert.ok(!(oldExport in state));
  });

  await test('纯函数迁移：去重、temp 过期、近日日志、输入不变与幂等', () => {
    const raw = freeze({ id: 'c1', name: '原角色', ...legacyFields() });
    const migrated = migrateCharacterToV16(raw, {}, now);
    assert.equal(migrated.memoryMd.split('职业：设计师').length - 1, 1);
    assert.equal(migrated.memoryMd.split('喜欢雨天').length - 1, 1);
    for (const part of ['不吃香菜', '正在杭州', '最近又提到了', '约好周末看电影']) assert.ok(migrated.memoryMd.includes(part));
    assert.doesNotMatch(migrated.memoryMd, /过期七天|显式过期|自动摘要/);
    assert.match(migrated.dailyLogs[today], /刚到家/);
    assert.match(migrated.dailyLogs[today], /明早带伞/);
    assert.match(migrated.dailyLogs[keyAt(now - DAY)], /一起沿河散步/);
    assert.doesNotMatch(JSON.stringify(migrated.dailyLogs), /不该保留|过期记挂|已经关闭|太久以前/);
    assertRetired(migrated);
    assert.deepEqual(migrateCharacterToV16(migrated, {}, now + 1000), migrated);
    assert.ok(raw.memories.length > 0);
    const capped = migrateCharacterToV16({ coreMemory: '记'.repeat(3000), episodes: [{ summary: '日'.repeat(1600), createdAt: now }] }, {}, now);
    assert.equal(capped.memoryMd.length, 2400);
    assert.equal(capped.dailyLogs[today].length, 1200);
    assert.equal(migrateCharacterToV16({ memorySummary: '旧自动摘要' }, {}, now).memoryMd, '旧自动摘要');
  });

  await test('日志按本地日历保留 30 天并拒绝非法/未来/路径日期', () => {
    const ref = new Date(2026, 11, 5, 12).getTime();
    const logs = freeze({
      '2026-12-05': '新'.repeat(1400), '2026-11-06': '边界保留', '2026-11-05': '边界删除',
      '2026-12-06': '未来', '2026-11-31': '假日期', '../escape': '路径', '2026-12-04': 123
    });
    assert.deepEqual(pruneDailyLogs(logs, 30, ref), { '2026-12-05': '新'.repeat(1200), '2026-11-06': '边界保留' });
    assert.deepEqual(pruneDailyLogs(logs, 1, ref), { '2026-12-05': '新'.repeat(1200) });
    assert.deepEqual(pruneDailyLogs(logs, 0, ref), {});
    assert.equal(formatShortDate(ref), '2026/12/5');
    assert.equal(formatShortDate('invalid'), '');
  });

  await test('v15 多角色迁移：消息/分支/媒体/世界书保留且 forgotten 规整', () => {
    const message = { id: 'm1', role: 'user', text: '原始聊天', image: 'media:portrait.png', forgotten: true, createdAt: now };
    const raw = freeze({
      settings: { _v: 15, userName: '小雨', userBio: '喜欢摄影', imgMsTriggerWord: ' trigger ', imgMsBaseArch: ' SD_XL ' },
      activeCharId: 'c1', ...legacyFields(),
      characters: [
        { id: 'c1', name: '甲', persona: '角色人设', anchors: '习惯停顿', appearance: '黑发', sampleDialogue: '角色对白', imageBaseArch: ' FLUX_1 ', ...legacyFields(),
          messages: [message, { id: 'pending-old', text: '保留过期占位的原消息', imgPending: true, createdAt: now - DAY }],
          branches: [{ id: 'main', messages: [message] }, { id: 'alt', label: '支线', messages: [{ id: 'alt1', text: '分支消息', voiceUrl: 'media:branch.mp3', forgotten: true }, { id: 'alt2', text: '未打标', forgotten: 'false' }] }],
          activeBranchId: 'main', favorites: [{ text: '原始收藏' }], avatarImage: 'media:portrait.png',
          widgets: [{ id: 'w1', title: '组件', html: '<div>保留</div>' }], widgetStates: { w1: { value: 7 } }
        },
        { id: 'c2', name: '乙', soulMd: '自写 SOUL', memoryMd: '自写 MEMORY', ...legacyFields(), messages: [] }
      ],
      worldbook: [{ id: 'wb', name: '地点', keys: ['海边'], content: '世界书原内容', scope: 'c1', createdAt: now }],
      moments: [{ id: 'mo', charId: 'c1', image: 'media:moment.jpg', text: '原动态' }],
      groups: [{ id: 'g1', memberIds: ['c1', 'c2'], messages: [{ id: 'g-msg', text: '群聊' }] }],
      pendingImageTasks: [{ placeholderId: 'p', taskId: 'task', createdAt: now, triggerWord: 'persist' }]
    });
    const next = normalizeState(raw);
    assert.equal(next.settings._v, 16);
    assert.equal(next.settings.curatorAutoMerge, false);
    assert.match(next.settings.userMd, /小雨/);
    assert.match(next.settings.userMd, /喜欢摄影/);
    assert.equal(next.settings.imgMsTriggerWord, 'trigger');
    assert.equal(next.settings.imgMsBaseArch, 'SD_XL');
    assert.equal(next.characters[0].imageBaseArch, 'FLUX_1');
    assert.equal(next.characters[1].soulMd, '自写 SOUL');
    assert.equal(next.characters[1].memoryMd, '自写 MEMORY');
    const char = next.characters[0];
    for (const part of ['角色人设', '习惯停顿', '黑发', '角色对白']) assert.ok(char.soulMd.includes(part));
    assert.equal(char.messages.length, 2);
    assert.equal(char.messages[0].image, message.image);
    assert.equal(char.messages[0].forgotten, true);
    assert.equal(char.messages[1].forgotten, false);
    assert.equal(char.branches[0].messages, char.messages);
    assert.equal(char.branches[1].messages[0].forgotten, true);
    assert.equal(char.branches[1].messages[1].forgotten, false);
    assert.equal(char.branches[1].messages[0].voiceUrl, 'media:branch.mp3');
    assert.equal(next.messages, char.messages);
    assert.equal(char.widgetStates.w1.value, 7);
    assert.equal(next.worldbook[0].content, '世界书原内容');
    assert.deepEqual(next.moments, raw.moments);
    assert.deepEqual(next.groups, [{ ...raw.groups[0], messages: [{ ...raw.groups[0].messages[0], forgotten: false }] }]);
    assert.equal(next.pendingImageTasks[0].triggerWord, 'persist');
    for (const obj of [next, next.settings, ...next.characters]) assertRetired(obj);
    assert.deepEqual(normalizeState(next), next);
  });

  await test('无版本/v3 单角色迁移发生在默认值合并与字段清理之前', () => {
    for (const version of [undefined, 3]) {
      const raw = freeze({
        settings: { ...(version === undefined ? {} : { _v: version }), name: '旧伙伴', age: '28岁', gender: '女', persona: '我的旧人设', anchors: '旧习惯', sampleDialogue: '旧对白', appearance: '旧外貌', userName: '旧用户' },
        ...legacyFields(), messages: [{ id: 'old', text: '最早的聊天', image: 'media:portrait.png' }],
        branches: [{ id: 'old-branch', messages: [{ id: 'old', text: '最早的聊天', image: 'media:portrait.png' }] }],
        activeBranchId: 'old-branch', refImage: 'media:portrait.png', affection: 89,
        worldbook: [{ id: 'old-wb', content: '早期世界书', keys: ['海'], createdAt: now }]
      });
      const next = normalizeState(raw);
      const char = next.characters[0];
      assert.equal(char.name, '旧伙伴');
      for (const part of ['我的旧人设', '旧习惯', '旧对白', '旧外貌', '28岁']) assert.ok(char.soulMd.includes(part));
      assert.match(char.memoryMd, /约好周末看电影/);
      assert.match(char.dailyLogs[today], /明早带伞/);
      assert.equal(char.messages[0].text, '最早的聊天');
      assert.equal(char.messages[0].image, 'media:portrait.png');
      assert.equal(char.refImage, 'media:portrait.png');
      assert.equal(char.branches[0].messages, char.messages);
      assert.equal(char.affection, 89);
      assert.equal(next.worldbook[0].content, '早期世界书');
      assertRetired(next);
      assertRetired(char);
      assert.deepEqual(normalizeState(next), next);
    }
    const topOnly = normalizeState({
      settings: { _v: 15 }, activeCharId: 'a', ...legacyFields(),
      characters: [{ id: 'a', messages: [] }, { id: 'b', messages: [] }]
    });
    assert.match(topOnly.characters[0].memoryMd, /不吃香菜/);
    assert.equal(topOnly.characters[1].memoryMd, '');
    assert.throws(() => normalizeState({ settings: { _v: 15 }, characters: 'broken' }), /角色列表已损坏/);
    assert.throws(() => normalizeState({ settings: { _v: 15 }, characters: [null] }), /角色列表已损坏/);
  });

  await test('v16 文档权威、pending 精确形状、时间戳与清空后的幂等', () => {
    const raw = {
      settings: { _v: 16, userMd: '', userMdUpdatedAt: 101, userBio: '不应重新生成', curatorAutoMerge: true },
      characters: [{ id: 'v16', soulMd: '', soulUpdatedAt: 100, memoryMd: '', memoryUpdatedAt: 200,
        memoryMdPrev: '前一版', memoryMdPending: { content: '提案', diffHint: '新增', createdAt: '300', extra: true },
        dailyLogs: { [today]: '' }, ...legacyFields(), lastCuratedMsgId: 'old', lastCuratedAt: 400, messages: [] }]
    };
    const next = normalizeState(raw);
    const char = next.characters[0];
    assert.equal(char.soulMd, '');
    assert.equal(char.memoryMd, '');
    assert.equal(next.settings.userMd, '');
    assert.equal(next.settings.userMdUpdatedAt, 101);
    assert.equal(next.settings.curatorAutoMerge, true);
    assert.equal(char.soulUpdatedAt, 100);
    assert.equal(char.memoryUpdatedAt, 200);
    assert.equal(char.memoryMdPrev, '前一版');
    assert.deepEqual(char.memoryMdPending, { content: '提案', diffHint: '新增', createdAt: 300 });
    assert.deepEqual(char.dailyLogs, { [today]: '' });
    assert.equal(char.lastCuratedMsgId, 'old');
    assert.equal(char.lastCuratedAt, 400);
    assert.deepEqual(normalizeState(next), next);
    assert.deepEqual(migrateCharacterToV16({ ...raw.characters[0], dailyLogs: { [today]: '' } }, {}, now).dailyLogs[today], '');
    const bad = makeCharacterCard({ memoryMd: '长'.repeat(2500), memoryMdPrev: '前'.repeat(2500), soulUpdatedAt: Infinity, memoryUpdatedAt: -1, lastCuratedAt: NaN, memoryMdPending: { content: 8 } });
    assert.equal(bad.memoryMd.length, 2400);
    assert.equal(bad.memoryMdPrev.length, 2400);
    assert.equal(bad.memoryMdPending, null);
    assert.equal(bad.soulUpdatedAt, now);
    assert.equal(bad.memoryUpdatedAt, now);
    assert.equal(bad.lastCuratedAt, 0);
    assert.equal(makeCharacterCard({ memoryMdPending: { content: '', createdAt: Infinity } }).memoryMdPending.createdAt, now);
    assert.equal(normalizeState({ settings: { curatorAutoMerge: 'false' } }).settings.curatorAutoMerge, false);
  });

  await test('flush/switch 保留直接编辑的角色文档，消息 setter 保持当前分支引用', () => {
    runtime.state = defaultState();
    const char = runtime.state.characters[0];
    runtime.state.settings.soulMd = '陈旧人设镜像';
    runtime.state.settings.memoryMd = '陈旧记忆镜像';
    char.soulMd = '编辑器的新文档';
    char.memoryMd = '编辑器的新记忆';
    char.dailyLogs = { [today]: '手写日志' };
    char.memoryMdPending = { content: '新的提案', diffHint: '', createdAt: now };
    char.branches = [{ id: 'main', messages: char.messages }];
    char.activeBranchId = 'main';
    runtime.state.memories = [{ key: '旧写入', value: '需要清除' }];
    char.voiceSamples = [];
    flushActiveCharToList();
    loadCharacterIntoRuntime(char);
    assert.equal(char.soulMd, '编辑器的新文档');
    assert.equal(char.memoryMd, '编辑器的新记忆');
    assert.equal(char.dailyLogs[today], '手写日志');
    assert.equal(char.memoryMdPending.content, '新的提案');
    assertRetired(runtime.state);
    assertRetired(char);
    const messages = [{ id: 'next', text: '新消息', forgotten: true }];
    setActiveMessages(messages);
    assert.equal(char.messages, messages);
    assert.equal(char.branches[0].messages, messages);
    runtime.state.messages = [{ id: 'flushed', text: '替换运行时数组后保存' }];
    flushActiveCharToList();
    assert.equal(char.messages, runtime.state.messages);
    assert.equal(char.branches[0].messages, runtime.state.messages);
    const branchOnly = makeCharacterCard({ branches: [{ id: 'b', messages: [{ id: 'only', text: '唯一历史', forgotten: true }] }] });
    assert.equal(branchOnly.messages[0].text, '唯一历史');
    assert.equal(branchOnly.messages[0].forgotten, true);
  });

  await test('缺失主线与冲突分支快照不丢失，遗忘标记跨镜像保留', () => {
    const missingMain = makeCharacterCard({
      messages: [{ id: 'current', text: '当前聊天' }],
      branches: [{ id: 'alt', messages: [{ id: 'branch-only', text: '不能覆盖的支线', forgotten: true }] }]
    });
    assert.equal(missingMain.activeBranchId, 'main');
    assert.equal(missingMain.branches.find(b => b.id === 'alt').messages[0].text, '不能覆盖的支线');
    assert.equal(missingMain.messages[0].text, '当前聊天');
    const conflict = makeCharacterCard({
      id: 'conflict', activeBranchId: 'main', messages: [{ id: 'shared', text: '编辑后的消息' }],
      branches: [{ id: 'main', messages: [
        { id: 'shared', text: '编辑前的消息', forgotten: true },
        { id: 'snapshot-only', text: '只在快照里的记录', image: 'media:portrait.png' }
      ] }]
    });
    assert.equal(conflict.messages[0].text, '编辑后的消息');
    assert.equal(conflict.messages[0].forgotten, true);
    const recovered = conflict.branches.find(b => b.id === 'main_recovered');
    assert.equal(recovered.messages[0].text, '编辑前的消息');
    assert.equal(recovered.messages[0].forgotten, true);
    assert.equal(recovered.messages[1].image, 'media:portrait.png');
    assert.deepEqual(makeCharacterCard(conflict), conflict);
  });

  const backupState = defaultState();
  backupState.settings.userMd = '用户文档私密标记 USER-PRIVATE';
  backupState.settings.apiKey = 'test-only-secret';
  backupState.characters = ['../../重名', '../../重名', '..\\重名', 'CON', 'Ａ', 'a', '角色', '', 'x/y', 'x\\y'].map((name, i) => makeCharacterCard({
    id: `safe-${i}`, name, soulMd: `私密人设-${i}`, memoryMd: `私密记忆-${i}`,
    avatarImage: i === 0 ? 'media:portrait.png' : '', messages: [],
    branches: i === 0 ? [{ id: 'main', messages: [] }, { id: 'voice', messages: [{ id: 'audio', voiceUrl: 'media:branch.mp3', forgotten: true }] }] : [],
    dailyLogs: { [today]: `私密日志-${i}`, '../escape': '不得成为路径', '2026-99-99': '非法日期' }
  }));
  backupState.activeCharId = backupState.characters[0].id;
  backupState.moments = [{ image: 'media:moment.jpg' }];
  const asFile = bytes => new File([bytes], 'roomi.zip', { type: 'application/zip' });
  let plainEntries;

  await test('明文 ZIP 的 Markdown、重名/危险路径、媒体与 data.json 权威', async () => {
    const pkg = await backup.buildBackupPackage(backupState, { includeKeys: false });
    assert.equal(pkg.format, 'zip');
    plainEntries = backup.unzipWithBudget(pkg.zipBytes);
    assert.equal(fflate.strFromU8(plainEntries['workspace/USER.md']), backupState.settings.userMd);
    const souls = Object.keys(plainEntries).filter(path => path.endsWith('/SOUL.md'));
    assert.equal(souls.length, backupState.characters.length);
    const folders = souls.map(path => path.split('/')[1]);
    assert.equal(new Set(folders.map(folder => folder.toLowerCase())).size, folders.length);
    for (const path of Object.keys(plainEntries).filter(path => path.startsWith('workspace/'))) {
      assert.ok(!path.includes('..') && !path.includes('\\') && !path.includes(':'));
      assert.ok(!path.includes('escape') && !path.includes('99-99'));
      if (path !== 'workspace/USER.md') assert.ok(/^workspace\/[^/]+\/(?:SOUL\.md|MEMORY\.md|memory\/\d{4}-\d{2}-\d{2}\.md)$/.test(path));
    }
    souls.forEach((path, i) => {
      assert.equal(fflate.strFromU8(plainEntries[path]), `私密人设-${i}`);
      assert.equal(fflate.strFromU8(plainEntries[path.replace('SOUL.md', 'MEMORY.md')]), `私密记忆-${i}`);
      assert.equal(fflate.strFromU8(plainEntries[path.replace('SOUL.md', `memory/${today}.md`)]), `私密日志-${i}`);
    });
    for (const [id, bytes] of media) assert.deepEqual(Buffer.from(plainEntries[`media/${id}`]), bytes);
    const parsed = await backup.parseImportedBackupFile(asFile(pkg.zipBytes));
    assert.equal(parsed.parsed._backupMeta.formatVersion, 4);
    assert.equal(parsed.parsed._backupMeta.version, appPkg.version);
    assert.equal(parsed.parsed.settings.apiKey, '');
    assert.equal(backupState.settings.apiKey, 'test-only-secret');
    assert.equal(parsed.mediaEntries.length, 3);
    const tampered = { ...plainEntries, [souls[0]]: fflate.strToU8('此 Markdown 不得覆盖 data.json') };
    const imported = await backup.parseImportedBackupFile(asFile(fflate.zipSync(tampered)));
    assert.equal(imported.parsed.characters[0].soulMd, '私密人设-0');
  });

  await test('加密 ZIP 无明文泄漏，解密内包可读 Markdown/媒体，错误口令被拒绝', async () => {
    const pass = 'local-test-passphrase';
    const pkg = await backup.buildBackupPackage(backupState, { includeKeys: true, passphrase: pass });
    const outer = backup.unzipWithBudget(pkg.zipBytes, { allowEncryptedEnvelope: true });
    assert.deepEqual(Object.keys(outer).sort(), ['archive.enc', 'data.json']);
    const outerText = new TextDecoder().decode(pkg.zipBytes);
    for (const secret of ['USER-PRIVATE', '私密人设', '私密记忆', '私密日志', 'test-only-secret', 'workspace/']) assert.ok(!outerText.includes(secret));
    const wrapper = JSON.parse(fflate.strFromU8(outer['data.json']));
    const subtle = globalThis.crypto.subtle;
    const base = await subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    const key = await subtle.deriveKey({ name: 'PBKDF2', salt: Buffer.from(wrapper.salt, 'base64'), iterations: wrapper.iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const manifest = JSON.parse(new TextDecoder().decode(await subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(wrapper.iv, 'base64') }, key, Buffer.from(wrapper.cipher, 'base64'))));
    const inner = backup.unzipWithBudget(new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(manifest.bundleIv, 'base64') }, key, outer['archive.enc'])));
    for (const [path, bytes] of Object.entries(plainEntries)) {
      if (path === 'data.json') continue;
      assert.deepEqual(inner[path], bytes, `内外包文档或媒体不一致：${path}`);
    }
    const parsed = await backup.parseImportedBackupFile(asFile(pkg.zipBytes));
    await assert.rejects(() => backup.decryptBackupPayload(parsed.parsed, 'wrong'), /口令不正确/);
    const restored = await backup.decryptBackupPayload(parsed.parsed, pass);
    assert.equal(restored.settings.userMd, backupState.settings.userMd);
    assert.equal(restored.settings.apiKey, 'test-only-secret');
    assert.equal(restored.characters[0].branches[1].messages[0].forgotten, true);
    assert.equal(parsed.mediaEntries.length, 3);
  });

  await test('JSON 后备仍能自包含媒体并加密，格式兼容限制不变', async () => {
    const pkg = await backup.buildBackupPackage(backupState, { includeKeys: true, passphrase: 'json-pass', preferZip: false });
    assert.equal(pkg.format, 'json');
    assert.ok(!pkg.jsonText.includes('USER-PRIVATE'));
    const restored = await backup.decryptBackupPayload(JSON.parse(pkg.jsonText), 'json-pass');
    assert.match(restored.characters[0].avatarImage, /^data:image\/png;base64,/);
    assert.equal(restored.characters[0].memoryMd, '私密记忆-0');
    assert.equal(backup.assertBackupFormatCompatible(restored), 4);
    assert.throws(() => backup.assertBackupFormatCompatible({ _backupMeta: { formatVersion: 5 } }), /更新版本/);
    await assert.rejects(() => backup.buildBackupPackage(backupState, { includeKeys: true }), /必须设置加密口令/);
    assert.throws(() => backup.unzipWithBudget(fflate.zipSync({ 'large.md': fflate.strToU8('x'.repeat(1024)) }), { maxEntryBytes: 128 }), /上限/);
  });

  console.log(`\n${passed}/${passed} 测试通过。本命令仅覆盖 workspace 数据层迁移、持久化与备份单测，不代表全套测试通过，也不覆盖 UI 或 Android 验证。`);
} finally {
  Date.now = realNow;
}
