# MoYu Chat
MoYu Web 和 App 通过登录会话访问 /api/v1/chat。messages 支持 GET 分页和 POST 幂等发送，media 支持上传与鉴权读取，files 支持图片和文本附件，stickers 列出本地表情，profile 支持读取和修改双方头像。接口类型在 packages/contracts/src/chat.ts。

在京东云现有机器人主机上运行 bash install.sh，再按 MoYu 发布流程发布 API 和 Web。首次安装从现有机器人初始化人设及表情库，后续安装保留独立状态。服务复用 qq-agent 的会话编排和发送队列，通过私有 socket 与 MoYu API 通信。文字使用 CommandCode 的 DeepSeek，视觉也使用同一入口的 DeepSeek V4.1 Flash。升级会重启 worker，请在会话空闲时操作。

在 MoYu 的 nginx HTTPS server 中设置 client_max_body_size 11m，以容纳 10 MiB 附件和 multipart 包装，执行 nginx -t 后 reload。备份需包含 /var/lib/moyu-chat 下的配置、会话、头像和图片。回滚 Web/API 后可执行 systemctl disable --now moyu-chat.socket 和 systemctl stop moyu-chat.service，保留状态目录。
