"""只读采集器：一次采集，供 Wiki/监控/扫描复用。

采集器是受信任的内置只读模板，不是模型生成的命令。任何输出先脱敏再存证据。
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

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
    "runtime": timedelta(days=7),
    "security": timedelta(days=7),
    "monitoring": timedelta(hours=1),
    "changes": timedelta(days=7),
}

_QUICK = ("identity", "services", "ports", "network", "storage", "security")
_FULL = _QUICK + ("runtime", "changes")

_COMMANDS: dict[str, str] = {
    "identity": (
        "printf '__OPS_OS__\\n'; cat /etc/os-release 2>/dev/null; "
        "printf '__OPS_UNAME__\\n'; uname -srm; "
        "printf '__OPS_UPTIME__\\n'; uptime -p 2>/dev/null || uptime"
    ),
    "services": (
        "printf '__OPS_RUNNING__\\n'; "
        "systemctl list-units --type=service --state=running --no-pager --no-legend 2>/dev/null | head -n 200; "
        "printf '__OPS_FAILED__\\n'; "
        "systemctl --failed --no-pager --no-legend 2>/dev/null | head -n 50"
    ),
    "ports": (
        "printf '__OPS_PORTS__\\n'; ss -tuln 2>/dev/null | head -n 200"
    ),
    "network": (
        "printf '__OPS_ADDR__\\n'; ip -brief address 2>/dev/null; "
        "printf '__OPS_ROUTE__\\n'; ip route 2>/dev/null | head -n 30; "
        "printf '__OPS_DNS__\\n'; grep -E '^nameserver' /etc/resolv.conf 2>/dev/null | head -n 5"
    ),
    "storage": (
        "printf '__OPS_DF__\\n'; df -hP 2>/dev/null; "
        "printf '__OPS_INODE__\\n'; df -iP 2>/dev/null; "
        "printf '__OPS_MOUNT__\\n'; findmnt -rn -o TARGET,FSTYPE,SOURCE 2>/dev/null | head -n 100"
    ),
    "security": (
        "printf '__OPS_USER__\\n'; id 2>/dev/null; "
        "printf '__OPS_USERS__\\n'; getent passwd 2>/dev/null | "
        "awk -F: '$3>=1000 && $3<65534 {print $1\":\"$3\":\"$7}' | head -n 50; "
        "printf '__OPS_SSHD__\\n'; grep -E '^(PermitRootLogin|PasswordAuthentication|PubkeyAuthentication|Port)' /etc/ssh/sshd_config 2>/dev/null | head -n 20; "
        "printf '__OPS_SUDO__\\n'; grep -E '^[^#].*ALL' /etc/sudoers 2>/dev/null | head -n 20"
    ),
    "runtime": (
        "printf '__OPS_JAVA__\\n'; (java -version 2>&1 | head -n 2) 2>/dev/null; "
        "printf '__OPS_PY__\\n'; (python3 --version 2>&1) 2>/dev/null; "
        "printf '__OPS_NODE__\\n'; (node --version 2>&1) 2>/dev/null; "
        "printf '__OPS_TIMERS__\\n'; systemctl list-timers --no-pager --no-legend 2>/dev/null | head -n 30"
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


def _sections(raw: str) -> dict[str, str]:
    result: dict[str, str] = {}
    current: str | None = None
    buffer: list[str] = []
    for line in raw.splitlines():
        if line.startswith("__OPS_") and line.endswith("__"):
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
        rows.append(
            {
                "proto": parts[0],
                "state": parts[1],
                "address": address,
                "port": port,
            }
        )
    return rows


def _service_names(value: str) -> list[str]:
    names: list[str] = []
    for line in _lines(value):
        parts = line.split()
        if parts and parts[0].endswith(".service"):
            names.append(parts[0])
    return names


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
        uptime = sections.get("__OPS_UPTIME__", "").strip()
        if uptime:
            facts.append(Fact("identity", "uptime", uptime))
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
        return [
            Fact("runtime", "versions", versions),
            Fact("runtime", "timers", timers[:30]),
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
                timeout=COLLECTOR_TIMEOUT,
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
