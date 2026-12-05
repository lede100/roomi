# Roomi v1.5.1 双报告合审全面修复说明

> 基线：`v1.5.0`（commit `a5ed3ce`）
> 来源：外部《Roomi v1.5.0 全局代码复审清单》（静态全量复审）+《Roomi v1.5.0 冒烟测试与缺陷挖掘报告》（Playwright 真浏览器运行时探针）交叉核对合稿
> 版本：`1.5.1`（`STATE_VERSION = 15`）

---

## 一、P0 持久化与数据完整修复

| 项 | 修法 |
|---|---|
| P0-1 增量脏标记 (`dirtyHint`) 漏写小表 | 无参 `scheduleSave()` 兜底补齐 `diaries` / `moments` / `worldbook` / `groups`；同时在 `worldbook.js`、`group-chat.js`、`moments.js`、`episodes.js`、`daily-life.js`、`ui-widgets.js`、`milestones.js`、`reminders.js` 显式补全 `store` / `charId` 脏标记，常规单聊（`ui-chat.js`）维持单角色精确分片（仅写 1 个角色 + 消息分片 + `meta`） |
| P0-2 档案弹窗修改直接切角色丢改名/人设 | `switchCharacter()` 提前捕获 `prevCharId`，落盘调用 `scheduleSave({ charIds: [prevCharId, target.id] })` 双标记新旧两个角色 |

---

## 二、高优先功能与安全漏洞修复（P1）

| 项 | 修法 |
|---|---|
| `<BOARD op="widget_patch">` 失灵 + 原型污染 | `applyBoardOperations` 按指令类型校验字段（`widget_patch` 校验 `opObj.key` 而非 `opObj.text`），拦截 `__proto__` / `prototype` / `constructor` |
| 定妆参考图 (`refImage`) 闭环与备份 | `backup.js` 收集列表、`loadFromState`、`clearCurrentChatBtn`、角色卡导出/导入补齐 `refImage`；`image-gen.js` 将 `isIdentityRef` 与普通编辑区分开，保留外貌锚点与 `styleAnchor`、取消误标「原图编辑」徽标，定妆图读不到时自动降级文生图 |
| `sanitizeColorCss` 误杀渐变色 | 为 `sanitizeColorCss` 补充安全 `linear-gradient(...)` 白名单正则，恢复预设角色与调色板渐变头像，同时拦截分号/外链注入 |
| `llm-client.js` Body 读取超时 | 在 `doPost` 用 `readBodyWithDeadline` 对 `res.json()` / `res.text()` 施加剩余预算超时并主动调用 `res.__abort()`，清理 `group-chat.js` 死代码 `withTimeout` |
| 历史事件卡相关性召回被截断 | `buildEpisodeSection` 改为「最高相关召回旧卡 + 最新 1 张近期卡优先占位，剩余预算再补次新卡」，最终仍按时间正序拼接 |
| 情境提醒清理窗与 PIN 解锁闭环 | `pruneReminderStore` 保留阈值由 1h 放宽至 3h（对齐 `consumeDueRemindersForGreeting`）；冷启动 PIN 解锁回调改为走 `handleForegroundResume()` |
| 清空当前聊天未重置事件卡游标 | `clearCurrentChatBtn` 同步将 `lastExtractedMsgIndex` / `lastExtractedMsgId` / `lastExtractedAt` 归零 |
| 坏档与分片损坏真实进只读降级 | `readLegacyState` JSON 解析失败抛 `LEGACY_CORRUPT`，`readV2State` 检测到非数组消息或非法角色分片抛 `CORRUPT_V2_SHARD` 并附原快照交 `saveCorruptBackup`，由 `app.js` 统一拉起只读保护 `runtime.storageDegraded = true` |

---

## 三、残留细节与工程治理（残留-1 ~ 残留-8）

- **双引用 / 状态清理**：`resumePendingImageTasks` 清理结束后直接令 `state.messages = activeChar.messages` 保持同源引用；`deleteCharacterById` 联动清理 `runtime.pendingImgCountByChar`；删除当前激活分支切回主线时联动清理 `runtime.windowAnchorByChar` 缓存键。
- **统计刷新 & 多气泡候选 & TTS**：`maybeCompressHistory` 仅命中增量事实提炼提前返回时补调 `onStatsUpdated()`；多气泡回复通过 `turnGroupId` 与 `candidateBubbles` 整组切换重说候选，消除第 2+ 条残留气泡；`tts.js` `ephemeral: true` 试听跳过 `inflight` 并发共享避免互相 `revokeObjectURL`。
- **老隐藏槽配置可见性**：`ui-settings-model.js` 检测到 `providerProfiles` 内存在老隐藏槽（`openai` / `siliconflow` / `openrouter`）配置时自动在顶部快选条渲染可回读标签，保留现有 `custom` 槽不覆盖。
- **容错与样式收口**：`extractFirstJsonObject` 遇到前置伪 `{...}` 时向后扫描直到首个可解析 JSON；全仓库剩余 `warnToast` 独立 `setTimeout` 全部收口至 `showWarn(..., durationMs)`；`styles/main.css` 合并 `.img-lightbox` / `.lightbox-actions` / `.bubble-img-frame` 重复定义，`.chat-bg-layer` 改为仅在模糊度 `> 0` 时应用 `--roomi-wall-scale: 1.06` 缩放。
