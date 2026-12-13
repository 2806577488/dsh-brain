/**
 * 深月桌面脑（dsh-brain）：四层配置的默认值与归一化。
 *
 * 本包零依赖（本地 link 安装，解析不到 `@deepseek-ai/schemastery`），因此不导出
 * schemastery `Config`；每层入口在 `apply` 里调用自己的 normalize 函数：补默认值、
 * 收敛类型、挡住越界值，并把不认识的字段记成 warning（不报错）。
 *
 * 四层：memory / mood / persona / context；每层有独立 config，可单独 enable/disable。
 * 采集过滤（哪些 DSH 会话进入记忆）在三层各有一份同名配置，默认值一致。
 */

import { DEFAULT_CONSOLIDATE_CONFIG } from './consolidator.js'
import { FELT_THRESHOLDS, normalizeFeltThresholds } from './felt.js'
import { DEFAULT_ROLE_SECTION_ORDER, EMPTY_ROLE, normalizeRoleConfig } from './role.js'
import { booleanOr, clamp, integerOr, numberOr, stringOr } from './store.js'

/** 域角色默认值（空角色 = 这一层不注入；具体内容写在 bundle 的 cordis.patch.yml 里）。 */
export const DEFAULT_ROLE_CONFIG = Object.freeze({ ...EMPTY_ROLE })

/** 采集过滤的默认值（memory / mood / persona 三层各有一份同名配置）。 */
export const COLLECT_DEFAULTS = Object.freeze({
  /** 是否采集 subagent 子会话（默认不采集，避免子代理的自动输出反噬记忆）。 */
  collectSubagents: false,
  /** 会话 id 命中该正则时跳过（默认跳过名字里带 pet 的会话）。 */
  excludeSessionIdPattern: 'pet',
  /** 只采集这些会话 id（正则数组，空数组表示全采集；与 exclude 同时命中时以 include 优先）。 */
  includeSessions: Object.freeze([]),
  /** 单条消息采集时的最大字符数（v2.0.0：默认 20000，记忆库要「全存」）。 */
  maxTextChars: 20000,
  /** 短于该长度的消息不采集（例如「嗯」「好」）。 */
  minTextChars: 2,
  /** v2.1.0：是否把系统/工具事件落到 `memory_events`（默认 false，只隔离不存）。 */
  includeSystemEvents: false,
})

/**
 * v3.5.1（Phase 2 解耦）：可选领域扩展的默认开关。
 *
 * `medical` = Patient / Case / Encounter / CaseNote 医疗扩展。默认关闭：
 * 核心不建 `cases` / `encounters` / `case_notes`，不加载 `src/extensions/medical/cases.js`，
 * 不写中医结构化字段，匿名病例分支也不启用。显式 `domains: { medical: true }`
 * 才按 v3.5.1 之前的行为工作。
 */
export const DOMAIN_DEFAULTS = Object.freeze({
  medical: false,
})

/** 记忆层默认值。 */
export const DEFAULT_MEMORY_CONFIG = Object.freeze({
  dataDir: '',
  /** SQLite 数据库文件；空字符串表示 `<dataDir>/brain.db`。 */
  dbFile: '',
  /**
   * v3.8.2（R-A2）：审批票据密钥的宿主注入入口（优先级高于
   * `DSH_BRAIN_APPROVAL_KEY` 与 `DSH_BRAIN_APPROVAL_KEY_FILE`）。空字符串表示未注入。
   */
  approvalKey: '',
  /** 是否启用本层（与行 enable/disable 互为补充，便于在 patch 里单独关掉采集）。 */
  enabled: true,
  /**
   * v3.5.1（Phase 2 解耦）：可选领域扩展的开关。默认全关——核心只依赖通用
   * Entity / Alias / Episode / Reference，不建医疗表、不加载医疗模块、不写医疗字段。
   * 启用 `medical: true` 时才会 `ensureMedicalSchema` 建表并加载 `src/extensions/medical/cases.js`。
   */
  domains: DOMAIN_DEFAULTS,
  /** 记忆里保留的最近对话轮数。 */
  maxTurns: 60,
  /** 滚动摘要：每累计多少轮尝试一次（LLM，异步、失败静默）。 */
  summaryThreshold: 24,
  /** 是否启用滚动摘要（关闭后只保留原文与事实）。 */
  summaryEnabled: true,
  /** 每隔几轮对话做一次结构化事实抽取。 */
  factExtractInterval: 3,
  /** 事实抽取方式：rule（纯规则，零模型调用）| llm（规则 + LLM 补充）| off。 */
  factExtractMode: 'rule',
  /** 每一侧（user / self）的事实总条数上限。 */
  maxFactsPerSide: 80,
  /**
   * v2.5.0（Phase 1）：每侧事实的**全局硬上限**（所有角色合计；0 = 不设）。
   * 达到上限时只压缩/拒绝**当前角色**的写入，绝不跨角色淘汰（见架构文档 D2）。
   */
  maxFactsTotal: 0,
  /**
   * v2.5.0（Phase 1）：会话没有角色绑定时怎么办。
   * - `auto`（默认）：单角色部署回退 `'self'` 并标 degraded；多角色部署直接 deny；
   * - `self-fallback` / `deny`：显式覆盖。
   */
  identityPolicy: 'auto',
  /** 单条事实最长字符数。 */
  maxFactChars: 60,
  /** 是否写 brain.md 镜像。 */
  writeMarkdown: true,
  /**
   * v2.1.0：召回自学习（默认开；改 false 一键关闭，不写任何 recall_* 表）。
   * rule = 纯规则归因（零模型调用）；llm = 低预算 judge（单轮最多 1 次调用）。
   */
  recallLearningEnabled: true,
  recallLearningMode: 'rule',
  /** 检索词权重学习率（每轮乘性 ×(1±lr)，权重 clamp [0.4,3]，写回时按天 ×0.95 向 1 回落）。 */
  recallLearningRate: 0.05,
  /** 单条记忆 usefulness 的 EMA 系数。 */
  recallUsefulnessAlpha: 0.3,
  /** 全局特征权重学习率。 */
  recallFeatureRate: 0.05,
  /** 检索词权重写回时每天向 1 回落的因子（只作用于 recall_term_weights；全局特征权重不衰减）。 */
  recallWeightDecayPerDay: 0.95,
  /** v2.1.0：用户说「你忘了」时相关词的加权倍数。 */
  recallMissBoost: 1.5,
  /**
   * v2.3.2：事实按作用域注入。
   * true：只注入 global + 本会话 + 本轮焦点对象的事实（默认，fail-closed）；
   * false：退回 v2.3.1 的"全池"行为（滚动升级/排障用）。
   */
  factScopeFilter: true,
  /** 采集过滤。 */
  ...COLLECT_DEFAULTS,
})

/** 情绪层默认值。 */
export const DEFAULT_MOOD_CONFIG = Object.freeze({
  dataDir: '',
  /** SQLite 数据库文件；空字符串表示 `<dataDir>/brain.db`。 */
  dbFile: '',
  enabled: true,
  /** 距上次更新超过这么多分钟才做时间衰减回归。 */
  moodDecayMinutes: 120,
  /** 每一侧心情轨迹保留条数。 */
  historyLimit: 30,
  /** 深夜（0–6 点）额外扣的精力。 */
  deepNightEnergyPenalty: 0.05,
  /** 深夜额外扣的心情值。 */
  deepNightValencePenalty: 0.02,
  ...COLLECT_DEFAULTS,
})

/** 人格层默认值。 */
export const DEFAULT_PERSONA_CONFIG = Object.freeze({
  dataDir: '',
  /** SQLite 数据库文件；空字符串表示 `<dataDir>/brain.db`。 */
  dbFile: '',
  enabled: true,
  /** 是否启用动态倾向（false 时固定用基线渲染）。 */
  dynamicsEnabled: true,
  /** 用户侧倾向基线：directness / pace / humor / detail。 */
  baselineUser: Object.freeze({ directness: 0.5, pace: 0.5, humor: 0.4, detail: 0.5 }),
  /** 助手侧倾向基线：warmth / directness / playfulness / proactivity。 */
  baselineSelf: Object.freeze({ warmth: 0.6, directness: 0.55, playfulness: 0.4, proactivity: 0.5 }),
  /** 助手侧每天向基线回归的比例。 */
  regressionPerDaySelf: 0.3,
  /** 用户侧每天向基线回归的比例（更慢，用户画像应相对稳定）。 */
  regressionPerDayUser: 0.12,
  ...COLLECT_DEFAULTS,
})

/** 上下文整理层默认值。 */
export const DEFAULT_CONTEXT_CONFIG = Object.freeze({
  dataDir: '',
  /** 是否注册 system prompt 注入段（false 时不注入，也不注册命令）。 */
  enabled: true,
  /** 注入文本总长上限（字符）。 */
  maxChars: 1800,
  /** 每侧最多注入几条事实。 */
  factLimit: 6,
  /** 工作记忆（从长期记忆捞出的相关回忆）单次注入的字符预算。 */
  workingMemoryMaxChars: 1200,
  /** v2.0.0 起召回预算的主名字（与 workingMemoryMaxChars 同义，优先读它）。 */
  recallMaxChars: 1200,
  /** 最多注入几条相关情节记忆。 */
  recallLimit: 4,
  /** 情节不够时，最多再补几条「相关旧对话/归档原文」。 */
  turnRecallLimit: 3,
  /** 同一条记忆多少轮内不重复注入（被再次提到时会刷新）。 */
  recallCooldownTurns: 3,
  /** 话题连续性：用最近几轮用户输入判断当前话题（context 的 recentTextsFor 会读它，1..3）。 */
  topicShiftEnabled: true,
  recallTopicTurns: 2,
  /** 归档（把已全存的旧轮次从当前会话 surface 移除，替换成一条极短标记）。 */
  archiveEnabled: false,
  /** 归档触发：上下文占用超过该比例（0..1）才考虑归档。 */
  archiveAtPercent: 0.5,
  /** 归档时保留最近多少轮（再加当前轮）。 */
  keepRecentTurns: 4,
  /** 单次最多归档多少轮。 */
  archiveMaxTurnsPerBatch: 8,
  /** 归档标记文案：oneline（一行完整）| compact（极短）。 */
  archiveMarker: 'oneline',
  /** 只归档这些会话（空数组=全部；验证时用白名单）。 */
  archiveSessionIds: Object.freeze([]),
  /** 安全闸：true 时只计算/校验/写日志，不 append（验证期默认 true）。 */
  archiveDryRun: true,
  /** 是否注入用户侧（关于你）。 */
  includeUser: true,
  /** 是否注入助手侧（关于我）。 */
  includeSelf: true,
  /** system prompt 段的排序位置（越大越靠后）。 */
  sectionOrder: 100,
  /** 域角色层（v2.2.0）：是否注册「角色 + 用户画像 + 专业规范/红线」注入段。 */
  roleEnabled: false,
  /** 域角色段的排序位置：默认比 context 段更靠前，静态前缀不打掉缓存。 */
  roleSectionOrder: DEFAULT_ROLE_SECTION_ORDER,
  /** 域角色内容（domain / title / identity / 画像 / 规范 / 红线 / 红旗 / 不确定策略）。 */
  role: DEFAULT_ROLE_CONFIG,
  /** v2.2.0 角色层（"我是谁"）：是否注入模型写出的自我定义段。 */
  characterEnabled: true,
  /** 角色段的排序位置：在静态规范（90）之后、动态上下文（100）之前。 */
  characterSectionOrder: 95,
  /** 角色定义注入上限（字符）。 */
  characterMaxChars: 600,
  /** 攒够多少轮新证据才让模型修订一次角色定义（避免每轮翻烧饼）。 */
  characterReviseEveryTurns: 6,
  /** v2.3.0 实体层：是否注入「当前对象」档案段 + 让后台整理抽取实体。 */
  entityEnabled: true,
  /** 一轮里最多注入几个对象的档案。 */
  entityLimit: 2,
  /** 「当前对象」段的字符上限。 */
  entityMaxChars: 400,
  /** 每个对象最多注入几条带时间要点。 */
  entityFactLimit: 6,
  /** 每个对象最多注入几条"最近聊到"。 */
  entityTurnLimit: 3,
  /** 激活扩散：把"和当前对象同段出现过"的其他对象也列出来。 */
  entitySpreadEnabled: true,
  /** 表意识槽位 TTL（分钟）：隔这么久再提「他」，不再接回上一个对象。 */
  entityFocusTtlMinutes: 30,
  /**
   * 睡眠期结构化巩固：`rule` = 只存原话片段（默认，零模型调用）；
   * `llm` = 让后台低频抽取「主诉 / 辨证 / 处方 / 复诊」这些字段；`off` = 完全关闭实体层抽取。
   */
  entityExtractMode: 'rule',
  /** 是否注册 /brain 命令。 */
  commandEnabled: true,
  /**
   * v2.3.7（P1 前置）：记忆召回排序用哪套分。
   *   - `legacy`：完全走旧三套打分器（不计算 access）；
   *   - `shadow`（默认）：**排序仍用旧分**，只额外算 access 并写 `access-shadow` 日志；
   *   - `auto`（v2.3.8）：仍从 shadow 开始，满足自动切换判据后按会话转 `active`（可回退）；
   *   - `active`：用 access 分数替换旧排序（配额仍按 v0.7 §5.3），可随时回退 `shadow`/`legacy`。
   * 自动切换判据见 `docs/DESIGN-access-shadow.md` §5 与 `/brain access`。
   */
  accessScoring: 'shadow',
  /**
   * v2.3.7（P2 即时体验 X）：是否注入「【即时】当前感受：…（只说这些，不新增情绪词）」约束段。
   * **默认 false（opt-in）**：关闭时零注入、零写表，行为与上一版完全一致。
   */
  feltEnabled: false,
  /**
   * v2.3.8：felt 投影阈值（**默认值 = v2.3.7 行为**；非法值回落默认）。
   * 只有 `feltEnabled:true` 时才生效；键含义见 `src/felt.js` 的 `FELT_THRESHOLDS`。
   */
  feltThresholds: Object.freeze({ ...FELT_THRESHOLDS }),
  /** 诊断：每次 sectionText() 被调用时写 section-text 日志（默认关）。 */
  debugSection: false,
  /** 后台消化相关（详见 consolidator.js 的 DEFAULT_CONSOLIDATE_CONFIG）。 */
  ...DEFAULT_CONSOLIDATE_CONFIG,
})

/** 通用：把原始 config 转对象并收集未知字段。 */
function prepare(raw, defaults, layer) {
  const warnings = []
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  if (raw !== null && raw !== undefined && (typeof raw !== 'object' || Array.isArray(raw))) {
    warnings.push(`${layer} config 不是对象，已按默认值处理`)
  }
  const known = new Set(Object.keys(defaults))
  for (const key of Object.keys(input)) {
    if (!known.has(key)) warnings.push(`${layer} 未知配置项 ${key} 已忽略`)
  }
  return { input, warnings }
}

/** 收采集过滤配置。 */
function collectConfig(input) {
  const includeSessions = Array.isArray(input.includeSessions)
    ? input.includeSessions.filter((item) => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : COLLECT_DEFAULTS.includeSessions
  return {
    collectSubagents: booleanOr(input.collectSubagents, COLLECT_DEFAULTS.collectSubagents),
    excludeSessionIdPattern: stringOr(input.excludeSessionIdPattern, COLLECT_DEFAULTS.excludeSessionIdPattern),
    includeSessions: Object.freeze([...includeSessions]),
    maxTextChars: integerOr(input.maxTextChars, COLLECT_DEFAULTS.maxTextChars, 50, 200000),
    minTextChars: integerOr(input.minTextChars, COLLECT_DEFAULTS.minTextChars, 1, 100),
    includeSystemEvents: booleanOr(input.includeSystemEvents, COLLECT_DEFAULTS.includeSystemEvents),
  }
}

/**
 * 归一化领域开关（v3.5.1）。
 *
 * 对象型配置做**逐键合并**：只认 `DOMAIN_DEFAULTS` 里已有的键，未识别键记 warning；
 * 非布尔的 `medical` 回落默认 false（不猜测「字符串 'true' 也算开」）。
 * 这样用户只传 `{ medical: true }` 时不会整体覆盖默认对象、丢掉其它域的默认值。
 */
function domainsConfig(input) {
  const warnings = []
  const raw = input?.domains
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
    warnings.push('dsh-memory domains 配置不是对象，已按默认值处理')
    return { domains: Object.freeze({ ...DOMAIN_DEFAULTS }), warnings }
  }
  const value = raw ?? {}
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(DOMAIN_DEFAULTS, key)) warnings.push(`dsh-memory 未知领域开关 ${key} 已忽略`)
  }
  return {
    domains: Object.freeze({
      ...DOMAIN_DEFAULTS,
      medical: typeof value.medical === 'boolean' ? value.medical : DOMAIN_DEFAULTS.medical,
    }),
    warnings,
  }
}

/** 归一化记忆层配置。 */
export function normalizeMemoryConfig(raw) {
  const { input, warnings } = prepare(raw, DEFAULT_MEMORY_CONFIG, 'dsh-memory')
  const domains = domainsConfig(input)
  warnings.push(...domains.warnings)
  return {
    warnings,
    config: Object.freeze({
      dataDir: typeof input.dataDir === 'string' ? input.dataDir.trim() : DEFAULT_MEMORY_CONFIG.dataDir,
      dbFile: typeof input.dbFile === 'string' ? input.dbFile.trim() : DEFAULT_MEMORY_CONFIG.dbFile,
      approvalKey: typeof input.approvalKey === 'string' ? input.approvalKey.trim() : DEFAULT_MEMORY_CONFIG.approvalKey,
      enabled: booleanOr(input.enabled, DEFAULT_MEMORY_CONFIG.enabled),
      domains: domains.domains,
      maxTurns: integerOr(input.maxTurns, DEFAULT_MEMORY_CONFIG.maxTurns, 2, 500),
      summaryThreshold: integerOr(input.summaryThreshold, DEFAULT_MEMORY_CONFIG.summaryThreshold, 2, 500),
      summaryEnabled: booleanOr(input.summaryEnabled, DEFAULT_MEMORY_CONFIG.summaryEnabled),
      factExtractInterval: integerOr(input.factExtractInterval, DEFAULT_MEMORY_CONFIG.factExtractInterval, 1, 100),
      factExtractMode: ['rule', 'llm', 'off'].includes(input.factExtractMode)
        ? input.factExtractMode
        : DEFAULT_MEMORY_CONFIG.factExtractMode,
      maxFactsPerSide: integerOr(input.maxFactsPerSide, DEFAULT_MEMORY_CONFIG.maxFactsPerSide, 5, 1000),
      maxFactsTotal: integerOr(input.maxFactsTotal, DEFAULT_MEMORY_CONFIG.maxFactsTotal, 0, 100000),
      identityPolicy: ['auto', 'self-fallback', 'deny'].includes(String(input.identityPolicy ?? '').trim())
        ? String(input.identityPolicy).trim()
        : DEFAULT_MEMORY_CONFIG.identityPolicy,
      maxFactChars: integerOr(input.maxFactChars, DEFAULT_MEMORY_CONFIG.maxFactChars, 20, 200),
      writeMarkdown: booleanOr(input.writeMarkdown, DEFAULT_MEMORY_CONFIG.writeMarkdown),
      recallLearningEnabled: booleanOr(input.recallLearningEnabled, DEFAULT_MEMORY_CONFIG.recallLearningEnabled),
      recallLearningMode: ['rule', 'llm'].includes(input.recallLearningMode)
        ? input.recallLearningMode
        : DEFAULT_MEMORY_CONFIG.recallLearningMode,
      recallLearningRate: clamp(
        numberOr(input.recallLearningRate, DEFAULT_MEMORY_CONFIG.recallLearningRate),
        0.01,
        0.5,
      ),
      recallUsefulnessAlpha: clamp(
        numberOr(input.recallUsefulnessAlpha, DEFAULT_MEMORY_CONFIG.recallUsefulnessAlpha),
        0.05,
        0.9,
      ),
      recallFeatureRate: clamp(
        numberOr(input.recallFeatureRate, DEFAULT_MEMORY_CONFIG.recallFeatureRate),
        0.01,
        0.5,
      ),
      recallWeightDecayPerDay: clamp(
        numberOr(input.recallWeightDecayPerDay, DEFAULT_MEMORY_CONFIG.recallWeightDecayPerDay),
        0.5,
        1,
      ),
      recallMissBoost: clamp(numberOr(input.recallMissBoost, DEFAULT_MEMORY_CONFIG.recallMissBoost), 1, 3),
      // v2.3.2：事实按作用域注入（global + 本会话 + 焦点对象）。false = 退回 v2.3.1 的全池行为。
      factScopeFilter: booleanOr(input.factScopeFilter, DEFAULT_MEMORY_CONFIG.factScopeFilter),
      ...collectConfig(input),
    }),
  }
}

/** 归一化情绪层配置。 */
export function normalizeMoodConfig(raw) {
  const { input, warnings } = prepare(raw, DEFAULT_MOOD_CONFIG, 'dsh-mood')
  return {
    warnings,
    config: Object.freeze({
      dataDir: typeof input.dataDir === 'string' ? input.dataDir.trim() : DEFAULT_MOOD_CONFIG.dataDir,
      dbFile: typeof input.dbFile === 'string' ? input.dbFile.trim() : DEFAULT_MOOD_CONFIG.dbFile,
      enabled: booleanOr(input.enabled, DEFAULT_MOOD_CONFIG.enabled),
      moodDecayMinutes: integerOr(input.moodDecayMinutes, DEFAULT_MOOD_CONFIG.moodDecayMinutes, 10, 10080),
      historyLimit: integerOr(input.historyLimit, DEFAULT_MOOD_CONFIG.historyLimit, 5, 500),
      deepNightEnergyPenalty: clamp(
        numberOr(input.deepNightEnergyPenalty, DEFAULT_MOOD_CONFIG.deepNightEnergyPenalty),
        0,
        0.5,
      ),
      deepNightValencePenalty: clamp(
        numberOr(input.deepNightValencePenalty, DEFAULT_MOOD_CONFIG.deepNightValencePenalty),
        0,
        0.5,
      ),
      ...collectConfig(input),
    }),
  }
}

/** 归一化人格层配置。 */
export function normalizePersonaConfig(raw) {
  const { input, warnings } = prepare(raw, DEFAULT_PERSONA_CONFIG, 'dsh-persona')
  const userInput = input.baselineUser !== null && typeof input.baselineUser === 'object' ? input.baselineUser : {}
  const selfInput = input.baselineSelf !== null && typeof input.baselineSelf === 'object' ? input.baselineSelf : {}
  const userBase = DEFAULT_PERSONA_CONFIG.baselineUser
  const selfBase = DEFAULT_PERSONA_CONFIG.baselineSelf
  return {
    warnings,
    config: Object.freeze({
      dataDir: typeof input.dataDir === 'string' ? input.dataDir.trim() : DEFAULT_PERSONA_CONFIG.dataDir,
      dbFile: typeof input.dbFile === 'string' ? input.dbFile.trim() : DEFAULT_PERSONA_CONFIG.dbFile,
      enabled: booleanOr(input.enabled, DEFAULT_PERSONA_CONFIG.enabled),
      dynamicsEnabled: booleanOr(input.dynamicsEnabled, DEFAULT_PERSONA_CONFIG.dynamicsEnabled),
      baselineUser: Object.freeze({
        directness: clamp(numberOr(userInput.directness, userBase.directness), 0, 1),
        pace: clamp(numberOr(userInput.pace, userBase.pace), 0, 1),
        humor: clamp(numberOr(userInput.humor, userBase.humor), 0, 1),
        detail: clamp(numberOr(userInput.detail, userBase.detail), 0, 1),
      }),
      baselineSelf: Object.freeze({
        warmth: clamp(numberOr(selfInput.warmth, selfBase.warmth), 0, 1),
        directness: clamp(numberOr(selfInput.directness, selfBase.directness), 0, 1),
        playfulness: clamp(numberOr(selfInput.playfulness, selfBase.playfulness), 0, 1),
        proactivity: clamp(numberOr(selfInput.proactivity, selfBase.proactivity), 0, 1),
      }),
      regressionPerDaySelf: clamp(
        numberOr(input.regressionPerDaySelf, DEFAULT_PERSONA_CONFIG.regressionPerDaySelf),
        0,
        1,
      ),
      regressionPerDayUser: clamp(
        numberOr(input.regressionPerDayUser, DEFAULT_PERSONA_CONFIG.regressionPerDayUser),
        0,
        1,
      ),
      ...collectConfig(input),
    }),
  }
}

/** 归一化上下文整理层配置。 */
export function normalizeContextConfig(raw) {
  const { input, warnings } = prepare(raw, DEFAULT_CONTEXT_CONFIG, 'dsh-context')
  return {
    warnings,
    config: Object.freeze({
      dataDir: typeof input.dataDir === 'string' ? input.dataDir.trim() : DEFAULT_CONTEXT_CONFIG.dataDir,
      enabled: booleanOr(input.enabled, DEFAULT_CONTEXT_CONFIG.enabled),
      maxChars: integerOr(input.maxChars, DEFAULT_CONTEXT_CONFIG.maxChars, 200, 20000),
      factLimit: integerOr(input.factLimit, DEFAULT_CONTEXT_CONFIG.factLimit, 0, 50),
      workingMemoryMaxChars: integerOr(
        input.workingMemoryMaxChars,
        DEFAULT_CONTEXT_CONFIG.workingMemoryMaxChars,
        200,
        8000,
      ),
      recallMaxChars: integerOr(input.recallMaxChars, DEFAULT_CONTEXT_CONFIG.recallMaxChars, 200, 8000),
      recallLimit: integerOr(input.recallLimit, DEFAULT_CONTEXT_CONFIG.recallLimit, 0, 10),
      turnRecallLimit: integerOr(input.turnRecallLimit, DEFAULT_CONTEXT_CONFIG.turnRecallLimit, 0, 10),
      recallCooldownTurns: integerOr(input.recallCooldownTurns, DEFAULT_CONTEXT_CONFIG.recallCooldownTurns, 0, 20),
      topicShiftEnabled: booleanOr(input.topicShiftEnabled, DEFAULT_CONTEXT_CONFIG.topicShiftEnabled),
      recallTopicTurns: integerOr(input.recallTopicTurns, DEFAULT_CONTEXT_CONFIG.recallTopicTurns, 1, 3),
      archiveEnabled: booleanOr(input.archiveEnabled, DEFAULT_CONTEXT_CONFIG.archiveEnabled),
      archiveAtPercent: clamp(numberOr(input.archiveAtPercent, DEFAULT_CONTEXT_CONFIG.archiveAtPercent), 0.1, 0.95),
      keepRecentTurns: integerOr(input.keepRecentTurns, DEFAULT_CONTEXT_CONFIG.keepRecentTurns, 1, 50),
      archiveMaxTurnsPerBatch: integerOr(
        input.archiveMaxTurnsPerBatch,
        DEFAULT_CONTEXT_CONFIG.archiveMaxTurnsPerBatch,
        1,
        100,
      ),
      archiveMarker: ['oneline', 'compact'].includes(input.archiveMarker)
        ? input.archiveMarker
        : DEFAULT_CONTEXT_CONFIG.archiveMarker,
      archiveSessionIds: Object.freeze(
        Array.isArray(input.archiveSessionIds)
          ? input.archiveSessionIds.filter((item) => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
          : [...DEFAULT_CONTEXT_CONFIG.archiveSessionIds],
      ),
      archiveDryRun: booleanOr(input.archiveDryRun, DEFAULT_CONTEXT_CONFIG.archiveDryRun),
      includeUser: booleanOr(input.includeUser, DEFAULT_CONTEXT_CONFIG.includeUser),
      includeSelf: booleanOr(input.includeSelf, DEFAULT_CONTEXT_CONFIG.includeSelf),
      sectionOrder: numberOr(input.sectionOrder, DEFAULT_CONTEXT_CONFIG.sectionOrder),
      roleEnabled: booleanOr(input.roleEnabled, DEFAULT_CONTEXT_CONFIG.roleEnabled),
      roleSectionOrder: numberOr(input.roleSectionOrder, DEFAULT_CONTEXT_CONFIG.roleSectionOrder),
      role: normalizeRoleConfig(input.role, DEFAULT_CONTEXT_CONFIG.role),
      characterEnabled: booleanOr(input.characterEnabled, DEFAULT_CONTEXT_CONFIG.characterEnabled),
      characterSectionOrder: numberOr(input.characterSectionOrder, DEFAULT_CONTEXT_CONFIG.characterSectionOrder),
      characterMaxChars: integerOr(input.characterMaxChars, DEFAULT_CONTEXT_CONFIG.characterMaxChars, 120, 4000),
      characterReviseEveryTurns: integerOr(
        input.characterReviseEveryTurns,
        DEFAULT_CONTEXT_CONFIG.characterReviseEveryTurns,
        1,
        200,
      ),
      entityEnabled: booleanOr(input.entityEnabled, DEFAULT_CONTEXT_CONFIG.entityEnabled),
      entityLimit: integerOr(input.entityLimit, DEFAULT_CONTEXT_CONFIG.entityLimit, 1, 5),
      entityMaxChars: integerOr(input.entityMaxChars, DEFAULT_CONTEXT_CONFIG.entityMaxChars, 80, 2000),
      entityFactLimit: integerOr(input.entityFactLimit, DEFAULT_CONTEXT_CONFIG.entityFactLimit, 0, 20),
      entityTurnLimit: integerOr(input.entityTurnLimit, DEFAULT_CONTEXT_CONFIG.entityTurnLimit, 0, 10),
      entitySpreadEnabled: booleanOr(input.entitySpreadEnabled, DEFAULT_CONTEXT_CONFIG.entitySpreadEnabled),
      entityFocusTtlMinutes: integerOr(
        input.entityFocusTtlMinutes,
        DEFAULT_CONTEXT_CONFIG.entityFocusTtlMinutes,
        1,
        1440,
      ),
      entityExtractMode: ['rule', 'llm', 'off'].includes(String(input.entityExtractMode ?? '').trim())
        ? String(input.entityExtractMode).trim()
        : DEFAULT_CONTEXT_CONFIG.entityExtractMode,
      commandEnabled: booleanOr(input.commandEnabled, DEFAULT_CONTEXT_CONFIG.commandEnabled),
      accessScoring: ['legacy', 'shadow', 'auto', 'active'].includes(String(input.accessScoring ?? '').trim())
        ? String(input.accessScoring).trim()
        : DEFAULT_CONTEXT_CONFIG.accessScoring,
      feltEnabled: booleanOr(input.feltEnabled, DEFAULT_CONTEXT_CONFIG.feltEnabled),
      // v2.3.8：felt 阈值可配置（逐项 clamp；非法/缺省回落默认 → 默认输出与 v2.3.7 相同）。
      feltThresholds: Object.freeze(
        normalizeFeltThresholds(
          input.feltThresholds !== null && typeof input.feltThresholds === 'object' ? input.feltThresholds : {},
          DEFAULT_CONTEXT_CONFIG.feltThresholds,
        ),
      ),
      debugSection: booleanOr(input.debugSection, DEFAULT_CONTEXT_CONFIG.debugSection),
      consolidateEnabled: booleanOr(input.consolidateEnabled, DEFAULT_CONTEXT_CONFIG.consolidateEnabled),
      consolidateEveryTurns: integerOr(
        input.consolidateEveryTurns,
        DEFAULT_CONTEXT_CONFIG.consolidateEveryTurns,
        1,
        100,
      ),
      idleConsolidateMs: integerOr(input.idleConsolidateMs, DEFAULT_CONTEXT_CONFIG.idleConsolidateMs, 0, 3600000),
      consolidateMode: ['rule', 'llm', 'off'].includes(input.consolidateMode)
        ? input.consolidateMode
        : DEFAULT_CONTEXT_CONFIG.consolidateMode,
      consolidateMaxTurns: integerOr(input.consolidateMaxTurns, DEFAULT_CONTEXT_CONFIG.consolidateMaxTurns, 1, 100),
      consolidateMinTurns: integerOr(input.consolidateMinTurns, DEFAULT_CONTEXT_CONFIG.consolidateMinTurns, 1, 100),
      consolidateEpisodeMaxChars: integerOr(
        input.consolidateEpisodeMaxChars,
        DEFAULT_CONTEXT_CONFIG.consolidateEpisodeMaxChars,
        40,
        400,
      ),
      summaryAppendMaxChars: integerOr(
        input.summaryAppendMaxChars,
        DEFAULT_CONTEXT_CONFIG.summaryAppendMaxChars,
        120,
        4000,
      ),
      debugConsolidate: booleanOr(input.debugConsolidate, DEFAULT_CONTEXT_CONFIG.debugConsolidate),
    }),
  }
}
