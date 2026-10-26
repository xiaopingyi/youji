import pytest
from fastapi.testclient import TestClient
from test_sqlite import make_sqlite_repo

from ops_agent.api import create_app
from ops_agent.command_policy import PolicySnapshot, decide_structured_tool
from ops_agent.config import ServerTarget, Settings
from ops_agent.container_tools import build_container_tools
from core.policy.gate import evaluate_tool_call


def _settings(snapshot=None) -> Settings:
    return Settings(
        target_hosts=("hw-253",),
        server_targets=(ServerTarget(alias="hw-253", address="10.0.0.1"),),
        command_policy=snapshot or _snapshot(),
    )


def _rule(
    *,
    tools,
    matcher,
    effect="deny",
    rule_id="r1",
    name="测试规则",
    host_scope=None,
):
    return {
        "id": rule_id,
        "name": name,
        "effect": effect,
        "tools": list(tools),
        "host_scope": host_scope or {},
        "matcher": matcher,
        "reason": "测试",
        "version": 1,
        "created_at": "2026-01-01T00:00:00+00:00",
    }


def _snapshot(rules=(), **overrides):
    return PolicySnapshot.from_dict(
        {
            "revision": 1,
            "enforcement": "enforce",
            "strict": False,
            "enabled": True,
            "rules": list(rules),
            **overrides,
        }
    )


def _decide(tool, arguments, rules=(), **overrides):
    return decide_structured_tool(
        tool=tool,
        host="hw-253",
        arguments=arguments,
        mode="full",
        unattended=False,
        snapshot=_snapshot(rules, **overrides),
    )


def test_container_tool_flags_and_commands(monkeypatch) -> None:
    tools = build_container_tools()
    assert tools["docker_ps"].read_only is True
    assert tools["docker_container_action"].requires_approval is True
    assert tools["docker_container_action"].read_only is False
    assert tools["k8s_delete_pod"].destructive is True
    assert tools["k8s_rollout"].requires_approval is True

    calls = []

    def fake_run_remote(target, alias, command, **kwargs):
        calls.append(command)
        return "ok"

    monkeypatch.setattr("ops_agent.container_tools.run_remote", fake_run_remote)
    settings = _settings()

    tools["docker_container_action"].runner(
        {"host": "hw-253", "container": "web", "action": "restart"}, settings
    )
    assert calls[-1] == "docker restart web"

    tools["docker_container_action"].runner(
        {"host": "hw-253", "container": "web", "action": "remove"}, settings
    )
    assert calls[-1] == "docker rm web"

    tools["docker_ps"].runner({"host": "hw-253", "all": True, "limit": 10}, settings)
    assert calls[-1].startswith("docker ps ") and calls[-1].endswith(" -a")

    tools["docker_logs"].runner(
        {"host": "hw-253", "container": "web", "lines": 50, "timestamps": True},
        settings,
    )
    assert calls[-1] == "docker logs --tail 50 --timestamps web"

    tools["k8s_get"].runner(
        {
            "host": "hw-253",
            "kind": "pods",
            "namespace": "prod",
            "label_selector": "app=web",
        },
        settings,
    )
    assert calls[-1] == "kubectl get pods -n prod -l app=web -o wide"

    tools["k8s_logs"].runner(
        {"host": "hw-253", "pod": "web-1", "namespace": "prod", "lines": 40},
        settings,
    )
    assert calls[-1] == "kubectl logs -n prod web-1 --tail 40"

    tools["k8s_rollout"].runner(
        {
            "host": "hw-253",
            "deployment": "web",
            "namespace": "prod",
            "action": "scale",
            "replicas": 3,
        },
        settings,
    )
    assert calls[-1] == "kubectl scale deployment/web --replicas=3 -n prod"

    tools["k8s_delete_pod"].runner(
        {"host": "hw-253", "pod": "web-1", "namespace": "prod"}, settings
    )
    assert calls[-1] == "kubectl delete pod web-1 -n prod --wait=false"


def test_container_tool_validation(monkeypatch) -> None:
    tools = build_container_tools()
    settings = _settings()
    monkeypatch.setattr(
        "ops_agent.container_tools.run_remote",
        lambda *args, **kwargs: "ok",
    )
    with pytest.raises(ValueError):
        tools["docker_container_action"].runner(
            {"host": "hw-253", "container": "web; rm -rf /", "action": "restart"},
            settings,
        )
    with pytest.raises(ValueError):
        tools["docker_container_action"].runner(
            {"host": "hw-253", "container": "web", "action": "exec"}, settings
        )
    with pytest.raises(ValueError):
        tools["k8s_get"].runner({"host": "hw-253", "kind": "secrets"}, settings)
    with pytest.raises(ValueError):
        tools["k8s_rollout"].runner(
            {
                "host": "hw-253",
                "deployment": "web",
                "action": "scale",
                "replicas": 500,
            },
            settings,
        )
    with pytest.raises(ValueError):
        tools["k8s_logs"].runner(
            {"host": "hw-253", "pod": "Web_1"}, settings
        )
    with pytest.raises(ValueError):
        tools["k8s_rollout"].runner(
            {
                "host": "hw-253",
                "deployment": "web",
                "action": "scale",
            },
            settings,
        )


def test_docker_policy_and_system_rules() -> None:
    rules = [
        _rule(
            tools=["docker_container_action"],
            matcher={"containers": ["web*"]},
            effect="deny",
        )
    ]
    denied = _decide(
        "docker_container_action",
        {"host": "hw-253", "container": "web-api", "action": "restart"},
        rules,
    )
    assert denied.effect == "deny"
    assert denied.code == "user_rule_denied"

    allowed = _decide(
        "docker_container_action",
        {"host": "hw-253", "container": "cache", "action": "restart"},
        rules,
    )
    assert allowed.effect == "allow"

    removed = _decide(
        "docker_container_action",
        {"host": "hw-253", "container": "web", "action": "remove"},
    )
    assert removed.effect == "ask"
    assert removed.code == "system_docker_remove"

    stopped = _decide(
        "docker_container_action",
        {"host": "hw-253", "container": "web", "action": "stop"},
    )
    assert stopped.effect == "ask"
    assert stopped.code == "system_docker_stop"


def test_kubernetes_policy_and_system_rules() -> None:
    rules = [
        _rule(
            tools=["k8s_rollout", "k8s_delete_pod"],
            matcher={"namespaces": ["prod"], "names": ["api-*"]},
            effect="ask",
        )
    ]
    asked = _decide(
        "k8s_rollout",
        {
            "host": "hw-253",
            "deployment": "api-web",
            "namespace": "prod",
            "action": "restart",
        },
        rules,
    )
    assert asked.effect == "ask"
    assert asked.code == "user_rule_ask"

    other_namespace = _decide(
        "k8s_rollout",
        {
            "host": "hw-253",
            "deployment": "api-web",
            "namespace": "dev",
            "action": "restart",
        },
        rules,
    )
    assert other_namespace.effect == "allow"

    system_delete = _decide(
        "k8s_delete_pod",
        {"host": "hw-253", "pod": "coredns-1", "namespace": "kube-system"},
    )
    assert system_delete.effect == "deny"
    assert system_delete.code == "system_k8s_system_namespace"

    pod_delete = _decide(
        "k8s_delete_pod",
        {"host": "hw-253", "pod": "web-1", "namespace": "prod"},
    )
    assert pod_delete.effect == "ask"
    assert pod_delete.code == "system_k8s_delete_pod"

    scale_zero = _decide(
        "k8s_rollout",
        {
            "host": "hw-253",
            "deployment": "web",
            "namespace": "prod",
            "action": "scale",
            "replicas": 0,
        },
    )
    assert scale_zero.effect == "ask"
    assert scale_zero.code == "system_k8s_scale_zero"


def test_container_gate_modes_and_readonly() -> None:
    tools = build_container_tools()
    settings = _settings()

    read_only = evaluate_tool_call(
        tools["k8s_get"],
        {"host": "hw-253", "kind": "pods"},
        permission_mode="auto",
        settings=settings,
    )
    assert read_only.effect == "allow"

    auto = evaluate_tool_call(
        tools["docker_container_action"],
        {"host": "hw-253", "container": "web", "action": "restart"},
        permission_mode="auto",
        settings=settings,
    )
    assert auto.effect == "ask"

    full = evaluate_tool_call(
        tools["docker_container_action"],
        {"host": "hw-253", "container": "web", "action": "restart"},
        permission_mode="full",
        settings=settings,
    )
    assert full.effect == "allow"

    ask_snapshot = _snapshot(
        [
            _rule(
                tools=["docker_container_action"],
                matcher={"containers": ["web"]},
                effect="ask",
            )
        ]
    )
    ask_with_lease = evaluate_tool_call(
        tools["docker_container_action"],
        {"host": "hw-253", "container": "web", "action": "restart"},
        permission_mode="auto",
        settings=_settings(ask_snapshot),
        lease_id="lease-1",
    )
    assert ask_with_lease.effect == "ask"

    deny_snapshot = _snapshot(
        [
            _rule(
                tools=["docker_container_action"],
                matcher={"containers": ["web"]},
                effect="deny",
            )
        ]
    )
    denied = evaluate_tool_call(
        tools["docker_container_action"],
        {"host": "hw-253", "container": "web", "action": "restart"},
        permission_mode="full",
        settings=_settings(deny_snapshot),
    )
    assert denied.effect == "deny"


def test_container_api_rule_and_test(tmp_path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    client = TestClient(create_app(repo=repo))

    created = client.post(
        "/api/settings/command-policy/rules",
        json={
            "name": "禁止删除 web 容器",
            "effect": "deny",
            "tools": ["docker_container_action"],
            "matcher": {"containers": ["web*"]},
            "reason": "测试",
        },
    )
    assert created.status_code == 201
    assert created.json()["tools"] == ["docker_container_action"]

    tested = client.post(
        "/api/settings/command-policy/test",
        json={
            "tool": "docker_container_action",
            "mode": "full",
            "arguments": {
                "host": "hw-253",
                "container": "web-api",
                "action": "restart",
            },
        },
    )
    assert tested.status_code == 200
    body = tested.json()
    assert body["decision"]["decision"] == "deny"
    assert "docker_container_action web-api" == body["decision"]["command_preview"]

    k8s_tested = client.post(
        "/api/settings/command-policy/test",
        json={
            "tool": "k8s_delete_pod",
            "mode": "full",
            "arguments": {
                "host": "hw-253",
                "pod": "coredns-1",
                "namespace": "kube-system",
            },
        },
    )
    assert k8s_tested.status_code == 200
    assert k8s_tested.json()["decision"]["decision"] == "deny"
    assert (
        k8s_tested.json()["decision"]["code"] == "system_k8s_system_namespace"
    )
