/**
 * Phase 3.3.2 回归：审查 M1–M7 / L1/L3/L4/L6/L7 修复。
 *
 *   node test/phase3-6.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'
import { approveGrant as approveWithTicket, ticketFor } from './grant-ticket.mjs'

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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase3-6-'))

try {
  const ctx = boot(path.join(ROOT, 'live'))
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  function activeGrant(input, options = {}) {
    const grant = memory.accessGrantCreate(input, options)
    if (grant === null) return null
    return approveWithTicket(memory, grant.id, options) ?? grant
  }
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')
  const fact = memory.upsertFact({ side: 'user', text: 'A 的事实', kind: 'other', sessionId: 's1' }).fact
  const grant = activeGrant(
    { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact.id, scope: 'single_resource' },
    { sessionId: 's1' },
  )
  const shared = memory.sharedKnowledgeDeliver(grant.id, { sessionId: 's2' })
  const belief = memory.knowledgeExchangeToBelief(
    shared.id,
    { proposition: 'B 基于共享形成的观点', evidenceRefs: ['obs-1', 'obs-2'] },
    { sessionId: 's2' },
  )

  check('M1：重复撤销 grant 只 challenge 一次，不重复降置信度', () => {
    const first = memory.accessGrantRevoke(grant.id, { sessionId: 's1' })
    assert.equal(first.status, 'revoked')
    const afterFirst = memory.beliefList({ sessionId: 's2' }).find((item) => item.id === belief.id)
    assert.equal(afterFirst.status, 'challenged')
    assert.ok(afterFirst.confidence < belief.confidence)
    const historyFirst = memory.beliefHistory(belief.id, { sessionId: 's2' }).length
    memory.accessGrantRevoke(grant.id, { sessionId: 's1' })
    const afterSecond = memory.beliefList({ sessionId: 's2' }).find((item) => item.id === belief.id)
    assert.equal(afterSecond.confidence, afterFirst.confidence, '重复撤销又降低了置信度')
    assert.equal(memory.beliefHistory(belief.id, { sessionId: 's2' }).length, historyFirst)
  })

  check('M4：重新评估合并证据，不覆盖原有 refs', () => {
    const fact5 = memory.upsertFact({ side: 'user', text: 'A 的第五条事实', kind: 'other', sessionId: 's1' }).fact
    const grant5 = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact5.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const shared5 = memory.sharedKnowledgeDeliver(grant5.id, { sessionId: 's2' })
    const target = memory.beliefCreate(
      {
        proposition: 'M4 观点',
        sourceType: 'shared_knowledge',
        sharedKnowledgeId: shared5.id,
        evidenceRefs: ['obs-1', 'obs-2'],
      },
      { sessionId: 's2' },
    )
    memory.accessGrantRevoke(grant5.id, { sessionId: 's1' })
    const refs = memory.beliefList({ sessionId: 's2' }).find((item) => item.id === target.id).evidenceRefs
    assert.ok(refs.includes('obs-1') && refs.includes('obs-2'))
    assert.ok(refs.includes(shared5.id))
  })

  check('M5：伪造共享来源被拒绝（他人 shared / 不存在的 id）', () => {
    assert.equal(
      memory.beliefCreate(
        { proposition: '伪造来源', sourceType: 'shared_knowledge', sharedKnowledgeId: shared.id },
        { sessionId: 's1' },
      ),
      null,
    )
    assert.equal(
      memory.beliefCreate(
        { proposition: '伪造来源 2', sourceType: 'shared_knowledge', sharedKnowledgeId: 'shared-does-not-exist' },
        { sessionId: 's2' },
      ),
      null,
    )
  })

  check('M5：observation 不再允许 shared_knowledge 来源', () => {
    const observation = memory.observationCreate(
      { content: '共享内容伪装观察', sourceType: 'shared_knowledge' },
      { sessionId: 's2' },
    )
    assert.equal(observation, null)
  })

  check('M3：belief 主状态与变化历史同事务（历史写入失败则整体回滚）', () => {
    const db = memory.handle().db
    db.exec(
      "CREATE TRIGGER fail_belief_change BEFORE INSERT ON belief_changes BEGIN SELECT RAISE(ABORT, 'forced'); END",
    )
    try {
      assert.throws(() =>
        memory.beliefCreate({ proposition: '事务回滚观点', subjectType: 'user' }, { sessionId: 's2' }),
      )
    } finally {
      db.exec('DROP TRIGGER fail_belief_change')
    }
    assert.equal(
      memory.beliefList({ sessionId: 's2' }).some((item) => item.proposition === '事务回滚观点'),
      false,
      '历史写入失败后主记录仍落库',
    )
  })

  check('M3：关系主状态与历史同事务', () => {
    const relation = memory.relationshipUpsert(
      { targetType: 'user', targetId: 'u-1', state: { level: 0.4 } },
      { sessionId: 's1' },
    )
    const db = memory.handle().db
    db.exec(
      "CREATE TRIGGER fail_rel_history BEFORE INSERT ON relationship_history BEGIN SELECT RAISE(ABORT, 'forced'); END",
    )
    try {
      assert.throws(() =>
        memory.relationshipUpsert(
          { targetType: 'user', targetId: 'u-1', state: { level: 0.9 } },
          { sessionId: 's1' },
        ),
      )
    } finally {
      db.exec('DROP TRIGGER fail_rel_history')
    }
    assert.equal(memory.relationshipGet({ sessionId: 's1', targetType: 'user', targetId: 'u-1' }).state.level, 0.4)
    assert.equal(relation.state.level, 0.4)
  })

  check('M2：懒过期 shared 可按 expired 查到，Composer 不注入', () => {
    const fact2 = memory.upsertFact({ side: 'user', text: 'A 的第二条事实', kind: 'other', sessionId: 's1' }).fact
    const grant2 = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact2.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const shared2 = memory.sharedKnowledgeDeliver(grant2.id, { sessionId: 's2' })
    memory
      .handle()
      .prepare('UPDATE shared_knowledge SET expires_at = ? WHERE shared_knowledge_id = ?')
      .run('2020-01-01T00:00:00.000Z', shared2.id)
    assert.equal(memory.sharedKnowledgeList({ sessionId: 's2', status: 'expired' }).length >= 1, true)
    assert.deepEqual(
      memory.composeCognitiveContext({ sessionId: 's2' }).sharedKnowledge.filter((item) => item.id === shared2.id),
      [],
    )
  })

  check('M6：非法 expiresAt 拒绝创建；过期 pending 不能激活', () => {
    assert.equal(
      activeGrant(
        {
          recipientCharacterId: 'c-B',
          resourceType: 'memory_fact',
          resourceId: fact.id,
          expiresAt: 'not-a-date',
        },
        { sessionId: 's1' },
      ),
      null,
    )
    const pending = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'memory_fact',
        resourceId: fact.id,
        status: 'pending',
        expiresAt: '2020-01-01T00:00:00.000Z',
      },
      { sessionId: 's1' },
    )
    assert.ok(pending !== null)
    assert.equal(
      memory.accessGrantApprove(pending.id, {
        sessionId: 's1',
        ticket: ticketFor(pending.id),
      }),
      null,
    )
    assert.equal(memory.accessGrantList({ sessionId: 's1' }).find((item) => item.id === pending.id).status, 'expired')
  })

  check('L4：非法初始 status 拒绝', () => {
    assert.equal(
      activeGrant(
        { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact.id, status: 'revoked' },
        { sessionId: 's1' },
      ),
      null,
    )
  })

  check('L1：评估部分更新保留旧 confidence/note', () => {
    const fact3 = memory.upsertFact({ side: 'user', text: 'A 的第三条事实', kind: 'other', sessionId: 's1' }).fact
    const grant3 = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact3.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const shared3 = memory.sharedKnowledgeDeliver(grant3.id, { sessionId: 's2' })
    memory.sharedKnowledgeAssess(shared3.id, { assessment: 'accepted', confidence: 0.7, note: '保留我' }, { sessionId: 's2' })
    const updated = memory.sharedKnowledgeAssess(shared3.id, { assessment: 'questioned' }, { sessionId: 's2' })
    assert.equal(updated.confidence, 0.7)
    assert.equal(updated.note, '保留我')
  })

  check('L3：已撤销 shared 再次交付返回 null', () => {
    const fact4 = memory.upsertFact({ side: 'user', text: 'A 的第四条事实', kind: 'other', sessionId: 's1' }).fact
    const grant4 = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact4.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const shared4 = memory.sharedKnowledgeDeliver(grant4.id, { sessionId: 's2' })
    memory.sharedKnowledgeRevoke(shared4.id, { sessionId: 's2' })
    assert.equal(memory.sharedKnowledgeDeliver(grant4.id, { sessionId: 's2' }), null)
  })

  check('L6：观察引用不存在的实体/Episode 被拒绝', () => {
    assert.equal(
      memory.observationCreate({ content: '挂空实体', entityId: 'ent-missing' }, { sessionId: 's1' }),
      null,
    )
    assert.equal(
      memory.observationCreate({ content: '挂空 Episode', episodeId: 'ep-missing' }, { sessionId: 's1' }),
      null,
    )
  })

  check('L7：superseded 状态不能由 update 直接进入或复活', () => {
    const target = memory.beliefCreate({ proposition: '将被替代的观点', subjectType: 'user' }, { sessionId: 's1' })
    assert.equal(memory.beliefUpdate(target.id, { status: 'superseded' }, { sessionId: 's1' }), null)
    const next = memory.beliefCreate({ proposition: '替代观点', subjectType: 'user' }, { sessionId: 's1' })
    memory.beliefSupersede(target.id, next.id, { sessionId: 's1' })
    assert.equal(memory.beliefUpdate(target.id, { status: 'active' }, { sessionId: 's1' }), null)
  })

  check('M7：reset 清理共享评估表', () => {
    const before = memory
      .handle()
      .prepare('SELECT COUNT(*) AS c FROM shared_knowledge_assessments')
      .get().c
    assert.ok(Number(before) >= 1)
    memory.reset()
    const after = memory
      .handle()
      .prepare('SELECT COUNT(*) AS c FROM shared_knowledge_assessments')
      .get().c
    assert.equal(Number(after), 0)
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
