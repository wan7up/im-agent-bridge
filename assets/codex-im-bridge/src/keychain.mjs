import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { KEYCHAIN_SERVICE } from './paths.mjs';

const run = promisify(execFile);

function quote(value) {
  return `"${String(value).replace(/(["\\])/g, '\\$1')}"`;
}

// 通过 `security -i` 从标准输入写入，避免密钥出现在进程参数里。
export function setSecret(account, secret, service = KEYCHAIN_SERVICE) {
  if (!/^[\x21-\x7e]+$/.test(secret)) throw new Error('密钥只能包含可见 ASCII 字符');
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 && !/error/i.test(stderr)) resolve();
      else reject(new Error(`写入钥匙串失败：${stderr.trim() || code}`));
    });
    child.stdin.end(`add-generic-password -U -a ${quote(account)} -s ${quote(service)} -w ${quote(secret)}\n`);
  });
}

export async function getSecret(account, service = KEYCHAIN_SERVICE) {
  try {
    const { stdout } = await run('/usr/bin/security', ['find-generic-password', '-a', account, '-s', service, '-w']);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function deleteSecret(account, service = KEYCHAIN_SERVICE) {
  try {
    await run('/usr/bin/security', ['delete-generic-password', '-a', account, '-s', service]);
    return true;
  } catch {
    return false;
  }
}
