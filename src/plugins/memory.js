/**
 * dsh-memory：记忆层 Host 插件入口。
 *
 * 归一化 config → 创建双向记忆服务 → 挂成 `brainMemory` → 订阅 `session/event`
 * 自动采集（用户消息 + 助手回复配对成轮）→ 记忆层自行低频做事实抽取 / 滚动摘要
 * （异步、失败静默，绝不阻塞 DSH）。
 *
 * v2.3.1：`enabled: false` 时真正什么都不做（不建库、不迁移、不 provide、不订阅）；
 * 兼容入口与 bundle 行同时挂载时不会重复 provide。
 */

import { createCollector } from '../collect.js'
import { normalizeMemoryConfig } from '../config.js'
import { createMemoryService } from '../memory.js'
import { createLayerLog, resolveDataDir } from '../store.js'
import {
  claimBundleIdentity,
  registerBundleService,
  releaseBundleIdentity,
} from '../bundle-auth.js'
import { provideLayer, serviceExists } from './util.js'

/** Loader 行 id 里的插件名。 */
export const name = 'dsh-memory'

/** 记忆层不硬依赖任何 DSH 服务：LLM 只在低频旁路任务里用 `ctx.get('llm')`，缺失就跳过。 */
export const inject = []

/**
 * 挂载记忆层。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @param {unknown} rawConfig 行配置。
 */
export function apply(ctx, rawConfig) {
  const { config, warnings } = normalizeMemoryConfig(rawConfig)
  const dir = resolveDataDir(config.dataDir)
  const log = createLayerLog(dir, 'memory')
  for (const warning of warnings) log('config-warning', { warning })

  if (!config.enabled) {
    log('layer-disabled', { layer: 'memory' })
    return
  }
  if (serviceExists(ctx, 'brainMemory')) {
    log('service-exists', { service: 'brainMemory' })
    return
  }
  const identity = claimBundleIdentity(ctx, 'dsh-memory')
  if (identity === null) {
    log('bundle-auth-claim-failed', { plugin: 'dsh-memory' })
    return
  }
  try {
    ctx.effect(() => () => releaseBundleIdentity(ctx, identity))
  } catch {
    /* 生命周期钩子不可用时仍保留身份 */
  }

  const service = createMemoryService({ ctx, config, log, dir })
  let initFailed = false
  try {
    service.init()
  } catch (error) {
    initFailed = true
    service.markDegraded('init-failed')
    log('init-failed', { message: error?.message ?? String(error) })
  }

  if (!provideLayer(ctx, 'brainMemory', service, log)) {
    releaseBundleIdentity(ctx, identity)
    service.close()
    return
  }
  if (!registerBundleService(ctx, identity, 'brainMemory', service)) {
    log('bundle-service-register-failed', { service: 'brainMemory' })
  }

  // v2.5.0（Phase 1 / D3）：初始化失败仍提供 health 面，但不订阅采集、不读写任何角色记忆。
  if (initFailed) {
    log('layer-degraded', { layer: 'memory', reason: 'init-failed', status: service.health() })
    return
  }

  const collector = createCollector({
    ctx,
    config,
    log,
    resolveCharacter: (sessionId) => service.characterForSession(sessionId),
    getLastSeq: (sessionId) => service.getLastSeq(sessionId),
    setLastSeq: (sessionId, seq) => service.setLastSeq(sessionId, seq),
    getPending: (sessionId, characterId) => service.getPending(sessionId, characterId),
    setPending: (sessionId, pending) => service.setPending(sessionId, pending),
    clearPending: (sessionId, characterId) => service.clearPending(sessionId, characterId),
    onSystemEvent: (event) => service.rememberEvent(event),
    onTurn: (turn) => {
      const result = service.rememberTurn(turn)
      if (result?.ok !== true) return result
      if (service.dueForFacts()) {
        service.runFactExtraction().catch((error) => {
          try {
            log('fact-extract-failed', { message: error?.message ?? String(error) })
          } catch {
            /* 静默 */
          }
        })
      }
      if (service.dueForSummary()) {
        service.runSummary().catch((error) => {
          try {
            log('summary-failed', { message: error?.message ?? String(error) })
          } catch {
            /* 静默 */
          }
        })
      }
      return result
    },
  })
  service.setCollectorStats(() => collector.stats())
  collector.subscribe()
  ctx.effect(() => () => collector.dispose())

  ctx.effect(() => () => service.close())

  log('plugin-apply', {
    dir,
    enabled: config.enabled,
    maxTurns: config.maxTurns,
    summaryEnabled: config.summaryEnabled,
    summaryThreshold: config.summaryThreshold,
    factExtractInterval: config.factExtractInterval,
    factExtractMode: config.factExtractMode,
    maxFactsPerSide: config.maxFactsPerSide,
    recallLearning: {
      enabled: config.recallLearningEnabled,
      mode: config.recallLearningMode,
    },
    collect: {
      collectSubagents: config.collectSubagents,
      excludeSessionIdPattern: config.excludeSessionIdPattern,
      includeSessions: [...config.includeSessions],
      maxTextChars: config.maxTextChars,
    },
  })
}
