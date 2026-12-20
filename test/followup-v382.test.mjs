/**
 * v3.8.2 回归：Phase 2/3/4 残余收口（审查 v3 清单）。
 *
 *   node test/followup-v382.test.mjs
 *
 * 覆盖：
 *   1. 审批密钥注入与 fail-closed（R-A2）；
 *   2. setCharacter 角色存在性（R-R1）；
 *   3. store 层观察归属校验（R-C1）；
 *   4. persona.collect 证据门槛（R-E2）；
 *   5. shared_knowledge 唯一约束（R-S1）；
 *   6. 公共知识写入审批票据（R-P1）；
 *   7. 领域附加状态 / 未知域不伪装 / replace 不回退 / recordType 白名单 / 迁移器（P4V-02/08/10/12/U3）；
 *   8. Composer 加载 Domain Extension（U1）；
 *   9. shared continuity（U2）；
 *  10. Episode 注册表实例化（Phase 2）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { renderCognitiveContext } from '../src/context.js'
import { createCognitionStore } from '../src/cognition.js'
import { createContinuityStore } from '../src/continuity.js'
import { createDomainRegistry } from '../src/domain-registry.js'
import { acquireDatabase, closeAllDatabases } from '../src/db.js'
import { episodeTypes, registerEpisodeTypes } from '../src/episodes.js'
import {
  approvalKeyStatus,
  configureApprovalKey,
  issueApprovalTicket,
  issuePublicKnowledgeTicket,
} from '../src/sharing.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import * as personaPlugin from '../src/plugins/persona.js'
import { seedCharacters } from './character-fixture.mjs'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

function createCtx() {
  const services = new Map()
  const disposers = []
  return {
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
    logger: { info() {}, warn() {}, error() {}, debug() {} },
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
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-followup-'))
const silent = () => {}

try {
  // ── 1. 审批密钥（R-A2） ─────────────────────────────────────────────────
  check('审批密钥：未配置 fail-closed、注入后可用（config > env）', () => {
    const saved = process.env.DSH_BRAIN_APPROVAL_KEY
    delete process.env.DSH_BRAIN_APPROVAL_KEY
    configureApprovalKey('')
    assert.equal(approvalKeyStatus().configured, false)
    assert.equal(approvalKeyStatus().source, 'none')
    assert.equal(issueApprovalTicket({ grantId: 'g-1', approverKind: 'user', approver: 'user:test' }), null)
    assert.equal(configureApprovalKey('followup-key'), true)
    assert.equal(approvalKeyStatus().source, 'config')
    const ticket = issueApprovalTicket({ grantId: 'g-1', approverKind: 'user', approver: 'user:test' })
    assert.ok(ticket !== null && typeof ticket.signature === 'string')
    // 清空注入并保持 env 为空：下一步用 config.approvalKey 验证生产注入路径。
    configureApprovalKey('')
    assert.equal(approvalKeyStatus().configured, false)
    void saved
  })

  const ctx = createCtx()
  memoryPlugin.apply(ctx, { dataDir: path.join(ROOT, 'live'), approvalKey: 'followup-key' })
  personaPlugin.apply(ctx, { dataDir: path.join(ROOT, 'live') })
  const memory = ctx.get('brainMemory')
  const persona = ctx.get('brainPersona')
  const handle = memory.handle()

  check('审批密钥：config.approvalKey 注入生效（不依赖环境变量）', () => {
    const status = approvalKeyStatus()
    assert.equal(status.configured, true)
    assert.equal(status.source, 'config')
  })

  // ── 2. 角色存在性（R-R1） ───────────────────────────────────────────────
  check('setCharacter：不存在角色被拒绝，存在角色可绑定', () => {
    seedCharacters(memory, ['self', 'c-A', 'c-B', 'c-C'])
    assert.equal(memory.setCharacter('s-ghost', 'c-ghost'), null)
    assert.equal(memory.characterOf('s-ghost'), null, '多角色被拒后不应留下绑定，也不得回退 self')
    const bound = memory.setCharacter('s-A', 'c-A')
    assert.equal(bound.characterId, 'c-A')
    assert.equal(memory.setCharacter('s-B', 'c-B').characterId, 'c-B')
    assert.equal(memory.setCharacter('s-def', undefined), null, '多角色部署必须显式指定角色')
    assert.equal(memory.setCharacter('s-A2', 'c-B').characterId, 'c-B')
  })

  // ── 3. store 层观察归属（R-C1） ─────────────────────────────────────────
  check('createObservation：他人实体只丢关联、不丢观察', () => {
    const foreign = memory.entities().upsert({ kind: 'person', name: '他人实体', characterId: 'c-B' })
    const cognition = createCognitionStore({ db: handle.db, log: silent })
    const rejected = cognition.createObservation({ characterId: 'c-A', content: '挂到他人实体', entityId: foreign.id })
    assert.ok(rejected !== null, '观察不应被整条丢弃')
    assert.equal(rejected.entityId, null, '他人的实体不能挂上')
    const own = memory.entities().upsert({ kind: 'person', name: '自己的实体', characterId: 'c-A' })
    const ok = cognition.createObservation({ characterId: 'c-A', content: '挂到自己的实体', entityId: own.id })
    assert.ok(ok !== null && ok.entityId === own.id)
  })

  check('S1：cognitiveIngest 收到 memory_episodes id 时映射到结构化 Episode 并保留观察', () => {
    // consolidator 传的是对话摘要表的 id（ep-…），不是结构化 episodes 的 id。
    const result = memory.cognitiveIngest(
      {
        turns: [{ id: 'turn-s1', user: '客户反馈了新的需求', at: new Date().toISOString() }],
        episodeId: 'ep-memory-summary-1',
      },
      { sessionId: 's-A' },
    )
    assert.ok(result.observations >= 1, JSON.stringify(result))
    const rows = memory.observationList({ sessionId: 's-A' }).filter((item) => item.content.includes('新的需求'))
    assert.ok(rows.length >= 1, '观察被整批丢弃')
    assert.notEqual(rows[0].episodeId, 'ep-memory-summary-1', '不能把 summary id 当结构化 id')
    assert.ok(rows[0].episodeId !== null && rows[0].episodeId !== undefined, '观察应挂到映射出的结构化 Episode')
    assert.ok(
      memory.episodeList({ sessionId: 's-A' }).some((item) => item.id === rows[0].episodeId),
      '映射的 Episode 必须真实存在',
    )
  })

  // ── 4. 人格证据门槛（R-E2） ─────────────────────────────────────────────
  check('persona.collect：首次快照放行，第二次自动演化被证据门槛挡住', () => {
    const countAuto = () =>
      Number(
        handle
          .prepare("SELECT COUNT(*) AS c FROM persona_changes WHERE character_id = 'c-A' AND reason = 'auto-collect'")
          .get()?.c,
      ) || 0
    const first = persona.collect({
      characterId: 'c-A',
      userText: '谢谢，你做得很好，我很开心',
      assistantText: '谢谢你的肯定',
    })
    assert.ok(first !== null && typeof first.traits.self === 'object')
    const afterFirst = countAuto()
    assert.ok(afterFirst >= 1, `首次快照应写历史，实际 ${afterFirst}`)
    persona.collect({ characterId: 'c-A', userText: '谢谢，你做得很好，我很开心', assistantText: '谢谢你的肯定' })
    assert.equal(countAuto(), afterFirst, '门槛未生效：第二次自动演化仍写了人格历史')
  })

  // ── 5. shared_knowledge 唯一约束（R-S1） ────────────────────────────────
  check('shared_knowledge：存在 (recipient, resource) 部分唯一索引，旧索引已移除', () => {
    const row = handle
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_shared_knowledge_recipient_resource'")
      .get()
    assert.ok(row !== undefined, '缺少唯一索引')
    assert.ok(String(row.sql).includes('UNIQUE'), row.sql)
    const old = handle
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_shared_knowledge_grant_resource'")
      .get()
    assert.equal(old, undefined, '旧 (grant, resource) 唯一索引未移除')
  })

  function makeGrantForFact(fact) {
    const created = memory.accessGrantCreate(
      { recipientCharacterId: 'c-B', resourceType: 'memory_fact', resourceId: fact.id, scope: 'single_resource' },
      { sessionId: 's-A' },
    )
    assert.ok(created !== null, '授权创建失败')
    const ticket = issueApprovalTicket({ grantId: created.id, approverKind: 'user', approver: 'user:followup' })
    const approved = memory.accessGrantApprove(created.id, { sessionId: 's-A', ticket })
    assert.equal(approved?.status, 'active')
    return approved
  }

  check('shared_knowledge：同一事项重复授权只保留一条快照', () => {
    const fact = memory.upsertFact({ side: 'user', text: '同一事项可反复授权', kind: 'other', sessionId: 's-A' }).fact
    const countRows = () =>
      Number(
        handle
          .prepare(
            'SELECT COUNT(*) AS c FROM shared_knowledge WHERE recipient_character_id = ? AND source_resource_type = ? AND source_resource_id = ?',
          )
          .get('c-B', 'memory_fact', fact.id).c,
      )
    const g1 = makeGrantForFact(fact)
    const first = memory.sharedKnowledgeDeliver(g1.id, { sessionId: 's-B' })
    assert.ok(first !== null)
    const g2 = makeGrantForFact(fact)
    const second = memory.sharedKnowledgeDeliver(g2.id, { sessionId: 's-B' })
    assert.ok(second !== null)
    assert.equal(second.id, first.id, '重复授权应复用同一条共享快照')
    assert.equal(countRows(), 1, '重复授权产生了多条 shared_knowledge')
    const history = handle
      .prepare('SELECT payload, reason FROM shared_knowledge_history WHERE shared_knowledge_id = ? ORDER BY id ASC')
      .all(first.id)
    assert.ok(history.length >= 1, '重交付前没有保留共享快照历史')
    assert.ok(history.some((item) => JSON.parse(item.payload).content.includes('同一事项可反复授权')))
    // 撤销旧授权：当前快照仍由新授权支撑。
    memory.accessGrantRevoke(g1.id, { sessionId: 's-A' })
    assert.ok(memory.sharedKnowledgeGet(second.id, { sessionId: 's-B' }) !== null)
    // 撤销最后一张有效授权：共享知识 revoked。
    memory.accessGrantRevoke(g2.id, { sessionId: 's-A' })
    assert.equal(memory.sharedKnowledgeGet(second.id, { sessionId: 's-B' }), null)
    // 再次授权可以重新交付同一条快照（不新增行；同一旧 grant 仍不可复活）。
    const g3 = makeGrantForFact(fact)
    const third = memory.sharedKnowledgeDeliver(g3.id, { sessionId: 's-B' })
    assert.ok(third !== null)
    assert.equal(third.id, first.id)
    assert.equal(countRows(), 1)
  })

  check('shared_knowledge：撤销绑定的授权时回落到另一张有效授权', () => {
    const fact = memory.upsertFact({ side: 'user', text: '同时存在两张有效授权', kind: 'other', sessionId: 's-A' }).fact
    const g1 = makeGrantForFact(fact)
    const g2 = makeGrantForFact(fact)
    const shared = memory.sharedKnowledgeDeliver(g2.id, { sessionId: 's-B' })
    assert.ok(shared !== null)
    assert.equal(shared.grantId, g2.id)
    memory.accessGrantRevoke(g2.id, { sessionId: 's-A' })
    const still = memory.sharedKnowledgeGet(shared.id, { sessionId: 's-B' })
    assert.ok(still !== null, '还有 g1 有效时撤销 g2 不应收回共享')
    assert.equal(still.grantId, g1.id, '应回落到仍有效的 g1')
    memory.accessGrantRevoke(g1.id, { sessionId: 's-A' })
    assert.equal(memory.sharedKnowledgeGet(shared.id, { sessionId: 's-B' }), null)
  })

  check('shared_knowledge：接收者撤销后旧 grant 不能重新交付，只有新 grant 可以', () => {
    const fact = memory.upsertFact({ side: 'user', text: '接收者撤销后的重新交付', kind: 'other', sessionId: 's-A' }).fact
    const g1 = makeGrantForFact(fact)
    const g2 = makeGrantForFact(fact)
    const delivered = memory.sharedKnowledgeDeliver(g2.id, { sessionId: 's-B' })
    assert.ok(delivered !== null)
    assert.equal(memory.sharedKnowledgeRevoke(delivered.id, { sessionId: 's-B' }).status, 'revoked')
    assert.equal(memory.sharedKnowledgeDeliver(g1.id, { sessionId: 's-B' }), null, '旧 grant 复活了接收者已撤销的共享')
    const g3 = makeGrantForFact(fact)
    const again = memory.sharedKnowledgeDeliver(g3.id, { sessionId: 's-B' })
    assert.ok(again !== null, '撤销后新签发的 grant 应可重新交付')
    assert.equal(again.id, delivered.id)
  })

  check('shared_knowledge：不同来源角色的同名资源不合并', () => {
    assert.ok(memory.setCharacter('s-C', 'c-C') !== null)
    const recordId = 'shared-same-resource-id'
    const recordA = memory.continuityCreate(
      { recordId, title: 'A 的同名事项', domainKey: 'general_task' },
      { sessionId: 's-A' },
    )
    const recordC = memory.continuityCreate(
      { recordId, title: 'C 的同名事项', domainKey: 'general_task' },
      { sessionId: 's-C' },
    )
    assert.ok(recordA !== null && recordC !== null)
    const grantFor = (sessionId) => {
      const created = memory.accessGrantCreate(
        { recipientCharacterId: 'c-B', resourceType: 'continuity_record', resourceId: recordId },
        { sessionId },
      )
      assert.ok(created !== null)
      const ticket = issueApprovalTicket({ grantId: created.id, approverKind: 'user', approver: 'user:followup' })
      const approved = memory.accessGrantApprove(created.id, { sessionId, ticket })
      assert.equal(approved?.status, 'active')
      return approved
    }
    const sharedA = memory.sharedKnowledgeDeliver(grantFor('s-A').id, { sessionId: 's-B' })
    const sharedC = memory.sharedKnowledgeDeliver(grantFor('s-C').id, { sessionId: 's-B' })
    assert.ok(sharedA !== null && sharedC !== null)
    assert.notEqual(sharedA.id, sharedC.id, '不同 owner 的同名资源被合并')
    assert.ok(sharedA.content.includes('A 的同名事项'), sharedA.content)
    assert.ok(sharedC.content.includes('C 的同名事项'), sharedC.content)
    const count = handle
      .prepare(
        "SELECT COUNT(*) AS c FROM shared_knowledge WHERE source_resource_type = 'continuity_record' AND source_resource_id = ?",
      )
      .get(recordId)
    assert.equal(Number(count.c), 2)
  })

  // ── 6. 公共知识写入审批（R-P1） ─────────────────────────────────────────
  check('publicKnowledgePut：无票据拒绝，票据通过后写入', () => {
    const denied = memory.publicKnowledgePut({ domainKey: 'general', title: '无票据', content: '不应写入' })
    assert.equal(denied, null)
    const approval = issuePublicKnowledgeTicket({
      domainKey: 'general',
      title: '有票据',
      content: '允许写入',
      approverKind: 'user',
      approver: 'user:test',
    })
    assert.ok(approval !== null)
    const saved = memory.publicKnowledgePut(
      { domainKey: 'general', title: '有票据', content: '允许写入' },
      { approval },
    )
    assert.ok(saved !== null && saved.status === 'active')
    // 票据绑定域 + 标题：换个标题不能复用。
    const reused = memory.publicKnowledgePut(
      { domainKey: 'general', title: '另一个标题', content: 'x' },
      { approval },
    )
    assert.equal(reused, null)
    // v3.8.8（S5）：票据绑定正文——同标题换正文不能复用旧票据。
    const changedContent = memory.publicKnowledgePut(
      { domainKey: 'general', title: '有票据', content: '被改写的内容' },
      { approval },
    )
    assert.equal(changedContent, null, '同标题换正文仍能用旧票据写入')
    // 空正文不能签发（票据必须绑定一个明确的正文）。
    assert.equal(
      issuePublicKnowledgeTicket({
        domainKey: 'general',
        title: '有票据',
        approverKind: 'user',
        approver: 'user:test',
      }),
      null,
    )
  })

  // ── 7. 领域状态 / 未知域 / replace / recordType / 迁移器 ────────────────
  const domainDir = path.join(ROOT, 'domain')
  const handle2 = acquireDatabase({ dbFile: path.join(domainDir, 'brain.db'), dataDir: domainDir, log: silent })
  const registry = createDomainRegistry({ log: silent })
  const store = createContinuityStore({ db: handle2.db, log: silent, domainRegistry: registry })
  const DOMAIN = {
    domainKey: 'followup_zone',
    version: 1,
    schemaVersion: 1,
    extensionSchema: { note: { type: 'string' } },
    supportedRecordTypes: ['ticket'],
    optionalLifecycle: { states: ['blocked', 'released'], transitions: { blocked: ['released'] } },
    displayMetadata: { label: '回归域' },
  }

  check('领域附加状态：updateStatus 接受 blocked/released 并受领域迁移约束', () => {
    assert.equal(registry.register(DOMAIN).ok, true)
    const record = store.createRecord({
      characterId: 'c-A',
      recordId: 'rec-a1',
      domainKey: 'followup_zone',
      recordType: 'ticket',
      title: '回归事项',
    })
    assert.ok(record !== null && record.recordType === 'ticket')
    const blocked = store.updateStatus('rec-a1', 'blocked', { characterId: 'c-A' })
    assert.equal(blocked.ok, true, JSON.stringify(blocked))
    assert.equal(blocked.record.status, 'blocked')
    const released = store.updateStatus('rec-a1', 'released', { characterId: 'c-A' })
    assert.equal(released.ok, true)
    // 未声明的附加状态仍拒绝。
    assert.equal(store.updateStatus('rec-a1', 'triaged', { characterId: 'c-A' }).ok, false)
  })

  check('未知域只接受核心状态，不接受 fallback 域的附加状态', () => {
    const ghost = store.createRecord({
      characterId: 'c-A',
      recordId: 'rec-ghost-status',
      domainKey: 'audit_ghost',
      title: '未知域状态',
    })
    assert.ok(ghost !== null)
    assert.equal(ghost.domainKey, 'general_event')
    assert.equal(ghost.rawDomainKey, 'audit_ghost')
    const optional = store.updateStatus('rec-ghost-status', 'planned', { characterId: 'c-A' })
    assert.equal(optional.ok, false, '未知域不应接受 fallback 域的附加状态')
    assert.equal(optional.reason, 'invalid-status')
    const core = store.updateStatus('rec-ghost-status', 'active', { characterId: 'c-A' })
    assert.equal(core.ok, true, JSON.stringify(core))
  })

  check('recordType 白名单：显式非法拒绝，默认值退到白名单首项', () => {
    assert.equal(
      store.createRecord({
        characterId: 'c-A',
        recordId: 'rec-bad-type',
        domainKey: 'followup_zone',
        recordType: 'other_type',
        title: '非法类型',
      }),
      null,
    )
    const fallback = store.createRecord({
      characterId: 'c-A',
      recordId: 'rec-default-type',
      domainKey: 'followup_zone',
      title: '默认类型',
    })
    assert.equal(fallback.recordType, 'ticket')
  })

  check('未知域扩展：显式 status:valid 不能伪装', () => {
    const record = store.createRecord({ characterId: 'c-A', recordId: 'rec-unknown', title: '未知域事项' })
    const written = store.upsertExtension(
      'rec-unknown',
      { domainKey: 'ghost_zone', schemaVersion: 1, data: { anything: 1 }, status: 'valid' },
      { characterId: 'c-A' },
    )
    assert.equal(written.ok, true)
    assert.equal(written.extension.status, 'unknown-domain')
    assert.equal(written.extension.unknown, true)
    // v3.9.8（P1-03）：扩展快照更新前保留不可变历史。
    const rewritten = store.upsertExtension(
      'rec-unknown',
      { domainKey: 'ghost_zone', schemaVersion: 1, data: { anything: 2 } },
      { characterId: 'c-A' },
    )
    assert.equal(rewritten.ok, true)
    const old = handle2.db
      .prepare("SELECT data_json FROM continuity_extension_history WHERE character_id = 'c-A' AND record_id = 'rec-unknown' ORDER BY id ASC LIMIT 1")
      .get()
    assert.ok(old !== undefined && JSON.parse(old.data_json).anything === 1, '扩展更新前没有保留旧快照')
  })

  check('registry.replace：schemaVersion 不允许回退', () => {
    const upgraded = registry.register({ ...DOMAIN, version: 2, schemaVersion: 2 }, { replace: true })
    assert.equal(upgraded.ok, true)
    const regressed = registry.register({ ...DOMAIN, version: 3, schemaVersion: 1 }, { replace: true })
    assert.equal(regressed.ok, false)
    assert.equal(regressed.errors[0].code, 'schema-version-regression')
  })

  check('schema 迁移器：旧版本存量数据升级到目标版本', () => {
    // 重新建一个 v1 域，写入 v1 数据后升级到 v2 再迁移。
    const dir = path.join(ROOT, 'migrate')
    const handle3 = acquireDatabase({ dbFile: path.join(dir, 'brain.db'), dataDir: dir, log: silent })
    const registry3 = createDomainRegistry({ log: silent })
    const store3 = createContinuityStore({ db: handle3.db, log: silent, domainRegistry: registry3 })
    const V1 = {
      domainKey: 'migrate_zone',
      version: 1,
      schemaVersion: 1,
      extensionSchema: { note: { type: 'string' } },
      displayMetadata: { label: '迁移域' },
    }
    assert.equal(registry3.register(V1).ok, true)
    store3.createRecord({ characterId: 'c-A', recordId: 'rec-m1', domainKey: 'migrate_zone', title: '迁移事项' })
    const v1 = store3.upsertExtension(
      'rec-m1',
      { domainKey: 'migrate_zone', schemaVersion: 1, data: { note: 'v1' } },
      { characterId: 'c-A' },
    )
    assert.equal(v1.ok, true)
    // 领域升级到 v2（新增字段），存量数据仍是 v1。
    assert.equal(
      registry3.register(
        { ...V1, version: 2, schemaVersion: 2, extensionSchema: { note: { type: 'string' }, extra: { type: 'string' } } },
        { replace: true },
      ).ok,
      true,
    )
    const result = store3.migrateExtensions({
      characterId: 'c-A',
      domainKey: 'migrate_zone',
      toVersion: 2,
      migrate: (data) => ({ ...data, extra: 'migrated' }),
    })
    assert.equal(result.ok, true, JSON.stringify(result.errors))
    assert.equal(result.migrated, 1)
    const upgraded = store3.getExtension('rec-m1', { characterId: 'c-A' })
    assert.equal(upgraded.schemaVersion, 2)
    assert.equal(upgraded.data.extra, 'migrated')
    const migratedHistory = handle3.db
      .prepare("SELECT data_json FROM continuity_extension_history WHERE character_id = 'c-A' AND record_id = 'rec-m1' ORDER BY id ASC")
      .all()
    assert.equal(migratedHistory.length, 1, '迁移更新前没有保留旧快照')
    assert.equal(JSON.parse(migratedHistory[0].data_json).note, 'v1')
    // 迁移函数抛错：不落库、返回错误。
    assert.equal(
      registry3.register(
        { ...V1, version: 3, schemaVersion: 3, extensionSchema: { note: { type: 'string' }, extra: { type: 'string' }, third: { type: 'string' } } },
        { replace: true },
      ).ok,
      true,
    )
    const broken = store3.migrateExtensions({
      characterId: 'c-A',
      toVersion: 3,
      migrate: () => {
        throw new Error('boom')
      },
    })
    assert.equal(broken.ok, false)
    assert.equal(broken.errors[0].code, 'migrator-threw')
    assert.equal(store3.getExtension('rec-m1', { characterId: 'c-A' }).schemaVersion, 2)
    assert.equal(
      handle3.db.prepare("SELECT COUNT(*) AS c FROM continuity_extension_history WHERE character_id = 'c-A' AND record_id = 'rec-m1'").get().c,
      1,
      '失败的迁移不应写入历史',
    )
  })

  // ── 8. Composer 加载 Domain Extension（U1） ─────────────────────────────
  check('Composer：事项扩展进入 com compose 与渲染文本', () => {
    const registered = memory.domainRegistryRegister({
      domainKey: 'compose_zone',
      version: 1,
      schemaVersion: 1,
      extensionSchema: { note: { type: 'string' } },
      displayMetadata: { label: '组合域' },
    })
    assert.equal(registered.ok, true, JSON.stringify(registered.errors ?? []))
    const record = memory.continuityCreate({ title: '组合事项', domainKey: 'compose_zone' }, { sessionId: 's-A' })
    assert.ok(record !== null)
    const written = memory.continuityExtensionUpsert(
      record.recordId,
      { domainKey: 'compose_zone', schemaVersion: 1, data: { note: 'hello' } },
      { sessionId: 's-A' },
    )
    assert.equal(written.ok, true)
    const composed = memory.composeCognitiveContext({ sessionId: 's-A', recordId: record.recordId })
    assert.ok(composed !== null && composed.continuity !== null)
    assert.equal(composed.continuity.extension.domainKey, 'compose_zone')
    const text = renderCognitiveContext(composed, { maxChars: 4000 })
    assert.ok(text.includes('领域扩展'), text)
    assert.ok(text.includes('compose_zone'), text)
  })

  // ── 9. shared continuity（U2） ──────────────────────────────────────────
  check('shared continuity：事项可作为授权资源并交付短文本', () => {
    const record = memory.continuityCreate({ title: '可共享事项', domainKey: 'compose_zone' }, { sessionId: 's-A' })
    assert.ok(record !== null)
    const grant = memory.accessGrantCreate(
      {
        recipientCharacterId: 'c-B',
        resourceType: 'continuity_record',
        resourceId: record.recordId,
        scope: 'single_resource',
      },
      { sessionId: 's-A' },
    )
    assert.ok(grant !== null, 'continuity_record 授权创建失败')
    assert.equal(grant.status, 'pending')
    const ticket = issueApprovalTicket({ grantId: grant.id, approverKind: 'user', approver: 'user:test' })
    assert.ok(memory.accessGrantApprove(grant.id, { sessionId: 's-A', ticket }) !== null)
    const shared = memory.sharedKnowledgeDeliver(grant.id, { sessionId: 's-B' })
    assert.ok(shared !== null, '交付失败')
    assert.ok(shared.content.includes('可共享事项'), shared.content)
    // 接收角色能以自己身份读到，但不复制成 observation。
    const sharedList = memory.sharedKnowledgeList({ sessionId: 's-B' })
    assert.ok(sharedList.some((item) => item.id === shared.id))
    assert.equal(memory.observationList({ sessionId: 's-B' }).length, 0)
  })

  // ── 10. Episode 注册表（Phase 2） ───────────────────────────────────────
  check('Episode 注册表：实例级声明，不影响全局/其它实例', () => {
    const descriptor = registerEpisodeTypes(['case'])
    assert.deepEqual(descriptor.types, ['case'])
    assert.deepEqual(descriptor.roles, [])
    assert.equal(episodeTypes().includes('case'), false)
    const other = registerEpisodeTypes(['special'])
    assert.deepEqual(other.types, ['special'])
    assert.deepEqual(descriptor.types, ['case'], '注册表被跨实例污染')
  })

  // ── 11. v3.8.8（S9）：旧库重复 shared_knowledge 合并 ──────────────────
  check('旧库重复 shared_knowledge：升级时合并为一条并保留评估/观点引用', () => {
    const legacyDir = path.join(ROOT, 'legacy-shared')
    const legacyFile = path.join(legacyDir, 'brain.db')
    const h1 = acquireDatabase({ dbFile: legacyFile, dataDir: legacyDir, log: silent })
    // 模拟旧库语义：去掉新唯一索引，同一接收者 + 资源存在两条（两张 grant）的快照。
    h1.db.exec('DROP INDEX IF EXISTS idx_shared_knowledge_recipient_resource')
    const insertShared = h1.db.prepare(
      `INSERT INTO shared_knowledge(
         shared_knowledge_id, recipient_character_id, source_character_id, source_resource_type,
         source_resource_id, grant_id, content, provenance, received_at, status, confidence,
         revoked_at, expires_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    )
    insertShared.run(
      'shared-old-a', 'c-B', 'c-A', 'memory_fact', 'fact-legacy', 'grant-old-a', '旧快照', '{}',
      '2026-01-01T00:00:00.000Z', 'active', 0.5,
    )
    insertShared.run(
      'shared-old-b', 'c-B', 'c-A', 'memory_fact', 'fact-legacy', 'grant-old-b', '较新的快照', '{}',
      '2026-02-01T00:00:00.000Z', 'active', 0.5,
    )
    h1.db.prepare(
      `INSERT INTO shared_knowledge_assessments(
         assessment_id, shared_knowledge_id, recipient_character_id, assessment, confidence, note, created_at, updated_at)
       VALUES('assess-old-a', 'shared-old-a', 'c-B', 'accepted', 0.7, '旧评估', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
    ).run()
    // v3.9.18（P1-03）：保留行上更旧的评估会在合并时被淘汰，必须先留审计副本。
    h1.db.prepare(
      `INSERT INTO shared_knowledge_assessments(
         assessment_id, shared_knowledge_id, recipient_character_id, assessment, confidence, note, created_at, updated_at)
       VALUES('assess-keep-b', 'shared-old-b', 'c-B', 'uncertain', 0.4, '更旧评估', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run()
    h1.db.prepare(
      `INSERT INTO beliefs(
         id, character_id, subject_type, subject_id, proposition, confidence, status, evidence_refs,
         source_type, shared_knowledge_id, source_turn_id, created_at, updated_at)
       VALUES('belief-old-a', 'c-B', 'shared_knowledge', 'shared-old-a', '旧观点', 0.6, 'active',
         ?, 'shared_knowledge', 'shared-old-a', NULL, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
    ).run(JSON.stringify(['shared-old-a', 'evidence-x']))
    h1.db.prepare(
      `INSERT INTO belief_changes(id, belief_id, character_id, change_type, evidence_refs, at)
       VALUES('bchg-old-a', 'belief-old-a', 'c-B', 'created', ?, '2026-01-02T00:00:00.000Z')`,
    ).run(JSON.stringify(['shared-old-a']))
    h1.release()

    const h2 = acquireDatabase({ dbFile: legacyFile, dataDir: legacyDir, log: silent })
    const rows = h2.db
      .prepare(
        "SELECT * FROM shared_knowledge WHERE recipient_character_id = 'c-B' AND source_resource_type = 'memory_fact' AND source_resource_id = 'fact-legacy'",
      )
      .all()
    assert.equal(rows.length, 1, '重复快照未合并')
    assert.equal(rows[0].shared_knowledge_id, 'shared-old-b', '应保留仍有效且更新的快照')
    const belief = h2.db.prepare("SELECT * FROM beliefs WHERE id = 'belief-old-a'").get()
    assert.equal(belief.shared_knowledge_id, 'shared-old-b')
    assert.equal(belief.subject_id, 'shared-old-b', '共享观点 subject_id 仍指向已删除的旧快照')
    assert.deepEqual(JSON.parse(belief.evidence_refs), ['shared-old-b', 'evidence-x'])
    const change = h2.db.prepare("SELECT * FROM belief_changes WHERE id = 'bchg-old-a'").get()
    assert.deepEqual(JSON.parse(change.evidence_refs), ['shared-old-b'])
    const assessment = h2.db.prepare("SELECT * FROM shared_knowledge_assessments WHERE assessment_id = 'assess-old-a'").get()
    assert.equal(assessment.shared_knowledge_id, 'shared-old-b', '评估未迁移到保留行')
    const droppedAssessment = h2.db
      .prepare(
        "SELECT payload FROM memory_quarantine WHERE source_table = 'shared_knowledge_assessments' AND source_id = 'assess-keep-b' AND reason = 'shared-assessment-superseded'",
      )
      .get()
    assert.ok(droppedAssessment !== undefined, '被淘汰的旧评估没有保留审计副本')
    assert.equal(JSON.parse(droppedAssessment.payload).note, '更旧评估')
    const archived = h2.db
      .prepare("SELECT payload FROM memory_quarantine WHERE source_table = 'shared_knowledge' AND source_id = 'shared-old-a' AND reason = 'shared-knowledge-merged'")
      .get()
    assert.ok(archived !== undefined, '被合并的旧共享快照没有保留审计副本')
    assert.ok(JSON.parse(archived.payload).content.includes('旧快照'))
    const indexes = h2.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'shared_knowledge'")
      .all()
      .map((item) => item.name)
    assert.ok(indexes.includes('idx_shared_knowledge_recipient_resource'))
    assert.equal(indexes.includes('idx_shared_knowledge_grant_resource'), false)
    h2.release()
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
