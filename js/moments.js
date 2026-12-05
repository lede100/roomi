// Companion Moments Feed Engine (Independent feed with Likes, Comments & In-Character Replies)
import { runtime, getEffectiveChatConfig, scheduleSave } from './state.js';
import { stripThinkingTags } from './prompt.js';
import { todayKey } from './utils.js';
import { callChatCompletion } from './llm-client.js';

const momentInFlight = new Set();

export function getAllMoments() {
  if (!Array.isArray(runtime.state.moments)) runtime.state.moments = [];
  return runtime.state.moments;
}

export async function publishMomentForChar(charId = runtime.state.activeCharId, { force = false } = {}) {
  const char = (runtime.state.characters || []).find(c => c.id === charId);
  if (!char) return { ok: false, reason: 'no_char' };
  if (momentInFlight.has(charId)) return { ok: false, reason: 'busy' };

  const startStateRef = runtime.state;
  const today = todayKey();
  const initList = getAllMoments();
  if (!force && initList.some(m => m && m.charId === charId && m.date === today)) {
    return { ok: false, reason: 'exists_today' };
  }

  const { baseUrl, apiKey, model } = getEffectiveChatConfig(charId);
  if (!baseUrl || !apiKey || !model) return { ok: false, reason: 'no_api' };

  const recentChats = (char.messages || [])
    .filter(m => m && !m.forgotten && !m.isDemo && !m.isError && m.text)
    .slice(-8)
    .map(m => `${m.role === 'user' ? '对方' : char.name}: ${String(m.text).slice(0, 90)}`)
    .join('\n');

  momentInFlight.add(charId);
  try {
    const prompt = `请你以「${char.name}」的身份发一条朋友圈/动态。
要求：
1. 严格符合你的人设与当下心情（${char.mood || '平静'}），30~110 字，像真实生活里的随手一发，不要带话题标签（#）或引号。
2. 只输出动态正文，不要任何前缀或解释。

【你的人设】
${String(char.soulMd || char.persona || '').slice(0, 400)}

【最近聊天参考（可自然呼应，不要硬搬）】
${recentChats || '暂无'}`;

    const res = await callChatCompletion({
      baseUrl,
      apiKey,
      model,
      temperature: 0.8,
      timeoutMs: 35000,
      messages: [
        { role: 'system', content: '你只输出一条自然的短动态正文。' },
        { role: 'user', content: prompt }
      ]
    });
    if (!res.ok) return { ok: false, reason: `http_${res.status || 0}` };

    const text = stripThinkingTags(res.text || '').trim().replace(/^["「]|["」]$/g, '').slice(0, 260);
    if (!text) return { ok: false, reason: 'empty' };
    if (runtime.state !== startStateRef) return { ok: false, reason: 'state_replaced' };
    const destChar = (runtime.state.characters || []).find(c => c && c.id === charId);
    if (!destChar) return { ok: false, reason: 'no_char' };

    const item = {
      id: `mom_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      charId,
      charName: destChar.name,
      text,
      image: '',
      likes: [],
      comments: [],
      date: today,
      createdAt: Date.now()
    };
    // P2-24: 返回后重新读取最新数组，避免期间其它操作替换数组引用导致新动态丢失
    const list = getAllMoments();
    list.unshift(item);
    if (list.length > 120) list.length = 120;
    scheduleSave({ charId, store: 'moments' });
    return { ok: true, item };
  } catch (err) {
    return { ok: false, reason: err?.message || 'error' };
  } finally {
    momentInFlight.delete(charId);
  }
}

export function toggleLikeMoment(momentId) {
  const item = getAllMoments().find(m => m && m.id === momentId);
  if (!item) return false;
  if (!Array.isArray(item.likes)) item.likes = [];
  const idx = item.likes.indexOf('user');
  if (idx >= 0) item.likes.splice(idx, 1);
  else item.likes.push('user');
  scheduleSave({ store: 'moments' });
  return idx < 0;
}

export async function commentOnMoment(momentId, commentText) {
  const clean = String(commentText || '').trim().slice(0, 180);
  if (!clean) return { ok: false, reason: 'empty' };
  const item = getAllMoments().find(m => m && m.id === momentId);
  if (!item) return { ok: false, reason: 'not_found' };
  if (!Array.isArray(item.comments)) item.comments = [];

  const userName = runtime.state.settings.userName || '我';
  item.comments.push({
    id: `cmt_${Date.now()}_u`,
    author: userName,
    isUser: true,
    text: clean,
    createdAt: Date.now()
  });
  scheduleSave({ store: 'moments' });

  const char = (runtime.state.characters || []).find(c => c.id === item.charId);
  if (!char) return { ok: true, replied: false };
  const { baseUrl, apiKey, model } = getEffectiveChatConfig(char.id);
  if (!baseUrl || !apiKey || !model) return { ok: true, replied: false };

  const startStateRef = runtime.state;
  const startLibEpoch = runtime.libraryEpoch || 0;
  try {
    const res = await callChatCompletion({
      baseUrl,
      apiKey,
      model,
      temperature: 0.78,
      timeoutMs: 30000,
      messages: [
        { role: 'system', content: `你是「${char.name}」。人设：${String(char.soulMd || char.persona || '').slice(0, 350)}。请用一句话（10~55字）自然回复对方在你动态下的评论，不要加引号或前缀。` },
        { role: 'user', content: `你刚发的动态：「${item.text}」\n${userName} 评论说：「${clean}」\n请直接写出你的回复：` }
      ]
    });
    if (res.ok) {
      const replyText = stripThinkingTags(res.text || '').trim().replace(/^["「]|["」]$/g, '').slice(0, 140);
      if (replyText) {
        if (runtime.state !== startStateRef || (runtime.libraryEpoch || 0) !== startLibEpoch) {
          return { ok: true, replied: false };
        }
        const liveChar = (runtime.state.characters || []).find(c => c && c.id === item.charId);
        const liveItem = getAllMoments().find(m => m && m.id === momentId);
        if (!liveChar || !liveItem) {
          return { ok: true, replied: false };
        }
        if (!Array.isArray(liveItem.comments)) liveItem.comments = [];
        liveItem.comments.push({
          id: `cmt_${Date.now()}_a`,
          author: liveChar.name,
          isUser: false,
          text: replyText,
          createdAt: Date.now()
        });
        scheduleSave({ store: 'moments' });
        return { ok: true, replied: true, replyText };
      }
    }
  } catch {}
  return { ok: true, replied: false };
}
