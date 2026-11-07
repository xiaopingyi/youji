"""内置技能目录：列表、安装、幂等与被引用计数。"""

from pathlib import Path

from fastapi.testclient import TestClient
from fakes import FakeRepo

from core.secret_store import SecretBox
from core.skill_presets import SKILL_PRESETS
from ops_agent.api import create_app


def make_client(tmp_path: Path) -> tuple[TestClient, FakeRepo]:
    repo = FakeRepo()
    app = create_app(repo=repo, secret_box=SecretBox(tmp_path / "settings.key"))
    return TestClient(app), repo


def test_list_skill_presets_marks_installed(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    presets = client.get("/api/skill-presets").json()

    assert len(presets) == len(SKILL_PRESETS)
    assert all(item["installed"] is False for item in presets)
    assert all(item["version"] is None for item in presets)
    # 目录接口不带正文，避免列表过大
    assert "content" not in presets[0]

    installed = client.post(f"/api/skill-presets/{presets[0]['id']}/install")
    assert installed.status_code == 201
    assert installed.json()["created"] is True

    listed = client.get("/api/skill-presets").json()
    first = next(item for item in listed if item["id"] == presets[0]["id"])
    assert first["installed"] is True
    assert first["version"] == 1
    assert first["item_id"] == installed.json()["item"]["id"]


def test_install_is_idempotent_and_keeps_edits(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    preset_id = SKILL_PRESETS[0]["id"]

    first = client.post(f"/api/skill-presets/{preset_id}/install").json()
    item_id = first["item"]["id"]

    # 用户改过内容后再点安装，不应该被模板覆盖
    client.put(f"/api/library/{item_id}", json={"content": "用户改写的技能内容"})
    second = client.post(f"/api/skill-presets/{preset_id}/install").json()

    assert second["created"] is False
    assert second["item"]["id"] == item_id
    detail = client.get("/api/library?kind=skill").json()
    assert detail[0]["draft_content"] == "用户改写的技能内容"
    assert detail[0]["catalog_key"] == preset_id


def test_unknown_preset_returns_404(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    assert client.post("/api/skill-presets/not-a-skill/install").status_code == 404


def test_install_carries_manifest_permissions(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    installed = client.post("/api/skill-presets/zspace-nas-agent-toolkit/install")
    assert installed.status_code == 201
    permissions = installed.json()["item"]["permissions"]
    assert permissions["commandPolicies"]
    listed = client.get("/api/library?kind=skill").json()
    item = next(row for row in listed if row["catalog_key"] == "zspace-nas-agent-toolkit")
    assert item["permissions"]["commandPolicies"]

    invalid = client.post(
        "/api/library",
        json={
            "kind": "skill",
            "name": "非法权限",
            "content": "x",
            "permissions": {"commandPolicies": []},
        },
    )
    assert invalid.status_code == 400


def test_used_by_counts_referencing_agents(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    preset_id = SKILL_PRESETS[0]["id"]
    item_id = client.post(f"/api/skill-presets/{preset_id}/install").json()["item"]["id"]

    client.post(
        "/api/agents",
        json={
            "name": "引用技能的专家",
            "description": "验证引用计数",
            "draft_config": {"skill_item_ids": [item_id], "tools": []},
        },
    )

    listed = client.get("/api/skill-presets").json()
    first = next(item for item in listed if item["id"] == preset_id)
    assert first["used_by"] == 1
