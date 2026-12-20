/**
 * v3.11.0（任务书阶段 B / P1）：派生任务状态管理。
 *
 * Consolidator 的原始轮次主事务（facts/episode/summary/markConsolidated）提交后，
 * 后续 entityIngest / cognitiveIngest 作为独立持久任务执行。原始轮次永远不因派生失败
 * 回滚、删除或重写；失败任务可重试、进程重启后可恢复（processing → pending）。
 *
 * 任务幂等键：(job_type, character_id, batch_key)，batch_key 由本批 turnIds 排序拼接。
 * 同一批同一类型的任务只会有一行；重试只更新状态/attempts/last_error。
 */
import { createHash } from 'node:crypto'

export const DERIVED_JOB_TYPES = Object.freeze(['entity_ingest', 'cognitive_ingest'])
const ACTIVE_STATUSES = ['pending', 'processing', 'failed', 'retryable']

function parseTurnIds(text) {
  try {
    const value = JSON.parse(text ?? '[]')
    return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : []
  } catch {
    return []
  }
}

function rowToJob(row) {
  if (!row) return null
  return {
    jobId: row.job_id,
    jobType: row.job_type,
    characterId: row.character_id,
    sessionId: row.session_id ?? null,
    batchKey: row.batch_key,
    turnIds: parseTurnIds(row.turn_ids),
    episodeId: row.episode_id ?? null,
    status: row.status,
    attempts: Number(row.attempts) || 0,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? null,
  }
}

function deterministicJobId(jobType, characterId, batchKey) {
  return `dj-${jobType}-${createHash('sha256').update(`${jobType}|${characterId}|${batchKey}`, 'utf8').digest('hex').slice(0, 24)}`
}

export function createDerivedJobStore({ db, log, now = () => new Date().toISOString() }) {
  const insertJob = db.prepare(
    `INSERT OR IGNORE INTO memory_derived_jobs(
       job_id, job_type, character_id, session_id, batch_key, turn_ids, episode_id, status,
       attempts, last_error, created_at, updated_at, completed_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?, NULL)`,
  )
  const selectJobs = db.prepare(
    `SELECT * FROM memory_derived_jobs
      WHERE (? IS NULL OR character_id = ?) AND (? IS NULL OR session_id = ?)`,
  )
  const selectPending = db.prepare(
    `SELECT * FROM memory_derived_jobs
      WHERE status IN ('pending','processing','failed','retryable')
        AND (? IS NULL OR character_id = ?) AND (? IS NULL OR session_id = ?)
      ORDER BY created_at ASC, job_id ASC`,
  )
  const markProcessingStmt = db.prepare(
    `UPDATE memory_derived_jobs
        SET status = 'processing', attempts = attempts + 1, updated_at = ?, last_error = NULL
      WHERE job_id = ? AND status <> 'completed'`,
  )
  const markCompletedStmt = db.prepare(
    `UPDATE memory_derived_jobs
        SET status = 'completed', completed_at = ?, updated_at = ?, last_error = NULL
      WHERE job_id = ?`,
  )
  const markFailedStmt = db.prepare(
    `UPDATE memory_derived_jobs
        SET status = 'failed', last_error = ?, updated_at = ?
      WHERE job_id = ?`,
  )
  const retryStmt = db.prepare(
    `UPDATE memory_derived_jobs SET status = 'pending', updated_at = ? WHERE job_id = ? AND status <> 'completed'`,
  )
  const recoverStmt = db.prepare(
    `UPDATE memory_derived_jobs
        SET status = 'pending', updated_at = ?,
            last_error = COALESCE(last_error, 'recovered-after-crash')
      WHERE status = 'processing'
        AND (? IS NULL OR character_id = ?) AND (? IS NULL OR session_id = ?)`,
  )

  function normalizeParams(characterId, sessionId) {
    return {
      characterId: typeof characterId === 'string' && characterId.length > 0 ? characterId : null,
      sessionId: typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null,
    }
  }

  /** 幂等入队：同一 (type, character, turnIds) 永远只产生一行任务。 */
  function enqueue({ characterId, sessionId = null, turnIds = [], episodeId = null, jobTypes = DERIVED_JOB_TYPES } = {}) {
    const scope = typeof characterId === 'string' ? characterId.trim() : ''
    if (scope.length === 0) return { inserted: 0, jobIds: [] }
    const ids = [...new Set((Array.isArray(turnIds) ? turnIds : []).filter((id) => typeof id === 'string' && id.length > 0))]
    if (ids.length === 0) return { inserted: 0, jobIds: [] }
    const batchKey = ids.join(',')
    const at = now()
    let inserted = 0
    const jobIds = []
    for (const jobType of Array.isArray(jobTypes) ? jobTypes : []) {
      if (!DERIVED_JOB_TYPES.includes(jobType)) continue
      const jobId = deterministicJobId(jobType, scope, batchKey)
      const result = insertJob.run(
        jobId,
        jobType,
        scope,
        typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null,
        batchKey,
        JSON.stringify(ids),
        typeof episodeId === 'string' && episodeId.length > 0 ? episodeId : null,
        at,
        at,
      )
      inserted += Number(result.changes) || 0
      jobIds.push(jobId)
    }
    return { inserted, jobIds }
  }

  function listPending({ characterId, sessionId } = {}) {
    const params = normalizeParams(characterId, sessionId)
    return selectPending
      .all(params.characterId, params.characterId, params.sessionId, params.sessionId)
      .map(rowToJob)
  }

  function list({ characterId, sessionId } = {}) {
    const params = normalizeParams(characterId, sessionId)
    return selectJobs
      .all(params.characterId, params.characterId, params.sessionId, params.sessionId)
      .map(rowToJob)
  }

  function markProcessing(jobId) {
    const result = markProcessingStmt.run(now(), String(jobId ?? ''))
    return Number(result.changes) || 0
  }

  function markCompleted(jobId) {
    const at = now()
    const result = markCompletedStmt.run(at, at, String(jobId ?? ''))
    return Number(result.changes) || 0
  }

  function markFailed(jobId, error) {
    const message = String(error?.message ?? error ?? 'derived-job-failed').slice(0, 1000)
    const result = markFailedStmt.run(message, now(), String(jobId ?? ''))
    return Number(result.changes) || 0
  }

  function retry(jobId) {
    const result = retryStmt.run(now(), String(jobId ?? ''))
    return Number(result.changes) || 0
  }

  /** 进程启动/恢复时把未完成的 processing 任务重新标为 pending（保留 attempts/last_error）。 */
  function recover({ characterId, sessionId } = {}) {
    const params = normalizeParams(characterId, sessionId)
    const result = recoverStmt.run(now(), params.characterId, params.characterId, params.sessionId, params.sessionId)
    log?.('derived-jobs-recovered', { count: Number(result.changes) || 0 })
    return Number(result.changes) || 0
  }

  function counts() {
    const rows = db
      .prepare('SELECT status, COUNT(*) AS c FROM memory_derived_jobs GROUP BY status')
      .all()
    const result = { pending: 0, processing: 0, completed: 0, failed: 0, retryable: 0 }
    for (const row of rows) result[row.status] = Number(row.c) || 0
    result.total = Object.values(result).reduce((sum, value) => sum + Number(value || 0), 0)
    return result
  }

  return {
    enqueue,
    list,
    listPending,
    markProcessing,
    markCompleted,
    markFailed,
    retry,
    recover,
    counts,
  }
}
