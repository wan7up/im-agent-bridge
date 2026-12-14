# 飞书机器人

参考实现用官方 Node SDK `@larksuiteoapi/node-sdk` 1.77.0，2026 年 12 月用真实机器人测过扫码接入、文字收发和单张图片。图片和文字合并、文件、合并转发、引用回复、撤回后改发只用假接口和本机模拟测过。

收发流程对照了 Hermes Agent 的飞书适配器（`plugins/platforms/feishu/adapter.py`）和飞书官方 OpenClaw 插件 `@larksuite/openclaw-lark`。

## 内容

- 扫码建机器人
- 手动接入
- 收消息
- 消息内容
- 回消息
- 连接和进程

## 扫码建机器人

和 `@larksuite/openclaw-lark-tools` 用的是同一个官方接口，扫码后自动创建一个应用，扫码人就是主人。

1. `POST https://accounts.feishu.cn/oauth/v1/app/registration`，表单编码，`action=init`。返回的 `supported_auth_methods` 里要有 `client_secret`。
2. 同一地址，`action=begin`、`archetype=PersonalAgent`、`auth_method=client_secret`、`request_user_info=open_id`。返回 `device_code`、`verification_uri_complete`、`interval` 和 `expire_in`（约 10 分钟）。
3. 把 `verification_uri_complete` 加上查询参数 `from=onboard` 生成二维码给用户扫。
4. 每隔 `interval` 秒用 `action=poll`、`device_code` 轮询。
   - `authorization_pending` 表示还没扫，继续等。
   - `slow_down` 表示轮询太快，间隔加 5 秒。
   - `access_denied` 表示用户拒绝了授权。
   - `expired_token` 表示二维码过期，重新 begin 换一个码。
   - 成功时返回 `client_id`（App ID）、`client_secret` 和 `user_info.open_id`。
   - `user_info.tenant_brand` 是 `lark` 时，之后的请求改用 `accounts.larksuite.com` 和 `open.larksuite.com`。
5. 用 `POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal` 校验凭据，通过后把 App Secret 存进钥匙串，把 `open_id` 加进主人名单。

- 二维码图片里含有能换到密钥的地址，只给用户本人看，权限设为 600，扫码成功、失败或中途退出都删掉。
- 扫码建的应用会带上文档、多维表格、日历、任务等很多用不到的权限。接入后提醒用户到开放平台删掉多余的权限，降低密钥泄露时的影响。
- 没拿到 `open_id` 时，退回配对码绑定。

## 手动接入

扫码不可用时，在[飞书开放平台](https://open.feishu.cn/app)手动建企业自建应用。

1. 开启机器人能力。
2. 在事件订阅里选“使用长连接接收事件”，添加 `im.message.receive_v1`。
3. 开通权限。必需的是读取用户发给机器人的单聊消息（`im:message.p2p_msg:readonly`）和以应用身份发消息（`im:message:send_as_bot`）。下载图片和文件要获取消息中的资源文件（`im:resource`），读引用和合并转发要获取消息，加处理中表情要消息表情回复，名称以开放平台上显示的为准。
4. 改了权限或事件后发布新版本才生效。
5. 让用户在终端输入 App ID 和 App Secret，密钥不进命令行参数和历史记录。校验通过后生成一个 6 位配对码，30 分钟内在飞书里发给机器人，桥接程序就把这个发送者绑定为主人。

## 收消息

- 用 SDK 的 `WSClient` 建长连接，`autoReconnect: true`，再用 `EventDispatcher` 注册 `im.message.receive_v1`。电脑主动连出去，不需要公网地址。
- 回调里只做同步落库，然后立即返回，满足 3 秒内确认的要求。超时飞书会重发。
- 下面这些事件正常使用时也会推送，注册空处理，否则 SDK 会一直打印 `no ... handle` 警告。
  - `im.message.message_read_v1`
  - `im.message.reaction.created_v1`、`im.message.reaction.deleted_v1`（机器人自己加的处理中表情也会触发）
  - `im.message.recalled_v1`
  - `im.chat.access_event.bot_p2p_chat_entered_v1`
  - `im.chat.member.bot.added_v1`、`im.chat.member.bot.deleted_v1`
- 启动时调 `GET /open-apis/bot/v3/info` 读机器人自己的 `open_id`，过滤机器人自己发出的消息。
- 校验事件的 `app_id`、`chat_type` 为 `p2p`、`sender.sender_type` 为 `user`，发送者看 `sender.sender_id.open_id`。
- 去重键是 `message.message_id`。`message.create_time` 是毫秒时间戳，用来判断消息是不是断线期间补推的旧消息。

## 消息内容

- `content` 是 JSON 字符串，按 `message_type` 解析。
  - `text` 取 `text`，把 `@_user_1` 这类占位换成 `mentions` 里的名字。
  - `post` 是富文本，逐个元素拼接，`img` 和 `media` 元素记成附件。
  - `image`、`file`、`audio`、`media` 记成附件，`media` 是视频。
  - `merge_forward` 要另外调 `GET /open-apis/im/v1/messages/<message_id>` 展开。子消息的 `upper_message_id` 指向所在的合并转发。
  - `interactive`（卡片）、`sticker`、`share_chat`、`share_user`、`location` 转成简短的文字说明。
- 附件用 `im.messageResource.get` 下载，`type` 为 `image` 或 `file`，参考实现限制单个 30 MB。合并转发里的附件，接口不允许下载，只写明有附件。
- 引用回复时事件带 `parent_id`，用获取消息的接口读出被引用的内容，附在用户原话后面。
- 飞书手机端发图片时不能同时带文字，用户会先发图片再补文字。只有图片的消息先等 10 秒，期间来了文字就合成一条投递，答复回到最后一条下面。连发几张图时从最后一张算起，最长等 1 分钟。文字、文件、语音、视频和合并转发不等。
- 以 `/` 开头的纯文字当成命令。飞书有时把只有一行字的消息按富文本发来，例如输入框把 `/微信登录` 显示成代码样式时，所以没有附件的富文本也认命令。带图片或文件的不认，免得把图片说明当成命令。

## 回消息

- 用 `im.message.reply` 回复到原消息下面。请求体的 `uuid` 让飞书在 1 小时内对同一请求去重，最长 50 个字符，分段发送时每段用不同的值。
- 答复里有 Markdown 写法时发 `post`，内容是 `{"zh_cn":{"content":[[{"tag":"md","text":"..."}]]}}`。代码块单独放一个 `md` 元素，和其他内容放在一起时飞书会吞掉代码块后面的内容。没有 Markdown 写法时发纯文本。
- `post` 被拒收时去掉 Markdown 改发纯文本。
- 长答复按 4000 字分段。切点落在代码块里时，两段都补齐代码块的标记。
- 答复可以边写边更新到同一条回复里。参考实现先用 `im.message.reply` 发出第一段，之后用 `im.message.update` 编辑这条消息，至少隔 1.5 秒一次，最多编辑 17 次，最后用完整答复收尾。编辑失败时改用普通回复发完整答复，沿用原来的 `uuid`，不会重复。只更新最终答复的正文，不发思考和工具记录。
- Codex 桌面端不对外提供逐字的输出。参考实现主要靠入口会话自己提交已写好的段落，项目说明文件要求它写长答复时每写好一段就运行 `bin/feishu-paragraph.mjs`，桥接程序再更新到飞书。这一轮里已经出现标为最终答复的消息时，也会拿它来更新。这部分只用本机模拟测过。
- 原消息已撤回或删除时，回复接口返回错误码 230011 或 231003。这时改用 `im.message.create` 发到 `chat_id`，之后不再对原消息做任何操作。
- 处理中给原消息加 `Typing` 表情（`im.messageReaction.create`），答复后删掉。这一轮失败或中断时加 `CrossMark` 表情。处理中表情没删掉时不叠加失败表情。成功不加表情，答复本身就是信号。

## 连接和进程

- 同一个应用只保持一条长连接，多开时每条消息只随机推给其中一条。参考实现在本地用锁文件记录持有连接的进程号，进程不在了才允许接手。
- 已有其他程序（例如 OpenClaw 或 Hermes 的飞书渠道）连着同一个应用时，新建一个应用给桥接程序用。
- SDK 自带断线重连。另外每 30 秒检查一次连接状态，处于失败状态或 3 分钟没连上时关掉旧连接重建。
- 断线期间飞书可能在重连后补推旧消息，发出超过 30 分钟的不执行，回复一句说明原因。
