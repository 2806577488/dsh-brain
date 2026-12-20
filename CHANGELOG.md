# 变更记录

## v3.12.6 — Phase 5：角色作用域召回缓存、索引整表损坏重建、锚点驱动追加召回

- `recall5.js`：`searchTurns` 增加角色作用域结果缓存（key 含 characterId/query/limit/cursor/exactOnly，
  返回深拷贝防调用方污染；新索引/重建时失效；上限 256；`recallIndexStats` 暴露 cacheEntries/cacheHits/
  cacheMisses）；缓存失效不影响长期原文。
- `recallRebuildIndex` 可用内置 DDL 重新创建被破坏/缺失的 `memory_search_terms` 及索引；整表删除后
  未缓存查询明确返回 `index-or-query-failed`，重建后恢复可查（`v3123` 第 8 项验证）。
- `context.recallEvidence` 未显式提供 query 时可从当前锚点的 task/topic/question/clue 组合检索线索；
  `recallAnchorRebuild` 改变任务后可重新组织上下文（`v3124` 第 4 项验证）。
- `v3123` 8 项、`v3124` 4 项；全量 **53 个入口**通过（`docs/evidence/full-suite-v3126.txt`）；
  基准见 `docs/evidence/phase5-benchmark-v3126.txt`。

## v3.12.5 — Phase 5 修复：turn 展开分页

- `recallExpand({kind:'turn'})` 由固定截断改为使用统一 `pageEvidence`：返回 `total/nextCursor/hasMore`，
  允许继续分页取回窗口内未展示原文（不再有 limit 截断且无 cursor 的情况）。
- `test/v3122-phase5-expand.test.mjs` 增加分页 cursor 使用场景（limit 2 逐页取完 episode 展开全部项）。
- 全量 **53 个入口**通过（`docs/evidence/full-suite-v3125.txt`）。

## v3.12.4 — Phase 5：多方式统一召回入口 + 上下文召回自动记录锚点

- memory 服务新增 `recallLookup(input)`：按 `mode` 或输入字段（`entityId`/`episodeId`/`beliefId`/
  `turnId`/`from`+`to`）自动分派到 keyword search / original / entity / episode / belief / turn / time，
  全部统一角色作用域、证据结构与明确错误（`unsupported-lookup-mode` 等）。
- `context.recallEvidence` 在组织成功上下文后自动把 evidence 写入 `recalled_ref` 锚点（仅锚点表，
  `updateAnchors:false` 可关闭）；长期表不变。`recallAnchorSet` 自动记录 trust/sourceTurnId/sourceEpisodeId。
- 新增 `test/v3124-phase5-lookup-anchors.test.mjs`（3 项：search/original、自动分派 entity/episode/time/
  unsupported/跨角色、context 自动记录 recalled_ref 且不改长期表）；全量 **53 个入口**通过
  （`docs/evidence/full-suite-v3124.txt`）。

## v3.12.3 — Phase 5 D6/D7：相似经历区分、角色隔离、索引重建与性能验证

- `recall5.js` 性能优化：索引覆盖快速检查（角色原文数 == 已索引不同 turn 数时跳过逐行 NOT EXISTS）；
  候选原文批量查询（分块 IN）、匹配词项仅为本页结果查询，避免大历史下 N+1 查询。
- 索引足够时不再做 LIKE 全量兜底扫描；`exactOnly` 或索引候选不足时保留精确短语回退。
- 新增 `test/v3123-phase5-isolation-perf.test.mjs`（6 项）：
  - 同角色项目甲/乙两个相似经历：搜索按原文命中但来源身份正确；按实体/Episode 展开不混入对方；
  - B 角色查询不得到 A 原文，跨角色 expand/recallTurn 返回 `character-mismatch`；
  - 2000+ 轮大历史：仅重建索引，原文行数/文本长度不变，`EXPLAIN QUERY PLAN` 使用覆盖索引；
  - 基准：重建 2000 轮索引约 600ms，关键词搜索（limit 5，total 2000）约 49ms，精确 token 约 6ms
    （本机 Node v24 / 临时库实测；见证据日志）；
  - 删除某轮索引自动补建/重建后原文仍在；无证据 `no-evidence`、缺失 `source-missing`、未知展开
    `unsupported-expand-kind` 均显式返回。
- 全量 **52 个入口**通过（`docs/evidence/full-suite-v3123.txt`）。

## v3.12.2 — Phase 5 D4/D5：深层追溯与上下文证据组织

- `recall5.js` / memory 服务新增 `recallExpand({kind,id|entityId|episodeId|beliefId,from,to,before,after,limit,cursor})`：
  - `turn`：原文上下文窗口；
  - `entity`：entity_facts（带 sourceTurnId/trust）+ 关联原文 turns；
  - `episode`：episode + 来源 turnIds 的原文 + observations；
  - `belief`：belief + belief_changes + 其 evidence_refs/source_turn_id 解析出的原文；
  - `time`：按角色 + 时间范围的原文 turns；全部按角色校验并分页。
- `context.recallEvidence({sessionId,query,mode:'original'|'search',evidence?,limit,cursor})`：
  把召回证据组织为上下文文本；原文用 `[原文][turn:…]` 与完整 user/assistant，派生条目用
  `[<kind>:id][派生:<trust>]` + 来源 turn 引用；支持传入 expand 证据；只读不改长期表。
- 新增 `test/v3122-phase5-expand.test.mjs`（7 项：entity/episode/belief/time 追溯、跨角色拒绝、
  context 原文模式、上下文派生/原文标签区分且长期表计数不变）；全量 **51 个入口**通过
  （`docs/evidence/full-suite-v3122.txt`）。

## v3.12.1 — Phase 5 D3：工作记忆锚点（按角色/会话可清空重建）

- 新增 `recall_anchors` 表（character_id/session_id/kind/key/value_json/source_turn_id/source_episode_id/
  expires_at；唯一 `(character_id, session_id, kind, key)`），支持 task/topic/entity/episode/question/
  recalled_ref/inference/clue 八类锚点。
- `recall5.js` / memory 服务新增 `recallAnchors`、`recallAnchorSet`、`recallAnchorClear`、
  `recallAnchorRebuild`：按角色/会话隔离，upsert 幂等，expires 过滤，重建仅清空 recall_anchors，
  不触碰 memory_turns/facts/episodes；重建可从 task 文本生成 topic/task、并接受 entities/episodes/
  questions/recalledRefs/inferences/clues。
- `memory.reset` 同步清理 `recall_anchors`。
- 新增 `test/v3121-phase5-anchors.test.mjs`（5 项：写入隔离/upsert、非法 kind 拒绝、清空 A 不影响 B 和原文、
  从任务重建并重新召回同一原文、锚点操作不改长期表计数）；全量 **50 个入口**通过
  （`docs/evidence/full-suite-v3121.txt`）。

## v3.12.0 — Phase 5 D1/D2：原始记忆统一检索、可重建索引与原文精确定位

- 新增 `memory_search_terms` 可重建倒排索引（character_id/source_type/source_id/term/weight/updated_at
  + lookup index），仅索引派生表，不改原文；新原文入库后增量维护，首次检索/重建可按角色补齐。
- 新增 `src/recall5.js` + memory 服务方法：
  - `recallSearch({sessionId?,query,limit,cursor,exactOnly})`：索引词项 + 精确短语 LIKE，
    返回带 `kind/id/characterId/derived/trust/sourceTurnId/originalText` 的证据、total、`nextCursor/hasMore`；
  - `recallOriginal(query,{sessionId,limit,cursor})`：只返回完整 user/assistant 原文轮次；
  - `recallTurn(turnId,{sessionId})` / `recallTurnContext(turnId,{before,after})`：原文定位与同角色同会话窗口；
  - `recallRebuildIndex(characterId?)` / `recallIndexStats(characterId?)`：索引重建与统计。
- 所有入口强制角色作用域；跨角色 turn 返回 `character-mismatch`；多角色无作用域返回 `character-required`；
  `reset` 清理 `memory_search_terms`。
- 新增 `test/v3120-phase5-recall.test.mjs`（7 项：原文命中、recallOriginal、跨角色拒绝、上下文窗口、
  cursor 续召、角色隔离、索引重建不改原文）；全量 **49 个入口**通过
  （`docs/evidence/full-suite-v3120.txt`）。

## v3.11.4 — 阶段 B（P1）：召回学习自适应统计按角色隔离

- `src/learning.js`：词权重 `recall_term_weights` 与特征权重 `recall_feature_weights` 用角色前缀 key
  （`self`/空沿用旧无前缀 key 兼容迁移，其他角色 `c:<characterId>|…`）；`termWeights/termFactor/
  featureWeights/writeTerm` 全部接受 characterId。
- `recall_misses` / `recall_item_stats` 增加 `character_id`（旧库幂等补列）；`recordMiss`/`recordInjection`/
  `applyAttribution`/`recentMisses`/`topTerms`/`stats` 接受并按角色过滤；`stats` 的 items/misses 按角色统计。
- memory 服务包装与 context 调用链（buildContextText / noteInjection / finalizeInjection / applyAttribution /
  recordRecallMiss / /brain learn）传当前角色；`recallFeatureWeights(characterId)`、`recallTermFactor(terms,
  characterId)` 等供内部按角色使用。
- 新增 `test/v3114-learning-role-scope.test.mjs`（6 项）；全量 **48 个入口**通过
  （`docs/evidence/full-suite-v3114.txt`）。

## v3.11.3 — 阶段 B（P1）：access 自适应状态按角色隔离 + 安全边界文档

- `context.js`：access shadow 统计由单一 `meta` key/缓存改为按角色作用域：
  self 沿用 `access.shadow.stats` 兼容 key，其他角色使用 `access.shadow.stats:<characterId>`；
  `accessAuto.stats` 改为 Map，`sessions` 键包含 `(characterId, sessionId)`；
  `effectiveAccessMode`/`noteAccessShadowStats`/`noteAccessShadowError`/`accessAutoStatus`/
  `clearAccessAuto` 都接受 characterId；assemble/preview/日志把 characterCtx.characterId 贯穿。
- `/brain access` 接收当前会话绑定的 characterId；`resetAccessAuto(characterId)` 只清该角色状态。
- 新增 `docs/SECURITY-BOUNDARY.md`：明确五插件内部应用层认证 vs 外部第三方插件/Host 级隔离边界、
  `setCharacter` owner 校验的限制、外部取用 `ctx.get('brain*')` 的范围，不再宣称 Host 级完整隔离。
- 新增 `test/v3113-access-role-scope.test.mjs`（4 项：独立 key、auto 只切 c-A、不影响 c-B、按角色 reset）；
  全量 **47 个入口**通过（`docs/evidence/full-suite-v3113.txt`）。

## v3.11.2 — 阶段 B（P1）：setCharacter 所有权与安全拒绝

- `setCharacterChecked(sessionId, characterId, {ownerId})` 返回 `{ok, reason, …}`：
  `invalid-session` / `character-required` / `unknown-character` / `owner-mismatch`；
  `setCharacter()` 保持旧返回形状，失败 null。
- 既有绑定登记过 `owner_id` 后，只有同一 ownerId 才能改绑；仅凭 sessionId 或别的 owner 拒绝，原绑定保持不变。
- 多角色下空 characterId 不再回落 `self`（`character-required`）；单角色 self-fallback 仍允许并记
  `session-character-self-fallback`。
- `characterOf(sessionId)` 多角色未绑定返回 null（不再静默 self）；单角色自增降级日志一次。
- `/brain character set` 使用 `setCharacterChecked`，从 `invocation.ownerId`/`userId`/`agent.ownerId` 取
  owner 并显示明确失败原因。
- 新增 `test/v3112-set-character-ownership.test.mjs`（5 项）；全量 **46 个入口**通过
  （`docs/evidence/full-suite-v3112.txt`）。

## v3.11.1 — 派生任务缺失识别与历史回填（P1）

- `consolidator.findMissingDerivedJobs({characterId?,sessionId?,limit?})`：根据已存在任务的
  `(job_type, character_id, turn_ids)` 覆盖集合，扫描已 `consolidated<>0` 但缺少派生任务记录的轮次。
- `consolidator.backfillDerivedJobs(options)` / `recoverDerivedJobs({backfill:true})`：为缺失轮次补建
  entity_ingest / cognitive_ingest 任务并执行补偿（只读原轮次，固定角色；已有 completed 不重复）。
- `v3110-derived-jobs` 增至 7 项：手工构造无 job 的历史 consolidated 轮次，找出 2 类缺失，回填后
  jobs completed、原轮次文本/角色不变；全量 45 入口通过（`docs/evidence/full-suite-v3111.txt`）。

## v3.11.0 — 阶段 B（P1）：Consolidator 派生任务恢复

- 新增 `src/derived-jobs.js` 与 `memory_derived_jobs` 表（job_id/job_type/character_id/session_id/
  batch_key/turn_ids/episode_id/status/attempts/last_error/created_at/updated_at/completed_at；
  唯一键 `(job_type, character_id, batch_key)` 保证幂等）。
- Consolidator 主事务提交时（facts/episode/summary/markConsolidated）在同一事务内入队
  `entity_ingest` / `cognitive_ingest` 派生任务；后续执行从原始轮次只读加载并固定 characterId，
  失败仅标 job `failed` + `last_error`，不回滚/删除原始轮次。
- `drainDerivedJobs`：启动/恢复时将遗留 `processing` → `pending` 并重试；成功 `completed`，
  `attempts` 累计，保留原错误，幂等重跑不重复 observations/relationships。
- `consolidateNow` 在无新轮次时也会恢复本 session 派生任务；插件 `subscribe()` 异步恢复全部遗留任务。
- 新增 `test/v3110-derived-jobs.test.mjs`（6 项：entity 失败、cognitive 失败、重试成功、幂等重跑、
  processing 崩溃恢复、原始轮次/角色不变）；全量 **45 个入口**通过（`docs/evidence/full-suite-v3110.txt`）。

## v3.10.0 — 阶段 A（P0）：人格自动演化完整角色隔离

- `src/character.js`：Character Store 的 `get/ensure/save/setMeta/versions/needsRevision` 全部接受显式
  `characterId`；`save` 同时支持 `(characterId, input)`；`runCharacterStep` 必须收到 `characterId`，
  缺失时返回 `{ok:false, reason:'character-required'}`，不再回退默认 `self`。
- `src/consolidator.js`：`maybeUpdateCharacter` 传入批次固定的 `characterId`；用
  `characterTurnCount(characterId)` 代替全局 `counts()`；`characterNeedsRevision(characterId, …)`、
  `characterRow(characterId)`、`runCharacterStep({characterId})` 全链路固定角色；人格更新占用改为
  按角色的 Set，不同角色互不阻塞。
- `src/memory.js`：新增 `characterScopeOrNull`；多角色且未显式给角色时
  `characterRow()/characterVersions()/saveCharacter()/renameCharacter()/characterNeedsRevision()` 安全拒绝/返回空，
  不再静默回退 `self`；新增 `characterTurnCount(characterId)`。
- `src/context.js`：角色注入段按会话绑定角色读取；`/brain who` 传入 sessionId 并固定角色，
  使用角色轮数统计与角色版本；`/brain character` 未绑定角色时显示明确错误。
- `src/db.js`：`character_versions` 幂等补列 `previous_version` / `evidence_episode_ids`；
  角色版本现在同时保存来源轮次、来源 episode、来源模型/算法、更新前版本。
- 新增 `test/v3100-character-isolation.test.mjs`（6 项：A/B 独立人格、A/B 版本来源隔离、
  异步切换后仍写 A、多角色缺显式角色安全拒绝、Store 显式角色重载）；全量 **44 个入口**
  通过（`docs/evidence/full-suite-v3100.txt`）。

## v3.9.30 — 认知档案事件记录来源 episode 与轮次（P1-02）

- `cognitive_profile_events` 增加 `source_episode_id` / `source_turn_ids`（旧库幂等补列）；
  `cognition.updateProfile` 接受并记录来源，`profileHistory()` 输出这两个字段。
- `cognitiveIngest` 的 experience-integration 更新传入本批 episodeId 与 turn ids；
  `cognitiveProfileUpdate`/`cognitiveProfileRebuild` 透传可选来源。
- 旧行/未给来源时保持 NULL/`[]`，不伪造；全量 43 入口通过（`docs/evidence/full-suite-v3930.txt`）。

## v3.9.29 — Pending 先落库成功再进内存，消除“内存有待配对、DB 没有”的窗口（P1-03）

- `collect.rememberPending` 改为先调用 `setPending`（同步 SQLite 写入）；只有写库成功
  才更新内存 Pending Map；写库失败不置内存、水位不推进（collect 根据 persisted 返回，等待重放）。
- 旧注释里“超长从头部截掉”已清理（v3.9.1 起已不截断）。
- 全量 43 个入口通过（`docs/evidence/full-suite-v3929.txt`）。

## v3.9.28 — LLM 实体事实单轮批次挂来源轮次/会话（P1-02）

- `entityApplyExtraction` 透传 `turnId` / `sessionId` 到 `entities.applyExtraction` / `addFact`；
  consolidator 的结构化实体抽取在**单轮批次**时传入该 turn id 与会话 id；多轮批次仍为 NULL。
- `entity_facts.turn_id` / `session_id` 在单轮 LLM 结构化抽取下不再为空（规则/多轮保持空，不伪造）。
- 全量 43 个入口通过（`docs/evidence/full-suite-v3928.txt`）。

## v3.9.27 — 角色版本记录 LLM 来源模型（P1-02）

- `character_versions` 增加 `source_model`（旧库幂等补列）；`runCharacterStep` 把当前路由模型名写入
  成功生成的角色版本；`character.save` 接收并落库，`versions()` 返回 `sourceModel`。
- 规则兜底/旧数据保持 NULL；`character.test` 断言 `sourceModel='deepseek-flash'`。全量 43 入口通过
  （`docs/evidence/full-suite-v3927.txt`）。

## v3.9.26 — 共享评估带正文哈希，内容变更后标 stale（P1-03）

- `shared_knowledge_assessments` 增加 `assessed_content_hash`（旧库幂等补列）；评估时记录
  当前共享正文 SHA-256；读取评估时若正文已变，保留旧评估并返回 `stale=true`。
- 重新评估新正文会更新哈希并恢复 `stale=false`；旧评估不删除。
- 新增 `test/v3926-assessment-staleness.test.mjs`（3 项）；全量 43 个入口通过
  （`docs/evidence/full-suite-v3926.txt`）。

## v3.9.25 — 事实与摘要版本记录 LLM 模型名（P1-02）

- `memory_facts` / `memory_fact_evidence` / `memory_summary_versions` 增加模型字段
  （旧库幂等补列；规则事实或旧数据保持 NULL，不伪造）。
- LLM 事实抽取将当前路由 `resolveRoute(ctx,{}).model` 写入 `sourceModel`；
  `mergeIntoDb` 合并时 `COALESCE` 补齐、证据行记 `model`。
- `runSummary` 写摘要版本时记录 `source_algorithm='llm'` 与当前路由模型名；
  consolidator 仍记录其 `consolidateMode`。
- `smoke` 断言 LLM 事实 `sourceModel='deepseek-flash'`；全量 42 入口通过
  （`docs/evidence/full-suite-v3925.txt`）。

## v3.9.24 — 真实进程崩溃注入测试（P1-03）

- 新增 `test/v3924-crash-recovery.test.mjs`：独立 Node 子进程在 `handle.transaction(...)`
  内写入新轮次/元数据后直接 `process.exit(9)`（模拟整理事务中途崩溃）；父进程重开同一库，
  断言未提交轮次与标记全部回滚、崩溃前已提交原文保留、恢复后可继续提交新事务。
- 全量 42 个入口通过（`docs/evidence/full-suite-v3924.txt`）。

## v3.9.23 — LLM 事实在提示中携带来源轮次标记（P1-02）

- 事实抽取提示为每段对话加 `[turn:<id>]` 标记，要求模型为每条事实输出
  `sourceTurnId`（跨多轮/不确定留空）；`parseDualFactList` 保留该字段。
- `applyFacts` 只接受**本批 turnIds 中存在**的 `sourceTurnId`，否则退回单轮批次自动归因；
  多轮无标记时仍为 NULL，不伪造。`smoke` 150 项通过；全量 41 入口通过
  （`docs/evidence/full-suite-v3923.txt`）。

## v3.9.22 — 单轮 LLM 事实精确来源轮次（P1-02）

- 批次只有一个来源轮次时，LLM 抽取的 user/self 事实 `source_turn_id` 指向该轮
  （多轮批次仍为 NULL，避免错误归因）；`source_algorithm='llm'` 不变。
- `smoke` 新增 `facts.llm-single-turn-source` 断言（150 项通过）；全量 41 入口通过
  （`docs/evidence/full-suite-v3922.txt`）。

## v3.9.21 — 角色版本记录来源轮次与生成算法（P1-02）

- `character_versions` 增加 `evidence_turn_ids` / `source_algorithm`（旧库幂等补列）；
  `character.save` 接收 `evidenceTurnIds`/`sourceAlgorithm` 并落库，`versions()` 输出这两个字段。
  consolidator 的角色步骤传入最后 8 轮证据 turn id；`/brain who revise` 同样传入。
- `character.test` 断言版本记录保留 `evidenceTurnIds` 与 `sourceAlgorithm='llm'`；
  全量 41 个入口通过（`docs/evidence/full-suite-v3921.txt`）。

## v3.9.20 — 人格自动变化记录来源会话/事件序号（P1-02）

- `persona_changes` 增加 `source_session_id` / `source_seq`（旧库幂等补列）；
  `writeTraits` 接收来源并随自动人格历史落库；`collect` 从采集回调传入来源；
  persona 插件 onTurn 传递 `turn.sessionId` / `turn.seq`；人工/基线变化保持 NULL。
- 全量 41 个入口通过（`docs/evidence/full-suite-v3920.txt`）。

## v3.9.19 — 摘要版本记录生成算法（P1-02）

- `memory_summary_versions` 增加 `source_algorithm`（旧库幂等补列）；`setSummaryForCharacter`
  记录生成算法，`appendSummary` 透传 `options.sourceAlgorithm`；consolidator 的摘要作用域传入
  `settings.consolidateMode`（当前测试基线为 rule）。
- `v390-consolidate` 断言每个摘要版本带 `source_algorithm='rule'` 与非空 `source_turn_ids`。
- 全量 41 个入口通过（`docs/evidence/full-suite-v3919.txt`）。

## v3.9.18 — 共享合并淘汰的旧评估保留审计副本（P1-03）

- S9 旧库合并重复共享快照时，被淘汰的旧 `shared_knowledge_assessments` 评估在删除前
  写入 `memory_quarantine`（reason=`shared-assessment-superseded`，payload=完整旧评估行）；
  仍保留的评估照常迁移到保留快照。
- 测试：`followup-v382` 新增「保留行上更旧评估被淘汰但保留审计副本」断言；全量 41 入口通过
  （`docs/evidence/full-suite-v3918.txt`）。

## v3.9.17 — 五插件内部认证（P0-03，按用户限定的五插件范围）

- 新增 `src/bundle-auth.js`：每个插件在 apply 时认领本 `ctx` 内唯一的不可伪造身份令牌，
  注册自己提供的 brain* 服务；跨插件取服务必须通过身份令牌 + 权限表解析受限门面。
- 四个 Host 插件的跨插件取值统一走认证代理：context → memory/mood/persona/context；
  mood/persona → 只可取 `brainMemory.characterForSession`；UI → 只可读快照/整理/重置所需方法，
  不可拿 `handle` / `rememberTurn` / `boundaryFor` 等。
- 外部插件不在本次认证范围；原始 `ctx.get('brain*')` 兼容面仍保留给它们/测试（按用户要求不关心其他插件）。
- 边界说明：同一 JS 进程内是应用层能力隔离，不是密码学/进程级隔离；可防五个插件正常 API 调用越权，
  防不了蓄意读取内存或改用原始 ctx 的平台级攻击。
- 测试：新增 `test/v3917-bundle-auth.test.mjs`（8 项：身份认领/伪造拒绝/UI 最小权限/ctx 隔离/真实插件与 UI 路由）。
- 全量 41 个入口通过（`docs/evidence/full-suite-v3917.txt`）。

## v3.9.16 — 事实多来源证据表（P1-02）

- 新增 `memory_fact_evidence`：事实每次被某轮/某算法支持时追加一行
  （fact_id、character_id、turn_id、session_id、source_kind、algorithm、created_at），
  同一事实可被多轮证据支持且不覆盖旧证据；UNIQUE(fact_id,turn_id) 幂等。
- 合并/新增/UNIQUE 忽略的写入路径都会追加证据；`reset` 一并清理；`v390-consolidate`
  校验规则事实带证据行。
- 全量 40 入口通过（`docs/evidence/full-suite-v3160.txt`）。

## v3.9.15 — 摘要版本记录来源轮次（P1-02）

- `memory_summary_versions` 增加 `source_turn_ids`（旧库幂等补列）；`setSummaryForCharacter`
  接收来源轮次并落库；`appendSummary` 透传 options.sourceTurnIds；consolidator 追加摘要传入本批
  turnIds；`runSummary` 每角色摘要传入该角色 ownerTurns ids。
- 全量 40 入口通过（`docs/evidence/full-suite-v3150.txt`）。

## v3.9.14 — 情绪历史读取暴露来源序号（P1-02）

- `rowToHistory` 增加 `sourceSessionId` / `sourceSeq` 字段，`mood.history()` 返回的轨迹可回溯到
  触发该次变化的会话/事件序号；非轮次触发为 null。
- 全量 40 入口通过（`docs/evidence/full-suite-v3140.txt`）。

## v3.9.13 — 人格基线覆盖前记录历史（P1-02/P1-03）

- `persona.setBaseline` 在改写 `persona_baseline` 前读取旧值；值有变化时把
  `old_value → new_value` 以 `reason='baseline'` 写入 `persona_changes`（status=applied），
  不再无迹覆盖人格基线。
- 全量 40 入口通过（`docs/evidence/full-suite-v3130.txt`）。

## v3.9.12 — Episode turnIds 校验（P1-02）

- `rememberEpisode` 只保留「真实存在且属于同一角色」的 `turnIds`；不存在/跨角色的 turnIds
  会被过滤并写 `episode-turnids-filtered` 日志（不再落悬空或伪造引用）；校验异常时清空 turnIds。
- 测试：`v390-ownership` 校验悬空 turnId 被过滤、真实 turnId 保留；全量 40 入口通过
  （`docs/evidence/full-suite-v3120.txt`）。

## v3.9.11 — 情绪历史记录来源会话/事件序号（P1-02 部分）

- `mood_history` 增加 `source_session_id` / `source_seq`（旧库幂等补列）；采集回调把
  `turn.sessionId`/`turn.seq` 传入 `mood.update`，appendHistory 落库来源会话与事件序号；
  时间衰减等非轮次触发保持 NULL（不伪造来源）。
- 全量 40 入口通过（`docs/evidence/full-suite-v3110.txt`）。

## v3.9.10 — snapshot 按角色作用域返回（P0-03）

- `memory.snapshot(options)` 改按当前作用域角色返回 summaries/facts/episodes/recentTurns/events；
  多角色无上下文返回空内容（不再全角色 dump）；`/brain` 总览与 `/brain memory` 调用传入 `sessionId`。
- 测试：`v390-ownership` 增加 snapshot 角色过滤断言；全量 40 入口通过
  （`docs/evidence/full-suite-v3100.txt`）。

## v3.9.9 — 领域扩展迁移更新前保留旧快照（P1-03）

- `migrateExtensions` 对每个成功迁移的扩展快照，更新前写入 `continuity_extension_history`
  （reason=`migrated`）；迁移失败不写历史/不改数据。
- 测试：`followup-v382` 校验迁移后旧 `data_json`（v1）仍可追溯且失败迁移不写历史；全量 40 入口通过
  （`docs/evidence/full-suite-v399.txt`）。

## v3.9.8 — 领域扩展快照更新前保留不可变历史（P1-03）

- `continuity_extension_data` 每次更新（含并发插入后转更新）前，把旧快照整行写入
  `continuity_extension_history`（含旧 data_json/domain/schema/status/updated_at）；
  `memory.reset` 一并清理该历史表。
- 测试：`followup-v382` 连续更新同一扩展并断言旧 `data_json` 仍可追溯；全量 40 入口通过
  （`docs/evidence/full-suite-v398.txt`）。

## v3.9.7 — 共享快照重交付/撤销前保留不可变历史（P1-03）

- 新增 `shared_knowledge_history` 表：共享快照在重交付（redelivered）、撤销/换绑
  （revoked-or-rebound / recipient-revoked）前把旧整行 JSON 写入历史，不再原地覆盖无迹可寻；
  `reset` 一并清理。
- 测试：`followup-v382` 校验重交付后旧快照历史仍可追溯；全量 40 入口通过
  （`docs/evidence/full-suite-v397.txt`）。

## v3.9.6 — 归档记录按角色归属，archives() 不再全角色返回（P0-03）

- `memory_archives` 增加 `character_id`（旧库幂等补列，旧行 NULL 不归属任何角色）；
  `recordArchive` 从被归档轮次的 `character_id` 推导归属（无轮次才退回 session 边界）。
- `archives(limit, options)` 只返回当前作用域角色的归档记录；无上下文多角色返回空。
- 测试：`v390-ownership` 增加归档记录过滤断言；全量 40 入口通过（`docs/evidence/full-suite-v396.txt`）。

## v3.9.5 — 系统/工具事件按角色归属，events 不再全角色返回（P0-03）

- `memory_events` 增加 `character_id`（旧库幂等补列；旧行 NULL 视为不可归属，不归入任何角色）；
  采集器记录系统/工具事件时写入首次解析的角色；`events(limit, options)` 只返回当前作用域角色的事件，
  无上下文多角色部署返回空。
- 测试：`v390-ownership` 增加事件过滤断言；全量 40 入口通过（`docs/evidence/full-suite-v395.txt`）。

## v3.9.4 — 事实删除与共享合并的不可变审计副本（P1-03）

- `removeFact` 删除事实前先把整行写入 `memory_quarantine`（reason=`fact-removed`，payload=完整行）；
  审计写入失败则不删除（fail-closed）。
- S9 旧库合并重复 `shared_knowledge` 快照时，先把被合并行写入隔离区
  （reason=`shared-knowledge-merged`，payload=完整旧行）再删除/迁移引用；旧内容可审计恢复。
- 测试：`v390-ownership` 校验 removeFact 审计副本；`followup-v382` 校验被合并快照副本（22 项）。
- 全量 40 入口通过（`docs/evidence/full-suite-v394.txt`）。

## v3.9.3 — 摘要不可变版本历史（P1-02）

- 新增 `memory_summary_versions` 表：每次 `setSummaryForCharacter` 写入一条不可变历史
  （character_id/side/summary/chars/created_at）；`memory_summaries` 仍保存当前值。
- `reset` 一并清理摘要版本表；`v390-ownership` 校验多次摘要更新后历史版本仍在（早先内容可追溯）。
- 全量 40 入口通过（`docs/evidence/full-suite-v393.txt`）。

## v3.9.2 — 情绪历史与滚动摘要不截断（P1-03）

- `mood.appendHistory` 不再按 `historyLimit` 删除历史行（该配置只限制读取条数）；
  长期情绪经历保持可追溯。
- `appendSummary` 只追加、不再按 `maxChars/summaryAppendMaxChars` 头截断或丢弃早期摘要；
  注入预算裁剪仍由上下文层负责。
- 测试：`v390-ownership` 增至 12 项（新增摘要超限不截断）。全量 40 入口通过
  （`docs/evidence/full-suite-v392.txt`）。

## v3.9.1 — 任务书第一阶段补丁（P1-02 / P1-03）

- P1-03：连发用户消息合并超过 `maxTextChars` 时不再截掉旧前缀（Pending 保留全部原文）；
  `memory/mood/persona` 的 `reset` 在要求备份却备份失败时中止，不继续删除；
  `/brain reset confirm` 显示中止原因与 kind=error。
- P1-02（部分）：`memory_facts` 补 `source_turn_id` / `source_algorithm`（旧库幂等补列）；
  规则事实记录来源轮次 + `rule`，LLM 补充标 `llm`；合并只补空来源（COALESCE），不覆盖已有证据。
  旧数据/无法确认来源的字段保持 NULL（不伪造）。
- 测试：`v390-ownership` 增至 11 项（Pending 合并完整、reset 备份失败中止），
  `v390-consolidate` 校验规则事实来源轮次。全量 40 入口通过（`docs/evidence/full-suite-v391.txt`）。

## v3.9.0 — 任务书 P0-01/P0-02/P1-01 归属修复 + 长期记忆无损（第一阶段）

- **P0-01 Pending 首次接收固化角色**：`collector_pending` 主键改为
  `(session_id, layer, character_id)`（旧库自动重建，旧行保留在未认领槽位 `character_id=''`）；
  内存 Pending 同样按角色分槽。用户消息首次接收时解析角色，助手回复只与该角色的 Pending 配对；
  角色切换 / 重启不改变所有权，未认领消息不归入后来绑定的角色。
  `onTurn` 返回 `{ok:false}` 或清理 Pending 失败时不推进水位；`rememberTurn` 以固定 owner 写入，
  同 `(session,seq)` 已有别的角色时拒绝并把原文留在隔离区。
- **P0-02 Consolidator 按行内 character_id 拆成单角色批次**：新增
  `unconsolidatedOwners/unconsolidatedTurns(...,{charId})`；批次固定 owner（模块私有 WeakMap 作用域）
  贯穿 applyFacts / rememberEpisode / appendSummary / markConsolidated / entityIngest / cognitiveIngest；
  LLM 返回后二次校验批次归属。`applyFacts + episode + summary + markConsolidated` 合并进同一事务，
  任一步失败整批回滚，重试不重复。`runFactExtraction` / `runSummary` 也按角色分组，不再全角色读、
  写死 `self`。
- **P1-01 工作记忆 / 采集缓存按角色隔离**：`wm_state` 主键改为
  `(session_id, kind, character_id)`（旧焦点按实体归属反推角色，推不出唯一角色的进隔离区）；
  焦点读写全部带角色；Context 的 assistant 归因只更新当前角色槽位。
- **P1-03 长期记忆无损（第一阶段）**：`maxTurns` 不再 DELETE 未归档/未消化原文；
  `maxFactsPerSide` 不再 DELETE 事实（仅记录超限，由上下文配额裁剪注入）；
  事实合并不再覆盖已有正文；`rememberTurn` 的原文轮次裁剪移除。
- **P0-03 可信 Boundary（第一阶段）**：`turns/fetchTurn/fetchRange/findTurnBySeq/recentOriginal/
  unconsolidatedTurns/confidenceOf/confirmFact/removeFact/markArchived` 增加角色作用域过滤；
  `confirmFact` 不再接受裸 `characterId` 作为身份；只有 ID、或给别人的 sessionId 的读写被拒绝。
  **仍开放**：`handle()/entities()/characters()/boundaryFor()` 等低层直通、`events()/archives()/snapshot()`
  的全角色观测、Host 调用者身份（插件内无法认证）——见 `docs/REMAINING-WORK.md`。
- 测试：原 38 个入口 + `test/v390-ownership.test.mjs`（9 项）+ `test/v390-consolidate.test.mjs`（3 项）
  全过，共 40 个入口（`docs/evidence/full-suite-v390.txt`）。

## v3.8.8 — 残余语义边界收口（S5/S9/S10、P2-12）

- S5：公共知识写入票据绑定正文 SHA-256；`issuePublicKnowledgeTicket` 必须带 `content`，
  同标题换正文不能复用旧票据。
- S9：`shared_knowledge` 唯一键改为（接收者, 来源角色, 资源类型, 资源 id）；同一事项重复授权复用同一条
  快照，多张有效授权按最晚有效期绑定、撤销时回落到其它有效授权；旧库升级时合并重复行并迁移
  评估/观点引用（保留仍有效、最新的快照）。
- S10：未知领域只接受核心生命周期状态；fallback 域（`general_event`）的附加状态不再借用
  （`validateStatus` 返回 `unknown-domain-status`，`updateStatus` 按 `rawDomainKey` 校验）。
- P2-12：通用测试清理医疗示例（`entity` / `isolation` / `fixes` / `phase3-1` / `e2e` / `role`），
  `entity.test` 改用客户 / 项目 / 人物语境；医疗示例留在显式开域的医疗套件。
- 全量 38 个入口通过（`docs/evidence/full-suite-v388.txt`）。

## v3.8.7 — 审查/未完成报告归档

- 新增 `docs/REMAINING-WORK.md`（未完成项、低风险语义边界、部署要求）。
- 新增 `docs/reports/`：Phase 2/3/4 审查、v3.8.2 改动报告、Phase 3 规范原文、
  Phase 3 独立探针 JSON 与索引。
- 无运行时代码变更；全量 38 个入口通过。

## v3.8.6 — S1 Episode 关联真正生效

- `cognitiveIngest` 对 consolidator 的 summary episode 按首轮来源幂等创建/复用
  结构化 Episode，观察挂接真实 Episode；不再静默跳过关联。
- 更新 S1 回归断言；全量 38 个入口通过。

## v3.8.5 — S7/S8 收口

- 旧库去重注释改为按 MIN(rowid) 保留；continuity 扩展迁移器无 registry 时
  fail-closed（validator-missing），不写未校验数据。
- 全量 38 个入口通过。

## v3.8.4 — S6：实体层默认关闭医疗

- `entities.js` 的 `domainsOf()` 缺省改为 `medical:false`；通用低层调用不再默认
  产生患者/病例语义。
- `entity.test` 的医疗用例显式传 `domains:{medical:true}`，通用断言保持不变。
- 全量 38 个入口通过。

## v3.8.3 — Episode 关联补齐与全量同步

- `cognitiveIngest` 在 consolidator 只给 summary episode 时，按首轮来源幂等创建/
  复用结构化 Episode，观察真实挂接，不再静默跳过（S1 残余）。
- 合并 v3.8.2 的审批密钥注入、角色存在性、公共知识票据、shared 唯一约束、
  领域附加状态/扩展迁移器、Composer 扩展、shared continuity 等改动。
- 全量 38 个入口通过。

## v3.8.2 — Phase 3/4 残余收口（审查 v3 清单）

Phase 2：
- `memory.reset()` 不再硬编码医疗表名：表清单由扩展模块 `MEDICAL_MEMORY_TABLES` 声明；
- `db.js` / `config.js` 的旧注释改指 `src/extensions/medical/cases.js`；
- Episode 类型/角色注册改为实例级（删除进程级 Set），关域实例不再被其它实例污染。

Phase 3：
- 审批密钥注入：`config.approvalKey` > `DSH_BRAIN_APPROVAL_KEY` > `DSH_BRAIN_APPROVAL_KEY_FILE`；
  未配置时启动日志 `approval-key-missing`（fail-closed），配置后 `approval-key-ready`；
- `setCharacter` 校验 `characters` 表（不存在 → 拒绝；空表保留单角色兼容）；
- `cognitiveIngest` 接线第 5 步：观察自动关联唯一命中的实体与同批 Episode；
  `cognition.createObservation` 在 store 层补归属校验；
- `persona.collect` 接入 `shouldUpdatePersona` 证据门槛（≥2 条证据且跨度 ≥1 天；
  首次快照放行）；
- `shared_knowledge` 增加 `(grant_id, resource_type, resource_id)` 部分唯一索引（旧库先去重）；
- `publicKnowledgePut` 要求宿主签发的公共知识票据（`issuePublicKnowledgeTicket`）。

Phase 4：
- `updateStatus` 接受领域附加状态（`validateStatus` + `canTransition`）；
- 未知域扩展强制 `status='unknown-domain'`，显式 `valid` 不能伪装；
- 扩展域与记录域不一致时返回 `domainMismatch` 并在审计摘要标记；
- `registry.replace` 拒绝 `schemaVersion` 回退；
- `createRecord` 消费 `supportsRecordType` 白名单；
- memory 暴露 `domainRegistryRegister/SupportsRecordType/ValidateStatus/GetLifecycle`；
- Composer 加载 Domain Extension（`composeContinuity.extension` + 渲染短摘要）；
- shared continuity：`continuity_record` 纳入授权资源类型与交付内容；
- 新增 schema 迁移器 `migrateExtensions` / `memory.continuityExtensionMigrate`。

测试：新增 `test/character-fixture.mjs`（角色预置）与 `test/followup-v382.test.mjs`；
全量 41 个入口通过。

审查代理复核后追加修复：
- S1（高）：`consolidator` 的 `memory_episodes` id 与结构化 `episodes` id 空间错配，
  曾导致观察/观点/关系整批静默丢失；新增 `structuredEpisodeId()` 只接受结构化 Episode id，
  summary id 显式跳过并写 `cognitive-episode-id-skipped`，观察不再丢失；
- S2：`createObservation` 归属校验失败时只丢关联、保留观察（`observation-link-rejected`）；
- S3：`persona` 首次演化判定改用 `auto-collect` 历史条数（原「traits 行是否存在」分支不可达）；
- S4：默认角色 `self` 始终允许绑定（characters 非空但无 self 行时不再误拒）。
- 回归：`test/followup-v382.test.mjs` 增到 16 项（含 memory_episodes id 不丢观察的用例）。

## v3.8.1 — 审查 P0/中危收口

- Phase 2：实体抽取解析传 domains；关域时注入段不再出现「患者/病例」标签；
  continuity 核心 DOMAIN_KEYS 移除 medical（改由 Registry 决定）。
- Phase 4：createRecord(status=completed) 写 completed_at；listRecords 支持自定义域/状态；
  显式 recordId 不存在时返回 new_record，不再改判其它文本匹配；Composer 增加事项
  Episode/Artifact/Relations。
- 测试：全量 37 个入口通过。

## v3.8.0 — 医疗扩展目录迁移 / 扩展数据落库

- Phase 2：`src/cases.js` 实现迁到 `src/extensions/medical/cases.js`，原文件保留 re-export；
  `/brain patient` 在医疗关闭时返回不可用，改走 `/brain entity`。
- Phase 4.3：`continuity_extension_data` 表与 upsert/get/list API；schemaVersion/未知域/
  非法 data/幂等；memory 暴露 continuityExtension* 并注入 domainRegistry。
- 测试：phase4-3 18 项、phase3-spec 18 项；全量 37 个入口通过。

## v3.7.1 — Phase 2 残余与 Phase 3 API 补齐

- consolidator 的实体抽取提示词传入 `domains`，医疗关闭时不再走医患提示词。
- 新增 `cognitiveProfileRebuild`、`accessGrantRequest`、`accessGrantValidate`；
  重建档案用观察/观点派生。
- 全量 37 个入口通过。

## v3.7.0 — Phase 4.3 领域注册 / 4.4 上下文接线

- Domain Registry：software_project/general_task/technical_issue/personal_goal/general_event；
  extension schema 校验、schemaVersion、未知域降级、medical 可选、领域生命周期隔离；
  已接入 memory service（domainRegistryList/Get/Validate/RegisterMedical）。
- Resolver 接线：memory.continuityResolve；composeCognitiveContext({recordId}) 加载
  record/knowledge/decisions/actions/artifacts；context 渲染事项段并纳入预算；
  无证据不猜最近事项。
- 测试：phase4-3 12 项、phase4-context 10 项、phase3-spec 17 项；全量 37 个入口通过。

## v3.6.0 — Phase 2 解耦、Phase 4.2/4.4、Phase 3 预算

- Phase 2：医疗默认 `domains.medical=false`；核心 schema 不再建 cases/encounters/case_notes；
  memory 动态加载医疗模块；实体中医字段/医患提示词/匿名病例门禁；Episode 类型与参与者可注册；
  新增 `phase2-generic` 15 项通用验收。
- Phase 4.2：新增 Structured Knowledge / Decision / Action / Artifact 四族 API；
  4.1 契约修复（completed_at、actor/sourceTurnId、updateSummary、recordType、relation）。
- Phase 4.4：新增 `continuity-resolver.js`，输出 matched/candidate/ambiguous/multi_related 等状态。
- Phase 3：认知段预算/优先级、observation source 查询、Entity/Episode 关联、人格阈值纯函数。
- memory 接线：continuity 4.2 方法、observationBySource/Link、reset 清 4.2 表。
- 测试：全量 35 个入口通过。

## v3.5.1 — 授权票据与 Phase 4 阻塞项修复

- 授权审批改为宿主签名票据（HMAC）：`issueApprovalTicket` + `approveGrant({ticket})`；
  调用方传 `approverKind`/`approvedBy` 不再能自批；创建一律 pending。
- Phase 4：`options.characterId` 不能覆盖 Boundary 解析；reset 清 continuity/public；
  同一 sourceTurnId 可按不同 title 创建多个事项，同 title 幂等。
- Context Composer 增加 `[PUBLIC_KNOWLEDGE]`，实体上下文改用 profile（含角色认知）。
- 测试：phase3-spec 11 项；全量 32 个入口通过。

## v3.5.0 — 子代理团队：Phase 3 审批 / Phase 4 基础 / 公共知识 / Phase 2 范围修订

- 授权审批：owner 创建默认 `pending`；只有 user/system/admin 能批准；model/自批拒绝；`accessGrantApprove` 新增。
- Phase 4.1：新增 `src/continuity.js`（Continuity Record/关联/时间线/状态机/幂等），并接入 memory service。
- 公共知识：新增 `src/public-knowledge.js`（public_knowledge 表、域隔离、软删除、来源保留），并接入 memory service。
- Phase 2：`src/cases.js` 标记为可选 medical domain extension；新增 `docs/PHASE2-scope-revision.md`。
- 测试：新增 `phase4-1` 10 项、`phase3-public` 10 项；grant 测试改为显式用户批准；全量 32 个入口通过。

## v3.4.0 — Phase 3 规范核心缺口修复

- 新增 `cognitiveIngest`（Experience Integrator）：整理轮次时自动生成观察、观点、关系与认知档案，按 sourceTurnId 幂等。
- Context Composer 接入 `context.js` 运行时 prompt，按规范输出 SELF_MEMORY/SELF_OBSERVATION/SELF_EXPERIENCE/SELF_BELIEF/MODEL_INFERENCE/SHARED_KNOWLEDGE 标签。
- persona 自动 collect 变化写入 `persona_changes`（reason=auto-collect），不再只覆盖当前值。
- `persona_traits` 补 trait_id/confidence/evidence_count/last_evidence_at；`cognitive_profiles` 补 profile_id。
- `curated_summary` 授权可交付授权时固化的有限内容；共享 provenance 补原始类型/发生时间/置信度。
- 观察来源支持 task_result/external；关系更新按 sourceTurnId 幂等。
- 新增 `test/phase3-spec.test.mjs`（7 项）；全量 30 个入口通过。

## v3.3.9 — Phase 2/3 审查可修项收口

- C1：`upsert` 改用 `findByCanonicalName`，不再按别名静默合并多实体。
- L3：无 id/seq 的轮次用内容指纹做 `source_turn_id` 幂等键。
- L4：`upgradeCaseToEntity` 多表迁移事务化（嵌套安全）。
- L6：`episode_events` 按 `at, rowid` 排序。
- C13：`accessGrantList` 对接收者清空 owner metadata。
- C17：reset 同时清空 persona traits/baseline/meta。
- D7：context 的 recentTurns 只传 sessionId。
- 测试：`review-followup` 24 项；全量入口 29，全部通过。
- 设计边界（非未修 bug）：entities()/handle() 内部 API、sessionId 信任根、
  业务唯一约束迁移、ensureColumn 极端降级。

## v3.3.8 — 写路径与摘要读取收口

- `upsertFact` / `rememberEpisode` / `appendSummary` / `setSummary` 统一用
  `scopeFromOptions`；裸 `characterId` 不再可写，多角色无绑定拒绝。
- `summaries` 改为 boundary/sessionId 解析；内部改用
  `summariesForCharacter`，不再暴露任意角色 id。
- 测试迁移写入播种到 sessionId；`review-followup` 增至 21 项。
- 全量 29 个入口通过。
- 未关闭：`entities()`/`handle()` 内部 API、D7 多余信任参数、U2 信任根。

## v3.3.7 — Proxy 绕过与视图修复

## v3.3.7 — Proxy 绕过与视图修复

- 内部作用域从 Symbol 属性改为模块内 `WeakMap` 登记；Proxy 无法伪造。
- `/brain memory` 情节视图改 `{sessionId}`；`memoryScopeOptions` 改
  `sessionId + boundary`。
- 单角色部署也不再接受裸 `characterId`（一律拒绝）。
- 测试：`review-followup` 19 项；全量入口 29，全部通过。
- 未关闭：写路径 characterId、`entities()`/`handle()`、`summaries()`、U2 信任根。

## v3.3.6 — 统一访问上下文（U1/U2 架构修复）

## v3.3.6 — 统一访问上下文（U1/U2 架构修复）

- `scopeFromOptions` 只接受可信 boundary / sessionId / 单角色 self 回退；
  删除裸 `characterId` 身份来源；删除 `characterIdOf()`。
- `facts`、`factsForPrompt`、`recentTurns`、`recallOriginals`、
  `recallEpisodes`、`recentExperience`、`episodes` 统一走严格解析；
  多角色无绑定时返回空。
- 后台聚合读取使用模块私有 `INTERNAL_ALL` / `INTERNAL_CHARACTER` Symbol，
  不导出、不可伪造。
- 测试迁移到 sessionId；新增 U1 越权读取回归。
- 测试：`review-followup` 18 项；全量入口 29，全部通过。
- U2 仍记录：`boundaryFor(sessionId)` 是信任根，同进程插件威胁模型待宿主约束。

## v3.3.5 — 最终复核新缺陷修复（N1–N4、U12–U14）

- N1：指代正则「该」加白名单、「其」排除实/次，修复「其实/其次/该怎么做」误触发。
- N2：迁移别名回填只改默认 0.5，不覆盖人工降权。
- N3：含小数点的版本号别名不做去标点模糊命中。
- N4：`caseList`/`caseForPatient` 读取侧沿 `merged_into` 落到 active 目标。
- U13：`beliefUpdate` 只改 evidenceRefs 也会合并落库。
- U14：`confidence:null` 视为未提供，保留旧置信度。
- U12：非 active 的 shared 审计记录 content 置空。
- N7：shared 列表候选上限 10000。
- 测试：`review-followup` 17 项；全量入口 29，全部通过。

## v3.3.4 — 审查复核跟进（Phase 2/3 残余缺陷）

> 复核：`_review/phase2-conformance.md`、`_review/phase3-conformance.md`。

- Phase 2：`entityApplyExtraction` 严格 Boundary；`entityIngest` 按 session 拆批；
  consolidator 传 sessionId；「该/其」指代恢复并排除「其他/其中」；
  存量迁移别名补 0.85；merged 患者病例落目标；`setPrivateSummary` 要求 active；
  `matchAliases` 英文/数字词边界。
- Phase 3：M3 reevaluate 按条事务化并可重试；M5 observation 共享来源直接拒绝、
  来源与 id 必须一致、评估/交换前校验 grant；M2 列表取全部候选；
  过去 `expiresAt` 创建即 expired。
- 测试：`test/review-followup.test.mjs` 11 项；全量入口 28 → 29，全部通过。
- 未修：L1/L3–L7、findByName 多别名、旧 `characterIdOf` 入口、boundary 工厂
  （同进程威胁模型）、文档若干处。

## v3.3.3 — Phase 2 审查修复（S1/S2、M1/M2/M4-M8、L2）

> 来源：`_review/phase2-review.md`；说明：`docs/SECURITY-phase2-fixes.md`。

- S1：实体 memory API（entityList/Profile/Resolve/Ingest/ResolveForTurn/
  ProfilesForPrompt）统一走严格 `entityCharacterOf`；未绑定 fail-closed。
- S2：findByName 只返回 active，merged 沿 merged_into 解析；upsert 不再写归档/合并实体。
- M1：resolver 对 exact=ambiguous 锁定 ambiguous，焦点/提及不得升级。
- M2：指代正则要求边界，移除不可靠的单字「该/其」。
- M4：Episode create/setStatus 检测嵌套事务，事务内不再开新 BEGIN。
- M5：迁移别名 confidence 0.5 → 0.85，旧别名可按别名 matched。
- M6：patientById 要求 status='active'。
- M7：同一 turn 跨病例的 encounter 返回 null。
- M8：addAlias/noteKnowledge 要求实体 active。
- L2：addAlias 归一化冲突返回既有别名。
- 测试：`test/phase2-5.test.mjs` 10 项；全量入口 27 → 28，全部通过。
- 未修：L1/L3/L4/L5/L6/L7/L8（低危/文档），另行排期。

## v3.3.2 — Phase 3 审查剩余项修复（M1–M7 / L1/L3/L4/L6/L7）

> 来源：`_review/phase3-review.md`；说明：`docs/SECURITY-phase3-hardening.md`。

- M1：重复撤销幂等，不重复 challenge/降置信度。
- M2：Composer 过滤懒过期 shared；`sharedKnowledgeList` 按动态状态过滤。
- M3：belief / relationship 主状态与历史同事务（`runTransaction`）。
- M4：重新评估合并旧 evidence_refs。
- M5：belief 共享来源校验（归属/active/grant）；observation 移除 shared_knowledge 来源。
- M6：非法 expiresAt 拒绝创建；过期 pending 不能激活。
- M7：reset 补删 `shared_knowledge_assessments`。
- L1/L3/L4/L6/L7：评估部分更新、撤销后交付、初始 status、观察引用、superseded 状态。
- 测试：`test/phase3-6.test.mjs` 14 项；全量入口 26 → 27，全部通过。
- 未修：Phase 2 S1/S2/M1/M4 等，另行排期。

## v3.3.1 — 安全修复：H1 Boundary 伪造 / H2 撤销后读取

> 来源：`_review/phase3-review.md`；说明：`docs/SECURITY-phase3-hardening.md`。

- H1：`createAccessContext()` 返回对象登记到模块内 `WeakSet`，
  新增 `isTrustedBoundary()`；`entityCharacterOf()` 拒绝手工 boundary、
  删除显式 `characterId` 回退。
- H2：`sharedKnowledgeGet()` 校验 `shared.status==='active'` 与 grant；
  `composeCognitiveContext()` 过滤非 active shared。
- 测试：`test/phase3-5.test.mjs` 9 项；全量入口 25 → 26，全部通过。
- 未修：Phase 3 M1–M7、Phase 2 S1/S2 等，另行排期。

## v3.3.0 — Phase 3.4：知识交流与 Context Composer（schema 14 增量）

> 设计见 `docs/DESIGN-phase3-exchange.md`，迁移见 `docs/MIGRATION-phase3-4.md`。
> Phase 3 的四个子阶段到此完成。

- `beliefs` 补 `source_type` 与 `shared_knowledge_id`：区分自我推断/观察/用户陈述/
  共享知识，共享来源可追溯。
- 新增 `shared_knowledge_assessments`：接收角色对共享知识的独立评估
  （accepted/questioned/rejected），重复评估更新。
- `knowledgeExchangeToBelief()`：基于共享知识形成接收角色自己的观点，不能写成亲历。
- 撤销授权/共享知识/过期 → 相关 belief 进入 challenged（写 belief_changes）。
- `composeCognitiveContext()`：按来源标签组装 profile/persona/mood/relationship/
  entity/episode/observation/belief/sharedKnowledge；shared 再次校验 grant。
- 测试：`test/phase3-4.test.mjs` 10 项；全量入口 24 → 25，全部通过。

## v3.2.0 — Phase 3.3：受控跨角色授权与 Shared Knowledge（schema 14 增量）

> 设计见 `docs/DESIGN-phase3-sharing.md`，迁移见 `docs/MIGRATION-phase3-3.md`。
> 只做 3.3；知识交流与 Context Composer 完整升级（3.4）仍待做。

- 新增 `memory_access_grants`：owner/recipient/资源类型/资源 ID/范围/权限/
  状态/granted_by/过期/撤销时间。
- 新增 `shared_knowledge`：接收端内容快照 + 来源角色/资源/grant/时间/
  置信度/provenance。
- 授权范围：single_resource / episode_summary / entity_facts /
  selected_observations / curated_summary；禁止 all_memory 等全量范围。
- 生命周期：pending → active → revoked / expired；未生效、撤销、过期均拒绝交付。
- 撤销 grant 级联把关联 shared_knowledge 标记 revoked。
- memory API：accessGrantCreate/List/Activate/Revoke、
  sharedKnowledgeDeliver/List/Get/Revoke；全部经 Boundary。
- 测试：`test/phase3-3.test.mjs` 13 项；全量入口 23 → 24，全部通过。

## v3.1.0 — Phase 3.2：人格与关系演化（schema 14 增量）

> 设计见 `docs/DESIGN-phase3-evolution.md`，迁移见 `docs/MIGRATION-phase3-2.md`。
> 只做 3.2；跨角色授权（3.3）与知识交流（3.4）仍待做。

- 新增 `persona_changes`：人格变化提议/批准/应用/拒绝，记录旧值、新值、原因、
  证据与置信度。
- 新增 `persona_baseline_meta`：身份描述与核心价值；仅显式人工设置。
- 新增 `relationships` + `relationship_history`：按角色独立的关系状态；
  state 合并更新，每次变化写历史。
- memory API：personaBaseline/BaselineMetaUpdate/Traits/Propose/Approve/Apply/
  Reject/Changes、relationshipUpsert/Get/List/History；全部经 Boundary。
- 稳定基线不被自动变化覆盖；单次负面反馈被拒绝后不变；长期重复应用形成可演化特征。
- 情绪（`mood_*`）与人格分离：单次负面情绪不自动改人格。
- 测试：`test/phase3-2.test.mjs` 11 项；全量入口 22 → 23，全部通过。

## v3.0.0 — Phase 3.1：独立认知主体（schema 14 增量）

> 设计见 `docs/DESIGN-phase3-cognition.md`，迁移见 `docs/MIGRATION-phase3-1.md`。
> 只做 3.1；跨角色共享（3.3）、人格演化（3.2）、知识交流（3.4）仍待做。

- 新增 `cognitive_profiles`：每角色一份认知档案（版本 + 摘要），变化写
  `cognitive_profile_events`。
- 新增 `observations`：观察内容/类型/来源/实体/Episode/时间/置信度；
  来源区分 user_said / model_inference / shared_knowledge / system。
- 新增 `beliefs`：对象/命题/置信度/状态/证据；同一角色对同一对象可有多条观点。
- 新增 `belief_changes`：观点创建、更新、挑战、替代的历史；不静默覆盖。
- 新增 `cognitive_profile_events`：认知档案版本审计。
- memory API：cognitiveProfile/Update/History、observationCreate/List/LinkEpisode、
  beliefCreate/List/Update/Challenge/Supersede/History、cognitiveContext；
  全部经 Boundary，未绑定/跨角色拒绝。
- 测试：`test/phase3-1.test.mjs` 11 项；全量入口 21 → 22，全部通过。

## v2.9.0 — Phase 2.4：Patient / Case / Encounter 分离（schema 14 增量）

> 设计见 `docs/DESIGN-phase2-case.md`，迁移见 `docs/MIGRATION-phase2-4.md`。
> Phase 2 的四个子阶段到此完成；Phase 3（跨角色授权）另行设计。

- 新增 `cases`：患者实体 + 病例标题/状态/线索/来源 Episode；同一患者可多段病例。
- 新增 `encounters`：病例下的一次就诊/复诊，`UNIQUE(character_id, source_turn_id)`
  保证重放幂等。
- 新增 `case_notes`：症状/诊断/药物/检查/观察，区分 user_said / inferred / verified，
  保留发生时间与来源消息。
- 病例生命周期：candidate → open → closed → archived；非法迁移拒绝。
- 冲突保护：显式换患者不复用；症状与药物完全不重叠 → 新建候选；多开放病例 →
  ambiguous；不同患者不合并。
- memory API：caseCreate/Get/List/ForPatient/SetStatus/Resolve、
  encounterCreate/List、caseAddNote/Notes/Timeline，全部经 Boundary。
- 兼容：`entities(kind='case')` 匿名病例与 Phase 2.2 `episodes` 均不改变。
- 测试：`test/phase2-4.test.mjs` 13 项；全量入口 20 → 21，全部通过。

## v2.8.0 — Phase 2.3：自动实体解析与指代消歧（无 schema 变更）

> 设计见 `docs/DESIGN-phase2-resolver.md`。只做 2.3；病例/患者分离仍属 2.4。

- 新增 `src/resolver.js`（纯函数）：候选打分与
  resolved/candidate/ambiguous/unresolved 判定。
- 候选来源：名字 0.95、结构化别名 confidence、别名子串、提及 0.8、
  会话焦点 0.7、最近 Episode 参与者 0.6；同一实体取最高分。
- 指代门控：只有出现指代/回溯信号才使用焦点，避免普通陈述被焦点接管。
- 低置信别名（<0.8）不会因焦点升级为 resolved；多候选接近保持 ambiguous。
- `memory.resolveTurnEntities()` 只读解析；`resolveTurnAndRecord()` 使用 2.2
  幂等入口记录 Episode（resolved→captured，其余→candidate，unresolved 不建）。
- 测试：`test/phase2-3.test.mjs` 11 项；全量入口 19 → 20，全部通过。

## v2.7.0 — Phase 2.2：结构化 Episode（schema 14 增量）

> 设计见 `docs/DESIGN-phase2-episode.md`，迁移见 `docs/MIGRATION-phase2-2.md`。
> 只做 2.2；自动解析（2.3）与 Patient/Case/Encounter（2.4）仍待做。

- 新增 `episodes`：类型、标题、摘要、时间范围、状态、来源 session/turn、confidence；
  `UNIQUE(character_id, source_turn_id)` 保证重放幂等。
- 新增 `episode_entities`：多参与者（patient/doctor/owner/observer/other）与置信度；
  参与者必须属于同一角色。
- 新增 `episode_events`：生命周期审计（from/to、reason、source_turn_id、时间）。
- 生命周期：captured → candidate → validated → active → completed → archived；
  非法迁移拒绝，同状态 no-op。
- memory API：episodeCreate/Get/List/LinkEntity/Participants/ForEntity/Events/SetStatus，
  全部经 Boundary；未绑定或跨角色拒绝。
- 与 `memory_episodes`（对话摘要）并存、不互相转换。
- 测试：`test/phase2-2.test.mjs` 10 项；全量入口 18 → 19，全部通过。

## v2.6.0 — Phase 2.1：实体模型、别名与角色认知（schema 14 增量）

> 只做 Phase 2.1；Episode / 病例 / 指代解析仍属 2.2–2.4。设计见
> `docs/DESIGN-phase2-entity.md`，迁移见 `docs/MIGRATION-phase2-1.md`。

- 新增 `entity_aliases`：结构化别名（文本/类型/来源/置信度）；同一别名可对应多个实体，
  唯一性仅限「同角色 + 实体 + 归一化别名」。
- 新增 `character_entity_knowledge`：角色对实体的私有认知
  （candidate/known/active/archived、首次/最近观察、confidence、private_summary）。
- `entities` 补 `status`（active/candidate/merged/archived）与 `merged_into`。
- `Entity Resolver` 初版：`entityResolveEntity()` 返回
  matched/candidate/ambiguous/new/unresolved/denied；不自动建实体、不自动合并。
- `findByName` / `resolveMentions` / `profile` 接入结构化别名与角色认知；
  merged/archived 不参与常规解析。
- 迁移：旧 `aliases` 文本 → 结构化别名；既有实体 → known 认知；幂等标记
  `entity_phase2_migrated`。
- 测试：`test/phase2-1.test.mjs` 10 项；全量入口 17 → 18，全部通过。

## v2.5.1 — Phase 1 验收补丁（schema 14，无版本号变更）

> 只修 P1 边界缺陷，不扩大范围；测试 20 → 26 项，17 个入口全过。

1. **`memory_facts` 唯一键补角色**：`UNIQUE(character_id, side, scope_kind, scope_id, norm)`；
   旧库由 `ensureFactCharacterUniqueness()` 真实重建，空角色行进隔离区。修复 A/B 写同一
   作用域同一事实时 B 被静默忽略的问题。
2. **搜索/召回命令 fail-closed**：`memorySearchView` / `recallView` 无条件调用
   `boundaryFor(sessionId ?? '')`；`undefined` / `null` / 空串一律拒绝且不执行查询。
3. **注入反馈按会话+角色隔离**：`lastInjectedFacts` 改为 `sessionId + characterId` 映射；
   `confirmFact` 带角色再校验。单角色 legacy 无参调用落专用键，多角色缺身份拒绝。
4. **临时用户文本按角色隔离**：`recentUserBySession` 键改为 `sessionId + characterId`，
   同一会话切角色不继承旧角色的临时文本。
5. **关系成长按角色轮数**：`totalTurns` 只统计当前 `character_id`，不再用全库轮次。
6. **`/brain mood` / `/brain persona` 读取当前会话角色**；无绑定时拒绝。

## v2.5.0 — Phase 1：认知隔离（schema 14）

> 最高约束：**认知隔离，实体连续**。任何召回率/容量优化都不得凌驾于角色记忆安全边界之上。
> 设计见 `docs/DESIGN-phase1-boundary.md`，迁移见 `docs/MIGRATION-v2.5.0.md`。

### 新增

- `src/boundary.js`：访问边界唯一入口（`bound` / `degraded` / `denied`），与 `src/access.js`
  的**检索打分**严格分离；`grantFilter()` 预留给 Phase 3 的跨角色授权。
- schema 14：`cognitive_spaces`（角色 1:1 派生）、`memory_quarantine`（无法归属的数据只进隔离区）；
  `mood_state / mood_history / persona_traits / persona_baseline / memory_summaries` 补 `character_id`。
- 配置 `identityPolicy`（auto / self-fallback / deny）与 `maxFactsTotal`（全局硬上限）。
- `/brain health`：schema、身份策略、隔离区条数、各层 `health()` 与降级原因。
- `test/phase1.test.mjs`：20 项，覆盖边界、淘汰隔离、全局上限、跨会话冷却、情绪/人格/摘要隔离、
  schema 13→14 迁移、init 失败降级、采集 pending 顺序，以及 `/brain search` 跨角色、
  未绑定原文检索、缺绑定写入隔离、同会话切角色、Pending 重放幂等。

### 修复（Phase 1 P1）

1. 事实淘汰/合并按角色隔离：`maxFactsPerSide` 不再被所有角色共享；全局上限不跨角色淘汰。
2. 采集先落库后删 pending：落库失败保留 pending、不推进助手水位，重启可重放。
3. 移除模块级 `activeSessionId` 与全局冷却/最近文本兜底；`section` 从 assembly 取会话。
4. 缺失角色身份不再回退到最近角色：多角色部署 `denied`，单角色 `self + degraded`。
5. 所有模型面记忆查询带边界（事实、情节、原文、`/brain recall|memory <关键词>`）。
6. 初始化/迁移失败 fail-closed 并可观测：`health()=degraded|unavailable`，不提供半初始化检索。

### 验收修订（合并前）

1. **取消运行时对 `DEFAULT 'self'` 的依赖**：新库记忆表/情绪人格/摘要表不再有 `character_id`
   默认值；`insertFactRow` / `mergeIntoDb` 缺角色直接拒绝（`fact-missing-character`），
   多角色缺绑定写入进隔离区。旧库补列默认仅用于历史行可读，由代码适配层（单角色部署）
   显式回退并记 `fact-legacy-self-fallback` / `episode-legacy-self-fallback`。
2. **Boundary API 改为显式结果类型**：`boundaryResult()` 返回
   `{allowed:true,characterId,...} | {allowed:false,reason}`；删除 `readableScope` / `boundaryFilter`
   的 `null` 语义，查询调用方必须先检查 `allowed`。
3. **补测试**：`/brain memory <关键词>`（即 search 命令面）跨角色、情节检索、摘要隔离、
   未绑定原文检索、缺绑定写入、同会话切角色、Pending 幂等；原有 16 个入口与 20 项隔离测试保留。
4. **Pending 重放幂等**：同一 `(sessionId, seq)` 生成确定性 turn id，`INSERT OR IGNORE` +
   `UNIQUE(session_id, seq)` 保证重放不重复写入；写入与关系事实/裁剪同事务。

另补：`memory_summaries` 按角色隔离（摘要含私人经历，属泄漏缺口）；命令面 `/brain memory`、
`/brain recall` 只展示当前角色；`brain.md` 镜像在多角色部署下只镜像默认角色。

### 迁移

- 单角色老库：旧情绪/人格归 `self`（连续），旧 global 事实进隔离区（它们本就不再注入）。
- 多角色老库：旧情绪/人格进隔离区，不被任何角色继承；`cognitive_spaces` 覆盖
  `characters` 与 `session_character` 中出现的角色。
- v14 迁移失败时 `schema_version` 停在 13 并写 `schema_migration_failed`，下次打开重试。

## v2.4.0 — Web 界面（设置 → 大脑）

> 新增**第二个包** `@shenyue/dsh-brain-ui`（仓库 `ui/` 目录，一行 Host 插件 + 浏览器端）；
> 本包（`@shenyue/dsh-brain`）的 schema 13、四层配置与默认行为**一个字没改**。
> 安装时要装两个目录：`dsh-brain` 和 `dsh-brain/ui`。

### 为什么分成两个包（踩到的两个硬约束）

1. **一个包只能对应一个 Loader 源**：`dsh-client-modules` 在 `reconcilePackage` 里发现同一
   package name 被多个 active Loader 行解析出来时直接抛
   `resolves from multiple active Loader sources`，整个客户端模块被丢弃。本包有 4 个 Host 行
   （4 个源），所以客户端那半不能挂在这里，必须由「只有一行」的独立包提供。
2. **客户端注册 id 必须等于包名**：客户端脚本里的
   `window.__ModuleLoader__.load({ id })` 若写错（例如仍写 `@shenyue/dsh-brain`），
   Web 端会报 `loaded without registering "@shenyue/dsh-brain-ui" via __ModuleLoader__.load`
   并在「设置 → 内置插件」里显示失败。两边名字必须一致。

### 一、界面（客户端，`ui/client.js`）

- 注册 `settings.section`（`id: 'brain'`，`order: 30`，label 走 client locale，中英双语）
  + `settings.section.icon`（同 id 的导航图标）。入口在 **设置 → 大脑**。
- 页面内容：计数卡（轮次/事实/情节/已归档）、关于你 / 关于我两列事实（来源 + kind + 低置信标记）、
  情绪五条量表（用户 valence/energy、助手 valence/energy/affection + status）、人格量表（user/self 两侧）、
  最近情节、最近对话、脚注（上次整理 / 待整理 / 数据目录 / 归档·角色·感受开关）。
- 样式只用宿主主题变量（`--dsw-alias-*`），class 前缀 `dsh-brain-`；不 require 宿主 primitives、
  不写 `document.body`、不读别的插件 DOM；组件内 `<style>` 随挂载/卸载，locale 注册走 `ctx.effect`。

### 二、传输入口（Host，`ui/index.js`）

- 用 `ctx.connection.fetch.register()` 注册两个**认证浏览器专用** exact fetch 路由：
  `GET|HEAD /api/dsh-brain/state`、`POST /api/dsh-brain/action`（`requestBody: 'buffered'`）。
  和页面自己的 RPC 走同一条 `/api` 链路，插件不自己开端口、不做鉴权；无 `connection`（CLI）时静默跳过。
- 动作：`consolidate`（把还有未整理轮次的会话各触发一次 `brainContext.consolidateNow`，最多 3 个会话）、
  `reset`（必须 `confirm: 'RESET'`，三层各自 `reset()`，各自默认先 `VACUUM INTO` 备份）。
- 读取方：`brainMemory.counts()/facts()/episodes()/recentTurns()`、`brainMood.current()`、
  `brainPersona.traits()/baseline()`、`brainContext.snapshot()`；任一层缺席都能降级（JSON 里 `layers` 标记）。

### 三、设置项（可改，不是只读）

页面顶部「设置」就是这五行插件的配置，改完即时写回 **profile 的配置层**
（`ctx.configEditor.edit()`，和「插件」页改配置是同一条 Loader 路径；写进
`%DSH_HOME%\profiles\<profile>\cordis.patch.yml` 对应行）。分组：

- **上下文（工作记忆）**：`enabled`、`maxChars`、`workingMemoryMaxChars`、`recallLimit`、
  `factLimit`、`accessScoring`(legacy/shadow/auto/active)、`feltEnabled`、`entityEnabled`、
  `entityExtractMode`(rule/llm/off)、`roleEnabled`、`characterEnabled`
- **归档与整理**：`archiveEnabled`、`archiveDryRun`、`archiveAtPercent`、`keepRecentTurns`、
  `consolidateEnabled`、`consolidateEveryTurns`、`idleConsolidateMs`
- **记忆**：`enabled`、`maxTurns`、`summaryEnabled`、`factExtractInterval`、`factExtractMode`(rule/llm)、
  `factScopeFilter`、`recallLearningEnabled`、`maxFactsPerSide`
- **情绪 / 人格**：`enabled`、`dynamicsEnabled`
- **本页**：`factsLimit`、`episodesLimit`、`turnsLimit`、`maxTextChars`、`allowReset`

控件是自画的 switch / select / number（不依赖宿主 primitives），带 `role="switch"` 与 `aria-checked`；
保存结果在标题右侧显示「保存中… / 已保存 / 保存失败: 原因」。

**归档相关的提示**（v2.4.0 同日补）：`archiveEnabled` / `archiveDryRun` / `archiveAtPercent` /
`keepRecentTurns` 四个字段下方各有一行说明；「归档与整理」分组顶部还会根据当前状态出一条横幅：

- `archiveEnabled && archiveDryRun` → 「演练中：只算一遍并写一行 archive-dry-run，不会真的归档」
- `archiveEnabled && !archiveDryRun` → 警示色横幅「真归档已开启：会落 memory_turns 并替换会话 surface」

这组状态是实时的：拨一下开关横幅立刻变。

**批量归档默认 8 → 12**（v2.4.0 同日）：`archiveMaxTurnsPerBatch` 默认提到 12，页面也多了一个
「每批归档轮数」数字框（带说明）。理由：一次腾出的空间更多，上下文锯齿的下沿更低；代价是一次
改动的区间更长。实测改完 `archiver-subscribed maxTurns:12` 立刻生效（profile 层改动无需重启）。

### 四、其他

- 本包 `package.json` 不再声明 `dsh.client`、不再导出 `./client`（v2.4.0 那版加过，已撤回）。
- 「大脑」入口首次出现需要刷新页面；HMR 会在文件变更后自动换模块（本轮改完即时生效，无需重启）。
- 验证：页面已在运行中的实例上确认可用（计数、事实、情绪、人格、情节、对话均渲染，接口返回真实数据）。


## v2.3.8 — access auto 切换判据 + felt 语义回归（schema 13 不变）

> 设计：[`docs/DESIGN-mind-loop-v0.7.md`](docs/DESIGN-mind-loop-v0.7.md) §5（access）/§6（felt）、
> [`docs/DESIGN-access-shadow.md`](docs/DESIGN-access-shadow.md) §5（切换判据）。
> 手机端迁移：[`docs/MIGRATION-v2.3.8.md`](docs/MIGRATION-v2.3.8.md)

**默认行为不变**：`feltEnabled` 仍默认 false；`accessScoring` 仍默认 `shadow`（不自动切、不换序）。

### 一、access：shadow → active 的自动切换判据（`auto`）

- 配置扩成四态 `accessScoring: 'legacy' | 'shadow' | 'auto' | 'active'`（默认仍是 `shadow`；
  非法值回落 `shadow`）。`auto` = 先按 `shadow` 只量不切，满足判据后**按会话**转 `active`（可回退）。
- 新增 `src/access-auto.js`（纯函数）：shadow 统计累积/归一化、ready 判定、mode 决议、命令报告。
  统计存 `meta` 的 `access.shadow.stats`（JSON，version 2，**有上限**：每类型轮/样本 ≤1000、错误 ≤1000，
  到顶冻结；`normalizeShadowStats` 幂等）。每类型记录：轮数、样本数、overlapRate 均值、
  top1Same 均值、wouldDrop 比例；`access-shadow-error` 计入 `errors`。
- 判据（写进 `/brain access` 与 `DESIGN-access-shadow.md` §5）：**每类型**（episode/fact/turn；
  配额为 0 的类型豁免）满足 `样本 ≥200` **或** `轮 ≥20`，且 `overlapRate ≥0.85`、`top1Same ≥0.90`，
  且 `errors === 0`，才由 `auto` 切 `active`。切换时写 `access-auto-switched`
  （sessionId/各类型样本与均值/时间），首轮只对当前会话生效；`active` 下继续写 `access-shadow` compare 日志
  （但不再累积判据样本）。
- `/brain access`：当前配置模式/生效模式、判据、各类型样本/overlap/top1Same/wouldDrop、是否 ready
  与未就绪原因；`/brain access reset` 清空统计与 auto 切换态（回退观察期，零数据成本）。
- 只读接口 `brainMemory.metaGet/metaSet`（v2.3.8，层内小状态用；schema 不变）。
- 测试：`test/access-auto.test.mjs`（17 条：统计幂等/上限、ready 边界、四态决议、样本不足与
  overlap 不达标不切、ready 切换换序、active 继续写日志、meta 落库、预览不污染、命令输出与 reset）。

### 二、felt：语义回归夹具 + 阈值可配置（仍 opt-in）

- 阈值可配置：`config.feltThresholds`（`uncertain/curiosityEnergy/tiredEnergy/tiredTurns/calmValence`，
  **默认值 = v2.3.7 行为**；非法值回落默认、越界夹紧、归一化幂等）；`projectFelt/feltForTurn`
  接受可选 `thresholds`，**不传时输出与 v2.3.7 逐字相同**。手调阈值方法写进 README / DETAIL。
- 阈值版本：`feltThresholdVersion()`（如 `v1:u.50-c.50-t.30-r10-v.15`）；消化 episode 存 felt 快照时
  带 `felt_v`，以后可回放"这条 felt 是按哪组阈值投影的"。
- 回归夹具：`test/felt-regression.test.mjs`（20 条：7 标签固定顺序/每轮 ≤2/冲突/平静不描写、
  阈值边界 |valence−0.5|=0.15、energy=0.3、turns=10、curiosity=0.5、conf=0.5、幂等、空值不崩、
  阈值配置与版本串、元认知仍只有两条、`feltEnabled=false` 零注入零写表）。
- 默认仍 `feltEnabled: false`（opt-in），不新增 access 版元认知。

**版本**：`package.json` → `2.3.8`；README / DETAIL / test/README 同步；新增
`docs/MIGRATION-v2.3.8.md`；`DESIGN-mind-loop-v0.7.md` §9-P1 状态更新为 v2.3.8 已做 auto 判据。

**没做**：抑制表（inhibition）/ supersession、goal 目标栈、τ 的数据化校准、auto 的全局（非按会话）
一次性切换与多实例投票；felt 词表仍不开放自定义；`feltThresholds` 暂不暴露到 `/brain` 命令（只读配置）。

## v2.3.7 — 边界清理 + access shadow + P2 即时体验（schema 11 → 12 → 13）

> 设计：[`docs/DESIGN-mind-loop-v0.7.md`](docs/DESIGN-mind-loop-v0.7.md) §5（access）、§6（体验）、
> [`docs/DESIGN-wenyou-boundary.md`](docs/DESIGN-wenyou-boundary.md) §4（narrative 列处置）、
> [`docs/DESIGN-access-shadow.md`](docs/DESIGN-access-shadow.md)。
> 手机端迁移：[`docs/MIGRATION-v2.3.7.md`](docs/MIGRATION-v2.3.7.md)

三步（单项可独立回退）：

### 一、删除 v2.3.5 的中性 narrative 列（schema 12）

- 删列：`memory_turns.narrative`、`memory_facts.narrative`、`memory_episodes.narrative`、
  `session_character.narrative_level`（`ALTER TABLE … DROP COLUMN`，等价重建表且保留全部数据/索引/约束；
  事务 + 幂等 + 失败不阻塞打开，日志 `schema-migrated {from:10,to:12,dropped}`）。
- 代码清理：写入不再带 narrative、读取不再按 narrative 过滤、`narrativeOf/setNarrative` 与
  `/brain narrative` 命令移除、`includeNarrative` 参数移除（旧调用不报错，等于普通检索）。
- `narrative` 语义归 App 侧文游插件（brain 已无该列）；`isolation.test` 改为断言"列已不存在"，
  并新增 schema 11→12 删列迁移（旧数据/角色绑定保留）。

### 二、access shadow 接线（schema 不变）

- 配置 `accessScoring: 'legacy' | 'shadow' | 'active'`（**默认 `shadow`**），
  进 `DEFAULT_CONTEXT_CONFIG` / `normalizeContextConfig`（非法值回落 `shadow`）/ `cordis.patch.yml`。
- 用已存在的 `src/access.js`：对**本轮已选中的** episodes/facts/turns 计算 access 分项
  （rec/rel/imp/goal/mood/inh + 曝光惩罚 + learnedTerm），写 `access-shadow` 日志
  （`mode/reordered/items[{id,kind,legacy,access,final,exposure,ageDays}]/compare{w…}/wouldDrop/quotas/ms`），
  **shadow 不改注入内容/顺序/配额**；`exposure` 走新只读接口 `brainMemory.recallExposure(ids)`
  （读 `recall_item_stats.injected`），拿不到时标 `exposureAvailable:false` 并按 0 计算。
- `active`：用 access 分数替换旧排序（配额上限仍是 §5.3 的 `recallLimit/factLimit/turnRecallLimit`），
  可随时改回 `shadow`/`legacy` 回退（零数据成本）。
- 测试：`test/access-shadow.test.mjs`（13 条：shadow 不改输出、stats/log 形状、exposure 可用/缺失、
  active 换序与回退、配额、quotaPick 集成）。

### 三、P2 即时体验 X / felt（schema 13）

- 新表 `experience(id, character_id, session_id, turn, label, intensity, at)`；
  `memory_episodes` 加 `felt` JSON 列（快照）。
- `src/felt.js`：7 标签（拿不准/被顶/被认可/好奇/疲惫/平静/说不上来）+ **固定判定顺序**、
  每轮最多 2 个、多标签冲突→说不上来、平静时不描写情绪；反编造只做 prompt 软约束 + 可观测。
- 注入（**opt-in**）：`feltEnabled` 默认 **false**；开启后加一行
  `【即时】当前感受：<标签>（只说这些，不新增情绪词；没把握就说没把握，别猜）`（预算内）。
- 元认知只保留已有两条（`conf<0.4` → "没把握"、`inferred` → "猜的"），**不新增 access 版**。
- 稀疏落库：每轮最多 2 行、按角色、同会话同 turn 幂等；消化 episode 时存 felt 快照。
- 测试：`test/felt.test.mjs`（17 条：词表/顺序、各标签命中、上限、冲突、平静、注入格式、
  元认知、schema 13、稀疏落库、episode 快照、开关关闭零影响）。

**版本**：`package.json` → `2.3.7`；README / DETAIL / test/README 同步；新增 `docs/MIGRATION-v2.3.7.md`；
`DESIGN-mind-loop-v0.7.md` §8/§9 的对应行标成已做/部分。

**没做**：P1 的抑制表/配额细化/goal 目标栈、P2 的每角色 persona 合并；`accessScoring` 的
shadow→active 切换判据（重叠率统计）不在本版（默认不改排序）；felt 词表不开放自定义。

## v2.3.6 — 心智回路 P0.6：能力档案 K + 三级护栏（schema 10 → 11）

> 设计：[`docs/DESIGN-mind-loop-v0.7.md`](docs/DESIGN-mind-loop-v0.7.md) §2.4（能力/硬安全/三级护栏）、§8、§9-P0.6
> 手机端迁移：[`docs/MIGRATION-v2.3.6.md`](docs/MIGRATION-v2.3.6.md)

**问题**：模型不知道"该按什么水平对待这个人"，更危险的是**没有独立于能力的硬安全**——
剂量上限、配伍禁忌、过敏/禁忌、法定红线可能被"对方是专家"这种理由绕过；不可逆动作也没有强制确认。

**改法**（只做能力 + 护栏，不做 access/配额/抑制）：

- **schema 11**：新表
  `user_competence(domain, declared, evidence, level, updated_at)`（**用户级**，不按角色卡）与
  `guardrail_log(id, session_id, turn, domain, tier, level, hard_checks, action, at)` + 2 条索引；幂等建表。
- **`src/competence.js`**（纯函数优先）：
  - 证据聚合：产出 `0.30×(1−e^(−n/20))`、显式确认/复用 `0.25×(1−e^(−c/2))`、
    纠正/否定 `−0.40`（单次即满权重）、术语密度 `0.15`（**永远标 heuristic**）、
    回退 `−0.30`（单次即扣）、"坚持"最多 `+0.05`；
  - `E = clamp(Σ, 0, 0.75)`，按 `0.5^(未用天数/180)` 衰减；权重之和恰好等于 0.75（封顶即上限）；
  - `combineLevel(declared, E)`：**证据最多抬到"熟手"，专家只能来自用户声明**；
    声明是硬覆盖（声明 novice 不会被证据抬档）；`overrideDeclared` 支持 `auto` 回到证据档；
  - `explainCompetence` 返回逐项分项（可解释、可覆盖）；服务层 `competenceOf / setDeclaredLevel /
    explainCompetence`；证据只接**已有信号**（事实确认/否定、召回 used、miss、规则抽取产出），不新造事件。
- **`src/guardrail.js`**（纯函数）：
  - `evaluateGuardrail({domain,text,competence,rules,redlines,safety,irreversible,refuseAllowed})`
    → `{tier, hardChecks, objection, requiresConfirm, ...}`；
  - **硬安全与 tier/能力无关**：剂量上限/下限（从 `role.rules/redlines` 解析 `X g/克/mg`、
    `上限/以内/区间/至少`）、配伍禁忌（红线关键词）、过敏/禁忌（U 层 safety 字段）——命中即提示；
  - **不可逆动作永远 `requiresConfirm: true`**；三级 tier 只改说明深度与是否要一句确认；
    **不提供"拒绝"档**，`refuseAllowed` 只在调用方显式允许且不可逆时为 true。
- **接线**：`memory` 暴露 `competenceOf / setDeclaredLevel / explainCompetence / evaluateGuardrail /
  logGuardrail / guardrailLog / competencePromptLines`；`context` 注入一行
  `能力档位：<domain> 按 <档> 对待（<tier>）` + 命中硬安全时的"必须提示"约束（**不加"拒绝"**）；
  `evaluate` 每次落一行 `guardrail_log`（会话最近 turn/seq）。
- **命令**：`/brain competence`（档案 + 分项 + 最近护栏评估）、
  `/brain competence set <domain> <novice|practitioner|expert|auto>`。
- **测试**：新增 `test/competence.test.mjs`（24 条：schema 11、E 公式/封顶/衰减、沉默不计分、
  纠正>确认、声明覆盖、E 不封顶专家、tier 映射、**同一请求 expert/novice 硬检查完全相同**、
  不可逆确认、剂量/配伍/过敏命中、日志落库、命令、reset）；`smoke` schema 11；`confidence`/`isolation`
  的版本断言同步。
- **文档/版本**：README / DETAIL / test/README 同步；新增 `docs/MIGRATION-v2.3.6.md`；
  `package.json` → `2.3.6`；`DESIGN-mind-loop-v0.7.md` §8/§9 的 P0.6 标 「✅ 已实现 v2.3.6」。

**取舍 / 没做**：能力 K 是启发式（术语密度只是弱代理，标 heuristic；权重先记录分项、样本够了再拟合）；
`access` / 配额 / 曝光惩罚 / 抑制 / supersession（P1）、即时体验 X（P2）不在本版；
每个域的证据计数放 `meta` 的 `competence.counters.<domain>`（JSON），`user_competence.evidence`
只存派生的 E；`/brain reset` 连能力档案与护栏日志一起清（用户级也算"忘掉一切"）。
（`narrative`/叙事相关语义不属于本插件，本版不新增任何叙事概念。）

## v2.3.5 — 心智回路 P0.5：角色隔离 + U 层 + narrative（schema 9 → 10）

> 设计：[`docs/DESIGN-mind-loop-v0.6.md`](docs/DESIGN-mind-loop-v0.6.md)（§2 / §2.3 / §2.6 / §8.1 / §9-P0.5）
> 手机端迁移：[`docs/MIGRATION-v2.3.5.md`](docs/MIGRATION-v2.3.5.md)

**问题**：所有会话/角色共用一个记忆池；没有"设备级用户档案"（过敏/禁忌这类安全信息只能靠
碰运气被召回）；叙事态（角色扮演）写入的内容会污染工作态检索。

**改法**（只做 P0.5：数据层默认 `self`、会话绑定、U 白名单、narrative 标记；不做能力档案/护栏/access）：

- **schema 10**：`memory_turns / memory_facts / memory_episodes / entities` 加 `character_id`
  （默认 `'self'`）；前三张再加 `narrative`（1 = 叙事态写入）。新表
  `session_character(session_id, character_id, owner_id, narrative_level, updated_at)` 与
  `user_profile(field, value, shareable, safety, pinned, confirmed, source, updated_at)`；
  按角色索引 4 条；旧库 `ensureColumn` 幂等补列。
- **一次性迁移（schema < 10）**：旧 `scope_kind='global'` 事实 → `character/self`
  （新语义：`global` 只留给 U 白名单）；`meta.profile.user_name` → `user_profile(name, …,
  shareable=1, source='inferred', confirmed=0)`；日志 `schema-migrated`。
- **会话 → 角色绑定**（`src/memory.js`）：`characterOf / setCharacter / narrativeOf / setNarrative`。
  默认 `self`/`work`；切角色必须显式（`/brain character set <id>`），旧角色的记忆留在旧
  `character_id` 下，新角色读不到；会话切换不迁移任何数据。
- **写入带角色/叙事**：`rememberTurn` 从会话绑定取角色并写 `narrative`；`applyFacts` 的
  user 长期画像 → `scope_kind='character'`（跨会话、本角色内），`event/other` → `session`，
  self 侧 → `character`；`rememberEpisode` 也带角色/叙事（consolidator 无需改动）；
  实体层（`createEntityStore`）所有读写按 `characterId`（默认 `self`），匿名病例同样只在本角色内。
- **读取过滤（打分之前）**：`recallOriginals / recallEpisodes / searchTurns / recentTurns /
  factsForPrompt` 只取当前会话角色；工作态默认不读 `narrative=1`（`includeNarrative:true` 回溯）；
  `factsForPrompt` 的 `character` 作用域要求 `scope_id === 当前角色`；单角色默认行为不变。
- **U 层**（设备级、跨角色共享）：白名单 `name / language / timezone / allergy / contraindication /
  medical_warning / emergency_contact`；安全字段强制 `safety=1 pinned=1 shareable=1`；
  `userProfileForPrompt()` 只给 `shareable=1` 或 `safety/pinned` 的字段。
  **自动抽取永远不写 U**（代码里没有任何抽取路径调用 `upsertUserProfile`）；只有
  `/brain user set`（`source=user_declared, confirmed=1`）与迁移来的旧名字（`inferred`）。
- **注入**（`src/context.js`）：U 层安全/共享字段先注入（**预留预算、不参与配额/冷却**，
  过敏/禁忌 100% 注入），末尾加一行 `当前角色：<id>（叙事态：是/否）`；其他注入格式不变。
- **命令**：`/brain character [set <id>]`、`/brain narrative on|off`、
  `/brain user [set <field> <value> [share=1|0] [safety=1|0]]`；`/brain patient` 只看当前角色。
- **测试**：新增 `test/isolation.test.mjs`（21 条：schema 10、默认 self、事实/轮次/情节/实体隔离、
  切换角色、U 白名单与 pinned、narrative 过滤、9→10 迁移、命令）；
  `smoke` 的 schema 断言 9→10；`scope` 的迁移断言改成 `character/self`、`case` 测试的本地 DDL 补列。
- **文档/版本**：README / DETAIL / test/README 同步；新增 `docs/MIGRATION-v2.3.5.md`；
  `package.json` → `2.3.5`；`DESIGN-mind-loop-v0.6.md` §9 的 P0.5 标成「已实现 v2.3.5」。

**取舍 / 没做**：`persona` / `mood` 的角色维度本轮不做（基线单角色，App 已有）；
能力档案 K 与三级护栏（P0.6）、access/配额/抑制/supersession（P1+）不在本版；
每侧事实上限仍跨角色共享（§5.3 已知取舍）；`/brain reset` 连 U 层一起清（设备级"忘掉一切"）。

## v2.3.4 — 心智回路 P0a：置信度 / 来源 / 元认知 / 可解释

> 设计：[`docs/DESIGN-mind-loop-v0.3.md`](docs/DESIGN-mind-loop-v0.3.md)（§3.2 / §7 / §8 / §9-P0a）
> 手机端迁移：[`docs/MIGRATION-v2.3.4.md`](docs/MIGRATION-v2.3.4.md)

**问题**：记忆只有"在不在"和权重，没有"这条有多可信 / 从哪来"。
低置信的推测与用户亲口说的混在一起注入，模型分不清该不该断言，用户也没法从注入里看出依据。

**改法**（第一刀只做 P0a，不新建表、不动 access/抑制/supersession）：

- **schema 8 → 9**：`memory_facts` 加 `source_kind`（`user_said|inferred|tool_result|consolidated`）/
  `n_plus`（用户确认次数）/ `n_minus`（用户否定次数）；旧库 `ensureColumn` 幂等补列，
  旧行按 `consolidated / 0 / 0` 处理（`conf = 0.5`，不假装有数字）。
- **写入来源**：规则抽取的事实 → `user_said`；`factExtractMode: 'llm'` 补充的事实 → `inferred`；
  旧数据/兜底 → `consolidated`；`upsertFact` 默认 `user_said`，可显式传 `sourceKind`。
  合并到已有事实时**保留原有来源与计数**（不从 `user_said` 降级成 `inferred`，也不重置用户确认）。
- **置信度**：`conf = (n_plus + 1) / (n_plus + n_minus + 2)`（初值 0.5 = 未知），由
  `rowToFact` / `factsForPrompt` 一并给出；`used/ignored`（召回被用上/被忽略）**只进召回学习与可及性，
  不混进 conf**（v0.3 §7.1）。
- **注入措辞**（`src/context.js`，追加不改变原格式）：`conf < 0.4` 前缀「（没把握）」；
  `sourceKind === 'inferred'` 前缀「（推测）」；两者都命中只加一个「（没把握，推测）」；
  高置信事实不加前缀、行格式与预算逻辑不变。
- **元认知**（P0a 只做两条）：只要本轮**真正注入**了低置信或推测事实，就在注入段尾部
  （收尾提示之前）加一句「（不确定的记忆要明说没把握/是猜的。）」；没有这类事实不加。
- **用户确认/否定计数（P0b 最简版）**：下一轮用户文本**句首**命中
  `对|是的|没错|就是这样|对的|对的呢` → 上一轮注入的事实 `n_plus + 1`；
  命中 `不对|不是|错了|不是这样|你记错了` → `n_minus + 1` 且 `weight − 0.05`（下限 0.05）。
  检测是纯函数 `detectFactFeedback`（「对不起」「对不对？」不会被误判）；应用后清空，
  同一条事实不会被连点。服务新方法：`confirmFact(id, {delta})` / `confidenceOf(id)` /
  `markFactsInjected(ids)` / `observeFactFeedback(text)`。
- **可解释**：`debugSection: true` 时 `sectionText` 额外写 `recall-explain` 日志，
  每条注入的 fact/召回原文都带 `id / kind / score(或分项) / conf / sourceKind`
  （facts 没有分项时 `score: null`）。
- **测试**：新增 `test/confidence.test.mjs`（22 条：schema 8→9 迁移、conf 公式、
  规则/LLM 来源标记、`（没把握）`/`（推测）`、确认/否定 ±、weight 下限、explain 字段、
  上下文接线）；`test/smoke.mjs` 的 schema 断言 8→9。
- **文档**：README / DETAIL / test/README 同步；新增 `docs/MIGRATION-v2.3.4.md`；
  `package.json` → `2.3.4`。

**没做（留 P0b/P1+）**：`user_correction` 抑制表与 TTL、`confidence` 独立表（P0a 复用 facts 的三列）、
access 打分（shadow→active）、配额、supersession、即时体验 X、目标栈 G。

## v2.3.3 — 匿名病例（不知道名字也能认人）

> 设计：[`docs/DESIGN-anonymous-case-v2.3.3.md`](docs/DESIGN-anonymous-case-v2.3.3.md)
> 手机端迁移：[`docs/MIGRATION-v2.3.3.md`](docs/MIGRATION-v2.3.3.md)

**问题**：v2.3.2 之前实体层只认名字（`患者张三` / `病人：李姐` / `张三先生`），但真实使用里
用户往往**不知道对方姓名**，只会说「这个病人头晕三天」。没有名字就抽不出对象 → 当前对象为空、
记忆退回"关于用户的一锅粥"、跨患者讨论时仍然只能靠相似度猜。

**改法**：用「症状 + 患者语境」在本会话建**匿名病例**，后来知道名字再合并。

- `src/entities.js` 新增：
  - `CASE_SYMPTOM_TERMS`（通用症状词表，可扩展）+ `extractCaseAnchor(text)`
    → `{anchor, switched} | null`：必须命中症状词 + 患者语境；句首「我/咱/本人」且无强语境词时不建
    （那是用户自己的症状）；锚点取最长症状词。
  - store：`sessionCase(sessionId)` / `currentCase(sessionId)`（焦点里的病例）/
    `ensureSessionCase({sessionId, anchor, switched})` / `upgradeCaseToEntity(caseId, entityId)`。
- 「当前病例」由**焦点**决定（不是"最近创建的那个"）：说「他/这个」接回焦点病例；
  换人词（另一个/换个/下一个…）在同会话新建病例（一个会话可有多位患者）。
- 后来给出真名（或点到具名对象）：病例的 `entity_turns` / `entity_facts` **整体迁移**到具名实体，
  删病例、焦点切过去——"先按症状记、后来知道叫张三"的合并路径。
- 注入渲染：`【当前对象 · 未命名患者（病例 · 头晕）】`（不把症状当人名）；
  `kindLabelOf('case') === '病例'`。
- DB：schema 8，`entities` 加 `session_id`（旧库 `ensureColumn` 幂等补列）+ `idx_entities_session`；
  命名实体 `session_id = NULL`，同名症状在不同会话不会复用成同一个病例。
- 测试：新增 `test/case.test.mjs`（12 条：锚点规则、同会话多轮同一病例、换人新建、
  "我头疼"不建、闲聊不注入、首次说症状就建档、名字升级时轮次/要点一起搬走）。

**取舍**：跨会话同一患者**不自动合并**（没有名字就没有可靠身份，自动合并=串味）；
不覆盖的症状表述不建病例（可通过词表扩展）；LLM 判对象暂不做。

## v2.3.2 — 事实作用域（跨患者串味的根治）

> schema 6 → 7（`memory_facts` 重建表）。设计见
> [`docs/DESIGN-fact-scope-v2.3.2.md`](docs/DESIGN-fact-scope-v2.3.2.md)，
> 手机端迁移见 [`docs/MIGRATION-v2.3.2.md`](docs/MIGRATION-v2.3.2.md)。

**问题**：`memory_facts` 只有 `side`（user/self），没有"这条事实讲的是谁/哪场对话"。
所有会话的事实混在一个池子里，问"李四的降压药"时"张三青霉素过敏"照样进候选
（v2.3.1 只是用相关性下限压住零重叠，语义上它仍属于全局池）；实体层有 `entity_facts`，
但事实注入仍走全局池，没有对象约束。

**改法**：给事实加作用域，写入时归因、读取时 fail-closed 过滤。

- schema 7：`memory_facts` 重建为
  `(side, text, norm, kind, weight, hits, created_at, last_seen_at, scope_kind, scope_id, source_session)`，
  唯一键 `UNIQUE(side, scope_kind, scope_id, norm)`；新增 `idx_memory_facts_scope`。
  迁移（`src/db.js:migrateFactScope`）幂等、失败不阻塞打开；旧事实一律 `global`。
- 写入归因（`src/memory.js`）：
  - 长期画像类（`GLOBAL_FACT_KINDS`：profile/preference/style/promise/project/relation/habit/memory）
    → `global`（跨会话都带）；
  - `event` / `other` → `session`，`scope_id` = 来源轮次的 sessionId（`source_session` 同步记录）；
  - LLM 补充事实：整批同一会话归该会话，否则 `global`；
  - `upsertFact` 可显式传 `scopeKind/scopeId`（`entity` / `character` 留给手机端多角色/对象档案用）；
  - 旧签名 `applyFacts(userTexts, selfTexts, llmFacts)` 仍兼容（按 `global` 写）。
- 读取过滤：新增已导出的 `factVisibleInScope` / `normalizeFactScope`；
  `factsForPrompt(side, query, limit, scope)` 按
  `global ∨ 本会话 ∨ 本轮焦点对象 ∨ 本角色` 过滤，**拿不到当前会话就不注入会话级事实**。
- 新开关 `factScopeFilter`（默认 `true`；`false` 退回 v2.3.1 全池行为，排障/滚动升级用）。
- `snapshot().counts.factsByScope` + `/brain memory` 展示作用域分布。
- `buildContextText({ characterId })`：手机端多角色可传入，事实过滤会带上该角色作用域。
- `facts(side, { scopeKind, scopeId })` 可选过滤（不传 = 旧行为）。
- 测试：新增 `test/scope.test.mjs`（13 条：schema 6→7 迁移、会话隔离、fail-closed、
  entity/character 过滤、跨作用域不合并、旧签名兼容、计数）。

**已知取舍**：v6 旧库里的 `event` 事实迁移后仍是 `global`（没有来源可回溯），
升级后老数据仍可能跨会话可见，新写入才真正隔离；要立刻干净就 `/brain reset confirm`（会先备份）。
自动把规则事实绑到实体、session 事实的 TTL、跨作用域提升，均留给后续版本。

## v2.3.1 — 基线缺陷修复（2026-12-09）

> 不含新功能。目标是"别编、别串、别丢原文、开关说话算数"。
> 手机端（Flutter）按本基线实现时，请同步这一版的语义变更：
> **逐条迁移清单见 [docs/MIGRATION-v2.3.1.md](MIGRATION-v2.3.1.md)**（⚠️ 必改 / ✅ 照抄 / 🚫 要删的都标了）。

### 修复：数据正确性

- **原文裁剪只裁未归档未消化**（`src/memory.js`）：`maxTurns` 改为按会话裁剪
  `consolidated = 0 AND archived = 0` 的行；已归档 / 已后台消化的原文永不再被上限删除，
  `memory_archives.turn_ids` / `memory_episodes.turn_ids` 不再悬空。
  多会话时不会再用 A 会话的新消息驱逐 B 会话的原文。
- **归档绝不替换未落库的节点**（`src/archiver.js`）：替换区间取实际落库组的 span，
  并逐节点校验每个将被 shadow 的节点都落在已落库组的区间内；有任何缺口（孤轮 / 旧标记 /
  读回不一致）整批放弃（`skipped-in-range`）。`textCompatible` 改为严格归一化相等；
  `measureArchiveTokens` 只调一次 `meter.measure`。
- **dryRun 只算不写**：`archiveDryRun: true` 时不再先 `persistOriginals`（原来每个 `turn/end`
  都会往 `memory_turns` 写一遍并触发裁剪/重写 markdown）。
- **`/brain reset confirm` 真的忘掉**（`src/memory.js`）：补清 `entities` / `entity_facts` /
  `entity_turns` / `characters` / `character_versions` / `memory_archives` / `wm_state` /
  4 张 `recall_*` 表，并重建特征权重初始行、丢弃实体/角色懒缓存。
- **事实不再被截断合并/静默丢弃**（`src/memory.js`）：相似度比较改用未截断原文；
  `INSERT OR IGNORE` 被 `UNIQUE(side,norm)` 忽略时按 merge 处理（`hits+1`，不计 `added`）；
  `insertFactRow` 返回真实插入结果。
- **事实注入加相关性下限**（`src/memory.js`）：`query` 非空时，零 bigram 重叠且不是
  `profile/preference/style/promise` 的事实**不注入**（症状：问"李四的降压药"却塞进
  "张三青霉素过敏"）。
- **历史清洗不再复制原文**（`src/db.js`）：`migrateTurnOrigins` 移到旧 JSON 导入之后，
  只标 `origin`，不再把 system 文本写进 `memory_events`。
- **水位线先取后等**（`src/memory.js`）：事实抽取/摘要的 `lastSeq` 在 `await` 之前取，
  LLM 调用期间到达的轮次不会被跳过并标记已处理。
- **脑镜像原子写 + 节流**（`src/memory.js`）：`brain.md` 走 `tmp + rename`，默认 2s 内最多写一次
  （`force` 可绕：reset/close/手工 upsert）。

### 修复：实体层（症状：虚词被当病人）

- 新增 `BAD_NAMES`（量词/代词/虚词/通用称呼）与 `isAcceptableName`（长度 2..12、
  不含停用字、首字不是数量/指示字）；`这位` `一个` `一起` `这些` `不是` `好` `再`
  一律不建对象；删除 `pickName` 的两处单字兜底。
- 敬称后缀规则要求候选以常见姓氏开头，并过 `isAcceptableName`。
- `resolveMentions` 去掉 `list(500)` 窗口，改全表 + 白名单 + ASCII 词边界；
  `findByName` 去掉 `list(200)` 窗口。
- **不再把整句用户原话写成 `mention` 事实**（`ingestTurns` 只 `linkTurn`）：
  「当前对象」不再退化成最近对话滚动窗口，也不会与召回原文双份注入；
  `addFact` 去重改成 SQL；渲染结构化要点带 `[主诉]` 之类标签、空对象整块跳过、
  超预算按整行裁；`kindLabelOf('person') → '人物'`。
- `resolveForTurn`：没点名时必须出现指代词（他/她/它/这位/那位/这个/那个/该患者…）
  才继承本会话焦点，避免换对象又没点名时把上一个患者档案当成"当前对象"。
- `upsert` / `addFact` 的 id 修为 `shortId('ent')` / `shortId('efact')`
  （原 `ent-undefined-…`）。

### 修复：注入与预算

- 实体段长度计入总预算；收尾提示必留；裁剪改成"按整段丢弃（self → user → work → 实体段整行）"，
  不再末尾字符 `slice` 切半句。
- facts 也进冷却（`fact:<id>`）；`stats.mood` 不再虚报；`preview()` / `assemble({advanceState:false})`
  不推进 `round`、不写 `seen`、不记注入（原来每跑一次 `/brain` 都压制真实注入并污染学习统计）。
- `recentTextsFor` 使用 `config.recallTopicTurns`（原来写死 2）；`recordRecallMiss` 前检查
  学习开关。

### 修复：开关与配置

- `enabled: false` 现在**整层不工作**（四个插件都不建库、不迁移、不订阅、不 provide；
  上下文层不注段、不消化、不归档、不注册 `/brain`）。服务不存在时其余层按"该层不可用"降级。
- 删除死开关 `userName` / `agentName`（全仓零读取点）；`recallTopicTurns` 真正接线并收敛到 1..3。
- `recallLearningEnabled: false` 时学习层**不读也不写**任何 `recall_*` 表。
- `entityEnabled: false` 或 `entityExtractMode: 'off'` 时不再抽实体/字段；
  `consolidateMode: 'off'` 时 `run()` 直接 disabled，插件也不再订阅。
- `dynamicsEnabled: false` 时人格渲染基线（不读演化后的 traits）。
- `store.booleanOr` 识别 `"false"/"0"/"no"/"off"` 字符串。
- 兼容入口与 bundle 行同时存在时不重复 `provide`（`src/plugins/util.js`）；
  `provide` 失败会关掉刚建的资源，不再漏 DB 句柄；`/brain` 注册保留 disposer（可重注册）。
- `llm.js`：删掉不可达的 `provider/defaultModel` 分支；`max-tokens` 截断时打一次
  `llm-truncated` 告警。

### 修复：情绪 / 人格 / 域角色

- 信号 `hit()` 加否定前缀判定（`不怎么/毫不/并不/不太/才不/不/没/无/未/非`，`特别/个别/分别` 例外）
  与 ASCII 词边界：`我不累` 不再算累、`不开心`/`没成功` 不再算开心、`好吧` 不算提问。
- 好感度改渐近增长（`+= 0.06 × (1 - affection)`，不饱和到 1.0），负面信号每轮最多 `-0.01`；
  深夜惩罚只作用于 self 侧且数值真变才记轨迹；energy 扣减有下限（0.05）。
- 域角色超预算收缩顺序：偏好 → 习惯 → 擅长 → 身份（截 120 字）→ 规范（整条丢）→ 转人工 →
  不确定策略；**`redlines` 永不进收缩步骤**，删除字符级 `slice`。
- 采集：`user/message` 里角色不是 user 的一律不当用户原话；连发用户消息**追加**不覆盖；
  `parentSession` 判空不再误判子会话。

### 测试 / 工程

- 新增 `test/fixes.test.mjs`（9 条针对本版修复的回归）；`test/e2e.mjs` 修好收尾的 EPERM
  （dispose + closeAllDatabases 后再删临时目录），退出码 0。
- smoke 断言同步新语义：`context.disabled-no-section`（禁用即不 provide）、
  `archive.dry-run-no-persist`、`migrate.system-origin-only`。
- 新增 `LICENSE`（MIT，与 `package.json` 一致）；`package.json` 版本 `2.3.1`，
  `files` 补上 `tools/` / `examples/` / `LICENSE` / `CHANGELOG.md`。
- `cordis.patch.yml` 出厂默认改为保守值：`archiveEnabled: false`、`archiveDryRun: true`、
  `entityExtractMode: rule`，删除 `userName` / `agentName`，与 `src/config.js` 的默认值一致。
- 文档：README / DETAIL / test/README 同步上述语义与默认值；删除已过时的情绪注入示例。

## v2.3.0 / v2.2.0 / v2.1.0 / v2.0.0 / v1.x

历史变更见 README 对应小节。
