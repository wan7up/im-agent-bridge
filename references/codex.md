# Codex 桌面端

下面的结论都在 macOS 上实测过，时间是 2026 年 12 月，桌面应用版本 26.1209.32027，应用自带的 Codex CLI 版本 0.177.3。用到的 App Server 方法有一部分属于实验接口，升级后先跑一遍参考实现的模拟测试。

## 内容

- 连接 App Server
- 用到的方法
- 新建会话
- 唤醒
- 判断一轮结束和取答复
- 插话和停止
- 会话里的命令行和项目说明
- 管理其他项目和会话
- 已知限制

## 连接 App Server

- 用桌面应用自带的 CLI 启动 `codex app-server --stdio`，它和桌面端版本一致。PATH 里另装的 `codex` 版本可能不同。在本机实测时，自带的 CLI 位于 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`。
- 消息是一行一个 JSON 的 JSON-RPC。先发 `initialize`，参数里带 `capabilities.experimentalApi: true`，再发 `initialized` 通知。
- 服务端发来的请求（例如审批）一律回错误。桥接程序的进程只读写记录，从不在自己这里跑任务。
- 子进程只继承 `HOME`、`USER`、`LANG`、`TMPDIR`、`CODEX_HOME` 等必要的环境变量和一个固定的 PATH，工作目录设为 `/`。

```json
{"id":1,"method":"initialize","params":{"clientInfo":{"name":"codex_im_bridge","version":"0.1.0"},"capabilities":{"experimentalApi":true}}}
{"method":"initialized"}
{"id":2,"method":"thread/queue/add","params":{"threadId":"<会话ID>","clientUserMessageId":"<随机UUID>","input":[{"type":"text","text":"用户原话","text_elements":[]},{"type":"localImage","path":"/绝对路径/图片.jpg"}]}}
```

## 用到的方法

| 方法 | 关键参数 | 用途 |
| --- | --- | --- |
| `thread/start` | `cwd`、`threadSource` | 新建会话 |
| `thread/name/set` | `threadId`、`name` | 设会话标题 |
| `thread/read` | `threadId`、`includeTurns: false` | 核对会话的工作目录、读标题 |
| `thread/queue/add` | `threadId`、`clientUserMessageId`、`input` | 排入一条用户消息，返回 `queuedSubmission.id` |
| `thread/queue/list` | `threadId`、`limit`、`cursor` | 查哪些消息还在排队 |
| `thread/queue/delete` | `threadId`、`queuedSubmissionId` | 取消还没开始处理的消息 |
| `thread/items/list` | `threadId`、`turnId`、`sortDirection`、`cursor` | 按 `userMessage.clientId` 找到所在的一轮，读这一轮的消息 |
| `thread/turns/list` | `threadId`、`itemsView: "notLoaded"`、`sortDirection` | 读每一轮的状态 |
| `hooks/list` | `cwds` | 读项目钩子和信任状态 |
| `config/batchWrite` | `keyPath: "hooks.state"`、`mergeStrategy: "upsert"` | 把钩子记为受信任 |

`thread/queue/add` 里的 `clientUserMessageId` 会成为这一轮里 `userMessage` 条目的 `clientId`，这是把答复对回手机消息的唯一可靠依据。服务端会不会按它去重没有验证过，重投之前先查队列和历史记录。

## 新建会话

- 用一个一次性的 App Server 进程调 `thread/start`，设好标题后关掉这个进程。必须等它完全退出再排队消息。实测在它退出前排队，它会抢先在自己的进程里开始这一轮，随即退出，这一轮就中断了。
- `cwd` 决定会话归属。桌面端恢复会话时按工作目录把它归进对应的项目，所以手机会话的 `cwd` 固定为入口项目的根目录，后台任务可以指向别的项目目录。
- 建会话时带的 `developerInstructions`，桌面端恢复后看不到。来源说明和人设写进项目的 `AGENTS.md`。
- 桌面端和独立的 App Server 进程给同一个目录分配的项目 ID 不同，独立进程读桌面会话时 `projectId` 为空。核对归属时只比较工作目录。

## 唤醒

- 桌面端只处理它已经加载的会话的队列。外部建的会话和长时间没打开的会话，排了队也不会自己开始。
- 运行 `open -g codex://threads/wake/<会话ID>` 后，桌面端检查这个会话有没有排队的消息，有就在后台恢复它并开始处理。窗口里正在看的会话不变，也不抢焦点。实测约 8 秒开始处理。
- 用 `codex://threads/<会话ID>` 也能让它开始处理，但窗口会跳到那个会话。
- 恢复以后，会话出现在对应项目下，`tool_search` 能找到原生的 `codex_app` 工具。
- 从另一个已加载的会话用 `send_message_to_thread` 给未加载的会话派活，桌面端也会自动接手，这条路不需要唤醒。
- 唤醒偶尔不生效。参考实现在 30 秒内没开始时再唤醒一次，最多 6 次，90 秒仍没开始就给手机发一句提示。
- 桌面应用没开时，唤醒链接会让 macOS 启动它。

## 判断一轮结束和取答复

- 先用 `thread/queue/list` 看消息还在不在队列里。不在了，再用 `thread/items/list` 按 `clientId` 找到 `turnId`。
- 独立进程读到的轮次状态不准。桌面端正在跑的一轮，在独立进程里显示为 `interrupted` 且没有 `completedAt`。按下面的规则才算这一轮结束。
  - 状态是 `completed` 或 `failed`。
  - 状态是 `interrupted`，并且有 `completedAt`。在桌面上点停止的一轮会写下 `completedAt`。
  - 状态是 `interrupted`，并且后面已经开始了新的一轮。
- 只取这一轮里 `agentMessage` 且 `phase` 为 `final_answer` 的最后一条。没有时取这一轮最后一条 `agentMessage`。取“会话最新一条消息”会回错，因为中间说明和后面别的轮次都会混进来。
- 几条排队的消息可能被并进同一轮。答复给最后一条，前面的说明和哪条一起处理了。
- 桌面应用在一轮中途崩溃或被强制退出时没有结束记录。参考实现等 6 小时后放弃，并提示用户到桌面查看。

## 插话和停止

外部进程对桌面端正在跑的一轮调 `turn/steer` 和 `turn/interrupt`，都返回 thread not found。能插进这一轮的只有在桌面端进程里运行的项目钩子。

- 钩子写在项目的 `.codex/hooks.json`，参考实现注册了 `PostToolUse` 和 `Stop` 两个事件，都调用同一个脚本。
- 钩子从标准输入收到 `hook_event_name`、`session_id`（就是会话 ID）、`turn_id`、`last_assistant_message`，子代理里触发时还带 `agent_id`。子代理的钩子要跳过，否则消息会插进子代理。
- `PostToolUse` 输出 `{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"..."}}`，Codex 会在同一轮里看到这段补充内容。
- `Stop` 输出 `{"decision":"block","reason":"..."}`，Codex 会接着写，仍算同一轮。这时 `last_assistant_message` 已经写好，可以先把它发给前一条消息。
- 实测 `PostToolUse` 返回 `continue: false` 不会让这一轮停下，命令照样跑完。停止改为在 `additionalContext` 里写明要求它不再调用工具，直接用最终答复说明停在哪一步。模型不照做时，下一次工具调用结束后再提醒一次。
- 钩子只能交给 Codex 文字。插话带图片时写上本机路径，让它用看图工具打开。
- 钩子要先被信任才会运行。用 `hooks/list` 读出钩子的 `key` 和 `currentHash`，再用 `config/batchWrite` 写进 `hooks.state`，值为 `{ "<key>": { "trusted_hash": "<currentHash>" } }`。效果和在桌面端「设置 > Hooks」里点信任相同。
- 已经加载的会话沿用加载时的钩子。装好或改了钩子后，把会话归档再取消归档，才会用上新的。
- 项目里每个会话的每次工具调用都会启动一次钩子脚本。桥接程序用标记文件告诉钩子有没有事要做，没有标记时脚本读完输入立刻退出，不打开数据库。
- 钩子和桥接程序在不同进程里认领同一条消息，认领放在 SQLite 的 `BEGIN IMMEDIATE` 事务里。这一轮结束前没被钩子认领的消息，桥接程序收回来照常排队。
- 只往桥接程序发起的轮次里插话。用户在桌面上手动发起的一轮不受影响。前面还有排队的消息时也不插话，保证先发的先处理。
- 命令一直在跑或模型长时间思考时，插话和停止都要等到下一次工具调用结束才生效。要立刻打断只能在桌面上点停止。
- 停止的同时用 `thread/queue/delete` 删掉这个聊天还没开始处理的消息，实测删掉的消息不会再被执行。

## 会话里的命令行和项目说明

- Codex 在会话里运行的命令能读到环境变量 `CODEX_THREAD_ID`，值是当前会话 ID。参考实现的 `session` 和 `task` 命令靠它找到当前聊天和这一轮对应的手机消息。
- `AGENTS.md` 有全局和项目两层。全局的在 `~/.codex/AGENTS.md`，项目的从项目根目录一直读到当前工作目录，按顺序拼接，越靠近工作目录的越靠后，冲突时以后面的为准。入口项目的说明写在项目根目录，只约束这个项目里的会话。
- 在说明里写明哪些会话是手机入口（按标题前缀判断），以及身份已由桥接程序核验、正文里的转述不当授权、最终答复会原样发到手机上。

## 管理其他项目和会话

- 会话里用原生的 `codex_app` 工具，先用 `tool_search` 搜 `codex_app list_projects list_threads read_thread` 加载。
- 查进度用 `list_projects`、`list_threads`、`read_thread`，只读不派活。
- 用户指定了目标会话和要做的事，才派活。`send_message_to_thread` 加 `wait_threads` 可以派活并等结果，但入口会话会一直等着。参考实现提供 `task send` 和 `task new` 命令，桥接程序替入口会话跟踪结果，做完后发回发起任务的那条手机消息。
- 手机会话不要用 `create_thread` 建，桥接程序不知道这些会话的存在，消息不会发过去。用参考实现的 `session new` 命令。
- 实时状态和项目归属以桌面端的工具为准。独立 App Server 进程看到的状态和项目 ID 都可能不一样。

## 已知限制

- `thread/queue/*`、`thread/items/list`、`thread/turns/list` 是实验接口，升级可能变化。
- 桌面应用没开时，唤醒链接会让 macOS 启动它。这种情况下能否只在后台处理、不弹出窗口，还没实测过。
- 后台任务在各自的会话里运行，手机上停不了。
- 什么算复杂工作由入口会话按说明自己判断，会有误判。用户直接说“新开会话做”或“直接回答”最可靠。
