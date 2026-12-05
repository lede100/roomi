// v1.4.0 轻量副模型通道：专接后台记忆提炼、事件卡归档、日记/图注等短任务。
// 与主对话完全解耦——不占 runtime.isBusy、不写流式回调，失败一律静默返回空串。
import { runtime, getEffectiveChatConfig, isModelMarkedNonVision } from './state.js';
import { normalizeEndpointUrl } from './utils.js';
import { callChatCompletion, extractFirstJsonObject } from './llm-client.js';

export function getUtilityConfig() {
  const st = runtime.state?.settings || {};
  const chat = getEffectiveChatConfig();
  const model = String(st.utilityModel || '').trim() || chat.model;
  const rawUtilityBase = String(st.utilityBaseUrl || '').trim();
  const baseUrl = rawUtilityBase || chat.baseUrl;
  const ownKey = String(st.utilityApiKey || '').trim();
  // P1-02: 副模型指向不同端点且未配置专属 Key 时，禁止继承主对话 Key，避免凭据发往陌生 URL
  const sameEndpoint = !rawUtilityBase || normalizeEndpointUrl(rawUtilityBase) === normalizeEndpointUrl(chat.baseUrl);
  const apiKey = ownKey || (sameEndpoint ? chat.apiKey : '');
  if (!baseUrl || !model) return null;
  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiKey,
    model,
    isDedicated: Boolean(String(st.utilityModel || '').trim())
  };
}

export async function callUtilityLLM(messages, opts = {}) {
  const cfg = getUtilityConfig();
  if (!cfg) return '';
  const res = await callChatCompletion({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
    messages,
    temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.3,
    maxTokens: opts.maxTokens || 0,
    timeoutMs: opts.timeoutMs || 45000,
    disableThinking: opts.disableThinking !== false
  });
  return res.ok ? res.text : '';
}

// v1.5.0 P2-3：统一复用字符串感知括号配平解析器（保留 parseJsonLoose 导出别名兼容旧引用）
export { extractFirstJsonObject as parseJsonLoose };

// v1.4.0 用户发图图注：用主对话模型（必须支持视觉）生成 25~40 字客观描述，
// 让「用户发过一张照片」在几十轮后仍然可被想起来，而不是退化成一个 [图片] 占位符。
export async function describeUserImage(imageRef, opts = {}) {
  const chat = getEffectiveChatConfig();
  if (!chat?.baseUrl || !chat?.model) return '';
  if (isModelMarkedNonVision(chat.model, chat.baseUrl)) return '';
  let dataUrl = String(imageRef || '');
  if (dataUrl.startsWith('media:')) {
    try {
      const { readMediaAsDataUrl } = await import('./media-store.js');
      dataUrl = await readMediaAsDataUrl(imageRef);
    } catch { dataUrl = ''; }
  }
  if (!dataUrl || !dataUrl.startsWith('data:image')) return '';
  try {
    const res = await callChatCompletion({
      baseUrl: chat.baseUrl,
      apiKey: chat.apiKey,
      model: chat.model,
      temperature: 0.2,
      maxTokens: 120,
      timeoutMs: opts.timeoutMs || 40000,
      disableThinking: opts.disableThinking !== false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '用 25~40 个汉字客观描述这张照片里看得见的内容（人物在做什么、场景、明显物件）。只写看到的，不猜测情绪，不加评价，不要标点开场。' },
          { type: 'image_url', image_url: { url: dataUrl } }
        ]
      }]
    });
    if (!res.ok) return '';
    const { stripThinkingTags } = await import('./prompt.js');
    const text = stripThinkingTags(res.text || '').replace(/\s+/g, ' ').trim();
    return text.slice(0, 80);
  } catch {
    return '';
  }
}
