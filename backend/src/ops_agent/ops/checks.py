"""确定性巡检：只读采集、规则评估与隐患生命周期。

巡检不使用模型：命令是内置只读模板，规则是 Python 判定，
输出先脱敏再作为证据保存。单条规则可以产出多个隐患（如每个挂载点、
每个失败服务各一条），隐患按 ``规则 + 指纹`` 跨轮次去重。
"""

from __future__ import annotations

import hashlib
import threading
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable

from sqlalchemy.exc import IntegrityError

from core.redaction import redact_text

from ops_agent.config import Settings
from ops_agent.ops.scope import resolve_server_scope
from ops_agent.servers import find_target, run_remote

CHECK_CATEGORIES = {
    "security_baseline": "安全基线",
    "fault_sign": "故障征兆",
    "anomaly": "异常行为",
    "virus": "病毒特征",
}
CHECK_CATEGORY_ORDER = tuple(CHECK_CATEGORIES)
CHECK_STATUSES = ("pass", "fail", "error", "skipped")
FINDING_STATUSES = ("open", "acknowledged", "investigating", "resolved", "suppressed")
ACTIVE_FINDING_STATUSES = ("open", "acknowledged", "investigating")
CHECK_TIMEOUT_SECONDS = 60
MAX_EVIDENCE_CHARS = 4000

_PSEUDO_FS = {
    "proc",
    "sysfs",
    "devtmpfs",
    "devpts",
    "cgroup",
    "cgroup2",
    "securityfs",
    "debugfs",
    "tracefs",
    "pstore",
    "bpf",
    "configfs",
    "fusectl",
    "mqueue",
    "hugetlbfs",
    "autofs",
    "binfmt_misc",
    "rpc_pipefs",
    "nsfs",
    "squashfs",
}

CHECK_COMMAND = r"""
printf '__OPS_CHECK_ID__\n'; id -u 2>/dev/null; uname -r 2>/dev/null; head -5 /etc/os-release 2>/dev/null
printf '__OPS_CHECK_UPTIME__\n'; cat /proc/uptime 2>/dev/null
printf '__OPS_CHECK_SSH__\n'; grep -Eis '^[[:space:]]*(PermitRootLogin|PasswordAuthentication|PermitEmptyPasswords|PubkeyAuthentication|X11Forwarding|Port)[[:space:]]' /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null | head -40
printf '__OPS_CHECK_EMPTY_PW__\n'; awk -F: '($2==""){print $1}' /etc/shadow 2>/dev/null | head -20
printf '__OPS_CHECK_PERMS__\n'; stat -c '%a %U %G %n' /etc/passwd /etc/group /etc/shadow /etc/gshadow /etc/sudoers 2>/dev/null
printf '__OPS_CHECK_SUDOERS__\n'; grep -RhsE '^[^#].*NOPASSWD' /etc/sudoers /etc/sudoers.d 2>/dev/null | head -20
printf '__OPS_CHECK_AUTHKEYS__\n'; find /root /home -maxdepth 4 -name authorized_keys -printf '%m %u %p\n' 2>/dev/null | head -40
printf '__OPS_CHECK_CRON_PERMS__\n'; find /etc/cron.d /etc/cron.daily /etc/cron.hourly /etc/cron.weekly /etc/cron.monthly /var/spool/cron -maxdepth 2 -type f -printf '%m %u %p\n' 2>/dev/null | head -60
printf '__OPS_CHECK_WORLD_WRITABLE__\n'; find / -xdev -maxdepth 1 -type d -perm -0002 -printf '%m %p\n' 2>/dev/null | head -20
printf '__OPS_CHECK_SUID__\n'; timeout 8 find /tmp /var/tmp /dev/shm /home -xdev -type f -perm -4000 -printf '%m %u %p\n' 2>/dev/null | head -20
printf '__OPS_CHECK_PORTS__\n'; ss -tulnH 2>/dev/null | head -200
printf '__OPS_CHECK_SYSCTL__\n'; for k in net.ipv4.ip_forward net.ipv4.conf.all.accept_redirects net.ipv4.tcp_syncookies kernel.randomize_va_space; do printf '%s=' "$k"; sysctl -n "$k" 2>/dev/null; done
printf '__OPS_CHECK_FIREWALL__\n'; printf 'firewalld='; systemctl is-active firewalld 2>/dev/null; printf 'ufw='; systemctl is-active ufw 2>/dev/null; printf 'iptables='; iptables -S 2>/dev/null | head -1
printf '__OPS_CHECK_SELINUX__\n'; getenforce 2>/dev/null; grep -E '^SELINUX=' /etc/selinux/config 2>/dev/null
printf '__OPS_CHECK_SERVICES__\n'; printf 'auditd='; systemctl is-active auditd 2>/dev/null; printf 'fail2ban='; systemctl is-active fail2ban 2>/dev/null; printf 'chronyd='; systemctl is-active chronyd 2>/dev/null; printf 'ntpd='; systemctl is-active ntpd 2>/dev/null
printf '__OPS_CHECK_NTP__\n'; timedatectl show -p NTPSynchronized --value 2>/dev/null
printf '__OPS_CHECK_DISK__\n'; df -PkT 2>/dev/null | head -50
printf '__OPS_CHECK_INODE__\n'; df -iP 2>/dev/null | head -50
printf '__OPS_CHECK_FAILED__\n'; systemctl --failed --no-pager --no-legend 2>/dev/null | head -30
printf '__OPS_CHECK_OOM__\n'; (dmesg -T 2>/dev/null || journalctl -k --no-pager 2>/dev/null) | grep -iE 'out of memory|oom-killer|killed process' | tail -5
printf '__OPS_CHECK_ZOMBIE__\n'; ps -eo stat= 2>/dev/null | grep -c '^Z'
printf '__OPS_CHECK_MEM__\n'; free -m 2>/dev/null | awk '/Mem:/{print "mem "$2" "$3} /Swap:/{print "swap "$2" "$3}'
printf '__OPS_CHECK_LOAD__\n'; cat /proc/loadavg 2>/dev/null; nproc 2>/dev/null
printf '__OPS_CHECK_RO__\n'; awk '$4 ~ /(^|,)ro(,|$)/ {print $2}' /proc/mounts 2>/dev/null | head -20
printf '__OPS_CHECK_TMP_EXEC__\n'; timeout 8 find /tmp /var/tmp /dev/shm -xdev -maxdepth 2 -type f -perm /111 -printf '%m %u %p\n' 2>/dev/null | head -20
printf '__OPS_CHECK_TMP_HIDDEN__\n'; timeout 8 find /tmp /var/tmp /dev/shm -xdev -maxdepth 2 -name '.*' -printf '%u %p\n' 2>/dev/null | head -20
printf '__OPS_CHECK_LDPRELOAD__\n'; head -5 /etc/ld.so.preload 2>/dev/null; grep -RhsE '^[^#].*LD_PRELOAD' /etc/environment /etc/profile /etc/profile.d 2>/dev/null | head -10
printf '__OPS_CHECK_DOCKER__\n'; stat -c '%a %U %G %n' /var/run/docker.sock 2>/dev/null
printf '__OPS_CHECK_MINER__\n'; ps -eo pid,comm,args --no-headers 2>/dev/null | grep -Ei 'xmrig|kdevtmpfsi|kinsing|minerd|cpuminer|masscan|zmap' | grep -v grep | head -10
printf '__OPS_CHECK_MINER_FILES__\n'; ls -ld /tmp/kdevtmpfsi /tmp/kinsing /var/tmp/kdevtmpfsi /dev/shm/kdevtmpfsi 2>/dev/null
printf '__OPS_CHECK_CRON_SUSPICIOUS__\n'; grep -RhsEi 'curl|wget|base64|/tmp/|/dev/shm' /etc/cron.d /etc/cron.daily /etc/cron.hourly /var/spool/cron 2>/dev/null | head -20
printf '__OPS_CHECK_ROOT_HISTORY__\n'; ls -l /root/.bash_history 2>/dev/null; wc -l /root/.bash_history 2>/dev/null
"""


@dataclass
class CheckOutcome:
    status: str
    summary: str
    details: dict[str, Any] = field(default_factory=dict)
    fingerprint: str = ""
    title: str = ""
    severity: str | None = None
    evidence: str = ""


# ---------------------------------------------------------------------------
# 默认规则目录
# ---------------------------------------------------------------------------

def _rule(
    key: str,
    name: str,
    category: str,
    severity: str,
    check_type: str,
    *,
    params: dict[str, Any] | None = None,
    description: str = "",
    remediation: str = "",
    heavy: bool = False,
    enabled: bool = True,
) -> dict[str, Any]:
    return {
        "id": f"builtin:{key}",
        "name": name,
        "category": category,
        "severity": severity,
        "check_type": check_type,
        "params": params or {},
        "description": description or name,
        "remediation": remediation,
        "heavy": heavy,
        "enabled": enabled,
    }


DEFAULT_CHECK_RULES: tuple[dict[str, Any], ...] = (
    # ---- 安全基线 ----
    _rule(
        "ssh_root_login",
        "SSH 允许 root 直接登录",
        "security_baseline",
        "critical",
        "ssh_option",
        params={"option": "permitrootlogin", "bad": ["yes"]},
        remediation="在 sshd_config 中设置 PermitRootLogin no 或 prohibit-password，并重载 sshd。",
    ),
    _rule(
        "ssh_password_auth",
        "SSH 开启密码认证",
        "security_baseline",
        "warning",
        "ssh_option",
        params={"option": "passwordauthentication", "bad": ["yes"]},
        remediation="优先使用密钥登录；确需密码时配合 fail2ban 与强密码策略。",
    ),
    _rule(
        "ssh_empty_password",
        "SSH 允许空密码",
        "security_baseline",
        "critical",
        "ssh_option",
        params={"option": "permitemptypasswords", "bad": ["yes"]},
        remediation="设置 PermitEmptyPasswords no。",
    ),
    _rule(
        "ssh_x11_forwarding",
        "SSH 开启 X11 转发",
        "security_baseline",
        "info",
        "ssh_option",
        params={"option": "x11forwarding", "bad": ["yes"]},
        remediation="服务器不需要图形转发时设置 X11Forwarding no。",
    ),
    _rule(
        "empty_password_accounts",
        "存在空密码账号",
        "security_baseline",
        "critical",
        "empty_passwords",
        remediation="为相关账号设置强密码，或锁定不再使用的账号。",
    ),
    _rule(
        "passwd_permissions",
        "账号文件权限过宽",
        "security_baseline",
        "warning",
        "file_mode",
        params={"paths": {"/etc/passwd": ["644"], "/etc/group": ["644"]}},
        remediation="chmod 644 /etc/passwd /etc/group。",
    ),
    _rule(
        "shadow_permissions",
        "密码文件权限过宽",
        "security_baseline",
        "critical",
        "file_mode",
        params={
            "paths": {
                "/etc/shadow": ["640", "600", "000"],
                "/etc/gshadow": ["640", "600", "000"],
            }
        },
        remediation="chmod 640 /etc/shadow /etc/gshadow（或 600）。",
    ),
    _rule(
        "sudoers_nopasswd",
        "sudo 配置免密提权",
        "security_baseline",
        "warning",
        "sudoers_nopasswd",
        remediation="收敛 NOPASSWD 范围，避免普通账号无密码获得 root 权限。",
    ),
    _rule(
        "authorized_keys_permissions",
        "authorized_keys 权限过宽",
        "security_baseline",
        "critical",
        "authorized_keys_mode",
        remediation="chmod 600 ~/.ssh/authorized_keys，并确认属主正确。",
    ),
    _rule(
        "cron_permissions",
        "计划任务文件权限过宽",
        "security_baseline",
        "critical",
        "cron_mode",
        remediation="chmod 600/644 计划任务文件，移除组和其他用户的写权限。",
    ),
    _rule(
        "world_writable_root",
        "根目录下存在全局可写目录",
        "security_baseline",
        "warning",
        "world_writable",
        remediation="移除不必要的全局写权限；/tmp 应保留 sticky bit。",
    ),
    _rule(
        "suid_in_writable_paths",
        "可写目录中存在 SUID 文件",
        "security_baseline",
        "critical",
        "suid_paths",
        heavy=True,
        remediation="确认 SUID 文件来源，移除不必要的 setuid 位。",
    ),
    _rule(
        "public_database_port",
        "数据库/中间件端口暴露到公网",
        "security_baseline",
        "critical",
        "public_ports",
        params={"ports": [3306, 5432, 6379, 27017, 9200, 11211, 2181, 5672]},
        remediation="通过防火墙或 bind 127.0.0.1 限制访问，仅对可信网段开放。",
    ),
    _rule(
        "ip_forward_enabled",
        "开启 IP 转发",
        "security_baseline",
        "warning",
        "sysctl",
        params={"key": "net.ipv4.ip_forward", "bad": ["1"]},
        remediation="非路由/容器主机设置 net.ipv4.ip_forward=0。",
    ),
    _rule(
        "accept_redirects",
        "接受 ICMP 重定向",
        "security_baseline",
        "warning",
        "sysctl",
        params={"key": "net.ipv4.conf.all.accept_redirects", "bad": ["1"]},
        remediation="设置 net.ipv4.conf.all.accept_redirects=0。",
    ),
    _rule(
        "syncookies_disabled",
        "关闭 SYN Cookie",
        "security_baseline",
        "warning",
        "sysctl",
        params={"key": "net.ipv4.tcp_syncookies", "bad": ["0"]},
        remediation="设置 net.ipv4.tcp_syncookies=1。",
    ),
    _rule(
        "aslr_disabled",
        "关闭地址空间随机化",
        "security_baseline",
        "warning",
        "sysctl",
        params={"key": "kernel.randomize_va_space", "bad": ["0"]},
        remediation="设置 kernel.randomize_va_space=2。",
    ),
    _rule(
        "firewall_inactive",
        "主机防火墙未启用",
        "security_baseline",
        "warning",
        "firewall_active",
        remediation="启用 firewalld/ufw 或配置 iptables/nftables 规则。",
    ),
    _rule(
        "selinux_disabled",
        "SELinux 未启用",
        "security_baseline",
        "warning",
        "selinux",
        remediation="在支持 SELinux 的发行版上启用 enforcing；否则用 AppArmor 等替代。",
    ),
    _rule(
        "auditd_inactive",
        "审计服务未运行",
        "security_baseline",
        "info",
        "service_active",
        params={"service": "auditd"},
        remediation="安装并启用 auditd，保留关键系统调用审计。",
    ),
    _rule(
        "fail2ban_inactive",
        "登录防暴力破解未启用",
        "security_baseline",
        "info",
        "service_active",
        params={"service": "fail2ban"},
        remediation="对公网 SSH 建议启用 fail2ban 或等效的登录限速。",
    ),
    _rule(
        "ntp_not_synced",
        "系统时间未同步",
        "security_baseline",
        "warning",
        "ntp_synced",
        remediation="启用 chronyd/ntpd 或 systemd-timesyncd，确保时间同步。",
    ),
    _rule(
        "docker_socket_world",
        "Docker Socket 权限过宽",
        "security_baseline",
        "warning",
        "docker_socket",
        remediation="将 docker.sock 权限收紧到 root:docker 660，避免全局可写。",
    ),
    _rule(
        "root_history_missing",
        "root 命令历史缺失",
        "anomaly",
        "info",
        "root_history",
        remediation="确认是否被清理或指向 /dev/null；保留审计所需的历史。",
    ),
    _rule(
        "ld_preload_present",
        "存在 LD_PRELOAD 注入",
        "virus",
        "critical",
        "ld_preload",
        remediation="检查 /etc/ld.so.preload 与 profile 中的 LD_PRELOAD 来源，移除未知库。",
    ),
    _rule(
        "tmp_executable",
        "临时目录存在可执行文件",
        "virus",
        "critical",
        "tmp_exec",
        heavy=True,
        remediation="确认文件来源；临时目录不应存放可执行程序。",
    ),
    _rule(
        "tmp_hidden",
        "临时目录存在隐藏文件",
        "anomaly",
        "info",
        "tmp_hidden",
        heavy=True,
        remediation="检查隐藏文件的来源与用途，清理未知文件。",
    ),
    # ---- 故障征兆 ----
    _rule(
        "disk_usage_high",
        "磁盘使用率过高",
        "fault_sign",
        "critical",
        "disk_usage",
        params={"warning": 80, "critical": 90},
        remediation="清理日志/临时文件或扩容；确认不是异常写入导致。",
    ),
    _rule(
        "inode_usage_high",
        "inode 使用率过高",
        "fault_sign",
        "warning",
        "inode_usage",
        params={"warning": 80, "critical": 90},
        remediation="查找小文件密集目录，清理过期缓存或扩容 inode。",
    ),
    _rule(
        "failed_services",
        "存在失败的系统服务",
        "fault_sign",
        "warning",
        "failed_services",
        remediation="systemctl status <service> 查看失败原因并修复。",
    ),
    _rule(
        "oom_events",
        "近期发生 OOM",
        "fault_sign",
        "critical",
        "oom_events",
        remediation="检查内存占用与 limits，调整服务内存或增加 swap/内存。",
    ),
    _rule(
        "zombie_processes",
        "存在僵尸进程",
        "fault_sign",
        "warning",
        "zombie_processes",
        params={"threshold": 1},
        remediation="定位父进程并重启；长期僵尸进程会耗尽 PID。",
    ),
    _rule(
        "swap_usage_high",
        "Swap 使用率过高",
        "fault_sign",
        "warning",
        "swap_usage",
        params={"threshold": 80},
        remediation="排查内存泄漏或增加内存，避免持续换页影响性能。",
    ),
    _rule(
        "memory_usage_high",
        "内存使用率过高",
        "fault_sign",
        "warning",
        "memory_usage",
        params={"threshold": 90},
        remediation="定位高内存进程，检查缓存与泄漏。",
    ),
    _rule(
        "load_high",
        "系统负载过高",
        "fault_sign",
        "warning",
        "load_high",
        params={"factor": 2.0},
        remediation="定位高 CPU/IO 进程，确认是否与业务峰值或异常任务有关。",
    ),
    _rule(
        "readonly_filesystem",
        "文件系统只读",
        "fault_sign",
        "critical",
        "readonly_mounts",
        remediation="检查 dmesg 中的文件系统错误；只读通常是故障保护。",
    ),
    _rule(
        "recent_reboot",
        "主机近期重启",
        "fault_sign",
        "info",
        "uptime_low",
        params={"seconds": 3600},
        remediation="确认重启原因，排除异常崩溃或误操作。",
    ),
    # ---- 异常行为 / 病毒 ----
    _rule(
        "miner_process",
        "发现挖矿或扫描进程",
        "virus",
        "critical",
        "miner_process",
        remediation="隔离主机，终止进程，排查入口（弱口令、未修复漏洞、恶意脚本）。",
    ),
    _rule(
        "miner_files",
        "发现已知挖矿文件",
        "virus",
        "critical",
        "miner_files",
        remediation="隔离主机并取证，删除前保留样本与进程信息。",
    ),
    _rule(
        "suspicious_cron",
        "计划任务包含下载/执行行为",
        "anomaly",
        "critical",
        "suspicious_cron",
        remediation="逐条确认计划任务来源，移除未知的下载执行条目。",
    ),
)


_DEFAULT_RULES_LOCK = threading.Lock()


def ensure_default_check_rules(repo: Any, *, only_missing: bool = False) -> None:
    """写入内置规则；已有规则保留用户启停状态。

    并发调用（多个页签同时加载、多个 worker）时，另一处可能刚好插入同一
    ``builtin:*`` 主键；这里把唯一约束冲突视为“已被写入”，不让首次加载
    因竞争返回 500。
    """
    with _DEFAULT_RULES_LOCK:
        existing = {item.id: item for item in repo.list_check_rules()}
        for rule in DEFAULT_CHECK_RULES:
            record = existing.get(rule["id"])
            if record is None:
                try:
                    repo.create_check_rule(
                        id=rule["id"],
                        workspace_id=None,
                        server_id=None,
                        name=rule["name"],
                        category=rule["category"],
                        severity=rule["severity"],
                        description=rule["description"],
                        check_type=rule["check_type"],
                        params=dict(rule["params"]),
                        remediation=rule["remediation"],
                        enabled=rule["enabled"],
                        builtin=True,
                        heavy=rule["heavy"],
                    )
                except IntegrityError:
                    continue
                continue
            if only_missing:
                continue
            repo.update_check_rule(
                record.id,
                name=rule["name"],
                category=rule["category"],
                severity=rule["severity"],
                description=rule["description"],
                check_type=rule["check_type"],
                params=dict(rule["params"]),
                remediation=rule["remediation"],
                heavy=rule["heavy"],
                builtin=True,
            )


# ---------------------------------------------------------------------------
# 采集与解析
# ---------------------------------------------------------------------------

def _sections(raw: str) -> dict[str, str]:
    result: dict[str, str] = {}
    current: str | None = None
    buffer: list[str] = []
    for line in raw.splitlines():
        if line.startswith("__OPS_CHECK_") and line.endswith("__"):
            if current is not None:
                result[current] = "\n".join(buffer).strip()
            current = line
            buffer = []
        elif current is not None:
            buffer.append(line)
    if current is not None:
        result[current] = "\n".join(buffer).strip()
    return result


def _lines(value: str) -> list[str]:
    return [line.strip() for line in value.splitlines() if line.strip()]


def _int(value: Any, default: int = 0) -> int:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return default


def _float(value: Any, default: float = 0.0) -> float:
    try:
        return float(str(value).strip())
    except (TypeError, ValueError):
        return default


def _parse_ssh(value: str) -> dict[str, str]:
    result: dict[str, str] = {}
    for line in _lines(value):
        _, _, body = line.rpartition(":")
        parts = body.split()
        if len(parts) < 2:
            continue
        key = parts[0].lower()
        result.setdefault(key, parts[1].lower())
    return result


def _parse_ports(value: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in _lines(value):
        parts = line.split()
        if len(parts) < 5:
            continue
        local = parts[4]
        if ":" not in local:
            continue
        address, _, port = local.rpartition(":")
        rows.append(
            {
                "proto": parts[0],
                "address": address,
                "port": _int(port, -1),
            }
        )
    return rows


def _parse_perms(value: str) -> dict[str, dict[str, str]]:
    result: dict[str, dict[str, str]] = {}
    for line in _lines(value):
        parts = line.split()
        if len(parts) < 4:
            continue
        result[parts[-1]] = {
            "mode": parts[0],
            "user": parts[1],
            "group": parts[2],
        }
    return result


def _parse_entries(value: str) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for line in _lines(value):
        parts = line.split()
        if len(parts) < 3:
            continue
        rows.append(
            {
                "mode": parts[0],
                "user": parts[1],
                "path": " ".join(parts[2:]),
            }
        )
    return rows


def _parse_mode_paths(value: str) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for line in _lines(value):
        parts = line.split()
        if len(parts) < 2:
            continue
        rows.append({"mode": parts[0], "path": " ".join(parts[1:])})
    return rows


def _parse_user_paths(value: str) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for line in _lines(value):
        parts = line.split()
        if len(parts) < 2:
            continue
        rows.append({"user": parts[0], "path": " ".join(parts[1:])})
    return rows


def _parse_df(value: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in _lines(value)[1:]:
        parts = line.split()
        if len(parts) < 7:
            continue
        fs_type = parts[1]
        if fs_type in _PSEUDO_FS:
            continue
        rows.append(
            {
                "filesystem": parts[0],
                "type": fs_type,
                "size": parts[2],
                "used": parts[3],
                "available": parts[4],
                "percent": _float(str(parts[5]).rstrip("%")),
                "mount": " ".join(parts[6:]),
            }
        )
    return rows


def _parse_df_inode(value: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in _lines(value)[1:]:
        parts = line.split()
        if len(parts) < 6:
            continue
        rows.append(
            {
                "filesystem": parts[0],
                "inodes": _int(parts[1]),
                "used": _int(parts[2]),
                "free": _int(parts[3]),
                "percent": _float(str(parts[4]).rstrip("%")),
                "mount": " ".join(parts[5:]),
            }
        )
    return rows


def _parse_services(value: str) -> dict[str, str]:
    result: dict[str, str] = {}
    for line in _lines(value):
        key, _, state = line.partition("=")
        result[key.strip().lower()] = state.strip().lower() or "unknown"
    return result


def _parse_sysctl(value: str) -> dict[str, str]:
    result: dict[str, str] = {}
    for line in _lines(value):
        key, _, val = line.partition("=")
        result[key.strip()] = val.strip()
    return result


def parse_check_output(raw: str) -> dict[str, Any]:
    sections = _sections(raw)
    id_lines = _lines(sections.get("__OPS_CHECK_ID__", ""))
    uid = _int(id_lines[0], -1) if id_lines else -1
    kernel = id_lines[1] if len(id_lines) > 1 else ""
    os_lines = id_lines[2:] if len(id_lines) > 2 else []
    os_name = ""
    for line in os_lines:
        if line.startswith("PRETTY_NAME="):
            os_name = line.split("=", 1)[1].strip().strip('"')
            break
    uptime = _float((_lines(sections.get("__OPS_CHECK_UPTIME__", "")) or ["0"])[0])
    mem_lines = _lines(sections.get("__OPS_CHECK_MEM__", ""))
    mem: dict[str, int] = {}
    swap: dict[str, int] = {}
    for line in mem_lines:
        parts = line.split()
        if len(parts) < 3:
            continue
        if parts[0] == "mem":
            mem = {"total": _int(parts[1]), "used": _int(parts[2])}
        elif parts[0] == "swap":
            swap = {"total": _int(parts[1]), "used": _int(parts[2])}
    load_lines = _lines(sections.get("__OPS_CHECK_LOAD__", ""))
    load = [_float(item) for item in (load_lines[0].split()[:3] if load_lines else [])]
    cpu_count = _int(load_lines[1], 1) if len(load_lines) > 1 else 1
    firewall = _parse_services(sections.get("__OPS_CHECK_FIREWALL__", ""))
    selinux_lines = _lines(sections.get("__OPS_CHECK_SELINUX__", ""))
    selinux = ""
    for line in selinux_lines:
        if line.startswith("SELINUX="):
            selinux = line.split("=", 1)[1].strip().lower()
        elif line.lower() in {"enforcing", "permissive", "disabled"}:
            selinux = line.lower()
    failed = []
    for line in _lines(sections.get("__OPS_CHECK_FAILED__", "")):
        parts = line.split()
        if parts and parts[0].endswith(".service"):
            failed.append(parts[0])
    return {
        "uid": uid,
        "kernel": kernel,
        "os": os_name,
        "uptime_seconds": int(uptime),
        "ssh": _parse_ssh(sections.get("__OPS_CHECK_SSH__", "")),
        "empty_passwords": _lines(sections.get("__OPS_CHECK_EMPTY_PW__", "")),
        "perms": _parse_perms(sections.get("__OPS_CHECK_PERMS__", "")),
        "sudoers_nopasswd": _lines(sections.get("__OPS_CHECK_SUDOERS__", "")),
        "authorized_keys": _parse_entries(sections.get("__OPS_CHECK_AUTHKEYS__", "")),
        "cron_files": _parse_entries(sections.get("__OPS_CHECK_CRON_PERMS__", "")),
        "world_writable": _parse_mode_paths(
            sections.get("__OPS_CHECK_WORLD_WRITABLE__", "")
        ),
        "suid": _parse_entries(sections.get("__OPS_CHECK_SUID__", "")),
        "ports": _parse_ports(sections.get("__OPS_CHECK_PORTS__", "")),
        "sysctl": _parse_sysctl(sections.get("__OPS_CHECK_SYSCTL__", "")),
        "firewall": firewall,
        "selinux": selinux,
        "services": _parse_services(sections.get("__OPS_CHECK_SERVICES__", "")),
        "ntp": sections.get("__OPS_CHECK_NTP__", "").strip().lower(),
        "disks": _parse_df(sections.get("__OPS_CHECK_DISK__", "")),
        "inodes": _parse_df_inode(sections.get("__OPS_CHECK_INODE__", "")),
        "failed_services": failed,
        "oom": _lines(sections.get("__OPS_CHECK_OOM__", "")),
        "zombies": _int(
            (_lines(sections.get("__OPS_CHECK_ZOMBIE__", "")) or ["0"])[0]
        ),
        "memory": mem,
        "swap": swap,
        "load": load,
        "cpu_count": cpu_count,
        "readonly_mounts": _lines(sections.get("__OPS_CHECK_RO__", "")),
        "tmp_exec": _parse_entries(sections.get("__OPS_CHECK_TMP_EXEC__", "")),
        "tmp_hidden": _parse_user_paths(
            sections.get("__OPS_CHECK_TMP_HIDDEN__", "")
        ),
        "ld_preload": _lines(sections.get("__OPS_CHECK_LDPRELOAD__", "")),
        "docker_socket": sections.get("__OPS_CHECK_DOCKER__", "").strip(),
        "miner_processes": _lines(sections.get("__OPS_CHECK_MINER__", "")),
        "miner_files": _lines(sections.get("__OPS_CHECK_MINER_FILES__", "")),
        "suspicious_cron": _lines(
            sections.get("__OPS_CHECK_CRON_SUSPICIOUS__", "")
        ),
        "root_history": _lines(sections.get("__OPS_CHECK_ROOT_HISTORY__", "")),
        "raw": redact_text(raw)[:MAX_EVIDENCE_CHARS],
    }


def collect_check_context(
    settings: Settings, server_id: str
) -> tuple[dict[str, Any] | None, str | None]:
    if server_id not in (getattr(settings, "target_hosts", ()) or ()):
        return None, f"主机 {server_id} 不在授权列表"
    target = find_target(settings, server_id)
    try:
        raw = run_remote(
            target,
            server_id,
            CHECK_COMMAND,
            timeout=int(
                getattr(settings, "check_timeout_seconds", CHECK_TIMEOUT_SECONDS)
                or CHECK_TIMEOUT_SECONDS
            ),
            max_output_chars=200_000,
        )
    except Exception as exc:
        return None, f"{type(exc).__name__}: {exc}"[:500]
    if not raw or not raw.strip():
        return None, "巡检命令没有返回输出"
    try:
        return parse_check_output(raw), None
    except Exception as exc:
        return None, f"parse: {type(exc).__name__}: {exc}"[:500]


# ---------------------------------------------------------------------------
# 规则评估
# ---------------------------------------------------------------------------

def _fingerprint(rule: dict[str, Any], suffix: str) -> str:
    value = f"{rule.get('id') or rule.get('check_type')}:{suffix}"
    if len(value) <= 200:
        return value
    return value[:150] + ":" + hashlib.sha1(value.encode("utf-8")).hexdigest()[:32]


def _outcome(
    rule: dict[str, Any],
    status: str,
    summary: str,
    *,
    suffix: str = "",
    title: str = "",
    details: dict[str, Any] | None = None,
    severity: str | None = None,
    evidence: str = "",
) -> CheckOutcome:
    return CheckOutcome(
        status=status,
        summary=summary,
        details=details or {},
        fingerprint=_fingerprint(rule, suffix) if suffix else "",
        title=title or rule["name"],
        severity=severity,
        evidence=evidence,
    )


def _bad_mode(mode: str, mask: int) -> bool:
    try:
        return bool(int(mode, 8) & mask)
    except ValueError:
        return False


def _eval_ssh_option(rule, ctx, params):
    option = str(params.get("option") or "").lower()
    if not ctx["ssh"]:
        return [_outcome(rule, "skipped", "未读取到 sshd 配置")]
    value = ctx["ssh"].get(option)
    if value is None:
        return [_outcome(rule, "pass", f"未显式配置 {option}，使用默认值")]
    bad = {str(item).lower() for item in params.get("bad") or []}
    if value in bad:
        return [
            _outcome(
                rule,
                "fail",
                f"sshd 配置 {option} = {value}",
                suffix=f"ssh:{option}",
                title=f"SSH 配置不安全：{option}={value}",
                details={"option": option, "value": value},
            )
        ]
    return [_outcome(rule, "pass", f"sshd 配置 {option} = {value}")]


def _eval_empty_passwords(rule, ctx, params):
    users = ctx["empty_passwords"]
    if ctx["uid"] != 0:
        return [_outcome(rule, "skipped", "需要 root 权限读取 /etc/shadow")]
    if not users:
        return [_outcome(rule, "pass", "未发现空密码账号")]
    return [
        _outcome(
            rule,
            "fail",
            f"账号 {user} 为空密码",
            suffix=f"user:{user}",
            title=f"空密码账号：{user}",
            details={"user": user},
        )
        for user in users
    ]


def _eval_file_mode(rule, ctx, params):
    paths = params.get("paths") or {}
    if not ctx["perms"]:
        return [_outcome(rule, "skipped", "未读取到文件权限")]
    failures: list[CheckOutcome] = []
    checked = 0
    for path, allowed in paths.items():
        info = ctx["perms"].get(path)
        if info is None:
            continue
        checked += 1
        if info["mode"] not in {str(item) for item in allowed}:
            failures.append(
                _outcome(
                    rule,
                    "fail",
                    f"{path} 权限为 {info['mode']}，应为 {'/'.join(map(str, allowed))}",
                    suffix=f"path:{path}",
                    title=f"权限过宽：{path} ({info['mode']})",
                    details={"path": path, **info},
                )
            )
    if failures:
        return failures
    if not checked:
        return [_outcome(rule, "skipped", "目标文件不存在")]
    return [_outcome(rule, "pass", f"{checked} 个文件权限正常")]


def _eval_sudoers(rule, ctx, params):
    if ctx["uid"] != 0:
        return [_outcome(rule, "skipped", "需要 root 权限读取 sudoers")]
    lines = ctx["sudoers_nopasswd"]
    if not lines:
        return [_outcome(rule, "pass", "未发现 NOPASSWD 配置")]
    return [
        _outcome(
            rule,
            "fail",
            f"sudo 免密配置：{line[:160]}",
            suffix=f"line:{hashlib.sha1(line.encode()).hexdigest()[:16]}",
            title="sudo 免密提权配置",
            details={"line": line[:500]},
        )
        for line in lines
    ]


def _eval_authorized_keys(rule, ctx, params):
    if not ctx["authorized_keys"]:
        return [_outcome(rule, "pass", "未发现 authorized_keys")]
    failures = [
        _outcome(
            rule,
            "fail",
            f"{item['path']} 权限为 {item['mode']}，组/其他用户可写",
            suffix=f"path:{item['path']}",
            title=f"authorized_keys 权限过宽：{item['path']}",
            details=item,
        )
        for item in ctx["authorized_keys"]
        if _bad_mode(item["mode"], 0o022)
    ]
    return failures or [_outcome(rule, "pass", "authorized_keys 权限正常")]


def _eval_cron_mode(rule, ctx, params):
    if not ctx["cron_files"]:
        return [_outcome(rule, "skipped", "未发现计划任务文件")]
    failures = [
        _outcome(
            rule,
            "fail",
            f"{item['path']} 权限为 {item['mode']}，组/其他用户可写",
            suffix=f"path:{item['path']}",
            title=f"计划任务权限过宽：{item['path']}",
            details=item,
        )
        for item in ctx["cron_files"]
        if _bad_mode(item["mode"], 0o022)
    ]
    return failures or [_outcome(rule, "pass", "计划任务文件权限正常")]


def _eval_world_writable(rule, ctx, params):
    if not ctx["world_writable"]:
        return [_outcome(rule, "pass", "根目录未发现全局可写目录")]
    failures = []
    for item in ctx["world_writable"]:
        try:
            sticky = bool(int(item["mode"], 8) & 0o1000)
        except ValueError:
            sticky = False
        if sticky:
            continue
        failures.append(
            _outcome(
                rule,
                "fail",
                f"{item['path']} 全局可写且无 sticky bit",
                suffix=f"path:{item['path']}",
                title=f"全局可写目录：{item['path']}",
                details=item,
            )
        )
    return failures or [_outcome(rule, "pass", "全局可写目录均带 sticky bit")]


def _eval_suid(rule, ctx, params):
    if not ctx["suid"]:
        return [_outcome(rule, "pass", "可写目录未发现 SUID 文件")]
    return [
        _outcome(
            rule,
            "fail",
            f"{item['path']} 带 SUID 位",
            suffix=f"path:{item['path']}",
            title=f"可写目录中的 SUID 文件：{item['path']}",
            details=item,
        )
        for item in ctx["suid"]
    ]


def _eval_public_ports(rule, ctx, params):
    risky = {_int(item, -1) for item in params.get("ports") or []}
    if not ctx["ports"]:
        return [_outcome(rule, "skipped", "未读取到监听端口")]
    public = {"0.0.0.0", "::", "[::]", "*", ""}
    failures = [
        _outcome(
            rule,
            "fail",
            f"{item['proto']} 端口 {item['port']} 监听在 {item['address'] or '*'}",
            suffix=f"port:{item['port']}:{item['proto']}",
            title=f"高风险端口暴露：{item['port']}/{item['proto']}",
            details=item,
        )
        for item in ctx["ports"]
        if item["port"] in risky and item["address"] in public
    ]
    return failures or [_outcome(rule, "pass", "高风险端口未暴露到公网")]


def _eval_sysctl(rule, ctx, params):
    key = str(params.get("key") or "")
    value = ctx["sysctl"].get(key)
    if value is None:
        return [_outcome(rule, "skipped", f"未读取到 {key}")]
    bad = {str(item) for item in params.get("bad") or []}
    if value in bad:
        return [
            _outcome(
                rule,
                "fail",
                f"{key} = {value}",
                suffix=f"sysctl:{key}",
                title=f"内核参数不安全：{key}={value}",
                details={"key": key, "value": value},
            )
        ]
    return [_outcome(rule, "pass", f"{key} = {value}")]


def _eval_firewall(rule, ctx, params):
    values = ctx["firewall"]
    if not values:
        return [_outcome(rule, "skipped", "未读取到防火墙状态")]
    active = any(
        values.get(name) == "active" for name in ("firewalld", "ufw")
    )
    if not active and values.get("iptables", "").startswith(("-P", "-A")):
        active = True
    if active:
        return [_outcome(rule, "pass", "主机防火墙已启用")]
    return [
        _outcome(
            rule,
            "fail",
            "firewalld/ufw 均未运行，iptables 未发现规则",
            suffix="firewall",
            title="主机防火墙未启用",
            details=values,
        )
    ]


def _eval_selinux(rule, ctx, params):
    value = ctx["selinux"]
    if not value:
        return [_outcome(rule, "skipped", "未检测到 SELinux")]
    if value == "enforcing":
        return [_outcome(rule, "pass", "SELinux 处于 enforcing")]
    return [
        _outcome(
            rule,
            "fail",
            f"SELinux 状态为 {value}",
            suffix="selinux",
            title=f"SELinux 未强制：{value}",
            details={"state": value},
        )
    ]


def _eval_service_active(rule, ctx, params):
    service = str(params.get("service") or "")
    state = ctx["services"].get(service)
    if not state or state == "unknown":
        return [_outcome(rule, "skipped", f"未检测到 {service}")]
    if state == "active":
        return [_outcome(rule, "pass", f"{service} 正在运行")]
    return [
        _outcome(
            rule,
            "fail",
            f"{service} 状态为 {state}",
            suffix=f"service:{service}",
            title=f"服务未运行：{service}",
            details={"service": service, "state": state},
        )
    ]


def _eval_ntp(rule, ctx, params):
    value = ctx["ntp"]
    if value in {"yes", "true", "1"}:
        return [_outcome(rule, "pass", "系统时间已同步")]
    if value in {"no", "false", "0"}:
        return [
            _outcome(
                rule,
                "fail",
                "timedatectl 报告时间未同步",
                suffix="ntp",
                title="系统时间未同步",
            )
        ]
    return [_outcome(rule, "skipped", "未读取到时间同步状态")]


def _eval_docker_socket(rule, ctx, params):
    value = ctx["docker_socket"]
    if not value:
        return [_outcome(rule, "skipped", "未发现 docker.sock")]
    parts = value.split()
    mode = parts[0] if parts else ""
    if _bad_mode(mode, 0o006):
        return [
            _outcome(
                rule,
                "fail",
                f"docker.sock 权限为 {mode}",
                suffix="docker:socket",
                title=f"Docker Socket 权限过宽：{mode}",
                details={"line": value},
            )
        ]
    return [_outcome(rule, "pass", f"docker.sock 权限为 {mode}")]


def _eval_root_history(rule, ctx, params):
    if ctx["uid"] != 0:
        return [_outcome(rule, "skipped", "需要 root 权限读取 root 历史")]
    lines = ctx["root_history"]
    if not lines:
        return [
            _outcome(
                rule,
                "fail",
                "未找到 /root/.bash_history",
                suffix="root:history",
                title="root 命令历史缺失",
            )
        ]
    count = 0
    for line in lines:
        parts = line.split()
        if parts and parts[0].isdigit():
            count = _int(parts[0])
    if count == 0:
        return [
            _outcome(
                rule,
                "fail",
                "root 命令历史为空",
                suffix="root:history",
                title="root 命令历史为空",
            )
        ]
    return [_outcome(rule, "pass", f"root 命令历史 {count} 行")]


def _eval_ld_preload(rule, ctx, params):
    lines = [line for line in ctx["ld_preload"] if line.strip()]
    if not lines:
        return [_outcome(rule, "pass", "未发现 LD_PRELOAD 注入")]
    return [
        _outcome(
            rule,
            "fail",
            f"发现 LD_PRELOAD：{line[:160]}",
            suffix=f"line:{hashlib.sha1(line.encode()).hexdigest()[:16]}",
            title="发现 LD_PRELOAD 注入",
            details={"line": line[:500]},
        )
        for line in lines
    ]


def _eval_tmp_exec(rule, ctx, params):
    if not ctx["tmp_exec"]:
        return [_outcome(rule, "pass", "临时目录未发现可执行文件")]
    return [
        _outcome(
            rule,
            "fail",
            f"{item['path']} 可执行",
            suffix=f"path:{item['path']}",
            title=f"临时目录可执行文件：{item['path']}",
            details=item,
        )
        for item in ctx["tmp_exec"]
    ]


def _eval_tmp_hidden(rule, ctx, params):
    if not ctx["tmp_hidden"]:
        return [_outcome(rule, "pass", "临时目录未发现隐藏文件")]
    return [
        _outcome(
            rule,
            "fail",
            f"{item['path']} 为隐藏文件",
            suffix=f"path:{item['path']}",
            title=f"临时目录隐藏文件：{item['path']}",
            details=item,
        )
        for item in ctx["tmp_hidden"]
    ]


def _eval_disk(rule, ctx, params):
    if not ctx["disks"]:
        return [_outcome(rule, "skipped", "未读取到磁盘使用率")]
    warning = _float(params.get("warning"), 80)
    critical = _float(params.get("critical"), 90)
    failures = []
    for item in ctx["disks"]:
        percent = item["percent"]
        if percent >= critical:
            failures.append(
                _outcome(
                    rule,
                    "fail",
                    f"{item['mount']} 使用率 {percent:.1f}%",
                    suffix=f"mount:{item['mount']}",
                    title=f"磁盘使用率过高：{item['mount']} {percent:.0f}%",
                    details=item,
                    severity="critical",
                )
            )
        elif percent >= warning:
            failures.append(
                _outcome(
                    rule,
                    "fail",
                    f"{item['mount']} 使用率 {percent:.1f}%",
                    suffix=f"mount:{item['mount']}",
                    title=f"磁盘使用率偏高：{item['mount']} {percent:.0f}%",
                    details=item,
                    severity="warning",
                )
            )
    return failures or [_outcome(rule, "pass", "磁盘使用率正常")]


def _eval_inode(rule, ctx, params):
    if not ctx["inodes"]:
        return [_outcome(rule, "skipped", "未读取到 inode 使用率")]
    warning = _float(params.get("warning"), 80)
    critical = _float(params.get("critical"), 90)
    failures = []
    for item in ctx["inodes"]:
        percent = item["percent"]
        if percent >= warning:
            failures.append(
                _outcome(
                    rule,
                    "fail",
                    f"{item['mount']} inode 使用率 {percent:.1f}%",
                    suffix=f"mount:{item['mount']}",
                    title=f"inode 使用率过高：{item['mount']} {percent:.0f}%",
                    details=item,
                    severity="critical" if percent >= critical else "warning",
                )
            )
    return failures or [_outcome(rule, "pass", "inode 使用率正常")]


def _eval_failed_services(rule, ctx, params):
    services = ctx["failed_services"]
    if not services:
        return [_outcome(rule, "pass", "没有失败的系统服务")]
    return [
        _outcome(
            rule,
            "fail",
            f"{name} 处于 failed",
            suffix=f"service:{name}",
            title=f"服务失败：{name}",
            details={"service": name},
        )
        for name in services
    ]


def _eval_oom(rule, ctx, params):
    lines = ctx["oom"]
    if not lines:
        return [_outcome(rule, "pass", "近期未发现 OOM")]
    return [
        _outcome(
            rule,
            "fail",
            f"近期 OOM 记录：{lines[-1][:160]}",
            suffix="oom:recent",
            title="近期发生 OOM",
            details={"lines": lines},
        )
    ]


def _eval_zombies(rule, ctx, params):
    count = ctx["zombies"]
    threshold = _int(params.get("threshold"), 1)
    if count < threshold:
        return [_outcome(rule, "pass", f"僵尸进程 {count} 个")]
    return [
        _outcome(
            rule,
            "fail",
            f"存在 {count} 个僵尸进程",
            suffix="zombie",
            title=f"存在 {count} 个僵尸进程",
            details={"count": count},
        )
    ]


def _eval_swap(rule, ctx, params):
    total = ctx["swap"].get("total", 0)
    if total <= 0:
        return [_outcome(rule, "skipped", "未配置 swap")]
    used = ctx["swap"].get("used", 0)
    percent = used / total * 100
    threshold = _float(params.get("threshold"), 80)
    if percent >= threshold:
        return [
            _outcome(
                rule,
                "fail",
                f"swap 使用率 {percent:.1f}%",
                suffix="swap",
                title=f"Swap 使用率过高：{percent:.0f}%",
                details={"used_mb": used, "total_mb": total},
            )
        ]
    return [_outcome(rule, "pass", f"swap 使用率 {percent:.1f}%")]


def _eval_memory(rule, ctx, params):
    total = ctx["memory"].get("total", 0)
    if total <= 0:
        return [_outcome(rule, "skipped", "未读取到内存信息")]
    used = ctx["memory"].get("used", 0)
    percent = used / total * 100
    threshold = _float(params.get("threshold"), 90)
    if percent >= threshold:
        return [
            _outcome(
                rule,
                "fail",
                f"内存使用率 {percent:.1f}%",
                suffix="memory",
                title=f"内存使用率过高：{percent:.0f}%",
                details={"used_mb": used, "total_mb": total},
            )
        ]
    return [_outcome(rule, "pass", f"内存使用率 {percent:.1f}%")]


def _eval_load(rule, ctx, params):
    if not ctx["load"]:
        return [_outcome(rule, "skipped", "未读取到系统负载")]
    load1 = ctx["load"][0]
    limit = max(1, ctx["cpu_count"]) * _float(params.get("factor"), 2.0)
    if load1 > limit:
        return [
            _outcome(
                rule,
                "fail",
                f"1 分钟负载 {load1:.2f} 超过 {limit:.1f}",
                suffix="load",
                title=f"系统负载过高：{load1:.2f}",
                details={"load1": load1, "limit": limit, "cpus": ctx["cpu_count"]},
            )
        ]
    return [_outcome(rule, "pass", f"1 分钟负载 {load1:.2f}")]


def _eval_readonly(rule, ctx, params):
    mounts = ctx["readonly_mounts"]
    if not mounts:
        return [_outcome(rule, "pass", "没有只读挂载")]
    return [
        _outcome(
            rule,
            "fail",
            f"{mount} 处于只读",
            suffix=f"mount:{mount}",
            title=f"文件系统只读：{mount}",
            details={"mount": mount},
        )
        for mount in mounts
    ]


def _eval_uptime(rule, ctx, params):
    seconds = _int(params.get("seconds"), 3600)
    uptime = ctx["uptime_seconds"]
    if uptime <= 0:
        return [_outcome(rule, "skipped", "未读取到运行时长")]
    if uptime < seconds:
        return [
            _outcome(
                rule,
                "fail",
                f"主机运行 {uptime} 秒",
                suffix="uptime",
                title=f"主机近期重启（运行 {uptime // 60} 分钟）",
                details={"uptime_seconds": uptime},
            )
        ]
    return [_outcome(rule, "pass", f"主机已运行 {uptime // 3600} 小时")]


def _eval_miner_process(rule, ctx, params):
    lines = ctx["miner_processes"]
    if not lines:
        return [_outcome(rule, "pass", "未发现已知挖矿/扫描进程")]
    return [
        _outcome(
            rule,
            "fail",
            f"可疑进程：{line[:160]}",
            suffix=f"pid:{line.split()[0] if line.split() else hashlib.sha1(line.encode()).hexdigest()[:12]}",
            title=f"可疑挖矿/扫描进程：{line[:80]}",
            details={"line": line[:500]},
        )
        for line in lines
    ]


def _eval_miner_files(rule, ctx, params):
    lines = ctx["miner_files"]
    if not lines:
        return [_outcome(rule, "pass", "未发现已知挖矿文件")]
    return [
        _outcome(
            rule,
            "fail",
            f"可疑文件：{line[:160]}",
            suffix=f"path:{line.split()[-1] if line.split() else hashlib.sha1(line.encode()).hexdigest()[:12]}",
            title="发现已知挖矿文件",
            details={"line": line[:500]},
        )
        for line in lines
    ]


def _eval_suspicious_cron(rule, ctx, params):
    lines = ctx["suspicious_cron"]
    if not lines:
        return [_outcome(rule, "pass", "计划任务未发现下载/执行行为")]
    return [
        _outcome(
            rule,
            "fail",
            f"可疑计划任务：{line[:160]}",
            suffix=f"line:{hashlib.sha1(line.encode()).hexdigest()[:16]}",
            title="计划任务包含下载/执行行为",
            details={"line": line[:500]},
        )
        for line in lines
    ]


_EVALUATORS: dict[str, Callable[[dict[str, Any], dict[str, Any], dict[str, Any]], list[CheckOutcome]]] = {
    "ssh_option": _eval_ssh_option,
    "empty_passwords": _eval_empty_passwords,
    "file_mode": _eval_file_mode,
    "sudoers_nopasswd": _eval_sudoers,
    "authorized_keys_mode": _eval_authorized_keys,
    "cron_mode": _eval_cron_mode,
    "world_writable": _eval_world_writable,
    "suid_paths": _eval_suid,
    "public_ports": _eval_public_ports,
    "sysctl": _eval_sysctl,
    "firewall_active": _eval_firewall,
    "selinux": _eval_selinux,
    "service_active": _eval_service_active,
    "ntp_synced": _eval_ntp,
    "docker_socket": _eval_docker_socket,
    "root_history": _eval_root_history,
    "ld_preload": _eval_ld_preload,
    "tmp_exec": _eval_tmp_exec,
    "tmp_hidden": _eval_tmp_hidden,
    "disk_usage": _eval_disk,
    "inode_usage": _eval_inode,
    "failed_services": _eval_failed_services,
    "oom_events": _eval_oom,
    "zombie_processes": _eval_zombies,
    "swap_usage": _eval_swap,
    "memory_usage": _eval_memory,
    "load_high": _eval_load,
    "readonly_mounts": _eval_readonly,
    "uptime_low": _eval_uptime,
    "miner_process": _eval_miner_process,
    "miner_files": _eval_miner_files,
    "suspicious_cron": _eval_suspicious_cron,
}

CHECK_TYPES = frozenset(_EVALUATORS)


def evaluate_rule(
    rule: Any, ctx: dict[str, Any]
) -> list[CheckOutcome]:
    check_type = str(getattr(rule, "check_type", "") or "")
    evaluator = _EVALUATORS.get(check_type)
    if evaluator is None:
        return [
            _outcome(
                {"id": getattr(rule, "id", ""), "name": getattr(rule, "name", "")},
                "error",
                f"未知检查类型：{check_type}",
            )
        ]
    params = dict(getattr(rule, "params", None) or {})
    payload = {
        "id": getattr(rule, "id", ""),
        "name": getattr(rule, "name", ""),
        "check_type": check_type,
    }
    try:
        outcomes = evaluator(payload, ctx, params)
    except Exception as exc:
        return [
            _outcome(
                payload,
                "error",
                f"规则执行失败：{type(exc).__name__}: {exc}"[:500],
            )
        ]
    for item in outcomes:
        if not item.evidence and item.status in {"fail", "error"}:
            item.evidence = str(ctx.get("raw") or "")[:MAX_EVIDENCE_CHARS]
    return outcomes


# ---------------------------------------------------------------------------
# 巡检任务
# ---------------------------------------------------------------------------

def _applicable_rules(repo: Any, *, workspace_id: str, server_id: str) -> list[Any]:
    rules = repo.list_check_rules(enabled_only=True, workspace_id=workspace_id)
    return [
        rule
        for rule in rules
        if (rule.server_id is None or rule.server_id == server_id)
        and (rule.workspace_id is None or rule.workspace_id == workspace_id)
    ]


def _record_outcomes(
    repo: Any,
    *,
    job_id: str | None,
    workspace_id: str,
    server_id: str,
    rule: Any,
    outcomes: list[CheckOutcome],
    now: datetime,
) -> dict[str, int]:
    counts = {
        "pass": 0,
        "fail": 0,
        "error": 0,
        "skipped": 0,
        "excepted": 0,
        "new": 0,
        "resolved": 0,
    }
    seen: set[str] = set()
    for outcome in outcomes:
        status = outcome.status
        exception = None
        if status == "fail" and outcome.fingerprint:
            exception = repo.get_finding_exception(
                workspace_id=workspace_id,
                server_id=server_id,
                rule_id=rule.id,
                fingerprint=outcome.fingerprint,
                now=now,
            )
            if exception is not None:
                status = "skipped"
                counts["excepted"] += 1
        counts[status] = counts.get(status, 0) + 1
        result = repo.add_check_result(
            job_id=job_id,
            workspace_id=workspace_id,
            server_id=server_id,
            rule_id=rule.id,
            rule_name=rule.name,
            category=rule.category,
            severity=outcome.severity or rule.severity,
            status=status,
            summary=(
                f"已例外：{outcome.summary}" if exception is not None else outcome.summary
            ),
            details={**outcome.details, "excepted": True} if exception else outcome.details,
            evidence=outcome.evidence or None,
            checked_at=now,
        )
        if status != "fail" or not outcome.fingerprint:
            continue
        seen.add(outcome.fingerprint)
        existing = repo.get_finding_by_key(
            workspace_id=workspace_id,
            server_id=server_id,
            rule_id=rule.id,
            fingerprint=outcome.fingerprint,
        )
        severity = outcome.severity or rule.severity
        if existing is None:
            repo.create_finding(
                workspace_id=workspace_id,
                server_id=server_id,
                rule_id=rule.id,
                fingerprint=outcome.fingerprint,
                title=outcome.title or rule.name,
                category=rule.category,
                severity=severity,
                status="open",
                first_seen_at=now,
                last_seen_at=now,
                last_checked_at=now,
                details=outcome.details,
                check_result_id=result.id,
            )
            counts["new"] += 1
        else:
            status = existing.status
            if status in {"resolved", "suppressed"}:
                status = "open"
            repo.update_finding(
                existing.id,
                title=outcome.title or rule.name,
                category=rule.category,
                severity=severity,
                status=status,
                last_seen_at=now,
                last_checked_at=now,
                resolved_at=None if status != "resolved" else existing.resolved_at,
                details=outcome.details,
                check_result_id=result.id,
            )
    resolved = repo.resolve_missing_findings(
        workspace_id=workspace_id,
        server_id=server_id,
        rule_id=rule.id,
        seen_fingerprints=seen,
        now=now,
    )
    counts["resolved"] = resolved
    return counts


def run_check_scan(repo: Any, settings: Any, job: Any) -> dict[str, Any]:
    workspace_id = str(job.workspace_id or "")
    payload = dict(job.payload or {})
    requested = list(payload.get("servers") or [])
    allowed = resolve_server_scope(repo, settings, workspace_id=workspace_id)
    planned = [item for item in requested if item in allowed]
    skipped = [item for item in requested if item not in allowed]
    ensure_default_check_rules(repo)
    now = datetime.now(timezone.utc)
    results: list[dict[str, Any]] = []
    succeeded = 0
    failed = 0
    for index, server_id in enumerate(planned, start=1):
        ctx, error = collect_check_context(settings, server_id)
        if ctx is None:
            failed += 1
            results.append(
                {"server_id": server_id, "status": "failed", "error": error}
            )
            for rule in _applicable_rules(
                repo, workspace_id=workspace_id, server_id=server_id
            ):
                repo.add_check_result(
                    job_id=job.id,
                    workspace_id=workspace_id,
                    server_id=server_id,
                    rule_id=rule.id,
                    rule_name=rule.name,
                    category=rule.category,
                    severity=rule.severity,
                    status="error",
                    summary=f"采集失败：{error}",
                    details={},
                    evidence=None,
                    checked_at=now,
                )
            repo.update_ops_job(
                job.id,
                progress={
                    "done": index,
                    "planned": len(planned),
                    "succeeded": succeeded,
                    "failed": failed,
                    "skipped": len(skipped),
                    "servers": results,
                },
            )
            continue
        rules = _applicable_rules(repo, workspace_id=workspace_id, server_id=server_id)
        counts = {"pass": 0, "fail": 0, "error": 0, "skipped": 0, "new": 0, "resolved": 0}
        for rule in rules:
            outcomes = evaluate_rule(rule, ctx)
            rule_counts = _record_outcomes(
                repo,
                job_id=job.id,
                workspace_id=workspace_id,
                server_id=server_id,
                rule=rule,
                outcomes=outcomes,
                now=now,
            )
            for key, value in rule_counts.items():
                counts[key] = counts.get(key, 0) + value
        succeeded += 1
        results.append(
            {
                "server_id": server_id,
                "status": "succeeded",
                "rules": len(rules),
                **counts,
            }
        )
        repo.update_ops_job(
            job.id,
            progress={
                "done": index,
                "planned": len(planned),
                "succeeded": succeeded,
                "failed": failed,
                "skipped": len(skipped),
                "servers": results,
            },
        )
    status = "succeeded"
    if failed and not succeeded:
        status = "failed"
    elif failed or skipped:
        status = "partial"
    try:
        repo.record_audit(
            category="ops",
            action="check.scan",
            outcome=status,
            severity="warning" if status != "succeeded" else "info",
            summary=(
                f"巡检完成：{succeeded} 台成功、{failed} 台失败、{len(skipped)} 台跳过"
            ),
            resource_type="ops_job",
            resource_id=job.id,
            source="scheduler" if job.created_by == "scheduler" else "api",
            actor_type="system" if job.created_by == "scheduler" else "local",
            actor_id=job.created_by,
            metadata={
                "workspace_id": workspace_id,
                "servers": results,
                "skipped": skipped,
            },
        )
    except Exception:
        pass
    return {
        "status": status,
        "servers": results,
        "skipped": skipped,
        "planned": len(planned),
    }
