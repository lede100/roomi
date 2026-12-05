# Changelog v1.6.1

> 基线：`v1.6.0`（`fd60538`） · 版本：`1.6.1`（`STATE_VERSION = 15`）

## 真机 UI 与视口体验修复
- **彻底解决设置页唤起键盘后整页上移 28px**：
  - `styles/main.css` 为所有 `.modal-backdrop` 增加 `overflow: hidden`，切断关闭态 `.modal-sheet`（`translateY(28px)`）向外撑出 `#appShell` 溢出的源头；
  - `js/ui-settings.js` 移除会向祖先冒泡滚动的原生 `scrollIntoView`，改为 `scrollWithinContainer()` 仅在内层 `.settings-scroll-body` 中居中/对齐聚焦输入框与展开抽屉，并在关闭设置弹窗时清焦点复位 `#appShell` 滚动偏移；
  - `js/app.js` 去掉 `isKeyboardLikelyOpen()` 中将 `vv.offsetTop > 0` 视作键盘开启的自锁条件，新增 `#appShell` `scroll` 立即归零与收键盘 `resetAppShellScroll()` 兜底。
- **修复浅色主题顶部状态栏白字看不清**：在 `package.json`（及 `package-lock.json`）补齐 `"@capacitor/status-bar": "^7.0.0"` 原生依赖，使暖纸张 / 清茶绿 / 奶油玫瑰等浅色主题切换与冷启动时的 `StatusBar.setStyle({ style: 'LIGHT' })` 真实生效，显示深色图标与时间文字。
- **修复自定义头像右下角绿点被裁切**：`styles/main.css` 将 `.avatar.has-img` 从 `overflow: hidden` 规则中拆出（由 `.avatar img` 自身圆角裁切图片），保住右下角 `.avatar::after` 在线圆点完整显示。
- **隐藏 0 小组件时的冗余数字徽标**：`index.html`、`js/ui-widgets.js`、`js/ui-chat.js` 在小组件数量为 `0` 时置空 `#widgetCount`，配合 `.tab-count:empty { display: none; }` 自动隐藏空白胶囊。

## `v1.6.0` 复测报告观察项收口（N1 ~ N5）
- **AI 润色并发守卫（N1）**：`js/ui-settings-char.js` 的 `aiPersonaBtn.onclick` 在最顶部拦截 `runtime.isBusy`，空草稿路径也不再在生成中发并发请求。
- **生成中点击即时提示与防静默（N2 / N5）**：为「重说 / 删到底 / 删除单条 / 清空聊天 / 彻底重置 / 清空记忆 / 删除角色」的前置 `runtime.isBusy` 拦截补齐明确的 `showWarn(..., false, null, 2800)` 自动收起提示；同步将全部新增忙态 `showWarn` 统一改为 `2800ms` 自动消失。
- **档案弹窗异步确认后重检（N3）**：`js/ui-char-archive.js` 中「清空场景状态」「删除世界观条目」「清理自动语感样本」在 `await showConfirm` 后补齐 `runtime.isBusy` 守卫与提示。
- **带空格年龄归一化干净（N4）**：`js/state.js` 的 `normalizeAgeInput()` 末尾追加 `.trim()`，去除如 `'28 岁'` 去字后残留的尾随空格。
