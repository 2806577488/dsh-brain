# DESIGN：Phase 2.1 实体模型、别名与角色认知

**版本：** v2.6.0（schema 仍为 14，增量建表 / 补列）
**前置：** Phase 1（boundary + character ownership）
**范围：** 只做 2.1：实体身份、别名、角色对实体的认知、解析建议。
**不做：** 结构化 Episode（2.2）、自动指代解析（2.3）、Patient/Case/Encounter 分离（2.4）、
跨角色授权（Phase 3）。

---

## 1. 现有实体层审查

`entities.js` 已具备 Phase 1 的实体能力，本次**扩展而不是重建**：

| 已有 | 说明 | 2.1 处理 |
|---|---|---|
| `entities` | id/kind/name/aliases(文本)/attrs/source/session_id/character_id | 补 `status`、`merged_into` |
| `entity_facts` | 挂在实体上的带时间要点 | 保持不变 |
| `entity_turns` | 实体 ↔ 轮次溯源 | 保持不变 |
| `wm_state` | 会话焦点（「他/这个」） | 保持不变 |
| `resolveMentions` / `resolveForTurn` | 规则提及 + 焦点 + 扩散 | 增强：合并结构化别名、过滤状态 |
| 匿名病例 `kind='case'` | 按会话隔离 | 保持不变（2.4 再拆 Patient/Case） |

**关键约束：** 现有 `entities.character_id` 表示"这个实体属于哪个角色的认知范围"。
Phase 2.1 不引入"全局共享实体索引"——那会绕过 Phase 1 的角色边界；实体身份共享留到 Phase 3
与授权模型一起设计。因此 alias 与 knowledge 都带 `character_id`，查询必须经 Boundary Engine。

---

## 2. 数据模型（schema 14 增量）

```sql
entities              + status TEXT NOT NULL DEFAULT 'active'
                      + merged_into TEXT
entity_aliases(
  id, character_id, entity_id, alias_text, alias_norm,
  alias_type,          -- nickname / abbreviation / description / reference
  source,              -- rule / user_said / llm / migration
  confidence,          -- 0..1
  created_at,
  UNIQUE(character_id, entity_id, alias_norm)
)
character_entity_knowledge(
  character_id, entity_id,
  knowledge_status,    -- candidate / known / active / archived
  first_observed_at, last_observed_at,
  confidence, private_summary, updated_at,
  PRIMARY KEY(character_id, entity_id)
)
```

设计说明：

- **别名不做全局唯一**：同一 `alias_text` 可以属于多个实体；唯一性只在
  「同角色 + 同实体 + 同归一化别名」。匹配时还要结合实体类型、角色与上下文。
- **`private_summary` 是角色私有认知**，不是实体共享属性；B 读不到 A 的摘要。
- `status`：`active` / `candidate` / `merged` / `archived`。常规提及与注入只使用 `active`；
  `merged` / `archived` 不再参与解析（`merged_into` 保留合并审计）。
- 所有新行必须显式带 `character_id`；不依赖数据库默认值。

索引：`entity_aliases(character_id, alias_norm)`、`entity_aliases(entity_id)`、
`character_entity_knowledge(character_id, knowledge_status)`。

---

## 3. 别名与认知 API

| API（store） | 作用 |
|---|---|
| `addAlias(entityId, {text, aliasType, source, confidence, characterId})` | 幂等写别名；校验实体归属 |
| `aliases(entityId, {characterId})` | 列出本角色实体的结构化别名 |
| `findByAlias(aliasText, {characterId})` | 按归一化别名找**本角色 active** 实体（可能多个） |
| `noteKnowledge(entityId, {status, confidence, characterId})` | 推进最近观察/置信度（不覆盖已有摘要） |
| `knowledgeOf(entityId, {characterId})` | 读角色私有认知；跨角色返回 null |
| `setPrivateSummary(entityId, text, {characterId})` | 写角色私有认知摘要 |

`memory` 层包装（Boundary 为权威）：

```text
entityResolveEntity(text, {boundary|sessionId|characterId, kind})
entityAddAlias / entityAliases / entityFindByAlias
entityKnowledge / entityNoteKnowledge / entitySetPrivateSummary
```

`entityCharacterOf(options)` 的优先级：`boundary`（唯一权威）→ `sessionId`
（`characterForSession`）→ 显式 `characterId` → 单角色部署回退 `self`；
多角色部署无法确定时返回 null，调用方返回 `denied`。

---

## 4. Entity Resolver（2.1 初版）

`resolveEntity(text, {characterId, kind?})` 只给建议，不写库、不自动合并：

| 状态 | 条件 | 处理 |
|---|---|---|
| `matched` | 唯一命中，名字精确（conf 0.95）或别名 conf ≥0.8 | 关联到该实体 |
| `candidate` | 唯一命中但别名置信度 <0.8，或实体 `status='candidate'` | 暂存候选，不当作确定 |
| `ambiguous` | 名字/别名命中多个实体 | 返回全部候选，由调用方决定是否追问 |
| `new` | 无命中 | 调用方可建新实体（2.1 不自动建） |
| `unresolved` | 空文本 | 不做任何关联 |
| `denied` | Boundary 拒绝 | 不执行任何实体查询 |

**禁止：** candidate / ambiguous / unresolved 被当作 matched；仅凭名称或别名相似就合并实体。

---

## 5. 解析与提及增强

- `findByName`：先查规范名与旧 `aliases` 文本，再查 `entity_aliases`（归一化）；
  只返回 `active` 实体。
- `resolveMentions`：一次读出本角色全部结构化别名，合并进候选名称；只对 `active` 实体生效。
- `ingestTurns` / `upsert`：建立/更新实体时同步 `character_entity_knowledge`（known）
  与别名表；仍只建立轮次关联，不把整句原话写成要点。
- `profile` 增加 `aliases` / `knowledge` 字段，供后续 Context Composer（2.3）使用。

---

## 6. 迁移（幂等）

打开数据库时自动执行，不依赖 `schema_version`：

1. `CREATE TABLE IF NOT EXISTS` 两张新表；
2. `ensureColumn(entities, status/merged_into)`；
3. `migrateEntityPhase2()`：把 `entities.aliases` 文本按 `,，;；` 拆成结构化别名
   （`alias_type='reference'`, `source='migration'`, `confidence=0.85`）；
   为每个既有实体写 `knowledge_status='known'`，首次/最近观察取实体 `created_at/updated_at`；
4. 写 `meta.entity_phase2_migrated = 1`，只跑一次；
   全部 `INSERT OR IGNORE`，失败回滚且不写标记，下次重试。

不改变任何实体的 `character_id`；空角色实体不导入。

---

## 7. 测试映射（`test/phase2-1.test.mjs`，10 项）

| # | 覆盖 |
|---|---|
| 1 | 同角色跨会话识别同一实体（matched） |
| 2 | 结构化别名匹配、来源/置信度、`findByAlias` |
| 3 | 同一别名对应两个实体 → ambiguous，不自动选择 |
| 4 | 无命中 → new，且不自动建实体 |
| 5 | `status=candidate` → 解析为 candidate |
| 6 | A/B 隔离：B 看不到 A 的实体/别名/私有认知 |
| 7 | 未绑定会话 → denied |
| 8 | merged/archived 不参与常规解析 |
| 9 | 旧 `aliases` 文本迁移到新表 + knowledge |
| 10 | 重复打开不重复导入（幂等） |

---

## 8. 为 2.2 预留（不实现）

- Episode 将作为独立表（`episodes` / `episode_entities`），不复用 `memory_episodes` 的
  对话摘要语义；
- 关联仍以 `character_id` 为强制过滤键；Episode 查询必须经 Boundary；
- `Memory Linker` 统一 `source_type/source_id → target_type/target_id`，
  不要求每条记忆都有关联。
