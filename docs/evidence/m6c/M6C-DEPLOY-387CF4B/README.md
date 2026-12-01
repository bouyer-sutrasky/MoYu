# MoYu M6-C 发布记录（2026-12-01，387cf4b）

运行 ID：`M6C-DEPLOY-387CF4B-20261201T0958Z`

## 结论

- PR [#110](https://github.com/bouyer-sutrasky/MoYu/pull/110) 已 squash 合并，merge commit 为 `387cf4b25e4d86fc53436ad3ab72cd1ab0da18cd`，两项必需检查通过。
- 生产 `https://moyu.sutrasky.com` 已从 `63a7e4291759` 切换到 `387cf4b25e4d`。
- 三个 M6-C 服务均运行在新 release；`verify-running` 三行 `OK`，本机与公网 `/readyz` 均为 200。
- 公网首页已返回新制品：`index.html` SHA-256 `94d7e8de1a95de4c190a16a17193264df6bfcf7be94fac65ca612dcbcb98a974`。
- 无头 Chromium 实测首页 HTTP 200、标题 `MoYu`、无 pageerror，图标链接正常。

## 发布对象

| 项 | 值 |
| --- | --- |
| 旧 release | `/opt/moyu-m6c/releases/63a7e4291759`（`63a7e42917594a46c0847d59d62a43d62148d989`） |
| 新 release | `/opt/moyu-m6c/releases/387cf4b25e4d`（`387cf4b25e4d86fc53436ad3ab72cd1ab0da18cd`） |
| release tree | `a7eb5dfc0788c9176c6f17cb539fa91e56cab6a1` |
| 插件 | `/opt/moyu-m6c/artifacts/superagent-387cf4b25e4d` |
| 插件入口 SHA-256 | `ff46314942f216139632ba97aac82a6bbbcd78fd6a3abf6686cbc24c293f711a` |
| API 制品 SHA-256 | `0328c27c99f3540aacda29771d6038d0c81a5083d774b15a65c13ba5dd34e685` |
| supervisor 制品 SHA-256 | `17e8bf0360d7d6a9683f7359929505b077e9725566ddbc50655e6acdf0e05186` |
| dispatcher 制品 SHA-256 | `21fdafc1628b02ab5df8a5fdb2ce464f96037c90506ca3353036d8f1eec1fd28` |
| Web `index.html` SHA-256 | `94d7e8de1a95de4c190a16a17193264df6bfcf7be94fac65ca612dcbcb98a974` |
| 数据库迁移 | `moyu_m6c` ledger 25 行，末项 `0024_deletion_operation_id`，本次无新增迁移 |

## 变更范围

- 侧边栏顶部移除 Logo/品牌文字，只保留收起/展开按钮。
- 会话列表长标题限制在侧边栏内，使用单行省略号，时间保持右侧固定显示。
- 仓库选择页隐藏滚动条，支持长按后左右拖动浏览；短按仍选择仓库，拖动后抑制误点击。
- 插件源码相对上一版无 diff，复用同一入口哈希的插件制品。

## 发布与验证

1. 从 `origin/main` 的 `387cf4b` 构建平台，`pnpm build` exit 0。
2. 生成 `release-manifest.json`，`dirty=false`，四个制品哈希重算通过。
3. 停 dispatcher → supervisor → API；生成一致备份集，8 个 part 校验通过。
4. 运行迁移入口；ledger 保持 25 行。
5. 原子切换 `current` 与六个 profile 的插件链接，启动 API → supervisor → dispatcher。
6. `verify-running.mjs` 三服务均 `OK`；公网 `/readyz` 200；首页制品哈希与服务端一致。
7. Playwright 无头浏览器回读首页：HTTP 200、`MoYu` 标题、无 pageerror。
8. dispatcher 日志确认两个在线 runtime 均为 `pauseRecheckSupported: true`。

## 回滚

- 旧 release 保持不可变：`/opt/moyu-m6c/releases/63a7e4291759`。
- 备份集：`/root/m6c-backups/M6C-DEPLOY-387CF4B-20261201T0958Z/backup`。
- 回滚顺序：停 dispatcher → supervisor → API；把 `current` 指回旧 release；把 profile 插件链接指回 `/opt/moyu-m6c/artifacts/superagent-63a7e4291759`；启动 API → supervisor → dispatcher；重跑 `verify-running`。
- 迁移 journal 末项未变，无需反向 schema 变更；数据恢复使用备份集，不删除生产数据库。

## 未验证项

- 当前没有 owner passkey 会话，未在真实登录状态下实际操作侧边栏、会话列表和仓库长按拖动；这些交互由构建、类型检查和 CI 覆盖，仍需 owner 浏览器验收。
