# 阶段 2 验证记录

环境：Node.js `24.22.2`、pnpm `11.7.0`、隔离 PostgreSQL 16.x（`TEST_DATABASE_ADMIN_URL`）、
Playwright 1.56.1 Chromium + CDP 虚拟认证器。基线：
`main@4b6a6b9e738046bc9750053897aecfe22fc00e19`。所有集成测试创建并删除独立数据库，不使用 mock
作为真实链路证据。

| 命令 | 结果 |
| --- | --- |
| `pnpm check` | 通过：ESLint（仅 1 条既有 warning）、Prettier、全仓 typecheck、包内单元测试与脚本测试（Web 35、API 28、dispatcher 7、contracts 26、runtime-client 13、supervisor 153、脚本 66） |
| `pnpm build` | 通过：Web、API、dispatcher、supervisor 全部构建 |
| `pnpm test:integration` | 通过：db 68、API 181、dispatcher 128（1 skip）、supervisor 4，全部在真实 PostgreSQL |
| `node scripts/e2e-stage2.mjs` | 通过：见 `docs/evidence/org-collab/stage-2/`，19 张桌面/手机、浅色/深色 Before/After 截图与 `e2e-result.json` |
| 固定上游 runtime 回归 | 通过：应用前 0001..0032 跑 `pnpm exec vitest run tests/core-engine.spec.ts tests/bridge-control.spec.ts`（143）；应用 0033 后跑同两文件加 `tests/runtime-accounts.spec.ts`（151），含真实 Bridge→生产 Runtime→目标工单 Input，见 `attach-owner-runtime.txt` |
| `pnpm test:e2e`（阶段 1 回归，隔离数据库与本地回环） | 通过：首次绑定、五账号登录、Passkey 开启与登录、管理员解锁、会话撤销关闭 SSE、撤销后附件 401、登出与定向恢复等检查全部为 true |

## 新增/修改测试覆盖

`apps/api/test/integration/organizations.integration.test.ts`（8 项）：

1. 五个固定账号都看到同一个组织、5 名成员、未绑定时 `repository:null`，管理员/成员角色正确。
2. 未解锁管理员、普通成员绑定被 403；个人仓库被 422；已解锁管理员绑定组织仓库成功且原位复用
   同一仓库行，保留原有 `bridgeUrl`/凭据引用；重复绑定幂等；换另一个 GitHub 组织返回 409。
3. 五个账号的仓库列表包含同一个共享仓库 ID 和 `organizationId`；管理员个人仓库不进入成员列表，
   成员访问其运行态返回 404。
4. 团队动态空状态；只有公开投影；按 Issue 聚合、待审查优先、分页不重不漏。
5. 普通成员可在共享仓库发起「先讨论」；另一成员看不到该会话。
6. 另一账号读取私聊详情、消息、附件下载、任务控制、历史搜索、活动中心和 SSE 回放均被拒绝；
   已发布团队动态对该成员可见，但响应不含私聊标题/正文。
7. 普通成员与未解锁管理员的 Chat 403；已解锁管理员通过授权门（测试环境 chat agent 未配置时
   为 503，不再是 403）；普通成员读取 Superagent 设置 403。
8. 组织成员 seed 恰好 5 条，组织行恰好 1 条。

补充回归（复审修复）：

- 共享仓库内另一账号引用同一公开 Issue 时不会并入对方的导入会话；沿用同一账号自己的
  合并别名，消息与 clientMessageId 不跨 owner；导入唯一键已包含 owner。
- SSE 在会话/任务清理后仍按持久化 `owner_id` 隔离：另一成员重放不到原私人事件，原 owner
  仍可收到；仓库级广播只允许明确无 owner 的 `runtime.state_changed`。
- 普通成员访问部署身份仓库目录、入库、实例准备、检查命令、移除均 403；未解锁管理员同样
  403；解锁管理员可以正常使用并保留旧个人仓库归属。
- 同一组织绑定第二个仓库返回 409，组织页仍指向首个目标，数据库中只有一条共享行。
- 会话列表携带持久化 `checkState`（来自真实 `check_report` artifact）；待审但检查失败的
  任务在「我的任务」显示为「检查失败」并优先于「待审查」，通用 blocked/failed 不被改写。
- 团队动态行支持 `?view=organization&activity=<uuid>` 深链接；未知 ID 404；登录后恢复、
  刷新保留。
- 0026 在存在绑定/发布行时拒绝回退；按停写、备份、导出、授权清退后成功，逆序 0027 后
  重新迁移恢复。

第二轮复审回归（dispatcher 与边界）：

- 共享仓库 `ticket.imported` 无已确认 owner 时跳过；两名成员各自的同 Issue 导入会话、
  任务与 ticket 均不被改动。带 `ownerId` 且为组织成员的事件只关联该 owner 的任务，
  重复 ticket 只给该 owner 排队暂停；个人仓库导入语义不变。
- 移除旧共享目标后可绑定新目标；恢复旧仓库因会出现第二个共享目标被 409 拒绝，活动目标
  仍只有新仓库。
- 通知投递在去重锁等待和 Service Worker 异步显示两个边界上，退出/换号后均返回
  `stale-owner`，迟到的通知被关闭；重新登录后可正常投递。
- 从设置/任务地址显式换号后回到 `/`「我的任务」，旧账号查询串不保留；匿名打开合法深链接
  首次登录仍恢复目标。
- 回退测试按手册实际顺序：先检查 0027 重复导入前置条件（拒绝时绑定/发布数据仍在），
  再授权清退 0026 数据，然后 0027 → 0026；阶段 1 停点保留 0025。回退命令块用
  `set -euo pipefail` + `&&`，0027 失败不会继续 0026。

第十一轮复审回归（首次绑定用户路径）：

- 团队页区分待启动与已绑定：首次绑定返回待定仓库时保留目标、显示“待启动共享仓库”和
  “打开仓库管理”，不再清空输入或误报成功；再次绑定确认后才显示已绑定。待定目标写入
  sessionStorage，去仓库管理再返回时自动带回。
- 浏览器回归在当前构建上从空库执行：首次绑定 → 待定、成员 `/api/v1/repositories` 看不到；
  通过仓库页正常“唤醒实例”入口启动（测试用 fake supervisor/Bridge）→ 返回团队页第二次
  绑定确认 → 五账号看到同一仓库 ID。20 张截图，`run-20261204T121815`。

第十轮复审回归（真实 Bridge 持久化、仓库凭据、新建待绑定）：

- 生产 Runtime 的 Bridge host 回调改为调用持久化 setter；真实 Bridge `POST /bridge/v1/mode`
  成功后先写 Store KV 再确认。回归用真实 Bridge 调 `/mode`、停止实例、用同一 Store 重启，
  不发送任何共享业务投递，验证跨账号旧个人标记 Trigger 不新增 Input，同账号仍新增。
- 组织绑定改用 `resolveBridgeCredentials` 的仓库级凭据（与全局 `BRIDGE_TOKEN` 不同），
  API 回归用仓库专用 token 断言 `/mode` 调用；解析/连接/确认失败均 409 且不绑定。
- 尚无仓库行的首次绑定创建 `provisioning` 且 `organizationId=null` 的待绑定行，成员访问
  不生效；真实 Runtime 就绪后再次绑定才确认模式并开放。API 回归覆盖待绑定与确认后放行。

第九轮复审回归（启动/绑定接入与重启恢复）：

- Runtime 启动时从 Store KV `shared-repository`（或 `MOYU_SHARED_REPOSITORY=1`）恢复共享模式，
  在 Bridge/后台工作开始前生效；`setSharedRepositoryMode(true)` 同时持久化。生产 Runtime
  回归预置持久化标志、不发送任何共享投递，直接验证旧个人标记 Trigger 被拒绝，并验证同账号
  操作仍新增 Input。
- 组织原位绑定在更新数据库前调用 Runtime `POST /bridge/v1/mode` 确认并 latch 共享模式；
  无法连接或未确认时 409，组织绑定回滚、共享访问保持关闭。API 集成回归覆盖成功确认与
  离线拒绝。
- Bridge 的 latch 移到准入/唯一性/仓库校验之后，被拒绝的投递不再改变进程模式。

第八轮复审回归（模式切换与旧 Bridge 兼容）：

- Runtime 共享模式改为实例级永久 latch：首个 `sharedRepository=true` 投递（或部署调用
  `Runtime.setSharedRepositoryMode(true)`）后，旧 Trigger 的 `meta.sharedRepository=false`
  不再跳过 owner 检查。真实 Bridge→Runtime 回归验证：个人仓库续写先成功新增 Input，
  随后共享请求把实例置为共享，携带旧个人标记的 queued Trigger 不再新增 Input。
- dispatcher 只对共享仓库发送 `sharedRepository=true`；个人仓库省略字段，dispatcher 回归
  断言个人投递体不含该键，旧 strict Bridge 合同仍可接收普通个人消息。
- 交接手册把“先 latched 共享模式再开放成员访问”列为原位绑定前置。

第六轮复审回归（待解析回执与个人仓库续写）：

- runtime 回执若只命中 `task_links.routing_target_ticket_id`，先用该 ticket 查找目标 task 并
  核对源/目标会话 owner；目标尚未投影或 owner 不一致时 409，且不写消息、不发事件；同一
  owner 的目标投影出现后回执成功。回归覆盖“回执先于目标解析”、跨账号拒绝和同账号成功。
- Bridge 定向收件区分实例：共享实例（`sharedRepository=true`）拒绝非 workspace/不同 actor；
  旧单 owner 实例（false/省略）保留 GitHub 工单续写。Bridge 契约回归同时覆盖两种实例。
- 固定上游日志补齐应用前 0001..0032 的 143 项契约测试与应用后 0001..0033 的 151 项测试，
  含真实 Bridge→生产 Runtime：个人仓库 `sharedRepository=false` 的目标 GitHub 工单新增
  Input，共享实例跨账号目标 403 且 Input 不变；并记录全量 patch 应用和 typecheck。
- 头像换号先断言旧的非空头像是已加载图片（`complete && naturalWidth > 0`），再在换号后断言
  同选择器消失。

第四轮复审回归（runtime 挂载与转交结果）：

- 固定上游补丁 `0033-attach-owner-guard.patch` 覆盖共享实例的真实写入入口：`Engine.attach`
  在目标 input/订阅/唤醒前调用 `authorizeAttach`；普通 intake 在订阅扇出和唤醒前调用
  `authorizeTicket`；stop 决定在结束工单前也调用它；Bridge 的 `targetTicketId` 定向收件在
  `receive` 前校验目标 origin actor，非 workspace origin 暂关闭。跨账号或无法确认时拒绝且不落
  输入/订阅/停止，同账号保持可用。真实 Runtime 装配回归 `tests/runtime-accounts.spec.ts`
  覆盖同仓两账号的收件 fanout 与 stop，`tests/bridge-control.spec.ts` 覆盖定向收件拒绝；
  `core-engine` 覆盖 attach。证据 `attach-owner-runtime.txt` 先记录 0001..0032 的基线
  143 项契约测试，再记录 0001..0033 全量应用、typecheck 与 150 项上游测试。
- 转交决定把未解析目标放在不暴露的 `task_links.routing_target_ticket_id`（0028）。直接拒绝、
  迟到目标、已有旧投影三种情况都会清除 `targetTicketId`/`targetTaskId`/`targetTitle`/
  `reason.values.ticket` 并把结果改为 `not_accepted`；后续 runtime 回执 409、routed 通知因
  owner 不一致不发送，目标任务不被改写。
- Chat 写接口验收：普通成员、未解锁管理员 `POST /chat/messages` 均 403；解锁管理员写入后
  用 `GET /chat/messages` 读回。随后从锁定的 Chat 入口发起真实 WebAuthn 解锁并在认证器
  提示中取消；headless Chromium 没有可点击的浏览器认证弹窗，因此让本次
  `navigator.credentials.get` 以 `NotAllowedError` 拒绝（与用户取消相同），页面留在当前
  Work/My Tasks、不出现已解锁 Chat 页签。管理员 Chat 使用非空
  avatar hash 截图；换号后直接断言 `img[alt="我的头像"]` 不存在且无 Chat 残留。替身范围：
  E2E 的 Chat 后端为本地 Unix socket 替身，返回预置就绪消息、回显写入并提供 avatar 图片；
  它验证 API 代理、权限、页面渲染与换号隔离，不验证真实 Chat 后端、头像上传或消息持久化。

第三轮复审回归（归属证明与并发边界）：

- 共享仓库导入不再把事件自报的 `ownerId/actorOwnerId` 或成员资格当归属证明；有效成员、
  已停用 owner、非法 UUID 三种自报都被跳过，两个成员的会话/任务/ticket 不变，后续
  `ticket.imported` 仍能处理，且只更新服务端已有 ticket 关联的任务。
- 跨账号工单转交：源账号决定结果不包含目标标题/任务/会话/仓库 ID，只记录通用失败；
  即使手工把旧决定改回 pending，handoff 也因 owner 不一致拒绝，不产生 admission。
- 恢复旧仓库与绑定新仓库并发时按组织 → 仓库统一锁顺序串行化；两个并发请求只有一个
  200，另一个 409，活动共享目标只有一条。
- 换号清理同时关闭旧版 `moyu:<eventId>` 持久通知，不误关其他 owner 的新格式通知；
  页内诊断只保留 id/tag/via，不再保存标题和正文。
- 换号 E2E 在退出后的当前页面断言地址已清空，再用就地表单登录；匿名深链接首次登录
  恢复测试保留。

`packages/db` 测试同步更新：迁移表清单包含三个新表；0025 回退测试先逆序回退 0026 再回退 0025，
并验证重新迁移恢复。

## 浏览器验收（`e2e-result.json`）

- 管理员首次绑定 Passkey；未解锁时 Chat 入口带锁；团队动态显示「等待管理员绑定仓库」；
  点击解锁按钮完成 WebAuthn 后出现绑定表单。
- 已解锁管理员绑定 `acme/widgets`；接口回读共享仓库行、`organizationId` 与 GitHub 组织数字 ID。
- 管理员进入 Chat，聊天机器人返回就绪消息；另开未解锁管理员会话调用 Chat API 返回 403。
- 普通成员登录进入「我的任务」，无 Chat 页签；Chat 与绑定接口 403。
- 五个账号逐个登录，均看到同一个共享仓库 ID；四个普通成员无 Chat 页签，管理员保留。
- 普通成员发起私人讨论成功；另一个普通成员读详情 404、历史搜索为空。
- 发布投影写入后，普通成员与深色主题页面都能看到该 Issue/PR 行，页面文本不含私人讨论内容。
- 团队动态行有站内深链接：未登录打开地址、登录后恢复并高亮目标行、刷新保留位置。
- 同一浏览器从已解锁管理员点「换号」登录普通成员：Chat 页签与管理员聊天内容均不残留，地址回到 `/`，旧设置/任务查询串被清除。
- 手机 390×844 浅色/深色：我的任务页、打开导航抽屉后的当前账号与「换号」；深色 Before/After 为同一管理员账号与场景。
- Before 使用阶段 1 基线的真实构建和独立数据库；桌面浅色/深色与手机浅色均抓取同一账号、
  同一视口、同一主题的界面。

## 证据位置

- 截图与运行 JSON：`docs/evidence/org-collab/stage-2/run-<timestamp>/`。
- 本轮运行：以 `docs/evidence/org-collab/stage-2/README.md` 链接的目录为准。

## 未验证项

- 真实设备（硬件安全密钥/平台 Passkey）仍需所有者在最终 HTTPS 域名补验；自动化只使用
  Playwright + CDP 虚拟认证器。
- 正式目标仓库、GitHub App 安装身份与真实组织绑定属于阶段 3 前置条件；本阶段用受控 `gh` 脚本
  验证数字 ID、组织类型、个人仓库拒绝和数字 ID 冲突路径。
- 生产 `AUTH_ACCOUNTS_ENABLED` 保持默认关闭，未在生产部署开启五账号入口；本阶段只在隔离环境
  验证。
- 机器人创建 Issue/PR 的真实闭环仍由阶段 3 实现；团队动态的公开投影由阶段 3 写入，本阶段验证
  展示契约、排序、空状态和隔离。
