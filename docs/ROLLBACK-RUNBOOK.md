# 回滚、系统验收与发布交接（阶段 5）

本手册覆盖成员发起回滚、回滚 PR 的合并门禁、代码/数据库/部署三类恢复方式，以及 MoYu 自身
升级失败时的关闭准入、核对在途操作、导出关联记录与恢复备份步骤。环境事实（域名、端口、反代、
分支保护、备份路径）以 [`DEPLOYMENT.md`](DEPLOYMENT.md) 为准。

## 1. 回滚是什么、不是什么

- **是**：从原目标分支的**当前**版本开一条独立分支，反向应用原 PR 实际落入的 squash 提交，
  生成一条与普通 PR 走同一套 CI、SHA 绑定、审批与机器人 squash 合并流程的回滚 PR。
- **是**：任何一名固定成员都能在团队动态中对已合并 PR 点「发起回滚」；另一个人审查新版并请求
  合并。只有回滚 PR **实际合入**后，原 PR 才标记「已回滚」。
- **不是**：数据库迁移与部署的回退。代码回滚按钮只承诺撤销代码改动；迁移与部署要按下文单独恢复。
- **不是**：撤销他人的后续提交。主分支上后续提交保留；同一文件两边都改时显示「需要处理冲突」。

## 2. 成员操作路径

1. 团队动态中展开已合并 PR（`状态 = 已合并`）的行。
2. 在「回滚」区域点「发起回滚」。服务端用 GitHub 重新确认原 PR 已合并并读取实际 squash 提交；
   浏览器不提交 PR、仓库或 SHA。
3. 出现回滚 PR 后，区域显示回滚 PR 的完整 head、必需 CI、审批、可合并状态与文件差异。
4. 任一成员确认版本后点「请求合并回滚 PR」。不满足条件时按钮禁用并逐条显示原因，直接调用
   API 同样 409，不会登记等待绿灯的自动合并。
5. 状态含义：
   - `正在准备回滚` / `正在创建回滚 PR`：worker 正在调用 GitHub。
   - `需要处理冲突`：反向应用与后续提交重叠；可点「让 Superagent 在回滚分支解决冲突」，
     解决后由成员重新审查新版。
   - `回滚 PR 待审查与合并`：回滚 PR 开放，等待 CI 与成员请求合并。
   - `回滚 PR 已关闭未合入`：历史保留，可重新发起；不会标记原 PR 已回滚。
   - `已回滚`：回滚 PR 的 squash 提交已真实落到目标分支。
6. 重复或并发点击复用同一进行中回滚；同一原合并同时只允许一个进行中的回滚 PR。

## 3. 冲突与 Superagent 协助

反向应用先用 GitHub 原生 revert（真实 git 合并）；GitHub 因冲突拒绝时，回滚分支本身是
**文件级三路合并**（`apps/api/src/domain/rollback-merge.ts`），而「是否已完整撤销」按
**行级三路合并**判定：

| base（squash 提交） | ours（当前 tip） | theirs（提交的父） | 结果 |
| --- | --- | --- | --- |
| 与 ours 相同 | 未改 | 改动/删除 | 采用 theirs（撤销） |
| ours 未改 | — | 未改 | 保留 ours（后续提交） |
| 都改了 | 改动 | 改动 | 冲突，保留 ours，记入 `conflict_files` |

因此冲突时**不会**丢失主分支上的后续提交。GitHub 自己的 `revertPullRequest` 先被调用；无冲突时
直接使用它创建的 PR。GitHub 报 `Merge conflict (revertPullRequest)` 时，worker 自建
`revert-<n>-<branch>-conflict` 分支并开 PR，状态为「需要处理冲突」。

请求协助会创建一条私有后续任务（base branch = 回滚分支），要求只撤销原 PR 的改动并保留后续
提交。解决后回滚 PR 出现新 head，成员必须重新审查；旧 head 的合并请求标记 `superseded`。

## 4. 代码恢复

- 回滚 PR 的差异就是恢复动作；合并前用 GitHub「Files changed」或团队动态中的文件差异逐项核对。
- 「撤销完整性」：`已完整撤销` 表示在原 PR 触及的每个路径上，回滚 head 都等于
  (squash 提交, 目标 tip, PR 前内容) 的正确三路合并结果——即原改动被撤销、后续提交被保留。
  `仅部分撤销` 列出仍未恢复的文件；`尚未核对` 表示有文件读不到、无法证实。
- **绑定 head**：测量结果只对产生它的那个 head 有效。回滚 PR 出现新提交会立即重新测量；
  在证明成功之前，按钮、直接 API 与机器人执行三处都拒绝合并。读数暂时失败会按间隔重试，
  恢复后同一 head 可被证明并恢复可合并。
- **同一文件后续改动不算不完整**：PR 改文件开头、后续提交改文件结尾时，正确回滚保留后者，
  因此回滚后的文件不会等于 PR 前的旧 blob；按行级三路合并判定才不会误拒，也才不会放过
  「把整份文件退回旧内容、丢掉后续提交」的错误结果。
- **合并需要管理员授权**：五名成员都可以发起回滚、跟踪状态、查看差异，但**合并只能由已通过
  管理员 Passkey 解锁的管理员**复核当前完整 head 后授权；普通成员直接调用 API 会被拒绝。
  自动完整性结果只是审查参考，最终判断由该管理员做出。授权记录发起人、管理员、确认 head、
  GitHub 执行身份与实际合并 SHA。
- **文本核对不阻断授权**：自动判断只标记「需人工复核」；能否合入由必需检查、仓库审批、GitHub
  对当前完整 head 的可合并状态和已解锁管理员的复核决定。`completeness`（结论）与 `evidence`
  （读取覆盖）分开显示：可读但无法判定的冲突要人看，整次读取失败是「证据缺失」。
- **冲突记录是历史**：推新 head 后即清空；未解决的冲突仍会由 GitHub 的可合并状态拦住。
- **真冲突可以被解决**：同一区域被 PR 和后续提交同时改写时，没有唯一文本答案。此时只允许
  改写该**冲突区域**：合并已定下来的区域必须原样、按序保留（少一行、删掉无关行或调换顺序都
  会被判为不完整）；冲突区域内必须把原 PR 删除的行恢复回来、去掉原 PR 新增的行、保留后续新增
  的行。因此成员或 Superagent 推送解冲突提交后，该 head 会重新被测量为 `已完整撤销`，再走
  同一套审查与合并；**head 原样等于 tip（或只做空提交）不算解冲突**，保留原改动行或丢掉后续
  行的解法仍被拒。执行位等 mode 变更在冲突分支上同样会被拒绝。
- **末尾换行算内容**：只删除文件末尾换行的 PR，必须由回滚把该换行恢复回来；末尾换行的差异
  不会再被归一化吞掉。
- **冲突只在新 head 上解除**：记录冲突首次出现的 head；只有与之不同的 head 被证实时才清除
  「需要处理冲突」。如果解冲突提交首次读取失败（显示为无法复核），同一 head 稍后重试成功即可
  自动解锁，不需要再推一次。
- **子目录回滚不会被误拒**：GitHub 递归树里的 `type=tree` 目录条目是派生值（目录 SHA 会随
  目录内文件变化），范围校验只看叶子条目；子目录里的正常回滚照常可合并。
- **执行位与二进制**：仅改执行位时字节不变，用 Git 树条目的 mode 判定；二进制路径按 blob
  对象 SHA 判定，不解码文本。
- **不得改动 A 以外的路径**：回滚 head 相对目标分支只能改原 PR 触及的路径；顺手回退别的文件
  会判为不完整并被拒绝。
- **冲突分支不会被覆盖**：冲突分支名含发起请求 id；重试遇到已存在的同名 ref 时只复用其
  当前 tip（成员推送的解冲突提交会保留），不会强推重置。
- 需要人工介入时，在回滚分支上直接修正并推送，再让成员重新审查；不要绕过 CI 或强制合并。
- 回滚 PR 只撤销原 PR 的净改动。若原 PR 已被后续提交部分重做，回滚后要再确认行为断言
  （真实演练中检查了 A 被撤销、B 仍在）。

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
| `0035_rollback_completeness_head` | 完整性结果绑定 head 与未证实文件 | 不得存在进行中的回滚请求 |
| `0032_rollback_requests` | 回滚请求与历史 | 不得存在任何回滚请求或已合入回滚 |
| `0033_rollback_projection` | 团队动态回滚投影列 | 发布行不得记录回滚 |
| `0034_rollback_merge_link` | 合并操作关联回滚请求 | 不得存在关联的回滚合并操作 |

回退顺序固定为 `0038 → 0037 → 0036 → 0035 → 0034 → 0033 → 0032`，再按既有顺序回退 `0031 → 0030 → 0029 → …`。
回退后重新 `pnpm db:migrate` 可原地重建，三张结构均幂等。
