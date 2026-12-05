# 阶段 3 交接：发布 Issue、Superagent 编程与独立 PR

起始基线：`main@87256f37d991c74c33b84f38b69bd50d7218624e`（阶段 2 / PR #122）。
分支：`agent/stage-three-publish-db142c02fc5a`。阶段 3 延续五账号、组织共享仓库和私人任务边界，
新增「提 Issue 并开始 / 先讨论」双入口、确认快照后由机器人创建 Issue、独立私人任务与单一入口 PR
的对应关系。正式生产部署、App 安装身份和成员请求机器人合并仍属于后续阶段。

## 交付物

| 项目 | 位置 |
| --- | --- |
| 迁移与回退 | `0029_panoramic_dakota_north`（发布操作、远端对象映射、活动投影字段）、`0030_far_edwin_jarvis`（独立 PR 轮询游标）及各自 rollback |
| 发布操作/映射 schema | `packages/db/src/schema/publication-operations.ts`、`packages/db/src/schema/published-task-links.ts`、`packages/db/src/schema/organization-publications.ts` |
| 共享契约 | `packages/contracts/src/publications.ts`、`organizations.ts` 的 Issue/PR 数字 ID |
| GitHub 发布身份 | `apps/api/src/github/publish.ts`（仅 App installation token；缺配置时显示待配置并拒绝发布，Issue 标记持续分页核对） |
| 发布域与恢复 | `apps/api/src/domain/publications.ts`（幂等创建、远端成功后本地事务、15 秒核对、PR 回填） |
| API | `apps/api/src/routes/publications.ts`，`apps/api/src/app.ts` 后台核对 worker |
| dispatcher | `apps/dispatcher/src/sync.ts`：共享仓库按远端对象映射关联；PR 投影与 `published_task_links` 写入 |
| Web | `apps/web/src/lib/taskDrafts.ts`、`shell/NewTaskPanel.tsx`、`PublicationDialog.tsx`、`WorkbenchHome.tsx`、`ConversationPane.tsx`、`WorkspaceShell.tsx` |
| 测试 | `apps/api/test/integration/publications.integration.test.ts`、`publications-domain.integration.test.ts`、`apps/dispatcher/test/integration/publication-mapping.integration.test.ts` |
| 视觉证据 | `docs/evidence/org-collab/stage-3/` |
| 契约更新 | `docs/API-CONTRACTS.md`「阶段 3 发布 Issue、独立任务与独立 PR」 |

## 用户路径

1. 组织共享仓库的 Workbench 显示「提 Issue 并开始」和「先讨论」。两个入口读写同一份
   `owner + repository` 私人任务草稿（标题、正文、上次入口）；切换入口、关闭预览再打开都保留。
2. 「提 Issue 并开始」填写标题/正文后进入发布预览：显示目标组织与仓库，标题/正文可逐字修改；
   只有点击「发布到 GitHub 并开始」才提交确认快照。私人附件和消息不进入 Issue。
3. 「先讨论」创建只读私人讨论任务并把需求作为首条消息；讨论期间不创建 GitHub 对象。确认方案后
   在会话头点「发布到 GitHub 并开始」，预填讨论标题/需求正文，可编辑后发布。
4. 发布成功后进入同一私人任务：Issue 编号/URL 已保存，任务处于待接单，dispatcher 沿
   Bridge → Superagent 执行。断线/刷新时 Workbench 和任务面板显示「正在确认发布结果」；
   只有确认失败才显示重试。
5. 团队动态在 Issue 行展示发起账号、Issue 编号/链接、PR 链接、状态与检查结果。没有 PR 时为
   `published`，PR 出现后变为待审查；新增 Issue/PR 数字 ID 供后续合并阶段使用。

## 幂等与恢复

- `publication_operations` 的唯一键是 `(source_owner_id, repository_id, client_request_id)`；
  相同请求 ID 与相同 payload 返回原行，不同 payload 409。
- 创建 Issue 前只保存确认快照和请求 ID；GitHub 返回后先把 Issue 数字 ID/编号/链接写入操作行，
  再在一个事务里创建私人会话、任务、首条消息、`deliveries`、`published_task_links` 和
  `organization_publications`。远端成功后本地中断时，下一次核对按 Issue 正文中的
  `<!-- moyu-publish:<operationId> -->` 查找已有 Issue，不会重复创建。
- 网络超时、429、5xx 保持 `publishing` 并每 15 秒重试；明确 4xx 才进入 `failed`，此时才允许
  `POST /publications/:id/retry`。重试保留已尝试次数，下一次领取必定先查标记；标记查询失败
  （权限/网络）保持 `publishing`，不会盲建第二条 Issue。浏览器在首次发送前把请求 ID 与确认
  快照保存到 owner+仓库+讨论分区，刷新后按同一 ID 查询服务端，找不到才允许同快照重提。
- 共享仓库的 `ticket.imported` 先按 `(repository, kind, remote number)` 查
  `published_task_links`；命中已知 Issue/PR 时只记录关联，不按仓库 owner 或 PR 正文署名新建第二
  个私人任务。未命中的共享导入保持阶段 2 的跳过策略；个人仓库保留原导入行为。
- PR 由执行 runtime 的单一入口创建。dispatcher 在 `artifact.created` 写入 PR 编号/链接与映射，
  API worker 用 GitHub API 回填 PR 数字 ID、完整 head SHA、作者与状态；平台自身不推分支、不开 PR。

## 数据库迁移与回退

正向：

```bash
pnpm db:migrate
```

`0029` 新增 `publication_operations`、`published_task_links`，并给 `organization_publications`
增加 `issue_id`、`pr_id`、`pr_author_login/id`、`bot_login/id`，把 `pr_state` 默认值改为
`published` 并允许该值。`0030` 增加独立的 `pr_polled_at` 轮询游标，避免活动排序的
`updated_at` 被轮询推进或第 11 条开放 PR 被饿死。`published_task_links` 只存公开 GitHub 对象
与私人任务的内部映射，团队动态仍只读 `organization_publications`。

回退（在维护窗口，先停 API/dispatcher）：

```bash
set -euo pipefail
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -v hash="$(sha256sum packages/db/migrations/0030_far_edwin_jarvis.sql | cut -d' ' -f1)" \
  -f packages/db/migrations/rollback/0030_far_edwin_jarvis.down.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -v hash="$(sha256sum packages/db/migrations/0029_panoramic_dakota_north.sql | cut -d' ' -f1)" \
  -f packages/db/migrations/rollback/0029_panoramic_dakota_north.down.sql
```

回退脚本拒绝以下情况，避免丢失未确认的远端对象或把共享仓库交回旧单 owner 逻辑：

1. 仍有 `state='publishing'` 的发布操作（先核对 GitHub 并结清）。
2. 仍存在任何发布操作行（先导出 Issue/PR 数字 ID 与任务映射）。
3. 团队动态中仍有 `pr_state='published'` 的行（阶段 2 约束不认识该值；先导出/处理）。

回退后 `organization_publications` 恢复阶段 2 的 `pr_state` 约束与默认值，并删除新增表/列。
已有阶段 2 数据不被重写；`0029` 之前的迁移编号和 `0026–0028` 回退顺序不变。

## 启用前置条件：机器人安装身份

- GitHub 侧：在目标组织安装同一个 GitHub App，仅授权测试/目标仓库；权限至少 Metadata 读、
  Issues 写、Contents 写、Pull requests 写（读取检查明细时再加 Checks 读/Commit statuses 读）。
  记录安装 ID 与机器人 login。
- API：配置 `GITHUB_APP_ID`、`GITHUB_APP_PRIVATE_KEY_PATH`（可选 `GITHUB_APP_SLUG`）；配置后
  组织投影 `repository.publisher.configured=true`。未配置时发布入口显示待配置并 409，无专用
  或个人账号回退。
- Runtime：签名私钥不能进入任务执行用户。把 `scripts/stage3/github-app-broker.mjs` 作为
  **独立 uid 的可信 broker** 常驻：私钥 0400 只归 broker uid；broker 通过 Unix socket 接收
  任务用户请求，用 `POST /app/installations/<id>/access_tokens` 的 `repositories` 与
  `permissions` 参数只签发**绑定仓库**的短期 token（Metadata 读、Issues/Contents/Pull
  requests 写）。broker 读取 0600 的 client-token→仓库映射文件。
- 缓存凭据入口：共享仓库缓存优先使用实例 `home/bin/git-credential-moyu-app`；实例尚未生成时
  回退为 `github-app-credential.mjs --git-credential` 显式模式，不再把原始脚本名当 helper。
  真实 `git credential fill` + broker 测试验证凭据路径，另用同一 helper 环境跑通缓存 clone/fetch：
  `node --test scripts/stage3/git-cache-broker.test.mjs`。脚本对本地文件仓库验证 clone/fetch；
  生产私有仓库经 HTTPS 认证的缓存拉取仍需在真实 App 测试仓库验收中补验。
- 共享工作树与缓存远端：Supervisor 对 `organization_id` 非空的仓库使用
  `https://github.com/<owner>/<repo>.git` 作为任务工作树 origin，并在缓存准备环境注入 broker
  socket/client token 与清空旧 helper 的 Git 配置；个人仓库仍用原 SSH 路径。缓存由 Supervisor
  可信身份准备，任务侧只经 HTTPS + broker helper 推送。
- 在线切换：绑定入口在写入 `organizationId` 后调用 Supervisor
  `POST /control/v1/instances/:id/github/switch`，由 Supervisor 停止原个人实例、重新 prepare
  broker 凭据并重新排队启动；随后轮询 `GET .../github/status`，只有真实 broker 握手成功才返回
  绑定成功。共享发布接口在创建操作前再次校验该状态，broker 未确认时返回 409，首批组织任务不会
  沿用旧进程身份。切换失败会把 `organizationId` 回滚为空并保持成员发布关闭。
- Supervisor 常规启动已接线：组织共享仓库在 `prepareInstance` 阶段要求
  `GITHUB_APP_BROKER_SOCKET`、`GITHUB_APP_BROKER_TOKENS_FILE`、`GITHUB_APP_RUNTIME_HELPER`，
  socket 必须是可握手的 Unix socket（普通文件或 broker 不可用都直接拒绝启动/切换，不降级到
  个人账号）；映射文件以 0640 原子替换，Supervisor 用 `GITHUB_APP_BROKER_UID/GID` 把临时文件与
  最终文件交给 broker 用户/组，保证独立 UID 在替换后仍可读；实例 profile 的 `githubCli` 指向实例
  `bin/gh`（broker wrapper），不再复制 supervisor 的 `gh-agent` 配置或 `.ssh`。实例 env 写入
  broker socket/token、`GIT_CONFIG_*`（先清空 helper 列表再指向 broker helper）与空
  `GH_CONFIG_DIR`。个人仓库保持原行为。
- 任务用户只拿 broker socket 与自己的 client token，不拿私钥：把
  `scripts/stage3/github-app-credential.mjs` 链接为 `gh` 与 `git-credential-moyu-app` 放到
  实例 `PATH` 最前，实例 `.env` 设置 `MOYU_GITHUB_BROKER_SOCKET`、
  `MOYU_GITHUB_BROKER_TOKEN`、`MOYU_GITHUB_REPOSITORY`。helper 不读取任何 App 私钥。
- Git 必须只走该凭据路径：设置两项 git config 环境——先 `credential.https://github.com.helper`
  为空值清空已有 helper 列表，再指向 `git-credential-moyu-app`；远端使用
  `https://github.com/<owner>/<repo>.git`。`gh` wrapper 使用临时空
  `GH_CONFIG_DIR` 并只注入 `GH_TOKEN`，避免个人 `gh-agent` 配置/钥匙串抢先命中。实例 home
  不应再复制个人 `gh-agent` 配置；这是部署切换步骤，本机无 App 安装/在线测试实例，未做
  真实两成员闭环。
- 已验证：broker 用假 App API 请求体断言 `repositories:["<repo>"]` 与四项 permissions；
  broker 拒绝未绑定 client token；helper 只经 broker 取 token，即使能看到私钥路径也无法本地
  签名；gh wrapper 使用隔离配置。仍待补验：真实 broker uid/私钥权限、任务 uid 读私钥失败、
  两名成员的 Issue/分支/PR 同一 `<app>[bot]` 作者闭环。
- Supervisor 已验证（provision 测试）：共享仓库得到 broker CLI、旧 `gh-agent` 配置与 `.ssh`
  不进入实例 home、env 含 broker client token/`GIT_CONFIG_*`；broker socket 缺失时 prepare 拒绝。
  跨 UID 测试（root 下以任务 uid 调用 helper、trusted uid 运行 broker）验证任务用户可经 broker
  取 token、无法读取 0400 私钥、映射刷新后旧 client token 失效而新 token 可用。
  仍需真实 App 安装和在线 runtime 验证两名成员的 Issue/分支/PR 作者闭环。
- 验证：同一测试仓库由两名成员分别发布，核对两个 Issue、两个独立任务/分支、两个 PR 的作者
  均为 `<app>[bot]`，PR 正文含各自「发起人」，团队动态两行独立。

## 阶段 4 复用接口

| 能力 | 入口 |
| --- | --- |
| 已发布 Issue/PR | `GET /api/v1/organizations/:id/activity`：`issue.id/number/url/title`、`pullRequest.id/number/url/state/headSha`、`source`、`status` |
| 私人发布状态 | `GET /api/v1/publications/:id`、`GET /api/v1/publications?repositoryId=`（仅发起账号） |
| 发布重试 | `POST /api/v1/publications/:id/retry`（仅确认失败） |
| 任务与远端对象 | `published_task_links`（`kind=issue|pull_request`、远端数字 ID/编号/URL/head SHA/作者、task/conversation） |
| PR head SHA | `organization_publications.pr_head_sha` 与 `GET /activity` 的 `pullRequest.headSha`；核对来源为 GitHub PR API |
| 机器人身份 | `organization_publications.bot_login/bot_id`（创建 Issue 的身份）、`pr_author_login/pr_author_id`（PR 作者） |
| 任务/分支 | 每个任务已有独立 `task_links.id`、`base_branch`、worktree 与 runtime ticket；阶段 4 可继续按 task id 读取差异 |

## 复审批次（2026-12-04）

本 PR 首轮复审提出六项返修，均已处理：

1. 发布请求 ID 与确认快照在首次发送前持久化（owner+仓库+讨论分区），刷新/重开按同一 ID
   查询服务端结果；Web 单元测试覆盖「刷新恢复原 ID」，API 集成测试覆盖按 ID 查回同一 Issue。
2. 手动重试保留 `attempts`，下一次 worker 领取后先查标记；标记查询失败保持 `publishing`。
   回归覆盖「查询权限失败 → 恢复权限 → 重试复用原 Issue」。
3. App 标记扫描持续分页直到覆盖请求创建时间；无法证明覆盖时保持待核对。单测覆盖原标记在
   第六页。
4. 移除专用账号回退：未配置 App 时显示待配置并 409；新增组织投影 `publisher` 能力、UI 禁用
   与未配置截图。建 Issue 使用 App；Runtime 推分支/开 PR 的机器人身份作为部署前置条件记录。
5. 新增 `0030` 独立 `pr_polled_at` 轮询游标；集成测试用 11 条开放 PR 验证第 11 条 head 同步，
   团队动态排序仍用 `updated_at`。
6. 新增 `GET /api/v1/conversations/:id/publish-draft`，从全部讨论轮次与 Superagent 结果生成
   可编辑标题/正文；集成测试覆盖三轮讨论与「按刚才的方案做」不丢需求。

## 第二轮复审批次（2026-12-05）

1. 直接发布完成后不再恢复旧请求：`published` 的直接记录在成功时清除，下一次预览生成新请求 ID；
   未确认/失败仍沿用原 ID。浏览器回归连续发布两条不同需求得到恰好两个 Issue，丢回包刷新后
   仍只一条（`scripts/stage3/verify-review2.mjs`，证据在 `docs/evidence/org-collab/stage-3/review2/`）。
2. App 查重分页按请求**整秒**截止并留 5 秒时钟偏差余量；新增「第一页与请求同秒、标记在下一页」
   单测，确认继续分页并复用原 Issue。
3. Runtime 身份接入路径：`scripts/stage3/github-app-credential.mjs` 提供 `gh` wrapper 与
   git credential helper，共享目标仓库 installation token；配置方式见「启用前置条件」。本机无
   App 安装/在线测试实例，真实两成员 Issue/分支/PR 作者仍未验证。
4. 讨论预览只在当前讨论已有手改稿时使用手改稿；首次预览始终使用服务端汇总全部轮次与
   Superagent 结果的草稿。浏览器回归覆盖第二轮补充和「按刚才的方案做」，返回重开保留手改。

## 第三轮复审批次（2026-12-05）

1. 查回与正常发布使用同一个终态处理：`settlePublication` 在 `published` 的直接请求上清请求记录与
   草稿，无论结果来自实时 POST、轮询还是刷新后的按 ID 查回。浏览器回归覆盖「丢回包 → 刷新 →
   查回 → 关闭 → 取消面板 → 从工作台发布另一条」，断言恰好 2 个 Issue、标题各出现一次且编号不同。
2. App 私钥移出任务执行用户：`scripts/stage3/github-app-broker.mjs` 由独立 uid 持有 0400 私钥，
   通过 Unix socket 按 client token 只签发绑定仓库的短期 token，并在请求体限定
   `repositories` 与 Metadata/Issues/Contents/Pull requests permissions；任务侧
   `scripts/stage3/github-app-credential.mjs` 不读私钥，`gh` 与 git 都经 broker。gh wrapper 使用
   临时空 `GH_CONFIG_DIR`，git 先清空 helper 列表再指向 broker helper。已验证 broker 请求体范围、
   未绑定 token 拒绝、helper 无法本地签名、gh wrapper 隔离配置；真实 broker uid/私钥权限与两成员
   作者闭环仍待 App 安装和在线 runtime。
3. 讨论草稿加载期间标题/正文与发布按钮禁用，加载结束才可编辑；慢响应测试断言加载控件禁用、
   加载完成后正文包含「第二轮补充」与「Superagent 讨论结论」、可发布，手改返回重开保留。
4. 浏览器脚本的 Issue 数量、标题唯一性、草稿内容与手改保留均改为 `assert`，失败会让脚本非零退出。

## 验证记录

环境：Node.js `24.22.2`、pnpm `11.7.0`、隔离 PostgreSQL 16.x、Playwright 1.56.1。

| 命令/场景 | 结果 |
| --- | --- |
| `pnpm check` | 通过（lint、Prettier、全仓 typecheck、单元与脚本测试） |
| `pnpm build` | 通过（Web、API、dispatcher、supervisor） |
| `pnpm test:integration`（真实 PostgreSQL） | 通过：db 20 文件/72 测试、API 24 文件/195 测试、dispatcher 21 文件/131 通过 + 1 跳过、supervisor 4 测试；原始输出见 `docs/evidence/org-collab/stage-3/run-20261204T214945/integration.txt` |
| `pnpm test:e2e` | 通过：阶段 1/2 回归 21 项检查全部 true（首次绑定、五账号、Passkey、管理员解锁、SSE 撤销、附件、换号与恢复），证据在 `docs/evidence/org-collab/stage-3/e2e/` |
| 发布 API 集成测试 | 通过：重复点击一个 Issue、同键不同 payload 409、两名成员相似需求各自 Issue/任务、私人发布状态 404/列表隔离、活动投影 |
| 发布恢复域测试 | 通过：远端已创建但本地丢失应答时按标记恢复、不确定结果保持 publishing、明确失败才可重试、PR head/作者回填 |
| dispatcher 映射测试 | 通过：已知远端 Issue 关联现有任务、未知共享导入仍跳过、PR artifact 写入映射与团队动态 |
| 真实 GitHub Issue | 通过：测试仓库 `bouyer-sutrasky/m4-github-probe` 的 [Issue #4](https://github.com/bouyer-sutrasky/m4-github-probe/issues/4)，作者 `Bouyer12`（专用账号回退），标题/正文/标记与重复请求均核对 |
| 浏览器证据 | Before：阶段 2 基线 `87256f3` 真实构建；After：本阶段构建（含配置/未配置发布身份与多轮讨论预览）；桌面 1440×900、手机 390×844、浅色/深色，见 `docs/evidence/org-collab/stage-3/` |

## 未验证项与所需条件

- **GitHub App installation 身份**：本机没有 App id、私钥与测试仓库安装，真实 Issue 由专用
  `gh` 账号创建并如实记录作者。需所有者创建/安装 App（Metadata 读、Issues 写、Contents 写、
  Pull requests 写）并配置 `GITHUB_APP_ID`、`GITHUB_APP_PRIVATE_KEY_PATH`、`GITHUB_APP_SLUG`，
  再复跑发布并核对 Issue 作者为 `<app>[bot]`。
- **真实 Superagent 执行到 PR**：本机隔离验收没有连接可执行的测试 runtime，因此未产生机器人
  PR、独立分支/worktree 的真实闭环。需独立测试仓库的 runtime（含 0033 共享账号补丁）与在线
  实例后，用 Xero-Blip 先讨论、IceLindesy666 直接提交相似需求，核对两个 Issue、两个任务、
  两个 PR、PR 作者与正文「发起人」。
- **CI/必需检查与合并**：属于阶段 4；本阶段只持久化 PR head SHA/状态，未实现合并按钮。
- **生产目标仓库与正式部署**：本阶段只在本机隔离数据库和测试仓库验证，未改生产服务。
- **真实设备 Passkey**：沿用阶段 1/2 的设备补验项，本阶段浏览器证据使用名字登录与虚拟环境。
