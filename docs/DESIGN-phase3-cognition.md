# DESIGN：Phase 3.1 独立认知主体

**版本：** v3.0.0（schema 14 增量）
**前置：** Phase 1（boundary）、Phase 2（实体/Episode/病例）
**范围：** 认知档案、观察、观点、变化历史、认知上下文。
**不做：** 跨角色共享（3.3）、人格演化（3.2）、知识交流（3.4）。

---

## 1. 与现有表的关系

Phase 1 已有 `mood_state / mood_history / persona_traits / persona_baseline`，
全部带 `character_id`。3.1 **不重建**这些人格/情绪表，只新增认知层：

| 表 | 用途 |
|---|---|
| `cognitive_profiles` | 每个角色一份认知档案（版本 + 摘要） |
| `observations` | 角色观察（来源/时间/置信度） |
| `beliefs` | 角色观点/判断（状态、证据、置信度） |
| `belief_changes` | 观点变化历史（不静默覆盖） |
| `cognitive_profile_events` | 认知档案变化审计 |

人格演化（baseline/traits/changes）留到 3.2；3.1 的 Profile 是"认知结果"，不是人格配置。

---

## 2. 概念边界

| 概念 | 归属 | 3.1 是否跨角色共享 |
|---|---|---|
| Memory | 角色记忆 | 否 |
| Observation | 角色观察 | 否 |
| Belief | 角色观点 | 否 |
| Persona / Mood | 角色人格/情绪 | 否（3.2 深化） |
| Relationship | 角色关系 | 否（3.2） |
| Shared Knowledge | 授权接收 | 3.3 才引入 |

**观察 ≠ 观点**：用户说"工作压力大" = `observation(source_type=user_said)`；
角色推断"可能需要更宽松的任务安排" = `belief`，不得伪装成用户确认。

---

## 3. 数据模型

```sql
cognitive_profiles(character_id PK, profile_version, cognitive_summary, updated_at)
observations(
  id, character_id, entity_id?, episode_id?,
  observation_type, content, source_type, source_id,
  source_turn_id, confidence, observed_at, created_at
)
beliefs(
  id, character_id, subject_type, subject_id, proposition,
  confidence, status, evidence_refs, source_turn_id, created_at, updated_at
)
belief_changes(
  id, belief_id, character_id, change_type,
  old_confidence, new_confidence, old_status, new_status,
  reason, evidence_refs, source_turn_id, at
)
cognitive_profile_events(
  id, character_id, profile_version, cognitive_summary, reason, at
)
```

- `source_type`：`user_said / model_inference / shared_knowledge / system`；
- `observation_type`：`fact / behavior / outcome / inference / observation`；
- `belief.status`：`active / challenged / revised / superseded`；
- 同一角色对同一对象可以有多条不同 proposition 的观点，不压缩成唯一结论。

---

## 4. 更新语义

### 认知档案

- `updateProfile` 版本 +1，事务内写 `cognitive_profile_events`；
- 不自动全量重建，增量更新摘要。

### 观察

- 幂等：`(character_id, source_turn_id, observation_type, content)` 已存在则返回既有；
- 可关联实体/Episode；关联时校验 Episode 属于同角色。

### 观点

- 新建：同角色同 `(subject_type, subject_id, proposition)` 未 superseded 时幂等；
- 更新：调整 confidence/status/evidence，写 `belief_changes`；
- 冲突：`challengeBelief` 降置信度并标记 `challenged`，不删除旧记录；
- 替代：`supersedeBelief(old, new)` 旧观点置 `superseded`，新观点独立。

---

## 5. 认知上下文（3.1 版）

`buildCognitiveContext({characterId, entityId, episodeId})` 返回结构化数据：

```json
{
  "characterId": "c-A",
  "profile": {...},
  "observations": [{ "...": "...", "sourceTag": "SELF_OBSERVATION" }],
  "beliefs": [{ "...": "...", "sourceTag": "SELF_BELIEF" }]
}
```

- 不做自然语言拼接，避免来源标签丢失；
- 不默认注入 prompt（3.4 再接入 Context Composer）；
- 所有查询按 `character_id` 过滤。

---

## 6. 角色边界

memory 层包装全部经 `entityCharacterOf(options)`：

```text
cognitiveProfile / cognitiveProfileUpdate / cognitiveProfileHistory
observationCreate / observationList / observationLinkEpisode
beliefCreate / beliefList / beliefUpdate / beliefChallenge /
beliefSupersede / beliefHistory / cognitiveContext
```

- 未绑定/跨角色：读返回 null/[]，写返回 null；
- 不使用模块级全局状态保存当前角色；
- 所有 SQL 带 `character_id`。

---

## 7. 测试映射（`test/phase3-1.test.mjs`，11 项）

| # | 覆盖 |
|---|---|
| 1 | 档案按角色独立、版本递增、历史 |
| 2 | 观察来源/时间/过滤 |
| 3 | 观察幂等 |
| 4 | 观察关联 Episode 与归属校验 |
| 5 | 观点创建/证据/幂等 |
| 6 | 观点更新写历史 |
| 7 | 观点挑战降置信度 |
| 8 | 观点替代（superseded） |
| 9 | 认知上下文来源标签、只含本角色 |
| 10 | 同一实体 A/B 观点互不覆盖 |
| 11 | 未绑定会话拒绝读写 |

---

## 8. 为 3.2–3.4 预留

- 3.2：在 Profile 之上增加 persona baseline/traits/changes 与 relationships/history，
  复用 `mood_state/mood_history`，不重复建表；
- 3.3：新增 `memory_access_grants` / `shared_knowledge`，授权与检索分离；
- 3.4：Knowledge Exchange 只能写入接收角色的 `shared_knowledge` + 新的
  `observation(source_type=shared_knowledge)`，不能写入 `experience`/`episode` 冒充亲历；
  Context Composer 按来源标签组装。
