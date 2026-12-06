# 阶段 5 交接：回滚、系统验收与发布交接

本文记录阶段 5 的交付范围、实现决策、验收证据与未验证项，供所有者审阅与后续阶段接手。
回滚操作手册见 [`ROLLBACK-RUNBOOK.md`](ROLLBACK-RUNBOOK.md)，接口契约见
[`API-CONTRACTS.md`](API-CONTRACTS.md) 的「阶段 5」一节。

## 1. 交付内容

| 能力 | 位置 |
| --- | --- |
| 已合并 PR 的成员发起回滚（团队动态内） | `apps/web/src/shell/TeamActivityRollback.tsx`、`POST .../rollbacks` |
| 从目标分支当前版本反向应用原 squash 提交 | `apps/api/src/domain/rollback-merge.ts`、GitHub `revertPullRequest` |
| 冲突时「需要处理冲突」+ Superagent 分支协助 | `createConflictBranch`、`POST .../rollbacks/:id/resolution` |
| 回滚 PR 复用阶段 4 的 CI/审批/SHA/机器人合并 | `publication_merge_operations.kind='rollback'`、`requestRollbackMerge` |
| 只有回滚 PR 真实合入才标记原 PR 已回滚 | `markRollbackMergedInTransaction` |
| 代码 / 数据库 / 部署三类恢复说明 | `GET .../recovery-guide`、`docs/ROLLBACK-RUNBOOK.md` |
| 回滚历史与幂等 | `rollback_requests`、部分唯一索引 |

数据库：`0032_rollback_requests`、`0033_rollback_projection`、`0034_rollback_merge_link`，
均带自身 rollback SQL，回退顺序 `0034 → 0033 → 0032`。

## 2. 关键设计决策

1. **资格以 GitHub 实时事实为准**：只有 GitHub 确认原 PR 已合并、且能读到 `merge_commit_sha`
   才允许发起；浏览器不能提交 PR 编号、仓库或 SHA。投影落后时用实时值修复投影，而不是让成员
   永久卡住。
2. **一次原合并同时只有一个进行中回滚**（`pending/creating/conflict/open`），重复点击与并发点击
   复用同一条记录；关闭未合入的历史保留，可重新发起。
3. **GitHub 原生 revert 优先，冲突时自建分支**：GitHub 的 `revertPullRequest` 是真 git 合并，
   无冲突即为正常路径；冲突时返回 `GraphQL: Merge conflict`，服务端用父提交 / squash 提交 /
   当前 tip 做**文件级三路合并**，保留主分支后续提交，冲突路径记入 `conflict_files`。
4. **不谎报完整性**：`complete` 表示原 PR 触及的每个路径都恢复到 PR 前内容；`partial` 列出
   未恢复文件；读不到树时不写 `complete`。**`partial` 会被合并门禁拒绝**（
   `rollback_incomplete`），避免声称已回滚但改动仍在。
5. **响应丢失也不产生第二个 PR**：`revertPullRequest` 的 `id` 是 GraphQL node id，数字 ID 取
   `databaseId`；重试前先按 `revert-<n>-<branch>` 查找并认领已有 PR。

## 3. 验收证据（实际运行）

| 命令/脚本 | 结果 |
| --- | --- |
| `pnpm check` | 通过 |
| `pnpm build` | 通过 |
| `pnpm test:integration` | db 79、api 243、dispatcher 131（1 skipped）、supervisor 4 全通过 |
| `pnpm test:e2e` | 需公网 HTTPS 部署；本机以本地 `E2E_BASE_URL` 验证套件本身 |
| `apps/api/rehearsal/stage5.ts` | 真实 GitHub + 真实 PostgreSQL 演练通过 |
| `scripts/stage5/e2e.mjs` | before/after 两变体通过，截图见 `docs/evidence/org-collab/stage-5/` |

真实演练结果：A（PR #17，squash `f4aa658`）→ B（PR #18，squash `13aba09`）→ 第三名成员发起
回滚（PR #19）→ 重复请求复用 → 回滚 CI 失败被拦截且直接 API 409 → 修复后第四名成员请求合并 →
回滚 PR 真实合入 `79ac92e` → 原 PR 标记已回滚、原 squash SHA 不变 → `main` 上 A 的文件已撤销、
B 的文件仍在。详见 `docs/evidence/org-collab/stage-5/real-rehearsal.json`。

## 4. 未验证项（必须如实交接）

1. **真实 GitHub App 安装身份**：本机没有 App 安装与私钥，演练使用部署管理员 token。
   App 安装的 PR 作者归属、`pull_requests:write`/`contents:write` 等 App-only 权限未验证。
   需要：在测试仓库安装 App、提供 `GITHUB_APP_ID` 与私钥、配置 `GITHUB_APP_SLUG`。
2. **真实分支保护的必需审批**：演练仓库只配置了必需检查，没有必需审批；审批门禁由
   integration 与浏览器测试覆盖，真实组织的必需审批 + merge queue 组合未在真实仓库验证。
3. **生产部署**：未部署。上线需所有者授权；上线后按运行手册核对 `/readyz`、团队动态与
   一次真实回滚。
4. **旧单 owner 程序兼容**：多用户数据库不允许旧单 owner 版本接管（运行手册第 7 节）。

## 5. 目标仓库与运行状态

- 目标仓库：`bouyer-sutrasky/MoYu`（公开，agent 账号 `Bouyer12`）。
- `main` 保护：必须走 PR，必需检查 `check (lint, format, types, unit tests, build)` 与
  `integration (real PostgreSQL)`。
- 演练仓库：`bouyer-sutrasky/m4-github-probe`（独立测试仓库，非 MoYu），已配置
  `rollback-check` 工作流与必需检查。
- 备份：本阶段未改动 M6-C 备份流程；恢复步骤见运行手册第 8 节，实际恢复演练未在本机执行。
