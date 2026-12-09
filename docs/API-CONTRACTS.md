# 新平台 API 与上游适配契约

本文定义目标契约。M2 已实现 Passkey、auth state/me/logout/sessions/credentials、仓库只读列表、受保护 SSE 与附件下载；M3/M4 已实现消息闭环、事件流与执行控制；M4-UX 补齐历史分页、每仓库任务偏好与运行时分支列表。共享 Zod schema 位于 `packages/contracts`，实现时无需另建一套类型。

## 统一约定

浏览器通过同源 HttpOnly Cookie；机器 Bridge 用独立实例凭据（mTLS或受限内网bearer）认证，不能把浏览器登录session传给Harness。机器密钥不存前端或仓库。业务ID由服务端生成，仓库与actor从服务端绑定读取。写入先提交事务再回202，202只表示接受，不表示worker已读。

成功响应 `{ data, requestId }`；失败 `{ error: { code, message, retryable }, requestId }`。401未登录、403无权限、404资源不存在、409状态/幂等键冲突、422参数不合法、429限流、503依赖暂不可用。重用同一幂等键及相同payload返回原结果，不同payload返回409。

时间用UTC ISO字符串；事件seq采用十进制字符串，避免JS整数精度问题。每个事件拥有稳定id与来源去重键。日志屏蔽凭据、绑定码和完整附件。

## 账号与 Passkey

阶段 1 固定账号为 `sutrasky`（唯一管理员）、`Xero-Blip`、`IceLindesy666`、`Rikkanary`、`okarinQAQ`。登录名大小写与首尾空白归一，界面保留指定拼写。账号状态为 `active`/`disabled`；停用账号不能建立会话，已有会话在下一次请求被拒绝。`AUTH_ACCOUNTS_ENABLED` 默认 `false`，只允许管理员登录；阶段 2 的按账号访问控制就绪后再开启五账号入口。

| 接口 | 请求 | 响应/约束 |
| --- | --- | --- |
| GET /api/v1/auth/state | 无 | 公开状态：`initialized`、管理员可用凭据数、`setupOpen`、`recoveryOpen`、`accountsEnabled`、RP ID/origin；不含凭据标识或账号清单 |
| POST /api/v1/auth/accounts/login | `{loginName}` | 归一后解析固定账号。未开启登录验证时在持有鉴权锁的事务内复核策略并建立 `authMethod=name` 会话；已开启时返回该账号的 `{status:'passkey_required',ceremonyId,optionsJSON,account}`。未知、停用或未开放的账号 401；无可用凭据但要求验证时 409 |
| POST /api/v1/auth/accounts/login/verify | `{ceremonyId,response}` | 消费 `purpose=login` 的挑战，校验该账号自己的凭据并建立 `authMethod=passkey` 会话；`/api/v1/auth/login/verify` 保留为同一处理器的兼容别名 |
| POST /api/v1/auth/bootstrap/exchange | `{code}` | 在鉴权锁内原子消费短期码并发仅限注册的短期Cookie；补发/恢复串行化，旧兑换不能在新码生效后写出 token；账号来自绑定行 |
| POST /api/v1/auth/registration/options | `{label?}` | 需要有效绑定码，或已登录且该账号已有至少一个 Passkey（从设置追加）。首次启用必须走服务器绑定码。管理员从已登录会话追加时还要求当前会话已通过管理员 Passkey 解锁。挑战固定 `purpose=registration` |
| POST /api/v1/auth/registration/verify | `{ceremonyId,response}` | 校验用户验证并原子登记该账号的凭据；绑定码路径同时完成绑定、建立 `authMethod=passkey` 会话并返回账号。会话路径的管理员同样要求已解锁 |
| POST /api/v1/auth/admin/unlock/options | `{}` | 仅 `role=admin`；`{ceremonyId,optionsJSON}`，挑战固定 `purpose=admin_unlock` 并绑定当前 session id |
| POST /api/v1/auth/admin/unlock/verify | `{ceremonyId,response}` | 仅管理员；挑战的账号、用途与 session id 必须全部匹配。成功后仅把 `sessions.admin_unlocked_at` 写入当前会话 |
| POST /api/v1/auth/admin/lock | `{}` | 清除当前会话的管理员解锁状态 |
| PUT /api/v1/auth/account/verification | `{required}` | 开启需要至少一个可用 Passkey，并撤销该账号全部 `authMethod=name` 会话（当前会话若是名字会话则同时登出）；关闭在鉴权锁内复核当前会话仍为 `authMethod=passkey` 且账号仍有可用凭据，与定向恢复串行化 |
| GET /api/v1/auth/me | 无 | 账号（`loginName`/`displayName`/`role`/`status`/`loginVerificationRequired`）、当前会话（含 `authMethod`）、凭据摘要、`adminUnlocked`、`adminUnlockable` |
| POST /api/v1/auth/logout | 无 | 撤销当前session、清Cookie并清除管理员解锁 |
| GET /api/v1/auth/sessions | 无 | 会话列表（含 `authMethod`），不返回原始令牌 |
| DELETE /api/v1/auth/sessions/:id | 无 | 撤销并主动关闭关联SSE |
| GET /api/v1/auth/credentials | 无 | 当前可用 Passkey 摘要 |
| GET/DELETE /api/v1/auth/credentials/:id | 无 | 查询/撤销本账号 Passkey，防止无恢复路径误删最后凭据；撤销时同时撤销绑定会话，并清除该账号的管理员解锁。管理员撤销自己的凭据还要求当前会话已解锁；锁定会话返回 403 |

SimpleWebAuthn server使用 `generateRegistrationOptions`、`verifyRegistrationResponse`、`generateAuthenticationOptions`、`verifyAuthenticationResponse`；browser使用 `startRegistration({optionsJSON})` / `startAuthentication({optionsJSON})`。注册 user handle 由账号 UUID 派生，每个固定账号一个可发现用户。保存credential ID/publicKey/counter/transports，校验参数包含expectedChallenge、expectedOrigin、expectedRPID；认证传数据库取出的credential。具体TS形态以锁定版本为准。

Cookie：https origin 使用 `__Host-moyu_session` 与 `__Host-moyu_bootstrap`，非 https 的显式开发覆盖使用 `moyu_session` / `moyu_bootstrap`；均 Secure（开发覆盖除外）、HttpOnly、Path=/、无 Domain、SameSite=Lax。服务端只保存随机令牌的 SHA-256 摘要。会话无固定短周期强制过期，`sessions.expires_at` 随活动滚动延长；支持撤销，撤销会立即关闭该会话的 SSE。实际浏览器可能清理Cookie；不能承诺永不重登。

## 阶段 1 实现边界

- 固定名单由服务端维护；登录页只有账号名输入框，不返回或渲染名单、联想。种子/迁移见 `pnpm auth:migrate`（多旧 owner 时用 `-- --admin-owner <uuid>` 明确选定管理员；其余行保留历史并置为 `disabled`，旧会话无法解析）；只由服务器 CLI 生成绑定码（`auth:bootstrap -- --account <loginName>`，默认 `sutrasky`）。设备丢失且旧凭据仍有效时用 `auth:recover -- --account <loginName>`，先撤销该账号全部有效凭据与会话再出码。
- 绑定码与注册 token 都只存摘要，完成登记后 `bootstrap_codes.completed_at` 关闭该次绑定。用途为 `initial`（管理员首次）、`enrollment`（成员首次自愿启用）或 `recovery`（凭据全部撤销后的定向恢复），每行绑定一个 owner。签发新码只作废目标账号未完成的码/token，并与签发同事务。
- `auth_challenges` 的 `owner_id`、`purpose`（`login`/`admin_unlock`/`registration`）与 `context` 在服务端绑定账号、用途和会话，不返回给浏览器；challenge 在验证前原子消费，用途不符、失败或重放都不会得到第二次成功。
- WebAuthn 校验固定使用 `expectedChallenge`、`expectedOrigin`、`expectedRPID` 与 `requireUserVerification: true`。
- 会话解析与 SSE 活性检查要求账号 `status=active`；SSE 的初始回放、事件通知和每秒轮询都走同一授权检查，且会话门与每批事件在同一条 SQL 语句快照读取，跨进程的定向恢复会在约 1 秒内关闭目标连接，恢复后发布的事件不会推送给它，其他账号不受影响。首次授权失败关闭后不再安装定时器或订阅。
- 绑定码、注册 token、会话和 challenge 的有效期使用获锁/读取时的 `clock_timestamp()` 复核，避免 PostgreSQL `now()` 的事务开始时间让等锁期间过期的授权继续通过。
- 管理员管理接口（当前为 `/api/v1/repositories/:id/superagent/*`）要求 `role=admin` 且当前会话已有管理员 Passkey 解锁；普通成员即使知道地址也返回 403。管理员可用名字登录开发、合并和查看，但读设置前必须单独解锁。
- 旧库只有一个无登录名的 owner 时，`auth:migrate` 原位映射为 `sutrasky`，保留 UUID、Passkey、个人仓库和历史；多个候选时停止且不写入，由部署者选择后再迁移。阶段 2 完成前保持多账号入口默认关闭，旧单 owner 特权路径不会被成员会话使用。

## 阶段 2 组织、团队动态与访问边界

阶段 2 在 `0026_brief_ink` 迁移中增加 `organizations`、`organization_members`、`organization_publications`，并为 `repositories` 增加可空的 `organization_id`。五个固定账号由 `auth:migrate`（以及 API 启动时的可重复 seed）加入同一个组织 `back in panheadGG`。其中一个仓库行可通过 `organization_id` 变成共享仓库：所有成员复用同一行、同一运行实例与同一执行名额；未绑定仓库时组织存在但 `repository=null`，界面显示「等待管理员绑定仓库」。个人仓库（`organization_id=null`）保持原有的 owner 范围。

| 接口 | 请求 | 响应/约束 |
| --- | --- | --- |
| GET /api/v1/organizations | 无 | 当前账号所属组织：`id`、`displayName`、GitHub 组织 login/数字 ID、当前成员角色、成员名单（uuid/loginName/displayName/role）与绑定仓库摘要（`id/fullName/githubRepositoryId/defaultBranch/status`）；非成员看不到该组织。 |
| POST /api/v1/organizations/:id/repository | `{fullName}` | 仅已用管理员 Passkey 解锁的组织管理员。接受 `owner/name`，已有 GitHub 组织 login 时也接受仓库短名。服务端核对 GitHub 仓库与组织数字 ID。新仓库首次提交即以未公开的 claim 登记，并由 Supervisor 准备共享 Runtime、开始准备 Git 副本并自动启动。同名仓库原位复用。只有当前运行代通过 broker 握手且 Bridge 持久化共享模式后才设置 `organization_id` 并返回 200；失败返回 409，成员访问保持关闭，可重试同一仓库。 |
| GET /api/v1/organizations/:id/activity | `cursor`/`limit`/`activityId` | 仅组织成员。只读取 `organization_publications` 中已发布的 Issue/PR 字段，按 Issue 聚合，`pr_state=open`（待审查）排在 merged/closed 之前，再按更新时间倒序。空团队动态返回 `items: []`、`empty: true`。`activityId` 按已发布行 ID 恢复单行（未知/非本组织行 404），供站内深链接登录后定位和刷新保留。不 join 会话、任务、消息或附件，因此共享 PR 行不会带出私人任务资料。`organization_publications` 由阶段 3 的发布流程写入；阶段 2 只提供契约、排序、分页与空状态。 |

访问边界（服务端逐请求判断，客户端隐藏只作 UX）：仓库读取/运行控制、会话与消息、草稿附件、附件下载/撤销、历史搜索、活动中心、清理候选、SSE 回放与实时事件都先要求对象 owner 匹配；涉及仓库时再要求 `repositories.owner_id=当前账号` 或当前账号是 `organization_id` 的有效成员。非成员即使知道 UUID 也得到与不存在相同的 404。SSE 在事件写入时持久化 `owner_id`（从会话/任务解析）：只发送当前账号自己的事件；清除会话/任务后外键置空，但 `owner_id` 仍保留，不能把原私人事件变成组织广播。仅 `runtime.state_changed` 与 `repository.shared_bound` 可作为无 owner 的仓库级事件，由仓库所有者和成员接收；无任何归属的全局系统事件只用于平台自身。不要用浏览器传来的账号名或正文署名推导权限。GitHub 导入会话的唯一键为 `(repository_id, owner_id, source, external_key)`，同一公开 Issue 被两个成员导入时各自保留私人会话。dispatcher 对共享仓库的 `ticket.imported` 不接受事件自报的 owner/成员资格：只有服务端已有 task 与 runtime ticket 关联时更新该任务，否则跳过，不按仓库和外部键创建或认领私人行；个人仓库保持原有单 owner 导入语义。`decision.ignored` 转交在 runtime attach 前、决定结果和实际 handoff 三处核对源/目标 owner：runtime 在写入目标 input/订阅/唤醒前拒绝跨 actor attach；平台把未解析目标放在不暴露的 `task_links.routing_target_ticket_id`（0028），跨账号或迟到拒绝时清除可见目标引用并改为 `not_accepted`，后续回执在写入前用待解析 ticket 查找目标 task 并核对源/目标 owner，未知或不一致时 409 且不写消息/事件；routed 通知不发送。共享仓库移除后若组织已绑定新目标，恢复旧仓库返回 409，不能产生第二个共享目标。

部署专用 GitHub 身份与仓库配置只对已解锁管理员开放：`GET /api/v1/github/repositories`、`POST /api/v1/repositories`、`POST /api/v1/repositories/:id/prepare`、`PATCH /api/v1/repositories/:id`、`DELETE /api/v1/repositories/:id` 统一使用管理员解锁守卫；普通成员只能使用已授权目标，旧个人仓库归属不变。

`/api/v1/chat/*` 的全部读写和 `/api/v1/repositories/:id/superagent/*` 管理接口统一使用管理员守卫：`role=admin` 且当前 session 的 `admin_unlocked_at` 非空，否则在触达 chat-agent/supervisor 前返回 403。普通成员看不到 Chat 与 Superagent 管理入口，旧 `?settings=chat` 链接由客户端回到 Work；服务端不依赖该隐藏。管理员取消 Passkey 时留在 Work，解锁成功后回到原入口。

Web 缓存的隔离：草稿、附件草稿、通知去重与活动已读标记都以 owner id 分区/存储；换号会登出并重新加载页面，旧 SSE 连接随会话撤销关闭。普通成员仍可在 Work 使用「先讨论」，讨论数据仍按 owner 隔离。

## 阶段 3 发布 Issue、独立任务与独立 PR

阶段 3 在 `0029_panoramic_dakota_north` 增加私有的 `publication_operations`（发起账号、仓库、确认快照、请求 ID、远端 Issue 身份、本地会话/任务、状态与错误）和内部的 `published_task_links`（仓库/Issue/PR 数字 ID、链接、PR head SHA、作者与任务/会话对应关系），并给 `organization_publications` 增加 Issue/PR 数字 ID、PR 作者和机器人身份字段。发布状态 `published` 表示 Issue 已存在但还没有 PR；团队动态按 Issue 聚合，PR 未出现时 `status='published'`。

| 接口 | 请求 | 响应/约束 |
| --- | --- | --- |
| POST /api/v1/organizations/:id/publications | `{repositoryId,clientRequestId,title,body,baseBranch,model?,sourceConversationId?}` | 组织成员可发布自己的快照；`repositoryId` 必须是该组织已绑定的共享仓库。没有配置 GitHub App installation 身份时直接 409「等待管理员配置机器人安装身份」，不会回退到专用或个人账号。`clientRequestId` 是幂等键：相同 payload 返回同一行，不同 payload 409。事务先保存发起账号、仓库、标题/正文快照、请求 ID；随后用绑定仓库的机器人安装身份创建 Issue，保存远端数字 ID/编号/链接后，**在同一事务**创建私人会话、任务、首条消息和 `deliveries` 行，再沿 dispatcher → Bridge → Superagent 执行。返回 202 的 `publication` 可能仍是 `publishing`，表示远端结果未确认。 |
| GET /api/v1/publications/:id | 无 | 仅发起账号可读；其他账号 404。`state=publishing` 表示正在核对（断线/刷新后继续核对），`failed` 才是确认失败并开放重试；返回 Issue 编号/URL/数字 ID、私人会话与任务 id。 |
| GET /api/v1/publications?repositoryId=&clientRequestId=&limit= | 无 | 当前账号的发布请求。`clientRequestId` 用于浏览器刷新后按原请求 ID 核对；解析结果包含 `publicationId`（已知时）、Issue 身份与任务 id。 |
| GET /api/v1/conversations/:id/publish-draft | 无 | 仅会话 owner。把该讨论任务的**全部**需求消息与最新 Superagent 结果编译成可编辑的标题/正文，供「发布到 GitHub 并开始」预览；不读取附件，不创建 GitHub 对象。多轮讨论中最后一轮只说「按刚才的方案做」也不会丢失前面已确认的需求。 |
| POST /api/v1/publications/:id/retry | 无 | 仅发起账号。`failed` 或 `publishing` 都可立即重新核对；`published` 幂等返回。重试**保留已尝试次数**，因此下一次 worker 领取后先按 Issue 正文的发布标记查重，确认失败/无标记后才允许创建。标记查询失败（权限/网络）时保持 `publishing`，不会盲建第二条 Issue。 |
| GET /api/v1/organizations/:id/activity | 同阶段 2 | 只读已发布投影；新增 `issue.id`、`pullRequest.id` 与 `status='published'`（Issue 已发布、PR 尚未上报）。不 join 私人会话、任务、消息或附件。 |

发布语义：

- 两个入口（「提 Issue 并开始」「先讨论」）共用当前账号在同一仓库的私人任务草稿（浏览器按 owner+repository 分区）；只有点击「发布到 GitHub 并开始」才把编辑后的标题/正文作为确认快照提交。讨论预览优先使用「本次讨论」的手改稿；从未手改时始终读取服务端按全部讨论轮次编译的草稿，而不是新任务入口保存的初始正文。讨论期间不创建任何 GitHub 对象，私人消息和附件留在原讨论任务。
- 机器人身份：必须设置 `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY_PATH`（可选 `GITHUB_APP_SLUG`），通过目标仓库的 App installation token 创建 Issue 并记录 App 身份。未配置时组织投影 `repository.publisher.configured=false`，Workbench 与预览显示待配置，发布接口 409；不存在专用或个人账号回退。Runtime 推分支/开 PR 也必须使用同一个机器人安装身份（部署侧配置，平台不代为推送）。
- PR 由执行 runtime 的单一入口创建；平台在 `artifact.created` 到达时写入 PR 映射并把编号/链接投影到团队动态，随后用 GitHub API 回填 PR 数字 ID、完整 head SHA 和作者。平台自己不推任务分支、不重复开 PR。
- 共享仓库的 `ticket.imported` 先按 `(repository, kind, remote number)` 查 `published_task_links`；命中已知发布对象时只关联到该任务，不按仓库 owner 或 PR 正文署名新建第二个人任务。未命中的共享导入继续保持阶段 2 的跳过策略；个人仓库保留原单 owner 导入语义。
- 远端创建成功但本地写回中断：Issue 正文末尾有不可见的 `moyu-publish:<operationId>` 标记；下一次核对先按该标记查找已有 Issue，再补齐本地任务/投递，不会重复创建。App 模式会持续分页直到**整页都早于请求秒（含 5 秒时钟偏差余量）**；页尾与请求同秒时继续下一页，分页无法证明覆盖或标记查询失败时保持 `publishing`，不创建新 Issue。浏览器在首次发送前把请求 ID 与确认快照保存到 owner+仓库+讨论分区；刷新后按同一 ID 查询服务端结果，找不到才允许用同一快照重新提交。**已完成（published）的直接请求不再恢复**：无论终态来自实时响应、轮询还是刷新后按请求 ID 查回，都统一清除直接请求与草稿；下一次直接预览生成新 ID。未确认（submitting/publishing）与确认失败（failed）才继续沿用原 ID。讨论草稿加载期间标题/正文与发布按钮禁用，避免慢响应时用手改稿取消加载。网络超时/5xx 保持 `publishing`，只有明确的 4xx 才进入 `failed`。
- Supervisor 对组织共享仓库强制 broker：prepare 时缺可握手的 Unix socket/helper/token 文件即拒绝启动；映射文件 0640 原子替换并用 broker uid/gid 保持可读；实例 profile 的 `cli` 指向实例 `bin/gh` broker wrapper，实例 home 不复制个人 `gh-agent` 或 `.ssh`，env 只注入 broker client token 与清空旧 helper 的 Git 配置。绑定入口对已在线个人实例调用 `github/switch` 停止旧进程并轮询 `github/status`，要求 `current`（当前在线 pid/世代）才返回；状态同时返回 `prepared` 与 `current`。共享发布对在线实例要求 `current`，休眠实例允许 `prepared` 排队。共享工作树与缓存远端使用绑定仓库 HTTPS 地址并注入 broker Git 凭据；缓存 helper 使用实例 `bin/git-credential-moyu-app` 或脚本显式 `--git-credential` 模式。在线 prepare 复用仍有效的 client token，避免撤销运行代凭据；`current` 由 Runtime uid 的同 UID 探针（setpriv）读取 `/proc/<pid>/environ` 中运行代 token 做 broker 握手，探针复制 Runtime 的实际 Gid/附加组，无需 CAP_SYS_PTRACE。共享仓库必须固定低权限 runtimeUid/runtimeGid，且不得等于 Supervisor 或 broker UID；未配置或冲突时拒绝启动。Supervisor 重启接管在线 Runtime 时重建当前 pid 句柄并重新确认 `current`；未配置 Supervisor 的共享发布 fail closed 409。个人仓库保留 SSH。
- Runtime 侧私钥不落地到任务用户：`scripts/stage3/github-app-broker.mjs` 以独立 uid 持有 App 私钥，按 client token 只签发绑定仓库、限定 permissions 的短期 installation token；`scripts/stage3/github-app-credential.mjs` 链接为 `gh` 与 `git-credential-moyu-app` 放在实例 PATH 最前，通过 broker socket 取 token。git 先清空 helper 列表再指向该 helper，`gh` wrapper 使用空 `GH_CONFIG_DIR`，避免个人凭据抢先命中。
- PR 轮询使用独立的 `pr_polled_at` 游标（`0030_far_edwin_jarvis`），不复用团队动态的 `updated_at`；每轮轮询会推进游标，因此第 11 条开放 PR 不会被前十条饿死，同时活动排序仍只在真实状态/head/作者变化时更新。
- 凭据留在受控服务：App 私钥路径与 installation token 只在 API 进程内使用，浏览器只提交标题/正文等快照字段。

## 阶段 4 团队动态内审查与 CI 合并

阶段 4 在 `0031_worried_morph` 增加 `publication_merge_operations`，并给
`organization_publications` 增加 `pr_base_branch`、`pr_mergeable`、
`pr_merge_state_status`、`checks_checked_at`、`merged_sha`、`merged_at`。团队动态每行可原地展开
「查看改动」；展开读取组织成员可见的公开 GitHub 事实，不 join 私人会话、消息、任务或附件。
私人会话的 `/tasks/:id/review` 保持原有 owner 检查，不受此路径影响。

| 接口 | 请求 | 响应/约束 |
| --- | --- | --- |
| GET /api/v1/organizations/:id/activity/:activityId/review | 无 | 仅组织成员；未知或非本组织行 404。返回 Issue/PR 公开摘要、发起账号、目标分支、完整 `headSha` 与短 SHA、文件差异（最多 300 个，超出标记截断）、必需检查逐项结果、审批计数与审查人、时间线、最近一次合并操作、缺失的 GitHub 读取能力，以及 `eligibility` 和 `canRequestMerge`。`pullRequest.headSha` 是差异与合并绑定的完整 SHA；若读取期间 head 变化，服务端重读一次，仍变化则清空差异并要求刷新，绝不返回混合版本。 |
| POST /api/v1/organizations/:id/activity/:activityId/merge | `{clientRequestId, headSha}` | 仅组织成员。`headSha` 必须等于当前 PR 完整 head；直接调用也在服务端重读成员资格、仓库、head、必需 CI、审批、冲突与分支规则。任何一项不满足返回 409 且**不创建操作、不登记自动合并**。满足时按 `(repository, pr, headSha)` 合并为一项操作（`clientRequestId` 幂等；同 head 的并发点击保留首个有效请求账号），返回 202 与操作进度。 |

合并资格以目标分支实际规则为准：

- 必需 CI 同时合并经典分支保护的 `required_status_checks` 和该分支的 repository rulesets：
  GitHub 会叠加两者，同类规则取更严格者。ruleset 列表分页读取，多个 `pull_request` 规则
  之间也累计最大审批数并 OR 布尔约束，不会因后出现的宽松规则覆盖严格规则。必需检查取并集，
  每项检查保留 `ruleSource`（`classic`/`ruleset`）。任一来源不可读、未配置必需检查、
  尚未上报、运行中、失败或无法确认时禁用并返回原因。
- Check Runs、Commit Statuses 和 PR reviews 都遍历分页；任一页读取失败或分页未走完时保持
  禁用，不把第一页当作完整结果。ruleset 首请求 404 表示无规则；首请求成功后的后续页 404
  属于不完整读取，必须报错并保持禁用。检查结论接受 GitHub 认可的成功状态（`success`、`skipped`、
  `neutral`）。同名 Check Run
  以最新 run（GitHub run id，re-run 产生新 id）为准：旧成功不会满足新的 queued/in-progress
  rerun。规则未限定 App 时，同名 Check Run 与 commit status 同时存在则两者都必须通过；
  规则指定 App 时只接受该 App 的 Check Run，同名 legacy status 不能顶替。
- 缺少必需审批、审批因新提交失效、存在冲突、GitHub 尚未计算 mergeability、草稿/非开启 PR、
  分支落后或规则未满足（如未解决对话）时禁用。PR 作者与 bot 的批准不计入。
- 读取检查、审批或分支规则的权限不足时返回 `permissions.missing` 并在界面说明缺项，合并保持禁用。

机器人执行前重新读取成员资格（账号 active 且仍是组织成员）、仓库绑定、当前 head、CI、审批和
规则。**先核对 head，再判断 merged**：成员批准 A 后他人推送并合入 B 时，A 的操作标记
`superseded` 且 `merged_sha` 为空；B 的外部合并事实只写入发布投影，绝不成为 A 的回滚依据。
head 未变化时以完整 SHA 请求 `merge_method=squash`。

仓库实际启用 merge queue 时（GraphQL `isMergeQueueEnabled`），客户端先读取队列配置
`mergeQueue { configuration { mergeMethod } }`，只有 `SQUASH` 才调用
`enqueuePullRequest(input:{pullRequestId, expectedHeadOid})` 入队，并用 `mergeQueueEntry`
读取真实状态，不再从同步合并响应猜测；`MERGE`/`REBASE` 或方式不可读时按钮禁用、直接 API
409 并返回 `merge_queue_method_unsupported`/`merge_queue_method_unknown`，worker 执行前
再次复核。GraphQL 查询使用官方 schema 的 `mergeCommit { oid }`（`PullRequest` 没有
`mergeCommitSha`），实际发送的查询与 mutation 由 `apps/api/test/merge-graphql-schema.test.ts`
对照官方 schema 抽取的 fixture 校验。操作状态为
`pending`/`merging`/`enqueued`/`dequeued`/`merged`/`failed`/`superseded`；队列检查失败把
同一 head 移出但 PR 仍开放时标记 `dequeued` 并保存原因，成员修复后可用新请求重试。
只有真实 `merged` 才显示成功。入队可重试错误受次数上限约束，且响应丢失时先读取真实队列
条目：若回读显示批准的 head 已合入，直接保存实际 merge commit SHA 为 `merged`；若已换成
另一 head 合入，则旧操作 `superseded` 并单独记录外部合并。正常轮询写回 `enqueued` 时释放
租约，使下一次轮询按 5 秒间隔进行。合并超时先回读 PR，若远端已合并则按 `merge_commit_sha` 收敛，
避免重复合并。阶段 5 的回滚 PR 复用同一资格判断、操作表（`kind='rollback'`）和执行路径。

执行使用数据库租约：领取时原子写入 `lease_token`/`lease_expires_at`，只有租约仍有效的
worker 能推进操作；租约过期被接管后，旧 worker 的迟到回写不能覆盖 `merged`/`failed`/
`superseded`/`dequeued` 终态；enqueued 轮询分别判断轮询间隔与进行中的租约。并发点击按 `(repository, pr, head)` 合并为一项操作并保留首个有效请求
账号；`client_request_id` 幂等键同时绑定发起账号、仓库、发布记录和 PR，重用同一键请求另一条
PR 返回 409，且不会改变第一条 PR 的已有（含失败）操作。重试更新只允许从
`failed`/`superseded`/`dequeued` 原子转换，竞争失败时读回当前操作，不覆盖已被 worker
领取的请求人或租约。

审计字段：`source_owner_id`（任务发起账号）、`requested_by`（首个有效请求合并账号）、
`execution_login`/`execution_id`（GitHub 执行身份）、`expected_head_sha`（批准的 head）、
`merged_sha`/`merged_at`（仅当批准的 head 实际合并时写入）、`enqueued_at`、
`lease_token`/`lease_expires_at`、`created_at`/`updated_at`、`message` 与 `response`
（GitHub 合并/入队应答）。团队动态投影同时保存 `merged_sha` 与 `merged_at`，供阶段 5 回滚
定位真实源 PR 与落地 SHA。

## 阶段 5 回滚、跨阶段验收与发布交接

阶段 5 增加三张/组结构：`0032_rollback_requests` 新建 `rollback_requests`（一次成员发起的回滚
及其完整历史），`0033_rollback_projection` 给 `organization_publications` 增加只读投影列，
`0034_rollback_merge_link` 给 `publication_merge_operations` 增加 `rollback_request_id`。
回滚 PR 的合并仍走阶段 4 的同一套资格判断、SHA 绑定、审批与机器人 squash 执行路径。

| 接口 | 请求 | 响应/约束 |
| --- | --- | --- |
| GET /api/v1/organizations/:id/activity/:activityId/rollbacks | 无 | 仅组织成员。返回该 PR 的回滚历史（新的在前，包含已关闭未合入的记录）、`canInitiate` 与全部拒绝原因。每项含回滚状态、发起账号、原 PR 编号/URL、原合并 SHA、目标分支、**恢复目标 SHA（`restoreTargetSha`）**、回滚 PR、`diffHeadSha`、回滚 PR 差异、阶段 4 `eligibility`、最近一次回滚合并操作。 |
| POST /api/v1/organizations/:id/activity/:activityId/rollbacks | `{clientRequestId}` | 仅组织成员。服务端从已发布行读取原 PR 与目标分支，并用 GitHub 重新确认原 PR 已合并、读取实际 squash 提交（`merge_commit_sha`）；浏览器不能传 PR、仓库或 SHA。已有进行中回滚（`pending/creating/conflict/open`）时复用同一记录并返回 `reused:true`；同一 `clientRequestId` 幂等；已关闭/失败的历史保留但不阻止新回滚；原 PR 已实际回滚后返回 409。返回 202。 |
| POST /api/v1/organizations/:id/activity/:activityId/rollbacks/:rollbackId/merge | `{clientRequestId, headSha}` | **仅已通过管理员 Passkey 解锁的管理员**（普通成员 403）。回滚 PR 走阶段 4 相同的资格判断（必需 CI、SHA 绑定、审批、分支规则、merge queue、GitHub 可合并状态），不满足时 409 且不创建操作；满足时创建 `kind='rollback'` 并记录 `authorized_by/authorized_at`，由同一 worker 以完整 head 请求 squash 合并。 |
| GET /api/v1/organizations/:id/activity/:activityId/recovery-guide | 无 | 仅组织成员。分别给出代码、数据库迁移、部署三类恢复说明；代码部分给出恢复目标 SHA、回滚 PR 与分支；数据库部分读取原 squash 提交是否新增 `packages/db/migrations/*.sql`，读不到时明确写「无法确认」。 |

回滚的语义是**整棵 Git tree 重置**，不是文本反向应用：

- 恢复目标是原 PR 实际 squash 合入提交（`sourceMergedSha`）的**第一父提交**（`base_parent_sha`）。
- 回滚分支从目标分支**当前 tip** 创建，只有一个提交，其 tree 就是恢复目标的 tree；因此合入后
  目标分支的 Git tree 与恢复目标完全一致，目标版本之后的改动也随之撤销。
- 不做三路行合并、不判断冲突解法、不做自动完整性或行为等价判定；验收只看**实际合入提交的 Git
  tree** 是否与恢复目标一致。
- **合入必须得到指定 tree**：GitHub 会把 PR squash 到**当前**目标分支，所以（a）候选 head 的
  tree 必须仍等于恢复目标 tree，（b）目标分支 tip 必须仍是创建回滚时的基线。任一变化都会让
  合并得不到指定 tree，因此 `canRequestMerge`、直接 API 与 worker 都拒绝，要求重新发起回滚并
  重新授权（`rollback_tree_changed` / `rollback_base_moved`）。
- **合入后按实际 SHA 核对**：只有实际合入提交的 tree 等于恢复目标才标记「已回滚」；外部或队列
  合入得到别的 tree 时记为失败并保存实际 SHA 与说明，团队动态不会声称已回滚。
- **重试按本请求识别远端对象**：分支名带本回滚请求 id；重试按该 ref＋恢复目标 tree＋创建基线
  识别已创建的 ref/PR 并复用，不会认领同名旧 PR，也不会重建一个不同 SHA 的提交。
- 差异与授权针对同一个 head：`pullRequest.headSha`、`diffHeadSha` 与 `files` 来自同一份读取；
  读取期间 head 变化或读取失败时不渲染差异并提示刷新，避免授权没看过的版本。

## 回滚语义与权限边界

- 回滚把目标分支恢复为**原 PR 合入前的版本**：恢复目标是该 PR 实际 squash 合入提交
  （`sourceMergedSha`）的**第一父提交**。回滚 PR 基于目标分支**当前 tip** 创建，合入后目标分支
  的完整 Git tree 与该恢复目标一致；目标版本之后落在该分支上的改动也会随恢复一起撤销。
- 不判断「只撤销原 PR」、不做文本三路合并、不做冲突解法、不做行为等价或自动完整性判定；
  验收只看实际合入提交的 Git tree 是否与恢复目标一致。
- 五名成员都可以**发起回滚、跟踪状态、查看差异**。**合并由管理员复核并授权**：只有 `role =
  admin` 且该会话已通过管理员 Passkey 解锁的账号，才能对**当前完整 head** 请求合并；按钮
  （`canRequestMerge`）、直接 API（普通成员 403）与后台 worker 执行同一规则。
- 沿用阶段四的必需 CI、仓库审批、GitHub 可合并状态与完整 head SHA 绑定；只有实际合入才标记
  「已回滚」，并保留发起人、授权管理员、确认 head、执行身份与实际合并 SHA 的审计。
- **差异与授权针对同一个 head**：概览返回的 `pullRequest.headSha`、`diffHeadSha` 与差异都来自
  同一份读取；读取期间 head 变化或读取失败时不渲染差异并给出提示，避免授权没看过的版本。

## M6 用户确认完成、`⋯` 菜单与真实审批

本轮在 `0040_giant_omega_sentinel` 增加 `task_approvals`，给 `task_links` 增加
`runtime_ended`、完成确认、重开与待审批计数，给 `task_operations` 增加 `requested_by`，
并新增 `task_operation_kind` 值 `complete`/`reopen`/`approval`。迁移可重复执行；
`task_approval_state` 与三个新操作值在回滚后仍保留（PostgreSQL 不能安全删除枚举值，
旧代码不会写入它们）。

平台任务（workspace Trigger，以及按部署要求启用执行准入的 GitHub 导入任务）的 runtime
Ticket 记录 `reviewRequired`。执行器以 `ready` 结束时不再直接结束 Ticket，而是保持打开并
投影为 `awaiting_review`：会话仍可发消息，追加指令走同一 Ticket 的新 Input/Assignment。
只有所有者确认完成时才以 `by='human', outcome='completed'` 结束；PR 合并/关闭仍按原规则
结束。旧版本已经因 `ready` 结束的历史 Ticket 保持 `completed`，不会被追溯改写。

| 接口 | 请求 | 响应/约束 |
| --- | --- | --- |
| POST /api/v1/tasks/:id/complete | `{expectedVersion,clientCommandId}` | 仅会话所有者；仅 `awaiting_review` 且无待审批事项。写入 durable `complete` 操作，dispatcher 调 Bridge `POST /bridge/v1/tickets/:id/complete`；runtime 以人确认结束同一 Ticket。成功后任务 `completed`，记录 `completed_confirmed_at/by` 与 runtime `ended`；同一命令幂等，重复点击不重复结束。已合并、关闭、丢弃或停止的 Ticket 拒绝；runtime 不可达时操作失败并保留待确认态。 |
| POST /api/v1/tasks/:id/reopen | `{expectedVersion,clientCommandId}` | 仅所有者；仅 `completed` 且 runtime 结束原因为 `completed`（不是 merged/closed/stopped/dropped）。写入 `reopen` 操作并带执行租约准入；runtime 清 `ended`、保留 Ticket/工作区/历史并新建等待指令的 Assignment。成功后 `reopen_count+1`、记录 `reopened_at/by`、清空 `runtime_ended`；同一 Ticket 可继续发指令。已合并任务按产品决定不能重开，应新建关联任务。 |
| GET /api/v1/tasks/:id/approvals | 无 | 仅所有者；返回该任务的真实审批请求（含运行时 id、动作、说明、状态、请求时间、决定账号/时间/备注/操作 id 与 runtime 证据）。请求只从 Bridge 事件写入，浏览器不能创建审批项。 |
| POST /api/v1/tasks/:id/approvals/:approvalId | `{expectedVersion,clientCommandId,decision:'approved'\|'rejected',note?}` | 仅所有者；仅 `pending`。写入 durable `approval` 操作（含运行时 approvalId、决定、备注、`requested_by`），dispatcher 调 Bridge `POST /bridge/v1/tickets/:id/approvals/:runtimeApprovalId` 并带执行租约。runtime 记录决定、把决定作为 Input 送交 worker，并保留 `operationId`；平台在操作成功后写 `decided_by/decided_at/decision_note/decision_operation_id` 并减少待审批计数。相同命令与 payload 幂等；已按另一决定处理返回 409；未知审批 404。 |

审批来自执行器新增的 `orchestrator_request_approval` 工具（仅执行态 worker 可用）：
worker 记录动作、原因和可选稳定 request id，平台显示「处理审批」；批准/驳回后 worker
在下一轮收到明确决定。没有待审批事项时菜单不显示该项。Bridge capabilities 增加
`complete`/`reopen`/`approvals`，旧 runtime 不声明时平台不显示对应操作。

`⋯` 菜单按服务端 `availableActions` 渲染：始终可「查看任务详情」，`awaiting_review`
且无待审批时可「标记完成」，`completed` 且未合并时可「重新打开」，有待审批时显示
「处理审批」。所有动作都经真实 API 与 runtime，不以静态按钮或假数据代替。

## 仓库、任务与消息

| 接口 | 主要字段与语义 |
| --- | --- |
| GET /api/v1/github/repositories | 专用账号当前可访问仓库，分页；没有全量可见性时支持输入owner/name检查 |
| POST /api/v1/repositories | `{fullName}` → repositoryId；校验repo存在与所需读写权限，异步准备配置 |
| GET /api/v1/repositories | **M2 已实现只读列表**；M5 每项增加 `runtime`（生命周期、原因、等待对象、监听、执行名额、动作）；M6 每项再增加 `checkCommands`（`null` = 使用 supervisor 全局默认）；M3 兼容行仍可按 `BRIDGE_REPOSITORY` 绑定（不存秘密） |
| GET /api/v1/github/repositories | **M5-A 已实现**：专用 GitHub 账号查询可见仓库（`q`/`limit`），返回默认分支、私有标记与 push/admin 权限 |
| POST /api/v1/repositories | **M5-A 已实现**：`{fullName, checkCommands?}`；真实权限校验、重复 409、创建后由 supervisor prepare/wake；不可访问 403。`checkCommands` 为 1–8 条单行命令，省略 = 继承 supervisor 默认 |
| POST /api/v1/repositories | **M6-C A 已实现**：创建后 supervisor 在仓库层准备一份可复用的 Git 副本（bare mirror），异步报告 `preparing/ready/failed`、阶段与 Git 进度；副本就绪前不创建新执行。 |
| POST /api/v1/repositories/:id/prepare | **M6-C A 已实现**：仓库层重试/刷新 Git 副本，只提交 repositoryId；返回 202 与 `runtime.preparation`。准备中的重复点击合并到同一任务，不重复克隆。 |
| GET /api/v1/repositories/:id/runtime | **M6-C A 扩展**：增加 `preparation {state,phase,progress,detail,startedAt,finishedAt,attempts,headCommit}`；`actions` 增加 `prepare`（准备中禁用，失败时为「重试准备仓库副本」）。 |
| PATCH /api/v1/repositories/:id | **M6（ISS-63）已实现**：只接受 `{checkCommands: string[] \| null}`；`null` 清除仓库覆盖、回到 supervisor 的 `REVIEW_CHECK_COMMANDS`；仅 owner 可改；变更写 `repository_audit_events`（actor、from、to）；空数组/非法值 422 |
| GET /api/v1/repositories/:id/runtime | **M5-A 已实现**：单仓库生命周期投影与允许动作 |
| POST /api/v1/repositories/:id/wake | **M5-A 已实现**：只提交 repositoryId；忙时返回排队状态，不承诺立即在线 |
| POST /api/v1/repositories/:id/sleep | **M5-A 已实现**：有活动任务/命令或保留后台服务时返回 200 + `accepted:false` 与原因；停止未证明全部进程退出时保持 `stopping/stop_failed` 并返回 `accepted:false`，动作 `retry_stop` 可重试；不伪报停止 |
| GET /api/v1/repositories/:id/models | **M3 已实现**：经仓库 Bridge 读取 Harness 已配置模型白名单（provider/model/displayName/reasoningEfforts），不返回 API Key；运行时不可达返回 503 |
| 新执行准入 | **M6-C A 已实现**：`POST /conversations`（execute）、讨论转执行与失败重试在 supervisor 已配置时要求 `runtime.preparation.state='ready'`；准备中/失败返回 409 与可读原因，不通过延长任务超时绕过。 |
| Bridge `task.progress` | **M6-C A 扩展**：Executor 在 checkout 开始、成功、失败/超时、worker 启动时追加中文进度（含阶段与「worker 未启动」），经既有 `task.progress` 事件进入会话；不新增事件类型。 |
| GET /api/v1/repositories/:id/branches | **M4-UX 已实现**：经 Bridge `GET /bridge/v1/branches` 读取分支；运行时不支持该能力时返回 `status:'unsupported'` 与空列表，不以错误冒充 |
| GET/PUT/DELETE /api/v1/repositories/:id/preferences | **M4-UX 已实现**：每仓库默认执行方式、分支、模型与推理强度；GET 返回 saved 与 effective（仓库默认兜底），PUT 经模型目录/分支列表校验，失效值 422、运行时不可达 503，不落库；偏好只影响新任务，旧任务冻结值不变 |
| POST /api/v1/repositories/:id/wake | 返回调度operationId，忙时queued，不承诺立即在线 |
| GET /api/v1/repositories/:id/branches | 分页分支列表 |
| GET /api/v1/repositories/:id/models | Harness已配置且可用的模型标识，不返回API Key |
| POST /api/v1/conversations | **M4 已实现**：`{repositoryId,mode:'work',executionMode:'execute'\|'discuss',baseBranch,model:{provider,model,reasoningEffort?}\|null,clientRequestId}`；同一 `clientRequestId` 相同 payload 返回原会话，不同 payload 409；`discuss` 创建只读讨论任务 |
| GET /api/v1/conversations | **M3 已实现**：按仓库列出会话与任务投影；M4-UX 增加 `cursor` 分页与 `nextCursor`/`hasMore`，游标绑定仓库，跨仓库复用返回 422 |
| GET /api/v1/activity | **M6-B 已实现**：`limit`/`beforeSeq` 读取当前所有者的持久活动提醒（需要回复、待审阅、已完成、失败）及正在执行的任务；提醒 `id` 是持久事件 id，客户端以它作为浏览器通知去重键；`nextCursor` 为更早页的 `beforeSeq` |
| GET /api/v1/history/search | **M6-B 已实现**：`q`（最长 2000，参与检索的前 200 字）、`repositoryId`、`state`（任务状态或 `none`）、`cursor`、`limit`；标题与消息正文按字面 `ILIKE` 匹配（`%`/`_`/`\\` 转义），结果按 `(updated_at,id)` 倒序；游标绑定关键词、仓库、状态与所有者，跨查询复用 422；只返回当前所有者会话 |
| POST /api/v1/cleanup/preview | **M6-B 已实现**：干跑 7 天清理，返回 `run`（路径、真实原因、大小、可删除/跳过统计）并持久化审计；候选必须 `state=completed`、持久完成事件早于保留期，PR 状态由真实 `gh` 读取为 `merged` |
| POST /api/v1/cleanup/execute | **M6-B 已实现**：`{runId}` 只接受同一所有者的未过期预览；执行前再次核对任务状态、合并状态、保留期与 supervisor 的真实 worktree 状态；重复执行返回原结果；每项独立记录 removed/skipped/failed/already_cleaned |
| GET /api/v1/cleanup/runs | **M6-B 已实现**：当前所有者最近的预览/执行审计，含每项路径、原因、大小与结果 |
| GET /api/v1/conversations/:id | **M3 已实现**：会话、冻结字段与任务投影 |
| POST /api/v1/conversations/:id/messages | **M3 已实现**：`{clientMessageId,text,replyToMessageId?}` → 202 `{message,duplicate:false}`；相同幂等键与 payload 返回 200 原结果，不同 payload 409；message 与 delivery 同事务写入 |
| GET /api/v1/conversations/:id/messages | **M3 已实现**：游标分页，包含方向/kind、回复关联、来源与投递状态；M4-UX 使用 `(createdAt,id)` 不透明游标，支持 `before`（更早）与 `after`（更新），返回 `nextCursor`、`newerCursor`、`hasMore`、`hasNewer`；同时间戳由 id 决胜，游标不匹配返回 422 |
| GET /api/v1/conversations/:id/messages/:messageId | **M4-UX 返修**：返回 `{message}`，含当前投递/read 投影；消息不属于该会话或不存在返回 404；供 SSE `message.delivery_changed` 就地刷新已加载行 |
| POST /api/v1/tasks/:id/start | **M4 已实现**：`{planRevision,expectedVersion,clientCommandId}`；同一会话/工作目录/PR 只读讨论→执行；记录 `planRevision` 与已冻结 `baseCommit`；202 返回 operation |
| POST /api/v1/tasks/:id/stop | **M4 已实现**：`{expectedVersion,clientCommandId}`；幂等进入 `stopping`，经 Bridge `pause`，有停止证据后才变 `stopped`；不是上游终态 stop。`blocked` 且 `stopEvidence.nextStep === 'recheck-stop'` 时同一命令改为核对原暂停操作：绑定原 operation 与租约代次，确认后原子结清并允许 resume，未确认保留 `blocked` 并给出下一步 |
| POST /api/v1/tasks/:id/resume | **M4 已实现**：`{expectedVersion,clientCommandId}`；只允许 `stopped`，dispatcher 重新取得仓库租约并核验现场后调用 Bridge `resume`；同一暂停只能成功 resume 一次 |
| POST /api/v1/tasks/:id/retry | **M4 已实现**：失败/受阻重试，经 Bridge `retry`，与人工停止的 resume 分开 |
| GET /api/v1/tasks/:id/artifacts | **M3 已实现 PR 引用**：Bridge 投影的 `pull_request` 产物 |
| GET /api/v1/tasks/:id/review | **M6-A 已实现**：读取已持久化的 `diff` / `check_report` 产物，返回变更（文件、增删行、逐文件 patch）、检查运行（命令、exit code、时间戳、输出末尾）、提交（完整 SHA、分支、提交说明）与 PR 号 + 状态；未采集时返回 `state:'unavailable'` 与原因，不用推断值 |
| POST /api/v1/tasks/:id/review/changes | **M6-A 已实现**：经宿主 supervisor 读取任务 worktree 的真实 `git status` / `git diff`（含未跟踪文件）与 HEAD，一并查询 GitHub PR 状态，写入 `diff` 产物后返回同一投影；worktree 已清理返回 `state:'cleaned'` |
| POST /api/v1/tasks/:id/review/checks | **M6-A 已实现**：经宿主 supervisor 在任务 worktree 运行配置的检查命令（默认 `pnpm check`），记录每个命令的 exit code、起止时间、耗时与输出末尾，写入 `check_report` 产物 |
| 宿主 supervisor review | **M6-A 已实现，ISS-63 扩展**：`POST /control/v1/instances/:repositoryId/review/{worktree,changes,checks}`，请求只带 `ticketId`；目录由 supervisor 自己的 `WORKTREE_ROOT`/profile 解析，检查命令来自该仓库的 `repositories.check_commands` 或 supervisor 的 `REVIEW_CHECK_COMMANDS` 默认值，浏览器与 API 都不传路径或命令 |
| 宿主 supervisor cleanup | **M6-B 已实现**：`POST /control/v1/instances/:repositoryId/cleanup/{inspect,delete,trash}`，请求只带 `ticketId`；supervisor 用 `realpath` 校验目标严格位于 `WORKTREE_ROOT/<profile>` 内，拒绝非 git 顶层、有未提交/未推送改动、被进程占用或 `index.lock` 存在的目录；删除先把目录原子重命名到 `.cleanup-trash/` 再递归删除，失败只留下隔离目录；linked worktree 在重命名后对其 common git dir 执行 `git worktree prune`，结果记录为 `worktreePruned`/`worktreePruneError` |
| GitHub 汇入 | **M4 已实现**：Bridge `ticket.imported` 事件按 `(repository, source='github', external_id)` 建立/复用 Work conversation，并按 `(repository, upstream_ticket_id)` 绑定唯一 task；重复事件不重复建单 |
| POST /api/v1/conversations/:id/attachments | **M6-A 已实现**：multipart 单文件字段 `file`；单文件 ≤10 MiB，只接受图片（PNG/JPEG/WebP/GIF）与文本类（txt/log/md/json/yaml/csv/源码等）；超限 413、类型不符 422、空文件 422、未登录 401、他人会话 404，且拒绝时不落库也不落盘；返回 `{attachment}`，含 `id`、文件名、MIME、字节数、sha256 与下载地址，不自动执行 |
| GET /api/v1/attachments/:id | **M2 已实现、M6-A 收紧**：鉴权下载；`Content-Disposition: attachment`、`nosniff`、`CSP sandbox`，HTML/SVG 以 `application/octet-stream` 下发，不内联执行 |
| POST /api/v1/conversations/:id/messages `attachmentIds` | **M6-A 已实现**：引用本会话尚未发送的附件，最多 20 个、总量 ≤25 MiB；跨会话或已发送的 id 返回 422 且整条消息不落库；消息与附件在同一事务内绑定，消息列表与详情返回 `attachments` |
| GET /api/v1/conversations/:id/attachments | **M6-A 已实现**：本会话尚未随消息发送的草稿附件列表，供重新打开输入框时恢复；只返回本人仓库下的会话 |
| 附件与执行器 | **M6-A 明确未传**：上游 Source 的 Trigger 没有附件字段，平台不把附件内容塞进消息正文，也不伪造已投递；附件保存在平台存储并随消息展示，投递到 runtime 属于后续单（需要上游 Bridge 补丁与能力协商） |

**仓库检查命令（ISS-63）**：命令存在 `repositories.check_commands`（JSONB，`null` = 继承）。宿主 supervisor 用现有数据库连接直接读取该列，**不接受控制接口传入的命令**；仓库值非法或为空时检查 fail-closed（422），不会回退到默认命令，也不会静默跳过。`REVIEW_CHECK_TOTAL_TIMEOUT_MS`（默认 900s）约束一次检查所有命令的总时长，平台到 supervisor 的客户端超时为 960s；`REVIEW_CHECK_TIMEOUT_MS` 不得大于总预算，配置阶段就会拒绝。

建会话返回pending直到任务接单；task_links在接单后填upstreamTicketId，不能把Trigger stored视为Ticket已创建。conversation创建时锁仓库/分支选择，正式执行前解析并记录baseCommit；为避免讨论期间分支移动，执行同一已记录快照或显式要求刷新计划，禁止悄悄换起点。

## M6-B 通知、历史与清理实现边界

- **通知固定为浏览器 Web Notification + 站内活动中心**，不实现 Service Worker/Web Push。系统通知只消费 `GET /api/v1/events` 的 `workspaceEvent`；不轮询伪造。活动中心从 `GET /api/v1/activity` 读取持久事件，网页关闭后重新打开仍可补看未读。
- 通知类别映射：`task.question` / `waiting_input` → 需要回复；`awaiting_review` → 待审阅；`completed` → 已完成；`failed` / `blocked` / `closed_unmerged` → 失败/受阻；`task.progress` 与普通消息不弹系统通知。
- 去重键是持久事件 `id`（也是 SSE 的稳定事件 id）。去重记录保存在浏览器 `localStorage`（7 天/1000 条上限），跨标签页用 Web Locks 串行化“检查并占用”，因此同一事件在重连、刷新、多标签页下最多弹出一次；活动未读状态另以本机已读 id 记录。
- 通知权限只在设置页由所有者显式点击申请；未授权/拒绝时给出可操作提示，不阻塞主流程，也不在拒绝后重复请求。默认“仅后台”，可切换“从不/总是”并逐类别开关。
- 通知点击携带 `{conversationId,repositoryId}`，前端切仓库并定位会话；若目标在当前仓库则直接选中。
- 历史搜索是只读查询：先按 `conversations.owner_id` 限定所有者，再按仓库、任务状态与关键词过滤；关键词按字面 ILIKE（转义 `%`、`_`、`\`），空/超长/特殊字符均返回正常结果而非 500。游标复用 `conversation` keyset 编码，scope 含全部过滤条件与关键词哈希，保证同一游标不重不漏且不能跨查询复用。
- 清理的 7 天保留期从**持久完成事件** `task.state_changed` 且 `payload.task.state='completed'` 的 `occurred_at` 起算；不是 PR `mergedAt`，也不是文件 mtime。没有该事件时回退 `task_links.updated_at`。预览 `reason` 与界面文案统一使用「已完成 N 天」/「保留 7 天（自任务完成）」。只有 `state=completed` 且真实 PR `merged` 的任务进入候选。平台先干跑生成审计与 `runId`，所有者确认后才执行。执行时重新读取 PR 状态与 supervisor 真实目录，未合并、有未提交/未推送改动、被进程占用、非 git 顶层或解析后越界的一律跳过。路径只由 supervisor 解析，浏览器与 API 不传路径；删除采用“先原子移入隔离区再删除”，失败只留下隔离目录，重复执行幂等并返回原结果。
- 清理不删除会话、消息、报告、附件、PR 或远端分支；只删除本地 worktree。预览 15 分钟内有效（可配置），过期需重新预览确认。

## 事件协议

共享 `GET /api/v1/events` 为当前所有者传事件，支持Last-Event-ID和首次after游标。避免每个任务同时打开独立连接。SSE心跳不写业务事件；重连先补发持久记录，再接实时流，无缝处理二者交界。

```ts
type WorkspaceEvent = {
  id: string;
  seq: string;
  type: 'message.created' | 'message.delivery_changed'
    | 'task.linked' | 'task.state_changed' | 'task.progress'
    | 'task.question' | 'artifact.created' | 'runtime.state_changed';
  repositoryId?: string;
  conversationId?: string;
  taskId?: string;
  occurredAt: string;
  data: unknown; // 实现中用discriminatedUnion替代unknown
};
```

任务展示状态：pending_admission / discussing / queued / running / waiting_input / awaiting_review / stopping / stopped / blocked / failed / completed / closed_unmerged / not_accepted。消息状态：stored / delivering / delivered / read / failed；delivered和read均要求实际执行器证据，缺证据停留在前态。

M4-UX 不新增事件类型；历史分页与草稿都在既有消息/投递投影上工作。M4 新增的枚举与投影保持在上述集合内：讨论态 `discussing`；人工暂停 `stopping`（意图已记录）→ `stopped`（运行时已给出停止证据）；暂停期间新消息保留 `stored`，resume 后投递。conversation 增加 `source`（`web|github`）、`externalKey`、`externalUrl`、`planRevision`；task 增加 `planRevision`、`stopRequestedAt`、`stoppedAt`、`stopEvidence`、`lastOperation`。完整语义见 [`M4-EXECUTION-CONTROL.md`](M4-EXECUTION-CONTROL.md)。

M3 实际映射：`stored`=平台消息与 delivery 同事务写入；`delivering`=dispatcher 已领取租约；`delivered`=Bridge `POST /bridge/v1/triggers` 返回 `stored|duplicate`（执行器已接收 Trigger）；`read`=worker Session 的 `user/message` 已落盘且 `Ticket.inputs[].readAt` 经 `message.read` 回报；`failed`=平台侧永久拒绝。HTTP 202 与 Trigger 入库都不会推进到 `read`。

`GET /api/v1/events` 在 M3 已实现：先按 `Last-Event-ID`/`after` 回放持久事件，再以 PostgreSQL 轮询（1 秒）补齐跨进程事件，进程内 bus 只用于即时唤醒；每 15 秒心跳。断线重连按 event id 补齐，不依赖进程内 EventEmitter 作为唯一存储。SSE 失效时重新校验登录；服务端主动撤销会立即中断流，不只依赖首次连接检查。M6-B 的浏览器通知消费同一事件，以事件 `id` 去重，正文是固定类别摘要，点击定位会话；`GET /api/v1/activity` 提供持久活动补看。

## Bridge 机器协议

Bridge位于受控superagent fork中，只对回环/私网开放，并校验机器身份与仓库绑定。API服务不代理任意上游URL。

| 接口 | 语义 |
| --- | --- |
| GET /bridge/v1/capabilities | protocolVersion、upstream制品标识、支持的pause/model/readOnly/event能力；缺能力禁止显示可用按钮 |
| POST /bridge/v1/triggers | `{id,conversationId,messageId,actorId,text,replyToId?,attachments?,executionSpec}`；可信平台构造actor/addressed，实例核对repo |
| GET /bridge/v1/events?after= | 可补发的适配事件，持久cursor；不能依赖进程内EventEmitter作为唯一存储 |
| GET /bridge/v1/tickets/:id | 权威状态快照、assignment/session引用、版本和可操作集合 |
| POST /bridge/v1/tickets/:id/pause | 持久暂停意图，取消并等待后台活动；返回operationId |
| POST /bridge/v1/tickets/:id/resume | 原Ticket可恢复状态，重新门控并新Assignment或已验证的续执行路径 |
| POST /bridge/v1/tickets/:id/retry | 调用已验证的上游失败重试逻辑 |
| GET /bridge/v1/operations/:id | queued/running/succeeded/failed及完成证据 |
| GET /bridge/v1/models | 可配置模型，避免泄露供应商密钥 |
| POST /api/internal/v1/runtime-events | **M3 已实现**：Bridge 向平台推送 Channel 回复/问题；独立机器 Bearer 认证，`(conversation_id, source_event_id)` 唯一索引去重，重复回调返回原成功 |

executionSpec只接受平台已授权和冻结的modelId/baseCommit/mode。人工暂停期间自动来源事件可记录但不唤醒；显式resume重新校验授权。旧上游stop不作为可恢复暂停的别名。

平台内消息+delivery同事务写；Bridge receive去重；回调平台提交成功才返回sent。网络超时抛出以便上游Outbox重试，重复回调返回原成功。ticket映射尚未产生时保留pending，不循环创建新Trigger。

M3 实现细节见 [`M3-BRIDGE-PROTOCOL.md`](M3-BRIDGE-PROTOCOL.md)：trigger id 为 `workspace:<平台消息 id>`；平台 dispatcher 用 `FOR UPDATE SKIP LOCKED` 领取并重试；Bridge 事件日志 append-only、fsync、单调 seq；平台 cursor 与事件投影同事务提交。

Bridge 触发器新增可选 `sharedRepository`：共享组织仓库为 true，旧单 owner 个人仓库**省略该字段**（旧 strict Bridge 兼容）；Runtime 的共享模式一经设置永久 latched 并持久化，之后旧个人 Trigger 也不能跳过 actor 边界。组织绑定在开放成员访问前使用仓库级凭据调用 `POST /bridge/v1/mode`（`{sharedRepository:true}`），Runtime 持久化后才确认；凭据解析、连接或确认失败时绑定 409，尚无 Runtime 行的首次绑定由 Supervisor 准备并自动启动共享 Runtime，确认前保持 provisioning 且不绑定组织。新建共享 Runtime 仍需按仓库固定的低权限 UID/GID、broker socket/helper 与该仓库可用的 GitHub App 安装凭据。确认提交时同步写入仓库级 `repository.shared_bound`，使在线成员重新读取仓库列表和发布能力。协议 schema 与 RuntimeClient 接受该字段。M4 机器协议增量见 [`M4-EXECUTION-CONTROL.md`](M4-EXECUTION-CONTROL.md)：`tickets/:id/{pause,resume,start,retry}`、`GET /operations/:id`、`ticket.paused` / `ticket.imported` 事件、`targetTicketId` 续接和讨论只读执行约束。

## 上游真实接入点与差异

本地快照 `src/sources/kind.ts` 定义SourceKind、SourceChannel；`sourceContext(ctx.orchestrator,kind)` 获取上下文，等待ready/configured后 `receive(trigger)` 返回stored/duplicate/filtered。`ctx.orchestrator.sources.register(kind)` 返回卸载函数。SourceChannel.send接收host与OutboundMessage，返回sent/gone，临时错误抛出。

上游 package exports不公开完整Source宿主类型，因此在固定源码树增加 `src/sources/workspace.ts` 与构建入口、package exports、cordis patch；将源码相对import与Fork一起构建。具体Trigger/ChannelRef字段逐项照固定版本类型生成，禁止照本文自行猜shape。

原面板 `GET /orchestrator/api/tickets`、`GET /orchestrator/api/tickets/:id`、`POST /orchestrator/api/tickets/:id/stop`、`POST /orchestrator/api/tickets/:id/retry` 有loopback+same-origin限制；不要通过伪造Origin绕过来当新机器协议。原stop结束Ticket，retry只允许开放受阻Ticket；暂停继续需持久化补丁和恢复测试。

执行准入覆盖launch、deliver唤醒、恢复及人工额外slot；租约含fencing token，过期不能仅凭时间启动第二个worker，先证明旧执行已停止。宿主supervisor执行端检查租约，避免平台失联后双执行。上游事件agent/inbox/claimed、session/event只能在已证明写历史后标read。

## 必须完成的契约测试

相同key不同payload返回409；challenge双消费只有一个成功；发送后断网重投仅一个Trigger；Channel已落库但回执丢失重试不重复消息；SSE补发不漏交界事件；暂停重启不唤醒；租约失联不双执行；两个实例共享GitHub账号互不吞消息；不可用模型拒绝且不回退到未知模型；readonly无写凭据与写工具；切仓库不改变现有任务。
