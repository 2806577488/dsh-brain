# @shenyue/dsh-brain-ui

@shenyue/dsh-brain 的 Web 界面：**设置 → 大脑**。

- 只读快照：轮次 / 事实 / 情节 / 已归档计数、关于你 / 关于我两列事实（带来源与置信标签）、
  情绪五条量表、人格量表、最近情节、最近对话、运行状态脚注。
- 三个动作：刷新、立即整理（触发后台消化，不写会话）、重置记忆（二次确认，先备份）。
- 数据来自 Host 半注册的两个**认证浏览器专用**路由：
  `GET /api/dsh-brain/state`、`POST /api/dsh-brain/action`
  （`ctx.connection.fetch`，与页面自己的 RPC 同一条 `/api` 链路；插件不开端口、不做鉴权）。
- 只读：页面不写库、不改原文。唯一破坏性动作是「重置记忆」，且必须显式确认。

## 设置项（可改）

页面顶部的「设置」直接改这五行插件的配置，保存走 `ctx.configEditor.edit()`，写进
`%DSH_HOME%\profiles\<profile>\cordis.patch.yml` 的对应行（和「插件」页改配置同一条 Loader 路径），
改完由 Loader 重新配一遍插件。

- 上下文（工作记忆）：`enabled`、`maxChars`、`workingMemoryMaxChars`、`recallLimit`、`factLimit`、
  `accessScoring`、`feltEnabled`、`entityEnabled`、`entityExtractMode`、`roleEnabled`、`characterEnabled`
- 归档与整理：`archiveEnabled`、`archiveDryRun`、`archiveAtPercent`、`keepRecentTurns`、
  `consolidateEnabled`、`consolidateEveryTurns`、`idleConsolidateMs`
- 记忆：`enabled`、`maxTurns`、`summaryEnabled`、`factExtractInterval`、`factExtractMode`、
  `factScopeFilter`、`recallLearningEnabled`、`maxFactsPerSide`
- 情绪 / 人格：`enabled`、`dynamicsEnabled`
- 本页：`factsLimit`、`episodesLimit`、`turnsLimit`、`maxTextChars`、`allowReset`

## 为什么单独成包

DSH 的 `client-modules` 规定**一个包只对应一个 Loader 源**：同一个 package name 若被多个 active
Loader 行解析出来，会报 `resolves from multiple active Loader sources` 并丢掉整个客户端模块。
大脑的 4 个 Host 层是 4 个独立行（4 个源），所以客户端那半必须由这个「只有一行」的包提供。

另外，客户端脚本里的 `window.__ModuleLoader__.load({ id })` 必须写本包名
`@shenyue/dsh-brain-ui`，写错会在「设置 → 内置插件」里报
`loaded without registering "@shenyue/dsh-brain-ui"`。

## 配置（`cordis.patch.yml` 里 `dsh-brain-ui` 行）

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` = 不注册路由，页面读不到数据 |
| `dataDir` | `''` | 空 = `%USERPROFILE%\.dsh\dsh-brain` |
| `factsLimit` | `60` | 每侧最多列多少条事实 |
| `episodesLimit` | `10` | 最近情节条数 |
| `turnsLimit` | `8` | 最近对话条数 |
| `maxTextChars` | `160` | 每条文本在浏览器里最多显示多少字符 |
| `allowReset` | `true` | `false` = 页面上不出现「重置记忆」 |

## 生效

刷新页面即可；「大脑」入口仍未出现时重启一次 DSH（客户端模块图在启动时组装）。

依赖 `@shenyue/dsh-brain` 的四个服务（`brainMemory` / `brainMood` / `brainPersona` / `brainContext`），
任一层缺席都能降级显示。
