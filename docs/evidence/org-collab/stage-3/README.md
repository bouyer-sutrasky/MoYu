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
`bouyer-sutrasky/m4-github-probe`。After 构建使用本地受控 GitHub App API 假服务
（installation id 77、slug `moyu-publisher`）模拟 Issue/PR 回包；Before 构建只用于同一场景的
页面基线，不发生 GitHub 调用。未配置身份的截图使用同一 After 构建但不设置 App 配置。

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
| `run-20261204T214945/after-publisher-unconfigured-home-light.png` | 未配置机器人安装身份：Workbench 显示待配置并禁用发布 |
| `run-20261204T214945/after-publisher-unconfigured-panel-light.png` | 未配置身份：新建面板仍可先讨论，发布入口被禁用 |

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
`issue count unchanged true`。发布作者回读为 `moyu-publisher[bot]`（本地假 App API）。
未配置身份脚本输出 `banner count 1`、`publish disabled true`、`hint count 1`。

## 发布身份（返修后）

- 返修后发布接口只接受 GitHub App installation 身份；未配置时组织投影
  `publisher.configured=false`，Workbench 显示「发布身份待配置」并禁用发布按钮/接口 409，
  不再回退到专用账号。演示用本地假 GitHub App API（安装 ID 77、slug `moyu-publisher`）验证
  UI/接口路径，After 截图中的发布作者为 `moyu-publisher[bot]`。
- 未配置状态的截图：`after-publisher-unconfigured-home-light.png`、
  `after-publisher-unconfigured-panel-light.png`。
- 文件中记录的旧 Issue [#4](https://github.com/bouyer-sutrasky/m4-github-probe/issues/4)
  是返修前用专用 `gh` 账号创建的探索证据，**不能**作为 App installation 身份的验收证据；
  真实 App 身份与 runtime PR 仍需在所有者提供 App 安装和在线测试 runtime 后补验。

## 讨论转发布（返修后）

- 预览由服务端把该讨论全部需求消息与最新 Superagent 结果编译成可编辑标题/正文；最后只说
  「按刚才的方案做」也不会丢掉前几轮确认项（集成测试覆盖三轮讨论）。
- `after-discuss-private-task-light.png` 与 `after-discuss-publish-preview-light.png` 使用多轮
  讨论任务重新捕获；原任务消息与附件不进入 Issue。

## 未覆盖

- 真实 GitHub App installation 身份（本机没有 App id/私钥/测试仓库安装）。
- 真实 Superagent runtime 执行到 PR（缺测试 runtime）；因此 PR 作者、PR 正文「发起人」、
  独立分支/worktree 与团队动态 PR 行仍需在阶段 4 前用真实 runtime 补验。
- 生产部署与真实设备 Passkey 不在本阶段范围。

## 阶段 1/2 回归（`pnpm test:e2e`）

在隔离数据库与 `http://localhost:4330` 上用 Playwright + CDP 虚拟认证器重跑阶段 1/2 浏览器验收，
全部检查为 true：首次绑定、五账号名字登录、Passkey 启用与登录、challenge 重放拒绝、管理员解锁、
追加/撤销 Passkey、最后一个凭据保护、SSE 撤销关闭、附件撤销前后、换号回登录、登出与恢复码。
截图与结果在 `e2e/`（`e2e-result.json` 与四张桌面/手机浅色/深色图）。虚拟认证器只作自动化证据，
不代表真实硬件 Passkey。

## 第二轮返修浏览器回归（2026-12-05）

`scripts/stage3/verify-review2.mjs` 在隔离数据库 + 本地假 GitHub App API 上执行：

- 同一账号连续发布两条不同需求：假 App 远端恰好新增 2 个 Issue，标题分别为
  `返修二-A 丢回包需求`、`返修二-B 第二条需求`。
- 第一次发布由浏览器路由丢弃回包；刷新并按同一请求 ID 重开预览后显示原 Issue，远端只增加 1 个。
- 多轮讨论首次预览正文包含「第二轮补充」与「Superagent 讨论结论」；手工改标题后返回重开仍保留。
- 截图：`review2/review2-lost-response-recovered-light.png`、
  `review2/review2-second-publish-light.png`、
  `review2/review2-discussion-first-preview-light.png`、
  `review2/review2-discussion-manual-reopen-light.png`（桌面 1440×900，浅色）。

## 第三轮返修浏览器回归（2026-12-05）

`scripts/stage3/verify-review3.mjs`（全部为断言，失败非零退出）：

- 丢回包 → 刷新 → 按原请求 ID 查回 → 点「关闭」→ 取消面板 → 从工作台正常打开第二条需求：
  远端恰好 2 个 Issue，`第三轮-A 丢回包需求` 与 `第三轮-B 正常第二条` 各出现一次且编号不同。
- 讨论草稿慢响应：加载中标题/正文禁用（`review3-slow-draft-loading-light.png`）；加载完成后正文含
  「第二轮补充」与「Superagent 讨论结论」，发布按钮可用；手改标题返回重开仍保留。
- 截图：`review3/review3-lost-reconcile-light.png`、`review3-second-publish-light.png`、
  `review3-slow-draft-loading-light.png`、`review3-discussion-loaded-light.png`。

## 第四轮返修浏览器回归（2026-12-05）

- 失败记录恢复：真实 failed 行 + 同一 clientRequestId 的 localStorage；拦截 API 响应并断言返回
  记录的 ID、`failed` 状态与 `测试失败` 错误，再断言界面显示该服务端错误；带
  `clientRequestId` 的 `GET /publications` 1–2 次。截图
  `review4/review3-failed-reconcile-light.png`。
- 完整流程（丢回包/刷新/查回/关闭/第二条/慢草稿）继续由 `verify-review3.mjs` 断言；
  本轮证据目录 `review4/`。
