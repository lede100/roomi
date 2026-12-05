# Roomi v1.5.0 全面升级与审计修复说明

> 基线：`v1.4.4`（commit `357885f`）
> 来源：《Roomi 项目全局代码审计报告》交叉审校版（全部 P0 + P1 + P2）+ 下一版架构与体验升级合稿
> 版本：`1.5.0`（`STATE_VERSION = 15`）

---

## 一、数据安全与密钥脱敏（P0 + 明文 Key 封口）

| 项 | 修法 |
|---|---|
| P0-1 坏档备份覆写主库 | 新增独立 `saveCorruptBackup()` 接口（写入 `DB_STORES.META` 的 `corrupt_backup_*` 键或 `localStorage`），`app.js` 启动异常不再调用会覆写 `root_v2` 主库的 `StorageAdapter.set()` |
| P0-2 重置残留原生媒体文件 | `media-store.js` 新增 `purgeAllMediaFiles()`，重置清空时递归删除 Capacitor `DATA/roomi_media` 目录并释放全部 `ObjectURL` 缓存 |
| P0-3 备份漏洗新 Key | `scrubKeysFromCopy()` 与 `summarizeBackupData()` 补全 `utilityApiKey` / `ttsApiKey` 并加 `/key\|token\|pin\|secret\|password/i` 通配防漏洗；导入脱敏备份时保留本地原有 `utilityApiKey` / `ttsApiKey` |
| 废除明文含 Key 备份 | `buildBackupPackage()` 与导出界面强校验：勾选「含 Key」时必须设置 AES-256 加密口令，禁止导出未加密的含 Key 明文备份 |
| P0-4 双镜像引用断裂 | `state.js` 导出 `setActiveMessages` / `setActiveMemories` / `setActiveSceneStates` 安全 setter；`memory.js` / `episodes.js` / `group-chat.js` / `ui-chat.js` / `ui-v1.js` 统一同步更新活跃角色与镜像字段 |
| P0-5 事实提炼污染与饿死摘要 | `maybeCompressHistory()` 增量事实提炼前快照 `messages` 引用、epoch 与首条 ID，回写前校验角色未切走/重置；提炼后不再提前 `return` 饿死后续前情摘要压缩（尤其 `force=true` 手动整理） |

---

## 二、一致性、并发与架构升级

| 项 | 改动 |
|---|---|
| IDB 按脏标记分片写入 | `scheduleSave` / `flushSaveNow` 追踪脏角色与脏 store，常规对话仅把变动的角色分片与 `meta` 放入最小事务，大幅降低万条长聊的持久化开销 |
| 公共 LLM 调用层 `js/llm-client.js` | 统一非流式 `/chat/completions` 请求、字符串感知 `extractFirstJsonObject`、`try/finally` 自动清理 `res.__cleanupAbort`；严格只在 `thinking` 相关报错且重试成功时才记入 `nonThinkingModels`（修复 `diary.js` / `moments.js` / `group-chat.js` 误拉黑） |
| 副模型双管线协同 + 历史事件卡检索 | `episodes.js` 归档长期记忆后同步推进落后的事实游标避免双倍扣费；`buildEpisodeSection` 支持按当前话题关键词从全量 40 张事件卡中相关性召回旧卡 |
| P1-1 `manualMemorySummary` 治理 | 清空记忆同步置空 `manualMemorySummary`；记忆输入框优先显示手写覆盖稿并新增「恢复自动」按钮 |
| P1-2 删角色联动清理 | 新增 `deleteCharacterById()` 联动清理日记、群聊成员、生图任务、专属世界观与窗口锚点；`writeV2State` 写日记前校验角色仍在库中 |
| P1-3 多分支锚点与异步生图 | `windowAnchorByChar` 键拼入 `activeBranchId` 并在清空/删消息/切分支时清理；`image-gen.js` 新增 `findMessageAcrossBranches()` 跨分支落盘成品图 |
| P1-4 重说、编辑与语音失效 | 非末尾回复触发重说前弹窗二次确认；编辑保存或切换候选若正文变化自动清理旧 `voiceUrl`；行内编辑 `restoreView()` 完整重建 `.voice-bar` 与 `.msg-file-card` |
| P1-5 语音条去泄漏与试听 | 改用 DOM 查询驱动播放态消除 `stateListeners` 闭包泄漏；试听走 `{ ephemeral: true }` 临时 `ObjectURL`（不落盘孤儿 MP3），复用对话 Key 时直读未保存输入框 |
| P1-6 / P1-7 / P1-8 / P1-9 | 补齐弹窗内切角色进阶字段同步与老隐藏槽迁移；统一前台 `lastHiddenAt` 45s 锁屏判定；关闭情境记挂时批量取消已排通知；群聊加窗口分页并在 `handleGroupSend` 结束后加锁提炼趣事；ModelScope 429 退避调回 8000ms 并响应取消、待领图改并发池接力；Lightbox 防合成 `dblclick` 缩回、删除前确认、返回键走 `closeLightbox`/`closeMsgPopover`；档案弹窗新增走 `upsertMemory` 且行内编辑补「保存/取消」按钮 |

---

## 三、体验与安全加固

- **角色定妆参考图（防自拍换脸）**：伴侣「形象与外观」新增可选定妆参考图（`refImage`），`subject="self"` 且渠道支持参考图时自动挂载锚定面部一致性。
- **`<BOARD>` 通用补丁操作与提醒关切闭环**：`<BOARD>` 扩展支持 `op="widget_patch"` 更新自定义小组件数据；到点未消费的情境提醒在回 App 时自动触发一句自然关切。
- **性能与安全细节**：流式预览 `requestAnimationFrame` 帧合并节流；`showWarn()` 单一定时器收口；`bindMediaBgToEl` 与 `sanitizeMediaUrl` 限制安全图片协议并转义 CSS `url(...)`；`loom:emit` 使用宿主组件真实标题；新建头像/导入卡统一落盘 `media:`；清理 CSS 暗色主题残留硬编码与死代码。
