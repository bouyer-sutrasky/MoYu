# 回滚、系统验收与发布交接（阶段 5）

本手册覆盖成员发起回滚、回滚 PR 的合并门禁、代码/数据库/部署三类恢复方式，以及 MoYu 自身
升级失败时的关闭准入、核对在途操作、导出关联记录与恢复备份步骤。环境事实（域名、端口、反代、
分支保护、备份路径）以 [`DEPLOYMENT.md`](DEPLOYMENT.md) 为准。

## 1. 回滚是什么、不是什么

- **是**：把目标分支恢复为原 PR **合入前的版本**。恢复目标是该 PR 实际 squash 合入提交
  （`sourceMergedSha`）的**第一父提交**。回滚 PR 从目标分支**当前 tip** 创建，合入后整棵 Git
  tree 与恢复目标一致。
- **是**：任何一名固定成员都能在团队动态中对已合并 PR 点「发起回滚」；**合并由已通过管理员
  Passkey 解锁的管理员复核并授权**。只有回滚 PR **实际合入**后，原 PR 才标记「已回滚」。
- **不是**：数据库迁移与部署的回退。代码回滚只承诺代码树；迁移与部署要按下文单独恢复。
- **会一并撤销后续改动**：目标版本之后落在该分支上的代码改动会随恢复一起消失，这是既定语义；
  发起前请确认这是预期结果。

## 2. 成员操作路径

1. 团队动态中展开已合并 PR（`状态 = 已合并`）的行。
2. 在「回滚」区域点「发起回滚」。服务端用 GitHub 重新确认原 PR 已合并、读取实际 squash 提交
   并推出恢复目标；浏览器不提交 PR、仓库或 SHA。
3. 回滚 PR 出来后，区域显示 **恢复目标 SHA**、**本次审查的 head**、必需 CI、审批、可合并状态
   与文件差异。
4. 已解锁的管理员复核这一版后点「授权并合并回滚 PR」。不满足条件时按钮禁用并逐条显示原因，
   直接调用 API 同样 409（普通成员直接调用是 403）。
5. 状态含义：
   - `正在准备回滚` / `正在创建回滚 PR`：worker 正在调用 GitHub。
   - `回滚 PR 待审查与合并`：回滚 PR 开放，等待 CI 与管理员授权。
   - `回滚 PR 已关闭未合入`：历史保留，可重新发起；不会标记原 PR 已回滚。
   - `已回滚`：回滚 PR 的 squash 提交已真实落到目标分支。
6. 重复或并发点击复用同一进行中回滚；同一原合并同时只允许一个进行中的回滚 PR。

## 3. 分支是怎么建的

回滚分支只有一个提交：父提交是目标分支当前 tip，tree 是恢复目标的 tree。因此合入后目标分支的
Git tree 必然等于恢复目标，不需要三路合并，也不会出现「保留后续改动」的冲突解法。

## 4. 代码恢复与授权

- 回滚 PR 的差异就是恢复动作；合并前用 GitHub「Files changed」或团队动态中的文件差异核对。
- **差异与授权针对同一个 head**：面板里的 `pullRequest.headSha`、`diffHeadSha` 与差异来自同一
  份读取。读取期间 head 变化或读取失败时不渲染差异并提示刷新，避免授权没看过的版本。
- **合并需要管理员授权**：五名成员都可以发起回滚、跟踪状态、查看差异，但合并只能由已通过管理员
  Passkey 解锁的管理员复核当前完整 head 后授权；授权记录发起人、管理员、确认 head、GitHub
  执行身份与实际合并 SHA。
- **验收只看 Git tree**：实际合入提交的 tree 必须与恢复目标一致，可回读合并提交核对。
- **目标分支前进后不要直接合并**：GitHub 会把 PR squash 到当前 tip，可能保留新提交而得不到
  指定 tree。MoYu 会检测到基线变化并禁用合并；此时关闭回滚 PR、重新发起（按新 tip 重建）并由
  管理员重新授权。
- **合入结果核对**：只有实际合入提交的 tree 等于恢复目标才标记「已回滚」；外部或队列合入得到
  别的 tree 时记为失败并保留实际 SHA 与说明。

## 5. 数据库迁移恢复

代码回滚**不会**自动撤销迁移。恢复前先看 `GET .../recovery-guide` 的数据库部分：它读取原 squash
提交，列出该 PR 新增的 `packages/db/migrations/*.sql`；读不到时明确显示「无法确认」。

维护窗口内的步骤：

1. 停止 API 与 dispatcher，停止会产生新任务的准入（见第 7 节）。
2. 备份当前数据库（见第 8 节），并记录当前迁移账本：
   `select count(*) from drizzle.__drizzle_migrations;`
3. 导出受影响的关联记录（发布操作、`published_task_links`、`organization_publications`、
   `publication_merge_operations`、`rollback_requests`）。
4. 按迁移自带的 rollback SQL 反向执行，顺序永远是**后加的先回退**，并传入对应正向文件的
   sha256：
   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
     -v hash="$(sha256sum packages/db/migrations/0032_rollback_requests.sql | cut -d' ' -f1)" \
     -f packages/db/migrations/rollback/0032_rollback_requests.down.sql
   ```
   阶段 5 的回退顺序是 `0038 → 0037 → 0036 → 0035 → 0034 → 0033 → 0032`，之后才是 `0031 → 0030 → 0029 …`。
5. 每个 rollback 脚本都会在改动前拒绝不安全状态：
   - `0034` 拒绝仍有 `rollback_request_id` 的合并操作；
   - `0033` 拒绝仍记录回滚的发布行；
   - `0032` 拒绝仍存在任何回滚请求，或已有回滚实际合入。
   出现拒绝时先导出对应记录，不要用 `DROP ... CASCADE` 或删除迁移账本行绕过。
6. 重新部署与回退后版本匹配的构建，跑完迁移后回读 `/readyz` 与关键页面。

## 6. 部署恢复

代码回滚不会回退已发布的运行时与部署配置。

1. 读取当前 release：`readlink -f /opt/moyu-m6c/current`，记录其提交与制品 SHA。
2. 确认上一个不可变 release 目录（`/opt/moyu-m6c/releases/<sha>`）仍存在且完整；三个服务
   （api / supervisor / dispatcher）必须切到**同一** release。
3. 按 [`M6-C-RUNBOOK.md`](M6-C-RUNBOOK.md) 切换 unit 的 release 路径，`daemon-reload` 后按
   api → supervisor → dispatcher 顺序重启。
4. 用 `scripts/m6c/verify-running.mjs` 回读 MainPID、cwd、cmdline 与制品 hash；再回读本机与公网
   `/readyz`、supervisor health。
5. 数据库与部署同时回退时，先做数据库快照，再切 release；两件事都要在维护窗口内完成。

## 7. 关闭准入与核对在途操作

升级失败或准备恢复时，按此顺序操作，避免半成品数据：

1. **关闭新准入**：把 `AUTH_ACCOUNTS_ENABLED` 置为 `false` 并重启 API。该开关是阶段 1 的安全
   闸门；关闭后普通成员不能建立新会话，管理员仍可登录处理。
2. **停止后台 worker**：停止 API 进程即同时停止发布、PR 轮询、合并与回滚四类定时任务，避免
   在恢复期间继续创建 GitHub 对象。
3. **核对在途操作**（全部只读，先导出再决定）：
   ```sql
   -- 发布：仍在确认远端结果的发布操作
   select id, state, issue_number, pr_number, updated_at
     from publication_operations
    where state in ('publishing','pending') order by updated_at;
   -- 合并：未到终态的合并操作（含回滚 PR 的合并）
   select id, kind, pr_number, state, expected_head_sha, authorized_by, updated_at
     from publication_merge_operations
    where state in ('pending','merging','enqueued','dequeued') order by updated_at;
   -- 回滚：未创建完成或等待审查的回滚
   select id, state, source_pr_number, source_merged_sha, pr_number, updated_at
     from rollback_requests
    where state in ('pending','creating','conflict','open') order by updated_at;
   ```
   对每条记录用 GitHub 回读真实状态（PR 是否已合并、回滚 PR 是否已创建/关闭），再决定继续、
   关闭或标记失败；不要仅凭本地状态重建 GitHub 对象。

   操作状态含义：pending 已入队、merging 正在调 GitHub、enqueued 已交给 GitHub 合并队列
   （远端仍可能完成合并）、dequeued 已移出队列、merged/failed/superseded 是终态。回退迁移 0037
   （删除回滚合并的授权审计字段）会拒绝 pending/merging/enqueued：处于 enqueued 时远端仍可能
   真的合并，删除授权记录会让一次真实合并失去审计，因此字段与迁移账本都保留。

   操作状态含义：`pending` 已入队、`merging` 正在调 GitHub、`enqueued` 已交给 GitHub 合并队列
   （**远端仍可能完成合并**）、`dequeued` 已移出队列、`merged`/`failed`/`superseded` 是终态。
   回退迁移 `0037`（删除回滚合并的授权审计字段）会拒绝 `pending`/`merging`/`enqueued`：处于
   `enqueued` 时远端仍可能真的合并，删除授权记录会让一次真实合并失去审计，字段与迁移账本都保留。
4. **导出关联记录**（恢复前必须完成）：
   ```bash
   pg_dump "$DATABASE_URL" \
     --table=public.organization_publications \
     --table=public.publication_operations \
     --table=public.publication_merge_operations \
     --table=public.rollback_requests \
     --table=public.published_task_links \
     --data-only --column-inserts > moyu-org-records-$(date -u +%Y%m%dT%H%M%SZ).sql
   ```
   该导出包含账号 UUID 与 PR/Issue 数字 ID，是恢复后重新关联的唯一依据。
5. **旧单 owner 程序不得接管多用户数据库**：旧版本按"取第一个 owner"归因。若必须回退到旧单
   owner 版本，先导出上述记录并确认数据库里只有 sutrasky 一个 owner 能安全承接；否则保持多用户
   版本只读，等兼容版本上线。回退 `0025/0026` 会被脚本自身的多账号/绑定检查拒绝，这正是保护。

## 8. 备份与恢复演练

- 备份：使用现有 M6-C 一致备份流程（数据库 + release 目录 + 配置），生成 manifest 并按 manifest
  重算 SHA-256；备份目录按 [`DEPLOYMENT.md`](DEPLOYMENT.md) 的现场路径保存，不写进仓库。
- 恢复：在隔离 PostgreSQL 实例上 `psql -f` 回放，再跑 `pnpm db:migrate` 确认账本一致；
  在隔离目录启动 API 回读 `/readyz`，不要直接覆盖生产库。
- 演练记录：至少覆盖「恢复备份 → 回读迁移数量 → 回读团队动态与回滚记录 → 发起一次回滚」，
  记录命令与输出；未演练的项目必须单列，不得写成已验证。

## 9. 阶段 5 迁移与回退速查

| 迁移 | 内容 | 回退前置检查 |
| --- | --- | --- |
| `0039_rollback_restore_target` | 恢复目标列；删除完整性/冲突/协助列 | 回退会重建空列，旧数据不会恢复 |
| `0038_rollback_evidence` | 读取覆盖列 | 紧随 0039 回退 |
| `0037_rollback_merge_authorization` | 回滚合并的管理员授权审计 | 不得有 `pending`/`merging`/`enqueued` 回滚合并 |
| `0035_rollback_completeness_head` | 完整性结果绑定 head 与未证实文件 | 不得存在进行中的回滚请求 |
| `0032_rollback_requests` | 回滚请求与历史 | 不得存在任何回滚请求或已合入回滚 |
| `0033_rollback_projection` | 团队动态回滚投影列 | 发布行不得记录回滚 |
| `0034_rollback_merge_link` | 合并操作关联回滚请求 | 不得存在关联的回滚合并操作 |

回退顺序固定为 `0039 → 0038 → 0037 → 0036 → 0035 → 0034 → 0033 → 0032`，再按既有顺序回退
`0031 → 0030 → 0029 → …`。回退后重新 `pnpm db:migrate` 可原地重建，结构均幂等；`0039` 回退
重建的完整性/冲突列是空值，不会被旧代码读成真实测量结果。
