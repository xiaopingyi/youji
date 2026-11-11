"""全局默认值、运行解析与启动状态"""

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
from pydantic import ValidationError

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
from ops_agent.settings.file import (
    SettingsFileError,
    load_settings_document,
    settings_file_path,
)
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


def _extra_body_dict(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return dict(value)
    if isinstance(value, str) and value.strip():
        try:
            parsed = json.loads(value)
        except json.JSONDecodeError:
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return {}


def _app_version() -> str:
    try:
        from importlib.metadata import version

        return version("remote-ops-agent")
    except Exception:
        return "dev"


def _local_storage_facts() -> dict[str, Any]:
    """诊断页只展示路径与大小，不暴露任何密钥或连接串凭据。"""
    from core.storage import data_dir_path
    from sqlalchemy.engine import make_url

    path_root = data_dir_path()
    url = (
        os.environ.get("OPS_AGENT_DATABASE_URL", "").strip()
        or f"sqlite:///{path_root / 'ops-agent.db'}"
    )
    db_path: str | None = None
    db_size: int | None = None
    if url.startswith("sqlite"):
        raw = make_url(url).database
        if raw and raw != ":memory:":
            path = Path(raw).expanduser()
            db_path = str(path)
            for suffix in ("", "-wal", "-shm"):
                sidecar = Path(f"{path}{suffix}")
                if sidecar.exists():
                    db_size = (db_size or 0) + sidecar.stat().st_size
    return {
        "version": _app_version(),
        "data_dir": str(path_root),
        "database_path": db_path,
        "database_size_bytes": db_size,
    }


class RuntimeSettingsMixin:
    # ---------- defaults ----------

    def _app_settings(self, *, create: bool = True) -> Any:
        record = self.repo.get_app_settings()
        if record is None and create:
            record = self.repo.create_app_settings(
                default_max_iterations=12,
                default_knowledge_scope="public",
                default_system_prompt=None,
                approval_ttl_minutes=30,
                context_max_tokens=12000,
                context_ref_retention_days=30,
                run_max_total_tokens=200000,
                run_max_active_seconds=900,
                run_max_tool_calls=30,
                run_max_cost_usd=0.0,
            )
        return record

    # ---------- embedding（语义检索，可选） ----------

    def _secret_value(self, ref: str) -> str | None:
        ciphertext = self.repo.get_secret(ref)
        if not ciphertext:
            return None
        try:
            return self.secret_box.decrypt(ciphertext)
        except SecretStoreError:
            return None

    def _legacy_embedding(self) -> tuple[str | None, str | None, str | None]:
        """旧版按连接的嵌入配置：优先默认连接，否则取第一个配置了嵌入的连接。"""
        providers = list(self.repo.list_model_providers())
        configured = [
            item for item in providers if getattr(item, "embedding_model", None)
        ]
        if not configured:
            return None, None, None
        provider = next(
            (item for item in configured if getattr(item, "is_default", False)),
            configured[0],
        )
        return (
            provider.embedding_base_url or provider.base_url,
            provider.embedding_model,
            self._secret_value(
                f"secret://model/{provider.id}/embeddingApiKey"
            ),
        )

    def get_embedding_settings(self) -> dict[str, Any]:
        record = self._app_settings(create=False)
        enabled = bool(getattr(record, "embedding_enabled", False)) if record else False
        base_url = getattr(record, "embedding_base_url", None) if record else None
        model = getattr(record, "embedding_model", None) if record else None
        key_value = self._secret_value("secret://embedding/default/apiKey")
        legacy = False
        if not model and not base_url:
            legacy_base, legacy_model, legacy_key = self._legacy_embedding()
            if legacy_model:
                base_url, model, key_value = legacy_base, legacy_model, legacy_key
                enabled, legacy = True, True
        return {
            "enabled": enabled,
            "base_url": base_url,
            "model": model,
            "has_api_key": bool(key_value),
            "legacy": legacy,
            "configured": bool(enabled and base_url and model),
        }

    def update_embedding_settings(self, payload: dict[str, Any]) -> dict[str, Any]:
        existing = self._app_settings()
        enabled = bool(
            payload.get("enabled", getattr(existing, "embedding_enabled", False))
        )
        legacy_base, legacy_model, legacy_key = self._legacy_embedding()
        base_url = _normalize_optional_url(
            payload.get(
                "base_url",
                getattr(existing, "embedding_base_url", None) or legacy_base,
            ),
            field="嵌入地址",
        )
        model = _clean(
            payload.get("model", getattr(existing, "embedding_model", None) or legacy_model)
        ) or None
        if enabled and (not base_url or not model):
            raise SettingsError("启用语义检索需要填写嵌入地址和嵌入模型")
        key_value = self._secret_value(
            "secret://embedding/default/apiKey"
        ) or legacy_key
        raw_key = _clean(payload.get("api_key"))
        clear_key = bool(payload.get("clear_api_key"))
        secrets: dict[str, str] = {}
        ref = "secret://embedding/default/apiKey"
        if raw_key:
            secrets[ref] = raw_key
        elif not clear_key and key_value:
            secrets[ref] = key_value

        def transform(document):
            embedding = document.runtime.embedding
            embedding.enabled = enabled
            embedding.base_url = base_url
            embedding.model = model
            if clear_key:
                embedding.api_key = None
            elif raw_key or secrets:
                embedding.api_key = ref
            return document

        self._config().mutate(transform, secret_values=secrets)
        return self.get_embedding_settings()

    def test_embedding_settings(self, payload: dict[str, Any]) -> dict[str, Any]:
        from types import SimpleNamespace

        from openai import OpenAI

        from core.embedding import EMBEDDING_DIM, EmbeddingClient, EmbeddingError

        current = self.get_embedding_settings()
        base_url = _clean(payload.get("base_url")) or current["base_url"]
        model = _clean(payload.get("model")) or current["model"]
        if not base_url or not model:
            raise SettingsError("请先填写嵌入地址和嵌入模型")
        api_key = _clean(payload.get("api_key"))
        if not api_key:
            api_key = self._secret_value(
                "secret://embedding/default/apiKey"
            )
            if not api_key:
                _, _, api_key = self._legacy_embedding()
            if not api_key:
                provider = self.repo.get_default_model_provider()
                if provider is not None:
                    api_key = self._secret_value(
                        f"secret://model/{provider.id}/apiKey"
                    )
        settings = SimpleNamespace(
            embedding_base_url=base_url,
            embedding_model=model,
            embedding_api_key=api_key,
        )
        client = EmbeddingClient(
            OpenAI(base_url=base_url, api_key=api_key or "not-needed"),
            settings,
        )
        try:
            vectors = client.embed(["连接测试"], timeout_seconds=15, attempts=1)
        except EmbeddingError as exc:
            return {"ok": False, "error": str(exc)[:300]}
        return {
            "ok": True,
            "dimension": len(vectors[0]) if vectors else 0,
            "expected_dimension": EMBEDDING_DIM,
            "warning": (
                None
                if vectors and len(vectors[0]) == EMBEDDING_DIM
                else f"维度 {len(vectors[0])} 与当前索引的 {EMBEDDING_DIM} 不一致，已有向量需要重建"
            ),
        }

    def get_defaults(self) -> dict[str, Any]:
        record = self._app_settings(create=False)
        default_provider = self.repo.get_default_model_provider()
        return {
            "default_provider_id": default_provider.id if default_provider else None,
            "default_max_iterations": record.default_max_iterations if record else 12,
            "default_knowledge_scope": record.default_knowledge_scope if record else "public",
            "default_system_prompt": record.default_system_prompt if record else None,
            "approval_ttl_minutes": record.approval_ttl_minutes if record else 30,
            "context_max_tokens": record.context_max_tokens if record else 12000,
            "context_ref_retention_days": int(
                getattr(record, "context_ref_retention_days", 30) or 30
            )
            if record
            else 30,
            "run_max_total_tokens": int(
                getattr(record, "run_max_total_tokens", 200000)
            )
            if record
            else 200000,
            "run_max_active_seconds": int(
                getattr(record, "run_max_active_seconds", 900) or 900
            )
            if record
            else 900,
            "run_max_tool_calls": int(
                getattr(record, "run_max_tool_calls", 30) or 30
            )
            if record
            else 30,
            "run_max_cost_usd": float(
                getattr(record, "run_max_cost_usd", 0.0) or 0.0
            )
            if record
            else 0.0,
            "updated_at": _iso(record.updated_at) if record else None,
        }

    def update_defaults(self, payload: dict[str, Any]) -> dict[str, Any]:
        existing = self._app_settings()
        try:
            max_iterations = int(
                payload.get("default_max_iterations", existing.default_max_iterations)
            )
            ttl = int(payload.get("approval_ttl_minutes", existing.approval_ttl_minutes))
            context_max_tokens = int(
                payload.get("context_max_tokens", existing.context_max_tokens)
            )
            context_ref_retention_days = int(
                payload.get(
                    "context_ref_retention_days",
                    getattr(existing, "context_ref_retention_days", 30) or 30,
                )
            )
            run_max_total_tokens = int(
                payload.get(
                    "run_max_total_tokens",
                    getattr(existing, "run_max_total_tokens", 200000),
                )
            )
            run_max_active_seconds = int(
                payload.get(
                    "run_max_active_seconds",
                    getattr(existing, "run_max_active_seconds", 900) or 900,
                )
            )
            run_max_tool_calls = int(
                payload.get(
                    "run_max_tool_calls",
                    getattr(existing, "run_max_tool_calls", 30) or 30,
                )
            )
            run_max_cost_usd = float(
                payload.get(
                    "run_max_cost_usd",
                    getattr(existing, "run_max_cost_usd", 0.0) or 0.0,
                )
            )
        except (TypeError, ValueError) as exc:
            raise SettingsError("轮数、审批有效期、上下文预算、保留期和运行预算必须是数字") from exc
        if not 1 <= max_iterations <= 100:
            raise SettingsError("最大工具轮数必须在 1-100 之间")
        scope = _clean(payload.get("default_knowledge_scope", existing.default_knowledge_scope))
        if scope not in _KNOWLEDGE_SCOPES:
            raise SettingsError("知识范围只能是 public 或 restricted")
        if not 1 <= ttl <= 1440:
            raise SettingsError("审批有效期必须在 1-1440 分钟之间")
        if not 1000 <= context_max_tokens <= 2_000_000:
            raise SettingsError("上下文预算必须在 1000-2000000 tokens 之间")
        if not 1 <= context_ref_retention_days <= 3650:
            raise SettingsError("工具结果保留期必须在 1-3650 天之间")
        if run_max_total_tokens != 0 and not 1000 <= run_max_total_tokens <= 10_000_000:
            raise SettingsError(
                "单次运行 token 预算必须为 0（不限制）或 1000-10000000"
            )
        if not 10 <= run_max_active_seconds <= 86400:
            raise SettingsError("单次运行时长预算必须在 10-86400 秒之间")
        if not 1 <= run_max_tool_calls <= 500:
            raise SettingsError("单次运行工具调用预算必须在 1-500 之间")
        if not 0 <= run_max_cost_usd <= 1000:
            raise SettingsError("单次运行费用预算必须在 0-1000 之间")
        if "default_system_prompt" in payload:
            system_prompt = _clean(payload.get("default_system_prompt")) or None
        else:
            system_prompt = existing.default_system_prompt
        if system_prompt and len(system_prompt) > 20000:
            raise SettingsError("默认系统提示词不能超过 20000 字符")

        def transform(document):
            runtime = document.runtime
            runtime.max_iterations = max_iterations
            runtime.system_prompt = system_prompt
            runtime.context_max_tokens = context_max_tokens
            runtime.run_limits.total_tokens = run_max_total_tokens
            runtime.run_limits.active_seconds = run_max_active_seconds
            runtime.run_limits.tool_calls = run_max_tool_calls
            runtime.run_limits.cost_usd = run_max_cost_usd
            runtime.retention.context_ref_days = context_ref_retention_days
            document.knowledge.scope = scope
            document.policies.approval_ttl_minutes = ttl
            return document

        self._config().mutate(transform)
        provider_id = payload.get("default_provider_id")
        if provider_id:
            self.set_default_provider(str(provider_id))
        return self.get_defaults()

    def get_local_settings(self) -> dict[str, Any]:
        document = self._config().current_document()
        return document.local.model_dump()

    def update_local_settings(self, payload: dict[str, Any]) -> dict[str, Any]:
        from ops_agent.settings.file import LocalConfig

        try:
            config = LocalConfig.model_validate(payload)
        except ValidationError as exc:
            first = exc.errors()[0]
            raise SettingsError(str(first.get("msg") or "本地资源配置不合法")) from exc
        for root in config.roots:
            path = Path(root.path).expanduser()
            if not path.is_absolute():
                raise SettingsError("本地根目录必须是绝对路径")
            if not path.exists() or not path.is_dir():
                raise SettingsError(f"本地根目录不存在或不是文件夹：{root.path}")
            root.path = str(path.resolve())

        def transform(document):
            document.local = config
            return document

        self._config().mutate(transform)
        return self.get_local_settings()

    # ---------- runtime ----------

    def resolve_runtime_settings(
        self,
        base: Settings,
        *,
        provider_id: str | None = None,
        model_entry_id: str | None = None,
    ) -> Settings:
        app_settings = self.repo.get_app_settings()
        providers = self.repo.list_model_providers()
        provider = None
        entry = None
        if model_entry_id:
            entry = self.repo.get_provider_model(model_entry_id)
            if entry is None:
                raise ConfigurationError("所选模型不存在，请重新选择模型")
            if not entry.enabled:
                raise ConfigurationError(
                    f"所选模型 {entry.model_id} 已停用，请重新选择模型"
                )
            provider = next(
                (item for item in providers if item.id == entry.provider_id), None
            )
            if provider is None or not provider.enabled:
                raise ConfigurationError("所选模型所属的连接不可用，请检查模型配置")
        else:
            candidates = [item for item in providers if item.enabled]
            if provider_id:
                provider = next(
                    (item for item in candidates if item.id == provider_id), None
                )
                if provider is None:
                    raise ConfigurationError("所选模型服务不可用，请在设置中检查模型配置")
            else:
                for candidate in sorted(
                    candidates, key=lambda item: not item.is_default
                ):
                    available = [
                        item
                        for item in self._ensure_provider_model(candidate)
                        if item.enabled
                    ]
                    if available:
                        provider = candidate
                        entry = next(
                            (item for item in available if item.is_default),
                            available[0],
                        )
                        break
                if provider is None:
                    raise ConfigurationError(
                        "未配置可用模型，请先在设置中添加模型服务并添加模型"
                    )
            if provider is not None and entry is None:
                available = [
                    item
                    for item in self._ensure_provider_model(provider)
                    if item.enabled
                ]
                entry = next(
                    (item for item in available if item.is_default),
                    available[0] if available else None,
                )
                if entry is None:
                    raise ConfigurationError(
                        "所选模型服务没有可用模型，请先在模型目录中添加模型"
                    )
        if provider is None or not provider.base_url:
            raise ConfigurationError("未配置模型服务，请先在设置中添加并设为默认")
        entry_protocol = str(
            getattr(entry, "protocol", None)
            or getattr(provider, "protocol", "openai")
            or "openai"
        )
        api_key = (
            self._secret_value(f"secret://model/{provider.id}/apiKey")
            or base.api_key
        )
        embedding_api_key = (
            self._secret_value(
                f"secret://model/{provider.id}/embeddingApiKey"
            )
            or api_key
        )

        context_budget = int(
            getattr(entry, "context_budget_tokens", 0)
            or (
                getattr(app_settings, "context_max_tokens", 12000)
                if app_settings is not None
                else base.context_max_tokens
            )
            or 12000
        )
        context_budget = max(
            1000, min(context_budget, int(entry.context_window))
        )
        app_embedding_enabled = bool(
            getattr(app_settings, "embedding_enabled", False)
        )
        embedding_url = getattr(app_settings, "embedding_base_url", None)
        embedding_name = getattr(app_settings, "embedding_model", None)
        resolved_embedding_key = self._secret_value(
            "secret://embedding/default/apiKey"
        )
        if not embedding_url and not embedding_name:
            legacy_url, legacy_model, legacy_key = self._legacy_embedding()
            if legacy_model:
                embedding_url = legacy_url
                embedding_name = legacy_model
                resolved_embedding_key = legacy_key
                app_embedding_enabled = True
        resolved_embedding_key = resolved_embedding_key or api_key
        if not (app_embedding_enabled and embedding_url and embedding_name):
            embedding_url, embedding_name, resolved_embedding_key = None, "", None

        overrides: dict[str, Any] = {
            "base_url": provider.base_url,
            "api_key": api_key,
            "model": entry.model_id,
            "model_entry_id": entry.id,
            "model_protocol": entry_protocol,
            "supports_tool_list_change": bool(
                getattr(provider, "supports_tool_list_change", True)
            ),
            "model_context_window": int(entry.context_window),
            "model_max_output_tokens": int(entry.max_output_tokens),
            "model_input_price_per_million": float(
                getattr(entry, "input_price_per_million", 0.0) or 0.0
            ),
            "model_output_price_per_million": float(
                getattr(entry, "output_price_per_million", 0.0) or 0.0
            ),
            "reasoning_effort": (
                entry.reasoning_effort
                if getattr(entry, "reasoning_mode", "none") == "effort"
                else None
            ),
            "reasoning_budget_tokens": (
                int(getattr(entry, "reasoning_budget_tokens", 0) or 0)
                if getattr(entry, "reasoning_mode", "none") == "budget"
                else 0
            ),
            "extra_body": _extra_body_dict(
                getattr(entry, "extra_body", None)
                or getattr(entry, "extra_body_json", None)
            ),
            "supports_tools": getattr(entry, "supports_tools", True),
            "embedding_base_url": embedding_url,
            "embedding_api_key": resolved_embedding_key,
            "embedding_model": embedding_name or "",
            "embedding_configured": bool(embedding_url and embedding_name),
            "context_max_tokens": context_budget,
        }
        if app_settings is not None:
            overrides.update(
                {
                    "knowledge_scope": app_settings.default_knowledge_scope,
                    "default_max_iterations": app_settings.default_max_iterations,
                    "default_system_prompt": app_settings.default_system_prompt,
                    "approval_ttl_minutes": app_settings.approval_ttl_minutes,
                    "context_ref_retention_days": int(
                        getattr(app_settings, "context_ref_retention_days", 30) or 30
                    ),
                    "run_max_total_tokens": int(
                        getattr(app_settings, "run_max_total_tokens", 200000)
                    ),
                    "run_max_active_seconds": int(
                        getattr(app_settings, "run_max_active_seconds", 900) or 900
                    ),
                    "run_max_tool_calls": int(
                        getattr(app_settings, "run_max_tool_calls", 30) or 30
                    ),
                    "run_max_cost_usd": float(
                        getattr(app_settings, "run_max_cost_usd", 0.0) or 0.0
                    ),
                }
            )

        overrides_loader = getattr(self.repo, "get_runtime_overrides", None)
        if callable(overrides_loader):
            extra = overrides_loader() or {}
            roots = extra.get("allowed_roots")
            if isinstance(roots, list) and roots:
                overrides["command_allowed_roots"] = tuple(
                    str(item) for item in roots
                )
            retention = extra.get("retention") or {}
            if isinstance(retention, dict):
                for source, target in (
                    ("evidence_days", "evidence_retention_days"),
                    ("event_days", "ops_event_retention_days"),
                    ("run_event_days", "run_event_retention_days"),
                    ("wiki_versions", "wiki_version_retention_versions"),
                    ("wiki_version_days", "wiki_version_retention_days"),
                ):
                    if retention.get(source) is not None:
                        overrides[target] = int(retention[source])
            monitoring = extra.get("monitoring") or {}
            if isinstance(monitoring, dict):
                for source, target in (
                    ("enabled", "monitoring_enabled"),
                    ("interval_seconds", "monitoring_interval_seconds"),
                    ("timeout_seconds", "monitoring_timeout_seconds"),
                    (
                        "notification_cooldown_minutes",
                        "monitoring_notification_cooldown_minutes",
                    ),
                    ("auto_investigate", "monitoring_auto_investigate"),
                    (
                        "auto_investigate_cooldown_minutes",
                        "monitoring_auto_investigate_cooldown_minutes",
                    ),
                    (
                        "raw_retention_hours",
                        "monitoring_raw_retention_hours",
                    ),
                    (
                        "hourly_retention_days",
                        "monitoring_hourly_retention_days",
                    ),
                    (
                        "daily_retention_days",
                        "monitoring_daily_retention_days",
                    ),
                ):
                    if monitoring.get(source) is not None:
                        overrides[target] = monitoring[source]
            backup = extra.get("backup") or {}
            if isinstance(backup, dict):
                if backup.get("auto_cleanup") is not None:
                    overrides["backup_auto_cleanup"] = bool(
                        backup["auto_cleanup"]
                    )
                if backup.get("auto_cleanup_interval_hours") is not None:
                    overrides["backup_auto_cleanup_interval_hours"] = int(
                        backup["auto_cleanup_interval_hours"]
                    )
            workspace_id = extra.get("knowledge_workspace_id")
            if workspace_id:
                overrides["knowledge_workspace_id"] = str(workspace_id)
            local = extra.get("local")
            if isinstance(local, dict):
                overrides["local_enabled"] = bool(
                    local.get("enabled", True)
                )
                overrides["local_mode"] = str(local.get("mode") or "ask")
                roots = local.get("roots")
                if isinstance(roots, list):
                    overrides["local_roots"] = tuple(
                        item for item in roots if isinstance(item, dict)
                    )
                rules = local.get("rules")
                if isinstance(rules, list):
                    overrides["local_rules"] = tuple(
                        item for item in rules if isinstance(item, dict)
                    )
                sensitive = local.get("sensitive_paths")
                if isinstance(sensitive, list) and sensitive:
                    overrides["local_sensitive_paths"] = tuple(
                        str(item) for item in sensitive
                    )
                limits = local.get("limits")
                if isinstance(limits, dict):
                    if limits.get("read_max_bytes") is not None:
                        overrides["local_read_max_bytes"] = int(
                            limits["read_max_bytes"]
                        )
                    if limits.get("write_max_bytes") is not None:
                        overrides["local_write_max_bytes"] = int(
                            limits["write_max_bytes"]
                        )
                    if limits.get("upload_max_bytes") is not None:
                        overrides["local_upload_max_bytes"] = int(
                            limits["upload_max_bytes"]
                        )

        pairs = self._resolved_targets()
        servers = [target for record, target in pairs if record.enabled]
        overrides["server_targets"] = tuple(servers)
        overrides["target_hosts"] = tuple(
            server.alias for server in servers if not server.jump_only
        )
        return dataclasses.replace(base, **overrides)

    # ---------- bootstrap / status ----------

    def seed_from_env(self, base: Settings) -> dict[str, int]:
        created = {"providers": 0, "servers": 0, "defaults": 0}
        config_ready = True
        path = settings_file_path()
        if path.exists():
            try:
                load_settings_document(path)
            except SettingsFileError:
                config_ready = False
                logger.warning("settings.json 不可用，跳过依赖配置文件的播种")
        # 先落运行时默认值：模型连接写 settings.json 时会把当前运行时配置一起导出。
        if self.repo.get_app_settings() is None:
            self.repo.create_app_settings(
                default_max_iterations=base.default_max_iterations,
                default_knowledge_scope=base.knowledge_scope,
                default_system_prompt=base.default_system_prompt,
                approval_ttl_minutes=base.approval_ttl_minutes,
                context_max_tokens=base.context_max_tokens,
                context_ref_retention_days=base.context_ref_retention_days,
                run_max_total_tokens=base.run_max_total_tokens,
                run_max_active_seconds=base.run_max_active_seconds,
                run_max_tool_calls=base.run_max_tool_calls,
                run_max_cost_usd=base.run_max_cost_usd,
            )
            created["defaults"] = 1
        providers = self.repo.list_model_providers()
        if config_ready and not providers and base.base_url and base.model:
            self.create_provider(
                {
                    "name": "默认模型服务",
                    "base_url": base.base_url,
                    "api_key": base.api_key,
                    "model": base.model,
                    "reasoning_effort": base.reasoning_effort,
                    "embedding_base_url": base.embedding_base_url
                    if base.embedding_configured
                    else None,
                    "embedding_api_key": base.embedding_api_key
                    if base.embedding_configured
                    else None,
                    "embedding_model": base.embedding_model
                    if base.embedding_configured
                    else None,
                    "input_price_per_million": base.model_input_price_per_million,
                    "output_price_per_million": base.model_output_price_per_million,
                    "is_default": True,
                    "enabled": True,
                }
            )
            created["providers"] = 1
        if not self.repo.list_server_targets():
            for alias in base.target_hosts:
                self.repo.create_server_target(
                    alias=alias,
                    name=alias,
                    description="从环境变量初始化",
                    address=None,
                    ssh_user=None,
                    ssh_port=22,
                    identity_file=None,
                    auth_method="agent",
                    password_ciphertext=None,
                    restartable_services=list(base.restartable_services),
                    enabled=True,
                )
                created["servers"] += 1
        if config_ready:
            try:
                self._ensure_default_provider()
            except SettingsFileError:
                logger.warning("settings.json 不可用，跳过默认模型修复")
        return created

    def get_status(self) -> dict[str, Any]:
        providers = self.repo.list_model_providers()
        provider = next(
            (item for item in providers if item.is_default and item.enabled), None
        ) or next((item for item in providers if item.enabled), None)
        servers = [
            record
            for record in self.repo.list_server_targets()
            if record.enabled and not getattr(record, "jump_only", False)
        ]
        app_settings = self.repo.get_app_settings()
        return {
            "needs_setup": not self._model_configured(provider) or not servers,
            "model_configured": self._model_configured(provider),
            "server_count": len(servers),
            "database": getattr(self.repo, "dialect", "unknown"),
            "config_source": "database" if app_settings is not None else "env",
            "default_provider_name": provider.name if provider else None,
            "default_model": provider.model if provider else None,
            "servers": [record.alias for record in servers],
            **_local_storage_facts(),
        }

    @staticmethod
    def _model_configured(provider: Any) -> bool:
        return bool(provider and provider.enabled and provider.base_url and provider.model)
