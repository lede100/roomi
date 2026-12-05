// Multi-Character Small Group Chat Engine (2-3 Companions, @Mention Priority, Isolated Context)
import { runtime, getEffectiveChatConfig, getMsgArrayRev, scheduleSave } from './state.js';
import { stripThinkingTags } from './prompt.js';
import { callChatCompletion, extractFirstJsonObject } from './llm-client.js';
import { callUtilityLLM, getUtilityConfig } from './utility-llm.js';
import { todayKey } from './utils.js';
import { pruneDailyLogs } from './workspace.js';

export function getAllGroups() {
  if (!Array.isArray(runtime.state.groups)) runtime.state.groups = [];
  return runtime.state.groups;
}

export function getActiveGroup() {
  const gid = runtime.state.activeGroupId;
  if (!gid) return null;
  return getAllGroups().find(g => g && g.id === gid) || null;
}

export function createGroupChat(name, memberIds = []) {
  const validIds = [...new Set(memberIds)].filter(id =>
    (runtime.state.characters || []).some(c => c && c.id === id)
  ).slice(0, 3);
  if (validIds.length < 2) {
    throw new Error('小群至少需要选择 2 位伴侣（最多 3 位）');
  }
  const members = validIds.map(id => runtime.state.characters.find(c => c.id === id));
  const cleanName = String(name || '').trim() || members.map(m => m.name).join(' · ') + '的小群';
  const group = {
    id: `grp_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    name: cleanName.slice(0, 32),
    memberIds: validIds,
    messages: [{
      id: `gmsg_${Date.now()}`,
      role: 'system_notice',
      text: `已创建小群「${cleanName.slice(0, 32)}」，成员：${members.map(m => m.name).join('、')}`,
      createdAt: Date.now()
    }],
    createdAt: Date.now(),
    lastActiveAt: Date.now()
  };
  getAllGroups().unshift(group);
  scheduleSave({ store: 'groups' });
  return group;
}

const deletedGroupObjects = new WeakSet();

export function deleteGroupChat(groupId) {
  for (const g of getAllGroups()) {
    if (g && g.id === groupId) deletedGroupObjects.add(g);
  }
  runtime.state.groups = getAllGroups().filter(g => g && g.id !== groupId);
  if (runtime.state.activeGroupId === groupId) {
    runtime.state.activeGroupId = '';
  }
  scheduleSave({ store: 'groups' });
}

export function selectGroupSpeakers(group, userText = '', maxSpeakers = 2) {
  if (!group || !Array.isArray(group.memberIds)) return [];
  const members = group.memberIds
    .map(id => (runtime.state.characters || []).find(c => c && c.id === id))
    .filter(Boolean);
  if (!members.length) return [];

  const text = String(userText || '');
  const longestFirst = (a, b) => String(b.name || '').length - String(a.name || '').length;
  // Explicit @ wins. Consume each matched "@名字" out of a working copy so "@苏晚 @苏" can reach
  // both members, while "@苏晚" alone never also matches a shorter name like "苏".
  let rest = text;
  const atMentioned = [];
  for (const m of [...members].sort(longestFirst)) {
    if (!m.name) continue;
    const token = `@${m.name}`;
    if (rest.includes(token)) {
      atMentioned.push(m);
      rest = rest.split(token).join(' ');
    }
  }
  if (atMentioned.length) return atMentioned.slice(0, Math.min(3, Math.max(maxSpeakers, atMentioned.length)));
  // Fallback: bare name mention, but drop names contained in a longer matched name.
  const byName = members.filter(m => m.name && text.includes(m.name)).sort(longestFirst);
  if (byName.length) {
    const filtered = byName.filter(m => !byName.some(o => o !== m && String(o.name).includes(String(m.name))));
    return (filtered.length ? filtered : byName).slice(0, Math.min(3, Math.max(maxSpeakers, byName.length)));
  }

  // Everyone gets a turn: order by "last time this member spoke", oldest first. A plain
  // "exclude the previous speaker" partition leaves the 3rd member permanently at index 2 when
  // short messages only select one speaker.
  const lastSpokeAt = new Map();
  for (const msg of (group.messages || [])) {
    if (msg && msg.role === 'assistant' && msg.charId) {
      lastSpokeAt.set(msg.charId, Number(msg.createdAt) || 0);
    }
  }
  const ordered = [...members].sort((a, b) => {
    const atA = lastSpokeAt.has(a.id) ? lastSpokeAt.get(a.id) : -1;
    const atB = lastSpokeAt.has(b.id) ? lastSpokeAt.get(b.id) : -1;
    return (atA - atB) || (members.indexOf(a) - members.indexOf(b));
  });
  const count = Math.min(ordered.length, Math.min(maxSpeakers, text.length > 16 ? 2 : 1));
  return ordered.slice(0, count);
}

const GROUP_ACTION_VERBS = /(笑|摇头|点头|抬头|低头|转身|抬手|伸手|叹|望|看|揉|摸|靠|坐|站|走|顿|愣|眨|撇嘴|挑眉|凑近|放下|拿起|递|抱|抿|盯|沉默|安静)/;

// Group replies are short dialogue lines; strip only short parenthetical / single-star ACTION
// asides. Normal parentheses (explanations, numbers, questions) and 1:1 chat are untouched.
function stripGroupStageActions(raw) {
  let txt = String(raw || '')
    .replace(/(?<!\*)\*(?!\*)[^*\n]{1,40}(?<!\*)\*(?!\*)/g, ' ')
    .replace(/[（(]([^（()）\n]{1,20})[）)]/g, (full, inner) => {
      const body = inner.trim();
      if (!body || body.length > 18 || /[0-9０-９？?！!。…]/.test(body)) return full;
      return GROUP_ACTION_VERBS.test(body) ? '' : full;
    });
  return txt.replace(/[ \t]{2,}/g, ' ').trim();
}

export async function generateGroupMemberReply(group, charId, { signal = null, timeoutMs = 30000 } = {}) {
  const char = (runtime.state.characters || []).find(c => c && c.id === charId);
  if (!char) throw new Error('角色不存在');
  const { baseUrl, apiKey, model } = getEffectiveChatConfig(charId);
  if (!baseUrl || !apiKey || !model) {
    throw new Error(`请先为「${char.name}」或全局配置对话 API Key 与模型`);
  }
  const throwIfAborted = () => {
    if (signal?.aborted) {
      const err = new Error('已取消请求');
      err.name = 'AbortError';
      throw err;
    }
  };
  throwIfAborted();

  const userName = runtime.state.settings.userName || '我';
  const memberNames = (group.memberIds || [])
    .map(id => (runtime.state.characters || []).find(c => c && c.id === id)?.name)
    .filter(Boolean);

  const recentLines = (group.messages || [])
    .filter(m => m && !m.forgotten && (m.role === 'user' || m.role === 'assistant') && m.text)
    .slice(-18)
    .map(m => `${m.role === 'user' ? userName : (m.charName || '群成员')}: ${String(m.text).slice(0, 220)}`)
    .join('\n');

  const sysPrompt = `你是「${char.name}」。
<file name="SOUL.md">${String(char.soulMd || '')}</file>
<file name="USER.md">${String(runtime.state.settings.userMd || '')}</file>
【群聊规则】
你正在一个微信小群「${group.name}」里聊天，群成员有：${memberNames.join('、')}、${userName}。
- 只以「${char.name}」本人的口吻接话，严禁替其他群成员发言，不要带「${char.name}:」前缀，不要输出 XML/STATE 标签。
- 回复简短自然（1~3句），可以自然接前面群友或 ${userName} 的话茬。
- 只说「${char.name}」自己嘴上说的台词，不要写（笑了笑）、（转身）、*低头* 这类括号或星号动作旁白，也不要加任何舞台说明。`;

  const res = await callChatCompletion({
    baseUrl,
    apiKey,
    model,
    temperature: 0.78,
    timeoutMs,
    signal,
    messages: [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: `【最近群聊记录】\n${recentLines || '（刚建好群，大家还没说话）'}\n\n现在轮到「${char.name}」自然接一句话：` }
    ]
  });
  if (res.aborted || signal?.aborted) {
    throwIfAborted();
  }
  if (!res.ok) throw new Error(`群聊请求失败 (${res.status || 0})`);
  let text = stripThinkingTags(res.text || '').trim();
  text = text.replace(new RegExp(`^${char.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:：]\\s*`), '').trim();
  const cleaned = stripGroupStageActions(text);
  if (cleaned) text = cleaned;
  if (!text) throw new Error('模型返回为空');

  const msg = {
    id: `gmsg_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    role: 'assistant',
    charId: char.id,
    charName: char.name,
    text,
    createdAt: Date.now()
  };
  group.messages.push(msg);
  group.lastActiveAt = Date.now();
  scheduleSave({ store: 'groups' });
  return msg;
}

const groupRememberInFlight = new Set();

export async function maybeRememberGroupFun(group) {
  if (!group || runtime.state.settings.groupMemory === false) return false;
  if (!getUtilityConfig()) return false;
  if (groupRememberInFlight.has(group.id)) return false;
  const msgs = (group.messages || []).filter(m => m && !m.forgotten && !m.isError && m.role !== 'system_notice' && String(m.text || '').trim());
  const lastAt = Number(group.lastRememberCount) || 0;
  if (msgs.length < 15 || msgs.length - lastAt < 15) return false;

  const recent = msgs.slice(-18).map(m => {
    // v1.4.2 R-07：写入用的是 charName，读取却在找 speakerName，全仓库没人写这个字段，
    // 结果提示词里角色名出现 0 次、全是「某人：」。
    const who = m.role === 'user' ? '用户' : (m.charName || m.speakerName || m.name || '群成员');
    return `${who}：${String(m.text || '').replace(/\s+/g, ' ').slice(0, 80)}`;
  }).join('\n');

  const startStateRef = runtime.state;
  const startLibEpoch = runtime.libraryEpoch || 0;
  const startGroupRef = group;
  const startMessages = group.messages;
  const startMessageRev = getMsgArrayRev(startMessages);
  // Per-member snapshot: heavy-handed "clear chat/memory" must skip only that member,
  // while other members still receive the group summary.
  const memberSnapshots = new Map((group.memberIds || []).map(cid => {
    const c = (runtime.state.characters || []).find(x => x && x.id === cid);
    return [cid, c ? { ref: c, memoryMd: c.memoryMd, memoryUpdatedAt: c.memoryUpdatedAt, logsRef: c.dailyLogs, messagesRef: c.messages } : null];
  }));
  groupRememberInFlight.add(group.id);
  try {
    const raw = await callUtilityLLM([
      { role: 'system', content: '你只输出 JSON，不加解释。' },
      {
        role: 'user',
        content: [
          '把这段多人群聊压成一句「群聊趣事」，供角色回私聊时自然提起。',
          '要求：50 字以内，第三人称，写清楚谁说了什么/发生了什么好玩的事，语气轻松。',
          '输出 JSON：{"summary":"..."}',
          '',
          recent
        ].join('\n')
      }
    ], { maxTokens: 200, temperature: 0.5, timeoutMs: 30000 });

    if ((runtime.libraryEpoch || 0) !== startLibEpoch || runtime.state !== startStateRef) return false;
    if (group.messages !== startMessages || getMsgArrayRev(startMessages) !== startMessageRev) return false;
    if (deletedGroupObjects.has(startGroupRef)) return false;
    const data = extractFirstJsonObject(raw);
    const summary = String(data?.summary || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!summary) return false;

    const dirtyChars = [];
    for (const cid of (group.memberIds || [])) {
      const c = (runtime.state.characters || []).find(x => x && x.id === cid);
      if (!c) continue;
      const snap = memberSnapshots.get(cid);
      if (!snap || snap.ref !== c || snap.memoryMd !== c.memoryMd || snap.memoryUpdatedAt !== c.memoryUpdatedAt ||
          snap.logsRef !== c.dailyLogs || snap.messagesRef !== c.messages) continue;
      c.dailyLogs = pruneDailyLogs(c.dailyLogs);
      const key = todayKey();
      const line = `群聊「${group.name}」：${summary}`;
      const existing = String(c.dailyLogs[key] || '');
      if (!existing.split('\n').includes(line)) {
        c.dailyLogs[key] = [existing, line].filter(Boolean).join('\n').slice(-1200);
      }
      dirtyChars.push(cid);
    }
    group.lastRememberCount = msgs.length;
    scheduleSave({ charIds: dirtyChars, store: 'groups' });
    return true;
  } finally {
    groupRememberInFlight.delete(group.id);
  }
}
