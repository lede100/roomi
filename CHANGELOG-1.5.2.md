# Changelog v1.5.2

## 稳定性与持久化修复（静态复审 + 动态复测）
- **强制落盘保底（P1-1）**：`flushSaveNow({ force: true })` 调用 `consumeDirtyHint(all, force)` 时强制包含当前活跃角色分片，避免仅标脏其他状态后点击「保存设置」或「重生成」遗漏当前角色数据；设置保存按钮改为 `flushSaveNow({ force: true, all: true })`，私聊重生成补齐 `markStateDirty({ charId: targetCharId })` 与 `flushSaveNow({ force: true })`。
- **单聊重生成与候选边界（P1-2 / 报错防混入）**：`regenerateFromMessage()` 严格限定只截取本轮截止到下一条 `user`/`event` 的非报错 AI 回复（排除 `m.isError`）组装历史候选组，不再把后续轮次回复或网络报错文案混入 `1 / N` 候选（若后方存在后续对话，确认继续后仍按弹窗提示同步清除）。
- **长期记忆摘要防覆盖（P1-3 / P1-4）**：移除 `applySettingsToUI()` 中将共享 `#memSummaryInput` 写回全局 `runtime.state.memorySummary` 的旧逻辑，并修正角色编辑/档案弹窗中手动修改「近期印象」同步覆写 `memorySummary` 的问题，确保「恢复自动」可真实还原自动摘要。
- **前后台切回安全拦截（P1-4）**：`handleForegroundResume()` 在拉取到期轻关心提醒前先行判断 `runtime.isBusy || runtime.state.activeGroupId`，防止并发输出与群聊状态被私聊轻关心抢占。
- **重置所有数据解除降级锁（动态复测 P1）**：`resetAllBtn` 清空存档并重建默认角色时同步重置 `runtime.storageDegraded = false` 与 `window.__roomiCorruptNotice = false`，恢复正常读写而不需重启。
- **流式 Body 超时语义修正（动态复测 P2）**：`readBodyWithDeadline()` 采用单一截止时间 `deadlineAt`，先 `reject(TimeoutError)` 再调用 `resObj?.__abort?.()`，确保流挂起时稳定抛 `TimeoutError`（`isTimeout = true`）而非被提前中止覆写成 `AbortError`。
- **生图身份参考图路由标识（P2-1）**：`enqueueImageTask()` 对定妆照参考生图显式标注 `route: 'identity_ref'`，气泡元信息 `describeImageMeta()` 展示为「定妆参考」。
- **媒体抽离覆盖定妆参考图（P2-2）**：`extractAllInlineDataUrlsToMedia()` 增加 `settings.refImage` 与角色 `refImage` 的内联 DataURL 转存，消除大体积 Base64 残留。
- **群聊手动点名记忆触发（P2-3）**：`groupNextSpeakerBtn` 的 `finally` 收尾同步触发 `maybeRememberGroupFun(grp)`。
- **损坏备份容量封顶（动态观测 #4）**：`saveCorruptBackup()` 在写入新损坏备份后自动修剪 `corrupt_backup_*`（IndexedDB 与 localStorage），各自仅保留最近 3 份。

## 交互与 UI 视觉重构（v1.5.2）
- **应用内定制弹窗（`js/ui-dialog.js`）**：新增 `#appDialogBackdrop` 与 `showConfirm` / `showPrompt` / `closeActiveDialog`，全面替换全部 19 处浏览器原生 `confirm()` / `prompt()`，自动适配 4 套主题并接入 Android 硬件返回键关闭。
- **线性 SVG 图标库（`js/ui-icons.js`）**：统一聊天长按菜单、头像操作、记忆宫格与折叠面板箭头为 1.85px 单色线性 SVG，清理设置页/JS 动态提示中的冗余 Emoji。
- **长按操作菜单升级**：私聊与群聊气泡长按菜单升级为 4 列自适应宫格（`grid-template-columns: repeat(4, minmax(56px, 1fr))`），沿用气泡矩形智能避让定位，按钮点击维持同步用户手势链执行（确保复制、聚焦与语音播放不受 WebView 手势超时限制）。
- **表单控件重塑**：为 `.toggle-row` 复选框定制 iOS 胶囊开关（整行改用 `<label>` 支持全局点按），重绘 `.slider-field input[type="range"]` 进度轨道（`--pct` 实时同步且修正 `.acc-body` 规则覆盖）与滑块，统一下拉框 `<select>`、无拖拽多行输入框及年龄输入框固定 `78px` 宽度 +「岁」尾注（避免挤塌角色昵称框，经 `normalizeAgeInput` 统一全部建角/保存/导入/编辑路径去除末尾重复「岁」），补全 `#charBar` 横滑渐隐遮罩与 `.model-subtabs` 下划线导航。
- **交互细节与并发安全加固**：`backButton` 优先响应 `#appDialogBackdrop` 关闭；大图 `Escape` 避让确认弹窗；解散当前发言小群先停流式回复；回复生成中全路径拦截分叉/打开分支弹窗/删除分支（防在途回复串分支）；全部异步弹窗确认后重检 `runtime.isBusy` 并给予 `showWarn` 提示（含导出/导入恢复、删消息、删角色、清空/重置）；重置所有数据后同步复位页面与聊天区滚动位置。
- **四主题兼容与动效减敏**：全套新组件遵循 `--surface-elevated` / `--bg-sub` / `--border` 等主题变量并兼容 `deepseek` / `claude` / `glass-light` / `glass-dark`；`@media (prefers-reduced-motion: reduce)` 按需精确停用过渡动效。
