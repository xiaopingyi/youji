"""审计日志查询与导出。"""

from __future__ import annotations

import csv
import io
import json
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Response

from ops_agent.api_deps import ApiDeps
from ops_agent.api_views import _audit_dict


def _parse_datetime(value: str | None, label: str) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"{label}时间格式无效") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def build_audit_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["audit"])

    def fetch(
        repo: Any,
        *,
        category: str | None = None,
        action: str | None = None,
        outcome: str | None = None,
        actor_id: str | None = None,
        device_id: str | None = None,
        session_id: str | None = None,
        run_id: str | None = None,
        resource_type: str | None = None,
        resource_id: str | None = None,
        query: str | None = None,
        start: str | None = None,
        end: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[Any], int]:
        return repo.list_audit_logs(
            category=category or None,
            action=action or None,
            outcome=outcome or None,
            actor_id=actor_id or None,
            device_id=device_id or None,
            session_id=session_id or None,
            run_id=run_id or None,
            resource_type=resource_type or None,
            resource_id=resource_id or None,
            query=query or None,
            start=_parse_datetime(start, "开始"),
            end=_parse_datetime(end, "结束"),
            limit=limit,
            offset=offset,
        )

    @router.get("/api/audit-logs")
    def list_audit_logs(
        category: str | None = None,
        action: str | None = None,
        outcome: str | None = None,
        actor_id: str | None = None,
        device_id: str | None = None,
        session_id: str | None = None,
        run_id: str | None = None,
        resource_type: str | None = None,
        resource_id: str | None = None,
        q: str | None = None,
        start: str | None = None,
        end: str | None = None,
        page: int = Query(default=1, ge=1),
        limit: int = Query(default=50, ge=1, le=200),
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        rows, total = fetch(
            repo,
            category=category,
            action=action,
            outcome=outcome,
            actor_id=actor_id,
            device_id=device_id,
            session_id=session_id,
            run_id=run_id,
            resource_type=resource_type,
            resource_id=resource_id,
            query=q,
            start=start,
            end=end,
            limit=limit,
            offset=(page - 1) * limit,
        )
        return {
            "items": [_audit_dict(item) for item in rows],
            "total": total,
            "page": page,
            "limit": limit,
        }

    @router.get("/api/audit-logs/export")
    def export_audit_logs(
        format: str = Query(default="jsonl", pattern="^(jsonl|csv)$"),
        category: str | None = None,
        action: str | None = None,
        outcome: str | None = None,
        actor_id: str | None = None,
        device_id: str | None = None,
        session_id: str | None = None,
        run_id: str | None = None,
        resource_type: str | None = None,
        resource_id: str | None = None,
        q: str | None = None,
        start: str | None = None,
        end: str | None = None,
        repo: Any = Depends(deps.get_repo),
    ) -> Response:
        rows, total = fetch(
            repo,
            category=category,
            action=action,
            outcome=outcome,
            actor_id=actor_id,
            device_id=device_id,
            session_id=session_id,
            run_id=run_id,
            resource_type=resource_type,
            resource_id=resource_id,
            query=q,
            start=start,
            end=end,
            limit=10000,
            offset=0,
        )
        items = [_audit_dict(item) for item in rows]
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        if format == "csv":
            buffer = io.StringIO()
            writer = csv.writer(buffer)
            writer.writerow(
                [
                    "id",
                    "occurred_at",
                    "actor",
                    "device",
                    "category",
                    "action",
                    "outcome",
                    "severity",
                    "resource_type",
                    "resource_id",
                    "session_id",
                    "run_id",
                    "summary",
                    "metadata",
                ]
            )
            for item in items:
                writer.writerow(
                    [
                        item["id"],
                        item["occurred_at"],
                        item["actor_id"],
                        item["device_id"],
                        item["category"],
                        item["action"],
                        item["outcome"],
                        item["severity"],
                        item["resource_type"],
                        item["resource_id"],
                        item["session_id"],
                        item["run_id"],
                        item["summary"],
                        json.dumps(item["metadata"], ensure_ascii=False),
                    ]
                )
            content = "\ufeff" + buffer.getvalue()
            media_type = "text/csv; charset=utf-8"
            suffix = "csv"
        else:
            content = "\n".join(
                json.dumps(item, ensure_ascii=False) for item in items
            )
            if content:
                content += "\n"
            media_type = "application/x-ndjson; charset=utf-8"
            suffix = "jsonl"
        repo.record_audit(
            category="data_access",
            action="audit.exported",
            outcome="succeeded",
            summary=f"导出审计日志（{format}，{len(items)} 条）",
            resource_type="audit_log",
            metadata={
                "format": format,
                "count": len(items),
                "total_matched": total,
                "truncated": total > len(items),
            },
        )
        filename = f"audit-{stamp}.{suffix}"
        return Response(
            content=content,
            media_type=media_type,
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    @router.get("/api/audit-logs/{audit_id}")
    def get_audit_log(
        audit_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        record = repo.get_audit_log(audit_id)
        if record is None:
            raise HTTPException(status_code=404, detail="审计记录不存在")
        return _audit_dict(record)

    return router
