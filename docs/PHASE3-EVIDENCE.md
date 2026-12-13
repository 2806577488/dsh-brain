# Phase 3 交付证据

**当前阶段：** Phase 3 完成（3.1 认知 / 3.2 人格关系 / 3.3 授权共享 / 3.4 知识交流）+ 安全修复
**代码版本：** v3.3.2（schema 14 增量）
**设计：** [DESIGN-phase3-cognition.md](DESIGN-phase3-cognition.md) / [DESIGN-phase3-evolution.md](DESIGN-phase3-evolution.md) / [DESIGN-phase3-sharing.md](DESIGN-phase3-sharing.md) / [DESIGN-phase3-exchange.md](DESIGN-phase3-exchange.md)
**迁移：** [MIGRATION-phase3-1.md](MIGRATION-phase3-1.md) / [MIGRATION-phase3-2.md](MIGRATION-phase3-2.md) / [MIGRATION-phase3-3.md](MIGRATION-phase3-3.md) / [MIGRATION-phase3-4.md](MIGRATION-phase3-4.md)
**安全修复：** [SECURITY-phase3-hardening.md](SECURITY-phase3-hardening.md)

---

## 1. Phase 3.1 交付

| 要求 | 实现 |
|---|---|
| Cognitive Profile | `cognitive_profiles`：每角色一份，版本递增 + 摘要 |
| Observation Engine | `observations`：内容/类型/来源/实体/Episode/时间/置信度 |
| Belief Engine | `beliefs`：对象/命题/置信度/状态/证据；同对象可多观点 |
| 观点与事实区分 | `source_type=user_said / model_inference / shared_knowledge / system` |
| 认知更新历史 | `belief_changes` + `cognitive_profile_events` |
| 认知上下文 | `buildCognitiveContext()` 返回带 `SELF_OBSERVATION / SELF_BELIEF` 标签的结构 |
| 角色隔离 | 全部 memory API 经 Boundary；未绑定/跨角色拒绝 |

**未做（按计划留到后续）：** 跨角色共享（3.3）、知识交流（3.4）。

---

## 1.5 Phase 3.2 交付（v3.1.0）

| 要求 | 实现 |
|---|---|
| Persona Baseline | 复用 `persona_baseline`，新增 `persona_baseline_meta`（身份/核心价值） |
| Persona Changes | `persona_changes`：提议 → 批准 → 应用/拒绝，带证据与置信度 |
| 稳定/可演化边界 | 自动流程永不覆盖 baseline；变化只写 `persona_traits` |
| Relationships | `relationships` + `relationship_history`：按角色独立，状态合并 |
| 情绪边界 | `mood_*` 只影响情绪，不自动写人格；单次冲突不永久化 |
| 边界 | 全部经 Boundary；A/B 人格与关系互不复制 |

测试：`test/phase3-2.test.mjs` 11 项；输出 [evidence/phase3-2.txt](evidence/phase3-2.txt)。

---

## 1.6 Phase 3.3 交付（v3.2.0）

| 要求 | 实现 |
|---|---|
| Memory Access Grants | `memory_access_grants`：owner/recipient/资源/范围/权限/状态/过期 |
| 授权范围 | single_resource / episode_summary / entity_facts / selected_observations / curated_summary；禁止 all_* |
| 生命周期 | pending → active → revoked / expired；未生效不能交付 |
| 撤销 | owner 撤销后立即拒绝；关联 shared_knowledge 级联 revoked |
| Shared Knowledge | `shared_knowledge`：内容快照 + 来源角色/资源/grant/时间/置信度 |
| 未来记忆 | 旧 grant 只覆盖创建时资源，不自动纳入新增 |
| 边界 | 全部经 Boundary；B 不能伪造 recipient 或撤销 A 的授权 |

测试：`test/phase3-3.test.mjs` 13 项；输出 [evidence/phase3-3.txt](evidence/phase3-3.txt)。

---

## 1.7 Phase 3.4 交付（v3.3.0）

| 要求 | 实现 |
|---|---|
| Knowledge Exchange | 接收角色评估共享知识（accepted/questioned/rejected），形成独立 belief |
| 来源标记 | `beliefs.source_type='shared_knowledge'` + `shared_knowledge_id` |
| 不冒充亲历 | 共享内容不写入 observations（亲历）/episodes，不写 persona_baseline |
| 重新评估 | 授权撤销/共享撤销/过期 → 相关 belief 进入 challenged，保留历史 |
| Context Composer | `composeCognitiveContext()` 返回带来源标签的完整结构；shared 二次校验 grant |
| 边界 | 全部经 Boundary；接收者不能伪造，未绑定拒绝 |

测试：`test/phase3-4.test.mjs` 10 项；输出 [evidence/phase3-4.txt](evidence/phase3-4.txt)。

---

## 1.8 安全修复（v3.3.1，H1/H2）

来自独立审查 `_review/phase3-review.md`：

| 问题 | 修复 | 验证 |
|---|---|---|
| H1 Boundary 可伪造 | `createAccessContext` 生成的对象登记到模块内 `WeakSet`，`isTrustedBoundary` 校验；`entityCharacterOf` 删除显式 `characterId` 回退 | `phase3-5` #1–#4 |
| H2 撤销后仍可读 shared | `sharedKnowledgeGet` 校验 `status==='active'` + grant；Composer 过滤非 active | `phase3-5` #5–#8 |

说明：[SECURITY-phase3-hardening.md](SECURITY-phase3-hardening.md)。
测试：`test/phase3-5.test.mjs` 9 项；输出 [evidence/phase3-5.txt](evidence/phase3-5.txt)。

---

## 1.9 审查剩余项修复（v3.3.2，M1–M7 / 部分 L）

| 问题 | 修复 |
|---|---|
| M1 重复撤销重复 challenge | 幂等跳过已 challenged 观点；只在 revoked 状态变化时触发 |
| M2 Composer 懒过期 / expired 列表 | 动态状态过滤；Composer 跳过非 active |
| M3 主状态与历史不同事务 | memory 层 `runTransaction` 包裹 belief/relationship 写路径 |
| M4 证据被覆盖 | `applyBeliefChange` 合并去重旧证据 |
| M5 共享来源伪造 | belief 校验 shared 归属/active/grant；observation 移除 shared 来源 |
| M6 非法 expiresAt / 过期 pending | 创建校验时间；激活时过期拒绝并标 expired |
| M7 reset 漏 assessments | reset 补删评估表 |
| L1/L3/L4/L6/L7 | 评估部分更新、撤销后交付、初始 status、观察引用、superseded 状态 |

测试：`test/phase3-6.test.mjs` 14 项；输出 [evidence/phase3-6.txt](evidence/phase3-6.txt)。

---

## 2. 测试

### 全量（29 个入口，串行）

```text
PASS test\access-auto.test.mjs
...
PASS test\phase2-4.test.mjs
PASS test\phase3-1.test.mjs
PASS test\phase3-2.test.mjs
PASS test\phase3-3.test.mjs
PASS test\phase3-4.test.mjs
PASS test\phase3-5.test.mjs
PASS test\phase3-6.test.mjs
PASS test\phase2-5.test.mjs
PASS test\review-followup.test.mjs
PASS test\role.test.mjs
PASS test\scope.test.mjs
PASS test\smoke.mjs
PASS test\e2e.mjs
TOTAL=29 FAIL=0
```

完整列表：[evidence/full-suite-followup.txt](evidence/full-suite-followup.txt)。

### Phase 3.1（11 项）

```text
ok 1  - 认知档案：按角色独立、版本递增、保留历史
ok 2  - 观察：保留来源类型与时间，可按实体/类型过滤
ok 3  - 观察幂等：同一 source_turn_id + 类型 + 内容只写一条
ok 4  - 观察关联 Episode：同角色可关联，跨角色/不存在拒绝
ok 5  - 观点：按对象创建、证据保留、同 proposition 幂等
ok 6  - 观点更新：置信度变化写历史，不静默覆盖
ok 7  - 观点挑战：状态 challenged、置信度下降、历史保留
ok 8  - 观点替代：旧观点 superseded，新观点独立存在
ok 9  - 认知上下文：带来源标签，且只含当前角色数据
ok 10 - A/B 隔离：同一实体各自观点，互不覆盖
ok 11 - 未绑定会话：认知读写全部拒绝
全部通过：11 项
```

完整输出：[evidence/phase3-1.txt](evidence/phase3-1.txt)。

### Phase 3.2（11 项）

```text
ok 1  - 人格基线：按角色读取，默认基线不被普通变化覆盖
ok 2  - 基线元信息：可显式设置，人格变化不会改它
ok 3  - 人格变化：必须批准后才能应用
ok 4  - 单次负面反馈：提议被拒绝后人格与基线都不变
ok 5  - 长期重复：多次提议/批准/应用形成可演化特征并保留历史
ok 6  - A/B 人格变化隔离：B 的操作不改变 A
ok 7  - 越权：B 不能应用/批准 A 的人格变化
ok 8  - 关系：按角色创建/合并状态并写历史
ok 9  - 关系隔离：A/B 对同一目标有各自状态
ok 10 - 情绪与人格边界：单次负面情绪不自动改人格
ok 11 - 未绑定会话：人格/关系读写全部拒绝
全部通过：11 项
```

完整输出：[evidence/phase3-2.txt](evidence/phase3-2.txt)。

### Phase 3.3（13 项）

```text
ok 1  - 无授权：B 不能交付/读取 A 的私人事实
ok 2  - 单条事实授权：B 只能收到指定事实，内容带来源
ok 3  - 授权不能扩大：B 仍不能读 A 的未授权事实
ok 4  - Episode 摘要授权：只交付该 Episode，保留时间与来源
ok 5  - 观察授权：selected_observations 只能取指定观察
ok 6  - 撤销授权：后续交付立即拒绝，已交付标记 revoked
ok 7  - 过期授权：立即拒绝并标记 expired
ok 8  - Pending → Active：未生效授权不能交付
ok 9  - 接收者校验：B 不能冒用 C 的授权，C 可以
ok 10 - 越权：B 不能撤销 A 的授权，也不能为 A 创建授权
ok 11 - 未来记忆不自动共享：旧授权只覆盖旧资源
ok 12 - 共享知识可撤销：B 撤销后列表标记 revoked，源授权仍 active
ok 13 - 未绑定会话：授权与共享知识全部拒绝
全部通过：13 项
```

完整输出：[evidence/phase3-3.txt](evidence/phase3-3.txt)。

### Phase 3.4（10 项）

```text
ok 1  - 接收角色可独立评估共享知识（重复评估更新，不重复记录）
ok 2  - 基于共享知识形成接收角色自己的 belief，来源标记 shared_knowledge
ok 3  - 共享知识不会被写成接收角色的亲身观察/经历
ok 4  - Context Composer：带来源标签，包含共享知识及其评估
ok 5  - Context Composer：A 看不到 B 的共享知识
ok 6  - 撤销授权：B 的相关观点进入 challenged，历史记录原因
ok 7  - 接收角色主动撤销共享知识：相关观点重新评估
ok 8  - 共享知识过期后重新评估：观点 challenged
ok 9  - 接收者校验：C 不能评估或转化 B 的共享知识
ok 10 - 未绑定会话：评估/转化/重新评估/Composer 全部拒绝
全部通过：10 项
```

完整输出：[evidence/phase3-4.txt](evidence/phase3-4.txt)。

### Phase 3.5 安全回归（9 项）

```text
ok 1  - H1：显式 characterId 不再成为身份来源
ok 2  - H1：手工构造的 boundary 对象被拒绝
ok 3  - H1：由 boundaryFor 生成的可信上下文仍可用
ok 4  - H1：正常 sessionId 路径不受影响
ok 5  - H2：active 时 sharedKnowledgeGet 正常返回
ok 6  - H2：撤销 grant 后 get 返回 null，审计列表仍可见
ok 7  - H2：接收角色撤销 shared 后 get 返回 null
ok 8  - H2：共享知识过期后 get 返回 null
ok 9  - H1/H2 不回归：未绑定会话仍拒绝，跨角色不可见
全部通过：9 项
```

完整输出：[evidence/phase3-5.txt](evidence/phase3-5.txt)。

### Phase 3.6 修复回归（14 项）

```text
ok 1  - M1：重复撤销 grant 只 challenge 一次，不重复降置信度
ok 2  - M4：重新评估合并证据，不覆盖原有 refs
ok 3  - M5：伪造共享来源被拒绝（他人 shared / 不存在的 id）
ok 4  - M5：observation 不再允许 shared_knowledge 来源
ok 5  - M3：belief 主状态与变化历史同事务（历史写入失败则整体回滚）
ok 6  - M3：关系主状态与历史同事务
ok 7  - M2：懒过期 shared 可按 expired 查到，Composer 不注入
ok 8  - M6：非法 expiresAt 拒绝创建；过期 pending 不能激活
ok 9  - L4：非法初始 status 拒绝
ok 10 - L1：评估部分更新保留旧 confidence/note
ok 11 - L3：已撤销 shared 再次交付返回 null
ok 12 - L6：观察引用不存在的实体/Episode 被拒绝
ok 13 - L7：superseded 状态不能由 update 直接进入或复活
ok 14 - M7：reset 清理共享评估表
全部通过：14 项
```

完整输出：[evidence/phase3-6.txt](evidence/phase3-6.txt)。

---

## 3. 迁移实测（旧 v2.9.0 库）

```text
tables=["belief_changes","beliefs","cognitive_profile_events","cognitive_profiles","observations"]
profile_version=1
observation=true
belief=true
reopen_profile=1
reopen_observations=1
reopen_beliefs=1
```

完整输出：[evidence/cognition-migration.txt](evidence/cognition-migration.txt)。

### 3.2：旧 v3.0.0 库人格/关系增量

```text
tables=["persona_baseline_meta","persona_changes","relationship_history","relationships"]
proposed=proposed
applied=applied
warmth=0.9
relationship=0.6
history=1
reopen_changes=1
reopen_trait=0.9
reopen_relationships=1
```

完整输出：[evidence/evolution-migration.txt](evidence/evolution-migration.txt)。

### 3.3：旧 v3.1.0 库授权/共享增量

```text
tables=["memory_access_grants","shared_knowledge"]
grant_status=active
shared_source=c-A
shared_content=[事实/user] A 的私人事实
revoked_shared=1
reopen_grants=1
reopen_shared=1
```

完整输出：[evidence/sharing-migration.txt](evidence/sharing-migration.txt)。

### 3.4：旧 v3.2.0 库 beliefs 补列/评估表

```text
beliefs_source_type=true
beliefs_shared_id=true
assessments_table=true
assessment=accepted
belief_source=shared_knowledge
after_revoke=challenged
reopen_beliefs=1
reopen_source=shared_knowledge
```

完整输出：[evidence/exchange-migration.txt](evidence/exchange-migration.txt)。

---

## 4. 关键约束

| 场景 | 行为 |
|---|---|
| 无角色绑定 | 认知读写全部拒绝 |
| 模型推断 | `source_type=model_inference`，不伪装成用户确认 |
| 新证据冲突 | 旧观点保留，状态 `challenged`，置信度下降，写历史 |
| 观点替代 | 旧观点 `superseded`，不被删除 |
| 观察幂等 | 同 `source_turn_id` 重复不重复写 |
| 跨角色 | 看不到对方的档案/观察/观点 |
| 人格变化 | 必须 提议→批准→应用；单次反馈不能改稳定基线 |
| 关系变化 | 按角色独立，写历史；情绪不自动改人格 |
| 授权 | 默认拒绝；只有 active、未过期、资源匹配的 grant 可交付 |
| 共享 | 内容快照 + 来源；撤销 grant 级联 shared revoked；未来资源不自动共享 |
| 知识交流 | 共享内容只能形成接收角色自己的 belief（source=shared_knowledge），不能写成亲历 |
| 重新评估 | 撤销/过期/纠错 → belief challenged，历史保留；Composer 排除失效 shared |

---

## 5. Phase 3 完成说明

Phase 3 的四个子阶段已全部交付：

- 3.1 独立认知主体；
- 3.2 人格与关系演化；
- 3.3 受控跨角色授权与 Shared Knowledge；
- 3.4 知识交流、独立评估、Context Composer。

未实现（按文档明确排除）：多智能体自主协作、无限制自动共享、人格完全自主重写、
无限制后台认知循环、外部知识图谱。

### 3.3.x 安全修复范围

已修复：

- v3.3.1：审查 H1/H2（Boundary 伪造、撤销后读取 shared）；
- v3.3.2：审查 Phase 3 M1–M7 与 L1/L3/L4/L6/L7。

仍未修复（另行排期）：

- Phase 2 S1（未绑定会话实体回退 `self`）、S2（findByName 不过滤 archived/merged）、
  M1/M4 等，见 `_review/phase2-review.md`。

在 Phase 2 S1/S2 修复前，不建议把 Phase 2 的“实体边界”宣称当作最终安全结论。
