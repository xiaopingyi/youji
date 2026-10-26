"""接入节点、连接链路与分组"""

from __future__ import annotations

import dataclasses
import json
import logging
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from openai import OpenAI

from ops_agent.config import (
    AccessNode,
    ConnectionPlan,
    ResourceSelector,
    ServerTarget,
    Settings,
)
from core.db import EMBEDDING_DIM
from core.model_metadata import (
    DEFAULT_CONTEXT_WINDOW,
    DEFAULT_MAX_OUTPUT_TOKENS,
    ModelMetadataError,
    detect_model_capabilities,
    fetch_models,
    lookup_known_capabilities,
)
from ops_agent.otp import OtpError, normalize_secret
from core.secret_store import SecretBox, SecretStoreError
from ops_agent.servers import test_target
from ops_agent.ssh_config import SshConfigError, list_hosts, resolve_alias
from core.streaming import create_model_turn
from ops_agent.settings.common import (
    _ALIAS_RE,
    _USER_RE,
    _ADDRESS_RE,
    _SERVICE_RE,
    _URL_PREFIXES,
    _REASONING_EFFORTS,
    _REASONING_MODES,
    _MODEL_PROTOCOLS,
    _KNOWLEDGE_SCOPES,
    _SERVER_AUTH_METHODS,
    _NODE_KINDS,
    _RESOURCE_STRATEGIES,
    _DEFAULT_BASTION_FLOW,
    SettingsError,
    SettingsNotFound,
    ConfigurationError,
    _compat_post_steps,
    _iso,
    _clean,
    _normalize_url,
    _normalize_optional_url,
    _normalize_services,
)

logger = logging.getLogger(__name__)

class ConnectionSettingsMixin:
    # ---------- access nodes / connection links ----------

    def _node_flow(self, record: Any) -> dict[str, str]:
        flow = getattr(record, "flow", None)
        if not isinstance(flow, dict):
            return {}
        return {str(key): str(value) for key, value in flow.items() if value is not None}

    def _link_nodes(self, link: Any) -> list[Any]:
        nodes = []
        for node_id in getattr(link, "node_ids", []) or []:
            node = self.repo.get_access_node(node_id)
            if node is not None:
                nodes.append(node)
        return nodes

    def _link_summary(self, link: Any) -> dict[str, Any]:
        nodes = self._link_nodes(link)
        target = self.repo.get_server_target(link.target_id)
        labels = [
            f"{'堡垒机' if node.kind == 'bastion' else '跳板'} {node.name}"
            for node in nodes
        ]
        if link.resource_value:
            labels.append(f"资源 {link.resource_value}")
        if target is not None:
            labels.append(target.alias)
        return {
            "id": link.id,
            "name": link.name,
            "group_name": getattr(link, "group_name", None),
            "description": link.description,
            "target_id": link.target_id,
            "target_alias": target.alias if target is not None else None,
            "target_address": target.address if target is not None else None,
            "nodes": [
                {
                    "id": node.id,
                    "name": node.name,
                    "kind": node.kind,
                    "config_alias": getattr(node, "config_alias", None),
                    "address": node.address,
                    "ssh_user": node.ssh_user,
                    "enabled": bool(node.enabled),
                }
                for node in nodes
            ],
            "summary": " → ".join(labels),
            "resource_strategy": link.resource_strategy,
            "resource_value": link.resource_value,
            "resource_pattern": link.resource_pattern,
            "expected_address": link.expected_address,
            "is_default": bool(link.is_default),
            "enabled": bool(link.enabled),
        }

    def access_node_dict(self, record: Any) -> dict[str, Any]:
        links = [
            link
            for link in self.repo.list_connection_links()
            if record.id in (link.node_ids or [])
        ]
        return {
            "id": record.id,
            "name": record.name,
            "kind": record.kind,
            "group_name": getattr(record, "group_name", None),
            "description": record.description,
            "config_alias": getattr(record, "config_alias", None),
            "address": record.address,
            "ssh_user": record.ssh_user,
            "ssh_port": record.ssh_port,
            "identity_file": record.identity_file,
            "auth_method": self._server_auth_method(record),
            "has_password": bool(getattr(record, "password_ciphertext", None)),
            "otp_credential_id": getattr(record, "otp_credential_id", None),
            "flow": self._node_flow(record),
            "used_by_links": [link.name for link in links],
            "enabled": bool(record.enabled),
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }

    def list_access_nodes(self) -> list[dict[str, Any]]:
        return [
            self.access_node_dict(record)
            for record in self.repo.list_access_nodes()
        ]

    def _access_node_values(
        self, payload: dict[str, Any], existing: Any = None
    ) -> dict[str, Any]:
        name = _clean(payload.get("name", existing.name if existing else ""))
        if not name:
            raise SettingsError("请填写接入节点名称")
        if len(name) > 100:
            raise SettingsError("接入节点名称不能超过 100 个字符")
        kind = _clean(
            payload.get("kind", getattr(existing, "kind", "jump") if existing else "jump")
        ) or "jump"
        if kind not in _NODE_KINDS:
            raise SettingsError("接入节点类型只能是跳板机或堡垒机")
        group_name = _clean(
            payload.get(
                "group_name",
                getattr(existing, "group_name", None) if existing is not None else "",
            )
        ) or None
        if group_name and len(group_name) > 100:
            raise SettingsError("接入节点分组不能超过 100 个字符")
        description = _clean(
            payload.get("description", existing.description if existing else "")
        ) or None
        config_alias = _clean(
            payload.get(
                "config_alias",
                getattr(existing, "config_alias", None) if existing else "",
            )
        ) or None
        if config_alias:
            if not _ALIAS_RE.match(config_alias):
                raise SettingsError("SSH 配置别名格式不合法")
            try:
                resolved_host = resolve_alias(config_alias)
            except SshConfigError as exc:
                raise SettingsError(f"无法解析 SSH 别名：{exc}") from exc
            if not resolved_host.hostname or not resolved_host.user:
                raise SettingsError("SSH 别名缺少主机地址或用户")
            if resolved_host.proxy_jump or resolved_host.proxy_command:
                raise SettingsError(
                    "该 SSH 别名自带 ProxyJump/ProxyCommand，暂不能作为接入节点；"
                    "请把中间跳板拆成独立节点"
                )
            address = None
            ssh_user = None
            ssh_port = resolved_host.port
        else:
            address = _clean(
                payload.get("address", existing.address if existing else "")
            ) or None
            if not address:
                raise SettingsError("接入节点必须填写地址或 SSH 配置别名")
            if not _ADDRESS_RE.match(address):
                raise SettingsError("接入节点地址格式不合法")
            ssh_user = _clean(
                payload.get("ssh_user", existing.ssh_user if existing else "")
            ) or None
            if not ssh_user:
                raise SettingsError("接入节点必须填写 SSH 用户")
            if not _USER_RE.match(ssh_user):
                raise SettingsError("接入节点 SSH 用户格式不合法")
            try:
                ssh_port = int(
                    payload.get("ssh_port", existing.ssh_port if existing else 22)
                )
            except (TypeError, ValueError) as exc:
                raise SettingsError("接入节点端口必须是数字") from exc
            if not 1 <= ssh_port <= 65535:
                raise SettingsError("接入节点端口必须在 1-65535 之间")

        auth_method = _clean(payload.get("auth_method"))
        if not auth_method:
            if _clean(payload.get("password")):
                auth_method = "password"
            elif _clean(payload.get("identity_file")):
                auth_method = "key"
            elif existing is not None:
                auth_method = self._server_auth_method(existing)
            else:
                auth_method = "agent"
        if auth_method not in _SERVER_AUTH_METHODS:
            raise SettingsError("接入节点认证方式必须是密钥、密码或 SSH Agent")
        identity_file = _clean(
            payload.get("identity_file", existing.identity_file if existing else "")
        ) or None
        if identity_file:
            identity_file = os.path.expanduser(identity_file)
        if config_alias:
            if auth_method == "key" and identity_file is None:
                auth_method = "agent"
        elif auth_method == "key":
            if not identity_file:
                raise SettingsError("密钥认证必须填写私钥路径")
        else:
            identity_file = None
        if auth_method == "password":
            supplied = payload.get("password")
            has_password = bool(
                (isinstance(supplied, str) and supplied != "")
                or (
                    existing is not None
                    and getattr(existing, "password_ciphertext", None)
                )
            )
            if not has_password:
                raise SettingsError("密码认证必须填写密码")

        otp_credential_id = _clean(
            payload.get(
                "otp_credential_id",
                getattr(existing, "otp_credential_id", None) if existing else None,
            )
        ) or None
        if kind == "jump":
            if otp_credential_id:
                raise SettingsError("跳板机节点不支持动态口令，请使用密码、密钥或 Agent")
            flow: dict[str, str] = {}
        else:
            if (
                otp_credential_id
                and self.repo.get_otp_credential(otp_credential_id) is None
            ):
                raise SettingsError("关联的动态口令不存在")
            raw_flow = payload.get(
                "flow", getattr(existing, "flow", {}) if existing else {}
            )
            if not isinstance(raw_flow, dict):
                raw_flow = {}
            mfa_pattern = _clean(
                raw_flow.get("mfa_pattern", "OTP" if otp_credential_id else "")
            )
            mfa_choice = _clean(raw_flow.get("mfa_choice", "1")) or "1"
            if mfa_pattern and not otp_credential_id:
                raise SettingsError("启用 MFA 菜单时必须关联动态口令")
            flow = {
                "mfa_pattern": mfa_pattern,
                "mfa_choice": mfa_choice if mfa_pattern else "",
            }
        current = self.repo.get_access_node_by_name(name)
        if current is not None and (
            existing is None or current.id != existing.id
        ):
            raise SettingsError(f"接入节点名称 {name} 已存在")
        return {
            "name": name,
            "kind": kind,
            "group_name": group_name,
            "description": description,
            "config_alias": config_alias,
            "address": address,
            "ssh_user": ssh_user,
            "ssh_port": ssh_port,
            "identity_file": identity_file,
            "auth_method": auth_method,
            "otp_credential_id": otp_credential_id,
            "flow": flow,
            "enabled": bool(
                payload.get("enabled", existing.enabled if existing else True)
            ),
        }

    def _access_node_password_ciphertext(
        self, payload: dict[str, Any], existing: Any, auth_method: str
    ) -> str | None:
        if auth_method != "password":
            return None
        supplied = payload.get("password")
        if isinstance(supplied, str) and supplied != "":
            return self.secret_box.encrypt(supplied)
        return (
            getattr(existing, "password_ciphertext", None)
            if existing is not None
            else None
        )

    def create_access_node(self, payload: dict[str, Any]) -> dict[str, Any]:
        values = self._access_node_values(payload)
        values["password_ciphertext"] = self._access_node_password_ciphertext(
            payload, None, values["auth_method"]
        )
        record = self.repo.create_access_node(**values)
        return self.access_node_dict(record)

    def update_access_node(
        self, node_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        existing = self.repo.get_access_node(node_id)
        if existing is None:
            raise SettingsNotFound("接入节点不存在")
        values = self._access_node_values(payload, existing)
        values["password_ciphertext"] = self._access_node_password_ciphertext(
            payload, existing, values["auth_method"]
        )
        record = self.repo.update_access_node(node_id, **values)
        if record is None:
            raise SettingsNotFound("接入节点不存在")
        return self.access_node_dict(record)

    def delete_access_node(self, node_id: str) -> bool:
        if self.repo.get_access_node(node_id) is None:
            raise SettingsNotFound("接入节点不存在")
        used = [
            link.name
            for link in self.repo.list_connection_links()
            if node_id in (link.node_ids or [])
        ]
        if used:
            raise SettingsError(
                "该接入节点正被以下链路使用，请先解除引用："
                + "、".join(used)
            )
        return self.repo.delete_access_node(node_id)

    def _to_access_node(self, record: Any) -> AccessNode:
        config_alias = getattr(record, "config_alias", None)
        address = record.address
        ssh_user = record.ssh_user
        ssh_port = record.ssh_port
        identity_file = getattr(record, "identity_file", None)
        if config_alias:
            try:
                host = resolve_alias(config_alias)
            except SshConfigError as exc:
                raise SettingsError(
                    f"接入节点 {record.name} 的 SSH 别名不可用：{exc}"
                ) from exc
            if not host.hostname or not host.user:
                raise SettingsError(f"接入节点 {record.name} 的 SSH 别名缺少地址或用户")
            if host.proxy_jump or host.proxy_command:
                raise SettingsError(
                    f"接入节点 {record.name} 的 SSH 别名自带 ProxyJump/ProxyCommand，"
                    "请把中间跳板拆成独立节点"
                )
            address = host.hostname
            ssh_user = host.user
            ssh_port = host.port
            identity_file = host.identity_file
        auth_method = self._server_auth_method(record)
        if config_alias:
            if getattr(record, "password_ciphertext", None):
                auth_method = "password"
            elif identity_file:
                auth_method = "key"
            else:
                auth_method = "agent"
        password = None
        ciphertext = getattr(record, "password_ciphertext", None)
        if auth_method == "password" and ciphertext:
            try:
                password = self.secret_box.decrypt(ciphertext)
            except SecretStoreError as exc:
                raise SettingsError(
                    f"接入节点 {record.name} 的密码不可用：{exc}"
                ) from exc
        otp_secret = None
        otp_algorithm = "SHA1"
        otp_digits = 6
        otp_period = 30
        otp_credential_id = getattr(record, "otp_credential_id", None)
        if otp_credential_id:
            credential = self.repo.get_otp_credential(otp_credential_id)
            if credential is not None and credential.enabled:
                try:
                    otp_secret = normalize_secret(
                        self.secret_box.decrypt(credential.secret_ciphertext)
                    )
                except (SecretStoreError, OtpError) as exc:
                    raise SettingsError(
                        f"接入节点 {record.name} 的动态口令不可用：{exc}"
                    ) from exc
                otp_algorithm = credential.algorithm
                otp_digits = credential.digits
                otp_period = credential.period
        if not address or not ssh_user:
            raise SettingsError(f"接入节点 {record.name} 缺少地址或 SSH 用户")
        return AccessNode(
            id=record.id,
            name=record.name,
            kind=record.kind,
            address=address,
            ssh_user=ssh_user,
            ssh_port=ssh_port,
            auth_method=auth_method,
            password=password,
            identity_file=identity_file,
            otp_credential_id=otp_credential_id,
            otp_secret=otp_secret,
            otp_algorithm=otp_algorithm,
            otp_digits=otp_digits,
            otp_period=otp_period,
            flow=self._node_flow(record),
            enabled=bool(record.enabled),
            config_alias=config_alias,
        )

    def _plan_for_link(
        self, link: Any, nodes_by_id: dict[str, AccessNode]
    ) -> ConnectionPlan:
        nodes: list[AccessNode] = []
        for node_id in link.node_ids or []:
            node = nodes_by_id.get(node_id)
            if node is None:
                raise SettingsError(
                    f"链路 {link.name} 引用的接入节点不存在或未启用"
                )
            nodes.append(node)
        if not nodes:
            raise SettingsError(f"链路 {link.name} 还没有接入节点")
        bastions = [index for index, node in enumerate(nodes) if node.is_bastion]
        if len(bastions) > 1:
            raise SettingsError(f"链路 {link.name} 只能包含一个堡垒机")
        if bastions and bastions[0] != len(nodes) - 1:
            raise SettingsError(f"链路 {link.name} 的堡垒机必须是最后一级")
        return ConnectionPlan(
            id=link.id,
            name=link.name,
            target_id=link.target_id,
            nodes=tuple(nodes),
            resource=ResourceSelector(
                strategy=link.resource_strategy,
                value=link.resource_value or "",
                pattern=link.resource_pattern or "退出",
                expected_address=link.expected_address,
            ),
            account_prompt=link.account_prompt or "",
            password_prompt=link.password_prompt or "",
            is_default=bool(link.is_default),
        )

    def _plans_by_target(self) -> dict[str, ConnectionPlan]:
        nodes_by_id: dict[str, AccessNode] = {}
        for record in self.repo.list_access_nodes():
            if not record.enabled:
                continue
            try:
                nodes_by_id[record.id] = self._to_access_node(record)
            except SettingsError as exc:
                logger.warning("跳过不可用的接入节点 %s：%s", record.name, exc)
        links = self.repo.list_connection_links()
        links.sort(key=lambda link: (not link.is_default, link.created_at))
        plans: dict[str, ConnectionPlan] = {}
        for link in links:
            if not link.enabled or link.target_id in plans:
                continue
            try:
                plans[link.target_id] = self._plan_for_link(link, nodes_by_id)
            except SettingsError as exc:
                logger.warning("跳过不可用的连接链路 %s：%s", link.name, exc)
        return plans

    def _node_as_jump_target(self, node: AccessNode) -> ServerTarget:
        return ServerTarget(
            alias=node.name,
            name=node.name,
            address=node.address,
            ssh_user=node.ssh_user,
            ssh_port=node.ssh_port,
            identity_file=node.identity_file,
            auth_method=node.auth_method,
            password=node.password,
            jump_only=True,
        )

    def _connection_steps(
        self, plan: ConnectionPlan, target: ServerTarget
    ) -> tuple[str, ...]:
        steps = [
            f"{'堡垒机' if node.is_bastion else '跳板'} {node.name}"
            for node in plan.nodes
        ]
        if plan.bastion is not None:
            if plan.resource.value:
                steps.append(f"资源 {plan.resource.value}")
            if plan.account_prompt and target.ssh_user:
                steps.append(f"目标账户 {target.ssh_user}")
            if plan.password_prompt and target.password:
                steps.append("目标密码")
        steps.append(f"目标 {target.alias}")
        return tuple(steps)

    def _connection_target(
        self, base: ServerTarget, plan: ConnectionPlan
    ) -> ServerTarget:
        base = self._resolved_target_for_link(base)
        jumps = tuple(self._node_as_jump_target(node) for node in plan.jump_nodes)
        steps = self._connection_steps(plan, base)
        if plan.bastion is None:
            return dataclasses.replace(
                base,
                jump_alias=None,
                jump_chain=jumps,
                compat_mode="native",
                connection=plan,
                connection_name=plan.name,
                connection_steps=steps,
            )
        bastion = plan.bastion
        flow = bastion.flow or {}
        mfa_pattern = str(flow.get("mfa_pattern") or "").strip()
        mfa_choice = str(flow.get("mfa_choice") or "").strip()
        post_steps: list[tuple[str, str]] = [
            (plan.resource.pattern or "退出", plan.resource.value or "")
        ]
        if plan.account_prompt and base.ssh_user:
            post_steps.append((plan.account_prompt, "{resource_user}"))
        if plan.password_prompt and base.password:
            post_steps.append((plan.password_prompt, "{resource_password}"))
        return dataclasses.replace(
            base,
            address=bastion.address,
            ssh_user=bastion.ssh_user,
            ssh_port=bastion.ssh_port,
            identity_file=bastion.identity_file,
            auth_method=bastion.auth_method,
            password=bastion.password,
            otp_credential_id=bastion.otp_credential_id,
            otp_secret=bastion.otp_secret,
            otp_algorithm=bastion.otp_algorithm,
            otp_digits=bastion.otp_digits,
            otp_period=bastion.otp_period,
            otp_mode="interactive",
            jump_alias=None,
            jump_chain=jumps,
            compat_mode="tssh",
            compat_menu_pattern=mfa_pattern or "OTP",
            compat_menu_choice=mfa_choice,
            compat_otp_pattern=mfa_pattern or "OTP",
            compat_tssh_path=base.compat_tssh_path,
            compat_post_steps=tuple(post_steps),
            compat_user=base.ssh_user,
            compat_password=base.password,
            compat_resource_strategy=plan.resource.strategy,
            compat_resource_value=plan.resource.value,
            compat_expected_address=plan.resource.expected_address,
            connection=plan,
            connection_name=plan.name,
            connection_steps=steps,
        )

    def _resolved_targets(self) -> list[tuple[Any, ServerTarget]]:
        records = [
            record for record in self.repo.list_server_targets() if record.enabled
        ]
        plans = self._plans_by_target()
        pairs: list[tuple[Any, ServerTarget]] = []
        for record in records:
            base = self._to_server_target(record)
            plan = plans.get(record.id)
            target = self._connection_target(base, plan) if plan else base
            pairs.append((record, target))
        servers = [target for _, target in pairs]
        resolved = self._attach_jump_chains(servers)
        by_alias = {server.alias: server for server in resolved}
        return [(record, by_alias[target.alias]) for record, target in pairs]

    def connection_dict(self, record: Any) -> dict[str, Any]:
        data = self._link_summary(record)
        data.update(
            {
                "target_id": record.target_id,
                "node_ids": list(record.node_ids or []),
                "resource_strategy": record.resource_strategy,
                "resource_value": record.resource_value,
                "resource_pattern": record.resource_pattern,
                "expected_address": record.expected_address,
                "account_prompt": record.account_prompt,
                "password_prompt": record.password_prompt,
                "is_default": bool(record.is_default),
                "enabled": bool(record.enabled),
                "created_at": _iso(record.created_at),
                "updated_at": _iso(record.updated_at),
            }
        )
        return data

    def list_connections(self) -> list[dict[str, Any]]:
        return [
            self.connection_dict(record)
            for record in self.repo.list_connection_links()
        ]

    def _group_records(self) -> list[tuple[str, Any]]:
        records: list[tuple[str, Any]] = []
        records.extend(
            ("servers", record)
            for record in self.repo.list_server_targets()
            if not getattr(record, "jump_only", False)
        )
        records.extend(("nodes", record) for record in self.repo.list_access_nodes())
        records.extend(
            ("links", record) for record in self.repo.list_connection_links()
        )
        records.extend(
            ("otp", record) for record in self.repo.list_otp_credentials()
        )
        return records

    def list_connection_groups(self) -> list[dict[str, Any]]:
        groups: dict[str, dict[str, Any]] = {}
        for kind, record in self._group_records():
            name = _clean(getattr(record, "group_name", ""))
            if not name:
                continue
            entry = groups.setdefault(
                name,
                {"name": name, "servers": 0, "nodes": 0, "links": 0, "otp": 0},
            )
            entry[kind] += 1
        result = []
        for entry in groups.values():
            entry["total"] = (
                entry["servers"]
                + entry["nodes"]
                + entry["links"]
                + entry["otp"]
            )
            result.append(entry)
        return sorted(result, key=lambda item: item["name"].lower())

    def rename_connection_group(
        self, from_name: str, to_name: str
    ) -> dict[str, Any]:
        source = _clean(from_name)
        target = _clean(to_name)
        if not source:
            raise SettingsError("请选择要重命名的分组")
        if not target:
            raise SettingsError("新分组名称不能为空；如需取消分组请使用删除")
        if len(target) > 100:
            raise SettingsError("分组名称不能超过 100 个字符")
        updated = 0
        for kind, record in self._group_records():
            if _clean(getattr(record, "group_name", "")) != source:
                continue
            if kind == "servers":
                self.repo.update_server_target(record.id, group_name=target)
            elif kind == "nodes":
                self.repo.update_access_node(record.id, group_name=target)
            elif kind == "links":
                self.repo.update_connection_link(record.id, group_name=target)
            else:
                self.repo.update_otp_credential(record.id, group_name=target)
            updated += 1
        if updated == 0:
            raise SettingsError("该分组不存在或已为空")
        return {
            "from_name": source,
            "to_name": target,
            "updated": updated,
            "groups": self.list_connection_groups(),
        }

    def delete_connection_group(self, name: str) -> dict[str, Any]:
        source = _clean(name)
        if not source:
            raise SettingsError("请选择要删除的分组")
        updated = 0
        for kind, record in self._group_records():
            if _clean(getattr(record, "group_name", "")) != source:
                continue
            if kind == "servers":
                self.repo.update_server_target(record.id, group_name=None)
            elif kind == "nodes":
                self.repo.update_access_node(record.id, group_name=None)
            elif kind == "links":
                self.repo.update_connection_link(record.id, group_name=None)
            else:
                self.repo.update_otp_credential(record.id, group_name=None)
            updated += 1
        if updated == 0:
            raise SettingsError("该分组不存在或已为空")
        return {
            "name": source,
            "updated": updated,
            "groups": self.list_connection_groups(),
        }

    def _target_identity(self, target: Any) -> tuple[str | None, str | None]:
        address = getattr(target, "address", None)
        user = getattr(target, "ssh_user", None)
        if address and user:
            return address, user
        try:
            host = resolve_alias(target.alias)
        except SshConfigError:
            return address, user
        return address or host.hostname, user or host.user

    def _resolved_target_for_link(self, target: ServerTarget) -> ServerTarget:
        address, user = self._target_identity(target)
        if not address or not user:
            return target
        ssh_port = target.ssh_port
        identity_file = target.identity_file
        if not target.address:
            try:
                host = resolve_alias(target.alias)
            except SshConfigError:
                host = None
            if host is not None:
                ssh_port = host.port
                identity_file = identity_file or host.identity_file
        return dataclasses.replace(
            target,
            address=address,
            ssh_user=user,
            ssh_port=ssh_port,
            identity_file=identity_file,
        )

    def _connection_values(
        self, payload: dict[str, Any], existing: Any = None
    ) -> dict[str, Any]:
        name = _clean(payload.get("name", existing.name if existing else ""))
        if not name:
            raise SettingsError("请填写连接链路名称")
        if len(name) > 100:
            raise SettingsError("连接链路名称不能超过 100 个字符")
        group_name = _clean(
            payload.get(
                "group_name",
                getattr(existing, "group_name", None) if existing is not None else "",
            )
        ) or None
        if group_name and len(group_name) > 100:
            raise SettingsError("连接链路分组不能超过 100 个字符")
        target_id = _clean(
            payload.get("target_id", existing.target_id if existing else "")
        )
        target = self.repo.get_server_target(target_id)
        if target is None:
            raise SettingsError("连接链路的目标服务器不存在")
        if getattr(target, "jump_only", False):
            raise SettingsError("连接链路的目标不能是仅跳板服务器")
        if existing is not None and target_id != existing.target_id:
            raise SettingsError("连接链路不能更换目标服务器，请新建链路")
        raw_node_ids = payload.get(
            "node_ids", existing.node_ids if existing else []
        )
        if not isinstance(raw_node_ids, list):
            raise SettingsError("连接链路的接入节点必须是数组")
        node_ids = [str(item) for item in raw_node_ids]
        if not node_ids:
            raise SettingsError("连接链路至少需要一个接入节点")
        if len(set(node_ids)) != len(node_ids):
            raise SettingsError("连接链路的接入节点不能重复")
        nodes = []
        for node_id in node_ids:
            node = self.repo.get_access_node(node_id)
            if node is None:
                raise SettingsError("连接链路引用的接入节点不存在")
            if not node.enabled:
                raise SettingsError(f"接入节点 {node.name} 未启用")
            nodes.append(node)
        bastions = [index for index, node in enumerate(nodes) if node.kind == "bastion"]
        if len(bastions) > 1:
            raise SettingsError("连接链路只能包含一个堡垒机")
        if bastions and bastions[0] != len(nodes) - 1:
            raise SettingsError("堡垒机必须是连接链路的最后一级")
        has_bastion = bool(bastions)
        resource_strategy = _clean(
            payload.get(
                "resource_strategy",
                existing.resource_strategy if existing else "match",
            )
        ) or "match"
        if resource_strategy not in _RESOURCE_STRATEGIES:
            raise SettingsError("资源匹配方式只能是按 IP/名称匹配或固定序号")
        resource_value = _clean(
            payload.get(
                "resource_value", existing.resource_value if existing else ""
            )
        ) or ""
        resource_pattern = _clean(
            payload.get(
                "resource_pattern",
                existing.resource_pattern if existing else "退出",
            )
        ) or "退出"
        expected_address = _clean(
            payload.get(
                "expected_address", existing.expected_address if existing else ""
            )
        ) or None
        account_prompt = _clean(
            payload.get(
                "account_prompt",
                existing.account_prompt if existing else "账户:",
            )
        )
        password_prompt = _clean(
            payload.get(
                "password_prompt",
                existing.password_prompt if existing else "密码:",
            )
        )
        if has_bastion:
            target_address, target_user = self._target_identity(target)
            if not target_address:
                raise SettingsError(
                    "含堡垒机的链路必须为目标服务器填写真实地址或可解析的 SSH 别名"
                )
            if not target_user:
                raise SettingsError(
                    "含堡垒机的链路必须为目标服务器填写 SSH 用户或可解析的 SSH 别名"
                )
            if not resource_value:
                raise SettingsError("含堡垒机的链路必须填写资源匹配值或菜单序号")
            if resource_strategy == "index" and not resource_value.isdigit():
                raise SettingsError("固定序号必须填写数字")
            if resource_strategy == "match" and not expected_address:
                expected_address = target_address or resource_value
            if account_prompt and not target_user:
                raise SettingsError("配置了目标账户提示时，目标服务器必须有 SSH 用户")
            if password_prompt and not getattr(
                target, "password_ciphertext", None
            ):
                raise SettingsError(
                    "配置了目标密码提示时，目标服务器必须有密码；"
                    "如果堡垒机使用 SSO，请清空目标密码提示"
                )
        else:
            resource_strategy = "match"
            resource_value = ""
            resource_pattern = "退出"
            expected_address = None
        current = self.repo.get_connection_link_by_name(name)
        if current is not None and (
            existing is None or current.id != existing.id
        ):
            raise SettingsError(f"连接链路名称 {name} 已存在")
        return {
            "name": name,
            "group_name": group_name,
            "description": _clean(
                payload.get(
                    "description", existing.description if existing else ""
                )
            )
            or None,
            "target_id": target_id,
            "node_ids": node_ids,
            "resource_strategy": resource_strategy,
            "resource_value": resource_value,
            "resource_pattern": resource_pattern,
            "expected_address": expected_address,
            "account_prompt": account_prompt,
            "password_prompt": password_prompt,
            "is_default": bool(
                payload.get(
                    "is_default", existing.is_default if existing else False
                )
            ),
            "enabled": bool(
                payload.get("enabled", existing.enabled if existing else True)
            ),
        }

    def _ensure_default_link(
        self, target_id: str, *, prefer_exclude: str | None = None
    ) -> None:
        links = [
            link
            for link in self.repo.list_connection_links()
            if link.target_id == target_id and link.enabled
        ]
        if links and not any(link.is_default for link in links):
            candidates = [
                link for link in links if link.id != prefer_exclude
            ] or links
            self.repo.update_connection_link(
                candidates[0].id, is_default=True
            )

    def create_connection_link(self, payload: dict[str, Any]) -> dict[str, Any]:
        values = self._connection_values(payload)
        if values["is_default"]:
            self.repo.clear_default_connection_links(values["target_id"])
        existing = [
            link
            for link in self.repo.list_connection_links()
            if link.target_id == values["target_id"]
        ]
        if not existing:
            values["is_default"] = True
        record = self.repo.create_connection_link(**values)
        self._ensure_default_link(values["target_id"])
        return self.connection_dict(record)

    def update_connection_link(
        self, link_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        existing = self.repo.get_connection_link(link_id)
        if existing is None:
            raise SettingsNotFound("连接链路不存在")
        values = self._connection_values(payload, existing)
        if values["is_default"]:
            self.repo.clear_default_connection_links(
                values["target_id"], except_id=link_id
            )
        record = self.repo.update_connection_link(link_id, **values)
        if record is None:
            raise SettingsNotFound("连接链路不存在")
        self._ensure_default_link(
            values["target_id"],
            prefer_exclude=link_id if not values["is_default"] else None,
        )
        return self.connection_dict(record)

    def delete_connection_link(self, link_id: str) -> bool:
        existing = self.repo.get_connection_link(link_id)
        if existing is None:
            raise SettingsNotFound("连接链路不存在")
        deleted = self.repo.delete_connection_link(link_id)
        self._ensure_default_link(existing.target_id)
        return deleted

    def test_connection(self, link_id: str) -> dict[str, Any]:
        record = self.repo.get_connection_link(link_id)
        if record is None:
            raise SettingsNotFound("连接链路不存在")
        target_record = self.repo.get_server_target(record.target_id)
        if target_record is None:
            raise SettingsNotFound("链路目标服务器不存在")
        nodes_by_id: dict[str, AccessNode] = {}
        for node in self.repo.list_access_nodes():
            if node.enabled:
                nodes_by_id[node.id] = self._to_access_node(node)
        plan = self._plan_for_link(record, nodes_by_id)
        base = self._to_server_target(target_record)
        target = self._connection_target(base, plan)
        result = test_target(target)
        result["connection"] = self.connection_dict(record)
        return result
