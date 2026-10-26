"""模型服务、服务器、自定义工具、MCP 与全局配置。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import delete, func, select, update

from core.db import (
    AppSettingsRecord,
    CustomToolRecord,
    McpServerRecord,
    ModelProviderRecord,
    ProviderModelRecord,
    SessionRecord,
)
from ops_agent.db.models import (
    AccessNodeRecord,
    ConnectionLinkRecord,
    InteractionProfileRecord,
    ServerTargetRecord,
)
from ops_agent.repositories.base import _now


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

    def count_sessions_using_model_entry(self, entry_id: str) -> int:
        with self._sf() as session:
            return int(
                session.scalar(
                    select(func.count())
                    .select_from(SessionRecord)
                    .where(SessionRecord.model_entry_id == entry_id)
                )
                or 0
            )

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

