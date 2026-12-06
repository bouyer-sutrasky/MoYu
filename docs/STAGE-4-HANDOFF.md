# 阶段 4 交接：团队动态内审查与 CI 合并

起始基线：`e1787d64e66e50d84ca61cb853bf7938f58cc802`（阶段 3 / PR #124 合并提交）。
分支：`agent/review-merge-stage-four-3c73f57dead7`。本阶段在团队动态 Issue 行内展开当前 PR
的审查，由任一固定成员（名字登录即可）请求 Superagent 机器人按成员确认的完整 head SHA
执行 squash 合并；不满足 CI、审批、冲突或规则时按钮禁用，直接调用 API 同样拒绝，也不登记
等待绿灯的自动合并。正式目标测试仓库、真实 GitHub App 安装与 merge queue 仍待在所有者环境补验。

## 交付物

| 项目 | 位置 |
| --- | --- |
| 迁移与回退 | `0031_worried_morph`（合并操作审计表 + PR 合并事实列）及 `rollback/0031_worried_morph.down.sql` |
| 合并操作 schema | `packages/db/src/schema/publication-merge-operations.ts`；`organization-publications.ts` 增加 `pr_base_branch`/`pr_mergeable`/`pr_merge_state_status`/`checks_checked_at`/`merged_sha`/`merged_at` |
| 共享契约 | `packages/contracts/src/merges.ts`（资格、原因、检查、审批、文件差异、时间线、操作/审计） |
| GitHub 读取与合并 | `apps/api/src/github/publish.ts`：PR 详情、经典分支保护或 repository rules、check-runs/commit statuses、reviews、PR files、squash merge、入队结果 |
| 资格判断与执行 | `apps/api/src/domain/merges.ts`：组织成员审查读取、纯资格函数、请求幂等/并发合并、后台复核与执行、超时回读、merge queue 轮询 |
| API | `apps/api/src/routes/merges.ts`；`apps/api/src/app.ts` 后台 worker 与路由注册 |
| Web | `apps/web/src/shell/TeamActivityPage.tsx`、`TeamActivityReview.tsx`/`.module.css`、`apps/web/src/lib/api.ts` |
| 测试 | `apps/api/test/merge-eligibility.test.ts`、`apps/api/test/integration/merges.integration.test.ts`、`packages/db/test/integration/rollback-0031.integration.test.ts` |
| 浏览器验收 | `scripts/stage4/e2e.mjs`、`docs/evidence/org-collab/stage-4/` |
| 契约更新 | `docs/API-CONTRACTS.md`「阶段 4 团队动态内审查与 CI 合并」 |

## 用户路径

1. 团队动态每行新增「查看改动」。桌面与手机都在 Issue 行内原地展开，不跳页；显示发起账号、
   目标分支、完整 head 的短 SHA、必需 CI 逐项状态、审批计数与审查人、文件差异（含逐文件
   patch，最多 300 个）、时间线和合并按钮。
2. 展开请求按组织成员授权，只读公开 GitHub 事实；不 join 私人会话、消息、任务或附件。
   私人会话的 `/tasks/:id/review` 仍按 owner 校验，本阶段未改变该路径。
3. 合并按钮是否可用由服务端 `eligibility` 决定。必需 CI 未配置、未上报、运行中、失败、读取
   状态不明，或存在冲突、缺少必需审批、审阅因新提交失效、草稿/非开启 PR、分支规则未满足时，
   按钮禁用并逐条显示原因；`permissions.missing` 说明缺少的 GitHub 读取能力。
4. 点击合并提交 `{clientRequestId, headSha}`，`headSha` 就是差异渲染使用的完整 SHA。服务端
   再次复核当前 head、成员资格、仓库、CI、审批和规则后才记录一项操作；失败直接返回 409，
   不创建操作。后台机器人以同一 SHA 请求 squash 合并。
5. 同仓库、PR、head 的并发点击合并为一项操作并保留首个有效请求账号。执行前发现新提交时旧
   操作标记 `superseded`，提示查看新版后重新合并。仓库启用 merge queue 时先显示「已加入合并
   队列」，真实合并后显示 squash SHA。超时先回读 PR，远端已合并则按实际合并提交收敛。
6. 另一名普通成员可以合并队友发起的 PR；请求账号、任务发起账号与 GitHub 执行身份分别审计。

## 合并资格与状态契约

- 接口：`GET .../activity/:activityId/review` 返回 `eligibility`、
  `pullRequest.headSha`/`shortHeadSha`、`files`、`reviewers`、`timeline`、`operation`、
  `permissions.missing`、`canRequestMerge`；`POST .../merge` 返回 202 的
  `operation`，状态为 `pending|merging|enqueued|dequeued|merged|failed|superseded`。
- 资格原因代码：`pr_missing`、`pr_not_open`、`draft`、`head_changed`、`conflicts`、
  `mergeability_unknown`、`required_checks_unconfigured`、`checks_unreported`、
  `checks_pending`、`checks_failed`、`checks_unreadable`、`approvals_missing`、
  `reviews_unreadable`、`branch_rules_unreadable`、`branch_rules_unavailable`、
  `merge_blocked`、`permission_missing`。
- 必需 CI 以目标分支的经典分支保护（`required_status_checks`，含 app 约束）为准；读取
  经典保护需要 Administration 只读，权限不足时回退到 repository rules endpoint。规则指定
  App 时只接受该 App 的 Check Run，同名 legacy commit status 不能顶替；两者都不可读或没有
  必需检查时保持禁用，不会把「无规则」当作可合并。
- 审批取 PR 当前 head 上每个账号的最新 review；`dismiss_stale_reviews`/ruleset 的
  stale 语义下旧提交的批准不计入；PR 作者与 bot 的批准不计入。合并前仍由 GitHub 分支规则
  做最终把关。
- 机器人执行前先核对 head，再判断 merged。成员批准 A、他人推送并合入 B 时，A 的操作标记
  `superseded` 且不写 `merged_sha`；B 的外部合并事实只写发布投影，不进入 A 的回滚依据。
- 仓库实际启用 merge queue 时使用 GitHub GraphQL `isMergeQueueEnabled` 判定，并以
  `enqueuePullRequest(input:{pullRequestId, expectedHeadOid})` 入队，读取 `mergeQueueEntry`
  的真实状态；队列检查失败移出但 PR 开放时标记 `dequeued` 并保存原因，成员修复可用新请求
  重试。未观察到真实仓库的队列行为，待补验。
- 执行使用数据库租约：原子领取写入 `lease_token`/`lease_expires_at`，只有租约仍有效的
  worker 能推进；租约过期被接管后，旧 worker 的迟到回写不能覆盖终态。
- `client_request_id` 幂等键同时绑定发起账号、仓库、发布记录和 PR；同一键用于另一条 PR 返回
  409，且不改变第一条 PR 的已有操作。

## 审计字段

`publication_merge_operations` 保留：`source_owner_id`（任务发起账号）、`requested_by`
（首个有效请求合并账号）、`execution_login`/`execution_id`（GitHub 执行身份）、
`expected_head_sha`（批准的完整 head）、`merged_sha`/`merged_at`（仅当批准的 head 实际合并
时写入）、`enqueued_at`、`lease_token`/`lease_expires_at`、`created_at`/`updated_at`、
`message`、`response`。团队动态投影同步保存
`merged_sha`/`merged_at`，阶段 5 回滚可直接定位真实源 PR 与落地 SHA。

## 数据库迁移与回退

正向：

```bash
pnpm db:migrate
```

`0031` 新增 `publication_merge_operations`，并给 `organization_publications` 增加
`pr_base_branch`、`pr_mergeable`、`pr_merge_state_status`、`checks_checked_at`、
`merged_sha`、`merged_at`。不重写阶段 3 数据；新列可空。

回退（维护窗口，先停 API/dispatcher）：

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -v hash="$(sha256sum packages/db/migrations/0031_worried_morph.sql | cut -d' ' -f1)" \
  -f packages/db/migrations/rollback/0031_worried_morph.down.sql
```

回退脚本在仍有合并操作行、或任一发布行记录了已落地 `merged_sha` 时拒绝，避免丢失请求账号、
执行身份和可回滚的 squash 提交。清空/导出后删除审计表与新增列，并删除对应迁移账本行。
已有阶段 1–3 数据不被重写。

## 已执行检查

| 命令 | 结果 |
| --- | --- |
| `pnpm check` | 通过（lint、format、typecheck、全部 unit tests） |
| `pnpm build` | 通过（contracts/db/web/api/dispatcher/supervisor） |
| `TEST_DATABASE_ADMIN_URL=... pnpm test:integration`（真实 PostgreSQL） | 通过：db 21 文件/75 测试、API 25 文件/229 测试、dispatcher 22 文件/131 通过 + 1 跳过、supervisor 1 文件/4 测试 |
| `pnpm --filter @moyu/api exec vitest run test/merge-eligibility.test.ts` | 26/26 通过 |
| `pnpm --filter @moyu/api exec vitest run test/merge-graphql-schema.test.ts` | 5/5 通过（对照官方 schema 抽取的 fixture 校验实际发送的查询与 mutation） |
| `pnpm --filter @moyu/api exec vitest run test/publish-app.test.ts` | 9/9 通过（规则分页叠加、后续页 404、Check Runs/Statuses/reviews 分页及读取失败） |
| `pnpm --filter @moyu/api exec vitest run test/integration/merges.integration.test.ts` | 34/34 通过（含 A→B 外部合并、CI 来源/结论/最新 rerun、经典保护+ruleset 叠加、真实队列入队/合并/出队重试、队列合并方式、双 worker 租约、慢响应租约、轮询释放租约、队列读取异常恢复、租约过期接管、跨 PR 幂等键、重试竞争、入队重试上限与丢响应/已合入核对，以及原有失败 CI/缺审批/冲突/超时/权限/成员越权） |
| `pnpm --filter @moyu/db exec vitest run test/integration/rollback-0031.integration.test.ts` | 3/3 通过 |
| 隔离浏览器验收 `node scripts/stage4/e2e.mjs` | 通过；结果见 `docs/evidence/org-collab/stage-4/after-e2e-result.json` |

浏览器验收覆盖：桌面/手机原地展开、完整 head 与短 SHA、CI/审批/文件差异渲染；失败 CI 时
按钮禁用且直接 API 409；A 全绿后推送 B，旧 SHA 被拒且界面显示 B；B 通过后由另一名普通
成员合并，替身收到 `sha=B`、`squash`、`Bearer installation-token`；手机无横向溢出。
基线 `e1787d6` 在相同数据、视口、主题下截图，确认没有「查看改动」入口。

## 未验证项与所需条件

- **真实 GitHub 测试仓库闭环**：本环境没有所有者提供的独立测试仓库、已安装的 GitHub App
  installation、真实分支规则或真实 PR。因此真实合并身份（机器人 login/id）、实际 squash
  SHA 和真实 merge queue 尚未核验。自动化与浏览器证据使用本地可控 GitHub API 替身，仅
  覆盖生产客户端/API/worker/浏览器的代码路径。
- 需要在测试仓库安装 App（Metadata 读、Issues/Contents/Pull requests 写、Checks 读、
  Commit statuses 读；如读取经典分支保护再加 Administration 读，或确认 repository rules
  可用），配置 `GITHUB_APP_ID`/`GITHUB_APP_PRIVATE_KEY_PATH`，并绑定组织仓库。
- 需要在该仓库制造失败与通过的 CI、设置必需检查/审批/冲突，并实际启用或不启用 merge
  queue 各验证一次；用真实 PR 复核 GitHub 合并作者与落地 SHA。
- 真实设备 Passkey 未在本阶段新增；沿用阶段 1 的既有验收。

## 第十一轮复审返修

- `awaitMergedAudit` 不再写入 `enqueuedAt`；普通 squash 补读期间与完成后都没有
  `enqueued: true` 或「已加入合并队列」事件，真实队列入队仍保留该事件与时间。

## 第十轮复审返修

- `confirmingMerge` 只在 `enqueued` 且存在远端确认记录时为 true；进入 `merged`/`superseded`
  等终态立即为 false，界面不再一直显示「正在核对最终审计信息」，同时保留
  `response.remoteMerged` 审计记录。

## 第九轮复审返修

- 已确认合入的补读不再因 REST 返回另一 head 的 open 快照而写 `superseded`；只有一致且明确的
  远端合入证据才作废旧请求，否则继续补读实际 SHA、时间与执行者。
- 操作契约新增 `confirmingMerge`，界面在补读期间显示「已合入，正在核对最终审计信息」，与
  真实排队（`enqueued` 且未确认合入）区分。

## 第八轮复审返修

- 已确认合入的审计补读移到任何 GraphQL 队列查询之前，直接读 REST PR 详情；GraphQL 403/429
  不再阻塞补齐 SHA、时间与执行者，且不会再次 PUT。
- 时间线改用共享审查事件（含普通评论），合并资格仍只按审批决定计数。

## 第七轮复审返修

- 已确认的远端合并写入 `response.remoteMerged` 单向事实；队列轮询先检查该事实，只补读最终
  审计，旧的 open/无条目结果不能改写成 `dequeued`。同步 PUT、执行前已合入、超时回读和队列
  回包丢失共用同一保存与补读逻辑。
- 审批聚合只采纳审批决定，`COMMENTED`/`PENDING` 不再覆盖同一 reviewer 的批准或
  changes requested。

## 第六轮复审返修

- 统一所有合入对账：同步 squash 成功、执行前已合入、超时回读和队列回包丢失都只持久化
  「远端已确认合并」，再重试最终 PR 详情；缺 merge commit、合入时间、actor login 或 ID 时
  不写终态，也不再次调用合并 API。
- ruleset 仅首请求 404 视为无规则；首请求成功后的后续页 404 视为读取不完整并保持禁用。

## 第五轮复审返修

- 入队响应丢失且回读确认已合并时，不再因缺 SHA 写 `failed`；保留合并事实并重试最终 PR 回读，
  只有拿到实际 merge commit、时间和 `merged_by` login/ID 才写 `merged`，外部身份合入也记录
  实际执行者。
- Check Runs、Commit Statuses 与 PR reviews 改为按 Link 遍历全部分页；任一页读取失败保持禁用。
- 上述行为覆盖后页通过/失败、分页读取错误，以及后页审批覆盖旧 changes requested。

## 第四轮复审返修

- `parseBranchRules` 对多条 `pull_request` 规则累计最大审批数并 OR 布尔约束；ruleset 读取按
  Link 分页遍历，组织/仓库规则顺序和严格规则在下一页都不会丢失。
- Check Run 以 GitHub run id 识别当前 run：旧成功不会满足新的 queued/in-progress rerun，
  旧 run 晚完成也不会覆盖新 run。
- 队列读取异常写回同样释放租约，恢复后按 5 秒轮询；慢请求互斥仍由租约保护。

## 第三轮复审返修

- 入队可重试错误回读后先按 head 与 PR 状态对账：批准的 head 已合入时直接记录实际
  merge commit SHA 为 `merged`；不同 head 合入时旧操作 `superseded`，外部合并事实只写发布投影。
- 经典分支保护与 rulesets 合并读取，必需检查取并集、审批数取最大、布尔约束取或，并保留
  `ruleSource`；任一来源不可读即保持禁用。
- 必需检查接受 `neutral`/`skipped`；未限定 App 时同名 Check Run 与 commit status 必须同时通过。
- 正常队列轮询写回 `enqueued` 时释放租约，使 5 秒轮询间隔生效；进行中的慢请求仍受租约保护。

## 第二轮复审返修

- GraphQL 查询改用官方 schema 的 `mergeCommit { oid }`，不再发送不存在的
  `mergeCommitSha`；新增 `merge-graphql-schema.test.ts`，把客户端实际发送的 query/mutation
  与官方 schema 抽取 fixture 对照校验。
- 读取 `mergeQueue { configuration { mergeMethod } }`；只有 `SQUASH` 才入队，`MERGE`/`REBASE`
  或不可读时 API/界面返回原因并禁用，worker 执行前复核。
- 重试更新只允许从 `failed`/`superseded`/`dequeued` 原子转换，竞争失败读回当前操作，
  不覆盖先到请求人或已被 worker 领取的租约。
- enqueued 领取分别判断轮询间隔与有效租约，慢响应期间第二个 worker 不会替换租约。
- 入队可重试错误受 `MERGE_MAX_ATTEMPTS` 限制；响应丢失先读取真实队列条目，已入队则收敛。

## 交接给阶段 5

- **可复用的执行入口**：`requestPublicationMerge()` 负责成员确认、资格复核、幂等/并发合并；
  `processPublicationMergeOperations()` 负责执行前复核、以 approved SHA 请求 squash、超时
  回读和 merge queue 轮询。回滚 PR 可复用同一 `publication_merge_operations`（预留
  `kind='rollback'`）与同一资格函数，只需把回滚 PR 关联到原发布行。
- **真实源 PR 与 squash SHA**：本阶段实现 PR 本身尚未合并，且没有可用的真实目标仓库 PR；
  因此暂不能提供阶段 5 可回滚的真实源 PR + squash SHA。所有者完成上述测试仓库闭环后，
  以 `organization_publications.merged_sha` 和对应 PR 数字 ID 交接；`after-e2e-result.json`
  中的 PR #77 / `eee…` 是替身夹具，明确不能作为真实回滚依据。
- **merge queue**：目标仓库尚未实际绑定/观察，不能在本次回执中声称启用或未启用；代码已
  支持入队识别与真实合并收敛，自动化测试覆盖状态迁移。
