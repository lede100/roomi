// Date reminders only. Workspace Markdown is the single memory authority.
import { runtime } from './state.js';

function cnNumToInt(value) {
  const digits = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const text = String(value).replace('廿', '二十').replace('卅', '三十');
  if (text.includes('十')) {
    const [tens, units] = text.split('十');
    return (digits[tens] || 1) * 10 + (digits[units] || 0);
  }
  return digits[text] || 0;
}

export function getSpecialDateCue() {
  const state = runtime.state;
  const char = state.characters?.find(c => c?.id === state.activeCharId);
  const lines = `${char?.memoryMd || ''}\n${state.settings?.userMd || ''}`.split(/\r?\n/);
  const now = new Date();
  const hits = [];
  for (const line of lines) {
    if (!/(生日|纪念日|周年|在一起|初遇|相识|领证|结婚|求婚)/.test(line)) continue;
    const dates = line.matchAll(/(?:^|[^\d])(?:(\d{4})[-/.年])?0?(\d{1,2})[-/.月]0?(\d{1,2})[日号]?(?!\d)/g);
    let found = false;
    for (const match of dates) {
      if (Number(match[2]) !== now.getMonth() + 1 || Number(match[3]) !== now.getDate()) continue;
      const year = Number(match[1]);
      const years = year > 1900 && year <= now.getFullYear() ? now.getFullYear() - year : 0;
      hits.push(line + (years > 0 ? `（今天满${years}年）` : ''));
      found = true;
      break;
    }
    if (!found) {
      for (const match of line.matchAll(/([一二三四五六七八九十]{1,2})月([一二三四五六七八九十廿卅]{1,3})[日号]/g)) {
        if (cnNumToInt(match[1]) === now.getMonth() + 1 && cnNumToInt(match[2]) === now.getDate()) { hits.push(line); break; }
      }
    }
  }
  return hits.length ? `特殊日子：${hits.slice(0, 3).join('；')}。` : '';
}
