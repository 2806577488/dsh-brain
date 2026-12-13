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
