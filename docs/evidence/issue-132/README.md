# Issue #132 验收证据

对照 [MoYu #132](https://github.com/bouyer-sutrasky/MoYu/issues/132) 的 7 项验收条件，并包含 PR #133 返修意见的回归覆盖。

## 基线

| 项 | 值 |
| --- | --- |
| Before | main `db558b7`；使用 2026-12-01 发布的 `db558b72cc81` 构建制品 |
| After | 分支 `agent/repo-memory-work-ux-505ebe57bd7d` 构建 |
| 浏览器 | Playwright Chromium 1.56.1；桌面 1440×900、手机 390×844；浅色与深色各一组 |
| 数据 | 两个隔离 PostgreSQL 数据库；固定账号、6 个仓库、2 个组织与发布动态夹具 |
| 认证 | CDP 虚拟认证器完成管理员 Passkey 登记；未使用 mock 页面或静态页面 |

`run-20261208T132632/checks.json` 是本次运行的机器可读断言；`accepted: true` 表示 After 的全部断言通过，同时 Before 在相同场景下记录了旧行为。

## Before / After 对照

| 验收项 | Before | After | 断言 |
| --- | --- | --- | --- |
| 1 管理员入口 | Chat/SuperAgent 带橙色钥匙图标（Chat 入口 2 个 SVG）；点击直接进入 Passkey 流程，不显示权限对话框 | 无钥匙图标（1 个 SVG）；点击显示「需要管理员权限」提示，可在提示内解锁 | `chatEntrySvgCount`、`chatPermissionPrompt`（Before 通过实际查询对话框记录，不再硬编码） |
| 2 恢复上次仓库 | 在「仓库」选中另一仓库后离开再进入，回到 Work 仓库；直达链接/历史打开的目标不记入最近记录；失效链接回退后会把回退仓库当成最近打开 | 回到最后打开的仓库；Work 直达链接、有效管理地址与浏览器前进/后退都会更新最近记录；失效链接的系统回退不写入最近记录，且留在回退页经历一次仓库状态轮询后仍不写入；Work 上下文失效不会阻止同一地址中的有效管理目标写入 | `restoredRepository`、`superagentRepository`、`workDirectLinkRemembered`、`managementDirectLinkSurvivedLeave`、`historyDirectLinkRemembered`、`invalidLinkKeepsRememberedRepository` |
| 3 共享仓库绑定状态 | 团队动态只显示仓库名，状态不可辨 | 按实际数据显示「已绑定」/「未绑定」；刷新和重新进入一致 | `teamBindingBadge`、`teamBindingBadgeAfterReload` |
| 4 团队动态刷新 | 刷新只重读组织列表，新发布动态不出现（1 → 1） | 刷新同时重载组织与动态，新动态出现（1 → 2） | `refreshLoadedNewActivity` |
| 1 刷新竞态（返修） | 旧实现不刷新动态；新回调在延迟组织列表期间切到 B 时，仍可能用 A 的动态覆盖 B | 刷新完成时读取当前组织，A 的请求/结果不会显示在 B 下；刷新期间切换组织的浏览器回归通过 | `refreshRaceKeptCurrentOrganization` |
| 5 Work 首页按钮 | 只有「新建任务」「先讨论」，无更换仓库入口 | 增加灰色「更换仓库」；`workHomeNewTaskDiscussGap` 与 `workHomeDiscussSwitchGap` 都 > 0，`workHomeButtonsSeparated` / `discussSwitchSeparated` 为 true | `workHomeButtons`、`*Gap`、`workHomeButtonsSeparated`、`discussSwitchSeparated`、`repositorySwitched` |
| 6 仓库列表横向 | 触摸横滑无效（scrollLeft 0）；桌面竖向滚轮不移动列表 | 触摸横滑和竖向滚轮都能到达两侧 | `mobileStripScrollAfter`、`stripWheelScrollLeft` |
| 7 用户确认完成 | — | 未实现；见下方「阻塞」 | — |

## 运行来源

本目录由同一次 `node scripts/e2e-issue-132.mjs` 运行生成，所有截图均在该次运行内截取。Git 对若干浅色 PNG 的 rename 识别来自同场景、同 viewport 的确定性渲染（字节相同），不是沿用旧目录；`checks.json` 的断言也来自同一次运行。

## 深色与手机证据

`run-20261208T132632/` 同时包含桌面（1440×900）与手机（390×844）的浅色和深色截图：

- `*-home-buttons-desktop-light.png` / `*-home-buttons-desktop-dark.png`
- `*-team-bound-desktop-light.png` / `*-team-bound-desktop-dark.png`
- `*-repository-strip-mobile-light.png` / `*-repository-strip-mobile-dark.png`

深色上下文使用 `colorScheme: 'dark'`，脚本同时断言 `prefers-color-scheme: dark` 生效。

## 阻塞

### 3 的「实际绑定」仍被部署身份前提阻塞

2026-12-08 的生产绑定请求返回 409，`repositories.organization_id` 保持为空：

- API 日志：`共享仓库已停止旧实例，但无法确认机器人凭据，成员访问保持关闭：supervisor request failed`
- supervisor 日志：`Shared repositories require a pinned low-privilege runtimeUid/runtimeGid; refusing to start a shared runtime as the supervisor identity.`

目标共享仓库未在 `/etc/moyu-m6c/instances.json` 配置固定低权 `runtimeUid`/`runtimeGid`。本分支的界面现在如实显示「未绑定/已绑定」，并把 409 的具体原因带到绑定表单，但要让绑定真正完成，仍需所有者配置该仓库的实例身份，或授权动态分配低权身份。未修改生产实例清单或运行服务。

### 7 的完成确认与审批没有可用的运行时前提

当前运行时在 worker 报告 ready 时结束 Ticket，平台投影为终态 `completed`；投递层同时拒绝向 `completed` 任务继续投递，Composer 也禁用输入。要满足「用户确认之前会话保持可用」，需要改变 Ticket 生命周期在 contracts / DB / API / dispatcher / 上游补丁之间的归属。此外，Bridge 与执行器没有「待审批事项」通道（执行器使用 `danger-full-access`，无待批准工具调用），无法真实实现「批准/驳回」。这部分未实现，以避免伪造审批数据。

## 脚本自检

`scripts/e2e-issue-132-lib.test.mjs` 启动一个只接受连接、永不响应的回环 HTTP 伪 API，验证 `startApi` 在健康探针超时后中止请求/响应体读取并回收子进程；该测试已加入 `pnpm test`，并被 CI 的 check 任务执行。

## 复现

```bash
# 1. 两个空数据库（由测试角色拥有）
# 2. 运行
E2E_BEFORE_DATABASE_URL=... E2E_AFTER_DATABASE_URL=... \
  node scripts/e2e-issue-132.mjs
```

脚本要求 `apps/web/dist` 与 `apps/api/dist` 已构建；Before 默认使用
`/opt/moyu-m6c/releases/db558b72cc81`，可用 `E2E_BEFORE_ROOT` 指向同提交的独立构建。
