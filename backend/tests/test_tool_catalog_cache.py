import threading
import time

from fakes import FakeRepo

from core.secret_store import SecretBox
from ops_agent.api_deps import ApiDeps


def make_deps(tmp_path):
    return ApiDeps(repo=FakeRepo(), secret_box=SecretBox(tmp_path / "settings.key"))


def wait_until(predicate, timeout=2.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return False


def test_catalog_reuses_mcp_snapshot_until_invalidated(tmp_path, monkeypatch):
    deps = make_deps(tmp_path)
    calls = []

    def build():
        calls.append(1)
        return {}, []

    monkeypatch.setattr(deps, "_build_mcp_tools", build)

    deps.tool_catalog_payload()
    deps.tool_catalog_payload()
    assert len(calls) == 1

    deps.invalidate_tool_catalog()
    deps.tool_catalog_payload()
    assert len(calls) == 1

    monkeypatch.setattr(deps, "_start_mcp_refresh", lambda: None)
    deps.invalidate_mcp_catalog()
    deps.tool_catalog_payload()
    assert len(calls) == 2


def test_prewarm_builds_snapshot_without_blocking(tmp_path, monkeypatch):
    deps = make_deps(tmp_path)
    started = threading.Event()
    release = threading.Event()

    def build():
        started.set()
        release.wait(2)
        return {}, []

    monkeypatch.setattr(deps, "_build_mcp_tools", build)

    deps.prewarm_tool_catalog()
    assert started.wait(1)
    assert deps._mcp_built is False
    release.set()
    assert wait_until(lambda: deps._mcp_built)


def test_expired_snapshot_returns_stale_and_refreshes_in_background(
    tmp_path, monkeypatch
):
    deps = make_deps(tmp_path)
    monkeypatch.setattr(deps, "_build_mcp_tools", lambda: ({}, []))
    deps.tool_catalog_payload()
    assert deps._mcp_built

    refreshes = []
    monkeypatch.setattr(deps, "_start_mcp_refresh", lambda: refreshes.append(1))
    with deps._catalog_lock:
        deps._mcp_expires_at = 0.0
        deps._catalog_payload = None

    started = time.monotonic()
    payload = deps.tool_catalog_payload()

    assert time.monotonic() - started < 1
    assert refreshes == [1]
    assert payload["tools"]


def test_concurrent_first_calls_build_mcp_once(tmp_path, monkeypatch):
    deps = make_deps(tmp_path)
    calls = []

    def build():
        calls.append(1)
        time.sleep(0.05)
        return {}, []

    monkeypatch.setattr(deps, "_build_mcp_tools", build)

    threads = [
        threading.Thread(target=deps.tool_catalog_payload) for _ in range(4)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert len(calls) == 1
