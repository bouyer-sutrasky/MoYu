# 阶段 5 证据索引（回滚、系统验收与发布交接）

本目录只保存**可复现**的证据。所有命令都在本机 checkout
`/root/src/rollback-stage-five-d98ec598de52` 内运行，PostgreSQL 使用临时集群
（`TEST_DATABASE_ADMIN_URL=postgres://postgres@127.0.0.1:55450/postgres`）。

## 1. 真实回滚演练（真实 GitHub + 真实 PostgreSQL）

- 脚本：`apps/api/rehearsal/stage5.ts`
- 结果：`real-rehearsal.json`
- 运行：
  ```bash
  cd apps/api
  TEST_DATABASE_ADMIN_URL=postgres://postgres@127.0.0.1:55450/postgres \
    REHEARSAL_REPOSITORY=bouyer-sutrasky/m4-github-probe \
    ./node_modules/.bin/tsx rehearsal/stage5.ts
  ```
- 覆盖：A 合并 → 无关改动 B 合并 → 第三名成员发起 A 的回滚 → 重复请求复用同一回滚 →
  回滚 CI 失败拦截（含直接 API 拒绝）→ 修复后成员请求合并 → 回滚 PR 真实合入 →
  原 PR 才标记已回滚、原 squash SHA 不变 → 在 `main` 上断言 A 的文件已撤销、B 的文件仍在。
  同文件场景：先合并共享文件，再让 C 改文件开头、D 改同一文件结尾，回滚 C 后断言 D 的改动
  仍在、C 的改动已撤销，且完整性判定为 `complete`（`evidence.sameFile`）。
  权限边界：主流程在成员被拒（`memberMergeRefused: true`）后，由 Passkey 解锁的管理员复核
  当前 head 并授权合并，实际合入 `1772cec`；合并操作记录 `authorized_by`。
  真冲突场景：E 改写某行，F 在同一区域保留 E 的值并新增一行，因此三路反向合并真冲突；
  回滚 E 进入「需要处理冲突」（`partial`，且请求合并被拒）。在回滚分支上推送解冲突提交
  （撤销 E 引入的行、保留 F 新增的行）后，新 head 重新测量为 `complete` 并绑定该 head，
  再经同一门禁真实合入（`evidence.overlap`）。
- **限制**：本机没有 GitHub App 安装，publisher 用部署管理员 token 认证。真实 GitHub
  REST/GraphQL 调用与身份以外的链路都是真的；App 安装身份与 App-only 权限仍未验证。

## 2. 浏览器验收（真实 API + worker + 浏览器，GitHub 为本地可控 double）

- 脚本：`scripts/stage5/e2e.mjs`
- 结果：`after-e2e-result.json`（阶段 5 构建）、`before-e2e-result.json`（阶段 4 基线）
- 运行：
  ```bash
  TEST_DATABASE_ADMIN_URL=postgres://postgres@127.0.0.1:55450/postgres \
    E2E_VARIANT=after E2E_API_PORT=4340 node scripts/stage5/e2e.mjs
  # 基线：在 daf2b6b 的 clean worktree 里构建后运行同一脚本，E2E_VARIANT=before
  ```
- `before` 基线构建：`git worktree add --detach /root/src/moyu-stage5-baseline daf2b6bb`，
  在 worktree 内 `pnpm install --frozen-lockfile && pnpm build`，再以
  `E2E_REPO_ROOT=/root/src/moyu-stage5-baseline` 运行；截图写入本目录。
- `after-e2e-result.json` 的 `checks` 全为 `true`：回滚入口、创建回滚 PR、渲染回滚差异、
  CI 失败禁用合并并拒绝直接调用、**该 head 的完整性已证实**、第二名成员合并回滚 PR、
  合并使用渲染的 head 与 App 安装身份、移动端无横向溢出、冲突场景渲染「需要处理冲突」
  并提供 Superagent 协助。

### 对照截图（同一场景、同一视口、同一主题）

| 场景 | 基线（`daf2b6b`，阶段 4） | 变更后（本分支） |
| --- | --- | --- |
| 桌面 1440×900 浅色，已合并 PR 行展开 | `before-desktop-light.png` | `after-desktop-light.png` |
| 桌面 1440×900 深色 | `before-desktop-dark.png` | `after-desktop-dark.png` |
| 手机 390×844 浅色 | `before-mobile-light.png` | `after-mobile-light.png` |

变更后的补充状态（基线没有对应能力）：`after-desktop-light-ready.png`（可发起回滚）、
`after-desktop-light-ci-failed.png`（回滚 CI 失败禁用合并）、`after-desktop-light-merged.png`
（回滚已合入）、`after-desktop-light-conflict.png`（需要处理冲突）。

## 3. 自动化检查

| 命令 | 结果 |
| --- | --- |
| `pnpm check` | 通过（lint、format、typecheck、单元测试；`node --test` 73 项） |
| `pnpm build` | 通过 |
| `pnpm test:integration` | 通过：db 79、api 243、dispatcher 131（1 skipped）、supervisor 4 |
| `pnpm test:e2e` | 需公网 HTTPS 部署（`E2E_BASE_URL` 默认 `https://moyu.sutrasky.com`）；本机该部署未运行，因此以 `E2E_BASE_URL=http://127.0.0.1:4300` 本地运行验证套件本身 |
| `scripts/stage5/e2e.mjs` | 通过（before + after 两个变体） |

## 4. 未验证项

- 真实 GitHub App 安装身份下的回滚作者归属与 App-only 权限（本机无安装与私钥）。
- 真实仓库的分支保护必需检查 + 必需审批组合（演练仓库单独配置了 `rollback-check`，
  但没有必需审批；审批门禁由 integration/浏览器双重覆盖）。
- 生产部署（需所有者授权）。
