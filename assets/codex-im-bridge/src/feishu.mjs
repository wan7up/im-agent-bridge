import fs from 'node:fs';
import path from 'node:path';
import * as Lark from '@larksuiteoapi/node-sdk';
import {
  buildPayload, extensionFor, fileNameFromDisposition, kindName, looksLikeMarkdown, parseContent, safeFileName, splitText, stripMarkdown,
} from './feishu-format.mjs';
import { TIME_ZONE } from './paths.mjs';

export { parseContent, splitText } from './feishu-format.mjs';

const ACCOUNT_HOSTS = { feishu: 'https://accounts.feishu.cn', lark: 'https://accounts.larksuite.com' };
const OPEN_HOSTS = { feishu: 'https://open.feishu.cn', lark: 'https://open.larksuite.com' };

// 原消息已撤回或已删除。OpenClaw 和 Hermes 都按这两个码处理：不再对原消息做任何操作，答复改发到聊天里。
export const MESSAGE_GONE_CODES = new Set([230011, 231003]);
const POST_INVALID = /content format of the post type is incorrect|post.*(invalid|format)/i;
const MEDIA_MAX_BYTES = 30 * 1024 * 1024;
const QUOTE_MAX_CHARS = 2000;
const FORWARD_MAX_ITEMS = 50;
const FORWARD_MAX_CHARS = 6000;

export function feishuErrorCode(error) {
  for (const value of [error?.feishuCode, error?.response?.data?.code, error?.data?.code, error?.code]) {
    const code = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof code === 'number' && Number.isFinite(code)) return code;
  }
  return undefined;
}

function feishuErrorText(error) {
  return `${error?.response?.data?.msg ?? ''} ${error?.message ?? ''}`;
}

// 把飞书事件整理成桥接逻辑用的结构。附件、引用和合并转发记在 meta 里，回调返回后再在后台处理。
export function normalizeEvent(data) {
  const message = data?.message || {};
  const sender = data?.sender || {};
  const parsed = parseContent(message.message_type, message.content, message.mentions);
  const createTime = Number.parseInt(message.create_time, 10);
  return {
    channel: 'feishu',
    appId: data?.app_id ?? null,
    tenantKey: data?.tenant_key ?? sender.tenant_key ?? null,
    messageId: message.message_id,
    chatId: message.chat_id,
    chatType: message.chat_type,
    messageType: message.message_type,
    senderType: sender.sender_type,
    senderId: sender.sender_id?.open_id ?? null,
    createTime: Number.isFinite(createTime) ? createTime : null,
    text: parsed.text,
    meta: {
      type: message.message_type,
      resources: parsed.resources,
      merged: parsed.merged,
      parentId: message.parent_id || null,
    },
  };
}

export class FeishuChannel {
  constructor({ appId, appSecret, domain = 'feishu', log, onMessage, onState, mediaDir }) {
    this.appId = appId;
    this.domain = domain;
    this.log = log;
    this.onMessage = onMessage;
    this.onState = onState || (() => {});
    this.mediaDir = mediaDir;
    this.botOpenId = null;
    this.botName = null;
    this.gone = new Set();
    const sdkDomain = domain === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu;
    this.client = new Lark.Client({ appId, appSecret, domain: sdkDomain, loggerLevel: Lark.LoggerLevel.warn });
    this.ws = new Lark.WSClient({
      appId,
      appSecret,
      domain: sdkDomain,
      loggerLevel: Lark.LoggerLevel.warn,
      autoReconnect: true,
      onReady: () => this.onState('ready'),
      onError: (error) => this.onState('error', error),
      onReconnecting: () => this.onState('reconnecting'),
      onReconnected: () => this.onState('ready'),
    });
  }

  // 启动时读一次机器人自己的身份，用来过滤机器人自己发出的消息，也显示在状态里。
  async probe() {
    try {
      const result = await this.#check(this.client.request({ method: 'GET', url: '/open-apis/bot/v3/info' }));
      this.botOpenId = result?.bot?.open_id ?? null;
      this.botName = result?.bot?.app_name ?? null;
    } catch (error) {
      this.log?.warn('读取机器人信息失败', { error: error.message });
    }
    return { openId: this.botOpenId, name: this.botName };
  }

  // 注册事件处理。单独成方法，便于离线测试每类事件都有人接。
  buildDispatcher() {
    const ignore = async () => {};
    return new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.warn }).register({
      // 飞书要求 3 秒内确认，这里只做同步落库，下载和投递都放到后台。
      'im.message.receive_v1': (data) => {
        try {
          this.onMessage(normalizeEvent(data));
        } catch (error) {
          this.log?.error('处理飞书事件失败', { error: error.message });
        }
      },
      // 下面这些是正常使用时飞书会推送、但桥接程序用不到的事件，和 OpenClaw 一样注册空处理，免得 SDK 刷警告。
      'im.message.message_read_v1': ignore,
      'im.message.reaction.created_v1': ignore,
      'im.message.reaction.deleted_v1': ignore,
      'im.message.recalled_v1': ignore,
      'im.chat.access_event.bot_p2p_chat_entered_v1': ignore,
      'im.chat.member.bot.added_v1': ignore,
      'im.chat.member.bot.deleted_v1': ignore,
    });
  }

  async start() {
    await this.probe();
    await this.ws.start({ eventDispatcher: this.buildDispatcher() });
  }

  // connected、connecting、reconnecting、idle、failed 之一。
  connectionState() {
    try { return this.ws.getConnectionStatus().state; } catch { return 'unknown'; }
  }

  stop() {
    try { this.ws.close({ force: true }); } catch {}
  }

  // 回复到原消息下面。原消息已撤回时改发到聊天里。uuid 让飞书在 1 小时内对同一请求去重。
  async reply(messageId, text, uuid, { chatId } = {}) {
    const body = text || '（空答复）';
    const chunks = splitText(body);
    const preferPost = looksLikeMarkdown(body);
    for (let index = 0; index < chunks.length; index += 1) {
      const key = uuid ? `${uuid}-${index}`.slice(0, 50) : undefined;
      const payload = buildPayload(chunks[index], preferPost);
      try {
        await this.#sendOne(messageId, chatId, payload, key);
      } catch (error) {
        if (payload.msg_type !== 'post' || !POST_INVALID.test(feishuErrorText(error))) throw error;
        this.log?.warn('富文本被飞书拒收，改发纯文本', { code: feishuErrorCode(error) });
        const plain = { msg_type: 'text', content: JSON.stringify({ text: stripMarkdown(chunks[index]) }) };
        await this.#sendOne(messageId, chatId, plain, key ? `${key}t`.slice(0, 50) : undefined);
      }
    }
  }

  async startPreview(messageId, chatId, text, uuid) {
    const result = await this.#sendOne(messageId, chatId, buildPayload(text, false), uuid);
    return result?.data?.message_id ?? result?.message_id;
  }

  async editReply(id, text, final) {
    const update = data => this.#check(this.client.im.message.update({ path: { message_id: id }, data }));
    // 超长正文交还原分片逻辑，避免截断。富文本超限时保留原文。
    if (Buffer.byteLength(JSON.stringify({ text })) > 145000) throw new Error('需要分片');
    if (final && looksLikeMarkdown(text) && text.length <= 4000) {
      try { return await update(buildPayload(text, true)); } catch {}
    }
    return update(buildPayload(text, false));
  }

  // 发一张本机图片，目前只用来发微信登录的二维码。需要 im:resource 权限，上传失败时由调用方改发链接。
  async replyImage(messageId, file, uuid, { chatId } = {}) {
    const upload = await this.#check(this.client.im.image.create({ data: { image_type: 'message', image: fs.createReadStream(file) } }));
    const imageKey = upload?.image_key ?? upload?.data?.image_key;
    if (!imageKey) throw new Error('上传图片没有返回 image_key');
    return this.#sendOne(messageId, chatId, { msg_type: 'image', content: JSON.stringify({ image_key: imageKey }) }, uuid);
  }

  async #sendOne(messageId, chatId, payload, uuid) {
    if (messageId && !this.gone.has(messageId)) {
      try {
        return await this.#check(this.client.im.message.reply({ path: { message_id: messageId }, data: { ...payload, uuid } }));
      } catch (error) {
        if (!MESSAGE_GONE_CODES.has(feishuErrorCode(error)) || !chatId) throw error;
        this.gone.add(messageId);
        this.log?.warn('原消息已撤回或删除，答复改发到聊天里', { code: feishuErrorCode(error) });
      }
    }
    if (!chatId) throw new Error('原消息不可用，也没有聊天 ID');
    return this.#check(this.client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, ...payload, uuid: uuid ? `${uuid}c`.slice(0, 50) : undefined },
    }));
  }

  async addReaction(messageId, emoji) {
    if (this.gone.has(messageId)) return null;
    try {
      const result = await this.#check(this.client.im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emoji } },
      }));
      return result?.data?.reaction_id ?? null;
    } catch (error) {
      if (MESSAGE_GONE_CODES.has(feishuErrorCode(error))) this.gone.add(messageId);
      this.log?.warn('添加表情失败', { emoji, error: error.message });
      return null;
    }
  }

  addTyping(messageId) {
    return this.addReaction(messageId, 'Typing');
  }

  // 和 Hermes 一样，只标“处理中”和“失败”。成功时答复本身就是信号，不再加表情。
  markFailed(messageId) {
    return this.addReaction(messageId, 'CrossMark');
  }

  // 返回 true 表示表情已经不在了（移除成功或原本就没有）。
  async removeReaction(messageId, reactionId) {
    if (!reactionId) return true;
    if (this.gone.has(messageId)) return true;
    try {
      await this.#check(this.client.im.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } }));
      return true;
    } catch (error) {
      if (MESSAGE_GONE_CODES.has(feishuErrorCode(error))) {
        this.gone.add(messageId);
        return true;
      }
      this.log?.warn('移除处理中表情失败', { error: error.message });
      return false;
    }
  }

  // 投递前的准备：展开合并转发，读取引用的消息，下载图片和文件。
  async prepare(row, meta) {
    const result = { text: row.text || '', quote: null, attachments: [] };
    if (meta?.merged) result.text = await this.#expandForward(row.message_id);
    if (meta?.parentId) result.quote = await this.#quoted(meta.parentId);
    const resources = meta?.resources || [];
    for (let index = 0; index < resources.length; index += 1) {
      const resource = resources[index];
      const sameKind = resources.slice(0, index + 1).filter((r) => r.kind === resource.kind).length;
      const label = `${kindName(resource.kind)} ${sameKind}`;
      try {
        const file = await this.download(row.message_id, resource, index);
        result.attachments.push({ ...resource, label, path: file });
      } catch (error) {
        this.log?.warn('下载附件失败', { kind: resource.kind, error: error.message });
        result.attachments.push({ ...resource, label, error: error.message });
      }
    }
    return result;
  }

  async #getMessage(messageId) {
    const result = await this.#check(this.client.im.message.get({ path: { message_id: messageId }, params: { user_id_type: 'open_id' } }));
    return result?.data?.items || [];
  }

  async #quoted(parentId) {
    try {
      const [item] = await this.#getMessage(parentId);
      if (!item) return null;
      const parsed = parseContent(item.msg_type, item.body?.content, item.mentions);
      let text = parsed.text || (parsed.resources.length ? parsed.resources.map((r) => `[${kindName(r.kind)}]`).join(' ') : '');
      if (item.msg_type === 'merge_forward') text = '[合并转发的聊天记录]';
      if (text.length > QUOTE_MAX_CHARS) text = `${text.slice(0, QUOTE_MAX_CHARS)}…（后面省略）`;
      const fromBot = item.sender?.sender_type === 'app' || item.sender?.id === this.appId;
      return { from: fromBot ? 'bot' : 'user', text };
    } catch (error) {
      this.log?.warn('读取引用的消息失败', { error: error.message });
      return { from: 'unknown', text: '（读取引用的消息失败）' };
    }
  }

  async #expandForward(messageId) {
    try {
      // 子消息的 upper_message_id 指向所在的合并转发，没有这个字段的是第一层子消息。同 OpenClaw 的 merge-forward 解析。
      const items = (await this.#getMessage(messageId))
        .filter((item) => item.message_id !== messageId && (item.upper_message_id || messageId) === messageId);
      const lines = [];
      let size = 0;
      for (const item of items.slice(0, FORWARD_MAX_ITEMS)) {
        const parsed = parseContent(item.msg_type, item.body?.content, item.mentions);
        const text = (parsed.text || parsed.resources.map((r) => `[${kindName(r.kind)}，合并转发里的附件无法下载]`).join(' ') || `[${item.msg_type}]`)
          .replace(/\n+/g, ' ');
        const who = item.sender?.sender_type === 'app' ? '机器人' : '用户';
        const time = Number(item.create_time) ? new Date(Number(item.create_time)).toLocaleString('zh-CN', { timeZone: TIME_ZONE, hour12: false }) : '';
        const line = `- ${time} ${who}：${text}`;
        size += line.length;
        if (size > FORWARD_MAX_CHARS) {
          lines.push('- …（后面省略）');
          break;
        }
        lines.push(line);
      }
      if (items.length > FORWARD_MAX_ITEMS) lines.push(`- …（共 ${items.length} 条，只列出前 ${FORWARD_MAX_ITEMS} 条）`);
      return `[合并转发的聊天记录]\n${lines.join('\n') || '（没有读到内容）'}`;
    } catch (error) {
      this.log?.warn('展开合并转发失败', { error: error.message });
      return '[合并转发的聊天记录，读取失败]';
    }
  }

  // 下载消息里的图片或文件，限制 30 MB，存到状态目录的 media 下。
  async download(messageId, resource, index = 0) {
    if (!this.mediaDir) throw new Error('没有配置附件目录');
    const type = resource.kind === 'image' ? 'image' : 'file';
    const response = await this.client.im.messageResource.get({ path: { message_id: messageId, file_key: resource.key }, params: { type } });
    const headers = response.headers || {};
    const length = Number(headers['content-length']);
    if (length > MEDIA_MAX_BYTES) throw new Error(`文件超过 ${MEDIA_MAX_BYTES / 1024 / 1024} MB`);
    const day = new Date().toLocaleDateString('sv-SE', { timeZone: TIME_ZONE });
    const dir = path.join(this.mediaDir, day);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const original = resource.name || fileNameFromDisposition(headers['content-disposition']);
    const ext = original && path.extname(original) ? '' : extensionFor(headers['content-type'], resource.kind);
    const name = `${safeFileName(messageId, 'msg')}-${index + 1}-${safeFileName(original, kindName(resource.kind))}${ext}`;
    const target = path.join(dir, name);
    const temp = `${target}.part`;
    await new Promise((resolve, reject) => {
      const stream = response.getReadableStream();
      const out = fs.createWriteStream(temp, { mode: 0o600 });
      let bytes = 0;
      stream.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > MEDIA_MAX_BYTES) stream.destroy(new Error(`文件超过 ${MEDIA_MAX_BYTES / 1024 / 1024} MB`));
      });
      stream.on('error', (error) => { out.destroy(); reject(error); });
      out.on('error', reject);
      out.on('finish', resolve);
      stream.pipe(out);
    }).catch((error) => {
      fs.rmSync(temp, { force: true });
      throw error;
    });
    fs.renameSync(temp, target);
    return target;
  }

  async #check(promise) {
    const result = await promise;
    if (result && typeof result.code === 'number' && result.code !== 0) {
      const error = new Error(`飞书接口返回 ${result.code}: ${result.msg}`);
      error.feishuCode = result.code;
      throw error;
    }
    return result;
  }
}

// 校验 App ID 和 App Secret 能否换到 tenant_access_token。
export async function validateCredentials(appId, appSecret, domain = 'feishu') {
  const response = await fetch(`${OPEN_HOSTS[domain]}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: AbortSignal.timeout(10000),
  });
  const body = await response.json().catch(() => ({}));
  return body.code === 0 && Boolean(body.tenant_access_token);
}

// 飞书官方扫码建机器人流程（与 @larksuite/openclaw-lark-tools 相同的接口）。
export class FeishuRegistration {
  constructor(domain = 'feishu') {
    this.domain = domain;
  }

  async #post(fields) {
    const response = await fetch(`${ACCOUNT_HOSTS[this.domain]}/oauth/v1/app/registration`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
      signal: AbortSignal.timeout(15000),
    });
    return response.json().catch(() => ({ error: `http_${response.status}` }));
  }

  init() {
    return this.#post({ action: 'init' });
  }

  async begin() {
    const result = await this.#post({
      action: 'begin',
      archetype: 'PersonalAgent',
      auth_method: 'client_secret',
      request_user_info: 'open_id',
    });
    if (!result.device_code || !result.verification_uri_complete) {
      throw new Error(`飞书未返回扫码地址：${result.error || JSON.stringify(result).slice(0, 200)}`);
    }
    const url = new URL(result.verification_uri_complete);
    url.searchParams.set('from', 'onboard');
    return { ...result, qrUrl: url.toString() };
  }

  poll(deviceCode) {
    return this.#post({ action: 'poll', device_code: deviceCode });
  }
}
