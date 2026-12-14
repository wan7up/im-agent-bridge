import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  message_id TEXT NOT NULL,
  chat_key TEXT NOT NULL,
  sender TEXT NOT NULL,
  chat_id TEXT,
  text TEXT,
  label TEXT,
  status TEXT NOT NULL,
  thread_id TEXT,
  client_id TEXT,
  turn_id TEXT,
  answer TEXT,
  reaction_id TEXT,
  wake_count INTEGER NOT NULL DEFAULT 0,
  last_wake_at INTEGER,
  notice_sent INTEGER NOT NULL DEFAULT 0,
  reply_attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  queued_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (channel, message_id)
);
CREATE INDEX IF NOT EXISTS inbox_status ON inbox (status);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_key TEXT NOT NULL,
  thread_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bindings (
  chat_key TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  previous_thread_id TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export const ACTIVE_STATUSES = ['queued', 'running', 'replying'];

// 旧库升级时补上的列。meta 是渠道给的附件、引用等信息，body 和 images 是实际投递给 Codex 的内容。
const EXTRA_COLUMNS = {
  meta: 'TEXT',
  body: 'TEXT',
  images: 'TEXT',
  outcome: 'TEXT',
  deliver_attempts: 'INTEGER NOT NULL DEFAULT 0',
  merged_into: 'INTEGER',
  // 插进正在运行的一轮的消息：由哪个钩子插入（postToolUse 或 stop），以及 stop 插入时这一轮已经写好的答复。
  steer_via: 'TEXT',
  steer_prior: 'TEXT',
  // 派给别的会话的后台任务：结果回复到哪条手机消息下面，以及任务标题。普通消息这两列为空。
  reply_to: 'TEXT',
  task_title: 'TEXT',
};

export class Store {
  constructor(file, now = Date.now) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.now = now;
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    const existing = new Set(this.db.prepare('PRAGMA table_info(inbox)').all().map((column) => column.name));
    for (const [name, type] of Object.entries(EXTRA_COLUMNS)) {
      if (!existing.has(name)) this.db.exec(`ALTER TABLE inbox ADD COLUMN ${name} ${type}`);
    }
    if (file !== ':memory:') {
      try { fs.chmodSync(file, 0o600); } catch {}
    }
  }

  close() {
    this.db.close();
  }

  // 按平台消息 ID 去重。返回新插入的行，重复消息返回 null。
  insertInbound({ channel, messageId, chatKey, sender, chatId, text, meta }) {
    const time = this.now();
    const result = this.db.prepare(`INSERT OR IGNORE INTO inbox
      (channel, message_id, chat_key, sender, chat_id, text, meta, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)`)
      .run(channel, messageId, chatKey, sender, chatId ?? null, text ?? null, meta ?? null, time, time);
    if (result.changes === 0) return null;
    return this.getInbox(Number(result.lastInsertRowid));
  }

  getInbox(id) {
    return this.db.prepare('SELECT * FROM inbox WHERE id = ?').get(id) ?? null;
  }

  updateInbox(id, fields) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const sets = keys.map((key) => `${key} = ?`).join(', ');
    this.db.prepare(`UPDATE inbox SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((key) => fields[key]), this.now(), id);
  }

  activeInbox() {
    return this.db.prepare(`SELECT * FROM inbox WHERE status IN ('queued', 'running', 'replying') ORDER BY id`).all();
  }

  // 等文字时先收着的消息，按到达顺序。
  heldRows(chatKey) {
    return this.db.prepare(`SELECT * FROM inbox WHERE chat_key = ? AND status = 'held' ORDER BY id`).all(chatKey);
  }

  heldChats() {
    return this.db.prepare(`SELECT DISTINCT chat_key FROM inbox WHERE status = 'held'`).all().map((row) => row.chat_key);
  }

  // 正在退避重试的答复改为马上重试。返回改了的条数。
  retryRepliesNow(chatKey) {
    const result = this.db.prepare(`UPDATE inbox SET next_attempt_at = 0, updated_at = ? WHERE chat_key = ? AND status = 'replying' AND reply_attempts > 0`)
      .run(this.now(), chatKey);
    return Number(result.changes);
  }

  // 机器人最近一次给这个聊天发消息的时间，用来决定什么时候说一句还在处理。
  markSaid(chatKey) {
    this.setKv(`said:${chatKey}`, String(this.now()));
  }

  lastSaidAt(chatKey) {
    return Number(this.getKv(`said:${chatKey}`) ?? 0);
  }

  pendingCount(chatKey) {
    return this.db.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE chat_key = ? AND task_title IS NULL AND status IN ('received', 'held', 'delivering', 'steer', 'queued', 'running', 'replying')`)
      .get(chatKey).n;
  }

  // ---- 后台任务 ----
  // 和普通消息一样按 queued、running、replying 跟踪，只是会话是新开的或指定的，结果回到发起任务的那条手机消息下面。

  insertTask({ origin, threadId, clientId, title, text, meta = null }) {
    const time = this.now();
    const result = this.db.prepare(`INSERT INTO inbox
      (channel, message_id, chat_key, sender, chat_id, text, meta, status, thread_id, client_id, reply_to, task_title,
       created_at, queued_at, last_wake_at, wake_count, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(origin.channel, `task:${clientId}`, origin.chat_key, origin.sender, origin.chat_id ?? null, text, meta,
        threadId, clientId, origin.message_id, title, time, time, time, time);
    return this.getInbox(Number(result.lastInsertRowid));
  }

  tasks(chatKey, { active = false, limit = 10 } = {}) {
    const filter = active ? `AND status IN ('queued', 'running', 'replying')` : '';
    return this.db.prepare(`SELECT * FROM inbox WHERE chat_key = ? AND task_title IS NOT NULL ${filter} ORDER BY id DESC LIMIT ?`)
      .all(chatKey, limit);
  }

  // 删掉 cutoff 之前就已处理完的消息记录，以及用过的停止记录。返回删掉的消息条数。
  prune(cutoff) {
    const result = this.db.prepare(`DELETE FROM inbox WHERE status IN ('done', 'failed', 'expired', 'ignored', 'command', 'merged', 'cancelled') AND updated_at < ?`)
      .run(cutoff);
    this.db.exec(`DELETE FROM kv WHERE (key LIKE 'stream:%' OR key LIKE 'paragraph:%')
      AND CAST(substr(key, instr(key, ':') + 1) AS INTEGER) NOT IN (SELECT id FROM inbox)`);
    this.db.prepare(`DELETE FROM kv WHERE key LIKE 'stopped:%' AND CAST(value AS INTEGER) < ?`).run(cutoff);
    // 微信分段发送的进度，正常发完就删，发到一半放弃的留到这里清掉。
    this.db.prepare(`DELETE FROM kv WHERE key LIKE 'weixin:sent:%' AND json_valid(value) AND json_extract(value, '$.at') < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM kv WHERE key LIKE 'said:%' AND CAST(value AS INTEGER) < ?`).run(cutoff);
    return Number(result.changes);
  }

  // ---- 插话 ----
  // Codex 正在处理时新来的消息先停在 steer，turn_id 是要插进去的那一轮。
  // 钩子在工具调用结束后或这一轮将要结束时认领，认领后和那一轮的其他消息一样按 running 跟踪。

  steerRows(threadId = null) {
    if (threadId) return this.db.prepare(`SELECT * FROM inbox WHERE status = 'steer' AND thread_id = ? ORDER BY id`).all(threadId);
    return this.db.prepare(`SELECT * FROM inbox WHERE status = 'steer' ORDER BY id`).all();
  }

  runningInThread(threadId) {
    return this.db.prepare(`SELECT * FROM inbox WHERE status = 'running' AND thread_id = ? ORDER BY id`).all(threadId);
  }

  // 钩子和桥接程序在不同进程里，认领放在一个写事务里，同一条消息只会被一方拿走。
  claimSteer({ threadId, turnId, via, prior = null }) {
    const time = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db.prepare(`SELECT * FROM inbox WHERE status = 'steer' AND thread_id = ? AND turn_id = ? ORDER BY id`).all(threadId, turnId);
      rows.forEach((row, index) => {
        this.db.prepare(`UPDATE inbox SET status = 'running', steer_via = ?, steer_prior = ?, updated_at = ? WHERE id = ?`)
          .run(via, via === 'stop' && index === 0 ? (prior ?? '') : null, time, row.id);
      });
      this.db.exec('COMMIT');
      return rows;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // 这一轮结束了还没被钩子认领的，收回来照常排队。返回 true 表示收回成功。
  releaseSteer(id) {
    const result = this.db.prepare(`UPDATE inbox SET status = 'delivering', turn_id = NULL, updated_at = ? WHERE id = ? AND status = 'steer'`)
      .run(this.now(), id);
    return result.changes > 0;
  }

  nextLabel(prefix) {
    const key = `seq:${prefix}`;
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
    const next = (row ? Number(row.value) : 0) + 1;
    this.setKv(key, String(next));
    return `${prefix}-${next}`;
  }

  getKv(key) {
    return this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value ?? null;
  }

  setKv(key, value) {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  deleteKv(key) {
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  }

  addSession({ chatKey, threadId, title }) {
    const time = this.now();
    this.db.prepare(`INSERT INTO sessions (chat_key, thread_id, title, created_at, last_used_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET title = excluded.title`)
      .run(chatKey, threadId, title, time, time);
  }

  sessions(chatKey) {
    return this.db.prepare('SELECT * FROM sessions WHERE chat_key = ? ORDER BY id').all(chatKey);
  }

  sessionByThread(threadId) {
    return this.db.prepare('SELECT * FROM sessions WHERE thread_id = ?').get(threadId) ?? null;
  }

  touchSession(threadId) {
    this.db.prepare('UPDATE sessions SET last_used_at = ? WHERE thread_id = ?').run(this.now(), threadId);
  }

  binding(chatKey) {
    return this.db.prepare('SELECT * FROM bindings WHERE chat_key = ?').get(chatKey) ?? null;
  }

  bind(chatKey, threadId) {
    const current = this.binding(chatKey);
    if (current?.thread_id === threadId) return;
    this.db.prepare(`INSERT INTO bindings (chat_key, thread_id, previous_thread_id, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(chat_key) DO UPDATE SET previous_thread_id = bindings.thread_id, thread_id = excluded.thread_id, updated_at = excluded.updated_at`)
      .run(chatKey, threadId, null, this.now());
  }
}
