# MoYu M6-C 发布记录（2026-12-01）

运行 ID：`M6C-DEPLOY-37B47D7-20261201T0808Z`

## 结论

- PR [#106](https://github.com/bouyer-sutrasky/MoYu/pull/106) 已合并到 `main`，合并提交为 `37b47d7d5caa0003c94c9246398cc92bcc553fe4`，两项必需检查通过。
- 生产 `https://moyu.sutrasky.com` 已从 `b6c2efab08e2703cc8e974dda7ff872db3122612` 切换到 `37b47d7d5caa0003c94c9246398cc92bcc553fe4`。
- 三个 M6-C 服务均运行在新 release；`verify-running` 三条 `OK`，本机与公网 `/readyz` 均为 200。
- 新插件制品为 `/opt/moyu-m6c/artifacts/superagent-37b47d7d5caa`，`lib/index.js` SHA-256 为 `ff46314942f216139632ba97aac82a6bbbcd78fd6a3abf6686cbc24c293f711a`。dispatcher 日志确认两个在线 runtime 握手均为 `pauseRecheckSupported: true`，`panel/settings`、`panel/state`、`deployment` 回读均为 200。

## 发布对象

| 项 | 值 |
| --- | --- |
| 旧 release | `/opt/moyu-m6c/releases/b6c2efab08e2`（`b6c2efab08e2703cc8e974dda7ff872db3122612`） |
| 新 release | `/opt/moyu-m6c/releases/37b47d7d5caa`（`37b47d7d5caa0003c94c9246398cc92bcc553fe4`） |
| release tree | `f5198ab9e9f19face41e0c3c62636b3f4be9b2fd` |
| 新插件 | `/opt/moyu-m6c/artifacts/superagent-37b47d7d5caa` |
| 插件入口 SHA-256 | `ff46314942f216139632ba97aac82a6bbbcd78fd6a3abf6686cbc24c293f711a` |
| API 制品 SHA-256 | `0328c27c99f3540aacda29771d6038d0c81a5083d774b15a65c13ba5dd34e685` |
| supervisor 制品 SHA-256 | `17e8bf0360d7d6a9683f7359929505b077e9725566ddbc50655e6acdf0e05186` |
| dispatcher 制品 SHA-256 | `21fdafc1628b02ab5df8a5fdb2ce464f96037c90506ca3353036d8f1eec1fd28` |
| Web `index.html` SHA-256 | `b9a215c3305a4dc549d6ac631fa4a1289b39c502b16ff40dd966ca6a8ba630e8` |
| 数据库迁移 | `moyu_m6c` ledger 25 行，journal 末项 `0024_deletion_operation_id` |

## 发布步骤与结果

1. 在候选目录中构建平台产物；构建使用 Node `24.22.2`、pnpm `11.7.0`，`pnpm build` exit 0。
2. 用固定上游 `dsh-superagent-prototype@6337fc8` 和 32 个有序补丁构建插件，`pnpm typecheck` 与 `pnpm build` 均 exit 0。
3. 生成 `release-manifest.json`，`gitHead`/`gitTree` 与 `main` 一致，source `dirty=false`。
4. 停止 dispatcher → supervisor → API，确认无 runtime Bridge 端口残留。
5. 使用 `scripts/m6c/backup.mjs` 生成一致备份，8 个 part 全部按 manifest 重算 SHA-256 通过：`/root/m6c-backups/M6C-DEPLOY-37B47D7-20261201T0808Z/backup`。
6. 运行数据库迁移入口；ledger 保持 25 行，无新迁移，exit 0。
7. 原子切换 `current` 到新 release，并把六个 profile 的 `node_modules/dsh-superagent` 链接切到新插件。
8. 按 API → supervisor → dispatcher 启动；API `readyz`、supervisor `health`、公网 `readyz` 均为 200。
9. 执行 `verify-running.mjs`：api / supervisor / dispatcher 三条均 `OK`。
10. 回读线上首页：服务端 `index.html` 哈希与本地制品一致，`assets/index-D1uxJ4c2.js` 与 `assets/index-BdfWWlq8.css` 均返回 HTTP 200。
11. 回读 m6c-3 的 runtime 面板：`state`、`settings`、`sources`、`deployment` 均 200；dispatcher 日志显示 `pauseRecheckSupported: true`。

## 兼容性结论

- 插件 `package.json` 与旧制品逐字节相同（`d428e669...`），依赖图未变；`upstream.lock.json` 哈希未变，仍是 `@deepseek-ai/dsh@0.2.1-rc.2` + superagent `6337fc8`。
- 与旧制品相比新增 `0031-host-restart-stop-proof.patch`、`0032-pause-recheck.patch`；新平台 dispatcher 已具备 `pauseRecheck` 的请求、绑定校验和租约释放路径。
- 真实 runtime 握手和面板读取证明新插件可被 host 加载；这不是全量行为验收。

## 备份与回滚

- 备份集：`/root/m6c-backups/M6C-DEPLOY-37B47D7-20261201T0808Z/backup`，包含 PostgreSQL dump、6 个 SQLite 备份、DSH state 和 worktrees。
- 旧 release 保持不可变：`/opt/moyu-m6c/releases/b6c2efab08e2`。
- 回滚顺序：停 dispatcher → supervisor → API；把 `current` 指回旧 release；把六个 profile 的插件链接指回 `/opt/moyu-m6c/artifacts/superagent-e6470da10319`；启动 API → supervisor → dispatcher；重新执行 `verify-running`。
- 新旧 release 的迁移 journal 末项相同（25 行），无需反向 schema 变更；若需要恢复数据，按 runbook 使用备份集恢复，不删除生产数据库。

## 未验证项与已知现场状态

- **未在本窗口执行真实任务 / 暂停恢复的端到端验收**：当前环境没有有效的所有者 passkey 会话，无法在不触碰 owner 凭据的前提下建立浏览器登录。已将“真实任务、stop/resume、设置写入”列为后续 owner 会话验收项。
- **未用真实设备重新登记 passkey**：生产 RP ID 和 owner 凭据未被修改。
- 发布前已存在 `m6c-a`（`ec7a0885...`）`fault` 状态，以及一条 2026-11-16 创建的 `pending` delivery；两者在发布前基线中即存在，不是本次切换引入，未在本次发布中清理。
- 首次启动 API 时，pnpm store 中的 `drizzle-orm` 等文件未被 `moyu-m6c` 读取（root/组权限 660）。已对候选 release 和插件依赖执行 `chmod -R a+rX`，随后 API 启动并完成上述验证；因此最终制品内容哈希未变，但权限元数据在首次启动后修正。

## 证据文件

- `verify-running.txt`：三服务实际 PID / cwd / 制品哈希与健康回读
- `release-manifest.json`：完整 release 清单与所有制品哈希
- `manifest-summary.json`：关键字段摘要
- `backup-manifest.json`：备份集 8 个 part 及哈希
- `public-readyz.json`、`public-index.html`：公网健康与首页制品
- `panel-state.json`、`panel-sources.json`、`panel-readback.json`、`deployment.json`：runtime 面板回读
- `dispatcher-witness.txt`：`pauseRecheckSupported: true` 与 reconcile 日志
- `sha256sums.txt`：本目录文件校验和
