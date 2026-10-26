from types import SimpleNamespace
from unittest.mock import MagicMock

from ops_agent.config import Settings
from ops_agent.diagnosis import SYSTEM_PROMPT, diagnose


def test_diagnose_calls_llm_and_parses_json() -> None:
    client = MagicMock()
    client.chat.completions.create.return_value = SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(
                    content=(
                        '{"severity":"high",'
                        '"summary":"磁盘使用率达到92%",'
                        '"next_action":"检查大文件并释放磁盘空间"}'
                    )
                )
            )
        ]
    )
    settings = Settings(
        base_url="https://llm.example/v1",
        api_key="test-key",
        model="qwen3:4b",
    )

    result = diagnose(
        "服务器磁盘使用率达到92%",
        client=client,
        settings=settings,
    )

    assert result.severity == "high"
    assert result.summary == "磁盘使用率达到92%"
    assert result.next_action == "检查大文件并释放磁盘空间"

    request = client.chat.completions.create.call_args.kwargs
    assert request["model"] == "qwen3:4b"
    assert request["temperature"] == 0
    assert request["max_tokens"] == 512
    assert "reasoning_effort" not in request
    assert request["response_format"] == {"type": "json_object"}
    assert request["messages"] == [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": "服务器磁盘使用率达到92%"},
    ]
