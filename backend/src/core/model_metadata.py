"""从 OpenAI 兼容端点读取模型元数据，避免让用户手填上下文窗口。"""

from __future__ import annotations

import re
from typing import Any

import httpx

DEFAULT_CONTEXT_WINDOW = 32768
DEFAULT_MAX_OUTPUT_TOKENS = 4096
MIN_CONTEXT_WINDOW = 1000
MAX_CONTEXT_WINDOW = 2_000_000
MIN_OUTPUT_TOKENS = 256
MAX_OUTPUT_TOKENS = 1_000_000

# 厂商 /models 不返回能力时使用的已知模型目录；只收录可核实的能力。
_KNOWN_MODEL_CAPABILITIES = (
    (
        re.compile(r"^deepseek-v4(?:\.1)?-(?:pro|flash)$", re.IGNORECASE),
        1_048_576,
        393_216,
    ),
)


def lookup_known_capabilities(model_id: str) -> dict[str, Any] | None:
    for pattern, context_window, max_output_tokens in _KNOWN_MODEL_CAPABILITIES:
        if pattern.match(str(model_id or "").strip()):
            return {
                "context_window": context_window,
                "max_output_tokens": max_output_tokens,
                "source": "known",
            }
    return None

_CONTEXT_KEYS = (
    "max_model_len",
    "context_window",
    "context_length",
    "max_context_length",
    "max_context_tokens",
    "max_input_tokens",
)
_OUTPUT_KEYS = (
    "max_output_tokens",
    "max_completion_tokens",
    "max_new_tokens",
    "max_tokens",
)


class ModelMetadataError(RuntimeError):
    pass


def candidate_base_urls(base_url: str) -> list[str]:
    raw = str(base_url or "").strip().rstrip("/")
    if not raw:
        return []
    candidates = [raw]
    if not raw.lower().endswith("/v1"):
        candidates.append(raw + "/v1")
    result: list[str] = []
    for item in candidates:
        if item not in result:
            result.append(item)
    return result


def _normalize_model_item(item: dict[str, Any]) -> dict[str, Any] | None:
    model_id = str(item.get("id") or "").strip()
    if not model_id:
        return None
    context, output = _extract_capabilities(item)
    source = "detected" if context is not None else "default"
    if context is None:
        known = lookup_known_capabilities(model_id)
        if known is not None:
            context = int(known["context_window"])
            output = int(known["max_output_tokens"])
            source = "known"
    if context is not None:
        context = max(MIN_CONTEXT_WINDOW, min(context, MAX_CONTEXT_WINDOW))
        if output is None:
            output = derive_max_output(context)
        output = max(MIN_OUTPUT_TOKENS, min(output, MAX_OUTPUT_TOKENS))
        if output >= context:
            output = derive_max_output(context)
    return {
        "id": model_id,
        "display_name": item.get("display_name")
        or item.get("name")
        or model_id,
        "owned_by": item.get("owned_by"),
        "supported_endpoint_types": item.get("supported_endpoint_types"),
        "context_window": context,
        "max_output_tokens": output,
        "context_source": source,
    }


def fetch_models(
    *,
    base_url: str,
    api_key: str | None,
    protocol: str = "openai",
    timeout: float = 12.0,
) -> dict[str, Any]:
    """尝试根地址与 /v1 地址，返回可用 Base URL 和规范化模型列表。"""
    normalized_protocol = str(protocol or "openai").lower()
    if normalized_protocol not in {"openai", "anthropic"}:
        raise ModelMetadataError(f"不支持的协议：{protocol}")
    candidates = candidate_base_urls(base_url)
    if not candidates:
        raise ModelMetadataError("Base URL 为空")
    headers = {"Accept": "application/json"}
    if api_key:
        if normalized_protocol == "anthropic":
            headers["x-api-key"] = api_key
        else:
            headers["Authorization"] = f"Bearer {api_key}"
    if normalized_protocol == "anthropic":
        headers["anthropic-version"] = "2023-06-01"
    errors: list[str] = []
    for candidate in candidates:
        url = candidate + "/models"
        try:
            response = httpx.get(
                url,
                headers=headers,
                timeout=timeout,
                follow_redirects=True,
            )
        except httpx.HTTPError as exc:
            errors.append(f"{url}: {exc}")
            continue
        if response.status_code in (401, 403):
            raise ModelMetadataError(
                f"认证失败（HTTP {response.status_code}），请检查 API Key"
            )
        if response.status_code >= 400:
            errors.append(f"{url}: HTTP {response.status_code}")
            continue
        try:
            data = response.json()
        except ValueError:
            errors.append(f"{url}: 返回了非 JSON 响应")
            continue
        items = data.get("data") if isinstance(data, dict) else data
        if not isinstance(items, list):
            errors.append(f"{url}: 不支持的模型列表格式")
            continue
        models: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in items:
            if not isinstance(item, dict):
                continue
            normalized = _normalize_model_item(item)
            if normalized is None or normalized["id"] in seen:
                continue
            seen.add(normalized["id"])
            models.append(normalized)
        if not models:
            errors.append(f"{url}: 没有可用模型")
            continue
        return {"base_url": candidate, "models": models}
    detail = "；".join(errors[-3:]) if errors else "没有可用的模型列表端点"
    raise ModelMetadataError(f"获取模型列表失败：{detail}")


def _as_positive_int(value: Any) -> int | None:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def _pick_int(item: dict[str, Any], keys: tuple[str, ...]) -> int | None:
    containers = [
        item,
        item.get("metadata"),
        item.get("limits"),
        item.get("capabilities"),
    ]
    for container in containers:
        if not isinstance(container, dict):
            continue
        for key in keys:
            value = _as_positive_int(container.get(key))
            if value is not None:
                return value
    return None


def _extract_capabilities(item: dict[str, Any]) -> tuple[int | None, int | None]:
    return _pick_int(item, _CONTEXT_KEYS), _pick_int(item, _OUTPUT_KEYS)


def _match_model(items: list[dict[str, Any]], model: str) -> dict[str, Any] | None:
    target = model.strip().lower()
    if not target:
        return None
    for item in items:
        if str(item.get("id") or "").strip().lower() == target:
            return item
    for item in items:
        candidate = str(item.get("id") or "").strip().lower()
        if candidate and (candidate.endswith("/" + target) or candidate.endswith(target)):
            return item
    if len(items) == 1 and str(items[0].get("id") or "").strip():
        return items[0]
    return None


def derive_max_output(context_window: int) -> int:
    return max(MIN_OUTPUT_TOKENS, min(8192, max(1024, context_window // 8)))


def detect_model_capabilities(
    *,
    base_url: str,
    api_key: str | None,
    model: str,
    timeout: float = 8.0,
) -> dict[str, Any]:
    """读取 /models 元数据；找不到时抛错，由调用方决定是否保留旧值。"""
    url = str(base_url or "").rstrip("/") + "/models"
    headers = {}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    try:
        response = httpx.get(
            url,
            headers=headers,
            timeout=timeout,
            follow_redirects=True,
        )
    except httpx.HTTPError as exc:
        raise ModelMetadataError(f"读取模型元数据失败：{exc}") from exc
    if response.status_code >= 400:
        raise ModelMetadataError(
            f"模型服务 /models 返回 HTTP {response.status_code}"
        )
    try:
        data = response.json()
    except ValueError as exc:
        raise ModelMetadataError("模型服务 /models 返回了非 JSON 响应") from exc
    items = data.get("data") if isinstance(data, dict) else data
    if not isinstance(items, list):
        raise ModelMetadataError("模型服务 /models 响应格式不支持")
    normalized = [item for item in items if isinstance(item, dict)]
    matched = _match_model(normalized, model)
    if matched is None:
        raise ModelMetadataError(f"模型列表中没有找到 {model}")
    context, output = _extract_capabilities(matched)
    if context is None:
        raise ModelMetadataError(
            f"模型 {model} 的元数据没有提供上下文窗口（max_model_len 等字段）"
        )
    context = max(MIN_CONTEXT_WINDOW, min(context, MAX_CONTEXT_WINDOW))
    if output is None:
        output = derive_max_output(context)
    output = max(MIN_OUTPUT_TOKENS, min(output, MAX_OUTPUT_TOKENS))
    if output >= context:
        output = derive_max_output(context)
    return {
        "model_id": str(matched.get("id") or model),
        "context_window": context,
        "max_output_tokens": output,
        "source": "detected",
    }
