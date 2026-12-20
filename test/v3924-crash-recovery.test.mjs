/**
 * v3.9.24 任务书回归：真实子进程崩溃注入（P1-03）。
 *
 * 场景：一个独立 Node 子进程在 `handle.transaction(...)` 内写入新轮次/元数据后
 * 直接 `process.exit(9)`（不给 COMMIT 机会，模拟 consolidation 事务中途进程崩溃）。
 * 父进程重新打开同一个库，验证未提交写入全部回滚、原有轮次仍在。
 *
 *   node test/v3924-crash-recovery.test.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

import { acquireDatabase, closeAllDatabases } from '../src/db.js'

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const dbModuleUrl = pathToFileURL(path.join(rootDir, 'src', 'db.js')).href

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-brain-crash-'))
const dbFile = path.join(dir, 'brain.db')
const silent = () => {}

try {
  // 1) 先落一条已提交的原文轮次（模拟崩溃前已经安全入库的数据）。
  {
    const handle = acquireDatabase({ dbFile, dataDir: dir, log: silent })
    handle
      .prepare(
        `INSERT INTO memory_turns(id, session_id, seq, at, user_text, assistant_text, character_id)
         VALUES(?, 's-crash', 1, ?, ?, ?, 'self')`,
      )
      .run('turn-persisted-before-crash', new Date().toISOString(), '崩溃前已经落库的原话', '崩溃前已经落库的回复')
    closeAllDatabases()
  }

  // 2) 子进程：在事务里写 facts/episode/summary 使用同一 handle.transaction，随后强制退出。
  const childFile = path.join(dir, 'crash-writer.mjs')
  fs.writeFileSync(
    childFile,
    [
      `import { acquireDatabase } from ${JSON.stringify(dbModuleUrl)}`,
      "const [dbFile, dir] = process.argv.slice(2)",
      'const h = acquireDatabase({ dbFile, dataDir: dir, log: () => {} })',
      'h.transaction(() => {',
      "  h.prepare('INSERT INTO memory_turns(id, session_id, seq, at, user_text, assistant_text, character_id) VALUES(?, ?, ?, ?, ?, ?, ?)').run('turn-crash-uncommitted', 's-crash', 2, new Date().toISOString(), '事务中尚未提交的原话', '事务中尚未提交的回复', 'self')",
      "  h.prepare(\"INSERT INTO meta(key, value) VALUES('crash.marker', 'uncommitted')\").run()",
      '  process.exit(9)',
      '})',
      'process.exit(0)',
    ].join('\n'),
    'utf8',
  )
  const child = spawnSync(process.execPath, [childFile, dbFile, dir], { encoding: 'utf8' })
  assert.equal(child.status, 9, `子进程应被强制退出，stderr=${child.stderr}`)

  // 3) 重新打开：未提交的写入全部不存在，已提交轮次完好。
  const after = acquireDatabase({ dbFile, dataDir: dir, log: silent })
  const uncommitted = after
    .prepare("SELECT COUNT(*) AS c FROM memory_turns WHERE id = 'turn-crash-uncommitted'")
    .get().c
  assert.equal(uncommitted, 0, '崩溃后未提交的轮次竟然存在（事务没有回滚）')
  const marker = after.prepare("SELECT value FROM meta WHERE key = 'crash.marker'").get()
  assert.equal(marker, undefined, '崩溃后未提交的 meta 标记竟然存在')
  const persisted = after
    .prepare("SELECT id, user_text FROM memory_turns WHERE id = 'turn-persisted-before-crash'")
    .get()
  assert.equal(persisted?.id, 'turn-persisted-before-crash')
  assert.equal(persisted?.user_text, '崩溃前已经落库的原话')
  closeAllDatabases()
  check('真实进程崩溃：事务中途 exit(9) 后未提交写入全部回滚、已提交原文保留', () => {})

  // 4) 再次正常打开还能继续写入（没有留下锁/坏状态）。
  const reopen = acquireDatabase({ dbFile, dataDir: dir, log: silent })
  reopen.transaction(() => {
    reopen
      .prepare(
        `INSERT INTO memory_turns(id, session_id, seq, at, user_text, assistant_text, character_id)
         VALUES('turn-after-recovery', 's-crash', 3, ?, '恢复后的新原话', '恢复后的新回复', 'self')`,
      )
      .run(new Date().toISOString())
  })
  assert.equal(reopen.prepare("SELECT COUNT(*) AS c FROM memory_turns WHERE id = 'turn-after-recovery'").get().c, 1)
  closeAllDatabases()
  check('崩溃恢复后可继续提交新事务', () => {})
} finally {
  try {
    closeAllDatabases()
  } catch {
    /* ignore */
  }
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
