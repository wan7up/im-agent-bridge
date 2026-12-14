import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Bridge, parseCommand } from '../src/bridge.mjs';
import { Store } from '../src/store.mjs';
import {
  decryptMedia, downloadUrl, isStaleReply, normalizeMessage, parseAesKey, parseIlinkJson, WeixinChannel, WeixinLogin, weixinText,
} from '../src/weixin.mjs';

const PROJECT = '/tmp/codex-im-project';
const ACCOUNT = 'bot123@im.bot';
const USER = 'wxid_owner@im.wechat';

function encrypt(data, key) {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function jsonResponse(body, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status < 400, status, text: async () => text, headers: new Headers(), arrayBuffer: async () => Buffer.from(text) };
}

// 按接口名返回预设结果，并记下每次请求。
function fakeFetch(handlers) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const parsed = new URL(url);
    const endpoint = parsed.pathname.replace(/^\/+/, '');
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, endpoint, body, headers: init.headers, method: init.method });
    const handler = handlers[endpoint] ?? handlers[Object.keys(handlers).find((key) => endpoint.endsWith(key))];
    if (!handler) return jsonResponse({ ret: 0 });
    return handler({ url, parsed, body, calls });
  };
  return { impl, calls };
}

function memoryKv() {
  const map = new Map();
  return { map, getKv: (k) => map.get(k) ?? null, setKv: (k, v) => map.set(k, v), deleteKv: (k) => map.delete(k) };
}

test('微信接口解析：uint64 的消息 ID 不丢精度，字符串里的同名文字不受影响', () => {
  const raw = '{"ret":0,"msgs":[{"message_id": 7364512399812345678,"text":"\\"message_id\\":1","seq":3}],"get_updates_buf":"abc"}';
  const parsed = parseIlinkJson(raw);
  assert.equal(parsed.msgs[0].message_id, '7364512399812345678');
  assert.equal(parsed.msgs[0].text, '"message_id":1');
  assert.equal(parsed.msgs[0].seq, 3);
  assert.throws(() => parseIlinkJson(''), /空内容/);
});

test('微信消息整理：文字、语音转写、图片、文件、引用，群消息和机器人消息分开标出', () => {
  const event = normalizeMessage({
    message_id: '99', from_user_id: USER, message_type: 1, create_time_ms: 1_800_000_000_000, context_token: 'ctx',
    item_list: [
      { type: 1, text_item: { text: '看看这张图' }, ref_msg: { title: '之前的话', message_item: { type: 1, text_item: { text: '原文' } } } },
      { type: 2, image_item: { aeskey: '00112233445566778899aabbccddeeff', media: { encrypt_query_param: 'q1' } } },
      { type: 4, file_item: { file_name: '报告.pdf', media: { encrypt_query_param: 'q2', aes_key: 'k' } } },
    ],
  }, ACCOUNT);
  assert.equal(event.channel, 'weixin');
  assert.equal(event.appId, ACCOUNT);
  assert.equal(event.chatId, USER);
  assert.equal(event.chatType, 'p2p');
  assert.equal(event.senderType, 'user');
  assert.equal(event.text, '看看这张图');
  assert.equal(event.meta.type, 'media');
  assert.deepEqual(event.meta.resources.map((r) => r.kind), ['image', 'file']);
  assert.equal(event.meta.resources[1].name, '报告.pdf');
  assert.deepEqual(event.meta.quote, { from: 'unknown', text: '之前的话\n原文' });

  const voice = normalizeMessage({ message_id: '1', from_user_id: USER, item_list: [{ type: 3, voice_item: { text: '明天提醒我开会' } }] }, ACCOUNT);
  assert.equal(voice.text, '明天提醒我开会');
  assert.equal(voice.meta.type, 'voice');
  const silent = normalizeMessage({ message_id: '2', from_user_id: USER, item_list: [{ type: 3, voice_item: {} }] }, ACCOUNT);
  assert.match(silent.text, /没有给出转写文字/);

  assert.equal(normalizeMessage({ message_id: '3', from_user_id: USER, room_id: 'r1', item_list: [] }, ACCOUNT).chatType, 'group');
  assert.equal(normalizeMessage({ message_id: '4', from_user_id: ACCOUNT, message_type: 2, item_list: [] }, ACCOUNT).senderType, 'bot');
  assert.equal(normalizeMessage({ message_id: '5', from_user_id: USER, item_list: [{ type: 1, text_item: { text: '/状态' } }] }, ACCOUNT).meta.type, 'text');
});

test('微信附件：三种密钥写法都能解密，消息里给的下载地址只认微信的域名', () => {
  const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const plain = Buffer.from('hello weixin media');
  const cipher = encrypt(plain, key);
  assert.deepEqual(parseAesKey({ aeskey: key.toString('hex') }), key);
  assert.deepEqual(parseAesKey({ media: { aes_key: key.toString('base64') } }), key);
  assert.deepEqual(parseAesKey({ media: { aes_key: Buffer.from(key.toString('hex')).toString('base64') } }), key);
  assert.equal(parseAesKey({ media: {} }), null);
  assert.deepEqual(decryptMedia(cipher, key), plain);
  assert.equal(downloadUrl({ full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/download?x=1' }), 'https://novac2c.cdn.weixin.qq.com/c2c/download?x=1');
  assert.equal(downloadUrl({ full_url: 'https://evil.example.com/x', encrypt_query_param: 'a b' }), 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=a%20b');
  assert.throws(() => downloadUrl({ full_url: 'https://evil.example.com/x' }), /下载地址/);
});

test('微信附件：下载、解密后存到附件目录，权限只有本人可读', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-media-'));
  const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(40, 1)]);
  const cdn = encrypt(png, key);
  const { impl, calls } = fakeFetch({
    'c2c/download': () => ({ ok: true, status: 200, headers: new Headers({ 'content-length': String(cdn.length) }), arrayBuffer: async () => cdn }),
  });
  const channel = new WeixinChannel({ accountId: ACCOUNT, token: 't', kv: memoryKv(), mediaDir: dir, fetchImpl: impl });
  const prepared = await channel.prepare({ message_id: 'm1', text: '' }, {
    resources: [{ kind: 'image', aeskey: key.toString('hex'), media: { encrypt_query_param: 'q' } }],
    quote: { from: 'unknown', text: '引用' },
  });
  assert.equal(calls[0].endpoint, 'c2c/download');
  const [item] = prepared.attachments;
  assert.equal(item.label, '图片 1');
  assert.match(item.path, /m1-1-图片\.png$/);
  assert.deepEqual(fs.readFileSync(item.path), png);
  assert.equal(fs.statSync(item.path).mode & 0o777, 0o600);
  assert.deepEqual(prepared.quote, { from: 'unknown', text: '引用' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('微信收消息：先存回复令牌和消息，再保存游标；重推的同一条消息只交给桥接一次', () => {
  const kv = memoryKv();
  const got = [];
  const channel = new WeixinChannel({ accountId: ACCOUNT, token: 't', kv, onMessage: (event) => got.push(event) });
  const msg = { message_id: '10', from_user_id: USER, message_type: 1, create_time_ms: 1000, context_token: 'ctx-1', item_list: [{ type: 1, text_item: { text: '你好' } }] };
  channel.accept([msg, { ...msg, message_id: '11', context_token: 'ctx-2' }], 'cursor-1');
  assert.equal(got.length, 1);
  assert.equal(channel.contextToken(USER), 'ctx-2');
  assert.equal(channel.cursor(), 'cursor-1');
  channel.accept([], '');
  assert.equal(channel.cursor(), 'cursor-1');
});

test('微信发送：带最新的回复令牌，令牌不能用时先不带令牌重发，还不行按普通失败交给重试', async () => {
  const kv = memoryKv();
  kv.setKv(`weixin:ctx:${ACCOUNT}:${USER}`, JSON.stringify({ token: 'ctx-1', at: 1 }));
  let mode = 'ok';
  const { impl, calls } = fakeFetch({
    'ilink/bot/sendmessage': () => jsonResponse(mode === 'ok' ? { ret: 0 } : { ret: -2, errmsg: 'prepare failed' }),
  });
  const channel = new WeixinChannel({ accountId: ACCOUNT, token: 'bot-token', kv, fetchImpl: impl, sleep: async () => {} });
  await channel.reply('m1', '## 结论\n![图](https://x.test/a.png)', 'cxim-1-a', { chatId: USER });
  const sent = calls[0];
  assert.equal(sent.headers.Authorization, 'Bearer bot-token');
  assert.equal(sent.headers.AuthorizationType, 'ilink_bot_token');
  assert.equal(sent.headers['iLink-App-Id'], 'bot');
  assert.equal(sent.body.msg.to_user_id, USER);
  assert.equal(sent.body.msg.context_token, 'ctx-1');
  assert.equal(sent.body.msg.client_id, 'cxim-1-a-0');
  assert.deepEqual(sent.body.msg.item_list, [{ type: 1, text_item: { text: '## 结论\n图（https://x.test/a.png）' } }]);
  assert.ok(sent.body.base_info.channel_version);

  mode = 'stale';
  await assert.rejects(channel.reply('m2', '晚了', 'cxim-2-a', { chatId: USER }), /微信发送失败 ret=-2/);
  assert.equal(calls.at(-2).body.msg.context_token, 'ctx-1');
  assert.equal(calls.at(-1).body.msg.context_token, undefined);
  assert.equal(channel.progressEvery, 3 * 60 * 1000);
  assert.ok(isStaleReply({ ret: -14 }));
  assert.ok(!isStaleReply({ ret: -2, errmsg: 'freq limit' }));
});

test('微信发送：长答复按 2000 字分段，中途失败后重试只发剩下的段', async () => {
  const kv = memoryKv();
  let fail = false;
  const { impl, calls } = fakeFetch({
    'ilink/bot/sendmessage': ({ body }) => jsonResponse(fail && body.msg.client_id.endsWith('-1') ? { ret: -1, errmsg: 'busy' } : { ret: 0 }),
  });
  const channel = new WeixinChannel({ accountId: ACCOUNT, token: 't', kv, fetchImpl: impl, sleep: async () => {} });
  const long = `${'甲'.repeat(1990)}\n${'乙'.repeat(1990)}\n${'丙'.repeat(100)}`;
  fail = true;
  await assert.rejects(channel.reply('m', long, 'u1', { chatId: USER }), /发送失败/);
  assert.deepEqual(calls.map((c) => c.body.msg.client_id), ['u1-0', 'u1-1']);
  fail = false;
  await channel.reply('m', long, 'u1', { chatId: USER });
  assert.deepEqual(calls.map((c) => c.body.msg.client_id), ['u1-0', 'u1-1', 'u1-1', 'u1-2']);
  assert.ok(calls.every((c) => c.body.msg.item_list[0].text_item.text.length <= 2000));
  assert.equal(kv.getKv('weixin:sent:u1'), null);
});

test('微信正在输入：拿 typing_ticket 后发开始，同一用户的消息都处理完才取消', async () => {
  const kv = memoryKv();
  const { impl, calls } = fakeFetch({
    'ilink/bot/getconfig': () => jsonResponse({ ret: 0, typing_ticket: 'tk' }),
    'ilink/bot/sendtyping': () => jsonResponse({ ret: 0 }),
  });
  const channel = new WeixinChannel({ accountId: ACCOUNT, token: 't', kv, fetchImpl: impl });
  channel.stopped = false;
  assert.equal(await channel.addTyping('a', { chatId: USER }), 'typing');
  await channel.addTyping('b', { chatId: USER });
  await channel.removeReaction('a', 'typing', { chatId: USER });
  await channel.removeReaction('b', 'typing', { chatId: USER });
  const typing = calls.filter((c) => c.endpoint.endsWith('sendtyping')).map((c) => c.body.status);
  assert.deepEqual(typing, [1, 2]);
  assert.equal(calls.filter((c) => c.endpoint.endsWith('getconfig')).length, 1);
  assert.equal(channel.typing.size, 0);
});

test('微信扫码：过期换新码，跳转到新机房，核对数字，确认后返回凭据', async () => {
  const statuses = [
    { status: 'wait' },
    { status: 'expired' },
    { status: 'scaned' },
    { status: 'scaned_but_redirect', redirect_host: 'sz.ilinkai.weixin.qq.com' },
    { status: 'need_verifycode' },
    { status: 'confirmed', bot_token: 'tok', ilink_bot_id: ACCOUNT, baseurl: 'https://ilinkai.weixin.qq.com', ilink_user_id: USER },
  ];
  let qrCount = 0;
  const { impl, calls } = fakeFetch({
    'ilink/bot/get_bot_qrcode': () => jsonResponse({ qrcode: `qr${++qrCount}`, qrcode_img_content: `https://liteapp.weixin.qq.com/q/${qrCount}` }),
    'ilink/bot/get_qrcode_status': () => jsonResponse(statuses.shift()),
  });
  const shown = [];
  const events = [];
  const result = await new WeixinLogin({ fetchImpl: impl, sleep: async () => {} }).run({
    onQr: (qr, count) => shown.push([qr.url, count]),
    onScanned: () => events.push('scanned'),
    readPin: async (retry) => { events.push(`pin:${retry}`); return '1234'; },
  });
  assert.deepEqual(result, { accountId: ACCOUNT, token: 'tok', baseUrl: 'https://ilinkai.weixin.qq.com', userId: USER });
  assert.deepEqual(shown, [['https://liteapp.weixin.qq.com/q/1', 1], ['https://liteapp.weixin.qq.com/q/2', 2]]);
  assert.deepEqual(events, ['scanned', 'pin:false']);
  const polls = calls.filter((c) => c.endpoint.endsWith('get_qrcode_status'));
  assert.equal(new URL(polls.at(-1).url).host, 'sz.ilinkai.weixin.qq.com');
  assert.equal(new URL(polls.at(-1).url).searchParams.get('verify_code'), '1234');
  assert.equal(new URL(polls.at(-1).url).searchParams.get('qrcode'), 'qr2');
  const qrCall = calls.find((c) => c.endpoint.endsWith('get_bot_qrcode'));
  assert.equal(qrCall.method, 'POST');
  assert.deepEqual(qrCall.body, { local_token_list: [] });
  assert.equal(new URL(qrCall.url).searchParams.get('bot_type'), '3');
});

test('微信扫码：二维码过期 3 次就停，已经绑过的直接说明', async () => {
  let qr = 0;
  const expired = fakeFetch({
    'ilink/bot/get_bot_qrcode': () => jsonResponse({ qrcode: `q${++qr}`, qrcode_img_content: 'u' }),
    'ilink/bot/get_qrcode_status': () => jsonResponse({ status: 'expired' }),
  });
  await assert.rejects(new WeixinLogin({ fetchImpl: expired.impl, sleep: async () => {} }).run({ onQr: () => {} }), /多次过期/);
  assert.equal(qr, 3);
  const bound = fakeFetch({
    'ilink/bot/get_bot_qrcode': () => jsonResponse({ qrcode: 'q', qrcode_img_content: 'u' }),
    'ilink/bot/get_qrcode_status': () => jsonResponse({ status: 'binded_redirect' }),
  });
  assert.deepEqual(await new WeixinLogin({ fetchImpl: bound.impl, sleep: async () => {} }).run({ onQr: () => {} }), { alreadyBound: true });
});

// ---- 微信渠道走桥接逻辑 ----

class FakeCodex {
  constructor() {
    this.threads = new Map();
    this.queues = new Map();
    this.items = new Map();
    this.turns = new Map();
    this.queued = [];
    this.count = 0;
  }
  async createThread({ cwd, title }) {
    const id = `thread-${++this.count}`;
    this.threads.set(id, { id, cwd, name: title });
    this.queues.set(id, []);
    this.items.set(id, []);
    this.turns.set(id, new Map());
    return { id, cwd };
  }
  async readThread(id) { return this.threads.get(id); }
  async queueMessage({ threadId, clientId, text, images = [] }) {
    this.queues.get(threadId).push({ clientId, text });
    this.queued.push({ threadId, clientId, text, images });
  }
  async queuedClientIds(threadId) { return new Set(this.queues.get(threadId).map((q) => q.clientId)); }
  async findTurnsByClientId(threadId, clientIds) {
    const found = new Map();
    for (const { turnId, item } of this.items.get(threadId)) if (clientIds.includes(item.clientId)) found.set(item.clientId, turnId);
    return found;
  }
  async turnStatuses(threadId, turnIds) {
    const found = new Map();
    for (const id of turnIds) if (this.turns.get(threadId).has(id)) found.set(id, { ...this.turns.get(threadId).get(id), newer: 0 });
    return found;
  }
  async turnItems(threadId, turnId) {
    return this.items.get(threadId).filter((e) => e.turnId === turnId && e.item.type === 'agentMessage').map((e) => e.item);
  }
  async wake() {}
  consume(threadId) {
    const turnId = `turn-${++this.count}`;
    for (const q of this.queues.get(threadId).splice(0)) this.items.get(threadId).push({ turnId, item: { type: 'userMessage', clientId: q.clientId } });
    this.turns.get(threadId).set(turnId, { id: turnId, status: 'interrupted', completedAt: null });
    return turnId;
  }
  complete(threadId, turnId, text) {
    this.items.get(threadId).push({ turnId, item: { type: 'agentMessage', phase: 'final_answer', text } });
    this.turns.get(threadId).set(turnId, { id: turnId, status: 'completed', completedAt: 1 });
  }
}

// 模拟微信渠道：每 3 分钟说一句还在处理。failNext 次发送会失败。
class FakeWeixin {
  constructor() {
    this.progressEvery = 180_000;
    this.botOpenId = ACCOUNT;
    this.failNext = 0;
    this.sent = [];
    this.typing = [];
  }
  async reply(messageId, text, uuid, { chatId } = {}) {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('微信发送失败 ret=-2 errcode= prepare failed');
    }
    this.sent.push({ text, uuid, chatId });
  }
  async addTyping(messageId, { chatId } = {}) { this.typing.push(['on', chatId]); return 'typing'; }
  async removeReaction(messageId, id, { chatId } = {}) { this.typing.push(['off', chatId]); return true; }
}

function setupWeixin() {
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const store = new Store(':memory:', now);
  const codex = new FakeCodex();
  const weixin = new FakeWeixin();
  const feishu = { replies: [], reply: async (id, text) => { feishu.replies.push(text); }, addTyping: async () => 'r', removeReaction: async () => true };
  const config = { feishu: { appId: 'cli_test', owners: ['ou_me'] }, weixin: { accountId: ACCOUNT, owners: [USER] } };
  const bridge = new Bridge({ store, codex, channels: { weixin, feishu }, getConfig: () => config, addOwner: async () => {}, projectDir: PROJECT, now });
  let seq = 0;
  const send = (text, extra = {}) => {
    return bridge.handleInbound({
      channel: 'weixin', appId: ACCOUNT, messageId: `wx_${++seq}`, chatId: USER, chatType: 'p2p', senderType: 'user', senderId: USER,
      text, createTime: clock, meta: { type: 'text', resources: [] }, ...extra,
    });
  };
  return { store, codex, weixin, feishu, bridge, send, advance: (ms) => { clock += ms; } };
}

test('微信消息进本项目的「微信 · 入口」会话，和飞书的入口分开', async () => {
  const t = setupWeixin();
  await t.send('你好');
  await t.bridge.handleInbound({
    channel: 'feishu', appId: 'cli_test', messageId: 'om_1', chatId: 'oc_1', chatType: 'p2p', senderType: 'user', senderId: 'ou_me',
    text: '飞书这边', createTime: 1_800_000_000_000, meta: { type: 'text', resources: [] },
  });
  const names = [...t.codex.threads.values()].map((thread) => [thread.name, thread.cwd]);
  assert.deepEqual(names, [['微信 · 入口', PROJECT], ['飞书 · 入口', PROJECT]]);
  const rows = t.store.db.prepare('SELECT channel, chat_key, thread_id FROM inbox ORDER BY id').all();
  assert.equal(rows[0].chat_key, `weixin:${ACCOUNT}:${USER}`);
  assert.notEqual(rows[0].thread_id, rows[1].thread_id);
  assert.deepEqual(t.weixin.typing, [['on', USER]]);
  // 其他微信机器人、群消息、机器人自己发的消息、陌生人都不处理。
  await t.send('别的机器人', { appId: 'other@im.bot' });
  await t.send('群里', { chatType: 'group' });
  await t.send('自己', { senderId: ACCOUNT });
  await t.send('陌生人', { senderId: 'stranger' });
  assert.equal(t.codex.queued.length, 2);
});

test('微信：长任务每 3 分钟说一句还在处理，做完立刻把答复发出来，不论过了多久', async () => {
  const t = setupWeixin();
  await t.send('查一下天气');
  const thread = [...t.codex.threads.keys()][0];
  const turn = t.codex.consume(thread);
  await t.bridge.tick();
  t.codex.complete(thread, turn, '晴，25 度');
  await t.bridge.tick();
  assert.deepEqual(t.weixin.sent.map((s) => s.text), ['晴，25 度']);

  await t.send('写个长报告');
  const long = t.codex.consume(thread);
  await t.bridge.tick();
  t.advance(179_000);
  await t.bridge.tick();
  assert.equal(t.weixin.sent.length, 1);
  t.advance(2_000);
  await t.bridge.tick();
  await t.bridge.tick();
  assert.deepEqual(t.weixin.sent.slice(1).map((s) => s.text), ['还在处理，已经 3 分钟。']);
  t.advance(180_000);
  await t.bridge.tick();
  assert.equal(t.weixin.sent.at(-1).text, '还在处理，已经 6 分钟。');
  // 一个多小时后才做完，答复照样直接发出，原样不加前缀。
  t.advance(60 * 60_000);
  await t.bridge.tick();
  t.codex.complete(thread, long, '报告写好了');
  await t.bridge.tick();
  assert.equal(t.weixin.sent.at(-1).text, '报告写好了');
  assert.match(t.weixin.sent.at(-1).uuid, /^cxim-\d+-a$/);
  const row = t.store.db.prepare(`SELECT * FROM inbox WHERE text = '写个长报告'`).get();
  assert.equal(row.status, 'done');
  assert.deepEqual(t.weixin.typing.at(-1), ['off', USER]);
  // 做完以后不再提示。
  const count = t.weixin.sent.length;
  t.advance(10 * 60_000);
  await t.bridge.tick();
  assert.equal(t.weixin.sent.length, count);
});

test('微信：桌面一直没接单时先提示一次，之后每 3 分钟说明还在排队', async () => {
  const t = setupWeixin();
  await t.send('在吗');
  t.advance(91_000);
  await t.bridge.tick();
  assert.match(t.weixin.sent.at(-1).text, /^已收到。桌面上的 Codex 还没开始处理/);
  t.advance(179_000);
  await t.bridge.tick();
  assert.equal(t.weixin.sent.length, 1);
  t.advance(2_000);
  await t.bridge.tick();
  assert.equal(t.weixin.sent.at(-1).text, '还在排队，桌面上的 Codex 还没开始处理，已经 4 分钟。');
});

test('微信：答复没发出去时按退避重试，用户再发消息就马上重试；飞书不发还在处理的提示', async () => {
  const t = setupWeixin();
  await t.send('第一件事');
  const thread = [...t.codex.threads.keys()][0];
  const turn = t.codex.consume(thread);
  await t.bridge.tick();
  t.weixin.failNext = 1;
  t.codex.complete(thread, turn, '第一件事的结果');
  await t.bridge.tick();
  const row = t.store.db.prepare(`SELECT * FROM inbox WHERE text = '第一件事'`).get();
  assert.equal(row.status, 'replying');
  assert.equal(row.reply_attempts, 1);
  assert.ok(row.next_attempt_at > 1_800_000_000_000);
  await t.send('还没好吗');
  await t.bridge.tick();
  assert.equal(t.weixin.sent.at(-1).text, '第一件事的结果');
  assert.equal(t.store.getInbox(row.id).status, 'done');
  assert.equal(t.codex.queued.at(-1).text, '还没好吗');

  await t.bridge.handleInbound({
    channel: 'feishu', appId: 'cli_test', messageId: 'om_long', chatId: 'oc_1', chatType: 'p2p', senderType: 'user', senderId: 'ou_me',
    text: '飞书的长任务', createTime: 1_800_000_000_000, meta: { type: 'text', resources: [] },
  });
  const feishuThread = [...t.codex.threads.values()].find((th) => th.name === '飞书 · 入口').id;
  t.codex.consume(feishuThread);
  await t.bridge.tick();
  t.advance(10 * 60_000);
  await t.bridge.tick();
  assert.ok(t.feishu.replies.every((text) => !/还在处理/.test(text)));
});

test('微信：帮助说明会定时提示还在处理，不再有 /结果，/微信登录 交给服务处理', async () => {
  assert.deepEqual(parseCommand('/结果'), { name: 'unknown', arg: '结果' });
  assert.deepEqual(parseCommand('/微信登录'), { name: 'weixin-login', arg: '' });
  const t = setupWeixin();
  await t.send('/帮助');
  assert.match(t.weixin.sent.at(-1).text, /每过 3 分钟会说一声还在处理/);
  assert.doesNotMatch(t.weixin.sent.at(-1).text, /2 分钟|补发|\/结果/);
  assert.doesNotMatch(t.weixin.sent.at(-1).text, /合并转发/);
});

test('整理时清掉发到一半就放弃的微信分段进度', () => {
  const store = new Store(':memory:', () => 10_000);
  store.setKv('weixin:sent:old', JSON.stringify({ n: 1, at: 1 }));
  store.setKv('weixin:sent:new', JSON.stringify({ n: 1, at: 20_000 }));
  store.prune(5_000);
  assert.equal(store.getKv('weixin:sent:old'), null);
  assert.ok(store.getKv('weixin:sent:new'));
});

test('手机上发 /微信登录：二维码图片和链接发回这个聊天，数字由登录接走，确认后保存凭据', async () => {
  const { PhoneWeixinLogin } = await import('../src/phone-login.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-login-'));
  const qrFile = path.join(dir, 'qr.png');
  const said = [];
  const images = [];
  let saved = null;
  let finish;
  const runner = {
    run: async ({ onQr, onScanned, readPin }) => {
      await onQr({ url: 'https://liteapp.weixin.qq.com/q/abc' }, 1);
      await onScanned();
      const pin = await readPin(false);
      await new Promise((resolve) => { finish = resolve; });
      return { accountId: ACCOUNT, token: 'tok', baseUrl: 'https://ilinkai.weixin.qq.com', userId: USER, pin };
    },
  };
  const login = new PhoneWeixinLogin({
    qrFile,
    createLogin: async () => runner,
    onConfirmed: async (result) => { saved = result; },
    renderQr: async (file) => fs.writeFileSync(file, 'png'),
  });
  const channel = { replyImage: async (messageId, file, uuid) => { images.push([messageId, fs.existsSync(file), uuid]); } };
  const row = { id: 7, message_id: 'om_9', chat_key: 'feishu:cli:ou_me', chat_id: 'oc_1' };
  assert.equal(login.start(row, channel, async (text) => said.push(text)), null);
  assert.match(login.start(row, channel, async () => {}), /已经在等扫码/);
  for (let i = 0; i < 20 && !login.current?.pin; i += 1) await new Promise((r) => setImmediate(r));
  assert.deepEqual(images, [['om_9', true, 'cxim-7-qr1']]);
  assert.match(said[0], /扫上面的二维码[\s\S]*https:\/\/liteapp\.weixin\.qq\.com\/q\/abc/);
  assert.equal(said[1], '已扫码，请在微信里确认。');
  assert.match(said[2], /核对数字/);
  // 别的聊天发来的数字、不是数字的消息都不接。
  assert.equal(login.intercept({ chat_key: 'feishu:cli:other', text: '1234' }), false);
  assert.equal(login.intercept({ chat_key: row.chat_key, text: '好的' }), false);
  assert.equal(login.intercept({ chat_key: row.chat_key, text: ' 5678 ' }), true);
  assert.equal(login.intercept({ chat_key: row.chat_key, text: '5678' }), false);
  for (let i = 0; i < 20 && !finish; i += 1) await new Promise((r) => setImmediate(r));
  const done = login.current.done;
  finish();
  await done;
  assert.equal(saved.pin, '5678');
  assert.match(said.at(-1), /微信已接入/);
  assert.equal(login.current, null);
  assert.equal(fs.existsSync(qrFile), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('手机上发 /微信登录：发不了图片时只发链接，登录失败如实说明', async () => {
  const { PhoneWeixinLogin } = await import('../src/phone-login.mjs');
  const said = [];
  const login = new PhoneWeixinLogin({
    qrFile: path.join(os.tmpdir(), `wx-login-${process.pid}.png`),
    createLogin: async () => ({ run: async ({ onQr }) => { await onQr({ url: 'https://liteapp.weixin.qq.com/q/x' }, 1); throw new Error('二维码多次过期'); } }),
    onConfirmed: async () => { throw new Error('不该保存'); },
  });
  login.start({ id: 1, message_id: 'm', chat_key: 'k' }, {}, async (text) => said.push(text));
  await login.current.done;
  assert.match(said[0], /用微信打开下面的链接/);
  assert.match(said[1], /微信登录没有完成（二维码多次过期）/);
});
