# 设计：心智回路 v0.4

> 状态：草案（v0.4 = v0.3 的评审修订 + 并入 v0.2 修订版的「模式/世界」分区）。
> 范围：只做精神部分，不做身体。
> 关联：[`DETAIL.md`](DETAIL.md)、[`DESIGN-fact-scope-v2.3.2.md`](DESIGN-fact-scope-v2.3.2.md)、
> [`DESIGN-anonymous-case-v2.3.3.md`](DESIGN-anonymous-case-v2.3.3.md)。
>
> 版本说明：v0.2 是用户整理的原稿（含 §2 模式/世界分区，保留不动）；v0.3 修了评审提出的
> 「反编造不可硬校验 / 置信度混用使用率 / 新表缺作用域 / access 未归一化 / P0 依赖错位」；
> v0.4 把 v0.2 的 mode/world 正式并入主设计，并补上它缺的**写入闸门、轮次级模式、fiction 作用域、
> 情绪/人格/目标的 world 处理、验收埋点**。

## 0. 摘要

把 `dsh-brain` 从"记忆插件"变成"心智回路"，缺五样东西：**目标、可及性、置信度、即时体验、模式边界**。

其余部分（原文无损、作用域隔离、睡眠期整固、召回学习）已经是对的，不动。

**要建**：目标栈（G）、可及性衰减（access）、抑制（inhibition）、置信度（C）、即时体验（X）、
矛盾/时效（supersession）、反编造（软约束 + 可观测）、工作/模拟两种模式与 `real`/`fiction` 世界标签。
**不建**：痕迹消退、情绪劫持、病理、现象学、任何"像人一样犯错"。

## 1. 原则

**P1 · 存储无损，可及性可降。** 记忆只有"在不在""多容易想起""要不要压住"三个问题；
删除只能由用户显式触发，被否定/过期的记忆是**抑制**或 **superseded**，不是删除。

**P2 · 情绪只调制"怎么说"和"先想什么"，不调制"信什么"。** 改排序与措辞，不改事实判断、置信度、断言强度。

**P3 · 只保留"做泛化"的约束。** 判据：这个人类特征在替谁省什么（表见 v0.2 §1，不变）。

**P4 ·（v0.4 新增）世界随记忆存，模式随会话走。**
一条记忆属于哪个世界（`real` / `fiction`）是它的永久属性；会话当前在哪个模式是**显式状态**。
两者都不参与"这条记忆有多重要"的打分，只决定"能不能被看见/写进哪里"。

## 2. 边界：什么不做，什么分区做

### 2.1 不做的清单（同 v0.2）

不模拟现象学、疼痛/生理/病理、发展史、"像人一样犯错"；不给每个回答配情绪描写。

### 2.2 两个维度（采纳 v0.2 §2.2，补语义）

| 维度 | 取值 | 存在层 | 决定 |
|---|---|---|---|
| **mode** | `work` / `simulation` | **会话级 + 轮次级历史**（见 §2.5） | 能读哪个 world、能写哪个 world、允许哪种剧情 |
| **world** | `real` / `fiction` | **每条记忆上的永久标签** | 这条记忆属于现实层还是虚构层 |

| | `work` 工作对话 | `simulation` 情景模拟 |
|---|---|---|
| 叙事 | 只回顾（"上次你说周三交"） | 可前置、可演绎 |
| 情绪 | 只影响措辞 | 角色内可以浓，可以影响"选哪个说法"（但**不进 real 的 M**，见 §6.6） |
| 写入 | 只进 `real` | AI 的话进 `fiction`；**用户的话见 R1 细化** |
| 读取 | 只读 `real` | 读 `real` + **当前 fiction_id 的 `fiction`**（不是所有 fiction） |
| 元认知 | 必须显式 | 角色内可不显式，**出戏时必须显式** |

**world 与 v2.3.2 的 scope 正交**：scope 回答"这条属于谁/哪场对话"（character/session/entity/global），
world 回答"这条属于哪个世界"。过滤顺序：先 `character_id` → 再 `world`（+fiction_id）→ 再 scope →
再打分。**world 过滤必须在打分之前**，否则 fiction 条目会占掉 real 的名额（采纳 v0.2 §5.1）。

### 2.3 三条硬规则（采纳 v0.2 §2.3，R1 细化）

**R1 · 模拟只发生在 AI 一侧。用户说的话，永远进 `real`。**

**但 R1 需要拆成两件事**（v0.4 的修正，v0.2 只写了第一件，会留下污染口子）：

| 动作 | 规则 |
|---|---|
| **原文归属** | 用户消息永远 `world='real'`（原文就是用户真的说过的话） |
| **语义抽取** | `simulation` 模式下，**从用户消息抽事实/实体要打标或跳过**：默认 `source_kind='roleplay'`（新来源种类），不参与 real 事实的注入与置信度；只有用户明确"这不是演的"时才回升为 `user_said` |

否则用户在模拟里说"我其实是龙族王子/你是我失散的妹妹"，会被当成 real 事实，
正是"剧情污染现实层"——而 R1 的字面写法恰好允许它发生。

**R2 · 切换必须显式，且可退出。** 用户说"来演一个……"才进 `simulation`；检测到扮演语言只
**提议**，不自动切；"回到正题"/工作信号 → 退出并声明；**不因对话变长自动切**（漂移是唯一致命伤）。

**R3 · 模式常驻可见。** 注入里带一行 `当前模式：工作/模拟（模拟世界：<fiction_id>）`；App 界面上常驻角标。

### 2.4 为什么 `work` 里必须关掉剧情（保留 v0.2 的论证）

三个问题只在剧情污染现实层时成立：没法判断对错、自己吃自己、编造共同经历；
最实际的危害是**用户开始照顾 AI 的情绪**。simulation 里三者自动消解（用户知道在演、数据隔离、随时出戏）。

### 2.5 v0.4 补的三处落点

1. **模式有轮次级历史**：只存"会话当前模式"不够——同一会话前 20 轮是工作、后 10 轮在演，
   出戏后要能解释"刚才那是角色说的"。所以 `memory_turns.mode` 记**这一轮当时的模式**
   （`work|simulation`），`session_mode` 记当前状态。
2. **fiction 有作用域**：`fiction_id` 标识一个"故事/场景"，只有 `world='fiction' AND fiction_id=当前场景`
   的条目在 simulation 里可见；否则 AI 会把**另一个角色扮演里的设定**当成当前剧情（跨 fiction 串味）。
   建议 `fiction_id` 由用户显式创建（"开个新故事"），同一 fiction 可跨会话续写。
3. **用户话的"存原文 vs 抽事实"分离**（R1 细化）：见上表。

## 3. 状态模型

### 3.1 总表

| 代号 | 状态 | 层级 | 现状 | 作用域 |
|---|---|---|---|---|
| **G** | 目标栈 | 会话/长期 | **缺** | `character_id` + `world`（simulation 目标不参与 work 的 G） |
| **F** | 工作焦点 | 每轮 | 有（context 注入） | 每轮现算 |
| **E** | 情景库 | 长期 | 有（`memory_turns` + `memory_episodes`） | `character_id` + `world` + `fiction_id`；turn 带 `mode` |
| **S** | 语义库 | 长期 | 有结构（kind/weight/hits/norm/scope/source_session），缺置信度与来源种类 | `scope_kind/scope_id` + `world` + `source_kind` |
| **M** | 情绪基调 | 小时级 | 有：valence / energy / affection（**3 个数值**）+ status 文本（无 arousal） | `character_id` + **`world`**（见 §6.6） |
| **X** | 即时体验 | 每轮 | **缺** | `character_id` + `session_id/turn` + `world` |
| **P** | 自我与关系 | 长期 | 每侧 4 trait + `characters.definition` + self 侧 relation 事实 | `character_id` + **两套**（real / role，见 §6.7） |
| **C** | 置信与来源 | 每条记忆 | 有 `source_session`、`entities.source`；缺 `source_kind` 与计数 | `character_id` + `(kind,item_id)` |

> `mode` 不入状态表，它是会话状态；`world` 是每条记忆/状态的标签。

### 3.2 字段

```
-- P0a（schema 9）：置信度与来源，先不碰 world
memory_facts + source_kind TEXT DEFAULT 'consolidated'   -- user_said|inferred|tool_result|roleplay|consolidated
              + n_plus INTEGER DEFAULT 0
              + n_minus INTEGER DEFAULT 0

-- P0.5（schema 10）：模式/世界边界
session_mode(session_id PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'work',
             fiction_id TEXT, confirmed_at TEXT)
memory_turns     + mode TEXT NOT NULL DEFAULT 'work'         -- 这一轮当时的模式
memory_episodes  + world TEXT NOT NULL DEFAULT 'real' + fiction_id TEXT
memory_facts     + world TEXT NOT NULL DEFAULT 'real' + fiction_id TEXT
entities         + world TEXT NOT NULL DEFAULT 'real' + fiction_id TEXT

-- P1/P2（schema 11+）：与 v0.3 相同，按下表补作用域
goals(id, character_id, world, fiction_id, parent_id, text, priority, status, source, opened_at, closed_at)
experience(id, character_id, session_id, world, turn, label, intensity, at)
confidence(kind, item_id, character_id, n_plus, n_minus, source_kind, updated_at,
           PRIMARY KEY(kind,item_id,character_id))
inhibition(item_id, kind, character_id, reason, strength, expires_at)
```

`confidence` 的校准**按 world 分开统计**：fiction 的确认/否定不计入 real 的 ECE，
否则角色扮演把现实置信度带偏。

## 4. 算子

### 4.1 签名

```
encode(turn, mode)              → ΔE/ΔS/ΔC（带 world/fiction_id/mode）
appraise(event, G, P, mode)     → ΔM/ΔX（real 的 M 只在 work 更新）
retrieve(cue, G, M, X, mode)    → F（world 过滤前置）
express(F, M, X, C, mode)       → constraints（含"当前模式/不许装"这类约束）
learn(outcome, trace, mode)     → Δaccess/Δconf/ΔM（按 world 分开计数）
```

### 4.2 落点（相对 v0.2 的修正）

| 算子 | 落点 |
|---|---|
| `encode` | `collect.js`（采集 + 记 mode）+ `memory.js`（事实写入 + `source_kind`）+ `learning.js`（归因计数，只进 access） |
| `appraise` | 新增 `src/appraise.js`；`mood.js` 接 world（见 §6.6） |
| `retrieve` | `src/access.js` + `memory.js`；world 过滤在取候选前 |
| `express` | `src/context.js` 注入约束（模式行 + 置信措辞 + 不编造 + 出戏声明） |
| `learn` | `learning.js`（access/归因）+ 新 conf 计数（按 world） |

## 5. 检索：可及性与抑制

### 5.1 三个量 + world 前置过滤

存在性 / 可及性 / 抑制（同 v0.3 §5.1）。取候选顺序：

```
character_id → world（work: real；simulation: real + 当前 fiction_id 的 fiction）→ scope → 打分
```

过滤在打分之前，且 simulation 里 `fiction` 同分优先（但不允许把 fiction 顶进 work）。

### 5.2 打分（归一化 + 与旧打分器对齐）

```
access(i) = clamp01(0.30·rec + 0.35·rel + 0.20·imp + 0.10·goal + 0.05·mood − inh)
rec(i)  = [(1 + ln(1+nᵢ)) · exp(−Δtᵢ/τₖ)] / (1 + ln(1+CAP_N))   -- CAP_N=50，归一化后 ≤1
rel/imp/goal/mood/inh 定义与 v0.3 §5.2 相同
τₖ = episode 14d / fact 90d / entity 180d
```

与现有三套打分器的映射、`accessScoring: legacy|shadow|active`（默认 `shadow`）见 v0.3 §5.2。

### 5.3 配额 / 5.4 抑制 / 5.5 可解释

同 v0.3 §5.3–5.5。v0.4 补充：

- 配额在 **world 过滤之后**分配（work 只有 real，simulation 两类各占配额）；
- 抑制 reason 增加 `world_mismatch`（本该出现在 work 的 fiction、或反过来的条目的负证据），
  但**不按每次过滤写记录**（只在用户可见的串味纠正时写）；
- explain 行带 world/fiction：`#12 [episode|fiction:fic-7] 0.71 = rec .18 … conf .62(src=inferred)`。

## 6. 体验与人格

### 6.1 两层（同 v0.3；M 明确 3 数值）

M = valence/energy/affection（+status 文本）；X = 每轮稀疏标签（7 词表，最多 2 个）。

### 6.2 投影表（固定判定顺序，同 v0.3 §6.2）

### 6.3 反编造：软约束 + 可观测（v0.3 修正，保留）

当前 DSH 插件没有 assistant 输出后置 hook；`llm/stream` 是全局机制，不适合业务插件。
所以：prompt 约束（只用本次 felt 词表）+ 日志观测（记录 felt 与回复中的第一人称情绪短语），
硬校验列为"依赖 DSH 输出 hook / App 客户端"的后续项。

### 6.4 元认知

`conf < 0.4` → "我没把握"；`source_kind = inferred` → "这是我猜的"（P0a 即可）；
`access < 0.25` → "我想不起来了"（P1）。simulation 里可以少显式，**出戏时必须显式**。

### 6.5 连续性

episode 存 `felt` 快照（JSON）+ `world/fiction_id`；`experience` 存每轮稀疏标签（带 world）。

### 6.6（v0.4 新增）模拟里的情绪不许带回 work

M 是"小时级基调"，如果 simulation 的浓烈情绪写进 real M，用户回到工作对话时会遇到一个
"还沉浸在戏里"的助手——这正是 v0.2 §2.4 说的"自己吃自己"。

规则：
- `work` 模式：M 更新写 real（免费）。
- `simulation` 模式：M 更新写**角色情绪**（`mood_state` 加 `world` 维，或单独 `role_mood` 表，
  key = `character_id + fiction_id`）；real M **不因演剧情变化**（可以让它缓慢回归基线，但不被剧情推动）。
- 出戏时声明："刚才那些是角色的话，我本人还在这儿。"

### 6.7（v0.4 决定）人格存两套 traits：real 一套、role 一套

用户在 v0.2 里把这条留成选择（"也可以只用一套、靠 mode 调权重"）。**我的建议是两套**，理由：

1. **一套会把两种行为平均掉**：trait 是从行为估计的参数；工作对话里的克制 + 角色扮演里的外放
   平均出的值，描述的不是任何一个。两套各自可解释。
2. **两套的"串味"风险更低**：role traits 只在 simulation + 当前 fiction 里可见，
   永远不进 real 的画像注入。
3. **成本很小**：`persona_traits` 加 `world/fiction_id` 维（或新建 `role_traits`），
   写入时按 mode 归到对应套装；real 套装仍按天回归基线，role 套装跟随剧情、fiction 关闭时可丢弃。
4. **"人格分裂"不是问题**：用户看到的是"这个人工作里是 A、戏里是 B"，而不是同一场景里摇摆。

实现时机：P2（和 X 一起），不在 P0.5 做（P0.5 只做"边界"）。

## 7. 置信度与措辞

### 7.1 证据来源（v0.3 修正，保留）

- used/ignored（检索归因）→ **只进可及性**，不进 conf；
- conf 只收：用户确认 / 用户否定纠正 / 工具结果，按 **world 分开计数**；
- `simulation` 里用户对角色设定的"对/不对" → 记到 fiction 的 conf，不影响 real；
- 同一 subject 出现冲突值 → 旧值 `superseded`（P1）。

### 7.2 措辞映射（同 v0.3；只约束"记忆类断言"）

### 7.3 语气

real 的语气只由 real M 调；simulation 的语气由 role M 调（可以更浓）。表面层，可关。

## 8. 数据与接口

### 8.1 schema 演进（分两步，避免和 P0a 抢同一个版本号）

| 版本 | 内容 |
|---|---|
| **9（P0a）** | `memory_facts + source_kind/n_plus/n_minus`（置信度/来源） |
| **10（P0.5）** | `session_mode` 表；`memory_turns.mode`；`memory_facts/memory_episodes/entities + world/fiction_id`；索引 `(world, fiction_id)`；旧数据默认 `real`/`work` |
| **11（P1/P2）** | `goals/experience/confidence/inhibition` + `persona_traits/role traits` + `mood_state.world` + `memory_episodes.felt` |

迁移：`ensureColumn` 幂等；`/brain reset` 清全部；`/brain reset real`（可选）只清 real。
**导出/搜索/Markdown 镜像**要标注 world/fiction，默认"记忆库统计"只算 real，fiction 单独列。

### 8.2 服务方法（追加）

```js
// P0.5
brainMode.get(sessionId) / set(sessionId, mode, {fictionId, confirm})
brainFiction.list/create/close
// P1/P2 同 v0.3：factsForPrompt(...,ctx)、recallEpisodes(...,ctx)、confidenceOf、confirmFact、
// inhibit/release、explain
```

### 8.3 改哪些文件

同 v0.3 §8.3，外加：`src/collect.js` 记 `mode`；`src/mood.js` 接 world；`src/persona.js` 两套 traits；
`src/store.js`（session_mode 读写）；App 侧 `sessions` 表加 mode/activeFictionId。

## 9. 分阶段

| 阶段 | 内容 | 成本 | 收益 |
|---|---|---|---|
| **P0a** | source_kind + conf 计数 + 两条元认知 + explain（schema 9） | 小 | 幻觉↓、可追溯 |
| **P0.5** | **mode 开关 + world 列 + turn.mode + fiction_id + world 前置过滤 + 模式可见**（schema 10） | 小–中 | 剧情不污染现实层；后面所有"像人"功能的前提 |
| **P0b** | 用户确认/否定检测 → conf ±（按 world） | 小 | 置信度开始有真数字 |
| **P1** | access（shadow→active）+ 配额 + 抑制 + supersession | 中 | 串味↓、垄断↓、矛盾可处理 |
| **P2** | X + 投影表 + episode.felt + 两套 traits + 角色情绪 | 中 | 对话像人，且不串到工作模式 |
| **P3** | G + 评估 | 大 | 补齐缺失箭头 |

**P0.5 验收要点**（可独立上线）：`work` 模式下 fiction 召回 = 0；无确认的自动切换 = 0；
出戏声明可见；`session_mode`/`turn.mode` 落库可回溯。

## 10. 验收（v0.2 的 10 条 + 埋点）

1–8 同 v0.2（注：第 6 条 ECE 先记录分桶统计，样本 ≥200 再定目标；第 7 条编造率先观测）；
9. **世界隔离**：`work` 模式下 fiction 条目召回率 = 0；
10. **切换显式**：无用户确认的自动模式切换次数 = 0；每次切换都有可见声明。

埋点：每次注入的 explain 行带 `world/fiction`；模式切换写 `mode_history`（或复用 `memory_events`）；
每周统计"work 里出现 fiction 词"的次数（应为 0）。

## 11. 风险（v0.2 三条 + v0.4 新增）

- 模式漂移 / 用户忘了在演 / fiction 泄漏到工作（v0.2 已列，兜底 R2/R3/前置过滤）。
- **用户话污染 real（v0.4）**：R1 原文归属没问题，但语义抽取必须按 mode 打标/跳过（§2.3）。
- **跨 fiction 串味（v0.4）**：simulation 只读当前 `fiction_id`，不能读所有 fiction。
- **角色情绪带回 work（v0.4）**：real M 不被 simulation 推动；role M 单独存。
- **两套 traits 的实现成本/漂移**：role 套装只在 fiction 内可见，fiction 关闭即可丢弃。

## 12. 开放问题

- 模式粒度：**建议会话级主模式 + 轮次级历史**，不做"每轮自由切换"（会破坏 R2/R3 的可解释性）。
- persona 两套 vs 一套：**建议两套**（§6.7 已给理由），实现放 P2。
- fiction 生命周期：显式创建/关闭；关闭后 fiction 数据保留但默认不召回（"存档"）。
- 导出策略：记忆库统计默认只算 real；fiction 单独一栏（用户要能看见"戏里的东西在哪"）。
