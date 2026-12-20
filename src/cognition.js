/**
 * Phase 3.1：独立认知主体。
 *
 * - Cognitive Profile：每个角色一份认知档案（版本 + 摘要）；
 * - Observation：角色观察到的内容（来源/时间/置信度）；
 * - Belief：角色形成的观点/判断（状态、证据、变化历史）；
 * - Profile Events：认知档案变化审计。
 *
 * 本模块不做权限判断、不跨角色共享；角色由 memory 层经 Boundary 解析后显式传入。
 */
import { shortId } from './store.js'

export const OBSERVATION_TYPES = Object.freeze(['fact', 'behavior', 'outcome', 'inference', 'observation'])
// v3.3.2（审查 M5/L13）：共享内容不得写成接收角色的观察（亲历）；
// 共享知识只能通过 shared_knowledge → belief（source_type=shared_knowledge）进入认知。
export const OBSERVATION_SOURCES = Object.freeze([
  'user_said',
  'model_inference',
  'system',
  // v3.4.0（规范 3.4）：任务执行结果 / 外部数据也是合法观察来源。
  'task_result',
  'external',
])
export const BELIEF_STATUSES = Object.freeze(['active', 'challenged', 'revised', 'superseded'])
export const BELIEF_SOURCES = Object.freeze(['self_inference', 'self_observation', 'shared_knowledge', 'user_stated'])

const clamp01 = (value, fallback = 0.5) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(1, Math.max(0, number))
}

const oneLine = (value, max) => {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

const parseRefs = (value) => {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string' && item.length > 0).slice(0, 20)
  if (typeof value === 'string' && value.length > 0) {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string').slice(0, 20) : []
    } catch {
      return []
    }
  }
  return []
}

/** v3.5.2：人格更新的默认阈值（证据条数 / 时间跨度天数）。 */
export const PERSONA_UPDATE_DEFAULTS = Object.freeze({ minEvidence: 2, minSpanDays: 1 })

/**
 * v3.5.2（Phase 3 规范残余）：人格/稳定特征是否值得因这批证据更新。
 *
 * 纯函数（不读写库），供 memory 层在「提议 → 批准 → 应用」之前做门槛判断：
 * - 单次证据（`evidenceCount < 2`）→ false：一次反馈不能改写人格；
 * - 短跨度（`spanDays < 1`，即同一段时间里的一次性材料）→ false；
 * - 有反向证据（`reverseEvidence === true`）→ false：不能只挑支持自己的证据；
 * - 稳定特征（`stableTrait === true`）→ false：基线特征不因短期证据漂移。
 *
 * @param {{evidenceCount?: number, spanDays?: number, reverseEvidence?: boolean, stableTrait?: boolean}} [input]
 * @param {{minEvidence?: number, minSpanDays?: number}} [options] 覆盖默认阈值。
 * @returns {boolean} true 才允许进入人格更新流程。
 */
export function shouldUpdatePersona(input = {}, options = {}) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const minEvidence = Math.max(
    2,
    Number.isFinite(Number(options?.minEvidence))
      ? Number(options.minEvidence)
      : PERSONA_UPDATE_DEFAULTS.minEvidence,
  )
  const minSpanDays = Math.max(
    1,
    Number.isFinite(Number(options?.minSpanDays)) ? Number(options.minSpanDays) : PERSONA_UPDATE_DEFAULTS.minSpanDays,
  )
  const evidenceCount = Number(source.evidenceCount)
  if (!Number.isFinite(evidenceCount) || evidenceCount < minEvidence) return false
  const spanDays = Number(source.spanDays)
  if (!Number.isFinite(spanDays) || spanDays < minSpanDays) return false
  if (source.reverseEvidence === true) return false
  if (source.stableTrait === true) return false
  return true
}

export function createCognitionStore({ db, log, now = () => new Date().toISOString() }) {
  const selectProfile = db.prepare('SELECT * FROM cognitive_profiles WHERE character_id = ?')
  const upsertProfile = db.prepare(
    `INSERT INTO cognitive_profiles(profile_id, character_id, profile_version, cognitive_summary, updated_at)
     VALUES(?, ?, 1, ?, ?)
     ON CONFLICT(character_id) DO UPDATE SET
       profile_id = excluded.profile_id,
       profile_version = profile_version + 1,
       cognitive_summary = excluded.cognitive_summary,
       updated_at = excluded.updated_at`,
  )
  const insertProfileEvent = db.prepare(
    `INSERT INTO cognitive_profile_events(id, character_id, profile_version, cognitive_summary, reason, at, source_episode_id, source_turn_ids)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectProfileEvents = db.prepare(
    'SELECT * FROM cognitive_profile_events WHERE character_id = ? ORDER BY at ASC, id ASC LIMIT ?',
  )

  const selectObservation = db.prepare('SELECT * FROM observations WHERE id = ? AND character_id = ?')
  const findObservationByTurn = db.prepare(
    `SELECT * FROM observations
      WHERE character_id = ? AND source_turn_id = ? AND observation_type = ? AND content = ? LIMIT 1`,
  )
  const insertObservation = db.prepare(
    `INSERT INTO observations(
       id, character_id, entity_id, episode_id, observation_type, content,
       source_type, source_id, source_turn_id, confidence, observed_at, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectBelief = db.prepare('SELECT * FROM beliefs WHERE id = ? AND character_id = ?')
  const findBelief = db.prepare(
    `SELECT * FROM beliefs
      WHERE character_id = ? AND subject_type = ? AND subject_id = ? AND proposition = ?
        AND status <> 'superseded' LIMIT 1`,
  )
  const insertBelief = db.prepare(
    `INSERT INTO beliefs(
       id, character_id, subject_type, subject_id, proposition, confidence, status,
       evidence_refs, source_type, shared_knowledge_id, source_turn_id, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateBeliefStmt = db.prepare(
    `UPDATE beliefs SET confidence = ?, status = ?, evidence_refs = ?, updated_at = ?
      WHERE id = ? AND character_id = ?`,
  )
  const insertBeliefChange = db.prepare(
    `INSERT INTO belief_changes(
       id, belief_id, character_id, change_type, old_confidence, new_confidence,
       old_status, new_status, reason, evidence_refs, source_turn_id, at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectBeliefChanges = db.prepare(
    'SELECT * FROM belief_changes WHERE belief_id = ? AND character_id = ? ORDER BY at ASC, id ASC LIMIT ?',
  )
  const selectEpisodeOwner = db.prepare('SELECT id FROM episodes WHERE id = ? AND character_id = ?')
  // v3.5.2（Phase 3 规范残余）：观察关联实体的归属校验（实体按角色隔离）。
  const selectEntityOwner = db.prepare('SELECT id FROM entities WHERE id = ? AND character_id = ?')
  const updateObservationLinks = db.prepare(
    'UPDATE observations SET entity_id = ?, episode_id = ? WHERE id = ? AND character_id = ?',
  )
  // 按来源轮次反查观察（同一轮可以有多条，取最新一条）。
  const findObservationBySourceTurn = db.prepare(
    `SELECT * FROM observations
      WHERE character_id = ? AND source_turn_id = ?
      ORDER BY COALESCE(observed_at, created_at) DESC, created_at DESC, id DESC LIMIT 1`,
  )

  function rowToProfile(row) {
    if (!row) return null
    return {
      profileId: row.profile_id ?? null,
      characterId: row.character_id,
      version: Number(row.profile_version) || 0,
      summary: row.cognitive_summary ?? '',
      updatedAt: row.updated_at,
    }
  }

  function rowToObservation(row) {
    if (!row) return null
    return {
      id: row.id,
      characterId: row.character_id,
      entityId: row.entity_id,
      episodeId: row.episode_id,
      type: row.observation_type,
      content: row.content,
      sourceType: row.source_type,
      sourceId: row.source_id,
      sourceTurnId: row.source_turn_id,
      confidence: Number(row.confidence) || 0,
      observedAt: row.observed_at,
      createdAt: row.created_at,
    }
  }

  function rowToBelief(row) {
    if (!row) return null
    return {
      id: row.id,
      characterId: row.character_id,
      subjectType: row.subject_type,
      subjectId: row.subject_id,
      proposition: row.proposition,
      confidence: Number(row.confidence) || 0,
      status: row.status,
      evidenceRefs: parseRefs(row.evidence_refs),
      sourceType: row.source_type ?? 'self_inference',
      sharedKnowledgeId: row.shared_knowledge_id ?? null,
      sourceTurnId: row.source_turn_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function getProfile(characterId) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    return rowToProfile(selectProfile.get(scope))
  }

  /** 更新认知摘要并递增版本；每次更新写一条 profile event（事务）。 */
  function updateProfile({ characterId, summary, reason = 'update', sourceEpisodeId = null, sourceTurnIds = [] } = {}) {
    const scope = String(characterId ?? '').trim()
    const text = oneLine(summary, 1200)
    if (scope.length === 0 || text.length === 0) return null
    const at = now()
    db.exec('BEGIN IMMEDIATE')
    try {
      upsertProfile.run(`profile-${scope}`, scope, text, at)
      const profile = rowToProfile(selectProfile.get(scope))
      insertProfileEvent.run(
        shortId('cpe'),
        scope,
        profile.version,
        text,
        String(reason),
        at,
        typeof sourceEpisodeId === 'string' && sourceEpisodeId.length > 0 ? sourceEpisodeId : null,
        JSON.stringify(
          Array.isArray(sourceTurnIds)
            ? sourceTurnIds.filter((id) => typeof id === 'string' && id.length > 0).slice(0, 500)
            : [],
        ),
      )
      db.exec('COMMIT')
      log?.('cognitive-profile-updated', { characterId: scope, version: profile.version })
      return profile
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      log?.('cognitive-profile-failed', { message: error?.message ?? String(error) })
      return null
    }
  }

  function profileHistory(characterId, { limit = 20 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return []
    return selectProfileEvents.all(scope, Math.max(1, Number(limit) || 20)).map((row) => ({
      id: row.id,
      characterId: row.character_id,
      version: Number(row.profile_version) || 0,
      summary: row.cognitive_summary,
      reason: row.reason,
      at: row.at,
      sourceEpisodeId: typeof row.source_episode_id === 'string' ? row.source_episode_id : null,
      sourceTurnIds: (() => {
        try {
          const parsed = JSON.parse(row.source_turn_ids ?? '[]')
          return Array.isArray(parsed) ? parsed : []
        } catch {
          return []
        }
      })(),
    }))
  }

  /**
   * 新建观察；同一 (character, source_turn_id, type, content) 幂等。
   * source_type 必须区分用户陈述与模型推断，不允许把推断伪装成用户确认。
   */
  function createObservation({
    characterId,
    content,
    type = 'observation',
    sourceType = 'user_said',
    sourceId,
    entityId,
    episodeId,
    confidence = 0.5,
    observedAt,
    sourceTurnId,
  } = {}) {
    const scope = String(characterId ?? '').trim()
    const text = oneLine(content, 400)
    if (scope.length === 0 || text.length === 0) return null
    const observationType = OBSERVATION_TYPES.includes(type) ? type : 'observation'
    // v3.3.4（复核 C5）：不允许把共享内容静默改写成用户陈述；未知来源直接拒绝。
    if (
      typeof sourceType === 'string' &&
      sourceType.length > 0 &&
      !OBSERVATION_SOURCES.includes(sourceType)
    ) {
      return null
    }
    const source = OBSERVATION_SOURCES.includes(sourceType) ? sourceType : 'user_said'
    const turnId = typeof sourceTurnId === 'string' && sourceTurnId.trim().length > 0 ? sourceTurnId.trim() : null
    if (turnId !== null) {
      const existing = rowToObservation(findObservationByTurn.get(scope, turnId, observationType, text))
      if (existing) return existing
    }
    // v3.8.1（R-C1）：store 层也做归属校验——直接使用 store 的调用方不能把观察挂到
    // 别人的实体 / Episode 上（与 linkObservation 的规则一致）。
    // v3.8.2（S2）：校验失败只丢弃该关联，不丢整条观察。观察本身属于当前角色、
    // 内容是调用方的原始材料；因一个不合法关联 id 把整条观察吞掉会静默丢数据。
    const entityKey = typeof entityId === 'string' && entityId.trim().length > 0 ? entityId.trim() : null
    const episodeKey = typeof episodeId === 'string' && episodeId.trim().length > 0 ? episodeId.trim() : null
    const linkedEntityId =
      entityKey !== null && selectEntityOwner.get(entityKey, scope) !== undefined ? entityKey : null
    const linkedEpisodeId =
      episodeKey !== null && selectEpisodeOwner.get(episodeKey, scope) !== undefined ? episodeKey : null
    if (entityKey !== null && linkedEntityId === null) {
      log?.('observation-link-rejected', { characterId: scope, entityId: entityKey, reason: 'foreign-entity' })
    }
    if (episodeKey !== null && linkedEpisodeId === null) {
      log?.('observation-link-rejected', { characterId: scope, episodeId: episodeKey, reason: 'foreign-episode' })
    }
    const at = now()
    const id = shortId('obs')
    insertObservation.run(
      id,
      scope,
      linkedEntityId,
      linkedEpisodeId,
      observationType,
      text,
      source,
      typeof sourceId === 'string' && sourceId.length > 0 ? sourceId : null,
      turnId,
      clamp01(confidence, 0.5),
      typeof observedAt === 'string' && observedAt.length > 0 ? observedAt : at,
      at,
    )
    log?.('observation-created', { id, characterId: scope, type: observationType, sourceType: source })
    return rowToObservation(selectObservation.get(id, scope))
  }

  function listObservations(characterId, { entityId, episodeId, type, limit = 50 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return []
    const where = ['character_id = ?']
    const params = [scope]
    if (typeof entityId === 'string' && entityId.length > 0) {
      where.push('entity_id = ?')
      params.push(entityId)
    }
    if (typeof episodeId === 'string' && episodeId.length > 0) {
      where.push('episode_id = ?')
      params.push(episodeId)
    }
    if (typeof type === 'string' && OBSERVATION_TYPES.includes(type)) {
      where.push('observation_type = ?')
      params.push(type)
    }
    return db
      .prepare(
        `SELECT * FROM observations WHERE ${where.join(' AND ')}
          ORDER BY COALESCE(observed_at, created_at) DESC, created_at DESC LIMIT ?`,
      )
      .all(...params, Math.max(1, Number(limit) || 50))
      .map(rowToObservation)
      .filter(Boolean)
  }

  /**
   * v3.5.2（Phase 3 规范残余）：按来源轮次反查角色自己的一条观察。
   *
   * 只查当前角色的观察（跨角色一律 null）；同一轮有多条时取最新一条。
   *
   * @param {string} characterId 角色 id。
   * @param {string} sourceTurnId 来源轮次 id。
   * @returns {object|null} 观察对象；参数缺失/角色不符/不存在时 null。
   */
  function findObservationBySource(characterId, sourceTurnId) {
    const scope = String(characterId ?? '').trim()
    const turn = String(sourceTurnId ?? '').trim()
    if (scope.length === 0 || turn.length === 0) return null
    return rowToObservation(findObservationBySourceTurn.get(scope, turn))
  }

  /**
   * v3.5.2：把观察关联到实体 / Episode（可只给其中一个）。
   *
   * 归属校验：观察、实体、Episode 必须都属于 `characterId` 这个角色；
   * 任何一项不属于当前角色都返回 null，绝不跨角色挂接。
   *
   * @param {string} observationId 观察 id。
   * @param {{entityId?: string, episodeId?: string, characterId?: string}} [links]
   * @returns {object|null} 更新后的观察；失败时 null。
   */
  function linkObservation(observationId, { entityId, episodeId, characterId } = {}) {
    const scope = String(characterId ?? '').trim()
    const id = String(observationId ?? '').trim()
    if (scope.length === 0 || id.length === 0) return null
    const observation = rowToObservation(selectObservation.get(id, scope))
    if (!observation) return null
    const entityKey = typeof entityId === 'string' && entityId.trim().length > 0 ? entityId.trim() : null
    const episodeKey = typeof episodeId === 'string' && episodeId.trim().length > 0 ? episodeId.trim() : null
    // 什么都没给：不修改，直接返回现状（不是错误）。
    if (entityKey === null && episodeKey === null) return observation
    if (entityKey !== null && selectEntityOwner.get(entityKey, scope) === undefined) return null
    if (episodeKey !== null && selectEpisodeOwner.get(episodeKey, scope) === undefined) return null
    updateObservationLinks.run(
      entityKey ?? observation.entityId,
      episodeKey ?? observation.episodeId,
      id,
      scope,
    )
    log?.('observation-linked', { id, characterId: scope, entityId: entityKey, episodeId: episodeKey })
    return rowToObservation(selectObservation.get(id, scope))
  }

  /** 兼容旧入口：只挂 Episode（内部走 linkObservation，归属校验一致）。 */
  function linkObservationToEpisode(observationId, episodeId, { characterId } = {}) {
    const episodeKey = String(episodeId ?? '').trim()
    if (episodeKey.length === 0) return null
    return linkObservation(observationId, { episodeId: episodeKey, characterId })
  }

  /**
   * 新建观点；同一角色对同一对象、同一 proposition 不重复（幂等）。
   * 观点默认来源为模型推断；evidence_refs 保留支撑证据。
   */
  function createBelief({
    characterId,
    subjectType = 'user',
    subjectId = '',
    proposition,
    confidence = 0.5,
    evidenceRefs = [],
    sourceType = 'self_inference',
    sharedKnowledgeId,
    sourceTurnId,
  } = {}) {
    const scope = String(characterId ?? '').trim()
    const text = oneLine(proposition, 400)
    if (scope.length === 0 || text.length === 0) return null
    const subject = String(subjectType ?? 'user').trim() || 'user'
    const subjectKey = String(subjectId ?? '').trim()
    const existing = rowToBelief(findBelief.get(scope, subject, subjectKey, text))
    if (existing) return existing
    const at = now()
    const id = shortId('belief')
    const refs = parseRefs(evidenceRefs)
    insertBelief.run(
      id,
      scope,
      subject,
      subjectKey,
      text,
      clamp01(confidence, 0.5),
      'active',
      JSON.stringify(refs),
      BELIEF_SOURCES.includes(sourceType) ? sourceType : 'self_inference',
      typeof sharedKnowledgeId === 'string' && sharedKnowledgeId.length > 0 ? sharedKnowledgeId : null,
      typeof sourceTurnId === 'string' && sourceTurnId.length > 0 ? sourceTurnId : null,
      at,
      at,
    )
    insertBeliefChange.run(
      shortId('bchg'),
      id,
      scope,
      'created',
      null,
      clamp01(confidence, 0.5),
      null,
      'active',
      'created',
      JSON.stringify(refs),
      typeof sourceTurnId === 'string' && sourceTurnId.length > 0 ? sourceTurnId : null,
      at,
    )
    log?.('belief-created', { id, characterId: scope, subjectType: subject, subjectId: subjectKey })
    return rowToBelief(selectBelief.get(id, scope))
  }

  function listBeliefs(characterId, { subjectType, subjectId, status, limit = 50 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return []
    const where = ['character_id = ?']
    const params = [scope]
    if (typeof subjectType === 'string' && subjectType.length > 0) {
      where.push('subject_type = ?')
      params.push(subjectType)
    }
    if (typeof subjectId === 'string' && subjectId.length > 0) {
      where.push('subject_id = ?')
      params.push(subjectId)
    }
    if (typeof status === 'string' && BELIEF_STATUSES.includes(status)) {
      where.push('status = ?')
      params.push(status)
    }
    return db
      .prepare(
        `SELECT * FROM beliefs WHERE ${where.join(' AND ')}
          ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
      )
      .all(...params, Math.max(1, Number(limit) || 50))
      .map(rowToBelief)
      .filter(Boolean)
  }

  function beliefHistory(beliefId, { characterId, limit = 50 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0 || !selectBelief.get(String(beliefId), scope)) return []
    return selectBeliefChanges.all(String(beliefId), scope, Math.max(1, Number(limit) || 50)).map((row) => ({
      id: row.id,
      beliefId: row.belief_id,
      changeType: row.change_type,
      oldConfidence: row.old_confidence,
      newConfidence: row.new_confidence,
      oldStatus: row.old_status,
      newStatus: row.new_status,
      reason: row.reason,
      evidenceRefs: parseRefs(row.evidence_refs),
      sourceTurnId: row.source_turn_id,
      at: row.at,
    }))
  }

  /** 由某条共享知识形成的观点（Phase 3.4；撤销/过期时用于重新评估）。 */
  function beliefsBySharedKnowledge(characterId, sharedKnowledgeId, { limit = 50 } = {}) {
    const scope = String(characterId ?? '').trim()
    const key = String(sharedKnowledgeId ?? '').trim()
    if (scope.length === 0 || key.length === 0) return []
    return db
      .prepare(
        `SELECT * FROM beliefs WHERE character_id = ? AND shared_knowledge_id = ?
          ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(scope, key, Math.max(1, Number(limit) || 50))
      .map(rowToBelief)
      .filter(Boolean)
  }

  function applyBeliefChange(
    belief,
    { confidence, status, evidenceRefs, reason, changeType, sourceTurnId, at },
  ) {
    const scope = belief.characterId
    // v3.3.2（审查 M4）：新证据合并而不是覆盖，保留原证据链。
    const refs = [...new Set([...(belief.evidenceRefs ?? []), ...parseRefs(evidenceRefs)])]
    updateBeliefStmt.run(
      clamp01(confidence, belief.confidence),
      BELIEF_STATUSES.includes(status) ? status : belief.status,
      JSON.stringify(refs),
      at,
      belief.id,
      scope,
    )
    insertBeliefChange.run(
      shortId('bchg'),
      belief.id,
      scope,
      changeType,
      belief.confidence,
      clamp01(confidence, belief.confidence),
      belief.status,
      BELIEF_STATUSES.includes(status) ? status : belief.status,
      String(reason ?? changeType),
      JSON.stringify(refs),
      typeof sourceTurnId === 'string' && sourceTurnId.length > 0 ? sourceTurnId : null,
      at,
    )
    return rowToBelief(selectBelief.get(belief.id, scope))
  }

  /**
   * 更新观点：可调置信度/状态/证据；冲突不静默覆盖旧观点，而是写变化历史。
   * 新证据与旧观点冲突时调用 challengeBelief() 或把 status 设为 challenged。
   */
  function updateBelief(
    beliefId,
    { characterId, confidence, status, evidenceRefs, reason = 'update', sourceTurnId } = {},
  ) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    const belief = rowToBelief(selectBelief.get(String(beliefId), scope))
    if (!belief) return null
    // v3.3.2（审查 L7）：superseded 只能由 supersedeBelief() 进入/离开。
    if (belief.status === 'superseded' || status === 'superseded') return null
    const targetStatus = BELIEF_STATUSES.includes(status) ? status : belief.status
    const targetConfidence = confidence === undefined ? belief.confidence : clamp01(confidence, belief.confidence)
    // v3.3.5（复核 U13）：只改 evidenceRefs 时也必须落库，不能被早退吞掉。
    const mergedRefs = [...new Set([...(belief.evidenceRefs ?? []), ...parseRefs(evidenceRefs)])]
    const refsChanged = mergedRefs.length !== (belief.evidenceRefs ?? []).length
    if (targetStatus === belief.status && targetConfidence === belief.confidence && !refsChanged) return belief
    const at = now()
    const changeType = targetStatus === 'challenged' ? 'challenged' : targetStatus === 'revised' ? 'revised' : 'updated'
    return applyBeliefChange(belief, {
      confidence: targetConfidence,
      status: targetStatus,
      evidenceRefs: mergedRefs,
      reason,
      changeType,
      sourceTurnId,
      at,
    })
  }

  function challengeBelief(beliefId, { characterId, evidenceRefs, reason = 'new-evidence', sourceTurnId } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    const belief = rowToBelief(selectBelief.get(String(beliefId), scope))
    if (!belief) return null
    if (belief.status === 'superseded') return null
    return applyBeliefChange(belief, {
      confidence: Math.max(0.05, belief.confidence - 0.2),
      status: 'challenged',
      evidenceRefs,
      reason,
      changeType: 'challenged',
      sourceTurnId,
      at: now(),
    })
  }

  function supersedeBelief(oldId, newId, { characterId, reason = 'superseded' } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    const oldBelief = rowToBelief(selectBelief.get(String(oldId), scope))
    const newBelief = rowToBelief(selectBelief.get(String(newId), scope))
    if (!oldBelief || !newBelief || oldBelief.id === newBelief.id) return null
    return applyBeliefChange(oldBelief, {
      confidence: oldBelief.confidence,
      status: 'superseded',
      evidenceRefs: oldBelief.evidenceRefs,
      reason,
      changeType: 'superseded',
      sourceTurnId: null,
      at: now(),
    })
  }

  /**
   * 认知上下文（3.1 版本）：按角色/实体/Episode 选择相关观察与观点。
   * 每条信息保留来源标签，供后续 Context Composer 使用；不在此处拼自然语言。
   */
  function buildCognitiveContext({ characterId, entityId, episodeId, limit = 8 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    const profile = getProfile(scope)
    const entityKey = typeof entityId === 'string' && entityId.trim().length > 0 ? entityId.trim() : undefined
    const episodeKey = typeof episodeId === 'string' && episodeId.trim().length > 0 ? episodeId.trim() : undefined
    const observations = listObservations(scope, { entityId: entityKey, episodeId: episodeKey, limit })
    const beliefs = listBeliefs(scope, {
      subjectType: entityKey !== undefined ? 'entity' : 'user',
      subjectId: entityKey ?? '',
      limit,
    })
    return {
      characterId: scope,
      profile,
      observations: observations.map((item) => ({ ...item, sourceTag: 'SELF_OBSERVATION' })),
      beliefs: beliefs.map((item) => ({ ...item, sourceTag: 'SELF_BELIEF' })),
    }
  }

  return {
    getProfile,
    updateProfile,
    profileHistory,
    createObservation,
    listObservations,
    findObservationBySource,
    linkObservation,
    linkObservationToEpisode,
    // v3.5.2：纯函数也挂在 store 上，调用方拿服务时不用单独 import。
    shouldUpdatePersona,
    createBelief,
    listBeliefs,
    updateBelief,
    challengeBelief,
    supersedeBelief,
    beliefHistory,
    beliefsBySharedKnowledge,
    buildCognitiveContext,
  }
}
