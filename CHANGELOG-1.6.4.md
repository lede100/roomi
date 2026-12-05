# Roomi v1.6.4 更新说明

## 1. 修复后台生图切换角色/分支误停轮询（BUG-A）
- 修复 `enqueueImageTask` 内 `shouldStopTask` 向 `findMessageAcrossBranches` 传入角色对象 `char` 而非角色 ID `char.id` 的回归缺陷，切换角色或分支后后台生图任务不再被误判为「占位已删」而提前取消。

## 2. 多气泡长回复场景静默漏图彻底收口（P2-1）
- 将 `findLastChatImageInfo()` 从固定 12 条消息尾窗改为「最多回溯 6 轮用户对话、上限 36 条消息」，即使每轮连续发出 2~4 条气泡，3~6 轮内发出的「看看你」等完整 Delta 改图请求也不会因被气泡挤出窗口而静默吞图；`hotWindowActive` 仍严格保持 `turnsAgo <= 3`。

## 3. 孤儿待领图任务自动清理与 `<widget` 误判收敛（P3-1 / FINDING-B / P3-2）
- **P3-2 孤儿任务防复活**：非 ✕ 方式删除生图占位消息（单条删除 / 删到底 / 多选删除）后，轮询检测到占位消失时同步清除 `pendingImageTasks` 对应记录；冷/暖启动恢复 `resumePendingImageTasks()` 与手动重试 `retryPendingImageTask()` 也会校验占位消息是否仍存在，避免重载页面复活已删占位任务。
- **P3-1 / FINDING-B `<widget` 识别精准化**：正文举例出现 `<widget height="240">` 或 `<widget replace="主卡片">` 时不再误触发半截组件吞字；同时把内嵌于打开标签中的 `<style`/`<div`/`<script`/`<html`（如 `<widget title="天气" <div class="x">`）纳入截断检测。

## 4. 辅助清理
- `restoreMediaEntries()` 仅在 `saveMediaFromBytes()` 实际返回有效引用时计入 `restored`，持久化失败准确计入 `skipped`。
- 清理 `buildSystemPrompt()` 中未使用的 `sampleDialogue` 局部变量。
