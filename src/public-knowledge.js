/**
 * Phase 3：公开知识（public knowledge）。
 *
 * 公开知识是"对所有角色都成立、且不来源于任何一次具体对话"的条目（指南、通用常识、
 * 领域手册片段…）。它与角色私有记忆是**两套数据**，边界如下：
 *
 * 1. **不归属任何角色**：`public_knowledge` 没有 `character_id` 列，也永远不写角色认知表；
 * 2. **不复制 Observation / Belief**：本模块不读取、不搬运 `observations` / `beliefs`。
 *    把一条观察或观点"公开"不是本模块的行为——那需要人工整理后作为独立条目写入，
 *    并带上 provenance 说明来源，不能把角色私有认知当成公共事实；
 * 3. **读取必须显式带域**：`get()` / `list()` 都要求 `domainKey`，缺失或不匹配一律不返回
 *    （fail-closed）。只有 `listDomains()` 这个系统级只读视图可以在无域参数下执行，
 *    且它只返回域名与条目数，不返回任何内容。
 *
 * 表结构（幂等自建，不改 `src/db.js` 的 schema 清单）：
 *   - `domain_key`：知识域键（如 `medical.guideline`），小写归一，只允许 `[a-z0-9._-]`；
 *   - `title`：域内唯一标题（去首尾空白 + 折叠内部空白），与 `domain_key` 组成幂等键；
 *   - `content`：正文（去首尾空白，长度上限见 `PUBLIC_KNOWLEDGE_LIMITS`）；
 *   - `provenance`：来源 JSON（`{}` 表示未声明来源），读取时原样解析返回；
 *   - `status` / `active`：`active` 才有可读性；停用是软删除，行保留用于审计；
 *   - `created_at` / `updated_at`：ISO 时间，重复 upsert 不改 `created_at`。
 *
 * 不放进 `src/db.js` 的原因：本任务只允许新增本模块；表在工厂函数第一次调用时自建，
 * `CREATE TABLE IF NOT EXISTS` 幂等，且独立的索引不依赖其它表。
 */
import { shortId } from './store.js'

/** 单条公开知识的长度上限；超限直接拒绝，不截断（截断会伪造内容）。 */
export const PUBLIC_KNOWLEDGE_LIMITS = Object.freeze({
  domainKey: 128,
  title: 200,
  content: 8000,
  query: 200,
  provenance: 4000,
  listLimit: 500,
})

/** 记录状态：只有 active 可读。 */
export const PUBLIC_KNOWLEDGE_STATUSES = Object.freeze(['active', 'deactivated'])

const DEFAULT_LIST_LIMIT = 50

/** 建表（幂等）。 */
const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS public_knowledge (
     id TEXT PRIMARY KEY,
     domain_key TEXT NOT NULL,
     title TEXT NOT NULL,
     content TEXT NOT NULL,
     provenance TEXT NOT NULL DEFAULT '{}',
     status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','deactivated')),
     active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE(domain_key, title)
   )`,
  // 域内检索按 active 过滤 + 更新时间倒序；query 走 LIKE，索引不覆盖，但可减少扫描范围。
  'CREATE INDEX IF NOT EXISTS idx_public_knowledge_domain ON public_knowledge(domain_key, active, updated_at DESC)',
]

/**
 * 域键归一化：去空白、转小写；非法字符返回空串（调用方按"非法"拒绝）。
 * 域键是程序标识而非自然语言，因此只允许 ASCII 安全字符。
 */
export function normalizePublicDomainKey(value) {
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
  if (text.length === 0) return ''
  if (text.length > PUBLIC_KNOWLEDGE_LIMITS.domainKey) return ''
  if (!/^[a-z0-9._-]+$/u.test(text)) return ''
  return text
}

/** 标题归一化：去首尾空白 + 折叠内部连续空白（保证幂等键稳定）。 */
function normalizeTitle(value) {
  return String(value ?? '')
    .replace(/[\s\u3000]+/gu, ' ')
    .trim()
}

/** LIKE 通配符转义（配合 `ESCAPE '\'`）。 */
function escapeLike(value) {
  return value.replace(/[\\%_]/gu, (char) => `\\${char}`)
}

function parseJson(value, fallback) {
  if (value !== null && typeof value === 'object') return value
  if (typeof value === 'string' && value.trim().length > 0) {
    try {
      return JSON.parse(value)
    } catch {
      return fallback
    }
  }
  return fallback
}

/**
 * 校验并归一化 provenance：对象（非数组）或合法 JSON 字符串；未声明时为 `{}`。
 * 超出大小上限返回 `undefined`（表示非法），调用方拒绝写入。
 */
function normalizeProvenance(value) {
  let source = value
  if (source === undefined || source === null) return {}
  if (typeof source === 'string') {
    const text = source.trim()
    if (text.length === 0) return {}
    if (text.length > PUBLIC_KNOWLEDGE_LIMITS.provenance) return undefined
    source = parseJson(text, undefined)
    // 解析失败或解析出非对象（如 `1` / `"x"` / 数组）都不接受。
    if (source === undefined || source === null || typeof source !== 'object' || Array.isArray(source)) {
      return undefined
    }
    return source
  }
  if (typeof source !== 'object' || Array.isArray(source)) return undefined
  let json = ''
  try {
    json = JSON.stringify(source)
  } catch {
    return undefined
  }
  if (json.length > PUBLIC_KNOWLEDGE_LIMITS.provenance) return undefined
  return source
}

export function createPublicKnowledgeStore({ db, log, now = () => new Date().toISOString() }) {
  // 兼容两种入参：原生 `DatabaseSync`（仓库惯例，见 memory.js 的 `createXxxStore({ db: handle.db })`）
  // 与 db 连接句柄（自带 `.db`）。两种都只用到 prepare / exec。
  const conn = typeof db?.exec === 'function' ? db : (db?.db ?? null)
  if (conn === null) throw new Error('public-knowledge 需要 db 连接')
  for (const sql of SCHEMA_SQL) conn.exec(sql)

  const selectActiveById = conn.prepare(
    `SELECT * FROM public_knowledge
      WHERE id = ? AND domain_key = ? AND active = 1 AND status = 'active'`,
  )
  const selectAnyById = conn.prepare('SELECT * FROM public_knowledge WHERE id = ? AND domain_key = ?')
  const selectByDomainTitle = conn.prepare('SELECT * FROM public_knowledge WHERE domain_key = ? AND title = ?')
  // UNIQUE(domain_key, title) 提供幂等冲突键；重复写入更新内容/来源并重新激活。
  const upsertStatement = conn.prepare(
    `INSERT INTO public_knowledge(id, domain_key, title, content, provenance, status, active, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, 'active', 1, ?, ?)
     ON CONFLICT(domain_key, title) DO UPDATE SET
       content = excluded.content,
       provenance = excluded.provenance,
       status = 'active',
       active = 1,
       updated_at = excluded.updated_at`,
  )
  const selectList = conn.prepare(
    `SELECT * FROM public_knowledge
      WHERE domain_key = ? AND active = 1 AND status = 'active'
      ORDER BY updated_at DESC, id DESC LIMIT ?`,
  )
  const selectSearch = conn.prepare(
    `SELECT * FROM public_knowledge
      WHERE domain_key = ? AND active = 1 AND status = 'active'
        AND (title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')
      ORDER BY updated_at DESC, id DESC LIMIT ?`,
  )
  const deactivateStatement = conn.prepare(
    `UPDATE public_knowledge SET status = 'deactivated', active = 0, updated_at = ?
      WHERE id = ? AND domain_key = ? AND active = 1`,
  )
  const selectDomains = conn.prepare(
    'SELECT domain_key, COUNT(*) AS count FROM public_knowledge WHERE active = 1 GROUP BY domain_key ORDER BY domain_key',
  )

  /** 行 → 对外记录（camelCase；active 用布尔）。 */
  function rowToRecord(row) {
    if (!row) return null
    return {
      id: row.id,
      domainKey: row.domain_key,
      title: row.title,
      content: row.content,
      provenance: parseJson(row.provenance, {}),
      status: row.status,
      active: Number(row.active) === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /** 读一条：必须显式给出且匹配 domainKey，否则 null（fail-closed，不做无域读取）。 */
  function get(id, { domainKey } = {}) {
    const domain = normalizePublicDomainKey(domainKey)
    if (domain.length === 0) return null
    const ident = String(id ?? '').trim()
    if (ident.length === 0) return null
    return rowToRecord(selectActiveById.get(ident, domain))
  }

  /**
   * 列出某域的可读条目：domainKey 必填；query 同时匹配标题与正文（子串，转义通配符）。
   * limit 夹在 1..PUBLIC_KNOWLEDGE_LIMITS.listLimit，非法值回落默认。
   */
  function list({ domainKey, query, limit = DEFAULT_LIST_LIMIT } = {}) {
    const domain = normalizePublicDomainKey(domainKey)
    if (domain.length === 0) return []
    const rawLimit = Number(limit)
    const max =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(PUBLIC_KNOWLEDGE_LIMITS.listLimit, Math.floor(rawLimit))
        : DEFAULT_LIST_LIMIT
    const keyword = typeof query === 'string' ? query.trim().slice(0, PUBLIC_KNOWLEDGE_LIMITS.query) : ''
    if (keyword.length === 0) {
      return selectList.all(domain, max).map(rowToRecord).filter(Boolean)
    }
    const pattern = `%${escapeLike(keyword)}%`
    return selectSearch.all(domain, pattern, pattern, max).map(rowToRecord).filter(Boolean)
  }

  /**
   * 幂等写入：同域同标题重复写入只更新内容/来源/更新时间，`id` 与 `created_at` 保持不变。
   * 停用过的条目再次写入会恢复成 active（幂等键不变，视为重新启用），
   * 日志仍记 `public-knowledge-upserted`，`status` 字段反映写入后的状态。
   *
   * 校验失败（空域键 / 空白或超长标题与正文 / 非法 provenance）返回 null，不写库。
   */
  function upsert({ domainKey, title, content, provenance } = {}) {
    const domain = normalizePublicDomainKey(domainKey)
    if (domain.length === 0) {
      log?.('public-knowledge-rejected', { reason: 'invalid-domain' })
      return null
    }
    const cleanTitle = normalizeTitle(title)
    if (cleanTitle.length === 0 || cleanTitle.length > PUBLIC_KNOWLEDGE_LIMITS.title) {
      log?.('public-knowledge-rejected', { reason: 'invalid-title', domain })
      return null
    }
    const cleanContent = String(content ?? '').trim()
    if (cleanContent.length === 0 || cleanContent.length > PUBLIC_KNOWLEDGE_LIMITS.content) {
      log?.('public-knowledge-rejected', { reason: 'invalid-content', domain })
      return null
    }
    const cleanProvenance = normalizeProvenance(provenance)
    if (cleanProvenance === undefined) {
      log?.('public-knowledge-rejected', { reason: 'invalid-provenance', domain })
      return null
    }
    const at = now()
    const id = shortId('pk')
    try {
      upsertStatement.run(id, domain, cleanTitle, cleanContent, JSON.stringify(cleanProvenance), at, at)
    } catch (error) {
      log?.('public-knowledge-upsert-failed', { domain, message: error?.message ?? String(error) })
      return null
    }
    // 冲突时保留原 id（幂等键是 domain_key + title），因此按幂等键回读。
    const saved = rowToRecord(
      selectByDomainTitle.get(domain, cleanTitle) ?? selectAnyById.get(id, domain),
    )
    log?.('public-knowledge-upserted', {
      id: saved?.id ?? id,
      domain,
      title: cleanTitle,
      status: saved?.status ?? 'active',
    })
    return saved
  }

  /**
   * 停用（软删除）：必须显式给出匹配的 domainKey；已停用/不存在返回 null（幂等无副作用）。
   * 返回值是停用后的完整行快照（审计用途），此后 `get()` / `list()` 都读不到它。
   */
  function deactivate(id, { domainKey, reason } = {}) {
    const domain = normalizePublicDomainKey(domainKey)
    if (domain.length === 0) {
      log?.('public-knowledge-rejected', { reason: 'invalid-domain' })
      return null
    }
    const ident = String(id ?? '').trim()
    if (ident.length === 0) return null
    const existing = rowToRecord(selectAnyById.get(ident, domain))
    if (!existing || existing.active === false) return null
    const at = now()
    try {
      deactivateStatement.run(at, ident, domain)
    } catch (error) {
      log?.('public-knowledge-deactivate-failed', { id: ident, message: error?.message ?? String(error) })
      return null
    }
    log?.('public-knowledge-deactivated', { id: ident, domain, reason: reason ?? null })
    return rowToRecord(selectAnyById.get(ident, domain))
  }

  /**
   * 系统级只读视图：有哪些域、每个域多少条可读条目。**不返回任何内容**，
   * 因此可以不带 domainKey 调用；调用方拿到域名后仍需显式带域读取。
   */
  function listDomains() {
    return selectDomains.all().map((row) => ({ domainKey: row.domain_key, count: Number(row.count) || 0 }))
  }

  return { get, list, upsert, deactivate, listDomains }
}
