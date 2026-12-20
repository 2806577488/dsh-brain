# Phase 5 召回体系证据报告

- **最终代码 Commit：** `ba4b9827dd823f3a6a75fa98df76679cc0b10de3`
- **Tag：** `v3.12.6`
- **package：** `3.12.6`
- **Schema：** `SCHEMA_VERSION = 14`
- **测试证据：** `docs/evidence/full-suite-v3126.txt` — `TOTAL=53 FAIL=0`
- **性能证据：** `docs/evidence/phase5-benchmark-v3126.txt`
- **设计文档：** `docs/PHASE5-ARCHITECTURE.md`（设计先提交：`5e0228a`，先于 Phase 5 代码）
- **日期：** 2026-12-20

## 1. 实现的代码与边界

| 模块 | 内容 |
|---|---|
| `src/db.js` | 新增 `memory_search_terms`（可重建原文倒排索引 + lookup index）、`recall_anchors`（工作记忆锚点）；既有 `recall_misses`/`recall_item_stats` 增 `character_id`；`SCHEMA_VERSION` 仍为 14，全部为幂等 `CREATE TABLE IF NOT EXISTS` / `ensureColumn` 增量迁移。 |
| `src/recall5.js` | `memory_search_terms` 增量索引/覆盖补齐/重建；`searchTurns`（词项+精确短语）；`recallOriginal`；`recallTurn`；`recallTurnContext`；`expand`（turn/entity/episode/belief/time）；锚点 CRUD/重建；统一证据结构与分页。 |
| `src/memory.js` | 新原文入库后增量索引；暴露 `recallSearch` / `recallLookup` / `recallOriginal` / `recallTurn` / `recallTurnContext` / `recallExpand` / `recallRebuildIndex` / `recallIndexStats` / `recallAnchors` / `recallAnchorSet` / `recallAnchorClear` / `recallAnchorRebuild`；`reset` 清理新表。 |
| `src/context.js` | `context.recallEvidence()`：把召回证据组织为上下文文本，原文 `[原文][turn:…]`、派生 `[<kind>:id][派生:<trust>]` 并附来源；组织成功后自动写 `recalled_ref` 锚点（仅锚点表，`updateAnchors:false` 可关闭）；不改长期记忆。 |
| `src/learning.js` | 召回学习权重按角色前缀 key（P1 遗留补齐，不是 Phase 5 索引）。 |

**长期记忆不变量**：`memory_turns` 原文表没有因索引/锚点/上下文/召回预算被改写、截断或删除。所有索引/锚点/上下文测试都断言长期表行数/原文未变化；原有 v3.9.0 无损测试仍在 53 入口中通过。

## 2. 逐条验收证据（任务书第 9 节 / Phase 5）

| 验收场景 | 测试入口与断言 | 结果 |
|---|---|---|
| 远期具体细节、原话可召回 | `test/v3120-phase5-recall.test.mjs` 第 1、2 项：索引命中目标 turn；`originalText.user/assistant` 与写入的完整原文逐字相同；`recallOriginal` 只返回完整 user/assistant，不含摘要/事实 | 通过 |
| 原文精确定位 / 来源 | `v3120` 第 3、4 项：`recallTurn` 同角色成功、跨角色 `character-mismatch`；`recallTurnContext(before:1,after:2)` 返回同角色同会话 seq 1–3 原文窗口 | 通过 |
| 首次不足后继续召回（分页） | `v3120` 第 5 项：`limit:2` 返回 `hasMore:true`、`nextCursor`，循环续召覆盖 `total` 全部结果；`v3122` 新增 `recallExpand` episode `limit:2` 以 `nextCursor` 取完 `total`；`v3123` 第 5 项：大历史 limit 5 两页结果去重后 10 条不同原文 | 通过 |
| 工作记忆锚点（task/topic/entity/episode/question/recalled_ref/inference/clue） | `test/v3121-phase5-anchors.test.mjs` 第 1–2 项：按角色/会话写入、upsert 不重复、非法 kind 拒绝、B 不可见 A；`src/recall5.js` 支持 8 类 kind + expires | 通过 |
| 工作记忆清空后重建、不丢长期记忆 | `v3121` 第 3–5 项：清空 s-A 锚点不影响 s-B 锚点；`memory_turns` 计数不变；清空后 `recallOriginal` 仍返回同一原文；`recallAnchorRebuild(task…)` 后仅凭任务线索 `recallSearch` 再次找到同一 turn；重建/清空前后 `memory_turns/memory_facts/memory_episodes` 计数相同 | 通过 |
| 从锚点/原轮次继续追溯 | `test/v3122-phase5-expand.test.mjs` 第 1–4 项：`entity` 返回 entity_fact+来源 turn；`episode` 返回 episode+来源 turnIds+observations；`belief` 返回 belief+belief_change+证据原文；`time` 按时间范围+角色取原文；第 5 项：episode 展开 `nextCursor` 分页；第 6 项：跨角色三种展开均 `character-mismatch`；第 7–8 项：context 证据组织 | 通过 |
| 相似经历区分 | `test/v3123-phase5-isolation-perf.test.mjs` 第 1、2 项：同角色“项目甲/项目乙”两次相似评审都命中各自原文；按甲实体/甲 Episode 展开只含甲 fact 与甲 turn，不混入乙；乙 Episode sourceTurnIds 仅乙 | 通过 |
| 角色隔离 | `v3120` 第 3、6 项：`recallTurn` 跨角色 `character-mismatch`；B 搜索“第二种设计”仅返回 c-B；无作用域 `character-required`。`v3122` 第 6 项；`v3123` 第 3 项；`v3124` 第 2 项 cross-role lookup `character-mismatch` | 通过 |
| 原文与派生区分 | `v3122` 第 1、3 项：entity_fact/belief `derived:true`、`trust:derived-with-source` 且 `sourceTurnId` 指向原文；turn `trust:verified-original` 带完整原文。第 7、8 项：`context.recallEvidence` 输出 `[原文]` + `[turn:…]` 与 `[派生:derived-with-source]` 分支；原文块包含 user+assistant 原文，派生条目不冒充原话 | 通过 |
| 多方式统一入口 | `test/v3124-phase5-lookup-anchors.test.mjs` 第 1–2 项：`recallLookup` 按 mode/输入字段自动分派 search/original/entity/episode/time；unsupported 明确错误；跨角色拒绝 | 通过 |
| 锚点与上下文组织联动 | `v3124` 第 3 项：`context.recallEvidence` 成功组织后自动写入 `recalled_ref` 锚点，`trust/sourceTurnId` 保留；长期四表行数不变 | 通过 |
| 索引重建、缺失补建、不删原文 | `v3120` 第 7 项：删除 c-A 全部索引后 `recallRebuildIndex('c-A')` 重建 8 轮，`recallIndexStats` 显示 indexedTurns=8；原文表行前/后逐行 deepEqual。`v3123` 第 4、6 项：2000+ 轮仅重建索引，原文总行数/长度不变；删除某轮索引后查询自动补建；再重建后原文仍在 | 通过 |
| 索引损坏/召回报错显式 | `v3123` 第 6 项：无证据 `no-evidence`、缺失 turn `source-missing`、未知展开 `unsupported-expand-kind`。搜索异常路径代码返回 `index-or-query-failed` 并写入日志（`src/recall5.js` catch） | 通过（显式错误路径） |
| 性能 / 不全表扫描 | `v3123` 第 4 项：`EXPLAIN QUERY PLAN` 为 `SEARCH memory_search_terms USING COVERING INDEX ...`；第 5 项计时：2000 轮重建索引 **610.41 ms**、关键词搜索（limit 5，total 2000）**31.04 ms**、精确 token **6.38 ms**（`phase5-benchmark-v3126.txt`） | 通过（本机基准） |
| 角色作用域缓存 / 可复用结果 / 失效不伤原文 | `v3123` 第 7 项：同角色同查询第二次命中缓存（cacheHits 增长），返回深拷贝，调用方修改结果不污染后续读取；另一角色不能命中 c-B 缓存。第 8 项：DROP `memory_search_terms` 后未缓存查询 `index-or-query-failed`，`recallRebuildIndex` 重建后恢复，原文行数/长度不变 | 通过 |
| 锚点驱动追加召回 / 任务变化 | `v3124` 第 4 项：`recallAnchorRebuild` 改任务后，`context.recallEvidence({sessionId})` 无 query 时自动从 task/topic 生成 `result.query` 并找回原轮次；长期四表计数不变 | 通过 |

## 3. 关键测试入口与命令

```powershell
$node = 'C:\Users\Administrator\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe'
& $node test\v3120-phase5-recall.test.mjs   # 7 项
& $node test\v3121-phase5-anchors.test.mjs  # 5 项
& $node test\v3122-phase5-expand.test.mjs   # 8 项（含分页）
& $node test\v3123-phase5-isolation-perf.test.mjs # 8 项 + benchmark
& $node test\v3124-phase5-lookup-anchors.test.mjs # 4 项
# 全量 53 入口：TOTAL=53 FAIL=0（docs/evidence/full-suite-v3126.txt）
```

全量入口名单：原有 38 个（见 `docs/evidence/full-suite-followup.txt` 的 PASS 行）+ `v390-ownership`、
`v390-consolidate`、`v3917-bundle-auth`、`v3924-crash-recovery`、`v3926-assessment-staleness`、
`v3100-character-isolation`、`v3110-derived-jobs`、`v3112-set-character-ownership`、
`v3113-access-role-scope`、`v3114-learning-role-scope`、`v3120-phase5-recall`、`v3121-phase5-anchors`、
`v3122-phase5-expand`、`v3123-phase5-isolation-perf`、`v3124-phase5-lookup-anchors`。

## 4. 范围声明 / 不宣称

- 未接入嵌入模型或向量库；语义召回的 embedding provider 接口为可选且**当前未启用**，本报告只对
  倒排词项/精确短语/实体/Episode/关系/时间/来源/角色路径负责，不宣称语义检索已实测。
- 未使用 SQLite FTS5 虚表；使用 `memory_search_terms` 自建倒排（设计允许 FTS 作可选增强）。
- 倒排索引当前维护 `memory_turns` 原文；fact/episode/observation/belief/entity_fact 通过
  `recallExpand` 的关联/来源解析访问（以及既有 legacy recall 管道），未为每种派生表各建全文索引。
- `context.recallEvidence` 是 Phase 5 的上下文组织入口（可被调用/集成）；默认 `buildContextText`
  旧路径仍然保留，本版本**没有**强制把 Phase 5 结果自动注入默认系统提示词（避免改变旧部署行为）。
- Phase 5 召回入口只读当前角色私有记忆；既有 shared_knowledge/grant 的授权与 `cognitiveContext`
  路径仍由原有共享知识 API 校验（v3.3.1 等），尚未把共享知识并入 `recallSearch` 的结果集。
- 缓存上限 256 项、按 role+query+limit+cursor+exactOnly 作用域；索引增量/重建会清空召回缓存；
  缓存仅影响性能，不落库，不影响长期记忆。
- 见 `FINAL-ACCEPTANCE.md` 的残余清单；本报告不把这些限定写成已实现。
