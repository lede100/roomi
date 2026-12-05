# Changelog v1.6.0

> 基线：`v1.5.2`（`cefc6e1`） · 版本：`1.6.0`（`STATE_VERSION = 15`）

## 并发安全与数据一致性收口
- **生成中全路径分支操作拦截（P1）**：
  - `forkBranchAtMessage()` 增加 `runtime.isBusy` 拦截与提示，防止在途回复串写到新分叉分支；
  - 长按菜单 `openPopoverForMsg()` 在生成中不放出「从此分支」；
  - 分支管理弹窗 `#openBranchModalBtn` 禁止在生成中打开，删除分支确认弹窗前后双检 `runtime.isBusy` 并弹出明确提示，消除删除/切换分支期间在途回复错落主线的问题。
- **全链路年龄字段统一归一化（P2）**：
  - 在 `state.js` 抽出并导出 `normalizeAgeInput()`，统一清除末尾多余「岁」字（`岁+`）；
  - 覆盖 `makeCharacterCard()`、主设置保存（`ui-settings.js`）、伴侣编辑与切换（`ui-settings-char.js`）以及 AI 生成角色卡解析字段，彻底消除主库存 `28岁` 而输入框回显 `28`、二次保存误触发 `personaShiftPending` 的问题。

## 交互弹窗与提示完善
- **异步确认后忙态明确提醒**：为重说、删到底、多选删除、删照片、清空记忆、AI 润色、删除角色、清空聊天、导入恢复与彻底重置补齐 `await showConfirm` 返回后的 `runtime.isBusy` 重检与 `showWarn` 提示，避免确认后静默无响应。
- **清空聊天摘要隔离收口**：`clearCurrentChatBtn` 回传角色卡状态时仅读取 `runtime.state.memorySummary || ''`，不再用输入框 `#memSummaryInput` 兜底，保持手动与自动记忆摘要严格隔离。
