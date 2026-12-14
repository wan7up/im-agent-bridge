import { execFile, spawn } from 'node:child_process';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { CODEX_CLI } from './paths.mjs';

const run = promisify(execFile);

function childEnv() {
  const keep = ['HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', 'CODEX_HOME', 'CODEX_SQLITE_HOME'];
  const env = { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };
  for (const key of keep) if (process.env[key]) env[key] = process.env[key];
  return env;
}

// 本机 Codex App Server 的 stdio JSON-RPC 客户端。
// 桥接程序只用它读会话、建会话和排队消息，从不在这个进程里恢复会话或开始新一轮，
// 所以会话始终由桌面端执行，原生工具和项目归属都保持不变。
export class AppServer {
  constructor({ cli = CODEX_CLI, name = 'codex_im_bridge', log } = {}) {
    this.cli = cli;
    this.name = name;
    this.log = log;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.ready = null;
  }

  start() {
    if (this.ready) return this.ready;
    const child = spawn(this.cli, ['app-server', '--stdio'], {
      cwd: '/',
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.child = child;
    const lines = readline.createInterface({ input: child.stdout });
    lines.on('line', (line) => this.#onLine(line));
    const fail = (error) => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(error);
      }
      this.pending.clear();
      if (this.child === child) {
        this.child = null;
        this.ready = null;
      }
    };
    child.on('error', fail);
    child.on('exit', (code, signal) => fail(new Error(`App Server 已退出 (${code ?? signal})`)));
    child.stdin.on('error', () => {});
    this.ready = (async () => {
      await this.#request('initialize', {
        clientInfo: { name: this.name, version: '0.1.0' },
        capabilities: { experimentalApi: true },
      }, 30000);
      this.#send({ method: 'initialized' });
    })();
    this.ready.catch(() => this.close());
    return this.ready;
  }

  async call(method, params = {}, timeoutMs = 30000) {
    await this.start();
    return this.#request(method, params, timeoutMs);
  }

  close() {
    const child = this.child;
    this.child = null;
    this.ready = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      try { child.stdin.end(); } catch {}
    });
  }

  #send(message) {
    if (!this.child) throw new Error('App Server 未启动');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #request(method, params, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.#send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  #onLine(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id != null && message.method) {
      // 服务端发来的请求（例如审批）。读写进程不跑任务，统一拒绝。
      try { this.#send({ id: message.id, error: { code: -32601, message: 'not supported by codex-im bridge' } }); } catch {}
      return;
    }
    if (message.id == null) return;
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      const error = new Error(`${entry.method}: ${message.error.message || JSON.stringify(message.error)}`);
      error.rpc = message.error;
      entry.reject(error);
    } else {
      entry.resolve(message.result);
    }
  }
}

// 面向桥接逻辑的 Codex 操作。reader 是常驻的 App Server 连接，只做读取和排队。
export class CodexGateway {
  constructor({ cli = CODEX_CLI, log, openUrl } = {}) {
    this.cli = cli;
    this.log = log;
    this.reader = new AppServer({ cli, name: 'codex_im_bridge', log });
    this.openUrl = openUrl || ((url) => run('/usr/bin/open', ['-g', url]));
  }

  close() {
    this.reader.close();
  }

  // 新会话用一次性的 App Server 进程创建，建完立即退出，避免这个进程持有会话。
  // 桌面端在被唤醒时恢复它，并按工作目录归入本项目。
  // 必须等这个进程完全退出再排队消息，否则它会抢先在自己进程里开跑这一轮。
  async createThread({ cwd, title }) {
    const creator = new AppServer({ cli: this.cli, name: 'codex_im_bridge_create', log: this.log });
    try {
      const { thread } = await creator.call('thread/start', { cwd, threadSource: 'codex_im_bridge' }, 60000);
      if (title) await creator.call('thread/name/set', { threadId: thread.id, name: title });
      return { id: thread.id, cwd: thread.cwd };
    } finally {
      await creator.close();
    }
  }

  async readThread(threadId) {
    const { thread } = await this.reader.call('thread/read', { threadId, includeTurns: false });
    return thread;
  }

  // 图片同时以 localImage 附上，Codex 能直接看图。路径也写在正文里，便于它用别的工具处理。
  async queueMessage({ threadId, clientId, text, images = [] }) {
    const input = [{ type: 'text', text, text_elements: [] }, ...images.map((file) => ({ type: 'localImage', path: file }))];
    const result = await this.reader.call('thread/queue/add', {
      threadId,
      clientUserMessageId: clientId,
      input,
    });
    return result.queuedSubmission?.id ?? null;
  }

  async queuedClientIds(threadId) {
    const ids = new Set();
    let cursor = null;
    for (let page = 0; page < 5; page += 1) {
      const result = await this.reader.call('thread/queue/list', { threadId, limit: 50, cursor });
      for (const entry of result.data) ids.add(entry.clientUserMessageId);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return ids;
  }

  // 从会话的队列里删掉还没开始处理的消息，返回删掉的 clientId。已经离开队列的不在其中。
  async removeQueued(threadId, clientIds) {
    const wanted = new Set(clientIds);
    const removed = new Set();
    const result = await this.reader.call('thread/queue/list', { threadId, limit: 50, cursor: null });
    for (const entry of result.data) {
      if (!wanted.has(entry.clientUserMessageId)) continue;
      const { deleted } = await this.reader.call('thread/queue/delete', { threadId, queuedSubmissionId: entry.id });
      if (deleted) removed.add(entry.clientUserMessageId);
    }
    return removed;
  }

  // 在最近的条目里按 clientId 找到用户消息所在的轮次。
  async findTurnsByClientId(threadId, clientIds, pages = 3) {
    const wanted = new Set(clientIds);
    const found = new Map();
    let cursor = null;
    for (let page = 0; page < pages && found.size < wanted.size; page += 1) {
      const result = await this.reader.call('thread/items/list', { threadId, limit: 100, sortDirection: 'desc', cursor });
      for (const entry of result.data) {
        const item = entry.item;
        if (item.type === 'userMessage' && wanted.has(item.clientId) && !found.has(item.clientId)) {
          found.set(item.clientId, entry.turnId);
        }
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return found;
  }

  // 返回轮次信息，并附上比它更新的轮次数量 newer。
  // 独立进程读到的进行中轮次显示为 interrupted 且没有 completedAt，判断完成要看 completedAt。
  async turnStatuses(threadId, turnIds, pages = 3) {
    const wanted = new Set(turnIds);
    const found = new Map();
    let cursor = null;
    let seen = 0;
    for (let page = 0; page < pages && found.size < wanted.size; page += 1) {
      const result = await this.reader.call('thread/turns/list', { threadId, limit: 30, sortDirection: 'desc', itemsView: 'notLoaded', cursor });
      for (const turn of result.data) {
        if (wanted.has(turn.id)) found.set(turn.id, { ...turn, newer: seen });
        seen += 1;
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return found;
  }

  // 预览只查末尾几项，避免长任务每轮扫描全部工具记录。
  async latestFinal(threadId, turnId) {
    const { data } = await this.reader.call('thread/items/list', {
      threadId, turnId, sortDirection: 'desc', limit: 5,
    }, 3000);
    return data.find(e => e.turnId === turnId && e.item.type === 'agentMessage'
      && e.item.phase === 'final_answer')?.item.text;
  }

  async turnItems(threadId, turnId) {
    const items = [];
    let cursor = null;
    for (let page = 0; page < 10; page += 1) {
      const result = await this.reader.call('thread/items/list', { threadId, turnId, limit: 100, cursor });
      for (const entry of result.data) items.push(entry.item);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return items;
  }

  // 本项目的钩子及其信任状态。
  async projectHooks(cwd) {
    const result = await this.reader.call('hooks/list', { cwds: [cwd] });
    return result.data?.[0] ?? { hooks: [], warnings: [], errors: [] };
  }

  // 和 CLI 的 /hooks、桌面端「设置 > Hooks」的信任操作一样，把钩子当前的哈希记进用户配置。
  // 已加载的会话沿用加载时的钩子，新开或重新加载的会话才用上。
  async trustHooks(hooks) {
    if (!hooks.length) return;
    const value = Object.fromEntries(hooks.map((hook) => [hook.key, { trusted_hash: hook.currentHash }]));
    await this.reader.call('config/batchWrite', {
      edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }],
      reloadUserConfig: false,
    });
  }

  // 让桌面端恢复一个有排队消息的会话。桌面端只恢复会话，不切换窗口里正在看的页面。
  async wake(threadId) {
    if (!/^[0-9a-f-]{36}$/i.test(threadId)) throw new Error('会话 ID 格式不对');
    await this.openUrl(`codex://threads/wake/${threadId}`);
  }
}
