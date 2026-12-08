# Issue #135 真实运行时验证：待确认态、`⋯` 菜单、重新打开与审批

本目录记录 #135 的验收证据。Before 为 `main` 的 `db558b7` 构建（平台旧版 + 运行时补丁
0001–0033），After 为本分支（PR head `cdbbccc`，运行时补丁 0001–0034）构建。两边都在同一台宿主机
的隔离 M5-B 矩阵栈里运行：真实 PostgreSQL、真实 dsh-superagent Runtime、真实平台 API、
dispatcher 与 Playwright Chromium；模型使用回环测试 provider（`local-test`），只用于让
worker 的回合确定性地请求一次审批并报告 ready，界面、状态、投递和审计都走真实运行时与
API，不是 mock 页面或静态状态。

## After 运行

- 证据目录：`run-20261208T114724Z/`
- 平台 revision：PR head `cdbbccc`（本分支）
- 运行时：`/root/src/upstream/m5b-review-final3`，入口 `lib/index.js` SHA-256
  `a3441f42437a0a1ce1403caf9c9d682a5077a8f1d830e0af7f261dee47fa6c3b`
- 数据库：隔离 PostgreSQL 55435 的 `m5b_matrix`
- Provider：`scripts/m5b/local-provider.mjs`，控制文件 `worker-approval.json` /
  `worker-report.json`
- 复现：

```bash
# 构建平台与补丁运行时
pnpm install --frozen-lockfile && pnpm build
UPSTREAM_SRC=/root/dsh-superagent bash integrations/superagent/build-patched.sh \
  /root/dsh-superagent /root/src/upstream/m5b-review-final3
# 隔离栈（不要用生产 4310/3082/55432）
M5B_MATRIX_UPSTREAM_BUILD=/root/src/upstream/m5b-review-final3 \
M5B_MATRIX_PG_PORT=55435 bash scripts/m5b/matrix/stack.sh up
M5B_MATRIX_PG_PORT=55435 node scripts/e2e-issue-135.mjs
```

`checks.json` 的 `accepted=true`，关键结果：

| 验收 | 证据 |
| --- | --- |
| ready 不直接进入终态 | `awaitingReview.state=awaiting_review`、runtime snapshot `ended:null`、`report.state=ready` |
| 确认前可继续发指令、同一 Ticket | `followUp.sameTicket=true`，`followUp.state=awaiting_review`，消息投递 `read` |
| 标记完成进入终态 | `completed.state=completed`，runtime `ended={by:'human',outcome:'completed'}`，`confirmedBy/confirmedAt` 已写入 |
| 重新打开保留历史并继续 | `reopened.sameTicket=true`、`reopenCountBefore=0`→`reopenCount=1`、`reopenedBy` 已写入、runtime `ended:null`、reopen 后的指令被读取 |
| 待审批来自真实运行时 | `approvalRequested.runtimeEvidence` 是 runtime Ticket 上的真实 approval；snapshot 同时含该 pending 项 |
| 批准/驳回留审计 | `checks.json` 的 `approvalDecided.decidedBy` / `decisionOperationId` 与 `rejected.decidedBy`（具体值以本轮 `checks.json` 为准）；驳回同样有账号、备注和 runtime `operationId` |
| 结算后幂等重放 | `approvalReplayAfterSettlement={status:200,sameOperation:true}`：相同 `clientCommandId` 与 payload 返回原操作 |
| 状态流转/权限/失败/重复 | API 集成测试（owner-only 404、pending 409、merged 409、重复命令 200/409）、Bridge 契约测试（complete/reopen/approval 的 202/404/409 与幂等）、DB 迁移与回滚测试 |

## Before / After 截图

同一测试仓库、同一会话状态（已完成的执行任务）、1440×900 与 390×844、浅色与深色。
Before 来自 `main` `db558b7` 的真实构建与真实 Runtime；`before-checks.json` 记录
`taskActionsMenuCount=0`（旧页面没有 `⋯` 菜单）。After 的菜单捕获同时覆盖待审阅/待审批、
已完成（重新打开）和审批对话框。

| 场景 | Before | After |
| --- | --- | --- |
| 桌面浅色会话 | `run-20261208T114724Z/before-conversation-completed-desktop-light.png` | `run-20261208T114724Z/after-menu-reviewed-desktop-light.png` |
| 桌面深色会话 | `run-20261208T114724Z/before-conversation-completed-desktop-dark.png` | `run-20261208T114724Z/after-menu-reviewed-desktop-dark.png` |
| 手机浅色会话 | `run-20261208T114724Z/before-conversation-completed-mobile-light.png` | `run-20261208T114724Z/after-menu-reviewed-mobile-light.png` |
| 手机深色会话 | `run-20261208T114724Z/before-conversation-completed-mobile-dark.png` | `run-20261208T114724Z/after-menu-reviewed-mobile-dark.png` |
| 待审批菜单 / 对话框 | 旧版无审批入口 | `after-menu-pending-*.png`、`after-approval-dialog-*.png` |
| 已完成菜单（重新打开） | 旧版无菜单 | `after-menu-completed-*.png` |

After 的 Before/After 不是同一任务实例，因为旧版在 ready 后立即结束任务、不会产生
`awaiting_review`；两边都取「执行任务已结束」的会话视图，并以同一 viewport、主题与
浏览器渲染。Before 用 `scripts/e2e-issue-135-before.mjs` 对 `db558b7` 栈重新创建任务并
截图，After 任务则由 `scripts/e2e-issue-135.mjs` 真实驱动。

## 数据库迁移与回滚

- 迁移：`packages/db/migrations/0040_giant_omega_sentinel.sql`（可重复执行；枚举值
  添加前检查 `pg_enum`，表/列/约束/索引使用存在性守卫）。
- 回滚：`packages/db/migrations/rollback/0040_giant_omega_sentinel.down.sql`；删除
  `task_approvals`、新列与新枚举类型并删除迁移账本行。`task_operation_kind` 的三个值
  故意保留（PostgreSQL 不能安全删除枚举值；旧代码不会写入），审计现状在回滚前导出。
- 旧数据兼容：仅新任务写入 `review_required` 行为；历史 `completed` 任务保持终态，
  不回填为待确认。`0040` 不为历史任务生成确认人或审批记录。

## 未验证 / 限制

- 模型是回环确定性 provider，不是生产 provider；本证据覆盖运行时生命周期、投递、
  审批通道、状态投影、权限与审计，不覆盖真实模型质量。
- 未部署生产环境；生产仍由所有者审阅 PR 后发布。
- 复审文档勘误：`checks.json` 的截图路径改用 `path.relative(ROOT, path)` 生成（不再丢首字符）；README 的审批审计行改为引用 `checks.json` 字段，不再写死上轮 ID。
- 复审 P3 返修：验收脚本等待 reopen 操作结算（`reopen_count` 增加 1、`reopened_by` 写入）后再采样并断言；新增 dispatcher 回归「reopens a completed ticket and records the owner and the new count」（真实 PostgreSQL，计数 2→3，runtime_ended 清空）。
- 复审 P2 返修：dispatcher 的状态更新改为合并 `evidence`（租约等待、非终态轮询不丢审批参数），并有两条真实 PostgreSQL 回归；审批结算后原样重试返回原操作（API 与矩阵验证各一条）；`orchestrator_request_approval` 返回本次创建或复用的审批，多条待审批时不再返回最后一条。
- 上游运行时测试中 `tests/model-surface.spec.ts` 的 `worker input recovery` 与
  `tests/runtime-concurrency.spec.ts` / `tests/runtime.spec.ts` 的若干重启/环境用例在
  `main` 基线同样失败（已用基线树复跑确认），与 #135 改动无关；本分支新增的
  complete/reopen/approval 用例全部通过。
