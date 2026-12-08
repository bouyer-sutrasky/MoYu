# Issue #134：共享仓库固定低权身份与「已绑定」验收（2026-12-08）

本记录只写实际执行、实际观察和仍未满足项。目标共享仓库为
`back-in-PanheadGG/teacher-AI`（组织 `back-in-PanheadGG`）。

## 基线

| 项 | 值 |
| --- | --- |
| main | `db558b72cc8182ef46fcd19ce9b69861b5702d91` |
| `repositories.organization_id` | `NULL` |
| 目标实例 | profile `m6c-4`，online，runtime uid/gid `988/982`（supervisor 身份） |
| `/etc/moyu-m6c/instances.json` | SHA-256 `1121f043562e791de89ee7d7f535b9cc0e4ddc86ca14fb62cde61412efbb588c`；目标仓库无固定身份 |
| 插件制品 | `artifacts/superagent-db558b72cc81/node_modules` 为 `0700 root:root`；更早的制品均为 `0755` |
| GitHub App broker | supervisor/api 环境均未配置 `GITHUB_APP_*` 或 `GITHUB_APP_BROKER_*` |
| 管理员 Passkey | 仅 `596d50da…`（Redmi）可用；`49c60578…`（自动化虚拟凭据）已于 2026-11-15 撤销 |

## 已执行的配置

### 1. 固定低权身份

```text
groupadd --system --gid 6205 moyu-m6c-m6c-teacher-ai
useradd --system --uid 6205 --gid 6205 \
  --home-dir /var/lib/moyu-m6c/homes/m6c-teacher-ai \
  --no-create-home --shell /usr/sbin/nologin moyu-m6c-m6c-teacher-ai
```

`/etc/moyu-m6c/instances.json` 追加：

```json
{
  "repository": "back-in-PanheadGG/teacher-AI",
  "profile": "m6c-teacher-ai",
  "dshPort": 3481,
  "bridgePort": 3482,
  "runtimeUid": 6205,
  "runtimeGid": 6205,
  "runtimeHome": "/var/lib/moyu-m6c/homes/m6c-teacher-ai"
}
```

修改前备份：`/etc/moyu-m6c/instances.json.pre-issue134`（0600）。修改后
manifest SHA-256 `f2f7c19e9242ad9eae8c7e1c443560c268e2748724afb5a9e77576596cd85171`，
并通过实际 `loadSupervisorConfig()` 读取验证。

`systemctl restart moyu-m6c-supervisor.service` 后，supervisor 在接管在线实例时
按新 manifest 重新 prepare 目标仓库。目标实例实际状态：

```text
profile=m6c-teacher-ai  state=online  port=3481  bridge_port=3482
/proc/<pid>/status: Uid: 6205 6205 6205 6205
/proc/<pid>/status: Gid: 6205 6205 6205 6205
HOME=/var/lib/moyu-m6c/homes/m6c-teacher-ai
DSH_HOME=/var/lib/moyu-m6c/homes/m6c-teacher-ai
```

### 2. 插件制品对低权身份可读

固定低权 runtime 不继承 supervisor 的 `DAC_OVERRIDE`；当前制品
`node_modules` 为 `0700` 时，uid 6205 的 runtime 报：

```text
dsh-superagent: failed to import: Error: EACCES: permission denied,
stat '/opt/moyu-m6c/artifacts/superagent-db558b72cc81/node_modules/zod'
```

现场按既有制品基线改为 `0755`：

```text
chmod -R a+rX /opt/moyu-m6c/artifacts/superagent-db558b72cc81/node_modules
```

`integrations/superagent/build-patched.sh` 也补了发布时的
`chmod -R a+rX "$OUT"`，避免下一次从 0700 的源 checkout 复制依赖时回归。修改后
目标 runtime 重新启动，日志不再出现新的插件导入错误，`/bridge/v1/mode` 返回
`{"sharedRepository":true}` HTTP 200。该端点只确认 runtime 接受共享模式请求，
不代表 GitHub App broker 凭据已就绪；共享切换仍会在 supervisor 处被拒绝。

### 3. 修改后 build-patched.sh 生成的制品验证

复审要求验证由修改后的脚本生成的制品，而不是只验证手工调整权限的现有制品。
2026-12-08 从 pristine `6337fc8` 源构建到新目录：

```text
./integrations/superagent/build-patched.sh \
  /root/src/upstream/superagent-tar/dsh-superagent-prototype-6337fc823ce2 \
  /opt/moyu-m6c/artifacts/superagent-issue134-20261208T105027Z
```

源 `node_modules` 为 `0700`；构建 exit 0，33 个补丁全部应用，发布后
`$OUT` 与 `$OUT/node_modules` 均为 `0755`。关键哈希：

```text
lib/index.js 44f460b48035aaccc370c15f3139bbc7e47ba035628e9058916cd5dc36ecea10
package.json d428e669805ea1dfb6a4900bddbffe3cafb8f06a0b1eb139266c2b2f6b94b021
```

以 uid/gid 6205 验证：

- `require('zod')`、`require('proper-lockfile')` 从新制品加载成功；
- 用 `setpriv --reuid=6205 --regid=6205 --init-groups --no-new-privs` 启动
  `dsh --profile issue134-check --no-open`（临时 home
  `/tmp/issue134-artifact-runtime`，端口 3599），6 秒内输出 `dsh web`；
  `/proc/<pid>/status` 的 Uid/Gid 均为 6205；
- 日志中 `failed to import` 与 `EACCES` 均为 0 次。

验证进程组已终止，临时 home 已清理；该制品只用于验证，没有切换生产 profile。

### 4. 管理员重新绑定尝试

使用自动化浏览器登录 `sutrasky`（账号名会话；该账号当前未强制 Passkey 登录），
管理员页面显示「等待管理员绑定仓库」和「需要管理员 Passkey 解锁」。点击解锁时：

```text
POST /api/v1/auth/admin/unlock/options  HTTP 200
optionsJSON.allowCredentials = 596d50da…（Redmi）
```

随后浏览器未发出 `/api/v1/auth/admin/unlock/verify`，管理员状态仍为
`adminUnlocked=false`，因此没有发出绑定 `POST
/api/v1/organizations/669ae7e8-713f-4a57-bdfd-59f8f4212426/repository`。
原因是自动化侧只有已撤销的虚拟凭据 `49c60578…`；唯一可用凭据是所有者真机
`Redmi`，本轮没有该设备的认证能力。

数据库在尝试前后均为：

```text
back-in-PanheadGG/teacher-AI | organization_id = NULL | status = active
```

## 验收对照

| # | 验收项 | 结果 |
| --- | --- | --- |
| 1 | 管理员 Passkey 重新绑定成功，不再返回 409 | Blocked：自动化侧无可用管理员 Passkey；未发起绑定请求 |
| 2 | `repositories.organization_id` 真实落库 | Blocked：仍为 `NULL` |
| 3 | 成员在实例确认共享模式后可见 | Blocked：依赖 1、2 |
| 4 | 团队动态刷新和重新进入都显示「已绑定」 | Blocked：实际状态仍是「等待管理员绑定仓库」 |
| 5 | 请求/响应、身份 diff、数据库与浏览器结果 | 部分：身份 diff、UID/制品验证、解锁请求和浏览器状态已记录；真实绑定请求/响应与绑定后数据库不可得 |

## 真实阻塞

1. **缺少 GitHub App broker。** supervisor 配置中没有
   `GITHUB_APP_BROKER_UID/GID`、`GITHUB_APP_BROKER_SOCKET`、
   `GITHUB_APP_BROKER_TOKENS_FILE`、`GITHUB_APP_RUNTIME_HELPER`，也没有
   MoYu publisher App 的 installation/private key。即使固定身份已生效，
   supervisor 在共享切换时仍会拒绝：
   `Shared repositories require GITHUB_APP_BROKER_UID...`。
2. **自动化侧没有可用的管理员 Passkey。** 唯一活跃凭据是所有者真机
   `Redmi`；`49c60578…` 已撤销。需要所有者用真机解锁管理员会话，或明确授权
   重新登记一个自动化测试凭据；不能用 SQL 预绑定或直接改
   `admin_unlocked_at` 冒充完成。

固定身份和制品可读性已就绪；补上以上两项后，管理员重新绑定仍需按验收再执行
一次真实请求并回读 `organization_id` 与团队动态。
