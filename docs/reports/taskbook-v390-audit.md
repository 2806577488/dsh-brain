# 任务书 v3.9.0 审计与整改报告（第一阶段）

> **最新版本绑定（v3.9.30）**：代码提交 `41d89f2`、tag `v3.9.30`、package 3.9.30、
> `SCHEMA_VERSION = 14`、全量 43 入口 `TOTAL=43 FAIL=0`
> （`docs/evidence/full-suite-v3930.txt`）。§1–§4 为最初审计基线；§6 起各节为逐版补丁记录，
> 最新状态见 §35 与 `docs/REMAINING-WORK.md`。不得把历史节里的“未达标”当作当前状态。

- **代码提交（验收基线）：** `4f416b6`（v3.9.0）
- **Tag：** `v3.9.0`
- **package.json：** `3.9.0`
- **Schema 版本：** `SCHEMA_VERSION = 14`（未整体升级；本版用幂等 additive migration：
  `collector_pending` / `wm_state` 重建，`meta` 写日志事件，不改历史快照；报告不声称 schema=15）
- **测试证据：** `docs/evidence/full-suite-v390.txt` → 原 38 入口 + `v390-ownership`（9 项）+
  `v390-consolidate`（3 项）：`TOTAL=40 FAIL=0`

> 本报告描述 `4f416b6` 的代码；后续只新增本报告等文档，不改代码。不得把本报告当作
> 「Phase 1–4 已完成」的结论——见第 4 节未达标项。

## 1. 审计方式

- 3 个独立只读子代理分别审计：① Pending/Consolidator（任务书 P0-01、P0-02）；
  ② Boundary/工作记忆（P0-03、P1-01）；③ 长期记忆无损与证据追溯（P1-02、P1-03）。
- 另对 v3.8.8（`64f9699`）做了独立代码审查与复核；S5/S9/S10/P2-12 的阻断问题修完后才提交。
- 审计基于真实源码、SQLite 状态与可复现脚本，不以设计文档或自述代替。

## 2. 本版已关闭 / 已落实

| 任务 | 状态 | 证据要点 |
|---|---|---|
| **P0-01** Pending 首次接收固化角色 | **基本关闭** | `collector_pending` 主键 `(session_id, layer, character_id)`；内存 Pending 同键；首次接收时 `resolveCharacter` 固定 owner；助手回复只与当前角色 Pending 配对；无法确认归属落 `character_id=''` 未认领槽，原文保留不配对；重启按原角色恢复；`onTurn` 返回 `{ok:false}` / 清理失败不删 Pending、不推进水位；`rememberTurn` 固定 owner 写入，遇同 `(session,seq)` 异主返回冲突并隔离原文。测试：`v390-ownership` 1–4、6–8。 |
| **P0-02** Consolidator 按角色隔离 | **基本关闭** | 新增 `unconsolidatedOwners` 与带 owner 作用域的 `unconsolidatedTurns`；按行内 `character_id` 拆成单角色批次；`internalOwnerScope`（模块私有 WeakMap）贯穿 `applyFacts/rememberEpisode/appendSummary/markConsolidated/entityIngest/cognitiveIngest`；LLM 返回后重新校验批次归属；`runFactExtraction`/`runSummary` 按角色分组；facts+episode+summary+mark 同事务，失败整批回滚。测试：`v390-consolidate` 1–3（混合角色不串写、处理中切换绑定仍归原 owner、失败回滚重试）。 |
| **P1-01** wm_state / 焦点按角色隔离 | **部分关闭** | `wm_state` 主键 `(session_id, kind, character_id)`；旧行按焦点实体反推角色，推不出唯一角色的进隔离区；`rememberFocus/focusEntities` 按角色读写，A→B→A 可恢复；Context 的 assistant 归因只更新当前角色槽（不再按会话前缀广播污染）。测试：`v390-ownership` 5。**未覆盖**：`accessAuto.sessions` 仍仅按 session（见 §4）。 |
| **P1-03** 长期记忆无损（第一阶段） | **部分关闭** | `maxTurns` 不再 DELETE 未归档/未消化原文；`maxFactsPerSide` 不再 DELETE 事实（仅记录超限，由注入配额约束）；事实合并不再覆盖旧正文（只更新 weight/hits/last_seen）；原文轮次裁剪移除。测试期望已更新（smoke `db.max-turns-retains-all`、fixes M1 保留全部 7 轮）。 |
| **P0-03** 可信 Boundary（第一阶段） | **部分完成，未达标** | `turns/fetchTurn/fetchRange/findTurnBySeq/recentOriginal/unconsolidatedTurns/confidenceOf/confirmFact/removeFact/markArchived` 加角色过滤；`confirmFact` 不再信任裸 `characterId`；`fetchRange/findTurnBySeq/unconsolidatedTurns` 不把查询参数覆盖身份参数；测试 `v390-ownership` 9 覆盖裸 ID 读取、跨角色确认/删除/归档、跨角色未巩固轮次。 |
| S5/S9/S10/P2-12 | **已关闭**（v3.8.8，`64f9699`） | 票据绑定正文 SHA-256；shared 唯一键含 recipient+source+type+resource，旧库合并并迁移 assessment/belief subject_id/evidence_refs；撤销代际 cutoff 防旧 grant 复活；未知域不接受附加状态；通用测试去医疗示例。 |

## 3. 验证记录

- 全量命令：以 Node v24.22.3 依次执行 38 个既有入口 + 2 个新入口；结果 40/40 PASS。
- 本版新增回归文件：
  - `test/v390-ownership.test.mjs`：9 项（Pending 归属/未认领/重启恢复/wm 焦点隔离/P0-03 裸 ID）。
  - `test/v390-consolidate.test.mjs`：3 项（混合拆批/处理中切换/失败回滚重试）。
- 既有测试改动说明：`smoke.mjs` / `fixes.test.mjs` 的「maxTurns 删除原文」断言改为「全部保留」；
  `case.test.mjs` 手写 `wm_state` 表补 `character_id`；`isolation` / `phase1` / `confidence` 等
  按新角色作用域传 sessionId（不再用裸 ID/裸 characterId）。
- 本版未运行真实宿主的长期多进程/崩溃注入测试；仅有单进程 SQLite 与回归测试证据。

## 4. 未达标 / 剩余风险（不得宣称完成）

### P0-03（未达标）
- `handle()` / `entities()` / `characters()` 仍返回可变底层对象；任意 Host 插件可绕过服务层直读直写。
- `boundaryFor(sessionId)` 仍公开；`createAccessContext` 信任调用方自填角色；`setCharacter` 的 ownerId 不校验。
- `events()` / `archives()` / `recordArchive()` / `snapshot()` 仍全角色；`memory_events` 无 character_id 列。
- **系统级限制**：Cordis 同进程 Host 插件共享 ctx，插件无法认证调用者；真正的系统级隔离需 Host
  签发不可伪造的请求主体/能力。当前 P0-03 不能宣称完全达标。

### P1-02（未达标）
- `memory_facts` 无 `source_turn_id` / 证据表；只能回到 session，不能定位具体轮次；LLM 事实补充/合并
  未记录模型/算法版本；实体 LLM 字段 `turn_id/session_id` 常为空。
- `memory_summaries` 无来源 turn 区间/版本（覆盖式 UPSERT + 截断）；`cognitive_profile_events` 只有 reason；
  `mood_history` 只有规则码；`persona` 自动变化 refs=[]、baseline 覆盖无历史。
- `memory_episodes.turn_ids` 无外键、API 不校验 turnIds 存在性（可悬空/伪造引用）。

### P1-03（剩余）
- 连发用户消息合并超 `maxTextChars`（20000）仍头截断（`collect.js`）。
- `appendSummary` 超长头截断+覆盖；`mood_history` 超限 DELETE；`persona` baseline/特征覆盖无快照；
  `continuity_extension_data` 更新/迁移就地覆盖 data_json（timeline 只有版本摘要）。
- `reset()` 备份失败仍继续删除；`removeFact` 无持久审计；S9 旧库合并会删除重复行/较旧评估；
  共享重交付原地改写 content/provenance 且保留旧评估。
- Pending 在插入 turn 前只存在内存/DB 的 user_text（本身有持久化），但「onTurn 回调成功后、cleanPending 前」
  的崩溃窗口依赖层内幂等；未做真实崩溃注入验证。

### 其它
- 审批密钥必须由部署方配置（config `approvalKey` / env `DSH_BRAIN_APPROVAL_KEY` /
  `DSH_BRAIN_APPROVAL_KEY_FILE`）；未配置时跨角色授权/公共知识写入 fail-closed。
- access 打分的 goal/mood 分量仍恒为 0（G 未实现；X/felt 已实现但未接 access 打分）。
- 公共知识关键词检索仍 `LIKE '%kw%'` 线性扫描（FTS5 未实现）。
- `characterNeedsRevision` / `characterRow` 仍按全库轮数/单全局定义，未按角色改造；
  `accessAuto.sessions` 仍仅按 session。
- commit 后的 entityIngest/cognitiveIngest 失败不会自动补偿（失败只写日志）。

## 5. 建议的下一轮顺序

1. **P0-03**：把低层直通（handle/entities/characters/boundaryFor/createAccessContext）收进
   不可由普通 Host 伪造的内部能力，或明确声明 Host TCB 并加隔离测试；给 events/archives/snapshot 加角色过滤；
   setCharacter 加 owner/权限校验。
2. **P1-02**：给 `memory_facts` 加 `source_turn_id`/证据表与模型/算法版本；summary 加来源与版本；
   mood/persona/character 变化保留来源；校验 episode turnIds。
3. **P1-03**：移除待处理消息头截断（保留全句/溢出记录）、摘要/情绪/人格/领域扩展使用不可变历史或
   revision 表；reset 备份失败中止；S9 合并前存快照；补崩溃/重放测试。
4. 最后再宣称 Phase 1–4 收口，并更新本报告为绑定新 commit/tag 的版本。

## 6. v3.9.1 补丁（`03e985f`，tag `v3.9.1`，package 3.9.1）

- **P1-03**：`collect.js` 的 `rememberPending` 不再在合并超过 `maxTextChars` 时头截断旧消息；
  `memory/mood/persona` 的 `reset` 在要求备份却 `VACUUM INTO` 失败时立即返回
  `{ok:false, reason:'backup-failed'}` 并中止，`/brain reset confirm` 显示中止（kind=error）。
- **P1-02（部分）**：`memory_facts` 增加 `source_turn_id` / `source_algorithm`（幂等补列）；
  规则事实写来源 turn id + `rule`，LLM 补充标 `llm`；合并用 COALESCE 只补空来源，不覆盖已有证据；
  旧数据/无法确认来源保持 NULL，不伪造。
- 测试：`v390-ownership` 增至 11 项（新增 Pending 合并完整、reset 备份失败不删数据），
  `v390-consolidate` 校验规则事实来源；全量 40 入口 `TOTAL=40 FAIL=0`
  （`docs/evidence/full-suite-v391.txt`，对应代码提交 `03e985f`）。
- 仍未达标项与 §4 相同：**P0-03、P1-02 主体、P1-03 剩余历史/截断/审计问题未关闭**；
  本报告不构成 Phase 1–4 完成的声明。

## 7. v3.9.2 补丁（`3360a85`，tag `v3.9.2`，package 3.9.2）

- **P1-03**：`mood.appendHistory` 不再按 `historyLimit` 删除旧情绪历史（该配置只限制读取条数）；
  `appendSummary` 只追加、不再按 `maxChars` 截头或丢早期摘要（注入预算仍由上下文层裁剪）。
- 测试：`v390-ownership` 增至 12 项（摘要超限不截断）；全量 40 入口 `TOTAL=40 FAIL=0`
  （`docs/evidence/full-suite-v392.txt`，对应代码提交 `3360a85`）。
- 仍未达标：**P0-03、P1-02 主体、P1-03 剩余 persona/领域扩展覆盖、removeFact 审计、S9 合并/共享重交付历史、
  摘要版本历史与真实崩溃注入测试**；Phase 1–4 仍未整体完成。

## 8. v3.9.3 补丁（`597fb73`，tag `v3.9.3`，package 3.9.3）

- **P1-02**：新增 `memory_summary_versions` 不可变表；每次 `setSummaryForCharacter` 写入一条历史版本
  （character_id/side/summary/chars/created_at），`memory_summaries` 仍为当前值；`reset` 一并清理。
  `v390-ownership` 校验多次更新后旧摘要仍可在版本表查到。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v393.txt`，对应代码提交 `597fb73`）。
- 仍未达标：P0-03、P1-02 主体（证据表/模型版本/来源 turn 区间/mood/persona/character 来源、episode turnIds 校验）、
  P1-03 剩余 persona/领域扩展覆盖、removeFact 审计、S9 合并/共享重交付历史、真实崩溃注入测试。

## 9. v3.9.4 补丁（`2a4d312`，tag `v3.9.4`，package 3.9.4）

- **P1-03**：`removeFact` 删除前把事实整行写入 `memory_quarantine`（reason=`fact-removed`）；
  审计写入失败则拒绝删除。S9 旧库合并重复 shared 快照时，先将被删除的旧行写入隔离区
  （reason=`shared-knowledge-merged`，payload=完整旧行）再处理引用/删除。
- 测试：`v390-ownership` 校验 removeFact 审计 payload；`followup-v382` 校验旧共享行审计 payload。
  全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v394.txt`）。
- 仍未达标：与 §8 相同（P0-03、P1-02 主体、P1-03 剩余 persona/领域扩展覆盖与旧评估取舍、
  共享重交付历史、真实崩溃注入测试）。

## 10. v3.9.5 补丁（`d972131`，tag `v3.9.5`，package 3.9.5）

- **P0-03（部分）**：`memory_events` 增加 `character_id`（旧库补列，旧行 NULL 不归属任何角色）；
  `collect.js` 记录系统/工具事件时写入当前解析的角色；`events(limit, options)` 仅返回当前作用域角色的
  事件，多角色无上下文返回空。`v390-ownership` 增加事件过滤断言。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v395.txt`）。
- 仍未达标：P0-03 剩余低层直通/archives/snapshot/setCharacter/Host 身份边界；P1-02 主体；
  P1-03 剩余 persona/领域扩展覆盖、旧评估取舍、共享重交付历史、真实崩溃注入测试。

## 11. v3.9.6 补丁（`806895a`，tag `v3.9.6`，package 3.9.6）

- **P0-03（部分）**：`memory_archives` 增加 `character_id`（旧库补列，旧行 NULL）；`recordArchive`
  从被归档轮次的 `character_id` 推导归属（无轮次才退回 session 边界）；`archives(limit, options)`
  只返回当前作用域角色的记录，多角色无上下文返回空。`v390-ownership` 增加归档过滤断言。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v396.txt`）。
- 仍未达标：P0-03 剩余低层直通/snapshot/setCharacter/Host 身份边界；P1-02 主体；
  P1-03 剩余 persona/领域扩展覆盖、旧评估取舍、共享重交付历史、真实崩溃注入测试。

## 12. v3.9.7 补丁（`d044dff`，tag `v3.9.7`，package 3.9.7）

- **P1-03（部分）**：新增 `shared_knowledge_history` 表；共享快照在重交付（redelivered）、
  撤销/换绑（revoked-or-rebound / recipient-revoked）前把旧整行 JSON 写入不可变历史；
  `memory.reset` 一并清理该表。`followup-v382` 校验重交付后旧快照仍可查。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v397.txt`）。
- 仍未达标：P0-03 剩余低层直通/snapshot/setCharacter/Host 身份边界；P1-02 主体；
  P1-03 剩余 persona/领域扩展覆盖、旧评估取舍（内容变化不自动重评估）、真实崩溃注入测试。

## 13. v3.9.8 补丁（`2a3c5c7`，tag `v3.9.8`，package 3.9.8）

- **P1-03（部分）**：领域扩展快照更新前把旧整行写入 `continuity_extension_history`
  （含旧 data_json/domain_key/schema_version/status/updated_at）；`memory.reset` 一并清理；
  `followup-v382` 连续更新同一扩展并断言旧 `data_json` 仍可追溯。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v398.txt`）。
- 仍未达标：P0-03 剩余低层直通/snapshot/setCharacter/Host 身份边界；P1-02 主体；
  P1-03 剩余 persona 覆盖无快照、`migrateExtensions` 迁移更新未保留旧快照、旧评估取舍、真实崩溃注入测试。

## 14. v3.9.9 补丁（`fe362b9`，tag `v3.9.9`，package 3.9.9）

- **P1-03（部分）**：`migrateExtensions` 对成功迁移的领域扩展在更新前写入
  `continuity_extension_history`（reason=`migrated`）；迁移失败不写历史/不改数据。
  `followup-v382` 校验迁移后旧 v1 `data_json` 可追溯、失败迁移历史不变。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v399.txt`）。
- 仍未达标：P0-03 剩余低层直通/snapshot/setCharacter/Host 身份边界；P1-02 主体；
  P1-03 剩余 persona 覆盖无快照、旧评估取舍、共享内容变更后不自动重评估、真实崩溃注入测试。

## 15. v3.9.10 补丁（`150325b`，tag `v3.9.10`，package 3.9.10）

- **P0-03（部分）**：`memory.snapshot(options)` 按当前作用域角色返回 summaries/facts/episodes/recentTurns/events；
  多角色无上下文返回空内容；`/brain` 总览与 `/brain memory` 传入 `sessionId`；
  `v390-ownership` 断言 snapshot 不含其它角色事实。`counts` 仍为全局聚合计数（无内容）。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v3100.txt`）。
- 仍未达标：P0-03 剩余低层直通（handle/entities/characters/boundaryFor）、setCharacter/Host 身份边界；
  P1-02 主体；P1-03 剩余 persona 覆盖无快照、旧评估取舍、真实崩溃注入测试。

## 16. v3.9.11 补丁（`2ac9f60`，tag `v3.9.11`，package 3.9.11）

- **P1-02（部分）**：`mood_history` 增加 `source_session_id` / `source_seq`（旧库幂等补列）；
  `mood.update` 接收采集回调的 `turn.sessionId` / `turn.seq` 并随 appendHistory 落库；
  时间衰减等非轮次触发保持 NULL（不伪造来源）。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v3110.txt`）。
- 仍未达标：P0-03 剩余低层直通与 Host 身份边界；P1-02 主体（证据表/模型版本/summary 来源区间/persona/character 来源、episode turnIds 校验）；P1-03 剩余 persona 覆盖无快照、旧评估取舍、真实崩溃注入测试。

## 17. v3.9.12 补丁（`94e8607`，tag `v3.9.12`，package 3.9.12）

- **P1-02（部分）**：`rememberEpisode` 只保留真实存在且属于同一角色的 `turnIds`；
  不存在/跨角色引用过滤并写 `episode-turnids-filtered` 日志；校验异常时 turnIds 置空。
  `v390-ownership` 断言悬空 turnId 被过滤、真实 turnId 保留。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v3120.txt`）。
- 仍未达标：P0-03 剩余低层直通与 Host 身份边界；P1-02 主体（证据表/模型版本/summary 来源区间/persona/character 来源）；
  P1-03 剩余 persona 覆盖无快照、旧评估取舍、真实崩溃注入测试。

## 18. v3.9.13 补丁（`d3e957f`，tag `v3.9.13`，package 3.9.13）

- **P1-02/P1-03（部分）**：`persona.setBaseline` 在值变化前读取旧基线，并把 old_value→new_value
  以 `reason='baseline'`、`status='applied'` 写入 `persona_changes`，不再无迹覆盖基线；
  自动 traits 变化原有 `auto-collect` 历史（evidence_refs 仍为空）。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v3130.txt`）。
- 仍未达标：P0-03 剩余低层直通与 Host 身份边界；P1-02 主体（证据表/模型版本/summary 来源区间/persona/character 来源 refs）；
  P1-03 剩余旧评估取舍、真实崩溃注入测试。

## 20. v3.9.15 补丁（`0c7fa40`，tag `v3.9.15`，package 3.9.15）

- **P1-02（部分）**：`memory_summary_versions` 增加 `source_turn_ids`（旧库幂等补列）；
  `setSummaryForCharacter` 记录本版摘要来源轮次，`appendSummary` 透传 `options.sourceTurnIds`；
  consolidator 追加摘要传入本批 turnIds；`runSummary` 每角色摘要传入该角色 ownerTurns ids。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v3150.txt`）。
- 仍未达标：P0-03 剩余低层直通与 Host 身份边界；P1-02 主体（证据表/模型版本/summary 模型版本/persona/character 来源 refs）；
  P1-03 剩余旧评估取舍、真实崩溃注入测试。

## 21. v3.9.16 补丁（`de8fdad`，tag `v3.9.16`，package 3.9.16）

- **P1-02（部分）**：新增 `memory_fact_evidence` 事实多来源证据表（fact_id、character_id、turn_id、
  session_id、source_kind、algorithm、created_at；UNIQUE(fact_id,turn_id) 幂等）；
  合并/新增/UNIQUE 忽略路径都追加证据，不覆盖旧证据；`reset` 一并清理；
  `v390-consolidate` 校验规则事实带证据行。
- 全量 40 入口 `TOTAL=40 FAIL=0`（`docs/evidence/full-suite-v3160.txt`）。
- 仍未达标：P0-03 剩余低层直通与 Host 身份边界；P1-02 剩余模型/算法版本、LLM 事实精确轮次、
  summary 模型版本、persona/character 来源 refs；P1-03 剩余旧评估取舍、真实崩溃注入测试。

## 22. v3.9.17 补丁（`871aab8`，tag `v3.9.17`，package 3.9.17）

- **P0-03 范围变更（用户明确指示）**：信任域只包括本仓库一次性安装的五个插件
  （`dsh-memory` / `dsh-mood` / `dsh-persona` / `dsh-context` / `dsh-brain-ui`）；其他插件不关心。
- 新增 `src/bundle-auth.js`：每个插件在 apply 时认领本 `ctx` 内唯一身份令牌（重复认领/伪造令牌拒绝）；
  服务拥有者注册 brain* 服务；调用方凭令牌按权限表解析**受限门面**。
  context → memory/context 完整、mood/persona 仅读取所需方法；mood/persona → 仅
  `memory.characterForSession`；UI → 仅快照/整理/重置白名单方法（不能取 handle/rememberTurn/boundaryFor）。
  context/consolidator/archiver 使用认证上下文代理，UI 按 ctx 身份解析服务。
- **范围限制（需诚实记录）**：这是同进程 JS 的应用层能力隔离，不是密码学/进程级隔离；原始
  `ctx.get('brain*')` 兼容服务仍保留给外部插件/测试（按用户要求不关心其他插件）。防不了蓄意代码读取内存或绕过代理。
- 测试：新增 `test/v3917-bundle-auth.test.mjs` 8 项（身份唯一性、伪造令牌拒绝、服务拥有者校验、UI 最小权限、
  ctx 隔离、真实插件与 UI state 路由）；`smoke.mjs` 的 broken-memory fixture 改为让已认证服务自身抛错。
- 全量 41 个入口 `TOTAL=41 FAIL=0`（`docs/evidence/full-suite-v3917.txt`）。
- 仍未达标：P1-02 主体剩余项（模型/算法版本、LLM 精确轮次、persona/character refs）；P1-03 剩余旧评估取舍、
  真实崩溃注入测试。P0-03 在用户新限定的“五插件内部认证”范围内已实现；原“系统级 Host 身份”不再作为本目标验收项。

## 23. v3.9.18 补丁（`df6eb43`，tag `v3.9.18`，package 3.9.18）

- **P1-03（部分）**：S9 旧库合并重复共享快照时，被淘汰的旧 `shared_knowledge_assessments`
  评估在删除前写入 `memory_quarantine`（reason=`shared-assessment-superseded`，payload=完整旧评估行）；
  保留的评估仍迁移到保留快照。`followup-v382` 新增断言验证被淘汰评估可从隔离区追溯旧 note。
- 全量 41 个入口 `TOTAL=41 FAIL=0`（`docs/evidence/full-suite-v3918.txt`）。
- 仍未达标：P1-02 主体剩余项（模型/算法版本、LLM 精确轮次、persona/character refs）；P1-03 剩余
  共享内容变更后不自动重新评估、真实崩溃注入测试等。

## 24. v3.9.19 补丁（`e463857`，tag `v3.9.19`，package 3.9.19）

- **P1-02（部分）**：`memory_summary_versions` 增加 `source_algorithm`（旧库幂等补列）；
  `setSummaryForCharacter` 记录生成算法，`appendSummary` 透传 `options.sourceAlgorithm`；
  consolidator 的摘要作用域传入 `settings.consolidateMode`。`v390-consolidate` 断言每个摘要版本带
  `source_algorithm='rule'` 且 `source_turn_ids` 非空。
- 全量 41 个入口 `TOTAL=41 FAIL=0`（`docs/evidence/full-suite-v3919.txt`）。
- 仍未达标：P1-02 精确模型名/版本、LLM 事实精确轮次、persona/character refs；
  P1-03 剩余共享内容变更后不自动重新评估、真实崩溃注入测试等。

## 25. v3.9.20 补丁（`7df37d9`，tag `v3.9.20`，package 3.9.20）

- **P1-02（部分）**：`persona_changes` 增加 `source_session_id` / `source_seq`（旧库幂等补列）；
  `writeTraits` 接收来源并写入自动人格变化历史；`collect` 从采集回调接收来源；persona 插件 onTurn
  传递 `turn.sessionId` / `turn.seq`；人工/基线变化保持 NULL。
- 全量 41 个入口 `TOTAL=41 FAIL=0`（`docs/evidence/full-suite-v3920.txt`）。
- 仍未达标：P1-02 精确模型名/版本、LLM 事实精确轮次、character 来源 refs；
  P1-03 剩余共享内容变更后不自动重新评估、真实崩溃注入测试等。

## 26. v3.9.21 补丁（`569728d`，tag `v3.9.21`，package 3.9.21）

- **P1-02（部分）**：`character_versions` 增加 `evidence_turn_ids` / `source_algorithm`（旧库幂等补列）；
  `character.save` 接收来源轮次与生成算法并落库，`versions()` 输出这两个字段；
  consolidator 角色步骤传入最后 8 轮证据 turn id，`/brain who revise` 同样传入。
  `character.test` 断言新版本保留 `evidenceTurnIds` 与 `sourceAlgorithm='llm'`。
- 全量 41 个入口 `TOTAL=41 FAIL=0`（`docs/evidence/full-suite-v3921.txt`）。
- 仍未达标：P1-02 精确模型名/版本、LLM 事实精确轮次；P1-03 剩余共享内容变更后不自动重新评估、
  真实崩溃注入测试等。

## 27. v3.9.22 补丁（`b71725e`，tag `v3.9.22`，package 3.9.22）

- **P1-02（部分）**：LLM 事实抽取批次只有一个来源轮次时，LLM user/self 事实的
  `source_turn_id` 指向该轮（多轮批次仍为 NULL，避免错误归因）；`source_algorithm='llm'` 不变。
  `smoke` 新增 `facts.llm-single-turn-source` 断言（150 项通过）。
- 全量 41 个入口 `TOTAL=41 FAIL=0`（`docs/evidence/full-suite-v3922.txt`）。
- 仍未达标：P1-02 精确模型名/版本、多轮批次 LLM 事实精确来源；P1-03 剩余共享内容变更后不自动重新评估、
  真实崩溃注入测试等。

## 28. v3.9.23 补丁（`33702d6`，tag `v3.9.23`，package 3.9.23）

- **P1-02（部分）**：事实抽取提示为每段对话加 `[turn:<id>]` 标记，要求模型输出 `sourceTurnId`；
  `parseDualFactList` 保留该字段；`applyFacts` 只接受本批真实存在 turnId，否则退回单轮批次自动归因，
  多轮无标记仍 NULL（不伪造）。
- 全量 41 个入口 `TOTAL=41 FAIL=0`（`docs/evidence/full-suite-v3923.txt`）。
- 仍未达标：P1-02 精确模型名/版本、模型未给 sourceTurnId 时的多轮归因未能精确；
  P1-03 剩余共享内容变更后不自动重新评估、真实崩溃注入测试等。

## 29. v3.9.24 补丁（`f31cf4d`，tag `v3.9.24`，package 3.9.24）

- **P1-03（部分）**：新增真实进程崩溃注入测试 `test/v3924-crash-recovery.test.mjs`：
  独立 Node 子进程在 `handle.transaction(...)` 中写入轮次/meta 后直接 `process.exit(9)`；
  父进程重开同一库断言未提交轮次/标记全部回滚、崩溃前已提交原文保留、恢复后可继续提交事务。
- 全量 42 个入口 `TOTAL=42 FAIL=0`（`docs/evidence/full-suite-v3924.txt`）。
- 说明：该测试覆盖事务中途强制退出的 SQLite 回滚与恢复；采集 Pending 仅在内存、进程崩溃窗口
  仍存在（未在本版解决）；P1-02 精确模型名/版本、模型未给 sourceTurnId 的多轮归因；
  P1-03 共享内容变更后不自动重新评估等仍未达标。

## 30. v3.9.25 补丁（`a578bee`，tag `v3.9.25`，package 3.9.25）

- **P1-02（部分）**：`memory_facts.source_model`、`memory_fact_evidence.model`、
  `memory_summary_versions.source_model` 记录 LLM 实际路由模型名（旧库幂等补列；规则/旧数据 NULL）。
  LLM 事实抽取把 `resolveRoute(ctx,{}).model` 传入 `applyFacts`；合并时 `COALESCE` 补齐模型；
  `runSummary` 写摘要版本时记录 `source_algorithm='llm'` 与当前路由模型。
  `smoke` 断言 LLM 事实 `sourceModel='deepseek-flash'`。
- 全量 42 个入口 `TOTAL=42 FAIL=0`（`docs/evidence/full-suite-v3925.txt`）。
- 仍未达标：独立模型版本号/算法版本号（仅有路由模型名）、模型未给 sourceTurnId 时的多轮归因、
  采集 Pending 进程崩溃窗口、共享内容变更后不自动重新评估等。

## 31. v3.9.26 补丁（`d27a970`，tag `v3.9.26`，package 3.9.26）

- **P1-03（部分）**：`shared_knowledge_assessments` 增加 `assessed_content_hash`（旧库幂等补列）；
  评估时记录共享正文 SHA-256；`getAssessment`/`listAssessments` 发现当前正文哈希变了就保留旧评估并
  返回 `stale=true`；重新评估新正文会更新哈希并恢复 `stale=false`。
- 新增 `test/v3926-assessment-staleness.test.mjs`（3 项）；全量 43 个入口 `TOTAL=43 FAIL=0`
  （`docs/evidence/full-suite-v3926.txt`）。
- 仍未达标：stale 后仍需显式重新评估（不自动调用模型重评）；独立模型版本号、模型未给
  sourceTurnId 的多轮归因、采集 Pending 进程崩溃窗口等。

## 32. v3.9.27 补丁（`84dd5e2`，tag `v3.9.27`，package 3.9.27）

- **P1-02（部分）**：`character_versions` 增加 `source_model`（旧库幂等补列）；
  `runCharacterStep` 记录 LLM 成功生成时的路由模型名，`character.save`/`versions()` 落库并输出；
  规则兜底与旧数据保持 NULL；`character.test` 断言 `sourceModel='deepseek-flash'`。
- 全量 43 个入口 `TOTAL=43 FAIL=0`（`docs/evidence/full-suite-v3927.txt`）。
- 仍未达标：独立模型版本号（目前为路由模型名）；stale 后仍需显式重新评估；模型未给
  sourceTurnId 的多轮归因；采集 Pending 进程崩溃窗口等。

## 33. v3.9.28 补丁（`0574efb`，tag `v3.9.28`，package 3.9.28）

- **P1-02（部分）**：`maybeExtractEntityFacts` 对单轮批次用 `internalOwnerScope` 传入
  `sessionId` + `turnId`；`memory.entityApplyExtraction` 透传，`entities.applyExtraction` /
  `addFact` 写入 `entity_facts.turn_id/session_id`。多轮批次保持 NULL（不伪造）。
- 全量 43 个入口 `TOTAL=43 FAIL=0`（`docs/evidence/full-suite-v3928.txt`）。
- 仍未达标：独立模型版本号；stale 后仍需显式重新评估；多轮批次 LLM 事实/实体事实无
  sourceTurnId 时仍 NULL；采集 Pending 进程崩溃窗口等。

## 34. v3.9.29 补丁（`38f3a69`，tag `v3.9.29`，package 3.9.29）

- **P1-03（部分）**：`collect.rememberPending` 改为先调用 `setPending` 写 DB（同步 SQLite），
  只有写库成功后才把新 Pending 放入内存 Map；写库失败不置内存、collect 不推进水位（等待重放）。
  清理了旧的“超长头截断”过时注释（v3.9.1 起已不截断）。
- 全量 43 个入口 `TOTAL=43 FAIL=0`（`docs/evidence/full-suite-v3929.txt`）。
- 仍未达标：SQLite COMMIT 与 DSH 事件重放之间极短的 Host 窗口（需 Host 支持）；独立模型版本号；
  stale 后仍需显式重新评估；多轮批次无 sourceTurnId 时来源仍 NULL 等。

## 35. v3.9.30 补丁（`41d89f2`，tag `v3.9.30`，package 3.9.30）

- **P1-02（部分）**：`cognitive_profile_events` 增加 `source_episode_id` / `source_turn_ids`
  （旧库幂等补列）；`cognition.updateProfile` 接受并记录来源，`profileHistory()` 输出；
  `cognitiveIngest` 的 experience-integration 更新传入本批 episodeId 与 turn ids；
  `cognitiveProfileUpdate`/`cognitiveProfileRebuild` 透传可选来源；未给/旧数据保持 NULL/`[]`。
- 全量 43 个入口 `TOTAL=43 FAIL=0`（`docs/evidence/full-suite-v3930.txt`）。
- 仍未达标：独立模型版本号；stale 后仍需显式重新评估；多轮批次无 sourceTurnId 时来源仍 NULL；
  SQLite COMMIT 与 DSH 事件重放之间的 Host 侧极短窗口等。

## 19. v3.9.14 补丁（`b72d396`，tag `v3.9.14`，package 3.9.14）

- **P1-02（部分）**：`mood.history()` 返回的轨迹增加 `sourceSessionId` / `sourceSeq` 字段，可回溯到
  触发该次情绪变化的会话/事件序号；非轮次触发保持 null。全量 40 入口 `TOTAL=40 FAIL=0`
  （`docs/evidence/full-suite-v3140.txt`）。
- 仍未达标：P0-03 剩余低层直通与 Host 身份边界；P1-02 主体（证据表/模型版本/summary 来源区间/persona/character 来源 refs）；
  P1-03 剩余旧评估取舍、真实崩溃注入测试。
