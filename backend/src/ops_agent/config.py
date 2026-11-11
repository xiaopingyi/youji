"""运维领域配置：服务器、SSH、命令策略等字段。

内核只认识 ``core.config.CoreSettings``；本模块在其上叠加运维字段，
所有运维模块从这里导入 ``Settings``。
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from core.config import (
    CoreSettings,
    bool_value,
    csv_values,
    int_value,
    load_settings_env,
    optional_value,
)


@dataclass(frozen=True)
class AccessNode:
    id: str
    name: str
    kind: str
    address: str
    ssh_user: str
    ssh_port: int = 22
    auth_method: str = "agent"
    password: str | None = field(default=None, repr=False)
    identity_file: str | None = None
    otp_credential_id: str | None = None
    otp_secret: str | None = field(default=None, repr=False)
    otp_algorithm: str = "SHA1"
    otp_digits: int = 6
    otp_period: int = 30
    flow: dict[str, Any] = field(default_factory=dict)
    enabled: bool = True
    config_alias: str | None = None

    @property
    def is_bastion(self) -> bool:
        return self.kind == "bastion"


@dataclass(frozen=True)
class ResourceSelector:
    strategy: str = "match"
    value: str = ""
    pattern: str = "退出"
    expected_address: str | None = None


@dataclass(frozen=True)
class ConnectionPlan:
    id: str
    name: str
    target_id: str
    nodes: tuple[AccessNode, ...]
    resource: ResourceSelector
    account_prompt: str = "账户:"
    password_prompt: str = "密码:"
    is_default: bool = True

    @property
    def bastion(self) -> AccessNode | None:
        for node in self.nodes:
            if node.is_bastion:
                return node
        return None

    @property
    def jump_nodes(self) -> tuple[AccessNode, ...]:
        return tuple(node for node in self.nodes if not node.is_bastion)


@dataclass(frozen=True)
class ServerTarget:
    alias: str
    name: str | None = None
    config_alias: str | None = None
    interaction_profile_id: str | None = None
    interaction_vars: dict[str, str] = field(default_factory=dict)
    address: str | None = None
    ssh_user: str | None = None
    ssh_port: int = 22
    identity_file: str | None = None
    auth_method: str = "agent"
    password: str | None = field(default=None, repr=False)
    otp_credential_id: str | None = None
    otp_secret: str | None = field(default=None, repr=False)
    otp_algorithm: str = "SHA1"
    otp_digits: int = 6
    otp_period: int = 30
    otp_mode: str = "interactive"
    jump_alias: str | None = None
    jump_only: bool = False
    jump_chain: tuple["ServerTarget", ...] = field(default=(), repr=False)
    compat_mode: str = "native"
    compat_menu_pattern: str = "OTP"
    compat_menu_choice: str = "1"
    compat_otp_pattern: str = "OTP"
    compat_tssh_path: str | None = None
    compat_post_steps: tuple[tuple[str, str], ...] = ()
    compat_user: str | None = None
    compat_password: str | None = field(default=None, repr=False)
    compat_resource_strategy: str = "index"
    compat_resource_value: str = ""
    compat_expected_address: str | None = None
    connection: ConnectionPlan | None = field(default=None, repr=False)
    connection_name: str | None = None
    connection_steps: tuple[str, ...] = ()
    restartable_services: tuple[str, ...] = ()
    read_roots: tuple[str, ...] = ()


@dataclass(frozen=True)
class Settings(CoreSettings):
    ssh_auth_sock: str | None = field(default=None, repr=False)
    target_hosts: tuple[str, ...] = ("xinjiapo",)
    restartable_services: tuple[str, ...] = ("ops-agent-demo.service",)
    command_allowed_roots: tuple[str, ...] = ("/opt", "/var/log", "/srv")
    command_path_grants: tuple[tuple[str, str], ...] = ()
    server_targets: tuple[ServerTarget, ...] = ()
    command_policy: Any = field(default=None, repr=False, compare=False)
    tool_policy: Any = field(default=None, repr=False, compare=False)
    skill_command_permissions: tuple[Any, ...] = field(
        default=(), repr=False, compare=False
    )
    backup_auto_cleanup: bool = False
    backup_auto_cleanup_interval_hours: int = 24
    monitoring_enabled: bool = False
    monitoring_interval_seconds: int = 60
    monitoring_timeout_seconds: int = 10
    monitoring_notification_cooldown_minutes: int = 30
    monitoring_auto_investigate: bool = False
    monitoring_auto_investigate_cooldown_minutes: int = 30
    monitoring_raw_retention_hours: int = 24
    monitoring_hourly_retention_days: int = 30
    monitoring_daily_retention_days: int = 365
    wiki_version_retention_versions: int = 20
    wiki_version_retention_days: int = 90
    local_enabled: bool = True
    local_mode: str = "ask"
    local_roots: tuple[dict[str, Any], ...] = ()
    local_rules: tuple[dict[str, Any], ...] = ()
    local_sensitive_paths: tuple[str, ...] = (
        "~/.ssh",
        "~/.aws",
        "~/.config/gcloud",
        "~/.kube",
        "~/.gnupg",
        "~/.ops-agent",
        "~/Library/Keychains",
    )
    local_read_max_bytes: int = 1024 * 1024
    local_write_max_bytes: int = 256 * 1024
    local_upload_max_bytes: int = 2 * 1024 * 1024 * 1024
    # 会话绑定工作区时自动注入的本机根目录（读+写，上传单独授权）
    local_workspace_roots: tuple[dict[str, Any], ...] = ()
    evidence_retention_days: int = 30
    evidence_max_bytes: int = 512 * 1024 * 1024
    ops_event_retention_days: int = 90
    # 已结束运行的事件保留天数：消息与最终回答不受影响；0 表示不清理
    run_event_retention_days: int = 180
    # 失败/中断上传任务的保留天数，到期后清理远端临时文件与任务记录
    upload_job_retention_days: int = 7
    # 已结束 Agent 任务的保留天数；0 表示不清理
    agent_job_retention_days: int = 30
    # 会话附件的保留天数；0 表示不清理
    attachment_retention_days: int = 90

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> "Settings":
        core = CoreSettings.from_env(environ)
        source = os.environ if environ is None else environ
        return cls(
            **core.__dict__,
            ssh_auth_sock=optional_value(source, "SSH_AUTH_SOCK"),
            target_hosts=csv_values(
                source, "OPS_AGENT_TARGET_HOSTS", ("xinjiapo",)
            ),
            restartable_services=csv_values(
                source, "OPS_AGENT_RESTARTABLE_SERVICES", ("ops-agent-demo.service",)
            ),
            command_allowed_roots=csv_values(
                source, "OPS_AGENT_COMMAND_ROOTS", ("/opt", "/var/log", "/srv")
            ),
            backup_auto_cleanup=bool_value(
                source, "OPS_AGENT_BACKUP_AUTO_CLEANUP", False
            ),
            backup_auto_cleanup_interval_hours=int_value(
                source, "OPS_AGENT_BACKUP_AUTO_CLEANUP_INTERVAL_HOURS", 24
            ),
            monitoring_enabled=bool_value(source, "OPS_AGENT_MONITORING_ENABLED", False),
            monitoring_interval_seconds=int_value(
                source, "OPS_AGENT_MONITORING_INTERVAL_SECONDS", 60
            ),
            monitoring_timeout_seconds=int_value(
                source, "OPS_AGENT_MONITORING_TIMEOUT_SECONDS", 10
            ),
            monitoring_notification_cooldown_minutes=int_value(
                source, "OPS_AGENT_MONITORING_NOTIFICATION_COOLDOWN_MINUTES", 30
            ),
            monitoring_auto_investigate=bool_value(
                source, "OPS_AGENT_MONITORING_AUTO_INVESTIGATE", False
            ),
            monitoring_auto_investigate_cooldown_minutes=int_value(
                source, "OPS_AGENT_MONITORING_AUTO_INVESTIGATE_COOLDOWN_MINUTES", 30
            ),
            monitoring_raw_retention_hours=int_value(
                source, "OPS_AGENT_MONITORING_RAW_RETENTION_HOURS", 24
            ),
            monitoring_hourly_retention_days=int_value(
                source, "OPS_AGENT_MONITORING_HOURLY_RETENTION_DAYS", 30
            ),
            monitoring_daily_retention_days=int_value(
                source, "OPS_AGENT_MONITORING_DAILY_RETENTION_DAYS", 365
            ),
            wiki_version_retention_versions=int_value(
                source, "OPS_AGENT_WIKI_VERSION_RETENTION_VERSIONS", 20
            ),
            wiki_version_retention_days=int_value(
                source, "OPS_AGENT_WIKI_VERSION_RETENTION_DAYS", 90
            ),
            evidence_retention_days=int_value(
                source, "OPS_AGENT_EVIDENCE_RETENTION_DAYS", 30
            ),
            evidence_max_bytes=int_value(
                source, "OPS_AGENT_EVIDENCE_MAX_BYTES", 512 * 1024 * 1024
            ),
            ops_event_retention_days=int_value(
                source, "OPS_AGENT_EVENT_RETENTION_DAYS", 90
            ),
            run_event_retention_days=int_value(
                source, "OPS_AGENT_RUN_EVENT_RETENTION_DAYS", 180
            ),
            upload_job_retention_days=int_value(
                source, "OPS_AGENT_UPLOAD_JOB_RETENTION_DAYS", 7
            ),
            agent_job_retention_days=int_value(
                source, "OPS_AGENT_AGENT_JOB_RETENTION_DAYS", 30
            ),
            attachment_retention_days=int_value(
                source, "OPS_AGENT_ATTACHMENT_RETENTION_DAYS", 90
            ),
        )


__all__ = [
    "AccessNode",
    "ConnectionPlan",
    "ResourceSelector",
    "ServerTarget",
    "Settings",
    "load_settings_env",
]
