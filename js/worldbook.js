// Worldbook / Lorebook Engine (Global & Per-Character Keyword Injection + SillyTavern Import)
import { runtime, scheduleSave } from './state.js';

export function normalizeWorldbookEntry(raw = {}) {
  const keys = Array.isArray(raw.keys)
    ? raw.keys.map(k => String(k ?? '').trim()).filter(Boolean)
    : String(raw.keys || '').split(/[,，、;\n]+/).map(k => k.trim()).filter(Boolean);
  return {
    id: String(raw.id || `wb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
    name: String(raw.name ?? raw.comment ?? keys[0] ?? '未命名设定').trim().slice(0, 48),
    keys,
    content: String(raw.content ?? '').trim().slice(0, 1200),
    scope: String(raw.scope || 'global').trim() || 'global',
    enabled: raw.enabled !== false,
    // v1.3.3 P1-5：触发词留空时，条目既不会命中关键词、也没被标成常驻，
    // 等于「写进去了但永远不生效」。约定：留空即常驻（仍可用 constant: false 显式关掉）。
    constant: raw.constant !== undefined ? Boolean(raw.constant) : keys.length === 0,
    priority: Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 10,
    createdAt: Number(raw.createdAt) || Date.now()
  };
}

export function getWorldbookEntries(charId = null) {
  const list = Array.isArray(runtime.state.worldbook) ? runtime.state.worldbook : [];
  if (!charId) return list;
  return list.filter(e => e && (e.scope === 'global' || e.scope === charId));
}

export function upsertWorldbookEntry(entry) {
  if (!Array.isArray(runtime.state.worldbook)) runtime.state.worldbook = [];
  const norm = normalizeWorldbookEntry(entry);
  if (!norm.content) return null;
  const idx = runtime.state.worldbook.findIndex(e => e && e.id === norm.id);
  if (idx >= 0) runtime.state.worldbook[idx] = norm;
  else runtime.state.worldbook.unshift(norm);
  scheduleSave({ store: 'worldbook' });
  return norm;
}

export function deleteWorldbookEntry(id) {
  if (!Array.isArray(runtime.state.worldbook)) return;
  runtime.state.worldbook = runtime.state.worldbook.filter(e => e && e.id !== id);
  scheduleSave({ store: 'worldbook' });
}

export function matchWorldbookEntries(entries, charId, recentText = '', maxEntries = 4, maxChars = 900) {
  if (!Array.isArray(entries) || !entries.length) return [];
  const haystack = String(recentText || '').toLowerCase();
  const candidates = [];

  for (const raw of entries) {
    if (!raw || raw.enabled === false || !raw.content) continue;
    if (raw.scope && raw.scope !== 'global' && raw.scope !== charId) continue;
    const isConst = Boolean(raw.constant);
    let matched = isConst;
    if (!matched && Array.isArray(raw.keys) && raw.keys.length && haystack) {
      matched = raw.keys.some(k => {
        const kw = String(k ?? '').trim().toLowerCase();
        return kw.length > 0 && haystack.includes(kw);
      });
    }
    if (matched) candidates.push(raw);
  }

  candidates.sort((a, b) => {
    if (Boolean(b.constant) !== Boolean(a.constant)) return b.constant ? 1 : -1;
    const aPriority = Number(a.priority);
    const bPriority = Number(b.priority);
    const pa = Number.isFinite(aPriority) ? aPriority : 10;
    const pb = Number.isFinite(bPriority) ? bPriority : 10;
    if (pb !== pa) return pb - pa;
    return (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
  });

  const picked = [];
  let usedChars = 0;
  for (const item of candidates) {
    if (picked.length >= maxEntries) break;
    const line = `【${item.name}】${item.content}`;
    // Worldbook entries are semantic units. Never emit a clipped first entry (or a half tag within
    // one); skip an oversized entry so a later complete entry may still fit.
    if (usedChars + line.length > maxChars) continue;
    picked.push({ ...item, formatted: line });
    usedChars += line.length + 1;
  }
  return picked;
}

export function buildWorldbookContextSection(charId, recentText = '') {
  const matched = matchWorldbookEntries(runtime.state.worldbook, charId, recentText, 4, 900);
  if (!matched.length) return '';
  return `相关世界书设定（命中关键词自动浮现，请自然遵循）：\n${matched.map(m => `- ${m.formatted}`).join('\n')}`;
}

export function importSillyTavernCharacterBook(bookObj, charId = 'global') {
  if (!bookObj || typeof bookObj !== 'object') return 0;
  const rawEntries = Array.isArray(bookObj.entries)
    ? bookObj.entries
    : (bookObj.entries && typeof bookObj.entries === 'object' ? Object.values(bookObj.entries) : []);
  if (!rawEntries.length) return 0;

  let added = 0;
  for (const item of rawEntries) {
    if (!item || typeof item !== 'object') continue;
    const content = String(item.content || '').trim();
    if (!content) continue;
    const rawKeys = Array.isArray(item.keys) ? item.keys : (Array.isArray(item.key) ? item.key : []);
    const enabled = item.enabled !== undefined ? Boolean(item.enabled) : (item.disable !== undefined ? !item.disable : true);
    upsertWorldbookEntry({
      name: String(item.comment || item.name || rawKeys[0] || '导入设定').trim(),
      keys: rawKeys,
      content,
      scope: charId || 'global',
      enabled,
      constant: Boolean(item.constant),
      priority: Number(item.insertion_order ?? item.priority ?? 10)
    });
    added++;
  }
  return added;
}
