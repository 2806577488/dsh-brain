# dsh-brain 安全边界说明（五插件内部认证 / Host 边界 / 角色绑定）

> 适用版本：v3.11.3+。本文件如实说明哪些边界已经实现、哪些不在实现范围，避免把应用层认证
> 误称为完整的 Host 级隔离。

## 1. 信任域

- **Host**：DSH（DeepSeek Harness）宿主进程，加载本仓库的插件并共享 Cordis `ctx`。
- **五个内部插件**（用户确认的验收范围）：
  `dsh-memory`、`dsh-mood`、`dsh-persona`、`dsh-context`、`dsh-brain-ui`。
  它们之间通过 `src/bundle-auth.js` 做应用层身份认证与权限门面。
- **其他第三方插件**：用户明确不关心、**不在本机制保证范围内**。
  原始 `ctx.get('brain*')` 兼容面仍保留给外部插件与测试，任何同进程插件仍可直接读取这些对象。

**明确不宣称**：本实现不是密码学/进程级隔离，不能防御蓄意读取 JS 堆、直接访问数据库文件、
或绕过认证代理直接 `ctx.get` 的代码。真正的 Host 级隔离需要 DSH 提供进程/沙箱或不可伪造能力；
当前 Host 不提供，因此本仓库不声称实现了完整 Host 级隔离。

## 2. 五插件内部认证（v3.9.17+）

- 每个插件 `apply` 时用 `claimBundleIdentity(ctx, pluginId)` 认领本 `ctx` 唯一身份令牌；
  同一身份重复认领返回 null；未登记的 pluginId 返回 null。
- 服务拥有者用 `registerBundleService` 注册其 `brain*` 服务；由 `createBundleContext` 包装的
  上下文只按权限表返回门面（未授权方法为 `undefined`）。
- 权限（见 `src/bundle-auth.js` `BUNDLE_PERMISSIONS`）：
  - `dsh-context`：memory/context 全量；mood 仅 `current/history/health`；persona 仅 `traits/render/health/baseline`；
  - `dsh-mood` / `dsh-persona`：memory 仅 `characterForSession`；
  - `dsh-brain-ui`：memory 仅 `dbFile/counts/facts/episodes/recentTurns/snapshot/reset`；
    mood 仅 `current/reset`；persona 仅 `traits/baseline/reset`；context 仅 `config/snapshot/consolidateNow`；
  - `dsh-memory`：提供服务，不消费其它 brain 服务。
- 认证实现是 **应用层能力门面**：本仓库的五个插件正常调用路径会经过它；第三方插件直接 `ctx.get`
  原始服务不在范围内（用户已确认不关心）。

## 3. 外部服务 / 原始 service 边界

- `ctx.provide('brainMemory' | ...)` 的原始服务对象仍存在（兼容旧 Host 集成与测试）；包含
  `handle()/entities()/characters()/boundaryFor()/createAccessContext` 等低层入口。
- 这些入口**不是**可供不受信任第三方安全使用的 API。同进程外部插件可直接调用它们；
  当前 Host 没有授予插件不可伪造调用者身份的能力，本仓库无法阻止。
- 本仓库自己的跨插件调用（context/consolidator/archiver/ui）已切换到认证上下文代理/权限门面；
  `consolidators` 与 `archiver` 随 `createContextService` 绑定固定角色作用域。
- 所有高层记忆读取/修改 API 仍执行角色角色过滤（`boundary` / `sessionId` / `internalOwnerScope`）；
  角色不匹配时返回空/拒绝，`removeFact`、`markArchived`、`setCharacter` 等敏感入口都有角色检查。
- 任何新增外部插件若调用 `brainMemory`，按“外部不受信任”处理：只应通过宿主公开的授权外观访问；
  当前仓库不为其提供第三方凭据或 ACL。

## 4. setCharacter 绑定所有权（v3.11.2+）

- `setCharacterChecked(sessionId, characterId, {ownerId})` 返回 `{ok, reason, …}`，原因包括：
  `invalid-session`、`character-required`、`unknown-character`、`owner-mismatch`。
- `session_character.owner_id` 若已登记非空 owner：只有同一 `ownerId` 才能改绑/解绑；
  仅凭 sessionId 或别的 ownerId 会得到 `owner-mismatch`，原绑定保持不变。
- 多角色部署下，空 characterId 不再回落 self（`character-required`）；单角色 self-fallback 仍允许，
  会写 `session-character-self-fallback` 日志（每个 session 仅记一次）。
- `characterOf(sessionId)` 多角色未绑定返回 `null`，不按最近活动角色推断。
- **限制（必须知道）**：本仓库没有 Host 级认证主体。`owner_id` 为空的历史/新绑定在创建时若未给
  `ownerId` 仍允许（向后兼容，owner 保持 null）；只有登记了 owner 的绑定才会强制匹配。
  `/brain character set` 会从 `invocation.ownerId`/`invocation.userId`/`invocation.agent.ownerId`
  中取能力，如果 Host 不提供这些字段则 ownerId 为空，只能操作无 owner 的旧绑定。
  若需要“只有真实用户主体可改绑”，必须由 DSH Host 提供可信调用主体并传入 `ownerId`，或只使用
  已登记 owner 的会话；这属于 Host 集成前置条件，不在本仓库可独立完成的范围。
- 已验证：正确 owner 可改绑；错误/缺失 owner 被拒；切换不改历史轮次 `character_id`。

## 5. 自适应状态作用域（v3.11.3+）

- access shadow 统计/`access auto` 切换态按角色作用域：`self` 沿用旧 `access.shadow.stats` 兼容 key，
  其他角色使用 `access.shadow.stats:<characterId>`；`auto` 切换会话键包含 `(characterId, sessionId)`；
  `resetAccessAuto(characterId)` 只清该角色（无参数旧 API 清全部）。
- 其它会话临时状态（最近用户文本、注入冷却、lastRecall、Pending 注入归因）在 v2.5.0 起已用
  `observationKey(sessionId, characterId)` 按会话+角色分槽；工作记忆焦点 `wm_state` 主键包含
  `character_id`。
- v3.11.4 起召回学习统计也按角色作用域：词/特征权重使用带角色前缀的 key（self/空沿用旧 key 兼容）；
  `recall_misses` / `recall_item_stats` 记录 `character_id`，统计/读取按角色过滤。
- 仍需后续轮次审计：其他非召回学习类的全局辅助索引（Phase 5 索引设计时需要显式角色列）。

## 6. 复核入口

- 认证测试：`test/v3917-bundle-auth.test.mjs`、`test/v3112-set-character-ownership.test.mjs`、
  `test/v3113-access-role-scope.test.mjs`。
- 报告：`docs/reports/P0-CHARACTER-ISOLATION-REPORT.md`、`docs/reports/DERIVED-JOB-RECOVERY-REPORT.md`、
  `docs/REMAINING-WORK.md`。
