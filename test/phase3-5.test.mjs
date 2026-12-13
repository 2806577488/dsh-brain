/**
 * Phase 3.3.1 安全回归：H1 Boundary 伪造、H2 撤销后读取共享内容。
 *
 *   node test/phase3-5.test.mjs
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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase3-5-'))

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

  check('H1：显式 characterId 不再成为身份来源', () => {
    assert.equal(memory.cognitiveProfileUpdate('越权档案', { characterId: 'c-A' }), null)
    assert.equal(memory.observationCreate({ content: '越权观察' }, { characterId: 'c-A' }), null)
    assert.equal(memory.beliefCreate({ proposition: '越权观点' }, { characterId: 'c-A' }), null)
    assert.equal(
      activeGrant(
        { recipientCharacterId: 'c-B', resourceType: 'curated' },
        { characterId: 'c-A' },
      ),
      null,
    )
    assert.equal(
      memory.personaProposeChange({ side: 'self', trait: 'warmth', newValue: 0.9 }, { characterId: 'c-A' }),
      null,
    )
  })

  check('H1：手工构造的 boundary 对象被拒绝', () => {
    const forged = {
      mode: 'bound',
      sessionId: 's1',
      characterId: 'c-A',
      spaceId: 'space:c-A',
      policy: 'auto',
      permissions: { privateRead: true, sharedRead: true, grants: [] },
      degraded: false,
    }
    assert.equal(memory.cognitiveProfile({ boundary: forged }), null)
    assert.equal(memory.cognitiveProfileUpdate('伪造边界', { boundary: forged }), null)
    assert.equal(memory.composeCognitiveContext({ boundary: forged }), null)
    assert.equal(
      activeGrant(
        { recipientCharacterId: 'c-B', resourceType: 'curated' },
        { boundary: forged },
      ),
      null,
    )
  })

  check('H1：由 boundaryFor 生成的可信上下文仍可用', () => {
    const boundary = memory.boundaryFor('s1')
    const profile = memory.cognitiveProfileUpdate('A 的档案', { boundary })
    assert.ok(profile !== null)
    assert.equal(profile.characterId, 'c-A')
    assert.equal(memory.cognitiveProfile({ boundary }).summary.includes('A 的档案'), true)
  })

  check('H1：正常 sessionId 路径不受影响', () => {
    const profile = memory.cognitiveProfileUpdate('A 的会话档案', { sessionId: 's1' })
    assert.ok(profile !== null)
    assert.equal(profile.characterId, 'c-A')
    assert.equal(memory.cognitiveProfile({ sessionId: 's2' }), null, 'B 不应拥有 A 的档案')
  })

  const fact = memory.upsertFact({ side: 'user', text: 'A 的私人事实', kind: 'other', sessionId: 's1' }).fact
  const grant = activeGrant(
    { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact.id, scope: 'single_resource' },
    { sessionId: 's1' },
  )
  const shared = memory.sharedKnowledgeDeliver(grant.id, { sessionId: 's2' })

  check('H2：active 时 sharedKnowledgeGet 正常返回', () => {
    assert.ok(shared !== null)
    assert.ok(memory.sharedKnowledgeGet(shared.id, { sessionId: 's2' }).content.includes('A 的私人事实'))
  })

  check('H2：撤销 grant 后 get 返回 null，审计列表仍可见', () => {
    memory.accessGrantRevoke(grant.id, { sessionId: 's1' })
    assert.equal(memory.sharedKnowledgeGet(shared.id, { sessionId: 's2' }), null)
    const revoked = memory.sharedKnowledgeList({ sessionId: 's2', status: 'revoked' })
    assert.equal(revoked.length, 1)
    assert.equal(revoked[0].id, shared.id)
    assert.deepEqual(memory.composeCognitiveContext({ sessionId: 's2' }).sharedKnowledge, [])
  })

  check('H2：接收角色撤销 shared 后 get 返回 null', () => {
    const fact2 = memory.upsertFact({ side: 'user', text: 'A 的第二条事实', kind: 'other', sessionId: 's1' }).fact
    const grant2 = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact2.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const shared2 = memory.sharedKnowledgeDeliver(grant2.id, { sessionId: 's2' })
    assert.ok(memory.sharedKnowledgeGet(shared2.id, { sessionId: 's2' }) !== null)
    memory.sharedKnowledgeRevoke(shared2.id, { sessionId: 's2', reason: 'test' })
    assert.equal(memory.sharedKnowledgeGet(shared2.id, { sessionId: 's2' }), null)
  })

  check('H2：共享知识过期后 get 返回 null', () => {
    const fact3 = memory.upsertFact({ side: 'user', text: 'A 的第三条事实', kind: 'other', sessionId: 's1' }).fact
    const grant3 = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact3.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const shared3 = memory.sharedKnowledgeDeliver(grant3.id, { sessionId: 's2' })
    memory
      .handle()
      .prepare('UPDATE shared_knowledge SET expires_at = ? WHERE shared_knowledge_id = ?')
      .run('2020-01-01T00:00:00.000Z', shared3.id)
    assert.equal(memory.sharedKnowledgeGet(shared3.id, { sessionId: 's2' }), null)
  })

  check('H1/H2 不回归：未绑定会话仍拒绝，跨角色不可见', () => {
    assert.equal(memory.cognitiveProfile({ sessionId: 'sess-U' }), null)
    assert.equal(memory.sharedKnowledgeGet(shared.id, { sessionId: 's3' }), null)
    assert.equal(memory.cognitiveProfileUpdate('未绑定', { sessionId: 'sess-U' }), null)
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
