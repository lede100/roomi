# Changelog v1.6.3

> 基线：`v1.6.2`（`12f790d`） · 版本：`1.6.3`（`STATE_VERSION = 15`）

## 实机反馈关键修复
- **修复「看看你」等超过 3 轮的合法改图标签被静默吞图**：
  - 对齐 `findLastChatImageInfo()` 12 条消息注入窗口与 `parseAssistantOutput()` 解析门控：当近期存在历史照片且模型严格按规范输出完整 Delta 标签（`mode="edit"` + `change` + `keep`），只要处于热窗、命中拍照意图（`PHOTO_INTENT_RE`）或开启主动配图且非纯夸赞，一律放行 `ref="last"` 正常合成改图指令；
  - 新增完整 Delta 降级兜底：即使因重拍否决清除 `ref`，只要 `change` + `keep` 齐全且非纯夸赞，自动合成文生图 `prompt` 兜底出图，不再静默丢弃。
- **修复 Few-Shot 口吻示范与真实聊天历史串台**：
  - 将 `sampleDialogue` 与收藏口吻样本由消息级裸 `messages[]` 拼接迁移至 `buildSystemPrompt()` 独立静态隔离区块，并明确「仅为虚构语气参考，并非本次真实对话历史；严禁提及或复述其中事件与物品」红线；
  - `js/llm.js` 不再在开场白 `assistant` 前裸插示范 `assistant` 消息，彻底消灭轻模型把示范情节当真前文以及连续双 `assistant` 角色违例问题。

## `v1.6.2` 复测报告剩余问题全清（D1~D5 / FINDING-1~2）
- **精确判断 `<widget` 未闭合组件（D1）**：不再拿「到全文结尾的长度」或 `title=` 误判正文科普/举例片段，改为只检测开标签 `height=`/`replace=` 与紧随 HTML/Bridge 结构；普通正文提及 `<widget title="天气">` 或长文中提到 `<widget>` 不再吞掉后续正文。
- **清空聊天立即中止后台生图轮询（D2 / FINDING-1）**：`clearCurrentChatBtn` 同步清理当前角色 `pendingImageTasks`，同时 `shouldStopTask` 检查占位消息是否仍在角色记录或分支中，消除清空/删消息后继续轮询浪费配额的问题。
- **完善旁白过滤与媒体安全细节（D3 / D4 / D5）**：`stripStageDirections()` 恢复 120 字上限并在回调内区分数学算式与含 `=` 的旁白；`genMediaId()` 对扩展名做安全过滤；备份导入若跳过非法命名媒体文件会给出明确跳过计数提示。
