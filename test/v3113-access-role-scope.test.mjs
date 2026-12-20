/**
 * v3.11.3 任务书 P1 回归：access 自适应统计 / auto 切换状态按角色隔离。
 *
 *   node test/v3113-access-role-scope.test.mjs
 */
import assert from 'node:assert/strict'

import {
  ACCESS_SHADOW_STATS_KEY,
  emptyShadowStats,
  recordShadowObservation,
} from '../src/access-auto.js'
import { DEFAULT_CONTEXT_CONFIG, normalizeContextConfig } from '../src/config.js'
import { createContextService } from '../src/context.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const baseConfig = {
  ...DEFAULT_CONTEXT_CONFIG,
  entityEnabled: false,
  commandEnabled: false,
  recallLimit: 4,
  factLimit: 6,
  turnRecallLimit: 3,
}

function readyStats() {
  let stats = emptyShadowStats('2026-01-01T00:00:00.000Z')
  for (let index = 0; index < 20; index += 1) {
    for (const kind of ['episode', 'fact', 'turn']) {
      stats = recordShadowObservation(stats, { kind, overlapRate: 0.95, top1Same: true, sampleCount: 10 })
    }
  }
  return stats
}

function makeMemory(meta = new Map(), characterFor = (sessionId) => (sessionId === 's-B' ? 'c-B' : 'c-A')) {
  const now = new Date().toISOString()
  return {
    factsForPrompt: (side) =>
      side === 'user'
        ? [
            {
              id: 'fact-1',
              text: '用户喜欢写小说',
              kind: 'preference',
              weight: 0.7,
              lastSeenAt: now,
              conf: 0.6,
              sourceKind: 'user_said',
            },
          ]
        : [],
    summaries: () => ({ user: { text: '', chars: 0 }, self: { text: '', chars: 0 } }),
    profile: () => ({ userName: null }),
    recallEpisodes: () => [
      {
        id: 'ep-A',
        at: now,
        summary: '新情节：聊过写小说',
        terms: '新情节 小说',
        salience: 0.9,
        relevance: 0.9,
        recency: 0.9,
        score: 0.5,
        learnedTerm: 1,
        components: null,
      },
    ],
    recallOriginals: () => [],
    recallFeatureWeights: () => ({ relevance: 1, salience: 1, recency: 1, topic: 1, affection: 1 }),
    markFactsInjected: () => 0,
    recallExposure: () => ({ available: true, exposure: {} }),
    characterOf: characterFor,
    metaGet: (key) => {
      const value = meta.get(key)
      return typeof value === 'string' && value.length > 0 ? value : undefined
    },
    metaSet: (key, value) => {
      meta.set(key, value)
      return true
    },
    meta,
  }
}

function makeService(config, memory, events = []) {
  const ctx = { get: (name) => (name === 'brainMemory' ? memory : undefined) }
  return createContextService({ ctx, config, log: (event, data) => events.push({ event, data }) })
}

const keyA = `${ACCESS_SHADOW_STATS_KEY}:c-A`
const keyB = `${ACCESS_SHADOW_STATS_KEY}:c-B`

check('shadow 统计按角色独立 key 落库；不写全局 legacy key', () => {
  const meta = new Map()
  const memory = makeMemory(meta)
  const service = makeService(
    normalizeContextConfig({ ...baseConfig, accessScoring: 'shadow' }).config,
    memory,
  )
  service.assemble({ sessionId: 's-A', userText: '写小说', advanceState: true })
  service.assemble({ sessionId: 's-B', userText: '写小说', advanceState: true })
  assert.equal(meta.has(ACCESS_SHADOW_STATS_KEY), false, '多角色不应写共享全局 key')
  assert.ok(meta.has(keyA), 'c-A 应有独立 shadow 统计')
  assert.ok(meta.has(keyB), 'c-B 应有独立 shadow 统计')
})

check('auto 切换按角色独立：只有已有 ready 统计的 c-A 切 active，c-B 仍 shadow', () => {
  const meta = new Map([[keyA, JSON.stringify(readyStats())]])
  const memory = makeMemory(meta)
  const events = []
  const service = makeService(
    normalizeContextConfig({ ...baseConfig, accessScoring: 'auto' }).config,
    memory,
    events,
  )
  const resultA = service.assemble({ sessionId: 's-A', userText: '写小说', advanceState: true })
  assert.equal(resultA.stats.access.mode, 'active')
  assert.equal(service.accessStatus('c-A').autoActive, true)
  assert.equal(service.accessStatus('c-B').autoActive, false)
  const resultB = service.assemble({ sessionId: 's-B', userText: '写小说', advanceState: true })
  assert.equal(resultB.stats.access.mode, 'shadow')
  assert.equal(service.accessStatus('c-A').autoActive, true)
  assert.equal(service.accessStatus('c-B').autoActive, false)
  assert.equal(service.accessStatus('c-A').activeSessions, 1)
  assert.equal(service.accessStatus('c-B').activeSessions, 0)
})

check('c-A 的 auto 切换不影响 c-B 统计/模式', () => {
  const meta = new Map([[keyA, JSON.stringify(readyStats())]])
  const memory = makeMemory(meta)
  const events = []
  const service = makeService(
    normalizeContextConfig({ ...baseConfig, accessScoring: 'auto' }).config,
    memory,
    events,
  )
  const beforeB = service.assemble({ sessionId: 's-B', userText: '写小说', advanceState: true })
  assert.equal(beforeB.stats.access.mode, 'shadow')
  const beforeA = meta.get(keyA)
  service.assemble({ sessionId: 's-A', userText: '写小说', advanceState: true })
  assert.equal(service.accessStatus('c-A').autoActive, true)
  // B 的统计 key 不应因 A 切换而被改写；A 切换日志不会带 c-B 为 character。
  assert.equal(meta.get(keyA), beforeA)
  const switched = events.find((item) => item.event === 'access-auto-switched')
  assert.equal(switched?.data?.characterId, 'c-A')
  assert.equal(events.filter((item) => item.event === 'access-auto-switched').length, 1)
})

check('resetAccessAuto(characterId) 只清该角色统计与切换态，不影响另一角色', () => {
  const meta = new Map([[keyA, JSON.stringify(readyStats())]])
  const memory = makeMemory(meta)
  const service = makeService(
    normalizeContextConfig({ ...baseConfig, accessScoring: 'auto' }).config,
    memory,
  )
  service.assemble({ sessionId: 's-A', userText: '写小说', advanceState: true })
  service.assemble({ sessionId: 's-B', userText: '写小说', advanceState: true })
  assert.equal(service.accessStatus('c-A').autoActive, true)
  assert.ok(typeof meta.get(keyB) === 'string')
  service.resetAccessAuto('c-A')
  assert.equal(service.accessStatus('c-A').autoActive, false)
  assert.equal(service.accessStatus('c-B').autoActive, false)
  assert.equal(meta.get(keyA), '')
  assert.ok(typeof meta.get(keyB) === 'string' && meta.get(keyB).length > 0, 'c-B 统计被误清')
})

console.log(`\n全部通过：${passed} 项`)
