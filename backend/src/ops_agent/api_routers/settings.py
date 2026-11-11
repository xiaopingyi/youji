"""模型服务、服务器、工具目录与全局配置路由。"""

from __future__ import annotations

import time

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request

from agent_ext_workspace.workspaces import WorkspaceError, select_workspace_folders
from ops_agent.api_deps import ApiDeps
from ops_agent.external_tools import _local_request
from ops_agent.api_models import (
    AccessNodeCreateRequest,
    AccessNodeUpdateRequest,
    CommandPolicyEnforcementRequest,
    CommandPolicyRuleCreateRequest,
    CommandPolicyRuleUpdateRequest,
    CommandPolicyTestRequest,
    ToolPolicyUpdateRequest,
    ConnectSessionRequest,
    ConnectionGroupDeleteRequest,
    ConnectionGroupRenameRequest,
    ConnectionLinkCreateRequest,
    ConnectionLinkUpdateRequest,
    CustomToolCreateRequest,
    InteractionProfileCreateRequest,
    InteractionProfileUpdateRequest,
    InteractionRecordingStartRequest,
    CustomToolTestRequest,
    CustomToolUpdateRequest,
    DefaultsUpdateRequest,
    EmbeddingSettingsUpdateRequest,
    EmbeddingTestRequest,
    LocalSettingsPayload,
    McpPresetInstallRequest,
    McpServerCreateRequest,
    McpServerDuplicateRequest,
    McpServerUpdateRequest,
    ModelProviderCreateRequest,
    ModelProviderUpdateRequest,
    ModelCandidatesFetchRequest,
    ProviderModelAddRequest,
    ProviderModelUpdateRequest,
    ServerTargetCreateRequest,
    ServerTargetUpdateRequest,
    SshConfigImportRequest,
)
from ops_agent.command_policy_service import CommandPolicyService
from core.custom_tools import CustomToolService
from core.mcp_service import McpSettingsService
from ops_agent.settings_service import SettingsService


def _enqueue_auto_scan(deps: ApiDeps, target_id: str) -> None:
    """连接测试成功后才触发快扫；外部终端启动不会走到这里。"""
    try:
        from ops_agent.ops.jobs import enqueue_scan

        repo = deps.get_repo()
        record = repo.get_server_target(target_id)
        if record is None:
            return
        bucket = int(time.time() // 1800)
        for workspace_id in repo.projects_for_resource(record.alias):
            enqueue_scan(
                repo,
                workspace_id=workspace_id,
                server_ids=[record.alias],
                mode="quick",
                idempotency_key=(
                    f"auto-quick:{workspace_id}:{record.alias}:{bucket}"
                ),
            )
    except Exception:
        # 连接测试本身已成功；快扫入队失败不能把测试结果改成失败。
        return


def build_settings_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["settings"])
    @router.get("/api/settings/status")
    def settings_status(service: SettingsService = Depends(deps.get_settings_service)) -> dict[str, Any]:
        return service.get_status()

    @router.get("/api/settings/model-providers")
    def list_model_providers(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> list[dict[str, Any]]:
        return service.list_providers()

    @router.post("/api/settings/model-providers", status_code=201)
    def create_model_provider(
        request: ModelProviderCreateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(lambda: service.create_provider(request.model_dump()))
        deps.invalidate_runtime()
        return result

    @router.put("/api/settings/model-providers/{provider_id}")
    def update_model_provider(
        provider_id: str,
        request: ModelProviderUpdateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.update_provider(provider_id, request.model_dump(exclude_unset=True))
        )
        deps.invalidate_runtime()
        return result

    @router.post("/api/settings/model-providers/{provider_id}/detect")
    def detect_model_provider(
        provider_id: str,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.detect_provider_capabilities(provider_id)
        )
        deps.invalidate_runtime()
        return result

    @router.get("/api/settings/model-providers/{provider_id}/models")
    def list_provider_models(
        provider_id: str,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> list[dict[str, Any]]:
        return service.list_provider_models(provider_id)

    @router.post("/api/settings/model-candidates/fetch")
    def fetch_model_candidates(
        request: ModelCandidatesFetchRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        return deps.settings_action(
            lambda: service.fetch_model_candidates(
                request.model_dump(exclude_unset=True)
            )
        )

    @router.post("/api/settings/model-providers/{provider_id}/models/fetch")
    def fetch_provider_models(
        provider_id: str,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        return deps.settings_action(
            lambda: service.fetch_provider_models(provider_id)
        )

    @router.post(
        "/api/settings/model-providers/{provider_id}/models", status_code=201
    )
    def add_provider_models(
        provider_id: str,
        request: ProviderModelAddRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.add_provider_models(
                provider_id, [item.model_dump() for item in request.models]
            )
        )
        deps.invalidate_runtime()
        return result

    @router.put("/api/settings/model-entries/{entry_id}")
    def update_provider_model_entry(
        entry_id: str,
        request: ProviderModelUpdateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.update_provider_model_entry(
                entry_id, request.model_dump(exclude_unset=True)
            )
        )
        deps.invalidate_runtime()
        return result

    @router.delete("/api/settings/model-entries/{entry_id}")
    def delete_provider_model_entry(
        entry_id: str,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.delete_provider_model_entry(entry_id)
        )
        deps.invalidate_runtime()
        return result

    @router.post("/api/settings/model-entries/{entry_id}/test")
    def test_provider_model_entry(
        entry_id: str,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        return deps.settings_action(
            lambda: service.test_provider_model_entry(entry_id)
        )

    @router.post("/api/settings/model-entries/{entry_id}/set-default")
    def set_default_provider_model_entry(
        entry_id: str,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.set_default_provider_model(entry_id)
        )
        deps.invalidate_runtime()
        return result

    @router.delete("/api/settings/model-providers/{provider_id}")
    def delete_model_provider(
        provider_id: str, service: SettingsService = Depends(deps.get_settings_service)
    ) -> dict[str, Any]:
        deps.settings_action(lambda: service.delete_provider(provider_id))
        deps.invalidate_runtime()
        return {"id": provider_id, "deleted": True}

    @router.post("/api/settings/model-providers/{provider_id}/set-default")
    def set_default_model_provider(
        provider_id: str, service: SettingsService = Depends(deps.get_settings_service)
    ) -> dict[str, Any]:
        result = deps.settings_action(lambda: service.set_default_provider(provider_id))
        deps.invalidate_runtime()
        return result

    @router.post("/api/settings/model-providers/{provider_id}/test")
    def test_model_provider(
        provider_id: str, service: SettingsService = Depends(deps.get_settings_service)
    ) -> dict[str, Any]:
        return deps.settings_action(lambda: service.test_provider(provider_id))

    @router.get("/api/settings/interaction-profiles")
    def list_interaction_profiles(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> list[dict[str, Any]]:
        return service.list_interaction_profiles()

    @router.post("/api/settings/interaction-profiles", status_code=201)
    def create_interaction_profile(
        request: InteractionProfileCreateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.create_interaction_profile(request.model_dump())
        )
        deps.invalidate_runtime()
        return result

    @router.put("/api/settings/interaction-profiles/{profile_id}")
    def update_interaction_profile(
        profile_id: str,
        request: InteractionProfileUpdateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.update_interaction_profile(
                profile_id, request.model_dump(exclude_unset=True)
            )
        )
        deps.invalidate_runtime()
        return result

    @router.delete("/api/settings/interaction-profiles/{profile_id}")
    def delete_interaction_profile(
        profile_id: str,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        deps.settings_action(lambda: service.delete_interaction_profile(profile_id))
        deps.invalidate_runtime()
        return {"id": profile_id, "deleted": True}

    @router.get("/api/settings/servers")
    def list_server_targets(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> list[dict[str, Any]]:
        return service.list_servers()

    @router.post("/api/settings/servers", status_code=201)
    def create_server_target(
        request: ServerTargetCreateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(lambda: service.create_server(request.model_dump()))
        deps.invalidate_runtime()
        return result

    @router.put("/api/settings/servers/{target_id}")
    def update_server_target(
        target_id: str,
        request: ServerTargetUpdateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.update_server(target_id, request.model_dump(exclude_unset=True))
        )
        deps.invalidate_runtime()
        return result

    @router.delete("/api/settings/servers/{target_id}")
    def delete_server_target(
        target_id: str, service: SettingsService = Depends(deps.get_settings_service)
    ) -> dict[str, Any]:
        deps.settings_action(lambda: service.delete_server(target_id))
        deps.invalidate_runtime()
        return {"id": target_id, "deleted": True}

    @router.post("/api/settings/servers/{target_id}/test")
    def test_server_target(
        target_id: str, service: SettingsService = Depends(deps.get_settings_service)
    ) -> dict[str, Any]:
        result = service.test_server(target_id)
        if result.get("ok"):
            _enqueue_auto_scan(deps, target_id)
        return result

    @router.post("/api/settings/servers/test-all")
    def test_all_server_targets(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        return service.test_all_servers()

    @router.post("/api/settings/servers/{target_id}/connect")
    def connect_server_target(
        target_id: str,
        request: ConnectSessionRequest,
        http_request: Request,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        from ops_agent.connect_session import (
            build_connect_spec,
            launch_default_terminal,
        )
        from ops_agent.settings_service import SettingsError

        try:
            spec = build_connect_spec(service, target_id, request.link_id)
            spec["launched"] = False
            if request.launch:
                host = http_request.client.host if http_request.client else ""
                if host not in {"127.0.0.1", "::1", "localhost"}:
                    raise SettingsError("只能在 API 所在机器打开默认终端")
                launch_default_terminal(str(spec["script_path"]))
                spec["launched"] = True
            spec.pop("script_path", None)
            return spec
        except (SettingsError, RuntimeError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post(
        "/api/settings/servers/{target_id}/recordings", status_code=201
    )
    def start_interaction_recording(
        target_id: str,
        request: InteractionRecordingStartRequest,
        http_request: Request,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        from ops_agent.connect_session import launch_default_terminal
        from ops_agent.interaction_recorder import (
            build_recording_spec,
            create_recording,
            fail_recording,
        )
        from ops_agent.settings_service import SettingsError

        recording_id: str | None = None
        try:
            target = service.resolve_target_runtime(target_id)
            if (getattr(target, "compat_mode", "native") or "native") != "native_tssh":
                raise SettingsError(
                    "当前只支持录制使用本机 tssh 配置的服务器（原生 tssh 模式）"
                )
            recording = create_recording(target_id, target.alias)
            recording_id = recording["recording_id"]
            spec = build_recording_spec(target_id, recording_id)
            spec["target_alias"] = target.alias
            spec["launched"] = False
            if request.launch:
                host = http_request.client.host if http_request.client else ""
                if host not in {"127.0.0.1", "::1", "localhost"}:
                    raise SettingsError("只能在 API 所在机器打开默认终端录屏")
                launch_default_terminal(spec["script_path"])
                spec["launched"] = True
            spec.pop("script_path", None)
            return spec
        except (SettingsError, RuntimeError) as exc:
            if recording_id:
                fail_recording(recording_id, str(exc))
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/api/settings/interaction-recordings/{recording_id}")
    def get_interaction_recording(recording_id: str) -> dict[str, Any]:
        from ops_agent.interaction_recorder import read_recording

        try:
            return read_recording(recording_id)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/api/settings/ssh-config/hosts")
    def list_ssh_config_hosts(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        return service.list_ssh_config_hosts()

    @router.post("/api/settings/ssh-config/import", status_code=201)
    def import_ssh_config_hosts(
        request: SshConfigImportRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.import_ssh_config(
                request.aliases, request.group_name
            )
        )
        deps.invalidate_runtime()
        return result

    @router.get("/api/settings/access-nodes")
    def list_access_nodes(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> list[dict[str, Any]]:
        return service.list_access_nodes()

    @router.post("/api/settings/access-nodes", status_code=201)
    def create_access_node(
        request: AccessNodeCreateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.create_access_node(request.model_dump())
        )
        deps.invalidate_runtime()
        return result

    @router.put("/api/settings/access-nodes/{node_id}")
    def update_access_node(
        node_id: str,
        request: AccessNodeUpdateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.update_access_node(
                node_id, request.model_dump(exclude_unset=True)
            )
        )
        deps.invalidate_runtime()
        return result

    @router.delete("/api/settings/access-nodes/{node_id}")
    def delete_access_node(
        node_id: str, service: SettingsService = Depends(deps.get_settings_service)
    ) -> dict[str, Any]:
        deps.settings_action(lambda: service.delete_access_node(node_id))
        deps.invalidate_runtime()
        return {"id": node_id, "deleted": True}

    @router.get("/api/settings/connections")
    def list_connections(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> list[dict[str, Any]]:
        return service.list_connections()

    @router.post("/api/settings/connections", status_code=201)
    def create_connection_link(
        request: ConnectionLinkCreateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.create_connection_link(request.model_dump())
        )
        deps.invalidate_runtime()
        return result

    @router.put("/api/settings/connections/{link_id}")
    def update_connection_link(
        link_id: str,
        request: ConnectionLinkUpdateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.update_connection_link(
                link_id, request.model_dump(exclude_unset=True)
            )
        )
        deps.invalidate_runtime()
        return result

    @router.delete("/api/settings/connections/{link_id}")
    def delete_connection_link(
        link_id: str, service: SettingsService = Depends(deps.get_settings_service)
    ) -> dict[str, Any]:
        deps.settings_action(lambda: service.delete_connection_link(link_id))
        deps.invalidate_runtime()
        return {"id": link_id, "deleted": True}

    @router.post("/api/settings/connections/{link_id}/test")
    def test_connection_link(
        link_id: str, service: SettingsService = Depends(deps.get_settings_service)
    ) -> dict[str, Any]:
        return deps.settings_action(lambda: service.test_connection(link_id))

    @router.get("/api/settings/connection-groups")
    def list_connection_groups(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> list[dict[str, Any]]:
        return service.list_connection_groups()

    @router.post("/api/settings/connection-groups/rename")
    def rename_connection_group(
        request: ConnectionGroupRenameRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.rename_connection_group(
                request.from_name, request.to_name
            )
        )
        deps.invalidate_runtime()
        return result

    @router.post("/api/settings/connection-groups/delete")
    def delete_connection_group(
        request: ConnectionGroupDeleteRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.delete_connection_group(request.name)
        )
        deps.invalidate_runtime()
        return result

    @router.get("/api/settings/custom-tools")
    def list_custom_tools(
        service: CustomToolService = Depends(deps.get_custom_tool_service),
    ) -> list[dict[str, Any]]:
        return service.list_tools()

    @router.post("/api/settings/custom-tools", status_code=201)
    def create_custom_tool(
        request: CustomToolCreateRequest,
        service: CustomToolService = Depends(deps.get_custom_tool_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(lambda: service.create_tool(request.model_dump()))
        deps.invalidate_tool_catalog()
        return result

    @router.put("/api/settings/custom-tools/{tool_id}")
    def update_custom_tool(
        tool_id: str,
        request: CustomToolUpdateRequest,
        service: CustomToolService = Depends(deps.get_custom_tool_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.update_tool(tool_id, request.model_dump(exclude_unset=True))
        )
        deps.invalidate_tool_catalog()
        return result

    @router.delete("/api/settings/custom-tools/{tool_id}")
    def delete_custom_tool(
        tool_id: str, service: CustomToolService = Depends(deps.get_custom_tool_service)
    ) -> dict[str, Any]:
        deps.settings_action(lambda: service.delete_tool(tool_id))
        deps.invalidate_tool_catalog()
        return {"id": tool_id, "deleted": True}

    @router.post("/api/settings/custom-tools/{tool_id}/test")
    def test_custom_tool(
        tool_id: str,
        request: CustomToolTestRequest,
        service: CustomToolService = Depends(deps.get_custom_tool_service),
    ) -> dict[str, Any]:
        return deps.settings_action(
            lambda: service.test_tool(tool_id, request.arguments)
        )

    @router.get("/api/settings/mcp-servers")
    def list_mcp_servers(
        service: McpSettingsService = Depends(deps.get_mcp_service),
    ) -> list[dict[str, Any]]:
        return service.list_servers()

    @router.get("/api/settings/mcp-presets")
    def list_mcp_presets(
        service: McpSettingsService = Depends(deps.get_mcp_service),
    ) -> list[dict[str, Any]]:
        return service.list_presets()

    @router.post("/api/settings/mcp-presets/{preset_id}/install", status_code=201)
    def install_mcp_preset(
        preset_id: str,
        request: McpPresetInstallRequest,
        service: McpSettingsService = Depends(deps.get_mcp_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.install_preset(preset_id, request.values, request.name)
        )
        deps.invalidate_mcp_catalog()
        return result

    @router.post("/api/settings/mcp-servers", status_code=201)
    def create_mcp_server(
        request: McpServerCreateRequest,
        service: McpSettingsService = Depends(deps.get_mcp_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(lambda: service.create_server(request.model_dump()))
        deps.invalidate_mcp_catalog()
        return result

    @router.put("/api/settings/mcp-servers/{server_id}")
    def update_mcp_server(
        server_id: str,
        request: McpServerUpdateRequest,
        service: McpSettingsService = Depends(deps.get_mcp_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.update_server(server_id, request.model_dump(exclude_unset=True))
        )
        deps.invalidate_mcp_catalog()
        return result

    @router.post(
        "/api/settings/mcp-servers/{server_id}/duplicate", status_code=201
    )
    def duplicate_mcp_server(
        server_id: str,
        request: McpServerDuplicateRequest,
        service: McpSettingsService = Depends(deps.get_mcp_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.duplicate_server(server_id, request.name)
        )
        deps.invalidate_mcp_catalog()
        return result

    @router.delete("/api/settings/mcp-servers/{server_id}")
    def delete_mcp_server(
        server_id: str, service: McpSettingsService = Depends(deps.get_mcp_service)
    ) -> dict[str, Any]:
        deps.settings_action(lambda: service.delete_server(server_id))
        deps.invalidate_mcp_catalog()
        return {"id": server_id, "deleted": True}

    @router.post("/api/settings/mcp-servers/{server_id}/discover")
    def discover_mcp_tools(
        server_id: str, service: McpSettingsService = Depends(deps.get_mcp_service)
    ) -> list[dict[str, Any]]:
        return deps.settings_action(lambda: service.discover(server_id))


    @router.get("/api/tools/catalog")
    def get_tool_catalog() -> dict[str, Any]:
        return deps.tool_catalog_payload()

    @router.get("/api/settings/embedding")
    def get_embedding_settings(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        return service.get_embedding_settings()

    @router.put("/api/settings/embedding")
    def update_embedding_settings(
        request: EmbeddingSettingsUpdateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.update_embedding_settings(request.model_dump(exclude_unset=True))
        )
        deps.invalidate_runtime()
        return result

    @router.post("/api/settings/embedding/test")
    def test_embedding_settings(
        request: EmbeddingTestRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        return deps.settings_action(
            lambda: service.test_embedding_settings(request.model_dump(exclude_unset=True))
        )

    @router.get("/api/settings/defaults")
    def get_defaults(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        return service.get_defaults()

    @router.get("/api/settings/local")
    def get_local_settings(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        return service.get_local_settings()

    @router.post("/api/settings/local/pick-folder")
    def pick_local_folder(http_request: Request) -> dict[str, Any]:
        if not _local_request(http_request):
            raise HTTPException(
                status_code=403,
                detail="系统文件夹选择仅允许本地回环客户端及本地 Origin",
            )
        try:
            return {
                "paths": select_workspace_folders("选择授权目录", multiple=False)
            }
        except WorkspaceError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.put("/api/settings/local")
    def update_local_settings(
        request: LocalSettingsPayload,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.update_local_settings(request.model_dump())
        )
        deps.invalidate_runtime()
        return result

    @router.get("/api/models")
    def list_available_models(
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> list[dict[str, Any]]:
        return service.list_enabled_models()

    @router.put("/api/settings/defaults")
    def update_defaults(
        request: DefaultsUpdateRequest,
        service: SettingsService = Depends(deps.get_settings_service),
    ) -> dict[str, Any]:
        result = deps.settings_action(
            lambda: service.update_defaults(request.model_dump(exclude_unset=True))
        )
        deps.invalidate_runtime()
        return result

    def policy_service() -> CommandPolicyService:
        return CommandPolicyService(
            deps.get_repo(), deps.get_config_service()
        )

    @router.get("/api/settings/command-policy")
    def get_command_policy() -> dict[str, Any]:
        return policy_service().payload()

    @router.get("/api/settings/command-policy/observability")
    def get_command_policy_observability(days: int = 7) -> dict[str, Any]:
        return policy_service().observability(days)

    @router.patch("/api/settings/command-policy/enforcement")
    def update_command_policy_enforcement(
        request: CommandPolicyEnforcementRequest,
    ) -> dict[str, Any]:
        try:
            result = policy_service().update_enforcement(
                **request.model_dump(exclude_unset=True)
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        deps.invalidate_runtime()
        return result

    @router.post("/api/settings/command-policy/rules", status_code=201)
    def create_command_policy_rule(
        request: CommandPolicyRuleCreateRequest,
    ) -> dict[str, Any]:
        try:
            result = policy_service().create_rule(request.model_dump())
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        deps.invalidate_runtime()
        return result

    @router.patch("/api/settings/command-policy/rules/{rule_id}")
    def update_command_policy_rule(
        rule_id: str,
        request: CommandPolicyRuleUpdateRequest,
    ) -> dict[str, Any]:
        try:
            result = policy_service().update_rule(
                rule_id, request.model_dump(exclude_unset=True)
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if result is None:
            raise HTTPException(status_code=404, detail="规则不存在")
        deps.invalidate_runtime()
        return result

    @router.post("/api/settings/command-policy/rules/{rule_id}/toggle")
    def toggle_command_policy_rule(rule_id: str, enabled: bool = True) -> dict[str, Any]:
        result = policy_service().toggle_rule(rule_id, enabled=enabled)
        if result is None:
            raise HTTPException(status_code=404, detail="规则不存在")
        deps.invalidate_runtime()
        return result

    @router.delete("/api/settings/command-policy/rules/{rule_id}")
    def delete_command_policy_rule(rule_id: str) -> dict[str, Any]:
        if not policy_service().delete_rule(rule_id):
            raise HTTPException(status_code=404, detail="规则不存在")
        deps.invalidate_runtime()
        return {"deleted": True}

    @router.post("/api/settings/command-policy/test")
    def test_command_policy(request: CommandPolicyTestRequest) -> dict[str, Any]:
        try:
            return policy_service().test(request.model_dump())
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/api/settings/tool-policy")
    def get_tool_policy() -> dict[str, Any]:
        return policy_service().tool_policy_payload()

    @router.put("/api/settings/tool-policy/{tool_name}")
    def update_tool_policy(
        tool_name: str, request: ToolPolicyUpdateRequest
    ) -> dict[str, Any]:
        try:
            result = policy_service().update_tool_policy(
                tool_name, request.model_dump()
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        deps.invalidate_runtime()
        return result

    @router.delete("/api/settings/tool-policy/{tool_name}")
    def delete_tool_policy(tool_name: str) -> dict[str, Any]:
        try:
            deleted = policy_service().delete_tool_policy(tool_name)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if not deleted:
            raise HTTPException(status_code=404, detail="该工具没有自定义策略")
        deps.invalidate_runtime()
        return {"deleted": True, "tool_name": tool_name}

    @router.post("/api/settings/tool-policy/reset")
    def reset_tool_policies() -> dict[str, Any]:
        deleted = policy_service().reset_tool_policies()
        deps.invalidate_runtime()
        return {"deleted": deleted}

    return router
