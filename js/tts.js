// v1.4.0 语音条引擎：OpenAI 兼容 TTS（POST {baseUrl}/audio/speech）
// 设计原则：默认关闭、失败静默降级（只弹一次轻提示）、生成结果按「模型+音色+文本」去重。
import { runtime, getEffectiveChatConfig, showWarn } from './state.js';
import { saveMediaFromBytes, resolveMediaSrc, isMediaRef } from './media-store.js';

const TTS_TIMEOUT_MS = 60000;
const MAX_INPUT_CHARS = 2000;
const inflight = new Map();

function mp3FrameLengthAt(bytes, offset) {
  if (offset + 4 > bytes.length || bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) return 0;
  const second = bytes[offset + 1];
  const version = (second >> 3) & 0x03;
  const layer = (second >> 1) & 0x03;
  if (version === 1 || layer !== 1) return 0; // Only complete MPEG Layer III frames are accepted.
  const third = bytes[offset + 2];
  const bitrateIndex = (third >> 4) & 0x0f;
  const sampleIndex = (third >> 2) & 0x03;
  if (!bitrateIndex || bitrateIndex === 15 || sampleIndex === 3) return 0;
  const mpeg1 = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const mpeg2 = [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const bitrates = version === 3 ? mpeg1 : mpeg2;
  const sampleRates = version === 3 ? [44100, 48000, 32000] : (version === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000]);
  const kbps = bitrates[bitrateIndex - 1];
  const coefficient = version === 3 ? 144 : 72;
  return Math.floor((coefficient * kbps * 1000) / sampleRates[sampleIndex]) + ((third >> 1) & 1);
}

function isLikelyMp3Bytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return false;
  let start = 0;
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
    start = 10 + size + ((bytes[5] & 0x10) ? 10 : 0);
  }
  const limit = Math.min(bytes.length - 1, start + 4096);
  for (let i = start; i < limit; i++) {
    const frameLength = mp3FrameLengthAt(bytes, i);
    // A header alone is not evidence of a complete audio frame; truncation must fail closed.
    if (frameLength > 0 && i + frameLength <= bytes.length) return true;
  }
  return false;
}

// 语音条时长估算：中文约 4.2 字/秒，英文按字符折算，下限 1 秒
export function estimateSpeechSeconds(text) {
  const s = String(text || '').trim();
  if (!s) return 0;
  const cjk = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  const rest = s.length - cjk;
  return Math.max(1, Math.round(cjk / 4.2 + rest / 9));
}

// override：设置页试听用的临时配置。传了就不读 runtime，避免「试听改全局 → finally 覆盖用户刚保存的值」。
export function getTtsConfig(override = null) {
  const st = runtime.state?.settings || {};
  const provider = override ? override.provider : st.ttsProvider;
  if (provider !== 'openai') return null;
  const chat = getEffectiveChatConfig();
  const reuse = override ? override.reuse !== false : st.ttsReuseChat !== false;
  const baseUrl = String((reuse ? chat.baseUrl : (override ? override.baseUrl : st.ttsBaseUrl)) || '').trim();
  const apiKey = String((reuse ? chat.apiKey : (override ? override.apiKey : st.ttsApiKey)) || '').trim();
  const model = String((override ? override.model : st.ttsModel) || '').trim();
  if (!baseUrl || !model) return null;
  const activeChar = (runtime.state?.characters || []).find(c => c && c.id === runtime.state.activeCharId);
  // 试听时优先用输入框里的音色，正常播放仍让角色专属音色覆盖全局
  const overrideVoice = String(override?.voice || '').trim();
  const charVoice = override ? '' : String(activeChar?.voiceId || '').trim();
  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiKey,
    model,
    voice: overrideVoice || charVoice || String(st.ttsVoice || '').trim() || 'alloy'
  };
}

export function isTtsReady(override = null) {
  return Boolean(getTtsConfig(override));
}

// 生成语音：默认落盘为 media:v_xxx.mp3；试听模式传入 { ephemeral: true } 则返回临时 ObjectURL，不产生持久化孤儿文件
export async function synthesizeSpeech(text, opts = {}) {
  const clean = String(text || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
  if (!clean) return '';
  const cfg = getTtsConfig(opts.config || null);
  if (!cfg) return '';
  const input = clean.slice(0, MAX_INPUT_CHARS);
  const ephemeral = Boolean(opts.ephemeral);
  const cacheKey = ephemeral ? '' : `${cfg.baseUrl}|${cfg.model}|${cfg.voice}|${input}`;
  if (cacheKey && inflight.has(cacheKey)) return inflight.get(cacheKey);

  const task = (async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TTS_TIMEOUT_MS);
    try {
      const res = await fetch(`${cfg.baseUrl}/audio/speech`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {})
        },
        body: JSON.stringify({
          model: cfg.model,
          input,
          voice: cfg.voice,
          response_format: 'mp3'
        }),
        signal: ctrl.signal
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`TTS ${res.status} ${String(detail).slice(0, 140)}`);
      }
      const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
      if (/(?:json|html|xml|text\/plain)/.test(contentType)) {
        throw new Error(`TTS 返回了非音频内容（${contentType.split(';')[0]}）`);
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (!buf.length) throw new Error('TTS 返回空音频');
      if (!isLikelyMp3Bytes(buf)) throw new Error('TTS 返回内容不是有效的 MP3 音频');
      if (ephemeral && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL) {
        return URL.createObjectURL(new Blob([buf], { type: 'audio/mpeg' }));
      }
      const ref = await saveMediaFromBytes(buf, 'mp3', 'audio/mpeg');
      if (!ref) throw new Error('语音落盘失败');
      return ref;
    } catch (err) {
      if (opts.silent !== true) {
        const msg = /abort/i.test(String(err?.name || err))
          ? '语音生成超时，稍后再试'
          : `语音生成失败：${String(err?.message || err).slice(0, 90)}`;
        showWarn(msg);
      }
      return '';
    } finally {
      clearTimeout(timer);
      if (cacheKey) inflight.delete(cacheKey);
    }
  })();

  if (cacheKey) inflight.set(cacheKey, task);
  return task;
}

// 单实例播放器：任意时刻只播一条，重复点同一条则暂停
let audioEl = null;
let playingRef = '';
let playingEphemeralUrl = '';
// 播放令牌：resolveMediaSrc 是异步的（移动端要读 IDB / Filesystem.getUri），
// 没有令牌时连点两条会各建一个 Audio，先播的那条再也停不掉。
let playToken = 0;

function syncVoiceBarDomStates() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  document.querySelectorAll('.voice-bar[data-voice-ref]').forEach(bar => {
    const on = Boolean(playingRef) && bar.dataset.voiceRef === playingRef;
    bar.classList.toggle('is-playing', on);
    const iconEl = bar.querySelector('.voice-icon');
    if (iconEl) iconEl.textContent = on ? '❚❚' : '▶';
  });
}

export function stopVoice() {
  playToken += 1;
  if (audioEl) {
    try { audioEl.pause(); } catch {}
    audioEl = null;
  }
  if (playingEphemeralUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
    try { URL.revokeObjectURL(playingEphemeralUrl); } catch {}
  }
  playingEphemeralUrl = '';
  playingRef = '';
  syncVoiceBarDomStates();
}

export function getPlayingRef() {
  return playingRef;
}

export async function playVoice(ref, hooks = {}) {
  const isTempBlob = typeof ref === 'string' && ref.startsWith('blob:');
  if (!isTempBlob && !isMediaRef(ref)) return false;
  if (playingRef === ref && audioEl) {
    stopVoice();
    return true;
  }
  stopVoice();
  const myToken = ++playToken;
  const src = isTempBlob ? ref : await resolveMediaSrc(ref);
  if (myToken !== playToken) {
    if (isTempBlob && typeof URL !== 'undefined' && URL.revokeObjectURL) {
      try { URL.revokeObjectURL(ref); } catch {}
    }
    return false;
  }
  if (!src) {
    showWarn('语音文件已丢失');
    return false;
  }
  const audio = new Audio(src);
  audioEl = audio;
  playingRef = ref;
  if (isTempBlob) playingEphemeralUrl = ref;
  syncVoiceBarDomStates();
  audio.onended = () => {
    if (playingRef === ref) stopVoice();
  };
  audio.onerror = () => {
    if (playingRef === ref) stopVoice();
  };
  audio.onloadedmetadata = () => {
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      try { hooks.onDuration?.(Math.round(audio.duration)); } catch {}
    }
  };
  try {
    await audio.play();
    return true;
  } catch {
    if (myToken === playToken) stopVoice();
    return false;
  }
}

// ---- 聊天气泡内的微信风语音条 ----
// 仅在消息已有 voiceUrl 时渲染；点一下播放/暂停，播放中波形动效由 CSS 驱动。
export function createVoiceBar(msg, hooks = {}) {
  const ref = String(msg?.voiceUrl || '');
  if (!isMediaRef(ref)) return null;
  const sec = Number(msg.voiceSeconds) > 0 ? Math.round(Number(msg.voiceSeconds)) : estimateSpeechSeconds(msg.text);
  const bar = document.createElement('button');
  bar.type = 'button';
  bar.className = 'voice-bar';
  bar.dataset.voiceRef = ref;
  // 时长越长条越宽（微信观感），40%~96% 之间线性映射
  const pct = Math.max(40, Math.min(96, 40 + sec * 3.2));
  bar.style.setProperty('--voice-w', `${pct}%`);
  bar.innerHTML = '<span class="voice-icon">▶</span><span class="voice-wave"><i></i><i></i><i></i><i></i><i></i></span><span class="voice-sec">0"</span>';
  const secEl = bar.querySelector('.voice-sec');
  secEl.textContent = `${sec}"`;
  if (playingRef === ref) {
    bar.classList.add('is-playing');
    const iconEl = bar.querySelector('.voice-icon');
    if (iconEl) iconEl.textContent = '❚❚';
  }

  bar.onclick = async ev => {
    ev.stopPropagation();
    await playVoice(ref, {
      onDuration: d => {
        if (!bar.isConnected) return;
        secEl.textContent = `${Math.max(1, Math.round(d))}"`;
        try { hooks.onDuration?.(Math.max(1, Math.round(d))); } catch {}
      }
    });
    syncVoiceBarDomStates();
  };
  return bar;
}
