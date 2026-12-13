/**
 * Phase 4.4 回归：Continuity Record Resolver（事项识别）。
 *
 * 覆盖：显式 record_id / 显式标题 / 实体关联 / Episode 关联 / 无证据不绑定最近记录 /
 * 双候选歧义 / 多事项 / 角色隔离与缺角色 / 确定性且只读 / 生命周期过滤 / 鸭子类型兼容 store。
 *
 *   node test/phase4-resolver.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { acquireDatabase, closeAllDatabases } from '../src/db.js'
import { createContinuityStore } from '../src/continuity.js'
import { createContinuityResolver, RESOLVER_STATUSES } from '../src/continuity-resolver.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase4-resolver-'))
const startedAt = Date.now()

try {
  const handle = acquireDatabase({ dbFile: path.join(ROOT, 'brain.db'), dataDir: ROOT })
  const db = handle.db

  // 可控时钟：写入顺序即时间顺序，用来验证「不按最近活动推断事项」。
  let clock = Date.UTC(2026, 11, 14, 0, 0, 0)
  const tick = () => new Date((clock += 1000)).toISOString()
  const store = createContinuityStore({ db, log: () => {}, now: tick })
  const resolver = createContinuityResolver({ continuity: store })

  let entitySeq = 0
  const createEntity = (characterId, name, kind = 'project') => {
    const id = `ent-${characterId}-${(entitySeq += 1)}`
    db.prepare(
      `INSERT INTO entities(id, kind, name, aliases, attrs, source, session_id, character_id, status, merged_into, created_at, updated_at)
       VALUES(?, ?, ?, '', '{}', 'rule', NULL, ?, 'active', NULL, ?, ?)`,
    ).run(id, kind, name, characterId, tick(), tick())
    return id
  }
  let episodeSeq = 0
  const createEpisode = (characterId, title) => {
    const id = `ep-${characterId}-${(episodeSeq += 1)}`
    db.prepare(
      `INSERT INTO episodes(id, character_id, episode_type, title, summary, started_at, ended_at, status,
                            source_session_id, source_turn_id, confidence, created_at, updated_at)
       VALUES(?, ?, 'event', ?, '', ?, NULL, 'captured', NULL, NULL, 0.5, ?, ?)`,
    ).run(id, characterId, title, tick(), tick(), tick())
    return id
  }
  const mkRecord = (characterId, recordId, title, extra = {}) =>
    store.createRecord({ characterId, recordId, title, ...extra })
  const rowCount = (table) => Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c)

  // 0. 状态枚举 --------------------------------------------------------------
  check('状态枚举：Covered 7 个 Resolver 输出状态，纯函数工厂可重复创建', () => {
    assert.deepEqual([...RESOLVER_STATUSES], [
      'matched',
      'new_record',
      'candidate',
      'ambiguous',
      'multi_related',
      'unrelated',
      'unresolved',
    ])
    // 两个实例互不共享状态：空库时「无关」也不会编造记录。
    const second = createContinuityResolver({ continuity: store })
    assert.deepEqual(second.resolve({ characterId: 'c-title', text: '今天天气不错' }), {
      status: 'unrelated',
      matches: [],
      reason: 'no-existing-record',
    })
  })

  // 1. 显式 record_id --------------------------------------------------------
  const mainRecord = mkRecord('c-title', 'cr-main', 'DSH Brain Phase 4 连续性', {
    domainKey: 'software_project',
    recordType: 'project',
  })

  check('显式 record_id：置信度 1.0 + matched；不存在的 id 建议新建且不泄露他人记录', () => {
    assert.equal(mainRecord.recordId, 'cr-main')

    const hit = resolver.resolve({ characterId: 'c-title', explicitRecordId: 'cr-main' })
    assert.equal(hit.status, 'matched')
    assert.equal(hit.reason, 'explicit-record-id')
    assert.equal(hit.matches.length, 1)
    assert.equal(hit.matches[0].recordId, 'cr-main')
    assert.equal(hit.matches[0].confidence, 1)
    assert.deepEqual(hit.matches[0].reasons, ['explicit-record-id'])

    // 记录不存在 → 建议按该 id 新建，不返回别的记录顶替。
    const missing = resolver.resolve({ characterId: 'c-title', explicitRecordId: 'cr-missing' })
    assert.equal(missing.status, 'new_record')
    assert.equal(missing.reason, 'explicit-record-id-missing')
    assert.deepEqual(missing.matches, [])

    // 跨角色显式 id：拿不到 B 空间里的记录（角色隔离是 Resolver 的第一道边界）。
    const foreign = resolver.resolve({ characterId: 'c-other', explicitRecordId: 'cr-main' })
    assert.equal(foreign.status, 'new_record')
    assert.deepEqual(foreign.matches, [])

    // 缺角色 fail-closed。
    assert.deepEqual(resolver.resolve({ explicitRecordId: 'cr-main' }), {
      status: 'unresolved',
      matches: [],
      reason: 'missing-character',
    })
  })

  // 2. 显式标题 --------------------------------------------------------------
  check('显式标题：完全一致与「消息包含标题」都 matched，并给出可解释理由', () => {
    const exact = resolver.resolve({ characterId: 'c-title', text: 'DSH Brain Phase 4 连续性' })
    assert.equal(exact.status, 'matched')
    assert.equal(exact.matches[0].recordId, 'cr-main')
    assert.equal(exact.matches[0].reasons.includes('title-exact'), true)
    assert.equal(exact.matches[0].confidence >= 0.88, true)

    const contains = resolver.resolve({ characterId: 'c-title', text: '今天继续 DSH Brain Phase 4 连续性 的实现' })
    assert.equal(contains.status, 'matched')
    assert.equal(contains.matches[0].recordId, 'cr-main')
    assert.equal(contains.matches[0].reasons.includes('title-contains'), true)
    assert.equal(contains.matches[0].confidence >= 0.72, true)
    // 证据理由里不能出现时间/最近活动之类的伪证据。
    assert.equal(contains.matches[0].reasons.some((reason) => reason.includes('recent')), false)
  })

  // 3. 实体关联 --------------------------------------------------------------
  const entityOne = createEntity('c-entity', 'DSH Brain', 'project')
  const entityTwo = createEntity('c-entity', 'Phase 4 交付', 'project')

  check('实体关联：单实体只到 candidate（中置信），双实体才 matched', () => {
    mkRecord('c-entity', 'cr-entity', 'DSH Brain 事项')
    assert.equal(store.linkEntity('cr-entity', entityOne, { characterId: 'c-entity' }), true)

    const single = resolver.resolve({ characterId: 'c-entity', entityIds: [entityOne] })
    assert.equal(single.status, 'candidate', '单一实体证据不足以确认事项')
    assert.equal(single.reason, 'weak-evidence')
    assert.equal(single.matches.length, 1)
    assert.equal(single.matches[0].recordId, 'cr-entity')
    assert.equal(single.matches[0].confidence, 0.55)
    assert.deepEqual(single.matches[0].reasons, [`entity:${entityOne}`])

    // 第二个独立实体关联后，证据叠加到 match 阈值以上。
    assert.equal(store.linkEntity('cr-entity', entityTwo, { characterId: 'c-entity' }), true)
    const double = resolver.resolve({ characterId: 'c-entity', entityIds: [entityOne, entityTwo] })
    assert.equal(double.status, 'matched')
    assert.equal(double.matches[0].recordId, 'cr-entity')
    assert.equal(double.matches[0].confidence, 0.798)
    assert.deepEqual(double.matches[0].reasons, [`entity:${entityOne}`, `entity:${entityTwo}`])

    // 未关联的实体不产生证据。
    const unrelatedEntity = createEntity('c-entity', '无关实体', 'project')
    const none = resolver.resolve({ characterId: 'c-entity', entityIds: [unrelatedEntity] })
    assert.equal(none.status, 'new_record')
    assert.deepEqual(none.matches, [])
  })

  // 4. Episode 关联 ----------------------------------------------------------
  const episode = createEpisode('c-episode', '第一次实现连续性模块')

  check('Episode 关联：中置信 candidate，理由带 episode id', () => {
    mkRecord('c-episode', 'cr-episode', 'Episode 驱动的事项')
    assert.equal(store.linkEpisode('cr-episode', episode, { characterId: 'c-episode' }), true)

    const result = resolver.resolve({ characterId: 'c-episode', episodeIds: [episode] })
    assert.equal(result.status, 'candidate')
    assert.equal(result.matches[0].recordId, 'cr-episode')
    assert.equal(result.matches[0].confidence, 0.5)
    assert.deepEqual(result.matches[0].reasons, [`episode:${episode}`])

    // Episode + 实体同时命中同一条记录 → 中置信叠加到 matched。
    const entity = createEntity('c-episode', 'Episode 实体', 'project')
    store.linkEntity('cr-episode', entity, { characterId: 'c-episode' })
    const both = resolver.resolve({ characterId: 'c-episode', episodeIds: [episode], entityIds: [entity] })
    assert.equal(both.status, 'matched')
    assert.equal(both.matches[0].recordId, 'cr-episode')
    assert.equal(both.matches[0].confidence, 0.775)
  })

  // 5. 无证据不绑定最近记录 --------------------------------------------------
  mkRecord('c-none', 'cr-none-old', '读书计划')
  mkRecord('c-none', 'cr-none-mid', '周末爬山')
  mkRecord('c-none', 'cr-none-newest', '家庭采购') // updated_at 最新

  check('无证据：空输入 unresolved / 闲聊 unrelated / 新事项 new_record，都不绑定最近记录', () => {
    const newestUpdatedAt = store.getRecord('cr-none-newest', { characterId: 'c-none' }).updatedAt

    const empty = resolver.resolve({ characterId: 'c-none' })
    assert.equal(empty.status, 'unresolved')
    assert.equal(empty.reason, 'no-signal')
    assert.deepEqual(empty.matches, [])

    const chat = resolver.resolve({ characterId: 'c-none', text: '今天天气不错，随便聊聊' })
    assert.equal(chat.status, 'unrelated')
    assert.deepEqual(chat.matches, [], '没有任何证据时不得返回最近记录')
    assert.equal(chat.matches.some((match) => match.recordId === 'cr-none-newest'), false)

    const fresh = resolver.resolve({ characterId: 'c-none', text: '我要开始一个新的医疗案例整理任务' })
    assert.equal(fresh.status, 'new_record')
    assert.deepEqual(fresh.matches, [])

    // 提示性不变量：最近记录的时间没变（Resolver 只读）。
    assert.equal(store.getRecord('cr-none-newest', { characterId: 'c-none' }).updatedAt, newestUpdatedAt)
  })

  // 6. 双候选歧义 ------------------------------------------------------------
  const sharedEntity = createEntity('c-amb', '共享实体', 'project')

  check('两候选歧义：同一实体指向两个事项 → ambiguous，limit 只截断输出不改状态', () => {
    mkRecord('c-amb', 'cr-amb-1', '事项甲')
    mkRecord('c-amb', 'cr-amb-2', '事项乙')
    assert.equal(store.linkEntity('cr-amb-1', sharedEntity, { characterId: 'c-amb' }), true)
    assert.equal(store.linkEntity('cr-amb-2', sharedEntity, { characterId: 'c-amb' }), true)

    const result = resolver.resolve({ characterId: 'c-amb', entityIds: [sharedEntity] })
    assert.equal(result.status, 'ambiguous')
    assert.equal(result.reason, 'shared-evidence')
    assert.equal(result.matches.length, 2)
    assert.deepEqual(
      result.matches.map((match) => match.recordId),
      ['cr-amb-1', 'cr-amb-2'],
      '同分按 record_id 字典序，不按最近活动',
    )
    for (const match of result.matches) {
      assert.equal(match.confidence, 0.55)
      assert.deepEqual(match.reasons, [`entity:${sharedEntity}`])
    }

    const capped = resolver.resolve({ characterId: 'c-amb', entityIds: [sharedEntity], limit: 1 })
    assert.equal(capped.status, 'ambiguous')
    assert.equal(capped.matches.length, 1)
  })

  // 7. 多事项 ----------------------------------------------------------------
  const multiEntityOne = createEntity('c-multi', 'DSH Brain', 'project')
  const multiEntityTwo = createEntity('c-multi', '医疗资料', 'project')

  check('多事项：一条消息命中两个独立事项 → multi_related（不是串成一条）', () => {
    mkRecord('c-multi', 'cr-multi-1', 'DSH Brain Phase 4 连续性', { domainKey: 'software_project' })
    mkRecord('c-multi', 'cr-multi-2', '医疗案例资料整理', { domainKey: 'general_task' })
    assert.equal(store.linkEntity('cr-multi-1', multiEntityOne, { characterId: 'c-multi' }), true)
    assert.equal(store.linkEntity('cr-multi-2', multiEntityTwo, { characterId: 'c-multi' }), true)

    const result = resolver.resolve({
      characterId: 'c-multi',
      text: 'DSH Brain Phase 4 连续性的进度，还有医疗案例资料整理的安排',
    })
    assert.equal(result.status, 'multi_related')
    assert.equal(result.reason, 'independent-evidence')
    assert.deepEqual(
      result.matches.map((match) => match.recordId),
      ['cr-multi-1', 'cr-multi-2'],
    )
    for (const match of result.matches) {
      assert.equal(match.reasons.includes('title-contains'), true)
    }

    // 只给一个共享实体：单实体仍只是中置信候选，不能因此断言整个事项边界。
    const single = resolver.resolve({ characterId: 'c-multi', entityIds: [multiEntityOne] })
    assert.equal(single.status, 'candidate')
    assert.equal(single.matches.length, 1)
    assert.equal(single.matches[0].recordId, 'cr-multi-1')
  })

  // 8. 角色隔离 --------------------------------------------------------------
  check('角色隔离：A 的标题在 B 空间不命中；缺角色/空角色一律 unresolved', () => {
    const foreign = resolver.resolve({ characterId: 'c-other', text: 'DSH Brain Phase 4 连续性' })
    assert.equal(foreign.matches.some((match) => match.recordId === 'cr-main'), false)
    assert.equal(foreign.status, 'unrelated')

    assert.deepEqual(resolver.resolve({}), { status: 'unresolved', matches: [], reason: 'missing-character' })
    assert.deepEqual(resolver.resolve({ characterId: '   ', text: '随便' }), {
      status: 'unresolved',
      matches: [],
      reason: 'missing-character',
    })
    // 空输入同样 unresolved，而不是「返回最近记录」。
    assert.deepEqual(resolver.resolve({ characterId: 'c-other', text: '   ' }), {
      status: 'unresolved',
      matches: [],
      reason: 'no-signal',
    })
  })

  // 9. 生命周期过滤 ----------------------------------------------------------
  const lifeEntity = createEntity('c-life', '历史项目', 'project')

  check('生命周期：completed/archived 不被自动识别，但显式 record_id 仍可命中', () => {
    mkRecord('c-life', 'cr-life', '已完成的历史事项')
    assert.equal(store.linkEntity('cr-life', lifeEntity, { characterId: 'c-life' }), true)
    assert.equal(store.updateStatus('cr-life', 'active', { characterId: 'c-life' }).ok, true)
    assert.equal(store.updateStatus('cr-life', 'completed', { characterId: 'c-life' }).ok, true)

    // 文本与实体都指向已完成事项：默认不自动绑定（避免把新消息接进已结束的事项）。
    const byText = resolver.resolve({ characterId: 'c-life', text: '已完成的历史事项 的后续' })
    assert.equal(byText.status, 'new_record')
    assert.deepEqual(byText.matches, [])
    const byEntity = resolver.resolve({ characterId: 'c-life', entityIds: [lifeEntity] })
    assert.deepEqual(byEntity.matches, [])

    // 显式 record_id 永远可以命中（re-open 走显式路径）。
    const explicit = resolver.resolve({ characterId: 'c-life', explicitRecordId: 'cr-life' })
    assert.equal(explicit.status, 'matched')
    assert.equal(explicit.matches[0].confidence, 1)

    // 显式打开 includeInactive 后才参与自动识别。
    const inclusive = createContinuityResolver({ continuity: store, includeInactive: true })
    const replayed = inclusive.resolve({ characterId: 'c-life', text: '已完成的历史事项 的后续' })
    assert.equal(replayed.status, 'matched')
    assert.equal(replayed.matches[0].recordId, 'cr-life')
  })

  // 10. 确定性与只读 ---------------------------------------------------------
  check('确定性且只读：同输入同输出，连续 resolve 不新增记录/时间线', () => {
    const input = { characterId: 'c-multi', text: 'DSH Brain Phase 4 连续性的进度，还有医疗案例资料整理的安排' }
    const before = [rowCount('continuity_records'), rowCount('continuity_timeline'), rowCount('continuity_record_entities')]
    const first = resolver.resolve(input)
    const second = resolver.resolve(input)
    const after = [rowCount('continuity_records'), rowCount('continuity_timeline'), rowCount('continuity_record_entities')]
    assert.deepEqual(first, second, '同一输入必须得到完全一致的输出')
    assert.deepEqual(before, after, 'Resolver 只能读，不能写库')
    assert.equal(Object.keys(first).sort().join(','), 'matches,reason,status')
    for (const match of first.matches) {
      assert.equal(Object.keys(match).sort().join(','), 'confidence,reasons,recordId')
    }

    // 输入数组被修改不影响结果（内部不持有引用），也不会写回。
    const entityIds = [multiEntityOne]
    const snapshot = [...entityIds]
    resolver.resolve({ characterId: 'c-multi', entityIds })
    assert.deepEqual(entityIds, snapshot)
  })

  // 11. 鸭子类型兼容 store ---------------------------------------------------
  check('兼容 store：鸭子类型只读对象可直接使用；缺方法受控降级为 unresolved', () => {
    const fakeRecord = { recordId: 'cr-fake', characterId: 'c-fake', title: '支付网关重构', status: 'active' }
    const fakeStore = {
      listRecords: ({ characterId }) => (characterId === 'c-fake' ? [fakeRecord] : []),
      getRecord: (recordId, { characterId }) =>
        characterId === 'c-fake' && recordId === 'cr-fake' ? fakeRecord : null,
      listEntities: () => [],
      listEpisodes: () => [],
    }
    const fakeResolver = createContinuityResolver({ continuity: fakeStore })

    const hit = fakeResolver.resolve({ characterId: 'c-fake', text: '支付网关重构' })
    assert.equal(hit.status, 'matched')
    assert.equal(hit.matches[0].recordId, 'cr-fake')
    assert.equal(hit.matches[0].reasons.includes('title-exact'), true)

    // 缺 listRecords/getRecord → 无法判断（不是「无关」，也不是最近记录）。
    const emptyResolver = createContinuityResolver({ continuity: {} })
    assert.deepEqual(emptyResolver.resolve({ characterId: 'c-x', text: '任务' }), {
      status: 'unresolved',
      matches: [],
      reason: 'resolver-unavailable',
    })

    // 只提供 listRecords、没有关联方法：实体证据静默降级，不抛错。
    const minimalRecord = { recordId: 'cr-min', characterId: 'c-min', title: '支付网关重构', status: 'active' }
    const minimalResolver = createContinuityResolver({
      continuity: { listRecords: ({ characterId }) => (characterId === 'c-min' ? [minimalRecord] : []) },
    })
    assert.equal(minimalResolver.resolve({ characterId: 'c-min', text: '支付网关重构' }).status, 'matched')
    assert.deepEqual(minimalResolver.resolve({ characterId: 'c-min', entityIds: ['ent-nope'] }).matches, [])
  })
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\nphase4-resolver: ${passed} passed in ${Date.now() - startedAt} ms`)
