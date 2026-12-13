/**
 * v3.8.1（R-R1）测试辅助：为测试预置角色卡。
 *
 * `memory.setCharacter` 现在拒绝不存在于 `characters` 表的角色（fail-closed），
 * 测试在绑定角色之前必须先建角色行。本函数幂等（`INSERT OR IGNORE`），
 * 可以在同一个 memory 实例上重复调用。
 *
 * 用法：
 *   import { seedCharacters } from './character-fixture.mjs'
 *   seedCharacters(memory, ['c-A', 'c-B'])
 */
export function seedCharacters(memory, ids = []) {
  const handle = typeof memory?.handle === 'function' ? memory.handle() : undefined
  if (!handle || typeof handle.prepare !== 'function') return 0
  const at = new Date().toISOString()
  let inserted = 0
  let statement
  try {
    statement = handle.prepare('INSERT OR IGNORE INTO characters(id, name, created_at) VALUES(?, ?, ?)')
  } catch {
    return 0
  }
  for (const id of Array.isArray(ids) ? ids : []) {
    const clean = String(id ?? '').trim()
    if (clean.length === 0) continue
    try {
      const result = statement.run(clean, clean, at)
      inserted += Number(result?.changes) || 0
    } catch {
      /* 已存在/表不可用时忽略 */
    }
  }
  return inserted
}
