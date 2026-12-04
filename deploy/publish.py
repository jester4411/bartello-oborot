"""Публикация закрытого API на Timeweb без передачи секретов в аргументах команд."""
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import tarfile
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / '.runtime'
RUNTIME.mkdir(mode=0o700, exist_ok=True)
SSH = ['ssh', '-i', str(Path.home() / '.ssh/bartello_server_ed25519'),
       '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes',
       '-o', 'ControlMaster=auto', '-o', 'ControlPersist=600',
       '-o', f'ControlPath={RUNTIME / "deploy-ssh"}', 'root@72.56.19.199']


def remote(command, data=None, timeout=60):
    result = subprocess.run(SSH + [command], input=data, capture_output=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(result.stderr.decode(errors='replace').strip() or 'Ошибка выполнения на сервере')
    return result.stdout.decode().strip()


def read_env(file):
    result = {}
    for line in file.read_text().splitlines():
        if '=' in line and not line.startswith('#'):
            key, value = line.split('=', 1)
            result[key] = value.strip().strip('"').strip("'")
    return result


print('Проверка SSH и окружения сервера', flush=True)
remote('test -x /opt/bartello-jira-mcp/node/bin/node && command -v python3 >/dev/null && command -v nginx >/dev/null')
release = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
release_path = f'/opt/bartello-oborot/releases/{release}'
remote(f'''set -eu
if ss -ltnH '( sport = :8093 )' | head -1 | read -r line; then
    systemctl is-active --quiet bartello-oborot || exit 1
fi
getent passwd bartello-oborot >/dev/null || useradd --system --home /opt/bartello-oborot --shell /usr/sbin/nologin bartello-oborot
install -d -m 755 /opt/bartello-oborot/node/bin {release_path}
if ! cmp -s /opt/bartello-jira-mcp/node/bin/node /opt/bartello-oborot/node/bin/node; then
    install -m 755 /opt/bartello-jira-mcp/node/bin/node /opt/bartello-oborot/node/bin/node
fi
/opt/bartello-oborot/node/bin/node -e 'if(Number(process.versions.node.split(".")[0])<22)process.exit(1)'
''')

files = ['index.html', 'style.css', 'app.js', 'mts.js', 'mts-export.js', 'report-config.js',
         'server.mjs', 'package.json', 'README.md', 'lib', 'tests', 'sql', 'deploy']
archive = io.BytesIO()
with tarfile.open(fileobj=archive, mode='w:gz') as package:
    for file in files:
        package.add(ROOT / file, arcname=file, filter=lambda item: None if '__pycache__' in item.name else item)
remote(f'tar -xzf - -C {release_path}', archive.getvalue())
remote(f'cd {release_path} && /opt/bartello-oborot/node/bin/node --test --test-reporter=dot tests/*.test.mjs')

env_path = Path(os.environ.get('METABASE_ENV_FILE', ROOT / '.env'))
source = read_env(env_path)
if not source.get('METABASE_URL') or not source.get('METABASE_API_KEY'):
    raise RuntimeError('В файле окружения нет доступа к Metabase')
access_file = RUNTIME / 'access.env'
if not access_file.exists():
    descriptor = os.open(access_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, 'w') as stream:
        stream.write('REPORT_PASSWORD=' + secrets.token_urlsafe(18) + '\n')
password = read_env(access_file)['REPORT_PASSWORD']
environment = {
    'METABASE_URL': source['METABASE_URL'], 'METABASE_API_KEY': source['METABASE_API_KEY'],
    'REPORT_PASSWORD': password, 'HOST': '127.0.0.1', 'PORT': '8093',
    'PUBLIC_URL': 'https://gw.linkmesh.ru/bartello-oborot/',
    'ALLOWED_ORIGINS': 'https://jester4411.github.io'
}
remote("python3 -c 'import json,sys,os; d=json.load(sys.stdin); fd=os.open(\"/etc/bartello-oborot.env\",os.O_CREAT|os.O_WRONLY|os.O_TRUNC,0o600); f=os.fdopen(fd,\"w\"); f.write(\"\".join(k+\"=\"+v+\"\\n\" for k,v in d.items())); f.close()'",
       json.dumps(environment).encode())

print('Запуск отдельной службы отчётов', flush=True)
previous_release = remote('readlink -f /opt/bartello-oborot/current || true')
remote(f'''set -eu
ln -sfn {release_path} /opt/bartello-oborot/current
install -m 644 {release_path}/deploy/bartello-oborot.service /etc/systemd/system/bartello-oborot.service
systemctl daemon-reload
systemctl enable --now bartello-oborot
systemctl restart bartello-oborot
''')
# Ждём готовность своего процесса, не перезапуская соседние службы.
try:
    remote('''set -eu
for attempt in $(seq 1 20); do
    if curl --fail --silent --max-time 2 http://127.0.0.1:8093/api/session | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["requiresPassword"] and not d["authenticated"]' 2>/dev/null; then
        exit 0
    fi
    sleep 1
done
exit 1
''', timeout=35)
except Exception:
    if previous_release.startswith('/opt/bartello-oborot/releases/') and previous_release != release_path:
        remote(f'ln -sfn {previous_release} /opt/bartello-oborot/current && systemctl restart bartello-oborot')
        print('Предыдущий релиз API восстановлен.', flush=True)
    raise

print('Подключение HTTPS в существующем nginx', flush=True)
nginx_patch = r'''
import json, re, shutil, subprocess, sys
from pathlib import Path
release = json.load(sys.stdin)['release']
marker = 'include /etc/nginx/snippets/bartello-oborot.conf;'
targets = []
for link in Path('/etc/nginx/sites-enabled').glob('*'):
    file = link.resolve()
    if not file.is_file(): continue
    text = file.read_text()
    for match in re.finditer(r'\bserver\s*\{', text):
        level, end, quote, comment = 1, match.end(), None, False
        while end < len(text) and level:
            char = text[end]
            if comment:
                if char == '\n': comment = False
            elif quote:
                if char == quote and text[end-1] != '\\': quote = None
            elif char == '#': comment = True
            elif char in ('"', "'"): quote = char
            elif char == '{': level += 1
            elif char == '}': level -= 1
            end += 1
        block = text[match.start():end]
        if re.search(r'\bserver_name\s+[^;]*\bgw\.linkmesh\.ru\b', block) and re.search(r'\blisten\s+[^;]*\b443\b[^;]*\bssl\b', block):
            targets.append((file, text, end-1))
if len(targets) != 1: raise RuntimeError('Не найден единственный HTTPS server gw.linkmesh.ru; конфигурация не изменена')
file, text, position = targets[0]
backup = Path('/root/backups/bartello-oborot') / release
backup.mkdir(parents=True, exist_ok=True)
shutil.copy2(file, backup / file.name)
snippet = Path('/etc/nginx/snippets/bartello-oborot.conf')
previous_snippet = snippet.read_bytes() if snippet.exists() else None
if previous_snippet is not None: shutil.copy2(snippet, backup / 'bartello-oborot.conf')
snippet.parent.mkdir(parents=True, exist_ok=True)
shutil.copyfile('/opt/bartello-oborot/current/deploy/bartello-oborot.nginx.conf', snippet)
if marker not in text: file.write_text(text[:position] + '    ' + marker + '\n' + text[position:])
check = subprocess.run(['nginx','-t'], capture_output=True)
if check.returncode:
    file.write_text(text)
    if previous_snippet is None: snippet.unlink()
    else: snippet.write_bytes(previous_snippet)
    raise RuntimeError('nginx -t отклонил конфигурацию; исходные файлы восстановлены')
subprocess.run(['systemctl','reload','nginx'], check=True)
print(str(backup))
'''
import shlex
backup = remote('python3 -c ' + shlex.quote(nginx_patch), json.dumps({'release': release}).encode())
print('Бэкап nginx:', backup, flush=True)
print('API опубликован: https://gw.linkmesh.ru/bartello-oborot/', flush=True)
print('Пароль сохранён в игнорируемом .runtime/access.env; значение не выводилось.', flush=True)
