"""动态口令凭据、取码与备份导入导出。"""

from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response

from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    OtpBackupExportRequest,
    OtpBackupImportRequest,
    OtpCredentialCreateRequest,
    OtpCredentialUpdateRequest,
    OtpImportRequest,
)
from ops_agent.otp import OtpError, OtpService


def build_otp_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["otp"])

    def service() -> OtpService:
        return OtpService(deps.get_repo(), deps.get_secret_box())

    def run(action: Any) -> Any:
        try:
            return action()
        except OtpError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/api/settings/otp-credentials")
    def list_otp_credentials(
        response: Response,
        include_code: bool = False,
        otp_service: OtpService = Depends(service),
    ) -> list[dict[str, Any]]:
        response.headers["Cache-Control"] = "no-store"
        return run(lambda: otp_service.list_credentials(include_code=include_code))

    @router.post("/api/settings/otp-credentials", status_code=201)
    def create_otp_credential(
        request: OtpCredentialCreateRequest,
        otp_service: OtpService = Depends(service),
    ) -> dict[str, Any]:
        return run(lambda: otp_service.create(request.model_dump()))

    @router.post("/api/settings/otp-credentials/import")
    def import_otp_credentials(
        request: OtpImportRequest,
        otp_service: OtpService = Depends(service),
    ) -> dict[str, Any]:
        return run(lambda: otp_service.import_uris(request.uris))

    @router.post("/api/settings/otp-credentials/import-backup")
    def import_otp_backup(
        request: OtpBackupImportRequest,
        otp_service: OtpService = Depends(service),
    ) -> dict[str, Any]:
        return run(
            lambda: otp_service.import_backup(request.data, request.password)
        )

    @router.post("/api/settings/otp-credentials/export-backup")
    def export_otp_backup(
        request: OtpBackupExportRequest,
        otp_service: OtpService = Depends(service),
    ) -> Response:
        payload = run(lambda: otp_service.export_backup(request.password))
        return Response(
            content=json.dumps(payload, ensure_ascii=False, indent=2),
            media_type="application/json; charset=utf-8",
            headers={
                "Content-Disposition": (
                    'attachment; filename="ops-agent-otp-backup.json"'
                ),
                "Cache-Control": "no-store",
            },
        )

    @router.get("/api/settings/otp-credentials/{credential_id}/code")
    def get_otp_code(
        credential_id: str,
        response: Response,
        otp_service: OtpService = Depends(service),
    ) -> dict[str, Any]:
        response.headers["Cache-Control"] = "no-store"
        return run(lambda: otp_service.get_code(credential_id))

    @router.get("/api/settings/otp-credentials/{credential_id}/uri")
    def export_otp_uri(
        credential_id: str,
        repo: Any = Depends(deps.get_repo),
        otp_service: OtpService = Depends(service),
    ) -> dict[str, Any]:
        uri = run(lambda: otp_service.export_uri(credential_id))
        repo.record_audit(
            category="data_access",
            action="otp.exported",
            outcome="succeeded",
            summary="导出单条动态口令 URI",
            resource_type="otp_credential",
            resource_id=credential_id,
            metadata={"format": "otpauth"},
        )
        return {"uri": uri}

    @router.put("/api/settings/otp-credentials/{credential_id}")
    def update_otp_credential(
        credential_id: str,
        request: OtpCredentialUpdateRequest,
        otp_service: OtpService = Depends(service),
    ) -> dict[str, Any]:
        return run(
            lambda: otp_service.update(
                credential_id, request.model_dump(exclude_unset=True)
            )
        )

    @router.delete("/api/settings/otp-credentials/{credential_id}")
    def delete_otp_credential(
        credential_id: str,
        otp_service: OtpService = Depends(service),
    ) -> dict[str, Any]:
        run(lambda: otp_service.delete(credential_id))
        return {"id": credential_id, "deleted": True}

    return router
