# MoYu M6-C 发布记录（2026-12-01，63a7e42）

运行 ID：`M6C-DEPLOY-63A7E42-20261201T0905Z`

## 结论

- PR [#108](https://github.com/bouyer-sutrasky/MoYu/pull/108) 已 squash 合并，merge commit 为 `63a7e42917594a46c0847d59d62a43d62148d989`，两项必需检查通过。
- 生产 `https://moyu.sutrasky.com` 已从 `37b47d7d5caa` 切换到 `63a7e4291759`。
- 三个 M6-C 服务均运行在新 release；`verify-running` 三行 `OK`，本机与公网 `/readyz` 均为 200。
- 公网首页已返回新制品：`index.html` SHA-256 `0ac89e0b376c6df60d26709ccfb05d6bd0aee595a69426d6b06f9435227d13c7`，新 Logo 资源和 JS/CSS 均为 HTTP 200。
- 无头 Chromium 实测首页 HTTP 200、标题 `MoYu`、无 pageerror；品牌 mask 为 `moyu.svg`，三个图标链接均存在。

## 发布对象

| 项 | 值 |
| --- | --- |
| 旧 release | `/opt/moyu-m6c/releases/37b47d7d5caa`（`37b47d7d5caa...`） |
| 新 release | `/opt/moyu-m6c/releases/63a7e4291759`（`63a7e42917594a46c0847d59d62a43d62148d989`） |
| release tree | `75992e8698865a427e48ad880aaaedc2b8036d5f` |
| 插件 | `/opt/moyu-m6c/artifacts/superagent-63a7e4291759` |
| 插件入口 SHA-256 | `ff46314942f216139632ba97aac82a6bbbcd78fd6a3abf6686cbc24c293f711a` |
| API 制品 SHA-256 | `0328c27c99f3540aacda29771d6038d0c81a5083d774b15a65c13ba5dd34e685` |
| supervisor 制品 SHA-256 | `17e8bf0360d7d6a9683f7359929505b077e9725566ddbc50655e6acdf0e05186` |
| dispatcher 制品 SHA-256 | `21fdafc1628b02ab5df8a5fdb2ce464f96037c90506ca3353036d8f1eec1fd28` |
| 数据库迁移 | `moyu_m6c` ledger 25 行，末项 `0024_deletion_operation_id`，本次无新增迁移 |

## 变更范围

- 品牌 Logo：`moyu.svg` 主题色品牌图，`moyu-icon.png` 备用 PNG 与 apple-touch-icon。
- 深色主题下仓库设置/新增仓库主按钮空白修复。
- 首页按最后任务仓库恢复默认位置：本地按 owner 记录，首次浏览器通过最近 Work 任务兜底。

## 发布与验证

1. 从 `origin/main` 的 `63a7e42` 构建平台，`pnpm build` exit 0。
2. 生成 `release-manifest.json`，`dirty=false`，四个制品哈希重算通过。
3. 插件源码相对上一版无 diff，复用并复制为同名新制品；入口哈希不变。
4. 停 dispatcher → supervisor → API；生成一致备份集，8 个 part 校验通过。
5. 运行迁移入口；ledger 保持 25 行。
6. 原子切换 `current` 与六个 profile 的插件链接，启动 API → supervisor → dispatcher。
7. `verify-running.mjs` 三服务均 `OK`；公网 `/readyz` 200；首页制品哈希与服务端一致。
8. Playwright 无头浏览器回读首页：HTTP 200、`MoYu` 标题、无 pageerror、Logo/图标链接 200。

## 回滚

- 旧 release 保持不可变：`/opt/moyu-m6c/releases/37b47d7d5caa`。
- 备份集：`/root/m6c-backups/M6C-DEPLOY-63A7E42-20261201T0905Z/backup`。
- 回滚顺序：停 dispatcher → supervisor → API；把 `current` 指回旧 release；把 profile 插件链接指回 `/opt/moyu-m6c/artifacts/superagent-37b47d7d5caa`；启动 API → supervisor → dispatcher；重跑 `verify-running`。
- 迁移 journal 末项未变，无需反向 schema 变更；数据恢复使用备份集，不删除生产数据库。

## 未验证项

- 没有有效的 owner passkey 会话，因此未在真实登录状态下点击验证 Logo、深色主题按钮和“最后任务仓库”交互；这些行为由构建、类型检查、组件/路由单测与 CI 覆盖，不能替代真实 owner 浏览器验收。
- 首次启动 API 再次遇到 pnpm 安装产生的依赖文件权限不足（660/不可读）；已执行 `chmod -R a+rX` 后启动成功，最终制品内容哈希未变。
