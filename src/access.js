/**
 * 深月桌面脑：可及性（access）打分——P1 前置的纯函数模块（v2.3.5 → 下一版）。
 *
 * 设计真源：`docs/DESIGN-mind-loop-v0.3.md` §5.2（公式首次定义）、
 * `docs/DESIGN-mind-loop-v0.5.md` §5.2（归一化 + 与旧三套打分器对齐）、
 * `docs/DESIGN-mind-loop-v0.7.md` §9（把「access（shadow→active）+ 配额 + 抑制」列为 P1）。
 * 切换方案见 `docs/DESIGN-access-shadow.md`。
 *
 * 范围：只服务 brain 的记忆检索（episode / fact / entity / 原文轮次）。
 * 本模块的输入维度只有 rec / rel / imp / goal / mood（+ 抑制 inh）；
 * 不引入也不消费检索之外的任何维度（App 侧独立插件的概念不进 brain 的打分）。
 *
 * 硬约束：
 *   - **纯函数、零依赖**：不 import 任何 src 模块、不碰 DB、不读时钟（`now`/`deltaDays` 由调用方传）。
 *   - 不改现有排序：本模块只提供分数，`legacy | shadow | active` 由接线方决定（见方案文档 §4）。
 *   - 公式与文档一致；与旧三套打分器的映射显式写在 `legacyWeights()` / `toAccess()` 里。
 */

/** access 权重（v0.3 §5.2）：权重和恰为 1，因此各分项都在 [0,1] 时不可能超 1（被 clamp 兜底）。 */
export const ACCESS_WEIGHTS = Object.freeze({
  rec: 0.30,
  rel: 0.35,
  imp: 0.20,
  goal: 0.10,
  mood: 0.05,
})

/** 归一化 rec 的 n 上限 CAP_N（v0.3 §5.2）。 */
export const CAP_N = 50

/** 曝光惩罚系数（v0.3 §5.3：排序分除以 (1 + 0.3·ln(1+exposure))）。 */
export const EXPOSURE_ALPHA = 0.3

/** 各类型的遗忘时间常数 τ（天；v0.3 §5.2：episode 14 / fact 90 / entity 180；turn 沿用 episode）。 */
export const TAU_DAYS = Object.freeze({
  episode: 14,
  fact: 90,
  entity: 180,
  turn: 14,
})

/** 每轮注入的类型配额（v0.3 §5.3，与现有 recallLimit / turnRecallLimit / factLimit 对齐）。 */
export const DEFAULT_QUOTA = Object.freeze({
  episode: 3,
  fact: 5,
  entity: 2,
  turn: 3,
})

/**
 * 事实 kind → 优先级（**镜像** `src/memory.js:232` 的 KIND_PRIORITY）。
 *
 * 为什么复制而不是 import：本模块要求零依赖、可独立单测。改 memory.js 的 KIND_PRIORITY
 * 时必须同步这张表（方案文档 §7 风险里有记录）。
 */
export const FACT_KIND_PRIORITY = Object.freeze({
  profile: 1,
  promise: 0.85,
  project: 0.8,
  preference: 0.76,
  style: 0.72,
  memory: 0.7,
  relation: 0.68,
  habit: 0.6,
  event: 0.5,
  other: 0.3,
})

/** 旧打分器各项系数（v0.3 §5.2 的映射表；值为 memory.js 里的实际系数）。 */
const LEGACY_WEIGHTS = Object.freeze({
  // scoreEpisode（memory.js:629）：rel .55 / salience(imp) .30 / recency(rec) .15
  episode: Object.freeze({ rec: 0.15, rel: 0.55, imp: 0.30, goal: 0, mood: 0 }),
  // recallOriginals（memory.js:1911-1916）：rel .55 / topic .20（并入 rel）/ recency .15；
  // archived +0.12 只作 tie-breaker，不进主公式（v0.3 §5.2 明确）。
  turn: Object.freeze({ rec: 0.15, rel: 0.55, relTopic: 0.20, imp: 0, goal: 0, mood: 0, tieBreakArchived: 0.12 }),
  // selectFacts（memory.js:511-512）：weight→imp .45 / relevance→rel .35 / kind→imp .15 / recency→rec .05
  fact: Object.freeze({ rec: 0.05, rel: 0.35, impWeight: 0.45, impKind: 0.15, goal: 0, mood: 0 }),
  // entities.js 目前只有名字命中、没有打分：只占位（rel 恒 1 由调用方决定是否使用）。
  entity: Object.freeze({ rec: 0, rel: 1, imp: 0, goal: 0, mood: 0 }),
})

/** 收数字：非有限值给 fallback。 */
function num(value, fallback = 0) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

/** 夹到 [0,1]；非数字给 0。 */
function clamp01(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.min(1, Math.max(0, number))
}

/** 类型名归一化：只认显式别名（episode/episodes/EP…），未知类型原样小写返回，不做通用复数剥离。 */
export function normalizeKind(kind) {
  const value = String(kind ?? '').trim().toLowerCase()
  if (value.length === 0) return ''
  const aliases = {
    ep: 'episode',
    episodes: 'episode',
    original: 'turn',
    originals: 'turn',
    turns: 'turn',
    facts: 'fact',
    entitys: 'entity',
    entities: 'entity',
  }
  return aliases[value] ?? value
}

/**
 * 归一化「引用次数恢复 + 时间衰减」分项（v0.3 §5.2）。
 *
 * ```
 * rec = [(1 + ln(1+n)) · exp(−Δt/τ)] / (1 + ln(1+CAP_N))   然后 clamp [0,1]
 * ```
 *
 * 性质（测试覆盖）：
 *   - n=0、Δt=0 → `1/(1+ln(51)) ≈ 0.2028`（从没被引用的新条目也有基础可及性）；
 *   - n=CAP_N、Δt=0 → 恰为 1；n 再大也被 clamp 到 1（ln 增长 + 上限）；
 *   - Δt=τ → 衰减到 e⁻¹ 倍；Δτ 越大衰减越慢（fact τ=90d 比 episode τ=14d 更"耐忘"）。
 *
 * @param {number} n 累计引用次数（负值/NaN 按 0）。
 * @param {number} deltaDays 距今天数（负值按 0，NaN 按 0）。
 * @param {number} tauDays 时间常数 τ（天；<=0 或 NaN 按 14 天）。
 * @param {number} [capN] n 的上限，默认 50。
 * @returns {number} [0,1]。
 */
export function normalizeRec(n, deltaDays, tauDays, capN = CAP_N) {
  const hits = Math.max(0, num(n))
  const days = Math.max(0, num(deltaDays))
  const tau = num(tauDays) > 0 ? num(tauDays) : TAU_DAYS.episode
  const cap = num(capN) > 0 ? num(capN) : CAP_N
  const numerator = (1 + Math.log(1 + hits)) * Math.exp(-days / tau)
  const denominator = 1 + Math.log(1 + cap)
  return clamp01(numerator / denominator)
}

/**
 * 合成 access 分（v0.3 §5.2）。
 *
 * ```
 * access = clamp01(0.30·rec + 0.35·rel + 0.20·imp + 0.10·goal + 0.05·mood − inh)
 * ```
 *
 * 各分量先夹到 [0,1] 再加权（调用方传脏值时不会污染总分）；`inh`（抑制强度）
 * 是**负证据**，直接从加权和里减掉，最终再夹一次 [0,1]。
 *
 * @param {{rec?: number, rel?: number, imp?: number, goal?: number, mood?: number, inh?: number}} [input] 分项。
 * @returns {number} [0,1]。
 */
export function scoreAccess(input = {}) {
  const parts = input ?? {}
  const weighted =
    ACCESS_WEIGHTS.rec * clamp01(parts.rec) +
    ACCESS_WEIGHTS.rel * clamp01(parts.rel) +
    ACCESS_WEIGHTS.imp * clamp01(parts.imp) +
    ACCESS_WEIGHTS.goal * clamp01(parts.goal) +
    ACCESS_WEIGHTS.mood * clamp01(parts.mood)
  return clamp01(weighted - clamp01(parts.inh))
}

/**
 * 曝光惩罚系数（v0.3 §5.3）。
 *
 * 文档写的是「排序分**除以** `(1 + 0.3·ln(1+exposure))`」；本函数返回的是
 * **乘法因子** `1 / (1 + 0.3·ln(1+exposure))`，调用方用 `score * exposurePenalty(n)`
 * 即与文档的除法形式完全等价（二选一，这里选乘性因子，便于和其他倍率相乘）。
 *
 * @param {number} exposure 曝光次数（`recall_item_stats.injected`；负值/NaN 按 0 → 返回 1）。
 * @returns {number} (0,1]。
 */
export function exposurePenalty(exposure) {
  const count = Math.max(0, num(exposure))
  return 1 / (1 + EXPOSURE_ALPHA * Math.log(1 + count))
}

/**
 * 按类型配额选入（v0.3 §5.3）。
 *
 * - 排序：score 降序；**稳定**——score 相同保持输入顺序（可复现，便于 shadow 对拍）。
 * - 配额：默认 `{episode:3, fact:5, entity:2, turn:3}`，可用第二参覆盖（只会覆盖出现的键）。
 * - 返回被选中项与**被跳过原因**：`quota`（配额满）/ `unknown-kind`（配置里没有这个类型）。
 * - 不修改入参；返回的 `picked` 带 1 基的 `rank`（供 `formatExplain` 用）。
 *
 * @param {readonly object[]} scored 候选（需有 `kind`/`type` 与 `score`）。
 * @param {Partial<Record<string, number>>} [limits] 配额覆盖。
 * @returns {{picked: Array<{item: object, kind: string, rank: number}>, skipped: Array<{item: object, kind: string, reason: string}>, counts: Record<string, number>}}
 */
export function quotaPick(scored, limits = DEFAULT_QUOTA) {
  const table = { ...DEFAULT_QUOTA, ...(limits ?? {}) }
  const entries = (Array.isArray(scored) ? scored : [])
    .map((item, index) => ({ item, index }))
    .filter((entry) => entry.item !== null && typeof entry.item === 'object')
  entries.sort((left, right) => num(right.item.score) - num(left.item.score) || left.index - right.index)
  const picked = []
  const skipped = []
  const counts = {}
  for (const entry of entries) {
    const kind = normalizeKind(entry.item.kind ?? entry.item.type)
    if (!Object.prototype.hasOwnProperty.call(table, kind)) {
      skipped.push({ item: entry.item, kind, reason: 'unknown-kind' })
      continue
    }
    const quota = Math.max(0, Math.floor(num(table[kind])))
    const used = counts[kind] ?? 0
    if (used >= quota) {
      skipped.push({ item: entry.item, kind, reason: 'quota' })
      continue
    }
    counts[kind] = used + 1
    picked.push({ item: entry.item, kind, rank: picked.length + 1 })
  }
  return { picked, skipped, counts }
}

/** 两位小数；分项按文档示例去掉前导 0（`0.18` → `.18`）。 */
function compact(value) {
  const text = clamp01(value).toFixed(2)
  return text.startsWith('0') ? text.slice(1) : text
}

/**
 * 生成 explain 行（v0.3 §5.5 的硬要求）。
 *
 * 基本形（与设计文档逐字一致）：
 * ```
 * #12 [episode] 0.71 = rec .18  rel .35  imp .20  goal .10  mood .05  −inh .17
 * ```
 * 可选**展示**字段（有才带，顺序固定，均不参与打分）：`character=<id>`、`narrative`、
 * `conf <x.xx>`、`(src=<sourceKind>)`——例如 `… −inh .17  conf .62(src=inferred)`。
 *
 * @param {object} item `{rank?, kind|layer, score|access, parts:{rec,rel,imp,goal,mood}, inh?, characterId?, narrative?, conf?, sourceKind?}`。
 * @returns {string} 单行 explain。
 */
export function formatExplain(item = {}) {
  const value = item ?? {}
  const kind = normalizeKind(value.kind ?? value.layer) || 'unknown'
  const rank = Number.isFinite(Number(value.rank)) ? Math.max(1, Math.round(Number(value.rank))) : 1
  const score = num(value.access ?? value.score)
  const parts = value.parts ?? {}
  const body = [
    `rec ${compact(parts.rec)}`,
    `rel ${compact(parts.rel)}`,
    `imp ${compact(parts.imp)}`,
    `goal ${compact(parts.goal)}`,
    `mood ${compact(parts.mood)}`,
    `−inh ${compact(value.inh)}`,
  ].join('  ')
  let tail = ''
  const character = value.characterId ?? value.character
  if (typeof character === 'string' && character.length > 0) tail += `  character=${character}`
  // narrative 只是展示用的中立标签（brain 已有的中性标记列，语义归 App 侧），**不参与打分**。
  if (value.narrative === 1 || value.narrative === true) tail += '  narrative'
  if (Number.isFinite(Number(value.conf))) tail += `  conf ${compact(value.conf)}`
  if (typeof value.sourceKind === 'string' && value.sourceKind.length > 0) tail += `(src=${value.sourceKind})`
  return `#${rank} [${kind}] ${score.toFixed(2)} = ${body}${tail}`
}

/**
 * 旧三套打分器 → access 组件的系数表（v0.3 §5.2 的映射，只读文档化用途）。
 *
 * - `episode`：rel .55 / imp(salience) .30 / rec(recency) .15；
 * - `turn`（recallOriginals）：rel .55 / topic .20（**并入 rel**）/ rec .15，
 *   `archived` 的 +0.12 只是 tie-breaker（`tieBreakArchived`，不进主公式）；
 * - `fact`（selectFacts）：imp(weight) .45 / rel .35 / imp(kind) .15 / rec .05；
 * - `entity`：现阶段没有打分，占位。
 *
 * @param {string} kind 类型（episode/turn/fact/entity，容忍复数）。
 * @returns {Readonly<Record<string, number>> | undefined} 系数表；未知类型返回 undefined。
 */
export function legacyWeights(kind) {
  const normalized = normalizeKind(kind)
  return LEGACY_WEIGHTS[normalized]
}

/**
 * 把旧打分器的分项映射成 access 的五个组件（0..1），供 shadow 阶段对拍。
 *
 * 映射规则（与 v0.3 §5.2 一致）：
 * - episode：`rel=relevance`、`imp=salience`、`rec=recency`；
 * - turn：`rel=(0.55·relevance + 0.20·topicOverlap)/(0.55+0.20)`（topic 并入 rel 并归一化）、
 *   `rec=recency`、`imp=0`；`archived` 不进主公式；
 * - fact：`imp=(0.45·weight + 0.15·kindPriority)/(0.45+0.15)`、`rel=relevance`、`rec=recency`；
 * - entity：`rel=relevance`（名字命中与否，1/0）、`imp=salience ?? weight`、`rec=recency`。
 *
 * 注意：分量映射**不等于**新旧总分相等（access 里 rel 权重 .35 高于旧的 .55·? 的侧重点不同），
 * shadow 阶段只比"排序重叠率"，不比绝对分数——这正是设计文档要求的"先量出来，不切排序"。
 *
 * @param {{kind: string, legacy?: object}} input `legacy` 为旧打分器的分项（字段名见上）。
 * @returns {{rec: number, rel: number, imp: number, goal: number, mood: number}} access 组件。
 */
export function toAccess(input = {}) {
  const value = input ?? {}
  const kind = normalizeKind(value.kind)
  const legacy = value.legacy ?? {}
  const relFromLegacy = clamp01(legacy.relevance)
  const rec = clamp01(legacy.recency)
  if (kind === 'episode') {
    return { rec, rel: relFromLegacy, imp: clamp01(legacy.salience), goal: 0, mood: 0 }
  }
  if (kind === 'turn') {
    const weights = LEGACY_WEIGHTS.turn
    const relBudget = weights.rel + weights.relTopic
    const rel = relBudget > 0 ? clamp01((weights.rel * relFromLegacy + weights.relTopic * clamp01(legacy.topicOverlap)) / relBudget) : 0
    return { rec, rel, imp: 0, goal: 0, mood: 0 }
  }
  if (kind === 'fact') {
    const weights = LEGACY_WEIGHTS.fact
    const kindPriority = clamp01(legacy.kindPriority ?? FACT_KIND_PRIORITY[legacy.kindValue ?? legacy.kind] ?? FACT_KIND_PRIORITY.other)
    const impBudget = weights.impWeight + weights.impKind
    const imp =
      impBudget > 0 ? clamp01((weights.impWeight * clamp01(legacy.weight) + weights.impKind * kindPriority) / impBudget) : 0
    return { rec, rel: relFromLegacy, imp, goal: 0, mood: 0 }
  }
  if (kind === 'entity') {
    return { rec, rel: relFromLegacy, imp: clamp01(legacy.salience ?? legacy.weight), goal: 0, mood: 0 }
  }
  return {
    rec,
    rel: relFromLegacy,
    imp: clamp01(legacy.imp ?? legacy.salience ?? legacy.weight),
    goal: clamp01(legacy.goal),
    mood: clamp01(legacy.mood),
  }
}

/**
 * shadow 对拍：旧排序 top-k 与新排序 top-k 的重叠情况。
 *
 * - `overlap`：交集**去重**后的条数；
 * - `jaccard`：`overlap / union`（两边都空时视为完全一致 → 1）；
 * - `top1Same`：两边都非空且首条相同；
 * - `overlapRate`：`overlap / max(lenA, lenB)`（切换判据里的"重叠率 ≥85%"用它，容忍长度不同）。
 *
 * @param {readonly string[]} legacyIds 旧排序的 id（按分数降序）。
 * @param {readonly string[]} accessIds 新排序的 id（按分数降序）。
 * @returns {{overlap: number, union: number, jaccard: number, top1Same: boolean, overlapRate: number}}
 */
export function shadowCompare(legacyIds, accessIds) {
  const left = [...new Set((Array.isArray(legacyIds) ? legacyIds : []).filter((id) => typeof id === 'string' && id.length > 0))]
  const right = [...new Set((Array.isArray(accessIds) ? accessIds : []).filter((id) => typeof id === 'string' && id.length > 0))]
  const rightSet = new Set(right)
  const overlap = left.filter((id) => rightSet.has(id)).length
  const union = new Set([...left, ...right]).size
  const longest = Math.max(left.length, right.length)
  return {
    overlap,
    union,
    jaccard: union === 0 ? 1 : overlap / union,
    top1Same: left.length > 0 && right.length > 0 && left[0] === right[0],
    overlapRate: longest === 0 ? 1 : overlap / longest,
  }
}
