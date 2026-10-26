"""默认扩展装配。

应用启动时注册；``ops_agent`` 包导入时也会注册一次，保证 CLI、
测试与独立脚本拿到的行为一致。
"""

from __future__ import annotations

from core.extensions.registry import register, set_default_initializer

from ops_agent.extensions.ops import OpsExtension
from agent_ext_workspace.extension import WorkspaceExtension


def register_default_extensions() -> None:
    register(OpsExtension())
    register(WorkspaceExtension())


set_default_initializer(register_default_extensions)

__all__ = ["register_default_extensions"]
