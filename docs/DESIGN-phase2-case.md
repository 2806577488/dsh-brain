# DESIGN：Phase 2.4 Patient / Case / Encounter 分离

**版本：** v2.9.0（schema 14 增量）
**前置：** 2.1（实体）、2.2（Episode）、2.3（解析）
**范围：** 患者实体与病例/就诊分离、病例时间线、冲突保护。
**不做：** 自动诊断、自动用药建议、跨角色共享（Phase 3）。

---

## 1. 模型

```text
Patient   = entities(kind='patient')        患者仍是实体，不新建 Patient 表
Case      = cases                           一次病例/诊疗过程（可多段）
Encounter = encounters                     病例下的一次就诊/复诊
CaseNote  = case_notes                     症状/诊断/药物/检查/观察
```

**与旧匿名病例的区别**：`entities(kind='case')` 是 v2.3.3 的"本会话没有名字时按症状
建的对象"，继续保留、语义不变；Phase 2.4 的 `cases` 是具名患者的正式病例，两者
不自动互转，避免改变既有会话行为。

---

## 2. 表结构（schema 14 增量）

```sql
cases(
  id, character_id, patient_entity_id, title, status,
  hints,              -- {symptoms:[], medications:[]}，用于冲突判断
  source_episode_id, confidence, opened_at, closed_at,
  created_at, updated_at
)
encounters(
  id, character_id, case_id, occurred_at, summary, status,
  source_session_id, source_turn_id, confidence, created_at, updated_at,
  UNIQUE(character_id, source_turn_id)
)
case_notes(
  id, character_id, case_id, encounter_id, kind, text,
  source_type,        -- user_said / inferred / verified
  occurred_at, source_turn_id, confidence, created_at
)
```

- 患者必须是同角色的 `kind='patient'` 实体；
- 病例可以有多段（同一患者多次独立病程）；
- 就诊以 `source_turn_id` 幂等；
- 要点保留来源类型与发生时间，时间线按 `occurred_at` 排序。

---

## 3. 病例生命周期

```text
candidate → open → closed → archived
     ↘ archived
```

| 当前 | 允许 |
|---|---|
| candidate | open / archived |
| open | closed / archived |
| closed | archived |
| archived | — |

非法迁移拒绝，档案不删除（审计保留）。

---

## 4. 冲突保护（`assessCaseContinuity`）

输入：当前患者的开放病例、本轮症状/药物线索、是否显式换患者/显式指代。

| 条件 | 结果 |
|---|---|
| 显式换患者 | `new-case`，绝不复用 |
| 没有开放病例 | `new-case` |
| 多个开放病例 | `ambiguous`，不擅自选 |
| 显式指代旧病例 | `reuse` |
| 症状或药物有重叠 | `reuse` |
| 症状与药物都非空且完全不重叠 | `new-case`（候选），不合并两组病情 |
| 无线索 | `candidate`（复用但提示确认） |

**禁止**：未明确换患者就复用上一位；不同患者的药物、诊断、检查合并到同一病例。

---

## 5. 角色边界

memory 层包装全部经 `entityCharacterOf(options)`：

```text
caseCreate/Get/List/ForPatient/SetStatus/Resolve
encounterCreate/List
caseAddNote/Notes/Timeline
```

- 未绑定/跨角色：创建返回 null，列表返回 []，改状态/解析返回拒绝；
- 病例、就诊、要点都带 `character_id`；B 不能读 A 的病例时间线；
- 患者实体必须属于当前角色。

---

## 6. 测试映射（`test/phase2-4.test.mjs`，13 项）

| # | 覆盖 |
|---|---|
| 1 | 创建病例（患者、候选状态、线索） |
| 2 | 生命周期与非法迁移 |
| 3 | 同一患者多段病例 |
| 4 | 不同患者互不混淆 |
| 5 | 就诊幂等 |
| 6 | 要点类型/来源/时间线与排序 |
| 7 | 显式换患者 → 新建 |
| 8 | 症状重叠 → 复用 |
| 9 | 症状+药物完全不重叠 → 新建候选，不合并 |
| 10 | 多开放病例 → ambiguous |
| 11 | A/B 隔离 |
| 12 | 未绑定拒绝 |
| 13 | 归属校验（越权患者/错误病例） |

---

## 7. Phase 2 完成范围

- 2.1 实体/别名/角色认知；
- 2.2 结构化 Episode；
- 2.3 自动解析与指代；
- 2.4 Patient/Case/Encounter 分离与冲突保护。

未包含：跨角色授权（Phase 3）、自动诊断/用药建议、自动从对话创建病例（需模型层接入，
当前 API 已预留 `caseResolve` 的线索入口）。
