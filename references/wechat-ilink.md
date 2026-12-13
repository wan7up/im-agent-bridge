# 微信 iLink

参考实现还没有接入微信。下面的协议要点来自腾讯维护的 [openclaw-weixin](https://github.com/Tencent/openclaw-weixin) 和它的[协议文档](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md)。运行中的经验来自另一个已在使用的部署 [muse-dual-channel](https://github.com/wan7up/muse-dual-channel)，标为“实际部署”。接入前用自己的账号实测一遍。

## 内容

- 和飞书的主要区别
- 登录
- 请求格式
- 收消息
- 发消息
- 错误和令牌
- 接进参考实现要改的地方

## 和飞书的主要区别

| | 微信 iLink | 飞书 |
| --- | --- | --- |
| 收消息 | HTTP 长轮询 `getupdates`，自己保存游标 | 长连接推送 |
| 回复对象 | 发给用户，带上收到消息时的 `context_token` | 回复到某条消息下面 |
| 处理中提示 | `sendtyping` 输入状态 | 给原消息加表情 |
| 能否随时主动发 | 令牌约一天过期，用户发文字后才刷新（实际部署） | 可以 |
| 附件 | 走 CDN，AES-128-ECB 加密 | 接口直接下载 |

## 登录

1. `POST https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3`，本人绑定时请求体只有 `{"local_token_list": []}`。用返回的 `qrcode_img_content` 生成二维码。
2. `GET /ilink/bot/get_qrcode_status?qrcode=<qrcode>` 长轮询，单次约 35 秒。
   - `wait` 继续等，请求失败也按 `wait` 处理。
   - `scaned` 表示已扫码。
   - 状态里含 `need_verifycode` 时，让用户输入手机上显示的数字，下一次轮询带 `verify_code`。
   - `scaned_but_redirect` 时，之后的轮询改到返回的 `redirect_host`。
   - `expired` 或 `verify_code_blocked` 时重新获取二维码，超过 3 次就停下，让用户稍后再试。
   - `confirmed` 时保存 `bot_token`、`ilink_bot_id`、`baseurl` 和 `ilink_user_id`。之后的接口都用返回的 `baseurl`。
3. 扫码人的 `ilink_user_id` 可以直接作为主人。

## 请求格式

- 请求头带 `Content-Type: application/json`、`AuthorizationType: ilink_bot_token`、`Authorization: Bearer <bot_token>`、`X-WECHAT-UIN`（随机 uint32 的十进制字符串再做 base64）、`iLink-App-Id: bot`、`iLink-App-ClientVersion`。
- 请求体带 `base_info`，包含 `channel_version` 和 `bot_agent`。`channel_version` 的前三段必须是 openclaw-weixin 的版本号，自己的版本放在后缀里，例如 `3.0.1/my-bridge-0.1.0`。写成别的格式时，后台识别不出版本。
- 实际部署发现，网关会直接断开 Python `urllib` 发起的连接，请求头和请求体完全相同时 `curl` 正常。用 Python 实现时改用系统 `curl` 或换一个 HTTP 库再测。

## 收消息

- `POST /ilink/bot/getupdates`，请求体 `{"get_updates_buf": "<上次的游标>", "base_info": {...}}`，首次传空字符串。
- 返回 `msgs` 和新的 `get_updates_buf`。游标和消息一起持久化，返回的游标非空时才更新。`longpolling_timeout_ms` 是建议的下次超时。
- 只处理 `message_type` 为 1（用户发的）的消息，带 `group_id` 的群消息不处理。
- 去重键用 `from_user_id` 加 `message_id`，没有 `message_id` 时用 `seq`。
- 消息内容在 `item_list` 里，`type` 为 1 文字、2 图片、3 语音、4 文件、5 视频。语音条目可能带转写文字。被引用的消息在条目的 `ref_msg` 里。
- 每条消息带 `context_token`，回复时要用。把它存在桥接程序自己的数据库里，不交给模型。
- 实际部署对同一发送者 3 秒内连发的几条做合并，再一起交给 agent。

## 发消息

`POST /ilink/bot/sendmessage`，文字消息的请求体如下。

```json
{
  "msg": {
    "from_user_id": "",
    "to_user_id": "<用户 ID>",
    "client_id": "<每次请求不同的 ID>",
    "message_type": 2,
    "message_state": 2,
    "context_token": "<收到消息时的 context_token>",
    "item_list": [{"type": 1, "text_item": {"text": "答复"}}]
  },
  "base_info": {"channel_version": "3.0.1/my-bridge-0.1.0", "bot_agent": "my-bridge/0.1.0"}
}
```

- 输入状态先用 `POST /ilink/bot/getconfig` 换 `typing_ticket`，再用 `POST /ilink/bot/sendtyping`，`status` 为 1 表示正在输入，2 表示取消。
- 客户端启动和停止时分别调 `POST /ilink/bot/msg/notifystart` 和 `notifystop`。
- 发图片和文件要先 `getuploadurl`，用 AES-128-ECB 加密后上传 CDN，说明文字和媒体分成两次请求。参考实现只需要发文字时可以先不做。

## 错误和令牌

- `getupdates` 返回 `ret` 或 `errcode` 为 -14 表示会话失效。腾讯的客户端会暂停这个账号一小时，实际部署的做法是提示重新扫码登录。
- `sendmessage` 返回 `ret` 为 -2 表示 `context_token` 已过期（实际部署）。
- 实际部署观察到 `context_token` 大约 21 到 25 小时过期，只有用户发文字消息才会刷新，语音、表情和链接卡片不刷新。
- 实际部署的做法是过期时直接丢弃这条推送，不排队等补发。等用户下次发文字，带来新令牌后自然恢复。
- 对这个场景的影响是，用户发来的消息总能回复，因为回复时令牌是新的。耗时很长的后台任务做完时，如果用户已经一天没发过文字，结果发不到微信上，要在电脑上看。

## 接进参考实现要改的地方

- 写一个微信渠道对象，接口和 `src/feishu.mjs` 的 `FeishuChannel` 相同。`reply(messageId, text, uuid, { chatId })` 里按 `messageId` 从数据库查出对应的 `from_user_id` 和 `context_token` 再发送。`addTyping` 和 `removeReaction` 改成输入状态，`markFailed` 可以省略。
- 回复挂不到原消息下面。并行处理几条消息时，在答复开头带上原话的前几个字，用户才分得清是哪条的答复。
- 微信没有 3 秒确认的要求，但游标要和消息一起写库，进程在两者之间崩溃时才不会丢消息或重复。
- 桥接程序的 `CHANNEL_NAMES` 已经有 `weixin`，会话标题会是「微信 · 入口」。
- 避免两个进程同时长轮询同一个微信机器人。已有 OpenClaw 或 Hermes 的微信渠道在用时，先停掉它或另外绑定一个机器人。
