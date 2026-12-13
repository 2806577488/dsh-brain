/**
 * Phase 2.1 回归：实体模型、别名、角色认知与解析建议。
 *
 *   node test/phase2-1.test.mjs
 *
 * 只验证 2.1 范围：实体跨会话识别、别名、候选/歧义、A/B 认知隔离、迁移。
 * Episode / 病例 / 指代解析属于 2.2–2.4。
 *
 * v3.5.1（Phase 2 解耦）：本套件是**通用门禁**，默认关域（`domains.medical=false`），
 * 示例实体统一用通用 client/person/project，不再借用 `kind='patient'` 或医疗话术。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DatabaseSync } from 'node:sqlite'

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
  memoryPlugin.apply(ctx, { dataDir: dir })
  return ctx
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase2-1-'))

try {
  const liveDir = path.join(ROOT, 'live')
  const ctx = boot(liveDir)
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-A')
  memory.setCharacter('s3', 'c-B')

  memory.entityIngest(
    [
      {
        id: 't1',
        sessionId: 's1',
        at: '2026-01-01T00:00:00.000Z',
        user: '客户张三提到头痛三天',
        assistant: '先记录要点',
      },
    ],
    { sessionId: 's1' },
  )
  const zhang = memory.entityList(20, { sessionId: 's2' }).find((item) => item.name === '张三')
  check('跨会话：同一角色在另一个会话仍能识别同一实体', () => {
    assert.ok(zhang !== undefined, '实体没有建立')
    const result = memory.entityResolveEntity('张三', { sessionId: 's2' })
    assert.equal(result.status, 'matched', JSON.stringify(result))
    assert.equal(result.entity.id, zhang.id)
    assert.ok(result.confidence >= 0.8)
  })

  check('别名：结构化别名可匹配同一实体，并记录来源/置信度', () => {
    const alias = memory.entityAddAlias(zhang.id, {
      text: '李先生',
      aliasType: 'nickname',
      source: 'user_said',
      confidence: 0.9,
      sessionId: 's1',
    })
    assert.ok(alias !== null)
    const result = memory.entityResolveEntity('李先生', { sessionId: 's2' })
    assert.equal(result.status, 'matched', JSON.stringify(result))
    assert.equal(result.entity.id, zhang.id)
    assert.equal(result.reason, 'alias-match')
    const found = memory.entityFindByAlias('李先生', { sessionId: 's2' })
    assert.equal(found.length, 1)
    assert.equal(found[0].id, zhang.id)
    assert.ok(memory.entityAliases(zhang.id, { sessionId: 's2' }).some((item) => item.text === '李先生'))
  })

  check('歧义：同一别名对应两个实体时返回 ambiguous，不自动选择', () => {
    const store = memory.entities()
    const first = store.upsert({ kind: 'client', name: '甲客户', characterId: 'c-A' })
    const second = store.upsert({ kind: 'client', name: '乙客户', characterId: 'c-A' })
    memory.entityAddAlias(first.id, { text: '那位负责人', aliasType: 'description', confidence: 0.9, sessionId: 's1' })
    memory.entityAddAlias(second.id, { text: '那位负责人', aliasType: 'description', confidence: 0.9, sessionId: 's1' })
    const result = memory.entityResolveEntity('那位负责人', { sessionId: 's2' })
    assert.equal(result.status, 'ambiguous', JSON.stringify(result))
    assert.equal(result.candidates.length, 2)
  })

  check('新实体：无匹配返回 new，且不自动建实体', () => {
    const before = memory.entityList(100, { sessionId: 's1' }).length
    const result = memory.entityResolveEntity('从未出现过的名字', { sessionId: 's1' })
    assert.equal(result.status, 'new')
    assert.equal(memory.entityList(100, { sessionId: 's1' }).length, before)
  })

  check('候选实体：status=candidate 时解析结果为 candidate 而非 matched', () => {
    const store = memory.entities()
    const candidate = store.upsert({ kind: 'person', name: '候选对象', characterId: 'c-A' })
    memory.handle().prepare("UPDATE entities SET status = 'candidate' WHERE id = ?").run(candidate.id)
    const result = memory.entityResolveEntity('候选对象', { sessionId: 's1' })
    assert.equal(result.status, 'candidate', JSON.stringify(result))
  })

  check('A/B 隔离：B 看不到 A 的实体、别名与私有认知', () => {
    memory.entitySetPrivateSummary(zhang.id, 'A 自己的判断：偏头痛', { sessionId: 's1' })
    const aKnowledge = memory.entityKnowledge(zhang.id, { sessionId: 's1' })
    assert.ok(aKnowledge.privateSummary.includes('偏头痛'))
    const bResult = memory.entityResolveEntity('张三', { sessionId: 's3' })
    assert.equal(bResult.status, 'new', JSON.stringify(bResult))
    assert.equal(memory.entityKnowledge(zhang.id, { sessionId: 's3' }), null)
    assert.deepEqual(memory.entityAliases(zhang.id, { sessionId: 's3' }), [])
  })

  check('未绑定会话：实体解析返回 denied（fail-closed）', () => {
    const result = memory.entityResolveEntity('张三', { sessionId: 'sess-U' })
    assert.equal(result.status, 'denied', JSON.stringify(result))
    assert.equal(memory.entityAliases(zhang.id, { sessionId: 'sess-U' }).length, 0)
  })

  check('已合并/归档实体不参与常规解析', () => {
    const store = memory.entities()
    const archived = store.upsert({ kind: 'person', name: '归档对象', characterId: 'c-A' })
    memory.handle().prepare("UPDATE entities SET status = 'archived' WHERE id = ?").run(archived.id)
    assert.equal(memory.entityResolveEntity('归档对象', { sessionId: 's1' }).status, 'new')
  })

  ctx.disposeAll()
  closeAllDatabases()

  // -------------------------------------------------------------------------
  // 迁移：旧库 entities.aliases 文本 → entity_aliases / knowledge
  // -------------------------------------------------------------------------
  const legacyDir = path.join(ROOT, 'legacy')
  fs.mkdirSync(legacyDir, { recursive: true })
  {
    const db = new DatabaseSync(path.join(legacyDir, 'brain.db'))
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
    db.exec("INSERT INTO meta(key, value) VALUES('schema_version', '14')")
    db.exec(`CREATE TABLE entities (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'person',
      name TEXT NOT NULL,
      aliases TEXT NOT NULL DEFAULT '',
      attrs TEXT NOT NULL DEFAULT '{}',
      source TEXT NOT NULL DEFAULT 'rule',
      session_id TEXT,
      character_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT
    )`)
    db.exec(
      `INSERT INTO entities(id, kind, name, aliases, character_id, created_at, updated_at)
       VALUES('e-old', 'client', '老李', '老李头,李师傅', 'c-A', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
    )
    db.exec('PRAGMA user_version = 14')
    db.close()
  }
  const legacyCtx = boot(legacyDir)
  const legacyMemory = legacyCtx.get('brainMemory')
  const legacyStore = legacyMemory.entities()
  check('迁移：旧 aliases 文本导入结构化别名与角色认知', () => {
    const aliases = legacyStore.aliases('e-old', { characterId: 'c-A' })
    assert.equal(aliases.length, 2)
    assert.ok(aliases.some((item) => item.text === '李师傅'))
    const knowledge = legacyStore.knowledgeOf('e-old', { characterId: 'c-A' })
    assert.ok(knowledge !== null)
    assert.equal(knowledge.status, 'known')
  })
  legacyCtx.disposeAll()
  closeAllDatabases()

  const legacyCtx2 = boot(legacyDir)
  const legacyMemory2 = legacyCtx2.get('brainMemory')
  check('迁移幂等：重复打开不会重复导入别名', () => {
    const aliases = legacyMemory2.entities().aliases('e-old', { characterId: 'c-A' })
    assert.equal(aliases.length, 2)
  })
  legacyCtx2.disposeAll()

  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
