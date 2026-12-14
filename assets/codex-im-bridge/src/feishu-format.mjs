// 飞书消息的解析和发送格式。都是纯函数，便于测试。
// 做法参考了 Hermes（plugins/platforms/feishu/adapter.py）和 OpenClaw 飞书插件（messaging/converters、outbound/send）。

export const MAX_CHUNK = 4000;

// 回复里出现这些写法才按 markdown 发 post，否则发纯文本。整条答复只判断一次，分段后格式保持一致。
const MARKDOWN_HINT = new RegExp([
  String.raw`(^\|.*\|\s*\n\|[-:|\s]+\|)`,
  String.raw`(^#{1,6}\s)`,
  String.raw`(^\s*[-*]\s)`,
  String.raw`(^\s*\d+\.\s)`,
  String.raw`(^\s*---+\s*$)`,
  '(```)',
  String.raw`(` + '`' + String.raw`[^` + '`' + String.raw`\n]+` + '`' + ')',
  String.raw`(\*\*[^*\n].+?\*\*)`,
  String.raw`(~~[^~\n].+?~~)`,
  String.raw`(<u>.+?</u>)`,
  String.raw`(\[[^\]]+\]\([^)]+\))`,
  String.raw`(^>\s)`,
].join('|'), 'm');

const FENCE_OPEN = /^```([^\n`]*)\s*$/;
const FENCE_CLOSE = /^```\s*$/;

export function looksLikeMarkdown(text) {
  return MARKDOWN_HINT.test(String(text || ''));
}

// 代码块单独占一行 md 元素。飞书的 md 渲染在代码块和正文混在一个元素里时会吞掉后面的内容。
export function postRows(text) {
  const content = String(text || '');
  if (!content.includes('```')) return [[{ tag: 'md', text: content }]];
  const rows = [];
  let current = [];
  let inCode = false;
  const flush = () => {
    const segment = current.join('\n');
    if (segment.trim()) rows.push([{ tag: 'md', text: segment }]);
    current = [];
  };
  for (const line of content.split('\n')) {
    const isFence = (inCode ? FENCE_CLOSE : FENCE_OPEN).test(line.trim());
    if (isFence && !inCode) flush();
    current.push(line);
    if (isFence) {
      inCode = !inCode;
      if (!inCode) flush();
    }
  }
  flush();
  return rows.length ? rows : [[{ tag: 'md', text: content }]];
}

// post 被飞书拒收时改发纯文本，先去掉 markdown 记号。
export function stripMarkdown(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/^```[^\n]*$/gm, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => `${label} (${url.trim()})`)
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/<u>([\s\S]*?)<\/u>/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 按换行分段。切点落在代码块里时，在段尾补上收尾的 ```，下一段开头重新打开，代码块在两段里都能正常显示。
export function splitText(text, size = MAX_CHUNK) {
  const chunks = [];
  let rest = String(text ?? '');
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = size;
    let chunk = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n/, '');
    const fence = openFence(chunk);
    if (fence !== null) {
      chunk = `${chunk}\n\`\`\``;
      rest = `\`\`\`${fence}\n${rest}`;
    }
    chunks.push(chunk);
  }
  chunks.push(rest);
  return chunks.filter((chunk) => chunk.trim().length);
}

// 返回文本末尾仍未关闭的代码块语言（没有则为空串），全部关闭时返回 null。
function openFence(text) {
  let lang = null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (lang === null) {
      const match = FENCE_OPEN.exec(trimmed);
      if (match) lang = match[1].trim();
    } else if (FENCE_CLOSE.test(trimmed)) {
      lang = null;
    }
  }
  return lang;
}

export function buildPayload(chunk, preferPost) {
  if (preferPost) {
    return { msg_type: 'post', content: JSON.stringify({ zh_cn: { content: postRows(chunk) } }) };
  }
  return { msg_type: 'text', content: JSON.stringify({ text: chunk }) };
}

// ---- 入站消息解析 ----

const KIND_NAMES = { image: '图片', file: '文件', audio: '语音', video: '视频' };

export function kindName(kind) {
  return KIND_NAMES[kind] ?? kind;
}

function parseJson(content) {
  if (content && typeof content === 'object') return content;
  try { return JSON.parse(content || '{}'); } catch { return null; }
}

// 文本里的 @_user_1 换成被 @ 的人名。
function replaceMentions(text, mentions) {
  let out = String(text || '');
  for (const mention of mentions || []) {
    if (mention?.key) out = out.split(mention.key).join(mention.name ? `@${mention.name}` : '');
  }
  return out;
}

function resolvePost(body) {
  if (Array.isArray(body?.content)) return body;
  for (const locale of ['zh_cn', 'en_us', 'ja_jp']) {
    if (Array.isArray(body?.[locale]?.content)) return body[locale];
  }
  return Object.values(body || {}).find((value) => Array.isArray(value?.content)) || {};
}

function collectStrings(value, out, depth = 0) {
  if (depth > 12 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === 'string' && ['text', 'content', 'title'].includes(key) && child.trim()) out.push(child.trim());
    else if (typeof child === 'object') collectStrings(child, out, depth + 1);
  }
}

// 把飞书消息内容整理成文字加附件清单。附件只记 key，下载在后台做。
// 返回 { text, resources: [{ kind, key, name }], merged }，merged 为 true 表示合并转发，需要再拉子消息。
export function parseContent(messageType, content, mentions = []) {
  const body = parseJson(content);
  const resources = [];
  const add = (kind, key, name) => {
    if (!key) return '';
    resources.push({ kind, key, name: name || null });
    const index = resources.filter((r) => r.kind === kind).length;
    return `[${kindName(kind)} ${index}]`;
  };
  if (body === null) return { text: '', resources, merged: false };
  switch (messageType) {
    case 'text':
      return { text: replaceMentions(body.text, mentions).trim(), resources, merged: false };
    case 'post': {
      const post = resolvePost(body);
      const lines = [];
      if (post.title) lines.push(post.title);
      for (const paragraph of post.content || []) {
        const parts = [];
        for (const node of paragraph || []) {
          switch (node?.tag) {
            case 'text': parts.push(replaceMentions(node.text, mentions)); break;
            case 'md': parts.push(node.text ?? ''); break;
            case 'a': parts.push(node.text && node.href && node.text !== node.href ? `[${node.text}](${node.href})` : (node.href || node.text || '')); break;
            case 'at': parts.push(`@${node.user_name || mentions.find((m) => m.id?.open_id === node.user_id)?.name || node.user_id || ''}`); break;
            case 'img': parts.push(add('image', node.image_key)); break;
            case 'media': parts.push(add('video', node.file_key, node.file_name)); break;
            case 'emotion': parts.push(`[${node.emoji_type || '表情'}]`); break;
            case 'hr': parts.push('---'); break;
            case 'code_block': parts.push(`${parts.length ? '\n' : ''}\`\`\`${(node.language || '').toLowerCase()}\n${(node.text || '').replace(/\n$/, '')}\n\`\`\``); break;
            default: if (node?.text) parts.push(node.text);
          }
        }
        lines.push(parts.join(''));
      }
      return { text: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(), resources, merged: false };
    }
    case 'image':
      add('image', body.image_key);
      return { text: '', resources, merged: false };
    case 'file':
      add('file', body.file_key, body.file_name);
      return { text: '', resources, merged: false };
    case 'audio':
      add('audio', body.file_key, body.file_name);
      return { text: '', resources, merged: false };
    case 'media':
      add('video', body.file_key, body.file_name);
      return { text: '', resources, merged: false };
    case 'sticker':
      return { text: '[表情包]', resources, merged: false };
    case 'merge_forward':
      return { text: '', resources, merged: true };
    case 'interactive': {
      const strings = [];
      collectStrings(body, strings);
      const unique = [...new Set(strings)];
      return { text: unique.length ? `[卡片消息]\n${unique.join('\n')}` : '[卡片消息]', resources, merged: false };
    }
    case 'share_chat':
      return { text: '[分享了一个群名片]', resources, merged: false };
    case 'share_user':
      return { text: '[分享了一个联系人名片]', resources, merged: false };
    case 'location':
      return { text: `[位置] ${body.name || ''} ${body.latitude && body.longitude ? `(${body.latitude}, ${body.longitude})` : ''}`.trim(), resources, merged: false };
    default:
      return { text: `[暂不支持的飞书消息类型：${messageType}]`, resources, merged: false };
  }
}

export function safeFileName(name, fallback = 'file') {
  const cleaned = String(name || '')
    .replace(/[\u0000-\u001f\u007f/\\:]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= 80) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  const ext = dot > 0 && cleaned.length - dot <= 10 ? cleaned.slice(dot) : '';
  return cleaned.slice(0, 80 - ext.length) + ext;
}

const IMAGE_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/heic': '.heic', 'image/bmp': '.bmp' };

export function extensionFor(contentType, kind) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (IMAGE_EXT[type]) return IMAGE_EXT[type];
  if (kind === 'image') return '.png';
  if (kind === 'audio') return '.opus';
  if (kind === 'video') return '.mp4';
  return '';
}

export function fileNameFromDisposition(header) {
  if (typeof header !== 'string') return null;
  const match = header.match(/filename\*?=(?:UTF-8'')?["']?([^"';\n]+)/i);
  if (!match) return null;
  try { return decodeURIComponent(match[1].trim()); } catch { return match[1].trim(); }
}
