"""扩展清单：前端据此决定渲染哪些领域入口。"""

from __future__ import annotations

from fastapi import APIRouter

from core.extensions.registry import extensions


def build_extensions_router() -> APIRouter:
    router = APIRouter(tags=["extensions"])

    @router.get("/api/extensions")
    def list_extensions() -> dict:
        return {
            "extensions": [
                {
                    "id": extension.manifest.id,
                    "version": extension.manifest.version,
                    "display_name": extension.manifest.display_name,
                    "settings_namespace": extension.manifest.settings_namespace,
                    "settings_sections": list(extension.settings_sections()),
                    "owned_routes": list(extension.owned_routes()),
                }
                for extension in extensions()
            ]
        }

    return router
