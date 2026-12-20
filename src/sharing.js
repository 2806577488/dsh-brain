/**
 * Phase 3.3：跨角色授权与共享知识。
 *
 * 授权与普通检索分离：只有明确授权、未撤销、未过期、资源匹配的 grant 才能交付；
 * 接收角色获得独立的 shared_knowledge 记录，不直接读取源角色的数据库。
 *
 * 本模块不做业务资源读取（由 memory 层筛选内容），只负责授权/共享记录与生命周期。
 */
import { shortId } from './store.js'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const GRANT_SCOPES = Object.freeze([
  'single_resource',
  'episode_summary',
  'entity_facts',
  'selected_observations',
  'curated_summary',
])
export const GRANT_PERMISSIONS = Object.freeze(['read', 'receive', 'reference'])
export const GRANT_STATUSES = Object.freeze(['pending', 'active', 'revoked', 'expired'])
/** v3.4.1（架构 §5）：只有用户/系统/管理员可以批准共享授权；模型只能提出请求。 */
export const GRANT_APPROVER_KINDS = Object.freeze(['user', 'system', 'admin'])
export const GRANT_RESOURCE_TYPES = Object.freeze([
  'memory_fact',
  'episode',
  'observation',
  'entity',
  'curated',
  // v3.8.1（U2）：Phase 4 持续事项也可以按授权共享（共享≠继承：只交付引用与短文本）。
  'continuity_record',
])
export const SHARED_ASSESSMENTS = Object.freeze(['accepted', 'questioned', 'rejected'])
export const FORBIDDEN_SCOPES = Object.freeze([
  'all_memory',
  'all_episodes',
  'full_cognitive_profile',
  'all_relationships',
  'unrestricted_future_memory',
])

/**
 * v3.5.1（安全审查 D-01/D-02）：批准必须是宿主签发的短期票据，
 * 不能由调用方传 `approverKind` 字符串自称 user/system/admin。
 */
const APPROVAL_KEY_ENV = 'DSH_BRAIN_APPROVAL_KEY'
// v3.8.1（R-A2）：生产部署允许用密钥文件注入，避免只能靠 process.env。
const APPROVAL_KEY_FILE_ENV = 'DSH_BRAIN_APPROVAL_KEY_FILE'
const TICKET_TTL_MS = 5 * 60 * 1000

/** 进程内注入的密钥（宿主插件 config 转发；优先级高于环境变量）。 */
let injectedApprovalKey = ''

/**
 * v3.8.1（R-A2）：生产部署的审批密钥注入入口。
 *
 * 解析顺序（高 → 低）：本函数注入 > `DSH_BRAIN_APPROVAL_KEY` > `DSH_BRAIN_APPROVAL_KEY_FILE` 文件内容。
 * 三者都没有时票据签不出、授权永久 pending（fail-closed），宿主应显式告警。
 *
 * @param {string} secret 密钥（空串/非字符串表示清除注入）。
 * @returns {boolean} 是否已配置。
 */
export function configureApprovalKey(secret) {
  injectedApprovalKey = typeof secret === 'string' ? secret.trim() : ''
  return injectedApprovalKey.length > 0
}

function readApprovalKeyFile() {
  const file = process.env[APPROVAL_KEY_FILE_ENV]
  if (typeof file !== 'string' || file.trim().length === 0) return ''
  try {
    const text = readFileSync(file.trim(), 'utf8').trim()
    return text.length > 0 ? text : ''
  } catch {
    // 文件不可读等同未配置；状态查询会如实返回 configured:false。
    return ''
  }
}

/** v3.8.1（R-A2）：审批密钥配置状态（给宿主启动日志/健康检查用，不返回密钥本身）。 */
export function approvalKeyStatus() {
  if (injectedApprovalKey.length > 0) return { configured: true, source: 'config' }
  if (typeof process.env[APPROVAL_KEY_ENV] === 'string' && process.env[APPROVAL_KEY_ENV].trim().length > 0) {
    return { configured: true, source: 'env' }
  }
  if (readApprovalKeyFile().length > 0) return { configured: true, source: 'file' }
  return { configured: false, source: 'none' }
}

function approvalSecret() {
  if (injectedApprovalKey.length > 0) return injectedApprovalKey
  const env = process.env[APPROVAL_KEY_ENV]
  if (typeof env === 'string' && env.trim().length > 0) return env.trim()
  return readApprovalKeyFile()
}

function signTicket(secret, grantId, approverKind, approver, expiresAt) {
  return createHmac('sha256', secret).update(`${grantId}|${approverKind}|${approver}|${expiresAt}`).digest('hex')
}

/** 宿主/测试可签发；模型进程不知道 APPROVAL_KEY_ENV。 */
export function issueApprovalTicket({ grantId, approverKind, approver, ttlMs = TICKET_TTL_MS, key } = {}) {
  const secret = typeof key === 'string' && key.length > 0 ? key : approvalSecret()
  if (secret.length === 0) return null
  if (!GRANT_APPROVER_KINDS.includes(approverKind)) return null
  const subject = String(grantId ?? '').trim()
  const actor = String(approver ?? '').trim()
  if (subject.length === 0 || (approverKind !== 'system' && actor.length === 0)) return null
  const nowMs = Date.now()
  const expiresAt = nowMs + Math.max(1000, Math.min(Number(ttlMs) || TICKET_TTL_MS, TICKET_TTL_MS))
  return {
    grantId: subject,
    approverKind,
    approver: approverKind === 'system' ? actor || 'system' : actor,
    expiresAt,
    signature: signTicket(secret, subject, approverKind, approverKind === 'system' ? actor || 'system' : actor, expiresAt),
  }
}

/**
 * v3.8.1（R-P1）：公共知识写入票据。
 *
 * 公共知识对所有角色可见，写入等于「向所有角色的上下文注入内容」。因此写入同样
 * 要求宿主签发的短期票据（与授权审批共用同一密钥），模型只能提出请求、不能自签。
 * v3.8.8（S5）：票据同时绑定正文摘要（SHA-256）——有效期内换正文不能再复用同一张票据。
 *
 * @param {{domainKey?: string, title?: string, approverKind?: string, approver?: string,
 *          content?: string, ttlMs?: number, key?: string}} [input]
 * @returns {object|null} 票据；未配置密钥或参数非法返回 null。
 */
export function issuePublicKnowledgeTicket({
  domainKey,
  title,
  content,
  approverKind,
  approver,
  ttlMs = TICKET_TTL_MS,
  key,
} = {}) {
  const secret = typeof key === 'string' && key.length > 0 ? key : approvalSecret()
  if (secret.length === 0) return null
  if (!GRANT_APPROVER_KINDS.includes(approverKind)) return null
  const domain = String(domainKey ?? '').trim()
  const name = String(title ?? '').trim()
  const text = String(content ?? '').trim()
  const actor = String(approver ?? '').trim()
  if (domain.length === 0 || name.length === 0 || text.length === 0) return null
  if (approverKind !== 'system' && actor.length === 0) return null
  const subject = approverKind === 'system' ? actor || 'system' : actor
  const expiresAt = Date.now() + Math.max(1000, Math.min(Number(ttlMs) || TICKET_TTL_MS, TICKET_TTL_MS))
  const contentHash = publicKnowledgeContentHash(text)
  return {
    domainKey: domain,
    title: name,
    contentHash,
    approverKind,
    approver: subject,
    expiresAt,
    signature: createHmac('sha256', secret)
      .update(`public_knowledge|${domain}|${name}|${contentHash}|${approverKind}|${subject}|${expiresAt}`)
      .digest('hex'),
  }
}

/**
 * 公共知识正文摘要（SHA-256，hex）：与 store 的 trim 归一化保持一致。
 * 票据签发与校验共用，避免两侧对「同一正文」的理解不同。
 */
export function publicKnowledgeContentHash(content) {
  return createHash('sha256').update(String(content ?? '').trim(), 'utf8').digest('hex')
}

/** v3.8.1（R-P1）/ v3.8.8（S5）：校验公共知识写入票据（域 + 标题 + 正文摘要 + 主体 + 有效期 + HMAC）。 */
export function verifyPublicKnowledgeTicket(ticket, { domainKey, title, content } = {}) {
  if (ticket === null || typeof ticket !== 'object') return false
  const secret = approvalSecret()
  if (secret.length === 0) return false
  const domain = String(ticket.domainKey ?? '').trim()
  const name = String(ticket.title ?? '').trim()
  if (domain !== String(domainKey ?? '').trim() || name !== String(title ?? '').trim()) return false
  const contentHash = publicKnowledgeContentHash(content)
  if (typeof ticket.contentHash !== 'string' || ticket.contentHash !== contentHash) return false
  if (!GRANT_APPROVER_KINDS.includes(ticket.approverKind)) return false
  if (!Number.isFinite(Number(ticket.expiresAt)) || Number(ticket.expiresAt) <= Date.now()) return false
  const expected = createHmac('sha256', secret)
    .update(`public_knowledge|${domain}|${name}|${contentHash}|${ticket.approverKind}|${String(ticket.approver ?? '')}|${Number(ticket.expiresAt)}`)
    .digest('hex')
  const actual = String(ticket.signature ?? '')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
}

function verifyApprovalTicket(ticket, grant) {
  if (ticket === null || typeof ticket !== 'object') return false
  const secret = approvalSecret()
  if (secret.length === 0) return false
  if (String(ticket.grantId ?? '') !== String(grant.id)) return false
  if (!GRANT_APPROVER_KINDS.includes(ticket.approverKind)) return false
  if (!Number.isFinite(Number(ticket.expiresAt)) || Number(ticket.expiresAt) <= Date.now()) return false
  const expected = signTicket(
    secret,
    ticket.grantId,
    ticket.approverKind,
    String(ticket.approver ?? ''),
    Number(ticket.expiresAt),
  )
  const actual = String(ticket.signature ?? '')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
}

const SCOPE_RESOURCE = Object.freeze({
  single_resource: ['memory_fact', 'episode', 'observation', 'entity', 'continuity_record'],
  episode_summary: ['episode'],
  entity_facts: ['entity'],
  selected_observations: ['observation'],
  curated_summary: ['curated'],
})

const clamp01 = (value, fallback = 0.5) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(1, Math.max(0, number))
}

const parseJson = (value, fallback) => {
  if (value !== null && typeof value === 'object') return value
  if (typeof value === 'string' && value.length > 0) {
    try {
      return JSON.parse(value)
    } catch {
      return fallback
    }
  }
  return fallback
}

/** 批准/请求主体归一化：只接受非空字符串。 */
const normalizeActor = (value) =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null

/** 批准主体类型归一化（小写）：模型/未知类型都不算可信批准主体。 */
const normalizeApproverKind = (value) =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim().toLowerCase() : null

/**
 * 是否可信的批准主体类型（user / system / admin）。
 * 架构 §5：模型只能提出共享请求，不能自行批准；owner 自批同样不允许。
 */
export function isTrustedApproverKind(value) {
  return GRANT_APPROVER_KINDS.includes(normalizeApproverKind(value))
}

export function createSharingStore({ db, log, now = () => new Date().toISOString() }) {
  const selectGrant = db.prepare('SELECT * FROM memory_access_grants WHERE grant_id = ?')
  const insertGrant = db.prepare(
    `INSERT INTO memory_access_grants(
       grant_id, owner_character_id, recipient_character_id, resource_type, resource_id,
       scope, permission, status, granted_by, created_at, expires_at, revoked_at, metadata)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateGrantStatus = db.prepare(
    'UPDATE memory_access_grants SET status = ?, revoked_at = COALESCE(?, revoked_at) WHERE grant_id = ?',
  )
  // v3.4.1：批准时同时落批准主体（granted_by）与审批元数据。
  const updateGrantApproval = db.prepare(
    'UPDATE memory_access_grants SET status = ?, granted_by = ?, metadata = ? WHERE grant_id = ?',
  )
  const selectGrantsForCharacter = db.prepare(
    `SELECT * FROM memory_access_grants
      WHERE owner_character_id = ? OR recipient_character_id = ?
      ORDER BY created_at DESC LIMIT ?`,
  )
  const selectOwnedGrants = db.prepare(
    'SELECT * FROM memory_access_grants WHERE owner_character_id = ? ORDER BY created_at DESC LIMIT ?',
  )
  const selectReceivedGrants = db.prepare(
    'SELECT * FROM memory_access_grants WHERE recipient_character_id = ? ORDER BY created_at DESC LIMIT ?',
  )

  const selectShared = db.prepare('SELECT * FROM shared_knowledge WHERE shared_knowledge_id = ?')
  const insertSharedHistory = db.prepare(
    'INSERT INTO shared_knowledge_history(shared_knowledge_id, payload, reason, archived_at) VALUES(?, ?, ?, ?)',
  )
  // v3.8.8（S9）：共享快照按「接收者 + 资源」唯一；grant 只记录当前授权凭据。
  const findSharedByMatter = db.prepare(
    `SELECT * FROM shared_knowledge
      WHERE recipient_character_id = ? AND source_character_id = ? AND source_resource_type = ? AND source_resource_id = ? LIMIT 1`,
  )
  const selectGrantRowid = db.prepare('SELECT rowid AS row_id FROM memory_access_grants WHERE grant_id = ?')
  const selectMaxCoveringGrantRowid = db.prepare(
    `SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM memory_access_grants
      WHERE owner_character_id = ? AND recipient_character_id = ?
        AND resource_type = ? AND resource_id = ?`,
  )
  const selectCoveringGrants = db.prepare(
    `SELECT * FROM memory_access_grants
      WHERE owner_character_id = ? AND recipient_character_id = ?
        AND resource_type = ? AND resource_id = ?
        AND status = 'active' AND permission <> 'reference'
      ORDER BY created_at DESC, rowid DESC`,
  )
  const insertShared = db.prepare(
    `INSERT INTO shared_knowledge(
       shared_knowledge_id, recipient_character_id, source_character_id,
       source_resource_type, source_resource_id, grant_id, content, provenance,
       received_at, status, confidence, revoked_at, expires_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?)`,
  )
  const updateSharedStatus = db.prepare(
    'UPDATE shared_knowledge SET status = ?, revoked_at = COALESCE(?, revoked_at), provenance = COALESCE(?, provenance) WHERE shared_knowledge_id = ?',
  )
  const updateSharedDelivery = db.prepare(
    `UPDATE shared_knowledge
        SET source_character_id = ?, grant_id = ?, content = ?, provenance = ?, received_at = ?,
            status = 'active', confidence = ?, revoked_at = NULL, expires_at = ?
      WHERE shared_knowledge_id = ?`,
  )
  const selectActiveSharedByGrant = db.prepare(
    "SELECT * FROM shared_knowledge WHERE grant_id = ? AND status = 'active'",
  )
  const rebindShared = db.prepare(
    'UPDATE shared_knowledge SET grant_id = ?, expires_at = ?, provenance = ? WHERE shared_knowledge_id = ?',
  )
  const selectSharedForRecipient = db.prepare(
    `SELECT * FROM shared_knowledge WHERE recipient_character_id = ? AND (? = 'all' OR status = ?)
      ORDER BY received_at DESC LIMIT ?`,
  )
  const selectAssessment = db.prepare(
    'SELECT * FROM shared_knowledge_assessments WHERE recipient_character_id = ? AND shared_knowledge_id = ?',
  )
  const upsertAssessment = db.prepare(
    `INSERT INTO shared_knowledge_assessments(
       assessment_id, shared_knowledge_id, recipient_character_id, assessment, confidence, note, created_at, updated_at, assessed_content_hash)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(recipient_character_id, shared_knowledge_id) DO UPDATE SET
       assessment = excluded.assessment,
       confidence = excluded.confidence,
       note = excluded.note,
       updated_at = excluded.updated_at,
       assessed_content_hash = excluded.assessed_content_hash`,
  )
  const selectAssessments = db.prepare(
    'SELECT * FROM shared_knowledge_assessments WHERE recipient_character_id = ? ORDER BY updated_at DESC LIMIT ?',
  )
  const selectSharedByGrant = db.prepare('SELECT * FROM shared_knowledge WHERE grant_id = ? ORDER BY received_at DESC')

  function rowToGrant(row) {
    if (!row) return null
    return {
      id: row.grant_id,
      ownerCharacterId: row.owner_character_id,
      recipientCharacterId: row.recipient_character_id,
      resourceType: row.resource_type,
      resourceId: row.resource_id,
      scope: row.scope,
      permission: row.permission,
      status: row.status,
      grantedBy: row.granted_by,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
      metadata: parseJson(row.metadata, {}),
    }
  }

  function rowToShared(row) {
    if (!row) return null
    const expired =
      typeof row.expires_at === 'string' &&
      row.expires_at.length > 0 &&
      Number.isFinite(Date.parse(row.expires_at)) &&
      Date.now() > Date.parse(row.expires_at)
    const effectiveStatus = row.status === 'active' && expired ? 'expired' : row.status
    return {
      id: row.shared_knowledge_id,
      recipientCharacterId: row.recipient_character_id,
      sourceCharacterId: row.source_character_id,
      sourceResourceType: row.source_resource_type,
      sourceResourceId: row.source_resource_id,
      grantId: row.grant_id,
      // v3.3.5（复核 U12）：非 active 的审计记录不再返回 content。
      content: effectiveStatus === 'active' ? row.content : '',
      provenance: parseJson(row.provenance, {}),
      receivedAt: row.received_at,
      status: effectiveStatus,
      confidence: Number(row.confidence) || 0,
      revokedAt: row.revoked_at,
      expiresAt: row.expires_at,
    }
  }

  function getGrant(grantId) {
    return rowToGrant(selectGrant.get(String(grantId ?? '')))
  }

  /** v3.9.7（P1-03）：共享快照每次被重交付/撤销/换绑前，把旧整行写入不可变历史表。 */
  function rememberSharedVersion(row, reason = 'superseded') {
    if (!row || typeof row.shared_knowledge_id !== 'string') return
    try {
      insertSharedHistory.run(row.shared_knowledge_id, JSON.stringify(row), reason, now())
    } catch (error) {
      log?.('shared-knowledge-history-failed', { message: error?.message ?? String(error) })
    }
  }

  /**
   * v3.8.8（S9）：同一资源可能同时存在多张 active grant。共享快照只能绑定一张凭据，
   * 这里选「有效期最晚（无过期时间优先）、同到期时间选最新创建」的那张：
   * 绑定最长有效期可避免短授权覆盖长授权；撤销当前绑定 grant 时还能回落到另一张。
   */
  function bestCoveringGrant(ownerCharacterId, recipientCharacterId, resourceType, resourceId) {
    if (resourceId === null || resourceId === undefined) return null
    let best = null
    let bestExpiry = Number.NEGATIVE_INFINITY
    for (const row of selectCoveringGrants.all(ownerCharacterId, recipientCharacterId, resourceType, resourceId)) {
      let expiry = Number.POSITIVE_INFINITY
      if (row.expires_at !== null && row.expires_at !== '') {
        expiry = Date.parse(row.expires_at)
        if (!Number.isFinite(expiry) || expiry <= Date.now()) continue
      }
      if (best === null || expiry > bestExpiry) {
        best = row
        bestExpiry = expiry
      }
    }
    return best
  }

  function listForCharacter(characterId, { limit = 50 } = {}) {
    const scope = String(characterId ?? '').trim()
    if (scope.length === 0) return []
    return selectGrantsForCharacter
      .all(scope, scope, Math.max(1, Number(limit) || 50))
      .map(rowToGrant)
      .filter(Boolean)
  }

  function ownedGrants(ownerCharacterId, { limit = 50 } = {}) {
    const scope = String(ownerCharacterId ?? '').trim()
    if (scope.length === 0) return []
    return selectOwnedGrants.all(scope, Math.max(1, Number(limit) || 50)).map(rowToGrant).filter(Boolean)
  }

  function receivedGrants(recipientCharacterId, { limit = 50 } = {}) {
    const scope = String(recipientCharacterId ?? '').trim()
    if (scope.length === 0) return []
    return selectReceivedGrants.all(scope, Math.max(1, Number(limit) || 50)).map(rowToGrant).filter(Boolean)
  }

  /**
   * 创建授权。
   *
   * v3.4.1（架构 §5）：模型只能提出共享请求，不能自行批准；owner 自己创建的
   * grant 默认 `pending`（即使调用方传 `status: 'active'`）。只有显式给出可信
   * 批准主体（`approverKind` ∈ user/system/admin，且 `approvedBy` 不是 owner 自己）
   * 时才允许直接 `active`。`approverKind: 'model'` 的请求一律降级为 pending。
   *
   * 范围、资源类型、权限必须匹配；禁止 all_* 范围。
   */
  function createGrant({
    ownerCharacterId,
    recipientCharacterId,
    resourceType,
    resourceId,
    scope = 'single_resource',
    permission = 'read',
    status = 'active',
    grantedBy,
    approvedBy,
    approverKind,
    expiresAt,
    metadata = {},
  } = {}) {
    const owner = String(ownerCharacterId ?? '').trim()
    const recipient = String(recipientCharacterId ?? '').trim()
    if (owner.length === 0 || recipient.length === 0) return null
    if (FORBIDDEN_SCOPES.includes(scope)) return null
    if (!GRANT_SCOPES.includes(scope)) return null
    if (!GRANT_RESOURCE_TYPES.includes(resourceType)) return null
    if (!SCOPE_RESOURCE[scope].includes(resourceType)) return null
    if (!GRANT_PERMISSIONS.includes(permission)) return null
    const cleanResourceId =
      typeof resourceId === 'string' && resourceId.trim().length > 0 ? resourceId.trim() : null
    if (scope !== 'curated_summary' && cleanResourceId === null) return null
    // v3.4.0（规范 6.2）：curated_summary 必须携带授权时固化的有限内容。
    if (scope === 'curated_summary') {
      if (typeof metadata?.content !== 'string' || metadata.content.trim().length === 0) return null
    }
    const requestedStatus =
      status === 'pending' ? 'pending' : status === 'active' || status === undefined ? 'active' : null
    if (requestedStatus === null) return null
    // v3.5.1（安全审查）：创建一律 pending；active 只能由宿主票据 approveGrant 产生。
    let initialStatus = 'pending'
    let initialGrantedBy = normalizeActor(grantedBy) ?? owner
    const refusalReason = requestedStatus === 'active' ? 'awaiting-approval' : null
    // v3.3.2（审查 M6）：非法 expiresAt 不得创建“永不过期”的授权。
    let cleanExpiresAt = null
    if (typeof expiresAt === 'string' && expiresAt.trim().length > 0) {
      if (!Number.isFinite(Date.parse(expiresAt.trim()))) return null
      cleanExpiresAt = expiresAt.trim()
    }
    // v3.3.4（复核 C24）：创建即过期的 active grant 直接标 expired，
    // 不再短暂显示为 active；pending 保留以便 activate 时拒绝。
    if (
      initialStatus === 'active' &&
      cleanExpiresAt !== null &&
      Number.isFinite(Date.parse(cleanExpiresAt)) &&
      Date.now() >= Date.parse(cleanExpiresAt)
    ) {
      initialStatus = 'expired'
    }
    const grantMetadata = { ...metadata, approvalRequired: initialStatus === 'pending' }
    const createdAt = now()
    const id = shortId('grant')
    try {
      insertGrant.run(
        id,
        owner,
        recipient,
        resourceType,
        cleanResourceId,
        scope,
        permission,
        initialStatus,
        initialGrantedBy,
        createdAt,
        cleanExpiresAt,
        null,
        JSON.stringify(grantMetadata),
      )
    } catch (error) {
      log?.('access-grant-create-failed', { message: error?.message ?? String(error) })
      return null
    }
    log?.('access-grant-created', {
      id,
      owner,
      recipient,
      resourceType,
      resourceId: cleanResourceId,
      scope,
      status: initialStatus,
      grantedBy: initialGrantedBy,
      approverKind: null,
    })
    if (refusalReason !== null) {
      log?.('access-grant-approval-refused', {
        id,
        reason: refusalReason,
        requestedStatus,
        approverKind: null,
      })
    }
    return getGrant(id)
  }

  /**
   * 批准 pending 授权：仅 user / system / admin 可以批准，且不能批准自己的 grant。
   *
   * - `approverKind` 缺失 / `'model'` / 未知类型 → 拒绝（返回 null）；
   * - `approver` 缺失（system 可省略，默认 `'system'`）→ 拒绝；
   * - `approver === owner` → 拒绝（owner 自批）；
   * - 已 revoked / expired → 拒绝（不会复活）；
   * - 已 active → 幂等返回当前记录；
   * - pending 但已过期 → 标记 expired 并拒绝。
   *
   * 成功时写审计日志 `access-grant-approved`，并把 `granted_by` 更新为真实批准主体。
   */
  function approveGrant(grantId, { ticket, reason } = {}) {
    const grant = getGrant(grantId)
    if (!grant) return null
    const kind = ticket?.approverKind
    const actor = normalizeActor(ticket?.approver)
    const refused = (refusal) => {
      log?.('access-grant-approval-rejected', {
        id: grant.id,
        approverKind: kind,
        approver: actor,
        reason: refusal,
      })
      return null
    }
    if (!GRANT_APPROVER_KINDS.includes(kind)) return refused('untrusted-approver-kind')
    if (!verifyApprovalTicket(ticket, grant)) return refused('invalid-or-expired-ticket')
    if (actor === null) return refused('missing-approver')
    if (actor === grant.ownerCharacterId) return refused('owner-self-approval')
    if (grant.status === 'revoked') return refused('grant-revoked')
    if (grant.status === 'expired') return refused('grant-expired')
    if (grant.status === 'active') return grant
    if (grant.status !== 'pending') return refused(`grant-${grant.status}`)
    if (
      grant.expiresAt !== null &&
      Number.isFinite(Date.parse(grant.expiresAt)) &&
      Date.now() > Date.parse(grant.expiresAt)
    ) {
      updateGrantStatus.run('expired', null, grant.id)
      log?.('access-grant-expired', { id: grant.id })
      return refused('grant-expired-now')
    }
    const at = now()
    const metadata = {
      ...grant.metadata,
      approvalRequired: false,
      approverKind: kind,
      approvedBy: actor,
      approvedAt: at,
    }
    if (typeof reason === 'string' && reason.trim().length > 0) metadata.approvalReason = reason.trim()
    try {
      updateGrantApproval.run('active', actor, JSON.stringify(metadata), grant.id)
    } catch (error) {
      log?.('access-grant-approve-failed', { message: error?.message ?? String(error) })
      return null
    }
    log?.('access-grant-approved', { id: grant.id, approver: actor, approverKind: kind })
    return getGrant(grant.id)
  }

  /**
   * 兼容入口：pending → active 现在必须由可信批准主体（user/system/admin）完成。
   * 不带 `approverKind` 的调用按模型/owner 自批处理，直接拒绝。
   */
  function activateGrant(grantId, { ticket } = {}) {
    const grant = getGrant(grantId)
    if (!grant) return null
    if (grant.status === 'active') return grant
    return approveGrant(grantId, { ticket })
  }

  /**
   * 撤销授权：只有 owner 可以撤销；关联的 active shared_knowledge 一并标记 revoked。
   */
  function revokeGrant(grantId, { actorCharacterId, reason } = {}) {
    const grant = getGrant(grantId)
    if (!grant) return null
    if (String(actorCharacterId ?? '') !== grant.ownerCharacterId) return null
    if (grant.status === 'revoked') return grant
    const at = now()
    const rebound = []
    db.exec('BEGIN IMMEDIATE')
    try {
      updateGrantStatus.run('revoked', at, grant.id)
      for (const row of selectActiveSharedByGrant.all(grant.id)) {
        const storedProvenance = parseJson(row.provenance, {})
        rememberSharedVersion(row, 'revoked-or-rebound')
        // v3.8.8（S9）：同一资源还有其它有效授权时，共享快照只是换绑凭据，不撤销；
        // 没有任何有效授权时才撤销（保持「撤销即拒绝」的 fail-closed 语义）。
        const fallback =
          row.source_resource_id === null
            ? null
            : bestCoveringGrant(
                row.source_character_id,
                row.recipient_character_id,
                row.source_resource_type,
                row.source_resource_id,
              )
        if (fallback !== null) {
          const provenance = {
            ...storedProvenance,
            scope: fallback.scope,
            permission: fallback.permission,
          }
          rebindShared.run(
            fallback.grant_id,
            fallback.expires_at ?? null,
            JSON.stringify(provenance),
            row.shared_knowledge_id,
          )
          rebound.push({ id: row.shared_knowledge_id, grantId: fallback.grant_id })
          continue
        }
        // v3.8.8（S9 复核）：记录「撤销时已存在的最大 grant rowid」作为重新交付的界线。
        // 只有此后新签发的 grant 才能让已撤销的共享知识重新生效，旧 grant 不能把它推回来。
        const cutoff =
          row.source_resource_id === null
            ? null
            : Number(
                selectMaxCoveringGrantRowid.get(
                  row.source_character_id,
                  row.recipient_character_id,
                  row.source_resource_type,
                  row.source_resource_id,
                ).max_rowid,
              ) || 0
        const provenance =
          cutoff === null
            ? null
            : JSON.stringify({ ...storedProvenance, revokedGrantCutoff: cutoff })
        updateSharedStatus.run('revoked', at, provenance, row.shared_knowledge_id)
      }
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      log?.('access-grant-revoke-failed', { message: error?.message ?? String(error) })
      return null
    }
    log?.('access-grant-revoked', { id: grant.id, reason: reason ?? null })
    for (const item of rebound) log?.('shared-knowledge-rebound', item)
    return getGrant(grant.id)
  }

  /**
   * 校验授权：不存在/非 active/接收者不符/资源不符/过期都拒绝。
   * 过期时懒更新状态为 expired（审计保留）。
   */
  function validateGrant({ grantId, recipientCharacterId, resourceType, resourceId } = {}) {
    const grant = getGrant(grantId)
    if (!grant) return { active: false, reason: 'not-found', grant: null }
    if (grant.status !== 'active') return { active: false, reason: grant.status, grant }
    if (String(recipientCharacterId ?? '') !== grant.recipientCharacterId) {
      return { active: false, reason: 'recipient-mismatch', grant }
    }
    if (typeof resourceType === 'string' && resourceType.length > 0 && grant.resourceType !== resourceType) {
      return { active: false, reason: 'resource-type-mismatch', grant }
    }
    if (
      typeof resourceId === 'string' &&
      resourceId.length > 0 &&
      grant.resourceId !== null &&
      grant.resourceId !== resourceId
    ) {
      return { active: false, reason: 'resource-mismatch', grant }
    }
    if (grant.expiresAt !== null && Number.isFinite(Date.parse(grant.expiresAt)) && Date.now() > Date.parse(grant.expiresAt)) {
      updateGrantStatus.run('expired', null, grant.id)
      log?.('access-grant-expired', { id: grant.id })
      return { active: false, reason: 'expired', grant: getGrant(grant.id) }
    }
    return { active: true, reason: 'ok', grant }
  }

  /**
   * 交付共享知识：授权必须 active、接收者本人、资源范围匹配；
   * 同一接收者 + 同一资源只有一个共享快照（幂等），复制内容而不是引用源记录。
   * v3.8.8（S9）：重复授权不新增行——新授权重新交付时更新同一条快照并把凭据绑定
   * 到有效期最晚的覆盖 grant；同一 grant 重复交付仍原样返回 active 行。
   */
  function createSharedKnowledge({
    grantId,
    recipientCharacterId,
    content,
    confidence = 0.5,
    provenance = {},
  } = {}) {
    const grant = getGrant(grantId)
    if (!grant) return null
    const check = validateGrant({
      grantId,
      recipientCharacterId,
      resourceType: grant.resourceType,
      resourceId: grant.resourceId ?? undefined,
    })
    if (!check.active) return null
    if (grant.permission === 'reference') return null
    const text = String(content ?? '').trim()
    if (text.length === 0) return null
    const storedText = text.slice(0, 2000)
    const storedConfidence = clamp01(confidence, 0.5)
    const deliveringRowid = Number(selectGrantRowid.get(grant.id)?.row_id)
    const provenanceOf = (boundGrant) =>
      JSON.stringify({
        ...provenance,
        sourceCharacterId: boundGrant.ownerCharacterId,
        sourceResourceType: boundGrant.resourceType,
        sourceResourceId: boundGrant.resourceId,
        scope: boundGrant.scope,
        permission: boundGrant.permission,
      })
    let bound = grant
    if (grant.resourceId !== null) {
      const recipient = String(recipientCharacterId)
      const covering = bestCoveringGrant(grant.ownerCharacterId, recipient, grant.resourceType, grant.resourceId)
      if (covering !== null) bound = rowToGrant(covering) ?? grant
      const existingRow = findSharedByMatter.get(recipient, grant.ownerCharacterId, grant.resourceType, grant.resourceId)
      if (existingRow) {
        const existing = rowToShared(existingRow)
        // v3.3.2（审查 L3）：同一 grant 下已撤销/过期的共享知识不能当作“交付成功”返回。
        // 接收者主动撤销后，旧 grant 不能再把它推回来；新 grant（上方 grant !== existingRow.grant_id）
        // 是新的授权，可重新交付并复用同一条快照。
        if (existingRow.grant_id === grant.id) {
          if (!existing || existing.status !== 'active') return null
          // 同 grant 重复交付仍是幂等；若另一张有效 grant 的到期时间更晚，顺手换绑到它。
          if (bound.id === grant.id) return existing
        } else if (existing && existing.status === 'revoked') {
          // v3.8.8（S9 复核）：被撤销的共享快照只能由「撤销之后新签发」的 grant 重新交付，
          // 仍然有效的旧 grant 不能把它推回 active。撤销时记录 grant rowid 界线；
          // 无该字段的旧库行退回 createdAt/revokedAt 时间比较（宁可 fail-closed）。
          const cutoff = Number(existing.provenance?.revokedGrantCutoff)
          const revokedMs = Date.parse(existing.revokedAt ?? '')
          const createdMs = Date.parse(grant.createdAt ?? '')
          const allowed = Number.isFinite(cutoff)
            ? deliveringRowid > cutoff
            : Number.isFinite(revokedMs) && Number.isFinite(createdMs) && createdMs > revokedMs
          if (!allowed) {
            log?.('shared-knowledge-redeliver-rejected', {
              id: existing.id,
              recipient,
              grantId: grant.id,
              reason: 'revoked-before-grant',
            })
            return null
          }
        }
        try {
          rememberSharedVersion(existingRow, 'redelivered')
          updateSharedDelivery.run(
            grant.ownerCharacterId,
            bound.id,
            storedText,
            provenanceOf(bound),
            now(),
            storedConfidence,
            bound.expiresAt ?? null,
            existing.id,
          )
        } catch (error) {
          log?.('shared-knowledge-redeliver-failed', { message: error?.message ?? String(error) })
          return null
        }
        const updated = rowToShared(selectShared.get(existing.id))
        log?.('shared-knowledge-redelivered', {
          id: existing.id,
          grantId: bound.id,
          recipient,
          source: grant.ownerCharacterId,
          resourceType: grant.resourceType,
        })
        return updated && updated.status === 'active' ? updated : null
      }
    }
    const id = shortId('shared')
    try {
      insertShared.run(
        id,
        String(recipientCharacterId),
        grant.ownerCharacterId,
        grant.resourceType,
        grant.resourceId,
        bound.id,
        storedText,
        provenanceOf(bound),
        now(),
        storedConfidence,
        bound.expiresAt ?? null,
      )
    } catch (error) {
      // v3.8.8（S9）：并发下唯一索引（接收者 + 资源）会拒绝第二条交付，
      // 读回既有行保持幂等语义（不是失败，只是另一个进程先写成了）。
      if (grant.resourceId !== null) {
        const raced = rowToShared(
          findSharedByMatter.get(
            String(recipientCharacterId),
            grant.ownerCharacterId,
            grant.resourceType,
            grant.resourceId,
          ),
        )
        if (raced) return raced.status === 'active' ? raced : null
      }
      log?.('shared-knowledge-create-failed', { message: error?.message ?? String(error) })
      return null
    }
    log?.('shared-knowledge-created', {
      id,
      grantId: bound.id,
      recipient: recipientCharacterId,
      source: grant.ownerCharacterId,
      resourceType: grant.resourceType,
    })
    return rowToShared(selectShared.get(id))
  }

  function getSharedKnowledge(sharedKnowledgeId) {
    return rowToShared(selectShared.get(String(sharedKnowledgeId ?? '')))
  }

  function listSharedKnowledge(recipientCharacterId, { status, limit = 50 } = {}) {
    const scope = String(recipientCharacterId ?? '').trim()
    if (scope.length === 0) return []
    const filter = typeof status === 'string' && ['active', 'revoked', 'expired'].includes(status) ? status : 'all'
    const max = Math.max(1, Number(limit) || 50)
    // v3.3.2（审查 M2）：status 用 rowToShared 的动态结果过滤，
    // 否则懒过期（DB active + expires_at 过期）无法按 expired 查到。
    // LIMIT -1：先取全部候选再按动态状态过滤，避免小 limit 截断懒过期项。
    // 上限保护：避免单次 list 无界加载；超过上限的极端数据需要分页。
    const rows = selectSharedForRecipient.all(scope, 'all', 'all', 10000)
    const mapped = rows.map(rowToShared).filter(Boolean)
    return (filter === 'all' ? mapped : mapped.filter((item) => item.status === filter)).slice(0, max)
  }

  function rowToAssessment(row) {
    if (!row) return null
    return {
      id: row.assessment_id,
      sharedKnowledgeId: row.shared_knowledge_id,
      recipientCharacterId: row.recipient_character_id,
      assessment: row.assessment,
      confidence: Number(row.confidence) || 0,
      note: row.note,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      assessedContentHash: typeof row.assessed_content_hash === 'string' ? row.assessed_content_hash : null,
    }
  }

  /** v3.9.26（P1-03）：评估时正文哈希与当前共享正文不一致 → stale=true（旧评估仍保留，不删）。 */
  function decorateAssessment(row) {
    const assessment = rowToAssessment(row)
    if (assessment === null) return null
    const shared = selectShared.get(assessment.sharedKnowledgeId)
    const currentHash = shared ? publicKnowledgeContentHash(shared.content) : null
    assessment.stale = Boolean(
      assessment.assessedContentHash !== null && currentHash !== null && assessment.assessedContentHash !== currentHash,
    )
    return assessment
  }

  /**
   * 接收角色对共享知识做独立评估（accepted / questioned / rejected）。
   * 只允许接收者本人评估 active 的共享知识；同一共享知识重复评估更新记录。
   */
  function assessSharedKnowledge({
    sharedKnowledgeId,
    recipientCharacterId,
    assessment,
    confidence,
    note,
  } = {}) {
    const shared = getSharedKnowledge(sharedKnowledgeId)
    if (!shared) return null
    if (String(recipientCharacterId ?? '') !== shared.recipientCharacterId) return null
    if (shared.status !== 'active') return null
    if (!SHARED_ASSESSMENTS.includes(assessment)) return null
    // v3.3.2（审查 L1）：部分更新时保留旧的置信度/备注，不静默清空。
    const existing = rowToAssessment(selectAssessment.get(shared.recipientCharacterId, shared.id))
    const nextConfidence =
      confidence === undefined || confidence === null
        ? (existing?.confidence ?? 0.5)
        : clamp01(confidence, existing?.confidence ?? 0.5)
    const nextNote =
      note === undefined
        ? (existing?.note ?? null)
        : typeof note === 'string' && note.length > 0
          ? note.slice(0, 400)
          : null
    const at = now()
    upsertAssessment.run(
      shortId('assess'),
      shared.id,
      shared.recipientCharacterId,
      assessment,
      nextConfidence,
      nextNote,
      at,
      at,
      publicKnowledgeContentHash(shared.content),
    )
    log?.('shared-knowledge-assessed', {
      id: shared.id,
      recipient: shared.recipientCharacterId,
      assessment,
    })
    return decorateAssessment(selectAssessment.get(shared.recipientCharacterId, shared.id))
  }

  function getAssessment(sharedKnowledgeId, { recipientCharacterId } = {}) {
    return decorateAssessment(selectAssessment.get(String(recipientCharacterId ?? ''), String(sharedKnowledgeId ?? '')))
  }

  function listAssessments(recipientCharacterId, { limit = 50 } = {}) {
    const scope = String(recipientCharacterId ?? '').trim()
    if (scope.length === 0) return []
    return selectAssessments.all(scope, Math.max(1, Number(limit) || 50)).map(decorateAssessment).filter(Boolean)
  }

  function sharedByGrant(grantId) {
    return selectSharedByGrant.all(String(grantId ?? '')).map(rowToShared).filter(Boolean)
  }

  /** 接收角色可以主动撤销已接收的共享知识（源记录不受影响）。 */
  function revokeSharedKnowledge(sharedKnowledgeId, { actorCharacterId, reason } = {}) {
    const raw = selectShared.get(String(sharedKnowledgeId ?? ''))
    const shared = rowToShared(raw)
    if (!shared) return null
    if (String(actorCharacterId ?? '') !== shared.recipientCharacterId) return null
    if (shared.status === 'revoked') return shared
    // 记录撤销时的 grant rowid 界线：只有之后新签发的 grant 才能让该快照重新生效。
    const provenance =
      raw.source_resource_id === null
        ? null
        : JSON.stringify({
            ...parseJson(raw.provenance, {}),
            revokedGrantCutoff:
              Number(
                selectMaxCoveringGrantRowid.get(
                  raw.source_character_id,
                  raw.recipient_character_id,
                  raw.source_resource_type,
                  raw.source_resource_id,
                ).max_rowid,
              ) || 0,
          })
    rememberSharedVersion(raw, 'recipient-revoked')
    updateSharedStatus.run('revoked', now(), provenance, shared.id)
    log?.('shared-knowledge-revoked', { id: shared.id, reason: reason ?? null })
    return getSharedKnowledge(shared.id)
  }

  return {
    getGrant,
    listForCharacter,
    ownedGrants,
    receivedGrants,
    createGrant,
    activateGrant,
    approveGrant,
    revokeGrant,
    validateGrant,
    createSharedKnowledge,
    getSharedKnowledge,
    listSharedKnowledge,
    assessSharedKnowledge,
    getAssessment,
    listAssessments,
    sharedByGrant,
    revokeSharedKnowledge,
  }
}
