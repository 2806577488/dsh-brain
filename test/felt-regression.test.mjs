/**
 * v2.3.8 回归：felt 投影的语义夹具与边界用例（纯函数，不依赖 DSH / DB）。
 *
 *   node test/felt-regression.test.mjs
 *
 * 要证明的事：
 *   1. 7 标签固定顺序、每轮 ≤2、冲突 → 说不上来、平静不描写；
 *   2. 阈值边界：|valence−0.5| = 0.15、energy = 0.3、tiredTurns = 10、curiosityEnergy = 0.5、conf = 0.5；
 *   3. 同一输入幂等；空/缺数据不崩；
 *   4. 阈值可配置（`config.feltThresholds` → `projectFelt/feltForTurn`），默认输出与 v2.3.7 完全一致；
 *   5. `feltSnapshot` 记录阈值版本 `felt_v`；
 *   6. `feltEnabled=false` 时服务不注入、不写 `experience`；
 *   7. `metacognitionLines` 只有 conf<0.4 / inferred 两条，不新增 access 版。
 */
import assert from 'node:assert/strict'

import { normalizeContextConfig } from '../src/config.js'
import { createContextService } from '../src/context.js'
import {
  FELT_LABELS,
  FELT_MAX_LABELS,
  FELT_THRESHOLDS,
  feltForTurn,
  feltSnapshot,
  feltThresholdVersion,
  metacognitionLines,
  normalizeFeltThresholds,
  projectFelt,
  renderFeltLine,
} from '../src/felt.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const labelsOf = (felt) => felt.labels.map((item) => item.label)
const BASE_MOOD = { valence: 0.5, energy: 0.6, affection: 0.5 }
const close = (actual, expected, epsilon = 1e-9) =>
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} 应约等于 ${expected}`)

// ---------------------------------------------------------------------------
// 1. 词表 / 固定顺序 / 上限
// ---------------------------------------------------------------------------
check('固定 7 标签与顺序（拿不准/被顶/被认可/好奇/疲惫/平静/说不上来）', () => {
  assert.deepEqual(FELT_LABELS, ['拿不准', '被顶', '被认可', '好奇', '疲惫', '平静', '说不上来'])
  assert.equal(FELT_MAX_LABELS, 2)
})

check('每轮最多 2 个（低 conf + 冲突 + 好奇 + 被顶全上也不超 2）', () => {
  const felt = projectFelt({
    mood: BASE_MOOD,
    signals: { conf: 0.1, newInfo: true, corrected: true, confirmed: true, interrupted: true },
  })
  assert.ok(felt.labels.length <= FELT_MAX_LABELS, JSON.stringify(felt.labels))
})

check('拿不准可叠加好奇（固定顺序：拿不准在前、好奇在后）', () => {
  const felt = projectFelt({ mood: BASE_MOOD, signals: { conf: 0.3, newInfo: true } })
  assert.deepEqual(labelsOf(felt), ['拿不准', '好奇'])
})

check('冲突（被顶 + 被认可）→ 只说"说不上来"，不编词', () => {
  const felt = projectFelt({ mood: BASE_MOOD, signals: { corrected: true, confirmed: true } })
  assert.deepEqual(labelsOf(felt), ['说不上来'])
  assert.equal(felt.reason, 'conflict')
})

check('平静：|valence−0.5| < 0.15 → 不描写情绪', () => {
  const felt = projectFelt({ mood: BASE_MOOD, signals: {} })
  assert.deepEqual(labelsOf(felt), ['平静'])
  assert.equal(felt.describe, false)
  assert.ok(renderFeltLine(felt).includes('不描写情绪'))
})

// ---------------------------------------------------------------------------
// 2. 阈值边界
// ---------------------------------------------------------------------------
check('边界：calmValence=±0.15（0.15 不算平静，0.14 算）', () => {
  // |0.35−0.5| = 0.15 → 不算平静 → 说不上来
  assert.deepEqual(labelsOf(projectFelt({ mood: { ...BASE_MOOD, valence: 0.35 }, signals: {} })), ['说不上来'])
  // |0.36−0.5| = 0.14 → 平静
  assert.deepEqual(labelsOf(projectFelt({ mood: { ...BASE_MOOD, valence: 0.36 }, signals: {} })), ['平静'])
  // 上侧对称：0.65 → 不平静；0.64 → 平静
  assert.deepEqual(labelsOf(projectFelt({ mood: { ...BASE_MOOD, valence: 0.65 }, signals: {} })), ['说不上来'])
  assert.deepEqual(labelsOf(projectFelt({ mood: { ...BASE_MOOD, valence: 0.64 }, signals: {} })), ['平静'])
  // |valence−0.5| = 0.3（valence 0.2 / 0.8）一定不平静
  assert.deepEqual(labelsOf(projectFelt({ mood: { ...BASE_MOOD, valence: 0.2 }, signals: {} })), ['说不上来'])
})

check('边界：tiredEnergy=0.3（0.29 疲惫，0.3 不疲惫）', () => {
  assert.deepEqual(labelsOf(projectFelt({ mood: { ...BASE_MOOD, energy: 0.29 }, signals: {} })), ['疲惫'])
  assert.deepEqual(labelsOf(projectFelt({ mood: { ...BASE_MOOD, energy: 0.3 }, signals: {} })), ['平静'])
})

check('边界：curiosityEnergy=0.5（0.5 好奇，0.49 不好奇）', () => {
  assert.deepEqual(labelsOf(projectFelt({ mood: { ...BASE_MOOD, energy: 0.5 }, signals: { newInfo: true } })), ['好奇'])
  assert.deepEqual(labelsOf(projectFelt({ mood: { ...BASE_MOOD, energy: 0.49 }, signals: { newInfo: true } })), ['平静'])
})

check('边界：tiredTurns=10（11 疲惫，10 不疲惫，0 不算）', () => {
  assert.deepEqual(labelsOf(projectFelt({ mood: BASE_MOOD, signals: { turns: 11 } })), ['疲惫'])
  assert.deepEqual(labelsOf(projectFelt({ mood: BASE_MOOD, signals: { turns: 10 } })), ['平静'])
  assert.deepEqual(labelsOf(projectFelt({ mood: BASE_MOOD, signals: { turns: 0 } })), ['平静'])
})

check('边界：uncertain=0.5（0.49 拿不准，0.5 不拿不准）', () => {
  assert.deepEqual(labelsOf(projectFelt({ mood: BASE_MOOD, signals: { conf: 0.49 } })), ['拿不准'])
  assert.deepEqual(labelsOf(projectFelt({ mood: BASE_MOOD, signals: { conf: 0.5 } })), ['平静'])
})

// ---------------------------------------------------------------------------
// 3. 幂等 / 空值
// ---------------------------------------------------------------------------
check('同一输入幂等（连调两次结果深度相等；不含时间字段）', () => {
  const input = { mood: { ...BASE_MOOD, energy: 0.2 }, signals: { conf: 0.2, newInfo: true } }
  assert.deepEqual(projectFelt(input), projectFelt(input))
})

check('空/缺数据不崩：projectFelt() / {} / 脏值都返回合法结构', () => {
  for (const input of [undefined, {}, { mood: null, signals: null }, { mood: { valence: 'x' }, signals: { conf: 'y' } }]) {
    const felt = projectFelt(input)
    assert.ok(Array.isArray(felt.labels) && felt.labels.length <= FELT_MAX_LABELS)
    assert.equal(typeof felt.describe, 'boolean')
    assert.equal(typeof felt.reason, 'string')
  }
  assert.deepEqual(labelsOf(projectFelt()), ['平静'], '默认 mood/信号 → 平静，不崩')
})

// ---------------------------------------------------------------------------
// 4. 阈值可配置（默认输出不变）
// ---------------------------------------------------------------------------
check('阈值可配置：uncertain 放宽到 0.7 → 0.6 也算拿不准', () => {
  const base = projectFelt({ mood: BASE_MOOD, signals: { conf: 0.6 } })
  assert.deepEqual(labelsOf(base), ['平静'], '默认阈值下 0.6 不拿不准')
  const strict = projectFelt({ mood: BASE_MOOD, signals: { conf: 0.6 }, thresholds: { uncertain: 0.7 } })
  assert.deepEqual(labelsOf(strict), ['拿不准'])
})

check('阈值归一化：非法值回落默认、越界值被夹紧、幂等', () => {
  const defaults = normalizeFeltThresholds()
  assert.deepEqual(defaults, { ...FELT_THRESHOLDS })
  const clamped = normalizeFeltThresholds({ uncertain: 9, tiredTurns: -5, calmValence: 9, curiosityEnergy: 'x' })
  assert.equal(clamped.uncertain, 1)
  assert.equal(clamped.tiredTurns, 1)
  assert.equal(clamped.calmValence, 0.5)
  assert.equal(clamped.curiosityEnergy, FELT_THRESHOLDS.curiosityEnergy)
  assert.deepEqual(normalizeFeltThresholds(clamped), clamped, '归一化必须幂等')
})

check('feltForTurn 透传 thresholds：calmValence 放大后 0.7 valence 也平静', () => {
  const base = feltForTurn({ mood: { ...BASE_MOOD, valence: 0.7 }, userText: '好' })
  assert.deepEqual(labelsOf(base), ['说不上来'])
  const broad = feltForTurn({ mood: { ...BASE_MOOD, valence: 0.7 }, userText: '好', thresholds: { calmValence: 0.5 } })
  assert.deepEqual(labelsOf(broad), ['平静'])
})

check('阈值版本串：默认稳定、改值即变、可回放', () => {
  assert.equal(feltThresholdVersion(), 'v1:u.50-c.50-t.30-r10-v.15')
  assert.equal(feltThresholdVersion(FELT_THRESHOLDS), feltThresholdVersion())
  assert.notEqual(feltThresholdVersion({ calmValence: 0.5 }), feltThresholdVersion())
})

// ---------------------------------------------------------------------------
// 5. snapshot 与元认知
// ---------------------------------------------------------------------------
check('feltSnapshot：≤2 标签 + heuristic + felt_v（阈值版本随配置变化）', () => {
  const felt = projectFelt({ mood: BASE_MOOD, signals: { corrected: true, confirmed: true } })
  const snapshot = feltSnapshot(felt)
  assert.equal(snapshot.labels.length, 1)
  assert.equal(snapshot.heuristic, true)
  assert.equal(snapshot.felt_v, feltThresholdVersion())
  const custom = feltSnapshot(felt, { thresholds: { uncertain: 0.8 } })
  assert.notEqual(custom.felt_v, snapshot.felt_v)
})

check('metacognitionLines：只有 conf<0.4 / inferred 两条，不新增 access 版', () => {
  assert.deepEqual(metacognitionLines({ conf: 0.39, sourceKind: 'user_said' }), ['我没把握'])
  assert.deepEqual(metacognitionLines({ conf: 0.4, sourceKind: 'user_said' }), [])
  assert.deepEqual(metacognitionLines({ conf: 0.9, sourceKind: 'inferred' }), ['这是我猜的'])
  assert.deepEqual(metacognitionLines({ conf: 0.1, sourceKind: 'inferred' }), ['我没把握', '这是我猜的'])
  assert.equal(metacognitionLines({ conf: 0.1, sourceKind: 'inferred' }).join('').includes('想不起来'), false)
})

// ---------------------------------------------------------------------------
// 6. 服务层：feltEnabled=false 不注入、不写 experience（opt-in 不变）
// ---------------------------------------------------------------------------
/** 与其它回归测试同构的最小记忆桩（只提供 buildContextText 用到的字段）。 */
function makeMemory(options = {}) {
  const experiences = []
  const meta = new Map()
  return {
    factsForPrompt: () => (options.facts ?? []),
    summaries: () => ({ user: { text: '', chars: 0 }, self: { text: '', chars: 0 } }),
    profile: () => ({ userName: null }),
    recallEpisodes: () => [],
    recallOriginals: () => [],
    recallFeatureWeights: () => ({ relevance: 1, salience: 1, recency: 1, topic: 1, affection: 1 }),
    markFactsInjected: () => 0,
    recallExposure: () => ({ available: false, exposure: {} }),
    metaGet: (key) => (meta.has(key) && meta.get(key) !== '' ? meta.get(key) : undefined),
    metaSet: (key, value) => {
      meta.set(key, value)
      return true
    },
    recentTurns: () => [{ id: 'turn-1', user: '不对，你记错了', assistant: '抱歉', turn: 1, seq: 1 }],
    recordExperience: (input) => {
      experiences.push(input)
      return { inserted: (input?.labels ?? []).length, ids: [] }
    },
    experiences,
  }
}

function makeCtx(memory) {
  return { get: (name) => (name === 'brainMemory' ? memory : undefined) }
}

check('feltEnabled=false：不注入【即时】、不调用 recordExperience', () => {
  const memory = makeMemory({ facts: [{ id: 'fact-x', text: '用户喜欢写小说', kind: 'preference', weight: 0.7, lastSeenAt: new Date().toISOString(), conf: 0.6, sourceKind: 'user_said' }] })
  const { config } = normalizeContextConfig({ feltEnabled: false })
  const events = []
  const service = createContextService({ ctx: makeCtx(memory), config, log: (event) => events.push(event) })
  const assembled = service.assemble({ sessionId: 'sess-felt-off', userText: '不对，你记错了', advanceState: true })
  assert.equal(assembled.text.includes('【即时】'), false)
  assert.equal(memory.experiences.length, 0)
  assert.equal(events.includes('felt-context-failed'), false)
})

check('feltEnabled=true：注入【即时】并写 experience（v2.3.7 行为不变）', () => {
  const memory = makeMemory({ facts: [{ id: 'fact-x', text: '用户喜欢写小说', kind: 'preference', weight: 0.7, lastSeenAt: new Date().toISOString(), conf: 0.6, sourceKind: 'user_said' }] })
  const { config } = normalizeContextConfig({ feltEnabled: true })
  const service = createContextService({ ctx: makeCtx(memory), config, log: () => {} })
  const assembled = service.assemble({ sessionId: 'sess-felt-on', userText: '不对，你记错了', advanceState: true })
  assert.ok(assembled.text.includes('【即时】当前感受：'), assembled.text)
  assert.ok(memory.experiences.length >= 1, '开启后应写 experience')
})

console.log(`\n全部通过：${passed} 项`)
