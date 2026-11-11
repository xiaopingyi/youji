"""数据访问层：按领域组合仓储 mixin，对外保持 SqlRepository API 不变。"""

from __future__ import annotations

from ops_agent.repositories.base import (
    ACTIVE_STATUSES,
    APPROVAL_TTL_MINUTES,
    TERMINAL_STATUSES,
    RepositoryBase,
)
from ops_agent.repositories.audit import AuditRepositoryMixin
from ops_agent.repositories.automation import AutomationRepositoryMixin
from ops_agent.repositories.backup import BackupRepositoryMixin
from ops_agent.repositories.checks import CheckRepositoryMixin
from ops_agent.repositories.ops import OpsRepositoryMixin
from ops_agent.repositories.wiki import WikiRepositoryMixin
from ops_agent.repositories.command_policy import CommandPolicyRepositoryMixin
from ops_agent.repositories.config_plans import ConfigPlanRepositoryMixin
from ops_agent.repositories.changes import ChangeRepositoryMixin
from ops_agent.repositories.agent_transport import AgentTransportRepositoryMixin
from ops_agent.repositories.data_sources import DataSourceRepositoryMixin
from ops_agent.repositories.remediation import RemediationRepositoryMixin
from ops_agent.repositories.knowledge import KnowledgeRepositoryMixin
from ops_agent.repositories.library import LibraryRepositoryMixin
from ops_agent.repositories.memory import MemoryRepositoryMixin
from ops_agent.repositories.monitoring import MonitoringRepositoryMixin
from ops_agent.repositories.otp import OtpRepositoryMixin
from ops_agent.repositories.retention import RetentionRepositoryMixin
from ops_agent.repositories.runs import RunRepositoryMixin
from ops_agent.repositories.sessions import SessionRepositoryMixin
from ops_agent.repositories.settings import SettingsRepositoryMixin
from ops_agent.repositories.task_states import TaskStateRepositoryMixin
from ops_agent.repositories.file_checkpoints import FileCheckpointRepositoryMixin
from ops_agent.repositories.uploads import UploadRepositoryMixin
from ops_agent.repositories.usage import UsageRepositoryMixin
from ops_agent.repositories.workspaces import WorkspaceRepositoryMixin


class SqlRepository(
    SessionRepositoryMixin,
    RunRepositoryMixin,
    SettingsRepositoryMixin,
    TaskStateRepositoryMixin,
    FileCheckpointRepositoryMixin,
    CommandPolicyRepositoryMixin,
    ConfigPlanRepositoryMixin,
    ChangeRepositoryMixin,
    AgentTransportRepositoryMixin,
    DataSourceRepositoryMixin,
    RemediationRepositoryMixin,
    LibraryRepositoryMixin,
    KnowledgeRepositoryMixin,
    AutomationRepositoryMixin,
    UsageRepositoryMixin,
    UploadRepositoryMixin,
    WorkspaceRepositoryMixin,
    MemoryRepositoryMixin,
    OtpRepositoryMixin,
    OpsRepositoryMixin,
    WikiRepositoryMixin,
    BackupRepositoryMixin,
    CheckRepositoryMixin,
    MonitoringRepositoryMixin,
    RetentionRepositoryMixin,
    AuditRepositoryMixin,
    RepositoryBase,
):
    pass


__all__ = [
    "SqlRepository",
    "TERMINAL_STATUSES",
    "ACTIVE_STATUSES",
    "APPROVAL_TTL_MINUTES",
]
