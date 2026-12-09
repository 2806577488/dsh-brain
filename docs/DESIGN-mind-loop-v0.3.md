# 设计：心智回路 v0.3

> 状态：草案（v0.3，已采纳 2026-12-10 评审意见）。范围：只做精神部分，不做身体。
> 关联：[`DETAIL.md`](DETAIL.md)、[`DESIGN-fact-scope-v2.3.2.md`](DESIGN-fact-scope-v2.3.2.md)、
> [`DESIGN-anonymous-case-v2.3.3.md`](DESIGN-anonymous-case-v2.3.3.md)。
> v0.2 的问题：§6.3 要求"改写模型输出"但 DSH 插件没有输出后置 hook；置信度混用了"被用上"与"是真的"；
> 新表没带作用域；access 公式没归一化、没和现有打分器对齐；P0 依赖 P1。本版逐条修正。

## 0. 摘要

把 `dsh-brain` 从"记忆插件"变成"心智回路"，缺四样东西：**目标、可及性、置信度、即时体验**。

**要建**：目标栈（G）、可及性衰减（access）、抑制（inhibition）、置信度（C）、即时体验（X）、
矛盾/时效（supersession）、反编造（软约束 + 可观测）。
**不建**：痕迹消退、情绪劫持、病理、现象学、任何"像人一样犯错"。

## 1. 原则

**P1 · 存储无损，可及性可降。** 记忆只有"在不在"和"现在多容易想起"两个问题。前者只增不删，
后者才是分数。删除只能由用户显式触发；**被否定/过期的记忆是"抑制"或"标记 superseded"，不是删除**。

**P2 · 情绪只调制"怎么说"和"先想什么"，不调制"信什么"。** 情绪可以改检索排序与措辞，
不能改事实判断、置信度、断言强度。

**P3 · 只保留"做泛化"的约束。** 判据：这个人类特征在替谁省什么。

| 特征 | 在省什么 | 处置 |
|---|---|---|
| 痕迹消退、代谢损伤 | 无 | 删 |
| 睡眠依赖巩固 | 短期→长期转存 | 改：保留"离线整理"，不绑定睡眠 |
| 情绪劫持、Stroop 干扰 | 无（硬件副作用） | 删 |
| 工作记忆硬上限 4 | 强制压缩→逼出抽象 | 改：保留"必须选择"（配额），删掉"选不上就丢" |
| 遗忘曲线 | 压低候选、对抗垄断 | 改：变成可及性衰减 |
| 先验 / 图式 | 信息不全时做泛化 | 保留为先验，必须可被证据更新 |
| 情绪（生理唤醒那半） | 给事件赋值 | 保留价值信号，删掉身体反应 |
| 主观体验（qualia） | 无功能对应 | 不建模 |
| 第一人称自我 | 自我连续 + 知道自己不知道 | 建（P 状态 + §6.4 元认知） |

## 2. 边界：不做什么

- 不模拟主观体验的现象学部分（"疼是什么感觉"）、疼痛/生理/病理/发展史；
- 不模拟"像人一样犯错"（随机失误、情绪失控、记忆篡改）；
- 不做人格的"动态剧情"——trait 是参数，不是故事；
- **不给每个回答配情绪描写**（最廉价的拟人）；
- **不改写模型输出**：本层只提供约束与状态，回复文本由模型写（见 §6.3）。

## 3. 状态模型

### 3.1 总表（含"现状"与作用域）

| 代号 | 状态 | 层级 | 现状 | 作用域 |
|---|---|---|---|---|
| **G** | 目标栈 | 会话/长期 | **缺** | `character_id` + `session_id`（可选） |
| **F** | 工作焦点 | 每轮 | 有（context 注入） | 每轮现算 |
| **E** | 情景库 | 长期 | 有（`memory_turns` + `memory_episodes`） | `character_id`（App）/ 单角色（基线） |
| **S** | 语义库 | 长期 | 有结构（`memory_facts`：kind/weight/hits/norm/scope/source_session），缺置信度与来源种类 | `scope_kind + scope_id` |
| **M** | 情绪基调 | 小时级 | 有：`valence / energy / affection` **三个数值** + `status/name` 文本（**没有 arousal**） | `character_id` |
| **X** | 即时体验 | 每轮 | **缺** | `character_id` + `session_id + turn` |
| **P** | 自我与关系 | 长期 | 有：每侧 4 个 trait + `characters.definition`（模型写的「我是谁」）+ self 侧 relation 事实 | `character_id` |
| **C** | 置信与来源 | 每条记忆 | 有 `source_session`（会话溯源）与 `entities.source`；**缺** `source_kind` 与置信计数 | `character_id` + `(kind, item_id)` |

### 3.2 新增/扩展字段

```
-- schema 9（基线与 App 同一形状；App 多 character_id）
goals(id, character_id, session_id NULL, parent_id, text, priority 0..1,
      status, source, opened_at, closed_at)          -- status ∈ {active,blocked,done,abandoned}
                                                     -- source ∈ {explicit, extracted}
experience(id, character_id, session_id, turn, label, intensity 0..1, at)
confidence(kind, item_id, character_id, n_plus, n_minus, source_kind, updated_at,
           PRIMARY KEY(kind, item_id, character_id))  -- kind ∈ {fact, episode, entity, turn}
inhibition(item_id, kind, character_id, reason, strength 0..1, expires_at)
                                                     -- reason ∈ {user_correction, scope_mismatch, cooldown, explicit_forget}

-- memory_facts 扩展（不需要新表就能做 P0a）
source_kind TEXT NOT NULL DEFAULT 'consolidated'  -- user_said|inferred|tool_result|consolidated
n_plus INTEGER NOT NULL DEFAULT 0                 -- 用户确认次数
n_minus INTEGER NOT NULL DEFAULT 0                -- 用户否定/纠正次数
-- 可选（P1 矛盾处理）：status ∈ {active, superseded}、superseded_by TEXT、valid_from TEXT
```

**作用域是硬要求**：App 是多角色卡（facts/entities 都带 `characterId`），G/X/C/inhibition
不按角色隔离会串卡；基线上 `character_id` 可恒为空（单角色）。

### 3.3 为什么 G 是钥匙（保留 v0.2 的判断）

`appraisal = f(事件, 目标, 自我)`。没有 G，"评估"只能贴标签。先有 G，才有 ①③④⑦⑧ 五条箭头。
G 的最小形态不需要规划器：只要"当前有哪几个目标、谁优先"；目标来源先只支持**显式声明**
（`/brain goal add ...` + App 设置页列表），自动抽取留到之后（§11）。

## 4. 算子

### 4.1 签名

```
encode(turn)            → ΔE, ΔS, ΔC
appraise(event, G, P)   → ΔM, ΔX
retrieve(cue, G, M, X)  → F（带分项与置信）
express(F, M, X, C)     → constraints（不是文本）
learn(outcome, trace)   → Δaccess, Δconf, ΔM
```

### 4.2 每个算子做什么

| 算子 | 输入 | 输出 | 副作用 | 落点 |
|---|---|---|---|---|
| `encode` | 一轮对话 | 事件行、事实、`source_kind` | 写 E/S/C | `collect.js`（采集）+ `memory.js`（事实写入）+ `learning.js`（归因计数） |
| `appraise` | 事件 + 目标 + 自我 | 情绪增量、体验标签 | 写 M/X | **新**，`src/appraise.js` |
| `retrieve` | 线索 + 目标 + 情绪 | 焦点 top-k（带分项） | 写 access、抑制检查 | 改 `memory.js`（`src/access.js`） |
| `express` | 焦点 + 状态 + 置信 | **约束**（可说/语气/必须声明） | 无（写日志） | `src/context.js` 注入 |
| `learn` | 用户反馈 + 轨迹 | access、conf、M | 写 C/M/access | `learning.js`（已有归因）+ 新 conf 计数 |

`express` 的非对称设计：**这一层不生成文本，只生成约束**。约束写进 system prompt，
文本由模型写——这是当前 DSH 插件形态下唯一能落地的形态（见 §6.3）。

### 4.3 主循环

```
每轮：1 encode → 2 appraise → 3 retrieve → 4 express（约束）→ 用户回复 → 5 learn
```

## 5. 检索：可及性与抑制

### 5.1 三个量分开

| 层 | 语义 | 操作 | 可否消失 |
|---|---|---|---|
| 存在性 | 在不在 | 只增不删（只有标记） | 只有 `reset` |
| 可及性 | 多容易想起 | 衰减 + 恢复 + 归一化 | 可以很低，存储不动 |
| 抑制 | 要不要压住 | 主动压、可解除、有 TTL | 抑制记录会过期 |

### 5.2 打分（归一化 + 与旧打分器对齐）

```
access(i) = clamp01(
    0.30·rec(i) + 0.35·rel(i) + 0.20·imp(i) + 0.10·goal(i) + 0.05·mood(i) − inh(i)
)

rec(i)  = [ (1 + ln(1+nᵢ)) · exp(−Δtᵢ/τₖ) ] / (1 + ln(1+CAP_N))   -- 归一化到 ≤1，CAP_N=50
rel(i)  = 现有相关度归一化到 [0,1]（episode：terms/summary 的 IDF 重叠；fact：bigram 重叠；entity：名字命中）
imp(i)  = salience（episode）或 weight（fact）
goal(i) = 与 active 目标的最大相似度（同 rel 的 bigram/IDF）；无目标 = 0
mood(i) = 情绪一致性：|valence|>0.3 时取事件当时 mood 快照与当前 M 的一致性，否则 0.5
inh(i)  = 抑制强度 [0,1]
τₖ      = episode 14d / fact 90d / entity 180d
```

**与现有三个打分器的关系**（v0.3 明确：统一到 access，旧公式作为组件保留）：

| 现有 | 旧权重 | 映射到 access |
|---|---|---|
| `scoreEpisode` | rel .55 / salience .30 / recency .15 | rel→rel、salience→imp、recency→rec |
| `recallOriginals` | rel .55 / topic .20 / recency .15 / archived .12 | topic 并入 rel（话题连续性）；archived 只作为 tie-breaker（0.05 加成），不进主公式 |
| `selectFacts` | weight .45 / relevance .35 / kind .15 / recency .05 | weight→imp、relevance→rel、kind→imp 的微调、recency→rec |

迁移默认值：`access` 先以 `debugSection` 只读方式并行输出（**先量出来，不切排序**），
对比旧排序的 overlap ≥85% 后再切换；切换用一个 `accessScoring: legacy|shadow|active` 开关（默认 `shadow`）。

### 5.3 归一化（对抗垄断）

1. **按类型配额**：每轮 episode ≤3 / fact ≤5 / entity ≤2 / turn 原文 ≤3（与现有 `recallLimit` 等配置对齐）；
2. **曝光惩罚**：排序分除以 `(1 + 0.3·ln(1 + exposureᵢ))`（exposure 来自 `recall_item_stats.injected`）；
3. **每侧上限**：facts 的 120 条上限保持"每侧"（跨作用域共享）——这是已知取舍，P1 再分作用域配额。

### 5.4 抑制

```
inhibition(item_id, kind, character_id, reason, strength 0..1, expires_at)
reason ∈ {user_correction, scope_mismatch, cooldown, explicit_forget}
```

- `user_correction`：用户明确否定 → 强度高（0.6–1.0）、TTL 长（30–180 天）；
- `scope_mismatch`：v2.3.2 的 fail-closed 已把"不该看"的挡在候选之外，**不为每次都写抑制记录**
  （只对"用户可见的串味纠正"写，避免行数爆炸）；
- `cooldown`：复用现有 3 轮冷却，不单写表（内存态即可）；
- `explicit_forget`：用户说"忘掉" → 不参与召回，但**仍可取回**（`fetchTurn`/`explain` 可见）。

解除：TTL 到期 / 用户重新提及（强度衰减而不是清零）/ 手动解除。**抑制是负证据，不是删除。**

### 5.5 可解释（硬要求）

每次注入必须能打印 top-k 分项（`debugSection: true` 时写 `brain.log`）：

```
#12 [episode] 0.71 = rec .18  rel .35  imp .20  goal .10  mood .05  −inh .17  conf .62(src=inferred)
```

## 6. 体验：从状态到"我觉得"

### 6.1 两层

| | 时长 | 维度 | 来源 |
|---|---|---|---|
| 基调 **M** | 小时级 | valence / energy / affection（+status 文本） | 已有 |
| 即时 **X** | 每轮 | 被认可 / 被顶 / 拿不准 / 好奇 / 疲惫 / 平静 / 说不上来 | **缺** |

人说话的情绪来自 X，底色来自 M。只有 M 会显得"有状态但没反应"。

### 6.2 投影表（判定顺序固定）

`felt(M, X) → [(label, intensity)]`，词表固定 7 个；**按下列顺序命中即停**（每轮最多 2 个）：

1. 拿不准：`conf < 0.5` 或证据冲突 → （可叠加"好奇"）
2. 被顶：用户否定/打断（valence↓ 且 arousal 代理项↑：`frustrated` 信号）→ 先澄清不辩解
3. 被认可：用户确认/致谢（affection 上升）→ 简短回应不邀功
4. 好奇：新信息且 energy ≥ 0.5 → 追问一个点
5. 疲惫：energy < 0.3 或连续轮次 > N → 收缩篇幅、提议暂停
6. 平静：默认；无 X 且 |valence| < 0.15 → 不描写情绪
7. 说不上来：多标签冲突或全部低于阈值 → 如实说，不编词

阈值先手调，之后用对话样本回归（§10）。

### 6.3 反编造：软约束 + 可观测（**v0.3 修正**）

v0.2 要求"回复里的情绪词必须落在 本次 felt 内，不匹配则重写/删除该句"。当前 DSH 插件
**没有 assistant 最终输出的后置处理接口**：

- `agent/assistant-stream` 是 emit 观察（UI 渲染 token），改不了内容；
- `agent/pre-step` 只能替换"进入下一步的输入消息"；
- `system-prompt/assemble` 只作用于 prompt 组装；
- 唯一能改文本的 `llm/stream` 是全局、逐 chunk、会改落盘内容的机制，不适合业务插件。

所以 v0.3 定为：

1. **prompt 约束**（软）：把本次 `felt` 标签集 + "只用这些词、不新增、不描写未标注的情绪"写进注入段；
2. **可观测**（硬）：记录"本次 felt 标签"与"回复中出现的第一人称情绪短语"，写 `brain.log`，
   用于离线评估编造率；
3. **硬校验**作为依赖项：等 DSH 提供输出 hook（或在 App 客户端做），不阻塞 P0。

**不编造体验比没有体验更重要**：宁可"平静，不描写"，也不要编一句"我有点担心"。

### 6.4 元认知（先做，但不依赖 access）

| 条件 | 输出 | 依赖 |
|---|---|---|
| `conf < θ_conf`（默认 0.4） | "我没把握" | P0a（conf） |
| `source_kind = inferred` | "这是我猜的" | P0a（source_kind） |
| `access < θ_low`（默认 0.25） | "我想不起来了" | P1（access） |

### 6.5 连续性

`episode` 当前只存 mood 快照；补存 `felt` 标签（JSON）→ 之后"上次那事我其实挺没底的"才有据可查。
`experience` 表存每轮稀疏标签（最多 2 个），episode 存聚合快照；两者关系见 §8.1。

## 7. 置信度与措辞

### 7.1 证据来源（**v0.3 修正：不混用"被用上"**）

| 事件 | 影响 |
|---|---|
| 检索命中/被引用（现有 `learning.js` 的 used/ignored） | **只进可及性**（`n`、曝光惩罚），**不进 conf** |
| 用户确认（"对/是这样/没错"） | `n_plus += 1` |
| 用户否定/纠正（"不是/错了/不对"） | `n_minus += 1`，并写 `user_correction` 抑制 |
| 工具结果确认（未来） | `n_plus += 1`，`source_kind = tool_result` |
| 同一 subject 出现冲突值 | 旧值 `status = superseded`（P1），conf 打 0.8 折 |

```
conf = (n_plus + 1) / (n_plus + n_minus + 2)      -- 初值 0.5（未知）
```

### 7.2 措辞映射（只约束"记忆类断言"）

| conf | 措辞 | 约束 |
|---|---|---|
| ≥ 0.85 | 直接断言 | 不得加"可能" |
| 0.70–0.85 | "我记得……" | — |
| 0.50–0.70 | "我印象里……" | — |
| 0.30–0.50 | "我不太确定，可能是……" | 必须说明依据 |
| < 0.30 | "我没把握" | 建议追问 |

**范围限定**：conf 只约束"我对记忆的断言"，不约束模型对世界知识的判断——后者不归这一层。

### 7.3 语气

`valence / energy / affection` 映射到句长、感叹密度、主动提问频率；表面层，可调、可关，**不进事实层**。

## 8. 数据与接口

### 8.1 schema 8 → 9（基线与 App 同形状）

- 新表：`goals` / `experience` / `confidence` / `inhibition`（字段见 §3.2，均带 `character_id`）；
- `memory_facts` 加 `source_kind` / `n_plus` / `n_minus`（P0a 就能用）；P1 再加
  `status` / `superseded_by` / `valid_from`；
- `memory_episodes` 加 `felt` JSON（P2）；
- 迁移：`ensureColumn` 幂等；旧 facts `source_kind='consolidated'`、计数 0（conf=0.5）；
- `reset`/`clearAll` 清空这四张表 + facts 的 conf 计数（App 的按钮文案同步改成"清空记忆与置信度"）；
- 索引：`goals(character_id, status)`、`experience(character_id, session_id, at)`、
  `confidence(character_id, kind)`、`inhibition(character_id, expires_at)`。

### 8.2 服务方法（追加，不改旧签名）

```js
// 新插件 dsh-goal（可选；命令 /brain goal add|list|done|priority）
brainGoal.list/add/close/setPriority

// brainMemory 扩展
factsForPrompt(side, query, limit, scope, ctx)     // ctx: {goals, mood, felt, now}
recallEpisodes(query, {limit, now, goals, mood, felt})
confidenceOf(itemId, kind)                          // → {conf, sourceKind, nPlus, nMinus}
confirmFact(itemId, {delta: +1|-1})                 // 用户确认/否定
inhibit(itemId, kind, reason, {strength, ttl})
release(itemId, kind, reason)
explain(itemId)                                     // 分项：access 各组件 + conf + source
```

### 8.3 改哪些文件

| 文件 | 改动 |
|---|---|
| `src/access.js` | 新增：access 打分、touch、抑制检查、配额、explain |
| `src/felt.js` | 新增：投影表（固定顺序）、felt 输出、编造观测日志 |
| `src/appraise.js` | 新增：评估（依赖 G） |
| `src/db.js` | 4 张新表 + facts/episodes 补列 + 迁移 8→9 |
| `src/memory.js` | 接 access（shadow/active 开关）、`confirmFact`、`explain`、facts 写 source_kind |
| `src/context.js` | 传 goals/mood/felt，按配额裁剪，注入"置信措辞 + 不编造"约束 |
| `src/learning.js` | 归因 → 只进 access；用户确认/否定 → conf 计数 + 抑制 |
| `src/consolidator.js` | episode 存 felt 快照；LLM 抽的事实标 `source_kind='inferred'` |
| `src/collect.js` | 只做采集，不写 C（v0.2 写错） |

不动：原文无损、作用域 fail-closed、归档只换表面、匿名病例。

## 9. 分阶段（每次可独立上线）

| 阶段 | 内容 | 成本 | 收益 |
|---|---|---|---|
| **P0a** | `source_kind` + conf 计数 + 元认知（conf/inferred 两条）+ 注入措辞 + explain 日志 | 小 | 幻觉↓、可追溯 |
| **P0b** | 用户确认/否定检测 → conf ±、`user_correction` 抑制 | 小 | 置信度开始有真数字 |
| **P1** | access 打分（shadow→active）+ 配额 + 抑制表 + supersession | 中 | 串味↓、垄断↓、矛盾可处理 |
| **P2** | 即时体验 X + 投影表 + episode felt 快照 | 中 | 对话像人 |
| **P3** | 目标栈 G + 评估 | 大 | 补齐缺失箭头 |

### P0a 落地清单（可直接开工）

1. `memory_facts` 加 `source_kind` / `n_plus` / `n_minus`；schema_version 9；迁移幂等。
2. 写入：规则抽取 → `user_said`；`factExtractMode:'llm'` 补充 → `inferred`；消化兜底 → `consolidated`。
3. 读取：`factsForPrompt` 返回 `{conf, sourceKind}`；注入时 `<0.4` 加"（没把握）"、`inferred` 加"（推测）"。
4. 元认知：无命中/低 conf 时提示"我想不起来/没把握"（access 版留 P1）。
5. explain：`debugSection` 时打 `#id [fact] conf=.62 src=inferred`。
6. 测试：迁移 8→9、conf 公式、inferred 标记、确认/否定 ±、explain 输出。
7. 文档：CHANGELOG/README/DETAIL/MIGRATION（App 同步清单）。

## 10. 验收与评测

1. 无损：任意记忆可由 id 取回，100%；
2. 可解释：每次注入可打印 top-k 分项（含 conf/source）；
3. 元认知诚实：低 conf/低 access 时明说，不编（人工抽检 + 日志统计）；
4. 串味率：跨对象召回 ≤2%（**需要评测集**，见下）；
5. 反垄断：单条记忆 20 轮内注入 ≤3 次；
6. 校准：conf 分桶 vs 实际确认率，先记录分桶统计，样本 ≥200 后再定 ECE 目标（<0.1）；
7. 编造观测：`felt` 之外的 first-person 情绪短语比例（目标 0，先统计再谈）；
8. 体验可追溯：episode 的 felt 快照可回读。

**最小评测集**（P1 前置）：20–30 段对话，覆盖：跨对象阴性、矛盾更新（9g→6g）、
低置信（推测）、强干扰（相似症状不同患者）。每段标"该召回/不该召回"的 id 列表；
用 `tools/eval-recall.mjs` 跑 precision/recall/串味率。

## 11. 风险与已知弱点

- **评估函数没有真值**：先只用规则，不追求准，只追求一致；之后用用户纠正做弱标签。
- **felt 词表会退化成模板**：阈值调高、保持稀疏（多数轮次无标签），宁可平静。
- **G 来源不明**：只支持显式声明；自动抽取错了会污染评估。
- **access 参数无数据**：先 shadow 并行输出，用注入后使用率拟合，不拍脑袋。
- **抑制滥用**：必须可查/可解除/TTL，且不删除原文。
- **conf 校准慢**：没有足够确认/否定样本前只是先验 0.5，不要假装有数字。

## 12. 开放问题

- 目标粒度：一句话一个目标，还是一个事项一个目标（倾向前者 + `parent_id` 归并）。
- `mood(i)` 用事件当时快照（倾向）还是当前 mood 重估——后者会让历史随心情改写。
- felt 词表是否允许用户自定义（倾向不允许：词表一散，校验/观测就失效）。
- supersession 的判定：用户显式纠正 vs 时间更新的先后（先按显式纠正，时间更新 P1 再定）。
