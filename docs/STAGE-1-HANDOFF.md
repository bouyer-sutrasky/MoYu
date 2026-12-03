# 阶段 1 交接：五个固定账号、登录与迁移

起始基线：`main@d30e86012f9d31dbee5eb59d0d7b1f2ade6acedd`（2026-12-03）。
本阶段只实现账号、登录策略、可选 Passkey、管理员解锁与历史迁移；组织页、私人数据隔离、
Chat 权限、Issue/PR 发布、合并与回滚分别属于阶段 2–5。

## 交付物

| 项目 | 位置 |
| --- | --- |
| 固定账号种子与旧 owner 迁移 | `packages/db/src/accounts.ts`、`apps/api/src/cli/migrate-accounts.ts` |
| 数据库迁移 | `packages/db/migrations/0025_colossal_star_brand.sql` |
| 迁移回退 | `packages/db/migrations/rollback/0025_colossal_star_brand.down.sql` |
| 登录、绑定码、验证器与管理员解锁 | `apps/api/src/auth/`、`apps/api/src/routes/auth.ts` |
| 共享契约 | `packages/contracts/src/auth.ts` |
| 登录页与账号设置 | `apps/web/src/auth/`、`apps/web/src/shell/SettingsDialog.tsx` |
| 契约与验收 | `docs/API-CONTRACTS.md`、`apps/api/test/integration/{auth,accounts}.integration.test.ts` |
| 视觉证据 | `docs/evidence/org-collab/stage-1/` |

## 账号与登录策略

固定名单由服务端维护：`sutrasky`（唯一管理员）、`Xero-Blip`、`IceLindesy666`、
`Rikkanary`、`okarinQAQ`。登录名按 `trim().toLowerCase()` 归一，界面保留指定拼写。
未列入名单或 `status=disabled` 的账号不能建立会话；停用账号的已有会话在下一次请求被拒绝。

- 未开启登录验证：输入账号名直接建立 `authMethod=name` 会话。
- 已开启登录验证：名字只用于解析账号，服务端返回该账号的 `purpose=login` challenge，
  浏览器完成 Passkey 后建立 `authMethod=passkey` 会话。
- 首次启用 Passkey、成员自愿启用、凭据全部丢失后的恢复，都由服务器 CLI 生成指向该账号的
  一次性绑定码；网页不能生成绑定码。首次登记必须走绑定码，之后可从已登录会话追加凭据。
- 管理员设置（当前为 `/api/v1/repositories/:id/superagent/*`）要求 `role=admin` 且当前
  会话已用管理员 Passkey 解锁。解锁写入 `sessions.admin_unlocked_at`；退出、撤销凭据或
  换号后不保留。普通成员直接调用返回 403。
- 管理员凭据的新增、确认与撤销同样要求当前会话已解锁；未解锁的管理员名字会话只能开发、
  查看和请求合并，不能变更自己的 Passkey。管理员丢失设备时走服务器定向恢复，不放开该限制。
- 名字登录在创建会话的事务内重新读取登录策略，并与“开启验证 + 撤销名字会话”共用同一把
  `pg_advisory_xact_lock`；并发开启验证不会留下有效的名字会话。关闭验证也在同一把锁内
  复核当前会话与有效凭据，定向恢复后旧请求不能关闭 Passkey 要求。
- `AUTH_ACCOUNTS_ENABLED` 默认 `false`：阶段 2 的按账号访问控制就绪前，仅 `sutrasky`
  可以建立会话。阶段 2 验收通过后再显式开启五账号入口。

状态样例（`GET /api/v1/auth/me` 摘要）：

```json
{
  "owner": {
    "loginName": "sutrasky",
    "displayName": "sutrasky",
    "role": "admin",
    "status": "active",
    "loginVerificationRequired": false
  },
  "session": { "authMethod": "name" },
  "adminUnlocked": false,
  "adminUnlockable": true
}
```

开启登录验证后，名字登录返回：

```json
{ "status": "passkey_required", "ceremonyId": "…", "optionsJSON": { "challenge": "…" } }
```

## 数据库迁移

`0025_colossal_star_brand` 增加：

- `owners.login_name`、`owners.login_name_normalized`（部分唯一索引，空值仅存在于迁移前）、
  `owners.role`、`owners.status`、`owners.login_verification_required`；
- `sessions.auth_method`、`sessions.admin_unlocked_at`；
- `auth_challenges.purpose`（`login` / `admin_unlock` / `registration`）；
- `bootstrap_code_purpose` 新增 `enrollment`。

数据迁移由 `pnpm auth:migrate` 执行，可重复运行：

1. 空库：创建五个固定账号。
2. 旧库只有一个无登录名的 owner：原位映射为 `sutrasky`，保留 UUID、Passkey、个人仓库、
   会话和历史数据。
3. 旧库有多个无登录名候选：事务回滚，打印每个候选的 `id`、`displayName`、`createdAt`，
   退出码非 0；部署者用 `-- --admin-owner <uuid>` 明确选定后重跑。未选中的行保留原 UUID、
   凭据、仓库和历史，不删除、也不自动归给其它账号，并被置为 `disabled`：其旧会话在会话
   解析和 SSE 活性检查中都会被拒绝，直到部署者明确处理。
4. 重复运行不新增重复账号、不重启已停用账号；已存在的账号保留当前状态与显示名。

部署顺序：

```bash
pnpm db:migrate
pnpm auth:migrate
pnpm auth:bootstrap -- --account sutrasky   # 首次管理员凭据
# 打开 https://<域名>/setup 输入一次性绑定码
```

成员首次启用或恢复：

```bash
pnpm auth:bootstrap -- --account Xero-Blip
# 该成员打开 https://<域名>/setup 输入绑定码
```

设备或 Passkey 丢失时，数据库里的旧凭据仍显示有效，普通 `auth:bootstrap` 会拒绝出码。
使用账号定向恢复命令，在同一事务内撤销该账号全部有效凭据与会话，再生成恢复码：

```bash
pnpm auth:recover -- --account sutrasky
# 该账号打开 https://<域名>/setup 输入恢复码
```

恢复命令直接操作数据库，不经过 API 进程。SSE 的初始回放、事件通知与每秒轮询都经过同一
授权检查，且会话门与每批事件在同一个数据库快照读取，因此被撤销账号的连接在约 1 秒内
关闭，恢复时已在途的回放不会带出恢复后事件；其他账号连接不受影响。数据库中的会话撤销
也会立刻阻止后续 API 请求与重连。

`auth:bootstrap` 拒绝为仍有有效 Passkey 的账号生成绑定码；此时应在设置中追加凭据。
绑定码与注册 token 只存 SHA-256 摘要，明文只打印到终端。签发新码只作废目标账号未完成的
绑定码与注册 token，不影响其他账号；兑换、签发、恢复与作废均在同一把鉴权锁内完成，旧
兑换不能在补发/恢复之后写出新的注册 token。有效期在获锁后按实际时钟复核，等锁跨过 TTL
或事务先开始、后拿锁的请求都会被拒绝。

## 回退

1. 先停止新的发布、登录验证开关与凭据变更，导出一份账号表（`owners`）和绑定关系。
2. 使用兼容多账号数据的应用版本；不要直接把旧单 owner 程序指向已写入多用户数据的库。
3. 必要时按 `packages/db/migrations/rollback/0025_colossal_star_brand.down.sql` 回退：
   脚本在 owner 行超过 1 条时拒绝执行，避免把成员历史归给首个 owner；PostgreSQL 不能删除
   枚举值，`bootstrap_code_purpose` 会保留未使用的 `enrollment`。正向迁移已对该枚举值做
   `IF NOT EXISTS` 判断，回退后重新 `db:migrate` 可以再次应用 0025。
4. 需要恢复旧数据时，用发布前的一致备份还原数据库与制品；重新运行 `db:migrate` 和
   `auth:migrate` 后，已停用账号仍保持停用。

## 验证记录

见本阶段 PR 描述与 `docs/evidence/org-collab/stage-1/`。浏览器验收在隔离环境逐个登录
五个固定账号，并覆盖桌面/手机、浅色/深色的登录页与账号设置。真实设备 Passkey、正式目标
仓库和生产部署不属于本阶段派单，需由所有者在最终域名上补验；自动化使用 Playwright +
CDP 虚拟认证器，仅作为自动化证据。
