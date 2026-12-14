import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Bridge, combineParts, composeBody, parseCommand, pickAnswer, TASK_ANSWER_MAX, taskAnswer } from '../src/bridge.mjs';
import { FeishuChannel, normalizeEvent } from '../src/feishu.mjs';
import { looksLikeMarkdown, parseContent, postRows, splitText, stripMarkdown } from '../src/feishu-format.mjs';
import { acquireLock } from '../src/lock.mjs';
import { housekeep, LOG_MAX_BYTES } from '../src/housekeeping.mjs';
import { STOP_INSTRUCTION, steerOutput, stopTarget } from '../src/steer.mjs';
import { Store } from '../src/store.mjs';

const PROJECT = '/tmp/codex-im-project';

class FakeCodex {
  constructor() {
    this.threads = new Map();
    this.queues = new Map();
    this.items = new Map(); // threadId -> [{turnId, item}]
    this.turns = new Map(); // threadId -> Map(turnId -> turn)
    this.wakes = [];
    this.queued = [];
    this.count = 0;
  }
  async createThread({ cwd, title }) {
    const id = `00000000-0000-0000-0000-${String(++this.count).padStart(12, '0')}`;
    this.threads.set(id, { id, cwd, name: title });
    this.queues.set(id, []);
    this.items.set(id, []);
    this.turns.set(id, new Map());
    return { id, cwd };
  }
  async readThread(id) {
    const thread = this.threads.get(id);
    if (!thread) throw new Error('not found');
    return thread;
  }
  async queueMessage({ threadId, clientId, text, images = [] }) {
    if (this.failQueue > 0) {
      this.failQueue -= 1;
      throw new Error('App Server 已退出');
    }
    this.queues.get(threadId).push({ clientId, text });
    this.queued.push({ threadId, clientId, text, images });
    return 'q';
  }
  async queuedClientIds(threadId) {
    return new Set(this.queues.get(threadId).map((q) => q.clientId));
  }
  async findTurnsByClientId(threadId, clientIds) {
    const found = new Map();
    for (const { turnId, item } of this.items.get(threadId)) {
      if (item.type === 'userMessage' && clientIds.includes(item.clientId)) found.set(item.clientId, turnId);
    }
    return found;
  }
  async turnStatuses(threadId, turnIds) {
    const found = new Map();
    const order = [...this.turns.get(threadId).keys()].reverse();
    for (const id of turnIds) {
      if (this.turns.get(threadId).has(id)) found.set(id, { ...this.turns.get(threadId).get(id), newer: order.indexOf(id) });
    }
    return found;
  }
  async turnItems(threadId, turnId) {
    return this.items.get(threadId).filter((entry) => entry.turnId === turnId).map((entry) => entry.item);
  }
  async wake(threadId) {
    this.wakes.push(threadId);
  }
  // 模拟桌面端消费队列：把若干条排队消息合成一轮。
  consume(threadId, count = 1, turnId = `turn-${++this.count}`) {
    const taken = this.queues.get(threadId).splice(0, count);
    for (const q of taken) this.items.get(threadId).push({ turnId, item: { type: 'userMessage', clientId: q.clientId } });
    // 独立进程看进行中的轮次就是这个样子。
    this.turns.get(threadId).set(turnId, { id: turnId, status: 'interrupted', completedAt: null });
    return turnId;
  }
  complete(threadId, turnId, messages, status = 'completed') {
    for (const item of messages) this.items.get(threadId).push({ turnId, item: { type: 'agentMessage', ...item } });
    this.turns.get(threadId).set(turnId, { id: turnId, status, completedAt: 1, error: status === 'failed' ? { message: '模型出错' } : null });
  }
}

class FakeChannel {
  constructor() {
    this.replies = [];
    this.removed = [];
    this.failedMarks = [];
    this.failNext = 0;
    this.removeWorks = true;
    this.prepared = null;
  }
  async reply(messageId, text, uuid, { chatId } = {}) {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('network');
    }
    this.replies.push({ messageId, text, uuid, chatId });
  }
  async addTyping(messageId) {
    return `reaction-${messageId}`;
  }
  async removeReaction(messageId, reactionId) {
    this.removed.push(reactionId);
    return this.removeWorks;
  }
  async markFailed(messageId) {
    this.failedMarks.push(messageId);
  }
  async prepare(row, meta) {
    return this.prepared ? this.prepared(row, meta) : { text: row.text, quote: null, attachments: [] };
  }
}

function setup({ owners = ['ou_me'], steerDir = null } = {}) {
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const store = new Store(':memory:', now);
  const codex = new FakeCodex();
  const channel = new FakeChannel();
  const config = { feishu: { appId: 'cli_test', owners: [...owners] } };
  const bridge = new Bridge({
    store,
    codex,
    channels: { feishu: channel },
    getConfig: () => config,
    addOwner: async (ch, id) => { config[ch].owners.push(id); },
    projectDir: PROJECT,
    now,
    steerDir,
  });
  let seq = 0;
  const send = (text, extra = {}) => bridge.handleInbound({
    channel: 'feishu', appId: 'cli_test', messageId: extra.messageId ?? `om_${++seq}`, chatId: 'oc_1', chatType: 'p2p',
    senderType: 'user', senderId: 'ou_me', text, createTime: clock, meta: { type: 'text', resources: [] }, ...extra,
  });
  return { store, codex, channel, config, bridge, send, advance: (ms) => { clock += ms; } };
}

test('未授权的发件人被忽略，不回复也不保留原文', async () => {
  const t = setup();
  await t.send('你好', { senderId: 'ou_stranger' });
  assert.equal(t.channel.replies.length, 0);
  const row = t.store.db.prepare('SELECT * FROM inbox').get();
  assert.equal(row.status, 'ignored');
  assert.equal(row.text, null);
});

test('配对码在有效期内绑定发件人', async () => {
  const t = setup({ owners: [] });
  t.store.setKv('pairing:feishu', JSON.stringify({ code: '123456', expiresAt: 1_800_000_000_000 + 60_000 }));
  await t.send('123456', { senderId: 'ou_new' });
  assert.deepEqual(t.config.feishu.owners, ['ou_new']);
  assert.match(t.channel.replies[0].text, /已绑定/);
  assert.equal(t.store.getKv('pairing:feishu'), null);
});

test('过期的配对码无效', async () => {
  const t = setup({ owners: [] });
  t.store.setKv('pairing:feishu', JSON.stringify({ code: '123456', expiresAt: 1 }));
  await t.send('123456', { senderId: 'ou_new' });
  assert.deepEqual(t.config.feishu.owners, []);
  assert.equal(t.channel.replies.length, 0);
});

test('群聊和其他应用的消息不处理，重复消息只投递一次', async () => {
  const t = setup();
  await t.send('群里', { chatType: 'group' });
  await t.send('别的应用', { appId: 'cli_other' });
  await t.send('第一次', { messageId: 'om_dup' });
  await t.send('第一次', { messageId: 'om_dup' });
  assert.equal(t.codex.queued.length, 1);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM inbox').get().n, 1);
});

test('首条消息自动建入口会话，原话排队并唤醒', async () => {
  const t = setup();
  await t.send('看看 A 项目');
  assert.equal(t.codex.threads.size, 1);
  const [thread] = t.codex.threads.values();
  assert.equal(thread.cwd, PROJECT);
  assert.equal(thread.name, '飞书 · 入口');
  const [queued] = t.codex.queued;
  assert.equal(queued.text, '看看 A 项目');
  assert.deepEqual(t.codex.wakes, [thread.id]);
  const row = t.store.db.prepare('SELECT * FROM inbox').get();
  assert.equal(row.status, 'queued');
  assert.equal(row.reaction_id, `reaction-${row.message_id}`);
});

test('一直没被接单时重新唤醒，90 秒后提示一次', async () => {
  const t = setup();
  await t.send('在吗');
  await t.bridge.tick();
  assert.equal(t.codex.wakes.length, 1);
  t.advance(31_000);
  await t.bridge.tick();
  assert.equal(t.codex.wakes.length, 2);
  t.advance(60_000);
  await t.bridge.tick();
  await t.bridge.tick();
  const notices = t.channel.replies.filter((r) => /还没开始处理/.test(r.text));
  assert.equal(notices.length, 1);
});

test('只把对应轮次的最终答复发回，并移除处理中表情', async () => {
  const t = setup();
  await t.send('统计一下');
  const [thread] = t.codex.threads.keys();
  const turn = t.codex.consume(thread);
  await t.bridge.tick();
  assert.equal(t.store.db.prepare('SELECT status FROM inbox').get().status, 'running');
  t.codex.complete(thread, turn, [
    { phase: 'commentary', text: '我先查一下' },
    { phase: 'final_answer', text: '一共 3 个' },
  ]);
  await t.bridge.tick();
  assert.equal(t.channel.replies.at(-1).text, '一共 3 个');
  assert.equal(t.channel.replies.at(-1).messageId, 'om_1');
  const row = t.store.db.prepare('SELECT * FROM inbox').get();
  assert.equal(row.status, 'done');
  assert.deepEqual(t.channel.removed, [row.reaction_id]);
});

test('两条消息并进同一轮时，答复给后一条，前一条说明去向', async () => {
  const t = setup();
  await t.send('第一句');
  await t.send('第二句');
  const [thread] = t.codex.threads.keys();
  const turn = t.codex.consume(thread, 2);
  t.codex.complete(thread, turn, [{ phase: 'final_answer', text: '合并答复' }]);
  await t.bridge.tick();
  await t.bridge.tick();
  const byMessage = Object.fromEntries(t.channel.replies.map((r) => [r.messageId, r.text]));
  assert.match(byMessage.om_1, /「第二句」一起处理了/);
  assert.equal(byMessage.om_2, '合并答复');
});

test('失败的轮次如实告知', async () => {
  const t = setup();
  await t.send('跑一下');
  const [thread] = t.codex.threads.keys();
  const turn = t.codex.consume(thread);
  t.codex.complete(thread, turn, [], 'failed');
  await t.bridge.tick();
  await t.bridge.tick();
  assert.match(t.channel.replies.at(-1).text, /执行失败：模型出错/);
});

test('进行中的轮次不会被当成中断，后面开了新一轮才按中断处理', async () => {
  const t = setup();
  await t.send('长任务');
  const [thread] = t.codex.threads.keys();
  const turn = t.codex.consume(thread);
  t.codex.items.get(thread).push({ turnId: turn, item: { type: 'agentMessage', phase: 'commentary', text: '处理到一半' } });
  await t.bridge.tick();
  await t.bridge.tick();
  assert.equal(t.channel.replies.length, 0);
  assert.equal(t.store.db.prepare('SELECT status FROM inbox').get().status, 'running');
  t.codex.turns.get(thread).set('turn-later', { id: 'turn-later', status: 'completed', completedAt: 2 });
  await t.bridge.tick();
  await t.bridge.tick();
  assert.equal(t.channel.replies.at(-1).text, '这一轮被中断了，没有完成。');
});

test('回复失败后按退避重试，成功后不再重复', async () => {
  const t = setup();
  await t.send('问题');
  const [thread] = t.codex.threads.keys();
  const turn = t.codex.consume(thread);
  t.codex.complete(thread, turn, [{ phase: 'final_answer', text: '答案' }]);
  t.channel.failNext = 1;
  await t.bridge.tick();
  let row = t.store.db.prepare('SELECT * FROM inbox').get();
  assert.equal(row.status, 'replying');
  assert.equal(row.reply_attempts, 1);
  await t.bridge.tick();
  assert.equal(t.channel.replies.length, 0);
  t.advance(11_000);
  await t.bridge.tick();
  await t.bridge.tick();
  row = t.store.db.prepare('SELECT * FROM inbox').get();
  assert.equal(row.status, 'done');
  assert.equal(t.channel.replies.filter((r) => r.text === '答案').length, 1);
});

test('会话命令只在本项目里新建和切换', async () => {
  const t = setup();
  await t.send('/新会话 周报');
  assert.match(t.channel.replies.at(-1).text, /飞书 · 周报/);
  await t.send('/new 发布');
  await t.send('/会话');
  assert.match(t.channel.replies.at(-1).text, /1\. 飞书 · 周报\n2\. 飞书 · 发布（当前）/);
  await t.send('/切换 1');
  assert.match(t.channel.replies.at(-1).text, /已切换到「飞书 · 周报」/);
  await t.send('/返回');
  assert.match(t.channel.replies.at(-1).text, /已回到「飞书 · 发布」/);
  await t.send('/切换 9');
  assert.match(t.channel.replies.at(-1).text, /没有这个序号/);
  await t.send('/状态');
  assert.match(t.channel.replies.at(-1).text, /当前会话：飞书 · 发布/);
  await t.send('/乱写');
  assert.match(t.channel.replies.at(-1).text, /不认识的命令/);
  for (const thread of t.codex.threads.values()) assert.equal(thread.cwd, PROJECT);
  await t.send('写周报');
  const target = t.store.binding('feishu:cli_test:ou_me').thread_id;
  assert.equal(t.codex.queued.at(-1).threadId, target);
});

test('绑定的会话不在本项目时，改建新的入口会话', async () => {
  const t = setup();
  const other = await t.codex.createThread({ cwd: '/somewhere/else', title: 'x' });
  t.store.bind('feishu:cli_test:ou_me', other.id);
  await t.send('你好');
  assert.notEqual(t.codex.queued[0].threadId, other.id);
  assert.equal(t.codex.threads.get(t.codex.queued[0].threadId).cwd, PROJECT);
});

test('没有内容的消息静默忽略', async () => {
  const t = setup();
  await t.send('');
  assert.equal(t.channel.replies.length, 0);
  assert.equal(t.codex.queued.length, 0);
  assert.equal(t.store.db.prepare('SELECT status FROM inbox').get().status, 'ignored');
});

test('重启恢复：未进 Codex 的消息补投，已进的不重复', async () => {
  const t = setup();
  const thread = await t.codex.createThread({ cwd: PROJECT, title: '飞书 · 入口' });
  t.store.addSession({ chatKey: 'feishu:cli_test:ou_me', threadId: thread.id, title: '飞书 · 入口' });
  t.store.bind('feishu:cli_test:ou_me', thread.id);
  const a = t.store.insertInbound({ channel: 'feishu', messageId: 'om_a', chatKey: 'feishu:cli_test:ou_me', sender: 'ou_me', text: 'A' });
  const b = t.store.insertInbound({ channel: 'feishu', messageId: 'om_b', chatKey: 'feishu:cli_test:ou_me', sender: 'ou_me', text: 'B' });
  t.store.updateInbox(a.id, { status: 'delivering', thread_id: thread.id, client_id: 'cid-a', label: 'F-1' });
  t.store.updateInbox(b.id, { status: 'delivering', thread_id: thread.id, client_id: 'cid-b', label: 'F-2' });
  await t.codex.queueMessage({ threadId: thread.id, clientId: 'cid-a', text: 'A' });
  t.codex.queued.length = 0;
  await t.bridge.recover();
  assert.deepEqual(t.codex.queued.map((q) => q.clientId), ['cid-b']);
  assert.equal(t.store.getInbox(a.id).status, 'queued');
  assert.equal(t.store.getInbox(b.id).status, 'queued');
});

test('飞书消息解析', () => {
  const mentions = [{ key: '@_user_1', name: '张三' }];
  assert.equal(parseContent('text', JSON.stringify({ text: ' 问下 @_user_1 ' }), mentions).text, '问下 @张三');
  const post = { zh_cn: { title: '标题', content: [
    [{ tag: 'text', text: '第一行' }],
    [{ tag: 'a', text: '链接', href: 'https://x' }, { tag: 'img', image_key: 'img_1' }],
    [{ tag: 'code_block', language: 'js', text: 'a()' }],
  ] } };
  const parsed = parseContent('post', JSON.stringify(post));
  assert.equal(parsed.text, '标题\n第一行\n[链接](https://x)[图片 1]\n```js\na()\n```');
  assert.deepEqual(parsed.resources, [{ kind: 'image', key: 'img_1', name: null }]);
  assert.deepEqual(parseContent('image', '{"image_key":"img_2"}').resources, [{ kind: 'image', key: 'img_2', name: null }]);
  assert.deepEqual(parseContent('file', '{"file_key":"f_1","file_name":"报价.pdf"}').resources, [{ kind: 'file', key: 'f_1', name: '报价.pdf' }]);
  assert.equal(parseContent('merge_forward', '{"content":"Merged and Forwarded Message"}').merged, true);
  assert.match(parseContent('interactive', JSON.stringify({ title: '卡片标题', elements: [[{ tag: 'text', text: '正文' }]] })).text, /卡片标题\n正文/);
  assert.match(parseContent('vote', '{}').text, /暂不支持/);
  const event = normalizeEvent({
    app_id: 'cli_x',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_1' } },
    message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: '{"text":"hi"}', create_time: '1800000000000', parent_id: 'om_0' },
  });
  assert.deepEqual([event.appId, event.senderId, event.messageId, event.text, event.createTime, event.meta.parentId], ['cli_x', 'ou_1', 'om_1', 'hi', 1800000000000, 'om_0']);
});

test('发送格式：按需选 post，代码块单独成行，分段不拆坏代码块', () => {
  assert.equal(looksLikeMarkdown('普通的一句话'), false);
  assert.equal(looksLikeMarkdown('结论\n- 第一点'), true);
  assert.equal(looksLikeMarkdown('看 `config.json`'), true);
  assert.deepEqual(postRows('前面\n```sh\nls\n```\n后面').map((row) => row[0].text), ['前面', '```sh\nls\n```', '后面']);
  assert.equal(stripMarkdown('## 标题\n**粗体** 和 [链接](https://x)'), '标题\n粗体 和 链接 (https://x)');
  const code = `说明\n\`\`\`js\n${'x();\n'.repeat(30)}\`\`\`\n结尾`;
  const chunks = splitText(code, 60);
  assert.ok(chunks.length > 2);
  for (const chunk of chunks) assert.equal((chunk.match(/^```/gm) || []).length % 2, 0, chunk);
});

test('长答复分段，命令解析和答复挑选', () => {
  const long = `${'a'.repeat(3000)}\n${'b'.repeat(3000)}`;
  assert.deepEqual(splitText(long, 4500).map((c) => c.length), [3000, 3000]);
  assert.deepEqual(parseCommand('/切换 2'), { name: 'use', arg: '2' });
  assert.equal(parseCommand('普通消息'), null);
  assert.equal(pickAnswer({ status: 'completed' }, [{ type: 'agentMessage', phase: 'commentary', text: '中间' }]), '中间');
  assert.equal(pickAnswer({ status: 'interrupted' }, []), '这一轮被中断了，没有完成。');
});

test('发出超过 30 分钟才收到的消息不执行，并告知原因', async () => {
  const t = setup();
  t.advance(31 * 60_000);
  await t.send('重连后补推的旧消息', { createTime: 1_800_000_000_000 });
  assert.equal(t.codex.queued.length, 0);
  assert.equal(t.store.db.prepare('SELECT status FROM inbox').get().status, 'expired');
  assert.match(t.channel.replies[0].text, /超过 30 分钟才收到/);
  await t.send('新消息');
  assert.equal(t.codex.queued.length, 1);
});

test('图片、文件和引用整理进正文，图片另以 localImage 附上', async () => {
  const t = setup();
  t.channel.prepared = (row, meta) => ({
    text: row.text,
    quote: { from: 'bot', text: '上一条答复\n第二行' },
    attachments: [
      { kind: 'image', label: '图片 1', path: '/tmp/a.png' },
      { kind: 'file', label: '文件 1', name: '报价.pdf', path: '/tmp/b.pdf' },
      { kind: 'file', label: '文件 2', name: '大.zip', error: '文件超过 30 MB' },
    ],
  });
  await t.send('看看这个', { meta: { type: 'post', resources: [{ kind: 'image', key: 'k' }], parentId: 'om_0' } });
  const [queued] = t.codex.queued;
  assert.deepEqual(queued.images, ['/tmp/a.png']);
  assert.match(queued.text, /^看看这个\n\n（引用了Codex 之前的一条答复）\n> 上一条答复\n> 第二行\n\n（附件，已存到本机）\n- 图片 1：\/tmp\/a\.png\n- 文件 1「报价\.pdf」：\/tmp\/b\.pdf\n- 文件 2「大\.zip」下载失败：文件超过 30 MB$/);
  const row = t.store.db.prepare('SELECT * FROM inbox').get();
  assert.equal(row.images, JSON.stringify(['/tmp/a.png']));
  assert.equal(composeBody({ text: '', attachments: [{ kind: 'image', label: '图片 1', path: '/tmp/a.png' }] }), '（附件，已存到本机）\n- 图片 1：/tmp/a.png');
});

test('图片消息不会被当成命令，纯文字的 / 开头才是命令', async () => {
  const t = setup();
  await t.send('/状态', { meta: { type: 'post', resources: [{ kind: 'image', key: 'k' }] } });
  assert.equal(t.codex.queued.length, 1);
});

test('飞书按富文本发来、没有附件的 / 开头消息也当命令', async () => {
  const t = setup();
  await t.send('/状态', { meta: { type: 'post', resources: [] } });
  assert.equal(t.codex.queued.length, 0);
  assert.match(t.channel.replies.at(-1).text, /^当前会话/);
});

test('失败的轮次在答复后换成失败表情，处理中表情没移除时不叠加', async () => {
  const t = setup();
  await t.send('会失败');
  const [thread] = t.codex.threads.keys();
  const turn = t.codex.consume(thread);
  t.codex.complete(thread, turn, [], 'failed');
  await t.bridge.tick();
  await t.bridge.tick();
  assert.deepEqual(t.channel.failedMarks, ['om_1']);
  assert.equal(t.channel.replies.at(-1).chatId, 'oc_1');

  t.channel.removeWorks = false;
  await t.send('又失败');
  const turn2 = t.codex.consume(thread);
  t.codex.complete(thread, turn2, [], 'failed');
  await t.bridge.tick();
  await t.bridge.tick();
  assert.deepEqual(t.channel.failedMarks, ['om_1']);
});

test('成功的轮次不加失败表情', async () => {
  const t = setup();
  await t.send('正常');
  const [thread] = t.codex.threads.keys();
  const turn = t.codex.consume(thread);
  t.codex.complete(thread, turn, [{ phase: 'final_answer', text: '好了' }]);
  await t.bridge.tick();
  await t.bridge.tick();
  assert.equal(t.channel.failedMarks.length, 0);
});

test('转给 Codex 失败时隔一会儿重投，连续 3 次失败才告知', async () => {
  const t = setup();
  t.codex.failQueue = 1;
  await t.send('第一次排队会失败');
  let row = t.store.db.prepare('SELECT * FROM inbox').get();
  assert.equal(row.status, 'delivering');
  assert.equal(row.deliver_attempts, 1);
  t.advance(21_000);
  await t.bridge.tick();
  assert.equal(t.codex.queued.length, 1);
  assert.equal(t.store.getInbox(row.id).status, 'queued');

  t.codex.failQueue = 3;
  await t.send('一直失败');
  for (let i = 0; i < 3; i += 1) {
    t.advance(61_000);
    await t.bridge.tick();
  }
  row = t.store.db.prepare("SELECT * FROM inbox WHERE message_id = 'om_2'").get();
  assert.equal(row.status, 'failed');
  assert.ok(t.channel.replies.some((r) => r.messageId === 'om_2' && /没能把这条消息转给 Codex/.test(r.text)));
  assert.deepEqual(t.channel.failedMarks, ['om_2']);
});

test('机器人自己发的消息不处理', async () => {
  const t = setup();
  t.channel.botOpenId = 'ou_bot';
  await t.send('回声', { senderId: 'ou_bot' });
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM inbox').get().n, 0);
});

test('同一飞书应用只允许一个桥接进程，进程不在了可以接管', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxim-lock-'));
  const first = acquireLock(dir, 'feishu-cli_x');
  assert.equal(first.ok, true);
  first.release();
  fs.writeFileSync(path.join(dir, 'feishu-cli_x.lock'), '999999\n');
  const stale = acquireLock(dir, 'feishu-cli_x');
  assert.equal(stale.ok, true);
  stale.release();
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)', 'codex-im-lock-test']);
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    fs.writeFileSync(path.join(dir, 'feishu-cli_x.lock'), `${other.pid}\n`);
    const held = acquireLock(dir, 'feishu-cli_x');
    assert.deepEqual(held, { ok: false, holder: other.pid });
  } finally {
    other.kill();
  }
});

function fakeFeishu(behavior) {
  const channel = new FeishuChannel({ appId: 'cli_test', appSecret: 'x', log: null });
  const calls = [];
  channel.client = {
    im: {
      message: {
        reply: async (req) => { calls.push({ api: 'reply', ...req }); return behavior('reply', req, calls); },
        create: async (req) => { calls.push({ api: 'create', ...req }); return behavior('create', req, calls); },
      },
      messageReaction: {
        create: async () => ({ code: 0, data: { reaction_id: 'r1' } }),
        delete: async () => { calls.push({ api: 'unreact' }); return { code: 0 }; },
      },
    },
  };
  return { channel, calls };
}

test('飞书发送：纯文字发 text，markdown 发 post，post 被拒退回纯文本', async () => {
  let { channel, calls } = fakeFeishu(() => ({ code: 0 }));
  await channel.reply('om_1', '好的，已经处理完了', 'u1', { chatId: 'oc_1' });
  assert.equal(calls[0].data.msg_type, 'text');
  await channel.reply('om_1', '结论\n- 第一点', 'u2', { chatId: 'oc_1' });
  assert.equal(calls[1].data.msg_type, 'post');

  ({ channel, calls } = fakeFeishu((api, req) => (req.data.msg_type === 'post'
    ? { code: 230001, msg: 'content format of the post type is incorrect' } : { code: 0 })));
  await channel.reply('om_1', '**加粗**', 'u3', { chatId: 'oc_1' });
  assert.deepEqual(calls.map((c) => c.data.msg_type), ['post', 'text']);
  assert.equal(JSON.parse(calls[1].data.content).text, '加粗');
});

test('飞书发送：原消息撤回后改发到聊天里，之后不再碰原消息', async () => {
  const { channel, calls } = fakeFeishu((api) => (api === 'reply' ? { code: 230011, msg: 'message recalled' } : { code: 0 }));
  await channel.reply('om_gone', '答复', 'u4', { chatId: 'oc_1' });
  assert.deepEqual(calls.map((c) => c.api), ['reply', 'create']);
  assert.equal(calls[1].data.receive_id, 'oc_1');
  assert.equal(calls[1].params.receive_id_type, 'chat_id');
  assert.equal(await channel.removeReaction('om_gone', 'r1'), true);
  assert.equal(await channel.markFailed('om_gone'), null);
  assert.equal(calls.filter((c) => c.api === 'unreact').length, 0);
  // HTTP 400 时 SDK 抛出的错误里也能读到错误码。
  const thrown = fakeFeishu((api) => {
    if (api === 'reply') throw Object.assign(new Error('Request failed with status code 400'), { response: { data: { code: 231003, msg: 'deleted' } } });
    return { code: 0 };
  });
  await thrown.channel.reply('om_x', '答复', 'u5', { chatId: 'oc_1' });
  assert.deepEqual(thrown.calls.map((c) => c.api), ['reply', 'create']);
});

test('旧数据库升级时补上新列，已有数据不丢', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxim-db-'));
  const file = path.join(dir, 'old.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, message_id TEXT NOT NULL, chat_key TEXT NOT NULL,
    sender TEXT NOT NULL, chat_id TEXT, text TEXT, label TEXT, status TEXT NOT NULL, thread_id TEXT, client_id TEXT, turn_id TEXT, answer TEXT,
    reaction_id TEXT, wake_count INTEGER NOT NULL DEFAULT 0, last_wake_at INTEGER, notice_sent INTEGER NOT NULL DEFAULT 0,
    reply_attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER, error TEXT, created_at INTEGER NOT NULL, queued_at INTEGER,
    updated_at INTEGER NOT NULL, UNIQUE (channel, message_id));
    INSERT INTO inbox (channel, message_id, chat_key, sender, text, status, created_at, updated_at) VALUES ('feishu', 'om_old', 'k', 's', '旧消息', 'done', 1, 1);`);
  old.close();
  const store = new Store(file);
  const columns = store.db.prepare('PRAGMA table_info(inbox)').all().map((c) => c.name);
  for (const name of ['meta', 'body', 'images', 'outcome', 'deliver_attempts']) assert.ok(columns.includes(name), name);
  assert.equal(store.db.prepare("SELECT text FROM inbox WHERE message_id = 'om_old'").get().text, '旧消息');
  store.close();
});

test('飞书会推送的表情、已读、撤回等事件都有处理，SDK 不再报 no handle', async () => {
  const received = [];
  const channel = new FeishuChannel({ appId: 'cli_test', appSecret: 'x', log: null, onMessage: (event) => received.push(event) });
  const dispatcher = channel.buildDispatcher();
  const warnings = [];
  dispatcher.logger = { warn: (...args) => warnings.push(args.join(' ')), info() {}, debug() {}, error() {}, trace() {} };
  const envelope = (type, event) => ({ schema: '2.0', header: { event_id: `e-${type}`, event_type: type, app_id: 'cli_test' }, event });
  for (const type of ['im.message.reaction.created_v1', 'im.message.reaction.deleted_v1', 'im.message.message_read_v1',
    'im.message.recalled_v1', 'im.chat.access_event.bot_p2p_chat_entered_v1']) {
    const result = await dispatcher.invoke(envelope(type, { message_id: 'om_1' }));
    assert.doesNotMatch(String(result ?? ''), /no .* handle/, type);
  }
  await dispatcher.invoke(envelope('im.message.receive_v1', {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_1' } },
    message: { message_id: 'om_2', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: '{"text":"hi"}' },
  }));
  assert.equal(received[0]?.text, 'hi');
  const unknown = await dispatcher.invoke(envelope('im.made.up_v1', {}));
  assert.match(String(unknown), /no im.made.up_v1/);
  assert.equal(warnings.filter((w) => !/im.made.up_v1/.test(w)).length, 0, warnings.join('\n'));
});

test('合并转发展开成逐条记录，引用的消息附上内容', async () => {
  const channel = new FeishuChannel({ appId: 'cli_test', appSecret: 'x', log: null });
  const messages = {
    om_fwd: [
      { message_id: 'om_fwd', msg_type: 'merge_forward', body: { content: '{}' } },
      { message_id: 'c1', msg_type: 'text', body: { content: '{"text":"第一条"}' }, sender: { sender_type: 'user' }, create_time: '1800000000000' },
      { message_id: 'c2', upper_message_id: 'om_fwd', msg_type: 'image', body: { content: '{"image_key":"i"}' }, sender: { sender_type: 'app' } },
      { message_id: 'c3', upper_message_id: 'nested', msg_type: 'text', body: { content: '{"text":"更深一层"}' } },
    ],
    om_parent: [{ message_id: 'om_parent', msg_type: 'text', body: { content: '{"text":"之前的答复"}' }, sender: { sender_type: 'app', id: 'cli_test' } }],
  };
  channel.client = { im: { message: { get: async ({ path: p }) => ({ code: 0, data: { items: messages[p.message_id] } }) } } };
  const result = await channel.prepare({ message_id: 'om_fwd', text: '' }, { merged: true, parentId: 'om_parent', resources: [] });
  assert.match(result.text, /^\[合并转发的聊天记录\]\n- .*用户：第一条\n- .*机器人：\[图片，合并转发里的附件无法下载\]$/);
  assert.doesNotMatch(result.text, /更深一层/);
  assert.deepEqual(result.quote, { from: 'bot', text: '之前的答复' });
});

test('附件下载到附件目录，超过 30 MB 的不保存', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxim-media-'));
  const channel = new FeishuChannel({ appId: 'cli_test', appSecret: 'x', log: null, mediaDir: dir });
  let big = false;
  channel.client = { im: { messageResource: { get: async () => ({
    headers: big ? { 'content-length': String(31 * 1024 * 1024) } : { 'content-type': 'image/jpeg' },
    getReadableStream: () => Readable.from([Buffer.from('abc')]),
  }) } } };
  const file = await channel.download('om_1', { kind: 'image', key: 'img_1' });
  assert.ok(file.startsWith(dir) && file.endsWith('.jpg'), file);
  assert.equal(fs.readFileSync(file, 'utf8'), 'abc');
  const named = await channel.download('om_1', { kind: 'file', key: 'f_1', name: '../报价.pdf' }, 1);
  assert.equal(path.basename(named), 'om_1-2-_报价.pdf');
  big = true;
  await assert.rejects(channel.download('om_2', { kind: 'file', key: 'f_2' }), /超过 30 MB/);
});

// 飞书手机端先发图片、再补文字的场景。
function imageSetup() {
  const t = setup();
  let n = 0;
  t.channel.prepared = (row, meta) => ({
    text: row.text,
    quote: null,
    attachments: (meta.resources || []).map((r, i) => ({ kind: r.kind, label: `${r.kind === 'image' ? '图片' : '文件'} ${i + 1}`, path: `/tmp/${row.message_id}-${++n}` })),
  });
  t.image = (extra = {}) => t.send('', { meta: { type: 'image', resources: [{ kind: 'image', key: 'img' }] }, ...extra });
  return t;
}

test('图片后 10 秒内来了文字，立刻一起转给 Codex，后面的文字照常立即转', async () => {
  const t = imageSetup();
  await t.image();
  assert.equal(t.codex.queued.length, 0);
  t.advance(5_000);
  await t.send('右上角那个数字是多少');
  assert.equal(t.codex.queued.length, 1);
  const [queued] = t.codex.queued;
  assert.equal(queued.text, '右上角那个数字是多少\n\n（附件，已存到本机）\n- 图片 1：/tmp/om_1-1');
  assert.deepEqual(queued.images, ['/tmp/om_1-1']);
  const rows = t.store.db.prepare('SELECT * FROM inbox ORDER BY id').all();
  assert.deepEqual(rows.map((r) => r.status), ['merged', 'queued']);
  assert.deepEqual(t.channel.removed, ['reaction-om_1']);
  t.advance(2_000);
  await t.send('再补一句');
  assert.equal(t.codex.queued.length, 2);
  assert.equal(t.codex.queued[1].text, '再补一句');
  const [thread] = t.codex.threads.keys();
  const turn = t.codex.consume(thread);
  t.codex.complete(thread, turn, [{ phase: 'final_answer', text: '是 42' }]);
  await t.bridge.tick();
  await t.bridge.tick();
  assert.deepEqual(t.channel.replies.map((r) => [r.messageId, r.text]), [['om_2', '是 42']]);
});

test('只发图片、10 秒没等到文字，就单独转给 Codex，正文不写“没有文字”', async () => {
  const t = imageSetup();
  await t.image();
  t.advance(9_000);
  await t.bridge.tick();
  assert.equal(t.codex.queued.length, 0);
  t.advance(1_000);
  await t.bridge.tick();
  assert.equal(t.codex.queued[0].text, '（附件，已存到本机）\n- 图片 1：/tmp/om_1-1');
});

test('连发两张图再发文字，图片按顺序编号；纯文字和文件不等', async () => {
  const t = imageSetup();
  await t.send('普通一句');
  await t.send('', { meta: { type: 'file', resources: [{ kind: 'file', key: 'f' }] } });
  assert.equal(t.codex.queued.length, 2);
  await t.image();
  t.advance(8_000);
  await t.image();
  t.advance(8_000);
  await t.bridge.tick();
  assert.equal(t.codex.queued.length, 2);
  await t.send('对比这两张');
  assert.equal(t.codex.queued.length, 3);
  assert.match(t.codex.queued[2].text, /^对比这两张\n\n（附件，已存到本机）\n- 图片 1：\/tmp\/om_3-\d\n- 图片 2：\/tmp\/om_4-\d$/);
});

test('收着图片时发命令，先把图片转出去再执行命令', async () => {
  const t = imageSetup();
  await t.image();
  await t.send('/新会话 另一件事');
  assert.equal(t.codex.queued.length, 1);
  const sessions = t.store.sessions('feishu:cli_test:ou_me');
  assert.equal(t.codex.queued[0].threadId, sessions[0].thread_id);
  assert.match(t.channel.replies.at(-1).text, /飞书 · 另一件事/);
});

test('富文本里只有图片占位、没有真正的文字时，也等后面的文字', async () => {
  const t = imageSetup();
  await t.send('[图片 1]', { meta: { type: 'post', resources: [{ kind: 'image', key: 'img' }] } });
  assert.equal(t.store.db.prepare('SELECT status FROM inbox').get().status, 'held');
  const combined = combineParts([
    { text: '[图片 1]', attachments: [{ kind: 'image', label: '图片 1', path: '/a' }] },
    { text: '再看 [图片 1]', attachments: [{ kind: 'image', label: '图片 1', path: '/b' }] },
  ]);
  assert.equal(combined.text, '[图片 1]\n再看 [图片 2]');
  assert.deepEqual(combined.attachments.map((a) => a.label), ['图片 1', '图片 2']);
});

// ---- Codex 正在处理时插话 ----

function steerSetup() {
  const steerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-im-steer-'));
  const t = setup({ steerDir });
  return { ...t, steerDir };
}

async function startFirstTurn(t, text = '先跑一下测试') {
  await t.send(text);
  const [thread] = t.codex.threads.keys();
  const turn = t.codex.consume(thread, 1);
  await t.bridge.tick();
  assert.equal(t.store.db.prepare(`SELECT status FROM inbox WHERE message_id = 'om_1'`).get().status, 'running');
  return { thread, turn };
}

test('Codex 正在处理时来的消息等着插进当前这一轮，不进排队', async () => {
  const t = steerSetup();
  const { thread, turn } = await startFirstTurn(t);
  await t.send('顺便把日志也看一下');
  const row = t.store.db.prepare(`SELECT * FROM inbox WHERE message_id = 'om_2'`).get();
  assert.equal(row.status, 'steer');
  assert.equal(row.turn_id, turn);
  assert.equal(row.reaction_id, 'reaction-om_2');
  assert.equal(t.codex.queued.length, 1);
  assert.ok(fs.existsSync(path.join(t.steerDir, thread)));
});

test('工具调用后插入：答复一并回应，回到新消息下面，前一条只去掉表情', async () => {
  const t = steerSetup();
  const { thread, turn } = await startFirstTurn(t);
  await t.send('顺便把日志也看一下');
  assert.equal(t.store.claimSteer({ threadId: thread, turnId: 'turn-other', via: 'postToolUse' }).length, 0);
  const claimed = t.store.claimSteer({ threadId: thread, turnId: turn, via: 'postToolUse' });
  assert.equal(claimed.length, 1);
  const output = steerOutput('PostToolUse', claimed, null);
  assert.match(output.hookSpecificOutput.additionalContext, /顺便把日志也看一下/);
  assert.doesNotMatch(output.hookSpecificOutput.additionalContext, /view_image/);
  const withImage = steerOutput('PostToolUse', [{ body: '看这张图', images: '["/tmp/a.png"]' }], null);
  assert.match(withImage.hookSpecificOutput.additionalContext, /view_image/);
  t.codex.complete(thread, turn, [{ phase: 'final_answer', text: '测试和日志都看了' }]);
  await t.bridge.tick();
  assert.deepEqual(t.channel.replies.map((r) => [r.messageId, r.text]), [['om_2', '测试和日志都看了']]);
  assert.ok(t.channel.removed.includes('reaction-om_1'));
  assert.ok(t.channel.removed.includes('reaction-om_2'));
  assert.equal(t.store.db.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE status = 'done'`).get().n, 2);
});

test('这一轮将要结束时插入：先把已写好的答复发给前一条，最后的答复给新消息', async () => {
  const t = steerSetup();
  const { thread, turn } = await startFirstTurn(t);
  await t.send('再问一句');
  const claimed = t.store.claimSteer({ threadId: thread, turnId: turn, via: 'stop', prior: '第一段答复' });
  assert.match(steerOutput('Stop', claimed, '第一段答复').reason, /已经发到手机上了[\s\S]*再问一句/);
  await t.bridge.tick();
  assert.deepEqual(t.channel.replies.map((r) => [r.messageId, r.text]), [['om_1', '第一段答复']]);
  t.codex.complete(thread, turn, [{ phase: 'final_answer', text: '第一段答复' }, { phase: 'final_answer', text: '第二段答复' }]);
  await t.bridge.tick();
  assert.deepEqual(t.channel.replies.map((r) => [r.messageId, r.text]), [['om_1', '第一段答复'], ['om_2', '第二段答复']]);
});

test('这一轮结束前没被插入的消息，收回来照常排队', async () => {
  const t = steerSetup();
  const { thread, turn } = await startFirstTurn(t);
  await t.send('再问一句');
  t.codex.complete(thread, turn, [{ phase: 'final_answer', text: '第一条的答复' }]);
  await t.bridge.tick();
  assert.equal(t.channel.replies[0].text, '第一条的答复');
  const row = t.store.db.prepare(`SELECT * FROM inbox WHERE message_id = 'om_2'`).get();
  assert.equal(row.status, 'queued');
  assert.equal(row.turn_id, null);
  assert.equal(t.codex.queued.at(-1).text, '再问一句');
  assert.ok(!fs.existsSync(path.join(t.steerDir, thread)));
  // 收回之后钩子再来认领也拿不到。
  assert.equal(t.store.claimSteer({ threadId: thread, turnId: turn, via: 'stop', prior: 'x' }).length, 0);
});

test('前面还有排队的消息时不插话，没配置插话目录时也不插话', async () => {
  const t = steerSetup();
  const { thread } = await startFirstTurn(t);
  await t.send('第二条');
  const second = t.store.db.prepare(`SELECT * FROM inbox WHERE message_id = 'om_2'`).get();
  t.store.updateInbox(second.id, { status: 'queued', turn_id: null });
  await t.send('第三条');
  assert.equal(t.store.db.prepare(`SELECT status FROM inbox WHERE message_id = 'om_3'`).get().status, 'queued');
  void thread;

  const plain = setup();
  await plain.send('第一条');
  const [plainThread] = plain.codex.threads.keys();
  plain.codex.consume(plainThread, 1);
  await plain.bridge.tick();
  await plain.send('第二条');
  assert.equal(plain.store.db.prepare(`SELECT status FROM inbox WHERE message_id = 'om_2'`).get().status, 'queued');
});

function runHook(stateDir, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'bin', 'codex-im-hook.mjs')], {
      env: { ...process.env, CODEX_IM_STATE_DIR: stateDir, CODEX_IM_LOG_DIR: path.join(stateDir, 'logs') },
    });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', reject);
    child.on('close', () => resolve(out));
    child.stdin.end(JSON.stringify(input));
  });
}

test('钩子脚本：只认领对应会话和轮次的消息，不相关的会话直接退出', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-im-hook-'));
  const store = new Store(path.join(stateDir, 'bridge.sqlite'));
  const threadId = '00000000-0000-7000-8000-000000000001';
  const row = store.insertInbound({ channel: 'feishu', messageId: 'om_h', chatKey: 'k', sender: 'ou', text: '补充一句' });
  store.updateInbox(row.id, { status: 'steer', thread_id: threadId, turn_id: 'turn-a', body: '补充一句' });
  store.close();
  fs.mkdirSync(path.join(stateDir, 'steer'));
  fs.writeFileSync(path.join(stateDir, 'steer', threadId), '1');

  const other = await runHook(stateDir, { hook_event_name: 'PostToolUse', session_id: '00000000-0000-7000-8000-000000000002', turn_id: 'turn-a' });
  assert.equal(other, '');
  const subagent = await runHook(stateDir, { hook_event_name: 'PostToolUse', session_id: threadId, turn_id: 'turn-a', agent_id: 'sub' });
  assert.equal(subagent, '');
  const wrongTurn = await runHook(stateDir, { hook_event_name: 'PostToolUse', session_id: threadId, turn_id: 'turn-b' });
  assert.equal(wrongTurn, '');
  const out = JSON.parse(await runHook(stateDir, { hook_event_name: 'PostToolUse', session_id: threadId, turn_id: 'turn-a' }));
  assert.match(out.hookSpecificOutput.additionalContext, /补充一句/);
  assert.ok(!fs.existsSync(path.join(stateDir, 'steer', threadId)));
  const check = new DatabaseSync(path.join(stateDir, 'bridge.sqlite'));
  const after = check.prepare('SELECT * FROM inbox WHERE id = ?').get(row.id);
  check.close();
  assert.equal(after.status, 'running');
  assert.equal(after.steer_via, 'postToolUse');
});

// ---- /停止 ----

test('/停止：标记正在运行的一轮，取消等着插入和收着的消息，新消息改为排队', async () => {
  const t = steerSetup();
  const { thread, turn } = await startFirstTurn(t);
  await t.send('顺便看下日志');
  assert.equal(t.store.db.prepare(`SELECT status FROM inbox WHERE message_id = 'om_2'`).get().status, 'steer');
  await t.send('/停止');
  assert.equal(stopTarget(t.steerDir, thread), turn);
  assert.match(t.channel.replies.at(-1).text, /做完手头这一步就会停下[\s\S]*取消了 1 条/);
  assert.equal(t.store.db.prepare(`SELECT status FROM inbox WHERE message_id = 'om_2'`).get().status, 'cancelled');
  assert.ok(t.channel.removed.includes('reaction-om_2'));
  assert.ok(!fs.existsSync(path.join(t.steerDir, thread)));
  // 要求停止后再发的消息不插进这一轮，排队等下一轮。
  await t.send('停下之后做这个');
  assert.equal(t.store.db.prepare(`SELECT status FROM inbox WHERE message_id = 'om_4'`).get().status, 'queued');
});

test('/停止：停止要求送到后发回 Codex 的说明，这一轮先做完了就照常给答复并注明', async () => {
  const t = steerSetup();
  const { thread, turn } = await startFirstTurn(t);
  await t.send('/停');
  t.store.setKv(`stopped:${turn}`, '1');
  t.codex.complete(thread, turn, [{ phase: 'commentary', text: '正在跑第 2 次' }, { phase: 'final_answer', text: '已停下，跑完了第 2 次。' }]);
  await t.bridge.tick();
  const reply = t.channel.replies.find((r) => r.messageId === 'om_1');
  assert.equal(reply.text, '已停下，跑完了第 2 次。');
  assert.equal(stopTarget(t.steerDir, thread), null);
  assert.equal(t.store.getKv(`stopped:${turn}`), null);
  assert.deepEqual(t.channel.failedMarks, []);

  await t.send('下一件事');
  const next = t.codex.consume(thread, 1);
  await t.bridge.tick();
  await t.send('/stop');
  t.codex.complete(thread, next, [{ phase: 'final_answer', text: '已经做完了' }]);
  await t.bridge.tick();
  assert.equal(t.channel.replies.find((r) => r.messageId === 'om_3').text, '这一轮在停下之前已经做完了。\n\n已经做完了');
});

test('/停止：没在处理时取消排队的消息，什么都没有时如实说明', async () => {
  const t = steerSetup();
  await t.send('第一条');
  const [thread] = t.codex.threads.keys();
  t.codex.removeQueued = async (threadId, clientIds) => {
    const queue = t.codex.queues.get(threadId);
    const removed = new Set(queue.filter((q) => clientIds.includes(q.clientId)).map((q) => q.clientId));
    t.codex.queues.set(threadId, queue.filter((q) => !removed.has(q.clientId)));
    return removed;
  };
  await t.send('/停止');
  assert.equal(t.channel.replies.at(-1).text, '已取消 1 条还没开始处理的消息。');
  assert.equal(t.codex.queues.get(thread).length, 0);
  assert.equal(t.store.db.prepare(`SELECT status FROM inbox WHERE message_id = 'om_1'`).get().status, 'cancelled');
  await t.send('/停止');
  assert.equal(t.channel.replies.at(-1).text, '现在没有正在处理或排队的消息。');
});

test('/停止：收着等文字的图片一并取消，不转给 Codex', async () => {
  const t = steerSetup();
  await t.send('', { meta: { type: 'image', resources: [{ kind: 'image', key: 'img_1' }] } });
  await t.send('/停止');
  assert.equal(t.store.db.prepare(`SELECT status FROM inbox WHERE message_id = 'om_1'`).get().status, 'cancelled');
  assert.equal(t.codex.queued.length, 0);
  assert.equal(t.channel.replies.at(-1).text, '已取消 1 条还没开始处理的消息。');
});

test('钩子脚本：要求停止的那一轮，工具调用后让 Codex 停下，将要结束时不再插入', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-im-hook-'));
  const threadId = '00000000-0000-7000-8000-000000000003';
  const store = new Store(path.join(stateDir, 'bridge.sqlite'));
  const row = store.insertInbound({ channel: 'feishu', messageId: 'om_s', chatKey: 'k', sender: 'ou', text: '补充' });
  store.updateInbox(row.id, { status: 'steer', thread_id: threadId, turn_id: 'turn-a', body: '补充' });
  store.close();
  fs.mkdirSync(path.join(stateDir, 'steer'));
  fs.writeFileSync(path.join(stateDir, 'steer', threadId), '1');
  fs.writeFileSync(path.join(stateDir, 'steer', `${threadId}.stop`), 'turn-a');
  const out = JSON.parse(await runHook(stateDir, { hook_event_name: 'PostToolUse', session_id: threadId, turn_id: 'turn-a' }));
  assert.equal(out.hookSpecificOutput.additionalContext, STOP_INSTRUCTION);
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /补充/);
  assert.equal(await runHook(stateDir, { hook_event_name: 'Stop', session_id: threadId, turn_id: 'turn-a' }), '');
  const check = new DatabaseSync(path.join(stateDir, 'bridge.sqlite'));
  assert.ok(check.prepare(`SELECT value FROM kv WHERE key = 'stopped:turn-a'`).get());
  assert.equal(check.prepare('SELECT status FROM inbox WHERE id = ?').get(row.id).status, 'steer');
  check.close();
  // 别的轮次不受影响。
  const other = JSON.parse(await runHook(stateDir, { hook_event_name: 'PostToolUse', session_id: threadId, turn_id: 'turn-b' }) || 'null');
  assert.equal(other, null);
});

test('/状态 显示正在处理和等着处理的条数', async () => {
  const t = steerSetup();
  await startFirstTurn(t);
  t.advance(3 * 60 * 1000);
  await t.send('补充一句');
  await t.send('/状态');
  assert.match(t.channel.replies.at(-1).text, /正在处理：1 条，已经 3 分钟\n等着处理：1 条/);
});

// ---- 整理本机数据 ----

test('整理：删掉 30 天前处理完的记录和附件，日志超过上限时轮转', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-im-house-'));
  const old = Date.now() - 31 * 24 * 3600 * 1000;
  let clock = old;
  const store = new Store(':memory:', () => clock);
  const done = store.insertInbound({ channel: 'feishu', messageId: 'om_old', chatKey: 'k', sender: 'ou', text: '旧' });
  store.updateInbox(done.id, { status: 'done' });
  const stuck = store.insertInbound({ channel: 'feishu', messageId: 'om_run', chatKey: 'k', sender: 'ou', text: '还在跑' });
  store.updateInbox(stuck.id, { status: 'running' });
  clock = Date.now();
  const fresh = store.insertInbound({ channel: 'feishu', messageId: 'om_new', chatKey: 'k', sender: 'ou', text: '新' });
  store.updateInbox(fresh.id, { status: 'done' });

  const media = path.join(dir, 'media');
  fs.mkdirSync(path.join(media, 'old-day'), { recursive: true });
  fs.mkdirSync(path.join(media, 'new-day'), { recursive: true });
  fs.writeFileSync(path.join(media, 'old-day', 'a.jpg'), 'x');
  fs.utimesSync(path.join(media, 'old-day', 'a.jpg'), old / 1000, old / 1000);
  fs.writeFileSync(path.join(media, 'new-day', 'b.jpg'), 'x');
  const steer = path.join(dir, 'steer');
  fs.mkdirSync(steer);
  fs.writeFileSync(path.join(steer, 'x.stop'), 'turn');
  fs.utimesSync(path.join(steer, 'x.stop'), old / 1000, old / 1000);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'daemon.log'), 'a'.repeat(LOG_MAX_BYTES + 1));
  fs.writeFileSync(path.join(logs, 'hook.log'), 'small', { mode: 0o644 });

  const result = housekeep({ store, mediaDir: media, steerDir: steer, logDir: logs });
  assert.deepEqual({ ...result, rotated: result.rotated }, { records: 1, media: 1, stopMarkers: 1, rotated: ['daemon.log'] });
  assert.deepEqual(store.db.prepare('SELECT message_id FROM inbox ORDER BY id').all().map((r) => r.message_id), ['om_run', 'om_new']);
  assert.ok(!fs.existsSync(path.join(media, 'old-day')));
  assert.ok(fs.existsSync(path.join(media, 'new-day', 'b.jpg')));
  assert.equal(fs.statSync(path.join(logs, 'daemon.log')).size, 0);
  assert.equal(fs.statSync(path.join(logs, 'daemon.log.1')).size, LOG_MAX_BYTES + 1);
  assert.equal(fs.statSync(path.join(logs, 'hook.log')).mode & 0o777, 0o600);
});

// ---- 后台任务 ----

async function startEntryTurn(t) {
  await t.send('帮我把周报脚本写出来');
  const [entry] = t.codex.threads.keys();
  const turn = t.codex.consume(entry, 1);
  await t.bridge.tick();
  return { entry, turn, origin: t.bridge.originOf(entry) };
}

test('后台任务：新开会话做事，做完后结果回到发起任务的那条手机消息下面', async () => {
  const t = setup();
  const { entry, turn, origin } = await startEntryTurn(t);
  assert.equal(origin.message_id, 'om_1');
  const result = await t.bridge.startTask({ origin, text: '写周报脚本，做完先给结论', title: '周报脚本', cwd: '/tmp/work/weekly' });
  const worker = t.codex.threads.get(result.threadId);
  assert.deepEqual([worker.cwd, worker.name], ['/tmp/work/weekly', '周报脚本']);
  assert.equal(t.codex.queued.at(-1).text, '写周报脚本，做完先给结论');
  assert.ok(t.codex.wakes.includes(result.threadId));
  // 入口这一轮先答复“已派出”，照常回到原消息下面。
  t.codex.complete(entry, turn, [{ phase: 'final_answer', text: '已开新会话处理，做完告诉你' }]);
  await t.bridge.tick();
  assert.deepEqual(t.channel.replies.map((r) => r.text), ['已开新会话处理，做完告诉你']);
  // 后台任务做完，结果也回到 om_1 下面，不动表情。
  const removedBefore = t.channel.removed.length;
  const workTurn = t.codex.consume(result.threadId, 1);
  await t.bridge.tick();
  t.codex.complete(result.threadId, workTurn, [{ phase: 'final_answer', text: '脚本写好了，在 weekly.py' }]);
  await t.bridge.tick();
  assert.deepEqual(t.channel.replies.at(-1), { messageId: 'om_1', text: '「周报脚本」做完了。\n\n脚本写好了，在 weekly.py', uuid: `cxim-${result.row.id}-a`, chatId: 'oc_1' });
  assert.equal(t.channel.removed.length, removedBefore);
  assert.equal(t.store.getInbox(result.row.id).status, 'done');
});

test('后台任务：交给已有会话用它的名字，不能交给手机入口会话；失败和过长的结果如实转述', async () => {
  const t = setup();
  const { entry, origin } = await startEntryTurn(t);
  await assert.rejects(t.bridge.startTask({ origin, text: '继续', threadId: entry }), /手机入口会话/);
  const existing = await t.codex.createThread({ cwd: '/tmp/proj', title: '发布流程' });
  const result = await t.bridge.startTask({ origin, text: '接着跑测试', threadId: existing.id });
  assert.equal(result.title, '发布流程');
  const workTurn = t.codex.consume(existing.id, 1);
  await t.bridge.tick();
  t.codex.complete(existing.id, workTurn, [], 'failed');
  await t.bridge.tick();
  assert.equal(t.channel.replies.at(-1).text, '「发布流程」没有做完。\n\n这一轮执行失败：模型出错');
  assert.deepEqual(t.channel.failedMarks, []);

  const long = taskAnswer('长文', `${'第一段'.repeat(800)}\n\n${'第二段'.repeat(1000)}`, false);
  assert.ok(long.length <= TASK_ANSWER_MAX + 50);
  assert.match(long, /^「长文」做完了。[\s\S]*完整内容在桌面会话「长文」里。$/);
  assert.doesNotMatch(long, /第二段/);
});

test('后台任务：/状态 单独列出，/停止 不取消它，排队太久的提示写明是哪个任务', async () => {
  const t = steerSetup();
  const { origin } = await startEntryTurn(t);
  const result = await t.bridge.startTask({ origin, text: '整理照片', title: '整理照片', cwd: '/tmp/photos' });
  await t.send('/状态');
  assert.match(t.channel.replies.at(-1).text, /正在处理：1 条[\s\S]*等着处理：0 条\n后台任务：「整理照片」还没做完/);
  await t.send('/停止');
  assert.equal(t.store.getInbox(result.row.id).status, 'queued');
  t.advance(2 * 60 * 1000);
  await t.bridge.tick();
  assert.ok(t.channel.replies.some((r) => r.messageId === 'om_1' && r.text === '「整理照片」还在排队，桌面上的 Codex 还没开始处理。开始后会照常回复。'));
});

import { stageParagraph } from '../src/feishu-stream.mjs';

async function streamingFixture() {
  const t = steerSetup();
  t.codex.latestFinal = async (thread, turn) => (await t.codex.turnItems(thread, turn))
    .findLast(i => i.type === 'agentMessage' && i.phase === 'final_answer')?.text;
  const messages = [];
  const channel = new FeishuChannel({ appId: 'cli_test', appSecret: 'x' });
  channel.client = { im: { message: {
    reply: async ({ data }) => {
      messages.push(JSON.parse(data.content).text);
      return { code: 0, data: { message_id: 'om_preview' } };
    },
    update: async ({ path, data }) => {
      assert.equal(path.message_id, 'om_preview');
      messages.push(JSON.parse(data.content).text);
      return { code: 0 };
    },
  } } };
  t.channel.startPreview = channel.startPreview.bind(channel);
  t.channel.editReply = channel.editReply.bind(channel);
  await t.send('详细说明');
  const [thread] = t.codex.threads.keys();
  const turn = t.codex.consume(thread);
  const items = t.codex.items.get(thread);
  for (const type of ['agentMessage', 'reasoning', 'commandExecution']) {
    items.push({ turnId: turn, item: { type, phase: 'commentary', text: '不能外发' } });
  }
  await t.bridge.tick();
  assert.deepEqual(messages, []);
  const finish = async (text, status = 'completed') => {
    t.codex.complete(thread, turn, [{ phase: 'final_answer', text }], status);
    await t.bridge.tick();
    await t.bridge.tick();
  };
  return { ...t, thread, turn, items, messages, finish };
}

test('飞书分段在完成前可见，节流合并，最终覆盖校准且只回复一次', async () => {
  const t = await streamingFixture();
  assert.equal(stageParagraph(t.store, 'other', '错误'), false);
  const add = text => assert.ok(stageParagraph(t.store, t.thread, text));
  add('第一段');
  await t.bridge.tick();
  assert.deepEqual(t.messages, ['第一段']);
  add('第二段');
  await t.bridge.tick();
  assert.equal(t.messages.length, 1);
  t.advance(2000);
  await t.bridge.tick();
  assert.equal(t.messages.at(-1), '第一段\n\n第二段');
  await t.finish('第一段\n\n第二段。');
  assert.equal(t.messages.length, 3);
  assert.equal(t.messages.at(-1), '第一段\n\n第二段。');
  assert.equal(t.channel.replies.length, 0);
  assert.equal(t.store.getKv('stream:1'), null);
});

test('飞书只取明确的最终正文快照，编辑有上限，中断收尾', async () => {
  const t = await streamingFixture();
  const item = { type: 'agentMessage', phase: 'final_answer', text: '正文' };
  t.items.push({ turnId: t.turn, item });
  for (let i = 0; i < 25; i++) {
    t.advance(2000);
    await t.bridge.tick();
    item.text += '字';
  }
  assert.equal(t.messages[0], '正文');
  assert.equal(t.messages.length, 18);
  await t.finish('已停', 'interrupted');
  assert.match(t.messages.at(-1), /中断.*\n\n已停/);
  assert.equal(t.channel.replies.length, 0);
});

test('飞书首发失败、编辑失败均回退，普通回复重试不重复编辑', async () => {
  for (const first of [true, false]) {
    const t = await streamingFixture();
    let calls = 0;
    t.channel[first ? 'startPreview' : 'editReply'] = async () => { calls++; throw Error('offline'); };
    stageParagraph(t.store, t.thread, '开头');
    await t.bridge.tick();
    t.channel.failNext = 1;
    await t.finish('完整结果');
    t.advance(60000);
    await t.bridge.tick();
    await t.bridge.tick();
    assert.equal(calls, 1);
    assert.deepEqual(t.channel.replies.map(r => r.text), ['完整结果']);
  }
});

test('飞书预览后重建桥接实例，停止冻结更新，结束在原消息收尾', async () => {
  const t = await streamingFixture();
  stageParagraph(t.store, t.thread, '已有正文', t.steerDir);
  await t.bridge.tick();
  await t.send('/停止');
  assert.equal(stageParagraph(t.store, t.thread, '不再追加', t.steerDir), false);
  t.store.setKv('stopped:' + t.turn, '1');
  const recovered = new Bridge({ store: t.store, codex: t.codex, channels: { feishu: t.channel },
    projectDir: PROJECT, steerDir: t.steerDir, now: t.bridge.now, getConfig: () => t.config });
  t.advance(3000);
  await recovered.tick();
  assert.deepEqual(t.messages, ['已有正文']);
  t.codex.complete(t.thread, t.turn, [{ phase: 'final_answer', text: '已停下。' }]);
  await recovered.tick();
  assert.deepEqual(t.messages, ['已有正文', '已停下。']);
  assert.equal(t.channel.replies.length, 1); // 只有停止命令的确认
});

test('桌面读取器仅选择指定轮次的最终消息', async () => {
  const { CodexGateway } = await import('../src/codex.mjs');
  const gateway = new CodexGateway();
  gateway.reader.call = async () => ({ data: [
    { turnId: 'x', item: { type: 'agentMessage', phase: 'final_answer', text: '别的轮次' } },
    { turnId: 'y', item: { type: 'agentMessage', phase: 'commentary', text: '进度' } },
    { turnId: 'y', item: { type: 'agentMessage', phase: 'final_answer', text: '正确' } },
  ] });
  assert.equal(await gateway.latestFinal('t', 'y'), '正确');
});
