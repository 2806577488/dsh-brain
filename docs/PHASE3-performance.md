# Phase 3 性能证据：公开知识存储（public knowledge）

**被测模块：** [src/public-knowledge.js](../src/public-knowledge.js)（`createPublicKnowledgeStore`）
**测试：** [test/phase3-public.test.mjs](../test/phase3-public.test.mjs)（10 项功能断言 + 末尾基准）
**版本：** 3.4.1（`package.json`），不改 schema 版本，表由模块自建
**一句话结论：** 读路径是微秒级（1000 条规模下 `get` ≈ 5–11 µs、`list` ≈ 0.17–0.25 ms、关键词检索 ≈ 0.32–0.36 ms）；
写路径是主要成本，**逐条自动提交时 ≈ 0.54–0.65 ms/条**，批量导入应在外层合并事务。

---

## 1. 测量方法

原则：只测本模块自己的 API 与 SQLite 语句开销，**不测**网络、LLM、上下文组装等无关环节；
数字全部来自本机真实运行，未做任何放大或估算。

| 项目 | 取值 |
|---|---|
| 测量对象 | `upsert` / `get` / `list`（域内全量）/ `list`（关键词检索） |
| 数据规模 | 单域 1000 条公开知识，正文约 100 字符，`provenance = {source, index}` |
| 样本量 | 写入 1000 次；`get` 1000 次；`list` 全量 20 次；`list` 关键词 100 次 |
| 计时方式 | `node:perf_hooks` 的 `performance.now()`，包住整段循环，除以调用次数得到单次均值 |
| 数据库 | 临时目录新建 `brain.db`，`node:sqlite` 的 `DatabaseSync`，WAL + `synchronous=NORMAL` |
| 事务 | **每条 `upsert` 独立自动提交**（与调用方逐条写入的真实用法一致；基准未额外包事务） |
| 运行次数 | 连续运行 5 次；前 3 次列于 §2 表格取中位数，另 2 次作为波动样本单独记录 |
| 查询形态 | `list` 全量走 `(domain_key, active, updated_at)` 索引 + `LIMIT 50`；关键词走 `title/content LIKE`（无全文索引，全扫本域行） |

### 环境

| 项目 | 取值 |
|---|---|
| 操作系统 | Windows 11 专业工作站版 10.0.22631，64 位 |
| CPU | Intel Core i5-14490F（10 核 / 16 线程） |
| Node | v24.22.3（`C:\...\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe`） |
| 存储 | SQLite（Node 内置 `node:sqlite`），WAL，`busy_timeout` 由 `src/db.js` 设置 |

---

## 2. 实测结果

三次运行的原始数字（毫秒）：

| 操作 | 第 1 次 | 第 2 次 | 第 3 次 | 中位数 | 单次均值 |
|---|---:|---:|---:|---:|---:|
| `upsert` × 1000（逐条提交） | 572.24 | 620.85 | 588.50 | 588.50 | **0.57–0.62 ms/条** |
| `get` × 1000（按域 + id） | 4.94 | 5.02 | 10.90 | 5.02 | **4.9–10.9 µs/次** |
| `list` × 20（域内全量，`LIMIT 50`） | 3.30 | 3.93 | 4.28 | 3.93 | **165–214 µs/次** |
| `list` × 100（关键词，命中 50 条/次） | 31.76 | 31.79 | 31.81 | 31.79 | **≈ 318 µs/次** |

另 2 次复跑（同一命令、同一机器，仅用于观察波动；顺序为 `upsert` / `get` / `list`×20 / 关键词 `list`×100）：

- 第 4 次：648.16 ms、8.19 ms、3.76 ms、36.33 ms；
- 第 5 次：538.66 ms、6.00 ms、5.02 ms、36.10 ms。

即写路径在 0.54–0.65 ms/条、读路径在 5–11 µs/次、`list` 全量在 165–251 µs/次、
关键词检索在 0.32–0.36 ms/次之间波动。
波动主要来自写路径的提交与操作系统缓存状态，不改变上面的量级结论。

对应的吞吐量级（按中位数折算）：

- `upsert`：约 1 700 条/秒（单线程、逐条提交）；
- `get`：约 20 万次/秒；
- `list`（全量 50 条）：约 5 100 次/秒；
- `list`（关键词全扫 1000 行）：约 3 100 次/秒。

`list` 全量与关键词的差距来自执行计划不同：全量查询可用 `domain_key` 前缀索引，
关键词必须对本域的 1000 行做 `LIKE` 扫描（`title` + `content` 两列），因此每次多付出约 0.15 ms。

---

## 3. 结论与使用建议

1. **读路径满足交互场景**：单次 `get` 在微秒级，`list` 在亚毫秒级；在 1000 条/域的规模下，
   即使每轮对话读取若干条，也不构成可见延迟（相对 LLM 首 token 时间可忽略）。
2. **写路径是瓶颈，且成本来自提交次数而非数据量**：逐条 `upsert` ≈ 0.6 ms/条，
   1000 条连续写入 ≈ 0.6 s。导入大量公开知识时应由调用方在外层用
   `src/db.js` 的 `runTransaction(handle, fn)` 包住批量写入；**本次基准没有测事务合并后的数字，
   这里不给出未测得的加速比**。
3. **关键词检索是线性扫描**：`LIKE '%kw%'` 无法用普通索引。当前实现把扫描限制在单域内
   （`domain_key` 过滤先行），1000 条规模下 0.32–0.36 ms 可接受；若单域条目量级继续增长
   （> 数万），需要改用 SQLite FTS5 或把 `query` 降级为 `title` 前缀匹配——这是**未实现**的后续项，
   本次数据仅覆盖 1000 条规模。
4. **软删除不增加读成本**：`active = 1 AND status = 'active'` 与 `domain_key` 共用索引前缀，
   停用项只影响写侧审计行数，不进入读路径。

---

## 4. 复现方式

```bat
cd C:\Users\Administrator\Documents\deepseek-harness\default-workspace\dsh-brain-main
"C:\Users\Administrator\AppData\Local\Programs\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe" test\phase3-public.test.mjs
```

测试会打印 10 项功能断言，末尾输出一行基准结果（JSON，便于机器解析）。
以下取自第 3 次运行的完整输出（数值随机器状态波动，区间见上表）：

```
bench {"node":"v24.22.3","rows":1000,"domain":"bench.knowledge","cases":[
  {"label":"upsert x1000（逐条自动提交）","times":1000,"ms":588.5,"perOpMs":0.5885,"total":1000},
  {"label":"get x1000（按域 + id）","times":1000,"ms":10.9,"perOpMs":0.0109,"total":1000},
  {"label":"list x20（域内全量，默认 limit 50）","times":20,"ms":4.28,"perOpMs":0.214,"total":1000},
  {"label":"list x100（query 关键词命中）","times":100,"ms":31.81,"perOpMs":0.3181,"total":5000}]}
```

基准跑在临时目录的独立 `brain.db` 上，测试结束删除，不污染用户数据目录
（`%USERPROFILE%\.dsh\dsh-brain\brain.db`）。

---

## 5. 局限（明确未覆盖）

- **单机单进程**：未测多进程/多角色并发写入时的锁等待；`busy_timeout` 行为沿用 `src/db.js` 默认。
- **未测冷启动**：所有数字都在同一进程、同一连接、WAL 热状态下测得；首次打开数据库的 schema 建表成本未计入。
- **未测磁盘差异**：写路径耗时与 WAL 所在磁盘（SSD/HDD）相关，本机为开发机 SSD，未在其它介质上复测。
- **未测 > 1000 条的规模曲线**：本文只声明 1000 条规模下的实测值，不推断更大规模。
- **功能边界不由本文件背书**：正确性以 `test/phase3-public.test.mjs` 的 10 项断言为准；
  本文件只回答"多快"，不回答"对不对"。
