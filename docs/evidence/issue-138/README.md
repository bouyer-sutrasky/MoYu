# Issue #138：Work 会话菜单位置、仓库副本身份切换与共享仓库绑定预检（2026-12-08）

本记录只写实际执行、实际观察和仍未满足项。三项改动对应同一 Issue：

1. Work 会话的 `⋯` 操作菜单移到左侧会话行右端；
2. `runGit()` 的 setpriv 分支补上 `git`，覆盖首次克隆和已有副本更新；
3. 共享仓库绑定时在停止旧实例前预检 GitHub App broker 配置。

## 修订

| 阶段 | 修订 | 说明 |
| --- | --- | --- |
| Before | `b40bf03ffe21f5437b7c8cf05fc8b72ca516e928` | `main`，Issue #137 合并后的基线 |
| After | `c5d426ad9cbacee750464ca1d6af56537130029d` | PR #139 修订后的实现提交（截图取自该树；其后的 `0ddb2b2` 只追加 API 测试断言，未改 UI） |

Before 采集目录为 `before-20261208T150623Z`，After 采集目录为
`after-20261208T173324Z`。Before 修订 `b40bf03` 未变，仍可直接对照。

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
M5B_PHASE=after M5B_REVISION=c5d426ad9cbacee750464ca1d6af56537130029d \
  node scripts/e2e-issue-138.mjs
bash scripts/m5b/matrix/stack.sh down
```

`scripts/e2e-issue-138.mjs` 只通过真实 API 创建两个 `discuss` 会话并截图；不写数据库、
不伪造菜单状态。每次运行都读取 `checks.json` 中的真实 DOM 测量值。

## 结果

| 检查 | Before（b40bf03） | After（c5d426a） |
| --- | --- | --- |
| 会话行内的菜单触发按钮 | 0 | 1（每行对应一个任务） |
| 会话标题区的菜单触发按钮 | 1 | 0 |
| 触发按钮到行右边缘距离 | 不适用（不在行内） | 4px |
| 菜单打开位置 | 标题区右侧（desktop `x≈913`） | 会话行右端（desktop `x≈27`） |
| 菜单完整落在视口内 | 是 | 是 |
| 菜单项 | 查看任务详情 / 标记完成 / 重新打开 | 同左 |
| 非当前会话行菜单打开详情 | 不适用 | 选中该行会话并打开其详情 |
| 菜单中心点命中的元素 | 不适用 | 菜单项自身（4 个视口/主题组合全部命中） |
| 手机端真实点击菜单项后操作对应会话 | 不适用 | 是：`otherMenuHitTest=true`、`detailsForOtherRow=true` |
| 打开后焦点落点 | 不适用 | 首个可用 `menuitem` |
| Escape 后焦点归还 `⋯` | 不适用 | `data-testid=task-actions-menu`，`aria-expanded=false` |
| 视口/主题 | 1440×900、390×844；浅色、深色 | 同左 |

手机端层级修订：菜单原本 `z-index: 30`，与手机侧栏遮罩同层且低于侧栏抽屉（40），
菜单被抽屉覆盖、点击被拦截；现在行内菜单使用 `menuPortaled` 的 `z-index: 45`，
高于抽屉（40）与遮罩（30），仍低于模态对话框（50）。`checks.json` 的
`menuHitTest` 用 `elementFromPoint` 断言菜单中心点命中的是菜单项本身，而不是几何
上没有重叠就判定通过。

截图：

- Before：`before-session-row-{desktop,mobile}-{light,dark}.png`（行内无 `⋯`）、
  `before-header-menu-open-{desktop,mobile}-{light,dark}.png`（基线菜单位置）。
- After：`after-session-row-{desktop,mobile}-{light,dark}.png`（行右端 `⋯`）、
  `after-row-menu-open-{desktop,mobile}-{light,dark}.png`（行锚定菜单，含手机端浮于
  抽屉之上）、`after-row-menu-details-{desktop,mobile}-{light,dark}.png`（对非当前行
  真实点击菜单项后打开详情）。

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
pnpm --filter @moyu/supervisor exec vitest run test/shared-switch.test.ts
                                            通过（真实 socket 连通性预检）
pnpm test:integration                       通过（db 81、api 311、dispatcher 134、
                                            supervisor 4；1 个既有 skip）
```

`git-cache` 新增测试用伪 `setpriv` 脚本执行真实 `git`，断言身份切换分支的每个子进程
命令都是 `setpriv … -- git <args>`，并实际覆盖首次 `clone` 与后续 `fetch`。
`provision` 新增测试断言 broker 配置缺失时预检以
`shared_binding_preflight_failed`/409 拒绝，配置有效时通过，并覆盖“socket 文件仍在、
broker 已退出”的残留场景：预检实际拨号连接，因此该场景在停止旧实例前就失败。
`shared-switch.test.ts` 用真实进程与真实残留 socket 断言 `switchGithubCredentials`
拒绝时不产生任何实例状态更新、旧进程仍存活。`server-wake` 断言 Supervisor 暴露
只读 `/github/preflight` 并原样返回该结构化错误码。

API 集成测试覆盖三条绑定路径：预检失败时数据库不写入 `organization_id` 或
`pending_organization_id`、且 Supervisor 从未收到 `github/switch`；切换被挂起期间并发
成员读取仍看不到该仓库（列表不返回、运行时接口 404），确认后才写入
`organization_id`；握手始终不确认时绑定返回 409、两个列都为空、成员访问保持关闭。
`0041` 迁移新增 `repositories.pending_organization_id`，成员访问只由
`organization_id` 推导，因此切换全程（含失败回滚）都不会提前开放。三条路径都额外断言
bridge 的 `/bridge/v1/mode` 从未被调用，即旧 Runtime 在拒绝、挂起和未确认三种情况下都
保留个人模式，而不是依赖数据库回滚恢复。

`0042` 迁移新增 `pending_binding_token` / `pending_binding_started_at`，把待确认状态绑到
一次具体的绑定尝试上：

- 同一仓库同一时间只允许一次有效切换；重复提交在组织锁内看到仍在有效期的标记后返回
  409，不会启动第二次切换（`allows one switch per repository and never undoes a confirmed
  binding` 断言 `github/switch` 只被调用一次）。
- 确认和回滚只在 `pending_binding_token` 仍属于本次尝试时更新；随后失败的重复请求无法
  撤销已经确认的绑定。
- 旧仓库恢复流程与绑定确认都在同一组织锁下同时校验 `organization_id` 与
  `pending_organization_id`；回归用例挂起新仓库握手时恢复旧仓库会被拒绝，最终断言组织
  最多暴露一个共享仓库（`refuses to restore an old shared target while a new binding is
  in flight`）。
- 过期占用不再永久挡住组织：只有未过期的待确认标记才算目标。`SHARED_BINDING_CLAIM_TTL_MS`
  （默认 600000，且配置校验要求大于凭据确认超时 + 180000）到期后，管理员可以在原仓库无法
  重新绑定/通过预检时恢复旧仓库或绑定替代仓库，过期标记在组织锁内被清除
  （`releases an expired pending occupancy when the old target cannot be rebound`、
  `lets a replacement repository take over an expired pending occupancy`）；未过期的标记
  仍然阻止第二个目标（`keeps an unexpired pending occupancy blocking a second target`）。
- 被接管的旧请求不能继续操作 Runtime：切换请求携带本次 `bindingToken`，Supervisor 在锁内
  校验并拒绝过期尝试；切换前与共享模式确认前各有一次 `pending_binding_token` 归属心跳。
  用例分别覆盖 Supervisor 拒绝旧切换（`refuses a superseded attempt before it can switch
  the instance`）与旧切换被接受后心跳阻止写入共享模式
  （`stops a superseded attempt from writing shared mode after its switch`），并断言接管者
  的 `organization_id` 未被改动。
- 续期与清理对同一条记录互斥：续期先取仓库行锁、再用数据库语句时间判断 TTL，因此排队等锁
  期间过期的续期不会用等待前的时间成功；清理在 `FOR UPDATE` 行锁内按仓库与组织标记直接清空，
  不再用毫秒截断的时间戳做等值比较（PostgreSQL 保留微秒）。确定性用例
  `cannot renew an expired claim and never clears a renewed one`（过期续期失败、清理与
  等待中的续期互斥、活跃占用拒绝清理）、
  `fails a renewal that waited past the claim deadline`（显式行锁屏障：有效期内发起续期，
  等锁期间过期，释放后返回 false）与
  `pauses a restore cleanup while the old attempt renews and refuses that renewal`（清理
  持锁期间旧请求续期被拒、未写共享模式、未再切换实例，恢复后组织只有一个共享目标）。
- 升级遗留的不完整占用（`0041` 有 `pending_organization_id`、`0042` 的 token/时间戳为空）
  会被真正清空而不是「已释放但仍占用」；最终确认也按同一规则处理。用例
  `releases an incomplete pending occupancy left by the 0041 upgrade`：替代仓库完成确认，
  旧占用三列为空，组织只剩一个目标；`refuses the switch when the first renewal is already
  expired` 用触发器让认领即过期，断言旧请求不再发出 `github/switch` 或 `/bridge/v1/mode`。

## 未验证项与限制

- 截图来自隔离矩阵栈（真实 API/浏览器，`discuss` 会话、本地 provider），不是生产
  站点或生产数据。
- 本机没有可用的 GitHub App broker（无独立 broker uid、socket、私钥与 App
  installation），因此没有执行真实的组织共享仓库绑定闭环；Issue 第 3 项的验收由
  Supervisor 预检（含真实 socket 连通性）、结构错误码测试和 API 集成测试覆盖。
  生产绑定仍需在补齐 `GITHUB_APP_BROKER_*` 后由管理员按 `docs/M6-C-RUNBOOK.md`
  重试，本轮仍未真实验证 broker 签发 token 的端到端路径。
- 浏览器证据使用 headless Chromium；未使用真实设备，也没有把自动化结果表述为真机
  验收。
