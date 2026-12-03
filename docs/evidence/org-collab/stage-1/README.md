# 阶段 1 视觉证据

基线：`main@d30e86012f9d31dbee5eb59d0d7b1f2ade6acedd`。
同一场景、视口（1440×900）、浅色主题；基线由该提交的独立构建提供，改动版由本分支构建提供。

| 文件 | 场景 |
| --- | --- |
| `before-login.png` | 基线登录页：只有 Passkey 登录按钮 |
| `after-login.png` | 改动后登录页：只有账号名输入框，无名单/联想 |
| `before-settings-account.png` | 基线账号设置 |
| `after-settings-account.png` | 改动后账号设置：账号名/角色/登录方式、登录验证、管理员解锁 |

自动化使用 Playwright + CDP 虚拟认证器与写入的测试会话；不使用 mock 页面。真实设备
Passkey 仍需所有者补验。
