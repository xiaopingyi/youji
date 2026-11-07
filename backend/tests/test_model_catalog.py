from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from fakes import FakeRepo

from ops_agent.api import create_app
from ops_agent.config import Settings
from core.secret_store import SecretBox
from ops_agent.settings_service import ConfigurationError, SettingsService


def make_client(tmp_path: Path) -> tuple[TestClient, FakeRepo, SettingsService]:
    repo = FakeRepo()
    secret_box = SecretBox(tmp_path / "settings.key")
    app = create_app(repo=repo, secret_box=secret_box)
    return TestClient(app), repo, SettingsService(repo, secret_box)


def create_provider(client: TestClient, name: str = "Pipio") -> dict:
    response = client.post(
        "/api/settings/model-providers",
        json={
            "name": name,
            "base_url": "https://pipio.io/",
            "api_key": "secret-key",
            "protocol": "openai",
        },
    )
    assert response.status_code == 201, response.text
    return response.json()


def test_provider_model_catalog_flow(tmp_path: Path, monkeypatch) -> None:
    client, repo, _ = make_client(tmp_path)
    provider = create_provider(client)
    assert provider["model_count"] == 0
    assert provider["protocol"] == "openai"

    monkeypatch.setattr(
        "ops_agent.settings.models.fetch_models",
        lambda **kwargs: {
            "base_url": "https://pipio.io/v1",
            "models": [
                {
                    "id": "deepseek-v4-flash",
                    "display_name": "DeepSeek V4 Flash",
                    "owned_by": "deepseek",
                    "supported_endpoint_types": ["openai"],
                    "context_window": None,
                    "max_output_tokens": None,
                    "context_source": "default",
                },
                {
                    "id": "glm-5.3",
                    "display_name": "GLM 5.3",
                    "owned_by": "zhipu",
                    "supported_endpoint_types": ["openai"],
                    "context_window": 128000,
                    "max_output_tokens": 8192,
                    "context_source": "detected",
                },
            ],
        },
    )
    fetched = client.post(
        f"/api/settings/model-providers/{provider['id']}/models/fetch"
    )
    assert fetched.status_code == 200, fetched.text
    payload = fetched.json()
    assert payload["base_url"] == "https://pipio.io/v1"
    assert len(payload["models"]) == 2
    assert payload["models"][0]["already_added"] is False

    added = client.post(
        f"/api/settings/model-providers/{provider['id']}/models",
        json={
            "models": [
                {
                    "model_id": "deepseek-v4-flash",
                    "display_name": "DeepSeek V4 Flash",
                    "context_window": 32768,
                    "max_output_tokens": 4096,
                    "context_source": "default",
                },
                {
                    "model_id": "glm-5.3",
                    "display_name": "GLM 5.3",
                    "context_window": 128000,
                    "max_output_tokens": 8192,
                    "context_source": "detected",
                },
            ]
        },
    )
    assert added.status_code == 201, added.text
    added_payload = added.json()
    assert len(added_payload["added"]) == 2
    assert added_payload["provider"]["model_count"] == 2
    assert added_payload["provider"]["default_model_name"] == "DeepSeek V4 Flash"

    listing = client.get(
        f"/api/settings/model-providers/{provider['id']}/models"
    ).json()
    assert [item["model_id"] for item in listing] == [
        "deepseek-v4-flash",
        "glm-5.3",
    ]
    first, second = listing

    updated = client.put(
        f"/api/settings/model-entries/{first['id']}",
        json={
            "context_window": 64000,
            "max_output_tokens": 4096,
            "context_source": "manual",
            "reasoning_mode": "effort",
            "reasoning_effort": "low",
            "input_price_per_million": 1.5,
            "output_price_per_million": 2.5,
        },
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["context_window"] == 64000
    assert updated.json()["reasoning_effort"] == "low"

    defaulted = client.post(
        f"/api/settings/model-entries/{second['id']}/set-default"
    )
    assert defaulted.status_code == 200, defaulted.text
    assert defaulted.json()["is_default"] is True

    models = client.get("/api/models").json()
    assert len(models) == 2
    assert {item["provider_name"] for item in models} == {"Pipio"}
    assert {item["model"] for item in models} == {
        "deepseek-v4-flash",
        "glm-5.3",
    }
    assert next(item for item in models if item["model"] == "glm-5.3")[
        "is_default"
    ] is True


def test_fetch_candidates_before_saving_provider(tmp_path: Path, monkeypatch) -> None:
    client, _, _ = make_client(tmp_path)
    captured: dict = {}

    def fake_fetch(**kwargs):
        captured.update(kwargs)
        return {
            "base_url": "https://example.com/v1",
            "models": [
                {
                    "id": "glm-5.3",
                    "display_name": "GLM 5.3",
                    "owned_by": "zhipu",
                    "supported_endpoint_types": None,
                    "context_window": 128000,
                    "max_output_tokens": 8192,
                    "context_source": "detected",
                }
            ],
        }

    monkeypatch.setattr("ops_agent.settings.models.fetch_models", fake_fetch)
    response = client.post(
        "/api/settings/model-candidates/fetch",
        json={
            "base_url": "https://example.com",
            "api_key": "sk-draft",
            "protocol": "openai",
        },
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["provider_id"] is None
    assert payload["base_url"] == "https://example.com/v1"
    assert payload["models"][0]["already_added"] is False
    assert captured == {
        "base_url": "https://example.com",
        "api_key": "sk-draft",
        "protocol": "openai",
    }

    provider = create_provider(client)
    response = client.post(
        "/api/settings/model-candidates/fetch",
        json={"base_url": provider["base_url"], "provider_id": provider["id"]},
    )
    assert response.status_code == 200, response.text
    assert payload["models"][0]["id"] == "glm-5.3"
    assert captured["api_key"] == "secret-key"


def test_session_explicit_model_wins_and_disabled_model_fails(
    tmp_path: Path, monkeypatch
) -> None:
    client, repo, service = make_client(tmp_path)
    provider_a = create_provider(client, "Provider A")
    provider_b = create_provider(client, "Provider B")

    def add_model(provider_id: str, model_id: str) -> dict:
        response = client.post(
            f"/api/settings/model-providers/{provider_id}/models",
            json={
                "models": [
                    {
                        "model_id": model_id,
                        "context_window": 64000,
                        "max_output_tokens": 4096,
                        "context_source": "manual",
                    }
                ]
            },
        )
        assert response.status_code == 201, response.text
        return response.json()["added"][0]

    entry_a = add_model(provider_a["id"], "model-a")
    entry_b = add_model(provider_b["id"], "model-b")

    session = client.post(
        "/api/sessions",
        json={"title": "模型选择", "model_entry_id": entry_b["id"]},
    )
    assert session.status_code == 201, session.text
    session_payload = session.json()
    assert session_payload["model_entry_id"] == entry_b["id"]
    assert session_payload["model_provider_id"] == provider_b["id"]

    changed = client.patch(
        f"/api/sessions/{session_payload['id']}",
        json={"model_entry_id": entry_a["id"]},
    )
    assert changed.status_code == 200, changed.text
    assert changed.json()["model_entry_id"] == entry_a["id"]
    assert changed.json()["model_provider_id"] == provider_a["id"]

    base = Settings(
        base_url="http://legacy/v1",
        api_key="legacy",
        model="legacy-model",
    )
    runtime = service.resolve_runtime_settings(
        base,
        provider_id=provider_a["id"],
        model_entry_id=entry_b["id"],
    )
    assert runtime.model == "model-b"
    assert runtime.model_entry_id == entry_b["id"]
    assert runtime.model_context_window == 64000

    client.put(
        f"/api/settings/model-entries/{entry_b['id']}",
        json={"enabled": False},
    )
    with pytest.raises(ConfigurationError, match="已停用"):
        service.resolve_runtime_settings(
            base, model_entry_id=entry_b["id"]
        )


def test_known_deepseek_capabilities_apply_and_reserve_is_budget_aware(
    tmp_path: Path,
) -> None:
    client, _, _ = make_client(tmp_path)
    provider = create_provider(client)
    added = client.post(
        f"/api/settings/model-providers/{provider['id']}/models",
        json={
            "models": [
                {
                    "model_id": "deepseek-v4-flash",
                    "context_window": 32768,
                    "max_output_tokens": 4096,
                    "context_source": "default",
                }
            ]
        },
    )
    assert added.status_code == 201, added.text
    listing = client.get(
        f"/api/settings/model-providers/{provider['id']}/models"
    ).json()
    entry = listing[0]
    assert entry["context_window"] == 1_048_576
    assert entry["max_output_tokens"] == 393_216
    assert entry["context_source"] == "known"

    from ops_agent.config import Settings
    from core.context_engine import output_reserve

    assert (
        output_reserve(
            Settings(context_max_tokens=12000, model_max_output_tokens=393_216)
        )
        == 4000
    )


def test_delete_model_referenced_by_session_requires_reselection(
    tmp_path: Path,
) -> None:
    client, _, service = make_client(tmp_path)
    provider = create_provider(client)
    added = client.post(
        f"/api/settings/model-providers/{provider['id']}/models",
        json={
            "models": [
                {
                    "model_id": "model-a",
                    "context_window": 32768,
                    "max_output_tokens": 4096,
                    "context_source": "manual",
                },
                {
                    "model_id": "model-b",
                    "context_window": 32768,
                    "max_output_tokens": 4096,
                    "context_source": "manual",
                },
            ]
        },
    ).json()
    entry_a, entry_b = added["added"]
    session = client.post(
        "/api/sessions",
        json={"title": "引用模型的会话", "model_entry_id": entry_a["id"]},
    )
    assert session.status_code == 201, session.text
    session_id = session.json()["id"]

    response = client.delete(f"/api/settings/model-entries/{entry_a['id']}")
    assert response.status_code == 200, response.text
    assert response.json()["deleted"] is True

    listing = client.get("/api/sessions").json()
    kept = next(item for item in listing if item["id"] == session_id)
    assert kept["model_entry_id"] == entry_a["id"]
    assert entry_b["id"] != entry_a["id"]

    base = Settings(
        base_url="http://legacy/v1",
        api_key="legacy",
        model="legacy-model",
    )
    with pytest.raises(ConfigurationError, match="所选模型不存在"):
        service.resolve_runtime_settings(
            base,
            provider_id=provider["id"],
            model_entry_id=entry_a["id"],
        )


def test_last_model_cannot_be_deleted(tmp_path: Path) -> None:
    client, _, _ = make_client(tmp_path)
    provider = create_provider(client)
    added = client.post(
        f"/api/settings/model-providers/{provider['id']}/models",
        json={
            "models": [
                {
                    "model_id": "only-model",
                    "context_window": 32768,
                    "max_output_tokens": 4096,
                    "context_source": "manual",
                }
            ]
        },
    ).json()
    entry = added["added"][0]
    response = client.delete(f"/api/settings/model-entries/{entry['id']}")
    assert response.status_code == 400
    assert "至少保留一个模型" in response.text
