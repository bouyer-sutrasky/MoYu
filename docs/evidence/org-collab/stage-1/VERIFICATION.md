# 阶段 1 验证记录

环境：Node.js `24.22.2`、pnpm `11.7.0`、隔离 PostgreSQL（本机 16.x，`TEST_DATABASE_ADMIN_URL`）。
基线：`main@d30e86012f9d31dbee5eb59d0d7b1f2ade6acedd`。

| 命令 | 结果 |
| --- | --- |
| `pnpm check` | 通过（lint、Prettier、typecheck、单元测试、构建） |
| `pnpm build` | 通过（Web、API、dispatcher、supervisor） |
| `pnpm test:integration` | 通过：db 67、API 167、dispatcher 125（1 skip）、supervisor 4 |
| `pnpm test:e2e`（本机 `http://localhost:4300`） | 通过：首次绑定、五账号浏览器名字登录、开启登录验证、Passkey 登录、challenge 重放拒绝、管理员解锁后变更凭据、会话撤销关闭 SSE、撤销后附件 401、真实遗失凭据状态的定向恢复 |

补充验证：

- 新增的 API 集成测试覆盖五个固定账号逐个名字登录、未知/停用拒绝、停用账号在线会话失效、
  账号名归一、绑定码 enrollment/initial、首次 Passkey 必须走绑定码、登录验证开启后撤销
  name 会话、错误用途/跨会话/他人凭据/重放 challenge 均不能解锁、管理员设置 403、
  管理员 Passkey 解锁后进入依赖检查、登出清理解锁。
- 返修新增：管理员未解锁时注册发起/确认/撤销凭据全部 403；解锁后可追加/撤销；
  登录与“开启验证并撤销名字会话”共用鉴权锁的并发回归；账号定向恢复撤销旧凭据与会话；
  两个账号的绑定码互不作废；多旧 owner 用 `--admin-owner` 选定并保留其余行；0025
  升级→回退→再升级在真实 PostgreSQL 通过。
- 第三轮新增：凭据撤销在途期间清除管理员解锁会被事务内复核拒绝且凭据/会话不变；
  绑定 token 在 WebAuthn 校验后、写入事务前失效会被拒绝且不落库；未选中旧 owner 被置为
  disabled，旧会话访问受保护接口/订阅事件均 401，选中管理员旧会话仍可用；定向恢复后
  目标 SSE 在约 1 秒内关闭，其他账号连接保持。
- 第四轮新增：绑定码兑换与补发/恢复共用鉴权锁，兑换在途遇到补发失效返回 401 且不产生
  token；关闭登录验证在锁内复核会话与有效凭据，恢复并发时拒绝且策略仍要求 Passkey；
  SSE 的轮询、事件通知与初始回放统一复核会话，恢复后发布的事件不会推送给目标连接，
  其他账号仍能收到。
- 第五轮新增：绑定码/注册 token/会话/challenge 的时效判断改用 `clock_timestamp()`，
  覆盖“等锁跨过 TTL”和“事务开始早于取得锁”两个边界；SSE 的会话门与每批事件在同一个
  同一条 SQL 语句快照读取，恢复提交时已在途的回放不会带出恢复后事件；首次授权失败关闭
  后不再安装定时器或订阅（单元测试断言 `setInterval` 未调用）。
- 旧库迁移测试证明：单个旧 owner 的 UUID、Passkey、仓库、会话历史消息在原位保留；
  多个候选时迁移事务回滚并报告候选；空库重复运行不重复、不重启停用账号。
- 浏览器证据：`docs/evidence/org-collab/stage-1/`，含登录页与账号设置的桌面/手机 × 浅色/深色 Before/After 各 8 张。

## 未验证项

- 真实设备（硬件安全密钥/平台 Passkey）仍需所有者在最终 HTTPS 域名补验；自动化只使用
  Playwright + CDP 虚拟认证器。
- 本机 e2e 使用 `http://localhost` 安全上下文与非 Secure Cookie 覆盖；正式域名下的
  Secure Cookie、nginx 与生产部署未在本次派单范围内验证。
- 阶段 2 的组织页、私人数据隔离、管理员 Chat 权限和团队动态尚未实现，因此
  `AUTH_ACCOUNTS_ENABLED` 保持默认关闭。
