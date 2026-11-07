"""本地 API Bearer token 鉴权。"""

from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.api_auth import add_api_auth
from ops_agent.api import create_app


def _app_with(token: str) -> FastAPI:
    app = FastAPI()
    add_api_auth(app, token_provider=lambda: token)

    @app.get("/api/health")
    def health() -> dict[str, bool]:
        return {"ok": True}

    @app.get("/api/protected")
    def protected() -> dict[str, bool]:
        return {"ok": True}

    @app.get("/api/agent/enroll")
    def enroll() -> dict[str, bool]:
        return {"ok": True}

    return app


def test_missing_or_wrong_token_is_rejected() -> None:
    client = TestClient(_app_with("secret"))
    assert client.get("/api/protected").status_code == 401
    assert (
        client.get(
            "/api/protected", headers={"Authorization": "Bearer wrong"}
        ).status_code
        == 401
    )
    response = client.get(
        "/api/protected", headers={"Authorization": "Bearer secret"}
    )
    assert response.status_code == 200


def test_health_and_agent_routes_stay_public() -> None:
    client = TestClient(_app_with("secret"))
    assert client.get("/api/health").status_code == 200
    # 被控端路由自带 enrollment/session 校验，不叠加 UI token
    assert client.get("/api/agent/enroll").status_code == 200


def test_empty_token_disables_auth() -> None:
    client = TestClient(_app_with(""))
    assert client.get("/api/protected").status_code == 200


def test_create_app_enforces_explicit_token() -> None:
    client = TestClient(create_app(api_token="secret"))
    assert client.get("/api/sessions").status_code == 401
