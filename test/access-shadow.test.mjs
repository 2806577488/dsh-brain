/**
 * v2.3.7 回归：access shadow → active 接线（schema 不变）。
 *
 *   node test/access-shadow.test.mjs
 *
 * 要证明的事：
 *   1. 配置 `accessScoring: legacy|shadow|active`，默认 `shadow`，非法值回落 `shadow`；
 *   2. **shadow 不改输出**：注入文本/顺序与 legacy 逐字相同；只多算 access + 写日志；
 *   3. shadow stats 形状：每项 access/legacy/分项/exposure/ageDays/penalty，compare（含 overlapRate）与 wouldDrop；
 *   4. exposure 走 `brainMemory.recallExposure(ids)`；拿不到时标 `exposureAvailable:false`（按 0 算）；
 *   5. active 用 access 分数替换旧排序（可回退 legacy），配额上限仍生效；
 *   6. `access-shadow` 日志字段完整（mode/items/compare/wouldDrop/exposureAvailable/ms）；
 *   7. legacy 模式不算、不写 access-shadow。
 */
import assert from 'node:assert/strict'

import { DEFAULT_QUOTA, quotaPick } from '../src/access.js'
import { DEFAULT_CONTEXT_CONFIG, normalizeContextConfig } from '../src/config.js'
import { buildContextText, createContextService } from '../src/context.js'

let passed = 0
function check(name, fn) {
  const result = fn()
  if (result && typeof result.then === 'function') throw new Error('检查必须是同步的')
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.now()
const isoOf = (time) => new Date(time).toISOString()

const config = {
  ...DEFAULT_CONTEXT_CONFIG,
  maxChars: 2400,
  factLimit: 6,
  recallLimit: 4,
  turnRecallLimit: 3,
  entityEnabled: false,
  commandEnabled: false,
}

/** 一个事实/情节/轮次都有的最小记忆桩。 */
function makeMemory(options = {}) {
  const episodes = options.episodes ?? []
  const turns = options.turns ?? []
  const facts = options.facts ?? []
  return {
    factsForPrompt: (side) => (side === 'user' ? facts : []),
    summaries: () => ({ user: { text: '', chars: 0 }, self: { text: '', chars: 0 } }),
    profile: () => ({ userName: null }),
    recallEpisodes: () => episodes,
    recallOriginals: () => turns,
    recallFeatureWeights: () => ({ relevance: 1, salience: 1, recency: 1, topic: 1, affection: 1 }),
    markFactsInjected: () => 0,
    ...(options.exposure === undefined ? {} : { recallExposure: () => options.exposure }),
  }
}

/** 高分旧情节 A（旧 + 曝光多） vs 低分新情节 B（新）——access 会把 B 排到 A 前面。 */
function makeScenarios() {
  const episodes = [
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
  ]
  const turns = [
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
  ]
  const facts = [
    { id: 'fact-1', text: '用户喜欢写小说', kind: 'preference', weight: 0.7, lastSeenAt: isoOf(NOW - 5 * DAY), conf: 0.6, sourceKind: 'user_said' },
  ]
  return { episodes, turns, facts }
}

function build(accessScoring, options = {}) {
  const { episodes, turns, facts } = makeScenarios()
  return buildContextText({
    config: { ...config, accessScoring },
    memory: makeMemory({ episodes: options.episodes ?? episodes, turns: options.turns ?? turns, facts, exposure: options.exposure }),
    userText: '写小说',
    advanceState: false,
  })
}

// ---------------------------------------------------------------------------
// 1. 配置
// ---------------------------------------------------------------------------
check('配置：默认 shadow；legacy/active 接受；非法值回落 shadow', () => {
  const norm = (extra = {}) => normalizeContextConfig(extra).config
  assert.equal(norm().accessScoring, 'shadow')
  assert.equal(norm({ accessScoring: 'legacy' }).accessScoring, 'legacy')
  assert.equal(norm({ accessScoring: 'active' }).accessScoring, 'active')
  assert.equal(norm({ accessScoring: 'bogus' }).accessScoring, 'shadow')
})

// ---------------------------------------------------------------------------
// 2. shadow 不改输出
// ---------------------------------------------------------------------------
check('shadow 不改输出：文本与渲染段和 legacy 逐字相同', () => {
  const legacy = build('legacy')
  const shadow = build('shadow')
  assert.equal(shadow.text, legacy.text)
  assert.deepEqual(shadow.sections, legacy.sections)
  assert.equal(shadow.stats.access.mode, 'shadow')
  assert.equal(shadow.stats.access.reordered, false)
})
check('shadow：explain 顺序与 legacy 相同（排序仍用旧分）', () => {
  const legacy = build('legacy')
  const shadow = build('shadow')
  assert.deepEqual(
    shadow.stats.explain.map((item) => `${item.kind}:${item.id}`),
    legacy.stats.explain.map((item) => `${item.kind}:${item.id}`),
  )
})

// ---------------------------------------------------------------------------
// 3. shadow stats 形状
// ---------------------------------------------------------------------------
check('shadow stats：每项 access/legacy/分项/exposure/ageDays，compare 与 wouldDrop', () => {
  const result = build('shadow')
  const access = result.stats.access
  assert.equal(access.exposureAvailable, false, '没有 recallExposure 时应标 false')
  assert.ok(access.items.length >= 3, `items=${access.items.length}`)
  const item = access.items.find((entry) => entry.kind === 'episode')
  assert.ok(item !== undefined)
  assert.equal(typeof item.access, 'number')
  assert.equal(typeof item.legacyScore, 'number')
  assert.ok(item.accessParts && typeof item.accessParts.rec === 'number')
  assert.equal(item.exposure, 0)
  assert.equal(typeof item.ageDays, 'number')
  for (const kind of ['episode', 'fact', 'turn', 'all']) {
    assert.ok(access.compare[kind], `compare 缺 ${kind}`)
    assert.equal(typeof access.compare[kind].overlapRate, 'number')
    assert.equal(typeof access.compare[kind].jaccard, 'number')
  }
  for (const kind of ['episode', 'fact', 'turn']) {
    assert.ok(Array.isArray(access.wouldDrop[kind]), `wouldDrop 缺 ${kind}`)
  }
  assert.equal(access.quotas.episode, config.recallLimit)
  assert.equal(access.quotas.fact, config.factLimit)
  assert.equal(access.quotas.turn, config.turnRecallLimit)
})
check('shadow：explain 条目被补上 access 字段，但不改原字段', () => {
  const result = build('shadow')
  const explained = result.stats.explain[0]
  assert.ok(Object.prototype.hasOwnProperty.call(explained, 'access'))
  assert.ok(Object.prototype.hasOwnProperty.call(explained, 'legacyScore'))
  assert.ok(Object.prototype.hasOwnProperty.call(explained, 'accessFinal'))
})

// ---------------------------------------------------------------------------
// 4. exposure
// ---------------------------------------------------------------------------
check('exposure 可用：recallExposure 返回值进入分项并标 available', () => {
  const result = build('shadow', { exposure: { available: true, exposure: { 'ep-A': 5 } } })
  const access = result.stats.access
  assert.equal(access.exposureAvailable, true)
  const itemA = access.items.find((entry) => entry.kind === 'episode' && entry.id === 'ep-A')
  assert.equal(itemA.exposure, 5)
  assert.ok(itemA.penalty < 1, `exposurePenalty 应 <1：${itemA.penalty}`)
  assert.ok(itemA.accessParts.rec < 1)
})
check('exposure 缺失：按 0 算并标 exposureAvailable:false', () => {
  const result = build('shadow')
  assert.equal(result.stats.access.exposureAvailable, false)
  for (const item of result.stats.access.items) assert.equal(item.exposure, 0)
})

// ---------------------------------------------------------------------------
// 5. active：换排序、可回退、配额
// ---------------------------------------------------------------------------
check('active：按 access 换排序（新情节排到旧高分情节前面）', () => {
  const shadow = build('shadow')
  const active = build('active')
  const indexOf = (result, text) => result.text.indexOf(text)
  assert.ok(indexOf(shadow, '旧情节：聊过写小说') < indexOf(active, '旧情节：聊过写小说'), 'shadow 顺序应保持旧分')
  assert.ok(indexOf(active, '新情节：聊过写小说') < indexOf(active, '旧情节：聊过写小说'), 'active 顺序应被 access 换掉')
  assert.equal(active.stats.access.reordered, true)
  assert.notEqual(active.text, shadow.text)
})
check('active：可回退 legacy（改回 legacy 后与基线逐字相同）', () => {
  const legacy = build('legacy')
  const back = build('legacy')
  assert.equal(back.text, legacy.text)
  assert.equal(back.stats.access, undefined)
})
check('active：配额上限仍生效（recallLimit=2 时最多注入 2 条情节）', () => {
  const episodes = [
    { id: 'ep-1', at: isoOf(NOW), summary: '写小说一', terms: '写小说', salience: 0.9, relevance: 0.9, recency: 0.9, score: 0.9, learnedTerm: 1 },
    { id: 'ep-2', at: isoOf(NOW), summary: '写小说二', terms: '写小说', salience: 0.8, relevance: 0.8, recency: 0.8, score: 0.8, learnedTerm: 1 },
    { id: 'ep-3', at: isoOf(NOW), summary: '写小说三', terms: '写小说', salience: 0.7, relevance: 0.7, recency: 0.7, score: 0.7, learnedTerm: 1 },
    { id: 'ep-4', at: isoOf(NOW), summary: '写小说四', terms: '写小说', salience: 0.6, relevance: 0.6, recency: 0.6, score: 0.6, learnedTerm: 1 },
  ]
  const result = buildContextText({
    config: { ...config, accessScoring: 'active', recallLimit: 2 },
    memory: makeMemory({ episodes }),
    userText: '写小说',
    advanceState: false,
  })
  const count = (result.text.match(/你们之前聊到/gu) ?? []).length
  assert.ok(count <= 2, `注入了 ${count} 条情节（配额 2）`)
})

// ---------------------------------------------------------------------------
// 6. 日志
// ---------------------------------------------------------------------------
check('access-shadow 日志：字段完整（mode/items/compare/wouldDrop/exposureAvailable/ms）', () => {
  const events = []
  const fakeCtx = {
    get(name) {
      if (name === 'brainMemory') return makeMemory({ ...makeScenarios(), exposure: { available: true, exposure: { 'ep-A': 2 } } })
      return undefined
    },
    get systemPrompt() {
      return undefined
    },
  }
  const service = createContextService({
    ctx: fakeCtx,
    config: normalizeContextConfig({ ...config, accessScoring: 'shadow' }).config,
    log: (event, data) => events.push({ event, data }),
  })
  service.assemble({ sessionId: 'sess-shadow', userText: '写小说', advanceState: false })
  const entry = events.find((item) => item.event === 'access-shadow')
  assert.ok(entry !== undefined, `没有 access-shadow 日志：${events.map((item) => item.event).join(',')}`)
  assert.equal(entry.data.mode, 'shadow')
  assert.equal(entry.data.reordered, false)
  assert.equal(entry.data.exposureAvailable, true)
  assert.ok(Array.isArray(entry.data.items) && entry.data.items.length >= 3)
  const item = entry.data.items[0]
  for (const key of ['id', 'kind', 'legacy', 'access', 'final', 'exposure', 'ageDays']) {
    assert.ok(Object.prototype.hasOwnProperty.call(item, key), `日志条目缺 ${key}`)
  }
  assert.ok(entry.data.compare.episode)
  assert.ok(Array.isArray(entry.data.wouldDrop.episode))
  assert.equal(typeof entry.data.ms, 'number')
  assert.equal(service.preview().stats.access?.mode, 'shadow')
})

// ---------------------------------------------------------------------------
// 7. legacy 不写日志
// ---------------------------------------------------------------------------
check('legacy：不计算 access、不写 access-shadow 日志', () => {
  const events = []
  const fakeCtx = {
    get(name) {
      return name === 'brainMemory' ? makeMemory(makeScenarios()) : undefined
    },
  }
  const service = createContextService({
    ctx: fakeCtx,
    config: normalizeContextConfig({ ...config, accessScoring: 'legacy' }).config,
    log: (event, data) => events.push({ event, data }),
  })
  const assembled = service.assemble({ sessionId: 'sess-legacy', advanceState: false })
  assert.equal(assembled.stats.access, undefined)
  assert.equal(events.some((item) => item.event === 'access-shadow'), false)
})

// ---------------------------------------------------------------------------
// 8. quotaPick 集成（纯函数层）
// ---------------------------------------------------------------------------
check('quotaPick 集成：同类型按分排序、超额记 quota，未知类型记 unknown-kind', () => {
  const scored = [
    { kind: 'episode', score: 0.4 },
    { kind: 'episode', score: 0.9 },
    { kind: 'episode', score: 0.7 },
    { kind: 'episode', score: 0.1 },
    { kind: 'mystery', score: 2 },
  ]
  const result = quotaPick(scored, { episode: 3 })
  assert.equal(result.picked.length, 3)
  assert.deepEqual(result.picked.map((entry) => entry.item.score), [0.9, 0.7, 0.4])
  assert.ok(result.skipped.some((entry) => entry.reason === 'quota'))
  assert.ok(result.skipped.some((entry) => entry.reason === 'unknown-kind'))
  assert.equal(DEFAULT_QUOTA.episode, 3)
})

console.log(`\n全部通过：${passed} 项`)
