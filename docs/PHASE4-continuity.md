# DSH Brain Phase 4：通用事项连续性（设计基线）

**英文：** Domain-Agnostic Continuity Management
**前置：** Phase 1 所有权/边界、Phase 2 Entity/Episode、Phase 3 Observation/Belief/Shared
**核心：** 让每个角色在自己的认知空间内持续追踪跨会话的事项；领域专业结构通过可选扩展接入。

---

## 1. 不做什么

- 不建医疗专用核心库；Patient/Case/Encounter 是可选 `medical` 领域扩展。
- 不新建第二套 Entity、Episode、Observation、Belief。
- 不把每次聊天都变成 Record。
- 不把 Timeline 做成第二套事实库。
- 不用最近活动事项推断当前事项。
- 不让 domain_key 参与权限判断。
- 不把领域字段塞进未校验 JSON 后当核心事实。

---

## 2. 对象与职责

| 对象 | 职责 | 与已有模型关系 |
|---|---|---|
| Continuity Record | 持续事项容器、状态、摘要、版本 | 新表 `continuity_records` |
| Record Entities | 事项↔Entity | 引用 Phase 2 `entities` |
| Record Episodes | 事项↔Episode | 引用 Phase 2 `episodes` |
| Structured Knowledge | 事项级知识/需求/风险/假设/结果 | 新表；Observation/Belief 只引用 Phase 3，不复制 |
| Decision | 事项决策及替代链 | 新表 `continuity_decisions` |
| Action | 任务/行动状态 | 新表 `continuity_actions` |
| Artifact | 资料/成果引用 | 新表 `continuity_artifacts` |
| Record Relation | 事项间关系 | 新表 `continuity_relations` |
| Timeline Event | 事项发展索引 | 新表；引用资源 id，不复制正文 |
| Domain Extension | 领域 schema/校验/状态 | `domain_key` + versioned extension_data |

所有表必须含 `character_id`，查询必须带角色边界。

---

## 3. Continuity Record 最小字段

`record_id, character_id, domain_key, record_type, title, description, summary,
status(candidate/active/paused/completed/archived), priority, started_at, due_at,
completed_at, version, source_session_id, source_turn_id, created_at, updated_at`

约束：

- `record_id` 稳定，不因新会话重建。
- 写入必须显式 character_id（从可信 boundary/session 解析）。
- 摘要为派生数据，可重建；不能作为唯一事实源。

---

## 4. 领域扩展

- `domain_key`：software_project、general_task、technical_issue、personal_goal、general_event、medical（可选）。
- 扩展数据：`domain_key, schema_version, extension_data, validation_status, updated_at`。
- 领域只增加业务字段/校验/生命周期，不修改核心权限。
- 未知 domain/schema 失败必须受控降级，不影响基础记忆。
- 医疗扩展作为第三方示例，不作为通用验收前置。

---

## 5. 识别与生命周期

Record Resolver 输出：`matched / new_record / candidate / ambiguous / multi_related / unrelated / unresolved`。
证据不足时保留候选或普通记忆，不允许默认绑定最近事项。

生命周期：`candidate → active → paused → completed → archived`，可重新开启并保留时间线。
所有状态变化写历史（old/new/reason/actor/source/at）。

---

## 6. 知识、决策与冲突

- 知识类型：fact/observation/requirement/constraint/decision/risk/assumption/result/note。
- 决策独立表，支持 `supersedes_decision_id`，旧决策不删除。
- 冲突时保留旧记录、加证据、标记 disputed/修订，不静默覆盖。
- 假设不得自动升级为事实；模型推断必须保留来源。
- 摘要重建失败不影响原始知识/时间线。

---

## 7. 上下文集成

Composer 按需加载：角色身份 → 相关认知 → 匹配 Record → 摘要 → 最近 Episode → 关键 Knowledge → 未完成 Decision/Action → Artifact → 事项关系 → 已授权 Shared。
多事项消息分别加载、保留边界；预算不足优先当前相关事项。

---

## 8. 与 Phase 1–3 的接口

- Phase 1：所有表带 character_id，读取走 Boundary；domain_key 不是权限。
- Phase 2：复用 Entity/Episode/Reference，不重建；私人实体别名不跨角色。
- Phase 3：引用 Observation/Belief；共享事项仍需 Access Grant；撤销后追踪相关 Belief。
- 共享项目摘要 ≠ 可读项目全部记忆/其他事项。

---

## 9. 验收（多领域）

至少用 software_project + general_task（可加 travel/personal_goal）验证：

- 同一事项跨会话连续、历史完整、决策可追溯。
- 多事项并行不串线；同一实体参与多个事项。
- 候选/歧义/无法判断时不制造错误连续性。
- 新决策不删旧决策；假设不升级事实；摘要不改原始事实。
- 未知领域/错误 extension 不破坏核心。
- A 的 Record/Decision/Action 不被 B 默认读取；共享走授权。

医疗病例只作为可选领域示例，不作为 Phase 4 完成前提。

---

## 10. 当前实现状态（v3.5.0）

- `src/continuity.js` 已实现 5 张基础表与 Record/关联/时间线 API。
- 已通过 `memory` service 暴露：`continuityCreate/Get/List/UpdateStatus/LinkEntity/LinkEpisode/Timeline`。
- 尚未实现：Decision/Action/Artifact/Structured Knowledge/Domain Registry/Record Resolver（Phase 4.2–4.4）。
- `test/phase4-1.test.mjs` 覆盖 10 个场景；全量测试 32 个入口通过。

---

## 10. 实现映射（Phase 4.1：`src/continuity.js`）

本节是**当前代码事实**，不是设计愿望；未列出的对象（Decision / Action / Artifact /
Structured Knowledge / Domain Extension）尚未实现，留给 Phase 4.2+。

### 10.1 模块与建表

`createContinuityStore({ db, log, now })`：`db` 是 `node:sqlite` 的 `DatabaseSync`
（与 `episodes.js` / `cognition.js` 同签名）。五张表在 store 创建时
`CREATE TABLE IF NOT EXISTS`（幂等，不写 `db.js` 的 `SCHEMA_VERSION`，避免与核心 schema 版本耦合）：

| 表 | 关键列 | 唯一约束 |
|---|---|---|
| `continuity_records` | `record_id, character_id, domain_key, record_type, title, description, summary, status, priority, started_at, due_at, completed_at, version, source_session_id, source_turn_id, created_at, updated_at` | `UNIQUE(character_id, record_id)`；部分唯一索引 `(character_id, source_turn_id) WHERE source_turn_id IS NOT NULL` |
| `continuity_record_entities` | `character_id, record_id, entity_id, relation_role, confidence, source, created_at` | `PRIMARY KEY(character_id, record_id, entity_id)` |
| `continuity_record_episodes` | `character_id, record_id, episode_id, link_type, created_at` | `PRIMARY KEY(character_id, record_id, episode_id)` |
| `continuity_relations` | `relation_id, character_id, from_record_id, to_record_id, relation_type, confidence, note, created_at` | `UNIQUE(character_id, from_record_id, to_record_id, relation_type)` |
| `continuity_timeline` | `event_id, character_id, record_id, event_type, summary, ref_type, ref_id, actor, source_turn_id, at` | 部分唯一索引 `(character_id, record_id, event_type, source_turn_id) WHERE source_turn_id IS NOT NULL` |

边界遵守（对应 §1/§8 与 `ARCHITECTURE-unified.md` §6）：

- 关联表**只存 id + 元数据**，不复制 `entities` / `episodes` / `observations` / `beliefs` 的正文；
- 每张表都有 `character_id`，所有读写都以它为第一过滤条件；
- `record_id` 在**角色内**唯一的稳定标识（不是全局唯一：同名 id 在 A/B 空间可各自存在）；
- 缺 `characterId` 的调用一律 fail-closed（返回 `null` / `[]`），不做单角色回退。

### 10.2 API 与返回值

| API | 说明 |
|---|---|
| `createRecord({ characterId, recordId?, domainKey, recordType, title, description, summary, status, priority, startedAt, dueAt, sourceSessionId, sourceTurnId })` | 建事项；按来源轮次幂等；缺角色或空标题返回 `null` |
| `getRecord(recordId, { characterId })` | 取回；跨角色 / 缺角色返回 `null` |
| `listRecords({ characterId, status?, domainKey?, recordType?, limit? })` | 按 `updated_at DESC` 列表 |
| `updateStatus(recordId, nextStatus, { characterId, reason?, actor?, sourceTurnId? })` | 状态迁移；返回 `{ ok, record?, reason?, changed? }` |
| `linkEntity(recordId, entityId, { characterId, role?, confidence?, source? })` | 只允许同角色实体；幂等，返回是否真的新增 |
| `linkEpisode(recordId, episodeId, { characterId, linkType? })` | 只允许同角色 Episode；幂等 |
| `addRelation(fromRecordId, toRecordId, { characterId, relationType?, confidence?, note? })` | 同角色两条记录；禁止自关联；同类型幂等返回既有关系 |
| `listTimeline(recordId, { characterId, limit? })` | 按 `at ASC, rowid ASC`（同一时刻保留写入顺序） |
| `addTimelineEvent(recordId, { characterId, eventType?, summary?, refType?, refId?, actor?, sourceTurnId?, at? })` | 自定义事件；同轮次同类型幂等 |
| `listEntities` / `listEpisodes` / `listRelations` | 只读辅助（验证关联用） |

### 10.3 状态机

```
candidate ──→ active ──→ paused ──→ active (恢复)
                │           │
                ├──→ completed ──→ archived
                │        │             │
                │        └──→ active   └──→ active   (re-open)
                └──→ archived ──→ active
```

- 同状态调用是 no-op（`changed: false`，不写历史、不涨 `version`）；
- 不允许的迁移返回 `{ ok: false, reason: 'invalid-transition', from, to }`；
- 真实迁移 `version + 1`；`completed` 写 `completed_at`，re-open 清空（历史留在 timeline）；
- 每次真实迁移写一条 `status_changed` 时间线事件（`ref_type='status'`、`ref_id=新状态`）。

### 10.4 幂等与派生字段

- **Record**：同一 `(character_id, source_turn_id)` 重放返回既有记录，**不覆盖**
  `title / description / summary`；显式 `recordId` 已存在同样返回既有 —— 保证 `record_id` 稳定，
  摘要作为派生数据可重建，但重建永远不改写原始记录。
- **关联**：`INSERT OR IGNORE`，重复关联返回 `false`（不重复写时间线）。
- **关系**：同类型重复调用返回既有关系；不同类型是另一条（旧关系不删除、不覆盖）。
- **时间线**：同角色 + 记录 + 事件类型 + 来源轮次只记一次，重放不刷出重复事件。

### 10.5 受控降级

- 未知 `domain_key` → `general_event`，并写 `continuity-domain-unknown` 日志，不抛错；
- 非法初始 `status` → `candidate`；非法下一状态 → `invalid-status`；
- `entities` / `episodes` 表缺失或查询失败时，关联操作降级为「拒绝」，不破坏核心写入；
- `now` 可注入（测试用固定时钟），所有时间戳都是 ISO 字符串。

### 10.6 测试

`test/phase4-1.test.mjs`（`node test/phase4-1.test.mjs`）覆盖 10 项：创建/取回与
角色 fail-closed、状态机与 re-open、实体关联、Episode 关联、多事项并行不串线、
角色隔离（同名 record_id 各归其主）、sourceTurnId 幂等与摘要不覆盖、timeline 顺序、
事项关系幂等/禁自关联、未知领域受控降级与表结构（五表均带 `character_id`、关联表无正文列）。

### 10.7 尚未接线

- 本阶段只交付 store 与测试；`memory.js` 尚未暴露 `continuity*` 服务方法，也未接
  Composer/Resolver 的上下文注入（需要单独评审，避免与 Phase 3 边界逻辑纠缠）。
- Decision / Action / Artifact / Structured Knowledge / Domain Registry 的表与 API 尚未实现。

### 10.8 v3.5.2 契约修订（Phase 4.1 回归修复）

以下修订已落在代码与测试里，**与上文 10.1–10.7 冲突时以本节为准**（§10 的「尚未实现
Decision/Action/Artifact/Structured Knowledge」与「全量 32 个入口」表述已过期，4.2 见 §12）：

| 项 | 修订前 | 修订后 | 回归用例 |
|---|---|---|---|
| `completed_at` | 任何非 `completed` 目标都写 `NULL`，归档即丢完成时间 | `archived` 保留 `completed_at`；只有 re-open 回 `active` 才清空 | `phase4-1` #2 |
| 状态/关联事件审计 | `linkEntity` / `linkEpisode` / `addRelation` 固定 `actor='system'`、不带来源轮次 | 三者都接受 `actor` / `sourceTurnId` 方法参数并落到 timeline | `phase4-1` #11 |
| 摘要重建 | 无更新入口，§3「摘要可重建」无法执行 | 新增 `updateSummary(recordId, summary, { characterId, expectedVersion?, reason?, actor?, sourceTurnId? })`：只改派生字段、`version + 1`、`version-conflict` 乐观并发、每次更新写 `summary_updated` 事件 | `phase4-1` #12 |
| 未知 domain | 原始值被不可逆丢弃 | `domain_key` 仍降级为 `general_event`，同时保留 `raw_domain_key`（旧库在 store 创建时 `ALTER TABLE` 补列） | `phase4-1` #10 |
| Relation 查询 | `listRelations` 只返回原始行 | 增加 `direction: 'outgoing' / 'incoming'` 与 `relationType` 过滤；`from`/`to` 两侧都写索引事件（`relation_added` / `relation_received`） | `phase4-1` #13 |
| `recordType` | 仅入库 | `create` 透传入库、返回与 `listRecords` 过滤均可见（与 `domainKey` 同等待遇） | `phase4-1` #14 |
| timeline 幂等键 | `(character_id, record_id, event_type, source_turn_id)` | 增加 `ref_id`：一轮可记多条知识/决策/行动，重放同一事件仍只记一次 | `phase4-1` #11、`phase4-2` #12 |
| 表数量 | 5 张 | 9 张（4.2 新增 4 张，见 §12.1）；存储层 `tables` 断言随之更新 | `phase4-1` #10 |
| 缺 Phase 2 表 | store 创建时 `db.prepare('... FROM entities')` 直接抛错，整库不可用 | 可选表缺失降级为「无关联能力」（关联返回 `false` + `continuity-prepare-skipped` 日志），store 仍可用 | 手工迁移验证（见下） |

`test/phase4-1.test.mjs` 由 10 项扩到 **14 项**（新增审计、摘要重建、关系方向、recordType）。

旧库升级路径已手工验证：`continuity_records` 补 `raw_domain_key`、旧 timeline 索引替换为
`idx_continuity_timeline_turn_ref`、4.2 表懒建、缺 Phase 2 表时降级、旧数据可读。

> 已知但属 `memory.js` 范围（本轮未改，需另一处修复）：`continuityList` 未转发
> `recordType`（P4-09）、`continuityUpdateStatus` 未转发 `actor/sourceTurnId` 且 `source`
> 是死参数（P4-05）、`continuityLinkEntity` / `continuityLinkEpisode` 的 `...options` 可
> 覆盖 `characterId`（P4-01）、`reset` 的清理列表尚未包含 4.2 四张新表（P4-02 扩展）。
> store 层已支持正确参数，接线修复只需改 `memory.js`。

---

## 11. 实现映射（Phase 4.4：`src/continuity-resolver.js`）

本节是**当前代码事实**。Resolver 是独立新文件：不改 `continuity.js`、不写库、无全局状态，
也不接 Composer（接线留给后续评审）。

### 11.1 模块与依赖

`createContinuityResolver({ continuity, thresholds?, includeInactive? })`：

- `continuity` 可以是 `createContinuityStore()` 的返回值，也可以是提供同名只读方法的兼容对象
  （鸭子类型）：`listRecords` / `getRecord` / `listEntities` / `listEpisodes`；
- 只调用只读方法；缺失或抛错的方法受控降级为「没有该证据」，不阻塞其它证据；
- 返回 `{ resolve }`，`resolve` 无内部可变状态：同一输入永远得到同一输出；
- 导出 `RESOLVER_STATUSES`（7 个输出状态）、`RESOLVER_THRESHOLDS`、`RESOLVER_EVIDENCE_WEIGHTS`。

### 11.2 `resolve` 契约

输入：

| 字段 | 说明 |
|---|---|
| `characterId` | 必需；缺失/空白 → `unresolved` + `missing-character`（fail-closed） |
| `text` | 消息原文；用于标题命中与关键词证据 |
| `entityIds` / `episodeIds` | 已识别的 Phase 2 对象 id；只比较 id，不读别名/正文 |
| `explicitRecordId` | 调用方已确定的事项 id；最高置信 |
| `limit` | matches 条数上限（默认 5，最大 50） |

输出：`{ status, matches: [{ recordId, confidence, reasons }], reason }`。
`matches` 按置信度降序，**同分按 `record_id` 字典序**——从不参考 `updated_at` / 最近活动。

### 11.3 证据与置信度

证据权重（`RESOLVER_EVIDENCE_WEIGHTS`），概率式合并 `1 - Π(1 - w)`（单调、有界）：

| 证据 | 权重 | 理由 key | 说明 |
|---|---|---|---|
| 显式 record_id | 1.0 | `explicit-record-id` | 直接 matched，不再计算其它证据 |
| 标题完全一致（去标点归一后比较） | 0.88 | `title-exact` | |
| 消息包含标题（标题 ≥ 4 字） | 0.78 | `title-contains` | |
| 标题包含消息（消息 ≥ 6 字） | 0.50 | `title-partial` | 弱候选 |
| 单个实体关联 | 0.55 | `entity:<id>` | 中置信 |
| 单个 Episode 关联 | 0.50 | `episode:<id>` | 中置信 |
| 关键词/标题相似 | ≤ 0.60 | `keyword-overlap:<n>` | 中文 2-gram + 英文词、去停用词；标题分词 < 2 不参与；单 token 需覆盖率 ≥ 60% |

阈值：`match = 0.72`、`candidate = 0.3`、`nearTie = 0.12`。

### 11.4 状态判定

| 条件 | status | reason |
|---|---|---|
| 显式 record_id 命中（任意状态，含 completed/archived） | matched | explicit-record-id |
| 显式 record_id 在当前角色下不存在 | new_record | explicit-record-id-missing |
| 强证据（≥ 0.72）记录 ≥ 2，且证据来源共享（同一实体/Episode/同一标题/同一批关键词） | ambiguous | shared-evidence |
| 强证据记录 ≥ 2，且证据来源互不相交 | multi_related | independent-evidence |
| 唯一强证据，但次候选 ≥ candidate 且差值 < nearTie | ambiguous | shared-evidence / near-tie |
| 唯一强证据 | matched | strong-evidence |
| 仅中置信候选 | candidate | weak-evidence |
| 中置信候选接近（差值 < nearTie） | ambiguous | near-tie |
| 有事项信号（事项词 / entityIds / episodeIds）但无候选 | new_record | no-existing-record / no-matching-record |
| 无事项信号且无候选 | unrelated | no-existing-record / no-matching-record |
| 无任何输入（无文本、无 id） | unresolved | no-signal |
| 缺 characterId | unresolved | missing-character |
| store 不可用（无 listRecords/getRecord） | unresolved | resolver-unavailable |

不变量：

- 没有任何证据时 `matches` 必为空，绝不返回最近记录或低分记录顶替；
- 单一实体/Episode 只到 candidate，不会单凭一个共享实体改写事项边界；
- 同一实体同时指向两个记录 → ambiguous（证据共享），不能算 multi_related；
- `multi_related` 是「一条消息并行涉及多个事项」，各事项保留自己的边界，不合并成一条。

### 11.5 生命周期与角色边界

- 自动识别只看未结束事项（`candidate/active/paused`）；`completed/archived` 只能被显式
  `explicitRecordId` 命中（re-open 走显式路径），避免新消息被接进已结束事项；
- `includeInactive: true` 可打开全状态识别（供管理/审计场景）；
- 所有读取都带 `characterId`，并本地再校验记录的 `characterId` 归属（兼容不守边界的假 store）；
- `record_id` 在角色内唯一：A 的 id 在 B 空间「不存在」，不会被跨角色读取；
- 只读：`resolve` 前后 `continuity_records` / `continuity_timeline` 等表行数不变。

### 11.6 测试

`test/phase4-resolver.test.mjs`（`node test/phase4-resolver.test.mjs`）覆盖 12 项：
状态枚举与工厂、显式 record_id（含不存在 / 跨角色）、显式标题（exact / contains）、实体关联
（单实体 candidate、双实体 matched）、Episode 关联、无证据三态（空输入 unresolved / 闲聊
unrelated / 新事项 new_record，均不绑定最近记录）、双候选歧义与 limit、多事项 multi_related、
角色隔离与缺角色、生命周期过滤、确定性与只读（行数不变）、鸭子类型兼容 store。

---

## 12. 实现映射（Phase 4.2：Structured Knowledge / Decision / Action / Artifact）

本节是**当前代码事实**（`src/continuity.js`，v3.5.2）。4.2 只扩 store 与表：不改 Phase 2/3
表、不写 `db.js` 的 `SCHEMA_VERSION`；新表仍由 store 创建时 `CREATE TABLE IF NOT EXISTS`
建（懒建表的已知限制见 §10.7 / P4-17）。

### 12.1 新增表

| 表 | 关键列 | 唯一 / 幂等约束 |
|---|---|---|
| `continuity_knowledge` | `knowledge_id, character_id, record_id, knowledge_type, content, status, confidence, source, ref_type, ref_id, content_hash, source_turn_id, created_at, updated_at` | 部分唯一索引 `(character_id, record_id, knowledge_type, content_hash, source_turn_id) WHERE source_turn_id IS NOT NULL`；普通索引 `(character_id, record_id, knowledge_type, created_at)` |
| `continuity_decisions` | `decision_id, character_id, record_id, title, rationale, status, confidence, source, supersedes_decision_id, source_turn_id, decided_at, created_at, updated_at` | 部分唯一索引 `(character_id, record_id, source_turn_id, title) WHERE source_turn_id IS NOT NULL` |
| `continuity_actions` | `action_id, character_id, record_id, title, detail, status, priority, owner, due_at, completed_at, source, source_turn_id, created_at, updated_at` | 部分唯一索引 `(character_id, record_id, source_turn_id, title) WHERE source_turn_id IS NOT NULL` |
| `continuity_artifacts` | `artifact_id, character_id, record_id, artifact_type, title, ref_type, ref_id, description, source, source_turn_id, created_at` | 唯一索引 `(character_id, record_id, artifact_type, ref_id)` |

边界：

- 四张表全部带 `character_id` 与 `source_turn_id`；所有读写以角色为第一过滤条件，
  缺角色一律 fail-closed（`null` / `[]`），不做单角色回退；
- `continuity_artifacts` 只存引用（`ref_type` + `ref_id`：path / url / 实体 id）与 ≤500 字说明，
  **没有 content/body 列**，不复制文件内容；
- `continuity_knowledge` 正文 ≤2000 字；`ref_type/ref_id` 只引用 Phase 3 的 observation/belief id，
  不复制其正文；`content_hash`（sha1 前 16 位）只用于去重，不是正文副本；
- 决策的 `supersedes_decision_id` 指向同事项的旧决策，旧行永不删除（§6）。

### 12.2 API

| API | 说明 |
|---|---|
| `addKnowledge({ characterId, recordId, knowledgeType?, content, status?, confidence?, source?, refType?, refId?, sourceTurnId?, actor? })` | 追加知识；同轮同类型同内容幂等；空正文 / 缺记录 / 跨角色返回 `null` |
| `listKnowledge(recordId, { characterId, knowledgeType?, status?, limit? })` | 按写入顺序；过滤条件「非空即生效」 |
| `getKnowledge(knowledgeId, { characterId })` | 取回 |
| `createDecision({ characterId, recordId, title, rationale?, status?, confidence?, source?, supersedesDecisionId?, sourceTurnId?, actor? })` | 建决策；同轮同标题幂等；替代目标必须存在且属于同一事项，否则 `null` |
| `getDecision(decisionId, { characterId })` / `listDecisions(recordId, { characterId, status?, limit? })` | 取回 / 列表 |
| `updateDecisionStatus(decisionId, nextStatus, { characterId, reason?, actor?, sourceTurnId? })` | 返回 `{ ok, decision?, reason?, changed? }` |
| `createAction({ characterId, recordId, title, detail?, status?, priority?, owner?, dueAt?, source?, sourceTurnId?, actor? })` | 建行动；同轮同标题幂等 |
| `getAction(actionId, { characterId })` / `listActions(recordId, { characterId, status?, limit? })` | 取回 / 列表 |
| `updateActionStatus(actionId, nextStatus, { characterId, reason?, actor?, sourceTurnId? })` | 返回 `{ ok, action?, reason?, changed? }` |
| `addArtifact({ characterId, recordId, artifactType?, title?, refType?, refId, description?, source?, sourceTurnId?, actor? })` | 只存引用；同类型同引用幂等；`title` 缺省取引用末段 |
| `getArtifact(artifactId, { characterId })` / `listArtifacts(recordId, { characterId, artifactType?, limit? })` | 取回 / 列表 |

### 12.3 状态机

**决策**（旧决策不删除，`superseded` 为终态）：

```
proposed ──→ accepted / rejected / deferred / revised
    │                 │
    └─────────────────┴──→ superseded（被新决策替代 / 显式作废，不复活）
```

- 允许：`proposed → {accepted, rejected, deferred, revised, superseded}`；
  `accepted / rejected → {revised, superseded}`；`deferred → {accepted, rejected, revised, superseded}`；
  `revised → {accepted, rejected, superseded}`；`superseded → ∅`；
- 同状态 no-op；`decided_at` 在离开 `proposed` 时写入，回 `proposed` 清空；
- 每次真实变更写 `decision_status_changed`，`ref_id = <decision_id>#<新状态>`
  （同轮多次变更各有审计，不被幂等键吞掉）。

**Action**：

```
pending ⇄ in_progress ⇄ blocked
   │            │
   ├──→ completed ──→ pending / in_progress（re-open）
   ├──→ cancelled ──→ pending
   └──→ deferred ──→ pending / in_progress / cancelled
```

- `completed` 写 `completed_at`；re-open（→ `pending` / `in_progress`）清空；其它目标保留；
- 同状态 no-op；每次真实变更写 `action_status_changed`，`ref_id = <action_id>#<新状态>`。

### 12.4 幂等、审计与事务

- **幂等**：知识 `(记录, 类型, 内容指纹, 轮次)`；决策 / 行动 `(记录, 轮次, 标题)`；
  产物 `(记录, 类型, 引用)`。重放返回既有行且**不覆盖**原字段（内容 / 标题 / 置信度均不改写）；
  同一轮多个不同知识 / 决策 / 行动可以并存（不重演 P4-03「一轮多事项被吞」）。
- **审计**：每次真实写入追加一条 timeline 事件（`knowledge_added` / `decision_created` /
  `decision_superseded` / `decision_status_changed` / `action_created` / `action_status_changed` /
  `artifact_added`），只带引用 id、`actor`、`source_turn_id`，不复制正文；
  被拒绝的调用（非法迁移 / 跨角色 / 缺记录）不写事件。
- **事务**：主表 + 时间线 + `updated_at` 在同一 `BEGIN IMMEDIATE` 内；外层已有事务时加入外层，
  失败向上抛由外层回滚，不留「主表已写、审计缺失」的半成品。
- **受控降级**：未知 `knowledgeType` → `note`、未知知识 `status` → `active`、
  未知决策 `status` → `proposed`、未知行动 `status` → `pending`、未知 `artifactType` → `other`，
  均写日志、不抛错；过滤条件「非空即生效」，不静默忽略未知过滤值。

### 12.5 测试

`test/phase4-2.test.mjs`（`node test/phase4-2.test.mjs`）覆盖 13 项：知识 9 类型与过滤、
知识幂等（同轮同类同内容只记一次 / 同类不同内容并存 / 不覆盖）、知识角色隔离、
假设不升级事实与 disputed / Phase 3 引用、决策创建与幂等、决策状态机（含终态）、
决策替代链（旧决策保留）、Action 状态机与 `completed_at` 语义、Action 幂等与隔离、
Artifact 只引用不复制内容、未知枚举降级、审计事件与拒绝不留痕、表结构与幂等索引。

`test/phase4-1.test.mjs` 同步扩到 14 项（见 §10.8）。

### 12.6 尚未接线

- `memory.js` 还未暴露 `continuity*Knowledge/Decision/Action/Artifact` 服务方法；
  Composer 也未加载这些对象（§7 的上下文顺序留给后续接线评审）；
- Domain Registry / Domain Extension 属 Phase 4.3；Record Resolver 见 §11；
- `memory.reset` 的清理列表尚未包含 4.2 的四张表（属 `memory.js` 范围，见 §10.8 注）。
