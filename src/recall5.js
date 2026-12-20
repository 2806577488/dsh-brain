/**
 * v3.12.0（任务书 Phase 5 实现 D1/D2）：
 * 原始长期记忆的统一检索入口、可重建倒排索引、原文精确定位。
 *
 * 本模块只读 `memory_turns` 作为原文权威；`memory_search_terms` 是可删除/可重建的派生索引。
 * 所有 API 都以已解析的 characterId 为必填作用域，调用方（memory.js）负责边界校验。
 */
import { termsOf } from './learning.js'
import { createHash } from 'node:crypto'

const SEARCH_SOURCES = ['turn']
const ANCHOR_KINDS = ['task', 'topic', 'entity', 'episode', 'question', 'recalled_ref', 'inference', 'clue']
const SEARCH_SCHEMA_SQL =
  "CREATE TABLE IF NOT EXISTS memory_search_terms (character_id TEXT NOT NULL, source_type TEXT NOT NULL DEFAULT 'turn', source_id TEXT NOT NULL, term TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, PRIMARY KEY(character_id, source_type, source_id, term))"
const SEARCH_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_memory_search_terms_lookup ON memory_search_terms(character_id, source_type, term)'

function parseCursor(value) {
  const number = Number.isFinite(Number(value)) ? Math.floor(Number(value)) : 0
  return Math.max(0, number)
}

function turnRowToEvidence(row, { score = 0, matchedTerms = [] } = {}) {
  return {
    kind: 'turn',
    id: row.id,
    characterId: row.character_id,
    derived: false,
    trust: 'verified-original',
    sourceTurnId: row.id,
    sourceTurnIds: [row.id],
    sourceEpisodeId: null,
    sessionId: row.session_id,
    seq: row.seq,
    at: row.at,
    user: row.user_text,
    assistant: row.assistant_text,
    text: `${row.user_text}\n${row.assistant_text}`,
    originalText: { user: row.user_text, assistant: row.assistant_text },
    score,
    matchedTerms,
  }
}

export function createRecall5Store({ handle, log = () => {}, now = () => new Date().toISOString() }) {
  const db = handle.db
  // v3.12.6（P1/Phase 5 性能）：召回结果缓存必须按角色作用域；缓存丢失/失效不影响长期记忆。
  const searchCache = new Map()
  const cacheStats = { hits: 0, misses: 0 }
  const cloneResult = (value) => JSON.parse(JSON.stringify(value))
  const clearSearchCache = () => searchCache.clear()
  function ensureSearchSchema() {
    try {
      db.exec(SEARCH_SCHEMA_SQL)
      db.exec(SEARCH_INDEX_SQL)
    } catch (error) {
      log('recall5-index-schema-ensure-failed', { message: error?.message ?? String(error) })
    }
  }
  ensureSearchSchema()
  const insertTerm = db.prepare(
    `INSERT OR REPLACE INTO memory_search_terms(character_id, source_type, source_id, term, weight, updated_at)
     VALUES(?, 'turn', ?, ?, ?, ?)`,
  )
  const deleteTurnTerms = db.prepare(
    "DELETE FROM memory_search_terms WHERE character_id = ? AND source_type = 'turn' AND source_id = ?",
  )

  function normalizeTerms(text) {
    try {
      return [...new Set(termsOf(String(text ?? ''), 80))].filter((term) => typeof term === 'string' && term.length > 0)
    } catch {
      return []
    }
  }

  /**
   * 增量写一轮原文的索引（幂等：先删该轮旧索引再写）。
   * 永不修改 memory_turns；索引写失败只影响本次索引覆盖，可在后续 ensure/rebuild 补齐。
   */
  function indexTurn(turn) {
    const characterId = typeof turn?.characterId === 'string' ? turn.characterId : ''
    const id = typeof turn?.id === 'string' ? turn.id : ''
    if (characterId.length === 0 || id.length === 0) return 0
    const terms = normalizeTerms(`${turn.user ?? ''}\n${turn.assistant ?? ''}`)
    try {
      handle.transaction(() => {
        deleteTurnTerms.run(characterId, id)
        const at = now()
        for (const term of terms) insertTerm.run(characterId, id, term, 1, at)
      })
      clearSearchCache()
      return terms.length
    } catch (error) {
      log('recall5-index-failed', { characterId, turnId: id, message: error?.message ?? String(error) })
      return 0
    }
  }

  /** 给尚无索引行（或索引不完整）的原文补齐索引（有上限的批处理，直到查无缺失）。 */
  function ensureTurnIndex(characterId, max = 5000) {
    if (typeof characterId !== 'string' || characterId.length === 0) return 0
    // 快速覆盖检查：角色原文数 == 已索引的不同 turn 数时无需逐行 NOT EXISTS（避免每次请求全扫）。
    try {
      const turnCount =
        Number(db.prepare('SELECT COUNT(*) AS c FROM memory_turns WHERE character_id = ?').get(characterId)?.c) || 0
      const indexedCount =
        Number(
          db
            .prepare(
              "SELECT COUNT(DISTINCT source_id) AS c FROM memory_search_terms WHERE character_id = ? AND source_type = 'turn'",
            )
            .get(characterId)?.c,
        ) || 0
      if (indexedCount >= turnCount) return 0
    } catch {
      /* 覆盖检查失败时继续走精确补建路径 */
    }
    let totalIndexed = 0
    let remaining = Math.max(0, Number(max) || 0)
    while (remaining > 0) {
      const rows = db
        .prepare(
          `SELECT t.id, t.character_id, t.user_text, t.assistant_text
             FROM memory_turns t
            WHERE t.character_id = ?
              AND NOT EXISTS (
                SELECT 1 FROM memory_search_terms s
                 WHERE s.character_id = t.character_id AND s.source_type = 'turn' AND s.source_id = t.id
              )
            ORDER BY t.rowid ASC LIMIT ?`,
        )
        .all(characterId, Math.min(500, remaining))
      if (rows.length === 0) break
      for (const row of rows) {
        totalIndexed += indexTurn({ id: row.id, characterId: row.character_id, user: row.user_text, assistant: row.assistant_text }) > 0 ? 1 : 0
        remaining -= 1
      }
      if (rows.length < Math.min(500, remaining + rows.length)) break
    }
    return totalIndexed
  }

  /** 只重建索引表（不改源表）；返回本轮纳入索引的轮次数（含空词轮）。 */
  function rebuildIndex(characterId) {
    const role = typeof characterId === 'string' && characterId.length > 0 ? characterId : null
    let indexed = 0
    try {
      ensureSearchSchema()
      handle.transaction(() => {
        if (role === null) db.prepare("DELETE FROM memory_search_terms WHERE source_type = 'turn'").run()
        else db.prepare("DELETE FROM memory_search_terms WHERE character_id = ? AND source_type = 'turn'").run(role)
        const rows = db
          .prepare('SELECT id, character_id, user_text, assistant_text FROM memory_turns WHERE (? IS NULL OR character_id = ?) ORDER BY rowid ASC')
          .all(role, role)
        for (const row of rows) {
          indexTurn({ id: row.id, characterId: row.character_id, user: row.user_text, assistant: row.assistant_text })
          indexed += 1
        }
      })
      log('recall5-index-rebuilt', { characterId: role, turns: indexed })
      clearSearchCache()
      return indexed
    } catch (error) {
      log('recall5-index-rebuild-failed', { characterId: role, message: error?.message ?? String(error) })
      return -1
    }
  }

  function indexStats(characterId) {
    try {
      const terms = db
        .prepare("SELECT COUNT(*) AS c FROM memory_search_terms WHERE source_type = 'turn' AND (? IS NULL OR character_id = ?)")
        .get(characterId ?? null, characterId ?? null).c
      const turns = db
        .prepare(
          `SELECT COUNT(DISTINCT t.id) AS c FROM memory_turns t
             JOIN memory_search_terms s ON s.character_id = t.character_id AND s.source_type = 'turn' AND s.source_id = t.id
            WHERE (? IS NULL OR t.character_id = ?)`,
        )
        .get(characterId ?? null, characterId ?? null).c
      return {
        terms: Number(terms) || 0,
        indexedTurns: Number(turns) || 0,
        cacheEntries: searchCache.size,
        cacheHits: cacheStats.hits,
        cacheMisses: cacheStats.misses,
      }
    } catch {
      return { terms: 0, indexedTurns: 0 }
    }
  }

  /** 把查询拆成索引词项；同时返回原始查询用于精确短语命中。 */
  function queryTerms(query) {
    return normalizeTerms(query).slice(0, 24)
  }

  /**
   * 原始记忆检索：索引词项 + 精确短语（LIKE）合并；返回带分页 cursor 的原文证据。
   * 角色必须由调用方解析且传入；这里最后仍有 character_id 校验。
   */
  function searchTurns({ characterId, query, limit = 10, cursor = 0, exactOnly = false } = {}) {
    const role = typeof characterId === 'string' ? characterId : ''
    const q = String(query ?? '').trim()
    if (role.length === 0) return { ok: false, reason: 'character-required', evidence: [], total: 0 }
    if (q.length === 0) return { ok: false, reason: 'query-required', evidence: [], total: 0 }
    const max = Math.min(100, Math.max(1, Number(limit) || 10))
    const offset = parseCursor(cursor)
    const cacheKey = `${role}\u0000${q}\u0000${max}\u0000${offset}\u0000${exactOnly ? 1 : 0}`
    if (searchCache.has(cacheKey)) {
      cacheStats.hits += 1
      return cloneResult(searchCache.get(cacheKey))
    }
    cacheStats.misses += 1
    try {
      ensureTurnIndex(role)
      const terms = queryTerms(q)
      const hits = new Map()
      if (!exactOnly && terms.length > 0) {
        const placeholders = terms.map(() => '?').join(',')
        for (const row of db
          .prepare(
            `SELECT source_id, COUNT(DISTINCT term) AS hits
               FROM memory_search_terms
              WHERE character_id = ? AND source_type = 'turn' AND term IN (${placeholders})
              GROUP BY source_id`,
          )
          .all(role, ...terms)) {
          hits.set(row.source_id, Number(row.hits) || 0)
        }
      }
      // 精确文本匹配：即使索引词项缺失，原文完整可查（SQLite LIKE，非全库跨角色）。
      // 索引已有足够候选时不做 LIKE 兜底扫描（性能：避免每次查询都扫描该角色全部原文）。
      if (q.length >= 2 && (exactOnly || hits.size < 3)) {
        const like = `%${q.replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
        for (const row of db
          .prepare(
            `SELECT id FROM memory_turns
              WHERE character_id = ? AND (user_text LIKE ? ESCAPE '\\' OR assistant_text LIKE ? ESCAPE '\\')
              ORDER BY rowid DESC`,
          )
          .all(role, like, like)) {
          hits.set(row.id, (hits.get(row.id) ?? 0) + 0.75)
        }
      }
      if (hits.size === 0) {
        const result = { ok: false, reason: 'no-evidence', query: q, evidence: [], total: 0, nextCursor: null, hasMore: false, terms }
        if (searchCache.size >= 256) searchCache.delete(searchCache.keys().next().value)
        searchCache.set(cacheKey, cloneResult(result))
        return result
      }
      // 批量取原文（避免对每个候选反复 prepare/execute；候选数可能上千）。
      const rowsById = new Map()
      const hitIds = [...hits.keys()]
      for (let i = 0; i < hitIds.length; i += 400) {
        const chunk = hitIds.slice(i, i + 400)
        const placeholders = chunk.map(() => '?').join(',')
        for (const row of db
          .prepare(
            `SELECT id, session_id, seq, at, user_text, assistant_text, character_id FROM memory_turns
              WHERE character_id = ? AND id IN (${placeholders})`,
          )
          .all(role, ...chunk)) {
          rowsById.set(row.id, row)
        }
      }
      const rows = []
      for (const [id, weight] of hits) {
        const row = rowsById.get(id)
        if (row) rows.push({ row, score: Number(weight) || 0 })
      }
      rows.sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score
        const ta = Date.parse(left.row.at ?? '') || 0
        const tb = Date.parse(right.row.at ?? '') || 0
        if (tb !== ta) return tb - ta
        return String(right.row.id).localeCompare(String(left.row.id))
      })
      const total = rows.length
      const page = rows.slice(offset, offset + max)
      // 只为本页结果查匹配词项（不把全部命中的中间信息做成 N+1 查询）。
      const matchedBySource = new Map()
      if (terms.length > 0 && page.length > 0) {
        try {
          const pageIds = page.map((item) => item.row.id)
          const placeholders = pageIds.map(() => '?').join(',')
          const termPlaceholders = terms.map(() => '?').join(',')
          for (const item of db
            .prepare(
              `SELECT source_id, term FROM memory_search_terms
                WHERE character_id = ? AND source_type = 'turn' AND term IN (${termPlaceholders})
                  AND source_id IN (${placeholders})`,
            )
            .all(role, ...terms, ...pageIds)) {
            const list = matchedBySource.get(item.source_id) ?? []
            list.push(item.term)
            matchedBySource.set(item.source_id, list)
          }
        } catch {
          /* matchedTerms 只用于解释，失败不影响召回 */
        }
      }
      const evidence = page.map((item) =>
        turnRowToEvidence(item.row, { score: item.score, matchedTerms: matchedBySource.get(item.row.id) ?? [] }),
      )
      const nextCursor = offset + max < total ? String(offset + max) : null
      const result = {
        ok: true,
        query: q,
        terms,
        evidence,
        total,
        nextCursor,
        hasMore: nextCursor !== null,
      }
      if (searchCache.size >= 256) searchCache.delete(searchCache.keys().next().value)
      searchCache.set(cacheKey, cloneResult(result))
      return cloneResult(result)
    } catch (error) {
      log('recall5-search-failed', { characterId: role, message: error?.message ?? String(error) })
      return { ok: false, reason: 'index-or-query-failed', error: error?.message ?? String(error), evidence: [], total: 0 }
    }
  }

  /** 只返回原文轮次（完整 user/assistant），绝不返回摘要/事实替代。 */
  function recallOriginal({ characterId, query, limit = 5, cursor = 0 } = {}) {
    const result = searchTurns({ characterId, query, limit, cursor })
    if (!result.ok) return result
    return {
      ...result,
      turns: result.evidence.map((item) => ({
        id: item.id,
        characterId: item.characterId,
        sessionId: item.sessionId,
        seq: item.seq,
        at: item.at,
        user: item.user,
        assistant: item.assistant,
      })),
    }
  }

  function recallTurn({ characterId, turnId } = {}) {
    const role = typeof characterId === 'string' ? characterId : ''
    if (role.length === 0) return { ok: false, reason: 'character-required' }
    if (typeof turnId !== 'string' || turnId.length === 0) return { ok: false, reason: 'turn-id-required' }
    try {
      const row = db
        .prepare('SELECT id, session_id, seq, at, user_text, assistant_text, character_id FROM memory_turns WHERE id = ?')
        .get(turnId)
      if (!row) return { ok: false, reason: 'source-missing' }
      if (row.character_id !== role) return { ok: false, reason: 'character-mismatch' }
      return { ok: true, evidence: turnRowToEvidence(row), turn: turnRowToEvidence(row) }
    } catch (error) {
      return { ok: false, reason: 'read-failed', error: error?.message ?? String(error) }
    }
  }

  /** 以某原始轮次为锚点读取同角色/同会话的完整原文窗口（按 seq 排序）。 */
  function recallTurnContext({ characterId, turnId, before = 3, after = 3 } = {}) {
    const anchor = recallTurn({ characterId, turnId })
    if (!anchor.ok) return anchor
    const row = anchor.turn
    const radiusBefore = Math.max(0, Math.min(50, Number(before) || 0))
    const radiusAfter = Math.max(0, Math.min(50, Number(after) || 0))
    if (row.sessionId === null || row.seq === null) {
      return { ok: true, anchor: anchor.turn, turns: [anchor.turn], before: 0, after: 0 }
    }
    try {
      const rows = db
        .prepare(
          `SELECT id, session_id, seq, at, user_text, assistant_text, character_id FROM memory_turns
            WHERE character_id = ? AND session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq ASC, rowid ASC`,
        )
        .all(row.characterId, row.sessionId, row.seq - radiusBefore, row.seq + radiusAfter)
      return { ok: true, anchor: anchor.turn, turns: rows.map((item) => turnRowToEvidence(item)) }
    } catch (error) {
      return { ok: false, reason: 'read-failed', error: error?.message ?? String(error) }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 5 D4：从锚点/引用继续追溯（实体 / Episode / 观点 / 时间 / 原文上下文）
  // -------------------------------------------------------------------------
  function pageEvidence(evidence, limit, cursor) {
    const max = Math.min(100, Math.max(1, Number(limit) || 20))
    const offset = parseCursor(cursor)
    const total = evidence.length
    const page = evidence.slice(offset, offset + max)
    const nextCursor = offset + max < total ? String(offset + max) : null
    return { ok: true, evidence: page, total, nextCursor, hasMore: nextCursor !== null }
  }

  function turnById(characterId, id) {
    if (typeof id !== 'string' || id.length === 0) return null
    const row = db
      .prepare('SELECT id, session_id, seq, at, user_text, assistant_text, character_id FROM memory_turns WHERE id = ? AND character_id = ?')
      .get(id, characterId)
    return row ? turnRowToEvidence(row) : null
  }

  function expandEntity({ characterId, entityId, limit = 20, cursor = 0 } = {}) {
    const role = typeof characterId === 'string' ? characterId : ''
    if (role.length === 0) return { ok: false, reason: 'character-required', evidence: [] }
    const entity = db.prepare('SELECT id, name, kind, character_id FROM entities WHERE id = ?').get(entityId)
    if (!entity) return { ok: false, reason: 'source-missing', evidence: [] }
    if (entity.character_id !== role) return { ok: false, reason: 'character-mismatch', evidence: [] }
    const facts = db
      .prepare('SELECT * FROM entity_facts WHERE entity_id = ? ORDER BY COALESCE(at, created_at) DESC, id ASC')
      .all(entityId)
    const turns = db
      .prepare(
        `SELECT t.id, t.session_id, t.seq, t.at, t.user_text, t.assistant_text, t.character_id
           FROM entity_turns et JOIN memory_turns t ON t.id = et.turn_id
          WHERE et.entity_id = ? AND t.character_id = ? ORDER BY t.rowid DESC`,
      )
      .all(entityId, role)
    const evidence = []
    for (const fact of facts) {
      const source = fact.turn_id ? turnById(role, fact.turn_id) : null
      evidence.push({
        kind: 'entity_fact',
        id: fact.id,
        characterId: role,
        derived: true,
        trust: source ? 'derived-with-source' : 'derived-unverified',
        sourceTurnId: source ? source.id : null,
        sourceTurnIds: source ? [source.id] : [],
        sourceEpisodeId: null,
        sessionId: fact.session_id ?? null,
        at: fact.at ?? fact.created_at,
        text: fact.text,
        provenance: { entityId, kind: fact.kind },
      })
    }
    for (const turn of turns) evidence.push(turnRowToEvidence(turn))
    return { ...pageEvidence(evidence, limit, cursor), entity: { id: entity.id, name: entity.name, kind: entity.kind } }
  }

  function expandEpisode({ characterId, episodeId, limit = 20, cursor = 0 } = {}) {
    const role = typeof characterId === 'string' ? characterId : ''
    if (role.length === 0) return { ok: false, reason: 'character-required', evidence: [] }
    const episode = db.prepare('SELECT * FROM memory_episodes WHERE id = ?').get(episodeId)
    if (!episode) return { ok: false, reason: 'source-missing', evidence: [] }
    if (episode.character_id !== role) return { ok: false, reason: 'character-mismatch', evidence: [] }
    let turnIds = []
    try {
      const parsed = JSON.parse(episode.turn_ids ?? '[]')
      if (Array.isArray(parsed)) turnIds = parsed.filter((id) => typeof id === 'string')
    } catch {
      turnIds = []
    }
    const turns = []
    for (const turnId of turnIds) {
      const item = turnById(role, turnId)
      if (item) turns.push(item)
    }
    const observations = db
      .prepare('SELECT * FROM observations WHERE character_id = ? AND episode_id = ? ORDER BY rowid ASC')
      .all(role, episodeId)
    const evidence = [
      {
        kind: 'episode',
        id: episode.id,
        characterId: role,
        derived: true,
        trust: turns.length > 0 ? 'derived-with-source' : 'derived-unverified',
        sourceTurnId: turns[0]?.id ?? null,
        sourceTurnIds: turns.map((item) => item.id),
        sourceEpisodeId: episode.id,
        sessionId: episode.session_id ?? null,
        at: episode.at ?? episode.created_at,
        text: episode.summary,
        provenance: { terms: episode.terms ?? '', salience: episode.salience ?? null },
      },
      ...turns,
      ...observations.map((row) => ({
        kind: 'observation',
        id: row.id,
        characterId: role,
        derived: true,
        trust: row.source_turn_id && turnById(role, row.source_turn_id) ? 'derived-with-source' : 'derived-unverified',
        sourceTurnId: row.source_turn_id ?? null,
        sourceTurnIds: row.source_turn_id ? [row.source_turn_id] : [],
        sourceEpisodeId: row.episode_id ?? null,
        sessionId: null,
        at: row.observed_at ?? row.created_at,
        text: row.content,
        confidence: Number(row.confidence) || 0,
        provenance: { observationType: row.observation_type, sourceType: row.source_type },
      })),
    ]
    return pageEvidence(evidence, limit, cursor)
  }

  function expandBelief({ characterId, beliefId, limit = 20, cursor = 0 } = {}) {
    const role = typeof characterId === 'string' ? characterId : ''
    if (role.length === 0) return { ok: false, reason: 'character-required', evidence: [] }
    const belief = db.prepare('SELECT * FROM beliefs WHERE id = ?').get(beliefId)
    if (!belief) return { ok: false, reason: 'source-missing', evidence: [] }
    if (belief.character_id !== role) return { ok: false, reason: 'character-mismatch', evidence: [] }
    const changes = db
      .prepare('SELECT * FROM belief_changes WHERE belief_id = ? AND character_id = ? ORDER BY at ASC, id ASC')
      .all(beliefId, role)
    const refs = []
    try {
      const parsed = JSON.parse(belief.evidence_refs ?? '[]')
      if (Array.isArray(parsed)) refs.push(...parsed)
    } catch {
      /* ignore */
    }
    const turnIds = [...new Set([belief.source_turn_id, ...changes.map((item) => item.source_turn_id), ...refs].filter((id) => typeof id === 'string' && id.length > 0))]
    const turns = turnIds.map((id) => turnById(role, id)).filter(Boolean)
    const evidence = [
      {
        kind: 'belief',
        id: belief.id,
        characterId: role,
        derived: true,
        trust: turns.length > 0 ? 'derived-with-source' : 'derived-unverified',
        sourceTurnId: turns[0]?.id ?? null,
        sourceTurnIds: turns.map((item) => item.id),
        sourceEpisodeId: null,
        sessionId: null,
        at: belief.updated_at ?? belief.created_at,
        text: belief.proposition,
        confidence: Number(belief.confidence) || 0,
        provenance: { status: belief.status, sourceType: belief.source_type },
      },
      ...turns,
      ...changes.map((row) => ({
        kind: 'belief_change',
        id: row.id,
        characterId: role,
        derived: true,
        trust: 'derived-with-source',
        sourceTurnId: row.source_turn_id ?? null,
        sourceTurnIds: row.source_turn_id ? [row.source_turn_id] : [],
        sourceEpisodeId: null,
        sessionId: null,
        at: row.at,
        text: `${row.change_type}: ${row.old_status ?? ''} → ${row.new_status ?? ''}`.trim(),
        provenance: { beliefId, reason: row.reason ?? null, oldConfidence: row.old_confidence, newConfidence: row.new_confidence },
      })),
    ]
    return pageEvidence(evidence, limit, cursor)
  }

  function expandTime({ characterId, from, to, limit = 20, cursor = 0 } = {}) {
    const role = typeof characterId === 'string' ? characterId : ''
    if (role.length === 0) return { ok: false, reason: 'character-required', evidence: [] }
    if (typeof from !== 'string' && typeof to !== 'string') return { ok: false, reason: 'time-range-required', evidence: [] }
    const lower = typeof from === 'string' && from.length > 0 ? from : '0000'
    const upper = typeof to === 'string' && to.length > 0 ? to : '9999'
    const rows = db
      .prepare(
        `SELECT id, session_id, seq, at, user_text, assistant_text, character_id FROM memory_turns
          WHERE character_id = ? AND at >= ? AND at <= ? ORDER BY at ASC, rowid ASC`,
      )
      .all(role, lower, upper)
    return pageEvidence(rows.map((row) => turnRowToEvidence(row)), limit, cursor)
  }

  function expand({ characterId, kind, id, turnId, entityId, episodeId, beliefId, from, to, before = 3, after = 3, limit = 20, cursor = 0 } = {}) {
    const refKind = kind ?? 'turn'
    if (refKind === 'turn') {
      const result = recallTurnContext({ characterId, turnId: id ?? turnId, before, after })
      if (!result.ok) return result
      return { ...pageEvidence(result.turns, limit, cursor), anchor: result.anchor }
    }
    if (refKind === 'entity') return expandEntity({ characterId, entityId: id ?? entityId, limit, cursor })
    if (refKind === 'episode') return expandEpisode({ characterId, episodeId: id ?? episodeId, limit, cursor })
    if (refKind === 'belief') return expandBelief({ characterId, beliefId: id ?? beliefId, limit, cursor })
    if (refKind === 'time') return expandTime({ characterId, from, to, limit, cursor })
    return { ok: false, reason: 'unsupported-expand-kind', evidence: [] }
  }

  // -------------------------------------------------------------------------
  // Phase 5 D3：工作记忆锚点（可丢失/可重建，不存长期原文）
  // -------------------------------------------------------------------------
  const selectAnchors = db.prepare(
    `SELECT * FROM recall_anchors
      WHERE character_id = ? AND (? IS NULL OR session_id = ?)
        AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY updated_at DESC, anchor_id ASC`,
  )
  const upsertAnchor = db.prepare(
    `INSERT INTO recall_anchors(anchor_id, character_id, session_id, kind, key, value_json,
       source_turn_id, source_episode_id, created_at, updated_at, expires_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(character_id, session_id, kind, key) DO UPDATE SET
       value_json = excluded.value_json,
       source_turn_id = COALESCE(excluded.source_turn_id, recall_anchors.source_turn_id),
       source_episode_id = COALESCE(excluded.source_episode_id, recall_anchors.source_episode_id),
       updated_at = excluded.updated_at,
       expires_at = excluded.expires_at`,
  )
  const deleteAnchors = db.prepare(
    'DELETE FROM recall_anchors WHERE character_id = ? AND (? IS NULL OR session_id = ?)',
  )

  function anchorId(characterId, sessionId, kind, key) {
    return `anchor-${createHash('sha256').update(`${characterId}|${sessionId}|${kind}|${key}`, 'utf8').digest('hex').slice(0, 24)}`
  }

  function rowToAnchor(row) {
    if (!row) return null
    let value = null
    try {
      value = JSON.parse(row.value_json ?? 'null')
    } catch {
      value = row.value_json ?? null
    }
    return {
      anchorId: row.anchor_id,
      characterId: row.character_id,
      sessionId: row.session_id,
      kind: row.kind,
      key: row.key,
      value,
      sourceTurnId: row.source_turn_id ?? null,
      sourceEpisodeId: row.source_episode_id ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at ?? null,
    }
  }

  function anchors({ characterId, sessionId = null } = {}) {
    if (typeof characterId !== 'string' || characterId.length === 0) return []
    const sid = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null
    try {
      return selectAnchors.all(characterId, sid, sid, now()).map(rowToAnchor)
    } catch (error) {
      log('recall5-anchor-list-failed', { message: error?.message ?? String(error) })
      return []
    }
  }

  function setAnchor({
    characterId,
    sessionId,
    kind,
    key = 'default',
    value = null,
    sourceTurnId = null,
    sourceEpisodeId = null,
    expiresAt = null,
  } = {}) {
    const role = typeof characterId === 'string' ? characterId : ''
    const sid = typeof sessionId === 'string' ? sessionId : ''
    if (role.length === 0 || sid.length === 0) return { ok: false, reason: 'scope-required' }
    if (!ANCHOR_KINDS.includes(kind)) return { ok: false, reason: 'invalid-anchor-kind' }
    const anchorKey = typeof key === 'string' && key.length > 0 ? key : 'default'
    const at = now()
    let valueJson
    try {
      valueJson = JSON.stringify(value === undefined ? null : value)
    } catch {
      return { ok: false, reason: 'value-not-serializable' }
    }
    try {
      upsertAnchor.run(
        anchorId(role, sid, kind, anchorKey),
        role,
        sid,
        kind,
        anchorKey,
        valueJson,
        typeof sourceTurnId === 'string' && sourceTurnId.length > 0 ? sourceTurnId : null,
        typeof sourceEpisodeId === 'string' && sourceEpisodeId.length > 0 ? sourceEpisodeId : null,
        at,
        at,
        typeof expiresAt === 'string' && expiresAt.length > 0 ? expiresAt : null,
      )
      return { ok: true, anchor: anchors({ characterId: role, sessionId: sid }).find((item) => item.kind === kind && item.key === anchorKey) ?? null }
    } catch (error) {
      log('recall5-anchor-set-failed', { message: error?.message ?? String(error) })
      return { ok: false, reason: 'anchor-write-failed', error: error?.message ?? String(error) }
    }
  }

  function clearAnchors({ characterId, sessionId = null } = {}) {
    const role = typeof characterId === 'string' ? characterId : ''
    if (role.length === 0) return 0
    const sid = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null
    try {
      const result = deleteAnchors.run(role, sid, sid)
      return Number(result.changes) || 0
    } catch (error) {
      log('recall5-anchor-clear-failed', { message: error?.message ?? String(error) })
      return 0
    }
  }

  /**
   * 从当前任务文本/实体/Episode/问题重建锚点：只清空并重写该角色+会话的锚点行，
   * 绝不碰 memory_turns / facts / episodes 等长期记忆。
   */
  function rebuildAnchors({
    characterId,
    sessionId,
    task = '',
    text = '',
    entities = [],
    episodes = [],
    questions = [],
    recalledRefs = [],
    inferences = [],
    clues = [],
  } = {}) {
    const role = typeof characterId === 'string' ? characterId : ''
    const sid = typeof sessionId === 'string' ? sessionId : ''
    if (role.length === 0 || sid.length === 0) return { ok: false, reason: 'scope-required' }
    const termSource = String(task || text || '').trim()
    const terms = normalizeTerms(termSource).slice(0, 16)
    handle.transaction(() => {
      deleteAnchors.run(role, sid, sid)
      if (typeof task === 'string' && task.trim().length > 0) {
        setAnchor({ characterId: role, sessionId: sid, kind: 'task', key: 'current', value: task.trim() })
      }
      for (const term of terms) setAnchor({ characterId: role, sessionId: sid, kind: 'topic', key: term, value: { term } })
      for (const entity of Array.isArray(entities) ? entities : []) {
        const id = typeof entity === 'string' ? entity : entity?.id
        if (typeof id === 'string' && id.length > 0) {
          setAnchor({ characterId: role, sessionId: sid, kind: 'entity', key: id, value: entity })
        }
      }
      for (const episode of Array.isArray(episodes) ? episodes : []) {
        const id = typeof episode === 'string' ? episode : episode?.id
        if (typeof id === 'string' && id.length > 0) {
          setAnchor({ characterId: role, sessionId: sid, kind: 'episode', key: id, value: episode })
        }
      }
      for (const question of Array.isArray(questions) ? questions : []) {
        if (typeof question === 'string' && question.trim().length > 0) {
          setAnchor({ characterId: role, sessionId: sid, kind: 'question', key: question.trim().slice(0, 200), value: { question } })
        }
      }
      for (const ref of Array.isArray(recalledRefs) ? recalledRefs : []) {
        const refId = typeof ref === 'string' ? ref : ref?.id
        if (typeof refId === 'string' && refId.length > 0) {
          setAnchor({
            characterId: role,
            sessionId: sid,
            kind: 'recalled_ref',
            key: refId,
            value: ref,
            sourceTurnId: typeof ref === 'object' && ref !== null ? ref.sourceTurnId ?? (ref.kind === 'turn' ? refId : null) : refId,
          })
        }
      }
      for (const item of Array.isArray(inferences) ? inferences : []) {
        if (typeof item === 'string' && item.trim().length > 0) {
          setAnchor({ characterId: role, sessionId: sid, kind: 'inference', key: item.trim().slice(0, 200), value: { inference: item } })
        }
      }
      for (const clue of Array.isArray(clues) ? clues : []) {
        if (typeof clue === 'string' && clue.trim().length > 0) {
          setAnchor({ characterId: role, sessionId: sid, kind: 'clue', key: clue.trim().slice(0, 200), value: { clue } })
        }
      }
    })
    return { ok: true, anchors: anchors({ characterId: role, sessionId: sid }) }
  }

  return {
    indexTurn,
    ensureTurnIndex,
    rebuildIndex,
    indexStats,
    searchTurns,
    recallOriginal,
    recallTurn,
    recallTurnContext,
    expand,
    anchors,
    setAnchor,
    clearAnchors,
    rebuildAnchors,
    SEARCH_SOURCES,
  }
}
