# @shenyue/dsh-brain

## 架构基线（Phase 1–5）

- [统一架构与数据模型规范](docs/ARCHITECTURE-unified.md)：阶段职责、概念唯一职责、角色所有权契约、Phase 2 医疗模型降级、Phase 3 授权审批修正。
- [Phase 4 通用事项连续性设计](docs/PHASE4-continuity.md)：Continuity Record / Decision / Action / Artifact / Timeline / Domain Extension，明确禁止复制 Phase 2/3 模型。

把「AI 助手的大脑」做成 5 个 **DSH 原生插件**（4 个 Host 层 + 1 个 Web 界面），按人的记忆分层来搭：

- 前三层是**长期记忆面（潜意识）**：`dsh-memory` 存原文/事实/情节，`dsh-mood` 存情绪，
  `dsh-persona` 存双向倾向；
- 第四层 `dsh-context` 是**工作记忆面（表意识）**：「当前这一轮模型看到什么」就是它决定的 ——
  既**往回捞**（把相关原文/事实召回进上下文），也**往外搬**（归档旧轮次，用一行标记替换；
  归档/已后台消化的原文永久留在 `memory_turns`，不再被轮数上限裁掉）；
- 第五层是**界面层**：独立包 `@shenyue/dsh-brain-ui`（本仓库 `ui/` 目录），
  在 **设置 → 大脑** 里看记忆/情绪/人格，并手动整理或重置。

不接桌宠、不监听任何端口、不向插件自己的服务器发任何数据。**原文永不改写**；会被编辑的只有
「当前上下文」。默认零模型调用；只有把摘要/角色/实体字段抽取切到 `llm` 模式时才会用到
DSH 的 `ctx.llm`（请求走你自己的模型路由）。（归档**默认关闭**，打开后默认 `archiveDryRun: true`
先演练，确认日志里的"本应归档哪几轮"没问题再关掉 dryRun。）

## v3.12.6：Phase 5 缓存/索引整表重建/锚点驱动召回

- 角色作用域召回缓存（返回深拷贝、索引变更失效）；`recallRebuildIndex` 可重建被删除的索引表；
  `context.recallEvidence` 无 query 时从锚点生成线索；全量 53 入口通过。

## v3.12.5：Phase 5 turn 展开分页修复

- `recallExpand(kind:'turn')` 支持 total/nextCursor/hasMore 分页；全量 53 入口通过。

## v3.12.4：Phase 5 统一多方式召回入口与锚点联动

- `recallLookup` 统一分派 search/original/entity/episode/belief/turn/time；`context.recallEvidence`
  自动记录 recalled_ref 锚点（不写长期记忆）；全量 53 入口通过。

## v3.12.3：Phase 5 D6/D7 相似经历/角色隔离与索引性能

- 大历史检索优化（覆盖快速检查、批量原文查询、仅本页匹配词）；相似经历按 entity/episode 不混淆；
  2000 轮重建约 600ms、关键词查询约 49ms；新增 52 入口全量通过。

## v3.12.2：Phase 5 D4/D5 深层追溯与上下文证据组织

- `recallExpand` 支持 turn/entity/episode/belief/time 继续追溯；`context.recallEvidence` 将证据组织为
  `[原文]`/`[派生:…]` 带来源的上下文文本且只读长期记忆。全量 51 入口通过。

## v3.12.1：Phase 5 D3 工作记忆锚点

- 新增 `recall_anchors` 与 `recallAnchors/recallAnchorSet/recallAnchorClear/recallAnchorRebuild`；
  锚点按角色/会话隔离、可清空重建，不触碰长期记忆；全量 50 入口通过。

## v3.12.0：Phase 5 D1/D2 原始记忆检索与原文定位

- 新增 `memory_search_terms` 倒排索引（可重建、按角色）、`src/recall5.js`；memory 暴露
  `recallSearch/recallOriginal/recallTurn/recallTurnContext/recallRebuildIndex/recallIndexStats`。
  支持原文证据、分页续召、角色隔离、索引重建。全量 49 入口通过。

## v3.11.4：召回学习自适应统计按角色隔离

- 词权重/特征权重用角色前缀 key；recall_misses/recall_item_stats 加 character_id；learning 读写 API 与
  context 调用链按角色作用域。全量 48 入口通过。

## v3.11.3：access 自适应状态按角色隔离与安全边界文档

- access shadow 统计/auto 切换态按角色隔离，reset 仅清当前角色；新增 `docs/SECURITY-BOUNDARY.md`
  说明五插件认证、外部插件/Host 边界与 setCharacter 限制。全量 47 入口通过。

## v3.11.2：setCharacter 所有权与安全拒绝

- 新增 `setCharacterChecked`；绑定登记 ownerId 后只有同一 owner 可改绑；多角色无绑定/空角色安全拒绝，
  单角色 self fallback 记录降级日志；`characterOf` 多角色未绑定返回 null。全量 46 入口通过。

## v3.11.1：派生任务缺失识别与回填

- 新增 `findMissingDerivedJobs()` 与 `backfillDerivedJobs()`：扫描已 consolidated 却无 job 记录的历史轮次，
  补建并执行派生任务；原轮次只读、固定角色。全量 45 入口通过。

## v3.11.0：阶段 B（P1）派生任务恢复

- 新增持久 `memory_derived_jobs`（entity_ingest / cognitive_ingest）与 `src/derived-jobs.js`；
  主事务成功后派生任务独立执行/重试，失败不回滚原文，`processing` 崩溃可恢复，重复执行幂等。
  新增 `v3110-derived-jobs.test.mjs`（6 项）；全量 45 入口通过。

## v3.10.0：阶段 A（P0）人格自动演化角色隔离

- 人格自动演化链路 `Consolidator Batch → maybeUpdateCharacter → characterNeedsRevision → characterRow
  → runCharacterStep → characterStore.get/save/versions` 全程固定 characterId；多角色未给角色时安全拒绝。
  Character Store 支持显式 characterId，版本记录 `previous_version`/`evidence_episode_ids`。
  新增 `v3100-character-isolation.test.mjs`（6 项）；全量 44 入口通过。

## v3.9.30：认知档案事件带来源

- `cognitive_profile_events.source_episode_id/source_turn_ids` 记录来源 episode/轮次。
  全量 43 入口通过。

## v3.9.29：Pending 先落库后进内存

- `rememberPending` DB 写入成功后才更新内存 Pending；写库失败不推进水位。全量 43 入口通过。

## v3.9.28：实体事实记录单轮来源

- 单轮 LLM 结构化实体抽取的 `entity_facts.turn_id/session_id` 写入该轮/会话；多轮保持 NULL。
  全量 43 入口通过。

## v3.9.27：角色版本记录来源模型

- `character_versions.source_model` 记录成功生成角色版本的 LLM 路由模型名。全量 43 入口通过。

## v3.9.26：共享评估内容哈希与 stale 标记

- 共享评估记下评估时正文哈希；正文变更后旧评估仍在但 `stale=true`，重新评估恢复新鲜。
  全量 43 入口通过。

## v3.9.25：LLM 事实/摘要记录模型名

- `memory_facts.source_model`、`memory_fact_evidence.model`、`memory_summary_versions.source_model`
  记录产生时的路由模型名；规则来源保持 NULL。全量 42 入口通过。

## v3.9.24：真实进程崩溃注入测试

- 新子进程测试在事务中 exit(9) 后重开数据库：未提交写入全部回滚、已提交原文保留、恢复后可写。
  全量 42 入口通过。

## v3.9.23：LLM 事实可带来源轮次标记

- 事实抽取提示加入 `[turn:id]` 标记并要求模型输出 `sourceTurnId`；只接受本批真实存在的 id。
  全量 41 入口通过。

## v3.9.22：单轮 LLM 事实精确来源

- 单轮批次的 LLM 事实 `source_turn_id` 指向该轮；多轮批次保持 NULL。
  全量 41 入口通过。

## v3.9.21：角色版本带来源轮次与算法

- `character_versions.evidence_turn_ids/source_algorithm` 记录角色定义来源轮次与算法（llm/fallback）。
  全量 41 入口通过。

## v3.9.20：人格历史记录来源序号

- `persona_changes.source_session_id/source_seq` 记录自动人格变化的来源会话/事件序号。
  全量 41 入口通过。

## v3.9.19：摘要版本记录生成算法

- `memory_summary_versions.source_algorithm` 记录摘要生成模式（consolidator 为 rule/llm）。
  全量 41 入口通过。

## v3.9.18：被淘汰的旧共享评估留审计副本

- S9 合并重复共享快照时被淘汰的旧评估先写入 `memory_quarantine`（完整旧行），再删除。
  全量 41 入口通过。

## v3.9.17：五插件内部认证

- 用户确认的信任域是**本仓库五个插件**（memory/mood/persona/context/UI），其他插件不关心。
  新增 `src/bundle-auth.js`：每个插件认领本 ctx 唯一身份令牌，跨插件取值走权限表 + 受限门面；
  UI 只拿到快照/整理/重置允许的方法，mood/persona 只拿到 `characterForSession`。
- 这是同进程应用层认证（防误用/越权调用），不是防恶意代码读取内存或绕过 `ctx.get` 的平台隔离；
  其他插件仍可通过原始 `ctx.get('brain*')` 访问服务。全量 41 入口通过。

## v3.9.16：事实多来源证据

- 新增 `memory_fact_evidence`（同一事实可有多轮/多算法证据）；`reset` 一并清理。
  全量 40 入口通过。

## v3.9.15：摘要版本带来源轮次

- `memory_summary_versions.source_turn_ids` 记录本版摘要来源轮次；consolidator/runSummary 传入。
  全量 40 入口通过。

## v3.9.14：情绪历史读取来源序号

- `mood.history()` 返回的轨迹带 `sourceSessionId/sourceSeq`。全量 40 入口通过。

## v3.9.13：人格基线覆盖留历史

- `setBaseline` 变更时把 old→new 写入 `persona_changes`（reason=`baseline`）。全量 40 入口通过。

## v3.9.12：Episode turnIds 校验

- `rememberEpisode` 过滤不存在/跨角色的 turnIds（不落悬空引用）。全量 40 入口通过。

## v3.9.11：情绪历史来源序号

- `mood_history.source_session_id/source_seq` 记录触发情绪变化的事件来源（时间衰减保持 NULL）。
  全量 40 入口通过。

## v3.9.10：snapshot 按角色过滤

- `snapshot(options)` 只返回当前作用域角色内容；多角色无上下文返回空；`/brain` 命令传入 sessionId。
  全量 40 入口通过。

## v3.9.9：领域扩展迁移也保留旧快照

- `migrateExtensions` 成功迁移前把旧快照写入 `continuity_extension_history`；迁移失败不写历史。
  全量 40 入口通过。

## v3.9.8：领域扩展不可变历史

- 领域扩展快照更新前写入 `continuity_extension_history`（旧 data_json 可追溯）；`reset` 一并清理。
  全量 40 入口通过。

## v3.9.7：共享快照不可变历史

- 重交付/撤销/换绑前把共享快照旧行写入 `shared_knowledge_history`；`reset` 一并清理。
  全量 40 入口通过。

## v3.9.6：归档记录按角色过滤（P0-03 部分）

- `memory_archives.character_id`（由被归档轮次推导）；`archives()` 只返回当前角色记录。
  全量 40 入口通过。

## v3.9.5：系统事件按角色过滤（P0-03 部分）

- `memory_events.character_id` + 采集器写入事件角色；`events()` 只返回当前作用域角色的事件。
  全量 40 入口通过。

## v3.9.4：删除/合并的不可变审计副本

- `removeFact` 前写入 `memory_quarantine`（fact-removed），审计失败则不删；
  S9 合并旧重复 `shared_knowledge` 行前保存完整旧行（shared-knowledge-merged）。全量 40 入口通过。

## v3.9.3：摘要不可变版本历史

- 每次摘要更新把新版本写入 `memory_summary_versions`，当前值仍在 `memory_summaries`；
  `reset` 一并清理。全量 40 个入口通过。

## v3.9.2：情绪历史与滚动摘要不截断

- `mood_history` 不再按 `historyLimit` 删除旧轨迹；`appendSummary` 只追加不截断
  （注入预算仍由上下文层裁剪）。全量 40 个入口通过。

## v3.9.1：任务书第一阶段补丁（P1-02/P1-03）

- 连发用户消息不再因 `maxTextChars` 截掉 Pending 旧前缀；`reset` 备份失败会中止（记忆/情绪/人格），
  `/brain reset confirm` 如实报错，不会“备份失败仍全删”。
- `memory_facts` 增加 `source_turn_id` / `source_algorithm`：规则事实记录来源轮次，LLM 补充标 `llm`，
  旧数据字段为 NULL（不伪造）。
- 全量 40 个入口通过。

## v3.9.0：任务书第一阶段（P0-01/P0-02/P1-01 + 长期记忆无损）

- Pending 按首次接收角色固化；角色切换 / 重启后不会把 A 的消息配对给 B。
  `collector_pending` / `wm_state` 主键含 `character_id`，旧库自动重建，归属不明数据保留在未认领槽位或隔离区。
- Consolidator 按轮次行内 `character_id` 拆单角色批次，固定 owner 贯穿 facts / episode / summary / 认知；
  facts 与标记同事务，失败整批回滚可重试。
- `maxTurns` / `maxFactsPerSide` 不再删除长期记忆；事实合并不再覆盖原文。
- 一批只有 ID / 错误上下文的内存接口已强制角色过滤；`handle()/entities()/boundaryFor()` 等低层直通
  与 Host 调用者身份仍是已知缺口（详见 `docs/REMAINING-WORK.md`）。
- 全量 40 个入口通过（原 38 + 2 个任务书回归文件）。

## v3.8.8：残余语义边界收口（S5/S9/S10、P2-12）

- **S5**：公共知识写入票据绑定正文 SHA-256；换正文不能复用旧票据。
- **S9**：同一事项重复授权只保留一条 `shared_knowledge` 快照（旧库升级自动合并）。
- **S10**：未知领域只接受核心生命周期状态，不接受 fallback 域的附加状态。
- **P2-12**：通用测试示例清理为 client/project/person 语境；全量 38 个入口通过。
- **部署必备**：跨角色授权 / 公共知识写入依赖审批密钥，必须显式配置
  `approvalKey`（插件 config）、`DSH_BRAIN_APPROVAL_KEY` 或 `DSH_BRAIN_APPROVAL_KEY_FILE`
  三者之一；未配置时这两类写入 fail-closed（一直 pending / 不可写）。

## v3.8.7：审查/未完成报告归档

- [未完成项与风险报告](docs/REMAINING-WORK.md)；审查与验证报告索引见 [docs/reports](docs/reports/README.md)。

## v3.8.6：S1 Episode 关联真正生效

- consolidator 的 summary episode 映射到结构化 Episode，观察不再丢失关联；
- 全量 38 个入口通过。

## v3.8.5：S7/S8 收口

- 去重注释修正；扩展迁移器无 registry 时 fail-closed。全量 38 个入口通过。

## v3.8.4：S6 实体层默认关闭医疗

- 实体低层缺省 `domains.medical=false`，医疗用例显式开启；全量 38 个入口通过。

## v3.8.3：Episode 关联补齐与 v3.8.2 同步

- consolidation 的 summary episode 映射到结构化 Episode，观察不再丢关联；
- 合并审批密钥注入、角色存在性、公共知识票据、扩展迁移器、shared continuity 等；
- 全量 38 个入口通过。

## v3.8.1：审查 P0/中危收口

- 关域注入段去医疗标签；continuity 核心域白名单移除 medical；completed_at、列表过滤、
  显式 recordId、事项 Episode/Artifact/Relations 修复。全量 37 个入口通过.

## v3.8.0：医疗扩展目录迁移 / 扩展数据落库

- 医疗实现迁入 `src/extensions/medical/`，`/brain patient` 按域门禁；扩展数据表与 API 接入 memory。
- 全量 37 个入口通过。

## v3.7.1：Phase 2 残余与 Phase 3 API 补齐

- 实体抽取提示词按 domains 门禁；新增 cognitiveProfileRebuild / accessGrantRequest / accessGrantValidate。
- 全量 37 个入口通过。

## v3.7.0：Phase 4.3 领域注册 / 4.4 上下文接线

- Domain Registry 与扩展校验；Resolver/事项上下文接入 prompt；全量 37 个入口通过。

## v3.6.0：Phase 2 解耦、Phase 4.2/4.4、Phase 3 预算

- Phase 2 医疗默认关闭：核心 schema 不建医疗表、动态加载扩展、实体/Episode 门禁；新增通用验收。
- Phase 4.2：Structured Knowledge/Decision/Action/Artifact；4.4 Record Resolver；4.1 契约修复。
- Phase 3：认知段预算、观察来源/关联、人格阈值。
- 全量 35 个入口通过。

## v3.5.1：授权票据与 Phase 4 阻塞项修复

- 授权审批改为宿主 HMAC 票据；字符串自称 user/system/admin 不能自批。
- Phase 4：修跨角色覆盖、reset 残留、同一轮多事项丢失；公共知识进入 Composer。
- 测试：`phase3-spec` 11 项；全量 32 个入口通过。

## v3.5.0：子代理团队落地（审批/Phase 4/公共知识/Phase 2 范围）

- 共享授权：owner 创建默认 pending，用户/系统/管理员批准，模型不能自批。
- Phase 4.1：Continuity Record/关联/时间线/状态机/幂等，已接入 `memory` 服务。
- 公共知识：域隔离、软删除、来源保留，已接入 `memory` 服务。
- Phase 2：`cases.js` 标记为可选 medical domain extension，范围修订文档落地。
- 测试：`phase4-1` 10 项、`phase3-public` 10 项；全量 32 个入口通过。

## v3.4.0：Phase 3 规范核心缺口修复

- Experience Integrator：整理时自动形成观察/观点/关系/档案（幂等）。
- Context Composer 接入运行时 prompt，来源标签按规范统一。
- 人格自动变化写 `persona_changes`；traits 补证据元数据。
- curated_summary 可交付；共享 provenance 补发生时间/原始类型；观察支持 task_result/external。
- 测试：`phase3-spec` 7 项；全量 30 个入口通过。

## v3.3.9：Phase 2/3 审查可修项收口

- upsert 只按规范名合并（C1）；无 id/seq 轮次用内容指纹幂等（L3）；
  `upgradeCaseToEntity` 事务化（L4）；事件按 rowid 排序（L6）。
- 接收者列表不再暴露 owner metadata（C13）；reset 一并清人格基线与特征（C17）；
  `queryTextFor`/`recentTextsFor` 去掉多余 characterId 参数（D7）。
- 测试：`review-followup` 24 项；全量 29 个入口通过。
- 设计边界保留：`entities()`/`handle()` 内部 API、sessionId 信任根、
  业务唯一约束迁移、ensureColumn 极端降级。

## v3.3.8：写路径与摘要读取收口

- `upsertFact` / `rememberEpisode` / `appendSummary` / `setSummary` 只接受
  boundary/sessionId；裸 characterId 不再可写。
- `summaries` 改为 boundary/session 解析；内部用 `summariesForCharacter`。
- 测试：`review-followup` 21 项；全量 29 个入口通过。
- 未关闭：`entities()`/`handle()` 内部 API、D7 多余信任参数、U2 信任根。

## v3.3.7：Proxy 绕过与视图修复

- 内部作用域改为模块内 `WeakMap` 登记，Proxy 无法伪造。
- `/brain memory` 情节视图与 `memoryScopeOptions` 改用 session/boundary。
- 单角色部署也不再接受裸 `characterId`。
- 测试：`review-followup` 19 项；全量 29 个入口通过。
- 未关闭：写路径 characterId、`entities()`/`handle()`、`summaries()`、U2 信任根。

## v3.3.6：统一访问上下文（U1/U2 架构修复）

> 说明：[docs/SECURITY-access-context.md](docs/SECURITY-access-context.md)。

- `scopeFromOptions` 只接受可信 boundary / sessionId / 单角色 self 回退；
  **不再接受裸 `characterId`**。
- `facts` / `factsForPrompt` / `recentTurns` / `recallOriginals` /
  `recallEpisodes` / `recentExperience` / `episodes` 统一走该解析器；
  多角色无绑定时返回空。
- 后台聚合读取使用模块私有 Symbol，不导出、不可伪造。
- 删除 `characterIdOf()`；测试迁移到 sessionId，不引入测试后门。
- **测试**：`review-followup` 增至 18 项；全量 29 个入口通过。
- U2 记录：`boundaryFor(sessionId)` 仍是信任根，同进程插件威胁模型待宿主约束。

## v3.3.5：最终复核新缺陷修复（N1–N4、U12–U14）

- 「其实/其次/该怎么做」不再触发焦点；「该患者」仍可。
- 迁移别名回填只改默认 0.5，不覆盖人工降权。
- 版本号别名 `1.0` 不再命中 `10`。
- merged 患者读取侧（`caseList`/`caseForPatient`）也落到 active 目标。
- `beliefUpdate` 只改 evidenceRefs 也会合并落库；`confidence:null` 保留旧值。
- 撤销后的 shared 审计记录不再返回 content；shared 列表候选上限 10000。
- **测试**：`review-followup` 增至 17 项；全量 29 个入口通过。

## v3.3.4：审查复核跟进（B1/B2/B4-B6/B8、C1/C3-C8、C24）

> 复核报告：`_review/phase2-conformance.md`、`_review/phase3-conformance.md`。

- `entityApplyExtraction` 改用严格 Boundary；`entityIngest` 按 session 拆批，
  不再把混合批次写到第一个会话的角色。
- `entityList`/`entityResolve`/`entityApplyExtraction` 在 consolidator 传 `sessionId`，
  多角色部署不再静默禁用 LLM 实体抽取。
- 指代正则恢复「该/其」并用排除词防止「其他/其中」误触发。
- 迁移别名置信度对已迁移存量库补到 0.85。
- merged 患者建病例落到 active 目标；`setPrivateSummary` 拒绝归档实体。
- `matchAliases` 英文/数字词边界（Tom 不再命中 Tomcat）。
- M3 重新评估按条事务化，失败可重试；M5 拒绝 observation 共享来源与来源不一致；
  M5 评估/交换前校验 grant；M2 列表不再因 limit 截断；过去 `expiresAt` 创建即 expired。
- **测试**：`test/review-followup.test.mjs`（11 项）；全量入口增至 29 个。

## v3.3.3：Phase 2 审查修复（S1/S2、M1/M2/M4-M8、L2）

> 来源：`_review/phase2-review.md`；说明：
> [docs/SECURITY-phase2-fixes.md](docs/SECURITY-phase2-fixes.md)。

- **S1**：实体 memory API 统一走严格 `entityCharacterOf`；未绑定会话写入返回 0、
  读取返回空，不再回退 `self`。
- **S2**：`findByName` 只返回 active；merged 沿 `merged_into` 落到 active 目标；
  archived 不再接收新数据。
- **M1/M2**：resolver 歧义锁定 ambiguous；指代正则加边界并移除单字「该/其」。
- **M4**：Episode 写入检测调用方事务，不再嵌套 BEGIN 丢失/回滚。
- **M5**：迁移别名 confidence 0.5 → 0.85，旧别名可 matched。
- **M6/M7/M8/L2**：归档/合并患者不可建病例；encounter 跨病例幂等冲突返回 null；
  归档实体不可写别名/认知；addAlias 冲突返回既有别名。
- **测试**：`test/phase2-5.test.mjs`（10 项）；全量入口增至 28 个。

## v3.3.2：Phase 3 审查剩余项修复（M1–M7 / 部分 L）

> 来源：`_review/phase3-review.md`。

- **M1** 重复撤销不再重复 challenge/降置信度；
- **M2** Composer 过滤懒过期 shared，`sharedKnowledgeList(status:'expired')` 可查；
- **M3** belief / relationship 主状态与历史同事务；
- **M4** 重新评估合并证据，不覆盖原 refs；
- **M5** belief 共享来源校验（归属/active/grant），observation 不再接受 shared 来源；
- **M6** 非法 `expiresAt` 拒绝创建，过期 pending 不能激活；
- **M7** reset 清理 `shared_knowledge_assessments`；
- L1/L3/L4/L6/L7：评估部分更新、撤销后交付、初始 status、观察引用、superseded 状态。
- **测试**：`test/phase3-6.test.mjs`（14 项）；全量入口增至 27 个。

## v3.3.1：Phase 3 安全修复 H1/H2

> 来源：独立审查 `_review/phase3-review.md`；说明：
> [docs/SECURITY-phase3-hardening.md](docs/SECURITY-phase3-hardening.md)。

- **H1 Boundary 伪造修复**：`createAccessContext` 生成的对象登记到模块内
  `WeakSet`，`isTrustedBoundary()` 校验；`entityCharacterOf` 删除显式
  `characterId` 回退，只信任可信 boundary / 会话绑定 / 单角色 self 回退。
- **H2 撤销后读取修复**：`sharedKnowledgeGet` 校验 `status==='active'` 与
  grant；Composer 过滤非 active shared；审计仍用 `sharedKnowledgeList`。
- **测试**：`test/phase3-5.test.mjs`（9 项）；全量入口增至 26 个。
- **未修**：Phase 3 M1–M7、Phase 2 S1/S2 等，按审查优先级另行处理。

## v3.3.0：Phase 3.4 知识交流与 Context Composer（schema 14 增量）

> 设计：[docs/DESIGN-phase3-exchange.md](docs/DESIGN-phase3-exchange.md)；
> 迁移：[docs/MIGRATION-phase3-4.md](docs/MIGRATION-phase3-4.md)。

- **Knowledge Exchange**：接收角色评估共享知识（accepted / questioned / rejected），
  形成自己的 `belief`（`source_type='shared_knowledge'`）。
- **不冒充亲历**：共享内容不写入接收角色的 observation/episode/persona_baseline。
- **重新评估**：授权撤销、共享撤销、过期 → 相关 belief 进入 `challenged`，保留历史。
- **Context Composer**：`composeCognitiveContext()` 返回带来源标签的
  profile/persona/mood/relationship/entity/episode/observation/belief/sharedKnowledge；
  共享知识再次校验 grant。
- **测试**：`test/phase3-4.test.mjs`（10 项）；全量入口增至 25 个。
- **Phase 3 完成**：3.1–3.4 四个子阶段全部交付。

## v3.2.0：Phase 3.3 受控跨角色授权与 Shared Knowledge（schema 14 增量）

> 设计：[docs/DESIGN-phase3-sharing.md](docs/DESIGN-phase3-sharing.md)；
> 迁移：[docs/MIGRATION-phase3-3.md](docs/MIGRATION-phase3-3.md)。

- **Memory Access Grants**：`memory_access_grants` 明确 owner/recipient/资源/
  范围/权限/状态/过期；默认拒绝，未授权不能读取。
- **范围**：single_resource / episode_summary / entity_facts /
  selected_observations / curated_summary；禁止 all_memory 等全量范围。
- **生命周期**：pending → active → revoked / expired；未生效、撤销、过期均拒绝。
- **撤销**：owner 撤销后立即拒绝，关联 shared_knowledge 级联 revoked。
- **Shared Knowledge**：接收端内容快照 + 来源角色/资源/grant/时间/置信度；
  共享不等于继承，不写入接收角色的经历。
- **未来记忆**：旧授权只覆盖创建时资源，不自动纳入新增。
- **测试**：`test/phase3-3.test.mjs`（13 项）；全量入口增至 24 个。

## v3.1.0：Phase 3.2 人格与关系演化（schema 14 增量）

> 设计：[docs/DESIGN-phase3-evolution.md](docs/DESIGN-phase3-evolution.md)；
> 迁移：[docs/MIGRATION-phase3-2.md](docs/MIGRATION-phase3-2.md)。

- **人格变化流程**：`persona_changes` 提议 → 批准 → 应用；未批准不能应用，
  单次负面反馈只能形成提议，稳定基线不被自动覆盖。
- **稳定/可演化/临时分层**：`persona_baseline`（稳定）、`persona_traits`（可演化）、
  `mood_state`（临时）；变化保留原因、证据与置信度。
- **关系状态**：`relationships` + `relationship_history`，按角色独立，
  state 合并更新，每次变化留历史。
- **情绪边界**：情绪只写 `mood_*`，不自动改人格；单次冲突不永久化。
- **边界**：全部经 Boundary；B 不能批准/应用 A 的人格变化，关系互不复制。
- **测试**：`test/phase3-2.test.mjs`（11 项）；全量入口增至 23 个。

## v3.0.0：Phase 3.1 独立认知主体（schema 14 增量）

> 设计：[docs/DESIGN-phase3-cognition.md](docs/DESIGN-phase3-cognition.md)；
> 迁移：[docs/MIGRATION-phase3-1.md](docs/MIGRATION-phase3-1.md)。

- **认知档案** `cognitive_profiles`：每个角色一份，版本递增，变化写
  `cognitive_profile_events`。
- **观察** `observations`：内容/类型/来源/实体/Episode/时间/置信度；
  `source_type` 区分用户陈述、模型推断、共享知识。
- **观点** `beliefs`：对象/命题/置信度/状态/证据；同一对象可有多条不同观点；
  更新、挑战、替代都写 `belief_changes`，不静默覆盖。
- **认知上下文** `buildCognitiveContext()`：返回带 `SELF_OBSERVATION` /
  `SELF_BELIEF` 标签的结构，不拼接自然语言、不默认注入。
- **边界**：全部认知 API 经 Boundary；未绑定/跨角色拒绝。
- **测试**：`test/phase3-1.test.mjs`（11 项）；全量入口增至 22 个。
- **未开放**：跨角色共享（3.3）、人格演化（3.2）、知识交流（3.4）。

## v2.9.0：Phase 2.4 Patient / Case / Encounter 分离（schema 14 增量）

> 设计：[docs/DESIGN-phase2-case.md](docs/DESIGN-phase2-case.md)；
> 迁移：[docs/MIGRATION-phase2-4.md](docs/MIGRATION-phase2-4.md)。

- **患者仍是实体**（`entities(kind='patient')`），不新建 Patient 表；
  新增 `cases`（病例）、`encounters`（就诊）、`case_notes`（症状/诊断/药物/检查）。
- **病例时间线**：就诊与要点按发生时间排序；要点区分用户陈述 / 推断 / 已核实。
- **冲突保护**：显式换患者不复用；症状/药物完全不重叠时新建候选病例；
  多开放病例返回 ambiguous；不同患者的病情不合并。
- **边界**：所有病例/就诊/要点查询按角色隔离；B 不能读 A 的病例时间线。
- **兼容**：旧 `entities(kind='case')` 匿名病例保持原逻辑，不自动转换。
- **测试**：`test/phase2-4.test.mjs`（13 项）；全量入口增至 21 个。

## v2.8.0：Phase 2.3 自动实体解析与指代消歧（无 schema 变更）

> 设计：[docs/DESIGN-phase2-resolver.md](docs/DESIGN-phase2-resolver.md)。

- **候选排序**：名字 > 高置信别名 > 提及 > 会话焦点 > 最近 Episode 参与者；
  同一实体取最高分并记录来源。
- **指代门控**：只有出现「他/她/这个/那个/上次…」等指代信号时才使用会话焦点；
  普通陈述句不会被最近聊过的人接管。
- **低置信隔离**：别名 confidence <0.8 或候选接近时保持 candidate/ambiguous，
  不自动选择、不自动合并。
- **自动记录**：`resolveTurnAndRecord()` 只调用 2.2 的幂等入口；
  resolved → captured Episode + 参与者，candidate/ambiguous → candidate Episode 无参与者，
  unresolved 不建 Episode。
- **边界**：全部经 Boundary；未绑定/跨角色拒绝。
- **测试**：`test/phase2-3.test.mjs`（11 项）；全量入口增至 20 个。

## v2.7.0：Phase 2.2 结构化 Episode（schema 14 增量）

> 设计：[docs/DESIGN-phase2-episode.md](docs/DESIGN-phase2-episode.md)；
> 迁移：[docs/MIGRATION-phase2-2.md](docs/MIGRATION-phase2-2.md)。

- **与对话摘要分离**：新增 `episodes / episode_entities / episode_events`；
  既有 `memory_episodes`（后台摘要）保持不动。
- **事件身份**：类型、标题、摘要、时间范围、来源 session/turn、confidence；
  参与者多对多，带角色与置信度。
- **生命周期**：captured → candidate → validated → active → completed → archived；
  非法迁移拒绝，每次变更写审计事件。
- **幂等**：同一 `(character_id, source_turn_id)` 只创建一个；写入与关联同事务。
- **边界**：所有 memory API 先过 Boundary；B 不能读/关联 A 的 Episode。
- **测试**：`test/phase2-2.test.mjs`（10 项）；全量入口增至 19 个。

## v2.6.0：Phase 2.1 实体模型、别名与角色认知（schema 14 增量）

> 设计：[docs/DESIGN-phase2-entity.md](docs/DESIGN-phase2-entity.md)；
> 迁移：[docs/MIGRATION-phase2-1.md](docs/MIGRATION-phase2-1.md)。

- **实体扩展而非重建**：沿用 `entities / entity_facts / entity_turns / wm_state`，
  新增 `status`（active/candidate/merged/archived）与 `merged_into`。
- **结构化别名** `entity_aliases`：记录文本、类型、来源、置信度；
  同一别名可以对应多个实体，**不做全局唯一**；唯一性只在同角色+实体+归一化别名。
- **角色认知** `character_entity_knowledge`：每个角色对实体有独立的
  `knowledge_status / 最近观察 / confidence / private_summary`；B 读不到 A 的摘要。
- **Entity Resolver 初版** `memory.entityResolveEntity()`：
  `matched / candidate / ambiguous / new / unresolved / denied`；
  只给建议，不自动建实体、不自动合并。
- **边界**：实体、别名、认知查询全部按 `character_id` 过滤；未绑定会话返回 `denied`。
- **迁移**：旧 `entities.aliases` 文本 → 结构化别名；既有实体 → known 认知；幂等。
- **测试**：`test/phase2-1.test.mjs`（10 项），全量入口增至 18 个。

## v2.5.0：Phase 1 认知隔离（schema 14）

> 设计见 [docs/DESIGN-phase1-boundary.md](docs/DESIGN-phase1-boundary.md)，迁移见
> [docs/MIGRATION-v2.5.0.md](docs/MIGRATION-v2.5.0.md)。**不推倒重写**：单角色老库升级后行为连续。

- **边界引擎**：新增 `src/boundary.js`（访问权限判定）——与 `src/access.js`（检索相关性打分）
  严格分离。所有模型面记忆读取、原文检索、`/brain recall|memory <关键词>` 都先过边界；
  `boundaryResult()` 返回显式 `{allowed:true,characterId}` / `{allowed:false,reason}`，
  不再用 SQL 片段或 `null` 表达权限（避免被误用成全库查询）。
- **身份策略**：`identityPolicy: 'auto' | 'self-fallback' | 'deny'`（默认 `auto`）。
  `auto` 只在**单角色部署**（只有默认卡、无非 self 会话绑定）时允许无绑定会话回退 `self` 并标记
  `degraded`；多角色部署对无绑定会话直接 `denied`。**绝不回退到最近活动角色**。
- **schema 14**：新增 `cognitive_spaces`（与角色 1:1 派生，权威映射）与 `memory_quarantine`
  （无法确认归属的数据只进隔离区）；`mood_state / mood_history / persona_traits / persona_baseline`
  补齐 `character_id`——情绪与人格直接构成角色独立认知，不能跨角色共享；`memory_summaries`
  同样按角色存储。**新库的 `character_id` 没有默认值**：运行时写入必须显式提供，缺角色 = 拒绝/隔离；
  旧库补列默认仅为物理兼容，不参与运行时身份判断。
- **事实容量**：`maxFactsPerSide` 改为**按角色**计算；新增 `maxFactsTotal`（默认 0 = 关）作为
  全局硬上限，达到时只压缩/拒绝当前角色的新写入，**不跨角色淘汰**。
- **请求级上下文**：删除模块级 `activeSessionId`、全局冷却状态与"最近用户文本"兜底；
  `systemPrompt.section` 改为从 assembly context 取 `session.id`；冷却与最近注入统计按会话隔离。
- **采集顺序**：助手消息**先落库成功，才删 pending、才推进水位**；落库失败保留 pending 以便重放；
  turn id 对同一 `(session,seq)` 确定性生成，重放幂等（`INSERT OR IGNORE` + `UNIQUE(session_id,seq)`）。
- **降级可见**：任一层 `init` 失败仍加载但暴露 `health()`；记忆层失败时边界 fail-closed
  （不注入、不检索）。新增 `/brain health`（含 schema、身份策略、隔离区条数、降级原因）。
- **测试**：新增 `test/phase1.test.mjs`（v2.5.1 补丁后 **26 项**），覆盖 `/brain search` 跨角色、
  情节/摘要隔离、未绑定原文检索、缺绑定写入隔离、同会话切角色、Pending 幂等，以及
  facts 唯一键、缺 session 拒绝、反馈隔离、关系轮次、mood/persona 角色读取；
  原有 16 个测试入口全部保留并通过。

## v2.4.0：Web 界面（设置 → 大脑）

前四层只有 `/brain` 命令，Web 端看不见任何东西。这一版补上一个**只读页面 + 三个动作**：

- **入口**：设置面板左侧导航「大脑」，和 General / Models / Plugins 并列（`settings.section`，
  `id: brain`，`order: 30`，同时注册导航图标）。中英文随 DSH 语言切换。
- **页面内容**：四张计数卡（轮次 / 事实 / 情节 / 已归档）、关于你 / 关于我两列事实
  （带来源与置信标签）、情绪五条量表、人格量表、最近情节、最近对话、运行状态脚注
  （上次整理时间、待整理轮次、数据目录、归档/角色/感受开关）。
- **动作**：`刷新`、`立即整理`（把还有未整理轮次的会话各触发一次后台消化，不写会话、不压缩）、
  `重置记忆`（二次确认，三层各自先 `VACUUM INTO` 备份再清空）。
- **传输**：Host 侧 `dsh-brain-ui` 行用 `ctx.connection.fetch` 注册两个**认证浏览器专用**路由
  `GET /api/dsh-brain/state`、`POST /api/dsh-brain/action`，和页面自己的 RPC 走同一条链路；
  插件不自己开端口、不做鉴权。没有 Web 的 profile（CLI）里这一行静默跳过。
- **只读**：页面不写库、不改原文；`重置` 是唯一破坏性动作，且必须显式确认（配置里
  `allowReset: false` 可整段关掉按钮）。
- **可调**：`factsLimit`(60) / `episodesLimit`(10) / `turnsLimit`(8) / `maxTextChars`(160)
  控制每屏列多少、每条截多长；原文仍在 `brain.db`。

> 界面首次生效需要刷新页面；如果「大脑」入口没出现，重启一次 DSH（客户端模块表在启动时组装）。

## v2.3.8：access 自动切换判据 + felt 语义回归（schema 不变、默认行为不变）

- **access 四态**：`accessScoring: 'legacy' | 'shadow' | 'auto' | 'active'`（默认仍是 **`shadow`**）。
  新增 `auto`：先按 shadow 只量不切，等 shadow 统计达标后**按会话**自动转 `active`（可回退）。
- **切换判据（写进 `/brain access` 与 DESIGN-access-shadow §5）**：每类型（episode/fact/turn；
  配额为 0 的类型豁免）样本 ≥200 **或** 轮 ≥20、`overlapRate ≥0.85`、`top1Same ≥0.90`、无 error；
  统计存 `meta`（`access.shadow.stats`，有上限/幂等），不新增表、**schema 仍是 13**。
- **可回退**：`/brain access reset` 清空统计回到观察期；或把 `accessScoring` 改回 `shadow`/`legacy`。
- **felt 语义回归**：投影阈值可配置（`feltThresholds`，5 个键，**默认 = v2.3.7 行为**；非法值回落默认），
  `projectFelt/feltForTurn` 支持可选 `thresholds`；episode 的 felt 快照带 `felt_v`（阈值版本，可回放）。
  `feltEnabled` 仍默认 **false**（opt-in），默认零注入零写表。
- 迁移见 [docs/MIGRATION-v2.3.8.md](docs/MIGRATION-v2.3.8.md)，测试
  `test/access-auto.test.mjs` 与 `test/felt-regression.test.mjs`。

## v2.3.7：边界清理 + access shadow + 即时体验 felt（本版重点）

- **删除 `narrative` 列（schema 12）**：按 App/文游边界，叙事是可选插件的事，brain 不再保留标记列
  （`memory_turns/facts/episodes.narrative`、`session_character.narrative_level` 一次迁移删除；
  旧数据保留，读取不再有叙事过滤）。`/brain narrative` 命令与 `includeNarrative` 参数移除。
- **access shadow（schema 不变，默认开）**：`accessScoring: 'legacy'|'shadow'|'active'`；
  `shadow`（默认）只对**已选中的**记忆算 access（rec/rel/imp/goal/mood/inh + 曝光惩罚），
  写 `access-shadow` 日志，**注入内容/顺序/配额完全不变**；`active` 才用 access 换排序
  （可随时回退）。曝光来自新只读接口 `brainMemory.recallExposure(ids)`。
- **即时体验 X（felt，schema 13，opt-in）**：7 标签（拿不准/被顶/被认可/好奇/疲惫/平静/说不上来）
  + 固定判定顺序、每轮最多 2 个；`feltEnabled` 默认 **false**，开启后注入
  `【即时】当前感受：…（只说这些，不新增情绪词）` 约束段；`experience` 表存稀疏标签，
  episode 存 felt 快照。元认知仍只有"没把握/猜的"两条（不加 access 版）。
- 迁移见 [docs/MIGRATION-v2.3.7.md](docs/MIGRATION-v2.3.7.md)，测试
  `test/access-shadow.test.mjs` 与 `test/felt.test.mjs`。

## v2.3.6：心智回路 P0.6 —— 能力档案 K + 三级护栏

模型该"按什么水平对待这个人"，以及**不随能力变的安全线**：

- **能力档案 K（用户级，不按角色卡）**：`user_competence(domain, declared, evidence, level)`。
  证据 = 产出（边际递减）+ 显式确认 + 纠正（权重更高）+ 术语密度（启发式）+ 回退；
  `E = clamp(Σ, 0, 0.75)`，180 天半衰期。**证据最多抬到"熟手"，专家只能用户显式声明**；
  `auto` 回到证据档。`/brain competence` 可看逐项分项，`/brain competence set <domain> <level>` 一键改档。
- **三级护栏（跟随 / 提示 / 说明）**：只改说明深度与"要不要一句确认"，**不提供"拒绝"档**。
- **硬安全不随能力变**：剂量上限/下限、配伍禁忌、过敏/禁忌（U 层安全字段）、法定红线命中就提示，
  **不能因为对方是专家就跳过**；不可逆动作永远要求确认（`requiresConfirm: true`）。
- **可解释**：每次评估落一行 `guardrail_log`（按什么档位、命中哪些硬检查、是直接给还是等确认）；
  `debugSection: true` 时 `recall-explain` 也带当前档位与硬检查。
- schema 11：`user_competence` + `guardrail_log`（旧库自动建表）。
  设计见 [docs/DESIGN-mind-loop-v0.7.md](docs/DESIGN-mind-loop-v0.7.md)，
  手机端迁移见 [docs/MIGRATION-v2.3.6.md](docs/MIGRATION-v2.3.6.md)，测试 `test/competence.test.mjs`。

## v2.3.5：心智回路 P0.5 —— 角色隔离 / U 层 / narrative（本版重点）

记忆挂**角色卡**、不挂会话：一个角色卡下多个会话共享记忆，换卡不共享；设备级用户档案（U）
跨卡共享但要过白名单；叙事态（角色扮演）写入的内容默认不污染工作态检索。

- **schema 10**：`memory_turns / memory_facts / memory_episodes / entities` 加 `character_id`
  （默认 `self`）；新表 `session_character`（会话→角色）与 `user_profile`（U 层）。
  旧库自动补列；旧 `global` 事实迁到默认角色，旧用户名迁进 U 层。
  （v2.3.5 当时还给前三张表加过 `narrative` 标记列，**已在 v2.3.7 删除**——叙事语义归 App 文游插件。）
- **角色隔离**：A 会话写的事实/轮次/情节/实体（含匿名病例）B 角色读不到；切角色 = 换一个人，
  必须显式（`/brain character set <id>`），旧角色的数据留在旧角色下。
- **U 层（设备级用户档案）**：字段白名单（称呼/语言/时区/过敏/禁忌/医疗警告/紧急联系人）；
  过敏等安全字段强制 `safety + pinned`，**预留预算、100% 注入**；**自动抽取永远不写 U**，
  只认用户显式声明（`/brain user set`）。
- **注入**：先注入 U 层安全/共享字段，末尾一行 `当前角色：<id>`；其余格式不变。
- 本轮不做：`persona` / `mood` 的角色维度（基线单角色；App 已有）；能力档案 K 与三级护栏（P0.6）；
  access/配额/抑制（P1）。
  设计见 [docs/DESIGN-mind-loop-v0.6.md](docs/DESIGN-mind-loop-v0.6.md)，
  手机端迁移见 [docs/MIGRATION-v2.3.5.md](docs/MIGRATION-v2.3.5.md)，测试 `test/isolation.test.mjs`。

## v2.3.4：心智回路 P0a —— 置信度 / 来源 / 元认知

记忆不止"在不在"，还有"有多可信、从哪来"。这一版先落第一刀（不新建表、不改排序）：

- **每条事实带来源**：`user_said`（对话里明确说过）/ `inferred`（模型低频补充的推测）/
  `tool_result`（预留）/ `consolidated`（旧数据/兜底）。
- **置信度 = 用户确认/否定计数**：`conf = (n_plus+1)/(n_plus+n_minus+2)`（初值 0.5 = 未知）；
  下一轮以「对 / 是的 / 没错 / 就是这样」开头 → 上一轮注入的事实 `n_plus+1`，
  「不对 / 不是 / 错了 / 你记错了」→ `n_minus+1` 且 `weight−0.05`（有下限）。
  `used/ignored`（被召回用上）只进召回学习，**不混进 conf**。
- **注入措辞（不改原格式）**：`conf < 0.4` 前缀「（没把握）」、推测事实前缀「（推测）」；
  两者都命中只加一个「（没把握，推测）」。
- **元认知**：只要注入了低置信/推测事实，注入段尾部多一句「不确定的记忆要明说没把握/是猜的」。
- **可解释**：`debugSection: true` 时每轮多写 `recall-explain` 日志（id / kind / score / conf / sourceKind）。
- schema 10：`memory_facts` 加 `source_kind / n_plus / n_minus`（旧库自动补列，旧行 conf 0.5）。
  设计见 [docs/DESIGN-mind-loop-v0.3.md](docs/DESIGN-mind-loop-v0.3.md)，
  手机端迁移见 [docs/MIGRATION-v2.3.4.md](docs/MIGRATION-v2.3.4.md)，测试 `test/confidence.test.mjs`。

## v2.3.3：匿名病例（不知道名字也能认人）

真实使用里用户往往**不知道患者姓名**，只会说「这个病人头晕三天」——只认名字就等于认不出人。
这一版按「症状 + 患者语境」在本会话建**匿名病例**：

- 说「这个病人头晕三天」→ 建出病例（`头晕`），注入显示 `【当前对象 · 未命名患者（病例 · 头晕）】`；
- 说「还是头晕，口干」→ 还是同一个病例；说「来看另一个病人，胃胀」→ 同会话新建第二个病例；
- 后来知道名字（「患者张三，胃胀好些了」）→ 病例的轮次/要点整体并入张三，病例消失、焦点切过去；
- 「我头疼」是用户自己的症状，**不建病例**；闲聊不注入；换患者又没锚点/指代时宁可空着；
- 跨会话同一患者**不自动合并**（没有名字就没有可靠身份，自动合并 = 串味）。

schema 8：`entities` 加 `session_id`（匿名病例按会话区分）+ 索引。
设计见 [docs/DESIGN-anonymous-case-v2.3.3.md](docs/DESIGN-anonymous-case-v2.3.3.md)，
手机端迁移见 [docs/MIGRATION-v2.3.3.md](docs/MIGRATION-v2.3.3.md)，测试 `test/case.test.mjs`。

## v2.3.2：事实作用域（跨患者串味的根治）

v2.3.1 用"相关性下限"缓解了串味，但 `memory_facts` 只有 `side`（user/self）一维——
**"这条事实讲的是谁/哪场对话"根本没进数据**，所以问"李四的降压药"时"张三青霉素过敏"
在语义上仍属于同一个池子。这一版把作用域写进事实本身：

- **schema 7**：`memory_facts` 重建为带 `scope_kind / scope_id / source_session`，
  唯一键 `(side, scope_kind, scope_id, norm)` —— 同一句话在不同会话/对象各存一条，不会被合并掉。
  旧库自动迁移，旧事实按 `global` 处理（幂等、失败不阻塞打开）。
- **写入归因**：长期画像（名字/偏好/习惯/承诺/在做的事/关系/记忆）→ `global`；
  `event`/`other` → 只属于**来源会话**（`session`）；`upsertFact` 可显式指定
  `entity` / `character`（手机端多角色）。
- **读取 fail-closed**：`factsForPrompt` 只注入 `global ∨ 本会话 ∨ 本轮焦点对象 ∨ 本角色`；
  拿不到当前会话就只注入 global，绝不跨对象硬塞。
- 开关 `factScopeFilter`（默认开；关掉退回 v2.3.1 全池行为，排障用）；
  `snapshot().counts.factsByScope` 与 `/brain memory` 展示分布。
- 设计见 [docs/DESIGN-fact-scope-v2.3.2.md](docs/DESIGN-fact-scope-v2.3.2.md)，
  手机端迁移见 [docs/MIGRATION-v2.3.2.md](docs/MIGRATION-v2.3.2.md)，测试 `test/scope.test.mjs`。

## v2.3.1：修基线缺陷（本版重点）

这一版不新增功能，专门修 v2.3.0 里会被线上用出来的问题：

- **原文不再被静默丢掉**：`maxTurns` 裁剪改成按会话、只裁「未归档且未消化」的轮次；
  归档遇到「区间里有一组没真正落库」（孤轮 / 旧标记 / 读回不一致）整批放弃，绝不替换未落库的节点；
  `dryRun` 真正只算不写。
- **不许再把虚词当对象**：`这位/一个/一起/这些/好/再` 这类量词、代词、虚词不再建实体；
  单字兜底删除；实体名匹配去掉 500 条上限与 ASCII 子串误命中。
- **「当前对象」不再是最近对话回收站**：不再把整句用户原话存成对象要点（只记轮次关联），
  要点只来自结构化抽取（主诉/处方…）；没有指代词（他/她/这位…）时不继承上一个对象。
- **注入不再超预算**：实体段的长度计入总预算，收尾提示必留；裁的是整段/整行，不再字符切半句；
  预览（`/brain`）不再推进冷却状态、不再污染召回学习统计。
- **开关说话算数**：`enabled: false` / `entityEnabled: false` / `entityExtractMode: 'off'` /
  `consolidateMode: 'off'` / `recallLearningEnabled: false` 都真的短路（不建库、不抽、不写 `recall_*`）；
  删掉了 `userName` / `agentName` 两个从没被读过的死开关。
- **`/brain reset` 真的忘掉**：实体档案、归档记录、角色定义与版本、检索槽位、召回学习数据一起清。
- **信号不再反判**：`我不累` 不再算"累"，`不开心` 不再算"开心"，`好吧` 不再是提问；
  好感度改成渐近增长、负面会回落，不再一轮轮顶到 1.0。
- **红线不再被截掉**：域角色超预算时按 偏好→习惯→擅长→身份→规范→转人工→不确定 收缩，
  `redlines` 永不丢。
- **测试**：`node test/fixes.test.mjs`（9 条针对本版修复的回归），`test/e2e.mjs` 退出码修好；
  smoke 149/149、entity 27/27、role 16/16、character 10/10。


| 插件行 | 层 | Service | 作用 |
|---|---|---|---|
| `dsh-memory` | 记忆层（长期记忆） | `brainMemory` | 双向长期记忆：`user` 侧（关于用户/「你」）+ `self` 侧（关于助手自己/「我」）；原文 + 事实 + 情节索引 + 摘要 |
| `dsh-mood` | 情绪层 | `brainMood` | 双向情绪：用户的 valence/energy、助手自己的 valence/energy/affection/status |
| `dsh-persona` | 人格收集层 | `brainPersona` | 双向倾向：用户沟通风格 + 助手表达倾向，随对话演化并回归基线 |
| `dsh-context` | **工作记忆层（当前上下文）** | `brainContext` | 编辑这一轮的上下文：召回（加）+ 归档（减，默认关）+ `/brain` 命令 |
| `dsh-brain-ui` | **界面层（Web）** | 无（读上面四层的服务） | 设置 → 大脑：记忆/情绪/人格一览 + 立即整理 / 重置记忆；路由 `GET /api/dsh-brain/state`、`POST /api/dsh-brain/action` |

## v2.3.0：实体层（患者 / 客户 / 项目 —— 跨会话的对象档案）

起因：记忆层是「关于用户」「关于我」两条平铺的线，真实工作里的对象是**分开的**——
张三的主诉、李四的处方、某个项目的进展混在一条事实流里，取回时只能靠字面相似度碰运气；
换个会话就接不上"上次说的那个患者"。

- **表（schema 6）**：`entities`（名字/别名/类型）、`entity_turns`（这个对象聊过哪几轮，
  可溯源到原文）、`entity_facts`（挂在对象上的带时间要点）。
- **规则抽取（`src/entities.js`），宁缺毋滥**：只认明确信号——
  `患者张三` / `病人：李姐` / `客户王先生` / `张三先生` / `项目留声` / `宠物豆豆`。
  中文没有分隔符，所以 2 字优先（`患者张三主诉咳嗽` 取 3 字会变成「张三主」），
  复姓与「姓+多字敬称」例外；**v2.3.1 起候选名还要过停用词/量词/代词白名单**
  （`这位` `一个` `一起` `这些` `不是` 之类直接丢弃），抽不出来就**不建档案**，绝不编。
- **两类关联都挂**：本轮新出现的对象 + 本轮只提到名字的既有对象（"接着上次说"）。
- **实体优先注入**：本轮提到的对象档案放在注入文本**最前面**（`【当前对象 · 张三（患者）】`
  + 带类型标签的结构化要点 + 最近聊到），预算不够时先保它。v2.3.1 起"最近聊到"只来自轮次关联，
  不再把整句用户原话写进要点（否则对象档案就退化成最近对话窗口）。
- **表意识槽位（v2.3.0）**：每个会话记一份"眼下在说谁"（实体 id + 时间，TTL 默认 30 分钟）。
  下一句只说「他今天怎么样」也能接上上一个患者；**v2.3.1 起必须有指代词（他/她/它/这位/那个…）
  才会继承**，换了对象又没点名时宁可空着；隔太久就失效，不硬接。
- **激活扩散（v2.3.0）**：跟当前对象**在同一段对话里出现过**的其他对象，作为
  `【相关对象】` 一并给出（例如"和患者李四在同一段对话里出现过"）。
- **睡眠期结构化巩固（v2.3.0）**：v2.3.0 的规则只把"原话片段"挂上去；v2.3.1 起不再写整句原话，
  结构化要点只来自 `entityExtractMode: llm`（后台低频模型把对话压成**主诉 / 症状 / 辨证 / 治法 /
  处方 / 医嘱 / 复诊 / 检查 / 过敏** 字段；只接受已知对象、同文本去重、失败静默）。
  默认 `rule`（零模型调用）保持诚实：没有结构化要点就只显示"最近聊到"。
- **命令**：`/brain patient`（列已知对象）· `/brain patient 张三`（档案 + 最近轮次）。
- **后台抽取**：后台整理（睡眠期）时顺带跑，纯 DB、同步、失败不影响整理。

> 现在的分工：**规范**说"该怎么答"，**角色**说"我是谁"，**实体**说"这次在说谁"，
> **记忆**负责把相关原文捞回来。

## v2.2.0：规范（静态）+ 角色（对话塑造的自我定义）

起因：v2.1.0 之前这个"大脑"只有双向记忆 + 情绪 + 人格数值。它能记住「用户喜欢直接」，
但**缺两类东西**，而它们是两件不同的事：

- **规范**：这个领域专业上必须守什么。人工写、不随对话变 —— 安全底线不能靠模型发挥；
- **角色**：「我是谁」。**这是由对话塑造的**，不是写定的。角色诞生时模型就该参与界定，
  之后随对话演化。

以前把这两件事混成"角色卡"（写死的人设），于是要么假、要么空。

### 规范层（`src/role.js`，静态，order 90）

- 只认通用字段：`domain / title / identity / expertise / habits / preferences /
  rules / redlines / referrals / uncertainty`，**插件不认识任何具体行业**；
- 结构：`【角色】` → `【用户画像】擅长·习惯·偏好` → `【专业规范】` → `【红线】` →
  `【必须转人工 / 线下确认】` → `【不确定时】`；
- 预算不够时按「不确定策略 → 偏好 → 习惯 → 擅长 → 身份 → 规范」逐级收缩，**红线永不丢**
  （v2.3.1：红线不进任何收缩步骤；仅标题+身份+红线仍超预算时允许超出上限，宁长不丢）；
- 默认关闭（`roleEnabled: false`）；配方示例：`examples/profiles/tcm.yml`（中医临床）、
  `examples/profiles/code-review.yml`（代码评审），校验 `node tools/render-profile.mjs <file>`。

### 角色层（`src/character.js`，动态，order 95）

- **bootstrap**：角色还是 v0、且攒够第一批证据（后台第一次整理）→ 让模型根据对话写第一版
  「我是谁」；
- **revise**：之后每攒够 `characterReviseEveryTurns`（默认 6）轮，带「当前定义 + 新证据」
  让模型改写；沿用仍然成立的部分，不因一次偶发对话改性格；
- **版本历史**：`character_versions` 只增不改，`/brain who` 能看每一版与原因；
- **降级**：模型不可用时**不编造**，用规则兜底（只写"我们聊过这些"的事实）并标
  `source: fallback`，下次修订覆盖；
- **注入**：`dsh-brain:self` 段，在静态规范之后、动态上下文之前 —— 它变化很慢，
  放前面能让 system prompt 前缀更稳定（缓存友好）。
- 命令：`/brain who`（看定义/版本）、`/brain who revise`（立刻重写）、
  `/brain who name <名字>`（改名，不产生新版本）。

> 三段的定位：**规范说"该怎么答"，角色说"我是谁"，记忆说"关于谁、答什么"**。
> 实体（患者/客户/项目）档案与实体优先召回是 v2.3.0 的事（schema 6 已建好
> `entities` / `entity_facts` / `entity_turns`，逻辑待接）。

## v2.1.0：角色隔离 + 召回自学习

用户要求：系统注入/代理消息不能混进「你以前说过」；召回层要像人一样，从「这条记忆后来被用上了吗」
里学会怎么召回（用户在 11-21 说「记忆是你的，召回层应该也会自学习去学怎么召回」）。

- **角色隔离（`src/roles.js`）**：按 message 的 `role` / `source.kind` + 文本特征
  （`Time sampled while`、`Browser time zone`、`Elapsed since`、`Agent … sent a message`、
  `Background subagent … finished`、`[已归档到记忆库`、system prompt 注入块）把消息判成
  user / assistant / system；system **永不进 user 侧**、不参与「你以前说过」召回。
  `memory_turns.origin` 记录来源；历史库里的 system 行在迁移时只把 `origin` 标成 `system`
  （v2.3.1 起不再把这些文本复制进 `memory_events`，避免"隔离区"自己又存一份原文）；
  清洗前后有 `turns-origin-migrated` 日志。
  新增 `includeSystemEvents:false`：默认只隔离不存，开启后系统/工具事件才落 `memory_events`。
- **召回自学习（`src/learning.js`，默认开）**：
  - 归因：本轮注入的片段出现在**下一轮 user 文本**（满分）才算 used；只出现在助手回复里算
    echo（0.5，归因时按 ignored 处理，不给 term 加权），都没有算 ignored。
    `recallLearningMode:'rule'` 零模型调用；`'llm'` 是低预算 judge，单轮最多 1 次。
  - 单条记忆 usefulness 用 EMA（α=0.3）；term 权重 used ×1.05 / ignored ×0.95（lr=0.05），
    clamp [0.1,3]，每天 ×0.95 向 1 回落；全局特征权重（relevance/salience/recency/topic/affection）
    用预测分与实际 use 的小步误差更新。
  - **遗忘信号**：user 文本命中 `/你忘了|不记得|之前说过|上次|我记得|忘了吗/` 时，把该句 +
    上一轮主题词写进 `recall_misses`，相关 term ×1.5，下一轮召回自然更强。
  - 打分 = 原公式 × 学到的 term/feature 权重；注入格式不变（原文片段 + 时间 + turn id）。
  - 全部失败静默只写日志；`recallLearningEnabled:false` 一键关闭（不写任何 `recall_*` 表）。
- **观测**：`/brain learn`（命中率 / top 学到的词 / 最近 misses / 特征权重）、
  `/brain recall <q>`（相关/重要/话题/新近/学习词 各贡献）、`snapshot().learning`、
  `brain-db learn`；schema 5 新增 `memory_events` + 4 张 `recall_*` 表。

## v2.0.0：全存 + 归档 + 话题召回

用户定义：**记忆库全存原文**；插件把「已确认在记忆库」的旧轮次从当前会话里移除（换成一条极短标记），
需要时再按话题把原文片段召回。

- **全存**：`memory_turns` 保存 user/assistant 完整原文（`maxTextChars` 默认 20000/条，可调大），
  `fetchTurn(id)` / `fetchRange` / `searchTurns` 随时精确取回；episode 只是索引。
  **v2.3.1 起**：`maxTurns` 只裁「未归档且未消化」的轮次（按会话），归档/已消化的原文永久保留。
- **归档**（`src/archiver.js`，镜像 DSH compaction 的安全 surface 替换）：
  `turn/end` 后按完整 turn + tool 配对平衡选段，**先落库并逐条读回校验**，再用
  `session.append('user/message', marker, { surfaceOp:{op:'replace', startSeq, endSeq},
  sourceEventSeqs })` 把旧段替换成 `[已归档到记忆库：N 轮 · 时间 · 可检索]`。
  保留最近 `keepRecentTurns` 轮 + 当前轮；**不调 compaction、不写摘要**。
  默认 `archiveEnabled:false` / `archiveDryRun:true`（机制已用 scratch 会话验证，默认交给用户打开）。
- **话题召回**（`src/context.js` + `memory.recallOriginals`）：字符 bigram + IDF + 时间衰减 + 归档加成，
  最近 1–2 轮判断话题连续性；与当前话题无关的归档段不注入，用户点名关键词时强加权；
  注入原文片段（≤120 字，带时间 + turn id），每轮 ≤`recallLimit`（4）条、预算 `recallMaxChars`（1200）、
  3 轮内不重复。
- **命令**：`/brain recall <关键词>`（看召回分数）、`/brain memory <关键词>`（列原文）、
  `/brain`（归档轮数/开关）。

## v1.2.0：后台消化（压入长期记忆）

用户要的不是「压缩」，是**记忆分流**：后台把表意识里的东西静默压入长期记忆，需要时再从
长期记忆把相关记忆捞到工作记忆。

- **后台消化（`src/consolidator.js`）**：`turn/end` 累计 `consolidateEveryTurns` 轮或空闲
  `idleConsolidateMs` 后触发；只读 `session/event` 与 `memory_turns`，产出事实 + 情节记忆
  （≤160 字小摘要 + 原文 turn 指针 + 当时 mood + salience）+ 滚动摘要，然后把轮次标记
  `consolidated = 1`。**已归档/已消化的原文永远保留**（`memory_turns`），不删、不改、不写任何会话事件。
- **工作记忆召回（`src/context.js`）**：每轮按「最新输入 + 最近两轮」检索 facts / episodes /
  旧对话原文 / 摘要，打分 = 相关度 + salience + 时间衰减（好感度高时关系类情节加权），
  3 轮内不重复注入（被再次提到会刷新），预算 `workingMemoryMaxChars`（默认 1200），按
  「画像事实 > 相关记忆 > 摘要 > 情绪/人格」裁剪，总长 `maxChars`（默认 1800）。
- **原文可精确取回**：`brainMemory.fetchTurn(id)` / `fetchRange(sessionId, fromSeq, toSeq)` /
  `searchTurns(query, {sessionId, since, until, limit})`；episode 只是索引。已归档/已消化的原文
  永远取得到；未归档未消化的轮次受 `maxTurns`（默认 60/会话）约束。
- **可观测**：`/brain` 显示长期记忆/上次整理/本轮注入；`/brain memory` 列出情节；
  `/brain memory <关键词>` 按关键词列原文（截断展示）；`/brain consolidate` 立即整理一次。

- **自动采集**：监听 `session/event`（post-commit 只读投递），把「用户消息 + 助手回复」
  配对成轮，喂给三层；默认跳过 subagent 子会话、按正则过滤、超长截断、按 seq 幂等。
- **自动注入**：`ctx.systemPrompt.section({ name: 'dsh-brain:context', order: 100, text })`
  每次组装 prompt 现算；任何异常返回空字符串；`enabled: false` 时**整层不工作**（不注段、不采集、
  不消化、不归档、不注册 `/brain`，也不 provide 服务）。
- **零依赖**：只用 Node 内置模块 + DSH 服务（`ctx.llm` 仅用于低频摘要/事实补充）。
- **可单层启停**：四个行各自独立 config，任一层 `enabled: false` 就真的不建库、不订阅、不 provide，
  停用不会拖垮其它层或注入本身。
- **数据**：`%USERPROFILE%\.dsh\dsh-brain\` 下的 **SQLite** 数据库 `brain.db`
  （`node:sqlite`，WAL，schema 14；表：memory_turns / memory_facts / memory_episodes /
  memory_archives / memory_events / memory_summaries / recall_item_stats /
  recall_term_weights / recall_misses / recall_feature_weights / mood_state / mood_history /
  persona_traits / persona_baseline / collector_state / collector_pending /
  entities / entity_facts / entity_turns / characters / character_versions / wm_state /
  session_character / user_profile / user_competence / guardrail_log / experience /
  cognitive_spaces / memory_quarantine），
  另有 `brain.md` 镜像（原子写 + 2s 节流）与 `brain.log` 日志。
  旧 v1.0.0 JSON 会在首次打开时自动导入并改名 `*.imported-<ts>`。
- **检索排序分**：`accessScoring`（默认 `shadow` = 只算 access 并写 `access-shadow` 日志、排序仍用旧分；
  `auto` = 判据达标后按会话自动切 active；`active` = 用 access 换排序；`legacy` = 完全用旧分）。
  判据与回退见 `/brain access`。
- **即时体验**：`feltEnabled`（默认 false）；开启后注入「【即时】当前感受：…（只说这些，不新增情绪词）」，
  稀疏标签存 `experience`，episode 存 felt 快照。felt 投影阈值可手调：
  `feltThresholds: { uncertain: 0.5, curiosityEnergy: 0.5, tiredEnergy: 0.3, tiredTurns: 10, calmValence: 0.15 }`
  （默认 = 现行为；非法值回落默认；快照里的 `felt_v` 记录当时用的阈值版本）。
- **核查工具**：`node tools/brain-db.mjs stats|turns|facts|mood|persona|learn|sql`；
  `node tools/verify-learning.mjs`（临时库 + 合成 user 事件，一键复现 used/ignored、权重上浮、
  miss、分数上升与 echo 回落）；`node tools/session-surface.mjs <session.v4.jsonl.zstd>`
  （只读统计 surface 节点/替换次数）。
- **命令**：`/brain`（总览）、`/brain memory`（含采集诊断与情节）、`/brain memory <关键词>`
  （按关键词列原文）、`/brain recall <关键词>`（召回打分 + 学习词倍率）、`/brain learn`
  （召回学习命中率/top 词/miss/特征权重）、`/brain mood`、`/brain persona`、
  `/brain character [set <id>]`、`/brain user [set …]`、
  `/brain competence [set <domain> <level>]`、`/brain access [reset]`（access 自动切换观测/回退）、
  `/brain consolidate`（立即整理一次）、`/brain reset confirm`。
- **诊断**：`collect-skip` / `collect-filtered` 日志默认开启（只记原因与长度，不记内容）；
  `debugSection: true` 可让注入文本每次组装时打 `section-text` 日志，并额外写 `recall-explain`
  （每条注入记忆的 id / kind / score / conf / sourceKind / 当前角色 + 能力档位与硬检查，v2.3.4–v2.3.6）；
  `shadow`/`active` 模式另写 `access-shadow`（每项 access/旧分/曝光/ageDays + compare/wouldDrop）。

完整说明见 [docs/DETAIL.md](docs/DETAIL.md)；版本变更见 [CHANGELOG.md](CHANGELOG.md)；
**手机端（Flutter）迁移清单见 [docs/MIGRATION-v2.3.1.md](docs/MIGRATION-v2.3.1.md) /
[docs/MIGRATION-v2.3.2.md](docs/MIGRATION-v2.3.2.md) /
[docs/MIGRATION-v2.3.4.md](docs/MIGRATION-v2.3.4.md) /
[docs/MIGRATION-v2.3.5.md](docs/MIGRATION-v2.3.5.md) /
[docs/MIGRATION-v2.3.6.md](docs/MIGRATION-v2.3.6.md) /
[docs/MIGRATION-v2.3.7.md](docs/MIGRATION-v2.3.7.md) /
[docs/MIGRATION-v2.3.8.md](docs/MIGRATION-v2.3.8.md)**；
**文游（角色扮演/叙事）不属于本包**：边界见
[docs/DESIGN-wenyou-boundary.md](docs/DESIGN-wenyou-boundary.md)，引擎在独立仓库
`https://github.com/2806577488/dsh-story`；
离线自测见 [test/README.md](test/README.md)（含 v2.3.1 回归 `test/fixes.test.mjs`、
v2.3.2 回归 `test/scope.test.mjs`、v2.3.4 回归 `test/confidence.test.mjs`、
v2.3.5 回归 `test/isolation.test.mjs`、v2.3.6 回归 `test/competence.test.mjs`、
v2.3.7 回归 `test/access-shadow.test.mjs` 与 `test/felt.test.mjs`、
v2.3.8 回归 `test/access-auto.test.mjs` 与 `test/felt-regression.test.mjs`）。

```powershell
# 从本地目录安装（Plugin Manager 的 Plugins > Add plugin 也可以）
plugin_manager install_bundle target=Z:\dsh-restore\dsh-plugin\dsh-brain
```
