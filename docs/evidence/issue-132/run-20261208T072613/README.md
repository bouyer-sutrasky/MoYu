# Issue #132 浏览器证据

- Before: main 释放版 `db558b7`（`/opt/moyu-m6c/releases/db558b72cc81`）
- After: 本分支构建（`/root/src/repo-memory-work-ux-505ebe57bd7d`）
- 浏览器: Playwright Chromium 1.56.1, 1440×900 桌面浅色/深色 + 390×844 手机浅色/深色
- 数据: 隔离 PostgreSQL 数据库，固定账号、6 个仓库、2 个组织夹具；未使用 mock 页面

断言结果见 `checks.json`；其中只含本次隔离数据库的夹具 UUID 与本地端口，不含凭据。
