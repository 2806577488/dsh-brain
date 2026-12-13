/**
 * 复核跟进回归：Phase 2/3 审查残余项（v3.3.4）。
 *
 *   node test/review-followup.test.mjs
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
  // v3.5.1（Phase 2 解耦）：本套件含 2 项医疗用例（merged 患者建病例 / 读取侧病例），
  // 显式开启 medical 域；默认关域时这些 API 按契约返回 null，不代表通用核心回归。
  memoryPlugin.apply(ctx, { dataDir: dir, domains: { medical: true } })
  return ctx
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-followup-'))

try {
  const ctx = boot(path.join(ROOT, 'live'))
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  function activeGrant(input, options = {}) {
    const grant = memory.accessGrantCreate(input, options)
    if (grant === null) return null
    const approved = approveWithTicket(memory, grant.id, options)
    if (approved !== null) return approved
    return memory.accessGrantList(options).find((item) => item.id === grant.id) ?? grant
  }
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')
  const store = memory.entities()

  check('entityApplyExtraction：未绑定/显式 characterId 拒绝，正常 session 可用', () => {
    const entity = store.upsert({ kind: 'patient', name: '患者甲', characterId: 'c-A' })
    store.addFact(entity.id, { text: '旧事实', characterId: 'c-A' })
    assert.equal(memory.entityApplyExtraction('患者甲', [{ kind: '备注', text: '未绑定' }], { characterId: 'c-A' }), 0)
    assert.equal(memory.entityApplyExtraction('患者甲', [{ kind: '备注', text: '未绑定' }], { sessionId: 'sess-U' }), 0)
    const applied = memory.entityApplyExtraction(
      '患者甲',
      [{ kind: '备注', text: '正常会话写入' }],
      { sessionId: 's1' },
    )
    assert.equal(applied, 1)
  })

  check('entityIngest：混合会话按 session 拆批，不跨角色写错', () => {
    memory.entityIngest(
      [
        { id: 't-a', sessionId: 's1', at: '2026-01-01T00:00:00.000Z', user: '患者张三主诉头痛', assistant: '好' },
        { id: 't-b', sessionId: 's2', at: '2026-01-02T00:00:00.000Z', user: '患者王五主诉腰痛', assistant: '好' },
      ],
      {},
    )
    const aNames = memory.entityList(50, { sessionId: 's1' }).map((item) => item.name)
    const bNames = memory.entityList(50, { sessionId: 's2' }).map((item) => item.name)
    assert.ok(aNames.includes('张三') && !aNames.includes('王五'), JSON.stringify(aNames))
    assert.ok(bNames.includes('王五') && !bNames.includes('张三'), JSON.stringify(bNames))
  })

  check('observation：shared_knowledge 来源被拒绝而不是改写', () => {
    assert.equal(
      memory.observationCreate({ content: '共享伪装', sourceType: 'shared_knowledge' }, { sessionId: 's2' }),
      null,
    )
    assert.equal(
      memory.observationCreate({ content: '未知来源', sourceType: 'unknown' }, { sessionId: 's2' }),
      null,
    )
  })

  check('setPrivateSummary：归档实体拒绝写入', () => {
    const archived = store.upsert({ kind: 'patient', name: '归档患者', characterId: 'c-A' })
    memory.handle().prepare("UPDATE entities SET status = 'archived' WHERE id = ?").run(archived.id)
    assert.equal(store.setPrivateSummary(archived.id, '不应写入', { characterId: 'c-A' }), null)
  })

  check('M2：该/其可接回焦点，其他/其中不触发', () => {
    store.upsert({ kind: 'patient', name: '患者乙', characterId: 'c-A' })
    memory.entityResolveForTurn({ sessionId: 's1', text: '患者乙今天复诊' })
    const pronoun = memory.resolveTurnEntities('该患者今天怎么样', { sessionId: 's1' })
    assert.equal(pronoun.status, 'resolved', JSON.stringify(pronoun))
    assert.equal(memory.resolveTurnEntities('其他患者也有类似症状', { sessionId: 's1' }).status !== 'resolved', true)
  })

  check('M6：merged 患者建病例落到 active 目标', () => {
    const target = store.upsert({ kind: 'patient', name: '目标甲', characterId: 'c-A' })
    const merged = store.upsert({ kind: 'patient', name: '合并甲', characterId: 'c-A' })
    memory
      .handle()
      .prepare("UPDATE entities SET status = 'merged', merged_into = ? WHERE id = ?")
      .run(target.id, merged.id)
    const created = memory.caseCreate({ patientEntityId: merged.id, title: '合并病例' }, { sessionId: 's1' })
    assert.ok(created !== null)
    assert.equal(created.patientEntityId, target.id)
    assert.equal(memory.caseForPatient(target.id, { sessionId: 's1' }).length, 1)
  })

  check('M2：expired 列表不再被小 limit 截断；过去 expiresAt 创建即 expired', () => {
    const fact = memory.upsertFact({ side: 'user', text: '过期事实', kind: 'other', sessionId: 's1' }).fact
    const expired = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact.id, expiresAt: '2020-01-01T00:00:00.000Z' },
      { sessionId: 's1' },
    )
    assert.equal(expired.status, 'expired')
    const sharedExpired = memory.sharedKnowledgeDeliver(expired.id, { sessionId: 's2' })
    assert.equal(sharedExpired, null)
    assert.equal(
      memory.sharedKnowledgeList({ sessionId: 's2', status: 'expired', limit: 1 }).length,
      0,
      '创建即过期不产生 shared',
    )
  })

  check('M3：reevaluate 历史写入失败回滚；重试可补历史', () => {
    const fact = memory.upsertFact({ side: 'user', text: '事务事实', kind: 'other', sessionId: 's1' }).fact
    const grant = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const shared = memory.sharedKnowledgeDeliver(grant.id, { sessionId: 's2' })
    const belief = memory.knowledgeExchangeToBelief(shared.id, { proposition: '事务观点' }, { sessionId: 's2' })
    const db = memory.handle().db
    db.exec(
      "CREATE TRIGGER fail_reeval BEFORE INSERT ON belief_changes BEGIN SELECT RAISE(ABORT, 'forced'); END",
    )
    memory.accessGrantRevoke(grant.id, { sessionId: 's1' })
    const afterFail = memory.beliefList({ sessionId: 's2' }).find((item) => item.id === belief.id)
    assert.equal(afterFail.status, 'active', '失败后主状态被部分修改')
    assert.equal(memory.beliefHistory(belief.id, { sessionId: 's2' }).length, 1)
    db.exec('DROP TRIGGER fail_reeval')
    memory.accessGrantRevoke(grant.id, { sessionId: 's1' })
    const afterRetry = memory.beliefList({ sessionId: 's2' }).find((item) => item.id === belief.id)
    assert.equal(afterRetry.status, 'challenged')
    assert.equal(memory.beliefHistory(belief.id, { sessionId: 's2' }).length, 2)
  })

  check('M5：belief 来源不一致（self_inference + sharedId）被拒绝', () => {
    const fact = memory.upsertFact({ side: 'user', text: '来源一致性', kind: 'other', sessionId: 's1' }).fact
    const grant = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const shared = memory.sharedKnowledgeDeliver(grant.id, { sessionId: 's2' })
    assert.equal(
      memory.beliefCreate(
        { proposition: '不一致来源', sourceType: 'self_inference', sharedKnowledgeId: shared.id },
        { sessionId: 's2' },
      ),
      null,
    )
  })

  check('M5：评估/交换路径也校验 grant 撤销', () => {
    const fact = memory.upsertFact({ side: 'user', text: '撤销后评估', kind: 'other', sessionId: 's1' }).fact
    const grant = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const shared = memory.sharedKnowledgeDeliver(grant.id, { sessionId: 's2' })
    memory.accessGrantRevoke(grant.id, { sessionId: 's1' })
    assert.equal(memory.sharedKnowledgeAssess(shared.id, { assessment: 'accepted' }, { sessionId: 's2' }), null)
    assert.equal(memory.knowledgeExchangeToBelief(shared.id, { proposition: '撤销后观点' }, { sessionId: 's2' }), null)
  })

  check('C1：matchAliases 英文词边界，Tom 不命中 Tomcat', () => {
    const entity = store.upsert({ kind: 'person', name: '汤姆', characterId: 'c-A' })
    store.addAlias(entity.id, { text: 'Tom', confidence: 0.9, characterId: 'c-A' })
    const hits = store.matchAliases('Tomcat 今天怎么样', { characterId: 'c-A' })
    assert.equal(hits.length, 0)
    assert.equal(store.matchAliases('Tom 今天怎么样', { characterId: 'c-A' }).length, 1)
  })

  check('N1：「其实/其次/该怎么做」不再触发焦点，「该患者」仍可', () => {
    memory.entityResolveForTurn({ sessionId: 's1', text: '患者乙今天复诊' })
    assert.notEqual(memory.resolveTurnEntities('其实我觉得还好', { sessionId: 's1' }).status, 'resolved')
    assert.notEqual(memory.resolveTurnEntities('其次再看情况', { sessionId: 's1' }).status, 'resolved')
    assert.notEqual(memory.resolveTurnEntities('该怎么做', { sessionId: 's1' }).status, 'resolved')
    assert.equal(memory.resolveTurnEntities('该患者今天怎么样', { sessionId: 's1' }).status, 'resolved')
  })

  check('N3：版本号别名 1.0 不命中文本 10', () => {
    const version = store.upsert({ kind: 'project', name: '版本对象', characterId: 'c-A' })
    store.addAlias(version.id, { text: '1.0', confidence: 0.9, characterId: 'c-A' })
    assert.equal(store.matchAliases('10 版本发布', { characterId: 'c-A' }).length, 0)
  })

  check('N4：merged 患者读取侧也解析到 active 目标', () => {
    const target = store.upsert({ kind: 'patient', name: '目标乙', characterId: 'c-A' })
    const merged = store.upsert({ kind: 'patient', name: '合并乙', characterId: 'c-A' })
    memory
      .handle()
      .prepare("UPDATE entities SET status = 'merged', merged_into = ? WHERE id = ?")
      .run(target.id, merged.id)
    memory.caseCreate({ patientEntityId: merged.id, title: '读取侧病例' }, { sessionId: 's1' })
    assert.equal(memory.caseForPatient(merged.id, { sessionId: 's1' }).length, 1)
  })

  check('U13：beliefUpdate 只改 evidenceRefs 也会落库（合并）', () => {
    const belief = memory.beliefCreate(
      { proposition: '证据更新观点', evidenceRefs: ['old-1'] },
      { sessionId: 's2' },
    )
    const updated = memory.beliefUpdate(belief.id, { evidenceRefs: ['new-1'] }, { sessionId: 's2' })
    assert.ok(updated.evidenceRefs.includes('old-1'))
    assert.ok(updated.evidenceRefs.includes('new-1'))
  })

  check('U14：评估 confidence=null 保留旧值', () => {
    const f = memory.upsertFact({ side: 'user', text: '评估置信度', kind: 'other', sessionId: 's1' }).fact
    const g = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: f.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const s = memory.sharedKnowledgeDeliver(g.id, { sessionId: 's2' })
    memory.sharedKnowledgeAssess(s.id, { assessment: 'accepted', confidence: 0.7, note: '保留' }, { sessionId: 's2' })
    const updated = memory.sharedKnowledgeAssess(
      s.id,
      { assessment: 'questioned', confidence: null },
      { sessionId: 's2' },
    )
    assert.equal(updated.confidence, 0.7)
    assert.equal(updated.note, '保留')
  })

  check('U12：撤销后的审计记录不再返回 content', () => {
    const f = memory.upsertFact({ side: 'user', text: '审计内容', kind: 'other', sessionId: 's1' }).fact
    const g = activeGrant(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: f.id, scope: 'single_resource' },
      { sessionId: 's1' },
    )
    const s = memory.sharedKnowledgeDeliver(g.id, { sessionId: 's2' })
    memory.sharedKnowledgeRevoke(s.id, { sessionId: 's2' })
    const revoked = memory.sharedKnowledgeList({ sessionId: 's2', status: 'revoked' }).find((item) => item.id === s.id)
    assert.equal(revoked.content, '')
  })

  check('U1：旧读取入口不接受裸 characterId / 伪造 boundary', () => {
    const fact = memory.upsertFact({
      side: 'user',
      text: 'U1 越权读取事实',
      kind: 'other',
      scopeKind: 'character',
      scopeId: 'c-A',
      sessionId: 's1',
    }).fact
    memory.rememberTurn({ user: 'U1 越权读取轮次', assistant: '好', sessionId: 's1', seq: 9001 })
    memory.rememberEpisode({ sessionId: 's1', summary: 'U1 越权读取情节', turnIds: [] })
    memory.recordExperience({ sessionId: 's1', turn: 9001, labels: [{ label: 'U1' }] })
    const forged = {
      mode: 'bound',
      sessionId: 's1',
      characterId: 'c-A',
      spaceId: 'space:c-A',
      policy: 'auto',
      permissions: { privateRead: true, sharedRead: true, grants: [] },
      degraded: false,
    }
    for (const options of [{ characterId: 'c-A' }, { boundary: forged }]) {
      assert.deepEqual(memory.facts('user', options), [])
      assert.deepEqual(memory.recentTurns(5, options), [])
      assert.deepEqual(memory.recallOriginals('U1', { limit: 5, ...options }), [])
      assert.deepEqual(memory.recallEpisodes('U1', { limit: 5, ...options }), [])
      assert.deepEqual(memory.recentExperience(5, options), [])
      assert.deepEqual(memory.factsForPrompt('user', 'U1', 5, options), [])
    }
    // 正常会话仍可读
    assert.ok(memory.facts('user', { sessionId: 's1' }).some((item) => item.id === fact.id))
    assert.ok(memory.recallOriginals('U1', { limit: 5, sessionId: 's1' }).length > 0)
  })

  check('U1/Proxy：Proxy 不能伪造内部作用域或身份', () => {
    const proxyAll = new Proxy({}, { get: () => true })
    assert.deepEqual(memory.facts('user', proxyAll), [])
    assert.deepEqual(memory.recentTurns(5, proxyAll), [])
    const proxyCharacter = new Proxy({}, { get: () => 'c-A' })
    assert.deepEqual(memory.facts('user', proxyCharacter), [])
    assert.deepEqual(memory.recallOriginals('U1', proxyCharacter), [])
  })

  check('D2：写路径不再接受裸 characterId', () => {
    assert.throws(
      () => memory.upsertFact({ side: 'user', text: '裸角色写入', kind: 'other', characterId: 'c-A' }),
      /可信角色上下文/,
    )
    const episode = memory.rememberEpisode({
      sessionId: undefined,
      characterId: 'c-A',
      summary: '裸角色情节',
      turnIds: [],
    })
    assert.equal(episode.inserted, 0)
    assert.equal(memory.appendSummary('user', '裸角色摘要', { characterId: 'c-A' }), '')
  })

  check('D4：summaries 不再接受裸 characterId', () => {
    assert.equal(memory.summaries('c-A').user.text, '')
    assert.equal(memory.summaries({ characterId: 'c-A' }).user.text, '')
    memory.appendSummary('user', 'D4 摘要', { sessionId: 's1' })
    assert.ok(memory.summaries({ sessionId: 's1' }).user.text.includes('D4 摘要'))
  })

  check('C1：upsert 不再用别名静默合并多实体', () => {
    const a = store.upsert({ kind: 'person', name: '甲实体', characterId: 'c-A' })
    const b = store.upsert({ kind: 'person', name: '乙实体', characterId: 'c-A' })
    store.addAlias(a.id, { text: '共用别名', characterId: 'c-A' })
    store.addAlias(b.id, { text: '共用别名', characterId: 'c-A' })
    const fresh = store.upsert({ kind: 'person', name: '共用别名', characterId: 'c-A' })
    assert.notEqual(fresh.id, a.id)
    assert.notEqual(fresh.id, b.id)
    assert.equal(fresh.name, '共用别名')
  })

  check('L3：无 id/seq 的轮次用内容指纹幂等', () => {
    store.upsert({ kind: 'patient', name: 'L3患者', characterId: 'c-A' })
    const turn = { sessionId: 's1', user: 'L3患者复诊', at: '2026-03-01T00:00:00.000Z' }
    const first = memory.resolveTurnAndRecord(turn, { sessionId: 's1' }).episode
    const second = memory.resolveTurnAndRecord(turn, { sessionId: 's1' }).episode
    assert.ok(first !== null)
    assert.equal(second.id, first.id)
  })

  check('C13：接收者列表不暴露 owner metadata', () => {
    const f = memory.upsertFact({ side: 'user', text: '元数据事实', kind: 'other', sessionId: 's1' }).fact
    const g = activeGrant(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'memory_fact',
        resourceId: f.id,
        metadata: { note: 'owner-private' },
      },
      { sessionId: 's1' },
    )
    assert.equal(memory.accessGrantList({ sessionId: 's1' }).find((item) => item.id === g.id).metadata.note, 'owner-private')
    assert.deepEqual(memory.accessGrantList({ sessionId: 's2' }).find((item) => item.id === g.id).metadata, {})
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
