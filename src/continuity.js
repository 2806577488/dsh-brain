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
import { createHash } from 'node:crypto'

import { shortId } from './store.js'

/** 领域键白名单；未知领域受控降级为 `general_event`（不阻塞核心记忆）。 */
export const DOMAIN_KEYS = Object.freeze([
  'software_project',
  'general_task',
  'technical_issue',
  'personal_goal',
  'general_event',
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

/** Phase 4.2：事项级结构化知识类型（§6）。 */
export const KNOWLEDGE_TYPES = Object.freeze([
  'fact',
  'observation',
  'requirement',
  'constraint',
  'decision',
  'risk',
  'assumption',
  'result',
  'note',
])

/**
 * 知识状态：`active`（现行）/ `disputed`（有冲突证据）/ `retracted`（撤回）/ `superseded`（被替代）。
 * 冲突时保留旧记录并标 `disputed`，不静默覆盖（§6）。假设不自动升级为事实（无类型转换 API）。
 */
export const KNOWLEDGE_STATUSES = Object.freeze(['active', 'disputed', 'retracted', 'superseded'])

/** 决策状态：proposed → accepted / rejected / deferred / revised → superseded（旧决策不删除）。 */
export const DECISION_STATUSES = Object.freeze([
  'proposed',
  'accepted',
  'rejected',
  'deferred',
  'revised',
  'superseded',
])

const DECISION_TRANSITIONS = Object.freeze({
  proposed: ['accepted', 'rejected', 'deferred', 'revised', 'superseded'],
  accepted: ['revised', 'superseded'],
  rejected: ['revised', 'superseded'],
  deferred: ['accepted', 'rejected', 'revised', 'superseded'],
  revised: ['accepted', 'rejected', 'superseded'],
  superseded: [],
})

/** Action 状态：pending → in_progress → blocked → completed / cancelled / deferred。 */
export const ACTION_STATUSES = Object.freeze([
  'pending',
  'in_progress',
  'blocked',
  'completed',
  'cancelled',
  'deferred',
])

const ACTION_TRANSITIONS = Object.freeze({
  pending: ['in_progress', 'blocked', 'completed', 'cancelled', 'deferred'],
  in_progress: ['pending', 'blocked', 'completed', 'cancelled', 'deferred'],
  blocked: ['pending', 'in_progress', 'completed', 'cancelled', 'deferred'],
  completed: ['in_progress', 'pending'],
  cancelled: ['pending'],
  deferred: ['pending', 'in_progress', 'cancelled'],
})

/** Artifact 类型白名单（未知类型受控降级为 `other`，不阻塞写入）。 */
export const ARTIFACT_TYPES = Object.freeze([
  'file',
  'link',
  'document',
  'report',
  'code',
  'image',
  'dataset',
  'other',
])

/**
 * Phase 4.3：领域扩展数据的校验状态（`validation_status`）。
 *
 * - `valid`：已由注入的 domainRegistry 校验通过；
 * - `unvalidated`：store 未注入校验器（降级接受，明确标记「未校验」而不是伪装成合法）；
 * - `unknown-domain`：校验器不认识该领域，按 fallback 域校验通过；`domain_key` 仍保留调用方原值。
 */
export const EXTENSION_STATUSES = Object.freeze(['valid', 'unvalidated', 'unknown-domain'])

/** 建表 DDL（幂等；在 store 创建时执行，避免与 db.js 的核心 schema 版本耦合）。 */
const CONTINUITY_SCHEMA_SQL = [
  // 持续事项容器。`record_id` 在角色内稳定，跨会话不重建；`summary` 为派生字段。
  // v3.5.2（P4-08）：`raw_domain_key` 保留调用方原始领域，降级只影响现行处理，
  // 不影响「原始证据」；旧库在 store 创建时用 ALTER TABLE 补列。
  `CREATE TABLE IF NOT EXISTS continuity_records (
     record_id TEXT NOT NULL,
     character_id TEXT NOT NULL,
     domain_key TEXT NOT NULL DEFAULT 'general_event',
     raw_domain_key TEXT,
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
  // Phase 4.2：事项级结构化知识。只记录知识本身（类型/正文/状态/来源），
  // Observation/Belief 通过 ref_type/ref_id 引用 Phase 3，不复制其正文。
  `CREATE TABLE IF NOT EXISTS continuity_knowledge (
     knowledge_id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     record_id TEXT NOT NULL,
     knowledge_type TEXT NOT NULL DEFAULT 'note',
     content TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'active',
     confidence REAL NOT NULL DEFAULT 0.5,
     source TEXT NOT NULL DEFAULT 'rule',
     ref_type TEXT,
     ref_id TEXT,
     content_hash TEXT NOT NULL,
     source_turn_id TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  // Phase 4.2：决策独立表；`supersedes_decision_id` 指向被替代的旧决策，旧行不删除。
  `CREATE TABLE IF NOT EXISTS continuity_decisions (
     decision_id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     record_id TEXT NOT NULL,
     title TEXT NOT NULL,
     rationale TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'proposed',
     confidence REAL NOT NULL DEFAULT 0.5,
     source TEXT NOT NULL DEFAULT 'rule',
     supersedes_decision_id TEXT,
     source_turn_id TEXT,
     decided_at TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  // Phase 4.2：Action（任务/行动）状态机；`completed_at` 只在完成态持有。
  `CREATE TABLE IF NOT EXISTS continuity_actions (
     action_id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     record_id TEXT NOT NULL,
     title TEXT NOT NULL,
     detail TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'pending',
     priority INTEGER NOT NULL DEFAULT 0,
     owner TEXT,
     due_at TEXT,
     completed_at TEXT,
     source TEXT NOT NULL DEFAULT 'rule',
     source_turn_id TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  // Phase 4.2：Artifact 只存引用（路径 / URL / id）与简短说明，不复制文件内容。
  `CREATE TABLE IF NOT EXISTS continuity_artifacts (
     artifact_id TEXT PRIMARY KEY,
     character_id TEXT NOT NULL,
     record_id TEXT NOT NULL,
     artifact_type TEXT NOT NULL DEFAULT 'file',
     title TEXT NOT NULL,
     ref_type TEXT NOT NULL DEFAULT 'path',
     ref_id TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     source TEXT NOT NULL DEFAULT 'rule',
     source_turn_id TEXT,
     created_at TEXT NOT NULL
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
  // 同一来源轮次不重复记录同一事件（类型 + 引用 id 相同才算重复）：一轮可记录多条
  // knowledge / decision / action（引用 id 不同），重放同一轮不刷出重复时间线。
  'DROP INDEX IF EXISTS idx_continuity_timeline_turn',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_continuity_timeline_turn_ref ON continuity_timeline(character_id, record_id, event_type, ref_id, source_turn_id) WHERE source_turn_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS idx_continuity_knowledge_record ON continuity_knowledge(character_id, record_id, knowledge_type, created_at)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_continuity_knowledge_turn ON continuity_knowledge(character_id, record_id, knowledge_type, content_hash, source_turn_id) WHERE source_turn_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS idx_continuity_decisions_record ON continuity_decisions(character_id, record_id, status, created_at)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_continuity_decisions_turn ON continuity_decisions(character_id, record_id, source_turn_id, title) WHERE source_turn_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS idx_continuity_actions_record ON continuity_actions(character_id, record_id, status, created_at)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_continuity_actions_turn ON continuity_actions(character_id, record_id, source_turn_id, title) WHERE source_turn_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS idx_continuity_artifacts_record ON continuity_artifacts(character_id, record_id, artifact_type, created_at)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_continuity_artifacts_ref ON continuity_artifacts(character_id, record_id, artifact_type, ref_id)',
]

/**
 * Phase 4.3：领域扩展表 DDL（**懒建**）。
 *
 * 不在 store 创建时建表：4.3 之前创建的库没有这张表也应照常工作，且旧库升级不因
 * 多出一张表而改变「continuity* 表清单」（phase4-1 的表结构断言）。
 * 首次调用扩展 API 时执行一次（`IF NOT EXISTS` 幂等）。
 */
const EXTENSION_SCHEMA_SQL = [
  // 每个 (character_id, record_id) 只保存一份扩展快照，版本升级就地覆盖；
  // `domain_key` 存**调用方原始值**（未知域降级时不改写，可回溯）；
  // `unknown` 标记该域不在注册表中（受控降级），`data_json` 必须已通过注入的校验器。
  // 领域扩展只补充业务字段，不复制核心正文（title/summary 仍在 continuity_records）。
  `CREATE TABLE IF NOT EXISTS continuity_extension_data (
     character_id TEXT NOT NULL,
     record_id TEXT NOT NULL,
     domain_key TEXT NOT NULL DEFAULT 'general_event',
     schema_version INTEGER NOT NULL DEFAULT 1,
     data_json TEXT NOT NULL DEFAULT '{}',
     status TEXT NOT NULL DEFAULT 'valid',
     unknown INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE(character_id, record_id)
   )`,
  // v3.9.8（任务书 P1-03）：扩展快照每次更新前保存不可变历史副本。
  `CREATE TABLE IF NOT EXISTS continuity_extension_history (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     character_id TEXT NOT NULL,
     record_id TEXT NOT NULL,
     domain_key TEXT NOT NULL,
     schema_version INTEGER NOT NULL,
     data_json TEXT NOT NULL,
     status TEXT NOT NULL,
     unknown INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     archived_at TEXT NOT NULL,
     reason TEXT NOT NULL DEFAULT 'superseded'
   )`,
  'CREATE INDEX IF NOT EXISTS idx_continuity_extension_domain ON continuity_extension_data(character_id, domain_key, updated_at DESC)',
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

/** 内容指纹：用于知识/审计事件的幂等键与去重，避免同一轮多条知识互相吞掉。 */
const fingerprint = (value) =>
  createHash('sha1')
    .update(String(value ?? ''))
    .digest('hex')
    .slice(0, 16)

const normalizeKnowledgeType = (value) => (KNOWLEDGE_TYPES.includes(value) ? value : 'note')
const normalizeKnowledgeStatus = (value) => (KNOWLEDGE_STATUSES.includes(value) ? value : 'active')
const normalizeDecisionStatus = (value) => (DECISION_STATUSES.includes(value) ? value : 'proposed')
const normalizeActionStatus = (value) => (ACTION_STATUSES.includes(value) ? value : 'pending')
const normalizeArtifactType = (value) => (ARTIFACT_TYPES.includes(value) ? value : 'other')

/**
 * 归一化扩展数据的 schema 版本：`1` / `'1'` → 1，其它（含 0 / 小数 / 字符串）→ `null`。
 * 与 `domain-registry.js` 的 `toSchemaVersion` 保持同一语义（两个模块都不复制对方的实现）。
 */
function toSchemaVersion(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^[0-9]+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return parsed > 0 ? parsed : null
  }
  return null
}

/** 键序稳定的 JSON 视图：`{b:1,a:2}` 与 `{a:2,b:1}` 视为同一份扩展数据（幂等判定用）。 */
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key])
    return out
  }
  return value
}

/**
 * 把扩展数据序列化为可入库的 JSON 文本；不可序列化（循环引用 / BigInt 等）返回 `null`。
 * 这是存储层的最后一道保底：即使没有注入校验器，也不能把不可序列化的对象写进库。
 */
function stableJson(value) {
  try {
    const text = JSON.stringify(stableValue(value))
    return typeof text === 'string' ? text : null
  } catch {
    return null
  }
}

const normalizeExtensionStatus = (value) => (EXTENSION_STATUSES.includes(value) ? value : null)

/**
 * 事项连续性存取（只碰数据库）。
 *
 * @param {{
 *   db: import('node:sqlite').DatabaseSync,
 *   log?: Function,
 *   now?: () => string,
 *   domainRegistry?: { validateExtension?: Function, has?: Function },
 * }} input
 *   `domainRegistry` 可选（Phase 4.3）：提供 `validateExtension` 时，扩展数据必须先校验再落库；
 *   只提供 `has` 时用于 `createRecord` 的领域标签校验；两者都缺失是合法的降级配置。
 */
export function createContinuityStore({
  db,
  log,
  now = () => new Date().toISOString(),
  domainRegistry,
} = {}) {
  for (const sql of CONTINUITY_SCHEMA_SQL) db.exec(sql)

  // Phase 4.3：领域注册表是**可选**依赖（鸭子类型）。缺失/不完整时降级为
  // 「不校验、按 DOMAIN_KEYS 白名单判域」，不让核心存储因未接线而不可用。
  const extensionValidator =
    typeof domainRegistry?.validateExtension === 'function' ? domainRegistry.validateExtension : null
  const registryHasDomain = typeof domainRegistry?.has === 'function' ? domainRegistry.has : null
  // v3.8.1（P4V-02/P4V-12）：领域生命周期与 recordType 白名单同样是可选依赖。
  const registryValidateStatus =
    typeof domainRegistry?.validateStatus === 'function' ? domainRegistry.validateStatus : null
  const registryCanTransition =
    typeof domainRegistry?.canTransition === 'function' ? domainRegistry.canTransition : null
  const registrySupportsRecordType =
    typeof domainRegistry?.supportsRecordType === 'function' ? domainRegistry.supportsRecordType : null
  const registryGetDomain = typeof domainRegistry?.get === 'function' ? domainRegistry.get : null
  if (domainRegistry !== undefined && domainRegistry !== null && extensionValidator === null) {
    log?.('continuity-extension-registry-incomplete', { hasValidateExtension: false })
  }

  /**
   * 可选表（Phase 2 的 entities / episodes）缺失时降级为「没有关联证据」，
   * 不让 store 创建整体失败（§10.5 的受控降级承诺；旧库/独立诊断库可能没有 Phase 2 表）。
   */
  function prepareOptional(sql) {
    try {
      return db.prepare(sql)
    } catch (error) {
      log?.('continuity-prepare-skipped', { message: error?.message ?? String(error) })
      return null
    }
  }

  // v3.5.2（P4-08）：旧库补列。只做「加列」这一种无损迁移，失败只记日志、不阻塞 store。
  for (const [table, column, definition] of [['continuity_records', 'raw_domain_key', 'TEXT']]) {
    try {
      const columns = db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => row.name)
      if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    } catch (error) {
      log?.('continuity-migrate-failed', { table, column, message: error?.message ?? String(error) })
    }
  }

  const selectRecord = db.prepare('SELECT * FROM continuity_records WHERE record_id = ? AND character_id = ?')
  const selectRecordBySource = db.prepare(
    'SELECT * FROM continuity_records WHERE character_id = ? AND source_turn_id = ? AND title = ? LIMIT 1',
  )
  const insertRecord = db.prepare(
    `INSERT OR IGNORE INTO continuity_records(
       record_id, character_id, domain_key, raw_domain_key, record_type, title, description, summary, status, priority,
       started_at, due_at, completed_at, version, source_session_id, source_turn_id, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
  )
  const updateStatusStmt = db.prepare(
    `UPDATE continuity_records
        SET status = ?, completed_at = ?, version = version + 1, updated_at = ?
      WHERE record_id = ? AND character_id = ?`,
  )
  // v3.5.2（P4-07）：摘要重建入口。只改派生字段 summary，不动 title/description/created_at。
  const updateSummaryStmt = db.prepare(
    `UPDATE continuity_records
        SET summary = ?, version = version + 1, updated_at = ?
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
  const selectEntityOwner = prepareOptional('SELECT id FROM entities WHERE id = ? AND character_id = ?')

  const insertRecordEpisode = db.prepare(
    `INSERT OR IGNORE INTO continuity_record_episodes(character_id, record_id, episode_id, link_type, created_at)
     VALUES(?, ?, ?, ?, ?)`,
  )
  const selectRecordEpisodes = db.prepare(
    `SELECT * FROM continuity_record_episodes
      WHERE character_id = ? AND record_id = ?
      ORDER BY created_at ASC, rowid ASC`,
  )
  const selectEpisodeOwner = prepareOptional('SELECT id FROM episodes WHERE id = ? AND character_id = ?')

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
      WHERE character_id = ? AND record_id = ? AND event_type = ? AND ref_id IS ? AND source_turn_id = ?
      LIMIT 1`,
  )
  const selectTimeline = db.prepare(
    `SELECT * FROM continuity_timeline
      WHERE character_id = ? AND record_id = ?
      ORDER BY at ASC, rowid ASC LIMIT ?`,
  )

  // Phase 4.2：结构化知识。`content_hash` 参与幂等键：同一轮同类型不同内容可并存。
  const insertKnowledge = db.prepare(
    `INSERT OR IGNORE INTO continuity_knowledge(
       knowledge_id, character_id, record_id, knowledge_type, content, status, confidence, source,
       ref_type, ref_id, content_hash, source_turn_id, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectKnowledgeById = db.prepare(
    'SELECT * FROM continuity_knowledge WHERE knowledge_id = ? AND character_id = ?',
  )
  const findKnowledgeByTurn = db.prepare(
    `SELECT * FROM continuity_knowledge
      WHERE character_id = ? AND record_id = ? AND knowledge_type = ? AND content_hash = ? AND source_turn_id = ?
      LIMIT 1`,
  )

  // Phase 4.2：决策（旧决策不删除，只改状态并保留 supersedes 链）。
  const insertDecision = db.prepare(
    `INSERT OR IGNORE INTO continuity_decisions(
       decision_id, character_id, record_id, title, rationale, status, confidence, source,
       supersedes_decision_id, source_turn_id, decided_at, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectDecisionById = db.prepare(
    'SELECT * FROM continuity_decisions WHERE decision_id = ? AND character_id = ?',
  )
  const findDecisionByTurn = db.prepare(
    `SELECT * FROM continuity_decisions
      WHERE character_id = ? AND record_id = ? AND source_turn_id = ? AND title = ?
      LIMIT 1`,
  )
  const updateDecisionStatusStmt = db.prepare(
    `UPDATE continuity_decisions
        SET status = ?, decided_at = ?, updated_at = ?
      WHERE decision_id = ? AND character_id = ?`,
  )

  // Phase 4.2：Action（行动/任务）状态机。
  const insertAction = db.prepare(
    `INSERT OR IGNORE INTO continuity_actions(
       action_id, character_id, record_id, title, detail, status, priority, owner, due_at,
       completed_at, source, source_turn_id, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
  )
  const selectActionById = db.prepare('SELECT * FROM continuity_actions WHERE action_id = ? AND character_id = ?')
  const findActionByTurn = db.prepare(
    `SELECT * FROM continuity_actions
      WHERE character_id = ? AND record_id = ? AND source_turn_id = ? AND title = ?
      LIMIT 1`,
  )
  const updateActionStatusStmt = db.prepare(
    `UPDATE continuity_actions
        SET status = ?, completed_at = ?, updated_at = ?
      WHERE action_id = ? AND character_id = ?`,
  )

  // Phase 4.2：Artifact 只存引用（ref_type/ref_id），不复制内容本身。
  const insertArtifact = db.prepare(
    `INSERT OR IGNORE INTO continuity_artifacts(
       artifact_id, character_id, record_id, artifact_type, title, ref_type, ref_id,
       description, source, source_turn_id, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectArtifactById = db.prepare(
    'SELECT * FROM continuity_artifacts WHERE artifact_id = ? AND character_id = ?',
  )
  const findArtifactByRef = db.prepare(
    `SELECT * FROM continuity_artifacts
      WHERE character_id = ? AND record_id = ? AND artifact_type = ? AND ref_id = ?
      LIMIT 1`,
  )

  // Phase 4.3：领域扩展数据（懒建表 + 懒准备语句）。
  // 首次调用扩展 API 时才建表并准备语句；建表失败受控降级为「没有扩展能力」，
  // 只在日志里留 `continuity-extension-schema-failed`，不阻塞核心 store。
  let extensionStatements = null
  function getExtensionStatements() {
    if (extensionStatements !== null) return extensionStatements
    try {
      for (const sql of EXTENSION_SCHEMA_SQL) db.exec(sql)
      extensionStatements = {
        insert: db.prepare(
          `INSERT OR IGNORE INTO continuity_extension_data(
             character_id, record_id, domain_key, schema_version, data_json, status, unknown, created_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ),
        select: db.prepare(
          'SELECT * FROM continuity_extension_data WHERE character_id = ? AND record_id = ?',
        ),
        update: db.prepare(
          `UPDATE continuity_extension_data
              SET domain_key = ?, schema_version = ?, data_json = ?, status = ?, unknown = ?, updated_at = ?
            WHERE character_id = ? AND record_id = ?`,
        ),
        archive: db.prepare(
          `INSERT INTO continuity_extension_history(
             character_id, record_id, domain_key, schema_version, data_json, status, unknown,
             created_at, updated_at, archived_at, reason)
           SELECT character_id, record_id, domain_key, schema_version, data_json, status, unknown,
                  created_at, updated_at, ?, ?
             FROM continuity_extension_data WHERE character_id = ? AND record_id = ?`,
        ),
      }
      return extensionStatements
    } catch (error) {
      log?.('continuity-extension-schema-failed', { message: error?.message ?? String(error) })
      return null
    }
  }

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
      // v3.5.2（P4-08）：原始领域（未知领域降级为 general_event 时仍可回溯）。
      rawDomainKey: row.raw_domain_key ?? row.domain_key,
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

  function rowToKnowledge(row) {
    if (!row) return null
    return {
      knowledgeId: row.knowledge_id,
      characterId: row.character_id,
      recordId: row.record_id,
      knowledgeType: row.knowledge_type,
      content: row.content,
      status: row.status,
      confidence: Number(row.confidence) || 0,
      source: row.source,
      refType: row.ref_type,
      refId: row.ref_id,
      sourceTurnId: row.source_turn_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function rowToDecision(row) {
    if (!row) return null
    return {
      decisionId: row.decision_id,
      characterId: row.character_id,
      recordId: row.record_id,
      title: row.title,
      rationale: row.rationale,
      status: row.status,
      confidence: Number(row.confidence) || 0,
      source: row.source,
      supersedesDecisionId: row.supersedes_decision_id,
      sourceTurnId: row.source_turn_id,
      decidedAt: row.decided_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function rowToAction(row) {
    if (!row) return null
    return {
      actionId: row.action_id,
      characterId: row.character_id,
      recordId: row.record_id,
      title: row.title,
      detail: row.detail,
      status: row.status,
      priority: Number(row.priority) || 0,
      owner: row.owner,
      dueAt: row.due_at,
      completedAt: row.completed_at,
      source: row.source,
      sourceTurnId: row.source_turn_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function rowToArtifact(row) {
    if (!row) return null
    return {
      artifactId: row.artifact_id,
      characterId: row.character_id,
      recordId: row.record_id,
      artifactType: row.artifact_type,
      title: row.title,
      refType: row.ref_type,
      refId: row.ref_id,
      description: row.description,
      source: row.source,
      sourceTurnId: row.source_turn_id,
      createdAt: row.created_at,
    }
  }

  /**
   * Phase 4.3：扩展数据视图。`domainKey` 是**原始值**（未知域不降级改写），
   * `unknown` 表示该域不在校验器注册表中；`dataJson` 解析失败受控降级为 `data: null`
   * + `dataBroken: true`，不抛异常。
   */
  function rowToExtension(row) {
    if (!row) return null
    let data = null
    let dataBroken = false
    try {
      data = JSON.parse(row.data_json)
    } catch (error) {
      dataBroken = true
      log?.('continuity-extension-parse-failed', {
        recordId: row.record_id,
        message: error?.message ?? String(error),
      })
    }
    return {
      characterId: row.character_id,
      recordId: row.record_id,
      domainKey: row.domain_key,
      schemaVersion: Number(row.schema_version) || 1,
      data,
      status: row.status,
      unknown: Number(row.unknown) === 1,
      dataBroken,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /** 实体是否属于该角色（跨角色不得关联；缺表时受控降级为 false）。 */
  function entityOwnedBy(entityId, characterId) {
    if (selectEntityOwner === null) return false
    try {
      return selectEntityOwner.get(entityId, characterId) !== undefined
    } catch (error) {
      log?.('continuity-entity-lookup-failed', { message: error?.message ?? String(error) })
      return false
    }
  }

  /** Episode 是否属于该角色（缺表时受控降级为 false）。 */
  function episodeOwnedBy(episodeId, characterId) {
    if (selectEpisodeOwner === null) return false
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
      return rowToTimeline(findTimelineByTurn.get(scope, record, type, cleanId(refId) || null, turnId))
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
    if (typeof status === 'string' && status.trim().length > 0) {
      where.push('status = ?')
      params.push(status.trim())
    }
    if (typeof domainKey === 'string' && domainKey.trim().length > 0) {
      where.push('domain_key = ?')
      params.push(domainKey.trim())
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
    recordType,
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

    // Phase 4.3：领域标签的有效性 = 内置白名单（DOMAIN_KEYS，向后兼容 medical 等标签）
    // 或注入的 domainRegistry 已注册该域。注册表只决定「标签是否保留」，
    // 不参与权限判断（§1「不让 domain_key 参与权限判断」）。
    // v3.5.2（P4-08）：降级只影响现行处理，原始领域值单独保留可回溯。
    const rawDomain = cleanId(domainKey) || 'general_event'
    let domain = normalizeDomain(rawDomain)
    if (domain === 'general_event' && rawDomain !== 'general_event' && registryHasDomain !== null) {
      try {
        if (registryHasDomain(rawDomain) === true) domain = rawDomain
      } catch (error) {
        log?.('continuity-domain-lookup-failed', {
          domainKey: rawDomain,
          message: error?.message ?? String(error),
        })
      }
    }
    if (domain !== rawDomain) {
      log?.('continuity-domain-unknown', { domainKey, characterId: scope, fallback: 'general_event' })
    }
    const at = now()
    const initialStatus = normalizeStatus(status)
    const numericPriority = Number.isFinite(Number(priority)) ? Math.trunc(Number(priority)) : 0
    const requestedType = oneLine(recordType, 40)
    let cleanType = requestedType || 'topic'
    // v3.8.1（P4V-02）：领域的 recordType 白名单必须被消费，否则 declared 白名单是死配置。
    // - 显式传了不受支持的 recordType → 拒绝（返回 null），由调用方按受控降级处理；
    // - 未显式传（默认 topic）→ 退到该领域白名单的第一项，避免默认值把写入挡死。
    if (registrySupportsRecordType !== null) {
      let support = null
      try {
        support = registrySupportsRecordType(domain, cleanType)
      } catch (error) {
        log?.('continuity-record-type-check-failed', {
          domainKey: domain,
          recordType: cleanType,
          message: error?.message ?? String(error),
        })
      }
      if (support !== null && support.supported === false) {
        if (requestedType.length > 0) {
          log?.('continuity-record-type-rejected', { domainKey: domain, recordType: cleanType })
          return null
        }
        const allowed = (() => {
          if (registryGetDomain === null) return []
          try {
            const view = registryGetDomain(domain)
            return Array.isArray(view?.supportedRecordTypes) ? view.supportedRecordTypes : []
          } catch {
            return []
          }
        })()
        cleanType = typeof allowed[0] === 'string' && allowed[0].length > 0 ? allowed[0] : 'topic'
        log?.('continuity-record-type-fallback', { domainKey: domain, recordType: cleanType })
      }
    }

    const wrote = withTx(() => {
      const result = insertRecord.run(
        id,
        scope,
        domain,
        rawDomain,
        cleanType,
        cleanTitle,
        oneLine(description, 4000),
        oneLine(summary, 1000),
        initialStatus,
        numericPriority,
        cleanId(startedAt) || at,
        cleanId(dueAt) || null,
        initialStatus === 'completed' ? at : null,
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
   * `completed` 写入 `completed_at`；`archived` 保留完成时间（§3 持久事实）；
   * 只有 re-open 回 `active` 才清空；每次真实变更 version+1 并写 timeline（含 actor/来源轮次）。
   */
  function updateStatus(recordId, nextStatus, { characterId, reason, actor, sourceTurnId } = {}) {
    const scope = cleanId(characterId)
    if (scope.length === 0) return { ok: false, reason: 'missing-character' }
    const record = getRecord(recordId, { characterId: scope })
    if (!record) return { ok: false, reason: 'not-found' }
    const target = cleanId(nextStatus)
    if (target.length === 0) return { ok: false, reason: 'invalid-status' }
    const targetIsCore = CONTINUITY_STATUSES.includes(target)
    // v3.8.1（P4V-12）：领域的附加状态（blocked / released / triaged …）必须能真正落到 Record。
    // 只有注入的注册表声明该状态属于该领域时才接受；否则仍是 invalid-status（fail-closed）。
    if (!targetIsCore) {
      if (registryValidateStatus === null) return { ok: false, reason: 'invalid-status' }
      let check = null
      try {
        // v3.8.8（S10）：未知域（domainKey 已降级为 general_event）不能借用 fallback 域的
        // 附加状态——按原始 rawDomainKey 校验，未知域只接受核心状态。
        check = registryValidateStatus(record.rawDomainKey ?? record.domainKey, target)
      } catch (error) {
        log?.('continuity-status-validate-failed', {
          recordId: record.recordId,
          status: target,
          message: error?.message ?? String(error),
        })
      }
      if (check === null || check.ok !== true) {
        return { ok: false, reason: 'invalid-status', errors: check?.errors ?? [] }
      }
    }
    if (record.status === target) {
      return { ok: true, record, changed: false }
    }
    const sourceIsCore = CONTINUITY_STATUSES.includes(record.status)
    if (sourceIsCore && targetIsCore) {
      const allowed = STATUS_TRANSITIONS[record.status] ?? []
      if (!allowed.includes(target)) {
        return { ok: false, reason: 'invalid-transition', from: record.status, to: target }
      }
    } else if (registryCanTransition !== null) {
      // 至少一侧是附加状态：核心 5 态之间的迁移仍以本模块为准（注册表返回 delegated），
      // 附加状态的迁移按领域声明判断；未声明时注册表不凭空禁止。
      let verdict = null
      try {
        verdict = registryCanTransition(record.domainKey, record.status, target)
      } catch (error) {
        log?.('continuity-status-transition-check-failed', {
          recordId: record.recordId,
          from: record.status,
          to: target,
          message: error?.message ?? String(error),
        })
      }
      if (verdict !== null && verdict.ok !== true) {
        return { ok: false, reason: 'invalid-transition', from: record.status, to: target, errors: verdict.errors ?? [] }
      }
    }
    const at = now()
    const turnId = cleanId(sourceTurnId) || null
    // v3.5.2（P4-04）：completed → archived 不得清空 completed_at；只有 re-open（→ active）清空。
    const completedAt = target === 'completed' ? at : target === 'active' ? null : record.completedAt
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
  function linkEntity(
    recordId,
    entityId,
    { characterId, role = 'subject', confidence = 0.5, source = 'rule', actor, sourceTurnId } = {},
  ) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    const entity = cleanId(entityId)
    if (scope.length === 0 || id.length === 0 || entity.length === 0) return false
    if (!getRecord(id, { characterId: scope })) return false
    if (!entityOwnedBy(entity, scope)) return false
    const at = now()
    const turnId = cleanId(sourceTurnId) || null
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
          actor: cleanId(actor) || 'system',
          sourceTurnId: turnId,
          at,
        })
      }
      return inserted
    })
    if (!wrote.ok) return false
    return wrote.result
  }

  /** 关联 Episode（幂等；Episode 与记录必须属于同一角色）。 */
  function linkEpisode(recordId, episodeId, { characterId, linkType = 'evidence', actor, sourceTurnId } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    const episode = cleanId(episodeId)
    if (scope.length === 0 || id.length === 0 || episode.length === 0) return false
    if (!getRecord(id, { characterId: scope })) return false
    if (!episodeOwnedBy(episode, scope)) return false
    const at = now()
    const turnId = cleanId(sourceTurnId) || null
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
          actor: cleanId(actor) || 'system',
          sourceTurnId: turnId,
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
  function addRelation(
    fromRecordId,
    toRecordId,
    { characterId, relationType = 'related', confidence = 0.5, note, actor, sourceTurnId } = {},
  ) {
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
    const turnId = cleanId(sourceTurnId) || null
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
        actor: cleanId(actor) || 'system',
        sourceTurnId: turnId,
        at,
      })
      // v3.5.2（P4-15）：被指向的记录也留下索引事件（区分方向），不复制正文。
      appendTimeline({
        characterId: scope,
        recordId: to,
        eventType: 'relation_received',
        summary: oneLine(`${from} ${type} ${to}`, 200),
        refType: 'record',
        refId: from,
        actor: cleanId(actor) || 'system',
        sourceTurnId: turnId,
        at,
      })
      return rowToRelation(selectRelation.get(relationId, scope))
    })
    if (!wrote.ok) return null
    return wrote.result ?? rowToRelation(findRelation.get(scope, from, to, type))
  }

  /**
   * 记录相关的全部事项关系（from 或 to 命中该记录）。
   * v3.5.2（P4-11）：返回方向（`direction: 'outgoing' | 'incoming'`），便于服务面区分。
   */
  function listRelations(recordId, { characterId, relationType } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return []
    const type = cleanId(relationType)
    return selectRelations
      .all(scope, id, id)
      .filter((row) => type.length === 0 || row.relation_type === type)
      .map((row) => ({
        ...rowToRelation(row),
        direction: row.from_record_id === id ? 'outgoing' : 'incoming',
      }))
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

  /**
   * v3.5.2（P4-07）：重建/更新摘要。摘要为派生字段（§3）：
   * - 只改 `summary`，不动 title/description/domain_key/created_at，原始记录不被覆盖；
   * - 版本递增，可传 `expectedVersion` 做乐观并发控制（不一致 → `version-conflict`）；
   * - 同摘要调用是 no-op（不涨版本、不写事件）；
   * - 每次真实更新写一条 `summary_updated` 时间线事件（含 actor / 来源轮次）。
   */
  function updateSummary(recordId, summary, { characterId, expectedVersion, reason, actor, sourceTurnId } = {}) {
    const scope = cleanId(characterId)
    if (scope.length === 0) return { ok: false, reason: 'missing-character' }
    const record = getRecord(recordId, { characterId: scope })
    if (!record) return { ok: false, reason: 'not-found' }
    if (expectedVersion !== undefined && expectedVersion !== null && Number(expectedVersion) !== record.version) {
      return {
        ok: false,
        reason: 'version-conflict',
        expectedVersion: Number(expectedVersion),
        actualVersion: record.version,
      }
    }
    const next = oneLine(summary, 1000)
    if (next === record.summary) return { ok: true, record, changed: false }
    const at = now()
    const turnId = cleanId(sourceTurnId) || null
    const nextVersion = record.version + 1
    const wrote = withTx(() => {
      updateSummaryStmt.run(next, at, record.recordId, scope)
      appendTimeline({
        characterId: scope,
        recordId: record.recordId,
        eventType: 'summary_updated',
        summary: oneLine(`摘要 v${record.version} → v${nextVersion}${reason ? ` (${reason})` : ''}`, 200),
        refType: 'summary',
        refId: `v${nextVersion}`,
        actor: cleanId(actor) || 'system',
        sourceTurnId: turnId,
        at,
      })
      return true
    })
    if (!wrote.ok) return { ok: false, reason: 'write-failed' }
    log?.('continuity-summary-updated', {
      recordId: record.recordId,
      characterId: scope,
      fromVersion: record.version,
      toVersion: nextVersion,
    })
    return {
      ok: true,
      record: getRecord(record.recordId, { characterId: scope }),
      changed: true,
      previousSummary: record.summary,
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 4.2：Structured Knowledge / Decision / Action / Artifact
  // 只引用（record_id + 可选 ref_type/ref_id），不复制 Phase 3 观察/观点正文；
  // 每类写入都带 character_id 与可选 source_turn_id 幂等键 + 时间线审计。
  // ---------------------------------------------------------------------------

  function getKnowledge(knowledgeId, { characterId } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(knowledgeId)
    if (scope.length === 0 || id.length === 0) return null
    return rowToKnowledge(selectKnowledgeById.get(id, scope))
  }

  /**
   * 追加事项级知识（§6）。幂等键：同角色 + 同记录 + 同类型 + 同内容 + 同来源轮次；
   * 同一轮同类但内容不同可以并存（不静默丢弃）。假设（assumption）不会自动变成事实。
   */
  function addKnowledge({
    characterId,
    recordId,
    knowledgeType = 'note',
    content,
    status = 'active',
    confidence = 0.5,
    source = 'rule',
    refType,
    refId,
    sourceTurnId,
    actor,
  } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return null
    if (!getRecord(id, { characterId: scope })) return null
    const text = oneLine(content, 2000)
    if (text.length === 0) return null
    const type = normalizeKnowledgeType(knowledgeType)
    if (type !== knowledgeType) {
      log?.('continuity-knowledge-type-unknown', { knowledgeType, fallback: 'note', recordId: id })
    }
    const state = normalizeKnowledgeStatus(status)
    if (state !== status) {
      log?.('continuity-knowledge-status-unknown', { status, fallback: 'active', recordId: id })
    }
    const hash = fingerprint(text)
    const turnId = cleanId(sourceTurnId) || null
    if (turnId !== null) {
      const existing = rowToKnowledge(findKnowledgeByTurn.get(scope, id, type, hash, turnId))
      if (existing) return existing
    }
    const knowledgeId = shortId('crk')
    const at = now()
    const wrote = withTx(() => {
      const result = insertKnowledge.run(
        knowledgeId,
        scope,
        id,
        type,
        text,
        state,
        clamp01(confidence, 0.5),
        oneLine(source, 40) || 'rule',
        cleanId(refType) || null,
        cleanId(refId) || null,
        hash,
        turnId,
        at,
        at,
      )
      if (Number(result.changes) === 0) return null
      touchRecord.run(at, id, scope)
      appendTimeline({
        characterId: scope,
        recordId: id,
        eventType: 'knowledge_added',
        summary: oneLine(`${type}: ${text}`, 200),
        refType: 'knowledge',
        refId: knowledgeId,
        actor: cleanId(actor) || 'system',
        sourceTurnId: turnId,
        at,
      })
      return rowToKnowledge(selectKnowledgeById.get(knowledgeId, scope))
    })
    if (!wrote.ok) return null
    return wrote.result
  }

  /** 事项知识列表（按写入顺序；可按类型/状态过滤）。 */
  function listKnowledge(recordId, { characterId, knowledgeType, status, limit = 100 } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return []
    const where = ['character_id = ?', 'record_id = ?']
    const params = [scope, id]
    // 过滤条件「非空即生效」：不静默忽略未知值（否则调用方以为过滤了、实际拿到全量）。
    if (typeof knowledgeType === 'string' && knowledgeType.trim().length > 0) {
      where.push('knowledge_type = ?')
      params.push(knowledgeType.trim())
    }
    if (typeof status === 'string' && status.trim().length > 0) {
      where.push('status = ?')
      params.push(status.trim())
    }
    const capped = Math.min(200, Math.max(1, Number(limit) || 100))
    return db
      .prepare(
        `SELECT * FROM continuity_knowledge WHERE ${where.join(' AND ')}
          ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(...params, capped)
      .map(rowToKnowledge)
      .filter(Boolean)
  }

  function getDecision(decisionId, { characterId } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(decisionId)
    if (scope.length === 0 || id.length === 0) return null
    return rowToDecision(selectDecisionById.get(id, scope))
  }

  /**
   * 记录决策（§6）。决策独立表，旧决策不删除：
   * 传 `supersedesDecisionId` 时旧决策被标 `superseded`（保留行与历史），新决策记录替代链。
   * 幂等键：同角色 + 同记录 + 同来源轮次 + 同标题。
   */
  function createDecision({
    characterId,
    recordId,
    title,
    rationale = '',
    status = 'proposed',
    confidence = 0.5,
    source = 'rule',
    supersedesDecisionId,
    sourceTurnId,
    actor,
  } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return null
    if (!getRecord(id, { characterId: scope })) return null
    const cleanTitle = oneLine(title, 200)
    if (cleanTitle.length === 0) return null
    const initialStatus = normalizeDecisionStatus(status)
    if (initialStatus !== status) {
      log?.('continuity-decision-status-unknown', { status, fallback: 'proposed', recordId: id })
    }
    const turnId = cleanId(sourceTurnId) || null
    if (turnId !== null) {
      const existing = rowToDecision(findDecisionByTurn.get(scope, id, turnId, cleanTitle))
      if (existing) return existing
    }
    const supersedesId = cleanId(supersedesDecisionId) || null
    let superseded = null
    if (supersedesId !== null) {
      superseded = getDecision(supersedesId, { characterId: scope })
      if (!superseded || superseded.recordId !== id) {
        log?.('continuity-decision-supersede-rejected', { recordId: id, supersedesDecisionId: supersedesId })
        return null
      }
    }
    const at = now()
    const decisionId = shortId('crd')
    const decidedAt = initialStatus === 'proposed' ? null : at
    const wrote = withTx(() => {
      const result = insertDecision.run(
        decisionId,
        scope,
        id,
        cleanTitle,
        oneLine(rationale, 2000),
        initialStatus,
        clamp01(confidence, 0.5),
        oneLine(source, 40) || 'rule',
        supersedesId,
        turnId,
        decidedAt,
        at,
        at,
      )
      if (Number(result.changes) === 0) return null
      touchRecord.run(at, id, scope)
      if (superseded) {
        updateDecisionStatusStmt.run('superseded', at, at, superseded.decisionId, scope)
        appendTimeline({
          characterId: scope,
          recordId: id,
          eventType: 'decision_superseded',
          summary: oneLine(`${superseded.decisionId} ← ${decisionId}`, 200),
          refType: 'decision',
          refId: superseded.decisionId,
          actor: cleanId(actor) || 'system',
          sourceTurnId: turnId,
          at,
        })
      }
      appendTimeline({
        characterId: scope,
        recordId: id,
        eventType: 'decision_created',
        summary: oneLine(`${cleanTitle} (${initialStatus})`, 200),
        refType: 'decision',
        refId: decisionId,
        actor: cleanId(actor) || 'system',
        sourceTurnId: turnId,
        at,
      })
      return rowToDecision(selectDecisionById.get(decisionId, scope))
    })
    if (!wrote.ok) return null
    return wrote.result
  }

  /** 决策状态流转（旧决策不删除；非法迁移返回 `invalid-transition`）。 */
  function updateDecisionStatus(
    decisionId,
    nextStatus,
    { characterId, reason, actor, sourceTurnId } = {},
  ) {
    const scope = cleanId(characterId)
    if (scope.length === 0) return { ok: false, reason: 'missing-character' }
    const decision = getDecision(decisionId, { characterId: scope })
    if (!decision) return { ok: false, reason: 'not-found' }
    const target = cleanId(nextStatus)
    if (!DECISION_STATUSES.includes(target)) return { ok: false, reason: 'invalid-status' }
    if (decision.status === target) return { ok: true, decision, changed: false }
    const allowed = DECISION_TRANSITIONS[decision.status] ?? []
    if (!allowed.includes(target)) {
      return { ok: false, reason: 'invalid-transition', from: decision.status, to: target }
    }
    const at = now()
    const turnId = cleanId(sourceTurnId) || null
    const decidedAt = target === 'proposed' ? null : at
    const wrote = withTx(() => {
      updateDecisionStatusStmt.run(target, decidedAt, at, decision.decisionId, scope)
      appendTimeline({
        characterId: scope,
        recordId: decision.recordId,
        eventType: 'decision_status_changed',
        summary: oneLine(`${decision.status} → ${target}${reason ? ` (${reason})` : ''}`, 200),
        refType: 'decision',
        // 同轮多次状态变更也要各自留审计：ref_id 用 `决策id#状态`。
        refId: `${decision.decisionId}#${target}`,
        actor: cleanId(actor) || 'system',
        sourceTurnId: turnId,
        at,
      })
      return true
    })
    if (!wrote.ok) return { ok: false, reason: 'write-failed' }
    return {
      ok: true,
      decision: getDecision(decision.decisionId, { characterId: scope }),
      changed: true,
    }
  }

  /** 事项决策列表（按写入顺序；可按状态过滤）。 */
  function listDecisions(recordId, { characterId, status, limit = 100 } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return []
    const where = ['character_id = ?', 'record_id = ?']
    const params = [scope, id]
    if (typeof status === 'string' && status.trim().length > 0) {
      where.push('status = ?')
      params.push(status.trim())
    }
    const capped = Math.min(200, Math.max(1, Number(limit) || 100))
    return db
      .prepare(
        `SELECT * FROM continuity_decisions WHERE ${where.join(' AND ')}
          ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(...params, capped)
      .map(rowToDecision)
      .filter(Boolean)
  }

  function getAction(actionId, { characterId } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(actionId)
    if (scope.length === 0 || id.length === 0) return null
    return rowToAction(selectActionById.get(id, scope))
  }

  /**
   * 记录行动/任务（§2 Action）。幂等键：同角色 + 同记录 + 同来源轮次 + 同标题。
   */
  function createAction({
    characterId,
    recordId,
    title,
    detail = '',
    status = 'pending',
    priority = 0,
    owner,
    dueAt,
    source = 'rule',
    sourceTurnId,
    actor,
  } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return null
    if (!getRecord(id, { characterId: scope })) return null
    const cleanTitle = oneLine(title, 200)
    if (cleanTitle.length === 0) return null
    const initialStatus = normalizeActionStatus(status)
    if (initialStatus !== status) {
      log?.('continuity-action-status-unknown', { status, fallback: 'pending', recordId: id })
    }
    const turnId = cleanId(sourceTurnId) || null
    if (turnId !== null) {
      const existing = rowToAction(findActionByTurn.get(scope, id, turnId, cleanTitle))
      if (existing) return existing
    }
    const at = now()
    const actionId = shortId('cra')
    const numericPriority = Number.isFinite(Number(priority)) ? Math.trunc(Number(priority)) : 0
    const wrote = withTx(() => {
      const result = insertAction.run(
        actionId,
        scope,
        id,
        cleanTitle,
        oneLine(detail, 2000),
        initialStatus,
        numericPriority,
        cleanId(owner) || null,
        cleanId(dueAt) || null,
        oneLine(source, 40) || 'rule',
        turnId,
        at,
        at,
      )
      if (Number(result.changes) === 0) return null
      if (initialStatus === 'completed') {
        updateActionStatusStmt.run('completed', at, at, actionId, scope)
      }
      touchRecord.run(at, id, scope)
      appendTimeline({
        characterId: scope,
        recordId: id,
        eventType: 'action_created',
        summary: oneLine(`${cleanTitle} (${initialStatus})`, 200),
        refType: 'action',
        refId: actionId,
        actor: cleanId(actor) || 'system',
        sourceTurnId: turnId,
        at,
      })
      return rowToAction(selectActionById.get(actionId, scope))
    })
    if (!wrote.ok) return null
    return wrote.result
  }

  /**
   * Action 状态流转：`completed` 写 `completed_at`；re-open（→ pending / in_progress）清空；
   * 其它目标保留原完成时间（取消/阻塞不抹掉「曾经完成」的持久事实）。
   */
  function updateActionStatus(actionId, nextStatus, { characterId, reason, actor, sourceTurnId } = {}) {
    const scope = cleanId(characterId)
    if (scope.length === 0) return { ok: false, reason: 'missing-character' }
    const action = getAction(actionId, { characterId: scope })
    if (!action) return { ok: false, reason: 'not-found' }
    const target = cleanId(nextStatus)
    if (!ACTION_STATUSES.includes(target)) return { ok: false, reason: 'invalid-status' }
    if (action.status === target) return { ok: true, action, changed: false }
    const allowed = ACTION_TRANSITIONS[action.status] ?? []
    if (!allowed.includes(target)) {
      return { ok: false, reason: 'invalid-transition', from: action.status, to: target }
    }
    const at = now()
    const turnId = cleanId(sourceTurnId) || null
    const completedAt =
      target === 'completed' ? at : target === 'pending' || target === 'in_progress' ? null : action.completedAt
    const wrote = withTx(() => {
      updateActionStatusStmt.run(target, completedAt, at, action.actionId, scope)
      appendTimeline({
        characterId: scope,
        recordId: action.recordId,
        eventType: 'action_status_changed',
        summary: oneLine(`${action.status} → ${target}${reason ? ` (${reason})` : ''}`, 200),
        refType: 'action',
        refId: `${action.actionId}#${target}`,
        actor: cleanId(actor) || 'system',
        sourceTurnId: turnId,
        at,
      })
      return true
    })
    if (!wrote.ok) return { ok: false, reason: 'write-failed' }
    return { ok: true, action: getAction(action.actionId, { characterId: scope }), changed: true }
  }

  /** 事项 Action 列表（按写入顺序；可按状态过滤）。 */
  function listActions(recordId, { characterId, status, limit = 100 } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return []
    const where = ['character_id = ?', 'record_id = ?']
    const params = [scope, id]
    if (typeof status === 'string' && status.trim().length > 0) {
      where.push('status = ?')
      params.push(status.trim())
    }
    const capped = Math.min(200, Math.max(1, Number(limit) || 100))
    return db
      .prepare(
        `SELECT * FROM continuity_actions WHERE ${where.join(' AND ')}
          ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(...params, capped)
      .map(rowToAction)
      .filter(Boolean)
  }

  function getArtifact(artifactId, { characterId } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(artifactId)
    if (scope.length === 0 || id.length === 0) return null
    return rowToArtifact(selectArtifactById.get(id, scope))
  }

  /**
   * 记录成果/资料（§2 Artifact）：只存引用（`ref_type` + `ref_id`：路径 / URL / 实体 id）
   * 与简短说明，**不复制文件内容**。幂等键：同角色 + 同记录 + 同类型 + 同引用。
   */
  function addArtifact({
    characterId,
    recordId,
    artifactType = 'file',
    title,
    refType = 'path',
    refId,
    description = '',
    source = 'rule',
    sourceTurnId,
    actor,
  } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    const reference = cleanId(refId)
    if (scope.length === 0 || id.length === 0 || reference.length === 0) return null
    if (!getRecord(id, { characterId: scope })) return null
    const type = normalizeArtifactType(artifactType)
    if (type !== artifactType) {
      log?.('continuity-artifact-type-unknown', { artifactType, fallback: 'other', recordId: id })
    }
    const existing = rowToArtifact(findArtifactByRef.get(scope, id, type, reference))
    if (existing) return existing
    const cleanTitle = oneLine(title, 200) || reference.split(/[\\/]/u).pop() || reference
    const artifactId = shortId('craf')
    const at = now()
    const wrote = withTx(() => {
      const result = insertArtifact.run(
        artifactId,
        scope,
        id,
        type,
        cleanTitle,
        oneLine(refType, 40) || 'path',
        reference,
        oneLine(description, 500),
        oneLine(source, 40) || 'rule',
        cleanId(sourceTurnId) || null,
        at,
      )
      if (Number(result.changes) === 0) return null
      touchRecord.run(at, id, scope)
      appendTimeline({
        characterId: scope,
        recordId: id,
        eventType: 'artifact_added',
        summary: oneLine(`${type}: ${cleanTitle}`, 200),
        refType: 'artifact',
        refId: artifactId,
        actor: cleanId(actor) || 'system',
        sourceTurnId: cleanId(sourceTurnId) || null,
        at,
      })
      return rowToArtifact(selectArtifactById.get(artifactId, scope))
    })
    if (!wrote.ok) return null
    return wrote.result
  }

  /** 事项 Artifact 列表（按写入顺序；可按类型过滤）。 */
  function listArtifacts(recordId, { characterId, artifactType, limit = 100 } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return []
    const where = ['character_id = ?', 'record_id = ?']
    const params = [scope, id]
    if (typeof artifactType === 'string' && artifactType.trim().length > 0) {
      where.push('artifact_type = ?')
      params.push(artifactType.trim())
    }
    const capped = Math.min(200, Math.max(1, Number(limit) || 100))
    return db
      .prepare(
        `SELECT * FROM continuity_artifacts WHERE ${where.join(' AND ')}
          ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(...params, capped)
      .map(rowToArtifact)
      .filter(Boolean)
  }

  // ---------------------------------------------------------------------------
  // Phase 4.3：领域扩展数据（extension_data）
  // - 每个 (character_id, record_id) 一份快照，`UNIQUE` 保证不重复行；
  // - 必须带 character_id；记录不存在 / 跨角色一律 fail-closed（不落库、不回单角色）；
  // - 注入 domainRegistry 时先 `validateExtension` 再落库：非法数据拒绝且不写；
  // - 未知域保留调用方原始 `domain_key` 并标记 `unknown`，不阻塞核心记忆；
  // - 未注入校验器时降级为「接受但标记 unvalidated」，绝不伪装成合法数据。
  // ---------------------------------------------------------------------------

  /** 取回某事项的领域扩展（按角色边界；缺失 / 跨角色 / 缺角色 → `null`）。 */
  function getExtension(recordId, { characterId } = {}) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0 || id.length === 0) return null
    const statements = getExtensionStatements()
    if (statements === null) return null
    return rowToExtension(statements.select.get(scope, id))
  }

  /**
   * 写入 / 更新领域扩展数据。
   *
   * 版本语义（详见 `docs/PHASE4-continuity.md` §14）：
   * - 同版本 + 同数据 → 幂等，`changed: false`、不写库、不写审计；
   * - 同版本 + 不同数据 → 就地更新（`changed: true`）；
   * - 更高 `schemaVersion` → 接受并覆盖（领域校验器决定该版本是否已注册）；
   * - 更低 `schemaVersion` → 拒绝（`stale-schema-version`），不静默回退。
   *
   * @returns {{ ok: boolean, changed: boolean, extension: object|null, reason?: string, errors?: object[] }}
   */
  function upsertExtension(
    recordId,
    { domainKey, schemaVersion, data = {}, status, actor, sourceTurnId } = {},
    { characterId } = {},
  ) {
    const scope = cleanId(characterId)
    const id = cleanId(recordId)
    if (scope.length === 0) {
      return { ok: false, changed: false, extension: null, reason: 'missing-character' }
    }
    if (id.length === 0) {
      return { ok: false, changed: false, extension: null, reason: 'missing-record' }
    }
    const record = getRecord(id, { characterId: scope })
    if (!record) {
      return { ok: false, changed: false, extension: null, reason: 'not-found' }
    }
    const statements = getExtensionStatements()
    if (statements === null) {
      return { ok: false, changed: false, extension: null, reason: 'storage-unavailable' }
    }

    // 未显式给 domainKey 时跟随记录自身领域（记录领域已经过 createRecord 的白名单/降级处理）。
    const explicitDomainKey = cleanId(domainKey)
    // v3.8.1（P4V-09）：Record 是通用容器，扩展可以显式声明另一个领域的切片
    // （例如 `general_event` 记录先建、随后补一个 `software_project` 扩展）。
    // 不一致不再静默：返回值/审计摘要/日志都显式标记 `domainMismatch`，由调用方决定是否接受。
    const domainMismatch =
      explicitDomainKey.length > 0 &&
      explicitDomainKey !== record.domainKey &&
      explicitDomainKey !== (record.rawDomainKey ?? record.domainKey)
    const requestedDomainKey = explicitDomainKey || record.domainKey || 'general_event'
    if (domainMismatch) {
      log?.('continuity-extension-domain-mismatch', {
        recordId: id,
        recordDomainKey: record.domainKey,
        extensionDomainKey: requestedDomainKey,
      })
    }
    const version = toSchemaVersion(schemaVersion === undefined || schemaVersion === null ? 1 : schemaVersion)
    if (version === null) {
      return {
        ok: false,
        changed: false,
        extension: null,
        reason: 'invalid-schema-version',
        errors: [{ code: 'invalid-schema-version', message: 'schemaVersion 必须是正整数' }],
      }
    }
    const dataJson = stableJson(data)
    if (dataJson === null) {
      return {
        ok: false,
        changed: false,
        extension: null,
        reason: 'invalid-data',
        errors: [{ code: 'invalid-data', message: 'extension_data 必须可序列化为 JSON' }],
      }
    }

    // 版本回退检查**先于**领域校验：低版本数据无论是否合法都不得覆盖新版本，
    // 也不该被领域校验的 `schema-version-mismatch` 掩盖真实原因。
    const existing = rowToExtension(statements.select.get(scope, id))
    if (existing && existing.schemaVersion > version) {
      return {
        ok: false,
        changed: false,
        extension: existing,
        reason: 'stale-schema-version',
        expected: existing.schemaVersion,
        received: version,
      }
    }

    let unknown = false
    let validationStatus = null
    if (extensionValidator === null) {
      // 校验器缺失（store 未接 domainRegistry）：接受写入，但明确标记未校验并留日志，
      // 避免调用方误以为领域结构已被校验。
      log?.('continuity-extension-validator-missing', { recordId: id, domainKey: requestedDomainKey })
    } else {
      let validation
      try {
        validation = extensionValidator(requestedDomainKey, version, data)
      } catch (error) {
        log?.('continuity-extension-validator-threw', {
          recordId: id,
          domainKey: requestedDomainKey,
          message: error?.message ?? String(error),
        })
        return {
          ok: false,
          changed: false,
          extension: null,
          reason: 'validator-error',
          errors: [{ code: 'validator-threw', message: 'domainRegistry.validateExtension 抛错' }],
        }
      }
      if (!validation || validation.ok !== true) {
        const errors = Array.isArray(validation?.errors) ? validation.errors : []
        log?.('continuity-extension-invalid', {
          recordId: id,
          domainKey: requestedDomainKey,
          errors: errors.map((error) => error.code).slice(0, 10),
        })
        return { ok: false, changed: false, extension: null, reason: 'invalid-extension-data', errors }
      }
      unknown = validation.unknown === true || validation.known === false
      validationStatus = unknown ? 'unknown-domain' : 'valid'
    }

    // 显式 status 只在有校验器时透传；校验器缺失时固定 unvalidated（不伪装成合法数据）。
    const requestedStatus = normalizeExtensionStatus(status)
    if (status !== undefined && status !== null && requestedStatus === null) {
      log?.('continuity-extension-status-unknown', { status, recordId: id })
    }
    // v3.8.1（P4V-08）：未知领域的 fallback 数据永远是 unknown-domain，
    // 显式 status:'valid' 不能把它伪装成「已按领域 schema 校验通过」。
    const finalStatus =
      extensionValidator === null ? 'unvalidated' : unknown ? 'unknown-domain' : requestedStatus ?? validationStatus
    if (unknown && requestedStatus !== null && requestedStatus !== finalStatus) {
      log?.('continuity-extension-status-coerced', {
        recordId: id,
        domainKey: requestedDomainKey,
        requested: requestedStatus,
        applied: finalStatus,
      })
    }

    if (existing) {
      const sameVersion = existing.schemaVersion === version
      // 解析失败的旧数据（dataBroken）不算相同，让本次写入顺带修复。
      const sameData = !existing.dataBroken && stableJson(existing.data) === dataJson
      if (
        sameVersion &&
        sameData &&
        existing.domainKey === requestedDomainKey &&
        existing.status === finalStatus &&
        existing.unknown === unknown
      ) {
        return {
          ok: true,
          changed: false,
          extension: existing,
          validatorMissing: extensionValidator === null,
          domainMismatch,
        }
      }
    }

    const at = now()
    const turnId = cleanId(sourceTurnId) || null
    const wrote = withTx(() => {
      if (existing) {
        try {
          statements.archive.run(at, 'updated', scope, id)
        } catch (error) {
          log?.('continuity-extension-history-failed', { message: error?.message ?? String(error) })
        }
        statements.update.run(
          requestedDomainKey,
          version,
          dataJson,
          finalStatus,
          unknown ? 1 : 0,
          at,
          scope,
          id,
        )
      } else {
        const result = statements.insert.run(
          scope,
          id,
          requestedDomainKey,
          version,
          dataJson,
          finalStatus,
          unknown ? 1 : 0,
          at,
          at,
        )
        if (Number(result.changes) === 0) {
          // 并发下另一进程已插入同一 (character_id, record_id)：改走更新路径，保持幂等。
          try {
            statements.archive.run(at, 'updated', scope, id)
          } catch (error) {
            log?.('continuity-extension-history-failed', { message: error?.message ?? String(error) })
          }
          statements.update.run(
            requestedDomainKey,
            version,
            dataJson,
            finalStatus,
            unknown ? 1 : 0,
            at,
            scope,
            id,
          )
        }
      }
      touchRecord.run(at, id, scope)
      appendTimeline({
        characterId: scope,
        recordId: id,
        eventType: existing ? 'extension_updated' : 'extension_added',
        summary: oneLine(
          `${requestedDomainKey}@v${version}${unknown ? ' (unknown-domain)' : ''}${finalStatus === 'unvalidated' ? ' (unvalidated)' : ''}${domainMismatch ? ' (domain-mismatch)' : ''}`,
          200,
        ),
        refType: 'extension',
        // 同轮次可写多个不同领域/版本：ref_id 带域名与版本，重放同一事件仍只记一次。
        refId: `${requestedDomainKey}@v${version}`,
        actor: cleanId(actor) || 'system',
        sourceTurnId: turnId,
        at,
      })
      return true
    })
    if (!wrote.ok) {
      return { ok: false, changed: false, extension: existing, reason: 'write-failed' }
    }
    log?.('continuity-extension-upserted', {
      recordId: id,
      characterId: scope,
      domainKey: requestedDomainKey,
      schemaVersion: version,
      status: finalStatus,
      unknown,
      changed: existing !== null,
    })
    return {
      ok: true,
      changed: true,
      extension: getExtension(id, { characterId: scope }),
      validatorMissing: extensionValidator === null,
      domainMismatch,
    }
  }

  /**
   * v3.8.1（U3）：领域扩展数据的 schema 迁移器。
   *
   * 注册表把 `schemaVersion` 单调升级（`replace` 不允许回退）后，存量 extension_data
   * 仍是旧版本；读取方按新 schema 解析会失败。本入口把指定领域的旧版本存量数据
   * 一次性升级到目标版本：调用方提供纯函数 `migrate(data, fromVersion) -> object`，
   * 逐行校验通过后写回，并写 timeline 审计（`extension_migrated`）。
   *
   * - 幂等：已经是目标版本（或更高）的行直接跳过，重复调用不产生额外写入；
   * - fail-closed：迁移函数抛错 / 返回值非对象 / 迁移后不通过当前领域校验 → 该行不落库；
   * - 只改 `continuity_extension_data` 与 timeline，不触碰记录正文与权限。
   *
   * @param {{characterId?: string, domainKey?: string, toVersion?: number,
   *          migrate?: (data: object, fromVersion: number) => object,
   *          actor?: string, sourceTurnId?: string}} [input]
   * @returns {{ok: boolean, scanned: number, migrated: number, skipped: number, reason?: string, errors: object[]}}
   */
  function migrateExtensions({ characterId, domainKey, toVersion, migrate, actor, sourceTurnId } = {}) {
    const scope = cleanId(characterId)
    if (scope.length === 0) {
      return { ok: false, scanned: 0, migrated: 0, skipped: 0, reason: 'missing-character', errors: [] }
    }
    if (typeof migrate !== 'function') {
      return { ok: false, scanned: 0, migrated: 0, skipped: 0, reason: 'missing-migrator', errors: [] }
    }
    const version = toSchemaVersion(toVersion)
    if (version === null) {
      return { ok: false, scanned: 0, migrated: 0, skipped: 0, reason: 'invalid-schema-version', errors: [] }
    }
    const statements = getExtensionStatements()
    if (statements === null) {
      return { ok: false, scanned: 0, migrated: 0, skipped: 0, reason: 'storage-unavailable', errors: [] }
    }
    // v3.8.5（S8）：迁移结果必须经过领域校验；没有 registry 时 fail-closed，
    // 不允许把未校验的数据写回。
    if (extensionValidator === null) {
      return { ok: false, scanned: 0, migrated: 0, skipped: 0, reason: 'validator-missing', errors: [] }
    }
    const where = ['character_id = ?', 'schema_version < ?']
    const params = [scope, version]
    const targetDomain = cleanId(domainKey)
    if (targetDomain.length > 0) {
      where.push('domain_key = ?')
      params.push(targetDomain)
    }
    const rows = db
      .prepare(
        `SELECT * FROM continuity_extension_data WHERE ${where.join(' AND ')}
          ORDER BY record_id ASC, rowid ASC`,
      )
      .all(...params)
    const errors = []
    const at = now()
    const turnId = cleanId(sourceTurnId) || null
    let migrated = 0
    let skipped = 0
    for (const row of rows) {
      const existing = rowToExtension(row)
      if (existing === null || existing.dataBroken || existing.data === null) {
        skipped += 1
        continue
      }
      let nextData
      try {
        nextData = migrate(existing.data, existing.schemaVersion)
      } catch (error) {
        errors.push({
          recordId: existing.recordId,
          code: 'migrator-threw',
          message: error?.message ?? String(error),
        })
        continue
      }
      if (nextData === null || typeof nextData !== 'object' || Array.isArray(nextData)) {
        errors.push({ recordId: existing.recordId, code: 'invalid-migrated-data', message: 'migrate() 必须返回普通对象' })
        continue
      }
      const dataJson = stableJson(nextData)
      if (dataJson === null) {
        errors.push({ recordId: existing.recordId, code: 'invalid-migrated-data', message: '迁移结果不可序列化' })
        continue
      }
      let nextStatus = existing.status
      let nextUnknown = existing.unknown
      if (extensionValidator !== null) {
        let validation = null
        try {
          validation = extensionValidator(existing.domainKey, version, nextData)
        } catch (error) {
          errors.push({
            recordId: existing.recordId,
            code: 'validator-threw',
            message: error?.message ?? String(error),
          })
          continue
        }
        if (!validation || validation.ok !== true) {
          errors.push({
            recordId: existing.recordId,
            code: 'migration-validation-failed',
            errors: Array.isArray(validation?.errors) ? validation.errors : [],
          })
          continue
        }
        nextUnknown = validation.unknown === true || validation.known === false
        nextStatus = nextUnknown ? 'unknown-domain' : 'valid'
      }
      const wrote = withTx(() => {
        try {
          statements.archive.run(at, 'migrated', scope, existing.recordId)
        } catch (error) {
          log?.('continuity-extension-history-failed', { message: error?.message ?? String(error) })
        }
        statements.update.run(
          existing.domainKey,
          version,
          dataJson,
          nextStatus,
          nextUnknown ? 1 : 0,
          at,
          scope,
          existing.recordId,
        )
        touchRecord.run(at, existing.recordId, scope)
        appendTimeline({
          characterId: scope,
          recordId: existing.recordId,
          eventType: 'extension_migrated',
          summary: oneLine(`${existing.domainKey}@v${existing.schemaVersion} → v${version}`, 200),
          refType: 'extension',
          refId: `${existing.domainKey}@v${version}`,
          actor: cleanId(actor) || 'system',
          sourceTurnId: turnId,
          at,
        })
        return true
      })
      if (!wrote.ok) {
        errors.push({ recordId: existing.recordId, code: 'write-failed' })
        continue
      }
      migrated += 1
    }
    log?.('continuity-extension-migrated', {
      characterId: scope,
      domainKey: targetDomain || null,
      toVersion: version,
      scanned: rows.length,
      migrated,
      skipped,
    })
    return { ok: errors.length === 0, scanned: rows.length, migrated, skipped, errors }
  }

  /**
   * 列出某角色的领域扩展（默认按 `updated_at DESC`）。
   * 过滤条件「非空即生效」：未知 `status` / `domainKey` 返回空列表而不是静默忽略。
   */
  function listExtensions({ characterId, recordId, domainKey, status, unknown, limit = 100 } = {}) {
    const scope = cleanId(characterId)
    if (scope.length === 0) return []
    if (getExtensionStatements() === null) return []
    const where = ['character_id = ?']
    const params = [scope]
    const id = cleanId(recordId)
    if (id.length > 0) {
      where.push('record_id = ?')
      params.push(id)
    }
    if (typeof domainKey === 'string' && domainKey.trim().length > 0) {
      where.push('domain_key = ?')
      params.push(domainKey.trim())
    }
    if (typeof status === 'string' && status.trim().length > 0) {
      where.push('status = ?')
      params.push(status.trim())
    }
    if (unknown === true) where.push('unknown = 1')
    if (unknown === false) where.push('unknown = 0')
    const capped = Math.min(200, Math.max(1, Number(limit) || 100))
    return db
      .prepare(
        `SELECT * FROM continuity_extension_data WHERE ${where.join(' AND ')}
          ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, capped)
      .map(rowToExtension)
      .filter(Boolean)
  }

  return {
    createRecord,
    getRecord,
    listRecords,
    updateStatus,
    updateSummary,
    linkEntity,
    linkEpisode,
    addRelation,
    listTimeline,
    addTimelineEvent,
    listEntities,
    listEpisodes,
    listRelations,
    addKnowledge,
    listKnowledge,
    getKnowledge,
    createDecision,
    getDecision,
    updateDecisionStatus,
    listDecisions,
    createAction,
    getAction,
    updateActionStatus,
    listActions,
    addArtifact,
    getArtifact,
    listArtifacts,
    upsertExtension,
    // 语义化别名（任务口径）：先校验再落库 —— 与 upsertExtension 完全等价。
    validateAndStoreExtension: upsertExtension,
    // v3.8.1（U3）：领域扩展 schema 迁移器（旧版本存量数据升级到目标版本）。
    migrateExtensions,
    getExtension,
    listExtensions,
  }
}
