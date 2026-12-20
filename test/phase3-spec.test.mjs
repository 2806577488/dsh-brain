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
import { seedCharacters } from './character-fixture.mjs'
import * as personaPlugin from '../src/plugins/persona.js'
import * as contextPlugin from '../src/plugins/context.js'
import { approveGrant as approveWithTicket } from './grant-ticket.mjs'
import { createCognitionStore, shouldUpdatePersona } from '../src/cognition.js'
import { renderCognitiveContext } from '../src/context.js'
import { issuePublicKnowledgeTicket } from '../src/sharing.js'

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
seedCharacters(memory, ['c-A', 'c-B'])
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
    // v3.8.1（R-P1）：公共知识写入需要宿主签发的审批票据（测试模拟宿主）。
    const knowledge = memory.publicKnowledgePut(
      {
        domainKey: 'general',
        title: '公共知识',
        content: '公开内容',
        provenance: { source: 'test' },
      },
      {
        approval: issuePublicKnowledgeTicket({
          domainKey: 'general',
          title: '公共知识',
          content: '公开内容',
          approverKind: 'user',
          approver: 'user:test',
        }),
      },
    )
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
    memory.publicKnowledgePut(
      {
        domainKey: 'general',
        title: '公开规则',
        content: '公共知识内容',
        provenance: { source: 'spec' },
      },
      {
        approval: issuePublicKnowledgeTicket({
          domainKey: 'general',
          title: '公开规则',
          content: '公共知识内容',
          approverKind: 'user',
          approver: 'user:test',
        }),
      },
    )
    const out = context.assemble({ sessionId: 's1', userText: '公开规则是什么' })
    assert.ok(out.text.includes('[PUBLIC_KNOWLEDGE]'))
  })

  check('Phase 4.2 / observation 关联已接入 memory service', () => {
    const record = memory.continuityCreate({ title: '4.2 事项', domainKey: 'software_project' }, { sessionId: 's1' })
    assert.ok(
      memory.continuityKnowledgeAdd(
        { recordId: record.recordId, knowledgeType: 'requirement', content: '需要支持导入' },
        { sessionId: 's1' },
      ) !== null,
    )
    assert.ok(
      memory.continuityDecisionCreate(
        { recordId: record.recordId, title: '采用 SQLite', decisionContent: '先用 SQLite' },
        { sessionId: 's1' },
      ) !== null,
    )
    assert.ok(
      memory.continuityActionCreate(
        { recordId: record.recordId, title: '补测试' },
        { sessionId: 's1' },
      ) !== null,
    )
    assert.ok(
      memory.continuityArtifactAdd(
        { recordId: record.recordId, artifactType: 'doc', title: '设计文档', refId: 'docs/x.md' },
        { sessionId: 's1' },
      ) !== null,
    )
    assert.equal(memory.continuityKnowledgeList(record.recordId, { sessionId: 's1' }).length, 1)
    assert.equal(memory.continuityDecisionList(record.recordId, { sessionId: 's1' }).length, 1)
    assert.equal(memory.continuityActionList(record.recordId, { sessionId: 's1' }).length, 1)
    assert.equal(memory.continuityArtifactList(record.recordId, { sessionId: 's1' }).length, 1)
    const obs = memory.observationList({ sessionId: 's1' }).find((item) => item.sourceTurnId)
    assert.ok(obs !== undefined)
    assert.ok(memory.observationBySource(obs.sourceTurnId, { sessionId: 's1' }) !== null)
  })

  check('Phase 4.3 Domain Registry 已接入 memory service', () => {
    const domains = memory.domainRegistryList().map((item) => item.domainKey)
    assert.ok(domains.includes('software_project'))
    assert.ok(domains.includes('general_task'))
    assert.equal(memory.domainRegistryGet('unknown-domain').known, false)
    const valid = memory.domainRegistryValidate('software_project', 1, { repo_path: 'https://example.com/x' })
    assert.equal(valid.ok, true)
    assert.equal(memory.domainRegistryValidate('software_project', 1, { repo_path: 3 }).ok, false)
  })

  check('Phase 4.3 扩展数据落库已接入 memory service', () => {
    const record = memory.continuityCreate({ title: '扩展数据事项', domainKey: 'software_project' }, { sessionId: 's1' })
    const saved = memory.continuityExtensionUpsert(
      record.recordId,
      { domainKey: 'software_project', schemaVersion: 1, data: { repo_path: 'repo/x' } },
      { sessionId: 's1' },
    )
    assert.equal(saved.ok, true)
    assert.equal(memory.continuityExtensionGet(record.recordId, { sessionId: 's1' }).domainKey, 'software_project')
    const bad = memory.continuityExtensionUpsert(
      record.recordId,
      { domainKey: 'software_project', schemaVersion: 1, data: { repo_path: 3 } },
      { sessionId: 's1' },
    )
    assert.equal(bad.ok, false)
  })

  check('S1：consolidator summary episode 映射到结构化 Episode，观察不丢关联', () => {
    const turn = { sessionId: 's1', seq: 9002, user: 'S1 关联测试：最近在复查项目', at: '2026-04-02T00:00:00.000Z' }
    memory.cognitiveIngest({ turns: [turn], episodeId: 'ep-summary-only' }, { sessionId: 's1' })
    const observation = memory
      .observationList({ sessionId: 's1' })
      .find((item) => item.content.includes('S1 关联测试'))
    assert.ok(observation !== undefined)
    assert.ok(observation.episodeId !== null && observation.episodeId !== undefined)
    assert.ok(memory.episodeList({ sessionId: 's1' }).some((item) => item.id === observation.episodeId))
  })

  check('P3-07：认知段预算按优先级装箱，先丢 PUBLIC/SHARED/长期，保留观察与档案', () => {
    const composed = {
      profile: { summary: '认知档案'.repeat(40) },
      persona: { traits: { traits: { warmth: 0.6, detail: 0.5 } } },
      mood: { valence: 0.5, energy: 0.5 },
      observations: Array.from({ length: 6 }, (_, index) => ({ content: `观察${index}：${'细节'.repeat(40)}` })),
      beliefs: [{ proposition: '一条观点', sourceTag: 'SELF_BELIEF' }],
      sharedKnowledge: [{ sourceCharacterId: 'c-B', content: '共享的内容' }],
      publicKnowledge: [{ title: '公开标题', content: '公开内容' }],
      relationships: [],
      episode: null,
    }
    const text = renderCognitiveContext(composed, { maxChars: 400 })
    assert.ok(text.length > 0)
    // 总预算硬上限（行级装箱，不是 slice）。
    assert.ok(text.length <= 400, `chars=${text.length}`)
    // 关键项先留：观察 + 档案。
    assert.ok(text.includes('[SELF_OBSERVATION]'), text)
    assert.ok(text.includes('[SELF_MEMORY]'), text)
    // 低优先整档丢：共享 / 公开知识。
    assert.ok(!text.includes('[SHARED_KNOWLEDGE]'), text)
    assert.ok(!text.includes('[PUBLIC_KNOWLEDGE]'), text)
    // 每一行都是完整行（有来源标签），说明没有字符级切半句。
    const lines = text.split('\n')
    assert.ok(lines.length > 0)
    assert.ok(lines.every((item) => item.startsWith('[')), text)
  })

  check('P3-07：预算充足时低优先类别仍保留（不滥用预算）', () => {
    const composed = {
      profile: { summary: '简短档案' },
      observations: [{ content: '一条观察' }],
      beliefs: [{ proposition: '一条观点', sourceTag: 'SELF_BELIEF' }],
      sharedKnowledge: [{ sourceCharacterId: 'c-B', content: '共享内容' }],
      publicKnowledge: [{ title: '公开标题', content: '公开内容' }],
    }
    const text = renderCognitiveContext(composed, { maxChars: 1000 })
    assert.ok(text.length <= 1000)
    assert.ok(text.includes('[SELF_OBSERVATION]'), text)
    assert.ok(text.includes('[SELF_MEMORY]'), text)
    assert.ok(text.includes('[SELF_BELIEF]'), text)
    assert.ok(text.includes('[SHARED_KNOWLEDGE]'), text)
    assert.ok(text.includes('[PUBLIC_KNOWLEDGE]'), text)
  })

  check('P3-08：观察按 sourceTurnId 查找，关联 Entity/Episode 校验归属', () => {
    const cognition = createCognitionStore({ db: memory.handle().db })
    const entity = memory.entities().upsert({ kind: 'person', name: '关联实体', characterId: 'c-A' })
    const foreignEntity = memory.entities().upsert({ kind: 'person', name: '别人的实体', characterId: 'c-B' })
    const episode = memory.episodeCreate(
      { title: '关联经历', summary: '一次可关联的经历', sourceTurnId: 'turn-link-source' },
      { sessionId: 's1' },
    )
    assert.ok(entity?.id && foreignEntity?.id && episode?.id)
    const observation = cognition.createObservation({
      characterId: 'c-A',
      content: '这条观察来自某一轮',
      sourceTurnId: 'turn-link-source',
    })
    assert.ok(observation !== null)
    // 按来源轮次反查：本角色查得到，别的角色查不到，不存在给 null。
    assert.equal(cognition.findObservationBySource('c-A', 'turn-link-source')?.id, observation.id)
    assert.equal(cognition.findObservationBySource('c-B', 'turn-link-source'), null)
    assert.equal(cognition.findObservationBySource('c-A', 'turn-not-exist'), null)
    // 关联实体 + Episode。
    const linked = cognition.linkObservation(observation.id, {
      entityId: entity.id,
      episodeId: episode.id,
      characterId: 'c-A',
    })
    assert.equal(linked?.entityId, entity.id)
    assert.equal(linked?.episodeId, episode.id)
    // 归属校验：别人的实体 / 不存在的 Episode 一律拒绝，且不改变已有关联。
    assert.equal(cognition.linkObservation(observation.id, { entityId: foreignEntity.id, characterId: 'c-A' }), null)
    assert.equal(cognition.linkObservation(observation.id, { episodeId: 'ep-not-exist', characterId: 'c-A' }), null)
    const after = cognition.listObservations('c-A', { limit: 200 }).find((item) => item.id === observation.id)
    assert.equal(after.entityId, entity.id)
    assert.equal(after.episodeId, episode.id)
  })

  check('P3-09：人格更新阈值拒绝单次证据 / 短跨度 / 稳定特征', () => {
    // 单次证据：拒绝。
    assert.equal(shouldUpdatePersona({ evidenceCount: 1, spanDays: 30 }), false)
    // 短跨度（同段时间里的一次性材料）：拒绝。
    assert.equal(shouldUpdatePersona({ evidenceCount: 5, spanDays: 0 }), false)
    // 稳定特征不该被短期证据改写：拒绝。
    assert.equal(shouldUpdatePersona({ evidenceCount: 5, spanDays: 30, stableTrait: true }), false)
    // 有反向证据：拒绝。
    assert.equal(shouldUpdatePersona({ evidenceCount: 5, spanDays: 30, reverseEvidence: true }), false)
    // 空/脏输入不崩。
    assert.equal(shouldUpdatePersona({}), false)
    assert.equal(shouldUpdatePersona(undefined), false)
    // 多条证据 + 足够跨度：允许。
    assert.equal(shouldUpdatePersona({ evidenceCount: 4, spanDays: 7 }), true)
  })
} finally {
  ctx.disposeAll()
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`全部通过：${passed} 项`)
