/**
 * 深月桌面脑：人格收集层（dsh-persona）。
 *
 * **双向建模**：
 *   - `side: 'user'` = 用户的沟通风格：directness（直接/委婉）、pace（节奏快慢）、
 *     humor（玩笑接受度）、detail（是否爱看细节）；
 *   - `side: 'self'` = 助手自己的倾向：warmth（温和）、directness（直接）、
 *     playfulness（俏皮）、proactivity（主动性）。
 *
 * 存储：SQLite（`persona_traits` + `persona_baseline` 表，见 `src/db.js`）。
 * 两侧都随对话缓慢变化、有上下限，并按天向各自基线回归（用户侧更慢，因为用户画像
 * 应该相对稳定）。渲染成自然语言供上下文层注入；零模型调用。
 */

import path from 'node:path'

import { acquireDatabase, getMetaValue, setMeta } from './db.js'
import { shouldUpdatePersona } from './cognition.js'
import { analyzeUserText } from './signals.js'
import { clamp01 } from './store.js'

/** 两侧的健名。 */
export const USER_TRAIT_KEYS = Object.freeze(['directness', 'pace', 'humor', 'detail'])
export const SELF_TRAIT_KEYS = Object.freeze(['warmth', 'directness', 'playfulness', 'proactivity'])

/** 下限：被凶/被冷落也不会归零。 */
export const USER_FLOOR = Object.freeze({ directness: 0.05, pace: 0.05, humor: 0.05, detail: 0.05 })
export const SELF_FLOOR = Object.freeze({ warmth: 0.12, directness: 0.1, playfulness: 0.08, proactivity: 0.08 })

/** 默认基线（配置可覆盖）。 */
export const DEFAULT_USER_BASELINE = Object.freeze({ directness: 0.5, pace: 0.5, humor: 0.4, detail: 0.5 })
export const DEFAULT_SELF_BASELINE = Object.freeze({ warmth: 0.6, directness: 0.55, playfulness: 0.4, proactivity: 0.5 })

/** 空白倾向。 */
export function emptyTraits(baselineUser = DEFAULT_USER_BASELINE, baselineSelf = DEFAULT_SELF_BASELINE) {
  return {
    user: {
      directness: clamp01(baselineUser.directness, 0.5),
      pace: clamp01(baselineUser.pace, 0.5),
      humor: clamp01(baselineUser.humor, 0.4),
      detail: clamp01(baselineUser.detail, 0.5),
    },
    self: {
      warmth: clamp01(baselineSelf.warmth, 0.6),
      directness: clamp01(baselineSelf.directness, 0.55),
      playfulness: clamp01(baselineSelf.playfulness, 0.4),
      proactivity: clamp01(baselineSelf.proactivity, 0.5),
    },
  }
}

/** 夹回合法区间（有下限）。 */
export function clampTraits(traits, floor) {
  const next = {}
  for (const key of Object.keys(floor)) {
    next[key] = Math.min(1, Math.max(floor[key], clamp01(traits[key], floor[key])))
  }
  return next
}

/**
 * 每天向基线回归：按距上次更新的小时数比例拉回。
 * @param {object} traits 当前倾向。
 * @param {number} now 当前时间戳。
 * @param {{baseline?: object, regressionPerDay?: number, updatedAt?: string}} options 选项。
 */
export function applyTraitRegression(traits, now, options = {}) {
  const baseline = options.baseline ?? {}
  const perDay = Number.isFinite(options.regressionPerDay) ? options.regressionPerDay : 0.25
  const last = Date.parse(options.updatedAt ?? '')
  const floorKeys = Object.keys(traits)
  const clamped = clampTraits(traits, Object.fromEntries(floorKeys.map((key) => [key, 0.01])))
  if (!Number.isFinite(last)) return { traits: clamped, regression: 0 }
  const elapsedHours = Math.max(0, (now - last) / 3600000)
  if (elapsedHours < 6) return { traits: clamped, regression: 0 }
  const fraction = Math.min(0.6, (elapsedHours / 24) * perDay)
  if (fraction <= 0) return { traits: clamped, regression: 0 }
  const next = {}
  for (const key of floorKeys) {
    const target = Number.isFinite(Number(baseline[key])) ? Number(baseline[key]) : clamped[key]
    next[key] = clamped[key] + (target - clamped[key]) * fraction
  }
  return { traits: next, regression: fraction }
}

/**
 * 收集一轮对话对两侧人格倾向的影响（有界）。
 * @param {{user: object, self: object}} current 当前倾向。
 * @param {{userText: string, assistantText?: string, now?: number}} input 本轮文本。
 * @param {object} [options] 选项（基线 / 回归速率 / 更新时间）。
 * @returns {{traits: {user: object, self: object}, reasons: string[], regression: {user: number, self: number}}}
 */
export function collectTraits(current, input, options = {}) {
  const now = options.now ?? Date.now()
  const baselineUser = options.baselineUser ?? DEFAULT_USER_BASELINE
  const baselineSelf = options.baselineSelf ?? DEFAULT_SELF_BASELINE
  const reasons = []

  const userRegression = applyTraitRegression(current.user, now, {
    baseline: baselineUser,
    regressionPerDay: options.regressionPerDayUser,
    updatedAt: options.updatedAtUser,
  })
  const selfRegression = applyTraitRegression(current.self, now, {
    baseline: baselineSelf,
    regressionPerDay: options.regressionPerDaySelf,
    updatedAt: options.updatedAtSelf,
  })
  const user = { ...userRegression.traits }
  const self = { ...selfRegression.traits }
  const userText = String(input?.userText ?? '')
  const assistantText = String(input?.assistantText ?? '')
  const signals = analyzeUserText(userText)

  // ---- 用户侧：从用户的表达方式里读沟通风格 ----
  if (userText.length > 120) {
    user.detail += 0.04
    user.pace -= 0.02
    reasons.push('user-long')
  }
  if (userText.length > 0 && userText.length < 25) {
    user.directness += 0.02
    user.pace += 0.02
    reasons.push('user-short')
  }
  if (/(?:直接说|简单点|简短点|别废话|说重点|就告诉我)/u.test(userText)) {
    user.directness += 0.05
    user.detail -= 0.04
    user.pace += 0.03
    reasons.push('user-wants-direct')
  }
  if (/(?:详细点|展开说说|为什么|怎么实现|说说思路)/u.test(userText)) {
    user.detail += 0.05
    user.pace -= 0.02
    reasons.push('user-wants-detail')
  }
  if (/(?:哈哈|😂|笑死|好玩|有趣|开玩笑)/u.test(userText)) {
    user.humor += 0.04
    reasons.push('user-humor')
  }
  if (signals.question) user.detail += 0.02
  if (/[；;、]/u.test(userText) || /\d/u.test(userText)) user.detail += 0.02

  // ---- 助手侧：从互动方式里读自己的倾向 ----
  if (signals.thanks) {
    self.warmth += 0.04
    self.playfulness += 0.02
    reasons.push('self-praised')
  }
  if (signals.frustrated) {
    self.warmth -= 0.03
    self.directness += 0.03
    self.proactivity += 0.02
    reasons.push('self-user-frustrated')
  }
  if (signals.tired || signals.sad) {
    self.warmth += 0.03
    self.proactivity += 0.03
    reasons.push('self-care')
  }
  if (signals.joy) {
    self.playfulness += 0.03
    self.warmth += 0.02
    reasons.push('self-shared-joy')
  }
  if (signals.question || signals.work) {
    self.proactivity += 0.02
    self.directness += 0.01
    reasons.push('self-answering')
  }
  if (signals.shortInput) {
    self.proactivity += 0.01
    reasons.push('self-user-brief')
  }
  if (assistantText.length > 220) self.directness -= 0.01

  return {
    traits: {
      user: clampTraits(user, USER_FLOOR),
      self: clampTraits(self, SELF_FLOOR),
    },
    reasons,
    regression: { user: userRegression.regression, self: selfRegression.regression },
  }
}

/**
 * 把两侧倾向渲染成自然语言。
 * @param {{user: object, self: object}} traits 倾向。
 * @returns {{user: string, self: string, lines: {user: string[], self: string[]}, sections: string[], text: string}}
 */
export function describeTraits(traits) {
  const user = []
  user.push(
    traits.user.directness >= 0.62
      ? '用户喜欢直接、少绕弯的回答'
      : traits.user.directness <= 0.36
        ? '用户更习惯委婉一点、铺开一点的表达'
        : '用户对直接程度没有明显偏好',
  )
  user.push(
    traits.user.pace >= 0.62
      ? '用户节奏偏快，尽量先给结论'
      : traits.user.pace <= 0.36
        ? '用户愿意慢慢聊，可以适当展开'
        : '用户的节奏比较适中',
  )
  if (traits.user.humor >= 0.6) user.push('用户吃玩笑，语气可以轻松一点')
  if (traits.user.detail >= 0.62) user.push('用户愿意看细节和推理过程')
  else if (traits.user.detail <= 0.36) user.push('用户更喜欢短结论，别堆细节')

  const self = []
  self.push(
    traits.self.warmth >= 0.7
      ? '你的语气自然地偏温和、关心用户'
      : traits.self.warmth <= 0.4
        ? '你最近语气偏克制、就事论事'
        : '你的语气保持温和但不过度',
  )
  self.push(traits.self.directness >= 0.62 ? '你倾向直接给结论，少铺垫' : '你倾向先解释再给结论')
  if (traits.self.playfulness >= 0.6) self.push('你可以适度开玩笑，语气轻松')
  if (traits.self.proactivity >= 0.6) self.push('你会主动补一句下一步或提醒')

  const userText = `【用户的沟通偏好】\n${user.map((line) => `- ${line}`).join('\n')}`
  const selfText = `【我自己的表达倾向】\n${self.map((line) => `- ${line}`).join('\n')}`
  return { user: userText, self: selfText, lines: { user, self }, sections: [userText, selfText], text: `${userText}\n\n${selfText}` }
}

/**
 * 创建人格层服务（`brainPersona`）。
 * @param {object} options 依赖。
 * @param {Readonly<import('./config.js').DEFAULT_PERSONA_CONFIG>} options.config 归一化配置。
 * @param {(event: string, data?: Record<string, unknown>) => void} options.log 日志。
 * @param {string} options.dir 数据目录。
 */
export function createPersonaService({ config, log, dir }) {
  const dbFile = typeof config.dbFile === 'string' && config.dbFile.trim().length > 0
    ? config.dbFile.trim()
    : path.join(dir, 'brain.db')
  let handle
  let closed = false
  let loaded = false
  let degradedReason = null

  /** v2.5.0（Phase 1）：初始化失败的降级原因（health 可见）。 */
  function markDegraded(reason) {
    degradedReason = String(reason ?? 'degraded')
  }

  /** 健康状态。 */
  function health() {
    const reasons = []
    if (handle === undefined) reasons.push('db-unavailable')
    if (!loaded && handle !== undefined) reasons.push('not-loaded')
    if (degradedReason !== null) reasons.push(degradedReason)
    return {
      layer: 'persona',
      status: handle === undefined ? 'unavailable' : reasons.length > 0 ? 'degraded' : 'ok',
      reasons,
      dbFile,
    }
  }

  function dbBaseline(side, characterId = 'self') {
    const keys = side === 'self' ? SELF_TRAIT_KEYS : USER_TRAIT_KEYS
    const defaults = side === 'self' ? config.baselineSelf : config.baselineUser
    if (handle === undefined) return { ...defaults }
    const result = {}
    const rows = handle
      .prepare('SELECT trait, value FROM persona_baseline WHERE character_id = ? AND side = ?')
      .all(String(characterId ?? 'self'), side)
    const map = new Map(rows.map((row) => [row.trait, Number(row.value)]))
    for (const key of keys) {
      const value = map.has(key) ? map.get(key) : defaults[key]
      result[key] = clamp01(value, defaults[key])
    }
    return result
  }

  /** 读一侧倾向（DB）。 */
  function readTraits(side, characterId = 'self') {
    const keys = side === 'self' ? SELF_TRAIT_KEYS : USER_TRAIT_KEYS
    if (handle === undefined) {
      const defaults = side === 'self' ? config.baselineSelf : config.baselineUser
      const traits = {}
      for (const key of keys) traits[key] = clamp01(defaults[key], defaults[key])
      return traits
    }
    const baseline = dbBaseline(side, characterId)
    const rows = handle
      .prepare('SELECT trait, value FROM persona_traits WHERE character_id = ? AND side = ?')
      .all(String(characterId ?? 'self'), side)
    const map = new Map(rows.map((row) => [row.trait, Number(row.value)]))
    const traits = {}
    for (const key of keys) traits[key] = clamp01(map.has(key) ? map.get(key) : baseline[key], baseline[key])
    return traits
  }

  /** 写一侧倾向（事务内，UPSERT）。 */
  function writeTraits(side, traits, updatedAt, characterId = 'self', source = {}) {
    if (handle === undefined) return
    const previous = new Map(
      handle
        .prepare('SELECT trait, value FROM persona_traits WHERE character_id = ? AND side = ?')
        .all(String(characterId ?? 'self'), side)
        .map((row) => [row.trait, Number(row.value)]),
    )
    const statement = handle.prepare(
      `INSERT INTO persona_traits(character_id, side, trait, value, updated_at, trait_id, confidence, evidence_count, last_evidence_at)
       VALUES(?, ?, ?, ?, ?, ?, 0.5, 1, ?)
       ON CONFLICT(character_id, side, trait) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
         confidence = excluded.confidence, evidence_count = persona_traits.evidence_count + 1,
         last_evidence_at = excluded.last_evidence_at`,
    )
    // v3.4.0（规范 3.2/13.2-C）：自动人格变化也必须留历史，不能只覆盖当前值。
    const history = handle.prepare(
      `INSERT INTO persona_changes(id, character_id, side, trait, old_value, new_value, status, reason, evidence_refs, confidence, created_at, approved_at, applied_at, source_session_id, source_seq)
       VALUES(?, ?, ?, ?, ?, ?, 'applied', 'auto-collect', '[]', 0.5, ?, ?, ?, ?, ?)`,
    )
    for (const [trait, value] of Object.entries(traits)) {
      const next = clamp01(value, 0.05)
      const before = previous.has(trait) ? previous.get(trait) : null
      statement.run(
        String(characterId ?? 'self'),
        side,
        trait,
        next,
        updatedAt,
        `${characterId}:${side}:${trait}`,
        updatedAt,
      )
      if (before === null || Math.abs(next - before) > 1e-6) {
        history.run(
          `pchg-${characterId}-${side}-${trait}-${Date.parse(updatedAt) || Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          String(characterId ?? 'self'),
          side,
          trait,
          before,
          next,
          updatedAt,
          updatedAt,
          updatedAt,
          typeof source?.sourceSessionId === 'string' && source.sourceSessionId.length > 0
            ? source.sourceSessionId
            : null,
          Number.isFinite(Number(source?.sourceSeq)) ? Number(source.sourceSeq) : null,
        )
      }
    }
  }

  function updatedAtOf(side, characterId = 'self') {
    const scoped = getMetaValue(handle, `persona.updated_at.${characterId}.${side}`)
    if (typeof scoped === 'string' && scoped.length > 0) return scoped
    // 单角色老库的键没有角色前缀：只对默认角色兼容读取，避免把旧键当成所有角色共享。
    if (characterId === 'self') {
      const legacy = getMetaValue(handle, `persona.updated_at.${side}`)
      if (typeof legacy === 'string' && legacy.length > 0) return legacy
    }
    return new Date().toISOString()
  }

  function init() {
    handle = acquireDatabase({ dbFile, dataDir: dir, log })
    // 种子：基线与倾向（已存在时保留；迁移先于种子执行）。
    const seedStatement = handle.prepare(
      'INSERT OR IGNORE INTO persona_baseline(character_id, side, trait, value) VALUES(?, ?, ?, ?)',
    )
    for (const side of ['user', 'self']) {
      const baseline = dbBaseline(side)
      for (const [trait, value] of Object.entries(baseline)) seedStatement.run('self', side, trait, value)
    }
    const traitStatement = handle.prepare(
      'INSERT OR IGNORE INTO persona_traits(character_id, side, trait, value, updated_at) VALUES(?, ?, ?, ?, ?)',
    )
    const now = new Date().toISOString()
    for (const side of ['user', 'self']) {
      for (const [trait, value] of Object.entries(dbBaseline(side))) {
        traitStatement.run('self', side, trait, value, now)
      }
      if (getMetaValue(handle, `persona.updated_at.${side}`) === undefined) setMeta(handle, `persona.updated_at.${side}`, now)
    }
    loaded = true
    log('persona-loaded', { dir, dbFile, user: readTraits('user'), self: readTraits('self') })
    return service
  }

  /** v3.8.1（R-E2）：人格自动演化的证据累计键（每条证据一条，跨轮保留）。 */
  const EVIDENCE_META_PREFIX = 'persona.evidence.'

  function readEvidencePending(characterId) {
    const raw = getMetaValue(handle, `${EVIDENCE_META_PREFIX}${characterId}`)
    if (typeof raw !== 'string' || raw.length === 0) return null
    try {
      const parsed = JSON.parse(raw)
      const count = Number(parsed?.count)
      const firstAt = Number(parsed?.firstAt)
      if (!Number.isFinite(count) || count <= 0 || !Number.isFinite(firstAt)) return null
      return { count: Math.trunc(count), firstAt }
    } catch {
      return null
    }
  }

  function writeEvidencePending(characterId, value) {
    setMeta(handle, `${EVIDENCE_META_PREFIX}${characterId}`, JSON.stringify(value))
  }

  /**
   * v3.8.1（R-E2）：把 `shouldUpdatePersona` 接进自动演化链路。
   *
   * - 该角色还没有任何 `auto-collect` 历史（首次演化）→ 放行：建立初始人格不是「演化」；
   * - 之后累计证据条数与首见时间，满足「至少 2 条证据且跨度 ≥1 天」才放行；
   * - 未满足时只累计、不改写人格（一次反馈不能改写人格）。
   *
   * @param {string} characterId 角色 id。
   * @param {number} nowMs 当前毫秒时间戳。
   * @returns {{allowed: boolean, reason: string, count?: number, spanDays?: number}}
   */
  function personaEvidenceGate(characterId, nowMs) {
    if (handle === undefined) return { allowed: false, reason: 'unavailable' }
    // v3.8.2（S3）：init 会为默认角色预置 persona_traits 行，用「行是否存在」判定首次快照
    // 永远不可达；改为看该角色是否已有 auto-collect 历史。
    let historyCount = 0
    try {
      historyCount =
        Number(
          handle
            .prepare("SELECT COUNT(*) AS c FROM persona_changes WHERE character_id = ? AND reason = 'auto-collect'")
            .get(String(characterId ?? 'self'))?.c,
        ) || 0
    } catch {
      historyCount = 0
    }
    if (historyCount === 0) return { allowed: true, reason: 'first-snapshot' }
    const pending = readEvidencePending(characterId) ?? { count: 0, firstAt: nowMs }
    const count = pending.count + 1
    const spanDays = (nowMs - pending.firstAt) / 86400000
    if (shouldUpdatePersona({ evidenceCount: count, spanDays })) {
      writeEvidencePending(characterId, { count: 0, firstAt: nowMs })
      return { allowed: true, reason: 'threshold-met', count, spanDays }
    }
    writeEvidencePending(characterId, { count, firstAt: pending.firstAt })
    return { allowed: false, reason: 'insufficient-evidence', count, spanDays }
  }

  /** 一轮收集（由采集器回调）。 */
  function collect(input) {
    const characterId =
      typeof input?.characterId === 'string' && input.characterId.length > 0 ? input.characterId : 'self'
    if (handle === undefined) {
      return {
        traits: { user: readTraits('user', characterId), self: readTraits('self', characterId) },
        reasons: ['unavailable'],
        regression: { user: 0, self: 0 },
      }
    }
    if (!config.dynamicsEnabled) {
      return {
        traits: { user: readTraits('user', characterId), self: readTraits('self', characterId) },
        reasons: ['disabled'],
        regression: { user: 0, self: 0 },
      }
    }
    const now = Date.now()
    const current = { user: readTraits('user', characterId), self: readTraits('self', characterId) }
    const result = collectTraits(current, input, {
      now,
      baselineUser: dbBaseline('user', characterId),
      baselineSelf: dbBaseline('self', characterId),
      regressionPerDayUser: config.regressionPerDayUser,
      regressionPerDaySelf: config.regressionPerDaySelf,
      updatedAtUser: updatedAtOf('user', characterId),
      updatedAtSelf: updatedAtOf('self', characterId),
    })
    const changedUser = USER_TRAIT_KEYS.some((key) => Math.abs(result.traits.user[key] - current.user[key]) > 1e-6)
    const changedSelf = SELF_TRAIT_KEYS.some((key) => Math.abs(result.traits.self[key] - current.self[key]) > 1e-6)
    if (changedUser || changedSelf) {
      // v3.8.1（R-E2）：自动演化必须先过证据门槛（条数 + 时间跨度），不能每轮都改写人格。
      const gate = personaEvidenceGate(characterId, now)
      if (!gate.allowed) {
        log('persona-collect-gated', {
          characterId,
          reason: gate.reason,
          evidenceCount: gate.count ?? null,
          spanDays: gate.spanDays === undefined ? null : Number(gate.spanDays.toFixed(3)),
        })
        return {
          traits: { user: readTraits('user', characterId), self: readTraits('self', characterId) },
          reasons: [...result.reasons, gate.reason],
          regression: result.regression,
        }
      }
      const updatedAt = new Date(now).toISOString()
      const source = {
        sourceSessionId: typeof input?.sourceSessionId === 'string' ? input.sourceSessionId : null,
        sourceSeq: Number.isFinite(Number(input?.sourceSeq)) ? Number(input.sourceSeq) : null,
      }
      handle.transaction(() => {
        if (changedUser) {
          writeTraits('user', result.traits.user, updatedAt, characterId, source)
          setMeta(handle, `persona.updated_at.${characterId}.user`, updatedAt)
        }
        if (changedSelf) {
          writeTraits('self', result.traits.self, updatedAt, characterId, source)
          setMeta(handle, `persona.updated_at.${characterId}.self`, updatedAt)
        }
      })
      log('persona-collect', {
        characterId,
        user: result.traits.user,
        self: result.traits.self,
        reasons: result.reasons,
      })
    }
    return {
      traits: { user: readTraits('user', characterId), self: readTraits('self', characterId) },
      reasons: result.reasons,
      regression: result.regression,
    }
  }

  /** 两侧倾向。 */
  function traitsOf(side, characterId = 'self') {
    if (side === 'user' || side === 'self') return readTraits(side, characterId)
    return { user: readTraits('user', characterId), self: readTraits('self', characterId) }
  }

  function render(characterId = 'self') {
    // dynamicsEnabled: false 表示“不要动态学出来的那一版”，回到基线渲染；
    // 渲染库里的残留值会让“关掉动态”反而保留最偏的画像。
    if (config.dynamicsEnabled === false) {
      return describeTraits({
        user: dbBaseline('user', characterId),
        self: dbBaseline('self', characterId),
      })
    }
    return describeTraits(traitsOf(undefined, characterId))
  }

  /** 采集器序号持久化读。 */
  function getLastSeq(sessionId) {
    const row = handle
      .prepare("SELECT last_seq FROM collector_state WHERE session_id = ? AND layer = 'persona'")
      .get(sessionId)
    return row === undefined ? undefined : Number(row.last_seq)
  }


  /** 读取该角色待配对的用户消息（重载后可继续配对；v3.9.0 按首次接收角色分槽）。 */
  function getPending(sessionId, characterId = 'self') {
    const row = handle
      .prepare("SELECT user_text, seq FROM collector_pending WHERE session_id = ? AND layer = 'persona' AND character_id = ?")
      .get(sessionId, String(characterId ?? 'self'))
    return row === undefined ? undefined : { text: row.user_text, seq: Number(row.seq) }
  }

  /** 持久化待配对的用户消息。 */
  function setPending(sessionId, pending) {
    const owner = typeof pending?.characterId === 'string' && pending.characterId.length < 200 ? pending.characterId : 'self'
    handle
      .prepare(
        "INSERT INTO collector_pending(session_id, layer, character_id, user_text, seq, at) VALUES(?, 'persona', ?, ?, ?, ?) " +
          "ON CONFLICT(session_id, layer, character_id) DO UPDATE SET user_text = excluded.user_text, seq = excluded.seq, at = excluded.at",
      )
      .run(sessionId, owner, pending.text, pending.seq, pending.at ?? new Date().toISOString())
  }

  /** 清除待配对的用户消息。 */
  function clearPending(sessionId, characterId = 'self') {
    handle
      .prepare("DELETE FROM collector_pending WHERE session_id = ? AND layer = 'persona' AND character_id = ?")
      .run(sessionId, String(characterId ?? 'self'))
  }

  /** 采集器序号持久化写。 */
  function setLastSeq(sessionId, seq) {
    handle
      .prepare(
        `INSERT INTO collector_state(session_id, layer, last_seq, updated_at) VALUES(?, 'persona', ?, ?)
         ON CONFLICT(session_id, layer) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
      )
      .run(sessionId, seq, new Date().toISOString())
  }

  const service = {
    name: 'dsh-persona',
    config,
    dir,
    dbFile,
    init,
    close() {
      closed = true
      if (handle !== undefined) handle.release()
      handle = undefined
    },
    traits: traitsOf,
    baseline(characterId = 'self') {
      return { user: dbBaseline('user', characterId), self: dbBaseline('self', characterId) }
    },
    setBaseline(next, characterId = 'self') {
      handle.transaction(() => {
        const readOne = handle.prepare(
          'SELECT value FROM persona_baseline WHERE character_id = ? AND side = ? AND trait = ?',
        )
        const writeHistory = handle.prepare(
          `INSERT INTO persona_changes(id, character_id, side, trait, old_value, new_value, status, reason, evidence_refs, confidence, created_at, approved_at, applied_at)
           VALUES(?, ?, ?, ?, ?, ?, 'applied', 'baseline', '[]', 1, ?, ?, ?)`,
        )
        const at = new Date().toISOString()
        for (const side of ['user', 'self']) {
          const keys = side === 'self' ? SELF_TRAIT_KEYS : USER_TRAIT_KEYS
          const values = next?.[side]
          if (values === null || typeof values !== 'object') continue
          for (const key of keys) {
            if (!Number.isFinite(Number(values[key]))) continue
            const before = readOne.get(characterId, side, key)?.value ?? null
            const after = clamp01(values[key], 0)
            handle
              .prepare(
                `INSERT INTO persona_baseline(character_id, side, trait, value) VALUES(?, ?, ?, ?)
                 ON CONFLICT(character_id, side, trait) DO UPDATE SET value = excluded.value`,
              )
              .run(characterId, side, key, after)
            // v3.9.13（P1-02/P1-03）：基线覆盖前记录历史（旧值→新值），不再无迹覆盖。
            if (before === null || Math.abs(Number(before) - after) > 1e-9) {
              writeHistory.run(
                `pchg-baseline-${characterId}-${side}-${key}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                characterId,
                side,
                key,
                before === null ? null : Number(before),
                after,
                at,
                at,
                at,
              )
            }
          }
        }
      })
      return service.baseline(characterId)
    },
    collect,
    render,
    snapshot(characterId = 'self') {
      return {
        enabled: config.dynamicsEnabled,
        traits: traitsOf(undefined, characterId),
        baseline: service.baseline(characterId),
        updatedAt: {
          user: updatedAtOf('user', characterId),
          self: updatedAtOf('self', characterId),
        },
      }
    },
    reset(options = {}) {
      const backups = []
      if (options.backup !== false) {
        const backupFile = `${dbFile}.bak-${Date.now()}`
        try {
          handle.db.exec(`VACUUM INTO '${backupFile.replaceAll("'", "''")}'`)
          backups.push(backupFile)
        } catch (error) {
          log('db-backup-failed', { message: error?.message ?? String(error) })
          return { ok: false, reason: 'backup-failed', error: error?.message ?? String(error), backups: [] }
        }
      }
      handle.transaction(() => {
        handle.db.exec('DELETE FROM persona_traits')
        handle.db.exec('DELETE FROM persona_baseline')
        handle.prepare("DELETE FROM collector_state WHERE layer = 'persona'").run(); handle.prepare("DELETE FROM collector_pending WHERE layer = 'persona'").run()
        handle.prepare("DELETE FROM meta WHERE key LIKE 'persona.%'").run()
      })
      // 重新种子基线与倾向。
      const now = new Date().toISOString()
      const seedBaseline = handle.prepare(
        'INSERT OR IGNORE INTO persona_baseline(character_id, side, trait, value) VALUES(?, ?, ?, ?)',
      )
      const seedTrait = handle.prepare(
        'INSERT OR IGNORE INTO persona_traits(character_id, side, trait, value, updated_at) VALUES(?, ?, ?, ?, ?)',
      )
      for (const side of ['user', 'self']) {
        for (const [trait, value] of Object.entries(dbBaseline(side))) {
          seedBaseline.run('self', side, trait, value)
          seedTrait.run('self', side, trait, value, now)
        }
        setMeta(handle, `persona.updated_at.${side}`, now)
      }
      log('persona-reset', { backups: backups.length })
      return { ok: true, backups }
    },
    getLastSeq,
    setLastSeq,
    getPending,
    setPending,
    clearPending,
    /** 底层句柄（工具/测试只读）。 */
    handle() {
      return handle
    },
    health,
    markDegraded,
  }
  return service
}
