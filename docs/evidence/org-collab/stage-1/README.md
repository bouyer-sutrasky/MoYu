# 阶段 1 视觉证据

基线：`main@d30e86012f9d31dbee5eb59d0d7b1f2ade6acedd`。
同一场景、视口与主题；基线由该提交的独立构建提供，改动版由本分支构建提供。

| 场景 | 视口 | 浅色 | 深色 |
| --- | --- | --- | --- |
| 登录页 Before | 桌面 1440×900 | `before-login-desktop-light.png` | `before-login-desktop-dark.png` |
| 登录页 After | 桌面 1440×900 | `after-login-desktop-light.png` | `after-login-desktop-dark.png` |
| 登录页 Before | 手机 390×844 | `before-login-mobile-light.png` | `before-login-mobile-dark.png` |
| 登录页 After | 手机 390×844 | `after-login-mobile-light.png` | `after-login-mobile-dark.png` |
| 账号设置 Before | 桌面 1440×900 | `before-settings-desktop-light.png` | `before-settings-desktop-dark.png` |
| 账号设置 After | 桌面 1440×900 | `after-settings-desktop-light.png` | `after-settings-desktop-dark.png` |
| 账号设置 Before | 手机 390×844 | `before-settings-mobile-light.png` | `before-settings-mobile-dark.png` |
| 账号设置 After | 手机 390×844 | `after-settings-mobile-light.png` | `after-settings-mobile-dark.png` |

自动化使用 Playwright + CDP 虚拟认证器与写入的测试会话；不使用 mock 页面。截取时断言
页面标题、账号设置分区和深色主题属性。真实设备 Passkey 仍需所有者补验。
