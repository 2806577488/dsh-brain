# DESIGN：Phase 2.2 结构化 Episode

**版本：** v2.7.0（schema 14 增量）
**前置：** Phase 2.1（实体、别名、角色认知）
**范围：** 结构化 Episode 的存储、生命周期、参与者、来源与幂等。
**不做：** 自动从对话创建 Episode（2.3）、Patient/Case/Encounter 分离（2.4）、跨角色共享。

---

## 1. 与 `memory_episodes` 的严格区分

| | `memory_episodes`（既有） | `episodes`（本阶段） |
|---|---|---|
| 语义 | 后台消化出的**对话摘要** | 独立身份的**事件/经历** |
| 用途 | 工作记忆召回 | 事件连续性、参与者、病例时间线 |
| 结构 | summary + turn_ids + salience | 类型/标题/时间范围/状态/来源/参与者 |
| 生命周期 | 无 | Captured → … → Archived |
| 关系 | 不参与 | 与实体、后续 Case/Encounter 关联 |

2.2 **不修改** `memory_episodes`，两者并存。

---

## 2. 数据模型（schema 14 增量）

```sql
episodes(
  id, character_id, episode_type, title, summary,
  started_at, ended_at, status,
  source_session_id, source_turn_id, confidence,
  created_at, updated_at,
  UNIQUE(character_id, source_turn_id)
)
episode_entities(
  episode_id, entity_id, character_id,
  participant_role, confidence, source, created_at,
  PRIMARY KEY(character_id, episode_id, entity_id, participant_role)
)
episode_events(
  id, episode_id, character_id,
  from_status, to_status, reason, source_turn_id, at
)
```

说明：

- `episode_type`：`case / conversation / task / event / other`（`case` 只是类型，2.4 才拆患者/病例/就诊）；
- `source_turn_id` 是幂等键：同一 `(character_id, source_turn_id)` 只创建一个 Episode；
- 参与者必须属于同一角色，否则忽略；
- 状态变更写 `episode_events`，保留来源消息与时间。

索引：`episodes(character_id, status, started_at)`、`episodes(character_id, episode_type, started_at)`、
`episode_entities(entity_id, character_id)`、`episode_events(episode_id, at)`。

---

## 3. 生命周期

```text
captured → candidate → validated → active → completed → archived
      ↘ archived        ↘ archived   ↘ candidate / archived
```

允许的迁移（`src/episodes.js`）：

| 当前 | 允许下一状态 |
|---|---|
| captured | candidate / archived |
| candidate | validated / archived |
| validated | active / candidate / archived |
| active | completed / archived |
| completed | archived |
| archived | — |

- 同状态调用返回 `changed: false`，不写事件；
- 非法迁移返回 `{ok:false, reason:'invalid-transition'}`，不改库；
- 每次真实变更写一条 `episode_events`。

---

## 4. 幂等与事务

- `createEpisode` 先按 `(character_id, source_turn_id)` 查重，重复调用返回既有记录；
- Episode、初始生命周期事件、参与者关联在同一事务内写入；
- 参与者关联失败（实体不属于该角色）跳过，不影响 Episode 本身；
- 创建失败回滚并返回 `null`，由调用方决定是否重试。

---

## 5. 角色边界

所有 memory 层包装先经 `entityCharacterOf(options)`：

```text
episodeCreate / episodeGet / episodeList / episodeLinkEntity
episodeParticipants / episodeForEntity / episodeEvents / episodeSetStatus
```

- `boundary` 优先，其次 `sessionId` 绑定，再次显式 `characterId`；
- 单角色部署才允许回退 `self`；多角色无绑定 → `denied`；
- 拒绝时：创建/读取返回 `null`，列表返回 `[]`，改状态返回 `{ok:false, reason:'denied'}`；
- 所有 SQL 都带 `character_id`；B 不能读、不能关联 A 的 Episode。

---

## 6. 迁移

打开数据库时 `CREATE TABLE IF NOT EXISTS` 三张表，无旧数据迁移、不改 schema 版本。
详见 [MIGRATION-phase2-2.md](MIGRATION-phase2-2.md)。

---

## 7. 测试映射（`test/phase2-2.test.mjs`，10 项）

| # | 覆盖 |
|---|---|
| 1 | 创建/读取（类型、标题、来源、时间） |
| 2 | 同 `(character, source_turn_id)` 幂等 |
| 3 | 同一实体多段独立 Episode |
| 4 | 多参与者关联与按实体反查 |
| 5 | 合法生命周期迁移 + 审计事件 |
| 6 | 非法迁移拒绝；同状态 no-op |
| 7 | A/B 隔离（读/列表/参与者/事件/关联） |
| 8 | 未绑定会话拒绝创建/查询/改状态 |
| 9 | 参与者归属校验（别的角色实体被忽略） |
| 10 | 归档后仍可检索，状态过滤生效 |

---

## 8. 为 2.3 / 2.4 预留

- 2.3：从对话识别候选 Episode、指代/事件连续性判断；本阶段的 `createEpisode` 已提供
  幂等落点，自动创建只调用它，不另建写入路径。
- 2.4：`episodes.type='case'` 只是一类事件；Patient/Case/Encounter 将作为实体与
  Episode 之间的关系模型，不把 Episode 当患者。
