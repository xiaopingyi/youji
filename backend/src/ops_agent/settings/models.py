"""模型厂商、模型条目与能力检测"""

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

class ModelSettingsMixin:
    # ---------- model providers ----------

    def list_providers(self) -> list[dict[str, Any]]:
        return [self.provider_dict(record) for record in self.repo.list_model_providers()]

    def _model_entry_dict(self, record: Any) -> dict[str, Any]:
        extra_body: dict[str, Any] | None = None
        raw_extra = getattr(record, "extra_body_json", None)
        if raw_extra:
            try:
                parsed = json.loads(raw_extra)
                if isinstance(parsed, dict):
                    extra_body = parsed
            except (TypeError, ValueError):
                extra_body = None
        return {
            "id": record.id,
            "provider_id": record.provider_id,
            "model_id": record.model_id,
            "display_name": record.display_name or record.model_id,
            "protocol": getattr(record, "protocol", "openai") or "openai",
            "context_window": int(
                getattr(record, "context_window", DEFAULT_CONTEXT_WINDOW)
                or DEFAULT_CONTEXT_WINDOW
            ),
            "max_output_tokens": int(
                getattr(record, "max_output_tokens", DEFAULT_MAX_OUTPUT_TOKENS)
                or DEFAULT_MAX_OUTPUT_TOKENS
            ),
            "context_budget_tokens": int(
                getattr(record, "context_budget_tokens", 0) or 0
            ),
            "context_source": str(
                getattr(record, "context_source", "default") or "default"
            ),
            "input_price_per_million": float(
                getattr(record, "input_price_per_million", 0.0) or 0.0
            ),
            "output_price_per_million": float(
                getattr(record, "output_price_per_million", 0.0) or 0.0
            ),
            "reasoning_mode": str(
                getattr(record, "reasoning_mode", "none") or "none"
            ),
            "reasoning_effort": getattr(record, "reasoning_effort", None),
            "reasoning_budget_tokens": int(
                getattr(record, "reasoning_budget_tokens", 0) or 0
            ),
            "extra_body": extra_body,
            "supports_tools": getattr(record, "supports_tools", None),
            "supports_tool_list_change": bool(
                getattr(record, "supports_tool_list_change", True)
            ),
            "enabled": bool(record.enabled),
            "is_default": bool(record.is_default),
            "last_tested_at": _iso(getattr(record, "last_tested_at", None)),
            "last_test_ok": getattr(record, "last_test_ok", None),
            "last_test_error": getattr(record, "last_test_error", None),
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }

    def _apply_known_capabilities(self, entry: Any) -> Any:
        if str(getattr(entry, "context_source", "default") or "default") not in (
            "default",
            "fallback",
            "known",
        ):
            return entry
        known = lookup_known_capabilities(entry.model_id)
        if known is None:
            return entry
        context_window = int(known["context_window"])
        max_output_tokens = int(known["max_output_tokens"])
        if (
            int(entry.context_window) == context_window
            and int(entry.max_output_tokens) == max_output_tokens
            and str(entry.context_source) == "known"
        ):
            return entry
        updated = self.repo.update_provider_model(
            entry.id,
            context_window=context_window,
            max_output_tokens=max_output_tokens,
            context_source="known",
        )
        if getattr(entry, "is_default", False):
            self._sync_provider_legacy(entry.id)
        return updated or entry

    def _ensure_provider_model(self, record: Any) -> list[Any]:
        entries = self.repo.list_provider_models(record.id)
        if entries:
            return [self._apply_known_capabilities(item) for item in entries]
        model_id = str(getattr(record, "model", "") or "").strip()
        if not model_id:
            return []
        entry = self.repo.create_provider_model(
            provider_id=record.id,
            model_id=model_id,
            display_name=model_id,
            protocol=str(getattr(record, "protocol", "openai") or "openai"),
            context_window=int(
                getattr(record, "context_window", DEFAULT_CONTEXT_WINDOW)
                or DEFAULT_CONTEXT_WINDOW
            ),
            max_output_tokens=int(
                getattr(record, "max_output_tokens", DEFAULT_MAX_OUTPUT_TOKENS)
                or DEFAULT_MAX_OUTPUT_TOKENS
            ),
            context_budget_tokens=int(
                getattr(record, "context_budget_tokens", 0) or 0
            ),
            context_source=str(
                getattr(record, "context_source", "manual") or "manual"
            ),
            input_price_per_million=float(
                getattr(record, "input_price_per_million", 0.0) or 0.0
            ),
            output_price_per_million=float(
                getattr(record, "output_price_per_million", 0.0) or 0.0
            ),
            reasoning_mode=(
                "effort" if getattr(record, "reasoning_effort", None) else "none"
            ),
            reasoning_effort=getattr(record, "reasoning_effort", None),
            enabled=bool(getattr(record, "enabled", True)),
            is_default=True,
        )
        return [self._apply_known_capabilities(entry)]

    def _sync_provider_legacy(self, entry_id: str) -> None:
        entry = self.repo.get_provider_model(entry_id)
        if entry is None:
            return
        self.repo.update_model_provider(
            entry.provider_id,
            model=entry.model_id,
            context_window=int(entry.context_window),
            max_output_tokens=int(entry.max_output_tokens),
            context_budget_tokens=int(entry.context_budget_tokens),
            context_source=str(entry.context_source),
            input_price_per_million=float(entry.input_price_per_million),
            output_price_per_million=float(entry.output_price_per_million),
            reasoning_effort=(
                entry.reasoning_effort
                if getattr(entry, "reasoning_mode", "none") == "effort"
                else None
            ),
        )

    def _apply_provider_values_to_default_entry(
        self, record: Any, values: dict[str, Any]
    ) -> None:
        entries = self._ensure_provider_model(record)
        default = next((item for item in entries if item.is_default), None)
        if default is None:
            return
        model_id = values.get("model") or default.model_id
        duplicate = self.repo.find_provider_model(record.id, model_id)
        if duplicate is not None and duplicate.id != default.id:
            raise SettingsError(f"模型 {model_id} 已存在于该连接")
        reasoning_mode = (
            "effort"
            if values.get("reasoning_effort")
            else ("none" if default.reasoning_mode == "effort" else default.reasoning_mode)
        )
        self.repo.update_provider_model(
            default.id,
            model_id=model_id,
            display_name=default.display_name or model_id,
            protocol=values.get("protocol") or default.protocol,
            context_window=int(values["context_window"]),
            max_output_tokens=int(values["max_output_tokens"]),
            context_budget_tokens=int(values["context_budget_tokens"]),
            context_source=str(values["context_source"]),
            input_price_per_million=float(values["input_price_per_million"]),
            output_price_per_million=float(values["output_price_per_million"]),
            reasoning_mode=reasoning_mode,
            reasoning_effort=values.get("reasoning_effort"),
        )

    def fetch_provider_models(self, provider_id: str) -> dict[str, Any]:
        provider = self.repo.get_model_provider(provider_id)
        if provider is None:
            raise SettingsNotFound("模型服务不存在")
        try:
            api_key = (
                self.secret_box.decrypt(provider.api_key_ciphertext)
                if provider.api_key_ciphertext
                else None
            )
        except SecretStoreError as exc:
            raise SettingsError(str(exc)) from exc
        try:
            fetched = fetch_models(
                base_url=provider.base_url,
                api_key=api_key,
                protocol=str(getattr(provider, "protocol", "openai") or "openai"),
            )
        except ModelMetadataError as exc:
            raise SettingsError(str(exc)) from exc
        if fetched["base_url"] != provider.base_url:
            self.repo.update_model_provider(
                provider.id, base_url=str(fetched["base_url"])
            )
        entries = {
            item.model_id: item for item in self._ensure_provider_model(provider)
        }
        models = []
        for item in fetched["models"]:
            existing = entries.get(item["id"])
            models.append(
                {
                    **item,
                    "already_added": existing is not None,
                    "entry_id": existing.id if existing is not None else None,
                }
            )
        return {
            "provider_id": provider.id,
            "base_url": str(fetched["base_url"]),
            "protocol": str(getattr(provider, "protocol", "openai") or "openai"),
            "models": models,
        }

    def fetch_model_candidates(self, payload: dict[str, Any]) -> dict[str, Any]:
        """用未保存的 Base URL / Key 预览模型列表，供添加连接时直接勾选。"""
        provider = None
        provider_id = _clean(payload.get("provider_id"))
        if provider_id:
            provider = self.repo.get_model_provider(provider_id)
            if provider is None:
                raise SettingsNotFound("模型服务不存在")
        base_url = _clean(payload.get("base_url")) or (
            _clean(provider.base_url) if provider is not None else ""
        )
        if not base_url:
            raise SettingsError("Base URL 不能为空")
        api_key = _clean(payload.get("api_key")) or None
        if not api_key and provider is not None and provider.api_key_ciphertext:
            try:
                api_key = self.secret_box.decrypt(provider.api_key_ciphertext)
            except SecretStoreError as exc:
                raise SettingsError(str(exc)) from exc
        protocol = (
            _clean(payload.get("protocol"))
            or (_clean(getattr(provider, "protocol", "openai")) if provider else "")
            or "openai"
        )
        try:
            fetched = fetch_models(
                base_url=base_url,
                api_key=api_key,
                protocol=protocol,
            )
        except ModelMetadataError as exc:
            raise SettingsError(str(exc)) from exc
        entries = (
            {item.model_id: item for item in self._ensure_provider_model(provider)}
            if provider is not None
            else {}
        )
        models = []
        for item in fetched["models"]:
            existing = entries.get(item["id"])
            models.append(
                {
                    **item,
                    "already_added": existing is not None,
                    "entry_id": existing.id if existing is not None else None,
                }
            )
        return {
            "provider_id": provider.id if provider is not None else None,
            "base_url": str(fetched["base_url"]),
            "protocol": protocol,
            "models": models,
        }

    def _model_values(
        self, payload: dict[str, Any], provider: Any, existing: Any = None
    ) -> dict[str, Any]:
        model_id = _clean(
            payload.get("model_id", existing.model_id if existing else "")
        )
        if not model_id:
            raise SettingsError("模型 ID 不能为空")
        display_name = _clean(
            payload.get(
                "display_name", existing.display_name if existing else model_id
            )
        ) or model_id
        protocol = _clean(
            payload.get(
                "protocol",
                getattr(existing, "protocol", None)
                or getattr(provider, "protocol", "openai")
                or "openai",
            )
        ) or "openai"
        if protocol not in _MODEL_PROTOCOLS:
            raise SettingsError("模型协议只能是 openai 或 anthropic")

        def int_value(name: str, default: int, source: Any = None) -> int:
            raw = payload.get(name, getattr(source, name, default) if source else default)
            try:
                return int(raw if raw not in (None, "") else default)
            except (TypeError, ValueError) as exc:
                raise SettingsError(f"{name} 必须是数字") from exc

        context_window = int_value(
            "context_window",
            int(
                getattr(existing, "context_window", DEFAULT_CONTEXT_WINDOW)
                if existing
                else DEFAULT_CONTEXT_WINDOW
            ),
            existing,
        )
        max_output_tokens = int_value(
            "max_output_tokens",
            int(
                getattr(existing, "max_output_tokens", DEFAULT_MAX_OUTPUT_TOKENS)
                if existing
                else DEFAULT_MAX_OUTPUT_TOKENS
            ),
            existing,
        )
        if not 1000 <= context_window <= 2_000_000:
            raise SettingsError("上下文窗口必须在 1000-2000000 tokens 之间")
        if not 256 <= max_output_tokens <= 1_000_000:
            raise SettingsError("最大输出必须在 256-1000000 tokens 之间")
        if max_output_tokens >= context_window:
            raise SettingsError("最大输出必须小于上下文窗口")
        context_budget_tokens = int_value(
            "context_budget_tokens",
            int(getattr(existing, "context_budget_tokens", 0) if existing else 0),
            existing,
        )
        if context_budget_tokens and (
            context_budget_tokens < 1000 or context_budget_tokens > context_window
        ):
            raise SettingsError(
                f"上下文预算必须在 1000-{context_window} tokens 之间"
            )
        try:
            input_price = float(
                payload.get(
                    "input_price_per_million",
                    getattr(existing, "input_price_per_million", 0.0)
                    if existing
                    else 0.0,
                )
                or 0.0
            )
            output_price = float(
                payload.get(
                    "output_price_per_million",
                    getattr(existing, "output_price_per_million", 0.0)
                    if existing
                    else 0.0,
                )
                or 0.0
            )
        except (TypeError, ValueError) as exc:
            raise SettingsError("模型单价必须是数字") from exc
        if not 0 <= input_price <= 10000 or not 0 <= output_price <= 10000:
            raise SettingsError("模型单价必须在 0-10000 之间（每百万 tokens）")
        reasoning_mode = str(
            payload.get(
                "reasoning_mode",
                getattr(existing, "reasoning_mode", "none") if existing else "none",
            )
            or "none"
        )
        if reasoning_mode not in _REASONING_MODES:
            raise SettingsError("思考模式不合法")
        reasoning_effort = _clean(
            payload.get(
                "reasoning_effort",
                getattr(existing, "reasoning_effort", None) if existing else None,
            )
        ) or None
        if reasoning_effort and reasoning_effort not in _REASONING_EFFORTS:
            raise SettingsError("reasoning effort 只能是 low/medium/high/xhigh 或留空")
        reasoning_budget_tokens = int_value(
            "reasoning_budget_tokens",
            int(
                getattr(existing, "reasoning_budget_tokens", 0)
                if existing
                else 0
            ),
            existing,
        )
        if reasoning_budget_tokens < 0:
            raise SettingsError("思考预算不能为负数")
        extra_body = payload.get(
            "extra_body", None
        )
        extra_body_json = (
            getattr(existing, "extra_body_json", None) if existing else None
        )
        if extra_body is not None:
            if not isinstance(extra_body, dict):
                raise SettingsError("额外请求参数必须是 JSON 对象")
            extra_body_json = json.dumps(extra_body, ensure_ascii=False)
        elif "extra_body" in payload and extra_body is None:
            extra_body_json = None
        context_source = str(
            payload.get(
                "context_source",
                (
                    "manual"
                    if "context_window" in payload
                    else getattr(existing, "context_source", "default")
                )
                if not existing
                else (
                    "manual"
                    if "context_window" in payload
                    else getattr(existing, "context_source", "default")
                ),
            )
            or ("manual" if "context_window" in payload else "default")
        )
        if context_source not in {"default", "detected", "known", "manual"}:
            context_source = "manual"
        enabled = bool(
            payload.get("enabled", getattr(existing, "enabled", True) if existing else True)
        )
        is_default = bool(
            payload.get(
                "is_default", getattr(existing, "is_default", False) if existing else False
            )
        )
        supports_tools = payload.get(
            "supports_tools", getattr(existing, "supports_tools", None) if existing else None
        )
        if supports_tools is not None and not isinstance(supports_tools, bool):
            raise SettingsError("supports_tools 必须是布尔值或留空")
        return {
            "model_id": model_id,
            "display_name": display_name,
            "protocol": protocol,
            "context_window": context_window,
            "max_output_tokens": max_output_tokens,
            "context_budget_tokens": context_budget_tokens,
            "context_source": context_source,
            "input_price_per_million": input_price,
            "output_price_per_million": output_price,
            "reasoning_mode": reasoning_mode,
            "reasoning_effort": reasoning_effort,
            "reasoning_budget_tokens": reasoning_budget_tokens,
            "extra_body_json": extra_body_json,
            "supports_tools": supports_tools,
            "enabled": enabled,
            "is_default": is_default,
        }

    def add_provider_models(self, provider_id: str, models: list[dict[str, Any]]) -> dict[str, Any]:
        provider = self.repo.get_model_provider(provider_id)
        if provider is None:
            raise SettingsNotFound("模型服务不存在")
        if not models:
            raise SettingsError("请至少选择一个模型")
        added: list[dict[str, Any]] = []
        skipped: list[dict[str, str]] = []
        for payload in models:
            if not isinstance(payload, dict):
                continue
            model_id = _clean(payload.get("model_id"))
            if not model_id:
                skipped.append({"model_id": "", "reason": "模型 ID 为空"})
                continue
            if self.repo.find_provider_model(provider.id, model_id) is not None:
                skipped.append({"model_id": model_id, "reason": "已存在"})
                continue
            values = self._model_values({**payload, "model_id": model_id}, provider)
            values["provider_id"] = provider.id
            values["is_default"] = False
            record = self.repo.create_provider_model(**values)
            added.append(record)
        if added:
            default = self.repo.get_default_provider_model(provider.id)
            if default is None:
                self.repo.set_default_provider_model(provider.id, added[0].id)
                self._sync_provider_legacy(added[0].id)
            self._ensure_default_provider()
        current = self.repo.get_model_provider(provider.id) or provider
        return {
            "added": [self._model_entry_dict(item) for item in added],
            "skipped": skipped,
            "provider": self.provider_dict(current),
        }

    def update_provider_model_entry(
        self, entry_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        entry = self.repo.get_provider_model(entry_id)
        if entry is None:
            raise SettingsNotFound("模型不存在")
        provider = self.repo.get_model_provider(entry.provider_id)
        if provider is None:
            raise SettingsNotFound("模型服务不存在")
        values = self._model_values(payload, provider, entry)
        if values["model_id"] != entry.model_id:
            duplicate = self.repo.find_provider_model(
                entry.provider_id, values["model_id"]
            )
            if duplicate is not None and duplicate.id != entry.id:
                raise SettingsError(f"模型 {values['model_id']} 已存在于该连接")
        make_default = bool(values.pop("is_default", False))
        record = self.repo.update_provider_model(entry_id, **values)
        if record is None:
            raise SettingsNotFound("模型不存在")
        if make_default:
            self.repo.set_default_provider_model(entry.provider_id, entry_id)
            self._sync_provider_legacy(entry_id)
        elif entry.is_default and not record.enabled:
            candidates = [
                item
                for item in self.repo.list_provider_models(entry.provider_id)
                if item.enabled and item.id != entry_id
            ]
            if candidates:
                self.repo.set_default_provider_model(
                    entry.provider_id, candidates[0].id
                )
                self._sync_provider_legacy(candidates[0].id)
        return self._model_entry_dict(self.repo.get_provider_model(entry_id) or record)

    def delete_provider_model_entry(self, entry_id: str) -> dict[str, Any]:
        entry = self.repo.get_provider_model(entry_id)
        if entry is None:
            raise SettingsNotFound("模型不存在")
        entries = self.repo.list_provider_models(entry.provider_id)
        if len(entries) <= 1:
            raise SettingsError("至少保留一个模型；可以先添加其他模型再删除")
        replacement = None
        if entry.is_default:
            replacement = next(
                (item for item in entries if item.id != entry_id and item.enabled),
                None,
            )
        self.repo.delete_provider_model(entry_id)
        if replacement is not None:
            self.repo.set_default_provider_model(
                entry.provider_id, replacement.id
            )
            self._sync_provider_legacy(replacement.id)
        return {"id": entry_id, "deleted": True}

    def set_default_provider_model(self, entry_id: str) -> dict[str, Any]:
        entry = self.repo.get_provider_model(entry_id)
        if entry is None:
            raise SettingsNotFound("模型不存在")
        record = self.repo.set_default_provider_model(entry.provider_id, entry_id)
        if record is None:
            raise SettingsNotFound("模型不存在")
        self._sync_provider_legacy(entry_id)
        return self._model_entry_dict(record)

    def test_provider_model_entry(self, entry_id: str) -> dict[str, Any]:
        entry = self.repo.get_provider_model(entry_id)
        if entry is None:
            raise SettingsNotFound("模型不存在")
        provider = self.repo.get_model_provider(entry.provider_id)
        if provider is None:
            raise SettingsNotFound("模型服务不存在")
        if str(getattr(entry, "protocol", "openai") or "openai") != "openai":
            raise SettingsError("Anthropic 协议适配将在下一阶段接入")
        try:
            api_key = (
                self.secret_box.decrypt(provider.api_key_ciphertext)
                if provider.api_key_ciphertext
                else None
            )
        except SecretStoreError as exc:
            raise SettingsError(str(exc)) from exc
        client = OpenAI(
            base_url=provider.base_url,
            api_key=api_key or "not-needed",
            timeout=30.0,
            max_retries=0,
        )
        started_at = time.perf_counter()
        result: dict[str, Any]
        try:
            turn = create_model_turn(
                client,
                {
                    "model": entry.model_id,
                    "messages": [{"role": "user", "content": "只回复 OK"}],
                    "temperature": 0,
                    "max_tokens": 8,
                },
            )
            reply = (turn.content or "").strip()
            result = {
                "ok": True,
                "latency_ms": int((time.perf_counter() - started_at) * 1000),
                "reply": reply[:120],
                "usage": (
                    turn.usage.model_dump()
                    if getattr(turn, "usage", None) is not None
                    and hasattr(turn.usage, "model_dump")
                    else None
                ),
                "error": None,
            }
        except Exception as exc:
            result = {
                "ok": False,
                "latency_ms": int((time.perf_counter() - started_at) * 1000),
                "reply": None,
                "usage": None,
                "error": str(exc)[:500],
            }
        self.repo.update_provider_model(
            entry_id,
            last_tested_at=datetime.now(timezone.utc),
            last_test_ok=bool(result["ok"]),
            last_test_error=result["error"],
        )
        return result

    def provider_dict(self, record: Any) -> dict[str, Any]:
        entries = self._ensure_provider_model(record)
        default_entry = next(
            (item for item in entries if item.is_default),
            entries[0] if entries else None,
        )
        context_window = (
            default_entry.context_window
            if default_entry is not None
            else getattr(record, "context_window", DEFAULT_CONTEXT_WINDOW)
        )
        max_output_tokens = (
            default_entry.max_output_tokens
            if default_entry is not None
            else getattr(record, "max_output_tokens", DEFAULT_MAX_OUTPUT_TOKENS)
        )
        return {
            "id": record.id,
            "name": record.name,
            "base_url": record.base_url,
            "protocol": str(getattr(record, "protocol", "openai") or "openai"),
            "model": (
                default_entry.model_id if default_entry is not None else record.model
            ),
            "context_window": int(context_window or DEFAULT_CONTEXT_WINDOW),
            "max_output_tokens": int(
                max_output_tokens or DEFAULT_MAX_OUTPUT_TOKENS
            ),
            "context_source": str(
                (
                    default_entry.context_source
                    if default_entry is not None
                    else getattr(record, "context_source", "manual")
                )
                or "manual"
            ),
            "context_budget_tokens": int(
                (
                    default_entry.context_budget_tokens
                    if default_entry is not None
                    else getattr(record, "context_budget_tokens", 0)
                )
                or 0
            ),
            "input_price_per_million": float(
                (
                    default_entry.input_price_per_million
                    if default_entry is not None
                    else getattr(record, "input_price_per_million", 0.0)
                )
                or 0.0
            ),
            "output_price_per_million": float(
                (
                    default_entry.output_price_per_million
                    if default_entry is not None
                    else getattr(record, "output_price_per_million", 0.0)
                )
                or 0.0
            ),
            "reasoning_effort": (
                default_entry.reasoning_effort
                if default_entry is not None
                else record.reasoning_effort
            ),
            "embedding_base_url": record.embedding_base_url,
            "embedding_model": record.embedding_model,
            "supports_tool_list_change": bool(
                getattr(record, "supports_tool_list_change", True)
            ),
            "has_api_key": bool(record.api_key_ciphertext),
            "has_embedding_api_key": bool(record.embedding_api_key_ciphertext),
            "is_default": bool(record.is_default),
            "enabled": bool(record.enabled),
            "model_count": len(entries),
            "default_model_id": default_entry.id if default_entry is not None else None,
            "default_model_name": (
                (default_entry.display_name or default_entry.model_id)
                if default_entry is not None
                else None
            ),
            "models": [self._model_entry_dict(item) for item in entries],
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }

    def list_enabled_models(self) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for provider in self.repo.list_model_providers():
            if not provider.enabled:
                continue
            entries = self._ensure_provider_model(provider)
            for entry in entries:
                if not entry.enabled:
                    continue
                result.append(
                    {
                        **self._model_entry_dict(entry),
                        "name": provider.name,
                        "provider_name": provider.name,
                        "provider_is_default": bool(provider.is_default),
                        "model": entry.model_id,
                        "is_default": bool(entry.is_default),
                    }
                )
        result.sort(
            key=lambda item: (
                not item["provider_is_default"],
                item["provider_name"].lower(),
                not item["is_default"],
                item["model"].lower(),
            )
        )
        return result

    def list_provider_models(self, provider_id: str) -> list[dict[str, Any]]:
        provider = self.repo.get_model_provider(provider_id)
        if provider is None:
            raise SettingsNotFound("模型服务不存在")
        return [
            self._model_entry_dict(item)
            for item in self._ensure_provider_model(provider)
        ]

    def _provider_values(self, payload: dict[str, Any], existing: Any = None) -> dict[str, Any]:
        name = _clean(payload.get("name", existing.name if existing else ""))
        if not name:
            raise SettingsError("模型服务名称不能为空")
        base_url = _normalize_url(
            payload.get("base_url", existing.base_url if existing else ""),
            field="Base URL",
        )
        protocol = _clean(
            payload.get("protocol", getattr(existing, "protocol", "openai") if existing else "openai")
        ) or "openai"
        if protocol not in _MODEL_PROTOCOLS:
            raise SettingsError("模型协议只能是 openai 或 anthropic")
        model = _clean(payload.get("model", existing.model if existing else ""))
        explicit_capabilities = (
            payload.get("context_window") is not None
            or payload.get("max_output_tokens") is not None
        )
        if explicit_capabilities:
            try:
                context_window = int(
                    payload.get("context_window")
                    or (
                        getattr(existing, "context_window", DEFAULT_CONTEXT_WINDOW)
                        if existing
                        else DEFAULT_CONTEXT_WINDOW
                    )
                )
                max_output_tokens = int(
                    payload.get("max_output_tokens")
                    or (
                        getattr(
                            existing,
                            "max_output_tokens",
                            DEFAULT_MAX_OUTPUT_TOKENS,
                        )
                        if existing
                        else DEFAULT_MAX_OUTPUT_TOKENS
                    )
                )
            except (TypeError, ValueError) as exc:
                raise SettingsError("上下文窗口和最大输出必须是数字") from exc
            context_source = "manual"
        elif existing is not None:
            context_window = int(
                getattr(existing, "context_window", DEFAULT_CONTEXT_WINDOW)
                or DEFAULT_CONTEXT_WINDOW
            )
            max_output_tokens = int(
                getattr(existing, "max_output_tokens", DEFAULT_MAX_OUTPUT_TOKENS)
                or DEFAULT_MAX_OUTPUT_TOKENS
            )
            context_source = str(
                getattr(existing, "context_source", "manual") or "manual"
            )
        else:
            context_window = DEFAULT_CONTEXT_WINDOW
            max_output_tokens = DEFAULT_MAX_OUTPUT_TOKENS
            context_source = "fallback"
        if not 1000 <= context_window <= 2_000_000:
            raise SettingsError("上下文窗口必须在 1000-2000000 tokens 之间")
        if not 256 <= max_output_tokens <= 1_000_000:
            raise SettingsError("最大输出必须在 256-1000000 tokens 之间")
        if max_output_tokens >= context_window:
            raise SettingsError("最大输出必须小于上下文窗口")
        try:
            context_budget_tokens = int(
                payload.get(
                    "context_budget_tokens",
                    getattr(existing, "context_budget_tokens", 0)
                    if existing
                    else 0,
                )
                or 0
            )
        except (TypeError, ValueError) as exc:
            raise SettingsError("上下文预算必须是数字") from exc
        if context_budget_tokens and (
            context_budget_tokens < 1000 or context_budget_tokens > context_window
        ):
            raise SettingsError(
                f"上下文预算必须在 1000-{context_window} tokens 之间"
            )
        try:
            input_price = float(
                payload.get("input_price_per_million")
                or getattr(existing, "input_price_per_million", 0.0)
                or 0.0
            )
            output_price = float(
                payload.get("output_price_per_million")
                or getattr(existing, "output_price_per_million", 0.0)
                or 0.0
            )
        except (TypeError, ValueError) as exc:
            raise SettingsError("模型单价必须是数字") from exc
        if not 0 <= input_price <= 10000 or not 0 <= output_price <= 10000:
            raise SettingsError("模型单价必须在 0-10000 之间（每百万 tokens）")
        reasoning = payload.get(
            "reasoning_effort", existing.reasoning_effort if existing else None
        )
        reasoning = _clean(reasoning) or None
        if reasoning and reasoning not in _REASONING_EFFORTS:
            raise SettingsError("reasoning effort 只能是 low/medium/high/xhigh 或留空")
        embedding_base_url = _normalize_optional_url(
            payload.get(
                "embedding_base_url",
                existing.embedding_base_url if existing else None,
            ),
            field="嵌入 Base URL",
        )
        embedding_model = _clean(
            payload.get("embedding_model", existing.embedding_model if existing else None)
        ) or None
        enabled = bool(payload.get("enabled", existing.enabled if existing else True))
        is_default = bool(
            payload.get("is_default", existing.is_default if existing else False)
        )
        if is_default and not enabled:
            raise SettingsError("默认模型服务必须处于启用状态")
        supports_tool_list_change = bool(
            payload.get(
                "supports_tool_list_change",
                getattr(existing, "supports_tool_list_change", True)
                if existing
                else True,
            )
        )
        return {
            "name": name,
            "base_url": base_url,
            "protocol": protocol,
            "model": model,
            "context_window": context_window,
            "max_output_tokens": max_output_tokens,
            "context_source": context_source,
            "context_budget_tokens": context_budget_tokens,
            "input_price_per_million": input_price,
            "output_price_per_million": output_price,
            "reasoning_effort": reasoning,
            "embedding_base_url": embedding_base_url,
            "embedding_model": embedding_model,
            "supports_tool_list_change": supports_tool_list_change,
            "enabled": enabled,
            "is_default": is_default,
        }

    def _encrypted_key(
        self,
        payload: dict[str, Any],
        *,
        field: str,
        clear_field: str,
        existing_ciphertext: str | None,
    ) -> str | None:
        if bool(payload.get(clear_field)):
            return None
        if field not in payload or payload.get(field) is None:
            return existing_ciphertext
        raw = _clean(payload.get(field))
        if not raw:
            return existing_ciphertext
        return self.secret_box.encrypt(raw)

    def create_provider(self, payload: dict[str, Any]) -> dict[str, Any]:
        values = self._provider_values(payload)
        providers = self.repo.list_model_providers()
        if not providers:
            values["is_default"] = values["enabled"]
        values["api_key_ciphertext"] = self._encrypted_key(
            payload, field="api_key", clear_field="clear_api_key", existing_ciphertext=None
        )
        values["embedding_api_key_ciphertext"] = self._encrypted_key(
            payload,
            field="embedding_api_key",
            clear_field="clear_embedding_api_key",
            existing_ciphertext=None,
        )
        record = self.repo.create_model_provider(**values)
        return self.provider_dict(record)

    def update_provider(self, provider_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        existing = self.repo.get_model_provider(provider_id)
        if existing is None:
            raise SettingsNotFound("模型服务不存在")
        if payload.get("enabled") is False:
            payload = {**payload, "is_default": False}
        values = self._provider_values(payload, existing)
        values["api_key_ciphertext"] = self._encrypted_key(
            payload,
            field="api_key",
            clear_field="clear_api_key",
            existing_ciphertext=existing.api_key_ciphertext,
        )
        values["embedding_api_key_ciphertext"] = self._encrypted_key(
            payload,
            field="embedding_api_key",
            clear_field="clear_embedding_api_key",
            existing_ciphertext=existing.embedding_api_key_ciphertext,
        )
        if not values["enabled"] and existing.is_default:
            values["is_default"] = False
        record = self.repo.update_model_provider(provider_id, **values)
        if record is None:
            raise SettingsNotFound("模型服务不存在")
        legacy_changed = any(
            key in payload
            for key in (
                "model",
                "context_window",
                "max_output_tokens",
                "context_budget_tokens",
                "input_price_per_million",
                "output_price_per_million",
                "reasoning_effort",
            )
        )
        if legacy_changed:
            self._apply_provider_values_to_default_entry(record, values)
        self._ensure_default_provider()
        return self.provider_dict(self.repo.get_model_provider(provider_id) or record)

    def detect_provider_capabilities(self, provider_id: str) -> dict[str, Any]:
        provider = self.repo.get_model_provider(provider_id)
        if provider is None:
            raise SettingsNotFound("模型服务不存在")
        try:
            api_key = (
                self.secret_box.decrypt(provider.api_key_ciphertext)
                if provider.api_key_ciphertext
                else None
            )
        except SecretStoreError as exc:
            raise SettingsError(str(exc)) from exc
        entries = self._ensure_provider_model(provider)
        default_entry = next(
            (item for item in entries if item.is_default),
            entries[0] if entries else None,
        )
        model_id = default_entry.model_id if default_entry is not None else provider.model
        try:
            capabilities = self._capability_detector(
                base_url=provider.base_url,
                api_key=api_key,
                model=model_id,
            )
        except ModelMetadataError as exc:
            raise SettingsError(str(exc)) from exc
        context_window = int(capabilities["context_window"])
        current_budget = int(getattr(provider, "context_budget_tokens", 0) or 0)
        record = self.repo.update_model_provider(
            provider_id,
            context_window=context_window,
            max_output_tokens=int(capabilities["max_output_tokens"]),
            context_source="detected",
            context_budget_tokens=(
                min(current_budget, context_window) if current_budget else 0
            ),
        )
        if record is None:
            raise SettingsNotFound("模型服务不存在")
        if default_entry is not None:
            self.repo.update_provider_model(
                default_entry.id,
                context_window=context_window,
                max_output_tokens=int(capabilities["max_output_tokens"]),
                context_source="detected",
                context_budget_tokens=(
                    min(current_budget, context_window) if current_budget else 0
                ),
            )
        return self.provider_dict(record)

    def delete_provider(self, provider_id: str) -> bool:
        existing = self.repo.get_model_provider(provider_id)
        if existing is None:
            raise SettingsNotFound("模型服务不存在")
        deleted = self.repo.delete_model_provider(provider_id)
        self._ensure_default_provider()
        return deleted

    def set_default_provider(self, provider_id: str) -> dict[str, Any]:
        existing = self.repo.get_model_provider(provider_id)
        if existing is None:
            raise SettingsNotFound("模型服务不存在")
        if not existing.enabled:
            raise SettingsError("不能把已停用的模型服务设为默认")
        record = self.repo.update_model_provider(provider_id, is_default=True)
        if record is None:
            raise SettingsNotFound("模型服务不存在")
        return self.provider_dict(record)

    def _ensure_default_provider(self) -> None:
        providers = self.repo.list_model_providers()
        if any(provider.is_default and provider.enabled for provider in providers):
            return
        for provider in providers:
            if provider.enabled:
                self.repo.update_model_provider(provider.id, is_default=True)
                return

    def test_provider(self, provider_id: str) -> dict[str, Any]:
        provider = self.repo.get_model_provider(provider_id)
        if provider is None:
            raise SettingsNotFound("模型服务不存在")
        try:
            api_key = self.secret_box.decrypt(provider.api_key_ciphertext) or "not-needed"
        except SecretStoreError as exc:
            raise SettingsError(str(exc)) from exc

        result: dict[str, Any] = {"provider": provider.id, "chat": {}, "embedding": {}}
        entries = self._ensure_provider_model(provider)
        default_entry = next(
            (item for item in entries if item.is_default),
            entries[0] if entries else None,
        )
        client = OpenAI(
            base_url=provider.base_url,
            api_key=api_key,
            timeout=30.0,
            max_retries=0,
        )
        started_at = time.perf_counter()
        if default_entry is None:
            result["chat"] = {
                "ok": False,
                "latency_ms": 0,
                "error": "该连接还没有模型，请先在模型目录中添加",
            }
        elif str(getattr(default_entry, "protocol", "openai") or "openai") != "openai":
            result["chat"] = {
                "ok": False,
                "latency_ms": 0,
                "error": "Anthropic 协议适配将在下一阶段接入",
            }
        else:
            try:
                options: dict[str, Any] = {
                    "model": default_entry.model_id,
                    "messages": [{"role": "user", "content": "只回复 OK"}],
                    "temperature": 0,
                    "max_tokens": 64,
                }
                if (
                    getattr(default_entry, "reasoning_mode", "none") == "effort"
                    and default_entry.reasoning_effort
                ):
                    options["reasoning_effort"] = default_entry.reasoning_effort
                turn = create_model_turn(client, options)
                reply = (turn.content or "").strip()
                result["chat"] = {
                    "ok": True,
                    "latency_ms": int((time.perf_counter() - started_at) * 1000),
                    "reply": reply[:120],
                }
            except Exception as exc:
                result["chat"] = {
                    "ok": False,
                    "latency_ms": int((time.perf_counter() - started_at) * 1000),
                    "error": str(exc)[:300],
                }

        return result
