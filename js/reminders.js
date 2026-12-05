// v1.4.0 情境记挂通知：对话里出现明确时间节点时，后台排一条一次性本地通知。
// 只在原生端生效；解析失败/无权限一律静默，绝不打扰正常聊天。
import { runtime, scheduleSave } from './state.js';
import { callUtilityLLM, getUtilityConfig } from './utility-llm.js';
import { extractFirstJsonObject } from './llm-client.js';

const REMINDER_ID_MIN = 2001;
const REMINDER_ID_MAX = 2900;
const MIN_LEAD_MS = 10 * 60 * 1000;     // 至少提前 10 分钟才排
const MAX_LEAD_MS = 14 * 24 * 3600 * 1000; // 超过 14 天的不排
const QUICK_RE = /(明天|后天|今晚|今早|周[一二三四五六日天]|下个?[周月]|\d{1,2}\s*[点时]|面试|考试|复诊|体检|吃药|发烧|感冒|出差|航班|火车|生日|纪念日)/;

// 已排提醒：id -> 时间戳。固定单槽会让「明天面试」被「后天体检」静默顶掉，
// 所以按目标分钟散列到 ID 池，撞车时顺延一个空槽。
// v1.4.2 R-04：这张 Map 重启即空，新提醒会重复占用旧 ID，先 cancel 再 schedule 就把
// 系统里仍在排队的旧提醒静默取消了。现在同时持久化到 settings.contextReminders。
const scheduled = new Map();
let lastText = '';
let lastAt = 0;
let inFlight = false;
let reminderEpoch = 0;

function reminderStore() {
  const st = runtime.state.settings || (runtime.state.settings = {});
  if (!Array.isArray(st.contextReminders)) st.contextReminders = [];
  return st.contextReminders;
}

export function pruneReminderStore(now = Date.now()) {
  const arr = reminderStore();
  // 与 consumeDueRemindersForGreeting 保持一致的 3 小时保留窗口，防止提前清理丢失到期轻关心
  const keep = arr.filter(r => r && Number(r.when) > now - 3 * 3600 * 1000);
  if (keep.length !== arr.length) runtime.state.settings.contextReminders = keep;
  return keep;
}

function pickReminderId(whenMs) {
  const store = pruneReminderStore();
  const base = REMINDER_ID_MIN + (Math.floor(whenMs / 60000) % (REMINDER_ID_MAX - REMINDER_ID_MIN + 1));
  for (let i = 0; i <= REMINDER_ID_MAX - REMINDER_ID_MIN; i++) {
    const id = REMINDER_ID_MIN + ((base - REMINDER_ID_MIN + i) % (REMINDER_ID_MAX - REMINDER_ID_MIN + 1));
    const memAt = scheduled.get(id);
    const memBusy = memAt !== undefined && Math.abs(memAt - whenMs) >= 60000;
    const diskBusy = store.some(r => r && Number(r.id) === id && Math.abs(Number(r.when) - whenMs) >= 60000);
    if (!memBusy && !diskBusy) return id;
    if (i > 30) break;   // 只顺延一小段，别把整池扫一遍
  }
  return base;
}

function rememberScheduled(id, whenMs, info) {
  const store = reminderStore();
  const next = store.filter(r => r && Number(r.id) !== id);
  next.push({
    id,
    when: whenMs,
    title: String(info.title || '').slice(0, 20),
    body: String(info.body || '').slice(0, 60),
    createdAt: Date.now()
  });
  runtime.state.settings.contextReminders = next;
}

// 启动时按持久化表重建：系统通知在重装/重启/清理后可能已丢，重排是安全的幂等操作。
export async function restoreScheduledReminders(opts = null) {
  const myEpoch = reminderEpoch;
  const startState = runtime.state;
  const st = startState.settings || {};
  if (st.contextNotify !== true) return 0;
  const LN = getLN();
  if (!LN) return 0;
  const now = Date.now();
  const alive = pruneReminderStore(now).filter(r => r && Number(r.when) > now && Number(r.id) > 0);
  if (!alive.length) return 0;
  try {
    const perm = await LN.checkPermissions();
    if (perm?.display !== 'granted') return 0;
    if (runtime.state !== startState || runtime.state.settings?.contextNotify !== true || myEpoch !== reminderEpoch) return 0;
    await LN.schedule({
      notifications: alive.map(r => ({
        id: Number(r.id),
        title: String(r.title || '记挂'),
        body: String(r.body || ''),
        schedule: { at: new Date(Number(r.when)), allowWhileIdle: true },
        extra: { kind: 'context-reminder' }
      }))
    });
    if (runtime.state !== startState || runtime.state.settings?.contextNotify !== true || myEpoch !== reminderEpoch) {
      await LN.cancel({ notifications: alive.map(r => ({ id: Number(r.id) })) }).catch(() => {});
      return 0;
    }
    for (const r of alive) scheduled.set(Number(r.id), Number(r.when));
    return alive.length;
  } catch (err) {
    if (opts?.strict) throw err;
    return 0;
  }
}

function hasSameMoment(whenMs) {
  for (const t of scheduled.values()) {
    if (Math.abs(t - whenMs) < 60000) return true;
  }
  for (const r of pruneReminderStore()) {
    if (r && Math.abs(Number(r.when) - whenMs) < 60000) return true;
  }
  return false;
}

// v1.5.0 P1-7：关闭「情境记挂」开关或重置数据前批量撤回系统里已排的本地通知
export async function cancelAllContextReminders(opts = null) {
  reminderEpoch++;
  const persist = opts?.persist !== false;
  const store = reminderStore();
  const ids = [...new Set([
    ...scheduled.keys(),
    ...store.map(r => Number(r?.id)).filter(n => n > 0)
  ])];
  const LN = getLN();
  if (LN && ids.length) {
    // Keep both the in-memory map and persisted records when native cancellation fails so the
    // caller can retry; clearing first would orphan notifications that can no longer be found.
    await LN.cancel({ notifications: ids.map(id => ({ id })) });
  }
  scheduled.clear();
  if (runtime.state?.settings) {
    runtime.state.settings.contextReminders = [];
  }
  if (persist) scheduleSave({ store: 'meta' });
}

function cloneReminderRecords(records) {
  // 快照失败必须中止换库，不能用空数组冒充“已备份”，否则回滚会丢提醒。
  return JSON.parse(JSON.stringify(records));
}

// 导入/重置的准备阶段只吊销在途任务并保存独立快照，绝不清空旧业务数组，
// 也不提前撤销系统通知。这样数据库提交失败时仍能完整恢复旧提醒。
export function beginContextReminderReplacement() {
  const sourceState = runtime.state;
  const raw = sourceState?.settings?.contextReminders;
  const records = cloneReminderRecords(Array.isArray(raw) ? raw : []);
  const ids = [...new Set([
    ...scheduled.keys(),
    ...records.map(r => Number(r?.id)).filter(n => n > 0)
  ])];
  const scheduledSnapshot = new Map(scheduled);
  reminderEpoch++;
  scheduled.clear();
  return { sourceState, records, ids, scheduledSnapshot };
}

// 只有数据库替换/清除成功后才撤销旧原生提醒。旧 state 已脱离运行时，
// 清空它防止任何迟到的旧任务再次发布提醒；新库自己的提醒数组不受影响。
export async function commitContextReminderReplacement(snapshot) {
  if (!snapshot) return;
  try {
    const LN = getLN();
    if (LN && snapshot.ids.length) {
      await LN.cancel({ notifications: snapshot.ids.map(id => ({ id })) });
    }
  } finally {
    if (snapshot.sourceState?.settings) {
      snapshot.sourceState.settings.contextReminders = [];
    }
  }
}

// 失败补偿同时恢复独立业务快照和 scheduled Map，并幂等重排旧系统通知。
// strict 模式把真实重排异常交给导入/重置 UI，不能仍声称已完整回滚。
export async function rollbackContextReminderReplacement(snapshot) {
  if (!snapshot) return 0;
  reminderEpoch++;
  if (snapshot.sourceState?.settings) {
    snapshot.sourceState.settings.contextReminders = cloneReminderRecords(snapshot.records);
  }
  scheduled.clear();
  for (const [id, when] of snapshot.scheduledSnapshot) scheduled.set(id, when);
  if (runtime.state !== snapshot.sourceState) return 0;
  return await restoreScheduledReminders({ strict: true });
}

// v1.5.0：检查过去 3 小时内刚到点、且还没在聊天里提过的记挂事项，返回简短提示供伴侣开口关心
export function consumeDueRemindersForGreeting() {
  const st = runtime.state.settings || {};
  if (st.contextNotify !== true) return [];
  const arr = reminderStore();
  const now = Date.now();
  const due = [];
  let changed = false;
  for (const r of arr) {
    if (!r || r.consumed) continue;
    const when = Number(r.when) || 0;
    if (when > 0 && when <= now && (now - when) <= 3 * 3600 * 1000) {
      r.consumed = true;
      due.push({ title: String(r.title || ''), body: String(r.body || '') });
      changed = true;
    }
  }
  if (changed) scheduleSave({ store: 'meta' });
  return due;
}

function getLN() {
  return globalThis.window?.Capacitor?.Plugins?.LocalNotifications || null;
}

function pad(n) { return String(n).padStart(2, '0'); }
function fmtNow(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 解析「这句话里有没有值得未来提醒的时间点」
export async function extractReminder(userText, charName) {
  const text = String(userText || '').trim();
  if (text.length < 4 || !QUICK_RE.test(text)) return null;
  if (!getUtilityConfig()) return null;
  const raw = await callUtilityLLM([
    {
      role: 'system',
      content: '你只输出 JSON，不加解释。判断用户这句话里是否有一个"未来某个明确时间点要做/会发生的事"，值得伴侣到时候关心一句。'
    },
    {
      role: 'user',
      content: [
        `现在是 ${fmtNow()}。`,
        `用户刚说：「${text.slice(0, 300)}」`,
        '',
        '如果是明确的未来时间点（如"明天下午三点面试""今晚八点吃药"），输出：',
        '{"has":true,"when":"YYYY-MM-DD HH:mm","title":"6字内标题","body":"一句不超过24字的关心话，用伴侣口吻"}',
        '如果只是泛泛而谈、已经发生、或时间不明确，输出：',
        '{"has":false}'
      ].join('\n')
    }
  ], { maxTokens: 200, temperature: 0.2, timeoutMs: 30000 });

  const data = extractFirstJsonObject(raw);
  if (!data || data.has !== true) return null;
  const when = new Date(String(data.when || '').replace(/-/g, '/'));
  if (Number.isNaN(when.getTime())) return null;
  const lead = when.getTime() - Date.now();
  if (lead < MIN_LEAD_MS || lead > MAX_LEAD_MS) return null;
  return {
    when,
    title: String(data.title || '').slice(0, 12) || (charName || 'TA'),
    body: String(data.body || '').slice(0, 40)
  };
}

export async function maybeScheduleContextReminder(userText, opts = {}) {
  const myEpoch = reminderEpoch;
  const startState = runtime.state;
  const st = startState.settings || {};
  if (st.contextNotify !== true) return false;
  const LN = getLN();
  if (!LN) return false;
  // 连发多条命中关键词时不要并发排队：同一句话 8 秒内只算一次，且同一时刻只跑一个
  const text = String(userText || '').trim();
  const now = Date.now();
  if (text && text === lastText && now - lastAt < 8000) return false;
  if (inFlight) return false;
  inFlight = true;
  lastText = text;
  lastAt = now;
  const stillAllowed = () => (
    runtime.state === startState &&
    runtime.state.settings?.contextNotify === true &&
    myEpoch === reminderEpoch
  );
  try {
    const info = await extractReminder(text, runtime.state.settings.name);
    if (!stillAllowed() || !info || !info.body) return false;
    const whenMs = info.when.getTime();
    if (hasSameMoment(whenMs)) return false;
    let perm = await LN.checkPermissions();
    if (!stillAllowed()) return false;
    if (perm?.display !== 'granted') perm = await LN.requestPermissions();
    if (!stillAllowed() || perm?.display !== 'granted') return false;
    const id = pickReminderId(whenMs);
    // v1.4.2 R-04：只在同一 ID 上确实有旧通知时才 cancel（幂等替换），
    // 不再让新提醒无条件抢占并取消系统里仍在排队的旧提醒。
    const store = pruneReminderStore();
    const occupied = scheduled.has(id) || store.some(r => r && Number(r.id) === id);
    if (occupied) await LN.cancel({ notifications: [{ id }] }).catch(() => {});
    if (!stillAllowed()) return false;
    await LN.schedule({
      notifications: [{
        id,
        title: info.title,
        body: info.body,
        schedule: { at: info.when, allowWhileIdle: true },
        extra: { kind: 'context-reminder' }
      }]
    });
    if (!stillAllowed()) {
      await LN.cancel({ notifications: [{ id }] }).catch(() => {});
      return false;
    }
    scheduled.set(id, whenMs);
    rememberScheduled(id, whenMs, info);
    scheduleSave({ store: 'meta' });
    return true;
  } catch {
    return false;
  } finally {
    inFlight = false;
  }
}
