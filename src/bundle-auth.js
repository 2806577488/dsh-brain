/**
 * v3.9.17（任务书 P0-03 / 五插件内部认证）：
 * dsh-brain 仓库内五个插件之间的**应用层能力隔离**。
 *
 * 五个插件：
 *   dsh-memory / dsh-mood / dsh-persona / dsh-context 提供 brain* 服务；
 *   dsh-brain-ui 只消费这些服务（Host 半）。
 *
 * 机制：
 *   - 每个插件在 apply 时，用 `claimBundleIdentity(ctx, pluginId)` 认领**本 ctx 内唯一**的身份令牌；
 *     令牌是不可枚举的模块私有对象，不能由 pluginId 字符串冒充；
 *   - 服务拥有者在 provide 后用 `registerBundleService(ctx, token, serviceName, service)` 注册；
 *   - 本仓库插件通过 `createBundleContext(ctx, token)` 得到的上下文代理取服务：
 *     `guardedCtx.get(name)` 会按 (pluginId, serviceName) 的权限表返回**受限门面**，
 *     未授权的服务/方法直接不可见（undefined）。
 *
 * 边界说明（必须诚实）：
 *   - 这是同一 JS 进程 / 同一 Cordis ctx 里的应用层认证，不能防御蓄意读取模块私有状态、
 *     直接改 `ctx.provide` 外部对象、或 import 内部文件的恶意代码；真正的进程级隔离
 *     需要 DSH Host 提供进程/沙箱能力。
 *   - 其他第三方插件（不在本仓库五个之内）不在本机制的服务对象中；它们仍能通过
 *     `ctx.get('brain*')` 的兼容公开面访问原始服务。
 *   - 该代理是 dsh-brain 五个插件自己的调用门面（context/consolidator/archiver/ui），
 *     保证它们只能按权限表取服务，不能把“任何服务都能拿来乱改”当默认能力。
 */

const BROKER_SYMBOL = Symbol.for('@shenyue/dsh-brain/bundle-auth/v1')

/** 五个插件及其被授予的服务权限。'*' 表示该服务全部公开能力。 */
export const BUNDLE_PERMISSIONS = Object.freeze({
  'dsh-memory': Object.freeze({}),
  'dsh-mood': Object.freeze({ brainMemory: Object.freeze(['characterForSession']) }),
  'dsh-persona': Object.freeze({ brainMemory: Object.freeze(['characterForSession']) }),
  'dsh-context': Object.freeze({
    brainMemory: '*',
    brainMood: Object.freeze(['current', 'history', 'health']),
    brainPersona: Object.freeze(['traits', 'render', 'health', 'baseline']),
    brainContext: '*',
  }),
  'dsh-brain-ui': Object.freeze({
    brainMemory: Object.freeze([
      'dbFile',
      'counts',
      'facts',
      'episodes',
      'recentTurns',
      'snapshot',
      'reset',
    ]),
    brainMood: Object.freeze(['current', 'reset']),
    brainPersona: Object.freeze(['traits', 'baseline', 'reset']),
    brainContext: Object.freeze(['config', 'snapshot', 'consolidateNow']),
  }),
})

/** 每个插件被允许注册（提供）的服务。 */
const PROVIDERS = Object.freeze({
  'dsh-memory': Object.freeze(['brainMemory']),
  'dsh-mood': Object.freeze(['brainMood']),
  'dsh-persona': Object.freeze(['brainPersona']),
  'dsh-context': Object.freeze(['brainContext']),
  'dsh-brain-ui': Object.freeze([]),
})

export const BUNDLE_PLUGIN_IDS = Object.freeze(Object.keys(BUNDLE_PERMISSIONS))

function isObjectLike(value) {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

/** 建一个只暴露白名单成员的受限门面；非白名单成员返回 undefined。 */
function createFacade(service, allowList) {
  if (allowList === '*') return service
  const allowed = new Set(allowList)
  const proxy = new Proxy(Object.create(null), {
    get(_target, prop) {
      if (typeof prop !== 'string' || !allowed.has(prop)) return undefined
      const value = service[prop]
      return typeof value === 'function' ? value.bind(service) : value
    },
    has(_target, prop) {
      return typeof prop === 'string' && allowed.has(prop)
    },
    ownKeys() {
      return [...allowed]
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== 'string' || !allowed.has(prop)) return undefined
      return { configurable: true, enumerable: true, writable: false, value: service[prop] }
    },
  })
  return proxy
}

function getBroker() {
  const existing = globalThis[BROKER_SYMBOL]
  if (existing !== undefined && existing !== null) return existing

  /** ctx -> { tokens: Map<pluginId, token>, identities: Map<token, pluginId>, services: Map<name,{owner,service}> } */
  const contexts = new WeakMap()
  const stateFor = (ctx) => {
    let state = contexts.get(ctx)
    if (state === undefined) {
      state = { tokens: new Map(), identities: new Map(), services: new Map() }
      contexts.set(ctx, state)
    }
    return state
  }

  const broker = {
    /** 认领本 ctx 内某个插件身份；同一 id 只能被认领一次（除非先 release）。 */
    claim(ctx, pluginId) {
      if (!isObjectLike(ctx) || typeof pluginId !== 'string' || !Object.hasOwn(PROVIDERS, pluginId)) return null
      const state = stateFor(ctx)
      if (state.tokens.has(pluginId)) return null
      const token = Object.freeze(Object.create(null))
      state.tokens.set(pluginId, token)
      state.identities.set(token, pluginId)
      return token
    },
    hasContext(ctx) {
      return isObjectLike(ctx) && contexts.has(ctx)
    },
    identityOf(ctx, token) {
      if (!isObjectLike(ctx) || !isObjectLike(token)) return null
      return contexts.get(ctx)?.identities.get(token) ?? null
    },
    release(ctx, token) {
      if (!isObjectLike(ctx) || !isObjectLike(token)) return false
      const state = contexts.get(ctx)
      if (state === undefined) return false
      const pluginId = state.identities.get(token)
      if (pluginId === undefined) return false
      state.identities.delete(token)
      if (state.tokens.get(pluginId) === token) state.tokens.delete(pluginId)
      for (const [name, provider] of [...state.services]) {
        if (provider.owner === pluginId) state.services.delete(name)
      }
      return true
    },
    provide(ctx, token, serviceName, service) {
      if (!isObjectLike(ctx) || !isObjectLike(token) || !isObjectLike(service)) return false
      const state = contexts.get(ctx)
      const pluginId = state?.identities.get(token)
      if (pluginId === undefined) return false
      if (!PROVIDERS[pluginId].includes(serviceName)) return false
      if (state.services.has(serviceName)) return false
      state.services.set(serviceName, { owner: pluginId, service })
      return true
    },
    unprovide(ctx, token, serviceName) {
      const state = contexts.get(ctx)
      const pluginId = state?.identities.get(token)
      if (pluginId === undefined) return false
      if (!PROVIDERS[pluginId].includes(serviceName)) return false
      const provider = state.services.get(serviceName)
      if (provider === undefined || provider.owner !== pluginId) return false
      state.services.delete(serviceName)
      return true
    },
    /** 按 (调用方身份, 服务名) 权限表返回受限门面；未授权/未注册返回 undefined。 */
    resolve(ctx, token, serviceName) {
      if (!isObjectLike(ctx) || !isObjectLike(token)) return undefined
      const state = contexts.get(ctx)
      const pluginId = state?.identities.get(token)
      if (pluginId === undefined) return undefined
      const allow = BUNDLE_PERMISSIONS[pluginId]?.[serviceName]
      if (allow === undefined) return undefined
      if (allow !== '*' && (!Array.isArray(allow) || allow.length === 0)) return undefined
      const provider = state.services.get(serviceName)
      if (provider === undefined) return undefined
      return createFacade(provider.service, allow)
    },
  }
  Object.defineProperty(globalThis, BROKER_SYMBOL, {
    value: broker,
    configurable: true,
    enumerable: false,
    writable: false,
  })
  return broker
}

/** 认领本 ctx 内的插件身份令牌；失败（重复/非法 id）返回 null。 */
export function claimBundleIdentity(ctx, pluginId) {
  return getBroker().claim(ctx, pluginId)
}

/** 释放身份并移除该身份提供的全部服务（卸载/HMR 清理用）。 */
export function releaseBundleIdentity(ctx, token) {
  return getBroker().release(ctx, token)
}

/** 注册本插件提供的 brain* 服务；成功返回 true。 */
export function registerBundleService(ctx, token, serviceName, service) {
  return getBroker().provide(ctx, token, serviceName, service)
}

/** 注销本插件提供的 brain* 服务。 */
export function unregisterBundleService(ctx, token, serviceName) {
  return getBroker().unprovide(ctx, token, serviceName)
}

/** 按调用方令牌解析受限服务门面；未授权返回 undefined。 */
export function resolveBundleService(ctx, token, serviceName) {
  return getBroker().resolve(ctx, token, serviceName)
}

/** 当前 ctx 是否已有任何 dsh-brain 认证身份（供兼容/诊断用）。 */
export function hasBundleContext(ctx) {
  return getBroker().hasContext(ctx)
}

/**
 * 获取某 ctx 上的 dsh-brain 认证代理：boss 服务走权限表，其它服务走原始 ctx.get。
 * 非 brain* 服务与 ctx 自身的方法不受影响。
 */
export function createBundleContext(ctx, token) {
  if (!isObjectLike(ctx) || !isObjectLike(token)) return ctx
  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'get') {
        return (name, ...rest) => {
          if (typeof name === 'string' && name.startsWith('brain')) {
            return getBroker().resolve(target, token, name)
          }
          return target.get(name, ...rest)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/**
 * 读取 broker（给独立包 UI 用；UI package 不 import 本文件也能通过同一全局 symbol 取）。
 * @returns {typeof getBroker extends () => infer T ? T : any}
 */
export function getBundleAuthBroker() {
  return getBroker()
}
