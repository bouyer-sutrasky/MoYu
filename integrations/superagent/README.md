# superagent 集成基线

本目录固定本项目依赖的上游 superagent 与 Harness 制品，并记录后续补丁的边界。M0 只做取证与锁定，没有修改上游或 bootstrap 实例。

## 文件

| 文件 | 用途 |
| --- | --- |
| `upstream.lock.json` | 可追溯版本、commit/tarball 摘要、安装清单摘要、构建结果与已知失败 |
| `compatibility-findings.md` | Source / Session / stop-retry / 模型 / 执行准入的真实差异与补丁落点 |
| `verify-lock.sh` | 只读核对现场安装制品是否仍与锁定值一致 |
| `probes/` | 可复现的两实例 GitHub 通知探针步骤 |
| `evidence/` | 本次真实通知实验的原始值快照（测试仓库可能不可访问） |
| `patches/`（后续） | 按顺序应用的补丁；`git apply` 失败即停止构建，不模糊套用 |

环境、隔离 profile、两实例通知实验与清理步骤见 [`docs/environment-baseline.md`](../../docs/environment-baseline.md)。

## 固定组合

- superagent：`deepseek-ai/dsh-superagent-prototype` commit `6337fc823ce20251c8de8085948165c81aaa701e`
- Harness：`@deepseek-ai/dsh@0.2.1-rc.2`（tag `dsh-v0.2.1-rc.2`）
- Node 22.23.3；构建用 `pnpm@11.7.0`

## 校验

```bash
integrations/superagent/verify-lock.sh
```

可选传入 tarball 做网络侧复核：

```bash
SUPERAGENT_TARBALL=/path/to/6337fc8.tar.gz \
DSH_TARBALL=/path/to/dsh-0.2.1-rc.2.tgz \
integrations/superagent/verify-lock.sh
```

回归检查用临时制品覆盖普通、含空格和含单引号的目录，并验证修改制品后返回非零：

```bash
node --test integrations/superagent/tests/verify-lock.test.mjs
```

## M4 补丁

在 M3 的 `0001`–`0004` 之后追加有序补丁：

| 补丁 | 作用 |
| --- | --- |
| `0005-discussion-mode.patch` | 只读讨论工具/权限、`discussing` 投影 |
| `0006-recoverable-pause.patch` | 可恢复暂停、停止证据、resume admission、start |
| `0007-bridge-execution-control.patch` | pause/resume/start/retry、operation 日志、`targetTicketId` |
| `0008-github-import.patch` | `ticket.imported` 投影 |
| `0022-link-and-ignore-events.patch` | 既有 workspace Ticket 关联 GitHub 线程的 import 事件、ignore 决策事件 |
| `0009-discussion-ready-stays-open.patch` | 讨论 ready 不结束 Ticket，owner 仍可 start |
| `0010-projection-current-assignment.patch` | 新 Assignment 后不再用旧 ready report 挡住运行态 |
| `0011-resume-does-not-reopen-closed-pr.patch` | resume/start 指示不重开已关闭未合并的 PR |
| `0023-execution-admission.patch` | M5-B 执行租约 admission：trigger/start/retry 必须携带当前代次；GitHub Ticket 先 `pending_admission`，平台 `/admit` 后才创建 Assignment；`MOYU_REQUIRE_ADMISSION=1` 启用 |
| `0024-pause-before-start.patch` | start 之前/期间的暂停必须落地：暂停先结束仍在 prepare 的启动（并清掉它留下的未准备好目录），停止证明改按本票自己的 Session/job/subagent/launch 判定、不再用整棵 harness 进程树；没有 Assignment 的暂停（`pending_admission`）也会结算；从「从未运行过」的暂停继续时允许 launch 重新准备工作目录 |

构建与验证见 [`docs/M4-VERIFICATION.md`](../../docs/M4-VERIFICATION.md)；`0024` 的红→绿证据见
[`docs/evidence/m5b/pause-before-start.log`](../../docs/evidence/m5b/pause-before-start.log)。

## M6-A 补丁

| 补丁 | 作用 |
| --- | --- |
| `0025-workspace-attachments.patch` | L113 附件送达执行器：Bridge 接收可选 `attachments` 元数据（无内容、无 URL），用实例的平台机器令牌下载并校验 size/sha256（422 拒绝 / 503 暂不可用），把字节暂存到 stateDir；executor 在 trigger card 里给出工作区相对路径，并在交付前把文件复制到 `<workspace>/.moyu/attachments/<id>/<name>`（0600、git exclude、幂等）；`/bridge/v1/capabilities` 增加 `attachments: true` |
| `0026-origin-message-receipts.patch` | 为 workspace Ticket 的 origin Trigger 投影 `message.delivered`/`message.read`：origin 不在 `ticket.inputs` 中，不能只依赖后续 Input 的回执；从 Assignment 的 `startedAt`/`idleAt` 或已完成 report 时间生成确定性事件，使平台 `handed_to_worker_at`/`read_at` 有真实回执 |
| `0027-prepare-phases.patch` | 任务 checkout 阶段从 Bridge 传到会话：Executor 在准备开始、成功、失败/超时和 worker 启动时追加 `task.progress`（中文，含阶段与「worker 未启动」），失败仍按原路径标记 Ticket 失败；测试锁定成功、检出失败与核对失败三种文案 |

## M6-C B 补丁

| 补丁 | 作用 |
| --- | --- |
| `0028-workspace-trigger-null.patch` | 回复没有 reply_to Trigger 时，workspace Channel 仍发送 `triggerId: null`。此前字段被省略，平台严格 schema 返回 422，Outbox 把 4xx 永久结为 `channelGone`，目标工单的完成回复到不了原会话。补丁同时锁定普通 reply 的请求体。 |
| `0029-input-assignment.patch` | `message.delivered` / `message.read` 事件携带该输入实际交付到的 `assignmentId`（上游 `input.deliveredTo`）。平台据此把 routed 返修结果归属到对应执行回合，避免 worker 先完成、平台后记录交接时把后续报告发给上一轮源会话。 |

## M6-C C 补丁

| 补丁 | 作用 |
| --- | --- |
| `0033-attach-owner-guard.patch` | 共享 runtime 的账号边界：`Engine.attach` 在写入目标 input、订阅线程或唤醒目标之前调用 `authorizeAttach`；普通 intake 在订阅扇出/唤醒前调用 `authorizeTicket`；stop 决定在结束工单前调用同一 `authorizeTicket`；Bridge 的 `targetTicketId` 定向收件在 `receive` 前校验目标 origin actor：共享实例（`sharedRepository=true`）拒绝非 workspace/不同 actor，旧单 owner 实例（false/省略）保留 GitHub 工单续写。跨账号或无法确认归属时拒绝且不落输入/订阅/停止。平台与 Bridge 协议新增可选 `sharedRepository`（个人投递省略，旧 strict Bridge 兼容）；Runtime 的共享模式经 `POST /bridge/v1/mode` 或共享投递永久 latched，生产 host 回调先持久化到 Store KV 再确认，重启时先恢复再开始 Bridge/后台工作；旧 Trigger 的 `meta.sharedRepository=false` 不能重新放宽。`tests/runtime-accounts.spec.ts` 通过真实 Bridge 和生产 Runtime 验证个人仓库 GitHub 目标新增 Input、共享实例跨账号目标 403 且无新增 Input，并验证切换后旧个人 Trigger 仍被拒绝。补 `core-engine` attach、Bridge 定向收件回归，同账号操作保持可用。 |
| `0034-owner-review-and-approvals.patch` | 所有者确认完成与真实审批：平台任务（workspace spec 或启用执行准入的 Ticket）记录 `reviewRequired`，执行器 `ready` 后保持 Ticket 打开并投影 `awaiting_review`，追加消息进入同一 Ticket；新增 Bridge `complete`/`reopen` 操作，完成以 `by=human, outcome=completed` 结束同一 Ticket，重开在同一 Ticket/工作目录保留历史并新建等待指令的 Assignment；新增仅执行态 worker 可用的 `orchestrator_request_approval` 工具和持久审批记录，Bridge snapshot/事件暴露真实请求，`POST /tickets/:id/approvals/:approvalId` 记录所有者决定并把决定作为 Input 送交 worker；平台旧数据保持原终态，不追溯改写。 |
| `0035-github-app-broker-identity.patch` | 共享组织仓库 GitHub App 安装身份兼容：`resolveDeployment` 在 `gh api user` 返回 GitHub App 专属的 `403 Resource not accessible by integration` 时，通过 broker CLI 的 `--check` 真实握手解析 `<slug>[bot]` 身份（允许 `[bot]` 后缀）和安装写权限；`pollNotifications` 对 `[bot]` 账号跳过仅限个人账号的 `/notifications` 接口，保留仓库/PR/线程轮询。 |
| `0036-skip-moyu-published-issues-and-event-lastseq.patch` | 平台发布防重复接单与 Bridge 游标恢复：GitHub Source（`readStream` 与 `readNotified`）跳过正文含 `<!-- moyu-publish:<id> -->` 标记的 Issue，防止由成员个人 PAT 在 MoYu 平台发布的 Issue 同时被 Workspace Bridge 与 GitHub Source 重复开出两张工单（直接在 GitHub 手工提的 Issue 仍正常由 GitHub Source 接单）；同时 `GET /bridge/v1/events` 在响应中附加 `lastSeq`，供 dispatcher 自动识别运行时重建后的游标倒退并重放。 |
| `0032-pause-recheck.patch` | 暂停停止证据超时后的恢复路径：Bridge `pause` 可携带原 `pauseOperationId` 与当前租约 `admission` 对同一暂停再做一次有界核对；成功才写 `stoppedAt` 与绑定 ticket/原操作/核对操作/leaseId/fencingToken 的证据，失败保留占位并记录原因。平台只有在五项绑定一致时原子结清并释放该代次租约，随后才允许 resume；未声明 `pauseRecheck` 的旧 runtime 不发送该请求。 |
| `0030-language-section.patch` | 在两种角色的系统提示词里加入固定的 `## language` 段：接单、提问、进度、失败和完成正文使用源会话语言（源为中文时用中文），代码标识、路径、命令和必要术语可保留英文。该段位于团队可覆盖的沟通段之前，不覆盖已有用户提示词或版本历史；同时更新提示词预览/编辑器测试。 |

## M5-B 重启对账补丁

| 补丁 | 作用 |
| --- | --- |
| `0031-host-restart-stop-proof.patch` | 宿主在回合进行中重启后，旧 Assignment 的 stop proof 没有任何进程记录，`replacementBlocked` 永远阻断新 Assignment 的 launch（现场表现为 effect 每 5 秒以 `Later` 重试、票停在 `queued`、后续输入不产生事件）。恢复时先为被打断的 Assignment 记录 proof：只要实例 cgroup 里没有早于当前宿主启动的进程，且没有登记中的 job，就认为旧回合已经不存在并完成 proof；登记中的 job 仍由停止回调完成后才放行。旧宿主遗留的孤儿进程会让 replacement 继续等待，待其消失后的下一次 launch 再结算。 |


## 约束

- 不把 `/root/dsh-superagent` 当作可编辑发布物；补丁在固定 commit 的 checkout 上生成，并作为有序 patch 提交。
- 运行 `pnpm check` 必须用干净环境，避免 worker shell 的 `GIT_CONFIG_GLOBAL`/`PATH` 污染（见 environment-baseline §4）。
- 当前上游 `pnpm check` 有 1 条可选 Feishu 测试失败；不得把它描述成全绿。
- 不提交 token、私钥、Cookie、真实绑定码或数据库内容；测试仓库只放探针文件。
- 不修改 bootstrap profile/state/3082；被测实例必须使用独立 `DSH_HOME`、state、端口和测试仓库。
