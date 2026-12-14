import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export const BRIDGE_DIR = path.resolve(here, '..');
// 桥接程序所在的 Codex 项目根目录。新建的会话都以它为工作目录，桌面端据此归入本项目。
export const PROJECT_DIR = process.env.CODEX_IM_PROJECT_DIR || path.resolve(BRIDGE_DIR, '..');
export const STATE_DIR = process.env.CODEX_IM_STATE_DIR
  || path.join(os.homedir(), 'Library', 'Application Support', 'codex-im-bridge');
export const LOG_DIR = process.env.CODEX_IM_LOG_DIR || path.join(os.homedir(), 'Library', 'Logs', 'codex-im-bridge');
export const CONFIG_PATH = path.join(STATE_DIR, 'config.json');
export const DB_PATH = path.join(STATE_DIR, 'bridge.sqlite');
// 从手机收到的图片和文件存在这里，Codex 按路径读取。
export const MEDIA_DIR = path.join(STATE_DIR, 'media');
export const LOCK_DIR = path.join(STATE_DIR, 'locks');
// 有消息等着插进正在运行的一轮的会话，在这里放一个以会话 ID 命名的标记文件。
export const STEER_DIR = path.join(STATE_DIR, 'steer');
export const HOOK_SCRIPT = path.join(BRIDGE_DIR, 'bin', 'codex-im-hook.mjs');
export const HOOKS_FILE = path.join(PROJECT_DIR, '.codex', 'hooks.json');
// 不属于已有项目的后台任务，在这里按日期建工作目录，和桌面端不归属项目的会话放在一起。
export const TASK_ROOT = process.env.CODEX_IM_TASK_ROOT || path.join(os.homedir(), 'Documents', 'Codex');

// 优先用桌面应用自带的 CLI，它和桌面端是同一个版本，App Server 的接口一致。
// 下面是实测过的安装位置。其他发行方式请用 CODEX_IM_CLI 指定，都找不到时用 PATH 里的 codex。
const CLI_CANDIDATES = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
];
export const CODEX_CLI = process.env.CODEX_IM_CLI || CLI_CANDIDATES.find((file) => fs.existsSync(file)) || 'codex';

// 显示时间、按日期建目录用的时区。默认跟随系统。
export const TIME_ZONE = process.env.CODEX_IM_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
export const LAUNCH_LABEL = 'com.codex.im-bridge';
export const KEYCHAIN_SERVICE = 'codex-im-bridge.feishu';
export const WEIXIN_KEYCHAIN_SERVICE = 'codex-im-bridge.weixin';
