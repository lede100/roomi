// Offline single-file HTML memoir exporter with escaped text and image data URLs.
import { escapeHtml, todayKey } from './utils.js';
import { readMediaAsDataUrl, isMediaRef } from './media-store.js';

function fmtTime(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

export async function buildMemoirHtml(charCard, { userName = '' } = {}) {
  const name = charCard?.name || '伴侣';
  const safeName = escapeHtml(name);
  const safeUser = escapeHtml(userName || '我');
  const safePersona = escapeHtml(charCard?.soulMd || charCard?.persona || '').replace(/\n/g, '<br/>');
  const milestones = Array.isArray(charCard?.milestones) ? charCard.milestones : [];
  const favorites = Array.isArray(charCard?.favorites) ? charCard.favorites : [];
  const allMsgs = (Array.isArray(charCard?.messages) ? charCard.messages : [])
    .filter(m => m && !m.imgPending && !m.isError && !m.isDemo && (m.role === 'user' || m.role === 'assistant'));
  // Long histories used to be dumped whole: tens of thousands of bubbles stringified into one
  // HTML page would hang or OOM the WebView. Keep the recent slice and say so in the document.
  const MAX_MEMOIR_MSGS = 3000;
  const omittedCount = Math.max(0, allMsgs.length - MAX_MEMOIR_MSGS);
  const msgs = omittedCount ? allMsgs.slice(-MAX_MEMOIR_MSGS) : allMsgs;

  // Resolve inline thumbnails safely for offline HTML viewing. The budget must go to the NEWEST
  // photos: scanning oldest→newest used to spend it all on the earliest messages.
  const IMG_BUDGET = 80;
  const inlineSet = new Set();
  for (let i = msgs.length - 1; i >= 0 && inlineSet.size < IMG_BUDGET; i--) {
    if (msgs[i] && msgs[i].image) inlineSet.add(msgs[i]);
  }
  const msgHtmlParts = [];
  for (const m of msgs) {
    const isUser = m.role === 'user';
    const who = isUser ? safeUser : safeName;
    let imgHtml = '';
    if (m.image && inlineSet.has(m)) {
      const src = isMediaRef(m.image) ? await readMediaAsDataUrl(m.image) : m.image;
      if (src && src.startsWith('data:image/')) {
        imgHtml = `<div class="m-img"><img src="${escapeHtml(src)}" alt="照片" loading="lazy" /></div>`;
      }
    }
    const textHtml = m.text ? `<div class="m-text">${escapeHtml(m.text).replace(/\n/g, '<br/>')}</div>` : '';
    msgHtmlParts.push(
      `<div class="m-row ${isUser ? 'user' : 'ai'}">` +
        `<div class="m-meta">${who} · ${escapeHtml(fmtTime(m.createdAt))}</div>` +
        `<div class="m-bubble">${imgHtml}${textHtml}</div>` +
      `</div>`
    );
  }

  const milestoneHtml = milestones.length
    ? milestones.map(ms =>
        `<div class="tl-item"><span class="tl-date">${escapeHtml(ms.date || fmtTime(ms.at).slice(0, 10))}</span><span class="tl-title">${escapeHtml(ms.title || '')}</span></div>`
      ).join('')
    : '<p class="empty">还没有记录时光节点，继续一起写下回忆吧。</p>';

  const favHtml = favorites.length
    ? favorites.map(f =>
        `<blockquote><p>${escapeHtml(f.text || '')}</p><footer>— ${escapeHtml(f.who || name)} · ${escapeHtml(fmtTime(f.msgCreatedAt || f.savedAt))}</footer></blockquote>`
      ).join('')
    : '<p class="empty">暂未收藏金句。</p>';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Roomi 电子回忆录 · ${safeName}</title>
<style>
  :root { --bg:#faf8f5; --card:#ffffff; --text:#2b2723; --muted:#7a7268; --accent:#c66a47; --border:#ebe5dc; }
  * { box-sizing: border-box; }
  body { margin:0; padding:24px 16px 64px; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",serif; line-height:1.7; }
  .wrap { max-width:740px; margin:0 auto; }
  header { text-align:center; padding:28px 20px; background:var(--card); border:1px solid var(--border); border-radius:18px; margin-bottom:20px; }
  header h1 { margin:0 0 6px; font-size:24px; color:var(--text); }
  header .sub { color:var(--muted); font-size:13px; }
  nav { display:flex; flex-wrap:wrap; justify-content:center; gap:10px; margin:16px 0 0; }
  nav a { color:var(--accent); text-decoration:none; font-size:13px; padding:4px 12px; border:1px solid var(--border); border-radius:999px; background:var(--bg); }
  section { background:var(--card); border:1px solid var(--border); border-radius:16px; padding:20px; margin-bottom:18px; }
  h2 { margin:0 0 14px; font-size:17px; border-bottom:1px solid var(--border); padding-bottom:8px; color:var(--accent); }
  .persona { font-size:14px; color:var(--text); }
  .tl-item { display:flex; gap:12px; padding:6px 0; border-bottom:1px dashed var(--border); font-size:13.5px; }
  .tl-date { color:var(--accent); font-weight:600; flex-shrink:0; }
  blockquote { margin:0 0 12px; padding:12px 14px; border-left:3px solid var(--accent); background:var(--bg); border-radius:0 10px 10px 0; }
  blockquote p { margin:0 0 6px; font-size:14px; }
  blockquote footer { font-size:12px; color:var(--muted); }
  .m-row { margin-bottom:14px; display:flex; flex-direction:column; }
  .m-row.user { align-items:flex-end; }
  .m-row.ai { align-items:flex-start; }
  .m-meta { font-size:11px; color:var(--muted); margin-bottom:4px; }
  .m-bubble { max-width:84%; padding:10px 14px; border-radius:14px; font-size:14px; border:1px solid var(--border); background:var(--bg); }
  .m-row.user .m-bubble { background:#f3e5dc; border-color:#e8d3c5; }
  .m-img img { max-width:260px; max-height:320px; border-radius:10px; display:block; margin-bottom:6px; }
  .empty { color:var(--muted); font-size:13px; text-align:center; padding:8px 0; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>📖 与「${safeName}」的电子回忆录</h1>
      <div class="sub">导出日期：${escapeHtml(todayKey())} · 共 ${allMsgs.length} 条对话${omittedCount ? `（本文件含最近 ${msgs.length} 条）` : ''} · 亲密度 ♥ ${Number(charCard?.affection ?? 68)}</div>
      <nav>
        <a href="#sec-profile">角色简介</a>
        <a href="#sec-timeline">相处时光轴</a>
        <a href="#sec-favs">心动收藏 (${favorites.length})</a>
        <a href="#sec-chat">完整对话 (${msgs.length})</a>
      </nav>
    </header>
    <section id="sec-profile"><h2>角色简介</h2><div class="persona">${safePersona}</div></section>
    <section id="sec-timeline"><h2>相处时光轴</h2>${milestoneHtml}</section>
    <section id="sec-favs"><h2>心动收藏</h2>${favHtml}</section>
    <section id="sec-chat"><h2>完整对话记录</h2>${omittedCount ? `<p class="empty">为控制文件大小，已省略较早的 ${omittedCount} 条消息（App 内记录完整保留）</p>` : ''}${msgHtmlParts.join('') || '<p class="empty">暂无对话记录</p>'}</section>
  </div>
</body>
</html>`;
}

export async function exportMemoirFile(charCard, opts = {}) {
  const html = await buildMemoirHtml(charCard, opts);
  const cleanName = String(charCard?.name || 'roomi').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 28) || 'roomi';
  const fileName = `roomi-memoir-${cleanName}-${todayKey()}.html`;
  const fs = globalThis.window?.Capacitor?.Plugins?.Filesystem;
  if (fs?.writeFile) {
    try {
      await fs.writeFile({
        path: `Roomi/${fileName}`,
        data: html,
        directory: 'DOCUMENTS',
        encoding: 'utf8',
        recursive: true
      });
      return { ok: true, mode: 'native', fileName, path: `Documents/Roomi/${fileName}` };
    } catch {}
  }
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  return { ok: true, mode: 'web', fileName };
}
