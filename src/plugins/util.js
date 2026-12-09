/**
 * 插件入口的共用小工具（v2.3.1）。
 *
 * 为什么需要：bundle 里四个层是四行独立插件，而包根 `index.js` 是兼容入口
 * （旧 profile 里可能留着指向包根的行）。两种行同时存在时，同一个服务会被
 * 第二次 `provide`，Cordis 会抛"服务已存在"。这里统一成：先看有没有，有就跳过
 * 并记日志；真的失败也不把 DSH 启动搞挂。
 */

/**
 * 这个服务名当前是否已被提供（兼容入口 / 重复挂载检测）。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @param {string} serviceName 服务名（如 brainMemory）。
 * @returns {boolean}
 */
export function serviceExists(ctx, serviceName) {
  try {
    if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function') return false
    const existing = ctx.get(serviceName)
    return existing !== undefined && existing !== null
  } catch {
    return false
  }
}

/**
 * 提供本层服务；已存在或提供失败时返回 false（调用方负责把刚建好的资源关掉）。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文。
 * @param {string} serviceName 服务名。
 * @param {object} service 服务实例。
 * @param {(event: string, data?: object) => void} [log] 日志函数。
 * @returns {boolean} 是否由本次调用真正提供。
 */
export function provideLayer(ctx, serviceName, service, log) {
  if (serviceExists(ctx, serviceName)) {
    log?.('service-exists', { service: serviceName })
    return false
  }
  try {
    ctx.provide(serviceName, service)
    return true
  } catch (error) {
    log?.('provide-failed', { service: serviceName, message: error?.message ?? String(error) })
    return false
  }
}
