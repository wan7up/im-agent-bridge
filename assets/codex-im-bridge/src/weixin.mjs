// 微信 iLink 机器人接口（腾讯给 OpenClaw 用的微信 ClawBot 通道）。
// 协议细节对照腾讯官方插件 @tencent-weixin/openclaw-weixin（2.4.10 和 3.0.0-beta-1 源码）和 Hermes 的 gateway/platforms/weixin.py。
import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { kindName, safeFileName, splitText } from './feishu-format.mjs';
import { TIME_ZONE } from './paths.mjs';

export const ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
// 按官方插件当前稳定版 2.4.10 填写。iLink-App-ClientVersion 是 主<<16 | 次<<8 | 修订。
const CHANNEL_VERSION = '2.4.10';
const CLIENT_VERSION = (2 << 16) | (4 << 8) | 10;
const BOT_AGENT = 'CodexIM/0.1.0';
const LONG_POLL_MS = 35_000;
const API_MS = 15_000;
const CONFIG_MS = 10_000;

// getupdates 或 sendmessage 返回 -14 表示机器人登录已失效，官方插件暂停这个账号的所有请求 1 小时。
export const SESSION_EXPIRED = -14;
const PAUSE_ON_EXPIRED = 60 * 60 * 1000;
// -2 加上这两种 errmsg 表示这个用户的回复令牌不能用了，其余 -2 是限流。同 Hermes 的 _is_stale_session_ret。
const STALE_MESSAGES = new Set(['prepare failed', 'unknown error']);

// Hermes 每条最多 2000 字。
export const MAX_CHUNK = 2000;
const CHUNK_GAP_MS = 1000;
const MEDIA_MAX_BYTES = 30 * 1024 * 1024;
const TYPING_EVERY = 5_000;
// 正在输入一直续到这一轮结束，同 Hermes。这个上限只防止状态没清掉时一直续下去，和桥接程序放弃等待的 6 小时相同。
const TYPING_MAX = 6 * 60 * 60 * 1000;
// 和 Hermes 一样，答复还没好时每 3 分钟说一句还在处理。
const PROGRESS_EVERY = 3 * 60 * 1000;
const TICKET_TTL = 10 * 60 * 1000;
const CONTENT_DEDUP_MS = 10 * 60 * 1000;
// 和 Hermes 相同的下载白名单，防止消息里的 full_url 指向别处。
const CDN_HOSTS = new Set([
  'novac2c.cdn.weixin.qq.com', 'ilinkai.weixin.qq.com', 'wx.qlogo.cn', 'thirdwx.qlogo.cn', 'res.wx.qq.com', 'mmbiz.qpic.cn', 'mmbiz.qlogo.cn',
]);

export const ITEM = { TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 };
const ITEM_KINDS = { 2: 'image', 3: 'audio', 4: 'file', 5: 'video' };

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id']);

// message_id 等字段是 uint64，超出 JS 安全整数。解析前先给这几个字段的数字加上引号，做法同官方的 parseWeixinApiJson。
export function parseIlinkJson(raw) {
  const text = String(raw ?? '');
  if (!text.trim()) throw new Error('iLink 返回了空内容');
  let out = '';
  let index = 0;
  while (index < text.length) {
    if (text[index] !== '"') {
      out += text[index++];
      continue;
    }
    const start = index;
    index += 1;
    let escaped = false;
    while (index < text.length) {
      const char = text[index++];
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') break;
    }
    const token = text.slice(start, index);
    out += token;
    let cursor = index;
    while (/\s/.test(text[cursor] ?? '')) cursor += 1;
    if (text[cursor] !== ':') continue;
    let key;
    try { key = JSON.parse(token); } catch { continue; }
    if (!LOSSLESS_ID_FIELDS.has(key)) continue;
    out += text.slice(index, cursor + 1);
    cursor += 1;
    while (/\s/.test(text[cursor] ?? '')) out += text[cursor++];
    const numberStart = cursor;
    if (text[cursor] === '-') cursor += 1;
    while (/\d/.test(text[cursor] ?? '')) cursor += 1;
    if (cursor > numberStart && !(cursor === numberStart + 1 && text[numberStart] === '-')) {
      out += `"${text.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(out);
}

// X-WECHAT-UIN 是随机 uint32 的十进制字符串再做 base64。
function randomUin() {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');
}

function commonHeaders() {
  return { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(CLIENT_VERSION) };
}

function isTimeout(error) {
  return error?.name === 'TimeoutError' || error?.name === 'AbortError';
}

export function isStaleReply(resp) {
  const code = [resp?.ret, resp?.errcode];
  if (code.includes(SESSION_EXPIRED)) return true;
  const message = String(resp?.errmsg ?? resp?.msg ?? '').toLowerCase();
  return code.includes(-2) && STALE_MESSAGES.has(message);
}

export class IlinkApi {
  constructor({ baseUrl = ILINK_BASE_URL, token = null, fetchImpl = fetch } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.fetch = fetchImpl;
  }

  async post(endpoint, payload, { timeout = API_MS, signal, baseInfo = true } = {}) {
    const body = JSON.stringify(baseInfo ? { ...payload, base_info: { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT } } : payload);
    const headers = {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': randomUin(),
      ...commonHeaders(),
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
    };
    const signals = [AbortSignal.timeout(timeout), signal].filter(Boolean);
    const response = await this.fetch(`${this.baseUrl}/${endpoint}`, { method: 'POST', headers, body, signal: AbortSignal.any(signals) });
    const text = await response.text();
    if (!response.ok) throw new Error(`iLink ${endpoint.split('?')[0]} HTTP ${response.status}: ${text.slice(0, 200)}`);
    return parseIlinkJson(text);
  }

  async get(endpoint, { timeout = API_MS, baseUrl = this.baseUrl } = {}) {
    const response = await this.fetch(`${baseUrl.replace(/\/+$/, '')}/${endpoint}`, {
      method: 'GET', headers: commonHeaders(), signal: AbortSignal.timeout(timeout),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`iLink ${endpoint.split('?')[0]} HTTP ${response.status}: ${text.slice(0, 200)}`);
    return parseIlinkJson(text);
  }

  // 长轮询。客户端超时是正常情况，当成没有新消息。
  async getUpdates(cursor, { timeout = LONG_POLL_MS, signal } = {}) {
    try {
      return await this.post('ilink/bot/getupdates', { get_updates_buf: cursor || '' }, { timeout, signal });
    } catch (error) {
      if (isTimeout(error)) return { ret: 0, msgs: [], get_updates_buf: cursor };
      throw error;
    }
  }

  sendText({ to, text, contextToken, clientId }) {
    const msg = {
      from_user_id: '',
      to_user_id: to,
      client_id: clientId,
      message_type: 2,
      message_state: 2,
      item_list: [{ type: ITEM.TEXT, text_item: { text } }],
      ...(contextToken ? { context_token: contextToken } : {}),
    };
    return this.post('ilink/bot/sendmessage', { msg });
  }

  getConfig(userId, contextToken) {
    return this.post('ilink/bot/getconfig', { ilink_user_id: userId, ...(contextToken ? { context_token: contextToken } : {}) }, { timeout: CONFIG_MS });
  }

  sendTyping(userId, ticket, status) {
    return this.post('ilink/bot/sendtyping', { ilink_user_id: userId, typing_ticket: ticket, status }, { timeout: CONFIG_MS });
  }

  notify(kind) {
    return this.post(`ilink/bot/msg/notify${kind}`, {}, { timeout: CONFIG_MS });
  }
}

// ---- 扫码登录 ----

// 流程同官方插件的 login-qr.ts：取码，长轮询状态，过期或验证码被锁时重新取码，最多 3 个码。
export class WeixinLogin {
  constructor({ fetchImpl = fetch, localTokens = [], botType = '3', sleep, now = Date.now } = {}) {
    this.api = new IlinkApi({ baseUrl: ILINK_BASE_URL, fetchImpl });
    this.localTokens = localTokens.filter(Boolean).slice(0, 10);
    this.botType = botType;
    this.sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = now;
  }

  async fetchQr() {
    const resp = await this.api.post(`ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(this.botType)}`,
      { local_token_list: this.localTokens }, { baseInfo: false });
    if (!resp.qrcode || !resp.qrcode_img_content) throw new Error(`微信没有返回二维码：${JSON.stringify(resp).slice(0, 200)}`);
    return { qrcode: resp.qrcode, url: resp.qrcode_img_content };
  }

  async status(baseUrl, qrcode, pin) {
    let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
    if (pin) endpoint += `&verify_code=${encodeURIComponent(pin)}`;
    try {
      return await this.api.get(endpoint, { baseUrl, timeout: LONG_POLL_MS });
    } catch {
      // 长轮询超时、网关 524 这类都按“还在等”处理，同官方插件。
      return { status: 'wait' };
    }
  }

  // onQr(qr, 第几个码)，onScanned()，readPin(上次是否输错) 返回手机上显示的数字。
  // 成功返回 { accountId, token, baseUrl, userId }，这个机器人已经绑过时返回 { alreadyBound: true }。
  async run({ onQr, onScanned, readPin, timeoutMs = 8 * 60 * 1000, maxCodes = 3 }) {
    let qr = await this.fetchQr();
    let count = 1;
    await onQr(qr, count);
    let baseUrl = ILINK_BASE_URL;
    let pin;
    let scanned = false;
    const deadline = this.now() + timeoutMs;
    while (this.now() < deadline) {
      const resp = await this.status(baseUrl, qr.qrcode, pin);
      const status = String(resp.status || 'wait');
      if (status.includes('need_verifycode')) {
        pin = readPin ? await readPin(Boolean(pin)) : null;
        if (!pin) throw new Error('微信要求输入手机上显示的数字，但没有收到');
        continue;
      }
      if (status === 'scaned') {
        pin = undefined;
        if (!scanned) {
          scanned = true;
          await onScanned?.();
        }
      } else if (status === 'scaned_but_redirect') {
        if (resp.redirect_host) baseUrl = `https://${resp.redirect_host}`;
      } else if (status === 'expired' || status === 'verify_code_blocked') {
        count += 1;
        if (count > maxCodes) throw new Error(status === 'expired' ? '二维码多次过期' : '数字多次输错，微信暂时锁定了绑定');
        pin = undefined;
        scanned = false;
        qr = await this.fetchQr();
        await onQr(qr, count);
      } else if (status === 'binded_redirect') {
        return { alreadyBound: true };
      } else if (status === 'confirmed') {
        if (!resp.ilink_bot_id || !resp.bot_token) throw new Error('微信已确认，但没有返回机器人凭据');
        return { accountId: resp.ilink_bot_id, token: resp.bot_token, baseUrl: resp.baseurl || ILINK_BASE_URL, userId: resp.ilink_user_id || null };
      }
      await this.sleep(1000);
    }
    throw new Error('等扫码超时');
  }
}

// ---- 收消息 ----

function quoteOf(ref) {
  if (!ref) return null;
  const inner = ref.message_item || {};
  const body = inner.type === ITEM.TEXT ? inner.text_item?.text : (ITEM_KINDS[inner.type] ? `[${kindName(ITEM_KINDS[inner.type])}]` : '');
  const title = String(ref.title || '').trim();
  const text = [title, String(body || '').trim()].filter((part, index, all) => part && all.indexOf(part) === index).join('\n');
  return text ? { from: 'unknown', text } : null;
}

function mediaOf(media) {
  if (!media) return null;
  const out = {};
  for (const key of ['encrypt_query_param', 'aes_key', 'full_url']) if (media[key]) out[key] = media[key];
  return Object.keys(out).length ? out : null;
}

// 把 iLink 消息整理成桥接逻辑用的结构。附件只记下载参数，下载在投递前做。
export function normalizeMessage(msg, accountId) {
  const texts = [];
  const resources = [];
  let quote = null;
  let voice = false;
  for (const item of msg?.item_list || []) {
    if (item.ref_msg && !quote) quote = quoteOf(item.ref_msg);
    if (item.type === ITEM.TEXT) {
      if (item.text_item?.text) texts.push(item.text_item.text);
    } else if (item.type === ITEM.VOICE) {
      voice = true;
      // 语音转出来的文字由微信提供。没有转写时 Codex 也听不了 silk 语音，只说明一下。
      texts.push(item.voice_item?.text?.trim() || '（发来一条语音，微信没有给出转写文字）');
    } else if (item.type === ITEM.IMAGE) {
      resources.push({ kind: 'image', media: mediaOf(item.image_item?.media), aeskey: item.image_item?.aeskey || null });
    } else if (item.type === ITEM.FILE) {
      resources.push({ kind: 'file', name: item.file_item?.file_name || null, media: mediaOf(item.file_item?.media) });
    } else if (item.type === ITEM.VIDEO) {
      resources.push({ kind: 'video', media: mediaOf(item.video_item?.media) });
    }
  }
  const group = msg?.room_id || msg?.chat_room_id || msg?.group_id;
  const id = msg?.message_id || msg?.client_id || `${msg?.from_user_id}:${msg?.create_time_ms}:${msg?.seq}`;
  const type = resources.length ? 'media' : voice ? 'voice' : 'text';
  return {
    channel: 'weixin',
    appId: accountId,
    messageId: String(id),
    chatId: msg?.from_user_id ?? null,
    chatType: group ? 'group' : 'p2p',
    senderType: msg?.message_type === 2 ? 'bot' : 'user',
    senderId: msg?.from_user_id ?? null,
    createTime: Number(msg?.create_time_ms) || null,
    text: texts.join('\n').trim(),
    meta: { type, resources, ...(quote ? { quote } : {}) },
  };
}

// 解析 CDN 附件密钥。图片的 aeskey 是十六进制原文，media.aes_key 是 base64，解出来要么是 16 字节，要么是 32 位十六进制字符。
export function parseAesKey(resource) {
  if (resource.aeskey && /^[0-9a-fA-F]{32}$/.test(resource.aeskey)) return Buffer.from(resource.aeskey, 'hex');
  const encoded = resource.media?.aes_key;
  if (!encoded) return null;
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.length === 16) return decoded;
  const ascii = decoded.toString('ascii');
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(ascii)) return Buffer.from(ascii, 'hex');
  throw new Error(`附件密钥格式不对（${decoded.length} 字节）`);
}

export function decryptMedia(data, key) {
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function downloadUrl(media, cdnBaseUrl = CDN_BASE_URL) {
  if (media?.full_url) {
    let host = '';
    try { host = new URL(media.full_url).hostname; } catch {}
    if (CDN_HOSTS.has(host)) return media.full_url;
  }
  if (media?.encrypt_query_param) return `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`;
  throw new Error('附件没有可用的下载地址');
}

function sniffExtension(data, kind) {
  if (data[0] === 0x89 && data[1] === 0x50) return '.png';
  if (data[0] === 0xff && data[1] === 0xd8) return '.jpg';
  if (data.slice(0, 3).toString('ascii') === 'GIF') return '.gif';
  if (data.slice(8, 12).toString('ascii') === 'WEBP') return '.webp';
  if (kind === 'video') return '.mp4';
  return kind === 'image' ? '.jpg' : '';
}

// 答复里微信显示不了的写法。官方插件只去掉图片和五六级标题，其余 markdown 原样发。
export function weixinText(text) {
  return String(text || '')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, alt, url) => (alt ? `${alt}（${url}）` : url))
    .replace(/^#{5,6}\s+/gm, '')
    .trim();
}

export class WeixinChannel {
  // kv 用来存游标、每个用户最新的回复令牌和分段发送进度，传入 Store 即可。
  constructor({ accountId, token, baseUrl = ILINK_BASE_URL, cdnBaseUrl = CDN_BASE_URL, kv, log, mediaDir, onMessage, onState, fetchImpl = fetch, sleep }) {
    this.accountId = accountId;
    this.api = new IlinkApi({ baseUrl, token, fetchImpl });
    this.cdnBaseUrl = cdnBaseUrl;
    this.fetch = fetchImpl;
    this.kv = kv;
    this.log = log;
    this.mediaDir = mediaDir;
    this.onMessage = onMessage;
    this.onState = onState || (() => {});
    this.sleep = sleep ?? ((ms, signal) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    }));
    // 机器人自己发出的消息不处理。
    this.botOpenId = accountId;
    // 微信没有表情回应，也不能编辑已发的消息。桥接逻辑据此在答复还没好时定时说一句还在处理。
    this.progressEvery = PROGRESS_EVERY;
    this.state = 'idle';
    this.stopped = true;
    this.pausedUntil = 0;
    this.typing = new Map();
    this.tickets = new Map();
    this.seen = new Map();
  }

  #setState(state, error) {
    if (state === this.state && !error) return;
    this.state = state;
    this.onState(state, error);
  }

  connectionState() {
    return this.state;
  }

  cursor() {
    return this.kv.getKv(`weixin:cursor:${this.accountId}`) || '';
  }

  contextToken(userId) {
    try { return JSON.parse(this.kv.getKv(`weixin:ctx:${this.accountId}:${userId}`) || 'null')?.token ?? null; } catch { return null; }
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.abort = new AbortController();
    this.api.notify('start').catch((error) => this.log?.warn('notifystart 失败（不影响收发）', { error: error.message }));
    this.#setState('connecting');
    this.loop = this.#poll().catch((error) => {
      this.log?.error('微信轮询意外退出', { error: error.message });
      this.stopped = true;
      this.#setState('failed', error);
    });
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.abort?.abort();
    for (const user of this.typing.keys()) this.#stopTyping(user);
    this.api.notify('stop').catch(() => {});
    this.#setState('stopped');
  }

  async #poll() {
    let failures = 0;
    let timeout = LONG_POLL_MS;
    while (!this.stopped) {
      const wait = this.pausedUntil - Date.now();
      if (wait > 0) {
        await this.sleep(Math.min(wait, 60_000), this.abort.signal);
        continue;
      }
      try {
        const resp = await this.api.getUpdates(this.cursor(), { timeout, signal: this.abort.signal });
        if (this.stopped) break;
        if (resp.longpolling_timeout_ms > 0) timeout = resp.longpolling_timeout_ms;
        const failed = (resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0);
        if (failed) {
          if (resp.ret === SESSION_EXPIRED || resp.errcode === SESSION_EXPIRED) {
            this.pausedUntil = Date.now() + PAUSE_ON_EXPIRED;
            failures = 0;
            this.log?.error('微信登录已失效，暂停 1 小时。需要重新扫码：在飞书里发 /微信登录，或在电脑上运行 codex-im weixin login');
            this.#setState('expired');
            continue;
          }
          throw new Error(`getupdates ret=${resp.ret} errcode=${resp.errcode} ${resp.errmsg ?? ''}`.trim());
        }
        failures = 0;
        this.#setState('connected');
        this.accept(resp.msgs || [], resp.get_updates_buf);
      } catch (error) {
        if (this.stopped) break;
        failures += 1;
        this.log?.warn('微信轮询出错', { failures, error: error.message });
        this.#setState('error', error);
        // 同官方插件：连续 3 次失败退避 30 秒，否则 2 秒后重试。
        await this.sleep(failures >= 3 ? 30_000 : 2_000, this.abort.signal);
        if (failures >= 3) failures = 0;
      }
    }
  }

  // 先存每条消息的回复令牌、交给桥接逻辑落库，再保存游标。中途退出时消息会重推，靠消息 ID 去重。
  accept(msgs, cursor) {
    for (const msg of msgs) {
      const event = normalizeMessage(msg, this.accountId);
      if (msg.context_token && event.senderId && event.senderType === 'user') {
        this.kv.setKv(`weixin:ctx:${this.accountId}:${event.senderId}`, JSON.stringify({ token: msg.context_token, at: Date.now() }));
      }
      if (this.#duplicate(event)) continue;
      try {
        this.onMessage(event);
      } catch (error) {
        this.log?.error('处理微信消息失败', { error: error.message });
      }
    }
    if (cursor) this.kv.setKv(`weixin:cursor:${this.accountId}`, cursor);
  }

  // Hermes 观察到 iLink 偶尔用新的消息 ID 重推同一条消息，这里按发送时间加内容再去重一次。
  #duplicate(event) {
    const time = Date.now();
    for (const [key, at] of this.seen) if (time - at > CONTENT_DEDUP_MS) this.seen.delete(key);
    if (!event.createTime) return false;
    const key = `${event.senderId}:${event.createTime}:${event.text}:${event.meta.resources.length}`;
    if (this.seen.has(key)) return true;
    this.seen.set(key, time);
    return false;
  }

  // ---- 发消息 ----

  // 微信消息不能回复到某条消息下面，答复直接发到聊天里。分段进度存在 kv 里，重试时只发没发出去的段。
  async reply(messageId, text, uuid, { chatId } = {}) {
    if (!chatId) throw new Error('没有微信用户 ID');
    const chunks = splitText(weixinText(text) || '（空答复）', MAX_CHUNK);
    const key = uuid ? `weixin:sent:${uuid}` : null;
    let done = 0;
    if (key) {
      try { done = JSON.parse(this.kv.getKv(key) || 'null')?.n ?? 0; } catch {}
    }
    for (let index = done; index < chunks.length; index += 1) {
      if (index > done) await this.sleep(CHUNK_GAP_MS);
      await this.#sendChunk(chatId, chunks[index], uuid ? `${uuid}-${index}` : randomUUID());
      if (key) this.kv.setKv(key, JSON.stringify({ n: index + 1, at: Date.now() }));
    }
    if (key) this.kv.deleteKv(key);
  }

  async #sendChunk(to, text, clientId) {
    let token = this.contextToken(to);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const resp = await this.api.sendText({ to, text, contextToken: token, clientId });
      if (!resp.ret && !resp.errcode) return;
      if (isStaleReply(resp)) {
        // 同 Hermes，先不带令牌重发一次。
        if (token) {
          token = null;
          continue;
        }
        if (resp.ret === SESSION_EXPIRED || resp.errcode === SESSION_EXPIRED) {
          throw new Error('微信登录已失效，需要重新扫码');
        }
      }
      throw new Error(`微信发送失败 ret=${resp.ret} errcode=${resp.errcode ?? ''} ${resp.errmsg ?? ''}`.trim());
    }
  }

  // ---- 正在输入 ----
  // 微信没有表情回应，用“对方正在输入”代替处理中表情。同一个用户有几条在处理时，最后一条做完才取消。

  async #ticket(user) {
    const cached = this.tickets.get(user);
    if (cached && Date.now() - cached.at < TICKET_TTL) return cached.ticket;
    const resp = await this.api.getConfig(user, this.contextToken(user));
    const ticket = resp.typing_ticket || null;
    if (ticket) this.tickets.set(user, { ticket, at: Date.now() });
    return ticket;
  }

  async #sendTyping(user, status) {
    try {
      const ticket = await this.#ticket(user);
      if (ticket) await this.api.sendTyping(user, ticket, status);
    } catch (error) {
      this.log?.warn('发送正在输入状态失败', { status, error: error.message });
    }
  }

  #stopTyping(user) {
    const entry = this.typing.get(user);
    if (entry?.timer) clearInterval(entry.timer);
    this.typing.delete(user);
    return this.#sendTyping(user, 2);
  }

  async addTyping(messageId, { chatId } = {}) {
    if (!chatId || this.stopped) return null;
    let entry = this.typing.get(chatId);
    if (!entry) {
      entry = { ids: new Set(), timer: null, started: Date.now() };
      this.typing.set(chatId, entry);
    }
    entry.ids.add(messageId);
    if (!entry.timer) {
      entry.started = Date.now();
      entry.timer = setInterval(() => {
        if (Date.now() - entry.started > TYPING_MAX) this.#stopTyping(chatId);
        else this.#sendTyping(chatId, 1);
      }, TYPING_EVERY);
      entry.timer.unref?.();
      await this.#sendTyping(chatId, 1);
    }
    return 'typing';
  }

  async removeReaction(messageId, reactionId, { chatId } = {}) {
    if (!reactionId || !chatId) return true;
    const entry = this.typing.get(chatId);
    if (entry) {
      entry.ids.delete(messageId);
      if (entry.ids.size) return true;
    }
    await this.#stopTyping(chatId);
    return true;
  }

  // ---- 附件 ----

  async prepare(row, meta) {
    const result = { text: row.text || '', quote: meta?.quote ?? null, attachments: [] };
    const resources = meta?.resources || [];
    for (let index = 0; index < resources.length; index += 1) {
      const resource = resources[index];
      const sameKind = resources.slice(0, index + 1).filter((r) => r.kind === resource.kind).length;
      const label = `${kindName(resource.kind)} ${sameKind}`;
      try {
        const file = await this.download(row.message_id, resource, index);
        result.attachments.push({ kind: resource.kind, name: resource.name ?? null, label, path: file });
      } catch (error) {
        this.log?.warn('下载微信附件失败', { kind: resource.kind, error: error.message });
        result.attachments.push({ kind: resource.kind, name: resource.name ?? null, label, error: error.message });
      }
    }
    return result;
  }

  async download(messageId, resource, index = 0) {
    if (!this.mediaDir) throw new Error('没有配置附件目录');
    const url = downloadUrl(resource.media, this.cdnBaseUrl);
    const key = parseAesKey(resource);
    const response = await this.fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`下载失败 HTTP ${response.status}`);
    const length = Number(response.headers.get('content-length'));
    if (length > MEDIA_MAX_BYTES + 16) throw new Error(`文件超过 ${MEDIA_MAX_BYTES / 1024 / 1024} MB`);
    const raw = Buffer.from(await response.arrayBuffer());
    if (raw.length > MEDIA_MAX_BYTES + 16) throw new Error(`文件超过 ${MEDIA_MAX_BYTES / 1024 / 1024} MB`);
    const data = key ? decryptMedia(raw, key) : raw;
    const day = new Date().toLocaleDateString('sv-SE', { timeZone: TIME_ZONE });
    const dir = path.join(this.mediaDir, day);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const original = resource.name;
    const ext = original && path.extname(original) ? '' : sniffExtension(data, resource.kind);
    const target = path.join(dir, `${safeFileName(messageId, 'msg')}-${index + 1}-${safeFileName(original, kindName(resource.kind))}${ext}`);
    fs.writeFileSync(target, data, { mode: 0o600 });
    return target;
  }
}
