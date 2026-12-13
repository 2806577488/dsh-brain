# Phase 1 验收证据（v2.5.0 + v2.5.1 P1 补丁）

**对应评审意见：** 合并前四项修正 + v2.5.1 的 P1-1～P1-4 与两项附加修正。
**基线提交：** `70e7827`（初始实现）、`d24b6d0`（四项修正）、本次 P1 补丁（`v2.5.1` tag）。
**环境：** Node 24.22.3（DSH 自带 runtime），Windows x64，SQLite（`node:sqlite`）。

---

## 1. 四项修正与代码位置

| # | 评审要求 | 实现 | 位置 |
|---|---|---|---|
| 1 | 取消运行时对 `DEFAULT 'self'` 的隐式归属 | 新库记忆/情绪/人格/摘要表 `character_id` **无默认值**；`insertFactRow` / `mergeIntoDb` 缺角色拒绝（`fact-missing-character`）；多角色缺绑定写入进隔离区；单角色仅由**代码适配层**显式回退并记日志 | `src/db.js:59-170`、`src/memory.js:1748`、`src/memory.js:1880`、`src/memory.js:947` |
| 2 | Boundary API 改为显式权限结果 | `boundaryResult()` 返回 `{allowed:true,characterId,...}` / `{allowed:false,reason}`；删除 `readableScope` / `boundaryFilter` 的 `null` 语义 | `src/boundary.js:140` |
| 3 | 补验收测试 | `/brain memory <关键词>` 跨角色、情节/摘要隔离、未绑定原文检索、缺绑定写入、同会话切角色、Pending 幂等；新增 6 项（14→20） | `test/phase1.test.mjs` |
| 4 | Pending 重放幂等 | 同一 `(sessionId, seq)` 确定性 turn id + `INSERT OR IGNORE` + `UNIQUE(session_id, seq)`；写入与关系事实/裁剪同事务 | `src/memory.js:1550`、`src/collect.js:339` |

附带补齐的隔离缺口：

- `memory_summaries` 增加 `character_id`（摘要含私人经历）；旧表由幂等补迁移处理：
  `src/db.js:118`、`src/db.js:849`；
- 命令面 `/brain memory`、`/brain recall` 按当前角色过滤；`brain.md` 在多角色部署下只镜像默认角色；
- 冷却与最近注入统计键改为 `sessionId + characterId`（同会话切角色不继承）：
  `src/context.js:1036`。

---

## 2. 测试结果

### 全量（17 个入口，串行逐个执行）

```text
PASS test\access-auto.test.mjs
PASS test\access-shadow.test.mjs
PASS test\access.test.mjs
PASS test\case.test.mjs
PASS test\character.test.mjs
PASS test\competence.test.mjs
PASS test\confidence.test.mjs
PASS test\entity.test.mjs
PASS test\felt-regression.test.mjs
PASS test\felt.test.mjs
PASS test\fixes.test.mjs
PASS test\isolation.test.mjs
PASS test\phase1.test.mjs
PASS test\role.test.mjs
PASS test\scope.test.mjs
PASS test\smoke.mjs
PASS test\e2e.mjs
TOTAL=17 FAIL=0
```

明细见 [evidence/full-suite.txt](evidence/full-suite.txt)。

> 说明：`node --test` 并行跑 17 个入口时，曾各出现一次 `case` / `felt` 的
> 偶发失败（同一文件单独重复运行 5 次均通过），判定为并行资源竞争而非断言问题。
> 上面的串行结果是权威记录；并行命令可用于快速反馈。

### Phase 1（26 项）

```text
ok 1  - boundary：建 context / space / 拒绝语义
ok 2  - boundary：auto 策略只在单角色时 self-fallback
ok 3  - 事实淘汰：A 写满只淘汰 A，B 的事实原样保留
ok 4  - 全局硬上限：只拒绝当前角色写入，不跨角色淘汰
ok 5  - 会话 A 的事实只注入 A；B 看不到
ok 6  - 多角色下未绑定会话 fail-closed（不注入角色记忆）
ok 7  - 原文检索带边界：拒绝时返回空
ok 8  - 并发会话：注入冷却状态按会话隔离
ok 9  - 情绪：c-A 更新不影响 c-B（c-B 仍是基线）
ok 10 - 人格：c-A 的倾向写入不落到 c-B
ok 11 - 迁移 13→14：单角色旧情绪/人格归 self（连续）
ok 12 - 迁移 13→14：多角色旧情绪/人格进隔离区，不被任何角色继承
ok 13 - init 失败：health=unavailable、不注入角色记忆、/brain health 可见
ok 14 - 采集：落库失败保留 pending、不推进助手水位；成功后清理
ok 15 - /brain memory <关键词>：A 能搜到、B 搜不到、未绑定拒绝
ok 16 - 情节检索与摘要按角色隔离
ok 17 - 未绑定会话：原文检索被拒绝，不返回全库
ok 18 - 多角色缺绑定写入：进隔离区，不被 DEFAULT self 接管
ok 19 - 同一会话切角色：不继承旧角色的上下文与冷却
ok 20 - 同 (session,seq) 重放幂等：稳定 id、只写一条
ok 21 - P1-1：A/B 写相同作用域同一事实，各自保留独立记录
ok 22 - P1-2：搜索/召回缺 sessionId（undefined/null/空串）一律拒绝
ok 23 - P1-3：反馈按会话+角色隔离，A 的确认不影响 B
ok 24 - P1/P2-4：同一会话切角色不继承临时用户文本
ok 25 - 关系成长权重按角色轮数统计，而不是全库轮次
ok 26 - /brain mood|persona 读取当前会话绑定角色
全部通过：26 项
```

完整输出见 [evidence/phase1.txt](evidence/phase1.txt)。

### 原有测试

- `isolation.test.mjs` 仍为 20 项全过（仅版本号断言 13 → 14）；
- `smoke.mjs` 149/149；`e2e.mjs`、`competence`、`confidence`、`felt`、`scope`、`case`、
  `entity`、`access*`、`role`、`fixes` 全部通过。

---

## 3. Schema 13 → 14 真实迁移（实测）

构造 v13 库（旧情绪/人格/摘要无 `character_id`），用当前代码打开，输出：

### 单角色部署

```text
schema_version=14
memory_summaries.character_id=true
mood_state.character_id=true
persona_traits.character_id=true
mood.self.user.valence=0.8        # 旧值保留
persona.self.user.directness=0.9   # 旧值保留
summary.self.user="旧摘要：白鲸项目"  # 旧摘要保留
quarantine=[]
health=ok policy=self-fallback
```

### 多角色部署（已绑定 `c-old`）

```text
schema_version=14
mood.self.user.valence=0.55       # 没有被旧值污染
persona.self.user.directness=0.5
summary.self.user=""
quarantine=[
  {"source_table":"memory_summaries","reason":"unowned-multi-role","c":1},
  {"source_table":"mood_history","reason":"unowned-multi-role","c":1},
  {"source_table":"mood_state","reason":"unowned-multi-role","c":1},
  {"source_table":"persona_baseline","reason":"unowned-multi-role","c":1},
  {"source_table":"persona_traits","reason":"unowned-multi-role","c":1}
]
health=ok policy=deny
```

完整日志见 [evidence/migration.txt](evidence/migration.txt)。

### `memory_facts` 唯一键迁移（P1-1）

构造一个 **schema 14 但仍是旧唯一键** 的库（`UNIQUE(side, scope_kind, scope_id, norm)`，
只有 A 的一行），用当前代码打开：

```text
before_rows=1
old_unique=true
new_unique_has_character=true
b_added=1
rows_by_character=[{"character_id":"c-A","c":1},{"character_id":"c-B","c":1}]
total=2
```

说明迁移后 B 能在同一作用域写入同一文本，A/B 各自保留一条；详见
[evidence/facts-unique.txt](evidence/facts-unique.txt)。

---

## 4. A/B 跨角色实测

来自 `test/phase1.test.mjs` 的 ok 15–19（同一次运行）：

| 场景 | 结果 |
|---|---|
| A 的原文「白鲸项目的里程碑」通过 `/brain memory 白鲸` 检索 | A 命中；B 未命中；未绑定会话返回拒绝提示 |
| A 的情节「白鲸项目里程碑复盘」与摘要「A 的私有摘要」 | A 的上下文包含；B 的上下文不包含；`summaries('c-B')` 为空 |
| 未绑定会话检索原文 | 返回空（fail-closed） |
| 多角色下未绑定会话写入 | `inserted=0`、`quarantined=true`，`memory_turns` 数量不变，隔离区 +1 |
| 同一会话从 c-A 切到 c-B | 上下文 `character=c-B`；旧角色内容不再出现；新角色内容可注入 |

---

## 5. 关键日志样例

```text
# init 失败：仍加载，但 health=unavailable，不订阅采集
[memory] {"layer":"memory","event":"layer-degraded","reason":"init-failed",
          "status":{"status":"unavailable","expectedSchema":14,"identityPolicy":"deny",
                    "reasons":["db-unavailable","init-failed"]}}

# 多角色缺绑定写入：隔离而不是落 self
[memory] {"event":"memory-write-denied","table":"memory_turns","sessionId":"sess-U",
          "mode":"denied","reason":"no-binding-denied"}

# 运行时缺角色写入事实：拒绝
[memory] {"event":"fact-missing-character","side":"user"}

# 单角色 legacy API 回退：显式、可审计
[memory] {"event":"fact-legacy-self-fallback","characterId":"self"}

# 落库失败：保留 pending，不推水位
[memory] {"event":"collect-turn-failed","sessionId":"sess-c","seq":11,"message":"db down"}
```

---

## 6. 复现命令

```powershell
$node = 'C:\Users\Administrator\AppData\Local\Programs\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe'
Set-Location <repo>

# Phase 1 验收测试
& $node test/phase1.test.mjs

# 单角色隔离 / 基础回归
& $node test/isolation.test.mjs
& $node test/smoke.mjs

# 全量 17 个入口
$files = @(Get-ChildItem test -Filter '*.test.mjs' | ForEach-Object { 'test\' + $_.Name }) + @('test\smoke.mjs', 'test\e2e.mjs')
foreach ($file in $files) { & $node $file; if ($LASTEXITCODE -ne 0) { throw "failed: $file" } }
```

---

## 7. v2.5.1：P1 修复验收（本轮）

| # | 问题 | 修复 | 验证 |
|---|---|---|---|
| P1-1 | `memory_facts` 唯一键不含 `character_id`，B 的同事实被静默忽略 | `UNIQUE(character_id, side, scope_kind, scope_id, norm)`；`ensureFactCharacterUniqueness()` 真实重建旧库（空角色行进隔离区） | ok 21；`evidence/facts-unique.txt` |
| P1-2 | `memorySearchView` / `recallView` 缺 `sessionId` 时绕过边界 | 无条件 `boundaryFor(sessionId ?? '')`；`boundaryResult().allowed === false` 立即返回，不执行查询 | ok 22（undefined/null/空串 + 查询调用计数为 0） |
| P1-3 | `lastInjectedFacts` 全局单例，A 的确认可能改到 B 的事实 | 按 `sessionId + characterId` 存；`confirmFact` 带 `character_id` 再校验；单角色 legacy 无参调用落专用键，多角色拒绝 | ok 23 |
| P1/P2-4 | `recentUserBySession` 只按会话，切角色继承临时文本 | 键改为 `sessionId + characterId`；`queryTextFor`/`recentTextsFor` 同步 | ok 24 |
| 附加 | 关系成长用全库轮次 | `totalTurns` 按 `character_id` 统计 | ok 25（R1 2 轮 <0.35，R2 10 轮 > R1） |
| 附加 | `/brain mood`/`persona` 读默认 self | 命令按当前会话角色读取；无绑定拒绝 | ok 26 |

测试从 20 项增至 **26 项**；原有 16 个入口与 `isolation` 20 项全部保留。

---

## 8. 仍未承诺的范围（避免误解）

- **7 张新表**（`memory_assertions` / `memory_observations` / `memory_access_grants` /
  `episode_participants` / `character_relationships` / `entity_aliases`）属于 Phase 2/3，
  Phase 1 **故意不建**；
- **病例与患者分离、Case Manager、冲突检测**属于 Phase 4，Phase 1 只保证病例数据不跨角色；
- **回滚到 v2.4.0 不保证角色隔离**（旧版本身存在跨角色检索）；运维文档已注明必要时禁用记忆检索。
