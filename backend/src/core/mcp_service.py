"""MCP Server 配置、密钥与工具发现服务。"""

from __future__ import annotations

import json
import re
from datetime import datetime
from typing import Any

from core.mcp_client import (
    McpError,
    McpStdioClient,
    McpToolInfo,
    mcp_tool_policy,
)
from core.mcp_presets import (
    McpPresetError,
    build_server_payload,
    list_presets,
    preset_runtime_status,
)
from core.secret_store import SecretBox, SecretStoreError
from core.errors import SettingsError, SettingsNotFound

_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_APPROVAL_MODES = {"auto", "always"}


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def allowed_mcp_server_ids(
    records: list[Any],
    *,
    workspace_id: str | None,
    selected_ids: list[str] | None,
) -> list[str]:
    """会话可见的 MCP：启用 + 工作区匹配 + 会话显式选择。"""
    selected = set(selected_ids) if selected_ids is not None else None
    allowed: list[str] = []
    for record in records:
        if not bool(getattr(record, "enabled", False)):
            continue
        if selected is not None and record.id not in selected:
            continue
        scope = getattr(record, "workspace_id", None)
        if scope and scope != workspace_id:
            continue
        allowed.append(record.id)
    return allowed


class McpSettingsService:
    def __init__(self, repo: Any, secret_box: SecretBox | None = None) -> None:
        self.repo = repo
        self.secret_box = secret_box or SecretBox()

    def list_servers(self) -> list[dict[str, Any]]:
        return [self.server_dict(record) for record in self.repo.list_mcp_servers()]

    def server_dict(self, record: Any) -> dict[str, Any]:
        env_keys: list[str] = []
        if record.env_ciphertext:
            try:
                env = json.loads(self.secret_box.decrypt(record.env_ciphertext) or "{}")
                env_keys = sorted(env.keys())
            except (SecretStoreError, json.JSONDecodeError):
                env_keys = []
        return {
            "id": record.id,
            "name": record.name,
            "description": record.description,
            "command": record.command,
            "args": list(record.args or []),
            "has_env": bool(record.env_ciphertext),
            "env_keys": env_keys,
            "enabled": bool(record.enabled),
            "approval_mode": record.approval_mode,
            "allowed_tools": list(record.allowed_tools or []),
            "trust_readonly_annotations": bool(
                getattr(record, "trust_readonly_annotations", False)
            ),
            "timeout_seconds": record.timeout_seconds,
            "preset_id": getattr(record, "preset_id", None),
            "workspace_id": getattr(record, "workspace_id", None),
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }

    def _values(self, payload: dict[str, Any], existing: Any = None) -> dict[str, Any]:
        name = str(payload.get("name", existing.name if existing else "")).strip()
        if not _NAME_RE.match(name):
            raise SettingsError("MCP 名称只能包含字母、数字、点、下划线和短横线")
        current = self.repo.get_mcp_server_by_name(name)
        if current is not None and (existing is None or current.id != existing.id):
            raise SettingsError(f"MCP 名称 {name} 已存在")
        command = str(payload.get("command", existing.command if existing else "")).strip()
        if not command or "\n" in command:
            raise SettingsError("MCP 启动命令不能为空且不能包含换行")
        args = payload.get("args", existing.args if existing else [])
        if not isinstance(args, list) or not all(isinstance(item, str) for item in args):
            raise SettingsError("MCP 参数必须是字符串数组")
        if len(args) > 100:
            raise SettingsError("MCP 参数最多 100 项")
        approval_mode = str(
            payload.get("approval_mode", existing.approval_mode if existing else "auto")
        )
        if approval_mode not in _APPROVAL_MODES:
            raise SettingsError("MCP 审批策略只能是 auto 或 always")
        allowed_tools = payload.get(
            "allowed_tools", existing.allowed_tools if existing else []
        )
        if not isinstance(allowed_tools, list) or not all(
            isinstance(item, str) for item in allowed_tools
        ):
            raise SettingsError("允许工具必须是字符串数组")
        trust_readonly_annotations = bool(
            payload.get(
                "trust_readonly_annotations",
                getattr(existing, "trust_readonly_annotations", False)
                if existing
                else False,
            )
        )
        try:
            timeout_seconds = int(
                payload.get("timeout_seconds", existing.timeout_seconds if existing else 30)
            )
        except (TypeError, ValueError) as exc:
            raise SettingsError("MCP 超时必须是数字") from exc
        if not 5 <= timeout_seconds <= 300:
            raise SettingsError("MCP 超时必须在 5-300 秒之间")
        enabled = bool(payload.get("enabled", existing.enabled if existing else True))
        workspace_id = payload.get(
            "workspace_id",
            getattr(existing, "workspace_id", None) if existing else None,
        )
        workspace_id = str(workspace_id).strip() if workspace_id else None
        if workspace_id and self.repo.get_workspace(workspace_id) is None:
            raise SettingsError("MCP 所属工作区不存在")
        description = str(
            payload.get("description", existing.description if existing else "") or ""
        ).strip() or None
        return {
            "name": name,
            "description": description,
            "command": command,
            "args": [item.strip() for item in args],
            "approval_mode": approval_mode,
            "allowed_tools": [item.strip() for item in allowed_tools if item.strip()],
            "trust_readonly_annotations": trust_readonly_annotations,
            "timeout_seconds": timeout_seconds,
            "enabled": enabled,
            "workspace_id": workspace_id,
        }

    def _env_ciphertext(
        self, payload: dict[str, Any], existing_ciphertext: str | None
    ) -> str | None:
        if bool(payload.get("clear_env")):
            return None
        if "env" not in payload or payload.get("env") is None:
            return existing_ciphertext
        env = payload["env"]
        if not isinstance(env, dict):
            raise SettingsError("环境变量必须是键值对象")
        cleaned: dict[str, str] = {}
        for key, value in env.items():
            key_text = str(key).strip()
            if not _ENV_KEY_RE.match(key_text):
                raise SettingsError(f"环境变量名不合法：{key_text}")
            cleaned[key_text] = str(value)
        return self.secret_box.encrypt(json.dumps(cleaned, ensure_ascii=False))

    def create_server(
        self, payload: dict[str, Any], *, preset_id: str | None = None
    ) -> dict[str, Any]:
        values = self._values(payload)
        values["env_ciphertext"] = self._env_ciphertext(payload, None)
        if preset_id:
            values["preset_id"] = preset_id
        record = self.repo.create_mcp_server(**values)
        return self.server_dict(record)

    def update_server(self, server_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        existing = self.repo.get_mcp_server(server_id)
        if existing is None:
            raise SettingsNotFound("MCP Server 不存在")
        values = self._values(payload, existing)
        values["env_ciphertext"] = self._env_ciphertext(payload, existing.env_ciphertext)
        record = self.repo.update_mcp_server(server_id, **values)
        if record is None:
            raise SettingsNotFound("MCP Server 不存在")
        return self.server_dict(record)

    def duplicate_server(self, server_id: str, name: str) -> dict[str, Any]:
        existing = self.repo.get_mcp_server(server_id)
        if existing is None:
            raise SettingsNotFound("MCP Server 不存在")
        new_name = str(name or "").strip()
        if not _NAME_RE.match(new_name):
            raise SettingsError("MCP 名称只能包含字母、数字、点、下划线和短横线")
        if self.repo.get_mcp_server_by_name(new_name) is not None:
            raise SettingsError(f"MCP 名称 {new_name} 已存在")
        record = self.repo.create_mcp_server(
            name=new_name,
            description=existing.description,
            command=existing.command,
            args=list(existing.args or []),
            env_ciphertext=existing.env_ciphertext,
            enabled=existing.enabled,
            approval_mode=existing.approval_mode,
            allowed_tools=list(existing.allowed_tools or []),
            trust_readonly_annotations=bool(
                getattr(existing, "trust_readonly_annotations", False)
            ),
            timeout_seconds=existing.timeout_seconds,
            preset_id=None,
            workspace_id=getattr(existing, "workspace_id", None),
        )
        return self.server_dict(record)

    def delete_server(self, server_id: str) -> bool:
        if self.repo.get_mcp_server(server_id) is None:
            raise SettingsNotFound("MCP Server 不存在")
        return self.repo.delete_mcp_server(server_id)

    def list_presets(self) -> list[dict[str, Any]]:
        installed: dict[str, list[str]] = {}
        for record in self.repo.list_mcp_servers():
            preset_id = getattr(record, "preset_id", None)
            if preset_id:
                installed.setdefault(preset_id, []).append(record.id)
        return [
            {**item, "installed_server_ids": installed.get(item["id"], [])}
            for item in list_presets()
        ]

    def install_preset(
        self, preset_id: str, values: dict[str, Any], name: str | None = None
    ) -> dict[str, Any]:
        try:
            available, hint = preset_runtime_status(preset_id)
            if not available:
                raise SettingsError(hint)
            payload = build_server_payload(preset_id, values, name)
        except McpPresetError as exc:
            raise SettingsError(str(exc)) from exc
        return self.create_server(payload, preset_id=preset_id)

    def discover(self, server_id: str) -> list[dict[str, Any]]:
        record = self.repo.get_mcp_server(server_id)
        if record is None:
            raise SettingsNotFound("MCP Server 不存在")
        env: dict[str, str] = {}
        if record.env_ciphertext:
            try:
                env = json.loads(self.secret_box.decrypt(record.env_ciphertext) or "{}")
            except (SecretStoreError, json.JSONDecodeError) as exc:
                raise SettingsError(f"无法读取 MCP 环境变量：{exc}") from exc
        client = McpStdioClient(
            record.command,
            list(record.args or []),
            env={str(key): str(value) for key, value in env.items()},
            timeout_seconds=int(record.timeout_seconds or 30),
        )
        try:
            client.start()
            tools = client.list_tools()
        except McpError as exc:
            raise SettingsError(str(exc)) from exc
        finally:
            client.close()
        return [self._tool_dict(record, info) for info in tools]

    @staticmethod
    def _tool_dict(record: Any, info: McpToolInfo) -> dict[str, Any]:
        read_only, destructive, requires_approval = mcp_tool_policy(record, info)
        allowed = list(record.allowed_tools or [])
        return {
            "name": info.name,
            "description": info.description,
            "input_schema": info.input_schema,
            "annotations": info.annotations,
            "read_only": read_only,
            "destructive": destructive,
            "requires_approval": requires_approval,
            "allowed": not allowed or info.name in allowed,
        }
