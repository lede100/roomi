#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../node_modules/playwright-core/index.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VALID_MP3 = readFileSync(join(ROOT, 'scripts/fixtures/valid-tone.mp3'));
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2'
};
const requests = [];
const gates = new Map();
const results = [];

function jsonResponse(path) {
  if (path.endsWith('/chat/completions')) {
    return { choices: [{ message: { content: 'fixture-ok' } }] };
  }
  if (path.includes('/choices/')) return { data: [] };
  return { data: [{ id: 'fixture-image-model' }] };
}

function holdNext(path, payload = null, contentType = 'application/json') {
  assert(!gates.has(path), `gate already exists: ${path}`);
  let arrivedResolve;
  let releaseResolve;
  const gate = {
    payload,
    contentType,
    arrived: new Promise(resolve => { arrivedResolve = resolve; }),
    release: new Promise(resolve => { releaseResolve = resolve; })
  };
  gate.arrive = arrivedResolve;
  gate.open = releaseResolve;
  gates.set(path, gate);
  return gate;
}

function releaseAllGates() {
  for (const gate of gates.values()) gate.open();
  gates.clear();
}

async function withTimeout(promise, label, ms = 12000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const server = createServer(async (req, res) => {
  const origin = `http://${req.headers.host || '127.0.0.1'}`;
  const url = new URL(req.url || '/', origin);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bodyText = Buffer.concat(chunks).toString('utf8');
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204).end();
    return;
  }
  if (url.pathname.includes('/v1/')) {
    requests.push({
      method: req.method,
      path: url.pathname,
      host: url.host,
      authorization: req.headers.authorization || '',
      body: bodyText
    });
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    const gate = gates.get(url.pathname);
    let payload = null;
    let contentType = 'application/json';
    if (gate) {
      gates.delete(url.pathname);
      gate.arrive();
      await gate.release;
      payload = gate.payload;
      contentType = gate.contentType;
    }
    if (url.pathname.endsWith('/audio/speech')) {
      payload ||= VALID_MP3;
      contentType = 'audio/mpeg';
    } else if (url.pathname.includes('/choices/') && url.pathname.endsWith('/chat/completions')) {
      const model = JSON.parse(bodyText || '{}').model;
      payload = model === 'empty-array' ? { choices: [] }
        : model === 'empty-object' ? { choices: [{}] }
          : model === 'reasoning-only' ? { choices: [{ message: { content: '', reasoning_content: 'thinking' }, finish_reason: 'length' }] }
            : { choices: [{ message: { content: 'valid正文' } }] };
    }
    payload ??= jsonResponse(url.pathname);
    const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': bytes.length });
    res.end(bytes);
    return;
  }
  try {
    const pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const rel = normalize(pathname).replace(/^([/\\])+/, '').replace(/^(\.\.[/\\])+/, '');
    const filePath = join(ROOT, rel);
    if (!filePath.startsWith(ROOT)) {
      res.writeHead(403).end();
      return;
    }
    const bytes = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' });
    res.end(bytes);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseURL = `http://127.0.0.1:${port}/index.html`;
const localA = path => `http://127.0.0.1:${port}${path}`;
const localB = path => `http://localhost:${port}${path}`;

const browser = await chromium.launch({ executablePath: existsSync(CHROME) ? CHROME : undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

function capacitorFixture() {
  const listeners = new Map();
  window.__cap = { exits: 0, notificationCancels: 0, notificationSchedules: 0, clockOffset: 0 };
  window.Capacitor = {
    isNativePlatform: () => true,
    Plugins: {
      App: {
        addListener(event, callback) {
          if (!listeners.has(event)) listeners.set(event, []);
          listeners.get(event).push(callback);
          return { remove: () => {} };
        },
        exitApp: () => { window.__cap.exits++; }
      },
      LocalNotifications: {
        cancel: async () => { window.__cap.notificationCancels++; },
        checkPermissions: async () => ({ display: 'granted' }),
        requestPermissions: async () => ({ display: 'granted' }),
        schedule: async () => { window.__cap.notificationSchedules++; }
      }
    }
  };
  window.__fireCap = async (event, detail) => {
    for (const callback of listeners.get(event) || []) await callback(detail);
  };
  const now = Date.now.bind(Date);
  Date.now = () => now() + window.__cap.clockOffset;
  window.__advanceClock = ms => { window.__cap.clockOffset += ms; };
}

function keyboardViewportFixture() {
  const viewport = new EventTarget();
  let height = window.innerHeight;
  Object.defineProperties(viewport, {
    height: { get: () => height }, width: { get: () => window.innerWidth },
    offsetTop: { value: 0 }, offsetLeft: { value: 0 }, scale: { value: 1 }
  });
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  window.__setKeyboardHeight = value => { height = value; viewport.dispatchEvent(new Event('resize')); };
}

function audioFixture() {
  window.__audioPlays = 0;
  window.__audioUrlsCreated = [];
  window.__audioUrlsRevoked = [];
  Audio.prototype.play = function () {
    window.__audioPlays++;
    return Promise.resolve();
  };
  const create = URL.createObjectURL.bind(URL);
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = blob => {
    const url = create(blob);
    if (blob?.type === 'audio/mpeg') window.__audioUrlsCreated.push(url);
    return url;
  };
  URL.revokeObjectURL = url => {
    if (window.__audioUrlsCreated.includes(url)) window.__audioUrlsRevoked.push(url);
    return revoke(url);
  };
}

async function waitForAsync(page, fn, arg = null, options = {}) {
  const deadline = Date.now() + (options.timeout || 15000);
  while (Date.now() < deadline) {
    if (await page.evaluate(fn, arg)) return;
    await page.waitForTimeout(50);
  }
  throw new Error('异步页面状态未在时限内达到预期');
}

async function runCase(name, options, run) {
  if (process.env.SETTINGS_CASE && !name.includes(process.env.SETTINGS_CASE)) return;
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
  const page = await context.newPage();
  const errors = { pageerror: [], consoleError: [], requestfailed: [] };
  page.on('pageerror', error => errors.pageerror.push(String(error?.stack || error)));
  page.on('console', message => {
    if (message.type() === 'error') errors.consoleError.push(JSON.stringify({ text: message.text(), location: message.location() }));
  });
  page.on('requestfailed', request => errors.requestfailed.push(JSON.stringify({ url: request.url(), failure: request.failure() })));
  for (const fixture of options.fixtures || []) await page.addInitScript(fixture);
  const startedRequests = requests.length;
  try {
    await page.goto(baseURL, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => typeof document.getElementById('openSettingsBtn')?.onclick === 'function', null, { timeout: 15000 });
    await run(page);
    assert.deepEqual(errors.pageerror, [], `${name}: pageerror`);
    assert.deepEqual(errors.consoleError, [], `${name}: console.error`);
    assert.deepEqual(errors.requestfailed, [], `${name}: requestfailed`);
    results.push({ name, status: 'PASS', scope: options.scope, requests: requests.slice(startedRequests) });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, status: 'FAIL', scope: options.scope, error: String(error?.stack || error), errors });
    console.error(`FAIL ${name}\n${error?.stack || error}`);
    console.error(`CAPTURED_ERRORS ${JSON.stringify(errors)}`);
    console.error(`DOM_STATE ${JSON.stringify(await page.evaluate(() => ({
      readyState: document.readyState,
      active: document.activeElement?.outerHTML?.slice(0, 300),
      openSettingsHandler: typeof document.getElementById('openSettingsBtn')?.onclick,
      overlay: {
        className: document.getElementById('privacyLockOverlay')?.className,
        inert: document.getElementById('privacyLockOverlay')?.inert
      },
      settings: {
        className: document.getElementById('settingsModal')?.className,
        effectiveInert: Boolean(document.getElementById('settingsModal')?.closest('[inert]'))
      }
    })).catch(evalError => String(evalError)))}`);
  } finally {
    releaseAllGates();
    await context.close();
  }
}

async function openSettings(page, tab = 'model', modelTab = 'chat') {
  await page.locator('#openSettingsBtn').click();
  await page.locator('#settingsModal.show').waitFor();
  await page.locator(`#setTabBar [data-set-tab="${tab}"]`).click();
  if (tab === 'model') await page.locator(`#modelSubTabBar [data-model-tab="${modelTab}"]`).click();
}

async function openCompanionHome(page) {
  if (await page.locator('#companionHomeModal.show').count()) return;
  // 等待越过头像 340ms 双击拍一拍窗口，再走真实单击入口。
  await page.waitForTimeout(360);
  await page.locator('#avatarText').click();
  await page.locator('#companionHomeModal.show').waitFor();
}

async function expandDetails(page, id) {
  if (!(await page.locator(`#${id}`).evaluate(el => el.open))) await page.locator(`#${id} > summary`).click();
}

async function openCompanionMenu(page) {
  if (await page.locator('#companionHomeModal.show').count()) {
    await page.locator('#closeCompanionHomeBtn').click();
    await page.waitForFunction(() => !document.getElementById('companionHomeModal').classList.contains('show')
      || document.getElementById('appDialogBackdrop').classList.contains('show'));
    if (await page.locator('#appDialogBackdrop.show').count()) await page.locator('#appDialogConfirmBtn').click();
    await page.locator('#companionHomeModal.show').waitFor({ state: 'hidden' });
  }
  if (!(await page.locator('#charQuickMenu.show').count())) await page.locator('#companionSwitcherBtn').click();
  await page.locator('#charQuickMenu.show').waitFor();
}

async function openNewCharacter(page) {
  await openCompanionMenu(page);
  await page.locator('#charQuickMenu #newCharacterBtn').click();
  await page.locator('#characterCreateModal.show').waitFor();
  assert.equal(await page.locator('#charQuickMenu.show').count(), 0, '菜单新建后收起快捷菜单');
}

async function configureChat(page, base, key, model) {
  if (!(await page.locator('#cfgBaseUrl').isVisible())) await page.locator('#providerPicker [data-custom]').click();
  await page.locator('#cfgBaseUrl').fill(base);
  await page.locator('#cfgApiKey').fill(key);
  await page.waitForTimeout(900);
  await page.locator('#cfgModel').fill(model);
}

async function clickPin(page, pin) {
  for (const digit of pin) await page.locator(`#pinPad [data-digit="${digit}"]`).click();
}

async function keyboardToDigit(page, digit) {
  for (let i = 0; i < 16; i++) {
    const current = await page.evaluate(() => document.activeElement?.dataset?.digit || '');
    if (current === digit) {
      await page.keyboard.press('Enter');
      return;
    }
    await page.keyboard.press('Tab');
  }
  throw new Error(`keyboard could not reach digit ${digit}`);
}

async function keyboardUnlock(page, pin) {
  await page.waitForTimeout(260);
  for (const digit of pin) await keyboardToDigit(page, digit);
  await page.waitForFunction(() => !document.getElementById('privacyLockOverlay').classList.contains('show'));
}

async function waitTestDone(page) {
  await page.waitForFunction(() => !document.getElementById('testConnBtn').disabled && !/正在测试/.test(document.getElementById('modelStatus').textContent));
}

async function waitImgDone(page) {
  await page.waitForFunction(() => !document.getElementById('fetchImgModelsBtn').disabled && !/正在查询/.test(document.getElementById('imgModelStatus').textContent));
}

await runCase('v2.0.3 provider defaults, initial tab and focusKey priority', {
  scope: '真实设置入口与 focusKey 接口；受控配置覆盖空 URL、未知 URL、预设和历史槽，不发送模型请求'
}, async page => {
  const cases = [
    { baseUrl: '', apiKey: '', model: '', tab: 'model', custom: true, focus: 'cfgBaseUrl' },
    { baseUrl: '   ', apiKey: 'fixture-key', model: '', tab: 'model', custom: true, focus: 'cfgBaseUrl' },
    { baseUrl: localA('/custom/v1'), apiKey: '', model: 'fixture-model', tab: 'model', custom: true, focus: 'cfgApiKey' },
    { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'fixture-key', model: '  ', tab: 'model', custom: false, focus: 'cfgApiKey' },
    { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKey: 'fixture-key', model: 'fixture-model', tab: 'data', custom: false, focus: 'cfgApiKey' },
    { baseUrl: localA('/custom/v1'), apiKey: 'fixture-key', model: 'fixture-model', tab: 'data', custom: true, focus: 'cfgApiKey' }
  ];
  for (const config of cases) {
    await page.evaluate(({ baseUrl, apiKey, model }) => import('/js/state.js').then(({ runtime }) => {
      Object.assign(runtime.state.settings, { baseUrl, apiKey, model, providerProfiles: {
        openai: { baseUrl: 'https://api.openai.com/v1', apiKey: '', model: 'legacy-model' },
        custom: { baseUrl, apiKey, model }
      } });
    }), config);
    await page.locator('#openSettingsBtn').click();
    await page.locator('#settingsModal.show').waitFor();
    assert.equal(await page.locator('#setTabBar [data-set-tab].active').getAttribute('data-set-tab'), config.tab,
      '只有 Key/model 都非空才默认进入 data');
    await page.locator('#closeSettingsBtn').click();
    await page.evaluate(async () => (await import('/js/ui-bridge.js')).ui.openSettingsTo('model', true));
    await page.waitForFunction(id => document.activeElement?.id === id, config.focus);
    assert.equal(await page.locator('#customUrlField').isVisible(), config.custom);
    assert.equal(await page.locator('#providerPicker [data-custom].active').count(), config.custom ? 1 : 0);
    assert.equal(await page.locator('#providerPicker .preset-btn.active').count(), 1);
    const order = await page.locator('#providerPicker .preset-btn').evaluateAll(buttons => buttons.map(b => b.textContent.trim()));
    assert.deepEqual(order.slice(0, 3), ['自定义 / 中转', 'DeepSeek', '智谱 GLM']);
    assert.ok(order.indexOf('OpenAI (旧)') >= 3, '历史渠道不能插到自定义入口前');
    if (!config.custom) {
      assert.equal(await page.locator('#providerPicker .preset-btn.active').getAttribute('data-url'), config.baseUrl);
      if (config.model.trim()) {
        await page.locator('#providerPicker [data-custom]').click();
        assert.equal(await page.locator('#cfgBaseUrl').inputValue(), config.baseUrl);
        assert.equal(await page.locator('#providerPicker [data-custom].active').count(), 1);
        assert.equal(await page.locator('#customUrlField').isVisible(), true, '强制选自定义时，即使 URL 匹配预设也展开');
      }
    }
    await page.locator('#closeSettingsBtn').click();
  }
});

await runCase('settings keyboard viewport stays anchored and scrolls only the form', {
  fixtures: [keyboardViewportFixture],
  scope: '真实设置交互，受控 visualViewport 缩小及布局视口 resize；模拟键盘几何，不代表真实 Android 输入法验证'
}, async page => {
  await openSettings(page);
  await page.locator('#settingsModal .modal-sheet').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const geometry = () => page.evaluate(() => {
    const rect = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; };
    const active = document.activeElement;
    const input = /^(INPUT|TEXTAREA|SELECT)$/.test(active?.tagName || '') ? active.getBoundingClientRect() : null;
    const body = document.querySelector('#settingsModal .settings-scroll-body');
    return { sheet: rect('#settingsModal .modal-sheet'), header: rect('.header'),
      body: rect('#settingsModal .settings-scroll-body'), footer: rect('#saveSettingsRow'),
      scroll: { top: body.scrollTop, height: body.scrollHeight, client: body.clientHeight },
      input: input && { top: input.top, bottom: input.bottom }, active: active?.id || '',
      outerScroll: [window.scrollY, document.getElementById('appShell').scrollTop, document.getElementById('settingsModal').scrollTop] };
  });
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const initial = await geometry();

  const waitScrollIdle = () => page.evaluate(() => new Promise(resolve => {
    const body = document.querySelector('#settingsModal .settings-scroll-body');
    const started = performance.now();
    let stable = 0, last = body.scrollTop;
    setTimeout(function tick() {
      if (Math.abs(body.scrollTop - last) < 0.5) stable++; else stable = 0;
      last = body.scrollTop;
      if (stable >= 5 || performance.now() - started > 1500) resolve();
      else requestAnimationFrame(tick);
    }, 320);
  }));
  const focusField = async (selector, height) => {
    if (height) await page.evaluate(value => window.__setKeyboardHeight(value), height);
    await page.locator(selector).click();
    await waitScrollIdle();
    await settle();
  };
  const check = async (height, pinned = true) => {
    const current = await geometry();
    assert(current.sheet.top >= -1, `设置顶部不得被顶出屏幕：${JSON.stringify(current)}`);
    if (pinned) assert(Math.abs(current.sheet.top - initial.sheet.top) <= 2, `键盘开合保持设置顶部位置：${JSON.stringify(current)}`);
    assert(Math.abs(current.header.top - initial.header.top) <= 2, '背景顶栏不随表单上移');
    assert(current.sheet.bottom <= height + 1 && current.footer.bottom <= height + 1, '弹层与保存按钮不被键盘遮住');
    assert(current.body.height >= 60, '标题和保存区之间保留可滚动表单');
    if (current.input) assert(current.input.top >= current.body.top - 1 && current.input.bottom <= current.body.bottom + 1, `当前输入框应在内部可视区：${JSON.stringify(current)}`);
    assert.deepEqual(current.outerScroll, [0, 0, 0], '只允许表单内部滚动');
    assert.equal(await page.locator('#cfgModel').inputValue(), 'keyboard-draft', '视口变化不清空草稿');
  };

  await page.locator('#cfgModel').fill('keyboard-draft');
  for (const height of [500, 460, 520]) {
    await focusField('#cfgBaseUrl', height);
    await check(height);
  }
  await focusField('#cfgApiKey', 460);
  await check(460);

  await page.evaluate(() => window.__setKeyboardHeight(844));
  await page.waitForTimeout(80);
  await settle();
  const restored = await geometry();
  assert(Math.abs(restored.sheet.height - initial.sheet.height) <= 2, '收起键盘恢复原弹层高度');
  assert(Math.abs(restored.sheet.top - initial.sheet.top) <= 2, '收起键盘恢复原顶部位置');

  // 布局视口本身缩小（例如 adjustResize 生效）同样保持顶部并只压缩面板。
  await page.setViewportSize({ width: 390, height: 500 });
  await page.waitForTimeout(80);
  await focusField('#cfgApiKey');
  await check(500);

  await page.evaluate(() => window.__setKeyboardHeight(320));
  await page.waitForTimeout(80);
  await settle();
  const tiny = await geometry();
  assert(tiny.sheet.top >= -1 && tiny.body.height >= 60, `极低可用高度仍保留可滚表单：${JSON.stringify(tiny)}`);
  assert(tiny.outerScroll.every(value => value === 0), '极低高度也不滚动整页');

  await page.evaluate(() => window.__setKeyboardHeight(500));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(80);
  await settle();
  await page.locator('#closeSettingsBtn').click();
  await page.locator('#settingsModal.show').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#settingsModal .modal-sheet').evaluate(el => el.style.getPropertyValue('--settings-sheet-height')), '', '关闭设置清除键盘高度覆盖');
  await openSettings(page);
  await page.locator('#settingsModal .modal-sheet').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  assert(Math.abs((await geometry()).sheet.top - initial.sheet.top) <= 2, '再次打开不沿用旧键盘布局');
});

await runCase('optional settings labels preserve defaults and chat submission', {
  scope: '真实设置标签、引导文案、保存和重载；对话配置使用本地 HTTP fixture，不调用外部模型'
}, async page => {
  const optionalKeys = ['imgProvider', 'ttsProvider', 'thinkingMode', 'tempMode', 'contextMode',
    'utilityBaseUrl', 'utilityApiKey', 'utilityModel', 'userMd', 'theme', 'fontSize',
    'curatorAutoMerge', 'debounceSend', 'autoGreetOnOpen', 'groupMemory'];
  const readOptional = () => page.evaluate(async keys => {
    const { runtime } = await import('/js/state.js');
    return Object.fromEntries(keys.map(key => [key, runtime.state.settings[key]]));
  }, optionalKeys);
  const defaults = await readOptional();
  await openSettings(page);
  for (const selector of ['#modelSubTabBar [data-model-tab="img"]', '#modelSubTabBar [data-model-tab="tts"]', '#accModelTuning > summary']) {
    const label = page.locator(`${selector} .optional-label`);
    assert.equal(await label.count(), 1);
    assert.equal((await label.textContent()).trim(), '可选');
    assert(await label.isVisible());
  }
  const modelHint = page.locator('[data-model-pane="chat"] #modelSetupHint');
  assert(await modelHint.isVisible());
  const hint = await modelHint.textContent();
  for (const pattern of [/地址|URL/i, /Key/i, /模型/, /必需|必填|需要|只需/, /离线/, /演示/, /无需|不用|不需要|不配置/]) assert.match(hint, pattern);
  await page.locator('#setTabBar [data-set-tab="data"]').click();
  assert.deepEqual(await page.locator('#setTabBar [data-set-tab]').evaluateAll(tabs => tabs.map(tab => tab.dataset.setTab)), ['model', 'data'], '全局设置仍只有模型和数据两页');
  const groups = {
    accChat: ['cfgCuratorAutoMerge', 'cfgDebounceSend', 'cfgAutoGreet', 'cfgGroupMemory'],
    accInteraction: ['cfgDailyNotify', 'cfgContextNotify', 'cfgPrivacyLock', 'setPrivacyPinBtn'],
    accAppearance: ['cfgFontSize', 'cfgLineHeight', 'themePicker'],
    accBackup: ['exportDataBtn', 'importDataBtn', 'cfgAutoBackup', 'resetAllBtn']
  };
  for (const [id, controls] of Object.entries(groups)) {
    assert.equal(await page.locator(`#settingsModal [data-set-pane="data"] #${id}`).evaluate(el => el.tagName), 'DETAILS');
    assert.equal(await page.evaluate(({ id, controls }) => controls.every(control => document.getElementById(control)?.closest('details')?.id === id), { id, controls }), true, `${id} 包含对应控件且不混入其他折叠区`);
  }
  await expandDetails(page, 'accChat');
  for (const id of groups.accChat) assert(await page.locator(`#${id}`).isVisible(), `${id} 可从聊天与记忆折叠区访问`);
  await page.locator('#accChat > summary').click();
  assert(await page.locator('#settingsModal #saveSettingsRow #saveSettingsBtn').isVisible(), '全局保存栏保留在折叠区外');
  assert(await page.locator('#dataSettingsHint').isVisible());
  assert.match(await page.locator('#dataSettingsHint').textContent(), /按需调整/);
  assert.match(await page.locator('#dataSettingsHint').textContent(), /保存并应用/);
  assert.equal((await page.locator('#openUserMdBtn .optional-label').textContent()).trim(), '可选');
  assert(await page.locator('#openUserMdBtn .optional-label').isVisible());
  assert.equal(await page.locator('.optional-label input, .optional-label select, .optional-label textarea').count(), 0, '可选标签不是新增必填控件');
  await page.locator('#saveSettingsBtn').click();
  await page.locator('#settingsModal.show').waitFor({ state: 'hidden' });
  assert.deepEqual(await readOptional(), defaults, '不填写可选设置也能保存，默认值不变');
  await openSettings(page);
  // 本地 /models 桩只返回 fixture-image-model：用同一 id，自动检测与手填结果一致，避免竞态。
  const chatModel = 'fixture-image-model';
  await configureChat(page, localA('/optional/v1'), 'optional-fixture-key', chatModel);
  await page.locator('#saveSettingsBtn').click();
  await page.locator('#settingsModal.show').waitFor({ state: 'hidden' });
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => typeof document.getElementById('openSettingsBtn')?.onclick === 'function');
  assert.deepEqual(await readOptional(), defaults, '仅提交必需的对话三元组，不改变可选项默认值');
  const stored = await page.evaluate(async () => {
    const { runtime } = await import('/js/state.js');
    const { baseUrl, apiKey, model } = runtime.state.settings;
    return { baseUrl, apiKey, model };
  });
  assert.deepEqual(stored, { baseUrl: localA('/optional/v1'), apiKey: 'optional-fixture-key', model: chatModel });
  const response = page.waitForResponse(r => r.url() === localA('/optional/v1/chat/completions'));
  await page.locator('#chatInput').fill('只配对话即可开始');
  await page.locator('#sendBtn').click();
  await response;
  await waitForAsync(page, async () => !(await import('/js/state.js')).runtime.isBusy);
  assert(requests.some(r => r.path === '/optional/v1/chat/completions'
    && r.authorization === 'Bearer optional-fixture-key' && JSON.parse(r.body).model === chatModel));
});

await runCase('global save never commits unopened or discarded companion autoReact controls', {
  scope: '真实主页独立保存、冷启动与放弃草稿后全局保存；断言运行态及重载后的存档'
}, async page => {
  const openAppearance = async () => {
    await openCompanionHome(page);
    await page.locator('#companionHomeNav [data-profile-tab="appearance"]').click();
    if (!(await page.locator('#accCharAdvanced').evaluate(el => el.open))) await page.locator('#accCharAdvanced > summary').click();
  };
  const readAutoReact = () => page.evaluate(async () => (await import('/js/state.js')).runtime.state.settings.autoReact);
  await openAppearance();
  await page.locator('#cfgAutoReact').uncheck();
  await page.locator('#saveCompanionAppearanceBtn').click();
  await page.waitForFunction(() => document.getElementById('profileAppearanceStatus').textContent === '已保存');
  assert.equal(await readAutoReact(), false, '主页独立保存仍提交开关');
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => typeof document.getElementById('openSettingsBtn')?.onclick === 'function');
  assert.equal(await readAutoReact(), false);
  assert.equal(await page.locator('#cfgAutoReact').isChecked(), true, '冷启动隐藏主页控件仍为 HTML 默认值');
  await openSettings(page, 'data');
  await page.locator('#saveSettingsBtn').click();
  await page.locator('#settingsModal.show').waitFor({ state: 'hidden' });
  assert.equal(await readAutoReact(), false, '从未打开主页也不会被全局保存覆盖');

  await openAppearance();
  await page.locator('#cfgAutoReact').check();
  await page.locator('#closeCompanionHomeBtn').click();
  await page.locator('#appDialogBackdrop.show').waitFor();
  await page.locator('#appDialogConfirmBtn').click();
  await page.locator('#companionHomeModal.show').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#cfgAutoReact').isChecked(), true, '放弃的 DOM 草稿用于复现污染');
  await openSettings(page, 'data');
  await page.locator('#saveSettingsBtn').click();
  await page.locator('#settingsModal.show').waitFor({ state: 'hidden' });
  assert.equal(await readAutoReact(), false, '全局保存不提交放弃的主页草稿');
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => typeof document.getElementById('openSettingsBtn')?.onclick === 'function');
  assert.equal(await readAutoReact(), false, '上述两次全局保存均不污染存档');
});

await runCase('character creation close paths keep the original page and invalidate pending generation', {
  fixtures: [capacitorFixture],
  scope: '真实关闭按钮、遮罩、Escape、模拟 Android 返回与模板/生成成功；本地延迟生成响应验证令牌失效'
}, async page => {
  await page.evaluate(base => import('/js/state.js').then(({ runtime }) => {
    Object.assign(runtime.state.settings, { utilityBaseUrl: base, utilityApiKey: 'fixture-key', utilityModel: 'fixture-create' });
  }), localA('/create-close/v1'));
  await page.locator('.tab-btn[data-tab="1"]').click();
  const initialCount = await page.evaluate(async () => (await import('/js/state.js')).runtime.state.characters.length);
  const closePaths = [
    () => page.locator('#backToEditBtn').click(),
    () => page.locator('#characterCreateModal').click({ position: { x: 2, y: 2 } }),
    () => page.keyboard.press('Escape'),
    () => page.evaluate(() => window.__fireCap('backButton', {}))
  ];
  const assertClosed = async () => {
    await page.locator('#characterCreateModal.show').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#companionHomeModal.show').count(), 0, '关闭不跳转主页');
    assert.equal(await page.locator('.tab-btn.active').getAttribute('data-tab'), '1', '回到原看板页');
  };
  for (const close of closePaths) {
    await openNewCharacter(page);
    assert.equal((await page.locator('#backToEditBtn').textContent()).trim(), '关闭');
    const gate = holdNext('/create-close/v1/chat/completions', { choices: [{ message: { content: JSON.stringify({ name: '迟到角色', persona: '迟到', greeting: '迟到' }) } }] });
    await page.locator('#gbGenerateBtn').click();
    await withTimeout(gate.arrived, 'generation before close');
    await close();
    await assertClosed();
    await openNewCharacter(page);
    const response = page.waitForResponse(r => r.url() === localA('/create-close/v1/chat/completions'));
    gate.open();
    await response;
    await page.waitForTimeout(120);
    assert.equal(await page.evaluate(async () => (await import('/js/state.js')).runtime.state.characters.length), initialCount, '关闭重开后迟到生成不建卡');
    assert.equal(await page.locator('#characterCreateModal.show').count(), 1, '旧结果不关闭新会话');
    await page.locator('#backToEditBtn').click();
    await assertClosed();
  }
  await openNewCharacter(page);
  await page.locator('#charTplPicker [data-char-tpl]').first().click();
  await assertClosed();
  assert.equal(await page.evaluate(async () => (await import('/js/state.js')).runtime.state.characters.length), initialCount + 1);
  await page.evaluate(async () => {
    Object.assign((await import('/js/state.js')).runtime.state.settings, { apiKey: '', utilityApiKey: '' });
  });
  await openNewCharacter(page);
  await page.locator('#gbGenerateBtn').click();
  await assertClosed();
  assert.equal(await page.evaluate(async () => (await import('/js/state.js')).runtime.state.characters.length), initialCount + 2, '离线创建成功仍关闭自身');
});

await runCase('widget more menu interactions preserve frames and state', {
  fixtures: [capacitorFixture],
  scope: '真实模板/更多/源码/上移/刷新/移除 UI；关闭自动回应以隔离菜单测试，返回键通过既有 Capacitor fixture 模拟，非真实 Android'
}, async page => {
  await page.evaluate(async () => { (await import('/js/state.js')).runtime.state.settings.autoReact = false; });
  await page.locator('.tab-btn[data-tab="1"]').click();
  assert((await page.locator('#widgetList .widget-card').count()) > 0, '默认小窝已有组件');
  assert.equal(await page.locator('#boardCreatePanel').evaluate(el => el.open), false, '已有组件时添加面板默认收起');
  await expandDetails(page, 'boardCreatePanel');
  await page.locator('#boardTplBar [data-board-tpl="todo"]').click();
  const todoId = await page.locator('#widgetList .widget-card').first().getAttribute('data-widget-card');
  await expandDetails(page, 'boardCreatePanel');
  await page.locator('#boardTplBar [data-board-tpl="saving"]').click();
  const savingId = await page.locator('#widgetList .widget-card').first().getAttribute('data-widget-card');
  const toastHitPolicy = await page.evaluate(() => ({
    box: getComputedStyle(document.getElementById('warnToast')).pointerEvents,
    close: getComputedStyle(document.getElementById('closeWarnBtn')).pointerEvents
  }));
  assert.deepEqual(toastHitPolicy, { box: 'none', close: 'auto' }, 'Toast 文本不拦截点击，关闭按钮仍可操作');
  const todo = page.locator(`[data-widget-card="${todoId}"]`);
  const saving = page.locator(`[data-widget-card="${savingId}"]`);
  const todoFrame = page.frameLocator(`[data-widget-card="${todoId}"] iframe`);
  await todoFrame.locator('#inp').fill('菜单状态哨兵');
  await todoFrame.locator('#addB').click();
  await waitForAsync(page, async id => (await import('/js/state.js')).runtime.state.widgetStates[id]?.items?.some(i => i.t === '菜单状态哨兵'), todoId);
  const savedState = await page.evaluate(async id => (await import('/js/state.js')).runtime.state.widgetStates[id], todoId);
  const frameHandle = await todo.locator('iframe').elementHandle();
  const frame = await frameHandle.contentFrame();
  await frame.evaluate(() => { window.__menuFrameSentinel = 'same-document'; });
  const assertFrameUnchanged = async () => {
    assert(await frameHandle.evaluate((el, id) => el === document.querySelector(`[data-widget-card="${id}"] iframe`), todoId), '开合菜单不替换 iframe');
    assert.equal(await frame.evaluate(() => window.__menuFrameSentinel), 'same-document', '开合菜单不重载 iframe 文档');
  };
  const more = card => card.locator('details.widget-actions > summary.widget-more-btn');
  const openMore = async card => {
    await more(card).click();
    assert(await card.locator('details.widget-actions').evaluate(el => el.open));
  };
  for (const card of [todo, saving]) {
    assert(await more(card).isVisible());
    assert.deepEqual(await card.locator('.widget-actions > .widget-action-menu > [data-act]').evaluateAll(buttons => buttons.map(b => b.dataset.act)), ['up', 'code', 'reload', 'del']);
    for (const act of ['up', 'code', 'reload', 'del']) assert.equal(await card.locator(`[data-act="${act}"]`).isVisible(), false, '关闭时仅摘要常显');
  }
  await openMore(saving);
  assert.equal(await saving.locator('[data-act="up"]').isVisible(), false, '首卡隐藏上移');
  for (const act of ['code', 'reload', 'del']) assert(await saving.locator(`[data-act="${act}"]`).isVisible());
  await more(saving).click();
  assert.equal(await saving.locator('.widget-actions').evaluate(el => el.open), false, '再次点击摘要折叠');
  await openMore(saving);
  await openMore(todo);
  assert.equal(await saving.locator('.widget-actions').evaluate(el => el.open), false, '展开另一张卡时互斥关闭');
  await todo.locator('[data-act="code"]').focus();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.widget-actions[open]').count(), 0);
  assert(await more(todo).evaluate(el => el === document.activeElement), 'Escape 恢复到摘要焦点');
  await openMore(todo);
  await todo.locator('.widget-title').click();
  assert.equal(await page.locator('.widget-actions[open]').count(), 0, '点击菜单外的同卡标题也关闭菜单');
  await openMore(todo);
  await page.locator('#boardTabLabel').click();
  assert.equal(await page.locator('.widget-actions[open]').count(), 0, '点击卡片外关闭菜单');
  await openMore(todo);
  // 直接走切页接口，避免 document 外部点击监听掩盖切页关闭缺失。
  await page.evaluate(async () => (await import('/js/ui-bridge.js')).ui.switchPage(0));
  assert.equal(await page.locator('.widget-actions[open]').count(), 0, '切页关闭菜单');
  await page.locator('.tab-btn[data-tab="1"]').click();
  await openMore(todo);
  await todo.locator('[data-act="reload"]').focus();
  await page.evaluate(() => window.__fireCap('backButton', {}));
  assert.equal(await page.locator('.widget-actions[open]').count(), 0, '返回键优先关闭更多菜单');
  assert(await more(todo).evaluate(el => el === document.activeElement), '返回键恢复摘要焦点');
  assert.equal(await page.locator('.tab-btn.active').getAttribute('data-tab'), '1', '返回键关闭菜单不切页');
  assert.equal(await page.evaluate(() => window.__cap.exits), 0, '返回键关闭菜单不退出应用');
  await assertFrameUnchanged();
  await openMore(todo);
  await todo.locator('[data-act="code"]').click();
  await page.locator('#codeModal.show').waitFor();
  assert.match(await page.locator('#codePreview').textContent(), /CompanionBridge/);
  assert.equal(await page.locator('.widget-actions[open]').count(), 0);
  await page.locator('#closeCodeBtn').click();
  await assertFrameUnchanged();
  await openMore(todo);
  await todo.locator('[data-act="up"]').click();
  assert.equal(await page.locator('#widgetList .widget-card').first().getAttribute('data-widget-card'), todoId);
  await openMore(todo);
  assert.equal(await todo.locator('[data-act="up"]').isVisible(), false, '上移后的首卡隐藏上移');
  await more(todo).click();
  // 上移会重建这一张卡；新文档应直接呈现已保存条目，而不是创建时的旧快照。
  await todoFrame.locator('#list').getByText('菜单状态哨兵').waitFor();
  const reloadFrame = await (await todo.locator('iframe').elementHandle()).contentFrame();
  await reloadFrame.evaluate(() => { window.__reloadSentinel = 'before-reload'; });
  await openMore(todo);
  const navigated = page.waitForEvent('framenavigated', { predicate: candidate => candidate === reloadFrame });
  await todo.locator('[data-act="reload"]').click();
  await navigated;
  await todoFrame.locator('#list').getByText('菜单状态哨兵').waitFor();
  assert.equal(await reloadFrame.evaluate(() => window.__reloadSentinel), undefined, '显式刷新确实重载 iframe');
  assert.deepEqual(await page.evaluate(async id => (await import('/js/state.js')).runtime.state.widgetStates[id], todoId), savedState, '刷新不清空组件保存状态');
  await openMore(todo);
  await todo.locator('[data-act="del"]').click();
  await page.locator('#appDialogBackdrop.show').waitFor();
  await page.locator('#appDialogCancelBtn').click();
  assert.equal(await todo.count(), 1, '取消移除保留组件');
  assert.deepEqual(await page.evaluate(async id => (await import('/js/state.js')).runtime.state.widgetStates[id], todoId), savedState);
  await openMore(todo);
  await todo.locator('[data-act="del"]').click();
  await page.locator('#appDialogBackdrop.show').waitFor();
  await page.locator('#appDialogConfirmBtn').click();
  await todo.waitFor({ state: 'detached' });
  assert(await page.evaluate(async id => {
    const { runtime } = await import('/js/state.js');
    return !runtime.state.widgets.some(w => w.id === id) && !Object.hasOwn(runtime.state.widgetStates, id);
  }, todoId), '确认移除才删除组件和其状态');

  // 删除最后一张卡时应主动展开添加入口，首次添加后重新收起。
  if (await page.locator('#boardCreatePanel').evaluate(el => el.open)) await page.locator('#boardCreatePanel > summary').click();
  const remainingIds = await page.locator('#widgetList .widget-card').evaluateAll(cards => cards.map(card => card.dataset.widgetCard));
  for (const id of remainingIds) {
    const card = page.locator(`[data-widget-card="${id}"]`);
    await openMore(card);
    await card.locator('[data-act="del"]').click();
    await page.locator('#appDialogBackdrop.show').waitFor();
    await page.locator('#appDialogConfirmBtn').click();
    await card.waitFor({ state: 'detached' });
  }
  assert.equal(await page.locator('#widgetList .widget-card').count(), 0);
  assert.equal(await page.locator('#boardCreatePanel').evaluate(el => el.open), true, '空小窝自动展开添加面板');
  await expandDetails(page, 'boardCreatePanel');
  await page.locator('#boardTplBar [data-board-tpl="todo"]').click();
  await page.locator('#widgetList .widget-card').waitFor();
  assert.equal(await page.locator('#boardCreatePanel').evaluate(el => el.open), false, '空小窝添加首个组件后收起面板');
});

await runCase('SS-02 privacy lock: pure keyboard, inert, focus, repeat lifecycle', {
  fixtures: [capacitorFixture],
  scope: '真实 UI 设置 PIN/保存/刷新；锁定后仅 Tab/Shift+Tab/Enter；>45s 为模拟 Capacitor appStateChange + 时钟 fixture，非真实 Android'
}, async page => {
  assert(await page.evaluate(() => !document.getElementById('appShell').inert && !document.getElementById('settingsModal').inert));
  await page.locator('#chatInput').fill('隐私锁保护内容-v170');
  await page.locator('#sendBtn').click();
  await page.waitForTimeout(1000);
  await openSettings(page, 'data');
  await expandDetails(page, 'accInteraction');
  await page.locator('#setPrivacyPinBtn').click();
  await page.waitForFunction(() => document.getElementById('privacyLockOverlay').contains(document.activeElement), null, { timeout: 5000 });
  for (let i = 0; i < 16; i++) {
    if (await page.evaluate(() => document.activeElement?.id === 'pinForgotBtn')) break;
    await page.keyboard.press('Shift+Tab');
  }
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'pinForgotBtn');
  assert.equal(await page.locator('#pinForgotBtn').textContent(), '取消');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.getElementById('privacyLockOverlay').classList.contains('show'));
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'setPrivacyPinBtn');
  await page.locator('#setPrivacyPinBtn').click();
  await clickPin(page, '2468');
  await page.locator('#saveSettingsBtn').click();
  await page.waitForFunction(() => !document.getElementById('settingsModal').classList.contains('show'));
  await page.reload({ waitUntil: 'load' });
  await page.locator('#privacyLockOverlay.show').waitFor();
  await page.waitForFunction(() => document.getElementById('privacyLockOverlay').contains(document.activeElement), null, { timeout: 5000 });
  const isolated = await page.evaluate(() => ({
    appInert: document.getElementById('appShell').inert,
    appHidden: document.getElementById('appShell').getAttribute('aria-hidden'),
    settingsInert: Boolean(document.getElementById('settingsModal').closest('[inert]')),
    role: document.getElementById('privacyLockOverlay').getAttribute('role'),
    modal: document.getElementById('privacyLockOverlay').getAttribute('aria-modal'),
    title: document.querySelector('#privacyLockOverlay .pin-title').textContent,
    forgot: document.getElementById('pinForgotBtn').textContent
  }));
  assert.deepEqual(isolated, { appInert: true, appHidden: 'true', settingsInert: true, role: 'dialog', modal: 'true', title: '输入隐私密码', forgot: '清空重置' });
  for (let i = 0; i < 36; i++) {
    await page.keyboard.press('Tab');
    assert(await page.evaluate(() => document.getElementById('privacyLockOverlay').contains(document.activeElement)));
    assert(!(await page.locator('#settingsModal.show').count()));
    assert.equal(await page.locator('#privacyLockOverlay .pin-title').textContent(), '输入隐私密码');
  }
  for (let i = 0; i < 4; i++) await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  assert(await page.locator('#privacyLockOverlay.show').count());
  for (let i = 0; i < 16; i++) {
    if (await page.evaluate(() => document.activeElement?.id === 'pinForgotBtn')) break;
    await page.keyboard.press('Tab');
  }
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'pinForgotBtn');
  await page.keyboard.press('Enter');
  await page.locator('#appDialogBackdrop.show').waitFor();
  await page.waitForFunction(() => document.getElementById('appDialogBackdrop').contains(document.activeElement));
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'appDialogCancelBtn');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.getElementById('appDialogBackdrop').classList.contains('show'));
  assert(await page.locator('#privacyLockOverlay.show').count());
  await keyboardUnlock(page, '2468');
  assert(await page.evaluate(() => !document.getElementById('appShell').inert && document.getElementById('appShell').getAttribute('aria-hidden') !== 'true'));
  await page.evaluate(() => window.__fireCap('appStateChange', { isActive: false }));
  await page.evaluate(() => window.__advanceClock(46000));
  await page.evaluate(() => window.__fireCap('appStateChange', { isActive: true }));
  await page.locator('#privacyLockOverlay.show').waitFor();
  await keyboardUnlock(page, '2468');
  await page.evaluate(() => window.__fireCap('appStateChange', { isActive: false }));
  await page.evaluate(() => window.__advanceClock(46000));
  await page.evaluate(() => window.__fireCap('appStateChange', { isActive: true }));
  await page.locator('#privacyLockOverlay.show').waitFor();
  await keyboardUnlock(page, '2468');
  await page.evaluate(() => window.__fireCap('appStateChange', { isActive: false }));
  await page.evaluate(() => window.__advanceClock(46000));
  await page.evaluate(() => window.__fireCap('appStateChange', { isActive: true }));
  await page.locator('#privacyLockOverlay.show').waitFor();
  await page.waitForFunction(() => document.getElementById('privacyLockOverlay').contains(document.activeElement), null, { timeout: 5000 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  for (let i = 0; i < 16; i++) {
    if (await page.evaluate(() => document.activeElement?.id === 'pinForgotBtn')) break;
    await page.keyboard.press('Tab');
  }
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'pinForgotBtn');
  await page.keyboard.press('Enter');
  await page.locator('#appDialogBackdrop.show').waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'appDialogConfirmBtn');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.getElementById('appShell').inert && !document.getElementById('privacyLockOverlay').classList.contains('show') && !document.getElementById('chatScroll').textContent.includes('隐私锁保护内容-v170'));
});

await runCase('SS-03 auto-lock keeps an existing ordinary dialog behind PIN', {
  fixtures: [capacitorFixture],
  scope: '真实普通 showConfirm + Capacitor 前后台时钟 fixture；验证非授权对话框 inert、焦点/点击隔离与遮罩层级'
}, async page => {
  await openSettings(page, 'data');
  await expandDetails(page, 'accInteraction');
  await page.locator('#setPrivacyPinBtn').click();
  await clickPin(page, '2468');
  await page.locator('#saveSettingsBtn').click();
  await page.waitForFunction(() => !document.getElementById('settingsModal').classList.contains('show'));
  await openCompanionHome(page);
  await page.evaluate(async () => {
    const { showConfirm } = await import('./js/ui-dialog.js');
    window.__ordinaryDialog = { settled: false, result: null };
    showConfirm({ title: '普通既存确认', message: '自动锁屏后不能抢焦点', confirmText: '普通确认' })
      .then(result => { window.__ordinaryDialog = { settled: true, result }; });
    document.getElementById('appDialogConfirmBtn').focus();
  });
  await page.locator('#appDialogBackdrop.show').waitFor();
  await page.evaluate(() => window.__fireCap('appStateChange', { isActive: false }));
  await page.evaluate(() => window.__advanceClock(46000));
  await page.evaluate(() => window.__fireCap('appStateChange', { isActive: true }));
  await page.locator('#privacyLockOverlay.show').waitFor();
  await page.waitForFunction(() => document.getElementById('privacyLockOverlay').contains(document.activeElement));
  const locked = await page.evaluate(() => {
    const dialog = document.getElementById('appDialogBackdrop');
    const pin = document.getElementById('privacyLockOverlay');
    const curtain = document.getElementById('privacyCurtain');
    curtain.classList.add('show');
    const z = el => Number(getComputedStyle(el).zIndex);
    return {
      dialogShown: dialog.classList.contains('show'), dialogInert: dialog.inert,
      pinContainsFocus: pin.contains(document.activeElement),
      curtainZ: z(curtain), dialogZ: z(dialog), pinZ: z(pin),
      menuZ: z(document.getElementById('msgPopoverBackdrop'))
    };
  });
  assert(locked.dialogShown && locked.dialogInert && locked.pinContainsFocus);
  assert(locked.curtainZ > locked.dialogZ && locked.curtainZ > locked.menuZ && locked.pinZ > locked.curtainZ, JSON.stringify(locked));
  await page.evaluate(() => {
    const btn = document.getElementById('appDialogConfirmBtn');
    btn.click();
    btn.focus();
  });
  await page.waitForTimeout(120);
  assert(await page.evaluate(() => !window.__ordinaryDialog.settled && document.getElementById('privacyLockOverlay').contains(document.activeElement)));
  await page.keyboard.press('Escape');
  assert(await page.evaluate(() => !window.__ordinaryDialog.settled && document.getElementById('appDialogBackdrop').classList.contains('show')), 'PIN 根层 Escape 不关闭底层确认框');
  assert.equal(await page.locator('#companionHomeModal.show').count(), 1);
  await page.evaluate(() => document.getElementById('privacyCurtain').classList.remove('show'));
  await keyboardUnlock(page, '2468');
  assert(await page.evaluate(() => !document.getElementById('appDialogBackdrop').inert));
  await page.evaluate(async () => {
    const { closeActiveDialog } = await import('./js/ui-dialog.js');
    closeActiveDialog();
  });
  await page.waitForFunction(() => window.__ordinaryDialog.settled);
  await page.evaluate(() => window.__fireCap('appStateChange', { isActive: false }));
  await page.evaluate(() => window.__advanceClock(46000));
  await page.evaluate(() => window.__fireCap('appStateChange', { isActive: true }));
  await page.locator('#privacyLockOverlay.show').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#companionHomeModal.show').count(), 1, '无确认框时 Escape 也不关闭底层主页');
  assert(await page.evaluate(async () => (await import('/js/ui-bridge.js')).ui.isPrivacyLocked()));
  await page.locator('#pinForgotBtn').click();
  await page.locator('#appDialogBackdrop.show').waitFor();
  await page.waitForFunction(() => document.getElementById('appDialogBackdrop').contains(document.activeElement));
  await page.keyboard.press('Escape');
  await page.locator('#appDialogBackdrop.show').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#privacyLockOverlay.show').count(), 1, '锁屏授权重置确认框可用 Escape 取消但不解锁');
  await keyboardUnlock(page, '2468');
  assert.equal(await page.locator('#companionHomeModal.show').count(), 1, '取消重置保留原主页');
});

await runCase('SS-01 image model key endpoint isolation', {
  scope: '全部经设置 UI；A/B 为本机 127.0.0.1 与 localhost 模拟服务，使用假 Key，无真实供应商请求'
}, async page => {
  await openSettings(page, 'model', 'chat');
  const a = localA('/image-key-a/v1');
  const b = localB('/image-key-b/v1');
  await configureChat(page, a, 'chat-secret-v170', 'chat-model');
  await page.locator('#modelSubTabBar [data-model-tab="img"]').click();
  await page.locator('#imgProviderPicker [data-img-provider="openai"]').click();
  await page.locator('#cfgImgBaseUrl').fill(b);
  assert(!(await page.locator('#cfgImgApiKey').isDisabled()));
  assert.match(await page.locator('#cfgImgApiKey').getAttribute('placeholder'), /端点不同/);
  const before = requests.filter(r => r.path === '/image-key-b/v1/models' && r.method === 'GET').length;
  await page.locator('#fetchImgModelsBtn').click();
  await page.waitForTimeout(250);
  assert.equal(requests.filter(r => r.path === '/image-key-b/v1/models' && r.method === 'GET').length, before);
  assert.match(await page.locator('#imgModelStatus').textContent(), /独立生图 API Key/);
  await page.locator('#cfgImgApiKey').fill('image-secret-v170');
  await page.locator('#fetchImgModelsBtn').click();
  await waitImgDone(page);
  const bRequests = requests.filter(r => r.path === '/image-key-b/v1/models' && r.method === 'GET');
  assert.equal(bRequests.length, 1);
  assert.equal(bRequests[0].authorization, 'Bearer image-secret-v170');
  assert(!requests.some(r => r.path === '/image-key-b/v1/models' && r.authorization === 'Bearer chat-secret-v170'));
  await page.locator('#cfgImgBaseUrl').fill(`${a}///`);
  assert(await page.locator('#cfgImgApiKey').isDisabled());
  await page.locator('#fetchImgModelsBtn').click();
  await waitImgDone(page);
  assert.equal(requests.filter(r => r.path === '/image-key-a/v1/models' && r.method === 'GET').at(-1).authorization, 'Bearer chat-secret-v170');
  await page.locator('#imgProviderPicker [data-img-provider="modelscope"]').click();
  assert(!(await page.locator('#cfgImgApiKey').isDisabled()));
  await page.locator('#imgProviderPicker [data-img-provider="openai"]').click();
  await page.locator('#cfgImgBaseUrl').fill(b);
  assert(!(await page.locator('#cfgImgApiKey').isDisabled()));
});

await runCase('SS-07 choices semantic validation', {
  scope: '真实测通按钮；本机 HTTP200 受控响应，无内部状态改写'
}, async page => {
  await openSettings(page, 'model', 'chat');
  await configureChat(page, localA('/choices/v1'), 'fake-key', 'empty-array');
  for (const model of ['empty-array', 'empty-object', 'reasoning-only']) {
    await page.locator('#cfgModel').fill(model);
    await page.locator('#testConnBtn').click();
    await waitTestDone(page);
    const status = await page.locator('#modelStatus').textContent();
    assert.match(status, /接口可达但未获得正文/);
    assert(!status.includes('✓'));
  }
  await page.locator('#cfgModel').fill('valid-content');
  await page.locator('#testConnBtn').click();
  await waitTestDone(page);
  assert.match(await page.locator('#modelStatus').textContent(), /✓ 对话接口可用/);
});

await runCase('SS-08 late testConn cannot endorse new config or enable new operation', {
  scope: '真实 UI + 本机延迟响应 fixture；A/B 请求均在途时交错释放'
}, async page => {
  await openSettings(page, 'model', 'chat');
  const aPath = '/late-conn-a/v1/chat/completions';
  const bPath = '/late-conn-b/v1/chat/completions';
  await configureChat(page, localA('/late-conn-a/v1'), 'key-a', 'model-a');
  const aGate = holdNext(aPath);
  await page.locator('#testConnBtn').click();
  await withTimeout(aGate.arrived, 'testConn A arrived');
  await page.locator('#cfgBaseUrl').fill(localA('/late-conn-b/v1'));
  await page.locator('#cfgApiKey').fill('key-b');
  await page.waitForTimeout(900);
  await page.locator('#cfgModel').fill('model-b');
  const bGate = holdNext(bPath);
  await page.locator('#testConnBtn').click();
  await withTimeout(bGate.arrived, 'testConn B arrived');
  aGate.open();
  await page.waitForTimeout(250);
  assert(await page.locator('#testConnBtn').isDisabled());
  assert.match(await page.locator('#modelStatus').textContent(), /正在测试/);
  bGate.open();
  await waitTestDone(page);
  assert.match(await page.locator('#modelStatus').textContent(), /✓ 对话接口可用/);
});

await runCase('SS-08 late image detection and close/reopen isolation', {
  scope: '真实 UI + 本机延迟响应 fixture；验证配置切换、新操作按钮与关闭重开会话'
}, async page => {
  await openSettings(page, 'model', 'chat');
  await configureChat(page, localA('/late-img-chat/v1'), 'chat-key', 'chat-model');
  await page.locator('#modelSubTabBar [data-model-tab="img"]').click();
  await page.locator('#imgProviderPicker [data-img-provider="openai"]').click();
  await page.locator('#cfgImgReuseChatKey').uncheck();
  await page.locator('#cfgImgBaseUrl').fill(localA('/late-img-a/v1'));
  await page.locator('#cfgImgApiKey').fill('image-a');
  const aPath = '/late-img-a/v1/models';
  const bPath = '/late-img-b/v1/models';
  const aGate = holdNext(aPath, { data: [{ id: 'old-image-model' }] });
  await page.locator('#fetchImgModelsBtn').click();
  await withTimeout(aGate.arrived, 'image A arrived');
  await page.locator('#cfgImgBaseUrl').fill(localA('/late-img-b/v1'));
  await page.locator('#cfgImgApiKey').fill('image-b');
  const bGate = holdNext(bPath, { data: [{ id: 'new-image-model' }] });
  await page.locator('#fetchImgModelsBtn').click();
  await withTimeout(bGate.arrived, 'image B arrived');
  aGate.open();
  await page.waitForTimeout(250);
  assert(await page.locator('#fetchImgModelsBtn').isDisabled());
  assert(!(await page.locator('#imgModelSuggestions').textContent()).includes('old-image-model'));
  bGate.open();
  await waitImgDone(page);
  assert.match(await page.locator('#imgModelSuggestions').textContent(), /new-image-model/);
  assert(!(await page.locator('#imgModelSuggestions').textContent()).includes('old-image-model'));
  await page.locator('#cfgImgBaseUrl').fill(localA('/late-img-close/v1'));
  const closeGate = holdNext('/late-img-close/v1/models', { data: [{ id: 'closed-session-model' }] });
  await page.locator('#fetchImgModelsBtn').click();
  await withTimeout(closeGate.arrived, 'image close arrived');
  await page.locator('#closeSettingsBtn').click();
  await page.locator('#openSettingsBtn').click();
  await page.locator('#setTabBar [data-set-tab="model"]').click();
  await page.locator('#modelSubTabBar [data-model-tab="img"]').click();
  closeGate.open();
  await page.waitForTimeout(250);
  assert(!(await page.locator('#imgModelSuggestions').textContent()).includes('closed-session-model'));
  assert(!(await page.locator('#fetchImgModelsBtn').isDisabled()));
});

await runCase('SS-06 TTS preview normal, stale config, close and reset', {
  fixtures: [audioFixture],
  scope: '真实设置/重置 UI；本机延迟音频与 Audio.play/ObjectURL 观测 fixture，不声称设备音频质量测试'
}, async page => {
  await openSettings(page, 'model', 'chat');
  await configureChat(page, localA('/tts-guards/v1'), 'tts-key', 'chat-model');
  await page.locator('#modelSubTabBar [data-model-tab="tts"]').click();
  await page.locator('#ttsProviderPicker [data-tts-provider="openai"]').click();
  await page.locator('#cfgTtsModel').fill('tts-model');
  await page.locator('#cfgTtsVoice').fill('alloy');
  await page.locator('#ttsTestBtn').click();
  await page.waitForFunction(() => window.__audioPlays === 1 && !document.getElementById('ttsTestBtn').disabled);
  const speechPath = '/tts-guards/v1/audio/speech';
  const configGate = holdNext(speechPath, VALID_MP3, 'audio/mpeg');
  await page.locator('#ttsTestBtn').click();
  await withTimeout(configGate.arrived, 'tts config arrived');
  await page.locator('#cfgTtsModel').fill('tts-model-changed');
  configGate.open();
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => window.__audioPlays), 1);
  assert(!(await page.locator('#ttsTestStatus').textContent()).includes('生成成功'));
  const closeGate = holdNext(speechPath, VALID_MP3, 'audio/mpeg');
  await page.locator('#ttsTestBtn').click();
  await withTimeout(closeGate.arrived, 'tts close arrived');
  await page.locator('#closeSettingsBtn').click();
  closeGate.open();
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => window.__audioPlays), 1);
  await openSettings(page, 'model', 'chat');
  await configureChat(page, localA('/tts-reset/v1'), 'tts-reset-key', 'chat-model');
  await page.locator('#modelSubTabBar [data-model-tab="tts"]').click();
  await page.locator('#ttsProviderPicker [data-tts-provider="openai"]').click();
  await page.locator('#cfgTtsModel').fill('tts-reset-model');
  const resetGate = holdNext('/tts-reset/v1/audio/speech', VALID_MP3, 'audio/mpeg');
  await page.locator('#ttsTestBtn').click();
  await withTimeout(resetGate.arrived, 'tts reset arrived');
  await page.locator('#setTabBar [data-set-tab="data"]').click();
  await expandDetails(page, 'accBackup');
  await page.locator('#accBackup #resetAllBtn').click();
  await page.locator('#appDialogBackdrop.show').waitFor();
  await page.locator('#appDialogConfirmBtn').click();
  await page.waitForFunction(() => !document.getElementById('settingsModal').classList.contains('show'));
  resetGate.open();
  await page.waitForTimeout(250);
  const audio = await page.evaluate(() => ({ plays: window.__audioPlays, created: window.__audioUrlsCreated, revoked: window.__audioUrlsRevoked }));
  assert.equal(audio.plays, 1);
  assert(audio.created.length >= 3);
  for (const url of audio.created.slice(1)) assert(audio.revoked.includes(url), `stale audio URL not revoked: ${url}`);
});

for (const operation of ['import', 'reset']) {
  await runCase(`${operation} authorized completion closes settings internally without unlocking PIN`, {
    fixtures: [capacitorFixture],
    scope: '真实导入/重置确认后暂停 StorageAdapter 写入；模拟后台自动锁屏；验证普通关闭拒绝及内部令牌/高度清理'
  }, async page => {
    await openSettings(page, 'data');
    await expandDetails(page, 'accInteraction');
    await page.locator('#setPrivacyPinBtn').click();
    await clickPin(page, '2468');
    await page.locator('#saveSettingsBtn').click();
    await page.locator('#settingsModal.show').waitFor({ state: 'hidden' });
    await openSettings(page, 'data');
    const payload = await page.evaluate(async operation => {
      const { runtime } = await import('/js/state.js');
      const { StorageAdapter } = await import('/js/storage.js');
      const method = operation === 'import' ? 'set' : 'remove';
      const original = StorageAdapter[method];
      const gate = new Promise(resolve => { window.__releaseReplacement = resolve; });
      window.__replacementArrived = false;
      StorageAdapter[method] = async (...args) => {
        if (!runtime.libraryMutationBusy) return original(...args);
        StorageAdapter[method] = original;
        window.__replacementArrived = true;
        await gate;
        return original(...args);
      };
      return JSON.stringify(runtime.state);
    }, operation);
    if (operation === 'import') {
      await page.setInputFiles('#importFileInput', { name: 'settings-close.json', mimeType: 'application/json', buffer: Buffer.from(payload) });
    } else {
      await expandDetails(page, 'accBackup');
      await page.locator('#accBackup #resetAllBtn').click();
    }
    await page.locator('#appDialogBackdrop.show').waitFor();
    await page.locator('#appDialogConfirmBtn').click();
    await page.waitForFunction(() => window.__replacementArrived);
    await page.evaluate(() => window.__fireCap('appStateChange', { isActive: false }));
    await page.evaluate(() => window.__advanceClock(46000));
    await page.evaluate(() => window.__fireCap('appStateChange', { isActive: true }));
    await page.locator('#privacyLockOverlay.show').waitFor();
    const token = await page.evaluate(async () => {
      const { runtime } = await import('/js/state.js');
      const { ui } = await import('/js/ui-bridge.js');
      document.querySelector('#settingsModal .modal-sheet').style.setProperty('--settings-sheet-height', '320px');
      const token = runtime.settingsSessionToken;
      return { token, result: ui.closeSettingsModal({ force: true }), after: runtime.settingsSessionToken,
        exposed: typeof ui.closeSettingsAfterLibraryReplacement };
    });
    assert.equal(token.result, false, '公共关闭不能用 force 绕过隐私锁');
    assert.equal(token.after, token.token, '普通关闭拒绝时不失效令牌');
    assert.equal(token.exposed, 'undefined', '内部收尾不暴露为普通 UI 入口');
    assert.equal(await page.locator('#settingsModal.show').count(), 1);
    assert.equal(await page.locator('#settingsModal .modal-sheet').evaluate(el => el.style.getPropertyValue('--settings-sheet-height')), '320px');
    await page.evaluate(() => window.__releaseReplacement());
    await waitForAsync(page, async () => !(await import('/js/state.js')).runtime.libraryMutationBusy);
    await page.locator('#settingsModal.show').waitFor({ state: 'hidden' });
    assert(await page.evaluate(async before => (await import('/js/state.js')).runtime.settingsSessionToken > before, token.token), '成功收尾失效设置会话');
    assert.equal(await page.locator('#settingsModal .modal-sheet').evaluate(el => el.style.getPropertyValue('--settings-sheet-height')), '');
    assert(await page.evaluate(async () => (await import('/js/ui-bridge.js')).ui.isPrivacyLocked() && document.getElementById('appShell').inert), '内部关闭不能授予解锁权限');
    assert.equal(await page.locator('#privacyLockOverlay.show').count(), 1);
  });
}

await runCase('SS-03 simulated Android back uses settings close lifecycle', {
  fixtures: [capacitorFixture],
  scope: '真实设置 UI + 模拟 Capacitor backButton 回调；另做源码静态核查，非真实 Android 设备测试'
}, async page => {
  await openSettings(page, 'data');
  await page.locator('#accAppearance > summary').click();
  await page.locator('#cfgFontSize').click();
  await page.keyboard.press('End');
  assert.equal(await page.locator('#cfgFontSize').inputValue(), '20');
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--roomi-font-size')), '20px');
  await page.evaluate(() => window.__fireCap('backButton'));
  await page.waitForFunction(() => !document.getElementById('settingsModal').classList.contains('show'));
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--roomi-font-size')), '15px');
  await openSettings(page, 'data');
  assert.equal(await page.locator('#cfgFontSize').inputValue(), '15');
  const [appSource, settingsSource] = await Promise.all([readFile(join(ROOT, 'js/app.js'), 'utf8'), readFile(join(ROOT, 'js/ui-settings.js'), 'utf8')]);
  assert(appSource.includes('ui.closeSettingsModal'));
  assert(settingsSource.includes('closeSettingsModal,'));
});

await runCase('SS-09 flush false preserves panel/drafts and defers notifications', {
  fixtures: [capacitorFixture],
  scope: '真实保存 UI；仅 IDB meta put 两次故障为内部 fixture；恢复原型后再次 UI 保存验证 true 分支'
}, async page => {
  await openSettings(page, 'data');
  await page.locator('#saveSettingsBtn').click();
  await page.waitForFunction(() => !document.getElementById('settingsModal').classList.contains('show'));
  await page.waitForFunction(() => window.__cap.notificationCancels >= 1);
  await openSettings(page, 'data');
  await expandDetails(page, 'accInteraction');
  await page.locator('#cfgDailyNotify').check();
  await page.evaluate(() => {
    window.__cap.notificationCancels = 0;
    window.__cap.notificationSchedules = 0;
    window.__originalMetaPut = IDBObjectStore.prototype.put;
    window.__remainingMetaFailures = 2;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'meta' && window.__remainingMetaFailures > 0) {
        window.__remainingMetaFailures--;
        throw new DOMException('v170 controlled save failure', 'QuotaExceededError');
      }
      return window.__originalMetaPut.apply(this, args);
    };
  });
  await page.locator('#saveSettingsBtn').click();
  await page.waitForFunction(() => !document.getElementById('saveSettingsBtn').disabled && document.getElementById('saveSettingsBtn').textContent.includes('未保存'));
  assert(await page.locator('#settingsModal.show').count());
  assert(await page.locator('#cfgDailyNotify').isChecked());
  const failed = await page.evaluate(async () => {
    const { StorageAdapter, STORE_KEY } = await import('/js/storage.js');
    const snap = await StorageAdapter.get(STORE_KEY);
    return {
      persistedDailyNotify: snap?.settings?.dailyNotify,
      cancels: window.__cap.notificationCancels,
      schedules: window.__cap.notificationSchedules,
      warning: document.getElementById('warnToastText').textContent
    };
  });
  assert.equal(failed.persistedDailyNotify, false);
  assert.equal(failed.cancels, 0);
  assert.equal(failed.schedules, 0);
  assert.match(failed.warning, /保存失败|写入失败|存储/);
  await page.evaluate(() => { IDBObjectStore.prototype.put = window.__originalMetaPut; });
  await page.locator('#saveSettingsBtn').click();
  await page.waitForFunction(() => !document.getElementById('settingsModal').classList.contains('show'));
  await page.waitForFunction(() => window.__cap.notificationSchedules === 1);
  assert.equal(await page.locator('#warnToast.show').count(), 0, '重试保存成功后清除同源的旧错误提示');
});

await runCase('SS-04 failed backup keeps all drafts uncommitted; role switch boundary', {
  scope: '设置与伴侣主页均经真实 UI；缺口令与打包失败为正常产品路径，运行态只读断言；v2 角色切换验证未保存的形象表单不落到旧角色'
}, async page => {
  await openSettings(page, 'data');
  await page.locator('#accAppearance > summary').click();
  await page.locator('#cfgFontSize').click();
  await page.keyboard.press('End');
  await page.locator('#accBackup > summary').click();
  await page.locator('#cfgAutoBackup').uncheck();
  // v2：角色形象与专属模型改由伴侣主页显式保存，不再混入设置草稿；这里先只验证设置草稿
  if (!(await page.locator('#accBackup').evaluate(el => el.open))) await page.locator('#accBackup > summary').click();
  await page.locator('#cfgBackupPassphrase').fill('');
  await page.locator('#exportDataBtn').click();
  await page.waitForFunction(() => document.getElementById('warnToastText').textContent.includes('含 Key 备份必须'));
  const afterFailure = await page.evaluate(async () => {
    const { runtime } = await import('/js/state.js');
    return { fontSize: runtime.state.settings.fontSize, autoBackup: runtime.state.settings.autoBackup };
  });
  assert.equal(afterFailure.fontSize, 15);
  assert.equal(afterFailure.autoBackup, true);
  const snapshot = async () => page.evaluate(async () => {
    const { runtime } = await import('/js/state.js');
    const character = runtime.state.characters.find(c => c.id === runtime.state.activeCharId);
    return {
      fontSize: runtime.state.settings.fontSize,
      autoBackup: runtime.state.settings.autoBackup,
      name: character.name, soulMd: character.soulMd, memoryMd: character.memoryMd,
      dailyLogs: character.dailyLogs, modelOverride: character.modelOverride
    };
  });
  const beforePackageFailure = await snapshot();
  await page.locator('#cfgBackupPassphrase').fill('Audit-package-passphrase');
  await page.evaluate(() => {
    window.__originalZip = window.fflate.zip;
    window.__originalZipSync = window.fflate.zipSync;
    const fail = () => { throw new Error('controlled package failure'); };
    window.fflate.zipSync = fail;
    window.fflate.zip = (_files, _opts, callback) => callback(new Error('controlled package failure'));
  });
  await page.locator('#exportDataBtn').click();
  await page.waitForFunction(() => document.getElementById('warnToastText').textContent.includes('controlled package failure'));
  const afterPackageFailure = await snapshot();
  assert.deepEqual(afterPackageFailure, beforePackageFailure);
  await page.evaluate(() => {
    window.fflate.zip = window.__originalZip;
    window.fflate.zipSync = window.__originalZipSync;
  });
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#exportDataBtn').click();
  const download = await downloadPromise;
  const bytes = await readFile(await download.path());
  const exported = await page.evaluate(async ({ bytes }) => {
    const backup = await import('/js/backup.js');
    const parsed = await backup.parseImportedBackupFile(new File([new Uint8Array(bytes)], 'draft.zip'));
    const decrypted = await backup.decryptBackupPayload(parsed.parsed, 'Audit-package-passphrase');
    const character = decrypted.characters.find(c => c.id === decrypted.activeCharId);
    const { runtime } = await import('/js/state.js');
    const live = runtime.state.characters.find(c => c.id === runtime.state.activeCharId);
    return {
      exportedFontSize: decrypted.settings.fontSize,
      exportedAutoBackup: decrypted.settings.autoBackup,
      exportedName: character.name, exportedSoulMd: character.soulMd,
      exportedMemoryMd: character.memoryMd, exportedOverride: character.modelOverride,
      liveName: live.name, liveSoulMd: live.soulMd, liveOverride: live.modelOverride
    };
  }, { bytes: [...bytes] });
  // v2 设置草稿不会在导出时隐式写入；导出的就是已落盘状态
  assert.equal(exported.exportedFontSize, 15);
  assert.equal(exported.exportedAutoBackup, true);
  assert.equal(exported.exportedName, beforePackageFailure.name);
  assert.equal(exported.exportedSoulMd, beforePackageFailure.soulMd);
  assert.equal(exported.exportedMemoryMd, beforePackageFailure.memoryMd);
  assert.equal(exported.exportedOverride.enabled, false);
  assert.equal(exported.liveName, beforePackageFailure.name);
  assert.equal(exported.liveSoulMd, beforePackageFailure.soulMd);
  assert.equal(exported.liveOverride.enabled, false);

  // v2 角色形象与专属模型：伴侣主页表单只有点击保存才提交；切换角色不得把未保存草稿写进旧角色
  await page.locator('#closeSettingsBtn').click();
  await openCompanionHome(page);
  const oldId = await page.evaluate(async () => (await import('/js/state.js')).runtime.state.activeCharId);
  const savedRole = await page.evaluate(async oldId => {
    const { runtime } = await import('/js/state.js');
    const character = runtime.state.characters.find(c => c.id === oldId);
    return { name: character.name, soulMd: character.soulMd, modelOverride: character.modelOverride };
  }, oldId);
  await page.locator('#companionHomeNav [data-profile-tab="appearance"]').click();
  await page.locator('#accCharAdvanced > summary').click();
  await page.locator('#cfgCharModelOverride').check();
  await page.locator('#cfgCharModelBaseUrl').fill(localA('/switch-draft-should-not-commit/v1'));
  await page.locator('#cfgCharModelApiKey').fill('switch-draft-secret');
  await page.locator('#cfgCharModelName').fill('switch-draft-model');
  await page.locator('#closeCompanionHomeBtn').click();
  await page.locator('#appDialogBackdrop.show').waitFor();
  await page.locator('#appDialogConfirmBtn').click();
  await page.locator('#companionHomeModal.show').waitFor({ state: 'hidden' });
  await openNewCharacter(page);
  assert.equal(await page.locator('#charQuickMenu.show').count(), 0, '放弃主页草稿后经菜单新建，创建时菜单已收起');
  await page.locator('#charTplPicker [data-char-tpl]').first().click();
  await waitForAsync(page, async oldId => {
    const { runtime } = await import('/js/state.js');
    return runtime.state.activeCharId !== oldId;
  }, oldId, { timeout: 10000 });
  const afterSwitch = await page.evaluate(async oldId => {
    const { runtime } = await import('/js/state.js');
    const old = runtime.state.characters.find(c => c.id === oldId);
    return {
      activeId: runtime.state.activeCharId,
      override: old.modelOverride,
      formEnabled: document.getElementById('cfgCharModelOverride').checked,
      formBaseUrl: document.getElementById('cfgCharModelBaseUrl').value,
      formModel: document.getElementById('cfgCharModelName').value
    };
  }, oldId);
  assert.notEqual(afterSwitch.activeId, oldId);
  assert.equal(afterSwitch.override.enabled, false);
  assert.equal(afterSwitch.override.baseUrl, '');
  assert.equal(afterSwitch.override.apiKey, '');
  assert.equal(afterSwitch.formEnabled, false);
  assert.equal(afterSwitch.formBaseUrl, '');
  assert.equal(afterSwitch.formModel, '');

  // 切回旧角色：表单应恢复为已保存值（空草稿），再显式保存才真正提交
  await openCompanionMenu(page);
  await page.locator('#charQuickMenu .char-quick-item:not(.active)').filter({ hasText: savedRole.name }).click();
  await waitForAsync(page, async oldId => (await import('/js/state.js')).runtime.state.activeCharId === oldId, oldId);
  await openCompanionHome(page);
  await page.locator('#companionHomeNav [data-profile-tab="appearance"]').click();
  if (!(await page.locator('#accCharAdvanced').evaluate(el => el.open))) await page.locator('#accCharAdvanced > summary').click();
  const backFields = await page.evaluate(() => ({
    title: document.getElementById('companionHomeName').textContent,
    enabled: document.getElementById('cfgCharModelOverride').checked,
    baseUrl: document.getElementById('cfgCharModelBaseUrl').value
  }));
  assert.equal(backFields.title, savedRole.name);
  assert.equal(backFields.enabled, false);
  assert.equal(backFields.baseUrl, '');
  const committedBase = localA('/committed-override/v1');
  await page.locator('#cfgCharModelOverride').check();
  await page.locator('#cfgCharModelBaseUrl').fill(committedBase);
  await page.locator('#cfgCharModelApiKey').fill('committed-secret');
  await page.locator('#cfgCharModelName').fill('committed-model');
  await page.locator('#saveCompanionAppearanceBtn').click();
  await page.waitForFunction(() => document.getElementById('profileAppearanceStatus').textContent === '已保存');
  const committed = await page.evaluate(async oldId => {
    const { runtime } = await import('/js/state.js');
    return runtime.state.characters.find(c => c.id === oldId).modelOverride;
  }, oldId);
  assert.equal(committed.enabled, true);
  assert.equal(committed.baseUrl, committedBase);
  assert.equal(committed.apiKey, 'committed-secret');
  assert.equal(committed.model, 'committed-model');
});

await runCase('forgot-password reset failure preserves library and restores reminders', {
  fixtures: [capacitorFixture],
  scope: '真实 PIN/忘记密码确认 UI；提醒为受控持久化 fixture，meta.clear 故障注入；不是自然存储失败'
}, async page => {
  await openSettings(page, 'data');
  await expandDetails(page, 'accInteraction');
  await page.locator('#setPrivacyPinBtn').click();
  await clickPin(page, '1357');
  await page.locator('#saveSettingsBtn').click();
  await page.waitForFunction(() => !document.getElementById('settingsModal').classList.contains('show'));
  await page.evaluate(async () => {
    const { runtime, flushSaveNow } = await import('/js/state.js');
    runtime.state.settings.contextNotify = true;
    runtime.state.settings.contextReminders = [{
      id: 2002, title: '忘记密码重置回滚提醒', body: '删库失败时必须保留',
      when: Date.now() + 3600000, createdAt: Date.now(), consumed: false
    }];
    await flushSaveNow({ force: true, all: true });
  });
  await page.reload({ waitUntil: 'load' });
  await page.locator('#privacyLockOverlay.show').waitFor();
  const before = await page.evaluate(async () => {
    const { runtime } = await import('/js/state.js');
    const { StorageAdapter, STORE_KEY } = await import('/js/storage.js');
    window.__forgotState = runtime.state;
    window.__forgotOriginalClear = IDBObjectStore.prototype.clear;
    return (await StorageAdapter.get(STORE_KEY)).settings.contextReminders;
  });
  await page.evaluate(() => {
    const original = window.__forgotOriginalClear;
    IDBObjectStore.prototype.clear = function (...args) {
      if (this.name === 'meta') throw new DOMException('controlled forgot reset clear failure', 'QuotaExceededError');
      return original.apply(this, args);
    };
  });
  await page.locator('#pinForgotBtn').click();
  await page.locator('#appDialogBackdrop.show').waitFor();
  await page.locator('#appDialogConfirmBtn').click();
  await page.waitForFunction(() => {
    const text = document.getElementById('pinLockHint').textContent;
    return text.includes('清空重置未能完成') && text.includes('旧提醒已恢复');
  }, null, { timeout: 10000 });
  const after = await page.evaluate(async () => {
    const { runtime } = await import('/js/state.js');
    const { StorageAdapter, STORE_KEY } = await import('/js/storage.js');
    IDBObjectStore.prototype.clear = window.__forgotOriginalClear;
    return {
      sameState: runtime.state === window.__forgotState,
      reminders: runtime.state.settings.contextReminders,
      persisted: (await StorageAdapter.get(STORE_KEY)).settings.contextReminders,
      cancels: window.__cap.notificationCancels,
      schedules: window.__cap.notificationSchedules,
      locked: document.getElementById('privacyLockOverlay').classList.contains('show'),
      appInert: document.getElementById('appShell').inert
    };
  });
  assert.equal(after.sameState, true);
  assert.deepEqual(after.reminders, before);
  assert.deepEqual(after.persisted, before);
  assert.equal(after.cancels, 0);
  assert.ok(after.schedules >= 1);
  assert.equal(after.locked, true);
  assert.equal(after.appInert, true);
});

await browser.close();
await new Promise(resolve => server.close(resolve));
const summary = { passed: results.filter(r => r.status === 'PASS').length, failed: results.filter(r => r.status === 'FAIL').length, results };
console.log(JSON.stringify({ passed: summary.passed, failed: summary.failed }, null, 2));
if (summary.failed) process.exitCode = 1;
