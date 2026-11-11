"""settings.json：用户配置的唯一人工入口。

约定：

- 文件里不落明文密钥，只写 ``secret://<scope>/<id>/<field>`` 或 ``env:VAR``；
- 写入必须原子替换（临时文件 + fsync + os.replace），权限 0600；
- 本模块只负责契约、导出与读写，运行时仍读取数据库投影。
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator
from pydantic.alias_generators import to_camel

from core.storage import data_dir_path

SCHEMA_VERSION = 1
SETTINGS_FILE_NAME = "settings.json"
SETTINGS_FILE_ENV = "OPS_AGENT_SETTINGS_FILE"

_SECRET_REF = re.compile(r"^secret://[A-Za-z0-9_.:/-]+$")
_ENV_REF = re.compile(r"^env:[A-Za-z_][A-Za-z0-9_]*$")


class SettingsFileError(RuntimeError):
    """settings.json 不存在、无法解析或未通过校验。"""


class _Section(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
        extra="forbid",
        validate_assignment=True,
    )


def _secret_reference(value: str) -> str:
    if _SECRET_REF.match(value) or _ENV_REF.match(value):
        return value
    raise ValueError(
        "密钥只能写 secret://<scope>/<id>/<field> 或 env:VAR，不能写明文"
    )


def _api_key(value: str | None) -> str | None:
    return _secret_reference(value) if value else value


class DefaultModelConfig(_Section):
    provider_id: str | None = None
    model_id: str | None = None


class CatalogModelConfig(_Section):
    id: str
    display_name: str | None = None
    context_window: int = 32768
    max_output_tokens: int = 4096
    context_budget_tokens: int = 0
    context_source: str = "default"
    reasoning_mode: str = "none"
    reasoning_effort: str | None = None
    reasoning_budget_tokens: int = 0
    input_price_per_million: float = 0.0
    output_price_per_million: float = 0.0
    supports_tools: bool | None = None
    enabled: bool = True
    is_default: bool = False
    extra_body: dict[str, Any] | None = None


class EmbeddingConfig(_Section):
    base_url: str | None = None
    model: str | None = None
    api_key: str | None = None

    @field_validator("api_key")
    @classmethod
    def _check_api_key(cls, value: str | None) -> str | None:
        return _api_key(value)


class EmbeddingRuntimeConfig(EmbeddingConfig):
    enabled: bool = False


class ModelProviderConfig(_Section):
    id: str
    name: str
    base_url: str
    protocol: str = "openai"
    api_key: str | None = None
    enabled: bool = True
    supports_tool_list_change: bool = True
    embedding: EmbeddingConfig | None = None
    models: list[CatalogModelConfig] = Field(default_factory=list)

    @field_validator("api_key")
    @classmethod
    def _check_api_key(cls, value: str | None) -> str | None:
        return _api_key(value)

    @model_validator(mode="after")
    def _unique_models(self) -> "ModelProviderConfig":
        seen: set[str] = set()
        for item in self.models:
            if item.id in seen:
                raise ValueError(f"模型 {item.id} 在同一连接下重复")
            seen.add(item.id)
        if sum(1 for item in self.models if item.is_default) > 1:
            raise ValueError(f"连接 {self.id} 只能有一个默认模型")
        return self


class ModelsConfig(_Section):
    default: DefaultModelConfig | None = None
    providers: list[ModelProviderConfig] = Field(default_factory=list)

    @model_validator(mode="after")
    def _check_references(self) -> "ModelsConfig":
        provider_ids = {item.id for item in self.providers}
        if len(provider_ids) != len(self.providers):
            raise ValueError("模型连接 id 重复")
        if self.default and self.default.provider_id:
            provider = next(
                (item for item in self.providers if item.id == self.default.provider_id),
                None,
            )
            if provider is None:
                raise ValueError(f"默认模型指向不存在的连接 {self.default.provider_id}")
            if self.default.model_id and not any(
                item.id == self.default.model_id for item in provider.models
            ):
                raise ValueError(f"默认模型 {self.default.model_id} 不在连接下")
        return self


class McpServerConfig(_Section):
    id: str
    name: str
    description: str | None = None
    transport: Literal["stdio"] = "stdio"
    command: str
    args: list[str] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    enabled: bool = True
    approval_mode: str = "auto"
    allowed_tools: list[str] = Field(default_factory=list)
    trust_readonly_annotations: bool = False
    timeout_seconds: int = 30
    preset_id: str | None = None
    workspace_id: str | None = None

    @field_validator("env")
    @classmethod
    def _validate_env(cls, value: dict[str, str]) -> dict[str, str]:
        for key, item in value.items():
            _secret_reference(item)
            if not key:
                raise ValueError("MCP 环境变量名不能为空")
        return value


class McpConfig(_Section):
    servers: list[McpServerConfig] = Field(default_factory=list)

    @model_validator(mode="after")
    def _unique_servers(self) -> "McpConfig":
        ids = [item.id for item in self.servers]
        names = [item.name for item in self.servers]
        if len(set(ids)) != len(ids):
            raise ValueError("MCP server id 重复")
        if len(set(names)) != len(names):
            raise ValueError("MCP server 名称重复")
        return self


class ToolPolicyConfig(_Section):
    tool_name: str
    effect: Literal["direct", "ask", "deny"]
    risk_threshold: str | None = None
    enabled: bool = True
    note: str | None = None


class CommandRuleConfig(_Section):
    id: str
    name: str
    description: str | None = None
    enabled: bool = True
    effect: Literal["allow", "ask", "deny"]
    tools: list[str] = Field(default_factory=list)
    host_scope: dict[str, Any] = Field(default_factory=dict)
    matcher: dict[str, Any] = Field(default_factory=dict)
    matcher_version: int = 1
    reason: str
    version: int = 1
    created_by: str = "local-user"


class PoliciesConfig(_Section):
    enforcement: Literal["enforce", "observe"] = "enforce"
    strict: bool = False
    enabled: bool = True
    allowed_roots: list[str] = Field(default_factory=lambda: ["/opt", "/var/log", "/srv"])
    approval_ttl_minutes: int = 30
    tools: list[ToolPolicyConfig] = Field(default_factory=list)
    command_rules: list[CommandRuleConfig] = Field(default_factory=list)

    @model_validator(mode="after")
    def _unique_entries(self) -> "PoliciesConfig":
        rule_ids = [item.id for item in self.command_rules]
        if len(set(rule_ids)) != len(rule_ids):
            raise ValueError("命令规则 id 重复")
        tool_names = [item.tool_name for item in self.tools]
        if len(set(tool_names)) != len(tool_names):
            raise ValueError("工具策略重复")
        return self


class RunLimitsConfig(_Section):
    total_tokens: int = 200000
    active_seconds: int = 900
    tool_calls: int = 30
    cost_usd: float = 0.0


class RetentionConfig(_Section):
    evidence_days: int = 30
    event_days: int = 90
    run_event_days: int = 180
    context_ref_days: int = 30
    wiki_versions: int = 20
    wiki_version_days: int = 90


class MonitoringConfig(_Section):
    enabled: bool = False
    interval_seconds: int = 60
    timeout_seconds: int = 10
    notification_cooldown_minutes: int = 30
    auto_investigate: bool = False
    auto_investigate_cooldown_minutes: int = 30
    raw_retention_hours: int = 24
    hourly_retention_days: int = 30
    daily_retention_days: int = 365


class BackupConfig(_Section):
    auto_cleanup: bool = False
    auto_cleanup_interval_hours: int = 24


class RuntimeConfig(_Section):
    max_iterations: int = 12
    system_prompt: str | None = None
    context_max_tokens: int = 12000
    run_limits: RunLimitsConfig = Field(default_factory=RunLimitsConfig)
    retention: RetentionConfig = Field(default_factory=RetentionConfig)
    monitoring: MonitoringConfig = Field(default_factory=MonitoringConfig)
    backup: BackupConfig = Field(default_factory=BackupConfig)
    embedding: EmbeddingRuntimeConfig = Field(default_factory=EmbeddingRuntimeConfig)


class KnowledgeConfig(_Section):
    scope: str = "public"
    workspace_id: str | None = None


class LocalRootConfig(_Section):
    path: str
    label: str | None = None
    read: bool = True
    write: bool = False
    upload: bool = False


class LocalRuleConfig(_Section):
    path_prefix: str
    effect: Literal["allow", "deny", "ask"] = "deny"


class LocalLimitsConfig(_Section):
    read_max_bytes: int = 1024 * 1024
    write_max_bytes: int = 256 * 1024
    upload_max_bytes: int = 2 * 1024 * 1024 * 1024


class LocalConfig(_Section):
    enabled: bool = True
    mode: Literal["ask", "auto", "readonly", "deny"] = "ask"
    roots: list[LocalRootConfig] = Field(default_factory=list)
    rules: list[LocalRuleConfig] = Field(default_factory=list)
    sensitive_paths: list[str] = Field(
        default_factory=lambda: [
            "~/.ssh",
            "~/.aws",
            "~/.config/gcloud",
            "~/.kube",
            "~/.gnupg",
            "~/.ops-agent",
            "~/Library/Keychains",
        ]
    )
    limits: LocalLimitsConfig = Field(default_factory=LocalLimitsConfig)

    @model_validator(mode="after")
    def _unique_roots(self) -> "LocalConfig":
        paths = [item.path.strip() for item in self.roots]
        if len(set(paths)) != len(paths):
            raise ValueError("本地根目录重复")
        if any(not item for item in paths):
            raise ValueError("本地根目录不能为空")
        return self

class SettingsDocument(_Section):
    schema_version: int = SCHEMA_VERSION
    updated_at: str | None = None
    models: ModelsConfig = Field(default_factory=ModelsConfig)
    mcp: McpConfig = Field(default_factory=McpConfig)
    policies: PoliciesConfig = Field(default_factory=PoliciesConfig)
    runtime: RuntimeConfig = Field(default_factory=RuntimeConfig)
    knowledge: KnowledgeConfig = Field(default_factory=KnowledgeConfig)
    local: LocalConfig = Field(default_factory=LocalConfig)


def settings_file_path() -> Path:
    configured = os.environ.get(SETTINGS_FILE_ENV, "").strip()
    if configured:
        return Path(configured).expanduser()
    return data_dir_path() / SETTINGS_FILE_NAME


def dumps_settings(document: SettingsDocument) -> str:
    payload = document.model_dump(by_alias=True, exclude_none=True)
    return json.dumps(payload, ensure_ascii=False, indent=2) + "\n"


def write_settings_document(
    document: SettingsDocument, path: Path | None = None
) -> Path:
    target = path or settings_file_path()
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    payload = dumps_settings(document)
    descriptor, temporary = tempfile.mkstemp(
        prefix=f".{target.name}.", dir=str(target.parent)
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, target)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise
    return target


def parse_settings_document(
    text: str, *, source: str = SETTINGS_FILE_NAME
) -> SettingsDocument:
    try:
        raw = json.loads(text)
    except json.JSONDecodeError as exc:
        raise SettingsFileError(
            f"配置文件不是合法 JSON：{source} 第 {exc.lineno} 行第 {exc.colno} 列"
        ) from exc
    try:
        document = SettingsDocument.model_validate(raw)
    except ValidationError as exc:
        first = exc.errors()[0]
        location = ".".join(str(item) for item in first.get("loc", ())) or "根"
        raise SettingsFileError(
            f"配置文件校验失败：{location}：{first.get('msg')}"
        ) from exc
    if document.schema_version != SCHEMA_VERSION:
        raise SettingsFileError(
            f"配置文件版本 {document.schema_version} 不受支持，当前只支持 {SCHEMA_VERSION}"
        )
    return document


def load_settings_document(path: Path | None = None) -> SettingsDocument:
    target = path or settings_file_path()
    try:
        text = target.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise SettingsFileError(f"找不到配置文件：{target}") from exc
    except OSError as exc:
        raise SettingsFileError(f"无法读取配置文件：{target}（{exc}）") from exc
    except UnicodeDecodeError as exc:
        raise SettingsFileError(f"配置文件不是 UTF-8 文本：{target}") from exc
    return parse_settings_document(text, source=str(target))


# ---------- 导出 ----------


def _value(source: Any, name: str, default: Any = None) -> Any:
    return getattr(source, name, default) if source is not None else default


def _runtime_overrides(repo: Any) -> dict[str, Any]:
    loader = getattr(repo, "get_runtime_overrides", None)
    if not callable(loader):
        return {}
    try:
        value = loader()
    except Exception:  # noqa: BLE001 - 读取失败按无覆盖处理
        return {}
    return value if isinstance(value, dict) else {}


def _has_secret(repo: Any, ref: str) -> bool:
    loader = getattr(repo, "get_secret", None)
    if not callable(loader):
        return False
    try:
        return bool(loader(ref))
    except Exception:  # noqa: BLE001 - 读取失败按缺失处理
        return False


def _json_object(raw: Any) -> dict[str, Any] | None:
    if not raw:
        return None
    if isinstance(raw, dict):
        return dict(raw)
    try:
        value = json.loads(str(raw))
    except (TypeError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _secret_ref(scope: str, identifier: str, field: str) -> str:
    return f"secret://{scope}/{identifier}/{field}"


def _provider_models(repo: Any, provider: Any) -> list[Any]:
    lister = getattr(repo, "list_provider_models", None)
    entries = list(lister(provider.id)) if callable(lister) else []
    if entries:
        return entries
    model_id = _value(provider, "model")
    if not model_id:
        return []
    return [
        type(
            "LegacyModel",
            (),
            {
                "model_id": model_id,
                "display_name": None,
                "context_window": _value(provider, "context_window", 32768),
                "max_output_tokens": _value(provider, "max_output_tokens", 4096),
                "context_budget_tokens": _value(provider, "context_budget_tokens", 0),
                "reasoning_mode": "none",
                "reasoning_effort": _value(provider, "reasoning_effort"),
                "reasoning_budget_tokens": 0,
                "input_price_per_million": _value(
                    provider, "input_price_per_million", 0.0
                ),
                "output_price_per_million": _value(
                    provider, "output_price_per_million", 0.0
                ),
                "supports_tools": None,
                "enabled": True,
                "is_default": True,
                "extra_body_json": None,
            },
        )()
    ]


def _catalog_model(entry: Any) -> CatalogModelConfig:
    return CatalogModelConfig(
        id=str(_value(entry, "model_id")),
        display_name=_value(entry, "display_name"),
        context_window=int(_value(entry, "context_window", 32768) or 32768),
        max_output_tokens=int(_value(entry, "max_output_tokens", 4096) or 4096),
        context_budget_tokens=int(_value(entry, "context_budget_tokens", 0) or 0),
        context_source=str(_value(entry, "context_source", "default") or "default"),
        reasoning_mode=str(_value(entry, "reasoning_mode", "none") or "none"),
        reasoning_effort=_value(entry, "reasoning_effort"),
        reasoning_budget_tokens=int(
            _value(entry, "reasoning_budget_tokens", 0) or 0
        ),
        input_price_per_million=float(
            _value(entry, "input_price_per_million", 0.0) or 0.0
        ),
        output_price_per_million=float(
            _value(entry, "output_price_per_million", 0.0) or 0.0
        ),
        supports_tools=_value(entry, "supports_tools"),
        enabled=bool(_value(entry, "enabled", True)),
        is_default=bool(_value(entry, "is_default", False)),
        extra_body=_json_object(_value(entry, "extra_body_json")),
    )


def _models_config(repo: Any) -> ModelsConfig:
    providers = list(repo.list_model_providers())
    default = None
    exported: list[ModelProviderConfig] = []
    provider_order = sorted(
        providers, key=lambda item: not bool(_value(item, "is_default", False))
    )
    for provider in provider_order:
        entries = _provider_models(repo, provider)
        catalog = [_catalog_model(item) for item in entries]
        provider_default = next((item for item in catalog if item.is_default), None)
        if default is None and _value(provider, "is_default", False) and catalog:
            default = DefaultModelConfig(
                provider_id=str(provider.id),
                model_id=provider_default.id if provider_default else catalog[0].id,
            )
        embedding = None
        if _value(provider, "embedding_model"):
            embedding = EmbeddingConfig(
                base_url=_value(provider, "embedding_base_url")
                or _value(provider, "base_url"),
                model=_value(provider, "embedding_model"),
                api_key=(
                    _secret_ref("model", str(provider.id), "embeddingApiKey")
                    if _has_secret(
                        repo,
                        _secret_ref("model", str(provider.id), "embeddingApiKey"),
                    )
                    else None
                ),
            )
        exported.append(
            ModelProviderConfig(
                id=str(provider.id),
                name=str(_value(provider, "name", "")),
                base_url=str(_value(provider, "base_url", "")),
                protocol=str(_value(provider, "protocol", "openai") or "openai"),
                api_key=(
                    _secret_ref("model", str(provider.id), "apiKey")
                    if _has_secret(
                        repo, _secret_ref("model", str(provider.id), "apiKey")
                    )
                    else None
                ),
                enabled=bool(_value(provider, "enabled", True)),
                supports_tool_list_change=bool(
                    _value(provider, "supports_tool_list_change", True)
                ),
                embedding=embedding,
                models=catalog,
            )
        )
    return ModelsConfig(default=default, providers=exported)


def _mcp_config(repo: Any, secret_box: Any) -> McpConfig:
    lister = getattr(repo, "list_mcp_servers", None)
    records = list(lister()) if callable(lister) else []
    servers: list[McpServerConfig] = []
    for record in records:
        env: dict[str, str] = {}
        prefix = _secret_ref("mcp", str(record.id), "")
        secret_lister = getattr(repo, "list_secrets", None)
        stored = secret_lister(prefix) if callable(secret_lister) else {}
        for ref in stored:
            key = ref[len(prefix) :]
            if key and key != "env":
                env[key] = ref
        if not env and stored.get(f"{prefix}env"):
            if secret_box is None:
                raise SettingsFileError(
                    f"MCP {record.name} 带有加密环境变量，导出时需要 SecretBox"
                )
            try:
                values = json.loads(
                    secret_box.decrypt(stored[f"{prefix}env"]) or "{}"
                )
            except Exception as exc:  # noqa: BLE001 - 解密失败按配置错误暴露
                raise SettingsFileError(
                    f"MCP {record.name} 的环境变量无法解密：{exc}"
                ) from exc
            if not isinstance(values, dict):
                raise SettingsFileError(f"MCP {record.name} 的环境变量格式不是对象")
            env = {
                str(key): _secret_ref("mcp", str(record.id), str(key))
                for key in values
            }
        servers.append(
            McpServerConfig(
                id=str(record.id),
                name=str(_value(record, "name", "")),
                description=_value(record, "description"),
                command=str(_value(record, "command", "")),
                args=[str(item) for item in (_value(record, "args") or [])],
                env=env,
                enabled=bool(_value(record, "enabled", True)),
                approval_mode=str(_value(record, "approval_mode", "auto") or "auto"),
                allowed_tools=[
                    str(item) for item in (_value(record, "allowed_tools") or [])
                ],
                trust_readonly_annotations=bool(
                    _value(record, "trust_readonly_annotations", False)
                ),
                timeout_seconds=int(_value(record, "timeout_seconds", 30) or 30),
                preset_id=_value(record, "preset_id"),
                workspace_id=_value(record, "workspace_id"),
            )
        )
    return McpConfig(servers=servers)


def _policies_config(repo: Any, settings: Any) -> PoliciesConfig:
    policy_settings = {}
    loader = getattr(repo, "get_command_policy_settings", None)
    if callable(loader):
        try:
            policy_settings = loader() or {}
        except Exception:  # noqa: BLE001 - 配置读取失败不应阻断导出
            policy_settings = {}
    app_settings = None
    app_loader = getattr(repo, "get_app_settings", None)
    if callable(app_loader):
        app_settings = app_loader()

    rules: list[CommandRuleConfig] = []
    rule_loader = getattr(repo, "list_command_policy_rules", None)
    if callable(rule_loader):
        for record in rule_loader():
            rules.append(
                CommandRuleConfig(
                    id=str(record.id),
                    name=str(_value(record, "name", "")),
                    description=_value(record, "description"),
                    enabled=bool(_value(record, "enabled", True)),
                    effect=str(_value(record, "effect", "ask")),
                    tools=[str(item) for item in (_value(record, "tools") or [])],
                    host_scope=dict(_value(record, "host_scope") or {}),
                    matcher=dict(_value(record, "matcher") or {}),
                    matcher_version=int(_value(record, "matcher_version", 1) or 1),
                    reason=str(_value(record, "reason", "")),
                    version=int(_value(record, "version", 1) or 1),
                    created_by=str(_value(record, "created_by", "local-user")),
                )
            )
    else:
        snapshot = getattr(repo, "get_command_policy_snapshot", None)
        if callable(snapshot):
            for record in snapshot().get("rules", []):
                rules.append(
                    CommandRuleConfig(
                        id=str(record.get("id", "")),
                        name=str(record.get("name", "")),
                        enabled=True,
                        effect=str(record.get("effect", "ask")),
                        tools=[str(item) for item in record.get("tools") or []],
                        host_scope=dict(record.get("host_scope") or {}),
                        matcher=dict(record.get("matcher") or {}),
                        reason=str(record.get("reason", "")),
                        version=int(record.get("version", 1) or 1),
                    )
                )

    tools: list[ToolPolicyConfig] = []
    tool_loader = getattr(repo, "list_tool_policies", None)
    if callable(tool_loader):
        for record in tool_loader():
            tools.append(
                ToolPolicyConfig(
                    tool_name=str(record.tool_name),
                    effect=str(record.effect),
                    risk_threshold=_value(record, "risk_threshold"),
                    enabled=bool(_value(record, "enabled", True)),
                    note=_value(record, "note"),
                )
            )

    return PoliciesConfig(
        enforcement=str(policy_settings.get("enforcement") or "enforce"),
        strict=bool(policy_settings.get("strict", False)),
        enabled=bool(policy_settings.get("enabled", True)),
        allowed_roots=[
            str(item)
            for item in (
                _runtime_overrides(repo).get("allowed_roots")
                or _value(settings, "command_allowed_roots")
                or ("/opt", "/var/log", "/srv")
            )
        ],
        approval_ttl_minutes=int(
            _value(app_settings, "approval_ttl_minutes", 30) or 30
        ),
        tools=tools,
        command_rules=rules,
    )


def _runtime_config(repo: Any, settings: Any) -> RuntimeConfig:
    record = None
    loader = getattr(repo, "get_app_settings", None)
    if callable(loader):
        record = loader()
    overrides = _runtime_overrides(repo)
    retention = overrides.get("retention") or {}
    monitoring = overrides.get("monitoring") or {}
    backup = overrides.get("backup") or {}

    def pick(source: dict[str, Any], name: str, fallback: Any) -> Any:
        value = source.get(name)
        return fallback if value is None else value

    configured = bool(_value(settings, "embedding_configured", False))
    if record is not None:
        embedding_enabled = bool(_value(record, "embedding_enabled", False))
        embedding_base_url = _value(record, "embedding_base_url")
        embedding_model = _value(record, "embedding_model")
    elif configured:
        embedding_enabled = True
        embedding_base_url = _value(settings, "embedding_base_url")
        embedding_model = _value(settings, "embedding_model")
    else:
        embedding_enabled = False
        embedding_base_url = None
        embedding_model = None
    embedding = EmbeddingRuntimeConfig(
        enabled=embedding_enabled,
        base_url=embedding_base_url,
        model=embedding_model,
        api_key=(
            _secret_ref("embedding", "default", "apiKey")
            if _has_secret(
                repo, _secret_ref("embedding", "default", "apiKey")
            )
            else None
        ),
    )
    return RuntimeConfig(
        max_iterations=int(_value(record, "default_max_iterations", 12) or 12),
        system_prompt=_value(record, "default_system_prompt"),
        context_max_tokens=int(_value(record, "context_max_tokens", 12000) or 12000),
        run_limits=RunLimitsConfig(
            total_tokens=int(
                _value(record, "run_max_total_tokens", 200000) or 200000
            ),
            active_seconds=int(
                _value(record, "run_max_active_seconds", 900) or 900
            ),
            tool_calls=int(_value(record, "run_max_tool_calls", 30) or 30),
            cost_usd=float(_value(record, "run_max_cost_usd", 0.0) or 0.0),
        ),
        retention=RetentionConfig(
            evidence_days=int(
                pick(
                    retention,
                    "evidence_days",
                    _value(settings, "evidence_retention_days", 30) or 30,
                )
            ),
            event_days=int(
                pick(
                    retention,
                    "event_days",
                    _value(settings, "ops_event_retention_days", 90) or 90,
                )
            ),
            run_event_days=int(
                pick(
                    retention,
                    "run_event_days",
                    _value(settings, "run_event_retention_days", 180) or 180,
                )
            ),
            context_ref_days=int(
                _value(record, "context_ref_retention_days", 30) or 30
            ),
            wiki_versions=int(
                pick(
                    retention,
                    "wiki_versions",
                    _value(settings, "wiki_version_retention_versions", 20) or 20,
                )
            ),
            wiki_version_days=int(
                pick(
                    retention,
                    "wiki_version_days",
                    _value(settings, "wiki_version_retention_days", 90) or 90,
                )
            ),
        ),
        monitoring=MonitoringConfig(
            enabled=bool(
                pick(
                    monitoring,
                    "enabled",
                    _value(settings, "monitoring_enabled", False),
                )
            ),
            interval_seconds=int(
                pick(
                    monitoring,
                    "interval_seconds",
                    _value(settings, "monitoring_interval_seconds", 60) or 60,
                )
            ),
            timeout_seconds=int(
                pick(
                    monitoring,
                    "timeout_seconds",
                    _value(settings, "monitoring_timeout_seconds", 10) or 10,
                )
            ),
            notification_cooldown_minutes=int(
                pick(
                    monitoring,
                    "notification_cooldown_minutes",
                    _value(
                        settings,
                        "monitoring_notification_cooldown_minutes",
                        30,
                    )
                    or 30,
                )
            ),
            auto_investigate=bool(
                pick(
                    monitoring,
                    "auto_investigate",
                    _value(settings, "monitoring_auto_investigate", False),
                )
            ),
            auto_investigate_cooldown_minutes=int(
                pick(
                    monitoring,
                    "auto_investigate_cooldown_minutes",
                    _value(
                        settings,
                        "monitoring_auto_investigate_cooldown_minutes",
                        30,
                    )
                    or 30,
                )
            ),
            raw_retention_hours=int(
                pick(
                    monitoring,
                    "raw_retention_hours",
                    _value(settings, "monitoring_raw_retention_hours", 24) or 24,
                )
            ),
            hourly_retention_days=int(
                pick(
                    monitoring,
                    "hourly_retention_days",
                    _value(settings, "monitoring_hourly_retention_days", 30) or 30,
                )
            ),
            daily_retention_days=int(
                pick(
                    monitoring,
                    "daily_retention_days",
                    _value(settings, "monitoring_daily_retention_days", 365) or 365,
                )
            ),
        ),
        backup=BackupConfig(
            auto_cleanup=bool(
                pick(
                    backup,
                    "auto_cleanup",
                    _value(settings, "backup_auto_cleanup", False),
                )
            ),
            auto_cleanup_interval_hours=int(
                pick(
                    backup,
                    "auto_cleanup_interval_hours",
                    _value(
                        settings,
                        "backup_auto_cleanup_interval_hours",
                        24,
                    )
                    or 24,
                )
            ),
        ),
        embedding=embedding,
    )


def _local_config(repo: Any) -> LocalConfig:
    stored = _runtime_overrides(repo).get("local")
    if isinstance(stored, dict):
        try:
            return LocalConfig.model_validate(stored)
        except ValidationError:
            return LocalConfig()
    return LocalConfig()


def build_settings_document(
    repo: Any, settings: Any = None, *, secret_box: Any = None
) -> SettingsDocument:
    """从数据库与运行时设置生成配置文件内容；密钥只输出引用。"""

    record = None
    loader = getattr(repo, "get_app_settings", None)
    if callable(loader):
        record = loader()
    return SettingsDocument(
        schema_version=SCHEMA_VERSION,
        updated_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
        models=_models_config(repo),
        mcp=_mcp_config(repo, secret_box),
        policies=_policies_config(repo, settings),
        runtime=_runtime_config(repo, settings),
        knowledge=KnowledgeConfig(
            scope=str(_value(record, "default_knowledge_scope", "public") or "public"),
            workspace_id=(
                _runtime_overrides(repo).get("knowledge_workspace_id")
                or _value(settings, "knowledge_workspace_id")
            ),
        ),
        local=_local_config(repo),
    )


def ensure_settings_file(
    repo: Any,
    settings: Any = None,
    *,
    path: Path | None = None,
    secret_box: Any = None,
) -> tuple[Path, bool]:
    """文件不存在时从数据库生成；存在时一律不覆盖。"""

    target = path or settings_file_path()
    if target.exists():
        return target, False
    document = build_settings_document(repo, settings, secret_box=secret_box)
    return write_settings_document(document, target), True
