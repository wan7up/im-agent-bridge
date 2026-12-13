# im-agent-bridge

让你在手机上通过飞书机器人（之后是微信 iLink）私聊电脑上的 agent。消息进入 agent 自己的原生会话，它用自己的工具处理，可以续聊、新开会话、查看和指派其他项目的会话，最终答复回到手机上的原消息下面。

这个仓库是一份 skill，给 agent 读的说明在 [SKILL.md](SKILL.md)。它以 Codex 桌面端为主写成，附带一套实测可用的 Codex 加飞书桥接程序，也写明了换成其他 agent 或渠道时要改什么。

## 内容

| 路径 | 内容 |
| --- | --- |
| [SKILL.md](SKILL.md) | 架构、agent 端需要的能力、必须守住的规则、时间参数和验收步骤 |
| [references/codex.md](references/codex.md) | Codex 桌面端的 App Server 接口、唤醒、判断一轮结束、钩子插话和停止 |
| [references/feishu.md](references/feishu.md) | 飞书扫码建机器人、手动接入、收发消息和附件 |
| [references/wechat-ilink.md](references/wechat-ilink.md) | 微信 iLink 协议要点和接入时要改的地方，参考实现尚未接入 |
| [references/other-agents.md](references/other-agents.md) | OpenClaw、Hermes Agent、Claude Code 等的对照和验证方法 |
| [assets/codex-feishu-bridge](assets/codex-feishu-bridge) | Node 写的参考实现，macOS 上以 LaunchAgent 常驻，带 53 项离线测试 |

## 使用

作为 Codex 的 skill 安装。

```sh
git clone https://github.com/wan7up/im-agent-bridge ~/.codex/skills/im-agent-bridge
```

之后对 Codex 说“用 $im-agent-bridge 把我的飞书机器人接到这台电脑上”。其他 agent 可以直接读 `SKILL.md` 和需要的参考资料。

只想部署参考实现时，看 [assets/codex-feishu-bridge/README.md](assets/codex-feishu-bridge/README.md)。

## 实测范围

- 2026 年 12 月在 macOS 上实测，Codex 桌面应用 26.1209.32027，应用自带 CLI 0.177.3。
- 飞书的扫码接入、文字收发和单张图片用真实机器人测过。插话、停止、后台任务、图片和文字合并、文件、合并转发、引用回复只用本机模拟和假接口测过。
- 微信 iLink 只整理了协议，参考实现还没有接入。
- 其他 agent 的对应关系没有实测，文中标了“待验证”。
- 用到的 Codex App Server 方法有一部分是实验接口，升级后可能变化。

## 许可

[MIT](LICENSE)
