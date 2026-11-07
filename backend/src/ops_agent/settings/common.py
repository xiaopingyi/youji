"""配置中心共享错误、常量与校验工具。"""

from __future__ import annotations

import json
import logging
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from openai import OpenAI

from core.errors import ConfigurationError, SettingsError, SettingsNotFound

from ops_agent.config import (
    AccessNode,
    ConnectionPlan,
    ResourceSelector,
    ServerTarget,
    Settings,
)
from core.db import EMBEDDING_DIM
from core.model_metadata import (
    DEFAULT_CONTEXT_WINDOW,
    DEFAULT_MAX_OUTPUT_TOKENS,
    ModelMetadataError,
    detect_model_capabilities,
    fetch_models,
    lookup_known_capabilities,
)
from ops_agent.otp import OtpError, normalize_secret
from core.secret_store import SecretBox, SecretStoreError
from ops_agent.servers import test_target
from ops_agent.ssh_config import SshConfigError, list_hosts, resolve_alias
from core.streaming import create_model_turn

logger = logging.getLogger(__name__)

from ops_agent.ssh_config import SshConfigError, list_hosts, resolve_alias
from core.streaming import create_model_turn

logger = logging.getLogger(__name__)

_ALIAS_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_USER_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_ADDRESS_RE = re.compile(r"^[A-Za-z0-9._:\-\[\]]{1,255}$")
_SERVICE_RE = re.compile(r"^[A-Za-z0-9@._-]{1,64}$")
_URL_PREFIXES = ("http://", "https://")
_REASONING_EFFORTS = {"low", "medium", "high", "xhigh"}
_REASONING_MODES = {"none", "effort", "budget", "switch"}
_MODEL_PROTOCOLS = {"openai", "anthropic"}
_KNOWLEDGE_SCOPES = {"public", "restricted"}
_SERVER_AUTH_METHODS = {"key", "password", "agent"}
_NODE_KINDS = {"jump", "bastion"}
_RESOURCE_STRATEGIES = {"index", "match"}
_DEFAULT_BASTION_FLOW = {"mfa_pattern": "OTP", "mfa_choice": "1"}


def _compat_post_steps(raw: str) -> tuple[tuple[str, str], ...]:
    steps: list[tuple[str, str]] = []
    for line in str(raw or "").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if "=>" not in line:
            raise SettingsError("登录后交互步骤格式应为：提示 => 发送内容")
        pattern, send = (part.strip() for part in line.split("=>", 1))
        if not pattern or not send:
            raise SettingsError("登录后交互步骤的提示和发送内容不能为空")
        if len(pattern) > 120 or len(send) > 500:
            raise SettingsError("登录后交互步骤过长")
        steps.append((pattern, send))
    if len(steps) > 10:
        raise SettingsError("登录后交互步骤最多 10 条")
    return tuple(steps)


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def _clean(value: Any) -> str:
    return str(value).strip() if value is not None else ""


def _normalize_url(value: Any, *, field: str) -> str:
    url = _clean(value).rstrip("/")
    if not url.startswith(_URL_PREFIXES):
        raise SettingsError(f"{field} 必须是 http:// 或 https:// 地址")
    return url


def _normalize_optional_url(value: Any, *, field: str) -> str | None:
    raw = _clean(value)
    return _normalize_url(raw, field=field) if raw else None


def _normalize_services(value: Any) -> list[str]:
    if value is None:
        return []
    items = value if isinstance(value, list) else re.split(r"[,\s]+", str(value))
    services: list[str] = []
    for item in items:
        service = _clean(item)
        if not service:
            continue
        if not _SERVICE_RE.match(service):
            raise SettingsError(f"服务名格式不合法：{service}")
        if service not in services:
            services.append(service)
    if len(services) > 50:
        raise SettingsError("可重启服务最多配置 50 项")
    return services


def _normalize_roots(value: Any) -> list[str]:
    if value is None:
        return []
    items = value if isinstance(value, list) else re.split(r"[,\s]+", str(value))
    roots: list[str] = []
    for item in items:
        root = _clean(item).rstrip("/") or "/"
        if not root.startswith("/"):
            raise SettingsError(f"可读目录必须是绝对路径：{root}")
        if ".." in root.split("/"):
            raise SettingsError(f"可读目录不能包含 ..：{root}")
        if root == "/":
            raise SettingsError("可读目录不能直接配置为根目录 /")
        if root not in roots:
            roots.append(root)
    if len(roots) > 50:
        raise SettingsError("可读目录最多配置 50 项")
    return roots
