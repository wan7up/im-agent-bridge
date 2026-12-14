import { FeishuStream } from './feishu-stream.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { clearSteer, clearStop, markSteer, markStop, stopTarget } from './steer.mjs';
import { TIME_ZONE } from './paths.mjs';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
export const TIMING = {
  rewakeAfter: 30 * SECOND,
  maxWakes: 6,
  noticeAfter: 90 * SECOND,
  lostAfter: 15 * MINUTE,
  staleAfter: 6 * 60 * MINUTE,
  // 和 OpenClaw 一样，发出超过 30 分钟才收到的消息不执行。多半是断线重连后飞书补推的旧消息。
  expireAfter: 30 * MINUTE,
  // 飞书手机端发图片不能同时带文字，用户会先发图片再补文字。
  // 只有图片的消息先收 10 秒，期间来了文字就立刻一起转给 Codex，没等到就单独转。连发几张图时从最后一张算起，最长收 1 分钟。
  holdForText: 10 * SECOND,
  holdMax: 1 * MINUTE,
  replyRetries: 8,
};

const CHANNEL_NAMES = { feishu: '飞书', weixin: '微信', sim: '本机模拟' };
const LABEL_PREFIX = { feishu: 'F', weixin: 'W', sim: 'S' };

const HELP_LINES = [
  '直接发消息就会转给 Codex，答复会回到这里。文字、图片、文件、语音、合并转发都可以发。',
  '引用一条消息再回复，Codex 会看到被引用的内容。',
  '',
  '会话命令：',
  '/新会话 标题　在本项目里新开一个会话并切换过去',
  '/会话　列出你的会话',
  '/切换 序号　切换到列表里的会话',
  '/返回　回到上一个会话',
  '/状态　查看当前会话和排队情况',
  '/停止　让 Codex 做完手头这一步就停下，并取消还没开始处理的消息',
];
const HELP = [...HELP_LINES, '/微信登录　把微信的绑定二维码发到这里，扫码后接入微信'].join('\n');

// 微信不能回复到某条消息下面，也没有合并转发。
export function helpText(channel) {
  if (channel !== 'weixin') return HELP;
  return [
    '直接发消息就会转给 Codex，答复会发回这里。文字、图片、文件、语音都可以发。',
    '引用一条消息再发，Codex 会看到被引用的内容。',
    '要处理一阵的事，每过 3 分钟会说一声还在处理，做完就把答复发过来。',
    ...HELP_LINES.slice(2),
  ].join('\n');
}

export function parseCommand(text) {
  const match = /^[/／](\S+)\s*([\s\S]*)$/.exec(text.trim());
  if (!match) return null;
  const name = match[1].toLowerCase();
  const arg = match[2].trim();
  const table = {
    help: 'help', '帮助': 'help', '?': 'help', '？': 'help',
    new: 'new', '新会话': 'new', '新建': 'new',
    list: 'list', sessions: 'list', '会话': 'list', '列表': 'list',
    use: 'use', '切换': 'use',
    back: 'back', '返回': 'back',
    status: 'status', '状态': 'status',
    stop: 'stop', '停止': 'stop', '停': 'stop',
    '微信登录': 'weixin-login', '接入微信': 'weixin-login',
  };
  return table[name] ? { name: table[name], arg } : { name: 'unknown', arg: match[1] };
}

function formatTime(ms) {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: TIME_ZONE, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

function parseMeta(row) {
  try { return JSON.parse(row.meta || '{}') || {}; } catch { return {}; }
}

function preview(row) {
  const text = (row.text || '').replace(/\s+/g, ' ').slice(0, 20);
  return text || '附件';
}

const PLACEHOLDER = /\[(图片|视频|文件|语音) (\d+)\]/g;

// 用户自己写的文字。富文本里插图片会留下 [图片 1] 这类占位，不算文字。
export function userText(row) {
  return String(row?.text || '').replace(PLACEHOLDER, '').trim();
}

// 几条先后发来的消息合成一份：文字按顺序接起来，附件按种类重新编号，文字里的占位跟着改。
export function combineParts(parts) {
  const counts = {};
  const texts = [];
  const quotes = [];
  const attachments = [];
  for (const part of parts) {
    const renamed = new Map();
    for (const item of part.attachments || []) {
      const kind = item.label?.replace(/ \d+$/, '') || item.kind;
      counts[kind] = (counts[kind] || 0) + 1;
      const label = `${kind} ${counts[kind]}`;
      if (item.label) renamed.set(item.label, label);
      attachments.push({ ...item, label });
    }
    const text = String(part.text || '').replace(PLACEHOLDER, (all, kind, n) => `[${renamed.get(`${kind} ${n}`) ?? `${kind} ${n}`}]`).trim();
    if (text) texts.push(text);
    for (const quote of part.quotes ?? (part.quote ? [part.quote] : [])) quotes.push(quote);
  }
  return { text: texts.join('\n'), quotes, attachments };
}

// 投递给 Codex 的正文。用户原话在前，引用和附件分块写在后面。没有文字时直接从附件开始。
export function composeBody(prepared) {
  const parts = [];
  if (prepared.text?.trim()) parts.push(prepared.text.trim());
  const quotes = prepared.quotes ?? (prepared.quote ? [prepared.quote] : []);
  for (const quote of quotes) {
    const from = { bot: 'Codex 之前的一条答复', user: '你之前发的一条消息' }[quote.from] ?? '一条消息';
    const quoted = String(quote.text || '').split('\n').map((line) => `> ${line}`).join('\n');
    parts.push(`（引用了${from}）\n${quoted}`);
  }
  if (prepared.attachments?.length) {
    const lines = prepared.attachments.map((item) => {
      const name = item.name ? `「${item.name}」` : '';
      return item.path ? `- ${item.label}${name}：${item.path}` : `- ${item.label}${name}下载失败：${item.error}`;
    });
    parts.push(`（附件，已存到本机）\n${lines.join('\n')}`);
  }
  return parts.join('\n\n');
}

// 桥接程序读到的是桌面端写下的会话记录。进行中的轮次在这里显示为 interrupted 且没有 completedAt，
// 所以只有带 completedAt，或者后面已经开始了新一轮，才算这一轮结束。
export function turnEnded(turn) {
  if (!turn) return false;
  if (turn.status === 'completed' || turn.status === 'failed') return true;
  if (turn.status === 'interrupted') return Boolean(turn.completedAt) || turn.newer > 0;
  return false;
}

export function pickAnswer(turn, items) {
  if (turn.status === 'failed') {
    return `这一轮执行失败${turn.error?.message ? `：${turn.error.message}` : '。'}`;
  }
  const agent = items.filter((item) => item.type === 'agentMessage' && item.text);
  const finals = agent.filter((item) => item.phase === 'final_answer');
  if (turn.status === 'interrupted') {
    const last = agent.at(-1)?.text;
    return last ? `这一轮被中断了。中断前的最后一条消息：\n\n${last}` : '这一轮被中断了，没有完成。';
  }
  return (finals.at(-1) ?? agent.at(-1))?.text ?? '（这一轮已完成，但没有文字答复）';
}

// 用户发了 /停止 的那一轮结束后的答复。fired 表示钩子已经把停止要求交给了 Codex，它的最终答复会说明停在哪里。
// 钩子没来得及生效时，这一轮是自己做完的，照常给答复并说明。
export function stoppedAnswer(turn, items, fired) {
  const answer = pickAnswer(turn, items);
  if (fired || turn.status !== 'completed') return answer;
  return `这一轮在停下之前已经做完了。\n\n${answer}`;
}

function minutesSince(time, now) {
  const minutes = Math.floor((now - time) / 60000);
  return minutes < 1 ? '不到 1 分钟' : `${minutes} 分钟`;
}

// 后台任务的结果回到发起任务的那条手机消息下面，普通消息回到自己下面。
function replyTarget(row) {
  return row.reply_to || row.message_id;
}

// 后台任务的结果可能是写给桌面看的长文，发到手机上只保留开头，全文留在桌面会话里。
export const TASK_ANSWER_MAX = 4000;

export function taskAnswer(title, answer, failed) {
  let body = String(answer);
  if (body.length > TASK_ANSWER_MAX) {
    const limit = TASK_ANSWER_MAX - 200;
    const cut = body.lastIndexOf('\n\n', limit);
    body = `${body.slice(0, cut > limit / 2 ? cut : limit)}\n\n……后面还有，完整内容在桌面会话「${title}」里。`;
  }
  return `「${title}」${failed ? '没有做完' : '做完了'}。\n\n${body}`;
}

function answerFailed(turn) {
  return turn.status === 'failed' || turn.status === 'interrupted';
}

export class Bridge {
  constructor({ store, codex, channels, getConfig, addOwner, projectDir, log, now = Date.now, timing = TIMING, steerDir = null, actions = {} }) {
    this.store = store;
    this.stream = new FeishuStream(store, now, log);
    this.codex = codex;
    // { feishu: { reply, addTyping, removeReaction, markFailed?, prepare?, botOpenId? } }
    this.channels = channels;
    this.getConfig = getConfig;
    this.addOwner = addOwner;
    this.projectDir = path.resolve(projectDir);
    this.log = log;
    this.now = now;
    this.timing = timing;
    // 插话标记文件的目录，钩子靠它判断要不要查数据库。为空时不插话，消息一律排队。
    this.steerDir = steerDir;
    this.chains = new Map();
    this.ticking = false;
    // 渠道自己的命令，例如 /微信登录。intercept(row) 返回 true 表示这条消息已被处理（例如登录时输入的数字）。
    this.actions = actions;
  }

  owners(channel) {
    return this.getConfig()?.[channel]?.owners ?? [];
  }

  // 同步入口。只做校验和落库，然后把处理排进该聊天的串行队列。
  handleInbound(event) {
    const config = this.getConfig()?.[event.channel] ?? {};
    if (!event.messageId || !event.senderId) return null;
    const account = config.appId ?? config.accountId ?? null;
    if (event.appId && account && event.appId !== account) return null;
    if (event.chatType && event.chatType !== 'p2p') {
      this.log?.info('忽略非私聊消息', { chatType: event.chatType });
      return null;
    }
    if (event.senderType && event.senderType !== 'user') return null;
    const botOpenId = this.channels[event.channel]?.botOpenId;
    if (botOpenId && event.senderId === botOpenId) return null;
    const chatKey = `${event.channel}:${account ?? 'local'}:${event.senderId}`;
    const meta = { ...(event.meta || {}), sentAt: event.createTime ?? null };
    const row = this.store.insertInbound({
      channel: event.channel,
      messageId: event.messageId,
      chatKey,
      sender: event.senderId,
      chatId: event.chatId,
      text: event.text,
      meta: JSON.stringify(meta),
    });
    if (!row) return null;
    // 有答复正在退避重试时，用户发来新消息就马上再试一次。微信这时也拿到了新的回复令牌。
    if (this.owners(event.channel).includes(event.senderId) && this.store.retryRepliesNow(chatKey)) {
      this.log?.info('用户发来新消息，马上重试没发出去的答复', { chat: event.channel });
    }
    return this.#serial(chatKey, () => this.#process(row));
  }

  #serial(key, task) {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(task).catch((error) => {
      this.log?.error('处理消息失败', { error: error.message });
    });
    this.chains.set(key, next);
    next.finally(() => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
    return next;
  }

  async #say(row, text, suffix = 'r') {
    const channel = this.channels[row.channel];
    try {
      await channel.reply(replyTarget(row), text, `cxim-${row.id}-${suffix}`, { chatId: row.chat_id });
      this.store.markSaid(row.chat_key);
    } catch (error) {
      this.log?.warn('发送提示失败', { id: row.id, error: error.message });
    }
  }

  async #process(row) {
    if (!this.owners(row.channel).includes(row.sender)) {
      await this.#tryPair(row);
      return;
    }
    const meta = parseMeta(row);
    if (meta.sentAt && this.now() - meta.sentAt > this.timing.expireAfter) {
      this.store.updateInbox(row.id, { status: 'expired' });
      this.log?.info('消息发出太久才收到，不执行', { id: row.id, sentAt: meta.sentAt });
      await this.#say(row, `这条消息是 ${formatTime(meta.sentAt)} 发的，那时桥接程序没连上，超过 30 分钟才收到，为免误操作没有执行。还需要的话请重发一次。`);
      return;
    }
    const hasContent = Boolean(row.text?.trim()) || meta.resources?.length || meta.merged || meta.parentId;
    if (!hasContent) {
      this.store.updateInbox(row.id, { status: 'ignored' });
      return;
    }
    if (this.actions.intercept && await this.actions.intercept(row)) {
      this.store.updateInbox(row.id, { status: 'command' });
      return;
    }
    // 飞书有时把只有一行字的消息按富文本（post）发来，比如输入框把 /微信登录 显示成代码样式时。没有附件的富文本也认命令，带图片、文件的不认。
    const plain = !meta.type || meta.type === 'text' || (meta.type === 'post' && !meta.resources?.length && !meta.merged);
    const command = plain && row.text ? parseCommand(row.text) : null;
    if (command) {
      // 先把收着的图片转出去，命令（比如切换会话）只影响之后的消息。/停止 例外，收着的图片一并取消。
      if (command.name !== 'stop') await this.#flushHeld(row.chat_key, true);
      this.store.updateInbox(row.id, { status: 'command' });
      const answer = await this.#command(row, command);
      if (answer) await this.#say(row, answer);
      return;
    }
    const imageOnly = !userText(row) && !meta.merged && meta.resources?.length > 0
      && meta.resources.every((resource) => resource.kind === 'image');
    const holding = this.store.heldRows(row.chat_key).length > 0;
    if (imageOnly || holding) {
      const reactionId = await this.channels[row.channel].addTyping?.(row.message_id, { chatId: row.chat_id });
      this.store.updateInbox(row.id, { status: 'held', reaction_id: reactionId ?? null });
      if (imageOnly) {
        this.log?.info('收到图片，等 10 秒看有没有文字', { id: row.id });
        return;
      }
      // 收着图片时来了别的消息，立刻和图片一起转出去，不再等。
      await this.#flushHeld(row.chat_key, true);
      return;
    }
    await this.#tryDeliver(row);
  }

  #heldDue(rows, time) {
    if (!rows.length) return false;
    return time - rows.at(-1).created_at >= this.timing.holdForText || time - rows[0].created_at >= this.timing.holdMax;
  }

  // 把收着的几条合成一条转给 Codex。答复回到最后一条下面，前面几条去掉处理中表情。
  async #flushHeld(chatKey, force = false) {
    const rows = this.store.heldRows(chatKey);
    if (!rows.length || (!force && !this.#heldDue(rows, this.now()))) return;
    const leader = rows.at(-1);
    if (rows.length > 1) {
      const parts = [];
      for (const row of rows) parts.push(await this.#prepareParts(row));
      const combined = combineParts(parts);
      const images = combined.attachments.filter((item) => item.kind === 'image' && item.path).map((item) => item.path);
      this.store.updateInbox(leader.id, { body: composeBody(combined), images: JSON.stringify(images) });
      const channel = this.channels[leader.channel];
      for (const row of rows.slice(0, -1)) {
        this.store.updateInbox(row.id, { status: 'merged', merged_into: leader.id });
        await channel.removeReaction?.(row.message_id, row.reaction_id, { chatId: row.chat_id });
      }
      this.log?.info('合并先后发来的消息', { ids: rows.map((row) => row.id), leader: leader.id });
    }
    await this.#tryDeliver(this.store.getInbox(leader.id));
  }

  // 投递出错（例如 App Server 暂时起不来）时留在 delivering，由 tick 隔一会儿核对后重投，连续 3 次失败才告知用户。
  async #tryDeliver(row) {
    try {
      await this.#deliver(row);
    } catch (error) {
      const current = this.store.getInbox(row.id);
      const attempts = (current.deliver_attempts ?? 0) + 1;
      this.log?.warn('转给 Codex 失败', { id: row.id, attempts, error: error.message });
      if (attempts >= 3) {
        this.store.updateInbox(row.id, { status: 'failed', deliver_attempts: attempts, error: error.message });
        await this.#say(row, `没能把这条消息转给 Codex（${error.message}）。请稍后重发。`, 'e');
        const channel = this.channels[row.channel];
        const cleared = await channel.removeReaction?.(row.message_id, current.reaction_id, { chatId: row.chat_id });
        if (cleared !== false) await channel.markFailed?.(row.message_id, { chatId: row.chat_id });
        return;
      }
      this.store.updateInbox(row.id, {
        status: 'delivering', deliver_attempts: attempts, error: error.message, next_attempt_at: this.now() + 20 * SECOND * attempts,
      });
    }
  }

  async #tryPair(row) {
    const pairing = JSON.parse(this.store.getKv(`pairing:${row.channel}`) || 'null');
    if (pairing && this.now() < pairing.expiresAt && row.text?.trim() === pairing.code) {
      await this.addOwner(row.channel, row.sender);
      this.store.deleteKv(`pairing:${row.channel}`);
      this.store.updateInbox(row.id, { status: 'command' });
      this.log?.info('已绑定新的主人', { channel: row.channel });
      await this.#say(row, `已绑定。现在发来的文字会转给这台 Mac 上的 Codex。\n\n${helpText(row.channel)}`);
      return;
    }
    this.store.updateInbox(row.id, { status: 'ignored', text: null, meta: null });
    this.log?.warn('忽略未授权发件人', { channel: row.channel, sender: row.sender });
  }

  // ---- 会话管理 ----

  titleFor(channel, title) {
    return `${CHANNEL_NAMES[channel] ?? channel} · ${title}`;
  }

  async createSession(chatKey, title) {
    const channel = chatKey.split(':')[0];
    const fullTitle = this.titleFor(channel, title);
    const thread = await this.codex.createThread({ cwd: this.projectDir, title: fullTitle });
    this.store.addSession({ chatKey, threadId: thread.id, title: fullTitle });
    this.store.bind(chatKey, thread.id);
    this.log?.info('已新建会话', { thread: thread.id });
    return { threadId: thread.id, title: fullTitle };
  }

  async #usableThread(threadId) {
    try {
      const thread = await this.codex.readThread(threadId);
      return path.resolve(thread.cwd) === this.projectDir;
    } catch (error) {
      this.log?.warn('读取绑定会话失败', { thread: threadId, error: error.message });
      return false;
    }
  }

  async ensureThread(chatKey) {
    const binding = this.store.binding(chatKey);
    if (binding && await this.#usableThread(binding.thread_id)) return binding.thread_id;
    const session = await this.createSession(chatKey, '入口');
    return session.threadId;
  }

  switchTo(chatKey, index) {
    const sessions = this.store.sessions(chatKey);
    const target = sessions[index - 1];
    if (!target) return null;
    this.store.bind(chatKey, target.thread_id);
    this.store.touchSession(target.thread_id);
    return target;
  }

  listText(chatKey) {
    const current = this.store.binding(chatKey)?.thread_id;
    const sessions = this.store.sessions(chatKey);
    if (!sessions.length) return '还没有会话。直接发消息会自动建一个入口会话。';
    return sessions.map((session, index) => `${index + 1}. ${session.title}${session.thread_id === current ? '（当前）' : ''}`).join('\n');
  }

  // ---- 后台任务 ----

  // 入口会话正在处理的那条手机消息。在 Codex 会话里运行 task 命令时，结果要回到这条消息下面。
  originOf(threadId) {
    return this.store.runningInThread(threadId).filter((row) => !row.task_title).at(-1) ?? null;
  }

  // 把一件事交给另一个会话做。没给会话 ID 就在 cwd 新开一个。结果由 tick 跟踪，做完后发回手机。
  async startTask({ origin, text, title = null, threadId = null, cwd = null }) {
    if (!String(text || '').trim()) throw new Error('没有任务说明');
    let target = threadId;
    let name = title;
    if (target) {
      if (target === origin.thread_id || this.store.sessionByThread(target)) {
        throw new Error('这是手机入口会话，不能当后台任务的会话。要换手机会话请用 /切换。');
      }
      const thread = await this.codex.readThread(target);
      name = name || thread.name || thread.preview?.slice(0, 20) || '会话';
    } else {
      if (!name) throw new Error('新开会话要有标题');
      const thread = await this.codex.createThread({ cwd, title: name });
      target = thread.id;
    }
    const clientId = randomUUID();
    await this.codex.queueMessage({ threadId: target, clientId, text: text.trim() });
    const row = this.store.insertTask({ origin, threadId: target, clientId, title: name, text: text.trim(), meta: JSON.stringify({ cwd }) });
    await this.#wake(target);
    this.log?.info('已派出后台任务', { id: row.id, thread: target, created: !threadId });
    return { threadId: target, title: name, row };
  }

  async #command(row, command) {
    const chatKey = row.chat_key;
    switch (command.name) {
      case 'help':
        return helpText(row.channel);
      case 'weixin-login':
        return this.actions.weixinLogin ? this.actions.weixinLogin(row, (text, suffix) => this.#say(row, text, suffix)) : '这个桥接进程不支持在手机上登录微信。';
      case 'new': {
        const title = command.arg.replace(/\s+/g, ' ').slice(0, 40) || `会话 ${this.store.sessions(chatKey).length + 1}`;
        const session = await this.createSession(chatKey, title);
        return `已在本项目新开会话「${session.title}」，后面的消息会发到这里。`;
      }
      case 'list':
        return `${this.listText(chatKey)}\n\n发 /切换 序号 换会话。`;
      case 'use': {
        const index = Number.parseInt(command.arg, 10);
        const target = Number.isFinite(index) ? this.switchTo(chatKey, index) : null;
        return target ? `已切换到「${target.title}」。` : `没有这个序号。\n\n${this.listText(chatKey)}`;
      }
      case 'back': {
        const previous = this.store.binding(chatKey)?.previous_thread_id;
        const session = previous ? this.store.sessionByThread(previous) : null;
        if (!session) return '没有上一个会话。';
        this.store.bind(chatKey, session.thread_id);
        return `已回到「${session.title}」。`;
      }
      case 'status': {
        const current = this.store.binding(chatKey)?.thread_id;
        const session = current ? this.store.sessionByThread(current) : null;
        const running = this.store.db.prepare(`SELECT * FROM inbox WHERE chat_key = ? AND status = 'running' AND task_title IS NULL ORDER BY id`).all(chatKey);
        const waiting = this.store.pendingCount(chatKey) - running.length;
        const lines = [`当前会话：${session?.title ?? '尚未建立'}`];
        lines.push(running.length
          ? `正在处理：${running.length} 条，已经 ${minutesSince(running[0].queued_at ?? running[0].created_at, this.now())}`
          : '正在处理：没有');
        lines.push(`等着处理：${waiting} 条`);
        if (current && stopTarget(this.steerDir, current)) lines.push('已经要求停止，等 Codex 做完手头这一步。');
        const tasks = this.store.tasks(chatKey, { active: true });
        if (tasks.length) lines.push(`后台任务：${tasks.map((task) => `「${task.task_title}」`).join('、')}还没做完`);
        return lines.join('\n');
      }
      case 'stop':
        return this.#stop(row);
      default:
        return `不认识的命令 /${command.arg}。\n\n${helpText(row.channel)}`;
    }
  }

  // 取消一条还没交给 Codex 处理的消息，只去掉处理中表情，不另发说明。
  async #cancel(row) {
    this.store.updateInbox(row.id, { status: 'cancelled' });
    await this.channels[row.channel]?.removeReaction?.(row.message_id, row.reaction_id, { chatId: row.chat_id });
  }

  // 停下当前会话里正在运行的一轮，并取消这个聊天还没开始处理的消息。
  // 正在运行的一轮靠钩子停下，见 steer.mjs。排队的消息从 Codex 的队列里删掉。
  async #stop(row) {
    const chatKey = row.chat_key;
    let cancelled = 0;
    for (const held of this.store.heldRows(chatKey)) {
      await this.#cancel(held);
      cancelled += 1;
    }
    const threadId = this.store.binding(chatKey)?.thread_id;
    // 后台任务不在这里取消，它们在各自的会话里运行，要停到桌面上操作。
    const waiting = this.store.db.prepare(`SELECT * FROM inbox WHERE chat_key = ? AND status IN ('delivering', 'steer', 'queued') AND task_title IS NULL AND id != ? ORDER BY id`)
      .all(chatKey, row.id);
    const queued = waiting.filter((r) => r.status === 'queued' && r.thread_id && r.client_id);
    const removed = new Set();
    for (const threadOf of new Set(queued.map((r) => r.thread_id))) {
      try {
        for (const id of await this.codex.removeQueued(threadOf, queued.filter((r) => r.thread_id === threadOf).map((r) => r.client_id))) removed.add(id);
      } catch (error) {
        this.log?.warn('从队列删除消息失败', { thread: threadOf, error: error.message });
      }
    }
    // 已经离开队列的消息正在或即将被处理，留给 tick 照常跟踪。
    for (const r of waiting) {
      if (r.status === 'queued' && !removed.has(r.client_id)) continue;
      await this.#cancel(r);
      cancelled += 1;
    }
    for (const thread of new Set(waiting.filter((r) => r.status === 'steer').map((r) => r.thread_id))) {
      if (!this.store.steerRows(thread).length) clearSteer(this.steerDir, thread);
    }
    const running = threadId ? this.store.runningInThread(threadId) : [];
    const extra = cancelled ? `另外取消了 ${cancelled} 条还没开始处理的消息。` : '';
    if (running.length && this.steerDir) {
      markStop(this.steerDir, threadId, running.at(-1).turn_id);
      this.log?.info('用户要求停止', { thread: threadId, turn: running.at(-1).turn_id, cancelled });
      return ['好的，Codex 做完手头这一步就会停下，正在运行的命令会先跑完。结果会照常发回来。', extra].filter(Boolean).join('\n');
    }
    if (cancelled) return `已取消 ${cancelled} 条还没开始处理的消息。`;
    return '现在没有正在处理或排队的消息。';
  }

  // ---- 投递和取回答复 ----

  // 渠道能处理附件和引用时交给渠道（下载附件、展开合并转发、读引用），否则只用文字。
  async #prepareParts(row) {
    const channel = this.channels[row.channel];
    const meta = parseMeta(row);
    if (channel.prepare && (meta.resources?.length || meta.merged || meta.parentId || meta.quote)) return channel.prepare(row, meta);
    return { text: row.text, quote: null, attachments: [] };
  }

  // 投递内容存库，重启补投时不再重复下载。
  async #prepare(row) {
    if (row.body != null) return { body: row.body, images: JSON.parse(row.images || '[]') };
    const prepared = await this.#prepareParts(row);
    const body = composeBody(prepared);
    const images = prepared.attachments.filter((item) => item.kind === 'image' && item.path).map((item) => item.path);
    this.store.updateInbox(row.id, { body, images: JSON.stringify(images) });
    return { body, images };
  }

  async #deliver(row) {
    const threadId = await this.ensureThread(row.chat_key);
    const label = row.label || this.store.nextLabel(LABEL_PREFIX[row.channel] ?? 'M');
    const clientId = row.client_id || randomUUID();
    const reactionId = row.reaction_id || await this.channels[row.channel].addTyping?.(row.message_id, { chatId: row.chat_id });
    const { body, images } = await this.#prepare(row);
    const turnId = this.#steerTarget(threadId, row.id);
    if (turnId) {
      // Codex 正在处理这个会话，消息等钩子插进当前这一轮。这一轮结束前没被插入的，tick 里收回来照常排队。
      this.store.updateInbox(row.id, {
        status: 'steer', thread_id: threadId, client_id: clientId, label, reaction_id: reactionId ?? null, turn_id: turnId, queued_at: this.now(),
      });
      markSteer(this.steerDir, threadId);
      this.log?.info('Codex 正在处理，等着插进当前这一轮', { id: row.id, label, thread: threadId, turn: turnId });
      return;
    }
    this.store.updateInbox(row.id, { status: 'delivering', thread_id: threadId, client_id: clientId, label, reaction_id: reactionId ?? null });
    // 入口会话的标题已经说明来源，对话本身带时间，所以正文就是用户原话，不再加来源标记。
    await this.codex.queueMessage({ threadId, clientId, text: body, images });
    const time = this.now();
    this.store.updateInbox(row.id, { status: 'queued', queued_at: time, last_wake_at: time, wake_count: 1 });
    this.store.touchSession(threadId);
    await this.#wake(threadId);
    this.log?.info('已排队', { id: row.id, label, thread: threadId, images: images.length });
  }

  // 这个会话里有桥接程序发起、正在运行的一轮，而且前面没有还在排队的消息，就返回这一轮的 ID。
  // 有排队的消息时不插话，免得后发的消息比先发的先被处理。
  #steerTarget(threadId, rowId) {
    if (!this.steerDir) return null;
    const running = this.store.runningInThread(threadId);
    if (!running.length) return null;
    // 用户已经要求停下这一轮，新消息排队等下一轮。
    if (stopTarget(this.steerDir, threadId) === running.at(-1).turn_id) return null;
    const waiting = this.store.db.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE thread_id = ? AND id != ? AND status IN ('delivering', 'queued')`)
      .get(threadId, rowId).n;
    if (waiting) return null;
    return running.at(-1).turn_id;
  }

  // 钩子在这一轮将要结束时插入新消息，会把这一轮已经写好的答复记在第一条插入的消息上。
  // 这个答复先发给前面的消息，插入的消息等这一轮真正结束后拿最后的答复。
  #settleSteered() {
    const rows = this.store.db.prepare(`SELECT * FROM inbox WHERE status = 'running' AND steer_via = 'stop' AND steer_prior IS NOT NULL ORDER BY id`).all()
      .filter((row) => this.channels[row.channel]);
    for (const row of rows) {
      const earlier = this.store.runningInThread(row.thread_id).filter((r) => r.turn_id === row.turn_id && r.id < row.id);
      if (row.steer_prior.trim()) {
        earlier.forEach((r, index) => this.#finish(r, index === earlier.length - 1 ? row.steer_prior : null));
      }
      this.store.updateInbox(row.id, { steer_prior: null });
    }
  }

  // 这一轮已经结束，钩子没来得及插入（或者钩子没生效），收回来照常排队。
  async #releaseSteer() {
    for (const row of this.store.steerRows().filter((r) => this.channels[r.channel])) {
      const stillRunning = this.store.runningInThread(row.thread_id).some((r) => r.turn_id === row.turn_id);
      if (stillRunning) continue;
      if (!this.store.releaseSteer(row.id)) continue;
      if (!this.store.steerRows(row.thread_id).length) clearSteer(this.steerDir, row.thread_id);
      this.log?.info('这一轮结束前没插进去，改为排队', { id: row.id, label: row.label });
      await this.#serial(row.chat_key, () => this.#tryDeliver(this.store.getInbox(row.id)));
    }
  }

  async #wake(threadId) {
    try {
      await this.codex.wake(threadId);
    } catch (error) {
      this.log?.warn('唤醒会话失败', { thread: threadId, error: error.message });
    }
  }

  // 进程重启后，或投递出错后，处理写库和排队之间中断的消息。clientId 没进 Codex 才重新排队，避免重复执行。
  async recover() {
    const rows = this.store.db.prepare(`SELECT * FROM inbox WHERE status IN ('received', 'delivering') ORDER BY id`).all()
      .filter((row) => this.channels[row.channel]);
    for (const row of rows) {
      await this.#serial(row.chat_key, () => this.#resume(this.store.getInbox(row.id)));
    }
  }

  async #resume(row) {
    if (row.status === 'received') return this.#process(row);
    if (row.status !== 'delivering') return undefined;
    if (row.thread_id && row.client_id) {
      const queued = await this.codex.queuedClientIds(row.thread_id);
      const found = queued.has(row.client_id) || (await this.codex.findTurnsByClientId(row.thread_id, [row.client_id])).size > 0;
      if (found) {
        this.store.updateInbox(row.id, { status: 'queued', queued_at: this.now(), last_wake_at: 0 });
        return undefined;
      }
    }
    return this.#tryDeliver(row);
  }

  async #retryStuck() {
    const time = this.now();
    const rows = this.store.db.prepare(`SELECT * FROM inbox WHERE status = 'delivering' AND deliver_attempts > 0 ORDER BY id`).all()
      .filter((row) => this.channels[row.channel] && (row.next_attempt_at ?? 0) <= time && !this.chains.has(row.chat_key));
    for (const row of rows) {
      await this.#serial(row.chat_key, () => this.#resume(this.store.getInbox(row.id)));
    }
  }

  async #flushDue() {
    const time = this.now();
    for (const chatKey of this.store.heldChats()) {
      const rows = this.store.heldRows(chatKey);
      if (!rows.length || !this.channels[rows[0].channel] || this.chains.has(chatKey) || !this.#heldDue(rows, time)) continue;
      await this.#serial(chatKey, () => this.#flushHeld(chatKey));
    }
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.#retryStuck();
      await this.#flushDue();
      this.#settleSteered();
      await this.#progressNotices();
      // 只处理本进程接入的渠道。本机模拟和常驻服务共用数据库时互不干扰。
      const rows = this.store.activeInbox().filter((row) => this.channels[row.channel]);
      const byThread = new Map();
      for (const row of rows) {
        if (row.status === 'replying') continue;
        if (!byThread.has(row.thread_id)) byThread.set(row.thread_id, []);
        byThread.get(row.thread_id).push(row);
      }
      for (const [threadId, threadRows] of byThread) {
        try {
          await this.#trackThread(threadId, threadRows);
        } catch (error) {
          this.log?.warn('检查会话进度失败', { thread: threadId, error: error.message });
        }
      }
      await this.#releaseSteer();
      for (const row of this.store.activeInbox().filter((r) => r.status === 'replying' && this.channels[r.channel])) {
        await this.#sendAnswer(row);
      }
    } finally {
      this.ticking = false;
    }
  }

  async #trackThread(threadId, rows) {
    const time = this.now();
    const queued = rows.some((row) => row.status === 'queued') ? await this.codex.queuedClientIds(threadId) : new Set();
    const stillQueued = rows.filter((row) => row.status === 'queued' && queued.has(row.client_id));
    if (stillQueued.length) {
      const oldest = stillQueued[0];
      if (time - (oldest.last_wake_at ?? 0) >= this.timing.rewakeAfter && oldest.wake_count < this.timing.maxWakes) {
        await this.#wake(threadId);
        for (const row of stillQueued) this.store.updateInbox(row.id, { last_wake_at: time, wake_count: row.wake_count + 1 });
      }
      for (const row of stillQueued) {
        if (!row.notice_sent && time - row.queued_at >= this.timing.noticeAfter) {
          this.store.updateInbox(row.id, { notice_sent: 1 });
          await this.#say(row, row.task_title
            ? `「${row.task_title}」还在排队，桌面上的 Codex 还没开始处理。开始后会照常回复。`
            : '已收到。桌面上的 Codex 还没开始处理这条消息，消息留在队列里，开始后会照常回复。', 'n');
        }
      }
    }

    const unmatched = rows.filter((row) => !row.turn_id && !(row.status === 'queued' && queued.has(row.client_id)));
    if (unmatched.length) {
      const turns = await this.codex.findTurnsByClientId(threadId, unmatched.map((row) => row.client_id));
      for (const row of unmatched) {
        const turnId = turns.get(row.client_id);
        if (turnId) {
          row.turn_id = turnId;
          row.status = 'running';
          this.store.updateInbox(row.id, { status: 'running', turn_id: turnId });
        } else if (time - row.queued_at >= this.timing.lostAfter) {
          this.#finish(row, '这条消息离开了队列，但没找到对应的处理记录。为免重复执行，没有自动重发，请到桌面查看。', true);
        }
      }
    }

    const running = rows.filter((row) => row.turn_id && row.status === 'running');
    if (!running.length) return;
    const turnIds = [...new Set(running.map((row) => row.turn_id))];
    const statuses = await this.codex.turnStatuses(threadId, turnIds);
    for (const turnId of turnIds) {
      const turn = statuses.get(turnId);
      const group = running.filter(r => r.turn_id === turnId).sort((a, b) => a.id - b.id);
      const latest = group.at(-1);
      const feishu = latest.channel === 'feishu';
      if (!turnEnded(turn)) {
        if (feishu && !latest.task_title && this.channels.feishu?.startPreview &&
            time - latest.queued_at < this.timing.staleAfter && stopTarget(this.steerDir, threadId) !== turnId) {
          await this.stream.preview(latest, this.channels.feishu, this.codex)
            .catch(() => this.log?.warn('读取飞书预览失败', { id: latest.id }));
        }
        for (const row of running.filter((r) => r.turn_id === turnId)) {
          if (time - row.queued_at >= this.timing.staleAfter) {
            this.#finish(row, '这一轮运行了很久仍没有结束的记录，桥接程序不再等待。请到桌面查看结果。', true);
          }
        }
        continue;
      }
      const raw = await this.codex.turnItems(threadId, turnId);
      const items = feishu ? raw.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer') : raw;
      const stopped = this.steerDir && stopTarget(this.steerDir, threadId) === turnId;
      let answer = pickAnswer(turn, items);
      let failed = answerFailed(turn);
      if (stopped) {
        const key = `stopped:${turnId}`;
        answer = stoppedAnswer(turn, items, Boolean(this.store.getKv(key)));
        failed = false;
        this.store.deleteKv(key);
        clearStop(this.steerDir, threadId);
      }
      // 按到达顺序。插进来的消息在这一轮里没有对应的用户消息条目，不能按条目顺序排。
      const mine = group;
      // 有插话时，答复已经回应了前面几条，前面几条只去掉处理中表情，不再另发说明。
      const steered = mine.some((row) => row.steer_via);
      mine.forEach((row, index) => {
        const last = index === mine.length - 1;
        if (last) this.#finish(row, answer, failed);
        else this.#finish(row, steered ? null : `这条和你后面发的「${preview(mine.at(-1))}」一起处理了，答复在那条下面。`, failed);
      });
    }
  }

  // 微信不能像飞书那样加处理中表情和更新同一条回复。和 Hermes 一样，答复还没好时每 3 分钟说一句还在处理。
  // 从这个聊天最近一次收到机器人的消息算起，后台任务不算，它的结果由入口会话转告。
  async #progressNotices() {
    const time = this.now();
    for (const [name, channel] of Object.entries(this.channels)) {
      const every = channel?.progressEvery;
      if (!every) continue;
      const rows = this.store.db.prepare(`SELECT * FROM inbox WHERE channel = ? AND task_title IS NULL
        AND status IN ('delivering', 'steer', 'queued', 'running') ORDER BY id`).all(name);
      const byChat = new Map();
      for (const row of rows) {
        if (!byChat.has(row.chat_key)) byChat.set(row.chat_key, []);
        byChat.get(row.chat_key).push(row);
      }
      for (const [chatKey, list] of byChat) {
        const since = Math.max(list[0].created_at, this.store.lastSaidAt(chatKey));
        if (time - since < every) continue;
        // 发送失败也要隔 3 分钟再试，不在每次轮询时重发。
        this.store.markSaid(chatKey);
        const waited = minutesSince(list[0].created_at, time);
        const started = list.some((row) => row.status === 'running' || row.status === 'steer');
        await this.#say(list.at(-1), started ? `还在处理，已经 ${waited}。` : `还在排队，桌面上的 Codex 还没开始处理，已经 ${waited}。`, `p${time}`);
      }
    }
  }

  // answer 为 null 表示不发答复，只去掉处理中表情。
  #finish(row, answer, failed = false) {
    if (row.task_title && answer != null) answer = taskAnswer(row.task_title, answer, failed);
    this.store.updateInbox(row.id, { status: 'replying', answer, outcome: failed ? 'failed' : 'ok', next_attempt_at: 0 });
  }

  async #sendAnswer(row) {
    const time = this.now();
    if ((row.next_attempt_at ?? 0) > time) return;
    const channel = this.channels[row.channel];
    if (!channel) return;
    if (row.answer == null) {
      if (row.channel === 'feishu') {
        await this.stream.finish(row, channel, '已合并到后续答复。');
        this.stream.clear(row);
      }
      this.store.updateInbox(row.id, { status: 'done', error: null });
      await channel.removeReaction?.(row.message_id, row.reaction_id, { chatId: row.chat_id });
      return;
    }
    const text = row.answer;
    try {
      const edited = row.channel === 'feishu' && await this.stream.finish(row, channel, text);
      if (!edited) await channel.reply(replyTarget(row), text, `cxim-${row.id}-a`, { chatId: row.chat_id });
      this.store.updateInbox(row.id, { status: 'done', error: null });
      this.store.markSaid(row.chat_key);
      if (row.channel === 'feishu') this.stream.clear(row);
      // 后台任务没有自己的手机消息，不加减表情，结果开头已经写明做没做完。
      if (row.task_title) {
        this.log?.info('已发回后台任务的结果', { id: row.id, chars: row.answer.length });
        return;
      }
      const cleared = await channel.removeReaction?.(row.message_id, row.reaction_id, { chatId: row.chat_id });
      // 处理中表情没移除掉时不再叠加失败表情，免得两个状态同时显示。
      if (row.outcome === 'failed' && cleared !== false) await channel.markFailed?.(row.message_id, { chatId: row.chat_id });
      this.log?.info('已回复', { id: row.id, label: row.label, chars: row.answer.length });
    } catch (error) {
      const attempts = row.reply_attempts + 1;
      const failed = attempts >= this.timing.replyRetries;
      this.store.updateInbox(row.id, {
        status: failed ? 'failed' : 'replying',
        reply_attempts: attempts,
        next_attempt_at: time + Math.min(10 * MINUTE, 5 * SECOND * 2 ** attempts),
        error: error.message,
      });
      this.log?.warn('回复失败', { id: row.id, attempts, error: error.message });
      // 彻底放弃时去掉处理中的状态，微信的正在输入不再续。
      if (failed && !row.task_title) await channel.removeReaction?.(row.message_id, row.reaction_id, { chatId: row.chat_id }).catch(() => {});
    }
  }
}
