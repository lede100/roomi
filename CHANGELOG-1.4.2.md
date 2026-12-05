# Roomi v1.4.2 修复说明

> 基线：`v1.4.1`（commit `8198408`）
> 来源：《Roomi v1.4.2 问题总结报告》13 条（R-01 ~ R-13）
> 结果：11 条修复，1 条待样例（R-06），1 条只做减法（R-11）

---

## P1 严重

| 编号 | 问题 | 修法 |
|---|---|---|
| R-01 | 模型用方括号描述发图，图出不来 | 正则上限 200 → **1200 字**并允许换行；恢复条件从「只认拍照意图」扩到「改图意图 / 描述自称基于原图」；恢复时不再 `ref:''`，而是 `mode:'edit'` + `ref:'last'` + **沿用上一张图尺寸** |
| R-02 | ZIP 备份不含语音条，恢复认不出 mp3 | 收集加 `voiceUrl`；抽出共享 `EXT_TO_MIME` 表（mp3/m4a/wav/ogg/webm）；`parseDataUrl` 接受 `audio/*`；恢复按真实扩展名；备份包加 `formatVersion:2`，导入新版拒绝、旧版提示不含语音条 |
| R-03 | 删消息 / 切分支后事件卡重复归档 | 游标从裸索引改为**消息 ID 水位** + 归档时间戳；ID 找不到时按时间回退，越界钳制不清零；老存档自动用 `messages[cursor-1].id` 回填 |
| R-04 | 重启后新提醒静默取消旧提醒 | 已排提醒持久化到 `settings.contextReminders`，启动时重建系统通知；`pickReminderId` 同时避让磁盘与内存占用；`cancel` 只在同 ID 真被占用时执行 |
| R-05 | 键盘收起后界面被压到上半屏 | 判定从「焦点在输入框」改为**几何关系**（可视高度缩水 20% 或视口上推）；收起时 `removeProperty('--app-height')` 回落 `100dvh`；resize 停止后 400ms 稳定校正；删掉 5 处无效 `scrollTo` |
| R-09 | `characters:[null]` 启动抛错，可能覆盖原库 | 归一化前过滤非对象；全是垃圾则抛「存档损坏」；启动 catch 先把原始 payload 存 `roomi_corrupt_backup_*`，再进 `storageDegraded` 只读模式，本次会话禁止写回 |

## P2 / P3

| 编号 | 问题 | 修法 |
|---|---|---|
| R-07 | 群聊趣事里角色名变成「某人」 | 读取改为 `m.charName \|\| m.speakerName \|\| m.name \|\| '群成员'` |
| R-08 | 边流式边发新消息会插「已停止本次生成」 | `AbortError` 分支补 `!runtime.interruptForNewSend` 守卫 |
| R-10 | 接口服务商 6 个减到 3 个 | UI 只留 DeepSeek / 智谱 GLM / 自定义；`PRESET_PROVIDER_URLS` 保留完整映射，老配置仍能识别；同步删掉硅基控制台链接 |
| R-12 | 清空聊天记录挪到导出/删除中间 | 移到角色页 `char-footer-ops`，顺序「导出此卡 → 清空聊天记录 → 删除角色」，数据页移除 |
| R-13 | 亲密度小数落进阶段缝隙 | 写入 `Math.round`；读取前端 `Math.round`；阶段判定改半开区间，回退不再硬编码「默契」 |

## 未做 / 待定

| 编号 | 状态 | 原因 |
|---|---|---|
| R-06 聊天连续性 | **待样例** | 报告本身标为「症状，不是可复现缺陷」。R-03 已修掉最可能的同源点（事件卡重复归档），需一段真实对话复测。 |
| R-11 家界面简化 | **只做减法** | 删掉副标题；4 个模板 chip 收进默认折叠的「从模板快速做一个」。**没有按 B 方案合并 Tab**——4 Tab → 3 Tab 属于信息架构调整，报告里 A/B/C 三案并列且未选定，不擅自改。要 B 方案说一声，单独一版做。 |

---

## 测试

新增 `scripts/test-fixes-142.mjs`（真实执行，33 条）：

| 组 | 覆盖 |
|---|---|
| A | 方括号三例 + 400 字长描述 + 描述自称改图 + 生图未配置时的剥离与提示 |
| B | mp3/m4a/png 的 MIME 双向映射 |
| C | 归档两次后游标 56；删前 50 条后游标 6（旧实现归零）；水位消息被删时按时间回退到 5 |
| D | `characters:[null]` 抛错、`[null,有效]` 只留有效、空数组补默认、字符串回退、`messages:null` 不炸 |
| E | 24.5→熟络、74.5→亲近、24→初遇、90→心照不宣、120 钳制 |

> R-13 有一处与报告不一致：报告同时要求 24.5→熟络（向上取整）与 89.5→亲近（向下取整），两者无法用同一条规则满足。本版统一四舍五入，89.5→90→心照不宣；89.4→亲近。核心修复是**不再回落「默契」**。

全量：

| 套件 | 结果 |
|---|---|
| `node smoke/smoke-v.mjs` | **605 通过 / 0 失败**（新增 14 条 v1.4.2 护栏） |
| `node scripts/check-dom-ids.mjs` | 0 孤儿 |
| `node scripts/test-episodes.mjs` | 11 通过 / 0 失败 |
| `node scripts/test-context-budget.mjs` | 8 通过 / 0 失败 |
| `node scripts/test-fixes-142.mjs` | 33 通过 / 0 失败 |
| `node scripts/browser-smoke.mjs` | 32 通过 / 0 失败 |

新增入口：`npm run test:fixes`，`test:all` 已串起来。

---

## 改动文件

```
js/prompt.js           R-01 方括号恢复 + R-13 亲密度取整
js/image-gen.js        findLastChatImageInfo 返回 imgSize
js/episodes.js         游标 ID 水位 + advanceExtractCursor
js/state.js            游标新字段与迁移 + R-09 过滤 null + storageDegraded
js/app.js              R-05 键盘几何判定 + R-09 启动备份降级 + R-04 重建提醒
js/reminders.js        R-04 持久化与 ID 避让
js/backup.js           R-02 语音条 / MIME / formatVersion
js/media-store.js      R-02 EXT_TO_MIME 表 + audio dataURL
js/ui-settings-data.js R-02 导入格式校验与旧版提示
js/group-chat.js       R-07 字段修正
js/ui-chat.js          R-08 AbortError 守卫
js/milestones.js       R-13 半开区间
index.html             R-10 服务商精简 / R-12 清空聊天移位 / R-11 减法
styles/main.css        R-11 折叠样式
scripts/test-fixes-142.mjs  新增
```
