/**
 * Phase 2 **通用核心**验收（v3.5.1 Phase 2 解耦新增）。
 *
 * 目的：证明「没有医疗扩展」时 Phase 2 的通用能力仍然完整、可验收：
 *   Entity / Alias / Character Entity Knowledge / Episode / Participant /
 *   Reference Resolver / 角色隔离 / 幂等。
 *
 * 与医疗套件的边界（见 docs/PHASE2-scope-revision.md）：
 *   - 本文件**不依赖** `cases` / `encounters` / `case_notes` 三张表；
 *   - 不依赖 `kind='patient'`、`role='patient'`、`主诉/处方` 等医疗词表；
 *   - 默认配置（`domains.medical=false`）即应全绿，且医疗 API 必须降级不抛错。
 *
 *   node test/phase2-generic.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
import { normalizeMemoryConfig } from '../src/config.js'
import { extractEntityCandidates } from '../src/entities.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'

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

/** 默认 boot：**不传 domains**，即医疗扩展关闭（核心默认路径）。 */
function boot(dir) {
  const ctx = createFakeCtx()
  memoryPlugin.apply(ctx, { dataDir: dir })
  return ctx
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase2-generic-'))

try {
  const ctx = boot(path.join(ROOT, 'live'))
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')
  memory.setCharacter('s3', 'c-A')
  const store = memory.entities()

  // -------------------------------------------------------------------------
  // 0. 默认关域
  // -------------------------------------------------------------------------
  check('默认配置：domains.medical=false（核心默认不加载医疗扩展）', () => {
    const { config, warnings } = normalizeMemoryConfig({})
    assert.equal(config.domains.medical, false)
    assert.deepEqual(warnings, [])
  })

  // -------------------------------------------------------------------------
  // 1. 通用 Entity（project / person）+ 幂等
  // -------------------------------------------------------------------------
  const project = store.upsert({ kind: 'project', name: '白鲸项目', characterId: 'c-A' })
  const person = store.upsert({ kind: 'person', name: '林工', characterId: 'c-A' })
  check('通用实体：项目/人物可建，按规范名幂等', () => {
    assert.ok(project && person)
    assert.equal(project.kind, 'project')
    assert.equal(person.kind, 'person')
    const again = store.upsert({ kind: 'project', name: '白鲸项目', characterId: 'c-A' })
    assert.equal(again.id, project.id)
    assert.equal(store.list(50, { characterId: 'c-A' }).length, 2)
  })

  // -------------------------------------------------------------------------
  // 2. Alias / Reference Resolver
  // -------------------------------------------------------------------------
  check('别名解析：结构化别名（含来源/置信度）可 resolved', () => {
    const alias = memory.entityAddAlias(project.id, {
      text: '白鲸',
      aliasType: 'abbreviation',
      source: 'user_said',
      confidence: 0.9,
      sessionId: 's1',
    })
    assert.ok(alias !== null)
    const result = memory.entityResolveEntity('白鲸', { sessionId: 's1' })
    assert.equal(result.status, 'matched', JSON.stringify(result))
    assert.equal(result.entity.id, project.id)
    assert.equal(result.reason, 'alias-match')
    assert.ok(memory.entityKnowledge(project.id, { sessionId: 's1' }).confidence > 0)
  })

  check('歧义：同一别名两个实体 → ambiguous，不擅自选择', () => {
    const other = store.upsert({ kind: 'project', name: '星河项目', characterId: 'c-A' })
    memory.entityAddAlias(project.id, { text: '那个项目', confidence: 0.9, sessionId: 's1' })
    memory.entityAddAlias(other.id, { text: '那个项目', confidence: 0.9, sessionId: 's1' })
    const result = memory.entityResolveEntity('那个项目', { sessionId: 's1' })
    assert.equal(result.status, 'ambiguous', JSON.stringify(result))
    assert.equal(result.candidates.length, 2)
  })

  // -------------------------------------------------------------------------
  // 3. Episode：多段独立 / 幂等 / 参与者 / 时间排序
  // -------------------------------------------------------------------------
  const first = memory.episodeCreate(
    {
      type: 'task',
      title: '一期交付',
      summary: '白鲸项目一期交付',
      startedAt: '2026-01-01T09:00:00.000Z',
      sourceSessionId: 's1',
      sourceTurnId: 'gen-t-1',
      participants: [
        { entityId: project.id, role: 'owner', confidence: 0.9 },
        { entityId: person.id, role: 'observer', confidence: 0.8 },
      ],
    },
    { sessionId: 's1' },
  )
  const second = memory.episodeCreate(
    {
      type: 'task',
      title: '二期启动',
      summary: '白鲸项目二期启动',
      startedAt: '2026-02-01T09:00:00.000Z',
      sourceSessionId: 's1',
      sourceTurnId: 'gen-t-2',
      participants: [{ entityId: project.id, role: 'owner', confidence: 0.9 }],
    },
    { sessionId: 's1' },
  )

  check('同一实体多段独立 Episode：标题/时间各自独立', () => {
    assert.ok(first && second)
    const episodes = memory.episodeForEntity(project.id, { sessionId: 's1' })
    assert.equal(episodes.length, 2)
    const byId = new Map(episodes.map((item) => [item.id, item]))
    assert.equal(byId.get(first.id).title, '一期交付')
    assert.equal(byId.get(second.id).title, '二期启动')
    assert.notEqual(byId.get(first.id).startedAt, byId.get(second.id).startedAt)
  })

  check('Episode 幂等：同一 (character, source_turn_id) 只建一条', () => {
    const again = memory.episodeCreate(
      { type: 'task', title: '重复提交', sourceTurnId: 'gen-t-1' },
      { sessionId: 's1' },
    )
    assert.equal(again.id, first.id)
    assert.equal(memory.episodeList({ sessionId: 's1' }).length, 2)
  })

  check('参与者：多实体关联、按实体反查、不串到别的实体', () => {
    const participants = memory.episodeParticipants(first.id, { sessionId: 's1' })
    assert.equal(participants.length, 2)
    assert.ok(participants.some((item) => item.entityId === project.id && item.role === 'owner'))
    assert.ok(participants.some((item) => item.entityId === person.id && item.role === 'observer'))
    assert.equal(memory.episodeForEntity(person.id, { sessionId: 's1' }).length, 1)
    const other = store.findByName('星河项目', { characterId: 'c-A' })
    assert.deepEqual(memory.episodeForEntity(other.id, { sessionId: 's1' }), [])
  })

  check('时间线排序：episodeList 按 started_at 倒序', () => {
    const list = memory.episodeList({ sessionId: 's1', type: 'task' })
    assert.equal(list.length, 2)
    assert.equal(list[0].id, second.id, '最近发生的排前面')
    const events = memory.episodeEvents(first.id, { sessionId: 's1' })
    assert.equal(events.length, 1)
    assert.equal(events[0].toStatus, 'captured')
  })

  check('生命周期：合法迁移留审计，非法迁移拒绝', () => {
    const moved = memory.episodeSetStatus(first.id, 'candidate', { sessionId: 's1', reason: 'need-confirm' })
    assert.equal(moved.ok, true)
    const invalid = memory.episodeSetStatus(first.id, 'completed', { sessionId: 's1' })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.reason, 'invalid-transition')
  })

  // -------------------------------------------------------------------------
  // 4. 隔离 / fail-closed
  // -------------------------------------------------------------------------
  check('A/B 隔离：B 读不到 A 的实体、别名、Episode', () => {
    assert.equal(memory.entityResolveEntity('白鲸', { sessionId: 's2' }).status, 'new')
    assert.deepEqual(memory.entityAliases(project.id, { sessionId: 's2' }), [])
    assert.equal(memory.episodeGet(first.id, { sessionId: 's2' }), null)
    assert.deepEqual(memory.episodeList({ sessionId: 's2' }), [])
  })

  check('未绑定会话：实体/Episode 创建与查询 fail-closed', () => {
    assert.deepEqual(memory.entityList(50, { sessionId: 'sess-U' }), [])
    assert.equal(memory.entityResolveEntity('白鲸', { sessionId: 'sess-U' }).status, 'denied')
    assert.equal(memory.episodeCreate({ title: '未绑定' }, { sessionId: 'sess-U' }), null)
    assert.deepEqual(memory.episodeList({ sessionId: 'sess-U' }), [])
  })

  // -------------------------------------------------------------------------
  // 5. 医疗扩展关闭：不建表 / API 降级 / 抽取无医疗分支 / reset 不崩
  // -------------------------------------------------------------------------
  check('关域：核心不建 cases/encounters/case_notes（通用表仍在）', () => {
    const tables = memory
      .handle()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name)
    assert.equal(tables.includes('cases'), false)
    assert.equal(tables.includes('encounters'), false)
    assert.equal(tables.includes('case_notes'), false)
    assert.ok(tables.includes('entities'))
    assert.ok(tables.includes('episodes'))
    assert.ok(tables.includes('episode_entities'))
  })

  check('关域：11 个医疗 API 全走降级分支，不抛错', () => {
    assert.doesNotThrow(() => {
      assert.equal(memory.caseCreate({ patientEntityId: project.id, title: 'x' }, { sessionId: 's1' }), null)
      assert.equal(memory.caseGet('case-x', { sessionId: 's1' }), null)
      assert.deepEqual(memory.caseList({ sessionId: 's1' }), [])
      assert.deepEqual(memory.caseForPatient(project.id, { sessionId: 's1' }), [])
      assert.deepEqual(memory.caseSetStatus('case-x', 'open', { sessionId: 's1' }), {
        ok: false,
        reason: 'unavailable',
      })
      assert.equal(memory.caseResolve({ patientEntityId: project.id, symptoms: ['x'] }, { sessionId: 's1' }).status, 'unavailable')
      assert.equal(memory.encounterCreate({ caseId: 'case-x', sourceTurnId: 't' }, { sessionId: 's1' }), null)
      assert.deepEqual(memory.encounterList('case-x', { sessionId: 's1' }), [])
      assert.equal(memory.caseAddNote({ caseId: 'case-x', kind: 'symptom', text: 'x' }, { sessionId: 's1' }), null)
      assert.deepEqual(memory.caseNotes('case-x', { sessionId: 's1' }), [])
      assert.equal(memory.caseTimeline('case-x', { sessionId: 's1' }), null)
    })
  })

  check('关域：通用抽取不产生 patient/case（医疗前缀退化为 person）', () => {
    const found = extractEntityCandidates('患者张三今天复诊', { domains: { medical: false } })
    assert.deepEqual(found, [{ kind: 'person', name: '张三' }])
    memory.entityIngest(
      [{ id: 'gen-turn-1', sessionId: 's3', at: '2026-01-01T00:00:00.000Z', user: '患者张三今天复查', assistant: '好' }],
      { sessionId: 's3' },
    )
    const list = memory.entityList(100, { sessionId: 's3' })
    assert.ok(list.some((entity) => entity.name === '张三'))
    assert.equal(list.some((entity) => entity.kind === 'case'), false, '关域不得建匿名病例')
    assert.equal(list.some((entity) => entity.kind === 'patient'), false, '关域不得产出医疗类型')
  })

  check('关域：reset()（表缺失）不抛错且清空通用记忆', () => {
    assert.doesNotThrow(() => memory.reset({ backup: false }))
    const count = (table) =>
      Number(memory.handle().prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()?.c) || 0
    assert.equal(count('entities'), 0)
    assert.equal(count('entity_aliases'), 0)
    assert.equal(count('episodes'), 0)
    assert.equal(count('episode_entities'), 0)
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
