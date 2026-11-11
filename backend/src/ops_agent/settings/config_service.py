"""settings.json 的唯一写入入口：写文件、同步投影、记录版本与审计。"""

from __future__ import annotations

import hashlib
import json
import logging
from pathlib import Path
from typing import Any, Callable

from core.errors import ConfigurationError
from ops_agent.settings.file import (
    SettingsDocument,
    SettingsFileError,
    McpServerConfig,
    ModelProviderConfig,
    build_settings_document,
    dumps_settings,
    parse_settings_document,
    settings_file_path,
    write_settings_document,
)

logger = logging.getLogger(__name__)

Transform = Callable[[SettingsDocument], SettingsDocument]


class ConfigService:
    def __init__(
        self,
        repo: Any,
        secret_box: Any,
        base_settings: Any = None,
        *,
        path: Path | None = None,
    ) -> None:
        self.repo = repo
        self.secret_box = secret_box
        self.base_settings = base_settings
        self.path = path or settings_file_path()

    # ---------- 读取与版本 ----------

    def state(self) -> Any:
        return self.repo.get_config_state()

    def current_document(self) -> SettingsDocument:
        self.ensure_file()
        return parse_settings_document(
            self.path.read_text(encoding="utf-8"), source=str(self.path)
        )

    def ensure_file(self) -> bool:
        if self.path.exists():
            return False
        document = build_settings_document(
            self.repo, self.base_settings, secret_box=self.secret_box
        )
        self.apply(document, source="bootstrap")
        return True

    def reload_if_changed(self, *, force: bool = False) -> dict[str, Any]:
        self.ensure_file()
        text = self.path.read_text(encoding="utf-8")
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        state = self.state()
        if (
            not force
            and state is not None
            and state.source_hash == digest
            and not state.last_error
        ):
            return self._status(applied=False, revision=state.revision)
        try:
            document = parse_settings_document(text, source=str(self.path))
        except SettingsFileError as exc:
            self.repo.record_config_apply(
                source_path=str(self.path),
                source_hash=None,
                error=str(exc),
            )
            raise
        return self.apply(
            document, raw_text=text, write=False, source="reload"
        )

    # ---------- 写入 ----------

    def apply(
        self,
        document: SettingsDocument,
        *,
        raw_text: str | None = None,
        write: bool = True,
        secret_values: dict[str, str] | None = None,
        actor: str = "local-user",
        source: str = "api",
    ) -> dict[str, Any]:
        document = SettingsDocument.model_validate(document.model_dump())
        try:
            payloads = self._projection_payloads(document, secret_values or {})
        except ConfigurationError as exc:
            self.repo.record_config_apply(
                source_path=str(self.path),
                source_hash=None,
                error=str(exc),
            )
            raise
        if write:
            write_settings_document(document, self.path)
            raw_text = self.path.read_text(encoding="utf-8")
        elif raw_text is None:
            raw_text = dumps_settings(document)
        digest = hashlib.sha256(raw_text.encode("utf-8")).hexdigest()
        try:
            self.repo.apply_config_projection(**payloads)
        except Exception as exc:  # noqa: BLE001 - 投影失败必须留下可诊断状态
            self.repo.record_config_apply(
                source_path=str(self.path),
                source_hash=None,
                error=f"同步配置投影失败：{exc}",
            )
            raise
        state = self.repo.record_config_apply(
            source_path=str(self.path),
            source_hash=digest,
            error=None,
        )
        self._audit(
            revision=int(state.revision),
            providers=len(payloads["providers"]),
            mcp_servers=len(payloads["mcp_servers"]),
            actor=actor,
            source=source,
        )
        return self._status(applied=True, revision=int(state.revision))

    def mutate(
        self,
        transform: Transform,
        *,
        secret_values: dict[str, str] | None = None,
        actor: str = "local-user",
        source: str = "api",
    ) -> SettingsDocument:
        current = self.current_document()
        updated = transform(current.model_copy(deep=True))
        self.apply(
            updated,
            secret_values=secret_values,
            actor=actor,
            source=source,
        )
        return updated

    def mutate_mcp_servers(
        self,
        transform: Callable[[list[dict[str, Any]]], list[dict[str, Any]]],
        *,
        secret_values: dict[str, str] | None = None,
        actor: str = "local-user",
        source: str = "api",
    ) -> None:
        """供 core 层使用的 MCP 变更入口，避免 core 依赖配置文档模型。"""

        def document_transform(document: SettingsDocument) -> SettingsDocument:
            servers = [item.model_dump() for item in document.mcp.servers]
            updated = transform(servers)
            document.mcp.servers = [
                McpServerConfig.model_validate(item) for item in updated
            ]
            return document

        self.mutate(
            document_transform,
            secret_values=secret_values,
            actor=actor,
            source=source,
        )

    # ---------- 投影载荷 ----------

    def _projection_payloads(
        self, document: SettingsDocument, secret_values: dict[str, str]
    ) -> dict[str, Any]:
        secrets: dict[str, str | None] = {}
        providers = [
            self._provider_payload(
                provider,
                document,
                secret_values,
                secrets,
            )
            for provider in document.models.providers
        ]
        mcp_servers = [
            self._mcp_payload(server, secret_values, secrets)
            for server in document.mcp.servers
        ]
        return {
            "secrets": secrets,
            "providers": providers,
            "mcp_servers": mcp_servers,
            "command_rules": [
                {
                    "id": rule.id,
                    "name": rule.name,
                    "description": rule.description,
                    "enabled": rule.enabled,
                    "effect": rule.effect,
                    "tools": list(rule.tools),
                    "host_scope": dict(rule.host_scope),
                    "matcher": dict(rule.matcher),
                    "matcher_version": rule.matcher_version,
                    "reason": rule.reason,
                    "version": rule.version,
                    "created_by": rule.created_by,
                }
                for rule in document.policies.command_rules
            ],
            "tool_policies": [
                {
                    "tool_name": item.tool_name,
                    "effect": item.effect,
                    "risk_threshold": item.risk_threshold,
                    "enabled": item.enabled,
                    "note": item.note,
                }
                for item in document.policies.tools
            ],
            "policy_settings": {
                "enforcement": document.policies.enforcement,
                "strict": document.policies.strict,
                "enabled": document.policies.enabled,
            },
            "runtime": self._runtime_payload(
                document, secret_values, secrets
            ),
        }

    def _runtime_payload(
        self,
        document: SettingsDocument,
        secret_values: dict[str, str],
        secrets: dict[str, str | None],
    ) -> dict[str, Any]:
        runtime = document.runtime
        embedding_ref = "secret://embedding/default/apiKey"
        secrets[embedding_ref] = self._resolve_secret(
            runtime.embedding.api_key, secret_values
        )
        retention = runtime.retention
        monitoring = runtime.monitoring
        backup = runtime.backup
        return {
            "columns": {
                "default_max_iterations": runtime.max_iterations,
                "default_knowledge_scope": document.knowledge.scope,
                "default_system_prompt": runtime.system_prompt,
                "approval_ttl_minutes": document.policies.approval_ttl_minutes,
                "context_max_tokens": runtime.context_max_tokens,
                "context_ref_retention_days": retention.context_ref_days,
                "run_max_total_tokens": runtime.run_limits.total_tokens,
                "run_max_active_seconds": runtime.run_limits.active_seconds,
                "run_max_tool_calls": runtime.run_limits.tool_calls,
                "run_max_cost_usd": runtime.run_limits.cost_usd,
                "embedding_enabled": runtime.embedding.enabled,
                "embedding_base_url": runtime.embedding.base_url,
                "embedding_model": runtime.embedding.model,
            },
            "extras": {
                "allowed_roots": list(document.policies.allowed_roots),
                "retention": {
                    "evidence_days": retention.evidence_days,
                    "event_days": retention.event_days,
                    "run_event_days": retention.run_event_days,
                    "wiki_versions": retention.wiki_versions,
                    "wiki_version_days": retention.wiki_version_days,
                },
                "monitoring": monitoring.model_dump(),
                "backup": backup.model_dump(),
                "knowledge_workspace_id": document.knowledge.workspace_id,
                "local": document.local.model_dump(),
            },
        }

    def _resolve_secret(
        self,
        ref: str | None,
        secret_values: dict[str, str],
    ) -> str | None:
        if not ref:
            return None
        if ref.startswith("env:"):
            return None
        value = secret_values.get(ref)
        if value:
            return self.secret_box.encrypt(value)
        existing = self.repo.get_secret(ref)
        if existing:
            return existing
        raise ConfigurationError(
            f"密钥引用 {ref} 没有对应密文；请通过设置页重新填写该密钥"
        )

    def _provider_payload(
        self,
        provider: ModelProviderConfig,
        document: SettingsDocument,
        secret_values: dict[str, str],
        secrets: dict[str, str | None],
    ) -> dict[str, Any]:
        models = provider.models
        default_entry = next(
            (item for item in models if item.is_default),
            models[0] if models else None,
        )
        configured_default = document.models.default
        is_default = bool(
            configured_default
            and configured_default.provider_id == provider.id
        )
        secrets[f"secret://model/{provider.id}/apiKey"] = self._resolve_secret(
            provider.api_key, secret_values
        )
        secrets[f"secret://model/{provider.id}/embeddingApiKey"] = (
            self._resolve_secret(provider.embedding.api_key, secret_values)
            if provider.embedding
            else None
        )
        return {
            "id": provider.id,
            "name": provider.name,
            "base_url": provider.base_url,
            "protocol": provider.protocol,
            "model": default_entry.id if default_entry else "",
            "context_window": default_entry.context_window if default_entry else 32768,
            "max_output_tokens": (
                default_entry.max_output_tokens if default_entry else 4096
            ),
            "context_budget_tokens": (
                default_entry.context_budget_tokens if default_entry else 0
            ),
            "context_source": (
                default_entry.context_source if default_entry else "default"
            ),
            "input_price_per_million": (
                default_entry.input_price_per_million if default_entry else 0.0
            ),
            "output_price_per_million": (
                default_entry.output_price_per_million if default_entry else 0.0
            ),
            "reasoning_effort": (
                default_entry.reasoning_effort if default_entry else None
            ),
            "embedding_base_url": (
                provider.embedding.base_url if provider.embedding else None
            ),
            "embedding_model": (
                provider.embedding.model if provider.embedding else None
            ),
            "supports_tool_list_change": provider.supports_tool_list_change,
            "is_default": is_default,
            "enabled": provider.enabled,
            "models": [
                self._model_payload(
                    entry,
                    provider,
                    entry is default_entry
                    or (
                        configured_default is not None
                        and configured_default.provider_id == provider.id
                        and configured_default.model_id == entry.id
                    ),
                )
                for entry in models
            ],
        }

    def _model_payload(
        self, entry: Any, provider: ModelProviderConfig, is_default: bool
    ) -> dict[str, Any]:
        return {
            "model_id": entry.id,
            "display_name": entry.display_name,
            "protocol": provider.protocol,
            "context_window": entry.context_window,
            "max_output_tokens": entry.max_output_tokens,
            "context_budget_tokens": entry.context_budget_tokens,
            "context_source": entry.context_source,
            "input_price_per_million": entry.input_price_per_million,
            "output_price_per_million": entry.output_price_per_million,
            "reasoning_mode": entry.reasoning_mode,
            "reasoning_effort": entry.reasoning_effort,
            "reasoning_budget_tokens": entry.reasoning_budget_tokens,
            "extra_body_json": (
                json.dumps(entry.extra_body, ensure_ascii=False)
                if entry.extra_body
                else None
            ),
            "supports_tools": entry.supports_tools,
            "enabled": entry.enabled,
            "is_default": is_default or entry.is_default,
        }

    def _mcp_payload(
        self,
        server: McpServerConfig,
        secret_values: dict[str, str],
        secrets: dict[str, str | None],
    ) -> dict[str, Any]:
        self._sync_env_secrets(server, secret_values, secrets)
        return {
            "id": server.id,
            "name": server.name,
            "description": server.description,
            "command": server.command,
            "args": list(server.args),
            "enabled": server.enabled,
            "approval_mode": server.approval_mode,
            "allowed_tools": list(server.allowed_tools),
            "trust_readonly_annotations": server.trust_readonly_annotations,
            "timeout_seconds": server.timeout_seconds,
            "preset_id": server.preset_id,
            "workspace_id": server.workspace_id,
        }

    def _sync_env_secrets(
        self,
        server: McpServerConfig,
        secret_values: dict[str, str],
        secrets: dict[str, str | None],
    ) -> None:
        prefix = f"secret://mcp/{server.id}/"
        existing = self.repo.list_secrets(prefix)
        legacy_ref = f"{prefix}env"
        previous: dict[str, str] = {}
        if existing.get(legacy_ref):
            try:
                payload = json.loads(
                    self.secret_box.decrypt(existing[legacy_ref]) or "{}"
                )
            except Exception:  # noqa: BLE001 - 旧密文不可用时按缺失处理
                payload = {}
            if isinstance(payload, dict):
                previous = {
                    str(key): str(value) for key, value in payload.items()
                }
        keep: set[str] = set()
        for key, ref in server.env.items():
            keep.add(ref)
            value = secret_values.get(ref)
            if value:
                secrets[ref] = self.secret_box.encrypt(value)
            elif existing.get(ref):
                secrets[ref] = existing[ref]
            elif key in previous:
                secrets[ref] = self.secret_box.encrypt(previous[key])
            else:
                raise ConfigurationError(
                    f"MCP {server.name} 的环境变量 {key} 没有对应密文；请重新填写"
                )
        for ref in existing:
            if ref not in keep:
                secrets[ref] = None

    # ---------- 辅助 ----------

    def _status(self, *, applied: bool, revision: int) -> dict[str, Any]:
        return {
            "applied": applied,
            "revision": revision,
            "path": str(self.path),
        }

    def _audit(
        self,
        *,
        revision: int,
        providers: int,
        mcp_servers: int,
        actor: str,
        source: str,
    ) -> None:
        recorder = getattr(self.repo, "record_audit", None)
        if not callable(recorder):
            return
        try:
            recorder(
                category="config",
                action="config.apply",
                outcome="succeeded",
                summary=(
                    f"应用配置 v{revision}："
                    f"{providers} 个模型连接、{mcp_servers} 个 MCP"
                ),
                resource_type="config",
                resource_id=str(self.path),
                source="api" if source == "api" else "system",
                actor_id=actor,
                metadata={
                    "revision": revision,
                    "path": str(self.path),
                    "source": source,
                },
            )
        except Exception:  # noqa: BLE001 - 审计失败不能回滚已生效配置
            logger.warning("写入配置审计失败", exc_info=True)
