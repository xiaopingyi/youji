from pathlib import Path

import pytest

from ops_agent import ssh_config


@pytest.mark.skipif(not Path("/usr/bin/ssh").exists(), reason="需要系统 ssh")
def test_resolve_alias_and_include(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    ssh_dir = home / ".ssh"
    ssh_dir.mkdir(parents=True)
    (ssh_dir / "alpha_key").write_text("test")
    (ssh_dir / "extra.conf").write_text(
        "Host included\n  HostName 127.0.0.3\n  User carol\n  Port 2203\n"
    )
    (ssh_dir / "config").write_text(
        "Include ~/.ssh/extra.conf\n"
        "Host alpha\n"
        "  HostName 127.0.0.1\n"
        "  User alice\n"
        "  Port 2201\n"
        "  IdentityFile ~/.ssh/alpha_key\n"
    )
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))

    aliases = ssh_config.list_aliases()
    assert "alpha" in aliases
    assert "included" in aliases

    host = ssh_config.resolve_alias("alpha")
    assert host.alias == "alpha"
    assert host.hostname == "127.0.0.1"
    assert host.user == "alice"
    assert host.port == 2201
    assert host.identity_file is not None
    assert host.identity_file.endswith("alpha_key")


@pytest.mark.skipif(not Path("/usr/bin/ssh").exists(), reason="需要系统 ssh")
def test_match_exec_is_refused(tmp_path: Path, monkeypatch) -> None:
    home = tmp_path / "home"
    ssh_dir = home / ".ssh"
    ssh_dir.mkdir(parents=True)
    (ssh_dir / "config").write_text(
        "Host unsafe\n"
        "  HostName 127.0.0.1\n"
        "Match exec \"true\"\n"
        "  User root\n"
    )
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))

    with pytest.raises(ssh_config.SshConfigError):
        ssh_config.resolve_alias("unsafe")
