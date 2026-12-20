/**
 * dsh-persona：人格收集层 Host 插件入口。
 *
 * 双向人格倾向（用户沟通风格 / 助手自己的倾向）随对话缓慢变化、有界并每天回归基线；
 * 本层零模型调用。
 *
 * v2.3.1：`enabled: false` 时真正什么都不做；重复挂载不重复 provide。
 */

import { createCollector } from '../collect.js'
import { normalizePersonaConfig } from '../config.js'
import { createPersonaService } from '../persona.js'
import { createLayerLog, resolveDataDir } from '../store.js'
import {
  claimBundleIdentity,
  createBundleContext,
  registerBundleService,
  releaseBundleIdentity,
} from '../bundle-auth.js'
import { collectorCharacter, provideLayer, serviceExists } from './util.js'

/** Loader 行 id 里的插件名。 */
export const name = 'dsh-persona'

/** 人格层不依赖任何 DSH 服务。 */
export const inject = []

/**
 * 挂载人格层。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @param {unknown} rawConfig 行配置。
 */
export function apply(ctx, rawConfig) {
  const { config, warnings } = normalizePersonaConfig(rawConfig)
  const dir = resolveDataDir(config.dataDir)
  const log = createLayerLog(dir, 'persona')
  for (const warning of warnings) log('config-warning', { warning })

  if (!config.enabled) {
    log('layer-disabled', { layer: 'persona' })
    return
  }
  if (serviceExists(ctx, 'brainPersona')) {
    log('service-exists', { service: 'brainPersona' })
    return
  }
  const identity = claimBundleIdentity(ctx, 'dsh-persona')
  if (identity === null) {
    log('bundle-auth-claim-failed', { plugin: 'dsh-persona' })
    return
  }
  try {
    ctx.effect(() => () => releaseBundleIdentity(ctx, identity))
  } catch {
    /* 生命周期钩子不可用时仍保留身份 */
  }
  const authCtx = createBundleContext(ctx, identity)

  const service = createPersonaService({ config, log, dir })
  let initFailed = false
  try {
    service.init()
  } catch (error) {
    initFailed = true
    service.markDegraded('init-failed')
    log('init-failed', { message: error?.message ?? String(error) })
  }

  if (!provideLayer(ctx, 'brainPersona', service, log)) {
    releaseBundleIdentity(ctx, identity)
    service.close()
    return
  }
  if (!registerBundleService(ctx, identity, 'brainPersona', service)) {
    log('bundle-service-register-failed', { service: 'brainPersona' })
  }
  if (initFailed) {
    log('layer-degraded', { layer: 'persona', reason: 'init-failed', status: service.health() })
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
      // v2.5.0（Phase 1）/ v3.9.0（P0-01）：人格倾向归属 Pending 首次接收时固定的角色。
      const characterId =
        typeof turn.characterId === 'string' && turn.characterId.length > 0
          ? turn.characterId
          : collectorCharacter(authCtx, turn.sessionId, log)
      if (characterId === null) {
        log('persona-collect-denied', { sessionId: turn.sessionId })
        return { ok: false }
      }
      service.collect({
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
    dynamicsEnabled: config.dynamicsEnabled,
    baselineUser: config.baselineUser,
    baselineSelf: config.baselineSelf,
    collectSubagents: config.collectSubagents,
  })
}
