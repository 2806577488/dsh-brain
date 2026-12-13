/**
 * Phase 2.4 回归：Patient / Case / Encounter 分离、病例时间线、冲突保护。
 *
 *   node test/phase2-4.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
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

function boot(dir) {
  const ctx = createFakeCtx()
  // v3.5.1（Phase 2 解耦）：Phase 2.4 是**可选医疗扩展**套件，必须显式开域。
  // 默认 `domains.medical=false` 时核心不加载 cases.js、不建医疗表。
  memoryPlugin.apply(ctx, { dataDir: dir, domains: { medical: true } })
  return ctx
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase2-4-'))

try {
  const ctx = boot(path.join(ROOT, 'live'))
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')
  const store = memory.entities()
  const patient = store.upsert({ kind: 'patient', name: '患者甲', characterId: 'c-A' })
  const patientB = store.upsert({ kind: 'patient', name: '患者乙', characterId: 'c-A' })
  const foreignPatient = store.upsert({ kind: 'patient', name: '患者丙', characterId: 'c-B' })

  const first = memory.caseCreate(
    {
      patientEntityId: patient.id,
      title: '头痛待查',
      status: 'candidate',
      hints: { symptoms: ['头痛'], medications: ['布洛芬'] },
    },
    { sessionId: 's1' },
  )
  check('创建病例：绑定患者、候选状态、线索保留', () => {
    assert.ok(first !== null)
    assert.equal(first.patientEntityId, patient.id)
    assert.equal(first.status, 'candidate')
    assert.deepEqual(first.hints.symptoms, ['头痛'])
    assert.equal(memory.caseGet(first.id, { sessionId: 's1' }).id, first.id)
    assert.equal(memory.caseForPatient(patient.id, { sessionId: 's1' }).length, 1)
  })

  check('生命周期：candidate → open → closed → archived；非法迁移拒绝', () => {
    assert.equal(memory.caseSetStatus(first.id, 'open', { sessionId: 's1' }).ok, true)
    assert.equal(memory.caseSetStatus(first.id, 'closed', { sessionId: 's1' }).ok, true)
    const invalid = memory.caseSetStatus(first.id, 'open', { sessionId: 's1' })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.reason, 'invalid-transition')
    assert.equal(memory.caseSetStatus(first.id, 'archived', { sessionId: 's1' }).ok, true)
  })

  check('同一患者可以有多段独立病例与各自时间线', () => {
    const second = memory.caseCreate(
      { patientEntityId: patient.id, title: '复诊：咳嗽', status: 'open', hints: { symptoms: ['咳嗽'] } },
      { sessionId: 's1' },
    )
    assert.equal(memory.caseForPatient(patient.id, { sessionId: 's1' }).length, 2)
    assert.equal(memory.caseGet(second.id, { sessionId: 's1' }).id, second.id)
  })

  check('不同患者的病例、就诊与要点互不混淆', () => {
    const caseB = memory.caseCreate(
      { patientEntityId: patientB.id, title: '腰痛', status: 'open', hints: { symptoms: ['腰痛'] } },
      { sessionId: 's1' },
    )
    assert.ok(caseB !== null)
    assert.equal(memory.caseList({ sessionId: 's1', patientEntityId: patientB.id }).length, 1)
    assert.equal(memory.caseList({ sessionId: 's1', patientEntityId: patient.id }).length, 2)
  })

  check('就诊幂等：同一 source_turn_id 只建一次', () => {
    const caseB = memory.caseForPatient(patientB.id, { sessionId: 's1' })[0]
    const enc1 = memory.encounterCreate(
      { caseId: caseB.id, occurredAt: '2026-01-02T09:00:00.000Z', summary: '首次就诊', sourceTurnId: 'turn-b-1' },
      { sessionId: 's1' },
    )
    const enc2 = memory.encounterCreate(
      { caseId: caseB.id, occurredAt: '2026-01-02T09:00:00.000Z', summary: '重复写入', sourceTurnId: 'turn-b-1' },
      { sessionId: 's1' },
    )
    assert.equal(enc1.id, enc2.id)
    assert.equal(memory.encounterList(caseB.id, { sessionId: 's1' }).length, 1)
  })

  check('病例要点：类型/来源/发生时间与时间线排序', () => {
    const caseB = memory.caseForPatient(patientB.id, { sessionId: 's1' })[0]
    const earlier = memory.caseAddNote(
      {
        caseId: caseB.id,
        kind: 'symptom',
        text: '腰部酸痛',
        sourceType: 'user_said',
        occurredAt: '2026-01-01T08:00:00.000Z',
      },
      { sessionId: 's1' },
    )
    const inferred = memory.caseAddNote(
      {
        caseId: caseB.id,
        kind: 'diagnosis',
        text: '腰肌劳损待排',
        sourceType: 'inferred',
        occurredAt: '2026-01-02T10:00:00.000Z',
      },
      { sessionId: 's1' },
    )
    assert.equal(earlier.sourceType, 'user_said')
    assert.equal(inferred.sourceType, 'inferred')
    const timeline = memory.caseTimeline(caseB.id, { sessionId: 's1' })
    assert.equal(timeline.case.id, caseB.id)
    assert.equal(timeline.encounters.length, 1)
    assert.equal(timeline.notes.length, 2)
    assert.equal(timeline.notes[0].kind, 'symptom')
    assert.equal(timeline.notes[1].kind, 'diagnosis')
  })

  check('连续性：显式换患者 → 新建病例，不复用', () => {
    const switchPatient = store.upsert({ kind: 'patient', name: '患者丁', characterId: 'c-A' })
    memory.caseCreate(
      { patientEntityId: switchPatient.id, title: '旧病例', status: 'open', hints: { symptoms: ['发热'] } },
      { sessionId: 's1' },
    )
    const result = memory.caseResolve(
      { patientEntityId: switchPatient.id, explicitSwitch: true, title: '新病例', symptoms: ['皮疹'] },
      { sessionId: 's1' },
    )
    assert.equal(result.status, 'created', JSON.stringify(result))
    assert.equal(memory.caseForPatient(switchPatient.id, { sessionId: 's1' }).length, 2)
  })

  check('连续性：症状重叠 → 复用当前开放病例', () => {
    const p = store.upsert({ kind: 'patient', name: '患者戊', characterId: 'c-A' })
    memory.caseCreate(
      { patientEntityId: p.id, title: '头痛', status: 'open', hints: { symptoms: ['头痛'], medications: ['布洛芬'] } },
      { sessionId: 's1' },
    )
    const result = memory.caseResolve(
      { patientEntityId: p.id, symptoms: ['头痛'], medications: ['布洛芬'] },
      { sessionId: 's1' },
    )
    assert.equal(result.status, 'reused', JSON.stringify(result))
    assert.equal(memory.caseForPatient(p.id, { sessionId: 's1' }).length, 1)
  })

  check('冲突保护：症状与药物完全不重叠 → 新建候选，不合并', () => {
    const p = store.upsert({ kind: 'patient', name: '患者己', characterId: 'c-A' })
    memory.caseCreate(
      { patientEntityId: p.id, title: '头痛', status: 'open', hints: { symptoms: ['头痛'], medications: ['布洛芬'] } },
      { sessionId: 's1' },
    )
    const result = memory.caseResolve(
      { patientEntityId: p.id, symptoms: ['咳嗽'], medications: ['阿莫西林'] },
      { sessionId: 's1' },
    )
    assert.equal(result.status, 'created', JSON.stringify(result))
    assert.equal(result.reason, 'conflicting-hints')
    const cases = memory.caseForPatient(p.id, { sessionId: 's1' })
    assert.equal(cases.length, 2)
    assert.ok(cases.every((item) => item.status === 'candidate' || item.status === 'open'))
  })

  check('多个开放病例 → ambiguous，不擅自选择', () => {
    const p = store.upsert({ kind: 'patient', name: '患者庚', characterId: 'c-A' })
    memory.caseCreate({ patientEntityId: p.id, title: '病例 1', status: 'open' }, { sessionId: 's1' })
    memory.caseCreate({ patientEntityId: p.id, title: '病例 2', status: 'open' }, { sessionId: 's1' })
    const result = memory.caseResolve({ patientEntityId: p.id, symptoms: ['头痛'] }, { sessionId: 's1' })
    assert.equal(result.status, 'ambiguous', JSON.stringify(result))
    assert.equal(result.cases.length, 2)
  })

  check('A/B 隔离：B 不能读 A 的病例、就诊、要点', () => {
    const caseB = memory.caseForPatient(patientB.id, { sessionId: 's1' })[0]
    assert.equal(memory.caseGet(caseB.id, { sessionId: 's2' }), null)
    assert.deepEqual(memory.caseList({ sessionId: 's2' }), [])
    assert.deepEqual(memory.encounterList(caseB.id, { sessionId: 's2' }), [])
    assert.deepEqual(memory.caseNotes(caseB.id, { sessionId: 's2' }), [])
    assert.equal(memory.caseTimeline(caseB.id, { sessionId: 's2' }), null)
  })

  check('未绑定会话：创建/查询/解析全部拒绝', () => {
    assert.equal(memory.caseCreate({ patientEntityId: patient.id, title: '未绑定' }, { sessionId: 'sess-U' }), null)
    assert.deepEqual(memory.caseList({ sessionId: 'sess-U' }), [])
    const resolved = memory.caseResolve({ patientEntityId: patient.id, symptoms: ['头痛'] }, { sessionId: 'sess-U' })
    assert.equal(resolved.status, 'denied')
  })

  check('归属校验：别的角色的患者不能建病例；错误病例不能写要点', () => {
    assert.equal(
      memory.caseCreate({ patientEntityId: foreignPatient.id, title: '越权' }, { sessionId: 's1' }),
      null,
    )
    const caseB = memory.caseForPatient(patientB.id, { sessionId: 's1' })[0]
    assert.equal(
      memory.caseAddNote({ caseId: caseB.id, kind: 'symptom', text: '越权' }, { sessionId: 's2' }),
      null,
    )
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
