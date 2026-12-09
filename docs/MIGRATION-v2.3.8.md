# 迁移清单：v2.3.7 → v2.3.8（给 Flutter / 手机端实现）

v2.3.8 是两件事，**schema 13 不变、默认行为不变**：

1. **access 自动切换判据**（配置扩成四态，默认仍是 `shadow`；不自动切、不换序）；
2. **felt 阈值可配置 + 语义回归夹具**（`feltEnabled` 仍默认 false；默认输出逐字不变）。

设计真源：`docs/DESIGN-mind-loop-v0.7.md` §5（access）/§6（felt）、
`docs/DESIGN-access-shadow.md` §5（切换判据）。

---

## 1. DB：**无 schema 变化**

- `schema_version` 保持 **13**；不新增表、不新增列、不加索引。
- 新增的只有 `meta` 里的一行小状态：`access.shadow.stats`（JSON 字符串，v2.3.8 起由 brain 自己读写）。
  App 若也读写 `meta`，**不要动这个 key**（结构见 §2.3）；老版本 brain 读到它会忽略。
- 回退：把 brain 卸回 v2.3.7 不需要迁移；`access.shadow.stats` 变成孤儿行（无害）。

## 2. access：`accessScoring: legacy | shadow | auto | active`

| 值 | 行为（v2.3.8） |
|---|---|
| `legacy` | 完全走旧三套打分器；不算 access、不写日志、不落统计 |
| `shadow`（**默认**） | 排序/注入/配额不变；对已选中条目算 access 分项并写 `access-shadow` 日志；**累计 shadow 统计** |
| `auto`（新增） | 先等价 `shadow`；统计满足判据后**按会话**切 `active`（写 `access-auto-switched`）；可回退 |
| `active` | 用 access 分数替换旧排序（配额上限仍按各类型 config）；继续写 compare 日志，不再累计判据样本 |

### 2.1 判据（写进 `/brain access` 与 `DESIGN-access-shadow.md` §5）

每类型（episode/fact/turn；**配额为 0 的类型豁免**）：

- `样本 ≥ 200` **或** `有效轮数 ≥ 20`（有候选的轮才算，空轮不计数）；
- `overlapRate ≥ 0.85`（旧排序 vs access 排序的交集 ÷ 较长一侧长度）；
- `top1Same ≥ 0.90`（首位一致率）；
- 全局 `errors === 0`（出现过 `access-shadow-error` 就不自动切）。

三类都满足才由 `auto` 切 `active`；首轮**只对当前会话生效**，同一进程内后续会话各自第一次组装时切换
（日志每个会话一条 `access-auto-switched`）。

### 2.2 回退

- `/brain access reset`：清空 `access.shadow.stats` 与内存里的切换态 → 回到观察期（下一轮重新累计）。
- 或把配置改回 `shadow` / `legacy`（`active` 下也随时可退；零数据成本）。

### 2.3 统计存储（`meta` key = `access.shadow.stats`）

```json
{
  "version": 2,
  "since": "2026-12-10T00:00:00.000Z",
  "updatedAt": "...",
  "errors": 0,
  "kinds": {
    "episode": { "rounds": 20, "samples": 200, "overlapSum": 17.0, "top1Sum": 18, "wouldDropSum": 3, "wouldDropSamples": 200 },
    "fact":    { "...": "同上" },
    "turn":    { "...": "同上" }
  }
}
```

- 只存**和**（均值现算 = sum/rounds，保留 3 位；避免四舍五入漂移）；
- **有上限**：每类型 `rounds/samples ≤ 1000`、`errors ≤ 1000`，到顶后冻结（只更新 `updatedAt`）；
- 归一化幂等（`normalizeShadowStats`）：未知字段丢弃、负数归零、越界夹紧。
- 预览（`/brain` 的 `preview`）**不累计**统计，只有真实注入（`advanceState: true`）才计。

### 2.4 App 侧要做的

- 命令面板加 `/brain access`（展示）与 `/brain access reset`（回退），输出是纯文本，无需解析结构；
- 若 App 自己维护"记忆排序设置"，把 `accessScoring` 的四态透传给 brain（不要只映射三态，`auto` 会被回落成 `shadow`）；
- 日志消费者：新增事件 `access-auto-switched`（字段见下），`access-shadow` 继续兼容（多了一个
  `configuredMode` 字段，老消费者可忽略）。

```json
// access-auto-switched
{ "instanceId": "...", "sessionId": "sess-...", "mode": "active",
  "kinds": { "episode": { "rounds": 20, "samples": 200, "overlapRate": 0.9, "top1Same": 1 },
             "fact": { "...": "..." }, "turn": { "...": "..." } },
  "switchedAt": "2026-12-10T00:00:00.000Z" }
```

## 3. felt：阈值可配置（默认不变）

```yaml
feltEnabled: false          # 默认仍是 false（opt-in），零注入零写表
feltThresholds:             # v2.3.8 新增；不写 = 下面这组默认值（= v2.3.7 行为）
  uncertain: 0.5
  curiosityEnergy: 0.5
  tiredEnergy: 0.3
  tiredTurns: 10
  calmValence: 0.15
```

- 归一化：逐项夹到合法区间（`uncertain/curiosityEnergy/tiredEnergy ∈ [0,1]`、`tiredTurns ∈ [1,1000]`、
  `calmValence ∈ [0,0.5]`）；非数字回落默认；多写的未知键忽略。
- 纯函数 `projectFelt(input)` / `feltForTurn(input)` 追加**可选** `thresholds`；不传时输出与 v2.3.7 逐字相同。
- episode 的 felt 快照多一个 `felt_v`（阈值版本串，如 `v1:u.50-c.50-t.30-r10-v.15`）：
  App 回放 felt 时先看 `felt_v` 是否等于当前阈值版本，不等就说明"当时的判定标准不同"。
- App 展示 felt 时**不要**自己重算标签（brain 已把投影结果存 `experience` / `episode.felt`），
  最多按 `felt_v` 做提示。

## 4. 测试

- 新增 `test/access-auto.test.mjs`（17 条）与 `test/felt-regression.test.mjs`（20 条）；
  全量 18 套（16 既有 + 2 新增）在 v2.3.8 上全绿。
- 命令回归：`/brain access` 输出含"可及性打分（access）/模式/每类型…"，`reset` 返回成功文案。
