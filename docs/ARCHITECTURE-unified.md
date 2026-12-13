# DSH Brain 统一架构与数据模型规范

**状态：** 架构基线（Phase 1–5 共用）
**来源：** 用户 2026-12-14 的总体审查结论 + Phase 4 重定义
**原则：** 四个阶段共同建设一套记忆与认知系统，不按阶段重复建表。

---

## 1. 阶段职责

| 阶段 | 名称 | 核心交付 |
|---|---|---|
| Phase 1 | Character Ownership & Memory Boundary | 角色独立记忆、统一权限边界 |
| Phase 2 | Entity & Episode Continuity | Entity、Alias、Episode、Reference、Entity Knowledge |
| Phase 3 | Independent Cognition & Controlled Sharing | Observation、Belief、Persona Evolution、Relationship、Shared Knowledge |
| Phase 4 | Domain-Agnostic Continuity Management | Continuity Record、Decision、Action、Artifact、Timeline、Domain Extension |
| Phase 5 | Retrieval & Context Optimization | Retrieval、Ranking、Recall、Context Budget、Performance |

Phase 1 不是“完成即退出”，而是贯穿所有阶段的安全契约。

---

## 2. 概念唯一职责

| 概念 | 唯一职责 | 所属阶段 | 禁止 |
|---|---|---|---|
| Memory | 保存有价值的信息 | Phase 1 | 不作为决策/事项容器 |
| Entity | 持续存在的人或对象 | Phase 2 | 不绑定唯一事项 |
| Alias | 实体的其他称呼 | Phase 2 | 不跨私人角色共享 |
| Episode | 有边界的经历或事件 | Phase 2 | 不重新定义为项目/任务 |
| Observation | 角色观察到的信息 | Phase 3 | Phase 4 不另建通用观察表 |
| Belief | 角色形成的判断和观点 | Phase 3 | Phase 4 不另建 Assumption/Belief 表 |
| Persona | 人格基础与演化状态 | Phase 1/3 | 不被一次反馈永久改写 |
| Relationship | 角色与对象的关系状态 | Phase 3 | 不自动复制给其他角色 |
| Shared Knowledge | 经授权接收的知识 | Phase 3 | 不伪装成接收者亲历 |
| Continuity Record | 需长期追踪的事项 | Phase 4 | 不等同于 Episode/聊天主题 |
| Decision | 事项中作出的决定 | Phase 4 | 不静默覆盖旧决定 |
| Action | 事项中的任务/行动 | Phase 4 | 不代表自动执行能力 |
| Artifact | 事项引用的资料/成果 | Phase 4 | 不复制大型文件内容 |
| Timeline | 事项发展时间视图 | Phase 4 | 不成为第二套事实库 |
| Domain Extension | 领域专业结构 | Phase 4 | 不改核心权限模型 |

新增表/模块前必须回答：属于哪个已有概念、是否已有模块负责、为什么必须新建。

---

## 3. 角色所有权契约（Phase 1 贯穿）

以下数据全部必须带 `character_id`，读取必须经过 Boundary Engine：

`Memory + Observation + Episode Knowledge + Belief + Persona + Mood + Relationship + Continuity Data`

规则：

- 不允许模块级全局变量保存当前角色/当前事项。
- 所有缓存键必须同时包含 `character_id`（不能只用 session_id）。
- 不允许通过全局搜索、摘要、Entity Registry 绕过角色边界。
- 不允许模型提示词成为唯一权限控制。
- 单角色部署才允许无绑定 `self` 回退；多角色 fail-closed。

---

## 4. Phase 2 的范围修正

**保留核心：** 通用 Entity、Alias、Character Entity Knowledge、Episode、Episode Participants、Memory↔Entity/Episode 关联、Reference Resolver、实体合并/歧义/纠错。

**移出核心：** Patient、Case、Encounter、Diagnosis、Medication、检查结果、病例时间线。

处理方式：

- 现有 `cases.js`、patient/case/encounter 相关 API 标记为 **medical domain extension（可选）**，不再作为 Phase 2 验收项。
- 通用核心不得依赖医疗表；删除/重构时先保证通用 Entity/Episode 测试仍通过。
- 医疗扩展只能通过 Domain Extension 加载，不能反向污染核心 schema。

**实体身份分层：**

- 公共实体身份（公开公司/人物/项目）可在允许范围内共享 entity_id。
- 私人实体与别名只在所属角色空间解析；相同 entity_id 不代表共享别名、观察、经历或认知。

---

## 5. Phase 3 的模型与授权修正

- Observation/Belief/Persona/Relationship/Shared Knowledge 是唯一认知模型。
- Phase 4 的 Structured Knowledge **不得**重复定义通用 observation/belief；只能引用 Phase 3 记录。
- 共享授权批准主体：用户、系统管理员或被明确配置的授权策略；**模型只能提出共享请求，不能自行批准**。
- `granted_by` 必须记录真实批准主体；owner 自己创建 active grant 的行为需要改为 pending/审批。
- 撤销共享后：阻断源资源读取、标记 shared 为 revoked，并追踪由该 shared 形成的 Belief（challenged/重新评估），不删除接收者独立经历。
- 认知主体是系统数据与行为连续性，不在验收中主张“意识”。

---

## 6. Phase 4 的边界

Phase 4 只新增“持续事项”能力：

- Continuity Record：事项容器，跨会话稳定 id。
- Record Entities / Record Episodes：事项与 Phase 2 对象关联。
- Structured Knowledge：只存事项级知识类型（fact/requirement/constraint/decision/risk/assumption/result/note），并引用 Phase 3 的 Observation/Belief 时不得复制。
- Decision / Action / Artifact / Record Relations / Timeline。
- Domain Registry + extension_data（版本化、校验、受控降级）。

Phase 4 不新建：全局 Entity、普通 Episode、通用 Observation/Belief、第二套事实库。
Timeline 只是 Episode/事项状态/决策/Action 的索引视图。
不是每次聊天都建 Record；无持续价值的内容仍走普通记忆。

---

## 7. 迁移与兼容顺序

1. 先统一概念与 schema 归属（本文件）。
2. Phase 2 医疗模型降级为可选扩展，核心测试与验收改为通用 Entity/Episode。
3. Phase 3 补授权审批主体与共享来源追踪。
4. Phase 4 建 Continuity Record，只引用 Phase 2/3，不复制。
5. Phase 5 再做检索/预算优化。

任何阶段不得以“新阶段需要”为由复制上一阶段的数据表。
