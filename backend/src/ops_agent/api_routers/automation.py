"""通知渠道与定时任务路由。"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException

from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    NotificationChannelCreateRequest,
    NotificationChannelUpdateRequest,
    NotificationRouteCreateRequest,
    NotificationRouteUpdateRequest,
    ScheduledTaskCreateRequest,
    ScheduledTaskUpdateRequest,
)
from ops_agent.api_views import _iso
from core.notifications import (
    SUPPORTED_EVENTS,
    SUPPORTED_SEVERITIES,
    NotificationError,
)
from core.redaction import redact_text
from core.scheduled_tasks import (
    CronError,
    enqueue_task_now,
    next_run_at,
    validate_cron,
)
from core.secret_store import SecretStoreError


def _channel_dict(service: Any, record: Any) -> dict[str, Any]:
    payload = service.serialize(record)
    payload["created_at"] = _iso(payload.get("created_at"))
    payload["updated_at"] = _iso(payload.get("updated_at"))
    return payload


def _agent_ref(repo: Any, agent_id: str | None) -> tuple[str | None, str | None]:
    if not agent_id:
        return None, None
    agent = repo.get_agent(agent_id)
    if agent is None:
        raise HTTPException(status_code=404, detail="智能体不存在")
    if not agent.published_version_id:
        raise HTTPException(status_code=409, detail="智能体尚未发布，无法绑定定时任务")
    return agent.id, agent.published_version_id


def _project_alias(repo: Any, value: str | None) -> str | None:
    alias = (value or "").strip() or None
    if alias is None:
        return None
    target = repo.get_server_target_by_alias(alias)
    if target is None or not target.enabled:
        raise HTTPException(status_code=400, detail=f"环境 {alias} 未配置或已禁用")
    return alias


def _workspace_ref(repo: Any, workspace_id: str | None) -> str | None:
    value = (workspace_id or "").strip() or None
    if value is None:
        return None
    workspace = repo.get_workspace(value)
    if workspace is None:
        raise HTTPException(status_code=400, detail="工作区不存在")
    if not workspace.enabled:
        raise HTTPException(status_code=400, detail="工作区已停用")
    return value


def _channel_ids(repo: Any, values: list[str] | None) -> list[str]:
    result: list[str] = []
    for channel_id in values or []:
        channel_id = str(channel_id).strip()
        if not channel_id or channel_id in result:
            continue
        if repo.get_notification_channel(channel_id) is None:
            raise HTTPException(status_code=400, detail=f"通知渠道 {channel_id} 不存在")
        result.append(channel_id)
    return result


def _task_dict(
    repo: Any,
    record: Any,
    *,
    agent_names: dict[str, str] | None = None,
    channel_names: dict[str, str] | None = None,
) -> dict[str, Any]:
    last_run = repo.get_run(record.last_run_id) if record.last_run_id else None
    workspace = (
        repo.get_workspace(record.workspace_id) if record.workspace_id else None
    )
    agent_name = None
    if record.agent_id:
        agent_name = (agent_names or {}).get(record.agent_id)
        if agent_name is None:
            agent = repo.get_agent(record.agent_id)
            agent_name = agent.name if agent is not None else None
    if channel_names is None:
        channel_names = {
            channel.id: channel.name
            for channel in repo.list_notification_channels()
        }
    names = channel_names
    return {
        "id": record.id,
        "name": record.name,
        "prompt": record.prompt,
        "cron_expression": record.cron_expression,
        "agent_id": record.agent_id,
        "agent_name": agent_name,
        "agent_version_id": record.agent_version_id,
        "workspace_id": record.workspace_id,
        "workspace_name": workspace.name if workspace is not None else None,
        "project_alias": record.project_alias,
        "notification_channel_ids": list(record.notification_channel_ids or []),
        "notification_channel_names": [
            names[channel_id]
            for channel_id in record.notification_channel_ids or []
            if channel_id in names
        ],
        "enabled": record.enabled,
        "last_run_id": record.last_run_id,
        "last_run_at": _iso(record.last_run_at),
        "last_status": record.last_status,
        "last_error": redact_text(record.last_error) if record.last_error else None,
        "last_finished_at": _iso(record.last_finished_at),
        "next_run_at": _iso(record.next_run_at),
        "last_run": _run_summary(last_run) if last_run is not None else None,
        "created_at": _iso(record.created_at),
        "updated_at": _iso(record.updated_at),
    }


def _run_summary(run: Any) -> dict[str, Any]:
    return {
        "id": run.id,
        "session_id": run.session_id,
        "status": run.status,
        "answer": redact_text(run.answer)[:600] if run.answer else None,
        "error": redact_text(run.error) if run.error else None,
        "created_at": _iso(run.created_at),
        "finished_at": _iso(run.finished_at),
    }


def _route_dict(service: Any, record: Any) -> dict[str, Any]:
    payload = service.serialize_route(record)
    payload["created_at"] = _iso(payload.get("created_at"))
    payload["updated_at"] = _iso(payload.get("updated_at"))
    return payload


def _validate_route(repo: Any, values: dict[str, Any]) -> dict[str, Any]:
    events = [str(item) for item in (values.get("events") or [])]
    unknown = [item for item in events if item not in SUPPORTED_EVENTS]
    if unknown:
        raise HTTPException(
            status_code=400, detail=f"不支持的通知事件：{', '.join(unknown)}"
        )
    if not events:
        raise HTTPException(status_code=400, detail="至少选择一个通知事件")
    severity = str(values.get("min_severity") or "info")
    if severity not in SUPPORTED_SEVERITIES:
        raise HTTPException(status_code=400, detail="级别只能是 info/warning/critical")
    metric_glob = str(values.get("metric_glob") or "").strip() or None
    if metric_glob and len(metric_glob) > 200:
        raise HTTPException(status_code=400, detail="指标过滤最长 200 字符")
    if metric_glob and any(ch.isspace() for ch in metric_glob):
        raise HTTPException(status_code=400, detail="指标过滤不能包含空格")
    channel_ids = list(dict.fromkeys(str(item) for item in (values.get("channel_ids") or [])))
    if not channel_ids:
        raise HTTPException(status_code=400, detail="至少选择一个通知渠道")
    known = {channel.id for channel in repo.list_notification_channels()}
    missing = [item for item in channel_ids if item not in known]
    if missing:
        raise HTTPException(
            status_code=400, detail=f"通知渠道不存在：{', '.join(missing)}"
        )
    workspace_id = (values.get("workspace_id") or "").strip() or None
    if workspace_id and repo.get_workspace(workspace_id) is None:
        raise HTTPException(status_code=404, detail="项目不存在")
    server_id = (values.get("server_id") or "").strip() or None
    if server_id and repo.get_server_target_by_alias(server_id) is None:
        raise HTTPException(status_code=400, detail=f"服务器 {server_id} 未配置")
    return {
        "events": events,
        "min_severity": severity,
        "metric_glob": metric_glob,
        "channel_ids": channel_ids,
        "workspace_id": workspace_id,
        "server_id": server_id,
    }


def build_automation_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["automation"])

    # ---------- notification channels ----------

    @router.get("/api/notifications/channels")
    def list_channels(
        service: Any = Depends(deps.get_notification_service),
    ) -> list[dict[str, Any]]:
        try:
            return [
                _channel_dict(service, record)
                for record in service.list_channels()
            ]
        except SecretStoreError as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @router.post("/api/notifications/channels", status_code=201)
    def create_channel(
        request: NotificationChannelCreateRequest,
        service: Any = Depends(deps.get_notification_service),
    ) -> dict[str, Any]:
        try:
            record = service.create_channel(
                name=request.name.strip(),
                kind=request.kind,
                config=request.config,
                events=request.events,
                enabled=request.enabled,
            )
        except NotificationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return _channel_dict(service, record)

    @router.put("/api/notifications/channels/{channel_id}")
    def update_channel(
        channel_id: str,
        request: NotificationChannelUpdateRequest,
        service: Any = Depends(deps.get_notification_service),
    ) -> dict[str, Any]:
        fields = request.model_dump(exclude_unset=True)
        if fields.get("name") is not None:
            fields["name"] = fields["name"].strip()
        try:
            record = service.update_channel(channel_id, **fields)
        except NotificationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if record is None:
            raise HTTPException(status_code=404, detail="通知渠道不存在")
        return _channel_dict(service, record)

    @router.delete("/api/notifications/channels/{channel_id}")
    def delete_channel(
        channel_id: str,
        repo: Any = Depends(deps.get_repo),
        service: Any = Depends(deps.get_notification_service),
    ) -> dict[str, Any]:
        del service
        if not repo.delete_notification_channel(channel_id):
            raise HTTPException(status_code=404, detail="通知渠道不存在")
        for task in repo.list_scheduled_tasks():
            ids = list(task.notification_channel_ids or [])
            if channel_id in ids:
                repo.update_scheduled_task(
                    task.id,
                    notification_channel_ids=[
                        item for item in ids if item != channel_id
                    ],
                )
        return {"id": channel_id, "deleted": True}

    @router.post("/api/notifications/channels/{channel_id}/test")
    def test_channel(
        channel_id: str,
        service: Any = Depends(deps.get_notification_service),
    ) -> dict[str, Any]:
        try:
            service.test_channel(channel_id)
        except NotificationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True, "message": "测试消息已发送"}

    @router.get("/api/notifications/deliveries")
    def list_deliveries(
        limit: int = 50,
        event: str | None = None,
        service: Any = Depends(deps.get_notification_service),
    ) -> list[dict[str, Any]]:
        records = service.list_deliveries(limit=limit, event=event or None)
        payload: list[dict[str, Any]] = []
        for record in records:
            item = service.serialize_delivery(record)
            item["created_at"] = _iso(item.get("created_at"))
            item["updated_at"] = _iso(item.get("updated_at"))
            item["next_retry_at"] = _iso(item.get("next_retry_at"))
            payload.append(item)
        return payload

    @router.post("/api/notifications/deliveries/{delivery_id}/retry")
    def retry_delivery(
        delivery_id: str,
        service: Any = Depends(deps.get_notification_service),
    ) -> dict[str, Any]:
        record = service.retry_delivery(delivery_id)
        if record is None:
            raise HTTPException(status_code=404, detail="投递记录不存在")
        item = service.serialize_delivery(record)
        item["created_at"] = _iso(item.get("created_at"))
        item["updated_at"] = _iso(item.get("updated_at"))
        item["next_retry_at"] = _iso(item.get("next_retry_at"))
        if item["status"] != "sent":
            raise HTTPException(
                status_code=400,
                detail=item.get("error") or "重发失败",
            )
        return item

    # ---------- 路由规则 ----------

    @router.get("/api/notifications/routes")
    def list_routes(
        service: Any = Depends(deps.get_notification_service),
    ) -> list[dict[str, Any]]:
        return [_route_dict(service, record) for record in service.list_routes()]

    @router.post("/api/notifications/routes", status_code=201)
    def create_route(
        request: NotificationRouteCreateRequest,
        repo: Any = Depends(deps.get_repo),
        service: Any = Depends(deps.get_notification_service),
    ) -> dict[str, Any]:
        values = _validate_route(repo, request.model_dump())
        record = repo.create_notification_route(
            name=request.name.strip(),
            enabled=request.enabled,
            **values,
        )
        return _route_dict(service, record)

    @router.patch("/api/notifications/routes/{route_id}")
    def update_route(
        route_id: str,
        request: NotificationRouteUpdateRequest,
        repo: Any = Depends(deps.get_repo),
        service: Any = Depends(deps.get_notification_service),
    ) -> dict[str, Any]:
        record = service.get_route(route_id)
        if record is None:
            raise HTTPException(status_code=404, detail="路由规则不存在")
        updates = request.model_dump(exclude_unset=True)
        merged = {
            "events": list(record.events or []),
            "min_severity": record.min_severity,
            "metric_glob": record.metric_glob,
            "channel_ids": list(record.channel_ids or []),
            "workspace_id": record.workspace_id,
            "server_id": record.server_id,
        }
        merged.update({key: value for key, value in updates.items() if key in merged})
        fields = _validate_route(repo, merged)
        if "name" in updates:
            name = str(updates["name"]).strip()
            if not name:
                raise HTTPException(status_code=400, detail="规则名称不能为空")
            fields["name"] = name
        if "enabled" in updates:
            fields["enabled"] = bool(updates["enabled"])
        updated = repo.update_notification_route(route_id, **fields)
        if updated is None:
            raise HTTPException(status_code=404, detail="路由规则不存在")
        return _route_dict(service, updated)

    @router.delete("/api/notifications/routes/{route_id}")
    def delete_route(
        route_id: str,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        if not repo.delete_notification_route(route_id):
            raise HTTPException(status_code=404, detail="路由规则不存在")
        return {"id": route_id, "deleted": True}

    # ---------- scheduled tasks ----------

    @router.get("/api/scheduled-tasks")
    def list_tasks(repo: Any = Depends(deps.get_repo)) -> list[dict[str, Any]]:
        agent_names = {agent.id: agent.name for agent in repo.list_agents()}
        channel_names = {
            channel.id: channel.name
            for channel in repo.list_notification_channels()
        }
        return [
            _task_dict(
                repo,
                task,
                agent_names=agent_names,
                channel_names=channel_names,
            )
            for task in repo.list_scheduled_tasks()
        ]

    @router.post("/api/scheduled-tasks", status_code=201)
    def create_task(
        request: ScheduledTaskCreateRequest, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        try:
            cron = validate_cron(request.cron_expression)
        except CronError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        agent_id, agent_version_id = _agent_ref(repo, request.agent_id)
        workspace_id = _workspace_ref(repo, request.workspace_id)
        project_alias = _project_alias(repo, request.project_alias)
        channel_ids = _channel_ids(repo, request.notification_channel_ids)
        record = repo.create_scheduled_task(
            name=request.name.strip(),
            prompt=request.prompt.strip(),
            cron_expression=cron,
            agent_id=agent_id,
            agent_version_id=agent_version_id,
            workspace_id=workspace_id,
            project_alias=project_alias,
            notification_channel_ids=channel_ids,
            enabled=request.enabled,
            next_run_at=next_run_at(cron) if request.enabled else None,
        )
        return _task_dict(repo, record)

    @router.put("/api/scheduled-tasks/{task_id}")
    def update_task(
        task_id: str,
        request: ScheduledTaskUpdateRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        current = repo.get_scheduled_task(task_id)
        if current is None:
            raise HTTPException(status_code=404, detail="定时任务不存在")
        fields = request.model_dump(exclude_unset=True)
        updates: dict[str, Any] = {}
        if "name" in fields and fields["name"] is not None:
            updates["name"] = fields["name"].strip()
        if "prompt" in fields and fields["prompt"] is not None:
            updates["prompt"] = fields["prompt"].strip()
        cron = current.cron_expression
        if "cron_expression" in fields and fields["cron_expression"] is not None:
            try:
                cron = validate_cron(fields["cron_expression"])
            except CronError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            updates["cron_expression"] = cron
        if "agent_id" in fields:
            agent_id, agent_version_id = _agent_ref(repo, fields["agent_id"])
            updates["agent_id"] = agent_id
            updates["agent_version_id"] = agent_version_id
        if "workspace_id" in fields:
            updates["workspace_id"] = _workspace_ref(repo, fields["workspace_id"])
        if "project_alias" in fields:
            updates["project_alias"] = _project_alias(repo, fields["project_alias"])
        if "notification_channel_ids" in fields:
            updates["notification_channel_ids"] = _channel_ids(
                repo, fields["notification_channel_ids"]
            )
        enabled = current.enabled
        if "enabled" in fields and fields["enabled"] is not None:
            enabled = bool(fields["enabled"])
            updates["enabled"] = enabled
        if not enabled:
            updates["next_run_at"] = None
        elif (
            "cron_expression" in fields
            or "enabled" in fields
            or current.next_run_at is None
        ):
            updates["next_run_at"] = next_run_at(cron)
        record = repo.update_scheduled_task(task_id, **updates)
        return _task_dict(repo, record)

    @router.delete("/api/scheduled-tasks/{task_id}")
    def delete_task(
        task_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        if not repo.delete_scheduled_task(task_id):
            raise HTTPException(status_code=404, detail="定时任务不存在")
        return {"id": task_id, "deleted": True}

    @router.post("/api/scheduled-tasks/{task_id}/run", status_code=201)
    def run_task_now(
        task_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        task = repo.get_scheduled_task(task_id)
        if task is None:
            raise HTTPException(status_code=404, detail="定时任务不存在")
        if task.agent_id and (
            not task.agent_version_id
            or repo.get_agent_version(task.agent_version_id) is None
        ):
            raise HTTPException(
                status_code=409, detail="绑定的智能体版本不可用，请重新保存任务"
            )
        _workspace_ref(repo, task.workspace_id)
        _project_alias(repo, task.project_alias)
        session, run = enqueue_task_now(repo, task)
        return {
            "task_id": task.id,
            "run_id": run.id,
            "session_id": session.id,
            "status": run.status,
        }

    @router.get("/api/scheduled-tasks/{task_id}/runs")
    def list_task_runs(
        task_id: str, repo: Any = Depends(deps.get_repo)
    ) -> list[dict[str, Any]]:
        if repo.get_scheduled_task(task_id) is None:
            raise HTTPException(status_code=404, detail="定时任务不存在")
        return [
            _run_summary(run)
            for run in repo.list_runs_by_scheduled_task(task_id)
        ]

    return router
