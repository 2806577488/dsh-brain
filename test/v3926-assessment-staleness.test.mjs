/**
 * v3.9.26 任务书回归：共享评估带评估时正文哈希；共享正文变更后旧评估标记 stale，
 * 重新评估后恢复新鲜（P1-03）。
 *
 *   node test/v3926-assessment-staleness.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { acquireDatabase, closeAllDatabases } from '../src/db.js'
import { createSharingStore } from '../src/sharing.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-assess-'))
const dbFile = path.join(dir, 'brain.db')
const silent = () => {}

try {
  const handle = acquireDatabase({ dbFile, dataDir: dir, log: silent })
  handle
    .prepare(
      `INSERT INTO shared_knowledge(
         shared_knowledge_id, recipient_character_id, source_character_id, source_resource_type,
         source_resource_id, grant_id, content, provenance, received_at, status, confidence)
       VALUES('sk-stale-1', 'c-B', 'c-A', 'memory_fact', 'fact-1', 'grant-1', '旧正文', '{}', '2026-01-01T00:00:00.000Z', 'active', 0.8)`,
    )
    .run()
  const store = createSharingStore({ db: handle.db, log: silent })

  check('首次评估记录评估时的正文哈希且 stale=false', () => {
    const assessed = store.assessSharedKnowledge({
      sharedKnowledgeId: 'sk-stale-1',
      recipientCharacterId: 'c-B',
      assessment: 'accepted',
      confidence: 0.9,
      note: '旧正文下的评估',
    })
    assert.equal(assessed.assessment, 'accepted')
    assert.equal(typeof assessed.assessedContentHash, 'string')
    assert.equal(assessed.assessedContentHash.length, 64)
    assert.equal(assessed.stale, false)
    assert.equal(store.getAssessment('sk-stale-1', { recipientCharacterId: 'c-B' }).stale, false)
  })

  check('共享正文变更后旧评估仍在但 stale=true', () => {
    handle.prepare("UPDATE shared_knowledge SET content = '新正文' WHERE shared_knowledge_id = 'sk-stale-1'").run()
    const before = store.getAssessment('sk-stale-1', { recipientCharacterId: 'c-B' })
    assert.equal(before.assessment, 'accepted', '旧评估被删除，应保留')
    assert.equal(before.note, '旧正文下的评估')
    assert.equal(before.stale, true, '内容变更后旧评估没有标记 stale')
    const listed = store.listAssessments('c-B', { limit: 10 })
    assert.equal(listed[0].stale, true)
  })

  check('重新评估新正文后恢复 stale=false 并更新哈希', () => {
    const refreshed = store.assessSharedKnowledge({
      sharedKnowledgeId: 'sk-stale-1',
      recipientCharacterId: 'c-B',
      assessment: 'questioned',
      confidence: 0.6,
      note: '基于新正文重新评估',
    })
    assert.equal(refreshed.assessment, 'questioned')
    assert.equal(refreshed.stale, false)
    assert.notEqual(refreshed.assessedContentHash, undefined)
    closeAllDatabases()
  })
} finally {
  try {
    closeAllDatabases()
  } catch {
    /* ignore */
  }
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
