# 阶段 4 视觉与浏览器证据

本目录记录 `MoYu 组织协作：阶段 4（团队动态内审查与 CI 合并）` 的隔离浏览器验收。
所有截图来自真实 Chromium + 真实 API 进程 + 真实 PostgreSQL；GitHub 由本地可控 API
替身提供，因为本次执行环境没有已安装的测试仓库 GitHub App、目标仓库分支规则或真实
测试 PR。替身仍让浏览器走完整的 App installation token 路径，不替代真实 GitHub 闭环。

## 对比场景

| 项 | 值 |
| --- | --- |
| 前序基线 | `e1787d6`（阶段 3 / PR #124 合并提交） |
| 改动版本 | 本阶段实现分支 `agent/review-merge-stage-four-3c73f57dead7` |
| 固定数据 | 组织 `back in panheadGG`、仓库 `acme/widgets`、Issue #42、PR #77，发起账号 Xero-Blip |
| 桌面 | 1440×900，浅色与深色 |
| 手机 | 390×844，浅色 |
| 主题 | 跟随浏览器 `prefers-color-scheme`，不单独改设置 |
| GitHub | 本地可控 API 替身；App JWT → installation token → PR/检查/审批/差异/squash 合并全部经过生产客户端 |
| 数据库 | 隔离 PostgreSQL 16，每次运行新建一次性数据库并删除 |

## 文件

| 文件 | 内容 |
| --- | --- |
| `before-desktop-light.png` / `before-desktop-dark.png` | 基线：团队动态 Issue 行没有「查看改动」入口 |
| `before-mobile-light.png` | 基线手机同一 Issue 行 |
| `after-desktop-light.png` | 改动版：桌面原地展开，显示目标分支、完整 head 短 SHA、CI、审批、文件差异与合并按钮 |
| `after-desktop-light-failed.png` | 改动版：CI 失败时合并按钮禁用并显示原因；直接调用合并 API 返回 409 |
| `after-desktop-light-merged.png` | 改动版：另一名普通成员请求合并后，显示 squash 落地 SHA 与执行身份 |
| `after-desktop-dark.png` | 改动版深色桌面 |
| `after-mobile-light.png` | 改动版手机原地展开，无横向溢出 |
| `before-e2e-result.json` / `after-e2e-result.json` | 断言、合并调用（SHA/method/Authorization）、数据库落地状态 |

## 复现

```bash
# 受控基线（只读 worktree）
git worktree add --detach /tmp/moyu-stage4-before e1787d6
cd /tmp/moyu-stage4-before && pnpm install --frozen-lockfile --offline && pnpm build

# 改动版
pnpm build
TEST_DATABASE_ADMIN_URL=postgres://moyu@127.0.0.1:55432/postgres \
  E2E_VARIANT=after E2E_API_PORT=4391 node scripts/stage4/e2e.mjs
TEST_DATABASE_ADMIN_URL=postgres://moyu@127.0.0.1:55432/postgres \
  E2E_REPO_ROOT=/tmp/moyu-stage4-before E2E_VARIANT=before E2E_API_PORT=4392 \
  E2E_EVIDENCE_DIR=$PWD/docs/evidence/org-collab/stage-4 \
  node scripts/stage4/e2e.mjs
```

`after-e2e-result.json` 中 `mock.calls[].authorization` 为 `Bearer installation-token`，
`sha` 为成员确认的 B 版本完整 SHA，`mergeMethod` 为 `squash`；`publication.merged_sha`
为替身返回的落地提交。真实 GitHub 的作者、合并身份与 merge queue 状态仍需在所有者
提供的测试仓库补验。

## 未覆盖

- 真实 GitHub App installation、真实分支保护和真实 PR 的合并身份/squash SHA 核验。
- 真实仓库 merge queue 是否启用；代码已支持入队识别和轮询，自动化测试覆盖了
  `enqueued → merged` 状态迁移，但没有真实队列证据。
- 真实设备 Passkey；本阶段不新增 Passkey 行为。
