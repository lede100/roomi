# Roomi v1.6.9 更新说明

本版按 P0 → P1 → P2 优先级集中修复真机生图吞图、动态上下文截断、备份密钥端点隔离、Android 媒体降级读取及多处状态/生命周期边界问题，不改变存储 schema 与备份格式契约。

## 1. P0 · 生图吞图根治与严重缺陷修复
- **历史照片格式去方括号化**：生图就绪时，`formatMessageForModel()` 改用 `<IMAGE mode="t2i|edit" ... />` 表达历史照片，不再向模型示范 `[你刚才发给对方一张照片：…]`；`detectPromptIntents()` 同步剥离历史 `<IMAGE .../>` 防反复误触发。
- **静态提示词常驻极简 `<IMAGE>` 语法**：`buildSystemPrompt()` 末尾在生图就绪时常驻 1 行静态 `<IMAGE>` 说明，保持同设置下逐字节稳定。
- **放宽拍照意图与多图兜底**：`PHOTO_INTENT_RE` 支持「再拍两张」「多拍几张」「拍张照」等表达，热窗补充接续看图短语；`echoedPhotoDescs` 支持最多 3 张恢复并消除双层 `基于参考图` / `Edit the reference image` 前缀套娃。
- **提示条层级与动态预算**：`.warn-toast` 提升至 `position: fixed; z-index: 1600;`；常规轮动态预算升至 `1100`，优先保留 `specialCue`、世界书、`[语感]` 与 `[节奏]`。
- **密钥隔离与原生媒体回退**：备份恢复改用 `inheritedChatKey` 精准拦截跨端点复用，`getImageApiKey('openai')` 复用主 Key 前校验同源；`resolveMediaSrc()` 原生分支先 `fs.stat()` 再 `getUri()`，缺失时直接回退 IDB。

## 2. P1 · 滑窗锚点、草稿隔离与异步竞态修复
- **滑窗锚点边界**：删除/删到底/重说清理 `windowAnchorByChar`；`buildConversationHistory()` 超限推进至剩余 `<= 0.82 * limit` 与 `0.82 * maxMsgs`，413 减半重试等临时预算不回写锚点。
- **设置实时预览解耦**：拆分 `previewTypographyAndWallpaperFromControls()`，未保存关闭设置时还原 CSS 变量；`readSettingsV1Controls()` 移至隐私锁 4 位密码校验之后。
- **群聊态隔离**：日记「聊聊这篇」与小组件报错「让 TA 修好」触发前先退出群聊；`sendUserSticker()` 补齐 `pendingBurstMeta`，切群/建群前取消待发合并队列。
- **异步回调与图注**：日记与动态评论补齐 `libraryEpoch` / 存活校验；`describeUserImage()` 跳过已知非视觉模型，并传入 `disableThinking` 与 `stripThinkingTags()` 清洗。

## 3. P2 · 体验与工程边界打磨
- 便利贴「聊聊」改用延迟 `focus({ preventScroll: true })` 防切页视口上移。
- 导入恢复与彻底重置补齐界面变量、日记/动态视图、白噪音、语音复位与系统提醒重建。
- `Promise.race` 超时后统一吞掉原读取 Promise 取消异常，避免触发 `unhandledrejection`。
- 补充对话测通 JSON `choices` 校验、`#charArchiveModal` 滚动布局、候选切换防忙守卫、冷启动迁移判定、`moments[].image` 内联媒体转换及 `resolveFactsCursor` 游标读取。
