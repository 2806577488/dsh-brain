# Phase 4.1 独立架构复核报告（Continuity Record）

**审查对象：** `dsh-brain-main` v3.5.0（commit `7a06cf5`）
**依据：** [`docs/PHASE4-continuity.md`](../docs/PHASE4-continuity.md)、[`docs/ARCHITECTURE-unified.md`](../docs/ARCHITECTURE-unified.md) §2/§3/§6/§7
**审查人：** 独立架构审查（不修改源码）
**审查方式：** 文档条款 → 代码事实 → 直接查 SQLite 实际行（`_review/verify-phase4.mjs`，30 个探针）
**日期：** 2026-12-14

---

## 0. 结论

**不通过（BLOCK）**：Phase 4.1 的数据模型骨架与状态机实现质量可用，但存在 **3 项阻塞缺陷**（跨角色越权写、`reset` 不清连续性数据、一轮多事项静默丢弃）和 **4 项契约缺失**（状态历史缺 actor/source、`completed_at` 语义破坏、摘要无重建入口、Record Relation 未上服务面）。修复或明确降级后再复评。

| 维度 | 判定 | 说明 |
|---|---|---|
| 表结构/字段/约束（§3、§10.1） | **基本通过** | 五表齐备、全部带 `character_id`、关联表无正文列、两个部分唯一索引真实存在（V01/V02/V03） |
| Record 生命周期（§5、§10.3） | **部分通过** | 迁移可用、re-open 保留历史；但 `completed_at` 在归档时被清空（P4-04） |
| 幂等（§10.4） | **不通过** | 摘要不覆盖 ✓，但幂等键用「轮次」导致一轮多事项被吞（P4-03） |
| memory 接线 / Boundary（§8、ARCHITECTURE §3） | **不通过** | 读取路径正确 fail-closed，但两个 link 方法的参数展开可被 `options` 覆盖角色（P4-01） |
| 只引用不复制（§2、§6、§7） | **通过（有张力）** | 关联表只存 id，正文仍在 Phase 2 表；`timeline.summary` 是 500 字自由文本（P4-13） |
| 受控降级（§4） | **部分通过** | 未知 domain/非法状态不抛错；但原始 `domain_key` 被不可逆丢弃（P4-08） |
| 与 Phase 2/3 边界（§1、§8） | **通过** | 未新建 Entity/Episode/Observation/Belief，未改 `SCHEMA_VERSION` |
| 缺失范围 vs 4.2–4.4（§10） | **无法验收** | 4.2/4.3/4.4 的边界无任何文档；§10.7 漏 Record Resolver 且与 §10 自相矛盾 |
| 测试覆盖（§10.6） | **不足** | 10/10 通过，但 12 个关键场景无覆盖（见 §5） |

**运行结果（本机实测）**

- `node test/phase4-1.test.mjs` → `phase4-1: 10 passed`（10/10）
- 全量 `test/*.mjs` → **33/33 PASS**（access、access-auto、access-shadow、case、character、competence、confidence、e2e、entity、felt、felt-regression、fixes、isolation、mood-fix-check、phase1、phase2-1…5、phase3-1…6、phase3-public、phase3-spec、phase4-1、review-followup、role、scope、smoke）
- `node _review/verify-phase4.mjs` → 30 个探针全部执行，0 个探针异常

**文档口径校正：** `CHANGELOG.md:9` 与 `docs/PHASE4-continuity.md:120` 写「全量 32 个入口通过」，实际 `test/` 下为 **33** 个 `.mjs`（P4-23）。

---

## 1. 缺陷清单

严重度：**S1 阻塞**（越权/数据丢失/契约破口，必须修）· **S2 重要**（设计条款未落实，必须修或降级声明）· **S3 健壮性**（潜在缺陷/不一致）· **S4 文档**。

### S1 阻塞

#### P4-01（S1）`continuityLinkEntity` / `continuityLinkEpisode` 的参数展开可被 `options.characterId` 覆盖角色 → A 会话写进 B 空间

- **条款：** ARCHITECTURE §3「读取必须经过 Boundary Engine」「多角色 fail-closed」；§8 Phase 1 贯穿；PHASE4 §9「A 的 Record/Decision/Action 不被 B 默认读取」。
- **代码：** [`src/memory.js:4548`](../src/memory.js) `store.linkEntity(..., { characterId, ...options })`；[`src/memory.js:4556`](../src/memory.js) `store.linkEpisode(..., { characterId, ...options })`。
  `characterId` 由 `entityCharacterOf(options)` 用 Boundary 解析，随后 `...options` 在后展开，把调用方传入的 `characterId` **覆盖**到 store 调用里。
- **实测（V23/V24）：**
  - 攻击前 B 空间关联行 = 0；`memory.continuityLinkEntity('rec-B', <B的实体>, { sessionId: 'sA', characterId: 'c-B' })` 返回 `true`；DB 出现 `{character_id:'c-B', record_id:'rec-B', entity_id:'ent-rev-c-B-2'}`。
  - `continuityLinkEpisode` 同样返回 `true`，DB 出现 `{character_id:'c-B', record_id:'rec-B', episode_id:'ep-…'}`。
  - 即：**会话绑定 c-A 的调用方在 c-B 空间建立了关联行**。
- **对照：** 同层 Phase 2 写法 `episodeLinkEntity`（[`src/memory.js:3872`](../src/memory.js)）用 `{ ...options, characterId }`（`characterId` 在后），V25 实测跨角色被拒。`entityCharacterOf` 的 `sessionId` 分支也不做 `characterId` 一致性校验（对比 `scopeFromOptions` 的 [`src/memory.js:1224-1230`](../src/memory.js) 会校验）。
- **影响：** Phase 1 边界契约的**实际破口**。攻击面虽需构造 `record_id`（角色内唯一 id），但一旦同 id 存在（如两角色都用了自动生成的同名事项、或 id 可预测/被复用），可写任意关联与时间线。属于「模型提示词之外但服务面可绕过」的权限缺陷，与 Phase 3 H1 修复（伪 boundary 被拒）同一等级。
- **修复：** `{ characterId, ...options }` → `{ ...options, characterId }`（两处）；并在 `entityCharacterOf` 的 `sessionId` 分支补上「同时给 `characterId` 且不一致 → 拒绝」（与 `scopeFromOptions` 对齐）。

#### P4-02（S1）`memory.reset` 不清空 continuity 五表 —— 「忘掉一切」后事项/关系/时间线仍在

- **条款：** Phase 1 角色契约 + `v2.3.1 M2` / `v3.3.9 C17` / `v3.3.2 M7` 的既有约定（reset 清记忆域全部表）；PHASE4 §8。
- **代码：** [`src/memory.js:3454-3513`](../src/memory.js) 的 `reset()` 事务内删除了 40+ 张表，**没有** `continuity_records` / `continuity_record_entities` / `continuity_record_episodes` / `continuity_relations` / `continuity_timeline`；`continuityRegistry` 也未置空（[`src/memory.js:3518-3524`](../src/memory.js) 其它 registry 都置 null）。
- **实测（V28）：** 重置前 `{records:10, entities:3, episodes:2, relations:1, timeline:0, episodesTable:3, entitiesTable:2}` → `memory.reset({backup:false})` → 重置后 `{records:10, entities:3, episodes:2, relations:1, timeline:0, episodesTable:0, entitiesTable:0}`。Phase 2/3 表全部清空，**continuity 数据 100% 残留**。
- **影响：** `/brain reset confirm` 是用户可见的「忘掉一切」契约。事项标题、描述、摘要、关系与时间线都是可读的个人数据，残留即违约；且与 Phase 3.6 M7（reset 清理共享评估表）同类问题重复出现。
- **修复：** 在 reset 事务内补 5 行 `DELETE FROM`，并把 `continuityRegistry = null`。

#### P4-03（S1）一轮多事项被静默丢弃，且把第二个事项「绑定」到第一个 —— 正是 §5 禁止的默认绑定

- **条款：** §9「多事项并行不串线」；§7「多事项消息分别加载、保留边界」；§5「证据不足时保留候选或普通记忆，**不允许默认绑定最近事项**」。
- **代码：** [`src/continuity.js:119`](../src/continuity.js) `CREATE UNIQUE INDEX idx_continuity_records_source ON continuity_records(character_id, source_turn_id) WHERE source_turn_id IS NOT NULL`；[`src/continuity.js:459-462`](../src/continuity.js) 建记录前按轮次查既有并直接返回。
- **实测（V04）：**
  ```
  continuityCreate({recordId:'rec-multi-a', title:'事项 A', sourceTurnId:'turn-multi'}) → rec-multi-a
  continuityCreate({recordId:'rec-multi-b', title:'事项 B', sourceTurnId:'turn-multi'}) → rec-multi-a  ← 期望 rec-multi-b
  DB: SELECT ... WHERE source_turn_id='turn-multi' → 1 行
  ```
  第二个事项既没有建行、也没有错误返回、也没有日志；调用方拿到第一条记录会认为「B 的事项」已创建。
- **影响：** 数据静默丢失 + 错误归属。真实对话「明天要交报告，另外下周三要体检」这种一轮两事项是常态，恰好是 §9 要验收的场景。测试 `test/phase4-1.test.mjs` #5 用**不同**轮次建两个事项，未覆盖此路径。
- **修复（二选一，并写清契约）：**
  1. 幂等键改为 `(character_id, source_turn_id, 事项指纹)`（`recordId` 或 `record_type+标题归一`），允许一轮多 Record；
  2. 保留一轮一 Record，但第二个**显式拒绝**：`{ ok:false, reason:'turn-already-bound', existing }`，并写 `continuity-turn-bound` 日志——绝不允许静默返回别的记录。

### S2 重要（设计条款未落实）

#### P4-04（S2）`completed → archived` 清空 `completed_at`，破坏 §3 字段语义

- **条款：** §3 `completed_at` 是「完成时间」，为持久事实；§10.3 只规定「re-open 时清空」。
- **代码：** [`src/continuity.js:547`](../src/continuity.js) `const completedAt = target === 'completed' ? at : null` —— 任何非 `completed` 目标都写成 `NULL`，包括 `archived`。
- **实测（V05）：** `completed` 行 `{status:'completed', completed_at:'2026-12-13T21:24:41.130Z', version:3}` → `archived` 后 `{status:'archived', completed_at:null, version:4}`。
- **影响：** 归档即丢失「什么时候完成的」；历史只在 timeline 的自由文本里，无法按 `completed_at` 做统计/检索（未来 Composer 选「最近完成事项」会缺数据）。
- **修复：** 仅当 `target === 'active'`（re-open）时置 `NULL`；`completed`/`archived` 都保留（`archived` 用当前值，`completed` 用 `at`）。

#### P4-05（S2）memory 层不转发 `actor` / `sourceTurnId` 到状态迁移，`options.source` 是死参数

- **条款：** §5「所有状态变化写历史（old/new/reason/**actor**/**source**/at）」；§6「模型推断必须保留来源」。
- **代码：** [`src/memory.js:4536-4540`](../src/memory.js) 只转发 `reason` 与 `source`；`source` 在 store 侧 `updateStatus` 的解构里**不存在**（[`src/continuity.js:531`](../src/continuity.js) 只认 `reason/actor/sourceTurnId`），因此是死参数。`actor` 根本没被转发。
- **实测（V14）：** `continuityUpdateStatus('rec-other','active',{actor:'user', sourceTurnId:'turn-actor-1'})` → DB `{actor:'system', source_turn_id:null, summary:'candidate → active (开始)'}`。V07 进一步显示该 Record 的**所有** `status_changed` 行 `source_turn_id` 都是 `NULL`。
- **影响：** 状态变化无法追溯「谁改的、哪一轮改的」，与 §5 明文要求不符；与 `created` 事件（能落 `turn-p4-1`，V07）不一致。
- **修复：** memory 层改成显式字段挑选 `{ characterId, reason: options.reason, actor: options.actor, sourceTurnId: options.sourceTurnId }`，删掉 `source`。

#### P4-06（S2）状态历史没有结构化的 old/new/source 列，只有拼接文本

- **条款：** §5「所有状态变化写历史（old/new/reason/actor/source/at）」。
- **代码：** [`src/continuity.js:550-560`](../src/continuity.js) 把 `old → new (reason)` 塞进 `timeline.summary`，`ref_type='status'`、`ref_id=新状态`。
- **实测（V07）：** `{event_type:'status_changed', summary:'candidate → active (开工)', ref_type:'status', ref_id:'active', actor:'system', source_turn_id:null}`。
- **影响：** old 状态不可按列查询（「哪些事项从 paused 恢复过」只能 LIKE 文本）；`reason` 与文本混在一起，`(` `)` 会让解析不可靠。可接受的最小修复是新增 `ref_old`/`reason` 列或在 `continuity_records` 旁建状态历史表；至少应在文档里明确「以文本承载」。
- **修复：** 视 4.2 规划决定：要么给 `continuity_timeline` 加 `from_value`/`to_value`/`reason`，要么明确写进 §10 作为已知限制。

#### P4-07（S2）不存在更新 `summary/description/title` 的入口，「摘要可重建」无实现路径

- **条款：** §3「摘要为派生数据，**可重建**；不能作为唯一事实源」；§6「摘要重建失败不影响原始知识/时间线」。
- **代码：** store 暴露 12 个方法，memory 暴露 7 个；**没有任何** update/patch/setSummary（V17）。
- **实测（V17/V19）：** `store层API = [addRelation, addTimelineEvent, createRecord, getRecord, linkEntity, linkEpisode, listEntities, listEpisodes, listRecords, listRelations, listTimeline, updateStatus]`；`continuityCreate({recordId:'rec-life', title:'想改标题', sourceTurnId:'turn-later'})` 直接返回既有记录，`title`/`updated_at` 均未变（`updated_at` 仍是首次时间）。
- **影响：** 文档承诺的「摘要可重建」在 4.1 无法执行；同时意味着事项**不能被续写**（新信息只能追加 timeline note，不能更新标题/摘要/截止时间），这与「持续追踪事项」的核心目标冲突。
- **修复：** 增加 `updateRecordMeta(recordId, { summary?, description?, title?, dueAt? }, { characterId, actor, sourceTurnId })`，写 `meta_updated` 时间线事件、不新增行、保留旧值于事件里；或在 §10 明确「4.1 不支持更新，摘要重建属 4.2」并删掉误导表述。

#### P4-08（S2）未知 `domain_key` 降级时把原值不可逆丢弃

- **条款：** §4「未知 domain/schema 失败必须受控降级，不影响基础记忆」；§9「未知领域/错误 extension 不破坏核心」。
- **代码：** [`src/continuity.js:145`](../src/continuity.js) `normalizeDomain` 压成 `general_event`；[`src/continuity.js:473-476`](../src/continuity.js) 只写日志。
- **实测（V13）：** 入参 `domainKey:'healthcare_xyz'` → 返回 `general_event`，DB `domain_key='general_event'`，**DB 中没有列保存原值**（`原始domain是否保留: false`）。
- **影响：** 一旦 4.2 引入 Domain Registry，历史上被压成 `general_event` 的事项无法回填到正确领域（医疗事项与普通事件不可区分）。降级本身合规，但丢原始值是设计缺口。
- **修复：** 加 `raw_domain_key`（或 `domain_meta` JSON，记录 `{requested, reason}`），降级只影响「现行处理」，不影响「原始证据」。

### S3 健壮性 / 一致性

#### P4-09（S3）`continuityList` 不转发 `recordType`

- **代码：** [`src/memory.js:4528`](../src/memory.js) 只传 `status/domainKey/limit`；store 的 `listRecords` 支持 `recordType`（[`src/continuity.js:417-420`](../src/continuity.js)）。
- **实测（V15）：** `continuityList({recordType:'绝对不存在的类型'})` 返回 **7** 条（=全部），直接调 store 过滤返回 **0**。
- **影响：** 服务面能力与 store 不对称，调用方会被静默忽略过滤条件（与 §7「按需加载」相悖）。
- **修复：** 转发 `recordType`。

#### P4-10（S3）fail-closed 返回形状在 memory 层不一致

- **实测（V16）：** `continuityGet` → `null`；`continuityUpdateStatus`（缺记录/非法状态）→ `{ok:false, reason}`；`continuityLinkEntity`（缺记录）→ `false`；`continuityTimeline` → `[]`。而 store 侧 `linkEntity` 正常返回 `boolean`、`updateStatus` 返回 `{ok,…}`。
- **影响：** 同一族 API 的错误契约不统一，调用方（未来 Composer/Resolver）必须记住 4 种形状；`continuityLinkEntity` 在「被拒绝」与「已存在」之间无法区分（都是 `false`）。
- **修复：** 统一为 `{ ok, reason?, changed? }` 或统一 null/[]；至少给 `linkEntity` 增加 `{ inserted, reason }`。

#### P4-11（S3）Record Relation 已实现但未上服务面

- **条款：** §2 对象表含 Record Relation；§7 上下文顺序含「事项关系」；§9 关系可追溯。
- **实测（V12）：** `memory` 没有 `continuityAddRelation/continuityListRelations`（`[]`）；直接用 store 可建关系，DB 行 `{relation_id:'crrel-…', from:'rec-life', to:'rec-other', relation_type:'depends_on'}`，`from` 侧 timeline 有 `relation_added`。
- **影响：** 4.1 的「事项关系」只能被测试通过私有 store 实例使用，插件消费方拿不到；§7 的「事项关系」加载无法实现。
- **修复：** 补两个服务方法（或明确写「4.2」并删除 §2/§7 的 4.1 暗示）。

#### P4-12（S3）`listEntities/listEpisodes/listRelations/addTimelineEvent` 未上服务面

- **实测（V17/V26）：** memory 暴露 7 个 `continuity*`；`含listEntities:false`、`含listRelations:false`。
- **影响：** 无法从服务面验证「关联了什么」；`addTimelineEvent` 缺失使事项无法记录非实体事件（如决策/风险/结果），而 §6 的知识类型正需要这类事件。
- **修复：** 一并补齐，或在 §10.2 明确标注「内部 API，4.2 上服务面」。

#### P4-13（S3）`timeline.summary` 是 500 字自由文本，且 `created` 事件复制 `title` —— 与「Timeline 不是第二套事实库」有张力

- **条款：** §7「Timeline 只是 Episode/事项状态/决策/Action 的索引视图」；ARCHITECTURE §2 Timeline「不成为第二套事实库」；§10.1「时间线只存事件类型 + 资源 id + 来源轮次」。
- **代码：** [`src/continuity.js:109`](../src/continuity.js) `summary TEXT NOT NULL DEFAULT ''`；[`src/continuity.js:383`](../src/continuity.js) `oneLine(summary, 500)`；[`src/continuity.js:504-506`](../src/continuity.js) `created` 事件 `summary: cleanTitle`。
- **实测（V20）：** 自定义 `note` 事件写入 500 字符（截断到 500）；`created` 事件 `summary='生命周期事项'`（= title）。
- **影响：** 表结构允许把任意正文（含未来 Observation/Belief 内容）写进 timeline；`addTimelineEvent` 若被模型驱动使用，timeline 会成为第二套事实库。文档 §10.1 的描述与表结构不符。
- **修复：** `addTimelineEvent` 的 `summary` 改为「事件说明 ≤120 字、禁止承载事实正文」，或把 timeline 改为 `event_type + ref_type/ref_id + payload_ref`（引用而非文本）；文档同步。

#### P4-14（S3）`title` 为空串时不回退 `description`，memory 层静默返回 `null`

- **代码：** [`src/continuity.js:464`](../src/continuity.js) `oneLine(title ?? description ?? summary, 200)` —— `''` 会短路 `??`。
- **实测（V09）：** `continuityCreate({title:'', description:'只有描述没有标题'})` → 返回 `null`，DB 无行。
- **影响：** 调用方以为「创建成功」（有标题+描述），实际什么都没建，无日志。与 §10.5「受控降级、不破坏核心」取向不符（这里既没降级也没报错）。
- **修复：** `oneLine(title, 200) || oneLine(description, 200) || oneLine(summary, 200)`；空标题且无兜底时写 `continuity-create-rejected` 日志。

#### P4-15（S3）关系只在 `from` 侧写时间线

- **代码：** [`src/continuity.js:699-708`](../src/continuity.js) 只对 `fromRecordId` 追加 `relation_added`。
- **实测（V12）：** `listTimeline('rec-other')` 看不到「被 depends_on」的事件，只有 `listRelations` 能查到。
- **影响：** 事项发展索引不对称；依赖方的时间线缺失「被依赖/被阻塞」的历史（若 §7 只读 timeline 就会漏掉）。
- **修复：** 两侧都写（事件类型区分 `relation_added` / `relation_received`），或明确「关系只挂在发起侧」并写进文档。

#### P4-16（S3）幂等不更新：重复关联无法修正 `confidence/source/role`；同 `recordId` 无法续写

- **代码：** `INSERT OR IGNORE`（[`src/continuity.js:176-179`](../src/continuity.js)、[`src/continuity.js:187-190`](../src/continuity.js)）与 `createRecord` 的「已存在直接返回」。
- **实测：** V10 首次 `{role:'subject', source:'llm'}`，重复 `linkEntity` 返回 `false` 且行不变；V19 同 `recordId` 第二次调用 `title` 不变。
- **影响：** 置信度只能取第一次；后续 LLM 推断更准也无法升级（§6「模型推断必须保留来源」需要可修正的来源）。
- **修复：** 重复关联时允许更新 `confidence/source`（写 `link_updated` 事件），或提供显式 `relinkEntity`。

#### P4-17（S3）表是懒创建的：插件启动后不存在 continuity 表

- **实测（V00）：** `memoryPlugin.apply()` 之后 `continuity%` 表数 = **0**；首次调用 `continuityCreate` 之后 = **5**。
- **代码：** 建表在 `createContinuityStore` 内（[`src/continuity.js:153-154`](../src/continuity.js)），而 store 懒创建（[`src/memory.js:1041-1047`](../src/memory.js)）。
- **影响：** 任何在「首次 continuity 调用之前」直接读库的消费者（导出工具、诊断、`tools/verify-*.mjs`、备份统计、将来的 UI）会 `no such table`；`reset` 与建表生命周期也不对称（P4-02）。文档 §10.1 把「store 创建时建表」写成事实，但未提示「store 何时创建」。
- **修复：** 在 `memory.init()` / `ensureSchema` 后主动 `createContinuityStore({db})` 一次（保持 schema 版本不变，只提前建表），或让 reset/诊断走 `tableExists` 守卫。

#### P4-18（S3）`withTx` 用裸 `BEGIN IMMEDIATE`，不登记 `handle.inTransaction` —— 反向嵌套会抛错

- **代码：** [`src/continuity.js:238-260`](../src/continuity.js) vs [`src/db.js:1885-1902`](../src/db.js) 的 `runTransaction`（依赖 `handle.inTransaction`）。
- **实测（V18，安全方向）：** 外层 `db.exec('BEGIN IMMEDIATE')` 内调用 `continuityCreate` → 返回记录、外层 `ROLLBACK` 后行数 0，说明「加入外层事务」成立。
- **潜在缺陷：** 若将来在 continuity 的 `withTx` 内部调用 `handle.transaction()`（或任何走 `runTransaction` 的 memory 方法），`runTransaction` 看到 `inTransaction=false` 会再 `BEGIN` → 抛 `cannot start a transaction within a transaction`。当前调用方向不会发生，属潜伏问题。
- **修复：** `withTx` 改用 `handle.transaction(fn)`（需把 handle 注入 store），或让 store 接收 `transaction` 包装器而不是裸 db。

#### P4-19（S3）状态机宽于文档图示：允许 `candidate → archived`

- **代码：** [`src/continuity.js:41`](../src/continuity.js) `candidate: ['active', 'archived']`；文档 §10.3 图中 `candidate` 只有 `→ active`（[`docs/PHASE4-continuity.md:167-174`](../docs/PHASE4-continuity.md)）。
- **影响：** 契约不一致；`candidate → archived` 不写 `completed_at`（合理），但文档没这条边，测试也没覆盖（P4 测试只测 `active → candidate` 被拒）。
- **修复：** 二选一：删掉 `candidate → archived`，或补进 §10.3 图与测试矩阵。

#### P4-20（S3）`options.priority` 无范围、`recordId/due_at/started_at` 无格式校验

- **代码：** `priority` 直接 `Math.trunc`（[`src/continuity.js:479`](../src/continuity.js)）；`dueAt/startedAt` 用 `cleanId` 后原样入库（[`src/continuity.js:493-494`](../src/continuity.js)）；`recordId` 原样使用（[`src/continuity.js:467`](../src/continuity.js)）。
- **影响：** 任意字符串时间戳会污染未来「到期/排序」逻辑；负优先级/超大数无约束。
- **修复：** 时间戳做 ISO 校验（失败降级 `null` 并记日志）；`priority` 夹到 `[-5, 5]` 或 `[0, 10]`；`recordId` 限字符集与长度。

### S4 文档缺陷

#### P4-21（S4）`docs/PHASE4-continuity.md` 自相矛盾：§10 说「已通过 memory service 暴露」，§10.7 说「memory.js 尚未暴露 `continuity*`」

- **位置：** [`docs/PHASE4-continuity.md:115-120`](../docs/PHASE4-continuity.md)（§10「当前实现状态」）vs [`docs/PHASE4-continuity.md:204-208`](../docs/PHASE4-continuity.md)（§10.7「尚未接线」）。
- **代码事实：** `memory.js` **已暴露** 7 个 `continuity*` 方法（[`src/memory.js:4509-4563`](../src/memory.js)），且 `test/phase3-spec.test.mjs:160-165` 有接线测试；`CHANGELOG.md:6` 也写「并接入 memory service」。
- **结论：** §10.7 是过期文本，且与同文件 §10 打架。

#### P4-22（S4）文档出现两个 `## 10.` 标题

- **位置：** [`docs/PHASE4-continuity.md:115`](../docs/PHASE4-continuity.md)（`## 10. 当前实现状态（v3.5.0）`）与 [`docs/PHASE4-continuity.md:124`](../docs/PHASE4-continuity.md)（`## 10. 实现映射（Phase 4.1…）`）。编号重复，内容部分重叠且冲突（见 P4-21）。

#### P4-23（S4）「全量测试 32 个入口」与实际 33 个不符

- **位置：** [`docs/PHASE4-continuity.md:120`](../docs/PHASE4-continuity.md)、[`CHANGELOG.md:9`](../CHANGELOG.md)。实测 `test/*.mjs` = 33 个，全量 33/33 PASS。

#### P4-24（S4）§10.7 的缺失清单漏了 Record Resolver

- **位置：** [`docs/PHASE4-continuity.md:119`](../docs/PHASE4-continuity.md)（列了 Record Resolver）vs [`docs/PHASE4-continuity.md:208`](../docs/PHASE4-continuity.md)（只列 Decision/Action/Artifact/Structured Knowledge/Domain Registry）。
- **代码事实：** `src/resolver.js` 只导出 `rankEntityResolution`（实体解析，Phase 2.3），**没有任何** record 解析；§5 要求的 `matched/new_record/candidate/ambiguous/multi_related/unrelated/unresolved` 全部缺失。
- **影响：** 缺失范围清单不完整 → 4.2 的工作量被低估；且 4.1 用 `sourceTurnId` 唯一索引事实上替代了 Resolver，制造了 P4-03。

#### P4-25（S4）没有 `PHASE4-EVIDENCE.md`，4.1 验收证据未按既有体例归档

- **事实：** `docs/` 下有 `PHASE1-EVIDENCE.md`、`PHASE2-EVIDENCE.md`、`PHASE3-EVIDENCE.md`，无 `PHASE4-EVIDENCE.md`；`docs/evidence/` 里也没有 `phase4-1.txt`（对比 `PHASE3-EVIDENCE.md:69` 记录 `evidence/phase3-4.txt`）。

#### P4-26（S4）Phase 4.2 / 4.3 / 4.4 的边界未在任何文档定义 → 任务 4 的「一致」无法验收

- **事实：** 全仓检索无「Phase 4.2/4.3/4.4」的职责划分文档；只有 §10.7 一句「留给 Phase 4.2+」。
- **影响：** 「缺失范围是否与 4.2–4.4 一致」目前只能对照 §2 对象表做**数量**比对（9 类实现 5 类），无法判断归属是否正确。

#### P4-27（S4）§9 的「多领域验收」名存实亡

- **条款：** §9「至少用 software_project + general_task（可加 travel/personal_goal）验证」。
- **事实：** 测试确实用了两个 `domain_key`，但 `DOMAIN_KEYS` 只是字符串白名单（[`src/continuity.js:16-23`](../src/continuity.js)），**没有任何领域相关行为/校验/生命周期差异**被验证；`medical` 也在白名单里，但无任何 medical 结构。
- **影响：** 文档让读者以为 4.1 有领域能力，实际只有字符串标签。应明确「4.1 的 domain 只是标签，领域语义属 4.2」。

---

## 2. 逐条覆盖矩阵（设计需求 → 实现 → 证据）

| 设计条款 | 要求 | 实现 | 证据 | 判定 |
|---|---|---|---|---|
| §3 最小字段 17 列 | 全部存在 | 全部存在 | V03 | ✅ |
| §3 `record_id` 稳定 | 跨会话不重建 | 同 id 返回既有 | V19 | ✅ |
| §3 写入显式 character_id | 来自可信 boundary | `entityCharacterOf` | V21 | ✅（但见 P4-01） |
| §3 摘要派生可重建 | 有重建路径 | **无 API** | V17/V19 | ❌ P4-07 |
| §3 `completed_at` | 完成时间持久 | 归档即清空 | V05 | ❌ P4-04 |
| §4 未知 domain 降级 | 不破坏核心 | 压 general_event + 日志 | V13 | ⚠️ P4-08 |
| §5 生命周期 5 状态 | 可 re-open | 可 re-open，version+1 | V06 | ✅ |
| §5 状态变化写全历史 | old/new/reason/actor/source/at | 缺 source，old/new 在文本里 | V07/V14 | ❌ P4-05/P4-06 |
| §6 决策独立表 | 4.2 | 无 | grep | ⏸ 4.2 |
| §6 冲突不静默覆盖 | 4.2 | 无 | — | ⏸ 4.2 |
| §7 多事项分别加载 | 一轮可多事项 | 一轮一 Record | V04 | ❌ P4-03 |
| §8 复用 Entity/Episode | 不重建 | 只引用 id | V01/V10 | ✅ |
| §8 私人实体别名不跨角色 | 隔离 | 关联校验属主 | V10/V25 | ✅ |
| §9 多事项并行不串线 | 不串线 | 同轮次串线 | V04 | ❌ P4-03 |
| §9 同一实体多事项 | 支持 | DB 两行 | V11 | ✅ |
| §9 候选/歧义不造错连续性 | Resolver | 无 | grep | ❌ P4-03/4.2 |
| §9 A 的记录 B 默认读不到 | 隔离 | 读隔离成立 | V22 | ✅ |
| §9 A 的关联不被 B 写 | 隔离 | **可写** | V23/V24 | ❌ P4-01 |
| §10.1 五表 + character_id | 全表 | 全表 | V01 | ✅ |
| §10.1 关联表只存 id | 无正文列 | 无正文列 | V01/V10 | ✅ |
| §10.1 部分唯一索引 | 两个 | 两个 | V02 | ✅ |
| §10.2 7 个服务方法 | 存在 | 存在 | V17 | ✅ |
| §10.2 `listRecords` 过滤 recordType | 支持 | memory 未转发 | V15 | ⚠️ P4-09 |
| §10.3 状态机 | 图中迁移 | 多一条 candidate→archived | P4-19 | ⚠️ |
| §10.3 同状态 no-op | 不写历史/不涨版本 | 成立 | test #2 | ✅ |
| §10.4 重放不覆盖摘要 | 成立 | 成立 | V08 | ✅ |
| §10.4 关系同类型幂等 | 成立 | 成立 | V12/test #9 | ✅ |
| §10.4 时间线同轮次幂等 | 成立 | 成立（但记忆轮次也是幂等键） | V07 | ✅ |
| §10.5 非法状态降级 | 不抛错 | 成立 | V13 | ✅ |
| §10.5 关联查询失败降级 | 拒绝不破坏 | try/catch → false | code | ✅ |
| Phase 1 reset 契约 | 忘掉一切 | **不清 continuity** | V28 | ❌ P4-02 |
| ARCHITECTURE §3 缓存含 character_id | 成立 | 无缓存 | code | ✅ |
| ARCHITECTURE §7 不复制上一阶段表 | 成立 | 未建 | V29/grep | ✅ |

---

## 3. 与 Phase 2 / 3 的边界核查（任务 6）

**未重复建表 ✅**

- `src/continuity.js` 只 `CREATE TABLE` 5 张 `continuity_*` 表；检索全仓 `continuity_decisions / continuity_actions / continuity_artifacts / domain_registry / recordResolver` → 无匹配。
- 未触碰 `entities / entity_aliases / episodes / episode_entities / observations / beliefs` 的 DDL。
- `src/db.js` 不含 `continuity_records`（V29），`schema_version` 仍 14，`PRAGMA user_version` 仍 14 → 没借「新阶段」改核心 schema ✓。

**未复制正文 ✅**

- `continuity_record_entities` / `continuity_record_episodes` 列集合 = `{character_id, record_id, entity_id/episode_id, relation_role/link_type, confidence, source, created_at}`，无 title/name/content（V01）。
- 关联后原表行仍在（V10：`entities:1, episodes:1`）✓。

**但存在两条「间接复制」通道 ⚠️**

1. `continuity_timeline.summary`（500 字自由文本）+ `created` 事件复制 `title`（V20）→ 若 4.2 把 Observation/Belief 内容写进 summary，等于在 timeline 里复制 Phase 3 认知正文，直接违反 ARCHITECTURE §5/§6「只能引用 Phase 3 记录」。见 P4-13。
2. `continuity_records.title/description/summary` 与 Phase 1 Memory 的 `memory_facts`/`memory_summaries` 在「事项描述」上有语义重叠。当前不构成重复建表（Record 是容器不是事实），但 4.2 若用 Record.summary 承载事实，会与 Memory 冲突。建议在 §2 补一句「Record.summary 只描述事项状态，不承载事实/认知」。

**Boundary 接线正确性**

- 读取路径、创建路径、状态路径都用 `entityCharacterOf`（boundary > session > 单角色 self 回退），多角色下 `null`/`[]` fail-closed，伪造 boundary 被拒（V21）✓。
- 唯一破口是 P4-01 的两处参数展开，属**接线写法**问题，不是 store 设计问题。

---

## 4. 缺失范围 vs Phase 4.2–4.4（任务 4）

**已实现（5/9）：** Continuity Record、Record Entities、Record Episodes、Record Relation（store 层）、Timeline。
**未实现（4/9）：** Decision、Action、Artifact、Structured Knowledge、Domain Extension/Registry。
**另有 1 项设计核心未实现：** Record Resolver（§5 的 `matched/new_record/candidate/ambiguous/multi_related/unrelated/unresolved`），`src/resolver.js` 只有 Phase 2.3 的实体排序函数。

**与 §10.7 的对照：**

| 对象 | §10.7 是否列出 | 实际缺失 | 一致性 |
|---|---|---|---|
| Decision | ✅ | ✅ | 一致 |
| Action | ✅ | ✅ | 一致 |
| Artifact | ✅ | ✅ | 一致 |
| Structured Knowledge | ✅ | ✅ | 一致 |
| Domain Registry/Extension | ✅ | ✅ | 一致 |
| Record Resolver | ❌（§10:119 列了，§10.7 漏了） | ✅ 缺失 | **不一致（P4-24）** |

**结论：** 缺失范围与 §10.7 基本一致，但（a）§10.7 漏 Record Resolver；（b）4.2/4.3/4.4 的**阶段归属**无文档，无法判断「Decision 属 4.2、Action 属 4.3」这类划分是否成立。**建议**先补一份 `docs/PHASE4-plan.md`（4.2/4.3/4.4 的对象归属、依赖顺序、验收项），否则后续评审会重复出现 P4-26 这类「无法验收」。

另外两个**范围错配**必须注意：

- §7 的 Composer 顺序（匹配 Record → 摘要 → 最近 Episode → 知识 → Decision/Action → Artifact → 关系 → Shared）在 4.1 完全没接 `context.js`（grep 无 `continuity`）——这与 §10.7 一致，但意味着 4.1 交付的是**不可见的能力**（没有用户可见效果），验收只能靠 API 测试。
- §9 要求「同一事项跨会话连续、历史完整」——因为没有 Resolver 和更新 API（P4-07），4.1 的「跨会话连续」只能靠调用方记住 `recordId` 手动续写，`created` 之外没有任何「续写」路径。

---

## 5. 测试覆盖缺口（任务 5）

现有 `test/phase4-1.test.mjs` 10 项（全过）+ `test/phase3-spec.test.mjs:160-165`（memory 接线冒烟）。缺口：

| 编号 | 缺口 | 现状 | 对应缺陷 |
|---|---|---|---|
| T1 | **一轮多事项**（同 `sourceTurnId` 两个事项） | 未覆盖；#5 用不同轮次 | P4-03（阻塞） |
| T2 | `completed → archived` 的 `completed_at` | 只断言 re-open 清空，未断言归档保留 | P4-04 |
| T3 | memory 层 `continuityLinkEntity/LinkEpisode/Timeline` | phase3-spec 只测 create/get/list/updateStatus | P4-01 未被发现 |
| T4 | **memory 层越权**（`options.characterId` 覆盖） | 完全未覆盖 | P4-01（阻塞） |
| T5 | **事务/并发** | 无：唯一索引竞态、写失败回滚、外层事务嵌套均未测 | P4-18 |
| T6 | `reset` 清理 | 未覆盖（phase3-6 M7 只测评估表） | P4-02（阻塞） |
| T7 | `recordType` 过滤 | 未覆盖（store 支持，memory 不转发） | P4-09 |
| T8 | 非法迁移矩阵 | 只测 `active → candidate`；`candidate→paused`、`archived→completed`、`paused→paused` 未测 | P4-19 |
| T9 | 关系方向性 | 只测 `from` 侧时间线；`to` 侧无事件未断言 | P4-15 |
| T10 | 未知 domain 的**原始值** | 测试直接接受 `general_event`（把缺陷固化为期望） | P4-08 |
| T11 | 空标题/空描述边界 | `createRecord({title:''})` 返回 null 有测，但「title 空、description 有值」没测 | P4-14 |
| T12 | 摘要重建 | 无（无 API） | P4-07 |

已覆盖且有效的：创建/取回 fail-closed、状态机主链 + re-open、实体/Episode 关联幂等与跨角色拒绝、多事项（不同轮次）、角色隔离与同名 `record_id`、`sourceTurnId` 幂等与摘要不覆盖、timeline 顺序/limit、关系幂等与禁自关联、未知 domain 降级、表结构断言、store 重复创建幂等。

**结论：** 测试是「按实现写的」而不是「按设计写的」——P4-01/P4-02/P4-03 三个阻塞缺陷都没有对应用例。建议以本报告的 V23/V24/V28/V04 为回归用例补进 `test/phase4-1.test.mjs`（或新增 `test/phase4-1a.test.mjs`）。

---

## 6. 复现方式

```powershell
$node = 'C:\Users\Administrator\AppData\Local\Programs\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe'
cd C:\Users\Administrator\Documents\deepseek-harness\default-workspace\dsh-brain-main

# Phase 4.1 回归
& $node test\phase4-1.test.mjs          # 10/10 passed

# 全量
Get-ChildItem test\*.mjs | ForEach-Object { & $node $_.FullName; "PASS $($_.Name)" }

# 本报告的探针（直接查 SQLite 实际行）
& $node _review\verify-phase4.mjs
```

探针输出里与本报告直接对应的条目：`V00`（懒建表）、`V04`（一轮多事项）、`V05`（completed_at）、`V07/V14`（actor/source）、`V09`（空标题）、`V13`（domain 原始值）、`V15`（recordType）、`V16`（形状）、`V17`（无更新入口）、`V18`（嵌套事务）、`V20`（timeline 正文）、`V21/V22`（fail-closed/读隔离）、`V23/V24`（**越权**）、`V25`（Phase 2 对照）、`V27`（原子性 ✅）、`V28`（**reset 残留**）、`V29`（schema 版本）。

---

## 7. 修复优先级建议

**必须在复评前修（阻塞）**

1. P4-01：两处 `{ characterId, ...options }` → `{ ...options, characterId }`；`entityCharacterOf` 的 `sessionId` 分支补 `characterId` 一致性校验。
2. P4-02：`reset()` 补 5 张 `continuity_*` 的 `DELETE` + `continuityRegistry = null`。
3. P4-03：显式拒绝或改变幂等键（绝不允许静默返回别的 Record）。

**同一轮修复（契约）**

4. P4-04 `completed_at` 语义；P4-05 转发 `actor/sourceTurnId` 并删死参数；P4-07 增加更新入口（或文档明确降级）；P4-08 保留 `raw_domain_key`。
5. P4-09/P4-10/P4-11/P4-12：服务面补齐或明确 4.2 归属。
6. P4-13：收窄 `timeline.summary`，文档同步。

**同批文档**

7. P4-21/P4-22/P4-23/P4-24：修 §10 重复编号与矛盾、更新入口计数、补 Record Resolver 到缺失清单。
8. P4-25/P4-26/P4-27：补 `PHASE4-EVIDENCE.md`、`PHASE4-plan.md`（4.2–4.4 边界）、说明「4.1 domain 只是标签」。

**建议同批补测**

9. 以 V04/V23/V24/V27/V28 为模板补 5 个用例，覆盖 T1/T4/T5/T6；P4-04/P4-09/P4-14 各补 1 条。

---

## 8. 附：本报告未采纳的「疑似问题」（已排除）

- **`INSERT OR IGNORE` 吞主键冲突**：`relation_id`/`event_id` 用 `shortId` 生成（时间戳+随机后缀），冲突概率极低；`records` 的 `record_id` 若碰撞会返回既有记录而非静默丢失，可接受。
- **`linkEntity` 的 TOCTOU**（`getRecord` 在事务外）：并发下最坏是「记录被删后关联写入悬空行」，而本模块没有删除 API，实际不可达。
- **`continuity_records` 不用 `record_id` 单列主键**：SQLite 下 `UNIQUE(character_id, record_id)` + rowid 足够，且保留了「跨角色同名 id」的设计意图（`test/phase4-1.test.mjs` #6 已验证）。
- **`withTx` 在 BEGIN 失败时 `return { ok:false }`**：只在内层失败且非嵌套错误时触发，外层要求回滚的路径已由 V27 验证（主表无残留），原子性成立。
- **`listTimeline` 上限 500 / `listRecords` 上限 200**：属显式预算，符合 §7「预算不足优先当前事项」的取向。
