#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
getent passwd moyu-chat >/dev/null || useradd --system --home-dir /var/lib/moyu-chat --shell /usr/sbin/nologin moyu-chat
install -d -m 0755 /opt/moyu-chat
install -d -m 0700 -o moyu-chat -g moyu-chat /var/lib/moyu-chat
# Initialize once. Subsequent releases keep the owner's profile, history and media.
if [[ ! -f /var/lib/moyu-chat/config.json ]]; then
  python3 - <<'PY'
import json, os, shutil, pwd
from pathlib import Path
src, dst = Path('/opt/qq-agent/data'), Path('/var/lib/moyu-chat')
cfg = json.loads((src/'config.json').read_text(encoding='utf-8-sig'))
settings = {k:cfg[k] for k in ('api','persona','send','store','sticker','skills','wakeDelayMs','drainDelayMs','tools','webSearch') if k in cfg}
# The local model router supplies upstream credentials. Do not copy QQ login or admin credentials.
settings['api']['apiKey'] = ''
settings['api']['visionModel'] = 'deepseek/deepseek-v4.1-flash'
settings['api']['fallbackModels'] = []
for k in ('sticker-images','stickers.json','whale-memes','meme-dict.json'):
    source = src/k
    if source.is_dir(): shutil.copytree(source,dst/k,dirs_exist_ok=True)
    elif source.is_file(): shutil.copyfile(source,dst/k)
identity = pwd.getpwnam('moyu-chat')
for item in dst.rglob('*'):
    os.chown(item, identity.pw_uid, identity.pw_gid)
    item.chmod(0o700 if item.is_dir() else 0o600)
temp = dst/'config.new'
temp.write_text(json.dumps(settings,ensure_ascii=False))
temp.chmod(0o600)
os.chown(temp,identity.pw_uid,identity.pw_gid)
temp.replace(dst/'config.json')
PY
fi
install -m 0644 worker.mjs /opt/moyu-chat/worker.mjs
install -m 0644 moyu-chat.service moyu-chat.socket /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now moyu-chat.socket
systemctl restart moyu-chat.service
