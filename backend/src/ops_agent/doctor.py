from __future__ import annotations

from dataclasses import asdict, dataclass
from enum import Enum
import json
import os
import re
import shutil
import stat
import subprocess
import sys

from ops_agent.config import Settings

MIN_PYTHON = (3, 11)
MIN_NODE = (20, 0, 0)


class CheckStatus(str, Enum):
    PASS = "PASS"
    WARN = "WARN"
    FAIL = "FAIL"


@dataclass(frozen=True)
class Check:
    name: str
    status: CheckStatus
    detail: str


@dataclass(frozen=True)
class DoctorReport:
    checks: tuple[Check, ...]

    @property
    def ready(self) -> bool:
        return all(check.status is not CheckStatus.FAIL for check in self.checks)

    def to_json(self) -> str:
        return json.dumps(
            {
                "ready": self.ready,
                "checks": [asdict(check) for check in self.checks],
            },
            ensure_ascii=False,
            indent=2,
        )

    def to_text(self) -> str:
        lines = [f"[{check.status.value}] {check.name}: {check.detail}" for check in self.checks]
        lines.append(f"Overall: {'READY' if self.ready else 'NOT READY'}")
        return "\n".join(lines)


def detect_node_version() -> tuple[int, int, int] | None:
    executable = shutil.which("node")
    if executable is None:
        return None

    try:
        result = subprocess.run(
            [executable, "--version"],
            capture_output=True,
            check=True,
            shell=False,
            text=True,
            timeout=2,
        )
    except (OSError, subprocess.SubprocessError):
        return None

    match = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", result.stdout.strip())
    if match is None:
        return None
    return tuple(int(part) for part in match.groups())


def is_ssh_agent_socket(path: str | None) -> bool:
    if path is None:
        return False
    try:
        return stat.S_ISSOCK(os.stat(path).st_mode)
    except OSError:
        return False


def build_report(
    settings: Settings,
    *,
    python_version: tuple[int, int, int],
    node_version: tuple[int, int, int] | None,
    ssh_socket_exists: bool,
) -> DoctorReport:
    checks = [
        Check(
            name="Python",
            status=CheckStatus.PASS if python_version >= MIN_PYTHON else CheckStatus.FAIL,
            detail=f"{'.'.join(map(str, python_version))} (requires >= 3.11)",
        ),
        Check(
            name="Node.js",
            status=CheckStatus.PASS if node_version and node_version >= MIN_NODE else CheckStatus.FAIL,
            detail=(
                f"{'.'.join(map(str, node_version))} (requires >= 20)"
                if node_version
                else "not found or version could not be read"
            ),
        ),
    ]

    provider_keys = {
        "OpenAI": settings.openai_api_key,
        "Anthropic": settings.anthropic_api_key,
        "Gemini": settings.gemini_api_key,
    }
    for provider, api_key in provider_keys.items():
        checks.append(
            Check(
                name=f"{provider} configuration",
                status=CheckStatus.PASS if api_key else CheckStatus.WARN,
                detail="configured" if api_key else "API key not set",
            )
        )

    configured = settings.configured_providers
    checks.append(
        Check(
            name="LLM provider",
            status=CheckStatus.PASS if configured else CheckStatus.FAIL,
            detail=", ".join(configured) if configured else "configure at least one provider",
        )
    )

    checks.append(
        Check(
            name="SSH agent",
            status=CheckStatus.PASS if settings.ssh_auth_sock and ssh_socket_exists else CheckStatus.FAIL,
            detail=(
                "SSH_AUTH_SOCK is available"
                if settings.ssh_auth_sock and ssh_socket_exists
                else "SSH_AUTH_SOCK is missing or unavailable"
            ),
        )
    )
    return DoctorReport(checks=tuple(checks))


def collect_report() -> DoctorReport:
    settings = Settings.from_env()
    return build_report(
        settings,
        python_version=(sys.version_info.major, sys.version_info.minor, sys.version_info.micro),
        node_version=detect_node_version(),
        ssh_socket_exists=is_ssh_agent_socket(settings.ssh_auth_sock),
    )
