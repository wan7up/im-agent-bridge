// 不联网，不从工具输出、对话记录或日志提取正文。
import { Store } from '../src/store.mjs';
import { DB_PATH, STEER_DIR } from '../src/paths.mjs';
import { stageParagraph } from '../src/feishu-stream.mjs';

let text = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) text += chunk;
const store = new Store(DB_PATH);
try {
  if (!stageParagraph(store, process.env.CODEX_THREAD_ID, text, STEER_DIR)) process.exitCode = 1;
} finally {
  store.close();
}
