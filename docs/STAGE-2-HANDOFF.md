# 阶段 2 交接：组织工作台、私人数据隔离与管理员 Chat

起始基线：`main@4b6a6b9e738046bc9750053897aecfe22fc00e19`（2026-12-03，阶段 1 / PR #120）。
本阶段实现组织与仓库绑定、五账号共享同一仓库行和运行实例、按对象的私人数据隔离、团队动态的已发布数据契约、我的任务入口、桌面/手机账户入口，以及管理员专属 Chat/Superagent 入口。机器人创建 Issue/PR、团队合并和回滚仍由阶段 3–5 接续；正式目标仓库与生产部署不在本阶段派单范围。

## 交付物

| 项目 | 位置 |
| --- | --- |
| 数据库迁移与回退 | `0026_brief_ink`（组织/绑定/公开投影）、`0027_broken_naoko`（事件 owner、按 owner 的导入唯一键）、`0028_routing_target`（转交内部目标引用）及各自 rollback |
| 组织、成员、已发布动态 schema | `packages/db/src/schema/organizations.ts`、`packages/db/src/schema/organization-publications.ts` |
| 组织 seed 与查询 | `packages/db/src/organizations.ts`、`apps/api/src/cli/migrate-accounts.ts` |
| 绑定、团队动态、访问域 | `apps/api/src/domain/organizations.ts`、`apps/api/src/domain/repositories.ts` |
| 组织 API 与管理员 Chat 守卫 | `apps/api/src/routes/organizations.ts`、`apps/api/src/app.ts` |
| 共享契约 | `packages/contracts/src/organizations.ts`、`packages/contracts/src/repositories.ts` |
| 我的任务、团队动态、账户入口 | `apps/web/src/shell/MyTasksPage.tsx`、`TeamActivityPage.tsx`、`Sidebar.tsx`、`WorkspaceShell.tsx` |
| 契约与验收 | `docs/API-CONTRACTS.md`、`apps/api/test/integration/organizations.integration.test.ts` |
| 视觉证据 | `docs/evidence/org-collab/stage-2/` |

## 组织、成员与仓库绑定

- 迁移新增 `organizations`、`organization_members`、`organization_publications`，并在
  `repositories` 增加可空 `organization_id`。个人仓库保持 `organization_id=null`，仍只由
  `owner_id` 授权；共享仓库使用同一行、同一实例和同一执行名额。
- `auth:migrate` 和 API 启动时的可重复 seed 创建固定组织 `back in panheadGG`，把当时存在且有
  登录名的账号加入成员；重复执行不重复、不降级管理员角色。空库先 `db:migrate`、再
  `auth:migrate`。
- 绑定接口只接受已解锁管理员：`POST /api/v1/organizations/:id/repository {fullName}`。服务端用
  专用 GitHub 账号读取仓库，要求 owner 是 GitHub 组织；首次绑定保存组织 login 与**数字 ID**，
  后续绑定必须匹配同一数字 ID（登录名改名不能重定向共享仓库）。同名仓库行原位复用，不新建
  第二行或第二个实例；个人仓库、非组织仓库、已绑定其它组织、数字 ID 不一致或**同一组织已有
  另一个共享目标**均返回 422/409，组织页目标不会被悄悄留在旧仓库。
- 未绑定时组织读接口返回 `repository:null`，界面显示「等待管理员绑定仓库」；成员仍能访问旧
  个人仓库，旧个人范围不变。

## 服务端访问边界

所有判断在服务端逐请求执行；浏览器隐藏只作 UX。

| 操作 | 授权条件 |
| --- | --- |
| 读取组织、团队动态 | 当前账号是组织成员；非成员得到 404 |
| 读取/使用仓库、运行控制、分支/模型、搜索、清理候选 | `repositories.owner_id=当前账号`，或当前账号是 `organization_id` 的有效成员 |
| 会话、消息、附件上传/下载/撤销、任务控制、偏好、通知/活动、清理运行 | 对象 owner 必须是当前账号；涉及仓库时再校验仓库可访问 |
| 团队动态 | 只读 `organization_publications` 的已发布字段，按 Issue 聚合；不 join 会话/消息/附件/任务 |
| 管理员绑定、Superagent 管理、部署身份仓库目录/入库/实例准备/检查命令/移除 | `role=admin` 且当前 session 已用管理员 Passkey 解锁；普通成员返回 403 |
| `/api/v1/chat/*` 全部读写 | 同上；未解锁或普通成员在触达 chat-agent 前 403 |
| SSE 实时与回放 | 事件创建时持久化 `owner_id`；仅发送当前账号自己的事件。会话/任务被清理后外键置空但 owner 仍在，不会变成仓库广播；只有明确仓库级、无 owner 的 `runtime.state_changed` 等事件按仓库可访问性共享 |

跨账号使用已知 UUID 访问详情、消息、附件、搜索、任务控制与 SSE 回放均返回与不存在相同的
404/空结果。普通成员仍可在共享仓库的 Work 发起「先讨论」，讨论数据按 owner 隔离。

## 桌面/手机入口与状态

- 常规登录进入「我的任务」：顶部依次展示待补充、检查失败、有冲突、待审查；排队、执行中、
  停止中归入最近任务。每行显示仓库、标题、状态与更新时间，可打开会话。
- 侧栏（桌面）和导航抽屉（手机）显示当前账号与「换号」；换号登出后回到登录页。旧 Chat 链接
  回到 Work。普通成员没有 Chat 与 Superagent 管理入口；管理员看到带锁入口，点击后触发
  Passkey 解锁，取消留在 Work，成功后继续进入原入口。
- 「团队动态」页显示组织名、GitHub 组织、成员数与绑定仓库；未绑定显示等待态，无已发布数据
  显示空状态。已发布行展示 Issue 编号/标题/链接、发起账号、PR 链接、状态与检查结果，待审查
  优先。共享行没有理由包含私人任务资料。每行提供站内定位链接
  `?view=organization&activity=<id>`：未登录打开、登录后恢复目标行、刷新保留位置；未知行 404。
- 草稿、附件草稿、通知去重和活动已读按 owner 分区；登出/换号会关闭旧账号的页面与 Service
  Worker 通知、使在途投递失效，并核对通知跳转的 owner；旧 SSE 随会话撤销关闭，页面重新加载，
  不展示上一账号的通知、草稿或 Chat 内容。

## 数据库迁移与回退

正向：

```bash
pnpm db:migrate
pnpm auth:migrate
```

`0026` 新增组织、成员、公开投影和 `repositories.organization_id`；`0027` 为事件增加持久化
`owner_id`（按会话/任务回填）并把导入会话唯一键改为 `(repository_id, owner_id, source,
external_key)`；`0028` 增加不暴露给客户端的 `task_links.routing_target_ticket_id`，用于目标
尚未投影时暂存内部引用。三者都不重写业务历史；`auth:migrate` 负责组织与成员 seed。

回退与恢复的**实际顺序**是：先检查 0028/0027 前置条件，再导出/清退 0026 数据，最后逆序
执行 0028 → 0027 → 0026。回到阶段 1 应停在 0026 回退之后；阶段 1 仍依赖 0025，不要为了
回阶段 1 再反向 0025。0028/0027/0026 都保留数据保护，必须在删除任何数据前先确认约束。

1. **停写与备份**：停止 API、dispatcher、supervisor（或进入维护页），
   `pg_dump -Fc "$DATABASE_URL" > moyu-before-rollback.dump`，记录 `sha256sum`，用
   `pg_restore --list` 校验可读。
2. **0028/0027 前置检查（在清退前）**：先确认没有待解析的转交内部引用：

   ```sql
   select count(*) from task_links where routing_target_ticket_id is not null;
   ```

   有值时先让 dispatcher 解析或由操作者清空；0028 回退会拒绝。再查询同仓同
   `source/external_key` 是否被多个 owner 持有：

   ```sql
   select repository_id, source, external_key, count(*)
     from conversations where external_key is not null
    group by repository_id, source, external_key having count(*) > 1;
   ```

   有重复时先导出并解决归属，否则 0027 会拒绝；此时不删除发布行、不解绑仓库，数据保持原样。
3. **导出与授权清退 0026 数据**：导出 `organizations`、`organization_members`、
   `organization_publications` 和带 `organization_id` 的 `repositories`；由所有者确认后，
   删除 `organization_publications`，并执行
   `update repositories set organization_id = null where organization_id is not null;`。
4. **逆序回退到阶段 1 停点**：

   ```bash
   set -euo pipefail
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
     -v hash="$(sha256sum packages/db/migrations/0028_routing_target.sql | cut -d' ' -f1)" \
     -f packages/db/migrations/rollback/0028_routing_target.down.sql \
   && psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
     -v hash="$(sha256sum packages/db/migrations/0027_broken_naoko.sql | cut -d' ' -f1)" \
     -f packages/db/migrations/rollback/0027_broken_naoko.down.sql \
   && psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
     -v hash="$(sha256sum packages/db/migrations/0026_brief_ink.sql | cut -d' ' -f1)" \
     -f packages/db/migrations/rollback/0026_brief_ink.down.sql
   # 阶段 1 停点：保留 0025 的账号/登录结构，不要再执行 0025 回退；
   # 只有完整退回阶段 0 时才按 0025 原有步骤继续。
   ```

   命令块使用 `set -euo pipefail` 和 `&&`：0028 或 0027 回退失败时不会继续执行下一步。
5. **恢复**：优先把备份 `pg_restore` 到新数据库，运行 `db:migrate`、`auth:migrate` 后切换；
   或在同一库重新 `db:migrate` 重建 0026/0027。0027 回退会丢失事件 owner，回退前必须导出事件
   并确认旧版本不会再向共享仓库广播历史私人事件。

`packages/db/test/integration/rollback-0026.integration.test.ts` 覆盖与手册一致的顺序：
有重复导入键时 0027 先拒绝且绑定/发布数据仍在、有内部转交引用时 0028 拒绝 → 解决后 0026
仍拒绝 → 授权清退 → 0028 → 0027 → 0026 成功 → 重新迁移恢复，并确认 0025 的
`owners.login_name` 仍存在。

## 启用成员入口前置条件

- 共享实例必须运行包含 `0033-attach-owner-guard.patch` 的构建：`Engine.attach`、普通 intake
  扇出、stop 决定和 Bridge `targetTicketId` 定向收件都在写入前校验同一 actor。验证方法：
  在固定 pristine 上游依次应用 `0001..0033`，运行
  `tests/core-engine.spec.ts`、`tests/bridge-control.spec.ts`、`tests/runtime-accounts.spec.ts`，
  并确认 `authorizeTicket`/`authorizeAttach` 已传入 `Runtime` 的 `Engine` 装配。
- 共享实例的 `targetTicketId` 只接受 workspace origin（actor 即 MoYu owner）；
  GitHub-origin 的 Web 续接在阶段 3 建立远端对象→账号映射前保持关闭，不能以成员可访问仓库
  作为归属证明。dispatcher 只对共享仓库发送 `sharedRepository=true`；个人仓库省略该字段，
  旧 strict Bridge 继续接收旧合同并保留 GitHub 工单续写。共享实例必须运行含 0033 的构建。
- 个人仓库原位转为共享时，绑定接口用该仓库自己的 Bridge 凭据调用 Runtime
  `POST /bridge/v1/mode`，确认其已持久化共享模式后才更新数据库；凭据解析、连接或确认
  失败返回 409，绑定不生效、成员访问保持关闭。尚无 Runtime 行的首次绑定只创建
  `provisioning` 且不绑定组织的待行，团队页显示“待启动共享仓库”并提供仓库管理入口；
  Runtime 就绪后再次绑定确认才开放，成员在此之前看不到仓库。Runtime 重启时从
  Store KV 恢复该标志，在 Bridge 和后台工作开始前生效。共享模式不可降级；切换后旧的
  `meta.sharedRepository=false` Trigger 也执行账号检查。
- 完成上述构建与回归、真实 PostgreSQL 迁移/恢复演练和五账号浏览器验收后，才允许打开生产
  `AUTH_ACCOUNTS_ENABLED`。

## 阶段 3 复用接口与查询范围

| 能力 | 复用点 |
| --- | --- |
| 目标仓库 | `organizations.repository`（id/fullName/githubRepositoryId/defaultBranch/status）即发布目标；写入时仍只按服务端解析的仓库与绑定关系 |
| 发起账号 | 发布事务记录当前 `ownerId`；PR 正文署名只作展示，不能反推权限 |
| 私人任务 | `GET /api/v1/conversations`（可按 `repositoryId`/`pending`）、会话详情/消息均按 `conversations.owner_id` 过滤；成员可继续在 Work 讨论 |
| 导入会话 | 同一公开 Issue 的导入唯一键已按 `(repository, owner)` 分开。dispatcher 对共享仓库的 `ticket.imported` 不再接受事件自报的 `ownerId`/成员资格：只有**服务端已有的 task 与 runtime ticket 关联**可更新既有任务；没有可信映射时跳过，不按仓库+外部键创建或认领任何人的私人会话。阶段 3 应通过已发布对象映射补上归属后重新导入，并继续保留个人仓库的既有单 owner 语义。工单转交在生成结果和实际交接两处核对源/目标会话 owner；不一致时只记录通用失败，不返回目标标题/ID，也不执行交接。 |
| 已发布动态 | 阶段 3 在 Issue/PR 成功发布后写 `organization_publications`（Issue 数字编号、URL、标题、发起账号；PR 编号/URL/head SHA/状态/检查）。`GET /api/v1/organizations/:id/activity` 负责排序、分页和空状态，不读取私人任务 |
| 团队动态 | 按 Issue 聚合一行；`pr_state=open` 展示为待审查并优先；关闭/合并分别展示；阶段 4 可在同一契约上扩展 diff/审批字段 |
| 桌面/手机 | `MyTasksPage`、`TeamActivityPage`、`Sidebar` 已提供入口、空状态、未绑定状态与账号切换 |
| 事件 | SSE 的 owner 过滤已就位；阶段 3 的发布事件如进入团队动态，应写入公开投影或提供独立刷新，不得把私人任务事件发给其他成员 |

## 验证记录

环境：Node.js `24.22.2`、pnpm `11.7.0`、隔离 PostgreSQL 16.x、Playwright 1.56.1 虚拟认证器。

| 命令 | 结果 |
| --- | --- |
| `pnpm check` | 通过（lint、Prettier、全仓 typecheck、单元与脚本测试） |
| `pnpm build` | 通过（Web、API、dispatcher、supervisor） |
| `pnpm test:integration` | 通过：db 68、API 181、dispatcher 128（1 skip）、supervisor 4 |
| `node scripts/e2e-stage2.mjs` | 通过：19 张 Before/After 桌面/手机、浅色/深色截图；五账号、深链接与同浏览器换号检查全部通过 |
| `pnpm test:e2e`（阶段 1 回归） | 通过：首次绑定、五账号登录、Passkey、管理员解锁、会话撤销关闭 SSE、附件失效与定向恢复 |

细节见 `docs/evidence/org-collab/stage-2/README.md` 与 `VERIFICATION.md`，运行制品位于
`docs/evidence/org-collab/stage-2/run-20261204T121815/`。Before 使用阶段 1 基线真实构建，
After 使用本阶段构建；两者都连接隔离数据库。

## 未验证项

- 正式目标仓库、GitHub App 安装身份与真实组织仓库绑定不属于本阶段派单；自动化使用隔离数据库
  与受控 `gh` 脚本验证数字 ID、组织归属和冲突路径，真实账号权限需由所有者在阶段 3 前补验。
- 真实硬件 Passkey 仍需所有者在最终 HTTPS 域名补验；浏览器验收使用 Playwright + CDP 虚拟认证器。
- 生产 `AUTH_ACCOUNTS_ENABLED` 保持默认关闭，需按账号访问控制验收完成并由所有者另行授权开启。
- 本阶段没有机器人创建 Issue/PR 的真实闭环（阶段 3）；团队动态的“已发布”行由测试/后续发布
  流程写入，空状态与既有数据的展示分别验证。
