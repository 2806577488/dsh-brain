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
