"""自然语言配置计划：把结构化意图变成可审批、可审计的新建步骤。"""

from __future__ import annotations

import hashlib
import json
import uuid
from typing import Any

from pydantic import ValidationError

from core.secret_store import SecretBox
from ops_agent.api_models import (
    AccessNodeCreateRequest,
    ConnectionLinkCreateRequest,
    InteractionProfileCreateRequest,
    ServerTargetCreateRequest,
)
from ops_agent.settings_service import SettingsError, SettingsService

ALLOWED_OPS = (
    "create_workspace",
    "create_access_node",
    "create_server",
    "create_interaction_profile",
    "create_connection_link",
    "bind_server",
    "test_server",
)
_META_KEYS = {"op", "ref", "reuse_existing"}


class ConfigPlanError(RuntimeError):
    pass


class ConfigPlanNotFound(ConfigPlanError):
    pass


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _hash_steps(steps: list[dict[str, Any]]) -> str:
    stable = [
        {
            key: value
            for key, value in step.items()
            if key not in {"status", "error"}
        }
        for step in steps
    ]
    return hashlib.sha256(_canonical(stable).encode("utf-8")).hexdigest()


def _substitute(value: Any, refs: dict[str, str]) -> Any:
    if isinstance(value, dict):
        if set(value) == {"$ref"}:
            key = str(value["$ref"])
            return refs.get(key, value)
        return {key: _substitute(item, refs) for key, item in value.items()}
    if isinstance(value, list):
        return [_substitute(item, refs) for item in value]
    return value


class ConfigPlanService:
    def __init__(
        self,
        repo: Any,
        settings_service: SettingsService,
        secret_box: SecretBox,
    ) -> None:
        self.repo = repo
        self.settings = settings_service
        self.secret_box = secret_box

    # ---------- read ----------

    def list_resources(self, kind: str, *, query: str = "") -> list[dict[str, Any]]:
        kind = str(kind or "").strip()
        needle = query.strip().lower()

        def match(*values: Any) -> bool:
            if not needle:
                return True
            return any(needle in str(value or "").lower() for value in values)

        if kind == "workspaces":
            return [
                {
                    "id": item.id,
                    "name": item.name,
                    "description": item.description,
                    "folders": list(item.folders or []),
                    "icon": item.icon,
                    "color": item.color,
                    "archived_at": item.archived_at,
                }
                for item in self.repo.list_workspaces()
                if match(item.name, item.description)
            ]
        if kind == "servers":
            return [
                {
                    "id": item.id,
                    "alias": item.alias,
                    "name": item.name,
                    "group_name": item.group_name,
                    "address": item.address,
                    "ssh_user": item.ssh_user,
                    "ssh_port": item.ssh_port,
                    "auth_method": item.auth_method,
                    "config_alias": item.config_alias,
                    "compat_mode": item.compat_mode,
                    "interaction_profile_id": item.interaction_profile_id,
                    "jump_target_id": item.jump_target_id,
                    "has_password": bool(item.password_ciphertext),
                    "enabled": item.enabled,
                }
                for item in self.repo.list_server_targets()
                if match(item.alias, item.name, item.group_name, item.address)
            ]
        if kind == "access_nodes":
            return [
                {
                    "id": item.id,
                    "name": item.name,
                    "kind": item.kind,
                    "group_name": item.group_name,
                    "address": item.address,
                    "ssh_user": item.ssh_user,
                    "ssh_port": item.ssh_port,
                    "auth_method": item.auth_method,
                    "config_alias": item.config_alias,
                    "has_password": bool(item.password_ciphertext),
                    "enabled": item.enabled,
                }
                for item in self.repo.list_access_nodes()
                if match(item.name, item.group_name, item.address)
            ]
        if kind == "connection_links":
            return [
                {
                    "id": item.id,
                    "name": item.name,
                    "group_name": item.group_name,
                    "target_id": item.target_id,
                    "node_ids": list(item.node_ids or []),
                    "resource_strategy": item.resource_strategy,
                    "resource_value": item.resource_value,
                    "expected_address": item.expected_address,
                    "is_default": item.is_default,
                    "enabled": item.enabled,
                }
                for item in self.repo.list_connection_links()
                if match(item.name, item.group_name)
            ]
        if kind == "interaction_profiles":
            return [
                {
                    "id": item.id,
                    "name": item.name,
                    "description": item.description,
                    "timeout_seconds": item.timeout_seconds,
                    "enabled": item.enabled,
                }
                for item in self.repo.list_interaction_profiles()
                if match(item.name, item.description)
            ]
        if kind == "otp_credentials":
            return [
                {
                    "id": item.id,
                    "name": item.name,
                    "issuer": item.issuer,
                    "account": item.account,
                    "enabled": item.enabled,
                }
                for item in self.repo.list_otp_credentials()
                if match(item.name, item.issuer, item.account)
            ]
        if kind == "groups":
            groups: list[str] = []
            for item in (
                list(self.repo.list_server_targets())
                + list(self.repo.list_access_nodes())
                + list(self.repo.list_connection_links())
            ):
                name = str(getattr(item, "group_name", "") or "").strip()
                if name and name not in groups and match(name):
                    groups.append(name)
            return [{"name": name} for name in groups]
        raise ConfigPlanError(
            "kind 必须是 workspaces / servers / access_nodes / connection_links / "
            "interaction_profiles / otp_credentials / groups"
        )

    def get_plan(self, plan_id: str) -> dict[str, Any]:
        record = self.repo.get_config_plan(plan_id)
        if record is None:
            raise ConfigPlanNotFound("配置计划不存在")
        return self._plan_view(record)

    def list_plans(self, limit: int = 50) -> list[dict[str, Any]]:
        return [
            self._plan_view(record)
            for record in self.repo.list_config_plans(limit)
        ]

    def _plan_view(self, record: Any) -> dict[str, Any]:
        plan = dict(record.plan or {})
        plan["id"] = record.id
        plan["title"] = record.title
        plan["status"] = record.status
        plan["plan_hash"] = record.plan_hash
        plan["created_at"] = record.created_at
        plan["applied_at"] = record.applied_at
        if record.result is not None:
            plan["result"] = record.result
        if record.error:
            plan["error"] = record.error
        return plan

    # ---------- planning ----------

    def create_plan(
        self,
        *,
        title: str,
        operations: list[dict[str, Any]],
        test: bool = True,
        scan: bool = False,
        workspace_id: str | None = None,
        created_by: str = "local-user",
    ) -> dict[str, Any]:
        title = str(title or "").strip()
        if not title:
            raise ConfigPlanError("计划标题不能为空")
        if not isinstance(operations, list) or not operations:
            raise ConfigPlanError("operations 至少包含一个操作")
        if len(operations) > 30:
            raise ConfigPlanError("单个计划最多 30 个操作")

        catalog = self._catalog()
        created = {"workspace": set(), "server": set(), "node": set(), "profile": set()}
        steps: list[dict[str, Any]] = []
        missing: list[str] = []
        conflicts: list[str] = []
        warnings: list[str] = []
        secrets: list[dict[str, Any]] = []
        tested: set[str] = set()

        for index, raw in enumerate(operations, start=1):
            if not isinstance(raw, dict):
                missing.append(f"第 {index} 个操作不是对象")
                continue
            op = str(raw.get("op") or "").strip()
            if op not in ALLOWED_OPS:
                missing.append(f"第 {index} 个操作 op={op!r} 不受支持")
                continue
            builder = getattr(self, f"_plan_{op}", None)
            if builder is None:
                missing.append(f"第 {index} 个操作 {op} 暂不支持")
                continue
            builder(
                index,
                raw,
                catalog=catalog,
                created=created,
                steps=steps,
                missing=missing,
                conflicts=conflicts,
                warnings=warnings,
                secrets=secrets,
            )
            if op == "test_server":
                target = str(raw.get("server") or raw.get("server_id") or "").strip()
                if target:
                    tested.add(target)

        if test:
            for step in list(steps):
                if step["op"] != "create_server":
                    continue
                ref = str(step.get("ref") or "")
                if not ref or ref in tested:
                    continue
                steps.append(
                    {
                        "seq": len(steps) + 1,
                        "op": "test_server",
                        "title": f"测试连接 {ref}",
                        "payload": {"server_id": {"$ref": f"server:{ref}"}},
                        "secret_keys": [],
                        "secret_fields": {},
                        "status": "pending",
                    }
                )
                tested.add(ref)

        if not steps and not missing and not conflicts:
            missing.append("计划没有可执行的步骤")
        status = "invalid" if missing or conflicts else (
            "needs_secrets" if secrets else "ready"
        )
        plan = {
            "title": title,
            "status": status,
            "workspace_id": workspace_id,
            "steps": steps,
            "missing": missing,
            "conflicts": conflicts,
            "warnings": warnings,
            "secret_requests": secrets,
            "test": bool(test),
            "scan": bool(scan),
            "summary": self._summary(steps, secrets),
        }
        plan_hash = _hash_steps(steps)
        record = self.repo.create_config_plan(
            title=title,
            operations=operations,
            plan=plan,
            plan_hash=plan_hash,
            workspace_id=workspace_id,
            created_by=created_by,
        )
        plan["id"] = record.id
        plan["plan_hash"] = plan_hash
        self.repo.update_config_plan(record.id, plan=plan)
        return plan

    def _summary(
        self, steps: list[dict[str, Any]], secrets: list[dict[str, Any]]
    ) -> str:
        counts: dict[str, int] = {}
        for step in steps:
            counts[step["op"]] = counts.get(step["op"], 0) + 1
        parts = [f"{op} {count}" for op, count in counts.items()]
        if secrets:
            parts.append(f"需要填写 {len(secrets)} 项密钥")
        return "；".join(parts) or "无步骤"

    def _catalog(self) -> dict[str, dict[str, Any]]:
        workspaces = list(self.repo.list_workspaces())
        servers = list(self.repo.list_server_targets())
        nodes = list(self.repo.list_access_nodes())
        links = list(self.repo.list_connection_links())
        profiles = list(self.repo.list_interaction_profiles())
        return {
            "workspaces_by_id": {str(item.id): item for item in workspaces},
            "workspaces_by_name": {
                str(item.name): item for item in workspaces if item.name
            },
            "servers_by_id": {str(item.id): item for item in servers},
            "servers_by_alias": {
                str(item.alias): item for item in servers if item.alias
            },
            "nodes_by_id": {str(item.id): item for item in nodes},
            "nodes_by_name": {str(item.name): item for item in nodes if item.name},
            "links_by_id": {str(item.id): item for item in links},
            "links_by_name": {
                str(item.name): item for item in links if item.name
            },
            "profiles_by_id": {str(item.id): item for item in profiles},
            "profiles_by_name": {
                str(item.name): item for item in profiles if item.name
            },
        }

    def _resolve(
        self,
        kind: str,
        value: Any,
        *,
        catalog: dict[str, dict[str, Any]],
        created: dict[str, set[str]],
    ) -> tuple[Any, str | None]:
        text = str(value or "").strip()
        if not text:
            return None, f"缺少 {kind} 引用"
        by_id = catalog.get(f"{kind}s_by_id", {})
        by_name_key = {
            "workspace": "workspaces_by_name",
            "server": "servers_by_alias",
            "node": "nodes_by_name",
            "profile": "profiles_by_name",
        }[kind]
        by_name = catalog.get(by_name_key, {})
        if text in by_id:
            return text, None
        if text in by_name:
            return str(getattr(by_name[text], "id")), None
        if text in created[kind]:
            return {"$ref": f"{kind}:{text}"}, None
        return None, f"{kind} {text} 不存在，且不在本计划前面创建"

    # ---------- operation builders ----------

    def _plan_create_workspace(
        self,
        index: int,
        raw: dict[str, Any],
        *,
        catalog: dict[str, Any],
        created: dict[str, set[str]],
        steps: list[dict[str, Any]],
        missing: list[str],
        conflicts: list[str],
        warnings: list[str],
        secrets: list[dict[str, Any]],
    ) -> None:
        name = str(raw.get("name") or "").strip()
        if not name:
            missing.append(f"第 {index} 步 create_workspace 缺少 name")
            return
        if name in catalog["workspaces_by_name"]:
            if raw.get("reuse_existing"):
                warnings.append(f"复用已有工作区 {name}")
                return
            conflicts.append(f"工作区 {name} 已存在；如需复用请设置 reuse_existing=true")
            return
        payload = {
            "name": name,
            "description": raw.get("description"),
            "folders": raw.get("folders") or [],
            "instructions": raw.get("instructions"),
            "icon": raw.get("icon"),
            "color": raw.get("color"),
            "index_enabled": raw.get("index_enabled", True),
            "enabled": raw.get("enabled", True),
        }
        if not isinstance(payload["folders"], list):
            missing.append(f"第 {index} 步 create_workspace.folders 必须是数组")
            return
        created["workspace"].add(name)
        steps.append(
            {
                "seq": len(steps) + 1,
                "op": "create_workspace",
                "ref": name,
                "title": f"创建工作区 {name}",
                "payload": payload,
                "secret_keys": [],
                "secret_fields": {},
                "status": "pending",
            }
        )

    def _plan_create_access_node(
        self,
        index: int,
        raw: dict[str, Any],
        *,
        catalog: dict[str, Any],
        created: dict[str, set[str]],
        steps: list[dict[str, Any]],
        missing: list[str],
        conflicts: list[str],
        warnings: list[str],
        secrets: list[dict[str, Any]],
    ) -> None:
        name = str(raw.get("name") or "").strip()
        if not name:
            missing.append(f"第 {index} 步 create_access_node 缺少 name")
            return
        if name in catalog["nodes_by_name"]:
            if raw.get("reuse_existing"):
                warnings.append(f"复用已有接入节点 {name}")
                return
            conflicts.append(f"接入节点 {name} 已存在；如需复用请设置 reuse_existing=true")
            return
        payload = {
            key: value
            for key, value in raw.items()
            if key not in _META_KEYS
        }
        auth_method = str(payload.get("auth_method") or "agent")
        if auth_method == "key" and not payload.get("identity_file"):
            missing.append(f"第 {index} 步接入节点 {name} 使用 key 认证，需要 identity_file")
        if auth_method == "password":
            payload.pop("password", None)
            key = f"op{index}:password"
            payload["_password_secret"] = key
            secrets.append(
                {
                    "key": key,
                    "kind": "password",
                    "label": f"接入节点 {name} 的 SSH 密码",
                    "target": f"access_node:{name}",
                }
            )
        if raw.get("otp_required") and not payload.get("otp_credential_id"):
            missing.append(
                f"第 {index} 步接入节点 {name} 需要 OTP；请先导入凭据并填写 otp_credential_id"
            )
        payload.pop("otp_required", None)
        if auth_method in {"key", "password"} and not (
            payload.get("address") and payload.get("ssh_user")
        ):
            missing.append(
                f"第 {index} 步接入节点 {name} 使用 {auth_method} 认证，需要 address 和 ssh_user"
            )
        if auth_method == "agent" and not (
            payload.get("config_alias")
            or (payload.get("address") and payload.get("ssh_user"))
        ):
            missing.append(
                f"第 {index} 步接入节点 {name} 使用 agent 认证，需要 config_alias 或 address+ssh_user"
            )
        try:
            AccessNodeCreateRequest.model_validate(
                {
                    **payload,
                    "name": name,
                    "kind": raw.get("kind", "jump"),
                    "auth_method": auth_method,
                    "password": "pending" if auth_method == "password" else None,
                }
            )
        except ValidationError as exc:
            for error in exc.errors():
                location = ".".join(str(item) for item in error["loc"])
                missing.append(f"第 {index} 步接入节点 {name}.{location}: {error['msg']}")
            return
        payload.pop("_password_secret", None)
        created["node"].add(name)
        steps.append(
            {
                "seq": len(steps) + 1,
                "op": "create_access_node",
                "ref": name,
                "title": f"创建接入节点 {name}",
                "payload": payload,
                "secret_keys": [key] if auth_method == "password" else [],
                "secret_fields": {"password": key}
                if auth_method == "password"
                else {},
                "status": "pending",
            }
        )

    def _plan_create_server(
        self,
        index: int,
        raw: dict[str, Any],
        *,
        catalog: dict[str, Any],
        created: dict[str, set[str]],
        steps: list[dict[str, Any]],
        missing: list[str],
        conflicts: list[str],
        warnings: list[str],
        secrets: list[dict[str, Any]],
    ) -> None:
        alias = str(raw.get("alias") or "").strip()
        if not alias:
            missing.append(f"第 {index} 步 create_server 缺少 alias")
            return
        if alias in catalog["servers_by_alias"]:
            if raw.get("reuse_existing"):
                warnings.append(f"复用已有服务器 {alias}")
                return
            conflicts.append(f"服务器 {alias} 已存在；如需复用请设置 reuse_existing=true")
            return
        payload = {
            key: value
            for key, value in raw.items()
            if key not in _META_KEYS
            and key not in {"interaction_profile_name", "jump_target", "jump_target_alias", "otp_required"}
        }
        profile_name = raw.get("interaction_profile_name")
        if profile_name:
            profile_id, error = self._resolve(
                "profile", profile_name, catalog=catalog, created=created
            )
            if error:
                missing.append(f"第 {index} 步服务器 {alias}: {error}")
            else:
                payload["interaction_profile_id"] = profile_id
        jump = raw.get("jump_target") or raw.get("jump_target_alias")
        if jump:
            jump_id, error = self._resolve(
                "server", jump, catalog=catalog, created=created
            )
            if error:
                missing.append(f"第 {index} 步服务器 {alias}: {error}")
            else:
                payload["jump_target_id"] = jump_id
        auth_method = str(payload.get("auth_method") or "agent")
        compat_mode = str(payload.get("compat_mode") or "native")
        if auth_method == "key" and not payload.get("identity_file"):
            missing.append(f"第 {index} 步服务器 {alias} 使用 key 认证，需要 identity_file")
        if auth_method in {"password", "key"} and not (
            payload.get("address") and payload.get("ssh_user")
        ):
            missing.append(
                f"第 {index} 步服务器 {alias} 使用 {auth_method} 认证，需要 address 和 ssh_user"
            )
        if auth_method == "agent" and not (
            payload.get("config_alias") or (payload.get("address") and payload.get("ssh_user"))
        ):
            missing.append(
                f"第 {index} 步服务器 {alias} 使用 agent 认证，需要 config_alias 或 address+ssh_user"
            )
        payload.pop("password", None)
        payload.pop("compat_password", None)
        secret_fields: dict[str, str] = {}
        secret_keys: list[str] = []
        if auth_method == "password":
            key = f"op{index}:password"
            secret_fields["password"] = key
            secret_keys.append(key)
            secrets.append(
                {
                    "key": key,
                    "kind": "password",
                    "label": f"服务器 {alias} 的 SSH 密码",
                    "target": f"server:{alias}",
                }
            )
        if raw.get("otp_required") and not payload.get("otp_credential_id"):
            missing.append(
                f"第 {index} 步服务器 {alias} 需要 OTP；请先导入凭据并填写 otp_credential_id"
            )
        validation_payload = dict(payload)
        if isinstance(validation_payload.get("interaction_profile_id"), dict):
            validation_payload["interaction_profile_id"] = "pending"
        if isinstance(validation_payload.get("jump_target_id"), dict):
            validation_payload["jump_target_id"] = "pending"
        try:
            ServerTargetCreateRequest.model_validate(
                {
                    **validation_payload,
                    "alias": alias,
                    "password": "pending" if auth_method == "password" else None,
                }
            )
        except ValidationError as exc:
            for error in exc.errors():
                location = ".".join(str(item) for item in error["loc"])
                missing.append(f"第 {index} 步服务器 {alias}.{location}: {error['msg']}")
            return
        created["server"].add(alias)
        steps.append(
            {
                "seq": len(steps) + 1,
                "op": "create_server",
                "ref": alias,
                "title": f"创建服务器 {alias}",
                "payload": payload,
                "secret_keys": secret_keys,
                "secret_fields": secret_fields,
                "status": "pending",
            }
        )

    def _plan_create_interaction_profile(
        self,
        index: int,
        raw: dict[str, Any],
        *,
        catalog: dict[str, Any],
        created: dict[str, set[str]],
        steps: list[dict[str, Any]],
        missing: list[str],
        conflicts: list[str],
        warnings: list[str],
        secrets: list[dict[str, Any]],
    ) -> None:
        name = str(raw.get("name") or "").strip()
        if not name:
            missing.append(f"第 {index} 步 create_interaction_profile 缺少 name")
            return
        if name in catalog["profiles_by_name"]:
            if raw.get("reuse_existing"):
                warnings.append(f"复用已有交互流程 {name}")
                return
            conflicts.append(f"交互流程 {name} 已存在；如需复用请设置 reuse_existing=true")
            return
        payload = {key: value for key, value in raw.items() if key not in _META_KEYS}
        try:
            InteractionProfileCreateRequest.model_validate({**payload, "name": name})
        except ValidationError as exc:
            for error in exc.errors():
                location = ".".join(str(item) for item in error["loc"])
                missing.append(f"第 {index} 步交互流程 {name}.{location}: {error['msg']}")
            return
        created["profile"].add(name)
        steps.append(
            {
                "seq": len(steps) + 1,
                "op": "create_interaction_profile",
                "ref": name,
                "title": f"创建交互流程 {name}",
                "payload": payload,
                "secret_keys": [],
                "secret_fields": {},
                "status": "pending",
            }
        )

    def _plan_create_connection_link(
        self,
        index: int,
        raw: dict[str, Any],
        *,
        catalog: dict[str, Any],
        created: dict[str, set[str]],
        steps: list[dict[str, Any]],
        missing: list[str],
        conflicts: list[str],
        warnings: list[str],
        secrets: list[dict[str, Any]],
    ) -> None:
        name = str(raw.get("name") or "").strip()
        if not name:
            missing.append(f"第 {index} 步 create_connection_link 缺少 name")
            return
        if name in catalog["links_by_name"]:
            if raw.get("reuse_existing"):
                warnings.append(f"复用已有链路 {name}")
                return
            conflicts.append(f"链路 {name} 已存在；如需复用请设置 reuse_existing=true")
            return
        target, error = self._resolve(
            "server", raw.get("target"), catalog=catalog, created=created
        )
        if error:
            missing.append(f"第 {index} 步链路 {name}: {error}")
            return
        node_ids: list[Any] = []
        for node in raw.get("nodes") or []:
            node_id, error = self._resolve(
                "node", node, catalog=catalog, created=created
            )
            if error:
                missing.append(f"第 {index} 步链路 {name}: {error}")
                return
            node_ids.append(node_id)
        payload = {
            key: value
            for key, value in raw.items()
            if key not in _META_KEYS and key not in {"target", "nodes"}
        }
        payload["target_id"] = target
        payload["node_ids"] = node_ids
        validation_payload = dict(payload)
        validation_payload["target_id"] = "pending" if isinstance(target, dict) else target
        validation_payload["node_ids"] = [
            "pending" if isinstance(item, dict) else item for item in node_ids
        ]
        try:
            ConnectionLinkCreateRequest.model_validate(
                {**validation_payload, "name": name}
            )
        except ValidationError as exc:
            for error in exc.errors():
                location = ".".join(str(item) for item in error["loc"])
                missing.append(f"第 {index} 步链路 {name}.{location}: {error['msg']}")
            return
        steps.append(
            {
                "seq": len(steps) + 1,
                "op": "create_connection_link",
                "ref": name,
                "title": f"创建链路 {name}",
                "payload": payload,
                "secret_keys": [],
                "secret_fields": {},
                "status": "pending",
            }
        )

    def _plan_bind_server(
        self,
        index: int,
        raw: dict[str, Any],
        *,
        catalog: dict[str, Any],
        created: dict[str, set[str]],
        steps: list[dict[str, Any]],
        missing: list[str],
        conflicts: list[str],
        warnings: list[str],
        secrets: list[dict[str, Any]],
    ) -> None:
        workspace_id, error = self._resolve(
            "workspace", raw.get("workspace"), catalog=catalog, created=created
        )
        if error:
            missing.append(f"第 {index} 步 bind_server: {error}")
            return
        server_id, error = self._resolve(
            "server", raw.get("server"), catalog=catalog, created=created
        )
        if error:
            missing.append(f"第 {index} 步 bind_server: {error}")
            return
        steps.append(
            {
                "seq": len(steps) + 1,
                "op": "bind_server",
                "title": f"绑定服务器到工作区",
                "payload": {
                    "workspace_id": workspace_id,
                    "server_id": server_id,
                    "environment": raw.get("environment"),
                    "role": raw.get("role"),
                },
                "secret_keys": [],
                "secret_fields": {},
                "status": "pending",
            }
        )

    def _plan_test_server(
        self,
        index: int,
        raw: dict[str, Any],
        *,
        catalog: dict[str, Any],
        created: dict[str, set[str]],
        steps: list[dict[str, Any]],
        missing: list[str],
        conflicts: list[str],
        warnings: list[str],
        secrets: list[dict[str, Any]],
    ) -> None:
        server_id, error = self._resolve(
            "server",
            raw.get("server") or raw.get("server_id"),
            catalog=catalog,
            created=created,
        )
        if error:
            missing.append(f"第 {index} 步 test_server: {error}")
            return
        steps.append(
            {
                "seq": len(steps) + 1,
                "op": "test_server",
                "title": "测试服务器连接",
                "payload": {"server_id": server_id},
                "secret_keys": [],
                "secret_fields": {},
                "status": "pending",
            }
        )

    # ---------- secrets ----------

    def save_secrets(self, plan_id: str, values: dict[str, str]) -> list[str]:
        record = self.repo.get_config_plan(plan_id)
        if record is None:
            raise ConfigPlanNotFound("配置计划不存在")
        if record.status in {"applied"}:
            raise ConfigPlanError("计划已执行，不能修改密钥")
        requests = {
            str(item.get("key"))
            for item in (record.plan or {}).get("secret_requests") or []
        }
        saved: list[str] = []
        for key, value in (values or {}).items():
            key = str(key)
            if key not in requests:
                raise ConfigPlanError(f"计划不包含密钥项 {key}")
            text = str(value or "")
            if not text:
                raise ConfigPlanError(f"密钥项 {key} 不能为空")
            ciphertext = self.secret_box.encrypt(text)
            if ciphertext:
                self.repo.upsert_config_plan_secret(plan_id, key, ciphertext)
                saved.append(key)
        present = {
            item.secret_key
            for item in self.repo.list_config_plan_secrets(plan_id)
        }
        if requests and requests <= present:
            plan = dict(record.plan or {})
            if plan.get("status") == "needs_secrets":
                plan["status"] = "ready"
                self.repo.update_config_plan(
                    plan_id, status="ready", plan=plan
                )
        return saved

    # ---------- apply ----------

    def apply_plan(self, plan_id: str) -> dict[str, Any]:
        record = self.repo.get_config_plan(plan_id)
        if record is None:
            raise ConfigPlanNotFound("配置计划不存在")
        plan = dict(record.plan or {})
        if record.status == "applied":
            return {"plan_id": plan_id, "status": "applied", "result": record.result}
        if plan.get("missing") or plan.get("conflicts"):
            raise ConfigPlanError("计划仍有缺失或冲突，不能执行")
        current_hash = _hash_steps(plan.get("steps") or [])
        if current_hash != record.plan_hash:
            raise ConfigPlanError("计划内容已变化，请重新生成并审批")
        secrets = {
            item.secret_key: self.secret_box.decrypt(item.ciphertext)
            for item in self.repo.list_config_plan_secrets(plan_id)
        }
        required = {
            str(key)
            for step in plan.get("steps") or []
            for key in step.get("secret_keys") or []
        }
        missing_secrets = sorted(required - set(secrets))
        if missing_secrets:
            raise ConfigPlanError(
                "缺少密钥：" + "、".join(missing_secrets) + "；请先通过安全填密提交"
            )
        refs: dict[str, str] = {}
        results: list[dict[str, Any]] = []
        status = "applied"
        for index, step in enumerate(plan.get("steps") or []):
            if step.get("status") in {"succeeded", "skipped"}:
                results.append(
                    {
                        "seq": step.get("seq"),
                        "op": step.get("op"),
                        "status": step.get("status"),
                    }
                )
                continue
            payload = _substitute(step.get("payload") or {}, refs)
            for field, key in (step.get("secret_fields") or {}).items():
                payload[field] = secrets.get(str(key))
            try:
                created = self._execute_step(step, payload)
            except Exception as exc:
                step["status"] = "failed"
                step["error"] = f"{type(exc).__name__}: {exc}"[:500]
                results.append(
                    {
                        "seq": step.get("seq"),
                        "op": step.get("op"),
                        "status": "failed",
                        "error": step["error"],
                    }
                )
                status = "partial" if any(
                    item.get("status") == "succeeded" for item in results
                ) else "failed"
                for remaining in plan.get("steps") or []:
                    if remaining.get("status") not in {"succeeded", "failed"}:
                        remaining["status"] = "skipped"
                break
            step["status"] = "succeeded"
            ref = str(step.get("ref") or "")
            if ref and created:
                kind = {
                    "create_workspace": "workspace",
                    "create_access_node": "node",
                    "create_server": "server",
                    "create_interaction_profile": "profile",
                }.get(step.get("op") or "")
                if kind:
                    refs[f"{kind}:{ref}"] = str(created)
            results.append(
                {
                    "seq": step.get("seq"),
                    "op": step.get("op"),
                    "status": "succeeded",
                    "resource_id": created,
                }
            )
        plan["steps"] = plan.get("steps") or []
        plan["status"] = status
        plan["result"] = {"steps": results}
        self.repo.update_config_plan(
            plan_id,
            status=status,
            plan=plan,
            result={"steps": results},
            applied=True,
        )
        self.repo.record_audit(
            category="config",
            action="apply_config_plan",
            outcome="success" if status == "applied" else "failure",
            summary=f"配置计划 {plan.get('title') or plan_id}：{status}",
            resource_type="config_plan",
            resource_id=plan_id,
            changes={"steps": results},
            metadata={"plan_hash": record.plan_hash},
            source="agent",
        )
        return {"plan_id": plan_id, "status": status, "result": {"steps": results}}

    def _execute_step(self, step: dict[str, Any], payload: dict[str, Any]) -> str:
        op = step.get("op")
        if op == "create_workspace":
            record = self.repo.create_workspace(
                name=str(payload.get("name") or "").strip(),
                description=payload.get("description"),
                folders=list(payload.get("folders") or []),
                instructions=payload.get("instructions"),
                enabled=bool(payload.get("enabled", True)),
                icon=payload.get("icon"),
                color=payload.get("color"),
                index_enabled=bool(payload.get("index_enabled", True)),
            )
            return str(record.id)
        if op == "create_access_node":
            result = self.settings.create_access_node(payload)
            return str(result.get("id"))
        if op == "create_server":
            result = self.settings.create_server(payload)
            return str(result.get("id"))
        if op == "create_interaction_profile":
            result = self.settings.create_interaction_profile(payload)
            return str(result.get("id"))
        if op == "create_connection_link":
            result = self.settings.create_connection_link(payload)
            return str(result.get("id"))
        if op == "bind_server":
            server_id = str(payload.get("server_id"))
            record = self.repo.get_server_target(server_id)
            server_alias = str(record.alias) if record is not None else server_id
            bound = self.repo.add_project_resource(
                str(payload.get("workspace_id")),
                server_alias,
                environment=payload.get("environment"),
                role=payload.get("role"),
            )
            return str(bound.id)
        if op == "test_server":
            result = self.settings.test_server(str(payload.get("server_id")))
            if not result.get("ok"):
                raise ConfigPlanError(
                    f"连接测试失败：{result.get('error') or '未知错误'}"
                )
            return str(payload.get("server_id"))
        raise ConfigPlanError(f"不支持的操作 {op}")
