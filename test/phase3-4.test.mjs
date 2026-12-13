/**
 * Phase 3.4 回归：知识交流、独立评估、共享知识重新评估、Context Composer。
 *
 *   node test/phase3-4.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'
import { approveGrant as approveWithTicket } from './grant-ticket.mjs'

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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase3-4-'))

try {
  const ctx = boot(path.join(ROOT, 'live'))
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B', 'c-C'])
  function activeGrant(input, options = {}) {
    const grant = memory.accessGrantCreate(input, options)
    if (grant === null) return null
    return approveWithTicket(memory, grant.id, options) ?? grant
  }
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')
  memory.setCharacter('s3', 'c-C')

  const factA = memory.upsertFact({ side: 'user', text: 'A 的经验：风险评估优先', kind: 'other', sessionId: 's1' }).fact
  const grant = activeGrant(
    { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: factA.id, scope: 'single_resource' },
    { sessionId: 's1' },
  )
  const shared = memory.sharedKnowledgeDeliver(grant.id, { sessionId: 's2' })

  check('接收角色可独立评估共享知识（重复评估更新，不重复记录）', () => {
    const first = memory.sharedKnowledgeAssess(shared.id, { assessment: 'accepted', confidence: 0.7 }, { sessionId: 's2' })
    assert.equal(first.assessment, 'accepted')
    assert.equal(first.sharedKnowledgeId, shared.id)
    const second = memory.sharedKnowledgeAssess(
      shared.id,
      { assessment: 'questioned', confidence: 0.4, note: '需要更多证据' },
      { sessionId: 's2' },
    )
    assert.equal(second.assessment, 'questioned')
    assert.equal(memory.sharedKnowledgeAssess(shared.id, { assessment: 'accepted' }, { sessionId: 's2' }).assessment, 'accepted')
    assert.equal(memory.sharedKnowledgeList({ sessionId: 's2' }).length, 1)
  })

  check('基于共享知识形成接收角色自己的 belief，来源标记 shared_knowledge', () => {
    const belief = memory.knowledgeExchangeToBelief(
      shared.id,
      { proposition: 'B 认为风险评估优先值得参考', confidence: 0.65 },
      { sessionId: 's2' },
    )
    assert.ok(belief !== null)
    assert.equal(belief.sourceType, 'shared_knowledge')
    assert.equal(belief.sharedKnowledgeId, shared.id)
    assert.equal(belief.characterId, 'c-B')
    assert.ok(belief.evidenceRefs.includes(shared.id))
  })

  check('共享知识不会被写成接收角色的亲身观察/经历', () => {
    assert.deepEqual(memory.observationList({ sessionId: 's2' }), [])
    assert.equal(memory.episodeList({ sessionId: 's2' }).length, 0)
    const beliefs = memory.beliefList({ sessionId: 's2' })
    assert.equal(beliefs.length, 1)
    assert.equal(beliefs[0].sourceType, 'shared_knowledge')
  })

  check('Context Composer：带来源标签，包含共享知识及其评估', () => {
    memory.cognitiveProfileUpdate('B 的认知档案', { sessionId: 's2' })
    const context = memory.composeCognitiveContext({ sessionId: 's2' })
    assert.equal(context.characterId, 'c-B')
    assert.equal(context.profile.sourceTag, 'SELF_MEMORY')
    assert.ok(context.observations.every((item) => item.sourceTag === 'SELF_OBSERVATION'))
    assert.ok(
      context.beliefs.every((item) => ['SELF_BELIEF', 'SHARED_KNOWLEDGE', 'MODEL_INFERENCE'].includes(item.sourceTag)),
    )
    assert.equal(context.sharedKnowledge.length, 1)
    assert.equal(context.sharedKnowledge[0].sourceTag, 'SHARED_KNOWLEDGE')
    assert.equal(context.sharedKnowledge[0].assessment.assessment, 'accepted')
  })

  check('Context Composer：A 看不到 B 的共享知识', () => {
    const contextA = memory.composeCognitiveContext({ sessionId: 's1' })
    assert.deepEqual(contextA.sharedKnowledge, [])
    assert.equal(contextA.characterId, 'c-A')
  })

  check('撤销授权：B 的相关观点进入 challenged，历史记录原因', () => {
    const revoked = memory.accessGrantRevoke(grant.id, { sessionId: 's1', reason: 'test' })
    assert.equal(revoked.status, 'revoked')
    const beliefs = memory.beliefList({ sessionId: 's2' })
    assert.equal(beliefs[0].status, 'challenged')
    const history = memory.beliefHistory(beliefs[0].id, { sessionId: 's2' })
    assert.ok(history.some((item) => item.reason === 'grant-revoked'))
    assert.deepEqual(
      memory.composeCognitiveContext({ sessionId: 's2' }).sharedKnowledge,
      [],
      '撤销后仍注入了共享知识',
    )
  })

  check('接收角色主动撤销共享知识：相关观点重新评估', () => {
    const grant2 = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: factA.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const shared2 = memory.sharedKnowledgeDeliver(grant2.id, { sessionId: 's2' })
    const belief = memory.knowledgeExchangeToBelief(shared2.id, { proposition: 'B 的第二个观点' }, { sessionId: 's2' })
    assert.equal(belief.status, 'active')
    const revoked = memory.sharedKnowledgeRevoke(shared2.id, { sessionId: 's2', reason: 'no-longer-needed' })
    assert.equal(revoked.status, 'revoked')
    const after = memory.beliefList({ sessionId: 's2' }).find((item) => item.id === belief.id)
    assert.equal(after.status, 'challenged')
  })

  check('共享知识过期后重新评估：观点 challenged', () => {
    const grant3 = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: factA.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const shared3 = memory.sharedKnowledgeDeliver(grant3.id, { sessionId: 's2' })
    const belief = memory.knowledgeExchangeToBelief(shared3.id, { proposition: 'B 的第三个观点' }, { sessionId: 's2' })
    memory
      .handle()
      .prepare('UPDATE shared_knowledge SET expires_at = ? WHERE shared_knowledge_id = ?')
      .run('2020-01-01T00:00:00.000Z', shared3.id)
    const result = memory.sharedKnowledgeReevaluate(shared3.id, { sessionId: 's2', reason: 'expired' })
    assert.equal(result.beliefs.length >= 1, true)
    assert.equal(memory.beliefList({ sessionId: 's2' }).find((item) => item.id === belief.id).status, 'challenged')
  })

  check('接收者校验：C 不能评估或转化 B 的共享知识', () => {
    const grantC = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: factA.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const sharedC = memory.sharedKnowledgeDeliver(grantC.id, { sessionId: 's2' })
    assert.equal(memory.sharedKnowledgeAssess(sharedC.id, { assessment: 'accepted' }, { sessionId: 's3' }), null)
    assert.equal(memory.knowledgeExchangeToBelief(sharedC.id, { proposition: 'C 的观点' }, { sessionId: 's3' }), null)
    assert.equal(memory.sharedKnowledgeReevaluate(sharedC.id, { sessionId: 's3' }), null)
  })

  check('未绑定会话：评估/转化/重新评估/Composer 全部拒绝', () => {
    assert.equal(memory.sharedKnowledgeAssess(shared.id, { assessment: 'accepted' }, { sessionId: 'sess-U' }), null)
    assert.equal(memory.knowledgeExchangeToBelief(shared.id, { proposition: '越权' }, { sessionId: 'sess-U' }), null)
    assert.equal(memory.sharedKnowledgeReevaluate(shared.id, { sessionId: 'sess-U' }), null)
    assert.equal(memory.composeCognitiveContext({ sessionId: 'sess-U' }), null)
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
