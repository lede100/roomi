// Local Document Reader (.txt / .md / .json / .csv / optional mammoth .docx)
import { validateZipWithBudget } from './backup.js';

const MAX_FILE_BYTES = 15 * 1024 * 1024; // 15MB
const MAX_CHARS = 12000;
const HEAD_CHARS = 9000;
const TAIL_CHARS = 3000;
const DOCX_MAX_ENTRIES = 512;
const DOCX_MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const DOCX_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const DOCX_WORKER_TIMEOUT_MS = 20000;

const TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'json', 'csv', 'log', 'yaml', 'yml', 'xml']);

function getExt(fileName) {
  const clean = String(fileName || '').trim().toLowerCase();
  const dot = clean.lastIndexOf('.');
  return dot >= 0 ? clean.slice(dot + 1) : '';
}

export function trimDocumentText(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (text.length <= MAX_CHARS) {
    return { text, charCount: text.length, truncated: false };
  }
  const omitted = text.length - HEAD_CHARS - TAIL_CHARS;
  const trimmed = `${text.slice(0, HEAD_CHARS)}\n\n...[中间省略约 ${omitted} 字]...\n\n${text.slice(-TAIL_CHARS)}`;
  return { text: trimmed, charCount: text.length, truncated: true };
}

async function extractDocxRawText(arrayBuffer, mammoth) {
  if (typeof Worker === 'function' && typeof Blob === 'function' && typeof URL?.createObjectURL === 'function') {
    const mammothUrl = new URL('../vendor/mammoth.browser.min.js', import.meta.url).href;
    let worker;
    let objectUrl;
    const source = `importScripts(${JSON.stringify(mammothUrl)});self.onmessage=async function(e){try{var r=await self.mammoth.extractRawText({arrayBuffer:e.data});postMessage({ok:true,value:String(r&&r.value||'')});}catch(err){postMessage({ok:false,error:String(err&&err.message||err)})}};`;
    try {
      objectUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      worker = new Worker(objectUrl);
      return await new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (err) reject(err); else resolve(value);
        };
        timer = setTimeout(() => {
          const err = new Error('DOCX 解析超时，请拆分文档或另存为 TXT 后重试');
          err.name = 'TimeoutError';
          finish(err);
        }, DOCX_WORKER_TIMEOUT_MS);
        worker.onmessage = event => {
          const data = event.data || {};
          finish(data.ok ? null : new Error(`DOCX 解析失败：${data.error || '未知错误'}`), data.ok ? String(data.value || '') : '');
        };
        worker.onerror = event => {
          try { event.preventDefault(); } catch {}
          finish(new Error(`DOCX Worker 解析失败：${event.message || '未知错误'}`));
        };
        try {
          // 转让唯一缓冲区；超时时 terminate 能真正停止 Mammoth，而不只是让主线程 Promise 超时。
          worker.postMessage(arrayBuffer, [arrayBuffer]);
        } catch (err) {
          finish(err);
        }
      });
    } finally {
      try { worker?.terminate(); } catch {}
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
  }
  // 无 Worker 的旧环境仍可使用已有 Mammoth 路径；ZIP 输出预算先生效，但此处不提供硬 CPU 截止。
  const result = await mammoth.extractRawText({ arrayBuffer });
  return String(result?.value || '');
}

export async function readLocalDocumentFile(file) {
  if (!file) throw new Error('未选择文件');
  const name = String(file.name || '未命名文件').trim();
  const size = Number(file.size) || 0;
  if (size > MAX_FILE_BYTES) {
    throw new Error('文件超过 15MB 上限，请拆分后再发送');
  }
  const ext = getExt(name);
  let rawText = '';

  if (ext === 'docx') {
    const mammoth = globalThis.window?.mammoth;
    if (!mammoth?.extractRawText) {
      throw new Error('当前安装包未内置 Word 解析库，请先将 .docx 另存为 .txt 或 .md 后发送');
    }
    const arrayBuffer = await file.arrayBuffer();
    const zipBytes = new Uint8Array(arrayBuffer);
    if (zipBytes.byteLength > MAX_FILE_BYTES) throw new Error('文件实际内容超过 15MB 上限');
    try {
      // 必须在 Mammoth 前完成：条目数、声明大小、真实展开输出及 CRC 任一不可信都拒绝。
      validateZipWithBudget(zipBytes, {
        maxEntries: DOCX_MAX_ENTRIES,
        maxEntryBytes: DOCX_MAX_ENTRY_BYTES,
        maxJsonBytes: DOCX_MAX_ENTRY_BYTES,
        maxTotalBytes: DOCX_MAX_TOTAL_BYTES
      });
    } catch (err) {
      throw new Error(`DOCX ZIP 安全校验未通过：${err?.message || err}`);
    }
    rawText = await extractDocxRawText(arrayBuffer, mammoth);
  } else if (TEXT_EXTS.has(ext) || String(file.type || '').startsWith('text/')) {
    rawText = await file.text();
  } else {
    throw new Error(`暂不支持 .${ext || 'unknown'} 格式，目前支持 txt / md / json / csv / docx`);
  }

  const { text, charCount, truncated } = trimDocumentText(rawText);
  if (!text) throw new Error('文件内容为空，无法读取');
  return { name, ext: ext || 'txt', size, charCount, truncated, text };
}

export function formatFileAttachmentForCurrentTurn(att) {
  if (!att || !att.text) return '';
  const safeName = String(att.name || 'file.txt').replace(/["<>\r\n]/g, '_');
  const safeBody = String(att.text).replace(/<\/shared_file>/gi, '[/shared_file]');
  return `<shared_file name="${safeName}" chars="${Number(att.charCount) || safeBody.length}">\n${safeBody}\n</shared_file>`;
}

export function formatFileAttachmentForHistory(att) {
  if (!att) return '';
  const safeName = String(att.name || '文件').replace(/[\r\n]/g, ' ').slice(0, 60);
  const chars = Number(att.charCount) || 0;
  return `[用户曾分享文件：${safeName}${chars ? `（约 ${chars} 字）` : ''}]`;
}
