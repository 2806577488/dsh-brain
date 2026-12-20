/**
 * Phase 3.1 回归：独立认知主体（档案 / 观察 / 观点 / 变化历史 / 上下文）。
 *
 *   node test/phase3-1.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

function createFakeCtx() {
  const services = new Map()
  const disposers = []
  const ctx = {
    get: (name) => services.get(name),
    provide: (name, value) => {
      services.set(name, value)
      return () => services.delete(name)
    },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    on: () => () => {},
    inject: () => {},
    disposeAll() {
      while (disposers.length > 0) {
        try {
          disposers.pop()?.()
        } catch {
          /* ignore */
        }
      }
      services.clear()
    },
  }
  return ctx
}

function boot(dir) {
  const ctx = createFakeCtx()
  memoryPlugin.apply(ctx, { dataDir: dir })
  return ctx
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase3-1-'))

try {
  const ctx = boot(path.join(ROOT, 'live'))
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')
  const store = memory.entities()
  // v3.8.2（Phase 2 去医疗化）：通用认知测试用通用实体类型，不借用医疗语义。
  const customer = store.upsert({ kind: 'person', name: '客户甲', characterId: 'c-A' })
  const episode = memory.episodeCreate(
    { type: 'conversation', title: '第一次咨询', sourceTurnId: 'ep-3-1' },
    { sessionId: 's1' },
  )

  check('认知档案：按角色独立、版本递增、保留历史', () => {
    const first = memory.cognitiveProfileUpdate('A 认为用户偏好先分析风险', { sessionId: 's1' })
    assert.equal(first.version, 1)
    const second = memory.cognitiveProfileUpdate('A 认为用户偏好先分析风险，再行动', { sessionId: 's1' })
    assert.equal(second.version, 2)
    assert.equal(memory.cognitiveProfile({ sessionId: 's1' }).summary.includes('再行动'), true)
    assert.equal(memory.cognitiveProfileHistory({ sessionId: 's1' }).length, 2)
    assert.equal(memory.cognitiveProfile({ sessionId: 's2' }), null, 'B 不应自动拥有 A 的档案')
  })

  check('观察：保留来源类型与时间，可按实体/类型过滤', () => {
    const fact = memory.observationCreate(
      {
        content: '用户明确说最近工作压力大',
        type: 'fact',
        sourceType: 'user_said',
        entityId: customer.id,
        observedAt: '2026-02-01T10:00:00.000Z',
        sourceTurnId: 't-obs-1',
      },
      { sessionId: 's1' },
    )
    const inference = memory.observationCreate(
      {
        content: '用户可能需要更宽松的任务安排',
        type: 'inference',
        sourceType: 'model_inference',
        entityId: customer.id,
        sourceTurnId: 't-obs-2',
      },
      { sessionId: 's1' },
    )
    assert.equal(fact.sourceType, 'user_said')
    assert.equal(inference.sourceType, 'model_inference')
    assert.equal(memory.observationList({ sessionId: 's1', entityId: customer.id }).length, 2)
    assert.equal(memory.observationList({ sessionId: 's1', type: 'inference' }).length, 1)
  })

  check('观察幂等：同一 source_turn_id + 类型 + 内容只写一条', () => {
    const first = memory.observationCreate(
      { content: '重复观察', type: 'fact', sourceTurnId: 't-obs-dup' },
      { sessionId: 's1' },
    )
    const again = memory.observationCreate(
      { content: '重复观察', type: 'fact', sourceTurnId: 't-obs-dup' },
      { sessionId: 's1' },
    )
    assert.equal(first.id, again.id)
    assert.equal(memory.observationList({ sessionId: 's1' }).filter((item) => item.content === '重复观察').length, 1)
  })

  check('观察关联 Episode：同角色可关联，跨角色/不存在拒绝', () => {
    const observation = memory.observationCreate(
      { content: '用户在本次咨询中提到头痛', type: 'fact', sourceTurnId: 't-obs-ep' },
      { sessionId: 's1' },
    )
    const linked = memory.observationLinkEpisode(observation.id, episode.id, { sessionId: 's1' })
    assert.equal(linked.episodeId, episode.id)
    assert.equal(memory.observationLinkEpisode(observation.id, 'ep-missing', { sessionId: 's1' }), null)
    assert.equal(memory.observationLinkEpisode(observation.id, episode.id, { sessionId: 's2' }), null)
  })

  check('观点：按对象创建、证据保留、同 proposition 幂等', () => {
    const belief = memory.beliefCreate(
      {
        subjectType: 'entity',
        subjectId: customer.id,
        proposition: '客户甲可能是偏头痛',
        confidence: 0.6,
        evidenceRefs: ['obs-1'],
      },
      { sessionId: 's1' },
    )
    assert.equal(belief.status, 'active')
    assert.deepEqual(belief.evidenceRefs, ['obs-1'])
    const again = memory.beliefCreate(
      { subjectType: 'entity', subjectId: customer.id, proposition: '客户甲可能是偏头痛' },
      { sessionId: 's1' },
    )
    assert.equal(again.id, belief.id)
    assert.equal(memory.beliefList({ sessionId: 's1', subjectType: 'entity', subjectId: customer.id }).length, 1)
  })

  check('观点更新：置信度变化写历史，不静默覆盖', () => {
    const belief = memory.beliefList({ sessionId: 's1', subjectType: 'entity', subjectId: customer.id })[0]
    const updated = memory.beliefUpdate(
      belief.id,
      { confidence: 0.8, reason: 'new-evidence', evidenceRefs: ['obs-1', 'obs-2'] },
      { sessionId: 's1' },
    )
    assert.equal(updated.confidence, 0.8)
    const history = memory.beliefHistory(belief.id, { sessionId: 's1' })
    assert.equal(history.length, 2) // created + updated
    assert.equal(history[1].newConfidence, 0.8)
  })

  check('观点挑战：状态 challenged、置信度下降、历史保留', () => {
    const belief = memory.beliefList({ sessionId: 's1', subjectType: 'entity', subjectId: customer.id })[0]
    const challenged = memory.beliefChallenge(
      belief.id,
      { evidenceRefs: ['counter-1'], reason: 'contradiction', sourceTurnId: 't-counter', sessionId: 's1' },
    )
    assert.equal(challenged.status, 'challenged')
    assert.ok(challenged.confidence < 0.8)
    assert.equal(memory.beliefHistory(belief.id, { sessionId: 's1' }).length, 3)
  })

  check('观点替代：旧观点 superseded，新观点独立存在', () => {
    const oldBelief = memory.beliefList({ sessionId: 's1', subjectType: 'entity', subjectId: customer.id })[0]
    const newBelief = memory.beliefCreate(
      {
        subjectType: 'entity',
        subjectId: customer.id,
        proposition: '客户甲更可能是紧张性头痛',
        confidence: 0.55,
      },
      { sessionId: 's1' },
    )
    const superseded = memory.beliefSupersede(oldBelief.id, newBelief.id, { sessionId: 's1' })
    assert.equal(superseded.status, 'superseded')
    assert.equal(memory.beliefList({ sessionId: 's1', status: 'active' }).some((item) => item.id === newBelief.id), true)
  })

  check('认知上下文：带来源标签，且只含当前角色数据', () => {
    const context = memory.cognitiveContext({ sessionId: 's1', entityId: customer.id })
    assert.equal(context.characterId, 'c-A')
    assert.ok(context.observations.every((item) => item.sourceTag === 'SELF_OBSERVATION'))
    assert.ok(context.beliefs.every((item) => item.sourceTag === 'SELF_BELIEF'))
    assert.ok(context.profile.summary.includes('用户偏好'))
    const bContext = memory.cognitiveContext({ sessionId: 's2', entityId: customer.id })
    assert.equal(bContext.characterId, 'c-B')
    assert.equal(bContext.profile, null)
    assert.deepEqual(bContext.observations, [])
  })

  check('A/B 隔离：同一实体各自观点，互不覆盖', () => {
    const aBelief = memory.beliefCreate(
      { subjectType: 'entity', subjectId: customer.id, proposition: 'A 认为客户甲需要回访', confidence: 0.7 },
      { sessionId: 's1' },
    )
    const bBelief = memory.beliefCreate(
      { subjectType: 'entity', subjectId: customer.id, proposition: 'B 认为客户甲需要观察', confidence: 0.7 },
      { sessionId: 's2' },
    )
    assert.notEqual(aBelief.id, bBelief.id)
    memory.beliefUpdate(aBelief.id, { confidence: 0.9 }, { sessionId: 's1' })
    const bAfter = memory.beliefList({ sessionId: 's2', subjectType: 'entity', subjectId: customer.id })
    assert.equal(bAfter.length, 1)
    assert.equal(bAfter[0].confidence, 0.7, 'A 的更新影响了 B')
    assert.equal(memory.beliefList({ sessionId: 's1', subjectType: 'entity', subjectId: customer.id }).length >= 2, true)
  })

  check('未绑定会话：认知读写全部拒绝', () => {
    assert.equal(memory.cognitiveProfileUpdate('越权', { sessionId: 'sess-U' }), null)
    assert.equal(memory.observationCreate({ content: '越权' }, { sessionId: 'sess-U' }), null)
    assert.deepEqual(memory.observationList({ sessionId: 'sess-U' }), [])
    assert.equal(memory.beliefCreate({ proposition: '越权' }, { sessionId: 'sess-U' }), null)
    assert.deepEqual(memory.beliefList({ sessionId: 'sess-U' }), [])
    assert.equal(memory.cognitiveContext({ sessionId: 'sess-U' }), null)
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
