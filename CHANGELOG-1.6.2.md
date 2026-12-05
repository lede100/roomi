# Changelog v1.6.2

> 基线：`v1.6.1`（`6c871de`） · 版本：`1.6.2`（`STATE_VERSION = 15`）

## 安全与高危缺陷修复（P0）
- **封堵 ZIP 备份导入路径穿越（P0-1）**：`js/media-store.js` 导出 `isSafeMediaId()` 严格校验媒体 ID（仅放行安全文件名，拦截 `/`、`\` 与 `..`），在 `extractMediaId()`、`saveMediaFromBytes()` 及 `js/backup.js` 的 `parseImportedBackupFile()` / `restoreMediaEntries()` 全链路拦截非法路径，防止恶意备份写穿 Android `DATA/roomi_media` 目录。
- **消除 `callLiveLLMWithRetry` 重试越界静默吞错（P0-2）**：`js/llm.js` 在重试循环中记录 `lastErr` 并在 6 次迭代耗尽后补齐兜底抛出或返回，不再在特定组合重试后隐式返回 `undefined` 掩盖真实网络/接口故障。

## 稳定性、解析与记忆链路优化（P1 + BUG-1）
- **修复存量脏年龄加载未清洗（BUG-1 / O-5）**：`js/state.js` 在 `flushActiveCharToList()`、`loadCharacterIntoRuntime()`、`normalizeState()` 统一调用 `normalizeAgeInput()` 并回写顶层 `_v = STATE_VERSION`，彻底解决历史 `'28 岁'` 存档首次保存误触发 `personaShiftPending` 的问题。
- **拍照轮 `<context_memo>` 预算解耦（P1-1）**：`js/prompt.js` 将 `needImage` 预算调整为 `2600`（`needWidget` 保持 `1400`、闲聊 `600`），避免 `[拍照]` 规范撑爆预算导致 `[记忆]` 被截成 200 字及丢失 `[语感]`/`[节奏]`。
- **非 `IMAGE` 隐藏标签兼容属性引号内 `>`（P1-2）**：`<AFFECTION>`、`<MEMORY>`、`<STATE>`、`<BOARD>` 改用引号感知属性匹配，不再在属性值的 `>` 处提前截断。
- **优化 `stripStageDirections` 单星号边界（P1-3）**：放行数学算式（如 `3 * 4 * 5 = 60`）、分辨率与字母内嵌打码词，只清理独立舞台旁白星号。
- **阻止生成中保存设置破坏流式预览（P1-4）**：`js/ui-settings.js` `$('saveSettingsBtn').onclick` 顶部拦截 `runtime.isBusy` 并提示等待，防止 `renderChat()` 重建 `chatScroll` 断开正在输出的流式节点。
- **修复双轨记忆重复写入与 `type` 丢失（P1-5）**：`js/memory.js` 摘要压缩提示词补充 `type` 并透传给 `upsertMemory()`；`js/episodes.js` 若 `windowEnd <= lastFactsMsgIndex` 则跳过重复写 `memories`，仅保留事件卡归档。
- **长对话翻页增量渲染（P1-6）**：`js/ui-chat.js`「查看更早消息」改为 `DocumentFragment` 增量前置插入新窗口区间节点，避免清空整页 DOM 重建导致的闪烁卡顿。

## 生图与移动端细节收尾（P2 / O-1 / O-2）
- **放行正文 `<widget` 普通提及（P2-1）**：`js/prompt.js` 未闭合 `<widget` 片段长度 `<= 120` 且无组件属性/HTML 特征时按正常正文保留，不再误吞后续回复。
- **首次生图轮询透传取消信号（P2-2）**：`js/image-gen.js` 为 `generateImageViaModelScope` / `generateImageViaOpenAI` 透传 `shouldStop`，清空聊天或删除角色后及时中止后台轮询。
- **兼容性与热区微调（P2-3 / P2-4 / O-1 / O-2）**：`styles/main.css` 为 `.app-shell` 补充 `height: 100vh` 回退并扩大输入栏 `.img-pick-btn` / `.send-btn` 触控热区；切群/建群及删除照片忙态提示统一为 `2800ms` 自动收起。
