"""模型服务、服务器、自定义工具、MCP 与全局配置。"""

from __future__ import annotations

import json
import uuid
from typing import Any

from sqlalchemy import delete, select, update

from core.db import (
    AppSettingsRecord,
    AppStateRecord,
    ConfigStateRecord,
    CustomToolRecord,
    McpServerRecord,
    ModelProviderRecord,
    ProviderModelRecord,
    SecretRecord,
)
from ops_agent.db.models import (
    AccessNodeRecord,
    CommandPolicyRuleRecord,
    ConnectionLinkRecord,
    InteractionProfileRecord,
    ServerTargetRecord,
    ToolPolicyRecord,
)
from ops_agent.repositories.base import _now
from ops_agent.repositories.extension_context import load_payload, save_payload

_POLICY_NAMESPACE = "ops.command_policy"
_RUNTIME_NAMESPACE = "ops.runtime_config"


class SettingsRepositoryMixin:
    # ---------- settings ----------

    def list_model_providers(self) -> list[ModelProviderRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ModelProviderRecord).order_by(ModelProviderRecord.created_at)
                )
            )

    def get_model_provider(self, provider_id: str) -> ModelProviderRecord | None:
        with self._sf() as session:
            return session.get(ModelProviderRecord, provider_id)

    def get_default_model_provider(self) -> ModelProviderRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(ModelProviderRecord)
                .where(ModelProviderRecord.is_default.is_(True))
                .order_by(ModelProviderRecord.created_at)
            )

    def create_model_provider(self, **fields: Any) -> ModelProviderRecord:
        with self._sf() as session:
            if fields.get("is_default"):
                session.execute(update(ModelProviderRecord).values(is_default=False))
            record = ModelProviderRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            return record

    def update_model_provider(
        self, provider_id: str, **fields: Any
    ) -> ModelProviderRecord | None:
        with self._sf() as session:
            record = session.get(ModelProviderRecord, provider_id)
            if record is None:
                return None
            if fields.get("is_default"):
                session.execute(
                    update(ModelProviderRecord)
                    .where(ModelProviderRecord.id != provider_id)
                    .values(is_default=False)
                )
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_model_provider(self, provider_id: str) -> bool:
        with self._sf() as session:
            record = session.get(ModelProviderRecord, provider_id)
            if record is None:
                return False
            session.execute(
                delete(ProviderModelRecord).where(
                    ProviderModelRecord.provider_id == provider_id
                )
            )
            session.delete(record)
            session.commit()
            return True

    # ---------- provider models ----------

    def list_provider_models(self, provider_id: str) -> list[ProviderModelRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ProviderModelRecord)
                    .where(ProviderModelRecord.provider_id == provider_id)
                    .order_by(
                        ProviderModelRecord.is_default.desc(),
                        ProviderModelRecord.created_at,
                    )
                )
            )

    def list_all_provider_models(self) -> list[ProviderModelRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ProviderModelRecord).order_by(
                        ProviderModelRecord.created_at
                    )
                )
            )

    def get_provider_model(self, entry_id: str) -> ProviderModelRecord | None:
        with self._sf() as session:
            return session.get(ProviderModelRecord, entry_id)

    def get_default_provider_model(
        self, provider_id: str
    ) -> ProviderModelRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(ProviderModelRecord)
                .where(
                    ProviderModelRecord.provider_id == provider_id,
                    ProviderModelRecord.is_default.is_(True),
                )
                .order_by(ProviderModelRecord.created_at)
            )

    def find_provider_model(
        self, provider_id: str, model_id: str
    ) -> ProviderModelRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(ProviderModelRecord).where(
                    ProviderModelRecord.provider_id == provider_id,
                    ProviderModelRecord.model_id == model_id,
                )
            )

    def create_provider_model(self, **fields: Any) -> ProviderModelRecord:
        with self._sf() as session:
            record = ProviderModelRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            return record

    def update_provider_model(
        self, entry_id: str, **fields: Any
    ) -> ProviderModelRecord | None:
        with self._sf() as session:
            record = session.get(ProviderModelRecord, entry_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_provider_model(self, entry_id: str) -> bool:
        with self._sf() as session:
            record = session.get(ProviderModelRecord, entry_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def set_default_provider_model(
        self, provider_id: str, entry_id: str
    ) -> ProviderModelRecord | None:
        with self._sf() as session:
            record = session.get(ProviderModelRecord, entry_id)
            if record is None or record.provider_id != provider_id:
                return None
            session.execute(
                update(ProviderModelRecord)
                .where(ProviderModelRecord.provider_id == provider_id)
                .values(is_default=False)
            )
            record.is_default = True
            record.updated_at = _now()
            session.commit()
            return record

    def list_server_targets(self) -> list[ServerTargetRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ServerTargetRecord).order_by(ServerTargetRecord.created_at)
                )
            )

    def get_server_target(self, target_id: str) -> ServerTargetRecord | None:
        with self._sf() as session:
            return session.get(ServerTargetRecord, target_id)

    def get_server_target_by_alias(self, alias: str) -> ServerTargetRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(ServerTargetRecord).where(ServerTargetRecord.alias == alias)
            )

    def create_server_target(self, **fields: Any) -> ServerTargetRecord:
        with self._sf() as session:
            record = ServerTargetRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            return record

    def update_server_target(
        self, target_id: str, **fields: Any
    ) -> ServerTargetRecord | None:
        with self._sf() as session:
            record = session.get(ServerTargetRecord, target_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_server_target(self, target_id: str) -> bool:
        with self._sf() as session:
            record = session.get(ServerTargetRecord, target_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def list_interaction_profiles(self) -> list[InteractionProfileRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(InteractionProfileRecord).order_by(
                        InteractionProfileRecord.created_at
                    )
                )
            )

    def get_interaction_profile(
        self, profile_id: str
    ) -> InteractionProfileRecord | None:
        with self._sf() as session:
            return session.get(InteractionProfileRecord, profile_id)

    def get_interaction_profile_by_name(
        self, name: str
    ) -> InteractionProfileRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(InteractionProfileRecord).where(
                    InteractionProfileRecord.name == name
                )
            )

    def create_interaction_profile(
        self, **fields: Any
    ) -> InteractionProfileRecord:
        with self._sf() as session:
            record = InteractionProfileRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            return record

    def update_interaction_profile(
        self, profile_id: str, **fields: Any
    ) -> InteractionProfileRecord | None:
        with self._sf() as session:
            record = session.get(InteractionProfileRecord, profile_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_interaction_profile(self, profile_id: str) -> bool:
        with self._sf() as session:
            record = session.get(InteractionProfileRecord, profile_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    # ---------- access nodes / connection links ----------

    def list_access_nodes(self) -> list[AccessNodeRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(AccessNodeRecord).order_by(AccessNodeRecord.created_at)
                )
            )

    def get_access_node(self, node_id: str) -> AccessNodeRecord | None:
        with self._sf() as session:
            return session.get(AccessNodeRecord, node_id)

    def get_access_node_by_name(self, name: str) -> AccessNodeRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(AccessNodeRecord).where(AccessNodeRecord.name == name)
            )

    def create_access_node(self, **fields: Any) -> AccessNodeRecord:
        with self._sf() as session:
            record = AccessNodeRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            return record

    def update_access_node(
        self, node_id: str, **fields: Any
    ) -> AccessNodeRecord | None:
        with self._sf() as session:
            record = session.get(AccessNodeRecord, node_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_access_node(self, node_id: str) -> bool:
        with self._sf() as session:
            record = session.get(AccessNodeRecord, node_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def list_connection_links(self) -> list[ConnectionLinkRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ConnectionLinkRecord).order_by(
                        ConnectionLinkRecord.created_at
                    )
                )
            )

    def get_connection_link(self, link_id: str) -> ConnectionLinkRecord | None:
        with self._sf() as session:
            return session.get(ConnectionLinkRecord, link_id)

    def get_connection_link_by_name(self, name: str) -> ConnectionLinkRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(ConnectionLinkRecord).where(
                    ConnectionLinkRecord.name == name
                )
            )

    def create_connection_link(self, **fields: Any) -> ConnectionLinkRecord:
        with self._sf() as session:
            record = ConnectionLinkRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            return record

    def update_connection_link(
        self, link_id: str, **fields: Any
    ) -> ConnectionLinkRecord | None:
        with self._sf() as session:
            record = session.get(ConnectionLinkRecord, link_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_connection_link(self, link_id: str) -> bool:
        with self._sf() as session:
            record = session.get(ConnectionLinkRecord, link_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def clear_default_connection_links(
        self, target_id: str, *, except_id: str | None = None
    ) -> None:
        with self._sf() as session:
            statement = (
                update(ConnectionLinkRecord)
                .where(ConnectionLinkRecord.target_id == target_id)
                .values(is_default=False)
            )
            if except_id:
                statement = statement.where(ConnectionLinkRecord.id != except_id)
            session.execute(statement)
            session.commit()

    def delete_connection_links_for_target(self, target_id: str) -> None:
        with self._sf() as session:
            for record in session.scalars(
                select(ConnectionLinkRecord).where(
                    ConnectionLinkRecord.target_id == target_id
                )
            ):
                session.delete(record)
            session.commit()

    def list_custom_tools(self) -> list[CustomToolRecord]:
        with self._sf() as session:
            return list(
                session.scalars(select(CustomToolRecord).order_by(CustomToolRecord.created_at))
            )

    def get_custom_tool(self, tool_id: str) -> CustomToolRecord | None:
        with self._sf() as session:
            return session.get(CustomToolRecord, tool_id)

    def get_custom_tool_by_name(self, name: str) -> CustomToolRecord | None:
        with self._sf() as session:
            return session.scalar(select(CustomToolRecord).where(CustomToolRecord.name == name))

    def create_custom_tool(self, **fields: Any) -> CustomToolRecord:
        with self._sf() as session:
            record = CustomToolRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            return record

    def update_custom_tool(self, tool_id: str, **fields: Any) -> CustomToolRecord | None:
        with self._sf() as session:
            record = session.get(CustomToolRecord, tool_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_custom_tool(self, tool_id: str) -> bool:
        with self._sf() as session:
            record = session.get(CustomToolRecord, tool_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def list_mcp_servers(self) -> list[McpServerRecord]:
        with self._sf() as session:
            return list(
                session.scalars(select(McpServerRecord).order_by(McpServerRecord.created_at))
            )

    def get_mcp_server(self, server_id: str) -> McpServerRecord | None:
        with self._sf() as session:
            return session.get(McpServerRecord, server_id)

    def get_mcp_server_by_name(self, name: str) -> McpServerRecord | None:
        with self._sf() as session:
            return session.scalar(select(McpServerRecord).where(McpServerRecord.name == name))

    def create_mcp_server(self, **fields: Any) -> McpServerRecord:
        with self._sf() as session:
            record = McpServerRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            return record

    def update_mcp_server(self, server_id: str, **fields: Any) -> McpServerRecord | None:
        with self._sf() as session:
            record = session.get(McpServerRecord, server_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_mcp_server(self, server_id: str) -> bool:
        with self._sf() as session:
            record = session.get(McpServerRecord, server_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def get_app_settings(self) -> AppSettingsRecord | None:
        with self._sf() as session:
            return session.get(AppSettingsRecord, "default")

    def get_config_state(self) -> ConfigStateRecord | None:
        with self._sf() as session:
            return session.get(ConfigStateRecord, "default")

    def get_app_state(self, key: str, default: Any = None) -> Any:
        with self._sf() as session:
            record = session.get(AppStateRecord, key)
            return default if record is None else record.value_json

    def set_app_state(self, key: str, value: Any) -> None:
        with self._sf() as session:
            record = session.get(AppStateRecord, key)
            if record is None:
                session.add(AppStateRecord(key=key, value_json=value))
            else:
                record.value_json = value
                record.updated_at = _now()
            session.commit()

    def get_secret(self, ref: str) -> str | None:
        with self._sf() as session:
            record = session.get(SecretRecord, ref)
            return None if record is None else record.ciphertext

    def list_secrets(self, prefix: str | None = None) -> dict[str, str]:
        with self._sf() as session:
            query = select(SecretRecord)
            if prefix:
                query = query.where(SecretRecord.ref.startswith(prefix))
            return {
                item.ref: item.ciphertext for item in session.scalars(query)
            }

    def put_secrets(self, values: dict[str, str | None]) -> None:
        if not values:
            return
        with self._sf() as session:
            for ref, ciphertext in values.items():
                record = session.get(SecretRecord, ref)
                if ciphertext is None:
                    if record is not None:
                        session.delete(record)
                    continue
                if record is None:
                    session.add(SecretRecord(ref=ref, ciphertext=ciphertext))
                else:
                    record.ciphertext = ciphertext
                    record.rotated_at = _now()
            session.commit()

    def bump_app_state_counter(self, key: str) -> int:
        with self._sf() as session:
            record = session.get(AppStateRecord, key)
            if record is None:
                record = AppStateRecord(key=key, value_json=0)
                session.add(record)
            record.value_json = int(record.value_json or 0) + 1
            record.updated_at = _now()
            session.commit()
            return int(record.value_json)

    def record_config_apply(
        self,
        *,
        source_path: str,
        source_hash: str | None,
        error: str | None = None,
    ) -> ConfigStateRecord:
        with self._sf() as session:
            record = session.get(ConfigStateRecord, "default")
            if record is None:
                record = ConfigStateRecord(id="default", revision=0)
                session.add(record)
            record.source_path = source_path
            record.source_hash = source_hash
            record.last_error = error
            if error is None:
                record.revision = int(record.revision or 0) + 1
                record.applied_at = _now()
            session.commit()
            session.refresh(record)
            return record

    def apply_config_projection(
        self,
        *,
        providers: list[dict[str, Any]],
        mcp_servers: list[dict[str, Any]],
        command_rules: list[dict[str, Any]] | None = None,
        tool_policies: list[dict[str, Any]] | None = None,
        policy_settings: dict[str, Any] | None = None,
        runtime: dict[str, Any] | None = None,
        secrets: dict[str, str | None] | None = None,
    ) -> None:
        """把 settings.json 的配置同步成数据库投影。

        只覆盖配置字段；``last_tested_*`` 等运行结果由测试流程单独维护。
        """

        provider_fields = {
            "name",
            "base_url",
            "protocol",
            "model",
            "context_window",
            "max_output_tokens",
            "context_budget_tokens",
            "context_source",
            "input_price_per_million",
            "output_price_per_million",
            "reasoning_effort",
            "embedding_base_url",
            "embedding_model",
            "supports_tool_list_change",
            "is_default",
            "enabled",
        }
        model_fields = {
            "display_name",
            "protocol",
            "context_window",
            "max_output_tokens",
            "context_budget_tokens",
            "context_source",
            "input_price_per_million",
            "output_price_per_million",
            "reasoning_mode",
            "reasoning_effort",
            "reasoning_budget_tokens",
            "extra_body_json",
            "supports_tools",
            "enabled",
            "is_default",
        }
        mcp_fields = {
            "name",
            "description",
            "command",
            "args",
            "enabled",
            "approval_mode",
            "allowed_tools",
            "trust_readonly_annotations",
            "timeout_seconds",
            "preset_id",
            "workspace_id",
        }
        with self._sf() as session:
            provider_ids = [item["id"] for item in providers]
            existing_providers = {
                item.id: item
                for item in session.scalars(select(ModelProviderRecord))
            }
            for payload in providers:
                record = existing_providers.get(payload["id"])
                values = {
                    key: value for key, value in payload.items() if key in provider_fields
                }
                if record is None:
                    record = ModelProviderRecord(id=payload["id"], **values)
                    session.add(record)
                else:
                    for key, value in values.items():
                        setattr(record, key, value)
                session.flush()
                models = payload.get("models", [])
                existing_models = {
                    item.model_id: item
                    for item in session.scalars(
                        select(ProviderModelRecord).where(
                            ProviderModelRecord.provider_id == record.id
                        )
                    )
                }
                keep: list[str] = []
                for entry in models:
                    model_id = entry["model_id"]
                    keep.append(model_id)
                    model_record = existing_models.get(model_id)
                    model_values = {
                        key: value
                        for key, value in entry.items()
                        if key in model_fields
                    }
                    if model_record is None:
                        session.add(
                            ProviderModelRecord(
                                id=str(uuid.uuid4()),
                                provider_id=record.id,
                                model_id=model_id,
                                **model_values,
                            )
                        )
                    else:
                        for key, value in model_values.items():
                            setattr(model_record, key, value)
                        model_record.updated_at = _now()
                if keep:
                    session.execute(
                        delete(ProviderModelRecord).where(
                            ProviderModelRecord.provider_id == record.id,
                            ProviderModelRecord.model_id.not_in(keep),
                        )
                    )
                else:
                    session.execute(
                        delete(ProviderModelRecord).where(
                            ProviderModelRecord.provider_id == record.id
                        )
                    )
            if provider_ids:
                session.execute(
                    delete(ModelProviderRecord).where(
                        ModelProviderRecord.id.not_in(provider_ids)
                    )
                )
            else:
                session.execute(delete(ModelProviderRecord))

            mcp_ids = [item["id"] for item in mcp_servers]
            existing_mcp = {
                item.id: item for item in session.scalars(select(McpServerRecord))
            }
            for payload in mcp_servers:
                record = existing_mcp.get(payload["id"])
                values = {
                    key: value for key, value in payload.items() if key in mcp_fields
                }
                if record is None:
                    session.add(McpServerRecord(id=payload["id"], **values))
                else:
                    for key, value in values.items():
                        setattr(record, key, value)
                    record.updated_at = _now()
            if mcp_ids:
                session.execute(
                    delete(McpServerRecord).where(
                        McpServerRecord.id.not_in(mcp_ids)
                    )
                )
            else:
                session.execute(delete(McpServerRecord))

            if command_rules is not None or tool_policies is not None:
                self._apply_policy_projection(
                    session,
                    command_rules=command_rules,
                    tool_policies=tool_policies,
                    policy_settings=policy_settings or {},
                )
            if runtime is not None:
                self._apply_runtime_projection(session, runtime)
            if secrets:
                for ref, ciphertext in secrets.items():
                    record = session.get(SecretRecord, ref)
                    if ciphertext is None:
                        if record is not None:
                            session.delete(record)
                        continue
                    if record is None:
                        session.add(
                            SecretRecord(ref=ref, ciphertext=ciphertext)
                        )
                    else:
                        record.ciphertext = ciphertext
                        record.rotated_at = _now()
            session.commit()

    def _apply_policy_projection(
        self,
        session: Any,
        *,
        command_rules: list[dict[str, Any]] | None,
        tool_policies: list[dict[str, Any]] | None,
        policy_settings: dict[str, Any],
    ) -> None:
        existing_settings = load_payload(
            session, "app_settings", "default", _POLICY_NAMESPACE
        )
        revision = int(existing_settings.get("revision", 0) or 0)
        tool_revision = int(
            existing_settings.get("tool_policy_revision", 0) or 0
        )
        changed = False
        tools_changed = False

        if command_rules is not None:
            current = list(
                session.scalars(
                    select(CommandPolicyRuleRecord).order_by(
                        CommandPolicyRuleRecord.created_at,
                        CommandPolicyRuleRecord.id,
                    )
                )
            )

            def signature(item: Any) -> tuple:
                return (
                    item.name,
                    item.description,
                    bool(item.enabled),
                    item.effect,
                    tuple(item.tools or ()),
                    json.dumps(item.host_scope or {}, sort_keys=True, default=str),
                    json.dumps(item.matcher or {}, sort_keys=True, default=str),
                    int(item.version or 1),
                    item.reason,
                    item.created_by,
                )

            before = tuple(signature(item) for item in current)
            after = tuple(
                (
                    item["name"],
                    item.get("description"),
                    bool(item.get("enabled", True)),
                    item["effect"],
                    tuple(item.get("tools") or ()),
                    json.dumps(
                        item.get("host_scope") or {},
                        sort_keys=True,
                        default=str,
                    ),
                    json.dumps(
                        item.get("matcher") or {},
                        sort_keys=True,
                        default=str,
                    ),
                    int(item.get("version", 1) or 1),
                    item["reason"],
                    item.get("created_by", "local-user"),
                )
                for item in command_rules
            )
            changed = changed or before != after
            created_at = {item.id: item.created_at for item in current}
            session.execute(delete(CommandPolicyRuleRecord))
            for item in command_rules:
                session.add(
                    CommandPolicyRuleRecord(
                        id=item["id"],
                        name=item["name"],
                        description=item.get("description"),
                        enabled=bool(item.get("enabled", True)),
                        effect=item["effect"],
                        tools=list(item.get("tools") or []),
                        host_scope=dict(item.get("host_scope") or {}),
                        matcher=dict(item.get("matcher") or {}),
                        matcher_version=int(item.get("matcher_version", 1) or 1),
                        reason=item["reason"],
                        version=int(item.get("version", 1) or 1),
                        created_by=item.get("created_by", "local-user"),
                        created_at=created_at.get(item["id"]) or _now(),
                        updated_at=_now(),
                    )
                )

        if tool_policies is not None:
            current_tools = {
                item.tool_name: (
                    item.effect,
                    item.risk_threshold,
                    bool(item.enabled),
                    item.note,
                )
                for item in session.scalars(select(ToolPolicyRecord))
            }
            next_tools = {
                item["tool_name"]: (
                    item["effect"],
                    item.get("risk_threshold"),
                    bool(item.get("enabled", True)),
                    item.get("note"),
                )
                for item in tool_policies
            }
            tools_changed = current_tools != next_tools
            session.execute(delete(ToolPolicyRecord))
            for item in tool_policies:
                session.add(
                    ToolPolicyRecord(
                        id=str(uuid.uuid4()),
                        tool_name=item["tool_name"],
                        effect=item["effect"],
                        risk_threshold=item.get("risk_threshold"),
                        enabled=bool(item.get("enabled", True)),
                        note=item.get("note"),
                    )
                )

        enforcement = str(
            policy_settings.get(
                "enforcement", existing_settings.get("enforcement", "enforce")
            )
        )
        strict = bool(
            policy_settings.get("strict", existing_settings.get("strict", False))
        )
        enabled = bool(
            policy_settings.get("enabled", existing_settings.get("enabled", True))
        )
        settings_changed = (
            enforcement != existing_settings.get("enforcement", "enforce")
            or strict != bool(existing_settings.get("strict", False))
            or enabled != bool(existing_settings.get("enabled", True))
        )
        if changed or settings_changed:
            revision += 1
        if tools_changed:
            tool_revision += 1
        save_payload(
            session,
            "app_settings",
            "default",
            _POLICY_NAMESPACE,
            {
                "revision": revision,
                "enforcement": enforcement,
                "strict": strict,
                "enabled": enabled,
                "tool_policy_revision": tool_revision,
            },
        )

    def _apply_runtime_projection(
        self, session: Any, runtime: dict[str, Any]
    ) -> None:
        record = session.get(AppSettingsRecord, "default")
        if record is None:
            record = AppSettingsRecord(id="default")
            session.add(record)
        for key, value in (runtime.get("columns") or {}).items():
            setattr(record, key, value)
        record.updated_at = _now()
        save_payload(
            session,
            "app_settings",
            "default",
            _RUNTIME_NAMESPACE,
            dict(runtime.get("extras") or {}),
        )

    def get_runtime_overrides(self) -> dict[str, Any]:
        with self._sf() as session:
            return load_payload(
                session, "app_settings", "default", _RUNTIME_NAMESPACE
            )

    def create_app_settings(self, **fields: Any) -> AppSettingsRecord:
        with self._sf() as session:
            record = AppSettingsRecord(id="default", **fields)
            session.add(record)
            session.commit()
            return record

    def update_app_settings(self, **fields: Any) -> AppSettingsRecord | None:
        with self._sf() as session:
            record = session.get(AppSettingsRecord, "default")
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

