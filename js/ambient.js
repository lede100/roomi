// Pure Web Audio API Real-Time Ambient Soundscape Synthesizer (Zero MP3 assets needed)
export const AMBIENT_PRESETS = [
  { id: 'off', label: '关闭', icon: '🔇' },
  { id: 'rain', label: '细雨', icon: '🌧️' },
  { id: 'fireplace', label: '壁炉', icon: '🔥' },
  { id: 'breeze', label: '夜风', icon: '🍃' },
  { id: 'pink', label: '粉噪', icon: '🌊' }
];

let audioCtx = null;
let masterGain = null;
let activeNodes = [];
let currentType = 'off';
let currentVolume = 0.35;
let sleepTimerId = null;
let sleepEndsAt = 0;
let sleepOnEnded = null;
let teardownTimer = null;

function ensureAudioContext() {
  const Ctx = globalThis.window?.AudioContext || globalThis.window?.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    audioCtx = new Ctx();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = 0.0001;
    masterGain.connect(audioCtx.destination);
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function createNoiseBuffer(ctx, mode = 'pink', seconds = 4) {
  const sampleRate = ctx.sampleRate || 44100;
  const len = sampleRate * seconds;
  const buffer = ctx.createBuffer(1, len, sampleRate);
  const out = buffer.getChannelData(0);

  if (mode === 'brown') {
    let lastOut = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      out[i] = (lastOut + 0.02 * white) / 1.02;
      lastOut = out[i];
      out[i] *= 2.8;
    }
  } else {
    // Paul Kellet's pink noise filter
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.09;
      b6 = white * 0.115926;
    }
  }
  return buffer;
}

function teardownNodes() {
  for (const n of activeNodes) {
    try { n.stop?.(); } catch {}
    try { n.disconnect?.(); } catch {}
  }
  activeNodes = [];
}

export function stopAmbient() {
  currentType = 'off';
  if (sleepTimerId) {
    clearTimeout(sleepTimerId);
    sleepTimerId = null;
  }
  sleepEndsAt = 0;
  sleepOnEnded = null;
  if (audioCtx && masterGain) {
    try {
      masterGain.gain.setTargetAtTime(0.0001, audioCtx.currentTime, 0.12);
    } catch {}
  }
  if (teardownTimer) clearTimeout(teardownTimer);
  teardownTimer = setTimeout(() => {
    teardownTimer = null;
    // Only tear down if nothing started in the meantime (rapid A → off → B switching used to
    // kill the freshly created nodes).
    if (currentType === 'off') teardownNodes();
  }, 220);
}

export function playAmbient(type = 'rain', volume = currentVolume) {
  if (!type || type === 'off') {
    stopAmbient();
    return false;
  }
  const ctx = ensureAudioContext();
  if (!ctx || !masterGain) return false;

  // A pending teardown from a previous stop must not fire on the nodes we are about to build.
  if (teardownTimer) {
    clearTimeout(teardownTimer);
    teardownTimer = null;
  }
  teardownNodes();
  currentType = type;
  currentVolume = Math.max(0.05, Math.min(1, Number(volume) || 0.35));

  const src = ctx.createBufferSource();
  src.loop = true;

  if (type === 'rain') {
    src.buffer = createNoiseBuffer(ctx, 'pink', 5);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1100;
    bp.Q.value = 0.55;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 3200;
    src.connect(bp);
    bp.connect(lp);
    lp.connect(masterGain);
    activeNodes.push(src, bp, lp);
  } else if (type === 'fireplace') {
    src.buffer = createNoiseBuffer(ctx, 'brown', 5);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 340;
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    lfo.frequency.value = 0.28;
    lfoGain.gain.value = 90;
    lfo.connect(lfoGain);
    lfoGain.connect(lp.frequency);
    src.connect(lp);
    lp.connect(masterGain);
    lfo.start();
    activeNodes.push(src, lp, lfo, lfoGain);
  } else if (type === 'breeze') {
    src.buffer = createNoiseBuffer(ctx, 'pink', 5);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 460;
    bp.Q.value = 1.6;
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    lfo.frequency.value = 0.14;
    lfoGain.gain.value = 210;
    lfo.connect(lfoGain);
    lfoGain.connect(bp.frequency);
    src.connect(bp);
    bp.connect(masterGain);
    lfo.start();
    activeNodes.push(src, bp, lfo, lfoGain);
  } else {
    // smooth pink noise
    src.buffer = createNoiseBuffer(ctx, 'pink', 5);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1800;
    src.connect(lp);
    lp.connect(masterGain);
    activeNodes.push(src, lp);
  }

  src.start();
  masterGain.gain.setTargetAtTime(currentVolume * 0.45, ctx.currentTime, 0.25);
  return true;
}

// Cheaper than teardown/rebuild: keeps nodes and the sleep countdown, just mutes the context
export function suspendAmbientAudio() {
  if (!audioCtx || currentType === 'off') return false;
  try { audioCtx.suspend().catch(() => {}); } catch { return false; }
  return true;
}

export function resumeAmbientAudio() {
  if (!audioCtx || currentType === 'off') return false;
  try { audioCtx.resume().catch(() => {}); } catch { return false; }
  return true;
}

export function setAmbientVolume(volume) {
  currentVolume = Math.max(0.05, Math.min(1, Number(volume) || 0.35));
  if (audioCtx && masterGain && currentType !== 'off') {
    masterGain.gain.setTargetAtTime(currentVolume * 0.45, audioCtx.currentTime, 0.1);
  }
}

export function setAmbientTimer(minutes, onEnded = null) {
  if (sleepTimerId) {
    clearTimeout(sleepTimerId);
    sleepTimerId = null;
    sleepEndsAt = 0;
  }
  sleepOnEnded = typeof onEnded === 'function' ? onEnded : null;
  const mins = Math.max(0, Math.min(120, Number(minutes) || 0));
  if (!mins || currentType === 'off') return;
  sleepEndsAt = Date.now() + mins * 60 * 1000;
  sleepTimerId = setTimeout(() => {
    sleepTimerId = null;
    const cb = sleepOnEnded;
    sleepOnEnded = null;
    stopAmbient();
    if (cb) cb();
  }, mins * 60 * 1000);
}

// Android freezes timers in the background, so the sleep countdown can only be trusted against
// the wall clock. Call this when the app comes back, and the sound stops if it should already have.
export function checkAmbientSleepTimer() {
  if (!sleepEndsAt || currentType === 'off') return false;
  if (Date.now() < sleepEndsAt) return false;
  const cb = sleepOnEnded;
  sleepOnEnded = null;
  stopAmbient();
  if (cb) {
    try { cb(); } catch {}
  }
  return true;
}

export function getAmbientDebugState() {
  return { type: currentType, nodes: activeNodes.length, ctx: audioCtx ? audioCtx.state : 'none' };
}

export function getAmbientState() {
  return {
    type: currentType,
    volume: currentVolume,
    playing: currentType !== 'off',
    sleepEndsAt
  };
}
