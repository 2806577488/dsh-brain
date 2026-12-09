# 迁移清单：v2.3.3 → v2.3.4（给 Flutter / 手机端实现）

v2.3.4 是**心智回路 P0a**的第一刀：让每条事实带「来源种类」和「置信度」，
并在注入里用措辞和一句元认知提示表达"这条我没把握 / 这是我猜的"。
**不新建表、不改排序、不加 access/抑制/supersession**（那些是 P0b/P1）。

设计全文：[`DESIGN-mind-loop-v0.3.md`](DESIGN-mind-loop-v0.3.md)（§3.2 / §7 / §8 / §9-P0a）。

---

## 1. DB：`memory_facts` 加三列（⚠️ 必改）

```sql
ALTER TABLE memory_facts ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'consolidated';
ALTER TABLE memory_facts ADD COLUMN n_plus  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memory_facts ADD COLUMN n_minus INTEGER NOT NULL DEFAULT 0;
-- 手机端 drift：schemaVersion 9，onUpgrade 里 _tryAddColumn（沿用你现有的迁移写法）
-- 不需要新表：goals / experience / confidence / inhibition 留到 P1/P2（本版不做）
```

- 旧数据不动：`source_kind='consolidated'`、`n_plus=n_minus=0` → `conf = 0.5`（未知）。
- 基线仓库 `src/db.js` 的 `SCHEMA_VERSION = 9` + 三次 `ensureColumn(db,'memory_facts',…)`
  是可照抄的幂等写法；`reset` 不需要额外清理（计数就在 facts 行上，随事实删除）。

## 2. 来源种类（⚠️ 必改：写入时标记）

| 写入路径 | `source_kind` |
|---|---|
| 规则抽取（`extractUserFacts` / `extractSelfFacts`，含后台消化的规则部分） | `user_said` |
| `factExtractMode: 'llm'` 的 LLM 补充事实 | `inferred` |
| 手工补写 / `upsertFact` | 默认 `user_said`，可显式传其他值 |
| 旧数据 / JSON 导入 / 兜底 | `consolidated` |

约束：

- 一条事实**合并到已有行**时，保留原行的 `source_kind` 与计数（不要从 `user_said` 降级成
  `inferred`，也不要把用户确认次数清零）；
- `tool_result` 先留枚举，本版不产生。

## 3. 置信度（⚠️ 必改：读取时派生，不落库）

```
conf = (n_plus + 1) / (n_plus + n_minus + 2)      // 初值 0.5；保留 3 位小数
```

- 只由**用户确认/否定**驱动；`used/ignored`（召回被用上/被忽略）**只进可及性与召回学习，
  不混进 conf**（v0.3 §7.1，v0.2 的错在这里）；
- 读取侧：`factsForPrompt` 返回的每条事实带 `sourceKind / nPlus / nMinus / conf`。

## 4. 注入措辞 + 元认知（⚠️ 必改：只加前缀，不改原格式）

- 每条事实行前加前缀（与现有 `- ` 行格式兼容）：
  - `conf < 0.4` → `（没把握）`；
  - `sourceKind === 'inferred'` → `（推测）`；
  - 两者都命中**只加一个**：`（没把握，推测）`；
  - 高置信事实不加任何前缀（既有注入文本不变）。
- 只要本轮**真正注入**了上面这类事实，就在注入段尾部（收尾提示之前）多加一句：
  `（不确定的记忆要明说没把握/是猜的。）`；没有这类事实就不加。
- **不要**为此改 `factLimit`、预算装箱、冷却逻辑。

## 5. 用户确认 / 否定计数（⚠️ 必改：P0b 的最简版）

| 下一轮用户文本（**句首**匹配） | 动作 |
|---|---|
| `对|是的|没错|就是这样|对的|对的呢` | 上一轮注入的每条事实 `n_plus += 1` |
| `不对|不是|错了|不是这样|你记错了` | `n_minus += 1`，且 `weight − 0.05`（下限 0.05） |

实现要点：

1. 只认**句首**且后面紧跟标点/结束，「对不起」「对不对？」不能误判；
2. 只作用于**上一轮真正注入过的事实**（预览/未注入的不算），应用后清空，
   同一条不会被连点；
3. `used/ignored` 的召回归因**完全不动**（别把 conf 接到 learning 的归因里）；
4. 手机端服务方法：`confidenceOf(id)`、`confirmFact(id, {delta})`、
   `markFactsInjected(ids)`、`observeFactFeedback(text)`；纯函数 `detectFactFeedback(text)` 可单测。

## 6. 可解释（⚠️ 必改：`debugSection` 时的 explain）

`debugSection: true` 时，每轮组装注入额外写一条日志（基线写 `brain.log` 的 `recall-explain`）：

```json
{"event":"recall-explain","sessionId":"…","items":[
  {"id":"fact-…","kind":"fact","side":"user","score":null,"components":null,"conf":0.5,"sourceKind":"user_said"},
  {"id":"ep-…","kind":"episode","score":0.71,"components":{…},"conf":null,"sourceKind":null}
]}
```

- facts 没有分项时 `score/components` 给 `null`；召回原文（episode/turn）给 `score` 与 `components`，
  `conf/sourceKind` 给 `null`；
- 目的是离线核查"模型这轮看到的是哪几条、有多可信"，不做运行时自改。

## 7. 验收清单

- [ ] schema 9：`memory_facts` 三列存在，旧库打开后不报错，旧事实 `conf = 0.5`
- [ ] 对话里说的（规则抽取）事实 `sourceKind = user_said`；LLM 补充的事实 `= inferred`
- [ ] 注入里 `conf < 0.4` 的事实带「（没把握）」；`inferred` 带「（推测）」；两个都有只出现一个
- [ ] 注入了低置信/推测事实后，注入段尾部出现「不确定的记忆要明说没把握/是猜的」；没有这类事实不出现
- [ ] 下一轮说「对，就是这样」→ 上一轮注入的事实 `n_plus + 1`，`conf` 上升
- [ ] 下一轮说「不对」→ `n_minus + 1`，`conf` 下降，`weight` 降 0.05（不低于 0.05）
- [ ] 说「对不起，我问别的」「对不对？」→ 不算确认/否定
- [ ] `debugSection:true` 时日志里有 `recall-explain`，每条含 id/kind/score/conf/sourceKind
- [ ] `used/ignored` 行为与 v2.3.3 一致（conf 计数不影响召回学习）

## 8. 未做（别提前实现）

- `confidence` 独立表、`goals` / `experience` / `inhibition` 新表（P1/P2）；
- access 打分（`shadow → active`）、配额、曝光惩罚、抑制强度与 TTL；
- `user_correction` 抑制记录（本版否定只降 weight 与 conf，不写抑制表）；
- 措辞分级（0.70–0.85「我记得……」等，v0.3 §7.2）——本版只做两档前缀，避免话术先行于数据。
