/**
 * Phase 2.4：Patient / Case / Encounter 分离。
 *
 * **领域归属（v3.7.2 目录级迁移，见 docs/ARCHITECTURE-unified.md §4 与
 * docs/PHASE2-scope-revision.md）：medical domain extension（可选）。**
 *
 * - 本模块是**可选医疗领域扩展**，不是 Phase 2 通用核心；v3.7.2 起物理位于
 *   `src/extensions/medical/`，`src/cases.js` 只保留兼容 re-export
 *   （`export * from './extensions/medical/cases.js'`），既有 `import … from
 *   './cases.js'` 的调用方不受影响。
 * - 通用核心**不得静态 import 本模块**，也不得依赖 `cases` / `encounters` /
 *   `case_notes` 三张表（`MEDICAL_SCHEMA_SQL` 由本模块 `ensureMedicalSchema` 自建，
 *   核心 schema 不再包含它们）。
 * - 只有显式启用 `domains.medical` 时 `memory.js` 才惰性加载本模块（运行时
 *   `require('./extensions/medical/cases.js')`，核心文件里没有指向本模块的静态
 *   import）；未启用时这些表不建、相关 API 返回 null / [] / {ok:false}，通用功能
 *   不受影响。
 *
 * - Patient 仍是 `entities(kind='patient')`；
 * - Case 是"一次病例/诊疗过程"（可多段），不把 Episode 当患者；
 * - Encounter 是病例下的一次就诊/复诊；
 * - CaseNote 保存症状/诊断/药物/检查，区分用户陈述、推断、已核实，并保留发生时间。
 *
 * 本模块只做数据与确定性冲突判断，不调用模型；所有查询必须显式传入 character_id。
 */
import { shortId } from '../../store.js'

/** 领域扩展标识：本模块属于 `medical` 领域（可选），非 Phase 2 通用核心。 */
export const DOMAIN_KEY = 'medical'

/** 是否可选领域：true 表示不启用域扩展时核心不得依赖本模块及其数据表。 */
export const OPTIONAL = true

/**
 * v3.8.1（Phase 2 去硬编码）：本扩展属于记忆域的表清单。
 *
 * 核心 `memory.reset()` 不再点名 `cases` / `encounters` / `case_notes`，而是在需要
 * 清空时读取本常量；任何后续领域扩展用同样方式声明自己的记忆表即可。
 */
export const MEDICAL_MEMORY_TABLES = Object.freeze(['cases', 'encounters', 'case_notes'])

/** v3.7.2：扩展在仓库中的物理位置（文档/诊断用；核心不得据此静态 import）。 */
export const EXTENSION_PATH = 'src/extensions/medical/cases.js'

/**
 * v3.5.1（Phase 2 解耦）：医疗扩展自带的 schema。
 *
 * 这三张表 + 三条索引原来混在核心 `src/db.js` 的 `SCHEMA_SQL` / `INDEX_SQL` 里，
 * 现在移到这里，由扩展在首次加载时 `CREATE TABLE IF NOT EXISTS` 自建（与核心
 * 共用同一 SQLite 连接）。因此：
 * - 未启用 `domains.medical` 时核心**不建**这些表；
 * - 旧库已存在同名表时 `IF NOT EXISTS` 幂等，不会重建/清空数据；
 * - 核心 schema 演进不再需要改本模块，本模块演进也不再动核心。
 */
export const MEDICAL_SCHEMA_SQL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS cases (
     id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     patient_entity_id TEXT NOT NULL,
     title TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'candidate',
     hints TEXT NOT NULL DEFAULT '{}',
     source_episode_id TEXT,
     confidence REAL NOT NULL DEFAULT 0.5,
     opened_at TEXT,
     closed_at TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS encounters (
     id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     case_id TEXT NOT NULL,
     occurred_at TEXT NOT NULL,
     summary TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'completed',
     source_session_id TEXT,
     source_turn_id TEXT,
     confidence REAL NOT NULL DEFAULT 0.5,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE(character_id, source_turn_id)
   )`,
  // 病例要点：症状/诊断/药物/检查/观察；source_type 区分用户陈述、推断、已核实。
  `CREATE TABLE IF NOT EXISTS case_notes (
     id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     case_id TEXT NOT NULL,
     encounter_id TEXT,
     kind TEXT NOT NULL,
     text TEXT NOT NULL,
     source_type TEXT NOT NULL DEFAULT 'user_said',
     occurred_at TEXT,
     source_turn_id TEXT,
     confidence REAL NOT NULL DEFAULT 0.5,
     created_at TEXT NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_cases_patient ON cases(character_id, patient_entity_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_encounters_case ON encounters(character_id, case_id, occurred_at)',
  'CREATE INDEX IF NOT EXISTS idx_case_notes_case ON case_notes(character_id, case_id, occurred_at)',
])

/**
 * 幂等建立医疗扩展 schema（扩展加载时调用一次即可；可在同一连接上重复调用）。
 * @param {import('node:sqlite').DatabaseSync} db 核心连接。
 */
export function ensureMedicalSchema(db) {
  for (const sql of MEDICAL_SCHEMA_SQL) db.exec(sql)
}

export const CASE_STATUSES = Object.freeze(['candidate', 'open', 'closed', 'archived'])
export const ENCOUNTER_STATUSES = Object.freeze(['candidate', 'completed', 'archived'])
export const NOTE_KINDS = Object.freeze(['symptom', 'diagnosis', 'medication', 'exam', 'observation'])
export const NOTE_SOURCE_TYPES = Object.freeze(['user_said', 'inferred', 'verified'])

const CASE_TRANSITIONS = Object.freeze({
  candidate: ['open', 'archived'],
  open: ['closed', 'archived'],
  closed: ['archived'],
  archived: [],
})

const clamp01 = (value, fallback = 0.5) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(1, Math.max(0, number))
}

const oneLine = (value, max) => {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

const normalizeHints = (hints) => {
  const list = (value) =>
    Array.isArray(value)
      ? [...new Set(value.map((item) => String(item ?? '').trim().toLowerCase()).filter((item) => item.length > 0))]
      : []
  return { symptoms: list(hints?.symptoms), medications: list(hints?.medications) }
}

/**
 * 纯函数：根据开放病例与当前线索，判断"复用旧病例 / 新建病例 / 歧义"。
 *
 * 规则：
 * - 显式换患者（explicitSwitch）→ 新建；
 * - 没有开放病例 → 新建；
 * - 多个开放病例 → ambiguous（不擅自选）；
 * - 显式指代旧病例（explicitReference）→ 复用；
 * - 症状/药物都有值且与当前病例**完全不重叠** → 新建（冲突保护，不合并）；
 * - 有任一重叠 → 复用；
 * - 线索不足 → candidate（仍复用当前病例，但调用方可要求确认）。
 *
 * @returns {{action: 'reuse'|'new-case'|'ambiguous'|'candidate', reason: string, candidates?: object[]}}
 */
export function assessCaseContinuity({
  openCases = [],
  symptoms = [],
  medications = [],
  explicitSwitch = false,
  explicitReference = false,
} = {}) {
  if (explicitSwitch) return { action: 'new-case', reason: 'explicit-switch' }
  if (!Array.isArray(openCases) || openCases.length === 0) return { action: 'new-case', reason: 'no-open-case' }
  if (openCases.length > 1) {
    return { action: 'ambiguous', reason: 'multiple-open-cases', candidates: openCases }
  }
  if (explicitReference) return { action: 'reuse', reason: 'explicit-reference' }
  const current = openCases[0]
  const hints = normalizeHints(current.hints ?? {})
  const nextSymptoms = normalizeHints({ symptoms }).symptoms
  const nextMedications = normalizeHints({ medications }).medications
  const overlap = (left, right) => left.some((item) => right.includes(item))
  const symptomOverlap = overlap(hints.symptoms, nextSymptoms)
  const medicationOverlap = overlap(hints.medications, nextMedications)
  const hasSymptoms = nextSymptoms.length > 0
  const hasMedications = nextMedications.length > 0
  if (hasSymptoms && hasMedications && !symptomOverlap && !medicationOverlap) {
    return { action: 'new-case', reason: 'conflicting-hints' }
  }
  if (symptomOverlap || medicationOverlap) return { action: 'reuse', reason: 'hint-overlap' }
  if (!hasSymptoms && !hasMedications) return { action: 'candidate', reason: 'insufficient-evidence' }
  return { action: 'new-case', reason: 'insufficient-overlap' }
}

export function createCaseStore({ db, log, now = () => new Date().toISOString() }) {
  // v3.5.1（Phase 2 解耦）：store 初始化即自建扩展 schema（幂等；旧库已有表不受影响）。
  // 必须在 prepare 之前执行：SQLite 在 prepare 阶段就会解析表名，表不存在会直接抛
  // `no such table`。
  ensureMedicalSchema(db)
  const selectOne = db.prepare('SELECT * FROM cases WHERE id = ? AND character_id = ?')
  const selectPatient = db.prepare('SELECT id, kind, status, merged_into FROM entities WHERE id = ? AND character_id = ?')
  const selectOpenByPatient = db.prepare(
    "SELECT * FROM cases WHERE character_id = ? AND patient_entity_id = ? AND status IN ('candidate','open') ORDER BY created_at DESC",
  )
  const insertCase = db.prepare(
    `INSERT INTO cases(
       id, character_id, patient_entity_id, title, status, hints, source_episode_id,
       confidence, opened_at, closed_at, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateCaseStatus = db.prepare(
    'UPDATE cases SET status = ?, closed_at = ?, updated_at = ? WHERE id = ? AND character_id = ?',
  )
  const selectCaseEncounter = db.prepare('SELECT * FROM encounters WHERE id = ? AND case_id = ? AND character_id = ?')
  const selectEncounterByTurn = db.prepare(
    'SELECT * FROM encounters WHERE character_id = ? AND source_turn_id = ? LIMIT 1',
  )
  const insertEncounter = db.prepare(
    `INSERT OR IGNORE INTO encounters(
       id, character_id, case_id, occurred_at, summary, status, source_session_id,
       source_turn_id, confidence, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insertNote = db.prepare(
    `INSERT INTO case_notes(
       id, character_id, case_id, encounter_id, kind, text, source_type,
       occurred_at, source_turn_id, confidence, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )

  function rowToCase(row) {
    if (!row) return null
    let hints = { symptoms: [], medications: [] }
    try {
      hints = normalizeHints(JSON.parse(row.hints ?? '{}'))
    } catch {
      hints = { symptoms: [], medications: [] }
    }
    return {
      id: row.id,
      characterId: row.character_id,
      patientEntityId: row.patient_entity_id,
      title: row.title,
      status: row.status,
      hints,
      sourceEpisodeId: row.source_episode_id,
      confidence: Number(row.confidence) || 0,
      openedAt: row.opened_at,
      closedAt: row.closed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function rowToEncounter(row) {
    if (!row) return null
    return {
      id: row.id,
      characterId: row.character_id,
      caseId: row.case_id,
      occurredAt: row.occurred_at,
      summary: row.summary,
      status: row.status,
      sourceSessionId: row.source_session_id,
      sourceTurnId: row.source_turn_id,
      confidence: Number(row.confidence) || 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function rowToNote(row) {
    return {
      id: row.id,
      characterId: row.character_id,
      caseId: row.case_id,
      encounterId: row.encounter_id,
      kind: row.kind,
      text: row.text,
      sourceType: row.source_type,
      occurredAt: row.occurred_at,
      sourceTurnId: row.source_turn_id,
      confidence: Number(row.confidence) || 0,
      createdAt: row.created_at,
    }
  }

  function get(id, { characterId } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    return rowToCase(selectOne.get(String(id), scope))
  }

  function patientById(patientEntityId, characterId) {
    const row = selectPatient.get(String(patientEntityId), characterId)
    if (row === undefined || row.kind !== 'patient') return null
    if (row.status === 'active') return row
    // v3.3.4（复核 B6）：merged 患者沿 merged_into 落到 active 目标。
    if (row.status === 'merged' && typeof row.merged_into === 'string' && row.merged_into.length > 0) {
      const target = selectPatient.get(row.merged_into, characterId)
      return target !== undefined && target.kind === 'patient' && target.status === 'active' ? target : null
    }
    return null
  }

  function create({
    characterId,
    patientEntityId,
    title = '',
    status = 'candidate',
    hints = {},
    sourceEpisodeId,
    confidence = 0.5,
    openedAt,
  } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    const patientId = String(patientEntityId ?? '').trim()
    const patient = patientById(patientId, scope)
    if (patient === null) return null
    const initialStatus = CASE_STATUSES.includes(status) ? status : 'candidate'
    const at = now()
    const id = shortId('case')
    try {
      insertCase.run(
        id,
        scope,
        patient.id,
        oneLine(title, 80),
        initialStatus,
        JSON.stringify(normalizeHints(hints)),
        typeof sourceEpisodeId === 'string' && sourceEpisodeId.length > 0 ? sourceEpisodeId : null,
        clamp01(confidence, 0.5),
        typeof openedAt === 'string' && openedAt.length > 0 ? openedAt : at,
        initialStatus === 'closed' ? at : null,
        at,
        at,
      )
    } catch (error) {
      log?.('case-create-failed', { message: error?.message ?? String(error) })
      return null
    }
    log?.('case-created', { id, characterId: scope, patientEntityId: patientId, status: initialStatus })
    return get(id, { characterId: scope })
  }

  function list({ characterId, patientEntityId, status, limit = 20 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return []
    const where = ['character_id = ?']
    const params = [scope]
    if (typeof patientEntityId === 'string' && patientEntityId.length > 0) {
      // v3.3.5（复核 N4）：读取侧也沿 merged_into 解析到 active 目标。
      const patient = patientById(patientEntityId, scope)
      const patientKey = patient !== null ? patient.id : patientEntityId
      where.push('patient_entity_id = ?')
      params.push(patientKey)
    }
    if (typeof status === 'string' && CASE_STATUSES.includes(status)) {
      where.push('status = ?')
      params.push(status)
    }
    return db
      .prepare(`SELECT * FROM cases WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, Math.max(1, Number(limit) || 20))
      .map(rowToCase)
      .filter(Boolean)
  }

  function patientCases(patientEntityId, { characterId, limit = 20 } = {}) {
    return list({ characterId, patientEntityId, limit })
  }

  function setStatus(id, nextStatus, { characterId, reason } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return { ok: false, reason: 'missing-character' }
    const current = get(id, { characterId: scope })
    if (!current) return { ok: false, reason: 'not-found' }
    const target = String(nextStatus ?? '').trim()
    if (!CASE_STATUSES.includes(target)) return { ok: false, reason: 'invalid-status' }
    if (current.status === target) return { ok: true, case: current, changed: false }
    const allowed = CASE_TRANSITIONS[current.status] ?? []
    if (!allowed.includes(target)) {
      return { ok: false, reason: 'invalid-transition', from: current.status, to: target }
    }
    const at = now()
    updateCaseStatus.run(target, target === 'closed' ? at : current.closedAt, at, String(id), scope)
    log?.('case-status', { id, from: current.status, to: target, characterId: scope, reason: reason ?? null })
    return { ok: true, case: get(id, { characterId: scope }), changed: true }
  }

  function createEncounter({
    characterId,
    caseId,
    occurredAt,
    summary = '',
    status = 'completed',
    sourceSessionId,
    sourceTurnId,
    confidence = 0.5,
  } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    if (!get(caseId, { characterId: scope })) return null
    const turnId =
      typeof sourceTurnId === 'string' && sourceTurnId.trim().length > 0 ? sourceTurnId.trim() : null
    if (turnId !== null) {
      const existing = rowToEncounter(selectEncounterByTurn.get(scope, turnId))
      // v3.3.2（审查 Phase 2 M7）：同一 turn 已被另一病例占用时不得静默复用。
      if (existing) return existing.caseId === String(caseId) ? existing : null
    }
    const at = now()
    const id = shortId('enc')
    const result = insertEncounter.run(
      id,
      scope,
      String(caseId),
      typeof occurredAt === 'string' && occurredAt.length > 0 ? occurredAt : at,
      oneLine(summary, 400),
      ENCOUNTER_STATUSES.includes(status) ? status : 'completed',
      typeof sourceSessionId === 'string' && sourceSessionId.length > 0 ? sourceSessionId : null,
      turnId,
      clamp01(confidence, 0.5),
      at,
      at,
    )
    if (Number(result.changes) === 0 && turnId !== null) {
      const existing = rowToEncounter(selectEncounterByTurn.get(scope, turnId))
      return existing !== null && existing.caseId === String(caseId) ? existing : null
    }
    log?.('encounter-created', { id, caseId, characterId: scope, sourceTurnId: turnId })
    return rowToEncounter(selectCaseEncounter.get(id, String(caseId), scope))
  }

  function encounters(caseId, { characterId, limit = 50 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0 || !get(caseId, { characterId: scope })) return []
    return db
      .prepare(
        'SELECT * FROM encounters WHERE character_id = ? AND case_id = ? ORDER BY occurred_at ASC, created_at ASC LIMIT ?',
      )
      .all(scope, String(caseId), Math.max(1, Number(limit) || 50))
      .map(rowToEncounter)
      .filter(Boolean)
  }

  function addNote({
    characterId,
    caseId,
    encounterId,
    kind = 'observation',
    text,
    sourceType = 'user_said',
    occurredAt,
    sourceTurnId,
    confidence = 0.5,
  } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return null
    const content = oneLine(text, 400)
    if (content.length === 0) return null
    if (!get(caseId, { characterId: scope })) return null
    let encounter = null
    if (typeof encounterId === 'string' && encounterId.length > 0) {
      encounter = rowToEncounter(selectCaseEncounter.get(encounterId, String(caseId), scope))
      if (encounter === null) return null
    }
    const at = now()
    const id = shortId('cnote')
    insertNote.run(
      id,
      scope,
      String(caseId),
      encounter?.id ?? null,
      NOTE_KINDS.includes(kind) ? kind : 'observation',
      content,
      NOTE_SOURCE_TYPES.includes(sourceType) ? sourceType : 'user_said',
      typeof occurredAt === 'string' && occurredAt.length > 0 ? occurredAt : at,
      typeof sourceTurnId === 'string' && sourceTurnId.length > 0 ? sourceTurnId : null,
      clamp01(confidence, 0.5),
      at,
    )
    log?.('case-note-added', { id, caseId, characterId: scope, kind })
    return rowToNote(
      db.prepare('SELECT * FROM case_notes WHERE id = ? AND character_id = ?').get(id, scope),
    )
  }

  function notes(caseId, { characterId, encounterId, limit = 100 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0 || !get(caseId, { characterId: scope })) return []
    const where = ['character_id = ?', 'case_id = ?']
    const params = [scope, String(caseId)]
    if (typeof encounterId === 'string' && encounterId.length > 0) {
      where.push('encounter_id = ?')
      params.push(encounterId)
    }
    return db
      .prepare(
        `SELECT * FROM case_notes WHERE ${where.join(' AND ')}
          ORDER BY COALESCE(occurred_at, created_at) ASC, created_at ASC LIMIT ?`,
      )
      .all(...params, Math.max(1, Number(limit) || 100))
      .map(rowToNote)
  }

  function timeline(caseId, { characterId } = {}) {
    const scope = String(characterId ?? '').trim()
    const current = get(caseId, { characterId: scope })
    if (!current) return null
    return {
      case: current,
      encounters: encounters(caseId, { characterId: scope }),
      notes: notes(caseId, { characterId: scope }),
    }
  }

  /**
   * 病例连续性判断：复用 / 新建 / 歧义。
   * 显式换患者时不复用；症状与药物完全不重叠时新建候选，不把两组病情合并。
   */
  function resolveForPatient({
    characterId,
    patientEntityId,
    symptoms = [],
    medications = [],
    explicitSwitch = false,
    explicitReference = false,
    title = '',
    sourceEpisodeId,
    confidence = 0.5,
  } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return { status: 'denied', reason: 'missing-character' }
    const patient = patientById(String(patientEntityId ?? ''), scope)
    if (patient === null) {
      return { status: 'denied', reason: 'unknown-patient' }
    }
    const patientKey = patient.id
    const openCases = selectOpenByPatient
      .all(scope, patientKey)
      .map(rowToCase)
      .filter(Boolean)
    const decision = assessCaseContinuity({
      openCases,
      symptoms,
      medications,
      explicitSwitch,
      explicitReference,
    })
    if (decision.action === 'reuse') {
      return { status: 'reused', case: openCases[0], reason: decision.reason }
    }
    if (decision.action === 'ambiguous') {
      return { status: 'ambiguous', cases: decision.candidates ?? openCases, reason: decision.reason }
    }
    const created = create({
      characterId: scope,
      patientEntityId: patientKey,
      title,
      status: 'candidate',
      hints: { symptoms, medications },
      sourceEpisodeId,
      confidence,
    })
    return { status: 'created', case: created, reason: decision.reason }
  }

  return {
    get,
    list,
    patientCases,
    create,
    setStatus,
    createEncounter,
    encounters,
    addNote,
    notes,
    timeline,
    resolveForPatient,
  }
}
