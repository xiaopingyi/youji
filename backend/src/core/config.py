from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
import os
from typing import Any

from dotenv import load_dotenv


def _normalize_no_proxy_env() -> None:
    """httpx 不接受带方括号的 IPv6 NO_PROXY（[::1] 会被当成端口 “:1]”）。

    macOS/部分 shell 默认导出 NO_PROXY=...,[::1],...，不清理会让 OpenAI 客户端
    在初始化阶段直接抛 Invalid port，表现为 worker 每条运行都失败。
    """
    for key in ("NO_PROXY", "no_proxy"):
        value = os.environ.get(key)
        if value and ("[" in value or "]" in value):
            os.environ[key] = value.replace("[", "").replace("]", "")


_normalize_no_proxy_env()


def load_settings_env() -> None:
    """桌面端通过 OPS_AGENT_ENV_FILE 指定用户目录下的配置文件。"""
    env_file = os.environ.get("OPS_AGENT_ENV_FILE", "").strip()
    load_dotenv(env_file or None)
    _normalize_no_proxy_env()


def optional_value(environ: Mapping[str, str], name: str) -> str | None:
    value = environ.get(name, "").strip()
    return value or None


def int_value(environ: Mapping[str, str], name: str, default: int) -> int:
    try:
        return int(environ.get(name, "").strip() or default)
    except ValueError:
        return default


def float_value(environ: Mapping[str, str], name: str, default: float) -> float:
    try:
        return float(environ.get(name, "").strip() or default)
    except ValueError:
        return default


def bool_value(environ: Mapping[str, str], name: str, default: bool = False) -> bool:
    value = environ.get(name, "").strip().lower()
    if not value:
        return default
    return value in {"1", "true", "yes", "on"}


def csv_values(
    environ: Mapping[str, str], name: str, default: tuple[str, ...]
) -> tuple[str, ...]:
    value = optional_value(environ, name)
    if value is None:
        return default
    items = tuple(item.strip() for item in value.split(",") if item.strip())
    return items or default


@dataclass(frozen=True)
class CoreSettings:
    """通用 Agent 内核配置：不包含服务器、SSH、命令策略等领域字段。"""

    openai_api_key: str | None = field(default=None, repr=False)
    anthropic_api_key: str | None = field(default=None, repr=False)
    gemini_api_key: str | None = field(default=None, repr=False)
    base_url: str | None = field(default=None)
    api_key: str | None = field(default=None, repr=False)
    model: str | None = field(default=None)
    model_entry_id: str | None = field(default=None)
    model_protocol: str = field(default="openai")
    supports_tool_list_change: bool = field(default=True)
    reasoning_effort: str | None = field(default=None)
    reasoning_budget_tokens: int = field(default=0)
    extra_body: dict[str, Any] = field(default_factory=dict)
    # None/True 表示按支持处理；False 时不向模型发送工具清单
    supports_tools: bool | None = field(default=True)
    # 主模型瞬态失败（429/5xx/超时）时的备用模型；留空表示不降级
    fallback_model: str | None = field(default=None)
    # 只读工具的最多尝试次数与退避基数（写操作永不自动重试）
    tool_retry_attempts: int = 2
    tool_retry_base_delay_seconds: float = 0.4
    database_url: str | None = field(default=None, repr=False)
    storage: str = "auto"
    embedding_base_url: str | None = field(default=None)
    embedding_api_key: str | None = field(default=None, repr=False)
    embedding_model: str = "qwen3-embedding:0.6b"
    embedding_configured: bool = False
    knowledge_scope: str = "public"
    knowledge_workspace_id: str | None = None
    default_max_iterations: int = 12
    default_system_prompt: str | None = None
    worker_concurrency: int = 8
    approval_ttl_minutes: int = 30
    context_max_tokens: int = 12000
    model_context_window: int = 128000
    model_max_output_tokens: int = 4096
    context_ref_retention_days: int = 30
    context_ref_max_bytes: int = 512 * 1024 * 1024
    run_max_total_tokens: int = 200000
    run_max_active_seconds: int = 900
    run_max_tool_calls: int = 30
    run_max_cost_usd: float = 0.0
    model_input_price_per_million: float = 0.0
    model_output_price_per_million: float = 0.0

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> CoreSettings:
        source = os.environ if environ is None else environ
        base_url = optional_value(source, "OPS_AGENT_BASE_URL")
        api_key = optional_value(source, "OPS_AGENT_API_KEY")
        return cls(
            openai_api_key=optional_value(source, "OPENAI_API_KEY"),
            anthropic_api_key=optional_value(source, "ANTHROPIC_API_KEY"),
            gemini_api_key=optional_value(source, "GEMINI_API_KEY"),
            base_url=base_url,
            api_key=api_key,
            model=optional_value(source, "OPS_AGENT_MODEL"),
            reasoning_effort=source.get("OPS_AGENT_REASONING_EFFORT", "").strip() or None,
            fallback_model=optional_value(source, "OPS_AGENT_FALLBACK_MODEL"),
            tool_retry_attempts=int_value(
                source, "OPS_AGENT_TOOL_RETRY_ATTEMPTS", 2
            ),
            tool_retry_base_delay_seconds=float_value(
                source, "OPS_AGENT_TOOL_RETRY_BASE_DELAY", 0.4
            ),
            database_url=optional_value(source, "OPS_AGENT_DATABASE_URL"),
            storage=(source.get("OPS_AGENT_STORAGE", "auto").strip().lower() or "auto"),
            embedding_base_url=optional_value(source, "OPS_AGENT_EMBEDDING_BASE_URL")
            or base_url,
            embedding_api_key=optional_value(source, "OPS_AGENT_EMBEDDING_API_KEY")
            or api_key,
            embedding_model=optional_value(source, "OPS_AGENT_EMBEDDING_MODEL")
            or "qwen3-embedding:0.6b",
            embedding_configured=bool(
                optional_value(source, "OPS_AGENT_EMBEDDING_MODEL")
                or optional_value(source, "OPS_AGENT_EMBEDDING_BASE_URL")
            ),
            knowledge_scope=optional_value(source, "OPS_AGENT_KNOWLEDGE_SCOPE")
            or "public",
            default_max_iterations=int_value(source, "OPS_AGENT_MAX_ITERATIONS", 12),
            default_system_prompt=optional_value(
                source, "OPS_AGENT_DEFAULT_SYSTEM_PROMPT"
            ),
            worker_concurrency=max(
                1, min(32, int_value(source, "OPS_AGENT_WORKER_CONCURRENCY", 8))
            ),
            approval_ttl_minutes=int_value(
                source, "OPS_AGENT_APPROVAL_TTL_MINUTES", 30
            ),
            context_max_tokens=int_value(
                source, "OPS_AGENT_CONTEXT_MAX_TOKENS", 12000
            ),
            model_context_window=int_value(
                source, "OPS_AGENT_MODEL_CONTEXT_WINDOW", 128000
            ),
            model_max_output_tokens=int_value(
                source, "OPS_AGENT_MAX_OUTPUT_TOKENS", 4096
            ),
            context_ref_retention_days=int_value(
                source, "OPS_AGENT_CONTEXT_REF_RETENTION_DAYS", 30
            ),
            context_ref_max_bytes=int_value(
                source, "OPS_AGENT_CONTEXT_REF_MAX_BYTES", 512 * 1024 * 1024
            ),
            run_max_total_tokens=int_value(
                source, "OPS_AGENT_RUN_MAX_TOTAL_TOKENS", 200000
            ),
            run_max_active_seconds=int_value(
                source, "OPS_AGENT_RUN_MAX_ACTIVE_SECONDS", 900
            ),
            run_max_tool_calls=int_value(
                source, "OPS_AGENT_RUN_MAX_TOOL_CALLS", 30
            ),
            run_max_cost_usd=float_value(
                source, "OPS_AGENT_RUN_MAX_COST_USD", 0.0
            ),
            model_input_price_per_million=float_value(
                source, "OPS_AGENT_INPUT_PRICE_PER_MILLION", 0.0
            ),
            model_output_price_per_million=float_value(
                source, "OPS_AGENT_OUTPUT_PRICE_PER_MILLION", 0.0
            ),
        )

    @property
    def configured_providers(self) -> tuple[str, ...]:
        providers = []
        if self.openai_api_key:
            providers.append("OpenAI")
        if self.anthropic_api_key:
            providers.append("Anthropic")
        if self.gemini_api_key:
            providers.append("Gemini")
        return tuple(providers)


# 兼容 core 内既有类型标注；领域字段请使用 ops_agent.config.Settings。
Settings = CoreSettings

__all__ = [
    "CoreSettings",
    "Settings",
    "csv_values",
    "float_value",
    "int_value",
    "load_settings_env",
    "optional_value",
]
