/**
 * v2.3.8 回归：access shadow → active 的**自动切换判据**（stats 持久化 / ready / auto / 回退 / 命令）。
 *
 *   node test/access-auto.test.mjs
 *
 * 要证明的事：
 *   1. 统计形状与归一化幂等；观测只累计「有候选」的轮；样本/错误有上限；
 *   2. ready 判据边界：每类型 ≥200 条 或 ≥20 轮、overlapRate ≥0.85、top1Same ≥0.90、无 error；
 *   3. `accessScoring: legacy|shadow|auto|active`；默认仍是 `shadow`，不会自动切；
 *   4. `auto`：样本不足 / overlap 不达标 → 不切；满足后按会话切 `active` 并写 `access-auto-switched`；
 *   5. 切换后注入顺序真的变（access 排序），且 active 下仍写 compare 日志；
 *   6. 统计落 `meta`（key = `access.shadow.stats`）；预览不污染统计；
 *   7. `/brain access` / `/brain access reset` 输出形状与回退。
 */
import assert from 'node:assert/strict'

import {
  ACCESS_AUTO_CRITERIA,
  ACCESS_SHADOW_STATS_KEY,
  emptyShadowStats,
  normalizeShadowStats,
  recordShadowError,
  recordShadowObservation,
  resolveAccessMode,
  shadowReady,
  shadowStatsReport,
} from '../src/access-auto.js'
import { DEFAULT_CONTEXT_CONFIG, normalizeContextConfig } from '../src/config.js'
import { buildCommandDefinition, createContextService } from '../src/context.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}
/** 命令 handler 是 async（`/brain ...`），用异步版 check 等待。 */
async function checkAsync(name, fn) {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.now()
const isoOf = (time) => new Date(time).toISOString()

// ---------------------------------------------------------------------------
// 1. 纯函数：统计与 ready
// ---------------------------------------------------------------------------
check('统计：空统计形状 + 归一化幂等（两次归一化深度相等）', () => {
  const empty = emptyShadowStats(NOW)
  assert.equal(empty.version, 2)
  assert.equal(empty.errors, 0)
  assert.deepEqual(Object.keys(empty.kinds).sort(), ['episode', 'fact', 'turn'])
  const once = normalizeShadowStats({ kinds: { episode: { rounds: 3.6, samples: -5 } }, errors: 'x' })
  assert.equal(once.kinds.episode.rounds, 4)
  assert.equal(once.kinds.episode.samples, 0)
  assert.equal(once.errors, 0)
  assert.deepEqual(normalizeShadowStats(once), once)
})

check('统计：观测累计轮/样本/均值；空轮（sampleCount=0）不计', () => {
  let stats = emptyShadowStats(NOW)
  stats = recordShadowObservation(stats, { kind: 'episode', overlapRate: 0.8, top1Same: true, sampleCount: 3, wouldDropCount: 1 })
  stats = recordShadowObservation(stats, { kind: 'episode', overlapRate: 0.6, top1Same: false, sampleCount: 2, wouldDropCount: 0 })
  stats = recordShadowObservation(stats, { kind: 'episode', overlapRate: 1, top1Same: true, sampleCount: 0 }) // 空轮
  assert.equal(stats.kinds.episode.rounds, 2)
  assert.equal(stats.kinds.episode.samples, 5)
  assert.ok(Math.abs(stats.kinds.episode.overlapSum / 2 - 0.7) < 1e-9)
  assert.equal(stats.kinds.episode.top1Sum, 1)
  const summary = shadowReady(stats, { requiredKinds: ['episode'] }).kinds.episode
  assert.ok(Math.abs(summary.overlapRate - 0.7) < 1e-9)
  assert.ok(Math.abs(summary.top1Same - 0.5) < 1e-9)
  assert.ok(Math.abs(summary.wouldDropRate - 0.2) < 1e-9)
})

check('统计：样本/轮数/错误都有上限（到顶冻结，不无限涨）', () => {
  let stats = emptyShadowStats(NOW)
  for (let index = 0; index < ACCESS_AUTO_CRITERIA.maxRoundsPerKind + 50; index += 1) {
    stats = recordShadowObservation(stats, { kind: 'fact', overlapRate: 1, top1Same: true, sampleCount: 10 })
  }
  assert.equal(stats.kinds.fact.rounds, ACCESS_AUTO_CRITERIA.maxRoundsPerKind)
  assert.equal(stats.kinds.fact.samples, ACCESS_AUTO_CRITERIA.maxSamplesPerKind)
  for (let index = 0; index < ACCESS_AUTO_CRITERIA.maxErrors + 5; index += 1) stats = recordShadowError(stats)
  assert.equal(stats.errors, ACCESS_AUTO_CRITERIA.maxErrors)
})

check('ready：每类型 ≥200 条 或 ≥20 轮 + overlap≥0.85 + top1≥0.90 + 无 error', () => {
  /** 直接按目标均值造统计（避免浮点/整除误差把边界算歪）。 */
  const seeded = (overrides = {}) => {
    const rounds = overrides.rounds ?? 20
    const samples = overrides.samples ?? 200
    const kinds = {}
    for (const kind of ['episode', 'fact', 'turn']) {
      kinds[kind] = {
        rounds,
        samples,
        overlapSum: (overrides.overlapRate ?? 0.9) * rounds,
        top1Sum: (overrides.top1Same ?? 1) * rounds,
        wouldDropSum: 0,
        wouldDropSamples: samples,
      }
    }
    return normalizeShadowStats({ kinds, errors: overrides.errors ?? 0 })
  }
  assert.equal(shadowReady(seeded()).ready, true, '刚好在阈值上应 ready')
  assert.equal(shadowReady(seeded({ overlapRate: 0.85 })).ready, true, 'overlap 恰 0.85 应 ready（边界含等号）')
  assert.equal(shadowReady(seeded({ overlapRate: 0.84 })).ready, false, 'overlap 0.84 不 ready')
  assert.equal(shadowReady(seeded({ top1Same: 0.9 })).ready, true, 'top1 恰 0.90 应 ready')
  assert.equal(shadowReady(seeded({ top1Same: 0.89 })).ready, false, 'top1 0.89 不 ready')
  assert.equal(shadowReady(seeded({ errors: 1 })).ready, false, '有 error 不 ready')
  // rounds=19 且 samples=199 → 两个阈值都不够
  assert.equal(shadowReady(seeded({ rounds: 19, samples: 199 })).ready, false)
  // rounds=20（samples 少）也够 —— 「≥200 条 或 ≥20 轮」
  assert.equal(shadowReady(seeded({ rounds: 20, samples: 5 })).ready, true)
  // samples=200（rounds 少）也够
  assert.equal(shadowReady(seeded({ rounds: 3, samples: 200 })).ready, true)
})

check('ready：requiredKinds 豁免（配额为 0 的类型不参与判定）', () => {
  let stats = emptyShadowStats(NOW)
  for (let index = 0; index < 20; index += 1) {
    stats = recordShadowObservation(stats, { kind: 'episode', overlapRate: 0.95, top1Same: true, sampleCount: 10 })
  }
  assert.equal(shadowReady(stats, { requiredKinds: ['episode'] }).ready, true)
  assert.equal(shadowReady(stats, { requiredKinds: ['episode', 'turn'] }).ready, false)
  assert.equal(shadowReady(stats, { requiredKinds: [] }).ready, false, '没有必需类型时不能 ready')
})

check('resolveAccessMode：legacy/shadow/active 原样；auto 未 ready 保持 shadow、ready 切 active', () => {
  let ready = emptyShadowStats(NOW)
  for (let index = 0; index < 20; index += 1) {
    for (const kind of ['episode', 'fact', 'turn']) {
      ready = recordShadowObservation(ready, { kind, overlapRate: 0.95, top1Same: true, sampleCount: 10 })
    }
  }
  assert.equal(resolveAccessMode({ configured: 'legacy' }).mode, 'legacy')
  assert.equal(resolveAccessMode({ configured: 'shadow' }).mode, 'shadow')
  assert.equal(resolveAccessMode({ configured: 'active' }).mode, 'active')
  const waiting = resolveAccessMode({ configured: 'auto', stats: emptyShadowStats(NOW) })
  assert.equal(waiting.mode, 'shadow')
  assert.equal(waiting.switched, false)
  const switched = resolveAccessMode({ configured: 'auto', stats: ready })
  assert.equal(switched.mode, 'active')
  assert.equal(switched.switched, true)
  const already = resolveAccessMode({ configured: 'auto', stats: ready, autoActive: true })
  assert.equal(already.mode, 'active')
  assert.equal(already.switched, false)
  assert.equal(resolveAccessMode({ configured: 'bogus' }).mode, 'shadow', '非法值按 shadow')
})

check('shadowStatsReport：报告含 ready/原因/判据/各类型均值', () => {
  const report = shadowStatsReport(emptyShadowStats(NOW), { requiredKinds: ['episode'] })
  assert.equal(report.ready, false)
  assert.ok(report.reasons.some((reason) => reason.startsWith('episode:')))
  assert.equal(report.criteria.minOverlapRate, 0.85)
  assert.equal(report.criteria.minTop1Same, 0.9)
  assert.equal(report.kinds.episode.required, true)
  assert.equal(report.kinds.fact.required, false)
})

// ---------------------------------------------------------------------------
// 2. 集成：假记忆 + 假 ctx
// ---------------------------------------------------------------------------
const baseConfig = {
  ...DEFAULT_CONTEXT_CONFIG,
  maxChars: 2400,
  factLimit: 6,
  recallLimit: 4,
  turnRecallLimit: 3,
  entityEnabled: false,
  commandEnabled: false,
}

/** 旧分高但旧（曝光多）的 A vs 新但旧分低的 B：access 会把 B 排前面。 */
function scenarios() {
  return {
    episodes: [
      {
        id: 'ep-A',
        at: isoOf(NOW - 365 * DAY),
        summary: '旧情节：聊过写小说',
        terms: '旧情节 小说',
        salience: 0.9,
        relevance: 0.9,
        recency: 0.9,
        score: 0.9,
        learnedTerm: 1,
        components: null,
      },
      {
        id: 'ep-B',
        at: isoOf(NOW),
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
    facts: [
      {
        id: 'fact-1',
        text: '用户喜欢写小说',
        kind: 'preference',
        weight: 0.7,
        lastSeenAt: isoOf(NOW - 5 * DAY),
        conf: 0.6,
        sourceKind: 'user_said',
      },
    ],
    turns: [
      {
        id: 'turn-1',
        at: isoOf(NOW - 10 * DAY),
        sessionId: 's1',
        seq: 3,
        snippet: '你以前说过旧对话',
        user: '你以前说过旧对话',
        relevance: 0.8,
        topicOverlap: 0.2,
        recency: 0.9,
        score: 0.6,
        learnedTerm: 1,
        archived: 0,
      },
    ],
  }
}

function makeMemory(meta = new Map()) {
  const { episodes, facts, turns } = scenarios()
  return {
    factsForPrompt: (side) => (side === 'user' ? facts : []),
    summaries: () => ({ user: { text: '', chars: 0 }, self: { text: '', chars: 0 } }),
    profile: () => ({ userName: null }),
    recallEpisodes: () => episodes,
    recallOriginals: () => turns,
    recallFeatureWeights: () => ({ relevance: 1, salience: 1, recency: 1, topic: 1, affection: 1 }),
    markFactsInjected: () => 0,
    recallExposure: () => ({ available: true, exposure: {} }),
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

/** 造一份"已 ready"的统计（20 轮 × 三类 × 10 条）。 */
function readyStats() {
  let stats = emptyShadowStats(NOW)
  for (let index = 0; index < 20; index += 1) {
    for (const kind of ['episode', 'fact', 'turn']) {
      stats = recordShadowObservation(stats, { kind, overlapRate: 0.95, top1Same: true, sampleCount: 10 })
    }
  }
  return stats
}

function makeService(config, memory, events) {
  const ctx = { get: (name) => (name === 'brainMemory' ? memory : undefined) }
  return createContextService({ ctx, config, log: (event, data) => events.push({ event, data }) })
}

check('集成（默认 shadow）：注入与 legacy 逐字相同，且统计落 meta、不改排序', () => {
  const memory = makeMemory()
  const events = []
  const service = makeService(normalizeContextConfig({ ...baseConfig, accessScoring: 'shadow' }).config, memory, events)
  const assembled = service.assemble({ sessionId: 'sess-shadow', userText: '写小说', advanceState: true })
  assert.equal(assembled.stats.access.mode, 'shadow')
  assert.equal(assembled.stats.access.reordered, false)
  assert.ok(assembled.text.indexOf('旧情节') < assembled.text.indexOf('新情节'))
  const raw = memory.meta.get(ACCESS_SHADOW_STATS_KEY)
  assert.ok(typeof raw === 'string' && raw.length > 0, 'shadow 统计应落 meta')
  const stats = JSON.parse(raw)
  assert.equal(stats.version, 2)
  assert.ok(stats.kinds.episode.rounds >= 1)
  assert.ok(stats.kinds.fact.samples >= 1)
  assert.equal(events.some((item) => item.event === 'access-auto-switched'), false)
})

check('集成：预览（advanceState:false）不污染 shadow 统计', () => {
  const memory = makeMemory()
  const events = []
  const service = makeService(normalizeContextConfig({ ...baseConfig, accessScoring: 'shadow' }).config, memory, events)
  service.assemble({ sessionId: 'sess-preview', userText: '写小说', advanceState: false })
  assert.equal(memory.meta.has(ACCESS_SHADOW_STATS_KEY), false)
})

check('集成（auto，样本不足）：保持 shadow，不写 access-auto-switched', () => {
  const memory = makeMemory()
  const events = []
  const service = makeService(normalizeContextConfig({ ...baseConfig, accessScoring: 'auto' }).config, memory, events)
  const assembled = service.assemble({ sessionId: 'sess-auto-wait', userText: '写小说', advanceState: true })
  assert.equal(assembled.stats.access.mode, 'shadow')
  assert.equal(assembled.stats.access.reordered, false)
  assert.equal(events.some((item) => item.event === 'access-auto-switched'), false)
  assert.equal(service.accessStatus().autoActive, false)
})

check('集成（auto，overlap 不达标）：满了 20 轮也不切', () => {
  let stats = emptyShadowStats(NOW)
  for (let index = 0; index < 25; index += 1) {
    for (const kind of ['episode', 'fact', 'turn']) {
      stats = recordShadowObservation(stats, { kind, overlapRate: 0.5, top1Same: true, sampleCount: 10 })
    }
  }
  const meta = new Map([[ACCESS_SHADOW_STATS_KEY, JSON.stringify(stats)]])
  const memory = makeMemory(meta)
  const events = []
  const service = makeService(normalizeContextConfig({ ...baseConfig, accessScoring: 'auto' }).config, memory, events)
  const assembled = service.assemble({ sessionId: 'sess-auto-low', userText: '写小说', advanceState: true })
  assert.equal(assembled.stats.access.mode, 'shadow')
  assert.equal(events.some((item) => item.event === 'access-auto-switched'), false)
})

check('集成（auto，ready）：切 active、写 access-auto-switched、注入顺序真的变', () => {
  const meta = new Map([[ACCESS_SHADOW_STATS_KEY, JSON.stringify(readyStats())]])
  const memory = makeMemory(meta)
  const events = []
  const service = makeService(normalizeContextConfig({ ...baseConfig, accessScoring: 'auto' }).config, memory, events)
  const assembled = service.assemble({ sessionId: 'sess-auto-go', userText: '写小说', advanceState: true })
  assert.equal(assembled.stats.access.mode, 'active', 'ready 后当前会话应为 active')
  assert.equal(assembled.stats.access.configuredMode, 'auto')
  assert.equal(assembled.stats.access.reordered, true)
  assert.ok(assembled.text.indexOf('新情节') < assembled.text.indexOf('旧情节'), 'access 排序应把新情节提前')
  const switched = events.find((item) => item.event === 'access-auto-switched')
  assert.ok(switched !== undefined, `缺 access-auto-switched：${events.map((item) => item.event).join(',')}`)
  assert.equal(switched.data.mode, 'active')
  assert.equal(switched.data.sessionId, 'sess-auto-go')
  assert.equal(typeof switched.data.kinds.episode.overlapRate, 'number')
  const status = service.accessStatus()
  assert.equal(status.autoActive, true)
  assert.equal(status.activeSessions, 1)
  // 第二轮同会话：仍 active 且不重复写切换日志
  const before = events.filter((item) => item.event === 'access-auto-switched').length
  service.assemble({ sessionId: 'sess-auto-go', userText: '写小说', advanceState: true })
  assert.equal(events.filter((item) => item.event === 'access-auto-switched').length, before)
})

check('集成（auto → active 后仍写 access-shadow compare 日志）', () => {
  const meta = new Map([[ACCESS_SHADOW_STATS_KEY, JSON.stringify(readyStats())]])
  const memory = makeMemory(meta)
  const events = []
  const service = makeService(normalizeContextConfig({ ...baseConfig, accessScoring: 'auto' }).config, memory, events)
  service.assemble({ sessionId: 'sess-auto-log', userText: '写小说', advanceState: true })
  const logged = events.find((item) => item.event === 'access-shadow')
  assert.ok(logged !== undefined)
  assert.equal(logged.data.mode, 'active')
  assert.equal(logged.data.reordered, true)
  assert.ok(logged.data.compare.episode)
})

check('集成（legacy）：不计算 access、不落统计、不写 access-shadow', () => {
  const memory = makeMemory()
  const events = []
  const service = makeService(normalizeContextConfig({ ...baseConfig, accessScoring: 'legacy' }).config, memory, events)
  const assembled = service.assemble({ sessionId: 'sess-legacy', userText: '写小说', advanceState: true })
  assert.equal(assembled.stats.access, undefined)
  assert.equal(memory.meta.has(ACCESS_SHADOW_STATS_KEY), false)
  assert.equal(events.some((item) => item.event === 'access-shadow'), false)
})

await checkAsync('/brain access：输出模式/判据/每类型样本与回退提示', async () => {
  const memory = makeMemory()
  const events = []
  const config = normalizeContextConfig({ ...baseConfig, accessScoring: 'auto', commandEnabled: true }).config
  const service = makeService(config, memory, events)
  const ctx = {
    get: (name) => {
      if (name === 'brainMemory') return memory
      if (name === 'brainContext') return service
      return undefined
    },
  }
  const definition = buildCommandDefinition({ ctx, config, log: () => {} })
  const result = await definition.handler({ rawInput: 'access', agent: { id: 'sess-cmd' } })
  assert.equal(result.kind, 'success')
  assert.ok(result.text.includes('可及性打分（access）'), result.text)
  assert.ok(result.text.includes('每类型'), result.text)
  assert.ok(result.text.includes('episode：样本'), result.text)
  assert.ok(result.text.includes('/brain access reset'), result.text)
})

await checkAsync('/brain access reset：清空统计与 auto 切换态（回退观察期）', async () => {
  const meta = new Map([[ACCESS_SHADOW_STATS_KEY, JSON.stringify(readyStats())]])
  const memory = makeMemory(meta)
  const events = []
  const config = normalizeContextConfig({ ...baseConfig, accessScoring: 'auto' }).config
  const service = makeService(config, memory, events)
  service.assemble({ sessionId: 'sess-reset', userText: '写小说', advanceState: true })
  assert.equal(service.accessStatus().autoActive, true)
  const ctx = {
    get: (name) => {
      if (name === 'brainMemory') return memory
      if (name === 'brainContext') return service
      return undefined
    },
  }
  const result = await buildCommandDefinition({ ctx, config, log: () => {} }).handler({ rawInput: 'access reset', agent: { id: 'sess-reset' } })
  assert.equal(result.kind, 'success')
  assert.ok(result.text.includes('已清空'), result.text)
  assert.equal(service.accessStatus().autoActive, false)
  assert.equal(service.accessStatus().activeSessions, 0)
  // 清空后下一轮重新按 shadow 观察（统计从头累计）
  const assembled = service.assemble({ sessionId: 'sess-reset', userText: '写小说', advanceState: true })
  assert.equal(assembled.stats.access.mode, 'shadow')
})

check('配置：accessScoring 四态；非法值回落 shadow；默认仍是 shadow', () => {
  const norm = (extra = {}) => normalizeContextConfig(extra).config
  assert.equal(norm().accessScoring, 'shadow')
  for (const mode of ['legacy', 'shadow', 'auto', 'active']) assert.equal(norm({ accessScoring: mode }).accessScoring, mode)
  assert.equal(norm({ accessScoring: 'nope' }).accessScoring, 'shadow')
  assert.deepEqual(DEFAULT_CONTEXT_CONFIG.feltThresholds, {
    uncertain: 0.5,
    curiosityEnergy: 0.5,
    tiredEnergy: 0.3,
    tiredTurns: 10,
    calmValence: 0.15,
  })
})

console.log(`\n全部通过：${passed} 项`)
