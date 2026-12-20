/**
 * @shenyue/dsh-brain-ui —— 「设置 → 大脑」的 Host 半。
 *
 * 为什么单独成一个包：DSH 的 client-modules 只允许**一个包对应一个 Loader 源**
 * （同一 package name 解析出多个 active Loader source 会被判冲突、整个客户端模块被丢弃）。
 * 大脑的 4 个 Host 层是 4 个独立行，所以它们的包不能同时挂 `dsh.client`；
 * 界面单独成包、只留一行，客户端那半才注册得上。
 *
 * 职责：
 *   1. `GET  /api/dsh-brain/state`     记忆 / 情绪 / 人格 / 上下文状态快照（只读数据）；
 *   2. `GET  /api/dsh-brain/settings`  五行插件的当前配置（可改项的值）；
 *   3. `POST /api/dsh-brain/action`    立即整理 / 重置记忆 / **保存配置**（走 ctx.configEditor 写回 profile）。
 *
 * 配置写回用的是宿主自己的 configEditor：和设置页里改插件配置是同一条 Loader 路径，
 * 不是自己另写一份配置文件。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Loader 行 id 里的插件名。 */
export const name = 'dsh-brain-ui'

/** connection 用可选项读取。 */
export const inject = []

/** 路由路径（客户端 client.js 写死同一份）。 */
const STATE_PATH = '/api/dsh-brain/state'
const SETTINGS_PATH = '/api/dsh-brain/settings'
const ACTION_PATH = '/api/dsh-brain/action'

/** 可配置的行（与 cordis.patch.yml 的 id 一致）。 */
const ROWS = ['dsh-memory', 'dsh-mood', 'dsh-persona', 'dsh-context', 'dsh-brain-ui']

/** 重置需要这个确认词。 */
const RESET_CONFIRM = 'RESET'

/** 与 src/bundle-auth.js 共用的全局 broker symbol（UI 是独立包，不直接 import src）。 */
const BUNDLE_AUTH_SYMBOL = Symbol.for('@shenyue/dsh-brain/bundle-auth/v1')

/** ctx -> 本 UI 插件认领到的身份令牌。 */
const bundleIdentities = new WeakMap()

const DEFAULT_CONFIG = {
  enabled: true,
  dataDir: '',
  factsLimit: 60,
  episodesLimit: 10,
  turnsLimit: 8,
  maxTextChars: 160,
  allowReset: true,
}

/**
 * 归一化行配置（非法值回落默认，永不抛）。
 * @param {unknown} raw 行 config。
 * @returns {{config: typeof DEFAULT_CONFIG, warnings: string[]}}
 */
function normalizeUiConfig(raw) {
  const warnings = []
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const config = { ...DEFAULT_CONFIG }
  for (const key of ['enabled', 'allowReset']) {
    if (source[key] === undefined) continue
    if (typeof source[key] !== 'boolean') {
      warnings.push(`${key} 需要布尔值，已回落默认`)
      continue
    }
    config[key] = source[key]
  }
  if (typeof source.dataDir === 'string') config.dataDir = source.dataDir
  for (const key of ['factsLimit', 'episodesLimit', 'turnsLimit', 'maxTextChars']) {
    if (source[key] === undefined) continue
    const value = Number(source[key])
    if (!Number.isFinite(value) || value < 0) {
      warnings.push(`${key} 需要非负数字，已回落默认`)
      continue
    }
    config[key] = Math.floor(value)
  }
  return { config, warnings }
}

/** 数据目录（与大脑四层保持一致：默认 `%USERPROFILE%\.dsh\dsh-brain`）。 */
function resolveDataDir(configured) {
  return typeof configured === 'string' && configured.trim().length > 0
    ? configured.trim()
    : path.join(os.homedir(), '.dsh', 'dsh-brain')
}

/** 与四层共用的 JSONL 日志（写在同一个 brain.log 里）。 */
function createLayerLog(dir, layer) {
  const file = path.join(dir, 'brain.log')
  const rotateBytes = 2 * 1024 * 1024
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    /* 目录建不出来就只打控制台 */
  }
  return (event, data = {}) => {
    const entry = { ts: new Date().toISOString(), layer, event, ...data }
    console.log(`[${layer}] ${JSON.stringify(entry)}`)
    try {
      const stat = fs.statSync(file, { throwIfNoEntry: false })
      if (stat && stat.size > rotateBytes) fs.renameSync(file, `${file}.1`)
    } catch {
      /* 滚动失败就继续追加 */
    }
    try {
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch {
      /* 日志失败不影响主流程 */
    }
  }
}

/** 截断文本，避免把整段原文塞进浏览器。 */
function clip(text, limit) {
  const value = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(1, limit - 1))}…`
}

/** 读一个服务/取值，异常一律给兜底值。 */
function safe(read, fallback) {
  try {
    const value = read()
    return value === undefined ? fallback : value
  } catch {
    return fallback
  }
}

/**
 * 取一个宿主服务（不存在时返回 undefined）。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @param {string} serviceName 服务名。
 */
function layer(ctx, serviceName) {
  try {
    if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function') return undefined
    // v3.9.17（五插件内部认证）：brain* 服务只能通过本 UI 的身份令牌解析；
    // 未认领身份/无权限的服务一律返回 undefined（不再直接 ctx.get 原始服务）。
    if (typeof serviceName === 'string' && serviceName.startsWith('brain')) {
      const broker = globalThis[BUNDLE_AUTH_SYMBOL]
      if (broker !== undefined && broker !== null) {
        const token = bundleIdentities.get(ctx)
        if (token === undefined) return undefined
        return broker.resolve(ctx, token, serviceName) ?? undefined
      }
    }
    return ctx.get(serviceName) ?? undefined
  } catch {
    return undefined
  }
}

/** JSON 响应（不缓存：快照每次都要新的）。 */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/** 事实精简。 */
function trimFacts(facts, maxChars, limit) {
  const list = Array.isArray(facts) ? facts : []
  return list.slice(0, limit).map((fact) => ({
    text: clip(fact?.text, maxChars),
    kind: String(fact?.kind ?? 'other'),
    side: String(fact?.side ?? ''),
    weight: Number(fact?.weight) || 0,
    conf: Number(fact?.conf) || 0,
    sourceKind: String(fact?.sourceKind ?? 'consolidated'),
    scopeKind: String(fact?.scopeKind ?? 'global'),
    lastSeenAt: fact?.lastSeenAt ?? null,
  }))
}

/** 情节精简。 */
function trimEpisodes(episodes, maxChars, limit) {
  const list = Array.isArray(episodes) ? episodes : []
  return list.slice(0, limit).map((episode) => ({
    at: episode?.at ?? null,
    summary: clip(episode?.summary, maxChars),
    salience: Number(episode?.salience) || 0,
    turnIds: Array.isArray(episode?.turnIds) ? episode.turnIds.length : 0,
  }))
}

/** 轮次精简。 */
function trimTurns(turns, maxChars, limit) {
  const list = Array.isArray(turns) ? turns : []
  return list.slice(0, limit).map((turn) => ({
    at: turn?.at ?? null,
    sessionId: String(turn?.sessionId ?? ''),
    user: clip(turn?.user, maxChars),
    assistant: clip(turn?.assistant, maxChars),
    consolidated: Number(turn?.consolidated) || 0,
    archived: Number(turn?.archived) || 0,
  }))
}

/** 上下文层快照 → 界面要的少量字段。 */
function trimRuntime(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object') return null
  return {
    enabled: snapshot.enabled === true,
    registered: snapshot.registered === true,
    maxChars: Number(snapshot.maxChars) || 0,
    workingMemoryMaxChars: Number(snapshot.workingMemoryMaxChars) || 0,
    consolidated: Number(snapshot.consolidated) || 0,
    unconsolidated: Number(snapshot.unconsolidated) || 0,
    episodes: Number(snapshot.episodes) || 0,
    lastConsolidateAt: snapshot.lastConsolidateAt ?? null,
    archive: {
      enabled: snapshot.archive?.enabled === true,
      dryRun: snapshot.archive?.dryRun === true,
      archivedTurns: Number(snapshot.archive?.archivedTurns) || 0,
      archives: Number(snapshot.archive?.archives) || 0,
    },
    role: {
      enabled: snapshot.role?.enabled === true,
      chars: Number(snapshot.role?.chars) || 0,
    },
    character: {
      enabled: snapshot.character?.enabled === true,
      registered: snapshot.character?.registered === true,
      chars: Number(snapshot.character?.chars) || 0,
    },
  }
}

/**
 * 组装界面快照（只读数据）。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @param {typeof DEFAULT_CONFIG} config 归一化后的配置。
 * @param {string} dir 数据目录。
 * @returns {object} 可直接 JSON 化的快照。
 */
function buildState(ctx, config, dir) {
  const memory = layer(ctx, 'brainMemory')
  const mood = layer(ctx, 'brainMood')
  const persona = layer(ctx, 'brainPersona')
  const context = layer(ctx, 'brainContext')
  return {
    ok: true,
    at: new Date().toISOString(),
    dir,
    dbFile: safe(() => memory?.dbFile ?? null, null) ?? null,
    layers: {
      memory: memory !== undefined,
      mood: mood !== undefined,
      persona: persona !== undefined,
      context: context !== undefined,
    },
    counts: safe(() => memory?.counts() ?? null, null),
    facts: {
      user: trimFacts(safe(() => memory?.facts('user') ?? [], []), config.maxTextChars, config.factsLimit),
      self: trimFacts(safe(() => memory?.facts('self') ?? [], []), config.maxTextChars, config.factsLimit),
    },
    episodes: trimEpisodes(
      safe(() => memory?.episodes(config.episodesLimit) ?? [], []),
      config.maxTextChars,
      config.episodesLimit,
    ),
    turns: trimTurns(
      safe(() => memory?.recentTurns(config.turnsLimit) ?? [], []),
      config.maxTextChars,
      config.turnsLimit,
    ),
    mood: safe(() => mood?.current() ?? null, null),
    persona: safe(
      () => ({ traits: persona?.traits() ?? null, baseline: persona?.baseline() ?? null }),
      null,
    ),
    config: {
      archiveEnabled: safe(() => context?.config?.archiveEnabled === true, false),
      archiveDryRun: safe(() => context?.config?.archiveDryRun !== false, true),
      roleEnabled: safe(() => context?.config?.roleEnabled === true, false),
      characterEnabled: safe(() => context?.config?.characterEnabled === true, false),
      feltEnabled: safe(() => context?.config?.feltEnabled === true, false),
      accessScoring: safe(() => String(context?.config?.accessScoring ?? 'shadow'), 'shadow'),
    },
    runtime: trimRuntime(safe(() => context?.snapshot() ?? null, null)),
  }
}

/** 从 Loader 条目里认出属于某一行的那条（不同 Loader 版本字段名不完全一致）。 */
function findEntry(entries, row) {
  for (const entry of entries) {
    const candidates = [
      entry?.options?.id,
      entry?.id,
      entry?.patchId,
      entry?.options?.patchId,
    ]
    for (const candidate of candidates) {
      if (candidate === row) return entry
    }
    const entryName = entry?.options?.name
    if (typeof entryName === 'string') {
      if (row.startsWith('dsh-brain-ui') && entryName === '@shenyue/dsh-brain-ui') return entry
      if (entryName === `@shenyue/dsh-brain/plugins/${row.replace('dsh-', '')}`) return entry
    }
  }
  return undefined
}

/**
 * 读五行插件的当前配置（继承层 + profile 覆盖层合并后的效果值）。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @returns {object} 设置快照。
 */
function buildSettings(ctx) {
  const editor = layer(ctx, 'configEditor')
  if (editor === undefined || typeof editor.entries !== 'function') {
    return { ok: true, available: false, rows: {}, at: new Date().toISOString() }
  }
  const configuration = safe(() => editor.configuration?.() ?? [], [])
  const entries = safe(() => editor.entries() ?? [], [])
  /** @type {Record<string, Record<string, unknown>>} */
  const rows = {}
  for (const row of ROWS) {
    const found = configuration.find((item) => findEntry([item?.entry], row) !== undefined)
    const inherited = found?.inherited !== null && typeof found?.inherited === 'object' ? found.inherited : {}
    const override = found?.override !== null && typeof found?.override === 'object' ? found.override : {}
    const entry = found?.entry ?? findEntry(entries, row)
    const own = entry?.options?.config
    const current = own !== null && typeof own === 'object' ? own : {}
    rows[row] = {
      // 优先级：显式覆盖 > 入口当前值 > 继承（bundle 默认）
      ...inherited,
      ...current,
      ...override,
    }
  }
  return {
    ok: true,
    available: true,
    rows,
    at: new Date().toISOString(),
  }
}

/**
 * 保存一行配置（走 configEditor：校验 + 落盘 + Loader 重配）。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @param {unknown} body 请求体 { row, values }。
 * @returns {Promise<object>} 结果。
 */
async function runSave(ctx, body) {
  const editor = layer(ctx, 'configEditor')
  if (editor === undefined || typeof editor.edit !== 'function') {
    return { ok: false, reason: 'config-editor-unavailable' }
  }
  const row = String(body?.row ?? '')
  if (!ROWS.includes(row)) return { ok: false, reason: 'unknown-row' }
  const values = body?.values
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    return { ok: false, reason: 'bad-values' }
  }
  const cleaned = {}
  for (const [key, value] of Object.entries(values)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key)) continue
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'string') {
      cleaned[key] = value
    }
  }
  if (Object.keys(cleaned).length === 0) return { ok: false, reason: 'nothing-to-save' }

  const entries = safe(() => editor.entries() ?? [], [])
  const entry = findEntry(entries, row)
  if (entry === undefined) {
    return {
      ok: false,
      reason: 'row-not-found',
      seen: entries.slice(0, 12).map((item) => ({
        id: item?.options?.id ?? item?.id ?? null,
        name: item?.options?.name ?? null,
        patchId: item?.patchId ?? null,
      })),
    }
  }
  try {
    await editor.edit(entry, (current, inherited) => ({
      ...(inherited !== null && typeof inherited === 'object' ? inherited : {}),
      ...(current !== null && typeof current === 'object' ? current : {}),
      ...cleaned,
    }))
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) }
  }
  return { ok: true, row, saved: cleaned }
}

/**
 * 「立即整理」：把还有未整理轮次的会话各触发一次后台消化（不写会话、不压缩）。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @returns {Promise<object>} 结果。
 */
async function runConsolidate(ctx) {
  const memory = layer(ctx, 'brainMemory')
  const context = layer(ctx, 'brainContext')
  if (memory === undefined || context === undefined || typeof context.consolidateNow !== 'function') {
    return { ok: false, reason: 'unavailable' }
  }
  const turns = safe(() => memory.recentTurns(200) ?? [], [])
  const sessions = []
  for (const turn of turns) {
    if (Number(turn?.consolidated) !== 0) continue
    if (typeof turn?.sessionId !== 'string' || turn.sessionId.length === 0) continue
    if (sessions.includes(turn.sessionId)) continue
    sessions.push(turn.sessionId)
    if (sessions.length >= 3) break
  }
  if (sessions.length === 0) {
    return { ok: true, reason: 'nothing-pending', results: [] }
  }
  const results = []
  for (const sessionId of sessions) {
    const result = await context.consolidateNow(sessionId)
    results.push({ sessionId, ...(result !== null && typeof result === 'object' ? result : {}) })
  }
  return { ok: true, results }
}

/**
 * 「重置记忆」：三层各自 reset（各自默认先 VACUUM INTO 备份）。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @returns {object} 结果。
 */
function runReset(ctx) {
  const backups = []
  const reset = []
  for (const serviceName of ['brainMemory', 'brainMood', 'brainPersona']) {
    const service = layer(ctx, serviceName)
    if (service === undefined || typeof service.reset !== 'function') continue
    const result = safe(() => service.reset(), null)
    reset.push(serviceName)
    if (Array.isArray(result?.backups)) backups.push(...result.backups)
  }
  if (reset.length === 0) return { ok: false, reason: 'unavailable' }
  return { ok: true, reset, backups }
}

/**
 * 挂载界面层的 Host 半。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @param {unknown} rawConfig 行配置。
 */
export function apply(ctx, rawConfig) {
  const { config, warnings } = normalizeUiConfig(rawConfig)
  const dir = resolveDataDir(config.dataDir)
  const log = createLayerLog(dir, 'ui')
  for (const warning of warnings) log('config-warning', { warning })

  if (!config.enabled) {
    log('layer-disabled', { layer: 'ui' })
    return
  }

  // v3.9.17（五插件内部认证）：UI 作为 dsh-brain-ui 身份认领本 ctx 的唯一令牌。
  const broker = globalThis[BUNDLE_AUTH_SYMBOL]
  if (broker !== undefined && broker !== null) {
    const identity = broker.claim(ctx, 'dsh-brain-ui')
    if (identity === null) {
      log('bundle-auth-claim-failed', { plugin: 'dsh-brain-ui' })
      return
    }
    bundleIdentities.set(ctx, identity)
    try {
      ctx.effect(() => () => {
        bundleIdentities.delete(ctx)
        broker.release(ctx, identity)
      })
    } catch {
      /* 生命周期钩子不可用时仍保留身份 */
    }
  }

  const connection = layer(ctx, 'connection')
  const fetchRoutes = safe(() => connection?.fetch ?? null, null)
  if (fetchRoutes === null || typeof fetchRoutes.register !== 'function') {
    log('connection-missing', { note: '没有认证浏览器通道（例如 CLI profile），界面层不注册路由' })
    return
  }

  async function stateRoute() {
    return jsonResponse(buildState(ctx, config, dir))
  }

  async function settingsRoute() {
    return jsonResponse(buildSettings(ctx))
  }

  async function actionRoute(request) {
    let body
    try {
      body = await request.json()
    } catch {
      return jsonResponse({ ok: false, reason: 'bad-json' }, 400)
    }
    const action = String(body?.action ?? '')
    const at = new Date().toISOString()
    if (action === 'save') {
      const result = await runSave(ctx, body)
      log('ui-action', { action, row: body?.row ?? null, ok: result.ok === true, reason: result.reason ?? null, at })
      return jsonResponse({ ...result, at }, result.ok === true ? 200 : 400)
    }
    if (action === 'consolidate') {
      const result = await runConsolidate(ctx)
      log('ui-action', { action, ok: result.ok === true, sessions: result.results?.length ?? 0, at })
      return jsonResponse({ ...result, at })
    }
    if (action === 'reset') {
      if (!config.allowReset) return jsonResponse({ ok: false, reason: 'reset-disabled', at }, 403)
      if (String(body?.confirm ?? '') !== RESET_CONFIRM) {
        return jsonResponse({ ok: false, reason: 'confirm-required', at }, 400)
      }
      const result = runReset(ctx)
      log('ui-action', { action, ok: result.ok === true, backups: result.backups?.length ?? 0, at })
      return jsonResponse({ ...result, at })
    }
    return jsonResponse({ ok: false, reason: 'unknown-action', at }, 400)
  }

  ctx.effect(() => {
    const disposers = []
    try {
      disposers.push(fetchRoutes.register({
        path: STATE_PATH,
        methods: ['GET', 'HEAD'],
        requestBody: 'buffered',
        fetch: stateRoute,
      }))
      disposers.push(fetchRoutes.register({
        path: SETTINGS_PATH,
        methods: ['GET', 'HEAD'],
        requestBody: 'buffered',
        fetch: settingsRoute,
      }))
      disposers.push(fetchRoutes.register({
        path: ACTION_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: actionRoute,
      }))
    } catch (error) {
      log('route-register-failed', { message: error?.message ?? String(error) })
    }
    return () => {
      for (const dispose of disposers) {
        try {
          const result = dispose()
          if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
            result.catch(() => {})
          }
        } catch {
          /* 卸载失败忽略 */
        }
      }
    }
  })

  log('plugin-apply', {
    dir,
    routes: [STATE_PATH, SETTINGS_PATH, ACTION_PATH],
    allowReset: config.allowReset,
  })
}
