# 微信 iLink

参考实现的 `assets/codex-im-bridge/src/weixin.mjs` 已经接入微信。扫码绑定和文字收发用真实机器人测过，其余部分只用假接口和本机模拟的 iLink 服务器测过，见文末。

协议细节对照腾讯维护的 [openclaw-weixin](https://github.com/Tencent/openclaw-weixin)（稳定版 2.4.10 和 3.0.0-beta-1 的源码）和它的[协议文档](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md)，以及 [Hermes Agent](https://github.com/NousResearch/hermes-agent) 的 `gateway/platforms/weixin.py`。标为“另一部署”的经验来自 [muse-dual-channel](https://github.com/wan7up/muse-dual-channel)。

## 内容

- 和飞书的主要区别
- 登录
- 请求格式
- 收消息
- 发消息
- 回复令牌和错误
- 长任务
- 参考实现的做法
- 已验证和未验证

## 和飞书的主要区别

| | 微信 iLink | 飞书 |
| --- | --- | --- |
| 收消息 | HTTP 长轮询 `getupdates`，自己保存游标 | 长连接推送 |
| 回复对象 | 发给用户，带上这个用户最近一条消息的 `context_token`，挂不到某条消息下面 | 回复到某条消息下面 |
| 处理中提示 | `sendtyping` 输入状态，另外定时发一句还在处理 | 给原消息加表情，答复可以边写边更新 |
| 编辑已发的消息 | 不能 | 能 |
| 附件 | 走 CDN，AES-128-ECB 加密 | 接口直接下载 |
| 群聊 | ClawBot 机器人一般进不了普通微信群 | 支持，参考实现只做私聊 |

## 登录

1. `POST https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3`，本人绑定时请求体只有 `{"local_token_list": []}`。用返回的 `qrcode_img_content` 生成二维码，返回的 `qrcode` 用来查状态。
2. `GET /ilink/bot/get_qrcode_status?qrcode=<qrcode>` 长轮询，单次约 35 秒，只带 `iLink-App-Id` 和 `iLink-App-ClientVersion` 两个请求头。
   - `wait` 继续等，请求失败或超时也按 `wait` 处理。
   - `scaned` 表示已扫码。
   - 状态里含 `need_verifycode` 时，让用户输入手机上显示的数字，下一次轮询带 `verify_code`。
   - `scaned_but_redirect` 时，之后的轮询改到返回的 `redirect_host`。
   - `expired` 或 `verify_code_blocked` 时重新获取二维码，超过 3 次就停下，让用户稍后再试。
   - `binded_redirect` 表示这个微信已经绑过，不会再给凭据。
   - `confirmed` 时保存 `bot_token`、`ilink_bot_id`、`baseurl` 和 `ilink_user_id`。之后的接口都用返回的 `baseurl`。
3. 扫码人的 `ilink_user_id` 可以直接作为主人。
4. 二维码要用微信的“扫一扫”扫。用户只有一台手机时，把二维码图片发到手机上的另一个应用里（参考实现发到飞书），长按保存，再在“扫一扫”里从相册选这张图。

## 请求格式

- 请求头带 `Content-Type: application/json`、`AuthorizationType: ilink_bot_token`、`Authorization: Bearer <bot_token>`、`X-WECHAT-UIN`（随机 uint32 的十进制字符串再做 base64）、`iLink-App-Id: bot`、`iLink-App-ClientVersion`。
- `iLink-App-ClientVersion` 是 openclaw-weixin 的版本号按 `主<<16 | 次<<8 | 修订` 算出的十进制整数。参考实现按稳定版 2.4.10 填写。
- 请求体带 `base_info`，包含 `channel_version` 和 `bot_agent`。参考实现的 `channel_version` 填 `2.4.10`，自己的程序名写在 `bot_agent`，例如 `MyBridge/0.1.0`。另一部署把自己的版本写在 `channel_version` 的后缀里，例如 `3.0.1/my-bridge-0.1.0`。
- 另一部署发现，网关会直接断开 Python `urllib` 发起的连接，请求头和请求体完全相同时 `curl` 正常。用 Python 实现时改用系统 `curl` 或换一个 HTTP 库再测。Node 自带的 `fetch` 正常，腾讯插件用的也是它。

## 收消息

- `POST /ilink/bot/getupdates`，请求体 `{"get_updates_buf": "<上次的游标>", "base_info": {...}}`，首次传空字符串。客户端等 35 秒没有返回时当成没有新消息。
- 返回 `msgs` 和新的 `get_updates_buf`。返回的游标非空时才保存。`longpolling_timeout_ms` 是建议的下次超时。
- `message_id`、`msg_id`、`svr_id` 是 uint64，超出 JavaScript 的安全整数。解析 JSON 前先给这几个字段的数字加上引号，做法同腾讯插件的 `parseWeixinApiJson`。
- 只处理 `message_type` 为 1（用户发的）的消息。带 `room_id`、`chat_room_id` 或 `group_id` 的群消息不处理。
- 去重键用 `message_id`，没有时用发送者、发送时间和 `seq`。Hermes 观察到 iLink 偶尔用新的消息 ID 重推同一条消息，所以再按发送者、发送时间和内容去重一次。
- 消息内容在 `item_list` 里，`type` 为 1 文字、2 图片、3 语音、4 文件、5 视频。语音条目可能在 `voice_item.text` 里带微信的转写文字。被引用的消息在条目的 `ref_msg` 里，有 `title` 和 `message_item`，分不清是谁发的。
- 附件下载地址是 `<CDN>/download?encrypted_query_param=<media.encrypt_query_param>`，CDN 默认 `https://novac2c.cdn.weixin.qq.com/c2c`。消息也可能直接给 `full_url`，只接受微信自己的域名。下载后用 AES-128-ECB 解密，去掉 PKCS7 填充。
- 密钥有三种写法。`image_item.aeskey` 是 32 位十六进制字符。`media.aes_key` 是 base64，解出 16 字节就直接用，解出 32 位十六进制字符时再按十六进制解码。
- 另一部署对同一发送者 3 秒内连发的几条做合并，再一起交给 agent。参考实现只在收到图片后等 10 秒文字，和飞书相同。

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
    "context_token": "<这个用户最近一条消息的 context_token>",
    "item_list": [{"type": 1, "text_item": {"text": "答复"}}]
  },
  "base_info": {"channel_version": "2.4.10", "bot_agent": "MyBridge/0.1.0"}
}
```

- 返回的 `ret` 或 `errcode` 不为 0 就是失败。
- 单条消息太长会返回 `ret=-2`、`errmsg` 为 `prepare failed`。腾讯插件 issue #284 里 5000 字成功，7337 字失败。Hermes 每条最多 2000 字，段与段之间隔 1.5 秒。
- 微信显示不了图片和五六级标题这类 Markdown 写法。腾讯插件只去掉这两种，其余原样发。
- 输入状态先用 `POST /ilink/bot/getconfig` 带 `ilink_user_id` 和 `context_token` 换 `typing_ticket`，再用 `POST /ilink/bot/sendtyping`，`status` 为 1 表示正在输入，2 表示取消。Hermes 把 `typing_ticket` 缓存 10 分钟，输入状态每隔几秒续一次。
- 客户端启动和停止时分别调 `POST /ilink/bot/msg/notifystart` 和 `notifystop`。
- 发图片和文件要先 `getuploadurl`，用 AES-128-ECB 加密后上传 CDN，说明文字和媒体分成两次请求。参考实现只发文字。

## 回复令牌和错误

- 每条入站消息带一个 `context_token`。腾讯插件和 Hermes 都按用户保存最新的一个，存到磁盘上，发送时取出来带上。两者的源码里都没有按时间判断令牌是否还能用。
- `sendmessage` 返回 -2 且 `errmsg` 为 `prepare failed` 或 `unknown error` 时，Hermes 认为这个用户的令牌不能用了，先去掉 `context_token` 重发一次。还失败就直接报错，不按限流重试。Hermes 的提交说明里写的是这个用户还没给机器人发过消息，或者令牌丢了，见 Hermes 的 #80125 和 #17228。其他 -2 是限流，退避后重试。
- 返回 -14 表示机器人登录失效。腾讯插件暂停这个账号的请求一小时，要重新扫码。
- 另一部署观察到令牌大约 21 到 25 小时后不能用，只有用户发文字才刷新，语音、表情和链接卡片不刷新。它的做法是过期时丢弃这条推送，等用户下次发文字。

## 长任务

- 用户发来消息后，处理多久都能把答复发回去。一台机器上 Hermes 的日志里有 78 次微信答复，其中 18 次处理超过 100 秒，最长 67 分钟，全部发出，没有一次发送失败。
- 腾讯插件 issue #286 里有人说令牌只在发消息后 2 分钟左右有效，过了就返回 -2。这只是一位用户的实验，官方没有回复，和上面的日志对不上。按它设计会把能发出去的答复扣下来。同一个错误也会在单条消息过长时出现，见上文。
- 微信不能编辑已发出的消息，也没有表情回应。Hermes 在答复还没好时每 3 分钟发一句还在处理，这个设置对所有渠道都生效，默认 180 秒（`agent.gateway_notify_interval`）。参考实现在微信里照这个做。飞书已经有处理中表情和边写边更新的答复，参考实现在飞书里不发这句。

## 参考实现的做法

- **绑定。** 在飞书里发 `/微信登录`，桥接程序把二维码图片和链接发回飞书，微信要求核对数字时直接把数字发到飞书。也可以在电脑上运行 `codex-im weixin login`。扫码人自动成为主人，没拿到扫码人 ID 时用 `codex-im pair --channel weixin` 生成配对码。`bot_token` 存进系统钥匙串，服务名 `codex-im-bridge.weixin`。
- **收消息。** 长轮询，每条消息先存回复令牌、交给桥接逻辑落库，再保存游标。中途退出时服务端会重推，靠消息 ID 去重。只收主人的私聊，群消息、机器人自己发的、别的机器人账号的消息都不处理。
- **附件。** 图片、文件、视频下载解密后存到本机，单个不超过 30 MB，路径附在消息里交给 agent。语音用微信的转写文字。Codex 听不了 silk 格式的语音，没有转写时说明一下。
- **回消息。** 答复直接发到聊天里，按 2000 字分段，段与段之间隔 1 秒。分段进度存在数据库里，重试时只发剩下的段。
- **发送失败。** 遇到上面那种令牌不能用的 -2 或 -14 时先不带令牌重发一次，还失败按普通失败退避重试 8 次。用户在重试期间发来新消息，就马上再试一次，这时也拿到了新令牌。
- **处理中。** 输入状态每 5 秒续一次，直到这一轮结束。答复还没好时每 3 分钟发一句“还在处理，已经 N 分钟。”，从机器人上一次给这个聊天发消息算起。agent 还没开始处理时改说“还在排队”。后台任务不发，结果做完会自动送到。
- **连接。** -14 时暂停 1 小时，`codex-im status` 显示要重新扫码。其他错误连续 3 次就退避 30 秒，否则 2 秒后重试。启动和停止时调 `notifystart` 和 `notifystop`，失败不影响收发。
- **一个机器人只给一个进程。** 用锁文件保证同一个微信机器人只有一个轮询进程。已有 OpenClaw 或 Hermes 的微信渠道在用时，另外扫码绑定一个机器人。实测中，已有一个机器人时再扫码，得到的是一个新的机器人账号，两者互不影响。
- **会话。** 微信消息进「微信 · 入口」会话，和飞书的入口分开。

## 已验证和未验证

- 2026 年 12 月用真实微信测过扫码绑定（二维码经飞书发到手机）和一条文字消息，消息进了「微信 · 入口」会话，10 秒内收到答复。
- 用真实网络确认过 `get_bot_qrcode` 能拿到二维码，`get_qrcode_status` 返回 `wait`，无效令牌调 `getupdates` 返回 -14。
- 用本机模拟的 iLink 服务器走过一遍真实的 Codex 会话，大整数消息 ID 没有丢精度，答复带着回复令牌发回。
- 长任务提示、做完多久后发出、附件下载和解密、语音、引用、分段续发、发送失败重试、插话和停止，只用假接口测过。长任务能发出去的依据是 Hermes 的源码和日志。
