# access：shadow → active 切换方案（P1 前置）

> 基线：v2.3.5（schema 10）。本文只定义 access 打分层的接入方式，**不改任何现有打分器**；
> 公式与纯函数实现在 `src/access.js`，对拍工具在 `tools/access-explain.mjs`，自测在 `test/access.test.mjs`。
> 行号以当前工作树为准；其他任务并行修改 `memory.js` / `context.js` 时会平移，接线时**以函数名为锚**。

## 1. 范围与边界

- access 只服务 **brain 的记忆检索**：episode（情节摘要）/ fact（事实）/ turn（原文轮次）/ entity（对象）。
- access 的输入维度只有 `rec`（引用恢复 + 时间衰减）、`rel`（相关度）、`imp`（重要度）、
  `goal`（目标相似度）、`mood`（情绪一致性）与 `inh`（抑制强度）；**不引入也不消费检索之外的任何维度**
  （App 侧独立插件的概念不进 brain 的打分）。
- `narrative` 是 brain 已有的**中性标记列**，语义归 App 侧插件；它只作为打分**之前**的可见性过滤
  （`src/context.js:246-248` 的 `memoryScopeOptions`），**不是 access 的输入维度**，也不出现在公式里。
- 本方案分两阶段：**shadow（只量不切）→ active（换排序）**，由配置 `accessScoring` 控制。

## 2. 公式与实现

真源：`docs/DESIGN-mind-loop-v0.3.md` §5.2（公式）、§5.3（配额/曝光）、§5.5（explain）；
`docs/DESIGN-mind-loop-v0.5.md` §5.2（归一化 + 旧打分器对齐）；`v0.7.md` §9 把 P1 列为下一步。

```
access = clamp01( 0.30·rec + 0.35·rel + 0.20·imp + 0.10·goal + 0.05·mood − inh )

rec = [(1 + ln(1+n)) · exp(−Δt/τ)] / (1 + ln(1+CAP_N))        CAP_N = 50
τ   = episode 14d / fact 90d / entity 180d（turn 沿用 episode 的 14d）
```

| 分项 | 来源（shadow 阶段） | 缺数据时 |
|---|---|---|
| `rec` | `normalizeRec(exposure, Δt, τ)`；`exposure = recall_item_stats.injected` | 0 |
| `rel` | episode：`terms`/`summary` 的 bigram、IDF 重叠；fact：bigram 重叠；turn：bigram + topic | 0 |
| `imp` | episode：`salience`；fact：`weight` + kind 优先级；turn：无（0） | 0.5 |
| `goal` | 暂无目标栈数据源（G 未实现） | **0**（不是 0.5） |
| `mood` | 暂无即时体验数据源（X 未实现） | **0** |
| `inh` | 抑制表（schema 12 待做） | 0 |

- **曝光惩罚二选一**：文档写「排序分**除以** `(1+0.3·ln(1+exposure))`」；
  `exposurePenalty()` 返回**乘性因子** `1/(1+0.3·ln(1+exposure))`，调用方 `score * exposurePenalty(n)`
  与除法形式完全等价（选乘性因子是为了和其他倍率连乘）。
- **explain 行**（硬要求）：`formatExplain()` 产出
  `#12 [episode] 0.71 = rec .18  rel .35  imp .20  goal .10  mood .05  −inh .17`；
  可选展示字段 `character=.` / `narrative` / `conf .62(src=inferred)`，均**不参与打分**。
- `legacyWeights(kind)` / `toAccess({kind, legacy})` 负责旧分项 → access 组件的映射（见 §4.3）。

## 3. 现有三套打分器的接线点（只读，本 PR 不改）

| 打分器 | 位置 | 旧公式 | 调用链 |
|---|---|---|---|
| `selectFacts`（导出纯函数） | `src/memory.js:506` | `weight·.45 + relevance·.35 + kind·.15 + recency·.05`（`memory.js:521`）；kind 表 `memory.js:241`（KIND_PRIORITY） | `factsForPrompt`（`memory.js:1550`）→ `src/context.js:319/323` 注入事实 |
| `recallEpisodes`（内联打分） | `src/memory.js:2266` | `relevance·.55 + salience·.30 + recency·.15`（`memory.js:2309`）；`relevance` 用 `terms/summary`（`memory.js:2300`）、`recency=1/(1+Δt/14)` | `src/context.js:356` 取工作记忆候选 |
| `scoreEpisode`（导出纯函数） | `src/memory.js:624` | 与 `recallEpisodes` 同式（`memory.js:638`），测试/单测用；**两处公式重复，接线时一起改** | 单测 / 外部调用 |
| `recallOriginals`（内联打分） | `src/memory.js:2060` | `relevance·.55 + topic·.20 + recency·.15 + archived·.12`（`memory.js:2148-2151`，`archived` 只是 tie-breaker）；IDF 见同函数内 `idfOf` | `src/context.js:379` 补召回旧对话 |

其他相关事实（只读）：

- 曝光数据源：`recall_item_stats(id, injected, used, ignored, usefulness, updated_at)`
  （`src/db.js:198`）；写入方 `src/learning.js:433` 的 `recordInjection`（`injected = injected + 1` 在 `:444`）。
- 现有 explain 汇总点（**shadow 的天然挂点**）：`src/context.js:684-698` 组装 `stats.explain`
  （字段 `{id, kind, score, components, conf, sourceKind}`）；`debugSection` 时 `src/context.js:1013-1020`
  写 `recall-explain` 日志。shadow 只需在这里**追加字段**，不换序。
- 事实注入时已有 `factExplain`（`src/context.js:417/438`，含 `conf/sourceKind`），explain 行可直接复用。
- 前置过滤（角色 / narrative）在打分之前（`src/context.js:246-248`），access 不重复消费。

## 4. `accessScoring: legacy | shadow | active`

### 4.1 配置

- 键：`accessScoring`，取值 `legacy | shadow | auto | active`，**默认 `shadow`**
  （v0.3 §5.2 明确"先量出来，不切排序"；v2.3.8 新增 `auto`，默认仍不动排序）。
- 位置：`src/config.js` 的 `DEFAULT_CONTEXT_CONFIG`（默认值）与 `normalizeContextConfig`
  （白名单收敛，非法值回落 `shadow` 并给 `config-warning`）；`cordis.patch.yml` 由发布方维护。
- 该开关只影响**检索排序**，不改注入段名、`/brain` 子命令、服务方法签名，也不改 schema。

### 4.2 四态语义

| 值 | 行为 |
|---|---|
| `legacy` | 完全走旧三套打分器；不计算 access、不写日志、不落统计 |
| `shadow`（默认） | **旧排序不变**；对每轮"已选中 / 已候选"的条目追加算 access，写 explain 行与 `access-shadow` 日志（含 `shadowCompare`）；**不改注入内容、不写库**（v2.3.8 起只往 `meta` 写聚合统计，不写记忆表） |
| `auto`（v2.3.8） | 先等价 `shadow`；shadow 统计满足 §5 判据后**按会话**切 `active`，写 `access-auto-switched`；可回退 |
| `active` | 用 access 排序 + `quotaPick()` 配额 + 抑制；`debugSection` 时每轮写 explain；旧 `score` 仍作为 `legacy` 字段留档用于对拍；继续写 compare 日志，不再累计判据样本 |

### 4.3 shadow 阶段的落地方式（不动 memory.js）

1. 在 `src/context.js:684-698` 的 `stats.explain` 组装处，对每个条目补：
   - `access: scoreAccess(parts)`、`accessParts: parts`、`accessAgeDays`、`accessExposure`、`explain: formatExplain(...)`；
   - episode：用 `recallEpisodes` 返回值里已有的 `relevance / salience / recency / terms` → `toAccess({kind:'episode'})`；
   - turn：用 `recallOriginals` 返回值里的 `relevance / topicOverlap / recency` → `toAccess({kind:'turn'})`
     （`archived` 的 +0.12 只作 tie-break，不进公式，符合旧映射）；
   - fact：用 `rowToFact` 的 `weight / kind / lastSeenAt` → `toAccess({kind:'fact'})`。
2. 同一条目另外算一份「若 active 会选谁」：`quotaPick(候选.map(x => ({id, kind, score: access})))`，
   只**记录** `picked/skipped(reason)`，不替换实际注入。
3. 在既有 `recall-explain`（`src/context.js:1013`）里追加 `access` 字段；另加一条
   `access-shadow` 日志：`{ sessionId, kind, legacyTop, accessTop, compare:{overlap,jaccard,top1Same,overlapRate},
   wouldDrop, exposureAvailable, ms }`。失败只写 `access-shadow-error`，绝不影响注入。
4. **exposure 接口**：当前 `brainMemory` 没有暴露 `injected`；接线 PR 建议追加只读方法
   `brainMemory.recallExposure(ids) -> Record<id, number>`（由记忆/学习层 PR 提供）。
   拿不到时 shadow 按 `exposure = 0` 计算，并在日志里标 `exposureAvailable:false`——此时
   `rec` 退化为 `normalizeRec(0, Δt, τ)`，**只对拍 τ 衰减部分，不能据此下切换结论**。
5. **learnedTerm 的处理**：旧 `recallOriginals` / `recallEpisodes` 先算加权和再乘学习倍率
   `learnedTerm`（`memory.js:2152` / `:2310`）。shadow 不把倍率塞进组件（否则 explain 分项不可解释），
   而在 access 分**之后**作为独立倍率展示：`final = scoreAccess(parts) * exposurePenalty(n) * learnedTerm`。

### 4.4 active 阶段（第二阶段，需改 memory.js）

- 三个打分器内联替换为：`parts = toAccess({kind, legacy})` → `rec` 换成 `normalizeRec(exposure, Δt, τ)`
  → `score = scoreAccess({...parts, inh}) * exposurePenalty(exposure) * learnedTerm`。
- 配额在 `context.js` 装箱时用 `quotaPick`：episode ≤3 / fact ≤5 / entity ≤2 / turn ≤3
  （与 `recallLimit`/`turnRecallLimit`/`factLimit` 对齐；默认值见 `src/access.js` 的 `DEFAULT_QUOTA`）。
- 抑制从抑制表读（schema 12，待做）；`inh` 进公式，其余不变。

## 5. 切换判据与回滚（v2.3.8 已实现为 `accessScoring: 'auto'`）

激活（`shadow → active`）必须同时满足：

1. **样本量**：每类型（episode / fact / turn；**配额为 0 的类型豁免**）满足
   `samples ≥ 200` **或** `rounds ≥ 20`（只有"该类型有候选"的注入轮才计数，空轮不计）；
2. **排序重叠**：`overlapRate ≥ 0.85`（`shadowCompare().overlapRate`，即交集 ÷ 较长一侧的长度），
   episode / fact / turn **分别**统计；
3. **首位稳定**：`top1Same ≥ 0.90`；
4. **无错误**：`errors === 0`（出现过 `access-shadow-error` 就不自动切，等人看）；
5. 人工抽样仍建议做：随机 10 轮对照 `legacy` vs `access` 的 top-k，无"该召回没召回"的明显退化
   （自动判据不替代抽样，只做前置门槛）。

统计存储（v2.3.8）：

- `meta` key = `access.shadow.stats`，JSON `version: 2`：
  `{version, since, updatedAt, errors, kinds:{episode|fact|turn:{rounds, samples, overlapSum, top1Sum, wouldDropSum, wouldDropSamples}}}`；
- 均值现算（`sum/rounds`，保留 3 位）；**有上限**（每类型 `rounds/samples ≤ 1000`、`errors ≤ 1000`，到顶冻结）；
- `normalizeShadowStats` 幂等（未知字段丢弃、负数归零、越界夹紧）；预览（`advanceState:false`）不累计；
- `active` 之后继续写 `access-shadow` compare 日志，但**不再累计判据样本**（换序后再累计等于自我证明）。

回滚：

- 配置改回 `accessScoring: shadow`（或 `legacy`）即可；shadow/auto 阶段**不动排序**，只有 `meta` 聚合统计，
  回滚零数据成本。`/brain access reset` 清空统计与 auto 切换态（内存 + meta），回到观察期。
- 判据反例：overlap 低但人工判断 access 更好 → **不要切 active**，先把差异样本记进 `access-shadow` 复盘，
  因为 shadow 的目的就是发现差异，而不是"达标就切"。

## 6. 风险与对策

| 风险 | 说明 | 对策 |
|---|---|---|
| τ 无数据 | 14/90/180 天是设计拍板值，没有真实分布校准 | shadow 阶段统计 `ageDays` 分布与 overlap，不改 τ；如需调走可选参数，不在接线 PR 里拍脑袋改 |
| 配额变严导致召回变少 | episode 3（现 `recallLimit` 4）、fact 5（现 `factLimit` 6）、turn 3 与现 `turnRecallLimit` 相同 | shadow 记录 `wouldDrop` 与 `quotaPick.skipped` 分布；active 前先在 `/brain` 观测里暴露"本应注入但被配额挡住"的计数 |
| 曝光惩罚伤核心条目 | `injected=30` 时 ×0.49，长期被反复引用的画像事实会被压 | shadow 观察 top 事实的 exposure 分布；active 时对 `profile/preference` 类给豁免或封顶（待产品确认） |
| `goal`/`mood` 无数据源 | 两项合计 15% 权重只能让给 rel/imp/rec | 固定 0（宁缺毋滥），**不要**用 0.5 默认值假装有数据：否则所有条目被同时抬分、排序不变但 explain 失真 |
| 跨类型不可比 | `recallOriginals` 的 +0.12 归档加成、`learnedTerm` 乘性，episode/fact 没有 | shadow 只比**同类型** top-k；不跨类型混排，配额按类型分别算 |
| `rec` 基础分不为 0 | `n=0, Δt=0` → 0.2028；fact τ=90d 时 90 天前只剩 0.037 | 这是设计意图（新条目不被压死、老条目缓慢让位）；active 前用 explain 抽样确认长期画像类仍能靠 imp/rel 进 top-5 |
| legacy 公式重复 | `scoreEpisode`（`memory.js:624`）与 `recallEpisodes` 内联（`:2309`）同式两份 | 接线 PR 要么两处同步改，要么收敛成一个函数（不改公开 API） |

## 7. 埋点与观测（shadow 阶段）

- 日志：`access-shadow`（每轮一条，字段见 §4.3；v2.3.8 增加 `configuredMode`）、
  `access-shadow-error`（异常，绝不影响主链路，且会计入 auto 判据的 `errors`）、
  `access-auto-switched`（v2.3.8：auto 切换时一条，带 sessionId/各类型样本与均值/时间）。
- 状态与命令：`/brain access` 展示配置/生效模式、判据、各类型样本/overlap/top1Same/wouldDrop、
  ready 与未就绪原因；`/brain access reset` 清空统计与切换态。
- 指标：`overlapRate` / `jaccard` / `top1Same` 的周分布；`wouldDrop` 数量；`exposure=0` 占比；
  `ageDays` 分位；explain 抽样（`/brain recall` 或 `debugSection`）。
- 离线对拍：`node tools/access-explain.mjs --db <brain.db> --query "<当前用户输入>"`，
  输出每条的 access 分项 + legacy 分 + 曝光惩罚 + `shadowCompare` 结果（只读，不改库）。

## 8. 不在本方案范围

- 抑制表 `inhibition` 与解除语义（P1 的后半段，需 schema 12）。
- `goal`（G）与即时体验（X）数据源（后续阶段）。
- 配额的作用域维度（fact 按 scope 分配额，v0.3 §5.3 的已知取舍）。
- App 侧插件的任何概念——brain 只保留数据与中性标记（例如 `narrative` 列只存标记，不做语义解释）。
