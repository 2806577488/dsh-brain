# 迁移清单：v2.3.6 → v2.3.7（给 Flutter / 手机端实现）

v2.3.7 是三步（**逐步可回退**）：

1. **删除 v2.3.5 的中性 `narrative` 列**（schema 11 → 12）；
2. **access shadow 接线**（schema 不变；配置开关，默认只量不切）；
3. **P2 即时体验 X / felt**（schema 12 → 13；默认关闭）。

设计真源：`docs/DESIGN-mind-loop-v0.7.md` §5（access）/§6（体验）、
`docs/DESIGN-wenyou-boundary.md` §4（narrative 处置）、`docs/DESIGN-access-shadow.md`。
边界：**叙事/文游属于 App 的独立可选插件**；本版把 brain 侧残留的 narrative 列清掉，
不把叙事概念带进 brain 的 schema/命令/文档。

---

## 1. DB：schema 11 → 12（⚠️ 必改：删列）

```sql
-- 删除 v2.3.5 的中性标记列（SQLite 3.35+ 支持 DROP COLUMN；等价重建表且保留数据/约束/其它索引）
ALTER TABLE memory_turns    DROP COLUMN narrative;
ALTER TABLE memory_facts    DROP COLUMN narrative;
ALTER TABLE memory_episodes DROP COLUMN narrative;
ALTER TABLE session_character DROP COLUMN narrative_level;
```

- 迁移：事务内执行；幂等（列不在就跳过）；失败不阻塞打开，日志
  `schema-migrated {from:10, to:12, dropped:[...]}`；**数据全部保留**（`character_id` 等不动）。
- 手机端 drift：`schemaVersion` 11 → 12。Drift 的 `TableMigration` 重建表也能达到同样效果
  （删列保留数据）；注意重建时保留 `memory_facts` 的 `UNIQUE(side, scope_kind, scope_id, norm)`。
- App 侧同步：如果 App 之前按 brain 的 `narrative` 列做过叙事过滤，**立刻停用**；
  叙事态由文游插件自己的 `wy_*` 存储负责（brain 不再有这一列）。

## 2. access shadow（schema 不变，默认 shadow）

配置 `accessScoring`：

| 值 | 行为 |
|---|---|
| `legacy` | 完全走旧三套打分器；不算 access、不写日志 |
| `shadow`（默认） | **排序/注入/配额不变**；对已选中的 episodes/facts/turns 计算 access 分项，写 `access-shadow` 日志 |
| `active` | 用 access 分数替换旧排序（配额上限仍按各类型 config）；可改回 `shadow`/`legacy` 回退 |

接入点（brain 内部）：`src/context.js` 的候选处理阶段；曝光来自 `brainMemory.recallExposure(ids)`
（只读 `recall_item_stats.injected`）；纯函数在 `src/access.js`（不随 App 变）。

`access-shadow` 日志字段（App 若要展示/统计，按此解析）：

```
{ mode: 'shadow'|'active', reordered: boolean, exposureAvailable: boolean,
  items: [{ id, kind: 'episode'|'fact'|'turn', legacy, access, final, exposure, ageDays }],
  compare: { episode|fact|turn|all: { overlap, union, jaccard, top1Same, overlapRate } },
  wouldDrop: { episode: [...], fact: [...], turn: [...] },
  quotas: { episode, fact, turn }, ms }
```

App 侧要求：
- 默认**不要**改排序（等 shadow 统计达标再切，判据见 `DESIGN-access-shadow.md` §5）；
- `exposureAvailable:false` 时 `rec` 只含 τ 衰减，**不能据此下切换结论**；
- active 回退 = 配置改回 `shadow` 即可，无数据迁移。

## 3. P2 即时体验 X / felt（schema 12 → 13，默认关闭）

```sql
-- 1) 稀疏标签（每轮 ≤2 个）
CREATE TABLE IF NOT EXISTS experience (
  id           TEXT PRIMARY KEY,
  character_id TEXT NOT NULL DEFAULT 'self',
  session_id   TEXT,
  turn         INTEGER,
  label        TEXT NOT NULL,
  intensity    REAL NOT NULL DEFAULT 0.5,
  at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_experience_character ON experience(character_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_experience_session   ON experience(session_id, at DESC);

-- 2) episode felt 快照（JSON）
ALTER TABLE memory_episodes ADD COLUMN felt TEXT;
```

- 配置 `feltEnabled`（**默认 false**）：关闭时零注入、零写表（与 v2.3.6 完全一致）；
  开启后每轮最多 2 个标签，同会话同 turn 幂等。
- 7 标签固定顺序：拿不准 → 被顶 → 被认可 → 好奇 → 疲惫 → 平静 → 说不上来；
  拿不准可叠加好奇；相反信号（被顶+被认可）→ 说不上来；平静时"不描写情绪"。
- 注入行（opt-in）：
  `【即时】当前感受：<标签1>[/<标签2>]（只说这些，不新增情绪词；没把握就说没把握，别猜）`。
- 元认知只保留已有两条：`conf<0.4` → "没把握"、`inferred` → "猜的"；**不新增 access 版**
  （"我想不起来了" 等 access 措辞不在本版）。
- App 建议：把 felt 作为"可选体验增强"开关；默认关，等评测（编造率）达标再考虑默认开。

## 4. 验收清单

- [ ] schema 12：四列删除；旧库打开后数据/角色绑定完整；重复打开幂等
- [ ] 代码不再出现 `narrativeOf/setNarrative/includeNarrative`；`/brain narrative` 命令移除
- [ ] `accessScoring` 默认 `shadow`；shadow 下注入文本与 `legacy` **逐字相同**（同输入）
- [ ] `access-shadow` 日志字段齐全；`exposureAvailable` 正确标记；`wouldDrop/compare` 可解析
- [ ] `active` 下排序变化、可回退 `legacy`；配额上限仍生效
- [ ] schema 13：`experience` 表 + `memory_episodes.felt` 列；每轮 ≤2、同 turn 幂等
- [ ] `feltEnabled` 默认 false 时不注入、不写 experience；开启后注入行含"不新增情绪词"
- [ ] episode 消化后 `felt` 快照可回读；元认知仍只有"没把握/猜的"两条
- [ ] `/brain reset confirm` 连 `experience` / `user_competence` / `guardrail_log` 一起清

## 5. 未做（别提前实现）

- `accessScoring` shadow→active 的自动切换判据统计（overlapRate 连续 N 轮等）——本版只提供开关与日志；
- P1：抑制表/配额细化/goal 目标栈/supersession；
- P2：每角色 persona 合并、felt 词表自定义（**固定 7 个，不开放**）；
- 任何文游/叙事内容（独立插件，不进入 brain schema）。
