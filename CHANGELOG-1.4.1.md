# Roomi v1.4.1 修复说明

> 基线：`v1.4.0`（commit `312d93f`）
> 来源：冒烟测试缺陷报告（2 个 P0 / 4 个 P1 / 3 个 P2），全部修复

---

## P0：记忆 2.0 静默失效（同一处代码）

| 编号 | 问题 | 修法 |
|---|---|---|
| P0-1 | 窗口内可归档消息不足 6 条时直接 `return null`，游标不动 → 该角色记忆归档**永久停摆**，且无日志无感知 | 只要窗口后面还有消息，就把游标推到窗口末尾；尾部不足一窗时保留，等下一条消息 |
| P0-2 | 游标按**过滤后**条数推进 → 下一轮从中间切，已归档消息被重复归档，`dateRange` 重叠、白花 token | 游标改为按**原始窗口**长度推进（`windowEnd`） |

> 现实触发路径：`char.messages` 里天然混着空文本表情包（`role:'user', text:''`）、事件消息（`role:'event'`）、未完成的生图占位（`imgPending`），它们都会被过滤掉。

## P1

| 编号 | 问题 | 修法 |
|---|---|---|
| P1-1 | 语音条双播：`resolveMediaSrc` 异步期间连点两条，各自 `new Audio`，先播的那条停不掉 | 加播放令牌 `playToken`，解析回来发现已被后续点击取代就作废 |
| P1-2 | TTS 试听在 `finally` 用旧快照回填 `runtime.state.settings`，覆盖用户在合成期间保存的新配置 | 试听改为把输入框值作为 `config` 传入，**完全不碰 runtime** |
| P1-3 | 「复用对话地址与 Key」用已保存值覆写 checkbox，取消勾选后点一下触发方式就被打回 | `reuse` 与 `provider` / `trigger` 统一走 `draft.ttsReuseChat` |
| P1-4 | `context_memo` 预算 600，但记忆块自身上限 1210，最后 `slice(0,600)` 把 `[组件]/[拍照]/[锚点]/[校准]` 一起切掉 | 先整块丢「语感 → 节奏 → 看板（需要组件时不丢）」，再按 `epMax/impMax` 压缩记忆块，**不再整段硬截断** |

## P2

| 编号 | 问题 | 修法 |
|---|---|---|
| P2-1 | 情境提醒固定 ID 2001，「明天面试」被「后天体检」静默顶掉；连发还会并发 cancel/schedule | 按目标分钟散列到 2001~2900 的 ID 池，同刻去重，加 8 秒同句防抖与并发闸 |
| P2-2 | 跨零点后每日生活线整天为空（启动 warmup 早过期） | `buildDailyLifeSection` 发现日期过期就异步补一次（in-flight 去重） |
| P2-3 | 已有 Key 仍显示「获取 Key →」引导 | 打开设置灌值后立刻 `syncKeyHelpVisibility()` |

---

## 测试

新增两个**真实执行**的行为测试（不是源码正则）：

| 文件 | 覆盖 | 结果 |
|---|---|---|
| `scripts/test-episodes.mjs` | 游标推进 / 重复归档 / 空窗口跳过 / 尾部边界 | 11 通过 |
| `scripts/test-context-budget.mjs` | 需要组件时看板与规范不丢 / 闲聊只压记忆 / 不切标签 | 8 通过 |

原有套件：

| 套件 | 结果 |
|---|---|
| `node smoke/smoke-v.mjs` | **586 通过 / 0 失败**（新增 9 条护栏） |
| `node scripts/check-dom-ids.mjs` | 0 孤儿 |
| `node scripts/browser-smoke.mjs` | 32 通过 / 0 失败 |

新增入口：`npm run test:episodes`、`npm run test:budget`，`test:all` 已串起来。

---

## 明确没做

- **`sharp@0.32.6` 安装失败**：报告里提到的 `npm install` 整体回滚，是 `@capacitor/assets` 带进来的原生编译问题，与运行时代码无关。CI 用 `--ignore-scripts` 规避，本次未改依赖树。
- 报告未提但同类的 `episodes` 提取失败重试策略：现在失败仍不推进游标（LLM 抖动时该窗口下次重试），只有「窗口内根本没有可归档文本」才跳过，两者语义不同，未合并。
