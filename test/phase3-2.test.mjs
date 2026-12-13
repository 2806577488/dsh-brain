/**
 * Phase 3.2 回归：人格演化（提议/批准/应用）与关系状态/历史。
 *
 *   node test/phase3-2.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'
import * as personaPlugin from '../src/plugins/persona.js'
import * as moodPlugin from '../src/plugins/mood.js'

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
  personaPlugin.apply(ctx, { dataDir: dir })
  moodPlugin.apply(ctx, { dataDir: dir })
  return ctx
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase3-2-'))

try {
  const ctx = boot(path.join(ROOT, 'live'))
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  const persona = ctx.get('brainPersona')
  const mood = ctx.get('brainMood')
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')

  const traitsA = () => persona.snapshot('c-A').traits.self
  const baselineA = () => memory.personaBaseline({ sessionId: 's1' })

  const baselineBefore = baselineA()
  check('人格基线：按角色读取，默认基线不被普通变化覆盖', () => {
    assert.ok(baselineBefore !== null)
    assert.equal(typeof baselineBefore.traits, 'object')
    assert.equal(baselineBefore.identityDescription, '')
    const before = traitsA()
    const change = memory.personaProposeChange(
      { side: 'self', trait: 'warmth', newValue: 0.9, reason: 'long-term-evidence', confidence: 0.7 },
      { sessionId: 's1' },
    )
    assert.equal(change.status, 'proposed')
    assert.deepEqual(traitsA(), before, '提议阶段不应改变当前人格')
    assert.deepEqual(baselineA().traits, baselineBefore.traits, '提议阶段不应改变基线')
  })

  check('基线元信息：可显式设置，人格变化不会改它', () => {
    const updated = memory.personaBaselineMetaUpdate(
      { identityDescription: 'A 是谨慎的分析者', coreValues: '诚实, 克制' },
      { sessionId: 's1' },
    )
    assert.equal(updated.identityDescription.includes('谨慎'), true)
    assert.equal(updated.coreValues.includes('克制'), true)
  })

  check('人格变化：必须批准后才能应用', () => {
    const pending = memory.personaChanges({ sessionId: 's1', status: 'proposed' })[0]
    assert.ok(pending !== undefined)
    assert.equal(memory.personaApplyChange(pending.id, { sessionId: 's1' }), null, '未批准就应用了')
    const approved = memory.personaApproveChange(pending.id, { sessionId: 's1' })
    assert.equal(approved.status, 'approved')
    const applied = memory.personaApplyChange(pending.id, { sessionId: 's1' })
    assert.equal(applied.change.status, 'applied')
    assert.equal(applied.traits.warmth, 0.9)
    assert.deepEqual(baselineA().traits, baselineBefore.traits, '应用变化不应改写 baseline')
  })

  check('单次负面反馈：提议被拒绝后人格与基线都不变', () => {
    const before = traitsA()
    const negative = memory.personaProposeChange(
      { side: 'self', trait: 'directness', newValue: 0.1, reason: 'single-negative-feedback' },
      { sessionId: 's1' },
    )
    const rejected = memory.personaRejectChange(negative.id, { sessionId: 's1', reason: 'insufficient-evidence' })
    assert.equal(rejected.status, 'rejected')
    assert.deepEqual(traitsA(), before)
    assert.equal(memory.personaApplyChange(negative.id, { sessionId: 's1' }), null)
  })

  check('长期重复：多次提议/批准/应用形成可演化特征并保留历史', () => {
    for (const value of [0.7, 0.8, 0.9]) {
      const change = memory.personaProposeChange(
        { side: 'self', trait: 'warmth', newValue: value, reason: 'repeated-pattern', evidenceRefs: [`turn-${value}`] },
        { sessionId: 's1' },
      )
      memory.personaApproveChange(change.id, { sessionId: 's1' })
      memory.personaApplyChange(change.id, { sessionId: 's1' })
    }
    assert.equal(traitsA().warmth, 0.9)
    const applied = memory.personaChanges({ sessionId: 's1', status: 'applied' })
    assert.equal(applied.filter((item) => item.trait === 'warmth').length >= 4, true)
    assert.ok(applied.every((item) => item.evidenceRefs !== undefined))
  })

  check('A/B 人格变化隔离：B 的操作不改变 A', () => {
    const beforeA = traitsA()
    const changeB = memory.personaProposeChange(
      { side: 'self', trait: 'warmth', newValue: 0.2, reason: 'B 自己的经历' },
      { sessionId: 's2' },
    )
    memory.personaApproveChange(changeB.id, { sessionId: 's2' })
    memory.personaApplyChange(changeB.id, { sessionId: 's2' })
    assert.equal(traitsA().warmth, beforeA.warmth)
    assert.equal(persona.snapshot('c-B').traits.self.warmth, 0.2)
    const aChanges = memory.personaChanges({ sessionId: 's1' })
    assert.ok(!aChanges.some((item) => item.id === changeB.id), 'A 看到了 B 的人格变化')
  })

  check('越权：B 不能应用/批准 A 的人格变化', () => {
    const aChange = memory.personaChanges({ sessionId: 's1' })[0]
    assert.equal(memory.personaApproveChange(aChange.id, { sessionId: 's2' }), null)
    assert.equal(memory.personaApplyChange(aChange.id, { sessionId: 's2' }), null)
  })

  check('关系：按角色创建/合并状态并写历史', () => {
    const created = memory.relationshipUpsert(
      { targetType: 'user', targetId: 'user-1', relationshipType: 'trust', state: { level: 0.5 }, confidence: 0.6 },
      { sessionId: 's1' },
    )
    assert.equal(created.state.level, 0.5)
    const updated = memory.relationshipUpsert(
      {
        targetType: 'user',
        targetId: 'user-1',
        relationshipType: 'trust',
        state: { level: 0.7, note: '长期合作' },
        reason: 'repeated-cooperation',
        evidenceRefs: ['turn-1'],
      },
      { sessionId: 's1' },
    )
    assert.equal(updated.state.level, 0.7)
    assert.equal(updated.state.note, '长期合作')
    const history = memory.relationshipHistory(updated.id, { sessionId: 's1' })
    assert.equal(history.length, 2)
    assert.equal(history[0].newState.level, 0.5)
    assert.equal(history[1].reason, 'repeated-cooperation')
  })

  check('关系隔离：A/B 对同一目标有各自状态', () => {
    const bRelation = memory.relationshipUpsert(
      { targetType: 'user', targetId: 'user-1', relationshipType: 'trust', state: { level: 0.2 } },
      { sessionId: 's2' },
    )
    assert.equal(bRelation.state.level, 0.2)
    const aRelation = memory.relationshipGet({ sessionId: 's1', targetType: 'user', targetId: 'user-1' })
    assert.equal(aRelation.state.level, 0.7)
    assert.notEqual(aRelation.id, bRelation.id)
  })

  check('情绪与人格边界：单次负面情绪不自动改人格', () => {
    const before = traitsA()
    mood.update({ userText: '我很生气，别再这样了', assistantText: '好', characterId: 'c-A' })
    mood.update({ userText: '还是很烦', assistantText: '嗯', characterId: 'c-A' })
    assert.deepEqual(traitsA(), before, '情绪变化被写进了人格')
  })

  check('未绑定会话：人格/关系读写全部拒绝', () => {
    assert.equal(memory.personaProposeChange({ trait: 'warmth', newValue: 0.9 }, { sessionId: 'sess-U' }), null)
    assert.equal(memory.personaChanges({ sessionId: 'sess-U' }).length, 0)
    assert.equal(
      memory.relationshipUpsert(
        { targetType: 'user', targetId: 'user-1', state: { level: 0.9 } },
        { sessionId: 'sess-U' },
      ),
      null,
    )
    assert.deepEqual(memory.relationshipList({ sessionId: 'sess-U' }), [])
    assert.equal(memory.personaBaseline({ sessionId: 'sess-U' }), null)
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
