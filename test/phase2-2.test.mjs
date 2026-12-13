/**
 * Phase 2.2 回归：结构化 Episode、生命周期、参与者、幂等与角色隔离。
 *
 * v3.5.1（Phase 2 解耦）：本套件是**通用门禁**，默认关域，主体改用
 * project/person，参与者角色用核心枚举 owner/observer（不再借用 patient/doctor）。
 *
 *   node test/phase2-2.test.mjs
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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-phase2-2-'))

try {
  const ctx = boot(path.join(ROOT, 'live'))
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['c-A', 'c-B'])
  memory.setCharacter('s1', 'c-A')
  memory.setCharacter('s2', 'c-B')
  const store = memory.entities()
  const project = store.upsert({ kind: 'project', name: '白鲸项目', characterId: 'c-A' })
  const owner = store.upsert({ kind: 'person', name: '负责人乙', characterId: 'c-A' })

  const first = memory.episodeCreate(
    {
      type: 'conversation',
      title: '第一次评审',
      summary: '白鲸项目进入评审',
      startedAt: '2026-01-01T09:00:00.000Z',
      sourceSessionId: 's1',
      sourceTurnId: 't-1',
      participants: [{ entityId: project.id, role: 'owner', confidence: 0.9 }],
    },
    { sessionId: 's1' },
  )
  check('创建/读取：Episode 带类型、标题、来源与时间', () => {
    assert.ok(first !== null)
    assert.equal(first.type, 'conversation')
    assert.equal(first.status, 'captured')
    assert.equal(first.sourceTurnId, 't-1')
    const loaded = memory.episodeGet(first.id, { sessionId: 's1' })
    assert.equal(loaded.id, first.id)
    assert.equal(memory.episodeList({ sessionId: 's1' }).length, 1)
  })

  check('幂等：同一 (character, source_turn_id) 只创建一个', () => {
    const again = memory.episodeCreate(
      { type: 'conversation', title: '重复写入', sourceTurnId: 't-1' },
      { sessionId: 's1' },
    )
    assert.equal(again.id, first.id)
    assert.equal(memory.episodeList({ sessionId: 's1' }).length, 1)
  })

  const second = memory.episodeCreate(
    {
      type: 'task',
      title: '第二次迭代',
      summary: '评审通过，进入开发',
      startedAt: '2026-01-10T09:00:00.000Z',
      sourceTurnId: 't-2',
      participants: [
        { entityId: project.id, role: 'owner', confidence: 0.9 },
        { entityId: owner.id, role: 'observer', confidence: 0.8 },
      ],
    },
    { sessionId: 's1' },
  )
  check('同一实体可以拥有多段独立 Episode', () => {
    const episodes = memory.episodeForEntity(project.id, { sessionId: 's1' })
    assert.equal(episodes.length, 2)
    assert.deepEqual(
      episodes.map((item) => item.id).sort(),
      [first.id, second.id].sort(),
    )
    assert.equal(memory.episodeList({ sessionId: 's1', type: 'task' }).length, 1)
  })

  check('参与者：多角色关联与按实体反查', () => {
    const participants = memory.episodeParticipants(second.id, { sessionId: 's1' })
    assert.equal(participants.length, 2)
    assert.ok(participants.some((item) => item.entityId === owner.id && item.role === 'observer'))
    assert.equal(memory.episodeForEntity(owner.id, { sessionId: 's1' }).length, 1)
  })

  check('生命周期：合法迁移 + 每次变更留审计', () => {
    const path1 = memory.episodeSetStatus(first.id, 'candidate', { sessionId: 's1', reason: 'need-confirm' })
    assert.equal(path1.ok, true)
    const path2 = memory.episodeSetStatus(first.id, 'validated', { sessionId: 's1' })
    const path3 = memory.episodeSetStatus(first.id, 'active', { sessionId: 's1' })
    const path4 = memory.episodeSetStatus(first.id, 'completed', { sessionId: 's1' })
    assert.equal(path2.ok && path3.ok && path4.ok, true)
    const events = memory.episodeEvents(first.id, { sessionId: 's1' })
    assert.equal(events.length, 5) // created + 4 transitions
    assert.equal(events[events.length - 1].toStatus, 'completed')
  })

  check('非法迁移被拒绝，同状态为 no-op', () => {
    const invalid = memory.episodeSetStatus(first.id, 'active', { sessionId: 's1' })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.reason, 'invalid-transition')
    const noop = memory.episodeSetStatus(second.id, 'captured', { sessionId: 's1' })
    assert.equal(noop.ok, true)
    assert.equal(noop.changed, false)
  })

  check('A/B 隔离：B 不能读、不能关联 A 的 Episode', () => {
    assert.equal(memory.episodeGet(first.id, { sessionId: 's2' }), null)
    assert.deepEqual(memory.episodeList({ sessionId: 's2' }), [])
    assert.deepEqual(memory.episodeParticipants(first.id, { sessionId: 's2' }), [])
    assert.deepEqual(memory.episodeEvents(first.id, { sessionId: 's2' }), [])
    assert.equal(memory.episodeLinkEntity(first.id, project.id, { sessionId: 's2' }), null)
  })

  check('未绑定会话：创建/查询/改状态全部拒绝', () => {
    const created = memory.episodeCreate({ title: '未绑定' }, { sessionId: 'sess-U' })
    assert.equal(created, null)
    assert.deepEqual(memory.episodeList({ sessionId: 'sess-U' }), [])
    assert.equal(memory.episodeGet(first.id, { sessionId: 'sess-U' }), null)
    const status = memory.episodeSetStatus(first.id, 'archived', { sessionId: 'sess-U' })
    assert.equal(status.ok, false)
    assert.equal(status.reason, 'denied')
  })

  check('参与者归属校验：别的角色的实体会被忽略', () => {
    const foreign = memory.entities().upsert({ kind: 'person', name: '外人', characterId: 'c-B' })
    const episode = memory.episodeCreate(
      {
        type: 'event',
        title: '带外来参与者',
        sourceTurnId: 't-3',
        participants: [
          { entityId: project.id, role: 'owner' },
          { entityId: foreign.id, role: 'observer' },
        ],
      },
      { sessionId: 's1' },
    )
    const participants = memory.episodeParticipants(episode.id, { sessionId: 's1' })
    assert.equal(participants.length, 1)
    assert.equal(participants[0].entityId, project.id)
  })

  check('归档后仍可检索（状态过滤生效）', () => {
    const archived = memory.episodeSetStatus(second.id, 'archived', { sessionId: 's1' })
    assert.equal(archived.ok, true)
    assert.equal(memory.episodeList({ sessionId: 's1', status: 'archived' }).length, 1)
    assert.ok(memory.episodeForEntity(project.id, { sessionId: 's1' }).some((item) => item.id === second.id))
  })

  ctx.disposeAll()
  closeAllDatabases()
  console.log(`\n全部通过：${passed} 项`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
