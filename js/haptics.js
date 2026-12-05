// Lightweight WebView Haptics via navigator.vibrate (graceful silent fallback)
import { runtime } from './state.js';

function canVibrate() {
  if (runtime.state?.settings?.hapticsEnabled === false) return false;
  return typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';
}

export function hapticLight() {
  if (!canVibrate()) return;
  try { navigator.vibrate(12); } catch {}
}

export function hapticMedium() {
  if (!canVibrate()) return;
  try { navigator.vibrate(24); } catch {}
}

export function hapticSuccess() {
  if (!canVibrate()) return;
  try { navigator.vibrate([14, 36, 20]); } catch {}
}
