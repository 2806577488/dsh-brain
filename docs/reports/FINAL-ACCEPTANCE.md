# 最终验收报告（dsh-brain 工程整改与 Phase 5 架构升级）

- **最终代码 Commit SHA：** `ba4b9827dd823f3a6a75fa98df76679cc0b10de3`
- **Tag：** `v3.12.6`（指向上述代码提交）
- **版本：** `package.json` = `3.12.6`
- **Schema：** `SCHEMA_VERSION = 14`（新增表均为幂等 additive 创建；原始表未被改写）
- **最终测试入口：** 53 个
- **PASS / FAIL：** **53 PASS / 0 FAIL**
- **最终测试证据：** `docs/evidence/full-suite-v3126.txt`
- **最终性能证据：** `docs/evidence/phase5-benchmark-v3126.txt`
- **报告/文档提交：** 本报告及同批报告修订位于 `v3.12.6` 之后的 `main` 文档提交；
  最终代码基线始终以 `git rev-parse v3.12.6^{commit}` 为准。
- **验收日期：** 2026-12-20

> 核验命令：`git rev-parse HEAD` 在代码发布时为 `ba4b982...`；`git show v3.12.6:package.json`
> 应为 `"version":"3.12.6"`；`docs/evidence/full-suite-v3126.txt` 末行应为 `TOTAL=53 FAIL=0`。

## 1. 最终基线确认

| 项目 | 值 |
|---|---|
| 分支 | `main`（已推送 origin） |
| 最终代码 Commit | `ba4b9827dd823f3a6a75fa98df76679cc0b10de3` |
| Tag | `v3.12.6` |
| package | `3.12.6` |
| Schema | `14`（`src/db.js` `SCHEMA_VERSION`；`meta.schema_version` 与 `PRAGMA user_version` 均为 14） |
| 新增表（幂等） | `memory_derived_jobs`、`memory_search_terms`、`recall_anchors` |
| 新增列（幂等） | `character_versions.previous_version/evidence_episode_ids`、`recall_misses.character_id`、`recall_item_stats.character_id` 等 |
| 全量入口 | 53（原有 38 + 15 个新增回归入口） |
| 最终结果 | `TOTAL=53 FAIL=0` |

**基线再确认**：任务书给出的基线 v3.9.30 / 41d89f2 / 43 入口已过期；本轮从实际仓库确认分支/HEAD/tag 后
按阶段重新建立基线，未沿用旧测试结果作为最终证明。历史证据文件（v3100…v3125）仅作为阶段证据；
最终验收只引用 `full-suite-v3126.txt` 与 `phase5-benchmark-v3126.txt`。

## 2. 分阶段完成情况

| 阶段 | 交付 | 证据 |
|---|---|---|
| A：P0 人格角色隔离 | 完整调用链固定批次 owner；Character Store 显式 characterId；人格版本/证据按角色；异步切换不串写；多角色缺省拒绝 | `docs/reports/P0-CHARACTER-ISOLATION-REPORT.md`；`test/v3100-character-isolation.test.mjs`（6 项）；代码 tag `v3.10.0` `a4c5db1` |
| B：P1 派生任务恢复 | `memory_derived_jobs` 状态机、重试、崩溃恢复、幂等、历史缺失回填 | `docs/reports/DERIVED-JOB-RECOVERY-REPORT.md`；`test/v3110-derived-jobs.test.mjs`（7 项）；v3.11.0/v3.11.1 |
| B：P1 setCharacter/边界/自适应 | `setCharacterChecked` owner 校验 + 错误原因；多角色 no-bound 拒绝；五插件应用层认证边界文档；access 与召回学习状态角色作用域（v3.11.2–v3.11.4） | `docs/SECURITY-BOUNDARY.md`；`v3112-set-character-ownership.test.mjs`（5）；`v3113-access-role-scope.test.mjs`（4）；`v3114-learning-role-scope.test.mjs`（6） |
| C：Phase 5 架构设计 | `docs/PHASE5-ARCHITECTURE.md` 设计先提交（`5e0228a`，早于 Phase 5 实现代码） | 文档；设计数据模型/锚点/多级召回/来源证据/上下文/角色/性能/重建 |
| D：Phase 5 实现 | D1/D2 v3.12.0：原始检索、倒排索引、原文定位/上下文窗口；D3 v3.12.1：锚点；D4/D5 v3.12.2：实体/Episode/观点/时间追溯、上下文证据组织；D6/D7 v3.12.3：相似经历/角色隔离/性能；v3.12.4：多方式统一入口 + anchor 联动；v3.12.5：分页修复；v3.12.6：缓存、整表重建、锚点驱动查询 | `docs/reports/PHASE5-RECALL-EVIDENCE.md`；`v3120`–`v3124` 共 31 项断言场景；`docs/evidence/full-suite-v3126.txt` |
| E：独立验收 | 本报告；最终 Commit/Tag/版本/Schema/53 入口/53 PASS/0 FAIL 固定 | 本文件、`PHASE5-RECALL-EVIDENCE.md`、P0/DERIVED 报告附注 |

## 3. 验收标准逐项核对

### 3.1 P0（必须全部通过）

| 验收项 | 验证 | 结论 |
|---|---|---|
| 人格自动演化完整角色隔离 | 批次行内 characterId 贯穿 `maybeUpdateCharacter → runCharacterStep → CharacterStore`；`v3100` 第 1、4 项 A/B 定义/版本互不含对方 | 通过 |
| Character Store 不发生跨角色覆盖 | `v3100` 第 5、6 项：多角色缺省安全拒绝；Store 显式重载只写 c-VA/c-VB | 通过 |
| 人格历史版本按角色独立 | `character_versions` 按 character_id 与来源过滤；`v3100` 第 2、4 项 | 通过 |
| 异步人格更新不受角色切换影响 | `v3100` 第 3 项：A 模型等待期间切 B，释放后仍只写 c-AsyncA 版本 | 通过 |
| 人格证据不跨角色污染 | `v3100` 第 2、4 项：版本 `evidence_turn_ids/evidence_episode_ids/previous_version` 只引用本角色 | 通过 |

### 3.2 P1（必须全部通过）

| 验收项 | 验证 | 结论 |
|---|---|---|
| Consolidator 派生失败可以恢复 | `v3110` 7 项：entity/cognitive 注入失败 → failed 保留 last_error；重试 attempts=2 → completed；崩溃 processing 恢复；历史缺失回填 | 通过 |
| 原始记忆不受派生失败影响 | 同一测试断言 failed 后原文/角色/consolidated 不变，恢复后仍不变；v3120–v3124 各索引/锚点/上下文测试同样断言长期表不变 | 通过 |
| setCharacter 具有可靠所有权验证 | `v3112`：owner_id 已登记后仅同一 owner 可改绑；仅凭 sessionId 或错误 owner 拒绝且原绑定保留；缺 role/unknown char/invalid session 明确错误；切换不改历史 turn character_id。**限制**：owner 未登记的历史绑定不被强制、Host 必须提供可信 ownerId（见 §4） | 在“已登记 owner 的绑定 + Host 提供主体”的保证范围内通过；Host 能力见残余 |
| 外部服务访问边界清晰 | `docs/SECURITY-BOUNDARY.md`：五插件内部应用层认证范围、原始 ctx.get 对第三方开放、Host 级隔离未提供；`v3917-bundle-auth` 通过 | 通过（文档明确边界；不宣称 Host 级隔离） |
| 所有工作记忆及自适应状态按角色隔离 | v3.11.3 access 统计/auto 状态/会话键按角色；v3.11.4 词/特征权重带角色前缀、misses/items character_id；wm_state/会话临时态原已 observationKey(session, character)；v3121 锚点角色+会话隔离；v3126 搜索缓存角色作用域 | 通过（就本仓库五插件内部数据路径） |
| 长期记忆来源链路完整 | 既有 v390 系列 + v3100 证据 + v3120–v3124 证据来源/原文断言 | 通过 |
| 不存在未受控的原始记忆淘汰路径 | v3.9.0 无损约束测试仍在 53 入口中；本轮新路径 `reset` 只清索引/锚点/派生表，不删 `memory_turns`；v3123 重建/删索引/缓存后原文行数/长度不变 | 通过 |

### 3.3 Phase 5 核心验收（任务书第十四节）

| 验收项 | 验证证据 | 结论 |
|---|---|---|
| 长期记忆完整保存 | `memory_turns` 未被召回/索引/锚点/上下文/缓存路径改写；v3120 原文逐字、v3121 计数、v3123 2000 轮行数/长度、v3124 四表计数、各索引重建前后 deepEqual | 通过 |
| 工作记忆可以作为召回锚点 | `recall_anchors` 8 类 kind；`recallAnchorRebuild` + `context.recallEvidence` 无 query 从 task/topic 生成线索（v3124 第 4 项） | 通过 |
| 工作记忆清空后能够重新召回 | `v3121` 第 3–5 项：清空 A 锚点 → 原文仍在 → 重建任务锚点 → 再次 `recallOriginal/recallSearch` 找到同一原文；长期表计数不变 | 通过 |
| 能够从锚点逐层找到历史记忆 | `recallLookup` / `recallExpand`：entity → facts+turn；episode → episode+observations+turns；belief → belief+changes+evidence turns；turn → 上下文；time → 原文（v3122、v3124） | 通过 |
| 能够精确定位具体原始轮次 | `recallTurn(turnId)`；`recallTurnContext`；`recallSearch` 证据 `sourceTurnId`；v3120 第 1–4 项 | 通过 |
| 能够在需要时获取完整原文 | `recallOriginal` / `recallSearch` evidence `originalText.user/assistant`；`context.recallEvidence(mode:'original')` 输出完整原文（v3120 第 2 项、v3122 第 7 项） | 通过 |
| 相似经历不会混淆 | v3123 第 1、2 项：项目甲/乙两个相似评审均检索到但 entity/episode 展开各自只含本事件 fact/turn；不同 project source identity 正确 | 通过 |
| 不同角色不会发生越权召回 | v3120 第 3/6 项；v3122 第 6 项；v3123 第 3 项；v3124 第 2 项：跨角色 search/turn/expand/lookup 全拒绝或只返回自有 | 通过（私有记忆路径；共享知识见 §4） |
| 召回结果能够追溯来源 | 每条证据带 kind/id/characterId/derived/trust/sourceTurnId(s)/sourceEpisodeId/at；`entity_fact`/`belief` 的 `sourceTurnId` 指向同角色真实 turn（v3122 第 1、3 项） | 通过 |
| 上下文构建不会修改长期记忆 | `context.recallEvidence` 只读；v3122 第 7/8 项、v3124 第 3/4 项均断言长期四表计数不变；只写 `recalled_ref` 锚点（辅助表） | 通过 |

**核心验收结论：通过。** 本次未发现任何长期记忆完整性测试失败；53 个入口全部 PASS。

## 4. 未解决问题与明确边界（必须知悉）

1. **Host 级隔离与外部第三方插件（范围限制）**：本仓库只实现五个内部插件之间应用层身份/权限
   门面（`bundle-auth`）。第三方插件直接 `ctx.get('brainMemory')` 等原始服务、直接访问 DB 文件、
   同进程堆读取等不在防护范围；当前 Host 不提供不可伪造调用主体。详见 `docs/SECURITY-BOUNDARY.md`。
   用户已明确 P0-03 只关心本仓库五个插件，因此不将第三方保护写成已实现。
2. **setCharacter 的 Host 前置条件**：`owner_id` 非空的已有绑定会强制 owner 匹配；但历史上
   `owner_id IS NULL` 的旧绑定、以及未提供可信 ownerId 的新绑定仍可被仅持 sessionId 的调用修改。
   `/brain character set` 从 `invocation.ownerId`/`invocation.userId`/`invocation.agent.ownerId` 中取
   可选 owner 线索；如果 Host 不提供，则无法对“无 owner 旧绑定”提供主体级证明。要完整实现
   “只有授权主体才能修改”，需 DSH Host 传入可信 ownerId（并清理/迁移旧无 owner 绑定）。
   当前 `v3112` 测试覆盖了“已登记 owner 的可靠验证”与单角色 self-fallback 日志，未宣称覆盖 Host
   不提供主体的场景。
3. **语义检索**：`src/recall5.js` 当前实测的是自建倒排关键词/精确短语检索，以及 entity/Episode/
   belief/time/source 追溯。没有接入 embedding 模型/向量库；`PHASE5-ARCHITECTURE.md` 的语义 provider
   路径为设计预留、**未启用未实测**。同样未使用 SQLite FTS5（设计允许自建倒排替代）。
4. **共享知识未并入 Phase 5 `recallSearch`**：Phase 5 新召回入口只查当前角色私有表；
   `shared_knowledge`/grant 的授权校验仍由既有共享知识 API 与 `cognitiveContext` 路径负责
   （v3.3.1 等回归通过），但 `recallSearch` 不会返回经授权的共享知识。也就是“未越权泄露”已满足，
   “共享知识经授权可被 Phase 5 新入口召回”**未实现**。
5. **默认系统提示词未自动使用 Phase 5 入口**：`context.recallEvidence` 是 Phase 5 的上下文组织 API
   （可配置/调用，支持原文/派生标签、锚点生成线索、自动 recalled_ref）；默认 `buildContextText`
   旧路径保持原行为以避免影响既有部署。若要求“每轮自动注入 Phase 5 召回结果”，还需在下一版本
   显式接入默认组装流程并重新跑提示词兼容测试。
6. **倒排索引范围**：`memory_search_terms` 当前索引 `memory_turns` 原文；fact/episode/observation/
   belief/entity_fact 通过 `recallExpand`（按 entity/episode/belief/time/turn）和原有 legacy recall
   访问，尚未为每种派生表建立独立全文索引。
7. **P1 既有派生任务残余**：无定时退避调度器、无最大重试次数/死信隔离；`entityExtractMode: llm` 的
   异步字段抽取未 job 化（v3.11.0/3.11.1 报告已声明，最终仍未改变）。
8. **索引整表损坏**：若运行中 `memory_search_terms` 被删除，未缓存的 `recallSearch` 会返回
   `index-or-query-failed`；调用 `recallRebuildIndex(characterId|null)` 可重建表并恢复；
   已缓存的同查询结果在缓存命中期间仍可返回（缓存只影响性能，原文未变）。索引整表损坏不会自动
   静默修复（需调用重建），这是防误判的显式失败行为。
9. **性能数据环境**：2000+ 轮基准来自本机 Node v24 / SQLite 临时库单次实测（重建约 610 ms、
   关键词搜索约 31 ms、精确 token 约 6 ms），不是跨机器 SLA；测试断言查询计划使用覆盖索引并设宽
   时间上限。
10. **旧报告版本**：P0 报告正文绑定 `v3.10.0`，派生报告正文绑定 `v3.11.0`（含 v3.11.1 补丁）；
    两份报告末尾已追加最终基线附注，最终验收只以 `v3.12.6` 的 53 入口证据为准。

## 5. 独立验收结论

**结论：Phase 5 核心验收与 P0/P1 必过项在已声明边界内通过（有条件通过，不是对未实现扩展的无保留
完整实现声明）。**

- 通过依据：最终代码基线固定为 `v3.12.6` / `ba4b982...` / Schema 14；最终全量 53 入口 53 PASS/0 FAIL；
  P0/P1 核心要求与 Phase 5 第十四节十项核心验收逐项有测试断言与代码证据；所有长期表完整性断言未失败；
  设计文档先于实现提交；5 份报告齐备并绑定最终代码基线。
- 不通过/未完成部分：上述 §4 第 1–10 项。其中第 1–2 项是 Host/用户范围前置条件（已按要求在安全文档
  明确限定），第 3–5 项是 Phase 5 的扩展检索/默认集成能力缺口，第 6–10 项是范围/工程残余。
- 因此本报告**不宣称**“语义向量召回、默认每轮 Phase5 自动注入、共享知识 Phase5 召回、Host 级隔离、
  setCharacter 对无 owner 旧绑定的主体证明”已实现；这些均已显式列为未解决问题。

**建议对外表述**：`v3.12.6` 是“Phase 5 核心召回体系（锚点/倒排检索/原文定位/关联追溯/上下文组织/
角色隔离/缓存与索引重建）与 P0/P1 整改的有条件验收版本”，而非所有 Phase 5 扩展项的最终完成版。

## 6. 升级与回滚说明

### 升级到 v3.12.6

1. 停止 dsh-brain 相关插件/进程，备份 `brain.db`（以及 `-wal`/`-shm` 若存在）——原始记忆绝对优先。
2. 部署 tag `v3.12.6`（`ba4b982...`）。启动时 `ensureSchema` 幂等执行：
   `CREATE TABLE IF NOT EXISTS` 新表（`memory_derived_jobs`、`memory_search_terms`、`recall_anchors`）、
   `ensureColumn` 补列；不删除、不重写旧 `memory_turns`/facts/episodes 等原始/派生表。
3. 验证：`PRAGMA user_version` 与 `meta.schema_version` 应为 14；`memory_turns` 行数/内容与备份核对。
4. 建议对每个角色调用 `memory.recallRebuildIndex(characterId)`（或 `null` 全量）建立/校验倒排；
   之后新原文入库会自动增量索引；`recallIndexStats` 核对 `indexedTurns`。若索引损坏，重复该调用即可。
5. 跑全量 53 入口（见 `docs/evidence/full-suite-v3126.txt`）确认 `TOTAL=53 FAIL=0`。

### 回滚

1. 停止插件进程，恢复升级前 `brain.db` 备份（最安全、可恢复任何派生表状态）。
2. 若只回退代码而不恢复库：旧版本（≤v3.12.5）可忽略新增的 `memory_search_terms`/`recall_anchors`/
   `memory_derived_jobs` 表；`SCHEMA_VERSION` 仍为 14，无破坏性降级标记。已新增的 `recall_misses`/
   `recall_item_stats.character_id` 列对旧代码无害（旧代码忽略）。**不要**为回滚删除或重建
   `memory_turns`，也不要删除旧库表。
3. 回滚后由旧版本自己的测试/行为接管；Phase 5 新 API 不在旧版本中。恢复后重新启动并检查 `user_version`。

## 7. 五份报告清单

1. `docs/reports/P0-CHARACTER-ISOLATION-REPORT.md`
2. `docs/reports/DERIVED-JOB-RECOVERY-REPORT.md`
3. `docs/PHASE5-ARCHITECTURE.md`
4. `docs/reports/PHASE5-RECALL-EVIDENCE.md`
5. `docs/reports/FINAL-ACCEPTANCE.md`（本文件）
