import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// 同一个飞书应用只允许一个进程连长连接。飞书会把每条消息随机推给其中一条连接，多开会丢消息。
// 做法同 Hermes 的 acquire_scoped_lock：锁文件里记 pid，进程不在了就接管。
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') return false;
  }
  // pid 可能被别的程序复用，确认它确实是桥接程序。
  try {
    const command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    return /codex-im/.test(command);
  } catch {
    return false;
  }
}

export function acquireLock(dir, name) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${name.replace(/[^\w.-]/g, '_')}.lock`);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(file, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
      return {
        ok: true,
        release() {
          try {
            if (Number.parseInt(fs.readFileSync(file, 'utf8'), 10) === process.pid) fs.unlinkSync(file);
          } catch {}
        },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const holder = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
      if (holder === process.pid) return { ok: true, release() { try { fs.unlinkSync(file); } catch {} } };
      if (alive(holder)) return { ok: false, holder };
      fs.unlinkSync(file);
    }
  }
  return { ok: false, holder: null };
}
