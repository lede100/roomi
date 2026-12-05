import { formatFileAttachmentForCurrentTurn, formatFileAttachmentForHistory } from './file-reader.js';
import { buildWorldbookContextSection } from './worldbook.js';
import { getIntimacyContextNote } from './milestones.js';
import { runtime, getActiveCharacter } from './state.js';
import { CONTEXT_TIERS } from './presets.js';
import { formatCompactTimeAnchor } from './utils.js';
import { getSpecialDateCue } from './memory.js';
import { isImageGenReady, getImagePromptSection, findLastChatImageInfo } from './image-gen.js';
import { summarizeWidgetBoardForContext } from './widget-context.js';

// Photo-intent wording shared by detectPromptIntents and the echo-recovery path below.
export const PHOTO_INTENT_RE = /(拍照|拍张照|(?:再|多)?拍(?:[一二两三四五六七八九十几多\d]*张|个|给|吧|点)|自拍|照片|图片|(?:再|多)?(?:发|来|画)[一二两三四五六七八九十几多\d]*张|画个|画幅|帮我画|给我画|看你|看看你|发我看|给我看|露个脸|重拍|重画|换装|换背景|修图|改图|图生图|p图|p一下|穿搭|长什么样|image)/i;
// History rewrites image messages as "[你刚才发给对方一张照片：<描述>]". Models occasionally copy
// that marker into their reply instead of emitting an <IMAGE> tag — strip it, and if the user did
// ask for a photo, turn the description back into a real generation.
// Bracket is mandatory: the marker only exists in history, so prose like "我发张照片：…" is safe.
// Explicit "edit the previous picture" wording, used to gate ref="last" in both directions.
// Spec list plus the most common colloquial forms ("把背景换成…"), otherwise natural edit
// requests silently fall through to a fresh generation.
const EDIT_INTENT_RE = /(改图|修图|换装|换件|换套|换衣服|换背景|换发型|改光线|改表情|P图|p图|p一下|原图|上一张|这张图|基于这张|照着这张|局部修改|换成|换为|改成)/i;
// v1.1.0：宽泛 EDIT_INTENT_RE 在 ref="last" 后置门控里拆成两条无歧义正则，
// 解决「晚饭换成火锅拍张照」这类非视觉替换被误塞旧自拍的问题。
// EDIT_INTENT_RE 本身保留（detectPromptIntents 等旧调用点继续复用）。
export const STRICT_EDIT_RE = /(改图|修图|P图|p图|p一下|图生图|原图|上一张|这张图|基于这张|照着这张|局部修改|换装|换件|换套|换衣服|换背景|换发型|改光线|改表情)/i;
export const VISUAL_DELTA_RE = /(?:(?:衣服|裙子|外套|上衣|裤子|丝袜|袜子|鞋子|头发|发色|发型|背景|场景|灯光|光线|姿势|动作|表情|颜色|色调|眼镜|帽子|滤镜).{0,6}(?:换为|换成|换个|改为|改成|改一下|调成|调暗|调亮|变成|P成|p成|去掉|摘掉|换|改))|(?:(?:换为|换成|改为|改成|加个|加副|戴上|摘掉|去掉).{0,6}(?:衣服|裙子|外套|上衣|裤子|丝袜|发色|发型|背景|颜色|色|眼镜|帽子|耳环|微笑|笑容))/i;
// v1.1.0 热窗期视觉微调与拍摄动作短语（无裸字，避免“换个话题/改天再说/时光真好/笑得好好看/这光真好看”误触发）
export const HOT_WINDOW_TWEAK_RE = /(?:(?:灯|灯光|光线|打光|画面|背景|色调|色温|滤镜|曝光|明暗|亮度|镜头|视角|景深).{0,5}(?:调暗|调亮|调暖|调冷|暗一点|暗点|亮一点|亮点|暖一点|暖点|冷一点|冷点|柔一点|虚化|模糊|拉近|拉远|放大|缩小|换成|换为|换个|改成|改为|调成|变暗|变亮))|(?:(?:衣服|裙子|外套|上衣|裤子|丝袜|袜子|鞋子|头发|发色|发型|妆容|口红|表情|姿势|动作|穿搭|配色|颜色|眼镜|墨镜|帽子|耳环|项链|饰品).{0,6}(?:换成|换为|换个|换件|换套|换条|换双|换一|改成|改为|改一下|改短|改长|调成|变成|变为|染成|剪短|扎起来|披下来|摘掉|摘了|脱掉|脱了|戴上|加上|去掉|拿掉|浅一点|深一点|短一点|长一点))|(?:(?:加|戴|摘|去掉|拿掉|换上|换条|换双|换身|换副|补个|打个)(?:一?[个只副顶条双件套串对张束])?(?:眼镜|墨镜|耳环|项链|帽子|发卡|围巾|外套|丝袜|口红|腮红|高光|暖光|冷光|滤镜|水印|背景|道具|鲜花|捧花|咖啡|包包))|(?:笑一个|笑一下|笑一笑|微笑一下|别笑|收起笑|看镜头|看向镜头|别看镜头|侧过脸|转过来|转过身|回头看|回眸|站起来|坐下来|蹲下来|比个?耶|眨眨?眼|眨个眼|撩头发|撩一下头发|拉近点|拉远点|拍近一点|拍全身|拍半身|来张全身|来张近景)/i;
// v1.1.0 纯夸奖/感叹整句拦截（含常见尾巴语气词与逗号，不误拦后半句带改图指令的话）
export const PURE_PRAISE_RE = /^(?:(?:(?:这(?:灯光|光线|色调|背景|造型|姿势|角度|张|个|套|件|身|光)?|拍得|照得|笑得|穿得|穿着|看着|看起来|氛围|感觉|你)\s*)?(?:超级|特别|有点|确实|真|好|太|超|挺|蛮|巨)?(?:好看|漂亮|美翻|美死|美呆|美|可爱|性感|迷人|温柔|惊艳|绝美|绝了|绝|有感觉|有氛围|喜欢|爱死|爱了|心动|不错|很棒|真棒|棒|赞|牛|厉害|哈哈+|嘿嘿+|嘻嘻+|哇+|嗯+|哦+)[啊呀呢啦哦哇吧嘛了的哟耶！!。.~～，,\s]*){1,4}$/u;
// Explicit "start over / new picture" wording vetoes any edit routing, even if a generic edit verb
// like 换成 appears in the same sentence.
export const NEW_SHOT_INTENT_RE = /(重拍|重新拍|再拍一张|重新生成|重画|画一张新的|画张新的|换个地方|换个场景|新场景|来张新的|新的照片)/i;
export function resolveRoleMacros(text, charNameOverride = null) {
  const raw = String(text || '');
  if (!raw || !raw.includes('{{')) return raw;
  const state = runtime.state;
  const charName = String(charNameOverride || state.settings.name || '林澈').trim() || '林澈';
  const userName = String(state.settings.userName || '').trim() || '你';
  return raw
    .replace(/\{\{\s*char\s*\}\}/gi, charName)
    .replace(/\{\{\s*user\s*\}\}/gi, userName);
}

export function parseTagAttrs(attrStr) {
  const normalized = String(attrStr || '').replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  const attrs = {};
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let m;
  while ((m = re.exec(normalized)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

export function stripThinkingTags(rawText) {
  return String(rawText || '')
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*$/gi, '');
}

// Shared text-only projection for intent and worldbook scans. In particular, never scan image_url
// strings or base64 payloads as if they were user wording.
export function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join(' ');
}

const STAGE_ACTION_VERBS_RE = /(?:^笑$|笑了|笑笑|笑着|笑意|笑声|笑出声|笑起来|笑眯眯|微笑|轻笑|苦笑|冷笑|偷笑|傻笑|干笑|浅笑|抿嘴笑|弯眼笑|摇头|点头|抬头|低头|垂眸|抬眼|睁眼|闭眼|揉眼|眨眼|眨了眨|皱眉|挑眉|撇嘴|抿唇|抿嘴|抿了抿|咬唇|红了脸|脸红|叹气|叹了口气|轻叹|长叹|叹息|托腮|转身|伸手|抬手|摆手|挥手|拍拍|揉了揉|揉揉|摸了摸|摸摸|抚摸|扯了扯|捏了捏|晃了晃|凑过来|凑近|靠过来|靠着|靠在|翻身|窝在|趴在|拿起|放下|端着|递过来|递给|看着你|看你|看着|看了看|看了一眼|看过来|抬头看|低头看|偷看|望向|望着|望了望|盯着|盯住|沉默|安静|顿了顿|顿住|微顿|愣住|愣了愣|一愣|发愣|抱住|抱了抱|抱紧|抱着|抱一下|拥抱|坐下|坐着|坐在|坐起来|坐起身|坐直|站起身|站起来|站着|站在|站定|走过来|走近|走过去|走开|转身走|走了过来|\b(?:smiles?|laughs?|sighs?|blush(?:es|ing)?|winks?|nods?|shrugs?|chuckles?|grins?|frowns?)\b)/i;

export function stripStageDirections(rawText, stripDanglingStar = false) {
  // 清理明确的单星号舞台格式（*动作*）与短括号动作/神态旁白，保留 Markdown **加粗**、算式、打码词与正常说明括号
  let txt = String(rawText || '')
    .replace(/(?<![*\dA-Za-z])\*(?!\*|\s)([^*\n]{1,120}?)(?<!\s|\*)\*(?![*\dA-Za-z])/g, (m, inner) => (
      (/^\s*[\d.+\-/\s=]+\s*$/.test(inner) || /\d\s*[+\-*/=]\s*\d/.test(inner)) ? m : ' '
    ))
    .replace(/[（(]([^（()）\n]{1,40})[）)]/g, (full, inner) => {
      const body = inner.trim();
      if (!body || body.length > 24) return full;
      if (/[0-9０-９？?！!：:+\-*/=]/.test(body)) return full;
      return STAGE_ACTION_VERBS_RE.test(body) ? '' : full;
    });
  if (stripDanglingStar) {
    txt = txt.replace(/(?<!\*)\*[^*\n]*$/g, '');
  }
  return txt
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function getActiveCharacterCard() {
  const state = runtime.state;
  if (!Array.isArray(state.characters)) return null;
  return state.characters.find(c => c && c.id === state.activeCharId) || null;
}

// image-gen also serves UI/queue callers. Its historical image summary can include
// an older edit base, so the model-facing view must independently honor forgotten.
export function getPromptImageInfo(charId = runtime.state.activeCharId) {
  const info = findLastChatImageInfo(charId);
  if (!info) return null;
  const messages = charId === runtime.state.activeCharId ? runtime.state.messages
    : runtime.state.characters?.find(c => c?.id === charId)?.messages || [];
  const index = messages.length - 1 - info.msgsAgo;
  const hit = messages[index];
  if (!hit || hit.forgotten) return null;
  if (info.isEdit) {
    for (let i = index - 1; i >= Math.max(0, messages.length - 36); i--) {
      const base = messages[i];
      if (base?.image && !base.imgPending && !base.imgIsEdit) {
        if (base.forgotten) return { ...info, summary: String(hit.imgPrompt || '').slice(0, 110) };
        break;
      }
    }
  }
  return info;
}

export function formatMessageForModel(m, includeFullFile = false) {
  const state = runtime.state;
  if (!m || m.forgotten || m.imgPending || m.isError || m.isDemo) return null;
  const replyPrefix = m.replyTo
    ? `[引用回复 ${m.replyTo.who || '之前'} 的“${String(m.replyTo.preview || '').slice(0, 48)}”] `
    : '';
  if (m.role === 'user') {
    if (m.stickerId || m.stickerImg) {
      return { role: 'user', content: replyPrefix + `[发送了表情贴纸：${m.stickerLabel || '贴纸'}]` };
    }
    const txt = (m.text || '').trim();
    const filePart = m.fileAttachment
      ? (includeFullFile ? formatFileAttachmentForCurrentTurn(m.fileAttachment) : formatFileAttachmentForHistory(m.fileAttachment))
      : '';
    // v1.4.0：有图注就把图注带进历史，避免「跨一轮视觉失忆」
    const baseText = m.image
      ? (m.userImgCaption
          ? `[用户发了一张照片：${String(m.userImgCaption).slice(0, 80)}]${txt ? ` ${txt}` : ''}`
          : (txt ? `[图片] ${txt}` : '[用户发送了一张图片]'))
      : txt;
    const combined = [baseText, filePart].filter(Boolean).join('\n');
    return { role: 'user', content: replyPrefix + combined };
  }
  if (m.role === 'assistant') {
    let txt = resolveRoleMacros(m.text || '')
      .replace(/\[已发送一张(?:照片|图片)(?:\/图片)?\]/g, '')
      .replace(/\[曾发过一张照片[：:][\s\S]*?\]/g, '')
      .trim();
    if (state.settings.chatMode !== 'story' && txt) {
      txt = stripStageDirections(txt, false)
        .replace(/^\s*\d+[.、]\s+/gm, '')
        .trim();
    }
    if (m.image) {
      const desc = String(m.imgPrompt || '照片').slice(0, 100);
      let placeholder;
      if (isImageGenReady()) {
        const safeDesc = desc.replace(/"/g, "'").replace(/[\r\n]+/g, ' ').trim() || '照片';
        const subj = m.imgSubject || 'auto';
        placeholder = m.imgIsEdit
          ? `<IMAGE mode="edit" ref="last" prompt="${safeDesc}" subject="${subj}" />`
          : `<IMAGE mode="t2i" prompt="${safeDesc}" subject="${subj}" />`;
      } else {
        placeholder = `[你刚才发给对方一张照片：${desc}]`;
      }
      return { role: 'assistant', content: txt ? `${txt}\n${placeholder}` : placeholder };
    }
    return txt ? { role: 'assistant', content: txt } : null;
  }
  if (m.role === 'event') {
    if (String(m.text || '').includes('已停止本次生成')) return null;
    return { role: 'user', content: `（对方在桌面小组件点了互动：${m.text}）` };
  }
  if (m.role === 'spawn') return { role: 'assistant', content: `[已在「${state.settings.name || '伴侣'}的家」挂载小组件：${m.title}]` };
  return null;
}

function formatSceneGapMarker(prevTs, curTs) {
  if (!prevTs || !curTs || curTs <= prevTs) return '';
  const gapMs = curTs - prevTs;
  const prevDt = new Date(prevTs);
  const curDt = new Date(curTs);
  const crossDay = prevDt.getFullYear() !== curDt.getFullYear()
    || prevDt.getMonth() !== curDt.getMonth()
    || prevDt.getDate() !== curDt.getDate();
  if (!crossDay && gapMs < 30 * 60 * 1000) return '';
  let spanTxt = '';
  if (gapMs < 60 * 60 * 1000) {
    spanTxt = `约 ${Math.max(1, Math.round(gapMs / 60000))} 分钟`;
  } else if (gapMs < 48 * 60 * 60 * 1000) {
    spanTxt = `约 ${Math.max(1, Math.round(gapMs / 3600000))} 小时`;
  } else {
    spanTxt = `约 ${Math.max(2, Math.round(gapMs / 86400000))} 天`;
  }
  return crossDay
    ? `[已跨天，距上次对话${spanTxt}，进入新场景]`
    : `[距上一条消息已过去${spanTxt}，进入新场景]`;
}

export function buildConversationHistory(promptOverride, isEvent = false, budgetChars = null, allowVisionForLast = true) {
  const state = runtime.state;
  const tier = CONTEXT_TIERS[state.settings.contextMode] || CONTEXT_TIERS.long;
  const isTempBudget = budgetChars !== null && budgetChars !== undefined;
  const limit = budgetChars || state.settings.maxContextChars || tier.chars;
  const maxMsgs = state.settings.maxContextMsgs || tier.msgs;
  const total = state.messages.length;
  const selected = [];
  let usedChars = 0;

  // v1.4.3 阶梯式批量裁剪：窗口锚点按角色隔离记在 runtime 上。
  // 旧实现从尾部累加、超一条就 break，等于每轮只挤出 1 条，前缀每轮都变，
  // 长上下文下 KV Cache 每轮全废。现在只有顶到上限才动，且一次丢弃约 18% 预算。
  // v1.4.4：key 追加档位——short 档攒出来的锚点不该挡住 long/ultra 档回看旧历史。
  const charId = state.activeCharId || '';
  const branchId = getActiveCharacterCard()?.activeBranchId || 'main';
  const anchorKey = `${charId}@${state.settings.contextMode || 'short'}@${branchId}`;
  if (!(runtime.windowAnchorByChar instanceof Map)) runtime.windowAnchorByChar = new Map();
  let anchor = Math.max(0, Number(runtime.windowAnchorByChar.get(anchorKey)) || 0);
  if (anchor >= total) {
    anchor = 0;
    runtime.windowAnchorByChar.delete(anchorKey);
  }

  // 轻量估算，不调 formatMessageForModel（那是真正的格式化，贵）
  const estimateLen = (m) => {
    if (!m) return 0;
    const t = String(m.text || m.content || '');
    return t.length + (m.image ? 160 : 0) + (m.fileAttachment ? 400 : 0) + 24;
  };

  let spanChars = 0;
  let spanCount = 0;
  for (let i = anchor; i < total; i++) {
    const m = state.messages[i];
    if (!m || m.forgotten || m.imgPending || m.isError || m.isDemo) continue;
    spanChars += estimateLen(m);
    spanCount += 1;
  }
  if (spanChars > limit || spanCount > maxMsgs) {
    const targetChars = Math.floor(limit * 0.82);
    const targetCount = Math.floor(maxMsgs * 0.82);
    let next = anchor;
    while (next < total - 4 && (spanChars > targetChars || spanCount > targetCount)) {
      const m = state.messages[next];
      if (m && !m.forgotten && !m.imgPending && !m.isError && !m.isDemo) {
        spanChars -= estimateLen(m);
        spanCount -= 1;
      }
      next += 1;
    }
    // 锚点落在被跳过的空消息上时往后挪一格，保证起点有一条真实内容
    while (next < total - 4 && !state.messages[next]) next += 1;
    anchor = next;
    if (!isTempBudget) {
      runtime.windowAnchorByChar.set(anchorKey, anchor);
    }
  }

  let lastUserImgIdx = -1;
  for (let i = total - 1; i >= 0; i--) {
    const m = state.messages[i];
    if (!m || m.forgotten || m.imgPending || m.isError || m.isDemo) continue;
    if (m.role === 'assistant') break;
    if (m.role === 'user' && m.image) {
      lastUserImgIdx = i;
      break;
    }
  }

  let lastUserFileIdx = -1;
  for (let i = total - 1; i >= 0; i--) {
    const m = state.messages[i];
    if (!m || m.forgotten || m.imgPending || m.isError || m.isDemo) continue;
    if (m.role === 'assistant') break;
    if (m.role === 'user' && m.fileAttachment) {
      lastUserFileIdx = i;
      break;
    }
  }

  let windowStartIndex = total;
  let hitLimit = false;
  for (let i = total - 1; i >= anchor; i--) {
    const rawMsg = state.messages[i];
    const entry = formatMessageForModel(rawMsg, i === lastUserFileIdx);
    if (!entry || !entry.content) continue;
    // v1.3.3 D-4：单条文档附件本身就能撑爆预算时，下面 `selected.length >= 4` 的硬保底
    // 会让它无论怎么砍 budget 都塞进去（砍到最后 4 条还留着全文），最终只能吃 413。
    // 这里对「带附件、且自己就超预算」的单条做动态截断，普通对话不动。
    if (rawMsg.fileAttachment && typeof entry.content === 'string') {
      const singleCap = Math.max(2000, Math.floor(limit * 0.6));
      if (entry.content.length > singleCap) {
        entry.content = `${entry.content.slice(0, singleCap)}\n…（附件过长，已按当前上下文预算截断 ${entry.content.length - singleCap} 字）`;
      }
    }
    const len = entry.content.length;
    if (selected.length >= 4 && (usedChars + len > limit || selected.length >= maxMsgs)) {
      hitLimit = true;
      break;
    }
    const attachImage = allowVisionForLast && i === lastUserImgIdx && rawMsg.role === 'user' && rawMsg.image;
    selected.unshift({ index: i, createdAt: rawMsg.createdAt || 0, ...entry, image: attachImage ? rawMsg.image : null, rawText: rawMsg.text || '' });
    usedChars += len;
    windowStartIndex = i;
  }

  const msgs = [];
  let prevAnchorTs = 0;
  let prevDaySlot = '';
  let prevValidTs = 0;
  for (const item of selected) {
    let stampedContent = item.content;
    if (item.createdAt) {
      const dt = new Date(item.createdAt);
      const h = dt.getHours();
      const periodTag = h < 5 ? 'night' : h < 9 ? 'dawn' : h < 12 ? 'am' : h < 14 ? 'noon' : h < 18 ? 'pm' : h < 23 ? 'eve' : 'night';
      const daySlot = `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}-${periodTag}`;
      const gapMarker = prevValidTs ? formatSceneGapMarker(prevValidTs, item.createdAt) : '';
      // v1.4.3：40 万字历史里每 15 分钟打一次时间戳全是噪音，放宽到 1 小时（跨时段仍必打）
      if (!prevAnchorTs || (item.createdAt - prevAnchorTs > 60 * 60 * 1000) || daySlot !== prevDaySlot) {
        stampedContent = `[${formatCompactTimeAnchor(item.createdAt)}]\n${stampedContent}`;
        prevAnchorTs = item.createdAt;
        prevDaySlot = daySlot;
      }
      if (gapMarker) {
        stampedContent = `${gapMarker}\n${stampedContent}`;
      }
      prevValidTs = item.createdAt;
    }
    const prev = msgs[msgs.length - 1];
    if (item.image) {
      const textPart = stampedContent || item.rawText || '请看看这张图片';
      const mergedText = (prev && prev.role === 'user' && typeof prev.content === 'string')
        ? `${prev.content}\n${textPart}`
        : textPart;
      const multiContent = [
        { type: 'text', text: mergedText },
        { type: 'image_url', image_url: { url: item.image } }
      ];
      if (prev && prev.role === 'user') {
        prev.content = multiContent;
      } else {
        msgs.push({ role: 'user', content: multiContent });
      }
    } else if (prev && prev.role === item.role && typeof prev.content === 'string') {
      prev.content += '\n' + stampedContent;
    } else {
      msgs.push({ role: item.role, content: stampedContent });
    }
  }

  if (promptOverride) {
    const prev = msgs[msgs.length - 1];
    if (isEvent && prev && prev.role === 'user' && typeof prev.content === 'string' && prev.content.includes('在桌面小组件点了互动：')) {
      const isPhotoWidgetEvent = isImageGenReady() && /(拍照|姿势|照片|自拍|穿搭|画一张|出图|摆好)/.test(prev.content);
      prev.content += isPhotoWidgetEvent
        ? '\n（用户刚通过拍照/姿势小组件点了具体动作，请先用自然口语回应，并必须附带 <IMAGE prompt="..." /> 标签真实生成对应的照片，严禁只用文字假装已拍完！）'
        : '\n（用自然亲昵的口吻随口接一句即可，别刻意报次数或重复做组件。）';
    } else if (prev && prev.role === 'user' && typeof prev.content === 'string') {
      prev.content += '\n' + promptOverride;
    } else {
      msgs.push({ role: 'user', content: promptOverride });
    }
  }
  // v1.4.3：未触发硬截断时也要返回锚点，下游（前情摘要注入 / 滑窗压缩）靠它判断有没有旧对话被裁出
  return { msgs, windowStartIndex: hitLimit ? windowStartIndex : anchor };
}

export function getLocalTimeContext() {
  const d = new Date();
  const days = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  const h = d.getHours();
  const period = h < 5 ? '深夜' : h < 9 ? '清晨' : h < 12 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : h < 23 ? '晚上' : '深夜';
  const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const timeStr = `${String(h).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${dateStr} ${days[d.getDay()]} ${timeStr}（${period}）`;
}

export function getTimeGapContext() {
  const msgs = Array.isArray(runtime.state.messages) ? runtime.state.messages : [];
  let prevAt = 0;
  for (let i = msgs.length - 2; i >= 0; i--) {
    if (msgs[i]?.createdAt && !msgs[i]?.isStarter && !msgs[i]?.forgotten) {
      prevAt = msgs[i].createdAt;
      break;
    }
  }
  if (!prevAt) return '';
  const diffMs = Date.now() - prevAt;
  const hours = diffMs / 3600000;
  if (hours < 6) return '';
  if (hours < 24) return `距离上一轮对话约 ${Math.round(hours)} 小时`;
  const days = Math.round(hours / 24);
  return `距离上一轮对话约 ${days} 天，可自然带出一点久违感`;
}

export function getTemperatureValue() {
  const mode = runtime.state.settings.temperatureMode || 'balanced';
  // v1.4.3：开源模型在 1.0 附近容易发飘、句式散掉，vivid 收到 0.88、balanced 收到 0.78。
  return mode === 'calm' ? 0.65 : (mode === 'vivid' ? 0.88 : 0.78);
}

export function detectPromptIntents(historyMsgs, promptOverride = '') {
  const state = runtime.state;
  const recentSlice = historyMsgs.slice(-3).map(m => extractMessageText(m?.content)).join('\n') + '\n' + String(promptOverride || '');
  const recentClean = recentSlice
    .replace(/\[你刚才发给对方一张照片：[^\]]*\]/g, '')
    .replace(/<IMAGE\b(?:"[^"]*"|'[^']*'|[^>"'])*\/?>(?:<\/IMAGE>)?/gi, '');
  const needWidget = /(小组件|组件|工具|打卡|转盘|倒计时|罐子|清单|卡片|日历|面板|挂到家里|摆在家里|widget|(?:做个|做一个|现做|重做|改一下|修改|修好|修一下)[^，。！？\n]{0,10}(?:小?组件|工具|打卡|转盘|倒计时|罐子|清单|卡片|日历|面板|家里|小窝|widget))/i.test(recentClean);
  // v1.3.3 P0-5：与下方 ref 门控统一口径（按轮次，不按消息条数）
  const lastImgForWindow = getPromptImageInfo();
  const imageHotWindow = Boolean(lastImgForWindow && lastImgForWindow.turnsAgo <= 3);
  // 本轮用户最新一句（独立于 recentClean，避免被 promptOverride 污染）
  let lastUserText = '';
  for (let i = (state.messages || []).length - 1; i >= 0; i--) {
    const m = state.messages[i];
    if (!m || m.forgotten || m.imgPending || m.isError || m.isDemo) continue;
    if (m.role === 'assistant') break;
    if (m.role === 'user' && m.text) { lastUserText = String(m.text); break; }
  }
  const hotWindowTweakHit = HOT_WINDOW_TWEAK_RE.test(lastUserText);
  const purePraiseHit = PURE_PRAISE_RE.test(lastUserText.trim());
  let needImage = isImageGenReady() && (
    state.settings.imgTrigger === 'auto' ||
    PHOTO_INTENT_RE.test(recentClean) ||
    // "衣服换为紫色" carries no photo verb at all: without this the model just says it did it.
    (imageHotWindow && EDIT_INTENT_RE.test(recentClean)) ||
    (imageHotWindow && /(换件|换套|换衣服|换发型|换姿势|换表情|把背景|把衣服|把头发|改光线|修一下|画成|转成|参考这张|基于这张|照着这张|保持这张|原图|上一张)/i.test(recentClean))
  );
  // v1.1.0 热窗期弱信号补触发：把灯调暗点/笑一个/加副眼镜这类漏触发短语，
  // 用已验证的精确正则做代码层门控（严禁裸字），且被纯夸奖整句拦截。
  if (isImageGenReady() && !needImage && imageHotWindow &&
      state.settings.imgTrigger !== 'auto' && !purePraiseHit &&
      (hotWindowTweakHit || /(再来|再拍|多来|换个角度|侧面|正面)/.test(lastUserText || String(promptOverride || '')))) {
    needImage = true;
  }
  return { needWidget, needImage, imageHotWindow, hotWindowTweakHit, purePraiseHit };
}

function currentBoardContextScope() {
  const epoch = runtime.libraryEpoch || 0;
  if (runtime.boardContextCacheEpoch !== epoch || !(runtime.injectedBoardSnapshots instanceof Map)) {
    runtime.injectedBoardSnapshots = new Map();
    runtime.boardContextCacheEpoch = epoch;
    runtime.pendingBoardInjection = null;
  }
  const charId = runtime.state.activeCharId || '';
  const branchId = getActiveCharacter()?.activeBranchId || 'main';
  const key = `${epoch}:${charId}:${branchId}`;
  runtime.lastInjectedBoardSnapshot = runtime.injectedBoardSnapshots.get(key) || '';
  return { key, stateRef: runtime.state };
}

export function commitCompiledBoardContext() {
  const candidate = runtime.pendingBoardInjection;
  runtime.pendingBoardInjection = null;
  if (!candidate) return false;
  const scope = currentBoardContextScope();
  if (candidate.stateRef !== runtime.state || candidate.key !== scope.key) return false;
  runtime.injectedBoardSnapshots.set(scope.key, candidate.snapshot);
  runtime.lastInjectedBoardSnapshot = candidate.snapshot;
  return true;
}

// Only workspace edits, mode changes or an explicit reset rebuild this prefix.
// Time, logs, skills, affection and branch/window movement never enter the key.
const staticPrompts = new Map();
let staticState = null;
let staticEpoch = -1;

export function resetPromptCache(charId = null) {
  if (charId == null) staticPrompts.clear();
  else staticPrompts.delete(charId);
  if (runtime.windowAnchorByChar instanceof Map) {
    for (const key of runtime.windowAnchorByChar.keys()) {
      if (charId == null || key === charId || key.startsWith(`${charId}@`)) runtime.windowAnchorByChar.delete(key);
    }
  }
}

export function buildSystemPrompt() {
  const state = runtime.state;
  const char = getActiveCharacterCard();
  const epoch = runtime.libraryEpoch || 0;
  if (staticState !== state || staticEpoch !== epoch) {
    staticPrompts.clear();
    staticState = state;
    staticEpoch = epoch;
  }
  const id = state.activeCharId || '';
  const source = [String(char?.soulMd || ''), String(state.settings.userMd || ''),
    String(char?.memoryMd || ''), state.settings.chatMode === 'story' ? 'story' : 'wechat'];
  const cached = staticPrompts.get(id);
  if (cached?.char === char && source.every((value, i) => value === cached.source[i])) return cached.text;
  const mode = source[3] === 'story'
    ? '小剧场模式：保持角色身份，可用 *动作与环境* 表现情境。'
    : '微信模式：以角色自己的口吻直接聊天，不写动作旁白。';
  const agents = `AGENTS\n${mode}需要拆气泡时用 |||。遵循 SOUL.md，USER.md 与 MEMORY.md 是背景事实，不把示范当真实历史。\n后台协议仅四种，标签不属于正文：\n<ACT op="react" emoji="单个表情" /> 给最新用户消息贴角标；<ACT op="mood" delta="+1" mood="心情" /> 更新亲密度；<ACT op="board" action="todo_add|todo_done" text="事项" /> 或 action="widget_patch" title="组件名" key="字段" delta="+1"（或 value="值"）；用户明确要求遗忘时用 <ACT op="forget" q="关键词" />。\n需要回读旧事时只输出 <LOOKUP q="关键词" type="chat|log" />，等待真实检索结果再回答，不编造往事。\n真实发图用 <IMAGE ... />，真实小组件用 <WIDGET ...>完整HTML</WIDGET>，细则见按需 skill；未调用不能声称已生成。`;
  const text = `${agents}\n\n<file name="SOUL.md">${source[0]}</file>\n\n<file name="USER.md">${source[1]}</file>\n\n<file name="MEMORY.md">${source[2]}</file>`;
  staticPrompts.set(id, { char, source, text });
  return text;
}

function localDateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function buildDynamicContextNote(needWidget = false, windowMsgs = null, needImage = false, imageIntent = null) {
  const state = runtime.state;
  const char = getActiveCharacterCard();
  const scope = currentBoardContextScope();
  runtime.pendingBoardInjection = null;
  const blocks = [];
  const push = (name, body) => { if (String(body || '').trim()) blocks.push(`[${name}]\n${body}`); };
  const affection = Number.isFinite(state.affection) ? state.affection : 68;
  push('此刻', [getLocalTimeContext(), getTimeGapContext(), `亲密度 ${affection}/100；${getIntimacyContextNote(affection)}`,
    state.mood && state.mood !== '正在传照片…' ? `心情：${state.mood}` : '', getSpecialDateCue()].filter(Boolean).join('\n'));
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const todayLog = char?.dailyLogs?.[localDateKey(now)] || '';
  const yesterdayLog = String(char?.dailyLogs?.[localDateKey(yesterday)] || '').slice(-300);
  push('今日日志', [todayLog ? `今日：\n${todayLog}` : '', yesterdayLog ? `昨日末尾：\n${yesterdayLog}` : ''].filter(Boolean).join('\n'));

  const recent = Array.isArray(windowMsgs) ? windowMsgs.slice(-6).map(m => extractMessageText(m?.content)).join('\n')
    : (state.messages || []).filter(m => m && !m.forgotten && !m.isError).slice(-6).map(m => m.text || '').join('\n');
  const worldbook = buildWorldbookContextSection(state.activeCharId, recent);
  push('skill:worldbook', worldbook);
  const boardSnapshot = summarizeWidgetBoardForContext(state.widgets, state.widgetStates);
  const boardMentioned = /(打卡|待办|清单|看板|罐子|日历|存钱|喝水|组件|widget|家里|记一下|提醒我)/i.test(recent);
  if (needWidget || boardMentioned) {
    const names = (state.widgets || []).map(w => `「${w.title}」`).join('、');
    push('skill:board', [boardSnapshot, names ? `已有组件：${names}` : '',
      '记/勾待办用 ACT op="board" action="todo_add|todo_done" text="事项"；修改组件用 action="widget_patch" title="原名" key="字段" delta="+1" 或 value="值"。'].filter(Boolean).join('\n'));
    if (boardSnapshot) runtime.pendingBoardInjection = { ...scope, snapshot: boardSnapshot };
  }
  if (!boardSnapshot) {
    runtime.injectedBoardSnapshots.delete(scope.key);
    runtime.lastInjectedBoardSnapshot = '';
  }
  if (needWidget) {
    push('skill:widget', `用户要求做或改小组件时输出完整标签：\n<WIDGET title="名称" replace="改旧填原名" height="240">断网HTML/JS片段</WIDGET>\n使用宿主主题 CSS 变量 --w-bg、--w-text、--w-sub、--w-accent、--w-muted、--w-soft、--w-border。按内容自然撑高，禁止 height:100vh 或 min-height:100vh。禁止 localStorage；用 CompanionBridge.getState()/saveState(obj) 读写。每次关键按钮或状态变化同时调用 CompanionBridge.saveState(st) 和 CompanionBridge.emit('简短说明用户刚做了什么')。仅输出 <style>、HTML 与 <script> 片段，不套文档外壳，不在 JS 字符串里直接写 </script>。`);
  }
  if (needImage) {
    const hotGuard = state.settings.imgTrigger !== 'auto' && imageIntent?.imageHotWindow &&
      imageIntent.hotWindowTweakHit && !imageIntent.purePraiseHit;
    const protocol = getImagePromptSection(true, getPromptImageInfo(state.activeCharId), Boolean(hotGuard)).trim();
    if (protocol) push('skill:photo', protocol);
  }
  // No shared hard cap: one skill must not truncate another skill's protocol.
  return blocks.join('\n\n');
}
