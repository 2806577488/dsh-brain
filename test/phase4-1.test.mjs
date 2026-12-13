/**
 * Phase 4.1 回归：通用事项连续性（Continuity Record）。
 *
 * 覆盖：创建/取回、状态机（含 re-open）、实体关联、Episode 关联、多事项并行、
 * 角色隔离、sourceTurnId 幂等（摘要不覆盖原始记录）、timeline 顺序、事项关系、受控降级。
 *
 *   node test/phase4-1.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { acquireDatabase, closeAllDatabases } from '../src/db.js'
import { createContinuityStore } from '../src/continuity.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase4-1-'))
const startedAt = Date.now()

try {
  const handle = acquireDatabase({ dbFile: path.join(ROOT, 'brain.db'), dataDir: ROOT })
  const db = handle.db

  // 可控时钟：每写一次事件至少推进 1s，保证 timeline 的 at 单调、顺序可断言。
  let clock = Date.UTC(2026, 11, 14, 0, 0, 0)
  const tick = () => new Date((clock += 1000)).toISOString()
  const logs = []
  const store = createContinuityStore({
    db,
    log: (event, data) => logs.push({ event, data }),
    now: tick,
  })

  let entitySeq = 0
  /** 直接在 Phase 2 的 entities 表建对象（本模块只引用 id，不复制正文字段）。 */
  const createEntity = (characterId, name, kind = 'project') => {
    const id = `ent-${characterId}-${(entitySeq += 1)}`
    db.prepare(
      `INSERT INTO entities(id, kind, name, aliases, attrs, source, session_id, character_id, status, merged_into, created_at, updated_at)
       VALUES(?, ?, ?, '', '{}', 'rule', NULL, ?, 'active', NULL, ?, ?)`,
    ).run(id, kind, name, characterId, tick(), tick())
    return id
  }
  let episodeSeq = 0
  /** 直接在 Phase 2 的 episodes 表建经历（本模块只引用 id，不复制正文）。 */
  const createEpisode = (characterId, title) => {
    const id = `ep-${characterId}-${(episodeSeq += 1)}`
    db.prepare(
      `INSERT INTO episodes(id, character_id, episode_type, title, summary, started_at, ended_at, status,
                            source_session_id, source_turn_id, confidence, created_at, updated_at)
       VALUES(?, ?, 'event', ?, '', ?, NULL, 'captured', NULL, NULL, 0.5, ?, ?)`,
    ).run(id, characterId, title, tick(), tick(), tick())
    return id
  }

  // 1. 创建 / 取回 ------------------------------------------------------------
  const record = store.createRecord({
    characterId: 'c-A',
    domainKey: 'software_project',
    recordType: 'project',
    title: 'DSH Brain Phase 4 连续性',
    description: '实现 Continuity Record 模块',
    summary: '摘要 v1',
    priority: 2,
    startedAt: '2026-12-01T00:00:00.000Z',
    dueAt: '2026-12-31T00:00:00.000Z',
    sourceSessionId: 's1',
    sourceTurnId: 'turn-create-1',
  })

  check('创建 / 取回：字段完整、record_id 稳定、缺角色或空标题 fail-closed', () => {
    assert.equal(typeof record.recordId, 'string')
    assert.equal(record.recordId.startsWith('cr-'), true, '未显式给 record_id 时应生成稳定前缀 id')
    assert.equal(record.characterId, 'c-A')
    assert.equal(record.domainKey, 'software_project')
    assert.equal(record.recordType, 'project')
    assert.equal(record.status, 'candidate')
    assert.equal(record.priority, 2)
    assert.equal(record.version, 1)
    assert.equal(record.startedAt, '2026-12-01T00:00:00.000Z')
    assert.equal(record.dueAt, '2026-12-31T00:00:00.000Z')
    assert.equal(record.completedAt, null)
    assert.equal(record.sourceTurnId, 'turn-create-1')

    const fetched = store.getRecord(record.recordId, { characterId: 'c-A' })
    assert.equal(fetched.recordId, record.recordId)
    assert.equal(fetched.title, 'DSH Brain Phase 4 连续性')
    assert.equal(fetched.description, '实现 Continuity Record 模块')

    // fail-closed：没有角色边界读不到，也不能写。
    assert.equal(store.getRecord(record.recordId, { characterId: '' }), null)
    assert.equal(store.getRecord(record.recordId, {}), null)
    assert.equal(store.createRecord({ characterId: '', title: '无角色' }), null)
    assert.equal(store.createRecord({ characterId: 'c-A', title: '' }), null)
    assert.equal(store.listRecords({ characterId: '' }).length, 0)
  })

  // 2. 状态流转 --------------------------------------------------------------
  const life = store.createRecord({
    characterId: 'c-A',
    recordId: 'cr-life',
    domainKey: 'general_task',
    title: '状态机测试',
  })

  check('状态流转：candidate→active→paused→completed→archived 可 re-open，非法迁移被拒', () => {
    // candidate → active
    let step = store.updateStatus('cr-life', 'active', { characterId: 'c-A', reason: '开始' })
    assert.equal(step.ok, true)
    assert.equal(step.changed, true)
    assert.equal(step.record.status, 'active')
    assert.equal(step.record.version, 2)

    // 非法迁移：active 不能回 candidate
    step = store.updateStatus('cr-life', 'candidate', { characterId: 'c-A' })
    assert.equal(step.ok, false)
    assert.equal(step.reason, 'invalid-transition')
    assert.equal(step.from, 'active')
    assert.equal(step.to, 'candidate')

    // 同状态 no-op：不写历史、不涨版本
    step = store.updateStatus('cr-life', 'active', { characterId: 'c-A' })
    assert.equal(step.ok, true)
    assert.equal(step.changed, false)
    assert.equal(store.getRecord('cr-life', { characterId: 'c-A' }).version, 2)

    // active → paused → active
    store.updateStatus('cr-life', 'paused', { characterId: 'c-A', reason: '等外部输入' })
    store.updateStatus('cr-life', 'active', { characterId: 'c-A', reason: '恢复' })

    // active → completed：写 completed_at
    step = store.updateStatus('cr-life', 'completed', { characterId: 'c-A', reason: '完成' })
    assert.equal(step.record.status, 'completed')
    assert.equal(typeof step.record.completedAt, 'string')

    // completed → active（re-open）：清空 completed_at，历史保留
    step = store.updateStatus('cr-life', 'active', { characterId: 'c-A', reason: '重新开启' })
    assert.equal(step.record.status, 'active')
    assert.equal(step.record.completedAt, null)

    // active → completed → archived：归档必须保留 completed_at（§3 持久事实，P4-04）
    store.updateStatus('cr-life', 'completed', { characterId: 'c-A' })
    const archived = store.updateStatus('cr-life', 'archived', { characterId: 'c-A' })
    assert.equal(archived.record.status, 'archived')
    assert.equal(typeof archived.record.completedAt, 'string', '归档不得清空 completed_at')

    // archived → active（re-open）：清空 completed_at，历史保留
    step = store.updateStatus('cr-life', 'active', { characterId: 'c-A', reason: '归档后重开' })
    assert.equal(step.record.status, 'active')
    assert.equal(step.record.completedAt, null, 're-open 才清空 completed_at')

    // 非法状态值 / 不存在的记录
    assert.equal(store.updateStatus('cr-life', 'deleted', { characterId: 'c-A' }).reason, 'invalid-status')
    assert.equal(store.updateStatus('cr-missing', 'active', { characterId: 'c-A' }).reason, 'not-found')

    // 每次真实迁移都写 timeline（created 之外 8 次状态变化）
    const statusEvents = store
      .listTimeline('cr-life', { characterId: 'c-A' })
      .filter((event) => event.eventType === 'status_changed')
    assert.equal(statusEvents.length, 8)
    assert.equal(statusEvents[0].refType, 'status')
    assert.equal(statusEvents[0].refId, 'active')
    assert.equal(life.recordId, 'cr-life')
  })

  // 3. 实体关联 --------------------------------------------------------------
  const projectEntity = createEntity('c-A', 'DSH Brain', 'project')
  const foreignEntity = createEntity('c-B', 'B 的项目', 'project')

  check('实体关联：只引用 id、幂等、跨角色实体与缺记录都拒绝', () => {
    assert.equal(store.linkEntity('cr-life', projectEntity, { characterId: 'c-A', role: 'subject' }), true)
    assert.equal(store.linkEntity('cr-life', projectEntity, { characterId: 'c-A' }), false, '重复关联应幂等')
    assert.equal(store.linkEntity('cr-life', foreignEntity, { characterId: 'c-A' }), false, 'B 的实体不能被 A 关联')
    assert.equal(store.linkEntity('cr-life', projectEntity, { characterId: 'c-B' }), false, 'B 看不到 A 的记录')
    assert.equal(store.linkEntity('cr-missing', projectEntity, { characterId: 'c-A' }), false)

    const links = store.listEntities('cr-life', { characterId: 'c-A' })
    assert.equal(links.length, 1)
    assert.equal(links[0].entityId, projectEntity)
    assert.equal(links[0].role, 'subject')
    // 只存 id：实体正文仍在 entities 表，不被复制进 continuity 表。
    const entityCount = Number(db.prepare('SELECT COUNT(*) AS c FROM continuity_record_entities').get().c)
    assert.equal(entityCount >= 1, true)
    assert.deepEqual(store.listEntities('cr-life', { characterId: 'c-B' }), [])
  })

  // 4. Episode 关联 -----------------------------------------------------------
  const episodeA = createEpisode('c-A', '第一次实现连续性模块')
  const episodeB = createEpisode('c-B', 'B 的经历')

  check('Episode 关联：只引用 id、幂等、跨角色 Episode 拒绝', () => {
    assert.equal(store.linkEpisode('cr-life', episodeA, { characterId: 'c-A', linkType: 'evidence' }), true)
    assert.equal(store.linkEpisode('cr-life', episodeA, { characterId: 'c-A' }), false, '重复关联应幂等')
    assert.equal(store.linkEpisode('cr-life', episodeB, { characterId: 'c-A' }), false, 'B 的 Episode 不能被 A 关联')
    assert.equal(store.linkEpisode('cr-life', 'ep-missing', { characterId: 'c-A' }), false)

    const links = store.listEpisodes('cr-life', { characterId: 'c-A' })
    assert.equal(links.length, 1)
    assert.equal(links[0].episodeId, episodeA)
    assert.equal(links[0].linkType, 'evidence')
    assert.deepEqual(store.listEpisodes('cr-life', { characterId: 'c-B' }), [])
  })

  // 5. 多事项并行 ------------------------------------------------------------
  const parallelProject = store.createRecord({
    characterId: 'c-A',
    recordId: 'cr-p',
    domainKey: 'software_project',
    title: '项目 P',
    sourceTurnId: 'turn-p-1',
  })
  const parallelTask = store.createRecord({
    characterId: 'c-A',
    recordId: 'cr-t',
    domainKey: 'general_task',
    title: '任务 T',
    sourceTurnId: 'turn-t-1',
  })
  store.linkEntity('cr-p', projectEntity, { characterId: 'c-A', role: 'subject' })

  check('多事项并行：各自 timeline / 关联互不串线，listRecords 都返回', () => {
    assert.equal(parallelProject.recordId, 'cr-p')
    assert.equal(parallelTask.recordId, 'cr-t')
    assert.equal(store.listEntities('cr-p', { characterId: 'c-A' }).length, 1)
    assert.deepEqual(store.listEntities('cr-t', { characterId: 'c-A' }), [])

    const projectEvents = store.listTimeline('cr-p', { characterId: 'c-A' }).map((event) => event.eventType)
    const taskEvents = store.listTimeline('cr-t', { characterId: 'c-A' }).map((event) => event.eventType)
    assert.deepEqual(projectEvents, ['created', 'entity_linked'])
    assert.deepEqual(taskEvents, ['created'])

    const all = store
      .listRecords({ characterId: 'c-A', limit: 100 })
      .map((item) => item.recordId)
    assert.equal(all.includes('cr-p'), true)
    assert.equal(all.includes('cr-t'), true)
    // domain 过滤：命中本域事项，不漏入其它域（cr-life 是更早建的 general_task 事项）。
    const taskRecords = store
      .listRecords({ characterId: 'c-A', domainKey: 'general_task', limit: 100 })
      .map((item) => item.recordId)
    assert.equal(taskRecords.includes('cr-t'), true)
    assert.equal(taskRecords.includes('cr-life'), true)
    assert.equal(taskRecords.includes('cr-p'), false)
  })

  // 6. 角色隔离 --------------------------------------------------------------
  const foreignRecord = store.createRecord({
    characterId: 'c-B',
    recordId: 'cr-b',
    domainKey: 'personal_goal',
    title: 'B 的事项',
    sourceTurnId: 'turn-b-1',
  })

  check('角色隔离：A 读不到 B 的 Record / 关联 / 时间线，同名 record_id 各归其主', () => {
    assert.equal(foreignRecord.recordId, 'cr-b')
    assert.equal(store.getRecord('cr-b', { characterId: 'c-A' }), null)
    assert.equal(store.getRecord('cr-life', { characterId: 'c-B' }), null)
    assert.equal(
      store.listRecords({ characterId: 'c-B', limit: 100 }).some((item) => item.recordId === 'cr-life'),
      false,
    )
    assert.equal(store.updateStatus('cr-life', 'archived', { characterId: 'c-B' }).ok, false)
    assert.deepEqual(store.listTimeline('cr-life', { characterId: 'c-B' }), [])
    assert.equal(store.addRelation('cr-life', 'cr-b', { characterId: 'c-B' }), null)
    assert.equal(store.addTimelineEvent('cr-life', { characterId: 'c-B', summary: '越权事件' }), null)

    // 同一个 record_id 在不同角色空间内可以各自存在（角色内唯一，不是全局唯一）。
    const sameIdInB = store.createRecord({ characterId: 'c-B', recordId: 'cr-t', title: 'B 的同名 id' })
    assert.equal(sameIdInB.recordId, 'cr-t')
    assert.equal(store.getRecord('cr-t', { characterId: 'c-A' }).title, '任务 T')
    assert.equal(store.getRecord('cr-t', { characterId: 'c-B' }).title, 'B 的同名 id')
  })

  // 7. sourceTurnId 幂等 + 摘要不覆盖 ---------------------------------------
  check('sourceTurnId 幂等：重放同一轮返回既有记录，title/description/summary 不被覆盖', () => {
    const first = store.createRecord({
      characterId: 'c-A',
      recordId: 'cr-idem',
      title: '原始标题',
      description: '原始描述',
      summary: '原摘要',
      sourceTurnId: 'turn-idem-1',
    })
    assert.equal(first.recordId, 'cr-idem')

    const replay = store.createRecord({
      characterId: 'c-A',
      recordId: 'cr-idem-2',
      title: '原始标题',
      description: '重放描述',
      summary: '重放摘要',
      sourceTurnId: 'turn-idem-1',
    })
    assert.equal(replay.recordId, 'cr-idem', '同一来源轮次必须返回既有记录')
    assert.equal(replay.title, '原始标题')
    assert.equal(replay.description, '原始描述')
    assert.equal(replay.summary, '原摘要', '摘要为派生数据，重放不得覆盖原始记录')
    assert.equal(store.getRecord('cr-idem-2', { characterId: 'c-A' }), null, '不能偷偷建第二条')

    const createdEvents = store
      .listTimeline('cr-idem', { characterId: 'c-A' })
      .filter((event) => event.eventType === 'created')
    assert.equal(createdEvents.length, 1, '时间线不应因重放出现重复 created')

    // 不同来源轮次可以创建不同事项
    const another = store.createRecord({ characterId: 'c-A', title: '另一轮的事项', sourceTurnId: 'turn-idem-2' })
    assert.notEqual(another.recordId, first.recordId)

    // 同一轮次重复 link 也不重复写时间线
    store.linkEntity('cr-idem', projectEntity, { characterId: 'c-A' })
    store.linkEntity('cr-idem', projectEntity, { characterId: 'c-A' })
    const linkEvents = store
      .listTimeline('cr-idem', { characterId: 'c-A' })
      .filter((event) => event.eventType === 'entity_linked')
    assert.equal(linkEvents.length, 1)
  })

  // 8. timeline 顺序 ---------------------------------------------------------
  const ordered = store.createRecord({ characterId: 'c-A', recordId: 'cr-order', title: '顺序测试' })
  store.updateStatus('cr-order', 'active', { characterId: 'c-A', reason: '开工' })
  store.linkEntity('cr-order', projectEntity, { characterId: 'c-A' })
  store.addTimelineEvent('cr-order', {
    characterId: 'c-A',
    eventType: 'note',
    summary: '补充说明',
    refType: 'note',
    refId: 'note-1',
  })
  store.updateStatus('cr-order', 'completed', { characterId: 'c-A' })

  check('timeline 顺序：按 at 升序、只存引用不复制正文、可限制条数', () => {
    assert.equal(ordered.recordId, 'cr-order')
    const events = store.listTimeline('cr-order', { characterId: 'c-A' })
    assert.deepEqual(
      events.map((event) => event.eventType),
      ['created', 'status_changed', 'entity_linked', 'note', 'status_changed'],
    )
    for (let index = 1; index < events.length; index += 1) {
      assert.equal(events[index].at >= events[index - 1].at, true, '时间线必须单调不减')
    }
    // 引用型事件只带 id，不带实体/经历正文。
    assert.equal(events[1].refType, 'status')
    assert.equal(events[1].refId, 'active')
    assert.equal(events[2].refType, 'entity')
    assert.equal(events[2].refId, projectEntity)
    assert.equal(events[3].refType, 'note')
    assert.equal(events[3].refId, 'note-1')
    assert.equal(events[0].refType, null)

    // limit 生效，且取的是最早若干条
    const limited = store.listTimeline('cr-order', { characterId: 'c-A', limit: 2 })
    assert.equal(limited.length, 2)
    assert.equal(limited[0].eventType, 'created')
  })

  // 9. 事项关系 --------------------------------------------------------------
  check('事项关系：幂等、禁止自关联、跨角色不可见，旧关系不删除', () => {
    const relation = store.addRelation('cr-p', 'cr-t', {
      characterId: 'c-A',
      relationType: 'blocks',
      confidence: 0.9,
      note: 'P 阻塞 T',
    })
    assert.equal(relation.relationType, 'blocks')
    assert.equal(relation.fromRecordId, 'cr-p')
    assert.equal(relation.toRecordId, 'cr-t')

    const replay = store.addRelation('cr-p', 'cr-t', { characterId: 'c-A', relationType: 'blocks' })
    assert.equal(replay.relationId, relation.relationId, '同类型关系应幂等复用')

    // 不同类型是另一条关系（旧关系不删除、不覆盖）
    const second = store.addRelation('cr-p', 'cr-t', { characterId: 'c-A', relationType: 'depends_on' })
    assert.notEqual(second.relationId, relation.relationId)
    assert.equal(store.listRelations('cr-p', { characterId: 'c-A' }).length, 2)

    assert.equal(store.addRelation('cr-p', 'cr-p', { characterId: 'c-A' }), null, '禁止自关联')
    assert.equal(store.addRelation('cr-p', 'cr-life', { characterId: 'c-B' }), null, '跨角色记录不可见')
    assert.equal(store.addRelation('cr-p', 'cr-missing', { characterId: 'c-A' }), null)
    assert.deepEqual(store.listRelations('cr-p', { characterId: 'c-B' }), [])

    // 关系写入 from 侧时间线（索引视图，只引用记录 id）
    const relationEvent = store
      .listTimeline('cr-p', { characterId: 'c-A' })
      .find((event) => event.eventType === 'relation_added')
    assert.equal(relationEvent.refType, 'record')
    assert.equal(relationEvent.refId, 'cr-t')
  })

  // 10. 受控降级 -------------------------------------------------------------
  check('受控降级：未知 domain / 非法 status 走默认值，不抛错、不破坏核心写入', () => {
    const unknown = store.createRecord({
      characterId: 'c-A',
      recordId: 'cr-unknown-domain',
      domainKey: 'healthcare_xyz',
      title: '未知领域事项',
      status: 'deleted',
    })
    assert.equal(unknown.domainKey, 'general_event')
    // v3.5.2（P4-08）：降级不改原始证据，原值保留在 rawDomainKey。
    assert.equal(unknown.rawDomainKey, 'healthcare_xyz')
    assert.equal(store.getRecord('cr-unknown-domain', { characterId: 'c-A' }).rawDomainKey, 'healthcare_xyz')
    assert.equal(unknown.status, 'candidate')
    assert.equal(
      logs.some((entry) => entry.event === 'continuity-domain-unknown'),
      true,
      '未知领域应留下降级日志',
    )

    // 时间线自定义事件的非法类型/空摘要也不抛错
    const event = store.addTimelineEvent('cr-unknown-domain', {
      characterId: 'c-A',
      eventType: '',
      summary: '',
    })
    assert.equal(event.eventType, 'note')

    // 表结构齐备（全部带 character_id）
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'continuity%'")
      .all()
      .map((row) => row.name)
      .sort()
    assert.deepEqual(tables, [
      'continuity_actions',
      'continuity_artifacts',
      'continuity_decisions',
      'continuity_knowledge',
      'continuity_record_entities',
      'continuity_record_episodes',
      'continuity_records',
      'continuity_relations',
      'continuity_timeline',
    ])
    for (const table of tables) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
      assert.equal(columns.includes('character_id'), true, `${table} 缺少 character_id`)
    }
    // Phase 4.2 的 4 张表必须同时带 source_turn_id（幂等键）与角色边界。
    for (const table of ['continuity_knowledge', 'continuity_decisions', 'continuity_actions', 'continuity_artifacts']) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
      assert.equal(columns.includes('source_turn_id'), true, `${table} 缺少 source_turn_id`)
    }
    // 不复制 Phase 2/3 正文：关联表只有 id 与元数据。
    const entityColumns = db
      .prepare('PRAGMA table_info(continuity_record_entities)')
      .all()
      .map((row) => row.name)
      .sort()
    assert.deepEqual(entityColumns, [
      'character_id',
      'confidence',
      'created_at',
      'entity_id',
      'record_id',
      'relation_role',
      'source',
    ])

    // 重复创建 store 幂等（DDL 全部 IF NOT EXISTS；插件重启/多模块共享同一连接时不炸）。
    const storeAgain = createContinuityStore({ db, log: () => {}, now: tick })
    assert.equal(storeAgain.getRecord('cr-life', { characterId: 'c-A' }).recordId, 'cr-life')
    assert.equal(storeAgain.listTimeline('cr-order', { characterId: 'c-A' }).length, 5)
  })

  // 11. 时间线审计：actor / sourceTurnId -------------------------------------
  const auditedRecord = store.createRecord({ characterId: 'c-A', recordId: 'cr-audit', title: '审计事项' })

  check('时间线审计：状态/关联事件记录方法参数传入的 actor 与 sourceTurnId', () => {
    assert.equal(auditedRecord.recordId, 'cr-audit')
    store.updateStatus('cr-audit', 'active', {
      characterId: 'c-A',
      actor: 'user',
      sourceTurnId: 'turn-audit-1',
      reason: '开始',
    })
    store.linkEntity('cr-audit', projectEntity, {
      characterId: 'c-A',
      actor: 'llm',
      sourceTurnId: 'turn-audit-2',
    })
    store.addTimelineEvent('cr-audit', {
      characterId: 'c-A',
      eventType: 'note',
      summary: '补充说明',
      actor: 'user',
      sourceTurnId: 'turn-audit-3',
    })

    const events = store.listTimeline('cr-audit', { characterId: 'c-A' })
    const statusEvent = events.find((event) => event.eventType === 'status_changed')
    assert.equal(statusEvent.actor, 'user')
    assert.equal(statusEvent.sourceTurnId, 'turn-audit-1')
    const linkEvent = events.find((event) => event.eventType === 'entity_linked')
    assert.equal(linkEvent.actor, 'llm')
    assert.equal(linkEvent.sourceTurnId, 'turn-audit-2')
    const noteEvent = events.find((event) => event.eventType === 'note')
    assert.equal(noteEvent.actor, 'user')
    assert.equal(noteEvent.sourceTurnId, 'turn-audit-3')

    // 同一轮次 + 同一引用重放不重复写时间线。
    const firstRefNote = store.addTimelineEvent('cr-audit', {
      characterId: 'c-A',
      eventType: 'note',
      summary: '引用事件',
      refType: 'note',
      refId: 'note-9',
      actor: 'user',
      sourceTurnId: 'turn-audit-4',
    })
    const replayRefNote = store.addTimelineEvent('cr-audit', {
      characterId: 'c-A',
      eventType: 'note',
      summary: '重复重放',
      refType: 'note',
      refId: 'note-9',
      actor: 'user',
      sourceTurnId: 'turn-audit-4',
    })
    assert.equal(replayRefNote.eventId, firstRefNote.eventId)
  })

  // 12. updateSummary（摘要重建）--------------------------------------------
  const summaryTarget = store.createRecord({
    characterId: 'c-A',
    recordId: 'cr-sum',
    title: '摘要重建',
    description: '原始描述',
    summary: '旧摘要',
  })

  check('updateSummary：版本递增、expectedVersion 冲突、原始记录不被覆盖、角色 fail-closed', () => {
    const baseVersion = summaryTarget.version
    const updated = store.updateSummary('cr-sum', '新摘要', {
      characterId: 'c-A',
      expectedVersion: baseVersion,
      reason: '重建',
      actor: 'user',
      sourceTurnId: 'turn-sum-1',
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.changed, true)
    assert.equal(updated.record.summary, '新摘要')
    assert.equal(updated.record.version, baseVersion + 1)
    assert.equal(updated.previousSummary, '旧摘要')
    // 原始记录（title / description / created_at）不被覆盖。
    assert.equal(updated.record.title, '摘要重建')
    assert.equal(updated.record.description, '原始描述')
    assert.equal(updated.record.createdAt, summaryTarget.createdAt)

    // 乐观并发：版本不一致拒绝。
    const conflict = store.updateSummary('cr-sum', '冲突摘要', { characterId: 'c-A', expectedVersion: baseVersion })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.reason, 'version-conflict')
    assert.equal(conflict.actualVersion, baseVersion + 1)
    assert.equal(store.getRecord('cr-sum', { characterId: 'c-A' }).summary, '新摘要')

    // 同摘要 no-op：不涨版本、不写事件。
    const noop = store.updateSummary('cr-sum', '新摘要', { characterId: 'c-A' })
    assert.equal(noop.ok, true)
    assert.equal(noop.changed, false)
    assert.equal(store.getRecord('cr-sum', { characterId: 'c-A' }).version, baseVersion + 1)

    const summaryEvents = store
      .listTimeline('cr-sum', { characterId: 'c-A' })
      .filter((event) => event.eventType === 'summary_updated')
    assert.equal(summaryEvents.length, 1)
    assert.equal(summaryEvents[0].refType, 'summary')
    assert.equal(summaryEvents[0].actor, 'user')
    assert.equal(summaryEvents[0].sourceTurnId, 'turn-sum-1')

    // 角色边界：跨角色 / 缺角色 / 缺记录都拒绝。
    assert.equal(store.updateSummary('cr-sum', '越权摘要', { characterId: 'c-B' }).reason, 'not-found')
    assert.equal(store.updateSummary('cr-sum', '越权摘要', { characterId: '' }).reason, 'missing-character')
    assert.equal(store.updateSummary('cr-missing', 'x', { characterId: 'c-A' }).reason, 'not-found')
  })

  // 13. Relation 查询暴露（方向 / 过滤）-------------------------------------
  check('relation 查询暴露：方向 outgoing/incoming、类型过滤、被指向侧有索引事件', () => {
    const outbound = store.listRelations('cr-p', { characterId: 'c-A' })
    assert.equal(outbound.length, 2)
    assert.equal(
      outbound.every((relation) => relation.direction === 'outgoing'),
      true,
    )

    const inbound = store.listRelations('cr-t', { characterId: 'c-A' })
    assert.equal(inbound.length, 2)
    assert.equal(
      inbound.every((relation) => relation.direction === 'incoming'),
      true,
    )
    assert.deepEqual(
      inbound.map((relation) => relation.relationType).sort(),
      ['blocks', 'depends_on'],
    )

    assert.equal(store.listRelations('cr-p', { characterId: 'c-A', relationType: 'blocks' }).length, 1)
    assert.equal(store.listRelations('cr-t', { characterId: 'c-A', relationType: 'nope' }).length, 0)
    assert.deepEqual(store.listRelations('cr-t', { characterId: 'c-B' }), [])

    // 被指向侧也有索引事件（方向区分，只引用 id）。
    const received = store
      .listTimeline('cr-t', { characterId: 'c-A' })
      .filter((event) => event.eventType === 'relation_received')
    assert.equal(received.length, 2)
    assert.equal(
      received.every((event) => event.refType === 'record' && event.refId === 'cr-p'),
      true,
    )
  })

  // 14. recordType 透传 ------------------------------------------------------
  check('recordType：从 create 透传入库、可被 listRecords 过滤、不串类型', () => {
    const typed = store.createRecord({
      characterId: 'c-A',
      recordId: 'cr-typed',
      recordType: 'incident',
      title: '类型透传事项',
    })
    assert.equal(typed.recordType, 'incident')
    assert.equal(store.getRecord('cr-typed', { characterId: 'c-A' }).recordType, 'incident')

    const filtered = store.listRecords({ characterId: 'c-A', recordType: 'incident', limit: 100 })
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0].recordId, 'cr-typed')
    assert.equal(store.listRecords({ characterId: 'c-A', recordType: '绝对不存在的类型' }).length, 0)
    // 默认类型不受影响。
    assert.equal(store.getRecord('cr-life', { characterId: 'c-A' }).recordType, 'topic')
  })
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\nphase4-1: ${passed} passed in ${Date.now() - startedAt} ms`)
