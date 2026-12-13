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
