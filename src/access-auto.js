/**
 * 深月桌面脑：access shadow → active 的**自动切换判据**（v2.3.8）。
 *
 * 设计真源：`docs/DESIGN-access-shadow.md` §5（切换判据）、§6（风险）、§7（埋点）。
 *
 * 分工：
 *   - 本模块只做**纯计算**：shadow 统计的归一化/累积、ready 判定、mode 决议；
 *   - 落库由 context 服务负责（`meta` 表 key = `access.shadow.stats`，JSON 字符串）。
 *
 * 统计形状（有上限、可重复归一化）：
 * ```
 * { version: 2, since, updatedAt, errors,
 *   kinds: { episode: {rounds, samples, overlapSum, top1Sum, wouldDropSum, wouldDropSamples}, fact: {...}, turn: {...} } }
 * ```
 * - `rounds`：该类型**有候选**的注入轮数（空轮不计）；
 * - `samples`：累计候选条数（用来满足「≥200 次」；`rounds` 用来满足「≥20 轮」）；
 * - 均值由 sum/rounds 现算（不存均值，避免二次四舍五入漂移）；
 * - 上限：`rounds/samples ≤ 1000`、`errors ≤ 1000`，到顶后只更新 `updatedAt`（不增长）。
 *
 * 默认判据（写进 `/brain access` 与文档）：
 *   - 每类型（episode/fact/turn；配额为 0 的类型可豁免）满足 `samples ≥ 200` **或** `rounds ≥ 20`；
 *   - 每类型 `overlapRate ≥ 0.85`、`top1Same ≥ 0.90`；
 *   - `errors === 0`（出现过 `access-shadow-error` 就不自动切，等人看）。
 * 全满足才把 `auto` 切成 `active`；`active` 后继续写 compare 日志，但不再累积统计。
 */

/** meta 表里存统计的 key。 */
export const ACCESS_SHADOW_STATS_KEY = 'access.shadow.stats'

/** 统计格式版本（结构变了才加）。 */
export const ACCESS_SHADOW_STATS_VERSION = 2

/** 参与统计的类型（顺序固定，便于日志/命令输出）。 */
export const SHADOW_KINDS = Object.freeze(['episode', 'fact', 'turn'])

/** 自动切换默认判据。 */
export const ACCESS_AUTO_CRITERIA = Object.freeze({
  /** 每类型最少候选条数（与 rounds 二选一）。 */
  minSamplesPerKind: 200,
  /** 每类型最少有效轮数（与 samples 二选一）。 */
  minRoundsPerKind: 20,
  /** 每类型排序重叠率均值下限。 */
  minOverlapRate: 0.85,
  /** 每类型首位一致率下限。 */
  minTop1Same: 0.9,
  /** 统计上限（防 meta 无限增长；到顶后冻结样本数）。 */
  maxRoundsPerKind: 1000,
  maxSamplesPerKind: 1000,
  maxErrors: 1000,
})

/** 取有限数字（非有限给 fallback）。 */
function num(value, fallback = 0) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

/** 夹到 [min,max]。 */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/** 单个类型的空统计。 */
function emptyKindStats() {
  return { rounds: 0, samples: 0, overlapSum: 0, top1Sum: 0, wouldDropSum: 0, wouldDropSamples: 0 }
}

/** 创建一个新的空统计（`since` 可注入，便于测试幂等）。 */
export function emptyShadowStats(now = Date.now()) {
  const stats = {
    version: ACCESS_SHADOW_STATS_VERSION,
    since: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    errors: 0,
    kinds: {},
  }
  for (const kind of SHADOW_KINDS) stats.kinds[kind] = emptyKindStats()
  return stats
}

/**
 * 把（可能来自旧库/手改的）原始对象归一化成合法统计。
 *
 * **幂等**：`normalizeShadowStats(normalizeShadowStats(x))` 与 `normalizeShadowStats(x)` 相等；
 * 未知类型/未知字段丢弃，数值收敛到非负，上限生效。
 */
export function normalizeShadowStats(raw, now = Date.now()) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const base = emptyShadowStats(now)
  const stats = {
    version: ACCESS_SHADOW_STATS_VERSION,
    since: typeof input.since === 'string' && Number.isFinite(Date.parse(input.since)) ? input.since : base.since,
    updatedAt:
      typeof input.updatedAt === 'string' && Number.isFinite(Date.parse(input.updatedAt)) ? input.updatedAt : base.updatedAt,
    errors: clamp(Math.round(num(input.errors)), 0, ACCESS_AUTO_CRITERIA.maxErrors),
    kinds: {},
  }
  const sourceKinds = input.kinds !== null && typeof input.kinds === 'object' ? input.kinds : {}
  for (const kind of SHADOW_KINDS) {
    const item = sourceKinds[kind] !== null && typeof sourceKinds[kind] === 'object' ? sourceKinds[kind] : {}
    stats.kinds[kind] = {
      rounds: clamp(Math.round(num(item.rounds)), 0, ACCESS_AUTO_CRITERIA.maxRoundsPerKind),
      samples: clamp(Math.round(num(item.samples)), 0, ACCESS_AUTO_CRITERIA.maxSamplesPerKind),
      overlapSum: Math.max(0, num(item.overlapSum)),
      top1Sum: Math.max(0, num(item.top1Sum)),
      wouldDropSum: Math.max(0, num(item.wouldDropSum)),
      wouldDropSamples: Math.max(0, num(item.wouldDropSamples)),
    }
  }
  return stats
}

/**
 * 记录一次 shadow 观测（一轮×一类），返回**新对象**（不改入参，便于幂等/并发安全）。
 *
 * @param {object} stats 当前统计（可为 undefined / 脏 JSON 解析结果）。
 * @param {{kind: string, overlapRate?: number, top1Same?: boolean, sampleCount?: number, wouldDropCount?: number, now?: number}} observation
 * @returns {object} 新统计。
 */
export function recordShadowObservation(stats, observation = {}) {
  const now = num(observation.now, Date.now())
  const current = normalizeShadowStats(stats, now)
  const kind = String(observation.kind ?? '').trim()
  if (!SHADOW_KINDS.includes(kind)) return current
  const item = current.kinds[kind]
  const sampleCount = Math.max(0, Math.round(num(observation.sampleCount)))
  // 空轮（该类型没有候选）不计，否则 rounds 会被"什么都没召回"刷满。
  if (sampleCount === 0) return current
  if (item.rounds < ACCESS_AUTO_CRITERIA.maxRoundsPerKind) item.rounds += 1
  if (item.samples < ACCESS_AUTO_CRITERIA.maxSamplesPerKind) item.samples += sampleCount
  item.overlapSum += clamp(num(observation.overlapRate), 0, 1)
  item.top1Sum += observation.top1Same === true ? 1 : 0
  const wouldDrop = Math.max(0, Math.round(num(observation.wouldDropCount)))
  item.wouldDropSum += wouldDrop
  item.wouldDropSamples += sampleCount
  current.updatedAt = new Date(now).toISOString()
  return current
}

/** 记录一次 `access-shadow-error`（到上限后不再增长）。 */
export function recordShadowError(stats, now = Date.now()) {
  const current = normalizeShadowStats(stats, now)
  if (current.errors < ACCESS_AUTO_CRITERIA.maxErrors) current.errors += 1
  current.updatedAt = new Date(now).toISOString()
  return current
}

/** 单类型汇总（均值现算并保留 3 位；避免浮点误差把 0.85 判成 0.8499…）。 */
function summarizeKind(item) {
  const rounds = Math.max(0, item?.rounds ?? 0)
  const samples = Math.max(0, item?.samples ?? 0)
  const mean3 = (value) => Math.round(clamp(value, 0, 1) * 1000) / 1000
  const overlapRate = rounds > 0 ? mean3(item.overlapSum / rounds) : 0
  const top1Same = rounds > 0 ? mean3(item.top1Sum / rounds) : 0
  const wouldDropRate = item?.wouldDropSamples > 0 ? mean3(item.wouldDropSum / item.wouldDropSamples) : 0
  return { rounds, samples, overlapRate, top1Same, wouldDropRate }
}

/**
 * ready 判定。
 *
 * @param {object} stats 统计（任意形状都会被归一化）。
 * @param {object} [options]
 * @param {readonly string[]} [options.requiredKinds] 参与判定的类型（默认三类；调用方按配额过滤，配额为 0 的类型豁免）。
 * @param {typeof ACCESS_AUTO_CRITERIA} [options.criteria] 判据覆盖（测试/调参用）。
 * @returns {{ready: boolean, reasons: string[], kinds: Record<string, {rounds:number, samples:number, overlapRate:number, top1Same:number, wouldDropRate:number, ready:boolean, reasons:string[]}>, errors:number}}
 */
export function shadowReady(stats, options = {}) {
  const criteria = { ...ACCESS_AUTO_CRITERIA, ...(options.criteria ?? {}) }
  const current = normalizeShadowStats(stats)
  const required = (Array.isArray(options.requiredKinds) && options.requiredKinds.length > 0
    ? options.requiredKinds
    : SHADOW_KINDS
  ).filter((kind) => SHADOW_KINDS.includes(kind))
  const kinds = {}
  const globalReasons = []
  if (required.length === 0) globalReasons.push('no-required-kinds')
  if (current.errors > 0) globalReasons.push(`errors:${current.errors}`)
  for (const kind of SHADOW_KINDS) {
    const summary = summarizeKind(current.kinds[kind])
    const reasons = []
    const isRequired = required.includes(kind)
    if (isRequired) {
      const enough = summary.samples >= criteria.minSamplesPerKind || summary.rounds >= criteria.minRoundsPerKind
      if (!enough) reasons.push(`samples:${summary.samples}/${criteria.minSamplesPerKind} rounds:${summary.rounds}/${criteria.minRoundsPerKind}`)
      if (summary.overlapRate < criteria.minOverlapRate) reasons.push(`overlapRate:${summary.overlapRate.toFixed(3)}<${criteria.minOverlapRate}`)
      if (summary.top1Same < criteria.minTop1Same) reasons.push(`top1Same:${summary.top1Same.toFixed(3)}<${criteria.minTop1Same}`)
    }
    kinds[kind] = { ...summary, required: isRequired, ready: isRequired && reasons.length === 0, reasons }
    if (isRequired && reasons.length > 0) globalReasons.push(...reasons.map((reason) => `${kind}:${reason}`))
  }
  return { ready: globalReasons.length === 0, reasons: globalReasons, kinds, errors: current.errors }
}

/**
 * 决议本轮实际用哪套打分（纯函数；`auto` 的开关状态由调用方持有）。
 *
 * @param {{configured?: string, autoActive?: boolean, stats?: object, requiredKinds?: string[], criteria?: object}} input
 * @returns {{mode: 'legacy'|'shadow'|'active', configured: string, autoActive: boolean, switched: boolean, ready: boolean, readiness: object}}
 */
export function resolveAccessMode(input = {}) {
  const configured = ['legacy', 'shadow', 'auto', 'active'].includes(input.configured) ? input.configured : 'shadow'
  const readiness = shadowReady(input.stats, {
    requiredKinds: input.requiredKinds,
    criteria: input.criteria,
  })
  if (configured === 'auto') {
    if (input.autoActive === true) {
      return { mode: 'active', configured, autoActive: true, switched: false, ready: readiness.ready, readiness }
    }
    if (readiness.ready) {
      return { mode: 'active', configured, autoActive: true, switched: true, ready: true, readiness }
    }
    return { mode: 'shadow', configured, autoActive: false, switched: false, ready: false, readiness }
  }
  return { mode: configured, configured, autoActive: configured === 'active', switched: false, ready: readiness.ready, readiness }
}

/**
 * 供 `/brain access` 展示的报告（纯函数）。
 *
 * @param {object} stats 统计。
 * @param {{requiredKinds?: string[], criteria?: object}} [options]
 */
export function shadowStatsReport(stats, options = {}) {
  const readiness = shadowReady(stats, options)
  const criteria = { ...ACCESS_AUTO_CRITERIA, ...(options.criteria ?? {}) }
  return {
    ready: readiness.ready,
    reasons: readiness.reasons,
    errors: readiness.errors,
    criteria: {
      minSamplesPerKind: criteria.minSamplesPerKind,
      minRoundsPerKind: criteria.minRoundsPerKind,
      minOverlapRate: criteria.minOverlapRate,
      minTop1Same: criteria.minTop1Same,
    },
    kinds: readiness.kinds,
  }
}
