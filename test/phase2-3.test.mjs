/**
 * Phase 2.3 回归：候选排序、指代解析、低置信隔离、自动 Episode 记录。
 *
 * v3.5.1（Phase 2 解耦）：本套件是**通用门禁**，默认关域，主体用 project/person，
 * 别名文本也用通用措辞（不再借用「病人/病患」等医疗话术）。
 *
 *   node test/phase2-3.test.mjs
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
  memoryPlugin.apply(ctx, { dataDir: dir })
  return ctx
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase2-3-'))

try {
  const ctx = boot(path.join(ROOT, 'live'))
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B', 'c-C'])
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')
  const store = memory.entities()
  const project = store.upsert({ kind: 'project', name: '白鲸项目', characterId: 'c-A' })
  const otherProject = store.upsert({ kind: 'project', name: '星河项目', characterId: 'c-A' })
  const person = store.upsert({ kind: 'person', name: '负责人甲', characterId: 'c-A' })

  check('名字精确匹配 → resolved，且候选排第一', () => {
    const result = memory.resolveTurnEntities('白鲸项目今天评审', { sessionId: 's1' })
    assert.equal(result.status, 'resolved', JSON.stringify(result))
    assert.equal(result.matches[0].entity.id, project.id)
    assert.ok(result.matches[0].reasons.includes('name') || result.matches[0].reasons.includes('mention'))
  })

  check('高置信别名 → resolved', () => {
    memory.entityAddAlias(project.id, { text: '老白', aliasType: 'nickname', confidence: 0.9, sessionId: 's1' })
    const result = memory.resolveTurnEntities('老白来了', { sessionId: 's1' })
    assert.equal(result.status, 'resolved', JSON.stringify(result))
    assert.equal(result.matches[0].entity.id, project.id)
  })

  check('低置信别名 → candidate，不强行确认', () => {
    memory.entityAddAlias(project.id, { text: '那个客户', aliasType: 'description', confidence: 0.6, sessionId: 's1' })
    const result = memory.resolveTurnEntities('那个客户又来了', { sessionId: 's1' })
    assert.equal(result.status, 'candidate', JSON.stringify(result))
    assert.equal(result.matches[0].entity.id, project.id)
  })

  check('同一别名对应多实体 → ambiguous，不自动选择', () => {
    memory.entityAddAlias(project.id, { text: '那位负责人', confidence: 0.9, sessionId: 's1' })
    memory.entityAddAlias(otherProject.id, { text: '那位负责人', confidence: 0.9, sessionId: 's1' })
    const result = memory.resolveTurnEntities('那位负责人怎么样', { sessionId: 's1' })
    assert.equal(result.status, 'ambiguous', JSON.stringify(result))
    assert.ok(result.matches.length >= 2)
  })

  check('指代：先建立焦点，下一轮「他」接回同一实体', () => {
    memory.entityResolveForTurn({ sessionId: 's1', text: '白鲸项目今天评审' })
    const result = memory.resolveTurnEntities('他今天怎么样', { sessionId: 's1' })
    assert.equal(result.status, 'resolved', JSON.stringify(result))
    assert.equal(result.matches[0].entity.id, project.id)
    assert.ok(result.matches[0].reasons.includes('focus'))
  })

  check('无焦点的指代 → unresolved，不猜测', () => {
    memory.setCharacter('s3', 'c-C')
    const result = memory.resolveTurnEntities('他今天怎么样', { sessionId: 's3' })
    assert.equal(result.status, 'unresolved', JSON.stringify(result))
    assert.equal(result.matches.length, 0)
  })

  check('类型过滤：只保留对应 kind 的候选', () => {
    memory.setCharacter('s4', 'c-A')
    memory.entityAddAlias(project.id, { text: '那个对象', confidence: 0.9, sessionId: 's1' })
    const onlyProject = memory.resolveTurnEntities('那个对象进度如何', { sessionId: 's4', kind: 'project' })
    assert.equal(onlyProject.matches[0].entity.kind, 'project')
    const onlyPerson = memory.resolveTurnEntities('那个对象', { sessionId: 's4', kind: 'person' })
    assert.equal(onlyPerson.status, 'unresolved', JSON.stringify(onlyPerson))
    assert.equal(person.kind, 'person')
  })

  check('自动记录：resolved → captured Episode + 参与者，重复 turn 幂等', () => {
    const turn = { id: 'turn-p23-1', sessionId: 's1', user: '白鲸项目今天评审，进度正常' }
    const first = memory.resolveTurnAndRecord(turn, { sessionId: 's1' })
    assert.equal(first.resolution.status, 'resolved', JSON.stringify(first.resolution))
    assert.ok(first.episode !== null)
    assert.equal(first.episode.status, 'captured')
    assert.equal(memory.episodeParticipants(first.episode.id, { sessionId: 's1' }).length, 1)
    const again = memory.resolveTurnAndRecord(turn, { sessionId: 's1' })
    assert.equal(again.episode.id, first.episode.id)
    assert.equal(memory.episodeList({ sessionId: 's1' }).length, 1)
  })

  check('自动记录：candidate/ambiguous → candidate Episode，无错误参与者', () => {
    const weak = memory.resolveTurnAndRecord(
      { id: 'turn-p23-2', sessionId: 's1', user: '那个客户又来了' },
      { sessionId: 's1' },
    )
    assert.equal(weak.resolution.status, 'candidate', JSON.stringify(weak.resolution))
    assert.equal(weak.episode.status, 'candidate')
    assert.equal(memory.episodeParticipants(weak.episode.id, { sessionId: 's1' }).length, 0)

    const ambiguous = memory.resolveTurnAndRecord(
      { id: 'turn-p23-3', sessionId: 's1', user: '那位负责人怎么样' },
      { sessionId: 's1' },
    )
    assert.equal(ambiguous.resolution.status, 'ambiguous', JSON.stringify(ambiguous.resolution))
    assert.equal(ambiguous.episode.status, 'candidate')
    assert.equal(memory.episodeParticipants(ambiguous.episode.id, { sessionId: 's1' }).length, 0)
  })

  check('自动记录：unresolved 不建 Episode', () => {
    const none = memory.resolveTurnAndRecord(
      { id: 'turn-p23-4', sessionId: 's1', user: '今天天气不错' },
      { sessionId: 's1' },
    )
    assert.equal(none.resolution.status, 'unresolved', JSON.stringify(none.resolution))
    assert.equal(none.episode, null)
  })

  check('A/B 隔离：B 解析不到 A 的实体；未绑定 denied', () => {
    const b = memory.resolveTurnEntities('白鲸项目今天评审', { sessionId: 's2' })
    assert.equal(b.status, 'unresolved', JSON.stringify(b))
    const denied = memory.resolveTurnEntities('白鲸项目', { sessionId: 'sess-U' })
    assert.equal(denied.status, 'denied', JSON.stringify(denied))
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
