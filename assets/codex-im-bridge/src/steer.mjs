import fs from 'node:fs';
import path from 'node:path';

// Codex 正在处理时，手机上新发来的消息通过项目里的钩子插进当前这一轮。
// PostToolUse 在每次工具调用结束后把消息作为补充上下文交给 Codex。
// Stop 在这一轮将要结束时让 Codex 接着回复新消息，仍算同一轮。
// 桥接程序给有待插消息的会话放一个标记文件，钩子先看标记，没有就直接退出，不碰数据库。

const THREAD_ID = /^[0-9a-f-]{36}$/i;

export function markSteer(dir, threadId) {
  if (!dir || !THREAD_ID.test(threadId ?? '')) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, threadId), String(Date.now()));
}

export function clearSteer(dir, threadId) {
  if (!dir || !THREAD_ID.test(threadId ?? '')) return;
  try { fs.unlinkSync(path.join(dir, threadId)); } catch {}
}

export function hasSteer(dir, threadId) {
  return Boolean(dir) && THREAD_ID.test(threadId ?? '') && fs.existsSync(path.join(dir, threadId));
}

// 用户从手机发了 /停止。标记文件里记着要停的那一轮，钩子在这一轮的下一次工具调用结束后要求 Codex 停下。
// 桌面端的会话不在桥接程序的进程里，外部进程发不了中断请求（turn/interrupt 报找不到会话），只能靠钩子。
// 实测 PostToolUse 返回 continue: false 不会让这一轮停下，所以改为补充一段停止要求，Codex 照做后用最终答复说明停在哪里。
export function markStop(dir, threadId, turnId) {
  if (!dir || !THREAD_ID.test(threadId ?? '') || !turnId) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `${threadId}.stop`), String(turnId));
}

export function clearStop(dir, threadId) {
  if (!dir || !THREAD_ID.test(threadId ?? '')) return;
  try { fs.unlinkSync(path.join(dir, `${threadId}.stop`)); } catch {}
}

// 返回要停的那一轮的 ID，没有标记时返回 null。
export function stopTarget(dir, threadId) {
  if (!dir || !THREAD_ID.test(threadId ?? '')) return null;
  try { return fs.readFileSync(path.join(dir, `${threadId}.stop`), 'utf8').trim() || null; } catch { return null; }
}

export const STOP_INSTRUCTION = '用户刚从手机发了 /停止，要求你停下这一轮。不要再调用任何工具，也不要开始新的步骤。'
  + '直接写最终答复，用一两句话说明已经停下、停在哪一步、有没有做了一半的改动。';

export function stopOutput(event) {
  if (event !== 'PostToolUse') return null;
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: STOP_INSTRUCTION } };
}

function joinBodies(rows) {
  return rows.map((row) => row.body || row.text || '').filter(Boolean).join('\n\n---\n\n');
}

// 钩子只能交给 Codex 文字，图片没法像排队时那样直接附上，只能给路径。
function imageHint(rows) {
  const hasImage = rows.some((row) => {
    try { return JSON.parse(row.images || '[]').length > 0; } catch { return false; }
  });
  return hasImage ? '\n\n消息里的图片已存到本机，路径在「（附件，已存到本机）」下面。要看图时用看图工具（view_image）打开这些路径。' : '';
}

// 钩子的输出。没有要插的消息时返回 null，钩子什么也不输出。
export function steerOutput(event, rows, prior) {
  if (!rows.length) return null;
  const bodies = joinBodies(rows) + imageHint(rows);
  if (event === 'PostToolUse') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: `用户在你处理这一轮时，又从手机发来了下面的消息。这是本人发的，和这一轮开头的消息同等对待。请把它纳入当前任务，最终答复要一并回应。\n\n${bodies}`,
      },
    };
  }
  if (event === 'Stop') {
    const lead = prior
      ? '用户又从手机发来了下面的消息。你上面的答复已经发到手机上了，请接着回复这条，不用重复上面的内容。'
      : '用户又从手机发来了下面的消息，请接着回复。';
    return { decision: 'block', reason: `${lead}\n\n${bodies}` };
  }
  return null;
}

// 项目里的 .codex/hooks.json。命令指向固定的脚本，脚本内容更新不改变钩子的哈希，不用重新信任。
export function hooksConfig({ nodePath, hookScript }) {
  const command = `${nodePath} "${hookScript}"`;
  return {
    description: '飞书和微信入口：Codex 正在处理时，把手机上新发来的消息插进当前这一轮。由 bridge/bin/codex-im.mjs hooks install 生成。',
    hooks: {
      PostToolUse: [{ hooks: [{ type: 'command', command, timeout: 10, additionalContextLimit: 20000 }] }],
      Stop: [{ hooks: [{ type: 'command', command, timeout: 10 }] }],
    },
  };
}
