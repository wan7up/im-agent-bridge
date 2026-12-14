// 桌面端拥有执行会话，独立 reader 看不到它的 token 事件。
// 入口会话可主动提交已定稿的段落。只写入本会话唯一在跑的飞书轮次。
import { stopTarget } from './steer.mjs';

export function stageParagraph(store, thread, paragraph, steerDir) {
  const part = paragraph.trim();
  if (!thread || !part || part.length > 4000) return false;
  const rows = store.runningInThread(thread);
  const row = rows.at(-1);
  if (!row?.turn_id || rows.some(r => r.channel !== 'feishu' || r.task_title || r.turn_id !== row.turn_id)
      || stopTarget(steerDir, thread) === row.turn_id) return false;
  const key = `paragraph:${row.id}`;
  const prior = store.getKv(key);
  if (prior === part || prior?.endsWith('\n\n' + part)) return true;
  const text = prior ? prior + '\n\n' + part : part;
  if (text.length > 4000) return false;
  store.setKv(key, text);
  return true;
}

export class FeishuStream {
  constructor(store, now, log) {
    Object.assign(this, { store, now, log });
  }

  state(row) {
    return JSON.parse(this.store.getKv('stream:' + row.id) || '{}');
  }

  clear(row) {
    this.store.deleteKv('stream:' + row.id);
    this.store.deleteKv('paragraph:' + row.id);
  }

  async preview(row, channel, codex) {
    const state = this.state(row);
    if (state.disabled || state.edits >= 17 || this.now() - state.at < 1500) return;
    const key = 'stream:' + row.id;
    const save = () => this.store.setKv(key, JSON.stringify(state));
    let text = this.store.getKv('paragraph:' + row.id);
    if (!text) {
      // 只接受本轮明确标为最终答复的快照。Stop 插话后上一段仍在历史里。
      if (row.steer_via === 'stop') return;
      text = await codex.latestFinal?.(row.thread_id, row.turn_id);
    }
    if (!text?.trim() || text.length > 4000 || text === state.text ||
        (state.text && !text.startsWith(state.text))) return;
    try {
      if (!state.id) {
        state.disabled = true; // 发送结果不明时不再创建预览
        save();
        state.id = await channel.startPreview(row.message_id, row.chat_id, text, 'cxim-' + row.id + '-preview');
        if (!state.id) return;
        state.disabled = false;
        state.edits = 0;
      } else {
        await channel.editReply(state.id, text, false);
        state.edits++;
      }
      state.text = text;
      state.at = this.now();
    } catch {
      state.disabled = true;
      this.log?.warn('飞书预览失败，等待最终答复', { id: row.id });
    }
    save();
  }

  async finish(row, channel, text) {
    const state = this.state(row);
    if (!state.id || state.fallback) return false;
    try {
      await channel.editReply(state.id, text, true);
      return true;
    } catch {
      // 普通回复的重试必须沿用原 uuid，不能又改回编辑。
      this.store.setKv('stream:' + row.id, JSON.stringify({ fallback: true }));
      this.log?.warn('飞书编辑失败，改用完整回复', { id: row.id });
      return false;
    }
  }
}
