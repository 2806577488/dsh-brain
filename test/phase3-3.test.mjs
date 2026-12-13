/**
 * Phase 3.3 回归：跨角色授权、生命周期、撤销/过期、Shared Knowledge。
 *
 *   node test/phase3-3.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { acquireDatabase, closeAllDatabases } from '../src/db.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'
import { createSharingStore, issueApprovalTicket } from '../src/sharing.js'

process.env.DSH_BRAIN_APPROVAL_KEY = 'phase3-3-test-approval-key'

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
  const liveDir = path.join(ROOT, 'live')
  const ctx = boot(liveDir)
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B', 'c-C'])
  // Phase 3 审批主体：直接持有同一数据库连接上的 sharing store，
  // 用来模拟「用户/系统批准」——模型侧没有这条路径。
  const sharingLogs = []
  const sharing = createSharingStore({
    db: acquireDatabase({ dbFile: path.join(liveDir, 'brain.db'), dataDir: liveDir }).db,
    log: (event, data) => sharingLogs.push({ event, data }),
  })
  // 用户批准的直接生效授权（架构 §5：owner/模型只能提出请求）。
  const ticketFor = (grantId, approverKind = 'user', approver = 'user:local') =>
    issueApprovalTicket({ grantId, approverKind, approver })
  const grantActive = (input = {}, options = {}) => {
    const grant = memory.accessGrantCreate(input, options)
    if (grant === null) return null
    return memory.accessGrantApprove(grant.id, { ...options, ticket: ticketFor(grant.id) }) ?? grant
  }
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')
  memory.setCharacter('s3', 'c-C')

  const factA1 = memory.upsertFact({
    side: 'user',
    text: 'A 的私人事实一',
    kind: 'other',
    sessionId: 's1',
  }).fact
  const factA2 = memory.upsertFact({
    side: 'user',
    text: 'A 的私人事实二',
    kind: 'other',
    sessionId: 's1',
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

  const factGrant = grantActive(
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
    const bFacts = memory.facts('user', { sessionId: 's2' })
    assert.equal(bFacts.some((item) => item.text.includes('私人事实二')), false)
  })

  check('Episode 摘要授权：只交付该 Episode，保留时间与来源', () => {
    const episodeGrant = grantActive(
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
    const observationGrant = grantActive(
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
    const expiredGrant = grantActive(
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

  check('审批主体：owner 创建默认 pending，自批激活被拒绝', () => {
    const pending = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'memory_fact',
        resourceId: factA2.id,
        scope: 'single_resource',
        permission: 'read',
        // 旧调用方可能传 active：模型/owner 不能自批，必须降级为 pending。
        status: 'active',
      },
      { sessionId: 's1' },
    )
    assert.equal(pending.status, 'pending')
    assert.equal(pending.grantedBy, 'c-A', 'pending 的 granted_by 记录请求者')
    assert.equal(pending.metadata.approvalRequired, true)
    assert.equal(memory.sharedKnowledgeDeliver(pending.id, { sessionId: 's2' }), null)
    // owner 自批：旧 activate 入口（无 approverKind）与显式 user+owner 都被拒绝。
    assert.equal(memory.accessGrantActivate(pending.id, { sessionId: 's1' }), null)
    assert.equal(sharing.approveGrant(pending.id, { ticket: ticketFor(pending.id, 'user', 'c-A') }), null)
    assert.ok(
      sharingLogs.some(
        (entry) => entry.event === 'access-grant-approval-rejected' && entry.data.id === pending.id && entry.data.reason === 'owner-self-approval',
      ),
      'owner 自批要写拒绝审计',
    )
    const stillPending = memory.accessGrantList({ sessionId: 's1' }).find((item) => item.id === pending.id)
    assert.equal(stillPending.status, 'pending')
    // 用户批准后才生效，并记录真实批准主体。
    const approved = sharing.approveGrant(pending.id, { ticket: ticketFor(pending.id) })
    assert.equal(approved.status, 'active')
    assert.equal(approved.grantedBy, 'user:local')
    assert.equal(approved.metadata.approvalRequired, false)
    assert.equal(approved.metadata.approverKind, 'user')
    assert.ok(
      sharingLogs.some(
        (entry) => entry.event === 'access-grant-approved' && entry.data.id === pending.id && entry.data.approver === 'user:local',
      ),
      '批准要写审计日志',
    )
    assert.ok(memory.sharedKnowledgeDeliver(pending.id, { sessionId: 's2' }) !== null)
  })

  check('审批主体：模型/未知主体不能批准，system/admin 可以', () => {
    const request = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'memory_fact',
        resourceId: factA1.id,
        scope: 'single_resource',
        permission: 'read',
        status: 'active',
        approvedBy: 'model:assistant',
        approverKind: 'model',
      },
      { sessionId: 's1' },
    )
    assert.equal(request.status, 'pending', '模型请求不能直接生效')
    assert.equal(
      sharing.approveGrant(request.id, { ticket: ticketFor(request.id, 'model', 'model:assistant') }),
      null,
    )
    assert.ok(
      sharingLogs.some(
        (entry) => entry.event === 'access-grant-approval-rejected' && entry.data.id === request.id && entry.data.reason === 'untrusted-approver-kind',
      ),
      'model 批准要写拒绝审计',
    )
    assert.equal(sharing.approveGrant(request.id, { ticket: null }), null, '缺少票据不能批准')
    assert.equal(
      sharing.approveGrant(request.id, { ticket: ticketFor(request.id, 'guest', 'guest') }),
      null,
      '未知主体类型不能批准',
    )
    assert.equal(memory.sharedKnowledgeDeliver(request.id, { sessionId: 's2' }), null)
    const bySystem = sharing.approveGrant(request.id, { ticket: ticketFor(request.id, 'system', 'system') })
    assert.equal(bySystem.status, 'active')
    assert.equal(bySystem.grantedBy, 'system')
    // 撤销后立即阻断交付，已撤销的授权不能被再次批准。
    const revoked = sharing.revokeGrant(bySystem.id, { actorCharacterId: 'c-A', reason: 'approval-revoked' })
    assert.equal(revoked.status, 'revoked')
    assert.equal(memory.sharedKnowledgeDeliver(request.id, { sessionId: 's2' }), null)
    assert.equal(sharing.approveGrant(request.id, { ticket: ticketFor(request.id) }), null)
    // admin 同样可以批准另一份 pending 请求。
    const adminRequest = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-C',
        resourceType: 'memory_fact',
        resourceId: factA2.id,
        scope: 'single_resource',
        permission: 'read',
        status: 'pending',
      },
      { sessionId: 's1' },
    )
    const byAdmin = sharing.approveGrant(adminRequest.id, {
      ticket: ticketFor(adminRequest.id, 'admin', 'admin:ops'),
    })
    assert.equal(byAdmin.status, 'active')
    assert.equal(byAdmin.grantedBy, 'admin:ops')
  })

  check('审批主体：过期 pending 不能被批准', () => {
    const stale = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'memory_fact',
        resourceId: factA2.id,
        scope: 'single_resource',
        permission: 'read',
        status: 'pending',
        expiresAt: '2020-01-01T00:00:00.000Z',
      },
      { sessionId: 's1' },
    )
    assert.equal(stale.status, 'pending')
    assert.equal(sharing.approveGrant(stale.id, { ticket: ticketFor(stale.id) }), null)
    const listed = memory.accessGrantList({ sessionId: 's1' }).find((item) => item.id === stale.id)
    assert.equal(listed.status, 'expired')
  })

  check('接收者校验：B 不能冒用 C 的授权，C 可以', () => {
    const grantC = grantActive(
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
    const grant = grantActive(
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
    const foreignFact = memory.upsertFact({ side: 'user', text: 'B 的事实', kind: 'other', sessionId: 's2' }).fact
    assert.equal(
      memory.accessGrantCreate(
        { recipientCharacterId: 'c-A', resourceType: 'memory_fact', resourceId: foreignFact.id },
        { sessionId: 's1' },
      ),
      null,
    )
  })

  check('未来记忆不自动共享：旧授权只覆盖旧资源', () => {
    const grant = grantActive(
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
      sessionId: 's1',
    }).fact
    const shared = memory.sharedKnowledgeDeliver(grant.id, { sessionId: 's2' })
    assert.equal(shared.sourceResourceId, factA1.id)
    assert.equal(shared.content.includes('后来新增'), false)
    assert.notEqual(shared.sourceResourceId, later.id)
  })

  check('共享知识可撤销：B 撤销后列表标记 revoked，源授权仍 active', () => {
    const grant = grantActive(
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
