# Phase 5 长期记忆召回架构（设计文档）

- 状态：设计先行（阶段 C）
- 基线：v3.11.4 / Schema 14
- 上级约束：《dsh-brain 工程整改与 Phase 5 架构升级任务书》

## 0. 一句话结论

**长期记忆完整保存、索引可重建、工作记忆只放锚点、召回层可以按锚点继续深入找到原文、上下文构建层只组织不修改记忆。**

Phase 5 **不是**压缩/裁剪/用摘要或向量替代原文的工程；任何索引、摘要、事实、向量、缓存都只是可废弃的派生数据。

## 1. 不变量（实现与测试都必须守住）

1. `memory_turns` 是原始对话的权威存储。原文只追加，不因上下文预算、召回条数、容量配置、索引重建、
   派生失败或工作记忆清空而删除/截断/覆盖。
2. 原始用户文本与助手文本保持原样（`user_text` / `assistant_text` / `at` / `session_id` / `seq` /
   `character_id` 不可被派生流程改写）。
3. 事实、摘要、Episode、Observation、Belief、实体字段、语义关系、索引、嵌入均是派生数据：
   必须带 `character_id`，尽可能带来源 `turn_id` / `episode_id` / 算法与模型名；
   不能替代原始轮次；派生数据可重建，索引损坏不影响原文。
4. 任何召回、上下文组装或 `/brain` 命令的预算都只决定**本轮注入/展示什么**，不删除任何历史。
5. 一个召回结果在无法定位到原文/明确来源时，必须标为“派生/未验证来源”，不得伪装成确定记忆。
6. 角色隔离：所有召回入口先解析当前可信角色（boundary/session/内部 owner scope）；无角色的多角色
   会话拒绝；查询必须按 `character_id` 过滤，跨角色引用/共享知识必须经过既有 grant 检查。
7. 工作记忆是可丢失、可重建的锚点状态；清空工作记忆不得触碰长期记忆表。

## 2. 现有基础（v3.11.4，复用而不推倒）

- 原始轮次：`memory_turns`（含 `character_id`、`session_id`、`seq`、`at`、`user_text`、`assistant_text`）。
- 长期派生：`memory_facts` / `memory_fact_evidence`、`memory_summaries` / `memory_summary_versions`、
  `memory_episodes`、结构化 `episodes`、`entities` / `entity_facts` / `entity_turns`、`observations`、
  `beliefs` / `belief_changes`、`cognitive_profiles` / `cognitive_profile_events`，以及 Phase 4 continuity 表。
- 工作记忆：`wm_state`（已按 `session_id + kind + character_id`）；最近用户文本/冷却/lastRecall 在
  context 服务内按 `session_id + character_id`；access 自适应状态与召回学习权重按角色作用域（v3.11.3/4）。
- 现有召回：`recallOriginals`、`recallEpisodes`、`factsForPrompt`、`recall` 等固定预算的即时召回。
  问题不是“召回算法完全不存在”，而是**缺少可持续深入的入口、锚点、全文索引与原文证据协议**。

## 3. 数据模型（新增均为 additive，不修改原始表）

### 3.1 检索倒排索引 `memory_search_terms`（可重建的派生表）

| 列 | 说明 |
|---|---|
| `character_id` | 角色作用域，必填 |
| `source_type` | `turn` / `fact` / `episode` / `observation` / `belief` / `entity_fact` / `summary` / `continuity` |
| `source_id` | 对应源表主键 |
| `term` | 规范化词项（小写、空白归一、中文 bigram、拉丁词/数字） |
| `weight` | 词项权重（可选，可来自学习权重，但仅作用索引排序） |
| `updated_at` | 更新时间 |

主键 `(character_id, source_type, source_id, term)`；索引 `(term, character_id)`、`(source_type, source_id)`。
原始表仍是唯一真相；索引行只保存指向源表的定位。**删除索引行≠删除记忆**；`rebuildIndex()` 可从源表重建。

SQLite FTS5 若运行库可用，可在同一接口下增加 `memory_search_fts`（content=外部源表）加速全文；
FTS 不可用时回退 `memory_search_terms` 的 `LIKE/term IN` 精确词项查询，不能阻止 Phase 5 工作。

### 3.2 工作记忆锚点 `recall_anchors`（可清空/可重建）

| 列 | 说明 |
|---|---|
| `anchor_id` | 主键 |
| `character_id` / `session_id` | 作用域（不可跨角色） |
| `kind` | `task` / `topic` / `entity` / `episode` / `question` / `recalled_ref` / `inference` / `clue` |
| `key` | 归一化键（词/实体 id/episode id/引用 id） |
| `value_json` | 小结构（标签、线索、置信、来源） |
| `source_turn_id` / `source_episode_id` | 可选原始来源 |
| `created_at` / `updated_at` / `expires_at` | 时间（过期只影响锚点视图，不影响长期记忆） |

锚点不是记忆副本：只保存定位线索与少量当前任务状态；新的会话/角色重建锚点不会损失长期记忆。

### 3.3 召回日志 `memory_recall_events`（可选诊断）

记录 `character_id`、`session_id`、`query_text`、`anchor_id`、`depth`、`cursor`、`result_refs` JSON、
`created_at`。用于可解释性与“召回失败明确报告”；不用于删除任何东西。

### 3.4 证据引用标准

所有召回条目返回统一结构（按需裁剪展示）：

```json
{
  "kind": "turn | fact | episode | observation | belief | entity_fact | summary | continuity",
  "id": "…",
  "characterId": "c-A",
  "derived": true,
  "sourceTurnId": "turn-… | null",
  "sourceTurnIds": ["…"],
  "sourceEpisodeId": "… | null",
  "sessionId": "…",
  "at": "ISO 时间",
  "text": "展示文本/摘要",
  "originalText": "仅 turn：user/assistant 原文",
  "provenance": { "algorithm": "rule|llm", "model": "…", "createdAt": "…" },
  "confidence": 0.5,
  "trust": "verified-original | derived-with-source | derived-unverified"
}
```

- `turn` 的 `trust` 必须为 `verified-original`，`text` 展示原始 `user_text` / `assistant_text`；
- `fact`/`summary`/`episode` 等的 `derived=true`，展示时必须与原文标签分离；
- 无来源的派生记录 `trust=derived-unverified`，不能当作用户原话。

## 4. 工作记忆锚点

### 4.1 状态

锚点集合按 `(character_id, session_id)`：
- `task`：当前任务目标；
- `topic`：当前讨论主题的规范化词项（数量小，带权重/最近时间）；
- `entity`：当前关注实体 id（可来自既有 `wm_state` 焦点）；
- `episode`：当前相关 Episode id；
- `question`：尚未解决的问题；
- `recalled_ref`：已经召回的 memory 引用（kind/id/来源），只当搜索入口；
- `inference`：当前推理状态/待核验假设；
- `clue`：下一步召回线索（词/时间/实体/来源 turn）。

### 4.2 生命周期

- 每轮由当前输入 `userText`、实体解析、最近轮次、`wm_state` 原焦点更新；不复制长文本。
- `clearAnchors(sessionId, characterId)` 只删该作用域的锚点行/内存状态，**不执行任何 memory_turns/
  facts/episodes 等长期表 DELETE**。
- `rebuildAnchors(sessionId, characterId, taskText?)` 可从当前任务/最近原文/焦点实体重建；即使之前所有
  锚点丢失，仍可通过 `recallSearch` 重新找回长期原文。
- 过期/淘汰只影响锚点自身（可重新生成），不允许级联删除记忆。

## 5. 多级召回协议

统一入口（新模块，建议 `src/recall5.js` / memory service 方法）：

### 第一级：线索定位 `locateClues({sessionId, characterId, text, anchor?})`

- 输入：用户文本 + 当前锚点；输出：`terms`（中文 bigram/拉丁词/数字）、`entities`、
  `timeHints`、`episodeHints`、`exactPhrases`、`sourceRefs`。
- 结合工作记忆中的 topics/entities/questions，但所有查询始终带 `character_id`。

### 第二级：关联记忆定位 `recallAssociations({...clues, kinds?, cursor?})`

- 检索方式（可组合）：
  - 关键词/全文：`memory_search_terms` 倒排 + 精确短语 `LIKE` 回退；FTS5 可用时 FTS 优先。
  - 实体：`entity_facts` / `entity_turns` / Episode entities；
  - 时间：`at` 范围 + `session_id`/`seq`；
  - Episode：`memory_episodes` / `episodes`、`episode_events`；
  - 关系：belief/relationship 的来源引用；
  - 角色：所有表 `character_id = 当前角色`；
  - 来源：`source_turn_id` / `source_turn_ids` / evidence 表反查；
  - 语义：可选 embedding 接口（若提供），但**必须**能映射 `source_id` 并回查原文，不能单独当确定证据。
- 输出有序证据引用 + 匹配原因，不在这里把派生结论当原话。

### 第三级：原始证据定位 `resolveEvidence(refs)`

- 根据 `source_turn_id/source_turn_ids` 查 `memory_turns`（同 `character_id`），返回**完整原始
  user_text + assistant_text**、`session_id`、`seq`、`at`。
- `turnId` 必须真实存在且角色一致（v3.9.12 起 Episode turnIds 校验；这里再次强制）。
- `getTurn`/`getTurnContext` 可按 session+seq 取周边轮次形成完整对话上下文。
- 如果引用缺失/跨角色 → 明确 `{ok:false, reason:'source-missing'|'character-mismatch'}`，不静默改结果。

### 第四级：进一步追溯 `expandRecall(ref, {direction, cursor, limit})`

- 支持：
  - `byEntity(entityId)` → 该实体所有 facts/turns/知识（同角色）；
  - `byEpisode(episodeId)` → episode、轮次、相关 observation/belief；
  - `bySource(ref)` → 原始轮次 → 同 session 完整上下文（根据 seq 窗口）；
  - `byBelief(beliefId)` → `belief_changes` 最初形成/变化证据；
  - `byTime(range)` → 同角色该时间段原文；
  - `bySession(sessionId, seqRange)` → 原始上下文。
- 每次 `expand` 都返回新的 `nextCursor` / `hasMore`；**由调用方继续访问**，不是全局固定数量上限。
- `recallLimit`/`turnRecallLimit` 只作为上下文默认注入预算；查询/追溯 API 没有硬性全局上限（按页返回）。

## 6. 召回入口 API（实现目标）

- `recallSearch({sessionId, characterId?, query, modes?, kinds?, limit?, cursor?, anchor?})`
  → `{ok, query, clues, evidence:[…], nextCursor, hasMore}`；失败显式 `{ok:false, reason}`。
- `recallTurn(turnId, {sessionId, characterId})` → 原文；
- `recallTurnContext(turnId, {before,after})` → 原文窗口；
- `recallExpand({ref, direction, cursor, limit, sessionId})` → 深层结果；
- `recallOriginal(query, {sessionId, limit, cursor})` → 只返回原文轮次（绝不用摘要/事实替代）；
- `anchorGet/anchorUpdate/anchorClear/anchorRebuild`。

所有入口内部统一 `scopeFromOptions`/boundary 检查；无明确角色（多角色）→ `{ok:false,reason:'character-required'}`。

## 7. 上下文构建（组织而非处理）

- 现有 `buildContextText` 继续负责把已召回的 facts/episodes/originals 组织成段，受 `maxChars` 限制；
  该预算只裁剪**本轮展示**，不修改 DB。
- Phase 5 上下文构建增加：
  1. 优先标出锚点与来源引用（`[turn:…]` / `[episode:…]`）；
  2. 对派生条目标 `（派生/推断）`，原始条目标 `[原文]`；
  3. 支持 `appendRecall` 追加结果（调用方/工具后续请求），新结果按剩余预算组织；
  4. 上下文变更不写 `memory_turns`/facts/episodes/summary；只记录可选召回事件诊断。
- 找不到足够证据时，上下文或回答明确写“没有找到足够证据”，不得生成虚假原话。
- 例子：“很久以前为什么不采用第二种设计？”：
  1. 线索：设计/第二种/为什么；
  2. 倒排/实体/Episode 命中原讨论；
  3. `resolveEvidence` 返回该轮完整 user/assistant 原文；
  4. 若需理由：expand by episode/session 取前后轮，必要时 by belief 溯最初形成；
  5. 回答带 `[turn:…]` 来源；派生判断与用户原话分栏展示。

## 8. 角色隔离召回

- 每个表带 `character_id`；所有 SQL 查询强制 `character_id = 当前可信角色`。
- `memory_search_terms` 主键首列 `character_id`，避免同名 term 串角色。
- 锚点/召回缓存 key 至少包含 `character_id` + `session_id`。
- 共享知识：只有 `shared_knowledge` 中 recipient 为当前角色且 `status='active'` 且通过 `validateGrant`
  的结果才可召回；来源仍是源角色/源资源，不等于当前角色私有记忆。
- 测试：A/B 相似主题不同原文分别召回；同名实体不越权；角色切换后历史归原角色；
  共享知识无授权不得出现在结果。

## 9. 检索机制组合与语义检索

| 方式 | 数据来源 | 用途 |
|---|---|---|
| 精确文本/短语 | `memory_turns`（`LIKE`/词项）+ 倒排 | 找回用户说过的具体词句 |
| 全文/关键词 | `memory_search_terms` / FTS5（可用时） | 主题/线索召回 |
| 实体 | `entities`/`entity_facts`/`entity_turns` | 以人或项目定位 |
| 时间 | `at` 范围 + session/seq | “去年/某天”类线索 |
| Episode | `memory_episodes`/`episodes` | 一次事件的上下文 |
| 关系 | `beliefs`/`observations`/relations/evidence refs | 观点形成与变化 |
| 来源 | `source_turn_id(s)` / `episode_id` | 派生→原文追溯 |
| 角色 | 所有表的 character_id | 隔离 |
| 语义（可选） | embedding provider（如接入） | 相似含义线索；必须回源验证 |

语义相似度不能替代事实核验：若映射不到 `source_turn_id` 原文，只能标 `derived-unverified`，不能作为确定记忆。

## 10. 索引构建、重建与一致性

- `buildSearchTermsFromTurn(turn)`：增量写该轮的词项（英文/数字 token + 中文 bigram），不删原文。
- 新 turn 入库、Episode/Fact 生成后异步/同步 upsert 索引行；索引失败只记日志，不影响原文保存。
- `rebuildSearchIndex({characterId})`：事务内清空**仅索引表**某角色行，再从 `memory_turns` / 派生表
  重建；可重复执行，结果为纯函数式。
- `verifySearchIndex()` 可比较索引中 turn id 是否仍存在于原始表；缺失的索引可重建，不可反删原文。
- 索引损坏/不存在时：召回可回退直接 `memory_turns` 关键词扫描（有界但分页），或明确报告
  `index-unavailable` 并触发重建；不能静默返回错误记忆。
- 索引有 `schema/index_version` meta；升级时重建，不回滚/删原始表。

## 11. 性能模型

- 常用查询走倒排（`term IN (...)` 或 FTS MATCH），`character_id` 首列；无全表扫描需求。
- 每轮默认注入仍用 `recallLimit`/`turnRecallLimit` 预算；深层追溯按调用方请求分页执行。
- 缓存：锚点、热点索引/词权重可按 `(character_id, session_id)` 缓存；缓存失效只影响性能，
  任何缓存丢失不删除数据。索引重建/角色切换后必须清对应缓存。
- 召回事件日志可限制保留/摘要，但不得以性能为由清长期表。
- 测试指标：大历史（例如 ≥10k 轮）关键词查询不扫描全表/在毫秒级返回（以 `EXPLAIN QUERY PLAN` 或
  timings 断言索引路径）；深层分页只取一页；重建索引幂等；重建后结果与原文一致。

## 12. 失败与降级语义

- 召回失败/索引不可用/来源缺失 → `{ok:false, reason}`，不静默返回空当作“没有记忆”，更不伪造。
- 派生数据缺失（source 缺失）→ 保留但标 `derived-unverified`；不得删除原文。
- 索引重建失败 → 原文仍在，重试/回退扫描；不会清原文。
- LLM 不可用不影响规则召回/原文定位。
- 所有错误进入结构化日志并带 characterId/sessionId/query hash。

## 13. Phase 5 实现里程碑（阶段 D）

1. **D1 原始记忆统一检索入口**：`memory_search_terms` 表 + 索引维护 + `recallSearch` 基础词项/原文。
2. **D2 原文精确定位与上下文窗口**：`recallTurn` / `recallTurnContext` / `resolveEvidence`；
   证据协议、角色校验、测试远期细节召回。
3. **D3 工作记忆锚点**：`recall_anchors` 表 + `anchorGet/Update/Clear/Rebuild`；清空后重新召回测试。
4. **D4 关联记忆与深层追溯**：entity/time/episode/belief expansion、分页 cursor、追加召回。
5. **D5 上下文构建整合**：`buildContextText` 标注来源/原文/派生、appendRecall、证据不足处理。
6. **D6 角色隔离召回**：按角色检索所有层、共享知识 grant；相似经历区分测试。
7. **D7 索引重建/性能**：重建 API、fallback、EXPLAIN/timing 基准、故障注入测试。
8. **D8 报告**：`PHASE5-RECALL-EVIDENCE.md`、`FINAL-ACCEPTANCE.md` 并固定最终 Commit/Tag/版本/Schema。

## 14. 验收测试场景映射（任务书第九节）

- 远期细节：多轮会话中某具体原话/日期/决策/观点变化 → `recallOriginal` 与 `recallExpand` 返回源 turn。
- 工作记忆重建：建锚点 → clear → 根据任务重建 → 召回与清空前同一原文集合。
- 首次不足后继续召回：返回 `nextCursor`/`hasMore`，二次查询/expand 找到之前未展示的原文。
- 相似经历区分：Episode/实体/时间过滤，不能把 A 事件事实用于 B 事件。
- 角色隔离：A/B 相似主题各召回自己的；同名实体不越权；无 grant 共享不可见。
- 原文/派生区分：查询原文只返回 `memory_turns` 原文；摘要/事实带 derived 标识，不能替代原话。

## 15. 不做什么

- 不以压缩/删除旧轮次/降低事实数量作为召回优化；
- 不把向量/摘要作为真相表；
- 不让上下文预算成为长期记忆裁剪依据；
- 不声称同进程外部插件可见的原始 `ctx.get('brain*')` 已 Host 级隔离（见 `SECURITY-BOUNDARY.md`）。
