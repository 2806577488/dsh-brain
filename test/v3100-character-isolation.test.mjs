/**
 * v3.10.0 任务书 P0 回归：人格自动演化完整角色隔离。
 *
 *   node test/v3100-character-isolation.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeAllDatabases } from '../src/db.js'
import { createConsolidator } from '../src/consolidator.js'
import { runCharacterStep } from '../src/character.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import { seedCharacters } from './character-fixture.mjs'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}
async function checkAsync(name, fn) {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

function createCtx(llm) {
  const services = new Map()
  const disposers = []
  const handlers = new Map()
  services.set('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'fake-model' }) })
  return {
    get(name) {
      if (name === 'llm') return llm
      return services.get(name)
    },
    provide(name, value) {
      services.set(name, value)
      return () => services.delete(name)
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const index = list.indexOf(handler)
        if (index >= 0) list.splice(index, 1)
      }
    },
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
      handlers.clear()
    },
  }
}

let holdCharacter = null
const fakeLlm = {
  async prepareCall(config) {
    return {
      config: { ...config },
      stream(options) {
        const system = String(options.system ?? '')
        const body = JSON.stringify(options.messages ?? [])
        if (system.includes('自我定义') && holdCharacter !== null && body.includes('ASYNC_HOLD')) {
          holdCharacter.started?.()
          return (async function* generate() {
            await new Promise((resolve) => {
              holdCharacter.release = resolve
            })
            const text = 'ASYNC_A 的定义：在等待期间被改写的 A 角色'
            for (const ch of text) yield { type: 'text-delta', index: 0, text: ch }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        let text = '通用角色定义'
        if (system.includes('自我定义')) {
          if (body.includes('A_ONLY')) text = 'A_PRIVATE 的角色定义：冷静、直接、关注结构'
          else if (body.includes('B_ONLY')) text = 'B_PRIVATE 的角色定义：温暖、健谈、关注感受'
          else if (body.includes('ASYNC_HOLD')) text = 'ASYNC_A 的定义：在等待期间被改写的 A 角色'
        }
        return (async function* generate() {
          for (const ch of text) yield { type: 'text-delta', index: 0, text: ch }
          yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }
  },
}

async function waitFor(label, predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${label}`)
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-v3100-char-'))
const baseConfig = {
  consolidateEnabled: true,
  consolidateMode: 'rule',
  consolidateEveryTurns: 99,
  idleConsolidateMs: 0,
  entityEnabled: false,
  entityExtractMode: 'off',
  characterEnabled: true,
  characterReviseEveryTurns: 1,
}
const results = []
try {
  const ctx = createCtx(fakeLlm)
  memoryPlugin.apply(ctx, { dataDir: path.join(ROOT, 'live'), maxTextChars: 500 })
  const memory = ctx.get('brainMemory')
  seedCharacters(memory, ['self', 'c-A', 'c-B', 'c-AsyncA', 'c-AsyncB', 'c-VA', 'c-VB'])
  const consolidator = createConsolidator({ ctx, config: baseConfig, log: () => {} })

  // ── 1. A、B 独立人格：两个角色的证据/版本互不混入 ─────────────────────────
  assert.ok(memory.setCharacter('s-a', 'c-A') !== null)
  assert.ok(memory.setCharacter('s-b', 'c-B') !== null)
  memory.rememberTurn({
    user: 'A_ONLY 我在做纯逻辑；这是我私人的 A 证据',
    assistant: 'A_ONLY 我保持冷静',
    sessionId: 's-a',
    seq: 1,
    characterId: 'c-A',
  })
  memory.rememberTurn({
    user: 'B_ONLY 我在聊感受；这是我私人的 B 证据',
    assistant: 'B_ONLY 我表达温暖',
    sessionId: 's-b',
    seq: 1,
    characterId: 'c-B',
  })
  const turnA = memory.turns({ sessionId: 's-a' })[0]
  const turnB = memory.turns({ sessionId: 's-b' })[0]
  assert.ok(turnA && turnB)
  await consolidator.consolidateNow('s-a', { reason: 'manual' })
  await waitFor('c-A 人格版本', () => memory.characterVersions('c-A', 10).length >= 1)
  await consolidator.consolidateNow('s-b', { reason: 'manual' })
  await waitFor('c-B 人格版本', () => memory.characterVersions('c-B', 10).length >= 1)

  const rowA = memory.characterRow('c-A')
  const rowB = memory.characterRow('c-B')
  const versionsA = memory.characterVersions('c-A', 10)
  const versionsB = memory.characterVersions('c-B', 10)
  check('P0-A/B 独立人格定义：A 只含 A_PRIVATE，B 只含 B_PRIVATE', () => {
    assert.ok(rowA.definition.includes('A_PRIVATE') && !rowA.definition.includes('B_PRIVATE'))
    assert.ok(rowB.definition.includes('B_PRIVATE') && !rowB.definition.includes('A_PRIVATE'))
  })
  check('P0-A/B 独立版本：A 版本只引用 A 轮次，B 只引用 B 轮次', () => {
    assert.equal(versionsA.length, 1)
    assert.equal(versionsB.length, 1)
    assert.deepEqual(versionsA[0].evidenceTurnIds, [turnA.id])
    assert.deepEqual(versionsB[0].evidenceTurnIds, [turnB.id])
    assert.ok(!JSON.stringify(versionsA).includes(turnB.id))
    assert.ok(!JSON.stringify(versionsB).includes(turnA.id))
    assert.equal(versionsA[0].previousVersion, 0)
    assert.equal(versionsB[0].previousVersion, 0)
  })

  // ── 2. 异步人格更新：A 的模型调用尚未结束时切换到 B，结果仍写 A ─────────────
  let startedResolve
  const started = new Promise((resolve) => {
    startedResolve = resolve
  })
  holdCharacter = { started: startedResolve, release: null }
  assert.ok(memory.setCharacter('s-async', 'c-AsyncA') !== null)
  memory.rememberTurn({
    user: 'ASYNC_HOLD 我在等待模型返回',
    assistant: 'ASYNC_HOLD 好的',
    sessionId: 's-async',
    seq: 1,
    characterId: 'c-AsyncA',
  })
  await consolidator.consolidateNow('s-async', { reason: 'manual' })
  await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error('LLM 未启动')), 1000))])
  await waitFor('LLM 挂起等待 release', () => holdCharacter !== null && typeof holdCharacter.release === 'function')
  // 模型调用悬而未决时，用户把 session 切到 B。
  assert.ok(memory.setCharacter('s-async', 'c-AsyncB') !== null)
  const release = holdCharacter.release
  assert.equal(typeof release, 'function')
  release()
  await waitFor('c-AsyncA 人格版本', () => memory.characterVersions('c-AsyncA', 10).length >= 1)
  holdCharacter = null
  check('P0-异步人格更新：切到 B 后 A 的模型结果仍只写 A，B 未生成人格版本', () => {
    const asyncA = memory.characterRow('c-AsyncA')
    const asyncB = memory.characterRow('c-AsyncB')
    assert.ok(asyncA.definition.includes('ASYNC_A'))
    assert.equal(memory.characterVersions('c-AsyncB', 10).length, 0, '异步更新串写到了 B')
    assert.equal((asyncB?.version ?? 0), 0)
  })

  // ── 3. 历史版本：A、B 各自多个版本，来源不跨角色 ──────────────────────────
  await checkAsync('P0-历史版本：A/B 各有 2 版且 previousVersion、来源不跨角色', async () => {
    memory.rememberTurn({
      user: 'A_ONLY 第二轮：我继续只做结构分析',
      assistant: 'A_ONLY 我保持冷静',
      sessionId: 's-a',
      seq: 2,
      characterId: 'c-A',
    })
    memory.rememberTurn({
      user: 'B_ONLY 第二轮：我继续只聊感受',
      assistant: 'B_ONLY 我表达温暖',
      sessionId: 's-b',
      seq: 2,
      characterId: 'c-B',
    })
    await consolidator.consolidateNow('s-a', { reason: 'manual' })
    await waitFor('c-A v2', () => memory.characterVersions('c-A', 10).length >= 2)
    await consolidator.consolidateNow('s-b', { reason: 'manual' })
    await waitFor('c-B v2', () => memory.characterVersions('c-B', 10).length >= 2)
    const vA = memory.characterVersions('c-A', 10)
    const vB = memory.characterVersions('c-B', 10)
    assert.equal(vA.length, 2)
    assert.equal(vB.length, 2)
    assert.equal(vA[0].previousVersion, 1)
    assert.equal(vB[0].previousVersion, 1)
    assert.equal(vA[0].version, 2)
    assert.equal(vB[0].version, 2)
    const idsA = new Set(vA.flatMap((v) => v.evidenceTurnIds))
    const idsB = new Set(vB.flatMap((v) => v.evidenceTurnIds))
    for (const id of idsA) assert.ok(id.startsWith('turn-s-a-'), `A 版本含其他角色轮次 ${id}`)
    for (const id of idsB) assert.ok(id.startsWith('turn-s-b-'), `B 版本含其他角色轮次 ${id}`)
    assert.ok(!idsA.has(idsB.values().next().value))
    assert.ok(vA.every((v) => v.sourceAlgorithm && v.sourceModel === 'fake-model'))
  })

  // ── 4. 多角色无显式 characterId：不得静默回退 self ────────────────────────
  await checkAsync('P0-多角色默认回退：characterRow/versions/save/needsRevision/runCharacterStep 均安全拒绝', async () => {
    assert.equal(memory.characterRow(), null)
    assert.deepEqual(memory.characterVersions(5), [])
    const saved = memory.saveCharacter({ definition: '不该写进 self', evidenceTurns: 1 })
    assert.equal(saved.ok, false)
    assert.equal(saved.reason, 'character-required')
    assert.equal(memory.renameCharacter({ name: '不该改 self' }), null)
    const decision = memory.characterNeedsRevision(5, 1)
    assert.equal(decision.needed, false)
    assert.equal(decision.reason, 'character-required')
    const refusedStep = await runCharacterStep({
      ctx,
      config: baseConfig,
      memory,
      log: () => {},
      mode: 'bootstrap',
      payload: { evidenceTurns: 1, evidenceTexts: ['不该生成任何角色人格'] },
    })
    assert.equal(refusedStep.ok, false)
    assert.equal(refusedStep.reason, 'character-required')
  })

  // Character Store 显式 characterId 重载（save(characterId, input) / versions(limit, characterId)）
  check('P0-Character Store 显式作用域：save(characterId, input)/get/versions 只写该角色', () => {
    const store = memory.characters()
    const savedA = store.save('c-VA', { definition: 'VA 的独立人格', evidenceTurns: 1, sourceAlgorithm: 'llm' })
    const savedB = store.save('c-VB', { definition: 'VB 的独立人格', evidenceTurns: 2, sourceAlgorithm: 'llm' })
    assert.equal(savedA.ok, true)
    assert.equal(savedB.ok, true)
    assert.equal(savedA.version, 1)
    assert.equal(savedB.version, 1)
    assert.ok(store.get('c-VA').definition.includes('VA 的独立人格'))
    assert.ok(store.get('c-VB').definition.includes('VB 的独立人格'))
    assert.equal(store.versions(10, 'c-VA').length, 1)
    assert.equal(store.versions(10, 'c-VB').length, 1)
    assert.ok(!JSON.stringify(store.versions(10, 'c-VA')).includes('VB 的独立人格'))
    // store 直调缺省仍作为单角色兼容，但 memory 服务面在上面已经拒绝多角色回退。
    assert.equal(store.get().id, 'self')
  })
} finally {
  try {
    closeAllDatabases()
  } catch {
    /* ignore */
  }
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
