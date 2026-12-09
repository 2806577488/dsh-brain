# 迁移清单：v2.3.4 → v2.3.5（给 Flutter / 手机端实现）

v2.3.5 是**心智回路 P0.5**：角色隔离（记忆挂卡不挂会话）+ U 层（设备级用户档案白名单）+
narrative 标记（叙事态写入默认不污染工作态检索）。**不做**能力档案 K / 三级护栏（P0.6）/
access / 抑制（P1）。

设计全文：[`DESIGN-mind-loop-v0.6.md`](DESIGN-mind-loop-v0.6.md)（§2 / §2.3 / §2.6 / §8.1 / §9）。

---

## 1. DB：schema 9 → 10（⚠️ 必改）

```sql
-- 1) 四张表加角色（默认单角色 self；App 用真实角色卡 id）
ALTER TABLE memory_turns    ADD COLUMN character_id TEXT NOT NULL DEFAULT 'self';
ALTER TABLE memory_turns    ADD COLUMN narrative    INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memory_facts    ADD COLUMN character_id TEXT NOT NULL DEFAULT 'self';
ALTER TABLE memory_facts    ADD COLUMN narrative    INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memory_episodes ADD COLUMN character_id TEXT NOT NULL DEFAULT 'self';
ALTER TABLE memory_episodes ADD COLUMN narrative    INTEGER NOT NULL DEFAULT 0;
ALTER TABLE entities        ADD COLUMN character_id TEXT NOT NULL DEFAULT 'self';

-- 2) 新表：会话 → 角色卡绑定（+ 叙事态 + 卡所有者）
CREATE TABLE session_character (
  session_id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL DEFAULT 'self',
  owner_id TEXT,
  narrative_level TEXT NOT NULL DEFAULT 'work',   -- work | simulation
  updated_at TEXT NOT NULL
);

-- 3) 新表：U 层（设备级用户档案；跨角色共享，只放白名单字段）
CREATE TABLE user_profile (
  field TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  shareable INTEGER NOT NULL DEFAULT 0,
  safety INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  confirmed INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'user_declared',   -- user_declared | inferred
  updated_at TEXT NOT NULL
);

-- 4) 按角色索引
CREATE INDEX idx_memory_turns_character   ON memory_turns(character_id, at);
CREATE INDEX idx_memory_facts_character   ON memory_facts(character_id, side);
CREATE INDEX idx_memory_episodes_character ON memory_episodes(character_id, at);
CREATE INDEX idx_entities_character       ON entities(character_id, kind);
```

手机端 drift：`schemaVersion` 9 → 10，`onUpgrade` 里 `_tryAddColumn` + `createTable`（沿用现有写法）。

### 一次性数据迁移（只在旧版本 < 10 时做一次）

1. 旧 `memory_facts.scope_kind = 'global'` → `scope_kind='character'`, `scope_id = character_id`
   （新语义：`global` 只留给 U 白名单；历史 user 事实不再跨角色）；
2. 旧 `meta.profile.user_name` → `user_profile(field='name', value, shareable=1, safety=0,
   pinned=0, confirmed=0, source='inferred')`（存在才迁）；
3. 日志 `schema-migrated` 记录迁移行数；旧行 `character_id='self'`、`narrative=0`。

App 迁移提示：**迁移后「忘掉一切」的按钮要同时清 `session_character` 与 `user_profile`**
（设备级 U 层也是用户的隐私数据）。

## 2. 会话 → 角色绑定（⚠️ 必改：切角色必须显式）

| 操作 | 行为 |
|---|---|
| 新会话 | `characterOf(sessionId)` 返回默认 `'self'`（App 应为实际角色卡 id；两者等价实现） |
| `setCharacter(sessionId, id, {ownerId, narrativeLevel})` | 写 `session_character`；**不迁移任何旧数据**（旧角色的记忆留在旧 `character_id` 下，新角色读不到） |
| `narrativeOf(sessionId)` / `setNarrative(sessionId, 'work'\|'simulation')` | 叙事态；默认 `work` |
| 卡删除 | App 侧自行清 `session_character` 中指向该卡的绑定（基线 `/brain reset` 清全部） |

要求：当前角色**常驻可见**（注入里有一行 `当前角色：<id>（叙事态：是/否）`），切换由用户显式触发。

## 3. 写入规则（⚠️ 必改）

| 写入 | `character_id` | `scope_kind` / `scope_id` | `narrative` |
|---|---|---|---|
| `rememberTurn` | 会话绑定 | — | 会话处于 `simulation` 时 =1 |
| `applyFacts` user 长期画像类 | 会话绑定 | `character` / 角色 | 同上 |
| `applyFacts` user `event`/`other` | 会话绑定 | `session` / 会话（拿不到会话时退 `character`） | 同上 |
| `applyFacts` self 侧 | 会话绑定 | `character` / 角色 | 同上 |
| `rememberEpisode` | 会话绑定 | — | 同上 |
| 实体（`entities` / `entity_facts` / `entity_turns`） | 会话绑定 | —（匿名病例仍按 `session_id`） | — |
| `upsertFact` | 默认 `self`，可显式传 `characterId` | 默认 `character`/角色 | 可显式传 |
| 抽取 / LLM 补充 | 同来源会话 | 同上 | 同上 |

**`global` 不再由抽取写入**（只留给 U 层白名单）。

## 4. 读取过滤（⚠️ 必改：过滤在打分之前）

- `recallOriginals / recallEpisodes / searchTurns / recentTurns / factsForPrompt` 都只取
  **当前会话角色**的条目（`WHERE character_id = ?`）；
- `narrative=1` 的条目在 **work** 态默认不读（`includeNarrative: true` 可回溯；simulation 态可读）；
- `factsForPrompt`：`scope_kind='character'` 要求 `scope_id === 当前角色`；`global` 只在拿不到
  角色信息时按旧行为兜底；`session` 作用域还要满足 `fact.character_id === 当前角色`；
- 实体层 `list / findByName / resolveMentions / related / profile / focusEntities / ingestTurns /
  resolveForTurn` 全部加 `characterId`（缺省 `'self'`，旧单角色行为不变）；焦点不能跨角色继承；
- 注入 `enabled` / 预算逻辑不变；实体段、U 层、角色行都计入 `maxChars`。

## 5. U 层（⚠️ 必改：设备级、白名单、自动抽取禁止写入）

- 字段白名单：`name / language / timezone / allergy / contraindication / medical_warning /
  emergency_contact`（其它字段直接拒绝）；
- 安全字段（过敏/禁忌/医疗警告/紧急联系人）：强制 `safety=1`、`pinned=1`、`shareable=1`，
  **不提供关闭开关**；注入时**预留预算、不参与配额/冷却**（验收要求 100% 注入）；
- `userProfileForPrompt()`：只返回 `shareable=1` 或 `safety/pinned` 的字段；
- **自动抽取永远不写 U**（App 里也不要让角色推断写这张表）；只有用户显式操作
  （`source='user_declared', confirmed=1`）与迁移来的旧名字（`inferred, confirmed=0`）能写；
- UI：设置页要有"设备级/所有角色共享"的说明 + 安全字段不可关闭的提示。

## 6. 命令 / UI（⚠️ 必改）

| 命令 | 行为 |
|---|---|
| `/brain character` | 显示当前会话角色 + 叙事态 |
| `/brain character set <id>` | 显式切换角色（= 换一个人；旧角色数据不带过来） |
| `/brain narrative on\|off` | 显式切叙事态，并画一行声明（出戏时说明"刚才是角色的话"） |
| `/brain user` | 列出 U 字段（带 安全/固定注入/共享/已确认 标记） |
| `/brain user set <field> <value> [share=1\|0] [safety=1\|0]` | 写 U（白名单校验） |

App 对应：角色切换角标（常驻）+ narrative 开关 + 设置页"能力/身份/安全"区块
（能力档案 K 是 v2.3.6/P0.6，本版**不要**做）。

## 7. 验收清单

- [ ] schema 10：四列 + 两表 + 四索引；旧库打开不报错，旧数据 `character_id='self'`、`narrative=0`
- [ ] 旧 `global` 事实打开后变成 `character/self`；旧用户名出现在 `/brain user`（inferred）
- [ ] 默认新会话：角色 `self`、叙事态 `work`，**注入与 v2.3.4 逐字一致**（除新增角色行）
- [ ] A 卡写的事实/轮次/情节/实体，B 卡读不到；A 自己读得到
- [ ] 同一会话切到新卡 → 旧卡数据不可见；切回来 → 又能读到
- [ ] 匿名病例按卡隔离；换卡后不会接回上一张卡的「他/这个」
- [ ] U 层：`name` 两卡都注入；`allergy` 必注入且不被预算挤掉；`shareable=0` 的字段不注入；非法字段被拒
- [ ] 自动抽取不会往 `user_profile` 写任何行（观察日志/表行数）
- [ ] 叙事态写入的轮次/事实在 work 态读不到；`includeNarrative` 能回溯；切回 work 后新写入恢复可读
- [ ] `/brain character|narrative|user` 输出与上面表格一致
- [ ] `/brain reset confirm` 后 `session_character` / `user_profile` 也清空

## 8. 未做（别提前实现）

- 能力档案 K（`user_competence`）与三级护栏（`guardrail_log`、硬安全不分级）——P0.6；
- access 打分（shadow→active）、配额、曝光惩罚、抑制表、supersession —— P1；
- `persona` / `mood` 的角色维度（基线单角色；App 已有，本版不改它们）；
- 跨设备身份（`owner_id` 已落表但基线不做导入/合并策略；App 按自己的备份/导入逻辑处理）；
- U 字段的 UI 表单规范（design 库待补）。
