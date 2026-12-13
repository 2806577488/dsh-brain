/**
 * Phase 4.1：通用事项连续性（Continuity Record）。
 *
 * 边界（`docs/PHASE4-continuity.md` / `docs/ARCHITECTURE-unified.md` §6）：
 * - 只新增「需要长期追踪的事项」容器，**不复制** Phase 2 的 Entity / Episode、
 *   Phase 3 的 Observation / Belief：关联表只存 id，正文仍在原表；
 * - 所有表都带 `character_id`，查询必须带角色边界。本模块不自己判断权限，
 *   角色由调用方（memory 层经 Boundary Engine）解析后显式传入；
 * - `record_id` 稳定、跨会话不重建；`summary` 是派生字段，重建摘要不得覆盖原始记录，
 *   因此所有写入都是「幂等 + 不覆盖」：同一来源轮次重复写入直接返回既有记录；
 * - timeline 只是事项发展的索引视图（事件类型 + 资源 id + 来源轮次），不是第二套事实库。
 */
import { shortId } from './store.js'

/** 领域键白名单；未知领域受控降级为 `general_event`（不阻塞核心记忆）。 */
export const DOMAIN_KEYS = Object.freeze([
  'software_project',
  'general_task',
  'technical_issue',
  'personal_goal',
  'general_event',
  'medical',
])

/** Record 生命周期：candidate → active → paused → completed → archived。 */
export const CONTINUITY_STATUSES = Object.freeze([
  'candidate',
  'active',
  'paused',
  'completed',
  'archived',
])

/**
 * 允许的状态迁移（同状态视为 no-op）。
 *
 * `completed` / `archived` 可以重新开启（re-open）回到 `active`，历史保留在 timeline，
 * 不因重开而删除任何事件。
 */
const STATUS_TRANSITIONS = Object.freeze({
  candidate: ['active', 'archived'],
  active: ['paused', 'completed', 'archived'],
  paused: ['active', 'completed', 'archived'],
  completed: ['archived', 'active'],
  archived: ['active'],
})

/** 建表 DDL（幂等；在 store 创建时执行，避免与 db.js 的核心 schema 版本耦合）。 */
const CONTINUITY_SCHEMA_SQL = [
  // 持续事项容器。`record_id` 在角色内稳定，跨会话不重建；`summary` 为派生字段。
  `CREATE TABLE IF NOT EXISTS continuity_records (
     record_id TEXT NOT NULL,
     character_id TEXT NOT NULL,
     domain_key TEXT NOT NULL DEFAULT 'general_event',
     record_type TEXT NOT NULL DEFAULT 'topic',
     title TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     summary TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'candidate',
     priority INTEGER NOT NULL DEFAULT 0,
     started_at TEXT,
     due_at TEXT,
     completed_at TEXT,
     version INTEGER NOT NULL DEFAULT 1,
     source_session_id TEXT,
     source_turn_id TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE(character_id, record_id)
   )`,
  // 事项 ↔ Entity：只存 id，不复制实体正文（别名/属性/认知仍在 Phase 2 表里）。
  `CREATE TABLE IF NOT EXISTS continuity_record_entities (
     character_id TEXT NOT NULL,
     record_id TEXT NOT NULL,
     entity_id TEXT NOT NULL,
     relation_role TEXT NOT NULL DEFAULT 'subject',
     confidence REAL NOT NULL DEFAULT 0.5,
     source TEXT NOT NULL DEFAULT 'rule',
     created_at TEXT NOT NULL,
     PRIMARY KEY(character_id, record_id, entity_id)
   )`,
  // 事项 ↔ Episode：只存 id，不复制经历正文。
  `CREATE TABLE IF NOT EXISTS continuity_record_episodes (
     character_id TEXT NOT NULL,
     record_id TEXT NOT NULL,
     episode_id TEXT NOT NULL,
     link_type TEXT NOT NULL DEFAULT 'evidence',
     created_at TEXT NOT NULL,
     PRIMARY KEY(character_id, record_id, episode_id)
   )`,
  // 事项间关系（依赖 / 后续 / 相关…）；同角色内去重，不跨角色可见。
  `CREATE TABLE IF NOT EXISTS continuity_relations (
     relation_id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     from_record_id TEXT NOT NULL,
     to_record_id TEXT NOT NULL,
     relation_type TEXT NOT NULL DEFAULT 'related',
     confidence REAL NOT NULL DEFAULT 0.5,
     note TEXT,
     created_at TEXT NOT NULL,
     UNIQUE(character_id, from_record_id, to_record_id, relation_type)
   )`,
  // 事项发展索引：只引用资源 id 与来源轮次，不复制正文。
  `CREATE TABLE IF NOT EXISTS continuity_timeline (
     event_id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     record_id TEXT NOT NULL,
     event_type TEXT NOT NULL,
     summary TEXT NOT NULL DEFAULT '',
     ref_type TEXT,
     ref_id TEXT,
     actor TEXT,
     source_turn_id TEXT,
     at TEXT NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_continuity_records_status ON continuity_records(character_id, status, updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_continuity_records_domain ON continuity_records(character_id, domain_key, updated_at DESC)',
  // v3.5.1（P4-03）：一条消息可涉及多个事项，幂等键必须是
  // (character_id, source_turn_id, title)；旧索引先删除。
  'DROP INDEX IF EXISTS idx_continuity_records_source',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_continuity_records_source_title ON continuity_records(character_id, source_turn_id, title) WHERE source_turn_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS idx_continuity_record_entities_entity ON continuity_record_entities(character_id, entity_id)',
  'CREATE INDEX IF NOT EXISTS idx_continuity_record_episodes_episode ON continuity_record_episodes(character_id, episode_id)',
  'CREATE INDEX IF NOT EXISTS idx_continuity_relations_from ON continuity_relations(character_id, from_record_id)',
  'CREATE INDEX IF NOT EXISTS idx_continuity_relations_to ON continuity_relations(character_id, to_record_id)',
  'CREATE INDEX IF NOT EXISTS idx_continuity_timeline_record ON continuity_timeline(character_id, record_id, at)',
  // 同一来源轮次不重复记录同一类事件（link/status 各一次），避免重放同一轮时刷出重复时间线。
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_continuity_timeline_turn ON continuity_timeline(character_id, record_id, event_type, source_turn_id) WHERE source_turn_id IS NOT NULL',
]

const clamp01 = (value, fallback = 0.5) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(1, Math.max(0, number))
}

/** 单行化 + 截断（与 episodes.js 的清洗规则一致，便于跨模块比较）。 */
const oneLine = (value, max) => {
  const text = String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

const cleanId = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : '')

const normalizeDomain = (value) => (DOMAIN_KEYS.includes(value) ? value : 'general_event')
const normalizeStatus = (value) => (CONTINUITY_STATUSES.includes(value) ? value : 'candidate')

/**
 * 事项连续性存取（只碰数据库）。
 *
 * @param {{db: import('node:sqlite').DatabaseSync, log?: Function, now?: () => string}} input
 */
export function createContinuityStore({ db, log, now = () => new Date().toISOString() }) {
  for (const sql of CONTINUITY_SCHEMA_SQL) db.exec(sql)

  const selectRecord = db.prepare('SELECT * FROM continuity_records WHERE record_id = ? AND character_id = ?')
  const selectRecordBySource = db.prepare(
    'SELECT * FROM continuity_records WHERE character_id = ? AND source_turn_id = ? AND title = ? LIMIT 1',
  )
  const insertRecord = db.prepare(
    `INSERT OR IGNORE INTO continuity_records(
       record_id, character_id, domain_key, record_type, title, description, summary, status, priority,
       started_at, due_at, completed_at, version, source_session_id, source_turn_id, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?, ?)`,
  )
  const updateStatusStmt = db.prepare(
    `UPDATE continuity_records
        SET status = ?, completed_at = ?, version = version + 1, updated_at = ?
      WHERE record_id = ? AND character_id = ?`,
  )
  const touchRecord = db.prepare(
    'UPDATE continuity_records SET updated_at = ? WHERE record_id = ? AND character_id = ?',
  )

  const insertRecordEntity = db.prepare(
    `INSERT OR IGNORE INTO continuity_record_entities(
       character_id, record_id, entity_id, relation_role, confidence, source, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectRecordEntities = db.prepare(
    `SELECT * FROM continuity_record_entities
      WHERE character_id = ? AND record_id = ?
      ORDER BY created_at ASC, rowid ASC`,
  )
  const selectEntityOwner = db.prepare('SELECT id FROM entities WHERE id = ? AND character_id = ?')

  const insertRecordEpisode = db.prepare(
    `INSERT OR IGNORE INTO continuity_record_episodes(character_id, record_id, episode_id, link_type, created_at)
     VALUES(?, ?, ?, ?, ?)`,
  )
  const selectRecordEpisodes = db.prepare(
    `SELECT * FROM continuity_record_episodes
      WHERE character_id = ? AND record_id = ?
      ORDER BY created_at ASC, rowid ASC`,
  )
  const selectEpisodeOwner = db.prepare('SELECT id FROM episodes WHERE id = ? AND character_id = ?')

  const insertRelation = db.prepare(
    `INSERT OR IGNORE INTO continuity_relations(
       relation_id, character_id, from_record_id, to_record_id, relation_type, confidence, note, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectRelation = db.prepare('SELECT * FROM continuity_relations WHERE relation_id = ? AND character_id = ?')
  const findRelation = db.prepare(
    `SELECT * FROM continuity_relations
      WHERE character_id = ? AND from_record_id = ? AND to_record_id = ? AND relation_type = ?
      LIMIT 1`,
  )
  const selectRelations = db.prepare(
    `SELECT * FROM continuity_relations
      WHERE character_id = ? AND (from_record_id = ? OR to_record_id = ?)
      ORDER BY created_at ASC, rowid ASC`,
  )

  const insertTimeline = db.prepare(
    `INSERT OR IGNORE INTO continuity_timeline(
       event_id, character_id, record_id, event_type, summary, ref_type, ref_id, actor, source_turn_id, at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectTimelineById = db.prepare(
    'SELECT * FROM continuity_timeline WHERE event_id = ? AND character_id = ?',
  )
  const findTimelineByTurn = db.prepare(
    `SELECT * FROM continuity_timeline
      WHERE character_id = ? AND record_id = ? AND event_type = ? AND source_turn_id = ?
      LIMIT 1`,
  )
  const selectTimeline = db.prepare(
    `SELECT * FROM continuity_timeline
      WHERE character_id = ? AND record_id = ?
      ORDER BY at ASC, rowid ASC LIMIT ?`,
  )

  /**
   * 事务包装：调用方已在事务里时不另开事务（SQLite 会抛「cannot start a transaction within a transaction」）；
   * 此时失败向上抛，让外层统一回滚，避免「主表已写、关联/时间线缺失」的半成品。
   */
  function withTx(fn) {
    let ownsTx = false
    try {
      db.exec('BEGIN IMMEDIATE')
      ownsTx = true
    } catch (error) {
      if (!/within a transaction/i.test(String(error?.message ?? ''))) return { ok: false, error }
    }
    try {
      const result = fn()
      if (ownsTx) db.exec('COMMIT')
      return { ok: true, result }
    } catch (error) {
      if (!ownsTx) throw error
      try {
        db.exec('ROLLBACK')
      } catch {
        /* 回滚失败保留原错误 */
      }
      log?.('continuity-write-failed', { message: error?.message ?? String(error) })
      return { ok: false, error }
    }
  }

  function rowToRecord(row) {
    if (!row) return null
    return {
      recordId: row.record_id,
      characterId: row.character_id,
      domainKey: row.domain_key,
      recordType: row.record_type,
      title: row.title,
      description: row.description,
      summary: row.summary,
      status: row.status,
      priority: Number(row.priority) || 0,
      startedAt: row.started_at,
      dueAt: row.due_at,
      completedAt: row.completed_at,
      version: Number(row.version) || 1,
      sourceSessionId: row.source_session_id,
      sourceTurnId: row.source_turn_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function rowToEntityLink(row) {
    return {
      characterId: row.character_id,
      recordId: row.record_id,
      entityId: row.entity_id,
      role: row.relation_role,
      confidence: Number(row.confidence) || 0,
      source: row.source,
      createdAt: row.created_at,
    }
  }

  function rowToEpisodeLink(row) {
    return {
      characterId: row.character_id,
      recordId: row.record_id,
      episodeId: row.episode_id,
      linkType: row.link_type,
      createdAt: row.created_at,
    }
  }

  function rowToRelation(row) {
    if (!row) return null
    return {
      relationId: row.relation_id,
      characterId: row.character_id,
      fromRecordId: row.from_record_id,
      toRecordId: row.to_record_id,
      relationType: row.relation_type,
      confidence: Number(row.confidence) || 0,
      note: row.note,
      createdAt: row.created_at,
    }
  }

  function rowToTimeline(row) {
    if (!row) return null
    return {
      eventId: row.event_id,
      characterId: row.character_id,
      recordId: row.record_id,
      eventType: row.event_type,
      summary: row.summary,
      refType: row.ref_type,
      refId: row.ref_id,
      actor: row.actor,
      sourceTurnId: row.source_turn_id,
      at: row.at,
    }
  }

  /** 实体是否属于该角色（跨角色不得关联；缺表时受控降级为 false）。 */
  function entityOwnedBy(entityId, characterId) {
    try {
      return selectEntityOwner.get(entityId, characterId) !== undefined
    } catch (error) {
      log?.('continuity-entity-lookup-failed', { message: error?.message ?? String(error) })
      return false
    }
  }

  /** Episode 是否属于该角色（缺表时受控降级为 false）。 */
  function episodeOwnedBy(episodeId, characterId) {
    try {
      return selectEpisodeOwner.get(episodeId, characterId) !== undefined
    } catch (error) {
      log?.('continuity-episode-lookup-failed', { message: error?.message ?? String(error) })
      return false
    }
  }

  /**
   * 追加一条时间线事件（幂等：同角色 + 同记录 + 同事件类型 + 同来源轮次只记一次）。
   * 只存资源 id 与来源，不复制正文。
   */
  function appendTimeline({
    characterId,
    recordId,
    eventType,
    summary = '',
    refType,
    refId,
    actor,
    sourceTurnId,
    at,
  }) {
    const scope = cleanId(characterId)
    const record = cleanId(recordId)
    const type = oneLine(eventType, 40) || 'note'
    const turnId = cleanId(sourceTurnId) || null
    const when = typeof at === 'string' && at.length > 0 ? at : now()
    const eventId = shortId('crte')
    const result = insertTimeline.run(
      eventId,
      scope,
      record,
      type,
      oneLine(summary, 500),
      cleanId(refType) || null,
      cleanId(refId) || null,
      cleanId(actor) || null,
      turnId,
      when,
    )
    if (Number(result.changes) === 0 && turnId !== null) {
      // 同一来源轮次重放：返回既有事件，不制造重复时间线。
      return rowToTimeline(findTimelineByTurn.get(scope, record, type, turnId))
    }
    return rowToTimeline(selectTimelineById.get(eventId, scope))
  }

  function getRecord(recordId, { characterId } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return null
    return rowToRecord(selectRecord.get(id, scope))
  }

  function listRecords({ characterId, status, domainKey, recordType, limit = 20 } = {}) {
    const scope = cleanId(characterId)
    if (scope.length === 0) return []
    const where = ['character_id = ?']
    const params = [scope]
    if (typeof status === 'string' && CONTINUITY_STATUSES.includes(status)) {
      where.push('status = ?')
      params.push(status)
    }
    if (typeof domainKey === 'string' && DOMAIN_KEYS.includes(domainKey)) {
      where.push('domain_key = ?')
      params.push(domainKey)
    }
    if (typeof recordType === 'string' && recordType.trim().length > 0) {
      where.push('record_type = ?')
      params.push(recordType.trim())
    }
    const capped = Math.min(200, Math.max(1, Number(limit) || 20))
    return db
      .prepare(
        `SELECT * FROM continuity_records WHERE ${where.join(' AND ')}
          ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
      )
      .all(...params, capped)
      .map(rowToRecord)
      .filter(Boolean)
  }

  /**
   * 创建事项。
   *
   * 幂等（按 `(character_id, source_turn_id)`）：同一来源轮次重复写入返回既有记录，
   * **不覆盖**已有 title / description / summary —— 摘要与标题是派生数据，
   * 重建摘要不得改写原始记录。
   */
  function createRecord({
    characterId,
    recordId,
    domainKey = 'general_event',
    recordType = 'topic',
    title,
    description = '',
    summary = '',
    status = 'candidate',
    priority = 0,
    startedAt,
    dueAt,
    sourceSessionId,
    sourceTurnId,
  } = {}) {
    const scope = cleanId(characterId)
    if (scope.length === 0) return null
    const turnId = cleanId(sourceTurnId) || null
    const cleanTitle = oneLine(title ?? description ?? summary, 200)
    if (cleanTitle.length === 0) return null

    // 1) 按来源轮次 + 标题幂等：同一轮同一事项重复写返回既有，不同事项可并存。
    if (turnId !== null) {
      const existing = rowToRecord(selectRecordBySource.get(scope, turnId, cleanTitle))
      if (existing) return existing
    }

    const requestedId = cleanId(recordId)
    const id = requestedId.length > 0 ? requestedId : shortId('cr')
    // 2) 显式 record_id 已存在：返回既有记录（不覆盖），保证 record_id 稳定。
    const existingById = rowToRecord(selectRecord.get(id, scope))
    if (existingById) return existingById

    const domain = normalizeDomain(domainKey)
    if (domain !== domainKey) {
      log?.('continuity-domain-unknown', { domainKey, characterId: scope, fallback: 'general_event' })
    }
    const at = now()
    const initialStatus = normalizeStatus(status)
    const numericPriority = Number.isFinite(Number(priority)) ? Math.trunc(Number(priority)) : 0
    const cleanType = oneLine(recordType, 40) || 'topic'

    const wrote = withTx(() => {
      const result = insertRecord.run(
        id,
        scope,
        domain,
        cleanType,
        cleanTitle,
        oneLine(description, 4000),
        oneLine(summary, 1000),
        initialStatus,
        numericPriority,
        cleanId(startedAt) || at,
        cleanId(dueAt) || null,
        cleanId(sourceSessionId) || null,
        turnId,
        at,
        at,
      )
      if (Number(result.changes) === 0) return false
      appendTimeline({
        characterId: scope,
        recordId: id,
        eventType: 'created',
        summary: cleanTitle,
        actor: 'system',
        sourceTurnId: turnId,
        at,
      })
      return true
    })
    if (!wrote.ok) return null
    if (!wrote.result) {
      // 并发下已被另一进程插入：返回既有记录。
      return rowToRecord(selectRecord.get(id, scope)) ?? (turnId === null ? null : rowToRecord(selectRecordBySource.get(scope, turnId)))
    }
    log?.('continuity-record-created', {
      recordId: id,
      characterId: scope,
      domainKey: domain,
      status: initialStatus,
      sourceTurnId: turnId,
    })
    return getRecord(id, { characterId: scope })
  }

  /**
   * 状态流转：只允许 `STATUS_TRANSITIONS` 中的迁移；同状态 no-op；
   * `completed` 写入 `completed_at`，re-open 时清空；每次真实变更 version+1 并写 timeline。
   */
  function updateStatus(recordId, nextStatus, { characterId, reason, actor, sourceTurnId } = {}) {
    const scope = cleanId(characterId)
    if (scope.length === 0) return { ok: false, reason: 'missing-character' }
    const record = getRecord(recordId, { characterId: scope })
    if (!record) return { ok: false, reason: 'not-found' }
    const target = cleanId(nextStatus)
    if (!CONTINUITY_STATUSES.includes(target)) return { ok: false, reason: 'invalid-status' }
    if (record.status === target) {
      return { ok: true, record, changed: false }
    }
    const allowed = STATUS_TRANSITIONS[record.status] ?? []
    if (!allowed.includes(target)) {
      return { ok: false, reason: 'invalid-transition', from: record.status, to: target }
    }
    const at = now()
    const turnId = cleanId(sourceTurnId) || null
    const completedAt = target === 'completed' ? at : null
    const wrote = withTx(() => {
      updateStatusStmt.run(target, completedAt, at, record.recordId, scope)
      appendTimeline({
        characterId: scope,
        recordId: record.recordId,
        eventType: 'status_changed',
        summary: oneLine(`${record.status} → ${target}${reason ? ` (${reason})` : ''}`, 200),
        refType: 'status',
        refId: target,
        actor: cleanId(actor) || 'system',
        sourceTurnId: turnId,
        at,
      })
      return true
    })
    if (!wrote.ok) return { ok: false, reason: 'write-failed' }
    log?.('continuity-record-status', {
      recordId: record.recordId,
      characterId: scope,
      from: record.status,
      to: target,
    })
    return { ok: true, record: getRecord(record.recordId, { characterId: scope }), changed: true }
  }

  /**
   * 关联实体（幂等；实体与记录必须属于同一角色）。
   * 返回是否真的新增了关联（重复关联 / 跨角色实体 → false）。
   */
  function linkEntity(recordId, entityId, { characterId, role = 'subject', confidence = 0.5, source = 'rule' } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    const entity = cleanId(entityId)
    if (scope.length === 0 || id.length === 0 || entity.length === 0) return false
    if (!getRecord(id, { characterId: scope })) return false
    if (!entityOwnedBy(entity, scope)) return false
    const at = now()
    let inserted = false
    const wrote = withTx(() => {
      const result = insertRecordEntity.run(
        scope,
        id,
        entity,
        oneLine(role, 40) || 'subject',
        clamp01(confidence, 0.5),
        oneLine(source, 40) || 'rule',
        at,
      )
      inserted = Number(result.changes) > 0
      if (inserted) {
        touchRecord.run(at, id, scope)
        appendTimeline({
          characterId: scope,
          recordId: id,
          eventType: 'entity_linked',
          summary: oneLine(`关联实体 ${entity}`, 200),
          refType: 'entity',
          refId: entity,
          actor: 'system',
          at,
        })
      }
      return inserted
    })
    if (!wrote.ok) return false
    return wrote.result
  }

  /** 关联 Episode（幂等；Episode 与记录必须属于同一角色）。 */
  function linkEpisode(recordId, episodeId, { characterId, linkType = 'evidence' } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    const episode = cleanId(episodeId)
    if (scope.length === 0 || id.length === 0 || episode.length === 0) return false
    if (!getRecord(id, { characterId: scope })) return false
    if (!episodeOwnedBy(episode, scope)) return false
    const at = now()
    let inserted = false
    const wrote = withTx(() => {
      const result = insertRecordEpisode.run(
        scope,
        id,
        episode,
        oneLine(linkType, 40) || 'evidence',
        at,
      )
      inserted = Number(result.changes) > 0
      if (inserted) {
        touchRecord.run(at, id, scope)
        appendTimeline({
          characterId: scope,
          recordId: id,
          eventType: 'episode_linked',
          summary: oneLine(`关联经历 ${episode}`, 200),
          refType: 'episode',
          refId: episode,
          actor: 'system',
          at,
        })
      }
      return inserted
    })
    if (!wrote.ok) return false
    return wrote.result
  }

  /** 事项列表（只读辅助：验证关联用；跨角色一律读不到）。 */
  function listEntities(recordId, { characterId } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return []
    return selectRecordEntities.all(scope, id).map(rowToEntityLink)
  }

  /** 事项关联的 Episode 列表（只读辅助）。 */
  function listEpisodes(recordId, { characterId } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return []
    return selectRecordEpisodes.all(scope, id).map(rowToEpisodeLink)
  }

  /**
   * 建立事项间关系（幂等；两条记录必须同属该角色，禁止自关联）。
   * 旧关系不删除；重复调用返回既有关系。
   */
  function addRelation(fromRecordId, toRecordId, { characterId, relationType = 'related', confidence = 0.5, note } = {}) {
    const scope = cleanId(characterId)
    const from = cleanId(fromRecordId)
    const to = cleanId(toRecordId)
    if (scope.length === 0 || from.length === 0 || to.length === 0) return null
    if (from === to) return null
    if (!getRecord(from, { characterId: scope })) return null
    if (!getRecord(to, { characterId: scope })) return null
    const type = oneLine(relationType, 40) || 'related'
    const existing = rowToRelation(findRelation.get(scope, from, to, type))
    if (existing) return existing
    const at = now()
    const relationId = shortId('crrel')
    const wrote = withTx(() => {
      const result = insertRelation.run(
        relationId,
        scope,
        from,
        to,
        type,
        clamp01(confidence, 0.5),
        oneLine(note, 500) || null,
        at,
      )
      if (Number(result.changes) === 0) return null
      appendTimeline({
        characterId: scope,
        recordId: from,
        eventType: 'relation_added',
        summary: oneLine(`${from} ${type} ${to}`, 200),
        refType: 'record',
        refId: to,
        actor: 'system',
        at,
      })
      return rowToRelation(selectRelation.get(relationId, scope))
    })
    if (!wrote.ok) return null
    return wrote.result ?? rowToRelation(findRelation.get(scope, from, to, type))
  }

  /** 记录相关的全部事项关系（from 或 to 命中该记录）。 */
  function listRelations(recordId, { characterId } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return []
    return selectRelations.all(scope, id, id).map(rowToRelation)
  }

  /** 追加自定义时间线事件（幂等：同来源轮次同类型只记一次）。 */
  function addTimelineEvent(
    recordId,
    { characterId, eventType = 'note', summary = '', refType, refId, actor, sourceTurnId, at } = {},
  ) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return null
    if (!getRecord(id, { characterId: scope })) return null
    const when = typeof at === 'string' && at.length > 0 ? at : now()
    let event = null
    const wrote = withTx(() => {
      event = appendTimeline({
        characterId: scope,
        recordId: id,
        eventType,
        summary,
        refType,
        refId,
        actor: cleanId(actor) || 'system',
        sourceTurnId,
        at: when,
      })
      if (event) touchRecord.run(when, id, scope)
      return event
    })
    if (!wrote.ok) return null
    return wrote.result
  }

  /** 事项时间线（按 at 升序；同一时刻按写入顺序）。 */
  function listTimeline(recordId, { characterId, limit = 200 } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return []
    const capped = Math.min(500, Math.max(1, Number(limit) || 200))
    return selectTimeline.all(scope, id, capped).map(rowToTimeline)
  }

  return {
    createRecord,
    getRecord,
    listRecords,
    updateStatus,
    linkEntity,
    linkEpisode,
    addRelation,
    listTimeline,
    addTimelineEvent,
    listEntities,
    listEpisodes,
    listRelations,
  }
}
