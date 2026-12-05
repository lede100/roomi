# Roomi v1.4.3 修复与重构说明

> 基线：`v1.4.2`（commit `84aaa1d`）
> 来源：①《v1.4.2 回归验证报告》P1 修复；②《提示词重构指令·Soul2 超长窗专版》（经审校后合并）
> 结果：4 处回归修复 + 提示词体系整体重构；源码 15 文件 +401/−240

---

## 一、回归修复（v1.4.2 遗留）

| 编号 | 问题 | 修法 |
|---|---|---|
| R-14 | 自定义服务商槽位映射会静默覆盖 custom 配置 | 直接删除 HIDDEN_PROVIDER_SLOTS → custom 的映射逻辑；UI 高亮本就按 URL 匹配，无需槽位映射 |
| _v | 保存路径把版本号写死为 13，防飘迁移每次启动重跑 | 全部改为引用 `STATE_VERSION`（含 ui-settings.js 的 `_v` 与 mergedSettings 同步） |
| R-09b | characters 为非数组（如字符串）时绕过损坏判定，掉进 legacy 迁移把原对话塞进新建默认角色 | 现代结构（`_v>=4` 或有 `activeCharId`）下 characters 非数组 → 抛「存档中的角色列表已损坏」进只读降级 |
| 横屏 | 横屏切换后 `--app-height` 残留旧值 | `syncViewportHeight` 在横屏方向下清除并回落 `100dvh` |

## 二、提示词重构（Soul2 超长窗专版）

### 档位与温度

| 档位 | 上下文 | 保留条数 | 温度 |
|---|---|---|---|
| 短窗 short | 20000 字 | 1500 条 | 0.65（不变） |
| 长窗 long | 120000 字 | 5000 条 | 0.78 |
| 超长窗 ultra | 400000 字 | 15000 条 | 0.88 |

- 档位闸门改为**以字数为准**；设置页与 index.html 按钮文案同步更新。
- 短窗保持 20000 不放宽（拒绝指令中"偷偷放宽到 3.2 万"的改动）。

### System Prompt 极简重写

- `buildSystemPrompt` 全量重写：身份 → 人设 → 4 句准则 → 硬规则 → **真实示范**（few-shot）→ 对方档案；删除原「表达底座与语体优先级」等堆砌说明段。
- 保留 3 个隐藏标签：`AFFECTION` / `STATE` / `BOARD`；**保留 `<STATE>`**（短档 `[状态]` 的唯一场景来源），仅卸载 MEMORY。
- 新增 `buildFewShotMessages(limit=3)`：箭头写法的 sampleDialogue + 收藏的 voiceSamples；llm.js 中 few-shot 消息紧贴 system 注入，并删除两处「用户发言：」前缀。

### 动态层

- **[情景]** 压成一行级：时间 + 心情/关系 + 一句事实核对 + personaShift 提醒 + 旧旁白检测（只扫近 10 条助手消息）。
- **[锚点] / [校准] 整块删除**：人设锚点由 system 静态层 + few-shot 承担，不再每轮重复"回前校准/格式纠偏"。
- dropOrder 降级顺序改为 `['看板', '节奏', '语感']`。

### 记忆与副模型

- `manualMemorySummary` 无条件注入，不再被预算挤压。
- memory.js 新增 `MEMORY_TYPES` 与 `type` 参数、`lastMentionedAt`；检索升级 **BM25-lite**（df 权重 `18·ln(1+total/(df+0.5))`）；temp 记忆 7 天 TTL。
- 副模型管线复用已有 `getUtilityConfig` + `callBgModel`（thinking 模型禁用重试）；窗口内**每 20 条**做增量事实提炼（独立游标 `lastFactsMsgIndex`，不与摘要游标互抢）。
- 场景时间戳精度 15 分钟 → 60 分钟。

### 历史窗口

- `buildConversationHistory`：循环起点改为 `i >= anchor`（消息创建时间单调性不再被假设）；未截断时也返回锚点（`runtime.lastWindowStartIndex`），供防飘与增量提炼使用。

## 三、未做（与指令的差异，均为有意保留）

| 项 | 原因 |
|---|---|
| 短窗放宽到 3.2 万字 | 指令夹带私货，短档定位就是省 token，保持 20000 |
| 删除 `<STATE>` | 删掉会使短档 `[状态]` 成为死块，保留标签、仅卸载 MEMORY |
| upsertMemory 的 type 死代码清理 | type 已在新记忆类型体系中启用 |

---

## 测试

| 套件 | 结果 |
|---|---|
| smoke-v | 599 通过 / 0 失败 |
| check-dom-ids | 0 孤儿 ID |
| test-episodes | 11 通过 / 0 失败 |
| test-context-budget | 8 通过 / 0 失败 |
| test-fixes-142 | 33 通过 / 0 失败 |
| browser-smoke | 32 通过 / 0 失败 |

> 注：test-context-budget 的 [锚点]/[校准] 断言、test-fixes-142 的 characters 回退断言已按 v1.4.3 新行为更新。
