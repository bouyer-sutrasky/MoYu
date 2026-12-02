import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ATTACHMENT_IMAGE_TYPES,
  ATTACHMENT_TEXT_EXTENSIONS,
  attachmentLimits,
  type ChatMessage,
  type ChatProfile,
} from '@moyu/contracts';
import { api, ApiClientError } from '../lib/api';
import { Icon } from '../components/Icon';
import work from './WorkspaceShell.module.css';
import styles from './ChatPane.module.css';

const mediaUrl = (image: string) => '/api/v1/chat/media/' + image;
const attachmentAccept = [...ATTACHMENT_IMAGE_TYPES, ...ATTACHMENT_TEXT_EXTENSIONS].join(',');
const fileUrl = (id: string) => '/api/v1/chat/files/' + id;
const accept = 'image/jpeg,image/png,image/gif,image/webp';
const messageOf = (err: unknown) => (err instanceof Error ? err.message : '请求失败，请重试');
function useChatError(onSessionLost: () => void) {
  const [error, setError] = useState('');
  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiClientError && err.status === 401) onSessionLost();
      else setError(messageOf(err));
    },
    [onSessionLost],
  );
  return { error, setError, handle };
}
export function Avatar({ image, bot = false }: { image?: string | null; bot?: boolean }) {
  if (image || bot)
    return (
      <img
        className={styles.avatar}
        alt={bot ? '机器人头像' : '我的头像'}
        src={image ? mediaUrl(image) : '/moyu-icon.png'}
      />
    );
  return (
    <span className={styles.avatar} aria-label="我的头像">
      我
    </span>
  );
}
async function upload(file: File) {
  if (file.size > 8 * 1024 * 1024) throw new Error('图片最大为 8 MiB');
  return (await api.chatUpload(file)).image;
}
export function ChatAvatars({ onSessionLost }: { onSessionLost: () => void }) {
  const [profile, setProfile] = useState<ChatProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const { error, setError, handle } = useChatError(onSessionLost);
  useEffect(() => {
    let alive = true;
    api
      .chatProfile()
      .then((p) => {
        if (alive) setProfile(p);
      })
      .catch((e) => {
        if (alive) handle(e);
      });
    return () => {
      alive = false;
    };
  }, [handle]);
  async function change(field: 'botAvatar' | 'userAvatar', file: File | null) {
    setBusy(true);
    setError('');
    try {
      setProfile(await api.setChatAvatar(field, file ? await upload(file) : null));
    } catch (e) {
      handle(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className={styles.preferences}>
      {(['botAvatar', 'userAvatar'] as const).map((field) => (
        <div key={field} className={styles.preference}>
          <Avatar image={profile?.[field]} bot={field === 'botAvatar'} />
          <strong>{field === 'botAvatar' ? '机器人头像' : '我的头像'}</strong>
          <label className={styles.fileButton}>
            更换头像
            <input
              type="file"
              aria-label={field === 'botAvatar' ? '更换机器人头像' : '更换我的头像'}
              accept={accept}
              disabled={busy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void change(field, f);
              }}
            />
          </label>
          {profile?.[field] && (
            <button
              type="button"
              className={work.secondaryButton}
              disabled={busy}
              onClick={() => void change(field, null)}
            >
              恢复默认
            </button>
          )}
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
function mergeMessages(previous: ChatMessage[], incoming: ChatMessage[]) {
  const entries = new Map(previous.map((m) => [m.id, m]));
  incoming.forEach((m) => entries.set(m.id, m));
  return [...entries.values()].sort((a, b) => a.id - b.id);
}
export function ChatPane({
  onSessionLost,
  onSettings,
}: {
  onSessionLost: () => void;
  onSettings: () => void;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [profile, setProfile] = useState<ChatProfile | null>(null);
  const [older, setOlder] = useState(false);
  const [paging, setPaging] = useState(false);
  const [status, setStatus] = useState('');
  const [connection, setConnection] = useState('');
  const [text, setText] = useState('');
  const [sticker, setSticker] = useState('');
  const [picker, setPicker] = useState(false);
  const [choices, setChoices] = useState<{ image: string; label: string }[]>([]);
  const [showCount, setShowCount] = useState(18);
  const [files, setFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const { error, setError, handle } = useChatError(onSessionLost);
  const retry = useRef(crypto.randomUUID());
  const fileRef = useRef<HTMLInputElement>(null);
  const stick = useRef(true);
  const list = useRef<HTMLDivElement>(null);
  const initial = useRef(true);
  const prepend = useRef<{ height: number; top: number } | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const page = await api.chatMessages();
        if (!alive) return;
        setProfile(page.profile);
        setConnection('');
        setStatus(page.busy ? '对方正在输入…' : page.error || '');
        setMessages((old) => mergeMessages(old, page.messages));
        if (initial.current) {
          setOlder(page.hasOlder);
          initial.current = false;
        }
      } catch (e) {
        if (alive) {
          if (e instanceof ApiClientError && e.status === 401) onSessionLost();
          else setConnection(messageOf(e));
        }
      }
      if (alive) timer = setTimeout(() => void poll(), document.hidden ? 10000 : 1800);
    }
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [onSessionLost]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    if (prepend.current) {
      el.scrollTop = prepend.current.top + el.scrollHeight - prepend.current.height;
      prepend.current = null;
    } else if (stick.current) el.scrollTop = el.scrollHeight;
  }, [messages]);
  async function loadOlder() {
    if (!messages[0]) return;
    setPaging(true);
    try {
      const page = await api.chatMessages(messages[0].id);
      if (list.current)
        prepend.current = { height: list.current.scrollHeight, top: list.current.scrollTop };
      setMessages((old) => mergeMessages(old, page.messages));
      setOlder(page.hasOlder);
    } catch (e) {
      handle(e);
    } finally {
      setPaging(false);
    }
  }
  function addFiles(selected: FileList | null) {
    const next = [...files, ...Array.from(selected || [])];
    if (
      next.length > attachmentLimits.maxFilesPerMessage ||
      next.some((file) => file.size > attachmentLimits.maxFileBytes) ||
      next.reduce((sum, file) => sum + file.size, 0) > attachmentLimits.maxTotalBytesPerMessage
    ) {
      setError('最多添加 20 个附件，单个最大 10 MiB，总大小最多 25 MiB');
      return;
    }
    setFiles(next);
    setError('');
    retry.current = crypto.randomUUID();
  }
  async function send() {
    if (sending || (!text.trim() && !files.length && !sticker)) return;
    setSending(true);
    setError('');
    try {
      const uploaded = [];
      for (const file of files) uploaded.push((await api.chatUploadFile(file)).id);
      const msg = await api.sendChat({
        requestId: retry.current,
        text: text.trim(),
        image: sticker || null,
        ...(uploaded.length ? { files: uploaded } : {}),
      });
      stick.current = true;
      setMessages((old) => mergeMessages(old, [msg]));
      setText('');
      setFiles([]);
      setSticker('');
      retry.current = crypto.randomUUID();
      setStatus('等待回复…');
    } catch (e) {
      handle(e);
    } finally {
      setSending(false);
    }
  }
  return (
    <section className={styles.chat} aria-label="机器人聊天">
      <header className={styles.header}>
        <Avatar image={profile?.botAvatar} bot />
        <strong>{profile?.botName || '机器人'}</strong>
        <button
          type="button"
          className={work.secondaryButton}
          onClick={onSettings}
          aria-label="聊天设置"
        >
          <Icon name="settings" size={16} />
        </button>
      </header>
      <div
        className={styles.stream}
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {older && (
          <button
            className={work.secondaryButton}
            disabled={paging}
            onClick={() => void loadOlder()}
          >
            查看更早消息
          </button>
        )}
        {!messages.length && (
          <p className={styles.empty}>
            {connection || (!profile ? '正在连接…' : '发送第一条消息')}
          </p>
        )}
        {messages.map((m) => (
          <article key={m.id} className={styles.row} data-self={m.self}>
            <Avatar bot={m.self} image={m.self ? profile?.botAvatar : profile?.userAvatar} />
            <div className={work.messageBubble + ' ' + (!m.self ? work.messageBubbleInbound : '')}>
              <div className={work.messageMeta}>
                <span>{m.self ? profile?.botName : '你'}</span>
                <time dateTime={new Date(m.at).toISOString()}>
                  {new Date(m.at).toLocaleTimeString('zh-CN', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </time>
              </div>
              {m.image && (
                <a href={mediaUrl(m.image)} target="_blank" rel="noreferrer">
                  <img
                    className={styles.picture}
                    src={mediaUrl(m.image)}
                    alt="聊天图片或表情包"
                    onLoad={() => {
                      if (stick.current && list.current)
                        list.current.scrollTop = list.current.scrollHeight;
                    }}
                  />
                </a>
              )}
              {m.files?.map((file, index) =>
                file.kind === 'image' ? (
                  <a key={index} href={fileUrl(file.id)} target="_blank" rel="noreferrer">
                    <img
                      className={styles.picture}
                      src={fileUrl(file.id)}
                      alt={file.name}
                      onLoad={() => {
                        if (stick.current && list.current)
                          list.current.scrollTop = list.current.scrollHeight;
                      }}
                    />
                  </a>
                ) : (
                  <a
                    className={styles.attachmentLink}
                    key={index}
                    href={fileUrl(file.id)}
                    download={file.name}
                  >
                    <Icon name="file" size={16} />
                    {file.name}
                  </a>
                ),
              )}
              {(!m.image || !/^\[(图片|表情包)(:.*)?\]$/.test(m.text)) && (
                <div className={styles.text}>{m.text}</div>
              )}
            </div>
          </article>
        ))}
      </div>
      <div className={styles.footer}>
        <div role="status" className={styles.status}>
          {error || connection || status}
        </div>
        {picker && (
          <div className={styles.stickers} aria-label="表情包">
            {choices.slice(0, showCount).map((s) => (
              <button
                key={s.image}
                type="button"
                onClick={() => {
                  setSticker(s.image);
                  setPicker(false);
                  retry.current = crypto.randomUUID();
                }}
              >
                <img loading="lazy" src={mediaUrl(s.image)} alt={s.label} />
              </button>
            ))}
            {choices.length > showCount && (
              <button type="button" onClick={() => setShowCount((n) => n + 18)}>
                更多
              </button>
            )}
            {!choices.length && <span>暂无本地收藏表情</span>}
          </div>
        )}
        {files.length > 0 && (
          <ul className={styles.pendingAttachments} aria-label="待发送附件">
            {files.map((file, index) => (
              <li key={index}>
                <button
                  type="button"
                  disabled={sending}
                  className={work.secondaryButton}
                  onClick={() => {
                    setFiles((previous) => previous.filter((_, i) => i !== index));
                    retry.current = crypto.randomUUID();
                  }}
                >
                  移除 {file.name} ×
                </button>
              </li>
            ))}
          </ul>
        )}
        {sticker && (
          <button
            disabled={sending}
            className={work.secondaryButton}
            onClick={() => {
              setSticker('');
              retry.current = crypto.randomUUID();
            }}
          >
            移除所选表情 ×
          </button>
        )}
        <div className={styles.composerRow}>
          <button
            type="button"
            className={styles.roundButton}
            disabled={sending}
            aria-label={picker ? '收起表情' : '选择表情'}
            aria-expanded={picker}
            title="选择表情"
            onClick={async () => {
              if (picker) {
                setPicker(false);
                return;
              }
              try {
                if (!choices.length) setChoices((await api.chatStickers()).stickers);
                setPicker(true);
              } catch (e) {
                handle(e);
              }
            }}
          >
            <Icon name="smile" size={22} />
          </button>
          <form
            className={styles.composer}
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <textarea
              rows={2}
              aria-label="聊天消息"
              placeholder="发消息…"
              value={text}
              maxLength={6000}
              disabled={sending}
              onChange={(e) => {
                setText(e.target.value);
                retry.current = crypto.randomUUID();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <button
              type="submit"
              className={work.primaryButton}
              disabled={sending || (!text.trim() && !files.length && !sticker)}
            >
              发送
            </button>
          </form>
          <input
            ref={fileRef}
            className={styles.uploadInput}
            type="file"
            aria-label="选择附件文件"
            accept={attachmentAccept}
            multiple
            disabled={sending}
            onChange={(e) => {
              addFiles(e.currentTarget.files);
              e.currentTarget.value = '';
            }}
          />
          <button
            type="button"
            className={styles.roundButton}
            disabled={sending}
            aria-label="添加附件"
            title="添加附件"
            onClick={() => fileRef.current?.click()}
          >
            <Icon name="plus" size={22} />
          </button>
        </div>
      </div>
    </section>
  );
}
