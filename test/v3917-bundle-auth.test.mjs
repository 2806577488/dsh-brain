/**
 * v3.9.17 任务书回归：仓库内五个插件的内部认证与权限门面（应用层边界）。
 *
 *   node test/v3917-bundle-auth.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  claimBundleIdentity,
  createBundleContext,
  registerBundleService,
  releaseBundleIdentity,
  resolveBundleService,
} from '../src/bundle-auth.js'
import { closeAllDatabases } from '../src/db.js'
import * as memoryPlugin from '../src/plugins/memory.js'
import * as contextPlugin from '../src/plugins/context.js'
import * as uiPlugin from '../ui/index.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

function plainCtx() {
  return { get() { return undefined } }
}

/** 最小插件上下文（systemPrompt/commands/agentDefaultModel 足够 memory+context 挂载）。 */
function createPluginCtx() {
  const services = new Map()
  const disposers = []
  services.set('systemPrompt', { section: () => () => {} })
  services.set('commands', { register: () => () => {} })
  services.set('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test' }) })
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
    inject: (deps, cb) => {
      const names = Array.isArray(deps) ? deps : Object.keys(deps)
      if (names.every((name) => services.get(name) !== undefined)) {
        const dispose = cb()
        if (typeof dispose === 'function') disposers.push(dispose)
      }
    },
    disposeAll() {
      while (disposers.length > 0) {
        try {
          disposers.pop()?.()
        } catch {
          /* 忽略清理错误 */
        }
      }
    },
    services,
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-auth-'))
try {
  check('身份令牌不可重复认领，五个身份各不相同', () => {
    const ctx = plainCtx()
    const memory = claimBundleIdentity(ctx, 'dsh-memory')
    const mood = claimBundleIdentity(ctx, 'dsh-mood')
    const persona = claimBundleIdentity(ctx, 'dsh-persona')
    const context = claimBundleIdentity(ctx, 'dsh-context')
    const ui = claimBundleIdentity(ctx, 'dsh-brain-ui')
    assert.ok(memory && mood && persona && context && ui)
    assert.equal(new Set([memory, mood, persona, context, ui]).size, 5)
    assert.equal(claimBundleIdentity(ctx, 'dsh-memory'), null, '重复认领同一身份应失败')
    assert.equal(claimBundleIdentity(ctx, 'not-a-bundle-plugin'), null)
  })

  check('只有服务拥有者能注册；未授权身份/伪造令牌不能解析', () => {
    const ctx = plainCtx()
    const memory = claimBundleIdentity(ctx, 'dsh-memory')
    const mood = claimBundleIdentity(ctx, 'dsh-mood')
    const context = claimBundleIdentity(ctx, 'dsh-context')
    const service = {
      characterForSession: () => 'self',
      facts: () => [],
      handle: () => ({ raw: true }),
      rememberTurn: () => ({ ok: true }),
    }
    assert.equal(registerBundleService(ctx, mood, 'brainMemory', service), false)
    assert.equal(registerBundleService(ctx, memory, 'brainMood', service), false)
    assert.equal(registerBundleService(ctx, memory, 'brainMemory', service), true)
    assert.equal(registerBundleService(ctx, memory, 'brainMemory', {}), false, '服务名不能被重复注册')
    assert.equal(resolveBundleService(ctx, memory, 'brainMemory'), undefined, 'memory 没有给自己授权任何服务')
    assert.equal(resolveBundleService(ctx, mood, 'brainMood'), undefined, 'mood 不能读自己的门面之外的未注册服务')
    assert.equal(resolveBundleService(ctx, { forged: true }, 'brainMemory'), undefined)
    assert.equal(resolveBundleService(ctx, mood, 'brainMemory').characterForSession('sess'), 'self')
    assert.equal(resolveBundleService(ctx, mood, 'brainMemory').facts, undefined, 'mood 只能取 characterForSession')
    assert.equal(resolveBundleService(ctx, context, 'brainMemory').handle().raw, true, 'context 被授予完整记忆能力')
  })

  check('UI 门面最小权限：可读快照/重置，不能拿 handle/rememberTurn', () => {
    const ctx = plainCtx()
    const memory = claimBundleIdentity(ctx, 'dsh-memory')
    const ui = claimBundleIdentity(ctx, 'dsh-brain-ui')
    const service = {
      dbFile: 'brain.db',
      counts: () => ({ turns: 0 }),
      facts: () => [],
      episodes: () => [],
      turns: () => [],
      recentTurns: () => [],
      snapshot: () => ({}),
      reset: () => ({ ok: true }),
      handle: () => ({ raw: true }),
      rememberTurn: () => ({ ok: true }),
      boundaryFor: () => ({ trusted: true }),
    }
    assert.equal(registerBundleService(ctx, memory, 'brainMemory', service), true)
    const facade = resolveBundleService(ctx, ui, 'brainMemory')
    assert.equal(facade.dbFile, 'brain.db')
    assert.equal(typeof facade.facts, 'function')
    assert.equal(typeof facade.reset, 'function')
    assert.equal(facade.handle, undefined)
    assert.equal(facade.rememberTurn, undefined)
    assert.equal(facade.boundaryFor, undefined)
    assert.equal(facade.turns, undefined, 'UI 白名单不含 turns')
  })

  check('每个 ctx 的认证域相互隔离', () => {
    const ctxA = plainCtx()
    const ctxB = plainCtx()
    const memoryA = claimBundleIdentity(ctxA, 'dsh-memory')
    const moodA = claimBundleIdentity(ctxA, 'dsh-mood')
    const memoryB = claimBundleIdentity(ctxB, 'dsh-memory')
    const moodB = claimBundleIdentity(ctxB, 'dsh-mood')
    registerBundleService(ctxA, memoryA, 'brainMemory', { characterForSession: () => 'A' })
    registerBundleService(ctxB, memoryB, 'brainMemory', { characterForSession: () => 'B' })
    assert.equal(resolveBundleService(ctxA, moodA, 'brainMemory').characterForSession(), 'A')
    assert.equal(resolveBundleService(ctxB, moodB, 'brainMemory').characterForSession(), 'B')
    assert.equal(resolveBundleService(ctxA, moodB, 'brainMemory'), undefined, '跨 ctx 令牌无效')
  })

  check('受限上下文代理：brain* 走权限表，其它服务原样透传', () => {
    const service = { characterForSession: () => 'self', facts: () => ['secret'], handle: () => ({}) }
    const ctx = {
      get(name) {
        if (name === 'brainMemory') return service
        if (name === 'other') return { plain: true }
        return undefined
      },
    }
    const memory = claimBundleIdentity(ctx, 'dsh-memory')
    const mood = claimBundleIdentity(ctx, 'dsh-mood')
    registerBundleService(ctx, memory, 'brainMemory', service)
    const guarded = createBundleContext(ctx, mood)
    assert.equal(guarded.get('brainMemory').characterForSession('s'), 'self')
    assert.equal(guarded.get('brainMemory').facts, undefined)
    assert.equal(guarded.get('brainMemory').handle, undefined)
    assert.deepEqual(guarded.get('other'), { plain: true })
  })

  check('释放身份会同时撤销 provider 与后续解析', () => {
    const ctx = plainCtx()
    const memory = claimBundleIdentity(ctx, 'dsh-memory')
    const mood = claimBundleIdentity(ctx, 'dsh-mood')
    registerBundleService(ctx, memory, 'brainMemory', { characterForSession: () => 'self' })
    assert.equal(releaseBundleIdentity(ctx, memory), true)
    assert.equal(resolveBundleService(ctx, mood, 'brainMemory'), undefined)
    const again = claimBundleIdentity(ctx, 'dsh-memory')
    assert.ok(again, '释放后可以重新认领')
  })

  check('真实插件挂载后认领了身份，context 通过认证代理仍可工作', () => {
    const ctx = createPluginCtx()
    memoryPlugin.apply(ctx, { dataDir: path.join(root, 'one'), maxTextChars: 200 })
    contextPlugin.apply(ctx, { dataDir: path.join(root, 'one') })
    const broker = globalThis[Symbol.for('@shenyue/dsh-brain/bundle-auth/v1')]
    assert.ok(broker !== undefined)
    assert.equal(claimBundleIdentity(ctx, 'dsh-memory'), null, '真实插件应已占用 dsh-memory 身份')
    assert.equal(claimBundleIdentity(ctx, 'dsh-context'), null, '真实插件应已占用 dsh-context 身份')
    const context = ctx.get('brainContext')
    assert.ok(context && typeof context.sectionText === 'function')
    assert.equal(typeof context.sectionText('sess-auth'), 'string', '认证后的 context 仍能读取记忆并组装提示')
    ctx.disposeAll()
    closeAllDatabases()
  })

  // UI 是独立包（不 import src），同样必须通过全局 broker 认领 dsh-brain-ui 身份，
  // 并以受限门面完成 /api/dsh-brain/state 读取；直接用 ctx.get 原始服务的路径不可再被 UI 使用。
  const uiRoot = path.join(root, 'ui')
  const uiCtx = createPluginCtx()
  memoryPlugin.apply(uiCtx, { dataDir: uiRoot, maxTextChars: 200 })
  const routes = []
  uiCtx.services.set('connection', {
    fetch: {
      register(definition) {
        routes.push(definition)
        return () => {
          const index = routes.indexOf(definition)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
  })
  uiPlugin.apply(uiCtx, { dataDir: uiRoot })
  assert.equal(claimBundleIdentity(uiCtx, 'dsh-brain-ui'), null, 'UI 应已认领自己的身份')
  const state = routes.find((route) => route.path === '/api/dsh-brain/state')
  assert.ok(state, 'UI 应注册 state 路由')
  const response = await state.fetch()
  const payload = await response.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.layers.memory, true)
  assert.ok(Array.isArray(payload.facts.user), 'UI 通过受限门面读取 facts')
  uiCtx.disposeAll()
  closeAllDatabases()
  console.log(`ok ${++passed} - UI 通过 dsh-brain-ui 身份与最小权限门面读取 state`)
} finally {
  try {
    closeAllDatabases()
  } catch {
    /* ignore */
  }
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
