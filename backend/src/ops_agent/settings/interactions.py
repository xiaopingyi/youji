"""可复用登录交互流程"""

from __future__ import annotations

import dataclasses
import json
import logging
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from openai import OpenAI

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
from ops_agent.settings.common import (
    _ALIAS_RE,
    _USER_RE,
    _ADDRESS_RE,
    _SERVICE_RE,
    _URL_PREFIXES,
    _REASONING_EFFORTS,
    _REASONING_MODES,
    _MODEL_PROTOCOLS,
    _KNOWLEDGE_SCOPES,
    _SERVER_AUTH_METHODS,
    _NODE_KINDS,
    _RESOURCE_STRATEGIES,
    _DEFAULT_BASTION_FLOW,
    SettingsError,
    SettingsNotFound,
    ConfigurationError,
    _compat_post_steps,
    _iso,
    _clean,
    _normalize_url,
    _normalize_optional_url,
    _normalize_services,
)

logger = logging.getLogger(__name__)

class InteractionSettingsMixin:
    # ---------- interaction profiles ----------

    def interaction_profile_dict(self, record: Any) -> dict[str, Any]:
        return {
            "id": record.id,
            "name": record.name,
            "description": record.description,
            "steps": record.steps or "",
            "timeout_seconds": int(record.timeout_seconds or 12),
            "enabled": bool(record.enabled),
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }

    def list_interaction_profiles(self) -> list[dict[str, Any]]:
        return [
            self.interaction_profile_dict(record)
            for record in self.repo.list_interaction_profiles()
        ]

    def _interaction_profile_values(
        self, payload: dict[str, Any], existing: Any = None
    ) -> dict[str, Any]:
        name = _clean(payload.get("name", existing.name if existing else ""))
        if not name:
            raise SettingsError("请填写交互流程名称")
        if len(name) > 100:
            raise SettingsError("交互流程名称不能超过 100 个字符")
        description = _clean(
            payload.get("description", existing.description if existing else "")
        ) or None
        steps = str(
            payload.get("steps", getattr(existing, "steps", "") if existing else "")
            or ""
        )
        parsed = _compat_post_steps(steps)
        try:
            timeout_seconds = int(
                payload.get(
                    "timeout_seconds",
                    getattr(existing, "timeout_seconds", 12)
                    if existing
                    else 12,
                )
            )
        except (TypeError, ValueError) as exc:
            raise SettingsError("交互超时必须是数字") from exc
        if not 3 <= timeout_seconds <= 120:
            raise SettingsError("交互超时必须在 3-120 秒之间")
        enabled = bool(
            payload.get("enabled", getattr(existing, "enabled", True) if existing else True)
        )
        current = self.repo.get_interaction_profile_by_name(name)
        if current is not None and (
            existing is None or current.id != existing.id
        ):
            raise SettingsError(f"交互流程名称 {name} 已存在")
        required_vars = self._interaction_required_vars(parsed)
        if existing is not None:
            for target in self.repo.list_server_targets():
                if getattr(target, "interaction_profile_id", None) != existing.id:
                    continue
                missing = required_vars - set(
                    (getattr(target, "interaction_vars", {}) or {}).keys()
                )
                if missing:
                    raise SettingsError(
                        f"服务器 {target.alias} 缺少流程变量："
                        + "、".join(sorted(missing))
                    )
        return {
            "name": name,
            "description": description,
            "steps": steps,
            "timeout_seconds": timeout_seconds,
            "enabled": enabled,
        }

    @staticmethod
    def _interaction_required_vars(
        steps: tuple[tuple[str, str], ...] | list[tuple[str, str]],
    ) -> set[str]:
        reserved = {"enter", "password", "user", "resource_user", "resource_password"}
        required: set[str] = set()
        for pattern, send in steps:
            for text in (pattern, send):
                for match in re.findall(r"\{([A-Za-z0-9_.-]+)\}", text):
                    if match not in reserved:
                        required.add(match)
        return required

    def create_interaction_profile(self, payload: dict[str, Any]) -> dict[str, Any]:
        values = self._interaction_profile_values(payload)
        record = self.repo.create_interaction_profile(**values)
        return self.interaction_profile_dict(record)

    def update_interaction_profile(
        self, profile_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        existing = self.repo.get_interaction_profile(profile_id)
        if existing is None:
            raise SettingsNotFound("交互流程不存在")
        values = self._interaction_profile_values(payload, existing)
        record = self.repo.update_interaction_profile(profile_id, **values)
        if record is None:
            raise SettingsNotFound("交互流程不存在")
        return self.interaction_profile_dict(record)

    def delete_interaction_profile(self, profile_id: str) -> bool:
        existing = self.repo.get_interaction_profile(profile_id)
        if existing is None:
            raise SettingsNotFound("交互流程不存在")
        referencing = [
            target.alias
            for target in self.repo.list_server_targets()
            if getattr(target, "interaction_profile_id", None) == profile_id
        ]
        if referencing:
            raise SettingsError(
                "该交互流程仍被以下服务器引用，请先解除："
                + "、".join(referencing)
            )
        return self.repo.delete_interaction_profile(profile_id)

    def _resolved_interaction_steps(self, record: Any) -> tuple[tuple[str, str], ...]:
        profile_id = getattr(record, "interaction_profile_id", None)
        if not profile_id:
            return _compat_post_steps(
                getattr(record, "compat_post_steps", "") or ""
            )
        profile = self.repo.get_interaction_profile(profile_id)
        if profile is None or not profile.enabled:
            return _compat_post_steps(
                getattr(record, "compat_post_steps", "") or ""
            )
        steps = _compat_post_steps(profile.steps or "")
        variables = getattr(record, "interaction_vars", {}) or {}
        resolved: list[tuple[str, str]] = []
        for pattern, send in steps:
            for key, value in variables.items():
                pattern = pattern.replace("{" + str(key) + "}", str(value))
                send = send.replace("{" + str(key) + "}", str(value))
            resolved.append((pattern, send))
        return tuple(resolved)
