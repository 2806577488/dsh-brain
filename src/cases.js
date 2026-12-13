/**
 * v3.7.2（Phase 2 目录级迁移）：**医疗扩展的兼容入口（re-export shim）**。
 *
 * 完整实现已搬到 `src/extensions/medical/cases.js`；本文件只做转发，保证
 * 既有 `import … from './cases.js'`（含包外调用方与历史文档里的路径）继续可用。
 *
 * 约定（见 docs/PHASE2-scope-revision.md）：
 * - 本文件**不新增任何实现**，实现只在扩展目录；
 * - 通用核心**不得静态 import 本文件**，也不得依赖 `cases` / `encounters` /
 *   `case_notes` 三张表；
 * - 只有显式启用 `domains.medical` 时 `memory.js` 才在运行时
 *   `require('./extensions/medical/cases.js')` 加载扩展（未启用时不建表、不加载）。
 */
export * from './extensions/medical/cases.js'
