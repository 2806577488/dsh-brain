/**
 * DSH 助手大脑（Host 插件 bundle 根入口 / 兼容入口）。
 *
 * 正式安装把 4 个独立 Host 插件行写进 bundle 的 `cordis.patch.yml`：
 *   - dsh-memory   记忆层      → Service `brainMemory`
 *   - dsh-mood     情绪层      → Service `brainMood`
 *   - dsh-persona  人格收集层  → Service `brainPersona`
 *   - dsh-context  工作记忆层（当前上下文）→ Service `brainContext`（召回 + 归档 + /brain 命令）
 *
 * 包根入口是**兼容薄入口**：如果某个 profile 里还留着指向包根的旧行
 * （`name: '@shenyue/dsh-brain'`），它只会挂起工作记忆层（召回 + 归档 + 命令），
 * 四层数据仍由各自的子路径行提供。新配置请直接用 4 个子路径行。
 *
 * v2.3.1：入口里做了「服务已存在就跳过」的守卫（见 src/plugins/util.js），
 * 所以兼容入口行与 `dsh-context` 子路径行同时存在时不会重复 provide、也不会抛错。
 */

export { name, inject, apply } from './src/plugins/context.js'
