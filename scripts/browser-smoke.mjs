#!/usr/bin/env node
// 浏览器端冒烟测试：起本地静态服务 → Chromium 真实加载 → 点关键路径。
//
// 存在的意义：smoke-v.mjs 跑在 Node 里没有 DOM，测不到 appendChatMessage / insertBefore
// 这类运行时崩溃；check-dom-ids.mjs 只做静态对账，也测不到。这一层专门补运行时。
//
// 依赖：playwright-core（devDependency，不进 www/）+ 一个 Chromium。
// 浏览器查找顺序：CHROME_PATH 环境变量 → 系统常见路径 → playwright 自带。
//
// 用法：
//   node scripts/browser-smoke.mjs
//   node scripts/browser-smoke.mjs --headed

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HEADED = process.argv.includes('--headed');
const PORT = Number(process.env.SMOKE_PORT || 0);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const QUICK_PROMPTS = [
  '帮我做一个早睡监督打卡卡，我每次打卡你要夸我',
  '今晚不知道吃什么，给我现做一个美食决定转盘',
  '帮我做一个我们一起去旅行的倒计时组件',
  '帮我做个心情玻璃罐，我点情绪就能往里丢一颗彩球'
];

let passed = 0;
let failed = 0;
const failures = [];
function assert(cond, name, detail) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else {
    failed++; failures.push(name);
    console.error(`  ✗ ${name}${detail ? `  ← ${detail}` : ''}`);
  }
}
function section(t) { console.log(`\n== ${t} ==`); }
async function waitForAsync(p, fn, arg, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await p.evaluate(fn, arg)) return;
    await p.waitForTimeout(50);
  }
  throw new Error('异步页面状态未在时限内达到预期');
}

function startServer() {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      try {
        const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
        const rel = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^(\.\.[/\\])+/, '');
        const filePath = join(ROOT, rel);
        if (!filePath.startsWith(ROOT)) { res.writeHead(403).end(); return; }
        const buf = await readFile(filePath);
        res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' });
        res.end(buf);
      } catch {
        res.writeHead(404).end();
      }
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

function findChromium() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  for (const p of candidates) if (existsSync(p)) return p;
  return undefined;
}

const server = await startServer();
const { port } = server.address();
const baseURL = `http://127.0.0.1:${port}/index.html`;

const browser = await chromium.launch({
  executablePath: findChromium(),
  headless: !HEADED,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

// 用手机视口，贴近真实使用场景（桌面 520px 以上会走另一套居中布局）
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  locale: 'zh-CN',
});

const observedPages = [];
function observePage(p) {
  const observed = { url: '', pageErrors: [], consoleErrors: [], requestFailures: [], expectedRequestFailures: new Set(), expectedConsoleErrors: [] };
  observedPages.push(observed);
  p.on('pageerror', e => observed.pageErrors.push(String(e.stack || e.message || e)));
  p.on('console', m => {
    if (m.type() === 'error') observed.consoleErrors.push({ text: m.text(), location: m.location() });
  });
  p.on('requestfailed', r => observed.requestFailures.push({ url: r.url(), error: r.failure()?.errorText || '' }));
  return observed;
}
context.on('page', observePage);
const page = await context.newPage();
const mainObserved = observePage(page);
const pageErrors = mainObserved.pageErrors;
const consoleErrors = mainObserved.consoleErrors;

async function closeCompanionHome(p) {
  if (await p.locator('#companionHomeModal.show').count()) {
    await p.locator('#closeCompanionHomeBtn').click();
    await p.waitForFunction(() => !document.getElementById('companionHomeModal').classList.contains('show')
      || document.getElementById('appDialogBackdrop').classList.contains('show'));
    if (await p.locator('#appDialogBackdrop.show').count()) await p.locator('#appDialogConfirmBtn').click();
    await p.locator('#companionHomeModal.show').waitFor({ state: 'hidden' });
  }
}

async function openCompanionHome(p) {
  if (await p.locator('#companionHomeModal.show').count()) return;
  // 头像双击会拍一拍；关闭后快速重开也必须越过 340ms 判定窗口。
  await p.waitForTimeout(360);
  await p.locator('#avatarText').click();
  await p.locator('#companionHomeModal.show').waitFor();
}

async function openCompanionMenu(p) {
  await closeCompanionHome(p);
  if (!(await p.locator('#charQuickMenu.show').count())) await p.locator('#companionSwitcherBtn').click();
  await p.locator('#charQuickMenu.show').waitFor();
}

async function openNewCharacter(p) {
  await openCompanionMenu(p);
  const create = p.locator('#charQuickMenu #newCharacterBtn');
  assert(await create.isVisible() && (await create.textContent()).trim() === '+ 新建角色', '快捷菜单动态提供 + 新建角色');
  await create.click();
  await p.locator('#characterCreateModal.show').waitFor();
  assert(!(await p.locator('#charQuickMenu.show').count()), '菜单新建打开创建视图并收起快捷菜单');
}

async function expandDetails(p, id) {
  if (!(await p.locator(`#${id}`).evaluate(el => el.open))) await p.locator(`#${id} > summary`).click();
}

try {
  // ---------- A. 冷启动 ----------
  section('A. 冷启动');
  await page.goto(baseURL, { waitUntil: 'load', timeout: 30000 });
  await page.waitForTimeout(1800);

  assert(pageErrors.length === 0, '加载后无 pageerror', pageErrors[0]);
  assert(consoleErrors.length === 0, '加载后无 console.error', consoleErrors[0]);
  assert(Boolean(await page.$('#appShell')), '#appShell 存在');
  assert(Boolean(await page.$('#chatScroll')), '#chatScroll 存在');
  const entryState = await page.evaluate(() => ({
    removed: ['profileSearchBtn', 'profileCalendarBtn', 'profileFavoritesBtn', 'openGalleryBtn', 'profileGalleryBtn',
      'clearCompatCacheBtn', 'profileSwitchBtn', 'profileCharacterPicker', 'charBar', 'profileGroups', 'profileCreateGroupBtn',
      'chatModePicker', 'keyGuideBanner', 'keyGuideGoBtn', 'keyGuideCloseBtn', 'keyHelpLink', 'lightboxRedrawBtn']
      .filter(id => document.getElementById(id)),
    retained: ['searchChatBtn', 'archiveModal', 'resetModelCompatBtn', 'companionSwitcherBtn', 'charQuickMenu',
      'profileCharacterList', 'profileNewCharacterBtn', 'storyToggleBtn', 'modeBadge', 'keyHelpBox', 'lightboxPromptGoBtn'].every(id => document.getElementById(id)),
    switcher: (() => {
      const btn = document.getElementById('companionSwitcherBtn'), rect = btn.getBoundingClientRect();
      const name = document.getElementById('companionNameDisplay');
      // 名字按钮视觉高 22px，::after 向外扩展真实点击热区。
      const after = getComputedStyle(btn, '::after');
      const extra = side => after.content !== 'none' && after.display !== 'none' ? Math.max(0, -parseFloat(after[side]) || 0) : 0;
      return { tag: btn.tagName, width: rect.width, height: rect.height,
        hitWidth: rect.width + extra('left') + extra('right'), hitHeight: rect.height + extra('top') + extra('bottom'),
        containsName: btn.parentElement.matches('.companion-name-row') && btn.contains(name),
        containsProfileTarget: btn.contains(document.getElementById('avatarText')),
        controls: btn.getAttribute('aria-controls'), expanded: btn.getAttribute('aria-expanded') };
    })()
  }));
  assert(entryState.removed.length === 0, 'U1-U6 重复入口已移除', JSON.stringify(entryState.removed));
  assert(entryState.retained, 'U1-U6 保留入口与主页角色管理入口齐备');
  assert(entryState.switcher.tag === 'BUTTON' && entryState.switcher.width > 0 && entryState.switcher.height > 0
    && entryState.switcher.hitWidth >= 32 && entryState.switcher.hitHeight >= 36 && !entryState.switcher.containsProfileTarget,
    'U3 名字切换按钮与头像入口分离且热区至少 32×36', JSON.stringify(entryState.switcher));
  assert(entryState.switcher.containsName && entryState.switcher.controls === 'charQuickMenu' && entryState.switcher.expanded === 'false',
    '角色名包含在菜单按钮内，初始快捷菜单收起');
  assert((await page.locator('.header #newCharacterBtn').count()) === 0, '新建角色不再常驻顶栏');
  await openNewCharacter(page);
  assert(!(await page.locator('#companionHomeModal.show').count()), '冷启动新建无需先打开主页');
  await page.locator('#backToEditBtn').click();
  assert(!(await page.locator('#characterCreateModal.show').count()) && !(await page.locator('#companionHomeModal.show').count()), '新建关闭只返回原界面，不打开主页');
  await openCompanionHome(page);
  assert(!(await page.locator('#charQuickMenu.show').count()), '头像仍只打开主页');
  await closeCompanionHome(page);

  const headerBox = await page.$eval('.header', el => {
    const r = el.getBoundingClientRect();
    return { top: Math.round(r.top), height: Math.round(r.height) };
  }).catch(() => null);
  assert(Boolean(headerBox && headerBox.height > 40), '顶栏已渲染且有高度', JSON.stringify(headerBox));

  const msgCount = await page.$eval('#chatScroll', el => el.querySelectorAll('.msg-row').length);
  assert(msgCount > 0, '聊天页默认有开场消息', `msg-row=${msgCount}`);

  // ---------- B. 设置页 ----------
  section('B. 设置页入口与分组');
  const settings = await page.evaluate(async () => {
    const btn = document.getElementById('openSettingsBtn');
    if (!btn) return { skipped: true };
    btn.click();
    await new Promise(r => setTimeout(r, 500));
    const modal = document.getElementById('settingsModal');
    const tabs = [...document.querySelectorAll('.set-tab[data-set-tab]')];
    const openedOk = [];
    for (const t of tabs) {
      t.click();
      await new Promise(r => setTimeout(r, 200));
      const visible = [...document.querySelectorAll('.set-pane, .settings-pane')]
        .filter(p => p.dataset.setPane === t.dataset.setTab)
        .some(p => getComputedStyle(p).display !== 'none');
      openedOk.push({ key: t.dataset.setTab, visible });
    }
    return {
      skipped: false,
      modalShown: Boolean(modal && modal.classList.contains('show')),
      tabCount: tabs.length,
      openedOk,
    };
  });

  if (settings.skipped) {
    failed++; failures.push('设置按钮缺失');
    console.error('  ✗ 未找到 #openSettingsBtn');
  } else {
    assert(settings.modalShown, '设置面板能打开（#settingsModal.show）');
    // v2 精简为「模型 / 全局与数据」两个分组
    assert(settings.tabCount === 2, '设置页有 2 个分组（模型 / 全局与数据）', `实际 ${settings.tabCount}`);
    const allOpen = settings.openedOk.every(x => x.visible);
    assert(allOpen, '每个分组都能渲染出内容', JSON.stringify(settings.openedOk));
  }

  // ---------- B2. v1.4.0 设置页三段胶囊 ----------
  section('B2. 模型页三段胶囊与子屏');
  const subTabs = await page.evaluate(async () => {
    // 切到模型页
    const modelTab = [...document.querySelectorAll('#setTabBar [data-set-tab]')].find(b => b.dataset.setTab === 'model');
    modelTab?.click();
    await new Promise(r => setTimeout(r, 300));
    const bar = document.getElementById('modelSubTabBar');
    if (!bar) return { skipped: true };
    const out = {};
    for (const key of ['chat', 'img', 'tts']) {
      [...bar.querySelectorAll('[data-model-tab]')].find(b => b.dataset.modelTab === key)?.click();
      await new Promise(r => setTimeout(r, 220));
      const pane = document.querySelector(`[data-model-pane="${key}"]`);
      out[key] = Boolean(pane && getComputedStyle(pane).display !== 'none');
    }
    // 语音子屏：点开 OpenAI 后配置区应出现
    [...bar.querySelectorAll('[data-model-tab]')].find(b => b.dataset.modelTab === 'tts')?.click();
    await new Promise(r => setTimeout(r, 200));
    const ttsOnBtn = [...document.querySelectorAll('#ttsProviderPicker [data-tts-provider]')].find(b => b.dataset.ttsProvider === 'openai');
    ttsOnBtn?.click();
    await new Promise(r => setTimeout(r, 250));
    const ttsFields = document.getElementById('ttsConfigFields');
    const ttsVisible = Boolean(ttsFields && getComputedStyle(ttsFields).display !== 'none');
    const ttsModelInput = document.getElementById('cfgTtsModel');
    const ttsVoiceInput = document.getElementById('cfgTtsVoice');
    const ttsTestBtn = document.getElementById('ttsTestBtn');
    // 关掉，避免污染后续用例
    [...document.querySelectorAll('#ttsProviderPicker [data-tts-provider]')].find(b => b.dataset.ttsProvider === 'off')?.click();
    await new Promise(r => setTimeout(r, 150));
    return {
      skipped: false,
      panes: out,
      ttsVisible,
      hasTtsInputs: Boolean(ttsModelInput && ttsVoiceInput && ttsTestBtn),
      utilityInput: Boolean(document.getElementById('cfgUtilityModel'))
    };
  });

  assert(!subTabs.skipped, '模型页子屏导航存在');
  if (!subTabs.skipped) {
    assert(subTabs.panes.chat && subTabs.panes.img && subTabs.panes.tts, '三段胶囊能逐一切换子屏', JSON.stringify(subTabs.panes));
    assert(subTabs.ttsVisible, '语音开启后配置区展开');
    assert(subTabs.hasTtsInputs, '语音子屏含模型名 / 音色 / 试听按钮');
    assert(subTabs.utilityInput, '进阶调优里有副模型输入框');
  }

  // ---------- B3. Muse 伴侣主页三分区与文档入口 ----------
  section('B3. Muse 伴侣主页三分区与文档入口');
  await page.locator('#closeSettingsBtn').click();
  await page.locator('#settingsModal.show').waitFor({ state: 'hidden' });
  await openCompanionHome(page);
  const muse = await page.evaluate(() => {
    const home = document.getElementById('companionHomeModal');
    const nav = [...document.querySelectorAll('#companionHomeNav [data-profile-tab]')];
    const tops = new Set(nav.map(b => Math.round(b.getBoundingClientRect().top)));
    return {
      shown: Boolean(home?.classList.contains('show')),
      navKeys: nav.map(b => b.dataset.profileTab),
      sameRow: tops.size === 1,
      coreActive: Boolean(document.querySelector('[data-profile-pane="core"]')?.classList.contains('active')),
      hasDocs: ['openSoulMdBtn', 'openMemoryMdBtn', 'soulUpdatedDate', 'memoryUpdatedDate', 'memoryPendingDot',
        'profileLogsFold', 'profileWorldbookFold'].every(id => Boolean(document.querySelector('[data-profile-pane="core"]').contains(document.getElementById(id))))
    };
  });
  assert(muse.shown, '伴侣主页能打开');
  assert(JSON.stringify(muse.navKeys) === JSON.stringify(['core', 'appearance', 'manage']), '伴侣主页只含人设与记忆、装扮与模型、动态与管理三分区', JSON.stringify(muse.navKeys));
  assert(muse.sameRow, '三个导航入口在同一行');
  assert(muse.coreActive, '默认落在人设与记忆页');
  assert(muse.hasDocs, 'SOUL.md / MEMORY.md / 更新日期 / 待采纳标记 / 日志 / 世界书均保留在核心页');
  assert(!(await page.locator('#charQuickMenu.show').count()), 'U3 点头像仅进主页，不打开切换菜单');
  assert(await page.locator('#profileCharacterList [data-profile-character].active').isVisible()
    && await page.locator('#profileNewCharacterBtn').isVisible(), '主页保留当前角色切换项与新建入口');
  for (const key of muse.navKeys) {
    await page.locator(`#companionHomeNav [data-profile-tab="${key}"]`).click();
    assert(await page.locator(`[data-profile-pane="${key}"]`).isVisible()
      && await page.locator(`#companionHomeNav [data-profile-tab="${key}"]`).getAttribute('aria-selected') === 'true'
      && (await page.locator('#companionHomeModal [data-profile-pane]:visible').count()) === 1, `主页 ${key} 分区点击后独占显示并同步选中状态`);
  }
  assert((await page.locator('#companionHomeNav [data-profile-tab="manage"]').textContent()).includes('动态与管理')
    && await page.locator('[data-profile-pane="manage"] #publishMomentNowBtn').isVisible()
    && await page.locator('[data-profile-pane="manage"] #momentsList').isVisible(), '动态入口和列表归属动态与管理分区');
  assert(await page.locator('[data-profile-pane="manage"] #profileMaintenanceFold > summary').isVisible()
    && !(await page.locator('#deleteCharBtn').isVisible()), '维护操作默认折叠，与动态入口分开');
  await closeCompanionHome(page);
  await page.locator('#companionNameDisplay').click();
  await page.locator('#charQuickMenu.show').waitFor();
  assert(!(await page.locator('#companionHomeModal.show').count()), 'U3 点菜单按钮内的名字仅打开快捷菜单');
  assert(await page.locator('#charQuickMenu').getByRole('button', { name: '+ 建群', exact: true }).isVisible(), 'U3 快捷菜单含建群入口');
  assert(await page.locator('#charQuickMenu #newCharacterBtn').isVisible()
    && (await page.locator('#charQuickMenu #newCharacterBtn').textContent()).trim() === '+ 新建角色', '快捷菜单保留新建角色入口');
  assert((await page.locator('#charQuickMenu .char-quick-item').filter({ hasText: '管理伴侣角色' }).count()) === 0,
    '快捷菜单不重复提供管理角色入口');
  assert(await page.locator('#charQuickMenu .char-quick-item.active').isVisible(), '快捷菜单保留当前角色切换项');
  await page.locator('#companionSwitcherBtn').click();
  await page.locator('#searchChatBtn').click();
  await page.locator('#archiveModal.show').waitFor();
  for (const tab of ['search', 'favorites', 'gallery']) {
    await page.locator(`#archiveTabBar [data-arch-tab="${tab}"]`).click();
    assert(await page.locator(`#archiveModal [data-arch-pane="${tab}"]`).isVisible(), `U1 放大镜统一访问 ${tab}`);
  }
  await page.locator('#archiveTabBar [data-arch-tab="search"]').click();
  await page.locator('#toggleArchiveCalBtn').click();
  assert(await page.locator('#archiveCalPanel').isVisible(), 'U1 搜索内可展开日历');
  await page.locator('#closeArchiveBtn').click();
  await openCompanionHome(page);

  // ---------- B4. v1.5.2 昵称框防挤塌与滑块轨道 ----------
  section('B4. 昵称框宽度与滑块轨道');
  await page.locator('#editCompanionBtn').click();
  await page.locator('#companionEditModal.show').waitFor();
  const cfgNameW = Math.round((await page.locator('#cfgName').boundingBox()).width);
  await page.locator('#closeCompanionEditBtn').click();
  await openNewCharacter(page);
  const gbNameW = Math.round((await page.locator('#gbName').boundingBox()).width);
  await page.locator('#backToEditBtn').click();
  await closeCompanionHome(page);
  await page.locator('#openSettingsBtn').click();
  await page.locator('#settingsModal.show').waitFor();
  await page.locator('#setTabBar [data-set-tab="data"]').click();
  if (!(await page.locator('#accAppearance').evaluate(el => el.open))) await page.locator('#accAppearance > summary').click();
  const layoutGuard = {
    cfgNameW, gbNameW,
    hasSliderTrack: await page.locator('#cfgFontSize').evaluate(el => /linear-gradient/i.test(getComputedStyle(el).backgroundImage))
  };
  assert(layoutGuard.cfgNameW > 80, `伴侣编辑页 #cfgName 宽度不被年龄框挤塌 (${layoutGuard.cfgNameW}px)`);
  if (layoutGuard.gbNameW >= 0) {
    assert(layoutGuard.gbNameW > 80, `新建角色页 #gbName 宽度不被年龄框挤塌 (${layoutGuard.gbNameW}px)`);
  }
  assert(layoutGuard.hasSliderTrack, '#accAppearance 内滑块轨道保留 linear-gradient 进度高亮');

  // ---------- C. P0-2 生图 Token 输入框 ----------
  section('C. P0-2 生图渠道反复切换');
  const imgToggle = await page.evaluate(async () => {
    const tab = [...document.querySelectorAll('.set-tab[data-set-tab]')].find(t => t.dataset.setTab === 'model');
    if (!tab) return { skipped: true, why: 'no model tab' };
    tab.click();
    await new Promise(r => setTimeout(r, 400));

    const picker = document.getElementById('imgProviderPicker');
    if (!picker) return { skipped: true, why: 'no imgProviderPicker' };

    const pick = async (p) => {
      const b = picker.querySelector(`[data-img-provider="${p}"]`);
      if (!b) return null;
      b.click();
      await new Promise(r => setTimeout(r, 260));
      const el = document.getElementById('cfgImgApiKey');
      return el ? { disabled: el.disabled, opacity: el.style.opacity, ph: el.placeholder } : null;
    };
    return { skipped: false, openai1: await pick('openai'), modelscope: await pick('modelscope'), openai2: await pick('openai') };
  });

  if (imgToggle.skipped) {
    failed++;
    failures.push(`生图渠道入口缺失：${imgToggle.why}`);
    console.error(`  ✗ 生图渠道入口缺失：${imgToggle.why}`);
  } else {
    const ms = imgToggle.modelscope;
    assert(Boolean(ms), '能切到魔搭渠道');
    assert(ms && ms.disabled === false, '切回魔搭后 Token 框可用', JSON.stringify(ms));
    assert(ms && ms.opacity !== '0.55', '切回魔搭后透明度已恢复', JSON.stringify(ms));
    assert(ms && !/复用上方对话 Key/.test(ms.ph || ''), '切回魔搭后 placeholder 已复位', ms?.ph?.slice(0, 30));
    assert(imgToggle.openai2 && imgToggle.openai2.disabled === false
      && /端点不同|独立生图 Key/.test(imgToggle.openai2.ph || ''),
    '对话与生图端点不同不复用 Key，独立图片 Key 可编辑', JSON.stringify(imgToggle.openai2));
  }

  // ---------- D. 小窝添加面板与自定义需求 ----------
  // 先 reload：C 段在设置页里切过渠道，残留状态会污染布局判断
  section('D. 看板创建区与自定义跳转');
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(1500);
  await page.locator('.tab-btn[data-tab="1"]').click();
  const board = await page.evaluate(() => {
    const create = document.querySelector('#boardScroll #boardCreatePanel.board-create');
    const list = document.getElementById('widgetList');
    return {
      prompts: [...document.querySelectorAll('#quickBar .chip[data-prompt]')].map(b => b.dataset.prompt),
      chatQuickCount: document.querySelectorAll('.pane-chat-inner #quickBar, .pane-chat-inner .chip[data-prompt]').length,
      unified: Boolean(create && ['quickBar', 'askNewWidgetBtn', 'boardTplBar'].every(id => create.contains(document.getElementById(id))) && !create.contains(list)),
      beforeList: Boolean(create && list && (create.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING)),
      details: create?.tagName === 'DETAILS' && Boolean(create.querySelector(':scope > summary')),
      open: create?.open,
      widgetCount: list.querySelectorAll('.widget-card').length,
      templateDetails: document.getElementById('boardTplBar').closest('details')?.id,
      groups: ['quickBar', 'askNewWidgetBtn', 'boardTplBar'].map(id => document.getElementById(id).closest('section')?.getAttribute('aria-label')),
      settingsInBoard: document.querySelectorAll('#boardScroll #settingsModal, #boardScroll #openSettingsBtn, #boardScroll .set-pane').length
    };
  });
  assert(JSON.stringify(board.prompts) === JSON.stringify(QUICK_PROMPTS), '四个快捷项保留原 prompt');
  assert(board.chatQuickCount === 0 && board.unified && board.beforeList, '快捷项、自定义、模板同属看板创建区且位于组件列表之前', JSON.stringify(board));
  assert(board.details && board.open === (board.widgetCount === 0), '小窝添加面板有 summary 入口：已有组件默认收起，空小窝默认展开', JSON.stringify(board));
  assert(board.templateDetails === 'boardCreatePanel', '直接模板不再套第二层折叠');
  assert(JSON.stringify(board.groups) === JSON.stringify(['让 AI 制作', '让 AI 制作', '直接添加模板']), 'AI 快捷需求与直接模板清楚分组', JSON.stringify(board.groups));
  assert(board.settingsInBoard === 0, '设置不混入看板组件');
  await expandDetails(page, 'boardCreatePanel');
  for (const chip of await page.locator('#quickBar .chip[data-prompt]').all()) assert(await chip.isVisible(), '展开添加面板后离线演示可见看板快捷项');
  assert((await page.locator('#askNewWidgetBtn').textContent()).trim() === '自定义需求', 'AI 制作区保留自定义需求入口');
  await page.locator('#askNewWidgetBtn').click();
  await page.waitForTimeout(1000);
  const jump = await page.evaluate(() => {

    const header = document.querySelector('.header')?.getBoundingClientRect();
    const input = document.getElementById('chatInput');
    const firstRow = document.querySelector('#chatScroll .msg-row');
    const firstRect = firstRow?.getBoundingClientRect();
    const activeTab = document.querySelector('.tab-btn.active');
    return {
      skipped: false,
      scrollY: window.scrollY,
      vvTop: window.visualViewport?.offsetTop ?? 0,
      docScrollTop: document.documentElement.scrollTop,
      headerTop: header ? Math.round(header.top) : null,
      headerVisible: Boolean(header && header.top >= -1 && header.height > 40),
      inputValue: input?.value ?? '',
      firstMsgTop: firstRect ? Math.round(firstRect.top) : null,
      activeTab: activeTab?.dataset.tab ?? null,
    };
  });

  assert(jump.activeTab === '0', '已切到聊天页', `activeTab=${jump.activeTab}`);
  assert(jump.scrollY === 0 && jump.docScrollTop === 0 && jump.vvTop === 0, '页面未被整体推起', JSON.stringify({ y: jump.scrollY, vv: jump.vvTop }));
  assert(jump.headerVisible, '顶栏仍在可视区内', `headerTop=${jump.headerTop}`);
  assert(/帮我现做一个/.test(jump.inputValue), '输入框已预填「帮我现做一个」', jump.inputValue);
  assert(jump.firstMsgTop !== null && jump.firstMsgTop >= 0, '首条消息未被顶部裁切', `top=${jump.firstMsgTop}`);

  // ---------- E. P0-1 typingRow 脱离 DOM ----------
  // 说明：建群需要 ≥2 个角色，默认存档只有 1 个，无法走真实建群路径。
  // 这里直接制造同一个故障态——chatScroll 被清空、typingRow 随之脱离（renderGroupChatMessages 就是这么干的），
  // 然后触发一次小组件 emit（→ flushWidgetEvents → triggerCompanionReply → appendChatMessage），
  // 修复前必抛 NotFoundError。
  section('E. P0-1 typingRow 脱离 DOM 后的看板事件');
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(1500);

  await page.locator('.tab-btn[data-tab="1"]').click();
  await expandDetails(page, 'boardCreatePanel');
  await page.locator('#boardTplBar [data-board-tpl="saving"]').click();
  await page.waitForTimeout(900);
  const widgetReady = (await page.locator('#widgetList iframe').count()) > 0;
  assert(widgetReady, '看板组件已挂载');

  if (widgetReady) {
    const before = pageErrors.length;
    await page.evaluate(() => {
      // 模拟群聊渲染后的状态：清空容器，typingRow 被 detach
      document.getElementById('chatScroll').innerHTML = '';
    });
    let clicked = false;
    try {
      await page.frameLocator('#widgetList iframe').first().locator('[data-add="50"]').click({ timeout: 5000 });
      clicked = true;
    } catch { clicked = false; }
    assert(clicked, '能在组件内点按（触发 CompanionBridge.emit）');
    await page.waitForTimeout(2000);
    assert(pageErrors.length === before, 'typingRow 脱离后处理看板事件不抛异常',
      pageErrors.slice(before).join(' | '));
  }

  // ---------- E2. v1.6.1 真机视口 / 头像绿点 / 空组件计数 ----------
  section('E2. v1.6.1 视口溢出与计数隐藏');
  const v161Check = await page.evaluate(() => {
    const shell = document.getElementById('appShell');
    const countEl = document.getElementById('widgetCount');
    return {
      noShellOverflow: shell ? (shell.scrollHeight === shell.clientHeight && shell.scrollTop === 0) : false,
      countDisplay: countEl ? getComputedStyle(countEl).display : '',
      countText: countEl ? countEl.textContent : ''
    };
  });
  assert(v161Check.noShellOverflow, '#appShell 关闭弹窗态无 28px 溢出且 scrollTop === 0', JSON.stringify(v161Check));

  // ---------- E3. v1.6.6 B01 真浏览器分支创建与切换回归 ----------
  section('E3. v1.6.6 真浏览器分支创建与切换');
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(1200);
  await page.evaluate(() => {
    const input = document.getElementById('chatInput');
    const send = document.getElementById('sendBtn');
    if (input && send) {
      input.value = '分支测试第一句';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      send.click();
    }
  });
  await page.waitForFunction(() => document.querySelectorAll('#chatScroll .msg-row[data-msg-id]').length >= 2, null, { timeout: 6000 });
  await page.waitForTimeout(1600);
  const msgCountBeforeFork = await page.locator('#chatScroll .msg-row[data-msg-id]').count();
  const forkOpened = await page.evaluate(() => {
    const rows = document.querySelectorAll('#chatScroll .msg-row[data-msg-id]');
    if (rows.length < 2) return false;
    rows[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    return true;
  });
  let branchFlowOk = false;
  if (forkOpened && msgCountBeforeFork >= 2) {
    const forkBtn = page.locator('#msgPopover button', { hasText: '从此分支' });
    if (await forkBtn.count()) {
      await forkBtn.first().click();
      await page.waitForTimeout(350);
      const barVisible = await page.locator('#branchBar').isVisible();
      const afterForkCount = await page.locator('#chatScroll .msg-row[data-msg-id]').count();
      if (barVisible && afterForkCount === 1) {
        await page.locator('#openBranchModalBtn').click();
        await page.waitForTimeout(300);
        const switchBtn = page.locator('#branchModal button', { hasText: '切换' });
        if (await switchBtn.count()) {
          await switchBtn.first().click();
          await page.waitForTimeout(350);
          const restoredCount = await page.locator('#chatScroll .msg-row[data-msg-id]').count();
          const modalOpen = await page.locator('#branchModal.show').count();
          branchFlowOk = restoredCount === msgCountBeforeFork && modalOpen === 0;
        }
      }
    }
  }
  assert(branchFlowOk, 'B01 真实点击创建分支与切换分支全流程无异常且界面同步');

  // ---------- F. 全程错误 ----------
  section('F. 全程错误汇总');
  assert(pageErrors.length === 0, '全流程无 pageerror', pageErrors.slice(0, 2).join(' | '));
  const unexpectedMainConsoleErrors = consoleErrors.filter(item => !mainObserved.expectedConsoleErrors.some(s => item.text.includes(s)));
  assert(unexpectedMainConsoleErrors.length === 0, '全流程无 console.error', unexpectedMainConsoleErrors.slice(0, 2).map(item => item.text).join(' | '));

  // 新回归独立存档、拦截所有合成 API；不改动上面原有流程的 fixture。
  async function settingsRegression(name, run) {
    if (process.env.SMOKE_CASE && !name.includes(process.env.SMOKE_CASE)) return;
    section(name);
    const isolated = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p = await isolated.newPage();
    const observed = observePage(p);
    const errors = observed.pageErrors;
    const requests = [];
    const chatReplies = [];
    p.on('pageerror', e => errors.push(e.message));
    await isolated.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (/\/(models|chat\/completions)$/.test(url.pathname)) {
        requests.push({ url: req.url(), key: req.headers().authorization, body: req.postDataJSON() });
        const content = url.pathname.endsWith('/models')
          ? { data: [{ id: 'smoke-chat-model' }] }
          : { choices: [{ message: { content: await (chatReplies.shift()?.() ?? 'UNEXPECTED_REMOTE_RESULT') } }] };
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(content) });
      } else if (url.origin === new URL(baseURL).origin) await route.continue();
      else {
        observed.expectedRequestFailures.add(req.url());
        await route.abort();
      }
    });
    try {
      await p.goto(baseURL, { waitUntil: 'load' });
      await p.waitForFunction(() => Boolean(document.getElementById('openSettingsBtn')?.onclick) && Boolean(document.getElementById('cfgBaseUrl')));
      await p.evaluate(async () => {
        const { runtime, PRESET_PROVIDER_URLS } = await import('/js/state.js');
        Object.assign(runtime.state.settings, {
          baseUrl: location.origin + '/smoke-a/v1', apiKey: 'smoke-key-a', model: 'smoke-chat-model',
          providerProfiles: { deepseek: { baseUrl: PRESET_PROVIDER_URLS.deepseek, apiKey: 'smoke-key-deepseek', model: '' } }
        });
        document.getElementById('openSettingsBtn').click();
      });
      await run({ p, requests, chatReplies, observed });
      assert(errors.length === 0, `${name} 无 pageerror`, errors.join(' | '));
      const unexpectedConsole = observed.consoleErrors.filter(item => !observed.expectedConsoleErrors.some(s => item.text.includes(s)));
      assert(unexpectedConsole.length === 0, `${name} 无 console.error`, JSON.stringify(unexpectedConsole));
    } finally {
      await isolated.close();
    }
  }
  const editField = (p, id, value, events = ['input', 'change']) => p.evaluate(({ id, value, events }) => {
    const el = document.getElementById(id);
    el.value = value;
    events.forEach(type => el.dispatchEvent(new Event(type, { bubbles: true })));
  }, { id, value, events });
  const reopenSettings = p => p.evaluate(() => document.getElementById('openSettingsBtn').click());
  const polish = async p => {
    await p.evaluate(() => document.getElementById('aiPersonaBtn').click());
    await p.locator('#appDialogBackdrop.show').waitFor();
    await p.locator('#appDialogConfirmBtn').click();
  };
  const polishDone = p => p.waitForFunction(() => !document.getElementById('aiPersonaBtn').disabled);
  const origin = new URL(baseURL).origin;

  await settingsRegression('G0. 看板快捷项配置后发送与原发送守卫', async ({ p, requests, chatReplies }) => {
    await p.locator('#closeSettingsBtn').click();
    await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      runtime.state.settings.debounceSend = false;
      (await import('/js/ui-bridge.js')).ui.renderHeader();
    });
    const chatRequests = () => requests.filter(r => r.url.endsWith('/chat/completions'));
    for (let i = 0; i < QUICK_PROMPTS.length; i++) {
      await p.locator('.tab-btn[data-tab="1"]').click();
      await expandDetails(p, 'boardCreatePanel');
      const chip = p.locator('#boardScroll .board-create #quickBar .chip[data-prompt]').nth(i);
      assert(await chip.isVisible(), `已配置 Key 后第 ${i + 1} 个快捷项仍可见`);
      const before = chatRequests().length;
      chatReplies.push(() => '收到这条快捷请求。');
      const response = p.waitForResponse(r => r.url().endsWith('/smoke-a/v1/chat/completions'));
      await chip.click();
      assert(await p.locator('.tab-btn[data-tab="0"]').evaluate(el => el.classList.contains('active')), '快捷项点击后先回对话页');
      await response;
      await p.waitForFunction(async () => !(await import('/js/state.js')).runtime.isBusy);
      const sent = chatRequests().slice(before);
      assert(sent.length === 1 && sent[0].key === 'Bearer smoke-key-a'
        && JSON.stringify(sent[0].body.messages.filter(m => m.role === 'user').at(-1)?.content).includes(QUICK_PROMPTS[i]),
      '快捷项通过原发送链发送原 prompt 和已配置 Key', JSON.stringify(sent));
    }
    for (const flag of ['storageDegraded', 'libraryMutationBusy', 'isBusy']) {
      const before = await p.evaluate(async () => (await import('/js/state.js')).runtime.state.messages.length);
      const requestCount = chatRequests().length;
      await p.evaluate(async flag => { (await import('/js/state.js')).runtime[flag] = true; }, flag);
      try {
        await p.locator('.tab-btn[data-tab="1"]').click();
        await expandDetails(p, 'boardCreatePanel');
        await p.locator('#quickBar .chip[data-prompt]').first().click();
        await p.waitForTimeout(700);
        assert(chatRequests().length === requestCount
          && await p.evaluate(async () => (await import('/js/state.js')).runtime.state.messages.length) === before,
        `快捷项不绕过 ${flag} 发送守卫`);
      } finally {
        await p.evaluate(async flag => { (await import('/js/state.js')).runtime[flag] = false; }, flag);
      }
    }
    // 复用受控角色 / 群数据，仅通过真实快捷菜单进入群聊，不替换 handleSend。
    const groupId = await p.evaluate(async () => {
      const { runtime, makeCharacterCard } = await import('/js/state.js');
      const second = makeCharacterCard({ name: '快捷项群成员' });
      runtime.state.characters.push(second);
      return (await import('/js/group-chat.js')).createGroupChat('快捷项小群', [runtime.state.activeCharId, second.id]).id;
    });
    await openCompanionMenu(p);
    await p.locator('#charQuickMenu .char-quick-item').filter({ hasText: '快捷项小群' }).click();
    const privateCount = await p.evaluate(async () => (await import('/js/state.js')).runtime.state.messages.length);
    await p.locator('.tab-btn[data-tab="1"]').click();
    await expandDetails(p, 'boardCreatePanel');
    chatReplies.push(() => '群聊收到。', () => '我也收到。');
    await p.locator('#quickBar .chip[data-prompt]').first().click();
    await p.waitForFunction(async ({ groupId, prompt }) => {
      const { runtime } = await import('/js/state.js');
      return runtime.state.groups.find(g => g.id === groupId)?.messages.some(m => m.role === 'user' && m.text === prompt);
    }, { groupId, prompt: QUICK_PROMPTS[0] });
    assert(await p.evaluate(async ({ groupId, privateCount }) => {
      const { runtime } = await import('/js/state.js');
      return runtime.state.activeGroupId === groupId && runtime.state.messages.length === privateCount;
    }, { groupId, privateCount }), '看板快捷项走群聊发送，不落入私聊');
    await p.waitForFunction(async () => !(await import('/js/state.js')).runtime.isBusy);
  });

  await settingsRegression('G. N08 自动模型检测的 Key 端点归属', async ({ p, requests }) => {
    const expectDetection = async (action, endpoint, key, label) => {
      const response = p.waitForResponse(r => r.url() === endpoint + '/models');
      await action();
      await response;
      await p.waitForFunction(() => !document.getElementById('fetchModelsBtn').disabled);
      assert(requests.at(-1)?.url === endpoint + '/models' && requests.at(-1)?.key === `Bearer ${key}`, label, JSON.stringify(requests.at(-1)));
    };
    const expectNoDetection = async (action, label) => {
      const before = requests.length;
      await action();
      // 覆盖 750ms debounce，不能仅在 change 回调返回时断言未发请求。
      await p.waitForTimeout(1000);
      assert(requests.length === before, label, JSON.stringify(requests.slice(before)));
    };
    await expectDetection(() => editField(p, 'cfgBaseUrl', origin + '/smoke-a/v1///'), origin + '/smoke-a/v1', 'smoke-key-a', 'N08 同端点尾斜杠规范化后仍自动检测');
    await expectNoDetection(() => editField(p, 'cfgBaseUrl', origin + '/smoke-b/v1'), 'N08 地址 input/change 不把预填旧 Key 发给新端点');
    await expectNoDetection(() => p.evaluate(() => document.getElementById('cfgApiKey').dispatchEvent(new Event('change', { bubbles: true }))), 'N08 仅 Key change 不授权预填旧 Key');
    await reopenSettings(p);
    await expectNoDetection(async () => {
      await editField(p, 'cfgApiKey', 'smoke-key-a', ['input']);
      await editField(p, 'cfgBaseUrl', origin + '/smoke-b/v1', ['input']);
    }, 'N08 已排队 Key 定时器也不能向后来输入的地址泄露 Key');
    await expectDetection(() => editField(p, 'cfgApiKey', 'smoke-key-b'), origin + '/smoke-b/v1', 'smoke-key-b', 'N08 新端点重填 Key 后可自动检测且归属正确');
    await editField(p, 'cfgBaseUrl', origin + '/smoke-c/v1', ['input']);
    await expectDetection(() => p.evaluate(() => document.getElementById('fetchModelsBtn').click()), origin + '/smoke-c/v1', 'smoke-key-b', 'N08 明确点击检测可使用当前端点和 Key');
    await expectDetection(() => editField(p, 'cfgBaseUrl', origin + '/smoke-c/v1/'), origin + '/smoke-c/v1', 'smoke-key-b', 'N08 明确检测后同端点仍可自动检测');
    await reopenSettings(p);
    await editField(p, 'cfgModel', '');
    await editField(p, 'cfgBaseUrl', origin + '/smoke-untrusted/v1', ['input']);
    await expectDetection(() => p.evaluate(() => document.querySelector('#providerPicker [data-url="https://api.deepseek.com/v1"]').click()), 'https://api.deepseek.com/v1', 'smoke-key-deepseek', 'N08 切换服务商自动检测只使用该槽 Key');
    await expectNoDetection(() => p.evaluate(() => document.querySelector('#providerPicker [data-custom]').click()), 'N08 切回已修改地址的自定义草稿不重置信任基线');
    await expectDetection(() => editField(p, 'cfgApiKey', 'smoke-key-new-custom', ['input']), origin + '/smoke-untrusted/v1', 'smoke-key-new-custom', 'N08 切回后重新填 Key 的 debounce 正常工作');
    await reopenSettings(p);
    await expectDetection(() => editField(p, 'cfgBaseUrl', origin + '/smoke-a/v1/'), origin + '/smoke-a/v1', 'smoke-key-a', 'N08 重新加载设置恢复保存端点与 Key 基线');
  });

  await settingsRegression('H. v2 SOUL.md AI 润色草稿保护', async ({ p, requests, chatReplies }) => {
    const openSoulEditor = async () => {
      await openCompanionHome(p);
      await p.locator('#openSoulMdBtn').click();
      await p.locator('#markdownEditorModal.show').waitFor();
    };
    await p.evaluate(() => document.getElementById('closeSettingsBtn').click());
    await openSoulEditor();
    await p.fill('#markdownEditorInput', '原始 SOUL 草稿');
    chatReplies.push(() => '润色后的 SOUL 内容');
    await p.locator('#polishMarkdownBtn').click();
    await p.waitForFunction(() => document.getElementById('markdownEditorStatus').textContent.includes('润色完成'));
    assert((await p.inputValue('#markdownEditorInput')) === '润色后的 SOUL 内容', '正常润色结果应用到编辑器');
    await p.locator('#undoMarkdownPolishBtn').click();
    assert((await p.inputValue('#markdownEditorInput')) === '原始 SOUL 草稿', '撤销润色恢复原文');

    for (const changed of ['textarea', 'close-editor']) {
      await p.fill('#markdownEditorInput', `受控草稿-${changed}`);
      let release, arrived;
      const held = new Promise(r => { release = r; });
      const sent = new Promise(r => { arrived = r; });
      chatReplies.push(() => { arrived(); return held; });
      await p.locator('#polishMarkdownBtn').click();
      await sent;
      if (changed === 'textarea') {
        await p.fill('#markdownEditorInput', '润色期间手写的新内容');
      } else {
        await p.locator('#closeMarkdownEditorBtn').click();
        await p.locator('#appDialogConfirmBtn').click();
      }
      release('迟到的润色结果');
      await p.waitForTimeout(500);
      if (changed === 'textarea') {
        assert((await p.inputValue('#markdownEditorInput')) === '润色期间手写的新内容', '迟到润色不覆盖手写草稿');
        assert(/已忽略润色结果/.test(await p.textContent('#markdownEditorStatus')), '手写后迟到润色给出忽略提示');
      } else {
        assert(!(await p.locator('#markdownEditorModal.show').count()), '关闭编辑器后迟到润色不重新打开也不写入');
        await openSoulEditor();
        assert(!(await p.inputValue('#markdownEditorInput')).includes('迟到'), '迟到润色内容未写入 SOUL.md');
        await p.locator('#closeMarkdownEditorBtn').click();
      }
    }
    assert(requests.length === 3 && requests.every(r => r.url === origin + '/smoke-a/v1/chat/completions' && r.key === 'Bearer smoke-key-a'), '每次润色均真实发出受控请求且使用当前 Key', JSON.stringify(requests));
  });

  await settingsRegression('H2. v2 新角色生成草稿指纹保护', async ({ p, chatReplies }) => {
    await p.evaluate(() => document.getElementById('closeSettingsBtn').click());
    await openNewCharacter(p);
    const before = await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      return { count: runtime.state.characters.length, active: runtime.state.activeCharId };
    });
    await editField(p, 'gbPersonality', '最初性格草稿');
    let release, arrived;
    const held = new Promise(resolve => { release = resolve; });
    const sent = new Promise(resolve => { arrived = resolve; });
    chatReplies.push(() => { arrived(); return held; });
    await p.locator('#gbGenerateBtn').click();
    await sent;
    await editField(p, 'gbHabits', '生成期间后来写下的习惯');
    release(JSON.stringify({ name: '迟到AI角色', persona: '迟到AI人设', greeting: '迟到开场' }));
    await p.waitForFunction(() => !document.getElementById('gbGenerateBtn').disabled);
    const preserved = await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      return {
        count: runtime.state.characters.length, active: runtime.state.activeCharId,
        personality: document.getElementById('gbPersonality').value,
        habits: document.getElementById('gbHabits').value
      };
    });
    assert(preserved.count === before.count && preserved.active === before.active && preserved.personality === '最初性格草稿' && preserved.habits === '生成期间后来写下的习惯', '新角色迟到结果不建卡、不切角、不清空后发编辑', JSON.stringify(preserved));

    chatReplies.push(() => JSON.stringify({ name: '正常AI角色', persona: '正常AI人设', greeting: '正常开场' }));
    await p.locator('#gbGenerateBtn').click();
    await p.waitForFunction(async count => {
      const { runtime } = await import('/js/state.js');
      return runtime.state.characters.length === count + 1;
    }, before.count);
    const created = await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      return {
        name: runtime.state.characters.at(-1).name,
        habits: document.getElementById('gbHabits').value,
        personality: document.getElementById('gbPersonality').value
      };
    });
    assert(created.name === '正常AI角色' && created.habits === '' && created.personality === '', '未编辑的新角色正常生成且仅在提交后清草稿', JSON.stringify(created));
    assert(!(await p.locator('#characterCreateModal.show').count()) && !(await p.locator('#companionHomeModal.show').count()), '在线生成成功关闭创建弹窗，不打开主页');
  });

  await settingsRegression('I. v2 润色配置边界与上下文重置', async ({ p, requests, chatReplies }) => {
    await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      Object.assign(runtime.state.settings, { baseUrl: '', apiKey: '', model: '', utilityBaseUrl: '', utilityApiKey: '', utilityModel: '' });
      document.getElementById('closeSettingsBtn').click();
    });
    await openCompanionHome(p);
    await p.locator('#openSoulMdBtn').click();
    await p.locator('#markdownEditorModal.show').waitFor();
    const savedText = await p.inputValue('#markdownEditorInput');
    const before = requests.length;
    await p.locator('#polishMarkdownBtn').click();
    await p.waitForFunction(() => document.getElementById('warnToastText').textContent.includes('请先配置主模型或副模型'));
    assert(requests.length === before, '配置缺失时润色不发请求也不改写正文', JSON.stringify(requests.slice(before)));
    assert((await p.inputValue('#markdownEditorInput')) === savedText, '配置缺失不改写正文');

    // 配置恢复后，请求期间记忆上下文重置（如 forget）必须让迟到润色失效
    await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      Object.assign(runtime.state.settings, { baseUrl: location.origin + '/smoke-a/v1', apiKey: 'smoke-key-a', model: 'smoke-chat-model' });
    });
    let release, arrived;
    const held = new Promise(resolve => { release = resolve; });
    const sent = new Promise(resolve => { arrived = resolve; });
    chatReplies.push(() => { arrived(); return held; });
    await p.locator('#polishMarkdownBtn').click();
    await sent;
    await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      runtime.memoryResetEpoch = (runtime.memoryResetEpoch || 0) + 1;
    });
    release('上下文已变化的润色结果');
    await p.waitForFunction(() => document.getElementById('markdownEditorStatus').textContent.includes('已忽略润色结果'));
    assert((await p.inputValue('#markdownEditorInput')) === savedText, '记忆上下文重置后迟到润色不落稿');
    assert(requests.length === before + 1, '上下文重置前润色请求已真实发出', JSON.stringify(requests.slice(before)));
    assert(requests.at(-1)?.url === origin + '/smoke-a/v1/chat/completions' && requests.at(-1)?.key === 'Bearer smoke-key-a' && requests.at(-1)?.body?.model === 'smoke-chat-model', '润色使用保存后的完整配置三元组');
  });

  await settingsRegression('J. v2 伴侣头像上传代次与清除回收', async ({ p }) => {
    const openProfile = async () => {
      await openCompanionHome(p);
    };
    await p.evaluate(() => document.getElementById('closeSettingsBtn').click());
    await openProfile();
    const images = await p.evaluate(() => {
      window.avatarReads = {};
      window.avatarOps = {};
      const read = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (file) {
        if (file.name?.startsWith('held-')) window.avatarReads[file.name] = () => read.call(this, file);
        else return read.call(this, file);
      };
      const input = document.getElementById('charAvatarInput');
      const change = input.onchange;
      input.onchange = e => { const name = e.target.files[0].name; return (window.avatarOps[name] = change(e)); };
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 8;
      const ctx = canvas.getContext('2d');
      return ['#ff0000', '#0000ff'].map(color => {
        ctx.fillStyle = color; ctx.fillRect(0, 0, 8, 8);
        return canvas.toDataURL('image/png').split(',')[1];
      });
    });
    const upload = async (name, color) => {
      await p.setInputFiles('#charAvatarInput', { name, mimeType: 'image/png', buffer: Buffer.from(images[color], 'base64') });
      if (name.startsWith('held-')) await p.waitForFunction(name => Boolean(window.avatarReads[name]), name);
      else await p.evaluate(name => window.avatarOps[name], name);
    };
    const finish = name => p.evaluate(async name => { window.avatarReads[name](); await window.avatarOps[name]; }, name);
    const avatar = () => p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      const { readMediaAsDataUrl } = await import('/js/media-store.js');
      const { dbGetAllEntries, DB_STORES } = await import('/js/db.js');
      const ref = runtime.state.settings.avatarImage;
      const img = new Image(); img.src = await readMediaAsDataUrl(ref); await img.decode();
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0, 1, 1);
      return { ref, pixel: [...ctx.getImageData(0, 0, 1, 1).data], mediaCount: (await dbGetAllEntries(DB_STORES.MEDIA_BLOBS)).length };
    });
    await upload('held-old.png', 0);
    await upload('new-blue.png', 1);
    const blue = await avatar();
    assert(blue.pixel[2] > 240 && blue.pixel[0] < 10, 'J 新上传真实压缩并保存蓝色头像');
    await finish('held-old.png');
    const afterOld = await avatar();
    assert(afterOld.ref === blue.ref && afterOld.mediaCount === blue.mediaCount, 'J 迟到旧上传不覆盖新头像且不遗留新增媒体', JSON.stringify(afterOld));

    // v2 清除头像立即生效（走确认弹层）；在途上传完成后必须回收新媒体
    await p.locator('#companionHomeNav [data-profile-tab="manage"]').click();
    await expandDetails(p, 'profileMaintenanceFold');
    await upload('held-clear.png', 0);
    await p.locator('#avatarClearBadge').click();
    await p.locator('#appDialogBackdrop.show').waitFor();
    await p.locator('#appDialogConfirmBtn').click();
    await p.waitForFunction(async () => {
      const { runtime } = await import('/js/state.js');
      const c = runtime.state.characters.find(x => x.id === runtime.state.activeCharId);
      return !runtime.state.settings.avatarImage && !c.avatarImage;
    });
    await finish('held-clear.png');
    await p.waitForTimeout(350);
    const cleared = await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      const { dbGetAllEntries, DB_STORES } = await import('/js/db.js');
      const c = runtime.state.characters.find(x => x.id === runtime.state.activeCharId);
      return { settingsRef: runtime.state.settings.avatarImage, charRef: c.avatarImage, mediaCount: (await dbGetAllEntries(DB_STORES.MEDIA_BLOBS)).length };
    });
    assert(!cleared.settingsRef && !cleared.charRef && cleared.mediaCount === blue.mediaCount, 'J 清除后迟到上传被回收且头像保持为空', JSON.stringify(cleared));
    await p.evaluate(async () => { const { flushSaveNow } = await import('/js/state.js'); await flushSaveNow({ force: true }); });
    await p.reload({ waitUntil: 'load' });
    await p.waitForFunction(() => Boolean(document.getElementById('charAvatarInput')?.onchange));
    assert(await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      return !runtime.state.settings.avatarImage && !runtime.state.characters.find(c => c.id === runtime.state.activeCharId).avatarImage;
    }), 'J 清除后刷新仍保持无头像');

    // 角色归属：旧上传完成后仍归原角色，不污染当前角色与文件选择
    await p.evaluate(() => {
      window.avatarReads = {};
      window.avatarOps = {};
      const read = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (file) {
        if (file.name?.startsWith('held-')) window.avatarReads[file.name] = () => read.call(this, file);
        else return read.call(this, file);
      };
      const input = document.getElementById('charAvatarInput');
      const change = input.onchange;
      input.onchange = e => { const name = e.target.files[0].name; return (window.avatarOps[name] = change(e)); };
    });
    await openProfile();
    const owner = await p.evaluate(async () => {
      const { runtime, makeCharacterCard } = await import('/js/state.js');
      const card = makeCharacterCard({ name: '上传归属测试角色' });
      runtime.state.characters.push(card);
      return { id: runtime.state.activeCharId };
    });
    await upload('held-owner.png', 0);
    await openCompanionMenu(p);
    await p.locator('#charQuickMenu .char-quick-item', { hasText: '上传归属测试角色' }).click();
    await p.waitForFunction(async id => {
      const { runtime } = await import('/js/state.js');
      return runtime.state.activeCharId !== id;
    }, owner.id);
    await openProfile();
    await upload('held-other.png', 1);
    await finish('held-owner.png');
    assert(await p.evaluate(async ({ id }) => {
      const { runtime } = await import('/js/state.js');
      const ownerRef = runtime.state.characters.find(c => c.id === id).avatarImage;
      return runtime.state.activeCharId !== id && ownerRef.startsWith('media:') && !runtime.state.settings.avatarImage && document.getElementById('charAvatarInput').files[0]?.name === 'held-other.png';
    }, owner), 'J 切角色后旧上传仍归原角色且不污染新角色和文件选择');
    await finish('held-other.png');
    const otherBlue = await avatar();
    assert(otherBlue.pixel[2] > 240 && otherBlue.pixel[0] < 10, 'J 不同角色上传代次相互独立');
    await p.evaluate(async () => { const { flushSaveNow } = await import('/js/state.js'); await flushSaveNow({ force: true }); });
    await p.reload({ waitUntil: 'load' });
    await p.waitForFunction(() => Boolean(document.getElementById('charAvatarInput')?.onchange));
    assert((await avatar()).ref === otherBlue.ref, 'J 最新头像在重新加载后保持');
  });

  await settingsRegression('J2. v2 新建角色头像序号与失效媒体回收', async ({ p }) => {
    await p.evaluate(() => document.getElementById('closeSettingsBtn').click());
    await openNewCharacter(p);
    const images = await p.evaluate(() => {
      window.gbAvatarReads = {};
      window.gbAvatarOps = {};
      const read = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (file) {
        if (file.name?.startsWith('gb-held-')) window.gbAvatarReads[file.name] = () => read.call(this, file);
        else return read.call(this, file);
      };
      const input = document.getElementById('gbAvatarInput');
      const change = input.onchange;
      input.onchange = e => (window.gbAvatarOps[e.target.files[0].name] = change(e));
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 8;
      const ctx = canvas.getContext('2d');
      return ['#ff0000', '#0000ff'].map(color => {
        ctx.fillStyle = color; ctx.fillRect(0, 0, 8, 8);
        return canvas.toDataURL('image/png').split(',')[1];
      });
    });
    const upload = async (name, color) => {
      await p.setInputFiles('#gbAvatarInput', { name, mimeType: 'image/png', buffer: Buffer.from(images[color], 'base64') });
      if (name.startsWith('gb-held-')) await p.waitForFunction(name => Boolean(window.gbAvatarReads[name]), name);
      else await p.evaluate(name => window.gbAvatarOps[name], name);
    };
    const finish = name => p.evaluate(async name => { window.gbAvatarReads[name](); await window.gbAvatarOps[name]; }, name);
    const avatar = () => p.evaluate(async () => {
      const { dbGetAllEntries, DB_STORES } = await import('/js/db.js');
      for (let i = 0; i < 100; i++) {
        const img = document.querySelector('#gbAvatarBtn img');
        if (img?.src && /^(?:data|blob):/.test(img.src)) {
          const decoded = new Image(); decoded.src = img.src; await decoded.decode();
          const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
          const ctx = canvas.getContext('2d'); ctx.drawImage(decoded, 0, 0, 1, 1);
          return {
            pixel: [...ctx.getImageData(0, 0, 1, 1).data],
            mediaCount: (await dbGetAllEntries(DB_STORES.MEDIA_BLOBS)).length,
            shown: document.getElementById('gbAvatarClearBadge').classList.contains('show')
          };
        }
        if (!document.getElementById('gbAvatarClearBadge').classList.contains('show')) {
          return { pixel: null, mediaCount: (await dbGetAllEntries(DB_STORES.MEDIA_BLOBS)).length, shown: false };
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('new avatar preview did not settle');
    });
    await upload('gb-held-old.png', 0);
    await upload('gb-new-blue.png', 1);
    const blue = await avatar();
    assert(blue.shown && blue.pixel[2] > 240 && blue.pixel[0] < 10, '新建角色后选蓝色头像生效', JSON.stringify(blue));
    await finish('gb-held-old.png');
    const afterOld = await avatar();
    assert(afterOld.pixel[2] > 240 && afterOld.pixel[0] < 10 && afterOld.mediaCount === blue.mediaCount, '新建角色旧上传不覆盖且新增媒体已回收', JSON.stringify(afterOld));
    await upload('gb-held-clear.png', 0);
    await p.locator('#gbAvatarClearBadge').click();
    await finish('gb-held-clear.png');
    const afterClear = await avatar();
    assert(!afterClear.shown && afterClear.mediaCount === blue.mediaCount, '清除使新建头像在途上传失效并回收迟到媒体', JSON.stringify(afterClear));
  });

  await settingsRegression('WIDGET. Chrome 组件导航纵深防御与限制实测', async ({ p, observed }) => {
    const navigationRequests = [];
    await p.route('http://roomi-widget-nav.test/**', async route => {
      const url = route.request().url();
      navigationRequests.push(url);
      observed.expectedRequestFailures.add(url);
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>controlled navigation fixture</title>' });
    });
    const widget = {
      id: 'w_navigation_regression', title: '导航回归', height: 180, createdAt: Date.now(),
      html: `<a id="nav-anchor" href="http://roomi-widget-nav.test/anchor?state=controlled">anchor</a>
        <form id="nav-form" action="http://roomi-widget-nav.test/form" method="get"><input name="state" value="controlled" /></form>
        <button id="nav-direct" type="button" onclick="location.href='http://roomi-widget-nav.test/direct?state=controlled'">direct</button>`
    };
    await p.evaluate(async w => {
      const { runtime } = await import('/js/state.js');
      const { ui } = await import('/js/ui-bridge.js');
      document.getElementById('closeSettingsBtn').click();
      runtime.state.widgets = [w];
      runtime.state.widgetStates = { [w.id]: { secret: 'controlled-fixture-only' } };
      ui.renderWidgets?.();
      ui.switchPage?.(1);
    }, widget);
    await p.waitForSelector('#widgetList iframe');
    const iframeEl = await p.$('#widgetList iframe');
    let frame = await iframeEl.contentFrame();
    await frame.waitForSelector('#nav-anchor');
    const csp = await frame.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || '');
    assert(/base-uri 'none'/.test(csp) && /form-action 'none'/.test(csp), 'srcdoc 实际包含 base-uri/form-action 纵深策略', csp);
    const parentFramePolicy = await p.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || '');
    assert(parentFramePolicy.includes("frame-src 'self' data: blob: about:"), '父页面实际启用 frame-src 请求级来源限制', parentFramePolicy);
    // frame-src violations are expected only for this malicious-navigation case and remain fully logged.
    observed.expectedConsoleErrors.push('frame-src', 'Blocked form submission', 'Blocked opening');
    await frame.evaluate(() => {
      document.getElementById('nav-anchor').click();
      document.getElementById('nav-form').requestSubmit();
      window.open('http://roomi-widget-nav.test/open?state=controlled');
    });
    await p.waitForTimeout(450);
    assert(navigationRequests.length === 0, 'Chrome 中 anchor/form/window.open 均无外发请求', JSON.stringify(navigationRequests));

    await frame.evaluate(() => { window.location.href = 'http://roomi-widget-nav.test/direct?state=controlled'; });
    await p.waitForTimeout(1200);
    frame = await iframeEl.contentFrame();
    assert(p.url() === baseURL, '组件自导航不能把宿主顶层页面带走');
    const directSent = navigationRequests.some(url => url.includes('/direct'));
    assert(!directSent, '父页面 frame-src 在请求前阻止直接 location.href 外发', JSON.stringify(navigationRequests));
    assert(observed.consoleErrors.some(item => item.text.includes('frame-src')), '已记录 frame-src 对抗拦截证据');
    console.log(`  · 直接导航受控结果：外部请求 ${navigationRequests.length}，iframe URL ${frame.url()}`);
  });

  for (const mode of ['json-rollback', 'zip-rollback', 'zip-success']) {
    await settingsRegression(`K. N02 媒体归属 ${mode}`, async ({ p }) => {
      const seed = await p.evaluate(async () => {
        const { runtime, cancelPendingSavesAndWait } = await import('/js/state.js');
        const { StorageAdapter, STORE_KEY } = await import('/js/storage.js');
        const { saveMediaFromBytes } = await import('/js/media-store.js');
        await cancelPendingSavesAndWait();
        await StorageAdapter.set(STORE_KEY, runtime.state);
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 8;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'blue'; ctx.fillRect(0, 0, 8, 8);
        const blue = canvas.toDataURL('image/png');
        const oldBytes = new Uint8Array(await (await fetch(blue)).arrayBuffer());
        ctx.fillStyle = 'red'; ctx.fillRect(0, 0, 8, 8);
        const red = canvas.toDataURL('image/png');
        await saveMediaFromBytes(oldBytes, 'png', 'image/png', 'dormant.png', { strict: true });
        return { blue, red, oldAvatar: runtime.state.characters[0].avatarImage || '' };
      });
      await p.setInputFiles('#imgFileInput', { name: 'pending.png', mimeType: 'image/png', buffer: Buffer.from(seed.blue.split(',')[1], 'base64') });
      await p.waitForFunction(() => document.getElementById('imgPreviewBar').classList.contains('show'));
      const prepared = await p.evaluate(async ({ mode, red }) => {
        const { runtime, cancelPendingSavesAndWait } = await import('/js/state.js');
        const { dbGetAllKeys, DB_STORES } = await import('/js/db.js');
        const { readMediaAsBytesStrict, collectReferencedMediaIds } = await import('/js/media-store.js');
        await cancelPendingSavesAndWait();
        const ids = await dbGetAllKeys(DB_STORES.MEDIA_BLOBS);
        const pendingId = ids.find(id => id !== 'dormant.png');
        const bytes = {};
        for (const id of ids) bytes[id] = [...(await readMediaAsBytesStrict('media:' + id)).bytes];
        const incoming = JSON.parse(JSON.stringify(runtime.state));
        incoming.settings.avatarImage = incoming.characters[0].avatarImage = 'media:dormant.png';
        incoming.settings.wallpaper = incoming.characters[0].wallpaper = 'media:' + pendingId;
        incoming.settings.refImage = incoming.characters[0].refImage = mode.startsWith('zip') ? 'media:new.png' : red;
        const newBytes = new Uint8Array(await (await fetch(red)).arrayBuffer());
        const referenced = [...collectReferencedMediaIds(runtime.state)];
        let payload;
        if (mode.startsWith('zip')) {
          payload = [...window.fflate.zipSync({ 'data.json': new TextEncoder().encode(JSON.stringify(incoming)), 'media/dormant.png': newBytes, 'media/new.png': newBytes })];
        } else {
          const wav = new Uint8Array(46);
          const view = new DataView(wav.buffer);
          for (const [offset, text] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']]) wav.set(new TextEncoder().encode(text), offset);
          view.setUint32(4, 38, true); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
          view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); view.setUint32(40, 2, true);
          const voiceUrl = 'data:audio/wav;base64,' + btoa(String.fromCharCode(...wav));
          incoming.characters[0].branches = ['main', 'fork-a', 'fork-b'].map(id => ({ id, name: id, messages: [{ id: 'voice-' + id, role: 'assistant', text: id, voiceUrl }] }));
          incoming.characters[0].activeBranchId = 'main';
          incoming.messages = incoming.characters[0].messages = incoming.characters[0].branches[0].messages;
          payload = [...new TextEncoder().encode(JSON.stringify(incoming))];
        }
        return { payload, ids, pendingId, bytes, newBytes: [...newBytes], referenced };
      }, { mode, red: seed.red });
      assert(prepared.ids.length === 2 && Boolean(prepared.pendingId) && prepared.ids.every(id => !prepared.referenced.includes(id)), `N02 ${mode} 前置：既有与待发媒体均不在旧库引用图`);
      const isZip = mode.startsWith('zip');
      const fail = mode.endsWith('rollback');
      await p.setInputFiles('#importFileInput', { name: isZip ? 'media.zip' : 'media.json', mimeType: isZip ? 'application/zip' : 'application/json', buffer: Buffer.from(prepared.payload) });
      await p.locator('#appDialogBackdrop.show').waitFor();
      await p.evaluate(fail => {
        window.importMetaFailures = fail ? 2 : 0;
        window.importCreated = []; window.importDeleted = [];
        const put = IDBObjectStore.prototype.put;
        const del = IDBObjectStore.prototype.delete;
        IDBObjectStore.prototype.put = function (...args) {
          if (this.name === 'media_blobs') window.importCreated.push(args[1]);
          if (this.name === 'meta' && window.importMetaFailures > 0) {
            window.importMetaFailures--;
            throw new DOMException('Synthetic import commit failure', 'QuotaExceededError');
          }
          return put.apply(this, args);
        };
        IDBObjectStore.prototype.delete = function (...args) {
          if (this.name === 'media_blobs') window.importDeleted.push(args[0]);
          return del.apply(this, args);
        };
      }, fail);
      await p.click('#appDialogConfirmBtn');
      await p.waitForFunction(fail => {
        const text = document.getElementById('warnToastText').textContent;
        return fail ? text.includes('已自动回滚原数据') : text.startsWith('✓ 已恢复');
      }, fail);
      const after = await p.evaluate(async () => {
        const { runtime } = await import('/js/state.js');
        const { dbGetAllKeys, DB_STORES } = await import('/js/db.js');
        const { readMediaAsBytesStrict } = await import('/js/media-store.js');
        const ids = await dbGetAllKeys(DB_STORES.MEDIA_BLOBS);
        const bytes = {};
        for (const id of ids) bytes[id] = [...(await readMediaAsBytesStrict('media:' + id)).bytes];
        return { ids, bytes, avatar: runtime.state.characters[0].avatarImage || '', failures: window.importMetaFailures, created: window.importCreated, deleted: window.importDeleted, pendingVisible: document.getElementById('imgPreviewBar').classList.contains('show') };
      });
      if (fail) {
        assert(JSON.stringify(after.bytes) === JSON.stringify(prepared.bytes), `N02 ${mode} 回滚逐字节保留既有图片与真实待发附件`);
        const created = [...new Set(after.created.filter(id => !prepared.ids.includes(id)))];
        assert(created.length > 0 && created.every(id => after.deleted.includes(id)) && after.deleted.every(id => !prepared.ids.includes(id)) && after.ids.length === prepared.ids.length, `N02 ${mode} 只清理本次新增媒体，不按新增引用误删`, JSON.stringify({ created, deleted: after.deleted }));
        assert(after.failures === 0 && after.avatar === seed.oldAvatar && after.pendingVisible, `N02 ${mode} 两次提交失败后恢复旧状态且待发预览仍有效`);
        if (!isZip) assert(created.filter(id => id.endsWith('.wav')).length === 3, 'N02 三条分支的内联语音均真实提取并回滚清理');
      } else {
        assert(JSON.stringify(after.bytes['dormant.png']) === JSON.stringify(prepared.newBytes) && JSON.stringify(after.bytes['new.png']) === JSON.stringify(prepared.newBytes), 'N02 ZIP 正常提交同名新字节与新建媒体');
        assert(JSON.stringify(after.bytes[prepared.pendingId]) === JSON.stringify(prepared.bytes[prepared.pendingId]) && after.deleted.length === 0 && after.avatar === 'media:dormant.png', 'N02 ZIP 正常提交不误清理既有媒体');
      }
    });
  }

  await settingsRegression('L. v1.6.8 零引用媒体在正常删图重启后回收', async ({ p, chatReplies }) => {
    const png = await p.evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 16;
      const ctx = canvas.getContext('2d'); ctx.fillStyle = '#247db8'; ctx.fillRect(0, 0, 16, 16);
      document.getElementById('closeSettingsBtn').click();
      return canvas.toDataURL('image/png').split(',')[1];
    });
    await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      Object.assign(runtime.state.settings, { stream: false, autoGreetOnOpen: false, autoReact: false });
    });
    chatReplies.push(() => '受控回复已完成');
    await p.setInputFiles('#imgFileInput', { name: 'last-photo.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await p.waitForFunction(() => document.getElementById('imgPreviewBar').classList.contains('show'));
    await p.fill('#chatInput', '保存最后一张合成照片');
    await p.click('#sendBtn');
    await waitForAsync(p, async () => {
      const { runtime } = await import('/js/state.js');
      return !runtime.isBusy && !runtime.isDeliveringBubbles && runtime.state.messages.some(m => m.image) && runtime.state.messages.some(m => m.role === 'assistant' && m.text === '受控回复已完成');
    });
    const before = await p.evaluate(async () => {
      const { runtime, flushSaveNow } = await import('/js/state.js');
      const { readMediaAsBytesStrict, collectReferencedMediaIds } = await import('/js/media-store.js');
      const committed = await flushSaveNow({ force: true, all: true });
      const msg = runtime.state.messages.find(m => m.image);
      const file = await readMediaAsBytesStrict(msg.image);
      return { committed, id: msg.id, ref: msg.image, bytes: [...file.bytes], refs: [...collectReferencedMediaIds(runtime.state)] };
    });
    assert(before.committed && before.bytes.length > 0 && before.refs.length > 0, 'GC 前置：真实上传图片已发送并确认落盘', JSON.stringify({ committed: before.committed, bytesLen: before.bytes.length, refs: before.refs }));
    await p.locator(`[data-msg-id="${before.id}"] img.bubble-img`).click();
    await p.locator('#lightboxDeleteBtn').click();
    await p.locator('#appDialogBackdrop.show').waitFor();
    await p.locator('#appDialogConfirmBtn').click();
    await waitForAsync(p, async id => {
      const { runtime } = await import('/js/state.js');
      const { dbGet, DB_STORES } = await import('/js/db.js');
      const rows = await dbGet(DB_STORES.MESSAGES, runtime.state.activeCharId);
      return !runtime.state.messages.some(m => m.id === id) && rows && !rows.some(m => m.id === id);
    }, before.id);
    await p.reload({ waitUntil: 'load' });
    await p.waitForFunction(() => !document.getElementById('bootCover'));
    await waitForAsync(p, async ref => {
      const { readMediaAsBytesStrict } = await import('/js/media-store.js');
      return (await readMediaAsBytesStrict(ref)) === null;
    }, before.ref, 13000);
    const after = await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      const { collectReferencedMediaIds } = await import('/js/media-store.js');
      return { refs: [...collectReferencedMediaIds(runtime.state)], chars: runtime.state.characters.length, degraded: runtime.storageDegraded };
    });
    assert(after.chars > 0 && !after.degraded && after.refs.length === 0, 'GC 正常用户删最后照片并重启后，启动回收真实删除零引用孤儿');
  });

  await settingsRegression('M. v1.6.8 删角色保存失败绝不回收旧库媒体', async ({ p }) => {
    await p.evaluate(async () => {
      const { runtime, defaultState, makeCharacterCard, loadCharacterIntoRuntime, flushSaveNow } = await import('/js/state.js');
      const { saveMediaFromBytes } = await import('/js/media-store.js');
      const { ui } = await import('/js/ui-bridge.js');
      const st = defaultState();
      Object.assign(st.settings, { autoGreetOnOpen: false, autoReact: false });
      const keep = makeCharacterCard({ id: 'c_gc_keep', name: '保留角色' });
      const remove = makeCharacterCard({ id: 'c_gc_remove', name: '待删角色', avatarImage: 'media:gc-preserved.png' });
      st.characters = [keep, remove]; runtime.state = st;
      loadCharacterIntoRuntime(remove);
      await saveMediaFromBytes(new Uint8Array([1, 2, 3]), 'png', 'image/png', 'gc-preserved.png', { strict: true });
      if (!await flushSaveNow({ force: true, all: true })) throw new Error('测试前置保存失败');
      ui.renderHeader(); ui.renderChat();
      const put = IDBObjectStore.prototype.put; window.gcMetaFailures = 2;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'meta' && window.gcMetaFailures > 0) {
          window.gcMetaFailures--;
          throw new DOMException('Controlled GC save failure', 'QuotaExceededError');
        }
        return put.apply(this, args);
      };
    });
    // 删除角色入口在主页「动态与管理」的维护折叠区。
    await p.locator('#closeSettingsBtn').click();
    await p.locator('#settingsModal.show').waitFor({ state: 'hidden' });
    await openCompanionHome(p);
    await p.locator('#companionHomeNav [data-profile-tab="manage"]').click();
    await expandDetails(p, 'profileMaintenanceFold');
    await p.locator('#deleteCharBtn').click();
    await p.locator('#appDialogBackdrop.show').waitFor();
    await p.locator('#appDialogConfirmBtn').click();
    await p.waitForFunction(() => window.gcMetaFailures === 0);
    const failed = await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      const { dbGet, dbGetAllEntries, DB_STORES } = await import('/js/db.js');
      return {
        runtimeIds: runtime.state.characters.map(c => c.id),
        persistedIds: (await dbGetAllEntries(DB_STORES.CHARACTERS)).map(row => row.key),
        mediaExists: Boolean(await dbGet(DB_STORES.MEDIA_BLOBS, 'gc-preserved.png')),
        warning: document.getElementById('warnToastText').textContent
      };
    });
    assert(JSON.stringify(failed.runtimeIds) === JSON.stringify(['c_gc_keep']) && failed.persistedIds.includes('c_gc_remove') && failed.mediaExists && /写入失败/.test(failed.warning), 'GC 删角色两次落盘失败时，旧角色仍在磁盘且媒体不被误删', JSON.stringify(failed));
    await p.reload({ waitUntil: 'load' });
    await p.waitForFunction(() => !document.getElementById('bootCover'));
    const restored = await p.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      const { readMediaAsBytesStrict } = await import('/js/media-store.js');
      const file = await readMediaAsBytesStrict('media:gc-preserved.png');
      return { ids: runtime.state.characters.map(c => c.id), bytes: file ? [...file.bytes] : null };
    });
    assert(restored.ids.includes('c_gc_remove') && JSON.stringify(restored.bytes) === JSON.stringify([1, 2, 3]), 'GC 保存失败后刷新可恢复旧角色及原媒体字节');
  });
  await page.waitForTimeout(350);
  const allObserved = [...new Set(observedPages)];
  const allPageErrors = allObserved.flatMap(o => o.pageErrors);
  const allConsoleErrors = allObserved.flatMap(o => o.consoleErrors
    .filter(item => !o.expectedConsoleErrors.some(s => item.text.includes(s))));
  const unexpectedRequestFailures = allObserved.flatMap(o => o.requestFailures
    .filter(f => !o.expectedRequestFailures.has(f.url)));
  console.log('浏览器请求失败记录：', JSON.stringify(allObserved.flatMap(o => o.requestFailures)));
  assert(allPageErrors.length === 0, '所有独立 context 无遗漏 pageerror', allPageErrors.join(' | '));
  assert(allConsoleErrors.length === 0, '所有独立 context 无过滤 console.error', JSON.stringify(allConsoleErrors));
  assert(unexpectedRequestFailures.length === 0, '除明确路由中止外无 requestfailed', JSON.stringify(unexpectedRequestFailures));
} catch (err) {
  failed++;
  failures.push('脚本异常');
  console.error('\n✗ 脚本运行异常：', err?.message || err);
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  server.close();
}

console.log(`\n========== browser-smoke 结果：${passed} 通过 / ${failed} 失败 ==========`);
if (failed) {
  console.error('失败项：');
  failures.forEach(f => console.error('  - ' + f));
  process.exit(1);
}
