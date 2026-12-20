/**
 * dsh-mood：情绪层 Host 插件入口。
 *
 * 双向情绪（用户状态 / 助手状态）随采集到的对话更新，先时间衰减再按规则小幅增减；
 * 本层零模型调用，也不保存任何个人原文（只保留数值与原因）。
 *
 * v2.3.1：`enabled: false` 时真正什么都不做（不建库、不 provide、不订阅）；
 * 兼容入口与 bundle 行同时挂载时不会重复 provide。
 */

import { createCollector } from '../collect.js'
import { normalizeMoodConfig } from '../config.js'
import { createMoodService } from '../mood.js'
import { createLayerLog, resolveDataDir } from '../store.js'
import {
  claimBundleIdentity,
  createBundleContext,
  registerBundleService,
  releaseBundleIdentity,
} from '../bundle-auth.js'
import { collectorCharacter, provideLayer, serviceExists } from './util.js'

/** Loader 行 id 里的插件名。 */
export const name = 'dsh-mood'

/** 情绪层不依赖任何 DSH 服务。 */
export const inject = []

/**
 * 挂载情绪层。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @param {unknown} rawConfig 行配置。
 */
export function apply(ctx, rawConfig) {
  const { config, warnings } = normalizeMoodConfig(rawConfig)
  const dir = resolveDataDir(config.dataDir)
  const log = createLayerLog(dir, 'mood')
  for (const warning of warnings) log('config-warning', { warning })

  if (!config.enabled) {
    log('layer-disabled', { layer: 'mood' })
    return
  }
  if (serviceExists(ctx, 'brainMood')) {
    log('service-exists', { service: 'brainMood' })
    return
  }
  const identity = claimBundleIdentity(ctx, 'dsh-mood')
  if (identity === null) {
    log('bundle-auth-claim-failed', { plugin: 'dsh-mood' })
    return
  }
  try {
    ctx.effect(() => () => releaseBundleIdentity(ctx, identity))
  } catch {
    /* 生命周期钩子不可用时仍保留身份 */
  }
  const authCtx = createBundleContext(ctx, identity)

  const service = createMoodService({ config, log, dir })
  let initFailed = false
  try {
    service.init()
  } catch (error) {
    initFailed = true
    service.markDegraded('init-failed')
    log('init-failed', { message: error?.message ?? String(error) })
  }

  if (!provideLayer(ctx, 'brainMood', service, log)) {
    releaseBundleIdentity(ctx, identity)
    service.close()
    return
  }
  if (!registerBundleService(ctx, identity, 'brainMood', service)) {
    log('bundle-service-register-failed', { service: 'brainMood' })
  }
  if (initFailed) {
    log('layer-degraded', { layer: 'mood', reason: 'init-failed', status: service.health() })
    return
  }

  const collector = createCollector({
    ctx,
    config,
    log,
    resolveCharacter: (sessionId) => collectorCharacter(authCtx, sessionId, log),
    getLastSeq: (sessionId) => service.getLastSeq(sessionId),
    setLastSeq: (sessionId, seq) => service.setLastSeq(sessionId, seq),
    getPending: (sessionId, characterId) => service.getPending(sessionId, characterId),
    setPending: (sessionId, pending) => service.setPending(sessionId, pending),
    clearPending: (sessionId, characterId) => service.clearPending(sessionId, characterId),
    onTurn: (turn) => {
      // v2.5.0（Phase 1）/ v3.9.0（P0-01）：情绪归属 Pending 首次接收时固定的角色。
      const characterId =
        typeof turn.characterId === 'string' && turn.characterId.length > 0
          ? turn.characterId
          : collectorCharacter(authCtx, turn.sessionId, log)
      if (characterId === null) {
        log('mood-collect-denied', { sessionId: turn.sessionId })
        return { ok: false }
      }
      service.update({
        userText: turn.user,
        assistantText: turn.assistant,
        characterId,
        sourceSessionId: turn.sessionId,
        sourceSeq: turn.seq,
      })
      return { ok: true }
    },
  })
  collector.subscribe()
  ctx.effect(() => () => collector.dispose())

  ctx.effect(() => () => service.close())

  log('plugin-apply', {
    dir,
    enabled: config.enabled,
    moodDecayMinutes: config.moodDecayMinutes,
    historyLimit: config.historyLimit,
    collectSubagents: config.collectSubagents,
  })
}
