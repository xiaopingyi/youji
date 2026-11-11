"""用户自定义 HTTP 工具：配置、加密 Header、执行与测试。"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from datetime import datetime
from string import Formatter
from typing import Any
from urllib.parse import quote, urlsplit

import httpx
from jsonschema import Draft202012Validator
from jsonschema.exceptions import SchemaError

from core.secret_store import SecretBox, SecretStoreError
from core.errors import SettingsError, SettingsNotFound
from core.tools.types import Tool

logger = logging.getLogger(__name__)

MAX_OUTPUT_CHARS = 200_000
_METHODS = {"GET", "POST", "PUT", "PATCH", "DELETE"}
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_HOST_RE = re.compile(r"^[A-Za-z0-9._:\-\[\]]{1,255}$")
_HEADER_RE = re.compile(r"^[A-Za-z0-9-]{1,100}$")
_APPROVAL_MODES = {"auto", "always"}


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def custom_tool_headers_ref(tool_id: str) -> str:
    return f"secret://custom_tool/{tool_id}/headers"


def custom_tool_digest(record: Any, headers_ciphertext: str | None = None) -> str:
    """自定义工具配置摘要；URL、Schema、Header 或权限变化都会失效。"""
    headers_ciphertext = str(headers_ciphertext or "")
    payload = {
        "id": str(getattr(record, "id", "") or ""),
        "name": str(getattr(record, "name", "") or ""),
        "method": str(getattr(record, "method", "") or ""),
        "url": str(getattr(record, "url", "") or ""),
        "headers_sha256": (
            hashlib.sha256(headers_ciphertext.encode("utf-8")).hexdigest()
            if headers_ciphertext
            else ""
        ),
        "input_schema": getattr(record, "input_schema", None) or {},
        "allowed_hosts": sorted(
            str(item) for item in (getattr(record, "allowed_hosts", None) or [])
        ),
        "read_only": bool(getattr(record, "read_only", True)),
        "approval_mode": str(
            getattr(record, "approval_mode", "auto") or "auto"
        ),
        "version": str(getattr(record, "version", "") or ""),
        "domain": str(getattr(record, "domain", "") or ""),
        "tags": [str(item) for item in (getattr(record, "tags", None) or [])],
    }
    encoded = json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _normalize_hosts(value: Any, *, fallback: str) -> list[str]:
    items = value if isinstance(value, list) else []
    hosts: list[str] = []
    for item in items:
        host = str(item).strip().lower()
        if not host:
            continue
        if not _HOST_RE.match(host):
            raise SettingsError(f"允许主机格式不合法：{host}")
        if host not in hosts:
            hosts.append(host)
    if not hosts:
        hosts = [fallback.lower()]
    if fallback.lower() not in hosts:
        raise SettingsError("URL 主机必须在允许主机列表中")
    return hosts


def _internal_name(name: str) -> str:
    raw = f"custom__{name}"
    sanitized = re.sub(r"[^A-Za-z0-9_-]", "_", raw)
    if len(sanitized) > 64:
        digest = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:8]
        sanitized = f"{sanitized[:55]}_{digest}"
    return sanitized


def _template_fields(template: str) -> list[str]:
    return [field for _, field, _, _ in Formatter().parse(template) if field]


def _render_url(template: str, arguments: dict[str, Any]) -> str:
    class _Mapping(dict):
        def __missing__(self, key: str) -> str:
            raise ValueError(f"缺少 URL 参数：{key}")

    values = _Mapping({key: quote(str(value), safe="") for key, value in arguments.items()})
    return template.format_map(values)


class CustomToolService:
    def __init__(self, repo: Any, secret_box: SecretBox | None = None) -> None:
        self.repo = repo
        self.secret_box = secret_box or SecretBox()

    def list_tools(self) -> list[dict[str, Any]]:
        return [self.tool_dict(record) for record in self.repo.list_custom_tools()]

    def _headers_ciphertext(self, tool_id: str) -> str | None:
        return self.repo.get_secret(custom_tool_headers_ref(tool_id))

    def tool_dict(self, record: Any) -> dict[str, Any]:
        ciphertext = self._headers_ciphertext(record.id)
        header_keys: list[str] = []
        if ciphertext:
            try:
                headers = json.loads(self.secret_box.decrypt(ciphertext) or "{}")
                header_keys = sorted(headers.keys())
            except (SecretStoreError, json.JSONDecodeError):
                header_keys = []
        return {
            "id": record.id,
            "name": record.name,
            "description": record.description,
            "method": record.method,
            "url": record.url,
            "has_headers": bool(ciphertext),
            "header_keys": header_keys,
            "input_schema": record.input_schema,
            "allowed_hosts": list(record.allowed_hosts or []),
            "domain": record.domain,
            "tags": list(record.tags or []),
            "read_only": bool(record.read_only),
            "approval_mode": record.approval_mode,
            "timeout_seconds": record.timeout_seconds,
            "enabled": bool(record.enabled),
            "version": record.version,
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }

    def _values(self, payload: dict[str, Any], existing: Any = None) -> dict[str, Any]:
        name = str(payload.get("name", existing.name if existing else "")).strip()
        if not _NAME_RE.match(name):
            raise SettingsError("工具名称只能包含字母、数字、点、下划线和短横线")
        current = self.repo.get_custom_tool_by_name(name)
        if current is not None and (existing is None or current.id != existing.id):
            raise SettingsError(f"工具名称 {name} 已存在")

        method = str(payload.get("method", existing.method if existing else "GET")).upper()
        if method not in _METHODS:
            raise SettingsError("HTTP 方法只能是 GET/POST/PUT/PATCH/DELETE")

        url = str(payload.get("url", existing.url if existing else "")).strip()
        parsed = urlsplit(url)
        if parsed.scheme not in {"http", "https"}:
            raise SettingsError("工具 URL 必须是 http:// 或 https://")
        if not parsed.hostname:
            raise SettingsError("工具 URL 缺少主机")
        if parsed.username or parsed.password:
            raise SettingsError("不要把账号密码写在 URL 中，请放入 Header")
        host = parsed.hostname.lower()
        allowed_hosts = _normalize_hosts(
            payload.get("allowed_hosts", existing.allowed_hosts if existing else []),
            fallback=host,
        )

        schema = payload.get("input_schema", existing.input_schema if existing else {})
        if not isinstance(schema, dict):
            raise SettingsError("输入 Schema 必须是 JSON 对象")
        if not schema:
            schema = {"type": "object", "properties": {}}
        if schema.get("type") != "object" or not isinstance(schema.get("properties", {}), dict):
            raise SettingsError("输入 Schema 必须是 type=object，且 properties 为对象")
        try:
            Draft202012Validator.check_schema(schema)
        except SchemaError as exc:
            raise SettingsError(f"输入 Schema 不是合法的 JSON Schema：{exc.message}") from exc

        description = str(
            payload.get("description", existing.description if existing else "") or ""
        ).strip() or name
        domain = str(payload.get("domain", existing.domain if existing else "") or "").strip() or None
        tags = payload.get("tags", existing.tags if existing else [])
        if not isinstance(tags, list) or not all(isinstance(item, str) for item in tags):
            raise SettingsError("标签必须是字符串数组")
        read_only = bool(payload.get("read_only", existing.read_only if existing else True))
        approval_mode = str(
            payload.get("approval_mode", existing.approval_mode if existing else "auto")
        )
        if approval_mode not in _APPROVAL_MODES:
            raise SettingsError("审批策略只能是 auto 或 always")
        try:
            timeout_seconds = int(
                payload.get("timeout_seconds", existing.timeout_seconds if existing else 15)
            )
        except (TypeError, ValueError) as exc:
            raise SettingsError("超时必须是数字") from exc
        if not 1 <= timeout_seconds <= 60:
            raise SettingsError("超时必须在 1-60 秒之间")
        enabled = bool(payload.get("enabled", existing.enabled if existing else True))
        version = str(payload.get("version", existing.version if existing else "1.0")).strip()
        return {
            "name": name,
            "description": description,
            "method": method,
            "url": url,
            "input_schema": schema,
            "allowed_hosts": allowed_hosts,
            "domain": domain,
            "tags": [item.strip() for item in tags if item.strip()],
            "read_only": read_only,
            "approval_mode": approval_mode,
            "timeout_seconds": timeout_seconds,
            "enabled": enabled,
            "version": version or "1.0",
        }

    def _encrypt_headers(
        self, payload: dict[str, Any], existing_ciphertext: str | None
    ) -> str | None:
        if bool(payload.get("clear_headers")):
            return None
        if "headers" not in payload or payload.get("headers") is None:
            return existing_ciphertext
        headers = payload["headers"]
        if not isinstance(headers, dict):
            raise SettingsError("HTTP Header 必须是键值对象")
        cleaned: dict[str, str] = {}
        for key, value in headers.items():
            key_text = str(key).strip()
            if not _HEADER_RE.match(key_text):
                raise SettingsError(f"Header 名称不合法：{key_text}")
            cleaned[key_text] = str(value)
        return self.secret_box.encrypt(json.dumps(cleaned, ensure_ascii=False))

    def create_tool(self, payload: dict[str, Any]) -> dict[str, Any]:
        values = self._values(payload)
        ciphertext = self._encrypt_headers(payload, None)
        record = self.repo.create_custom_tool(**values)
        if ciphertext:
            self.repo.put_secrets({custom_tool_headers_ref(record.id): ciphertext})
        return self.tool_dict(record)

    def update_tool(self, tool_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        existing = self.repo.get_custom_tool(tool_id)
        if existing is None:
            raise SettingsNotFound("自定义工具不存在")
        values = self._values(payload, existing)
        current = self._headers_ciphertext(tool_id)
        ciphertext = self._encrypt_headers(payload, current)
        record = self.repo.update_custom_tool(tool_id, **values)
        if record is None:
            raise SettingsNotFound("自定义工具不存在")
        if ciphertext != current:
            self.repo.put_secrets({custom_tool_headers_ref(tool_id): ciphertext})
        return self.tool_dict(record)

    def delete_tool(self, tool_id: str) -> bool:
        if self.repo.get_custom_tool(tool_id) is None:
            raise SettingsNotFound("自定义工具不存在")
        deleted = self.repo.delete_custom_tool(tool_id)
        if deleted:
            self.repo.put_secrets({custom_tool_headers_ref(tool_id): None})
        return deleted

    def test_tool(self, tool_id: str, arguments: dict[str, Any]) -> dict[str, Any]:
        record = self.repo.get_custom_tool(tool_id)
        if record is None:
            raise SettingsNotFound("自定义工具不存在")
        if not record.read_only or record.method != "GET":
            return {
                "ok": False,
                "error": "测试仅支持只读 GET 工具；写操作请通过智能体审批后执行",
            }
        tool = self._build_tool(record)
        if tool is None:
            return {"ok": False, "error": "无法读取工具 Header 配置"}
        try:
            return {"ok": True, "output": tool.runner(arguments, None)}
        except Exception as exc:
            return {"ok": False, "error": str(exc)[:500]}

    def _decrypt_headers(
        self, record: Any, ciphertext: str | None
    ) -> dict[str, str] | None:
        if not ciphertext:
            return {}
        try:
            raw = self.secret_box.decrypt(ciphertext)
            parsed = json.loads(raw or "{}")
            return {str(key): str(value) for key, value in parsed.items()}
        except (SecretStoreError, json.JSONDecodeError):
            logger.exception("自定义工具 %s 的 Header 无法解密", record.name)
            return None

    def _build_tool(self, record: Any) -> Tool | None:
        ciphertext = self._headers_ciphertext(record.id)
        headers = self._decrypt_headers(record, ciphertext)
        if headers is None:
            return None
        return Tool(
            name=_internal_name(record.name),
            description=f"[自定义工具] {record.description}",
            parameters=record.input_schema,
            runner=self._runner(record, headers),
            requires_approval=record.approval_mode == "always" or not record.read_only,
            source="custom_http",
            domain=record.domain,
            tags=tuple(record.tags or ()),
            read_only=bool(record.read_only),
            destructive=not record.read_only,
            version=record.version,
            defer_loading=True,
            config_digest=custom_tool_digest(record, ciphertext),
        )

    def build_runtime_tools(self) -> dict[str, Tool]:
        tools: dict[str, Tool] = {}
        for record in self.repo.list_custom_tools():
            if not record.enabled:
                continue
            tool = self._build_tool(record)
            if tool is not None:
                tools[tool.name] = tool
        return tools

    @staticmethod
    def _runner(record: Any, headers: dict[str, str]):
        path_fields = set(_template_fields(record.url))
        allowed_hosts = {host.lower() for host in (record.allowed_hosts or [])}

        def run(arguments: dict[str, Any], settings: Any) -> str:
            del settings
            url = _render_url(record.url, arguments)
            host = (urlsplit(url).hostname or "").lower()
            if not host or host not in allowed_hosts:
                raise RuntimeError(f"目标主机 {host} 不在允许列表")
            remaining = {
                key: value for key, value in arguments.items() if key not in path_fields
            }
            request_headers = dict(headers)
            try:
                if record.method in {"POST", "PUT", "PATCH"}:
                    request_headers.setdefault("Content-Type", "application/json")
                    response = httpx.request(
                        record.method,
                        url,
                        headers=request_headers,
                        json=remaining,
                        timeout=record.timeout_seconds,
                        follow_redirects=False,
                    )
                else:
                    response = httpx.request(
                        record.method,
                        url,
                        headers=request_headers,
                        params=remaining,
                        timeout=record.timeout_seconds,
                        follow_redirects=False,
                    )
            except httpx.TimeoutException as exc:
                raise RuntimeError("自定义工具调用超时") from exc
            except httpx.HTTPError as exc:
                raise RuntimeError(f"自定义工具请求失败：{exc}") from exc
            if 300 <= response.status_code < 400:
                raise RuntimeError("自定义工具不允许重定向，请直接配置最终地址")
            if response.status_code >= 400:
                raise RuntimeError(
                    f"HTTP {response.status_code}: {response.text[:500]}"
                )
            text = response.text.strip() or "(无输出)"
            return text[:MAX_OUTPUT_CHARS]

        return run
