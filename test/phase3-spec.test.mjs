/**
 * Phase 3 规范验收：消息驱动认知形成、上下文接入、人格历史、curated 共享。
 *
 *   node test/phase3-spec.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as memoryPlugin from '../src/plugins/memory.js'
import * as personaPlugin from '../src/plugins/persona.js'
import * as contextPlugin from '../src/plugins/context.js'
import { approveGrant as approveWithTicket } from './grant-ticket.mjs'

function createCtx() {
  const services = new Map()
  const disposers = []
  const ctx = {
    get: (name) => services.get(name),
    provide: (name, value) => {
      services.set(name, value)
      return () => services.delete(name)
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    inject: () => () => {},
    on: () => () => {},
    command: () => () => {},
    systemPrompt: { section: () => ({}) },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    disposeAll() {
      for (const dispose of disposers.reverse()) dispose()
    },
  }
  return ctx
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-phase3-spec-'))
const ctx = createCtx()
memoryPlugin.apply(ctx, { dataDir: dir })
personaPlugin.apply(ctx, { dataDir: dir })
contextPlugin.apply(ctx, { dataDir: dir })
const memory = ctx.get('brainMemory')
function activeGrant(input, options = {}) {
  const grant = memory.accessGrantCreate(input, options)
  if (grant === null) return null
  return approveWithTicket(memory, grant.id, options) ?? grant
}

const persona = ctx.get('brainPersona')
const context = ctx.get('brainContext')
memory.setCharacter('s1', 'c-A')
memory.setCharacter('s2', 'c-B')

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

try {
  check('Experience Integrator：消息整理后自动形成观察/观点/关系/档案', () => {
    const turns = [
      { sessionId: 's1', seq: 1, at: '2026-04-01T00:00:00.000Z', user: '我最近压力比较大' },
      { sessionId: 's1', seq: 2, at: '2026-04-01T00:01:00.000Z', user: '我习惯先列风险再行动' },
    ]
    const first = memory.cognitiveIngest({ turns }, { sessionId: 's1' })
    assert.equal(first.observations, 2)
    assert.ok(first.beliefs >= 1)
    assert.ok(first.relationships >= 1)
    const observations = memory.observationList({ sessionId: 's1' })
    assert.equal(observations.length, 2)
    const beliefs = memory.beliefList({ sessionId: 's1' })
    assert.ok(beliefs.length >= 1)
    assert.ok(beliefs.every((item) => item.sourceType === 'self_inference'))
    const profile = memory.cognitiveProfile({ sessionId: 's1' })
    assert.ok(profile.summary.includes('压力') || profile.summary.includes('风险'))
    assert.ok(memory.relationshipList({ sessionId: 's1' }).some((item) => item.targetType === 'user'))
  })

  check('Experience Integrator：同一 sourceTurnId 重放幂等', () => {
    const turns = [{ sessionId: 's1', seq: 1, at: '2026-04-01T00:00:00.000Z', user: '我最近压力比较大' }]
    const again = memory.cognitiveIngest({ turns }, { sessionId: 's1' })
    assert.equal(again.observations, 0)
    assert.equal(again.beliefs, 0)
    assert.equal(again.relationships, 0)
  })

  check('观察来源支持 task_result / external', () => {
    const task = memory.observationCreate({ content: '任务执行完成', sourceType: 'task_result' }, { sessionId: 's1' })
    const external = memory.observationCreate({ content: '外部天气', sourceType: 'external' }, { sessionId: 's1' })
    assert.ok(task !== null)
    assert.ok(external !== null)
    assert.equal(task.sourceType, 'task_result')
  })

  check('Context Composer 接入运行时 prompt，带来源标签', () => {
    const out = context.assemble({ sessionId: 's1', userText: '最近压力大吗' })
    assert.ok(out.text.includes('[SELF_OBSERVATION]'))
    assert.ok(out.text.includes('[SELF_MEMORY]'))
    assert.ok(out.text.includes('认知档案'))
    assert.ok(!out.text.includes('[SELF_PROFILE]'))
  })

  check('人格自动演化也写变化历史', () => {
    for (let index = 0; index < 6; index += 1) {
      persona.collect({
        characterId: 'c-A',
        userText: '谢谢，你做得很好，我很开心',
        assistantText: '谢谢你的肯定',
      })
    }
    const rows = memory
      .handle()
      .prepare("SELECT COUNT(*) AS c FROM persona_changes WHERE character_id = 'c-A' AND reason = 'auto-collect'")
      .get()
    assert.ok(Number(rows.c) >= 1, `persona_changes=${rows.c}`)
  })

  check('curated_summary 授权可以交付固化内容', () => {
    const fact = memory.upsertFact({ side: 'user', text: 'curated 事实', kind: 'other', sessionId: 's1' }).fact
    const grant = activeGrant(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'curated',
        scope: 'curated_summary',
        permission: 'read',
        metadata: { content: '这是整理后的有限摘要' },
      },
      { sessionId: 's1' },
    )
    assert.ok(grant !== null, `fact=${fact.id}`)
    const shared = memory.sharedKnowledgeDeliver(grant.id, { sessionId: 's2' })
    assert.ok(shared !== null)
    assert.ok(shared.content.includes('整理后的有限摘要'))
    assert.equal(shared.provenance.scope, 'curated_summary')
  })

  check('关系更新用 sourceTurnId 幂等', () => {
    const before = memory.relationshipList({ sessionId: 's1' }).length
    for (let index = 0; index < 3; index += 1) {
      memory.relationshipUpsert(
        {
          targetType: 'user',
          targetId: 'user',
          relationshipType: 'trust',
          state: { trust: 0.6 },
          sourceTurnId: 'turn-same',
        },
        { sessionId: 's1' },
      )
    }
    assert.equal(memory.relationshipList({ sessionId: 's1' }).length, before + 1)
  })

  check('Phase 4 / Public Knowledge 已接入 memory service', () => {
    const record = memory.continuityCreate({ title: '接入测试事项', domainKey: 'general_task' }, { sessionId: 's1' })
    assert.ok(record !== null)
    assert.equal(memory.continuityGet(record.recordId, { sessionId: 's1' }).title, '接入测试事项')
    assert.ok(memory.continuityList({ sessionId: 's1' }).some((item) => item.recordId === record.recordId))
    memory.continuityUpdateStatus(record.recordId, 'active', { sessionId: 's1' })
    const knowledge = memory.publicKnowledgePut({
      domainKey: 'general',
      title: '公共知识',
      content: '公开内容',
      provenance: { source: 'test' },
    })
    assert.ok(knowledge !== null)
    assert.ok(memory.publicKnowledgeList({ domainKey: 'general' }).some((item) => item.id === knowledge.id))
  })

  check('P4-03：同一轮次可创建多个不同事项，不静默丢弃', () => {
    const first = memory.continuityCreate(
      { title: '双事项-甲', domainKey: 'general_task', sourceTurnId: 'turn-multi' },
      { sessionId: 's1' },
    )
    const second = memory.continuityCreate(
      { title: '双事项-乙', domainKey: 'general_task', sourceTurnId: 'turn-multi' },
      { sessionId: 's1' },
    )
    assert.notEqual(first.recordId, second.recordId)
    const replay = memory.continuityCreate(
      { title: '双事项-甲', domainKey: 'general_task', sourceTurnId: 'turn-multi' },
      { sessionId: 's1' },
    )
    assert.equal(replay.recordId, first.recordId)
  })

  check('P4-01：options.characterId 不能覆盖 Boundary 解析出的角色', () => {
    const recordB = memory.continuityCreate({ title: 'B 的事项' }, { sessionId: 's2' })
    const entityB = memory.entities().upsert({ kind: 'person', name: 'B 的实体', characterId: 'c-B' })
    const linked = memory.continuityLinkEntity(recordB.recordId, entityB.id, {
      sessionId: 's1',
      characterId: 'c-B',
    })
    assert.ok(linked === null || linked === false || linked === 0)
    const rows = memory
      .handle()
      .prepare('SELECT COUNT(*) AS c FROM continuity_record_entities WHERE character_id = ? AND record_id = ?')
      .get('c-B', recordB.recordId)
    assert.equal(Number(rows.c), 0)
  })

  check('R01：公共知识进入 Context Composer（PUBLIC_KNOWLEDGE）', () => {
    memory.publicKnowledgePut({
      domainKey: 'general',
      title: '公开规则',
      content: '公共知识内容',
      provenance: { source: 'spec' },
    })
    const out = context.assemble({ sessionId: 's1', userText: '公开规则是什么' })
    assert.ok(out.text.includes('[PUBLIC_KNOWLEDGE]'))
  })
} finally {
  ctx.disposeAll()
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`全部通过：${passed} 项`)
