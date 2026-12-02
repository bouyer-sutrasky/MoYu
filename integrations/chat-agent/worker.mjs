import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';

// The engine is installed alongside the original bot on the deployment host.
const engine = process.env.MOYU_AGENT_ROOT || '/opt/qq-agent';
const state = process.env.QQ_AGENT_DATA_DIR;
if (!state || path.resolve(state) === path.join(engine, 'data'))
  throw new Error('Dedicated Chat state required');
const moduleFrom = (name) => import(pathToFileURL(path.join(engine, 'src', name + '.js')).href);
const [
  { ChatStore },
  { MemoryStore },
  { SessionRegistry },
  { Orchestrator },
  { SendQueue },
  { StickerManager },
  { getConfig },
  { detectImageType },
  { safeFetchBinary },
  { loadPlugins },
] = await Promise.all(
  [
    'store',
    'memory',
    'sessions',
    'orchestrator',
    'sender',
    'sticker-manager',
    'config',
    'image-type',
    'safe-fetch',
    'plugin-loader',
  ].map(moduleFrom),
);

const cfg = getConfig();
if (!cfg.api?.model) throw new Error('Chat model is not configured');
const store = new ChatStore();
const sessions = new SessionRegistry();
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const digest = /^[a-f0-9]{64}$/;
const imageLimit = 8 * 1024 * 1024;
const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};
const ownerDir = (id) => path.join(state, 'web', id);
const library = new Map();
const mediaFile = (id, hash) => library.get(hash)?.file || path.join(ownerDir(id), hash);
const chatKey = (id) => 'private:' + id;
function atomic(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, bytes, { mode: 0o600 });
  fs.renameSync(temp, file);
}
function saveImage(id, bytes) {
  if (!bytes.length || bytes.length > imageLimit) fail(413, '图片最大为 8 MiB');
  if (!detectImageType(bytes)) fail(422, '请选择 PNG、JPEG、WebP 或 GIF');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const file = mediaFile(id, hash);
  if (!fs.existsSync(file)) atomic(file, bytes);
  return hash;
}
function profile(id) {
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(path.join(ownerDir(id), 'profile.json'), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return { botName: cfg.persona?.botName || '机器人', userAvatar: null, botAvatar: null, ...data };
}
const transport = {
  selfId: 'moyu',
  selfNickname: cfg.persona?.botName,
  connected: true,
  async call() {
    throw new Error('MoYu 独立聊天通道');
  },
  async sendText(kind, id) {
    if (kind !== 'private' || !uuid.test(id)) throw new Error('Unknown chat');
    return { message_id: randomUUID() };
  },
  async sendImage(kind, id, ref) {
    if (kind !== 'private' || !uuid.test(id)) throw new Error('Unknown chat');
    let bytes;
    if (ref.startsWith('file:')) {
      const file = fs.realpathSync(fileURLToPath(ref));
      const roots = ['sticker-images', 'whale-memes/tmp'].map(
        (d) => path.join(state, d) + path.sep,
      );
      if (!roots.some((root) => file.startsWith(root)) || fs.statSync(file).size > imageLimit)
        throw new Error('Invalid image file');
      bytes = fs.readFileSync(file);
    } else if (ref.startsWith('base64://')) {
      bytes = Buffer.from(ref.slice(9), 'base64');
    } else {
      bytes = (await safeFetchBinary(ref, imageLimit)).buffer;
    }
    const hash = saveImage(id, bytes);
    return { message_id: 'image:' + hash + ':' + randomUUID() };
  },
  sendSticker(...args) {
    return this.sendImage(...args);
  },
};
const stickers = new StickerManager(transport);
// Index verified local images only. Expired QQ CDN links are never required by the picker.
for (const sticker of stickers.entries) {
  if (!sticker.url?.startsWith('file:')) continue;
  try {
    const file = fs.realpathSync(fileURLToPath(sticker.url));
    if (
      !file.startsWith(path.join(state, 'sticker-images') + path.sep) ||
      fs.statSync(file).size > imageLimit
    )
      continue;
    const bytes = fs.readFileSync(file);
    if (!detectImageType(bytes)) continue;
    const hash = createHash('sha256').update(bytes).digest('hex');
    library.set(hash, {
      file,
      label: String(sticker.localNote || sticker.desc || '表情包').slice(0, 80),
    });
  } catch {
    /* Missing legacy sticker files are skipped. */
  }
}
stickers.sync = async () => ({ entries: stickers.entries, fromCache: true });
const sender = new SendQueue({ onebot: transport, store });
await loadPlugins({ log: () => {} });
const errors = new Map();
function emit(type, data) {
  if (type === 'session-end' && data.status === 'error')
    errors.set(data.chatKey, '机器人回复失败，请重新发送。');
  if (type === 'session-start') errors.delete(data.chatKey);
}
const agent = new Orchestrator({
  emit,
  store,
  memory: new MemoryStore(),
  sessions,
  stickers,
  sender,
  onebot: transport,
});
const allowedTools = new Set([
  'send_message',
  'send_sticker',
  'list_stickers',
  'get_message_images',
  'get_recent_messages',
  'send_image',
  'finish',
]);
agent.toolDefs = agent.toolDefs.filter(
  (tool) => allowedTools.has(tool.id) || tool.skillId === 'whale-memes',
);
const vision = agent.toolDefs.find((tool) => tool.id === 'get_message_images');
if (!vision) throw new Error('Image tool missing');
agent.toolDefs = agent.toolDefs.map((tool) =>
  tool !== vision
    ? tool
    : {
        ...vision,
        async execute(ctx, args) {
          const entry = store.findByMid(ctx.chatKey, args.messageId);
          const hash = entry?.media?.[0]?.file;
          if (!digest.test(hash || '')) return { content: '这条消息没有图片' };
          const bytes = fs.readFileSync(mediaFile(ctx.chatId, hash));
          const url = 'data:' + detectImageType(bytes).mime + ';base64,' + bytes.toString('base64');
          return {
            content: [
              { type: 'text', text: '用户发送的图片' },
              { type: 'image_url', image_url: { url } },
            ],
          };
        },
      },
);
function project(entry) {
  const image = entry.self
    ? /^image:([0-9a-f]{64}):/.exec(String(entry.mid))?.[1]
    : entry.media?.[0]?.file;
  return {
    id: entry.id,
    self: entry.self,
    text: !entry.self && image ? entry.text.replace(/\n?\[图片\]$/, '') : entry.text,
    image: image || null,
    at: entry.ts,
  };
}
async function body(req, limit) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) fail(413, '文件太大');
    parts.push(part);
  }
  return Buffer.concat(parts);
}
const service = http.createServer(async (req, res) => {
  const json = (status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  try {
    const url = new URL(req.url, 'http://localhost');
    const [, id, action, arg] = url.pathname.split('/');
    if (!uuid.test(id)) fail(404, '未知会话');
    const key = chatKey(id);
    if (req.method === 'GET' && action === 'messages') {
      const before = Number(url.searchParams.get('before')) || Infinity;
      const all = store
        .recent(key, { limit: Number.MAX_SAFE_INTEGER })
        .filter((m) => m.id < before);
      return json(200, {
        messages: all.slice(-60).map(project),
        hasOlder: all.length > 60,
        error: errors.get(key) || null,
        busy: agent.pendingWake.has(key) || agent.runningChats.has(key),
        profile: profile(id),
      });
    }
    if (req.method === 'GET' && action === 'stickers')
      return json(200, {
        stickers: Array.from(library, ([image, { label }]) => ({ image, label })),
      });
    if (req.method === 'GET' && action === 'profile') return json(200, profile(id));
    if (req.method === 'GET' && action === 'media' && digest.test(arg)) {
      const file = mediaFile(id, arg);
      if (!fs.existsSync(file)) fail(404, '图片不存在');
      const bytes = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': detectImageType(bytes).mime });
      return res.end(bytes);
    }
    if (req.method === 'POST' && action === 'media')
      return json(201, { image: saveImage(id, await body(req, imageLimit)) });
    const input = JSON.parse((await body(req, 48 * 1024)).toString() || '{}');
    if (req.method === 'PUT' && action === 'profile') {
      if (!['userAvatar', 'botAvatar'].includes(input.field)) fail(422, '未知头像');
      if (
        input.image !== null &&
        (!digest.test(input.image) || !fs.existsSync(mediaFile(id, input.image)))
      )
        fail(422, '图片不存在');
      const next = { ...profile(id), [input.field]: input.image };
      atomic(path.join(ownerDir(id), 'profile.json'), JSON.stringify(next));
      return json(200, next);
    }
    if (req.method === 'POST' && action === 'messages') {
      const { requestId, image } = input;
      if (!uuid.test(requestId) || typeof input.text !== 'string' || input.text.length > 6000)
        fail(422, '消息无效');
      const text = [input.text.trim(), image ? '[图片]' : ''].filter(Boolean).join('\n');
      if (!text || (image != null && (!digest.test(image) || !fs.existsSync(mediaFile(id, image)))))
        fail(422, '消息内容无效');
      const prev = store.findByMid(key, requestId);
      if (prev && (prev.text !== text || (prev.media?.[0]?.file || null) !== (image || null)))
        fail(409, '消息编号冲突');
      if (prev) return json(200, project(prev));
      fs.mkdirSync(ownerDir(id), { recursive: true });
      const entry = store.appendIncoming(key, {
        mid: requestId,
        senderId: id,
        senderName: '你',
        text,
        media: image ? [{ kind: 'image', file: image, url: 'moyu:' + image }] : [],
      });
      agent.onIncoming(key, entry);
      return json(201, project(entry));
    }
    fail(404, '未知请求');
  } catch (error) {
    json(error.status || 500, { error: error.status ? error.message : '机器人处理请求失败' });
  }
});
service.listen(process.env.LISTEN_FDS === '1' ? { fd: 3 } : process.env.MOYU_CHAT_SOCKET);
fs.mkdirSync(path.join(state, 'web'), { recursive: true });
for (const dir of fs.readdirSync(path.join(state, 'web'), { withFileTypes: true })) {
  if (!dir.isDirectory() || !uuid.test(dir.name)) continue;
  const key = chatKey(dir.name);
  const [entry] = store.peekUnread(key, 1);
  if (entry) agent.onIncoming(key, entry);
}
