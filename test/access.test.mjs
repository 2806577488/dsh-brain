/**
 * v2.3.5 → P1 前置：access 纯函数自测（公式 / 归一化 / 配额 / explain / legacy 映射 / shadow 对拍）。
 *
 * 跑法：node test/access.test.mjs
 * 风格沿用 repo 里其他测试（手写 assertion 计数，不用 node:test）。
 */
import assert from 'node:assert/strict'

import {
  ACCESS_WEIGHTS,
  CAP_N,
  DEFAULT_QUOTA,
  EXPOSURE_ALPHA,
  FACT_KIND_PRIORITY,
  TAU_DAYS,
  exposurePenalty,
  formatExplain,
  legacyWeights,
  normalizeRec,
  normalizeKind,
  quotaPick,
  scoreAccess,
  shadowCompare,
  toAccess,
} from '../src/access.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

/** 1 + ln(1 + CAP_N)：normalizeRec 的分母常量。 */
const DENOM = 1 + Math.log(1 + CAP_N)
const close = (actual, expected, epsilon = 1e-9) =>
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} 应约等于 ${expected}`)

// ---- 1. 常量与公式基础 -----------------------------------------------------
check('权重和恰为 1（分项都在 [0,1] 时不可能溢出）', () => {
  const sum = ACCESS_WEIGHTS.rec + ACCESS_WEIGHTS.rel + ACCESS_WEIGHTS.imp + ACCESS_WEIGHTS.goal + ACCESS_WEIGHTS.mood
  close(sum, 1)
  assert.equal(CAP_N, 50)
  assert.equal(EXPOSURE_ALPHA, 0.3)
  assert.deepEqual({ ...TAU_DAYS }, { episode: 14, fact: 90, entity: 180, turn: 14 })
  assert.deepEqual({ ...DEFAULT_QUOTA }, { episode: 3, fact: 5, entity: 2, turn: 3 })
})

// ---- 2. normalizeRec ------------------------------------------------------
check('rec：n=0、Δt=0 有基础可及性 1/(1+ln51)≈0.2028（不是 0）', () => {
  const value = normalizeRec(0, 0, 14)
  close(value, 1 / DENOM)
  assert.ok(value > 0 && value < 0.21, `value=${value}`)
})

check('rec：n=CAP_N、Δt=0 → 恰为 1；n 再大也 clamp 到 1', () => {
  close(normalizeRec(CAP_N, 0, TAU_DAYS.episode), 1)
  assert.equal(normalizeRec(1e9, 0, 14), 1)
  assert.ok(normalizeRec(1e9, 0, 14) <= 1)
})

check('rec：Δt=τ 衰减到 e⁻¹ 倍；Δτ 越大越耐忘', () => {
  const base = normalizeRec(0, 0, 14)
  const oneTau = normalizeRec(0, 14, 14)
  close(oneTau / base, Math.exp(-1), 1e-9)
  // fact τ=90d：同样 14 天后衰减远小于 episode τ=14d
  assert.ok(normalizeRec(0, 14, TAU_DAYS.fact) > normalizeRec(0, 14, TAU_DAYS.episode))
})

check('rec：负值/NaN/非法 τ、capN 都不炸且结果在 [0,1]', () => {
  assert.equal(normalizeRec(-5, -3, 0, Number.NaN), 1 / DENOM, '负 n/负 Δt/非法 τ 按 0/默认处理')
  const values = [normalizeRec(Number.NaN, Number.NaN, Number.NaN), normalizeRec(0, 0, 0), normalizeRec(0, 1e9, 14)]
  for (const value of values) assert.ok(Number.isFinite(value) && value >= 0 && value <= 1)
})

// ---- 3. scoreAccess -------------------------------------------------------
check('access：全分项 1、无抑制 → 1；inh 0.17 → 0.83', () => {
  close(scoreAccess({ rec: 1, rel: 1, imp: 1, goal: 1, mood: 1 }), 1)
  close(scoreAccess({ rec: 1, rel: 1, imp: 1, goal: 1, mood: 1, inh: 0.17 }), 0.83)
})

check('access：inh 拉低总分（负证据），过强时夹到 0', () => {
  const base = scoreAccess({ rec: 0.5, rel: 0.8, imp: 0.4 })
  const inhibited = scoreAccess({ rec: 0.5, rel: 0.8, imp: 0.4, inh: 0.2 })
  assert.ok(inhibited < base, `${inhibited} !< ${base}`)
  close(base - inhibited, 0.2)
  close(scoreAccess({ rec: 1, rel: 1, imp: 1, goal: 1, mood: 1, inh: 0.9 }), 0.1)
  assert.equal(scoreAccess({ inh: 2 }), 0)
})

check('access：缺字段/脏值按 0，结果始终在 [0,1]', () => {
  assert.equal(scoreAccess(), 0)
  assert.equal(scoreAccess({ rel: Number.NaN, rec: 'x', imp: 2 }), 0.2, 'imp 2 被夹到 1 → 0.20')
  const value = scoreAccess({ rec: 9, rel: -3, imp: 0.5, goal: Number.POSITIVE_INFINITY, mood: 0.5 })
  assert.ok(value >= 0 && value <= 1)
})

// ---- 4. exposurePenalty ---------------------------------------------------
check('曝光惩罚：0 次 → 1（不罚）；单调递减；负值按 0', () => {
  assert.equal(exposurePenalty(0), 1)
  assert.equal(exposurePenalty(-3), 1)
  const p3 = exposurePenalty(3)
  close(p3, 1 / (1 + 0.3 * Math.log(4)))
  assert.ok(p3 > 0.6 && p3 < 0.75, `p3=${p3}`)
  assert.ok(exposurePenalty(0) > exposurePenalty(5) && exposurePenalty(5) > exposurePenalty(50))
})

// ---- 5. quotaPick ---------------------------------------------------------
/** 造若干同类型候选。 */
function items(kind, count, startScore = 0.9, step = 0.1) {
  return Array.from({ length: count }, (_, index) => ({ kind, id: `${kind}-${index + 1}`, score: startScore - index * step }))
}

check('配额：episode 只取 3 条，其余 reason=quota', () => {
  const result = quotaPick(items('episode', 6))
  assert.equal(result.picked.length, 3)
  assert.deepEqual(result.picked.map((entry) => entry.item.id), ['episode-1', 'episode-2', 'episode-3'])
  assert.equal(result.skipped.length, 3)
  assert.ok(result.skipped.every((entry) => entry.reason === 'quota'))
  assert.deepEqual(result.counts, { episode: 3 })
  assert.deepEqual(result.picked.map((entry) => entry.rank), [1, 2, 3])
})

check('配额：混合类型各按上限（episode3/fact5/entity2/turn3）', () => {
  const pool = [...items('episode', 5), ...items('fact', 7), ...items('entity', 4), ...items('turn', 5)]
  const result = quotaPick(pool)
  assert.deepEqual(result.counts, { episode: 3, fact: 5, entity: 2, turn: 3 })
  assert.equal(result.picked.length, 13)
  assert.equal(result.skipped.length, 21 - 13)
})

check('配额：稳定排序（同分保持输入顺序）且不改入参', () => {
  const pool = [
    { kind: 'fact', id: 'a', score: 0.5 },
    { kind: 'fact', id: 'b', score: 0.5 },
    { kind: 'fact', id: 'c', score: 0.9 },
  ]
  const before = pool.map((item) => item.id)
  const result = quotaPick(pool)
  assert.deepEqual(result.picked.map((entry) => entry.item.id), ['c', 'a', 'b'])
  assert.deepEqual(pool.map((item) => item.id), before)
})

check('配额：未知类型跳过（reason=unknown-kind），不影响已知类型', () => {
  const result = quotaPick([{ kind: 'note', id: 'b1', score: 0.9 }, ...items('fact', 2)])
  assert.equal(result.picked.length, 2)
  assert.deepEqual(result.skipped.map((entry) => entry.reason), ['unknown-kind'])
  assert.equal(result.counts.note, undefined)
})

check('配额：空输入 / 非数组不炸', () => {
  assert.deepEqual(quotaPick([]), { picked: [], skipped: [], counts: {} })
  assert.deepEqual(quotaPick(undefined), { picked: [], skipped: [], counts: {} })
})

// ---- 6. explain -----------------------------------------------------------
check('explain：与设计文档逐字一致', () => {
  const line = formatExplain({
    rank: 12,
    kind: 'episode',
    score: 0.71,
    parts: { rec: 0.18, rel: 0.35, imp: 0.2, goal: 0.1, mood: 0.05 },
    inh: 0.17,
  })
  assert.equal(line, '#12 [episode] 0.71 = rec .18  rel .35  imp .20  goal .10  mood .05  −inh .17')
})

check('explain：可选字段 character/narrative/conf/src 顺序固定', () => {
  const line = formatExplain({
    rank: 2,
    kind: 'fact',
    score: 0.5,
    parts: {},
    inh: 0,
    characterId: 'self',
    narrative: 1,
    conf: 0.62,
    sourceKind: 'inferred',
  })
  assert.equal(
    line,
    '#2 [fact] 0.50 = rec .00  rel .00  imp .00  goal .00  mood .00  −inh .00  character=self  narrative  conf .62(src=inferred)',
  )
})

// ---- 7. legacy 映射 -------------------------------------------------------
check('legacyWeights：三套旧系数与 memory.js 实际公式一致', () => {
  assert.deepEqual({ ...legacyWeights('episode') }, { rec: 0.15, rel: 0.55, imp: 0.3, goal: 0, mood: 0 })
  const turn = legacyWeights('turn')
  assert.equal(turn.rel, 0.55)
  assert.equal(turn.relTopic, 0.2)
  assert.equal(turn.rec, 0.15)
  assert.equal(turn.tieBreakArchived, 0.12, 'archived 只作 tie-breaker')
  const fact = legacyWeights('fact')
  assert.equal(fact.impWeight, 0.45)
  assert.equal(fact.impKind, 0.15)
  assert.equal(fact.rel, 0.35)
  assert.equal(fact.rec, 0.05)
  assert.equal(legacyWeights('episodes').rel, 0.55, '复数别名')
  assert.equal(legacyWeights('note'), undefined)
})

check('toAccess：episode 三个分项直接映射 + clamp', () => {
  const parts = toAccess({ kind: 'episode', legacy: { relevance: 0.8, salience: 0.6, recency: 0.5 } })
  assert.deepEqual(parts, { rec: 0.5, rel: 0.8, imp: 0.6, goal: 0, mood: 0 })
  assert.deepEqual(toAccess({ kind: 'episode', legacy: { relevance: 2, salience: -1, recency: Number.NaN } }), {
    rec: 0,
    rel: 1,
    imp: 0,
    goal: 0,
    mood: 0,
  })
})

check('toAccess：turn 的 topic 并入 rel（0.55/0.75、0.20/0.75 归一化）', () => {
  const parts = toAccess({ kind: 'turn', legacy: { relevance: 1, topicOverlap: 0, recency: 0.5 } })
  close(parts.rel, 0.55 / 0.75)
  assert.deepEqual(toAccess({ kind: 'turn', legacy: { relevance: 1, topicOverlap: 1 } }).rel, 1)
  assert.equal(toAccess({ kind: 'turn', legacy: { relevance: 0.5, topicOverlap: 0.5 } }).imp, 0)
})

check('toAccess：fact 的 weight + kind 优先级归一化为 imp', () => {
  // (0.45*0.6 + 0.15*1)/0.60 = 0.7
  const byProfile = toAccess({ kind: 'fact', legacy: { weight: 0.6, kind: 'profile', relevance: 0.4, recency: 0.5 } })
  close(byProfile.imp, 0.7)
  assert.equal(byProfile.rel, 0.4)
  assert.equal(byProfile.rec, 0.5)
  // 显式 kindPriority 覆盖默认表：(0.27+0.15*0.3)/0.6 = 0.525
  const byExplicit = toAccess({ kind: 'fact', legacy: { weight: 0.6, kindPriority: 0.3 } })
  close(byExplicit.imp, 0.525)
  assert.equal(FACT_KIND_PRIORITY.profile, 1, 'kind 优先级表镜像 memory.js:232')
})

check('toAccess：未知类型走透传分支（不抛错）', () => {
  const parts = toAccess({ kind: 'note', legacy: { relevance: 0.5, imp: 0.25, goal: 0.5, mood: 0.5, recency: 0.25 } })
  assert.deepEqual(parts, { rec: 0.25, rel: 0.5, imp: 0.25, goal: 0.5, mood: 0.5 })
})

// ---- 8. shadowCompare -----------------------------------------------------
check('shadowCompare：完全一致 → overlap 全中、jaccard 1、top1Same', () => {
  const result = shadowCompare(['a', 'b', 'c'], ['a', 'b', 'c'])
  assert.deepEqual(result, { overlap: 3, union: 3, jaccard: 1, top1Same: true, overlapRate: 1 })
})

check('shadowCompare：部分重叠（交集/并集/首条不同）', () => {
  const result = shadowCompare(['a', 'b', 'c'], ['b', 'c', 'd'])
  assert.equal(result.overlap, 2)
  assert.equal(result.union, 4)
  close(result.jaccard, 0.5)
  assert.equal(result.top1Same, false)
  close(result.overlapRate, 2 / 3)
})

check('shadowCompare：完全不重叠 / 空数组 / 重复 id 去重', () => {
  assert.deepEqual(shadowCompare(['a'], ['b']), { overlap: 0, union: 2, jaccard: 0, top1Same: false, overlapRate: 0 })
  assert.deepEqual(shadowCompare([], []), { overlap: 0, union: 0, jaccard: 1, top1Same: false, overlapRate: 1 })
  const dedup = shadowCompare(['a', 'a', 'b'], ['a', 'b'])
  assert.deepEqual(dedup, { overlap: 2, union: 2, jaccard: 1, top1Same: true, overlapRate: 1 })
})

// ---- 9. 端到端：旧分 → access 分（shadow 对拍的最小闭环） ------------------
check('端到端：同一 episode 用 legacy 分与 access 分都能算出来（shadow 可对拍）', () => {
  const episode = { relevance: 0.9, salience: 0.6, recency: 0.7 }
  const legacyScore = episode.relevance * 0.55 + episode.salience * 0.3 + episode.recency * 0.15
  const parts = toAccess({ kind: 'episode', legacy: episode })
  const accessScore = scoreAccess(parts)
  close(legacyScore, 0.78)
  close(accessScore, 0.35 * 0.9 + 0.2 * 0.6 + 0.3 * 0.7)
  assert.ok(accessScore > 0 && accessScore <= 1)
})

check('normalizeKind：别名与未知类型', () => {
  assert.equal(normalizeKind('EP'), 'episode', 'EP 是 episode 的别名')
  assert.equal(normalizeKind('episodes'), 'episode')
  assert.equal(normalizeKind(' originals '), 'turn')
  assert.equal(normalizeKind('note'), 'note')
  assert.equal(normalizeKind(undefined), '')
})

console.log(`\n全部通过：${passed} 项`)
