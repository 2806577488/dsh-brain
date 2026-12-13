/**
 * Phase 4.4 回归：Resolver 与上下文接线（memory service + Context Composer）。
 *
 * 覆盖：
 *   - `memory.continuityResolve` 的三种状态（matched / candidate / unresolved）+ 缺角色 fail-closed；
 *   - `composeCognitiveContext({ recordId })` 注入 Record / Knowledge / Decision / Action / Artifact；
 *   - 角色隔离（A 的 record 不被 B 加载）；
 *   - 不传 recordId 时不加载、不猜最近事项；
 *   - 渲染：事项标题 / 摘要 / 知识 / 未完成 Action / 最近 Decision；
 *   - 认知段预算：continuity 行整行装箱，超预算整行丢弃；优先级高于 PUBLIC/SHARED；
 *   - 上下文接线：显式 recordId 与 Resolver 强证据唯一命中都会接上；
 *   - 只读：Resolver / Composer 不改任何 continuity 表行数。
 *
 *   node test/phase4-context.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'
import * as contextPlugin from '../src/plugins/context.js'
import { renderCognitiveContext } from '../src/context.js'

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-phase4-context-'))
const startedAt = Date.now()
const ctx = createCtx()
memoryPlugin.apply(ctx, { dataDir: dir })
contextPlugin.apply(ctx, { dataDir: dir })
const memory = ctx.get('brainMemory')
seedCharacters(memory, ['c-A', 'c-B'])
const context = ctx.get('brainContext')

// s1 → c-A，s2 → c-B：两个会话绑定到不同角色 → 多角色部署，缺会话一律 deny。
memory.setCharacter('s1', 'c-A')
memory.setCharacter('s2', 'c-B')

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const db = memory.handle().db
const rowCount = (table) => Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c)

try {
  // 测试数据：A 的两个并行事项 + B 自己的一个事项 ---------------------------------
  const mainRecord = memory.continuityCreate(
    {
      title: 'Phase 4 上下文接线',
      domainKey: 'software_project',
      recordType: 'project',
      status: 'active',
      summary: '把事项接进 Composer，预算内优先当前事项',
    },
    { sessionId: 's1' },
  )
  const parallelRecord = memory.continuityCreate({ title: '并行的另一个事项', status: 'active' }, { sessionId: 's1' })
  const foreignRecord = memory.continuityCreate({ title: 'B 的事项', status: 'active' }, { sessionId: 's2' })
  assert.ok(mainRecord && parallelRecord && foreignRecord)

  const knowledge = memory.continuityKnowledgeAdd(
    { recordId: mainRecord.recordId, knowledgeType: 'requirement', content: '预算内优先当前事项' },
    { sessionId: 's1' },
  )
  const decision = memory.continuityDecisionCreate(
    { recordId: mainRecord.recordId, title: '采用行级预算装箱', status: 'accepted' },
    { sessionId: 's1' },
  )
  const openAction = memory.continuityActionCreate(
    { recordId: mainRecord.recordId, title: '补 phase4-context 测试' },
    { sessionId: 's1' },
  )
  const doneAction = memory.continuityActionCreate(
    { recordId: mainRecord.recordId, title: '已完成的旧任务' },
    { sessionId: 's1' },
  )
  memory.continuityActionStatus(doneAction.actionId, 'completed', { sessionId: 's1' })
  const artifact = memory.continuityArtifactAdd(
    { recordId: mainRecord.recordId, artifactType: 'doc', refId: 'docs/PHASE4-continuity.md' },
    { sessionId: 's1' },
  )
  assert.ok(knowledge && decision && openAction && artifact)

  const entity = memory.entities().upsert({ kind: 'project', name: '上下文接线', characterId: 'c-A' })
  assert.ok(entity?.id)
  memory.continuityLinkEntity(mainRecord.recordId, entity.id, { sessionId: 's1' })

  // 1. Resolver 三态 ------------------------------------------------------------
  check('Resolve 三态：matched（强证据）/ candidate（单一实体）/ unresolved（无信号或缺角色）', () => {
    const matched = memory.continuityResolve({ text: 'Phase 4 上下文接线' }, { sessionId: 's1' })
    assert.equal(matched.status, 'matched')
    assert.equal(matched.matches.length, 1)
    assert.equal(matched.matches[0].recordId, mainRecord.recordId)
    assert.ok(matched.matches[0].confidence >= 0.72)

    // 单一实体关联只到中置信候选：不能单凭一个共享实体改写事项边界。
    const candidate = memory.continuityResolve({ entityIds: [entity.id] }, { sessionId: 's1' })
    assert.equal(candidate.status, 'candidate')
    assert.equal(candidate.matches[0].recordId, mainRecord.recordId)
    assert.ok(candidate.matches[0].confidence < 0.72)

    // 无任何输入 → 无法判断，不拿最近记录顶替。
    assert.deepEqual(memory.continuityResolve({}, { sessionId: 's1' }), {
      status: 'unresolved',
      matches: [],
      reason: 'no-signal',
    })

    // 缺角色（无会话 / 无可信 boundary，且已不是单角色部署）→ fail-closed。
    assert.deepEqual(memory.continuityResolve({ text: 'Phase 4 上下文接线' }, {}), {
      status: 'unresolved',
      matches: [],
      reason: 'missing-character',
    })

    // 跨角色显式 id：B 拿不到 A 的 record。
    const foreign = memory.continuityResolve({ explicitRecordId: mainRecord.recordId }, { sessionId: 's2' })
    assert.equal(foreign.status, 'new_record')
    assert.deepEqual(foreign.matches, [])
  })

  // 2. Record 上下文注入 --------------------------------------------------------
  check('Compose：recordId 注入 Record + Knowledge + Decision + Action + Artifact，带 SELF_EXPERIENCE', () => {
    const composed = memory.composeCognitiveContext({ sessionId: 's1', recordId: mainRecord.recordId })
    assert.ok(composed !== null)
    const continuity = composed.continuity
    assert.ok(continuity !== null, 'continuity 应被加载')
    assert.equal(continuity.sourceTag, 'SELF_EXPERIENCE')
    assert.equal(continuity.recordId, mainRecord.recordId)
    assert.equal(continuity.record.title, 'Phase 4 上下文接线')
    assert.equal(continuity.record.status, 'active')
    assert.equal(continuity.record.sourceTag, 'SELF_EXPERIENCE')
    // 五项都在，且只带自身来源标签。
    assert.deepEqual(
      continuity.knowledge.map((item) => item.content),
      ['预算内优先当前事项'],
    )
    assert.deepEqual(
      continuity.decisions.map((item) => item.title),
      ['采用行级预算装箱'],
    )
    // 未完成 Action 只含 pending/in_progress/blocked/deferred：completed 不进来。
    assert.deepEqual(
      continuity.actions.map((item) => item.title),
      ['补 phase4-context 测试'],
    )
    assert.equal(continuity.artifacts.length, 1)
    assert.equal(continuity.artifacts[0].refId, 'docs/PHASE4-continuity.md')
    assert.equal(continuity.counts.knowledge, 1)
    assert.equal(continuity.counts.decisions, 1)
    assert.equal(continuity.counts.openActions, 1)
    assert.equal(continuity.counts.artifacts, 1)
  })

  // 3. 角色隔离 -----------------------------------------------------------------
  check('角色隔离：B 用 A 的 recordId 得不到任何事项上下文，B 只读得到自己的', () => {
    const crossCharacter = memory.composeCognitiveContext({ sessionId: 's2', recordId: mainRecord.recordId })
    assert.ok(crossCharacter !== null)
    assert.equal(crossCharacter.continuity, null)

    const own = memory.composeCognitiveContext({ sessionId: 's2', recordId: foreignRecord.recordId })
    assert.equal(own.continuity.record.title, 'B 的事项')
    assert.equal(own.continuity.knowledge.length, 0)
    assert.equal(own.continuity.decisions.length, 0)
  })

  // 4. 无 recordId 不注入 --------------------------------------------------------
  check('无 recordId 不加载（即使有多个活跃事项，也不猜最近）', () => {
    const composed = memory.composeCognitiveContext({ sessionId: 's1' })
    assert.ok(composed !== null)
    assert.equal(composed.continuity, null)

    // 显式给了不存在的 recordId：也只会是 null，不会退化成「最近一条」。
    const missing = memory.composeCognitiveContext({ sessionId: 's1', recordId: 'cr-does-not-exist' })
    assert.equal(missing.continuity, null)
  })

  // 5. 渲染：标题 / 摘要 / 知识 / 未完成 Action / 最近 Decision ----------------------
  check('渲染：事项标题、摘要、知识、未完成 Action、最近 Decision 都进认知段', () => {
    const composed = memory.composeCognitiveContext({ sessionId: 's1', recordId: mainRecord.recordId })
    const text = renderCognitiveContext(composed, { maxChars: 1000 })
    assert.ok(text.length > 0)
    assert.ok(text.includes('[SELF_EXPERIENCE] 当前事项：Phase 4 上下文接线（active）'), text)
    assert.ok(text.includes('事项摘要：把事项接进 Composer'), text)
    assert.ok(text.includes('事项知识（requirement）：预算内优先当前事项'), text)
    assert.ok(text.includes('未完成：补 phase4-context 测试（pending）'), text)
    assert.ok(text.includes('最近决策：采用行级预算装箱（accepted）'), text)
    // 已完成的 Action 不出现（未完成才需要接上）。
    assert.ok(!text.includes('已完成的旧任务'), text)
    // 每一行都是完整行（带来源标签），说明没有字符级切半句。
    assert.ok(
      text.split('\n').every((line) => line.startsWith('[')),
      text,
    )
  })

  // 6. 无 continuity 不输出 -------------------------------------------------------
  check('无 continuity 的 composed 不输出任何事项行', () => {
    const text = renderCognitiveContext(
      { profile: { summary: '一条档案' }, observations: [{ content: '一条观察' }] },
      { maxChars: 800 },
    )
    assert.ok(text.includes('[SELF_OBSERVATION]'), text)
    assert.ok(!text.includes('当前事项'), text)
    assert.ok(!text.includes('事项摘要'), text)
    assert.ok(!text.includes('SELF_EXPERIENCE'), text)

    // continuity 为 null（例如角色隔离 / 无 record）时同理。
    const empty = renderCognitiveContext(
      { profile: { summary: '一条档案' }, continuity: null },
      { maxChars: 800 },
    )
    assert.ok(!empty.includes('当前事项'), empty)
  })

  // 7. 预算 ---------------------------------------------------------------------
  check('预算：continuity 整行装箱，总长不超预算，且优先级高于 PUBLIC/SHARED', () => {
    // 预算极小：只允许少量完整行进入，绝不超 maxChars、绝不切半句。
    const composed = {
      profile: { summary: '档案'.repeat(20) },
      observations: Array.from({ length: 4 }, (_, index) => ({ content: `观察${index}：${'细节'.repeat(30)}` })),
      continuity: {
        sourceTag: 'SELF_EXPERIENCE',
        record: { title: '预算事项', status: 'active', summary: '摘要'.repeat(40) },
        knowledge: [{ knowledgeType: 'fact', content: '知识'.repeat(40) }],
        actions: [{ title: '动作'.repeat(20), status: 'pending' }],
        decisions: [{ title: '决策'.repeat(20), status: 'accepted' }],
      },
      publicKnowledge: [{ title: '公开标题', content: '公开内容'.repeat(40) }],
      sharedKnowledge: [{ sourceCharacterId: 'c-B', content: '共享内容'.repeat(40) }],
    }
    const tight = renderCognitiveContext(composed, { maxChars: 100 })
    assert.ok(tight.length <= 100, `chars=${tight.length}`)
    assert.ok(
      tight.split('\n').every((line) => line.startsWith('[')),
      tight,
    )

    // 预算有限：continuity 保留，PUBLIC/SHARED 被丢弃 —— 说明它进了既有优先级序列。
    const priorityComposed = {
      profile: { summary: '简短档案' },
      continuity: composed.continuity,
      publicKnowledge: [{ title: '公开标题', content: '公开内容'.repeat(20) }],
      sharedKnowledge: [{ sourceCharacterId: 'c-B', content: '共享内容'.repeat(20) }],
    }
    const medium = renderCognitiveContext(priorityComposed, { maxChars: 200 })
    assert.ok(medium.length <= 200, `chars=${medium.length}`)
    assert.ok(medium.includes('当前事项：预算事项'), medium)
    assert.ok(!medium.includes('[PUBLIC_KNOWLEDGE]'), medium)
    assert.ok(!medium.includes('[SHARED_KNOWLEDGE]'), medium)
  })

  // 8. 上下文接线：显式 recordId + Resolver 强证据 ------------------------------------
  check('上下文接线：显式 recordId 与 Resolver 唯一强命中都会接上，其他状态不接', () => {
    const explicit = context.assemble({ sessionId: 's1', userText: '这轮先聊点别的', recordId: mainRecord.recordId })
    assert.equal(explicit.stats.continuity.recordId, mainRecord.recordId)
    assert.ok(explicit.text.includes('当前事项：Phase 4 上下文接线'), explicit.text)

    const resolved = context.assemble({ sessionId: 's1', userText: 'Phase 4 上下文接线' })
    assert.equal(resolved.stats.continuity.recordId, mainRecord.recordId)
    assert.ok(resolved.text.includes('当前事项：Phase 4 上下文接线'), resolved.text)

    // 无信号 / 无关：不接线，也不猜最近事项。
    const unrelated = context.assemble({ sessionId: 's1', userText: '今天天气不错' })
    assert.equal(unrelated.stats.continuity.recordId, null)
    assert.ok(!unrelated.text.includes('当前事项'), unrelated.text)

    // 未接线的组装依然受既有总预算约束。
    assert.ok(unrelated.text.length <= 1800, `chars=${unrelated.text.length}`)
  })

  // 9. 只读 ---------------------------------------------------------------------
  check('只读：Resolve 与 Compose 前后 continuity 各表行数不变', () => {
    const tables = [
      'continuity_records',
      'continuity_knowledge',
      'continuity_decisions',
      'continuity_actions',
      'continuity_artifacts',
      'continuity_timeline',
    ]
    const before = tables.map((table) => rowCount(table))
    memory.continuityResolve({ text: 'Phase 4 上下文接线', entityIds: [entity.id] }, { sessionId: 's1' })
    memory.continuityResolve({ explicitRecordId: mainRecord.recordId }, { sessionId: 's1' })
    memory.composeCognitiveContext({ sessionId: 's1', recordId: mainRecord.recordId })
    context.assemble({ sessionId: 's1', userText: 'Phase 4 上下文接线' })
    const after = tables.map((table) => rowCount(table))
    assert.deepEqual(after, before)
  })

  // 10. 回退：多事项不串线 ---------------------------------------------------------
  check('多事项并行不串线：两个 record 各自只带自己的 Action/Decision', () => {
    const parallelAction = memory.continuityActionCreate(
      { recordId: parallelRecord.recordId, title: '并行事项的动作' },
      { sessionId: 's1' },
    )
    assert.ok(parallelAction !== null)
    const main = memory.composeCognitiveContext({ sessionId: 's1', recordId: mainRecord.recordId })
    const parallel = memory.composeCognitiveContext({ sessionId: 's1', recordId: parallelRecord.recordId })
    assert.deepEqual(
      main.continuity.actions.map((item) => item.title),
      ['补 phase4-context 测试'],
    )
    assert.deepEqual(
      parallel.continuity.actions.map((item) => item.title),
      ['并行事项的动作'],
    )
    assert.equal(parallel.continuity.decisions.length, 0)
    assert.equal(parallel.continuity.knowledge.length, 0)
  })
} finally {
  ctx.disposeAll?.()
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`\nphase4-context: ${passed} passed in ${Date.now() - startedAt} ms`)
