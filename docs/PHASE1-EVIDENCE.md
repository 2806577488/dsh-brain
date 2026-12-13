# Phase 1 验收证据（v2.5.0）

**对应评审意见：** 合并前四项修正 + 证据补齐。
**基线提交：** `70e7827`（初始实现）；本文件与代码修订在同一提交中。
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

### 全量（17 个入口）

```text
tests 17 / pass 17 / fail 0
```

明细见 [evidence/full-suite.txt](evidence/full-suite.txt)（每个入口的 ✔ 与汇总）。

### Phase 1（20 项）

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
全部通过：20 项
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
& $node --test @files
```

---

## 7. 仍未承诺的范围（避免误解）

- **7 张新表**（`memory_assertions` / `memory_observations` / `memory_access_grants` /
  `episode_participants` / `character_relationships` / `entity_aliases`）属于 Phase 2/3，
  Phase 1 **故意不建**；
- **病例与患者分离、Case Manager、冲突检测**属于 Phase 4，Phase 1 只保证病例数据不跨角色；
- **回滚到 v2.4.0 不保证角色隔离**（旧版本身存在跨角色检索）；运维文档已注明必要时禁用记忆检索。
