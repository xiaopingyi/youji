"""配置文档的领域变换：把设置服务的字段映射到 settings.json 结构。"""

from __future__ import annotations

import json
from typing import Any

from ops_agent.settings.file import (
    CatalogModelConfig,
    DefaultModelConfig,
    EmbeddingConfig,
    ModelProviderConfig,
    SettingsDocument,
)


def _extra_body(value: Any) -> dict[str, Any] | None:
    if value is None:
        return None
    if isinstance(value, dict):
        return dict(value)
    try:
        parsed = json.loads(str(value))
    except (TypeError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def catalog_from_values(
    values: dict[str, Any], model_id: str, *, is_default: bool = False
) -> CatalogModelConfig:
    reasoning_effort = values.get("reasoning_effort") or None
    return CatalogModelConfig(
        id=model_id,
        display_name=values.get("display_name") or model_id,
        context_window=int(values.get("context_window") or 32768),
        max_output_tokens=int(values.get("max_output_tokens") or 4096),
        context_budget_tokens=int(values.get("context_budget_tokens") or 0),
        context_source=str(values.get("context_source") or "default"),
        input_price_per_million=float(
            values.get("input_price_per_million") or 0.0
        ),
        output_price_per_million=float(
            values.get("output_price_per_million") or 0.0
        ),
        reasoning_mode=str(
            values.get("reasoning_mode")
            or ("effort" if reasoning_effort else "none")
        ),
        reasoning_effort=reasoning_effort,
        reasoning_budget_tokens=int(values.get("reasoning_budget_tokens") or 0),
        supports_tools=values.get("supports_tools"),
        enabled=bool(values.get("enabled", True)),
        is_default=is_default,
        extra_body=_extra_body(values.get("extra_body_json")),
    )


def apply_catalog_values(entry: CatalogModelConfig, values: dict[str, Any]) -> None:
    model_id = str(values.get("model_id") or entry.id)
    entry.id = model_id
    entry.display_name = str(values.get("display_name") or model_id)
    entry.context_window = int(values.get("context_window") or entry.context_window)
    entry.max_output_tokens = int(
        values.get("max_output_tokens") or entry.max_output_tokens
    )
    entry.context_budget_tokens = int(values.get("context_budget_tokens") or 0)
    entry.context_source = str(values.get("context_source") or entry.context_source)
    entry.input_price_per_million = float(
        values.get("input_price_per_million") or 0.0
    )
    entry.output_price_per_million = float(
        values.get("output_price_per_million") or 0.0
    )
    entry.reasoning_mode = str(
        values.get("reasoning_mode") or entry.reasoning_mode or "none"
    )
    entry.reasoning_effort = values.get("reasoning_effort") or None
    entry.reasoning_budget_tokens = int(
        values.get("reasoning_budget_tokens") or 0
    )
    entry.supports_tools = values.get("supports_tools", entry.supports_tools)
    entry.enabled = bool(values.get("enabled", entry.enabled))
    entry.extra_body = _extra_body(values.get("extra_body_json"))


def find_provider(
    document: SettingsDocument, provider_id: str
) -> ModelProviderConfig | None:
    return next(
        (item for item in document.models.providers if item.id == provider_id),
        None,
    )


def default_entry(provider: ModelProviderConfig) -> CatalogModelConfig | None:
    return next(
        (item for item in provider.models if item.is_default),
        provider.models[0] if provider.models else None,
    )


def apply_legacy_values(
    provider: ModelProviderConfig, values: dict[str, Any]
) -> None:
    """把连接级（旧版单模型）字段写到默认模型条目。"""

    model_id = str(values.get("model") or "").strip()
    entry = default_entry(provider)
    if entry is None:
        if not model_id:
            return
        provider.models.append(
            catalog_from_values(values, model_id, is_default=True)
        )
        return
    new_id = model_id or entry.id
    if new_id != entry.id and any(item.id == new_id for item in provider.models):
        raise ValueError(f"模型 {new_id} 已存在于该连接")
    old_id = entry.id
    entry.id = new_id
    if not entry.display_name or entry.display_name == old_id:
        entry.display_name = new_id
    entry.context_window = int(values.get("context_window") or entry.context_window)
    entry.max_output_tokens = int(
        values.get("max_output_tokens") or entry.max_output_tokens
    )
    entry.context_budget_tokens = int(values.get("context_budget_tokens") or 0)
    entry.context_source = str(values.get("context_source") or entry.context_source)
    entry.input_price_per_million = float(
        values.get("input_price_per_million") or 0.0
    )
    entry.output_price_per_million = float(
        values.get("output_price_per_million") or 0.0
    )
    reasoning_effort = values.get("reasoning_effort") or None
    entry.reasoning_effort = reasoning_effort
    entry.reasoning_mode = (
        "effort" if reasoning_effort else entry.reasoning_mode
    )


def set_default(
    document: SettingsDocument,
    provider_id: str,
    model_id: str | None,
) -> None:
    provider = find_provider(document, provider_id)
    if provider is None:
        return
    entry = None
    if model_id:
        entry = next((item for item in provider.models if item.id == model_id), None)
    entry = entry or default_entry(provider)
    for item in provider.models:
        item.is_default = entry is not None and item.id == entry.id
    document.models.default = DefaultModelConfig(
        provider_id=provider_id,
        model_id=entry.id if entry is not None else None,
    )


def ensure_default(document: SettingsDocument) -> None:
    current = document.models.default
    if current and current.provider_id:
        provider = find_provider(document, current.provider_id)
        if provider is not None and provider.enabled:
            entry = (
                next(
                    (
                        item
                        for item in provider.models
                        if item.id == current.model_id
                    ),
                    None,
                )
                if current.model_id
                else None
            )
            entry = entry or next(
                (item for item in provider.models if item.is_default and item.enabled),
                next((item for item in provider.models if item.enabled), None),
            )
            if entry is not None:
                set_default(document, provider.id, entry.id)
                return
    for provider in document.models.providers:
        if not provider.enabled:
            continue
        entry = next(
            (item for item in provider.models if item.is_default and item.enabled),
            next((item for item in provider.models if item.enabled), None),
        )
        if entry is not None:
            set_default(document, provider.id, entry.id)
            return
    document.models.default = None


def provider_config(
    provider_id: str,
    values: dict[str, Any],
    *,
    api_key: str | None,
    embedding: EmbeddingConfig | None,
    model_id: str | None,
) -> ModelProviderConfig:
    models = (
        [catalog_from_values(values, model_id, is_default=True)]
        if model_id
        else []
    )
    return ModelProviderConfig(
        id=provider_id,
        name=str(values.get("name") or ""),
        base_url=str(values.get("base_url") or ""),
        protocol=str(values.get("protocol") or "openai"),
        api_key=api_key,
        enabled=bool(values.get("enabled", True)),
        supports_tool_list_change=bool(
            values.get("supports_tool_list_change", True)
        ),
        embedding=embedding,
        models=models,
    )
