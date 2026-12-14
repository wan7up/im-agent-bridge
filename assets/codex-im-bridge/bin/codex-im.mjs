#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import QRCode from 'qrcode';
import { Bridge } from '../src/bridge.mjs';
import { CodexGateway } from '../src/codex.mjs';
import { loadConfig, saveConfig } from '../src/config.mjs';
import { FeishuRegistration, validateCredentials } from '../src/feishu.mjs';
import { getSecret, setSecret } from '../src/keychain.mjs';
import { createLogger, silentLogger } from '../src/log.mjs';
import { BRIDGE_DIR, DB_PATH, HOOK_SCRIPT, HOOKS_FILE, LAUNCH_LABEL, LOG_DIR, PROJECT_DIR, STATE_DIR, STEER_DIR, TASK_ROOT, TIME_ZONE, WEIXIN_KEYCHAIN_SERVICE } from '../src/paths.mjs';
import { hooksConfig } from '../src/steer.mjs';
import { runDaemon, saveWeixinAccount } from '../src/service.mjs';
import { WeixinLogin } from '../src/weixin.mjs';
import { Store } from '../src/store.mjs';

const run = promisify(execFile);
const [, , command, ...rest] = process.argv;

function option(name, fallback = null) {
  const index = rest.indexOf(`--${name}`);
  return index >= 0 && rest[index + 1] && !rest[index + 1].startsWith('--') ? rest[index + 1] : fallback;
}

function positional() {
  const out = [];
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i].startsWith('--')) { i += 1; continue; }
    out.push(rest[i]);
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function newPairing(store, channel = 'feishu') {
  const code = String(randomInt(100000, 1000000));
  store.setKv(`pairing:${channel}`, JSON.stringify({ code, expiresAt: Date.now() + 30 * 60 * 1000 }));
  return code;
}

async function saveFeishuApp({ appId, appSecret, domain, owner }) {
  if (!/^cli_[0-9a-zA-Z]+$/.test(appId)) throw new Error('App ID 应以 cli_ 开头');
  if (!await validateCredentials(appId, appSecret, domain)) throw new Error('App ID 或 App Secret 校验失败');
  await setSecret(appId, appSecret);
  const config = loadConfig();
  const previous = config.feishu?.appId === appId ? config.feishu.owners || [] : [];
  config.projectDir = config.projectDir || PROJECT_DIR;
  config.feishu = { appId, domain, owners: [...new Set([...previous, ...(owner ? [owner] : [])])] };
  saveConfig(config);
  return config;
}

async function feishuLogin() {
  const qrFile = option('qr', path.join(STATE_DIR, 'feishu-login-qr.png'));
  // 二维码扫了就能拿到这个应用的密钥，用完或失败都删掉，存放期间只有本人可读。
  try {
    return await feishuLoginRounds(qrFile);
  } finally {
    fs.rmSync(qrFile, { force: true });
  }
}

async function feishuLoginRounds(qrFile) {
  const rounds = Number(option('rounds', '3'));
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  let domain = 'feishu';
  for (let round = 1; round <= rounds; round += 1) {
    const registration = new FeishuRegistration(domain);
    const init = await registration.init();
    if (!init.supported_auth_methods?.includes('client_secret')) throw new Error('飞书当前不支持 client_secret 方式的扫码建应用');
    const begin = await registration.begin();
    await QRCode.toFile(qrFile, begin.qrUrl, { width: 480, margin: 2 });
    fs.chmodSync(qrFile, 0o600);
    const expireIn = begin.expire_in || 600;
    console.log(`QR ${qrFile}`);
    console.log(`URL ${begin.qrUrl}`);
    console.log(`有效期约 ${Math.round(expireIn / 60)} 分钟（第 ${round}/${rounds} 个码）。请用飞书扫码。`);
    let interval = begin.interval || 5;
    const deadline = Date.now() + expireIn * 1000;
    while (Date.now() < deadline) {
      await sleep(interval * 1000);
      const result = await registration.poll(begin.device_code).catch((error) => ({ error: error.message }));
      if (result.user_info?.tenant_brand === 'lark' && domain !== 'lark') {
        domain = 'lark';
        registration.domain = 'lark';
        continue;
      }
      if (result.client_id && result.client_secret) {
        const owner = result.user_info?.open_id ?? null;
        await saveFeishuApp({ appId: result.client_id, appSecret: result.client_secret, domain, owner });
        let note = '';
        if (!owner) {
          const store = new Store(DB_PATH);
          note = `\n没有拿到扫码人的 open_id。请在飞书里给机器人发配对码 ${newPairing(store)} 完成绑定（30 分钟内有效）。`;
          store.close();
        }
        console.log(`OK 飞书机器人已接入，App ID ${result.client_id}。密钥已存入钥匙串。${note}`);
        return;
      }
      if (result.error === 'slow_down') interval += 5;
      else if (result.error === 'access_denied') throw new Error('扫码后拒绝了授权');
      else if (result.error === 'expired_token') break;
      else if (result.error && result.error !== 'authorization_pending') console.log(`轮询返回 ${result.error}`);
    }
    console.log('这个二维码已过期。');
  }
  throw new Error('扫码超时。可以重新运行 feishu login，或用 feishu setup 手动填写 App ID。');
}

async function readLine(prompt) {
  process.stdout.write(prompt);
  return new Promise((resolve) => {
    let input = '';
    const onData = (chunk) => {
      input += chunk.toString();
      if (!input.includes('\n')) return;
      process.stdin.off('data', onData);
      process.stdin.pause();
      resolve(input.trim());
    };
    process.stdin.resume();
    process.stdin.on('data', onData);
  });
}

// 微信扫码绑定机器人。扫码的人成为主人，凭据存进钥匙串。后台服务发现配置变了会自动开始收微信消息。
async function weixinLogin() {
  const qrFile = option('qr', path.join(STATE_DIR, 'weixin-login-qr.png'));
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const config = loadConfig();
  const existing = config.weixin?.accountId ? await getSecret(config.weixin.accountId, WEIXIN_KEYCHAIN_SERVICE) : null;
  try {
    const result = await new WeixinLogin({ localTokens: existing ? [existing] : [] }).run({
      onQr: async (qr, count) => {
        await QRCode.toFile(qrFile, qr.url, { width: 480, margin: 2 });
        fs.chmodSync(qrFile, 0o600);
        console.log(`QR ${qrFile}`);
        console.log(`URL ${qr.url}`);
        console.log(`请用微信扫码（第 ${count}/3 个码）。`);
      },
      onScanned: () => console.log('已扫码，请在微信里确认。'),
      readPin: (retry) => readLine(retry ? '数字不对，请重新输入手机微信上显示的数字：' : '请输入手机微信上显示的数字：'),
    });
    if (result.alreadyBound) {
      console.log('OK 这个微信已经接入过，不用重复绑定。');
      return;
    }
    await saveWeixinAccount(result);
    console.log(`OK 微信机器人已接入，账号 ${result.accountId}，凭据已存入钥匙串。${result.userId ? '扫码的微信已设为主人。' : ''}`);
    if (!result.userId) {
      const store = new Store(DB_PATH);
      console.log(`没有拿到扫码人的 ID。请在微信里给机器人发配对码 ${newPairing(store, 'weixin')} 完成绑定（30 分钟内有效）。`);
      store.close();
    }
  } finally {
    fs.rmSync(qrFile, { force: true });
  }
}

async function readSecretFromInput(prompt) {
  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let value = '';
  return new Promise((resolve, reject) => {
    process.stdin.on('data', function onData(buffer) {
      for (const char of buffer.toString('utf8')) {
        if (char === '\r' || char === '\n') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(value.trim());
          return;
        }
        if (char === '\u0003') { process.stdin.setRawMode(false); reject(new Error('已取消')); return; }
        if (char === '\u007f') value = value.slice(0, -1);
        else value += char;
      }
    });
  });
}

async function feishuSetup() {
  const appId = option('app-id');
  if (!appId) throw new Error('用法：codex-im feishu setup --app-id cli_xxx [--domain feishu|lark]');
  const domain = option('domain', 'feishu');
  const secret = await readSecretFromInput('App Secret（输入时不显示）：');
  if (!secret) throw new Error('没有输入 App Secret');
  await saveFeishuApp({ appId, appSecret: secret, domain, owner: option('owner') });
  const store = new Store(DB_PATH);
  const code = newPairing(store);
  store.close();
  console.log(`OK 已保存 App ID ${appId}，密钥在钥匙串里。`);
  console.log(`请在飞书里打开这个机器人，发送配对码 ${code} 绑定你的账号（30 分钟内有效）。`);
}

function plistXml(nodePath) {
  const esc = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // 安装时设置的 CODEX_IM_* 变量（例如 CODEX_IM_CLI）一并写进服务，后台进程和命令行用同一套设置。
  const extra = Object.entries(process.env)
    .filter(([key]) => key.startsWith('CODEX_IM_'))
    .map(([key, value]) => `\n    <key>${esc(key)}</key><string>${esc(value)}</string>`)
    .join('');
  const logFile = path.join(LOG_DIR, 'daemon.log');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCH_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(nodePath)}</string>
    <string>${esc(path.join(BRIDGE_DIR, 'bin', 'codex-im.mjs'))}</string>
    <string>daemon</string>
  </array>
  <key>WorkingDirectory</key><string>${esc(BRIDGE_DIR)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${esc(os.homedir())}</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>LANG</key><string>zh_CN.UTF-8</string>${extra}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${esc(logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(logFile)}</string>
</dict>
</plist>
`;
}

const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCH_LABEL}.plist`);
const domainTarget = `gui/${process.getuid()}`;
const nodeBinary = () => (fs.existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath);

// 只接管自己生成的 hooks.json，别人写的不覆盖。
function writeHooksFile() {
  const text = `${JSON.stringify(hooksConfig({ nodePath: nodeBinary(), hookScript: HOOK_SCRIPT }), null, 2)}\n`;
  if (fs.existsSync(HOOKS_FILE)) {
    const current = fs.readFileSync(HOOKS_FILE, 'utf8');
    if (current === text) return false;
    if (!current.includes('codex-im')) {
      throw new Error(`${HOOKS_FILE} 里已有别的钩子，没有覆盖。请把下面的内容合并进去后再运行 hooks install：\n${text}`);
    }
  }
  fs.mkdirSync(path.dirname(HOOKS_FILE), { recursive: true });
  fs.writeFileSync(HOOKS_FILE, text);
  return true;
}

function ourHooks(entry) {
  return entry.hooks.filter((hook) => hook.sourcePath === HOOKS_FILE && hook.handlerType === 'command' && hook.command?.includes(HOOK_SCRIPT));
}

async function hooksInstall() {
  const changed = writeHooksFile();
  const codex = new CodexGateway({ log: silentLogger });
  try {
    let hooks = ourHooks(await codex.projectHooks(PROJECT_DIR));
    if (hooks.length < 2) throw new Error('Codex 没有读到插话钩子。请确认本项目在 Codex 里是受信任的项目。');
    await codex.trustHooks(hooks.filter((hook) => hook.trustStatus !== 'trusted' && hook.trustStatus !== 'managed'));
    hooks = ourHooks(await codex.projectHooks(PROJECT_DIR));
    const ok = hooks.every((hook) => hook.trustStatus === 'trusted' || hook.trustStatus === 'managed');
    console.log(`${ok ? 'OK' : '注意'} 插话钩子${changed ? '已写入' : '没有变化'}，${hooks.map((hook) => `${hook.eventName} ${hook.trustStatus}`).join('，')}`);
    console.log('已经打开的会话沿用打开时的钩子，新开或重新加载的会话才生效。');
  } finally {
    codex.close();
  }
}

async function hooksStatus() {
  const codex = new CodexGateway({ log: silentLogger });
  try {
    const hooks = ourHooks(await codex.projectHooks(PROJECT_DIR));
    const names = { trusted: '已信任', managed: '已信任', untrusted: '未信任', modified: '改过、需重新信任' };
    console.log(`插话钩子 ${hooks.length ? hooks.map((hook) => `${hook.eventName} ${names[hook.trustStatus] ?? hook.trustStatus}`).join('，') : '未安装'}`);
  } catch (error) {
    console.log(`插话钩子 查询失败（${error.message}）`);
  } finally {
    codex.close();
  }
}

async function install() {
  const nodePath = nodeBinary();
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  await run('/bin/launchctl', ['bootout', `${domainTarget}/${LAUNCH_LABEL}`]).catch(() => {});
  fs.writeFileSync(plistPath, plistXml(nodePath));
  await run('/bin/launchctl', ['bootstrap', domainTarget, plistPath]);
  console.log(`OK 已安装并启动 ${LAUNCH_LABEL}`);
  console.log(`日志 ${path.join(LOG_DIR, 'daemon.log')}`);
  await hooksInstall();
}

async function uninstall() {
  await run('/bin/launchctl', ['bootout', `${domainTarget}/${LAUNCH_LABEL}`]).catch(() => {});
  fs.rmSync(plistPath, { force: true });
  console.log('OK 已停止并移除后台服务。配置、钥匙串密钥和消息记录保留不动。');
}

async function status() {
  const config = loadConfig();
  const appId = config.feishu?.appId;
  console.log(`项目目录 ${config.projectDir || PROJECT_DIR}`);
  console.log(`飞书应用 ${appId || '未配置'}${appId ? `（密钥${await getSecret(appId) ? '已在' : '不在'}钥匙串）` : ''}`);
  console.log(`已绑定的飞书用户 ${(config.feishu?.owners || []).length} 个`);
  const wxId = config.weixin?.accountId;
  console.log(`微信机器人 ${wxId || '未接入'}${wxId ? `（凭据${await getSecret(wxId, WEIXIN_KEYCHAIN_SERVICE) ? '已在' : '不在'}钥匙串，主人 ${(config.weixin.owners || []).length} 个）` : ''}`);
  const agent = await run('/bin/launchctl', ['print', `${domainTarget}/${LAUNCH_LABEL}`]).then((r) => r.stdout).catch(() => null);
  console.log(`后台服务 ${agent ? (/state = running/.test(agent) ? '运行中' : '已加载但未运行') : '未安装'}`);
  if (fs.existsSync(DB_PATH)) {
    const store = new Store(DB_PATH);
    const names = {
      ready: '已连接', connected: '已连接', connecting: '连接中', reconnecting: '重连中', error: '出错',
      locked: '被另一个进程占用', stopped: '已停止', failed: '已退出', expired: '登录已失效，需要重新扫码',
    };
    const when = (at) => new Date(at).toLocaleString('zh-CN', { timeZone: TIME_ZONE, hour12: false });
    const link = JSON.parse(store.getKv('feishu:status') || 'null');
    if (link) {
      console.log(`飞书长连接 ${names[link.state] ?? link.state}（${when(link.at)} 更新）${link.bot ? `，机器人「${link.bot}」` : ''}`);
    }
    const wx = JSON.parse(store.getKv('weixin:status') || 'null');
    if (wx && config.weixin?.accountId) console.log(`微信长轮询 ${names[wx.state] ?? wx.state}（${when(wx.at)} 更新）`);
    const counts = store.db.prepare('SELECT status, COUNT(*) AS n FROM inbox GROUP BY status').all();
    console.log(`消息 ${counts.map((c) => `${c.status} ${c.n}`).join('，') || '无'}`);
    for (const s of store.db.prepare('SELECT * FROM sessions ORDER BY id').all()) {
      console.log(`会话 ${s.title} ${s.thread_id}`);
    }
    store.close();
  }
  await hooksStatus();
}

function chatKeyFromThread(store) {
  const explicit = option('chat');
  if (explicit) return explicit;
  const threadId = option('thread', process.env.CODEX_THREAD_ID);
  const session = threadId ? store.sessionByThread(threadId) : null;
  if (!session) throw new Error('当前会话不是由飞书或微信入口创建的，无法确定要切换哪个聊天。');
  return session.chat_key;
}

// 给 IM 会话里的 Codex 用：按用户的自然语言要求新开或切换会话。
async function session() {
  const [action, ...words] = positional();
  const store = new Store(DB_PATH);
  const codex = new CodexGateway({ log: silentLogger });
  const config = loadConfig();
  const bridge = new Bridge({ store, codex, channels: {}, getConfig: () => config, addOwner: async () => {}, projectDir: config.projectDir || PROJECT_DIR, log: silentLogger });
  try {
    const chatKey = chatKeyFromThread(store);
    if (action === 'new') {
      const created = await bridge.createSession(chatKey, words.join(' ').slice(0, 40) || '新会话');
      console.log(`OK 已新建「${created.title}」(${created.threadId})，这个聊天之后的消息会发到新会话。`);
    } else if (action === 'use') {
      const target = bridge.switchTo(chatKey, Number.parseInt(words[0], 10));
      console.log(target ? `OK 已切换到「${target.title}」` : `没有这个序号\n${bridge.listText(chatKey)}`);
    } else {
      console.log(bridge.listText(chatKey));
    }
  } finally {
    codex.close();
    store.close();
  }
}

async function readStdinText() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// 新任务的工作目录。给了 --cwd 就用它（必须已存在），否则在 TASK_ROOT/日期/ 下按 --dir 建一个，重名时加序号。
function taskDir() {
  const explicit = option('cwd');
  if (explicit) {
    const dir = path.resolve(explicit);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`目录不存在：${dir}`);
    return dir;
  }
  const name = option('dir', 'task');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(name)) throw new Error('--dir 只能用英文字母、数字、点、下划线和横线');
  const base = path.join(TASK_ROOT, today());
  let dir = path.join(base, name);
  for (let n = 2; fs.existsSync(dir); n += 1) dir = path.join(base, `${name}-${n}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// 微信的消息不能挂在某条消息下面，结果直接发到聊天里。
function resultNote(origin) {
  if (origin.channel === 'weixin') return '做完后结果会自动发到用户的微信聊天里。';
  return '做完后结果会自动发到手机上，回在用户这条消息下面。';
}

const TASK_STATUS = { queued: '排队中', running: '进行中', replying: '已完成', done: '已完成', failed: '失败', cancelled: '已取消' };

// 给手机入口会话里的 Codex 用：把复杂的工作交给另一个会话，做完后结果自动发回手机。
async function task() {
  const [action, ...words] = positional();
  const store = new Store(DB_PATH);
  const codex = new CodexGateway({ log: silentLogger });
  const config = loadConfig();
  const bridge = new Bridge({ store, codex, channels: {}, getConfig: () => config, addOwner: async () => {}, projectDir: config.projectDir || PROJECT_DIR, log: silentLogger });
  try {
    const threadId = option('origin', process.env.CODEX_THREAD_ID);
    const session = threadId ? store.sessionByThread(threadId) : null;
    if (!session) throw new Error('只能在飞书或微信入口会话里运行。');
    if (action === 'list') {
      const rows = store.tasks(session.chat_key);
      if (!rows.length) { console.log('还没有后台任务。'); return; }
      for (const row of rows) {
        const cwd = JSON.parse(row.meta || '{}').cwd;
        const age = Math.max(0, Math.round((Date.now() - row.created_at) / 60000));
        console.log(`「${row.task_title}」${TASK_STATUS[row.status] ?? row.status}，${age} 分钟前派出，会话 ${row.thread_id}${cwd ? `，目录 ${cwd}` : ''}`);
      }
      return;
    }
    if (action !== 'new' && action !== 'send') throw new Error('用法：codex-im task new --title 标题 [--cwd 目录 | --dir 英文短名] | task send --thread 会话ID | task list，任务说明放在参数里或从标准输入读入');
    const origin = bridge.originOf(threadId);
    if (!origin) throw new Error('没找到这一轮对应的手机消息，结果没法发回手机。');
    const text = words.join(' ').trim() || (await readStdinText()).trim();
    if (!text) throw new Error('没有任务说明');
    if (action === 'new') {
      const title = option('title');
      if (!title) throw new Error('新开会话要用 --title 给个标题');
      const cwd = taskDir();
      const result = await bridge.startTask({ origin, text, title: title.slice(0, 40), cwd });
      console.log(`OK 已新开会话「${result.title}」(${result.threadId})，工作目录 ${cwd}。${resultNote(origin)}`);
    } else {
      const target = option('thread');
      if (!target) throw new Error('用 --thread 指定会话 ID');
      const result = await bridge.startTask({ origin, text, threadId: target, title: option('title') });
      console.log(`OK 已交给会话「${result.title}」(${result.threadId})。${resultNote(origin)}`);
    }
  } finally {
    codex.close();
    store.close();
  }
}

// 本机模拟入站消息，经过真实的 Codex 桌面会话，打印回到“手机”的答复。
// --then 文字 --after 秒：第一条发出后隔几秒再发一条，用来检查 Codex 正在处理时插话。
async function simulate() {
  const text = positional().join(' ');
  if (!text) throw new Error('用法：codex-im simulate "消息内容" [--image 图片路径] [--then "第二条" --after 秒] [--timeout 秒]');
  const timeout = Number(option('timeout', '300')) * 1000;
  const image = option('image');
  const then = option('then');
  const after = Number(option('after', '15')) * 1000;
  if (image && !fs.existsSync(image)) throw new Error(`找不到图片 ${image}`);
  const store = new Store(DB_PATH);
  const log = createLogger('simulate', process.stderr);
  const codex = new CodexGateway({ log });
  const config = { sim: { appId: 'local', owners: ['me'] } };
  const channel = {
    reply: async (messageId, body) => { console.log(`\n--- 回到手机的消息（回复 ${messageId.slice(-6)}）---\n${body}\n`); },
    addTyping: async () => 'typing',
    removeReaction: async (messageId) => { console.log(`（${messageId.slice(-6)} 的处理中表情已去掉）`); return true; },
    markFailed: async () => { console.log('（手机上会给原消息加一个失败表情）'); },
    prepare: async (row) => ({
      text: row.text,
      quote: null,
      attachments: image && row.text === text ? [{ kind: 'image', key: 'sim', name: path.basename(image), label: '图片 1', path: path.resolve(image) }] : [],
    }),
  };
  const bridge = new Bridge({ store, codex, channels: { sim: channel }, getConfig: () => config, addOwner: async () => {}, projectDir: PROJECT_DIR, log, steerDir: STEER_DIR });
  const ids = [];
  const sendSim = async (body, withImage) => {
    const meta = withImage ? { type: 'post', resources: [{ kind: 'image', key: 'sim' }] } : { type: 'text' };
    const messageId = `sim-${randomUUID()}`;
    console.log(`（发出 ${messageId.slice(-6)}：${body}）`);
    await bridge.handleInbound({ channel: 'sim', appId: 'local', messageId, chatType: 'p2p', senderType: 'user', senderId: 'me', text: body, createTime: Date.now(), meta });
    const row = store.db.prepare(`SELECT * FROM inbox WHERE channel = 'sim' AND message_id = ?`).get(messageId);
    if (row) ids.push(row.id);
  };
  // 这次模拟里派出的后台任务也要等它做完，结果会发回模拟的“手机”。
  const pendingTasks = () => store.db.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE channel = 'sim' AND task_title IS NOT NULL
    AND created_at >= ? AND status IN ('queued', 'running', 'replying')`).get(simStarted).n;
  const simStarted = Date.now();
  const finished = (id) => ['done', 'failed', 'command', 'ignored', 'expired', 'merged', 'cancelled'].includes(store.getInbox(id)?.status);
  try {
    const started = Date.now();
    await sendSim(text, Boolean(image));
    let sentThen = !then;
    while (Date.now() - started < timeout) {
      if (!sentThen && Date.now() - started >= after) {
        sentThen = true;
        await sendSim(then, false);
      }
      if (sentThen && ids.every(finished) && !pendingTasks()) break;
      await bridge.tick();
      await sleep(2000);
    }
    for (const id of ids) {
      const row = store.getInbox(id);
      console.log(`状态 ${row.status}${row.steer_via ? `，插进了正在运行的一轮（${row.steer_via}）` : ''}，编号 ${row.label ?? '-'}，会话 ${row.thread_id ?? '-'}`);
    }
    for (const row of store.db.prepare(`SELECT * FROM inbox WHERE channel = 'sim' AND task_title IS NOT NULL AND created_at >= ? ORDER BY id`).all(simStarted)) {
      console.log(`后台任务「${row.task_title}」状态 ${row.status}，会话 ${row.thread_id}`);
    }
    console.log(`用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
  } finally {
    codex.close();
    store.close();
  }
}

const usage = `用法：codex-im <命令>
  daemon                      前台运行桥接服务（LaunchAgent 用）
  install | uninstall         安装或移除后台服务
  status                      查看配置和运行状态
  feishu login                飞书扫码，自动创建机器人并保存凭据
  feishu setup --app-id ID    手动填写 App ID，App Secret 从输入读取
  weixin login                微信扫码绑定 ClawBot 机器人，扫码的人成为主人
  pair [--channel weixin]     生成新的配对码
  session list|new 标题|use 序号   在 IM 会话里管理当前聊天的会话
  task new --title 标题 [--cwd 目录 | --dir 英文短名] "说明"   新开会话做一件事，做完把结果发回手机
  task send --thread 会话ID "说明" | task list                交给已有会话做，或查看后台任务
  hooks install | status      安装或查看插话钩子（Codex 正在处理时把新消息插进当前这一轮）
  simulate "文字" [--image 图片] [--then "第二条" --after 秒]   本机模拟消息，走真实的 Codex 会话`;

async function main() {
  switch (command) {
    case 'daemon': return runDaemon();
    case 'install': return install();
    case 'uninstall': return uninstall();
    case 'status': return status();
    case 'feishu': {
      const sub = rest.shift();
      if (sub === 'login') return feishuLogin();
      if (sub === 'setup') return feishuSetup();
      break;
    }
    case 'weixin': {
      const sub = rest.shift();
      if (sub === 'login') return weixinLogin();
      break;
    }
    case 'pair': {
      const channel = option('channel', 'feishu');
      if (!['feishu', 'weixin'].includes(channel)) throw new Error('--channel 只能是 feishu 或 weixin');
      const store = new Store(DB_PATH);
      console.log(`配对码 ${newPairing(store, channel)}，30 分钟内在${channel === 'weixin' ? '微信' : '飞书'}里发给机器人即可绑定。`);
      store.close();
      return;
    }
    case 'session': return session();
    case 'task': return task();
    case 'hooks': {
      const sub = rest.shift();
      if (sub === 'install') return hooksInstall();
      if (sub === 'status') return hooksStatus();
      break;
    }
    case 'simulate': return simulate();
    default: break;
  }
  console.log(usage);
  process.exitCode = command ? 1 : 0;
}

main().catch((error) => {
  console.error(`错误：${error.message}`);
  process.exit(1);
});
