from __future__ import annotations

import json
import shlex
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import Request
from fastapi.testclient import TestClient
from fakes import FakeRepo

from ops_agent.api import create_app
from ops_agent.api_models import ExternalToolLaunchRequest
from ops_agent.external_tools import ExternalToolError, ExternalToolService, default_config

_REAL_ALIAS_RESOLVER = ExternalToolService._resolve_ssh_alias


def make_client(tmp_path: Path, monkeypatch) -> tuple[TestClient, FakeRepo]:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setattr("ops_agent.external_tools.sys.platform", "darwin")
    # Unit tests never read the user's SSH configuration or run a real SSH executable.
    monkeypatch.setattr(
        ExternalToolService, "_resolve_ssh_alias",
        staticmethod(lambda alias: {"hostname": alias, "user": "local-user", "port": "22", "proxyjump": "none"}),
    )
    repo = FakeRepo()
    return TestClient(create_app(repo=repo), client=("127.0.0.1", 50000)), repo


def tool(tool_id: str, category: str, executable: Path, template: list[str]) -> dict:
    return {
        "id": tool_id,
        "name": tool_id,
        "category": category,
        "preset_id": None,
        "executable_path": str(executable),
        "argv_template": template,
    }


def full_config(executable: Path) -> dict:
    return {
        "tools": [
            tool("terminal-custom", "terminal", executable, ["{ssh_argv}"]),
            tool("sftp-custom", "sftp", executable, ["{sftp_url}"]),
            tool("editor-custom", "editor", executable, ["{path}"]),
        ],
        "defaults": {
            "terminal": "terminal-custom",
            "sftp": "sftp-custom",
            "editor": "editor-custom",
        },
    }


def add_target(repo: FakeRepo, **overrides):
    fields = {
        "alias": "prod",
        "name": "Production",
        "address": "server.example",
        "ssh_user": "deploy",
        "ssh_port": 2222,
        "identity_file": None,
        "auth_method": "agent",
        "password_ciphertext": None,
        "restartable_services": [],
        "enabled": True,
    }
    fields.update(overrides)
    return repo.create_server_target(**fields)


def test_presets_report_categories_detection_and_local_availability(tmp_path, monkeypatch) -> None:
    client, _ = make_client(tmp_path, monkeypatch)
    response = client.get("/api/external-tools/presets")
    assert response.status_code == 200
    payload = response.json()
    names = {(item["category"], item["name"]) for item in payload["presets"]}
    assert ("terminal", "iTerm2") in names
    assert ("terminal", "Warp") in names
    assert ("sftp", "FileZilla") in names
    assert ("editor", "Finder") in names
    assert ("editor", "Visual Studio Code") in names
    assert ("editor", "Qoder IDE") in names
    assert payload["availability"]["execution_scope"] == "api_host"
    assert payload["availability"]["storage_mode"] == "auto"
    assert all("detected_path" in item and "available" in item for item in payload["presets"])


def test_config_persists_json_and_rejects_invalid_values(tmp_path, monkeypatch) -> None:
    client, _ = make_client(tmp_path, monkeypatch)
    executable = tmp_path / "launcher"
    executable.write_text("#!/bin/sh\n")
    executable.chmod(0o700)
    payload = full_config(executable)

    saved = client.put("/api/external-tools/config", json=payload)
    assert saved.status_code == 200
    assert saved.json()["defaults"]["editor"] == "editor-custom"
    assert (tmp_path / "data" / "external-tools.json").exists()
    assert client.get("/api/external-tools/config").json()["tools"][0]["id"] == "terminal-custom"

    bad_placeholder = full_config(executable)
    bad_placeholder["tools"][0]["argv_template"] = ["{password}"]
    assert client.put("/api/external-tools/config", json=bad_placeholder).status_code == 400

    bad_default = full_config(executable)
    bad_default["defaults"]["terminal"] = "editor-custom"
    assert client.put("/api/external-tools/config", json=bad_default).status_code == 400

    bad_preset = full_config(executable)
    bad_preset["tools"][0]["preset_id"] = "unknown"
    assert client.put("/api/external-tools/config", json=bad_preset).status_code == 400

    bad_category = full_config(executable)
    bad_category["tools"][0]["category"] = "browser"
    assert client.put("/api/external-tools/config", json=bad_category).status_code == 422

    shell = full_config(Path("/bin/sh"))
    assert client.put("/api/external-tools/config", json=shell).status_code == 400


def test_launch_rejects_actions_arbitrary_inputs_and_wrong_object_types(tmp_path, monkeypatch) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    executable = tmp_path / "launcher"
    executable.touch(mode=0o700)
    assert client.put("/api/external-tools/config", json=full_config(executable)).status_code == 200
    target = add_target(repo)

    assert client.post("/api/external-tools/launch", json={"action": "command"}).status_code == 422
    assert client.post(
        "/api/external-tools/launch",
        json={"action": "ssh", "environment_alias": "prod", "host": "evil.example"},
    ).status_code == 422
    assert client.post(
        "/api/external-tools/launch",
        json={"action": "ssh", "environment_alias": "prod", "server_target_id": target.id},
    ).status_code == 400
    assert client.post(
        "/api/external-tools/launch",
        json={"action": "open_workspace", "server_target_id": target.id},
    ).status_code == 400
    assert client.post(
        "/api/external-tools/launch",
        json={"action": "sftp", "environment_alias": "prod", "folder_index": 1},
    ).status_code == 400


def test_workspace_resolution_bounds_and_missing_paths(tmp_path, monkeypatch) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    executable = tmp_path / "launcher"
    executable.touch(mode=0o700)
    client.put("/api/external-tools/config", json=full_config(executable))
    first = tmp_path / "one"
    second = tmp_path / "two"
    first.mkdir()
    second.mkdir()
    workspace = repo.create_workspace(
        name="project",
        description=None,
        folders=[str(first), str(second)],
        instructions=None,
    )

    response = client.post(
        "/api/external-tools/launch",
        json={"action": "open_workspace", "workspace_id": workspace.id, "folder_index": 1, "dry_run": True},
    )
    assert response.status_code == 200
    assert response.json()["effective_argv"] == [str(executable), str(second)]
    assert response.json()["display_target"] == str(second)

    assert client.post(
        "/api/external-tools/launch",
        json={"action": "open_workspace", "workspace_id": workspace.id, "folder_index": 2, "dry_run": True},
    ).status_code == 400
    assert client.post(
        "/api/external-tools/launch",
        json={"action": "open_workspace", "workspace_id": "missing", "dry_run": True},
    ).status_code == 404
    second.rmdir()
    assert client.post(
        "/api/external-tools/launch",
        json={"action": "open_workspace", "workspace_id": workspace.id, "folder_index": 1, "dry_run": True},
    ).status_code == 400


def test_target_resolution_uses_repository_and_never_leaks_password(tmp_path, monkeypatch) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    executable = tmp_path / "launcher"
    executable.touch(mode=0o700)
    client.put("/api/external-tools/config", json=full_config(executable))
    target = add_target(
        repo,
        auth_method="password",
        password_ciphertext="encrypted-super-secret",
    )

    response = client.post(
        "/api/external-tools/launch",
        json={"action": "sftp", "server_target_id": target.id, "dry_run": True},
    )
    assert response.status_code == 200
    assert response.json()["effective_argv"] == [
        str(executable),
        "sftp://deploy@server.example:2222",
    ]
    assert "secret" not in response.text

    assert client.post(
        "/api/external-tools/launch",
        json={"action": "ssh", "environment_alias": "missing", "dry_run": True},
    ).status_code == 404
    target.enabled = False
    assert client.post(
        "/api/external-tools/launch",
        json={"action": "ssh", "environment_alias": "prod", "dry_run": True},
    ).status_code == 400


def test_ssh_alias_resolution_and_identity_only_for_terminal(tmp_path, monkeypatch) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    executable = tmp_path / "launcher"
    executable.touch(mode=0o700)
    client.put("/api/external-tools/config", json=full_config(executable))
    identity = tmp_path / "id_ed25519"
    target = add_target(
        repo,
        address=None,
        ssh_user=None,
        ssh_port=0,
        identity_file=str(identity),
        auth_method="key",
    )
    calls = []

    def fake_run(argv, **kwargs):
        calls.append((argv, kwargs))
        return SimpleNamespace(
            returncode=0,
            stdout="hostname resolved.example\nuser alias-user\nport 2200\nidentityfile /should/not/use\n",
        )

    monkeypatch.setattr("ops_agent.external_tools.subprocess.run", fake_run)
    monkeypatch.setattr(ExternalToolService, "_resolve_ssh_alias", staticmethod(_REAL_ALIAS_RESOLVER))
    monkeypatch.setattr(ExternalToolService, "_ssh_config_text", staticmethod(lambda *args, **kwargs: "Host prod\n  HostName resolved.example\n"))
    ssh = client.post(
        "/api/external-tools/launch",
        json={"action": "ssh", "server_target_id": target.id, "dry_run": True},
    )
    assert ssh.status_code == 200
    assert ssh.json()["effective_argv"] == [str(executable), "ssh", "-i", str(identity), "prod"]
    assert calls == []  # Native SSH, not ssh -G, applies the alias's ProxyJump/Identity/OTP.

    sftp = client.post(
        "/api/external-tools/launch",
        json={"action": "sftp", "environment_alias": "prod", "dry_run": True},
    )
    assert sftp.status_code == 200
    assert sftp.json()["effective_argv"] == [str(executable), "sftp://alias-user@resolved.example:2200"]
    assert str(identity) not in sftp.text
    argv, kwargs = calls[0]
    assert argv[:3] == ["/usr/bin/ssh", "-G", "-F"]
    assert not Path(argv[3]).exists()  # Private snapshot is cleaned up.
    assert argv[-1] == "prod"
    assert "PermitLocalCommand=no" in argv
    assert kwargs["shell"] is False


def test_launch_executes_argv_without_shell(tmp_path, monkeypatch) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    executable = tmp_path / "launcher"
    executable.touch(mode=0o700)
    client.put("/api/external-tools/config", json=full_config(executable))
    add_target(repo, identity_file=str(tmp_path / "key"), auth_method="key")
    calls = []

    def fake_popen(argv, **kwargs):
        calls.append((argv, kwargs))
        return SimpleNamespace(pid=123)

    monkeypatch.setattr("ops_agent.external_tools.subprocess.Popen", fake_popen)
    response = client.post(
        "/api/external-tools/launch",
        json={"action": "ssh", "environment_alias": "prod"},
    )
    assert response.status_code == 200
    assert response.json()["success"] is True
    assert response.json()["launched"] is True
    assert calls[0][0][0] == str(executable)
    assert calls[0][1]["shell"] is False
    assert "-i" in calls[0][0]


def test_missing_or_unexecutable_tool_returns_400(tmp_path, monkeypatch) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    missing = tmp_path / "missing"
    client.put("/api/external-tools/config", json=full_config(missing))
    add_target(repo)
    assert client.post(
        "/api/external-tools/launch",
        json={"action": "ssh", "environment_alias": "prod"},
    ).status_code == 400

    missing.touch(mode=0o600)
    assert client.post(
        "/api/external-tools/launch",
        json={"action": "ssh", "environment_alias": "prod"},
    ).status_code == 400


def test_nondefault_tool_selection_requires_matching_category(tmp_path, monkeypatch) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    executable = tmp_path / "launcher"
    executable.touch(mode=0o700)
    config = full_config(executable)
    alternate = tmp_path / "alternate"
    alternate.touch(mode=0o700)
    config["tools"].append(tool("alternate", "terminal", alternate, ["--new", "{ssh_argv}"]))
    assert client.put("/api/external-tools/config", json=config).status_code == 200
    add_target(repo)
    payload = {"action": "ssh", "environment_alias": "prod", "dry_run": True, "tool_id": "alternate"}
    response = client.post("/api/external-tools/launch", json=payload)
    assert response.status_code == 200
    assert response.json()["tool_id"] == "alternate"
    assert response.json()["effective_argv"] == [str(alternate), "--new", "ssh", "-p", "2222", "deploy@server.example"]
    assert client.post("/api/external-tools/launch", json={**payload, "tool_id": "editor-custom"}).status_code == 400
    assert client.post("/api/external-tools/launch", json={**payload, "tool_id": "missing"}).status_code == 404


def test_iterm_new_window_respects_configured_path_and_rendered_template(tmp_path, monkeypatch) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    app = tmp_path / 'Custom "iTerm".app'
    app.mkdir()
    config = full_config(app)
    config["tools"][0].update(preset_id="iterm2", argv_template=["{ssh_argv}", "echo", "literal; $(never-run)"])
    assert client.put("/api/external-tools/config", json=config).status_code == 200
    add_target(repo)
    calls = []

    def fake_run(argv, **kwargs):
        calls.append((argv, kwargs))
        return SimpleNamespace(returncode=0)

    def no_popen(*args, **kwargs):
        pytest.fail("iTerm must check osascript exit status")

    monkeypatch.setattr("ops_agent.external_tools.subprocess.run", fake_run)
    monkeypatch.setattr("ops_agent.external_tools.subprocess.Popen", no_popen)
    payload = {"action": "ssh", "environment_alias": "prod"}
    preview = client.post("/api/external-tools/launch", json={**payload, "dry_run": True})
    assert preview.status_code == 200
    assert calls == []
    response = client.post("/api/external-tools/launch", json=payload)
    assert response.status_code == 200
    argv, kwargs = calls[0]
    assert argv[0] == "/usr/bin/osascript"
    assert f"tell application {json.dumps(str(app), ensure_ascii=False)}" in argv
    assert "create window with default profile command (item 1 of argv)" in argv
    assert "current session" not in " ".join(argv)
    assert "write text" not in " ".join(argv)
    assert shlex.split(argv[-1]) == ["ssh", "-p", "2222", "deploy@server.example", "echo", "literal; $(never-run)"]
    assert kwargs["check"] is True
    assert kwargs["timeout"] == 10
    assert kwargs["shell"] is False


@pytest.mark.parametrize("failure", ["exit", "timeout", "oserror"])
def test_iterm_errors_are_returned_without_application_output(tmp_path, monkeypatch, failure) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    app = tmp_path / "iTerm 2.app"
    app.mkdir()
    config = full_config(app)
    config["tools"][0]["preset_id"] = "iterm2"
    client.put("/api/external-tools/config", json=config)
    add_target(repo)

    def fake_run(argv, **kwargs):
        if failure == "exit":
            raise subprocess.CalledProcessError(1, argv, stderr="private-password")
        if failure == "timeout":
            raise subprocess.TimeoutExpired(argv, 10, stderr="private-password")
        raise OSError("private-password")

    monkeypatch.setattr("ops_agent.external_tools.subprocess.run", fake_run)
    response = client.post("/api/external-tools/launch", json={"action": "ssh", "environment_alias": "prod"})
    assert response.status_code == 400
    assert "private-password" not in response.text


@pytest.mark.parametrize("preset_id,category", [("qoder", "editor"), ("vscode", "editor"), ("filezilla", "sftp")])
def test_app_document_and_filezilla_cli_launch_modes(tmp_path, monkeypatch, preset_id, category) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    app = tmp_path / f"{preset_id}.app"
    app.mkdir()
    config = full_config(app)
    selected = next(item for item in config["tools"] if item["category"] == category)
    selected["preset_id"] = preset_id
    assert client.put("/api/external-tools/config", json=config).status_code == 200
    folder = tmp_path / "chosen folder"
    folder.mkdir()
    workspace = repo.create_workspace(name="project", description=None, folders=[str(folder)], instructions=None)
    add_target(repo)
    payload = (
        {"action": "open_workspace", "workspace_id": workspace.id}
        if category == "editor" else {"action": "sftp", "environment_alias": "prod"}
    )
    response = client.post("/api/external-tools/launch", json={**payload, "dry_run": True})
    assert response.status_code == 200
    expected = ["/usr/bin/open", "-a", str(app)]
    expected += ["--args", "sftp://deploy@server.example:2222"] if category == "sftp" else [str(folder)]
    assert response.json()["effective_argv"] == expected
    calls = []
    monkeypatch.setattr("ops_agent.external_tools.subprocess.run", lambda argv, **kwargs: calls.append((argv, kwargs)))
    assert client.post("/api/external-tools/launch", json=payload).status_code == 200
    assert calls[0][0] == expected
    assert calls[0][1]["check"] is True


def test_finder_default_uses_open_document_path(tmp_path, monkeypatch) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    finder = next(item for item in default_config()["tools"] if item["id"] == "finder")
    assert finder["executable_path"] == "/usr/bin/open"
    assert finder["argv_template"] == ["{path}"]
    folder = tmp_path / "document folder"
    folder.mkdir()
    workspace = repo.create_workspace(name="project", description=None, folders=[str(folder)], instructions=None)
    response = client.post("/api/external-tools/launch", json={"action": "open_workspace", "workspace_id": workspace.id, "dry_run": True})
    assert response.status_code == 200
    assert response.json()["effective_argv"] == ["/usr/bin/open", str(folder)]


@pytest.mark.parametrize("preset_id,category", [("warp-terminal", "terminal"), ("termius-terminal", "terminal"), ("termius-sftp", "sftp")])
def test_unverified_connection_protocols_are_unavailable_and_refused(tmp_path, monkeypatch, preset_id, category) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    app = tmp_path / "installed.app"
    app.mkdir()
    config = full_config(app)
    selected = next(item for item in config["tools"] if item["category"] == category)
    selected["preset_id"] = preset_id
    saved = client.put("/api/external-tools/config", json=config)
    assert saved.status_code == 200
    capability = saved.json()["tool_capabilities"][selected["id"]]
    assert capability["supported"] is False
    assert capability["available"] is False
    assert capability["reason"]
    assert saved.json()["tool_availability"][selected["id"]] is False
    preset = next(item for item in client.get("/api/external-tools/presets").json()["presets"] if item["id"] == preset_id)
    assert preset["supported"] is False
    assert preset["available"] is False
    add_target(repo)
    monkeypatch.setattr("ops_agent.external_tools.subprocess.Popen", lambda *args, **kwargs: pytest.fail("must not launch"))
    monkeypatch.setattr("ops_agent.external_tools.subprocess.run", lambda *args, **kwargs: pytest.fail("must not resolve or launch"))
    for dry_run in (True, False):
        response = client.post("/api/external-tools/launch", json={"action": "ssh" if category == "terminal" else "sftp", "environment_alias": "prod", "dry_run": dry_run})
        assert response.status_code == 400
        assert response.json()["detail"] == capability["reason"]


@pytest.mark.parametrize("origin", [None, "null", "http://localhost:5173", "http://127.0.0.1:5173", "https://[::1]:5173"])
def test_local_request_origins_allow_config_and_preview(tmp_path, monkeypatch, origin) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    headers = {} if origin is None else {"Origin": origin}
    executable = tmp_path / "launcher"
    executable.touch(mode=0o700)
    response = client.put("/api/external-tools/config", json=full_config(executable), headers=headers)
    assert response.status_code == 200
    assert response.json()["availability"]["available"] is True
    add_target(repo)
    assert client.post("/api/external-tools/launch", json={"action": "ssh", "environment_alias": "prod", "dry_run": True}, headers=headers).status_code == 200


@pytest.mark.parametrize("origin", ["https://remote.example", "http://localhost.evil", "file://", "http://127.0.0.1@evil.example", "http://localhost:bad", "http://localhost/path", "http://localhost#fragment"])
def test_remote_or_invalid_origin_is_unavailable_and_cannot_write_or_launch(tmp_path, monkeypatch, origin) -> None:
    client, _ = make_client(tmp_path, monkeypatch)
    headers = {"Origin": origin}
    config = client.get("/api/external-tools/config", headers=headers).json()
    assert config["availability"]["available"] is False
    assert not any(config["tool_availability"].values())
    assert not any(item["available"] for item in client.get("/api/external-tools/presets", headers=headers).json()["presets"])
    assert client.put("/api/external-tools/config", json=full_config(tmp_path / "launcher"), headers=headers).status_code == 403
    assert not (tmp_path / "data/external-tools.json").exists()
    assert client.post("/api/external-tools/launch", json={"action": "ssh", "environment_alias": "prod", "dry_run": True}, headers=headers).status_code == 403


@pytest.mark.parametrize("client_host", ["198.51.100.2", "testclient"])
def test_mac_remote_client_cannot_claim_locality_with_loopback_origin(tmp_path, monkeypatch, client_host) -> None:
    local_client, repo = make_client(tmp_path, monkeypatch)
    client = TestClient(local_client.app, client=(client_host, 50000))
    for headers in ({}, {"Origin": "null"}, {"Origin": "http://localhost:5173"}, {"X-Forwarded-For": "127.0.0.1"}):
        response = client.get("/api/external-tools/config", headers=headers)
        assert response.json()["availability"]["local"] is False
        assert response.json()["availability"]["available"] is False
        assert client.put("/api/external-tools/config", json=full_config(tmp_path / "launcher"), headers=headers).status_code == 403
        assert client.post("/api/external-tools/launch", json={"action": "ssh", "environment_alias": "prod"}, headers=headers).status_code == 403


def test_forwarded_remote_request_and_missing_request_fail_closed(tmp_path, monkeypatch) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    assert client.put("/api/external-tools/config", json=full_config(tmp_path / "launcher"), headers={"X-Forwarded-For": "198.51.100.2"}).status_code == 403
    service = ExternalToolService(tmp_path / "config.json")
    assert service.availability()["available"] is False
    with pytest.raises(ExternalToolError):
        service.save_config(full_config(tmp_path / "launcher"))
    with pytest.raises(ExternalToolError):
        service.launch(ExternalToolLaunchRequest(action="ssh", environment_alias="prod", dry_run=True), repo)


def test_non_mac_local_request_reports_unavailable_and_refuses_real_launch(tmp_path, monkeypatch) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    executable = tmp_path / "launcher"
    executable.touch(mode=0o700)
    client.put("/api/external-tools/config", json=full_config(executable))
    add_target(repo)
    monkeypatch.setattr("ops_agent.external_tools.sys.platform", "linux")
    availability = client.get("/api/external-tools/config").json()["availability"]
    assert availability["local"] is True
    assert availability["available"] is False
    assert client.post("/api/external-tools/launch", json={"action": "ssh", "environment_alias": "prod"}).status_code == 400


@pytest.mark.parametrize("field", ["alias", "address", "ssh_user"])
@pytest.mark.parametrize("action", ["ssh", "sftp"])
def test_target_options_are_refused_before_resolution(tmp_path, monkeypatch, field, action) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    executable = tmp_path / "launcher"
    executable.touch(mode=0o700)
    client.put("/api/external-tools/config", json=full_config(executable))
    target = add_target(repo, **{field: "-oProxyCommand=untrusted"})
    monkeypatch.setattr(ExternalToolService, "_resolve_ssh_alias", staticmethod(lambda *args: pytest.fail("must not resolve")))
    response = client.post("/api/external-tools/launch", json={"action": action, "server_target_id": target.id, "dry_run": True})
    assert response.status_code == 400


@pytest.mark.parametrize("host", ["2001:db8::1", "[2001:db8::1]"])
def test_sftp_percent_encodes_user_and_preserves_ipv6(tmp_path, monkeypatch, host) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    executable = tmp_path / "launcher"
    executable.touch(mode=0o700)
    client.put("/api/external-tools/config", json=full_config(executable))
    target = add_target(repo, address=host, ssh_user="deploy@corp:team/?#%")
    response = client.post("/api/external-tools/launch", json={"action": "sftp", "server_target_id": target.id, "dry_run": True})
    assert response.status_code == 200
    assert response.json()["effective_argv"][-1] == "sftp://deploy%40corp%3Ateam%2F%3F%23%25@[2001:db8::1]:2222"


@pytest.mark.parametrize("proxy", ["proxyjump", "proxycommand"])
@pytest.mark.parametrize("alias_target", [True, False])
def test_sftp_rejects_proxy_settings_but_ssh_preserves_alias(tmp_path, monkeypatch, proxy, alias_target) -> None:
    client, repo = make_client(tmp_path, monkeypatch)
    executable = tmp_path / "launcher"
    executable.touch(mode=0o700)
    client.put("/api/external-tools/config", json=full_config(executable))
    target = add_target(repo, address=None if alias_target else "server.example")
    monkeypatch.setattr(ExternalToolService, "_resolve_ssh_alias", staticmethod(lambda alias: {"hostname": "resolved.example", "user": "deploy", "port": "22", proxy: "jump.example"}))
    response = client.post("/api/external-tools/launch", json={"action": "sftp", "server_target_id": target.id, "dry_run": True})
    assert response.status_code == 400
    assert "ProxyJump" in response.text if proxy == "proxyjump" else "ProxyCommand" in response.text
    if alias_target:
        ssh = client.post("/api/external-tools/launch", json={"action": "ssh", "server_target_id": target.id, "dry_run": True})
        assert ssh.status_code == 200
        assert ssh.json()["effective_argv"][-1] == "prod"


@pytest.mark.parametrize("directive", ['Match exec "never execute"', 'Match !exec "never execute"', 'Match exec="never execute"'])
def test_ssh_config_snapshot_refuses_match_exec_in_includes(tmp_path, monkeypatch, directive) -> None:
    config = tmp_path / "config"
    included = tmp_path / "included.conf"
    config.write_text("Host prod\n  HostName resolved.example\nInclude included.conf\n")
    included.write_text(directive + "\n  User deploy\n")
    monkeypatch.setattr("ops_agent.external_tools.subprocess.run", lambda *args, **kwargs: pytest.fail("Match exec must never run"))
    with pytest.raises(ExternalToolError, match="Match exec"):
        ExternalToolService._ssh_config_text(config, tmp_path)


def test_ssh_g_uses_private_snapshot_with_user_config_and_cleans_it(tmp_path, monkeypatch) -> None:
    ssh_folder = tmp_path / ".ssh"
    ssh_folder.mkdir()
    user_config = ssh_folder / "config"
    original = "Host prod\n  HostName resolved.example\n  User deploy\n  Port 2200\n  ProxyJump jump.example\n"
    user_config.write_text(original)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    snapshots = []

    def fake_run(argv, **kwargs):
        snapshot = Path(argv[3])
        snapshots.append(snapshot)
        assert original in snapshot.read_text()
        assert snapshot.stat().st_mode & 0o777 == 0o600
        assert "CanonicalizeHostname=no" in argv
        assert kwargs["timeout"] == 3
        return SimpleNamespace(returncode=0, stdout="hostname resolved.example\nuser deploy\nport 2200\nproxyjump jump.example\nproxycommand none\n")

    monkeypatch.setattr("ops_agent.external_tools.subprocess.run", fake_run)
    resolved = _REAL_ALIAS_RESOLVER("prod")
    assert resolved["proxyjump"] == "jump.example"
    assert resolved["hostname"] == "resolved.example"
    assert user_config.read_text() == original
    assert snapshots and not snapshots[0].exists()


def test_ssh_g_refuses_match_exec_without_invoking_ssh(tmp_path, monkeypatch) -> None:
    ssh_folder = tmp_path / ".ssh"
    ssh_folder.mkdir()
    (ssh_folder / "config").write_text('Match exec "never run"\n  HostName resolved.example\n')
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    monkeypatch.setattr("ops_agent.external_tools.subprocess.run", lambda *args, **kwargs: pytest.fail("must not run SSH"))
    with pytest.raises(ExternalToolError, match="Match exec"):
        _REAL_ALIAS_RESOLVER("prod")


def test_snapshot_keeps_conditional_include_and_copies_nested_files(tmp_path) -> None:
    config = tmp_path / "config"
    nested = tmp_path / "nested.conf"
    child = tmp_path / "child.conf"
    snapshot_dir = tmp_path / "private"
    snapshot_dir.mkdir(mode=0o700)
    config.write_text("Host prod\n  Include child.conf\nHost other\n  User fallback\n")
    child.write_text("Include nested.conf\n  User deploy\n")
    nested.write_text("  HostName resolved.example\n")
    snapshot = ExternalToolService._ssh_config_text(config, tmp_path, snapshot_dir=snapshot_dir)
    lines = snapshot.splitlines()
    assert lines[0] == "Host prod"
    assert lines[1].startswith("Include ")
    assert "User deploy" not in snapshot  # It remains conditional, not flattened into a Host block.
    copied_child = Path(shlex.split(lines[1])[1])
    assert copied_child.parent == snapshot_dir
    copied_nested = Path(shlex.split(copied_child.read_text().splitlines()[0])[1])
    assert copied_nested.read_text() == nested.read_text()
    assert copied_child.stat().st_mode & 0o777 == 0o600
    assert copied_nested.stat().st_mode & 0o777 == 0o600
    assert child.read_text() == "Include nested.conf\n  User deploy\n"


@pytest.mark.parametrize("failure", ["exit", "timeout"])
def test_ssh_alias_resolution_failure_cleans_snapshot(tmp_path, monkeypatch, failure) -> None:
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    monkeypatch.setattr(ExternalToolService, "_ssh_config_text", staticmethod(lambda *args, **kwargs: ""))
    snapshots = []

    def fake_run(argv, **kwargs):
        snapshots.append(Path(argv[3]))
        if failure == "timeout":
            raise subprocess.TimeoutExpired(argv, 3, stderr="private-password")
        return SimpleNamespace(returncode=1, stdout="", stderr="private-password")

    monkeypatch.setattr("ops_agent.external_tools.subprocess.run", fake_run)
    with pytest.raises(ExternalToolError) as error:
        _REAL_ALIAS_RESOLVER("prod")
    assert "private-password" not in str(error.value)
    assert snapshots and not snapshots[0].exists()


def test_loopback_request_injection_and_direct_alias_option_safety(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("ops_agent.external_tools.sys.platform", "darwin")
    request = Request({"type": "http", "client": ("::1", 50000), "headers": [(b"origin", b"http://localhost:5173")]})
    service = ExternalToolService(tmp_path / "config.json")
    assert service.availability(request)["available"] is True
    monkeypatch.setattr("ops_agent.external_tools.subprocess.run", lambda *args, **kwargs: pytest.fail("must not run SSH"))
    with pytest.raises(ExternalToolError):
        _REAL_ALIAS_RESOLVER("-oProxyCommand=unsafe")


def test_select_path_returns_picked_path(tmp_path, monkeypatch) -> None:
    client, _ = make_client(tmp_path, monkeypatch)
    monkeypatch.setattr(
        "ops_agent.external_tools.select_local_path",
        lambda: "/Applications/Example.app",
    )
    response = client.post("/api/external-tools/select-path")
    assert response.status_code == 200
    assert response.json() == {"path": "/Applications/Example.app"}


def test_select_path_returns_null_when_cancelled(tmp_path, monkeypatch) -> None:
    client, _ = make_client(tmp_path, monkeypatch)
    monkeypatch.setattr("ops_agent.external_tools.select_local_path", lambda: None)
    response = client.post("/api/external-tools/select-path")
    assert response.status_code == 200
    assert response.json() == {"path": None}


def test_select_path_rejects_non_local_clients(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path / "data"))
    remote = TestClient(create_app(repo=FakeRepo()), client=("10.0.0.8", 50000))
    monkeypatch.setattr(
        "ops_agent.external_tools.select_local_path",
        lambda: pytest.fail("remote clients must not open the picker"),
    )
    assert remote.post("/api/external-tools/select-path").status_code == 403
