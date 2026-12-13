/**
 * Phase 4.2 回归：结构化知识 / 决策 / Action / Artifact。
 *
 * 覆盖：知识 9 类型与过滤、幂等（同轮同类同内容只记一次、同轮同类不同内容并存）、
 * 角色隔离与 fail-closed、假设不升级事实、决策生命周期与替代链（旧决策不删除）、
 * Action 状态机与 completed_at 语义、Artifact 只引用不复制内容、审计事件、
 * 受控降级与表结构。
 *
 *   node test/phase4-2.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { acquireDatabase, closeAllDatabases } from '../src/db.js'
import {
  ACTION_STATUSES,
  ARTIFACT_TYPES,
  DECISION_STATUSES,
  KNOWLEDGE_TYPES,
  createContinuityStore,
} from '../src/continuity.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase4-2-'))
const startedAt = Date.now()

try {
  const handle = acquireDatabase({ dbFile: path.join(ROOT, 'brain.db'), dataDir: ROOT })
  const db = handle.db

  let clock = Date.UTC(2026, 11, 14, 0, 0, 0)
  const tick = () => new Date((clock += 1000)).toISOString()
  const logs = []
  const store = createContinuityStore({
    db,
    log: (event, data) => logs.push({ event, data }),
    now: tick,
  })

  const recordA = store.createRecord({ characterId: 'c-A', recordId: 'rec-k', title: '知识事项' })
  const recordB = store.createRecord({ characterId: 'c-B', recordId: 'rec-b', title: 'B 的事项' })
  assert.equal(recordA.recordId, 'rec-k')
  assert.equal(recordB.recordId, 'rec-b')

  // 1. 知识 9 类型 -----------------------------------------------------------
  check('知识：9 种类型全部可写入，按类型/状态过滤，正文与来源完整', () => {
    for (const [index, type] of KNOWLEDGE_TYPES.entries()) {
      const item = store.addKnowledge({
        characterId: 'c-A',
        recordId: 'rec-k',
        knowledgeType: type,
        content: `${type} 内容 ${index}`,
        confidence: 0.7,
        source: 'user',
        sourceTurnId: `turn-type-${index}`,
        actor: 'user',
      })
      assert.equal(item.knowledgeType, type)
      assert.equal(item.characterId, 'c-A')
      assert.equal(item.status, 'active')
      assert.equal(item.source, 'user')
      assert.equal(item.confidence, 0.7)
      assert.equal(item.sourceTurnId, `turn-type-${index}`)
    }
    assert.equal(store.listKnowledge('rec-k', { characterId: 'c-A', limit: 100 }).length, 9)
    const facts = store.listKnowledge('rec-k', { characterId: 'c-A', knowledgeType: 'fact' })
    assert.equal(facts.length, 1)
    assert.equal(facts[0].knowledgeType, 'fact')
    assert.equal(store.listKnowledge('rec-k', { characterId: 'c-A', knowledgeType: 'rumor' }).length, 0)
    assert.equal(store.listKnowledge('rec-k', { characterId: 'c-A', status: 'retracted' }).length, 0)
  })

  // 2. 知识幂等 --------------------------------------------------------------
  check('知识幂等：同轮同类型同内容返回既有，同轮同类不同内容并存，不覆盖原记录', () => {
    // 独立事项，避免与上一项的类型矩阵互相干扰。
    const idemRecord = store.createRecord({ characterId: 'c-A', recordId: 'rec-k2', title: '幂等事项' })
    assert.equal(idemRecord.recordId, 'rec-k2')
    const first = store.addKnowledge({
      characterId: 'c-A',
      recordId: 'rec-k2',
      knowledgeType: 'requirement',
      content: '必须支持跨会话连续',
      sourceTurnId: 'turn-k-1',
    })
    const replay = store.addKnowledge({
      characterId: 'c-A',
      recordId: 'rec-k2',
      knowledgeType: 'requirement',
      content: '必须支持跨会话连续',
      confidence: 0.1,
      sourceTurnId: 'turn-k-1',
    })
    assert.equal(replay.knowledgeId, first.knowledgeId, '同轮同内容应幂等')
    assert.equal(replay.confidence, first.confidence, '重放不得覆盖已有知识')

    // 同一轮同类但内容不同：不得被静默丢弃（与 P4-03 同类问题）。
    const second = store.addKnowledge({
      characterId: 'c-A',
      recordId: 'rec-k2',
      knowledgeType: 'requirement',
      content: '必须支持离线',
      sourceTurnId: 'turn-k-1',
    })
    assert.notEqual(second.knowledgeId, first.knowledgeId)
    const requirements = store.listKnowledge('rec-k2', { characterId: 'c-A', knowledgeType: 'requirement' })
    assert.equal(requirements.length, 2)
    assert.deepEqual(
      requirements.map((item) => item.content).sort(),
      ['必须支持离线', '必须支持跨会话连续'],
    )

    // 同内容不同轮次是两条（不同时间点的独立记录）。
    const later = store.addKnowledge({
      characterId: 'c-A',
      recordId: 'rec-k2',
      knowledgeType: 'requirement',
      content: '必须支持离线',
      sourceTurnId: 'turn-k-2',
    })
    assert.notEqual(later.knowledgeId, second.knowledgeId)
  })

  // 3. 知识角色隔离 ----------------------------------------------------------
  check('知识角色隔离：跨角色读不到 / 写不进，缺记录与空正文拒绝', () => {
    assert.deepEqual(store.listKnowledge('rec-k', { characterId: 'c-B' }), [])
    assert.deepEqual(store.listKnowledge('rec-k', { characterId: '' }), [])
    assert.equal(
      store.addKnowledge({ characterId: 'c-B', recordId: 'rec-k', content: 'B 想写 A 的事项' }),
      null,
    )
    assert.equal(
      store.addKnowledge({ characterId: 'c-A', recordId: 'rec-b', content: 'A 想写 B 的事项' }),
      null,
    )
    assert.equal(store.addKnowledge({ characterId: 'c-A', recordId: 'rec-missing', content: 'x' }), null)
    assert.equal(store.addKnowledge({ characterId: 'c-A', recordId: 'rec-k', content: '   ' }), null)
    assert.equal(store.getKnowledge('crk-missing', { characterId: 'c-A' }), null)
    // 跨角色知识不可见，但 B 自己的记录可以写知识。
    const ownKnowledge = store.addKnowledge({ characterId: 'c-B', recordId: 'rec-b', content: 'B 的私有知识' })
    assert.equal(ownKnowledge.characterId, 'c-B')
    assert.equal(store.listKnowledge('rec-b', { characterId: 'c-A' }).length, 0)
  })

  // 4. 假设不升级事实 --------------------------------------------------------
  check('知识：假设不自动升级为事实，disputed/引用 Phase 3 只存 id', () => {
    const assumption = store.addKnowledge({
      characterId: 'c-A',
      recordId: 'rec-k',
      knowledgeType: 'assumption',
      content: '猜测用户下月出差',
      confidence: 0.35,
      source: 'llm',
      refType: 'belief',
      refId: 'belief-42',
      sourceTurnId: 'turn-assume-1',
    })
    assert.equal(assumption.knowledgeType, 'assumption')
    assert.equal(assumption.refType, 'belief')
    assert.equal(assumption.refId, 'belief-42')
    assert.equal(store.getKnowledge(assumption.knowledgeId, { characterId: 'c-A' }).knowledgeType, 'assumption')
    // 假设不会被自动转成事实：读回来仍是 assumption，也没有类型转换入口。
    assert.equal(
      store.listKnowledge('rec-k', { characterId: 'c-A', knowledgeType: 'assumption' }).length,
      2,
      '假设与类型矩阵里那条 assumption 都在，且都不曾被自动升级',
    )
    assert.equal(typeof store.updateKnowledgeType, 'undefined')

    // 冲突知识标 disputed，旧记录保留（不静默覆盖）。
    const disputed = store.addKnowledge({
      characterId: 'c-A',
      recordId: 'rec-k',
      knowledgeType: 'fact',
      content: '用户已确认下月不出差',
      status: 'disputed',
      sourceTurnId: 'turn-assume-2',
    })
    assert.equal(disputed.status, 'disputed')
    assert.equal(store.listKnowledge('rec-k', { characterId: 'c-A', status: 'disputed' }).length, 1)
  })

  // 5. 决策：创建 / 列表 -----------------------------------------------------
  check('决策：创建、幂等（同轮同标题）、按状态过滤、非法状态受控降级', () => {
    const decision = store.createDecision({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '采用 SQLite',
      rationale: '单机部署足够',
      status: 'accepted',
      confidence: 0.85,
      source: 'user',
      sourceTurnId: 'turn-d-1',
      actor: 'user',
    })
    assert.equal(decision.status, 'accepted')
    assert.equal(decision.recordId, 'rec-k')
    assert.equal(decision.confidence, 0.85)
    assert.equal(decision.source, 'user')
    assert.equal(typeof decision.decidedAt, 'string')

    const replay = store.createDecision({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '采用 SQLite',
      status: 'proposed',
      sourceTurnId: 'turn-d-1',
    })
    assert.equal(replay.decisionId, decision.decisionId, '同轮同标题应幂等，不覆盖原决策')
    assert.equal(replay.status, 'accepted')

    assert.equal(store.listDecisions('rec-k', { characterId: 'c-A' }).length, 1)
    assert.equal(store.listDecisions('rec-k', { characterId: 'c-A', status: 'rejected' }).length, 0)

    // 非法初始状态降级为 proposed，并留日志。
    const degraded = store.createDecision({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '非法状态决策',
      status: 'bogus',
      sourceTurnId: 'turn-d-degraded',
    })
    assert.equal(degraded.status, 'proposed')
    assert.equal(
      logs.some((entry) => entry.event === 'continuity-decision-status-unknown'),
      true,
    )
    assert.equal(store.createDecision({ characterId: 'c-A', recordId: 'rec-k', title: '  ' }), null)
    assert.equal(store.createDecision({ characterId: 'c-A', recordId: 'rec-missing', title: 'x' }), null)
  })

  // 6. 决策状态机 ------------------------------------------------------------
  check('决策状态机：合法迁移生效、非法迁移被拒、同状态 no-op、终态不可复活', () => {
    const decision = store.createDecision({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '待定方案',
      sourceTurnId: 'turn-d-2',
    })
    assert.equal(decision.status, 'proposed')
    assert.equal(decision.decidedAt, null)

    let step = store.updateDecisionStatus(decision.decisionId, 'deferred', {
      characterId: 'c-A',
      reason: '等信息',
      actor: 'user',
      sourceTurnId: 'turn-d-3',
    })
    assert.equal(step.ok, true)
    assert.equal(step.changed, true)
    assert.equal(step.decision.status, 'deferred')
    assert.equal(typeof step.decision.decidedAt, 'string')

    // 同状态 no-op：不写事件、不涨 decidedAt。
    const beforeEvents = store.listTimeline('rec-k', { characterId: 'c-A' }).length
    step = store.updateDecisionStatus(decision.decisionId, 'deferred', { characterId: 'c-A' })
    assert.equal(step.ok, true)
    assert.equal(step.changed, false)
    assert.equal(store.listTimeline('rec-k', { characterId: 'c-A' }).length, beforeEvents)

    // 非法迁移：deferred 不能直接 superseded→accepted 之外的状态，proposed 不能回。
    step = store.updateDecisionStatus(decision.decisionId, 'proposed', { characterId: 'c-A' })
    assert.equal(step.ok, false)
    assert.equal(step.reason, 'invalid-transition')
    assert.equal(step.from, 'deferred')
    assert.equal(step.to, 'proposed')

    // 终态 superseded 不可复活。
    step = store.updateDecisionStatus(decision.decisionId, 'superseded', { characterId: 'c-A' })
    assert.equal(step.ok, true)
    step = store.updateDecisionStatus(decision.decisionId, 'accepted', { characterId: 'c-A' })
    assert.equal(step.ok, false)
    assert.equal(step.reason, 'invalid-transition')

    // 非法状态值 / 不存在 / 跨角色。
    assert.equal(store.updateDecisionStatus(decision.decisionId, 'deleted', { characterId: 'c-A' }).reason, 'invalid-status')
    assert.equal(store.updateDecisionStatus('crd-missing', 'accepted', { characterId: 'c-A' }).reason, 'not-found')
    assert.equal(store.updateDecisionStatus(decision.decisionId, 'accepted', { characterId: 'c-B' }).reason, 'not-found')
  })

  // 7. 决策替代链 ------------------------------------------------------------
  check('决策替代：新决策记录 supersedes 链，旧决策保留并标 superseded，跨记录/不存在拒绝', () => {
    const oldDecision = store.createDecision({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '用 SQLite 存全部数据',
      status: 'accepted',
      sourceTurnId: 'turn-sup-1',
    })
    const newDecision = store.createDecision({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '认知表改用独立库',
      status: 'proposed',
      supersedesDecisionId: oldDecision.decisionId,
      sourceTurnId: 'turn-sup-2',
      actor: 'user',
    })
    assert.equal(newDecision.supersedesDecisionId, oldDecision.decisionId)

    // 旧决策不删除，只改状态（保留 rationale / createdAt）。
    const kept = store.getDecision(oldDecision.decisionId, { characterId: 'c-A' })
    assert.equal(kept.status, 'superseded')
    assert.equal(kept.title, '用 SQLite 存全部数据')
    assert.equal(kept.createdAt, oldDecision.createdAt)
    assert.equal(store.listDecisions('rec-k', { characterId: 'c-A' }).length >= 2, true)

    // 审计：旧决策被替代 + 新决策创建都有事件（引用 id，不复制正文）。
    const events = store.listTimeline('rec-k', { characterId: 'c-A' })
    const supersededEvent = events.find(
      (event) => event.eventType === 'decision_superseded' && event.refId === oldDecision.decisionId,
    )
    assert.equal(supersededEvent.refType, 'decision')
    assert.equal(supersededEvent.sourceTurnId, 'turn-sup-2')
    const createdEvent = events.find(
      (event) => event.eventType === 'decision_created' && event.refId === newDecision.decisionId,
    )
    assert.equal(createdEvent.refType, 'decision')

    // 替代目标必须存在且属于同一事项。
    assert.equal(
      store.createDecision({
        characterId: 'c-A',
        recordId: 'rec-k',
        title: '替代不存在决策',
        supersedesDecisionId: 'crd-missing',
      }),
      null,
    )
  })

  // 8. Action 状态机 ---------------------------------------------------------
  check('Action 状态机：pending→in_progress→blocked→completed，completed_at 语义与终态限制', () => {
    const action = store.createAction({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '写验收文档',
      detail: '含 4.2 部分',
      priority: 2,
      owner: '自己',
      dueAt: '2026-12-31T00:00:00.000Z',
      sourceTurnId: 'turn-a-1',
    })
    assert.equal(action.status, 'pending')
    assert.equal(action.priority, 2)
    assert.equal(action.owner, '自己')
    assert.equal(action.completedAt, null)

    let step = store.updateActionStatus(action.actionId, 'in_progress', {
      characterId: 'c-A',
      reason: '开工',
      actor: 'user',
      sourceTurnId: 'turn-a-2',
    })
    assert.equal(step.ok, true)
    assert.equal(step.action.status, 'in_progress')
    assert.equal(step.action.completedAt, null)

    step = store.updateActionStatus(action.actionId, 'blocked', { characterId: 'c-A', reason: '等评审' })
    assert.equal(step.action.status, 'blocked')
    assert.equal(step.action.completedAt, null)

    step = store.updateActionStatus(action.actionId, 'completed', { characterId: 'c-A', reason: '完成' })
    assert.equal(step.action.status, 'completed')
    assert.equal(typeof step.action.completedAt, 'string')

    // completed → blocked 不允许（终态只能 re-open / 回 pending）。
    step = store.updateActionStatus(action.actionId, 'blocked', { characterId: 'c-A' })
    assert.equal(step.ok, false)
    assert.equal(step.reason, 'invalid-transition')

    // re-open：回 in_progress 清空 completed_at。
    step = store.updateActionStatus(action.actionId, 'in_progress', { characterId: 'c-A', reason: '重开' })
    assert.equal(step.ok, true)
    assert.equal(step.action.completedAt, null)

    // 同状态 no-op。
    const noop = store.updateActionStatus(action.actionId, 'in_progress', { characterId: 'c-A' })
    assert.equal(noop.ok, true)
    assert.equal(noop.changed, false)

    // 非法状态 / 不存在 / 跨角色。
    assert.equal(store.updateActionStatus(action.actionId, 'done', { characterId: 'c-A' }).reason, 'invalid-status')
    assert.equal(store.updateActionStatus('cra-missing', 'pending', { characterId: 'c-A' }).reason, 'not-found')
    assert.equal(store.updateActionStatus(action.actionId, 'pending', { characterId: 'c-B' }).reason, 'not-found')

    // 初始就是 completed 的 Action 同样写 completed_at。
    const done = store.createAction({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '已完成的行动',
      status: 'completed',
      sourceTurnId: 'turn-a-3',
    })
    assert.equal(done.status, 'completed')
    assert.equal(typeof done.completedAt, 'string')
  })

  // 9. Action 幂等 / 隔离 / 列表 --------------------------------------------
  check('Action：同轮同标题幂等、按状态过滤、角色隔离', () => {
    const first = store.createAction({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '幂等行动',
      sourceTurnId: 'turn-a-idem',
    })
    const replay = store.createAction({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '幂等行动',
      detail: '重放详情',
      sourceTurnId: 'turn-a-idem',
    })
    assert.equal(replay.actionId, first.actionId)
    assert.equal(replay.detail, '', '重放不覆盖原记录')

    const other = store.createAction({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '同轮另一行动',
      sourceTurnId: 'turn-a-idem',
    })
    assert.notEqual(other.actionId, first.actionId, '同一轮不同标题的行动不得被吞')

    const pending = store.listActions('rec-k', { characterId: 'c-A', status: 'pending' })
    assert.equal(pending.length >= 2, true)
    assert.deepEqual(store.listActions('rec-k', { characterId: 'c-B' }), [])
    assert.deepEqual(store.listActions('rec-k', { characterId: '' }), [])
    assert.equal(store.createAction({ characterId: 'c-B', recordId: 'rec-k', title: '越权行动' }), null)
    assert.equal(store.createAction({ characterId: 'c-A', recordId: 'rec-missing', title: '无记录行动' }), null)
    assert.equal(store.createAction({ characterId: 'c-A', recordId: 'rec-k', title: '   ' }), null)
  })

  // 10. Artifact -------------------------------------------------------------
  check('Artifact：只存引用不复制内容、幂等、类型过滤、跨角色拒绝', () => {
    const artifact = store.addArtifact({
      characterId: 'c-A',
      recordId: 'rec-k',
      artifactType: 'report',
      title: 'Phase 4.2 验收报告',
      refType: 'path',
      refId: 'docs/PHASE4-continuity.md',
      description: '验收结论摘要',
      source: 'user',
      sourceTurnId: 'turn-art-1',
      actor: 'user',
    })
    assert.equal(artifact.artifactType, 'report')
    assert.equal(artifact.refType, 'path')
    assert.equal(artifact.refId, 'docs/PHASE4-continuity.md')
    assert.equal(artifact.description, '验收结论摘要')

    // 幂等：同类型 + 同引用返回既有。
    const replay = store.addArtifact({
      characterId: 'c-A',
      recordId: 'rec-k',
      artifactType: 'report',
      refId: 'docs/PHASE4-continuity.md',
      description: '重放不应覆盖',
    })
    assert.equal(replay.artifactId, artifact.artifactId)
    assert.equal(replay.description, '验收结论摘要')

    const link = store.addArtifact({
      characterId: 'c-A',
      recordId: 'rec-k',
      artifactType: 'link',
      refId: 'https://example.com/spec',
      sourceTurnId: 'turn-art-2',
    })
    assert.notEqual(link.artifactId, artifact.artifactId)
    assert.equal(link.title, 'spec', '无标题时用引用末段兜底')

    assert.equal(store.listArtifacts('rec-k', { characterId: 'c-A' }).length, 2)
    assert.equal(store.listArtifacts('rec-k', { characterId: 'c-A', artifactType: 'report' }).length, 1)
    assert.deepEqual(store.listArtifacts('rec-k', { characterId: 'c-B' }), [])
    assert.equal(store.addArtifact({ characterId: 'c-B', recordId: 'rec-k', refId: 'x' }), null)
    assert.equal(store.addArtifact({ characterId: 'c-A', recordId: 'rec-k', refId: '  ' }), null)

    // 表列不含 content/body：只引用，不复制内容。
    const columns = db
      .prepare('PRAGMA table_info(continuity_artifacts)')
      .all()
      .map((row) => row.name)
    assert.equal(columns.includes('character_id'), true)
    assert.equal(columns.includes('ref_id'), true)
    assert.equal(columns.includes('source_turn_id'), true)
    for (const forbidden of ['content', 'body', 'payload', 'data', 'blob']) {
      assert.equal(columns.includes(forbidden), false, `Artifact 不得复制内容列 ${forbidden}`)
    }
  })

  // 11. 受控降级 -------------------------------------------------------------
  check('受控降级：未知枚举走默认值并留日志，不抛错、不破坏核心写入', () => {
    const knowledge = store.addKnowledge({
      characterId: 'c-A',
      recordId: 'rec-k',
      knowledgeType: 'rumor',
      content: '未分类信息',
      status: 'archived',
      sourceTurnId: 'turn-degrade-1',
    })
    assert.equal(knowledge.knowledgeType, 'note')
    assert.equal(knowledge.status, 'active')
    assert.equal(
      logs.some((entry) => entry.event === 'continuity-knowledge-type-unknown'),
      true,
    )
    assert.equal(
      logs.some((entry) => entry.event === 'continuity-knowledge-status-unknown'),
      true,
    )

    const action = store.createAction({
      characterId: 'c-A',
      recordId: 'rec-k',
      title: '非法状态行动',
      status: 'bogus',
      sourceTurnId: 'turn-degrade-2',
    })
    assert.equal(action.status, 'pending')
    assert.equal(
      logs.some((entry) => entry.event === 'continuity-action-status-unknown'),
      true,
    )

    const artifact = store.addArtifact({
      characterId: 'c-A',
      recordId: 'rec-k',
      artifactType: 'bogus',
      refId: 'ref-bogus',
    })
    assert.equal(artifact.artifactType, 'other')
    assert.equal(
      logs.some((entry) => entry.event === 'continuity-artifact-type-unknown'),
      true,
    )

    // 降级不破坏后续正常写入。
    const after = store.addKnowledge({
      characterId: 'c-A',
      recordId: 'rec-k',
      knowledgeType: 'result',
      content: '降级后仍可写结果',
      sourceTurnId: 'turn-degrade-3',
    })
    assert.equal(after.knowledgeType, 'result')
    assert.equal(store.getRecord('rec-k', { characterId: 'c-A' }).recordId, 'rec-k')
    assert.deepEqual([...KNOWLEDGE_TYPES].sort(), [...new Set(KNOWLEDGE_TYPES)].sort())
    assert.equal(DECISION_STATUSES.includes('superseded'), true)
    assert.equal(ACTION_STATUSES.includes('deferred'), true)
    assert.equal(ARTIFACT_TYPES.includes('other'), true)
  })

  // 12. 审计事件 -------------------------------------------------------------
  check('审计：四类操作都写时间线事件并带 actor/来源轮次，被拒绝的操作不留半成品', () => {
    const events = store.listTimeline('rec-k', { characterId: 'c-A' })
    const eventTypes = new Set(events.map((event) => event.eventType))
    for (const type of [
      'knowledge_added',
      'decision_created',
      'decision_status_changed',
      'decision_superseded',
      'action_created',
      'action_status_changed',
      'artifact_added',
    ]) {
      assert.equal(eventTypes.has(type), true, `缺少审计事件 ${type}`)
    }

    // 审计事件只引用 id，并保留来源轮次；知识事件记下类型。
    const knowledgeEvent = events.find(
      (event) => event.eventType === 'knowledge_added' && event.sourceTurnId === 'turn-type-0',
    )
    assert.equal(knowledgeEvent.refType, 'knowledge')
    assert.equal(knowledgeEvent.actor, 'user')
    assert.equal(knowledgeEvent.summary.startsWith('fact:'), true)

    const decisionEvent = events.find(
      (event) => event.eventType === 'decision_created' && event.sourceTurnId === 'turn-d-1',
    )
    assert.equal(decisionEvent.refType, 'decision')
    assert.equal(decisionEvent.actor, 'user')

    const actionEvent = events.find(
      (event) => event.eventType === 'action_created' && event.sourceTurnId === 'turn-a-2',
    )
    assert.equal(actionEvent, undefined, '状态变更不重复写 action_created')
    const actionStatusEvent = events.find(
      (event) => event.eventType === 'action_status_changed' && event.sourceTurnId === 'turn-a-2',
    )
    assert.equal(actionStatusEvent.refType, 'action')
    assert.equal(actionStatusEvent.actor, 'user')
    assert.equal(actionStatusEvent.summary.includes('pending → in_progress'), true)

    const artifactEvent = events.find(
      (event) => event.eventType === 'artifact_added' && event.sourceTurnId === 'turn-art-1',
    )
    assert.equal(artifactEvent.refType, 'artifact')
    assert.equal(artifactEvent.actor, 'user')

    // 被拒绝的状态迁移不写事件（无半成品）。
    const supersededDecision = store
      .listDecisions('rec-k', { characterId: 'c-A', status: 'superseded' })
      .find((decision) => decision.title === '待定方案')
    assert.notEqual(supersededDecision, undefined)
    const before = store.listTimeline('rec-k', { characterId: 'c-A' }).length
    const rejected = store.updateDecisionStatus(supersededDecision.decisionId, 'accepted', { characterId: 'c-A' })
    assert.equal(rejected.ok, false)
    assert.equal(store.listTimeline('rec-k', { characterId: 'c-A' }).length, before)

    // 知识条数与 knowledge_added 审计事件数一一对应（无重复、无丢失）。
    const knowledgeRows = store.listKnowledge('rec-k', { characterId: 'c-A', limit: 200 })
    const knowledgeEvents = events.filter((event) => event.eventType === 'knowledge_added')
    assert.equal(knowledgeEvents.length, knowledgeRows.length)
    assert.equal(
      new Set(knowledgeEvents.map((event) => event.refId)).size,
      knowledgeRows.length,
      '每条知识都应有独立审计事件',
    )
  })

  // 13. 表结构 ---------------------------------------------------------------
  check('表结构：4 张新表均带 character_id + source_turn_id，幂等唯一索引存在', () => {
    const tables = ['continuity_knowledge', 'continuity_decisions', 'continuity_actions', 'continuity_artifacts']
    for (const table of tables) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
      assert.equal(columns.includes('character_id'), true, `${table} 缺少 character_id`)
      assert.equal(columns.includes('source_turn_id'), true, `${table} 缺少 source_turn_id`)
      assert.equal(columns.includes('record_id'), true, `${table} 缺少 record_id`)
    }

    // 知识 / 决策 / 行动 / 产物都有「同轮幂等」的唯一索引。
    const indexNames = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_continuity_%'")
      .all()
      .map((row) => row.name)
    for (const name of [
      'idx_continuity_knowledge_turn',
      'idx_continuity_decisions_turn',
      'idx_continuity_actions_turn',
      'idx_continuity_artifacts_ref',
    ]) {
      assert.equal(indexNames.includes(name), true, `缺少索引 ${name}`)
    }

    // 决策表保留替代链列（旧决策不删除）。
    const decisionColumns = db
      .prepare('PRAGMA table_info(continuity_decisions)')
      .all()
      .map((row) => row.name)
    assert.equal(decisionColumns.includes('supersedes_decision_id'), true)

    // 所有行都带角色边界：SQLite 实际行里 character_id 非空。
    for (const table of tables) {
      const broken = Number(
        db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE character_id IS NULL OR character_id = ''`).get().c,
      )
      assert.equal(broken, 0, `${table} 存在无角色行`)
    }

    // 重复创建 store 幂等（DDL 全 IF NOT EXISTS / DROP INDEX IF EXISTS）。
    const storeAgain = createContinuityStore({ db, log: () => {}, now: tick })
    assert.equal(storeAgain.listKnowledge('rec-k', { characterId: 'c-A' }).length > 0, true)
    assert.equal(storeAgain.getDecision(storeAgain.listDecisions('rec-k', { characterId: 'c-A' })[0].decisionId, {
      characterId: 'c-A',
    }).recordId, 'rec-k')
  })
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\nphase4-2: ${passed} passed in ${Date.now() - startedAt} ms`)
