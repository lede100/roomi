// v1.5.0 统一非流式 LLM 调用与 JSON 提取基础设施（P2-3 / P1-8）
// 职责：
//   1. 统一 /chat/completions 非流式请求、thinking 兼容探测与重试；
//   2. 严格只在 thinking 相关报错且重试成功时才记入 nonThinkingModels 缓存；
//   3. try/finally 自动释放 fetchWithTimeout 挂载的 res.__cleanupAbort，消除信号监听泄漏；
//   4. 统一字符串感知的 JSON 对象抽取器（替代易被正文花括号截断的 indexOf/lastIndexOf）。
import { isModelMarkedNoThinking, markModelFieldUnsupported } from './state.js';
import { fetchWithTimeout } from './utils.js';

const THINKING_UNSUPPORTED_RE = /(thinking|unknown[_ ]field|extra[_ ]inputs|unrecognized[_ ]request|unsupported[_ ]param|additional[_ ]properties|not[_ ]allowed)/i;

function stripThinkInline(rawText) {
  return String(rawText || '')
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*$/gi, '');
}

export function extractFirstJsonObject(rawText) {
  const cleaned = stripThinkInline(rawText).trim();
  if (!cleaned) return null;
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const src = fence ? fence[1].trim() : cleaned;
  let searchFrom = 0;
  while (searchFrom < src.length) {
    const start = src.indexOf('{', searchFrom);
    if (start === -1) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let matchedEnd = -1;
    for (let i = start; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        if (esc) { esc = false; }
        else if (ch === '\\') { esc = true; }
        else if (ch === '"') { inStr = false; }
      } else {
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            matchedEnd = i;
            break;
          }
        }
      }
    }
    if (matchedEnd !== -1) {
      try {
        return JSON.parse(src.slice(start, matchedEnd + 1));
      } catch {}
    }
    searchFrom = start + 1;
  }
  return null;
}

export async function callChatCompletion({
  baseUrl,
  apiKey = '',
  model,
  messages,
  temperature = 0.2,
  maxTokens = 0,
  timeoutMs = 45000,
  signal = null,
  disableThinking = true
} = {}) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const cleanModel = String(model || '').trim();
  if (!cleanBase || !cleanModel) {
    return { ok: false, status: 0, text: '', error: 'missing_config' };
  }
  const url = `${cleanBase}/chat/completions`;
  const headers = {
    'Content-Type': 'application/json',
    ...(String(apiKey || '').trim() ? { Authorization: `Bearer ${String(apiKey).trim()}` } : {})
  };

  const reqBody = {
    model: cleanModel,
    temperature,
    stream: false,
    messages
  };
  if (maxTokens > 0) reqBody.max_tokens = maxTokens;
  if (disableThinking && !isModelMarkedNoThinking(cleanModel, cleanBase)) {
    reqBody.thinking = { type: 'disabled' };
  }

  const readBodyWithDeadline = (promise, resObj, deadlineAt) => {
    const leftMs = Math.max(0, deadlineAt - Date.now());
    let timer = null;
    let timedOut = false;
    const safePromise = Promise.resolve(promise).catch(err => {
      if (timedOut) return null;
      throw err;
    });
    return Promise.race([
      safePromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const err = new Error(`响应读取超时（已等待 ${Math.round(timeoutMs / 1000)} 秒），请重试`);
          err.name = 'TimeoutError';
          err.isTimeout = true;
          reject(err);
          try { resObj?.__abort?.(); } catch {}
        }, leftMs);
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };

  const doPost = async (payload) => {
    let res = null;
    const deadlineAt = Date.now() + Math.max(1000, timeoutMs);
    try {
      res = await fetchWithTimeout(url, {
        method: 'POST',
        ...(signal ? { signal } : {}),
        headers,
        body: JSON.stringify(payload)
      }, timeoutMs);
      if (res.ok) {
        let json = null;
        try {
          json = await readBodyWithDeadline(res.json(), res, deadlineAt);
        } catch (readErr) {
          if (readErr?.isTimeout || readErr?.name === 'AbortError') throw readErr;
          return {
            ok: false,
            status: res.status,
            text: '',
            error: 'invalid_json',
            errText: readErr?.message || '响应不是有效 JSON',
            err: readErr
          };
        }
        const firstChoice = Array.isArray(json?.choices) ? json.choices[0] : null;
        const content = firstChoice?.message?.content;
        let protocolError = '';
        if (!json || typeof json !== 'object' || Array.isArray(json)) protocolError = '响应缺少任务结果对象';
        else if (Object.prototype.hasOwnProperty.call(json, 'error') && json.error != null) {
          protocolError = String(json.error?.message || json.error || '上游返回错误').slice(0, 300);
        } else if (!Array.isArray(json.choices) || !json.choices.length) protocolError = '响应缺少 choices';
        else if (!firstChoice?.message || typeof firstChoice.message !== 'object') protocolError = '响应缺少 choices[0].message';
        // Empty string is a valid completion (for example, a length-limited or intentionally empty answer).
        // Other shapes, including null and stringified objects, are not silently converted into a false success.
        else if (typeof content !== 'string') protocolError = 'choices[0].message.content 必须是字符串';
        if (protocolError) {
          return { ok: false, status: res.status, text: '', error: 'invalid_response', errText: protocolError };
        }
        return { ok: true, status: res.status, text: content.trim(), errText: '' };
      }
      let errText = '';
      try {
        errText = await readBodyWithDeadline(res.text(), res, deadlineAt);
      } catch (readErr) {
        if (readErr?.isTimeout || readErr?.name === 'AbortError') throw readErr;
      }
      return { ok: false, status: res.status, text: '', errText };
    } catch (err) {
      return { ok: false, status: 0, text: '', errText: err?.message || 'network_error', aborted: err?.name === 'AbortError', err };
    } finally {
      if (typeof res?.__cleanupAbort === 'function') {
        try { res.__cleanupAbort(); } catch {}
      }
    }
  };

  let out = await doPost(reqBody);
  if (out.aborted || signal?.aborted) {
    return { ok: false, status: out.status, text: '', error: 'aborted', aborted: true };
  }

  // 仅当错误明确指向 thinking / 未知参数时剥离并重试，且只有重试成功才缓存标记
  if (!out.ok && (out.status === 400 || out.status === 422) && reqBody.thinking && THINKING_UNSUPPORTED_RE.test(out.errText || '')) {
    const retryBody = { ...reqBody };
    delete retryBody.thinking;
    out = await doPost(retryBody);
    if (out.aborted || signal?.aborted) {
      return { ok: false, status: out.status, text: '', error: 'aborted', aborted: true };
    }
    if (out.ok) {
      markModelFieldUnsupported('nonThinkingModels', cleanModel, cleanBase);
    } else if ((out.status === 400 || out.status === 422) && retryBody.max_tokens) {
      const noMaxBody = { ...retryBody };
      delete noMaxBody.max_tokens;
      out = await doPost(noMaxBody);
    }
  } else if (!out.ok && (out.status === 400 || out.status === 422) && reqBody.max_tokens) {
    const noMaxBody = { ...reqBody };
    delete noMaxBody.max_tokens;
    out = await doPost(noMaxBody);
  }

  return out;
}
