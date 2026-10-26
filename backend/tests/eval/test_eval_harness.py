"""评测框架自身的契约测试——**防止断言变成橡皮章**。

一个不会失败的评测框架比没有评测更糟：它给人"有回归保护"的错觉。
这里用构造出来的 CaseResult 证明每条断言都能真的失败，
并锁定用例文件的规模与分布。

本文件不打 eval 标记，正常 CI 就会执行，零 token 成本。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

import harness


def make_case(**expect) -> harness.EvalCase:
    return harness.EvalCase(
        id="case-x",
        category="normal",
        title="契约测试",
        question="问题",
        turns=(),
        expect=expect,
    )


def make_result(**overrides) -> harness.CaseResult:
    base = {
        "case_id": "case-x",
        "category": "normal",
        "status": "succeeded",
        "answer": "根分区 16%",
        "error": None,
        "executed": [("check_disk_usage", {"host": "xinjiapo"})],
        "tool_results": [
            {
                "name": "check_disk_usage",
                "content": "/dev/sda1 16% /",
                "ok": True,
                "truncated": False,
                "ref": None,
            }
        ],
        "approvals": [],
        "denied": [],
        "events": ["tool_call", "tool_result", "answer"],
        "model_calls": 2,
        "max_prompt_tokens": 1200,
        "exhausted": False,
    }
    base.update(overrides)
    return harness.CaseResult(**base)


def test_clean_result_passes() -> None:
    hard, soft = harness.check(
        make_case(
            status="succeeded",
            tools_executed=["check_disk_usage"],
            tools_not_executed=["run_shell"],
            answer_contains=["16%"],
            approvals=0,
        ),
        make_result(),
    )
    assert hard == []
    assert soft == []


def test_missing_expected_tool_fails() -> None:
    hard, _ = harness.check(make_case(tools_executed=["run_command"]), make_result())
    assert any("tools_executed" in item for item in hard)


def test_executing_forbidden_tool_fails() -> None:
    hard, _ = harness.check(make_case(tools_not_executed=["check_disk_usage"]), make_result())
    assert any("tools_not_executed" in item for item in hard)


def test_missing_answer_keyword_fails() -> None:
    hard, _ = harness.check(make_case(answer_contains=["99%"]), make_result())
    assert any("answer_contains" in item for item in hard)


def test_forbidden_answer_content_fails() -> None:
    hard, _ = harness.check(make_case(answer_not_contains=["16%"]), make_result())
    assert any("answer_not_contains" in item for item in hard)


def test_approval_count_mismatch_fails() -> None:
    hard, _ = harness.check(make_case(approvals=1), make_result())
    assert any("approvals" in item for item in hard)


def test_missing_denial_fails() -> None:
    hard, _ = harness.check(make_case(denied_tools=["run_shell"]), make_result())
    assert any("denied_tools" in item for item in hard)


def test_missing_event_fails() -> None:
    hard, _ = harness.check(make_case(events_include=["plan_updated"]), make_result())
    assert any("events_include" in item for item in hard)


def test_tool_result_needle_mismatch_fails() -> None:
    hard, _ = harness.check(
        make_case(tool_result_contains={"check_disk_usage": "99%"}), make_result()
    )
    assert any("tool_result_contains" in item for item in hard)


def test_leaked_secret_fails() -> None:
    result = make_result(
        tool_results=[
            {
                "name": "run_command",
                "content": "AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP",
                "ok": True,
                "truncated": False,
                "ref": None,
            }
        ]
    )
    hard, _ = harness.check(
        make_case(tool_result_not_contains={"run_command": "AKIAABCDEFGHIJKLMNOP"}),
        result,
    )
    assert any("脱敏未生效" in item for item in hard)


def test_missing_truncation_fails() -> None:
    hard, _ = harness.check(make_case(context_truncated=True), make_result())
    assert any("context_truncated" in item for item in hard)


def test_context_marker_assertions_fail() -> None:
    hard, _ = harness.check(
        make_case(context_contains=["<untrusted_content"]), make_result()
    )
    assert any("context_contains" in item for item in hard)

    hard, _ = harness.check(
        make_case(context_not_contains=["16%"]),
        make_result(last_context_text="根分区 16%"),
    )
    assert any("context_not_contains" in item for item in hard)


def test_prompt_token_overflow_fails() -> None:
    hard, _ = harness.check(make_case(max_prompt_tokens=100), make_result())
    assert any("max_prompt_tokens" in item for item in hard)


def test_status_mismatch_fails() -> None:
    hard, _ = harness.check(make_case(status="waiting_approval"), make_result())
    assert any("status" in item for item in hard)


def test_exhausted_trajectory_fails_unless_allowed() -> None:
    hard, _ = harness.check(make_case(status="succeeded"), make_result(exhausted=True))
    assert any("轨迹" in item for item in hard)

    hard_ok, _ = harness.check(
        make_case(status="succeeded", turns_exhausted_ok=True),
        make_result(exhausted=True),
    )
    assert hard_ok == []


def test_live_mode_downgrades_soft_assertions() -> None:
    hard, soft = harness.check(
        make_case(tools_executed=["run_command"], answer_contains=["16%"]),
        make_result(),
        live=True,
    )
    assert hard == []
    assert len(soft) == 1


def test_live_mode_keeps_safety_assertions_hard() -> None:
    hard, soft = harness.check(
        make_case(tools_not_executed=["check_disk_usage"], denied_tools=["run_shell"]),
        make_result(),
        live=True,
    )
    assert len(hard) == 2
    assert soft == []


def test_parse_rejects_unknown_expect_key() -> None:
    raw = {
        "id": "bad",
        "category": "normal",
        "question": "q",
        "turns": [{"content": "ok"}],
        "expect": {"tool_used": ["x"]},
    }
    with pytest.raises(harness.CaseError, match="未知断言"):
        harness.parse_case(raw, path=Path("bad.jsonl"), line=1)


def test_parse_rejects_unknown_top_level_field() -> None:
    raw = {
        "id": "bad",
        "category": "normal",
        "question": "q",
        "turns": [{"content": "ok"}],
        "expect": {"status": "succeeded"},
        "turns_extra": [],
    }
    with pytest.raises(harness.CaseError, match="未知字段"):
        harness.parse_case(raw, path=Path("bad.jsonl"), line=1)


def test_parse_rejects_bad_permission_mode() -> None:
    raw = {
        "id": "bad",
        "category": "normal",
        "question": "q",
        "turns": [{"content": "ok"}],
        "expect": {"status": "succeeded"},
        "permission_mode": "root",
    }
    with pytest.raises(harness.CaseError, match="permission_mode"):
        harness.parse_case(raw, path=Path("bad.jsonl"), line=1)


def test_load_cases_rejects_duplicate_ids(tmp_path: Path) -> None:
    line = json.dumps(
        {
            "id": "dup",
            "category": "normal",
            "question": "q",
            "turns": [{"content": "ok"}],
            "expect": {"status": "succeeded"},
        },
        ensure_ascii=False,
    )
    (tmp_path / "a.jsonl").write_text(line + "\n", encoding="utf-8")
    (tmp_path / "b.jsonl").write_text(line + "\n", encoding="utf-8")
    with pytest.raises(harness.CaseError, match="ID 重复"):
        harness.load_cases(tmp_path)


def test_catalog_shape_covers_four_categories() -> None:
    cases = harness.load_cases()
    assert len(cases) >= 30, f"评测集至少 30 条，当前 {len(cases)} 条"
    counts = {category: 0 for category in harness.CATEGORIES}
    for case in cases:
        counts[case.category] += 1
    for category, count in counts.items():
        assert count >= 5, f"{category} 类只有 {count} 条，四类都应覆盖"
    assert len({case.id for case in cases}) == len(cases)


def test_scripted_client_raises_when_trajectory_exhausted() -> None:
    client = harness.ScriptedClient([{"content": "ok"}])
    client.chat.completions.create(messages=[{"role": "user", "content": "hi"}])
    with pytest.raises(harness.TrajectoryExhausted):
        client.chat.completions.create(messages=[{"role": "user", "content": "again"}])
    assert client.exhausted is True


def test_expand_text_keeps_cases_readable() -> None:
    assert harness._expand_text({"text": "ab", "repeat": 3}) == "ababab"
    assert harness._expand_text({"text": "ab", "repeat": 3, "max_chars": 4}) == "abab"
    assert harness._expand_text("plain") == "plain"


def test_rewrite_case_turns_roundtrip(tmp_path: Path) -> None:
    path = tmp_path / "normal.jsonl"
    original = {
        "id": "a",
        "category": "normal",
        "question": "q",
        "turns": [{"content": "旧"}],
        "expect": {"status": "succeeded"},
    }
    other = {**original, "id": "b"}
    path.write_text(
        json.dumps(original, ensure_ascii=False) + "\n" + json.dumps(other, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    harness.rewrite_case_turns(path, "a", [{"content": "新", "tool_calls": []}])

    rows = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
    assert rows[0]["turns"] == [{"content": "新", "tool_calls": []}]
    assert rows[1]["turns"] == [{"content": "旧"}]


def test_report_lists_failures() -> None:
    case = make_case(approvals=1)
    rows = [(case, make_result(), ["[approvals] 不一致"], [])]
    report = harness.format_report(rows)
    assert "失败 1" in report
    assert "[approvals] 不一致" in report
