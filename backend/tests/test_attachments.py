import base64
from pathlib import Path

from fastapi.testclient import TestClient
from fakes import FakeRepo

from ops_agent.api import create_app
from core.secret_store import SecretBox


def make_client(tmp_path: Path, monkeypatch) -> tuple[TestClient, FakeRepo]:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path))
    repo = FakeRepo()
    app = create_app(repo=repo, secret_box=SecretBox(tmp_path / "settings.key"))
    return TestClient(app), repo


def test_attachment_upload_run_download_and_delete(tmp_path: Path, monkeypatch) -> None:
    client, _ = make_client(tmp_path, monkeypatch)
    session = client.post("/api/sessions", json={"title": "附件测试"}).json()
    content = "2026-10-19 embykeeper checkin: OK\n"
    uploaded = client.post(
        f"/api/sessions/{session['id']}/attachments",
        json={
            "filename": "today.log",
            "content_type": "text/plain",
            "data_base64": base64.b64encode(content.encode()).decode(),
        },
    )
    assert uploaded.status_code == 201
    attachment = uploaded.json()
    assert attachment["filename"] == "today.log"
    assert attachment["has_text"] is True

    run = client.post(
        f"/api/sessions/{session['id']}/runs",
        json={"question": "总结附件", "attachment_ids": [attachment["id"]]},
    ).json()
    assert run["attachment_ids"] == [attachment["id"]]

    messages = client.get(f"/api/sessions/{session['id']}/messages").json()
    assert messages[-1]["attachments"][0]["filename"] == "today.log"

    download = client.get(f"/api/attachments/{attachment['id']}/download")
    assert download.status_code == 200
    assert download.content.decode() == content

    assert client.delete(f"/api/attachments/{attachment['id']}").status_code == 200
    assert not list((tmp_path / "attachments").glob("*"))


def test_session_project_alias_create_and_clear(tmp_path: Path, monkeypatch) -> None:
    client, _ = make_client(tmp_path, monkeypatch)
    created = client.post(
        "/api/sessions", json={"title": "项目会话", "project_alias": "xinjiapo"}
    ).json()
    assert created["project_alias"] == "xinjiapo"

    updated = client.patch(
        f"/api/sessions/{created['id']}", json={"project_alias": None}
    ).json()
    assert updated["project_alias"] is None
