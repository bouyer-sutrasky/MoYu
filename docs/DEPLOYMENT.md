## 2026-12-02 MoYu Chat 生产发布

公网入口由 4310 提供。API、supervisor、dispatcher 的进程目录和制品哈希通过 verify-running 核验，current 指向 /opt/moyu-m6c/releases/b247e088ae32。公网首页、JS、CSS 已逐一匹配发布包，匿名访问 Chat 消息接口返回 401。

独立机器人单元为 moyu-chat.service 和 moyu-chat.socket，使用 /run/moyu-chat.sock 与 API 通信。文字和图片使用 CommandCode DeepSeek V4.1 Flash。MoYu 站点上传限制为 9 MiB。复用上一版的 Superagent 制品，本次没有数据库迁移。

上一版为 /opt/moyu-m6c/releases/387cf4b25e4d。一致备份在 /root/m6c-backups/M6C-CHAT-b247e08-20261202T021740Z/backup，八项 SHA-256 已通过验证。同级 nginx-before.conf 保存发布前站点配置。

## 0. 2026-12-01 现场快照

- 公网 `https://moyu.sutrasky.com` 当前 nginx upstream 是 `127.0.0.1:4310`，由
  `moyu-m6c-api.service` 提供服务；旧 `moyu.service`（4300）已停止但仍 enabled。
- 旧 bootstrap 的 `127.0.0.1:3082` 仍可能监听，它不属于当前 M6-C 发布链；
  未获所有者决定前不要重启、替换或清理。
- API、supervisor 与 dispatcher 的实际进程目录均为
  `/opt/moyu-m6c/releases/387cf4b25e4d`（main 合并提交
  `387cf4b25e4d86fc53436ad3ab72cd1ab0da18cd`）；`current` symlink 指向同一目录。
- 运行插件为 `/opt/moyu-m6c/artifacts/superagent-387cf4b25e4d`，入口
  `lib/index.js` SHA-256 为
  `ff46314942f216139632ba97aac82a6bbbcd78fd6a3abf6686cbc24c293f711a`；插件源码相对
  上一版无 diff，继续包含 `0031-host-restart-stop-proof` 与 `0032-pause-recheck` 补丁。
- 2026-12-01 发布后回读：本机与公网 `/readyz` 均 HTTP 200，supervisor health
  HTTP 200，`scripts/m6c/verify-running.mjs` 三个服务均 `OK`。公网首页由新制品提供，
  `index.html` SHA-256 为
  `94d7e8de1a95de4c190a16a17193264df6bfcf7be94fac65ca612dcbcb98a974`；无头 Chromium
  回读 HTTP 200、无 pageerror。
- 在用数据库是 `moyu_m6c`，2026-12-01 回读 25 条迁移；journal 末项为
  `0024_deletion_operation_id`。本次发布没有新增迁移。
- 发布前版本为 `/opt/moyu-m6c/releases/63a7e4291759`
  （`63a7e42917594a46c0847d59d62a43d62148d989`），保持不可变，供回滚。
- 本次一致备份集：`/root/m6c-backups/M6C-DEPLOY-387CF4B-20261201T0958Z/backup`，
  8 个 part 均已按 manifest 重算 SHA-256 通过；发布证据见
  `docs/evidence/m6c/M6C-DEPLOY-387CF4B/`。
- M6-C unit 模板在 `deploy/systemd/moyu-m6c-*.{service,slice}`；正式切换必须
  三服务指向同一 release，并用 `scripts/m6c/verify-running.mjs` 回读 MainPID、
  cwd、cmdline 和制品 hash。切换版本后重新回读运行状态并更新本节。
- 本次没有 owner passkey 会话，未在真实登录状态下执行侧边栏、会话列表和仓库长按
  拖动交互验收；不得把构建、单测或无头登录页回读当作完整业务闭环证据。

## 1. 仓库与流程

| 项 | 值 |
| --- | --- |
| 仓库 | `bouyer-sutrasky/MoYu`（组织 `bouyer-sutrasky`，**公开**） |
| agent 账号 | `Bouyer12`（仓库 Admin，SSH key 走 `ssh.github.com:443`） |
| 默认分支 | `main` |
| 分支保护 | 必须走 PR；审批数 **0**（仅两个账号，禁止自批）；要求分支 up-to-date；禁 force push；禁删除；`enforce_admins` 开启 |
| 必需检查 | `check (lint, format, types, unit tests, build)`、`integration (real PostgreSQL)` |

直推 `main` 会被服务端拒绝：

```
remote: error: GH006: Protected branch update failed for refs/heads/main.
remote: - Changes must be made through a pull request.
remote: - 2 of 2 required status checks are expected.
```

## 2. 域名与 TLS

| 项 | 值 |
| --- | --- |
| 域名 | `https://moyu.sutrasky.com` → `117.72.211.55` |
| 证书 | Let's Encrypt，`/etc/letsencrypt/live/moyu.sutrasky.com/` |
| 续期 | `certbot.timer`（systemd）自动续期 |
| http | 301 跳 https |
| Passkey RP ID | `moyu.sutrasky.com` |
| Passkey origin | `https://moyu.sutrasky.com` |

正式凭据只在该域名下登记；**不要**用 `localhost`、裸 IP 或其它域名登记正式凭据。
开发期测试凭据同样只在本域名下，不要污染生产 RP ID。

## 3. 运行与反代

| 项 | 值 |
| --- | --- |
| 应用监听 | `127.0.0.1:4310`（M6-C 公网入口后端；旧 4300 已停） |
| nginx vhost | `/etc/nginx/sites-available/moyu.conf`（软链到 `sites-enabled/`） |
| 反代目标 | `http://127.0.0.1:4310`（2026-11-16 实测） |
| WebSocket/SSE | 升级头已配；`proxy_read_timeout 3600s` |
| 健康检查 | 应用起来前 `https://moyu.sutrasky.com` 返回 502，属预期 |

M6-C 服务和检查进程的身份见 [运行手册](./M6-C-RUNBOOK.md)。旧 `moyu.service` 的
身份加固记录见 [systemd 部署说明](../deploy/systemd/README.md)。

## 4. 不得触碰

- 其它 nginx 站点：`ui.sutrasky.com`、`preview.sutrasky.com`、`spring-boot-lab-*`、`default`
- 本机其它服务：`linuxqq` / `snowluma` / `qq-agent` / `qq-vision-router` / `qq-xvnc` / `qq-xvfb`、`mcsm-web` / `mcsm-daemon`、`ui-assets-*`、`spring-boot-lab-code`、`nginx`、`mysql`
- 其它 profile 的 DSH 状态与其它仓库

## 5. 验收与证据规范

- **自动化**：无硬件密钥时用 Playwright + CDP 虚拟认证器（`WebAuthn.addVirtualAuthenticator`）跑完整注册 / 登录 / challenge 重放 / 会话撤销。虚拟认证器只作自动化证据，**不得写进生产路径**，也不得在报告中表述为"真实设备已验证"。
- **真机**：PR 提交后由所有者用自己的设备完成一次真实绑定。
- **截图**：桌面 ≥1440×900、手机 ≤390×844，浅色与深色各一组，必须真实浏览器产物。
- **禁止**：mock、静态页面或伪造日志冒充接通；未验证项必须单列。

## 独立讨论 runtime

讨论（`executionMode=discuss`）可配置为独立进程，不共享执行 runtime 的写凭据：

- 部署 `integrations/superagent/discuss-runtime/` 的 `discuss-sandbox.sh` 到 `/usr/local/bin/m4-discuss-sandbox`，profile 到专用用户 `moyu-discuss` 的 `~/.dsh/profiles/discuss/cordis.patch.yml`；profile 只放 `COMMAND_CODE_API_KEY`。
- 管理面板的 executor 设置 `discussCommand=/usr/local/bin/m4-discuss-sandbox`。
- 脚本把 ticket worktree 复制成 root 所有的只读快照（目录 555、文件 444），`setpriv` 到 `moyu-discuss` 后启动 headless DSH；讨论进程不可访问 `/root`、GitHub/Bridge token 或 worktree 写权限。
- 负向证据写入 `/tmp/m4-discuss-evidence.log`：host/discuss UID、快照 owner/mode、`root_env_readable`、`worktree_write`、`ssh_key_readable`。

## M5-B 现场矩阵（隔离验收环境）

现场矩阵使用专用系统身份 `m5bmatrix`（无登录 shell）和专用探测凭据，与宿主配置分开：

- **测试身份只读宿主配置**：`/root`、`/root/src` 0710 遍历，仓库树/上游构建只读；`/root/.dsh`、
  `/root/.dsh-m5`、`/root/.config/gh-agent`、SSH 私钥对 `m5bmatrix` 不可写、不可读。
- **专用凭据**：`/root/.config/m5bmatrix/probe_ssh_key`（0600）与
  `/root/.config/m5bmatrix/gh`（0750 root:m5bmatrix，`hosts.yml` 0640），只授权探测仓库；
  禁止复用 `/root/.ssh/sa_agent*` 或共享 gh token。gh 经 `scripts/m5b/matrix/gh-m5b.sh` 固定
  `HOME`/`GH_CONFIG_DIR`。
- **运行分区**：`/tmp/m5bmatrix` 由 root 拥有（0755），`protected/`（root 0700）放 supervisor
  token、seeded 会话 token 和 `state.env`，`config/`（root:matrix 0750）放 `instances.json`，
  其余临时状态由 `m5bmatrix` 0700 拥有。`down` 删 token，`up` 清空 Bridge 凭据。
- **前置检查**：`node scripts/m5b/matrix/precheck.mjs [--online]`；`stack.sh up` 在宿主写边界或
  凭据不满足时拒绝启动。在线预检的对照仓是受控私有仓 `M5B_MATRIX_CONTROL_REPOSITORY`
  （默认 `Bouyer12/m5a-epsilon-adf10ad9`），启动 gate 与预检使用同一值；缺失、非法或与探测仓
  相同会直接拒绝启动。旧授权收敛、专用探测 SSH key 与仅限探测仓的 gh token 已于 2026-11-20
  配置；共享凭据轮换仍是所有者动作。现场状态、命令与正式入口复跑见
  `docs/evidence/m5b/matrix/ISOLATED-ENV-2026-11-20.md`。
