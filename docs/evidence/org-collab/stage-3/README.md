# 阶段 3 视觉与真实验收证据

## 环境

| 项 | 值 |
| --- | --- |
| Node.js | 24.22.2 |
| pnpm | 11.7.0 |
| 浏览器 | Playwright 1.56.1 / Chromium 1194（真实浏览器） |
| 数据库 | 隔离 PostgreSQL 16.x（`moyu_stage3_demo` / `moyu_stage3_live`） |
| After 构建 | 本阶段分支工作树 `apps/web/dist`（提交 SHA 见 PR） |
| Before 基线 | `main@87256f37d991c74c33b84f38b69bd50d7218624e`（阶段 2 / PR #122）真实构建 |

两个构建都连接各自隔离的数据库，并且使用同一个组织共享仓库绑定
`bouyer-sutrasky/m4-github-probe`。After 构建使用受控 `gh` 脚本模拟远端 Issue/PR 回包，
Before 构建只用于同一场景的页面基线，不发生 GitHub 调用。

## 场景

同一账号（Xero-Blip）登录后进入 Workbench，打开当前组织仓库：

1. 桌面 1440×900、浅色：Workbench 入口、新建任务面板。
2. 输入标题/正文，打开发布预览，核对目标组织/仓库、可编辑标题/正文与
   「发布到 GitHub 并开始」按钮；发布后显示 Issue #501 与排队状态。
3. 手机 390×844、浅色：Workbench 入口与新建任务面板。
4. 桌面 1440×900、深色：Workbench 与发布预览。
5. 先讨论：私人讨论任务页显示「发布到 GitHub 并开始」；打开预览前后远端 Issue 数量不变。

Before 只捕获阶段 2 已有的「新建任务」入口与面板；After 捕获同页面的双入口、发布预览、
发布结果和讨论转发布。主题、视口与仓库状态保持一致。

## 文件

| 文件 | 说明 |
| --- | --- |
| `before/before-workbench-light.png` | 阶段 2 Workbench，仅「新建任务」 |
| `before/before-new-task-light.png` | 阶段 2 新建任务面板 |
| `before/before-workbench-dark.png` | 阶段 2 深色 Workbench |
| `before/before-workbench-mobile-light.png` | 阶段 2 手机 Workbench |
| `before/before-new-task-mobile-light.png` | 阶段 2 手机新建任务面板 |
| `run-20261204T214945/after-workbench-light.png` | 阶段 3 Workbench，双入口 |
| `run-20261204T214945/after-new-task-light.png` | 「提 Issue 并开始」私人草稿与预览入口 |
| `run-20261204T214945/after-publish-preview-light.png` | 发布预览：目标仓库、可编辑标题/正文 |
| `run-20261204T214945/after-published-light.png` | 发布成功：Issue 编号与排队提示 |
| `run-20261204T214945/after-workbench-dark.png` | 阶段 3 深色 Workbench |
| `run-20261204T214945/after-publish-preview-dark.png` | 阶段 3 深色发布预览 |
| `run-20261204T214945/after-workbench-mobile-light.png` | 阶段 3 手机双入口 |
| `run-20261204T214945/after-new-task-mobile-light.png` | 阶段 3 手机草稿面板 |
| `run-20261204T214945/after-discuss-private-task-light.png` | 私人讨论任务与「发布到 GitHub 并开始」 |
| `run-20261204T214945/after-discuss-publish-preview-light.png` | 讨论转发布预览（打开预览前后 Issue 数不变） |
| `run-20261204T214945/after-discuss-draft-light.png` | 先讨论草稿输入 |

所有 PNG 均为真实 Chromium 截图：桌面 1440×900，手机 390×844；`file` 回读尺寸一致。

## 隔离数据库回读

After 演示库在发布后回读：

```
publication_operations: 1 行，state=published，issue_number=501，issue_id=9001
organization_publications: 1 行，pr_state=published，issue_id=9001，bot_login=moyu-publisher[bot]
conversations: 1 行 source=github external_key=github:501
deliveries: 1 行（任务首条消息已排队）
```

重复打开预览／讨论不增加 Issue；先讨论脚本输出 `publish button visible true` 与
`issue count unchanged true`。

## 真实 GitHub 验收（测试仓库）

- 仓库：`bouyer-sutrasky/m4-github-probe`（组织仓库，公开测试仓库）
- Issue：[#4](https://github.com/bouyer-sutrasky/m4-github-probe/issues/4)
- 标题：`[stage3-verify] 登录页焦点问题`
- 作者：`Bouyer12`（本机未配置 GitHub App，使用专用账号回退；如实记录，不冒充 App）
- 正文尾部包含隐藏标记 `<!-- moyu-publish:95d3c82a-... -->`；同一 `clientRequestId`
  重发返回同一 publication 与原 Issue，Issue 数不变。
- 本地回读：`state=published`，`issue_number=4`，`issue_id=6793659331`，私人会话与任务已创建，
  `issue_author_login=Bouyer12`。

## 未覆盖

- GitHub App installation 身份（缺 App id/私钥/安装）。
- 真实 Superagent runtime 执行到 PR（缺测试 runtime）；因此 PR 作者、PR 正文「发起人」、
  独立分支/worktree 与团队动态 PR 行仍需在阶段 4 前用真实 runtime 补验。
- 生产部署与真实设备 Passkey 不在本阶段范围。

## 阶段 1/2 回归（`pnpm test:e2e`）

在隔离数据库与 `http://localhost:4330` 上用 Playwright + CDP 虚拟认证器重跑阶段 1/2 浏览器验收，
全部检查为 true：首次绑定、五账号名字登录、Passkey 启用与登录、challenge 重放拒绝、管理员解锁、
追加/撤销 Passkey、最后一个凭据保护、SSE 撤销关闭、附件撤销前后、换号回登录、登出与恢复码。
截图与结果在 `e2e/`（`e2e-result.json` 与四张桌面/手机浅色/深色图）。虚拟认证器只作自动化证据，
不代表真实硬件 Passkey。
