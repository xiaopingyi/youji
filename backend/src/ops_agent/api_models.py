"""API 请求模型（Pydantic）。"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import AliasChoices, BaseModel, ConfigDict, Field


class CreateSessionRequest(BaseModel):
    title: str | None = None
    model_provider_id: str | None = None
    model_entry_id: str | None = None
    workspace_id: str | None = None
    project_alias: str | None = None
    project_aliases: list[str] = Field(default_factory=list, max_length=64)
    permission_mode: str = Field(default="auto", pattern="^(full|auto|always_ask)$")
    plan_approval: bool = False
    goal_mode: bool = False
    goal_max_rounds: int = Field(default=10, ge=1, le=100)
    share_memory: bool = True


class SessionUpdateRequest(BaseModel):
    title: str | None = Field(default=None, max_length=200)
    pinned: bool | None = None
    model_provider_id: str | None = None
    model_entry_id: str | None = None
    workspace_id: str | None = None
    project_alias: str | None = None
    project_aliases: list[str] | None = Field(default=None, max_length=64)
    permission_mode: str | None = Field(default=None, pattern="^(full|auto|always_ask)$")
    plan_approval: bool | None = None
    goal_mode: bool | None = None
    goal_max_rounds: int | None = Field(default=None, ge=1, le=100)
    share_memory: bool | None = None
    skill_item_ids: list[str] | None = None
    mcp_server_ids: list[str] | None = None


class AttachmentCreateRequest(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    content_type: str | None = Field(default=None, max_length=128)
    data_base64: str = Field(min_length=1, max_length=20_000_000)


class CreateRunRequest(BaseModel):
    question: str = Field(min_length=1, max_length=4000)
    agent_id: str | None = None
    attachment_ids: list[str] = Field(default_factory=list, max_length=10)


class EditMessageRequest(BaseModel):
    content: str = Field(min_length=1, max_length=4000)


class MessageFeedbackRequest(BaseModel):
    rating: str = Field(pattern="^(up|down)$")
    reasons: list[str] = Field(default_factory=list, max_length=8)
    comment: str | None = Field(default=None, max_length=1000)


class EditQueuedRunRequest(BaseModel):
    content: str = Field(min_length=1, max_length=4000)


class MoveQueuedRunRequest(BaseModel):
    direction: str = Field(pattern="^(up|down)$")


class RestoreFileCheckpointRequest(BaseModel):
    force: bool = False


class DecisionRequest(BaseModel):
    decision: str = Field(pattern="^(approved|rejected)$")
    decided_by: str = Field(default="local-user", max_length=64)
    lease_minutes: int = Field(default=0, ge=0, le=60)
    remember_roots: bool = False
    grant_directory: bool = False
    always_allow: bool = False


class ClientToolResultRequest(BaseModel):
    content: str = Field(default="", max_length=200_000)
    is_error: bool = False


class DocumentCreateRequest(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    content: str = Field(min_length=1, max_length=200_000)
    visibility: str = Field(default="public", pattern="^(public|restricted)$")
    workspace_id: str | None = Field(default=None, max_length=36)


class KnowledgeSearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=2000)
    top_k: int = Field(default=5, ge=1, le=10)
    visibility: str | None = Field(default=None, pattern="^(public|restricted)$")
    workspace_id: str | None = Field(default=None, max_length=36)


class MemoryCreateRequest(BaseModel):
    content: str = Field(min_length=4, max_length=2000)
    kind: str = Field(default="fact", pattern="^(fact|preference|decision)$")
    entity: str = Field(default="项目", min_length=1, max_length=100)
    predicate: str = Field(default="备注", min_length=1, max_length=100)
    environment_alias: str | None = Field(default=None, max_length=64)


class MemoryConfirmRequest(BaseModel):
    revision_id: str | None = Field(default=None, max_length=36)


class ProjectContextSearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=2000)
    types: list[str] = Field(
        default_factory=lambda: ["memory", "knowledge", "history"]
    )
    limit: int = Field(default=6, ge=1, le=10)
    per_type_limit: int = Field(default=3, ge=1, le=10)
    environment_alias: str | None = Field(default=None, max_length=64)


class LibraryItemCreateRequest(BaseModel):
    kind: str = Field(pattern="^(prompt|skill)$")
    name: str = Field(min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=500)
    content: str = Field(min_length=1, max_length=100_000)
    permissions: dict[str, Any] | None = None


class LibraryItemUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=500)
    content: str | None = Field(default=None, min_length=1, max_length=100_000)
    permissions: dict[str, Any] | None = None


class AgentCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=500)
    draft_config: dict[str, Any] = Field(default_factory=dict)


class AgentUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=500)
    draft_config: dict[str, Any] | None = None


class ModelProviderCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    base_url: str = Field(min_length=1, max_length=500)
    api_key: str | None = Field(default=None, max_length=1000)
    protocol: str = Field(default="openai", pattern="^(openai|anthropic)$")
    model: str | None = Field(default=None, max_length=200)
    context_window: int | None = Field(default=None, ge=1000, le=2_000_000)
    max_output_tokens: int | None = Field(default=None, ge=256, le=1_000_000)
    context_budget_tokens: int | None = Field(default=None, ge=0, le=2_000_000)
    input_price_per_million: float | None = Field(default=None, ge=0, le=10000)
    output_price_per_million: float | None = Field(default=None, ge=0, le=10000)
    reasoning_effort: str | None = Field(default=None, max_length=16)
    embedding_base_url: str | None = Field(default=None, max_length=500)
    embedding_api_key: str | None = Field(default=None, max_length=1000)
    embedding_model: str | None = Field(default=None, max_length=200)
    supports_tool_list_change: bool = True
    is_default: bool = False
    enabled: bool = True


class ModelProviderUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    base_url: str | None = Field(default=None, min_length=1, max_length=500)
    api_key: str | None = Field(default=None, max_length=1000)
    clear_api_key: bool = False
    protocol: str | None = Field(default=None, pattern="^(openai|anthropic)$")
    model: str | None = Field(default=None, max_length=200)
    context_window: int | None = Field(default=None, ge=1000, le=2_000_000)
    max_output_tokens: int | None = Field(default=None, ge=256, le=1_000_000)
    context_budget_tokens: int | None = Field(default=None, ge=0, le=2_000_000)
    input_price_per_million: float | None = Field(default=None, ge=0, le=10000)
    output_price_per_million: float | None = Field(default=None, ge=0, le=10000)
    reasoning_effort: str | None = Field(default=None, max_length=16)
    embedding_base_url: str | None = Field(default=None, max_length=500)
    embedding_api_key: str | None = Field(default=None, max_length=1000)
    clear_embedding_api_key: bool = False
    embedding_model: str | None = Field(default=None, max_length=200)
    supports_tool_list_change: bool | None = None
    is_default: bool | None = None
    enabled: bool | None = None


class ProviderModelDraft(BaseModel):
    model_id: str = Field(min_length=1, max_length=200)
    display_name: str | None = Field(default=None, max_length=200)
    protocol: str | None = Field(default=None, pattern="^(openai|anthropic)$")
    context_window: int | None = Field(default=None, ge=1000, le=2_000_000)
    max_output_tokens: int | None = Field(default=None, ge=256, le=1_000_000)
    context_budget_tokens: int | None = Field(default=None, ge=0, le=2_000_000)
    context_source: str | None = Field(default=None, max_length=16)
    input_price_per_million: float | None = Field(default=None, ge=0, le=10000)
    output_price_per_million: float | None = Field(default=None, ge=0, le=10000)
    reasoning_mode: str | None = Field(default=None, max_length=16)
    reasoning_effort: str | None = Field(default=None, max_length=16)
    reasoning_budget_tokens: int | None = Field(default=None, ge=0, le=200000)
    extra_body: dict[str, Any] | None = None
    supports_tools: bool | None = None
    enabled: bool = True


class ProviderModelAddRequest(BaseModel):
    models: list[ProviderModelDraft] = Field(min_length=1, max_length=100)


class ModelCandidatesFetchRequest(BaseModel):
    base_url: str = Field(min_length=1, max_length=500)
    api_key: str | None = Field(default=None, max_length=1000)
    protocol: str = Field(default="openai", pattern="^(openai|anthropic)$")
    provider_id: str | None = Field(default=None, max_length=64)


class ProviderModelUpdateRequest(BaseModel):
    display_name: str | None = Field(default=None, max_length=200)
    protocol: str | None = Field(default=None, pattern="^(openai|anthropic)$")
    context_window: int | None = Field(default=None, ge=1000, le=2_000_000)
    max_output_tokens: int | None = Field(default=None, ge=256, le=1_000_000)
    context_budget_tokens: int | None = Field(default=None, ge=0, le=2_000_000)
    context_source: str | None = Field(default=None, max_length=16)
    input_price_per_million: float | None = Field(default=None, ge=0, le=10000)
    output_price_per_million: float | None = Field(default=None, ge=0, le=10000)
    reasoning_mode: str | None = Field(default=None, max_length=16)
    reasoning_effort: str | None = Field(default=None, max_length=16)
    reasoning_budget_tokens: int | None = Field(default=None, ge=0, le=200000)
    extra_body: dict[str, Any] | None = None
    supports_tools: bool | None = None
    enabled: bool | None = None
    is_default: bool | None = None


class OtpCredentialCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    issuer: str | None = Field(default=None, max_length=200)
    account: str | None = Field(default=None, max_length=200)
    group_name: str | None = Field(default=None, max_length=100)
    secret: str = Field(min_length=1, max_length=500)
    algorithm: str = Field(default="SHA1", pattern="^(SHA1|SHA256|SHA512)$")
    digits: int = Field(default=6, ge=6, le=8)
    period: int = Field(default=30, ge=15, le=300)
    enabled: bool = True


class OtpCredentialUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    issuer: str | None = Field(default=None, max_length=200)
    account: str | None = Field(default=None, max_length=200)
    group_name: str | None = Field(default=None, max_length=100)
    secret: str | None = Field(default=None, max_length=500)
    algorithm: str | None = Field(
        default=None, pattern="^(SHA1|SHA256|SHA512)$"
    )
    digits: int | None = Field(default=None, ge=6, le=8)
    period: int | None = Field(default=None, ge=15, le=300)
    enabled: bool | None = None


class OtpImportRequest(BaseModel):
    uris: list[str] = Field(min_length=1, max_length=100)


class OtpBackupImportRequest(BaseModel):
    data: dict[str, Any]
    password: str = Field(min_length=1, max_length=500)


class OtpBackupExportRequest(BaseModel):
    password: str = Field(min_length=8, max_length=500)


class ServerTargetCreateRequest(BaseModel):
    alias: str = Field(min_length=1, max_length=64)
    name: str | None = Field(default=None, max_length=200)
    group_name: str | None = Field(default=None, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    config_alias: str | None = Field(default=None, max_length=64)
    interaction_profile_id: str | None = Field(default=None, max_length=36)
    interaction_vars: dict[str, str] = Field(default_factory=dict)
    address: str | None = Field(default=None, max_length=255)
    ssh_user: str | None = Field(default=None, max_length=64)
    ssh_port: int = Field(default=22, ge=1, le=65535)
    identity_file: str | None = Field(default=None, max_length=500)
    auth_method: str | None = Field(default=None, pattern="^(key|password|agent)$")
    password: str | None = Field(default=None, max_length=5000)
    otp_credential_id: str | None = Field(default=None, max_length=36)
    otp_mode: str = Field(default="interactive", pattern="^(interactive|append_password)$")
    jump_target_id: str | None = Field(default=None, max_length=36)
    jump_only: bool = False
    compat_mode: str = Field(default="native", pattern="^(native|tssh|native_tssh)$")
    compat_menu_pattern: str = Field(default="OTP", max_length=200)
    compat_menu_choice: str = Field(default="1", max_length=100)
    compat_otp_pattern: str = Field(default="OTP", max_length=200)
    compat_tssh_path: str | None = Field(default=None, max_length=500)
    compat_post_steps: str = Field(default="", max_length=4000)
    compat_user: str | None = Field(default=None, max_length=64)
    compat_password: str | None = Field(default=None, max_length=5000)
    restartable_services: list[str] = Field(default_factory=list)
    enabled: bool = True


class ServerTargetUpdateRequest(BaseModel):
    alias: str | None = Field(default=None, min_length=1, max_length=64)
    name: str | None = Field(default=None, max_length=200)
    group_name: str | None = Field(default=None, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    config_alias: str | None = Field(default=None, max_length=64)
    interaction_profile_id: str | None = Field(default=None, max_length=36)
    interaction_vars: dict[str, str] = Field(default_factory=dict)
    address: str | None = Field(default=None, max_length=255)
    ssh_user: str | None = Field(default=None, max_length=64)
    ssh_port: int | None = Field(default=None, ge=1, le=65535)
    identity_file: str | None = Field(default=None, max_length=500)
    auth_method: str | None = Field(default=None, pattern="^(key|password|agent)$")
    password: str | None = Field(default=None, max_length=5000)
    otp_credential_id: str | None = Field(default=None, max_length=36)
    otp_mode: str | None = Field(default=None, pattern="^(interactive|append_password)$")
    jump_target_id: str | None = Field(default=None, max_length=36)
    jump_only: bool | None = None
    compat_mode: str | None = Field(default=None, pattern="^(native|tssh|native_tssh)$")
    compat_menu_pattern: str | None = Field(default=None, max_length=200)
    compat_menu_choice: str | None = Field(default=None, max_length=100)
    compat_otp_pattern: str | None = Field(default=None, max_length=200)
    compat_tssh_path: str | None = Field(default=None, max_length=500)
    compat_post_steps: str | None = Field(default=None, max_length=4000)
    compat_user: str | None = Field(default=None, max_length=64)
    compat_password: str | None = Field(default=None, max_length=5000)
    restartable_services: list[str] | None = None
    enabled: bool | None = None


class InteractionProfileCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    steps: str = Field(default="", max_length=4000)
    timeout_seconds: int = Field(default=12, ge=3, le=120)
    enabled: bool = True


class InteractionProfileUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    steps: str | None = Field(default=None, max_length=4000)
    timeout_seconds: int | None = Field(default=None, ge=3, le=120)
    enabled: bool | None = None


class SshConfigImportRequest(BaseModel):
    aliases: list[str] = Field(min_length=1, max_length=100)
    group_name: str | None = Field(default=None, max_length=100)


class ConnectSessionRequest(BaseModel):
    launch: bool = True
    link_id: str | None = Field(default=None, max_length=36)


class InteractionRecordingStartRequest(BaseModel):
    launch: bool = True


class AccessNodeCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    kind: str = Field(default="jump", pattern="^(jump|bastion)$")
    group_name: str | None = Field(default=None, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    config_alias: str | None = Field(default=None, max_length=64)
    address: str | None = Field(default=None, max_length=255)
    ssh_user: str | None = Field(default=None, max_length=64)
    ssh_port: int = Field(default=22, ge=1, le=65535)
    identity_file: str | None = Field(default=None, max_length=500)
    auth_method: str | None = Field(default=None, pattern="^(key|password|agent)$")
    password: str | None = Field(default=None, max_length=5000)
    otp_credential_id: str | None = Field(default=None, max_length=36)
    flow: dict[str, str] = Field(default_factory=dict)
    enabled: bool = True


class AccessNodeUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    kind: str | None = Field(default=None, pattern="^(jump|bastion)$")
    group_name: str | None = Field(default=None, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    config_alias: str | None = Field(default=None, max_length=64)
    address: str | None = Field(default=None, max_length=255)
    ssh_user: str | None = Field(default=None, max_length=64)
    ssh_port: int | None = Field(default=None, ge=1, le=65535)
    identity_file: str | None = Field(default=None, max_length=500)
    auth_method: str | None = Field(default=None, pattern="^(key|password|agent)$")
    password: str | None = Field(default=None, max_length=5000)
    otp_credential_id: str | None = Field(default=None, max_length=36)
    flow: dict[str, str] | None = None
    enabled: bool | None = None


class ConnectionLinkCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    group_name: str | None = Field(default=None, max_length=100)
    target_id: str = Field(min_length=1, max_length=36)
    node_ids: list[str] = Field(default_factory=list, max_length=10)
    resource_strategy: str = Field(default="match", pattern="^(index|match)$")
    resource_value: str | None = Field(default=None, max_length=255)
    resource_pattern: str = Field(default="退出", max_length=200)
    expected_address: str | None = Field(default=None, max_length=255)
    account_prompt: str = Field(default="账户:", max_length=200)
    password_prompt: str = Field(default="密码:", max_length=200)
    is_default: bool = False
    enabled: bool = True


class ConnectionLinkUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    group_name: str | None = Field(default=None, max_length=100)
    target_id: str | None = Field(default=None, min_length=1, max_length=36)
    node_ids: list[str] | None = Field(default=None, max_length=10)
    resource_strategy: str | None = Field(default=None, pattern="^(index|match)$")
    resource_value: str | None = Field(default=None, max_length=255)
    resource_pattern: str | None = Field(default=None, max_length=200)
    expected_address: str | None = Field(default=None, max_length=255)
    account_prompt: str | None = Field(default=None, max_length=200)
    password_prompt: str | None = Field(default=None, max_length=200)
    is_default: bool | None = None
    enabled: bool | None = None


class ConnectionGroupRenameRequest(BaseModel):
    from_name: str = Field(min_length=1, max_length=100)
    to_name: str = Field(min_length=1, max_length=100)


class ConnectionGroupDeleteRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)


class WorkspaceCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=500)
    folders: list[str] = Field(default_factory=list, max_length=12)
    instructions: str | None = Field(default=None, max_length=20_000)
    icon: str | None = Field(default=None, max_length=32)
    color: str | None = Field(default=None, max_length=16)
    index_enabled: bool = True
    enabled: bool = True


class WorkspaceUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=500)
    folders: list[str] | None = None
    instructions: str | None = Field(default=None, max_length=20_000)
    icon: str | None = Field(default=None, max_length=32)
    color: str | None = Field(default=None, max_length=16)
    index_enabled: bool | None = None
    enabled: bool | None = None


class WorkspaceReorderRequest(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=500)


class NotificationChannelCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    kind: str = Field(pattern="^(dingtalk|wecom|feishu|slack|email|webhook)$")
    config: dict[str, Any] = Field(default_factory=dict)
    events: list[str] = Field(default_factory=lambda: ["schedule", "run_failed"])
    enabled: bool = True


class NotificationChannelUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    kind: str | None = Field(default=None, pattern="^(dingtalk|wecom|feishu|slack|email|webhook)$")
    config: dict[str, Any] | None = None
    events: list[str] | None = None
    enabled: bool | None = None


class NotificationRouteCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    workspace_id: str | None = Field(default=None, max_length=36)
    server_id: str | None = Field(default=None, max_length=64)
    events: list[str] = Field(default_factory=lambda: ["alert"])
    min_severity: str = Field(default="info", pattern="^(info|warning|critical)$")
    metric_glob: str | None = Field(default=None, max_length=200)
    channel_ids: list[str] = Field(default_factory=list)
    enabled: bool = True


class NotificationRouteUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    workspace_id: str | None = Field(default=None, max_length=36)
    server_id: str | None = Field(default=None, max_length=64)
    events: list[str] | None = None
    min_severity: str | None = Field(
        default=None, pattern="^(info|warning|critical)$"
    )
    metric_glob: str | None = Field(default=None, max_length=200)
    channel_ids: list[str] | None = None
    enabled: bool | None = None


class ScheduledTaskCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    prompt: str = Field(min_length=1, max_length=4000)
    cron_expression: str = Field(min_length=1, max_length=64)
    agent_id: str | None = None
    workspace_id: str | None = Field(default=None, max_length=36)
    project_alias: str | None = Field(default=None, max_length=64)
    notification_channel_ids: list[str] = Field(default_factory=list)
    enabled: bool = True


class ScheduledTaskUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    prompt: str | None = Field(default=None, min_length=1, max_length=4000)
    cron_expression: str | None = Field(default=None, min_length=1, max_length=64)
    agent_id: str | None = None
    workspace_id: str | None = Field(default=None, max_length=36)
    project_alias: str | None = Field(default=None, max_length=64)
    notification_channel_ids: list[str] | None = None
    enabled: bool | None = None


class DefaultsUpdateRequest(BaseModel):
    default_provider_id: str | None = None
    default_max_iterations: int | None = Field(default=None, ge=1, le=100)
    default_knowledge_scope: str | None = Field(default=None, pattern="^(public|restricted)$")
    default_system_prompt: str | None = Field(default=None, max_length=20000)
    approval_ttl_minutes: int | None = Field(default=None, ge=1, le=1440)
    context_max_tokens: int | None = Field(default=None, ge=1000, le=2_000_000)
    context_ref_retention_days: int | None = Field(default=None, ge=1, le=3650)
    run_max_total_tokens: int | None = Field(
        default=None, ge=0, le=10_000_000
    )
    run_max_active_seconds: int | None = Field(default=None, ge=10, le=86400)
    run_max_tool_calls: int | None = Field(default=None, ge=1, le=500)
    run_max_cost_usd: float | None = Field(default=None, ge=0, le=1000)


class McpServerCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    description: str | None = Field(default=None, max_length=500)
    command: str = Field(min_length=1, max_length=500)
    args: list[str] = Field(default_factory=list)
    env: dict[str, str] | None = None
    enabled: bool = True
    approval_mode: str = Field(default="auto", pattern="^(auto|always)$")
    allowed_tools: list[str] = Field(default_factory=list)
    trust_readonly_annotations: bool = False
    timeout_seconds: int = Field(default=30, ge=5, le=300)
    workspace_id: str | None = Field(default=None, max_length=36)


class EmbeddingSettingsUpdateRequest(BaseModel):
    enabled: bool | None = None
    base_url: str | None = Field(default=None, max_length=500)
    model: str | None = Field(default=None, max_length=200)
    api_key: str | None = Field(default=None, max_length=1000)
    clear_api_key: bool = False


class EmbeddingTestRequest(BaseModel):
    base_url: str | None = Field(default=None, max_length=500)
    model: str | None = Field(default=None, max_length=200)
    api_key: str | None = Field(default=None, max_length=1000)


class McpPresetInstallRequest(BaseModel):
    name: str | None = Field(default=None, max_length=64)
    values: dict[str, str] = Field(default_factory=dict)


class CustomToolCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    description: str | None = Field(default=None, max_length=500)
    method: str = Field(default="GET", pattern="^(GET|POST|PUT|PATCH|DELETE)$")
    url: str = Field(min_length=1, max_length=1000)
    headers: dict[str, str] | None = None
    input_schema: dict[str, Any] = Field(
        default_factory=lambda: {"type": "object", "properties": {}}
    )
    allowed_hosts: list[str] = Field(default_factory=list)
    domain: str | None = Field(default=None, max_length=64)
    tags: list[str] = Field(default_factory=list)
    read_only: bool = True
    approval_mode: str = Field(default="auto", pattern="^(auto|always)$")
    timeout_seconds: int = Field(default=15, ge=1, le=60)
    enabled: bool = True
    version: str = Field(default="1.0", max_length=16)


class CustomToolUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=64)
    description: str | None = Field(default=None, max_length=500)
    method: str | None = Field(default=None, pattern="^(GET|POST|PUT|PATCH|DELETE)$")
    url: str | None = Field(default=None, min_length=1, max_length=1000)
    headers: dict[str, str] | None = None
    clear_headers: bool = False
    input_schema: dict[str, Any] | None = None
    allowed_hosts: list[str] | None = None
    domain: str | None = Field(default=None, max_length=64)
    tags: list[str] | None = None
    read_only: bool | None = None
    approval_mode: str | None = Field(default=None, pattern="^(auto|always)$")
    timeout_seconds: int | None = Field(default=None, ge=1, le=60)
    enabled: bool | None = None
    version: str | None = Field(default=None, max_length=16)


class CustomToolTestRequest(BaseModel):
    arguments: dict[str, Any] = Field(default_factory=dict)


class McpServerUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=64)
    description: str | None = Field(default=None, max_length=500)
    command: str | None = Field(default=None, min_length=1, max_length=500)
    args: list[str] | None = None
    env: dict[str, str] | None = None
    clear_env: bool = False
    enabled: bool | None = None
    approval_mode: str | None = Field(default=None, pattern="^(auto|always)$")
    allowed_tools: list[str] | None = None
    trust_readonly_annotations: bool | None = None
    timeout_seconds: int | None = Field(default=None, ge=5, le=300)
    workspace_id: str | None = Field(default=None, max_length=36)


class McpServerDuplicateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=64)


ExternalToolCategory = Literal["terminal", "sftp", "editor"]
ExternalToolAction = Literal["open_workspace", "ssh", "sftp"]


class ExternalToolDefinitionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
    name: str = Field(min_length=1, max_length=100)
    category: ExternalToolCategory
    preset_id: str | None = Field(default=None, max_length=64)
    executable_path: str = Field(min_length=1, max_length=1000)
    argv_template: list[str] = Field(min_length=1, max_length=32)


class ExternalToolsConfigRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tools: list[ExternalToolDefinitionRequest] = Field(min_length=1, max_length=50)
    defaults: dict[ExternalToolCategory, str]


class ExternalToolLaunchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: ExternalToolAction
    tool_id: str | None = Field(
        default=None, min_length=1, max_length=64, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$"
    )
    workspace_id: str | None = Field(default=None, max_length=64)
    server_target_id: str | None = Field(
        default=None,
        max_length=64,
        validation_alias=AliasChoices("server_target_id", "target_id"),
    )
    environment_alias: str | None = Field(default=None, max_length=64)
    folder_index: int = Field(default=0, ge=0, le=11)
    dry_run: bool = False


class ExternalToolLaunchResponse(BaseModel):
    success: bool
    launched: bool
    action: ExternalToolAction
    tool_id: str
    effective_argv: list[str]
    display_target: str
    available: bool


class CommandPolicyRuleCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=100)
    effect: Literal["deny", "ask"]
    matcher: dict[str, Any]
    reason: str = Field(min_length=1, max_length=300)
    host_scope: dict[str, Any] | None = None
    tools: list[str] | None = None
    description: str | None = Field(default=None, max_length=500)


class CommandPolicyRuleUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=100)
    effect: Literal["deny", "ask"] | None = None
    matcher: dict[str, Any] | None = None
    reason: str | None = Field(default=None, min_length=1, max_length=300)
    host_scope: dict[str, Any] | None = None
    tools: list[str] | None = None
    description: str | None = Field(default=None, max_length=500)


class CommandPolicyEnforcementRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enforcement: Literal["enforce", "observe"] | None = None
    strict: bool | None = None
    enabled: bool | None = None


class CommandPolicyTestRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    command: str = Field(default="", max_length=8000)
    host: str | None = Field(default=None, max_length=64)
    service: str | None = Field(default=None, max_length=200)
    arguments: dict[str, Any] | None = None
    tool: str = Field(default="run_command", max_length=64)
    mode: Literal["full", "auto", "always_ask"] = "auto"
    unattended: bool = False


class ToolPolicyUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    effect: Literal["direct", "ask", "deny"]
    risk_threshold: Literal["none", "low", "medium", "high", "critical"] | None = None
    enabled: bool = True
    note: str | None = Field(default=None, max_length=300)


class ConfigPlanSecretsRequest(BaseModel):
    secrets: dict[str, str] = Field(default_factory=dict)


class OpsResourceCreateRequest(BaseModel):
    server_id: str = Field(min_length=1, max_length=64)
    environment: str | None = Field(default=None, max_length=64)
    role: str | None = Field(default=None, max_length=64)


class OpsScanRequest(BaseModel):
    servers: list[str] = Field(default_factory=list, max_length=50)
    mode: Literal["quick", "full"] = "quick"


class OpsCheckScanRequest(BaseModel):
    servers: list[str] = Field(default_factory=list, max_length=50)


class OpsCheckRuleCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    category: Literal[
        "security_baseline", "fault_sign", "anomaly", "virus"
    ] = "security_baseline"
    severity: Literal["info", "warning", "critical"] = "warning"
    check_type: str = Field(min_length=1, max_length=64)
    params: dict[str, Any] = Field(default_factory=dict)
    description: str | None = Field(default=None, max_length=2000)
    remediation: str | None = Field(default=None, max_length=2000)
    workspace_id: str | None = Field(default=None, max_length=36)
    server_id: str | None = Field(default=None, max_length=64)
    enabled: bool = True
    heavy: bool = False


class OpsCheckRuleUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    category: Literal[
        "security_baseline", "fault_sign", "anomaly", "virus"
    ] | None = None
    severity: Literal["info", "warning", "critical"] | None = None
    check_type: str | None = Field(default=None, min_length=1, max_length=64)
    params: dict[str, Any] | None = None
    description: str | None = Field(default=None, max_length=2000)
    remediation: str | None = Field(default=None, max_length=2000)
    server_id: str | None = Field(default=None, max_length=64)
    enabled: bool | None = None
    heavy: bool | None = None


class OpsCheckRuleImport(BaseModel):
    workspace_id: str | None = Field(default=None, max_length=36)
    replace: bool = False
    rules: list[OpsCheckRuleCreate] = Field(default_factory=list, max_length=500)


class OpsFindingWorkflowRequest(BaseModel):
    state: Literal[
        "open", "acknowledged", "investigating", "resolved", "suppressed"
    ]


class OpsFindingExceptionRequest(BaseModel):
    reason: str = Field(min_length=1, max_length=2000)
    expires_at: datetime | None = None


class OpsWikiNoteRequest(BaseModel):
    content_md: str = Field(default="", max_length=200_000)


class OpsAlertWorkflowRequest(BaseModel):
    state: Literal[
        "open", "acknowledged", "investigating", "resolved", "suppressed"
    ]


class OpsWikiVersionPinRequest(BaseModel):
    pinned: bool


class OpsActionRequest(BaseModel):
    workspace_id: str = Field(min_length=1, max_length=36)
    server_id: str = Field(min_length=1, max_length=64)
    action: Literal["backup", "restore", "delete", "cleanup"]
    backup_id: str | None = Field(default=None, max_length=36)
    path: str | None = Field(default=None, max_length=1000)


class OpsBackupPinRequest(BaseModel):
    pinned: bool


class OpsBackupRuleCreate(BaseModel):
    workspace_id: str | None = Field(default=None, max_length=36)
    server_id: str | None = Field(default=None, max_length=64)
    path_glob: str | None = Field(default=None, max_length=500)
    kind: Literal["auto", "text", "artifact"] = "auto"
    destination: Literal["auto", "local", "same_dir"] = "auto"
    name_pattern: str = Field(
        default="{filename}_bak{date}_v{version}", min_length=1, max_length=200
    )
    max_size_bytes: int = Field(default=200 * 1024 * 1024, ge=1)
    retention_versions: int = Field(default=10, ge=1, le=1000)
    retention_days: int = Field(default=30, ge=1, le=3650)
    priority: int = Field(default=100, ge=0, le=10000)
    enabled: bool = True


class OpsBackupRuleUpdate(BaseModel):
    server_id: str | None = Field(default=None, max_length=64)
    path_glob: str | None = Field(default=None, max_length=500)
    kind: Literal["auto", "text", "artifact"] | None = None
    destination: Literal["auto", "local", "same_dir"] | None = None
    name_pattern: str | None = Field(default=None, min_length=1, max_length=200)
    max_size_bytes: int | None = Field(default=None, ge=1)
    retention_versions: int | None = Field(default=None, ge=1, le=1000)
    retention_days: int | None = Field(default=None, ge=1, le=3650)
    priority: int | None = Field(default=None, ge=0, le=10000)
    enabled: bool | None = None


class OpsMonitorSourceCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    workspace_id: str = Field(min_length=1, max_length=36)
    kind: Literal["prometheus", "zabbix"] = "prometheus"
    base_url: str = Field(min_length=1, max_length=500)
    token: str | None = Field(default=None, max_length=500)
    queries: dict[str, str] = Field(default_factory=dict)
    instance_map: dict[str, str] = Field(default_factory=dict)
    enabled: bool = True


class OpsMonitorSourceUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    base_url: str | None = Field(default=None, min_length=1, max_length=500)
    token: str | None = Field(default=None, max_length=500)
    queries: dict[str, str] | None = None
    instance_map: dict[str, str] | None = None
    enabled: bool | None = None


class OpsDataSourceCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    workspace_id: str = Field(min_length=1, max_length=36)
    kind: Literal["postgres", "mysql", "sqlite", "redis"] = "postgres"
    endpoint: str = Field(min_length=1, max_length=500)
    port: int | None = Field(default=None, ge=1, le=65535)
    database: str | None = Field(default=None, max_length=200)
    username: str | None = Field(default=None, max_length=200)
    password: str | None = Field(default=None, max_length=500)
    options: dict[str, Any] = Field(default_factory=dict)
    server_id: str | None = Field(default=None, max_length=64)
    enabled: bool = True


class OpsDataSourceUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    kind: Literal["postgres", "mysql", "sqlite", "redis"] | None = None
    endpoint: str | None = Field(default=None, min_length=1, max_length=500)
    port: int | None = Field(default=None, ge=1, le=65535)
    database: str | None = Field(default=None, max_length=200)
    username: str | None = Field(default=None, max_length=200)
    password: str | None = Field(default=None, max_length=500)
    options: dict[str, Any] | None = None
    server_id: str | None = Field(default=None, max_length=64)
    enabled: bool | None = None


class OpsDataSourceQuery(BaseModel):
    statement: str = Field(min_length=1, max_length=8000)
    params: dict[str, Any] = Field(default_factory=dict)
    max_rows: int = Field(default=200, ge=1, le=1000)
    timeout_seconds: int = Field(default=15, ge=1, le=60)


class OpsChangeStepPayload(BaseModel):
    kind: Literal["forward", "verify", "rollback"] = "forward"
    tool_name: str = Field(min_length=1, max_length=64)
    arguments: dict[str, Any] = Field(default_factory=dict)
    summary: str | None = Field(default=None, max_length=500)


class OpsChangeCreate(BaseModel):
    workspace_id: str = Field(min_length=1, max_length=36)
    title: str = Field(min_length=1, max_length=200)
    summary: str | None = Field(default=None, max_length=2000)
    impact: str | None = Field(default=None, max_length=2000)
    source: Literal["manual", "agent", "scheduled"] = "manual"
    correlation_id: str | None = Field(default=None, max_length=64)
    steps: list[OpsChangeStepPayload] = Field(min_length=1, max_length=20)


class OpsChangeUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    summary: str | None = Field(default=None, max_length=2000)
    impact: str | None = Field(default=None, max_length=2000)
    steps: list[OpsChangeStepPayload] | None = Field(default=None, max_length=20)


class OpsChangeBatchCreate(BaseModel):
    workspace_id: str = Field(min_length=1, max_length=36)
    title: str = Field(min_length=1, max_length=200)
    tool_name: str = Field(min_length=1, max_length=64)
    arguments: dict[str, Any] = Field(default_factory=dict)
    servers: list[str] = Field(min_length=1, max_length=20)
    summary: str | None = Field(default=None, max_length=2000)
    impact: str | None = Field(default=None, max_length=2000)
    verify_tool_name: str | None = Field(default=None, max_length=64)
    verify_arguments: dict[str, Any] = Field(default_factory=dict)
    rollback_tool_name: str | None = Field(default=None, max_length=64)
    rollback_arguments: dict[str, Any] = Field(default_factory=dict)
    source: Literal["manual", "agent", "scheduled"] = "manual"


class OpsRemediationPolicyCreate(BaseModel):
    workspace_id: str = Field(min_length=1, max_length=36)
    name: str = Field(min_length=1, max_length=120)
    server_id: str = Field(min_length=1, max_length=64)
    rule_id: str | None = Field(default=None, max_length=36)
    metric: str | None = Field(default=None, max_length=64)
    tool_name: str = Field(min_length=1, max_length=64)
    arguments: dict[str, Any] = Field(default_factory=dict)
    rollback_tool_name: str = Field(min_length=1, max_length=64)
    rollback_arguments: dict[str, Any] = Field(default_factory=dict)
    verify_tool_name: str | None = Field(default=None, max_length=64)
    verify_arguments: dict[str, Any] = Field(default_factory=dict)
    dry_run: bool = True
    auto_approve: bool = False
    enabled: bool = True
    max_attempts_per_hour: int = Field(default=1, ge=1, le=10)
    cooldown_minutes: int = Field(default=30, ge=1, le=1440)
    allowed_start_hour: int = Field(default=0, ge=0, le=24)
    allowed_end_hour: int = Field(default=24, ge=0, le=24)


class OpsRemediationPolicyUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    server_id: str | None = Field(default=None, min_length=1, max_length=64)
    rule_id: str | None = Field(default=None, max_length=36)
    metric: str | None = Field(default=None, max_length=64)
    tool_name: str | None = Field(default=None, min_length=1, max_length=64)
    arguments: dict[str, Any] | None = None
    rollback_tool_name: str | None = Field(default=None, min_length=1, max_length=64)
    rollback_arguments: dict[str, Any] | None = None
    verify_tool_name: str | None = Field(default=None, max_length=64)
    verify_arguments: dict[str, Any] | None = None
    dry_run: bool | None = None
    auto_approve: bool | None = None
    enabled: bool | None = None
    max_attempts_per_hour: int | None = Field(default=None, ge=1, le=10)
    cooldown_minutes: int | None = Field(default=None, ge=1, le=1440)
    allowed_start_hour: int | None = Field(default=None, ge=0, le=24)
    allowed_end_hour: int | None = Field(default=None, ge=0, le=24)


class OpsAlertEscalationCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    workspace_id: str | None = Field(default=None, max_length=36)
    after_minutes: int = Field(default=15, ge=1, le=1440)
    channel_ids: list[str] = Field(default_factory=list)
    enabled: bool = True


class OpsAlertEscalationUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    after_minutes: int | None = Field(default=None, ge=1, le=1440)
    channel_ids: list[str] | None = None
    enabled: bool | None = None


class OpsAlertRuleCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    metric: str = Field(min_length=1, max_length=64)
    comparator: Literal[">", ">="] = ">"
    threshold: float
    recovery_threshold: float | None = None
    consecutive: int = Field(default=3, ge=1, le=30)
    severity: Literal["info", "warning", "critical"] = "warning"
    enabled: bool = True
    workspace_id: str | None = Field(default=None, max_length=36)
    server_id: str | None = Field(default=None, max_length=64)
    path_glob: str | None = Field(default=None, max_length=500)


class OpsAlertRuleUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    metric: str | None = Field(default=None, min_length=1, max_length=64)
    comparator: Literal[">", ">="] | None = None
    threshold: float | None = None
    recovery_threshold: float | None = None
    consecutive: int | None = Field(default=None, ge=1, le=30)
    severity: Literal["info", "warning", "critical"] | None = None
    enabled: bool | None = None
    server_id: str | None = Field(default=None, max_length=64)
    path_glob: str | None = Field(default=None, max_length=500)


class OpsAlertRuleImport(BaseModel):
    workspace_id: str | None = Field(default=None, max_length=36)
    replace: bool = False
    rules: list[OpsAlertRuleCreate] = Field(default_factory=list, max_length=200)


class OpsAgentEndpointCreate(BaseModel):
    workspace_id: str = Field(min_length=1, max_length=36)
    name: str = Field(min_length=1, max_length=120)
    server_alias: str = Field(min_length=1, max_length=64)
    enrollment_ttl_hours: int = Field(default=24, ge=1, le=168)


class OpsAgentEndpointUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    enabled: bool | None = None


class OpsAgentRotateRequest(BaseModel):
    enrollment_ttl_hours: int = Field(default=24, ge=1, le=168)


class OpsAgentEnrollRequest(BaseModel):
    token: str = Field(min_length=1, max_length=200)
    hostname: str | None = Field(default=None, max_length=255)
    agent_version: str | None = Field(default=None, max_length=64)
    capabilities: dict[str, Any] = Field(default_factory=dict)


class OpsAgentHeartbeatRequest(BaseModel):
    hostname: str | None = Field(default=None, max_length=255)
    agent_version: str | None = Field(default=None, max_length=64)
    capabilities: dict[str, Any] | None = None


class OpsAgentJobClaimRequest(BaseModel):
    wait_seconds: int = Field(default=0, ge=0, le=25)


class OpsAgentJobOutputRequest(BaseModel):
    chunk: str = Field(default="", max_length=20000)


class OpsAgentUploadProgressRequest(BaseModel):
    uploaded: int = Field(ge=0)


class OpsAgentJobResultRequest(BaseModel):
    status: Literal["succeeded", "failed", "timeout", "cancelled"]
    exit_code: int | None = None
    stdout: str | None = None
    stderr: str | None = None
    error: str | None = None
    truncated: bool = False


class LocalRootPayload(BaseModel):
    path: str = Field(min_length=1, max_length=1000)
    label: str | None = Field(default=None, max_length=100)
    read: bool = True
    write: bool = False
    upload: bool = False


class LocalRulePayload(BaseModel):
    path_prefix: str = Field(min_length=1, max_length=1000)
    effect: Literal["allow", "deny", "ask"] = "deny"


class LocalLimitsPayload(BaseModel):
    read_max_bytes: int = Field(default=1024 * 1024, ge=1, le=64 * 1024 * 1024)
    write_max_bytes: int = Field(default=256 * 1024, ge=1, le=64 * 1024 * 1024)
    upload_max_bytes: int = Field(
        default=2 * 1024 * 1024 * 1024, ge=1, le=10 * 1024 * 1024 * 1024
    )


class LocalSettingsPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool = True
    mode: Literal["ask", "auto", "readonly", "deny"] = "ask"
    roots: list[LocalRootPayload] = Field(default_factory=list)
    rules: list[LocalRulePayload] = Field(default_factory=list)
    sensitive_paths: list[str] = Field(default_factory=list)
    limits: LocalLimitsPayload = Field(default_factory=LocalLimitsPayload)
