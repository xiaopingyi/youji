import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi.testclient import TestClient
from fakes import FakeRepo

from ops_agent.api import create_app
from ops_agent.interaction_recorder import (
    _draft_steps,
    _extract_prompt,
    _is_secret_prompt,
    _normalize_input,
    build_recording_spec,
    create_recording,
    fail_recording,
    read_recording,
    recording_path,
)
from core.secret_store import SecretBox


def test_extract_prompt_prefers_selected_menu_row() -> None:
    menu = """
    ===== 设备列表 =====
    0. 设备接入
    1. 10.52.22.211
    2. 10.52.22.212
    选择要访问的设备:
    """
    assert _extract_prompt(menu, "1") == "1. 10.52.22.211"
    assert _extract_prompt("0. SSH22\n1. TELNET\n请选择协议:", "0") == "0. SSH22"
    assert _extract_prompt("用户: ", "root") == "用户:"
    assert (
        _extract_prompt("确认使用已保存的密码连接 [Y/n]:", "{enter}")
        == "确认使用已保存的密码连接"
    )


def test_extract_prompt_from_ansi_redrawn_menu() -> None:
    redrawn = (
        "+--- 选择要访问的设备 ---+|||0. 服务器组|n. 下一页||e. 退出|||"
        "0. 10.52.22.210 (10.52.22.210)|1. 10.52.22.211|"
        "1. root+---- 选择要访问的设备 ----+"
    )
    assert _extract_prompt(redrawn, "0") == "0. 10.52.22.210 (10.52.22.210)"
    assert _extract_prompt(redrawn, "1") == "1. root"


def test_secret_prompt_detection() -> None:
    assert _is_secret_prompt("Password:") == "password"
    assert _is_secret_prompt("请输入密码：") == "password"
    assert _is_secret_prompt("OTP Code:") == "otp"
    assert _is_secret_prompt("动态口令：") == "otp"
    assert _is_secret_prompt("确认使用已保存的密码连接:") is None


def test_normalize_input_and_draft() -> None:
    assert _normalize_input(b"\r") == "{enter}"
    assert _normalize_input(b"0") == "0"
    assert _normalize_input(b"\x1b[A") is None
    assert _normalize_input(b"\x03") is None
    assert (
        _draft_steps(
            [
                {"prompt": "选择设备", "send": "0"},
                {"prompt": "", "send": "ignored"},
                {"prompt": "密码：", "send": "{password}"},
            ]
        )
        == "选择设备 => 0\n密码： => {password}"
    )


def test_recording_roundtrip_and_stale(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path))
    created = create_recording("target-1", "canlian-210")
    assert created["status"] == "recording"
    recording_id = created["recording_id"]
    path = recording_path(recording_id)
    assert path.stat().st_mode & 0o777 == 0o600

    data = read_recording(recording_id)
    assert data["target_id"] == "target-1"
    assert data["target_alias"] == "canlian-210"
    assert data["completed"] is False
    assert not data.get("stale")

    raw = json.loads(path.read_text(encoding="utf-8"))
    raw["updated_at"] = (
        datetime.now(timezone.utc) - timedelta(minutes=5)
    ).isoformat()
    path.write_text(json.dumps(raw), encoding="utf-8")
    assert read_recording(recording_id).get("stale") is True


def test_fail_recording_marks_terminal_error(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path))
    created = create_recording("target-1", "menu")
    fail_recording(created["recording_id"], "未找到 tssh")
    data = read_recording(created["recording_id"])
    assert data["status"] == "failed"
    assert data["completed"] is True
    assert data["error"] == "未找到 tssh"


def test_recording_spec_writes_terminal_script(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path))
    spec = build_recording_spec("target-1", "abc123")
    script_path = Path(spec["script_path"])
    assert script_path.is_file()
    assert script_path.stat().st_mode & 0o777 == 0o700
    assert "ops_agent" in spec["script"] and "record" in spec["script"]
    assert "--target-id target-1" in spec["script"]
    assert "--recording-id abc123" in spec["script"]


def test_recording_api_start_and_fetch(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path / "data"))
    repo = FakeRepo()
    app = create_app(repo=repo, secret_box=SecretBox(tmp_path / "settings.key"))
    client = TestClient(app)

    target = client.post(
        "/api/settings/servers",
        json={
            "alias": "canlian-210",
            "auth_method": "agent",
            "compat_mode": "native_tssh",
            "config_alias": "canlian",
        },
    )
    assert target.status_code == 201, target.text
    target_id = target.json()["id"]

    started = client.post(
        f"/api/settings/servers/{target_id}/recordings",
        json={"launch": False},
    )
    assert started.status_code == 201, started.text
    body = started.json()
    assert body["target_alias"] == "canlian-210"
    assert body["launched"] is False
    assert "record" in body["script"]

    fetched = client.get(
        f"/api/settings/interaction-recordings/{body['recording_id']}"
    )
    assert fetched.status_code == 200
    assert fetched.json()["status"] == "recording"
    assert fetched.json()["target_id"] == target_id

    assert (
        client.get("/api/settings/interaction-recordings/missing").status_code
        == 404
    )

    plain = client.post(
        "/api/settings/servers",
        json={
            "alias": "plain",
            "address": "10.0.0.5",
            "ssh_user": "root",
            "auth_method": "agent",
        },
    ).json()
    rejected = client.post(
        f"/api/settings/servers/{plain['id']}/recordings",
        json={"launch": False},
    )
    assert rejected.status_code == 400
    assert "只支持录制" in rejected.text
