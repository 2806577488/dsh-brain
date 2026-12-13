# DESIGN：Phase 1 认知隔离（schema 14）

**状态：** 已实现（v2.5.0）
**最高约束：** 认知隔离，实体连续。任何召回率、自动整理、容量优化都不得凌驾于角色记忆安全边界之上。

---

## 1. 目标与非目标

**目标（架构文档 §12 Phase 1）**

1. 角色之间不读彼此的私人记忆（事实 / 情节 / 原文 / 情绪 / 人格 / 实体）。
2. 同一角色跨会话连续。
3. 并发请求不串 `session` / `character` 上下文。
4. 修掉 P1 六项：淘汰隔离、pending 顺序、请求级上下文、缺角色回退、查询边界、初始化失败。

**非目标（后续 Phase）**

- `memory_assertions` / `memory_observations` / `memory_access_grants` / `episode_participants` /
  `character_relationships` / `entity_aliases` 新表；
- 实体状态机、Case Manager、FTS5/向量、记忆生命周期状态机、跨角色授权 UI。

**Phase 1 不建授权表（决策 D4）**：先把"默认不可见"做对；`boundary.grantFilter()` 预留扩展点，
未来只允许在私有边界之上增加可撤销、可审计的授权。

---

## 2. 两个模块的严格分工

| 模块 | 职责 | 明确不负责 |
|---|---|---|
| `src/access.js` | 检索相关性打分（rec / rel / imp / goal / mood + 曝光惩罚），回答"先给哪条" | 能不能读 |
| `src/boundary.js` | 访问权限判定，回答"属于哪个认知空间、能不能读/写" | 排序、配额 |

两者不得互相调用。任何检索优化都不得绕过边界。

---

## 3. 身份策略（决策 D1）

`identityPolicy: 'auto' | 'self-fallback' | 'deny'`（默认 `auto`）。

`auto` 的判定：

- **单角色部署**（`characters ≤ 1` 且没有非 `self` 的 `session_character` 绑定）
  → 无绑定会话回退 `self`，模式 `degraded`，日志与 `/brain health` 可见；
- **多角色部署** → 无绑定会话 `denied`，只允许 U 层共享字段（`user_profile` 白名单）。

硬规则：

1. 绝不回退到"最近活动会话"或其他会话的绑定；
2. `sessionId` 缺失即 `denied`；
3. 无法确定归属的数据只进 `memory_quarantine`；
4. 显式绑定（`memory.setCharacter`）是唯一入口。

`auto` 判定在每次请求时按库内事实计算（角色卡数 + 非 self 绑定数），支持运行中从单角色切到多角色。

---

## 4. 访问上下文

```text
RequestContext = {
  mode: 'bound' | 'degraded' | 'denied',
  sessionId, characterId, spaceId,
  policy, reason, permissions, degraded
}
```

- `spaceId = "space:" + characterId`（1:1 派生，不另存）；
- `boundaryResult(ctx)` 是读取的**唯一凭据**，返回显式联合类型，不返回 SQL 片段或 `null`：

  ```ts
  type BoundaryResult =
    | { allowed: true; characterId: string; spaceId: string; mode: string; degraded: boolean }
    | { allowed: false; reason: string }
  ```

  调用方必须先检查 `allowed`：`true` 时用 `characterId` 过滤；`false` 时返回空结果。
  这样"权限不足"与"不需要过滤"在类型上不可混淆，杜绝把 `null` 当成全库查询。

**写路径**同样过边界：`rememberTurn` / `applyFacts` / `rememberEpisode` / `recordExperience`
在 `denied` 时写入隔离区并记录 `memory-write-denied`，不落任何角色表。

---

## 5. 数据模型（schema 14）

新增：

```sql
cognitive_spaces(id PK, owner_character_id UNIQUE, memory_policy, created_at)
memory_quarantine(id PK, source_table, source_id, payload, reason, schema_from, created_at)
```

改造：

```sql
mood_state(character_id, side, ..., PRIMARY KEY(character_id, side))
mood_history(..., character_id ...)
persona_traits(character_id, side, trait, ..., PRIMARY KEY(character_id, side, trait))
persona_baseline(character_id, side, trait, ..., PRIMARY KEY(character_id, side, trait))
memory_summaries(character_id, side, ..., PRIMARY KEY(character_id, side))
```

说明：

- 现有记忆表的 `character_id` 就是架构文档里的 `owner_character_id`，**不新增重复列**；
- `cognitive_spaces` 只做权威映射与迁移落点，不复制数据；
- `memory_facts` 的唯一键为 `UNIQUE(character_id, side, scope_kind, scope_id, norm)`：
  不同角色写同一作用域、同一文本时各自保留（v2.5.1 修复跨角色静默吞事实）；
- 运行时注入反馈（`markFactsInjected` / `observeFactFeedback`）与临时用户文本
  （`recentUserBySession`）同样按 `sessionId + characterId` 隔离；
- **运行时新写入必须显式提供 `character_id`**：新库的表定义没有默认值，缺角色时
  `insertFactRow` / `mergeIntoDb` 拒绝写入并记录 `fact-missing-character`；
  多角色部署缺绑定的写入进隔离区，不会被数据库默认值接管；
- 旧库补列（`ensureColumn`）仍带 `DEFAULT 'self'`，只用于让历史行可读，**不是运行时的身份判断**；
  向后兼容由代码适配层负责（单角色部署的 legacy 调用显式回退并记录
  `fact-legacy-self-fallback` / `episode-legacy-self-fallback`）；
- 滚动摘要（`memory_summaries`）同样是私人记忆，按角色存储；旧表由幂等补迁移处理。

---

## 6. 容量（决策 D2）

- `maxFactsPerSide`：**按 `character_id` 独立计算**，淘汰只发生在当前角色的池子里；
- `maxFactsTotal`（默认 0 = 关）：每侧全局硬上限。达到时只拒绝当前角色的**新插入**
  （合并仍允许），绝不跨角色淘汰；
- 插入被 `UNIQUE` 忽略时，回查与合并都带 `character_id`，避免跨角色误合并。

---

## 7. 请求级上下文（P1-3 / P1-4）

- 删除模块级 `activeSessionId`、全局 `latestUserText`、全局 `recallState` / `lastRecall`；
- `systemPrompt.section.text` 改为 `(context) => sectionText(context.session.id)`；
- 冷却状态与最近注入统计按 **`sessionId + characterId`** 隔离（上限 128，LRU）：
  同一会话切角色后不继承旧角色的冷却与上下文；
- 待归因注入也按 `sessionId + characterId` 定位，切角色后旧角色的 pending 直接丢弃；
- `queryTextFor` / `recentTextsFor` 只读本会话（DB 查询也带 `session_id`），无会话返回空。

---

## 8. 采集持久化顺序（P1-2）

助手消息分支：

1. 构造 turn；
2. `onTurn(turn)`（同步落库）；
3. 成功 → `dropPending` + 推进 `lastSeq`；
4. 失败 → 保留 pending、**不推进** `lastSeq`，记 `collect-turn-failed`，下一条事件或重启后重放。

用户消息分支：`setPending` 失败不推进水位（`collect-pending-not-persisted`），宁可重放也不丢原话。

**重放幂等**：turn id 对同一 `(sessionId, seq)` 是确定性的
（`turn-<sessionId>-<seq>`），写入使用 `INSERT OR IGNORE` 并受 `UNIQUE(session_id, seq)` 约束；
重放只会得到 `inserted: 0`，不会重复写入。落库与关系事实/裁剪在同一事务内。

---

## 9. 健康与 fail-closed（决策 D3）

- 各层提供 `health()`：`ok | degraded | unavailable` + `reasons`；
- `init` 失败仍加载插件（fail-soft），但不订阅采集、不读写角色记忆；
- 记忆层不可用时 `boundaryFor()` 返回 `denied`，上下文层不注入，命令返回空结果；
- v14 迁移失败：`schema_version` 停在 13，写 `schema_migration_failed=14`，下次打开重试；
  本次运行按 degraded 处理；
- `/brain health` 展示 schema、身份策略、隔离区条数、各层状态与本会话边界。

---

## 10. 迁移策略（13 → 14）

| 数据 | 单角色部署 | 多角色部署 |
|---|---|---|
| `mood_state / mood_history / persona_*` | 归 `self`（连续性） | 全部进 `memory_quarantine`，不继承 |
| `memory_summaries`（摘要） | 归 `self` | 进隔离区（含私人内容，不继承） |
| 残留 `memory_facts.scope_kind='global'` | 进隔离区（本就不再注入） | 进隔离区 |
| 空 `character_id` 行 | 进隔离区 | 进隔离区 |
| `cognitive_spaces` | `characters` + `session_character` 中出现的角色 | 同左 |

判定多角色：`characters > 1` 或存在非 `self` 的 `session_character` 绑定。
迁移幂等；任何失败回滚并保留旧版本号。

---

## 11. 测试映射

`test/phase1.test.mjs`（20 项）：

| # | 覆盖 |
|---|---|
| 1–2 | 边界模式 / auto 策略 |
| 3 | A 写满只淘汰 A |
| 4 | 全局上限只拒绝当前角色 |
| 5–6 | 绑定会话互不可见；未绑定 fail-closed |
| 7 | 原文检索边界 |
| 8 | 注入冷却按会话隔离 |
| 9–10 | 情绪 / 人格按角色隔离 |
| 11–12 | 13→14 迁移（单角色连续 / 多角色隔离） |
| 13 | init 失败 health=unavailable + `/brain health` |
| 14 | 采集落库失败保留 pending |
| 15 | `/brain memory <关键词>`：A 能搜到、B 搜不到、未绑定拒绝 |
| 16 | 情节检索与摘要按角色隔离 |
| 17 | 未绑定会话原文检索 fail-closed |
| 18 | 多角色缺绑定写入进隔离区（不被 DEFAULT self 接管） |
| 19 | 同一会话切角色不继承旧角色上下文/冷却 |
| 20 | 同 `(session,seq)` 重放幂等（稳定 id，只写一条） |

原有 16 个测试入口全部保留；`test/isolation.test.mjs` 的 20 项不变（仅版本号断言更新为 14）。

---

## 12. Phase 2 扩展点

- `memory_assertions` 建议先作为 `memory_facts` 的版本视图实现，避免三套事实存储；
- `entity_aliases` 先替换 `entities.aliases` 文本列，再加 `confidence/status`；
- 授权：`boundary.grantFilter()` 返回额外 SQL 片段；必须可撤销、可审计，且不得放宽私有边界；
- 实体状态机：在 `entities` 上加 `status` 与 `confidence`，默认 `candidate`，不自动合并。
