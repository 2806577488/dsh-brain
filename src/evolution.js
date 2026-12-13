/**
 * Phase 3.2：人格与关系演化。
 *
 * - Persona Baseline / Traits 复用既有 persona_baseline / persona_traits；
 * - Persona Changes 采用 提议 → 批准 → 应用 流程，普通推断不能直接覆盖稳定基线；
 * - Relationships 按角色独立保存，变化写 relationship_history。
 *
 * 本模块不做权限判断；角色由 memory 层经 Boundary 解析后显式传入。
 */
import { shortId } from './store.js'
import { SELF_TRAIT_KEYS, USER_TRAIT_KEYS } from './persona.js'

export const PERSONA_CHANGE_STATUSES = Object.freeze(['proposed', 'approved', 'applied', 'rejected'])
export const RELATIONSHIP_TYPES = Object.freeze(['trust', 'familiarity', 'cooperation', 'understanding', 'custom'])

const TRAITS = Object.freeze({ user: USER_TRAIT_KEYS, self: SELF_TRAIT_KEYS })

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

const parseState = (value) => {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return { ...value }
  if (typeof value === 'string' && value.length > 0) {
    try {
      const parsed = JSON.parse(value)
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {}
    } catch {
      return {}
    }
  }
  return {}
}

export function createEvolutionStore({ db, log, now = () => new Date().toISOString() }) {
  const selectBaseline = db.prepare('SELECT trait, value FROM persona_baseline WHERE character_id = ? AND side = ?')
  const selectBaselineMeta = db.prepare('SELECT * FROM persona_baseline_meta WHERE character_id = ?')
  const upsertBaselineMeta = db.prepare(
    `INSERT INTO persona_baseline_meta(character_id, identity_description, core_values, updated_at)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(character_id) DO UPDATE SET
       identity_description = excluded.identity_description,
       core_values = excluded.core_values,
       updated_at = excluded.updated_at`,
  )
  const selectTraits = db.prepare('SELECT trait, value FROM persona_traits WHERE character_id = ? AND side = ?')
  const upsertTrait = db.prepare(
    `INSERT INTO persona_traits(character_id, side, trait, value, updated_at) VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(character_id, side, trait) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
  const selectChange = db.prepare('SELECT * FROM persona_changes WHERE id = ? AND character_id = ?')
  const findProposed = db.prepare(
    "SELECT * FROM persona_changes WHERE character_id = ? AND side = ? AND trait = ? AND status = 'proposed' LIMIT 1",
  )
  const insertChange = db.prepare(
    `INSERT INTO persona_changes(
       id, character_id, side, trait, old_value, new_value, status, reason, evidence_refs, confidence, created_at)
     VALUES(?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?)`,
  )
  const updateChangeStatus = db.prepare(
    'UPDATE persona_changes SET status = ?, approved_at = COALESCE(?, approved_at), applied_at = COALESCE(?, applied_at) WHERE id = ? AND character_id = ?',
  )
  const selectChanges = db.prepare(
    `SELECT * FROM persona_changes WHERE character_id = ? AND (? = 'all' OR status = ?)
      ORDER BY created_at DESC, id DESC LIMIT ?`,
  )
  const selectRelationship = db.prepare(
    'SELECT * FROM relationships WHERE character_id = ? AND target_type = ? AND target_id = ? AND relationship_type = ?',
  )
  const selectRelationshipById = db.prepare('SELECT * FROM relationships WHERE relationship_id = ? AND character_id = ?')
  const insertRelationship = db.prepare(
    `INSERT INTO relationships(
       relationship_id, character_id, target_type, target_id, relationship_type, state, confidence, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateRelationshipStmt = db.prepare(
    'UPDATE relationships SET state = ?, confidence = ?, updated_at = ? WHERE relationship_id = ? AND character_id = ?',
  )
  const insertRelationshipHistory = db.prepare(
    `INSERT INTO relationship_history(
       history_id, relationship_id, character_id, old_state, new_state, reason, evidence_refs, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectRelationshipHistory = db.prepare(
    'SELECT * FROM relationship_history WHERE relationship_id = ? AND character_id = ? ORDER BY created_at ASC, history_id ASC LIMIT ?',
  )

  function rowToChange(row) {
    if (!row) return null
    return {
      id: row.id,
      characterId: row.character_id,
      side: row.side,
      trait: row.trait,
      oldValue: row.old_value === null ? null : Number(row.old_value),
      newValue: Number(row.new_value),
      status: row.status,
      reason: row.reason,
      evidenceRefs: parseRefs(row.evidence_refs),
      confidence: Number(row.confidence) || 0,
      createdAt: row.created_at,
      approvedAt: row.approved_at,
      appliedAt: row.applied_at,
    }
  }

  function rowToRelationship(row) {
    if (!row) return null
    return {
      id: row.relationship_id,
      characterId: row.character_id,
      targetType: row.target_type,
      targetId: row.target_id,
      type: row.relationship_type,
      state: parseState(row.state),
      confidence: Number(row.confidence) || 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function readTraits(characterId, side) {
    const result = {}
    for (const row of selectTraits.all(characterId, side)) result[row.trait] = Number(row.value)
    return result
  }

  function getBaseline({ characterId, side = 'self' } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    if (!TRAITS[side]) side = 'self'
    const meta = selectBaselineMeta.get(scope)
    const traits = {}
    for (const row of selectBaseline.all(scope, side)) traits[row.trait] = Number(row.value)
    return {
      characterId: scope,
      side,
      traits,
      identityDescription: meta?.identity_description ?? '',
      coreValues: meta?.core_values ?? '',
      updatedAt: meta?.updated_at ?? null,
    }
  }

  /** 显式人工设置 baseline 元信息（受控操作，不参与自动认知整合）。 */
  function setBaselineMeta({ characterId, identityDescription, coreValues } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    const at = now()
    upsertBaselineMeta.run(
      scope,
      oneLine(identityDescription ?? '', 1000),
      oneLine(coreValues ?? '', 1000),
      at,
    )
    return getBaseline({ characterId: scope })
  }

  function getTraits({ characterId, side = 'self' } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    if (!TRAITS[side]) side = 'self'
    return { characterId: scope, side, traits: readTraits(scope, side) }
  }

  /**
   * 提议人格变化：只写 proposal，不改变 traits/baseline。
   * 同角色/side/trait 已有相同 newValue 的 proposed 时返回既有（幂等）。
   */
  function proposeChange({
    characterId,
    side = 'self',
    trait,
    newValue,
    reason = 'observed-evidence',
    evidenceRefs = [],
    confidence = 0.5,
  } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    if (!TRAITS[side]) side = 'self'
    if (!TRAITS[side].includes(trait)) return null
    const value = clamp01(newValue, 0.5)
    const existing = rowToChange(findProposed.get(scope, side, trait))
    if (existing && Math.abs(existing.newValue - value) < 1e-6) return existing
    const current = readTraits(scope, side)
    const oldValue = Number.isFinite(current[trait]) ? current[trait] : null
    const id = shortId('pchg')
    insertChange.run(
      id,
      scope,
      side,
      trait,
      oldValue,
      value,
      String(reason),
      JSON.stringify(parseRefs(evidenceRefs)),
      clamp01(confidence, 0.5),
      now(),
    )
    log?.('persona-change-proposed', { id, characterId: scope, side, trait, oldValue, newValue: value })
    return rowToChange(selectChange.get(id, scope))
  }

  function approveChange(changeId, { characterId } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    const change = rowToChange(selectChange.get(String(changeId), scope))
    if (!change || change.status !== 'proposed') return null
    const at = now()
    updateChangeStatus.run('approved', at, null, change.id, scope)
    log?.('persona-change-approved', { id: change.id, characterId: scope })
    return rowToChange(selectChange.get(change.id, scope))
  }

  /**
   * 应用已批准的人格变化：写 persona_traits；baseline 永不被自动覆盖。
   * 未批准 / 已拒绝的 change 不能应用。
   */
  function applyChange(changeId, { characterId } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    const change = rowToChange(selectChange.get(String(changeId), scope))
    if (!change) return null
    if (change.status === 'applied') return { change, traits: readTraits(scope, change.side) }
    if (change.status !== 'approved') return null
    const at = now()
    db.exec('BEGIN IMMEDIATE')
    try {
      upsertTrait.run(scope, change.side, change.trait, change.newValue, at)
      updateChangeStatus.run('applied', null, at, change.id, scope)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      log?.('persona-change-apply-failed', { message: error?.message ?? String(error) })
      return null
    }
    log?.('persona-change-applied', { id: change.id, characterId: scope, trait: change.trait, newValue: change.newValue })
    return { change: rowToChange(selectChange.get(change.id, scope)), traits: readTraits(scope, change.side) }
  }

  function rejectChange(changeId, { characterId, reason } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    const change = rowToChange(selectChange.get(String(changeId), scope))
    if (!change || !['proposed', 'approved'].includes(change.status)) return null
    updateChangeStatus.run('rejected', null, null, change.id, scope)
    log?.('persona-change-rejected', { id: change.id, characterId: scope, reason: reason ?? null })
    return rowToChange(selectChange.get(change.id, scope))
  }

  function listChanges({ characterId, status, limit = 50 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return []
    const filter = typeof status === 'string' && PERSONA_CHANGE_STATUSES.includes(status) ? status : 'all'
    return selectChanges
      .all(scope, filter, filter, Math.max(1, Number(limit) || 50))
      .map(rowToChange)
      .filter(Boolean)
  }

  /**
   * 关系状态合并更新：state 合并进旧状态，写 relationship_history。
   * 单次冲突不会自动降为永久状态；调用方应通过 reason/evidence 说明依据。
   */
  function upsertRelationship({
    characterId,
    targetType,
    targetId,
    relationshipType = 'trust',
    state = {},
    confidence = 0.5,
    reason = 'interaction',
    evidenceRefs = [],
    sourceTurnId,
  } = {}) {
    const scope = String(characterId ?? '').trim()
    const type = String(targetType ?? '').trim()
    const key = String(targetId ?? '').trim()
    if (scope.length === 0 || type.length === 0 || key.length === 0) return null
    const relType = RELATIONSHIP_TYPES.includes(relationshipType) ? relationshipType : 'custom'
    const nextState = parseState(state)
    if (Object.keys(nextState).length === 0) return null
    const at = now()
    const existing = rowToRelationship(selectRelationship.get(scope, type, key, relType))
    if (existing) {
      // v3.4.0（规范 11.2）：同一来源轮次重复整合不重复更新关系。
      if (
        typeof sourceTurnId === 'string' &&
        sourceTurnId.length > 0 &&
        existing.state?._lastTurn === sourceTurnId
      ) {
        return existing
      }
      const merged = { ...existing.state, ...nextState }
      if (typeof sourceTurnId === 'string' && sourceTurnId.length > 0) merged._lastTurn = sourceTurnId
      updateRelationshipStmt.run(JSON.stringify(merged), clamp01(confidence, existing.confidence), at, existing.id, scope)
      insertRelationshipHistory.run(
        shortId('rhist'),
        existing.id,
        scope,
        JSON.stringify(existing.state),
        JSON.stringify(merged),
        String(reason),
        JSON.stringify(parseRefs(evidenceRefs)),
        at,
      )
      log?.('relationship-updated', { id: existing.id, characterId: scope, targetType: type, targetId: key })
      return rowToRelationship(selectRelationshipById.get(existing.id, scope))
    }
    const id = shortId('rel')
    if (typeof sourceTurnId === 'string' && sourceTurnId.length > 0) nextState._lastTurn = sourceTurnId
    insertRelationship.run(
      id,
      scope,
      type,
      key,
      relType,
      JSON.stringify(nextState),
      clamp01(confidence, 0.5),
      at,
      at,
    )
    insertRelationshipHistory.run(
      shortId('rhist'),
      id,
      scope,
      '{}',
      JSON.stringify(nextState),
      String(reason),
      JSON.stringify(parseRefs(evidenceRefs)),
      at,
    )
    log?.('relationship-created', { id, characterId: scope, targetType: type, targetId: key })
    return rowToRelationship(selectRelationshipById.get(id, scope))
  }

  function getRelationship({ characterId, targetType, targetId, relationshipType = 'trust' } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    return rowToRelationship(selectRelationship.get(scope, String(targetType ?? ''), String(targetId ?? ''), relationshipType))
  }

  function listRelationships({ characterId, targetType, limit = 50 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return []
    const where = ['character_id = ?']
    const params = [scope]
    if (typeof targetType === 'string' && targetType.length > 0) {
      where.push('target_type = ?')
      params.push(targetType)
    }
    return db
      .prepare(
        `SELECT * FROM relationships WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(...params, Math.max(1, Number(limit) || 50))
      .map(rowToRelationship)
      .filter(Boolean)
  }

  function relationshipHistory(relationshipId, { characterId, limit = 50 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0 || !selectRelationshipById.get(String(relationshipId), scope)) return []
    return selectRelationshipHistory
      .all(String(relationshipId), scope, Math.max(1, Number(limit) || 50))
      .map((row) => ({
        id: row.history_id,
        relationshipId: row.relationship_id,
        characterId: row.character_id,
        oldState: parseState(row.old_state),
        newState: parseState(row.new_state),
        reason: row.reason,
        evidenceRefs: parseRefs(row.evidence_refs),
        createdAt: row.created_at,
      }))
  }

  return {
    getBaseline,
    setBaselineMeta,
    getTraits,
    proposeChange,
    approveChange,
    applyChange,
    rejectChange,
    listChanges,
    upsertRelationship,
    getRelationship,
    listRelationships,
    relationshipHistory,
  }
}
