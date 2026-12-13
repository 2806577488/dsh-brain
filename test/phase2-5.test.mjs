/**
 * Phase 2 审查修复回归：S1（未绑定实体写入/读取）、S2（archived/merged）、
 * M1（resolver 歧义）、M2（指代门控）、M4（Episode 嵌套事务）、M5（迁移别名）、
 * M6（患者 status）、M7（encounter 跨病例幂等）、M8（归档实体写入）、L2（addAlias）。
 *
 *   node test/phase2-5.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DatabaseSync } from 'node:sqlite'

import { closeAllDatabases } from '../src/db.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'
import { rankEntityResolution } from '../src/resolver.js'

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
  // v3.5.1（Phase 2 解耦）：本套件含医疗项（M6/M7 与 patient 示例），显式开域；
  // 默认关域时医疗 API 走降级分支（返回 null/[]），不会抛错。
  memoryPlugin.apply(ctx, { dataDir: dir, domains: { medical: true } })
  return ctx
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase2-5-'))

try {
  const ctx = boot(path.join(ROOT, 'live'))
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')
  const store = memory.entities()

  check('S1：未绑定会话的实体写入/读取 fail-closed', () => {
    const ingested = memory.entityIngest(
      [
        {
          id: 'turn-unbound',
          sessionId: 'sess-U',
          at: '2026-01-01T00:00:00.000Z',
          user: '患者张三主诉头痛三天',
          assistant: '好',
        },
      ],
      { sessionId: 'sess-U' },
    )
    assert.equal(ingested.entities, 0)
    assert.equal(ingested.links, 0)
    assert.deepEqual(memory.entityList(50, { sessionId: 'sess-U' }), [])
    assert.equal(memory.entityProfile('张三', { sessionId: 'sess-U' }), null)
    assert.deepEqual(memory.entityResolve('张三', 5, { sessionId: 'sess-U' }), [])
    assert.deepEqual(
      memory.entityResolveForTurn({ sessionId: 'sess-U', text: '张三复诊' }).profiles,
      [],
    )
  })

  const archived = store.upsert({ kind: 'person', name: '归档患者', characterId: 'c-A' })
  memory.handle().prepare("UPDATE entities SET status = 'archived' WHERE id = ?").run(archived.id)
  check('S2/M8：归档实体不再被 findByName/upsert 复用，也不能写别名/认知', () => {
    assert.equal(store.findByName('归档患者', { characterId: 'c-A' }), null)
    const fresh = store.upsert({ kind: 'person', name: '归档患者', characterId: 'c-A' })
    assert.notEqual(fresh.id, archived.id)
    assert.equal(fresh.status, 'active')
    assert.equal(store.addAlias(archived.id, { text: '归档别名', characterId: 'c-A' }), null)
    assert.equal(store.noteKnowledge(archived.id, { characterId: 'c-A' }), null)
  })

  check('S2：merged 实体 upsert 落到 merged_into 目标', () => {
    const target = store.upsert({ kind: 'person', name: '合并目标', characterId: 'c-A' })
    const merged = store.upsert({ kind: 'person', name: '合并来源', characterId: 'c-A' })
    memory
      .handle()
      .prepare("UPDATE entities SET status = 'merged', merged_into = ? WHERE id = ?")
      .run(target.id, merged.id)
    assert.equal(store.findByName('合并来源', { characterId: 'c-A' }).id, target.id)
    const upserted = store.upsert({ kind: 'person', name: '合并来源', characterId: 'c-A' })
    assert.equal(upserted.id, target.id)
  })

  check('M1：exact=ambiguous + 焦点/提及仍为 ambiguous', () => {
    const a = { id: 'e-a', kind: 'patient', name: 'A' }
    const b = { id: 'e-b', kind: 'patient', name: 'B' }
    const result = rankEntityResolution({
      query: '那位病患',
      exact: { status: 'ambiguous', candidates: [a, b] },
      focused: [a],
      mentioned: [a],
    })
    assert.equal(result.status, 'ambiguous', JSON.stringify(result))
    assert.ok(result.matches.length >= 2)
  })

  check('M2：普通陈述「其他患者…」不再被焦点接管', () => {
    const patient = store.upsert({ kind: 'patient', name: '患者甲', characterId: 'c-A' })
    memory.entityResolveForTurn({ sessionId: 's1', text: '患者甲今天复诊' })
    const result = memory.resolveTurnEntities('其他患者也有类似症状', { sessionId: 's1' })
    assert.notEqual(result.status, 'resolved', JSON.stringify(result))
    assert.ok(!result.matches.some((item) => item.entity.id === patient.id && result.status === 'resolved'))
  })

  check('M4：事务内 episodeCreate / resolveTurnAndRecord 不再丢失/抛错', () => {
    const handle = memory.handle()
    const episode = handle.transaction(() =>
      memory.episodeCreate(
        { type: 'conversation', title: '事务内 Episode', sourceTurnId: 'txn-ep-1' },
        { sessionId: 's1' },
      ),
    )
    assert.ok(episode !== null)
    let recorded = null
    assert.doesNotThrow(() => {
      handle.transaction(() => {
        recorded = memory.resolveTurnAndRecord(
          { id: 'txn-turn-1', sessionId: 's1', user: '患者甲复诊' },
          { sessionId: 's1' },
        )
      })
    })
    assert.ok(recorded !== null)
  })

  check('M6：archived/merged 患者不能建病例', () => {
    const archivedPatient = store.upsert({ kind: 'patient', name: '归档患者甲', characterId: 'c-A' })
    memory.handle().prepare("UPDATE entities SET status = 'archived' WHERE id = ?").run(archivedPatient.id)
    assert.equal(
      memory.caseCreate({ patientEntityId: archivedPatient.id, title: '不应创建' }, { sessionId: 's1' }),
      null,
    )
    const target = store.upsert({ kind: 'patient', name: '目标患者', characterId: 'c-A' })
    const mergedPatient = store.upsert({ kind: 'patient', name: '合并患者', characterId: 'c-A' })
    memory
      .handle()
      .prepare("UPDATE entities SET status = 'merged', merged_into = ? WHERE id = ?")
      .run(target.id, mergedPatient.id)
    const mergedCase = memory.caseCreate({ patientEntityId: mergedPatient.id, title: '合并患者病例' }, { sessionId: 's1' })
    assert.ok(mergedCase !== null)
    assert.equal(mergedCase.patientEntityId, target.id)
  })

  check('M7：同一 turn 跨病例的 encounter 幂等冲突返回 null', () => {
    const patient = store.upsert({ kind: 'patient', name: '患者乙', characterId: 'c-A' })
    const c1 = memory.caseCreate({ patientEntityId: patient.id, title: '病例 1', status: 'open' }, { sessionId: 's1' })
    const c2 = memory.caseCreate({ patientEntityId: patient.id, title: '病例 2', status: 'open' }, { sessionId: 's1' })
    const e1 = memory.encounterCreate({ caseId: c1.id, sourceTurnId: 'turn-cross' }, { sessionId: 's1' })
    assert.ok(e1 !== null)
    assert.equal(memory.encounterCreate({ caseId: c2.id, sourceTurnId: 'turn-cross' }, { sessionId: 's1' }), null)
    assert.equal(memory.encounterList(c2.id, { sessionId: 's1' }).length, 0)
  })

  check('L2：addAlias 归一化冲突返回既有别名', () => {
    const entity = store.upsert({ kind: 'person', name: '别名对象', characterId: 'c-A' })
    const first = store.addAlias(entity.id, { text: 'Tom', characterId: 'c-A' })
    const second = store.addAlias(entity.id, { text: 'tom', characterId: 'c-A' })
    assert.ok(first !== null)
    assert.ok(second !== null)
    assert.equal(store.aliases(entity.id, { characterId: 'c-A' }).length, 1)
  })

  ctx.disposeAll()
  closeAllDatabases()

  // 迁移别名置信度：旧库 aliases 文本 → 0.85，按别名可 matched
  const legacyDir = path.join(ROOT, 'legacy')
  fs.mkdirSync(legacyDir, { recursive: true })
  {
    const db = new DatabaseSync(path.join(legacyDir, 'brain.db'))
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
    db.exec("INSERT INTO meta(key, value) VALUES('schema_version', '14')")
    db.exec(`CREATE TABLE entities (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'person', name TEXT NOT NULL,
      aliases TEXT NOT NULL DEFAULT '', attrs TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT 'rule',
      session_id TEXT, character_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT
    )`)
    db.exec(
      `INSERT INTO entities(id, kind, name, aliases, character_id, created_at, updated_at)
       VALUES('e-old', 'patient', '老李', '老李头,李师傅', 'c-A', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    db.close()
  }
  const legacyCtx = boot(legacyDir)
  const legacyMemory = legacyCtx.get('brainMemory')
  seedCharacters(legacyMemory, ['c-A'])
  legacyMemory.setCharacter('s-old', 'c-A')
  check('M5：迁移别名 confidence=0.85，可按别名 matched', () => {
    const aliases = legacyMemory.entities().aliases('e-old', { characterId: 'c-A' })
    assert.ok(aliases.every((item) => item.confidence === 0.85))
    const result = legacyMemory.entityResolveEntity('李师傅', { sessionId: 's-old' })
    assert.equal(result.status, 'matched', JSON.stringify(result))
  })
  legacyCtx.disposeAll()

  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
