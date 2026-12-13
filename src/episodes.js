/**
 * Phase 2.2：结构化 Episode（认知事件 / 经历）。
 *
 * 与 `memory.episodes`（对话摘要）严格区分：
 * - `memory_episodes`：后台消化产生的对话摘要，用于召回；
 * - 本模块的 `episodes`：独立身份的事件/经历，有生命周期、参与者、来源消息与时间范围。
 *
 * 所有查询都必须带 `character_id`；本模块不自己判断权限，角色由调用方（memory 层
 * 经 Boundary Engine）解析后显式传入。
 */
import { shortId } from './store.js'

/** Episode 类型（2.2 先固定白名单；病例语义留 2.4）。 */
export const EPISODE_TYPES = Object.freeze(['case', 'conversation', 'task', 'event', 'other'])

/** Episode 生命周期。 */
export const EPISODE_STATUSES = Object.freeze([
  'captured',
  'candidate',
  'validated',
  'active',
  'completed',
  'archived',
])

/** 允许的状态迁移（同状态视为 no-op）。 */
const TRANSITIONS = Object.freeze({
  captured: ['candidate', 'archived'],
  candidate: ['validated', 'archived'],
  validated: ['active', 'candidate', 'archived'],
  active: ['completed', 'archived'],
  completed: ['archived'],
  archived: [],
})

/** 参与者角色。 */
export const PARTICIPANT_ROLES = Object.freeze(['patient', 'doctor', 'owner', 'observer', 'other'])

const clamp01 = (value, fallback = 0.5) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(1, Math.max(0, number))
}

const normalizeType = (value) => (EPISODE_TYPES.includes(value) ? value : 'event')
const normalizeStatus = (value) => (EPISODE_STATUSES.includes(value) ? value : 'captured')
const normalizeRole = (value) => (PARTICIPANT_ROLES.includes(value) ? value : 'other')
const oneLine = (value, max) => {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export function createEpisodeStore({ db, log, now = () => new Date().toISOString() }) {
  const selectOne = db.prepare('SELECT * FROM episodes WHERE id = ? AND character_id = ?')
  const selectBySource = db.prepare(
    'SELECT * FROM episodes WHERE character_id = ? AND source_turn_id = ? LIMIT 1',
  )
  const insertEpisode = db.prepare(
    `INSERT OR IGNORE INTO episodes(
       id, character_id, episode_type, title, summary, started_at, ended_at, status,
       source_session_id, source_turn_id, confidence, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateStatusStmt = db.prepare('UPDATE episodes SET status = ?, updated_at = ? WHERE id = ? AND character_id = ?')
  const insertEvent = db.prepare(
    `INSERT INTO episode_events(id, episode_id, character_id, from_status, to_status, reason, source_turn_id, at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectEvents = db.prepare(
    'SELECT * FROM episode_events WHERE episode_id = ? AND character_id = ? ORDER BY at ASC, rowid ASC',
  )
  const insertParticipant = db.prepare(
    `INSERT OR IGNORE INTO episode_entities(
       episode_id, entity_id, character_id, participant_role, confidence, source, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectParticipants = db.prepare(
    'SELECT * FROM episode_entities WHERE episode_id = ? AND character_id = ? ORDER BY participant_role, created_at',
  )
  const selectEntity = db.prepare('SELECT id FROM entities WHERE id = ? AND character_id = ?')
  const episodesForEntityStmt = db.prepare(
    `SELECT e.* FROM episode_entities ee JOIN episodes e ON e.id = ee.episode_id
      WHERE ee.entity_id = ? AND ee.character_id = ? AND e.character_id = ?
      ORDER BY COALESCE(e.started_at, e.created_at) DESC, e.created_at DESC
      LIMIT ?`,
  )

  function rowToEpisode(row) {
    if (!row) return null
    return {
      id: row.id,
      characterId: row.character_id,
      type: row.episode_type,
      title: row.title,
      summary: row.summary,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      status: row.status,
      sourceSessionId: row.source_session_id,
      sourceTurnId: row.source_turn_id,
      confidence: Number(row.confidence) || 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function rowToParticipant(row) {
    return {
      episodeId: row.episode_id,
      entityId: row.entity_id,
      characterId: row.character_id,
      role: row.participant_role,
      confidence: Number(row.confidence) || 0,
      source: row.source,
      createdAt: row.created_at,
    }
  }

  function get(id, { characterId } = {}) {
    if (typeof id !== 'string' || id.length === 0) return null
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    return rowToEpisode(selectOne.get(id, scope))
  }

  function list({ characterId, status, type, limit = 20 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return []
    const where = ['character_id = ?']
    const params = [scope]
    if (typeof status === 'string' && EPISODE_STATUSES.includes(status)) {
      where.push('status = ?')
      params.push(status)
    }
    if (typeof type === 'string' && EPISODE_TYPES.includes(type)) {
      where.push('episode_type = ?')
      params.push(type)
    }
    return db
      .prepare(
        `SELECT * FROM episodes WHERE ${where.join(' AND ')}
          ORDER BY COALESCE(started_at, created_at) DESC, created_at DESC LIMIT ?`,
      )
      .all(...params, Math.max(1, Number(limit) || 20))
      .map(rowToEpisode)
      .filter(Boolean)
  }

  /**
   * 创建 Episode（可带参与者）。
   *
   * 幂等：同一 `(character_id, source_turn_id)` 只创建一个；重复调用返回既有记录。
   * 写入 Episode、初始生命周期事件、参与者关联在同一个事务内。
   */
  function create({
    characterId,
    type = 'event',
    title,
    summary = '',
    startedAt,
    endedAt,
    status = 'captured',
    sourceSessionId,
    sourceTurnId,
    confidence = 0.5,
    participants = [],
  } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    const turnId =
      typeof sourceTurnId === 'string' && sourceTurnId.trim().length > 0 ? sourceTurnId.trim() : null
    if (turnId !== null) {
      const existing = rowToEpisode(selectBySource.get(scope, turnId))
      if (existing) return existing
    }
    const at = now()
    const cleanTitle = oneLine(title ?? summary, 80)
    if (cleanTitle.length === 0) return null
    const cleanSummary = oneLine(summary, 400)
    const id = shortId('ep')
    const initialStatus = normalizeStatus(status)
    let created = 0

    // v3.3.2（审查 Phase 2 M4）：在调用方事务内时不再开新事务；
    // 否则 SQLite 会抛 "cannot start a transaction within a transaction"。
    let ownsTx = false
    try {
      db.exec('BEGIN IMMEDIATE')
      ownsTx = true
    } catch (error) {
      if (!/within a transaction/i.test(String(error?.message ?? ''))) {
        log?.('episode-create-failed', { message: error?.message ?? String(error) })
        return null
      }
    }
    try {
      const insert = insertEpisode.run(
        id,
        scope,
        normalizeType(type),
        cleanTitle,
        cleanSummary,
        typeof startedAt === 'string' && startedAt.length > 0 ? startedAt : at,
        typeof endedAt === 'string' && endedAt.length > 0 ? endedAt : null,
        initialStatus,
        typeof sourceSessionId === 'string' && sourceSessionId.length > 0 ? sourceSessionId : null,
        turnId,
        clamp01(confidence, 0.5),
        at,
        at,
      )
      created = Number(insert.changes) || 0
      if (created === 0) {
        // 并发下可能已被另一个调用插入：返回既有记录。
        if (ownsTx) db.exec('COMMIT')
        return rowToEpisode(selectBySource.get(scope, turnId)) ?? null
      }
      insertEvent.run(shortId('epev'), id, scope, null, initialStatus, 'created', turnId, at)
      for (const participant of Array.isArray(participants) ? participants : []) {
        if (participant === null || typeof participant !== 'object') continue
        const entityId = String(participant.entityId ?? '').trim()
        if (entityId.length === 0) continue
        if (selectEntity.get(entityId, scope) === undefined) continue
        insertParticipant.run(
          id,
          entityId,
          scope,
          normalizeRole(participant.role),
          clamp01(participant.confidence, 0.5),
          String(participant.source ?? 'rule'),
          at,
        )
      }
      if (ownsTx) db.exec('COMMIT')
    } catch (error) {
      if (ownsTx) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* 回滚失败保留原错误 */
        }
      }
      log?.('episode-create-failed', { message: error?.message ?? String(error) })
      // v3.3.4（复核 N4）：在调用方事务内失败时向上抛，让外层统一回滚，
      // 避免“主表已写、事件/参与者缺失”的半成品。
      if (!ownsTx) throw error
      return null
    }
    log?.('episode-created', { id, characterId: scope, type, status: initialStatus, sourceTurnId: turnId })
    return get(id, { characterId: scope })
  }

  /** 关联参与者（幂等；Episode 与实体都必须属于同一角色）。 */
  function linkEntity(
    episodeId,
    entityId,
    { role = 'other', confidence = 0.5, source = 'rule', characterId } = {},
  ) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    if (!get(episodeId, { characterId: scope })) return null
    const key = String(entityId ?? '').trim()
    if (key.length === 0 || selectEntity.get(key, scope) === undefined) return null
    const result = insertParticipant.run(
      String(episodeId),
      key,
      scope,
      normalizeRole(role),
      clamp01(confidence, 0.5),
      String(source ?? 'rule'),
      now(),
    )
    return Number(result.changes) > 0
  }

  function participants(episodeId, { characterId } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0 || !get(episodeId, { characterId: scope })) return []
    return selectParticipants.all(String(episodeId), scope).map(rowToParticipant)
  }

  function forEntity(entityId, { characterId, limit = 20 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return []
    return episodesForEntityStmt
      .all(String(entityId), scope, scope, Math.max(1, Number(limit) || 20))
      .map(rowToEpisode)
      .filter(Boolean)
  }

  function events(episodeId, { characterId } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0 || !get(episodeId, { characterId: scope })) return []
    return selectEvents.all(String(episodeId), scope).map((row) => ({
      id: row.id,
      episodeId: row.episode_id,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      reason: row.reason,
      sourceTurnId: row.source_turn_id,
      at: row.at,
    }))
  }

  /**
   * 生命周期变更：只允许 `TRANSITIONS` 中的迁移；同状态返回 no-op；
   * 每次真实变更写 `episode_events`（带来源消息与时间）。
   */
  function setStatus(episodeId, nextStatus, { characterId, reason, sourceTurnId } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return { ok: false, reason: 'missing-character' }
    const episode = get(episodeId, { characterId: scope })
    if (!episode) return { ok: false, reason: 'not-found' }
    const target = String(nextStatus ?? '').trim()
    if (!EPISODE_STATUSES.includes(target)) return { ok: false, reason: 'invalid-status' }
    if (episode.status === target) return { ok: true, episode, changed: false }
    const allowed = TRANSITIONS[episode.status] ?? []
    if (!allowed.includes(target)) {
      return { ok: false, reason: 'invalid-transition', from: episode.status, to: target }
    }
    const at = now()
    let ownsTx = false
    try {
      db.exec('BEGIN IMMEDIATE')
      ownsTx = true
    } catch (error) {
      if (!/within a transaction/i.test(String(error?.message ?? ''))) {
        log?.('episode-status-failed', { message: error?.message ?? String(error) })
        return { ok: false, reason: 'write-failed' }
      }
    }
    try {
      updateStatusStmt.run(target, at, String(episodeId), scope)
      insertEvent.run(
        shortId('epev'),
        String(episodeId),
        scope,
        episode.status,
        target,
        String(reason ?? 'manual'),
        typeof sourceTurnId === 'string' && sourceTurnId.length > 0 ? sourceTurnId : null,
        at,
      )
      if (ownsTx) db.exec('COMMIT')
    } catch (error) {
      if (ownsTx) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* ignore */
        }
      }
      log?.('episode-status-failed', { message: error?.message ?? String(error) })
      return { ok: false, reason: 'write-failed' }
    }
    log?.('episode-status', { id: episodeId, from: episode.status, to: target, characterId: scope })
    return { ok: true, episode: get(episodeId, { characterId: scope }), changed: true }
  }

  return {
    get,
    list,
    create,
    linkEntity,
    participants,
    forEntity,
    events,
    setStatus,
  }
}
