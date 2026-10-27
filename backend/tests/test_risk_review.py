import json

from fakes import FakeRepo
from test_context_engine import make_client, text_response

from ops_agent.config import Settings
from core.executor import _handle_suspension
from ops_agent.risk_review import review_command
from ops_agent.tools import Tool

REVIEW = {
    "risk": "high",
    "summary": "脚本会递归删除 /opt/app。",
    "categories": ["destructive"],
    "evidence": ["shutil.rmtree('/opt/app')"],
    "recommendation": "deny",
    "confidence": "high",
}


def _settings() -> Settings:
    return Settings(
        model="fake-model",
        target_hosts=("hw-253",),
        command_policy={
            "revision": 0,
            "enforcement": "enforce",
            "strict": False,
            "enabled": True,
            "rules": [],
        },
    )


def test_review_command_parses_json_and_fences() -> None:
    client = make_client(text_response(json.dumps(REVIEW)))
    result = review_command(
        client=client,
        settings=_settings(),
        tool="run_shell",
        host="hw-253",
        command="python -c \"import shutil; shutil.rmtree('/opt/app')\"",
        parser_status="unresolved",
        mode="full",
    )
    assert result is not None
    assert result["status"] == "ok"
    assert result["risk"] == "high"
    assert result["recommendation"] == "deny"
    assert result["advisory"] is True
    assert result["prompt_version"] == "risk-review-2"
    assert result["risk_raw"] == "high"
    assert result["history_count"] == 0

    fenced = make_client(text_response("```json\n" + json.dumps(REVIEW) + "\n```"))
    fenced_result = review_command(
        client=fenced,
        settings=_settings(),
        tool="run_shell",
        host="hw-253",
        command="python -c 'print(1)'",
        parser_status="unresolved",
        mode="full",
    )
    assert fenced_result is not None
    assert fenced_result["status"] == "ok"
    assert fenced_result["risk"] == "high"


def test_review_command_invalid_output_is_unavailable() -> None:
    client = make_client(text_response("这不是 JSON"))
    result = review_command(
        client=client,
        settings=_settings(),
        tool="run_shell",
        host="hw-253",
        command="python -c 'print(1)'",
        parser_status="unresolved",
        mode="full",
    )
    assert result is not None
    assert result["status"] == "unavailable"
    assert result["risk"] == "unknown"
    assert "JSON" in result["error"]


def test_suspension_stores_risk_review() -> None:
    repo = FakeRepo()
    session = repo.create_session("风险审查")
    run = repo.create_run(session.id, "执行脚本")
    run.status = "running"
    tool = Tool(
        name="run_shell",
        description="任意 Shell",
        parameters={
            "type": "object",
            "properties": {"host": {"type": "string"}, "command": {"type": "string"}},
            "required": ["host", "command"],
        },
        runner=lambda arguments, settings: "ok",
        requires_approval=True,
        read_only=False,
        destructive=True,
    )
    client = make_client(text_response(json.dumps(REVIEW)))
    last_message = {
        "tool_calls": [
            {
                "id": "c1",
                "function": {
                    "name": "run_shell",
                    "arguments": json.dumps(
                        {
                            "host": "hw-253",
                            "command": "python -c \"import shutil; shutil.rmtree('/opt/app')\"",
                        }
                    ),
                },
            }
        ]
    }
    _handle_suspension(
        run,
        last_message,
        repo=repo,
        tools={"run_shell": tool},
        settings=_settings(),
        permission_mode="full",
        client=client,
    )
    approvals = repo.list_approvals(run.id)
    assert approvals
    review = approvals[0].risk_review
    assert review["status"] == "ok"
    assert review["risk"] == "high"
    events = [e for e in repo.list_events(run.id) if e.kind == "approval_required"]
    assert events
    assert events[0].payload["risk_review"]["risk"] == "high"
    assert events[0].payload["risk_level"] == "high"
    assert events[0].payload["risk_source"] == "policy"
    assert events[0].payload["risk_label"] == "高风险"
