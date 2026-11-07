"""本地 API 鉴权：进程间共享的 Bearer token。

token 默认生成在数据目录（权限 0600），也可用 OPS_AGENT_API_TOKEN 固定；
OPS_AGENT_DISABLE_API_AUTH=1 可显式关闭，用于旧部署过渡。
"""

from __future__ import annotations

import hmac
import logging
import os
import secrets
from pathlib import Path
from typing import Callable

from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from core.storage import data_dir

logger = logging.getLogger(__name__)

TOKEN_FILENAME = "api-token"
_TRUTHY = {"1", "true", "yes", "on"}
# 健康检查用于客户端探测；被控端路由自带 enrollment/session Bearer 校验
_PUBLIC_PATHS = {"/api/health"}
_PUBLIC_PREFIXES = ("/api/agent/",)

_cached_token: str | None = None
_token_loaded = False


def api_auth_disabled() -> bool:
    return os.environ.get("OPS_AGENT_DISABLE_API_AUTH", "").strip().lower() in _TRUTHY


def api_token_path() -> Path:
    return data_dir() / TOKEN_FILENAME


def load_or_create_api_token() -> str:
    """环境变量优先；否则复用数据目录里的 token，缺失时原子创建。"""
    configured = os.environ.get("OPS_AGENT_API_TOKEN", "").strip()
    if configured:
        return configured
    path = api_token_path()
    try:
        existing = path.read_text(encoding="utf-8").strip()
        if existing:
            return existing
    except FileNotFoundError:
        pass
    token = secrets.token_urlsafe(32)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        # 另一个进程先创建了，沿用它
        return path.read_text(encoding="utf-8").strip() or token
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(token + "\n")
    return token


def get_api_token() -> str | None:
    """鉴权开启时返回 token；被禁用时返回 None。"""
    global _cached_token, _token_loaded
    if api_auth_disabled():
        if not _token_loaded:
            logger.warning(
                "OPS_AGENT_DISABLE_API_AUTH 已设置：本地 API 不校验 Bearer token"
            )
        _token_loaded = True
        return None
    if not _token_loaded:
        _cached_token = load_or_create_api_token()
        _token_loaded = True
    return _cached_token


def _is_public(path: str) -> bool:
    return path in _PUBLIC_PATHS or path.startswith(_PUBLIC_PREFIXES)


class ApiAuthMiddleware:
    """校验 Authorization: Bearer <token>；token 为空视为关闭鉴权。"""

    def __init__(
        self,
        app: ASGIApp,
        token_provider: Callable[[], str | None] | None = None,
        on_denied: Callable[[Scope], None] | None = None,
    ) -> None:
        self.app = app
        self._token_provider = token_provider or get_api_token
        self._on_denied = on_denied

    def _expected(self) -> str | None:
        try:
            return self._token_provider()
        except Exception:
            logger.exception("读取 API token 失败，本次请求按未授权处理")
            return ""

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        path = scope.get("path", "")
        if (
            scope["type"] != "http"
            or _is_public(path)
            or scope.get("method") == "OPTIONS"
        ):
            await self.app(scope, receive, send)
            return
        expected = self._expected()
        if not expected:
            await self.app(scope, receive, send)
            return
        header = ""
        for key, value in scope.get("headers", ()):
            if key == b"authorization":
                header = value.decode("latin-1")
                break
        scheme, _, supplied = header.partition(" ")
        provided = supplied.strip().encode("utf-8")
        if scheme.lower() == "bearer" and hmac.compare_digest(
            provided, expected.encode("utf-8")
        ):
            await self.app(scope, receive, send)
            return
        if self._on_denied is not None:
            try:
                await run_in_threadpool(self._on_denied, scope)
            except Exception:
                logger.exception("写入鉴权失败审计时出错")
        response = JSONResponse(
            {"detail": "unauthorized"},
            status_code=401,
            headers={"WWW-Authenticate": "Bearer"},
        )
        await response(scope, receive, send)


def add_api_auth(
    app,
    *,
    token_provider: Callable[[], str | None] | None = None,
    on_denied: Callable[[Scope], None] | None = None,
) -> None:
    app.add_middleware(
        ApiAuthMiddleware,
        token_provider=token_provider,
        on_denied=on_denied,
    )
