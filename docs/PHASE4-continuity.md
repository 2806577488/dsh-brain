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
- `test/phase4-1.test.mjs` 覆盖 10 个场景；全量测试 41 个入口通过（v3.8.2）。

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
Decision/Action/Artifact/Structured Knowledge」与「全量入口数」表述已过期，4.2 见 §12）：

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

---

## 13. 实现映射（Phase 4.3：`src/domain-registry.js`）

本节是**当前代码事实**（v3.6.0）。Domain Registry 是独立新文件：不改 `continuity.js` /
`memory.js` / `db.js`，不建表、不写 `db.js` 的 `SCHEMA_VERSION`，纯内存、无全局状态。
§12.6 的「Domain Registry / Domain Extension 属 Phase 4.3」由本节交付。

### 13.1 模块与边界

`createDomainRegistry({ log?, now?, includeMedical? })` 返回冻结的注册表对象。

边界（对应 §1/§4/§9 与 `ARCHITECTURE-unified.md` §6）：

- 领域只增加「业务字段 / 校验 / 附加状态」，**不改核心权限、不改核心状态机、不建表**；
- `domain_key` 不是权限：谁能读哪个角色的事项仍由 Phase 1 Boundary 决定；
- 未知领域受控降级为 `general_event`（`unknown: true`），不阻塞核心记忆；
- `extension_data` 必须先 `validateExtension` 再写入：非法数据返回 `{ ok: false, errors }`，
  **不抛异常、不做隐式修正**（§1「不把领域字段塞进未校验 JSON 后当核心事实」）；
- 注册定义失败整体拒绝，注册表里不出现半成品定义；
- 对外返回值都是深拷贝 + 冻结视图：不暴露内部 `Map`、`Set`、校验闭包与 `RegExp` 对象。

### 13.2 领域定义字段

`register(def)` 接受的定义（全部规范化后再入库）：

| 字段 | 必需 | 说明 |
|---|---|---|
| `domainKey` | 是 | 2–64 位小写字母/数字/下划线、字母开头；`general_task` 等 |
| `version` | 否 | 定义修订号，正整数，缺省取 `schemaVersion` |
| `schemaVersion` | 否 | `extension_data` 结构版本，正整数；缺省取 `version`，再缺省 `1` |
| `supportedRecordTypes` | 否 | 允许的 `record_type` 白名单；空数组 = 不限制 |
| `extensionSchema` | 否 | 轻量字段描述：`{ 字段名: '类型' }` 或 `{ 字段名: { type, required, enum, min, max, minLength, maxLength, pattern, description } }` |
| `validationRules` | 否 | 函数 / `{ check, label }` / 字段规则对象数组（可混用） |
| `optionalLifecycle` | 否 | 附加状态数组，或 `{ states, transitions, description }` |
| `displayMetadata` | 否 | `{ label, description, icon, locale, sensitive, requiresOptIn }` |
| `allowUnknownFields` | 否 | 是否允许未声明字段；仅 `general_event`（fallback）强制为 `true` |

`extensionSchema` 支持 8 种轻量类型：`any`、`string`、`string[]`、`number`、`number[]`、
`boolean`、`object`、`array`。约束：`enum` 只用于 `string`/`number`；`min`/`max` 只用于
`number`；`minLength`/`maxLength` 只用于 `string` 或数组；`pattern` 只用于 `string`。
`required` 的统一语义：`undefined` / `null` / 纯空白字符串都算缺失。

字段规则（`validationRules` 的声明式部分）支持 9 种：`required`、`type`、`min`、`max`、
`minLength`、`maxLength`、`enum`、`pattern`、`notEqual`。未知规则在**注册时**拒绝。

### 13.3 API 与返回值

| API | 说明 |
|---|---|
| `register(def, { replace? })` | 校验 + 规范化后注册；返回 `{ ok, domainKey, definition?, errors }`。同名默认拒绝（`already-registered`），升级必须显式 `{ replace: true }` |
| `registerMedical()` | 幂等注册可选 `medical` 域；返回 `{ ok, domainKey, alreadyRegistered }` |
| `get(domainKey)` | 领域视图（冻结）；未知域返回 `general_event` 视图并带 `known: false` / `unknown: true` / `fallbackDomainKey` |
| `list()` | 全部领域视图（注册顺序），返回冻结新数组；不泄露内部定义对象 |
| `has(domainKey)` | 是否已注册（未知/空/非字符串一律 `false`，不触发降级） |
| `validateExtension(domainKey, schemaVersion, data)` | 校验 `extension_data`；返回 `{ ok, known, unknown, requestedDomainKey, domainKey, schemaVersion, receivedSchemaVersion, errors, warnings }` |
| `getLifecycle(domainKey)` | 返回 `{ core, optional, statuses, transitions, description, known, unknown }` |
| `validateStatus(domainKey, status)` | 返回 `{ ok, isCore, isOptional, errors }`；未知状态 `unknown-status` |
| `canTransition(domainKey, from, to)` | 核心状态之间的迁移一律 `delegated: true`（交回 `continuity.js`）；只有附加状态之间按 domain 声明判断 |
| `supportsRecordType(domainKey, recordType)` | 白名单校验；空 `supportedRecordTypes` 表示不限制 |

`validateExtension` 的错误按 `{ code, field?, message }` 聚合，单次最多 50 条（超出截断为
`errors-truncated`）。主要错误码：`invalid-data`、`schema-version-mismatch`、
`invalid-schema-version`、`required`、`type-mismatch`、`enum-mismatch`、`below-min`、
`above-max`、`min-length`、`max-length`、`pattern-mismatch`、`not-equal`、`unknown-field`、
`rule-failed`、`rule-threw`、`rule-async-unsupported`。

### 13.4 受控降级

- 未知/空/非字符串 `domainKey`：`get` / `validateExtension` / `validateStatus` /
  `canTransition` 一律按 `general_event` 处理，并写 `domain-registry-unknown` 日志；
  `validateExtension` 额外在 `warnings` 里给 `unknown-domain`；
- `schemaVersion` 缺省（`undefined`/`null`）= 使用该领域当前版本；数字字符串（`'1'`）等价于
  数字；不匹配时**只报版本错误**，不再继续校验数据；
- 校验函数的失败全部收敛为错误，不冒泡：抛错 → `rule-threw`；返回 Promise →
  `rule-async-unsupported`（同步契约，显式报错而不是静默通过）；返回值归一化为
  `true`/`undefined` 通过、`false`/字符串/数组/`{ ok, errors }` 转错误；
- 类型不匹配时跳过同字段的其它约束，避免同一问题报多条互相矛盾的错误；
- 注册失败写 `domain-registry-rejected`（只带错误码列表）；校验失败写
  `domain-registry-invalid-extension`（最多 10 个错误码），不记录 extension 正文。

### 13.5 内置领域

| domainKey | recordTypes | 扩展字段（摘要） | 附加状态 |
|---|---|---|---|
| `software_project` | project / milestone / release / incident | `repo_path`(≤500) / `tech_stack` / `milestone` / `risk_level`(low,medium,high) / `mitigation`（high 时必填） | blocked / in_review / released |
| `general_task` | task / checklist / routine | `due_hint` / `effort`(small,medium,large) / `dependencies`（large 时必须有 due_hint） | waiting / delegated |
| `technical_issue` | bug / incident / regression / rca | `severity`(low..critical) / `repro_steps` / `affected_versions` / `root_cause`（critical 时必须提供 repro_steps） | triaged / fixing / verified |
| `personal_goal` | goal / habit / review | `target_date`(YYYY-MM-DD) / `motivation` / `progress`(0–100) / `habits` | on_track / at_risk / achieved |
| `general_event` | 空（不限制） | `when` / `location` / `participants`；`allowUnknownFields: true` | planned / occurred / cancelled |

`general_event` 是 fallback：注册时强制 `allowUnknownFields: true`，覆盖成严格模式会被拒绝
（`fallback-requires-unknown-fields`），否则「未知领域 → general_event」会因未知字段反而失败。

### 13.6 可选医疗域

`medical` **默认不注册**；两种显式开启方式：`registerMedical()`（幂等）或
`createDomainRegistry({ includeMedical: true })`。定义含 `patient_ref`(required) /
`chief_complaint` / `encounter_type`(outpatient,inpatient,emergency) / `diagnosis_codes` /
`medications`，附加状态 `diagnosed / in_treatment / follow_up`，
`displayMetadata.sensitive = true`、`requiresOptIn = true`。

它只是 `extension_data` 的字段白名单与附加状态：**不新建 Patient/Case/Encounter 表**、不改核心
schema、不影响其它领域（§4「医疗扩展作为第三方示例，不作为通用验收前置」）。

### 13.7 领域生命周期

- 核心 5 状态（`candidate/active/paused/completed/archived`）对**所有**领域可用；
- 附加状态只属于声明它的领域：`validateStatus('general_task', 'blocked')` 拒绝，即使
  `software_project` 声明了 `blocked`（领域隔离，互不影响）；
- 未知状态拒绝（`unknown-status`），不影响其它领域；
- 未知领域只接受核心 5 态；fallback 域的附加状态不借给未知域（v3.8.8 / S10：
  `validateStatus('ghost_domain', 'planned')` 返回 `unknown-domain-status`，
  `continuity.updateStatus` 对降级记录按 `rawDomainKey` 校验附加状态）；
- 核心状态之间的迁移**不在本模块裁决**（`canTransition` 返回 `delegated: true`），避免造出
  第二套状态机；只有「附加状态 ↔ 附加状态」按 `transitions` 判断，未声明迁移不凭空禁止
  （`described: false`）；
- `CORE_LIFECYCLE_STATUSES` 与 `continuity.js` 的 `CONTINUITY_STATUSES` 一致，测试 #1 断言两者
  深相等，防止漂移。

### 13.8 测试

`test/phase4-3.test.mjs`（`node test/phase4-3.test.mjs`）覆盖 18 项（1–12 为注册表，13–18 见 §14.6）：

1. 内置 5 域默认注册 + 核心状态与 continuity 白名单一致；
2. 自定义域注册 / 重复注册拒绝 / `replace` 升级版本；
3. 未知域 `get`+`validateExtension` 降级 `general_event` 并标记 `unknown`；
4. `schemaVersion` 不匹配 / 缺省 / 非法版本；
5. 非法 `extension_data` 的聚合错误（类型、枚举、未知字段、长度、自定义规则）；
6. `medical` 默认未注册、`registerMedical` 后可用且幂等、`includeMedical` 直接启用且与默认注册表互不影响；
7. 生命周期隔离（附加状态只属于声明域、核心状态全域可用、未知状态拒绝、核心迁移委托）；
8. `list`/`get` 不泄露内部对象（冻结、改动不回写、无 Map/Set/闭包暴露、JSON 可序列化）；
9. 注册期校验与 fallback 保护（11 类非法定义整体拒绝且不污染注册表）；
10. 校验函数受控降级（抛错/异步/异常返回不冒泡）；
11. `extensionSchema` 边界（min/max、长度、pattern、数组元素类型、enum、required 语义）；
12. 确定性与无副作用（同输入同输出、不改调用方数据、失败校验不改注册表）。

### 13.9 接线状态（v3.8.1）

- **已接线**：`memory.js` 暴露完整的 `domainRegistry*` 服务方法
  （`List` / `Get` / `Validate` / `Register` / `SupportsRecordType` /
  `ValidateStatus` / `GetLifecycle` / `RegisterMedical`）；Composer 按领域加载扩展数据（§14.7）；
- **`extension_data` 已落库**（v3.7.1，见 §14）：表名 `continuity_extension_data`，
  **懒建**（首次调用扩展 API 时才创建），因此旧库的 `continuity*` 表清单不变；
  注册表本身仍不建表（纯内存），存储与校验的分工见 §14.1；
- `createRecord` 的领域标签已与注册表联动（§14.5）：标签有效 = `DOMAIN_KEYS` 白名单
  或注册表已注册；未知域仍降级 `general_event` 并保留 `raw_domain_key`；
  `createRecord` 同时消费 `supportsRecordType` 白名单（显式非法 `recordType` 拒绝，
  默认 `topic` 不在白名单时退到白名单首项）；
- `updateStatus` 接受领域附加状态（`validateStatus` 通过且 `canTransition` 不拒绝时才落地，
  §14.7）；
- 校验契约为**同步**：自定义规则返回 Promise 会被明确报错，不支持异步规则；
- **版本迁移器已提供**（§14.2 `migrateExtensions`）：`schemaVersion` 升级仍拒绝回退，
  存量旧版本数据可由调用方显式迁移到目标版本（迁移后仍须通过领域校验才落库）。

---

## 14. 实现映射（Phase 4.3b：`extension_data` 存储，`src/continuity.js`）

本节是**当前代码事实**（v3.7.1）。4.3 的注册表（§13）只做校验、不落库；本节把
「校验通过的领域扩展」真正存进 `continuity.js`，并把 `createRecord` 的领域标签与注册表联动。
约束：只改 `src/continuity.js`（+ 测试/文档），不改 `memory.js` / `domain-registry.js` /
`db.js`，不写 `db.js` 的 `SCHEMA_VERSION`，不新增全局状态。

### 14.1 表：`continuity_extension_data`（懒建）

| 列 | 说明 |
|---|---|
| `character_id` | 角色边界，所有读写的第一过滤条件 |
| `record_id` | 角色内稳定的事项 id；不复制 `continuity_records` 的标题/摘要 |
| `domain_key` | **调用方原始值**（未知域降级时不改写，可回溯） |
| `schema_version` | 扩展结构版本，正整数 |
| `data_json` | 已通过校验器（或明确标记未校验）的扩展数据 JSON |
| `status` | `valid` / `unvalidated` / `unknown-domain` |
| `unknown` | `1` 表示该域不在注册表中（受控降级标记） |
| `created_at` / `updated_at` | ISO 时间戳；升级就地覆盖，不新增行 |

约束与边界：

- `UNIQUE(character_id, record_id)`：每个事项在角色内只有一份扩展快照（幂等的结构保证）；
  索引 `idx_continuity_extension_domain(character_id, domain_key, updated_at DESC)`；
- **懒建表**：DDL 不在 store 创建时执行，而在首次调用 `upsertExtension` / `getExtension` /
  `listExtensions` 时执行一次（`IF NOT EXISTS`）。原因：4.3b 之前创建的库照常工作，
  且 `continuity*` 表清单不因升级而改变（`phase4-1` 的表结构断言仍成立）；
  建表失败受控降级为「没有扩展能力」（upsert 返回 `storage-unavailable`，读返回 `null` / `[]`，
  写 `continuity-extension-schema-failed` 日志），不影响核心 store；
- 只有领域扩展字段，**不复制核心正文**；`domain_key` 不是权限（§1），读取仍走角色边界。

### 14.2 API

| API | 说明 |
|---|---|
| `upsertExtension(recordId, { domainKey?, schemaVersion?, data?, status?, actor?, sourceTurnId? }, { characterId })` | 写入/更新扩展；返回 `{ ok, changed, extension, validatorMissing, reason?, errors? }` |
| `getExtension(recordId, { characterId })` | 取回；缺失 / 跨角色 / 缺角色 → `null` |
| `listExtensions({ characterId, recordId?, domainKey?, status?, unknown?, limit? })` | 列表（`updated_at DESC`）；过滤「非空即生效」 |
| `migrateExtensions({ characterId, domainKey?, toVersion, migrate, actor?, sourceTurnId? })` | v3.8.1：把旧版本存量扩展升级到目标版本；返回 `{ ok, scanned, migrated, skipped, errors }`，逐行校验通过才落库并写 `extension_migrated` 审计 |

`validateAndStoreExtension` 是 `upsertExtension` 的等价别名（强调「先 `validateExtension` 再落库」），
两者指向同一实现，返回值与副作用完全一致。

扩展视图：`{ characterId, recordId, domainKey, schemaVersion, data, status, unknown, dataBroken, createdAt, updatedAt }`。
`data_json` 解析失败受控降级为 `data: null` + `dataBroken: true`（写日志，不抛错）。
拒绝路径的 `extension`：版本回退 / 写失败时返回既有行（便于调用方对齐），其余为 `null`。

`createContinuityStore({ db, log, now, domainRegistry })`：`domainRegistry` 是**可选**依赖
（鸭子类型，需要 `validateExtension` 与/或 `has`）。缺失时 store 照常工作，只是扩展数据
标记 `unvalidated`、领域标签按 `DOMAIN_KEYS` 白名单判断。

### 14.3 版本语义

| 情形 | 行为 |
|---|---|
| 同版本 + 同数据（键序无关的稳定 JSON 比较，含 `domainKey`/`status`/`unknown`） | 幂等：`changed: false`，不写库、不写审计、不推进 `updated_at` |
| 同版本 + 不同数据 | 就地更新：`changed: true`，`schemaVersion` 不变 |
| 更高 `schemaVersion` | 接受并覆盖（版本合法性由领域校验器裁决；领域需显式升级定义，见 §13.3 `replace`） |
| 更低 `schemaVersion` | 拒绝 `stale-schema-version`（`expected` / `received`），不静默回退、不调用校验器 |
| 非法版本（`0` / 小数 / `'v1'` 等） | 拒绝 `invalid-schema-version` |

回退检查**先于**领域校验执行：低版本即便数据合法也不能覆盖新版本，也不会被
`schema-version-mismatch` 掩盖真实原因。领域校验器仍是最终裁决：注册表未升级到 v2 时，
写 v2 会被 `schema-version-mismatch` 拒绝（store 不绕过校验）。

### 14.4 受控降级与审计

- **未知域**：`domainKey` 保留原值、`unknown: true`、`status: 'unknown-domain'`；数据按
  fallback 域（`general_event`）校验，非法字段仍拒绝；不影响核心记忆；
- **校验器缺失**：接受写入但 `status` 固定 `unvalidated`（调用方显式 `status` 不能伪装成
  `valid`），写 `continuity-extension-validator-missing` 日志，返回 `validatorMissing: true`；
- **非法 data**：`validateExtension` 返回 `ok: false` → 拒绝 `invalid-extension-data` 并原样
  返回 `errors`（不落库、不覆盖既有数据、不改版本）；校验器抛错 → 拒绝 `validator-error`；
- **存储层保底**：`data` 无法序列化（循环引用 / BigInt 等）→ 拒绝 `invalid-data`，
  不依赖校验器；
- **审计**：首次写 `extension_added`、更新/升级写 `extension_updated`，`ref_type='extension'`，
  `ref_id='<domainKey>@v<version>'`，只带引用与 `actor` / `source_turn_id`，**不复制扩展正文**；
  主表 + 时间线 + `continuity_records.updated_at` 在同一事务内；
- **fail-closed**：缺 `characterId`（`missing-character`）、空 `recordId`（`missing-record`）、
  记录不存在或属于别的角色（`not-found`）一律不写库，不做单角色回退，也不写时间线。

### 14.5 `createRecord` 的领域标签联动

- 有效标签 = `DOMAIN_KEYS`（6 个，含 `medical`）**或** 注入注册表的 `has(domainKey) === true`；
- 未知标签仍降级为 `general_event`，`raw_domain_key` 保留原值（4.1 契约不变），
  写 `continuity-domain-unknown` 日志；
- 注册表只影响「标签是否保留」，**不参与权限判断**；`has` 抛错时降级为白名单判断并写
  `continuity-domain-lookup-failed`。

### 14.6 测试

`test/phase4-3.test.mjs`（`node test/phase4-3.test.mjs`）由 12 项扩到 **18 项**，
新增 13–18：

13. 扩展落库：懒建表、upsert 后按角色读取、`listExtensions` 过滤、审计只带引用；
14. 角色边界：跨角色 / 无 record / 缺角色一律 fail-closed 且不落库；
15. 幂等与版本升级：同版本重放不写库、同版本改数据就地更新、更高版本接受、
    低版本 `stale-schema-version` 拒绝回退；
16. 非法扩展数据：validator 拒绝、不落库、不覆盖既有数据、不改版本；
17. 未知域：保留原始 `domain_key`、标记 `unknown`、仍按 fallback 域校验；
18. validator 缺失降级：接受并标记 `unvalidated`；`createRecord` 领域标签随注册表校验。

### 14.7 残余（v3.8.1 已关闭）

- **Composer 加载扩展**：`composeContinuity` 增加 `extension` 字段，渲染层按短摘要输出
  `领域扩展：<domainKey>@v<n> <key=value …>`（不输出正文，预算与其它行一致）；
  无扩展事项不输出该行；
- **`memory.reset`** 的清理列表已包含 `continuity_extension_data`，且核心不再硬编码医疗表名
  （表清单由扩展模块的 `MEDICAL_MEMORY_TABLES` 声明）；
- **schema 迁移器**：`migrateExtensions` / `memory.continuityExtensionMigrate` 已提供
  （见 §14.2）；
- **附加状态落地**：`updateStatus` 经注入注册表的 `validateStatus` + `canTransition` 接受
  领域附加状态（`blocked` / `released` / `triaged` …），核心 5 态仍由本模块状态机裁决；
- **未知域不伪装**：`unknown === true` 时扩展 `status` 强制 `unknown-domain`，显式
  `status:'valid'` 会被拒绝覆盖并写 `continuity-extension-status-coerced` 日志；
- **未知域生命周期**（v3.8.8 / S10）：`updateStatus` 按 `rawDomainKey` 校验附加状态；
  未知领域只接受核心状态，fallback 域的附加状态不再借用（`unknown-domain-status`）；
- **扩展域与记录域**：显式 `domainKey` 与记录领域不同时不再静默——返回值带
  `domainMismatch: true`，审计摘要标 `(domain-mismatch)`（记录是通用容器，允许挂领域切片）；
- **`registry.replace` 不允许 schemaVersion 回退**（`schema-version-regression`）；
- 仍存在的已知限制：`getExtension` 本身会触发懒建表（即使没有数据）；多进程并发首建由
  `IF NOT EXISTS` 兜底，但建表失败只在日志体现。
