import { runtime, bumpMsgArrayRev, scheduleSave } from './state.js';
import {
  parseTagAttrs, stripStageDirections, resetPromptCache, getPromptImageInfo,
  PHOTO_INTENT_RE, NEW_SHOT_INTENT_RE, STRICT_EDIT_RE, VISUAL_DELTA_RE,
  HOT_WINDOW_TWEAK_RE, PURE_PRAISE_RE
} from './prompt.js';
import { formatCompactTimeAnchor } from './utils.js';
import { pruneDailyLogs } from './workspace.js';
import {
  isImageGenReady, getEffectiveImageSize, resolveImagePromptLang,
  IMAGE_PROMPT_PLACEHOLDERS, IMAGE_CHANGE_PLACEHOLDERS, IMAGE_ECHO_OPENERS, IMAGE_ECHO_DELTA_SIGNATURES
} from './image-gen.js';

const RETIRED_XML = new Set(['affection', 'memory', 'state', 'board']);
const CONTROL_NAMES = ['act', 'lookup', 'image', 'widget', 'think', 'thinking', ...RETIRED_XML];
const asciiLower = text => text.replace(/[A-Z]/g, ch => ch.toLowerCase());

function tagEndInfo(text, start) {
  let quote = '';
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>' || ch === '＞') return { end: i, quote: '' };
  }
  return { end: -1, quote };
}

function tagEnd(text, start) {
  return tagEndInfo(text, start).end;
}

// HTML raw-text boundaries, not XML matching: literal </WIDGET> in script/style,
// comments or attributes must never release inner ACT/LOOKUP tags to the host.
// The first structural close wins; an earlier nested open is reported so a prose
// mention can be skipped instead of swallowing the real component that follows.
function widgetEnd(text, lower, start) {
  let i = start;
  let nestedOpen = -1;
  while (i < text.length) {
    const lt = lower.indexOf('<', i);
    if (lt < 0) return null;
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      if (end < 0) return null;
      i = end + 3;
      continue;
    }
    if (/^<\/widget[\s>]/.test(lower.slice(lt))) {
      const end = tagEnd(text, lt + 8);
      if (end < 0) return null;
      return { start: lt, end: end + 1, nestedOpen };
    }
    if (/^<widget(?=[\s/>])/.test(lower.slice(lt))) {
      if (nestedOpen === -1) nestedOpen = lt;
    }
    // HTML treats even <script/> as a raw-text opener, not a self-closing tag.
    if (/^<plaintext(?=[\s/>])/.test(lower.slice(lt))) return null;
    const raw = lower.slice(lt).match(/^<(script|style|textarea|title|xmp|iframe|noembed|noframes)(?=[\s/>])/);
    if (raw) {
      const openEnd = tagEnd(text, lt + raw[0].length);
      if (openEnd < 0) return null;
      const closeRe = new RegExp(`</${raw[1]}(?=[\\s>])`, 'g');
      closeRe.lastIndex = openEnd + 1;
      const close = closeRe.exec(lower);
      if (!close) return null;
      const end = tagEnd(text, close.index + close[0].length);
      if (end < 0) return null;
      i = end + 1;
    } else if (/^[a-z!?/]/i.test(text[lt + 1] || '')) {
      const end = tagEnd(text, lt + 1);
      if (end < 0) return null;
      i = end + 1;
    } else i = lt + 1;
  }
  return null;
}

// Nested WIDGET source inside a real body must pair by depth, not by the first
// inner close. Used only when the segment before a nested open holds real markup.
function widgetEndDepth(text, lower, start) {
  let i = start;
  let depth = 1;
  while (i < text.length) {
    const lt = lower.indexOf('<', i);
    if (lt < 0) return null;
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      if (end < 0) return null;
      i = end + 3;
      continue;
    }
    if (/^<\/widget[\s>]/.test(lower.slice(lt))) {
      const end = tagEnd(text, lt + 8);
      if (end < 0) return null;
      depth--;
      if (!depth) return { start: lt, end: end + 1, nestedOpen: -1 };
      i = end + 1;
      continue;
    }
    if (/^<widget(?=[\s/>])/.test(lower.slice(lt))) {
      depth++;
    }
    if (/^<plaintext(?=[\s/>])/.test(lower.slice(lt))) return null;
    const raw = lower.slice(lt).match(/^<(script|style|textarea|title|xmp|iframe|noembed|noframes)(?=[\s/>])/);
    if (raw) {
      const openEnd = tagEnd(text, lt + raw[0].length);
      if (openEnd < 0) return null;
      const closeRe = new RegExp(`</${raw[1]}(?=[\\s>])`, 'g');
      closeRe.lastIndex = openEnd + 1;
      const close = closeRe.exec(lower);
      if (!close) return null;
      const end = tagEnd(text, close.index + close[0].length);
      if (end < 0) return null;
      i = end + 1;
    } else if (/^[a-z!?/]/i.test(text[lt + 1] || '')) {
      const end = tagEnd(text, lt + 1);
      if (end < 0) return null;
      i = end + 1;
    } else i = lt + 1;
  }
  return null;
}

// Only attribute assignments open quotes; prose apostrophes must not hide later controls.
function unknownTagNext(text, start) {
  let quote = '';
  let state = 'beforeName';
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) { quote = ''; state = 'beforeName'; }
      continue;
    }
    if ((ch === '<' || ch === '＜') && state !== 'beforeValue' && state !== 'unquotedValue') return i;
    if (ch === '>' || ch === '＞') return i + 1;
    if (state === 'beforeValue') {
      if (/\s/.test(ch)) continue;
      if (ch === '"' || ch === "'") quote = ch;
      else state = 'unquotedValue';
    } else if (/\s/.test(ch)) {
      if (state === 'name') state = 'afterName';
      else if (state === 'unquotedValue') state = 'beforeName';
    } else if (ch === '=' && (state === 'name' || state === 'afterName')) {
      state = 'beforeValue';
    } else if (state !== 'unquotedValue') {
      state = /["'`=/]/.test(ch) ? 'beforeName' : 'name';
    }
  }
  return text.length;
}

// Pure shared tokenizer. A partial control prefix owns the remaining stream; it is
// never displayed or executed. Unknown HTML attributes are scanned atomically too.
// A prose mention such as "<widget title=...>" stays literal text (maintaining the
// 1.6.x rule) unless it looks like real truncated component source.
function scanTools(raw, { stream = false } = {}) {
  const text = String(raw || '');
  const lower = asciiLower(text);
  const tokens = [];
  let start = 0;
  let i = 0;
  const prose = end => { if (end > start) tokens.push({ kind: 'text', raw: text.slice(start, end) }); };
  const proseWidgetHead = end => { tokens.push({ kind: 'text', raw: text.slice(i, end) }); };
  const realCode = value => /<(?:style|div|script|html)\b|CompanionBridge/i.test(value);
  while (i < text.length) {
    if (text[i] !== '<' && text[i] !== '＜') { i++; continue; }
    if (lower.startsWith('<!--', i)) {
      prose(i);
      const end = lower.indexOf('-->', i + 4);
      i = end < 0 ? text.length : end + 3;
      start = i;
      continue;
    }
    const match = lower.slice(i).match(/^[<＜](\/?)([a-z]+)(?=[\s/＞>]|$)/);
    const name = match?.[2];
    if (!match || !CONTROL_NAMES.includes(name)) {
      const partial = lower.slice(i).replace(/^[<＜]\/?/, '');
      if (stream && CONTROL_NAMES.some(n => n.startsWith(partial))) { prose(i); start = text.length; break; }
      const unknownHead = lower.slice(i).match(/^[<＜]\/?[a-z][a-z0-9:_-]*(?=[\s/＞>]|$)/);
      i = unknownHead ? unknownTagNext(text, i + unknownHead[0].length) : i + 1;
      continue;
    }
    const closing = Boolean(match[1]);
    prose(i);
    const { end: headEnd, quote: unclosedQuote } = tagEndInfo(text, i + match[0].length);
    if (headEnd < 0) {
      if (name === 'widget' && !closing && !unclosedQuote) {
        const fullHead = text.slice(i);
        const attrTruncatedAtEof = /\b(?:height|replace)\s*=\s*(?:"[^"]*"?|'[^']*'?|\d*)\s*$/i.test(fullHead.trimEnd());
        if (!stream && !realCode(fullHead.slice(0, 240)) && !attrTruncatedAtEof) {
          proseWidgetHead(Math.min(text.length, i + 7));
          i = Math.min(text.length, i + 7);
          start = i;
          continue;
        }
      }
      tokens.push({ kind: name, raw: text.slice(i), incomplete: true });
      start = text.length;
      break;
    }
    let end = headEnd + 1;
    let body = '';
    if (name === 'widget' && !closing) {
      const attrStr = text.slice(i + match[0].length, headEnd);
      let boundary = widgetEnd(text, lower, end);
      if (boundary && boundary.nestedOpen !== -1 && realCode(text.slice(end, boundary.nestedOpen))) {
        boundary = widgetEndDepth(text, lower, end);
      }
      if (!boundary) {
        const afterHead = text.slice(end, end + 200);
        const attrHasHtml = realCode(attrStr);
        const truncatedRightAfterOpen = /\b(?:height|replace)\s*=/i.test(attrStr)
          && (!afterHead.trim() || /^<(?:[a-z!/]|$)/i.test(afterHead.trim()));
        const suffixControl = /<(?:ACT|LOOKUP|IMAGE|WIDGET|AFFECTION|MEMORY|STATE|BOARD)\b/i.test(text.slice(end));
        if (stream || attrHasHtml || realCode(afterHead) || truncatedRightAfterOpen || suffixControl) {
          tokens.push({ kind: name, raw: text.slice(i), incomplete: true });
          start = text.length;
          break;
        }
        proseWidgetHead(end);
        i = end;
        start = i;
        continue;
      }
      const attrHasHtmlInPair = realCode(attrStr);
      if (!attrHasHtmlInPair && boundary.nestedOpen !== -1 && boundary.nestedOpen < boundary.start) {
        // B13: prose mention before a real component; skip only the mention head.
        const between = text.slice(end, boundary.nestedOpen);
        if (!realCode(between)) {
          if (stream) {
            tokens.push({ kind: name, raw: text.slice(i), incomplete: true });
            start = text.length;
            break;
          }
          proseWidgetHead(end);
          i = end;
          start = i;
          continue;
        }
      }
      body = text.slice(end, boundary.start).trim().replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/, '').trim();
      end = boundary.end;
    } else if ((name === 'think' || name === 'thinking') && !closing) {
      const re = /<\/think(?:ing)?\s*>/gi;
      re.lastIndex = end;
      const close = re.exec(text);
      end = close ? re.lastIndex : text.length;
    } else if (name === 'image' && !closing && !/[/／]\s*[>＞]$/.test(text.slice(i, end))) {
      const paired = text.slice(end).match(/^([^<＜]*)[<＜]\/IMAGE[>＞]/i);
      if (paired) end += paired[0].length;
    }
    tokens.push({ kind: name, raw: text.slice(i, end), body, closing,
      attrs: parseTagAttrs(text.slice(i + match[0].length, headEnd)) });
    i = end;
    start = i;
  }
  prose(text.length);
  return tokens;
}

function stripRetiredBrackets(text) {
  const clean = text.replace(/\[(?:REACT|SEARCH_HISTORY|TRACK|CLOSE_TRACK)\s*:[^\]]*(?:\]|$)/gi, '');
  const start = clean.lastIndexOf('[');
  if (start < 0) return clean;
  const partial = clean.slice(start + 1).toUpperCase();
  return ['REACT', 'SEARCH_HISTORY', 'TRACK', 'CLOSE_TRACK'].some(name => name.startsWith(partial))
    ? clean.slice(0, start) : clean;
}

export function stripToolTags(raw) {
  return stripRetiredBrackets(scanTools(raw, { stream: true }).filter(t => t.kind === 'text').map(t => t.raw).join(''))
    .replace(/\[\s*(?:你|我)?(?:刚才|刚刚|刚)?(?:已经)?(?:给(?:对方|主人|你))?发(?:给(?:对方|主人|你)|来)?了?(?:一)?张\s*(?:照片|图片|自拍|图)?\s*[：:][\s\S]*?(?:\]|$)/g, '')
    .replace(/```(?:html)?\s*```/gi, '');
}

export function extractLookupRequest(raw) {
  for (const token of scanTools(raw)) {
    if (token.kind !== 'lookup' || token.closing || token.incomplete) continue;
    const q = String(token.attrs.q || '').trim().slice(0, 120);
    const type = String(token.attrs.type || 'chat').toLowerCase();
    if (q && (type === 'chat' || type === 'log')) return { q, type };
  }
  return null;
}

// Only LOOKUP is discarded on the second leg; IMAGE/WIDGET/ACT must survive.
export function removeLookupTags(raw) {
  return scanTools(raw).filter(t => t.kind !== 'lookup').map(t => t.raw).join('');
}

function recentLogs(logs) {
  return Object.entries(pruneDailyLogs(logs));
}

function getCharacter(charId) {
  return runtime.state.characters?.find(c => c?.id === charId) || null;
}

function characterArrays(char) {
  return [...new Set([
    char.messages,
    ...(char.branches || []).map(b => b?.messages),
    ...(runtime.state.activeCharId === char.id ? [runtime.state.messages] : [])
  ].filter(Array.isArray))];
}

function searchableMessage(m) {
  return [m.text, m.userImgCaption, m.imgPrompt, m.replyTo?.preview,
    m.fileAttachment?.name, m.fileAttachment?.text, m.fileAttachment?.content].filter(v => typeof v === 'string').join('\n');
}

export function lookupLocalContent(request, charId = runtime.state.activeCharId) {
  const char = getCharacter(charId);
  const terms = [...new Set(String(request?.q || '').trim().toLowerCase().split(/[\s,，、]+/).filter(Boolean))];
  if (!char || !terms.length) return [];
  const matches = text => terms.some(t => text.toLowerCase().includes(t));
  if (request.type === 'log') {
    return recentLogs(char.dailyLogs).sort(([a], [b]) => b.localeCompare(a))
      .flatMap(([date, text]) => text.split(/\r?\n/).filter(matches).map(line => `[${date}] ${line.slice(0, 300)}`)).slice(0, 8).reverse();
  }
  if (request.type !== 'chat') return [];
  // The active timeline is the authority. Other branches are forgotten together,
  // but are not silently mixed into the current conversation's recollections.
  const messages = runtime.state.activeCharId === charId ? runtime.state.messages : char.messages;
  return (messages || []).filter(m => m && !m.forgotten && !m.isError && !m.isDemo && !m.imgPending &&
    ['user', 'assistant'].includes(m.role) && matches(searchableMessage(m))).slice(-8).map(m =>
    `[${m.createdAt ? formatCompactTimeAnchor(m.createdAt) : '较早'}] ${m.role === 'user' ? '用户' : char.name || 'TA'}：${searchableMessage(m).slice(0, 300)}`);
}

export function forgetByKeyword(query, charId = runtime.state.activeCharId) {
  const char = getCharacter(charId);
  const q = String(query || '').trim().toLowerCase();
  if (!char || !q) return false;
  const filterLines = text => String(text || '').split(/\r?\n/).filter(line => !line.toLowerCase().includes(q)).join('\n');
  // 同步过滤撤销快照并清除旧提案，防止恢复已遗忘内容。
  char.memoryMdPrev = filterLines(char.memoryMdPrev);
  char.memoryMd = filterLines(char.memoryMd);
  char.memoryMdPending = null;
  char.memoryUpdatedAt = Date.now();
  char.dailyLogs = Object.fromEntries(recentLogs(char.dailyLogs).map(([day, text]) => [day, filterLines(text)]));
  for (const messages of characterArrays(char)) {
    let changed = false;
    for (const m of messages) {
      if (m && searchableMessage(m).toLowerCase().includes(q)) { m.forgotten = true; changed = true; }
    }
    if (changed) bumpMsgArrayRev(messages);
  }
  runtime.memoryResetEpoch = (runtime.memoryResetEpoch || 0) + 1;
  resetPromptCache(charId);
  scheduleSave({ charId });
  return true;
}

export function parseAssistantOutput(raw) {
  const state = runtime.state;
  const newWidgets = [], boardOps = [], forgottenQueries = [];
  let reaction = '';
  let hasUnclosedWidget = false;
  const imageSource = [];
  for (const token of scanTools(raw)) {
    const { kind, attrs = {} } = token;
    if (kind === 'text' || kind === 'image') { imageSource.push(token.raw); continue; }
    if (token.closing) continue;
    if (kind === 'widget') {
      if (token.incomplete) { hasUnclosedWidget = true; continue; }
      if (isEchoedWidgetBody(token.body, attrs)) continue;
      const height = Number(attrs.height);
      newWidgets.push({ id: `w_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        title: attrs.title || '专属小组件', replace: attrs.replace || '',
        height: Number.isFinite(height) && height > 0 ? Math.max(140, Math.min(460, height)) : 220,
        createdAt: Date.now(), html: token.body });
    } else if (kind === 'act' && !token.incomplete) {
      const op = String(attrs.op || '').toLowerCase();
      if (op === 'react' && !reaction) reaction = String(attrs.emoji || '').trim().slice(0, 16);
      if (op === 'mood') {
        const delta = Number(attrs.delta);
        if (Number.isFinite(delta)) state.affection = Math.max(0, Math.min(100, Math.round((Number(state.affection) || 0) + delta)));
        if (attrs.mood) state.mood = String(attrs.mood).slice(0, 40);
        const char = getCharacter(state.activeCharId);
        if (char) { char.affection = state.affection; char.mood = state.mood; }
      }
      if (op === 'forget' && forgetByKeyword(attrs.q)) forgottenQueries.push(String(attrs.q).trim().toLowerCase());
      if (op === 'board' && boardOps.length < 4) {
        const action = String(attrs.action || '').toLowerCase();
        const text = String(attrs.text || attrs.item || attrs.value || '').trim();
        if (['todo_add', 'todo_done'].includes(action) && text) boardOps.push({ op: action, text: text.slice(0, 80) });
        else if (action === 'widget_patch' && attrs.key) boardOps.push({ op: action,
          title: String(attrs.title || '').trim().slice(0, 40), key: String(attrs.key).trim().slice(0, 32),
          value: attrs.value === undefined ? undefined : String(attrs.value).slice(0, 120), delta: attrs.delta });
      }
    }
  }
  const { resultText, newImages } = parseImageOutput(stripRetiredBrackets(imageSource.join('')), state);
  let bubbles = resultText.split('|||').map(s => s.trim()).filter(Boolean);
  if (state.settings.chatMode !== 'story') bubbles = bubbles.map(b => stripStageDirections(b, false)).filter(Boolean);
  const name = String(state.settings.name || '').trim();
  if (name) {
    const re = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:：]\\s*`);
    bubbles = bubbles.map(b => b.replace(re, '').trim() || b);
  }
  if (hasUnclosedWidget) bubbles.push('组件代码被截断了，让我再试一次吧。');
  return { bubbles, newWidgets, newImages, boardOps, reaction, ...(forgottenQueries.length ? { forgottenQueries } : {}) };
}

function parseLooseImageAttrs(attrStr) {
  const normalized = String(attrStr || '').replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  const attrs = {};
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|"([^"]*$)|'([^']*$)|([^\s"'>]+))/g;
  let m;
  while ((m = re.exec(normalized)) !== null) {
    let val = m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? '';
    if (m[4] !== undefined || m[5] !== undefined) {
      val = val.replace(/[/／]\s*$/, '');
    }
    attrs[m[1].toLowerCase()] = val;
  }
  return attrs;
}

const PHOTO_ECHO_RE = /\[\s*(?:你|我)?(?:刚才|刚刚|刚)?(?:已经)?(?:给(?:对方|主人|你))?发(?:给(?:对方|主人|你)|来)?了?(?:一)?张\s*(?:照片|图片|自拍|图)?\s*[：:]\s*([\s\S]{4,1200}?)\s*\]/g;
// 描述自己在说「基于原图改」而不是「新拍一张」
const ECHO_EDIT_HINT_RE = /(基于参考图|局部修改|保持[^。；;\n]{0,20}不变|原图|上一张|这张图|刚才那张|改图|修图|换(?:了|成|个|一)|把[^。；;\n]{0,12}改)/;

const WIDGET_PLACEHOLDER_BODY = /^(?:\.{2,}|…+|完整\s*HTML|html\s*代码|此处省略)/i;
// 自家 [组件] 真实示范正文的特征：以「断网HTML/JS」开头，或同时含 Bridge 读写规范与「不要套 <!DOCTYPE>」说明
const WIDGET_EXAMPLE_PREFIX_RE = /^断网\s*HTML\s*\/\s*JS/i;
const WIDGET_EXAMPLE_BRIDGE_RE = /CompanionBridge\.getState\(\)\s*\/\s*saveState\(obj\)/;
const WIDGET_EXAMPLE_SHELL_RE = /不要套\s*<!DOCTYPE>/i;

function isEchoedWidgetBody(body, attrs = {}) {
  const b = String(body || '').trim();
  if (!b) return true;
  // ① 自家示范正文特征：必须放在 hasMarkup 之前，否则含 <style>/<script> 的示范体会被当成真组件放过
  if (WIDGET_EXAMPLE_PREFIX_RE.test(b)) return true;
  if (WIDGET_EXAMPLE_BRIDGE_RE.test(b) && WIDGET_EXAMPLE_SHELL_RE.test(b)) return true;
  // ② 标签属性仍是示范占位（title="名称" replace="改旧填原名"）时，正文一律视为回显
  if (String(attrs.title || '').trim() === '名称' && String(attrs.replace || '').trim() === '改旧填原名') return true;
  // ③ 占位文案：`...` / `完整HTML` 之类
  if (WIDGET_PLACEHOLDER_BODY.test(b)) return true;
  // ④ 真组件一定带标签结构；没有结构且极短的多半是 `...` 占位
  const hasMarkup = /<(?:style|div|script|section|main|button|table|canvas|svg|ul|ol|p|h[1-6]|span)\b/i.test(b);
  if (hasMarkup) return false;
  return b.length < 30 || /^[.\u2026。\s]+$/.test(b);
}

function isEchoedImageTag(prompt, change, keep, userText = '') {
  const p = String(prompt || '').trim();
  const c = String(change || '').trim();
  const k = String(keep || '').trim();
  const u = String(userText || '');
  if (c && IMAGE_CHANGE_PLACEHOLDERS.has(c)) return true;
  if (p && IMAGE_PROMPT_PLACEHOLDERS.has(p)) return true;
  if (p && IMAGE_ECHO_OPENERS.some(opener => p.startsWith(opener))) return true;
  if (c && IMAGE_ECHO_OPENERS.some(opener => c.startsWith(opener))) return true;
  // Delta 示范行：change+keep 整行照抄 → 回显；只抄 change 时，用户本轮没提过这件事才算回显，
  // 避免用户真的说「把黑衬衫换成深紫色」时被误杀。
  for (const sig of IMAGE_ECHO_DELTA_SIGNATURES) {
    if (c !== sig.change) continue;
    if (k === sig.keep) return true;
    if (!u.includes(sig.key)) return true;
  }
  return false;
}

function pushParsedImageTag(attrs, offset, state, newImages) {
  const prompt = String(attrs?.prompt || '').trim();
  const change = String(attrs?.change || '').trim();
  const keepAttr = String(attrs?.keep || '').trim();
  if (!prompt && !change) return false;
  const lastUserMsg = [...(state.messages || [])].reverse().find(m => m && !m.forgotten && m.role === 'user' && m.text);
  // v1.2.0 Stage A：示例标签回显 → 丢弃，不入队生成
  if (isEchoedImageTag(prompt, change, keepAttr, lastUserMsg?.text || '')) return false;
  const configuredSize = getEffectiveImageSize();
  const hasCustomSize = Boolean(String(state.settings.imgCustomSize || '').trim());
  const userExplicitOrient = /(横图|横屏|宽屏|竖图|竖屏|方图|正方形|壁纸|16[:：]9|9[:：]16|3[:：]4|1[:：]1|\d{3,4}\s*[xX*]\s*\d{3,4})/.test(lastUserMsg?.text || '');
  const attrSize = String(attrs?.size || '').trim();
  const chosenSize = (hasCustomSize || !userExplicitOrient || !attrSize) ? configuredSize : attrSize;
  const rawSubject = String(attrs?.subject || '').trim().toLowerCase();
  const subject = (rawSubject === 'self' || rawSubject === 'scene') ? rawSubject : 'auto';
  const rawMode = String(attrs?.mode || '').trim().toLowerCase();
  const mode = rawMode === 'edit' ? 'edit' : (rawMode === 't2i' ? 't2i' : '');
  newImages.push({
    prompt,
    _order: Number(offset) || 0,
    // v1.1.0 严格 Delta 语法：change/keep 只在显式 ref="last" 走改图时才合成进 prompt
    change,
    keep: keepAttr,
    mode,
    isDeltaPrompt: false,
    size: chosenSize,
    ref: String(attrs?.ref || '').trim().toLowerCase(),
    subject
  });
  return true;
}


function parseImageOutput(input, state) {
  let resultText = input;
  const newImages = [];
  const echoedPhotoDescs = [];
  // v1.3.3 P2-5：属性值里带 ">"（如 prompt="屏幕上有个 > 箭头"）时，旧的 [^>]*? 会提前截断，
  // 让整条标签解析失败。这里允许引号内出现任意字符，只有引号外才把 > 当结束符。
  const removedImageSpans = [];
  const runImagePass = (regex, onMatch) => {
    let passRemoved = 0;
    const prevSpans = removedImageSpans.slice();
    resultText = resultText.replace(regex, (...args) => {
      const match = args[0];
      const offset = Number(args[args.length - 2]) || 0;
      const curAfterOffset = offset - passRemoved;
      let sourceOrder = offset;
      for (const span of prevSpans) {
        if (span.afterStart <= offset) sourceOrder += span.length;
      }
      for (const span of prevSpans) {
        if (span.afterStart > curAfterOffset) span.afterStart -= match.length;
      }
      removedImageSpans.push({ afterStart: curAfterOffset, length: match.length });
      passRemoved += match.length;
      onMatch(sourceOrder, ...args);
      return '';
    });
  };
  // 预先捕获带标签体写法的 <IMAGE ...>画面描述</IMAGE>（含全角尖括号），避免第一轮把开标签吃掉后遗留标签体
  runImagePass(/[<＜]IMAGE\b((?:"[^"]*"|'[^']*'|[^>"'＜＞])*?)(?<![/／])[>＞]([^<＜]*?\S[^<＜]*?)[<＜]\/IMAGE[>＞]/gi, (sourceOrder, _match, attrStr, body) => {
    const attrs = parseLooseImageAttrs(attrStr);
    if (!attrs.prompt && !attrs.change) attrs.prompt = String(body || '').trim();
    pushParsedImageTag(attrs, sourceOrder, state, newImages);
  });
  // 第一轮：保持现有严格正则不变（确保合法引号内包含 > 的 prompt 依然准确解析）
  runImagePass(/<IMAGE\b((?:"[^"]*"|'[^']*'|[^>"'])*?)\/?>(?:<\/IMAGE>)?/gi, (sourceOrder, _match, attrStr) => {
    pushParsedImageTag(parseTagAttrs(attrStr), sourceOrder, state, newImages);
  });
  // 第二轮：宽松容错正则，处理漏打末尾引号、全角尖括号或未闭合标签；无论提取是否成功都彻底剥离源码
  runImagePass(/[<＜]IMAGE\b((?:"[^"]*"|'[^']*'|[\s\S])*?)(?:[/／]?\s*[>＞](?:[<＜]\/IMAGE[>＞])?|(?=\|\|\|)|$)/gi, (sourceOrder, _match, attrStr) => {
    pushParsedImageTag(parseLooseImageAttrs(attrStr), sourceOrder, state, newImages);
  });
  resultText = resultText.replace(/[<＜]\/IMAGE[>＞]/gi, '');

  // Only the leftover prose can contain the echoed marker: tags are already gone by now.
  resultText = resultText.replace(PHOTO_ECHO_RE, (_, desc, offset) => {
    const d = String(desc || '').trim();
    let sourceOrder = Number(offset) || 0;
    for (const span of removedImageSpans) {
      if (span.afterStart <= offset) sourceOrder += span.length;
    }
    if (d.length >= 4) echoedPhotoDescs.push({ desc: d, order: sourceOrder });
    return '';
  }).trim();

  resultText = resultText
    .replace(/```(?:html)?\s*```/gi, '')
    .replace(/^\s*```(?:html)?\s*$/gim, '');

  // Recover old bracket markers alongside real IMAGE tags, not only when the reply has no tags.
  // Merge in source order, deduplicate normalized prompt/change/ref, then enforce the global cap.
  if (echoedPhotoDescs.length) {
    const lastUser = [...(state.messages || [])].reverse().find(m => m && !m.forgotten && m.role === 'user' && m.text);
    const lastUserText = String(lastUser?.text || '');
    const imgInfo = getPromptImageInfo();
    const wantsPhoto = PHOTO_INTENT_RE.test(lastUserText);
    const wantsEdit = Boolean(imgInfo) && (STRICT_EDIT_RE.test(lastUserText) || VISUAL_DELTA_RE.test(lastUserText));
    const wantsNewShot = NEW_SHOT_INTENT_RE.test(lastUserText);
    const recovered = [];
    if (isImageGenReady()) {
      for (const entry of echoedPhotoDescs) {
        const desc = entry.desc.slice(0, 400);
        const descSaysEdit = Boolean(imgInfo) && ECHO_EDIT_HINT_RE.test(desc);
        const asEdit = Boolean(imgInfo) && !wantsNewShot && (wantsEdit || descSaysEdit);
        if (!wantsPhoto && !asEdit) continue;
        if (asEdit) {
          const hasEditPrefix = /^(?:基于参考图|Edit the reference image)/i.test(desc);
          recovered.push({
            prompt: desc,
            change: hasEditPrefix ? '' : desc,
            keep: '',
            mode: 'edit',
            isDeltaPrompt: hasEditPrefix,
            echoRecovered: true,
            size: imgInfo.size || getEffectiveImageSize(),
            ref: 'last',
            subject: imgInfo.imgSubject || 'auto',
            _order: entry.order
          });
        } else {
          recovered.push({
            prompt: desc,
            size: getEffectiveImageSize(),
            ref: '',
            subject: 'auto',
            _order: entry.order
          });
        }
      }
    }
    newImages.push(...recovered);
  }
  if (newImages.length) {
    const normalizeImageKeyPart = value => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const seenImages = new Set();
    const merged = newImages
      .map((img, index) => ({ img, index }))
      .sort((a, b) => ((a.img._order || 0) - (b.img._order || 0)) || (a.index - b.index))
      .filter(({ img }) => {
        const key = [img.prompt, img.change, img.ref].map(normalizeImageKeyPart).join('\u0000');
        if (seenImages.has(key)) return false;
        seenImages.add(key);
        return true;
      })
      .slice(0, 3)
      .map(({ img }) => img);
    newImages.splice(0, newImages.length, ...merged);
    for (const img of newImages) delete img._order;
  }
  if (echoedPhotoDescs.length && !newImages.length && !resultText.trim()) {
    resultText = '（这张照片没发出去，再跟我说一次？）';
  }

  // v1.1.0 分层 ref="last" 门控（按优先级执行，兼容单轮最多 3 张图）：
  // 1. 用户本轮亲自发了参考图 → 单图无条件保留/补齐 ref="last"；多图只作用于未标为新场景的图；
  // 2. 明确重拍否决（NEW_SHOT_INTENT_RE）→ 强制置空 ref；
  // 3. 模型显式写了 ref="last" → 命中 STRICT_EDIT_RE / VISUAL_DELTA_RE，或处于热窗期且
  //    （未命中 PURE_PRAISE_RE 且（命中 HOT_WINDOW_TWEAK_RE 或写出完整 Delta 改图标签））才信任放行，否则强制置空防误切；
  // 4. 模型漏写 ref="last" → 同轮已有显式 ref 的图不强改其余 t2i 图；主体类型冲突不补；
  //    仅当存在近期历史图且命中 STRICT_EDIT_RE 或（热窗期内命中 VISUAL_DELTA_RE）才自动补全。
  if (newImages.length) {
    const msgs = state.messages || [];
    const lastUser = [...msgs].reverse().find(m => m && !m.forgotten && m.role === 'user' && !m.imgPending);
    const userSentRefThisTurn = Boolean(lastUser && lastUser.image && !lastUser.imgPending);
    const lastUserText = String(lastUser?.text || '');
    const strictEdit = STRICT_EDIT_RE.test(lastUserText);
    const visualDelta = VISUAL_DELTA_RE.test(lastUserText);
    const wantsNewShot = NEW_SHOT_INTENT_RE.test(lastUserText);
    const hotWindowTweak = HOT_WINDOW_TWEAK_RE.test(lastUserText);
    const purePraise = PURE_PRAISE_RE.test(lastUserText.trim());
    // v1.3.3 P0-5：热窗改按「轮次」算，不再按消息条数。
    // 原来 slice(-4) 是数最近 4 条消息，单轮用 ||| 拆成 3 条气泡就能把刚发的图挤出窗口，
    // 促使 hotWindowActive 变 false、ref="last" 被清空，合法的改图请求被静默丢弃。
    // findLastChatImageInfo 自带 12 条扫描上界，不会把很久以前的图误判成热窗。
    const lastImgInfo = getPromptImageInfo();
    const hotWindowActive = Boolean(lastImgInfo && lastImgInfo.turnsAgo <= 3);
    const hasRecentImage = Boolean(lastImgInfo);
    const lastSubject = lastImgInfo?.imgSubject || 'auto';
    const explicitRefCount = newImages.filter(im => im.ref === 'last').length;
    const hiddenLastImage = [...msgs].reverse().find(m => m?.image && !m.imgPending)?.forgotten === true;
    for (const img of newImages) {
      if (hiddenLastImage && !userSentRefThisTurn) { img.ref = ''; continue; }
      if (wantsNewShot && !userSentRefThisTurn) { img.ref = ''; continue; }
      if (userSentRefThisTurn && newImages.length === 1) {
        img.ref = 'last';
        continue;
      }
      if (img.ref === 'last') {
        // v1.6.3：12 条扫描窗内存在历史照片时，只要模型按规范输出完整 Delta 改图标签
        // 且本轮非纯夸奖（热窗内或命中拍照意图/主动配图），一律信任放行，不再在 4+ 轮静默丢弃。
        const isCompleteDeltaTag = img.mode === 'edit' && Boolean(img.change) && Boolean(img.keep);
        const trusted = img.echoRecovered || userSentRefThisTurn || strictEdit || visualDelta ||
          (hotWindowActive && !purePraise && hotWindowTweak) ||
          (hasRecentImage && !purePraise && isCompleteDeltaTag &&
            (hotWindowActive || PHOTO_INTENT_RE.test(lastUserText) || state.settings.imgTrigger === 'auto'));
        if (!trusted) img.ref = '';
      } else if (!img.ref) {
        if (explicitRefCount > 0) continue; // 同轮已有显式改图，绝不再强改其余 t2i 图
        const subjectConflict = hasRecentImage && (
          (lastSubject === 'self' && img.subject === 'scene') ||
          (lastSubject === 'scene' && img.subject === 'self'));
        if (subjectConflict) continue;
        const shouldFill = hasRecentImage && (strictEdit || (hotWindowActive && visualDelta));
        if (shouldFill) img.ref = 'last';
      }
    }
    // 严格 Delta 语法合成：仅当 change 有效且最终走改图（显式 ref="last"）时才写入结构化编辑指令；
    // 严禁因只写了 mode="edit" 但漏写 ref 就隐式补 ref="last"。
    for (const img of newImages) {
      if (img.change && img.ref === 'last') {
        const lang = resolveImagePromptLang(true);
        const keepText = img.keep || (lang === 'en'
          ? 'the same person, face, hairstyle, subject and composition'
          : '原图人物五官、发型、主体与构图');
        img.prompt = lang === 'en'
          ? `Edit the reference image locally: ${img.change}. Keep ${keepText} unchanged.`
          : `基于参考图进行局部修改：${img.change}；保持${keepText}不变。`;
        img.isDeltaPrompt = true;
      }
    }
    // 完整 Delta 降级兜底：仅当存在历史图（如因重拍意图清除了 ref）且非纯夸赞时，
    // 合成为文生图 prompt 兜底出图，防止静默吞图；无任何历史图（!hasRecentImage）时保持拒画。
    for (const img of newImages) {
      if (!img.prompt && img.change && img.keep && hasRecentImage && !purePraise) {
        img.prompt = `${img.keep}，${img.change}`;
      }
    }
    // 只写了 change 却没能走改图（未显式 ref="last" 且门控未补）：没有可用的文生图内容，丢弃，
    // 避免把「换衣服」指令当成全新画面去画。
    for (let i = newImages.length - 1; i >= 0; i--) {
      if (!newImages[i].prompt) newImages.splice(i, 1);
    }
  }

  return { resultText, newImages };
}
