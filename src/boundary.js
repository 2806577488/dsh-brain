/**
 * 角色记忆访问边界（Phase 1：认知隔离）。
 *
 * 与 `src/access.js` 的严格分工：
 * - `access.js`：**检索相关性打分**（rec / rel / imp / goal / mood + 曝光惩罚），只回答"先给哪条"；
 * - `boundary.js`：**访问权限判定**，只回答"这个请求属于哪个认知空间、能不能读/写角色记忆"。
 *
 * 两者不得互相调用，也不得共用命名。任何检索优化（召回率、配额、排序）都不得绕过本模块。
 *
 * Phase 1 的默认策略：
 * - `auto`（默认）：单角色部署（`characters` 只有默认卡、且没有非 self 的会话绑定）允许
 *   无绑定会话回退到 `'self'` 并标记 `degraded`；多角色部署对无绑定会话直接 `denied`。
 * - `self-fallback` / `deny`：显式覆盖上述判定（部署级配置）。
 *
 * Phase 3 的授权（memory_access_grants）从这里扩展：`grantFilter()` 目前恒为 null，
 * 未来的实现只允许在 `boundaryResult()` 之上增加"用户显式授权"的可见集合，不得放宽私有边界。
 */

/** 默认角色（单角色部署的固定角色卡）。 */
export const DEFAULT_CHARACTER_ID = 'self'

/** 认知空间 id 与角色的关系：1:1，派生而非另存，避免双写。 */
export const SPACE_PREFIX = 'space:'

/** 边界模式。 */
export const BOUNDARY_MODES = Object.freeze(['bound', 'degraded', 'denied'])

/** 身份策略。 */
export const IDENTITY_POLICIES = Object.freeze(['auto', 'self-fallback', 'deny'])

/**
 * v3.3.1（安全修复）：只有 `createAccessContext()` 生成的上下文才可信。
 * 调用方不能通过手工构造 `{ mode:'bound', characterId:'...' }` 绕过 Boundary。
 */
const trustedContexts = new WeakSet()

function trust(context) {
  trustedContexts.add(context)
  return context
}

/** 该访问上下文是否由本模块生成（不可伪造）。 */
export function isTrustedBoundary(context) {
  return context !== null && typeof context === 'object' && trustedContexts.has(context)
}

/** 规范化角色 id（空值回落默认角色）。 */
export function normalizeCharacterId(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : DEFAULT_CHARACTER_ID
}

/** 角色 → 认知空间 id（1:1 派生）。 */
export function spaceIdOf(characterId) {
  return `${SPACE_PREFIX}${normalizeCharacterId(characterId)}`
}

/** 规范化身份策略（非法值按 `auto`）。 */
export function normalizeIdentityPolicy(value) {
  return IDENTITY_POLICIES.includes(value) ? value : 'auto'
}

/**
 * 解析部署实际生效的身份策略。
 *
 * `auto` 只在"确实只有一个角色"时允许回退到 `self`：
 * - `characters > 1`：库里有第二张角色卡；
 * - `foreignBindings > 0`：已有会话绑定到非 self 角色。
 * 任一成立即视为多角色部署，无绑定会话一律 `deny`。
 *
 * @param {{configured?: string, characterCount?: number, foreignBindings?: number}} input
 * @returns {'self-fallback'|'deny'}
 */
export function resolveIdentityPolicy({ configured = 'auto', characterCount = 0, foreignBindings = 0 } = {}) {
  const policy = normalizeIdentityPolicy(configured)
  if (policy === 'self-fallback' || policy === 'deny') return policy
  const multi = (Number(characterCount) || 0) > 1 || (Number(foreignBindings) || 0) > 0
  return multi ? 'deny' : 'self-fallback'
}

/** 构造一个拒绝上下文（fail-closed）。 */
function deniedContext(sessionId, reason, policy) {
  return trust(Object.freeze({
    mode: 'denied',
    sessionId,
    characterId: null,
    spaceId: null,
    policy,
    reason,
    permissions: Object.freeze({ privateRead: false, sharedRead: true, grants: Object.freeze([]) }),
    degraded: false,
  }))
}

/**
 * 解析一次请求的访问上下文。
 *
 * **绝不**用"最近活动会话"或其他会话的绑定回退；`sessionId` 缺失即拒绝；
 * 只有显式绑定（`boundCharacterId`）或单角色部署的 `self` 回退才能得到可读角色。
 *
 * @param {{sessionId?: string, boundCharacterId?: string|null, policy?: 'self-fallback'|'deny', reason?: string}} input
 * @returns {{mode: 'bound'|'degraded'|'denied', sessionId: string, characterId: string|null, spaceId: string|null,
 *   policy: string, reason: string|null, permissions: Readonly<object>, degraded: boolean}}
 */
export function createAccessContext({ sessionId, boundCharacterId, policy = 'self-fallback', reason } = {}) {
  const key = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (key.length === 0) return deniedContext(key, reason ?? 'missing-session', policy)

  if (typeof boundCharacterId === 'string' && boundCharacterId.trim().length > 0) {
    const characterId = boundCharacterId.trim()
    return trust(Object.freeze({
      mode: 'bound',
      sessionId: key,
      characterId,
      spaceId: spaceIdOf(characterId),
      policy,
      reason: null,
      permissions: Object.freeze({ privateRead: true, sharedRead: true, grants: Object.freeze([]) }),
      degraded: false,
    }))
  }

  if (policy === 'self-fallback') {
    return trust(Object.freeze({
      mode: 'degraded',
      sessionId: key,
      characterId: DEFAULT_CHARACTER_ID,
      spaceId: spaceIdOf(DEFAULT_CHARACTER_ID),
      policy,
      reason: reason ?? 'no-binding-self-fallback',
      permissions: Object.freeze({ privateRead: true, sharedRead: true, grants: Object.freeze([]) }),
      degraded: true,
    }))
  }

  return deniedContext(key, reason ?? 'no-binding-denied', policy)
}

/** 是否拒绝访问。 */
export function isDenied(context) {
  return context === undefined || context === null || context.mode === 'denied'
}

/**
 * 权限判定结果 —— **唯一的读取凭据**。
 *
 * 调用方必须先检查 `allowed`，之后才能构建查询：
 * - `allowed: true` 时 `characterId` 一定非空，查询必须用它过滤；
 * - `allowed: false` 时不得执行任何角色记忆查询（返回空），也不得把"没有过滤条件"当成全角色可见。
 *
 * 不再提供"返回 SQL 片段或 null"的接口：null 与"不需要过滤"无法在类型上区分，容易被误用成全库查询。
 *
 * @param {object} context `createAccessContext()` 的返回值。
 * @returns {{allowed: true, characterId: string, spaceId: string, mode: string, degraded: boolean}
 *   | {allowed: false, reason: string}}
 */
export function boundaryResult(context) {
  if (isDenied(context)) {
    return { allowed: false, reason: context?.reason ?? 'denied' }
  }
  if (typeof context.characterId !== 'string' || context.characterId.length === 0) {
    return { allowed: false, reason: 'missing-character' }
  }
  return {
    allowed: true,
    characterId: context.characterId,
    spaceId: context.spaceId ?? spaceIdOf(context.characterId),
    mode: context.mode,
    degraded: context.degraded === true,
  }
}

/**
 * Phase 3 授权扩展点：返回跨角色可见的额外过滤片段。
 *
 * Phase 1 恒为 null（只允许自己的认知空间）。未来实现时必须保持：
 * - 仍以 `boundaryResult()` 的私有边界为下限；
 * - 每条授权可撤销、可审计；
 * - 不得因语义相似而放宽。
 *
 * @returns {null}
 */
export function grantFilter() {
  return null
}

/** 日志/健康面用的紧凑描述（不含原文）。 */
export function describeBoundary(context) {
  if (context === undefined || context === null) {
    return { mode: 'denied', characterId: null, spaceId: null, reason: 'missing-context' }
  }
  return {
    mode: context.mode,
    characterId: context.characterId ?? null,
    spaceId: context.spaceId ?? null,
    policy: context.policy ?? 'auto',
    reason: context.reason ?? null,
    degraded: context.degraded === true,
  }
}
