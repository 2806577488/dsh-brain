/**
 * v3.11.4 任务书 P1 回归：召回学习自适应统计按角色隔离（词权重、特征权重、misses、item统计）。
 *
 *   node test/v3114-learning-role-scope.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { acquireDatabase, closeAllDatabases } from '../src/db.js'
import { createLearningStore } from '../src/learning.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-v3114-learning-'))
const dbFile = path.join(dir, 'brain.db')
try {
  const handle = acquireDatabase({ dbFile, dataDir: dir, log: () => {} })
  const store = createLearningStore({ handle, config: {}, log: () => {} })

  store.recordMiss({
    sessionId: 's-A',
    turn: 1,
    at: '2026-01-01T00:00:00.000Z',
    terms: ['极光计划'],
    sourceText: '你忘了极光计划',
    characterId: 'c-A',
  })
  store.recordMiss({
    sessionId: 's-B',
    turn: 2,
    at: '2026-01-02T00:00:00.000Z',
    terms: ['深海计划'],
    sourceText: '你忘了深海计划',
    characterId: 'c-B',
  })

  check('miss 词权重按角色隔离：A 词强只影响 A，B 返回 1', () => {
    assert.ok(store.termFactor(['极光计划'], 'c-A') > 1)
    assert.equal(store.termFactor(['极光计划'], 'c-B'), 1)
    assert.ok(store.termFactor(['深海计划'], 'c-B') > 1)
    assert.equal(store.termFactor(['深海计划'], 'c-A'), 1)
  })

  check('recentMisses 按角色读取；A 只看到自己的遗忘记录', () => {
    const missesA = store.recentMisses(10, 'c-A')
    const missesB = store.recentMisses(10, 'c-B')
    assert.equal(missesA.length, 1)
    assert.equal(missesB.length, 1)
    assert.equal(missesA[0].sessionId, 's-A')
    assert.equal(missesB[0].sessionId, 's-B')
    assert.equal(store.recentMisses(10, 'c-A')[0].sourceText, '你忘了极光计划')
  })

  check('topTerms 过滤角色前缀并脱前缀返回', () => {
    const topA = store.topTerms(8, 'c-A')
    const topB = store.topTerms(8, 'c-B')
    assert.ok(topA.some((item) => item.term === '极光计划'))
    assert.ok(!topA.some((item) => item.term === '深海计划'))
    assert.ok(topB.some((item) => item.term === '深海计划'))
    assert.ok(topB.every((item) => !item.term.startsWith('c:')))
  })

  store.recordInjection([{ id: 'mem-A' }], 'c-A')
  store.recordInjection([{ id: 'mem-B' }], 'c-B')
  check('recordInjection 记录 character_id；stats 按角色统计', () => {
    const rows = handle.db.prepare('SELECT memory_id, character_id FROM recall_item_stats ORDER BY memory_id').all()
    assert.deepEqual(
      rows.map((row) => ({ memory_id: row.memory_id, character_id: row.character_id })),
      [
        { memory_id: 'mem-A', character_id: 'c-A' },
        { memory_id: 'mem-B', character_id: 'c-B' },
      ],
    )
    const statsA = store.stats('c-A')
    const statsB = store.stats('c-B')
    assert.equal(statsA.items.tracked, 1)
    assert.equal(statsB.items.tracked, 1)
    assert.equal(statsA.misses, 1)
    assert.equal(statsB.misses, 1)
  })

  check('featureWeights 按角色 key 读取（c-A 独立，不污染 c-B/legacy）', () => {
    handle.db.prepare('INSERT OR REPLACE INTO recall_feature_weights(feature, weight, updated_at) VALUES(?, ?, ?)').run(
      'c:c-A|relevance',
      1.4,
      new Date().toISOString(),
    )
    const wA = store.featureWeights('c-A')
    const wB = store.featureWeights('c-B')
    const wLegacy = store.featureWeights('')
    assert.equal(wA.relevance, 1.4)
    assert.equal(wB.relevance, 1)
    assert.equal(wLegacy.relevance, 1)
  })

  check('self/空作用域仍沿旧 legacy key 兼容', () => {
    store.recordMiss({ sessionId: 's-self', turn: 3, at: '2026-01-03T00:00:00.000Z', terms: ['庭院计划'], sourceText: '你忘了庭院计划' })
    assert.ok(store.termFactor(['庭院计划'], 'self') > 1)
    assert.ok(store.termFactor(['庭院计划'], '') > 1)
    assert.equal(store.termFactor(['庭院计划'], 'c-A'), 1)
    const selfMisses = store.recentMisses(10, 'self')
    assert.ok(selfMisses.some((item) => item.sessionId === 's-self'))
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
