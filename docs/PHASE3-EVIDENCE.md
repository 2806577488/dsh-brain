# Phase 3 交付证据

**当前阶段：** 3.1（独立认知主体）
**代码版本：** v3.0.0（schema 14 增量）
**设计：** [DESIGN-phase3-cognition.md](DESIGN-phase3-cognition.md)
**迁移：** [MIGRATION-phase3-1.md](MIGRATION-phase3-1.md)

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

**未做（按计划留到后续）：** 跨角色共享（3.3）、人格演化（3.2）、知识交流（3.4）。

---

## 2. 测试

### 全量（22 个入口，串行）

```text
PASS test\access-auto.test.mjs
...
PASS test\phase2-4.test.mjs
PASS test\phase3-1.test.mjs
PASS test\role.test.mjs
PASS test\scope.test.mjs
PASS test\smoke.mjs
PASS test\e2e.mjs
TOTAL=22 FAIL=0
```

完整列表：[evidence/full-suite-phase3-1.txt](evidence/full-suite-phase3-1.txt)。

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

---

## 5. 下一步

- **3.2**：Persona Baseline / Traits / Changes、Relationship / History、Mood 与人格边界；
- **3.3**：Memory Access Grants、授权生命周期、撤销/过期、Shared Knowledge；
- **3.4**：Knowledge Exchange、独立评估、Context Composer 完整升级。
