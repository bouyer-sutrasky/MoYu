# Issue #138：Work 会话菜单位置、仓库副本身份切换与共享仓库绑定预检（2026-12-08）

本记录只写实际执行、实际观察和仍未满足项。三项改动对应同一 Issue：

1. Work 会话的 `⋯` 操作菜单移到左侧会话行右端；
2. `runGit()` 的 setpriv 分支补上 `git`，覆盖首次克隆和已有副本更新；
3. 共享仓库绑定时在停止旧实例前预检 GitHub App broker 配置。

## 修订

| 阶段 | 修订 | 说明 |
| --- | --- | --- |
| Before | `b40bf03ffe21f5437b7c8cf05fc8b72ca516e928` | `main`，Issue #137 合并后的基线 |
| After | `fe7e0b7bfcb5626f3c67027d1573b1d66365b008` | 本 Issue 的实现提交（证据随后以文档提交追加） |

## 隔离验收栈

使用仓库既有的 M5-B 隔离矩阵栈（专用 `m5bmatrix` 身份、独立 PostgreSQL、独立
runtime/profile、真实 API 与真实 Chromium），不使用生产数据库或生产 profile。

```bash
# Before
cd /root/src/work-menu-before   # b40bf03 的独立 worktree
pnpm install --frozen-lockfile && pnpm build
M5B_MATRIX_ROOT=/root/src/work-menu-before \
M5B_MATRIX_UPSTREAM_BUILD=/root/src/upstream/m5b-admission-build21 \
M5B_MATRIX_PG_PORT=55435 bash scripts/m5b/matrix/stack.sh up
M5B_PHASE=before M5B_REVISION=b40bf03ffe21f5437b7c8cf05fc8b72ca516e928 \
  node scripts/e2e-issue-138.mjs

# After
cd /root/src/work-menu-git-clone-b4f8496331c3
pnpm build
M5B_MATRIX_UPSTREAM_BUILD=/root/src/upstream/m5b-admission-build21 \
M5B_MATRIX_PG_PORT=55435 bash scripts/m5b/matrix/stack.sh up
M5B_PHASE=after M5B_REVISION=fe7e0b7bfcb5626f3c67027d1573b1d66365b008 \
  node scripts/e2e-issue-138.mjs
bash scripts/m5b/matrix/stack.sh down
```

`scripts/e2e-issue-138.mjs` 只通过真实 API 创建两个 `discuss` 会话并截图；不写数据库、
不伪造菜单状态。每次运行都读取 `checks.json` 中的真实 DOM 测量值。

## 结果

| 检查 | Before（b40bf03） | After（fe7e0b7） |
| --- | --- | --- |
| 会话行内的菜单触发按钮 | 0 | 1（每行对应一个任务） |
| 会话标题区的菜单触发按钮 | 1 | 0 |
| 触发按钮到行右边缘距离 | 不适用（不在行内） | 4px |
| 菜单打开位置 | 标题区右侧（desktop `x≈913`） | 会话行右端（desktop `x≈27`） |
| 菜单完整落在视口内 | 是 | 是 |
| 菜单项 | 查看任务详情 / 标记完成 / 重新打开 | 同左 |
| 非当前会话行菜单打开详情 | 不适用 | 选中该行会话并打开其详情 |
| 视口/主题 | 1440×900、390×844；浅色、深色 | 同左 |

截图：

- Before：`before-session-row-{desktop,mobile}-{light,dark}.png`（行内无 `⋯`）、
  `before-header-menu-open-{desktop,mobile}-{light,dark}.png`（基线菜单位置）。
- After：`after-session-row-{desktop,mobile}-{light,dark}.png`（行右端 `⋯`）、
  `after-row-menu-open-{desktop,mobile}-{light,dark}.png`（行锚定菜单）、
  `after-row-menu-details-desktop-{light,dark}.png`（对非当前行打开详情）。

## 代码检查

```text
pnpm lint                                   通过（仅有既存的 dispatcher warning）
pnpm format:check                           通过
pnpm --filter @moyu/web typecheck           通过
pnpm --filter @moyu/supervisor typecheck    通过
pnpm --filter @moyu/api typecheck           通过
pnpm test                                   通过（74 个 node:test 子测试 + 各包 vitest）
pnpm --filter @moyu/supervisor exec vitest run test/git-cache.test.ts test/provision.test.ts test/server-wake.test.ts
                                            通过（26 个测试）
TEST_DATABASE_ADMIN_URL=postgres://moyu@127.0.0.1:55434/postgres \
  pnpm --filter @moyu/api exec vitest run test/integration/organizations.integration.test.ts
                                            通过（11 个测试）
```

`git-cache` 新增测试用伪 `setpriv` 脚本执行真实 `git`，断言身份切换分支的每个子进程
命令都是 `setpriv … -- git <args>`，并实际覆盖首次 `clone` 与后续 `fetch`。
`provision` 新增测试断言 broker 配置缺失时预检以
`shared_binding_preflight_failed`/409 拒绝，且配置有效时通过。`server-wake` 断言
Supervisor 原样返回该结构化错误码；API 集成测试断言该失败不会把仓库留在组织关联下，
响应明确说明原实例未被停止。

## 未验证项与限制

- 截图来自隔离矩阵栈（真实 API/浏览器，`discuss` 会话、本地 provider），不是生产
  站点或生产数据。
- 本机没有可用的 GitHub App broker（无独立 broker uid、socket、私钥与 App
  installation），因此没有执行真实的组织共享仓库绑定闭环；Issue 第 3 项的验收由
  Supervisor 预检测试、结构错误码测试和 API 集成测试覆盖。生产绑定仍需在补齐
  `GITHUB_APP_BROKER_*` 后由管理员按 `docs/M6-C-RUNBOOK.md` 重试。
- 浏览器证据使用 headless Chromium；未使用真实设备，也没有把自动化结果表述为真机
  验收。
