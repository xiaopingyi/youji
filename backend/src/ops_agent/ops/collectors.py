"""只读采集器：一次采集，供 Wiki/监控/扫描复用。

采集器是受信任的内置只读模板，不是模型生成的命令。任何输出先脱敏再存证据。
"""

from __future__ import annotations

import base64
import hashlib
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

import yaml

from core.redaction import redact_text

from ops_agent.config import Settings
from ops_agent.servers import find_target, run_remote

MAX_EVIDENCE_CHARS = 256_000
COLLECTOR_TIMEOUT = 15
CATEGORY_TTL = {
    "identity": timedelta(days=30),
    "services": timedelta(days=1),
    "ports": timedelta(days=1),
    "network": timedelta(days=1),
    "storage": timedelta(hours=1),
    "deploy": timedelta(hours=6),
    "runtime": timedelta(days=7),
    "security": timedelta(days=7),
    "monitoring": timedelta(hours=1),
    "changes": timedelta(days=7),
    "health": timedelta(hours=1),
}

_QUICK = (
    "identity",
    "services",
    "ports",
    "network",
    "storage",
    "security",
    "deploy",
    "health",
)
_FULL = _QUICK + ("runtime", "changes")

# 运行态要探测一批二进制和 systemd 单元，比单条命令慢，单独放宽超时
_COLLECTOR_TIMEOUT = {"deploy": 30, "health": 20}

_COMMANDS: dict[str, str] = {
    "identity": (
        "printf '__OPS_OS__\\n'; cat /etc/os-release 2>/dev/null; "
        "printf '__OPS_UNAME__\\n'; uname -srm; "
        "printf '__OPS_CPU__\\n'; "
        "(nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null); "
        "lscpu 2>/dev/null | sed -n 's/^Model name:[[:space:]]*//p' | head -n 1; "
        "printf '__OPS_MEM__\\n'; "
        "awk '/^MemTotal:/{printf \"%.1f GiB\", $2/1048576}' /proc/meminfo 2>/dev/null; "
        "printf '\\n'; "
        "printf '__OPS_UPTIME__\\n'; uptime -p 2>/dev/null || uptime; "
        "printf '__OPS_VIRT__\\n'; (systemd-detect-virt 2>/dev/null | head -n 1); "
        "cat /sys/class/dmi/id/product_name 2>/dev/null; "
        "hostname 2>/dev/null"
    ),
    "services": (
        "printf '__OPS_RUNNING__\\n'; "
        "systemctl list-units --type=service --state=running --no-pager --no-legend 2>/dev/null | head -n 200; "
        "printf '__OPS_FAILED__\\n'; "
        "systemctl --failed --no-pager --no-legend 2>/dev/null | head -n 50"
    ),
    "ports": (
        # -p 带上进程归属；非 root 只能看到自己的进程，属正常
        "printf '__OPS_PORTS__\\n'; ss -tulnp 2>/dev/null | head -n 200"
    ),
    "network": (
        "printf '__OPS_ADDR__\\n'; ip -brief address 2>/dev/null; "
        "printf '__OPS_ROUTE__\\n'; ip route 2>/dev/null | head -n 30; "
        "printf '__OPS_DNS__\\n'; grep -E '^nameserver' /etc/resolv.conf 2>/dev/null | head -n 5"
    ),
    "storage": (
        "printf '__OPS_DF__\\n'; df -hP 2>/dev/null; "
        "printf '__OPS_INODE__\\n'; df -iP 2>/dev/null; "
        "printf '__OPS_MOUNT__\\n'; findmnt -rn -o TARGET,FSTYPE,SOURCE 2>/dev/null | head -n 100; "
        "printf '__OPS_LOG_SIZE__\\n'; journalctl --disk-usage 2>/dev/null; "
        "du -sh /var/log 2>/dev/null"
    ),
    "security": (
        "printf '__OPS_USER__\\n'; id 2>/dev/null; "
        "printf '__OPS_USERS__\\n'; getent passwd 2>/dev/null | "
        "awk -F: '$3>=1000 && $3<65534 {print $1\":\"$3\":\"$7}' | head -n 50; "
        "printf '__OPS_SSHD__\\n'; grep -E '^(PermitRootLogin|PasswordAuthentication|PubkeyAuthentication|Port)' /etc/ssh/sshd_config 2>/dev/null | head -n 20; "
        "printf '__OPS_SUDO__\\n'; grep -E '^[^#].*ALL' /etc/sudoers 2>/dev/null | head -n 20; "
        "printf '__OPS_FIREWALL__\\n'; "
        "(ufw status 2>/dev/null | head -n 30); "
        "(command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --list-all 2>/dev/null | head -n 30); "
        "(iptables -S 2>/dev/null | head -n 40); "
        "printf '__OPS_LOGIN_FAILED__\\n'; lastb -n 10 2>/dev/null | head -n 10"
    ),
    "health": (
        "printf '__OPS_FREE__\\n'; free -m 2>/dev/null; "
        "printf '__OPS_SWAP__\\n'; swapon --show 2>/dev/null | head -n 5; "
        "printf '__OPS_TOP_CPU__\\n'; ps -eo pcpu,pmem,comm --sort=-pcpu 2>/dev/null | head -n 8; "
        "printf '__OPS_TOP_MEM__\\n'; ps -eo pcpu,pmem,comm --sort=-pmem 2>/dev/null | head -n 8; "
        "printf '__OPS_FD__\\n'; cat /proc/sys/fs/file-nr 2>/dev/null; "
        "printf '__OPS_REBOOT__\\n'; (ls /var/run/reboot-required /run/reboot-required 2>/dev/null); "
        "printf '__OPS_UPGRADES__\\n'; (apt list --upgradable 2>/dev/null | tail -n +2 | wc -l); "
        "printf '__OPS_OOM__\\n'; (dmesg 2>/dev/null | grep -i 'killed process' | tail -n 5)"
    ),
    "deploy": (
        # 运行态视角：装了什么中间件、可执行文件在哪、起了哪些服务、nginx 配置在哪
        # 版本探测一律带 2s 超时；没有 coreutils 的机器退化成直接执行
        '_t() { if command -v timeout >/dev/null 2>&1; then timeout 2 "$@"; '
        'else "$@"; fi; }; '
        "printf '__OPS_BIN__\\n'; "
        "for b in nginx openresty redis-server redis-cli mysqld mariadbd postgres mongod docker podman "
        "rabbitmq-server kafka-server-start.sh zookeeper-server-start.sh elasticsearch kibana "
        "php-fpm php-fpm8.2 java python3 node pm2 supervisord gunicorn uwsgi haproxy memcached "
        "tomcat catalina.sh; do "
        'p=$(command -v "$b" 2>/dev/null) && printf \'%s\\t%s\\n\' "$b" "$p"; '
        "done; "
        "printf '__OPS_VER__\\n'; "
        "for b in nginx openresty redis-server mysqld postgres mongod docker java python3 node haproxy; do "
        'command -v "$b" >/dev/null 2>&1 || continue; '
        'v=$(_t "$b" --version 2>&1 | head -n 1); '
        # 有些程序（nginx）只认 -v，--version 会回一行报错，别把它当版本号
        'case "$v" in *"invalid option"*|*"unknown option"*|*"unrecognized"*|*"illegal option"*) v="";; esac; '
        'if [ -z "$v" ]; then v=$(_t "$b" -v 2>&1 | head -n 1); fi; '
        'if [ -z "$v" ]; then v=$(_t "$b" -version 2>&1 | head -n 1); fi; '
        'printf \'%s\\t%s\\n\' "$b" "$v"; '
        "done; "
        "printf '__OPS_UNIT__\\n'; "
        "for u in $(systemctl list-units --type=service --state=running --no-pager "
        "--no-legend --plain 2>/dev/null | awk '{print $1}' | head -n 40); do "
        'ex=$(systemctl show -p ExecStart --value "$u" 2>/dev/null '
        "| sed -n 's/.*path=\\([^ ;]*\\).*/\\1/p' | head -n 1); "
        'wd=$(systemctl show -p WorkingDirectory --value "$u" 2>/dev/null | head -n 1); '
        'printf \'%s\\t%s\\t%s\\n\' "$u" "${ex:--}" "${wd:--}"; '
        "done; "
        "printf '__OPS_PROC__\\n'; "
        "ps -eo args= 2>/dev/null | grep -v '^\\[' | head -n 120; "
        "printf '__OPS_NGX__\\n'; "
        "(nginx -V 2>&1 | tr ' ' '\\n' "
        "| grep -E '^--(conf-path|prefix|pid-path|error-log-path|http-log-path)=') 2>/dev/null; "
        "find /etc/nginx /usr/local/nginx/conf /www/server/nginx/conf "
        "/www/server/panel/vhost/nginx -maxdepth 2 -name '*.conf' 2>/dev/null | head -n 40; "
        # nginx -T 会列出实际加载的配置文件（包括 include 出来的 vhost）。
        "printf '__OPS_NGINX_T_FILES__\\n'; "
        "(nginx -T 2>/dev/null | sed -n 's/^# configuration file //p' "
        "| sed 's/:$//' | sort -u | head -n 24); "
        "printf '__OPS_NGINX_REAL_FILES__\\n'; "
        "for f in $(nginx -T 2>/dev/null | sed -n 's/^# configuration file //p' "
        "| sed 's/:$//' | sort -u | head -n 16); do "
        "printf '%s\\t' \"$f\"; "
        "head -c 16384 \"$f\" 2>/dev/null | base64 | tr -d '\\n'; printf '\\n'; "
        "done; "
        # 应用进程：PID、用户、工作目录、可执行文件、完整命令行。
        "printf '__OPS_APP_PROC__\\n'; "
        "for p in $(ps -eo pid=,args= 2>/dev/null "
        "| grep -E 'java|node|python3|gunicorn|uwsgi|pm2' | grep -v grep "
        "| awk '{print $1}' | head -n 20); do "
        "printf '##%s\\n' \"$p\"; "
        "printf 'user=%s\\n' \"$(ps -o user= -p $p 2>/dev/null | tr -d ' ')\"; "
        "printf 'cwd=%s\\n' \"$(readlink /proc/$p/cwd 2>/dev/null)\"; "
        "printf 'exe=%s\\n' \"$(readlink /proc/$p/exe 2>/dev/null)\"; "
        "printf 'cmd=%s\\n' \"$(tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null)\"; "
        "done; "
        # 启停/更新脚本与开机自启入口。
        "printf '__OPS_STARTUP_SCRIPTS__\\n'; "
        "for f in $(find /home /opt /srv /data /app /www -maxdepth 4 -type f "
        "\\( -name 'service.sh' -o -name 'start*.sh' -o -name 'stop*.sh' "
        "-o -name 'restart*.sh' -o -name 'deploy*.sh' -o -name 'html.sh' "
        "-o -name 'backup.sh' -o -name 'setup.sh' \\) 2>/dev/null "
        "| grep -v -E 'node_modules|/\\.git/|/\\.' | head -n 12); do "
        "printf '%s\\t' \"$f\"; "
        "head -c 16384 \"$f\" 2>/dev/null | base64 | tr -d '\\n'; printf '\\n'; "
        "done; "
        "printf '__OPS_RC_LOCAL__\\n'; sed -n '1,120p' /etc/rc.local 2>/dev/null; "
        # 非发行版自带的自定义 systemd 单元（应用常用）。
        "printf '__OPS_CUSTOM_UNITS__\\n'; "
        "for u in $(systemctl list-units --type=service --state=running "
        "--no-pager --no-legend --plain 2>/dev/null | awk '{print $1}'); do "
        "fp=$(systemctl show -p FragmentPath --value \"$u\" 2>/dev/null); "
        "case \"$fp\" in /usr/lib/*|/lib/*|\"\") continue;; esac; "
        "printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' \"$u\" \"$fp\" "
        "\"$(systemctl show -p ExecStart --value \"$u\" 2>/dev/null | tr '\\n' ' ')\" "
        "\"$(systemctl show -p WorkingDirectory --value \"$u\" 2>/dev/null)\" "
        "\"$(systemctl show -p EnvironmentFiles --value \"$u\" 2>/dev/null | tr '\\n' ',')\" "
        "\"$(systemctl show -p Description --value \"$u\" 2>/dev/null)\"; "
        "done; "
        "printf '__OPS_APP_FILES__\\n'; "
        "find /home /opt /srv /data /app -maxdepth 5 -type f "
        "\\( -name '*.jar' -o -name '*.war' \\) "
        "-printf '%p\\t%TY-%Tm-%Td %TH:%TM\\t%s\\n' 2>/dev/null "
        "| grep -v -E 'node_modules|/\\.git/' | head -n 30; "
        "printf '__OPS_WWW_DIRS__\\n'; "
        "find /home /opt /srv /data /app -maxdepth 5 -type d "
        "\\( -name 'www' -o -name 'html' -o -name 'dist' \\) "
        "-printf '%p\\n' 2>/dev/null | grep -v node_modules | head -n 30; "
        "printf '__OPS_SRC_DIRS__\\n'; "
        "for d in $(find /home /opt /srv /data /app -maxdepth 4 -type d -name src "
        "2>/dev/null | head -n 5); do "
        "find \"$d\" -maxdepth 1 -mindepth 1 -type d -printf '%p\\n' 2>/dev/null "
        "| head -n 20; "
        "done; "
        # 部署脚本与站点配置按「路径<TAB>base64 内容」逐行输出，限数量与单文件大小
        "printf '__OPS_DEPLOY_FILES__\\n'; "
        "for f in $(find /opt /srv /root /home /www/wwwroot /data /app -maxdepth 3 -type f "
        "\\( -name 'deploy*.sh' -o -name 'docker-compose*.yml' "
        "-o -name 'docker-compose*.yaml' -o -name 'compose.y*ml' \\) "
        "2>/dev/null | head -n 6); do "
        "printf '%s\\t' \"$f\"; "
        "head -c 4096 \"$f\" 2>/dev/null | base64 | tr -d '\\n'; printf '\\n'; "
        "done; "
        "printf '__OPS_CONTAINERS__\\n'; "
        "(docker ps -a --format '{{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.Ports}}' "
        "2>/dev/null | head -n 40); "
        # 只取依赖类环境变量名与地址，值在 Python 侧再脱敏；凭据不落库
        "printf '__OPS_CONTAINER_ENV__\\n'; "
        "if command -v docker >/dev/null 2>&1; then "
        "for c in $(docker ps --format '{{.Names}}' 2>/dev/null | head -n 15); do "
        "printf '###%s\\n' \"$c\"; "
        "docker inspect \"$c\" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null "
        "| grep -Ei '^(DATABASE_URL|DB_HOST|DB_PORT|REDIS|REDIS_URL|MYSQL|POSTGRES|MONGO|"
        "RABBIT|KAFKA|AMQP|ELASTIC|MINIO|S3_)' | head -n 12; "
        "done; fi; "
        # 证书：先看系统路径引用的证书，再看 nginx/openresty 容器挂载目录里的 pem/crt
        "printf '__OPS_CERTS__\\n'; "
        "{ grep -rhoE 'ssl_certificate[[:space:]]+[^;]+;' /etc/nginx /usr/local/nginx/conf "
        "/www/server/nginx/conf /www/server/panel/vhost/nginx 2>/dev/null "
        "| awk '{print $2}' | tr -d ';'; "
        "find /etc/letsencrypt/live -maxdepth 2 -name 'fullchain.pem' 2>/dev/null; "
        "if command -v docker >/dev/null 2>&1; then "
        "for c in $(docker ps --format '{{.Names}}' 2>/dev/null "
        "| grep -Ei 'nginx|openresty' | head -n 2); do "
        "docker inspect \"$c\" --format '{{range .Mounts}}{{println .Source}}{{end}}' 2>/dev/null "
        "| while read -r d; do "
        "[ -d \"$d\" ] && find \"$d\" -maxdepth 5 -type f \\( -name '*.pem' -o -name '*.crt' \\) "
        "2>/dev/null | head -n 5; "
        "done; "
        "done; fi; } 2>/dev/null | sort -u | head -n 8 | while read -r f; do "
        "[ -f \"$f\" ] || continue; "
        "subj=$(openssl x509 -in \"$f\" -noout -subject 2>/dev/null | sed 's/^subject=//'); "
        "end=$(openssl x509 -in \"$f\" -noout -enddate 2>/dev/null | cut -d= -f2); "
        "[ -n \"$end\" ] || continue; "
        "printf '%s\\t%s\\t%s\\n' \"$f\" \"$subj\" \"$end\"; "
        "done; "
        # 站点配置：系统路径之外，再看 nginx/openresty 容器挂载出来的配置目录
        "printf '__OPS_NGINX_FILES__\\n'; "
        "{ find /etc/nginx /usr/local/nginx/conf /www/server/nginx/conf "
        "/www/server/panel/vhost/nginx /opt/1panel/apps/openresty/openresty/conf "
        "-maxdepth 3 -type f -name '*.conf' 2>/dev/null; "
        "if command -v docker >/dev/null 2>&1; then "
        "for c in $(docker ps --format '{{.Names}}' 2>/dev/null "
        "| grep -Ei 'nginx|openresty' | head -n 3); do "
        "docker inspect \"$c\" --format '{{range .Mounts}}{{println .Source}}{{end}}' 2>/dev/null "
        "| while read -r d; do "
        "[ -d \"$d\" ] && find \"$d\" -maxdepth 5 -type f -name '*.conf' 2>/dev/null; "
        "done; "
        "done; fi; } 2>/dev/null | sort -u | head -n 12 | while read -r f; do "
        "printf '%s\\t' \"$f\"; "
        "head -c 4096 \"$f\" 2>/dev/null | base64 | tr -d '\\n'; printf '\\n'; "
        "done"
    ),
    "runtime": (
        "printf '__OPS_JAVA__\\n'; (java -version 2>&1 | head -n 2) 2>/dev/null; "
        "printf '__OPS_PY__\\n'; (python3 --version 2>&1) 2>/dev/null; "
        "printf '__OPS_NODE__\\n'; (node --version 2>&1) 2>/dev/null; "
        "printf '__OPS_TIMERS__\\n'; systemctl list-timers --all --no-pager --no-legend 2>/dev/null | head -n 30; "
        "printf '__OPS_CRON__\\n'; (crontab -l 2>/dev/null | head -n 40); "
        "printf '__OPS_CRON_D__\\n'; ls -1 /etc/cron.d 2>/dev/null | head -n 20; "
        "printf '__OPS_TIME__\\n'; timedatectl show 2>/dev/null | grep -E 'NTPSynchronized|Timezone'"
    ),
    "changes": (
        "printf '__OPS_UPTIME_SINCE__\\n'; uptime -s 2>/dev/null; "
        "printf '__OPS_LAST__\\n'; last -n 20 2>/dev/null | head -n 20"
    ),
}


@dataclass(frozen=True)
class Fact:
    category: str
    key: str
    value: Any
    unit: str | None = None

    @property
    def fact_key(self) -> str:
        return self.key


@dataclass
class CollectorResult:
    collector_id: str
    status: str
    facts: list[Fact] = field(default_factory=list)
    evidence: str = ""
    error: str | None = None
    truncated: bool = False
    exit_code: int | None = None
    coverage: dict[str, Any] = field(default_factory=dict)


def _now() -> datetime:
    return datetime.now(timezone.utc)


# 交互式 Shell（native_tssh / PTY）会在每条命令前后打印提示符。提示符可能
# 粘在第一个 __OPS_ 标记前面，导致整段采集结果丢失，必须在解析前剥掉。
_PROMPT_PREFIX_RE = re.compile(
    r"^\s*(?:\[[^\]\r\n]+@[^\]\r\n]+\][#$]|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\r\n]*[#$])\s?"
)
_PROMPT_ONLY_RE = re.compile(
    r"^\s*(?:\[[^\]\r\n]+@[^\]\r\n]+\][#$]|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\r\n]*[#$])\s*$"
)
_MARKER_RE = re.compile(r"__OPS_[A-Z0-9_]+__")


def _strip_shell_prompts(raw: str) -> str:
    lines: list[str] = []
    for raw_line in raw.splitlines():
        line = raw_line.rstrip("\r")
        if _PROMPT_ONLY_RE.match(line):
            continue
        stripped = _PROMPT_PREFIX_RE.sub("", line)
        lines.append(stripped)
    return "\n".join(lines)


def _sections(raw: str) -> dict[str, str]:
    result: dict[str, str] = {}
    current: str | None = None
    buffer: list[str] = []
    for line in _strip_shell_prompts(raw).splitlines():
        marker = _MARKER_RE.search(line)
        if marker is not None:
            if current is not None:
                result[current] = "\n".join(buffer).strip()
            current = marker.group(0)
            buffer = []
            remainder = line[marker.end() :].strip()
            if remainder:
                buffer.append(remainder)
        elif current is not None:
            buffer.append(line)
    if current is not None:
        result[current] = "\n".join(buffer).strip()
    return result


def _lines(value: str) -> list[str]:
    return [line.strip() for line in value.splitlines() if line.strip()]


_SECRET_ASSIGN_RE = re.compile(
    r"(?i)([a-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key))"
    r"(\s*[=:]\s*)(['\"]?)([^\s'\",;}\\]+)"
)
_URL_CREDENTIAL_RE = re.compile(
    r"(?i)(\b[a-z][a-z0-9+.-]*://[^/\s:@]*:)([^@/\s]+)(@)"
)
# 部分安装脚本把密钥放在 CLI 参数里（如 obsutil -i=... -k=...）。
_CLI_SECRET_RE = re.compile(r"(?i)(\s-(?:i|k|sk|ak)=)([^\s]+)")
# ss -tulnp 的进程列：users:(("nginx",pid=1,fd=6))
_PROCESS_NAME_RE = re.compile(r'\(\("([^"]+)"')
_PROCESS_PID_RE = re.compile(r"pid=(\d+)")
_NGINX_SERVER_RE = re.compile(r"\bserver\s*\{")
_NGINX_UPSTREAM_RE = re.compile(r"\bupstream\s+([A-Za-z0-9_.-]+)\s*\{")
_NGINX_LOCATION_RE = re.compile(
    r"\blocation\s+([^\s{]+)(?:\s+([^\s{]+))?\s*\{"
)


def _redact_secrets(text: str) -> str:
    """配置文件原样入档前先抹掉明文口令；只做替换，不改变其它内容。"""
    text = _SECRET_ASSIGN_RE.sub(
        lambda match: f"{match.group(1)}{match.group(2)}{match.group(3)}***", text
    )
    text = _URL_CREDENTIAL_RE.sub(
        lambda match: f"{match.group(1)}***{match.group(3)}", text
    )
    return _CLI_SECRET_RE.sub(
        lambda match: f"{match.group(1)}***", text
    )


def _b64_text(value: str) -> str:
    text = value.strip()
    if not text:
        return ""
    try:
        return base64.b64decode(text, validate=False).decode("utf-8", errors="replace")
    except Exception:
        return ""


def _file_rows(value: str) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for line in value.splitlines():
        path, _, encoded = line.partition("\t")
        path = path.strip()
        if not path.startswith("/"):
            continue
        rows.append({"path": path, "content": _b64_text(encoded)})
    return rows


def _unique(values: list[str], limit: int = 6) -> list[str]:
    result: list[str] = []
    for value in values:
        text = value.strip()
        if text and text not in result:
            result.append(text)
    return result[:limit]


def _strip_nginx_comments(text: str) -> str:
    """去掉 nginx 注释，避免把注释掉的 server/证书误认为生效配置。"""
    out: list[str] = []
    quote: str | None = None
    escaped = False
    index = 0
    while index < len(text):
        char = text[index]
        if escaped:
            out.append(char)
            escaped = False
            index += 1
            continue
        if char == "\\":
            out.append(char)
            escaped = True
            index += 1
            continue
        if quote is not None:
            out.append(char)
            if char == quote:
                quote = None
            index += 1
            continue
        if char in {"'", '"'}:
            quote = char
            out.append(char)
            index += 1
            continue
        if char == "#":
            while index < len(text) and text[index] != "\n":
                index += 1
            continue
        out.append(char)
        index += 1
    return "".join(out)


def _nginx_block(text: str, brace_index: int) -> tuple[str, int]:
    """返回从 brace_index 的 { 开始到匹配 } 之间的内容与结束位置。"""
    depth = 0
    quote: str | None = None
    escaped = False
    index = brace_index
    while index < len(text):
        char = text[index]
        if escaped:
            escaped = False
            index += 1
            continue
        if char == "\\":
            escaped = True
            index += 1
            continue
        if quote is not None:
            if char == quote:
                quote = None
            index += 1
            continue
        if char in {"'", '"'}:
            quote = char
            index += 1
            continue
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return text[brace_index + 1 : index], index + 1
        index += 1
    return text[brace_index + 1 :], len(text)


def _nginx_directives(block: str) -> list[str]:
    """收集块内第一层的指令（忽略 location/if 等嵌套块）。"""
    directives: list[str] = []
    buffer: list[str] = []
    depth = 0
    quote: str | None = None
    escaped = False
    index = 0
    while index < len(block):
        char = block[index]
        if escaped:
            if depth == 0:
                buffer.append(char)
            escaped = False
            index += 1
            continue
        if char == "\\":
            if depth == 0:
                buffer.append(char)
            escaped = True
            index += 1
            continue
        if quote is not None:
            if depth == 0:
                buffer.append(char)
            if char == quote:
                quote = None
            index += 1
            continue
        if char in {"'", '"'}:
            quote = char
            if depth == 0:
                buffer.append(char)
            index += 1
            continue
        if char == "#":
            while index < len(block) and block[index] != "\n":
                index += 1
            continue
        if char == "{":
            depth += 1
            buffer = []
            index += 1
            continue
        if char == "}":
            depth = max(0, depth - 1)
            buffer = []
            index += 1
            continue
        if depth == 0:
            if char == ";":
                directive = "".join(buffer).strip()
                if directive:
                    directives.append(directive)
                buffer = []
            else:
                buffer.append(char)
        index += 1
    return directives


def _directive_values(directives: list[str], name: str) -> list[str]:
    values: list[str] = []
    for directive in directives:
        parts = directive.split(None, 1)
        if parts and parts[0] == name:
            values.append(parts[1].strip() if len(parts) > 1 else "")
    return [value for value in values if value]


def _first_directive(directives: list[str], name: str) -> str:
    values = _directive_values(directives, name)
    return values[0] if values else ""


def _nginx_locations(block: str) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    position = 0
    while True:
        match = _NGINX_LOCATION_RE.search(block, position)
        if match is None:
            break
        brace = block.find("{", match.start())
        content, end = _nginx_block(block, brace)
        directives = _nginx_directives(content)
        rows.append(
            {
                "match": " ".join(item for item in match.groups() if item),
                "root": _first_directive(directives, "root"),
                "alias": _first_directive(directives, "alias"),
                "proxy_pass": _first_directive(directives, "proxy_pass"),
                "try_files": _first_directive(directives, "try_files"),
                "access_log": _first_directive(directives, "access_log"),
            }
        )
        position = end
    return rows


def _nginx_sites(files: list[dict[str, str]]) -> list[dict[str, Any]]:
    """按 server 块拆分站点；没有 server 块的 include/片段文件不算站点。"""
    sites: list[dict[str, Any]] = []
    for item in files:
        text = _strip_nginx_comments(item.get("content") or "")
        if not text.strip():
            continue
        position = 0
        while True:
            match = _NGINX_SERVER_RE.search(text, position)
            if match is None:
                break
            brace = text.find("{", match.start())
            block, end = _nginx_block(text, brace)
            directives = _nginx_directives(block)
            locations = _nginx_locations(block)
            names: list[str] = []
            for value in _directive_values(directives, "server_name"):
                names.extend(value.split())
            roots = _directive_values(directives, "root")
            proxies = _directive_values(directives, "proxy_pass")
            targets: list[str] = []
            for value in (
                roots
                + [row.get("root", "") for row in locations]
                + [row.get("alias", "") for row in locations]
                + proxies
                + [row.get("proxy_pass", "") for row in locations]
            ):
                if value and value not in targets:
                    targets.append(value)
            sites.append(
                {
                    "file": item["path"],
                    "line": text[: match.start()].count("\n") + 1,
                    "server_names": _unique(names),
                    "listen": _unique(_directive_values(directives, "listen")),
                    "roots": _unique(roots),
                    "proxies": _unique(proxies),
                    "ssl_certificates": _unique(
                        _directive_values(directives, "ssl_certificate"), limit=3
                    ),
                    "ssl_certificate_keys": _unique(
                        _directive_values(directives, "ssl_certificate_key"), limit=3
                    ),
                    "access_log": _unique(
                        _directive_values(directives, "access_log"), limit=2
                    ),
                    "error_log": _unique(
                        _directive_values(directives, "error_log"), limit=2
                    ),
                    "locations": locations,
                    "targets": targets[:12],
                }
            )
            position = end
    return sites


def _nginx_upstreams(files: list[dict[str, str]]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for item in files:
        text = _strip_nginx_comments(item.get("content") or "")
        position = 0
        while True:
            match = _NGINX_UPSTREAM_RE.search(text, position)
            if match is None:
                break
            brace = text.find("{", match.start())
            block, end = _nginx_block(text, brace)
            servers = _directive_values(_nginx_directives(block), "server")
            key = (match.group(1), item["path"])
            if key not in seen:
                seen.add(key)
                rows.append(
                    {
                        "name": match.group(1),
                        "file": item["path"],
                        "servers": _unique(servers, limit=20),
                    }
                )
            position = end
    return rows


def _os_release(value: str) -> dict[str, str]:
    result: dict[str, str] = {}
    for line in _lines(value):
        if "=" not in line:
            continue
        key, _, raw = line.partition("=")
        result[key] = raw.strip().strip('"')
    return result


def _df_rows(value: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in _lines(value)[1:]:
        parts = line.split()
        if len(parts) < 6:
            continue
        rows.append(
            {
                "filesystem": parts[0],
                "size": parts[1],
                "used": parts[2],
                "available": parts[3],
                "use_percent": parts[4],
                "mount": " ".join(parts[5:]),
            }
        )
    return rows


def _port_rows(value: str) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for line in _lines(value):
        parts = line.split()
        if len(parts) < 5:
            continue
        local = parts[4]
        if ":" not in local:
            continue
        address, _, port = local.rpartition(":")
        process = ""
        pid = ""
        # process/users 列可能被空格拆成多段，取最后一个 users:(("name",pid=...))。
        for part in reversed(parts[5:]):
            match = _PROCESS_NAME_RE.search(part)
            if match:
                process = match.group(1)
                pid_match = _PROCESS_PID_RE.search(part)
                pid = pid_match.group(1) if pid_match else ""
                break
        rows.append(
            {
                "proto": parts[0],
                "state": parts[1],
                "address": address,
                "port": port,
                "process": process,
                "pid": pid,
            }
        )
    return rows


def _free_rows(value: str) -> dict[str, float]:
    result: dict[str, float] = {}
    for line in _lines(value):
        parts = line.split()
        if not parts:
            continue
        if parts[0] == "Mem:" and len(parts) >= 4:
            result["mem_total_mb"] = float(parts[1])
            result["mem_used_mb"] = float(parts[2])
            result["mem_available_mb"] = float(parts[-1])
        elif parts[0] == "Swap:" and len(parts) >= 4:
            result["swap_total_mb"] = float(parts[1])
            result["swap_used_mb"] = float(parts[2])
    return result


def _top_rows(value: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in _lines(value)[1:]:
        parts = line.split(maxsplit=2)
        if len(parts) < 3:
            continue
        try:
            rows.append({"cpu": float(parts[0]), "mem": float(parts[1]), "name": parts[2]})
        except ValueError:
            continue
    return rows[:6]


def _cert_rows(value: str) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for line in _lines(value):
        parts = line.split("\t")
        if len(parts) < 3 or not parts[0].startswith("/"):
            continue
        rows.append(
            {
                "path": parts[0].strip(),
                "subject": parts[1].strip(),
                "not_after": parts[2].strip(),
            }
        )
    return rows


def _container_env(value: str) -> list[dict[str, str]]:
    """容器名 + 依赖类环境变量；值统一脱敏后再入库。"""
    rows: list[dict[str, str]] = []
    current = ""
    for line in value.splitlines():
        text = line.strip()
        if not text:
            continue
        if text.startswith("###"):
            current = text[3:].strip()
            continue
        key, sep, raw = text.partition("=")
        if not sep:
            continue
        rows.append(
            {"container": current, "key": key.strip(), "value": _redact_secrets(f"{key}={raw}").split("=", 1)[-1]}
        )
    return rows[:60]


def _compose_services(scripts: list[dict[str, str]]) -> list[dict[str, Any]]:
    """从采集到的 compose 原文里提取服务、镜像、端口与依赖，用于架构页。"""
    services: list[dict[str, Any]] = []
    for item in scripts:
        if "compose" not in str(item.get("path", "")).lower():
            continue
        try:
            data = yaml.safe_load(item.get("content") or "") or {}
        except yaml.YAMLError:
            continue
        if not isinstance(data, dict) or not isinstance(data.get("services"), dict):
            continue
        for name, config in list(data["services"].items())[:20]:
            if not isinstance(config, dict):
                continue
            depends = config.get("depends_on") or []
            if isinstance(depends, dict):
                depends = list(depends.keys())
            services.append(
                {
                    "name": str(name),
                    "file": item["path"],
                    "image": str(config.get("image") or ""),
                    "ports": [str(port) for port in (config.get("ports") or [])][:8],
                    "depends_on": [str(dep) for dep in depends][:8],
                    "volumes": [str(volume) for volume in (config.get("volumes") or [])][:8],
                    "healthcheck": bool(config.get("healthcheck")),
                }
            )
    return services[:40]


def _service_names(value: str) -> list[str]:
    names: list[str] = []
    for line in _lines(value):
        parts = line.split()
        if parts and parts[0].endswith(".service"):
            names.append(parts[0])
    return names


def _app_process_rows(value: str) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    current: dict[str, str] | None = None
    for raw_line in value.splitlines():
        text = raw_line.strip()
        if text.startswith("##"):
            if current is not None:
                rows.append(current)
            current = {"pid": text[2:].strip()}
            continue
        if current is None:
            continue
        key, separator, item = text.partition("=")
        if separator:
            current[key.strip()] = item.strip()
    if current is not None:
        rows.append(current)
    return [row for row in rows if row.get("pid")]


def _custom_unit_rows(value: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in _lines(value):
        parts = line.split("\t")
        if len(parts) < 2 or not parts[0].strip():
            continue
        rows.append(
            {
                "unit": parts[0].strip(),
                "fragment": parts[1].strip(),
                "exec": parts[2].strip() if len(parts) > 2 else "",
                "workdir": parts[3].strip() if len(parts) > 3 else "",
                "env_files": [
                    item.strip()
                    for item in (parts[4].split(",") if len(parts) > 4 else [])
                    if item.strip()
                ],
                "description": parts[5].strip() if len(parts) > 5 else "",
            }
        )
    return rows


def _app_artifact_rows(value: str) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for line in _lines(value):
        parts = line.split("\t")
        if len(parts) < 3 or not parts[0].startswith("/"):
            continue
        rows.append(
            {
                "path": parts[0].strip(),
                "modified": parts[1].strip(),
                "size": parts[2].strip(),
            }
        )
    return rows


def _uncommented(text: str) -> str:
    return "\n".join(
        line for line in text.splitlines() if not line.lstrip().startswith("#")
    )


def _script_meta(path: str, content: str) -> dict[str, Any]:
    active = _uncommented(content)
    actions: list[str] = []
    for label in re.findall(r"(?m)^\s{0,12}([A-Za-z][A-Za-z0-9_-]*)\)\s*$", active):
        if label not in actions:
            actions.append(label)
    usage = ""
    for line in active.splitlines():
        if "Usage:" in line:
            usage = line.strip()
            break
    remote = ""
    for key in ("REMOTE", "RemoteIP", "REMOTE_IP", "DEPLOY_HOST"):
        match = re.search(rf"\b{key}\s*=\s*[\"']?([^\s\"']+)", active)
        if match:
            remote = match.group(1)
            break
    backup_dirs: list[str] = []
    match = re.search(r"BakList=\(([^)]*)\)", active)
    if match:
        backup_dirs = [item for item in match.group(1).split() if item.startswith("/")]
    backup_dir = ""
    match = re.search(r"BakDir\s*=\s*(/\S+)", active)
    if match:
        backup_dir = match.group(1)
    return {
        "name": path.rsplit("/", 1)[-1],
        "actions": actions[:20],
        "usage": usage,
        "remote": remote,
        "backup_dirs": backup_dirs[:10],
        "backup_dir": backup_dir,
    }


def _merge_config_files(
    *groups: list[dict[str, str]]
) -> list[dict[str, str]]:
    merged: list[dict[str, str]] = []
    seen: set[str] = set()
    for files in groups:
        for item in files:
            path = item.get("path") or ""
            if not path or path in seen:
                continue
            seen.add(path)
            merged.append(item)
    return merged


def _parse(collector_id: str, raw: str) -> list[Fact]:
    sections = _sections(raw)
    if collector_id == "identity":
        os_release = _os_release(sections.get("__OPS_OS__", ""))
        uname = _lines(sections.get("__OPS_UNAME__", ""))
        facts = [
            Fact("identity", "os.name", os_release.get("PRETTY_NAME") or os_release.get("NAME") or "unknown"),
            Fact("identity", "os.version", os_release.get("VERSION_ID") or ""),
        ]
        if uname:
            parts = uname[0].split()
            if len(parts) >= 3:
                facts.extend(
                    [
                        Fact("identity", "kernel", parts[1]),
                        Fact("identity", "arch", parts[2]),
                    ]
                )
        cpu_lines = _lines(sections.get("__OPS_CPU__", ""))
        cpu_cores = next(
            (line.strip() for line in cpu_lines if line.strip().isdigit()), ""
        )
        cpu_model = next(
            (
                line.strip()
                for line in cpu_lines
                if line.strip() and not line.strip().isdigit()
            ),
            "",
        )
        if cpu_cores:
            facts.append(Fact("identity", "cpu.cores", cpu_cores))
        if cpu_model:
            facts.append(Fact("identity", "cpu.model", cpu_model))
        memory_total = sections.get("__OPS_MEM__", "").strip()
        if memory_total:
            facts.append(Fact("identity", "memory.total", memory_total))
        uptime = sections.get("__OPS_UPTIME__", "").strip()
        if uptime:
            facts.append(Fact("identity", "uptime", uptime))
        virt_lines = _lines(sections.get("__OPS_VIRT__", ""))
        if virt_lines:
            virt = virt_lines[0]
            facts.append(
                Fact("identity", "virt", "" if virt in {"none", "-"} else virt)
            )
        if len(virt_lines) > 1:
            facts.append(Fact("identity", "product", virt_lines[1]))
        if len(virt_lines) > 2:
            facts.append(Fact("identity", "hostname", virt_lines[2]))
        return facts
    if collector_id == "services":
        running = _service_names(sections.get("__OPS_RUNNING__", ""))
        failed = _service_names(sections.get("__OPS_FAILED__", ""))
        return [
            Fact("services", "running", running),
            Fact("services", "failed", failed),
            Fact("services", "failed_count", len(failed)),
        ]
    if collector_id == "ports":
        return [
            Fact("services", "ports", _port_rows(sections.get("__OPS_PORTS__", ""))),
        ]
    if collector_id == "network":
        interfaces: list[dict[str, str]] = []
        for line in _lines(sections.get("__OPS_ADDR__", "")):
            parts = line.split()
            if parts:
                interfaces.append({"name": parts[0], "addresses": " ".join(parts[1:])})
        return [
            Fact("network", "interfaces", interfaces),
            Fact("network", "routes", _lines(sections.get("__OPS_ROUTE__", ""))),
            Fact("network", "dns", _lines(sections.get("__OPS_DNS__", ""))),
        ]
    if collector_id == "storage":
        disks = _df_rows(sections.get("__OPS_DF__", ""))
        inodes = _df_rows(sections.get("__OPS_INODE__", ""))
        mounts: list[dict[str, str]] = []
        for line in _lines(sections.get("__OPS_MOUNT__", "")):
            parts = line.split(maxsplit=2)
            if len(parts) == 3:
                mounts.append({"target": parts[0], "fstype": parts[1], "source": parts[2]})
        return [
            Fact("storage", "disks", disks),
            Fact("storage", "inodes", inodes),
            Fact("storage", "mounts", mounts),
            Fact("storage", "log_size", _lines(sections.get("__OPS_LOG_SIZE__", ""))[:5]),
        ]
    if collector_id == "security":
        current_user = _lines(sections.get("__OPS_USER__", ""))
        users: list[dict[str, Any]] = []
        for line in _lines(sections.get("__OPS_USERS__", "")):
            parts = line.split(":")
            if len(parts) == 3:
                users.append({"name": parts[0], "uid": parts[1], "shell": parts[2]})
        sshd: dict[str, str] = {}
        for line in _lines(sections.get("__OPS_SSHD__", "")):
            key, _, value = line.partition(" ")
            if key and value:
                sshd[key] = value.strip()
        sudo_rules = _lines(sections.get("__OPS_SUDO__", ""))
        return [
            Fact("security", "current_user", current_user[0] if current_user else ""),
            Fact("security", "login_users", users),
            Fact("security", "sshd", sshd),
            Fact("security", "sudo_rules", sudo_rules),
            Fact("security", "sudo_rule_count", len(sudo_rules)),
            Fact("security", "firewall", _lines(sections.get("__OPS_FIREWALL__", ""))[:40]),
            Fact(
                "security",
                "login_failed",
                _lines(sections.get("__OPS_LOGIN_FAILED__", ""))[:10],
            ),
        ]
    if collector_id == "runtime":
        versions: dict[str, str] = {}
        for key, name in (
            ("__OPS_JAVA__", "java"),
            ("__OPS_PY__", "python"),
            ("__OPS_NODE__", "node"),
        ):
            value = " ".join(_lines(sections.get(key, "")))
            if value:
                versions[name] = value[:200]
        timers = _lines(sections.get("__OPS_TIMERS__", ""))
        time_sync: dict[str, str] = {}
        for line in _lines(sections.get("__OPS_TIME__", "")):
            key, _, value = line.partition("=")
            if key.strip():
                time_sync[key.strip()] = value.strip()
        return [
            Fact("runtime", "versions", versions),
            Fact("runtime", "timers", timers[:30]),
            Fact("runtime", "cron", _lines(sections.get("__OPS_CRON__", ""))[:40]),
            Fact("runtime", "cron_d", _lines(sections.get("__OPS_CRON_D__", ""))[:20]),
            Fact("runtime", "time_sync", time_sync),
        ]
    if collector_id == "deploy":
        versions: dict[str, str] = {}
        for line in _lines(sections.get("__OPS_VER__", "")):
            name, _, value = line.partition("\t")
            if name.strip() and value.strip():
                versions[name.strip()] = value.strip()[:200]
        middleware: list[dict[str, str]] = []
        for line in _lines(sections.get("__OPS_BIN__", "")):
            name, _, path = line.partition("\t")
            if name.strip() and path.strip():
                middleware.append(
                    {
                        "name": name.strip(),
                        "path": path.strip(),
                        "version": versions.get(name.strip(), ""),
                    }
                )
        units: list[dict[str, str]] = []
        for line in _lines(sections.get("__OPS_UNIT__", "")):
            parts = line.split("\t")
            if len(parts) < 3:
                continue
            units.append(
                {"unit": parts[0], "exec": parts[1], "workdir": parts[2]}
            )
        nginx_options: dict[str, str] = {}
        nginx_files: list[str] = []
        for line in _lines(sections.get("__OPS_NGX__", "")):
            if line.startswith("--"):
                key, _, value = line.partition("=")
                nginx_options[key.lstrip("-")] = value
            else:
                nginx_files.append(line)
        deploy_scripts = [
            {"path": item["path"], "content": _redact_secrets(item["content"])[:16384]}
            for item in _file_rows(sections.get("__OPS_DEPLOY_FILES__", ""))
        ]
        startup_scripts: list[dict[str, Any]] = []
        for item in _file_rows(sections.get("__OPS_STARTUP_SCRIPTS__", "")):
            content = _redact_secrets(item["content"])[:16384]
            startup_scripts.append(
                {
                    "path": item["path"],
                    "content": content,
                    **_script_meta(item["path"], content),
                }
            )
        app_processes = _app_process_rows(sections.get("__OPS_APP_PROC__", ""))
        rc_local = [
            line.strip()
            for line in _lines(sections.get("__OPS_RC_LOCAL__", ""))
            if line.strip() and not line.lstrip().startswith("#")
        ][:40]
        custom_units = _custom_unit_rows(sections.get("__OPS_CUSTOM_UNITS__", ""))
        nginx_t_files = [
            line.rstrip(":")
            for line in _lines(sections.get("__OPS_NGINX_T_FILES__", ""))
        ]
        real_configs = _file_rows(sections.get("__OPS_NGINX_REAL_FILES__", ""))
        legacy_configs = _file_rows(sections.get("__OPS_NGINX_FILES__", ""))
        nginx_configs = [
            {"path": item["path"], "content": _redact_secrets(item["content"])[:16384]}
            for item in _merge_config_files(real_configs, legacy_configs)
        ]
        app_artifacts = _app_artifact_rows(sections.get("__OPS_APP_FILES__", ""))
        www_dirs = _lines(sections.get("__OPS_WWW_DIRS__", ""))[:30]
        source_dirs = _lines(sections.get("__OPS_SRC_DIRS__", ""))[:60]
        containers: list[dict[str, str]] = []
        for line in _lines(sections.get("__OPS_CONTAINERS__", "")):
            parts = line.split("\t")
            if len(parts) < 2 or not parts[0].strip():
                continue
            containers.append(
                {
                    "name": parts[0].strip(),
                    "image": parts[1].strip(),
                    "status": parts[2].strip() if len(parts) > 2 else "",
                    "ports": parts[3].strip() if len(parts) > 3 else "",
                }
            )
        return [
            Fact("deploy", "middleware", middleware),
            Fact("deploy", "middleware_count", len(middleware)),
            Fact("deploy", "containers", containers[:40]),
            Fact("deploy", "units", units),
            Fact("deploy", "processes", _lines(sections.get("__OPS_PROC__", ""))[:120]),
            Fact("deploy", "nginx_options", nginx_options),
            Fact("deploy", "nginx_files", nginx_files[:40]),
            Fact("deploy", "nginx_t_files", nginx_t_files[:24]),
            Fact("deploy", "deploy_scripts", deploy_scripts),
            Fact(
                "deploy",
                "deploy_script_paths",
                [item["path"] for item in deploy_scripts],
            ),
            Fact("deploy", "startup_scripts", startup_scripts),
            Fact(
                "deploy",
                "startup_script_paths",
                [item["path"] for item in startup_scripts],
            ),
            Fact("deploy", "app_processes", app_processes),
            Fact("deploy", "app_artifacts", app_artifacts),
            Fact("deploy", "www_dirs", www_dirs),
            Fact("deploy", "source_dirs", source_dirs),
            Fact("deploy", "rc_local", rc_local),
            Fact("deploy", "custom_units", custom_units),
            Fact("deploy", "nginx_configs", nginx_configs),
            Fact("deploy", "nginx_sites", _nginx_sites(nginx_configs)),
            Fact("deploy", "nginx_upstreams", _nginx_upstreams(nginx_configs)),
            Fact(
                "deploy",
                "certs",
                _cert_rows(sections.get("__OPS_CERTS__", "")),
            ),
            Fact(
                "deploy",
                "container_env",
                _container_env(sections.get("__OPS_CONTAINER_ENV__", "")),
            ),
            Fact("deploy", "compose_services", _compose_services(deploy_scripts)),
        ]
    if collector_id == "health":
        fd_line = _lines(sections.get("__OPS_FD__", ""))
        file_nr: dict[str, str] = {}
        if fd_line:
            parts = fd_line[0].split()
            if len(parts) >= 3:
                file_nr = {"used": parts[0], "allocated": parts[1], "max": parts[2]}
        upgrade_lines = _lines(sections.get("__OPS_UPGRADES__", ""))
        try:
            upgradable = int(upgrade_lines[-1]) if upgrade_lines else 0
        except ValueError:
            upgradable = -1
        return [
            Fact("health", "memory", _free_rows(sections.get("__OPS_FREE__", ""))),
            Fact("health", "swap", _lines(sections.get("__OPS_SWAP__", ""))[:5]),
            Fact("health", "top_cpu", _top_rows(sections.get("__OPS_TOP_CPU__", ""))),
            Fact("health", "top_mem", _top_rows(sections.get("__OPS_TOP_MEM__", ""))),
            Fact("health", "file_nr", file_nr),
            Fact(
                "health",
                "reboot_required",
                bool(_lines(sections.get("__OPS_REBOOT__", ""))),
            ),
            Fact("health", "upgradable_count", upgradable),
            Fact("health", "oom_kills", _lines(sections.get("__OPS_OOM__", ""))[:5]),
        ]
    if collector_id == "changes":
        return [
            Fact("changes", "uptime_since", sections.get("__OPS_UPTIME_SINCE__", "").strip()),
            Fact("changes", "recent_logins", _lines(sections.get("__OPS_LAST__", ""))[:20]),
        ]
    return []


def collect_server(
    settings: Settings,
    alias: str,
    *,
    mode: str = "quick",
) -> list[CollectorResult]:
    if alias not in (getattr(settings, "target_hosts", ()) or ()):
        raise ValueError(f"主机 {alias} 不在授权列表")
    target = find_target(settings, alias)
    collector_ids = _QUICK if mode != "full" else _FULL
    results: list[CollectorResult] = []
    for collector_id in collector_ids:
        started = _now()
        try:
            raw = run_remote(
                target,
                alias,
                _COMMANDS[collector_id],
                timeout=_COLLECTOR_TIMEOUT.get(collector_id, COLLECTOR_TIMEOUT),
                max_output_chars=MAX_EVIDENCE_CHARS,
            )
        except Exception as exc:
            results.append(
                CollectorResult(
                    collector_id=collector_id,
                    status="failed",
                    error=f"{type(exc).__name__}: {exc}"[:500],
                    coverage={"started_at": started.isoformat()},
                )
            )
            continue
        evidence = redact_text(raw or "")[:MAX_EVIDENCE_CHARS]
        truncated = len(raw or "") > MAX_EVIDENCE_CHARS
        try:
            facts = _parse(collector_id, raw or "")
        except Exception as exc:
            results.append(
                CollectorResult(
                    collector_id=collector_id,
                    status="partial",
                    evidence=evidence,
                    error=f"parse: {type(exc).__name__}: {exc}"[:500],
                    truncated=truncated,
                    coverage={"started_at": started.isoformat()},
                )
            )
            continue
        status = "success" if facts else "failed"
        results.append(
            CollectorResult(
                collector_id=collector_id,
                status=status,
                facts=facts,
                evidence=evidence,
                error=None if facts else "collector returned no parseable facts",
                truncated=truncated,
                coverage={
                    "started_at": started.isoformat(),
                    "duration_seconds": round((_now() - started).total_seconds(), 3),
                    "bytes": len((raw or "").encode("utf-8")),
                },
            )
        )
    return results


def evidence_expiry(category: str) -> datetime:
    return _now() + CATEGORY_TTL.get(category, timedelta(days=1))


def evidence_hash(content: str) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest()
