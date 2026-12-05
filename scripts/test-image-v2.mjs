import assert from 'node:assert/strict';

const stores = Object.fromEntries(['meta', 'characters', 'messages', 'diaries', 'moments', 'worldbook', 'groups', 'media_blobs'].map(s => [s, new Map()]));
const request = result => {
  const req = { result, error: null };
  queueMicrotask(() => req.onsuccess?.({ target: req }));
  return req;
};
globalThis.indexedDB = {
  open() {
    const req = {};
    queueMicrotask(() => {
      req.result = {
        objectStoreNames: { contains: name => Boolean(stores[name]) },
        createObjectStore() {}, close() {},
        transaction() {
          const tx = { abort() {} };
          queueMicrotask(() => tx.oncomplete?.());
          tx.objectStore = name => {
            const map = stores[name] || new Map();
            return {
              get: key => request(map.get(key)),
              getAll: () => request([...map.values()]),
              getAllKeys: () => request([...map.keys()]),
              put(value, key) { map.set(key, structuredClone(value)); return request(key); },
              delete(key) { map.delete(key); return request(); },
              clear() { map.clear(); return request(); },
              openCursor() {
                const entries = [...map.entries()];
                const cursorReq = {};
                let i = 0;
                const step = () => queueMicrotask(() => {
                  const entry = entries[i++];
                  cursorReq.result = entry ? { key: entry[0], value: entry[1], continue: step } : null;
                  cursorReq.onsuccess?.({ target: cursorReq });
                });
                step();
                return cursorReq;
              }
            };
          };
          return tx;
        }
      };
      req.onupgradeneeded?.({ target: req });
      req.onsuccess?.({ target: req });
    });
    return req;
  }
};
const local = new Map();
globalThis.localStorage = {
  getItem: key => local.get(key) ?? null,
  setItem: (key, value) => local.set(key, String(value)),
  removeItem: key => local.delete(key), clear: () => local.clear(),
  key: index => [...local.keys()][index] ?? null,
  get length() { return local.size; }
};
function element() {
  const listeners = new Map(), classes = new Set();
  let html = '';
  return {
    value: '', textContent: '', style: {}, dataset: {}, children: [], checked: false, disabled: false,
    classList: {
      add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name),
      toggle(name, on = !classes.has(name)) { if (on) classes.add(name); else classes.delete(name); }
    },
    set innerHTML(value) { html = value; this.children = []; }, get innerHTML() { return html; },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) || []).filter(x => x !== fn)); },
    dispatch(type) {
      const event = { target: this, stopPropagation() {}, preventDefault() {} };
      for (const fn of listeners.get(type) || []) fn(event);
      this[`on${type}`]?.(event);
    },
    appendChild(child) { this.children.push(child); return child; }, insertBefore(child) { this.children.push(child); },
    querySelector: () => null, querySelectorAll: () => [], closest() { return this; },
    setAttribute() {}, removeAttribute() {}, focus() {}, remove() {}, replaceWith() {}
  };
}
const elements = new Map();
const el = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
const presets = [element()];
presets[0].dataset.imgModel = 'Tongyi-MAI/Z-Image-Turbo';
globalThis.window = globalThis;
globalThis.location = new URL('https://app.test/index.html');
globalThis.document = {
  baseURI: location.href, hidden: false, visibilityState: 'visible',
  getElementById: id => id === 'chatScroll' ? null : el(id),
  querySelector: () => null,
  querySelectorAll: selector => selector === '#imgModelPresets [data-img-model]' ? presets : [],
  createElement: element, addEventListener() {}, removeEventListener() {},
  body: element(), documentElement: element()
};
globalThis.CustomEvent = class { constructor(type, options) { this.type = type; Object.assign(this, options); } };
globalThis.FileReader = class {
  readAsDataURL(blob) {
    blob.arrayBuffer().then(buffer => {
      this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`;
      this.onload?.();
    }, () => this.onerror?.());
  }
  abort() { this.onabort?.(); }
};
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const imageUrl = `data:image/png;base64,${PNG}`;
globalThis.createImageBitmap = async blob => {
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), Buffer.from(PNG, 'base64'), '拒绝坏图');
  return { width: 1, height: 1, close() {} };
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('未配置的测试网络请求'); };
const realSetTimeout = globalThis.setTimeout;
let fastPoll = false;
globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, fastPoll && [3500, 6000].includes(ms) ? 0 : ms, ...args);

const state = await import('../js/state.js');
const image = await import('../js/image-gen.js');
const market = await import('../js/modelscope-market.js');
const { initSettingsModel } = await import('../js/ui-settings-model.js');
const { runtime, defaultState, normalizeState, flushSaveNow, cancelPendingSavesAndWait, bumpLibraryEpoch } = state;
const { getModelScopeSelectionMetadata: metadata, fillTriggerWordsForSelection: fill, invalidateModelScopeTriggerFill: invalidateFill } = market;
const response = (body, status = 200) => ({ ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) });
const deferred = () => {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
};
const until = async predicate => {
  const deadline = Date.now() + 4000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('受控操作未完成');
    await new Promise(resolve => setImmediate(resolve));
  }
};
let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}
async function fresh(provider = 'modelscope') {
  await cancelPendingSavesAndWait();
  bumpLibraryEpoch();
  const st = defaultState();
  const a = st.characters[0];
  a.id = 'a'; a.messages = []; a.branches = [];
  const b = structuredClone(a); b.id = 'b';
  st.characters = [a, b]; st.activeCharId = 'a'; st.messages = a.messages;
  Object.assign(st.settings, {
    imgProvider: provider, imgPromptLang: 'auto', imgReuseChatKey: false,
    openaiImgApiKey: 'test-key', msImgApiKey: 'test-token', imgApiKey: '',
    imgBaseUrl: 'https://image.test/v1', openaiImgModel: '', imgModel: '',
    msImgCustomModel: 'artist/global', imgMsBaseArch: 'SD_XL', imgMsTriggerWord: 'global-token'
  });
  st.pendingImageTasks = [];
  runtime.state = st; runtime.pendingImgCountByChar = new Map(); runtime.storageDegraded = false;
  return { st, a, b };
}
const placeholder = (char, id = 'photo') => char.messages.push({ id, role: 'assistant', imgPending: true, createdAt: Date.now() });
const taskRecord = (charId = 'a', extra = {}) => ({
  charId, placeholderId: 'photo', provider: 'openai', taskId: `task-${charId}`, model: 'artist/portrait',
  prompt: 'a portrait', subject: 'self', size: '1024x1024', route: 't2i',
  triggerWord: `${charId}-original`, pollUrl: `https://image.test/v1/tasks/task-${charId}`, createdAt: Date.now(), ...extra
});

try {
  await check('OpenAI 仅当前角色有模型时 ready；空白、其他角色、缺 Key 均不误判', async () => {
    const { st, a, b } = await fresh('openai');
    a.imageModel = '  portrait-model  ';
    assert.equal(image.isImageGenReady(), true);
    a.imageModel = ' '; b.imageModel = 'other-model';
    assert.equal(image.isImageGenReady(), false);
    st.settings.openaiImgModel = 'global-model';
    assert.equal(image.isImageGenReady(), true);
    st.settings.openaiImgApiKey = '';
    assert.equal(image.isImageGenReady(), false);
  });
  await check('LoRA 底模按角色/全局隔离；明确架构优先于仓库名字', async () => {
    const { st, a, b } = await fresh();
    a.imageModel = 'artist/portrait'; a.imageBaseArch = 'FLUX_1';
    b.imageModel = 'artist/flux-style'; b.imageBaseArch = 'QWEN_IMAGE_2512';
    assert.equal(image.resolveImagePromptLang(false, 'a'), 'en');
    assert.equal(image.resolveImagePromptLang(false, 'b'), 'zh');
    b.imageModel = 'artist/portrait'; b.imageBaseArch = '';
    assert.equal(image.resolveImagePromptLang(false, 'b'), 'zh', '角色不能借用全局 SD_XL');
    a.imageModel = ''; a.imageBaseArch = 'QWEN_IMAGE_2512';
    assert.equal(image.resolveImagePromptLang(false, 'a'), 'en', '全局 SD_XL 不受角色残留影响');
    st.settings.imgMsBaseArch = 'Z_IMAGE_TURBO';
    assert.equal(image.resolveImagePromptLang(false, 'a'), 'zh');
    for (const arch of ['FLUX_1', 'SD_XL', ' flux_1 ', 'FLUX_2', 'KREA_2', 'FLUX2_KLEIN_BASE_4B']) {
      st.settings.imgMsBaseArch = arch;
      assert.equal(image.resolveImagePromptLang(), 'en');
    }
    for (const arch of ['QWEN_IMAGE_2_1', 'Z_IMAGE', 'NOT_FLUX_1']) {
      st.settings.imgMsBaseArch = arch;
      assert.equal(image.resolveImagePromptLang(), 'zh');
    }
    st.settings.msImgCustomModel = ''; st.settings.imgMsBaseArch = 'SD_XL';
    st.settings.msImgPreset = 'Tongyi-MAI/Z-Image-Turbo';
    assert.equal(image.resolveImagePromptLang(), 'zh', '预设忽略残留 LoRA 架构');
    a.imageModel = 'artist/portrait'; a.imageBaseArch = 'FLUX_1';
    assert.equal(image.resolveImagePromptLang(true), 'zh');
    st.settings.imgPromptLang = 'en';
    assert.equal(image.resolveImagePromptLang(true), 'en');
    st.settings.imgPromptLang = 'zh';
    assert.equal(image.resolveImagePromptLang(), 'zh');
    st.settings.imgPromptLang = 'auto'; st.settings.imgProvider = 'openai';
    assert.equal(image.resolveImagePromptLang(), 'zh', 'OpenAI 不读取魔搭架构');
  });
  await check('广场选择返回同模型 LoRA 元数据；普通/手填/错配均清空', () => {
    const item = { repoId: 'artist/a', aigcType: 'LoRA', subVisionFoundation: ' FLUX_1 ', triggerWords: ['tok'] };
    assert.deepEqual(metadata('artist/a', item), { baseArch: 'FLUX_1', triggerWord: 'tok' });
    for (const [repo, it] of [['artist/b', item], ['artist/a', { ...item, aigcType: 'Checkpoint' }], ['artist/a', null]]) {
      assert.deepEqual(metadata(repo, it), { baseArch: '', triggerWord: '' });
    }
  });
  await check('触发词同步回填也校验角色/会话身份', () => {
    const input = { value: 'old', dataset: {} };
    fill({ repoId: 'artist/a', triggerInput: input, listItem: { triggerWords: ['new'] }, shouldCommit: () => false });
    assert.equal(input.value, 'old');
  });
  await check('异步 A→B→A 选择仅最后一次回填；普通模型不继承触发词', async () => {
    const waits = [];
    globalThis.fetch = () => { const gate = deferred(); waits.push(gate); return gate.promise; };
    const input = { value: '', dataset: {} }, model = { value: 'artist/a' };
    const first = fill({ repoId: model.value, triggerInput: input, modelInput: model });
    model.value = 'artist/b';
    const second = fill({ repoId: model.value, triggerInput: input, modelInput: model });
    model.value = 'artist/a';
    const third = fill({ repoId: model.value, triggerInput: input, modelInput: model });
    await until(() => waits.length === 3);
    waits[0].resolve(response({ TriggerWords: ['old-a'] })); await first;
    waits[1].resolve(response({ TriggerWords: ['old-b'] })); await second;
    assert.equal(input.value, '');
    waits[2].resolve(response({ TriggerWords: ['new-a'] })); await third;
    assert.equal(input.value, 'new-a');
    fill({ repoId: 'artist/a', triggerInput: input, modelInput: model, listItem: { aigcType: 'Checkpoint', triggerWords: ['wrong'] } });
    assert.equal(input.value, '');
  });
  await check('异步回填守卫取消、用户改词和角色切换', async () => {
    for (const change of ['invalidate', 'edited', 'owner']) {
      const gate = deferred(); globalThis.fetch = () => gate.promise;
      const input = { value: '', dataset: {} }; let current = true;
      const run = fill({ repoId: 'artist/a', triggerInput: input, shouldCommit: () => current });
      if (change === 'invalidate') invalidateFill(input);
      if (change === 'edited') { input.value = 'manual'; input.dataset.userEdited = '1'; }
      if (change === 'owner') current = false;
      gate.resolve(response({ TriggerWords: ['stale'] })); await run;
      assert.equal(input.value, change === 'edited' ? 'manual' : '');
    }
  });
  await check('全局设置加载/选 LoRA/改模型/预设的草稿架构闭环与 Token 链接', async () => {
    const { st } = await fresh();
    let session = 1;
    const ctx = { runtime, draft: {}, $: el, fns: {}, getSettingsSessionToken: () => session, isSettingsSessionCurrent: n => n === session };
    const ui = initSettingsModel(ctx); ui.loadFromState();
    assert.equal(ui.getMsImageBaseArch(), 'SD_XL');
    assert.equal(el('msTokenHelpLink').style.display, 'none');
    el('cfgImgApiKey').value = ' '; el('cfgImgApiKey').dispatch('input');
    assert.equal(el('msTokenHelpLink').style.display, 'inline-flex');
    el('cfgImgApiKey').value = 'test-token'; el('cfgImgApiKey').dispatch('change');
    assert.equal(el('msTokenHelpLink').style.display, 'none');
    assert.ok(!el('imgModelLabel').textContent.includes('三选一'));
    el('cfgMsCustomModel').value = 'artist/manual'; el('cfgMsCustomModel').dispatch('input');
    assert.equal(ui.getMsImageBaseArch(), ''); assert.equal(el('cfgMsTriggerWord').value, '');
    globalThis.fetch = async url => String(url).includes('/options') ? response({}) : response({ Data: { Models: [{
      Path: 'artist', Name: 'selected', SupportInference: 'txt2img', AigcType: 'LoRA', SubVisionFoundation: 'FLUX_1', TriggerWords: ['selected-token']
    }] } });
    el('openMsMarketBtn').dispatch('click');
    await until(() => el('msMarketList').children.length === 1);
    el('msMarketList').children[0].dispatch('click');
    assert.equal(ui.getMsImageBaseArch(), 'FLUX_1'); assert.equal(el('cfgMsTriggerWord').value, 'selected-token');
    assert.equal(st.settings.imgMsBaseArch, 'SD_XL', '未保存前不改持久态');
    // ui-settings 总控需接入的保存接口。
    st.settings.imgMsBaseArch = ui.getMsImageBaseArch();
    assert.equal(st.settings.imgMsBaseArch, 'FLUX_1');
    presets[0].dispatch('click');
    assert.equal(ui.getMsImageBaseArch(), ''); assert.equal(el('cfgMsTriggerWord').value, '');
    el('openMsMarketBtn').dispatch('click');
    await until(() => el('msMarketList').children.length === 1);
    session++;
    el('msMarketList').children[0].dispatch('click');
    assert.equal(el('cfgMsCustomModel').value, '', '旧会话广场不能修改新草稿');
    ui.invalidateOperations();
  });
  await check('upsert 快照保存及同任务更新；不同任务/角色不能继承旧词', async () => {
    const { st, a, b } = await fresh('openai'); placeholder(a); placeholder(b);
    image.upsertPendingImageTask(taskRecord());
    const update = taskRecord(); delete update.triggerWord;
    assert.equal(image.upsertPendingImageTask(update).triggerWord, 'a-original');
    assert.equal(image.upsertPendingImageTask({ ...update, taskId: 'replacement' }).triggerWord, '');
    image.upsertPendingImageTask(taskRecord('b'));
    assert.equal(st.pendingImageTasks.length, 2);
    assert.equal(st.pendingImageTasks.find(t => t.charId === 'b').triggerWord, 'b-original');
    await flushSaveNow({ force: true });
    assert.equal(stores.meta.get('root_v2').pendingImageTasks.find(t => t.charId === 'b').triggerWord, 'b-original');
    image.discardPendingImageTask('a', 'photo');
    assert.equal(st.pendingImageTasks.length, 1); assert.equal(b.messages.length, 1);
  });
  for (const provider of ['openai', 'modelscope']) {
    for (const globalLora of provider === 'modelscope' ? [false, true] : [false]) {
      await check(`${provider}${globalLora ? ' 全局' : ' 角色'} 异步占位→落盘→重启→切角色领取保留原词`, async () => {
        const { st, a } = await fresh(provider); placeholder(a);
        a.imageModel = globalLora ? '' : 'artist/portrait'; a.imageTriggerWord = 'portrait-token';
        const expected = globalLora ? 'global-token' : 'portrait-token';
        let submitted = null;
        globalThis.fetch = async (_url, opts) => {
          if (opts?.method === 'POST') {
            submitted = JSON.parse(opts.body);
            // OpenAI 首包就有 task_id 与坏图，onMeta 尚未来得及调用。
            return response(provider === 'openai' ? { task_id: 'remote-task', data: [{ b64_json: 'YmFk' }] } : { task_id: 'remote-task' });
          }
          return response({ task_status: 'SUCCEED', output_images: ['data:image/png;base64,YmFk'] });
        };
        fastPoll = true;
        image.enqueueImageTask({ charId: 'a', placeholderId: 'photo', prompt: 'a portrait', subject: 'self', size: '1024x1024' });
        await until(() => runtime.pendingImgCountByChar.get('a') === 0);
        fastPoll = false;
        assert.ok(submitted.prompt.startsWith(`${expected},`));
        assert.equal(st.pendingImageTasks[0]?.triggerWord, expected);
        assert.equal(st.messages[0].imgStalled, true);
        await flushSaveNow({ force: true });
        assert.equal(stores.meta.get('root_v2').pendingImageTasks[0].triggerWord, expected);
        await cancelPendingSavesAndWait(); bumpLibraryEpoch();
        runtime.state = normalizeState(JSON.parse(JSON.stringify(st)));
        const restored = runtime.state;
        restored.settings.imgMsTriggerWord = 'new-global';
        const owner = restored.characters.find(c => c.id === 'a'); owner.imageTriggerWord = 'new-a';
        const other = restored.characters.find(c => c.id === 'b'); other.imageTriggerWord = 'wrong-b';
        restored.activeCharId = 'b'; restored.messages = other.messages;
        globalThis.fetch = async () => response(provider === 'openai' ? { b64_json: PNG } : { task_status: 'SUCCEED', output_images: [imageUrl] });
        assert.equal(await image.retryPendingImageTask('a', 'photo', true), true);
        assert.equal(owner.messages[0].imgTriggerWord, expected);
        assert.ok(owner.messages[0].image.startsWith('media:'));
        assert.equal(restored.pendingImageTasks.length, 0); assert.equal(other.messages.length, 0);
      });
    }
  }
  await check('OpenAI 轮询 URL 更新不能抹掉触发词', async () => {
    const { a } = await fresh('openai'); placeholder(a);
    a.imageModel = 'artist/portrait'; a.imageTriggerWord = 'tok';
    globalThis.fetch = async (_url, opts) => response(opts?.method === 'POST' ? { task_id: 'async' } : { status: 'succeeded', b64_json: 'YmFk' });
    fastPoll = true;
    image.enqueueImageTask({ charId: 'a', placeholderId: 'photo', prompt: 'portrait' });
    await until(() => runtime.pendingImgCountByChar.get('a') === 0); fastPoll = false;
    assert.equal(runtime.state.pendingImageTasks[0].triggerWord, 'tok');
  });
  await check('恢复旧任务缺词不猜当前配置；改图/定妆参考图强制空触发词', async () => {
    for (const options of [{ triggerWord: undefined }, { isEdit: true }, { route: 'identity_ref' }]) {
      const { a } = await fresh('openai'); placeholder(a);
      image.upsertPendingImageTask(taskRecord('a', options));
      a.imageTriggerWord = 'must-not-inherit';
      globalThis.fetch = async () => response({ b64_json: PNG });
      assert.equal(await image.retryPendingImageTask('a', 'photo', true), true);
      assert.equal(a.messages[0].imgTriggerWord, undefined);
    }
  });
  await check('同占位 ID 的两个角色并发领取互不串词/互删任务', async () => {
    const { st, a, b } = await fresh('openai'); placeholder(a); placeholder(b);
    image.upsertPendingImageTask(taskRecord('a')); image.upsertPendingImageTask(taskRecord('b'));
    globalThis.fetch = async () => response({ b64_json: PNG });
    assert.deepEqual(await Promise.all([image.retryPendingImageTask('a', 'photo', true), image.retryPendingImageTask('b', 'photo', true)]), [true, true]);
    assert.equal(a.messages[0].imgTriggerWord, 'a-original'); assert.equal(b.messages[0].imgTriggerWord, 'b-original');
    assert.equal(st.pendingImageTasks.length, 0);
  });
  await check('错误角色、替换任务、换库的旧结果不能回写触发词', async () => {
    for (const reason of ['task', 'state', 'epoch', 'char']) {
      const { st, a } = await fresh('openai'); placeholder(a);
      const record = image.upsertPendingImageTask(taskRecord());
      assert.equal(await image.retryPendingImageTask('b', 'photo', true), false);
      const gate = deferred(); let requested = false;
      globalThis.fetch = () => { requested = true; return gate.promise; };
      const run = image.retryPendingImageTask('a', 'photo', true);
      await until(() => requested);
      if (reason === 'task') st.pendingImageTasks[0] = { ...record, taskId: 'new', triggerWord: 'new-token' };
      if (reason === 'state') runtime.state = structuredClone(st);
      if (reason === 'epoch') bumpLibraryEpoch();
      if (reason === 'char') record.charId = 'b';
      gate.resolve(response({ b64_json: PNG }));
      assert.equal(await run, false);
      assert.equal(runtime.state.characters[0].messages[0].imgTriggerWord, undefined);
      assert.equal(runtime.state.pendingImageTasks.length, 1);
    }
  });
  await check('cold resume 自动领取原任务；跨分支副本保留同词且互不共享对象', async () => {
    const { a } = await fresh('openai'); placeholder(a);
    a.branches = [{ id: 'branch', messages: [{ ...a.messages[0] }] }]; a.activeBranchId = 'main';
    a.branches.unshift({ id: 'main', messages: a.messages });
    image.upsertPendingImageTask(taskRecord());
    globalThis.fetch = async () => response({ b64_json: PNG });
    await image.resumePendingImageTasks(true);
    await until(() => runtime.state.pendingImageTasks.length === 0);
    assert.equal(a.messages[0].imgTriggerWord, 'a-original');
    assert.equal(a.branches[1].messages[0].imgTriggerWord, 'a-original');
    assert.notEqual(a.messages[0], a.branches[1].messages[0]);
  });
  await check('cold resume 无角色旧任务只认唯一占位归属，不猜活跃角色', async () => {
    const { st, a, b } = await fresh('openai'); placeholder(a);
    st.activeCharId = 'b'; st.messages = b.messages;
    st.pendingImageTasks = [taskRecord('', { triggerWord: 'legacy' })];
    globalThis.fetch = async () => response({ b64_json: PNG });
    await image.resumePendingImageTasks(true);
    await until(() => st.pendingImageTasks.length === 0);
    assert.equal(a.messages[0].imgTriggerWord, 'legacy'); assert.equal(b.messages.length, 0);
  });
  await check('网络失败保留待恢复词，终态错误清理；兼容缓存不受元数据修改影响', async () => {
    const { st, a } = await fresh('openai'); placeholder(a);
    image.upsertPendingImageTask(taskRecord());
    state.updateImgCompatEntry('https://image.test/v1', 'artist/portrait', { noResponseFormat: true, noEditSize: true });
    const cacheBefore = structuredClone(state.getImgCompatEntry('https://image.test/v1', 'artist/portrait'));
    globalThis.fetch = async () => { throw new TypeError('controlled offline'); };
    assert.equal(await image.retryPendingImageTask('a', 'photo', true), false);
    assert.equal(st.pendingImageTasks[0].triggerWord, 'a-original'); assert.equal(a.messages[0].imgStalled, true);
    assert.deepEqual(state.getImgCompatEntry('https://image.test/v1', 'artist/portrait'), cacheBefore);
    globalThis.fetch = async () => response({ error: 'unauthorized' }, 401);
    assert.equal(await image.retryPendingImageTask('a', 'photo', true), false);
    assert.equal(st.pendingImageTasks.length, 0); assert.equal(a.messages.length, 0);
  });
  await check('兼容缓存命中仍保留触发词，按模型/端点隔离且不重复加词', async () => {
    const { st, a } = await fresh('openai');
    a.imageModel = 'artist/portrait'; a.imageTriggerWord = 'portrait-token';
    const bodies = [];
    globalThis.fetch = async (_url, opts) => {
      bodies.push(JSON.parse(opts.body));
      return bodies.length === 1 ? response({ error: 'unknown response_format' }, 400) : response({ b64_json: PNG });
    };
    assert.equal(await image.generateImageViaOpenAI({ charId: 'a', prompt: 'a portrait' }), imageUrl);
    assert.equal(bodies[0].response_format, 'b64_json'); assert.equal(bodies[1].response_format, undefined);
    assert.equal(state.getImgCompatEntry(st.settings.imgBaseUrl, a.imageModel).noResponseFormat, true);
    await image.generateImageViaOpenAI({ charId: 'a', prompt: 'portrait-token, a portrait' });
    assert.equal(bodies[2].response_format, undefined);
    assert.equal(bodies[2].prompt, 'portrait-token, a portrait');
    a.imageModel = 'artist/other';
    await image.generateImageViaOpenAI({ charId: 'a', prompt: 'portrait' });
    assert.equal(bodies[3].response_format, 'b64_json');
    a.imageModel = 'artist/portrait'; st.settings.imgBaseUrl = 'https://another.test/v1';
    await image.generateImageViaOpenAI({ charId: 'a', prompt: 'portrait' });
    assert.equal(bodies[4].response_format, 'b64_json');
  });
  await check('Delta 改图与缓存 JSON 回退始终携带原图，不注入 LoRA 触发词', async () => {
    const { st, a } = await fresh('openai');
    a.imageModel = 'artist/lora'; a.imageTriggerWord = 'not-for-edits';
    st.settings.imgEditModel = 'edit-model';
    const delta = '只把衬衫换成紫色，保持人物五官和背景不变';
    const calls = []; const meta = [];
    globalThis.fetch = async (url, opts) => {
      calls.push({ url, body: opts.body });
      return response(String(url).endsWith('/edits') ? { error: 'not found' } : { b64_json: PNG }, String(url).endsWith('/edits') ? 404 : 200);
    };
    await image.generateImageViaOpenAI({ charId: 'a', refImg: imageUrl, prompt: delta, onMeta: x => meta.push(x) });
    assert.equal(calls[0].body.get('prompt'), delta); assert.ok(calls[0].body.get('image') instanceof Blob);
    const fallback = JSON.parse(calls[1].body);
    assert.equal(fallback.prompt, delta); assert.equal(fallback.image_url, imageUrl); assert.equal(fallback.model, 'edit-model');
    assert.equal(meta[0].triggerWord, ''); assert.equal(meta[0].isEdit, true);
    assert.equal(state.getImgCompatEntry(st.settings.imgBaseUrl, 'edit-model').editsUseJsonFallback, true);
    await image.generateImageViaOpenAI({ charId: 'a', refImg: imageUrl, prompt: delta });
    assert.equal(calls.length, 3); assert.ok(String(calls[2].url).endsWith('/generations'));
    assert.equal(JSON.parse(calls[2].body).image_url, imageUrl);
  });
  await check('缓存 JSON 改图取消/超时不删除兼容键，也不再探测 edits', async () => {
    for (const reason of ['cancel', 'timeout']) {
      const { st } = await fresh('openai');
      st.settings.imgEditModel = 'edit-model';
      state.updateImgCompatEntry(st.settings.imgBaseUrl, 'edit-model', { editsUseJsonFallback: true, noEditSize: true });
      const before = structuredClone(state.getImgCompatEntry(st.settings.imgBaseUrl, 'edit-model'));
      const gate = deferred(), controller = new AbortController(), urls = [];
      const realNow = Date.now;
      const deadlineAt = realNow() + 5000;
      globalThis.fetch = (url) => { urls.push(String(url)); return gate.promise; };
      const run = image.generateImageViaOpenAI({ charId: 'a', refImg: imageUrl, prompt: '只修改衣服', signal: controller.signal, deadlineAt });
      const outcome = run.then(value => ({ value }), error => ({ error }));
      try {
        await until(() => urls.length === 1);
        if (reason === 'cancel') controller.abort();
        else Date.now = () => deadlineAt + 1;
        gate.resolve(response({ b64_json: PNG }));
        const { error } = await outcome;
        assert.equal(reason === 'cancel' ? error?.isCancelled : error?.isTimeout, true);
        assert.deepEqual(state.getImgCompatEntry(st.settings.imgBaseUrl, 'edit-model'), before);
        assert.equal(urls.length, 1); assert.ok(urls[0].endsWith('/generations'));
      } finally { Date.now = realNow; }
    }
  });
  await check('旧库缓存 JSON 改图被换库取消时保留新库同键缓存', async () => {
    const { st, a } = await fresh('openai'); placeholder(a);
    st.settings.imgEditModel = 'edit-model';
    state.updateImgCompatEntry(st.settings.imgBaseUrl, 'edit-model', { editsUseJsonFallback: true });
    const gate = deferred(); let requests = 0, networkSignal;
    globalThis.fetch = (_url, opts) => { requests++; networkSignal = opts.signal; return gate.promise; };
    image.enqueueImageTask({ charId: 'a', placeholderId: 'photo', refImg: imageUrl, prompt: '只修改衣服' });
    await until(() => Boolean(networkSignal));
    runtime.state = structuredClone(st);
    state.updateImgCompatEntry(st.settings.imgBaseUrl, 'edit-model', { editsUseJsonFallback: true, noEditSize: true, noResponseFormat: true });
    const before = structuredClone(state.getImgCompatEntry(st.settings.imgBaseUrl, 'edit-model'));
    bumpLibraryEpoch();
    gate.resolve(response({ b64_json: PNG }));
    await until(() => runtime.pendingImgCountByChar.get('a') === 0);
    assert.equal(networkSignal.aborted, true);
    assert.equal(requests, 1);
    assert.deepEqual(state.getImgCompatEntry(st.settings.imgBaseUrl, 'edit-model'), before);
    assert.equal(runtime.state.messages[0].imgPending, true);
  });
  await check('定妆图尊重角色→全局显式 LoRA/Qwen 覆盖，默认自动挂载且主动改图不受限', async () => {
    const qwen = 'Qwen/Qwen-Image-2.1';
    fastPoll = true;
    try {
      for (const charModel of ['', 'artist/character-lora', qwen]) {
        for (const globalModel of ['', 'artist/global-lora', qwen]) {
          for (const explicitRef of [false, true]) {
            const { st, a } = await fresh(); placeholder(a);
            a.imageModel = ` ${charModel} `; a.imageTriggerWord = 'character-token'; a.refImage = imageUrl;
            st.settings.msImgCustomModel = ` ${globalModel} `;
            st.settings.msImgPreset = 'Tongyi-MAI/Z-Image-Turbo';
            const bodies = [];
            globalThis.fetch = async (_url, opts) => {
              if (opts?.method === 'POST') { bodies.push(JSON.parse(opts.body)); return response({ task_id: 'identity-matrix' }); }
              return response({ task_status: 'SUCCEED', output_images: [imageUrl] });
            };
            image.enqueueImageTask({ charId: 'a', placeholderId: 'photo', prompt: '窗边肖像', subject: 'self',
              ...(explicitRef ? { refImg: imageUrl, isDeltaPrompt: true } : {}) });
            await until(() => runtime.pendingImgCountByChar.get('a') === 0);
            const effective = charModel || globalModel;
            const usesRef = explicitRef || !effective || effective === qwen;
            const expectedTrigger = usesRef ? '' : charModel ? 'character-token' : 'global-token';
            const label = JSON.stringify({ charModel, globalModel, explicitRef });
            assert.equal(bodies.length, 1, label);
            assert.equal(bodies[0].model, usesRef ? qwen : effective, label);
            assert.deepEqual(bodies[0].image_url, usesRef ? [imageUrl] : undefined, label);
            if (expectedTrigger) assert.ok(bodies[0].prompt.startsWith(`${expectedTrigger},`), label);
            else assert.doesNotMatch(bodies[0].prompt, /character-token|global-token/, label);
            assert.equal(a.messages[0].imgTriggerWord || '', expectedTrigger, label);
            assert.equal(a.messages[0].imgModel, usesRef ? qwen : effective, label);
            assert.equal(a.messages[0].imgRoute, explicitRef ? 'modelscope_edit' : usesRef ? 'identity_ref' : 't2i', label);
            assert.equal(Boolean(a.messages[0].imgIsEdit), explicitRef, label);
          }
        }
      }
    } finally { fastPoll = false; }
  });
  await check('网络故障不污染文生图兼容缓存，取消旧登记不能写入新库', async () => {
    const { a } = await fresh('openai'); placeholder(a); a.imageModel = 'artist/portrait';
    globalThis.fetch = async () => { throw new TypeError('controlled offline'); };
    await assert.rejects(image.generateImageViaOpenAI({ charId: 'a', prompt: 'portrait' }));
    assert.equal(state.getImgCompatEntry('https://image.test/v1', a.imageModel), null);
    const gate = deferred(); let requested = false;
    globalThis.fetch = () => { requested = true; return gate.promise; };
    image.enqueueImageTask({ charId: 'a', placeholderId: 'photo', prompt: 'portrait' });
    await until(() => requested);
    runtime.state = structuredClone(runtime.state);
    gate.resolve(response({ task_id: 'old-task', b64_json: PNG }));
    await until(() => runtime.pendingImgCountByChar.get('a') === 0);
    assert.equal(runtime.state.pendingImageTasks.length, 0); assert.equal(runtime.state.messages[0].imgPending, true);
  });
  await check('无归属旧任务在两个角色有同 ID 占位时不猜测恢复', async () => {
    const { st, a, b } = await fresh('openai'); placeholder(a); placeholder(b);
    st.pendingImageTasks = [taskRecord('')];
    let requests = 0; globalThis.fetch = async () => { requests++; return response({ b64_json: PNG }); };
    await image.resumePendingImageTasks(true);
    assert.equal(requests, 0); assert.equal(st.pendingImageTasks.length, 0);
    assert.equal(a.messages.length, 0); assert.equal(b.messages.length, 0);
  });
  console.log(`\n${passed} image-v2 checks passed`);
} finally {
  fastPoll = false;
  await cancelPendingSavesAndWait();
  globalThis.setTimeout = realSetTimeout;
  globalThis.fetch = originalFetch;
}
