from types import SimpleNamespace

from core.metering import usage_from_response


def test_usage_prefers_provider_values() -> None:
    response = SimpleNamespace(
        usage=SimpleNamespace(prompt_tokens=10, completion_tokens=5, total_tokens=15)
    )

    result = usage_from_response(
        response, messages=[{"role": "user", "content": "hello"}], completion_text="hi"
    )

    assert result == {
        "prompt_tokens": 10,
        "completion_tokens": 5,
        "total_tokens": 15,
        "usage_source": "provider",
    }


def test_usage_falls_back_to_estimation() -> None:
    response = SimpleNamespace(usage=None)

    result = usage_from_response(
        response,
        messages=[{"role": "user", "content": "磁盘满了怎么办"}],
        completion_text="先检查磁盘",
    )

    assert result["usage_source"] == "estimated"
    assert result["prompt_tokens"] >= 1
    assert result["total_tokens"] == result["prompt_tokens"] + result["completion_tokens"]
