"""配置计划查询与安全填密接口。"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException

from core.secret_store import SecretBox
from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import ConfigPlanSecretsRequest
from ops_agent.config_plan_service import (
    ConfigPlanError,
    ConfigPlanNotFound,
    ConfigPlanService,
)
from ops_agent.settings_service import SettingsService


def build_config_plans_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["config-plans"])

    def service(repo: Any) -> ConfigPlanService:
        return ConfigPlanService(
            repo,
            SettingsService(repo, SecretBox()),
            SecretBox(),
        )

    @router.get("/api/config-plans")
    def list_config_plans(
        limit: int = 50, repo: Any = Depends(deps.get_repo)
    ) -> list[dict[str, Any]]:
        return service(repo).list_plans(limit)

    @router.get("/api/config-plans/{plan_id}")
    def get_config_plan(
        plan_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        try:
            return service(repo).get_plan(plan_id)
        except ConfigPlanNotFound as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @router.post("/api/config-plans/{plan_id}/secrets")
    def save_config_plan_secrets(
        plan_id: str,
        request: ConfigPlanSecretsRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        try:
            saved = service(repo).save_secrets(plan_id, request.secrets)
        except ConfigPlanNotFound as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ConfigPlanError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True, "saved": saved}

    return router
