# Codex 飞书和微信桥接程序

把飞书机器人和微信 ClawBot（iLink）收到的私聊消息转进 Codex 桌面端某个项目里的会话，等这一轮的最终答复出来再发回去。飞书的答复回到原消息下面，微信的答复发到聊天里。在 macOS 上以 LaunchAgent 常驻。设计说明和实测结论见上两级目录的 `SKILL.md` 和 `references/`。

## 要求

- macOS，装好 Codex 桌面端并登录。
- Node 22.13 以上（用到内置的 `node:sqlite`）。
- 一个专门给手机入口用的 Codex 项目目录，已在桌面端添加为项目并信任。项目钩子只在受信任的项目里运行。

## 部署

1. 把本目录复制到入口项目里，命名为 `bridge`。桥接程序默认把上一级目录当作入口项目。
2. 把 `AGENTS.template.md` 复制到入口项目根目录，改名为 `AGENTS.md`，按需修改人设。
3. 安装依赖并启动后台服务。`install` 会顺带写入项目的 `.codex/hooks.json`，并把这两个钩子记为受信任。

```sh
cd <入口项目>/bridge
npm ci
node bin/codex-im.mjs install
```

4. 接入飞书。扫码会自动建一个机器人，扫码人自动成为主人。二维码约 10 分钟过期，`--rounds` 控制过期后自动换码的次数，`--qr` 指定二维码图片的位置。

```sh
node bin/codex-im.mjs feishu login
```

扫码不可用时，先按 `references/feishu.md` 在开放平台手动建应用，再运行下面的命令。App Secret 在提示后输入，命令会给出一个 6 位配对码，30 分钟内在飞书里发给机器人即可绑定。

```sh
node bin/codex-im.mjs feishu setup --app-id cli_xxxxxxxx
```

5. 按需接入微信。在飞书里给机器人发 `/微信登录`，二维码图片和链接会发回飞书。用另一台设备上的微信扫码，或者在手机上长按保存图片，再在微信“扫一扫”里从相册选这张图。微信要求核对数字时，把手机上显示的数字直接发到飞书。不用飞书时在电脑上运行下面的命令，二维码路径和链接打印在终端，数字也在终端输入。

```sh
node bin/codex-im.mjs weixin login
```

扫码的微信自动成为主人。二维码几分钟内有效，过期后自动换新码，最多 3 个。后台服务 5 秒内发现配置变化，开始收微信消息。

6. 检查状态，再用本机模拟消息走一遍真实的 Codex 会话。

```sh
node bin/codex-im.mjs status
node bin/codex-im.mjs simulate "你好，说一下你能做什么"
```

模拟会建一个「本机模拟 · 入口」会话，测完可以删掉。

## 命令

| 命令 | 作用 |
| --- | --- |
| `daemon` | 前台运行桥接服务，LaunchAgent 用它 |
| `install`、`uninstall` | 安装或移除后台服务，移除时保留配置、密钥和消息记录 |
| `status` | 查看配置、服务、长连接、消息和钩子的状态 |
| `feishu login` | 扫码建机器人并保存凭据 |
| `feishu setup --app-id ID` | 手动填写 App ID，App Secret 从输入读取 |
| `weixin login` | 微信扫码绑定 ClawBot 机器人，扫码的人成为主人 |
| `pair [--channel weixin]` | 生成新的配对码，默认给飞书用 |
| `session list`、`session new 标题`、`session use 序号` | 在手机会话里由 Codex 运行，管理当前聊天的会话 |
| `task new --title 标题 [--cwd 目录 \| --dir 英文短名]` | 在手机会话里由 Codex 运行，新开会话做一件事，做完把结果发回手机 |
| `task send --thread 会话ID`、`task list` | 交给已有会话做，或列出后台任务 |
| `hooks install`、`hooks status` | 安装或查看插话用的钩子 |
| `simulate "文字" [--image 图片] [--then "第二条" --after 秒]` | 本机模拟消息，走真实的 Codex 会话 |

手机上可以直接发 `/新会话 标题`、`/会话`、`/切换 序号`、`/返回`、`/状态`、`/停止`、`/帮助`。飞书里还可以发 `/微信登录`。

## 本机文件

| 内容 | 位置 |
| --- | --- |
| 配置 | `~/Library/Application Support/codex-im-bridge/config.json` |
| 消息数据库 | 同一目录下的 `bridge.sqlite` |
| 下载的附件 | 同一目录下的 `media/日期/` |
| 日志 | `~/Library/Logs/codex-im-bridge/`，`daemon.log` 和 `hook.log` |
| 飞书 App Secret | macOS 钥匙串，服务名 `codex-im-bridge.feishu`，账户名是 App ID |
| 微信 bot_token | macOS 钥匙串，服务名 `codex-im-bridge.weixin`，账户名是机器人账号 |
| 后台服务 | `~/Library/LaunchAgents/com.codex.im-bridge.plist` |

配置改动后服务会在 5 秒内自动重新加载。

## 环境变量

默认值适合大多数情况。运行 `install` 时设置的这些变量会一并写进后台服务。

| 变量 | 默认值 |
| --- | --- |
| `CODEX_IM_PROJECT_DIR` | 本目录的上一级 |
| `CODEX_IM_CLI` | 桌面应用自带的 Codex CLI，找不到时用 PATH 里的 `codex` |
| `CODEX_IM_TZ` | 系统时区 |
| `CODEX_IM_TASK_ROOT` | `~/Documents/Codex`，`task new --dir` 在它下面按日期建目录 |
| `CODEX_IM_STATE_DIR`、`CODEX_IM_LOG_DIR` | 见上表 |

## 换 agent 或渠道

`src/bridge.mjs` 和 `src/store.mjs` 与具体的 agent 和渠道无关，换的时候保留。

换 agent 时，提供一个和 `src/codex.mjs` 里 `CodexGateway` 方法相同的对象。

| 方法 | 返回 |
| --- | --- |
| `createThread({ cwd, title })` | `{ id, cwd }` |
| `readThread(threadId)` | 至少有 `cwd`，可选 `name`、`preview` |
| `queueMessage({ threadId, clientId, text, images })` | 队列项 ID |
| `queuedClientIds(threadId)` | 还在排队的关联 ID 集合 |
| `removeQueued(threadId, clientIds)` | 删掉了的关联 ID 集合 |
| `findTurnsByClientId(threadId, clientIds)` | 关联 ID 到轮次 ID 的映射 |
| `turnStatuses(threadId, turnIds)` | 轮次 ID 到 `{ status, completedAt, error, newer }` 的映射，`newer` 是比它新的轮次数 |
| `turnItems(threadId, turnId)` | 这一轮的条目，答复是 `{ type: 'agentMessage', text, phase }` |
| `wake(threadId)` | 让 agent 开始处理排队的消息 |

插话和停止靠 `bin/codex-im-hook.mjs` 和 `src/steer.mjs`，钩子的输入输出格式要换成目标 agent 的。agent 没有钩子时，创建 `Bridge` 时不传 `steerDir`，新消息就一律排队。

换渠道时，仿照 `src/feishu.mjs` 的 `FeishuChannel` 或 `src/weixin.mjs` 的 `WeixinChannel` 提供一个对象，放进 `channels`，再把收到的事件交给 `bridge.handleInbound(event)`。各方法的最后一个参数是 `{ chatId }`，渠道不能按消息 ID 回复时（例如微信）用它找到聊天。

| 方法或属性 | 说明 |
| --- | --- |
| `reply(messageId, text, uuid, { chatId })` | 回复答复，`uuid` 用来让平台去重 |
| `addTyping(messageId, { chatId })` | 加处理中标记，返回之后删除时要用的 ID。微信用输入状态代替 |
| `removeReaction(messageId, reactionId, { chatId })` | 删掉处理中标记，标记已经不在时返回 `true` |
| `markFailed(messageId, { chatId })` | 可选，标记这一轮失败 |
| `prepare(row, meta)` | 可选，下载附件、读引用，返回 `{ text, quote, attachments }` |
| `botOpenId` | 可选，机器人自己的 ID，用来过滤它自己发的消息 |
| `progressEvery` | 可选，毫秒。答复还没好时每隔这么久发一句还在处理。平台没有处理中标记、也不能编辑已发消息时用，微信设为 3 分钟 |
| `startPreview`、`editReply` | 可选，只有飞书用。答复边写边更新到同一条消息 |
| `replyImage(messageId, file, uuid, { chatId })` | 可选，只有飞书用，发微信登录的二维码 |

事件的字段是 `channel`、`appId`（飞书是 App ID，微信是机器人账号）、`messageId`、`chatId`、`chatType`（私聊为 `p2p`）、`senderType`（用户为 `user`）、`senderId`、`createTime`（毫秒）、`text`，以及 `meta.type`、`meta.resources`、`meta.merged`、`meta.parentId`、`meta.quote`。

## 测试

```sh
npm test
```

77 项测试用假对象代替 Codex、飞书和微信，钩子脚本在临时目录里实际运行一遍，不碰本机的配置和会话。

## 卸载

```sh
node bin/codex-im.mjs uninstall
```

之后按需删掉项目里的 `.codex/hooks.json`、上面列出的状态目录和日志目录，以及钥匙串里的密钥。
