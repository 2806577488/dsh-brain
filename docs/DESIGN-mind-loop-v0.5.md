# 设计：心智回路 v0.5

> 状态：草案（v0.5 = v0.4 的 mode/world 分区**被 v0.2 修订版的「按角色分区」取代**后的合并版）。
> 范围：只做精神部分，不做身体。
> 关联：[`DETAIL.md`](DETAIL.md)、[`DESIGN-fact-scope-v2.3.2.md`](DESIGN-fact-scope-v2.3.2.md)、
> [`DESIGN-anonymous-case-v2.3.3.md`](DESIGN-anonymous-case-v2.3.3.md)。
>
> 版本说明：
> - v0.2（用户原稿）→ 先加 mode/world（real/fiction）分区，后又改为**按角色分区（U/R/S 三层）**；
> - v0.3 修了「反编造不可硬校验 / 置信度混用使用率 / 新表缺作用域 / access 未归一化 / P0 依赖错位」；
> - v0.4 把 mode/world 并入（已作废，见 §2.0）；
> - **v0.5 = 采用 v0.2 最新的「角色分区」主轴**，保留 v0.3 的所有修正，补上 U/R/S 的写入规则、
>   core 不变量、narrative_level 标记、schema 重编号、验收埋点。

## 0. 摘要

把 `dsh-brain` 从"记忆插件"变成"心智回路"，缺五样：**目标、可及性、置信度、即时体验、角色分区**。

**要建**：目标栈（G）、可及性（access）、抑制、置信度（C，已 P0a 落地）、即时体验（X）、反编造（软约束+可观测）、
**按 `character_id` 的默认隔离 + U 层白名单**。
**不建**：痕迹消退、情绪劫持、病理、现象学、任何"像人一样犯错"。

## 1. 原则

P1 存储无损、可及性可降；P2 情绪不改"信什么"；P3 只保留"做泛化"的约束（同 v0.3，不变）。

**P4 ·（v0.5）隔离键是"属于谁"，不是"真还是假"。**
`character_id` 是写入时从会话取到的确定键；real/fiction 需要对每句话做真假判断，做不到，也不该做。

**P5 ·（v0.5）不变量不按角色变。**
诚实、安全、不编造共同经历、置信度措辞，属于 `core` 层，每个角色都受它约束；
角色层只覆盖"这个人是谁、和用户有什么故事"。

## 2. 边界：按角色分区

### 2.0 关于 v0.4 的 mode/world（作废说明）

v0.4 用 `work/simulation × real/fiction` 划分世界。v0.2 最新修订改成**按角色分区**，理由更强：
- "真/假"要判断每句话，而"属于谁"是确定的（会话绑定角色）；
- App 本来就有角色卡与 `characterId` 隔离，落地成本更低；
- "模式漂移"被"你不会从张三漂移成李四"直接消掉。

v0.4 的"世界过滤/前置过滤/情绪不串"等工程结论仍然有效，只是**过滤键从 world 换成 character_id**。
同一角色办公 vs 演剧情，见 §2.5 的 `narrative_level`（标记，不引入新轴）。

### 2.1 不做的清单（同 v0.2）

不模拟现象学、疼痛/生理/病理、发展史、"像人一样犯错"；不给每个回答配情绪描写。

### 2.2 主轴：`character_id`，三层记忆

每个角色卡 = 一个独立的人：独立人格、独立记忆、独立关系史。

| 层 | 归属 | 谁能读 | 例子 |
|---|---|---|---|
| **U** 用户档案 | 用户本人 | 所有角色（**仅白名单字段**） | 名字、过敏、长期禁忌、医疗警告 |
| **R** 角色–用户关系 | 角色 c | 只有 c | 共同经历、关系进展、c 所知道的用户偏好 |
| **S** 角色自身 | 角色 c | 只有 c | 人格、经历、情绪、自我叙事 |

现状：`characters` / `character_versions` / `scope_kind='character'` 已有一半；
缺的是**默认隔离、U 白名单、以及 user 侧事实默认落到 R 而不是 global**。

### 2.3 三层的写入规则（v0.5 补齐，这是最容易出错的地方）

| 写入对象 | 规则 |
|---|---|
| **U** | 只接受：① 用户**显式声明**（"记住，我对青霉素过敏"）；② 安全字段（过敏/禁忌/医疗警告/紧急联系人）——`safety=1`，强制共享但**必须用户可见/确认**。**任何角色会话里的自动抽取都不写 U**（防止角色 A 的误推断污染所有角色）。 |
| **R** | 用户侧事实的**默认归属**：偏好、习惯、承诺、关系、共同经历、角色对用户的印象。按 `character_id` 隔离。 |
| **S** | 角色自己的：persona（self 侧）、情绪、自我叙事、角色弧线。按 `character_id` 隔离。 |

> 这条把 v2.3.2 的 `global` 语义**收窄为 U 白名单**：`global` 不再等于"所有 user facts 共享"。
> 否则一个角色总结的"用户喜欢简短"会变成所有角色的共识——就是 §2.3 说的"U 层全知"。

### 2.4 剧情在角色内成立，三条约束（作用范围缩到单角色，仍然生效）

1. **不能编造共同经历**："我们上次说过"必须能指到该角色的一条真实记忆记录（episode/turn id）。
   这是唯一会同时毁掉体验和准确率的做法，优先级最高。
2. **情绪不能改写现实层**：角色不高兴，不能让 U（用户档案）被修改；U 对角色只读。
3. **出戏必须声明**：支持叙事态的角色，出戏时要说清"刚才是角色的话"。

### 2.5 切换与可见性

- 会话绑定一个角色；**切角色 = 换一个人，必须显式**；
- 当前角色常驻可见（名字/头像），用户永远知道在跟谁说话；
- "工作型还是情景型"是**角色卡属性**（`narrative_level`），不是会话级模式开关；
- **v0.5 补**：`narrative_level` 的单轮覆盖必须显式、单轮有效、界面有角标、下一轮回落；
  覆盖期间产生的内容在 turn/episode/facts 上记 `narrative` 标记（**不引入检索轴**，只做标记，
  供"工作检索默认排除叙事态内容"的开关使用——同一角色办公时不被剧情污染）。
- **core 不变量**（§1-P5）不受任何 narrative_level 影响：诚实、安全、不编造共同经历永远生效。

### 2.6 落在现有代码上

- 记忆表加 `character_id`（基线默认 `'self'`；App 已有）；
- `persona` 从 user/self 两侧扩成 `user × character`（每角色一套 R/S，见 §6.7）；
- `context` 按当前角色过滤，**过滤在打分之前**；
- U 层单独一张 `user_profile` 表（`field` 枚举 + `value` + `shareable` + `safety` + `confirmed` + `source`）；
- 会话绑定 `session_character`（或 App 的 `sessions.character_id`）。

一句话：**不是"这条记忆是真是假"，是"这条记忆属于谁"。**

## 3. 状态模型

### 3.1 总表

| 代号 | 状态 | 层级 | 现状 | 作用域 |
|---|---|---|---|---|
| G | 目标栈 | 会话/长期 | 缺 | `character_id`（+ 可选 session） |
| F | 工作焦点 | 每轮 | 有 | 每轮现算 |
| E | 情景库 | 长期 | 有 | `character_id` + `narrative` 标记 |
| S | 语义库 | 长期 | 有结构（kind/weight/hits/norm/scope/source_session/**source_kind/n_plus/n_minus**） | `character_id` + scope + `narrative` |
| M | 情绪基调 | 小时级 | 有（valence/energy/affection，3 数值；**无 arousal**） | `character_id` |
| X | 即时体验 | 每轮 | 缺 | `character_id` + session/turn |
| P | 自我与关系 | 长期 | 每侧 4 trait + `characters.definition` | `character_id` × （user/self） |
| C | 置信与来源 | 每条记忆 | **P0a 已有**（source_kind/n±/conf，schema 9） | `character_id` + (kind,item_id) |

### 3.2 字段（相对 v0.2 的修正）

```
G(id, character_id, session_id, parent_id, text, priority, status, source, opened_at, closed_at)
X(id, character_id, session_id, turn, narrative, label, intensity, at)
C(kind, item_id, character_id, n_plus, n_minus, source_kind, updated_at)   -- P0a 已在 facts 上加列
  source_kind ∈ {user_said, inferred, tool_result, roleplay, consolidated}  -- roleplay 供叙事态用
inhibition(item_id, kind, character_id, reason, strength, expires_at)

U：user_profile(field, value, shareable, safety, confirmed, source, updated_at)  -- 白名单枚举
```

## 4. 算子

```
encode(turn, character)         → ΔE/ΔS/ΔC（按 U/R/S 归位）
appraise(event, G, P, character) → ΔM/ΔX
retrieve(cue, G, M, X, character) → F（角色过滤前置）
express(F, M, X, C, character)   → constraints（core 约束 + 角色语气 + 置信措辞）
learn(outcome, trace, character) → Δaccess/Δconf/ΔM（按角色分开）
```

落点同 v0.3 §4.2（`encode` 在 collect/memory/learning；`express` 在 context 注入约束；`retrieve` 在 access）。

## 5. 检索：可及性与抑制

### 5.1 角色前置过滤 + 三量

```
会话 → character_id → 候选集（本角色 + U 白名单字段；narrative 可选排除）→ 打分
```

过滤在打分之前；`character_id` 不进 access 公式，只决定可见性。
（原 v0.4 的 world 过滤替换为：**U 白名单字段** 与 **narrative 标记** 两个前置条件。）

### 5.2 access 打分（归一化 + 与旧打分器对齐）

```
access = clamp01(0.30·rec + 0.35·rel + 0.20·imp + 0.10·goal + 0.05·mood − inh)
rec    = [(1+ln(1+n))·exp(−Δt/τ)] / (1+ln(1+CAP_N))   CAP_N=50
τ = episode 14d / fact 90d / entity 180d
```

与 `scoreEpisode` / `recallOriginals` / `selectFacts` 的映射与 `accessScoring: legacy|shadow|active`
（默认 shadow）见 v0.3 §5.2。

### 5.3–5.5 配额 / 抑制 / 可解释

同 v0.3；explain 行标 `character` 与 `narrative`；抑制 reason 增加 `cross_character`（跨角色负证据，
只在用户可见纠正时写，不按每次过滤写）。

## 6. 体验与人格

### 6.1–6.5

M/X 两层、7 词表、反编造软约束+可观测、元认知三条、episode 存 felt（同 v0.3；
**M 明确只有 valence/energy/affection 三个数值**，若要 arousal 需新增，不在 P2 默认做）。

### 6.6 角色情绪不串

M 按 `character_id` 存；角色的情绪只影响该角色的对话，**不改 U**。（v0.4 的"role mood"概念
在这里就是"M 带 character_id"，不需要单独表。）

### 6.7 人格：每角色一套（user 侧 = R，self 侧 = S）

v0.2 的"persona 扩成 user × character"是对的：同一用户在不同角色那里可以有不同画像（"和不同的人相处"）。
所以 `persona_traits` 的键是 `(character_id, side, trait)`；`core` 不变量（诚实/安全）不参与 persona。
**不需要两套 world traits**（v0.4 的 real/role 两套随 mode/world 作废）。

## 7. 置信度与措辞

- 证据来源：used/ignored 只进 access；conf 只收「用户确认/否定/工具结果」，按**角色**分开计数；
- `simulation`/叙事态里的"对/不对"属于该角色，不影响 U（U 无 conf，只有 confirmed 标记）；
- 公式与措辞映射同 v0.3 §7（拉普拉斯 + 五档话术；**只约束"记忆类断言"**）。

## 8. 数据与接口

### 8.1 schema 演进（重编号，避免和已发布的 P0a 抢版本）

| 版本 | 内容 | 状态 |
|---|---|---|
| **9** | `memory_facts + source_kind/n_plus/n_minus`（P0a） | **已发布 v2.3.4** |
| **10** | P0.5：`character_id`（facts/episodes/entities/persona/mood，基线默认 `'self'`）+ `session_character` 绑定表；`user_profile`（U 层）；`memory_turns.narrative` / facts/episodes 的 `narrative` 标记；索引 `(character_id, …)` | 待做 |
| **11** | P1/P2：`goals` / `experience` / `confidence`（多类型）/ `inhibition` / `episode.felt` | 待做 |

迁移：`ensureColumn` 幂等；`/brain reset` 清全部；新增 `/brain reset character <id>`（只清一个角色）；
导出/搜索/Markdown 标注 `character` 与 `narrative`；记忆库统计默认"当前角色 + U"。

### 8.2 服务方法（追加）

```js
brainCharacter.list/current/set(sessionId, characterId)   // 绑定/切换（显式、常驻可见）
brainUserProfile.list/set({field, value, shareable, safety, confirm})   // U 层，仅白名单字段
// 其余同 v0.3：factsForPrompt(...,ctx)、recallEpisodes(...,ctx)、confidenceOf、confirmFact、
// inhibit/release、explain
```

### 8.3 改哪些文件

| 文件 | 改动 |
|---|---|
| `src/access.js` / `src/felt.js` / `src/appraise.js` | 新增（同 v0.3） |
| `src/db.js` | schema 10：character_id、user_profile、session_character、narrative 标记；迁移 |
| `src/memory.js` | 按角色写/读；U/R/S 归位；接 access；explain |
| `src/context.js` | 角色过滤、U 白名单注入、核心约束（反编造/不编造共同经历） |
| `src/persona.js` | 键扩展到 (character_id, side, trait) |
| `src/mood.js` | M 加 character_id |
| `src/learning.js` | 归因只进 access；conf 按角色计数 |
| `src/consolidator.js` | episode 带 character_id + narrative + felt |
| App | sessions 已有 characterId；补 U 层表/设置页、narrative_level 角标与单轮覆盖 |

## 9. 分阶段

| 阶段 | 内容 | 状态/成本 |
|---|---|---|
| **P0a** | source_kind + conf + 两条元认知 + explain（schema 9） | ✅ 已发布 v2.3.4 |
| **P0.5** | 角色隔离（character_id 必填）+ U 层白名单 + session 绑定 + narrative 标记（schema 10） | 下一步；「串味从第一天就不可能发生」 |
| **P0b** | 确认/否定反馈 → conf ±（按角色） | 小 |
| **P1** | access（shadow→active）+ 配额 + 抑制 + supersession | 中 |
| **P2** | X + 投影表 + episode.felt + 每角色 persona 合并 | 中 |
| **P3** | G + 评估 | 大 |

P0.5 的验收：跨角色召回率 = 0（U 白名单字段除外）；切角色必须显式且常驻可见；
`character_id` 在写入时从会话取、不从参数取；U 层只接受显式声明/安全字段。

## 10. 验收（v0.2 的 10 条 + 埋点）

1–8 同 v0.2（第 6 条 ECE 先记录分桶，样本 ≥200 再定目标；第 7 条编造率先观测）；
9. **角色隔离**：跨角色召回率 = 0（白名单字段除外）；
10. **切换显式**：切角色必须由用户触发；每次切换有可见声明；当前角色常驻可见。

埋点：explain 行带 `character/narrative/conf`；角色切换写事件；每周统计"非当前角色条目被注入"次数（应 0）；
"work 检索里 narrative 标记内容比例"（按开关应为 0）。

## 11. 风险（v0.2 三条 + v0.5 新增）

- 角色串味 / U 层全知 / 补写共同经历（v0.2 已列，兜底见 §2.3–2.4）。
- **U 层被角色误写（v0.5）**：任何角色的自动抽取都不能写 U；U 写入必须用户显式/确认。
- **core 不变量被角色设定覆盖（v0.5）**：安全/诚实/不编造共同经历是 core，角色卡不能改。
- **narrative 覆盖变成模式漂移（v0.5）**：单轮覆盖必须显式、可见、单轮有效。
- **基线是单角色（v0.5）**：`character_id` 默认 `'self'`，多角色验证以 App 为准；否则基线做一套没人用的机制。

## 12. 开放问题

- 目标粒度；mood valence 用当时快照还是当前重估；felt 词表是否允许自定义（同 v0.2）。
- **U 白名单字段的边界**：只放"身份/安全"，还是也放"语言偏好"？（倾向只放身份+安全）
- **narrative 标记的检索默认**：工作检索默认排除叙事态内容，还是只降权？（倾向默认排除，可开关）
- **基线多角色化**：是否值得（当前 DSH profile 单角色）；若不值得，P0.5 只在 App 做，基线只加 `character_id` 占位。
