/**
 * 深月桌面脑：后台「静默消化」（consolidator）。
 *
 * 用户对「上下文整理」的定义是**记忆的分流**，不是压缩：
 *   - 后台静默把表意识（会话原文）里的内容压入长期记忆（记忆层 = 潜意识）；
 *   - 需要时再从长期记忆里把相关记忆捞到工作记忆（见 context.js）。
 *
 * 本模块只做前一半，而且**严格只读 DSH 会话**：
 *   - 不写任何 DSH 会话事件、不改 session surface、不调 compaction、不产生用户可见输出；
 *   - 只读 `memory_turns`（采集层已经落库的原文），产出事实 / 情节记忆 / 滚动摘要；
 *   - 原文永不删除，只把处理过的轮次标记 `consolidated = 1`，保持「无损、可回溯」。
 *
 * 触发：
 *   1. `session/event` 的 `turn/end` 累计到 `consolidateEveryTurns`（默认 4）轮；
 *   2. 或在 `turn/end` 后等 `idleConsolidateMs`（默认 90s）会话空闲时补一次；期间
 *      又出现新 turn（`turn/start` / `user/message`）就取消重排。
 * 同一会话互斥（running 时直接跳过），所有异常只写 brain.log，绝不冒泡。
 */

import { completeText } from './llm.js'
import { runCharacterStep } from './character.js'
import { createDerivedJobStore } from './derived-jobs.js'
import { buildEntityExtractMessages, parseEntityExtraction } from './entities.js'
import { internalOwnerScope, isNoiseTurn, detectFactFeedback } from './memory.js'
import { feltForTurn, feltSnapshot, normalizeFeltThresholds } from './felt.js'
import { CONSOLIDATE_SYSTEM_PROMPT } from './prompts.js'
import { clamp01, oneLine } from './store.js'

/** 后台消化的默认配置（会被 `dsh-context` 的归一化配置覆盖）。 */
export const DEFAULT_CONSOLIDATE_CONFIG = Object.freeze({
  /** 是否启用后台消化（关闭后只保留采集，不产生情节记忆）。 */
  consolidateEnabled: true,
  /** 累计多少轮 turn/end 后触发一次。 */
  consolidateEveryTurns: 4,
  /** 会话空闲多久后补一次（毫秒；0 表示不按空闲触发）。 */
  idleConsolidateMs: 90000,
  /** 消化方式：rule（纯规则，零模型调用）| llm（LLM 产出摘要与事实，失败回退规则）| off（不消化）。 */
  consolidateMode: 'rule',
  /** 单次最多消化多少轮原文。 */
  consolidateMaxTurns: 12,
  /** 少于多少轮先不消化（继续攒）。 */
  consolidateMinTurns: 1,
  /** 一条情节摘要的最大字数。 */
  consolidateEpisodeMaxChars: 160,
  /** 滚动摘要每侧最大字数。 */
  summaryAppendMaxChars: 600,
  /** 诊断日志：每次消化打一条 consolidate-debug。 */
  debugConsolidate: false,
})

/** 句读切分（中英文标点）。 */
const CLAUSE_SPLIT = /[。！？!?；;\n\r]+/u

/**
 * 疑问句标记（v2.3.1）：提问不是事实，不能进情节摘要/事实候选。
 * 旧实现只过滤「吗/么/呢/嘛」结尾，「你的意思是先滋阴还是先健脾」这类问句会整句入库，
 * 用户看到的就是「你们之前聊到：…还是…」这种把提问当记忆的注入。
 * 只影响摘要/事实候选，不影响原文落库（原文永远完整保留）。
 */
const QUESTION_PATTERN = /(?:什么|怎么|为什么|为啥|哪|谁|多少|是不是|有没有|能不能|要不要|可不可以|如何|怎样)/u

/**
 * 选择问句「先A还是B」：高频提问形式，spec 的标记表里没有「还是」。
 * 只匹配「先/该/应该/需要/要 + ≤8 字 + 还是」，避免误杀「我还是很累」这类真实状态句。
 */
const CHOICE_QUESTION_PATTERN = /(?:先|该|应该|需要|要)[^，。；]{0,8}还是/u

/** 强个人信息线索（命中说明「值得长期记住」）。 */
const PERSONAL_PATTERN = /(?:我叫|我的名字|我是|我在做|我在准备|我喜欢|我讨厌|我答应|我们说好|记住|别忘了|生日|住在)/u

/** 强情绪线索。 */
const EMOTION_PATTERN = /(?:累|烦|难过|开心|害怕|紧张|谢谢|喜欢|生气|焦虑|失望|兴奋|委屈)/u

/** 承诺线索。 */
const PROMISE_PATTERN = /(?:答应|约好|说好|保证|承诺|发誓|提醒)/u

/** 关系/陪伴线索（好感度高时优先召回这类情节）。 */
export const RELATION_PATTERN = /(?:答应|约好|关系|陪|一起|喜欢|谢谢|信任|承诺|想你|晚安)/u

/** 抽文本里的检索项：中文二元组 + 拉丁词（≥2 字符），去重、限长。 */
export function extractTerms(text, limit = 40) {
  const flat = String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '')
  const terms = new Set()
  for (let index = 0; index + 1 < flat.length; index += 1) {
    const gram = flat.slice(index, index + 2)
    if (/[\u4e00-\u9fa5]{2}/u.test(gram)) terms.add(gram)
  }
  for (const word of String(text ?? '').toLowerCase().match(/[a-z0-9_]{2,}/gu) ?? []) terms.add(word)
  return [...terms].slice(0, limit)
}

/** 是否疑问句（问号/语气词结尾，或含「什么/哪/谁/是不是…」等疑问标记，或「先A还是B」）。 */
function looksLikeQuestion(text) {
  const value = String(text ?? '').trim()
  if (value.length === 0) return false
  if (/[?？]\s*$/u.test(value)) return true
  if (/(?:吗|么|呢|嘛)[\s?？]*$/u.test(value)) return true
  return QUESTION_PATTERN.test(value) || CHOICE_QUESTION_PATTERN.test(value)
}

/** 把一段文本切成「有信息量」的分句。 */
function informativeClauses(text) {
  const result = []
  for (const sentence of String(text ?? '').split(CLAUSE_SPLIT)) {
    for (const piece of sentence.split(/[，,]/u)) {
      const clause = piece.trim()
      if (clause.length < 5 || clause.length > 80) continue
      if (looksLikeQuestion(clause)) continue
      result.push(clause)
    }
  }
  return result
}

/**
 * 计算一条情节的 salience（0..1，重要度）。纯规则、可解释：
 *   - 基础 0.3；
 *   - 个人信息 +0.2；承诺 +0.12；强情绪 +0.12；
 *   - 同一检索项在 ≥2 轮里出现（被反复提到）+0.08；
 *   - 文本信息量足够（用户侧总字数 ≥ 60）+0.05。
 * 最终夹在 [0.05, 0.95]，保留两位小数。
 */
export function scoreSalience(turns, terms = []) {
  const texts = (Array.isArray(turns) ? turns : []).map((turn) => `${turn.user ?? ''} ${turn.assistant ?? ''}`)
  const joined = texts.join('\n')
  let score = 0.3
  if (PERSONAL_PATTERN.test(joined)) score += 0.2
  if (PROMISE_PATTERN.test(joined)) score += 0.12
  if (EMOTION_PATTERN.test(joined)) score += 0.12
  let repeated = false
  for (const term of Array.isArray(terms) ? terms.slice(0, 30) : []) {
    let seen = 0
    for (const text of texts) if (text.includes(term)) seen += 1
    if (seen >= 2) {
      repeated = true
      break
    }
  }
  if (repeated) score += 0.08
  const userChars = (Array.isArray(turns) ? turns : []).reduce((total, turn) => total + String(turn.user ?? '').length, 0)
  if (userChars >= 60) score += 0.05
  return Math.round(Math.min(0.95, Math.max(0.05, score)) * 100) / 100
}

/**
 * 规则版情节摘要：从一组轮次里抽 1–2 个用户分句 + 1 个助手分句，
 * 组成第三人称小摘要（≤ maxChars）。纯规则、零模型调用、可单测。
 *
 * @param {readonly {user?: string, assistant?: string}[]} turns 一组原文轮次。
 * @param {{maxChars?: number}} [options] 选项。
 * @returns {{summary: string, terms: string, salience: number, userHighlights: string[], assistantHighlight: string}}
 */
export function buildEpisode(turns, options = {}) {
  const maxChars = Math.max(40, options.maxChars ?? 160)
  const list = Array.isArray(turns) ? turns : []
  const userHighlights = []
  for (const turn of list) {
    for (const clause of informativeClauses(turn.user)) {
      if (userHighlights.length >= 2) break
      if (!userHighlights.some((item) => item === clause)) userHighlights.push(clause)
    }
  }
  let assistantHighlight = ''
  for (let index = list.length - 1; index >= 0 && assistantHighlight.length === 0; index -= 1) {
    const clauses = informativeClauses(list[index]?.assistant)
    if (clauses.length > 0) assistantHighlight = clauses[0]
  }
  const parts = []
  let userPart = userHighlights.join('；')
  if (userPart.length === 0) {
    // 太短的轮次（例如「第一轮」）抽不出分句：退化成原文首句，保证仍有索引摘要。
    // 但疑问句仍然剔除——否则"提问被当事实"会从这条兜底路径漏回去。
    userPart = oneLine(
      list
        .map((turn) => String(turn.user ?? '').trim())
        .filter((text) => text.length > 0 && !looksLikeQuestion(text))
        .join('；'),
      Math.max(20, maxChars - 24),
    )
  }
  if (userPart.length > 0) parts.push(`用户和助手聊到：${userPart}`)
  if (assistantHighlight.length > 0) parts.push(`助手回应：${assistantHighlight}`)
  const summary = oneLine(parts.join('。'), maxChars)
  const termsText = [...list.map((turn) => turn.user), ...list.map((turn) => turn.assistant)].join(' ')
  const terms = extractTerms(termsText)
  return {
    summary,
    terms: terms.join(' '),
    salience: scoreSalience(list, terms),
    userHighlights,
    assistantHighlight,
  }
}

/** 安全解析 LLM 返回的消化 JSON；失败返回 undefined。 */
export function parseConsolidation(text) {
  const match = /\{[\s\S]*\}/u.exec(String(text ?? ''))
  if (match === null) return undefined
  try {
    const value = JSON.parse(match[0])
    const pickFacts = (items) =>
      Array.isArray(items)
        ? items
            .filter((item) => item !== null && typeof item === 'object' && typeof item.text === 'string')
            .slice(0, 3)
            .map((item) => ({
              text: String(item.text).trim(),
              kind: typeof item.kind === 'string' ? item.kind : undefined,
              weight: Number.isFinite(Number(item.weight)) ? Number(item.weight) : undefined,
            }))
        : []
    const episode = value.episode !== null && typeof value.episode === 'object' ? value.episode : {}
    return {
      facts: { user: pickFacts(value.facts?.user), self: pickFacts(value.facts?.self) },
      episode: {
        summary: typeof episode.summary === 'string' ? episode.summary.trim() : '',
        salience: Number.isFinite(Number(episode.salience)) ? Number(episode.salience) : undefined,
        terms: Array.isArray(episode.terms) ? episode.terms.filter((term) => typeof term === 'string') : [],
      },
    }
  } catch {
    return undefined
  }
}

/**
 * 创建后台消化器。
 *
 * @param {object} options 依赖。
 * @param {import('@deepseek-ai/cordis').Context} options.ctx Host 上下文（只读 `brainMemory` / `brainMood` / `llm`）。
 * @param {object} options.config 上下文层归一化配置。
 * @param {(event: string, data?: Record<string, unknown>) => void} options.log 日志。
 */
export function createConsolidator({ ctx, config, log }) {
  const settings = { ...DEFAULT_CONSOLIDATE_CONFIG, ...(config ?? {}) }
  /** sessionId → { pending, timer, running, lastRunAt }。 */
  const sessions = new Map()
  const stats = { runs: 0, episodes: 0, factsAdded: 0, turnsMarked: 0, failures: 0, lastAt: null, lastSessionId: null }
  let disposed = false
  let memoryMissingLogged = false
  /** 角色修订同一时刻只跑一个（模型调用慢，避免攒一堆排队）。 */
  /** v3.10.0（P0）：按角色粒度的异步人格更新占用集合（不同角色互不阻塞，同角色不并发）。 */
  const characterBusy = new Set()
  /** 实体结构化抽取同一时刻只跑一个。 */
  let entityExtractBusy = false

  let derivedJobsStore = null
  let derivedJobsMemory = null

  /** v3.11.0（P1）：派生任务持久存储（按 memory service 缓存；无 handle 的测试替身则不可用）。 */
  function getDerivedJobStore(memory) {
    if (memory === undefined || memory === null) return null
    if (derivedJobsStore !== null && derivedJobsMemory === memory) return derivedJobsStore
    try {
      const handle = typeof memory.handle === 'function' ? memory.handle() : undefined
      if (!handle || typeof handle.db?.prepare !== 'function') return null
      derivedJobsMemory = memory
      derivedJobsStore = createDerivedJobStore({ db: handle.db, log })
      return derivedJobsStore
    } catch {
      return null
    }
  }

  /** 取记忆层服务（动态，允许单独停用记忆层）。 */
  function getMemory() {
    try {
      const service = ctx.get('brainMemory')
      return service && typeof service === 'object' ? service : undefined
    } catch {
      return undefined
    }
  }

  /**
   * v2.3.1：实体层总开关。
   * `entityEnabled: false` 或 `entityExtractMode: 'off'` 时后台**既不做**规则抽取
   * （`entityIngest`）**也不做** LLM 字段抽取——旧实现只关注入，配置写着"关"
   * 却仍在往 entities/entity_facts/entity_turns 写隐私数据。
   */
  function entityLayerEnabled() {
    return config?.entityEnabled !== false && String(config?.entityExtractMode ?? 'rule') !== 'off'
  }

  /**
   * v2.2.0：「睡眠期」顺带维护「我是谁」。
   *
   * 角色由对话塑造：第一批证据到了就 bootstrap，之后每攒够 `characterReviseEveryTurns`
   * 轮再让模型改写一版。这里**不 await**（模型慢，不能拖住整理），失败只写日志；
   * 同一时刻只跑一个，避免堆积。
   */
  function maybeUpdateCharacter(memory, turns, sessionId, characterId) {
    if (config?.characterEnabled === false) return
    if (typeof characterId !== 'string' || characterId.trim().length === 0) return
    const scope = characterId.trim()
    if (characterBusy.has(scope)) return
    if (!memory || typeof memory.characterNeedsRevision !== 'function') return
    // P0：不得用全库 counts() 决定某个角色是否该修订；只统计该角色的原始轮次。
    const totalTurns =
      typeof memory.characterTurnCount === 'function' ? Number(memory.characterTurnCount(scope)) || 0 : 0
    const everyTurns = Math.max(1, Number(config?.characterReviseEveryTurns) || 6)
    let decision
    try {
      decision = memory.characterNeedsRevision(scope, totalTurns, everyTurns)
    } catch {
      return
    }
    if (!decision?.needed) return
    characterBusy.add(scope)
    const evidenceTurns = (Array.isArray(turns) ? turns : []).slice(-8)
    const evidenceTexts = evidenceTurns
      .map((turn) => `用户：${oneLine(turn.user, 120)}\n助手：${oneLine(turn.assistant, 120)}`)
    const evidenceTurnIds = evidenceTurns.map((turn) => turn?.id).filter((id) => typeof id === 'string' && id.length > 0)
    const lastEvidenceSeq = (Array.isArray(turns) ? turns : []).reduce(
      (max, turn) => (Number.isFinite(Number(turn.seq)) ? Math.max(max, Number(turn.seq)) : max),
      0,
    )
    Promise.resolve()
      .then(() =>
        runCharacterStep({
          ctx,
          config,
          memory,
          log,
          sessionId,
          characterId: scope,
          mode: decision.bootstrap ? 'bootstrap' : 'revise',
          payload: {
            name: typeof memory.characterRow === 'function' ? memory.characterRow(scope)?.name ?? '' : '',
            evidenceTurns: totalTurns,
            evidenceTexts,
            evidenceTurnIds,
            lastEvidenceSeq,
          },
        }),
      )
      .catch((error) => log('character-step-failed', { message: error?.message ?? String(error) }))
      .finally(() => {
        characterBusy.delete(scope)
      })
  }

  /**
   * v2.3.0：睡眠期结构化巩固 —— 把对话抽成「主诉 / 辨证 / 处方 / 复诊」这类字段。
   *
   * 规则抽取只能存原话片段；字段化必须靠一次低频 LLM（`entityExtractMode: 'llm'`）。
   * 同样**不 await**、同一时刻只跑一个、失败只写日志；只接受已知对象名，
   * 模型写出的不在名单里的对象一律丢弃。
   */
  function maybeExtractEntityFacts(memory, turns, sessionId, scope, characterId) {
    if (!entityLayerEnabled()) return
    if (String(config?.entityExtractMode ?? 'rule') !== 'llm') return
    if (entityExtractBusy) return
    if (!memory || typeof memory.entityList !== 'function' || typeof memory.entityResolve !== 'function') return
    const roster = memory.entityList(50, scope)
    if (!Array.isArray(roster) || roster.length === 0) return
    const names = roster.map((entity) => entity.name).filter((name) => typeof name === 'string' && name.length > 0)
    if (names.length === 0) return
    const mentioned = new Set()
    for (const turn of Array.isArray(turns) ? turns : []) {
      const text = `${turn.user ?? ''}\n${turn.assistant ?? ''}`
      for (const entity of memory.entityResolve(text, 5, scope)) {
        if (names.includes(entity.name)) mentioned.add(entity.name)
      }
    }
    const targets = [...mentioned]
    if (targets.length === 0) return

    entityExtractBusy = true
    Promise.resolve()
      .then(async () => {
        const request = buildEntityExtractMessages({
          turns: turns.slice(-12),
          names: targets,
          domains: config?.domains,
        })
        const text = await completeText(ctx, {
          config,
          system: request.system,
          messages: request.messages,
          temperature: 0.2,
          maxTokens: 700,
          // v2.3.1：和 askLlm 一致的超时——旧实现这里没有 signal，传输挂住时
          // entityExtractBusy 会永久为 true，实体抽取静默停摆到重启。
          timeoutMs: 30000,
          ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
        })
        const parsed = parseEntityExtraction(text, { domains: config?.domains })
        let applied = 0
        // v3.9.28（P1-02）：单轮批次的结构化 LLM 实体事实挂上该轮 id 与会话 id；
        // 多轮批次无法确定具体轮次，保持 NULL（不伪造来源）。
        const singleTurnId =
          Array.isArray(turns) && turns.length === 1 && typeof turns[0]?.id === 'string' && turns[0].id.length > 0
            ? turns[0].id
            : null
        const applyScope =
          singleTurnId !== null
            ? internalOwnerScope(characterId, { sessionId, turnId: singleTurnId })
            : scope
        for (const item of parsed) {
          if (!targets.includes(item.name)) continue
          applied += Number(memory.entityApplyExtraction?.(item.name, item.facts, applyScope)) || 0
        }
        log('entity-extract-done', { targets: targets.length, parsed: parsed.length, applied })
      })
      .catch((error) => log('entity-extract-failed', { message: error?.message ?? String(error) }))
      .finally(() => {
        entityExtractBusy = false
      })
  }

  /** 取某一侧的当前情绪快照（失败就不带）。 */
  function moodSnapshot(characterId = 'self') {
    try {
      const mood = ctx.get('brainMood')
      if (!mood || typeof mood.current !== 'function') return null
      const current = mood.current(characterId)
      if (current === null || typeof current !== 'object') return null
      return {
        user: current.user ? { valence: current.user.valence, energy: current.user.energy } : undefined,
        self: current.self
          ? {
              valence: current.self.valence,
              energy: current.self.energy,
              affection: current.self.affection,
              status: current.self.status,
            }
          : undefined,
        at: new Date().toISOString(),
      }
    } catch {
      return null
    }
  }

  /** 取（或建）会话状态。 */
  function stateOf(sessionId) {
    let state = sessions.get(sessionId)
    if (state === undefined) {
      state = { pending: 0, timer: null, running: false, lastRunAt: 0 }
      sessions.set(sessionId, state)
    }
    return state
  }

  /** 取消会话的空闲定时器。 */
  function clearTimer(sessionId) {
    const state = sessions.get(sessionId)
    if (!state || state.timer === null) return
    try {
      clearTimeout(state.timer)
    } catch {
      /* 取消失败不影响主流程 */
    }
    state.timer = null
  }

  /** 安排一次空闲消化（期间有新 turn 会取消重排）。 */
  function scheduleIdle(sessionId) {
    const delay = Number(settings.idleConsolidateMs) || 0
    if (delay <= 0 || disposed) return
    clearTimer(sessionId)
    const state = stateOf(sessionId)
    state.timer = setTimeout(() => {
      state.timer = null
      if (disposed) return
      // 空闲时不再看 pending 计数，直接补一次（失败静默）。
      void run(sessionId, 'idle')
    }, delay)
    // 插件卸载后不要因为定时器让进程保持存活。
    if (typeof state.timer?.unref === 'function') state.timer.unref()
  }

  /** LLM 模式：一次调用同时产出事实补充与情节摘要（失败返回 undefined，回退规则）。 */
  async function askLlm(turns) {
    if (settings.consolidateMode !== 'llm') return undefined
    if (!ctx || typeof ctx.get !== 'function') return undefined
    try {
      // 路由由 completeText 的候选链负责解析（这里不需要先算一次 route）。
      const output = await completeText(ctx, {
        config,
        system: CONSOLIDATE_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: turns.map((turn) => `用户：${turn.user}\n助手：${turn.assistant}`).join('\n\n'),
              },
            ],
          },
        ],
        temperature: 0.2,
        maxTokens: 500,
        signal: AbortSignal.timeout(30000),
      })
      return parseConsolidation(output)
    } catch (error) {
      log('consolidate-llm-failed', { message: error?.message ?? String(error) })
      return undefined
    }
  }

  /**
   * v3.11.0（任务书阶段 B / P1）：执行/重试持久派生任务。
   *
   * - 只读取原轮次（fetchTurn），绝不重新写入或删除原始轮次；
   * - 每个任务固定 characterId，所有下游调用使用 internalOwnerScope；
   * - 失败只标 failed 并保留 last_error，不改主事务、不清任务；
   * - 成功标 completed，由 (job_type, character_id, batch_key) 唯一键保证幂等；
   * - 每次执行前将遗留 processing 任务恢复为 pending（进程崩溃后的恢复）。
   */
  async function drainDerivedJobs(memory, { characterId = null, sessionId = null, recoverProcessing = true } = {}) {
    const store = getDerivedJobStore(memory)
    if (store === null) return { ok: false, reason: 'no-derivation-store', completed: 0, failed: 0, remaining: 0 }
    if (recoverProcessing) store.recover({ characterId, sessionId })
    const jobs = store.listPending({ characterId, sessionId })
    let completed = 0
    let failed = 0
    for (const job of jobs) {
      const marked = store.markProcessing(job.jobId)
      if (!marked) continue
      try {
        const scope = internalOwnerScope(job.characterId, job.sessionId ? { sessionId: job.sessionId } : {})
        const turns = []
        for (const turnId of job.turnIds) {
          const turn = typeof memory.fetchTurn === 'function' ? memory.fetchTurn(turnId, scope) : undefined
          if (!turn || turn.characterId !== job.characterId) {
            throw new Error(`derived-source-turn-missing:${turnId}`)
          }
          turns.push(turn)
        }
        if (turns.length === 0) throw new Error('derived-source-turns-empty')
        if (job.jobType === 'entity_ingest') {
          if (typeof memory.entityIngest !== 'function') throw new Error('entity-ingest-unavailable')
          memory.entityIngest(turns, scope)
        } else if (job.jobType === 'cognitive_ingest') {
          if (typeof memory.cognitiveIngest !== 'function') throw new Error('cognitive-ingest-unavailable')
          memory.cognitiveIngest({ turns, episodeId: job.episodeId }, scope)
        } else {
          throw new Error(`unknown-derived-job-type:${job.jobType}`)
        }
        store.markCompleted(job.jobId)
        completed += 1
        log('derived-job-completed', {
          jobId: job.jobId,
          type: job.jobType,
          characterId: job.characterId,
          sessionId: job.sessionId,
          attempts: job.attempts + 1,
        })
      } catch (error) {
        failed += 1
        store.markFailed(job.jobId, error)
        log('derived-job-failed', {
          jobId: job.jobId,
          type: job.jobType,
          characterId: job.characterId,
          sessionId: job.sessionId,
          attempts: job.attempts + 1,
          message: error?.message ?? String(error),
        })
      }
    }
    const remaining = store.listPending({ characterId, sessionId }).length
    return { ok: failed === 0, completed, failed, remaining, jobs: jobs.map((job) => job.jobId) }
  }

  /** v3.11.1（P1）：当前启用且 memory 支持的派生类型。 */
  function desiredDerivedTypes(memory) {
    const types = []
    if (entityLayerEnabled() && typeof memory?.entityIngest === 'function') types.push('entity_ingest')
    if (typeof memory?.cognitiveIngest === 'function') types.push('cognitive_ingest')
    return types
  }

  /**
   * v3.11.1（P1）：识别已经 consolidated、但没有任何对应派生任务记录的轮次。
   * 用于升级前历史数据（没有 job 行）以及任务被意外清理的补偿入口。
   */
  function findMissingDerivedJobs(memory, { characterId = null, sessionId = null, limit = 500 } = {}) {
    const store = getDerivedJobStore(memory)
    if (store === null) return { scanned: 0, missing: [], types: [] }
    const types = desiredDerivedTypes(memory)
    if (types.length === 0) return { scanned: 0, missing: [], types }
    let handle
    try {
      handle = typeof memory.handle === 'function' ? memory.handle() : undefined
    } catch {
      handle = undefined
    }
    if (!handle || typeof handle.db?.prepare !== 'function') return { scanned: 0, missing: [], types }
    const covered = new Set()
    for (const job of store.list({})) {
      for (const turnId of job.turnIds) covered.add(`${job.jobType}|${job.characterId}|${turnId}`)
    }
    const cid = typeof characterId === 'string' && characterId.length > 0 ? characterId : null
    const sid = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null
    const max = Math.max(1, Math.min(5000, Number(limit) || 500))
    const rows = handle.db
      .prepare(
        `SELECT id, character_id, session_id FROM memory_turns
          WHERE consolidated <> 0
            AND (? IS NULL OR character_id = ?) AND (? IS NULL OR session_id = ?)
          ORDER BY rowid DESC LIMIT ?`,
      )
      .all(cid, cid, sid, sid, max)
    const missing = []
    for (const row of rows) {
      for (const jobType of types) {
        if (covered.has(`${jobType}|${row.character_id}|${row.id}`)) continue
        missing.push({
          turnId: row.id,
          characterId: row.character_id,
          sessionId: row.session_id ?? null,
          jobType,
        })
      }
    }
    return { scanned: rows.length, missing, types }
  }

  /**
   * v3.11.1（P1）：为缺失派生任务的已 consolidated 轮次补建任务并执行补偿。
   * 原始轮次只读；已有 completed 任务不会被重复执行。
   */
  async function backfillDerivedJobs(memory, { characterId = null, sessionId = null, limit = 500 } = {}) {
    const store = getDerivedJobStore(memory)
    if (store === null) return { ok: false, reason: 'no-derivation-store', enqueued: 0, missing: 0 }
    const found = findMissingDerivedJobs(memory, { characterId, sessionId, limit })
    let enqueued = 0
    for (const item of found.missing) {
      const result = store.enqueue({
        characterId: item.characterId,
        sessionId: item.sessionId,
        turnIds: [item.turnId],
        jobTypes: [item.jobType],
      })
      enqueued += Number(result.inserted) || 0
    }
    const drained = await drainDerivedJobs(memory, { characterId, sessionId, recoverProcessing: true })
    const rest = findMissingDerivedJobs(memory, { characterId, sessionId, limit })
    return {
      ...drained,
      enqueued,
      missing: found.missing.length,
      remainingMissing: rest.missing.length,
    }
  }

  /**
   * v3.9.0（任务书 P0-02）：消化一个角色在一个会话里的未处理轮次。
   * 批次创建时固定 characterId，LLM 返回后再次验证归属；下游全部显式传固定 owner 作用域，
   * 不再在 await 之后按当前 session 绑定重推角色。
   */
  async function runOwner(memory, sessionId, characterId, reason, startedAt) {
    const limit = Math.max(1, Number(settings.consolidateMaxTurns) || 12)
    const scope = internalOwnerScope(characterId, { sessionId })
    const turns = memory.unconsolidatedTurns(sessionId, limit, scope)
    if (!turns.every((turn) => turn.characterId === characterId)) {
      log('consolidate-owner-mismatch', { sessionId, characterId })
      return { ok: false, reason: 'owner-mismatch', characterId }
    }
    const minTurns = Math.max(1, Number(settings.consolidateMinTurns) || 1)
    if (turns.length === 0) return { ok: false, reason: 'nothing', characterId }
    if (turns.length < minTurns) return { ok: false, reason: 'not-enough', characterId }
    // 噪声轮次（时间戳/代理消息等）不做摘要与事实，但标记为已处理，避免反复重试。
    const cleanTurns = turns.filter((turn) => !isNoiseTurn(turn))
    if (cleanTurns.length === 0) {
      if (typeof memory.markConsolidated === 'function') {
        memory.markConsolidated(
          turns.map((turn) => turn.id),
          internalOwnerScope(characterId, { at: startedAt }),
        )
      }
      log('consolidate-noise-skip', { sessionId, characterId, turns: turns.length })
      return { ok: false, reason: 'noise-only', characterId }
    }
    if (settings.debugConsolidate) {
      log('consolidate-debug', {
        sessionId,
        characterId,
        reason,
        turns: cleanTurns.length,
        mode: settings.consolidateMode,
        startedAt,
      })
    }

    const llm = await askLlm(cleanTurns)
    // v3.9.0（P0-02）：LLM 返回后再次校验——这批轮次仍属于固定角色且仍待巩固。
    // 期间若角色切换，固定 owner 不变；若批次已被别处处理/改写，则放弃本批。
    const refreshed = memory.unconsolidatedTurns(sessionId, turns.length + 100, scope)
    const refreshedIds = new Set(refreshed.map((turn) => turn.id))
    if (!cleanTurns.every((turn) => refreshedIds.has(turn.id))) {
      log('consolidate-batch-changed', { sessionId, characterId, turns: cleanTurns.length })
      return { ok: false, reason: 'batch-changed', characterId }
    }
    let facts = { user: { added: 0, merged: 0 }, self: { added: 0, merged: 0 } }
    const rule = buildEpisode(cleanTurns, { maxChars: Number(settings.consolidateEpisodeMaxChars) || 160 })
    const llmEpisode = llm?.episode ?? {}
    const summary = llmEpisode.summary && llmEpisode.summary.length > 0
      ? oneLine(llmEpisode.summary, Number(settings.consolidateEpisodeMaxChars) || 160)
      : rule.summary
    const salience = Number.isFinite(llmEpisode.salience)
      ? Math.min(0.95, Math.max(0.05, llmEpisode.salience))
      : rule.salience
    const terms = Array.isArray(llmEpisode.terms) && llmEpisode.terms.length > 0
      ? llmEpisode.terms.slice(0, 40).join(' ')
      : rule.terms

    // v2.3.1：episode id 用「首轮-末轮」稳定值，配合 INSERT OR IGNORE 实现幂等；
    // 旧实现每次 random id，一旦「episode 已写、consolidated 未标」就重跑，同一条记忆双份入库。
    const turnIds = turns.map((turn) => turn.id)
    const episodeKey = `ep-${turns[0]?.id ?? 'unknown'}-${turns[turns.length - 1]?.id ?? 'unknown'}`
    let episodeId = null
    let summaryChars = 0
    let changed = 0
    /** 写 episode + 滚动摘要 + 标记已消化：放进同一事务，任一失败整批回滚。 */
    const commit = () => {
      // v3.9.0（P0-02 重试安全）：facts 写入也放进同一个事务；任何一步失败整批回滚，
      // 重试不会出现「facts 已加权重/合并、轮次仍未巩固」的半成品。
      if (typeof memory.applyFacts === 'function') {
        // v2.3.2：传整批轮次（带 sessionId），让事实按来源会话分配作用域。
        // v3.9.0：第三参是模块私有 WeakMap 登记的固定角色作用域。
        facts = memory.applyFacts(cleanTurns, llm?.facts, scope)
      }
      if (typeof memory.rememberEpisode === 'function' && summary.length > 0) {
        const at = turns[turns.length - 1]?.at ?? startedAt
        // v2.3.7（P2）：episode 存 felt 快照（feltEnabled 时才写；关闭时保持旧行为）。
        // v3.2.8：阈值来自 config.feltThresholds，快照里记 `felt_v` 版本串便于回放。
        let felt = null
        if (settings.feltEnabled === true) {
          try {
            const lastTurn = turns[turns.length - 1]
            const feedback = detectFactFeedback(lastTurn?.user ?? '')
            const snapshot = moodSnapshot(characterId)?.self
            const feltThresholds = normalizeFeltThresholds(settings.feltThresholds)
            felt = feltSnapshot(
              feltForTurn({
                mood: snapshot ? { valence: snapshot.valence, energy: snapshot.energy, affection: snapshot.affection } : undefined,
                userText: lastTurn?.user ?? '',
                feedback,
                thresholds: feltThresholds,
              }),
              { thresholds: feltThresholds },
            )
          } catch {
            felt = null
          }
        }
        const episode = memory.rememberEpisode(
          internalOwnerScope(characterId, {
            id: episodeKey,
            characterId,
            sessionId,
            at,
            summary,
            turnIds,
            mood: moodSnapshot(characterId),
            salience,
            terms,
            ...(felt === null ? {} : { felt }),
          }),
        )
        episodeId = episode?.episodeId ?? null
      }

      // 滚动摘要：把这段对话的「小摘要」并进长期摘要（规则模式不调模型，失败静默）。
      // v3.9.0（P0-02）：摘要写入固定角色作用域（旧实现用当前 session 绑定 → 角色切换后串写）。
      if (typeof memory.appendSummary === 'function') {
        const maxChars = Math.max(120, Number(settings.summaryAppendMaxChars) || 600)
        const summaryScope = internalOwnerScope(characterId, {
          maxChars,
          sessionId,
          sourceTurnIds: turnIds,
          sourceAlgorithm: settings.consolidateMode,
        })
        try {
          summaryChars += String(memory.appendSummary('user', summary, summaryScope) ?? '').length
          if (rule.assistantHighlight) {
            summaryChars += String(
              memory.appendSummary('self', `你回应：${rule.assistantHighlight}`, summaryScope) ?? '',
            ).length
          }
        } catch (error) {
          log('consolidate-summary-failed', { sessionId, characterId, message: error?.message ?? String(error) })
        }
      }

      changed = typeof memory.markConsolidated === 'function'
        ? memory.markConsolidated(turnIds, internalOwnerScope(characterId, { at: startedAt }))
        : 0
      // v3.11.0（P1）：派生任务与主提交同一事务入队，之后独立执行/重试；
      // 若这里抛错主事务整体回滚，轮次仍未 consolidated，下次可重新整理。
      const jobTypes = []
      if (entityLayerEnabled() && typeof memory.entityIngest === 'function') jobTypes.push('entity_ingest')
      if (typeof memory.cognitiveIngest === 'function') jobTypes.push('cognitive_ingest')
      const derivedStore = jobTypes.length > 0 ? getDerivedJobStore(memory) : null
      if (derivedStore !== null) {
        derivedStore.enqueue({ characterId, sessionId, turnIds, episodeId, jobTypes })
      }
    }
    let handle
    try {
      handle = typeof memory.handle === 'function' ? memory.handle() : undefined
    } catch {
      handle = undefined
    }
    if (handle && typeof handle.transaction === 'function') {
      handle.transaction(commit)
    } else {
      // 拿不到句柄时保持原有顺序（幂等 id 兜底重复写入）。
      commit()
    }
    stats.runs += 1
    stats.episodes += episodeId === null ? 0 : 1
    stats.factsAdded += (Number(facts?.user?.added) || 0) + (Number(facts?.self?.added) || 0)
    stats.turnsMarked += Number(changed) || 0
    stats.lastAt = startedAt
    stats.lastSessionId = sessionId
    log('consolidate-done', {
      sessionId,
      characterId,
      reason,
      mode: settings.consolidateMode,
      turns: turns.length,
      episodeId,
      salience,
      summaryChars,
      facts: { user: facts?.user?.added ?? 0, self: facts?.self?.added ?? 0 },
      marked: changed,
    })
    // v3.11.0（P1）：派生处理失败不回滚主记忆；任务状态持久化，可重试/崩溃恢复。
    let derived = { ok: false, reason: 'no-derivation-store', completed: 0, failed: 0, remaining: 0 }
    try {
      derived = await drainDerivedJobs(memory, { characterId, sessionId, recoverProcessing: true })
    } catch (error) {
      log('derived-drain-failed', { sessionId, characterId, message: error?.message ?? String(error) })
    }

    // v2.2.0：睡眠期顺带维护「我是谁」（不 await：模型慢，不能拖住整理）。
    maybeUpdateCharacter(memory, turns, sessionId, characterId)
    // v2.3.0：睡眠期结构化巩固（把对话抽成对象字段；只受 entityExtractMode 控制）。
    maybeExtractEntityFacts(memory, turns, sessionId, scope, characterId)

    return {
      ok: true,
      characterId,
      turns: turns.length,
      factsAdded: stats.factsAdded,
      episodeId,
      summaryChars,
      salience,
      derived,
    }
  }

  /**
   * 消化一个会话里未处理的轮次（v3.9.0：先按行内 character_id 拆成单角色批次，再逐批处理）。
   * @param {string} sessionId 会话 id。
   * @param {'turns'|'idle'|'manual'} reason 触发原因（仅用于日志）。
   * @returns {Promise<{ok: boolean, reason?: string, turns?: number, factsAdded?: number, episodeId?: string|null, summaryChars?: number, error?: string}>}
   */
  async function run(sessionId, reason = 'turns') {
    if (disposed) return { ok: false, reason: 'disposed' }
    if (settings.consolidateEnabled === false) return { ok: false, reason: 'disabled' }
    // v2.3.1：`consolidateMode: 'off'` 真的关掉消化（旧实现只认 'llm'，'off' 等同 rule）。
    if (settings.consolidateMode === 'off') return { ok: false, reason: 'disabled' }
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, reason: 'no-session' }
    const memory = getMemory()
    if (memory === undefined || typeof memory.unconsolidatedTurns !== 'function') {
      if (!memoryMissingLogged) {
        memoryMissingLogged = true
        log('consolidate-skip', { reason: 'memory-unavailable' })
      }
      return { ok: false, reason: 'memory-unavailable' }
    }
    const state = stateOf(sessionId)
    if (state.running) return { ok: false, reason: 'busy' }
    state.running = true
    clearTimer(sessionId)
    const startedAt = new Date().toISOString()
    try {
      // v3.11.0（P1）：即使没有新的未整理轮次，也要恢复这个 session 遗留的派生任务。
      try {
        await drainDerivedJobs(memory, { sessionId, recoverProcessing: true })
      } catch (error) {
        log('derived-recover-failed', { sessionId, message: error?.message ?? String(error) })
      }
      const owners =
        typeof memory.unconsolidatedOwners === 'function' ? memory.unconsolidatedOwners(sessionId) : []
      if (owners.length === 0) {
        state.pending = 0
        return { ok: false, reason: 'nothing' }
      }
      const results = []
      for (const item of owners) {
        const characterId = typeof item === 'string' ? item : item?.characterId
        if (typeof characterId !== 'string' || characterId.length === 0) continue
        try {
          results.push(await runOwner(memory, sessionId, characterId, reason, startedAt))
        } catch (error) {
          stats.failures += 1
          log('consolidate-failed', { sessionId, characterId, reason, message: error?.message ?? String(error) })
          results.push({ ok: false, reason: 'error', error: error?.message ?? String(error), characterId })
        }
      }
      if (results.length === 0) {
        state.pending = 0
        return { ok: false, reason: 'nothing' }
      }
      const succeeded = results.filter((result) => result.ok === true)
      if (succeeded.length === 0) {
        state.pending = 1
        return results[0]
      }
      state.pending = 0
      if (results.length === 1) return results[0]
      return {
        ok: true,
        turns: succeeded.reduce((sum, result) => sum + (Number(result.turns) || 0), 0),
        factsAdded: succeeded.reduce((sum, result) => sum + (Number(result.factsAdded) || 0), 0),
        episodeId: succeeded[succeeded.length - 1]?.episodeId ?? null,
        summaryChars: succeeded.reduce((sum, result) => sum + (Number(result.summaryChars) || 0), 0),
        characters: results.map((result) => ({
          characterId: result.characterId ?? null,
          ok: result.ok === true,
          reason: result.reason ?? null,
        })),
      }
    } catch (error) {
      stats.failures += 1
      log('consolidate-failed', { sessionId, reason, message: error?.message ?? String(error) })
      return { ok: false, reason: 'error', error: error?.message ?? String(error) }
    } finally {
      state.running = false
      state.lastRunAt = Date.now()
    }
  }
  /** 处理一条会话事件（同步、绝不抛出、不做任何会话写操作）。 */
  function handleEvent(session, event) {
    if (disposed) return
    try {
      const sessionId = String(session?.id ?? session?.header?.id ?? '')
      if (sessionId.length === 0) return
      if (event?.type === 'turn/start' || event?.type === 'user/message') {
        // 新 turn 开始：取消空闲补消化，重新计时。
        clearTimer(sessionId)
        return
      }
      if (event?.type !== 'turn/end') return
      if (settings.consolidateEnabled === false || settings.consolidateMode === 'off') return
      const state = stateOf(sessionId)
      state.pending += 1
      clearTimer(sessionId)
      const every = Math.max(1, Number(settings.consolidateEveryTurns) || 4)
      if (state.pending >= every) {
        void run(sessionId, 'turns')
      } else {
        scheduleIdle(sessionId)
      }
    } catch (error) {
      try {
        log('consolidate-event-failed', { message: error?.message ?? String(error) })
      } catch {
        /* 静默 */
      }
    }
  }

  /** 订阅 `session/event`；返回注销函数。 */
  function subscribe() {
    const dispose = ctx.on('session/event', (session, event) => handleEvent(session, event))
    // v3.11.0（P1）：插件启动/重载后异步恢复上次进程遗留的派生任务（不改原始轮次）。
    void recoverDerivedJobs().catch((error) => log('derived-startup-recover-failed', { message: error?.message ?? String(error) }))
    log('consolidator-subscribed', {
      everyTurns: settings.consolidateEveryTurns,
      idleMs: settings.idleConsolidateMs,
      mode: settings.consolidateMode,
    })
    return () => {
      try {
        dispose?.()
      } catch {
        /* 注销失败忽略 */
      }
    }
  }

  /** v3.11.0（P1）：恢复 processing → pending 后重试所有/指定范围未完成派生任务。 */
  async function recoverDerivedJobs(options = {}) {
    const memory = getMemory()
    if (memory === undefined) return { ok: false, reason: 'memory-unavailable', completed: 0, failed: 0, remaining: 0 }
    try {
      if (options.backfill === true) {
        return await backfillDerivedJobs(memory, {
          characterId: options.characterId ?? null,
          sessionId: options.sessionId ?? null,
          limit: options.limit ?? 500,
        })
      }
      return await drainDerivedJobs(memory, {
        characterId: options.characterId ?? null,
        sessionId: options.sessionId ?? null,
        recoverProcessing: true,
      })
    } catch (error) {
      log('derived-recover-failed', { message: error?.message ?? String(error) })
      return { ok: false, reason: 'error', error: error?.message ?? String(error), completed: 0, failed: 0, remaining: -1 }
    }
  }

  /** v3.11.0（P1）：派生任务按状态计数（诊断/测试用）。 */
  function derivedJobsStatus() {
    const memory = getMemory()
    const store = getDerivedJobStore(memory)
    if (store === null) return { pending: 0, processing: 0, completed: 0, failed: 0, retryable: 0, total: 0 }
    return store.counts()
  }

  return {
    subscribe,
    /** 测试用：直接喂一条事件。 */
    handleEvent,
    /** 测试 / 命令用：立即整理一次（仍受互斥与开关约束）。 */
    consolidateNow: (sessionId, options = {}) => run(sessionId, options.reason ?? 'manual'),
    recoverDerivedJobs,
    /** 只诊断：列出已 consolidated 但缺少派生任务记录的轮次（不写入）。 */
    findMissingDerivedJobs(options = {}) {
      const memory = getMemory()
      return memory === undefined ? { scanned: 0, missing: [], types: [] } : findMissingDerivedJobs(memory, options)
    },
    /** 为历史缺失轮次补建任务并执行（只读原轮次；可指定 limit）。 */
    backfillDerivedJobs(options = {}) {
      const memory = getMemory()
      if (memory === undefined) return { ok: false, reason: 'memory-unavailable', enqueued: 0, missing: 0 }
      return backfillDerivedJobs(memory, options)
    },
    derivedJobsStatus,
    /** 测试用：某个会话的待整理计数。 */
    pendingOf(sessionId) {
      return sessions.get(sessionId)?.pending ?? 0
    },
    stats() {
      return { ...stats, sessions: sessions.size }
    },
    dispose() {
      disposed = true
      for (const state of sessions.values()) {
        if (state.timer !== null) {
          try {
            clearTimeout(state.timer)
          } catch {
            /* 忽略 */
          }
          state.timer = null
        }
      }
      sessions.clear()
    },
  }
}
