// 5-Tier Intimacy Stages & Relationship Timeline Milestones
import { runtime, getActiveCharacter, scheduleSave } from './state.js';
import { todayKey } from './utils.js';

export const INTIMACY_STAGES = [
  { min: 0, max: 24, name: '初遇', desc: '刚刚认识，保持礼貌与好奇' },
  { min: 25, max: 49, name: '熟络', desc: '聊得来，偶尔分享日常' },
  { min: 50, max: 74, name: '默契', desc: '熟悉彼此习惯，说话更放松自然' },
  { min: 75, max: 89, name: '亲近', desc: '彼此信任，愿意聊心事与细微情绪' },
  { min: 90, max: 100, name: '心照不宣', desc: '深度陪伴，无需客套的默契' }
];

export function getIntimacyStage(affection = 68) {
  // v1.4.2 R-13：原来用闭区间 [0,24][25,49]… 且不取整，24.5 / 74.5 / 89.5 落在缝隙里，
  // find 失败后硬编码回落「默契」，显示成跳级。现在先取整，再按「小于下一段起点」判定。
  const score = Math.round(Math.max(0, Math.min(100, Number(affection) || 0)));
  return INTIMACY_STAGES.find(s => score >= s.min && score < s.max + 1)
    || INTIMACY_STAGES[INTIMACY_STAGES.length - 1];
}

export function getIntimacyContextNote(affection = runtime.state.affection) {
  const stage = getIntimacyStage(affection);
  return `当前关系阶段：${stage.name}（亲密度 ${Math.round(Number(affection) || 0)}/100，${stage.desc}）。`;
}

export function addMilestone(charCard, { title, note = '', date = todayKey(), autoKey = '' }) {
  if (!charCard || !title) return null;
  if (!Array.isArray(charCard.milestones)) charCard.milestones = [];
  if (autoKey && charCard.milestones.some(m => m && m.autoKey === autoKey)) {
    return null;
  }
  const item = {
    id: `ms_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    date: String(date || todayKey()).slice(0, 16),
    title: String(title).trim().slice(0, 48),
    note: String(note || '').trim().slice(0, 140),
    autoKey: String(autoKey || ''),
    createdAt: Date.now()
  };
  charCard.milestones.unshift(item);
  scheduleSave({ charId: charCard.id });
  return item;
}

export function deleteMilestone(charCard, milestoneId) {
  if (!charCard || !Array.isArray(charCard.milestones)) return;
  charCard.milestones = charCard.milestones.filter(m => m && m.id !== milestoneId);
  scheduleSave({ charId: charCard.id });
}

export function checkAutoMilestones(charCard = getActiveCharacter()) {
  if (!charCard) return;
  const realMsgs = (charCard.messages || []).filter(m => m && !m.isStarter && !m.isDemo && !m.isError);
  if (realMsgs.length >= 1) {
    addMilestone(charCard, {
      title: '第一次对话',
      note: `与 ${charCard.name} 开启了第一段聊天`,
      autoKey: 'first_chat'
    });
  }
  if (realMsgs.length >= 100) {
    addMilestone(charCard, {
      title: '聊满 100 条消息',
      note: '点滴日常慢慢攒成了默契',
      autoKey: 'msgs_100'
    });
  }
  if (realMsgs.length >= 500) {
    addMilestone(charCard, {
      title: '聊满 500 条消息',
      note: '已经走过很长一段陪伴时光',
      autoKey: 'msgs_500'
    });
  }
  const hasPhoto = realMsgs.some(m => m && m.image);
  if (hasPhoto) {
    addMilestone(charCard, {
      title: '第一张照片',
      note: '定格了第一张一起看过的画面',
      autoKey: 'first_photo'
    });
  }
  const stage = getIntimacyStage(charCard.affection);
  if (charCard.affection >= 75) {
    addMilestone(charCard, {
      title: `进入「${stage.name}」阶段`,
      note: stage.desc,
      autoKey: `stage_${stage.name}`
    });
  }
}
