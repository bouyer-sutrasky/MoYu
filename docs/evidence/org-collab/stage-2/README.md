# 阶段 2 视觉与浏览器验收

运行时间：2026-12-03T14:58:19Z（脚本 `scripts/e2e-stage2.mjs`，隔离 PostgreSQL，本地回环端口 4412/4414）。
运行器：Node.js `24.22.2`、pnpm `11.7.0`、Playwright Chromium + CDP 虚拟认证器。
结果文件：[`run-20261203T145751/e2e-result.json`](run-20261203T145751/e2e-result.json)。

## Before / After

Before 是阶段 1 基线 `main@4b6a6b9e738046bc9750053897aecfe22fc00e19` 的真实构建
（`/tmp/moyu-stage2-before`，同一 API/Web 制品与隔离数据库），After 是本阶段构建。桌面
1440×900、手机 390×844；浅色/深色均来自真实浏览器截图，不是设计稿。

| 场景 | Before（阶段 1） | After（阶段 2） |
| --- | --- | --- |
| 管理员桌面浅色，常规登录后的入口 | [`before-work-admin-desktop-light.png`](run-20261203T145751/before-work-admin-desktop-light.png)（进入仓库 Work，无「我的任务」、无当前账号/换号） | [`after-my-tasks-member-desktop-light.png`](run-20261203T145751/after-my-tasks-member-desktop-light.png)（普通成员进入「我的任务」；管理员入口见下） |
| 管理员桌面深色 | [`before-work-admin-desktop-dark.png`](run-20261203T145751/before-work-admin-desktop-dark.png) | [`after-my-tasks-member-desktop-dark.png`](run-20261203T145751/after-my-tasks-member-desktop-dark.png)、[`after-team-published-desktop-dark.png`](run-20261203T145751/after-team-published-desktop-dark.png) |
| 手机浅色，管理员导航/账户入口 | [`before-work-drawer-mobile-light.png`](run-20261203T145751/before-work-drawer-mobile-light.png)（抽屉里没有当前账号/换号） | [`after-admin-drawer-mobile-light.png`](run-20261203T145751/after-admin-drawer-mobile-light.png)（同一管理员账号，抽屉显示当前账号与换号） |
| 手机浅色，普通成员入口 | 无「我的任务」（阶段 1 只有 Work） | [`after-my-tasks-member-mobile-light.png`](run-20261203T145751/after-my-tasks-member-mobile-light.png)、[`after-account-drawer-mobile-light.png`](run-20261203T145751/after-account-drawer-mobile-light.png) |
| 手机深色，管理员导航/账户入口 | [`before-work-drawer-mobile-dark.png`](run-20261203T145751/before-work-drawer-mobile-dark.png) | [`after-admin-drawer-mobile-dark.png`](run-20261203T145751/after-admin-drawer-mobile-dark.png) |
| 桌面深色，管理员入口 | [`before-work-admin-desktop-dark.png`](run-20261203T145751/before-work-admin-desktop-dark.png) | [`after-admin-my-tasks-desktop-dark.png`](run-20261203T145751/after-admin-my-tasks-desktop-dark.png) |
| 普通成员桌面浅色 | [`before-member-sidebar-desktop-light.png`](run-20261203T145751/before-member-sidebar-desktop-light.png)（侧栏仍有 Chat，没有当前账号） | [`after-my-tasks-member-desktop-light.png`](run-20261203T145751/after-my-tasks-member-desktop-light.png)（无 Chat/SuperAgent，显示账号与换号） |
| 组织未绑定仓库 | 无此页面 | [`after-team-unbound-desktop-light.png`](run-20261203T145751/after-team-unbound-desktop-light.png)（「等待管理员绑定仓库」） |
| 管理员绑定共享仓库 | 无此页面 | [`after-team-bound-desktop-light.png`](run-20261203T145751/after-team-bound-desktop-light.png) |
| 管理员解锁后 Chat | 无权限门 | [`after-admin-chat-desktop-light.png`](run-20261203T145751/after-admin-chat-desktop-light.png) |
| 同一浏览器从设置页换号后 | 无账户入口 | [`after-switch-member-desktop-light.png`](run-20261203T145751/after-switch-member-desktop-light.png)（Chat 页签、管理员 Chat 内容与旧账号均不残留；地址回到 `/`，原设置/任务查询串不保留） |
| 团队动态已发布行（普通成员可见，待审查优先） | 无此页面 | [`after-team-published-member-desktop-light.png`](run-20261203T145751/after-team-published-member-desktop-light.png) |
| 团队动态站内深链接（打开未登录地址→登录→刷新） | 无此页面 | 同目录截图与 `checks.teamActivityDeepLink`（URL 保留 `activity=<id>`，高亮行恢复） |

锁定态：管理员尚未解锁时，侧栏 Chat 带钥匙图标，记录在
[`after-admin-locked-desktop-light.png`](run-20261203T145751/after-admin-locked-desktop-light.png)。

## 浏览器断言（e2e-result.json）

- 管理员首次绑定 Passkey；Chat 入口在未解锁时显示锁定标记，团队页点击解锁后出现绑定表单。
- 已解锁管理员绑定共享仓库 `acme/widgets`；未解锁管理员与普通成员的 Chat API 均 403。
- 普通成员登录落在「我的任务」；没有 Chat 页签，调用 Chat/绑定接口 403。
- 两个账号看到同一个共享仓库 ID；普通成员可在共享仓库发起私人讨论，另一账号读详情 404、
  搜索为空。
- 团队动态展示已发布 Issue/PR；响应中不含私人讨论标题或正文。
- 桌面/手机、浅色/深色页面均完成真实浏览器截图；Before/After 的管理员桌面/手机对为同一账号、同一视口、同一主题。
- 五个固定账号逐个登录，均看到同一个共享仓库 ID；四个普通成员没有 Chat 页签，管理员保留 Chat 入口。
- 团队成员动态行支持站内深链接：未登录打开、登录后恢复目标行、刷新保留位置。

## 未验证项

- 自动化使用 CDP 虚拟认证器；真实硬件 Passkey 需所有者在最终 HTTPS 域名补验。
- 正式目标仓库、GitHub App 身份、真实组织绑定不在阶段 2 派单范围；绑定自动化使用受控
  `gh` 脚本验证组织数字 ID 与冲突路径。
- 生产 `AUTH_ACCOUNTS_ENABLED` 保持默认关闭，未在正式部署开启五账号入口。
- 阶段 3 的真实 GitHub Issue/PR 闭环尚未实现；已发布团队动态行由验收脚本写入公开投影，
  用于验证展示契约与隔离，而非宣称发布功能已完成。
