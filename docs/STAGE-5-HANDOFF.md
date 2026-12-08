# 阶段 5 交接：回滚、系统验收与发布交接

本文记录阶段 5 的交付范围、实现决策、验收证据与未验证项，供所有者审阅与后续阶段接手。
回滚操作手册见 [`ROLLBACK-RUNBOOK.md`](ROLLBACK-RUNBOOK.md)，接口契约见
[`API-CONTRACTS.md`](API-CONTRACTS.md) 的「阶段 5」一节。

## 1. 交付内容

| 能力 | 位置 |
| --- | --- |
| 已合并 PR 的成员发起回滚（团队动态内） | `apps/web/src/shell/TeamActivityRollback.tsx`、`POST .../rollbacks` |
| 从目标分支当前版本反向应用原 squash 提交 | `apps/api/src/domain/rollback-merge.ts`、GitHub `revertPullRequest` |
| 恢复目标 = 原 PR squash 提交的第一父提交 | `base_parent_sha`、`rollbackBody` |
| 回滚 PR 复用阶段 4 的 CI/审批/SHA/机器人合并 | `publication_merge_operations.kind='rollback'`、`requestRollbackMerge` |
| 只有回滚 PR 真实合入才标记原 PR 已回滚 | `markRollbackMergedInTransaction` |
| 代码 / 数据库 / 部署三类恢复说明 | `GET .../recovery-guide`、`docs/ROLLBACK-RUNBOOK.md` |
| 回滚历史与幂等 | `rollback_requests`、部分唯一索引 |

数据库：`0032_rollback_requests`、`0033_rollback_projection`、`0034_rollback_merge_link`、
`0035_rollback_completeness_head`、`0036_rollback_conflict_head`、`0037_rollback_merge_authorization`、
`0038_rollback_evidence` 与 `0039_rollback_restore_target`，均带自身 rollback SQL，回退顺序
`0039 → 0038 → 0037 → 0036 → 0035 → 0034 → 0033 → 0032`。

## 2. 关键设计决策

1. **资格以 GitHub 实时事实为准**：只有 GitHub 确认原 PR 已合并、且能读到 `merge_commit_sha`
   才允许发起；浏览器不能提交 PR 编号、仓库或 SHA。投影落后时用实时值修复投影，而不是让成员
   永久卡住。
2. **一次原合并同时只有一个进行中回滚**（`pending/creating/conflict/open`），重复点击与并发点击
   复用同一条记录；关闭未合入的历史保留，可重新发起。
3. **回滚分支 = 恢复目标的 tree**：从当前 tip 开一个提交，其 tree 即恢复目标 tree，合入后整棵
   Git tree 与恢复目标一致；不做三路合并、不做冲突解法与自动完整性判定。
   无冲突即为正常路径；冲突时返回 `GraphQL: Merge conflict`，服务端用父提交 / squash 提交 /
   当前 tip 做**文件级三路合并**，保留主分支后续提交，冲突路径记入 `conflict_files`。
4. **回滚合并由管理员授权**：成员可发起/跟踪/看差异，Superagent 可协助解冲突；只有通过管理员
   Passkey 解锁的管理员能对当前完整 head 请求合并，普通成员直接调用 API 被拒（403）。按钮、
   API 与 worker 同一规则，授权写入 `publication_merge_operations.authorized_by/authorized_at`
   并绑定 `expected_head_sha`。自动完整性结果仅供参考。
5. **完整性绑定实际 head，按行级三路合并判定，并校验范围与 mode**：每路径读取 PR 前、
   squash 提交、目标 tip、回滚 head 四份内容**与 Git 树条目**（mode/type/blob SHA）。
   - 三路合并无冲突时，head 必须恰好等于该结果：同文件不相邻改动的正确回滚判为完整，
     把整份文件退回旧内容判为不完整。
   - 三路合并**真冲突**时没有唯一文本答案，判定 head 是否恰好撤销了原 PR 的行并保留全部
     后续行；满足即 `restored`，因此 Superagent 的解冲突提交可以变成可合并，而保留原改动行
     或丢掉后续行的解法仍被拒。
   - 仅改执行位时靠树条目 mode 判定；二进制路径靠 blob SHA，不解码文本。
   - **范围**：回滚 head 相对目标 tip 不得改动原 PR 之外的路径，否则判为不完整。
   - **解冲突只能改写冲突区域**：三路合并已定下来的区域必须原样、按序保留；区域内必须恢复
     原 PR 删除的行、去掉原 PR 新增的行、保留后续新增的行、不得凭空造内容。head 原样等于 tip
     （或空提交）不算解冲突；mode 检查对冲突分支同样生效。
   - **末尾换行属于内容**：`splitLines`/`joinLines` 按 Git 语义保留末尾换行，只删末尾换行的
     PR 必须被回滚恢复，不再被归一化吞掉。
   - **范围按叶子条目判定**：`type=tree` 目录条目是派生值，不参与范围校验（否则子目录里的
     正常回滚会被误拒）；gitlink、符号链接与 mode 仍逐个比对。
   - **冲突只在新 head 上解除**：`conflict_head_sha` 记录冲突首次出现的 head；同一解冲突 head
     首轮读取失败后重试成功可自动解锁，无需再推一次。
   结果记录 `completeness_head_sha`：head 变化立即重测，旧结果作废；`partial`/`unknown`/
   未绑定当前 head 一律拒绝机器人合并（`rollback_incomplete`），按钮、直接 API 与 worker
   三处一致；`unknown` 按间隔重试，复核通过后清除旧冲突。
5. **响应丢失也不产生第二个 PR**：`revertPullRequest` 的 `id` 是 GraphQL node id，数字 ID 取
   `databaseId`；重试前先按 `revert-<n>-<branch>` 查找并认领已有 PR。冲突分支名带发起请求 id，
   重试遇到已存在的 ref 只复用其当前 tip（成员推送的解冲突提交会保留），绝不强推覆盖。

## 3. 验收证据（实际运行）

| 命令/脚本 | 结果 |
| --- | --- |
| `pnpm check` | 通过 |
| `pnpm build` | 通过 |
| `pnpm test:integration` | db 79、api 243、dispatcher 131（1 skipped）、supervisor 4 全通过 |
| `pnpm test:e2e` | 需公网 HTTPS 部署；本机以本地 `E2E_BASE_URL` 验证套件本身 |
| `apps/api/rehearsal/stage5.ts` | 真实 GitHub + 真实 PostgreSQL 演练通过 |
| `scripts/stage5/e2e.mjs` | before/after 两变体通过，截图见 `docs/evidence/org-collab/stage-5/` |

真实演练结果：A（PR #17，squash `f4aa658`）→ B（PR #18，squash `13aba09`）→ 第三名成员发起
回滚（PR #19）→ 重复请求复用 → 回滚 CI 失败被拦截且直接 API 409 → 修复后第四名成员请求合并 →
回滚 PR 真实合入 `79ac92e` → 原 PR 标记已回滚、原 squash SHA 不变 → `main` 上 A 的文件已撤销、
B 的文件仍在。详见 `docs/evidence/org-collab/stage-5/real-rehearsal.json`。

## 4. 未验证项（必须如实交接）

1. **真实 GitHub App 安装身份**：本机没有 App 安装与私钥，演练使用部署管理员 token。
   App 安装的 PR 作者归属、`pull_requests:write`/`contents:write` 等 App-only 权限未验证。
   需要：在测试仓库安装 App、提供 `GITHUB_APP_ID` 与私钥、配置 `GITHUB_APP_SLUG`。
2. **真实分支保护的必需审批**：演练仓库只配置了必需检查，没有必需审批；审批门禁由
   integration 与浏览器测试覆盖，真实组织的必需审批 + merge queue 组合未在真实仓库验证。
3. **生产部署**：未部署。上线需所有者授权；上线后按运行手册核对 `/readyz`、团队动态与
   一次真实回滚。
4. **旧单 owner 程序兼容**：多用户数据库不允许旧单 owner 版本接管（运行手册第 7 节）。

## 5. 目标仓库与运行状态

- 目标仓库：`bouyer-sutrasky/MoYu`（公开，agent 账号 `Bouyer12`）。
- `main` 保护：必须走 PR，必需检查 `check (lint, format, types, unit tests, build)` 与
  `integration (real PostgreSQL)`。
- 演练仓库：`bouyer-sutrasky/m4-github-probe`（独立测试仓库，非 MoYu），已配置
  `rollback-check` 工作流与必需检查。
- 备份：本阶段未改动 M6-C 备份流程；恢复步骤见运行手册第 8 节，实际恢复演练未在本机执行。
