# P0 人格自动演化角色隔离报告

- **代码提交：** `a4c5db1`
- **Tag：** `v3.10.0`
- **package：** `3.10.0`
- **Schema：** `SCHEMA_VERSION = 14`（幂等 additive migration）
- **测试证据：** `docs/evidence/full-suite-v3100.txt` — `TOTAL=44 FAIL=0`
- **新增回归：** `test/v3100-character-isolation.test.mjs`（6 项）

## 1. 修改前的调用链与问题

```
Consolidator.runOwner()
  └─ maybeUpdateCharacter(memory, turns, sessionId)       // 没传 characterId
       ├─ memory.counts().turns                            // 全库轮数
       ├─ memory.characterNeedsRevision(totalTurns, every) // 默认 self 的版本
       ├─ memory.characterRow()                            // 默认 self 的定义
       └─ runCharacterStep({ memory, sessionId, ... })
            ├─ store.get()/ensure()/save()                 // 全部固定 DEFAULT_CHARACTER_ID='self'
            └─ memory.characterRow(scope) 不存在
```

- `createCharacterStore()` 的 `get/save/versions` 全部写死 `self`，即使 `characters` 表和
  `character_versions` 的主键本就按角色 id 设计。
- `maybeUpdateCharacter` 使用全库 `counts()`，并用默认 self 的人格版本判断是否修订。
- 异步 `runCharacterStep` 只持有 `memory` + `sessionId`，批次 owner 未贯穿；模型期间绑定被切走时
  无法保证写回原角色。
- `context.js` 的角色注入段与 `/brain who` 同样取默认 `characterRow()`，多角色下会注入错误角色人格。

## 2. 修改后的调用链

```
Consolidator.runOwner()  [owner 由批次行内 character_id 固定]
  └─ maybeUpdateCharacter(memory, turns, sessionId, characterId)
       ├─ characterBusy: Set<characterId>                  // 按角色占用，不阻塞其他角色
       ├─ memory.characterTurnCount(characterId)           // 只统计该角色原始轮数
       ├─ memory.characterNeedsRevision(characterId, totalTurns, everyTurns)
       ├─ memory.characterRow(characterId)                 // 只读该角色定义
       └─ runCharacterStep({ ..., characterId })
            ├─ scope 必填；为空 → {ok:false, reason:'character-required'}
            ├─ store.ensure({ name, characterId: scope })
            ├─ store.save(..., scope)                      // 只写该角色当前行 + 该角色版本历史
            └─ 版本记录 evidenceTurnIds / evidenceEpisodeIds / previousVersion /
               sourceAlgorithm / sourceModel / reason
```

`context.js`：

- `characterSectionText(scope)` 从 systemPrompt 回调的 session 经由
  `memory.characterForSession(sessionId)` 解析当前角色（single-role 且明确走 self-fallback 时才回落
  self；多角色未绑定返回空串）。
- `/brain who` 接收 sessionId，使用同一角色解析；`characterRow(characterId)`、
  `characterVersions(characterId, …)`、轮数统计、显式 `renameCharacter(…, characterId)` 与
  `runCharacterStep({ characterId })` 全部固定角色。
- `/brain character` 未绑定角色时显示明确错误，不再显示 `self`。

## 3. Character Store 变化（src/character.js）

- `ensure({ characterId? })` / `get(characterId)` / `save(input, characterId)`（同时支持
  `save(characterId, input)` 重载）/ `setMeta(input, characterId)` / `versions(limit, characterId)`
  （同时支持 `versions(characterId, limit)`）/ `needsRevision(input, characterId)`。
- 所有 SQL 的 `WHERE id = ?`、`INSERT` 的 `character_id`、版本历史写入都使用传入的 id，不再使用
  `DEFAULT_CHARACTER_ID`。Store 缺省参数保留给**单角色兼容直调**；多角色服务面由 `memory.js`
  的 `characterScopeOrNull` 拒绝缺省。
- 版本历史新增字段：`previous_version`、`evidence_episode_ids`（旧库幂等补列）；
  与此前 `evidence_turn_ids` / `source_algorithm` / `source_model` 一起，每次人格更新可追溯
  更新前版本、更新后版本、来源轮次/episode、算法/模型名、原因与角色 id。
- `runCharacterStep({ characterId })` 必填；没有显式角色时绝不调用模型或写库。

## 4. 角色归属验证（新增 v3100 回归 6 项）

1. **A/B 独立人格**：A 产生 `A_ONLY` 对话、B 产生 `B_ONLY` 对话，分别 consolidate；
   A 的定义只含 `A_PRIVATE`，B 只含 `B_PRIVATE`。
2. **A/B 版本独立**：A 的版本 `evidenceTurnIds` 只含 `turn-s-a-*`，B 只含 `turn-s-b-*`；
   互不为对方轮次。
3. **异步人格更新**：A 的模型调用被 deferred 挂起期间把 session 切到 B；释放后 A 的版本写入
   `c-AsyncA`，`c-AsyncB` 无版本、版本 0。
4. **历史版本与来源**：A/B 各 2 版，`previousVersion` 分别为 1，来源轮次不跨角色，
   `sourceAlgorithm`/`sourceModel` 存在。
5. **多角色默认回退**：无显式 characterId 时 `characterRow()` → null、`characterVersions()` → []、
   `saveCharacter()` → `{ok:false,reason:'character-required'}`、`renameCharacter()` → null、
   `characterNeedsRevision()` → `{needed:false,reason:'character-required'}`、
   `runCharacterStep()` → `{ok:false,reason:'character-required'}`。
6. **Character Store 显式作用域**：`store.save('c-VA', …)` 与 `store.save('c-VB', …)` 只写对应
   `characters` 行和各自 `character_versions`，互不覆盖。

旧的全量 43 入口继续通过（并新增本文件共 44 入口）。

## 5. 验证方式

```powershell
node test/v3100-character-isolation.test.mjs   # 6 项通过
# 全量 44 入口：TOTAL=44 FAIL=0（docs/evidence/full-suite-v3100.txt）
```

验证点：A/B 定义不含对方 token；版本表按 character_id 查询不跨角色；异步切换释放后只生成 A 版本；
多角色缺省调用返回明确拒绝；Store 显式重载修改两个独立角色。

## 6. 剩余风险

- `createCharacterStore()` 直接调用且不传 characterId 时仍使用 `self`——这是单角色兼容 API；
  memory 服务面（`characterRow/...`）已在多角色下安全拒绝。后续如有必要可移除该兼容缺省。
- `characterView` / `whoView` 的角色解析依赖 `characterForSession`；多角色未绑定时返回明确拒绝，
  不会选择最近活动角色。
- `setCharacter` 的 owner 所有权校验属于 P1（阶段 B），本次未改；`characterOf(sessionId)` 旧的
  default-self 行为仍存在并将在阶段 B 一并审查。
- 本报告只覆盖阶段 A P0；P1 派生任务恢复、工作记忆/自适应状态隔离与 Phase 5 召回体系尚未完成，
  不能据此宣称整个任务书完成。

## 7. 后续版本附注（最终验收基线）

- 本报告正文绑定的是 P0 完成时的代码基线 `a4c5db1` / `v3.10.0`；后续 P1 已补齐正文 §6 列出的风险：
  `v3.11.2` 增加 `setCharacterChecked()` owner 校验，`characterOf()` 在**多角色未绑定**时返回 `null`
  不再回落 `self`（单角色 self-fallback 记录降级日志）；`/brain character set` 改用 checked API。
- 最终代码基线：Commit `ba4b9827dd823f3a6a75fa98df76679cc0b10de3` / Tag `v3.12.6` / package `3.12.6` /
  Schema `14`；最终全量证据 `docs/evidence/full-suite-v3126.txt` — `TOTAL=53 FAIL=0`。
  旧测试证据仅代表对应版本；最终验收以 `FINAL-ACCEPTANCE.md` 引用的 v3.12.6 证据为准。
- 报告正文修改前/修改后链路与测试断言仍按 v3.10.0 原始实现描述；后续 owner/fallback 变更见
  `v3112-set-character-ownership.test.mjs`（5 项）与 `docs/SECURITY-BOUNDARY.md`。
