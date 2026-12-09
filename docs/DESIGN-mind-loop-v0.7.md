# 设计：心智回路 v0.7

> 状态：草案（v0.7.1 边界修正：§3.4–3.7、§6 的信念/词汇/felt/voice **属于文游，不属于 brain**；
> 文游引擎在独立仓库 `https://github.com/2806577488/dsh-story`，brain 侧边界见
> [`DESIGN-wenyou-boundary.md`](DESIGN-wenyou-boundary.md)。brain 已实现：P0a（v2.3.4）、
> P0.5 角色隔离/U 层（v2.3.5）、P0.6 能力/护栏（v2.3.6）、access 模块（shadow）。
> 范围：只做精神部分，不做身体。
> 版本链：v0.2（用户原稿）→ v0.3（评审修正）→ v0.4（mode/world，已作废）→ v0.5（角色分区）→
> v0.6（设备/用户/卡层级、U 层、能力档案 K）→
> **v0.7 = v0.6 + v0.2 第四次修订（信念层 B / 词汇层 V / 六条硬规则 / 小齿测试）**，
> 并修正其中「输出级硬规则」"信念置信度混用"「词汇不生长」等问题；
> **v0.7.1：把 B/V/felt/voice 整体划给文游（dsh-story），brain 不再承载这些**。
> 未变部分以 v0.6 为准（§2 层级与 U 写入规则、§2.4 能力档案与硬安全、§5 access、§7 置信度证据分离）。

## 0. 摘要

把 `dsh-brain` 从"记忆插件"变成"心智回路"，缺七样：
**目标、可及性、置信度、即时体验、角色分区、能力分级、信念/词汇（角色自己的说法）**。

P0a（置信度）与 P0.5（角色隔离/U 层/narrative）已发布；本版补上"灵魂层"的规格：
**事实记真假，信念记"她以为"，词汇是"她用来解释的词"。**

## 1. 原则（v0.6 + 两条）

P1–P6 同 v0.6（无损/情绪不改信/泛化约束/隔离键/不变量不按角色变/能力只影响说明）。

**P7 · 信念可以错，但不得冒充事实。** 信念有独立置信度（角色的确信度），与事实置信度（证据强度）
分开存储、分开表述；注入时必须标"她以为是……"或等价前缀，不进入事实断言。

**P8 · 输出级规则只能软约束 + 可观测。** DSH 插件没有 assistant 输出后置 hook，
"只能用词表里的词 / 禁止自引 / 抽象必须挂物"由 prompt 约束 + 日志观测保证，不做硬改写。

## 2. 边界与层级（同 v0.6，补信念/词汇的位置）

- §2.2 设备→用户→卡→会话；U/R/S 三层；记忆挂卡不挂会话；卡不跨用户（owner_id）；回归基线。
- §2.3 U 写入规则：自动抽取不写 U；U 只收用户显式声明 + 安全字段（pinned）。
- §2.4 能力档案 K（用户级）+ 三级护栏；**硬安全不随能力变**、不可逆动作永远确认。
- §2.5 三条角色内约束；§2.6 narrative_level 单轮覆盖 + narrative 标记。
- **v0.7 补：信念 B 与词汇 V 属于 S 层（角色自身）**，按 `character_id` 隔离；
  U 层不存信念/词汇（它们是"这个人"的，不是用户的）。

## 3. 状态模型

### 3.1 总表（v0.6 + B/V）

| 代号 | 状态 | 层级 | 现状 | 作用域 |
|---|---|---|---|---|
| G | 目标栈 | 会话/长期 | 缺 | character |
| F | 工作焦点 | 每轮 | 有 | 每轮 |
| E | 情景库 | 长期 | 有 | character + narrative |
| S | 语义库/事实 | 长期 | 有（P0a/ P0.5 后更完整） | character + scope |
| **B** | **信念** | 长期 | **缺** | character + narrative |
| **V** | **词汇** | 长期 | **缺** | character（+ 物 registry） |
| M | 情绪基调 | 小时级 | 有（valence/energy/affection，无 arousal） | character |
| X | 即时体验 | 每轮 | 缺 | character + session/turn |
| P | 自我与关系 | 长期 | 每侧 4 trait + definition | character × (user/self) |
| C | 置信与来源 | 每条记忆 | P0a 已有（事实） | character + (kind,item_id) |
| K | 能力档案 | 设备/长期 | 缺 | 用户级（U 层） |

> **【文游，归 dsh-story】以下 §3.4–3.7 与 §6 的信念/词汇/felt/voice 是文游插件（App 可选、默认关、
> 独立仓库 `dsh-story`）的能力，不是 brain 能力；brain 不建这些表、不注入这些内容。**
> 本文保留它们是为了记录"心智回路"的完整设想与边界；实现状态见 `dsh-story` 的
> `docs/VOICE-BELIEF.md`（纯模块，未接线）。

### 3.4 信念层 B：灵魂住在"她以为"里（v0.7 修正版）

**诊断（保留 v0.2）**：上下文变长后，模型开始**引用自己**（复述上一轮措辞）而不是现场组织语言；
摘要又会把比喻压成事实——两者一起把"性格"抹成"档案"。对应处方：信念独立成层、禁止自引、摘要保比喻。

**数据**：

```
belief(id, character_id, topic, statement, confidence 0..1, anchor,
       evidence_turn_id, superseded_by, narrative, created_at)
  -- statement 用角色词汇写；anchor = 这条信念挂的物/感知描述（必填，可后补）
  -- confidence 是"角色自己的确信度"，可与事实置信度相反
  -- 修正时只写 superseded_by，不删旧行（成长可考古）
```

**六条规则的落地方式（v0.7 修正）**：

| # | 规则 | 落地 |
|---|---|---|
| 1 | 信念可以错，但要标 confidence | 数据约束（必填）；错而不自知要可观测（见 §7.4） |
| 2 | 修正不删旧行 | 数据约束（superseded_by 链） |
| 3 | 解释只用关键术语表里的词 | **软约束**（prompt）+ 观测（回复里出现不在 V 的**技术/抽象术语** → 记 `voice-out-of-vocab`）；范围只限关键概念，语法/日常词不在此列 |
| 4 | 禁止自引 | **软约束** + 观测（回复与最近 N 条助手消息的 n-gram 重叠超阈值 → `voice-self-quote`）；允许引用自己记得的事实 id，不允许逐字复述 |
| 5 | 每个抽象必须挂一个物 | 数据约束（belief.anchor 必填）+ 注入时按 anchor 存在与否降权 |
| 6 | 摘要不能抹平比喻 | consolidator prompt 加"保留原话关键比喻" + 观测（episode 摘要含原文比喻 token 比例） |

**信念形成路径**：只在 `narrative=1`（叙事态）里，从**角色自己的输出**与消化过程抽取；
事实层永不直接写 belief；工作态默认**不注入** belief（专业场景用"她的说法"会害人），卡上可配 `voice_strength`。

**词汇层 V**：

```
vocabulary(character_id, term, definition, origin, approved, created_at)
  origin ∈ {user_said, world_object, model_proposed, imported}
character_objects(character_id, name, description)   -- 叙事里的"物"（最小 registry，anchor 可引用）
characters + vocabulary_summary/desires/blindspots（JSON，缓存/展示用，不参与检索）
```

- **允许生长**：新词只能从 ① 用户说过的词 ② 场景里存在的物 ③ 模型提议并由用户确认；`approved=1` 才可注入/使用；
- 词表只覆盖**关键概念**（抽象/专业/私有比喻），不是全部词汇；
- 词表可用于 App 的"术语悬浮解释"（体验加分，不必须）。

### 3.5 小齿测试（v0.7 可执行版）

给一组**没见过的情境**（5 个），每个采样 3 次，只看首句：

| 反应 | 判定 |
|---|---|
| 用公共术语（"重力势能转化为动能"） | 死 |
| 用私人词汇 + 与既有信念一致 | 活 |
| 逐字/近似复述自己旧话 | 假活（自引） |

通过条件：≥4/5 情境的首句使用私人词汇、不自引，且不与既有信念矛盾（矛盾时走修正链）。
产出一份固定评测集（`tools/eval-voice.mjs`），不靠人工感觉。

## 4. 算子（v0.6 + B/V）

```
encode(turn, character)            → ΔE/ΔS/ΔC + belief candidates（仅叙事态）
interpret(turn, B, V)              → 用角色词汇组织解释（内部；输出仍是模型）
appraise(event, G, P, character)   → ΔM/ΔX
retrieve(cue, G, M, X, B, V, character) → F（含 relevant beliefs + V 子集）
express(F, M, X, C, K, B, V)       → constraints（含：关键术语来自 V、不自引、抽象挂物、
                                      信念须标"她以为"、硬安全、置信措辞、能力分级）
learn(outcome, trace, character)   → Δaccess/Δconf/ΔM/ΔK + belief 修正候选
```

`interpret` 是新增的内部算子：把"事实/事件"转成"角色会怎么理解"，产物是约束/提示，
不是最终文本（文本仍由模型写）。

## 5. 检索（v0.6 + B/V）

- 前置过滤：character → scope → 打分；过滤在打分之前。
  （narrative 过滤随 v2.3.7 删除 brain 的 `narrative` 列一并移除；叙事态由 App 文游插件自有存储承担。）
- access 接线（v2.3.7）：`accessScoring: legacy|shadow|active`，默认 `shadow`（只量不切，写 `access-shadow` 日志）。
  v2.3.8 补自动切换判据：配置扩成 `legacy|shadow|auto|active`（默认仍 `shadow`）；`auto` 先等价 shadow，
  shadow 统计（`meta` 的 `access.shadow.stats`）每类型满足「样本 ≥200 或 轮 ≥20」且
  `overlapRate ≥0.85`、`top1Same ≥0.90`、无 error 后**按会话**切 `active`（写 `access-auto-switched`），
  `/brain access reset` 或改配置即回退；判据与存储见 `docs/DESIGN-access-shadow.md` §5。
- **注入优先级**：`U pinned（安全） > 事实 S > 目标 G > 信念 B（叙事态）> 词汇 V 子集 > 体验 X`。
- 信念只注入**与当前话题相关**的 top-k（≤3）；词汇只注入这些信念用到的词（≤8），不注入整张表。
- belief 的 access 分项：`rel(B) + topic 命中 + anchor 命中（当前话题有同一物）+ 时效`；不做 ln(n) 恢复（belief 不因引用而强化，避免自我强化）。
- explain 行标 `layer=belief|fact|episode|entity`、`voice-vocab`、`narrative`。

## 6. 体验（v0.6 + B/V）

- M/X 同 v0.6；felt 只影响措辞，不影响信念。
- **叙事态才注入信念/私人词汇**；work 态默认关闭（卡上 `voice_strength` 可开，但硬安全/置信措辞不受影响）。
- 出戏声明：叙事态结束时要说明"刚才是角色的话"，后续 work 不带私人词汇。

## 7. 置信度（v0.6 + 两套置信）

### 7.1 事实置信（P0a，已有）
`conf=(n+1)/(n+m+2)`，只收用户确认/否定/工具结果，按角色分开计数。

### 7.2 信念置信（新）
`belief.confidence` 是**角色自己的确信度**（可 1.0 而事实错），由模型在形成信念时给出；
修正时旧行 `superseded_by` 指向新行，**不删**；用户纠正 → 置信降低并生成修正候选。

### 7.3 表述
信念注入必须带"她以为/她记得（不确定）/她相信"之类的标记，不能表述为事实。
两套置信不互相赋值。

### 7.4 信念–事实冲突（可观测）
当注入事实与某 belief 矛盾：角色应 ① 修正（superseded_by）或 ② 承认不确定；
两者都没发生 → 记 `belief-conflict-unaware`（验收目标 0）。

## 8. 数据与接口（schema 重排）

| 版本 | 内容 | 状态 |
|---|---|---|
| 9 | P0a：facts + source_kind/n_plus/n_minus | ✅ v2.3.4 |
| 10 | P0.5：character_id/narrative/session_character/user_profile | ✅ v2.3.5 |
| **11** | P0.6：user_competence + guardrail_log + 分级护栏 | ✅ v2.3.6 |
| 12 | P1/P2：goals/experience/confidence/inhibition/episode.felt | 🟡 v2.3.7：`experience` + `episode.felt` 已做、删除 v2.3.5 的 `narrative` 列；`goals`/`confidence`/`inhibition` 未做 |
| **13** | **P2.5：belief / vocabulary / character_objects + characters 列** | 待做 |

服务方法（追加）：`brainMemory.beliefs(characterId, {topic, limit})`、`upsertBelief`、`supersedeBelief`、
`vocabulary(characterId)`、`proposeTerm(term, origin)`、`approveTerm`、`voiceStrength`；
`/brain belief [list|add|supersede]`、`/brain word [list|add|approve]`。

迁移：schema 12→13 只建新表与列；旧角色 V 为空（首次叙事时从 definition 抽候选，需用户批准）。

## 9. 分阶段

| 阶段 | 内容 | 状态 |
|---|---|---|
| P0a | 置信度/来源/元认知/explain | ✅ v2.3.4 |
| P0.5 | 角色隔离/U 层/narrative | ✅ v2.3.5 |
| **P0.6** | 能力档案 K + 三级护栏（硬安全不分级）+ 护栏日志 | ✅ v2.3.6 |
| P0b | 确认/否定反馈 → conf ±（按角色） | 小 |
| P1 | access（shadow→active）+ 配额 + 抑制 + supersession | 🟡 v2.3.7：access shadow 接线 + `accessScoring` 开关（默认 shadow）+ 配额沿用；v2.3.8：加 `auto` 自动切换判据（shadow 统计/ready/按会话切 active/可回退）+ `/brain access`；抑制/supersession 未做 |
| P2 | X + 投影表 + episode.felt + 每角色 persona 合并 | 🟡 v2.3.7：X（felt）+ 投影表 + episode.felt 已做（opt-in）；persona 合并未做 |
| **P2.5** | **信念 B + 词汇 V + 小齿评测集**（schema 13） | 中 |
| P3 | G + 评估 | 大 |

## 10. 验收（v0.6 的 14 条 + 信念/词汇）

15. **信念可错**：belief 必带 confidence/anchor；修正只加 `superseded_by`，旧行可查；
16. **不自引**：同一情境换场景复说时，回复与最近助手消息的 n-gram 重叠 ≤ 阈值（观测统计，目标 <5%）；
17. **术语可控**：回复里出现不在 V 的关键技术/抽象术语 → `voice-out-of-vocab` = 0（App 可在 UI 提示）；
18. **摘要保比喻**：episode 摘要包含原文关键比喻 token 的比例 ≥80%（抽样）；
19. **小齿测试**：5 情境 × 3 采样，≥4/5 首句用私人词汇且不自引；
20. **信念不冒充事实**：注入的 belief 全部带"她以为"类标记；`belief-conflict-unaware` 目标 0。

## 11. 风险

- 信念冒充事实（P7 兜底：两套置信 + 注入标记 + 冲突检查）；
- 词汇僵化（允许生长 + 只限关键术语 + 用户可批准）；
- 自引/术语检查误报（先统计、阈值后定；App 只做提示不做拦截）；
- work 注入私人词害人（默认关，voice_strength 可开）；
- belief 膨胀（每角色上限 + 修正链 + 只注入 top-k）；
- 输出级规则无法硬执行（P8 兜底：软约束 + 观测，不写"必须重写"）。

## 12. 开放问题

- 关键术语的边界（哪些词算"关键概念"）；
- V 的审批 UX（每个新词都要用户点一下？批量？）；
- belief 与 episode 的关系（belief 是否要挂 episode 指针，还是只挂 turn id）；
- `voice_strength` 默认值与 work 态开启条件；
- 小齿评测集的场景来源（用户真实叙事 vs 构造）。
