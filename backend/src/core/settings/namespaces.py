"""设置命名空间视图。

不改变现有 Settings 字段（避免行为漂移），只提供按归属读取的视图。
领域字段最终会迁移到各自包的设置分区。
"""

from __future__ import annotations

from typing import Any

CORE_SETTINGS_KEYS: tuple[str, ...] = (
    "model",
    "model_entry_id",
    "model_protocol",
    "base_url",
    "reasoning_effort",
    "supports_tool_list_change",
    "embedding_base_url",
    "embedding_model",
    "embedding_configured",
    "storage",
    "knowledge_scope",
    "knowledge_workspace_id",
    "default_max_iterations",
    "default_system_prompt",
    "approval_ttl_minutes",
    "context_max_tokens",
    "model_context_window",
    "model_max_output_tokens",
    "context_ref_retention_days",
    "context_ref_max_bytes",
    "run_max_total_tokens",
    "run_max_active_seconds",
    "run_max_tool_calls",
    "run_max_cost_usd",
    "model_input_price_per_million",
    "model_output_price_per_million",
)


def _view(settings: Any, keys: tuple[str, ...]) -> dict[str, Any]:
    values: dict[str, Any] = {}
    for key in keys:
        if settings is not None and hasattr(settings, key):
            values[key] = getattr(settings, key)
    return values


def core_settings(settings: Any) -> dict[str, Any]:
    return _view(settings, CORE_SETTINGS_KEYS)


def extension_settings(settings: Any, namespace: str) -> dict[str, Any]:
    from core.extensions.registry import extensions

    for extension in extensions():
        if extension.manifest.settings_namespace != namespace:
            continue
        return _view(settings, extension.settings_keys())
    return {}


def namespaced_settings(settings: Any) -> dict[str, dict[str, Any]]:
    from core.extensions.registry import extensions

    values = {"core": core_settings(settings)}
    for extension in extensions():
        namespace = extension.manifest.settings_namespace
        keys = extension.settings_keys()
        if namespace and keys:
            values[namespace] = _view(settings, keys)
    return values
