"""配置类内置工具：查询、生成计划、审批后执行。"""

from __future__ import annotations

import json
from typing import Any

from core.secret_store import SecretBox
from core.tools.types import Tool

from ops_agent.config_plan_service import (
    ALLOWED_OPS,
    ConfigPlanError,
    ConfigPlanNotFound,
    ConfigPlanService,
)
from ops_agent.settings_service import SettingsService

CONFIG_LIST_TOOL = "config_list"
CONFIG_PLAN_TOOL = "config_plan"
CONFIG_APPLY_TOOL = "config_apply"

_KINDS = (
    "workspaces",
    "servers",
    "access_nodes",
    "connection_links",
    "interaction_profiles",
    "otp_credentials",
    "groups",
)


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, default=str)


def _service(repo: Any) -> ConfigPlanService:
    return ConfigPlanService(
        repo,
        SettingsService(repo, SecretBox()),
        SecretBox(),
    )


def build_config_tools(repo: Any) -> dict[str, Tool]:
    def list_resources(arguments: dict[str, Any], settings: Any) -> str:
        try:
            items = _service(repo).list_resources(
                str(arguments.get("kind") or ""),
                query=str(arguments.get("query") or ""),
            )
        except ConfigPlanError as exc:
            return _json({"ok": False, "error": str(exc)})
        return _json({"ok": True, "count": len(items), "items": items})

    def create_plan(arguments: dict[str, Any], settings: Any) -> str:
        try:
            plan = _service(repo).create_plan(
                title=str(arguments.get("title") or ""),
                operations=list(arguments.get("operations") or []),
                test=bool(arguments.get("test", True)),
                scan=bool(arguments.get("scan", False)),
                workspace_id=(
                    str(arguments.get("workspace_id"))
                    if arguments.get("workspace_id")
                    else None
                ),
                created_by="agent",
            )
        except ConfigPlanError as exc:
            return _json({"ok": False, "error": str(exc)})
        return _json({"ok": True, "plan": plan})

    def apply_plan(arguments: dict[str, Any], settings: Any) -> str:
        plan_id = str(arguments.get("plan_id") or "").strip()
        if not plan_id:
            return _json({"ok": False, "error": "缺少 plan_id"})
        try:
            result = _service(repo).apply_plan(plan_id)
        except ConfigPlanNotFound as exc:
            return _json({"ok": False, "error": str(exc)})
        except ConfigPlanError as exc:
            return _json({"ok": False, "error": str(exc)})
        except Exception as exc:
            return _json(
                {
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}"[:500],
                }
            )
        return _json({"ok": True, **result})

    operations_schema = {
        "type": "array",
        "minItems": 1,
        "maxItems": 30,
        "description": (
            "按顺序执行的新建操作。支持的 op：create_workspace、create_access_node、"
            "create_server、create_interaction_profile、create_connection_link、"
            "bind_server、test_server。引用后面步骤创建的对象时按名称/别名引用。"
        ),
        "items": {
            "type": "object",
            "additionalProperties": True,
            "properties": {
                "op": {"type": "string", "enum": list(ALLOWED_OPS)},
                "reuse_existing": {
                    "type": "boolean",
                    "description": "同名对象已存在时复用而不是报冲突",
                },
                "name": {"type": "string", "description": "工作区/接入节点/流程/链路名称"},
                "alias": {"type": "string", "description": "服务器别名"},
                "kind": {"type": "string", "enum": ["jump", "bastion"]},
                "address": {"type": "string"},
                "ssh_user": {"type": "string"},
                "ssh_port": {"type": "integer"},
                "auth_method": {"type": "string", "enum": ["key", "password", "agent"]},
                "identity_file": {"type": "string"},
                "config_alias": {"type": "string", "description": "本机 ~/.ssh/config 别名"},
                "group_name": {"type": "string"},
                "description": {"type": "string"},
                "compat_mode": {"type": "string", "enum": ["native", "tssh", "native_tssh"]},
                "interaction_profile_name": {"type": "string"},
                "interaction_vars": {"type": "object"},
                "otp_credential_id": {"type": "string"},
                "jump_target": {"type": "string", "description": "跳板服务器别名"},
                "target": {"type": "string", "description": "链路目标服务器别名"},
                "nodes": {"type": "array", "items": {"type": "string"}},
                "resource_strategy": {"type": "string", "enum": ["index", "match"]},
                "resource_value": {"type": "string"},
                "expected_address": {"type": "string"},
                "account_prompt": {"type": "string"},
                "password_prompt": {"type": "string"},
                "steps": {"type": "string", "description": "交互流程步骤，每行 pattern => send"},
                "timeout_seconds": {"type": "integer"},
                "workspace": {"type": "string", "description": "工作区名称/ID"},
                "server": {"type": "string", "description": "服务器别名/ID"},
                "environment": {"type": "string"},
                "role": {"type": "string"},
            },
            "required": ["op"],
        },
    }

    return {
        CONFIG_LIST_TOOL: Tool(
            name=CONFIG_LIST_TOOL,
            description=(
                "查询当前 Agent 的配置对象：工作区、服务器、接入节点（跳板/堡垒机）、"
                "连接链路、交互流程、OTP 凭据和分组。只读，不返回密码或 OTP 种子。"
                "新建配置前先用它检查是否已存在、复用已有对象。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": list(_KINDS)},
                    "query": {"type": "string", "description": "按名称/别名/地址过滤"},
                },
                "required": ["kind"],
            },
            runner=list_resources,
            read_only=True,
            requires_approval=False,
            domain="config",
            tags=("config", "readonly", "workspace", "server", "jump", "bastion"),
        ),
        CONFIG_PLAN_TOOL: Tool(
            name=CONFIG_PLAN_TOOL,
            description=(
                "把自然语言配置需求整理成结构化计划（草稿），不写配置。"
                "先调用 config_list 检查已有对象；缺少的字段在结果 missing 中返回，"
                "冲突在 conflicts 中返回；需要密码时只返回 secret_requests，"
                "绝对不要在聊天里索取或接收密码。计划生成后请把标题、步骤、"
                "缺失/冲突/密钥需求展示给用户，等待用户确认后再调用 config_apply。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "计划标题"},
                    "operations": operations_schema,
                    "test": {
                        "type": "boolean",
                        "description": "为新建服务器追加连接测试步骤，默认 true",
                    },
                    "scan": {
                        "type": "boolean",
                        "description": "保留字段；v1 不自动扫描",
                    },
                    "workspace_id": {
                        "type": "string",
                        "description": "计划关联的工作区 ID（可选）",
                    },
                },
                "required": ["title", "operations"],
            },
            runner=create_plan,
            read_only=True,
            requires_approval=False,
            domain="config",
            tags=("config", "plan", "workspace", "server", "jump", "bastion"),
        ),
        CONFIG_APPLY_TOOL: Tool(
            name=CONFIG_APPLY_TOOL,
            description=(
                "执行一个已生成且用户已确认的配置计划。必须提供 config_plan 返回的 plan_id。"
                "该工具始终需要人工审批；计划缺少密钥或存在冲突时不会执行。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "plan_id": {"type": "string"},
                    "summary": {
                        "type": "string",
                        "description": "计划摘要，用于审批卡片展示",
                    },
                },
                "required": ["plan_id"],
            },
            runner=apply_plan,
            requires_approval=True,
            always_ask=True,
            read_only=False,
            destructive=False,
            domain="config",
            tags=("config", "provision", "approval"),
            approval_summary=lambda arguments: (
                "应用配置计划："
                + str(arguments.get("summary") or arguments.get("plan_id") or "")
            ),
        ),
    }
