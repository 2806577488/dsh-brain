# 设计：事实作用域（v2.3.2）—— 把"讲的是谁/哪场对话"变成数据的一维

## 1. 问题

v2.3.1 修完"虚词当对象""原文会丢""开关不生效"之后，还剩一个**结构性问题**没根治：

```
memory_facts(id, side, text, norm, kind, weight, hits, created_at, last_seen_at)
             ^^^^ 只有 user / self 两侧，没有"这条事实讲的是谁/哪场对话"
```

后果（对应用户会话里的症状）：

- 所有会话的事实混在一个池子里。问"李四的降压药"，`患者张三青霉素过敏` 一样进候选
  （v2.3.1 只是用"相关性下限"压住了零重叠的情况，语义上它仍属于全局池）；
- 实体层（`entities`/`entity_facts`）能存"关于张三的要点"，但**事实注入仍走全局池**：
  同一句 `制附片 9g` 只要相似度碰到就会下发，没有 `patient_id` 约束；
- 手机端（keepsake）还有"多角色"（`characterId`）这一维，基线里根本没有对应位置。

结论：**"隔离"不能靠检索层再过滤，必须写进写入时的数据里**——否则检索层永远在猜。

## 2. 方案：给事实加作用域（scope）

```
scope_kind ∈ { global, session, entity, character }
scope_id   = 会话 id / 实体 id / characterId（global 时为空串）
source_session = 写入时的来源会话（只做溯源，不参与可见性判断）
```

唯一键从 `(side, norm)` 变成 `(side, scope_kind, scope_id, norm)`：
**同一句话在不同作用域各存一条**，不会在"给 A 病人的事实"和"给 B 病人的事实"之间被相似度合并掉。

### 2.1 写入归因（规则抽取）

| 事实类型 | 作用域 | 理由 |
|---|---|---|
| `profile` 名字/身份、`preference` 偏好、`style` 沟通习惯、`promise` 约定、`project` 在做的事 | `global` | 跨会话成立的长期画像，换个会话也该记得 |
| `relation` 关系进展、`habit` 习惯、`memory` 助手记住的事 | `global` | self 侧的稳定项 |
| `event` 事件、`other` 未分类 | `session`（= 来源轮次的 `sessionId`） | "这场对话里发生的事"，没有理由在别的会话里当已知前提 |

- 没有 `sessionId` 的轮次（手工写入 / 旧调用方）→ 一律 `global`（宁可全局可见，也不静默丢事实）。
- `llm` 补充的事实看不到具体来源：整批来自同一会话就归该会话，否则 `global`。
- `upsertFact()`（手工/`/brain` 写入）可显式传 `scopeKind/scopeId`，默认 `global`。
- 手机端多角色：写 `scopeKind: 'character', scopeId: characterId`。基线仓库只有一个角色，
  不写这一维，但 schema/API 已支持。

### 2.2 读取过滤（fail-closed）

`factsForPrompt(side, query, limit, scope)`，`scope = { sessionId, characterId, entityIds, filterEnabled }`：

```
可见 ⇔ scope_kind === 'global'
     ∨ (scope_kind === 'session'   ∧ scope_id === scope.sessionId)
     ∨ (scope_kind === 'character' ∧ scope_id === scope.characterId)
     ∨ (scope_kind === 'entity'    ∧ scope_id ∈ scope.entityIds)   // 本轮焦点对象
```

- **没有当前会话/角色/焦点 → 对应作用域的事实不可见**（宁缺毋滥，绝不跨对象硬塞）。
- `entityIds` 来自本轮实体解析（`entityResolveForTurn` 的 profiles），
  也就是"当前对象 + 表意识焦点"，不是全库实体。
- `factScopeFilter: false` 退回 v2.3.1 的"全池"行为（排障 / 滚动升级用，不推荐长期开）。

## 3. 迁移（schema 6 → 7）

SQLite 不能改 `UNIQUE` 约束，所以是**重建表**：

1. `ALTER TABLE memory_facts RENAME TO memory_facts_v6`
2. 按新定义建 `memory_facts`
3. `INSERT ... SELECT`，旧行统一 `scope_kind='global'`、`scope_id=''`、`source_session=NULL`
4. `DROP TABLE memory_facts_v6`
5. 索引在迁移之后统一 `CREATE INDEX IF NOT EXISTS`（含新的 `idx_memory_facts_scope`）

- 幂等：迁移函数先看 `PRAGMA table_info(memory_facts)` 有没有 `scope_kind`，有就跳过；
  上次中断留下的 `memory_facts_v6` 会被清掉。
- 失败不阻塞打开（记 `facts-scope-migrate-failed`，读取侧按缺列兜底成 global）。
- 旧数据语义变化：v6 里的事件类事实迁移后仍是 `global`（它们没有来源会话可回溯），
  所以**升级后的老库仍然可能把旧事件事实带到别的会话**——这是已知取舍；
  新写入的事实才真正按会话隔离。想立刻干净：`/brain reset confirm`（会先备份）。

## 4. 兼容

- 公开方法只**追加可选参数**：
  - `facts(side, { scopeKind, scopeId })`（不传 = 和以前一样返回全部）
  - `factsForPrompt(side, query, limit, scope)`（不传 scope = 和以前一样全池）
  - `upsertFact({ ..., scopeKind, scopeId, sourceSession })`
  - `applyFacts(turns, llmFacts, options)`；旧的 `applyFacts(userTexts, selfTexts, llmFacts, options)` 仍可用（按 global 写）
  - `buildContextText({ ..., characterId })`
  - 新增导出：`factVisibleInScope`、`normalizeFactScope`、`GLOBAL_FACT_KINDS`、`db.FACT_SCOPE_KINDS`
- `snapshot().counts.factsByScope` 给出 `{global, session, entity, character}` 分布；`/brain memory` 会打印。
- `/brain reset` 不变（仍然清空整张 `memory_facts`）。

## 5. 明确不做（下一步再看）

- **自动把事实绑到实体**：现在只有 `entity_facts` 承载"关于张三的要点"。要让规则抽取的事实自动
  `scope_kind='entity'`，需要"这句话属于哪个患者"的判定（指代词/上下文），容易造出错归属，
  本版不做——只保留写入 API 和读取过滤，等手机端有明确对象上下文再开。
- **TTL / 保留策略**：`session` 事实会随着会话变多而增长，需要按会话/时间清理（下一版）。
- **事实合并的跨作用域"提升"**：同一句话先在 A 会话出现、后在 B 会话出现，是否提升为 global，
  涉及置信度与冲突解决，留给"记忆巩固"那一层。
