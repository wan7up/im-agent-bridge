#!/usr/bin/env node
// Codex 钩子入口，由项目的 .codex/hooks.json 调用，见 src/steer.mjs。
// 本项目里所有会话的每次工具调用都会跑一次，所以不相关的会话要尽快退出。出错也不能影响 Codex，一律静默退出。
import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH, LOG_DIR, STEER_DIR } from '../src/paths.mjs';
import { clearSteer, hasSteer, steerOutput, stopOutput, stopTarget } from '../src/steer.mjs';

const EVENTS = { PostToolUse: 'postToolUse', Stop: 'stop' };

function note(message, fields = {}) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(LOG_DIR, 'hook.log'), `${new Date().toISOString()} ${message} ${JSON.stringify(fields)}\n`, { mode: 0o600 });
  } catch {}
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw || '{}');
  const event = input.hook_event_name;
  const threadId = input.session_id;
  // 子代理的钩子带的是主会话的 session_id，插进去会落到子代理里，所以跳过。
  if (!EVENTS[event] || input.agent_id || !input.turn_id) return;
  // 用户要求停止时，每次工具调用结束后把停止要求交给 Codex，这一轮将要结束时也不再插入新消息。
  // 标记由桥接程序在这一轮结束后清掉，Codex 没照做时下一次工具调用结束后会再要求一次。
  if (stopTarget(STEER_DIR, threadId) === input.turn_id) {
    const output = stopOutput(event);
    note('按用户要求停止', { event, thread: threadId, turn: input.turn_id });
    if (!output) return;
    const { Store } = await import('../src/store.mjs');
    const store = new Store(DB_PATH);
    try { store.setKv(`stopped:${input.turn_id}`, String(Date.now())); } finally { store.close(); }
    process.stdout.write(JSON.stringify(output));
    return;
  }
  if (!hasSteer(STEER_DIR, threadId)) return;
  const { Store } = await import('../src/store.mjs');
  const store = new Store(DB_PATH);
  try {
    const prior = event === 'Stop' ? (input.last_assistant_message ?? '') : null;
    const rows = store.claimSteer({ threadId, turnId: input.turn_id, via: EVENTS[event], prior });
    if (!store.steerRows(threadId).length) clearSteer(STEER_DIR, threadId);
    const output = steerOutput(event, rows, prior);
    if (!output) return;
    note('插入新消息', { event, thread: threadId, turn: input.turn_id, ids: rows.map((row) => row.id) });
    process.stdout.write(JSON.stringify(output));
  } finally {
    store.close();
  }
}

main().catch((error) => note('钩子出错', { error: error.message }));
