"""服务器目标、SSH 导入与健康检测"""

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
    _normalize_roots,
)

logger = logging.getLogger(__name__)

class ServerSettingsMixin:
    # ---------- server targets ----------

    def list_servers(self) -> list[dict[str, Any]]:
        return [
            self.server_dict(record)
            for record in self.repo.list_server_targets()
            if not getattr(record, "jump_only", False)
        ]

    @staticmethod
    def _host_key(hostname: str, user: str | None, port: int) -> tuple[str, str, int]:
        return (hostname.strip().lower(), (user or "").strip(), int(port or 22))

    def _existing_host_index(self) -> dict[tuple[str, str, int], str]:
        index: dict[tuple[str, str, int], str] = {}
        for record in self.repo.list_server_targets():
            hostname = getattr(record, "address", None)
            user = getattr(record, "ssh_user", None)
            port = int(getattr(record, "ssh_port", 22) or 22)
            if not hostname:
                try:
                    host = resolve_alias(record.alias)
                except SshConfigError:
                    host = None
                if host is not None:
                    hostname = host.hostname
                    user = user or host.user
                    port = host.port
            if hostname:
                index.setdefault(
                    self._host_key(hostname, user, port), record.alias
                )
        for node in self.repo.list_access_nodes():
            hostname = getattr(node, "address", None)
            user = getattr(node, "ssh_user", None)
            port = int(getattr(node, "ssh_port", 22) or 22)
            config_alias = getattr(node, "config_alias", None)
            if config_alias:
                try:
                    host = resolve_alias(config_alias)
                except SshConfigError:
                    host = None
                if host is not None:
                    hostname = host.hostname
                    user = user or host.user
                    port = host.port
            if hostname:
                index.setdefault(
                    self._host_key(hostname, user, port),
                    f"接入节点 {node.name}",
                )
        return index

    def list_ssh_config_hosts(self) -> dict[str, Any]:
        hosts, error = list_hosts()
        imported_aliases = {
            record.alias for record in self.repo.list_server_targets()
        }
        existing_index = self._existing_host_index()
        candidate_index: dict[tuple[str, str, int], str] = {}
        candidates: list[dict[str, Any]] = []
        for host in hosts:
            duplicate_of: str | None = None
            if host.error is None and host.hostname:
                key = self._host_key(host.hostname, host.user, host.port)
                duplicate_of = existing_index.get(key) or candidate_index.get(key)
                if duplicate_of is None:
                    candidate_index[key] = host.alias
            already_imported = host.alias in imported_aliases
            if already_imported:
                duplicate_of = None
            candidates.append(
                {
                    "alias": host.alias,
                    "hostname": host.hostname,
                    "user": host.user,
                    "port": host.port,
                    "identity_file": host.identity_file,
                    "proxy_jump": host.proxy_jump,
                    "proxy_command": host.proxy_command,
                    "error": host.error,
                    "already_imported": already_imported,
                    "duplicate_of": duplicate_of,
                }
            )
        return {
            "config_path": str(Path.home() / ".ssh" / "config"),
            "hosts": candidates,
            "error": error,
        }

    def import_ssh_config(
        self, aliases: list[str], group_name: str | None = None
    ) -> dict[str, Any]:
        selected = list(dict.fromkeys(_clean(item) for item in aliases if _clean(item)))
        if not selected:
            raise SettingsError("请选择要导入的 SSH 主机")
        if len(selected) > 100:
            raise SettingsError("一次最多导入 100 台主机")
        group = _clean(group_name)[:100] or None
        hosts, _ = list_hosts()
        by_alias = {host.alias: host for host in hosts}
        imported_aliases = {
            record.alias for record in self.repo.list_server_targets()
        }
        existing_index = self._existing_host_index()
        created: list[dict[str, Any]] = []
        skipped: list[dict[str, str]] = []
        for alias in selected:
            host = by_alias.get(alias)
            if host is None:
                skipped.append({"alias": alias, "reason": "SSH 配置中未找到该别名"})
                continue
            if host.error or not host.hostname:
                skipped.append(
                    {"alias": alias, "reason": host.error or "无法解析该别名"}
                )
                continue
            if alias in imported_aliases:
                skipped.append({"alias": alias, "reason": "该别名已接入"})
                continue
            key = self._host_key(host.hostname, host.user, host.port)
            duplicate = existing_index.get(key)
            if duplicate:
                skipped.append(
                    {"alias": alias, "reason": f"与已接入主机重复：{duplicate}"}
                )
                continue
            try:
                result = self.create_server(
                    {
                        "alias": alias,
                        "name": alias,
                        "group_name": group,
                        "description": (
                            f"SSH 配置导入 · {host.hostname}:{host.port}"
                        ),
                        "address": None,
                        "ssh_user": None,
                        "ssh_port": host.port,
                        "auth_method": "agent",
                        "enabled": True,
                    }
                )
            except SettingsError as exc:
                skipped.append({"alias": alias, "reason": str(exc)})
                continue
            imported_aliases.add(alias)
            existing_index[key] = alias
            created.append(result)
        return {"created": created, "skipped": skipped}

    def server_dict(self, record: Any) -> dict[str, Any]:
        auth_method = self._server_auth_method(record)
        links = [
            link
            for link in self.repo.list_connection_links()
            if link.target_id == record.id
        ]
        default_link = next(
            (link for link in links if link.is_default and link.enabled),
            next((link for link in links if link.enabled), None),
        )
        resolved_ssh = self._resolved_server_alias(record)
        return {
            "id": record.id,
            "alias": record.alias,
            "name": record.name,
            "group_name": getattr(record, "group_name", None),
            "description": record.description,
            "config_alias": getattr(record, "config_alias", None),
            "interaction_profile_id": getattr(record, "interaction_profile_id", None),
            "interaction_profile_name": (
                self.repo.get_interaction_profile(
                    getattr(record, "interaction_profile_id", None)
                ).name
                if getattr(record, "interaction_profile_id", None)
                and self.repo.get_interaction_profile(
                    getattr(record, "interaction_profile_id", None)
                )
                is not None
                else None
            ),
            "interaction_vars": dict(getattr(record, "interaction_vars", {}) or {}),
            "address": record.address,
            "ssh_user": record.ssh_user,
            "ssh_port": record.ssh_port,
            "identity_file": record.identity_file,
            "resolved_ssh": resolved_ssh,
            "auth_method": auth_method,
            "has_password": bool(getattr(record, "password_ciphertext", None)),
            "otp_credential_id": getattr(record, "otp_credential_id", None),
            "otp_mode": getattr(record, "otp_mode", "interactive") or "interactive",
            "jump_target_id": getattr(record, "jump_target_id", None),
            "jump_target_alias": (
                self.repo.get_server_target(
                    getattr(record, "jump_target_id", None)
                ).alias
                if getattr(record, "jump_target_id", None)
                and self.repo.get_server_target(
                    getattr(record, "jump_target_id", None)
                )
                is not None
                else None
            ),
            "jump_only": bool(getattr(record, "jump_only", False)),
            "compat_mode": getattr(record, "compat_mode", "native") or "native",
            "compat_menu_pattern": getattr(record, "compat_menu_pattern", "OTP")
            or "OTP",
            "compat_menu_choice": getattr(record, "compat_menu_choice", "1")
            if getattr(record, "compat_menu_choice", None) is not None
            else "1",
            "compat_otp_pattern": getattr(record, "compat_otp_pattern", "OTP")
            or "OTP",
            "compat_tssh_path": getattr(record, "compat_tssh_path", None),
            "compat_post_steps": getattr(record, "compat_post_steps", "") or "",
            "compat_user": getattr(record, "compat_user", None),
            "has_compat_password": bool(
                getattr(record, "compat_password_ciphertext", None)
            ),
            "connections": [self._link_summary(link) for link in links],
            "default_connection": (
                self._link_summary(default_link) if default_link else None
            ),
            "legacy_connection": bool(
                not links
                and (
                    getattr(record, "jump_target_id", None)
                    or getattr(record, "compat_mode", "native") == "tssh"
                    or getattr(record, "otp_credential_id", None)
                    or getattr(record, "compat_password_ciphertext", None)
                )
            ),
            "restartable_services": list(record.restartable_services or []),
            "read_roots": list(getattr(record, "read_roots", None) or []),
            "enabled": bool(record.enabled),
            "last_tested_at": _iso(getattr(record, "last_tested_at", None)),
            "last_test_ok": getattr(record, "last_test_ok", None),
            "last_test_error": getattr(record, "last_test_error", None),
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }

    def _resolved_server_alias(self, record: Any) -> dict[str, Any] | None:
        if getattr(record, "address", None):
            return None
        try:
            host = resolve_alias(record.alias)
        except SshConfigError:
            return None
        return {
            "hostname": host.hostname,
            "user": host.user,
            "port": host.port,
            "identity_file": host.identity_file,
            "proxy_jump": host.proxy_jump,
        }

    def _server_auth_method(self, record: Any) -> str:
        auth_method = _clean(getattr(record, "auth_method", ""))
        if auth_method in _SERVER_AUTH_METHODS:
            return auth_method
        return "key" if _clean(getattr(record, "identity_file", "")) else "agent"

    def _server_values(self, payload: dict[str, Any], existing: Any = None) -> dict[str, Any]:
        alias = _clean(payload.get("alias", existing.alias if existing else ""))
        if not _ALIAS_RE.match(alias):
            raise SettingsError("别名只能包含字母、数字、点、下划线和短横线，且不能以符号开头")
        name = _clean(payload.get("name", existing.name if existing else "")) or alias
        group_name = _clean(
            payload.get(
                "group_name",
                getattr(existing, "group_name", None) if existing is not None else "",
            )
        ) or None
        if group_name and len(group_name) > 100:
            raise SettingsError("服务器分组不能超过 100 个字符")
        description = _clean(
            payload.get("description", existing.description if existing else "")
        ) or None
        config_alias = _clean(
            payload.get(
                "config_alias",
                getattr(existing, "config_alias", None) if existing else "",
            )
        ) or None
        if config_alias and not _ALIAS_RE.match(config_alias):
            raise SettingsError("SSH 配置别名格式不合法")
        interaction_profile_id = _clean(
            payload.get(
                "interaction_profile_id",
                getattr(existing, "interaction_profile_id", None)
                if existing
                else None,
            )
        ) or None
        raw_interaction_vars = payload.get(
            "interaction_vars",
            getattr(existing, "interaction_vars", {}) if existing else {},
        )
        if not isinstance(raw_interaction_vars, dict):
            raise SettingsError("交互流程变量必须是对象")
        interaction_vars: dict[str, str] = {}
        for key, value in raw_interaction_vars.items():
            clean_key = _clean(key)
            clean_value = _clean(value)
            if not clean_key or not re.match(r"^[A-Za-z0-9_.-]{1,64}$", clean_key):
                raise SettingsError("交互流程变量名格式不合法")
            if len(clean_value) > 500:
                raise SettingsError("交互流程变量值过长")
            interaction_vars[clean_key] = clean_value
        if len(interaction_vars) > 30:
            raise SettingsError("交互流程变量最多 30 个")
        if interaction_profile_id:
            profile = self.repo.get_interaction_profile(interaction_profile_id)
            if profile is None:
                raise SettingsError("交互流程不存在")
            if not profile.enabled:
                raise SettingsError("交互流程已停用")
            required = self._interaction_required_vars(
                _compat_post_steps(profile.steps or "")
            )
            missing = required - set(interaction_vars)
            if missing:
                raise SettingsError(
                    "缺少交互流程变量：" + "、".join(sorted(missing))
                )
        else:
            interaction_vars = {}
        address = _clean(payload.get("address", existing.address if existing else "")) or None
        if address and not _ADDRESS_RE.match(address):
            raise SettingsError("服务器地址格式不合法")
        ssh_user = _clean(
            payload.get("ssh_user", existing.ssh_user if existing else "")
        ) or None
        if ssh_user and not _USER_RE.match(ssh_user):
            raise SettingsError("SSH 用户格式不合法")
        try:
            ssh_port = int(payload.get("ssh_port", existing.ssh_port if existing else 22))
        except (TypeError, ValueError) as exc:
            raise SettingsError("SSH 端口必须是数字") from exc
        if not 1 <= ssh_port <= 65535:
            raise SettingsError("SSH 端口必须在 1-65535 之间")

        auth_method = _clean(payload.get("auth_method"))
        if not auth_method:
            if _clean(payload.get("password")):
                auth_method = "password"
            elif _clean(payload.get("identity_file")):
                auth_method = "key"
            elif existing is not None:
                auth_method = self._server_auth_method(existing)
            else:
                auth_method = "agent"
        if auth_method not in _SERVER_AUTH_METHODS:
            raise SettingsError("认证方式必须是密钥、密码或 SSH Agent")

        identity_file = _clean(
            payload.get("identity_file", existing.identity_file if existing else "")
        ) or None
        if identity_file:
            identity_file = os.path.expanduser(identity_file)

        if auth_method in ("key", "password"):
            if not address:
                raise SettingsError("密钥或密码认证必须填写服务器地址")
            if not ssh_user:
                raise SettingsError("密钥或密码认证必须填写 SSH 用户")
        if auth_method == "key":
            if not identity_file:
                raise SettingsError("密钥认证必须填写私钥路径")
        else:
            identity_file = None

        if auth_method == "password":
            supplied_password = payload.get("password")
            has_password = bool(
                (isinstance(supplied_password, str) and supplied_password != "")
                or (existing is not None and getattr(existing, "password_ciphertext", None))
            )
            if not has_password:
                raise SettingsError("密码认证必须填写密码")

        services = _normalize_services(
            payload.get(
                "restartable_services",
                existing.restartable_services if existing else [],
            )
        )
        read_roots = _normalize_roots(
            payload.get(
                "read_roots",
                getattr(existing, "read_roots", []) if existing else [],
            )
        )
        otp_credential_id = _clean(
            payload.get(
                "otp_credential_id",
                getattr(existing, "otp_credential_id", None) if existing else None,
            )
        ) or None
        if (
            otp_credential_id
            and self.repo.get_otp_credential(otp_credential_id) is None
        ):
            raise SettingsError("关联的动态口令不存在")
        otp_mode = _clean(
            payload.get(
                "otp_mode",
                getattr(existing, "otp_mode", "interactive")
                if existing
                else "interactive",
            )
        ) or "interactive"
        if otp_mode not in ("interactive", "append_password"):
            raise SettingsError("OTP 模式只能是交互认证或追加到密码")
        jump_target_id = _clean(
            payload.get(
                "jump_target_id",
                getattr(existing, "jump_target_id", None) if existing else None,
            )
        ) or None
        jump_only = bool(
            payload.get(
                "jump_only",
                getattr(existing, "jump_only", False) if existing else False,
            )
        )
        if jump_target_id and existing is not None and jump_target_id == existing.id:
            raise SettingsError("不能把服务器自身设为跳板")
        if jump_target_id:
            jump = self.repo.get_server_target(jump_target_id)
            if jump is None:
                raise SettingsError("所选跳板机不存在")
            if not address or not ssh_user:
                raise SettingsError("使用跳板链路时必须填写目标地址和 SSH 用户")
            if not getattr(jump, "address", None) or not getattr(
                jump, "ssh_user", None
            ):
                raise SettingsError("跳板机必须填写地址和 SSH 用户")
            self._validate_jump_chain(
                jump_target_id,
                current_id=existing.id if existing is not None else None,
            )
        if jump_only and (not address or not ssh_user):
            raise SettingsError("仅作为跳板的服务器必须填写地址和 SSH 用户")
        compat_mode = _clean(
            payload.get(
                "compat_mode",
                getattr(existing, "compat_mode", "native")
                if existing is not None
                else "native",
            )
        ) or "native"
        if compat_mode not in ("native", "tssh", "native_tssh"):
            raise SettingsError("兼容通道只能是 native 或 tssh")
        compat_menu_pattern = _clean(
            payload.get(
                "compat_menu_pattern",
                getattr(existing, "compat_menu_pattern", "OTP")
                if existing is not None
                else "OTP",
            )
        ) or "OTP"
        compat_menu_choice = _clean(
            payload.get(
                "compat_menu_choice",
                getattr(existing, "compat_menu_choice", "1")
                if existing is not None
                else "1",
            )
        )
        compat_otp_pattern = _clean(
            payload.get(
                "compat_otp_pattern",
                getattr(existing, "compat_otp_pattern", "OTP")
                if existing is not None
                else "OTP",
            )
        ) or "OTP"
        compat_tssh_path = _clean(
            payload.get(
                "compat_tssh_path",
                getattr(existing, "compat_tssh_path", None)
                if existing is not None
                else None,
            )
        ) or None
        if compat_tssh_path:
            compat_tssh_path = os.path.expanduser(compat_tssh_path)
        compat_post_steps = str(
            payload.get(
                "compat_post_steps",
                getattr(existing, "compat_post_steps", "") if existing is not None else "",
            )
            or ""
        ).strip()
        _compat_post_steps(compat_post_steps)
        compat_user = _clean(
            payload.get(
                "compat_user",
                getattr(existing, "compat_user", None) if existing is not None else None,
            )
        ) or None
        if compat_user and not _USER_RE.match(compat_user):
            raise SettingsError("下游资源账户格式不合法")
        if compat_mode == "tssh":
            if not address or not ssh_user:
                raise SettingsError("兼容通道必须填写服务器地址和 SSH 用户")
            if not compat_menu_pattern or not compat_otp_pattern:
                raise SettingsError("兼容通道必须填写菜单提示与 OTP 提示")
        elif compat_mode == "native_tssh":
            address = None
            ssh_user = None
            identity_file = None
            auth_method = "agent"
        enabled = bool(payload.get("enabled", existing.enabled if existing else True))
        current = self.repo.get_server_target_by_alias(alias)
        if current is not None and (existing is None or current.id != existing.id):
            raise SettingsError(f"服务器别名 {alias} 已存在")
        return {
            "alias": alias,
            "name": name,
            "group_name": group_name,
            "description": description,
            "config_alias": config_alias,
            "interaction_profile_id": interaction_profile_id,
            "interaction_vars": interaction_vars,
            "address": address,
            "ssh_user": ssh_user,
            "ssh_port": ssh_port,
            "identity_file": identity_file,
            "auth_method": auth_method,
            "otp_credential_id": otp_credential_id,
            "otp_mode": otp_mode,
            "jump_target_id": jump_target_id,
            "jump_only": jump_only,
            "compat_mode": compat_mode,
            "compat_menu_pattern": compat_menu_pattern,
            "compat_menu_choice": compat_menu_choice,
            "compat_otp_pattern": compat_otp_pattern,
            "compat_tssh_path": compat_tssh_path,
            "compat_post_steps": compat_post_steps,
            "compat_user": compat_user,
            "restartable_services": services,
            "read_roots": read_roots,
            "enabled": enabled,
        }

    def _validate_jump_chain(
        self, jump_target_id: str, *, current_id: str | None
    ) -> None:
        seen: set[str] = set()
        cursor: str | None = jump_target_id
        while cursor:
            if cursor in seen:
                raise SettingsError("跳板链路存在环路")
            if current_id and cursor == current_id:
                raise SettingsError("跳板链路不能回到当前服务器")
            seen.add(cursor)
            record = self.repo.get_server_target(cursor)
            if record is None:
                raise SettingsError("跳板链路中的服务器不存在")
            if not getattr(record, "address", None) or not getattr(
                record, "ssh_user", None
            ):
                raise SettingsError(
                    f"跳板机 {getattr(record, 'alias', cursor)} 缺少地址或 SSH 用户"
                )
            cursor = getattr(record, "jump_target_id", None)

    def _server_password_ciphertext(
        self,
        payload: dict[str, Any],
        existing: Any,
        auth_method: str,
    ) -> str | None:
        if auth_method != "password":
            return None
        supplied_password = payload.get("password")
        if isinstance(supplied_password, str) and supplied_password != "":
            return self.secret_box.encrypt(supplied_password)
        return getattr(existing, "password_ciphertext", None) if existing else None

    def _server_compat_password_ciphertext(
        self, payload: dict[str, Any], existing: Any
    ) -> str | None:
        supplied = payload.get("compat_password")
        if isinstance(supplied, str) and supplied != "":
            return self.secret_box.encrypt(supplied)
        return (
            getattr(existing, "compat_password_ciphertext", None)
            if existing is not None
            else None
        )

    def create_server(self, payload: dict[str, Any]) -> dict[str, Any]:
        values = self._server_values(payload)
        values["password_ciphertext"] = self._server_password_ciphertext(
            payload, None, values["auth_method"]
        )
        values["compat_password_ciphertext"] = (
            self._server_compat_password_ciphertext(payload, None)
        )
        record = self.repo.create_server_target(**values)
        return self.server_dict(record)

    def update_server(self, target_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        existing = self.repo.get_server_target(target_id)
        if existing is None:
            raise SettingsNotFound("服务器不存在")
        values = self._server_values(payload, existing)
        values["password_ciphertext"] = self._server_password_ciphertext(
            payload, existing, values["auth_method"]
        )
        requires_password = any(
            link.target_id == target_id and (link.password_prompt or "").strip()
            for link in self.repo.list_connection_links()
        )
        if requires_password and not values["password_ciphertext"]:
            raise SettingsError(
                "该服务器正被连接链路用作目标并要求目标密码，不能移除密码；"
                "如果堡垒机使用 SSO，请先清空链路的目标密码提示"
            )
        values["compat_password_ciphertext"] = (
            self._server_compat_password_ciphertext(payload, existing)
        )
        record = self.repo.update_server_target(target_id, **values)
        if record is None:
            raise SettingsNotFound("服务器不存在")
        return self.server_dict(record)

    def delete_server(self, target_id: str) -> bool:
        if self.repo.get_server_target(target_id) is None:
            raise SettingsNotFound("服务器不存在")
        referencing = [
            record.alias
            for record in self.repo.list_server_targets()
            if getattr(record, "jump_target_id", None) == target_id
        ]
        if referencing:
            raise SettingsError(
                "该服务器正被以下目标用作跳板，请先解除链路："
                + "、".join(referencing)
            )
        self.repo.delete_connection_links_for_target(target_id)
        return self.repo.delete_server_target(target_id)

    def resolve_target_runtime(
        self, target_id: str, link_id: str | None = None
    ) -> ServerTarget:
        record = self.repo.get_server_target(target_id)
        if record is None:
            raise SettingsNotFound("服务器不存在")
        if not record.enabled:
            raise SettingsError("服务器已停用")
        base = self._to_server_target(record)
        if link_id:
            link = self.repo.get_connection_link(link_id)
            if link is None or link.target_id != target_id:
                raise SettingsNotFound("连接链路不存在或不属于该服务器")
            if not link.enabled:
                raise SettingsError("连接链路已停用")
            nodes: dict[str, AccessNode] = {}
            for node_id in link.node_ids or []:
                node_record = self.repo.get_access_node(node_id)
                if node_record is None or not node_record.enabled:
                    raise SettingsError("连接链路引用的接入节点不可用")
                node = self._to_access_node(node_record)
                nodes[node.id] = node
            plan = self._plan_for_link(link, nodes)
            return self._connection_target(base, plan)
        plan = self._plans_by_target().get(target_id)
        if plan is not None:
            return self._connection_target(base, plan)
        if base.jump_alias:
            resolved = self._resolved_targets()
            match = next(
                (target for _, target in resolved if target.alias == base.alias),
                None,
            )
            if match is not None:
                return match
        return base

    def test_server(self, target_id: str) -> dict[str, Any]:
        record = self.repo.get_server_target(target_id)
        if record is None:
            raise SettingsNotFound("服务器不存在")
        try:
            target = next(
                (
                    resolved
                    for item, resolved in self._resolved_targets()
                    if item.id == target_id
                ),
                None,
            )
            if target is None:
                base = self._to_server_target(record)
                plan = self._plans_by_target().get(target_id)
                target = self._connection_target(base, plan) if plan else base
            result = test_target(target)
            if target.connection is not None:
                link = self.repo.get_connection_link(target.connection.id)
                result["connection"] = (
                    self.connection_dict(link) if link is not None else None
                )
        except SettingsError as exc:
            result = {"ok": False, "error": str(exc), "steps": []}
        except Exception as exc:
            logger.exception("服务器 %s 连接测试失败", record.alias)
            result = {
                "ok": False,
                "error": f"连接测试失败：{exc}"[:500],
                "steps": [],
            }
        self._record_server_health(target_id, result)
        return result

    def _record_server_health(
        self, target_id: str, result: dict[str, Any]
    ) -> None:
        ok = bool(result.get("ok"))
        error = None
        if not ok:
            error = (str(result.get("error") or "连接失败"))[:500]
        try:
            self.repo.update_server_target(
                target_id,
                last_tested_at=datetime.now(timezone.utc),
                last_test_ok=ok,
                last_test_error=error,
            )
        except Exception:
            logger.warning("无法写入服务器健康状态：%s", target_id, exc_info=True)

    def test_all_servers(self) -> dict[str, Any]:
        results: list[dict[str, Any]] = []
        for record in self.repo.list_server_targets():
            if getattr(record, "jump_only", False) or not record.enabled:
                continue
            result = self.test_server(record.id)
            results.append(
                {
                    "id": record.id,
                    "alias": record.alias,
                    "ok": bool(result.get("ok")),
                    "error": result.get("error"),
                }
            )
        failed = sum(1 for item in results if not item["ok"])
        return {
            "results": results,
            "ok": len(results) - failed,
            "failed": failed,
        }

    def _attach_jump_chains(
        self, servers: list[ServerTarget]
    ) -> list[ServerTarget]:
        by_alias = {server.alias: server for server in servers}
        result: list[ServerTarget] = []
        for server in servers:
            if getattr(server, "connection", None) is not None:
                result.append(server)
                continue
            chain: list[ServerTarget] = []
            cursor = server
            seen: set[str] = set()
            while cursor.jump_alias:
                if cursor.alias in seen:
                    raise SettingsError(
                        f"服务器 {server.alias} 的跳板链路存在环路"
                    )
                seen.add(cursor.alias)
                jump = by_alias.get(cursor.jump_alias)
                if jump is None:
                    raise SettingsError(
                        f"服务器 {cursor.alias} 的跳板 "
                        f"{cursor.jump_alias} 未启用或不存在"
                    )
                chain.append(jump)
                cursor = jump
            result.append(
                dataclasses.replace(server, jump_chain=tuple(reversed(chain)))
            )
        return result

    def _to_server_target(self, record: Any) -> ServerTarget:
        auth_method = self._server_auth_method(record)
        password = None
        if auth_method == "password":
            try:
                password = self.secret_box.decrypt(
                    getattr(record, "password_ciphertext", None)
                )
            except SecretStoreError as exc:
                raise SettingsError(str(exc)) from exc
            if not password:
                raise SettingsError(
                    f"服务器 {record.alias} 使用密码认证，但没有可用密码，请重新配置"
                )
        jump_alias = None
        jump_target_id = getattr(record, "jump_target_id", None)
        if jump_target_id:
            jump = self.repo.get_server_target(jump_target_id)
            if jump is None:
                raise SettingsError(f"服务器 {record.alias} 的跳板机不存在")
            jump_alias = jump.alias

        otp_secret = None
        otp_algorithm = "SHA1"
        otp_digits = 6
        otp_period = 30
        compat_password = None
        compat_ciphertext = getattr(record, "compat_password_ciphertext", None)
        if compat_ciphertext:
            try:
                compat_password = self.secret_box.decrypt(compat_ciphertext)
            except SecretStoreError as exc:
                raise SettingsError(
                    f"服务器 {record.alias} 的下游资源密码不可用：{exc}"
                ) from exc
        otp_credential_id = getattr(record, "otp_credential_id", None)
        if otp_credential_id:
            credential = self.repo.get_otp_credential(otp_credential_id)
            if credential is not None and credential.enabled:
                try:
                    otp_secret = normalize_secret(
                        self.secret_box.decrypt(credential.secret_ciphertext)
                    )
                except (SecretStoreError, OtpError) as exc:
                    raise SettingsError(
                        f"服务器 {record.alias} 的动态口令不可用：{exc}"
                    ) from exc
                otp_algorithm = credential.algorithm
                otp_digits = credential.digits
                otp_period = credential.period
        return ServerTarget(
            alias=record.alias,
            name=record.name,
            config_alias=getattr(record, "config_alias", None),
            interaction_profile_id=getattr(record, "interaction_profile_id", None),
            interaction_vars=dict(getattr(record, "interaction_vars", {}) or {}),
            address=record.address,
            ssh_user=record.ssh_user,
            ssh_port=record.ssh_port,
            identity_file=record.identity_file,
            auth_method=auth_method,
            password=password,
            otp_credential_id=otp_credential_id,
            otp_secret=otp_secret,
            otp_algorithm=otp_algorithm,
            otp_digits=otp_digits,
            otp_period=otp_period,
            otp_mode=getattr(record, "otp_mode", "interactive") or "interactive",
            jump_alias=jump_alias,
            jump_only=bool(getattr(record, "jump_only", False)),
            compat_mode=getattr(record, "compat_mode", "native") or "native",
            compat_menu_pattern=(
                getattr(record, "compat_menu_pattern", "OTP") or "OTP"
            ),
            compat_menu_choice=(
                getattr(record, "compat_menu_choice", "1")
                if getattr(record, "compat_menu_choice", None) is not None
                else "1"
            ),
            compat_otp_pattern=(
                getattr(record, "compat_otp_pattern", "OTP") or "OTP"
            ),
            compat_tssh_path=getattr(record, "compat_tssh_path", None),
            compat_post_steps=self._resolved_interaction_steps(record),
            compat_user=getattr(record, "compat_user", None),
            compat_password=compat_password,
            restartable_services=tuple(record.restartable_services or []),
            read_roots=tuple(getattr(record, "read_roots", None) or ()),
        )
