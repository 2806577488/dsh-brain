/**
 * 深月桌面脑：**能力档案 K**（v2.3.6 / 心智回路 P0.6）。
 *
 * 能力是**用户级**的，不是角色卡级：同一用户在不同角色卡下应当被"按同一水平对待"，
 * 否则"在 A 卡是专家、在 B 卡是新手"既荒谬又危险（设计 v0.6 §2.4.1 / v0.7 §2.4）。
 * 所以：
 *   - 数据放 `user_competence(domain, declared, evidence, level, updated_at)`（不按角色）；
 *   - 证据计数放 `meta` 的 `competence.counters.<domain>`（JSON），可跨重启；
 *   - 权重是**启发式**（v0.6 §2.4.2 明确"先记录分项，样本够了再拟合"），
 *     所以 `term`（术语密度）永远标 `heuristic`，不假装是确定信号。
 *
 * 规则（硬约束）：
 *   - 证据 `E = clamp(Σ, 0, 0.75)`：**证据只能抬到"熟手"，不能凭证据成为专家**；
 *   - 专家要么用户声明，要么声明 + 证据同时满足；
 *   - 沉默（没有信号）不产生任何证据；
 *   - 纠正/否定（−0.40）权重必须高于确认/复用（+0.25）；
 *   - "坚持"最多只算 +0.05（不因重复强调而升档）；
 *   - `E *= 0.5^(未用天数/180)`：长期不用会自动回落。
 *
 * 本文件前半是纯函数（无 DB、可单测），后半是 `createCompetenceStore`（写 DB）。
 */

/** 三个能力档位（低 → 高）。 */
export const COMPETENCE_LEVELS = Object.freeze(['novice', 'practitioner', 'expert'])

/** 档位中文名（注入/命令用）。 */
export const LEVEL_LABELS = Object.freeze({ novice: '新手', practitioner: '熟手', expert: '专家' })

/** 默认域（没有配置 role.domain 时）。 */
export const DEFAULT_COMPETENCE_DOMAIN = 'general'

/** 证据上限：证据最高只能到"熟手"档对应的 0.75。 */
export const EVIDENCE_CAP = 0.75

/** 证据权重（v0.6 §2.4.2）。 */
export const EVIDENCE_WEIGHTS = Object.freeze({
  produce: 0.3,
  confirm: 0.25,
  reject: -0.4,
  term: 0.15,
  fallback: -0.3,
  insist: 0.05,
})

/** 证据衰减：半衰期 180 天。 */
export const EVIDENCE_HALF_LIFE_DAYS = 180

/** 从"熟手"起算的证据门槛（E 达到它才算熟手）。 */
const EVIDENCE_PRACTITIONER_THRESHOLD = 0.25

const DAY_MS = 24 * 60 * 60 * 1000

/** 归一化域（空/非法一律默认域）。 */
export function normalizeDomain(domain) {
  const value = typeof domain === 'string' ? domain.trim() : ''
  return value.length > 0 ? value.slice(0, 40) : DEFAULT_COMPETENCE_DOMAIN
}

/** 归一化档位；未知返回 null（不悄悄当新手——调用方要能区分"没声明"）。 */
export function normalizeLevel(level) {
  const value = typeof level === 'string' ? level.trim().toLowerCase() : ''
  return COMPETENCE_LEVELS.includes(value) ? value : null
}

/** 空证据计数。 */
export function emptyEvidenceState() {
  return { produce: 0, confirm: 0, reject: 0, term: 0, fallback: 0, insist: 0, lastUsedAt: null }
}

/** 容错读证据计数（JSON 损坏/缺字段一律归零，绝不抛）。 */
export function normalizeEvidenceState(raw) {
  const base = emptyEvidenceState()
  let value = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      value = null
    }
  }
  if (value === null || typeof value !== 'object') return base
  const count = (key) => {
    const number = Number(value[key])
    return Number.isFinite(number) && number > 0 ? Math.min(1000, Math.round(number)) : 0
  }
  const lastUsedAt = typeof value.lastUsedAt === 'string' && Number.isFinite(Date.parse(value.lastUsedAt))
    ? new Date(Date.parse(value.lastUsedAt)).toISOString()
    : null
  return {
    produce: count('produce'),
    // 不在白名单里的键被丢弃（"术语密度"是 0..1 的比值，单独归一化）
    confirm: count('confirm'),
    reject: count('reject'),
    term: Number.isFinite(Number(value.term)) ? Math.max(0, Math.min(1, Number(value.term))) : 0,
    fallback: count('fallback'),
    insist: count('insist'),
    lastUsedAt,
  }
}

/**
 * 证据分项（纯函数；启发式，见 v0.6 §2.4.2）。
 *
 * @param {object} state 证据计数（`emptyEvidenceState()` 的形状）。
 * @param {number} [now] 当前时间戳（衰减用；单测传固定值）。
 * @returns {{components: object, decay: number, daysIdle: number, raw: number, E: number, capped: boolean}}
 */
export function evidenceComponents(state, now = Date.now()) {
  const value = normalizeEvidenceState(state)
  const components = {
    // 产出次数：边际递减 1 − e^(−n/20)。产出 ≠ 正确，只当"熟悉度"。
    produce: EVIDENCE_WEIGHTS.produce * (1 - Math.exp(-value.produce / 20)),
    // 显式确认/复用：几轮就接近上限（不要求 20 次）。
    confirm: EVIDENCE_WEIGHTS.confirm * (1 - Math.exp(-value.confirm / 2)),
    // 纠正/否定：单次即满权重（纠正必须比确认更重）。
    reject: EVIDENCE_WEIGHTS.reject * Math.min(1, value.reject),
    // 术语密度：弱代理，永远是 heuristic。
    term: EVIDENCE_WEIGHTS.term * Math.max(0, Math.min(1, value.term)),
    // 回退（"重来"/"不对"）：单次即扣。
    fallback: EVIDENCE_WEIGHTS.fallback * Math.min(1, value.fallback),
    // 坚持：最多只算 0.05，重复强调不能升档。
    insist: Math.min(EVIDENCE_WEIGHTS.insist, EVIDENCE_WEIGHTS.insist * value.insist),
  }
  const raw = Object.values(components).reduce((total, item) => total + item, 0)
  const lastUsed = typeof value.lastUsedAt === 'string' ? Date.parse(value.lastUsedAt) : Number.NaN
  const daysIdle = Number.isFinite(lastUsed) ? Math.max(0, (now - lastUsed) / DAY_MS) : 0
  const decay = Math.pow(0.5, daysIdle / EVIDENCE_HALF_LIFE_DAYS)
  const clamped = Math.max(0, Math.min(EVIDENCE_CAP, raw))
  const E = Math.round(clamped * decay * 1000) / 1000
  return {
    components,
    decay: Math.round(decay * 1000) / 1000,
    daysIdle: Math.round(daysIdle * 100) / 100,
    raw: Math.round(raw * 1000) / 1000,
    E: Math.max(0, E),
    // 权重之和恰好等于 0.75（设计口径），所以"封顶"= 已经到上限，而不是越过。
    capped: raw >= EVIDENCE_CAP - 1e-9,
  }
}

/** 只看证据得到的档位（证据最多到熟手）。 */
export function evidenceLevel(E) {
  const value = Number.isFinite(Number(E)) ? Math.max(0, Number(E)) : 0
  return value >= EVIDENCE_PRACTITIONER_THRESHOLD ? 'practitioner' : 'novice'
}

/**
 * 合并"用户声明"与证据，得到最终档位。
 *
 * - 声明是**硬覆盖**（用户可一键改档；声明 novice 不会被证据抬上去——用户说了算）；
 * - 没有声明时按证据（证据最多到熟手）；
 * - **任何 E 都不能让档位变成 expert**（专家只能来自声明）。
 *
 * @param {string|null|undefined} declared 用户声明档位。
 * @param {number} evidence 证据 E（0..0.75）。
 * @returns {'novice'|'practitioner'|'expert'}
 */
export function combineLevel(declared, evidence) {
  const level = normalizeLevel(declared)
  const e = Number.isFinite(Number(evidence)) ? Math.max(0, Math.min(EVIDENCE_CAP, Number(evidence))) : 0
  if (level !== null) return level
  return evidenceLevel(e)
}

/**
 * 能力档案的"可解释"视图（命令 / 注入 / 单测共用；纯函数）。
 *
 * @param {{domain?: string, declared?: string|null, evidenceState?: object, evidence?: number, now?: number}} input
 * @returns {{domain: string, declared: string|null, evidence: number, raw: number, capped: boolean,
 *            components: object, decay: number, daysIdle: number, evidenceLevel: string,
 *            level: string, levelLabel: string, heuristicTerm: boolean}}
 */
export function explainCompetence(input = {}) {
  const domain = normalizeDomain(input.domain)
  const declared = normalizeLevel(input.declared)
  let computed
  if (input.evidenceState !== undefined && input.evidenceState !== null) {
    computed = evidenceComponents(input.evidenceState, input.now ?? Date.now())
  } else {
    const evidence = Number.isFinite(Number(input.evidence)) ? Math.max(0, Math.min(EVIDENCE_CAP, Number(input.evidence))) : 0
    computed = {
      components: { produce: 0, confirm: 0, reject: 0, term: 0, fallback: 0, insist: 0, total: evidence },
      decay: 1,
      daysIdle: 0,
      raw: evidence,
      E: evidence,
      capped: false,
    }
  }
  const level = combineLevel(declared, computed.E)
  return {
    domain,
    declared,
    evidence: computed.E,
    raw: computed.raw,
    capped: computed.capped,
    components: computed.components,
    decay: computed.decay,
    daysIdle: computed.daysIdle,
    evidenceLevel: evidenceLevel(computed.E),
    level,
    levelLabel: LEVEL_LABELS[level],
    // 术语密度是弱代理（专家对病人说白话、外行抄术语都会反转），永远标 heuristic。
    heuristicTerm: true,
  }
}

/** 用户显式覆盖档位（纯函数：返回可写入的 declared 值；`null` 表示清除声明、回到证据档）。 */
export function overrideDeclared(current, nextLevel) {
  if (nextLevel === null || nextLevel === undefined || nextLevel === 'auto') return null
  return normalizeLevel(nextLevel) ?? normalizeLevel(current)
}

// ---------------------------------------------------------------------------
// 存储层（写 DB；口径与上面纯函数完全一致）
// ---------------------------------------------------------------------------

/**
 * 创建能力档案仓库（共用记忆层的 DB 句柄）。
 *
 * 表：`user_competence(domain PK, declared, evidence, level, updated_at)`（用户级、不按角色）；
 * 计数：`meta` 的 `competence.counters.<domain>`（JSON）——这样 `evidence` 列只存派生结果，
 * 计数丢了也能从 evidence 反推不了，所以计数单独持久化（同库、同事务）。
 *
 * @param {{handle: object, log?: Function, now?: () => number}} options
 */
export function createCompetenceStore({ handle, log = () => {}, now = () => Date.now() }) {
  let defaultDomain = DEFAULT_COMPETENCE_DOMAIN

  const countersKey = (domain) => `competence.counters.${normalizeDomain(domain)}`

  function readMeta(key) {
    try {
      const row = handle.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
      return typeof row?.value === 'string' ? row.value : undefined
    } catch {
      return undefined
    }
  }

  function writeMeta(key, value) {
    try {
      handle.db
        .prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, value)
    } catch {
      /* 计数写失败不阻塞（下次 noteSignal 再试） */
    }
  }

  function readCounters(domain) {
    const raw = readMeta(countersKey(domain))
    if (raw === undefined) return emptyEvidenceState()
    return normalizeEvidenceState(raw)
  }

  function writeCounters(domain, state) {
    writeMeta(countersKey(domain), JSON.stringify(state))
  }

  function readRow(domain) {
    try {
      return handle.db.prepare('SELECT * FROM user_competence WHERE domain = ?').get(normalizeDomain(domain))
    } catch {
      return undefined
    }
  }

  function listRows() {
    try {
      return handle.db.prepare('SELECT * FROM user_competence ORDER BY domain').all()
    } catch {
      return []
    }
  }

  /** 读一条能力档案（含分项；E 按当前时间衰减重算）。 */
  function get(domain) {
    const key = normalizeDomain(domain)
    const row = readRow(key)
    const state = readCounters(key)
    const explained = explainCompetence({
      domain: key,
      declared: row?.declared ?? null,
      evidenceState: state,
      now: now(),
    })
    return {
      ...explained,
      updatedAt: row?.updated_at ?? null,
      hasRecord: row !== undefined,
    }
  }

  /** 所有域（命令用）。 */
  function list() {
    return listRows()
      .map((row) => get(row.domain))
      .sort((left, right) => right.evidence - left.evidence)
  }

  function persist(domain, declared, state, explained) {
    const at = new Date(now()).toISOString()
    try {
      handle.db
        .prepare(
          `INSERT INTO user_competence(domain, declared, evidence, level, updated_at) VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(domain) DO UPDATE SET declared = excluded.declared, evidence = excluded.evidence,
             level = excluded.level, updated_at = excluded.updated_at`,
        )
        .run(domain, declared ?? null, explained.evidence, explained.level, at)
    } catch (error) {
      log('competence-write-failed', { domain, message: error?.message ?? String(error) })
    }
    writeCounters(domain, state)
  }

  /**
   * 记录一次证据信号（只接已有信号：确认/否定、产出、回退；不新造事件）。
   *
   * @param {string} domain 域。
   * @param {'produce'|'confirm'|'reject'|'term'|'fallback'|'insist'} signal 信号。
   * @param {{count?: number, density?: number, at?: string}} [options]
   *   - `count`：本次计几次（默认 1）；
   *   - `density`：仅 `term` 用（0..1 的术语密度）；
   *   - `at`：信号时间（默认现在）。
   * @returns {object} `get(domain)` 的结果。
   */
  function noteSignal(domain, signal, options = {}) {
    const key = normalizeDomain(domain)
    const state = readCounters(key)
    const count = Number.isFinite(Number(options.count)) ? Math.max(1, Math.min(20, Math.round(Number(options.count)))) : 1
    const at = typeof options.at === 'string' && Number.isFinite(Date.parse(options.at)) ? options.at : new Date(now()).toISOString()
    if (signal === 'term') {
      const density = Number.isFinite(Number(options.density)) ? Math.max(0, Math.min(1, Number(options.density))) : 0
      // 密度是"当前值"不是累加：取最大值，避免反复抄术语把分数堆上去。
      state.term = Math.max(Number(state.term) || 0, density)
    } else if (signal === 'produce') {
      state.produce += count
    } else if (signal === 'confirm') {
      state.confirm += count
    } else if (signal === 'reject') {
      state.reject += count
    } else if (signal === 'fallback') {
      state.fallback += count
    } else if (signal === 'insist') {
      state.insist += count
    } else {
      return get(key)
    }
    state.lastUsedAt = at
    const row = readRow(key)
    const explained = explainCompetence({
      domain: key,
      declared: row?.declared ?? null,
      evidenceState: state,
      now: now(),
    })
    persist(key, row?.declared ?? null, state, explained)
    log('competence-signal', { domain: key, signal, count, evidence: explained.evidence, level: explained.level })
    return get(key)
  }

  /**
   * 用户显式改档（一键覆盖；`'auto'`/null 表示回到证据档）。
   * @returns {object|null}
   */
  function setDeclaredLevel(domain, level) {
    const key = normalizeDomain(domain)
    const row = readRow(key)
    const declared = overrideDeclared(row?.declared ?? null, level)
    const state = readCounters(key)
    const explained = explainCompetence({ domain: key, declared, evidenceState: state, now: now() })
    persist(key, declared, state, explained)
    log('competence-declared', { domain: key, declared, level: explained.level })
    return get(key)
  }

  /** 当前默认域（memory 服务在会话/角色切换时设置）。 */
  function setDefaultDomain(domain) {
    defaultDomain = normalizeDomain(domain)
    return defaultDomain
  }

  function defaultDomainOf() {
    return defaultDomain
  }

  return {
    get,
    list,
    noteSignal,
    setDeclaredLevel,
    setDefaultDomain,
    defaultDomainOf,
    readCounters,
  }
}
