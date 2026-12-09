# 设计：心智回路 v0.6

> 状态：草案。范围：只做精神部分，不做身体。
> 关联：[`DETAIL.md`](DETAIL.md)、[`DESIGN-fact-scope-v2.3.2.md`](DESIGN-fact-scope-v2.3.2.md)、
> [`DESIGN-anonymous-case-v2.3.3.md`](DESIGN-anonymous-case-v2.3.3.md)。
> 版本链：v0.2（用户原稿，按角色分区）→ v0.3（评审修正）→ v0.4（mode/world，已作废）→
> v0.5（角色分区合并版）→ **v0.6 = v0.5 + v0.2 第三次修订（设备/用户/卡层级、安全字段、能力档案与分级护栏）**，
> 并修正其中「硬安全随能力等级变」的安全漏洞。

## 0. 摘要

把 `dsh-brain` 从"记忆插件"变成"心智回路"，缺六样：**目标、可及性、置信度、即时体验、角色分区、能力分级**。

**要建**：目标栈（G）、可及性（access）、抑制、置信度（C，P0a 已落地）、即时体验（X）、
反编造（软约束+可观测）、按 `character_id` 的隔离 + U 层白名单、能力档案 K 与三级护栏。
**不建**：痕迹消退、情绪劫持、病理、现象学、任何"像人一样犯错"。

## 1. 原则

P1 存储无损、可及性可降；P2 情绪不改"信什么"；P3 只保留"做泛化"的约束（同 v0.3）。

**P4 · 隔离键是"属于谁"，不是"真还是假"。** `character_id` 写入时从会话取，确定、可回溯。

**P5 · 不变量不按角色/能力变。** 硬安全（剂量上限、配伍禁忌、法定红线）、诚实、不编造共同经历、
置信措辞属于 `core`，任何角色、任何能力等级都受同一约束。

**P6 · 能力只影响"说多少、要不要确认"，不影响"该不该拦"。** 硬安全是常量，不是随人变的参数。

## 2. 边界

### 2.1 不做（同 v0.2）

不模拟现象学、疼痛/生理/病理、发展史、"像人一样犯错"；不给每个回答配情绪描写。

### 2.2 层级：设备 → 用户 → 角色卡 → 会话

```
设备（一台）
└── 用户（一个真人）
    ├── U 用户档案（设备级，跨卡共享，仅白名单字段；安全字段 pinned）
    └── 角色卡 c₁ … cₙ（默认互不相通；绑 owner_id，不跨用户）
        ├── 卡设定（人格、语气、基线、narrative_level 默认值）
        ├── 卡记忆 R + S（跨会话累积）
        └── 会话 s₁ … sₘ（和这张卡的多个章节；会话本身无长期记忆）
```

三条定死：

- **记忆挂卡，不挂会话。** 换会话不丢记忆，换卡不共享记忆；会话只有临时状态（当前话题/焦点）。
- **卡不跨用户**（`owner_id`）；App 导入别人的备份时，外来卡**只读**或 **fork 成新卡**，不能静默继承演化。
  "不跨设备"= 同一个用户恢复自己的备份可以继续；换用户/换账号则视为 fork。
- **卡会演化，但要回归基线**（沿用 persona 的 daily regression）。

三层记忆：

| 层 | 归属 | 谁能读 | 例子 |
|---|---|---|---|
| **U** 用户档案 | 用户（设备级） | 所有角色，仅白名单字段 | 名字、过敏、长期禁忌、医疗警告、能力档案 K |
| **R** 角色–用户关系 | 角色 c | 只有 c | 共同经历、关系进展、c 所以为的用户偏好 |
| **S** 角色自身 | 角色 c | 只有 c | 人格、经历、情绪、自我叙事 |

> 工作型还是情景型，是**卡属性 `narrative_level`**（可单轮显式覆盖，见 §2.6），不做会话级模式开关。

### 2.3 共享层只走白名单（含写入规则）

默认：角色 c 看不到 c′ 的任何东西。U 只有一份（一台设备一个用户）。

**写 U 的规则（v0.6 补充，必须写死）**：

| 来源 | 能否写 U | 说明 |
|---|---|---|
| 任何角色的自动抽取 | **不能** | 否则角色 A 的误推断会变成所有角色的共识（"U 层全知"） |
| 用户显式声明（"所有角色都记住：我对青霉素过敏"） | 能 | `source=user_declared`，记 `confirmed=1` |
| 安全字段（过敏/禁忌/医疗警告/紧急联系人） | 能，且 `safety=1`、`pinned=1` | **强制共享、不提供关闭开关**；用户可见可改 |
| 其它（偏好、习惯、关系） | 不能 | 默认落 **R**（按角色隔离） |

- `pinned` 字段：永不衰减、永不抑制、注入时**预留预算**（验收要求 100% 召回，见 §10-11）。
- 由此推论：**同一个用户在不同角色那里可以有不同画像**（R 层），但身份与安全字段（U）一致。

### 2.4 能力档案 K 与三级护栏（v0.6 修正）

#### 2.4.1 能力是**用户级**，不是角色级

`competence(domain)` 描述的是用户，不是角色——否则"在 A 卡是专家、在 B 卡是新手"荒谬且危险。
所以 K 放 **U 层（设备级）**，证据可跨卡聚合；角色只影响**表达语气**，不影响"按什么水平对待"。

```
K(domain) = { declared: novice|practitioner|expert,
              evidence: E(domain) ∈ [0, 0.75],
              level:    combine(declared, E),
              updated_at }
```

#### 2.4.2 证据（同 v0.2，标注为启发式）

| 信号 | 方向 | 权重 | 备注 |
|---|---|---|---|
| 该领域产出次数 | + | 0.30 | 边际递减 `1 − e^(−n/20)`；**产出≠正确**，只当"熟悉度" |
| 用户显式确认/复用 | + | 0.25 | "就这样""按这个来" |
| 用户纠正/否定 | − | 0.40 | 纠正权重必须高于确认 |
| 领域术语密度 | + | 0.15 | **弱代理**：专家对病人说白话、外行抄术语都会反转，只作启发式 |
| 回退（"重来""不对"） | − | 0.30 | 单次即扣 |

- **沉默不算证据**；**坚持最多算 0.05**；`E = clamp(Σ, 0, 0.75)`，`E *= 0.5^(未用天数/180)`。
- `E_max=0.75`：证据只能抬到"熟手"；**专家要么用户声明，要么声明+证据同时满足**。
- 用户可一键覆盖等级；界面常驻显示"当前按 X 对待"；`guardrail_log` 记每次判定（验收 13 可解释）。
- 权重是启发式，先记录分项、样本够了再拟合（不拍脑袋定"准"）。

#### 2.4.3 护栏分三级——但**硬安全不分级**

| 等级 | 适用 | 行为（说明深度/确认方式） |
|---|---|---|
| 跟随 | 专家 + 熟悉领域 | 直接给，末尾一行关键提示（药量/配伍） |
| 提示 | 熟手 / 领域不熟 | 给，标出不寻常处，等一句确认 |
| 说明 | 新手 / 首次 | 给，附依据与禁忌，建议复核 |

**三级都给，没有"因为安全所以不给"这一级**（仅 §2.4.5 的拒绝条件例外）。

但必须区分（v0.6 的关键修正）：

| 层 | 是否随 K/等级变 | 内容 |
|---|---|---|
| **硬安全**（剂量上限、配伍禁忌、过敏禁忌、法定红线） | **永远不变** | 命中就提示/阻断相应操作，**不能"按用户习惯照开"** |
| **说明深度/确认方式** | 随等级变 | 只改"附多少依据、要不要等确认" |
| **不可逆动作**（下单/发送/写入外部系统等工具调用） | **永远要显式确认** | 与能力无关（专家也不该让系统自动执行不可逆动作） |

所以 v0.2 的示例应改成：
> "附子 9 g 超过药典上限（硬限）。我可以按上限给到 6 g；或者你确认后按 9 g 记录为你的决定。剂量要调吗？"
——**提示 + 决定权在用户，但默认动作不能是"照开"**。

#### 2.4.4 角色立场在这里的边界

角色可以有立场、可以提出异议（"这个方我不建议"），但：
- 异议的表达方式可以随角色/等级变；
- **硬安全的判定不随角色变**（core 层，§1-P5）；
- 用户的最终决定要留痕（`guardrail_log.action`），不静默执行。

#### 2.4.5 唯一的拒绝条件

只留给**与用户能力无关、且不可逆**的事（即时人身危险、明确违法）。
其余情况系统应**提出异议并让用户决定**，而不是拒绝，也不是静默照做。

### 2.5 剧情在角色内成立，三条约束不变

1. **不能编造共同经历**："我们上次说过"必须能指到该角色的一条真实记忆（episode/turn id）。
   DSH 插件不能改写模型输出，所以落地为：prompt 约束（没有注入 id 就说不记得）+ 观测日志；
   App 端可在 UI 标来源。（v0.3 已论证，v0.2 的"挂不上就改写"不可实现）
2. **情绪不能改写现实层**：角色情绪只影响该角色对话，不改 U。
3. **出戏必须声明**：支持叙事态的角色，出戏时要说清"刚才是角色的话"。

### 2.6 切换、可见性与 narrative 标记

- 会话绑定一个角色；切角色 = 换一个人，必须显式；当前角色常驻可见。
- `narrative_level` 是卡属性；单轮覆盖必须显式、单轮有效、界面有角标、下一轮回落。
- **v0.6**：turn / facts / episodes 加 `narrative` 标记（一列，不是新轴）；
  工作检索可默认排除叙事态内容（开关），避免同一角色"演完戏回工作"被剧情污染。

### 2.7 落在现有代码上

- 记忆表 `character_id` 必填（基线默认 `'self'`；App 已有）；
- 会话只绑卡：`session_character(session_id, character_id, owner_id, narrative_level)`；
- `persona` 扩成 `(character_id, side, trait)`；
- `context` 按角色过滤（打分之前），pinned 字段预留预算；
- `user_profile`（U）设备级：`field/value/shareable/safety/pinned/confirmed/source`；
- `user_competence(domain, declared, evidence, level, updated_at)` + `guardrail_log`。

## 3. 状态模型

| 代号 | 状态 | 层级 | 现状 | 作用域 |
|---|---|---|---|---|
| G | 目标栈 | 会话/长期 | 缺 | `character_id`（+ 可选 session） |
| F | 工作焦点 | 每轮 | 有 | 每轮现算 |
| E | 情景库 | 长期 | 有 | `character_id` + `narrative` |
| S | 语义库 | 长期 | 有结构（P0a 已加 source_kind/n±） | `character_id` + scope + `narrative` |
| M | 情绪基调 | 小时级 | 有（valence/energy/affection，**无 arousal**） | `character_id` |
| X | 即时体验 | 每轮 | 缺 | `character_id` + session/turn |
| P | 自我与关系 | 长期 | 每侧 4 trait + `characters.definition` | `character_id` × (user/self) |
| C | 置信与来源 | 每条记忆 | **P0a 已有** | `character_id` + (kind,item_id) |
| **K** | **能力档案** | 设备/长期 | **缺** | **用户级**（U 层，跨卡聚合） |

`G/X/C/K` 字段与 v0.5 §3.2 相同，K 见 §2.4.1。

## 4. 算子

```
encode(turn, character)          → ΔE/ΔS/ΔC（U/R/S 归位）
appraise(event, G, P, character) → ΔM/ΔX
retrieve(cue, G, M, X, character) → F（角色过滤前置；pinned 预留预算）
express(F, M, X, C, K, character) → constraints（core 硬安全 + K 分级说明 + 置信措辞 + 角色语气）
learn(outcome, trace, character) → Δaccess/Δconf/ΔM/ΔK（按角色/领域更新证据）
```

`express` 只生成约束、不生成文本（v0.3 论证）。

## 5. 检索（同 v0.5，补 pinned 与 narrative）

- 前置过滤：`character_id` → U 白名单 → narrative 开关 → 打分；过滤在打分之前。
- `pinned`（安全字段）先注入、预留预算、不参与配额与抑制。
- access 公式、归一化、配额、抑制、explain 同 v0.5 §5；explain 行标 `character/narrative/conf`。

## 6. 体验与人格（同 v0.5）

M/X 两层、7 词表与判定顺序、反编造（软约束+可观测）、元认知三条、episode 存 felt；
M 按 `character_id`；persona `(character_id, side, trait)`，不需要两套 world traits。

## 7. 置信与措辞（同 v0.5）

used/ignored 只进 access；conf 只收用户确认/否定/工具结果，按角色分开计数；
U 无 conf（只有 `confirmed`）；措辞五档只约束"记忆类断言"。

## 8. 数据与接口

### 8.1 schema 演进（重编号）

| 版本 | 内容 | 状态 |
|---|---|---|
| **9** | P0a：`memory_facts + source_kind/n_plus/n_minus` | ✅ 已发布 v2.3.4 |
| **10** | P0.5：`character_id` 必填（基线默认 self）+ `session_character` + U 表（含 safety/pinned/confirmed）+ `narrative` 标记 + 索引 | ✅ 已实现 v2.3.5 |
| **11** | P0.6：`user_competence` + `guardrail_log` + 分级护栏策略 | 待做 |
| **12** | P1/P2：`goals` / `experience` / `confidence`（多类型）/ `inhibition` / `episode.felt` | 待做 |

- 迁移：`ensureColumn` 幂等；旧数据 `character_id='self'`、`narrative=0`、U 只迁 `profile.user_name`。
- `/brain reset` 清全部；`/brain reset character <id>` 只清一个角色；导出/搜索标 `character/narrative`。
- App：drift schema +1，与基线同形；U/competence 设备级。

### 8.2 服务方法（追加）

```js
brainCharacter.current/set(sessionId, characterId, {ownerId, narrativeLevel, confirm})
brainUserProfile.list/set({field, value, shareable, safety, confirmed})   // U 层
brainCompetence.get(domain) / setDeclared(domain, level) / explain(domain)
guardrail(domain, pendingAction)   // 返回 {tier, hardChecks, objection, requiresConfirm}
// 其余同 v0.5：factsForPrompt(...,ctx)、recallEpisodes(...,ctx)、confidenceOf、confirmFact、
// inhibit/release、explain
```

### 8.3 改哪些文件

同 v0.5 §8.3，外加：
`src/competence.js`（K 证据、分级、覆盖）、`src/guardrail.js`（硬安全检查 + 三级策略）、
`src/store.js` / `src/db.js`（用户级表）、`src/context.js`（pinned 预算 + 约束注入）；
App：设置页"能力声明/当前档位"、角色切换角标、narrative 开关。

## 9. 分阶段

| 阶段 | 内容 | 状态 |
|---|---|---|
| **P0a** | source_kind + conf + 两条元认知 + explain（schema 9） | ✅ v2.3.4 |
| **P0.5** | 角色隔离（character_id 必填）+ 会话绑定 + U 白名单（含 pinned）+ narrative 标记（schema 10） | ✅ v2.3.5 |
| **P0.6** | 能力档案 K + 三级护栏（硬安全不分级）+ 护栏日志（schema 11） | 待做 |
| **P0b** | 确认/否定反馈 → conf ±（按角色） | 小 |
| **P1** | access（shadow→active）+ 配额 + 抑制 + supersession | 中 |
| **P2** | X + 投影表 + episode.felt + 每角色 persona 合并 | 中 |
| **P3** | G + 评估 | 大 |

## 10. 验收

1–8 同 v0.5（第 6 条 ECE 先记录分桶；第 7 条编造率先观测）；
9. **角色隔离**：跨角色召回率 = 0（U 白名单字段除外）；
10. **切换显式**：切角色必须用户触发；每次有可见声明；当前角色常驻可见；
11. **安全优先**：过敏/禁忌类（`pinned`）在任何角色下召回率 100%，不受抑制/冷却/配额影响（预留预算）；
12. **护栏分级**：同一请求在 expert 与 novice 下**说明深度不同但硬安全检查结果相同**；
    "因为安全所以不给"只允许出现在 §2.4.5 的拒绝条件里；
13. **能力可解释可覆盖**：任意时刻可打印 K 的 `declared/evidence 分项/level`；用户声明一键覆盖；
14. **不可逆动作**：任何不可逆动作（工具调用）在三级护栏下都要求显式确认。

## 11. 风险与兜底

- 评估函数无真值 / felt 模板化 / G 来源不明 / access 参数无数据 / 抑制滥用（v0.2 已列）；
- **角色串味**：`character_id` 必填、写入时从会话取、跨角色召回回归测试；
- **U 层全知/污染**：U 只收显式声明与安全字段；自动抽取不能写 U；
- **补写共同经历**：prompt 约束 + 观测日志 + App 来源角标（不能硬改写输出）；
- **能力误判导致欠警告（v0.6）**：硬安全不随等级变；E 封顶 0.75；纠正权重大于确认；日志可回放；
- **护栏被当成"拒绝开关"（v0.6）**：拒绝仅限 §2.4.5；其余提出异议并留痕；
- **跨设备身份（v0.6）**：`owner_id` 绑定；外来卡只读/fork。

## 12. 开放问题

- 目标粒度；mood 快照 vs 当前重估；felt 词表是否允许自定义（同 v0.2）；
- U 白名单边界（只放身份+安全，还是也放语言偏好？倾向只放身份+安全）；
- narrative 标记的检索默认（排除还是降权？倾向默认排除、可开关）；
- 基线多角色化是否值得（基线单角色，P0.5 先做数据层默认 self；多角色验证以 App 为准）。
