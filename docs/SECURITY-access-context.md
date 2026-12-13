# 统一访问上下文（U1/U2 架构修复）

**版本：** v3.3.6
**来源：** `_review/phase3-final-verification.md` 的 U1/U2。

---

## 目标

所有记忆读取不再信任调用方直接传入的 `characterId` 或手工 boundary；
身份只能来自：

1. `boundaryFor(sessionId)` 生成、登记在模块内 `WeakSet` 的可信 AccessContext；
2. 会话绑定（`sessionId` → `session_character`）；
3. 单角色部署的 `self` 回退。

---

## 实现

### `scopeFromOptions()`（memory.js）

```text
可信 boundary（isTrustedBoundary） → characterId
sessionId → characterForSession()
  若同时传 characterId，只作一致性校验；不一致 → 拒绝
无 boundary / session：
  单角色部署 → self
  多角色部署 → null（fail-closed）
```

- 删除 `characterIdOf()`（不再有裸 characterId 身份来源）；
- 公共读取 API（`facts` / `factsForPrompt` / `recentTurns` /
  `recallOriginals` / `recallEpisodes` / `recentExperience` / `episodes` /
  命令视图）统一走该解析器；
- 后台聚合读取使用模块私有 `INTERNAL_ALL` / `INTERNAL_CHARACTER` Symbol，
  不导出、不可序列化，外部调用方无法伪造。

### 单角色兼容

单角色部署（`identityPolicy==='self-fallback'`）下，无 session 的旧调用仍回退
`self`，保证 v2 行为连续；多角色部署下同样调用返回空。

### 测试迁移

依赖显式 `characterId` 的测试改为绑定会话（`setCharacter` + `sessionId`），
或使用隔离的单角色实例；不引入测试专用后门。

---

## 仍未解决（U2，威胁模型）

- `boundaryFor(sessionId)` 仍是公开工厂：同进程插件只要拿到某会话的
  `sessionId`，就能生成该角色的可信上下文。**sessionId 是信任根**；
  这需要宿主保证不把他人 sessionId 交给不可信插件。
- 若要进一步隔离，需要进程/能力边界（如独立服务 + 短期 capability token），
  不在本次范围。
- `memory.entities()` 等 store 仍是受信任内部 API；第三方插件不应直接使用。

---

## 测试

`test/review-followup.test.mjs` 新增 U1 用例：

- `facts` / `recentTurns` / `recallOriginals` / `recallEpisodes` /
  `recentExperience` / `factsForPrompt` 对裸 `characterId` 与伪造 boundary
  全部返回空；
- 正常 `sessionId` 仍可读同角色数据；
- 全量 29 个入口通过。

---

## v3.3.7：Proxy 绕过与视图修复

- 内部作用域从 Symbol 属性改为模块内 `WeakMap` 登记（`internalScope` /
  `internalScopeAll`）；Proxy 无法伪造，外部对象不可能是内部作用域。
- `/brain memory` 的情节视图改用 `{sessionId}`；`memoryScopeOptions` 改用
  `sessionId + boundary`，不再传裸 characterId。
- 裸 `characterId` 在单角色部署也不再回退 self，一律拒绝。
- 新增 Proxy 回归：`facts` / `recentTurns` / `recallOriginals` 对 Proxy
  返回空；`review-followup` 19 项。

## v3.3.8：写路径与摘要读取收口

- `upsertFact` / `rememberEpisode` / `appendSummary` / `setSummary` 统一用
  `scopeFromOptions` 解析身份；裸 `characterId` 不再可写；多角色无绑定拒绝。
- `summaries` 改为接受 boundary/sessionId；内部读取用
  `summariesForCharacter`，不再暴露任意角色 id。
- `memoryScopeOptions` / 情节视图 / 命令视图改用 session/boundary。
- 测试：`review-followup` 21 项（新增 D2/D4）；全量 29 个入口通过。

## 仍未关闭（明确记录）

- **D3 内部暴露**：`memory.entities()` / `memory.handle()` 仍是受信任内部 API，
  第三方插件不应使用；`entities.js` 的 `characterIdOf` 只存在于 store 内部。
- **D7**：`queryTextFor`/`recentTextsFor` 仍传 session+character（当前一致，
  但多余信任参数）。
- **D8**：部分内部摘要写路径（`setSummaryForCharacter`）仍以 characterId
  为参数，仅限 memory 内部调用，不在 service 暴露。
- **U2**：`boundaryFor` / `characterForSession` 是信任根，同进程插件威胁模型
  仍需宿主约束（见上文）。

---

## v3.3.9：Phase 2/3 审查可修项收口

| 项 | 修复 |
|---|---|
| C1 `upsert` 用别名静默合并 | `upsert` 改用 `findByCanonicalName`，只按规范名合并；别名歧义不再被静默选中 |
| L3 无 id/seq 不幂等 | `resolveTurnAndRecord` 用内容指纹生成 `source_turn_id` |
| L4 `upgradeCaseToEntity` 无事务 | 多表迁移包 `BEGIN IMMEDIATE`，嵌套时加入外层事务 |
| L6 事件排序 | `episode_events` 改 `at, rowid` 排序 |
| C13 recipient metadata | `accessGrantList` 对非 owner 的 grant 清空 metadata |
| C17 reset 人格不一致 | reset 同时清 `persona_traits` / `persona_baseline` / meta |
| D7 多余信任参数 | `queryTextFor`/`recentTextsFor` 调 `recentTurns` 只传 sessionId |

测试：`review-followup` 24 项；全量 29 个入口通过。

## 仍作为设计边界保留（非未修 bug）

- `memory.entities()` / `memory.handle()`：受信任内部 API，第三方插件不应使用。
- `boundaryFor(sessionId)` / `characterForSession`：sessionId 即能力，宿主负责签发。
- 业务唯一约束（C14）：需先做存量去重迁移，未在本轮加。
- `ensureColumn` 极端失败（C15）：初始化会 fail-closed 为 degraded，属于既定降级路径。
