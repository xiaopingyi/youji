"""FastAPI 组合根：中间件、依赖上下文与领域 APIRouter。"""

from __future__ import annotations

import logging
import time
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware

from ops_agent.api_deps import ApiDeps, build_embedder, build_repo
from ops_agent.api_routers.audit import build_audit_router
from ops_agent.api_routers.agent import build_agent_router
from ops_agent.api_routers.automation import build_automation_router
from ops_agent.api_routers.config_plans import build_config_plans_router
from ops_agent.api_routers.extensions import build_extensions_router
from ops_agent.api_routers.knowledge import build_knowledge_router
from ops_agent.api_routers.memory import build_memory_router
from ops_agent.api_routers.ops import build_ops_router
from ops_agent.api_routers.runs import build_runs_router
from ops_agent.api_routers.sessions import build_sessions_router
from ops_agent.api_routers.settings import build_settings_router
from ops_agent.api_routers.workspaces import build_workspaces_router
from ops_agent.external_tools import build_external_tools_router
from core.api_auth import (
    add_api_auth,
    api_auth_disabled,
    get_api_token,
    load_or_create_api_token,
)
from core.redaction import install_log_redaction
from core.secret_store import SecretBox

logger = logging.getLogger(__name__)

_AUDIT_PREFIXES = (
    "/api/settings/",
    "/api/workspaces",
    "/api/knowledge/documents",
    "/api/library",
    "/api/agents",
    "/api/notifications",
    "/api/scheduled-tasks",
    "/api/external-tools/config",
)
_AUDIT_VERBS = {
    "test": ("test", "测试"),
    "detect": ("detect", "探测"),
    "discover": ("discover", "探测"),
    "set-default": ("set_default", "设为默认"),
    "publish": ("publish", "发布"),
    "restore": ("restore", "恢复"),
    "run": ("run", "触发"),
    "confirm": ("confirm", "确认"),
    "forget": ("forget", "遗忘"),
}
_AUDIT_METHOD_VERBS = {
    "POST": ("create", "创建"),
    "PUT": ("update", "更新"),
    "PATCH": ("update", "更新"),
    "DELETE": ("delete", "删除"),
}
_AUDIT_COLLECTIONS = {
    "settings",
    "model-providers",
    "servers",
    "custom-tools",
    "mcp-servers",
    "defaults",
    "workspaces",
    "knowledge",
    "documents",
    "library",
    "agents",
    "notifications",
    "channels",
    "scheduled-tasks",
    "external-tools",
    "config",
    "memories",
    "memory",
    "browse",
    "versions",
    *_AUDIT_VERBS.keys(),
}
_AUDIT_RESOURCES = (
    ("/api/workspaces", "workspace", "工作区"),
    ("/api/settings/model-providers", "model-provider", "模型服务"),
    ("/api/settings/servers", "server-target", "服务器"),
    ("/api/settings/custom-tools", "custom-tool", "自定义工具"),
    ("/api/settings/mcp-servers", "mcp-server", "MCP 服务"),
    ("/api/settings/defaults", "defaults", "默认设置"),
    ("/api/knowledge/documents", "document", "知识文档"),
    ("/api/library", "library-item", "知识条目"),
    ("/api/agents", "agent", "智能体"),
    ("/api/notifications/channels", "notification-channel", "通知渠道"),
    ("/api/scheduled-tasks", "scheduled-task", "定时任务"),
    ("/api/external-tools/config", "external-tools", "外部工具配置"),
)


def _audit_target(
    path: str, method: str
) -> tuple[str, str, str, str, str, str | None]:
    resource_type = "configuration"
    label = "配置"
    for prefix, kind, name in _AUDIT_RESOURCES:
        if path.startswith(prefix):
            resource_type, label = kind, name
            break
    segments = [part for part in path.split("/") if part]
    last = segments[-1] if segments else ""
    action_code, verb_label = _AUDIT_VERBS.get(last) or _AUDIT_METHOD_VERBS.get(
        method, ("execute", "操作")
    )
    resource_id = None
    candidate = (
        segments[-2]
        if last in _AUDIT_VERBS and len(segments) >= 2
        else last
    )
    if candidate and candidate not in _AUDIT_COLLECTIONS:
        resource_id = candidate
    category = (
        "automation"
        if path.startswith("/api/scheduled-tasks")
        or path.startswith("/api/notifications")
        else "configuration"
    )
    return category, resource_type, label, action_code, verb_label, resource_id


def _record_http_audit(
    repo: Any, method: str, path: str, status_code: int
) -> None:
    if method not in {"POST", "PUT", "PATCH", "DELETE"}:
        return
    if not any(path.startswith(prefix) for prefix in _AUDIT_PREFIXES):
        return
    if path == "/api/knowledge/search":
        return
    category, resource_type, label, action_code, verb, resource_id = _audit_target(
        path, method
    )
    success = 200 <= status_code < 400
    repo.record_audit(
        category=category,
        action=f"config.{action_code}",
        outcome="succeeded" if success else "failed",
        severity="info" if success else "warning",
        summary=f"{label}{verb}（HTTP {status_code}）",
        resource_type=resource_type,
        resource_id=resource_id,
        source="api",
        metadata={"method": method, "path": path, "status_code": status_code},
        error_code=str(status_code) if not success else None,
    )


# 未授权请求可能被批量探测，审计按路径限频，避免写库被放大
_last_auth_audit: dict[str, float] = {}
_AUTH_AUDIT_INTERVAL_SECONDS = 5.0


def _record_auth_denied(repo: Any, scope: Any) -> None:
    path = str(scope.get("path", ""))[:128]
    now = time.monotonic()
    if now - _last_auth_audit.get(path, 0.0) < _AUTH_AUDIT_INTERVAL_SECONDS:
        return
    _last_auth_audit[path] = now
    method = str(scope.get("method", ""))
    repo.record_audit(
        category="security",
        action="api.auth_denied",
        outcome="denied",
        severity="warning",
        summary="本地 API 鉴权失败",
        resource_type="api",
        resource_id=path,
        source="api",
        metadata={"method": method, "path": path},
        error_code="401",
    )


def create_app(
    repo: Any | None = None,
    embedder: Any | None = None,
    secret_box: SecretBox | None = None,
    require_auth: bool = False,
    api_token: str | None = None,
) -> FastAPI:
    install_log_redaction()

    @asynccontextmanager
    async def _lifespan(_app: FastAPI):
        install_log_redaction()
        if require_auth and api_token is None and not api_auth_disabled():
            # 启动即落盘，Electron 在健康检查通过后即可读取
            load_or_create_api_token()
        try:
            applied = deps.get_config_service().reload_if_changed()
            if applied.get("applied"):
                deps.invalidate_runtime()
        except Exception:
            # 配置文件不可用时继续使用数据库里的上一次投影。
            logger.exception("加载 settings.json 失败，继续使用数据库投影")
        from ops_agent.ops.agent_transport import configure_agent_gateway

        configure_agent_gateway(deps.get_repo())
        deps.prewarm_tool_catalog()
        try:
            yield
        finally:
            configure_agent_gateway(None)

    app = FastAPI(title="YOUJI API", lifespan=_lifespan)
    deps = ApiDeps(repo=repo, embedder=embedder, secret_box=secret_box)

    def _on_auth_denied(scope: Any) -> None:
        try:
            _record_auth_denied(deps.get_repo(), scope)
        except Exception:
            logger.exception("写入鉴权失败审计时出错")

    if api_token is not None:
        token_provider = lambda: api_token  # noqa: E731
    elif require_auth:
        token_provider = get_api_token
    else:
        token_provider = lambda: None  # noqa: E731
    # 先注册鉴权，再注册 CORS：后注册的在外层，401 响应才能带上 CORS 头
    add_api_auth(app, token_provider=token_provider, on_denied=_on_auth_denied)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            "http://localhost:5174",
            "http://127.0.0.1:5174",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            # Electron 以 file:// 加载界面时，浏览器会发送 Origin: null
            "null",
        ],
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "Authorization", "Last-Event-ID"],
        allow_credentials=False,
    )

    @app.middleware("http")
    async def _audit_config_requests(request: Request, call_next: Any) -> Any:
        response = await call_next(request)
        try:
            _record_http_audit(
                deps.get_repo(),
                request.method,
                request.url.path,
                response.status_code,
            )
        except Exception:
            logger.exception("写入配置审计失败：%s %s", request.method, request.url.path)
        return response

    app.include_router(build_audit_router(deps))
    app.include_router(build_extensions_router())
    from core.extensions.contracts import ExtensionContext
    from core.extensions.registry import routers as extension_routers

    for router in extension_routers(ExtensionContext(extra={"deps": deps})):
        app.include_router(router)
    app.include_router(build_settings_router(deps))
    app.include_router(build_sessions_router(deps))
    app.include_router(build_runs_router(deps))
    app.include_router(build_knowledge_router(deps))
    app.include_router(build_automation_router(deps))
    app.include_router(build_workspaces_router(deps))
    app.include_router(build_config_plans_router(deps))
    app.include_router(build_memory_router(deps))
    app.include_router(build_ops_router(deps))
    app.include_router(build_agent_router(deps))
    app.include_router(build_external_tools_router(deps))

    @app.get("/api/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    return app


# uvicorn 与桌面模式都加载这个实例，因此默认开启鉴权；
# 测试里直接调用 create_app(...) 仍保持无鉴权。
app = create_app(require_auth=True)

__all__ = ["app", "create_app", "build_repo", "build_embedder"]
