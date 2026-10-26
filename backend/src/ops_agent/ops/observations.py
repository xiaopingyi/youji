"""把一次只读采集写成批次、证据与当前事实。"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from ops_agent.ops.collectors import (
    CATEGORY_TTL,
    CollectorResult,
    evidence_expiry,
    evidence_hash,
)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def ingest_scan(
    repo: Any,
    *,
    workspace_id: str,
    server_id: str,
    results: list[CollectorResult],
    mode: str,
) -> str:
    batch = repo.create_observation_batch(
        workspace_id=workspace_id,
        resource_id=server_id,
        mode=mode,
        planned=len(results),
    )
    observations: list[dict[str, Any]] = []
    succeeded = 0
    failed = 0
    skipped = 0
    coverage: dict[str, Any] = {"collectors": {}}
    for result in results:
        observed_at = _now()
        coverage["collectors"][result.collector_id] = {
            "status": result.status,
            "truncated": result.truncated,
            "error": result.error,
            **dict(result.coverage or {}),
        }
        if result.status == "success":
            succeeded += 1
        elif result.status == "failed":
            failed += 1
        else:
            skipped += 1
        evidence_id = None
        if result.evidence or result.error:
            evidence = repo.add_evidence(
                workspace_id=workspace_id,
                resource_id=server_id,
                batch_id=batch.id,
                collector_id=result.collector_id,
                content_redacted=result.evidence or f"[collector error] {result.error or ''}",
                size_bytes=len((result.evidence or "").encode("utf-8")),
                truncated=result.truncated,
                exit_code=result.exit_code,
                content_hash=evidence_hash(result.evidence or ""),
                observed_at=observed_at,
                expires_at=observed_at + CATEGORY_TTL.get(result.collector_id, CATEGORY_TTL["services"]),
            )
            evidence_id = evidence.id
        if result.status not in {"success", "partial"}:
            continue
        for fact in result.facts:
            observations.append(
                {
                    "category": fact.category,
                    "fact_key": fact.key,
                    "value": fact.value,
                    "unit": fact.unit,
                    "origin": "observed",
                    "collector_id": result.collector_id,
                    "collector_version": "1",
                    "observed_at": observed_at,
                    "expires_at": evidence_expiry(fact.category),
                    "evidence_id": evidence_id,
                    "collection_status": result.status,
                    "coverage": dict(result.coverage or {}),
                }
            )
    if observations:
        repo.add_observations(
            batch_id=batch.id,
            workspace_id=workspace_id,
            resource_id=server_id,
            observations=observations,
        )
    status = "succeeded"
    if failed and not observations:
        status = "failed"
    elif failed or skipped:
        status = "partial"
    repo.finish_observation_batch(
        batch.id,
        status=status,
        succeeded=succeeded,
        failed=failed,
        skipped=skipped,
        coverage=coverage,
        error=None,
    )
    repo.append_ops_event(
        "observation.batch_committed",
        {
            "batch_id": batch.id,
            "workspace_id": workspace_id,
            "server_id": server_id,
            "status": status,
            "coverage": coverage,
        },
    )
    return batch.id


def facts_by_category(repo: Any, workspace_id: str, server_id: str) -> dict[str, list[Any]]:
    grouped: dict[str, list[Any]] = {}
    for fact in repo.list_facts(workspace_id, server_id):
        grouped.setdefault(fact.category, []).append(fact)
    return grouped
