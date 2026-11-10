"""P0 运维 API：项目资源、Wiki、任务与备份只读列表。"""

from __future__ import annotations

import dataclasses
import json
import math
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import PlainTextResponse

from core.policy.gate import evaluate_tool_call
from core.tools.validation import validate_arguments
from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    OpsActionRequest,
    OpsAlertEscalationCreate,
    OpsAlertEscalationUpdate,
    OpsCheckRuleCreate,
    OpsCheckRuleImport,
    OpsCheckRuleUpdate,
    OpsCheckScanRequest,
    OpsChangeBatchCreate,
    OpsChangeCreate,
    OpsChangeUpdate,
    OpsDataSourceCreate,
    OpsDataSourceQuery,
    OpsDataSourceUpdate,
    OpsFindingExceptionRequest,
    OpsFindingWorkflowRequest,
    OpsMonitorSourceCreate,
    OpsMonitorSourceUpdate,
    OpsRemediationPolicyCreate,
    OpsRemediationPolicyUpdate,
    OpsAlertRuleCreate,
    OpsAlertRuleImport,
    OpsAlertRuleUpdate,
    OpsAlertWorkflowRequest,
    OpsAgentEndpointCreate,
    OpsAgentEndpointUpdate,
    OpsAgentRotateRequest,
    OpsBackupPinRequest,
    OpsBackupRuleCreate,
    OpsBackupRuleUpdate,
    OpsResourceCreateRequest,
    OpsScanRequest,
    OpsWikiNoteRequest,
    OpsWikiVersionPinRequest,
)
from ops_agent.api_views import _approval_dict
from ops_agent.api_routers.agent import (
    _endpoint_dict as _agent_endpoint_dict,
    _job_dict as _agent_job_dict,
)
from ops_agent.config import Settings
from ops_agent.ops.actions import execute_manual_action, request_manual_action
from ops_agent.ops.agent_transport import (
    AgentTransportError,
    create_endpoint as create_agent_endpoint,
    delete_endpoint as delete_agent_endpoint,
    get_endpoint as get_agent_endpoint,
    list_endpoints as list_agent_endpoints,
    list_jobs as list_agent_jobs,
    rotate_endpoint as rotate_agent_endpoint,
    update_endpoint as update_agent_endpoint,
)
from ops_agent.ops.backup import BackupService
from ops_agent.ops.changes import (
    ChangeError,
    cancel_change as cancel_change_plan,
    create_batch_change as create_batch_change_plan,
    create_change as create_change_plan,
    execute_change as execute_change_plan,
    execute_rollback as execute_rollback_plan,
    request_rollback as request_rollback_plan,
    submit_change as submit_change_plan,
    update_change as update_change_plan,
)
from ops_agent.ops.data_sources import (
    KIND_LABELS,
    DataSourceError,
    DataSourceService,
)
from ops_agent.ops.data_source_metrics import (
    build_source_metrics,
    build_workspace_metrics,
)
from ops_agent.ops.remediation import (
    RemediationError,
    create_policy as create_remediation_policy,
    delete_policy as delete_remediation_policy,
    reset_policy as reset_remediation_policy,
    update_policy as update_remediation_policy,
)
from ops_agent.ops.jobs import (
    enqueue_ai_wiki,
    enqueue_check_scan,
    enqueue_scan,
    enqueue_wiki_refresh,
)
from ops_agent.ops.checks import (
    CHECK_CATEGORIES,
    CHECK_TYPES,
    DEFAULT_CHECK_RULES,
    ensure_default_check_rules,
)
from ops_agent.ops.reports import (
    REPORT_PERIODS,
    build_capacity,
    build_report,
    capacity_render_markdown,
    render_csv,
    render_markdown,
)
from ops_agent.ops.monitoring import (
    CPU_METRIC,
    escalate_alerts,
    DISK_METRIC,
    FAILED_SERVICES_METRIC,
    LOAD_METRIC,
    MEMORY_METRIC,
    SAMPLE_FAILED_METRIC,
    ensure_default_alert_rules,
    sample_project,
)
from ops_agent.ops.connectors import (
    DEFAULT_QUERIES,
    DEFAULT_ZABBIX_QUERIES,
    ConnectorError,
    prometheus_instant,
    sync_source,
    zabbix_item_rows,
)
from ops_agent.ops.scope import project_server_ids, resolve_server_scope
from ops_agent.tools import build_ops_tools

MANUAL_ACTION_TOOLS = {
    "file_backup_create",
    "file_backup_restore",
    "file_backup_delete",
    "file_backup_cleanup",
}


def _iso(value: Any) -> str | None:
    return value.isoformat() if value is not None else None


def _job_dict(job: Any) -> dict[str, Any]:
    return {
        "id": job.id,
        "workspace_id": job.workspace_id,
        "job_type": job.job_type,
        "scope_type": job.scope_type,
        "scope_id": job.scope_id,
        "status": job.status,
        "progress": job.progress,
        "result": job.result,
        "error": job.error,
        "created_at": _iso(job.created_at),
        "started_at": _iso(job.started_at),
        "finished_at": _iso(job.finished_at),
    }


def _page_dict(page: Any, *, include_content: bool = True) -> dict[str, Any]:
    result = {
        "id": page.id,
        "workspace_id": page.workspace_id,
        "scope_type": page.scope_type,
        "scope_id": page.scope_id,
        "category": page.category,
        "title": page.title,
        "current_version": page.current_version,
        "freshness_at": _iso(page.freshness_at),
        "updated_at": _iso(page.updated_at),
        "content_json": page.content_json,
    }
    if include_content:
        result["content_md"] = page.content_md
    return result


def _alert_dict(record: Any, rule_name: str | None = None) -> dict[str, Any]:
    return {
        "id": record.id,
        "workspace_id": record.workspace_id,
        "server_id": record.server_id,
        "rule_id": record.rule_id,
        "rule_name": rule_name,
        "metric": record.metric,
        "dimensions": record.dimensions,
        "severity": record.severity,
        "condition_state": record.condition_state,
        "workflow_state": record.workflow_state,
        "value": record.value,
        "threshold": record.threshold,
        "first_fired_at": _iso(record.first_fired_at),
        "last_fired_at": _iso(record.last_fired_at),
        "last_value_at": _iso(record.last_value_at),
        "recovered_at": _iso(record.recovered_at),
        "notification_count": record.notification_count,
        "escalation_level": getattr(record, "escalation_level", 0),
        "last_escalated_at": _iso(getattr(record, "last_escalated_at", None)),
        "diagnostic_run_id": getattr(record, "diagnostic_run_id", None),
        "last_diagnosed_at": _iso(getattr(record, "last_diagnosed_at", None)),
    }


# 合并成单页手册后，旧的九类服务器页仍留在库里，但不再出现在列表与搜索中
VISIBLE_WIKI_CATEGORIES = {"overview", "architecture", "handbook", "manual"}

ALERT_RULE_METRICS = {    CPU_METRIC,
    MEMORY_METRIC,
    LOAD_METRIC,
    DISK_METRIC,
    FAILED_SERVICES_METRIC,
    SAMPLE_FAILED_METRIC,
}
ALERT_RULE_SEVERITIES = {"info", "warning", "critical"}


def _alert_rule_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "workspace_id": record.workspace_id,
        "server_id": record.server_id,
        "path_glob": record.path_glob,
        "name": record.name,
        "metric": record.metric,
        "comparator": record.comparator,
        "threshold": record.threshold,
        "recovery_threshold": record.recovery_threshold,
        "consecutive": record.consecutive,
        "severity": record.severity,
        "enabled": record.enabled,
        "builtin": record.builtin,
        "created_at": _iso(record.created_at),
        "updated_at": _iso(record.updated_at),
    }


def _validate_alert_rule(values: dict[str, Any]) -> dict[str, Any]:
    metric = str(values.get("metric") or "")
    if metric not in ALERT_RULE_METRICS:
        raise HTTPException(status_code=400, detail="不支持的监控指标")
    try:
        threshold = float(values.get("threshold"))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="阈值必须是数字") from exc
    if not math.isfinite(threshold):
        raise HTTPException(status_code=400, detail="阈值必须是有限数字")
    recovery = values.get("recovery_threshold")
    if recovery is not None:
        try:
            recovery = float(recovery)
        except (TypeError, ValueError) as exc:
            raise HTTPException(status_code=400, detail="恢复阈值必须是数字") from exc
        if not math.isfinite(recovery):
            raise HTTPException(status_code=400, detail="恢复阈值必须是有限数字")
        if recovery > threshold:
            raise HTTPException(status_code=400, detail="恢复阈值不能高于触发阈值")
    comparator = str(values.get("comparator") or ">")
    if comparator not in {">", ">="}:
        raise HTTPException(status_code=400, detail="比较符只能是 > 或 >=")
    try:
        consecutive = int(values.get("consecutive", 3))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="连续次数必须是整数") from exc
    if not 1 <= consecutive <= 30:
        raise HTTPException(status_code=400, detail="连续次数必须在 1-30 之间")
    severity = str(values.get("severity") or "warning")
    if severity not in ALERT_RULE_SEVERITIES:
        raise HTTPException(status_code=400, detail="级别只能是 info/warning/critical")
    return {
        "metric": metric,
        "threshold": threshold,
        "recovery_threshold": recovery,
        "consecutive": consecutive,
        "comparator": comparator,
        "severity": severity,
    }


def _backup_rule_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "scope": record.scope,
        "workspace_id": record.workspace_id,
        "server_id": record.server_id,
        "path_glob": record.path_glob,
        "kind": record.kind,
        "destination": record.destination,
        "name_pattern": record.name_pattern,
        "max_size_bytes": record.max_size_bytes,
        "retention_versions": record.retention_versions,
        "retention_days": record.retention_days,
        "priority": record.priority,
        "enabled": record.enabled,
        "created_at": _iso(record.created_at),
        "updated_at": _iso(record.updated_at),
    }


def _backup_rule_scope(values: dict[str, Any]) -> str:
    if values.get("workspace_id") and values.get("server_id") and values.get("path_glob"):
        return "path"
    if values.get("workspace_id"):
        return "project"
    return "global"


def _backup_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "workspace_id": record.workspace_id,
        "server_id": record.server_id,
        "source_path": record.source_path,
        "backup_path": record.backup_path,
        "kind": record.kind,
        "destination": record.destination,
        "size_bytes": record.size_bytes,
        "sha256": record.sha256,
        "version": record.version,
        "pinned": record.pinned,
        "status": record.status,
        "created_at": _iso(record.created_at),
        "expires_at": _iso(record.expires_at),
    }


def _check_rule_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "workspace_id": record.workspace_id,
        "server_id": record.server_id,
        "name": record.name,
        "category": record.category,
        "category_title": CHECK_CATEGORIES.get(record.category, record.category),
        "severity": record.severity,
        "description": record.description,
        "check_type": record.check_type,
        "params": record.params,
        "remediation": record.remediation,
        "enabled": record.enabled,
        "builtin": record.builtin,
        "heavy": record.heavy,
        "created_at": _iso(record.created_at),
        "updated_at": _iso(record.updated_at),
    }


def _check_result_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "job_id": record.job_id,
        "workspace_id": record.workspace_id,
        "server_id": record.server_id,
        "rule_id": record.rule_id,
        "rule_name": record.rule_name,
        "category": record.category,
        "severity": record.severity,
        "status": record.status,
        "summary": record.summary,
        "details": record.details,
        "evidence": record.evidence,
        "checked_at": _iso(record.checked_at),
    }


def _finding_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "workspace_id": record.workspace_id,
        "server_id": record.server_id,
        "rule_id": record.rule_id,
        "fingerprint": record.fingerprint,
        "title": record.title,
        "category": record.category,
        "category_title": CHECK_CATEGORIES.get(record.category, record.category),
        "severity": record.severity,
        "status": record.status,
        "first_seen_at": _iso(record.first_seen_at),
        "last_seen_at": _iso(record.last_seen_at),
        "last_checked_at": _iso(record.last_checked_at),
        "resolved_at": _iso(record.resolved_at),
        "details": record.details,
        "check_result_id": record.check_result_id,
    }


CHECK_SEVERITIES = {"info", "warning", "critical"}


def _validate_check_rule(values: dict[str, Any]) -> dict[str, Any]:
    name = str(values.get("name") or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="规则名称不能为空")
    category = str(values.get("category") or "")
    if category not in CHECK_CATEGORIES:
        raise HTTPException(status_code=400, detail="不支持的巡检分类")
    severity = str(values.get("severity") or "warning")
    if severity not in CHECK_SEVERITIES:
        raise HTTPException(status_code=400, detail="级别只能是 info/warning/critical")
    check_type = str(values.get("check_type") or "")
    if check_type not in CHECK_TYPES:
        raise HTTPException(status_code=400, detail="不支持的检查类型")
    params = values.get("params")
    if params is None:
        params = {}
    if not isinstance(params, dict):
        raise HTTPException(status_code=400, detail="params 必须是对象")
    return {
        "name": name,
        "category": category,
        "severity": severity,
        "check_type": check_type,
        "params": dict(params),
        "description": values.get("description"),
        "remediation": values.get("remediation"),
    }


def build_ops_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["ops"])

    def repo():
        return deps.get_repo()

    def operational_settings():
        return deps.get_settings_service().resolve_operational_settings(
            Settings.from_env()
        )

    def operational_settings_for(workspace_id: str):
        return dataclasses.replace(
            operational_settings(), knowledge_workspace_id=workspace_id
        )

    def workspace_or_404(workspace_id: str):
        workspace = repo().get_workspace(workspace_id)
        if workspace is None:
            raise HTTPException(status_code=404, detail="项目不存在")
        return workspace

    def ensure_rule_scope(
        workspace_id: str | None, server_id: str | None, path_glob: str | None
    ) -> None:
        if path_glob and not server_id:
            raise HTTPException(status_code=400, detail="路径规则必须指定服务器")
        if server_id and not workspace_id:
            raise HTTPException(status_code=400, detail="服务器级规则必须绑定项目")
        if server_id:
            workspace_or_404(str(workspace_id))
            if server_id not in project_server_ids(repo(), str(workspace_id)):
                raise HTTPException(status_code=403, detail="服务器不在项目范围")

    def ensure_check_scope(
        workspace_id: str | None, server_id: str | None
    ) -> None:
        if server_id and not workspace_id:
            raise HTTPException(status_code=400, detail="服务器级规则必须绑定项目")
        if server_id:
            workspace_or_404(str(workspace_id))
            if server_id not in project_server_ids(repo(), str(workspace_id)):
                raise HTTPException(status_code=403, detail="服务器不在项目范围")

    @router.get("/api/ops/projects/{workspace_id}/resources")
    def list_project_resources(workspace_id: str) -> list[dict[str, Any]]:
        workspace_or_404(workspace_id)
        return [
            {
                "id": item.id,
                "workspace_id": item.workspace_id,
                "resource_type": item.resource_type,
                "resource_id": item.resource_id,
                "environment": item.environment,
                "role": item.role,
                "enabled": item.enabled,
                "created_at": _iso(item.created_at),
            }
            for item in repo().list_project_resources(
                workspace_id, enabled_only=False
            )
        ]

    @router.post("/api/ops/projects/{workspace_id}/resources")
    def add_project_resource(
        workspace_id: str, request: OpsResourceCreateRequest
    ) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        settings = operational_settings()
        if request.server_id not in (getattr(settings, "target_hosts", ()) or ()):
            raise HTTPException(status_code=400, detail="服务器不在授权列表")
        record = repo().add_project_resource(
            workspace_id,
            request.server_id,
            environment=request.environment,
            role=request.role,
        )
        try:
            job = enqueue_scan(
                repo(),
                workspace_id=workspace_id,
                server_ids=[request.server_id],
                mode="quick",
                idempotency_key=f"member-add:{workspace_id}:{request.server_id}",
            )
        except ValueError:
            job = None
        return {
            "resource": {
                "id": record.id,
                "resource_id": record.resource_id,
                "environment": record.environment,
                "role": record.role,
                "enabled": record.enabled,
            },
            "job_id": job.id if job else None,
        }

    @router.delete("/api/ops/projects/{workspace_id}/resources/{server_id}")
    def remove_project_resource(workspace_id: str, server_id: str) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        removed = repo().remove_project_resource(workspace_id, server_id)
        return {"removed": removed, "server_id": server_id}

    @router.post("/api/ops/projects/{workspace_id}/scan")
    def scan_project(workspace_id: str, request: OpsScanRequest) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        try:
            job = enqueue_scan(
                repo(),
                workspace_id=workspace_id,
                server_ids=request.servers or None,
                mode=request.mode,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return _job_dict(job)

    @router.post("/api/ops/projects/{workspace_id}/wiki/refresh")
    def refresh_wiki(workspace_id: str, request: OpsScanRequest) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        try:
            if request.servers:
                job = enqueue_scan(
                    repo(),
                    workspace_id=workspace_id,
                    server_ids=request.servers,
                    mode=request.mode,
                )
            else:
                job = enqueue_wiki_refresh(repo(), workspace_id=workspace_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return _job_dict(job)

    @router.post("/api/ops/projects/{workspace_id}/wiki/ai")
    def generate_ai_wiki(
        workspace_id: str, request: OpsScanRequest
    ) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        for job in repo().list_ops_jobs(workspace_id, limit=20):
            if job.job_type == "wiki_ai" and job.status in {"queued", "running"}:
                return _job_dict(job)
        try:
            job = enqueue_ai_wiki(
                repo(),
                workspace_id=workspace_id,
                server_ids=request.servers or None,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return _job_dict(job)

    @router.get("/api/ops/projects/{workspace_id}/wiki/pages")
    def list_wiki_pages(
        workspace_id: str,
        scope_type: str | None = None,
        scope_id: str | None = None,
    ) -> list[dict[str, Any]]:
        workspace_or_404(workspace_id)
        return [
            _page_dict(page, include_content=False)
            for page in repo().list_wiki_pages(
                workspace_id, scope_type=scope_type, scope_id=scope_id
            )
            if page.category in VISIBLE_WIKI_CATEGORIES
        ]

    @router.get("/api/ops/wiki/pages/{page_id}")
    def get_wiki_page(page_id: str) -> dict[str, Any]:
        page = repo().get_wiki_page_by_id(page_id)
        if page is None:
            raise HTTPException(status_code=404, detail="Wiki 页面不存在")
        note = repo().get_wiki_note(page.id)
        versions = repo().list_wiki_versions(page.id)
        return {
            **_page_dict(page),
            "note_md": note.content_md if note else "",
            "versions": [
                {
                    "version": item.version,
                    "content_hash": item.content_hash,
                    "change_kind": item.change_kind,
                    "pinned": item.pinned,
                    "created_at": _iso(item.created_at),
                }
                for item in versions
            ],
        }

    @router.get("/api/ops/wiki/pages/{page_id}/versions/{version}")
    def get_wiki_version(page_id: str, version: int) -> dict[str, Any]:
        page = repo().get_wiki_page_by_id(page_id)
        if page is None:
            raise HTTPException(status_code=404, detail="Wiki 页面不存在")
        record = repo().get_wiki_version(page_id, version)
        if record is None:
            raise HTTPException(status_code=404, detail="Wiki 版本不存在")
        return {
            "page_id": page_id,
            "version": record.version,
            "content_md": record.content_md,
            "content_hash": record.content_hash,
            "change_kind": record.change_kind,
            "pinned": record.pinned,
            "created_at": _iso(record.created_at),
        }

    @router.post("/api/ops/wiki/pages/{page_id}/versions/{version}/rollback")
    def rollback_wiki_version(page_id: str, version: int) -> dict[str, Any]:
        page = repo().rollback_wiki_page(page_id, version)
        if page is None:
            raise HTTPException(status_code=404, detail="Wiki 页面或版本不存在")
        repo().record_audit(
            category="ops",
            action="wiki.version_rollback",
            outcome="succeeded",
            summary=f"Wiki 页面 {page.title} 恢复到 v{version}",
            resource_type="wiki_page",
            resource_id=page.id,
            metadata={
                "workspace_id": page.workspace_id,
                "category": page.category,
                "version": version,
            },
        )
        return _page_dict(page)

    @router.post("/api/ops/wiki/pages/{page_id}/versions/{version}/pin")
    def pin_wiki_version(
        page_id: str, version: int, request: OpsWikiVersionPinRequest
    ) -> dict[str, Any]:
        record = repo().set_wiki_version_pinned(page_id, version, request.pinned)
        if record is None:
            raise HTTPException(status_code=404, detail="Wiki 版本不存在")
        page = repo().get_wiki_page_by_id(page_id)
        if page is not None:
            repo().record_audit(
                category="ops",
                action="wiki.version_pin",
                outcome="succeeded",
                summary=(
                    f"{'Pin' if request.pinned else '取消 Pin'} Wiki 页面 "
                    f"{page.title} v{version}"
                ),
                resource_type="wiki_version",
                resource_id=f"{page_id}:{version}",
                metadata={
                    "workspace_id": page.workspace_id,
                    "pinned": request.pinned,
                },
            )
        return {
            "page_id": page_id,
            "version": record.version,
            "pinned": record.pinned,
        }

    @router.put("/api/ops/wiki/pages/{page_id}/note")
    def update_wiki_note(page_id: str, request: OpsWikiNoteRequest) -> dict[str, Any]:
        page = repo().get_wiki_page_by_id(page_id)
        if page is None:
            raise HTTPException(status_code=404, detail="Wiki 页面不存在")
        note = repo().upsert_wiki_note(page.id, request.content_md)
        return {"page_id": page.id, "note_md": note.content_md, "updated_at": _iso(note.updated_at)}

    @router.get("/api/ops/wiki/pages/{page_id}/export", response_class=PlainTextResponse)
    def export_wiki_page(page_id: str) -> str:
        page = repo().get_wiki_page_by_id(page_id)
        if page is None:
            raise HTTPException(status_code=404, detail="Wiki 页面不存在")
        note = repo().get_wiki_note(page.id)
        content = page.content_md
        if note and note.content_md:
            content += "\n\n## 人工备注\n\n" + note.content_md
        return content

    @router.get("/api/ops/wiki/search")
    def search_wiki(
        workspace_id: str, q: str = Query(min_length=1, max_length=200)
    ) -> list[dict[str, Any]]:
        workspace_or_404(workspace_id)
        items = repo().search_wiki_hybrid(workspace_id, q, limit=20)
        page_ids = [str(item.get("page_id") or "") for item in items]
        pages = repo().get_wiki_pages_by_ids(page_ids)
        results: list[dict[str, Any]] = []
        for page_id in page_ids:
            page = pages.get(page_id)
            if page is None or page.category not in VISIBLE_WIKI_CATEGORIES:
                continue
            results.append(_page_dict(page, include_content=False))
        return results

    @router.get("/api/ops/projects/{workspace_id}/metrics")
    def metric_trend(
        workspace_id: str,
        server_id: str,
        metric: str,
        bucket: str = "hour",
        hours: int = 24,
    ) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        if metric not in ALERT_RULE_METRICS:
            raise HTTPException(status_code=400, detail="不支持的监控指标")
        if bucket not in {"hour", "day"}:
            raise HTTPException(status_code=400, detail="bucket 只能是 hour 或 day")
        if not 1 <= hours <= 8760:
            raise HTTPException(status_code=400, detail="hours 必须在 1-8760 之间")
        settings = operational_settings()
        if server_id not in resolve_server_scope(
            repo(), settings, workspace_id=workspace_id
        ):
            raise HTTPException(status_code=403, detail="服务器不在项目范围")
        current = datetime.now(timezone.utc)
        start = current - timedelta(hours=hours)
        rows = repo().query_metric_rollups(
            workspace_id=workspace_id,
            server_id=server_id,
            metric=metric,
            bucket=bucket,
            start=start,
            end=current,
        )
        last = repo().latest_sample_at(workspace_id, server_id)
        interval = max(10, int(getattr(settings, "monitoring_interval_seconds", 60) or 60))
        if last is None:
            gap_seconds = None
            stale = True
        else:
            gap_seconds = max(0.0, (current - last).total_seconds())
            stale = gap_seconds > interval * 2
        return {
            "workspace_id": workspace_id,
            "server_id": server_id,
            "metric": metric,
            "bucket": bucket,
            "hours": hours,
            "last_sample_at": _iso(last),
            "gap_seconds": gap_seconds,
            "stale": stale,
            "sample_interval_seconds": interval,
            "points": [
                {
                    "bucket_start": _iso(item.bucket_start),
                    "value_avg": item.value_avg,
                    "value_min": item.value_min,
                    "value_max": item.value_max,
                    "sample_count": item.sample_count,
                }
                for item in rows
            ],
        }

    @router.get("/api/ops/projects/{workspace_id}/monitoring")
    def get_monitoring(workspace_id: str) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        settings = operational_settings()
        allowed = resolve_server_scope(repo(), settings, workspace_id=workspace_id)
        ensure_default_alert_rules(repo())
        rules = repo().list_alert_rules(
            enabled_only=True, workspace_id=workspace_id
        )
        rule_names = {
            rule.id: rule.name
            for rule in repo().list_alert_rules(enabled_only=False)
        }
        servers: list[dict[str, Any]] = []
        for server_id in allowed:
            samples = repo().recent_metric_samples(
                workspace_id=workspace_id, server_id=server_id, limit=300
            )
            latest: dict[str, Any] = {}
            for sample in samples:
                key = json.dumps(
                    [sample.metric, sample.dimensions or {}],
                    sort_keys=True,
                    ensure_ascii=False,
                )
                latest.setdefault(key, sample)
            alerts = repo().list_alert_instances(
                workspace_id=workspace_id, server_id=server_id, limit=100
            )
            servers.append(
                {
                    "server_id": server_id,
                    "last_sample_at": _iso(samples[0].observed_at) if samples else None,
                    "metrics": [
                        {
                            "metric": item.metric,
                            "dimensions": item.dimensions,
                            "value": item.value,
                            "unit": item.unit,
                            "observed_at": _iso(item.observed_at),
                        }
                        for item in latest.values()
                    ],
                    "alerts": [
                        _alert_dict(item, rule_names.get(item.rule_id))
                        for item in alerts
                    ],
                }
            )
        active = repo().list_alert_instances(
            workspace_id=workspace_id, active_only=True, limit=100
        )
        return {
            "enabled": bool(getattr(settings, "monitoring_enabled", False)),
            "rules": [
                {
                    "id": rule.id,
                    "name": rule.name,
                    "metric": rule.metric,
                    "threshold": rule.threshold,
                    "recovery_threshold": rule.recovery_threshold,
                    "consecutive": rule.consecutive,
                    "severity": rule.severity,
                }
                for rule in rules
            ],
            "servers": servers,
            "alerts": [
                _alert_dict(item, rule_names.get(item.rule_id)) for item in active
            ],
        }

    @router.post("/api/ops/projects/{workspace_id}/monitoring/sample")
    def sample_monitoring(workspace_id: str) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        settings = operational_settings()
        if not getattr(settings, "monitoring_enabled", False):
            raise HTTPException(status_code=400, detail="监控采样未启用")
        return sample_project(
            repo(),
            settings,
            workspace_id=workspace_id,
            notifier=deps.get_notification_service(),
            settings_service=deps.get_settings_service(),
        )

    # ---------- 外部监控数据源 ----------

    def _source_dict(record: Any) -> dict[str, Any]:
        return {
            "id": record.id,
            "name": record.name,
            "kind": record.kind,
            "base_url": record.base_url,
            "workspace_id": record.workspace_id,
            "queries": dict(record.queries or {}),
            "instance_map": dict(record.instance_map or {}),
            "enabled": record.enabled,
            "token_set": bool(record.token_ciphertext),
            "last_status": record.last_status,
            "last_error": record.last_error,
            "last_checked_at": _iso(record.last_checked_at),
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }

    def _validate_source_url(base_url: str) -> str:
        parsed = urlparse(base_url.strip())
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise HTTPException(
                status_code=400, detail="数据源地址必须是 http:// 或 https://"
            )
        return base_url.strip().rstrip("/")

    @router.get("/api/ops/monitor-sources")
    def list_monitor_sources(
        workspace_id: str | None = Query(default=None)
    ) -> list[dict[str, Any]]:
        return [
            _source_dict(record)
            for record in repo().list_monitor_sources(workspace_id=workspace_id)
        ]

    @router.post("/api/ops/monitor-sources", status_code=201)
    def create_monitor_source(request: OpsMonitorSourceCreate) -> dict[str, Any]:
        workspace_or_404(request.workspace_id)
        base_url = _validate_source_url(request.base_url)
        token = request.token or None
        record = repo().create_monitor_source(
            name=request.name.strip(),
            kind=request.kind,
            base_url=base_url,
            workspace_id=request.workspace_id,
            token_ciphertext=deps.get_secret_box().encrypt(token) if token else None,
            queries=request.queries,
            instance_map=request.instance_map,
            enabled=request.enabled,
        )
        return _source_dict(record)

    @router.patch("/api/ops/monitor-sources/{source_id}")
    def update_monitor_source(
        source_id: str, request: OpsMonitorSourceUpdate
    ) -> dict[str, Any]:
        record = repo().get_monitor_source(source_id)
        if record is None:
            raise HTTPException(status_code=404, detail="数据源不存在")
        updates = request.model_dump(exclude_unset=True)
        fields: dict[str, Any] = {}
        if updates.get("name") is not None:
            name = str(updates["name"]).strip()
            if not name:
                raise HTTPException(status_code=400, detail="数据源名称不能为空")
            fields["name"] = name
        if updates.get("base_url") is not None:
            fields["base_url"] = _validate_source_url(updates["base_url"])
        if "token" in updates:
            token = str(updates["token"] or "").strip()
            fields["token_ciphertext"] = (
                deps.get_secret_box().encrypt(token) if token else None
            )
        if updates.get("queries") is not None:
            fields["queries"] = dict(updates["queries"])
        if updates.get("instance_map") is not None:
            fields["instance_map"] = dict(updates["instance_map"])
        if updates.get("enabled") is not None:
            fields["enabled"] = bool(updates["enabled"])
        updated = repo().update_monitor_source(source_id, **fields)
        if updated is None:
            raise HTTPException(status_code=404, detail="数据源不存在")
        return _source_dict(updated)

    @router.delete("/api/ops/monitor-sources/{source_id}")
    def delete_monitor_source(source_id: str) -> dict[str, Any]:
        if not repo().delete_monitor_source(source_id):
            raise HTTPException(status_code=404, detail="数据源不存在")
        return {"id": source_id, "deleted": True}

    @router.post("/api/ops/monitor-sources/{source_id}/sync")
    def sync_monitor_source(source_id: str) -> dict[str, Any]:
        record = repo().get_monitor_source(source_id)
        if record is None:
            raise HTTPException(status_code=404, detail="数据源不存在")
        settings = operational_settings_for(record.workspace_id)
        return sync_source(
            repo(),
            settings,
            record,
            secret_box=deps.get_secret_box(),
            notifier=deps.get_notification_service(),
            settings_service=deps.get_settings_service(),
        )

    @router.post("/api/ops/monitor-sources/{source_id}/test")
    def test_monitor_source(source_id: str) -> dict[str, Any]:
        record = repo().get_monitor_source(source_id)
        if record is None:
            raise HTTPException(status_code=404, detail="数据源不存在")
        token = (
            deps.get_secret_box().decrypt(record.token_ciphertext)
            if record.token_ciphertext
            else None
        )
        checks: list[dict[str, Any]] = []
        kind = str(record.kind or "prometheus")
        default_queries = (
            DEFAULT_ZABBIX_QUERIES if kind == "zabbix" else DEFAULT_QUERIES
        )
        queries = record.queries or default_queries
        for metric, query in queries.items():
            try:
                if kind == "zabbix":
                    rows = zabbix_item_rows(
                        record.base_url, str(query), token=token
                    )
                elif kind == "prometheus":
                    rows = prometheus_instant(
                        record.base_url, str(query), token=token
                    )
                else:
                    raise ConnectorError(f"不支持的数据源类型：{kind}")
                checks.append(
                    {
                        "metric": metric,
                        "ok": True,
                        "series": len(rows),
                        "sample": rows[:3],
                    }
                )
            except ConnectorError as exc:
                checks.append({"metric": metric, "ok": False, "error": str(exc)})
        if not checks:
            raise HTTPException(status_code=400, detail="数据源还没有配置查询")
        return {"ok": all(item["ok"] for item in checks), "checks": checks}

    # ---------- 数据库数据源与只读查询 ----------

    def data_source_service() -> Any:
        return DataSourceService(repo(), deps.get_secret_box())

    def _data_source_dict(record: Any) -> dict[str, Any]:
        return {
            "id": record.id,
            "name": record.name,
            "kind": record.kind,
            "kind_label": KIND_LABELS.get(record.kind, record.kind),
            "endpoint": record.endpoint,
            "port": record.port,
            "database": record.database,
            "username": record.username,
            "options": dict(record.options or {}),
            "workspace_id": record.workspace_id,
            "server_id": record.server_id,
            "enabled": record.enabled,
            "read_only": record.read_only,
            "password_set": bool(record.password_ciphertext),
            "last_status": record.last_status,
            "last_error": record.last_error,
            "last_checked_at": _iso(record.last_checked_at),
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }

    def _execution_dict(record: Any) -> dict[str, Any]:
        return {
            "id": record.id,
            "data_source_id": record.data_source_id,
            "workspace_id": record.workspace_id,
            "kind": record.kind,
            "statement": record.statement,
            "params_digest": record.params_digest,
            "status": record.status,
            "row_count": record.row_count,
            "elapsed_ms": record.elapsed_ms,
            "truncated": record.truncated,
            "error": record.error,
            "actor_id": record.actor_id,
            "created_at": _iso(record.created_at),
        }

    def _scoped_data_source(source_id: str) -> Any:
        record = repo().get_data_source(source_id)
        if record is None:
            raise HTTPException(status_code=404, detail="数据源不存在")
        return record

    @router.get("/api/ops/data-sources")
    def list_data_sources(
        workspace_id: str | None = Query(default=None)
    ) -> list[dict[str, Any]]:
        if workspace_id:
            workspace_or_404(workspace_id)
        return [
            _data_source_dict(record)
            for record in repo().list_data_sources(workspace_id=workspace_id)
        ]

    @router.post("/api/ops/data-sources", status_code=201)
    def create_data_source(request: OpsDataSourceCreate) -> dict[str, Any]:
        workspace_or_404(request.workspace_id)
        ensure_check_scope(request.workspace_id, request.server_id)
        try:
            record = data_source_service().create(request.model_dump())
        except DataSourceError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        repo().record_audit(
            category="ops",
            action="data_source.create",
            outcome="succeeded",
            summary=f"创建数据源 {record.name}（{record.kind}）",
            resource_type="data_source",
            resource_id=record.id,
            metadata={
                "workspace_id": record.workspace_id,
                "kind": record.kind,
                "endpoint": record.endpoint,
            },
        )
        return _data_source_dict(record)

    @router.get("/api/ops/data-sources/{source_id}")
    def get_data_source(source_id: str) -> dict[str, Any]:
        return _data_source_dict(_scoped_data_source(source_id))

    @router.patch("/api/ops/data-sources/{source_id}")
    def update_data_source(
        source_id: str, request: OpsDataSourceUpdate
    ) -> dict[str, Any]:
        record = _scoped_data_source(source_id)
        updates = request.model_dump(exclude_unset=True)
        if "server_id" in updates:
            ensure_check_scope(record.workspace_id, updates.get("server_id"))
        try:
            updated = data_source_service().update(source_id, updates)
        except DataSourceError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if updated is None:
            raise HTTPException(status_code=404, detail="数据源不存在")
        repo().record_audit(
            category="ops",
            action="data_source.update",
            outcome="succeeded",
            summary=f"更新数据源 {updated.name}",
            resource_type="data_source",
            resource_id=source_id,
            metadata={
                "workspace_id": updated.workspace_id,
                "fields": sorted(updates.keys()),
            },
        )
        return _data_source_dict(updated)

    @router.delete("/api/ops/data-sources/{source_id}")
    def delete_data_source(source_id: str) -> dict[str, Any]:
        record = _scoped_data_source(source_id)
        if not data_source_service().delete(source_id):
            raise HTTPException(status_code=404, detail="数据源不存在")
        repo().record_audit(
            category="ops",
            action="data_source.delete",
            outcome="succeeded",
            summary=f"删除数据源 {record.name}",
            resource_type="data_source",
            resource_id=source_id,
            metadata={"workspace_id": record.workspace_id},
        )
        return {"id": source_id, "deleted": True}

    @router.post("/api/ops/data-sources/{source_id}/test")
    def test_data_source(source_id: str) -> dict[str, Any]:
        record = _scoped_data_source(source_id)
        try:
            result = data_source_service().test(source_id)
        except DataSourceError as exc:
            repo().record_audit(
                category="ops",
                action="data_source.test",
                outcome="failed",
                severity="warning",
                summary=f"数据源 {record.name} 连接失败",
                resource_type="data_source",
                resource_id=source_id,
                metadata={"workspace_id": record.workspace_id},
            )
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        repo().record_audit(
            category="ops",
            action="data_source.test",
            outcome="succeeded",
            summary=f"数据源 {record.name} 连接成功",
            resource_type="data_source",
            resource_id=source_id,
            metadata={
                "workspace_id": record.workspace_id,
                "latency_ms": result.get("latency_ms"),
            },
        )
        return result

    @router.post("/api/ops/data-sources/{source_id}/query")
    def query_data_source(
        source_id: str, request: OpsDataSourceQuery
    ) -> dict[str, Any]:
        record = _scoped_data_source(source_id)
        try:
            result = data_source_service().execute(
                source_id,
                request.statement,
                params=request.params,
                max_rows=request.max_rows,
                timeout_seconds=request.timeout_seconds,
            )
        except DataSourceError as exc:
            repo().record_audit(
                category="ops",
                action="data_source.query",
                outcome="failed",
                severity="warning",
                summary=f"数据源 {record.name} 查询失败",
                resource_type="data_source",
                resource_id=source_id,
                metadata={"workspace_id": record.workspace_id},
            )
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        repo().record_audit(
            category="ops",
            action="data_source.query",
            outcome="succeeded",
            summary=f"数据源 {record.name} 只读查询",
            resource_type="data_source",
            resource_id=source_id,
            metadata={
                "workspace_id": record.workspace_id,
                "execution_id": result.get("execution_id"),
                "row_count": result.get("row_count"),
                "truncated": result.get("truncated"),
            },
        )
        return result

    @router.get("/api/ops/data-sources/{source_id}/executions")
    def list_query_executions(
        source_id: str, limit: int = Query(default=50, ge=1, le=200)
    ) -> list[dict[str, Any]]:
        _scoped_data_source(source_id)
        return [
            _execution_dict(record)
            for record in repo().list_query_executions(source_id, limit=limit)
        ]

    @router.get("/api/ops/data-sources/{source_id}/metrics")
    def data_source_metrics(
        source_id: str, hours: int = Query(default=24, ge=1, le=720)
    ) -> dict[str, Any]:
        _scoped_data_source(source_id)
        try:
            return build_source_metrics(repo(), source_id, hours=hours)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @router.get("/api/ops/projects/{workspace_id}/data-source-metrics")
    def workspace_data_source_metrics(
        workspace_id: str, hours: int = Query(default=24, ge=1, le=720)
    ) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        try:
            return build_workspace_metrics(repo(), workspace_id, hours=hours)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    # ---------- 统一变更中心 ----------

    def _change_step_dict(record: Any) -> dict[str, Any]:
        return {
            "id": record.id,
            "change_id": record.change_id,
            "sequence": record.sequence,
            "kind": record.kind,
            "tool_name": record.tool_name,
            "arguments": dict(record.arguments or {}),
            "summary": record.summary,
            "host": record.host,
            "status": record.status,
            "approval_id": record.approval_id,
            "result_content": record.result_content,
            "error": record.error,
            "read_only": record.read_only,
            "started_at": _iso(record.started_at),
            "finished_at": _iso(record.finished_at),
            "created_at": _iso(record.created_at),
        }

    def _change_dict(record: Any) -> dict[str, Any]:
        steps = repo().list_change_steps(record.id)
        return {
            "id": record.id,
            "workspace_id": record.workspace_id,
            "title": record.title,
            "summary": record.summary,
            "source": record.source,
            "status": record.status,
            "risk_level": record.risk_level,
            "impact": record.impact,
            "policy_revision": record.policy_revision,
            "correlation_id": record.correlation_id,
            "created_by": record.created_by,
            "error": record.error,
            "started_at": _iso(record.started_at),
            "finished_at": _iso(record.finished_at),
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
            "steps": [_change_step_dict(item) for item in steps],
        }

    def _change_or_404(change_id: str) -> Any:
        record = repo().get_change(change_id)
        if record is None:
            raise HTTPException(status_code=404, detail="变更不存在")
        return record

    def _change_audit(change: Any, action: str, summary: str) -> None:
        repo().record_audit(
            category="ops",
            action=f"change.{action}",
            outcome="succeeded",
            severity="warning",
            summary=summary,
            resource_type="change",
            resource_id=change.id,
            metadata={
                "workspace_id": change.workspace_id,
                "status": change.status,
                "risk_level": change.risk_level,
            },
        )

    @router.get("/api/ops/changes")
    def list_changes(
        workspace_id: str | None = Query(default=None),
        status: str | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=500),
    ) -> list[dict[str, Any]]:
        if workspace_id:
            workspace_or_404(workspace_id)
        return [
            _change_dict(item)
            for item in repo().list_changes(
                workspace_id=workspace_id, status=status, limit=limit
            )
        ]

    @router.post("/api/ops/changes", status_code=201)
    def create_change(request: OpsChangeCreate) -> dict[str, Any]:
        workspace_or_404(request.workspace_id)
        settings = operational_settings_for(request.workspace_id)
        try:
            change = create_change_plan(
                repo(),
                settings,
                workspace_id=request.workspace_id,
                title=request.title,
                summary=request.summary,
                impact=request.impact,
                source=request.source,
                correlation_id=request.correlation_id,
                steps=[item.model_dump() for item in request.steps],
            )
        except ChangeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _change_audit(change, "create", f"创建变更「{change.title}」")
        return _change_dict(change)

    @router.post("/api/ops/changes/batch", status_code=201)
    def create_batch_change(request: OpsChangeBatchCreate) -> dict[str, Any]:
        workspace_or_404(request.workspace_id)
        settings = operational_settings_for(request.workspace_id)
        try:
            change = create_batch_change_plan(
                repo(),
                settings,
                workspace_id=request.workspace_id,
                title=request.title,
                tool_name=request.tool_name,
                arguments=request.arguments,
                servers=request.servers,
                summary=request.summary,
                impact=request.impact,
                verify_tool_name=request.verify_tool_name,
                verify_arguments=request.verify_arguments,
                rollback_tool_name=request.rollback_tool_name,
                rollback_arguments=request.rollback_arguments,
                source=request.source,
            )
        except ChangeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _change_audit(
            change,
            "create_batch",
            f"创建批量变更「{change.title}」（{len(request.servers)} 台服务器）",
        )
        return _change_dict(change)

    @router.get("/api/ops/changes/{change_id}")
    def get_change(change_id: str) -> dict[str, Any]:
        return _change_dict(_change_or_404(change_id))

    @router.patch("/api/ops/changes/{change_id}")
    def update_change(change_id: str, request: OpsChangeUpdate) -> dict[str, Any]:
        change = _change_or_404(change_id)
        settings = operational_settings_for(change.workspace_id)
        updates = request.model_dump(exclude_unset=True)
        try:
            updated = update_change_plan(
                repo(),
                settings,
                change_id,
                title=updates.get("title"),
                summary=updates.get("summary"),
                impact=updates.get("impact"),
                steps=updates.get("steps"),
            )
        except ChangeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if updated is None:
            raise HTTPException(status_code=404, detail="变更不存在")
        _change_audit(updated, "update", f"更新变更「{updated.title}」")
        return _change_dict(updated)

    @router.delete("/api/ops/changes/{change_id}")
    def delete_change(change_id: str) -> dict[str, Any]:
        change = _change_or_404(change_id)
        if change.status not in {"draft", "cancelled"}:
            raise HTTPException(
                status_code=409, detail="只有草稿或已取消的变更可以删除"
            )
        if not repo().delete_change(change_id):
            raise HTTPException(status_code=404, detail="变更不存在")
        _change_audit(change, "delete", f"删除变更「{change.title}」")
        return {"id": change_id, "deleted": True}

    @router.post("/api/ops/changes/{change_id}/submit")
    def submit_change(change_id: str) -> dict[str, Any]:
        change = _change_or_404(change_id)
        settings = operational_settings_for(change.workspace_id)
        try:
            updated = submit_change_plan(repo(), settings, change_id)
        except ChangeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _change_audit(updated, "submit", f"提交变更「{updated.title}」审批")
        return _change_dict(updated)

    @router.post("/api/ops/changes/{change_id}/cancel")
    def cancel_change(change_id: str) -> dict[str, Any]:
        change = _change_or_404(change_id)
        try:
            updated = cancel_change_plan(repo(), change_id)
        except ChangeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _change_audit(updated, "cancel", f"取消变更「{updated.title}」")
        return _change_dict(updated)

    @router.post("/api/ops/changes/{change_id}/execute")
    def execute_change(change_id: str) -> dict[str, Any]:
        change = _change_or_404(change_id)
        settings = operational_settings_for(change.workspace_id)
        try:
            updated = execute_change_plan(repo(), settings, change_id)
        except ChangeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        _change_audit(updated, "execute", f"执行变更「{updated.title}」")
        return _change_dict(updated)

    @router.post("/api/ops/changes/{change_id}/rollback")
    def request_rollback(change_id: str) -> dict[str, Any]:
        change = _change_or_404(change_id)
        settings = operational_settings_for(change.workspace_id)
        try:
            updated = request_rollback_plan(repo(), settings, change_id)
        except ChangeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _change_audit(updated, "rollback_request", f"请求回滚「{updated.title}」")
        return _change_dict(updated)

    @router.post("/api/ops/changes/{change_id}/rollback/execute")
    def execute_rollback(change_id: str) -> dict[str, Any]:
        change = _change_or_404(change_id)
        settings = operational_settings_for(change.workspace_id)
        try:
            updated = execute_rollback_plan(repo(), settings, change_id)
        except ChangeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        _change_audit(updated, "rollback_execute", f"执行回滚「{updated.title}」")
        return _change_dict(updated)

    # ---------- 自动处置策略 ----------

    def _remediation_dict(record: Any) -> dict[str, Any]:
        return {
            "id": record.id,
            "workspace_id": record.workspace_id,
            "name": record.name,
            "enabled": record.enabled,
            "rule_id": record.rule_id,
            "metric": record.metric,
            "server_id": record.server_id,
            "tool_name": record.tool_name,
            "arguments": dict(record.arguments or {}),
            "verify_tool_name": record.verify_tool_name,
            "verify_arguments": dict(record.verify_arguments or {}),
            "rollback_tool_name": record.rollback_tool_name,
            "rollback_arguments": dict(record.rollback_arguments or {}),
            "dry_run": record.dry_run,
            "auto_approve": record.auto_approve,
            "max_attempts_per_hour": record.max_attempts_per_hour,
            "cooldown_minutes": record.cooldown_minutes,
            "allowed_start_hour": record.allowed_start_hour,
            "allowed_end_hour": record.allowed_end_hour,
            "consecutive_failures": record.consecutive_failures,
            "disabled_reason": record.disabled_reason,
            "last_triggered_at": _iso(record.last_triggered_at),
            "last_change_id": record.last_change_id,
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }

    def _remediation_or_404(policy_id: str) -> Any:
        record = repo().get_remediation_policy(policy_id)
        if record is None:
            raise HTTPException(status_code=404, detail="自动处置策略不存在")
        return record

    def _remediation_audit(record: Any, action: str, summary: str) -> None:
        repo().record_audit(
            category="ops",
            action=f"auto_remediation.{action}",
            outcome="succeeded",
            severity="warning",
            summary=summary,
            resource_type="auto_remediation",
            resource_id=record.id,
            metadata={
                "workspace_id": record.workspace_id,
                "server_id": record.server_id,
                "enabled": record.enabled,
                "dry_run": record.dry_run,
                "auto_approve": record.auto_approve,
            },
        )

    @router.get("/api/ops/auto-remediation")
    def list_remediation_policies(
        workspace_id: str | None = Query(default=None)
    ) -> list[dict[str, Any]]:
        if workspace_id:
            workspace_or_404(workspace_id)
        return [
            _remediation_dict(record)
            for record in repo().list_remediation_policies(
                workspace_id=workspace_id
            )
        ]

    @router.post("/api/ops/auto-remediation", status_code=201)
    def create_remediation_policy_endpoint(
        request: OpsRemediationPolicyCreate,
    ) -> dict[str, Any]:
        workspace_or_404(request.workspace_id)
        settings = operational_settings_for(request.workspace_id)
        try:
            record = create_remediation_policy(
                repo(), settings, request.model_dump()
            )
        except RemediationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _remediation_audit(record, "create", f"创建自动处置策略「{record.name}」")
        return _remediation_dict(record)

    @router.get("/api/ops/auto-remediation/{policy_id}")
    def get_remediation_policy(policy_id: str) -> dict[str, Any]:
        return _remediation_dict(_remediation_or_404(policy_id))

    @router.patch("/api/ops/auto-remediation/{policy_id}")
    def update_remediation_policy_endpoint(
        policy_id: str, request: OpsRemediationPolicyUpdate
    ) -> dict[str, Any]:
        record = _remediation_or_404(policy_id)
        settings = operational_settings_for(record.workspace_id)
        try:
            updated = update_remediation_policy(
                repo(), settings, policy_id, request.model_dump(exclude_unset=True)
            )
        except RemediationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _remediation_audit(updated, "update", f"更新自动处置策略「{updated.name}」")
        return _remediation_dict(updated)

    @router.delete("/api/ops/auto-remediation/{policy_id}")
    def delete_remediation_policy_endpoint(policy_id: str) -> dict[str, Any]:
        record = _remediation_or_404(policy_id)
        if not delete_remediation_policy(repo(), policy_id):
            raise HTTPException(status_code=404, detail="自动处置策略不存在")
        _remediation_audit(record, "delete", f"删除自动处置策略「{record.name}」")
        return {"id": policy_id, "deleted": True}

    @router.post("/api/ops/auto-remediation/{policy_id}/reset")
    def reset_remediation_policy_endpoint(policy_id: str) -> dict[str, Any]:
        _remediation_or_404(policy_id)
        try:
            updated = reset_remediation_policy(repo(), policy_id)
        except RemediationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _remediation_audit(updated, "reset", f"重置自动处置策略「{updated.name}」熔断")
        return _remediation_dict(updated)

    # ---------- 告警升级策略 ----------

    def _escalation_dict(record: Any) -> dict[str, Any]:
        return {
            "id": record.id,
            "name": record.name,
            "workspace_id": record.workspace_id,
            "scope": "project" if record.workspace_id else "global",
            "after_minutes": record.after_minutes,
            "channel_ids": list(record.channel_ids or []),
            "enabled": record.enabled,
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }

    def _validate_escalation(
        channel_ids: list[str], workspace_id: str | None
    ) -> list[str]:
        ids = list(dict.fromkeys(str(item) for item in channel_ids or []))
        if not ids:
            raise HTTPException(status_code=400, detail="至少选择一个升级通知渠道")
        known = {channel.id for channel in deps.get_notification_service().list_channels()}
        missing = [item for item in ids if item not in known]
        if missing:
            raise HTTPException(
                status_code=400, detail=f"通知渠道不存在：{', '.join(missing)}"
            )
        if workspace_id:
            workspace_or_404(workspace_id)
        return ids

    @router.get("/api/ops/alert-escalations")
    def list_alert_escalations(
        workspace_id: str | None = Query(default=None)
    ) -> list[dict[str, Any]]:
        records = repo().list_alert_escalation_rules()
        if workspace_id:
            records = [
                record
                for record in records
                if record.workspace_id in (None, workspace_id)
            ]
        return [_escalation_dict(record) for record in records]

    @router.post("/api/ops/alert-escalations", status_code=201)
    def create_alert_escalation(request: OpsAlertEscalationCreate) -> dict[str, Any]:
        channel_ids = _validate_escalation(
            request.channel_ids, request.workspace_id
        )
        record = repo().create_alert_escalation_rule(
            name=request.name.strip(),
            workspace_id=request.workspace_id,
            after_minutes=request.after_minutes,
            channel_ids=channel_ids,
            enabled=request.enabled,
        )
        return _escalation_dict(record)

    @router.patch("/api/ops/alert-escalations/{rule_id}")
    def update_alert_escalation(
        rule_id: str, request: OpsAlertEscalationUpdate
    ) -> dict[str, Any]:
        record = repo().get_alert_escalation_rule(rule_id)
        if record is None:
            raise HTTPException(status_code=404, detail="升级策略不存在")
        updates = request.model_dump(exclude_unset=True)
        fields: dict[str, Any] = {}
        if updates.get("name") is not None:
            name = str(updates["name"]).strip()
            if not name:
                raise HTTPException(status_code=400, detail="策略名称不能为空")
            fields["name"] = name
        if updates.get("after_minutes") is not None:
            fields["after_minutes"] = int(updates["after_minutes"])
        if updates.get("channel_ids") is not None:
            fields["channel_ids"] = _validate_escalation(
                updates["channel_ids"], record.workspace_id
            )
        if updates.get("enabled") is not None:
            fields["enabled"] = bool(updates["enabled"])
        updated = repo().update_alert_escalation_rule(rule_id, **fields)
        if updated is None:
            raise HTTPException(status_code=404, detail="升级策略不存在")
        return _escalation_dict(updated)

    @router.delete("/api/ops/alert-escalations/{rule_id}")
    def delete_alert_escalation(rule_id: str) -> dict[str, Any]:
        if not repo().delete_alert_escalation_rule(rule_id):
            raise HTTPException(status_code=404, detail="升级策略不存在")
        return {"id": rule_id, "deleted": True}

    @router.post("/api/ops/projects/{workspace_id}/monitoring/escalate")
    def escalate_project_alerts(workspace_id: str) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        return escalate_alerts(
            repo(),
            operational_settings_for(workspace_id),
            deps.get_notification_service(),
            workspace_id=workspace_id,
        )

    @router.get("/api/ops/alerts/{alert_id}")
    def get_alert(alert_id: str) -> dict[str, Any]:
        record = repo().get_alert_instance(alert_id)
        if record is None:
            raise HTTPException(status_code=404, detail="告警不存在")
        rule = repo().get_alert_rule(record.rule_id)
        diagnostic = None
        if record.diagnostic_run_id:
            run = repo().get_run(record.diagnostic_run_id)
            if run is not None:
                diagnostic = {
                    "run_id": run.id,
                    "session_id": run.session_id,
                    "status": run.status,
                    "answer_preview": (run.answer or "")[:1200],
                    "error": run.error,
                    "finished_at": _iso(run.finished_at),
                }
        return {
            **_alert_dict(record, rule.name if rule else None),
            "diagnostic": diagnostic,
        }

    @router.post("/api/ops/alerts/{alert_id}/workflow")
    def update_alert_workflow(
        alert_id: str, request: OpsAlertWorkflowRequest
    ) -> dict[str, Any]:
        record = repo().update_alert_workflow(alert_id, request.state)
        if record is None:
            raise HTTPException(status_code=404, detail="告警不存在")
        repo().record_audit(
            category="ops",
            action="alert.workflow",
            outcome="succeeded",
            summary=f"告警 {record.server_id} {record.metric} 状态改为 {request.state}",
            resource_type="alert",
            resource_id=alert_id,
            metadata={
                "workspace_id": record.workspace_id,
                "state": request.state,
            },
        )
        rule = repo().get_alert_rule(record.rule_id)
        return _alert_dict(record, rule.name if rule else None)

    @router.post("/api/ops/alerts/{alert_id}/ack")
    def acknowledge_alert(alert_id: str) -> dict[str, Any]:
        record = repo().acknowledge_alert(alert_id)
        if record is None:
            raise HTTPException(status_code=404, detail="告警不存在")
        rule = next(
            (
                item
                for item in repo().list_alert_rules(enabled_only=False)
                if item.id == record.rule_id
            ),
            None,
        )
        return _alert_dict(record, rule.name if rule else None)

    @router.get("/api/ops/alert-rules")
    def list_alert_rules(workspace_id: str | None = None) -> list[dict[str, Any]]:
        if workspace_id:
            workspace_or_404(workspace_id)
        ensure_default_alert_rules(repo())
        return [
            _alert_rule_dict(item)
            for item in repo().list_alert_rules(
                enabled_only=False, workspace_id=workspace_id
            )
        ]

    @router.post("/api/ops/alert-rules", status_code=201)
    def create_alert_rule(request: OpsAlertRuleCreate) -> dict[str, Any]:
        if request.workspace_id:
            workspace_or_404(request.workspace_id)
        ensure_rule_scope(
            request.workspace_id, request.server_id, request.path_glob
        )
        name = request.name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="规则名称不能为空")
        values = _validate_alert_rule(request.model_dump())
        record = repo().create_alert_rule(
            workspace_id=request.workspace_id,
            server_id=request.server_id,
            path_glob=request.path_glob,
            name=name,
            builtin=False,
            enabled=request.enabled,
            **values,
        )
        return _alert_rule_dict(record)

    @router.patch("/api/ops/alert-rules/{rule_id}")
    def update_alert_rule(
        rule_id: str, request: OpsAlertRuleUpdate
    ) -> dict[str, Any]:
        record = repo().get_alert_rule(rule_id)
        if record is None:
            raise HTTPException(status_code=404, detail="规则不存在")
        updates = request.model_dump(exclude_unset=True)
        merged = {
            "metric": record.metric,
            "threshold": record.threshold,
            "recovery_threshold": record.recovery_threshold,
            "consecutive": record.consecutive,
            "comparator": record.comparator,
            "severity": record.severity,
        }
        merged.update(updates)
        server_id = merged.get("server_id", record.server_id)
        path_glob = merged.get("path_glob", record.path_glob)
        ensure_rule_scope(record.workspace_id, server_id, path_glob)
        values = _validate_alert_rule(merged)
        fields: dict[str, Any] = dict(values)
        if "name" in updates:
            name = str(updates["name"]).strip()
            if not name:
                raise HTTPException(status_code=400, detail="规则名称不能为空")
            fields["name"] = name
        if "enabled" in updates:
            fields["enabled"] = bool(updates["enabled"])
        if "server_id" in updates:
            fields["server_id"] = updates["server_id"]
        if "path_glob" in updates:
            fields["path_glob"] = updates["path_glob"]
        updated = repo().update_alert_rule(rule_id, **fields)
        if updated is None:
            raise HTTPException(status_code=404, detail="规则不存在")
        return _alert_rule_dict(updated)

    @router.get("/api/ops/alert-rules/export")
    def export_alert_rules(workspace_id: str | None = None) -> dict[str, Any]:
        if workspace_id:
            workspace_or_404(workspace_id)
        rules = repo().list_alert_rules(
            enabled_only=False, workspace_id=workspace_id
        )
        return {
            "rules": [
                {
                    "name": item.name,
                    "metric": item.metric,
                    "comparator": item.comparator,
                    "threshold": item.threshold,
                    "recovery_threshold": item.recovery_threshold,
                    "consecutive": item.consecutive,
                    "severity": item.severity,
                    "enabled": item.enabled,
                    "workspace_id": item.workspace_id,
                    "server_id": item.server_id,
                    "path_glob": item.path_glob,
                }
                for item in rules
            ]
        }

    @router.post("/api/ops/alert-rules/import")
    def import_alert_rules(request: OpsAlertRuleImport) -> dict[str, Any]:
        if request.workspace_id:
            workspace_or_404(request.workspace_id)
        if request.replace:
            repo().delete_alert_rules(
                workspace_id=request.workspace_id, builtin=False
            )
        created = []
        for item in request.rules:
            payload = item.model_dump()
            workspace_id = payload.get("workspace_id") or request.workspace_id
            server_id = payload.get("server_id")
            path_glob = payload.get("path_glob")
            ensure_rule_scope(workspace_id, server_id, path_glob)
            values = _validate_alert_rule(payload)
            name = str(payload.get("name") or "").strip()
            if not name:
                raise HTTPException(status_code=400, detail="规则名称不能为空")
            record = repo().create_alert_rule(
                workspace_id=workspace_id,
                server_id=server_id,
                path_glob=path_glob,
                name=name,
                builtin=False,
                enabled=bool(payload.get("enabled", True)),
                **values,
            )
            created.append(_alert_rule_dict(record))
        return {"created": len(created), "rules": created}

    @router.post("/api/ops/alert-rules/reset")
    def reset_alert_rules(workspace_id: str) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        deleted = repo().delete_alert_rules(
            workspace_id=workspace_id, builtin=False
        )
        ensure_default_alert_rules(repo(), only_missing=True)
        rules = repo().list_alert_rules(
            enabled_only=False, workspace_id=workspace_id
        )
        return {
            "deleted": deleted,
            "rules": [_alert_rule_dict(item) for item in rules],
        }

    @router.delete("/api/ops/alert-rules/{rule_id}")
    def delete_alert_rule(rule_id: str) -> dict[str, Any]:
        record = repo().get_alert_rule(rule_id)
        if record is None:
            raise HTTPException(status_code=404, detail="规则不存在")
        if record.builtin:
            raise HTTPException(
                status_code=400, detail="内置规则只能停用，不能删除"
            )
        repo().delete_alert_rule(rule_id)
        return {"deleted": True, "rule_id": rule_id}

    @router.get("/api/ops/jobs")
    def list_jobs(
        workspace_id: str | None = None, limit: int = Query(default=30, ge=1, le=200)
    ) -> list[dict[str, Any]]:
        return [
            _job_dict(job)
            for job in repo().list_ops_jobs(workspace_id, limit=limit)
        ]

    @router.get("/api/ops/jobs/{job_id}")
    def get_job(job_id: str) -> dict[str, Any]:
        job = repo().get_ops_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="任务不存在")
        return _job_dict(job)

    @router.get("/api/ops/runs/{run_id}/artifacts")
    def run_artifacts(run_id: str) -> dict[str, Any]:
        """本次运行产生的备份、文件操作与变更，用于会话侧栏的回滚闭环。"""
        run = repo().get_run(run_id)
        if run is None:
            raise HTTPException(status_code=404, detail="运行不存在")
        session = repo().get_session(run.session_id)
        workspace_id = getattr(session, "workspace_id", None)
        if not workspace_id:
            return {"backups": [], "files": [], "changes": []}
        workspace_or_404(workspace_id)
        events = repo().list_events(run_id)
        approval_ids = [
            str(event.payload.get("approval_id") or "")
            for event in events
            if event.kind == "approval_required"
            and event.payload.get("approval_id")
        ]
        backups = repo().list_file_backups_by_run(
            workspace_id=workspace_id, run_id=run_id
        )
        files = repo().list_file_operations_by_approvals(approval_ids)
        steps = repo().list_change_steps_by_approvals(approval_ids)
        change_ids = list(dict.fromkeys(step.change_id for step in steps))
        changes = [
            change
            for change in (repo().get_change(change_id) for change_id in change_ids)
            if change is not None
        ]
        return {
            "backups": [
                {
                    "id": record.id,
                    "server_id": record.server_id,
                    "source_path": record.source_path,
                    "version": record.version,
                    "size_bytes": record.size_bytes,
                    "status": record.status,
                    "pinned": record.pinned,
                    "created_at": _iso(record.created_at),
                }
                for record in backups
            ],
            "files": [
                {
                    "id": record.id,
                    "server_id": record.server_id,
                    "path": record.path,
                    "operation": record.operation,
                    "status": record.status,
                    "backup_id": record.backup_id,
                    "created_at": _iso(record.created_at),
                }
                for record in files
            ],
            "changes": [
                {
                    "id": record.id,
                    "title": record.title,
                    "status": record.status,
                    "risk_level": record.risk_level,
                    "created_at": _iso(record.created_at),
                }
                for record in changes
            ],
        }

    @router.get("/api/ops/backups")
    def list_backups(
        workspace_id: str, server_id: str, path: str
    ) -> list[dict[str, Any]]:
        workspace_or_404(workspace_id)
        if server_id not in project_server_ids(repo(), workspace_id):
            raise HTTPException(status_code=403, detail="服务器不在项目范围")
        return [
            _backup_dict(record)
            for record in repo().list_file_backups(
                workspace_id=workspace_id,
                server_id=server_id,
                source_path=path,
            )
        ]

    @router.get("/api/ops/backups/cleanup-plan")
    def cleanup_plan(workspace_id: str, server_id: str, path: str) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        if server_id not in project_server_ids(repo(), workspace_id):
            raise HTTPException(status_code=403, detail="服务器不在项目范围")
        plan = BackupService(
            repo(), operational_settings_for(workspace_id), deps.get_secret_box()
        ).cleanup_plan(
            workspace_id=workspace_id,
            server_id=server_id,
            source_path=path,
        )
        return {"items": plan, "total_bytes": sum(item["size_bytes"] for item in plan)}

    @router.get("/api/ops/backups/{backup_id}")
    def get_backup(backup_id: str) -> dict[str, Any]:
        record = repo().get_file_backup(backup_id)
        if record is None:
            raise HTTPException(status_code=404, detail="备份不存在")
        return _backup_dict(record)

    @router.get("/api/ops/backups/{backup_id}/diff", response_class=PlainTextResponse)
    def backup_diff(backup_id: str) -> str:
        record = repo().get_file_backup(backup_id)
        if record is None:
            raise HTTPException(status_code=404, detail="备份不存在")
        try:
            return BackupService(
                repo(), operational_settings(), deps.get_secret_box()
            ).diff(
                workspace_id=record.workspace_id,
                server_id=record.server_id,
                backup_id=backup_id,
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/api/ops/backups/{backup_id}/pin")
    def pin_backup(
        backup_id: str, request: OpsBackupPinRequest
    ) -> dict[str, Any]:
        record = repo().get_file_backup(backup_id)
        if record is None:
            raise HTTPException(status_code=404, detail="备份不存在")
        workspace_or_404(record.workspace_id)
        repo().set_backup_pinned(backup_id, request.pinned)
        updated = repo().get_file_backup(backup_id)
        repo().record_audit(
            category="ops",
            action="backup.pin",
            outcome="succeeded",
            summary=f"{'Pin' if request.pinned else '取消 Pin'} 备份 {record.source_path} v{record.version}",
            resource_type="file_backup",
            resource_id=backup_id,
            metadata={
                "workspace_id": record.workspace_id,
                "server_id": record.server_id,
                "pinned": request.pinned,
            },
        )
        return _backup_dict(updated)

    @router.get("/api/ops/backup-rules")
    def list_backup_rules(workspace_id: str | None = None) -> list[dict[str, Any]]:
        if workspace_id:
            workspace_or_404(workspace_id)
        rules = repo().list_backup_rules(enabled_only=False)
        return [
            _backup_rule_dict(item)
            for item in rules
            if workspace_id is None
            or item.workspace_id is None
            or item.workspace_id == workspace_id
        ]

    @router.post("/api/ops/backup-rules", status_code=201)
    def create_backup_rule(request: OpsBackupRuleCreate) -> dict[str, Any]:
        values = request.model_dump()
        if values.get("workspace_id"):
            workspace_or_404(values["workspace_id"])
        if values.get("server_id") and not values.get("workspace_id"):
            raise HTTPException(status_code=400, detail="服务器级规则必须绑定项目")
        if values.get("path_glob") and not values.get("server_id"):
            raise HTTPException(status_code=400, detail="路径规则必须指定服务器")
        if values.get("server_id"):
            if values["server_id"] not in project_server_ids(
                repo(), values["workspace_id"]
            ):
                raise HTTPException(status_code=403, detail="服务器不在项目范围")
        pattern = str(values.get("name_pattern") or "")
        if "/" in pattern or "\\" in pattern:
            raise HTTPException(status_code=400, detail="备份命名模板不能包含路径分隔符")
        values["scope"] = _backup_rule_scope(values)
        record = repo().create_backup_rule(**values)
        return _backup_rule_dict(record)

    @router.patch("/api/ops/backup-rules/{rule_id}")
    def update_backup_rule(
        rule_id: str, request: OpsBackupRuleUpdate
    ) -> dict[str, Any]:
        record = repo().get_backup_rule(rule_id)
        if record is None:
            raise HTTPException(status_code=404, detail="规则不存在")
        updates = request.model_dump(exclude_unset=True)
        merged = {
            "workspace_id": record.workspace_id,
            "server_id": record.server_id,
            "path_glob": record.path_glob,
            "name_pattern": record.name_pattern,
        }
        merged.update(updates)
        if merged.get("server_id") and not merged.get("workspace_id"):
            raise HTTPException(status_code=400, detail="服务器级规则必须绑定项目")
        if merged.get("path_glob") and not merged.get("server_id"):
            raise HTTPException(status_code=400, detail="路径规则必须指定服务器")
        if merged.get("server_id"):
            if merged["server_id"] not in project_server_ids(
                repo(), str(merged["workspace_id"])
            ):
                raise HTTPException(status_code=403, detail="服务器不在项目范围")
        pattern = str(merged.get("name_pattern") or "")
        if "/" in pattern or "\\" in pattern:
            raise HTTPException(status_code=400, detail="备份命名模板不能包含路径分隔符")
        updates["scope"] = _backup_rule_scope(merged)
        updated = repo().update_backup_rule(rule_id, **updates)
        if updated is None:
            raise HTTPException(status_code=404, detail="规则不存在")
        return _backup_rule_dict(updated)

    @router.delete("/api/ops/backup-rules/{rule_id}")
    def delete_backup_rule(rule_id: str) -> dict[str, Any]:
        if not repo().delete_backup_rule(rule_id):
            raise HTTPException(status_code=404, detail="规则不存在")
        return {"deleted": True, "rule_id": rule_id}

    @router.post("/api/ops/actions")
    def request_ops_action(request: OpsActionRequest) -> dict[str, Any]:
        workspace = workspace_or_404(request.workspace_id)
        if request.server_id not in project_server_ids(repo(), workspace.id):
            raise HTTPException(status_code=403, detail="服务器不在项目范围")
        settings = operational_settings_for(workspace.id)
        tools = build_ops_tools(repo=repo())
        if request.action == "backup":
            path = (request.path or "").strip()
            if not path:
                raise HTTPException(status_code=400, detail="创建备份需要远程文件路径")
            tool_name = "file_backup_create"
            arguments = {
                "host": request.server_id,
                "path": path,
                "workspace_id": workspace.id,
            }
            summary = f"创建备份 {request.server_id}:{path}"
            resource_id = path
        elif request.action in {"restore", "delete"}:
            backup = repo().get_file_backup(request.backup_id or "")
            if (
                backup is None
                or backup.workspace_id != workspace.id
                or backup.server_id != request.server_id
            ):
                raise HTTPException(status_code=404, detail="备份不存在或不属于该项目")
            if request.action == "restore" and backup.status != "verified":
                raise HTTPException(
                    status_code=400,
                    detail=f"备份状态不可恢复：{backup.status}",
                )
            if request.action == "delete" and backup.pinned:
                raise HTTPException(status_code=400, detail="备份已 pin，不能删除")
            tool_name = (
                "file_backup_restore"
                if request.action == "restore"
                else "file_backup_delete"
            )
            arguments = {
                "host": request.server_id,
                "backup_id": backup.id,
                "workspace_id": workspace.id,
            }
            verb = "恢复" if request.action == "restore" else "删除"
            summary = (
                f"{verb} {request.server_id}:{backup.source_path} "
                f"的备份 v{backup.version}"
            )
            resource_id = backup.id
        else:
            path = (request.path or "").strip()
            if not path:
                raise HTTPException(status_code=400, detail="清理需要远程文件路径")
            plan = BackupService(
                repo(), settings, deps.get_secret_box()
            ).cleanup_plan(
                workspace_id=workspace.id,
                server_id=request.server_id,
                source_path=path,
            )
            if not plan:
                raise HTTPException(
                    status_code=400, detail="当前没有可清理的备份版本"
                )
            tool_name = "file_backup_cleanup"
            arguments = {
                "host": request.server_id,
                "path": path,
                "workspace_id": workspace.id,
            }
            versions = "、".join(f"v{item['version']}" for item in plan)
            summary = (
                f"清理 {request.server_id}:{path} 的 {len(plan)} 个"
                f"备份版本（{versions}）"
            )
            resource_id = path
        tool = tools.get(tool_name)
        if tool is None:
            raise HTTPException(status_code=500, detail="运维工具未注册")
        problems = validate_arguments(tool, arguments, settings)
        if problems:
            raise HTTPException(
                status_code=400,
                detail="参数校验失败：" + "；".join(problems),
            )
        decision = evaluate_tool_call(
            tool,
            arguments,
            permission_mode="always_ask",
            settings=settings,
            unattended=False,
        )
        if decision.effect == "deny":
            raise HTTPException(status_code=403, detail=decision.reason)
        try:
            approval = request_manual_action(
                repo(),
                settings,
                tool=tool,
                arguments=arguments,
                summary=summary,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        repo().record_audit(
            category="execution",
            action=f"ops.backup.{request.action}.requested",
            outcome="requested",
            severity="warning",
            summary=summary,
            resource_type="file_backup",
            resource_id=str(resource_id)[:128],
            metadata={
                "workspace_id": workspace.id,
                "server_id": request.server_id,
                "tool": tool_name,
                "arguments": arguments,
                "gate": decision.as_event(),
            },
        )
        return {
            "approval": _approval_dict(approval),
            "tool": tool_name,
            "arguments": arguments,
            "summary": approval.summary,
        }

    @router.post("/api/ops/actions/{approval_id}/execute")
    def execute_ops_action(approval_id: str) -> dict[str, Any]:
        approval = repo().get_approval(approval_id)
        if approval is None:
            raise HTTPException(status_code=404, detail="审批不存在")
        if approval.tool_name not in MANUAL_ACTION_TOOLS:
            raise HTTPException(status_code=400, detail="该审批不是运维备份操作")
        arguments = dict(approval.arguments or {})
        workspace_id = str(arguments.get("workspace_id") or "")
        server_id = str(arguments.get("host") or "")
        workspace = workspace_or_404(workspace_id)
        if server_id not in project_server_ids(repo(), workspace.id):
            raise HTTPException(status_code=403, detail="服务器不在项目范围")
        if approval.status == "pending":
            raise HTTPException(status_code=409, detail="操作尚未确认")
        settings = operational_settings_for(workspace.id)
        tool = build_ops_tools(repo=repo()).get(approval.tool_name)
        if tool is None:
            raise HTTPException(status_code=500, detail="运维工具未注册")
        try:
            result = execute_manual_action(
                repo(),
                settings,
                approval_id=approval.id,
                tool=tool,
            )
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        repo().record_audit(
            category="execution",
            action="ops.backup.execute",
            outcome="succeeded" if result.ok else "failed",
            severity="warning",
            summary=approval.summary,
            resource_type="file_backup",
            resource_id=str(
                arguments.get("backup_id") or arguments.get("path") or ""
            )[:128],
            metadata={
                "workspace_id": workspace.id,
                "server_id": server_id,
                "tool": approval.tool_name,
                "approval_id": approval.id,
                "ok": result.ok,
                "result": result.content[:1000],
            },
        )
        return {
            "ok": result.ok,
            "content": result.content,
            "approval": _approval_dict(repo().get_approval(approval.id)),
        }

    # ---------- 巡检规则 ----------

    @router.get("/api/ops/check-rules")
    def list_check_rules(workspace_id: str | None = None) -> list[dict[str, Any]]:
        if workspace_id:
            workspace_or_404(workspace_id)
        ensure_default_check_rules(repo())
        return [
            _check_rule_dict(item)
            for item in repo().list_check_rules(
                enabled_only=False, workspace_id=workspace_id
            )
        ]

    @router.get("/api/ops/check-rules/export")
    def export_check_rules(workspace_id: str | None = None) -> dict[str, Any]:
        if workspace_id:
            workspace_or_404(workspace_id)
        ensure_default_check_rules(repo())
        rules = repo().list_check_rules(
            enabled_only=False, workspace_id=workspace_id
        )
        return {
            "rules": [
                {
                    "name": item.name,
                    "category": item.category,
                    "severity": item.severity,
                    "check_type": item.check_type,
                    "params": item.params,
                    "description": item.description,
                    "remediation": item.remediation,
                    "enabled": item.enabled,
                    "heavy": item.heavy,
                    "workspace_id": item.workspace_id,
                    "server_id": item.server_id,
                }
                for item in rules
            ]
        }

    @router.post("/api/ops/check-rules/import")
    def import_check_rules(request: OpsCheckRuleImport) -> dict[str, Any]:
        if request.workspace_id:
            workspace_or_404(request.workspace_id)
        if request.replace:
            repo().delete_check_rules(
                workspace_id=request.workspace_id, builtin=False
            )
        created: list[dict[str, Any]] = []
        for item in request.rules:
            payload = item.model_dump()
            workspace_id = payload.get("workspace_id") or request.workspace_id
            server_id = payload.get("server_id")
            ensure_check_scope(workspace_id, server_id)
            values = _validate_check_rule(payload)
            record = repo().create_check_rule(
                workspace_id=workspace_id,
                server_id=server_id,
                builtin=False,
                enabled=bool(payload.get("enabled", True)),
                heavy=bool(payload.get("heavy", False)),
                **values,
            )
            created.append(_check_rule_dict(record))
        return {"created": len(created), "rules": created}

    @router.post("/api/ops/check-rules/reset")
    def reset_check_rules(workspace_id: str) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        deleted = repo().delete_check_rules(
            workspace_id=workspace_id, builtin=False
        )
        ensure_default_check_rules(repo())
        for rule in DEFAULT_CHECK_RULES:
            repo().update_check_rule(
                rule["id"], enabled=rule["enabled"], heavy=rule["heavy"]
            )
        rules = repo().list_check_rules(
            enabled_only=False, workspace_id=workspace_id
        )
        return {
            "deleted": deleted,
            "rules": [_check_rule_dict(item) for item in rules],
        }

    @router.post("/api/ops/check-rules", status_code=201)
    def create_check_rule(request: OpsCheckRuleCreate) -> dict[str, Any]:
        if request.workspace_id:
            workspace_or_404(request.workspace_id)
        ensure_check_scope(request.workspace_id, request.server_id)
        values = _validate_check_rule(request.model_dump())
        record = repo().create_check_rule(
            workspace_id=request.workspace_id,
            server_id=request.server_id,
            builtin=False,
            enabled=request.enabled,
            heavy=request.heavy,
            **values,
        )
        return _check_rule_dict(record)

    @router.patch("/api/ops/check-rules/{rule_id}")
    def update_check_rule(
        rule_id: str, request: OpsCheckRuleUpdate
    ) -> dict[str, Any]:
        record = repo().get_check_rule(rule_id)
        if record is None:
            raise HTTPException(status_code=404, detail="规则不存在")
        updates = request.model_dump(exclude_unset=True)
        if record.builtin and (
            "check_type" in updates or "category" in updates
        ):
            raise HTTPException(
                status_code=400, detail="内置规则不能修改检查类型或分类"
            )
        merged = {
            "name": record.name,
            "category": record.category,
            "severity": record.severity,
            "check_type": record.check_type,
            "params": record.params,
            "description": record.description,
            "remediation": record.remediation,
        }
        merged.update(updates)
        server_id = updates.get("server_id", record.server_id)
        ensure_check_scope(record.workspace_id, server_id)
        values = _validate_check_rule(merged)
        fields: dict[str, Any] = dict(values)
        if "server_id" in updates:
            fields["server_id"] = updates["server_id"]
        if "enabled" in updates:
            fields["enabled"] = bool(updates["enabled"])
        if "heavy" in updates:
            fields["heavy"] = bool(updates["heavy"])
        updated = repo().update_check_rule(rule_id, **fields)
        if updated is None:
            raise HTTPException(status_code=404, detail="规则不存在")
        return _check_rule_dict(updated)

    @router.delete("/api/ops/check-rules/{rule_id}")
    def delete_check_rule(rule_id: str) -> dict[str, Any]:
        record = repo().get_check_rule(rule_id)
        if record is None:
            raise HTTPException(status_code=404, detail="规则不存在")
        if record.builtin:
            raise HTTPException(
                status_code=400, detail="内置规则只能停用，不能删除"
            )
        repo().delete_check_rule(rule_id)
        return {"deleted": True, "rule_id": rule_id}

    # ---------- 巡检执行与隐患 ----------

    @router.post("/api/ops/projects/{workspace_id}/check-scan")
    def scan_checks(
        workspace_id: str, request: OpsCheckScanRequest
    ) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        for job in repo().list_ops_jobs(workspace_id, limit=20):
            if job.job_type == "check_scan" and job.status in {
                "queued",
                "running",
            }:
                return _job_dict(job)
        try:
            job = enqueue_check_scan(
                repo(),
                workspace_id=workspace_id,
                server_ids=request.servers or None,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return _job_dict(job)

    @router.get("/api/ops/projects/{workspace_id}/findings")
    def list_findings(
        workspace_id: str,
        server_id: str | None = None,
        status: str | None = None,
        severity: str | None = None,
        category: str | None = None,
        limit: int = Query(default=500, ge=1, le=2000),
    ) -> list[dict[str, Any]]:
        workspace_or_404(workspace_id)
        if status and status not in {
            "active",
            "open",
            "acknowledged",
            "investigating",
            "resolved",
            "suppressed",
        }:
            raise HTTPException(status_code=400, detail="不支持的隐患状态")
        if severity and severity not in CHECK_SEVERITIES:
            raise HTTPException(status_code=400, detail="不支持的级别")
        if category and category not in CHECK_CATEGORIES:
            raise HTTPException(status_code=400, detail="不支持的分类")
        return [
            _finding_dict(item)
            for item in repo().list_findings(
                workspace_id=workspace_id,
                server_id=server_id,
                status=status,
                severity=severity,
                category=category,
                limit=limit,
            )
        ]

    @router.get("/api/ops/projects/{workspace_id}/check-coverage")
    def check_coverage(workspace_id: str) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        ensure_default_check_rules(repo())
        servers = project_server_ids(repo(), workspace_id)
        rules = repo().list_check_rules(
            enabled_only=False, workspace_id=workspace_id
        )
        latest = repo().latest_check_results(workspace_id=workspace_id)
        by_rule: dict[str, dict[str, Any]] = {}
        last_checked: Any = None
        for row in latest:
            bucket = by_rule.setdefault(
                row.rule_id,
                {
                    "pass": 0,
                    "fail": 0,
                    "error": 0,
                    "skipped": 0,
                    "servers": set(),
                },
            )
            bucket[row.status] = bucket.get(row.status, 0) + 1
            bucket["servers"].add(row.server_id)
            if last_checked is None or row.checked_at > last_checked:
                last_checked = row.checked_at
        items: list[dict[str, Any]] = []
        for rule in rules:
            bucket = by_rule.get(rule.id, {})
            items.append(
                {
                    "rule_id": rule.id,
                    "name": rule.name,
                    "category": rule.category,
                    "category_title": CHECK_CATEGORIES.get(
                        rule.category, rule.category
                    ),
                    "severity": rule.severity,
                    "enabled": rule.enabled,
                    "builtin": rule.builtin,
                    "heavy": rule.heavy,
                    "servers_checked": len(bucket.get("servers", set())),
                    "pass": bucket.get("pass", 0),
                    "fail": bucket.get("fail", 0),
                    "error": bucket.get("error", 0),
                    "skipped": bucket.get("skipped", 0),
                }
            )
        return {
            "servers": servers,
            "rules": items,
            "last_checked_at": _iso(last_checked),
            "summary": {
                "servers": len(servers),
                "rules": len(rules),
                "enabled_rules": sum(1 for item in rules if item.enabled),
                "findings": repo().count_findings(workspace_id=workspace_id),
            },
        }

    @router.get("/api/ops/findings/{finding_id}")
    def get_finding(finding_id: str) -> dict[str, Any]:
        record = repo().get_finding(finding_id)
        if record is None:
            raise HTTPException(status_code=404, detail="隐患不存在")
        results = repo().list_check_results(
            workspace_id=record.workspace_id,
            server_id=record.server_id,
            rule_id=record.rule_id,
            limit=20,
        )
        return {
            "finding": _finding_dict(record),
            "results": [_check_result_dict(item) for item in results],
        }

    @router.post("/api/ops/findings/{finding_id}/workflow")
    def update_finding_workflow(
        finding_id: str, request: OpsFindingWorkflowRequest
    ) -> dict[str, Any]:
        record = repo().get_finding(finding_id)
        if record is None:
            raise HTTPException(status_code=404, detail="隐患不存在")
        now = datetime.now(timezone.utc)
        fields: dict[str, Any] = {"status": request.state}
        if request.state == "resolved":
            fields["resolved_at"] = now
        elif request.state in {"open", "acknowledged", "investigating"}:
            fields["resolved_at"] = None
        updated = repo().update_finding(record.id, **fields)
        if updated is None:
            raise HTTPException(status_code=404, detail="隐患不存在")
        return _finding_dict(updated)

    @router.post("/api/ops/findings/{finding_id}/exception", status_code=201)
    def create_finding_exception(
        finding_id: str, request: OpsFindingExceptionRequest
    ) -> dict[str, Any]:
        record = repo().get_finding(finding_id)
        if record is None:
            raise HTTPException(status_code=404, detail="隐患不存在")
        now = datetime.now(timezone.utc)
        if request.expires_at is not None and request.expires_at <= now:
            raise HTTPException(status_code=400, detail="例外过期时间必须晚于当前时间")
        exception = repo().upsert_finding_exception(
            workspace_id=record.workspace_id,
            server_id=record.server_id,
            rule_id=record.rule_id,
            fingerprint=record.fingerprint,
            reason=request.reason.strip(),
            created_by="local-user",
            expires_at=request.expires_at,
        )
        updated = repo().update_finding(
            record.id, status="suppressed", resolved_at=now
        )
        return {
            "exception": {
                "id": exception.id,
                "workspace_id": exception.workspace_id,
                "server_id": exception.server_id,
                "rule_id": exception.rule_id,
                "fingerprint": exception.fingerprint,
                "reason": exception.reason,
                "created_by": exception.created_by,
                "expires_at": _iso(exception.expires_at),
                "created_at": _iso(exception.created_at),
            },
            "finding": _finding_dict(updated) if updated is not None else None,
        }

    @router.get("/api/ops/finding-exceptions")
    def list_finding_exceptions(
        workspace_id: str, server_id: str | None = None
    ) -> list[dict[str, Any]]:
        workspace_or_404(workspace_id)
        return [
            {
                "id": item.id,
                "workspace_id": item.workspace_id,
                "server_id": item.server_id,
                "rule_id": item.rule_id,
                "fingerprint": item.fingerprint,
                "reason": item.reason,
                "created_by": item.created_by,
                "expires_at": _iso(item.expires_at),
                "created_at": _iso(item.created_at),
            }
            for item in repo().list_finding_exceptions(
                workspace_id=workspace_id, server_id=server_id
            )
        ]

    @router.delete("/api/ops/finding-exceptions/{exception_id}")
    def delete_finding_exception(exception_id: str) -> dict[str, Any]:
        exception = repo().get_finding_exception_by_id(exception_id)
        if exception is None:
            raise HTTPException(status_code=404, detail="例外不存在")
        repo().delete_finding_exception(exception_id)
        finding = repo().get_finding_by_key(
            workspace_id=exception.workspace_id,
            server_id=exception.server_id,
            rule_id=exception.rule_id,
            fingerprint=exception.fingerprint,
        )
        if finding is not None and finding.status == "suppressed":
            repo().update_finding(finding.id, status="open", resolved_at=None)
        return {"deleted": True, "exception_id": exception_id}

    @router.get("/api/ops/projects/{workspace_id}/reports")
    def get_report(
        workspace_id: str,
        period: str = Query(default="daily"),
        timezone_name: str = Query(default="UTC", alias="timezone"),
    ) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        if period not in REPORT_PERIODS:
            raise HTTPException(status_code=400, detail="周期只能是 daily/weekly/monthly")
        settings = operational_settings()
        return build_report(
            repo(),
            workspace_id=workspace_id,
            period=period,
            timezone_name=timezone_name,
            sample_interval_seconds=getattr(
                settings, "monitoring_interval_seconds", 60
            ),
        )

    @router.get("/api/ops/projects/{workspace_id}/reports/export")
    def export_report(
        workspace_id: str,
        period: str = Query(default="daily"),
        fmt: str = Query(default="markdown", alias="format"),
        timezone_name: str = Query(default="UTC", alias="timezone"),
    ) -> PlainTextResponse:
        workspace_or_404(workspace_id)
        if period not in REPORT_PERIODS:
            raise HTTPException(status_code=400, detail="周期只能是 daily/weekly/monthly")
        if fmt not in {"markdown", "csv"}:
            raise HTTPException(status_code=400, detail="格式只能是 markdown/csv")
        settings = operational_settings()
        report = build_report(
            repo(),
            workspace_id=workspace_id,
            period=period,
            timezone_name=timezone_name,
            sample_interval_seconds=getattr(
                settings, "monitoring_interval_seconds", 60
            ),
        )
        if fmt == "csv":
            return PlainTextResponse(
                render_csv(report),
                media_type="text/csv; charset=utf-8",
                headers={
                    "Content-Disposition": (
                        f'attachment; filename="ops-report-{period}.csv"'
                    )
                },
            )
        return PlainTextResponse(
            render_markdown(report),
            media_type="text/markdown; charset=utf-8",
            headers={
                "Content-Disposition": (
                    f'attachment; filename="ops-report-{period}.md"'
                )
            },
        )

    @router.get("/api/ops/projects/{workspace_id}/capacity")
    def get_capacity(
        workspace_id: str,
        metric: str = Query(default="disk.percent"),
        days: int = Query(default=30, ge=1, le=365),
        threshold: float | None = Query(default=None),
    ) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        settings = operational_settings()
        return build_capacity(
            repo(),
            workspace_id=workspace_id,
            metric=metric,
            days=days,
            threshold=threshold,
            sample_interval_seconds=getattr(
                settings, "monitoring_interval_seconds", 60
            ),
        )

    @router.get("/api/ops/projects/{workspace_id}/capacity/export")
    def export_capacity(
        workspace_id: str,
        metric: str = Query(default="disk.percent"),
        days: int = Query(default=30, ge=1, le=365),
        threshold: float | None = Query(default=None),
    ) -> PlainTextResponse:
        workspace_or_404(workspace_id)
        settings = operational_settings()
        payload = build_capacity(
            repo(),
            workspace_id=workspace_id,
            metric=metric,
            days=days,
            threshold=threshold,
            sample_interval_seconds=getattr(
                settings, "monitoring_interval_seconds", 60
            ),
        )
        return PlainTextResponse(
            capacity_render_markdown(payload),
            media_type="text/markdown; charset=utf-8",
            headers={
                "Content-Disposition": (
                    f'attachment; filename="ops-capacity-{metric}.md"'
                )
            },
        )

    # ---------- Agent 接入（常驻被控端） ----------

    def _agent_or_404(endpoint_id: str) -> Any:
        try:
            return get_agent_endpoint(repo(), endpoint_id)
        except AgentTransportError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    def _agent_audit(record: Any, action: str, summary: str) -> None:
        repo().record_audit(
            category="ops",
            action=f"agent_endpoint.{action}",
            outcome="succeeded",
            severity="info",
            summary=summary,
            resource_type="agent_endpoint",
            resource_id=record.id,
            metadata={
                "workspace_id": record.workspace_id,
                "server_alias": record.server_alias,
                "status": record.status,
            },
        )

    @router.get("/api/ops/agent-endpoints")
    def list_agent_endpoint_records(
        workspace_id: str | None = Query(default=None)
    ) -> list[dict[str, Any]]:
        if workspace_id:
            workspace_or_404(workspace_id)
        try:
            records = list_agent_endpoints(repo(), workspace_id=workspace_id)
        except AgentTransportError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return [_agent_endpoint_dict(item) for item in records]

    @router.post("/api/ops/agent-endpoints", status_code=201)
    def create_agent_endpoint_record(
        request: OpsAgentEndpointCreate,
    ) -> dict[str, Any]:
        workspace_or_404(request.workspace_id)
        try:
            record, enrollment_token = create_agent_endpoint(
                repo(),
                workspace_id=request.workspace_id,
                name=request.name,
                server_alias=request.server_alias,
                enrollment_ttl_hours=request.enrollment_ttl_hours,
            )
        except AgentTransportError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _agent_audit(
            record,
            "create",
            f"创建 Agent 端点「{record.name}」（{record.server_alias}）",
        )
        payload = _agent_endpoint_dict(record)
        payload["enrollment_token"] = enrollment_token
        return payload

    @router.get("/api/ops/agent-endpoints/{endpoint_id}")
    def get_agent_endpoint_record(endpoint_id: str) -> dict[str, Any]:
        return _agent_endpoint_dict(_agent_or_404(endpoint_id))

    @router.patch("/api/ops/agent-endpoints/{endpoint_id}")
    def update_agent_endpoint_record(
        endpoint_id: str, request: OpsAgentEndpointUpdate
    ) -> dict[str, Any]:
        _agent_or_404(endpoint_id)
        try:
            record = update_agent_endpoint(
                repo(),
                endpoint_id,
                name=request.name,
                enabled=request.enabled,
            )
        except AgentTransportError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _agent_audit(record, "update", f"更新 Agent 端点「{record.name}」")
        return _agent_endpoint_dict(record)

    @router.post("/api/ops/agent-endpoints/{endpoint_id}/rotate")
    def rotate_agent_endpoint_record(
        endpoint_id: str, request: OpsAgentRotateRequest
    ) -> dict[str, Any]:
        _agent_or_404(endpoint_id)
        try:
            record, enrollment_token = rotate_agent_endpoint(
                repo(),
                endpoint_id,
                enrollment_ttl_hours=request.enrollment_ttl_hours,
            )
        except AgentTransportError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _agent_audit(
            record, "rotate", f"重新签发 Agent 端点「{record.name}」注册令牌"
        )
        payload = _agent_endpoint_dict(record)
        payload["enrollment_token"] = enrollment_token
        return payload

    @router.delete("/api/ops/agent-endpoints/{endpoint_id}")
    def delete_agent_endpoint_record(endpoint_id: str) -> dict[str, Any]:
        record = _agent_or_404(endpoint_id)
        if not delete_agent_endpoint(repo(), endpoint_id):
            raise HTTPException(status_code=404, detail="Agent 端点不存在")
        _agent_audit(
            record, "delete", f"删除 Agent 端点「{record.name}」"
        )
        return {"id": endpoint_id, "deleted": True}

    @router.get("/api/ops/agent-endpoints/{endpoint_id}/jobs")
    def list_agent_endpoint_jobs(
        endpoint_id: str,
        status: str | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=500),
    ) -> list[dict[str, Any]]:
        _agent_or_404(endpoint_id)
        return [
            _agent_job_dict(item)
            for item in list_agent_jobs(
                repo(), endpoint_id=endpoint_id, status=status, limit=limit
            )
        ]

    return router
