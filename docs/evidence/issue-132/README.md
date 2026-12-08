# Issue #132 验收证据

对照 [MoYu #132](https://github.com/bouyer-sutrasky/MoYu/issues/132) 的 7 项验收条件。

## 基线

| 项 | 值 |
| --- | --- |
| Before | main `db558b7`；使用 2026-12-01 发布的 `db558b72cc81` 构建制品 |
| After | 分支 `agent/repo-memory-work-ux-505ebe57bd7d` 构建 |
| 浏览器 | Playwright Chromium 1.56.1；桌面 1440×900 浅色、手机 390×844 浅色 |
| 数据 | 两个隔离 PostgreSQL 数据库；固定账号、6 个仓库、1 个已绑定组织与发布动态夹具 |
| 认证 | CDP 虚拟认证器完成管理员 Passkey 登记；未使用 mock 页面或静态页面 |

`run-20261208T065631/checks.json` 是本次运行的机器可读断言；`accepted: true` 表示 After 的全部断言通过，同时 Before 记录了相同场景下的旧行为。

## Before / After 对照

| 验收项 | Before | After | 断言 |
| --- | --- | --- | --- |
| 1 管理员入口 | Chat/SuperAgent 带橙色钥匙图标（Chat 入口 2 个 SVG）；点击直接进入 Passkey 流程 | 无钥匙图标（1 个 SVG）；点击显示「需要管理员权限」提示，可在提示内解锁 | `chatEntrySvgCount`、`chatPermissionPrompt` |
| 2 恢复上次仓库 | 在「仓库」选中另一仓库后离开再进入，回到 Work 仓库 | 回到最后打开的仓库；Superagent 入口同样恢复 | `restoredRepository`、`superagentRepository` |
| 3 共享仓库绑定状态 | 团队动态只显示仓库名，状态不可辨 | 按实际数据显示「已绑定」/「未绑定」；刷新和重新进入一致 | `teamBindingBadge`、`teamBindingBadgeAfterReload` |
| 4 团队动态刷新 | 刷新只重读组织列表，新发布动态不出现（1 → 1） | 刷新同时重载组织与动态，新动态出现（1 → 2） | `refreshLoadedNewActivity` |
| 5 Work 首页按钮 | 只有「新建任务」「先讨论」，无更换仓库入口 | 增加灰色「更换仓库」，三个按钮独立可点且不重叠；选择后切换当前仓库 | `workHomeButtons`、`workHomeOverlap`、`repositorySwitched` |
| 6 仓库列表横向 | 触摸横滑无效（scrollLeft 0）；桌面竖向滚轮不移动列表 | 触摸横滑和竖向滚轮都能到达两侧 | `mobileStripScrollAfter`、`stripWheelScrollLeft` |
| 7 用户确认完成 | — | 未实现；见下方「阻塞」 | — |

## 阻塞

### 3 的「实际绑定」仍被部署身份前提阻塞

2026-12-08 的生产绑定请求返回 409，`repositories.organization_id` 保持为空：

- API 日志：`共享仓库已停止旧实例，但无法确认机器人凭据，成员访问保持关闭：supervisor request failed`
- supervisor 日志：`Shared repositories require a pinned low-privilege runtimeUid/runtimeGid; refusing to start a shared runtime as the supervisor identity.`

目标共享仓库未在 `/etc/moyu-m6c/instances.json` 配置固定低权 `runtimeUid`/`runtimeGid`。本分支的界面现在如实显示「未绑定/已绑定」，并把 409 的具体原因带到绑定表单，但要让绑定真正完成，仍需所有者配置该仓库的实例身份，或授权动态分配低权身份。未修改生产实例清单或运行服务。

### 7 的完成确认与审批没有可用的运行时前提

当前运行时在 worker 报告 ready 时结束 Ticket，平台投影为终态 `completed`；投递层同时拒绝向 `completed` 任务继续投递，Composer 也禁用输入。要满足「用户确认之前会话保持可用」，需要改变 Ticket 生命周期在 contracts / DB / API / dispatcher / 上游补丁之间的归属。此外，Bridge 与执行器没有「待审批事项」通道（执行器使用 `danger-full-access`，无待批准工具调用），无法真实实现「批准/驳回」。这部分未实现，以避免伪造审批数据。

## 复现

```bash
# 1. 两个空数据库（由测试角色拥有）
# 2. 运行
E2E_BEFORE_DATABASE_URL=... E2E_AFTER_DATABASE_URL=... \
  node scripts/e2e-issue-132.mjs
```

脚本要求 `apps/web/dist` 与 `apps/api/dist` 已构建；Before 默认使用
`/opt/moyu-m6c/releases/db558b72cc81`，可用 `E2E_BEFORE_ROOT` 指向同提交的独立构建。
