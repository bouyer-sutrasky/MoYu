# MoYu 工作台改版验收

基线提交为 `717c0067804f5b4b80c2b868fd3a79f9520460b6`，开发分支为 `feat/workspace-central-pages`。

## 改动位置

| 文件 | 行为 |
| --- | --- |
| [WorkspaceShell](../../../apps/web/src/shell/WorkspaceShell.tsx) 与 [路由](../../../apps/web/src/shell/workspaceRoute.ts) | 独立恢复 Work 仓库和会话、正在管理的仓库、SuperAgent 目标和分组。旧 `settings=superagent` 继续生效。 |
| [侧栏](../../../apps/web/src/shell/Sidebar.tsx)、[样式](../../../apps/web/src/shell/WorkspaceShell.module.css) 与 [Work 首页](../../../apps/web/src/shell/WorkbenchHome.tsx) | 管理入口集中在左栏，设置固定，中央首页显示当前仓库、待处理和最近会话。 |
| [仓库页](../../../apps/web/src/shell/RepositoriesPage.tsx)、[检查命令](../../../apps/web/src/shell/RepositorySettingsDialog.tsx) 与 [移除](../../../apps/web/src/shell/RepositoryManagementDialog.tsx) | 显式绑定仓库目标，保留实例操作、检查命令和异步移除。 |
| [SuperAgent 页](../../../apps/web/src/shell/SuperagentPage.tsx) 与 [设置适配](../../../apps/web/src/superagent/SuperagentSettings.tsx) | 保留上游五组表单和按实例读写，接入来源定位、策略版本和部署草稿回读。 |
| [设置页](../../../apps/web/src/shell/SettingsDialog.tsx)、[通知偏好](../../../apps/web/src/lib/activity.ts) 与 [草稿附件](../../../apps/web/src/lib/attachmentDrafts.ts) | 归集活动、历史及账号。站内红点独立选择，未发送附件可从浏览器本地恢复。 |

## 运行结果

| 检查 | 结果 |
| --- | --- |
| `pnpm check` | WSL 的 lint、格式和类型通过。常规并发单测中，既有 supervisor 进程停止的 10ms 用例失败，独立重跑通过。 |
| `pnpm --filter @moyu/web test` | 25 项通过。 |
| `pnpm test:m6c` | 6 项通过。 |
| `pnpm build` | Node 24.22.2 与 pnpm 11.7.0 下通过。Vite 提示存在超过 500 kB 的 bundle。 |
| `pnpm test:integration` | WSL 下真实 PostgreSQL 16.15，336 项通过，1 项真实 Bridge 探针未启用并跳过。 |
| Chromium / Playwright | 17 个场景通过。实际运行构建后的 Web、MoYu API、PostgreSQL 和虚拟 Passkey。Supervisor 与 SuperAgent 的响应由本地隔离夹具提供。 |

证据保留请求方法、测试仓库 ID 与响应状态。[浏览器结果和请求记录](browser-results.json)跨仓修改检查命令通过真实 MoYu API 写入 B 的数据库记录，核实 A 的值并在刷新回读后还原 B。唤醒、删除及 SuperAgent 保存通过真实路由抵达测试边界，用夹具覆盖延迟回包、HTTP 409、422、503 与待重启。

## 截图

| 尺寸和主题 | Work | 仓库 | SuperAgent |
| --- | --- | --- | --- |
| 1440 × 900 浅色 | [Work](work-1440-light.png) | [仓库](repositories-1440-light.png) | [SuperAgent](superagent-1440-light.png) |
| 1440 × 900 深色 | [Work](work-1440-dark.png) | [仓库](repositories-1440-dark.png) | [SuperAgent](superagent-1440-dark.png) |
| 1300 × 850 浅色 | [Work](work-1300-light.png) | [仓库](repositories-1300-light.png) | [SuperAgent](superagent-1300-light.png) |
| 390 × 844 浅色 | [Work](work-390-light.png) | [仓库](repositories-390-light.png) | [SuperAgent](superagent-390-light.png) |
| 390 × 844 深色 | [Work](work-390-dark.png) | [仓库](repositories-390-dark.png) | [SuperAgent](superagent-390-dark.png) |

## 候选环境复验

在独立候选环境准备测试仓 A、B、A 中的会话 C 以及虚拟 Passkey 登录态。运行 [仓库浏览器脚本](../../../scripts/m6c/browser-scenarios.mjs)。

```sh
node scripts/m6c/browser-scenarios.mjs   --base-url '<候选环境 HTTPS 地址>'   --storage-state '<候选环境登录态 JSON 路径>'   --repository-a '<A UUID>' --repository-b '<B UUID>' --out '<证据目录>'
```

打开 `?repo=A&conversation=C&settings=superagent&settingsRepo=B&group=eval` 检查 B 和评估分组。返回 Work 后检查 A/C。为 B 保存一项可修改的值，刷新回读后还原。依次核对来源同步、提示词预览与版本历史，并观察部署改动在真实进程重启后的生效情况。

尚未实测锁定版 DeepSeekHarness 的真实唤醒、停机、删除、实际重启和五组设置写入闭环。正式设备 Passkey、候选环境 HTTPS 全流程和物理手机也尚未实测。自动审批拒绝了构建锁定上游并应用项目补丁的本地执行命令，返回 `blocked by policy`。

## 回滚

前端与测试提交可以通过回退 PR 撤销。数据库无需迁移。回退后此版本新增的独立红点偏好及 IndexedDB 草稿数据仍位于浏览器。
