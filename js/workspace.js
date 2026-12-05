// Workspace 文档工具：无 state / presets / DOM 依赖，不修改传入对象。
const DAY_MS = 86400000;
const text = value => typeof value === 'string' ? value : '';
const clean = value => String(value ?? '').trim();

function dateKey(ts) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function validDateKey(key) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
  const [y, m, d] = key.split('-').map(Number);
  return dateKey(new Date(y, m - 1, d).getTime()) === key;
}

function timestamp(value, fallback = 0) {
  if (value === '' || value == null || typeof value === 'boolean' || typeof value === 'object') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function buildDefaultSoulMd({ name, age, gender, persona, anchors, appearance, sampleDialogue } = {}) {
  const who = clean(name) || '新伙伴';
  const ageText = clean(age).replace(/岁+$/, '');
  const identity = [who, ageText && `${ageText}岁`, clean(gender)].filter(Boolean).join('，');
  return [
    '## 我是谁',
    identity,
    clean(persona) || '我是与你相伴的独立个体，有自己的感受、偏好与生活，也认真在意你的感受。',
    '',
    '## 语言指纹与边界',
    '像熟悉的人自然聊天：先接住眼前的话题，长短随情境，不写客服式总结，不每句都追问。',
    '不复读对方原话或自己的上一轮回应，不反复使用固定开场、口头禅和示范句；每次回应带来一点新的具体内容。',
    '亲近但尊重边界，不替对方决定、编造共同经历或强行推进关系；不知道的事坦诚说明。',
    clean(anchors) || '保持自己的语气与立场，表达关心要具体，不靠堆砌称呼和承诺。',
    '',
    '## 外貌参考',
    clean(appearance) || '尚未设定，以之后共同确认的外貌描述与参考图为准。',
    '',
    '## 说话示范',
    clean(sampleDialogue) || '对方：今天有点累。\n我：那先歇一会儿，我陪着。想吐槽就说，不想说也没关系。',
    '示范只用于理解语气，不作为需要照抄或循环使用的台词。'
  ].join('\n');
}

export function buildDefaultUserMd({ userName, userGender, userBio } = {}) {
  return [
    '## 关于我',
    `称呼：${clean(userName) || '尚未填写'}`,
    `性别：${clean(userGender) || '尚未填写'}`,
    '',
    '## 我的生活与偏好',
    clean(userBio) || '尚未填写；请从日后的交流中了解我，不要自行编造。'
  ].join('\n');
}

// 按本地日历日保留今天与此前 keepDays - 1 天，避免夏令时的 23/25 小时边界。
// 可传 now 让迁移与测试使用同一个时间快照。
export function pruneDailyLogs(dailyLogs, keepDays = 30, now = Date.now()) {
  const out = {};
  if (!dailyLogs || typeof dailyLogs !== 'object' || Array.isArray(dailyLogs)) return out;
  const count = Number(keepDays);
  const days = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 30;
  if (!days) return out;
  const today = new Date(now);
  const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - days + 1);
  const firstKey = dateKey(cutoff.getTime());
  const lastKey = dateKey(now);
  for (const [key, value] of Object.entries(dailyLogs)) {
    if (validDateKey(key) && key >= firstKey && key <= lastKey && typeof value === 'string') {
      out[key] = value.slice(0, 1200);
    }
  }
  return out;
}

export function formatShortDate(ts) {
  const n = timestamp(ts, NaN);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  return Number.isFinite(d.getTime()) ? `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}` : '';
}

function lineIdentity(line) {
  return line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, '').replace(/[:：]/g, '：').replace(/\s+/g, '').toLowerCase();
}

function mergeLines(parts, maxLength) {
  const seen = new Set();
  const lines = [];
  for (const part of parts) {
    for (const line of text(part).split(/\r?\n/)) {
      const value = line.trim();
      const key = lineIdentity(value);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      lines.push(value);
    }
  }
  return lines.join('\n').slice(0, maxLength);
}

function keyValue(item) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  const key = clean(item.key);
  const value = clean(item.value ?? item.text ?? item.content);
  return key && value ? `${key}：${value}` : value;
}

export function migrateCharacterToV16(char, rawSettings = {}, now = Date.now()) {
  const source = char && typeof char === 'object' ? char : {};
  const settings = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
  const out = { ...source };
  const identity = {};
  for (const field of ['name', 'age', 'gender', 'persona', 'anchors', 'appearance', 'sampleDialogue']) {
    identity[field] = source[field] ?? settings[field];
  }
  out.soulMd = typeof source.soulMd === 'string' ? source.soulMd : buildDefaultSoulMd(identity);
  out.soulUpdatedAt = timestamp(source.soulUpdatedAt, now);

  if (typeof source.memoryMd === 'string') {
    out.memoryMd = source.memoryMd.slice(0, 2400);
  } else {
    const parts = [text(source.coreMemory)];
    const existing = new Set(parts.flatMap(p => p.split(/\r?\n/).map(lineIdentity)));
    for (const item of (Array.isArray(source.memories) ? source.memories : [])) {
      if (item?.type === 'temp') {
        const last = timestamp(item.lastMentionedAt || item.updatedAt || item.createdAt);
        const expires = timestamp(item.expiresAt) || (last ? last + 7 * DAY_MS : 0);
        if (expires && expires <= now) continue;
      }
      const line = keyValue(item);
      // coreMemory 中已有无标签的同一事实时，不再重复补一份「标签：事实」。
      const valueKey = lineIdentity(clean(item?.value));
      if (valueKey && existing.has(valueKey)) continue;
      parts.push(line);
      existing.add(lineIdentity(line));
    }
    parts.push(text(source.manualMemorySummary).trim() ? source.manualMemorySummary : text(source.memorySummary));
    out.memoryMd = mergeLines(parts, 2400);
  }
  out.memoryUpdatedAt = timestamp(source.memoryUpdatedAt, now);
  out.memoryMdPrev = text(source.memoryMdPrev).slice(0, 2400);
  const pending = source.memoryMdPending;
  out.memoryMdPending = pending && typeof pending === 'object' && !Array.isArray(pending) && typeof pending.content === 'string'
    ? { content: pending.content.slice(0, 2400), diffHint: text(pending.diffHint), createdAt: timestamp(pending.createdAt, now) }
    : null;
  out.lastCuratedMsgId = text(source.lastCuratedMsgId);
  out.lastCuratedAt = timestamp(source.lastCuratedAt);
  out.imageBaseArch = clean(source.imageBaseArch);

  const logs = pruneDailyLogs(source.dailyLogs, 30, now);
  const existingDates = new Set(Object.keys(logs));
  const append = (content, ts) => {
    const key = dateKey(ts || now);
    if (!content || existingDates.has(key)) return; // 已有文档（包括手动清空）优先。
    logs[key] = mergeLines([logs[key] || '', content], 1200);
  };
  for (const ep of (Array.isArray(source.episodes) ? source.episodes : [])) {
    if (!ep || typeof ep !== 'object') continue;
    const summary = text(ep.summary).trim();
    append(summary ? [clean(ep.topic), summary].filter(Boolean).join('：') : '', timestamp(ep.createdAt));
  }
  for (const scene of (Array.isArray(source.sceneStates) ? source.sceneStates : [])) {
    if (!scene || typeof scene !== 'object') continue;
    const at = timestamp(scene.updatedAt || scene.createdAt);
    const expires = timestamp(scene.expiresAt) || (at ? at + DAY_MS : 0);
    if (!expires || expires <= now) continue;
    append(keyValue(scene), at);
  }
  for (const item of (Array.isArray(source.trackedItems) ? source.trackedItems : [])) {
    if (!item || typeof item !== 'object' || item.status === 'closed') continue;
    const at = timestamp(item.createdAt || item.updatedAt, now);
    const expires = timestamp(item.expiresAt) || at + DAY_MS;
    if (expires <= now) continue;
    append(keyValue(item), at);
  }
  out.dailyLogs = pruneDailyLogs(logs, 30, now);
  for (const key of Object.keys(out)) {
    if (/^(?:voiceSamples|moodCarry|memories|sceneStates|trackedItems|memorySummary|manualMemorySummary|coreMemory|episodes|summarizedCount|lastExtractedAt)$/.test(key)
        || /^(?:lastFactsMsg|lastExtractedMsg)/.test(key)) delete out[key];
  }
  return out;
}
