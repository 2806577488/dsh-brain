# DESIGN：Phase 3.2 人格与关系演化

**版本：** v3.1.0（schema 14 增量）
**前置：** Phase 3.1（认知档案/观察/观点）
**范围：** 人格基线、人格变化流程、关系状态与历史、情绪与人格边界。
**不做：** 跨角色授权（3.3）、知识交流（3.4）。

---

## 1. 复用与新增

Phase 1 已有 `persona_traits / persona_baseline / mood_state / mood_history`，
本次**复用**，只新增：

| 表 | 用途 |
|---|---|
| `persona_changes` | 人格变化提议/批准/应用/拒绝 + 证据 |
| `persona_baseline_meta` | 基线元信息（身份描述、核心价值） |
| `relationships` | 角色对对象的关系状态（按角色独立） |
| `relationship_history` | 关系变化历史（旧/新状态、原因、证据） |

`persona_traits` 是当前特征；`persona_baseline` 是稳定基线；`mood_state` 是临时情绪。

---

## 2. 稳定 / 可演化 / 临时

| 层 | 数据 | 更新规则 |
|---|---|---|
| 稳定（Baseline） | `persona_baseline` + `persona_baseline_meta` | 只能显式人工设置；自动流程永不覆盖 |
| 可演化（Traits） | `persona_traits` | 通过 `persona_changes` 提议→批准→应用 |
| 临时（Mood） | `mood_state / mood_history` | 只影响情绪，不自动写人格/关系 |

---

## 3. 人格变化流程

```text
proposeChange  → status=proposed（不改 traits/baseline）
approveChange  → status=approved（仍不改 traits）
applyChange    → status=applied + 写 persona_traits
rejectChange   → status=rejected（不改任何状态）
```

- 未批准不能应用；已拒绝不能应用；
- 同一角色/side/trait 已有相同 newValue 的 proposed 时幂等返回既有；
- 每次应用保留 `old_value / new_value / reason / evidence_refs / confidence`；
- 稳定基线不参与自动 apply。

**单次负面反馈**：只能形成 proposal；拒绝后 traits/baseline 不变。
**长期重复**：多次 propose/approve/apply 同一 trait，值逐步变化，历史完整。

---

## 4. 关系模型

```sql
relationships(
  relationship_id, character_id, target_type, target_id, relationship_type,
  state JSON, confidence, created_at, updated_at,
  UNIQUE(character_id, target_type, target_id, relationship_type)
)
relationship_history(
  history_id, relationship_id, character_id,
  old_state JSON, new_state JSON, reason, evidence_refs, created_at
)
```

- `target_type`：user / character / entity / project / custom；
- `relationship_type`：trust / familiarity / cooperation / understanding / custom；
- `state` 是 JSON 对象，更新时合并（不删除未提及维度）；
- 每次真实变化写 history；单次事件不自动永久化，需调用方提供 reason/evidence。

---

## 5. 情绪与人格边界

- `mood.*` 只写 `mood_state / mood_history`；
- 人格变化必须走 `persona_changes`；
- 单次冲突只能形成关系变化（带 reason），不能直接改稳定基线；
- 关系状态按角色独立，A 对用户的信任不复制给 B。

---

## 6. 角色边界

memory 层包装全部经 `entityCharacterOf(options)`：

```text
personaBaseline / personaBaselineMetaUpdate / personaTraits
personaProposeChange / personaApproveChange / personaApplyChange /
personaRejectChange / personaChanges
relationshipUpsert / relationshipGet / relationshipList / relationshipHistory
```

- 未绑定/跨角色：读 null/[]，写 null；
- 不能批准/应用其他角色的 change；
- 所有查询带 `character_id`。

---

## 7. 测试映射（`test/phase3-2.test.mjs`，11 项）

| # | 覆盖 |
|---|---|
| 1 | 基线读取；提议不改 traits/baseline |
| 2 | 基线元信息显式设置 |
| 3 | 未批准不能应用；批准后应用写 traits |
| 4 | 单次负面反馈拒绝后不变 |
| 5 | 长期重复形成可演化特征并留历史 |
| 6 | A/B 人格变化隔离 |
| 7 | 越权批准/应用拒绝 |
| 8 | 关系创建/合并/历史 |
| 9 | A/B 关系隔离 |
| 10 | 情绪更新不影响人格 |
| 11 | 未绑定会话拒绝 |

---

## 8. 为 3.3 预留

- 授权表（`memory_access_grants`）与共享知识（`shared_knowledge`）独立于人格/关系；
- 共享经验不能被写成接收角色的 `persona_baseline` 或 `experience`；
- 关系状态不参与跨角色共享，除非显式授权某个摘要。
