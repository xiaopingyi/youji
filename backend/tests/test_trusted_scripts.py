"""受信脚本：只允许执行本轮已审批写入的文件。"""

from __future__ import annotations

from types import SimpleNamespace

from core.policy.contracts import PolicyContext
from core.run_context import CURRENT_RUN_ID
from ops_agent.extensions.ops_policy import OpsPolicyProvider
from ops_agent.ops import trusted_scripts
from ops_agent.tools import build_run_shell_tool


def test_trusted_script_path_parsing() -> None:
    assert (
        trusted_scripts.trusted_script_path(
            "cd /tmp && python3 mscheck.py 2>&1 | tail -20"
        )
        == "/tmp/mscheck.py"
    )
    assert trusted_scripts.trusted_script_path("bash /tmp/run.sh") == "/tmp/run.sh"
    assert trusted_scripts.trusted_script_path("python3 -c 'print(1)'") is None
    assert (
        trusted_scripts.trusted_script_path(
            "cd /opt/app && python3 -m venv .venv"
        )
        is None
    )
    assert trusted_scripts.trusted_script_path("rm -rf /tmp/x.py") is None
    assert (
        trusted_scripts.trusted_script_path("python3 /tmp/a.py && rm -rf /tmp")
        is None
    )


def test_trusted_script_execution_skips_unresolved_ask() -> None:
    tool = build_run_shell_tool()
    settings = SimpleNamespace(command_policy={}, tool_policy=None)
    provider = OpsPolicyProvider()
    command = "cd /tmp && python3 mscheck.py 2>&1 | tail -20"

    token_run = CURRENT_RUN_ID.set("run-trusted")
    try:
        trusted_scripts.remember("run-trusted", "nas", "/tmp/mscheck.py")
        verdict = provider.decide(
            tool,
            {"host": "nas", "command": command},
            PolicyContext(settings=settings, permission_mode="full"),
        )
        assert verdict is not None
        assert verdict.effect == "allow"
        assert verdict.code == "trusted_script"

        other = provider.decide(
            tool,
            {"host": "nas", "command": "cd /tmp && python3 other.py"},
            PolicyContext(settings=settings, permission_mode="full"),
        )
        assert other is not None
        assert other.effect == "ask"
        assert other.code == "policy_unresolved"
    finally:
        CURRENT_RUN_ID.reset(token_run)
        trusted_scripts.forget_run("run-trusted")


def test_trust_is_scoped_by_run_and_host() -> None:
    trusted_scripts.remember("run-a", "nas", "/tmp/a.py")
    assert trusted_scripts.is_trusted("run-a", "nas", "/tmp/a.py")
    assert not trusted_scripts.is_trusted("run-b", "nas", "/tmp/a.py")
    assert not trusted_scripts.is_trusted("run-a", "other", "/tmp/a.py")
    trusted_scripts.forget("run-a", "nas", "/tmp/a.py")
    assert not trusted_scripts.is_trusted("run-a", "nas", "/tmp/a.py")
    trusted_scripts.forget_run("run-a")

def test_compound_command_with_trusted_script_is_allowed() -> None:
    tool = build_run_shell_tool()
    settings = SimpleNamespace(command_policy={}, tool_policy=None)
    provider = OpsPolicyProvider()
    command = (
        "cd /tmp && echo '=== moviepilot ===' ; "
        "python3 pgq.py 127.0.0.1 5432 moviepilot u p 'select count(*) from site'"
    )

    token_run = CURRENT_RUN_ID.set("run-compound")
    try:
        trusted_scripts.remember("run-compound", "nas", "/tmp/pgq.py")
        verdict = provider.decide(
            tool,
            {"host": "nas", "command": command},
            PolicyContext(settings=settings, permission_mode="full"),
        )
        assert verdict is not None
        assert verdict.effect == "allow"
        assert verdict.code == "trusted_script"
    finally:
        CURRENT_RUN_ID.reset(token_run)
        trusted_scripts.forget_run("run-compound")


def test_compound_command_with_substitution_still_asks() -> None:
    tool = build_run_shell_tool()
    settings = SimpleNamespace(command_policy={}, tool_policy=None)
    provider = OpsPolicyProvider()
    command = (
        "cd /opt/app && echo start ; "
        'GR_COOKIE="$(grep -v ^# cookies.txt)" python3 checkin.py'
    )

    token_run = CURRENT_RUN_ID.set("run-subst")
    try:
        trusted_scripts.remember("run-subst", "nas", "/opt/app/checkin.py")
        verdict = provider.decide(
            tool,
            {"host": "nas", "command": command},
            PolicyContext(settings=settings, permission_mode="full"),
        )
        assert verdict is not None
        assert verdict.effect == "ask"
    finally:
        CURRENT_RUN_ID.reset(token_run)
        trusted_scripts.forget_run("run-subst")


def test_psql_readonly_with_combined_flags_is_proven() -> None:
    from core.shell_readonly import readonly_shell_command_deep

    assert readonly_shell_command_deep(
        'docker exec pgsql psql -U moviepilot -d moviepilot -tAc "select count(*) from site"'
    )
    assert not readonly_shell_command_deep(
        'docker exec pgsql psql -U moviepilot -d moviepilot -tAc "delete from site"'
    )

def test_trust_follows_session_across_runs() -> None:
    from types import SimpleNamespace

    from core.run_context import CURRENT_REPO

    class _Repo:
        def get_run(self, run_id: str) -> SimpleNamespace:
            return SimpleNamespace(session_id="session-1")

    token_repo = CURRENT_REPO.set(_Repo())
    token_run = CURRENT_RUN_ID.set("run-1")
    try:
        trusted_scripts.remember("run-1", "nas", "/tmp/shared.py")
    finally:
        CURRENT_RUN_ID.reset(token_run)

    token_run2 = CURRENT_RUN_ID.set("run-2")
    try:
        assert trusted_scripts.is_trusted("run-2", "nas", "/tmp/shared.py")
    finally:
        CURRENT_RUN_ID.reset(token_run2)
        CURRENT_REPO.reset(token_repo)