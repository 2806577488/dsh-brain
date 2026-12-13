# 未完成项与风险报告

**版本：** v3.8.6（`ad1babc`）
**测试基线：** 全量 38 个入口 `TOTAL=38 FAIL=0`
**依据：** `docs/reports/phase3-phase4-audit-v4.md`、`phase2-audit-v3.md`、`phase4-audit-v3.md`、`v382-change-report.md`

---

## 1. 已关闭（v3.8.2–v3.8.6）

- 审批密钥三路注入（config / env / 文件）；无密钥时 fail-closed。
- `setCharacter` 角色存在性校验（characters 非空时拒绝未注册角色）。
- 观察 Entity/Episode 归属校验；`cognitiveIngest` 把 consolidator 的 summary episode
  幂等映射为结构化 Episode（S1 真正生效）。
- 人格证据门槛接入 `persona.collect`（首次放行，后续 ≥2 条证据且跨度 ≥1 天）。
- `shared_knowledge` 唯一约束；公共知识写入票据。
- 领域附加状态、extension 校验/迁移、Composer 扩展、shared continuity。
- 实体层默认 `domains.medical=false`；reset 去医疗硬编码；Episode 注册表实例级。
- 扩展迁移器无 registry 时 fail-closed（S8）；旧库去重注释修正（S7）。

## 2. 仍未完成（低风险 / 语义边界）

| ID | 项 | 影响 | 建议 |
|---|---|---|---|
| S5 | 公共知识票据只绑定 domain+title，不绑定正文 | 票据有效期内可覆盖同标题正文 | 需要时在票据中加入 content hash |
| S9 | 同一事项多次授权给同一接收者产生多条 shared_knowledge | 数据冗余，不越权 | 若要收敛，唯一键需包含/替换 grant_id 语义 |
| S10 | 未知域的附加状态按 fallback 域判定 | 领域生命周期边界语义 | 明确“未知域不接受附加状态”或保留 fallback 规则 |
| P2-12 | 少量通用测试仍有 patient 示例（如 isolation 匿名病例） | 测试语义而非运行时 | 后续清理为 person/project 语境 |
| — | 审批密钥生产注入 | 宿主未配置时共享功能不可用（fail-closed） | 部署时必须配置 `approvalKey` 或环境变量/文件 |

## 3. 验证与证据

- 全量：`docs/evidence/full-suite-followup.txt`（38 个入口）
- 独立复核：`docs/reports/phase3-verify-v3.json`（PASS=53 / FAIL=0）
- 审查报告：`docs/reports/` 下全部报告
- 最近 tag：`v3.8.6`

## 4. 结论

Phase 1–4 的主链路、角色隔离、授权审批、事项连续性、医疗解耦已通过当前回归与独立复核。
剩余项均为低风险语义边界或部署配置要求，不阻塞重启/使用；需要时按上表逐项收口。
