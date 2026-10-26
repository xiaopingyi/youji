"""兼容入口：真正的权限闸门在 ``core.policy.gate``。

保留此模块是为了让现有调用方和测试无需修改导入路径。
"""

from core.policy.gate import GateDecision, evaluate_tool_call, requires_approval_for

from ops_agent.extensions import register_default_extensions

register_default_extensions()

__all__ = ["GateDecision", "evaluate_tool_call", "requires_approval_for"]
