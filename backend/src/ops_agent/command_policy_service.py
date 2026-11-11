"""命令执行策略的设置服务：规则 CRUD、全局开关与策略测试。"""

from __future__ import annotations

import dataclasses
import uuid
from typing import Any

from ops_agent.command_policy import (
    PARSER_VERSION,
    POLICY_TOOLS,
    SYSTEM_RULE_SOURCE,
    PolicySnapshot,
    evaluate_tool_policy,
    validate_rule_fields,
)
from ops_agent.config import Settings
from core.errors import SettingsError
from ops_agent.tool_policy import (
    DEFAULT_RISK_THRESHOLD,
    RISK_THRESHOLD_LEVELS,
    TOOL_POLICY_CATALOG,
    TOOL_POLICY_EFFECTS,
    TOOL_POLICY_EFFECT_LABELS,
    normalize_effect,
    normalize_threshold,
)
from ops_agent.settings.file import CommandRuleConfig, ToolPolicyConfig

_SYSTEM_RULES = (
    {
        "code": "system_critical_delete",
        "effect": "deny",
        "summary": "递归/强制删除关键根目录，或在关键路径批量删除",
    },
    {"code": "system_format", "effect": "deny", "summary": "格式化文件系统或擦除设备"},
    {"code": "system_block_device", "effect": "deny", "summary": "写入块设备"},
    {"code": "system_power", "effect": "deny", "summary": "关机、重启或切换运行级别"},
    {"code": "system_permissions", "effect": "deny", "summary": "递归修改关键路径权限"},
    {"code": "system_move", "effect": "deny", "summary": "移动关键路径"},
    {"code": "system_user", "effect": "deny", "summary": "删除 root 用户"},
    {"code": "system_kill", "effect": "deny", "summary": "终止所有进程"},
    {"code": "system_firewall", "effect": "deny", "summary": "清空或关闭防火墙"},
    {"code": "system_docker_prune", "effect": "ask", "summary": "Docker 全局清理"},
    {"code": "system_docker_volume_rm", "effect": "ask", "summary": "删除 Docker 卷"},
    {"code": "system_docker_rm", "effect": "ask", "summary": "删除容器"},
    {
        "code": "system_sensitive_read",
        "effect": "ask",
        "summary": "读取 .env、密钥、/etc/shadow 等敏感文件",
    },
    {
        "code": "system_critical_redirect",
        "effect": "deny",
        "summary": "重定向写入关键路径（/etc、/boot、/dev 等）",
    },
    {
        "code": "system_sensitive_write",
        "effect": "deny",
        "summary": "通过 tee/cp/mv/chmod 等写入敏感文件",
    },
    {
        "code": "system_protected_write",
        "effect": "ask",
        "summary": "通过 tee/cp/mv/chmod 等写入关键路径",
    },
    {
        "code": "system_critical_service",
        "effect": "ask",
        "summary": "重启 ssh/网络/docker 等关键服务",
    },
    {"code": "system_docker_remove", "effect": "ask", "summary": "删除 Docker 容器"},
    {"code": "system_docker_stop", "effect": "ask", "summary": "停止 Docker 容器"},
    {"code": "system_k8s_delete_pod", "effect": "ask", "summary": "删除 Kubernetes Pod"},
    {
        "code": "system_k8s_system_namespace",
        "effect": "deny",
        "summary": "删除 kube-system 等系统命名空间中的 Pod",
    },
    {
        "code": "system_k8s_scale_zero",
        "effect": "ask",
        "summary": "Kubernetes Deployment 缩容到 0",
    },
)


def _serialize_rule(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "name": record.name,
        "description": record.description,
        "enabled": bool(record.enabled),
        "effect": record.effect,
        "tools": list(record.tools or ("run_command", "run_shell")),
        "host_scope": dict(record.host_scope or {}),
        "matcher": dict(record.matcher or {}),
        "matcher_version": int(record.matcher_version or 1),
        "reason": record.reason,
        "version": int(record.version or 1),
        "created_by": record.created_by,
        "created_at": record.created_at.isoformat() if record.created_at else None,
        "updated_at": record.updated_at.isoformat() if record.updated_at else None,
    }


class CommandPolicyService:
    def __init__(self, repo: Any, config_service: Any = None) -> None:
        self.repo = repo
        if config_service is None:
            from core.secret_store import SecretBox
            from ops_agent.settings.config_service import ConfigService

            config_service = ConfigService(repo, SecretBox())
        self.config_service = config_service

    def _audit(self, action: str, summary: str, **metadata: Any) -> None:
        self.repo.record_audit(
            category="permission",
            action=action,
            outcome="succeeded",
            severity="warning",
            summary=summary,
            resource_type="command_policy",
            metadata=metadata,
        )

    def payload(self) -> dict[str, Any]:
        settings = self.repo.get_command_policy_settings()
        return {
            **settings,
            "parser_version": PARSER_VERSION,
            "system_rules": [
                {**item, "source": SYSTEM_RULE_SOURCE} for item in _SYSTEM_RULES
            ],
            "rules": [
                _serialize_rule(item) for item in self.repo.list_command_policy_rules()
            ],
        }

    def create_rule(self, payload: dict[str, Any]) -> dict[str, Any]:
        fields = validate_rule_fields(
            name=payload.get("name"),
            effect=payload.get("effect"),
            matcher=payload.get("matcher"),
            reason=payload.get("reason"),
            host_scope=payload.get("host_scope"),
            tools=payload.get("tools"),
        )
        rule_id = str(uuid.uuid4())
        config = CommandRuleConfig(
            id=rule_id,
            name=fields["name"],
            description=payload.get("description"),
            enabled=True,
            effect=fields["effect"],
            tools=list(fields.get("tools") or []),
            host_scope=dict(fields.get("host_scope") or {}),
            matcher=dict(fields.get("matcher") or {}),
            matcher_version=1,
            reason=fields["reason"],
            version=1,
        )

        def transform(document):
            document.policies.command_rules.append(config)
            return document

        self.config_service.mutate(transform)
        record = self.repo.get_command_policy_rule(rule_id)
        self._audit(
            "command_policy.rule_created",
            f"创建命令策略规则「{record.name}」",
            rule_id=record.id,
            version=record.version,
            effect=record.effect,
        )
        return _serialize_rule(record)

    def update_rule(self, rule_id: str, payload: dict[str, Any]) -> dict[str, Any] | None:
        existing = self.repo.get_command_policy_rule(rule_id)
        if existing is None:
            return None
        merged = {
            "name": payload.get("name", existing.name),
            "effect": payload.get("effect", existing.effect),
            "matcher": payload.get("matcher", dict(existing.matcher or {})),
            "reason": payload.get("reason", existing.reason),
            "host_scope": payload.get("host_scope", dict(existing.host_scope or {})),
            "tools": payload.get(
                "tools", list(existing.tools or ("run_command", "run_shell"))
            ),
        }
        fields = validate_rule_fields(**merged)

        def transform(document):
            target = next(
                (
                    item
                    for item in document.policies.command_rules
                    if item.id == rule_id
                ),
                None,
            )
            if target is None:
                raise SettingsError("命令策略规则不存在")
            target.name = fields["name"]
            target.description = payload.get(
                "description", existing.description
            )
            target.effect = fields["effect"]
            target.matcher = dict(fields.get("matcher") or {})
            target.host_scope = dict(fields.get("host_scope") or {})
            target.tools = list(fields.get("tools") or [])
            target.reason = fields["reason"]
            target.version = int(target.version or 1) + 1
            return document

        self.config_service.mutate(transform)
        record = self.repo.get_command_policy_rule(rule_id)
        self._audit(
            "command_policy.rule_updated",
            f"修改命令策略规则「{record.name}」",
            rule_id=record.id,
            version=record.version,
            effect=record.effect,
        )
        return _serialize_rule(record)

    def toggle_rule(self, rule_id: str, *, enabled: bool) -> dict[str, Any] | None:
        existing = self.repo.get_command_policy_rule(rule_id)
        if existing is None:
            return None

        def transform(document):
            target = next(
                (
                    item
                    for item in document.policies.command_rules
                    if item.id == rule_id
                ),
                None,
            )
            if target is None:
                raise SettingsError("命令策略规则不存在")
            target.enabled = enabled
            target.version = int(target.version or 1) + 1
            return document

        self.config_service.mutate(transform)
        record = self.repo.get_command_policy_rule(rule_id)
        self._audit(
            "command_policy.rule_toggled",
            f"{'启用' if enabled else '停用'}命令策略规则「{record.name}」",
            rule_id=record.id,
            version=record.version,
        )
        return _serialize_rule(record)

    def delete_rule(self, rule_id: str) -> bool:
        existing = self.repo.get_command_policy_rule(rule_id)
        if existing is None:
            return False
        name = existing.name

        def transform(document):
            document.policies.command_rules = [
                item
                for item in document.policies.command_rules
                if item.id != rule_id
            ]
            return document

        self.config_service.mutate(transform)
        self._audit(
            "command_policy.rule_deleted",
            f"删除命令策略规则「{name}」",
            rule_id=rule_id,
        )
        return True

    def tool_policy_payload(self) -> dict[str, Any]:
        snapshot = self.repo.get_tool_policy_snapshot()
        policies = snapshot.get("policies") or {}
        tools: list[dict[str, Any]] = []
        for item in TOOL_POLICY_CATALOG:
            tool_name = item["tool_name"]
            entry = policies.get(tool_name)
            tools.append(
                {
                    **item,
                    "configured": entry is not None,
                    "effect": entry.get("effect") if entry else None,
                    "risk_threshold": (
                        entry.get("risk_threshold") if entry else None
                    ),
                    "enabled": bool(entry.get("enabled", True)) if entry else True,
                    "note": entry.get("note") if entry else None,
                }
            )
        return {
            "revision": int(snapshot.get("revision", 0) or 0),
            "effects": [
                {
                    "value": effect,
                    "label": TOOL_POLICY_EFFECT_LABELS[effect],
                }
                for effect in TOOL_POLICY_EFFECTS
            ],
            "risk_levels": list(RISK_THRESHOLD_LEVELS),
            "default_risk_threshold": DEFAULT_RISK_THRESHOLD,
            "tools": tools,
        }

    def update_tool_policy(
        self, tool_name: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        if tool_name not in POLICY_TOOLS:
            raise ValueError(f"不支持的工具：{tool_name}")
        effect = normalize_effect(payload.get("effect"))
        risk_threshold = normalize_threshold(payload.get("risk_threshold"))
        if effect == "direct" and risk_threshold is None:
            risk_threshold = DEFAULT_RISK_THRESHOLD
        note = payload.get("note")
        config = ToolPolicyConfig(
            tool_name=tool_name,
            effect=effect,
            risk_threshold=risk_threshold,
            enabled=bool(payload.get("enabled", True)),
            note=str(note)[:300] if note else None,
        )

        def transform(document):
            document.policies.tools = [
                item
                for item in document.policies.tools
                if item.tool_name != tool_name
            ]
            document.policies.tools.append(config)
            return document

        self.config_service.mutate(transform)
        record = self.repo.get_tool_policy(tool_name)
        self._audit(
            "tool_policy.updated",
            f"更新工具「{tool_name}」审批策略为 {effect}",
            tool_name=tool_name,
            effect=effect,
            risk_threshold=risk_threshold,
            enabled=bool(record.enabled),
        )
        return {
            "tool_name": record.tool_name,
            "effect": record.effect,
            "risk_threshold": record.risk_threshold,
            "enabled": bool(record.enabled),
            "note": record.note,
        }

    def delete_tool_policy(self, tool_name: str) -> bool:
        if tool_name not in POLICY_TOOLS:
            raise ValueError(f"不支持的工具：{tool_name}")
        current = self.config_service.current_document()
        if not any(
            item.tool_name == tool_name for item in current.policies.tools
        ):
            return False

        def transform(document):
            document.policies.tools = [
                item
                for item in document.policies.tools
                if item.tool_name != tool_name
            ]
            return document

        self.config_service.mutate(transform)
        self._audit(
            "tool_policy.deleted",
            f"恢复工具「{tool_name}」为跟随命令策略",
            tool_name=tool_name,
        )
        return True

    def reset_tool_policies(self) -> int:
        current = self.config_service.current_document()
        count = len(current.policies.tools)
        if count == 0:
            return 0

        def transform(document):
            document.policies.tools = []
            return document

        self.config_service.mutate(transform)
        self._audit(
            "tool_policy.reset",
            f"重置 {count} 条按工具审批策略",
            count=count,
        )
        return count

    def update_enforcement(
        self,
        *,
        enforcement: str | None = None,
        strict: bool | None = None,
        enabled: bool | None = None,
    ) -> dict[str, Any]:
        if enforcement is not None and enforcement not in {"enforce", "observe"}:
            raise ValueError("enforcement 只能是 enforce 或 observe")

        def transform(document):
            policies = document.policies
            if enforcement is not None:
                policies.enforcement = enforcement
            if strict is not None:
                policies.strict = strict
            if enabled is not None:
                policies.enabled = enabled
            return document

        self.config_service.mutate(transform)
        result = self.repo.get_command_policy_settings()
        self._audit(
            "command_policy.enforcement_changed",
            "更新命令策略生效方式",
            enforcement=result.get("enforcement"),
            strict=result.get("strict"),
            enabled=result.get("enabled"),
            revision=result.get("revision"),
        )
        return result

    def observability(self, days: int = 7) -> dict[str, Any]:
        bounded = max(1, min(90, int(days or 7)))
        return self.repo.command_policy_observability(days=bounded)

    def test(self, payload: dict[str, Any]) -> dict[str, Any]:
        tool = str(payload.get("tool") or "run_command")
        if tool not in POLICY_TOOLS:
            raise ValueError(f"不支持的工具：{tool}")
        snapshot = PolicySnapshot.from_dict(self.repo.get_command_policy_snapshot())
        settings = dataclasses.replace(
            Settings.from_env(),
            command_policy=snapshot,
        )
        mode = str(payload.get("mode") or "auto")
        unattended = bool(payload.get("unattended"))
        arguments = dict(payload.get("arguments") or {})
        if payload.get("host"):
            arguments.setdefault("host", payload["host"])
        if payload.get("command"):
            arguments.setdefault("command", payload["command"])
        if payload.get("service"):
            arguments.setdefault("service", payload["service"])
        actual = evaluate_tool_policy(
            tool,
            arguments,
            settings=settings,
            mode=mode,
            unattended=unattended,
            snapshot=snapshot,
        )
        enforced = evaluate_tool_policy(
            tool,
            arguments,
            settings=settings,
            mode=mode,
            unattended=unattended,
            snapshot=dataclasses.replace(snapshot, enforcement="enforce"),
        )
        return {
            "decision": actual.as_event() if actual else None,
            "enforced": enforced.as_event() if enforced else None,
            "policy_revision": snapshot.revision,
            "parser_version": PARSER_VERSION,
            "executed": False,
        }
