/**
 * Phase 3.3 回归：跨角色授权、生命周期、撤销/过期、Shared Knowledge。
 *
 *   node test/phase3-3.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
import * as memoryPlugin from '../src/plugins/memory.js'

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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase3-3-'))

try {
  const ctx = boot(path.join(ROOT, 'live'))
  const memory = ctx.get('brainMemory')
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')
  memory.setCharacter('s3', 'c-C')

  const factA1 = memory.upsertFact({
    side: 'user',
    text: 'A 的私人事实一',
    kind: 'other',
    characterId: 'c-A',
  }).fact
  const factA2 = memory.upsertFact({
    side: 'user',
    text: 'A 的私人事实二',
    kind: 'other',
    characterId: 'c-A',
  }).fact
  const episodeA = memory.episodeCreate(
    { type: 'conversation', title: 'A 的经历摘要', summary: '只授权摘要', sourceTurnId: 'ep-share-1' },
    { sessionId: 's1' },
  )
  const observationA = memory.observationCreate(
    { content: 'A 观察到用户压力大', type: 'fact', sourceTurnId: 'obs-share-1' },
    { sessionId: 's1' },
  )

  check('无授权：B 不能交付/读取 A 的私人事实', () => {
    assert.equal(memory.sharedKnowledgeDeliver('grant-missing', { sessionId: 's2' }), null)
    assert.deepEqual(memory.sharedKnowledgeList({ sessionId: 's2' }), [])
    const grants = memory.accessGrantList({ sessionId: 's2' })
    assert.deepEqual(grants, [])
  })

  const factGrant = memory.accessGrantCreate(
    {
      recipientCharacterId: 'c-B',
      resourceType: 'memory_fact',
      resourceId: factA1.id,
      scope: 'single_resource',
      permission: 'read',
    },
    { sessionId: 's1' },
  )
  check('单条事实授权：B 只能收到指定事实，内容带来源', () => {
    assert.ok(factGrant !== null)
    assert.equal(factGrant.ownerCharacterId, 'c-A')
    assert.equal(factGrant.recipientCharacterId, 'c-B')
    assert.equal(factGrant.status, 'active')
    const shared = memory.sharedKnowledgeDeliver(factGrant.id, { sessionId: 's2' })
    assert.ok(shared !== null)
    assert.ok(shared.content.includes('A 的私人事实一'))
    assert.equal(shared.sourceCharacterId, 'c-A')
    assert.equal(shared.grantId, factGrant.id)
    assert.equal(shared.recipientCharacterId, 'c-B')
    assert.equal(memory.sharedKnowledgeList({ sessionId: 's2' }).length, 1)
    assert.deepEqual(memory.sharedKnowledgeList({ sessionId: 's1' }), [], 'A 不应看到接收端共享知识')
  })

  check('授权不能扩大：B 仍不能读 A 的未授权事实', () => {
    assert.equal(memory.sharedKnowledgeDeliver(factGrant.id, { sessionId: 's2' }).sourceResourceId, factA1.id)
    assert.equal(memory.sharedKnowledgeGet('shared-missing', { sessionId: 's2' }), null)
    const bFacts = memory.facts('user', { characterId: 'c-B' })
    assert.equal(bFacts.some((item) => item.text.includes('私人事实二')), false)
  })

  check('Episode 摘要授权：只交付该 Episode，保留时间与来源', () => {
    const episodeGrant = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'episode',
        resourceId: episodeA.id,
        scope: 'episode_summary',
        permission: 'read',
      },
      { sessionId: 's1' },
    )
    assert.ok(episodeGrant !== null)
    const shared = memory.sharedKnowledgeDeliver(episodeGrant.id, { sessionId: 's2' })
    assert.ok(shared !== null)
    assert.ok(shared.content.includes('A 的经历摘要'))
    assert.equal(shared.sourceResourceType, 'episode')
    assert.equal(shared.provenance.scope, 'episode_summary')
  })

  check('观察授权：selected_observations 只能取指定观察', () => {
    const observationGrant = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'observation',
        resourceId: observationA.id,
        scope: 'selected_observations',
        permission: 'read',
      },
      { sessionId: 's1' },
    )
    const shared = memory.sharedKnowledgeDeliver(observationGrant.id, { sessionId: 's2' })
    assert.ok(shared !== null)
    assert.ok(shared.content.includes('A 观察到用户压力大'))
    assert.equal(shared.sourceResourceType, 'observation')
  })

  check('撤销授权：后续交付立即拒绝，已交付标记 revoked', () => {
    const revoked = memory.accessGrantRevoke(factGrant.id, { sessionId: 's1', reason: 'test' })
    assert.equal(revoked.status, 'revoked')
    assert.equal(memory.sharedKnowledgeDeliver(factGrant.id, { sessionId: 's2' }), null)
    const shared = memory.sharedKnowledgeList({ sessionId: 's2', status: 'revoked' })
    assert.equal(shared.length, 1)
    assert.equal(shared[0].grantId, factGrant.id)
  })

  check('过期授权：立即拒绝并标记 expired', () => {
    const expiredGrant = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'memory_fact',
        resourceId: factA2.id,
        scope: 'single_resource',
        permission: 'read',
        expiresAt: '2020-01-01T00:00:00.000Z',
      },
      { sessionId: 's1' },
    )
    assert.equal(memory.sharedKnowledgeDeliver(expiredGrant.id, { sessionId: 's2' }), null)
    const listed = memory.accessGrantList({ sessionId: 's1' }).find((item) => item.id === expiredGrant.id)
    assert.equal(listed.status, 'expired')
  })

  check('Pending → Active：未生效授权不能交付', () => {
    const pending = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'memory_fact',
        resourceId: factA2.id,
        scope: 'single_resource',
        permission: 'read',
        status: 'pending',
      },
      { sessionId: 's1' },
    )
    assert.equal(pending.status, 'pending')
    assert.equal(memory.sharedKnowledgeDeliver(pending.id, { sessionId: 's2' }), null)
    const activated = memory.accessGrantActivate(pending.id, { sessionId: 's1' })
    assert.equal(activated.status, 'active')
    assert.ok(memory.sharedKnowledgeDeliver(pending.id, { sessionId: 's2' }) !== null)
  })

  check('接收者校验：B 不能冒用 C 的授权，C 可以', () => {
    const grantC = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-C',
        resourceType: 'memory_fact',
        resourceId: factA1.id,
        scope: 'single_resource',
        permission: 'read',
      },
      { sessionId: 's1' },
    )
    assert.equal(memory.sharedKnowledgeDeliver(grantC.id, { sessionId: 's2' }), null)
    assert.ok(memory.sharedKnowledgeDeliver(grantC.id, { sessionId: 's3' }) !== null)
  })

  check('越权：B 不能撤销 A 的授权，也不能为 A 创建授权', () => {
    const grant = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'memory_fact',
        resourceId: factA1.id,
        scope: 'single_resource',
        permission: 'read',
      },
      { sessionId: 's1' },
    )
    assert.equal(memory.accessGrantRevoke(grant.id, { sessionId: 's2' }), null)
    const foreignFact = memory.upsertFact({ side: 'user', text: 'B 的事实', kind: 'other', characterId: 'c-B' }).fact
    assert.equal(
      memory.accessGrantCreate(
        { recipientCharacterId: 'c-A', resourceType: 'memory_fact', resourceId: foreignFact.id },
        { sessionId: 's1' },
      ),
      null,
    )
  })

  check('未来记忆不自动共享：旧授权只覆盖旧资源', () => {
    const grant = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'memory_fact',
        resourceId: factA1.id,
        scope: 'single_resource',
        permission: 'read',
      },
      { sessionId: 's1' },
    )
    const later = memory.upsertFact({
      side: 'user',
      text: 'A 后来新增的事实',
      kind: 'other',
      characterId: 'c-A',
    }).fact
    const shared = memory.sharedKnowledgeDeliver(grant.id, { sessionId: 's2' })
    assert.equal(shared.sourceResourceId, factA1.id)
    assert.equal(shared.content.includes('后来新增'), false)
    assert.notEqual(shared.sourceResourceId, later.id)
  })

  check('共享知识可撤销：B 撤销后列表标记 revoked，源授权仍 active', () => {
    const grant = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'memory_fact',
        resourceId: factA2.id,
        scope: 'single_resource',
        permission: 'read',
      },
      { sessionId: 's1' },
    )
    const shared = memory.sharedKnowledgeDeliver(grant.id, { sessionId: 's2' })
    const revoked = memory.sharedKnowledgeRevoke(shared.id, { sessionId: 's2', reason: 'no-longer-needed' })
    assert.equal(revoked.status, 'revoked')
    assert.equal(memory.accessGrantList({ sessionId: 's1' }).find((item) => item.id === grant.id).status, 'active')
  })

  check('未绑定会话：授权与共享知识全部拒绝', () => {
    assert.equal(
      memory.accessGrantCreate(
        { recipientCharacterId: 'c-A', resourceType: 'memory_fact', resourceId: factA1.id },
        { sessionId: 'sess-U' },
      ),
      null,
    )
    assert.deepEqual(memory.accessGrantList({ sessionId: 'sess-U' }), [])
    assert.deepEqual(memory.sharedKnowledgeList({ sessionId: 'sess-U' }), [])
    assert.equal(memory.sharedKnowledgeDeliver('grant-any', { sessionId: 'sess-U' }), null)
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
